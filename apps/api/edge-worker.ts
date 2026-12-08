import { createHash } from 'node:crypto';
import { createOpenMeteoProvider } from '@airm-bridge/providers';
import { createHongKongEpdProvider } from '@airm-bridge/providers/hong-kong-epd';
import { allowsManagementWriteOrigin, createAdminSession } from './admin-session.ts';
import { createDeviceHandler } from './live-device.ts';
import { createManagementHandler, managementRouteMethods } from './management.ts';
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
  MANAGEMENT_API_ORIGIN?: string;
  MANAGEMENT_WEB_ORIGIN?: string;
  MANAGEMENT_API?: { fetch(request: Request): Promise<Response> };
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

function managementCors(response: Response, request: Request, webOrigin?: string) {
  const headers = new Headers(response.headers);
  headers.append('Vary', 'Origin');
  if (webOrigin && request.headers.get('Origin') === webOrigin) {
    headers.set('Access-Control-Allow-Origin', webOrigin);
    headers.set('Access-Control-Allow-Credentials', 'true');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function managementPreflight(request: Request, webOrigin: string, methods: readonly string[]) {
  const method = request.headers.get('Access-Control-Request-Method') ?? '';
  const requested = request.headers.get('Access-Control-Request-Headers');
  const names = requested === null ? [] : requested.toLowerCase().split(',').map((name) => name.trim());
  if (request.headers.get('Origin') !== webOrigin || !methods.includes(method)
      || names.some((name) => name !== 'accept' && name !== 'content-type')) {
    return safeError(403, 'forbidden_origin');
  }
  const headers = new Headers({
    'Access-Control-Allow-Methods': method,
    'Cache-Control': 'no-store',
    Vary: 'Access-Control-Request-Method, Access-Control-Request-Headers',
  });
  if (names.length) headers.set('Access-Control-Allow-Headers', names.join(', '));
  return new Response(null, { status: 204, headers });
}

export function createEdgeHandler(baseProvider = createOpenMeteoProvider(), epdProvider = createHongKongEpdProvider()) {
  return async function fetch(request: Request, env: EdgeEnvironment): Promise<Response> {
    const url = new URL(request.url);
    const canonicalManagement = env.MODE === 'web' && url.origin === env.MANAGEMENT_API_ORIGIN
      && url.origin !== env.ORIGIN;
    if (url.protocol !== 'https:' || (url.origin !== env.ORIGIN && !canonicalManagement)) {
      return safeError(404, 'not_found');
    }
    const isWebPath = url.pathname.startsWith('/api/v1/');
    if (env.MODE === 'web' && !isWebPath) return safeError(404, 'not_found');
    if (env.MODE === 'device' && isWebPath) {
      if (!env.MANAGEMENT_API) return safeError(404, 'not_found');
      if (!managementRouteMethods(url.pathname)) {
        return managementCors(safeError(404, 'not_found'), request, env.MANAGEMENT_WEB_ORIGIN);
      }
      try {
        return await env.MANAGEMENT_API.fetch(request);
      } catch {
        return managementCors(safeError(503, 'management_unavailable'), request, env.MANAGEMENT_WEB_ORIGIN);
      }
    }

    const trustedWebOrigin = canonicalManagement ? env.ORIGIN : undefined;
    const respond = (response: Response) =>
      canonicalManagement ? managementCors(response, request, trustedWebOrigin) : response;
    if (trustedWebOrigin !== undefined) {
      const methods = managementRouteMethods(url.pathname);
      if (!methods) return respond(safeError(404, 'not_found'));
      if (request.method === 'OPTIONS') return respond(managementPreflight(request, trustedWebOrigin, methods));
      if (request.headers.has('Origin') && !allowsManagementWriteOrigin(request, trustedWebOrigin)) {
        return respond(safeError(403, 'forbidden_origin'));
      }
    }
    if (!env.DB || !env.ACCESS_RATE_LIMIT) return respond(safeError(503, 'service_unavailable'));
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
        return respond(safeError(503, 'service_unavailable'));
      }
      const session = createAdminSession({
        ownerId: env.ADMIN_OWNER_ID,
        loginDigest: env.ADMIN_LOGIN_SHA256,
        signingKey: env.ADMIN_SESSION_KEY_HEX,
        allowLogin: (loginRequest) => allow('login-ip', clientAddress(loginRequest)),
        ...(trustedWebOrigin === undefined ? {} : { trustedWebOrigin }),
      });
      if (url.pathname === '/api/v1/session') {
        return respond(request.method === 'DELETE' ? session.logout(request) : await session.login(request));
      }
      const epdStation = env.HK_EPD_PREVIEW_STATION;
      const epdLocationId = env.HK_EPD_PREVIEW_LOCATION_ID;
      return respond(await createManagementHandler({
        store,
        sessionOwner: session.sessionOwner,
        ...(trustedWebOrigin === undefined ? {} : { trustedWebOrigin }),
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
      })(request));
    } catch {
      return respond(safeError(500, 'internal_error'));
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
