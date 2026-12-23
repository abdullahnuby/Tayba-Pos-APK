-- Auth hardening: store-bound login, strong admin/manager passwords,
-- 6-digit cashier PINs, restricted first-login credential upgrade.
-- Safe on live Tayba data: nobody is locked out. Existing users keep
-- logging in with their current PIN once, into a restricted session that
-- can only set the new credential; all shop data is untouched.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_pin boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS credential_version int NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lock_count int NOT NULL DEFAULT 0;

-- Existing admins/managers have no strong password yet; existing cashiers
-- may still be on a 4-digit PIN. Force an upgrade at next login.
UPDATE users SET must_change_password = true
 WHERE role IN ('admin','manager') AND password_hash IS NULL;
UPDATE users SET must_change_pin = true WHERE role = 'cashier';

-- Sessions are bound to the shop and to the credential version that
-- created them, so changing a credential kills every other session.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS organization_id uuid REFERENCES organizations(id) ON DELETE CASCADE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS credential_version int NOT NULL DEFAULT 1;
UPDATE sessions s SET organization_id = u.organization_id,
                      credential_version = u.credential_version
  FROM users u WHERE u.id = s.user_id AND s.organization_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_org ON sessions(organization_id);

-- Username uniqueness is per shop, case-insensitive.
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_org_username_lower
  ON users(organization_id, lower(username));

-- Per-identity + per-IP login throttling (hashed keys, no raw IPs stored).
CREATE TABLE IF NOT EXISTS login_attempts (
  attempt_key text PRIMARY KEY,
  failed_count int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Random, unguessable shop codes: one letter from the shop name/slug, a
-- hyphen, then 6 random symbols from an unambiguous alphabet (no 0/O, 1/I),
-- e.g. T-8F3K7Q. Generated once per shop and stable afterwards; the public
-- store slug (/shop/default, custom domains) is untouched.
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS shop_code text;
DO $$
DECLARE
  org record;
  prefix text;
  candidate text;
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  i int;
BEGIN
  FOR org IN SELECT id, name, slug FROM organizations WHERE shop_code IS NULL ORDER BY created_at LOOP
    IF org.slug = 'default' THEN
      prefix := 'T'; -- Tayba
    ELSE
      prefix := upper(substring(regexp_replace(org.name, '[^A-Za-z]', '', 'g') FROM 1 FOR 1));
      IF (prefix IS NULL OR prefix = '') AND org.slug NOT LIKE 'store-%' THEN
        prefix := upper(substring(regexp_replace(org.slug, '[^A-Za-z]', '', 'g') FROM 1 FOR 1));
      END IF;
    END IF;
    IF prefix IS NULL OR prefix = '' THEN prefix := 'K'; END IF;
    LOOP
      candidate := prefix || '-';
      FOR i IN 1..6 LOOP
        candidate := candidate || substr(alphabet, 1 + floor(random() * 32)::int, 1);
      END LOOP;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM organizations WHERE upper(shop_code) = candidate);
    END LOOP;
    UPDATE organizations SET shop_code = candidate WHERE id = org.id;
  END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_organizations_shop_code ON organizations(shop_code);
ALTER TABLE organizations ALTER COLUMN shop_code SET NOT NULL;
