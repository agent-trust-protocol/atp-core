-- Record when a permission grant was revoked.
-- Safe to run more than once. Grants revoked before this column existed keep
-- revoked_at NULL; the permission service reports their grant time instead.
ALTER TABLE atp_permissions.grants
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMP WITH TIME ZONE;
