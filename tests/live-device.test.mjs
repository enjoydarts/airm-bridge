import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createDeviceHandler } from '../apps/api/live-device.ts';
import { withProviderKv } from '../apps/api/provider-kv.ts';
import { fixtureSet } from '../packages/contracts/index.ts';
import { createOpenMeteoProvider } from '../packages/providers/index.ts';

const token = 'ab'.repeat(32);
const baseUrl = 'https://device.example';
const date = '2030-01-01';
const datetime = '2030-01-01 00:00';
const timestamp = 1893456000;
const coverage = { availableHours: 24, expectedHours: 24 };
const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/synthetic/${name}.json`, import.meta.url), 'utf8'));

const device = {
  id: 'device_a', ownerId: 'owner_a', label: 'Device',
  tokenVersion: 1, syncTokenVersion: 0, syncTokenEnabled: false,
  createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
  lastSeenAt: null, revokedAt: null,
};
const localLocation = {
  id: 'location_a', ownerId: 'owner_a', label: 'Bridgeville', nameEn: 'Bridgeville',
  nameJa: '橋町', country: 'Example', latitude: 0, longitude: 0, timezone: 'Etc/UTC',
  createdAt: device.createdAt, updatedAt: device.updatedAt,
};
const savedLocation = { ...localLocation, id: 'location_b', label: 'Riverton', nameEn: null, nameJa: null };
const privateLocation = { ...savedLocation, id: 'location_c', ownerId: 'owner_b', label: 'Riverton private' };
const assignment = {
  deviceId: device.id, revision: 1, lastServedRevision: null, updatedAt: device.updatedAt,
  source: 'manual', locationId: localLocation.id, location: localLocation, observedAt: null,
};
const store = {
  authenticateDevice: async (input) => input === token ? device : null,
  getAssignment: async (ownerId, deviceId) => ownerId === device.ownerId && deviceId === device.id ? assignment : null,
  recordLocationResponse: async () => {},
  getLocation: async (ownerId, id) => [localLocation, savedLocation, privateLocation]
    .find((place) => place.ownerId === ownerId && place.id === id) ?? null,
  listLocations: async (ownerId) => [localLocation, savedLocation, privateLocation].filter((place) => place.ownerId === ownerId),
};

const weather = {
  current: { date, datetime, timestamp, skycon: 'CLOUDY', temperature: 10, humidity: 0.45, ultraviolet: 0 },
  hourly: [{ date, datetime, timestamp, skycon: 'CLOUDY', temperature: 10, humidity: 0.45, ultraviolet: 0 }],
  daily: [{
    date, timestamp, skycon: { value: 'CLOUDY', day: 'CLEAR_DAY', night: 'CLEAR_NIGHT' },
    temperature: { min: 8, max: 16, avg: 12, coverage },
    humidity: { min: 0.3, max: 0.8, avg: 0.45, coverage },
  }],
};
const airQuality = {
  current: { date, datetime, timestamp, value: 21 },
  hourly: [{ date, datetime, timestamp, value: 21 }],
  daily: [{ date, timestamp, min: 15, max: 27, coverage }],
};
const provider = {
  getWeather: async () => ({ data: weather, fetchedAt: timestamp, freshness: 'fresh' }),
  getAirQuality: async () => ({ data: airQuality, fetchedAt: timestamp, freshness: 'fresh' }),
};

function request(path, { method = 'GET', authorization = `Bearer ${token}` } = {}) {
  const headers = authorization === null ? {} : { Authorization: authorization };
  return new Request(`${baseUrl}${path}`, { method, headers });
}

async function responseBody(response, status = 200) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8');
  return await response.json();
}

test('device operations require the independent bearer and a supplied limiter runs before the store', async () => {
  let authenticationCalls = 0;
  let limitCalls = 0;
  let allowed = false;
  const handler = createDeviceHandler({
    store: {
      ...store,
      authenticateDevice: async (candidate) => {
        authenticationCalls++;
        return store.authenticateDevice(candidate);
      },
    },
    provider,
    allowRequest: async (incoming, candidate) => {
      limitCalls++;
      assert.equal(incoming.method, 'GET');
      assert.match(candidate, /^[a-f0-9]{64}$/u);
      return allowed;
    },
  });
  for (const authorization of [null, 'Basic device', 'Bearer too-short']) {
    const response = await handler(request('/daily/locate', { authorization }));
    assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer');
    assert.deepEqual(await responseBody(response, 401), { code: 1003, desc: 'Unauthorized' });
  }
  assert.equal(limitCalls, 0);
  await responseBody(await handler(request('/daily/locate')), 429);
  assert.equal(authenticationCalls, 0);
  allowed = true;
  await responseBody(await handler(request('/daily/locate', { authorization: `Bearer ${'cd'.repeat(32)}` })), 401);
  await responseBody(await handler(request('/daily/locate')));
  assert.equal(authenticationCalls, 2);
});

test('locate and search use the assignment and saved locations of the authenticated owner', async () => {
  const handler = createDeviceHandler({ store, provider });
  const locate = await responseBody(await handler(request('/daily/locate')));
  assert.deepEqual(locate.data, {
    city_id: 'location_a', name: 'Bridgeville', name_cn: 'Bridgeville', name_en: 'Bridgeville',
    name_cn_tw: 'Bridgeville', country: 'Example', country_cn: 'Example', country_en: 'Example',
    country_cn_tw: 'Example', area_cn_second: '', timezone: 'Etc/UTC', timezone_gmt: 'GMT+0:00',
    coordinate: { latitude: '0', longitude: '0' },
  });
  const search = await responseBody(await handler(request('/daily/searchCity?name=ＲＩＶＥＲ')));
  assert.deepEqual(search.data.device.map(({ city_id }) => city_id), ['location_b']);
  const searchJapanese = await responseBody(await handler(request('/daily/searchCity?name=橋町')));
  assert.deepEqual(searchJapanese.data.device.map(({ city_id }) => city_id), ['location_a']);
  const response = await handler(request('/daily/weatherNow?city_id=location_c'));
  assert.deepEqual(await responseBody(response, 404), { code: 1005, desc: 'Unknown city' });
});

test('a failed location response record preserves the compatibility response', async () => {
  const handler = createDeviceHandler({
    store: {
      ...store,
      recordLocationResponse: async () => { throw new Error('Storage unavailable'); },
    },
    provider,
  });
  const locate = await responseBody(await handler(request('/daily/locate')));
  assert.equal(locate.data.city_id, localLocation.id);
});

test('valid cached city IDs use only the authenticated device’s synced coordinates', async () => {
  const synced = {
    ...assignment, source: 'sync', locationId: null, observedAt: device.updatedAt,
    location: { ...localLocation, id: null, latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' },
  };
  const seen = [];
  const requestedLocations = [];
  const handler = createDeviceHandler({
    store: {
      ...store,
      getAssignment: async (ownerId, deviceId) => ownerId === device.ownerId && deviceId === device.id ? synced : null,
      getLocation: async (...args) => {
        requestedLocations.push(args);
        return store.getLocation(...args);
      },
    },
    provider: {
      getWeather: async (place) => {
        seen.push(['weather', place]);
        return provider.getWeather();
      },
      getAirQuality: async (place) => {
        seen.push(['aqi', place]);
        return provider.getAirQuality();
      },
    },
  });
  const locate = await responseBody(await handler(request('/daily/locate')));
  assert.equal(locate.data.city_id, 'ab_device_a');
  assert.equal(locate.data.timezone_gmt, 'GMT+5:45');
  for (const authorization of [null, `Bearer ${'cd'.repeat(32)}`]) {
    const unauthenticated = await handler(request('/daily/weatherNow?city_id=101010100', { authorization }));
    assert.deepEqual(await responseBody(unauthenticated, 401), { code: 1003, desc: 'Unauthorized' });
  }
  for (const path of [
    '/daily/weatherNow?city_id=ab_device_a%2Fother',
    '/daily/weatherNow?city_id=ab_device_a&city_id=ab_device_b',
    '/daily/hourlyForecasts?city_id=ab_device_a',
  ]) await responseBody(await handler(request(path)), 400);
  assert.deepEqual(seen, []);

  const aliases = [
    locate.data.city_id, '101010100', 'ab_device_b', localLocation.id, savedLocation.id, privateLocation.id, 'ab_',
  ];
  const coordinates = { latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' };
  for (const cityId of aliases) {
    const query = `?city_id=${cityId}`;
    const current = await responseBody(await handler(request(`/daily/weatherNow${query}`)));
    assert.equal(current.data.city_id, cityId);
    assert.equal(current.data.city.timezone, coordinates.timezone);
    assert.equal(current.data.weather.aqi_us, 21);
    const hourly = await handler(request(`/daily/hourlyForecasts${query}&metric=weather`));
    assert.equal(hourly.headers.get('X-AirM-Freshness'), 'fresh');
    assert.equal((await responseBody(hourly)).data[0].temperature.value, 10);
    const dailyAqi = await responseBody(await handler(request(`/daily/dailyForecasts${query}&metric=aqi_us`)));
    assert.deepEqual(dailyAqi.data[0], { date, timestamp, min: 15, max: 27 });
  }
  assert.deepEqual(requestedLocations, []);
  assert.deepEqual(seen.filter(([metric]) => metric === 'weather').map(([, place]) => place),
    Array(aliases.length * 2).fill(coordinates));
  assert.deepEqual(seen.filter(([metric]) => metric === 'aqi').map(([, place]) => place),
    Array(aliases.length * 2).fill(coordinates));
});

test('current temperature, US AQI, and UV follow the latest sync with the same cached city ID', async () => {
  const first = { latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' };
  const second = { latitude: -22.91, longitude: -43.17, timezone: 'America/Sao_Paulo' };
  const readings = new Map([
    ['27.7,85.3', { temperature: 10, aqi_us: 21, ultraviolet: 0 }],
    ['-22.91,-43.17', { temperature: 28, aqi_us: 43, ultraviolet: 9 }],
  ]);
  const weatherPlaces = [];
  const aqiPlaces = [];
  let synced = {
    ...assignment, source: 'sync', locationId: null, observedAt: device.updatedAt,
    location: { ...localLocation, id: null, ...first },
  };
  const handler = createDeviceHandler({
    store: {
      ...store,
      getAssignment: async (ownerId, deviceId) => ownerId === device.ownerId && deviceId === device.id ? synced : null,
    },
    provider: {
      getWeather: async (place) => {
        weatherPlaces.push(place);
        const { temperature, ultraviolet } = readings.get(`${place.latitude},${place.longitude}`);
        return { ...(await provider.getWeather()), data: { ...weather, current: { ...weather.current, temperature, ultraviolet } } };
      },
      getAirQuality: async (place) => {
        aqiPlaces.push(place);
        const { aqi_us: value } = readings.get(`${place.latitude},${place.longitude}`);
        return { ...(await provider.getAirQuality()), data: { ...airQuality, current: { ...airQuality.current, value } } };
      },
    },
  });
  const cachedCity = '101010100';
  const readCurrent = async () => {
    const response = await handler(request(`/daily/weatherNow?city_id=${cachedCity}`));
    assert.equal(response.headers.get('X-AirM-Freshness'), 'fresh');
    const body = await responseBody(response);
    assert.equal(body.code, 0);
    assert.equal(body.data.city_id, cachedCity);
    const { temperature, aqi_us, ultraviolet } = body.data.weather;
    return { temperature, aqi_us, ultraviolet };
  };

  assert.deepEqual(await readCurrent(), readings.get('27.7,85.3'));
  synced = { ...synced, revision: 2, location: { ...synced.location, ...second } };
  assert.deepEqual(await readCurrent(), readings.get('-22.91,-43.17'));
  assert.deepEqual(weatherPlaces, [first, second]);
  assert.deepEqual(aqiPlaces, [first, second]);
});

test('only successful synced location and weather replies expose their assignment revision', async () => {
  const header = 'X-AirM-Location-Revision';
  const cachedId = '101010100';
  const routes = [
    '/daily/locate', `/daily/weatherNow?city_id=${cachedId}`,
    ...['hourly', 'daily'].flatMap((period) => ['weather', 'aqi_us']
      .map((metric) => `/daily/${period}Forecasts?city_id=${cachedId}&metric=${metric}`)),
  ];
  let synced = { ...assignment, source: 'sync', locationId: null, observedAt: device.updatedAt };
  let reads = 0;
  let failedUpstream = false;
  const seen = [];
  const handler = createDeviceHandler({
    store: { ...store, getAssignment: async () => { reads++; return synced; } },
    provider: {
      getWeather: async (place) => {
        if (failedUpstream) throw new Error('Provider unavailable');
        seen.push(place);
        return provider.getWeather();
      },
      getAirQuality: async (place) => {
        seen.push(place);
        return provider.getAirQuality();
      },
    },
  });

  for (const [revision, latitude, longitude] of [[1, 8.5, 9.7], [2, -22.91, -43.17]]) {
    const point = { latitude, longitude, timezone: localLocation.timezone };
    synced = { ...synced, revision, location: { ...localLocation, id: null, ...point } };
    seen.length = 0;
    for (const [index, path] of routes.entries()) {
      const priorReads = reads;
      const response = await handler(request(path));
      const { data } = await responseBody(response);
      assert.equal(response.headers.get(header), String(revision));
      assert.equal(reads, priorReads + 1);
      if (index === 0) {
        assert.equal(data.city_id, 'ab_device_a');
        assert.deepEqual(data.coordinate, { latitude: String(latitude), longitude: String(longitude) });
      } else if (index === 1) {
        assert.equal(data.city_id, cachedId);
      }
    }
    assert.deepEqual(seen, Array(6).fill(point));
  }

  failedUpstream = true;
  const upstreamError = await handler(request(routes[1]));
  await responseBody(upstreamError, 502);
  assert.equal(upstreamError.headers.get(header), null);
  failedUpstream = false;
  const authError = await handler(request(routes[0], { authorization: null }));
  await responseBody(authError, 401);
  assert.equal(authError.headers.get(header), null);

  for (const revision of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    synced = { ...synced, revision };
    const response = await handler(request(routes[0]));
    await responseBody(response);
    assert.equal(response.headers.get(header), null);
  }

  synced = assignment;
  for (const path of routes) {
    const response = await handler(request(path.replace(cachedId, localLocation.id)));
    await responseBody(response);
    assert.equal(response.headers.get(header), null);
  }
});

test('devices without a synced assignment only resolve their own saved city IDs', async () => {
  for (const getAssignment of [store.getAssignment, async () => null]) {
    const handler = createDeviceHandler({ store: { ...store, getAssignment }, provider });
    const saved = await responseBody(await handler(request('/daily/weatherNow?city_id=location_b')));
    assert.equal(saved.data.city_id, 'location_b');
    for (const id of ['101010100', 'ab_device_a', 'ab_device_b', 'location_c']) {
      const unknown = await handler(request(`/daily/dailyForecasts?city_id=${id}&metric=weather`));
      assert.deepEqual(await responseBody(unknown, 404), { code: 1005, desc: 'Unknown city' });
    }
  }
});

test('live successes preserve the known forecast shapes and US AQI on all four forecasts', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: timestamp * 1000 + 30_000 });
  const handler = createDeviceHandler({ store, provider });
  const locate = await responseBody(await handler(request('/daily/locate')));
  const searchCity = await responseBody(await handler(request('/daily/searchCity?name=Bridgeville')));
  const query = '?city_id=location_a';
  const currentResponse = await handler(request(`/daily/weatherNow${query}`));
  assert.equal(currentResponse.headers.get('X-AirM-Freshness'), 'fresh');
  const weatherNow = await responseBody(currentResponse);
  const currentFixture = fixture('weather-now');
  assert.deepEqual(weatherNow, {
    ...currentFixture,
    data: {
      ...currentFixture.data,
      city_id: 'location_a',
      weather: { ...currentFixture.data.weather, aqi: null, vehicle_limit: { type: null } },
    },
  });

  const results = {};
  for (const [period, metric, name, key] of [
    ['hourly', 'weather', 'hourly-weather', 'hourlyWeather'],
    ['daily', 'weather', 'daily-weather', 'dailyWeather'],
    ['hourly', 'aqi_us', 'hourly-aqi-us', 'hourlyAqiUs'],
    ['daily', 'aqi_us', 'daily-aqi-us', 'dailyAqiUs'],
  ]) {
    const response = await handler(request(`/daily/${period}Forecasts${query}&metric=${metric}`));
    assert.equal(response.headers.get('X-AirM-Freshness'), 'fresh');
    results[key] = await responseBody(response);
    const expected = fixture(name);
    assert.deepEqual(results[key], { ...expected, data: expected.data.slice(0, 1) });
  }
  assert.doesNotThrow(() => fixtureSet.parse({
    locate, searchCity, ...results,
    weatherNow: { ...currentFixture, data: { ...currentFixture.data, city_id: 'location_a' } },
  }));
});

test('live weather routes preserve all 24 hours and 15 local dates from the provider', async () => {
  const hourSeconds = 3600;
  const daySeconds = 24 * hourSeconds;
  const upstreamStart = Date.parse('2026-11-30T00:00:00Z') / 1000;
  const time = Array.from({ length: 17 * 24 }, (_, hour) => upstreamStart + hour * hourSeconds);
  const liveProvider = createOpenMeteoProvider({
    now: () => Date.parse('2026-12-01T20:14:00Z'),
    fetch: async () => Response.json({
      hourly: {
        time,
        temperature_2m: time.map((_, hour) => hour / 8),
        relative_humidity_2m: time.map(() => 50),
        weather_code: time.map(() => 3),
        is_day: time.map(() => 1),
        uv_index: time.map(() => 0),
      },
    }),
  });
  const handler = createDeviceHandler({
    store: { ...store, getLocation: async () => ({ ...localLocation, timezone: 'Asia/Tokyo' }) },
    provider: liveProvider,
  });
  const query = '?city_id=location_a&metric=weather';

  // Tokyo is nine hours ahead of UTC. Derive wire expectations from the UTC
  // start of each window to check both boundaries and every row in between.
  const toTokyoDatetime = (seconds) => new Date((seconds + 9 * hourSeconds) * 1000)
    .toISOString().slice(0, 16).replace('T', ' ');
  const firstHour = Date.parse('2026-12-01T20:00:00Z') / 1000;
  const firstDay = Date.parse('2026-12-01T15:00:00Z') / 1000;

  const hourly = await responseBody(await handler(request(`/daily/hourlyForecasts${query}`)));
  const daily = await responseBody(await handler(request(`/daily/dailyForecasts${query}`)));
  assert.equal(hourly.code, 0);
  assert.equal(daily.code, 0);
  assert.deepEqual(
    hourly.data.map((row) => [row.datetime, row.timestamp, row.temperature]),
    Array.from({ length: 24 }, (_, hour) => {
      const timestamp = firstHour + hour * hourSeconds;
      const datetime = toTokyoDatetime(timestamp);
      return [datetime, timestamp, { datetime, timestamp, value: (44 + hour) / 8 }];
    }),
  );
  assert.deepEqual(
    daily.data.map((row) => [row.date, row.timestamp, row.temperature]),
    Array.from({ length: 15 }, (_, day) => {
      const timestamp = firstDay + day * daySeconds;
      const date = toTokyoDatetime(timestamp).slice(0, 10);
      const min = (39 + day * 24) / 8;
      return [date, timestamp, { date, timestamp, min, max: min + 23 / 8, avg: min + 23 / 16 }];
    }),
  );
});

test('known routes reject unsupported metrics, duplicate keys, extra keys, and bad encodings', async () => {
  const handler = createDeviceHandler({ store, provider });
  for (const path of [
    '/daily/locate?city_id=location_a',
    '/daily/searchCity?name=Tokyo&name=Osaka',
    '/daily/searchCity?name=%F0%28%8C%28',
    '/daily/searchCity?name=%00',
    '/daily/searchCity?name=%0ATokyo',
    '/daily/weatherNow?city_id=location_a&metric=weather',
    '/daily/weatherNow?city_id=location_a%2Fother',
    '/daily/hourlyForecasts?city_id=location_a',
    '/daily/dailyForecasts?city_id=location_a&metric=weather&metric=aqi_us',
  ]) await responseBody(await handler(request(path)), 400);

  for (const metric of ['aqi', 'humidity']) {
    const response = await handler(request(`/daily/hourlyForecasts?city_id=location_a&metric=${metric}`));
    assert.deepEqual(await responseBody(response, 400), { code: 1009, desc: 'Unsupported metric' });
  }
  for (const path of ['/daily/now', '/daily/locate/', '/daily/locate-other', '/firmware/update']) {
    await responseBody(await handler(request(path)), 404);
  }
  const method = await handler(request('/daily/locate', { method: 'POST' }));
  assert.equal(method.headers.get('Allow'), 'GET');
  await responseBody(method, 405);
});

test('weather now keeps the request day when a stale forecast is served after local midnight', async (t) => {
  const requestTime = Date.parse('2026-12-02T14:59:59Z');
  const midnight = Date.parse('2026-12-02T15:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: requestTime });
  const location = { ...localLocation, timezone: 'Asia/Tokyo' };
  const observation = Date.parse('2026-12-02T14:00:00Z') / 1000;
  const time = [Date.parse('2026-12-01T15:00:00Z') / 1000, observation, midnight / 1000];
  let providerTime = requestTime - 60_000;
  let refreshFails = false;
  const liveProvider = createOpenMeteoProvider({
    now: () => providerTime,
    weatherFreshMs: 1_000,
    fetch: async (input) => {
      if (new URL(input).hostname === 'air-quality-api.open-meteo.com') {
        return Response.json({ hourly: { time } });
      }
      if (refreshFails) {
        providerTime = midnight + 1_000;
        return new Response(null, { status: 503 });
      }
      return Response.json({
        current: { time: observation, temperature_2m: 16 },
        hourly: { time, temperature_2m: [8, 16, 30] },
      });
    },
  });
  const snapshots = new Map();
  const kvProvider = withProviderKv(liveProvider, {
    get: async (key) => snapshots.get(key) ?? null,
    put: async (key, value) => { snapshots.set(key, value); },
  });
  await kvProvider.getWeather(location);
  providerTime = requestTime;
  refreshFails = true;
  const handler = createDeviceHandler({
    store: { ...store, getLocation: async () => location },
    provider: kvProvider,
  });

  const response = await handler(request('/daily/weatherNow?city_id=location_a'));
  const { data } = await responseBody(response);
  assert.equal(response.headers.get('X-AirM-Freshness'), 'stale');
  assert.equal(data.city.timezoneFmt, 'UTC+9');
  assert.equal(data.weather.pub_time, observation);
  assert.equal(data.weather.temp_max, 16);
  assert.equal(data.weather.temp_min, 8);
});

test('missing weather and AQI readings stay null and any stale now dataset marks the response stale', async () => {
  const handler = createDeviceHandler({
    store,
    provider: {
      getWeather: async () => ({
        data: {
          current: null,
          hourly: [{ ...weather.hourly[0], skycon: null, temperature: null, humidity: null }],
          daily: [],
        },
        fetchedAt: timestamp,
        freshness: 'fresh',
      }),
      getAirQuality: async () => ({ data: { current: null, hourly: [], daily: [] }, fetchedAt: timestamp, freshness: 'stale' }),
    },
  });
  const query = '?city_id=location_a';
  const now = await handler(request(`/daily/weatherNow${query}`));
  assert.equal(now.headers.get('X-AirM-Freshness'), 'stale');
  assert.deepEqual((await responseBody(now)).data.weather, {
    pub_time: null, skycon: null, temp_max: null, temp_min: null, temperature: null,
    aqi: null, aqi_us: null, ultraviolet: null, vehicle_limit: { type: null },
  });
  const forecast = await responseBody(await handler(request(`/daily/hourlyForecasts${query}&metric=weather`)));
  assert.equal(forecast.data[0].skycon.value, null);
  assert.equal(forecast.data[0].temperature.value, null);
  assert.equal(forecast.data[0].humidity.value, null);
});

test('an upstream exception returns a stable 502 without including location or bearer details', async () => {
  const handler = createDeviceHandler({
    store,
    provider: {
      ...provider,
      getAirQuality: async () => { throw new Error(`failure for ${token} at 27.7,85.3`); },
    },
  });
  const response = await handler(request('/daily/weatherNow?city_id=location_b'));
  assert.equal(response.headers.get('X-AirM-Freshness'), null);
  assert.deepEqual(await responseBody(response, 502), { code: 1007, desc: 'Forecast service unavailable' });
});
