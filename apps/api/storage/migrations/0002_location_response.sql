ALTER TABLE device_locations ADD COLUMN last_served_revision INTEGER
  CHECK (last_served_revision BETWEEN 1 AND revision);
