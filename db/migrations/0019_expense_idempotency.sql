-- Expense double-submit guard: the client sends a stable idempotency
-- key per expense draft; one key = one expense (and one cash movement),
-- even when the retry races the original request.
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_expenses_org_idempotency
  ON expenses(organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
