import { createHash, randomBytes, randomUUID } from 'node:crypto';

type D1Value = string | number | null;

type D1Result<T> = {
  results: T[];
};

interface D1Statement {
  bind(...values: D1Value[]): D1Statement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run(): Promise<D1Result<unknown>>;
}

export interface D1Database {
  prepare(sql: string): D1Statement;
  batch<T = unknown>(statements: D1Statement[]): Promise<D1Result<T>[]>;
}

export type Device = {
  id: string;
  ownerId: string;
  label: string;
  tokenVersion: number;
  syncTokenVersion: number;
  syncTokenEnabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
};

type DeviceRow = Omit<Device, 'syncTokenEnabled'> & { syncTokenEnabled: 0 | 1 };

export type IssuedDeviceToken = {
  device: Device;
  token: string;
};

export type LocationInput = {
  label: string;
  nameEn?: string | null;
  nameJa?: string | null;
  country?: string | null;
  latitude: number;
  longitude: number;
  timezone: string;
};

export type Location = Required<LocationInput> & {
  id: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
};

type AssignmentBase = {
  deviceId: string;
  revision: number;
  lastServedRevision: number | null;
  updatedAt: string;
};

export type Assignment = AssignmentBase & (
  | { source: 'manual'; locationId: string; observedAt: null; location: Location }
  | {
      source: 'sync';
      locationId: null;
      observedAt: string;
      location: Omit<Location, 'id'> & { id: null };
    }
);

type AssignmentRow = Omit<Location, 'id' | 'updatedAt'> & AssignmentBase & {
  locationId: string | null;
  lastObservedAt: string | null;
  locationUpdatedAt: string;
};

type LocationStateRow = AssignmentRow | { deviceId: null; revision: number };

type LocationState = { assignment: Assignment | null; revision: number };

export type ClearLocationResult =
  | { status: 'applied' | 'unchanged' | 'conflict'; revision: number }
  | { status: 'not_found' };

export type AssignmentResult =
  | { status: 'applied' | 'unchanged'; assignment: Assignment }
  | { status: 'conflict'; assignment: Assignment | null; revision: number }
  | { status: 'not_found' };

export type SyncInput = Pick<LocationInput, 'label' | 'latitude' | 'longitude' | 'timezone'> & {
  observedAt: string;
  expectedRevision: number;
  repairVistinkFallback?: true;
};

export const vistinkFallbackLabel = 'Vistink location';

export type SyncResult = Exclude<AssignmentResult, { status: 'not_found' }>
  | { status: 'unauthorized' | 'invalid_observed_at' };

export type AuditEvent = {
  id: number;
  ownerId: string;
  deviceId: string | null;
  action: 'device_created' | 'device_updated' | 'device_revoked' | 'device_token_rotated'
    | 'sync_token_issued' | 'sync_token_revoked' | 'location_created' | 'location_updated'
    | 'location_deleted' | 'location_assigned' | 'location_synced';
  createdAt: string;
};

export type ManagementStore = ReturnType<typeof createD1Store>;

const tokenPattern = /^[a-f0-9]{64}$/u;
const observationPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const maximumObservationAgeMs = 24 * 60 * 60 * 1000;
const maximumObservationLeadMs = 5 * 60 * 1000;
const deviceColumns = `id, owner_id AS ownerId, label, token_version AS tokenVersion,
  sync_token_version AS syncTokenVersion, (sync_token_hash IS NOT NULL) AS syncTokenEnabled,
  created_at AS createdAt, updated_at AS updatedAt, last_seen_at AS lastSeenAt, revoked_at AS revokedAt`;
const locationColumns = `id, owner_id AS ownerId, label, name_en AS nameEn, name_ja AS nameJa,
  country, latitude, longitude, timezone, created_at AS createdAt, updated_at AS updatedAt`;

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function deviceFromRow(row: DeviceRow): Device {
  return { ...row, syncTokenEnabled: row.syncTokenEnabled === 1 };
}

function locationValues(input: LocationInput): D1Value[] {
  return [input.label, input.nameEn ?? null, input.nameJa ?? null, input.country ?? null,
    input.latitude, input.longitude, input.timezone];
}

function assignmentFromRow(row: LocationStateRow | undefined): Assignment | null {
  if (!row || row.deviceId === null) return null;

  const state = {
    deviceId: row.deviceId, revision: row.revision,
    lastServedRevision: row.lastServedRevision, updatedAt: row.updatedAt,
  };
  const location = {
    ownerId: row.ownerId,
    label: row.label,
    nameEn: row.nameEn,
    nameJa: row.nameJa,
    country: row.country,
    latitude: row.latitude,
    longitude: row.longitude,
    timezone: row.timezone,
    createdAt: row.createdAt,
    updatedAt: row.locationUpdatedAt,
  };
  if (row.locationId !== null) {
    return {
      ...state, source: 'manual', locationId: row.locationId, observedAt: null,
      location: { id: row.locationId, ...location },
    };
  }
  if (row.lastObservedAt === null) throw new Error('Missing synchronization timestamp');
  return {
    ...state, source: 'sync', locationId: null, observedAt: row.lastObservedAt,
    location: { id: null, ...location },
  };
}

function normalizeObservation(value: string, now: number): string | null {
  if (!observationPattern.test(value)) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp < now - maximumObservationAgeMs
    || timestamp > now + maximumObservationLeadMs) return null;
  const normalized = new Date(timestamp).toISOString();
  return normalized.slice(0, 19) === value.slice(0, 19) ? normalized : null;
}

export function createD1Store(db: D1Database, { now = () => new Date() } = {}) {
  const statement = (sql: string, ...values: D1Value[]): D1Statement =>
    db.prepare(sql).bind(...values);

  // All uses immediately follow the mutation in the same D1 batch.
  const audit = (ownerId: string, deviceId: string | null, action: AuditEvent['action'], at: string) =>
    statement(`INSERT INTO audit_events (owner_id, device_id, action, created_at)
      SELECT ?, ?, ?, ? WHERE changes() = 1`, ownerId, deviceId, action, at);

  const lookupDevice = (ownerId: string, deviceId: string) =>
    statement(`SELECT ${deviceColumns} FROM devices WHERE owner_id = ? AND id = ?`, ownerId, deviceId);

  const lookupLocation = (ownerId: string, locationId: string) =>
    statement(`SELECT ${locationColumns} FROM locations WHERE owner_id = ? AND id = ?`, ownerId, locationId);

  const lookupLocationState = (deviceWhere: string, ...values: D1Value[]) =>
    statement(`SELECT a.device_id AS deviceId, a.owner_id AS ownerId, a.location_id AS locationId,
        COALESCE(a.revision, d.location_revision_floor) AS revision,
        a.last_served_revision AS lastServedRevision,
        a.updated_at AS updatedAt, a.last_observed_at AS lastObservedAt,
        COALESCE(l.label, a.sync_label) AS label, l.name_en AS nameEn, l.name_ja AS nameJa, l.country,
        COALESCE(l.latitude, a.sync_latitude) AS latitude,
        COALESCE(l.longitude, a.sync_longitude) AS longitude,
        COALESCE(l.timezone, a.sync_timezone) AS timezone,
        COALESCE(l.created_at, a.updated_at) AS createdAt,
        COALESCE(l.updated_at, a.updated_at) AS locationUpdatedAt
      FROM devices AS d
      LEFT JOIN device_locations AS a ON a.owner_id = d.owner_id AND a.device_id = d.id
      LEFT JOIN locations AS l ON l.owner_id = a.owner_id AND l.id = a.location_id
      WHERE d.revoked_at IS NULL AND ${deviceWhere}`, ...values);

  async function rotateToken(
    ownerId: string, deviceId: string, scope: 'device' | 'sync',
  ): Promise<IssuedDeviceToken | null> {
    const at = now().toISOString();
    const token = randomBytes(32).toString('hex');
    const fields = scope === 'device'
      ? 'token_hash = ?, token_version = token_version + 1'
      : 'sync_token_hash = ?, sync_token_version = sync_token_version + 1';
    const action = scope === 'device' ? 'device_token_rotated' : 'sync_token_issued';
    const [updated] = await db.batch<DeviceRow>([
      statement(`UPDATE devices SET ${fields}, updated_at = ?
        WHERE owner_id = ? AND id = ? AND revoked_at IS NULL
        RETURNING ${deviceColumns}`, tokenHash(token), at, ownerId, deviceId),
      audit(ownerId, deviceId, action, at),
    ]);
    const row = updated?.results[0];
    return row ? { device: deviceFromRow(row), token } : null;
  }

  async function ensureUser(ownerId: string): Promise<void> {
    await statement('INSERT INTO users (id, created_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING',
      ownerId, now().toISOString()).run();
  }

  async function listDevices(ownerId: string): Promise<Device[]> {
    const { results } = await statement(`SELECT ${deviceColumns} FROM devices
      WHERE owner_id = ? ORDER BY created_at, id`, ownerId).all<DeviceRow>();
    return results.map(deviceFromRow);
  }

  async function getDevice(ownerId: string, deviceId: string): Promise<Device | null> {
    const row = await lookupDevice(ownerId, deviceId).first<DeviceRow>();
    return row ? deviceFromRow(row) : null;
  }

  async function createDevice(ownerId: string, label: string): Promise<IssuedDeviceToken> {
    const deviceId = randomUUID();
    const token = randomBytes(32).toString('hex');
    const at = now().toISOString();
    const [inserted] = await db.batch<DeviceRow>([
      statement(`INSERT INTO devices (id, owner_id, label, token_hash, token_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?) RETURNING ${deviceColumns}`,
      deviceId, ownerId, label, tokenHash(token), at, at),
      audit(ownerId, deviceId, 'device_created', at),
    ]);
    const row = inserted?.results[0];
    if (!row) throw new Error('Device registration did not return a row');
    return { device: deviceFromRow(row), token };
  }

  async function updateDevice(ownerId: string, deviceId: string, label: string): Promise<Device | null> {
    const at = now().toISOString();
    const [, , selected] = await db.batch<DeviceRow>([
      statement(`UPDATE devices SET label = ?, updated_at = ?
        WHERE owner_id = ? AND id = ? AND revoked_at IS NULL AND label IS NOT ?`,
      label, at, ownerId, deviceId, label),
      audit(ownerId, deviceId, 'device_updated', at),
      statement(`SELECT ${deviceColumns} FROM devices WHERE owner_id = ? AND id = ? AND revoked_at IS NULL`,
        ownerId, deviceId),
    ]);
    const row = selected?.results[0];
    return row ? deviceFromRow(row) : null;
  }

  async function revokeDevice(ownerId: string, deviceId: string): Promise<boolean> {
    const at = now().toISOString();
    const [updated] = await db.batch<{ id: string }>([
      statement(`UPDATE devices SET revoked_at = ?, updated_at = ?, token_hash = NULL, sync_token_hash = NULL
        WHERE owner_id = ? AND id = ? AND revoked_at IS NULL RETURNING id`, at, at, ownerId, deviceId),
      audit(ownerId, deviceId, 'device_revoked', at),
      statement(`DELETE FROM device_locations WHERE changes() = 1 AND owner_id = ? AND device_id = ?`,
        ownerId, deviceId),
    ]);
    return Boolean(updated?.results[0]);
  }

  async function revokeSyncToken(ownerId: string, deviceId: string): Promise<boolean> {
    const at = now().toISOString();
    const [updated] = await db.batch<{ id: string }>([
      statement(`UPDATE devices SET sync_token_hash = NULL, updated_at = ?
        WHERE owner_id = ? AND id = ? AND revoked_at IS NULL AND sync_token_hash IS NOT NULL
        RETURNING id`, at, ownerId, deviceId),
      audit(ownerId, deviceId, 'sync_token_revoked', at),
    ]);
    return Boolean(updated?.results[0]);
  }

  async function authenticateDevice(token: string): Promise<Device | null> {
    if (!tokenPattern.test(token)) return null;
    const at = now().toISOString();
    const row = await statement(`UPDATE devices SET last_seen_at = MAX(COALESCE(last_seen_at, ?), ?)
      WHERE token_hash = ? AND revoked_at IS NULL RETURNING ${deviceColumns}`, at, at, tokenHash(token))
      .first<DeviceRow>();
    return row ? deviceFromRow(row) : null;
  }

  async function listLocations(ownerId: string): Promise<Location[]> {
    const { results } = await statement(`SELECT ${locationColumns} FROM locations
      WHERE owner_id = ? ORDER BY created_at, id`, ownerId).all<Location>();
    return results;
  }

  function getLocation(ownerId: string, locationId: string): Promise<Location | null> {
    return lookupLocation(ownerId, locationId).first<Location>();
  }

  async function createLocation(ownerId: string, input: LocationInput): Promise<Location> {
    const at = now().toISOString();
    const [inserted] = await db.batch<Location>([
      statement(`INSERT INTO locations
        (id, owner_id, label, name_en, name_ja, country, latitude, longitude, timezone, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${locationColumns}`,
      randomUUID(), ownerId, ...locationValues(input), at, at),
      audit(ownerId, null, 'location_created', at),
    ]);
    const location = inserted?.results[0];
    if (!location) throw new Error('Saved location did not return a row');
    return location;
  }

  async function updateLocation(
    ownerId: string, locationId: string, input: Partial<LocationInput>,
  ): Promise<Location | null> {
    const fields = Object.entries({
      label: input.label,
      name_en: input.nameEn,
      name_ja: input.nameJa,
      country: input.country,
      latitude: input.latitude,
      longitude: input.longitude,
      timezone: input.timezone,
    }).filter((entry): entry is [string, D1Value] => entry[1] !== undefined);
    if (fields.length === 0) return getLocation(ownerId, locationId);

    const at = now().toISOString();
    const columns = fields.map(([column]) => column);
    const values = fields.map(([, value]) => value);
    const [, , , selected] = await db.batch<Location>([
      statement(`UPDATE locations
        SET ${columns.map((column) => `${column} = ?`).join(', ')}, updated_at = ?
        WHERE owner_id = ? AND id = ?
          AND (${columns.join(', ')}) IS NOT (${columns.map(() => '?').join(', ')})`,
      ...values, at, ownerId, locationId, ...values),
      audit(ownerId, null, 'location_updated', at),
      statement(`UPDATE device_locations SET revision = revision + 1, updated_at = ?
        WHERE changes() = 1 AND owner_id = ? AND location_id = ?`, at, ownerId, locationId),
      lookupLocation(ownerId, locationId),
    ]);
    return selected?.results[0] ?? null;
  }

  async function deleteLocation(ownerId: string, locationId: string): Promise<'deleted' | 'not_found' | 'conflict'> {
    const [deleted, , selected] = await db.batch<{ id: string }>([
      statement(`DELETE FROM locations WHERE owner_id = ? AND id = ? AND NOT EXISTS (
        SELECT 1 FROM device_locations WHERE owner_id = ? AND location_id = ?
      ) RETURNING id`, ownerId, locationId, ownerId, locationId),
      audit(ownerId, null, 'location_deleted', now().toISOString()),
      lookupLocation(ownerId, locationId),
    ]);
    if (deleted?.results[0]) return 'deleted';
    return selected?.results[0] ? 'conflict' : 'not_found';
  }

  async function getLocationState(ownerId: string, deviceId: string): Promise<LocationState> {
    const row = await lookupLocationState('d.owner_id = ? AND d.id = ?', ownerId, deviceId).first<LocationStateRow>();
    return { assignment: assignmentFromRow(row ?? undefined), revision: row?.revision ?? 0 };
  }

  async function getAssignment(ownerId: string, deviceId: string): Promise<Assignment | null> {
    return (await getLocationState(ownerId, deviceId)).assignment;
  }

  async function clearLocation(
    ownerId: string, deviceId: string, expectedRevision: number,
  ): Promise<ClearLocationResult> {
    const at = now().toISOString();
    // Remember a replay barrier after deleting the assigned coordinates and label.
    const [, deleted, , selected] = await db.batch<LocationStateRow>([
      statement(`UPDATE devices AS d SET location_revision_floor = ? + 1,
          location_observation_cutoff = MAX(?, COALESCE(d.location_observation_cutoff, ?), COALESCE((
            SELECT a.last_observed_at FROM device_locations AS a
            WHERE a.owner_id = d.owner_id AND a.device_id = d.id
          ), ?))
        WHERE d.owner_id = ? AND d.id = ? AND d.revoked_at IS NULL AND EXISTS (
          SELECT 1 FROM device_locations AS a
          WHERE a.owner_id = d.owner_id AND a.device_id = d.id AND a.revision = ?
        )`, expectedRevision, at, at, at, ownerId, deviceId, expectedRevision),
      statement(`DELETE FROM device_locations
        WHERE changes() = 1 AND owner_id = ? AND device_id = ? AND revision = ?
        RETURNING device_id`, ownerId, deviceId, expectedRevision),
      audit(ownerId, deviceId, 'location_deleted', at),
      lookupLocationState('d.owner_id = ? AND d.id = ?', ownerId, deviceId),
    ]);
    const state = selected?.results[0];
    if (!state) return { status: 'not_found' };
    if (deleted?.results[0]) return { status: 'applied', revision: state.revision };
    if (state.deviceId === null && state.revision === expectedRevision) {
      return { status: 'unchanged', revision: state.revision };
    }
    return { status: 'conflict', revision: state.revision };
  }

  async function recordLocationResponse(device: Device, revision: number): Promise<void> {
    await statement(`UPDATE device_locations AS a SET last_served_revision = a.revision
      WHERE a.owner_id = ? AND a.device_id = ? AND a.revision = ?
        AND a.last_served_revision IS NOT a.revision
        AND EXISTS (SELECT 1 FROM devices AS d WHERE d.owner_id = a.owner_id AND d.id = a.device_id
          AND d.revoked_at IS NULL AND d.token_version = ?)`,
    device.ownerId, device.id, revision, device.tokenVersion).run();
  }

  async function assignLocation(
    ownerId: string, deviceId: string, locationId: string, expectedRevision: number,
  ): Promise<AssignmentResult> {
    const at = now().toISOString();
    const [written, , exists, selected] = await db.batch<LocationStateRow>([
      statement(`INSERT INTO device_locations (owner_id, device_id, location_id, revision, updated_at)
        SELECT d.owner_id, d.id, l.id, COALESCE(a.revision, d.location_revision_floor) + 1, ?
        FROM devices AS d
        JOIN locations AS l ON l.owner_id = d.owner_id AND l.id = ?
        LEFT JOIN device_locations AS a ON a.owner_id = d.owner_id AND a.device_id = d.id
        WHERE d.owner_id = ? AND d.id = ? AND d.revoked_at IS NULL
          AND COALESCE(a.revision, d.location_revision_floor) = ? AND a.location_id IS NOT l.id
        ON CONFLICT (device_id) DO UPDATE SET location_id = excluded.location_id,
          revision = excluded.revision, updated_at = excluded.updated_at,
          sync_label = NULL, sync_latitude = NULL, sync_longitude = NULL, sync_timezone = NULL
        RETURNING revision`, at, locationId, ownerId, deviceId, expectedRevision),
      audit(ownerId, deviceId, 'location_assigned', at),
      statement(`SELECT 1 FROM devices AS d JOIN locations AS l ON l.owner_id = d.owner_id
        WHERE d.owner_id = ? AND d.id = ? AND d.revoked_at IS NULL AND l.id = ?`, ownerId, deviceId, locationId),
      lookupLocationState('d.owner_id = ? AND d.id = ?', ownerId, deviceId),
    ]);
    if (!exists?.results[0]) return { status: 'not_found' };
    const state = selected?.results[0];
    const assignment = assignmentFromRow(state);
    if (assignment && written?.results[0]) return { status: 'applied', assignment };
    if (assignment?.revision === expectedRevision && assignment.locationId === locationId) {
      return { status: 'unchanged', assignment };
    }
    return { status: 'conflict', assignment, revision: state?.revision ?? 0 };
  }

  async function syncLocation(deviceId: string, token: string, input: SyncInput): Promise<SyncResult> {
    if (!tokenPattern.test(token)) return { status: 'unauthorized' };

    const at = now();
    const observedAt = normalizeObservation(input.observedAt, at.getTime());
    const hash = tokenHash(token);
    const deviceWhere = 'd.id = ? AND d.sync_token_hash = ?';
    const lookupCredential = statement(`SELECT 1 FROM devices AS d WHERE d.revoked_at IS NULL AND ${deviceWhere}`,
      deviceId, hash);
    if (!observedAt) {
      const authorized = await lookupCredential.first();
      return { status: authorized ? 'invalid_observed_at' : 'unauthorized' };
    }

    const values = [input.label, input.latitude, input.longitude, input.timezone];
    const [authorized, written, , observed, selected] = await db.batch<LocationStateRow>([
      lookupCredential,
      statement(`INSERT INTO device_locations
          (owner_id, device_id, revision, updated_at, sync_label, sync_latitude,
           sync_longitude, sync_timezone, last_observed_at)
        SELECT d.owner_id, d.id, COALESCE(a.revision, d.location_revision_floor) + 1, ?, ?, ?, ?, ?, ?
        FROM devices AS d
        LEFT JOIN device_locations AS a ON a.owner_id = d.owner_id AND a.device_id = d.id
        WHERE d.revoked_at IS NULL AND ${deviceWhere}
          AND COALESCE(a.revision, d.location_revision_floor) = ?
          AND (d.location_observation_cutoff IS NULL OR d.location_observation_cutoff < ?)
          AND (
            a.last_observed_at IS NULL OR a.last_observed_at < ?
            OR (
              ? = 1 AND a.location_id IS NULL AND a.last_observed_at = ? AND a.sync_label = ?
              AND (a.sync_latitude, a.sync_longitude, a.sync_timezone) IS (?, ?, ?)
            )
          )
          AND (a.sync_label, a.sync_latitude, a.sync_longitude, a.sync_timezone) IS NOT (?, ?, ?, ?)
        ON CONFLICT (device_id) DO UPDATE SET location_id = NULL,
          revision = excluded.revision, updated_at = excluded.updated_at, sync_label = excluded.sync_label,
          sync_latitude = excluded.sync_latitude, sync_longitude = excluded.sync_longitude,
          sync_timezone = excluded.sync_timezone, last_observed_at = excluded.last_observed_at
        RETURNING revision`, at.toISOString(), ...values, observedAt,
      deviceId, hash, input.expectedRevision, observedAt, observedAt,
      input.repairVistinkFallback === true ? 1 : 0, observedAt, vistinkFallbackLabel,
      input.latitude, input.longitude, input.timezone, ...values),
      statement(`INSERT INTO audit_events (owner_id, device_id, action, created_at)
        SELECT d.owner_id, d.id, 'location_synced', ? FROM devices AS d
        WHERE changes() = 1 AND d.revoked_at IS NULL AND ${deviceWhere}`, at.toISOString(), deviceId, hash),
      statement(`UPDATE device_locations SET last_observed_at = ?
        WHERE device_id = ? AND revision = ? AND last_observed_at < ?
          AND (sync_label, sync_latitude, sync_longitude, sync_timezone) IS (?, ?, ?, ?)
          AND EXISTS (SELECT 1 FROM devices AS d WHERE d.revoked_at IS NULL AND ${deviceWhere}
            AND d.owner_id = device_locations.owner_id)
        RETURNING revision`, observedAt, deviceId, input.expectedRevision, observedAt,
      ...values, deviceId, hash),
      lookupLocationState(deviceWhere, deviceId, hash),
    ]);
    if (!authorized?.results[0]) return { status: 'unauthorized' };
    const state = selected?.results[0];
    const assignment = assignmentFromRow(state);
    if (assignment?.source === 'sync' && written?.results[0]) return { status: 'applied', assignment };
    if (assignment?.source === 'sync' && (observed?.results[0] || (
      assignment.observedAt === observedAt && assignment.location.label === input.label
      && assignment.location.latitude === input.latitude && assignment.location.longitude === input.longitude
      && assignment.location.timezone === input.timezone
      && (input.expectedRevision === assignment.revision || input.expectedRevision === assignment.revision - 1)
    ))) return { status: 'unchanged', assignment };
    return { status: 'conflict', assignment, revision: state?.revision ?? 0 };
  }

  async function listAuditEvents(ownerId: string): Promise<AuditEvent[]> {
    const { results } = await statement(`SELECT id, owner_id AS ownerId, device_id AS deviceId, action,
      created_at AS createdAt FROM audit_events WHERE owner_id = ? ORDER BY created_at, id`, ownerId).all<AuditEvent>();
    return results;
  }

  return {
    ensureUser, listDevices, getDevice, createDevice, updateDevice, revokeDevice,
    rotateDeviceToken: (ownerId: string, deviceId: string) => rotateToken(ownerId, deviceId, 'device'),
    rotateSyncToken: (ownerId: string, deviceId: string) => rotateToken(ownerId, deviceId, 'sync'),
    revokeSyncToken, authenticateDevice, listLocations, getLocation, createLocation, updateLocation,
    deleteLocation, getAssignment, getLocationState, recordLocationResponse,
    assignLocation, clearLocation, syncLocation, listAuditEvents,
  };
}
