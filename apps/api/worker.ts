import { createHash, timingSafeEqual } from 'node:crypto';
import { cityIdPattern, fixtureSet, paths } from '@airm-bridge/contracts';
import type { CompatibilityPath, Metric } from '@airm-bridge/contracts';
import { fixtureProvider } from '@airm-bridge/providers';

type FixtureBindings = {
  FIXTURE_MODE?: string;
  DEVICE_TOKEN_SHA256?: string;
  FIXTURE_DATA?: unknown;
};

const hex256 = /^[a-f0-9]{64}$/u;
const bearer = /^Bearer ([a-f0-9]{64})$/iu;
const allowedPaths = new Set<string>(paths);

const errors = {
  route: [404, 1001, 'Not found'],
  method: [405, 1002, 'Method not allowed'],
  auth: [401, 1003, 'Unauthorized'],
  query: [400, 1004, 'Invalid query'],
  city: [404, 1005, 'Unknown city'],
  config: [503, 1006, 'Fixture service unavailable'],
} as const;

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

export function fixtureError(reason: keyof typeof errors, headers?: HeadersInit): Response {
  const [status, code, desc] = errors[reason];
  return json({ code, desc }, status, headers);
}

function authorized(request: Request, expected: string): boolean {
  const token = bearer.exec(request.headers.get('Authorization') ?? '')?.[1];
  return token !== undefined && timingSafeEqual(
    createHash('sha256').update(token).digest(),
    Buffer.from(expected, 'hex'),
  );
}

function hasKeys(query: URLSearchParams, keys: readonly string[]): boolean {
  return query.size === keys.length && keys.every((key) => query.has(key));
}

function isMetric(value: string | null): value is Metric {
  return value === 'weather' || value === 'aqi_us';
}

export function serveFixtureRequest(request: Request, digest: string | undefined, fixturesForRequest: () => unknown): Response {
  const url = new URL(request.url);
  if (!allowedPaths.has(url.pathname)) return fixtureError('route');
  if (request.method !== 'GET') return fixtureError('method', { Allow: 'GET' });

  if (!digest || !hex256.test(digest)) return fixtureError('config');
  if (!authorized(request, digest)) return fixtureError('auth', { 'WWW-Authenticate': 'Bearer' });
  const fixtures = fixtureSet.safeParse(fixturesForRequest());
  if (!fixtures.success) return fixtureError('config');

  try {
    decodeURIComponent(url.search);
  } catch {
    return fixtureError('query');
  }
  const query = url.searchParams;
  const path = url.pathname as CompatibilityPath;
  const provider = fixtureProvider(fixtures.data);
  if (path === '/daily/locate') {
    return hasKeys(query, []) ? json(provider.locate()) : fixtureError('query');
  }
  if (path === '/daily/searchCity') {
    const name = query.get('name')?.trim();
    return hasKeys(query, ['name']) && name && name.length <= 128 && !/[\p{Cc}\uFFFD]/u.test(name)
      ? json(provider.searchCity(name))
      : fixtureError('query');
  }

  const forecast = path !== '/daily/weatherNow';
  if (!hasKeys(query, forecast ? ['city_id', 'metric'] : ['city_id'])) return fixtureError('query');
  const city = query.get('city_id');
  if (city === null || !cityIdPattern.test(city)) return fixtureError('query');
  const metric = query.get('metric');
  if (forecast && !isMetric(metric)) return fixtureError('query');
  if (city !== fixtures.data.locate.data.city_id) return fixtureError('city');

  if (!isMetric(metric)) return json(provider.weatherNow());
  return json(path === '/daily/hourlyForecasts' ? provider.hourly(metric) : provider.daily(metric));
}

export default {
  fetch(request: Request, env: FixtureBindings): Response {
    const digest = env.FIXTURE_MODE === 'local' ? env.DEVICE_TOKEN_SHA256 : undefined;
    return serveFixtureRequest(request, digest, () => env.FIXTURE_DATA);
  },
};
