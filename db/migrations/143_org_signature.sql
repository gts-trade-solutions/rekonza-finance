-- ─────────────────────────────────────────────────────────────────────────────
-- The authorised signatory's signature, as an image (2026-12-23).
--
-- The client's proforma invoice is signed: "For RACE INNOVATIONS PVT LTD",
-- the signature, then "Authorised Signatory". The image is an attachment on
-- the organisation, as the logo is (logo_file_id); uploaded from Settings →
-- PDF Templates with role 'signature', it prints in the proforma's boxed
-- format and in the Zoho templates' signature block.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE organizations
  ADD COLUMN signature_file_id BIGINT NULL AFTER logo_file_id;
