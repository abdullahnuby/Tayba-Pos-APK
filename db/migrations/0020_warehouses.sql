-- 0020: full warehouse system (Abdullah, 2026-12-24).
-- A branch (shop / POS / shift / drawer) contains one or more warehouses.
-- Each warehouse is independent: its own stock, capital, accounts,
-- stocktake, movements and daily sales. A branch invoice may mix lines
-- from several warehouses; every line records its source warehouse and
-- stock is deducted from that warehouse only.
-- branch_inventory stays as the branch aggregate (sum of its warehouses)
-- so every existing branch-level read keeps working unchanged.
-- Migration: each branch's current stock enters ONE warehouse named after
-- the branch, with no change to any quantity, value or historical invoice.
-- Idempotent: safe to re-run (the server also ensures this lazily).

CREATE TABLE IF NOT EXISTS warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  name text NOT NULL,
  code text,
  is_sellable boolean NOT NULL DEFAULT true,
  include_in_store boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 100,
  allow_negative boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouses_branch_name
  ON warehouses(branch_id, lower(name)) WHERE active;
CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouses_branch_code
  ON warehouses(branch_id, upper(code)) WHERE active AND code IS NOT NULL AND code <> '';
CREATE INDEX IF NOT EXISTS idx_warehouses_org_branch
  ON warehouses(organization_id, branch_id, priority, created_at);

CREATE TABLE IF NOT EXISTS warehouse_inventory (
  warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity integer NOT NULL DEFAULT 0,
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  min_quantity integer CHECK (min_quantity IS NULL OR min_quantity >= 0),
  first_stocked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (warehouse_id, variant_id)
);
CREATE INDEX IF NOT EXISTS idx_warehouse_inventory_variant
  ON warehouse_inventory(variant_id);

CREATE TABLE IF NOT EXISTS user_warehouses (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, warehouse_id)
);

CREATE TABLE IF NOT EXISTS warehouse_stocktake_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','completed','cancelled')),
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_wh_stocktake_warehouse
  ON warehouse_stocktake_sessions(warehouse_id, created_at DESC);

CREATE TABLE IF NOT EXISTS warehouse_stocktake_items (
  session_id uuid NOT NULL REFERENCES warehouse_stocktake_sessions(id) ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  expected_quantity integer NOT NULL DEFAULT 0,
  counted_quantity integer CHECK (counted_quantity IS NULL OR counted_quantity >= 0),
  reason text,
  PRIMARY KEY (session_id, variant_id)
);

-- Every document line learns its warehouse.
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE sale_return_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE purchase_return_items ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS unit_cost numeric(14,4);
ALTER TABLE online_order_allocations ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouses(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_sale_items_warehouse ON sale_items(warehouse_id);
CREATE INDEX IF NOT EXISTS idx_purchase_items_warehouse ON purchase_items(warehouse_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_warehouse ON stock_movements(warehouse_id, created_at DESC);

-- Transfers: warehouse-to-warehouse (same branch allowed), with a
-- draft/approved/shipped/completed/cancelled cycle and received quantities.
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS from_warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS to_warehouse_id uuid REFERENCES warehouses(id) ON DELETE RESTRICT;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS shipped_at timestamptz;
ALTER TABLE stock_transfers ADD COLUMN IF NOT EXISTS received_at timestamptz;
ALTER TABLE stock_transfer_items ADD COLUMN IF NOT EXISTS unit_cost numeric(14,4);
ALTER TABLE stock_transfer_items ADD COLUMN IF NOT EXISTS received_quantity integer CHECK (received_quantity IS NULL OR received_quantity >= 0);
ALTER TABLE stock_transfers DROP CONSTRAINT IF EXISTS stock_transfers_check;
ALTER TABLE stock_transfers DROP CONSTRAINT IF EXISTS stock_transfers_status_check;
ALTER TABLE stock_transfers ADD CONSTRAINT stock_transfers_status_check
  CHECK (status IN ('draft','approved','shipped','completed','cancelled'));

-- Internal cost keeps 4 decimals (dozen-piece precision); display stays 2.
ALTER TABLE product_variants ALTER COLUMN cost_price TYPE numeric(14,4);
ALTER TABLE sale_items ALTER COLUMN unit_cost TYPE numeric(14,4);
ALTER TABLE purchase_items ALTER COLUMN unit_cost TYPE numeric(14,4);
ALTER TABLE online_order_items ALTER COLUMN unit_cost TYPE numeric(14,4);

-- ---- migration: one warehouse per existing branch, stock untouched ----
INSERT INTO warehouses(organization_id, branch_id, name, priority, is_sellable, include_in_store)
SELECT b.organization_id, b.id, b.name, 10, true, true
FROM branches b
WHERE b.organization_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM warehouses w WHERE w.branch_id = b.id);

INSERT INTO warehouse_inventory(warehouse_id, variant_id, quantity, first_stocked_at)
SELECT w.id, bi.variant_id, bi.quantity, bi.first_stocked_at
FROM branch_inventory bi
JOIN LATERAL (
  SELECT id FROM warehouses WHERE branch_id = bi.branch_id
  ORDER BY priority, created_at, id LIMIT 1
) w ON true
ON CONFLICT (warehouse_id, variant_id) DO NOTHING;

-- Historical lines point at their branch's (single, migrated) warehouse.
UPDATE sale_items si SET warehouse_id = (
  SELECT w.id FROM warehouses w JOIN sales s ON s.branch_id = w.branch_id
  WHERE s.id = si.sale_id ORDER BY w.priority, w.created_at, w.id LIMIT 1)
WHERE si.warehouse_id IS NULL;

UPDATE purchase_items pi SET warehouse_id = (
  SELECT w.id FROM warehouses w JOIN purchases pu ON pu.branch_id = w.branch_id
  WHERE pu.id = pi.purchase_id ORDER BY w.priority, w.created_at, w.id LIMIT 1)
WHERE pi.warehouse_id IS NULL;

UPDATE sale_return_items sri SET warehouse_id = (
  SELECT w.id FROM warehouses w JOIN sale_returns sr ON sr.branch_id = w.branch_id
  WHERE sr.id = sri.sale_return_id ORDER BY w.priority, w.created_at, w.id LIMIT 1)
WHERE sri.warehouse_id IS NULL;

UPDATE purchase_return_items pri SET warehouse_id = (
  SELECT w.id FROM warehouses w
  JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
  JOIN purchases pu ON pu.id = pr.purchase_id
  WHERE w.branch_id = COALESCE(pr.branch_id, pu.branch_id)
  ORDER BY w.priority, w.created_at, w.id LIMIT 1)
WHERE pri.warehouse_id IS NULL;

UPDATE stock_movements sm SET warehouse_id = (
  SELECT id FROM warehouses WHERE branch_id = sm.branch_id
  ORDER BY priority, created_at, id LIMIT 1)
WHERE sm.warehouse_id IS NULL;

UPDATE online_order_allocations oa SET warehouse_id = (
  SELECT id FROM warehouses WHERE branch_id = oa.branch_id
  ORDER BY priority, created_at, id LIMIT 1)
WHERE oa.warehouse_id IS NULL;

UPDATE stock_transfers st SET
  from_warehouse_id = COALESCE(st.from_warehouse_id,
    (SELECT id FROM warehouses WHERE branch_id = st.from_branch_id ORDER BY priority, created_at, id LIMIT 1)),
  to_warehouse_id = COALESCE(st.to_warehouse_id,
    (SELECT id FROM warehouses WHERE branch_id = st.to_branch_id ORDER BY priority, created_at, id LIMIT 1))
WHERE st.from_warehouse_id IS NULL OR st.to_warehouse_id IS NULL;
