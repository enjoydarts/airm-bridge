import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withProviderKv } from '../apps/api/provider-kv.ts';

test('shares projected provider data across isolates while preserving provider freshness and privacy', async () => {
  const entries = new Map();
  const writes = [];
  const cache = {
    get: (key) => Promise.resolve(entries.get(key) ?? null),
    put: (key, value, options) => {
      writes.push({ key, value, options });
      entries.set(key, JSON.parse(value));
      return Promise.resolve();
    },
  };
  let now = Date.parse('2026-12-06T14:49:00Z');
  let calls = 0;
  let fail = false;
  const provider = {
    getWeather: async () => {
      calls += 1;
      if (fail) throw new Error('provider unavailable');
      return { data: { current: null, hourly: [], daily: [] }, freshness: 'fresh', fetchedAt: now / 1000 };
    },
    getAirQuality: async () => { throw new Error('unexpected air quality lookup'); },
    searchPlaces: async () => ({ data: [], freshness: 'fresh', fetchedAt: null }),
  };
  const location = { latitude: 35.68951, longitude: 139.69171, timezone: 'Asia/Tokyo' };
  const getProvider = () => withProviderKv(provider, cache, () => now);

  const result = await getProvider().getWeather(location);
  assert.deepEqual(await getProvider().getWeather(location), result);
  assert.equal(calls, 1);
  assert.equal(writes.length, 1);
  assert.match(writes[0].key, /^airm:provider:v1:[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(writes[0]), /35\.68951|139\.69171/);
  assert.equal(writes[0].options.expirationTtl, 7200);

  now += 9 * 60 * 1000;
  fail = true;
  assert.equal((await getProvider().getWeather(location)).freshness, 'fresh');
  now += 10 * 60 * 1000;
  await assert.rejects(getProvider().getWeather(location), /provider unavailable/);
  assert.equal(writes.length, 1);
});

test('uses a previous valid KV result as stale during an outage in the same projection window', async () => {
  let now = Date.parse('2026-12-06T01:01:00Z');
  let stored;
  const cache = {
    get: async () => stored,
    put: async (_, value) => { stored = JSON.parse(value); },
  };
  let fail = false;
  const provider = {
    getWeather: async () => {
      if (fail) throw new Error('upstream unavailable');
      return { data: { current: null, hourly: [], daily: [] }, freshness: 'fresh', fetchedAt: now / 1000 };
    },
    getAirQuality: async () => { throw new Error('unexpected air quality lookup'); },
    searchPlaces: async () => ({ data: [], freshness: 'fresh', fetchedAt: null }),
  };
  const location = { latitude: 35, longitude: 139, timezone: 'Asia/Tokyo' };
  const first = await withProviderKv(provider, cache, () => now).getWeather(location);
  now += 20 * 60 * 1000;
  fail = true;
  const stale = await withProviderKv(provider, cache, () => now).getWeather(location);
  assert.deepEqual(stale, { ...first, freshness: 'stale' });
});
