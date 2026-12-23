-- Functional fixes (2026-12-23 load/security report, package 4):
--  * customer payments allocate FIFO to open sales (like supplier
--    payments), so voiding a partially-settled sale refunds exactly what
--    was collected and never traps a negative customer balance;
--  * offline sale dedupe is per (organization, idempotency_key) — a
--    changed device id must not apply the same invoice twice;
--  * a brand-new product is NOT online-visible until reviewed/published.

-- ---- customer payment allocations ---------------------------------------
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'completed';
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS reversed_at timestamptz;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS reversal_reason text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customer_payments_status_check') THEN
    ALTER TABLE customer_payments ADD CONSTRAINT customer_payments_status_check
      CHECK (status IN ('completed','reversed'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS customer_payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  customer_payment_id uuid NOT NULL REFERENCES customer_payments(id) ON DELETE CASCADE,
  sale_id uuid NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_payment_id, sale_id)
);
CREATE INDEX IF NOT EXISTS idx_customer_alloc_sale
  ON customer_payment_allocations(sale_id);
CREATE INDEX IF NOT EXISTS idx_customer_alloc_payment
  ON customer_payment_allocations(customer_payment_id);

-- Backfill historical payments: sale-linked first (capped at what the
-- invoice still owed after its initial tender), then unlinked FIFO
-- against the customer's oldest open invoices. sales.paid stays the
-- initial tender only; allocations carry the later settlements.
DO $$
DECLARE
  pay record;
  inv record;
  remaining numeric;
  room numeric;
  take numeric;
BEGIN
  FOR pay IN
    SELECT cp.* FROM customer_payments cp
    WHERE cp.status = 'completed' AND cp.sale_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM customer_payment_allocations a
                      WHERE a.customer_payment_id = cp.id)
    ORDER BY cp.created_at
  LOOP
    SELECT GREATEST(s.total - COALESCE(s.paid,0)
      - COALESCE((SELECT SUM(a.amount) FROM customer_payment_allocations a
                  JOIN customer_payments p2 ON p2.id = a.customer_payment_id
                  WHERE a.sale_id = s.id AND p2.status = 'completed'),0), 0)
      INTO room
    FROM sales s
    WHERE s.id = pay.sale_id AND s.status = 'completed'
      AND s.customer_id = pay.customer_id;
    IF room IS NOT NULL AND room > 0 THEN
      INSERT INTO customer_payment_allocations(organization_id, customer_payment_id, sale_id, amount)
      VALUES (pay.organization_id, pay.id, pay.sale_id, LEAST(pay.amount, room))
      ON CONFLICT (customer_payment_id, sale_id) DO NOTHING;
    END IF;
  END LOOP;

  FOR pay IN
    SELECT cp.* FROM customer_payments cp
    WHERE cp.status = 'completed'
      AND NOT EXISTS (SELECT 1 FROM customer_payment_allocations a
                      WHERE a.customer_payment_id = cp.id)
    ORDER BY cp.created_at
  LOOP
    remaining := pay.amount;
    FOR inv IN
      SELECT s.id,
             GREATEST(s.total - COALESCE(s.paid,0)
               - COALESCE((SELECT SUM(a.amount) FROM customer_payment_allocations a
                           JOIN customer_payments p2 ON p2.id = a.customer_payment_id
                           WHERE a.sale_id = s.id AND p2.status = 'completed'),0), 0) AS room
      FROM sales s
      WHERE s.customer_id = pay.customer_id AND s.status = 'completed'
        AND s.organization_id = pay.organization_id
      ORDER BY s.created_at
    LOOP
      EXIT WHEN remaining <= 0;
      IF inv.room > 0 THEN
        take := LEAST(remaining, inv.room);
        INSERT INTO customer_payment_allocations(organization_id, customer_payment_id, sale_id, amount)
        VALUES (pay.organization_id, pay.id, inv.id, take)
        ON CONFLICT (customer_payment_id, sale_id) DO NOTHING;
        remaining := remaining - take;
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- ---- offline dedupe per shop + key, regardless of device ----------------
-- Historical duplicates (same key applied from two device ids) keep the
-- earliest receipt; the sales themselves are history and stay untouched.
DELETE FROM offline_sale_sync a
USING offline_sale_sync b
WHERE a.organization_id = b.organization_id
  AND a.idempotency_key = b.idempotency_key
  AND (a.created_at, a.device_id) > (b.created_at, b.device_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_offline_sale_sync_org_key
  ON offline_sale_sync(organization_id, idempotency_key);

-- ---- new products start offline until reviewed --------------------------
ALTER TABLE products ALTER COLUMN online_visible SET DEFAULT false;
