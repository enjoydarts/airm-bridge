export type JsonObject = Record<string, unknown>;

export function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

export type OpenMeteoResult<T> = {
  data: T;
  freshness: 'fresh' | 'stale';
  /** Time the upstream response was fetched, in UTC epoch seconds. */
  fetchedAt: number | null;
};

export class OpenMeteoUnavailableError extends Error {
  readonly status: number | null;

  constructor(status: number | null = null) {
    super('Open-Meteo data unavailable');
    this.name = 'OpenMeteoUnavailableError';
    this.status = status;
  }
}

type CacheEntry = {
  data: JsonObject | null;
  fetchedAtMs: number;
  pending: Promise<OpenMeteoResult<JsonObject>> | null;
  failures: number;
  retryAtMs: number;
  error: OpenMeteoUnavailableError | null;
};

type CacheOptions = {
  fetch: typeof fetch;
  now: () => number;
  timeoutMs: number;
  maxStaleMs: number;
  maxEntries: number;
};

const baseBackoffMs = 30_000;
const maxBackoffMs = 300_000;

function retryAfterMs(value: string | null, now: number): number {
  if (value === null) return baseBackoffMs;
  const delay = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(baseBackoffMs, delay) : baseBackoffMs;
}

export function createOpenMeteoCache(options: CacheOptions) {
  const entries = new Map<string, CacheEntry>();
  const rateLimitedUntil = new Map<string, number>();

  function snapshot(entry: CacheEntry, freshness: 'fresh' | 'stale'): OpenMeteoResult<JsonObject> | null {
    return entry.data === null ? null : {
      data: entry.data,
      freshness,
      fetchedAt: Math.floor(entry.fetchedAtMs / 1000),
    };
  }

  function fallback(entry: CacheEntry | undefined, error: OpenMeteoUnavailableError) {
    if (entry && options.now() - entry.fetchedAtMs < options.maxStaleMs) {
      const stale = snapshot(entry, 'stale');
      if (stale) return stale;
    }
    throw error;
  }

  async function request(url: URL, valid: (body: JsonObject) => boolean): Promise<JsonObject> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new OpenMeteoUnavailableError());
      }, options.timeoutMs);
    });
    const network = async () => {
      const response = await options.fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 429 && !controller.signal.aborted) {
          const now = options.now();
          const until = now + retryAfterMs(response.headers.get('Retry-After'), now);
          rateLimitedUntil.set(url.origin, Math.max(rateLimitedUntil.get(url.origin) ?? 0, until));
        }
        throw new OpenMeteoUnavailableError(response.status);
      }
      const body = asObject(await response.json());
      if (body === null || body.error === true || !valid(body)) throw new OpenMeteoUnavailableError();
      return body;
    };
    try {
      return await Promise.race([network(), timeout]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  async function refresh(url: URL, entry: CacheEntry, valid: (body: JsonObject) => boolean) {
    try {
      const data = await request(url, valid);
      entry.data = data;
      entry.fetchedAtMs = options.now();
      entry.failures = 0;
      entry.retryAtMs = 0;
      entry.error = null;
      return { data, freshness: 'fresh' as const, fetchedAt: Math.floor(entry.fetchedAtMs / 1000) };
    } catch (cause) {
      const error = cause instanceof OpenMeteoUnavailableError ? cause : new OpenMeteoUnavailableError();
      const backoff = Math.min(baseBackoffMs * 2 ** entry.failures, maxBackoffMs);
      entry.failures++;
      entry.retryAtMs = options.now() + backoff;
      entry.error = error;
      return fallback(entry, error);
    } finally {
      entry.pending = null;
    }
  }

  return async function get(url: URL, freshMs: number, valid: (body: JsonObject) => boolean) {
    const key = url.href;
    const now = options.now();
    let entry = entries.get(key);
    if (entry) {
      entries.delete(key);
      entries.set(key, entry);
      if (now - entry.fetchedAtMs < freshMs) {
        const fresh = snapshot(entry, 'fresh');
        if (fresh) return fresh;
      }
      if (entry.pending !== null) return entry.pending;
    }
    if (now < (rateLimitedUntil.get(url.origin) ?? 0)) {
      return fallback(entry, new OpenMeteoUnavailableError(429));
    }
    if (entry?.error && now < entry.retryAtMs) return fallback(entry, entry.error);

    if (!entry) {
      if (entries.size >= options.maxEntries) {
        const evictable = [...entries].find(([, cached]) => cached.pending === null);
        if (!evictable) throw new OpenMeteoUnavailableError();
        entries.delete(evictable[0]);
      }
      entry = { data: null, fetchedAtMs: 0, pending: null, failures: 0, retryAtMs: 0, error: null };
      entries.set(key, entry);
    }
    entry.pending = refresh(url, entry, valid);
    return entry.pending;
  };
}
