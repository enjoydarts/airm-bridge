import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProviderKv } from '../apps/api/provider-kv.ts';
import { createOpenMeteoProvider } from '../packages/providers/index.ts';

const hourMs = 3_600_000;

function sharedCache(start) {
  let clock = Date.parse(start);
  let failing = false;
  const entries = new Map();
  const writes = [];
  const requests = [];
  const kv = {
    get: async (key) => entries.get(key) ?? null,
    put: async (key, value, options) => {
      entries.set(key, value);
      writes.push({ key, value, options });
    },
  };
  const createIsolate = () => withProviderKv(createOpenMeteoProvider({
    now: () => clock,
    fetch: async (url) => {
      requests.push(url);
      if (failing) return new Response(null, { status: 502 });
      if (url.hostname === 'geocoding-api.open-meteo.com') return Response.json({ results: [] });
      const firstHour = Math.floor(clock / hourMs) - 25;
      const hours = url.hostname === 'api.open-meteo.com' ? 17 * 24 : 7 * 24;
      const time = Array.from({ length: hours }, (_, index) => (firstHour + index) * 3600);
      const secret = 'fixture-private-sentinel';
      return Response.json({
        latitude: 35.68951, longitude: 139.69171, unknown: secret,
        current: {
          time: Math.floor(clock / 1000), temperature_2m: 12, us_aqi: 11,
          pm2_5: 20, unknown: secret,
        },
        hourly: {
          time, temperature_2m: time.map((_, index) => index % 2 === 0 ? 0 : null),
          us_aqi: time.map((_, index) => index % 2 === 0 ? null : 11),
          pm2_5: time.map(() => 20), unknown: [secret],
        },
      });
    },
  }), kv);

  return {
    createIsolate, entries, writes, requests,
    setTime: (time) => { clock = Date.parse(time); },
    fail: () => { failing = true; },
  };
}

test('KV reprojects fresh and stale forecasts across a local day rollover', async () => {
  const cache = sharedCache('2026-12-06T14:49:00Z');
  const location = { latitude: 35.68951, longitude: 139.69171, timezone: 'Asia/Tokyo' };
  const initial = cache.createIsolate();
  const weather = await initial.getWeather(location);
  const aq = await initial.getAirQuality(location);
  assert.equal(weather.data.daily[0].date, '2026-12-06');

  cache.setTime('2026-12-06T15:03:00Z');
  cache.fail();
  const next = cache.createIsolate();
  const fresh = await next.getWeather(location);
  assert.equal(fresh.freshness, 'fresh');
  assert.equal(fresh.fetchedAt, weather.fetchedAt);
  assert.equal(fresh.data.hourly[0].datetime, '2026-12-07 00:00');
  assert.equal(cache.requests.length, 2);

  cache.setTime('2026-12-06T15:22:00Z');
  const restarted = cache.createIsolate();
  for (const [current, first, days] of [
    [await restarted.getWeather(location), weather, 15],
    [await restarted.getAirQuality(location), aq, 5],
  ]) {
    assert.equal(current.freshness, 'stale');
    assert.equal(current.fetchedAt, first.fetchedAt);
    assert.equal(current.data.hourly.length, 24);
    assert.equal(current.data.daily.length, days);
    assert.equal(current.data.daily[0].date, '2026-12-07');
    assert.equal(current.data.daily[0].timestamp, Date.parse('2026-12-06T15:00:00Z') / 1000);
  }
  assert.deepEqual(fresh.data.daily[0].temperature.coverage, { availableHours: 12, expectedHours: 24 });
  assert.equal(fresh.data.daily[0].temperature.min, 0);
  assert.equal(fresh.data.hourly[1].temperature, null);
  assert.equal(cache.writes.length, 2);
  for (const { key, value, options } of cache.writes) {
    assert.match(key, /^airm:provider:v2:[0-9a-f]{64}$/);
    assert.doesNotMatch(value, /35\.68951|139\.69171|fixture-private-sentinel|pm2_5|unknown/);
    assert.equal(options.expirationTtl, 7200);
  }

  cache.setTime('2026-12-06T16:48:59Z');
  assert.equal((await cache.createIsolate().getWeather(location)).freshness, 'stale');
  cache.setTime('2026-12-06T16:49:00Z');
  await assert.rejects(cache.createIsolate().getWeather(location), /Open-Meteo data unavailable/);
  assert.equal(cache.writes.length, 2);
});

test('a stale snapshot reprojects across the spring DST hour with complete coverage accounting', async () => {
  const cache = sharedCache('2026-03-08T06:26:00Z');
  const location = { latitude: 40.71, longitude: -74.01, timezone: 'America/New_York' };
  const first = await cache.createIsolate().getAirQuality(location);
  assert.equal(first.data.hourly[0].datetime, '2026-03-08 01:00');
  cache.setTime('2026-03-08T07:05:00Z');
  cache.fail();
  const result = await cache.createIsolate().getAirQuality(location);
  assert.equal(result.freshness, 'stale');
  assert.equal(result.fetchedAt, first.fetchedAt);
  assert.equal(result.data.hourly[0].datetime, '2026-03-08 03:00');
  assert.equal(result.data.hourly[0].timestamp, Date.parse('2026-03-08T07:00:00Z') / 1000);
  assert.equal(result.data.daily[0].coverage.expectedHours, 23);
  assert.equal(result.data.hourly.length, 24);
  assert.equal(result.data.hourly[0].value, null);
  assert.equal(result.data.daily[0].min, 11);
  assert.equal(cache.writes.length, 1);
});

test('oversized, invalid and future snapshots are unavailable during an outage', async () => {
  const start = '2026-12-06T14:49:00Z';
  const cache = sharedCache(start);
  const location = { latitude: 35, longitude: 139, timezone: 'Asia/Tokyo' };
  await cache.createIsolate().getWeather(location);
  const { key, value } = cache.writes[0];
  const snapshot = JSON.parse(value);
  cache.fail();
  for (const candidate of [
    ' '.repeat(128 * 1024) + value,
    JSON.stringify({ ...snapshot, data: { hourly: { time: 'invalid' } } }),
    JSON.stringify({ ...snapshot, fetchedAtMs: Date.parse(start) + 1 }),
  ]) {
    cache.entries.set(key, candidate);
    await assert.rejects(cache.createIsolate().getWeather(location), /Open-Meteo data unavailable/);
  }
  assert.equal(cache.writes.length, 1);
});

test('forward geocoding never reads or writes shared forecast KV', async () => {
  let kvCalls = 0;
  const provider = createOpenMeteoProvider({ fetch: async () => Response.json({ results: [] }) });
  const isolate = withProviderKv(provider, {
    get: async () => { kvCalls++; },
    put: async () => { kvCalls++; },
  });
  assert.deepEqual((await isolate.searchPlaces('Tokyo')).data, []);
  assert.equal(kvCalls, 0);
});
