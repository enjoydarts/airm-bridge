import { vistinkFallbackLabel } from './storage/index.ts';
import type { ManagementStore, SyncInput } from './storage/index.ts';

export interface VistinkLocationEnvironment {
  VISTINK_LOCATION_ORIGIN?: string;
  VISTINK_LOCATION_READ_TOKEN?: string;
  VISTINK_LOCATION_SYNC_TOKEN?: string;
  VISTINK_LOCATION_DEVICE_ID?: string;
  VISTINK_LOCATION_TIMEZONE?: string;
}

type ImportEnvironment = VistinkLocationEnvironment & { ADMIN_OWNER_ID?: string };
type ImportStore = Pick<ManagementStore, 'getDevice' | 'getLocationState' | 'syncLocation'>;
type Observation = Pick<SyncInput, 'latitude' | 'longitude' | 'label' | 'observedAt'>;

const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const readTokenPattern = /^[A-Za-z0-9_-]{43}$/u;
const syncTokenPattern = /^[a-f0-9]{64}$/u;
const invalidText = /[\p{Cc}\p{Cs}\uFFFD]/u;
const deviceLabel = /^[A-Za-z0-9][A-Za-z0-9 .'-]{0,63}$/u;
const timeoutMs = 4000;
const maximumBytes = 4096;

function sourceUrl(origin: string | undefined): URL | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || (origin !== url.origin && origin !== url.origin + '/')) return null;
    return new URL('/v1/location', url.origin);
  } catch {
    return null;
  }
}

function isTimezone(value: string | undefined): value is string {
  if (!value || value.length > 128 || !/^[A-Za-z]/u.test(value) || invalidText.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function config(env: ImportEnvironment) {
  const url = sourceUrl(env.VISTINK_LOCATION_ORIGIN);
  const readToken = env.VISTINK_LOCATION_READ_TOKEN;
  const syncToken = env.VISTINK_LOCATION_SYNC_TOKEN;
  const deviceId = env.VISTINK_LOCATION_DEVICE_ID;
  const ownerId = env.ADMIN_OWNER_ID;
  const timezone = env.VISTINK_LOCATION_TIMEZONE;
  if (!url || !readToken || !readTokenPattern.test(readToken) || !syncToken || !syncTokenPattern.test(syncToken)
    || !deviceId || !idPattern.test(deviceId) || !ownerId || !idPattern.test(ownerId) || !isTimezone(timezone)) {
    return null;
  }
  return { url, readToken, syncToken, deviceId, ownerId, timezone };
}

function parseObservation(data: unknown): Observation | null {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 4) return null;
  const { latitude, longitude, label, observedAt } = data as Record<string, unknown>;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90
    || typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180
    || (label !== null && (typeof label !== 'string' || invalidText.test(label) || label.trim().length > 128))
    || typeof observedAt !== 'string' || observedAt.length > 40 || invalidText.test(observedAt)) return null;
  return { latitude, longitude, label: label?.trim() || vistinkFallbackLabel, observedAt };
}

async function readObservation(response: Response, url: URL): Promise<Observation | null> {
  const contentType = response.headers.get('Content-Type') ?? '';
  const contentLength = response.headers.get('Content-Length');
  if (response.status !== 200 || response.redirected || (response.url && response.url !== url.href)
    || !/^application\/json\s*(?:;|$)/iu.test(contentType) || !response.body
    || (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) > maximumBytes))) {
    void response.body?.cancel().catch(() => {});
    return null;
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(maximumBytes);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maximumBytes - size) return null;
      bytes.set(value, size);
      size += value.byteLength;
    }
    return parseObservation(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function importVistinkLocation(
  env: ImportEnvironment, store: ImportStore, fetchSource = globalThis.fetch,
): Promise<'disabled' | 'unavailable' | Awaited<ReturnType<ImportStore['syncLocation']>>['status']> {
  const settings = config(env);
  if (!settings) return 'disabled';
  const { url, readToken, syncToken, deviceId, ownerId, timezone } = settings;
  const device = await store.getDevice(ownerId, deviceId);
  if (!device || device.revokedAt !== null || !device.syncTokenEnabled) return 'disabled';
  const { revision: expectedRevision, assignment } = await store.getLocationState(ownerId, deviceId);

  let observation: Observation | null;
  try {
    const response = await fetchSource(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: 'Bearer ' + readToken },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    observation = await readObservation(response, url);
  } catch {
    return 'unavailable';
  }
  if (!observation) return 'unavailable';
  const input: SyncInput = { ...observation, timezone, expectedRevision };
  if (observation.label === vistinkFallbackLabel) {
    if (assignment?.source === 'sync' && assignment.location.latitude === observation.latitude
      && assignment.location.longitude === observation.longitude && assignment.location.timezone === timezone) {
      input.label = assignment.location.label;
    }
  } else if (assignment?.source === 'sync' && assignment.location.label === vistinkFallbackLabel
    && deviceLabel.test(observation.label) && /[A-Za-z]/u.test(observation.label)) {
    input.repairVistinkFallback = true;
  }
  return (await store.syncLocation(deviceId, syncToken, input)).status;
}
