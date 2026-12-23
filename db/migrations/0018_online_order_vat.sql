-- Online-store orders carry the shop's VAT snapshot (rate/amount/inclusive)
-- exactly like POS sales, so a delivered store order records the same tax
-- the buyer was charged instead of silently dropping it.
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_rate numeric;
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_amount numeric NOT NULL DEFAULT 0;
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS tax_inclusive boolean NOT NULL DEFAULT false;
