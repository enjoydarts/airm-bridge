import { asObject, createOpenMeteoCache } from './open-meteo-cache.ts';
import type { JsonObject, OpenMeteoForecastPersistence, OpenMeteoResult } from './open-meteo-cache.ts';
import { dailyBuckets, forecastTime, hourSeconds, timeFormatter } from './open-meteo-time.ts';
import type { ForecastTime } from './open-meteo-time.ts';

export { OpenMeteoUnavailableError } from './open-meteo-cache.ts';
export type { OpenMeteoForecastPersistence, OpenMeteoResult } from './open-meteo-cache.ts';

export type OpenMeteoLocation = {
  latitude: number;
  longitude: number;
  timezone: string;
};

export type OpenMeteoPlace = OpenMeteoLocation & {
  id: number;
  name: string;
  country: string | null;
  countryCode: string | null;
  region: string | null;
};

export type OpenMeteoSkycon =
  | 'CLEAR_DAY' | 'CLEAR_NIGHT' | 'PARTLY_CLOUDY_DAY' | 'PARTLY_CLOUDY_NIGHT'
  | 'CLOUDY' | 'FOG' | 'RAIN' | 'SNOW' | 'THUNDERSTORM';

export type OpenMeteoWeatherReading = ForecastTime & {
  temperature: number | null;
  humidity: number | null;
  skycon: OpenMeteoSkycon | null;
  ultraviolet: number | null;
};

type Coverage = { availableHours: number; expectedHours: number };
type DailyRange = { min: number | null; max: number | null; coverage: Coverage };
type DailySummary = DailyRange & { avg: number | null };
type DailyDate = Pick<ForecastTime, 'date' | 'timestamp'>;

export type OpenMeteoWeather = {
  current: OpenMeteoWeatherReading | null;
  hourly: OpenMeteoWeatherReading[];
  daily: (DailyDate & {
    skycon: { value: OpenMeteoSkycon | null; day: OpenMeteoSkycon | null; night: OpenMeteoSkycon | null };
    temperature: DailySummary;
    humidity: DailySummary;
  })[];
};

export type OpenMeteoAirQuality = {
  current: (ForecastTime & { value: number | null }) | null;
  hourly: (ForecastTime & { value: number | null })[];
  daily: (DailyDate & DailyRange)[];
};

export type OpenMeteoOptions = {
  fetch?: typeof fetch;
  /** Clock returning UTC epoch milliseconds. */
  now?: () => number;
  timeoutMs?: number;
  weatherFreshMs?: number;
  airQualityFreshMs?: number;
  /** Maximum total age of a cached response served after a failure. */
  maxStaleMs?: number;
  maxEntries?: number;
};

const weatherEndpoint = 'https://api.open-meteo.com/v1/forecast';
const airQualityEndpoint = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const geocodingEndpoint = 'https://geocoding-api.open-meteo.com/v1/search';
const weatherVariables = 'temperature_2m,relative_humidity_2m,weather_code,is_day,uv_index';
const airQualityVariables = 'us_aqi';
const geocodingCount = 10;

function coordinatesValid(latitude: number, longitude: number): boolean {
  return Number.isFinite(latitude) && Math.abs(latitude) <= 90
    && Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

function forecastUrl(
  endpoint: string, location: OpenMeteoLocation, variables: string, forecastDays: number,
): URL {
  if (!coordinatesValid(location.latitude, location.longitude)) {
    throw new RangeError('Invalid Open-Meteo location coordinates');
  }
  const url = new URL(endpoint);
  // UTC data and adjacent-day padding allow true local-day aggregation across DST.
  url.search = new URLSearchParams({
    latitude: String(location.latitude),
    longitude: String(location.longitude),
    timezone: 'UTC',
    timeformat: 'unixtime',
    past_days: '1',
    forecast_days: String(forecastDays),
    current: variables,
    hourly: variables,
  }).toString();
  return url;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonnegative(value: unknown): number | null {
  const number = finite(value);
  return number !== null && number >= 0 ? number : null;
}

function epoch(value: unknown): number | null {
  const number = nonnegative(value);
  return number !== null && Number.isInteger(number) && number < 253_402_300_800 ? number : null;
}

function validForecast(body: JsonObject): boolean {
  const hourly = asObject(body.hourly);
  return Array.isArray(hourly?.time);
}

function forecastSnapshot(variables: string, maximumHours: number) {
  const names = variables.split(',');
  return (body: JsonObject): JsonObject | null => {
    const hourly = asObject(body.hourly);
    if (hourly === null || !Array.isArray(hourly.time) || hourly.time.length > maximumHours) return null;
    const time = hourly.time.map(epoch);
    const series: JsonObject = { time };
    for (const name of names) {
      const values = hourly[name];
      if (Array.isArray(values)) series[name] = time.map((_, index) => finite(values[index]));
    }
    const source = asObject(body.current);
    const timestamp = epoch(source?.time);
    if (source === null || timestamp === null) return { hourly: series };
    const current: JsonObject = { time: timestamp };
    for (const name of names) current[name] = finite(source[name]);
    return { hourly: series, current };
  };
}

// Both requests include the preceding UTC day alongside their forecast days.
const weatherSnapshot = forecastSnapshot(weatherVariables, 17 * 24);
const airQualitySnapshot = forecastSnapshot(airQualityVariables, 7 * 24);

function hourlySamples<T extends ForecastTime>(
  body: JsonObject, format: Intl.DateTimeFormat,
  map: (time: ForecastTime, read: (name: string) => unknown) => T,
): T[] {
  const hourly = asObject(body.hourly);
  if (!hourly || !Array.isArray(hourly.time)) return [];
  const samples = new Map<number, T>();
  hourly.time.forEach((value: unknown, index: number) => {
    const timestamp = epoch(value);
    if (timestamp === null || timestamp % hourSeconds !== 0 || samples.has(timestamp)) return;
    const read = (name: string): unknown => {
      const variable = hourly[name];
      return Array.isArray(variable) ? variable[index] : null;
    };
    samples.set(timestamp, map(forecastTime(timestamp, format), read));
  });
  return [...samples.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function currentSample<T>(
  body: JsonObject, format: Intl.DateTimeFormat,
  map: (time: ForecastTime, read: (name: string) => unknown) => T,
): T | null {
  const current = asObject(body.current);
  const timestamp = epoch(current?.time);
  return current && timestamp !== null ? map(forecastTime(timestamp, format), (name) => current[name]) : null;
}

function next24Hours<T extends ForecastTime>(samples: T[], now: number): T[] {
  const first = Math.floor(now / hourSeconds) * hourSeconds;
  const end = first + 24 * hourSeconds;
  return samples.filter(({ timestamp }) => timestamp >= first && timestamp < end);
}

function skycon(code: unknown, isDay: boolean | null): OpenMeteoSkycon | null {
  switch (code) {
    case 0: return isDay === null ? null : isDay ? 'CLEAR_DAY' : 'CLEAR_NIGHT';
    case 1: case 2: return isDay === null ? null : isDay ? 'PARTLY_CLOUDY_DAY' : 'PARTLY_CLOUDY_NIGHT';
    case 3: return 'CLOUDY';
    case 45: case 48: return 'FOG';
    case 51: case 53: case 55: case 56: case 57:
    case 61: case 63: case 65: case 66: case 67: case 80: case 81: case 82: return 'RAIN';
    case 71: case 73: case 75: case 77: case 85: case 86: return 'SNOW';
    case 95: case 96: case 97: case 99: return 'THUNDERSTORM';
    default: return null;
  }
}

type WeatherSample = OpenMeteoWeatherReading & { isDay: boolean | null };

function weatherSample(time: ForecastTime, read: (name: string) => unknown): WeatherSample {
  const day = read('is_day');
  const isDay = day === 1 ? true : day === 0 ? false : null;
  const humidity = nonnegative(read('relative_humidity_2m'));
  return {
    ...time,
    isDay,
    skycon: skycon(read('weather_code'), isDay),
    temperature: finite(read('temperature_2m')),
    humidity: humidity !== null && humidity <= 100 ? humidity / 100 : null,
    ultraviolet: nonnegative(read('uv_index')),
  };
}

function weatherReading({ isDay, ...reading }: WeatherSample): OpenMeteoWeatherReading {
  return reading;
}

function representativeSkycon(samples: WeatherSample[]): OpenMeteoSkycon | null {
  const counts = new Map<OpenMeteoSkycon, number>();
  for (const sample of samples) {
    const condition = sample.skycon;
    if (condition !== null) counts.set(condition, (counts.get(condition) ?? 0) + 1);
  }
  let result: OpenMeteoSkycon | null = null;
  let largest = 0;
  for (const [condition, count] of counts) {
    if (count <= largest) continue;
    result = condition;
    largest = count;
  }
  return result;
}

function dailyRange(values: number[], expectedHours: number): DailyRange {
  return {
    min: values.length > 0 ? Math.min(...values) : null,
    max: values.length > 0 ? Math.max(...values) : null,
    coverage: { availableHours: values.length, expectedHours },
  };
}

function dailySummary(values: number[], expectedHours: number): DailySummary {
  return {
    ...dailyRange(values, expectedHours),
    avg: values.length > 0 ? finite(values.reduce((sum, value) => sum + value, 0) / values.length) : null,
  };
}

function present(values: (number | null)[]): number[] {
  return values.filter((value) => value !== null);
}

function weatherForecast(body: JsonObject, now: number, format: Intl.DateTimeFormat): OpenMeteoWeather {
  const current = currentSample(body, format, weatherSample);
  const hours = hourlySamples(body, format, weatherSample);
  const daily = dailyBuckets(hours, now, 15, format).map(({ date, timestamp, samples, expectedHours }) => {
    const day = representativeSkycon(samples.filter(({ isDay }) => isDay === true));
    const night = representativeSkycon(samples.filter(({ isDay }) => isDay === false));
    return {
      date,
      timestamp,
      skycon: { value: day ?? night ?? representativeSkycon(samples), day, night },
      temperature: dailySummary(present(samples.map(({ temperature }) => temperature)), expectedHours),
      humidity: dailySummary(present(samples.map(({ humidity }) => humidity)), expectedHours),
    };
  });
  return { current: current && weatherReading(current), hourly: next24Hours(hours, now).map(weatherReading), daily };
}

function airQualitySample(time: ForecastTime, read: (name: string) => unknown) {
  const value = nonnegative(read('us_aqi'));
  return { ...time, value: value === null ? null : Math.round(value) };
}

function airQualityForecast(body: JsonObject, now: number, format: Intl.DateTimeFormat): OpenMeteoAirQuality {
  const hours = hourlySamples(body, format, airQualitySample);
  return {
    current: currentSample(body, format, airQualitySample),
    hourly: next24Hours(hours, now),
    daily: dailyBuckets(hours, now, 5, format).map(({ date, timestamp, samples, expectedHours }) => ({
      date,
      timestamp,
      ...dailyRange(present(samples.map(({ value }) => value)), expectedHours),
    })),
  };
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function geocodedPlace(value: unknown): OpenMeteoPlace | null {
  const result = asObject(value);
  if (!result) return null;
  const id = nonnegative(result.id);
  const name = stringValue(result.name);
  const latitude = finite(result.latitude);
  const longitude = finite(result.longitude);
  const timezone = stringValue(result.timezone);
  if (id === null || !Number.isSafeInteger(id) || name === null
    || latitude === null || longitude === null || timezone === null
    || !coordinatesValid(latitude, longitude)) return null;
  try {
    timeFormatter(timezone);
  } catch {
    return null;
  }
  return {
    id, name, latitude, longitude, timezone,
    country: stringValue(result.country),
    countryCode: stringValue(result.country_code),
    region: stringValue(result.admin1),
  };
}

function validGeocoding(body: JsonObject): boolean {
  return body.results === undefined || Array.isArray(body.results);
}

function integerOption(value: number, option: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`Invalid Open-Meteo ${option}`);
  }
  return value;
}

/**
 * The default endpoints are Open-Meteo's non-commercial service. Attribute
 * results to Open-Meteo and the applicable sources (including CAMS for air
 * quality and GeoNames for search), and identify the localized aggregation.
 * https://open-meteo.com/en/licence
 */
export function createOpenMeteoProvider(options: OpenMeteoOptions = {}) {
  const now = options.now ?? Date.now;
  const weatherFreshMs = integerOption(options.weatherFreshMs ?? 900_000, 'weatherFreshMs', 0);
  const airQualityFreshMs = integerOption(options.airQualityFreshMs ?? 1_800_000, 'airQualityFreshMs', 0);
  const get = createOpenMeteoCache({
    fetch: options.fetch ?? globalThis.fetch,
    now,
    timeoutMs: integerOption(options.timeoutMs ?? 4000, 'timeoutMs', 1, 2_147_483_647),
    maxStaleMs: integerOption(options.maxStaleMs ?? 7_200_000, 'maxStaleMs', 0),
    maxEntries: integerOption(options.maxEntries ?? 128, 'maxEntries', 1),
  });

  return {
    async getWeather(
      location: OpenMeteoLocation, storage?: OpenMeteoForecastPersistence, projectionAtMs?: number,
    ): Promise<OpenMeteoResult<OpenMeteoWeather>> {
      const format = timeFormatter(location.timezone);
      const url = forecastUrl(weatherEndpoint, location, weatherVariables, 16);
      url.searchParams.set('temperature_unit', 'celsius');
      const result = await get(url, weatherFreshMs, validForecast,
        storage && { storage, sanitize: weatherSnapshot });
      const projectionTime = Math.floor((projectionAtMs ?? now()) / 1000);
      return { ...result, data: weatherForecast(result.data, projectionTime, format) };
    },
    async getAirQuality(
      location: OpenMeteoLocation, storage?: OpenMeteoForecastPersistence,
    ): Promise<OpenMeteoResult<OpenMeteoAirQuality>> {
      const format = timeFormatter(location.timezone);
      const url = forecastUrl(airQualityEndpoint, location, airQualityVariables, 6);
      const result = await get(url, airQualityFreshMs, validForecast,
        storage && { storage, sanitize: airQualitySnapshot });
      return { ...result, data: airQualityForecast(result.data, Math.floor(now() / 1000), format) };
    },
    async searchPlaces(query: string, language = 'en'): Promise<OpenMeteoResult<OpenMeteoPlace[]>> {
      const name = query.normalize('NFKC').trim();
      const locale = language.toLowerCase();
      if (name.length > 128 || /[\p{Cc}\uFFFD]/u.test(name) || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u.test(locale)) {
        throw new RangeError('Invalid Open-Meteo geocoding query');
      }
      if ([...name].length < 2) return { data: [], freshness: 'fresh', fetchedAt: null };

      const url = new URL(geocodingEndpoint);
      url.search = new URLSearchParams({ name, language: locale, count: String(geocodingCount) }).toString();
      const result = await get(url, 3_600_000, validGeocoding);
      const entries = Array.isArray(result.data.results) ? result.data.results : [];
      const data = entries.slice(0, geocodingCount).map(geocodedPlace).filter((place) => place !== null);
      return { ...result, data };
    },
  };
}
