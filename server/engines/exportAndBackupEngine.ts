import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import AdmZip from 'adm-zip';
import Ajv from 'ajv';
import { getDb, reopenDb, DATA_ROOT, DB_PATH, BACKUPS_DIR, EXPORTS_DIR, logAuditEvent } from '../db.ts';
import { paiseToRupees, formatINR, normalizeInvoiceNumber } from './gstUtils.ts';
import { runSalesVerification, prepareGstr1Return, runMandatoryCrossVerification } from './complianceEngine.ts';

const ajv = new Ajv({ allErrors: true });

export const REPORT_CATALOG = [
  { key: 'GSTR1_Official_Excel', label: 'GSTR-1 Official Format Worksheet', category: 'Government', format: 'xlsx', requiresCleanCritical: true },
  { key: 'GSTR1_Validated_JSON', label: 'GSTR-1 Validated JSON (Schema Checked)', category: 'Government', format: 'json', requiresCleanCritical: true },
  { key: 'GSTR1A_Amendment_Report', label: 'GSTR-1A Amendment Report', category: 'Government', format: 'xlsx', requiresCleanCritical: false },
  { key: 'GSTR3B_Official_Format', label: 'GSTR-3B Filing Worksheet', category: 'Government', format: 'xlsx', requiresCleanCritical: true },
  { key: 'GSTR3B_JSON', label: 'GSTR-3B JSON (Schema Checked)', category: 'Government', format: 'json', requiresCleanCritical: true },
  { key: 'GSTR6_ISD_Return', label: 'GSTR-6 ISD Return & Rule 39 Distribution Worksheet', category: 'Government', format: 'xlsx', requiresCleanCritical: false },
  { key: 'GSTR2B_Reconciliation', label: 'GSTR-2B vs Purchase Reconciliation', category: 'Reconciliation', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Sales_Verification', label: 'Sales Verification & Tax Recalculation', category: 'Reconciliation', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Discount_Verification', label: 'Discounts & Credit Notes Verification', category: 'Reconciliation', format: 'xlsx', requiresCleanCritical: false },
  { key: 'IRN_EWB_Verification', label: 'IRN & E-Way Bill Cross-Verification (Sales & Discounts)', category: 'Reconciliation', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Purchase_Verification', label: 'Purchase Register Verification', category: 'Reconciliation', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Missing_Invoices', label: 'Missing Invoices (Books vs 2B / E-Invoice)', category: 'Exceptions', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Duplicate_Invoices', label: 'Duplicate Invoice & Claim Prevention Log', category: 'Exceptions', format: 'xlsx', requiresCleanCritical: false },
  { key: 'GST_Rate_Mismatch', label: 'GST Rate & Tax Variance Report', category: 'Exceptions', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Taxable_Value_Mismatch', label: 'Taxable Value Variance Report', category: 'Exceptions', format: 'xlsx', requiresCleanCritical: false },
  { key: 'ITC_Eligibility', label: 'ITC Eligibility & Sec 17(5) Register', category: 'ITC / RCM', format: 'xlsx', requiresCleanCritical: false },
  { key: 'ITC_Reversal_Reclaim', label: 'ITC Reversal & Reclaim Ledger', category: 'ITC / RCM', format: 'xlsx', requiresCleanCritical: false },
  { key: 'RCM_Verification', label: 'Reverse Charge Mechanism Verification', category: 'ITC / RCM', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Stock_Transfer_Reconciliation', label: 'Factory-to-Depot Stock Transfer Reconciliation', category: 'Reconciliation', format: 'xlsx', requiresCleanCritical: false },
  { key: 'GSTR1_vs_GSTR3B', label: 'GSTR-1 vs GSTR-3B Output Liability Check', category: 'Cross-checks', format: 'xlsx', requiresCleanCritical: false },
  { key: 'GSTR2B_vs_GSTR3B', label: 'GSTR-2B vs GSTR-3B ITC Check', category: 'Cross-checks', format: 'xlsx', requiresCleanCritical: false },
  { key: 'GSTIN_Wise_Tax_Summary', label: 'GSTIN-Wise Tax Summary', category: 'Management', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Consolidated_Management_Report', label: 'Consolidated All-GSTIN Management Report', category: 'Management', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Audit_Exception_Register', label: 'Audit Exception Register (All Severities)', category: 'Exceptions', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Final_Audit_Approval', label: 'Final Audit Approval Certificate (PDF)', category: 'Management', format: 'pdf', requiresCleanCritical: true },
  { key: 'Filing_History', label: 'Return Filing & ARN Archive Register', category: 'Management', format: 'xlsx', requiresCleanCritical: false },
  { key: 'Annual_GST_Reconciliation', label: 'Annual FY GST Reconciliation Summary', category: 'Management', format: 'xlsx', requiresCleanCritical: false },
] as const;

const GSTR1_SCHEMA = {
  type: 'object',
  required: ['gstin', 'fp', 'b2b', 'hsn', 'doc_issue'],
  properties: {
    gstin: { type: 'string', minLength: 15, maxLength: 15 },
    fp: { type: 'string', pattern: '^[0-9]{6}$' },
    b2b: { type: 'array' },
    b2cl: { type: 'array' },
    b2cs: { type: 'array' },
    cdnr: { type: 'array' },
    hsn: { type: 'object', required: ['data'] },
    doc_issue: { type: 'object' },
  },
};

const GSTR3B_SCHEMA = {
  type: 'object',
  required: ['gstin', 'ret_period', 'sup_details', 'itc_elg', 'intr_ltfee'],
  properties: {
    gstin: { type: 'string', minLength: 15, maxLength: 15 },
    ret_period: { type: 'string', pattern: '^[0-9]{6}$' },
    sup_details: { type: 'object' },
    itc_elg: { type: 'object' },
    intr_ltfee: { type: 'object' },
  },
};

function styleHeaderRow(sheet: ExcelJS.Worksheet, colCount: number) {
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Calibri', size: 11 };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F2942' } };
  header.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
  header.height = 24;
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  if (colCount > 0) {
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: colCount } };
  }
}

export async function generateExportArtifact(params: {
  reportKey: string;
  gstRegistrationId: number;
  returnPeriod: string;
  actorUserId: number;
  actorUsername: string;
}): Promise<{ buffer: Buffer; filename: string; contentType: string; schemaValidated: boolean; savedOutputPath: string }> {
  const db = getDb();
  const meta = REPORT_CATALOG.find((r) => r.key === params.reportKey);
  if (!meta) throw new Error(`Unknown report key: ${params.reportKey}`);

  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(params.gstRegistrationId) as any;
  if (!reg) throw new Error('GSTIN registration not found');

  // Critical exception gate for official return exports & final approval PDF
  if (meta.requiresCleanCritical) {
    const crit = (
      db
        .prepare(
           `SELECT COUNT(*) as c FROM audit_exceptions
            WHERE gst_registration_id = ? AND return_period = ? AND severity = 'Critical'
            AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')`
        )
        .get(params.gstRegistrationId, params.returnPeriod) as { c: number }
    ).c;
    if (crit > 0) {
      throw new Error(
        `Export blocked: ${crit} unresolved Critical audit exception(s) remain for ${reg.gstin} (${params.returnPeriod}). Resolve or document approved explanations first.`
      );
    }
  }

  let buffer: Buffer;
  let contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  let filename = `${params.reportKey}_${reg.gstin}_${params.returnPeriod}.${meta.format}`;
  let schemaValidated = false;

  if (meta.format === 'json') {
    if (params.reportKey === 'GSTR1_Validated_JSON') {
      const { taxableSales, cns, gstDiscounts, interStockTransfers } = loadGstr1Dataset(db, reg, params.returnPeriod);
      const b2bMap = new Map<string, any[]>();
      for (const s of taxableSales.filter((x) => x.customer_gstin)) {
        const arr = b2bMap.get(s.customer_gstin) || [];
        const invTyp =
          s.customer_category === 'SEZ'
            ? String(s.supply_category || '').includes('SEWOP') ||
              String(s.supply_category || '').toLowerCase().includes('without payment')
              ? 'SEWOP'
              : 'SEWP'
            : s.customer_category === 'Deemed Export'
              ? 'DE'
              : 'R';
        arr.push({
          inum: s.invoice_number,
          idt: s.invoice_date.split('-').reverse().join('-'),
          val: paiseToRupees(s.source_total_paise),
          pos: s.place_of_supply,
          rchrg: 'N',
          inv_typ: invTyp,
          itms: [
            {
              num: 1,
              itm_det: {
                txval: paiseToRupees(s.source_taxable_paise),
                iamt: paiseToRupees(s.source_igst_paise),
                camt: paiseToRupees(s.source_cgst_paise),
                samt: paiseToRupees(s.source_sgst_paise),
                csamt: paiseToRupees(s.source_cess_paise),
              },
            },
          ],
        });
        b2bMap.set(s.customer_gstin, arr);
      }
      for (const st of interStockTransfers) {
        if (!st.to_gstin) continue;
        const arr = b2bMap.get(st.to_gstin) || [];
        arr.push({
          inum: st.challan_or_invoice_no,
          idt: st.transfer_date.split('-').reverse().join('-'),
          val: paiseToRupees(st.taxable_paise + st.igst_paise + st.cgst_paise + st.sgst_paise),
          pos: String(st.to_gstin).slice(0, 2),
          rchrg: 'N',
          inv_typ: 'R',
          itms: [
            {
              num: 1,
              itm_det: {
                txval: paiseToRupees(st.taxable_paise),
                iamt: paiseToRupees(st.igst_paise),
                camt: paiseToRupees(st.cgst_paise),
                samt: paiseToRupees(st.sgst_paise),
                csamt: 0,
              },
            },
          ],
        });
        b2bMap.set(st.to_gstin, arr);
      }

      const cdnrMap = new Map<string, any[]>();
      for (const cn of cns.filter((c) => c.counterparty_gstin)) {
        const arr = cdnrMap.get(cn.counterparty_gstin) || [];
        arr.push({
          nt_num: cn.note_number,
          nt_dt: cn.note_date.split('-').reverse().join('-'),
          ntty: cn.note_type === 'Debit Note' ? 'D' : 'C',
          val: paiseToRupees(cn.taxable_paise + cn.igst_paise + cn.cgst_paise + cn.sgst_paise + (cn.cess_paise || 0)),
          pos: String(cn.counterparty_gstin).slice(0, 2),
          itms: [
            {
              num: 1,
              itm_det: {
                rt: cn.gst_rate_bps ? cn.gst_rate_bps / 100 : 18,
                txval: paiseToRupees(cn.taxable_paise),
                iamt: paiseToRupees(cn.igst_paise),
                camt: paiseToRupees(cn.cgst_paise),
                samt: paiseToRupees(cn.sgst_paise),
                csamt: paiseToRupees(cn.cess_paise || 0),
              },
            },
          ],
        });
        cdnrMap.set(cn.counterparty_gstin, arr);
      }
      for (const d of gstDiscounts.filter((x) => x.customer_gstin)) {
        const arr = cdnrMap.get(d.customer_gstin) || [];
        arr.push({
          nt_num: d.note_number,
          nt_dt: d.note_date.split('-').reverse().join('-'),
          ntty: 'C',
          val: paiseToRupees(d.gst_adjustable_value_paise + d.igst_paise + d.cgst_paise + d.sgst_paise + (d.cess_paise || 0)),
          pos: String(d.customer_gstin).slice(0, 2),
          itms: [
            {
              num: 1,
              itm_det: {
                txval: paiseToRupees(d.gst_adjustable_value_paise),
                iamt: paiseToRupees(d.igst_paise),
                camt: paiseToRupees(d.cgst_paise),
                samt: paiseToRupees(d.sgst_paise),
                csamt: paiseToRupees(d.cess_paise || 0),
              },
            },
          ],
        });
        cdnrMap.set(d.customer_gstin, arr);
      }

      const hsnRows = db
        .prepare(
          `SELECT si.hsn_code, si.uqc, SUM(si.quantity_milli) as qty_milli, SUM(si.taxable_paise) as txval, SUM(si.source_igst_paise) as iamt, SUM(si.source_cgst_paise) as camt, SUM(si.source_sgst_paise) as samt, MAX(si.gst_rate_bps) as rt_bps
           FROM sales_items si JOIN sales_invoices s ON s.id = si.sales_invoice_id
           WHERE s.gst_registration_id = ? AND s.return_period = ? AND s.is_cancelled = 0
           AND s.customer_category NOT IN ('Self Consumption', 'Stock Transfer (Same GSTIN)')
           AND COALESCE(s.supply_category, '') NOT IN ('Self Consumption', 'Intra-GSTIN Stock Transfer')
           AND (s.customer_gstin IS NULL OR UPPER(s.customer_gstin) != UPPER(?))
           GROUP BY si.hsn_code, si.uqc`
        )
        .all(params.gstRegistrationId, params.returnPeriod, reg.gstin) as any[];

      const payload = {
        gstin: reg.gstin,
        fp: params.returnPeriod,
        version: 'GST3.1.6-INTERNAL-SCHEMA',
        b2b: Array.from(b2bMap.entries()).map(([ctin, inv]) => ({ ctin, inv })),
        b2cl: [],
        b2cs: taxableSales
          .filter((x) => !x.customer_gstin)
          .map((s) => ({
            pos: s.place_of_supply,
            txval: paiseToRupees(s.source_taxable_paise),
            iamt: paiseToRupees(s.source_igst_paise),
            camt: paiseToRupees(s.source_cgst_paise),
            samt: paiseToRupees(s.source_sgst_paise),
          })),
        cdnr: Array.from(cdnrMap.entries()).map(([ctin, nt]) => ({ ctin, nt })),
        hsn: {
          data: hsnRows.map((h, i) => ({
            num: i + 1,
            hsn_sc: h.hsn_code,
            uqc: h.uqc,
            qty: h.qty_milli / 1000,
            rt: h.rt_bps / 100,
            txval: paiseToRupees(h.txval),
            iamt: paiseToRupees(h.iamt),
            camt: paiseToRupees(h.camt),
            samt: paiseToRupees(h.samt),
          })),
        },
        doc_issue: {
          doc_det: [{ doc_num: 1, docs: [{ num: 1, totnum: taxableSales.length, cancel: 0, net_issue: taxableSales.length }] }],
        },
      };

      const validate = ajv.compile(GSTR1_SCHEMA);
      schemaValidated = Boolean(validate(payload));
      if (!schemaValidated) {
        throw new Error(`GSTR-1 JSON Schema validation failed: ${ajv.errorsText(validate.errors)}`);
      }
      buffer = Buffer.from(JSON.stringify(payload, null, 2), 'utf-8');
    } else {
      const rp = db
        .prepare('SELECT id, current_version FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
        .get(params.gstRegistrationId, params.returnPeriod) as any;
      const g3b = rp
        ? (db.prepare('SELECT * FROM gstr3b_returns WHERE return_period_id = ? AND version_number = ?').all(rp.id, rp.current_version) as any[])
        : [];
      const row31a = g3b.find((r) => r.table_code === '3.1(a)') || { taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      const row31d = g3b.find((r) => r.table_code === '3.1(d)') || { taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      const row4a4 = g3b.find((r) => r.table_code === '4(A)(4)') || { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      const row4a5 = g3b.find((r) => r.table_code === '4(A)(5)') || { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      const row4b = g3b.find((r) => r.table_code === '4(B)') || { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
      const row4c = g3b.find((r) => r.table_code === '4(C)') || { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };

      const payload = {
        gstin: reg.gstin,
        ret_period: params.returnPeriod,
        sup_details: {
          osup_det: {
            txval: paiseToRupees(row31a.taxable_paise),
            iamt: paiseToRupees(row31a.igst_paise),
            camt: paiseToRupees(row31a.cgst_paise),
            samt: paiseToRupees(row31a.sgst_paise),
            csamt: paiseToRupees(row31a.cess_paise),
          },
          isup_rev: {
            txval: paiseToRupees(row31d.taxable_paise),
            iamt: paiseToRupees(row31d.igst_paise),
            camt: paiseToRupees(row31d.cgst_paise),
            samt: paiseToRupees(row31d.sgst_paise),
            csamt: 0,
          },
        },
        itc_elg: {
          itc_avl: [
            {
              ty: 'ISD',
              iamt: paiseToRupees(row4a4.igst_paise),
              camt: paiseToRupees(row4a4.cgst_paise),
              samt: paiseToRupees(row4a4.sgst_paise),
              csamt: paiseToRupees(row4a4.cess_paise),
            },
            {
              ty: 'OTH',
              iamt: paiseToRupees(row4a5.igst_paise),
              camt: paiseToRupees(row4a5.cgst_paise),
              samt: paiseToRupees(row4a5.sgst_paise),
              csamt: paiseToRupees(row4a5.cess_paise),
            },
          ],
          itc_rev: [
            {
              ty: 'OTH',
              iamt: paiseToRupees(row4b.igst_paise),
              camt: paiseToRupees(row4b.cgst_paise),
              samt: paiseToRupees(row4b.sgst_paise),
              csamt: paiseToRupees(row4b.cess_paise),
            },
          ],
          itc_net: {
            iamt: paiseToRupees(row4c.igst_paise),
            camt: paiseToRupees(row4c.cgst_paise),
            samt: paiseToRupees(row4c.sgst_paise),
            csamt: paiseToRupees(row4c.cess_paise),
          },
        },
        intr_ltfee: { intr_details: { iamt: 0, camt: 0, samt: 0, csamt: 0 } },
      };

      const validate = ajv.compile(GSTR3B_SCHEMA);
      schemaValidated = Boolean(validate(payload));
      if (!schemaValidated) {
        throw new Error(`GSTR-3B JSON Schema validation failed: ${ajv.errorsText(validate.errors)}`);
      }
      buffer = Buffer.from(JSON.stringify(payload, null, 2), 'utf-8');
    }
    contentType = 'application/json';
  } else if (meta.format === 'pdf') {
    buffer = await buildFinalAuditPdf(reg, params.returnPeriod);
    contentType = 'application/pdf';
    schemaValidated = true;
  } else {
    buffer = await buildExcelReport(params.reportKey, reg, params.returnPeriod);
    schemaValidated = true;
  }

  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  db.prepare(
    `INSERT INTO export_history (gst_registration_id, return_period, export_category, filename, file_format, file_checksum, schema_validated, exported_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(params.gstRegistrationId, params.returnPeriod, meta.category, filename, meta.format, checksum, schemaValidated ? 1 : 0, params.actorUserId);

  const safeGstin = path.basename(reg.gstin);
  const safePeriod = path.basename(params.returnPeriod.replace(/[^0-9A-Za-z_-]/g, ''));
  const safeFilename = path.basename(filename);
  const outDir = path.join(EXPORTS_DIR, safeGstin, safePeriod);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, safeFilename), buffer);
  const savedOutputPath = `${safeGstin}/${safePeriod}/${safeFilename}`;

  logAuditEvent(params.actorUserId, params.actorUsername, 'EXPORT_REPORT', 'export_history', filename, null, {
    reportKey: params.reportKey,
    checksum,
    savedOutputPath,
  });

  return { buffer, filename, contentType, schemaValidated, savedOutputPath };
}

function loadGstr1Dataset(db: any, reg: any, returnPeriod: string) {
  const allSales = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? ORDER BY invoice_date, invoice_number')
    .all(reg.id, returnPeriod) as any[];
  const activeSales = allSales.filter((s) => !s.is_cancelled);
  const isInternalRow = (s: any) =>
    s.customer_category === 'Self Consumption' ||
    s.customer_category === 'Stock Transfer (Same GSTIN)' ||
    s.supply_category === 'Self Consumption' ||
    s.supply_category === 'Intra-GSTIN Stock Transfer' ||
    (s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase());

  const taxableSales = activeSales.filter((s) => !isInternalRow(s));
  const internalRows = activeSales.filter((s) => isInternalRow(s));
  const salesNormSet = new Set(activeSales.map((s) => s.normalized_invoice_number));

  const cns = db
    .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ? AND reduces_gst_liability = 1 ORDER BY note_date, note_number')
    .all(reg.id, returnPeriod) as any[];
  const cnNotes = new Set(cns.map((c) => normalizeInvoiceNumber(c.note_number)));

  const allDiscounts = db
    .prepare('SELECT * FROM discounts WHERE gst_registration_id = ? AND return_period = ? ORDER BY note_date, note_number')
    .all(reg.id, returnPeriod) as any[];
  const gstDiscounts = allDiscounts.filter(
    (d) =>
      d.gst_adjustable_value_paise > 0 &&
      d.statutory_status !== 'Verified Commercial Only' &&
      !cnNotes.has(normalizeInvoiceNumber(d.note_number))
  );
  const commercialDiscounts = allDiscounts.filter(
    (d) => d.gst_adjustable_value_paise === 0 || d.statutory_status === 'Verified Commercial Only'
  );

  const allStockTransfers = db
    .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ? ORDER BY transfer_date, challan_or_invoice_no')
    .all(reg.id, returnPeriod) as any[];
  const interStockTransfers = allStockTransfers.filter((st) => {
    const isSame =
      String(st.to_gstin || '').toUpperCase() === String(reg.gstin).toUpperCase() ||
      String(st.reconciliation_status || '').startsWith('Intra-GSTIN') ||
      String(st.reconciliation_status || '').startsWith('Self Consumption');
    if (isSame) return false;
    return !salesNormSet.has(normalizeInvoiceNumber(st.challan_or_invoice_no));
  });

  return {
    allSales,
    activeSales,
    taxableSales,
    internalRows,
    cns,
    allDiscounts,
    gstDiscounts,
    commercialDiscounts,
    allStockTransfers,
    interStockTransfers,
  };
}

async function buildOfficialGstr1Workbook(reg: any, returnPeriod: string, isDraft = false): Promise<Buffer> {
  const db = getDb();
  const comp = db.prepare('SELECT legal_name, trade_name FROM companies WHERE id = ?').get(reg.company_id) as
    | { legal_name: string; trade_name?: string }
    | undefined;
  const wb = new ExcelJS.Workbook();
  wb.creator = `${comp?.legal_name || 'GST Compliance Manager'} — GSTR-1 Official Export`;
  wb.created = new Date();

  const inrFmt = '₹ #,##,##0.00';
  const addMoneyCols = (sheet: ExcelJS.Worksheet, indices: number[]) => {
    for (const idx of indices) sheet.getColumn(idx).numFmt = inrFmt;
  };

  const {
    allSales,
    taxableSales,
    internalRows,
    cns,
    gstDiscounts,
    commercialDiscounts,
    allStockTransfers,
    interStockTransfers,
  } = loadGstr1Dataset(db, reg, returnPeriod);

  const rp = db
    .prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(reg.id, returnPeriod) as any;

  // Lookup per-invoice effective GST rate & items
  const itemsByInvoice = new Map<number, any[]>();
  const allItemRows = db
    .prepare(
      `SELECT si.* FROM sales_items si
       JOIN sales_invoices s ON s.id = si.sales_invoice_id
       WHERE s.gst_registration_id = ? AND s.return_period = ?`
    )
    .all(reg.id, returnPeriod) as any[];
  for (const it of allItemRows) {
    const arr = itemsByInvoice.get(it.sales_invoice_id) || [];
    arr.push(it);
    itemsByInvoice.set(it.sales_invoice_id, arr);
  }

  const b2bRows = taxableSales.filter((s) =>
    ['B2B', 'Registered', 'SEZ', 'Deemed Export'].includes(s.customer_category)
  );
  const b2clRows = taxableSales.filter((s) => s.customer_category === 'B2C' && s.is_interstate === 1 && s.source_taxable_paise > 10000000);
  const b2csRows = taxableSales.filter((s) => s.customer_category === 'B2C' && !(s.is_interstate === 1 && s.source_taxable_paise > 10000000));

  // 1. Summary sheet
  const sumSheet = wb.addWorksheet('Summary');
  sumSheet.columns = [
    { header: 'GSTR-1 Table / Section', key: 'section', width: 22 },
    { header: 'Particulars', key: 'particulars', width: 52 },
    { header: 'Records', key: 'count', width: 10 },
    { header: 'Taxable Value (INR)', key: 'taxable', width: 20 },
    { header: 'IGST (INR)', key: 'igst', width: 16 },
    { header: 'CGST (INR)', key: 'cgst', width: 16 },
    { header: 'SGST (INR)', key: 'sgst', width: 16 },
    { header: 'Cess (INR)', key: 'cess', width: 14 },
  ];
  const sumP = (arr: any[], f: string) => arr.reduce((a, x) => a + Number(x[f] || 0), 0);

  sumSheet.addRow({
    section: 'HEADER',
    particulars: `Legal Name: ${comp?.legal_name || '-'} | GSTIN: ${reg.gstin} (${reg.state_name}) | Period: ${returnPeriod} | Status: ${isDraft ? 'DRAFT (Open Exceptions)' : rp?.status || 'Prepared'}`,
    count: 0,
    taxable: 0,
    igst: 0,
    cgst: 0,
    sgst: 0,
    cess: 0,
  });
  sumSheet.addRow({
    section: '4A/4B/6B/6C (b2b,sez,de)',
    particulars: 'Taxable outward supplies to registered persons, SEZ (SEWP/SEWOP) & Inter-GSTIN Stock Transfers',
    count: b2bRows.length + interStockTransfers.length,
    taxable: paiseToRupees(sumP(b2bRows, 'source_taxable_paise') + sumP(interStockTransfers, 'taxable_paise')),
    igst: paiseToRupees(sumP(b2bRows, 'source_igst_paise') + sumP(interStockTransfers, 'igst_paise')),
    cgst: paiseToRupees(sumP(b2bRows, 'source_cgst_paise') + sumP(interStockTransfers, 'cgst_paise')),
    sgst: paiseToRupees(sumP(b2bRows, 'source_sgst_paise') + sumP(interStockTransfers, 'sgst_paise')),
    cess: paiseToRupees(sumP(b2bRows, 'source_cess_paise')),
  });
  sumSheet.addRow({
    section: '5 (b2cl)',
    particulars: 'B2C (Large) Inter-state Invoices (> Rs 1,00,000)',
    count: b2clRows.length,
    taxable: paiseToRupees(sumP(b2clRows, 'source_taxable_paise')),
    igst: paiseToRupees(sumP(b2clRows, 'source_igst_paise')),
    cgst: 0,
    sgst: 0,
    cess: paiseToRupees(sumP(b2clRows, 'source_cess_paise')),
  });
  sumSheet.addRow({
    section: '7 (b2cs)',
    particulars: 'B2C (Others) Taxable Supplies',
    count: b2csRows.length,
    taxable: paiseToRupees(sumP(b2csRows, 'source_taxable_paise')),
    igst: paiseToRupees(sumP(b2csRows, 'source_igst_paise')),
    cgst: paiseToRupees(sumP(b2csRows, 'source_cgst_paise')),
    sgst: paiseToRupees(sumP(b2csRows, 'source_sgst_paise')),
    cess: paiseToRupees(sumP(b2csRows, 'source_cess_paise')),
  });
  const cdnrRegCount = cns.filter((c) => c.counterparty_gstin).length + gstDiscounts.filter((d) => d.customer_gstin).length;
  const cdnrUnregCount = cns.filter((c) => !c.counterparty_gstin).length + gstDiscounts.filter((d) => !d.customer_gstin).length;
  const netCnTaxable =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.taxable_paise : -c.taxable_paise), 0) -
    sumP(gstDiscounts, 'gst_adjustable_value_paise');
  const netCnIgst =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.igst_paise : -c.igst_paise), 0) -
    sumP(gstDiscounts, 'igst_paise');
  const netCnCgst =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.cgst_paise : -c.cgst_paise), 0) -
    sumP(gstDiscounts, 'cgst_paise');
  const netCnSgst =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.sgst_paise : -c.sgst_paise), 0) -
    sumP(gstDiscounts, 'sgst_paise');
  sumSheet.addRow({
    section: '9B (cdnr / cdnur)',
    particulars: `GST Credit/Debit Notes & GST Discount Notes (Reg: ${cdnrRegCount}, Unreg: ${cdnrUnregCount})`,
    count: cdnrRegCount + cdnrUnregCount,
    taxable: paiseToRupees(netCnTaxable),
    igst: paiseToRupees(netCnIgst),
    cgst: paiseToRupees(netCnCgst),
    sgst: paiseToRupees(netCnSgst),
    cess: 0,
  });
  sumSheet.addRow({
    section: 'NON-GSTR1-B2B',
    particulars: 'Same-GSTIN Stock Transfers (Rule 55) & Self-Consumption (Excluded from B2B)',
    count: internalRows.length,
    taxable: paiseToRupees(sumP(internalRows, 'source_taxable_paise')),
    igst: 0,
    cgst: 0,
    sgst: 0,
    cess: 0,
  });
  sumSheet.addRow({
    section: 'COMM-DISC-EXCL',
    particulars: 'Commercial Discounts / Rebates without GST adjustment (Excluded from 9B)',
    count: commercialDiscounts.length,
    taxable: paiseToRupees(sumP(commercialDiscounts, 'accounting_value_paise')),
    igst: 0,
    cgst: 0,
    sgst: 0,
    cess: 0,
  });
  styleHeaderRow(sumSheet, 8);
  addMoneyCols(sumSheet, [4, 5, 6, 7, 8]);

  // 2. b2b,sez,de sheet (Official GSTR-1 Table 4A/4B/6B/6C format)
  const b2bSheet = wb.addWorksheet('b2b,sez,de');
  b2bSheet.columns = [
    { header: 'GSTIN/UIN of Recipient', key: 'ctin', width: 19 },
    { header: 'Receiver Name', key: 'cname', width: 28 },
    { header: 'Invoice Number', key: 'inum', width: 20 },
    { header: 'Invoice date', key: 'idt', width: 13 },
    { header: 'Invoice Value', key: 'val', width: 16 },
    { header: 'Place Of Supply', key: 'pos', width: 16 },
    { header: 'Reverse Charge', key: 'rchrg', width: 14 },
    { header: 'Applicable % of Tax Rate', key: 'app_pct', width: 14 },
    { header: 'Invoice Type', key: 'inv_typ', width: 14 },
    { header: 'E-Commerce GSTIN', key: 'etin', width: 18 },
    { header: 'Rate', key: 'rate', width: 10 },
    { header: 'Taxable Value', key: 'txval', width: 16 },
    { header: 'IGST', key: 'igst', width: 14 },
    { header: 'CGST', key: 'cgst', width: 14 },
    { header: 'SGST', key: 'sgst', width: 14 },
    { header: 'Cess Value', key: 'cess', width: 12 },
    { header: 'Supply Tag', key: 'tag', width: 22 },
  ];
  for (const s of b2bRows) {
    const items = itemsByInvoice.get(s.id) || [];
    const ratePct = items.length > 0 ? items[0].gst_rate_bps / 100 : s.source_taxable_paise > 0 ? Math.round(((s.source_igst_paise + s.source_cgst_paise + s.source_sgst_paise) * 100) / s.source_taxable_paise) : 18;
    const invTypeLabel =
      s.customer_category === 'SEZ'
        ? String(s.supply_category || '').includes('SEWOP') ||
          String(s.supply_category || '').toLowerCase().includes('without payment')
          ? 'SEWOP'
          : 'SEWP'
        : s.customer_category === 'Deemed Export'
          ? 'Deemed Export'
          : 'Regular B2B';
    b2bSheet.addRow({
      ctin: s.customer_gstin,
      cname: s.customer_name,
      inum: s.invoice_number,
      idt: s.invoice_date.split('-').reverse().join('-'),
      val: paiseToRupees(s.source_total_paise),
      pos: s.place_of_supply,
      rchrg: 'N',
      app_pct: '',
      inv_typ: invTypeLabel,
      etin: '',
      rate: ratePct,
      txval: paiseToRupees(s.source_taxable_paise),
      igst: paiseToRupees(s.source_igst_paise),
      cgst: paiseToRupees(s.source_cgst_paise),
      sgst: paiseToRupees(s.source_sgst_paise),
      cess: paiseToRupees(s.source_cess_paise),
      tag: s.supply_category || 'B2B',
    });
  }
  for (const st of interStockTransfers) {
    const totalP = st.taxable_paise + st.igst_paise + st.cgst_paise + st.sgst_paise;
    const ratePct = st.taxable_paise > 0 ? Math.round(((st.igst_paise + st.cgst_paise + st.sgst_paise) * 100) / st.taxable_paise) : 18;
    b2bSheet.addRow({
      ctin: st.to_gstin,
      cname: st.to_branch_name,
      inum: st.challan_or_invoice_no,
      idt: st.transfer_date.split('-').reverse().join('-'),
      val: paiseToRupees(totalP),
      pos: String(st.to_gstin || reg.state_code).slice(0, 2),
      rchrg: 'N',
      app_pct: '',
      inv_typ: 'Regular B2B',
      etin: '',
      rate: ratePct,
      txval: paiseToRupees(st.taxable_paise),
      igst: paiseToRupees(st.igst_paise),
      cgst: paiseToRupees(st.cgst_paise),
      sgst: paiseToRupees(st.sgst_paise),
      cess: 0,
      tag: 'Inter-GSTIN Stock Transfer',
    });
  }
  styleHeaderRow(b2bSheet, 17);
  addMoneyCols(b2bSheet, [5, 12, 13, 14, 15, 16]);

  // 3. b2cl sheet
  const b2clSheet = wb.addWorksheet('b2cl');
  b2clSheet.columns = [
    { header: 'Invoice Number', key: 'inum', width: 20 },
    { header: 'Invoice date', key: 'idt', width: 13 },
    { header: 'Invoice Value', key: 'val', width: 16 },
    { header: 'Place Of Supply', key: 'pos', width: 16 },
    { header: 'Applicable % of Tax Rate', key: 'app_pct', width: 14 },
    { header: 'Rate', key: 'rate', width: 10 },
    { header: 'Taxable Value', key: 'txval', width: 16 },
    { header: 'IGST', key: 'igst', width: 14 },
    { header: 'Cess Value', key: 'cess', width: 12 },
  ];
  for (const s of b2clRows) {
    const items = itemsByInvoice.get(s.id) || [];
    const ratePct = items.length > 0 ? items[0].gst_rate_bps / 100 : 18;
    b2clSheet.addRow({
      inum: s.invoice_number,
      idt: s.invoice_date.split('-').reverse().join('-'),
      val: paiseToRupees(s.source_total_paise),
      pos: s.place_of_supply,
      app_pct: '',
      rate: ratePct,
      txval: paiseToRupees(s.source_taxable_paise),
      igst: paiseToRupees(s.source_igst_paise),
      cess: paiseToRupees(s.source_cess_paise),
    });
  }
  styleHeaderRow(b2clSheet, 9);
  addMoneyCols(b2clSheet, [3, 7, 8, 9]);

  // 4. b2cs sheet (aggregated by POS + Rate)
  const b2csSheet = wb.addWorksheet('b2cs');
  b2csSheet.columns = [
    { header: 'Type', key: 'typ', width: 10 },
    { header: 'Place Of Supply', key: 'pos', width: 16 },
    { header: 'Applicable % of Tax Rate', key: 'app_pct', width: 14 },
    { header: 'Rate', key: 'rate', width: 10 },
    { header: 'Taxable Value', key: 'txval', width: 16 },
    { header: 'IGST', key: 'igst', width: 14 },
    { header: 'CGST', key: 'cgst', width: 14 },
    { header: 'SGST', key: 'sgst', width: 14 },
    { header: 'Cess Value', key: 'cess', width: 12 },
  ];
  const b2csAgg = new Map<string, { pos: string; rate: number; txval: number; igst: number; cgst: number; sgst: number; cess: number }>();
  for (const s of b2csRows) {
    const items = itemsByInvoice.get(s.id) || [];
    const rate = items.length > 0 ? items[0].gst_rate_bps / 100 : 18;
    const key = `${s.place_of_supply}:${rate}`;
    const cur = b2csAgg.get(key) || { pos: s.place_of_supply, rate, txval: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
    cur.txval += s.source_taxable_paise;
    cur.igst += s.source_igst_paise;
    cur.cgst += s.source_cgst_paise;
    cur.sgst += s.source_sgst_paise;
    cur.cess += s.source_cess_paise;
    b2csAgg.set(key, cur);
  }
  for (const g of b2csAgg.values()) {
    b2csSheet.addRow({
      typ: 'OE',
      pos: g.pos,
      app_pct: '',
      rate: g.rate,
      txval: paiseToRupees(g.txval),
      igst: paiseToRupees(g.igst),
      cgst: paiseToRupees(g.cgst),
      sgst: paiseToRupees(g.sgst),
      cess: paiseToRupees(g.cess),
    });
  }
  styleHeaderRow(b2csSheet, 9);
  addMoneyCols(b2csSheet, [5, 6, 7, 8, 9]);

  // 5. cdnr sheet (Registered Credit/Debit Notes + GST-adjustable Discounts)
  const cdnrSheet = wb.addWorksheet('cdnr');
  cdnrSheet.columns = [
    { header: 'GSTIN/UIN of Recipient', key: 'ctin', width: 19 },
    { header: 'Receiver Name', key: 'cname', width: 26 },
    { header: 'Note Number', key: 'nt_num', width: 20 },
    { header: 'Note Date', key: 'nt_dt', width: 13 },
    { header: 'Note Type', key: 'ntty', width: 10 },
    { header: 'Place Of Supply', key: 'pos', width: 14 },
    { header: 'Reverse Charge', key: 'rchrg', width: 12 },
    { header: 'Note Supply Type', key: 'nt_sup', width: 16 },
    { header: 'Note Value', key: 'val', width: 16 },
    { header: 'Original Invoice No', key: 'orig_inv', width: 20 },
    { header: 'Rate', key: 'rate', width: 10 },
    { header: 'Taxable Value', key: 'txval', width: 16 },
    { header: 'IGST', key: 'igst', width: 14 },
    { header: 'CGST', key: 'cgst', width: 14 },
    { header: 'SGST', key: 'sgst', width: 14 },
    { header: 'Cess Value', key: 'cess', width: 12 },
    { header: 'Source Register', key: 'src', width: 22 },
  ];
  for (const cn of cns.filter((c) => c.counterparty_gstin)) {
    const totalP = cn.taxable_paise + cn.igst_paise + cn.cgst_paise + cn.sgst_paise + (cn.cess_paise || 0);
    cdnrSheet.addRow({
      ctin: cn.counterparty_gstin,
      cname: cn.counterparty_name,
      nt_num: cn.note_number,
      nt_dt: cn.note_date.split('-').reverse().join('-'),
      ntty: cn.note_type === 'Debit Note' ? 'D' : 'C',
      pos: String(cn.counterparty_gstin).slice(0, 2),
      rchrg: 'N',
      nt_sup: 'Regular',
      val: paiseToRupees(totalP),
      orig_inv: cn.original_invoice_number || '',
      rate: cn.gst_rate_bps ? cn.gst_rate_bps / 100 : 18,
      txval: paiseToRupees(cn.taxable_paise),
      igst: paiseToRupees(cn.igst_paise),
      cgst: paiseToRupees(cn.cgst_paise),
      sgst: paiseToRupees(cn.sgst_paise),
      cess: paiseToRupees(cn.cess_paise || 0),
      src: 'Credit/Debit Note Register',
    });
  }
  for (const d of gstDiscounts.filter((x) => x.customer_gstin)) {
    const totalP = d.gst_adjustable_value_paise + d.igst_paise + d.cgst_paise + d.sgst_paise + (d.cess_paise || 0);
    const taxSum = d.igst_paise + d.cgst_paise + d.sgst_paise;
    const rate = d.gst_adjustable_value_paise > 0 ? Math.round((taxSum * 100) / d.gst_adjustable_value_paise) : 0;
    cdnrSheet.addRow({
      ctin: d.customer_gstin,
      cname: d.customer_name,
      nt_num: d.note_number,
      nt_dt: d.note_date.split('-').reverse().join('-'),
      ntty: 'C',
      pos: String(d.customer_gstin).slice(0, 2),
      rchrg: 'N',
      nt_sup: 'Regular',
      val: paiseToRupees(totalP),
      orig_inv: d.original_invoice_number || '',
      rate,
      txval: paiseToRupees(d.gst_adjustable_value_paise),
      igst: paiseToRupees(d.igst_paise),
      cgst: paiseToRupees(d.cgst_paise),
      sgst: paiseToRupees(d.sgst_paise),
      cess: paiseToRupees(d.cess_paise || 0),
      src: `Discount Register (${d.discount_category})`,
    });
  }
  styleHeaderRow(cdnrSheet, 17);
  addMoneyCols(cdnrSheet, [9, 12, 13, 14, 15, 16]);

  // 6. cdnur sheet (Unregistered Credit/Debit Notes + Unregistered GST-adjustable Discounts)
  const cdnurSheet = wb.addWorksheet('cdnur');
  cdnurSheet.columns = [
    { header: 'UR Type', key: 'ur_typ', width: 12 },
    { header: 'Receiver Name', key: 'cname', width: 26 },
    { header: 'Note Number', key: 'nt_num', width: 20 },
    { header: 'Note Date', key: 'nt_dt', width: 13 },
    { header: 'Note Type', key: 'ntty', width: 10 },
    { header: 'Place Of Supply', key: 'pos', width: 14 },
    { header: 'Note Value', key: 'val', width: 16 },
    { header: 'Taxable Value', key: 'txval', width: 16 },
    { header: 'IGST', key: 'igst', width: 14 },
    { header: 'CGST', key: 'cgst', width: 14 },
    { header: 'SGST', key: 'sgst', width: 14 },
    { header: 'Cess Value', key: 'cess', width: 12 },
  ];
  for (const cn of cns.filter((c) => !c.counterparty_gstin)) {
    const totalP = cn.taxable_paise + cn.igst_paise + cn.cgst_paise + cn.sgst_paise + (cn.cess_paise || 0);
    cdnurSheet.addRow({
      ur_typ: 'B2CL',
      cname: cn.counterparty_name,
      nt_num: cn.note_number,
      nt_dt: cn.note_date.split('-').reverse().join('-'),
      ntty: cn.note_type === 'Debit Note' ? 'D' : 'C',
      pos: reg.state_code,
      val: paiseToRupees(totalP),
      txval: paiseToRupees(cn.taxable_paise),
      igst: paiseToRupees(cn.igst_paise),
      cgst: paiseToRupees(cn.cgst_paise),
      sgst: paiseToRupees(cn.sgst_paise),
      cess: paiseToRupees(cn.cess_paise || 0),
    });
  }
  for (const d of gstDiscounts.filter((x) => !x.customer_gstin)) {
    const totalP = d.gst_adjustable_value_paise + d.igst_paise + d.cgst_paise + d.sgst_paise + (d.cess_paise || 0);
    cdnurSheet.addRow({
      ur_typ: 'B2CL',
      cname: d.customer_name,
      nt_num: d.note_number,
      nt_dt: d.note_date.split('-').reverse().join('-'),
      ntty: 'C',
      pos: reg.state_code,
      val: paiseToRupees(totalP),
      txval: paiseToRupees(d.gst_adjustable_value_paise),
      igst: paiseToRupees(d.igst_paise),
      cgst: paiseToRupees(d.cgst_paise),
      sgst: paiseToRupees(d.sgst_paise),
      cess: paiseToRupees(d.cess_paise || 0),
    });
  }
  styleHeaderRow(cdnurSheet, 12);
  addMoneyCols(cdnurSheet, [7, 8, 9, 10, 11, 12]);

  // 7. hsn sheet (Table 12 B2B/B2C split, excluding self-consumption & same-GSTIN stock transfers)
  const hsnSheet = wb.addWorksheet('hsn');
  hsnSheet.columns = [
    { header: 'HSN', key: 'hsn', width: 12 },
    { header: 'Description', key: 'desc', width: 32 },
    { header: 'UQC', key: 'uqc', width: 10 },
    { header: 'Supply Type (B2B/B2C)', key: 'split', width: 16 },
    { header: 'Total Quantity', key: 'qty', width: 14 },
    { header: 'Total Value', key: 'val', width: 16 },
    { header: 'Rate', key: 'rate', width: 10 },
    { header: 'Taxable Value', key: 'txval', width: 16 },
    { header: 'Integrated Tax Amount', key: 'igst', width: 18 },
    { header: 'Central Tax Amount', key: 'cgst', width: 18 },
    { header: 'State/UT Tax Amount', key: 'sgst', width: 18 },
    { header: 'Cess Amount', key: 'cess', width: 14 },
  ];
  const hsnAgg = db
    .prepare(
      `SELECT si.hsn_code, MAX(COALESCE(hm.description, si.product_description)) as desc_text, si.uqc,
              s.customer_category, MAX(si.gst_rate_bps) as rt_bps,
              SUM(si.quantity_milli) as qty_milli, SUM(si.taxable_paise) as txval,
              SUM(si.source_igst_paise) as igst, SUM(si.source_cgst_paise) as cgst,
              SUM(si.source_sgst_paise) as sgst, SUM(si.source_cess_paise) as cess
       FROM sales_items si
       JOIN sales_invoices s ON s.id = si.sales_invoice_id
       LEFT JOIN hsn_master hm ON hm.hsn_code = si.hsn_code
       WHERE s.gst_registration_id = ? AND s.return_period = ? AND s.is_cancelled = 0
         AND s.customer_category NOT IN ('Self Consumption', 'Stock Transfer (Same GSTIN)')
         AND COALESCE(s.supply_category, '') NOT IN ('Self Consumption', 'Intra-GSTIN Stock Transfer')
         AND (s.customer_gstin IS NULL OR UPPER(s.customer_gstin) != UPPER(?))
       GROUP BY si.hsn_code, si.uqc, s.customer_category`
    )
    .all(reg.id, returnPeriod, reg.gstin) as any[];
  for (const h of hsnAgg) {
    const tot = h.txval + h.igst + h.cgst + h.sgst + h.cess;
    hsnSheet.addRow({
      hsn: h.hsn_code,
      desc: h.desc_text,
      uqc: h.uqc,
      split: h.customer_category,
      qty: Number((h.qty_milli / 1000).toFixed(3)),
      val: paiseToRupees(tot),
      rate: h.rt_bps / 100,
      txval: paiseToRupees(h.txval),
      igst: paiseToRupees(h.igst),
      cgst: paiseToRupees(h.cgst),
      sgst: paiseToRupees(h.sgst),
      cess: paiseToRupees(h.cess),
    });
  }
  styleHeaderRow(hsnSheet, 12);
  addMoneyCols(hsnSheet, [6, 8, 9, 10, 11, 12]);

  // 8. docs sheet (Table 13)
  const docsSheet = wb.addWorksheet('docs');
  docsSheet.columns = [
    { header: 'Nature of Document', key: 'nature', width: 42 },
    { header: 'Sr. No. From', key: 'from', width: 22 },
    { header: 'Sr. No. To', key: 'to', width: 22 },
    { header: 'Total Number', key: 'total', width: 14 },
    { header: 'Cancelled', key: 'cancelled', width: 12 },
    { header: 'Net Issued', key: 'net', width: 12 },
  ];
  const taxableDocsAll = allSales.filter(
    (s) =>
      s.customer_category !== 'Self Consumption' &&
      s.customer_category !== 'Stock Transfer (Same GSTIN)' &&
      !(s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase())
  );
  const cancelledCount = taxableDocsAll.filter((s) => s.is_cancelled).length;
  docsSheet.addRow({
    nature: 'Invoices for outward supply',
    from: taxableDocsAll[0]?.invoice_number || '-',
    to: taxableDocsAll[taxableDocsAll.length - 1]?.invoice_number || '-',
    total: taxableDocsAll.length,
    cancelled: cancelledCount,
    net: taxableDocsAll.length - cancelledCount,
  });
  const totalCnDocs = cns.length + gstDiscounts.length;
  if (totalCnDocs > 0) {
    const noteNos = [...cns.map((c) => c.note_number), ...gstDiscounts.map((d) => d.note_number)].sort();
    docsSheet.addRow({
      nature: 'Credit Note / GST Discount Note',
      from: noteNos[0],
      to: noteNos[noteNos.length - 1],
      total: totalCnDocs,
      cancelled: 0,
      net: totalCnDocs,
    });
  }
  if (internalRows.length > 0) {
    docsSheet.addRow({
      nature: 'Delivery Challan (Same-GSTIN Stock Transfer / Self-Use)',
      from: internalRows[0]?.invoice_number || '-',
      to: internalRows[internalRows.length - 1]?.invoice_number || '-',
      total: internalRows.length,
      cancelled: 0,
      net: internalRows.length,
    });
  }
  styleHeaderRow(docsSheet, 6);

  // 9. Stock_Transfer_&_Self_Use audit sheet (Same-GSTIN Stock Transfers, Self Consumption & Commercial Discounts)
  const stSheet = wb.addWorksheet('Stock_Transfer_&_Self_Use');
  stSheet.columns = [
    { header: 'Classification', key: 'cls', width: 30 },
    { header: 'Document / Challan No', key: 'doc', width: 22 },
    { header: 'Date', key: 'dt', width: 13 },
    { header: 'Recipient / Branch / Party', key: 'party', width: 28 },
    { header: 'Recipient GSTIN', key: 'gstin', width: 18 },
    { header: 'Taxable / Value (INR)', key: 'val', width: 20 },
    { header: 'GST Paid (INR)', key: 'tax', width: 16 },
    { header: 'GSTR-1 Treatment', key: 'treatment', width: 40 },
  ];
  for (const r of internalRows) {
    stSheet.addRow({
      cls: r.supply_category || r.customer_category,
      doc: r.invoice_number,
      dt: r.invoice_date,
      party: r.customer_name,
      gstin: r.customer_gstin || reg.gstin,
      val: paiseToRupees(r.source_taxable_paise),
      tax: paiseToRupees(r.source_igst_paise + r.source_cgst_paise + r.source_sgst_paise),
      treatment: 'Excluded from B2B Table 4A (Same-GSTIN Non-Taxable Movement)',
    });
  }
  for (const st of allStockTransfers) {
    const isSame = String(st.to_gstin || '').toUpperCase() === String(reg.gstin).toUpperCase();
    if (!isSame && !String(st.reconciliation_status || '').startsWith('Inter-GSTIN')) continue;
    if (isSame && internalRows.some((r) => r.normalized_invoice_number === normalizeInvoiceNumber(st.challan_or_invoice_no))) {
      continue;
    }
    stSheet.addRow({
      cls: isSame ? 'Intra-GSTIN Stock Transfer' : 'Inter-GSTIN Stock Transfer (Sec 25(4))',
      doc: st.challan_or_invoice_no,
      dt: st.transfer_date,
      party: st.to_branch_name,
      gstin: st.to_gstin,
      val: paiseToRupees(st.taxable_paise),
      tax: paiseToRupees(st.igst_paise + st.cgst_paise + st.sgst_paise),
      treatment: isSame ? 'Excluded from B2B (Rule 55 Delivery Challan)' : 'Included in GSTR-1 b2b,sez,de Table 4A',
    });
  }
  for (const cd of commercialDiscounts) {
    stSheet.addRow({
      cls: `Commercial Discount (${cd.discount_category})`,
      doc: cd.note_number,
      dt: cd.note_date,
      party: cd.customer_name,
      gstin: cd.customer_gstin || '-',
      val: paiseToRupees(cd.accounting_value_paise),
      tax: 0,
      treatment: 'Excluded from Table 9B CDNR (Non-GST Commercial Rebate)',
    });
  }
  styleHeaderRow(stSheet, 8);
  addMoneyCols(stSheet, [6, 7]);

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}

export async function generateAllGstinGstr1ExcelFiles(params: {
  returnPeriod: string;
  actorUserId: number;
  actorUsername: string;
  allowDraft?: boolean;
}) {
  const db = getDb();
  const regs = db
    .prepare('SELECT * FROM gst_registrations WHERE is_active = 1 ORDER BY state_code, gstin')
    .all() as any[];

  const results: any[] = [];
  for (const reg of regs) {
    const salesCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?')
        .get(reg.id, params.returnPeriod) as { c: number }
    ).c;
    const discCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM discounts WHERE gst_registration_id = ? AND return_period = ?')
        .get(reg.id, params.returnPeriod) as { c: number }
    ).c;
    const stCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ?')
        .get(reg.id, params.returnPeriod) as { c: number }
    ).c;
    const rpExists = db
      .prepare('SELECT id FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
      .get(reg.id, params.returnPeriod);

    if (salesCount === 0 && discCount === 0 && stCount === 0 && !rpExists) {
      continue;
    }

    db.prepare(
      `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
       VALUES (?, '2026-27', ?, ?, 'Imported')`
    ).run(reg.id, params.returnPeriod, params.returnPeriod);

    runSalesVerification(reg.id, params.returnPeriod, params.actorUserId, params.actorUsername);
    prepareGstr1Return(reg.id, params.returnPeriod, params.actorUserId, params.actorUsername);
    runMandatoryCrossVerification(reg.id, params.returnPeriod, params.actorUserId, params.actorUsername);

    const openCriticalCount = (
      db
        .prepare(
          `SELECT COUNT(*) as c FROM audit_exceptions
           WHERE gst_registration_id = ? AND return_period = ? AND severity = 'Critical'
           AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')`
        )
        .get(reg.id, params.returnPeriod) as { c: number }
    ).c;

    const isDraft = openCriticalCount > 0;
    if (isDraft && params.allowDraft === false) {
      results.push({
        gstinId: reg.id,
        gstin: reg.gstin,
        state_name: reg.state_name,
        isDraft: true,
        openCriticalCount,
        blocked: true,
        filename: null,
        savedOutputPath: null,
      });
      continue;
    }

    const buffer = await buildOfficialGstr1Workbook(reg, params.returnPeriod, isDraft);
    const filename = isDraft
      ? `GSTR1_DRAFT_${reg.gstin}_${params.returnPeriod}.xlsx`
      : `GSTR1_${reg.gstin}_${params.returnPeriod}.xlsx`;
    const safeGstin = path.basename(reg.gstin);
    const safePeriod = path.basename(params.returnPeriod.replace(/[^0-9A-Za-z_-]/g, ''));
    const outDir = path.join(EXPORTS_DIR, safeGstin, safePeriod);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, filename), buffer);
    const savedOutputPath = `${safeGstin}/${safePeriod}/${filename}`;
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

    db.prepare(
      `INSERT INTO export_history (gst_registration_id, return_period, export_category, filename, file_format, file_checksum, schema_validated, exported_by)
       VALUES (?, ?, 'Government', ?, 'xlsx', ?, ?, ?)`
    ).run(reg.id, params.returnPeriod, filename, checksum, isDraft ? 0 : 1, params.actorUserId);

    const { taxableSales, internalRows, cns, gstDiscounts, commercialDiscounts, interStockTransfers } = loadGstr1Dataset(
      db,
      reg,
      params.returnPeriod
    );
    const b2bCount = taxableSales.filter((s) => s.customer_category === 'B2B' || s.customer_category === 'Registered').length + interStockTransfers.length;
    const sameGstinTransferCount = internalRows.filter((r) => r.customer_category === 'Stock Transfer (Same GSTIN)' || r.supply_category === 'Intra-GSTIN Stock Transfer').length;
    const selfConsumptionCount = internalRows.filter((r) => r.customer_category === 'Self Consumption' || r.supply_category === 'Self Consumption').length;
    const cdnrCount = cns.length + gstDiscounts.length;
    const netTaxablePaise =
      taxableSales.reduce((a, s) => a + s.source_taxable_paise, 0) +
      interStockTransfers.reduce((a, s) => a + s.taxable_paise, 0) -
      gstDiscounts.reduce((a, d) => a + d.gst_adjustable_value_paise, 0);
    const netTaxPaise =
      taxableSales.reduce((a, s) => a + s.source_igst_paise + s.source_cgst_paise + s.source_sgst_paise + s.source_cess_paise, 0) +
      interStockTransfers.reduce((a, s) => a + s.igst_paise + s.cgst_paise + s.sgst_paise, 0) -
      gstDiscounts.reduce((a, d) => a + d.igst_paise + d.cgst_paise + d.sgst_paise, 0);

    results.push({
      gstinId: reg.id,
      gstin: reg.gstin,
      state_name: reg.state_name,
      filename,
      savedOutputPath,
      b2bCount,
      b2cCount: taxableSales.filter((s) => s.customer_category === 'B2C').length,
      cdnrCount,
      commercialDiscountCount: commercialDiscounts.length,
      sameGstinTransferCount,
      selfConsumptionCount,
      netTaxablePaise,
      netTaxPaise,
      openCriticalCount,
      isDraft,
      blocked: false,
    });
  }

  logAuditEvent(params.actorUserId, params.actorUsername, 'PREPARE_ALL_GSTR1_EXCEL', 'export_history', params.returnPeriod, null, {
    gstinFilesGenerated: results.length,
  });

  return results;
}

export async function buildGstr1AllZipBuffer(returnPeriod: string, actorUserId: number, actorUsername: string) {
  const files = await generateAllGstinGstr1ExcelFiles({
    returnPeriod,
    actorUserId,
    actorUsername,
    allowDraft: true,
  });
  const zip = new AdmZip();
  for (const f of files) {
    if (!f.savedOutputPath || !f.filename) continue;
    const fullPath = path.resolve(EXPORTS_DIR, f.savedOutputPath);
    if (fullPath.startsWith(path.resolve(EXPORTS_DIR) + path.sep) && fs.existsSync(fullPath)) {
      zip.addFile(f.filename, fs.readFileSync(fullPath));
    }
  }
  return {
    filename: `GSTR1_All_GSTINs_${returnPeriod}.zip`,
    buffer: zip.toBuffer(),
    files,
  };
}

async function buildExcelReport(reportKey: string, reg: any, returnPeriod: string): Promise<Buffer> {
  if (reportKey === 'GSTR1_Official_Excel') {
    return buildOfficialGstr1Workbook(reg, returnPeriod, false);
  }
  const db = getDb();
  const comp = db.prepare('SELECT legal_name FROM companies WHERE id = ?').get(reg.company_id) as { legal_name: string } | undefined;
  const wb = new ExcelJS.Workbook();
  wb.creator = `${comp?.legal_name || 'GST Compliance Manager'} — GST Compliance Suite`;
  wb.created = new Date();

  const inrFmt = '₹ #,##,##0.00';
  const addMoneyCols = (sheet: ExcelJS.Worksheet, indices: number[]) => {
    for (const idx of indices) {
      sheet.getColumn(idx).numFmt = inrFmt;
    }
  };

  if (reportKey === 'Sales_Verification' || reportKey === 'GST_Rate_Mismatch') {
    const sheet = wb.addWorksheet('Sales_Verification');
    sheet.columns = [
      { header: 'Invoice No', key: 'invoice_number', width: 22 },
      { header: 'Date', key: 'invoice_date', width: 13 },
      { header: 'Supply Category', key: 'supply_category', width: 24 },
      { header: 'Customer GSTIN', key: 'customer_gstin', width: 18 },
      { header: 'Customer Name', key: 'customer_name', width: 28 },
      { header: 'POS', key: 'place_of_supply', width: 8 },
      { header: 'Source Taxable (INR)', key: 'src_taxable', width: 20 },
      { header: 'Source Total Tax (INR)', key: 'src_tax', width: 20 },
      { header: 'Calc Total Tax (INR)', key: 'calc_tax', width: 20 },
      { header: 'Tax Variance (INR)', key: 'diff', width: 18 },
      { header: 'IRN Status', key: 'irn_status', width: 15 },
      { header: 'Verification', key: 'verification_status', width: 14 },
      { header: 'Source File / Row', key: 'source_ref', width: 28 },
    ];
    const rows = db
      .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? ORDER BY invoice_date, invoice_number')
      .all(reg.id, returnPeriod) as any[];
    for (const r of rows) {
      const srcTax = r.source_igst_paise + r.source_cgst_paise + r.source_sgst_paise + r.source_cess_paise;
      const calcTax = r.calc_igst_paise + r.calc_cgst_paise + r.calc_sgst_paise + r.calc_cess_paise;
      const diff = srcTax - calcTax;
      if (reportKey === 'GST_Rate_Mismatch' && Math.abs(diff) <= 100) continue;
      const row = sheet.addRow({
        invoice_number: r.invoice_number,
        invoice_date: r.invoice_date,
        supply_category: r.supply_category || r.customer_category,
        customer_gstin: r.customer_gstin || 'B2C',
        customer_name: r.customer_name,
        place_of_supply: r.place_of_supply,
        src_taxable: paiseToRupees(r.source_taxable_paise),
        src_tax: paiseToRupees(srcTax),
        calc_tax: paiseToRupees(calcTax),
        diff: paiseToRupees(diff),
        irn_status: r.irn_status,
        verification_status: r.verification_status,
        source_ref: `${r.source_filename || 'Manual'} #${r.source_row_number || '-'}`,
      });
      if (Math.abs(diff) > 100) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      }
    }
    styleHeaderRow(sheet, 13);
    addMoneyCols(sheet, [7, 8, 9, 10]);
  } else if (reportKey === 'GSTR2B_Reconciliation' || reportKey === 'Missing_Invoices') {
    const portalRows = db
      .prepare(
        `SELECT g.*, p.invoice_number as book_inv_no, p.invoice_date as book_inv_dt,
                p.source_taxable_paise as book_taxable_paise, p.source_igst_paise as book_igst_paise,
                p.source_cgst_paise as book_cgst_paise, p.source_sgst_paise as book_sgst_paise,
                p.source_cess_paise as book_cess_paise, p.expense_category as book_expense_cat
         FROM gstr2b_records g
         LEFT JOIN purchase_invoices p ON p.id = g.matched_purchase_id
         WHERE g.gst_registration_id = ? AND g.return_period = ?
         ORDER BY g.supplier_gstin, g.invoice_date, g.invoice_number`
      )
      .all(reg.id, returnPeriod) as any[];
    const bookRows = db
      .prepare(
        `SELECT p.*, g.invoice_number as portal_inv_no, g.invoice_date as portal_inv_dt,
                g.taxable_paise as portal_taxable_paise,
                (COALESCE(g.igst_paise,0)+COALESCE(g.cgst_paise,0)+COALESCE(g.sgst_paise,0)+COALESCE(g.cess_paise,0)) as portal_tax_paise
         FROM purchase_invoices p
         LEFT JOIN gstr2b_records g ON g.id = p.matched_gstr2b_id
         WHERE p.gst_registration_id = ? AND p.return_period = ?
         ORDER BY p.supplier_gstin, p.invoice_date, p.invoice_number`
      )
      .all(reg.id, returnPeriod) as any[];

    const matchedSet = new Set([
      'Fully Matched',
      'Matched (Within Tolerance)',
      'Partially Matched (Normalized Inv)',
      'Matched via Value & Date (Verify Inv No)',
      'Manually Approved Match',
    ]);
    const matchedPortal = portalRows.filter((r) => matchedSet.has(r.match_status || ''));
    const discrepancyPortal = portalRows.filter(
      (r) => !matchedSet.has(r.match_status || '') && !['Probable Match (Review Required)', 'Missing in Purchase Register', 'Pending'].includes(r.match_status || '')
    );
    const probablePortal = portalRows.filter((r) => r.match_status === 'Probable Match (Review Required)');
    const missingInBooks = portalRows.filter((r) => r.match_status === 'Missing in Purchase Register');
    const missingIn2B = bookRows.filter((p) => !p.is_rcm_applicable && !p.matched_gstr2b_id);

    const sumField = (arr: any[], fn: (x: any) => number) => paiseToRupees(arr.reduce((a, x) => a + fn(x), 0));
    const pTax = (r: any) => Number(r.igst_paise || 0) + Number(r.cgst_paise || 0) + Number(r.sgst_paise || 0) + Number(r.cess_paise || 0);
    const bTax = (p: any) => Number(p.source_igst_paise || 0) + Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0) + Number(p.source_cess_paise || 0);

    // Sheet 1: Summary
    const sumSheet = wb.addWorksheet('Summary');
    sumSheet.columns = [
      { header: 'Verification Direction', key: 'dir', width: 26 },
      { header: 'Category / Problem Bucket', key: 'cat', width: 44 },
      { header: 'Invoice Count', key: 'cnt', width: 14 },
      { header: 'Taxable Value (INR)', key: 'taxable', width: 22 },
      { header: 'Total GST Tax (INR)', key: 'tax', width: 22 },
    ];
    sumSheet.addRow({ dir: 'Official Portal', cat: 'Total GSTR-2B Uploaded Records', cnt: portalRows.length, taxable: sumField(portalRows, (x) => Number(x.taxable_paise || 0)), tax: sumField(portalRows, pTax) });
    sumSheet.addRow({ dir: 'Purchase Books', cat: 'Total Purchase Register Invoices', cnt: bookRows.length, taxable: sumField(bookRows, (x) => Number(x.source_taxable_paise || 0)), tax: sumField(bookRows, bTax) });
    sumSheet.addRow({ dir: 'Bidirectional Match', cat: 'Matched (Exact / Tolerance / Normalized Inv)', cnt: matchedPortal.length, taxable: sumField(matchedPortal, (x) => Number(x.taxable_paise || 0)), tax: sumField(matchedPortal, pTax) });
    sumSheet.addRow({ dir: 'Problem Bucket', cat: 'Value / GST Head / Date Discrepancies', cnt: discrepancyPortal.length, taxable: sumField(discrepancyPortal, (x) => Number(x.taxable_paise || 0)), tax: sumField(discrepancyPortal, pTax) });
    sumSheet.addRow({ dir: 'Review Needed', cat: 'Probable Matches Requiring Manual Confirmation', cnt: probablePortal.length, taxable: sumField(probablePortal, (x) => Number(x.taxable_paise || 0)), tax: sumField(probablePortal, pTax) });
    sumSheet.addRow({ dir: '2B -> Purchase Register', cat: 'Missing in Purchase Register (Unbooked 2B Invoices)', cnt: missingInBooks.length, taxable: sumField(missingInBooks, (x) => Number(x.taxable_paise || 0)), tax: sumField(missingInBooks, pTax) });
    sumSheet.addRow({ dir: 'Purchase Register -> 2B', cat: 'Missing in GSTR-2B (ITC Held u/s 16(2)(aa))', cnt: missingIn2B.length, taxable: sumField(missingIn2B, (x) => Number(x.source_taxable_paise || 0)), tax: sumField(missingIn2B, bTax) });
    styleHeaderRow(sumSheet, 5);
    addMoneyCols(sumSheet, [4, 5]);

    // Sheet 2: Problem_&_Discrepancy_Diagnosis
    const probSheet = wb.addWorksheet('Problem_&_Discrepancy_Diagnosis');
    probSheet.columns = [
      { header: 'Direction / Source', key: 'dir', width: 24 },
      { header: 'Supplier GSTIN', key: 'gstin', width: 18 },
      { header: 'Supplier Name', key: 'name', width: 26 },
      { header: '2B Invoice No / Date', key: 'inv2b', width: 24 },
      { header: 'Book Invoice No / Date', key: 'invbk', width: 24 },
      { header: 'Problem Category', key: 'pcat', width: 28 },
      { header: 'Taxable Diff (Books - 2B)', key: 'tdiff', width: 22 },
      { header: 'GST Tax Diff (Books - 2B)', key: 'xdiff', width: 22 },
      { header: 'Where Problem Occurred & Recommended Action', key: 'summary', width: 64 },
    ];
    for (const r of portalRows.filter((x) => !matchedSet.has(x.match_status || ''))) {
      const row = probSheet.addRow({
        dir: r.match_status === 'Missing in Purchase Register' ? 'GSTR-2B -> Books' : '2B vs Books Mismatch',
        gstin: r.supplier_gstin,
        name: r.supplier_name,
        inv2b: `${r.invoice_number} (${r.invoice_date})`,
        invbk: r.book_inv_no ? `${r.book_inv_no} (${r.book_inv_dt})` : 'NOT IN BOOKS',
        pcat: r.problem_category || r.match_status,
        tdiff: paiseToRupees(r.taxable_diff_paise || -Number(r.taxable_paise || 0)),
        xdiff: paiseToRupees(r.tax_diff_paise || -pTax(r)),
        summary: r.problem_summary || r.match_status,
      });
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
    }
    for (const p of missingIn2B) {
      const row = probSheet.addRow({
        dir: 'Purchase Register -> 2B',
        gstin: p.supplier_gstin || 'MISSING',
        name: p.supplier_name,
        inv2b: 'MISSING IN 2B',
        invbk: `${p.invoice_number} (${p.invoice_date})`,
        pcat: 'Missing in GSTR-2B',
        tdiff: paiseToRupees(p.source_taxable_paise || 0),
        xdiff: paiseToRupees(bTax(p)),
        summary: p.gstr2b_diff_reason || 'Present in Purchase Register but not reported in Official GSTR-2B (hold ITC u/s 16(2)(aa))',
      });
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
    }
    styleHeaderRow(probSheet, 9);
    addMoneyCols(probSheet, [7, 8]);

    // Sheet 3: GSTR2B_to_Books
    const sheet2b = wb.addWorksheet('GSTR2B_to_Books');
    sheet2b.columns = [
      { header: 'Supplier GSTIN', key: 'supplier_gstin', width: 18 },
      { header: 'Supplier Name', key: 'supplier_name', width: 26 },
      { header: '2B Invoice No', key: 'invoice_number', width: 20 },
      { header: '2B Date', key: 'invoice_date', width: 13 },
      { header: 'Book Invoice No', key: 'book_inv', width: 20 },
      { header: 'Book Date', key: 'book_dt', width: 13 },
      { header: '2B Taxable (INR)', key: 'taxable', width: 18 },
      { header: 'Book Taxable (INR)', key: 'btaxable', width: 18 },
      { header: 'Taxable Diff (INR)', key: 'taxable_diff', width: 18 },
      { header: '2B Tax (INR)', key: 'tax', width: 16 },
      { header: 'Book Tax (INR)', key: 'btax', width: 16 },
      { header: 'Tax Diff (INR)', key: 'tax_diff', width: 16 },
      { header: 'Portal ITC', key: 'portal_itc', width: 12 },
      { header: 'Stage', key: 'match_stage', width: 20 },
      { header: 'Status', key: 'match_status', width: 28 },
      { header: 'Problem Summary', key: 'problem_summary', width: 50 },
    ];
    for (const r of portalRows) {
      if (reportKey === 'Missing_Invoices' && matchedSet.has(r.match_status || '')) continue;
      const bT = Number(r.book_igst_paise || 0) + Number(r.book_cgst_paise || 0) + Number(r.book_sgst_paise || 0) + Number(r.book_cess_paise || 0);
      const row = sheet2b.addRow({
        supplier_gstin: r.supplier_gstin,
        supplier_name: r.supplier_name,
        invoice_number: r.invoice_number,
        invoice_date: r.invoice_date,
        book_inv: r.book_inv_no || '-',
        book_dt: r.book_inv_dt || '-',
        taxable: paiseToRupees(r.taxable_paise),
        btaxable: r.book_taxable_paise != null ? paiseToRupees(r.book_taxable_paise) : 0,
        taxable_diff: paiseToRupees(r.taxable_diff_paise),
        tax: paiseToRupees(pTax(r)),
        btax: paiseToRupees(bT),
        tax_diff: paiseToRupees(r.tax_diff_paise),
        portal_itc: r.itc_availability_portal || 'Yes',
        match_stage: r.match_stage || '-',
        match_status: r.match_status,
        problem_summary: r.problem_summary || '-',
      });
      if (!matchedSet.has(r.match_status || '')) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
      }
    }
    styleHeaderRow(sheet2b, 16);
    addMoneyCols(sheet2b, [7, 8, 9, 10, 11, 12]);

    // Sheet 4: Books_to_GSTR2B_Status
    const sheetBk = wb.addWorksheet('Books_to_GSTR2B_Status');
    sheetBk.columns = [
      { header: 'Supplier GSTIN', key: 'gstin', width: 18 },
      { header: 'Supplier Name', key: 'name', width: 26 },
      { header: 'Book Invoice No', key: 'inv', width: 20 },
      { header: 'Book Date', key: 'dt', width: 13 },
      { header: 'Expense Category', key: 'cat', width: 20 },
      { header: 'Book Taxable (INR)', key: 'btaxable', width: 18 },
      { header: 'Book Tax (INR)', key: 'btax', width: 16 },
      { header: 'Portal 2B Invoice No', key: 'pinv', width: 20 },
      { header: 'Portal 2B Taxable (INR)', key: 'ptaxable', width: 18 },
      { header: 'Portal 2B Tax (INR)', key: 'ptax', width: 16 },
      { header: '2B Match Status', key: 'mstatus', width: 28 },
      { header: 'ITC Eligibility Status', key: 'itc', width: 24 },
      { header: 'Diagnosis / Difference Reason', key: 'reason', width: 52 },
    ];
    for (const p of bookRows) {
      if (reportKey === 'Missing_Invoices' && p.matched_gstr2b_id) continue;
      const row = sheetBk.addRow({
        gstin: p.supplier_gstin || 'MISSING',
        name: p.supplier_name,
        inv: p.invoice_number,
        dt: p.invoice_date,
        cat: p.expense_category,
        btaxable: paiseToRupees(p.source_taxable_paise),
        btax: paiseToRupees(bTax(p)),
        pinv: p.portal_inv_no || '-',
        ptaxable: p.portal_taxable_paise != null ? paiseToRupees(p.portal_taxable_paise) : 0,
        ptax: paiseToRupees(p.portal_tax_paise || 0),
        mstatus: p.gstr2b_match_status || 'Pending 2B Check',
        itc: p.itc_eligibility_status || 'Pending Verification',
        reason: p.gstr2b_diff_reason || p.verification_notes || '-',
      });
      if (!p.is_rcm_applicable && !p.matched_gstr2b_id) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      }
    }
    styleHeaderRow(sheetBk, 13);
    addMoneyCols(sheetBk, [6, 7, 9, 10]);
  } else if (reportKey === 'Purchase_Verification') {
    const pRows = db
      .prepare(
        `SELECT p.*, g.invoice_number as g2b_inv, g.taxable_paise as g2b_taxable_paise
         FROM purchase_invoices p
         LEFT JOIN gstr2b_records g ON g.id = p.matched_gstr2b_id
         WHERE p.gst_registration_id = ? AND p.return_period = ?
         ORDER BY p.invoice_date, p.invoice_number`
      )
      .all(reg.id, returnPeriod) as any[];
    const sumSheet = wb.addWorksheet('Summary');
    sumSheet.columns = [
      { header: 'Purchase Audit Metric', key: 'metric', width: 44 },
      { header: 'Count', key: 'cnt', width: 14 },
      { header: 'Value / Tax (INR)', key: 'val', width: 22 },
    ];
    sumSheet.addRow({
      metric: 'Total Purchase Register Invoices',
      cnt: pRows.length,
      val: paiseToRupees(pRows.reduce((a, r) => a + Number(r.source_taxable_paise || 0), 0)),
    });
    sumSheet.addRow({
      metric: 'Verified (Passed All Statutory Purchase Checks)',
      cnt: pRows.filter((r) => r.verification_status === 'Verified').length,
      val: paiseToRupees(
        pRows.filter((r) => r.verification_status === 'Verified').reduce((a, r) => a + Number(r.source_taxable_paise || 0), 0)
      ),
    });
    sumSheet.addRow({
      metric: 'Purchase Exceptions Flagged',
      cnt: pRows.filter((r) => r.verification_status === 'Exception').length,
      val: paiseToRupees(
        pRows.filter((r) => r.verification_status === 'Exception').reduce((a, r) => a + Number(r.source_taxable_paise || 0), 0)
      ),
    });
    sumSheet.addRow({
      metric: 'Missing in GSTR-2B (Non-RCM Held u/s 16(2)(aa))',
      cnt: pRows.filter((r) => !r.is_rcm_applicable && r.gstr2b_match_status === 'Missing in GSTR-2B').length,
      val: paiseToRupees(
        pRows
          .filter((r) => !r.is_rcm_applicable && r.gstr2b_match_status === 'Missing in GSTR-2B')
          .reduce((a, r) => a + Number(r.source_igst_paise || 0) + Number(r.source_cgst_paise || 0) + Number(r.source_sgst_paise || 0), 0)
      ),
    });
    sumSheet.addRow({
      metric: 'Sec 17(5) Blocked Credit Invoices',
      cnt: pRows.filter((r) => r.sec17_5_blocked_flag === 1).length,
      val: paiseToRupees(
        pRows
          .filter((r) => r.sec17_5_blocked_flag === 1)
          .reduce((a, r) => a + Number(r.source_igst_paise || 0) + Number(r.source_cgst_paise || 0) + Number(r.source_sgst_paise || 0), 0)
      ),
    });
    sumSheet.addRow({
      metric: 'Reverse Charge (RCM) Supplies u/s 9(3)/9(4)',
      cnt: pRows.filter((r) => r.is_rcm_applicable === 1).length,
      val: paiseToRupees(pRows.filter((r) => r.is_rcm_applicable === 1).reduce((a, r) => a + Number(r.source_taxable_paise || 0), 0)),
    });
    styleHeaderRow(sumSheet, 3);
    addMoneyCols(sumSheet, [3]);

    const pSheet = wb.addWorksheet('Purchase_Verification_Audit');
    pSheet.columns = [
      { header: 'Invoice No', key: 'inv', width: 20 },
      { header: 'Date', key: 'dt', width: 13 },
      { header: 'Supplier GSTIN', key: 'gstin', width: 18 },
      { header: 'Supplier Name', key: 'name', width: 26 },
      { header: 'Expense Category', key: 'cat', width: 20 },
      { header: 'Taxable (INR)', key: 'taxable', width: 16 },
      { header: 'IGST (INR)', key: 'igst', width: 14 },
      { header: 'CGST (INR)', key: 'cgst', width: 14 },
      { header: 'SGST (INR)', key: 'sgst', width: 14 },
      { header: 'RCM', key: 'rcm', width: 8 },
      { header: 'Sec 17(5)', key: 'blk', width: 11 },
      { header: 'Purchase Audit Status', key: 'vstatus', width: 18 },
      { header: 'GSTR-2B Status', key: 'g2bstatus', width: 26 },
      { header: 'ITC Eligibility', key: 'itc', width: 22 },
      { header: 'Where Problem Occurred / Audit Notes', key: 'notes', width: 62 },
    ];
    for (const p of pRows) {
      const row = pSheet.addRow({
        inv: p.invoice_number,
        dt: p.invoice_date,
        gstin: p.supplier_gstin || 'MISSING',
        name: p.supplier_name,
        cat: p.expense_category,
        taxable: paiseToRupees(p.source_taxable_paise),
        igst: paiseToRupees(p.source_igst_paise),
        cgst: paiseToRupees(p.source_cgst_paise),
        sgst: paiseToRupees(p.source_sgst_paise),
        rcm: p.is_rcm_applicable ? 'Yes' : 'No',
        blk: p.sec17_5_blocked_flag ? 'Blocked' : 'No',
        vstatus: p.verification_status || 'Pending',
        g2bstatus: p.gstr2b_match_status || 'Pending 2B Check',
        itc: p.itc_eligibility_status || 'Pending Verification',
        notes: [p.verification_notes, p.gstr2b_diff_reason].filter(Boolean).join(' || ') || '-',
      });
      if (p.verification_status === 'Exception' || p.gstr2b_match_status === 'Missing in GSTR-2B') {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      }
    }
    styleHeaderRow(pSheet, 15);
    addMoneyCols(pSheet, [6, 7, 8, 9]);
  } else if (reportKey === 'ITC_Eligibility') {
    const itcRows = db
      .prepare(
        `SELECT i.*, p.invoice_number as p_inv, p.invoice_date as p_dt, p.supplier_gstin as p_gstin, p.supplier_name as p_name, p.gstr2b_match_status
         FROM itc_register i
         LEFT JOIN purchase_invoices p ON p.id = i.purchase_invoice_id
         WHERE i.gst_registration_id = ? AND i.return_period = ?
         ORDER BY i.id`
      )
      .all(reg.id, returnPeriod) as any[];
    const iSheet = wb.addWorksheet('ITC_Eligibility');
    iSheet.columns = [
      { header: 'Invoice No', key: 'inv', width: 20 },
      { header: 'Date', key: 'dt', width: 13 },
      { header: 'Supplier GSTIN', key: 'gstin', width: 18 },
      { header: 'Supplier Name', key: 'name', width: 26 },
      { header: 'ITC Category', key: 'cat', width: 18 },
      { header: 'Eligibility Status', key: 'status', width: 24 },
      { header: 'GSTR-2B Match Status', key: 'mstatus', width: 26 },
      { header: 'IGST (INR)', key: 'igst', width: 15 },
      { header: 'CGST (INR)', key: 'cgst', width: 15 },
      { header: 'SGST (INR)', key: 'sgst', width: 15 },
      { header: 'Cess (INR)', key: 'cess', width: 13 },
      { header: 'Legal Basis', key: 'basis', width: 32 },
    ];
    for (const r of itcRows) {
      iSheet.addRow({
        inv: r.p_inv || '-',
        dt: r.p_dt || '-',
        gstin: r.p_gstin || '-',
        name: r.p_name || '-',
        cat: r.itc_category,
        status: r.eligibility_status,
        mstatus: r.gstr2b_match_status || '-',
        igst: paiseToRupees(r.igst_paise),
        cgst: paiseToRupees(r.cgst_paise),
        sgst: paiseToRupees(r.sgst_paise),
        cess: paiseToRupees(r.cess_paise),
        basis: r.legal_basis || '-',
      });
    }
    styleHeaderRow(iSheet, 12);
    addMoneyCols(iSheet, [8, 9, 10, 11]);
  } else if (reportKey === 'RCM_Verification') {
    const rcmRows = db
      .prepare('SELECT * FROM rcm_register WHERE gst_registration_id = ? AND return_period = ? ORDER BY id')
      .all(reg.id, returnPeriod) as any[];
    const rSheet = wb.addWorksheet('RCM_Verification');
    rSheet.columns = [
      { header: 'Supplier Name', key: 'name', width: 28 },
      { header: 'Supplier GSTIN', key: 'gstin', width: 18 },
      { header: 'Supply Nature', key: 'nature', width: 24 },
      { header: 'Legal Citation', key: 'cite', width: 28 },
      { header: 'Taxable (INR)', key: 'taxable', width: 18 },
      { header: 'IGST Liability (INR)', key: 'igst', width: 16 },
      { header: 'CGST Liability (INR)', key: 'cgst', width: 16 },
      { header: 'SGST Liability (INR)', key: 'sgst', width: 16 },
      { header: 'Verification Status', key: 'status', width: 18 },
    ];
    for (const r of rcmRows) {
      rSheet.addRow({
        name: r.supplier_name,
        gstin: r.supplier_gstin || 'Unregistered',
        nature: r.supply_nature,
        cite: r.rcm_rule_citation,
        taxable: paiseToRupees(r.taxable_paise),
        igst: paiseToRupees(r.igst_liability_paise),
        cgst: paiseToRupees(r.cgst_liability_paise),
        sgst: paiseToRupees(r.sgst_liability_paise),
        status: r.verification_status,
      });
    }
    styleHeaderRow(rSheet, 9);
    addMoneyCols(rSheet, [5, 6, 7, 8]);
  } else if (reportKey === 'Audit_Exception_Register') {
    const sheet = wb.addWorksheet('Audit_Exceptions');
    sheet.columns = [
      { header: 'Exception ID', key: 'exception_code', width: 22 },
      { header: 'Category', key: 'audit_category', width: 20 },
      { header: 'Severity', key: 'severity', width: 12 },
      { header: 'Invoice No', key: 'invoice_number', width: 22 },
      { header: 'Party Name', key: 'party_name', width: 26 },
      { header: 'Original (INR)', key: 'orig', width: 18 },
      { header: 'Expected (INR)', key: 'exp', width: 18 },
      { header: 'Difference (INR)', key: 'diff', width: 18 },
      { header: 'Reason', key: 'reason', width: 42 },
      { header: 'Status', key: 'status', width: 20 },
    ];
    const rows = db
      .prepare('SELECT * FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? ORDER BY severity, id')
      .all(reg.id, returnPeriod) as any[];
    for (const r of rows) {
      sheet.addRow({
        exception_code: r.exception_code,
        audit_category: r.audit_category,
        severity: r.severity,
        invoice_number: r.invoice_number,
        party_name: r.party_name,
        orig: paiseToRupees(r.original_value_paise),
        exp: paiseToRupees(r.expected_value_paise),
        diff: paiseToRupees(r.difference_paise),
        reason: r.reason,
        status: r.status,
      });
    }
    styleHeaderRow(sheet, 10);
    addMoneyCols(sheet, [6, 7, 8]);
  } else if (reportKey === 'IRN_EWB_Verification') {
    const einvoices = db
      .prepare('SELECT * FROM einvoice_records WHERE gst_registration_id = ? AND return_period = ? ORDER BY document_date, document_number')
      .all(reg.id, returnPeriod) as any[];
    const ewayBills = db
      .prepare('SELECT * FROM eway_bills WHERE gst_registration_id = ? AND return_period = ? ORDER BY ewb_date, ewb_no')
      .all(reg.id, returnPeriod) as any[];
    const allSales = db
      .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? AND is_cancelled = 0 ORDER BY invoice_date, invoice_number')
      .all(reg.id, returnPeriod) as any[];
    const discounts = db
      .prepare('SELECT * FROM discounts WHERE gst_registration_id = ? AND return_period = ? ORDER BY note_date, note_number')
      .all(reg.id, returnPeriod) as any[];
    const stockTransfers = db
      .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ? ORDER BY transfer_date, challan_or_invoice_no')
      .all(reg.id, returnPeriod) as any[];

    const salesItemHsn = new Map<number, string>();
    const itemRows = db
      .prepare(
        `SELECT si.sales_invoice_id, si.hsn_code FROM sales_items si
         JOIN sales_invoices s ON s.id = si.sales_invoice_id
         WHERE s.gst_registration_id = ? AND s.return_period = ?`
      )
      .all(reg.id, returnPeriod) as any[];
    for (const r of itemRows) {
      if (!salesItemHsn.has(r.sales_invoice_id) && r.hsn_code) salesItemHsn.set(r.sales_invoice_id, String(r.hsn_code));
    }

    const activeIrnKeys = new Set<string>(
      einvoices
        .filter((e) => !String(e.irn_status || '').toLowerCase().includes('cancel'))
        .map((e) => e.normalized_document_number || normalizeInvoiceNumber(e.document_number))
    );
    const activeEwbKeys = new Set<string>(
      ewayBills
        .filter((w) => !['cancelled', 'rejected'].some((k) => String(w.ewb_status || '').toLowerCase().includes(k)))
        .map((w) => w.normalized_document_number || normalizeInvoiceNumber(w.document_number))
    );

    const salesMissingIrn = allSales.filter((s) => {
      const custCat = String(s.customer_category || '');
      const supCat = String(s.supply_category || '');
      if (custCat.includes('Stock Transfer') || custCat === 'Self Consumption' || supCat.includes('Intra-GSTIN') || supCat === 'Self Consumption') return false;
      if (s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase()) return false;
      if (!['B2B', 'Export', 'SEZ', 'Deemed Export', 'Registered'].includes(custCat)) return false;
      const key = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
      return einvoices.length > 0 ? !activeIrnKeys.has(key) : !(activeIrnKeys.has(key) || s.irn);
    });

    const discountsMissingIrn = discounts.filter((d) => {
      if ((d.gst_adjustable_value_paise || 0) <= 0 || d.statutory_status === 'Verified Commercial Only') return false;
      if (!d.customer_gstin || String(d.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase()) return false;
      return !activeIrnKeys.has(normalizeInvoiceNumber(d.note_number));
    });

    const dispatchesMissingEwb: any[] = [];
    if (ewayBills.length > 0) {
      for (const s of allSales) {
        if (s.customer_category === 'Self Consumption' || s.supply_category === 'Self Consumption') continue;
        const hsn = salesItemHsn.get(s.id) || '';
        if (hsn.startsWith('99')) continue;
        const totVal = s.source_total_paise || s.source_taxable_paise;
        if (totVal <= 5000000) continue;
        const key = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
        if (!activeEwbKeys.has(key)) {
          dispatchesMissingEwb.push({
            source: 'Sales Register',
            doc_no: s.invoice_number,
            doc_date: s.invoice_date,
            party: `${s.customer_name || ''} (${s.customer_gstin || 'B2C'})`,
            hsn,
            total_paise: totVal,
            reason: 'Goods dispatch > ₹50,000 missing Active E-Way Bill',
          });
        }
      }
      for (const st of stockTransfers) {
        if (String(st.reconciliation_status || '').startsWith('Self Consumption')) continue;
        if (String(st.hsn_code || '').startsWith('99')) continue;
        const totVal = st.taxable_paise + st.igst_paise + st.cgst_paise + st.sgst_paise;
        if (totVal <= 5000000) continue;
        if (!activeEwbKeys.has(normalizeInvoiceNumber(st.challan_or_invoice_no))) {
          dispatchesMissingEwb.push({
            source: 'Stock Transfer',
            doc_no: st.challan_or_invoice_no,
            doc_date: st.transfer_date,
            party: `${st.to_branch_name || ''} (${st.to_gstin || ''})`,
            hsn: st.hsn_code || '',
            total_paise: totVal,
            reason: 'Stock transfer challan > ₹50,000 missing Active E-Way Bill',
          });
        }
      }
    }

    // Sheet 1: Summary
    const sumSheet = wb.addWorksheet('Summary');
    sumSheet.columns = [
      { header: 'Verification Area', key: 'area', width: 26 },
      { header: 'Metric / Control Check', key: 'metric', width: 46 },
      { header: 'Count', key: 'cnt', width: 14 },
      { header: 'Total Taxable / Value (INR)', key: 'val', width: 24 },
    ];
    const sumTaxable = (arr: any[], field: string) => paiseToRupees(arr.reduce((a, x) => a + Number(x[field] || 0), 0));
    const irnMatchedSales = einvoices.filter((e) => e.reconciliation_status === 'Matched with Sales Register');
    const irnMatchedDisc = einvoices.filter((e) => e.reconciliation_status === 'Matched with Discount / Credit Note');
    const irnIssues = einvoices.filter((e) =>
      !['Matched with Sales Register', 'Matched with Discount / Credit Note', 'Cancelled IRN (Not in Books)'].includes(e.reconciliation_status || '')
    );
    const ewbMatched = ewayBills.filter((w) => String(w.reconciliation_status || '').startsWith('Matched with'));
    const ewbIssues = ewayBills.filter(
      (w) => !String(w.reconciliation_status || '').startsWith('Matched with') && w.reconciliation_status !== 'Cancelled EWB (Not in Books)'
    );

    const summaryRows = [
      { area: 'IRN Portal (IRP)', metric: 'Total IRN Records Uploaded / Recorded', cnt: einvoices.length, val: sumTaxable(einvoices, 'taxable_paise') },
      { area: 'IRN Portal (IRP)', metric: 'Matched with Sales Register', cnt: irnMatchedSales.length, val: sumTaxable(irnMatchedSales, 'taxable_paise') },
      { area: 'IRN Portal (IRP)', metric: 'Matched with Discount / Credit Note Register', cnt: irnMatchedDisc.length, val: sumTaxable(irnMatchedDisc, 'taxable_paise') },
      { area: 'IRN Portal (IRP)', metric: 'Mismatches / Cancelled / Missing in Books', cnt: irnIssues.length, val: sumTaxable(irnIssues, 'taxable_paise') },
      { area: 'Books -> IRN', metric: 'B2B Sales Invoices Missing Active IRN', cnt: salesMissingIrn.length, val: sumTaxable(salesMissingIrn, 'source_taxable_paise') },
      { area: 'Books -> IRN', metric: 'B2B GST Discount / Credit Notes Missing Active IRN', cnt: discountsMissingIrn.length, val: sumTaxable(discountsMissingIrn, 'gst_adjustable_value_paise') },
      { area: 'E-Way Bills', metric: 'Total E-Way Bills Uploaded / Recorded', cnt: ewayBills.length, val: sumTaxable(ewayBills, 'taxable_paise') },
      { area: 'E-Way Bills', metric: 'Matched with Sales, Discounts & Stock Transfers', cnt: ewbMatched.length, val: sumTaxable(ewbMatched, 'taxable_paise') },
      { area: 'E-Way Bills', metric: 'Mismatches / Cancelled / Missing in Books', cnt: ewbIssues.length, val: sumTaxable(ewbIssues, 'taxable_paise') },
      { area: 'Books -> EWB', metric: 'Goods Dispatches & Transfers > ₹50,000 Missing EWB', cnt: dispatchesMissingEwb.length, val: sumTaxable(dispatchesMissingEwb, 'total_paise') },
    ];
    for (const sr of summaryRows) sumSheet.addRow(sr);
    styleHeaderRow(sumSheet, 4);
    addMoneyCols(sumSheet, [4]);

    // Sheet 2: IRN_vs_Sales_Discounts
    const irnSheet = wb.addWorksheet('IRN_vs_Sales_Discounts');
    irnSheet.columns = [
      { header: 'IRN', key: 'irn', width: 34 },
      { header: 'Ack No', key: 'ack_no', width: 18 },
      { header: 'Document No', key: 'document_number', width: 22 },
      { header: 'Type', key: 'document_type', width: 8 },
      { header: 'Doc Date', key: 'document_date', width: 13 },
      { header: 'Buyer GSTIN', key: 'buyer_gstin', width: 18 },
      { header: 'Portal Total Value (Incl. GST) (INR)', key: 'total_value', width: 24 },
      { header: 'Total Value Diff (INR)', key: 'total_diff', width: 20 },
      { header: 'Portal Taxable (INR)', key: 'taxable', width: 18 },
      { header: 'Portal Tax (INR)', key: 'tax', width: 16 },
      { header: 'Taxable Diff (INR)', key: 'taxable_diff', width: 18 },
      { header: 'Tax Diff (INR)', key: 'tax_diff', width: 16 },
      { header: 'EWB No', key: 'eway_bill_no', width: 16 },
      { header: 'IRP Status', key: 'irn_status', width: 13 },
      { header: 'Verification Status', key: 'reconciliation_status', width: 32 },
      { header: 'Mismatch Reason', key: 'mismatch_reason', width: 44 },
    ];
    for (const e of einvoices) {
      const portalTotalP = (e.total_value_paise || 0) > 0 ? e.total_value_paise : (e.taxable_paise || 0) + (e.tax_paise || 0);
      const row = irnSheet.addRow({
        irn: e.irn,
        ack_no: e.ack_no || '-',
        document_number: e.document_number,
        document_type: e.document_type || 'INV',
        document_date: e.document_date,
        buyer_gstin: e.buyer_gstin || '-',
        total_value: paiseToRupees(portalTotalP),
        total_diff: paiseToRupees(e.total_diff_paise || 0),
        taxable: paiseToRupees(e.taxable_paise),
        tax: paiseToRupees(e.tax_paise),
        taxable_diff: paiseToRupees(e.taxable_diff_paise),
        tax_diff: paiseToRupees(e.tax_diff_paise),
        eway_bill_no: e.eway_bill_no || '-',
        irn_status: e.irn_status,
        reconciliation_status: e.reconciliation_status,
        mismatch_reason: e.mismatch_reason || '-',
      });
      if (!String(e.reconciliation_status || '').startsWith('Matched with')) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      }
    }
    styleHeaderRow(irnSheet, 16);
    addMoneyCols(irnSheet, [7, 8, 9, 10, 11, 12]);

    // Sheet 3: EWB_vs_Sales_Disc_Transfer
    const ewbSheet = wb.addWorksheet('EWB_vs_Sales_Disc_Transfer');
    ewbSheet.columns = [
      { header: 'E-Way Bill No', key: 'ewb_no', width: 18 },
      { header: 'EWB Date', key: 'ewb_date', width: 13 },
      { header: 'Valid Upto', key: 'valid_upto', width: 13 },
      { header: 'Document No', key: 'document_number', width: 22 },
      { header: 'Type', key: 'document_type', width: 8 },
      { header: 'From GSTIN', key: 'from_gstin', width: 18 },
      { header: 'To GSTIN', key: 'to_gstin', width: 18 },
      { header: 'Consignee', key: 'to_party_name', width: 26 },
      { header: 'Taxable Value (INR)', key: 'taxable', width: 18 },
      { header: 'Total Tax (INR)', key: 'tax', width: 16 },
      { header: 'Taxable Diff (INR)', key: 'taxable_diff', width: 18 },
      { header: 'Vehicle No', key: 'vehicle_no', width: 15 },
      { header: 'Linked IRN', key: 'linked_irn', width: 24 },
      { header: 'Portal Status', key: 'ewb_status', width: 13 },
      { header: 'Verification Status', key: 'reconciliation_status', width: 32 },
      { header: 'Mismatch Reason', key: 'mismatch_reason', width: 44 },
    ];
    for (const w of ewayBills) {
      const row = ewbSheet.addRow({
        ewb_no: w.ewb_no,
        ewb_date: w.ewb_date,
        valid_upto: w.valid_upto || '-',
        document_number: w.document_number,
        document_type: w.document_type || 'INV',
        from_gstin: w.from_gstin,
        to_gstin: w.to_gstin || '-',
        to_party_name: w.to_party_name || '-',
        taxable: paiseToRupees(w.taxable_paise),
        tax: paiseToRupees((w.igst_paise || 0) + (w.cgst_paise || 0) + (w.sgst_paise || 0) + (w.cess_paise || 0)),
        taxable_diff: paiseToRupees(w.taxable_diff_paise),
        vehicle_no: w.vehicle_no || '-',
        linked_irn: w.linked_irn || '-',
        ewb_status: w.ewb_status,
        reconciliation_status: w.reconciliation_status,
        mismatch_reason: w.mismatch_reason || '-',
      });
      if (!String(w.reconciliation_status || '').startsWith('Matched with')) {
        row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
      }
    }
    styleHeaderRow(ewbSheet, 16);
    addMoneyCols(ewbSheet, [9, 10, 11]);

    // Sheet 4: Books_Missing_IRN_or_EWB
    const missSheet = wb.addWorksheet('Books_Missing_IRN_or_EWB');
    missSheet.columns = [
      { header: 'Missing Requirement', key: 'req', width: 24 },
      { header: 'Source Register', key: 'source', width: 22 },
      { header: 'Document No', key: 'doc_no', width: 22 },
      { header: 'Date', key: 'doc_date', width: 13 },
      { header: 'Party / GSTIN', key: 'party', width: 34 },
      { header: 'HSN', key: 'hsn', width: 12 },
      { header: 'Value (INR)', key: 'val', width: 18 },
      { header: 'Action Required', key: 'reason', width: 46 },
    ];
    for (const s of salesMissingIrn) {
      missSheet.addRow({
        req: 'Missing Active IRN',
        source: 'Sales Register',
        doc_no: s.invoice_number,
        doc_date: s.invoice_date,
        party: `${s.customer_name || ''} (${s.customer_gstin || ''})`,
        hsn: salesItemHsn.get(s.id) || '-',
        val: paiseToRupees(s.source_taxable_paise),
        reason: 'B2B/Export invoice missing Active IRN in IRP portal details',
      });
    }
    for (const d of discountsMissingIrn) {
      missSheet.addRow({
        req: 'Missing Active IRN (CRN)',
        source: 'Discount Register',
        doc_no: d.note_number,
        doc_date: d.note_date,
        party: `${d.customer_name || ''} (${d.customer_gstin || ''})`,
        hsn: '-',
        val: paiseToRupees(d.gst_adjustable_value_paise),
        reason: 'B2B GST Credit Note missing Active IRN on IRP or mark Commercial Only',
      });
    }
    for (const x of dispatchesMissingEwb) {
      missSheet.addRow({
        req: 'Missing Active E-Way Bill',
        source: x.source,
        doc_no: x.doc_no,
        doc_date: x.doc_date,
        party: x.party,
        hsn: x.hsn || '-',
        val: paiseToRupees(x.total_paise),
        reason: x.reason,
      });
    }
    styleHeaderRow(missSheet, 8);
    addMoneyCols(missSheet, [7]);
  } else if (reportKey === 'GSTR6_ISD_Return') {
    const inwardRows = db
      .prepare(
        `SELECT * FROM isd_inward_services
         WHERE isd_gst_registration_id = ? AND return_period = ?
         ORDER BY invoice_date, invoice_number`
      )
      .all(reg.id, returnPeriod) as any[];
    const distRows = db
      .prepare(
        `SELECT d.*, rg.gstin as recipient_gstin, rg.state_name as recipient_state_name,
                s.vendor_gstin, s.vendor_name, s.invoice_number as source_invoice_number, s.sac_code
         FROM isd_distributions d
         JOIN gst_registrations rg ON rg.id = d.recipient_gst_registration_id
         JOIN isd_inward_services s ON s.id = d.isd_inward_service_id
         WHERE d.isd_gst_registration_id = ? AND d.return_period = ?
         ORDER BY d.isd_document_no`
      )
      .all(reg.id, returnPeriod) as any[];
    const receivedRows = db
      .prepare(
        `SELECT d.*, ig.gstin as isd_gstin, ig.state_name as isd_state_name,
                s.vendor_gstin, s.vendor_name, s.invoice_number as source_invoice_number, s.sac_code
         FROM isd_distributions d
         JOIN gst_registrations ig ON ig.id = d.isd_gst_registration_id
         JOIN isd_inward_services s ON s.id = d.isd_inward_service_id
         WHERE d.recipient_gst_registration_id = ? AND d.return_period = ?
         ORDER BY d.isd_document_no`
      )
      .all(reg.id, returnPeriod) as any[];

    const sumP = (arr: any[], f: string) => arr.reduce((a, x) => a + Number(x[f] || 0), 0);
    const eligDist = distRows.filter((d) => d.eligibility_status === 'Eligible');
    const ineligDist = distRows.filter((d) => d.eligibility_status !== 'Eligible');

    const sumSheet = wb.addWorksheet('Summary');
    sumSheet.columns = [
      { header: 'GSTR-6 Table', key: 'tbl', width: 24 },
      { header: 'Statutory Particulars (CGST Sec 20 & Rule 39)', key: 'desc', width: 48 },
      { header: 'Docs', key: 'cnt', width: 10 },
      { header: 'IGST (INR)', key: 'igst', width: 18 },
      { header: 'CGST (INR)', key: 'cgst', width: 18 },
      { header: 'SGST (INR)', key: 'sgst', width: 18 },
      { header: 'Cess (INR)', key: 'cess', width: 16 },
    ];
    sumSheet.addRow({
      tbl: 'HEADER',
      desc: `${comp?.legal_name || 'Organization'} | GSTIN: ${reg.gstin} (${reg.state_name}) | Period: ${returnPeriod}`,
      cnt: 0,
      igst: 0,
      cgst: 0,
      sgst: 0,
      cess: 0,
    });
    sumSheet.addRow({
      tbl: 'Table 3',
      desc: 'Input tax credit received for distribution (Common Inward Services)',
      cnt: inwardRows.length,
      igst: paiseToRupees(sumP(inwardRows, 'igst_paise')),
      cgst: paiseToRupees(sumP(inwardRows, 'cgst_paise')),
      sgst: paiseToRupees(sumP(inwardRows, 'sgst_paise')),
      cess: paiseToRupees(sumP(inwardRows, 'cess_paise')),
    });
    sumSheet.addRow({
      tbl: 'Table 5',
      desc: 'Distribution of Eligible input tax credit u/s 20 & Rule 39',
      cnt: eligDist.length,
      igst: paiseToRupees(sumP(eligDist, 'distributed_igst_paise')),
      cgst: paiseToRupees(sumP(eligDist, 'distributed_cgst_paise')),
      sgst: paiseToRupees(sumP(eligDist, 'distributed_sgst_paise')),
      cess: paiseToRupees(sumP(eligDist, 'distributed_cess_paise')),
    });
    sumSheet.addRow({
      tbl: 'Table 8',
      desc: 'Distribution of Ineligible / Sec 17(5) Blocked Credit',
      cnt: ineligDist.length,
      igst: paiseToRupees(sumP(ineligDist, 'distributed_igst_paise')),
      cgst: paiseToRupees(sumP(ineligDist, 'distributed_cgst_paise')),
      sgst: paiseToRupees(sumP(ineligDist, 'distributed_sgst_paise')),
      cess: paiseToRupees(sumP(ineligDist, 'distributed_cess_paise')),
    });
    sumSheet.addRow({
      tbl: 'GSTR-6A / 3B 4(A)(4)',
      desc: 'Inward ISD credits received by this GSTIN as recipient unit',
      cnt: receivedRows.length,
      igst: paiseToRupees(sumP(receivedRows, 'distributed_igst_paise')),
      cgst: paiseToRupees(sumP(receivedRows, 'distributed_cgst_paise')),
      sgst: paiseToRupees(sumP(receivedRows, 'distributed_sgst_paise')),
      cess: paiseToRupees(sumP(receivedRows, 'distributed_cess_paise')),
    });
    styleHeaderRow(sumSheet, 7);
    addMoneyCols(sumSheet, [4, 5, 6, 7]);

    const t3Sheet = wb.addWorksheet('Table3_Inward_Services');
    t3Sheet.columns = [
      { header: 'Vendor GSTIN', key: 'vgstin', width: 19 },
      { header: 'Vendor Name', key: 'vname', width: 28 },
      { header: 'Invoice No', key: 'inv', width: 20 },
      { header: 'Invoice Date', key: 'dt', width: 13 },
      { header: 'SAC', key: 'sac', width: 10 },
      { header: 'Description', key: 'desc', width: 28 },
      { header: 'Taxable (INR)', key: 'txval', width: 16 },
      { header: 'IGST (INR)', key: 'igst', width: 14 },
      { header: 'CGST (INR)', key: 'cgst', width: 14 },
      { header: 'SGST (INR)', key: 'sgst', width: 14 },
      { header: 'Cess (INR)', key: 'cess', width: 12 },
      { header: 'Eligibility', key: 'elig', width: 22 },
      { header: 'Distribution Basis', key: 'basis', width: 22 },
      { header: 'Status', key: 'status', width: 18 },
    ];
    for (const r of inwardRows) {
      t3Sheet.addRow({
        vgstin: r.vendor_gstin,
        vname: r.vendor_name,
        inv: r.invoice_number,
        dt: r.invoice_date,
        sac: r.sac_code,
        desc: r.service_description,
        txval: paiseToRupees(r.taxable_paise),
        igst: paiseToRupees(r.igst_paise),
        cgst: paiseToRupees(r.cgst_paise),
        sgst: paiseToRupees(r.sgst_paise),
        cess: paiseToRupees(r.cess_paise),
        elig: r.eligibility_status,
        basis: r.distribution_basis,
        status: r.distribution_status,
      });
    }
    styleHeaderRow(t3Sheet, 14);
    addMoneyCols(t3Sheet, [7, 8, 9, 10, 11]);

    const t5Sheet = wb.addWorksheet('Table5_8_ISD_Distributions');
    t5Sheet.columns = [
      { header: 'ISD Document No', key: 'docno', width: 22 },
      { header: 'Date', key: 'dt', width: 13 },
      { header: 'GSTR-6 Table', key: 'tbl', width: 24 },
      { header: 'Recipient GSTIN', key: 'rgstin', width: 19 },
      { header: 'Recipient State', key: 'rstate', width: 18 },
      { header: 'Vendor Invoice', key: 'srcinv', width: 20 },
      { header: 'Ratio (%)', key: 'ratio', width: 12 },
      { header: 'Distributed IGST', key: 'igst', width: 16 },
      { header: 'Distributed CGST', key: 'cgst', width: 16 },
      { header: 'Distributed SGST', key: 'sgst', width: 16 },
      { header: 'Distributed Cess', key: 'cess', width: 14 },
      { header: 'Eligibility', key: 'elig', width: 22 },
      { header: 'Rule 39 Mode', key: 'mode', width: 32 },
    ];
    for (const d of distRows) {
      t5Sheet.addRow({
        docno: d.isd_document_no,
        dt: d.isd_document_date,
        tbl: d.gstr6_table,
        rgstin: d.recipient_gstin,
        rstate: d.recipient_state_name,
        srcinv: `${d.vendor_name} (${d.source_invoice_number})`,
        ratio: Number((d.turnover_ratio_bps / 100).toFixed(2)),
        igst: paiseToRupees(d.distributed_igst_paise),
        cgst: paiseToRupees(d.distributed_cgst_paise),
        sgst: paiseToRupees(d.distributed_sgst_paise),
        cess: paiseToRupees(d.distributed_cess_paise),
        elig: d.eligibility_status,
        mode: d.rule39_tax_mode,
      });
    }
    styleHeaderRow(t5Sheet, 13);
    addMoneyCols(t5Sheet, [8, 9, 10, 11]);

    const rcvSheet = wb.addWorksheet('GSTR6A_4A4_Received');
    rcvSheet.columns = [
      { header: 'ISD GSTIN', key: 'igstin', width: 19 },
      { header: 'ISD Document No', key: 'docno', width: 22 },
      { header: 'Date', key: 'dt', width: 13 },
      { header: 'Vendor / Source Invoice', key: 'src', width: 28 },
      { header: 'Eligibility', key: 'elig', width: 22 },
      { header: 'IGST (INR)', key: 'igst', width: 16 },
      { header: 'CGST (INR)', key: 'cgst', width: 16 },
      { header: 'SGST (INR)', key: 'sgst', width: 16 },
      { header: 'Cess (INR)', key: 'cess', width: 14 },
    ];
    for (const r of receivedRows) {
      rcvSheet.addRow({
        igstin: r.isd_gstin,
        docno: r.isd_document_no,
        dt: r.isd_document_date,
        src: `${r.vendor_name} (${r.source_invoice_number})`,
        elig: r.eligibility_status,
        igst: paiseToRupees(r.distributed_igst_paise),
        cgst: paiseToRupees(r.distributed_cgst_paise),
        sgst: paiseToRupees(r.distributed_sgst_paise),
        cess: paiseToRupees(r.distributed_cess_paise),
      });
    }
    styleHeaderRow(rcvSheet, 9);
    addMoneyCols(rcvSheet, [6, 7, 8, 9]);
  } else {
    // Generalized structured multi-table report for GSTR-3B, Consolidated, ITC, RCM, Cross-checks
    const sheet = wb.addWorksheet(reportKey.slice(0, 30));
    sheet.columns = [
      { header: 'Code / Reference', key: 'code', width: 20 },
      { header: 'Description / Particulars', key: 'desc', width: 48 },
      { header: 'Taxable / Books (INR)', key: 'books', width: 22 },
      { header: 'IGST / Comp (INR)', key: 'igst', width: 18 },
      { header: 'CGST (INR)', key: 'cgst', width: 18 },
      { header: 'SGST (INR)', key: 'sgst', width: 18 },
      { header: 'Cash / Variance (INR)', key: 'cash', width: 20 },
      { header: 'Status', key: 'status', width: 18 },
    ];
    const reconRows = db
      .prepare('SELECT * FROM reconciliation_results WHERE gst_registration_id = ? AND return_period = ? ORDER BY audit_code')
      .all(reg.id, returnPeriod) as any[];
    for (const rr of reconRows) {
      sheet.addRow({
        code: rr.audit_code,
        desc: rr.audit_title,
        books: paiseToRupees(rr.books_amount_paise),
        igst: paiseToRupees(rr.comparison_amount_paise),
        cgst: 0,
        sgst: 0,
        cash: paiseToRupees(rr.difference_paise),
        status: rr.status,
      });
    }
    styleHeaderRow(sheet, 8);
    addMoneyCols(sheet, [3, 4, 5, 6, 7]);
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}

function buildFinalAuditPdf(reg: any, returnPeriod: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const db = getDb();
    const doc = new PDFDocument({ margin: 48, size: 'A4' });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const comp = db.prepare('SELECT legal_name FROM companies WHERE id = ?').get(reg.company_id) as { legal_name: string } | undefined;
    const reconRows = db
      .prepare('SELECT * FROM reconciliation_results WHERE gst_registration_id = ? AND return_period = ? ORDER BY audit_code')
      .all(reg.id, returnPeriod) as any[];
    const rp = db
      .prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
      .get(reg.id, returnPeriod) as any;

    doc.fontSize(16).fillColor('#0F2942').text((comp?.legal_name || 'ORGANIZATION').toUpperCase());
    doc.fontSize(12).fillColor('#1E3A5F').text('Final GST Audit & Compliance Approval Certificate');
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor('#334155').text(`GSTIN: ${reg.gstin} (${reg.state_name}) | Return Period: ${returnPeriod} | Status: ${rp?.status || 'Draft'}`);
    doc.text(`Generated: ${new Date().toISOString()} | Version: v${rp?.current_version || 1}`);
    doc.moveDown(1);

    doc.fontSize(11).fillColor('#0F2942').text('22-Point Cross-Verification Matrix Summary');
    doc.moveDown(0.4);
    for (const r of reconRows) {
      doc
        .fontSize(8.5)
        .fillColor(r.status === 'Critical' ? '#DC2626' : r.status === 'Warning' ? '#D97706' : '#16A34A')
        .text(`${r.audit_code} [${r.status}] `, { continued: true })
        .fillColor('#1E293B')
        .text(`${r.audit_title} — Diff: ${formatINR(r.difference_paise)} (Exceptions: ${r.exception_count})`);
    }

    doc.moveDown(1.5);
    doc.fontSize(9).fillColor('#475569').text('Maker-Checker Declaration: All critical discrepancies must be resolved before authorized portal filing. Final legal authentication remains with the authorized company officer.');
    doc.end();
  });
}

export async function createBackupArchive(params: {
  backupType: 'Manual' | 'Automatic' | 'Pre-Upgrade' | 'Pre-Lock';
  passphrase?: string;
  actorUserId: number;
  actorUsername: string;
}): Promise<{ filename: string; filePath: string; manifestChecksum: string; sizeBytes: number; encrypted: boolean }> {
  const db = getDb();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tempDbPath = path.join(BACKUPS_DIR, `snapshot_${stamp}.db`);
  // Consistent SQLite online backup API
  await db.backup(tempDbPath);

  const zipName = `GST_Compliance_Backup_${stamp}.zip`;
  const zipPath = path.join(BACKUPS_DIR, zipName);
  const dbBytes = fs.readFileSync(tempDbPath);
  const dbHash = crypto.createHash('sha256').update(dbBytes).digest('hex');

  const manifest = {
    application: 'GST Compliance Manager V2.0',
    created_at: new Date().toISOString(),
    created_by: params.actorUsername,
    backup_type: params.backupType,
    db_filename: 'pcil_gst.db',
    db_sha256: dbHash,
    schema_migrations: db.prepare('SELECT version, description FROM schema_migrations ORDER BY version').all(),
    counts: {
      companies: (db.prepare('SELECT COUNT(*) as c FROM companies').get() as any).c,
      gst_registrations: (db.prepare('SELECT COUNT(*) as c FROM gst_registrations').get() as any).c,
      sales_invoices: (db.prepare('SELECT COUNT(*) as c FROM sales_invoices').get() as any).c,
      purchase_invoices: (db.prepare('SELECT COUNT(*) as c FROM purchase_invoices').get() as any).c,
    },
  };

  const manifestStr = JSON.stringify(manifest, null, 2);
  const manifestChecksum = crypto.createHash('sha256').update(manifestStr).digest('hex');

  const zip = new AdmZip();
  if (params.passphrase && params.passphrase.trim().length > 0) {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(params.passphrase.trim(), salt, 32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(dbBytes), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = Buffer.concat([Buffer.from('PCILENC1'), salt, iv, tag, encrypted]);
    zip.addFile('pcil_gst.db.enc', envelope);
  } else {
    zip.addFile('pcil_gst.db', dbBytes);
  }
  zip.addFile('manifest.json', Buffer.from(manifestStr, 'utf-8'));
  zip.writeZip(zipPath);

  if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  const stats = fs.statSync(zipPath);

  db.prepare(
    `INSERT INTO backup_history (backup_filename, backup_type, is_encrypted, manifest_checksum, file_size_bytes, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(zipName, params.backupType, params.passphrase ? 1 : 0, manifestChecksum, stats.size, params.actorUserId);

  logAuditEvent(params.actorUserId, params.actorUsername, 'CREATE_BACKUP', 'backup_history', zipName, null, {
    encrypted: Boolean(params.passphrase),
    size: stats.size,
  });

  return {
    filename: zipName,
    filePath: zipPath,
    manifestChecksum,
    sizeBytes: stats.size,
    encrypted: Boolean(params.passphrase),
  };
}

export function previewBackupArchive(zipBuffer: Buffer, passphrase?: string) {
  const zip = new AdmZip(zipBuffer);
  const manifestEntry = zip.getEntry('manifest.json');
  if (!manifestEntry) throw new Error('Invalid backup package: manifest.json is missing.');
  let manifest: any;
  try {
    manifest = JSON.parse(manifestEntry.getData().toString('utf-8'));
  } catch {
    throw new Error('Invalid backup package: corrupted manifest.json.');
  }

  const encEntry = zip.getEntry('pcil_gst.db.enc');
  const plainEntry = zip.getEntry('pcil_gst.db');
  if (!encEntry && !plainEntry) throw new Error('Invalid backup package: database payload missing.');

  let dbBytes: Buffer;
  if (encEntry) {
    if (!passphrase) throw new Error('This backup is encrypted. Please provide the backup passphrase.');
    const buf = encEntry.getData();
    const magic = buf.subarray(0, 8).toString('utf-8');
    if (magic !== 'PCILENC1') throw new Error('Corrupted encrypted backup header.');
    const salt = buf.subarray(8, 24);
    const iv = buf.subarray(24, 36);
    const tag = buf.subarray(36, 52);
    const ciphertext = buf.subarray(52);
    const key = crypto.scryptSync(passphrase.trim(), salt, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try {
      dbBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('Wrong backup passphrase or tampered backup file.');
    }
  } else {
    dbBytes = plainEntry!.getData();
  }

  const actualHash = crypto.createHash('sha256').update(dbBytes).digest('hex');
  if (actualHash !== manifest.db_sha256) {
    throw new Error('Backup integrity verification failed: SHA-256 checksum mismatch.');
  }

  return { manifest, verified: true, encrypted: Boolean(encEntry), dbSizeBytes: dbBytes.length };
}

export async function restoreBackupArchive(zipBuffer: Buffer, passphrase: string | undefined, actorUserId: number, actorUsername: string) {
  // Verify first before touching active database
  const preview = previewBackupArchive(zipBuffer, passphrase);
  // Create safety snapshot before overwriting active DB
  await createBackupArchive({ backupType: 'Pre-Upgrade', actorUserId, actorUsername });

  const zip = new AdmZip(zipBuffer);
  const encEntry = zip.getEntry('pcil_gst.db.enc');
  const plainEntry = zip.getEntry('pcil_gst.db');
  let dbBytes: Buffer;
  if (encEntry) {
    const buf = encEntry.getData();
    const salt = buf.subarray(8, 24);
    const iv = buf.subarray(24, 36);
    const tag = buf.subarray(36, 52);
    const ciphertext = buf.subarray(52);
    const key = crypto.scryptSync((passphrase || '').trim(), salt, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    dbBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } else {
    dbBytes = plainEntry!.getData();
  }

  // Close current SQLite handle, remove WAL/SHM sidecars, write restored DB, reopen
  const currentDb = getDb();
  currentDb.close();
  for (const suffix of ['', '-wal', '-shm']) {
    const target = DB_PATH + suffix;
    if (fs.existsSync(target) && suffix !== '') fs.unlinkSync(target);
  }
  fs.writeFileSync(DB_PATH, dbBytes);
  reopenDb();

  return { restored: true, manifest: preview.manifest };
}
