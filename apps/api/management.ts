import { allowsManagementWriteOrigin } from './admin-session.ts';
import type { Assignment, AssignmentResult, LocationInput, ManagementStore } from './storage/index.js';

type Awaitable<T> = T | Promise<T>;

export type ManagementOptions = {
  store: ManagementStore;
  sessionOwner: (request: Request) => Awaitable<string | null>;
  trustedWebOrigin?: string;
  preview?: (location: Assignment['location']) => Awaitable<unknown>;
  searchPlaces?: (name: string) => Awaitable<readonly unknown[]>;
};

type JsonObject = Record<string, unknown>;

const routes = [
  { name: 'health', path: /^\/api\/v1\/health$/u, methods: ['GET'] },
  { name: 'devices', path: /^\/api\/v1\/devices$/u, methods: ['GET', 'POST'] },
  { name: 'device', path: /^\/api\/v1\/devices\/([A-Za-z0-9_-]{1,128})$/u, methods: ['PATCH', 'DELETE'] },
  { name: 'rotate', path: /^\/api\/v1\/devices\/([A-Za-z0-9_-]{1,128})\/rotate-token$/u, methods: ['POST'] },
  { name: 'syncToken', path: /^\/api\/v1\/devices\/([A-Za-z0-9_-]{1,128})\/sync-token$/u, methods: ['POST', 'DELETE'] },
  { name: 'assignment', path: /^\/api\/v1\/devices\/([A-Za-z0-9_-]{1,128})\/location$/u, methods: ['GET', 'PUT'] },
  { name: 'sync', path: /^\/api\/v1\/devices\/([A-Za-z0-9_-]{1,128})\/location-sync$/u, methods: ['PUT'] },
  { name: 'preview', path: /^\/api\/v1\/devices\/([A-Za-z0-9_-]{1,128})\/preview$/u, methods: ['GET'] },
  { name: 'locations', path: /^\/api\/v1\/locations$/u, methods: ['GET', 'POST'] },
  { name: 'search', path: /^\/api\/v1\/locations\/search$/u, methods: ['GET'] },
  { name: 'location', path: /^\/api\/v1\/locations\/([A-Za-z0-9_-]{1,128})$/u, methods: ['PATCH', 'DELETE'] },
] as const satisfies readonly { name: string; path: RegExp; methods: readonly string[] }[];

const idPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const syncBearer = /^Bearer ([a-f0-9]{64})$/iu;
const bearerChallenge = { 'WWW-Authenticate': 'Bearer' };
const maxBodySize = 8 * 1024;
const locationFields = ['label', 'latitude', 'longitude', 'timezone', 'nameEn', 'nameJa', 'country'] as const;

const errors = {
  invalid_request: 400,
  invalid_observed_at: 400,
  unauthorized: 401,
  forbidden_origin: 403,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  internal_error: 500,
  provider_unavailable: 502,
} as const;

type ErrorCode = keyof typeof errors;

class RequestError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

function matchRoute(pathname: string) {
  for (const { name, path, methods } of routes) {
    const match = path.exec(pathname);
    if (match) return { name, methods: methods as readonly string[], id: match[1] ?? '' };
  }
  return null;
}

export function managementRouteMethods(pathname: string): readonly string[] | null {
  return pathname === '/api/v1/session' ? ['POST', 'DELETE'] : matchRoute(pathname)?.methods ?? null;
}

function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

function fail(error: ErrorCode, headers?: HeadersInit): Response {
  return json({ error }, errors[error], headers);
}

function noContent(): Response {
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

function checkContentLength(request: Request): number {
  const header = request.headers.get('Content-Length');
  if (header === null) return 0;
  if (!/^\d+$/u.test(header)) throw new RequestError('invalid_request');
  const length = Number(header);
  if (length > maxBodySize) throw new RequestError('payload_too_large');
  return length;
}

async function requireNoBody(request: Request): Promise<void> {
  if (checkContentLength(request) > 0) throw new RequestError('invalid_request');
  if (!request.body) return;

  // A service binding can represent a bodyless request as an empty stream.
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value.byteLength !== 0) throw new RequestError('invalid_request');
    }
  } catch {
    void reader.cancel().catch(() => {});
    throw new RequestError('invalid_request');
  } finally {
    reader.releaseLock();
  }
}

async function readObject(request: Request): Promise<JsonObject> {
  checkContentLength(request);
  const mediaType = request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') throw new RequestError('unsupported_media_type');
  if (!request.body) throw new RequestError('invalid_request');

  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBodySize);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > maxBodySize - size) {
        void reader.cancel().catch(() => {});
        throw new RequestError('payload_too_large');
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
    const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new RequestError('invalid_request');
    return data as JsonObject;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError('invalid_request');
  } finally {
    reader.releaseLock();
  }
}

function requireKeys(data: JsonObject, keys: readonly string[]): void {
  if (Object.keys(data).some((key) => !keys.includes(key))) throw new RequestError('invalid_request');
}

function requireText(value: unknown, maxLength = 128): string {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cs}\uFFFD]/u.test(value)) throw new RequestError('invalid_request');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) throw new RequestError('invalid_request');
  return trimmed;
}

function requireCoordinate(value: unknown, bound: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > bound) {
    throw new RequestError('invalid_request');
  }
  return value;
}

function requireTimeZone(value: unknown): string {
  const timezone = requireText(value);
  if (!/^[A-Za-z]/u.test(timezone)) throw new RequestError('invalid_request');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new RequestError('invalid_request');
  }
  return timezone;
}

function requireRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RequestError('invalid_request');
  }
  return value;
}

function parseLocationPatch(data: JsonObject): Partial<LocationInput> {
  requireKeys(data, locationFields);
  if (Object.keys(data).length === 0) throw new RequestError('invalid_request');
  const patch: Partial<LocationInput> = {};
  if (Object.hasOwn(data, 'label')) patch.label = requireText(data.label);
  if (Object.hasOwn(data, 'latitude')) patch.latitude = requireCoordinate(data.latitude, 90);
  if (Object.hasOwn(data, 'longitude')) patch.longitude = requireCoordinate(data.longitude, 180);
  if (Object.hasOwn(data, 'timezone')) patch.timezone = requireTimeZone(data.timezone);
  for (const key of ['nameEn', 'nameJa', 'country'] as const) {
    if (Object.hasOwn(data, key)) patch[key] = data[key] === null ? null : requireText(data[key]);
  }
  return patch;
}

function parseLocation(data: JsonObject): LocationInput {
  const patch = parseLocationPatch(data);
  const { label, latitude, longitude, timezone } = patch;
  if (label === undefined || latitude === undefined || longitude === undefined || timezone === undefined) {
    throw new RequestError('invalid_request');
  }
  return { ...patch, label, latitude, longitude, timezone };
}

function assignmentResponse(result: AssignmentResult, sync = false): Response {
  switch (result.status) {
    case 'not_found': return fail('not_found');
    case 'conflict': return json({ error: 'conflict', revision: result.revision }, 409);
    case 'applied':
    case 'unchanged':
      return sync ? json({ status: result.status, revision: result.assignment.revision }) : json(result);
  }
}

async function handleSync(request: Request, store: ManagementStore, id: string): Promise<Response> {
  const token = syncBearer.exec(request.headers.get('Authorization') ?? '')?.[1];
  if (!token) return fail('unauthorized', bearerChallenge);
  const data = await readObject(request);
  requireKeys(data, ['label', 'latitude', 'longitude', 'timezone', 'observedAt', 'expectedRevision']);
  const { observedAt, expectedRevision, ...place } = data;
  const result = await store.syncLocation(id, token, {
    ...parseLocation(place), observedAt: requireText(observedAt, 40), expectedRevision: requireRevision(expectedRevision),
  });
  switch (result.status) {
    case 'unauthorized': return fail('unauthorized', bearerChallenge);
    case 'invalid_observed_at': return fail('invalid_observed_at');
    default: return assignmentResponse(result, true);
  }
}

function searchName(url: URL): string {
  try {
    decodeURIComponent(url.search);
  } catch {
    throw new RequestError('invalid_request');
  }
  if (url.searchParams.size !== 1) throw new RequestError('invalid_request');
  return requireText(url.searchParams.get('name'));
}

export function createManagementHandler({ store, sessionOwner, trustedWebOrigin, preview, searchPlaces }: ManagementOptions) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = matchRoute(url.pathname);
    if (!route) return fail('not_found');
    const { name, id, methods } = route;
    const { method } = request;
    if (!methods.includes(method)) return fail('method_not_allowed', { Allow: methods.join(', ') });
    if (name !== 'search' && url.search !== '') return fail('invalid_request');
    if (name === 'health') return json({ status: 'ok' });

    try {
      if (name === 'sync') return await handleSync(request, store, id);
      const ownerId = await sessionOwner(request);
      if (!ownerId) return fail('unauthorized');
      if (method !== 'GET' && !allowsManagementWriteOrigin(request, trustedWebOrigin)) return fail('forbidden_origin');

      switch (name) {
        case 'devices': {
          if (method === 'GET') return json({ devices: await store.listDevices(ownerId) });
          const data = await readObject(request);
          requireKeys(data, ['label']);
          const label = requireText(data.label);
          await store.ensureUser(ownerId);
          const created = await store.createDevice(ownerId, label);
          return json(created, 201, { Location: `/api/v1/devices/${created.device.id}` });
        }
        case 'device': {
          if (method === 'DELETE') {
            await requireNoBody(request);
            return await store.revokeDevice(ownerId, id) ? noContent() : fail('not_found');
          }
          const data = await readObject(request);
          requireKeys(data, ['label']);
          const device = await store.updateDevice(ownerId, id, requireText(data.label));
          return device ? json({ device }) : fail('not_found');
        }
        case 'rotate': {
          await requireNoBody(request);
          const rotated = await store.rotateDeviceToken(ownerId, id);
          return rotated ? json(rotated) : fail('not_found');
        }
        case 'syncToken': {
          await requireNoBody(request);
          if (method === 'DELETE') return await store.revokeSyncToken(ownerId, id) ? noContent() : fail('not_found');
          const rotated = await store.rotateSyncToken(ownerId, id);
          return rotated ? json(rotated) : fail('not_found');
        }
        case 'locations': {
          if (method === 'GET') return json({ locations: await store.listLocations(ownerId) });
          const input = parseLocation(await readObject(request));
          await store.ensureUser(ownerId);
          const location = await store.createLocation(ownerId, input);
          return json({ location }, 201, { Location: `/api/v1/locations/${location.id}` });
        }
        case 'location': {
          if (method === 'DELETE') {
            await requireNoBody(request);
            const result = await store.deleteLocation(ownerId, id);
            return result === 'deleted' ? noContent() : fail(result);
          }
          const patch = parseLocationPatch(await readObject(request));
          const location = await store.updateLocation(ownerId, id, patch);
          return location ? json({ location }) : fail('not_found');
        }
        case 'assignment': {
          if (method === 'GET') {
            const { assignment } = await store.getLocationState(ownerId, id);
            if (!assignment) return fail('not_found');
            const { label, latitude, longitude, timezone, country, nameEn, nameJa } = assignment.location;
            return json({ label, latitude, longitude, timezone, country, nameEn, nameJa,
              source: assignment.source, observedAt: assignment.observedAt },
            200, { 'Content-Disposition': 'attachment; filename="airm-bridge-current-location.json"' });
          }
          const data = await readObject(request);
          requireKeys(data, ['locationId', 'expectedRevision']);
          const { locationId, expectedRevision } = data;
          const revision = requireRevision(expectedRevision);
          if (locationId === null) {
            const result = await store.clearLocation(ownerId, id, revision);
            if (result.status === 'not_found') return fail('not_found');
            if (result.status === 'conflict') return json({ error: 'conflict', revision: result.revision }, 409);
            return json({ status: result.status, assignment: null, revision: result.revision });
          }
          if (typeof locationId !== 'string' || !idPattern.test(locationId)) return fail('invalid_request');
          return assignmentResponse(await store.assignLocation(ownerId, id, locationId, revision));
        }
        case 'preview': {
          const device = await store.getDevice(ownerId, id);
          if (!device) return fail('not_found');
          const { assignment, revision: locationRevision } = await store.getLocationState(ownerId, id);
          try {
            const weather = assignment && preview ? await preview(assignment.location) : null;
            return json({ device, assignment, locationRevision, preview: weather ?? null });
          } catch {
            return json({ device, assignment, locationRevision, preview: null, previewError: 'provider_unavailable' });
          }
        }
        case 'search': {
          const query = searchName(url);
          if (!searchPlaces) return fail('provider_unavailable');
          try {
            return json({ places: await searchPlaces(query) });
          } catch {
            return fail('provider_unavailable');
          }
        }
      }
    } catch (error) {
      return error instanceof RequestError ? fail(error.code) : fail('internal_error');
    }
  };
}
