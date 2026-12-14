-- Hybrid trust credentials (w3c-cg/atp PR #15): the revocation status table.
--
-- scripts/db/init-db.sql creates this table on a NEW database. Apply this file
-- once to a database that already existed before the hybrid trust endpoints
-- were enabled. It is safe to run more than once.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/db/migrate-hybrid-trust-status.sql

CREATE SCHEMA IF NOT EXISTS atp_credentials;

CREATE TABLE IF NOT EXISTS atp_credentials.hybrid_trust_status (
    credential_id TEXT PRIMARY KEY,
    list_id TEXT NOT NULL,
    status_index INTEGER NOT NULL CHECK (status_index >= 0),
    issued_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMP WITH TIME ZONE,
    UNIQUE (list_id, status_index)
);
