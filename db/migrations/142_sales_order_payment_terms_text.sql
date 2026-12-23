-- ─────────────────────────────────────────────────────────────────────────────
-- A sales order's payment terms, in the business's own words (2026-12-23).
--
-- The proforma assistant now asks the payment terms of every proforma, and the
-- client's proformas carry terms like "60% advance, 30% against survey
-- completion, 10% report submitted on the portal", printed under "Mode/Terms
-- of Payment". Thirty characters held only the presets (net_30 and the like);
-- a preset code is still kept as its code, anything else as it is written.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE sales_orders
  MODIFY COLUMN payment_terms VARCHAR(300) NULL;
