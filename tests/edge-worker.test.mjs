import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import edgeWorker, { createEdgeHandler } from '../apps/api/edge-worker.ts';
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

test('canonical management on the device hostname preserves host-only sessions and exact browser origin checks', async () => {
  const incoming = [];
  const canonicalWeb = { ...web, MANAGEMENT_API_ORIGIN: deviceOrigin };
  const gateway = {
    ...device,
    MANAGEMENT_WEB_ORIGIN: webOrigin,
    MANAGEMENT_API: { fetch: (incomingRequest) => {
      incoming.push(incomingRequest.url);
      return handler(incomingRequest, canonicalWeb);
    } },
  };
  const call = (path, method, body, headers) => handler(request(deviceOrigin, path, method, body, headers), gateway);
  const origin = { origin: webOrigin };
  const form = { ...origin, 'content-type': 'application/json' };
  const preflight = { ...origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' };
  const allowed = await call('/api/v1/session', 'OPTIONS', undefined, preflight);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), webOrigin);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(allowed.headers.get('access-control-allow-headers'), 'content-type');
  assert.match(allowed.headers.get('vary'), /origin/iu);
  assert.equal((await call('/api/v1/session', 'OPTIONS', undefined,
    { ...preflight, 'access-control-request-headers': 'x-unapproved' })).status, 403);
  assert.equal((await call('/api/v1/session', 'OPTIONS', undefined,
    { ...preflight, 'access-control-request-method': 'PUT' })).status, 403);
  const foreign = 'https://untrusted.airm-bridge.com';
  const rejected = await call('/api/v1/session', 'POST', { token }, { ...form, origin: foreign });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);

  const login = await call('/api/v1/session', 'POST', { token }, form);
  assert.equal(login.status, 204);
  const issued = login.headers.get('set-cookie');
  assert.match(issued, /^__Host-airm-session=/u);
  assert.match(issued, /; Path=\/; HttpOnly; Secure; SameSite=Strict/u);
  assert.doesNotMatch(issued, /domain=/iu);
  const cookie = issued.split(';', 1)[0];
  const legacy = await handler(request(webOrigin, '/api/v1/session', 'POST', { token }, form), canonicalWeb);
  assert.equal(legacy.status, 204);
  const wrongHostCookie = legacy.headers.get('set-cookie').split(';', 1)[0];
  const unauthorized = await call('/api/v1/devices', 'GET', undefined, { ...origin, cookie: wrongHostCookie });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('access-control-allow-origin'), webOrigin);
  assert.equal((await handler(request(webOrigin, '/api/v1/devices', 'GET', undefined, { cookie }), canonicalWeb)).status, 401);
  assert.equal((await call('/api/v1/devices', 'POST', { label: 'Canonical test' }, { ...form, cookie })).status, 201);
  assert.equal((await call('/api/v1/devices', 'POST', { label: 'Rejected test' },
    { ...form, cookie, origin: foreign })).status, 403);
  const logout = await call('/api/v1/session', 'DELETE', undefined, { ...origin, cookie });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/u);
  assert.equal(logout.headers.get('access-control-allow-origin'), webOrigin);
  const count = incoming.length;
  assert.equal((await call('/api/v1/not-a-route', 'GET', undefined, origin)).status, 404);
  assert.equal((await call('/daily/locate', 'GET', undefined, { ...origin, cookie })).status, 401);
  assert.equal(incoming.length, count);
  assert.ok(incoming.every((url) => url.startsWith(deviceOrigin + '/api/v1/')));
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

test('serves the selected device weather through the same city ID after a Vistink move', async (t) => {
  const clock = Date.parse('2026-12-06T00:14:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const owner = 'vistink-weather-contract';
  const store = createD1Store(web.DB);
  await store.ensureUser(owner);
  const { device: selected, token: deviceToken } = await store.createDevice(owner, 'Selected monitor');
  const { token: otherToken } = await store.createDevice(owner, 'Other monitor');
  const { token: syncToken } = await store.rotateSyncToken(owner, selected.id);
  const readToken = 'v'.repeat(43);
  const origin = 'https://vistink-contract.invalid';
  const timezone = 'Asia/Kathmandu';
  let observation = {
    latitude: 27.71, longitude: 85.32, label: 'Synthetic Vistink place', observedAt: new Date(clock - 1000).toISOString(),
  };
  const vistink = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), origin + '/v1/location');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer ' + readToken);
    assert.equal(headers.has('Cookie'), false);
    return Response.json(observation);
  });
  const syncEnv = {
    ...web, ADMIN_OWNER_ID: owner, VISTINK_LOCATION_ORIGIN: origin, VISTINK_LOCATION_READ_TOKEN: readToken,
    VISTINK_LOCATION_SYNC_TOKEN: syncToken, VISTINK_LOCATION_DEVICE_ID: selected.id, VISTINK_LOCATION_TIMEZONE: timezone,
  };
  await edgeWorker.scheduled({ cron: '*/5 * * * *', scheduledTime: clock }, syncEnv);
  assert.equal(vistink.mock.callCount(), 1);

  const hour = 3600;
  const day = 24 * hour;
  const utcDay = Date.parse('2026-12-06T00:00:00Z') / 1000;
  const offset = 5 * hour + 45 * 60;
  const pubTime = clock / 1000;
  const time = Array.from({ length: 17 * 24 }, (_, i) => utcDay - day + i * hour);
  const upstream = t.mock.fn(async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'manual');
    const headers = new Headers(init.headers);
    assert.equal(headers.has('Authorization') || headers.has('Cookie'), false);
    assert.equal(url.searchParams.get('latitude'), String(observation.latitude));
    assert.equal(url.searchParams.get('longitude'), String(observation.longitude));
    assert.equal(url.searchParams.get('timezone'), 'UTC');
    const moved = url.searchParams.get('latitude') === '27.42';
    if (url.origin + url.pathname === 'https://air-quality-api.open-meteo.com/v1/air-quality') {
      return Response.json({
        current: { time: pubTime, us_aqi: moved ? 47 : 21 },
        hourly: { time: time.slice(0, 7 * 24), us_aqi: time.slice(0, 7 * 24).map(() => moved ? 48 : 22) },
      });
    }
    assert.equal(url.origin + url.pathname, 'https://api.open-meteo.com/v1/forecast');
    assert.equal(url.searchParams.get('temperature_unit'), 'celsius');
    return Response.json({
      current: { time: pubTime, temperature_2m: moved ? 7.25 : 17.25, weather_code: 3, is_day: 1, uv_index: 2 },
      hourly: {
        time, temperature_2m: time.map(() => moved ? 8 : 12), relative_humidity_2m: time.map(() => 50),
        weather_code: time.map(() => 3), is_day: time.map(() => 1),
      },
    });
  });
  const serve = createEdgeHandler(createOpenMeteoProvider({ fetch: upstream }));
  const deviceEnv = { ...device, PROVIDER_CACHE: await miniflare.getKVNamespace('PROVIDER_CACHE') };
  const get = (path, bearer = deviceToken) => serve(request(deviceOrigin, path, 'GET', undefined, {
    Authorization: 'Bearer ' + bearer,
  }), deviceEnv);
  const denied = await get('/daily/locate', syncToken);
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { code: 1003, desc: 'Unauthorized' });
  assert.equal((await get('/daily/locate', otherToken)).status, 404);
  const located = await get('/daily/locate');
  assert.equal(located.status, 200);
  const place = await located.json();
  assert.deepEqual(place, { code: 0, data: {
    city_id: `ab_${selected.id}`, name: observation.label, name_cn: observation.label, name_en: observation.label,
    name_cn_tw: observation.label, country: '', country_cn: '', country_en: '', country_cn_tw: '', area_cn_second: '',
    timezone, timezone_gmt: 'GMT+5:45', coordinate: { latitude: '27.71', longitude: '85.32' },
  } });

  const readWeather = async (path, query = '', cityId = place.data.city_id) => {
    const response = await get(`/daily/${path}?city_id=${cityId}${query}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-AirM-Freshness'), 'fresh');
    return response.json();
  };
  assert.deepEqual(await readWeather('weatherNow'), { code: 0, data: {
    city_id: place.data.city_id, city: { enAddress: { country: '' }, timezone, timezoneFmt: 'UTC+5:45' },
    weather: {
      pub_time: pubTime, skycon: 'CLOUDY', temp_max: 12, temp_min: 12, temperature: 17.25,
      aqi: null, aqi_us: 21, ultraviolet: 2, vehicle_limit: { type: null },
    },
  } });
  assert.deepEqual(await readWeather('hourlyForecasts', '&metric=weather'), {
    code: 0,
    data: Array.from({ length: 24 }, (_, i) => {
      const timestamp = utcDay + i * hour;
      const datetime = new Date((timestamp + offset) * 1000).toISOString().slice(0, 16).replace('T', ' ');
      return { datetime, date: datetime, timestamp, skycon: { date: datetime, value: 'CLOUDY' },
        temperature: { datetime, timestamp, value: 12 }, humidity: { datetime, timestamp, value: 0.5 } };
    }),
  });
  assert.deepEqual(await readWeather('dailyForecasts', '&metric=weather'), {
    code: 0,
    data: Array.from({ length: 15 }, (_, i) => {
      const utcDate = utcDay + i * day;
      const date = new Date(utcDate * 1000).toISOString().slice(0, 10);
      const timestamp = utcDate - offset;
      return { date, timestamp, skycon: { datetime: date, value: 'CLOUDY', day: 'CLOUDY', night: null },
        temperature: { date, timestamp, max: 12, min: 12, avg: 12 },
        humidity: { date, timestamp, max: 0.5, min: 0.5, avg: 0.5 } };
    }),
  });
  assert.deepEqual(upstream.mock.calls.map(({ arguments: [url] }) => url.pathname).sort(), ['/v1/air-quality', '/v1/forecast']);

  const nextPoll = clock + 5 * 60 * 1000;
  t.mock.timers.setTime(nextPoll);
  observation = {
    latitude: 27.42, longitude: 86.68, label: 'Second synthetic Vistink place', observedAt: new Date(nextPoll - 1000).toISOString(),
  };
  await edgeWorker.scheduled({ cron: '*/5 * * * *', scheduledTime: nextPoll }, syncEnv);
  assert.equal(vistink.mock.callCount(), 2);

  const cachedVendorCity = '101010100';
  const current = await readWeather('weatherNow', '', cachedVendorCity);
  assert.equal(current.data.city_id, cachedVendorCity);
  assert.equal(current.data.weather.temperature, 7.25);
  assert.equal(current.data.weather.aqi_us, 47);
  const movedForecast = await readWeather('hourlyForecasts', '&metric=weather');
  assert.deepEqual(movedForecast.data.map((row) => row.temperature.value), Array(24).fill(8));
  const movedAqi = await readWeather('hourlyForecasts', '&metric=aqi_us', cachedVendorCity);
  assert.deepEqual(movedAqi.data.map((row) => row.value), Array(24).fill(48));
  const secondUpstream = upstream.mock.calls.slice(2).map(({ arguments: [url] }) =>
    [url.pathname, url.searchParams.get('latitude'), url.searchParams.get('longitude')]);
  assert.deepEqual(secondUpstream.sort(), [
    ['/v1/air-quality', '27.42', '86.68'], ['/v1/forecast', '27.42', '86.68'],
  ]);

  const { assignment, revision } = await store.getLocationState(owner, selected.id);
  assert.equal(revision, 2);
  assert.equal(assignment.lastServedRevision, 1);
  const relocated = await get('/daily/locate');
  assert.equal(relocated.status, 200);
  assert.deepEqual(await relocated.json(), { code: 0, data: {
    ...place.data, name: observation.label, name_cn: observation.label, name_en: observation.label,
    name_cn_tw: observation.label, coordinate: { latitude: '27.42', longitude: '86.68' },
  } });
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
