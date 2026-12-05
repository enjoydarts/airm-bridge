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

function fail(reason: keyof typeof errors, headers?: HeadersInit): Response {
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

export default {
  fetch(request: Request, env: FixtureBindings): Response {
    const url = new URL(request.url);
    if (!allowedPaths.has(url.pathname)) return fail('route');
    if (request.method !== 'GET') return fail('method', { Allow: 'GET' });

    const digest = env.DEVICE_TOKEN_SHA256;
    if (env.FIXTURE_MODE !== 'local' || !digest || !hex256.test(digest)) return fail('config');
    if (!authorized(request, digest)) return fail('auth', { 'WWW-Authenticate': 'Bearer' });
    const fixtures = fixtureSet.safeParse(env.FIXTURE_DATA);
    if (!fixtures.success) return fail('config');

    try {
      decodeURIComponent(url.search);
    } catch {
      return fail('query');
    }
    const query = url.searchParams;
    const path = url.pathname as CompatibilityPath;
    const provider = fixtureProvider(fixtures.data);
    if (path === '/daily/locate') {
      return hasKeys(query, []) ? json(provider.locate()) : fail('query');
    }
    if (path === '/daily/searchCity') {
      const name = query.get('name')?.trim();
      return hasKeys(query, ['name']) && name && name.length <= 128 && !/[\p{Cc}\uFFFD]/u.test(name)
        ? json(provider.searchCity(name))
        : fail('query');
    }

    const forecast = path !== '/daily/weatherNow';
    if (!hasKeys(query, forecast ? ['city_id', 'metric'] : ['city_id'])) return fail('query');
    const city = query.get('city_id');
    if (city === null || !cityIdPattern.test(city)) return fail('query');
    const metric = query.get('metric');
    if (forecast && !isMetric(metric)) return fail('query');
    if (city !== fixtures.data.locate.data.city_id) return fail('city');

    if (!isMetric(metric)) return json(provider.weatherNow());
    return json(path === '/daily/hourlyForecasts' ? provider.hourly(metric) : provider.daily(metric));
  },
};
