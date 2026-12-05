import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const origin = 'https://airm-bridge.localhost';
const token = 'd'.repeat(64);
const root = new URL('../../', import.meta.url);
const date = '2026-07-30';
const name = 'airm-bridge-management-local';

test('the compiled site uses its private management service and preserves the session cookie', async () => {
  const moduleRoot = fileURLToPath(new URL('apps/web/.svelte-kit/cloudflare/worker/', root));
  const serverModules = await Array.fromAsync(glob('server/**/*.js', { cwd: moduleRoot }));
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    workers: [{
      name: 'airm-bridge-web-local',
      compatibilityDate: date,
      compatibilityFlags: ['nodejs_compat'],
      modulesRoot: moduleRoot,
      modules: ['index.js', 'server.js', ...serverModules].map((path) => ({
        type: 'ESModule', path: join(moduleRoot, path),
      })),
      serviceBindings: { MANAGEMENT_API: name, ASSETS: async () => new Response(null, { status: 404 }) },
    }, {
      name,
      compatibilityDate: date,
      compatibilityFlags: ['nodejs_compat'],
      modules: true,
      scriptPath: fileURLToPath(new URL('dist/edge-worker.mjs', root)),
      d1Databases: ['DB'],
      ratelimits: { ACCESS_RATE_LIMIT: { namespace_id: '1001', simple: { limit: 30, period: 60 } } },
      bindings: {
        MODE: 'web', ORIGIN: origin, ADMIN_OWNER_ID: 'test-owner',
        ADMIN_LOGIN_SHA256: createHash('sha256').update(token).digest('hex'),
        ADMIN_SESSION_KEY_HEX: 'a'.repeat(64),
      },
    }],
  });
  try {
    const db = await mf.getD1Database('DB', name);
    const sql = await readFile(new URL('apps/api/storage/migrations/0001_management.sql', root), 'utf8');
    await db.batch(sql.split(';').map((statement) => statement.trim()).filter(Boolean)
      .map((statement) => db.prepare(statement)));

    const api = (path, init) => mf.dispatchFetch(origin + '/api/v1/' + path, init);
    assert.equal((await api('devices')).status, 401);
    const login = await api('session', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 204);
    const sessionCookie = login.headers.get('set-cookie');
    assert.match(sessionCookie, /^__Host-airm-session=/u);
    assert.match(sessionCookie, /; Secure/u);
    assert.match(sessionCookie, /; HttpOnly/u);
    const cookie = sessionCookie.split(';', 1)[0];
    const created = await api('devices', {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Local integration fixture' }),
    });
    assert.equal(created.status, 201);
    const { device } = await created.json();
    const listed = await api('devices', { headers: { cookie } });
    const devices = (await listed.json()).devices;
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.deepEqual(devices.map((device) => device.label), ['Local integration fixture']);
    assert.equal((await api('devices', { headers: { cookie: 'wrong=1' } })).status, 401);
    const revoke = await api('devices/' + device.id, { method: 'DELETE', headers: { cookie, origin } });
    assert.equal(revoke.status, 204);
    const logout = await api('session', { method: 'DELETE', headers: { cookie, origin } });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/u);
  } finally {
    await mf.dispose();
  }
});
