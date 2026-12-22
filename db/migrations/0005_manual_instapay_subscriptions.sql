-- 0005: manual subscription activation via InstaPay transfer.
-- No automated payment provider: customer submits transfer proof/reference,
-- platform admin reviews it and activates/extends the subscription manually.
-- Idempotent: safe to re-run.

ALTER TABLE users ADD COLUMN IF NOT EXISTS platform_admin boolean NOT NULL DEFAULT false;

-- The original (legacy-plan) shop owner administers subscriptions for all
-- tenants. Tenant admins created via signup never get this flag.
UPDATE users u SET platform_admin = true
FROM subscriptions s
WHERE s.organization_id = u.organization_id
  AND s.plan_code = 'legacy' AND u.role = 'admin' AND u.active;

ALTER TABLE payment_transactions
  ADD COLUMN IF NOT EXISTS months int NOT NULL DEFAULT 1 CHECK (months IN (1,3,6,12)),
  ADD COLUMN IF NOT EXISTS proof_reference text,
  ADD COLUMN IF NOT EXISTS sender_name text,
  ADD COLUMN IF NOT EXISTS sender_phone text,
  ADD COLUMN IF NOT EXISTS proof_note text,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_note text;

ALTER TABLE payment_transactions DROP CONSTRAINT IF EXISTS payment_transactions_status_check;
ALTER TABLE payment_transactions ADD CONSTRAINT payment_transactions_status_check
  CHECK (status IN ('pending','pending_review','processing','paid','rejected','failed','cancelled','refunded'));

-- One InstaPay transaction reference can only fund one pending/approved
-- subscription, across all tenants (prevents proof reuse).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_instapay_proof
  ON payment_transactions(provider, proof_reference)
  WHERE provider = 'instapay' AND proof_reference IS NOT NULL
    AND status IN ('pending_review','paid');
CREATE INDEX IF NOT EXISTS idx_payment_manual_review
  ON payment_transactions(status, created_at DESC)
  WHERE provider = 'instapay' AND purpose = 'subscription';
