-- Factory barcode shared across sizes/colors of the SAME product.
-- Uniqueness is enforced in the API (same product only, conflict names
-- the other product); the DB keeps a plain lookup index.
DROP INDEX IF EXISTS uq_variants_org_barcode;
CREATE INDEX IF NOT EXISTS idx_variants_org_barcode
  ON product_variants(organization_id, barcode) WHERE barcode IS NOT NULL;
-- Canonicalize stored codes: Arabic digits -> Latin, spaces/hyphens out
-- of numeric codes, UPC-A (12) -> EAN-13 form with leading zero.
UPDATE product_variants SET barcode =
  CASE WHEN translate(barcode,'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789') ~ '^[0-9 -]+$'
    THEN regexp_replace(translate(barcode,'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]','','g')
    ELSE upper(regexp_replace(barcode,'\s+','','g')) END
  WHERE barcode IS NOT NULL AND barcode <> '';
UPDATE product_variants SET barcode = '0' || barcode WHERE barcode ~ '^[0-9]{12}$';
