import { DOMParser } from '@xmldom/xmldom';
import type { Node as XmlNode } from '@xmldom/xmldom';
import { calculateChinaAqiReport } from './china-aqi.ts';
import type { ChinaAqiConcentrations, ChinaAqiReport } from './china-aqi.ts';

const feedUrl = 'https://www.aqhi.gov.hk/epd/ddata/html/out/24pc_Eng.xml';
const sourceUrl = 'https://data.gov.hk/en-data/dataset/hk-epd-airteam-past24hr-pc-of-individual-air-quality-monitoring-stations';
const attribution = '© Hong Kong SAR Government and Environmental Protection Department (DATA.GOV.HK)';
const hourMs = 60 * 60_000;
const cacheMs = 5 * 60_000;
const retryDelayMs = 30_000;
const maxBytes = 256 * 1024;
const stationName = /^[^\p{Cc}\uFFFD]{1,128}$/u;
const hourDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) ([01]\d|2[0-3]):00:00 \+0800$/u;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fields = new Set(['StationName', 'DateTime', 'SO2', 'NO2', 'CO', 'O3', 'PM10', 'PM2.5']);

type Observation = { observedAtMs: number; concentrations: ChinaAqiConcentrations };

export type HongKongEpdReport = ChinaAqiReport & Readonly<{
  station: string;
  /** The source's observation timestamp, in UTC epoch seconds. */
  observedAt: number;
  freshness: 'fresh' | 'stale';
  quality: 'provisional';
  sourceUrl: string;
  attribution: string;
}>;

function unavailable(): Error {
  return new Error('EPD observations unavailable');
}

async function readXml(response: Response): Promise<string> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !/^(?:application|text)\/xml(?:\s*;|$)/iu.test(contentType) || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) throw unavailable();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function retryDelay(response: Response, now: number): number {
  const header = response.headers.get('Retry-After');
  if (response.status !== 429 || header === null) return retryDelayMs;
  const wait = /^\d+$/u.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isNaN(wait) ? retryDelayMs : Math.min(cacheMs, Math.max(retryDelayMs, wait));
}

function observationTime(value: string): number | null {
  const match = hourDate.exec(value);
  if (!match) return null;
  const [, day, month, year, hour] = match;
  const monthIndex = months.indexOf(month ?? '');
  const local = new Date(Date.UTC(Number(year), monthIndex, Number(day), Number(hour)));
  return local.getUTCFullYear() === Number(year) && local.getUTCMonth() === monthIndex &&
    local.getUTCDate() === Number(day) ? local.getTime() - 8 * hourMs : null;
}

function rowFields(row: XmlNode): Map<string, string> {
  const values = new Map<string, string>();
  for (let child = row.firstChild; child !== null; child = child.nextSibling) {
    if (child.nodeType !== 1 || !fields.has(child.nodeName)) continue;
    if (values.has(child.nodeName)) throw unavailable();
    for (let fragment = child.firstChild; fragment !== null; fragment = fragment.nextSibling) {
      if (fragment.nodeType === 1) throw unavailable();
    }
    values.set(child.nodeName, child.textContent?.trim() ?? '');
  }
  return values;
}

function concentrations(values: Map<string, string>): ChinaAqiConcentrations {
  // EPD's published reference is 293 K. GB 3095 uses 298.15 K at the same pressure.
  // Use the exact 5860/5963 factor and round before converting the result to Number.
  const read = (key: string, gas: boolean, quantum = 1n) => {
    const text = values.get(key);
    if (text === undefined || text.length > 32) return null;
    const match = /^(\d+)(?:\.(\d+))?$/u.exec(text);
    if (!match || match[1] === undefined) return null;
    const fraction = match[2] ?? '';
    const numerator = BigInt(match[1] + fraction) * (gas ? 5860n : 1n);
    const divisor = 10n ** BigInt(fraction.length) * quantum * (gas ? 5963n : 1n);
    const lower = numerator / divisor;
    const doubledRemainder = 2n * (numerator % divisor);
    const roundUp = doubledRemainder > divisor || (doubledRemainder === divisor && lower % 2n !== 0n);
    const rounded = Number((lower + BigInt(roundUp)) * quantum);
    return Number.isSafeInteger(rounded) ? rounded : null;
  };
  return {
    so2: read('SO2', true), no2: read('NO2', true), co: read('CO', true, 100n),
    o3: read('O3', true), pm10: read('PM10', false), pm2_5: read('PM2.5', false),
  };
}

function latestObservations(xml: string): Map<string, Observation> {
  if (/<!DOCTYPE\b/iu.test(xml)) throw unavailable();
  const doc = new DOMParser({ onError: () => { throw unavailable(); } }).parseFromString(xml, 'application/xml');
  const root = doc.documentElement;
  if (doc.doctype || root?.nodeName !== 'AQHI24HrPollutantConcentration') throw unavailable();
  const latest = new Map<string, Observation>();
  const seen = new Set<string>();
  for (let row = root.firstChild; row !== null; row = row.nextSibling) {
    if (row.nodeType !== 1 || row.nodeName !== 'PollutantConcentration') continue;
    const values = rowFields(row);
    const station = values.get('StationName');
    const observedAtMs = observationTime(values.get('DateTime') ?? '');
    if (station === undefined || !stationName.test(station) || observedAtMs === null) continue;
    const key = `${station}\u0000${observedAtMs}`;
    if (seen.has(key)) throw unavailable();
    seen.add(key);
    const previous = latest.get(station);
    if (!previous || observedAtMs > previous.observedAtMs) {
      latest.set(station, { observedAtMs, concentrations: concentrations(values) });
    }
  }
  if (latest.size === 0) throw unavailable();
  return latest;
}

export function createHongKongEpdProvider(options: { fetch?: typeof fetch; now?: () => number } = {}) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  let cache: { requestedAt: number; observations: Map<string, Observation> } | undefined;
  let retryAt = 0;

  async function getLatestReport(station: string): Promise<HongKongEpdReport | null> {
    if (!stationName.test(station)) return null;
    const requestedAt = now();
    if (!cache || requestedAt - cache.requestedAt >= cacheMs) {
      if (requestedAt < retryAt) throw unavailable();
      let delay = retryDelayMs;
      try {
        const response = await fetcher(feedUrl, {
          method: 'GET',
          headers: { Accept: 'application/xml, text/xml' },
          credentials: 'omit',
          // The Worker supports manual redirects, which the status check rejects.
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        });
        delay = retryDelay(response, now());
        const observations = latestObservations(await readXml(response));
        if (!cache || requestedAt >= cache.requestedAt) cache = { requestedAt, observations };
      } catch {
        retryAt = Math.max(retryAt, now() + delay);
        throw unavailable();
      }
    }
    const observation = cache.observations.get(station);
    const currentTime = now();
    if (!observation || observation.observedAtMs > currentTime) return null;
    const report = calculateChinaAqiReport('hourly', observation.concentrations);
    if (!report) return null;
    return {
      ...report,
      station,
      observedAt: observation.observedAtMs / 1000,
      freshness: currentTime - observation.observedAtMs > hourMs ? 'stale' : 'fresh',
      quality: 'provisional',
      sourceUrl,
      attribution,
    };
  }

  return { getLatestReport };
}
