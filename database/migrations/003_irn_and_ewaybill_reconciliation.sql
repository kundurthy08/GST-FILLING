-- Migration 003: IRN Portal & E-Way Bill Verification vs Sales Register & Discount Register

ALTER TABLE einvoice_records ADD COLUMN import_batch_id INTEGER REFERENCES import_batches(id);
ALTER TABLE einvoice_records ADD COLUMN supplier_gstin TEXT;
ALTER TABLE einvoice_records ADD COLUMN normalized_document_number TEXT;
ALTER TABLE einvoice_records ADD COLUMN buyer_name TEXT;
ALTER TABLE einvoice_records ADD COLUMN igst_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN cgst_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN sgst_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN cess_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN total_value_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN eway_bill_no TEXT;
ALTER TABLE einvoice_records ADD COLUMN matched_discount_id INTEGER REFERENCES discounts(id);
ALTER TABLE einvoice_records ADD COLUMN matched_credit_note_id INTEGER REFERENCES credit_debit_notes(id);
ALTER TABLE einvoice_records ADD COLUMN taxable_diff_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN tax_diff_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE einvoice_records ADD COLUMN mismatch_reason TEXT;
ALTER TABLE einvoice_records ADD COLUMN source_filename TEXT;
ALTER TABLE einvoice_records ADD COLUMN source_row_number INTEGER;

CREATE INDEX IF NOT EXISTS idx_einvoice_period ON einvoice_records(gst_registration_id, return_period);
CREATE INDEX IF NOT EXISTS idx_einvoice_doc ON einvoice_records(gst_registration_id, normalized_document_number);

CREATE TABLE IF NOT EXISTS eway_bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gst_registration_id INTEGER NOT NULL REFERENCES gst_registrations(id),
  import_batch_id INTEGER REFERENCES import_batches(id),
  return_period TEXT NOT NULL,
  ewb_no TEXT NOT NULL,
  ewb_date TEXT NOT NULL,
  valid_upto TEXT,
  document_number TEXT NOT NULL,
  normalized_document_number TEXT NOT NULL,
  document_date TEXT NOT NULL,
  document_type TEXT NOT NULL DEFAULT 'INV',
  supply_type TEXT NOT NULL DEFAULT 'Outward - Supply',
  from_gstin TEXT NOT NULL,
  to_gstin TEXT,
  to_party_name TEXT,
  hsn_code TEXT,
  taxable_paise INTEGER NOT NULL DEFAULT 0,
  igst_paise INTEGER NOT NULL DEFAULT 0,
  cgst_paise INTEGER NOT NULL DEFAULT 0,
  sgst_paise INTEGER NOT NULL DEFAULT 0,
  cess_paise INTEGER NOT NULL DEFAULT 0,
  total_value_paise INTEGER NOT NULL DEFAULT 0,
  vehicle_no TEXT,
  transporter_name TEXT,
  distance_km INTEGER DEFAULT 0,
  ewb_status TEXT NOT NULL DEFAULT 'Active',
  linked_irn TEXT,
  matched_sales_invoice_id INTEGER REFERENCES sales_invoices(id),
  matched_discount_id INTEGER REFERENCES discounts(id),
  matched_stock_transfer_id INTEGER REFERENCES stock_transfers(id),
  taxable_diff_paise INTEGER NOT NULL DEFAULT 0,
  tax_diff_paise INTEGER NOT NULL DEFAULT 0,
  reconciliation_status TEXT NOT NULL DEFAULT 'Unmatched',
  mismatch_reason TEXT,
  source_filename TEXT,
  source_row_number INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (gst_registration_id, ewb_no)
);

CREATE INDEX IF NOT EXISTS idx_eway_bills_period ON eway_bills(gst_registration_id, return_period);
CREATE INDEX IF NOT EXISTS idx_eway_bills_doc ON eway_bills(gst_registration_id, normalized_document_number);
