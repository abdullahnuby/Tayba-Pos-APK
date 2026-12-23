-- 0012: store + customers fixes (full-test report 2026-12-23, items 14/17/19/20
-- and the store/cart/morning-brief/stagnant mediums).
-- Idempotent: safe to re-run. Apply BEFORE deploying code that reads these
-- columns (npm run db:migrate); this file alone changes no behaviour.

-- Item 14: a delivered online order becomes a real sale (sales/profit/cash)
-- exactly once, linked here so it can never be recorded twice or restocked
-- by a manual invoice. sale_id NULL on a delivered order = legacy order
-- delivered before this fix; the admin panel offers one-click recording.
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS sale_id uuid
  REFERENCES sales(id) ON DELETE SET NULL;
-- Medium (store): customer-chosen pickup branch + reservation expiry +
-- rate-limit fingerprint + return bookkeeping.
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS pickup_branch_id uuid
  REFERENCES branches(id) ON DELETE SET NULL;
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS reservation_expires_at timestamptz;
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS order_ip_hash text;
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS cancel_reason text;
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS returned_at timestamptz;

-- 'returned' = delivered then brought back (restock + void the linked sale).
ALTER TABLE online_orders DROP CONSTRAINT IF EXISTS online_orders_status_check;
ALTER TABLE online_orders ADD CONSTRAINT online_orders_status_check
  CHECK (status IN ('new','confirmed','preparing','ready','shipped',
                    'delivered','cancelled','returned'));

-- Unconfirmed ('new') reservations expire after 48h; the server sweeps them
-- lazily (catalog/admin/order reads) and returns the stock. Backfill the
-- existing open orders from their creation time.
UPDATE online_orders
   SET reservation_expires_at = created_at + interval '48 hours'
 WHERE status = 'new' AND reservation_expires_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_online_orders_reservation_expiry
  ON online_orders(status, reservation_expires_at)
  WHERE status = 'new';
CREATE INDEX IF NOT EXISTS idx_online_orders_org_phone_created
  ON online_orders(organization_id, customer_phone_normalized, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_online_orders_org_ip_created
  ON online_orders(organization_id, order_ip_hash, created_at DESC)
  WHERE order_ip_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_online_orders_sale
  ON online_orders(sale_id) WHERE sale_id IS NOT NULL;

-- Stock ledger learns the online-order return movement.
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_type_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_type_check
  CHECK (type IN ('SALE','PURCHASE','SALE_RETURN','PURCHASE_RETURN','ADJUSTMENT',
                  'OPENING_STOCK','TRANSFER_IN','TRANSFER_OUT',
                  'ONLINE_ORDER','ONLINE_ORDER_CANCEL','ONLINE_ORDER_RETURN'));

-- Item 20: «عميل سأل» carries who to notify and when the loop was closed.
ALTER TABLE customer_requests ADD COLUMN IF NOT EXISTS customer_name text;
ALTER TABLE customer_requests ADD COLUMN IF NOT EXISTS customer_phone text;
ALTER TABLE customer_requests ADD COLUMN IF NOT EXISTS closed_at timestamptz;
ALTER TABLE customer_requests ADD COLUMN IF NOT EXISTS closed_by uuid
  REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_customer_requests_open_recent
  ON customer_requests(branch_id, status, created_at DESC);

-- Medium (واقف): when stock first arrived at this branch, so a brand-new
-- item is not labelled stagnant just because it has never sold yet.
ALTER TABLE branch_inventory ADD COLUMN IF NOT EXISTS first_stocked_at timestamptz;
UPDATE branch_inventory bi
   SET first_stocked_at = m.first_at
  FROM (SELECT branch_id, variant_id, MIN(created_at) AS first_at
          FROM stock_movements WHERE quantity > 0
         GROUP BY branch_id, variant_id) m
 WHERE m.branch_id = bi.branch_id AND m.variant_id = bi.variant_id
   AND bi.first_stocked_at IS NULL;
