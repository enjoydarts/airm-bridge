import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import { createEdgeHandler } from '../apps/api/edge-worker.ts';
import { createD1Store } from '../apps/api/storage/index.ts';
import { createOpenMeteoProvider } from '../packages/providers/index.ts';
import { applyD1Migrations } from './helpers/d1.mjs';

const webOrigin = 'https://airm-bridge.com';
const deviceOrigin = 'https://api.airm-bridge.com';
const token = 'd'.repeat(64);
const limiter = { limit: async () => ({ success: true }) };
const reading = {
  timestamp: 1796425200, date: '2026-12-05', datetime: '2026-12-05 07:00',
  temperature: 12, skycon: 'CLOUDY', humidity: 0.75, ultraviolet: 2,
};
const provider = {
  async getWeather() {
    return { data: { current: reading, hourly: [reading], daily: [] }, freshness: 'fresh', fetchedAt: reading.timestamp };
  },
  async getAirQuality() {
    return { data: { current: { ...reading, value: 21 }, hourly: [], daily: [] }, freshness: 'fresh', fetchedAt: reading.timestamp };
  },
  async searchPlaces(name) {
    return { data: [{ id: 1, name, latitude: 35, longitude: 139, timezone: 'Asia/Tokyo' }], freshness: 'fresh', fetchedAt: reading.timestamp };
  },
};
const handler = createEdgeHandler(provider);
let miniflare;
let web;
let device;

before(async () => {
  miniflare = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response(null)}}',
    host: '127.0.0.1',
    port: 0,
    cf: false,
    d1Databases: ['DB'],
    kvNamespaces: ['PROVIDER_CACHE'],
  });
  const DB = await miniflare.getD1Database('DB');
  await applyD1Migrations(DB);
  const base = { DB, ACCESS_RATE_LIMIT: limiter, OPEN_METEO_ENABLED: 'true' };
  web = {
    ...base,
    MODE: 'web', ORIGIN: webOrigin, ADMIN_OWNER_ID: 'root-owner',
    ADMIN_LOGIN_SHA256: createHash('sha256').update(token).digest('hex'),
    ADMIN_SESSION_KEY_HEX: 'c'.repeat(64),
  };
  device = { ...base, MODE: 'device', ORIGIN: deviceOrigin, DEVICE_LIVE_ENABLED: 'true' };
});
after(async () => miniflare?.dispose());

const request = (base, path, method = 'GET', body, headers) => new Request(base + path, {
  method,
  ...(headers ? { headers } : {}),
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

test('enforces origin and deployment role before processing a request', async () => {
  assert.equal((await handler(request(webOrigin, '/api/v1/health'), device)).status, 404);
  assert.equal((await handler(request(webOrigin, '/daily/locate'), web)).status, 404);
  assert.equal((await handler(request(deviceOrigin, '/api/v1/health'), device)).status, 404);
  assert.equal((await handler(request(webOrigin, '/api/v1/health'), web)).status, 200);
  assert.equal((await handler(request(deviceOrigin, '/daily/locate'), {
    ...device, DEVICE_LIVE_ENABLED: 'false',
  })).status, 503);
  assert.equal((await handler(request(webOrigin, '/api/v1/devices'), web)).status, 401);
});

test('browser login and management bind one owner to independent device credentials', async () => {
  const login = await handler(request(webOrigin, '/api/v1/session', 'POST', { token }, {
    origin: webOrigin, 'content-type': 'application/json',
  }), web);
  assert.equal(login.status, 204);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  const adminHeaders = { cookie, origin: webOrigin, 'content-type': 'application/json' };

  const createDevice = await handler(request(webOrigin, '/api/v1/devices', 'POST',
    { label: 'Monitor' }, adminHeaders), web);
  assert.equal(createDevice.status, 201);
  const { device: record, token: deviceToken } = await createDevice.json();
  assert.notEqual(deviceToken, token);

  const createLocation = await handler(request(webOrigin, '/api/v1/locations', 'POST',
    { label: 'Test place', latitude: 35, longitude: 139, timezone: 'Asia/Tokyo' }, adminHeaders), web);
  assert.equal(createLocation.status, 201);
  const { location } = await createLocation.json();
  const assign = await handler(request(webOrigin, '/api/v1/devices/' + record.id + '/location', 'PUT',
    { locationId: location.id, expectedRevision: 0 }, adminHeaders), web);
  assert.equal(assign.status, 200);

  const preview = await handler(request(webOrigin, '/api/v1/devices/' + record.id + '/preview', 'GET', undefined,
    adminHeaders), web);
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).preview.airQuality.data.current.value, 21);

  assert.equal((await handler(request(deviceOrigin, '/daily/locate', 'GET', undefined, { cookie }), device)).status, 401);
  const authorization = { Authorization: 'Bearer ' + deviceToken };
  const locate = await handler(request(deviceOrigin, '/daily/locate', 'GET', undefined, authorization), device);
  assert.equal(locate.status, 200);
  assert.equal((await locate.json()).data.name, 'Test place');
  const denied = await handler(request(deviceOrigin, '/daily/locate', 'GET', undefined, authorization), {
    ...device, ACCESS_RATE_LIMIT: { limit: async () => ({ success: false }) },
  });
  assert.equal(denied.status, 429);
});

test('marks a synced revision only after its authenticated location response', async () => {
  const form = { origin: webOrigin, 'content-type': 'application/json' };
  const login = await handler(request(webOrigin, '/api/v1/session', 'POST', { token }, form), web);
  assert.equal(login.status, 204);
  const adminHeaders = { ...form, cookie: login.headers.get('set-cookie').split(';', 1)[0] };
  const registration = await handler(request(webOrigin, '/api/v1/devices', 'POST',
    { label: 'Sync response fixture' }, adminHeaders), web);
  assert.equal(registration.status, 201);
  const { device: record, token: deviceToken } = await registration.json();
  const path = '/api/v1/devices/' + record.id;
  const issued = await handler(request(webOrigin, path + '/sync-token', 'POST', undefined, adminHeaders), web);
  assert.equal(issued.status, 200);
  const { token: syncToken } = await issued.json();
  const observedAt = new Date(Date.now() - 1000).toISOString();
  const observation = { label: 'Synced place', latitude: 35, longitude: 139, timezone: 'Asia/Tokyo', observedAt };
  const sync = (input) => handler(request(webOrigin, path + '/location-sync', 'PUT', input, {
    Authorization: 'Bearer ' + syncToken, 'content-type': 'application/json',
  }), web);
  const preview = async () => {
    const response = await handler(request(webOrigin, path + '/preview', 'GET', undefined, adminHeaders), web);
    assert.equal(response.status, 200);
    return response.json();
  };
  const get = (path, bearer = deviceToken) => handler(request(deviceOrigin, path, 'GET', undefined, {
    Authorization: 'Bearer ' + bearer,
  }), device);

  assert.deepEqual(await (await sync({ ...observation, expectedRevision: 0 })).json(), {
    status: 'applied', revision: 1,
  });
  assert.equal((await get('/daily/locate?unexpected=1')).status, 400);
  assert.equal((await get('/daily/locate', syncToken)).status, 401);
  const before = await preview();
  assert.ok(before.device.lastSeenAt);
  assert.equal(before.assignment.lastServedRevision, null);

  const located = await get('/daily/locate');
  assert.equal(located.status, 200);
  const { data } = await located.json();
  assert.equal(data.name, observation.label);
  assert.equal(Object.hasOwn(data, 'lastServedRevision'), false);
  assert.equal((await preview()).assignment.lastServedRevision, 1);

  assert.deepEqual(await (await sync({
    ...observation, label: 'Next place', observedAt: new Date().toISOString(), expectedRevision: 1,
  })).json(), { status: 'applied', revision: 2 });
  assert.equal((await get('/daily/weatherNow?city_id=' + data.city_id)).status, 200);
  const next = (await preview()).assignment;
  assert.equal(next.revision, 2);
  assert.equal(next.lastServedRevision, 1);
  assert.equal((await get('/daily/locate')).status, 200);
  assert.equal((await preview()).assignment.lastServedRevision, 2);
});

test('adds an explicitly assigned EPD station only to the owned management preview', async () => {
  const calls = [];
  const chinaAqi = {
    station: 'Central/Western', aqi: 101, validPollutants: 5, observedAt: reading.timestamp, quality: 'provisional',
    freshness: 'fresh', sourceUrl: 'https://data.gov.hk/', attribution: 'Example source with attribution',
  };
  const epdHandler = createEdgeHandler(provider, {
    async getLatestReport(station) { calls.push(station); return chinaAqi; },
  });
  const form = { origin: webOrigin, 'content-type': 'application/json' };
  const login = await epdHandler(request(webOrigin, '/api/v1/session', 'POST', { token }, form), web);
  const headers = { ...form, cookie: login.headers.get('set-cookie').split(';', 1)[0] };
  const registration = await epdHandler(request(webOrigin, '/api/v1/devices', 'POST', { label: 'Preview test' }, headers), web);
  const { device: record, token: deviceToken } = await registration.json();
  const created = await epdHandler(request(webOrigin, '/api/v1/locations', 'POST', {
    label: 'Mapped test place', latitude: 22, longitude: 114, timezone: 'Asia/Hong_Kong',
  }, headers), web);
  const { location } = await created.json();
  const devicePath = '/api/v1/devices/' + record.id;
  const assigned = await epdHandler(request(webOrigin, devicePath + '/location', 'PUT', {
    locationId: location.id, expectedRevision: 0,
  }, headers), web);
  assert.equal(assigned.status, 200);

  const preview = (configuration, auth = headers) => epdHandler(
    request(webOrigin, devicePath + '/preview', 'GET', undefined, auth), { ...web, ...configuration },
  );
  const settings = { HK_EPD_PREVIEW_STATION: chinaAqi.station, HK_EPD_PREVIEW_LOCATION_ID: location.id };
  assert.equal((await preview(settings, {})).status, 401);
  assert.equal((await (await preview({ ...settings, HK_EPD_PREVIEW_LOCATION_ID: 'another-location' })).json()).preview.chinaAqi, undefined);
  assert.equal(calls.length, 0);
  const result = await (await preview(settings)).json();
  assert.deepEqual(result.preview.chinaAqi, chinaAqi);
  assert.equal(result.preview.airQuality.data.current.value, 21);
  assert.deepEqual((await (await preview({ ...settings, OPEN_METEO_ENABLED: 'false' })).json()).preview, { chinaAqi });
  assert.deepEqual(calls, ['Central/Western', 'Central/Western']);

  const current = await epdHandler(request(deviceOrigin, '/daily/weatherNow?city_id=' + location.id, 'GET', undefined, {
    Authorization: 'Bearer ' + deviceToken,
  }), { ...device, ...settings });
  assert.equal((await current.json()).data.weather.aqi, null);
  assert.deepEqual(calls, ['Central/Western', 'Central/Western']);
});

test('device forecasts reproject shared KV snapshots during an upstream outage at local midnight', async () => {
  const store = createD1Store(device.DB);
  const owner = 'forecast-rollover-test';
  await store.ensureUser(owner);
  const { token: deviceToken } = await store.createDevice(owner, 'Forecast cache monitor');
  const location = await store.createLocation(owner, {
    label: 'Tokyo', latitude: 35, longitude: 139, timezone: 'Asia/Tokyo',
  });
  const env = { ...device, PROVIDER_CACHE: await miniflare.getKVNamespace('PROVIDER_CACHE') };
  const auth = { Authorization: 'Bearer ' + deviceToken };
  const midnight = Date.parse('2026-12-06T15:00:00Z') / 1000;
  let clock = Date.parse('2026-12-06T14:49:00Z');
  let failing = false;
  let fetches = 0;
  const isolate = () => createEdgeHandler(createOpenMeteoProvider({
    now: () => clock,
    fetch: async () => {
      fetches++;
      if (failing) return new Response(null, { status: 502 });
      return Response.json({
        hourly: { time: [midnight - 3600, midnight], temperature_2m: [12, 9], us_aqi: [20, 21] },
      });
    },
  }));
  const forecast = (serve, period, metric) => serve(
    request(deviceOrigin, `/daily/${period}Forecasts?city_id=${location.id}&metric=${metric}`,
      'GET', undefined, auth),
    env,
  );

  const warm = isolate();
  for (const [period, metric] of [['daily', 'weather'], ['hourly', 'aqi_us']]) {
    const response = await forecast(warm, period, metric);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-AirM-Freshness'), 'fresh');
    assert.match((await response.json()).data[0].date, /^2026-12-06/u);
  }

  clock = Date.parse('2026-12-06T15:22:00Z');
  failing = true;
  const restarted = isolate();
  const daily = await forecast(restarted, 'daily', 'weather');
  assert.equal(daily.status, 200);
  assert.equal(daily.headers.get('X-AirM-Freshness'), 'stale');
  const [day] = (await daily.json()).data;
  assert.equal(day.date, '2026-12-07');
  assert.equal(day.timestamp, midnight);
  assert.equal(day.temperature.max, 9);

  const hourly = await forecast(restarted, 'hourly', 'aqi_us');
  assert.equal(hourly.status, 200);
  assert.equal(hourly.headers.get('X-AirM-Freshness'), 'stale');
  assert.deepEqual((await hourly.json()).data, [{
    datetime: '2026-12-07 00:00', timestamp: midnight, value: 21, date: '2026-12-07 00:00',
  }]);
  assert.equal(fetches, 4);
});
