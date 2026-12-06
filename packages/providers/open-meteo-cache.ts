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

export type OpenMeteoForecastPersistence = {
  read(key: string): Promise<unknown>;
  write(key: string, snapshot: { data: JsonObject; fetchedAtMs: number }, maxAgeMs: number): Promise<void>;
};

type PersistentForecast = {
  storage: OpenMeteoForecastPersistence;
  sanitize(data: JsonObject): JsonObject | null;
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
  // Call the Workers global fetch without using the options object as its receiver.
  const { fetch: fetchUpstream } = options;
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
      const response = await fetchUpstream(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        redirect: 'manual',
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

  function blockedError(url: URL, entry: CacheEntry | undefined, now: number) {
    if (now < (rateLimitedUntil.get(url.origin) ?? 0)) return new OpenMeteoUnavailableError(429);
    if (entry?.error && now < entry.retryAtMs) return entry.error;
    return null;
  }

  async function restore(url: URL, entry: CacheEntry, persistence: PersistentForecast, maxAgeMs: number) {
    const value = asObject(await persistence.storage.read(url.href).catch(() => null));
    const fetchedAtMs = value?.fetchedAtMs;
    const body = asObject(value?.data);
    const now = options.now();
    if (typeof fetchedAtMs !== 'number' || !Number.isSafeInteger(fetchedAtMs)
      || fetchedAtMs < 0 || fetchedAtMs > now || now - fetchedAtMs >= maxAgeMs
      || (entry.data !== null && fetchedAtMs <= entry.fetchedAtMs) || body === null) return;
    const data = persistence.sanitize(body);
    if (data !== null) {
      entry.data = data;
      entry.fetchedAtMs = fetchedAtMs;
    }
  }

  async function refresh(
    url: URL, entry: CacheEntry, valid: (body: JsonObject) => boolean, freshMs: number,
    persistence: PersistentForecast | undefined,
  ) {
    const maxAgeMs = Math.max(freshMs, options.maxStaleMs);
    try {
      if (persistence !== undefined) {
        await restore(url, entry, persistence, maxAgeMs);
        const now = options.now();
        if (now - entry.fetchedAtMs < freshMs) {
          const fresh = snapshot(entry, 'fresh');
          if (fresh !== null) return fresh;
        }
        const blocked = blockedError(url, entry, now);
        if (blocked !== null) return fallback(entry, blocked);
      }
      return await requestAndStore(url, entry, valid, persistence, maxAgeMs);
    } finally {
      entry.pending = null;
    }
  }

  async function requestAndStore(
    url: URL, entry: CacheEntry, valid: (body: JsonObject) => boolean,
    persistence: PersistentForecast | undefined, maxAgeMs: number,
  ) {
    try {
      const data = await request(url, valid);
      entry.data = data;
      const fetchedAtMs = options.now();
      entry.fetchedAtMs = fetchedAtMs;
      entry.failures = 0;
      entry.retryAtMs = 0;
      entry.error = null;
      if (persistence !== undefined && maxAgeMs > 0) {
        const stored = persistence.sanitize(data);
        if (stored !== null) {
          await persistence.storage.write(url.href, { data: stored, fetchedAtMs }, maxAgeMs)
            .catch(() => {});
        }
      }
      return { data, freshness: 'fresh' as const, fetchedAt: Math.floor(fetchedAtMs / 1000) };
    } catch (cause) {
      const error = cause instanceof OpenMeteoUnavailableError ? cause : new OpenMeteoUnavailableError();
      const backoff = Math.min(baseBackoffMs * 2 ** entry.failures, maxBackoffMs);
      entry.failures++;
      entry.retryAtMs = options.now() + backoff;
      entry.error = error;
      return fallback(entry, error);
    }
  }

  return async function get(
    url: URL, freshMs: number, valid: (body: JsonObject) => boolean, persistence?: PersistentForecast,
  ) {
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
    if (persistence === undefined) {
      const blocked = blockedError(url, entry, now);
      if (blocked !== null) return fallback(entry, blocked);
    }

    if (!entry) {
      if (entries.size >= options.maxEntries) {
        const evictable = [...entries].find(([, cached]) => cached.pending === null);
        if (!evictable) throw new OpenMeteoUnavailableError();
        entries.delete(evictable[0]);
      }
      entry = { data: null, fetchedAtMs: 0, pending: null, failures: 0, retryAtMs: 0, error: null };
      entries.set(key, entry);
    }
    entry.pending = refresh(url, entry, valid, freshMs, persistence);
    return entry.pending;
  };
}
