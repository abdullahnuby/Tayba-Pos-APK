-- 0006: online storefront per organization (shop).
-- Every shop already has a unique organizations.slug; its public storefront
-- lives at /shop/<slug>. Products come from the live catalog + branch stock.
-- Placing an order RESERVES stock immediately (branch_inventory is deducted
-- in the same transaction) so the POS can never sell the same piece twice;
-- cancelling an order returns the exact branch allocations. No online
-- payment provider is implied: payment is cash on delivery / at pickup.
-- Idempotent: safe to re-run.

ALTER TABLE products ADD COLUMN IF NOT EXISTS online_visible boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS online_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  order_no text NOT NULL,
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','confirmed','preparing','ready','shipped','delivered','cancelled')),
  fulfillment text NOT NULL DEFAULT 'delivery' CHECK (fulfillment IN ('delivery','pickup')),
  payment_method text NOT NULL DEFAULT 'cod' CHECK (payment_method IN ('cod','pickup')),
  customer_name text NOT NULL,
  customer_phone text NOT NULL,
  customer_phone_normalized text,
  city text,
  address text,
  notes text,
  subtotal numeric(12,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  delivery_fee numeric(12,2) NOT NULL DEFAULT 0 CHECK (delivery_fee >= 0),
  total numeric(12,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  stock_reserved boolean NOT NULL DEFAULT true,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, order_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_online_orders_idempotency
  ON online_orders(organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_online_orders_org_status
  ON online_orders(organization_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_online_orders_org_created
  ON online_orders(organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS online_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES online_orders(id) ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  product_name text NOT NULL,
  size text,
  color text,
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,2) NOT NULL CHECK (unit_price >= 0),
  unit_cost numeric(12,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  total numeric(12,2) NOT NULL CHECK (total >= 0)
);
CREATE INDEX IF NOT EXISTS idx_online_order_items_order ON online_order_items(order_id);

-- Exact branch allocations behind a reservation, so cancellation returns
-- every piece to the branch it came from (orders may span branches).
CREATE TABLE IF NOT EXISTS online_order_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES online_orders(id) ON DELETE CASCADE,
  order_item_id uuid NOT NULL REFERENCES online_order_items(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity int NOT NULL CHECK (quantity > 0)
);
CREATE INDEX IF NOT EXISTS idx_online_allocations_order ON online_order_allocations(order_id);

CREATE TABLE IF NOT EXISTS online_order_sequences (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  date_key date NOT NULL,
  current_value int NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, date_key)
);

-- Stock ledger learns the online-order movements.
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_type_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check
  CHECK (type IN ('SALE','PURCHASE','SALE_RETURN','PURCHASE_RETURN','ADJUSTMENT',
                  'OPENING_STOCK','TRANSFER_IN','TRANSFER_OUT',
                  'ONLINE_ORDER','ONLINE_ORDER_CANCEL'));
