-- ─────────────────────────────────────────────────────────────────────────────
-- The HSN/SAC and GST rate Tally gives each ledger (2026-12-21, "read hsn").
--
-- In Tally a sales or purchase ledger, or the group it is under, can carry an
-- HSN or SAC code and a GST rate, from a date. An accounting invoice (one with
-- no stock lines) takes its code from there. A Tally file of masters names
-- them; a file of vouchers exported on its own, from Tally.ERP 9 or an early
-- TallyPrime, does not. So what a masters file gives each ledger is kept here,
-- and vouchers brought in later find their codes, as they would in Tally.
--
-- details holds the lists that apply to the ledger, nearest first: its own,
-- then each group's up the tree, each a list of { from, hsn, gstRatePct }.
-- ledger_name is the name in lower case, as Tally matches names without
-- regard to case, and compared exactly (utf8mb4_bin): "Café Sales" and
-- "Cafe Sales" are two ledgers in Tally, so they are two here.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS tally_ledger_gst (
  id           BIGINT AUTO_INCREMENT PRIMARY KEY,
  org_id       BIGINT        NOT NULL,
  ledger_name  VARCHAR(200)  CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  details      JSON          NOT NULL,
  updated_at   TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_tlgst_org FOREIGN KEY (org_id) REFERENCES organizations(id),
  UNIQUE KEY uq_tlgst_ledger (org_id, ledger_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
