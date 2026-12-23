-- Executed (delivered) online orders stay visible in the orders list,
-- labelled «تم التنفيذ» with the execution date/time.
ALTER TABLE online_orders ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
UPDATE online_orders SET delivered_at = updated_at
 WHERE status = 'delivered' AND delivered_at IS NULL;
