import { createHash } from 'node:crypto';
import type { createOpenMeteoProvider, OpenMeteoForecastPersistence } from '@airm-bridge/providers';

type Provider = ReturnType<typeof createOpenMeteoProvider>;

export interface ProviderKv {
  get(key: string, type: 'text'): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

const maxSnapshotBytes = 128 * 1024;

function cacheKey(forecastUrl: string): string {
  return 'airm:provider:v2:' + createHash('sha256').update(forecastUrl).digest('hex');
}

export function withProviderKv(provider: Provider, kv: ProviderKv): Provider {
  const storage: OpenMeteoForecastPersistence = {
    async read(forecastUrl) {
      const value = await kv.get(cacheKey(forecastUrl), 'text');
      if (value === null || Buffer.byteLength(value) > maxSnapshotBytes) return null;
      return JSON.parse(value) as unknown;
    },
    async write(forecastUrl, snapshot, maxAgeMs) {
      const value = JSON.stringify(snapshot);
      if (Buffer.byteLength(value) > maxSnapshotBytes) return;
      const expirationTtl = Math.max(60, Math.ceil(maxAgeMs / 1000));
      await kv.put(cacheKey(forecastUrl), value, { expirationTtl });
    },
  };

  return {
    getWeather: (location, _storage, projectionAtMs) => provider.getWeather(location, storage, projectionAtMs),
    getAirQuality: (location) => provider.getAirQuality(location, storage),
    searchPlaces: provider.searchPlaces,
  };
}
