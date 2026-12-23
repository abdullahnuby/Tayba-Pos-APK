-- 0011: accounts package fixes (2026-12-23 full-test report, items 11-16
-- plus supplier/tax/export mediums).
--   * supplier payments are allocated to purchase invoices (FIFO), so an
--     invoice knows how much of it is actually settled and voiding it can
--     reverse exactly the payments that settled it;
--   * purchase invoices carry the supplier's own invoice number and a due
--     date, and remember partial purchase returns;
--   * delivered online orders become real sales (without deducting stock a
--     second time — it was already reserved at order time);
--   * expenses / recurring expenses / owner transactions know how they were
--     paid, so cash ones move the treasury (cash_ledger);
--   * tax columns get real defaults instead of NULL/forced zero.
-- Idempotent: safe to re-run. NOT applied automatically anywhere; run
-- `npm run db:migrate` against the target database when deploying.

-- ---- purchases: supplier invoice no, due date, returns, tax defaults ----
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS due_date date;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS supplier_invoice_no text;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS returned_amount numeric(12,2) NOT NULL DEFAULT 0;
UPDATE purchases SET tax_rate = 0 WHERE tax_rate IS NULL;
UPDATE purchases SET tax_amount = 0 WHERE tax_amount IS NULL;
ALTER TABLE purchases ALTER COLUMN tax_rate SET DEFAULT 0;
ALTER TABLE purchases ALTER COLUMN tax_amount SET DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_purchases_supplier_due
  ON purchases(supplier_id, due_date) WHERE status = 'completed';

-- Effective (after-discount) unit cost lives in unit_cost from now on;
-- keep the gross entered cost alongside for invoice display/audit.
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS gross_unit_cost numeric(12,2);
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS discount_amount numeric(12,2) NOT NULL DEFAULT 0;
UPDATE purchase_items SET gross_unit_cost = unit_cost WHERE gross_unit_cost IS NULL;

-- ---- supplier payments: allocation + reversal instead of deletion ----
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'completed';
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS reversed_at timestamptz;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS reversal_reason text;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS register_session_id uuid
  REFERENCES register_sessions(id) ON DELETE SET NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'supplier_payments_status_check') THEN
    ALTER TABLE supplier_payments ADD CONSTRAINT supplier_payments_status_check
      CHECK (status IN ('completed','reversed'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS supplier_payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  supplier_payment_id uuid NOT NULL REFERENCES supplier_payments(id) ON DELETE CASCADE,
  purchase_id uuid NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (supplier_payment_id, purchase_id)
);
CREATE INDEX IF NOT EXISTS idx_supplier_alloc_purchase
  ON supplier_payment_allocations(purchase_id);
CREATE INDEX IF NOT EXISTS idx_supplier_alloc_payment
  ON supplier_payment_allocations(supplier_payment_id);

-- Backfill allocations for historical payments: linked payments first
-- (capped at what the invoice still owed), then unlinked payments FIFO
-- against the supplier's oldest open invoices. purchases.paid is then
-- raised to the allocated total so "remaining" is truthful everywhere.
DO $$
DECLARE
  pay record;
  inv record;
  remaining numeric;
  room numeric;
  take numeric;
BEGIN
  FOR pay IN
    SELECT sp.* FROM supplier_payments sp
    WHERE sp.status = 'completed' AND sp.purchase_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM supplier_payment_allocations a
                      WHERE a.supplier_payment_id = sp.id)
    ORDER BY sp.created_at
  LOOP
    SELECT GREATEST(pu.total - COALESCE(pu.returned_amount,0)
      - GREATEST(COALESCE((SELECT SUM(a.amount) FROM supplier_payment_allocations a
                            WHERE a.purchase_id = pu.id),0),
                 LEAST(COALESCE(pu.paid,0), pu.total)), 0)
      INTO room
    FROM purchases pu WHERE pu.id = pay.purchase_id AND pu.status = 'completed';
    IF room IS NOT NULL AND room > 0 THEN
      INSERT INTO supplier_payment_allocations(organization_id, supplier_payment_id, purchase_id, amount)
      VALUES (pay.organization_id, pay.id, pay.purchase_id, LEAST(pay.amount, room))
      ON CONFLICT (supplier_payment_id, purchase_id) DO NOTHING;
    END IF;
  END LOOP;

  FOR pay IN
    SELECT sp.* FROM supplier_payments sp
    WHERE sp.status = 'completed' AND sp.purchase_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM supplier_payment_allocations a
                      WHERE a.supplier_payment_id = sp.id)
    ORDER BY sp.created_at
  LOOP
    remaining := pay.amount;
    FOR inv IN
      SELECT pu.id,
             GREATEST(pu.total - COALESCE(pu.returned_amount,0)
               - GREATEST(COALESCE((SELECT SUM(a.amount) FROM supplier_payment_allocations a
                                     WHERE a.purchase_id = pu.id),0),
                          LEAST(COALESCE(pu.paid,0), pu.total)), 0) AS room
      FROM purchases pu
      WHERE pu.supplier_id = pay.supplier_id AND pu.status = 'completed'
      ORDER BY pu.due_date NULLS LAST, pu.created_at
    LOOP
      EXIT WHEN remaining <= 0;
      IF inv.room > 0 THEN
        take := LEAST(remaining, inv.room);
        INSERT INTO supplier_payment_allocations(organization_id, supplier_payment_id, purchase_id, amount)
        VALUES (pay.organization_id, pay.id, inv.id, take)
        ON CONFLICT (supplier_payment_id, purchase_id) DO NOTHING;
        remaining := remaining - take;
      END IF;
    END LOOP;
  END LOOP;
END $$;

UPDATE purchases pu
SET paid = LEAST(pu.total - COALESCE(pu.returned_amount,0),
                 GREATEST(COALESCE(pu.paid,0),
                          COALESCE((SELECT SUM(a.amount)
                                    FROM supplier_payment_allocations a
                                    JOIN supplier_payments sp ON sp.id = a.supplier_payment_id
                                    WHERE a.purchase_id = pu.id AND sp.status = 'completed'),0)))
WHERE pu.status = 'completed';

-- ---- sales: online source, delivery fee, tax ------------------------------
ALTER TABLE sales ADD COLUMN IF NOT EXISTS online_order_id uuid
  REFERENCES online_orders(id) ON DELETE SET NULL;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'pos';
ALTER TABLE sales ADD COLUMN IF NOT EXISTS delivery_fee numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS tax_inclusive boolean NOT NULL DEFAULT false;
UPDATE sales SET tax_rate = 0 WHERE tax_rate IS NULL;
UPDATE sales SET tax_amount = 0 WHERE tax_amount IS NULL;
ALTER TABLE sales ALTER COLUMN tax_rate SET DEFAULT 0;
ALTER TABLE sales ALTER COLUMN tax_amount SET DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_online_order
  ON sales(online_order_id) WHERE online_order_id IS NOT NULL;

ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS sale_id uuid
  REFERENCES sales(id) ON DELETE SET NULL;

-- Backfill: already-delivered online orders become sales so historical
-- reports include them. Stock is NOT touched (reserved at order time) and
-- no cash-ledger entry is invented for the past.
INSERT INTO sales(organization_id, branch_id, invoice_no, user_id, customer_id,
                  register_session_id, subtotal, discount, tax_rate, tax_amount,
                  total, paid, change_amount, payment_method, status, notes,
                  legacy_date, source, delivery_fee, online_order_id, created_at)
SELECT o.organization_id,
       COALESCE(o.branch_id,
                (SELECT b.id FROM branches b
                 WHERE b.organization_id = o.organization_id
                 ORDER BY b.created_at LIMIT 1)),
       'ONL-' || o.order_no, NULL, o.customer_id, NULL,
       o.subtotal, 0, 0, 0, o.total, o.total, 0, 'cash', 'completed',
       'طلب متجر إلكتروني ' || o.order_no,
       to_char(COALESCE(o.delivered_at, o.updated_at) AT TIME ZONE 'Africa/Cairo', 'YYYY-MM-DD'),
       'online', o.delivery_fee, o.id,
       COALESCE(o.delivered_at, o.updated_at)
FROM online_orders o
WHERE o.status = 'delivered'
  AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.online_order_id = o.id)
  AND COALESCE(o.branch_id,
               (SELECT b.id FROM branches b
                WHERE b.organization_id = o.organization_id
                ORDER BY b.created_at LIMIT 1)) IS NOT NULL;

INSERT INTO sale_items(sale_id, variant_id, quantity, unit_price, unit_cost, total)
SELECT s.id, i.variant_id, i.quantity, i.unit_price, i.unit_cost, i.total
FROM online_order_items i
JOIN sales s ON s.online_order_id = i.order_id
WHERE NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id);

UPDATE online_orders o SET sale_id = s.id
FROM sales s
WHERE s.online_order_id = o.id AND o.sale_id IS NULL;

-- Cash allocation for those backfilled online sales (sale_payments exists
-- since 0010) so payment-method reports include them. No cash-ledger entry
-- is invented for the past.
INSERT INTO sale_payments(organization_id, branch_id, sale_id, method, amount)
SELECT s.organization_id, s.branch_id, s.id, 'cash', s.total
FROM sales s
WHERE s.online_order_id IS NOT NULL AND s.total > 0
  AND NOT EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = s.id)
ON CONFLICT (sale_id, method) DO NOTHING;

-- ---- treasury: how money moved -------------------------------------------
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cash';
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cash';
ALTER TABLE owner_transactions ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cash';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_payment_method_check') THEN
    ALTER TABLE expenses ADD CONSTRAINT expenses_payment_method_check
      CHECK (payment_method IN ('cash','card','transfer'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'owner_tx_payment_method_check') THEN
    ALTER TABLE owner_transactions ADD CONSTRAINT owner_tx_payment_method_check
      CHECK (payment_method IN ('cash','card','transfer'));
  END IF;
END $$;

-- cash_ledger is the treasury ledger: rows tied to a register session are
-- drawer movements, rows without one are treasury (safe) movements.
ALTER TABLE cash_ledger ADD COLUMN IF NOT EXISTS account text NOT NULL DEFAULT 'treasury';
UPDATE cash_ledger SET account = 'drawer' WHERE register_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cash_ledger_branch_created
  ON cash_ledger(branch_id, created_at DESC);

-- ---- purchase returns (partial) -------------------------------------------
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS tax_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS refund_method text NOT NULL DEFAULT 'credit';
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS refund_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS user_id uuid
  REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS register_session_id uuid
  REFERENCES register_sessions(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_returns_org_idempotency
  ON purchase_returns(organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
