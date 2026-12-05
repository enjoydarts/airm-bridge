import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createManagementHandler } from '../apps/api/management.ts';

const origin = 'https://management.example.test';
const devices = '/api/v1/devices';
const devicePath = `${devices}/device-a`;
const locations = '/api/v1/locations';
const locationPath = `${locations}/location-a`;
const instant = '2026-12-05T10:00:00.000Z';
const device = {
  id: 'device-a', ownerId: 'owner-a', label: 'Monitor', tokenVersion: 1,
  syncTokenVersion: 0, syncTokenEnabled: false, createdAt: instant, updatedAt: instant,
  lastSeenAt: null, revokedAt: null,
};
const place = { label: 'Home', latitude: 35.5, longitude: 139.5, timezone: 'Asia/Tokyo' };
const location = {
  ...place, id: 'location-a', ownerId: 'owner-a', nameEn: null, nameJa: null,
  country: null, createdAt: instant, updatedAt: instant,
};
const assignment = {
  deviceId: device.id, locationId: location.id, source: 'manual', location, revision: 1, updatedAt: instant,
  observedAt: null,
};
const syncAssignment = {
  deviceId: device.id, locationId: null, source: 'sync', location: { ...location, id: null },
  revision: 1, updatedAt: instant, observedAt: instant,
};
const deviceToken = '1'.repeat(64);
const syncToken = '2'.repeat(64);

function setup(store = {}, callbacks = {}) {
  const handler = createManagementHandler({
    store: { ensureUser: async () => {}, ...store },
    sessionOwner: async (request) => request.headers.get('Cookie') === 'session=owner-a' ? 'owner-a' : null,
    ...callbacks,
  });
  return (path, options = {}) => {
    const { method = 'GET', body, headers = {}, session = true } = options;
    return handler(new Request(origin + path, {
      method,
      headers: {
        ...(session ? { Cookie: 'session=owner-a' } : {}),
        ...(method === 'GET' ? {} : { Origin: origin }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }));
  };
}

async function json(response, status, data) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.deepEqual(await response.json(), data);
}

async function noContent(response) {
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(await response.text(), '');
}

test('only exact management routes and methods are accepted', async () => {
  const request = setup();
  await json(await request('/api/v1/health', { session: false }), 200, { status: 'ok' });
  for (const path of ['/api/v1', '/api/v1/health/', '/api/v1/Devices', '/api/v1/devices/%64evice-a/preview',
    `${devicePath}/preview/extra`, '/api/v1/device', '/daily/locate']) {
    await json(await request(path), 404, { error: 'not_found' });
  }
  const response = await request(devicePath);
  assert.equal(response.headers.get('Allow'), 'PATCH, DELETE');
  await json(response, 405, { error: 'method_not_allowed' });
  await json(await request('/api/v1/health?probe=private'), 400, { error: 'invalid_request' });
});

test('admin mutations require a verified session and same-origin request', async () => {
  const request = setup({ createDevice() { throw new Error('Unexpected mutation'); } });
  await json(await request(devices, {
    session: false, headers: { Authorization: `Bearer ${deviceToken}` },
  }), 401, { error: 'unauthorized' });
  for (const Origin of ['https://cross-origin.example.test', `${origin}/`, 'null', '']) {
    await json(await request(devices, { method: 'POST', body: { label: 'Monitor' }, headers: { Origin } }),
      403, { error: 'forbidden_origin' });
  }
  await json(await request(devices, { method: 'POST', body: { label: 'Monitor', ownerId: 'owner-b' } }),
    400, { error: 'invalid_request' });
});

test('record and credential lifecycle uses the session owner', async () => {
  const calls = [];
  const rotatedDevice = { ...device, tokenVersion: 2 };
  const syncedDevice = { ...device, syncTokenVersion: 1, syncTokenEnabled: true };
  const updatedDevice = { ...device, label: 'Office' };
  const request = setup({
    ensureUser: async (...args) => { calls.push(['ensure', ...args]); },
    listDevices: async (...args) => { calls.push(['list', ...args]); return [device]; },
    createDevice: async (...args) => { calls.push(['create', ...args]); return { device, token: deviceToken }; },
    updateDevice: async (...args) => { calls.push(['update', ...args]); return updatedDevice; },
    rotateDeviceToken: async (...args) => { calls.push(['rotate', ...args]); return { device: rotatedDevice, token: deviceToken }; },
    rotateSyncToken: async (...args) => { calls.push(['sync', ...args]); return { device: syncedDevice, token: syncToken }; },
    revokeSyncToken: async (...args) => { calls.push(['revoke-sync', ...args]); return true; },
    revokeDevice: async (...args) => { calls.push(['revoke', ...args]); return true; },
  });
  await json(await request(devices), 200, { devices: [device] });
  const created = await request(devices, { method: 'POST', body: { label: ' Monitor ' } });
  assert.equal(created.headers.get('Location'), devicePath);
  await json(created, 201, { device, token: deviceToken });
  await json(await request(devicePath, { method: 'PATCH', body: { label: 'Office' } }), 200, { device: updatedDevice });
  await json(await request(`${devicePath}/rotate-token`, { method: 'POST' }), 200,
    { device: rotatedDevice, token: deviceToken });
  await json(await request(`${devicePath}/sync-token`, { method: 'POST' }), 200,
    { device: syncedDevice, token: syncToken });
  await noContent(await request(`${devicePath}/sync-token`, { method: 'DELETE' }));
  await noContent(await request(devicePath, { method: 'DELETE' }));
  assert.deepEqual(calls.filter(([method]) => method !== 'ensure'), [
    ['list', 'owner-a'], ['create', 'owner-a', 'Monitor'], ['update', 'owner-a', 'device-a', 'Office'],
    ['rotate', 'owner-a', 'device-a'], ['sync', 'owner-a', 'device-a'], ['revoke-sync', 'owner-a', 'device-a'],
    ['revoke', 'owner-a', 'device-a'],
  ]);
  assert.ok(calls.some(([method, owner]) => method === 'ensure' && owner === 'owner-a'));
});

test('bodyless mutations accept a transport-created empty stream and reject streamed bytes', async () => {
  let revocations = 0;
  const handler = createManagementHandler({
    store: { revokeDevice: async () => { revocations += 1; return true; } },
    sessionOwner: async () => 'owner-a',
  });
  const revoke = (chunks) => handler(new Request(origin + devicePath, {
    method: 'DELETE', headers: { Origin: origin }, duplex: 'half',
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  }));
  await noContent(await revoke([new Uint8Array(0)]));
  await json(await revoke([new Uint8Array(0), new Uint8Array([32])]), 400, { error: 'invalid_request' });
  assert.equal(revocations, 1);
});

test('location mutations validate fields and preserve independent patch values', async () => {
  const request = setup({
    listLocations: async () => [location],
    createLocation: async (_owner, input) => ({ ...location, ...input }),
    updateLocation: async (_owner, _id, updates) => ({ ...location, ...updates }),
    deleteLocation: async (_owner, id) => id === location.id ? 'deleted' : 'not_found',
  });
  await json(await request(locations), 200, { locations: [location] });
  const created = await request(locations, { method: 'POST', body: place });
  assert.equal(created.headers.get('Location'), locationPath);
  await json(created, 201, { location });
  await json(await request(locationPath, { method: 'PATCH', body: { nameJa: '自宅' } }),
    200, { location: { ...location, nameJa: '自宅' } });
  for (const body of [{ ...place, latitude: 91 }, { ...place, longitude: '139.5' },
    { ...place, timezone: 'Invalid/Timezone' }, { ...place, timezone: '+09:00' }, { ...place, label: ' ' }]) {
    await json(await request(locations, { method: 'POST', body }), 400, { error: 'invalid_request' });
  }
  await json(await request(locationPath, { method: 'PATCH', body: {} }), 400, { error: 'invalid_request' });
  await noContent(await request(locationPath, { method: 'DELETE' }));
  await json(await request(`${locations}/missing`, { method: 'DELETE' }), 404, { error: 'not_found' });
});

test('assignment applies the requested revision and reports a current revision conflict', async () => {
  const request = setup({
    assignLocation: async (_owner, id, locationId, revision) => {
      if (id !== device.id || locationId !== location.id) return { status: 'not_found' };
      return revision === 0 ? { status: 'applied', assignment } : { status: 'conflict', assignment, revision: 1 };
    },
    deleteLocation: async () => 'conflict',
  });
  const put = (locationId, expectedRevision) => request(`${devicePath}/location`, {
    method: 'PUT', body: { locationId, expectedRevision },
  });
  await json(await put('location-a', 0), 200, { status: 'applied', assignment });
  await json(await put('location-a', 5), 409, { error: 'conflict', revision: 1 });
  await json(await put('location-a', -1), 400, { error: 'invalid_request' });
  await json(await put('location-b', 0), 404, { error: 'not_found' });
  await json(await request(locationPath, { method: 'DELETE' }), 409, { error: 'conflict' });
});

test('current location export is owner-scoped and contains location data only', async () => {
  const request = setup({
    getLocationState: async (ownerId, id) => ({
      assignment: ownerId === 'owner-a' && id === device.id ? syncAssignment : null, revision: 1,
    }),
  });
  const path = `${devicePath}/location`;
  await json(await request(path, { session: false, headers: { Authorization: `Bearer ${deviceToken}` } }),
    401, { error: 'unauthorized' });
  const response = await request(path);
  assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="airm-bridge-current-location.json"');
  await json(response, 200, {
    ...place, country: null, nameEn: null, nameJa: null, source: 'sync', observedAt: instant,
  });
  await json(await request(`${devices}/other/location`), 404, { error: 'not_found' });
});

test('the owner can clear the current location with an explicit revision', async () => {
  const calls = [];
  const request = setup({
    clearLocation: async (...args) => {
      calls.push(args);
      const [, id, revision] = args;
      if (id !== device.id) return { status: 'not_found' };
      return revision === 1 ? { status: 'applied', revision: 2 } : { status: 'conflict', revision: 2 };
    },
  });
  const put = (revision, options = {}, path = devicePath) => request(`${path}/location`, {
    method: 'PUT', body: { locationId: null, expectedRevision: revision }, ...options,
  });
  await json(await put(1, { session: false, headers: { Authorization: `Bearer ${syncToken}` } }),
    401, { error: 'unauthorized' });
  await json(await put(1, { headers: { Origin: 'https://other.example.test' } }),
    403, { error: 'forbidden_origin' });
  await json(await put(-1), 400, { error: 'invalid_request' });
  assert.equal(calls.length, 0);
  await json(await put(1), 200, { status: 'applied', assignment: null, revision: 2 });
  await json(await put(0), 409, { error: 'conflict', revision: 2 });
  await json(await put(1, {}, `${devices}/other`), 404, { error: 'not_found' });
  assert.deepEqual(calls, [['owner-a', 'device-a', 1], ['owner-a', 'device-a', 0], ['owner-a', 'other', 1]]);
});

test('location sync accepts its bearer credential without a browser session', async () => {
  const request = setup({
    syncLocation: async (id, token, input) => {
      if (id !== device.id || token !== syncToken) return { status: 'unauthorized' };
      if (input.observedAt !== instant) return { status: 'invalid_observed_at' };
      if (input.expectedRevision !== 0) return { status: 'conflict', assignment, revision: 1 };
      return { status: 'unchanged', assignment: syncAssignment };
    },
  }, { sessionOwner() { throw new Error('Session lookup on sync'); } });
  const path = `${devicePath}/location-sync`;
  const observed = { ...place, observedAt: instant, expectedRevision: 0 };
  const put = (token, body = observed, query = '') => request(path + query, {
    method: 'PUT', session: false, body, headers: { Authorization: token, Origin: '' },
  });
  await json(await put(`Bearer ${syncToken}`), 200, { status: 'unchanged', revision: 1 });
  for (const authorization of ['', `Bearer ${deviceToken}`, `Bearer ${syncToken}, Bearer ${syncToken}`]) {
    const unauthorized = await put(authorization);
    assert.equal(unauthorized.headers.get('WWW-Authenticate'), 'Bearer');
    await json(unauthorized, 401, { error: 'unauthorized' });
  }
  await json(await put(`Bearer ${syncToken}`, { ...observed, observedAt: '2026-12-04T00:00:00.000Z' }),
    400, { error: 'invalid_observed_at' });
  await json(await put(`Bearer ${syncToken}`, { ...observed, expectedRevision: 3 }),
    409, { error: 'conflict', revision: 1 });
  await json(await put(`Bearer ${syncToken}`, observed, `?token=${syncToken}`), 400, { error: 'invalid_request' });
});

test('private provider calls resolve an owned assignment and validate geocoding input', async () => {
  const request = setup({
    getDevice: async (owner, id) => owner === 'owner-a' && id === device.id ? device : null,
    getLocationState: async () => ({ assignment, revision: assignment.revision }),
  }, {
    preview: async (saved) => ({ temperature: saved.latitude }),
    searchPlaces: async (name) => name === '東京' ? [place] : [],
  });
  await json(await request(`${devicePath}/preview`), 200, { device, assignment, locationRevision: 1, preview: { temperature: 35.5 } });
  await json(await request(`${devices}/other/preview`), 404, { error: 'not_found' });
  await json(await request(`${locations}/search?name=%E6%9D%B1%E4%BA%AC`), 200, { places: [place] });
  for (const query of ['', '?name=a&name=b', '?name=%E6', '?name=x&ownerId=other']) {
    await json(await request(`${locations}/search${query}`), 400, { error: 'invalid_request' });
  }
  await json(await request(`${locations}/search?name=Tokyo`, { session: false }), 401, { error: 'unauthorized' });
});

test('provider failures return a bounded message without upstream details', async () => {
  const request = setup({}, { searchPlaces() { throw new Error(`sensitive upstream details ${syncToken}`); } });
  await json(await request(`${locations}/search?name=Tokyo`), 502, { error: 'provider_unavailable' });
});

test('weather failure leaves the owned assignment available for changes', async () => {
  const request = setup({
    getDevice: async () => device,
    getLocationState: async () => ({ assignment: syncAssignment, revision: syncAssignment.revision }),
  }, { preview() { throw new Error(`sensitive upstream details ${syncToken}`); } });
  await json(await request(`${devicePath}/preview`), 200, {
    device, assignment: syncAssignment, locationRevision: 1, preview: null, previewError: 'provider_unavailable',
  });
});

test('mutations reject oversized streams and media other than JSON', async () => {
  const request = setup({ createDevice() { throw new Error('Unexpected mutation'); } });
  await json(await request(devices, { method: 'POST', body: { label: '界'.repeat(3000) } }),
    413, { error: 'payload_too_large' });
  await json(await request(devices, { method: 'POST', body: '{}', headers: { 'Content-Length': '9000' } }),
    413, { error: 'payload_too_large' });
  await json(await request(devices, { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } }),
    415, { error: 'unsupported_media_type' });
  await json(await request(devices, { method: 'POST', body: '{' }), 400, { error: 'invalid_request' });
  await json(await request(`${devicePath}/rotate-token`, { method: 'POST', body: '{}' }),
    400, { error: 'invalid_request' });
});
