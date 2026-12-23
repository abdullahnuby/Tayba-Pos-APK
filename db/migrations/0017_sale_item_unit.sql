-- Sale lines keep the unit they were sold in (piece / quarter_dozen /
-- half_dozen / dozen + factor). Without it a held dozen resumed later
-- repriced as 12 pieces at the piece price instead of the dozen price.
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS unit text NOT NULL DEFAULT 'piece';
ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS unit_factor integer NOT NULL DEFAULT 1;
