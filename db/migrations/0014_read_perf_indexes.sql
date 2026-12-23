-- Read-path performance (2026-12-23 load report): customers page collapsed
-- under concurrency (6+ correlated subqueries per customer, no index on
-- online_orders(customer_id)), product/shop search was ILIKE seq-scan, and
-- deep OFFSET pages walked the whole ordered set. The API now uses grouped
-- aggregate JOINs + keyset cursors; these indexes back both.
--
-- pg_trgm is created when the platform allows it (Neon does). On engines
-- without the contrib module (local PGlite test harness) the extension and
-- its GIN indexes are skipped with a notice instead of failing the whole
-- migration; ILIKE stays correct, just unindexed there.

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm unavailable, trigram indexes skipped: %', SQLERRM;
END $$;

-- Customers list aggregates (sales + legacy delivered online orders + payments)
CREATE INDEX IF NOT EXISTS idx_online_orders_customer
  ON online_orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_online_orders_customer_delivered
  ON online_orders(customer_id) INCLUDE (total, delivered_at, created_at)
  WHERE status = 'delivered' AND sale_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_sales_customer_completed
  ON sales(customer_id) INCLUDE (total, created_at)
  WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idx_customer_payments_customer
  ON customer_payments(customer_id) INCLUDE (amount);
CREATE INDEX IF NOT EXISTS idx_customer_payments_org_customer
  ON customer_payments(organization_id, customer_id) INCLUDE (amount);

-- Keyset pagination order (name, id) scoped per shop
CREATE INDEX IF NOT EXISTS idx_customers_org_name_id
  ON customers(organization_id, name, id);
CREATE INDEX IF NOT EXISTS idx_suppliers_org_name_id
  ON suppliers(organization_id, name, id);
CREATE INDEX IF NOT EXISTS idx_products_org_name_id
  ON products(organization_id, name, id);
CREATE INDEX IF NOT EXISTS idx_products_org_online_name
  ON products(organization_id, name, id) WHERE online_visible;

-- Public shop stock rollup joins inventory by variant across branches
-- (branch_inventory PK is (branch_id, variant_id), so variant-first needs
-- its own index).
CREATE INDEX IF NOT EXISTS idx_branch_inventory_variant
  ON branch_inventory(variant_id) INCLUDE (branch_id, quantity);

-- Suppliers list aggregates
CREATE INDEX IF NOT EXISTS idx_purchases_supplier_completed
  ON purchases(supplier_id) INCLUDE (total, returned_amount, paid, due_date)
  WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idx_purchases_org_supplier_completed
  ON purchases(organization_id, supplier_id)
  INCLUDE (total, returned_amount, paid, due_date) WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idx_supplier_payments_supplier
  ON supplier_payments(supplier_id) INCLUDE (amount)
  WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idx_supplier_payments_org_supplier
  ON supplier_payments(organization_id, supplier_id) INCLUDE (amount)
  WHERE status = 'completed';

-- Reservation expiry sweep (cron): only live reservations, oldest first.
CREATE INDEX IF NOT EXISTS idx_online_orders_reservation_live
  ON online_orders(reservation_expires_at)
  WHERE status = 'new' AND stock_reserved AND reservation_expires_at IS NOT NULL;

-- Trigram search indexes (only when pg_trgm actually loaded)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS idx_customers_name_trgm
      ON customers USING gin (name gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_customers_phone_trgm
      ON customers USING gin (phone gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_suppliers_name_trgm
      ON suppliers USING gin (name gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_products_name_trgm
      ON products USING gin (name gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_categories_name_trgm
      ON categories USING gin (name gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_variants_sku_trgm
      ON product_variants USING gin (sku gin_trgm_ops);
  END IF;
END $$;
