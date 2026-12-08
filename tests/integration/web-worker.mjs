import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { glob } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/d1.mjs';

const origin = 'https://airm-bridge.localhost';
const otherOrigin = 'https://other-airm-bridge.localhost';
const deviceOrigin = 'https://api.airm-bridge.localhost';
const root = new URL('../../', import.meta.url);
const date = '2026-07-30';
const name = 'airm-bridge-management-local';
const deviceName = 'airm-bridge-device-local';

test('the compiled site isolates owners, manages location and credentials, and keeps private data out of logs', async () => {
  const token = randomBytes(32).toString('hex');
  const otherLoginToken = randomBytes(32).toString('hex');
  const rejectedLoginToken = randomBytes(32).toString('hex');
  const rejectedSyncToken = randomBytes(32).toString('hex');
  const locationLabel = 'Synthetic location ' + randomBytes(8).toString('hex');
  const otherLocationLabel = 'Other synthetic location ' + randomBytes(8).toString('hex');
  const rejectedLocationLabel = 'Rejected location ' + randomBytes(8).toString('hex');
  const latitude = 35.684237;
  const longitude = 139.751932;
  const stdoutMarker = 'airm-bridge-workerd-console-log-control';
  const stderrMarker = 'airm-bridge-workerd-console-error-control';
  const runtimeLogs = { stdout: '', stderr: '' };
  const protectedValues = new Map([
    ['admin login token', token], ['other admin login token', otherLoginToken],
    ['rejected admin login token', rejectedLoginToken], ['rejected sync token', rejectedSyncToken],
    ['accepted location label', locationLabel], ['other location label', otherLocationLabel],
    ['rejected location label', rejectedLocationLabel],
    ['latitude', String(latitude)], ['longitude', String(longitude)],
  ]);
  const moduleRoot = fileURLToPath(new URL('apps/web/.svelte-kit/cloudflare/worker/', root));
  const serverModules = await Array.fromAsync(glob('server/**/*.js', { cwd: moduleRoot }));
  const apiWorker = {
    compatibilityDate: date,
    compatibilityFlags: ['nodejs_compat'],
    modules: true,
    scriptPath: fileURLToPath(new URL('dist/edge-worker.mjs', root)),
    d1Databases: { DB: 'airm-bridge-local-db' },
  };
  const webWorker = {
    compatibilityDate: date,
    compatibilityFlags: ['nodejs_compat'],
    modulesRoot: moduleRoot,
    modules: ['index.js', 'server.js', ...serverModules].map((path) => ({
      type: 'ESModule', path: join(moduleRoot, path),
    })),
  };
  const assets = async () => new Response(null, { status: 404 });
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    handleRuntimeStdio(stdout, stderr) {
      stdout.setEncoding('utf8').on('data', (chunk) => { runtimeLogs.stdout += chunk; });
      stderr.setEncoding('utf8').on('data', (chunk) => { runtimeLogs.stderr += chunk; });
    },
    workers: [{
      ...webWorker,
      name: 'airm-bridge-web-local',
      serviceBindings: { MANAGEMENT_API: name, ASSETS: assets },
    }, {
      ...apiWorker,
      name,
      ratelimits: { ACCESS_RATE_LIMIT: { namespace_id: '1001', simple: { limit: 30, period: 60 } } },
      bindings: {
        MODE: 'web', ORIGIN: origin, ADMIN_OWNER_ID: 'test-owner',
        MANAGEMENT_API_ORIGIN: deviceOrigin,
        ADMIN_LOGIN_SHA256: createHash('sha256').update(token).digest('hex'),
        ADMIN_SESSION_KEY_HEX: 'a'.repeat(64),
      },
    }, {
      ...webWorker,
      name: 'airm-bridge-other-web-local',
      routes: [otherOrigin + '/*'],
      serviceBindings: { MANAGEMENT_API: 'airm-bridge-other-management-local', ASSETS: assets },
    }, {
      ...apiWorker,
      name: 'airm-bridge-other-management-local',
      ratelimits: { ACCESS_RATE_LIMIT: { namespace_id: '1003', simple: { limit: 30, period: 60 } } },
      bindings: {
        MODE: 'web', ORIGIN: otherOrigin, ADMIN_OWNER_ID: 'other-test-owner',
        ADMIN_LOGIN_SHA256: createHash('sha256').update(otherLoginToken).digest('hex'),
        ADMIN_SESSION_KEY_HEX: 'b'.repeat(64),
      },
    }, {
      ...apiWorker,
      name: deviceName,
      routes: [deviceOrigin + '/*'],
      serviceBindings: { MANAGEMENT_API: name },
      ratelimits: { ACCESS_RATE_LIMIT: { namespace_id: '1002', simple: { limit: 30, period: 60 } } },
      bindings: {
        MODE: 'device', ORIGIN: deviceOrigin, OPEN_METEO_ENABLED: 'true', DEVICE_LIVE_ENABLED: 'true',
        MANAGEMENT_WEB_ORIGIN: origin,
      },
    }, {
      name: 'runtime-log-control',
      compatibilityDate: date,
      modules: true,
      script: `
        export default {
          fetch() {
            console.log(${JSON.stringify(stdoutMarker)});
            console.error(${JSON.stringify(stderrMarker)});
            return new Response(null, { status: 204 });
          }
        };
      `,
    }],
  });
  try {
    const db = await mf.getD1Database('DB', name);
    await applyD1Migrations(db);

    const api = (path, init) => mf.dispatchFetch(origin + '/api/v1/' + path, init);
    assert.equal((await api('devices')).status, 401);
    assert.equal((await api('session', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: rejectedLoginToken }),
    })).status, 401);
    const login = await api('session', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 204);
    const sessionCookie = login.headers.get('set-cookie');
    assert.match(sessionCookie, /^__Host-airm-session=/u);
    assert.match(sessionCookie, /; Secure/u);
    assert.match(sessionCookie, /; HttpOnly/u);
    const cookie = sessionCookie.split(';', 1)[0];
    protectedValues.set('session token', cookie.slice('__Host-airm-session='.length));
    const canonical = (path, init) => mf.dispatchFetch(deviceOrigin + '/api/v1/' + path, init);
    const preflight = await canonical('devices', {
      method: 'OPTIONS', headers: {
        origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    assert.equal((await canonical('devices', { headers: { cookie, origin } })).status, 401);
    const apiLogin = await canonical('session', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal(apiLogin.status, 204);
    const apiSession = apiLogin.headers.get('set-cookie');
    assert.match(apiSession, /; Path=\/; HttpOnly; Secure; SameSite=Strict/u);
    assert.doesNotMatch(apiSession, /\bdomain=/iu);
    const apiCookie = apiSession.split(';', 1)[0];
    protectedValues.set('canonical session token', apiCookie.slice('__Host-airm-session='.length));
    assert.equal((await canonical('devices', { headers: { cookie: apiCookie, origin: otherOrigin } })).status, 403);
    const created = await canonical('devices', {
      method: 'POST', headers: { cookie: apiCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Local integration fixture' }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('access-control-allow-origin'), origin);
    const { device, token: deviceToken } = await created.json();
    protectedValues.set('device ID', device.id);
    protectedValues.set('device token', deviceToken);
    const listed = await api('devices', { headers: { cookie } });
    const devices = (await listed.json()).devices;
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.deepEqual(devices.map((device) => device.label), ['Local integration fixture']);
    assert.equal((await api('devices', { headers: { cookie: 'wrong=1' } })).status, 401);

    const path = 'devices/' + device.id;
    const syncTokenReply = await api(path + '/sync-token', { method: 'POST', headers: { cookie, origin } });
    assert.equal(syncTokenReply.status, 200);
    const { token: syncToken } = await syncTokenReply.json();
    protectedValues.set('sync token', syncToken);
    const observedAt = new Date().toISOString();
    const syncLocation = (credential, label) => api(path + '/location-sync', {
      method: 'PUT', headers: { Authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
      body: JSON.stringify({
        label, latitude, longitude, timezone: 'Asia/Tokyo',
        observedAt, expectedRevision: 0,
      }),
    });
    assert.equal((await syncLocation(rejectedSyncToken, rejectedLocationLabel)).status, 401);
    assert.equal((await syncLocation(syncToken, locationLabel)).status, 200);
    const preview = async () => {
      const response = await api(path + '/preview', { headers: { cookie } });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await preview()).assignment.lastServedRevision, null);
    const deviceWorker = await mf.getWorker(deviceName);
    const located = await deviceWorker.fetch(deviceOrigin + '/daily/locate', {
      headers: { Authorization: 'Bearer ' + deviceToken },
    });
    assert.equal(located.status, 200);
    assert.equal((await located.json()).data.name, locationLabel);
    assert.equal((await preview()).assignment.lastServedRevision, 1);

    const otherApi = (path, init) => mf.dispatchFetch(otherOrigin + '/api/v1/' + path, init);
    const otherLoginHeaders = { origin: otherOrigin, 'content-type': 'application/json' };
    const otherLogin = await otherApi('session', {
      method: 'POST', headers: otherLoginHeaders, body: JSON.stringify({ token: otherLoginToken }),
    });
    assert.equal(otherLogin.status, 204);
    const otherCookie = otherLogin.headers.get('set-cookie').split(';', 1)[0];
    protectedValues.set('other session token', otherCookie.slice('__Host-airm-session='.length));
    const otherHeaders = { ...otherLoginHeaders, cookie: otherCookie };
    const otherCreated = await otherApi('devices', {
      method: 'POST', headers: otherHeaders, body: JSON.stringify({ label: 'Other owner monitor' }),
    });
    assert.equal(otherCreated.status, 201);
    const { device: otherDevice, token: otherDeviceToken } = await otherCreated.json();
    protectedValues.set('other device ID', otherDevice.id);
    protectedValues.set('other device token', otherDeviceToken);
    const otherPath = 'devices/' + otherDevice.id;
    const otherLocation = await otherApi('locations', {
      method: 'POST', headers: otherHeaders, body: JSON.stringify({
        label: otherLocationLabel, latitude: 51, longitude: 0, timezone: 'Europe/London',
      }),
    });
    assert.equal(otherLocation.status, 201);
    const { location: { id: otherLocationId } } = await otherLocation.json();
    const otherAssignment = { locationId: otherLocationId, expectedRevision: 0 };
    assert.equal((await otherApi(otherPath + '/location', {
      method: 'PUT', headers: otherHeaders, body: JSON.stringify(otherAssignment),
    })).status, 200);

    assert.equal((await api('devices', { headers: { cookie: otherCookie } })).status, 401);
    assert.equal((await otherApi('devices', { headers: { cookie } })).status, 401);
    const ownerList = await api('devices', { headers: { cookie } });
    assert.equal(ownerList.status, 200);
    assert.deepEqual((await ownerList.json()).devices.map(({ id }) => id), [device.id]);
    const otherList = await otherApi('devices', { headers: { cookie: otherCookie } });
    assert.equal(otherList.status, 200);
    assert.deepEqual((await otherList.json()).devices.map(({ id }) => id), [otherDevice.id]);
    assert.equal((await api(otherPath + '/preview', { headers: { cookie } })).status, 404);
    assert.equal((await otherApi(path + '/location', { headers: { cookie: otherCookie } })).status, 404);
    assert.equal((await api(path + '/location', {
      method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ locationId: otherLocationId, expectedRevision: 1 }),
    })).status, 404);
    assert.equal((await otherApi(path + '/location', {
      method: 'PUT', headers: otherHeaders, body: JSON.stringify({ ...otherAssignment, expectedRevision: 1 }),
    })).status, 404);
    assert.equal((await otherApi(path + '/rotate-token', { method: 'POST', headers: otherHeaders })).status, 404);

    const locate = (bearer) => deviceWorker.fetch(deviceOrigin + '/daily/locate', {
      headers: { Authorization: 'Bearer ' + bearer },
    });
    const expectLocation = async (bearer, label) => {
      const response = await locate(bearer);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.name, label);
    };
    await expectLocation(deviceToken, locationLabel);
    await expectLocation(otherDeviceToken, otherLocationLabel);
    const rotated = await api(path + '/rotate-token', { method: 'POST', headers: { cookie, origin } });
    assert.equal(rotated.status, 200);
    assert.equal(rotated.headers.get('cache-control'), 'no-store');
    const { token: replacementToken } = await rotated.json();
    protectedValues.set('rotated device token', replacementToken);
    assert.equal((await locate(deviceToken)).status, 401);
    await expectLocation(replacementToken, locationLabel);
    await expectLocation(otherDeviceToken, otherLocationLabel);

    const exported = await api(path + '/location', { headers: { cookie } });
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await exported.json(), {
      label: locationLabel, latitude, longitude, timezone: 'Asia/Tokyo',
      country: null, nameEn: null, nameJa: null, source: 'sync', observedAt,
    });

    const cleared = await api(path + '/location', {
      method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ locationId: null, expectedRevision: 1 }),
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { status: 'applied', assignment: null, revision: 2 });
    const unassigned = await preview();
    assert.equal(unassigned.assignment, null);
    assert.equal(unassigned.locationRevision, 2);
    assert.equal((await api(path + '/location', { headers: { cookie } })).status, 404);
    const emptyLocate = await locate(replacementToken);
    assert.equal(emptyLocate.status, 404);
    assert.equal((await emptyLocate.text()).includes(locationLabel), false);

    const revoke = await api('devices/' + device.id, { method: 'DELETE', headers: { cookie, origin } });
    assert.equal(revoke.status, 204);
    assert.equal((await locate(replacementToken)).status, 401);
    await expectLocation(otherDeviceToken, otherLocationLabel);
    const logout = await api('session', { method: 'DELETE', headers: { cookie, origin } });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/u);
    const control = await mf.getWorker('runtime-log-control');
    assert.equal((await control.fetch('http://runtime-log-control.invalid')).status, 204);
  } finally {
    await mf.dispose();
  }
  const { stdout, stderr } = runtimeLogs;
  assert.ok(stdout.includes(stdoutMarker), 'workerd console.log must reach stdout');
  assert.ok(stderr.includes(stderrMarker), 'workerd console.error must reach stderr');
  for (const [description, value] of protectedValues) {
    assert.ok(typeof value === 'string' && value.length > 0, `missing synthetic ${description}`);
    assert.equal(stdout.includes(value), false, `workerd stdout contained ${description}`);
    assert.equal(stderr.includes(value), false, `workerd stderr contained ${description}`);
  }
});
