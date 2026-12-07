-- Input Service Distributor (ISD - CGST Sec 2(61), Sec 20, Rule 39, Form GSTR-6)
-- Supports turnover ratios, common inward input services, Rule 39 cross-state IGST conversion,
-- and automatic GSTR-3B Table 4(A)(4) posting into recipient company GSTINs.

CREATE TABLE IF NOT EXISTS isd_turnover_ratios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  gst_registration_id INTEGER NOT NULL REFERENCES gst_registrations(id) ON DELETE CASCADE,
  financial_year TEXT NOT NULL,
  turnover_paise INTEGER NOT NULL DEFAULT 0,
  ratio_bps INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (company_id, gst_registration_id, financial_year)
);

CREATE TABLE IF NOT EXISTS isd_inward_services (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  isd_gst_registration_id INTEGER NOT NULL REFERENCES gst_registrations(id) ON DELETE CASCADE,
  import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL,
  financial_year TEXT NOT NULL,
  return_period TEXT NOT NULL,
  vendor_gstin TEXT NOT NULL,
  vendor_name TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  normalized_invoice_number TEXT NOT NULL,
  invoice_date TEXT NOT NULL,
  sac_code TEXT NOT NULL DEFAULT '998311',
  service_description TEXT NOT NULL,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  cess_paise INTEGER NOT NULL DEFAULT 0,
  is_rcm_service INTEGER NOT NULL DEFAULT 0 CHECK (is_rcm_service IN (0, 1)),
  eligibility_status TEXT NOT NULL DEFAULT 'Eligible' CHECK (eligibility_status IN ('Eligible', 'Ineligible / Blocked Sec 17(5)')),
  distribution_basis TEXT NOT NULL DEFAULT 'Turnover Ratio (Rule 39)' CHECK (distribution_basis IN ('Turnover Ratio (Rule 39)', 'Direct Attributable', 'Equal Split')),
  direct_recipient_gstin_id INTEGER REFERENCES gst_registrations(id) ON DELETE SET NULL,
  distribution_status TEXT NOT NULL DEFAULT 'Pending Distribution' CHECK (distribution_status IN ('Pending Distribution', 'Distributed')),
  source_filename TEXT,
  source_row_number INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (isd_gst_registration_id, vendor_gstin, normalized_invoice_number)
);

CREATE TABLE IF NOT EXISTS isd_distributions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  isd_inward_service_id INTEGER NOT NULL REFERENCES isd_inward_services(id) ON DELETE CASCADE,
  isd_gst_registration_id INTEGER NOT NULL REFERENCES gst_registrations(id) ON DELETE CASCADE,
  recipient_gst_registration_id INTEGER NOT NULL REFERENCES gst_registrations(id) ON DELETE CASCADE,
  return_period TEXT NOT NULL,
  isd_document_type TEXT NOT NULL DEFAULT 'ISD Invoice' CHECK (isd_document_type IN ('ISD Invoice', 'ISD Credit Note')),
  isd_document_no TEXT NOT NULL,
  isd_document_date TEXT NOT NULL,
  eligibility_status TEXT NOT NULL DEFAULT 'Eligible' CHECK (eligibility_status IN ('Eligible', 'Ineligible / Blocked Sec 17(5)')),
  turnover_ratio_bps INTEGER NOT NULL DEFAULT 0,
  distributed_igst_paise INTEGER NOT NULL DEFAULT 0,
  distributed_cgst_paise INTEGER NOT NULL DEFAULT 0,
  distributed_sgst_paise INTEGER NOT NULL DEFAULT 0,
  distributed_cess_paise INTEGER NOT NULL DEFAULT 0,
  rule39_tax_mode TEXT NOT NULL DEFAULT 'Same-State Preserved (IGST/CGST/SGST)',
  gstr6_table TEXT NOT NULL DEFAULT 'Table 5 - Outward ISD Supply',
  recipient_itc_register_id INTEGER REFERENCES itc_register(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (isd_gst_registration_id, isd_document_no)
);

CREATE INDEX IF NOT EXISTS idx_isd_inward_reg_period ON isd_inward_services(isd_gst_registration_id, return_period);
CREATE INDEX IF NOT EXISTS idx_isd_dist_isd_period ON isd_distributions(isd_gst_registration_id, return_period);
CREATE INDEX IF NOT EXISTS idx_isd_dist_recip_period ON isd_distributions(recipient_gst_registration_id, return_period);
