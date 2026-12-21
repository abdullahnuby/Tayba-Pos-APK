-- 0002: preserve the full offline (SQLite) history on Neon.
-- Adds tables/columns that existed offline but had no cloud counterpart,
-- so importing the store backup loses nothing. Idempotent.
CREATE TABLE IF NOT EXISTS budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  period_month text NOT NULL,
  category text NOT NULL,
  planned_amount numeric(12,2) NOT NULL DEFAULT 0,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS owner_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  type text NOT NULL,
  amount numeric(12,2) NOT NULL DEFAULT 0,
  legacy_date text,
  note text,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS customer_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  entry_type text NOT NULL,
  reference_type text, reference_id uuid,
  debit numeric(12,2) NOT NULL DEFAULT 0,
  credit numeric(12,2) NOT NULL DEFAULT 0,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS supplier_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id uuid NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  entry_type text NOT NULL,
  reference_type text, reference_id uuid,
  debit numeric(12,2) NOT NULL DEFAULT 0,
  credit numeric(12,2) NOT NULL DEFAULT 0,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS purchase_returns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  return_no text NOT NULL,
  purchase_id uuid NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
  supplier_id uuid REFERENCES suppliers(id) ON DELETE SET NULL,
  legacy_date text,
  total numeric(12,2) NOT NULL DEFAULT 0,
  reason text, notes text,
  status text NOT NULL DEFAULT 'completed',
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS purchase_return_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_return_id uuid NOT NULL REFERENCES purchase_returns(id) ON DELETE CASCADE,
  purchase_item_id uuid REFERENCES purchase_items(id) ON DELETE SET NULL,
  variant_id uuid NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
  quantity int NOT NULL,
  unit_cost numeric(12,2) NOT NULL DEFAULT 0,
  total numeric(12,2) NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS recurring_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid REFERENCES branches(id) ON DELETE SET NULL,
  name text NOT NULL,
  category text NOT NULL,
  amount numeric(12,2) NOT NULL DEFAULT 0,
  frequency text NOT NULL DEFAULT 'monthly',
  day_of_month int,
  start_date text, end_date text,
  active boolean NOT NULL DEFAULT true,
  note text,
  last_generated_period text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Extra offline columns kept for exact history.
ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS reorder_qty int NOT NULL DEFAULT 10;
ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS cash_sales numeric(12,2);
ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS card_sales numeric(12,2);
ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS transfer_sales numeric(12,2);
ALTER TABLE sales ADD COLUMN IF NOT EXISTS legacy_date text;
ALTER TABLE sales ADD COLUMN IF NOT EXISTS tax_rate numeric(8,4);
ALTER TABLE sales ADD COLUMN IF NOT EXISTS tax_amount numeric(12,2);
ALTER TABLE sales ADD COLUMN IF NOT EXISTS created_role text;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS legacy_date text;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS tax_rate numeric(8,4);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS tax_amount numeric(12,2);
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS register_session_id uuid REFERENCES register_sessions(id) ON DELETE SET NULL;
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS entered_quantity numeric(12,3);
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS unit text;
ALTER TABLE purchase_items ADD COLUMN IF NOT EXISTS unit_factor int;
ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS legacy_date text;
ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS subtotal numeric(12,2);
ALTER TABLE sale_returns ADD COLUMN IF NOT EXISTS manager_approved boolean NOT NULL DEFAULT false;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS sale_id uuid REFERENCES sales(id) ON DELETE SET NULL;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS sale_return_id uuid REFERENCES sale_returns(id) ON DELETE SET NULL;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS legacy_date text;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS purchase_id uuid REFERENCES purchases(id) ON DELETE SET NULL;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS purchase_return_id uuid REFERENCES purchase_returns(id) ON DELETE SET NULL;
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS legacy_date text;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS legacy_date text;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS expense_type text;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS recurring_expense_id uuid REFERENCES recurring_expenses(id) ON DELETE SET NULL;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS period_month text;

-- 6 legacy return items point at a sale item that no longer exists;
-- keep them with a NULL link instead of dropping history.
ALTER TABLE sale_return_items ALTER COLUMN sale_item_id DROP NOT NULL;

-- Offline sequences use keys like '20260905' and 'GLOBAL', not dates.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'document_sequences' AND column_name = 'date_key'
               AND data_type = 'date') THEN
    ALTER TABLE document_sequences ALTER COLUMN date_key TYPE text
      USING to_char(date_key, 'YYYYMMDD');
  END IF;
END $$;
