import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenMeteoProvider, OpenMeteoUnavailableError } from '../packages/providers/index.ts';

const tokyo = { latitude: 35.68, longitude: 139.69, timezone: 'Asia/Tokyo' };
const newYork = { latitude: 40.71, longitude: -74.01, timezone: 'America/New_York' };
const seconds = (iso) => Date.parse(iso) / 1000;
const utcHours = (iso, count) => Array.from({ length: count }, (_, i) => seconds(iso) + i * 3600);

function weather(hourly, current = {}) {
  return Response.json({
    latitude: 35.7,
    longitude: 139.7,
    generationtime_ms: 0.1,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    elevation: 40,
    current_units: { time: 'unixtime', interval: 'seconds', temperature_2m: '°C' },
    current: { interval: 900, ...current },
    hourly_units: { time: 'unixtime', temperature_2m: '°C', relative_humidity_2m: '%' },
    hourly,
  });
}

function airQuality(time, usAqi, current = {}) {
  return Response.json({
    latitude: 40.7,
    longitude: -74,
    generationtime_ms: 0.1,
    utc_offset_seconds: 0,
    timezone: 'GMT',
    timezone_abbreviation: 'GMT',
    current_units: { time: 'unixtime', interval: 'seconds', us_aqi: 'USAQI' },
    current: { interval: 3600, ...current },
    hourly_units: { time: 'unixtime', us_aqi: 'USAQI' },
    hourly: { time, us_aqi: usAqi },
  });
}

test('weather provides localized timestamps, Celsius, humidity fractions, and the intended horizons', async () => {
  const time = utcHours('2026-12-01T00:00:00Z', 16 * 24);
  const provider = createOpenMeteoProvider({
    now: () => Date.parse('2026-12-01T20:14:00Z'),
    fetch: async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin + url.pathname, 'https://api.open-meteo.com/v1/forecast');
      assert.equal(url.searchParams.get('latitude'), '35.68');
      assert.equal(url.searchParams.get('longitude'), '139.69');
      assert.equal(url.searchParams.get('timezone'), 'UTC');
      assert.equal(url.searchParams.get('timeformat'), 'unixtime');
      assert.equal(url.searchParams.get('temperature_unit'), 'celsius');
      assert.equal(url.searchParams.get('past_days'), '1');
      assert.equal(url.searchParams.get('forecast_days'), '16');
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.credentials, 'omit');
      assert.equal(new Headers(init.headers).get('authorization'), null);
      return weather({
        time,
        temperature_2m: time.map((_, index) => index === 20 ? 5 : 9),
        relative_humidity_2m: time.map((_, index) => index === 20 ? 40 : 80),
        weather_code: time.map((_, index) => index === 20 ? 95 : 0),
        is_day: time.map((_, index) => index % 24 >= 22 || index % 24 < 9 ? 1 : 0),
        uv_index: time.map(() => 0),
      }, {
        time: seconds('2026-12-01T20:00:00Z'),
        temperature_2m: 0,
        relative_humidity_2m: 40,
        weather_code: 1,
        is_day: 0,
        uv_index: 0,
      });
    },
  });

  const result = await provider.getWeather(tokyo);
  assert.equal(result.freshness, 'fresh');
  assert.equal(result.fetchedAt, seconds('2026-12-01T20:14:00Z'));
  assert.deepEqual(result.data.current, {
    timestamp: seconds('2026-12-01T20:00:00Z'), date: '2026-12-02', datetime: '2026-12-02 05:00',
    temperature: 0, humidity: 0.4, skycon: 'PARTLY_CLOUDY_NIGHT', ultraviolet: 0,
  });
  assert.equal(result.data.hourly.length, 24);
  assert.equal(result.data.hourly[0].skycon, 'THUNDERSTORM');
  assert.equal(result.data.hourly[23].datetime, '2026-12-03 04:00');
  assert.equal(result.data.daily.length, 15);
  assert.equal(result.data.daily[14].date, '2026-12-16');
  const { humidity: { avg, ...humidity }, ...day } = result.data.daily[0];
  assert.deepEqual({ ...day, humidity }, {
    date: '2026-12-02',
    timestamp: seconds('2026-12-01T15:00:00Z'),
    skycon: { value: 'CLEAR_DAY', day: 'CLEAR_DAY', night: 'CLEAR_NIGHT' },
    temperature: { min: 5, max: 9, avg: 212 / 24, coverage: { availableHours: 24, expectedHours: 24 } },
    humidity: { min: 0.4, max: 0.8, coverage: { availableHours: 24, expectedHours: 24 } },
  });
  assert.ok(Math.abs(avg - 18.8 / 24) < 1e-12);
});

test('malformed and missing weather readings stay null while empty hourly arrays remain valid', async () => {
  const time = utcHours('2026-12-02T00:00:00Z', 4);
  let upstream = weather({
    time, temperature_2m: [null, '12', 0], relative_humidity_2m: [101, -1, 0, 50],
    weather_code: [123, 0, 61, 73], is_day: [1, null, 1, 0], uv_index: [-1],
  });
  const provider = createOpenMeteoProvider({
    now: () => Date.parse('2026-12-02T00:05:00Z'),
    fetch: async () => upstream,
  });
  const { data } = await provider.getWeather({ ...tokyo, timezone: 'UTC' });
  assert.equal(data.current, null);
  assert.deepEqual(data.hourly.map((row) => [
    row.temperature, row.humidity, row.skycon, row.ultraviolet,
  ]), [
    [null, null, null, null],
    [null, null, null, null],
    [0, 0, 'RAIN', null],
    [null, 0.5, 'SNOW', null],
  ]);
  assert.deepEqual(data.daily[0].temperature, {
    min: 0, max: 0, avg: 0, coverage: { availableHours: 1, expectedHours: 24 },
  });
  assert.deepEqual(data.daily[0].humidity, {
    min: 0, max: 0.5, avg: 0.25, coverage: { availableHours: 2, expectedHours: 24 },
  });
  upstream = weather({ time: [] });
  assert.deepEqual((await provider.getWeather(newYork)).data, {
    current: null, hourly: [], daily: [],
  });
});

test('air quality preserves the skipped hour on a 23-hour local day and models US AQI separately', async () => {
  const time = utcHours('2026-03-08T05:00:00Z', 6 * 24);
  const provider = createOpenMeteoProvider({
    now: () => Date.parse('2026-03-08T05:15:00Z'),
    fetch: async (input) => {
      const url = new URL(input);
      assert.equal(url.origin + url.pathname, 'https://air-quality-api.open-meteo.com/v1/air-quality');
      assert.equal(url.searchParams.get('current'), 'us_aqi');
      assert.equal(url.searchParams.get('hourly'), 'us_aqi');
      assert.equal(url.searchParams.get('timeformat'), 'unixtime');
      assert.equal(url.searchParams.get('past_days'), '1');
      assert.equal(url.searchParams.get('forecast_days'), '6');
      return airQuality(time, time.map((_, i) => [0, 9.6, null, -1][i % 4]), {
        time: seconds('2026-03-08T05:00:00Z'), us_aqi: 27.5,
      });
    },
  });

  const { data } = await provider.getAirQuality(newYork);
  assert.deepEqual(data.current, {
    timestamp: seconds('2026-03-08T05:00:00Z'), date: '2026-03-08', datetime: '2026-03-08 00:00',
    value: 28,
  });
  assert.equal(data.hourly.length, 24);
  assert.deepEqual(data.hourly.slice(0, 4).map((row) => [row.datetime, row.value]), [
    ['2026-03-08 00:00', 0], ['2026-03-08 01:00', 10],
    ['2026-03-08 03:00', null], ['2026-03-08 04:00', null],
  ]);
  assert.equal(data.daily.length, 5);
  assert.deepEqual(data.daily[0], {
    date: '2026-03-08', timestamp: seconds('2026-03-08T05:00:00Z'),
    min: 0, max: 10, coverage: { availableHours: 12, expectedHours: 23 },
  });
  assert.equal(data.daily[1].timestamp, seconds('2026-03-09T04:00:00Z'));
});

test('repeated DST wall hours remain distinct and both contribute to the 25-hour aggregate', async () => {
  const time = utcHours('2026-11-01T04:00:00Z', 25);
  const provider = createOpenMeteoProvider({
    now: () => Date.parse('2026-11-01T04:15:00Z'),
    fetch: async () => airQuality(time, time.map((_, i) => i)),
  });
  const { data } = await provider.getAirQuality(newYork);
  assert.equal(data.hourly[1].datetime, '2026-11-01 01:00');
  assert.equal(data.hourly[2].datetime, '2026-11-01 01:00');
  assert.equal(data.hourly[1].timestamp, seconds('2026-11-01T05:00:00Z'));
  assert.equal(data.hourly[2].timestamp, seconds('2026-11-01T06:00:00Z'));
  assert.deepEqual(data.daily[0].coverage, { availableHours: 25, expectedHours: 25 });
  assert.equal(data.daily[0].max, 24);
});

test('a UTC hourly grid preserves fractional local offsets and the exact local-day boundary', async () => {
  const time = utcHours('2026-12-02T18:00:00Z', 25);
  const provider = createOpenMeteoProvider({
    now: () => Date.parse('2026-12-02T18:12:00Z'),
    fetch: async () => weather({ time, temperature_2m: time.map(() => 10) }),
  });
  const { data } = await provider.getWeather({ latitude: 27.7, longitude: 85.3, timezone: 'Asia/Kathmandu' });
  assert.equal(data.hourly[0].datetime, '2026-12-02 23:45');
  assert.equal(data.hourly[1].datetime, '2026-12-03 00:45');
  assert.equal(data.daily[1].timestamp, seconds('2026-12-02T18:15:00Z'));
  assert.deepEqual(data.daily[1].temperature.coverage, { availableHours: 24, expectedHours: 24 });
});

test('a local day that skips midnight starts at its first representable time', async () => {
  const time = utcHours('2026-09-06T04:00:00Z', 24);
  const provider = createOpenMeteoProvider({
    now: () => Date.parse('2026-09-06T04:15:00Z'),
    fetch: async () => airQuality(time, time.map(() => 10)),
  });
  const { data } = await provider.getAirQuality({ latitude: -33.45, longitude: -70.65, timezone: 'America/Santiago' });
  assert.equal(data.hourly[0].datetime, '2026-09-06 01:00');
  assert.equal(data.daily[0].timestamp, seconds('2026-09-06T04:00:00Z'));
  assert.deepEqual(data.daily[0].coverage, { availableHours: 23, expectedHours: 23 });
});

test('freshness expiry, concurrent deduplication, 429 backoff, and stale expiry use a shared cache', async () => {
  let now = Date.parse('2026-12-02T00:00:00Z');
  const time = utcHours('2026-12-02T00:00:00Z', 24);
  let calls = 0;
  const provider = createOpenMeteoProvider({
    now: () => now,
    weatherFreshMs: 1000,
    maxStaleMs: 10_000,
    fetch: async () => {
      calls++;
      if (calls === 1) return weather({ time });
      return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    },
  });
  const [first, second] = await Promise.all([provider.getWeather(tokyo), provider.getWeather(tokyo)]);
  assert.equal(calls, 1);
  assert.deepEqual(first, second);
  now += 900;
  assert.equal((await provider.getWeather(tokyo)).freshness, 'fresh');
  assert.equal(calls, 1);
  now += 100;
  assert.equal((await provider.getWeather(tokyo)).freshness, 'stale');
  assert.equal(calls, 2);
  assert.equal((await provider.getWeather(tokyo)).fetchedAt, first.fetchedAt);
  await assert.rejects(provider.getWeather(newYork), OpenMeteoUnavailableError);
  assert.equal(calls, 2);
  now += 9_000;
  await assert.rejects(provider.getWeather(tokyo), OpenMeteoUnavailableError);
  assert.equal(calls, 2);
  now += 60_000;
  await assert.rejects(provider.getWeather(tokyo), OpenMeteoUnavailableError);
  assert.equal(calls, 3);
});

test('5xx and invalid response shapes use stale data, then refresh after backoff', async () => {
  let now = Date.parse('2026-12-02T00:00:00Z');
  let calls = 0;
  const provider = createOpenMeteoProvider({
    now: () => now,
    airQualityFreshMs: 1000,
    fetch: async () => {
      calls++;
      if (calls === 2) return new Response(null, { status: 502 });
      if (calls === 3) return Response.json({ hourly: {} });
      return airQuality([seconds('2026-12-02T00:00:00Z')], [calls]);
    },
  });
  assert.equal((await provider.getAirQuality(tokyo)).data.hourly[0].value, 1);
  now += 1000;
  assert.equal((await provider.getAirQuality(tokyo)).freshness, 'stale');
  assert.equal((await provider.getAirQuality(tokyo)).freshness, 'stale');
  assert.equal(calls, 2);
  now += 60_000;
  const malformed = await provider.getAirQuality(tokyo);
  assert.equal(malformed.freshness, 'stale');
  assert.equal(malformed.data.hourly[0].value, 1);
  now += 120_000;
  const recovered = await provider.getAirQuality(tokyo);
  assert.equal(recovered.freshness, 'fresh');
  assert.equal(recovered.data.hourly[0].value, 4);
});

test('a cached forecast advances the display window at a local midnight', async () => {
  let now = Date.parse('2026-12-02T14:59:00Z');
  let calls = 0;
  const time = utcHours('2026-12-02T00:00:00Z', 48);
  const provider = createOpenMeteoProvider({
    now: () => now,
    fetch: async () => {
      calls++;
      return weather({ time });
    },
  });
  const previous = await provider.getWeather(tokyo);
  now += 60_000;
  const latest = await provider.getWeather(tokyo);
  assert.equal(calls, 1);
  assert.equal(previous.data.hourly[0].datetime, '2026-12-02 23:00');
  assert.equal(previous.data.daily[0].date, '2026-12-02');
  assert.equal(latest.data.hourly[0].datetime, '2026-12-03 00:00');
  assert.equal(latest.data.daily[0].date, '2026-12-03');
  assert.equal(latest.fetchedAt, previous.fetchedAt);
});

test('timeout bounds both fetch and response parsing and aborts the upstream operation', async () => {
  for (const hangAt of ['fetch', 'body']) {
    let signal;
    const provider = createOpenMeteoProvider({
      timeoutMs: 20,
      fetch: async (_url, init) => {
        signal = init.signal;
        if (hangAt === 'fetch') return new Promise(() => {});
        return new Response(new ReadableStream(), { headers: { 'Content-Type': 'application/json' } });
      },
    });
    await assert.rejects(provider.getWeather(tokyo), OpenMeteoUnavailableError);
    assert.equal(signal.aborted, true);
  }
});

test('the bounded cache evicts the least recently used entry', async () => {
  let calls = 0;
  const provider = createOpenMeteoProvider({
    maxEntries: 2,
    fetch: async () => {
      calls++;
      return weather({ time: [] });
    },
  });
  const london = { latitude: 51.5, longitude: -0.12, timezone: 'Europe/London' };
  await provider.getWeather(tokyo);
  await provider.getWeather(newYork);
  await provider.getWeather(tokyo);
  await provider.getWeather(london);
  await provider.getWeather(tokyo);
  assert.equal(calls, 3);
  await provider.getWeather(newYork);
  assert.equal(calls, 4);
});

test('forward geocoding escapes the name, drops invalid results, and accepts no matches', async () => {
  let calls = 0;
  const provider = createOpenMeteoProvider({
    fetch: async (input) => {
      calls++;
      const url = new URL(input);
      assert.equal(url.origin + url.pathname, 'https://geocoding-api.open-meteo.com/v1/search');
      if (url.searchParams.get('name') === 'Somewhere else') return Response.json({ generationtime_ms: 1 });
      assert.equal(url.searchParams.get('name'), '東京 & Tokyo');
      assert.equal(url.searchParams.get('language'), 'ja');
      assert.equal(url.searchParams.size, 3);
      return Response.json({
        generationtime_ms: 1,
        results: [
          { id: 1850147, name: '東京', latitude: 35.68, longitude: 139.69, timezone: 'Asia/Tokyo',
            country: '日本', country_code: 'JP', admin1: '東京都', feature_code: 'PPLC' },
          { id: 1, name: 'Invalid', latitude: 91, longitude: 0, timezone: 'Invalid/Zone' },
        ],
      });
    },
  });
  assert.deepEqual((await provider.searchPlaces(' 東京 & Tokyo ', 'ja')).data, [
    { id: 1850147, name: '東京', ...tokyo, country: '日本', countryCode: 'JP', region: '東京都' },
  ]);
  assert.deepEqual((await provider.searchPlaces('Somewhere else')).data, []);
  assert.deepEqual((await provider.searchPlaces('区')).data, []);
  assert.equal(calls, 2);
});

test('invalid coordinates or a non-IANA timezone fail before making a request', async () => {
  let calls = 0;
  const provider = createOpenMeteoProvider({ fetch: async () => { calls++; return weather({ time: [] }); } });
  await assert.rejects(provider.getWeather({ ...tokyo, timezone: '+09:00' }), RangeError);
  await assert.rejects(provider.getAirQuality({ ...tokyo, latitude: Infinity }), RangeError);
  assert.equal(calls, 0);
});
