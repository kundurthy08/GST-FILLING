-- Migration 006: SEZ party classification & clarification rules, Branch/Depot verification support, and E-Invoice Total Value diff

ALTER TABLE sales_invoices ADD COLUMN clarification_note TEXT;
ALTER TABLE einvoice_records ADD COLUMN total_diff_paise INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS party_gst_classifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  party_key TEXT NOT NULL,
  party_gstin TEXT,
  party_name TEXT NOT NULL,
  classification TEXT NOT NULL,
  clarification TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id),
  updated_by_username TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (company_id, party_key)
);

CREATE INDEX IF NOT EXISTS idx_party_gst_cls_company ON party_gst_classifications(company_id, party_key);
