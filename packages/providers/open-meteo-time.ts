export const hourSeconds = 3600;
const daySeconds = 24 * hourSeconds;

export type ForecastTime = {
  timestamp: number;
  date: string;
  datetime: string;
};

export function timeFormatter(timezone: string): Intl.DateTimeFormat {
  if (!/^[a-z_][a-z0-9_+-]*(?:\/[a-z0-9_+-]+)*$/iu.test(timezone)) {
    throw new RangeError('Invalid Open-Meteo location timezone');
  }
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new RangeError('Invalid Open-Meteo location timezone');
  }
}

export function forecastTime(timestamp: number, format: Intl.DateTimeFormat): ForecastTime {
  const parts = Object.fromEntries(
    format.formatToParts(timestamp * 1000).map(({ type, value }) => [type, value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { timestamp, date, datetime: `${date} ${parts.hour}:${parts.minute}` };
}

function utcMidnight(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / 1000;
}

function dayBoundary(nominalMidnight: number, date: string, format: Intl.DateTimeFormat): number {
  // Search for the start of the local date even when a clock change skips midnight.
  let before = nominalMidnight - daySeconds;
  let after = nominalMidnight + daySeconds;
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2);
    if (forecastTime(mid, format).date < date) before = mid;
    else after = mid;
  }
  return after;
}

export function dailyBuckets<T extends ForecastTime>(
  samples: T[], now: number, dayCount: number, format: Intl.DateTimeFormat,
) {
  const today = forecastTime(now, format).date;
  const todayUtc = utcMidnight(today);
  const dates = new Map<string, T[]>();
  for (const sample of samples) {
    const index = (utcMidnight(sample.date) - todayUtc) / daySeconds;
    if (index < 0 || index >= dayCount) continue;
    const day = dates.get(sample.date);
    if (day) day.push(sample);
    else dates.set(sample.date, [sample]);
  }

  const boundaries = new Map<number, number>();
  function midnight(utc: number, date: string): number {
    const cached = boundaries.get(utc);
    if (cached !== undefined) return cached;
    const boundary = dayBoundary(utc, date, format);
    boundaries.set(utc, boundary);
    return boundary;
  }

  return [...dates].sort(([a], [b]) => a.localeCompare(b)).map(([date, day]) => {
    const utc = utcMidnight(date);
    const nextUtc = utc + daySeconds;
    const nextDate = new Date(nextUtc * 1000).toISOString().slice(0, 10);
    const timestamp = midnight(utc, date);
    const end = midnight(nextUtc, nextDate);
    const expectedHours = Math.ceil(end / hourSeconds) - Math.ceil(timestamp / hourSeconds);
    return { date, timestamp, expectedHours, samples: day };
  });
}
