-- Split / partial sale payments and exact return refund portions.
-- sales.payment_method stays as the primary (largest) method for legacy
-- reports; sale_payments is the allocation truth. A return may refund
-- several methods at once (e.g. part card, part customer credit), recorded
-- in sale_return_refunds with refund_method='mixed' on the header.

CREATE TABLE IF NOT EXISTS sale_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches(id) ON DELETE RESTRICT,
  sale_id uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('cash','card','transfer')),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sale_id, method)
);
CREATE INDEX IF NOT EXISTS idx_sale_payments_sale ON sale_payments(sale_id);
CREATE INDEX IF NOT EXISTS idx_sale_payments_branch_method ON sale_payments(branch_id, method);

CREATE TABLE IF NOT EXISTS sale_return_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  branch_id uuid REFERENCES branches(id) ON DELETE RESTRICT,
  sale_return_id uuid NOT NULL REFERENCES sale_returns(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('cash','card','transfer','credit')),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sale_return_id, method)
);
CREATE INDEX IF NOT EXISTS idx_sale_return_refunds_return ON sale_return_refunds(sale_return_id);

-- Returns can now be mixed-method.
ALTER TABLE sale_returns DROP CONSTRAINT IF EXISTS sale_returns_refund_method_check;
ALTER TABLE sale_returns ADD CONSTRAINT sale_returns_refund_method_check
  CHECK (refund_method IN ('cash','card','transfer','credit','mixed'));

-- Pack pricing (dozen = 1000) needs sub-cent unit prices so line totals
-- stay exact instead of drifting to 999.96.
ALTER TABLE sale_items ALTER COLUMN unit_price TYPE numeric(14,4);
ALTER TABLE sale_return_items ALTER COLUMN unit_price TYPE numeric(14,4);

-- Backfill allocations for existing sales from the single stored method.
INSERT INTO sale_payments(organization_id, branch_id, sale_id, method, amount)
SELECT s.organization_id, s.branch_id, s.id, s.payment_method,
       LEAST(s.paid, s.total)
FROM sales s
WHERE s.payment_method IN ('cash','card','transfer')
  AND s.paid > 0 AND s.total > 0
  AND NOT EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = s.id)
ON CONFLICT (sale_id, method) DO NOTHING;

INSERT INTO sale_return_refunds(organization_id, branch_id, sale_return_id, method, amount)
SELECT sr.organization_id, sr.branch_id, sr.id, sr.refund_method, sr.total
FROM sale_returns sr
WHERE sr.refund_method IN ('cash','card','transfer','credit')
  AND sr.total > 0
  AND NOT EXISTS (SELECT 1 FROM sale_return_refunds rr WHERE rr.sale_return_id = sr.id)
ON CONFLICT (sale_return_id, method) DO NOTHING;
