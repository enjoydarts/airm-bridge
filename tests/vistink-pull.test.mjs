import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import edgeWorker from '../apps/api/edge-worker.ts';
import { createDeviceHandler } from '../apps/api/live-device.ts';
import { createD1Store } from '../apps/api/storage/index.ts';
import { createLocationRollout } from '../device/scripts/release/location-rollout.ts';
import { runLocationRolloutCycle } from '../device/scripts/release/location-rollout-cycle.ts';
import { openLocationRolloutJournal } from '../device/scripts/release/location-rollout-journal.ts';
import { applyD1Migrations } from './helpers/d1.mjs';

const vistinkOrigin = 'https://vistink-worker-test.invalid';
const vistinkReadToken = randomBytes(32).toString('base64url');
const ownerId = 'vistink-poll-owner';
const controller = { cron: '*/5 * * * *', scheduledTime: Date.now() };
const currentLocation = {
  latitude: 1.123, longitude: 2.345, label: 'Synthetic Vistink place',
  observedAt: new Date(Date.now() - 30_000).toISOString(),
};

let runtime;
let db;
let store;

before(async () => {
  runtime = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null); } };',
    host: '127.0.0.1', port: 0, cf: false, d1Databases: ['DB'],
  });
  db = await runtime.getD1Database('DB');
  await applyD1Migrations(db);
  store = createD1Store(db);
  await store.ensureUser(ownerId);
});

after(async () => runtime?.dispose());

async function fixture() {
  const { device, token } = await store.createDevice(ownerId, 'Synthetic Vistink monitor');
  const credential = await store.rotateSyncToken(ownerId, device.id);
  assert.ok(credential);
  return {
    device, deviceToken: token,
    env: {
      DB: db, MODE: 'web', ADMIN_OWNER_ID: ownerId,
      VISTINK_LOCATION_ORIGIN: vistinkOrigin,
      VISTINK_LOCATION_READ_TOKEN: vistinkReadToken,
      VISTINK_LOCATION_SYNC_TOKEN: credential.token,
      VISTINK_LOCATION_DEVICE_ID: device.id,
      VISTINK_LOCATION_TIMEZONE: 'UTC',
    },
  };
}

test('the scheduled handler imports an independently read location and rolls out a new revision once', async (t) => {
  const { device, deviceToken, env } = await fixture();
  let observation = currentLocation;
  const fetches = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), vistinkOrigin + '/v1/location');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.ok(headers.get('Authorization') === 'Bearer ' + vistinkReadToken);
    assert.equal(headers.has('Cookie'), false);
    assert.equal(init.body, undefined);
    return Response.json(observation);
  });

  await edgeWorker.scheduled(controller, env);
  const first = await store.getLocationState(ownerId, device.id);
  assert.equal(first.revision, 1);
  assert.equal(first.assignment?.source, 'sync');
  assert.equal(first.assignment.observedAt, currentLocation.observedAt);
  const { label, latitude, longitude, timezone } = first.assignment.location;
  assert.deepEqual({ label, latitude, longitude, timezone }, {
    label: currentLocation.label, latitude: currentLocation.latitude,
    longitude: currentLocation.longitude, timezone: 'UTC',
  });
  await edgeWorker.scheduled(controller, env);
  assert.deepEqual(await store.getLocationState(ownerId, device.id), first);

  const later = (seconds) => new Date(Date.parse(currentLocation.observedAt) + seconds * 1000).toISOString();
  observation = { ...currentLocation, observedAt: later(1) };
  await edgeWorker.scheduled(controller, env);
  const same = await store.getLocationState(ownerId, device.id);
  assert.deepEqual(same, { ...first, assignment: { ...first.assignment, observedAt: observation.observedAt } });

  const handleDevice = createDeviceHandler({ store, provider: {
    async getWeather() { return { freshness: 'fresh', data: { current: null, daily: [] } }; },
    async getAirQuality() { return { freshness: 'fresh', data: { current: null } }; },
  } });
  const readRevision = async (route) => {
    const response = await handleDevice(new Request('https://device.fixture.invalid' + route, {
      headers: { Authorization: 'Bearer ' + deviceToken },
    }));
    assert.equal(response.status, 200);
    const revision = response.headers.get('X-AirM-Location-Revision');
    assert.match(revision ?? '', /^[1-9]\d*$/u);
    const parsed = Number(revision);
    assert.ok(Number.isSafeInteger(parsed));
    return parsed;
  };
  const journalPath = mkdtempSync(join(realpathSync(tmpdir()), 'airm-vistink-rollout-'));
  t.after(() => rmSync(journalPath, { recursive: true, force: true }));
  const journal = openLocationRolloutJournal(journalPath);
  const launches = [];
  const poll = () => runLocationRolloutCycle(journal, {
    async read(after) {
      const locationRevision = await readRevision('/daily/locate');
      if (locationRevision <= after) return null;
      const weatherRevision = await readRevision('/daily/weatherNow?city_id=current');
      return { locationRevision, weatherRevision };
    },
    launch(revision) {
      launches.push(revision);
      return 'applied';
    },
    verifyStock() { assert.fail('unexpected recovery'); },
  });
  assert.deepEqual(await poll(), createLocationRollout(first.revision));
  await poll();
  assert.deepEqual(launches, [first.revision]);

  observation = { ...observation, longitude: 2.346, observedAt: later(2) };
  await edgeWorker.scheduled(controller, env);
  const moved = await store.getLocationState(ownerId, device.id);
  assert.equal(moved.revision, first.revision + 1);
  assert.equal(moved.assignment?.observedAt, observation.observedAt);
  assert.equal(moved.assignment?.location.latitude, currentLocation.latitude);
  assert.equal(moved.assignment?.location.longitude, observation.longitude);
  await poll();
  await poll();
  assert.deepEqual(launches, [first.revision, moved.revision]);
  assert.deepEqual(journal.load(), createLocationRollout(moved.revision));
  assert.equal(fetches.mock.callCount(), 4);
});

test('disabled, invalid, wrong-owner and revoked targets make no source request', async (t) => {
  const { device, env } = await fixture();
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json(currentLocation));
  for (const overrides of [
    { MODE: 'device' },
    { ADMIN_OWNER_ID: 'other-owner' },
    { VISTINK_LOCATION_ORIGIN: undefined },
    { VISTINK_LOCATION_ORIGIN: 'http://vistink-worker-test.invalid' },
    { VISTINK_LOCATION_ORIGIN: vistinkOrigin + '/v1/location' },
    { VISTINK_LOCATION_ORIGIN: vistinkOrigin + '?query=private' },
    { VISTINK_LOCATION_ORIGIN: vistinkOrigin + '#anchor' },
    { VISTINK_LOCATION_ORIGIN: 'https://user@vistink-worker-test.invalid' },
    { VISTINK_LOCATION_READ_TOKEN: undefined },
    { VISTINK_LOCATION_SYNC_TOKEN: undefined },
    { VISTINK_LOCATION_DEVICE_ID: undefined },
    { VISTINK_LOCATION_TIMEZONE: 'Invalid/TimeZone' },
  ]) {
    await edgeWorker.scheduled(controller, { ...env, ...overrides });
  }
  assert.equal(await store.revokeDevice(ownerId, device.id), true);
  await edgeWorker.scheduled(controller, env);
  assert.equal(fetches.mock.callCount(), 0);
  assert.equal((await store.getLocationState(ownerId, device.id)).assignment, null);
});

test('missing, malformed, redirected and stale sources preserve the current assignment', async (t) => {
  const { device, deviceToken, env } = await fixture();
  let outgoing = Response.json({ ...currentLocation, label: null });
  const fetches = t.mock.method(globalThis, 'fetch', async () => outgoing);
  await edgeWorker.scheduled(controller, env);
  const first = await store.getLocationState(ownerId, device.id);
  assert.equal(first.revision, 1);
  assert.equal(first.assignment?.location.label, 'Vistink location');
  const newer = {
    ...currentLocation, longitude: 2.346,
    observedAt: new Date(Date.parse(currentLocation.observedAt) + 1000).toISOString(),
  };
  for (const rejected of [
    new Response(null, { status: 204 }),
    new Response(null, { status: 404 }),
    Response.redirect('https://sibling.vistink-worker-test.invalid/v1/location'),
    new Response(JSON.stringify(newer), { headers: { 'Content-Type': 'text/plain' } }),
    new Response(' '.repeat(8192) + JSON.stringify(newer), { headers: { 'Content-Type': 'application/json' } }),
    Response.json({ ...newer, latitude: 91 }),
    Response.json({ ...newer, label: 'place\u0000' }),
    Response.json({ ...newer, timezone: 'UTC' }),
    Response.json({ ...newer, observedAt: '2026-02-31T10:00:00.000Z' }),
    Response.json({ ...newer, observedAt: currentLocation.observedAt }),
  ]) {
    outgoing = rejected;
    await edgeWorker.scheduled(controller, env);
    assert.deepEqual(await store.getLocationState(ownerId, device.id), first);
  }
  outgoing = Response.json(newer);
  await edgeWorker.scheduled(controller, { ...env, VISTINK_LOCATION_SYNC_TOKEN: deviceToken });
  assert.deepEqual(await store.getLocationState(ownerId, device.id), first);
  assert.equal(fetches.mock.callCount(), 12);
});

test('a resolved Vistink label repairs the same saved observation exactly once', async (t) => {
  const { device, deviceToken, env } = await fixture();
  const municipalFixture = { ...currentLocation, latitude: 35.694, longitude: 139.703 };
  let observation = { ...municipalFixture, label: null };
  const requests = t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(String(url), vistinkOrigin + '/v1/location');
    return Response.json(observation);
  });
  const poll = () => edgeWorker.scheduled(controller, env);
  const state = () => store.getLocationState(ownerId, device.id);
  await poll();
  const initial = await state();
  assert.equal(initial.assignment?.location.label, 'Vistink location');

  observation = { ...municipalFixture, label: 'Shinjuku' };
  await edgeWorker.scheduled(controller, { ...env, VISTINK_LOCATION_TIMEZONE: 'Asia/Tokyo' });
  assert.deepEqual(await state(), initial);
  observation = { ...observation, longitude: municipalFixture.longitude + 0.001 };
  await poll();
  assert.deepEqual(await state(), initial);
  observation = { ...municipalFixture, label: 'Shinjuku', observedAt: new Date(Date.parse(municipalFixture.observedAt) - 1).toISOString() };
  await poll();
  assert.deepEqual(await state(), initial);

  observation = { ...municipalFixture, label: '  Shinjuku  ' };
  await poll();
  const repaired = await state();
  assert.equal(repaired.revision, initial.revision + 1);
  assert.equal(repaired.assignment?.location.label, 'Shinjuku');
  assert.equal(repaired.assignment?.observedAt, municipalFixture.observedAt);
  assert.equal(repaired.assignment?.location.latitude, municipalFixture.latitude);
  assert.equal(repaired.assignment?.location.longitude, municipalFixture.longitude);
  await poll();
  assert.deepEqual(await state(), repaired);

  observation = { ...municipalFixture, label: 'Another real label' };
  await poll();
  assert.deepEqual(await state(), repaired);
  observation = { ...municipalFixture, label: ' ', observedAt: new Date(Date.parse(municipalFixture.observedAt) + 1).toISOString() };
  await poll();
  const refreshed = await state();
  assert.equal(refreshed.revision, repaired.revision);
  assert.equal(refreshed.assignment?.location.label, 'Shinjuku');
  assert.equal(refreshed.assignment?.observedAt, observation.observedAt);

  const handleDevice = createDeviceHandler({ store, provider: {} });
  const response = await handleDevice(new Request('https://device.fixture.invalid/daily/locate', {
    headers: { Authorization: 'Bearer ' + deviceToken },
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.name_en, 'Shinjuku');
  assert.equal(response.headers.get('X-AirM-Location-Revision'), String(repaired.revision));
  assert.equal(requests.mock.callCount(), 8);
});

test('a manual assignment during the read wins that poll and there is no conflict retry', async (t) => {
  const { device, env } = await fixture();
  const manual = await store.createLocation(ownerId, { label: 'Manual location', latitude: 1, longitude: 2, timezone: 'UTC' });
  const fetches = t.mock.method(globalThis, 'fetch', async () => {
    const result = await store.assignLocation(ownerId, device.id, manual.id, 0);
    assert.equal(result.status, 'applied');
    return Response.json(currentLocation);
  });
  await edgeWorker.scheduled(controller, env);
  const current = await store.getLocationState(ownerId, device.id);
  assert.equal(current.revision, 1);
  assert.equal(current.assignment?.location.id, manual.id);
  assert.equal(fetches.mock.callCount(), 1);
});
