CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE devices (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 128),
  token_hash TEXT UNIQUE,
  token_version INTEGER NOT NULL CHECK (token_version BETWEEN 1 AND 9007199254740991),
  sync_token_hash TEXT UNIQUE,
  sync_token_version INTEGER NOT NULL DEFAULT 0
    CHECK (sync_token_version BETWEEN 0 AND 9007199254740991),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  UNIQUE (owner_id, id),
  CHECK (token_hash IS NULL OR (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')),
  CHECK (sync_token_hash IS NULL OR
    (length(sync_token_hash) = 64 AND sync_token_hash NOT GLOB '*[^0-9a-f]*' AND sync_token_version > 0)),
  CHECK ((revoked_at IS NULL AND token_hash IS NOT NULL) OR
    (revoked_at IS NOT NULL AND token_hash IS NULL AND sync_token_hash IS NULL))
) STRICT;

CREATE INDEX devices_owner_created ON devices(owner_id, created_at, id);

CREATE TABLE locations (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 128),
  name_en TEXT CHECK (name_en IS NULL OR length(trim(name_en)) BETWEEN 1 AND 128),
  name_ja TEXT CHECK (name_ja IS NULL OR length(trim(name_ja)) BETWEEN 1 AND 128),
  country TEXT CHECK (country IS NULL OR length(trim(country)) BETWEEN 1 AND 128),
  latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  timezone TEXT NOT NULL CHECK (length(trim(timezone)) BETWEEN 1 AND 128),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_id, id)
) STRICT;

CREATE INDEX locations_owner_created ON locations(owner_id, created_at, id);

CREATE TABLE device_locations (
  device_id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  location_id TEXT,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at TEXT NOT NULL,
  sync_label TEXT CHECK (sync_label IS NULL OR length(trim(sync_label)) BETWEEN 1 AND 128),
  sync_latitude REAL CHECK (sync_latitude IS NULL OR sync_latitude BETWEEN -90 AND 90),
  sync_longitude REAL CHECK (sync_longitude IS NULL OR sync_longitude BETWEEN -180 AND 180),
  sync_timezone TEXT CHECK (sync_timezone IS NULL OR length(trim(sync_timezone)) BETWEEN 1 AND 128),
  last_observed_at TEXT,
  FOREIGN KEY (owner_id, device_id) REFERENCES devices(owner_id, id),
  FOREIGN KEY (owner_id, location_id) REFERENCES locations(owner_id, id),
  CHECK ((location_id IS NOT NULL AND sync_label IS NULL AND sync_latitude IS NULL
      AND sync_longitude IS NULL AND sync_timezone IS NULL)
    OR (location_id IS NULL AND sync_label IS NOT NULL AND sync_latitude IS NOT NULL
      AND sync_longitude IS NOT NULL AND sync_timezone IS NOT NULL AND last_observed_at IS NOT NULL))
) STRICT;

CREATE INDEX device_locations_owner_location ON device_locations(owner_id, location_id);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  device_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'device_created', 'device_updated', 'device_revoked', 'device_token_rotated',
    'sync_token_issued', 'sync_token_revoked', 'location_created', 'location_updated',
    'location_deleted', 'location_assigned', 'location_synced'
  )),
  created_at TEXT NOT NULL,
  FOREIGN KEY (owner_id, device_id) REFERENCES devices(owner_id, id)
) STRICT;

CREATE INDEX audit_events_owner_created ON audit_events(owner_id, created_at, id);

CREATE INDEX audit_events_owner_device ON audit_events(owner_id, device_id);
