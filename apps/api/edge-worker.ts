import { createHash } from 'node:crypto';
import { createOpenMeteoProvider } from '@airm-bridge/providers';
import { createHongKongEpdProvider } from '@airm-bridge/providers/hong-kong-epd';
import { createAdminSession } from './admin-session.ts';
import { createDeviceHandler } from './live-device.ts';
import { createManagementHandler } from './management.ts';
import { withProviderKv } from './provider-kv.ts';
import { createD1Store } from './storage/index.ts';
import { importVistinkLocation } from './vistink-location.ts';
import type { ProviderKv } from './provider-kv.ts';
import type { Assignment, D1Database } from './storage/index.ts';
import type { VistinkLocationEnvironment } from './vistink-location.ts';

type Provider = ReturnType<typeof createOpenMeteoProvider>;

interface RateLimit {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}

export interface EdgeEnvironment extends VistinkLocationEnvironment {
  MODE: 'web' | 'device';
  ORIGIN: string;
  DB: D1Database;
  ACCESS_RATE_LIMIT: RateLimit;
  PROVIDER_CACHE?: ProviderKv;
  ADMIN_OWNER_ID?: string;
  ADMIN_LOGIN_SHA256?: string;
  ADMIN_SESSION_KEY_HEX?: string;
  OPEN_METEO_ENABLED?: 'true' | 'false';
  DEVICE_LIVE_ENABLED?: 'true' | 'false';
  HK_EPD_PREVIEW_LOCATION_ID?: string;
  HK_EPD_PREVIEW_STATION?: string;
}

function safeError(status: number, error: string) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function throttleKey(scope: string, value: string) {
  return scope + ':' + createHash('sha256').update(value).digest('hex');
}

function clientAddress(request: Request) {
  const address = request.headers.get('CF-Connecting-IP') ?? '';
  return /^[0-9a-f:.]{2,45}$/iu.test(address) ? address : 'unavailable';
}

export function createEdgeHandler(baseProvider = createOpenMeteoProvider(), epdProvider = createHongKongEpdProvider()) {
  return async function fetch(request: Request, env: EdgeEnvironment): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || url.origin !== env.ORIGIN) return safeError(404, 'not_found');
    const isWebPath = url.pathname.startsWith('/api/v1/');
    if ((env.MODE === 'web' && !isWebPath) || (env.MODE === 'device' && isWebPath)) {
      return safeError(404, 'not_found');
    }

    if (!env.DB || !env.ACCESS_RATE_LIMIT) return safeError(503, 'service_unavailable');
    const allow = async (scope: string, value: string) =>
      (await env.ACCESS_RATE_LIMIT.limit({ key: throttleKey(scope, value) })).success;

    try {
      const store = createD1Store(env.DB);
      const provider = env.PROVIDER_CACHE ? withProviderKv(baseProvider, env.PROVIDER_CACHE) : baseProvider;
      const weatherEnabled = env.OPEN_METEO_ENABLED === 'true';

      if (env.MODE === 'device') {
        if (!weatherEnabled || env.DEVICE_LIVE_ENABLED !== 'true') {
          return Response.json({ code: 1006, desc: 'Live device API is disabled' }, {
            status: 503, headers: { 'Cache-Control': 'no-store' },
          });
        }
        return await createDeviceHandler({
          store,
          provider,
          allowRequest: async (deviceRequest, token) => {
            const [ip, credential] = await Promise.all([
              allow('device-ip', clientAddress(deviceRequest)),
              allow('device-token', token),
            ]);
            return ip && credential;
          },
        })(request);
      }

      if (env.MODE !== 'web' || !env.ADMIN_OWNER_ID || !env.ADMIN_LOGIN_SHA256 || !env.ADMIN_SESSION_KEY_HEX) {
        return safeError(503, 'service_unavailable');
      }
      const session = createAdminSession({
        ownerId: env.ADMIN_OWNER_ID,
        loginDigest: env.ADMIN_LOGIN_SHA256,
        signingKey: env.ADMIN_SESSION_KEY_HEX,
        allowLogin: (loginRequest) => allow('login-ip', clientAddress(loginRequest)),
      });
      if (url.pathname === '/api/v1/session') {
        return request.method === 'DELETE' ? session.logout(request) : await session.login(request);
      }
      const epdStation = env.HK_EPD_PREVIEW_STATION;
      const epdLocationId = env.HK_EPD_PREVIEW_LOCATION_ID;
      return await createManagementHandler({
        store,
        sessionOwner: session.sessionOwner,
        ...(weatherEnabled || (epdStation && epdLocationId) ? {
          preview: async (location: Assignment['location']) => {
            const [standard, chinaAqi] = await Promise.all([
              weatherEnabled ? Promise.all([provider.getWeather(location), provider.getAirQuality(location)]) : null,
              epdStation && epdLocationId === location.id
                ? epdProvider.getLatestReport(epdStation).catch(() => null) : null,
            ]);
            if (standard === null) return chinaAqi === null ? null : { chinaAqi };
            const [weather, airQuality] = standard;
            return { weather, airQuality, ...(chinaAqi === null ? {} : { chinaAqi }) };
          },
        } : {}),
        ...(weatherEnabled ? {
          searchPlaces: async (name: string) => (await provider.searchPlaces(name)).data,
        } : {}),
      })(request);
    } catch {
      return safeError(500, 'internal_error');
    }
  };
}

export default {
  fetch: createEdgeHandler(),
  async scheduled(_controller: { readonly cron: string; readonly scheduledTime: number }, env: EdgeEnvironment) {
    if (env.MODE !== 'web' || !env.DB) return;
    await importVistinkLocation(env, createD1Store(env.DB)).catch(() => {});
  },
};
