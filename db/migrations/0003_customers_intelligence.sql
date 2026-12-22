-- Customer retention + practical shop intelligence.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS phone_normalized text;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS marketing_consent boolean NOT NULL DEFAULT false;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_at timestamptz;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_source text;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS source text;

UPDATE customers SET phone_normalized = NULLIF(
  CASE
    WHEN regexp_replace(COALESCE(phone,''),'[^0-9]','','g') LIKE '0020%' THEN '0' || substring(regexp_replace(phone,'[^0-9]','','g') FROM 5)
    WHEN regexp_replace(COALESCE(phone,''),'[^0-9]','','g') LIKE '20%' AND length(regexp_replace(phone,'[^0-9]','','g')) = 12 THEN '0' || substring(regexp_replace(phone,'[^0-9]','','g') FROM 3)
    ELSE regexp_replace(COALESCE(phone,''),'[^0-9]','','g')
  END,'')
WHERE phone IS NOT NULL;

-- Merge exact phone duplicates into the earliest customer before enforcing uniqueness.
DO $$
DECLARE dup record;
BEGIN
  FOR dup IN
    SELECT phone_normalized, (array_agg(id ORDER BY created_at,id))[1] AS keep_id,
           array_agg(id ORDER BY created_at,id) AS ids
    FROM customers WHERE phone_normalized IS NOT NULL
    GROUP BY phone_normalized HAVING COUNT(*) > 1
  LOOP
    UPDATE sales SET customer_id=dup.keep_id WHERE customer_id=ANY(dup.ids) AND customer_id<>dup.keep_id;
    UPDATE sale_returns SET customer_id=dup.keep_id WHERE customer_id=ANY(dup.ids) AND customer_id<>dup.keep_id;
    UPDATE customer_payments SET customer_id=dup.keep_id WHERE customer_id=ANY(dup.ids) AND customer_id<>dup.keep_id;
    BEGIN
      UPDATE customer_ledger SET customer_id=dup.keep_id WHERE customer_id=ANY(dup.ids) AND customer_id<>dup.keep_id;
    EXCEPTION WHEN undefined_table THEN NULL;
    END;
    UPDATE customers SET
      balance=(SELECT COALESCE(SUM(balance),0) FROM customers WHERE id=ANY(dup.ids)),
      loyalty_points=(SELECT COALESCE(SUM(loyalty_points),0) FROM customers WHERE id=ANY(dup.ids)),
      marketing_consent=(SELECT COALESCE(bool_or(marketing_consent),false) FROM customers WHERE id=ANY(dup.ids)),
      consent_at=(SELECT MAX(consent_at) FROM customers WHERE id=ANY(dup.ids)),
      updated_at=now()
    WHERE id=dup.keep_id;
    DELETE FROM customers WHERE id=ANY(dup.ids) AND id<>dup.keep_id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_phone_normalized
  ON customers(phone_normalized) WHERE phone_normalized IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customers_consent ON customers(marketing_consent);
CREATE INDEX IF NOT EXISTS idx_sales_customer_created ON sales(customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS customer_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  customer_id uuid REFERENCES customers(id) ON DELETE SET NULL,
  query text NOT NULL,
  size text,
  color text,
  bought_alternative boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fulfilled','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_customer_requests_branch_created
  ON customer_requests(branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_requests_query
  ON customer_requests(branch_id, lower(query), status);

-- Reorder proposals are saved as purchase drafts; they never affect stock/balance.
ALTER TABLE purchases DROP CONSTRAINT IF EXISTS purchases_status_check;
ALTER TABLE purchases ADD CONSTRAINT purchases_status_check
  CHECK (status IN ('completed','voided','draft'));
