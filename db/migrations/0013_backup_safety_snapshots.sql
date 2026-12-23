-- Pre-restore safety snapshots (2026-12-23 restore hardening).
-- Every shop backup restore first stores a signed, gzipped snapshot of the
-- shop's current allowlisted data here, inside the same transaction as the
-- restore itself, so a committed restore always has a durable way back.
-- Retention is enforced by the restore path (latest 5 per shop, 30 days).
-- This table is deliberately NOT part of the backup allowlist: snapshots
-- are never exported inside a shop backup or restored from one.
CREATE TABLE IF NOT EXISTS backup_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'pre_restore' CHECK (kind IN ('pre_restore')),
  source text NOT NULL DEFAULT 'upload' CHECK (source IN ('upload', 'drive')),
  checksum text,
  signature_key_id text,
  size_bytes integer NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  row_count integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  payload bytea NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days')
);
CREATE INDEX IF NOT EXISTS idx_backup_snapshots_org_created
  ON backup_snapshots(organization_id, created_at DESC);
