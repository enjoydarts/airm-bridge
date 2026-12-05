import type { FixtureSet } from '@airm-bridge/contracts';

const HOUR = 3600;
const DAY = 86400;
const ISO_INSTANT = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

function fixtureInstant(reference: string, now: () => number): number {
  if (reference === 'now') return now();
  const day = ISO_INSTANT.exec(reference)?.[1];
  const midnight = day ? Date.parse(day + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new Error('Use an ISO 8601 timestamp with an explicit offset, or now.');
  }
  return Date.parse(reference);
}

export function buildDisplayFixtures(fixtures: FixtureSet, reference: string, now = Date.now): FixtureSet {
  const instant = fixtureInstant(reference, now);
  if (!Number.isFinite(instant) || instant < 0) {
    throw new Error('Use an ISO 8601 timestamp on or after 1970, or now.');
  }
  const targetHour = Math.floor(instant / (HOUR * 1000)) * HOUR;
  const sourceHour = Math.floor(fixtures.weatherNow.data.weather.pub_time / HOUR) * HOUR;
  const hourDelta = targetHour - sourceHour;
  const dayDelta = (Math.floor(targetHour / DAY) - Math.floor(sourceHour / DAY)) * DAY;
  const iso = (timestamp: number) => new Date(timestamp * 1000).toISOString();
  const hourly = <T extends { timestamp: number }>(row: T) => {
    const timestamp = row.timestamp + hourDelta;
    const datetime = iso(timestamp).slice(0, 16).replace('T', ' ');
    return { ...row, timestamp, date: datetime, datetime };
  };
  const daily = <T extends { timestamp: number }>(row: T) => {
    const timestamp = row.timestamp + dayDelta;
    return { ...row, timestamp, date: iso(timestamp).slice(0, 10) };
  };
  const withRows = <T, U>(response: { code: 0; data: T[] }, convert: (row: T) => U) =>
    ({ ...response, data: response.data.map(convert) });

  return {
    ...fixtures,
    weatherNow: {
      ...fixtures.weatherNow,
      data: {
        ...fixtures.weatherNow.data,
        weather: { ...fixtures.weatherNow.data.weather, pub_time: targetHour },
      },
    },
    hourlyWeather: withRows(fixtures.hourlyWeather, (row) => {
      const result = hourly(row);
      const { datetime, timestamp } = result;
      return {
        ...result,
        skycon: { ...row.skycon, date: datetime },
        temperature: { ...row.temperature, datetime, timestamp },
        humidity: { ...row.humidity, datetime, timestamp },
      };
    }),
    dailyWeather: withRows(fixtures.dailyWeather, (row) => {
      const result = daily(row);
      const { date, timestamp } = result;
      return {
        ...result,
        skycon: { ...row.skycon, datetime: date },
        temperature: { ...row.temperature, date, timestamp },
        humidity: { ...row.humidity, date, timestamp },
      };
    }),
    hourlyAqiUs: withRows(fixtures.hourlyAqiUs, hourly),
    dailyAqiUs: withRows(fixtures.dailyAqiUs, daily),
  };
}
