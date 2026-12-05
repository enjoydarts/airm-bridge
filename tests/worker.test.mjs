import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createLocalWorker, loadFixtures } from '../apps/api/runtime.mjs';

const token = randomBytes(32).toString('hex');
const digest = createHash('sha256').update(token).digest('hex');
const auth = { Authorization: `Bearer ${token}` };
const origin = 'http://127.0.0.1';
let fixtures;
let runtime;

before(async () => {
  fixtures = await loadFixtures();
  runtime = createLocalWorker({ fixtures, digest });
});
after(async () => runtime?.dispose());

const request = (path, options = {}) => runtime.dispatchFetch(origin + path, {
  headers: auth,
  ...options,
});

const json = async (response, status, expected) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), expected);
};

const failures = {
  route: { code: 1001, desc: 'Not found' },
  method: { code: 1002, desc: 'Method not allowed' },
  auth: { code: 1003, desc: 'Unauthorized' },
  query: { code: 1004, desc: 'Invalid query' },
  city: { code: 1005, desc: 'Unknown city' },
  config: { code: 1006, desc: 'Fixture service unavailable' },
};
const queries = {
  locate: () => '/daily/locate',
  searchCity: (set) => '/daily/searchCity?' + new URLSearchParams({
    name: set.searchCity.data.device[0].name_en,
  }),
  weatherNow: (set) => '/daily/weatherNow?city_id=' + set.locate.data.city_id,
  hourlyWeather: (set) => '/daily/hourlyForecasts?metric=weather&city_id=' + set.locate.data.city_id,
  dailyWeather: (set) => '/daily/dailyForecasts?city_id=' + set.locate.data.city_id + '&metric=weather',
  hourlyAqiUs: (set) => '/daily/hourlyForecasts?city_id=' + set.locate.data.city_id + '&metric=aqi_us',
  dailyAqiUs: (set) => '/daily/dailyForecasts?metric=aqi_us&city_id=' + set.locate.data.city_id,
};

for (const [name, path] of Object.entries(queries)) {
  test(`fixture contract returns the complete ${name} response`, async () => {
    await json(await request(path(fixtures)), 200, fixtures[name]);
  });
}

test('rejects every unsupported path', async () => {
  for (const path of [
    '/daily/now', '/device/locate', '/firmware/update', '/api/v1/devices',
    '/daily/locate/extra', '/daily/locate/', '/daily/Locate', '/daily/%6cocate',
  ]) {
    await json(await request(path), 404, failures.route);
  }
});

test('only accepts GET', async () => {
  const response = await request('/daily/locate', { method: 'POST' });
  assert.equal(response.headers.get('allow'), 'GET');
  await json(response, 405, failures.method);
});

test('accepts only the independent Bearer credential', async () => {
  for (const headers of [
    {}, { 'App-Sign': 'synthetic-vendor-header', Cookie: 'synthetic=1' },
    { Authorization: 'Basic ' + token },
    { Authorization: 'Bearer ' + randomBytes(32).toString('hex') },
    { Authorization: `Bearer ${token}, Bearer ${token}` },
  ]) {
    const response = await request('/daily/locate', { headers });
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    await json(response, 401, failures.auth);
  }
  await json(await request('/daily/locate?token=' + token, { headers: {} }), 401, failures.auth);
});

test('rejects invalid, repeated and unexpected query parameters', async () => {
  const cityId = fixtures.locate.data.city_id;
  for (const path of [
    '/daily/locate?city_id=wrong', '/daily/searchCity', '/daily/searchCity?name=%20',
    '/daily/searchCity?name=%00', '/daily/searchCity?name=%EF%BF%BD',
    '/daily/searchCity?name=' + 'x'.repeat(129), '/daily/searchCity?name=a&name=b',
    '/daily/weatherNow', '/daily/weatherNow?city_id=invalid%2Fcity',
    '/daily/dailyForecasts?city_id=' + cityId,
    '/daily/dailyForecasts?city_id=' + cityId + '&metric=aqi',
    '/daily/dailyForecasts?city_id=' + cityId + '&metric=weather&metric=weather',
    '/daily/hourlyForecasts?city_id=' + cityId + '&metric=AQI_US',
  ]) {
    await json(await request(path), 400, failures.query);
  }
});

test('returns fixed search matches and refuses weather for unobserved city IDs', async () => {
  const name = fixtures.searchCity.data.device[0].name_cn;
  await json(await request('/daily/searchCity?' + new URLSearchParams({ name })), 200, fixtures.searchCity);
  await json(await request('/daily/searchCity?name=unknown-test-city'), 200, {
    code: 0, data: { device: [] },
  });
  const searchCityId = fixtures.searchCity.data.device[0].city_id;
  await json(await request('/daily/weatherNow?city_id=' + searchCityId), 404, failures.city);
  await json(await request('/daily/hourlyForecasts?city_id=unknown&metric=weather'), 404, failures.city);
});

test('fails closed on disabled configuration, invalid digest and malformed fixture data', async () => {
  const malformed = structuredClone(fixtures);
  malformed.hourlyWeather.data[0].humidity.value = 101;
  for (const options of [
    { fixtures, digest, mode: 'off' },
    { fixtures, digest: 'invalid' },
    { fixtures: malformed, digest },
  ]) {
    const misconfigured = createLocalWorker(options);
    try {
      await json(await misconfigured.dispatchFetch(origin + '/daily/locate', { headers: auth }),
        503, failures.config);
    } finally {
      await misconfigured.dispose();
    }
  }
});
