-- 0004: multi-tenant product layer (organizations, plans, subscriptions/trial,
-- branch stock transfers, ETA/payment/hardware queues, error logs, backup
-- metadata) + organization_id isolation columns on the core entities.
--
-- Backfill safety: existing single-shop data is assigned to ONE default
-- organization on a grandfathered 'legacy' plan (no trial expiry), so the
-- live shop keeps working unchanged. On an empty database nothing is seeded
-- except plans; the first tenant arrives via /api/auth/setup or /api/auth/signup.
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS subscription_plans (
  code text PRIMARY KEY,
  name text NOT NULL,
  max_branches int NOT NULL CHECK (max_branches > 0),
  max_users int NOT NULL CHECK (max_users > 0),
  max_products int CHECK (max_products IS NULL OR max_products > 0), -- NULL = unlimited
  monthly_price_egp numeric(12,2) NOT NULL DEFAULT 0,
  features jsonb NOT NULL DEFAULT '{}'::jsonb,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO subscription_plans(code, name, max_branches, max_users, max_products, monthly_price_egp, features) VALUES
  ('trial',  'تجربة 14 يوم', 2,   5,   1000, 0,   '{"multiBranch":true,"transfers":true,"eta":false,"hardwareQueue":true}'::jsonb),
  ('basic',  'أساسي',        1,   5,   2000, 399, '{"multiBranch":false,"transfers":false,"eta":false,"hardwareQueue":true}'::jsonb),
  ('growth', 'نمو',          10,  50,  NULL, 799, '{"multiBranch":true,"transfers":true,"eta":true,"hardwareQueue":true}'::jsonb),
  ('legacy', 'المتجر الحالي', 999, 999, NULL, 0,  '{"multiBranch":true,"transfers":true,"eta":true,"hardwareQueue":true}'::jsonb)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES subscription_plans(code),
  status text NOT NULL DEFAULT 'trial'
    CHECK (status IN ('trial','active','past_due','cancelled','expired')),
  trial_ends_at timestamptz,
  current_period_start timestamptz,
  current_period_end timestamptz, -- NULL = no expiry (legacy)
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS organization_onboarding (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  store_profile_done boolean NOT NULL DEFAULT false,
  printer_tested boolean NOT NULL DEFAULT false,
  tax_profile_done boolean NOT NULL DEFAULT false,
  training_done boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Which branches a non-admin user may operate in (admins see the whole org).
CREATE TABLE IF NOT EXISTS user_branches (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, branch_id)
);
CREATE INDEX IF NOT EXISTS idx_user_branches_org ON user_branches(organization_id);

CREATE TABLE IF NOT EXISTS stock_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  from_branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  to_branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('draft','completed','cancelled')),
  notes text,
  idempotency_key text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK (from_branch_id <> to_branch_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_transfers_idempotency
  ON stock_transfers(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_transfers_org_created
  ON stock_transfers(organization_id, created_at DESC);
CREATE TABLE IF NOT EXISTS stock_transfer_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity int NOT NULL CHECK (quantity > 0)
);

-- ETA (Egyptian Tax Authority) document queue. This is an outbox/interface
-- only: no submission worker and no certification is implied by a row here.
CREATE TABLE IF NOT EXISTS eta_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  sale_id uuid REFERENCES sales(id) ON DELETE SET NULL,
  document_type text NOT NULL DEFAULT 'receipt'
    CHECK (document_type IN ('receipt','invoice','return_receipt','return_invoice')),
  status text NOT NULL DEFAULT 'blocked_not_configured'
    CHECK (status IN ('blocked_not_configured','queued','submitting','submitted','accepted','rejected','failed')),
  payload jsonb,
  eta_uuid text,
  submission_id text,
  error_message text,
  attempts int NOT NULL DEFAULT 0,
  next_retry_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_eta_documents_sale
  ON eta_documents(organization_id, sale_id, document_type) WHERE sale_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_eta_documents_org_status
  ON eta_documents(organization_id, status, created_at DESC);

-- Payment queue/interface (subscription checkout, sale payment links).
-- A 'pending' row means intent only; no provider is charged by this schema.
CREATE TABLE IF NOT EXISTS payment_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  provider text NOT NULL DEFAULT 'not_configured',
  purpose text NOT NULL DEFAULT 'subscription' CHECK (purpose IN ('subscription','sale','other')),
  plan_code text REFERENCES subscription_plans(code),
  amount numeric(12,2) NOT NULL CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'EGP',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','paid','failed','cancelled','refunded')),
  provider_reference text,
  checkout_url text,
  metadata jsonb,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_transactions_idempotency
  ON payment_transactions(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_transactions_org_status
  ON payment_transactions(organization_id, status, created_at DESC);

-- Hardware job queue for a future local bridge/agent (printers, drawer).
-- 'queued' means recorded, NOT printed: only a device-side agent that claims
-- and completes the job proves anything happened on real hardware.
CREATE TABLE IF NOT EXISTS hardware_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  device_type text NOT NULL
    CHECK (device_type IN ('printer_58','printer_80','label_printer','cash_drawer','barcode_scanner')),
  job_type text NOT NULL
    CHECK (job_type IN ('print_receipt','print_label','open_drawer','test')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','claimed','completed','failed','unsupported')),
  payload jsonb,
  error_message text,
  attempts int NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hardware_jobs_org_status
  ON hardware_jobs(organization_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS error_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  level text NOT NULL DEFAULT 'error' CHECK (level IN ('info','warn','error')),
  source text NOT NULL DEFAULT 'api',
  message text NOT NULL,
  context jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_error_logs_org_created
  ON error_logs(organization_id, created_at DESC);

-- Backup metadata only. A row records that a backup was requested/reported;
-- it is NOT proof a restorable backup exists until status='restore_tested'
-- is reported by the backup worker after an actual restore test.
CREATE TABLE IF NOT EXISTS backup_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  backup_type text NOT NULL DEFAULT 'manual' CHECK (backup_type IN ('manual','scheduled')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','failed','verified','restore_tested')),
  storage_provider text NOT NULL DEFAULT 'not_configured',
  storage_key text,
  size_bytes bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  checksum text,
  error_message text,
  started_at timestamptz,
  completed_at timestamptz,
  verified_at timestamptz,
  restore_tested_at timestamptz,
  retention_until timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_backup_records_org_created
  ON backup_records(organization_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- organization_id on core entities (optional tables guarded by existence).
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'branches','users','categories','brands','products','product_variants',
    'customers','suppliers','register_sessions','sales','purchases',
    'sale_returns','customer_payments','supplier_payments','stock_movements',
    'cash_ledger','expenses','audit_logs','settings',
    'budgets','owner_transactions','recurring_expenses','purchase_returns',
    'customer_ledger','supplier_ledger','customer_requests'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS organization_id uuid', t);
    END IF;
  END LOOP;
END $$;

-- Backfill: one default organization owns all pre-tenant data.
DO $$
DECLARE
  default_org uuid;
  store_name text;
  has_data boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM branches)
      OR EXISTS (SELECT 1 FROM users)
      OR EXISTS (SELECT 1 FROM products)
      OR EXISTS (SELECT 1 FROM customers)
      OR EXISTS (SELECT 1 FROM settings)
      OR EXISTS (SELECT 1 FROM categories)
    INTO has_data;
  IF NOT has_data THEN
    RETURN; -- fresh install: first tenant comes from setup/signup
  END IF;

  SELECT id INTO default_org FROM organizations ORDER BY created_at LIMIT 1;
  IF default_org IS NULL THEN
    SELECT value INTO store_name FROM settings WHERE key = 'storeName' LIMIT 1;
    INSERT INTO organizations(name, slug)
    VALUES (COALESCE(NULLIF(store_name, ''), 'متجر KAYAN'), 'default')
    RETURNING id INTO default_org;
  END IF;

  INSERT INTO subscriptions(organization_id, plan_code, status, current_period_start)
  VALUES (default_org, 'legacy', 'active', now())
  ON CONFLICT (organization_id) DO NOTHING;
  INSERT INTO organization_onboarding(organization_id, store_profile_done)
  VALUES (default_org, true)
  ON CONFLICT (organization_id) DO NOTHING;

  UPDATE branches        SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE users           SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE categories      SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE brands          SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE products        SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE customers       SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE suppliers       SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE settings        SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE product_variants v SET organization_id = p.organization_id
    FROM products p WHERE p.id = v.product_id AND v.organization_id IS NULL;
  UPDATE product_variants SET organization_id = default_org WHERE organization_id IS NULL;

  -- Branch-linked history inherits the branch's organization.
  UPDATE register_sessions r SET organization_id = b.organization_id
    FROM branches b WHERE b.id = r.branch_id AND r.organization_id IS NULL;
  UPDATE sales s SET organization_id = b.organization_id
    FROM branches b WHERE b.id = s.branch_id AND s.organization_id IS NULL;
  UPDATE purchases pu SET organization_id = b.organization_id
    FROM branches b WHERE b.id = pu.branch_id AND pu.organization_id IS NULL;
  UPDATE sale_returns sr SET organization_id = b.organization_id
    FROM branches b WHERE b.id = sr.branch_id AND sr.organization_id IS NULL;
  UPDATE stock_movements sm SET organization_id = b.organization_id
    FROM branches b WHERE b.id = sm.branch_id AND sm.organization_id IS NULL;
  UPDATE customer_payments cp SET organization_id = b.organization_id
    FROM branches b WHERE b.id = cp.branch_id AND cp.organization_id IS NULL;
  UPDATE supplier_payments sp SET organization_id = b.organization_id
    FROM branches b WHERE b.id = sp.branch_id AND sp.organization_id IS NULL;
  UPDATE cash_ledger cl SET organization_id = b.organization_id
    FROM branches b WHERE b.id = cl.branch_id AND cl.organization_id IS NULL;
  UPDATE expenses e SET organization_id = b.organization_id
    FROM branches b WHERE b.id = e.branch_id AND e.organization_id IS NULL;
  UPDATE audit_logs a SET organization_id = b.organization_id
    FROM branches b WHERE b.id = a.branch_id AND a.organization_id IS NULL;

  -- Anything still unassigned (NULL branch rows) belongs to the default org.
  UPDATE customer_payments SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE supplier_payments SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE cash_ledger       SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE expenses          SET organization_id = default_org WHERE organization_id IS NULL;
  UPDATE audit_logs        SET organization_id = default_org WHERE organization_id IS NULL;

  IF to_regclass('public.budgets') IS NOT NULL THEN
    UPDATE budgets x SET organization_id = b.organization_id
      FROM branches b WHERE b.id = x.branch_id AND x.organization_id IS NULL;
    UPDATE budgets SET organization_id = default_org WHERE organization_id IS NULL;
  END IF;
  IF to_regclass('public.owner_transactions') IS NOT NULL THEN
    UPDATE owner_transactions x SET organization_id = b.organization_id
      FROM branches b WHERE b.id = x.branch_id AND x.organization_id IS NULL;
    UPDATE owner_transactions SET organization_id = default_org WHERE organization_id IS NULL;
  END IF;
  IF to_regclass('public.recurring_expenses') IS NOT NULL THEN
    UPDATE recurring_expenses x SET organization_id = b.organization_id
      FROM branches b WHERE b.id = x.branch_id AND x.organization_id IS NULL;
    UPDATE recurring_expenses SET organization_id = default_org WHERE organization_id IS NULL;
  END IF;
  IF to_regclass('public.purchase_returns') IS NOT NULL THEN
    UPDATE purchase_returns x SET organization_id = b.organization_id
      FROM branches b WHERE b.id = x.branch_id AND x.organization_id IS NULL;
    UPDATE purchase_returns SET organization_id = default_org WHERE organization_id IS NULL;
  END IF;
  IF to_regclass('public.customer_ledger') IS NOT NULL THEN
    UPDATE customer_ledger x SET organization_id = c.organization_id
      FROM customers c WHERE c.id = x.customer_id AND x.organization_id IS NULL;
  END IF;
  IF to_regclass('public.supplier_ledger') IS NOT NULL THEN
    UPDATE supplier_ledger x SET organization_id = s.organization_id
      FROM suppliers s WHERE s.id = x.supplier_id AND x.organization_id IS NULL;
  END IF;
  IF to_regclass('public.customer_requests') IS NOT NULL THEN
    UPDATE customer_requests x SET organization_id = b.organization_id
      FROM branches b WHERE b.id = x.branch_id AND x.organization_id IS NULL;
  END IF;

  -- Existing users keep access to their home branch.
  INSERT INTO user_branches(organization_id, user_id, branch_id)
  SELECT organization_id, id, branch_id FROM users WHERE branch_id IS NOT NULL
  ON CONFLICT (user_id, branch_id) DO NOTHING;
END $$;

-- Foreign keys + NOT NULL on the isolation columns that must always be set.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'branches','users','categories','brands','products','product_variants',
    'customers','suppliers','register_sessions','sales','purchases',
    'sale_returns','customer_payments','supplier_payments','stock_movements',
    'cash_ledger','expenses','audit_logs','settings',
    'budgets','owner_transactions','recurring_expenses','purchase_returns',
    'customer_ledger','supplier_ledger','customer_requests'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_organization_id_fkey') THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (organization_id) '
        'REFERENCES organizations(id) ON DELETE RESTRICT', t, t || '_organization_id_fkey');
    END IF;
  END LOOP;
END $$;

ALTER TABLE branches         ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE users            ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE categories       ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE brands           ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE products         ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE product_variants ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE customers        ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE suppliers        ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE register_sessions ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE sales            ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE purchases        ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE sale_returns     ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE stock_movements  ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE settings         ALTER COLUMN organization_id SET NOT NULL;

-- Uniqueness becomes per-organization (two shops may both have a MAIN branch,
-- a 'بيجامات' category, SKU PJ-001, or a customer with the same phone).
ALTER TABLE branches         DROP CONSTRAINT IF EXISTS branches_code_key;
ALTER TABLE users            DROP CONSTRAINT IF EXISTS users_username_key;
ALTER TABLE categories       DROP CONSTRAINT IF EXISTS categories_name_key;
ALTER TABLE brands           DROP CONSTRAINT IF EXISTS brands_name_key;
ALTER TABLE product_variants DROP CONSTRAINT IF EXISTS product_variants_sku_key;
ALTER TABLE product_variants DROP CONSTRAINT IF EXISTS product_variants_barcode_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_branches_org_code        ON branches(organization_id, code);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_org_username       ON users(organization_id, username);
CREATE UNIQUE INDEX IF NOT EXISTS uq_categories_org_name      ON categories(organization_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_brands_org_name          ON brands(organization_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_variants_org_sku         ON product_variants(organization_id, sku);
CREATE UNIQUE INDEX IF NOT EXISTS uq_variants_org_barcode     ON product_variants(organization_id, barcode)
  WHERE barcode IS NOT NULL;
DROP INDEX IF EXISTS uq_customers_phone_normalized;
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_org_phone
  ON customers(organization_id, phone_normalized) WHERE phone_normalized IS NOT NULL;

-- Settings are per organization now.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'settings_pkey'
             AND conrelid = 'settings'::regclass
             AND (SELECT COUNT(*) FROM pg_attribute a
                  WHERE a.attrelid = 'settings'::regclass AND a.attnum = ANY (pg_constraint.conkey)) = 1) THEN
    ALTER TABLE settings DROP CONSTRAINT settings_pkey;
    ALTER TABLE settings ADD CONSTRAINT settings_pkey PRIMARY KEY (organization_id, key);
  END IF;
END $$;

-- Idempotency keys are scoped to the organization, not global.
DROP INDEX IF EXISTS uq_customer_payments_idempotency;
DROP INDEX IF EXISTS uq_supplier_payments_idempotency;
DROP INDEX IF EXISTS uq_cash_ledger_idempotency;
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_payments_org_idempotency
  ON customer_payments(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_payments_org_idempotency
  ON supplier_payments(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_ledger_org_idempotency
  ON cash_ledger(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Offline sale sync receipts: a row exists ONLY for an applied sale, so a
-- sale that came back conflict/rejected can be fixed and resent under the
-- same idempotency key, while an applied sale dedupes forever per device.
CREATE TABLE IF NOT EXISTS offline_sale_sync (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  device_id text NOT NULL,
  idempotency_key text NOT NULL,
  payload_hash text,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  sale_id uuid NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  applied_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, device_id, idempotency_key)
);

-- Explicit manager-approved offline override (allowNegativeStock) may drive
-- a branch quantity below zero until the next purchase/adjustment; the
-- online sale path still guards quantity >= requested in its UPDATE.
ALTER TABLE branch_inventory DROP CONSTRAINT IF EXISTS branch_inventory_quantity_check;

CREATE INDEX IF NOT EXISTS idx_branches_org        ON branches(organization_id);
CREATE INDEX IF NOT EXISTS idx_users_org           ON users(organization_id);
CREATE INDEX IF NOT EXISTS idx_products_org        ON products(organization_id);
CREATE INDEX IF NOT EXISTS idx_variants_org        ON product_variants(organization_id);
CREATE INDEX IF NOT EXISTS idx_customers_org       ON customers(organization_id);
CREATE INDEX IF NOT EXISTS idx_suppliers_org       ON suppliers(organization_id);
CREATE INDEX IF NOT EXISTS idx_sales_org_created   ON sales(organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_purchases_org       ON purchases(organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_org_created   ON audit_logs(organization_id, created_at DESC);
