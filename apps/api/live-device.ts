import { cityIdPattern, paths } from '@airm-bridge/contracts';
import type { FixtureSet, Metric } from '@airm-bridge/contracts';
import type {
  createOpenMeteoProvider, OpenMeteoLocation, OpenMeteoResult, OpenMeteoWeather,
} from '@airm-bridge/providers';
import type { Assignment, Device, ManagementStore } from './storage/index.js';

export type DeviceHandlerOptions = {
  store: Pick<ManagementStore,
    'authenticateDevice' | 'getAssignment' | 'getLocation' | 'listLocations' | 'recordLocationResponse'>;
  provider: Pick<ReturnType<typeof createOpenMeteoProvider>, 'getWeather' | 'getAirQuality'>;
  allowRequest?: (request: Request, token: string) => boolean | Promise<boolean>;
};

type CityLocation = Assignment['location'];
type ForecastPeriod = 'hourly' | 'daily';
type Freshness = OpenMeteoResult<unknown>['freshness'];

const bearer = /^Bearer ([a-f0-9]{64})$/iu;

const errors = {
  route: [404, 1001, 'Not found'],
  method: [405, 1002, 'Method not allowed'],
  auth: [401, 1003, 'Unauthorized'],
  query: [400, 1004, 'Invalid query'],
  city: [404, 1005, 'Unknown city'],
  config: [503, 1006, 'Compatibility service unavailable'],
  upstream: [502, 1007, 'Forecast service unavailable'],
  limit: [429, 1008, 'Too many requests'],
  metric: [400, 1009, 'Unsupported metric'],
} as const;

function json(data: unknown, status: number, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

function fail(reason: keyof typeof errors, headers?: HeadersInit): Response {
  const [status, code, desc] = errors[reason];
  return json({ code, desc }, status, headers);
}

function success(data: unknown, freshness?: Freshness): Response {
  return json({ code: 0, data }, 200, freshness === undefined ? undefined : { 'X-AirM-Freshness': freshness });
}

function withLocationRevision(response: Response, revision?: number): Response {
  if (response.ok && revision !== undefined && Number.isSafeInteger(revision) && revision > 0) {
    response.headers.set('X-AirM-Location-Revision', String(revision));
  }
  return response;
}

function hasKeys(query: URLSearchParams, keys: readonly string[]): boolean {
  return query.size === keys.length && keys.every((key) => query.has(key));
}

function validEncoding(search: string): boolean {
  if (search.length > 2048) return false;
  try {
    decodeURIComponent(search);
    return true;
  } catch {
    return false;
  }
}

function folded(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function localTime(timezone: string, timestampMs: number) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit', timeZoneName: 'shortOffset',
  });
  const { year, month, day, timeZoneName } = Object.fromEntries(
    formatter.formatToParts(timestampMs).map(({ type, value }) => [type, value]),
  );
  const offset = timeZoneName?.slice(3) || '+0';
  return {
    date: `${year}-${month}-${day}`,
    gmt: `GMT${offset.includes(':') ? offset : `${offset}:00`}`,
    utc: `UTC${offset}`,
  };
}

function cityData(id: string, location: CityLocation, now: number): FixtureSet['locate']['data'] {
  const country = location.country ?? '';
  return {
    city_id: id,
    name: location.label,
    name_cn: location.label,
    name_en: location.nameEn ?? location.label,
    name_cn_tw: location.label,
    country,
    country_cn: country,
    country_en: country,
    country_cn_tw: country,
    area_cn_second: '',
    timezone: location.timezone,
    timezone_gmt: localTime(location.timezone, now).gmt,
    coordinate: { latitude: String(location.latitude), longitude: String(location.longitude) },
  };
}

function publicLocation({ latitude, longitude, timezone }: CityLocation): OpenMeteoLocation {
  return { latitude, longitude, timezone };
}

function hourlyWeather({ datetime, timestamp, skycon, temperature, humidity }: OpenMeteoWeather['hourly'][number]) {
  return {
    datetime, date: datetime, timestamp,
    skycon: { date: datetime, value: skycon },
    temperature: { datetime, timestamp, value: temperature },
    humidity: { datetime, timestamp, value: humidity },
  };
}

function dailyWeather({ date, timestamp, skycon, temperature, humidity }: OpenMeteoWeather['daily'][number]) {
  return {
    date, timestamp,
    skycon: { datetime: date, ...skycon },
    temperature: { date, timestamp, max: temperature.max, min: temperature.min, avg: temperature.avg },
    humidity: { date, timestamp, max: humidity.max, min: humidity.min, avg: humidity.avg },
  };
}

async function forecastReply(
  provider: DeviceHandlerOptions['provider'], place: OpenMeteoLocation, metric: Metric, period: ForecastPeriod,
): Promise<Response> {
  try {
    if (metric === 'weather') {
      const { data, freshness } = await provider.getWeather(place);
      return success(period === 'hourly' ? data.hourly.map(hourlyWeather) : data.daily.map(dailyWeather), freshness);
    }

    const { data, freshness } = await provider.getAirQuality(place);
    return success(
      period === 'hourly'
        ? data.hourly.map(({ datetime, timestamp, value }) => ({ datetime, timestamp, value, date: datetime }))
        : data.daily.map(({ date, timestamp, min, max }) => ({ date, timestamp, min, max })),
      freshness,
    );
  } catch {
    return fail('upstream');
  }
}

async function weatherNowReply(
  provider: DeviceHandlerOptions['provider'], id: string, place: CityLocation, now: number,
): Promise<Response> {
  const forecastLocation = publicLocation(place);
  try {
    const [weather, airQuality] = await Promise.all([
      provider.getWeather(forecastLocation, undefined, now),
      provider.getAirQuality(forecastLocation),
    ]);
    const current = weather.data.current;
    const today = localTime(place.timezone, now);
    const daily = weather.data.daily.find(({ date }) => date === today.date);
    const timezoneFmt = current ? localTime(place.timezone, current.timestamp * 1000).utc : today.utc;
    const freshness = weather.freshness === 'stale' || airQuality.freshness === 'stale' ? 'stale' : 'fresh';
    return success({
      city_id: id,
      city: {
        enAddress: { country: place.country ?? '' },
        timezone: place.timezone,
        timezoneFmt,
      },
      weather: {
        pub_time: current?.timestamp ?? null,
        skycon: current?.skycon ?? null,
        temp_max: daily?.temperature.max ?? null,
        temp_min: daily?.temperature.min ?? null,
        temperature: current?.temperature ?? null,
        // Chinese AQI and road restrictions are unavailable. Device handling of these nulls needs verification.
        aqi: null,
        aqi_us: airQuality.data.current?.value ?? null,
        ultraviolet: current?.ultraviolet ?? null,
        vehicle_limit: { type: null },
      },
    }, freshness);
  } catch {
    return fail('upstream');
  }
}

export function createDeviceHandler({ store, provider, allowRequest }: DeviceHandlerOptions) {
  async function activeAssignment(device: Device): Promise<Assignment | null> {
    const assignment = await store.getAssignment(device.ownerId, device.id);
    return assignment?.deviceId === device.id && assignment.location.ownerId === device.ownerId ? assignment : null;
  }

  async function resolveCity(device: Device, id: string): Promise<{ place: CityLocation; revision?: number } | null> {
    const assignment = await activeAssignment(device);
    if (assignment?.source === 'sync') return { place: assignment.location, revision: assignment.revision };
    if (id === `ab_${device.id}`) return null;
    const location = await store.getLocation(device.ownerId, id);
    return location?.id === id && location.ownerId === device.ownerId ? { place: location } : null;
  }

  return async function handleDevice(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = paths.find((candidate) => candidate === url.pathname);
    if (path === undefined) return fail('route');
    if (request.method !== 'GET') return fail('method', { Allow: 'GET' });
    const token = bearer.exec(request.headers.get('Authorization') ?? '')?.[1];
    if (token === undefined) return fail('auth', { 'WWW-Authenticate': 'Bearer' });

    try {
      if (allowRequest && !(await allowRequest(request, token))) return fail('limit');
      const device = await store.authenticateDevice(token);
      if (!device) return fail('auth', { 'WWW-Authenticate': 'Bearer' });
      if (!validEncoding(url.search)) return fail('query');

      const query = url.searchParams;
      const now = Date.now();
      if (path === '/daily/locate') {
        if (!hasKeys(query, [])) return fail('query');
        const assignment = await activeAssignment(device);
        if (!assignment) return fail('city');
        const id = assignment.locationId ?? `ab_${device.id}`;
        const response = success(cityData(id, assignment.location, now));
        if (assignment.lastServedRevision !== assignment.revision) {
          // Keep the location response available if recording its revision fails.
          await store.recordLocationResponse(device, assignment.revision).catch(() => {});
        }
        return withLocationRevision(response, assignment.source === 'sync' ? assignment.revision : undefined);
      }

      if (path === '/daily/searchCity') {
        const input = query.get('name');
        const name = input?.trim();
        if (!hasKeys(query, ['name']) || input === null || /[\p{Cc}\uFFFD]/u.test(input)
          || !name || name.length > 128) return fail('query');
        const needle = folded(name);
        const locations = await store.listLocations(device.ownerId);
        return success({
          device: locations
            .filter((location) => location.ownerId === device.ownerId
              && [location.label, location.nameEn, location.nameJa].some((label) => label && folded(label).includes(needle)))
            .map((location) => cityData(location.id, location, now)),
        });
      }

      const isForecast = path !== '/daily/weatherNow';
      if (!hasKeys(query, isForecast ? ['city_id', 'metric'] : ['city_id'])) return fail('query');
      const id = query.get('city_id');
      const metric = query.get('metric');
      if (id === null || !cityIdPattern.test(id)) return fail('query');
      if (isForecast && metric !== 'weather' && metric !== 'aqi_us') return fail('metric');

      const resolved = await resolveCity(device, id);
      if (!resolved) return fail('city');
      const { place, revision } = resolved;
      const response = metric === 'weather' || metric === 'aqi_us'
        ? await forecastReply(provider, publicLocation(place), metric, path === '/daily/hourlyForecasts' ? 'hourly' : 'daily')
        : await weatherNowReply(provider, id, place, now);
      return withLocationRevision(response, revision);
    } catch {
      return fail('config');
    }
  };
}
