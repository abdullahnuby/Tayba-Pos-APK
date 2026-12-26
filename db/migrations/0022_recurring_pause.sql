-- Recurring expense pause interval: months a definition was switched off
-- must never backfill on resume, while months missed while active still
-- post (P2-14). paused_from_period..paused_through_period (YYYY-MM) is
-- recorded on reactivation from the pause moment (updated_at while
-- inactive); generation skips that interval and advances past it.
-- Mirrored by ensureRecurringPauseSchema in server/app.ts and the backup
-- ensure in server/drive.ts.
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS paused_from_period text;
ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS paused_through_period text;
