import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createAdminSession } from '../apps/api/admin-session.ts';

const token = 'b'.repeat(64);
const config = {
  ownerId: 'owner-one',
  loginDigest: createHash('sha256').update(token).digest('hex'),
  signingKey: 'c'.repeat(64),
  allowLogin: () => true,
};
const origin = 'https://airm-bridge.com';
const post = (body, headers = {}) => new Request(origin + '/api/v1/session', {
  method: 'POST',
  headers: { origin, 'content-type': 'application/json', ...headers },
  body,
});
const authenticated = (cookie, host = origin) => new Request(host + '/api/v1/devices', {
  headers: { cookie },
});

test('issues a protected, origin-bound cookie tied to the configured owner', async () => {
  const session = createAdminSession(config);
  const response = await session.login(post(JSON.stringify({ token })));
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const cookieHeader = response.headers.get('set-cookie');
  assert.match(cookieHeader, /^__Host-airm-session=/);
  assert.match(cookieHeader, /; Path=\/; HttpOnly; Secure; SameSite=Strict/);
  assert.doesNotMatch(cookieHeader, /Domain=/);
  assert.equal(cookieHeader.includes(token), false);
  const cookie = cookieHeader.split(';', 1)[0];
  assert.equal(session.sessionOwner(authenticated(cookie)), 'owner-one');
  assert.equal(session.sessionOwner(authenticated(cookie, 'https://another.example')), null);
  assert.equal(session.sessionOwner(authenticated(cookie + '; ' + cookie)), null);
  assert.equal(session.sessionOwner(authenticated(cookie.slice(0, -1))), null);
});

test('rejects unsigned, expired, future and revoked-key sessions', async () => {
  let now = 1_801_000_000_000;
  const session = createAdminSession({ ...config, now: () => now });
  const result = await session.login(post(JSON.stringify({ token })));
  const cookie = result.headers.get('set-cookie').split(';', 1)[0];
  assert.equal(session.sessionOwner(authenticated(cookie)), config.ownerId);
  assert.equal(createAdminSession({ ...config, signingKey: 'd'.repeat(64), now: () => now })
    .sessionOwner(authenticated(cookie)), null);
  assert.equal(session.sessionOwner(authenticated('__Host-airm-session=owner-one')), null);
  now -= 1000;
  assert.equal(session.sessionOwner(authenticated(cookie)), null);
  now += (8 * 60 * 60 + 1) * 1000;
  assert.equal(session.sessionOwner(authenticated(cookie)), null);
});

test('requires same-origin JSON, bounds login bodies and honors the rate limiter', async () => {
  const session = createAdminSession(config);
  assert.equal((await session.login(post(JSON.stringify({ token }), { origin: 'https://other.example' }))).status, 403);
  assert.equal((await session.login(post('not json', { 'content-type': 'text/plain' }))).status, 415);
  assert.equal((await session.login(post('{'))).status, 400);
  assert.equal((await session.login(post(JSON.stringify({ token: 'f'.repeat(64) })))).status, 401);
  assert.equal((await session.login(post(JSON.stringify({ token, extra: 'x'.repeat(513) })))).status, 413);
  assert.equal((await createAdminSession({ ...config, allowLogin: () => false })
    .login(post(JSON.stringify({ token })))).status, 429);
});

test('logout clears the host cookie and rejects a cross-origin request', () => {
  const session = createAdminSession(config);
  const request = new Request(origin + '/api/v1/session', { method: 'DELETE', headers: { origin } });
  const response = session.logout(request);
  assert.equal(response.status, 204);
  assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(session.logout(new Request(request.url, { method: 'DELETE' })).status, 403);
});
