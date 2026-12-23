-- Per-shop Google Drive backup: each shop connects its OWN Drive, daily
-- backup of that shop's data only goes to a KAYAN folder in their Drive.
-- Refresh tokens are stored AES-256-GCM encrypted (key in server env),
-- isolated per organization. The platform-wide backup is separate/untouched.
CREATE TABLE IF NOT EXISTS drive_connections (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  google_email text,
  refresh_token_encrypted text NOT NULL,
  folder_id text,
  folder_name text NOT NULL DEFAULT 'KAYAN',
  connected_by uuid REFERENCES users(id) ON DELETE SET NULL,
  connected_at timestamptz NOT NULL DEFAULT now(),
  last_backup_at timestamptz,
  last_backup_status text CHECK (last_backup_status IN ('completed','failed')),
  last_backup_error text,
  last_file_id text,
  last_file_name text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS drive_oauth_states (
  state_hash text PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
