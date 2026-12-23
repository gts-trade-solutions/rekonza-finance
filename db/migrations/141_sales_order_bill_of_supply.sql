-- ─────────────────────────────────────────────────────────────────────────────
-- A sales order that is a bill of supply (2026-12-23, "5 types of invoices").
--
-- The proforma assistant asks first which of the five kinds of invoice it is
-- for: B2B, B2C, export, SEZ or a bill of supply. The first four follow from
-- the customer and the export choice, which the order already keeps
-- (supply_type). A bill of supply does not: it is for exempt, nil-rated or
-- non-GST goods and services, and carries no tax. The order keeps it here, so
-- its proforma says so and the tax invoice made from it is a bill of supply
-- too (invoices.bill_of_supply), as services/order-flow.ts raises it.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE sales_orders
  ADD COLUMN bill_of_supply TINYINT(1) NOT NULL DEFAULT 0 AFTER reverse_charge;
