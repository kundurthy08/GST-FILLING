-- Migration 007: Purchase Register Verification & Bidirectional GSTR-2B Problem Diagnosis Columns

ALTER TABLE purchase_invoices ADD COLUMN place_of_supply TEXT;
ALTER TABLE purchase_invoices ADD COLUMN gstin_valid_flag INTEGER NOT NULL DEFAULT 1;
ALTER TABLE purchase_invoices ADD COLUMN pos_mismatch_flag INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN sec17_5_blocked_flag INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'Pending Review';
ALTER TABLE purchase_invoices ADD COLUMN verification_notes TEXT;
ALTER TABLE purchase_invoices ADD COLUMN tax_diff_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN matched_gstr2b_id INTEGER REFERENCES gstr2b_records(id);
ALTER TABLE purchase_invoices ADD COLUMN gstr2b_match_status TEXT NOT NULL DEFAULT 'Pending 2B Check';
ALTER TABLE purchase_invoices ADD COLUMN gstr2b_diff_reason TEXT;
ALTER TABLE purchase_invoices ADD COLUMN verified_at TEXT;

ALTER TABLE gstr2b_records ADD COLUMN igst_diff_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gstr2b_records ADD COLUMN cgst_diff_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gstr2b_records ADD COLUMN sgst_diff_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gstr2b_records ADD COLUMN problem_category TEXT;
ALTER TABLE gstr2b_records ADD COLUMN problem_summary TEXT;
