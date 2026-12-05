import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { createStagingFixtureHandler } from '../apps/api/staging-fixtures.ts';
import { buildDisplayFixtures } from '../apps/api/display-fixtures.ts';
import { loadFixtures } from '../apps/api/runtime.mjs';
import { stagingFixtureTarget } from '../deployment/staging-fixtures.ts';

const origin = 'https://airm-bridge-fixtures-staging.example.workers.dev';
const token = 'b'.repeat(64);
const expectedDigest = createHash('sha256').update(token).digest('hex');
const startedAt = '2026-12-06T15:58:12.000Z';
const expiresAt = '2026-12-06T16:58:12.000Z';
const staged = {
  FIXTURE_ORIGIN: origin,
  FIXTURE_STARTED_AT: startedAt,
  FIXTURE_EXPIRES_AT: expiresAt,
  FIXTURE_TOKEN_SHA256: expectedDigest,
};
const sampleRequest = (path = '/daily/locate', base = origin, headers = { Authorization: `Bearer ${token}` }, method = 'GET') =>
  new Request(base + path, { method, headers });

test('only the separate fixture Worker name and a bounded UTC window may be configured', () => {
  const settings = {
    AIRMBRIDGE_STAGING_FIXTURES_ORIGIN: origin,
    AIRMBRIDGE_FIXTURE_STARTED_AT: startedAt,
    AIRMBRIDGE_FIXTURE_EXPIRES_AT: expiresAt,
  };
  assert.deepEqual(stagingFixtureTarget(settings), {
    workerName: 'airm-bridge-fixtures-staging', origin, startedAt, expiresAt,
  });
  for (const invalid of [
    { ...settings, AIRMBRIDGE_STAGING_FIXTURES_ORIGIN: 'https://api.airm-bridge.com' },
    { ...settings, AIRMBRIDGE_STAGING_FIXTURES_ORIGIN: 'https://airm-bridge-device-staging.example.workers.dev' },
    { ...settings, AIRMBRIDGE_STAGING_FIXTURES_ORIGIN: origin + '/extra' },
    { ...settings, AIRMBRIDGE_FIXTURE_EXPIRES_AT: '2026-12-06T16:58:12.001Z' },
    { ...settings, AIRMBRIDGE_FIXTURE_STARTED_AT: '2026-12-06T15:58:12' },
    { ...settings, AIRMBRIDGE_FIXTURE_STARTED_AT: '2026-02-29T12:00:00.000Z' },
    { ...settings, AIRMBRIDGE_FIXTURE_EXPIRES_AT: startedAt },
  ]) assert.throws(() => stagingFixtureTarget(invalid));
});

test('the fixture window includes its start and excludes its end without sliding', async () => {
  const start = Date.parse(startedAt);
  const end = Date.parse(expiresAt);
  let time = start - 1;
  const handler = createStagingFixtureHandler(() => time);
  assert.equal(handler(sampleRequest(), staged).status, 503);
  time = start;
  const first = await handler(sampleRequest(), staged).json();
  time = end - 1;
  assert.deepEqual(await handler(sampleRequest(), staged).json(), first);
  time = end;
  const expired = handler(sampleRequest(), staged);
  assert.equal(expired.status, 503);
  assert.equal(expired.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await expired.json(), { code: 1006, desc: 'Fixture service unavailable' });
});

test('restricts origin, method, path and credential with no authentication by cookie or query', () => {
  const handler = createStagingFixtureHandler(() => Date.parse(startedAt));
  for (const wrong of ['http://' + new URL(origin).host, 'https://api.airm-bridge.com', origin.replace('.example.', '.alternate.')]) {
    assert.equal(handler(sampleRequest('/daily/locate', wrong), staged).status, 404);
  }
  assert.equal(handler(sampleRequest('/daily/locatex'), staged).status, 404);
  assert.equal(handler(sampleRequest('/daily/locate', origin, {}, 'POST'), staged).status, 405);
  for (const [route, headers] of [
    ['/daily/locate', { Cookie: `token=${token}` }],
    [`/daily/locate?token=${token}`, {}],
    ['/daily/locate', { Authorization: `Bearer ${'a'.repeat(64)}` }],
  ]) {
    const denied = handler(sampleRequest(route, origin, headers), staged);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('WWW-Authenticate'), 'Bearer');
  }
  assert.equal(handler(sampleRequest(), { ...staged, FIXTURE_TOKEN_SHA256: '' }).status, 503);
  assert.equal(handler(sampleRequest(), { ...staged, FIXTURE_EXPIRES_AT: '2026-12-07T15:58:12.000Z' }).status, 503);
});

let runtime;
before(async () => {
  const entry = fileURLToPath(new URL('../apps/api/staging-fixtures.ts', import.meta.url));
  const artifact = await build({
    entryPoints: [entry], bundle: true, platform: 'neutral', format: 'esm', external: ['node:crypto'], write: false,
  });
  const liveStart = new Date(Date.now() - 1000).toISOString();
  runtime = {
    liveStart,
    worker: new Miniflare({
      modules: true, script: artifact.outputFiles[0].text, host: '127.0.0.1', port: 0, cf: false,
      compatibilityDate: '2026-07-30', compatibilityFlags: ['nodejs_compat'],
      outboundService: () => { throw new Error('The fixture Worker must not make outbound requests'); },
      bindings: { ...staged, FIXTURE_STARTED_AT: liveStart, FIXTURE_EXPIRES_AT: new Date(Date.now() + 60000).toISOString() },
    }),
  };
});
after(async () => { await runtime?.worker.dispose(); });

test('workerd serves all seven bundled synthetic fixtures anchored to the same UTC instant', async () => {
  const fixtures = await loadFixtures(fileURLToPath(new URL('../fixtures/synthetic/', import.meta.url)));
  const expected = buildDisplayFixtures(fixtures, runtime.liveStart);
  const city = `city_id=${encodeURIComponent(expected.locate.data.city_id)}`;
  const name = encodeURIComponent(expected.searchCity.data.device[0].name_en);
  const paths = {
    locate: '/daily/locate', searchCity: `/daily/searchCity?name=${name}`,
    weatherNow: `/daily/weatherNow?${city}`,
    hourlyWeather: `/daily/hourlyForecasts?${city}&metric=weather`,
    dailyWeather: `/daily/dailyForecasts?${city}&metric=weather`,
    hourlyAqiUs: `/daily/hourlyForecasts?${city}&metric=aqi_us`,
    dailyAqiUs: `/daily/dailyForecasts?${city}&metric=aqi_us`,
  };
  for (const [key, path] of Object.entries(paths)) {
    const response = await runtime.worker.dispatchFetch(origin + path, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200, key);
    assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), expected[key], key);
  }
});
