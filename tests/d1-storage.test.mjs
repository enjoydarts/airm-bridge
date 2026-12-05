import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { createD1Store } from '../apps/api/storage/index.ts';
import { applyD1Migration, applyD1Migrations } from './helpers/d1.mjs';

const locationInput = {
  label: 'Test location',
  nameEn: 'Test city',
  latitude: 35,
  longitude: 139,
  timezone: 'Asia/Tokyo',
};
const now = new Date('2026-12-05T10:00:00.000Z');
const at = (offset) => new Date(now.getTime() + offset).toISOString();
let runtime;
let db;
let store;

before(async () => {
  runtime = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response(null); } };',
    compatibilityDate: '2026-07-30',
    d1Databases: ['DB'],
  });
  db = await runtime.getD1Database('DB');
  await applyD1Migrations(db);
  store = createD1Store(db, { now: () => now });
});

after(async () => runtime?.dispose());

test('owner checks protect reads, writes and relational links', async () => {
  const a = 'owner-a';
  const b = 'owner-b';
  await Promise.all([store.ensureUser(a), store.ensureUser(b)]);
  await store.ensureUser(a);
  const { device } = await store.createDevice(a, 'Device A');
  const saved = await store.createLocation(b, locationInput);
  assert.deepEqual(await store.listDevices(b), []);
  assert.deepEqual(await store.listLocations(a), []);
  assert.equal(await store.getDevice(b, device.id), null);
  assert.equal(await store.getLocation(a, saved.id), null);
  assert.equal(await store.updateDevice(b, device.id, 'Wrong owner'), null);
  assert.equal(await store.revokeDevice(b, device.id), false);
  assert.equal(await store.rotateDeviceToken(b, device.id), null);
  assert.equal(await store.rotateSyncToken(b, device.id), null);
  assert.equal(await store.revokeSyncToken(b, device.id), false);
  assert.equal(await store.updateLocation(a, saved.id, locationInput), null);
  assert.equal(await store.deleteLocation(a, saved.id), 'not_found');
  assert.equal(await store.getAssignment(b, device.id), null);
  assert.deepEqual(await store.assignLocation(a, device.id, saved.id, 0), { status: 'not_found' });
  assert.deepEqual(await store.assignLocation(b, device.id, saved.id, 0), { status: 'not_found' });
  await assert.rejects(db.prepare(
    'INSERT INTO device_locations (owner_id, device_id, location_id, revision, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(a, device.id, saved.id, 1, at(0)).run(), /FOREIGN KEY/u);
  await assert.rejects(store.createLocation(a, { ...locationInput, latitude: 90.1 }), /CHECK/u);
  assert.deepEqual((await store.listAuditEvents(a)).map((event) => event.action), ['device_created']);
  assert.deepEqual((await store.listAuditEvents(b)).map((event) => event.action), ['location_created']);
});

test('location response records require the current owner, device token version and revision', async () => {
  const owner = 'response-owner';
  await store.ensureUser(owner);
  const { device } = await store.createDevice(owner, 'Device');
  const saved = await store.createLocation(owner, locationInput);
  await store.assignLocation(owner, device.id, saved.id, 0);
  const servedRevision = async () => (await store.getAssignment(owner, device.id)).lastServedRevision;

  await store.recordLocationResponse({ ...device, ownerId: 'another-owner' }, 1);
  await store.recordLocationResponse(device, 2);
  assert.equal(await servedRevision(), null);
  await store.recordLocationResponse(device, 1);
  assert.equal(await servedRevision(), 1);

  const rotated = await store.rotateDeviceToken(owner, device.id);
  await store.updateLocation(owner, saved.id, { label: 'Changed' });
  await store.recordLocationResponse(device, 2);
  await store.recordLocationResponse(rotated.device, 1);
  assert.equal(await servedRevision(), 1);
  await store.recordLocationResponse(rotated.device, 2);
  assert.equal(await servedRevision(), 2);
});

test('only a fresh credential for its device and scope can authenticate', async () => {
  const owner = 'credential-owner';
  await store.ensureUser(owner);
  const { device, token } = await store.createDevice(owner, 'Device');
  const another = await store.createDevice(owner, 'Other device');
  const sync = await store.rotateSyncToken(owner, device.id);
  assert.ok(sync);
  assert.match(token, /^[a-f0-9]{64}$/u);
  assert.notEqual(token, sync.token);
  assert.ok(!('token' in (await store.getDevice(owner, device.id))));
  const hashes = await db.prepare('SELECT token_hash, sync_token_hash FROM devices WHERE id = ?')
    .bind(device.id).first();
  assert.equal(hashes.token_hash, createHash('sha256').update(token).digest('hex'));
  assert.equal(hashes.sync_token_hash, createHash('sha256').update(sync.token).digest('hex'));
  assert.equal(await store.authenticateDevice(randomBytes(32).toString('hex')), null);
  assert.equal(await store.authenticateDevice(sync.token), null);
  assert.equal((await store.authenticateDevice(token)).lastSeenAt, at(0));
  const observed = { ...locationInput, observedAt: at(-1000), expectedRevision: 0 };
  assert.deepEqual(await store.syncLocation(device.id, token, observed), { status: 'unauthorized' });
  assert.deepEqual(await store.syncLocation(another.device.id, sync.token, observed), { status: 'unauthorized' });
  const rotatedSync = await store.rotateSyncToken(owner, device.id);
  assert.equal(rotatedSync.device.syncTokenVersion, 2);
  assert.deepEqual(await store.syncLocation(device.id, sync.token, observed), { status: 'unauthorized' });
  assert.equal((await store.syncLocation(device.id, rotatedSync.token, observed)).status, 'applied');
  const rotation = await store.rotateDeviceToken(owner, device.id);
  assert.ok(rotation);
  assert.equal(rotation.device.tokenVersion, 2);
  assert.equal(await store.authenticateDevice(token), null);
  assert.equal((await store.authenticateDevice(rotation.token)).id, device.id);
  assert.equal(await store.revokeSyncToken(owner, device.id), true);
  assert.equal(await store.revokeSyncToken(owner, device.id), false);
  assert.deepEqual(await store.syncLocation(device.id, rotatedSync.token, observed), { status: 'unauthorized' });
  const finalSync = await store.rotateSyncToken(owner, device.id);
  assert.equal(await store.revokeDevice(owner, device.id), true);
  assert.equal(await store.revokeDevice(owner, device.id), false);
  assert.equal(await store.authenticateDevice(rotation.token), null);
  assert.deepEqual(await store.syncLocation(device.id, finalSync.token, observed), { status: 'unauthorized' });
  assert.equal(await store.rotateDeviceToken(owner, device.id), null);
  assert.equal(await store.getAssignment(owner, device.id), null);
  assert.equal(await db.prepare('SELECT 1 FROM device_locations WHERE device_id = ?')
    .bind(device.id).first(), null);
  assert.equal((await store.listAuditEvents(owner))
    .filter((event) => event.action === 'device_revoked').length, 1);
});

test('assignment CAS permits one concurrent writer and preserves current revision on a no-op', async () => {
  const owner = 'assignment-owner';
  await store.ensureUser(owner);
  const { device } = await store.createDevice(owner, 'Device');
  const a = await store.createLocation(owner, locationInput);
  const b = await store.createLocation(owner, { ...locationInput, label: 'Second location' });
  assert.equal(await store.getAssignment(owner, device.id), null);
  const results = await Promise.all([a, b].map((location) =>
    store.assignLocation(owner, device.id, location.id, 0)));
  assert.deepEqual(results.map(({ status }) => status).sort(), ['applied', 'conflict']);
  const current = await store.getAssignment(owner, device.id);
  assert.equal(current.revision, 1);
  assert.deepEqual(await store.assignLocation(owner, device.id, current.locationId, 1), {
    status: 'unchanged',
    assignment: current,
  });
  assert.equal(await store.deleteLocation(owner, current.locationId), 'conflict');
  const edited = { ...locationInput, label: 'Updated location' };
  const saved = await store.updateLocation(owner, current.locationId, { label: edited.label });
  assert.equal(saved.label, edited.label);
  assert.equal(saved.nameEn, locationInput.nameEn);
  const editedAssignment = await store.getAssignment(owner, device.id);
  assert.equal(editedAssignment.revision, 2);
  assert.equal(editedAssignment.location.label, edited.label);
  await store.updateLocation(owner, current.locationId, edited);
  assert.equal((await store.getAssignment(owner, device.id)).revision, 2);
  const other = current.locationId === a.id ? b : a;
  assert.equal((await store.assignLocation(owner, device.id, other.id, 1)).status, 'conflict');
  assert.equal((await store.assignLocation(owner, device.id, other.id, 2)).status, 'applied');
  assert.equal(await store.deleteLocation(owner, current.locationId), 'deleted');
  assert.equal(await store.getLocation(owner, current.locationId), null);
  assert.equal((await store.listAuditEvents(owner))
    .filter((event) => event.action === 'location_assigned').length, 2);
});

test('the clear-location migration retains locations assigned by the previous schema', async () => {
  const previous = new Miniflare({
    modules: true, script: 'export default { fetch() { return new Response(null); } };',
    compatibilityDate: '2026-07-30', d1Databases: ['DB'],
  });
  try {
    const database = await previous.getD1Database('DB');
    await applyD1Migration(database, '0001_management.sql');
    await applyD1Migration(database, '0002_location_response.sql');
    await database.batch([
      database.prepare('INSERT INTO users (id, created_at) VALUES (?, ?)').bind('owner-upgrade', at(0)),
      database.prepare(`INSERT INTO devices (id, owner_id, label, token_hash, token_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)`).bind('device-upgrade', 'owner-upgrade', 'Upgraded', 'a'.repeat(64), at(0), at(0)),
      database.prepare(`INSERT INTO device_locations
        (device_id, owner_id, revision, updated_at, sync_label, sync_latitude, sync_longitude,
          sync_timezone, last_observed_at, last_served_revision) VALUES (?, ?, 4, ?, ?, 35, 139, 'UTC', ?, 4)`)
        .bind('device-upgrade', 'owner-upgrade', at(0), 'Previous location', at(-1000)),
    ]);
    await applyD1Migration(database, '0003_location_clear.sql');
    const upgraded = createD1Store(database, { now: () => now });
    const before = await upgraded.getLocationState('owner-upgrade', 'device-upgrade');
    assert.equal(before.revision, 4);
    assert.equal(before.assignment.location.label, 'Previous location');
    assert.equal(before.assignment.lastServedRevision, 4);
    assert.deepEqual(await upgraded.clearLocation('owner-upgrade', 'device-upgrade', 4),
      { status: 'applied', revision: 5 });
    assert.deepEqual(await upgraded.getLocationState('owner-upgrade', 'device-upgrade'),
      { revision: 5, assignment: null });
  } finally {
    await previous.dispose();
  }
});

test('clearing a location removes the snapshot without resetting ownership or replay protection', async () => {
  const owner = 'owner-clear';
  const other = 'owner-clear-foreign';
  await Promise.all([store.ensureUser(owner), store.ensureUser(other)]);
  const { device, token: deviceToken } = await store.createDevice(owner, 'Clear fixture');
  assert.deepEqual(await store.clearLocation(owner, device.id, 0), { status: 'unchanged', revision: 0 });
  const saved = await store.createLocation(owner, { ...locationInput, label: 'Saved independently' });
  const { token } = await store.rotateSyncToken(owner, device.id);
  const first = { ...locationInput, observedAt: at(-1000), expectedRevision: 0 };
  const state = () => store.getLocationState(owner, device.id);
  assert.equal((await store.syncLocation(device.id, token, first)).status, 'applied');
  assert.deepEqual(await store.clearLocation(other, device.id, 1), { status: 'not_found' });
  assert.deepEqual(await store.clearLocation(owner, device.id, 0), { status: 'conflict', revision: 1 });
  assert.deepEqual(await store.clearLocation(owner, device.id, 1), { status: 'applied', revision: 2 });
  assert.deepEqual(await state(), { revision: 2, assignment: null });
  assert.equal(await store.getAssignment(owner, device.id), null);
  assert.equal(await db.prepare('SELECT 1 FROM device_locations WHERE device_id = ?').bind(device.id).first(), null);
  assert.deepEqual(await store.clearLocation(owner, device.id, 2), { status: 'unchanged', revision: 2 });
  assert.deepEqual(await store.clearLocation(owner, device.id, 1), { status: 'conflict', revision: 2 });
  assert.deepEqual(await store.syncLocation(device.id, token, first),
    { status: 'conflict', assignment: null, revision: 2 });
  assert.deepEqual(await store.syncLocation(device.id, token, { ...first, expectedRevision: 2 }),
    { status: 'conflict', assignment: null, revision: 2 });
  const legacyWrite = (revision, observedAt) => db.prepare(`INSERT INTO device_locations
    (owner_id, device_id, revision, updated_at, sync_label, sync_latitude, sync_longitude, sync_timezone, last_observed_at)
    VALUES (?, ?, ?, ?, 'Legacy sync', 1, 2, 'UTC', ?)
    ON CONFLICT (device_id) DO UPDATE SET location_id = NULL, revision = excluded.revision,
      updated_at = excluded.updated_at, sync_label = excluded.sync_label, sync_latitude = excluded.sync_latitude,
      sync_longitude = excluded.sync_longitude, sync_timezone = excluded.sync_timezone,
      last_observed_at = excluded.last_observed_at`).bind(owner, device.id, revision, at(0), observedAt).run();
  await assert.rejects(legacyWrite(1, at(1000)), /Location predates cleared state/u);
  await assert.rejects(legacyWrite(3, first.observedAt), /Location predates cleared state/u);
  assert.deepEqual(await state(), { revision: 2, assignment: null });
  assert.equal((await store.authenticateDevice(deviceToken)).id, device.id);
  assert.deepEqual(await store.getLocation(owner, saved.id), saved);
  const next = await store.syncLocation(device.id, token, { ...first, observedAt: at(1000), expectedRevision: 2 });
  assert.equal(next.status, 'applied');
  assert.equal(next.assignment.revision, 3);
  await assert.rejects(legacyWrite(4, first.observedAt), /Location predates cleared state/u);
  assert.equal((await state()).assignment.location.label, first.label);

  const competing = await Promise.all([
    store.clearLocation(owner, device.id, 3),
    store.assignLocation(owner, device.id, saved.id, 3),
  ]);
  assert.deepEqual(competing.map(({ status }) => status).sort(), ['applied', 'conflict']);
  assert.equal((await state()).revision, 4);
  if ((await state()).assignment) {
    assert.deepEqual(await store.clearLocation(owner, device.id, 4), { status: 'applied', revision: 5 });
  }
  assert.equal(await store.deleteLocation(owner, saved.id), 'deleted');
});

test('concurrent location patches preserve unrelated fields and explicitly clear optional names', async () => {
  const owner = 'patch-owner';
  await store.ensureUser(owner);
  const saved = await store.createLocation(owner, locationInput);
  await Promise.all([
    store.updateLocation(owner, saved.id, { nameEn: null }),
    store.updateLocation(owner, saved.id, { timezone: 'UTC' }),
  ]);
  const updated = await store.getLocation(owner, saved.id);
  assert.equal(updated.nameEn, null);
  assert.equal(updated.timezone, 'UTC');
  assert.equal(updated.latitude, locationInput.latitude);
});

test('a failed audit insert rolls back the assignment in the same D1 batch', async () => {
  const owner = 'audit-failure-owner';
  await store.ensureUser(owner);
  const { device } = await store.createDevice(owner, 'Device');
  const saved = await store.createLocation(owner, locationInput);
  await db.prepare(`CREATE TRIGGER reject_test_audit BEFORE INSERT ON audit_events
    WHEN NEW.owner_id = 'audit-failure-owner' AND NEW.action = 'location_assigned'
    BEGIN SELECT RAISE(ABORT, 'test audit failure'); END`).run();
  try {
    await assert.rejects(store.assignLocation(owner, device.id, saved.id, 0), /test audit failure/u);
    assert.equal(await store.getAssignment(owner, device.id), null);
  } finally {
    await db.prepare('DROP TRIGGER reject_test_audit').run();
  }
  assert.equal((await store.assignLocation(owner, device.id, saved.id, 0)).status, 'applied');
});

test('a sync replay is idempotent and stale observations cannot restore earlier locations', async () => {
  const owner = 'sync-owner';
  await store.ensureUser(owner);
  const { device } = await store.createDevice(owner, 'Device');
  const { token } = await store.rotateSyncToken(owner, device.id);
  const first = { ...locationInput, observedAt: at(-3000), expectedRevision: 0 };
  assert.equal((await store.syncLocation(device.id, token, first)).status, 'applied');
  assert.equal((await store.syncLocation(device.id, token, first)).status, 'unchanged');
  const sameTimestamp = await store.syncLocation(device.id, token, {
    ...first, latitude: 40, expectedRevision: 1,
  });
  assert.equal(sameTimestamp.status, 'conflict');
  const samePlace = await store.syncLocation(device.id, token, {
    ...first, observedAt: at(-1000), expectedRevision: 1,
  });
  assert.equal(samePlace.status, 'unchanged');
  assert.equal(samePlace.assignment.revision, 1);
  assert.equal(samePlace.assignment.observedAt, at(-1000));
  assert.equal((await store.syncLocation(device.id, token, {
    ...first, latitude: 42, observedAt: at(-2000), expectedRevision: 1,
  })).status, 'conflict');
  const saved = await store.createLocation(owner, locationInput);
  assert.equal((await store.assignLocation(owner, device.id, saved.id, 1)).status, 'applied');
  assert.equal((await store.syncLocation(device.id, token, { ...first, expectedRevision: 2 })).status, 'conflict');
  assert.equal((await store.syncLocation(device.id, token, { ...first, observedAt: at(0) })).status, 'conflict');
  assert.equal((await store.syncLocation(device.id, token, {
    ...first, observedAt: at(0), expectedRevision: 2,
  })).status, 'applied');
  assert.deepEqual((await store.listLocations(owner)).map(({ id }) => id), [saved.id]);
  for (const observedAt of ['2026-02-31T10:00:00.000Z', at(-25 * 60 * 60 * 1000), at(6 * 60 * 1000)]) {
    assert.equal((await store.syncLocation(device.id, token, {
      ...first, expectedRevision: 3, observedAt,
    })).status, 'invalid_observed_at');
  }
  assert.equal((await store.listAuditEvents(owner))
    .filter((event) => event.action === 'location_synced').length, 2);
});
