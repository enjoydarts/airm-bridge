ALTER TABLE devices ADD COLUMN location_revision_floor INTEGER NOT NULL DEFAULT 0
  CHECK (location_revision_floor BETWEEN 0 AND 9007199254740991);

ALTER TABLE devices ADD COLUMN location_observation_cutoff TEXT;

-- Protect cleared data even if a previous API Worker still attempts an upsert.
CREATE TRIGGER device_locations_reject_cleared_state
BEFORE INSERT ON device_locations
WHEN EXISTS (
  SELECT 1 FROM devices AS d
  WHERE d.owner_id = NEW.owner_id AND d.id = NEW.device_id
    AND (NEW.revision <= d.location_revision_floor
      OR (NEW.sync_label IS NOT NULL AND NEW.last_observed_at <= d.location_observation_cutoff))
)
BEGIN
  SELECT RAISE(ABORT, 'Location predates cleared state');
END;
