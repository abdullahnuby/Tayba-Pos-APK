-- Drawer sweep on shift close: seller chooses to leave small change
-- (فكة) in the drawer as next shift's float (keep_float) or sweep
-- everything to the treasury (swept_amount). The sweep itself is a
-- DRAWER_SWEEP pair in cash_ledger (drawer out / treasury in).
ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS keep_float numeric(12,2);
ALTER TABLE register_sessions ADD COLUMN IF NOT EXISTS swept_amount numeric(12,2);
