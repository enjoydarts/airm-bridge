import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import edgeWorker from '../apps/api/edge-worker.ts';
import { createD1Store } from '../apps/api/storage/index.ts';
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

test('the scheduled handler imports and idempotently reuses an independently read location', async (t) => {
  const { device, env } = await fixture();
  const fetches = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), vistinkOrigin + '/v1/location');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.ok(headers.get('Authorization') === 'Bearer ' + vistinkReadToken);
    assert.equal(headers.has('Cookie'), false);
    assert.equal(init.body, undefined);
    return Response.json(currentLocation);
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
  assert.equal(fetches.mock.callCount(), 2);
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
