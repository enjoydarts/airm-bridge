import { createHash } from 'node:crypto';
import type {
  createOpenMeteoProvider, OpenMeteoLocation, OpenMeteoResult,
} from '@airm-bridge/providers';

type Provider = ReturnType<typeof createOpenMeteoProvider>;
type Forecast = { current: unknown; hourly: unknown[]; daily: unknown[] };

export interface ProviderKv {
  get(key: string, type: 'json'): Promise<unknown>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

const staleSeconds = 120 * 60;

function cacheKey(metric: string, location: OpenMeteoLocation, clock: number): string {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: location.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(clock);
  const hour = Math.floor(clock / 3_600_000);
  const inputs = JSON.stringify([metric, location.latitude, location.longitude, location.timezone, hour, day]);
  return 'airm:provider:v1:' + createHash('sha256').update(inputs).digest('hex');
}

function cachedForecast<T extends Forecast>(input: unknown): OpenMeteoResult<T> | null {
  if (!input || typeof input !== 'object' || !('data' in input) || !('fetchedAt' in input)
      || typeof input.fetchedAt !== 'number' || !Number.isFinite(input.fetchedAt)) return null;
  const { data } = input;
  if (!data || typeof data !== 'object' || !('current' in data)
      || !('hourly' in data) || !Array.isArray(data.hourly)
      || !('daily' in data) || !Array.isArray(data.daily)) return null;
  return { data: data as T, fetchedAt: input.fetchedAt, freshness: 'fresh' };
}

export function withProviderKv(provider: Provider, kv: ProviderKv, now = Date.now): Provider {
  async function get<T extends Forecast>(
    metric: string,
    freshSeconds: number,
    location: OpenMeteoLocation,
    load: (point: OpenMeteoLocation) => Promise<OpenMeteoResult<T>>,
  ): Promise<OpenMeteoResult<T>> {
    const clock = now();
    const key = cacheKey(metric, location, clock);
    const cached = cachedForecast<T>(await kv.get(key, 'json').catch(() => null));
    const age = cached?.fetchedAt == null ? Infinity : clock / 1000 - cached.fetchedAt;
    if (cached && age >= 0 && age <= freshSeconds) return cached;
    try {
      const result = await load(location);
      if (result.freshness === 'fresh') {
        await kv.put(key, JSON.stringify(result), { expirationTtl: staleSeconds }).catch(() => {});
      }
      return result;
    } catch (error) {
      if (cached && age >= 0 && age <= staleSeconds) return { ...cached, freshness: 'stale' };
      throw error;
    }
  }

  return {
    getWeather: (location) => get('weather', 15 * 60, location, provider.getWeather),
    getAirQuality: (location) => get('aqi_us', 30 * 60, location, provider.getAirQuality),
    searchPlaces: provider.searchPlaces,
  };
}
