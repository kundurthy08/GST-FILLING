import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as XLSX from 'xlsx';
import { getDb, logAuditEvent, UPLOADS_DIR } from '../db.ts';
import {
  validateGstin,
  normalizeInvoiceNumber,
  toPaise,
  calcTaxPaise,
  sanitizeSpreadsheetText,
  getFinancialYearFromDate,
  buildPartyKeys,
  matchBranchDepotForSale,
  resolveSupplyClassification,
} from './gstUtils.ts';

function parseSafeNumber(val: unknown, fallback = 0): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val ?? '')
    .replace(/,/g, '')
    .replace(/%/g, '')
    .replace(/[^\d.\-+]/g, ' ')
    .trim()
    .split(/\s+/)[0];
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function getFyFromPeriod(returnPeriod: string): string {
  if (!/^\d{6}$/.test(returnPeriod)) return '2026-27';
  const mm = parseInt(returnPeriod.slice(0, 2), 10);
  const yyyy = parseInt(returnPeriod.slice(2), 10);
  if (mm >= 4) return `${yyyy}-${String((yyyy + 1) % 100).padStart(2, '0')}`;
  return `${yyyy - 1}-${String(yyyy % 100).padStart(2, '0')}`;
}

export interface ParsedPreview {
  filename: string;
  fileChecksum: string;
  fileFormat: string;
  worksheets: string[];
  selectedWorksheet: string;
  detectedHeaderRow: number;
  detectedPeriod?: string;
  headers: string[];
  sampleRows: Record<string, unknown>[];
  totalRows: number;
  suggestedMapping: Record<string, string>;
  duplicateFileWarning: boolean;
}

const CANONICAL_HINTS: Record<string, string[]> = {
  invoice_number: [
    'invoice#',
    'invoice no',
    'invoice number',
    'inv no',
    'document number',
    'document no',
    'doc no',
    'delivery chal no',
    'challan no',
    'note number',
    'note no',
    'bill number',
    'bill no',
  ],
  invoice_date: ['invoice date', 'inv date', 'trx date', 'doc date', 'document date', 'note date', 'gl date', 'date'],
  document_type: ['document type', 'doc type', 'trx type', 'type of doc', 'voucher type', 'note type'],
  customer_gstin: [
    'customer gstin',
    'buyer gstin',
    'recipient gstin',
    'gstin of recipient',
    'to gstin',
    'party gstin',
    'gst registration num',
    'ctin',
  ],
  supplier_gstin: [
    'supplier gstin',
    'vendor gstin',
    'seller gstin',
    'gstin of supplier',
    'first party primary reg num',
    'stin',
    'plant gstin',
    'company gstin',
    'from gstin',
  ],
  party_name: ['customer name', 'supplier name', 'party name', 'buyer name', 'to party', 'recipient name', 'trade/legal name', 'legal name', 'vendor name', 'trade name'],
  place_of_supply: ['place of supply', 'place of supply decode', 'pos', 'bill to state code', 'ship to state name', 'state code', 'destination state'],
  supply_type: ['supply type', 'supply nature', 'transaction type', 'movement type', 'sale type', 'party category'],
  original_invoice_number: ['original invoice', 'orig invoice', 'original inv', 'ref invoice'],
  hsn_code: ['hsn code', 'hsn/sac', 'hsn', 'sac'],
  product_description: ['product description', 'item description', 'item name', 'description', 'product', 'material', 'goods description'],
  uqc: ['uqc', 'uom', 'packing type', 'unit of measure'],
  quantity: ['shipped quantity', 'quantity', 'qty', 'mts', 'weight'],
  basic_value: ['basic value', 'basic', 'gross value', 'base amount'],
  discount: ['discount', 'inv discount', 'trade discount', 'pd value', 'pd basic'],
  taxable_value: ['taxable value', 'taxable amount', 'assessable value', 'shipment value', 'net value', 'basic'],
  gst_rate: ['gst per', 'gst percentage', 'gst rate', 'tax rate', 'rate %'],
  igst: ['igst amount', 'igst', 'integrated tax'],
  cgst: ['cgst amount', 'cgst', 'central tax'],
  sgst: ['sgst amount', 'sgst', 'utgst', 'state/ut tax', 'state tax'],
  cess: ['cess amount', 'cess', 'comp cess'],
  tax_amount: ['total tax', 'tax amount', 'gst total', 'tax value'],
  total_value: ['total invoice value', 'total inv val', 'total invoice val', 'total value', 'invoice value', 'inv val', 'gross total', 'totinvval', 'tot inv val', 'total doc value', 'total amount', 'bill amount'],
  irn: ['irn number', 'e-invoice irn', 'invoice reference number', 'irn'],
  ack_no: ['ack no', 'ack number', 'acknowledgement no', 'acknowledgment no'],
  ack_date: ['ack date', 'acknowledgement date', 'acknowledgment date', 'irn date'],
  eway_bill_no: ['eway bill no', 'e-way bill no', 'ewb no', 'waybill no', 'ewaybill no', 'ewb number'],
  eway_bill_date: ['eway bill date', 'e-way bill date', 'ewb date', 'waybill date', 'generated date'],
  valid_upto: ['valid upto', 'valid till', 'ewb valid upto', 'expiry date'],
  portal_status: ['irn status', 'ewb status', 'doc status', 'status'],
  vehicle_no: ['vehicle no', 'vehicle number', 'truck no', 'lorry no'],
  transporter_name: ['transporter name', 'transporter', 'transporter id', 'carrier'],
  distance_km: ['distance km', 'approx distance', 'distance'],
  expense_category: ['expense category', 'discount category', 'gl head', 'category'],
  rcm_flag: ['reverse charge', 'is rcm', 'rcm', 'supply attract reverse charge'],
  capital_goods_flag: ['capital goods', 'is capital', 'capex'],
  itc_availability: ['itc availability', 'itc available', 'eligibility', 'itcavl'],
  portal_reason: ['portal reason', 'reason', 'rsn'],
};

function normalizeDateStr(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/.exec(s);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return s.slice(0, 10);
}

function flattenPortalJsonItem(item: any): Record<string, unknown> {
  if (item && typeof item === 'object' && item.Irn && item.DocDtls) {
    return {
      irn: item.Irn,
      ack_no: item.AckNo || '',
      ack_date: item.AckDt || '',
      document_type: item.DocDtls?.Typ || 'INV',
      invoice_number: item.DocDtls?.No || '',
      invoice_date: item.DocDtls?.Dt || '',
      supplier_gstin: item.SellerDtls?.Gstin || '',
      customer_gstin: item.BuyerDtls?.Gstin || '',
      party_name: item.BuyerDtls?.LglNm || item.BuyerDtls?.TrdNm || '',
      taxable_value: item.ValDtls?.AssVal ?? 0,
      igst: item.ValDtls?.IgstVal ?? 0,
      cgst: item.ValDtls?.CgstVal ?? 0,
      sgst: item.ValDtls?.SgstVal ?? 0,
      cess: item.ValDtls?.CesVal ?? 0,
      total_value: item.ValDtls?.TotInvVal ?? 0,
      eway_bill_no: item.EwbNo || item.EwbDtls?.EwbNo || '',
      portal_status: item.Status || 'Active',
    };
  }
  if (item && typeof item === 'object' && (item.ewbNo || item.ewayBillNo) && (item.docNo || item.documentNumber)) {
    const firstItem = Array.isArray(item.itemList) && item.itemList.length > 0 ? item.itemList[0] : {};
    return {
      eway_bill_no: String(item.ewbNo || item.ewayBillNo),
      eway_bill_date: item.ewayBillDate || item.ewbDate || '',
      valid_upto: item.validUpto || item.validTill || '',
      document_type: item.docType || 'INV',
      invoice_number: item.docNo || item.documentNumber || '',
      invoice_date: item.docDate || item.documentDate || item.ewayBillDate || '',
      supplier_gstin: item.fromGstin || item.userGstin || '',
      customer_gstin: item.toGstin || '',
      party_name: item.toTrdName || item.toPartyName || '',
      hsn_code: firstItem.hsnCode || item.hsnCode || '',
      taxable_value: item.totalValue ?? item.taxableAmount ?? 0,
      igst: item.igstValue ?? 0,
      cgst: item.cgstValue ?? 0,
      sgst: item.sgstValue ?? 0,
      cess: item.cessValue ?? 0,
      total_value: item.totInvValue ?? item.totalInvoiceValue ?? 0,
      vehicle_no: item.vehicleNo || (Array.isArray(item.VehiclListDetails) && item.VehiclListDetails[0]?.vehicleNo) || '',
      transporter_name: item.transporterName || '',
      distance_km: item.actualDist || item.transDistance || 0,
      portal_status: item.status === 'CNL' ? 'Cancelled' : item.status || 'Active',
    };
  }
  return item;
}

function parseJsonRecords(buffer: Buffer): Record<string, unknown>[] {
  const raw = buffer.toString('utf-8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    throw new Error('The uploaded JSON file is empty.');
  }
  if (raw.startsWith('<')) {
    throw new Error(
      'This file contains HTML/XML webpage markup (<!doctype / <html) instead of JSON data. Please download the actual data export (.xlsx, .xls, .csv, or .json) from the portal rather than saving a webpage.'
    );
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`Invalid JSON format in uploaded file: ${err?.message || 'Unable to parse JSON'}`);
  }

  let records: Record<string, unknown>[] = [];
  if (Array.isArray(parsed)) {
    records = parsed.map(flattenPortalJsonItem);
  } else if (parsed?.data?.docdata && (parsed.data.docdata.b2b || parsed.data.docdata.b2ba || parsed.data.docdata.cdnr)) {
    // Official GSTR-2B style nested JSON extraction (B2B, B2BA, CDNR) — supports items[], itms[].itm_det, and flat doc-level txval/igst/cgst/sgst
    const extractDocItems = (doc: any) => {
      const itemsArr = Array.isArray(doc?.items) && doc.items.length > 0
        ? doc.items
        : Array.isArray(doc?.itms) && doc.itms.length > 0
          ? doc.itms.map((x: any) => x.itm_det || x)
          : null;
      if (itemsArr) {
        return itemsArr.reduce(
          (acc: { txval: number; igst: number; cgst: number; sgst: number; cess: number }, it: any) => ({
            txval: acc.txval + Number(it.txval ?? 0),
            igst: acc.igst + Number(it.igst ?? it.iamt ?? 0),
            cgst: acc.cgst + Number(it.cgst ?? it.camt ?? 0),
            sgst: acc.sgst + Number(it.sgst ?? it.samt ?? 0),
            cess: acc.cess + Number(it.cess ?? it.csamt ?? 0),
          }),
          { txval: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 }
        );
      }
      return {
        txval: Number(doc?.txval ?? 0),
        igst: Number(doc?.igst ?? doc?.iamt ?? 0),
        cgst: Number(doc?.cgst ?? doc?.camt ?? 0),
        sgst: Number(doc?.sgst ?? doc?.samt ?? 0),
        cess: Number(doc?.cess ?? doc?.csamt ?? 0),
      };
    };
    for (const supp of [...(parsed.data.docdata.b2b || []), ...(parsed.data.docdata.b2ba || [])]) {
      for (const inv of supp.inv || []) {
        const itemSum = extractDocItems(inv);
        records.push({
          supplier_gstin: supp.ctin,
          supplier_name: supp.trdnm || supp.ctin,
          document_type: inv.typ === 'DBN' ? 'DBN' : inv.typ === 'CRN' ? 'CRN' : 'INV',
          invoice_number: inv.inum,
          invoice_date: inv.dt,
          taxable_value: itemSum.txval || inv.val,
          igst: itemSum.igst,
          cgst: itemSum.cgst,
          sgst: itemSum.sgst,
          cess: itemSum.cess,
          itc_availability: inv.itcavl || 'Y',
          portal_reason: inv.rsn || '',
        });
      }
    }
    for (const supp of parsed.data.docdata.cdnr || []) {
      for (const nt of supp.nt || []) {
        const itemSum = extractDocItems(nt);
        records.push({
          supplier_gstin: supp.ctin,
          supplier_name: supp.trdnm || supp.ctin,
          document_type: String(nt.typ || '').toUpperCase().startsWith('D') ? 'DBN' : 'CRN',
          invoice_number: nt.ntnum,
          invoice_date: nt.dt,
          taxable_value: itemSum.txval || nt.val,
          igst: itemSum.igst,
          cgst: itemSum.cgst,
          sgst: itemSum.sgst,
          cess: itemSum.cess,
          itc_availability: nt.itcavl || 'Y',
          portal_reason: nt.rsn || '',
        });
      }
    }
  } else if (parsed?.Irn && parsed?.DocDtls) {
    records = [flattenPortalJsonItem(parsed)];
  } else if (parsed && (parsed.ewbNo || parsed.ewayBillNo) && (parsed.docNo || parsed.documentNumber)) {
    records = [flattenPortalJsonItem(parsed)];
  } else if (typeof parsed === 'object' && parsed !== null) {
    const firstArrKey = Object.keys(parsed).find((k) => Array.isArray(parsed[k]));
    if (firstArrKey) {
      records = (parsed[firstArrKey] as any[]).map(flattenPortalJsonItem);
    }
  }
  return records;
}

export function inspectUploadedFile(
  buffer: Buffer,
  originalFilename: string,
  gstRegistrationId: number,
  returnPeriod: string,
  requestedSheet?: string
): ParsedPreview {
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
  const ext = originalFilename.split('.').pop()?.toLowerCase() || '';

  const db = getDb();
  const existingBatch = db
    .prepare(
      `SELECT id FROM import_batches
       WHERE gst_registration_id = ? AND return_period = ? AND file_checksum = ?`
    )
    .get(gstRegistrationId, returnPeriod, checksum);

  let worksheets: string[] = ['JSON_Root'];
  let selectedWorksheet = 'JSON_Root';
  let rowsMatrix: unknown[][] = [];

  if (ext === 'json') {
    const records = parseJsonRecords(buffer);
    const headers = records.length > 0 ? Object.keys(records[0]) : [];
    const suggestedMapping = suggestMappings(headers);
    const sampleSlice = records.slice(0, 8);
    return {
      filename: originalFilename,
      fileChecksum: checksum,
      fileFormat: 'json',
      worksheets,
      selectedWorksheet,
      detectedHeaderRow: 1,
      detectedPeriod: detectDominantPeriod(sampleSlice, suggestedMapping.invoice_date),
      headers,
      sampleRows: sampleSlice,
      totalRows: records.length,
      suggestedMapping,
      duplicateFileWarning: Boolean(existingBatch),
    };
  }

  const headText = buffer.slice(0, 512).toString('utf-8').replace(/^\uFEFF/, '').trim().toLowerCase();
  const startsLikeHtml = headText.startsWith('<!doctype') || headText.startsWith('<html');

  // Excel / CSV via SheetJS
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  worksheets = wb.SheetNames;
  selectedWorksheet = requestedSheet && worksheets.includes(requestedSheet) ? requestedSheet : worksheets[0];
  const sheet = wb.Sheets[selectedWorksheet];
  rowsMatrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) as unknown[][];

  // Auto-detect probable header row (row with highest non-empty string headers among first 10 rows)
  let headerRowIdx = 0;
  let maxScore = -1;
  for (let i = 0; i < Math.min(10, rowsMatrix.length); i++) {
    const row = rowsMatrix[i] || [];
    const nonEmptyStrings = row.filter((c) => typeof c === 'string' && c.trim().length > 1).length;
    if (nonEmptyStrings > maxScore) {
      maxScore = nonEmptyStrings;
      headerRowIdx = i;
    }
  }

  const rawHeaders = (rowsMatrix[headerRowIdx] || []).map((h, idx) => String(h || `Column_${idx + 1}`).trim());
  const dataRows = rowsMatrix.slice(headerRowIdx + 1).filter((r) => r.some((cell) => String(cell ?? '').trim() !== ''));

  if (startsLikeHtml && (rawHeaders.length === 0 || dataRows.length === 0)) {
    throw new Error(
      'This file appears to be an HTML webpage without spreadsheet data. Please export an actual .xlsx, .xls, .csv, or .json register.'
    );
  }

  const sampleRows = dataRows.slice(0, 8).map((r) => {
    const obj: Record<string, unknown> = {};
    rawHeaders.forEach((h, idx) => {
      const val = r[idx];
      obj[h] = val instanceof Date ? val.toISOString().slice(0, 10) : val;
    });
    return obj;
  });

  const suggestedMapping = suggestMappings(rawHeaders);

  return {
    filename: originalFilename,
    fileChecksum: checksum,
    fileFormat: ext || 'xlsx',
    worksheets,
    selectedWorksheet,
    detectedHeaderRow: headerRowIdx + 1,
    detectedPeriod: detectDominantPeriod(sampleRows, suggestedMapping.invoice_date),
    headers: rawHeaders,
    sampleRows,
    totalRows: dataRows.length,
    suggestedMapping,
    duplicateFileWarning: Boolean(existingBatch),
  };
}

function detectDominantPeriod(rows: Record<string, unknown>[], dateCol?: string): string | undefined {
  if (!dateCol || rows.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const r of rows) {
    const iso = normalizeDateStr(r[dateCol]);
    const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(iso);
    if (!m) continue;
    const period = `${m[2]}${m[1]}`;
    counts.set(period, (counts.get(period) || 0) + 1);
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [p, c] of counts.entries()) {
    if (c > bestCount) {
      best = p;
      bestCount = c;
    }
  }
  return best;
}

function isDisallowedHintMatch(canonical: string, normHeader: string): boolean {
  if (canonical === 'invoice_number') {
    return normHeader.includes('waybill') || normHeader.includes('eway') || normHeader.includes('ewb');
  }
  if (canonical === 'gst_rate') {
    return normHeader.includes('frt') || normHeader.includes('freight') || normHeader.includes('selling');
  }
  if (canonical === 'tax_amount') {
    return (
      normHeader.includes('igst') ||
      normHeader.includes('cgst') ||
      normHeader.includes('sgst') ||
      normHeader.includes('utgst') ||
      normHeader.includes('cess')
    );
  }
  if (canonical === 'uqc') {
    return normHeader.includes('price') || normHeader.includes('selling') || normHeader.includes('rate');
  }
  return false;
}

function suggestMappings(headers: string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  const normalizedHeaders = headers.map((h) => h.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim());

  // Pass 1: exact normalized match following hint order
  for (const [canonical, hints] of Object.entries(CANONICAL_HINTS)) {
    const canonicalSpaced = canonical.replace(/_/g, ' ');
    let matchedIdx = normalizedHeaders.findIndex((lh) => lh === canonicalSpaced);
    if (matchedIdx < 0) {
      for (const hint of hints) {
        matchedIdx = normalizedHeaders.findIndex((lh) => lh === hint && !isDisallowedHintMatch(canonical, lh));
        if (matchedIdx >= 0) break;
      }
    }
    if (matchedIdx >= 0) {
      mapping[canonical] = headers[matchedIdx];
    }
  }

  // Pass 2: safe substring fallback for any remaining unmapped canonical fields
  for (const [canonical, hints] of Object.entries(CANONICAL_HINTS)) {
    if (mapping[canonical]) continue;
    for (const hint of hints) {
      if (hint.length < 4) continue;
      const idx = normalizedHeaders.findIndex((lh) => lh.includes(hint) && !isDisallowedHintMatch(canonical, lh));
      if (idx >= 0) {
        mapping[canonical] = headers[idx];
        break;
      }
    }
  }
  return mapping;
}

export function extractAllRows(buffer: Buffer, originalFilename: string, worksheetName: string, headerRow1Based: number): Record<string, unknown>[] {
  const ext = originalFilename.split('.').pop()?.toLowerCase() || '';
  if (ext === 'json') {
    return parseJsonRecords(buffer);
  }

  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheet = wb.Sheets[worksheetName] || wb.Sheets[wb.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) as unknown[][];
  const headerIdx = Math.max(0, headerRow1Based - 1);
  const headers = (matrix[headerIdx] || []).map((h, i) => String(h || `Column_${i + 1}`).trim());
  const out: Record<string, unknown>[] = [];

  for (let r = headerIdx + 1; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row || !row.some((c) => String(c ?? '').trim() !== '')) continue;
    const obj: Record<string, unknown> = { __sourceRow: r + 1 };
    headers.forEach((h, i) => {
      const v = row[i];
      obj[h] = v instanceof Date ? v.toISOString().slice(0, 10) : v;
    });
    out.push(obj);
  }
  return out;
}

export function commitRegisterImport(params: {
  buffer: Buffer;
  originalFilename: string;
  worksheetName: string;
  headerRow: number;
  gstRegistrationId: number;
  returnPeriod: string;
  registerType: string;
  mapping: Record<string, string>;
  saveProfileName?: string;
  updateProfileId?: number;
  replaceBatchId?: number;
  actorUserId: number;
  actorUsername: string;
}): {
  batchId: number;
  batchCode: string;
  totalRows: number;
  importedRows: number;
  rejectedRows: number;
  controlTaxablePaise: number;
  controlTaxPaise: number;
  savedInputPath: string;
  gstinsTouched: string[];
  errors: { row: number; reason: string }[];
} {
  const db = getDb();
  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(params.gstRegistrationId) as
    | { id: number; company_id: number; gstin: string; state_code: string; state_name: string }
    | undefined;
  if (!reg) throw new Error('Selected GSTIN registration not found.');

  const companyRegs = db
    .prepare('SELECT id, company_id, gstin, state_code, state_name FROM gst_registrations WHERE company_id = ?')
    .all(reg.company_id) as { id: number; company_id: number; gstin: string; state_code: string; state_name: string }[];
  const regByGstin = new Map(companyRegs.map((r) => [r.gstin.toUpperCase(), r]));
  const gstinsTouched = new Set<string>([reg.gstin]);

  const periodCheck = db
    .prepare('SELECT status FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(params.gstRegistrationId, params.returnPeriod) as { status: string } | undefined;
  if (periodCheck?.status === 'Locked') {
    throw new Error(`Return period ${params.returnPeriod} for ${reg.gstin} is Locked. Unlock or create an amendment period.`);
  }

  const checksum = crypto.createHash('sha256').update(params.buffer).digest('hex');
  const rows = extractAllRows(params.buffer, params.originalFilename, params.worksheetName, params.headerRow);
  const batchCode = `IMP-${params.registerType.slice(0, 3).toUpperCase()}-${Date.now()}`;

  const getVal = (row: Record<string, unknown>, canonical: string): unknown => {
    const col = params.mapping[canonical];
    if (!col) return undefined;
    return row[col];
  };

  const errors: { row: number; reason: string }[] = [];
  let importedRows = 0;
  let rejectedRows = 0;
  let controlTaxablePaise = 0;
  let controlTaxPaise = 0;

  let removedArchivePaths: string[] = [];

  const tx = db.transaction(() => {
    if (params.replaceBatchId) {
      removedArchivePaths = removeBatchInsideTx(db, params.replaceBatchId);
    }

    if (params.updateProfileId) {
      db.prepare(
        `UPDATE import_mapping_profiles
         SET register_type = ?, header_row_index = ?, worksheet_name = ?, column_mapping_json = ?
         WHERE id = ?`
      ).run(
        params.registerType,
        params.headerRow,
        params.worksheetName,
        JSON.stringify(params.mapping),
        params.updateProfileId
      );
    } else if (params.saveProfileName?.trim()) {
      db.prepare(
        `INSERT INTO import_mapping_profiles (profile_name, register_type, file_format, header_row_index, worksheet_name, column_mapping_json, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_name) DO UPDATE SET
           register_type = excluded.register_type,
           column_mapping_json = excluded.column_mapping_json,
           header_row_index = excluded.header_row_index,
           worksheet_name = excluded.worksheet_name`
      ).run(
        params.saveProfileName.trim(),
        params.registerType,
        params.originalFilename.split('.').pop()?.toLowerCase() || 'xlsx',
        params.headerRow,
        params.worksheetName,
        JSON.stringify(params.mapping),
        params.actorUserId
      );
    }

    const batchRes = db
      .prepare(
        `INSERT INTO import_batches (
          batch_code, gst_registration_id, return_period, register_type,
          original_filename, worksheet_name, file_checksum, total_rows, imported_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        batchCode,
        params.gstRegistrationId,
        params.returnPeriod,
        params.registerType,
        params.originalFilename,
        params.worksheetName,
        checksum,
        rows.length,
        params.actorUserId
      );
    const batchId = Number(batchRes.lastInsertRowid);

    // Ensure return period row exists
    const fy = getFyFromPeriod(params.returnPeriod);
    db.prepare(
      `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
       VALUES (?, ?, ?, ?, 'Imported')`
    ).run(params.gstRegistrationId, fy, params.returnPeriod, params.returnPeriod);

    // Load registered Branches/Depots and saved Party GST Classifications (SEZ / Clarifications)
    const companyRegIds = companyRegs.map((r) => r.id);
    const branchesByReg = new Map<number, any[]>();
    if (companyRegIds.length > 0) {
      const allBranches = db
        .prepare(`SELECT * FROM branches WHERE gst_registration_id IN (${companyRegIds.map(() => '?').join(',')}) AND is_active = 1`)
        .all(...companyRegIds) as any[];
      for (const b of allBranches) {
        const arr = branchesByReg.get(b.gst_registration_id) || [];
        arr.push(b);
        branchesByReg.set(b.gst_registration_id, arr);
      }
    }
    const partyRuleMap = new Map<string, any>();
    const partyRules = db
      .prepare('SELECT * FROM party_gst_classifications WHERE company_id = ?')
      .all(reg.company_id) as any[];
    for (const pr of partyRules) {
      partyRuleMap.set(pr.party_key, pr);
    }

    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const sourceRowNum = Number(row.__sourceRow || idx + 2);
      const rawJson = JSON.stringify(row);
      const recordHash = crypto.createHash('sha256').update(rawJson).digest('hex');

      const invNo = sanitizeSpreadsheetText(getVal(row, 'invoice_number'));
      const rawInvDate =
        normalizeDateStr(getVal(row, 'invoice_date')) ||
        normalizeDateStr(getVal(row, 'ack_date')) ||
        normalizeDateStr(getVal(row, 'eway_bill_date'));
      const invDate = rawInvDate;

      if (!invNo || !invDate) {
        rejectedRows++;
        const reason = 'Missing required Document/Invoice Number or Date (quarantined, never silently discarded).';
        errors.push({ row: sourceRowNum, reason });
        db.prepare(
          `INSERT INTO source_records (import_batch_id, gst_registration_id, return_period, source_filename, worksheet_name, source_row_number, raw_payload_json, record_hash, validation_status, rejection_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Quarantined', ?)`
        ).run(batchId, params.gstRegistrationId, params.returnPeriod, params.originalFilename, params.worksheetName, sourceRowNum, rawJson, recordHash, reason);
        continue;
      }

      const srcRecId = Number(
        db
          .prepare(
            `INSERT INTO source_records (import_batch_id, gst_registration_id, return_period, source_filename, worksheet_name, source_row_number, raw_payload_json, record_hash, validation_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Accepted')`
          )
          .run(batchId, params.gstRegistrationId, params.returnPeriod, params.originalFilename, params.worksheetName, sourceRowNum, rawJson, recordHash).lastInsertRowid
      );

      let taxablePaise = toPaise(getVal(row, 'taxable_value'));
      const igstPaise = toPaise(getVal(row, 'igst'));
      const cgstPaise = toPaise(getVal(row, 'cgst'));
      const sgstPaise = toPaise(getVal(row, 'sgst'));
      const cessPaise = toPaise(getVal(row, 'cess'));
      const explicitTaxPaise = toPaise(getVal(row, 'tax_amount'));
      const totalValuePaise = toPaise(getVal(row, 'total_value'));
      const effectiveTaxSum = igstPaise + cgstPaise + sgstPaise + cessPaise || explicitTaxPaise;
      // For e-Invoice portal exports that omit GST breakup (only providing Total Invoice Value), keep taxablePaise = 0 when tax breakup is absent
      if (
        params.registerType !== 'einvoice_portal' &&
        taxablePaise === 0 &&
        totalValuePaise > 0 &&
        effectiveTaxSum >= 0 &&
        totalValuePaise >= effectiveTaxSum
      ) {
        taxablePaise = totalValuePaise - effectiveTaxSum;
      } else if (
        params.registerType === 'einvoice_portal' &&
        taxablePaise === 0 &&
        totalValuePaise > 0 &&
        effectiveTaxSum > 0 &&
        totalValuePaise >= effectiveTaxSum
      ) {
        taxablePaise = totalValuePaise - effectiveTaxSum;
      }
      const normInv = normalizeInvoiceNumber(invNo);

      try {
        if (params.registerType === 'sales_register') {
          const rowSuppGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase();
          const targetReg = (rowSuppGstin && regByGstin.get(rowSuppGstin)) || reg;
          gstinsTouched.add(targetReg.gstin);
          const invFy = getFinancialYearFromDate(invDate);
          if (targetReg.id !== reg.id) {
            db.prepare(
              `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
               VALUES (?, ?, ?, ?, 'Imported')`
            ).run(targetReg.id, invFy, params.returnPeriod, params.returnPeriod);
          }

          const custGstin = sanitizeSpreadsheetText(getVal(row, 'customer_gstin')).toUpperCase() || null;
          const rawSupplyType = sanitizeSpreadsheetText(getVal(row, 'supply_type'));
          const partyName = sanitizeSpreadsheetText(getVal(row, 'party_name')) || (custGstin ? custGstin : 'B2C Customer');
          const posRaw = sanitizeSpreadsheetText(getVal(row, 'place_of_supply')) || (custGstin ? custGstin.slice(0, 2) : targetReg.state_code);
          const pos = posRaw.slice(0, 2).padStart(2, '0');
          const isInter = pos !== targetReg.state_code ? 1 : 0;
          const hsn = sanitizeSpreadsheetText(getVal(row, 'hsn_code')) || '25232910';
          const desc = sanitizeSpreadsheetText(getVal(row, 'product_description')) || 'Cement Supply';
          const uqc = sanitizeSpreadsheetText(getVal(row, 'uqc')) || 'MTS';
          const qtyMilli = Math.round(parseSafeNumber(getVal(row, 'quantity'), 0) * 1000);
          const basicPaise = toPaise(getVal(row, 'basic_value')) || taxablePaise;
          const discPaise = toPaise(getVal(row, 'discount'));

          const matchedBranch = matchBranchDepotForSale(branchesByReg.get(targetReg.id) || [], partyName, custGstin, targetReg.gstin);
          const partyKeys = buildPartyKeys(custGstin, partyName);
          const savedPartyRule = partyKeys.map((k) => partyRuleMap.get(k)).find(Boolean);

          const combinedHint = `${rawSupplyType} ${partyName} ${desc}`.toLowerCase();
          const isExplicitSelfConsumption =
            combinedHint.includes('self consumption') ||
            combinedHint.includes('self-consumption') ||
            combinedHint.includes('self use') ||
            combinedHint.includes('captive');
          const isExplicitStockTransfer =
            combinedHint.includes('stock transfer') ||
            combinedHint.includes('branch transfer') ||
            combinedHint.includes('depot transfer') ||
            combinedHint.includes('inter-unit');
          const isExplicitSez = rawSupplyType.toLowerCase().includes('sez');
          const isExplicitSezWop =
            isExplicitSez &&
            (rawSupplyType.toLowerCase().includes('without') ||
              rawSupplyType.toLowerCase().includes('sewop') ||
              rawSupplyType.toLowerCase().includes('lut') ||
              (igstPaise === 0 && cgstPaise === 0 && sgstPaise === 0));

          const isSameGstin = Boolean(custGstin && custGstin === targetReg.gstin);
          const destCompanyReg = custGstin ? regByGstin.get(custGstin) : undefined;
          const isOtherCompanyGstin = Boolean(destCompanyReg && destCompanyReg.id !== targetReg.id);

          let cat = custGstin ? 'B2B' : 'B2C';
          let supplyCategory = cat;
          let isNonTaxableInternal = false;
          let isZeroRatedSez = false;
          let effectiveIsInter = isInter;
          let effectivePos = pos;
          let clarificationNote: string | null = null;
          let effectiveBranchId: number | null = matchedBranch ? matchedBranch.id : null;
          let effectiveCustGstin: string | null = custGstin;

          if (savedPartyRule && !isExplicitSelfConsumption && !isSameGstin) {
            const mapped = resolveSupplyClassification(savedPartyRule.classification, {
              sourceTaxablePaise: taxablePaise,
              isInterstatePos: isInter === 1,
              existingIrn: sanitizeSpreadsheetText(getVal(row, 'irn')) || null,
            });
            cat = mapped.customerCategory;
            supplyCategory = mapped.supplyCategory;
            effectiveIsInter = mapped.isInterstate;
            clarificationNote = savedPartyRule.clarification || null;
            isNonTaxableInternal = cat === 'Stock Transfer (Same GSTIN)' || cat === 'Self Consumption';
            isZeroRatedSez = savedPartyRule.classification === 'SEZWOP';
          } else if (isSameGstin || (matchedBranch && !isExplicitSelfConsumption && !isOtherCompanyGstin)) {
            isNonTaxableInternal = true;
            effectiveIsInter = 0;
            effectivePos = targetReg.state_code;
            if (!effectiveCustGstin) effectiveCustGstin = targetReg.gstin;
            if (isExplicitSelfConsumption) {
              cat = 'Self Consumption';
              supplyCategory = 'Self Consumption';
            } else {
              cat = 'Stock Transfer (Same GSTIN)';
              supplyCategory = 'Intra-GSTIN Stock Transfer';
              if (matchedBranch) {
                clarificationNote = `Matched Branch/Depot Master: ${matchedBranch.branch_name} (${matchedBranch.branch_code})`;
              }
            }
          } else if (isExplicitSelfConsumption && !custGstin) {
            isNonTaxableInternal = true;
            effectiveIsInter = 0;
            cat = 'Self Consumption';
            supplyCategory = 'Self Consumption';
          } else if (isExplicitStockTransfer && !custGstin) {
            isNonTaxableInternal = true;
            effectiveIsInter = 0;
            cat = 'Stock Transfer (Same GSTIN)';
            supplyCategory = 'Intra-GSTIN Stock Transfer';
          } else if (isOtherCompanyGstin || (isExplicitStockTransfer && custGstin)) {
            // Distinct Persons u/s 25(4): taxable B2B supply + stock_transfers tracking
            cat = 'B2B';
            supplyCategory = 'Inter-GSTIN Stock Transfer';
          } else if (isExplicitSez) {
            cat = 'SEZ';
            effectiveIsInter = 1;
            isZeroRatedSez = isExplicitSezWop;
            supplyCategory = isExplicitSezWop ? 'SEZ without Payment of Tax (SEWOP)' : 'SEZ with Payment of Tax (SEWP)';
          }

          const rawRate = getVal(row, 'gst_rate');
          const parsedRateNum =
            rawRate !== undefined && rawRate !== null && String(rawRate).trim() !== ''
              ? parseSafeNumber(rawRate, Number.NaN)
              : Number.NaN;
          let rateBps: number;
          if (isNonTaxableInternal || isZeroRatedSez) {
            rateBps = 0;
          } else if (Number.isFinite(parsedRateNum)) {
            rateBps = parsedRateNum > 100 ? Math.round(parsedRateNum) : Math.round(parsedRateNum * 100);
          } else {
            const rateLookup = db
              .prepare(
                `SELECT igst_bps FROM tax_rates
                 WHERE hsn_code = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)
                 ORDER BY effective_from DESC, version DESC LIMIT 1`
              )
              .get(hsn, invDate, invDate) as { igst_bps: number } | undefined;
            rateBps = rateLookup ? rateLookup.igst_bps : 1800;
          }

          const calcIgst = isNonTaxableInternal || isZeroRatedSez ? 0 : effectiveIsInter ? calcTaxPaise(taxablePaise, rateBps) : 0;
          const calcCgst = isNonTaxableInternal || isZeroRatedSez ? 0 : effectiveIsInter ? 0 : calcTaxPaise(taxablePaise, rateBps / 2);
          const calcSgst = isNonTaxableInternal || isZeroRatedSez ? 0 : effectiveIsInter ? 0 : calcTaxPaise(taxablePaise, rateBps / 2);
          const irn = isNonTaxableInternal ? null : sanitizeSpreadsheetText(getVal(row, 'irn')) || null;

          // Validate GSTIN if present (skip error if valid own GSTIN)
          if (effectiveCustGstin && !validateGstin(effectiveCustGstin).valid) {
            db.prepare(
              `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, status)
               VALUES (?, ?, ?, ?, 'GSTIN Validation', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Open')`
            ).run(
              `EXC-GSTIN-${batchId}-${sourceRowNum}`,
              targetReg.id,
              invFy,
              params.returnPeriod,
              invNo,
              invDate,
              partyName,
              params.originalFilename,
              params.worksheetName,
              sourceRowNum,
              taxablePaise,
              taxablePaise,
              `Invalid customer GSTIN checksum or format: ${effectiveCustGstin}`
            );
          }

          const saleId = Number(
            db
              .prepare(
                `INSERT INTO sales_invoices (
                  gst_registration_id, branch_id, import_batch_id, source_record_id, financial_year, return_period,
                  supplier_gstin, customer_gstin, customer_name, customer_category, invoice_number,
                  normalized_invoice_number, invoice_date, document_type, supply_category, clarification_note, place_of_supply,
                  is_interstate, irn, irn_status, source_basic_paise, source_discount_paise,
                  source_taxable_paise, source_igst_paise, source_cgst_paise, source_sgst_paise, source_cess_paise,
                  source_total_paise, calc_taxable_paise, calc_igst_paise, calc_cgst_paise, calc_sgst_paise,
                  calc_total_paise, source_filename, worksheet_name, source_row_number
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INV', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                targetReg.id,
                effectiveBranchId,
                batchId,
                srcRecId,
                invFy,
                params.returnPeriod,
                targetReg.gstin,
                effectiveCustGstin,
                partyName,
                cat,
                invNo,
                normInv,
                invDate,
                supplyCategory,
                clarificationNote,
                isNonTaxableInternal ? targetReg.state_code : effectivePos,
                isNonTaxableInternal ? 0 : effectiveIsInter,
                irn,
                isNonTaxableInternal ? 'Not Applicable' : irn ? 'Active' : ['B2B', 'SEZ', 'Export', 'Deemed Export'].includes(cat) ? 'Missing IRN' : 'Not Applicable',
                basicPaise,
                discPaise,
                taxablePaise,
                igstPaise,
                cgstPaise,
                sgstPaise,
                cessPaise,
                taxablePaise + igstPaise + cgstPaise + sgstPaise + cessPaise,
                taxablePaise,
                calcIgst,
                calcCgst,
                calcSgst,
                taxablePaise + calcIgst + calcCgst + calcSgst,
                params.originalFilename,
                params.worksheetName,
                sourceRowNum
              ).lastInsertRowid
          );

          db.prepare(
            `INSERT INTO sales_items (sales_invoice_id, line_number, product_description, hsn_code, uqc, quantity_milli, basic_paise, discount_paise, taxable_paise, gst_rate_bps, source_igst_paise, source_cgst_paise, source_sgst_paise, source_cess_paise, calc_igst_paise, calc_cgst_paise, calc_sgst_paise)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(saleId, desc, hsn, uqc, qtyMilli, basicPaise, discPaise, taxablePaise, rateBps, igstPaise, cgstPaise, sgstPaise, cessPaise, calcIgst, calcCgst, calcSgst);

          // Automatically track Stock Transfer / Self-Consumption in stock_transfers register
          if (
            supplyCategory === 'Intra-GSTIN Stock Transfer' ||
            supplyCategory === 'Inter-GSTIN Stock Transfer' ||
            supplyCategory === 'Self Consumption'
          ) {
            const stStatus =
              supplyCategory === 'Self Consumption'
                ? 'Self Consumption (Non-Supply)'
                : supplyCategory === 'Intra-GSTIN Stock Transfer'
                  ? matchedBranch
                    ? 'Intra-GSTIN Exempt (Rule 55 · Depot Verified)'
                    : 'Intra-GSTIN Exempt (Rule 55)'
                  : 'Inter-GSTIN Taxable (Sec 25(4))';
            db.prepare(
              `INSERT INTO stock_transfers (
                from_gst_registration_id, to_gst_registration_id, from_branch_name, to_branch_name, to_gstin,
                return_period, challan_or_invoice_no, transfer_date, hsn_code, product_description,
                quantity_milli, uqc, taxable_paise, igst_paise, cgst_paise, sgst_paise,
                receipt_confirmed, receipt_date, reconciliation_status
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(from_gst_registration_id, challan_or_invoice_no) DO UPDATE SET
                to_gst_registration_id = excluded.to_gst_registration_id,
                to_branch_name = excluded.to_branch_name,
                to_gstin = excluded.to_gstin,
                taxable_paise = excluded.taxable_paise,
                igst_paise = excluded.igst_paise,
                cgst_paise = excluded.cgst_paise,
                sgst_paise = excluded.sgst_paise,
                reconciliation_status = excluded.reconciliation_status`
            ).run(
              targetReg.id,
              isSameGstin || isNonTaxableInternal ? targetReg.id : destCompanyReg?.id || null,
              `${targetReg.state_name} Unit`,
              matchedBranch ? `${matchedBranch.branch_name} (${matchedBranch.branch_code})` : partyName,
              effectiveCustGstin || targetReg.gstin,
              params.returnPeriod,
              invNo,
              invDate,
              hsn,
              desc,
              qtyMilli,
              uqc,
              taxablePaise,
              igstPaise,
              cgstPaise,
              sgstPaise,
              isNonTaxableInternal ? 1 : 0,
              isNonTaxableInternal ? invDate : null,
              stStatus
            );
          }
        } else if (params.registerType === 'purchase_register') {
          const suppGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase() || null;
          const suppName = sanitizeSpreadsheetText(getVal(row, 'party_name')) || suppGstin || 'Supplier';
          const expCat = sanitizeSpreadsheetText(getVal(row, 'expense_category')) || 'Raw Material';
          const rawDocType = sanitizeSpreadsheetText(getVal(row, 'document_type')).toUpperCase();
          const docType =
            rawDocType.includes('CR') || rawDocType === 'C' || rawDocType === 'CN'
              ? 'CRN'
              : rawDocType.includes('DB') || rawDocType === 'D' || rawDocType === 'DN'
                ? 'DBN'
                : 'INV';
          const rawPos = sanitizeSpreadsheetText(getVal(row, 'place_of_supply'));
          const posDigits = rawPos.match(/^\d{2}/)?.[0] || (suppGstin && /^\d{2}/.test(suppGstin) ? suppGstin.slice(0, 2) : reg.state_code);
          const isCap = ['yes', 'y', 'true', '1'].includes(String(getVal(row, 'capital_goods_flag') || '').trim().toLowerCase()) ? 1 : 0;
          const isRcm = ['yes', 'y', 'true', '1'].includes(String(getVal(row, 'rcm_flag') || '').trim().toLowerCase()) ? 1 : 0;
          const invFy = getFinancialYearFromDate(invDate);

          const pId = Number(
            db
              .prepare(
                `INSERT INTO purchase_invoices (
                  gst_registration_id, import_batch_id, source_record_id, financial_year, return_period,
                  recipient_gstin, supplier_gstin, supplier_name, invoice_number, normalized_invoice_number,
                  invoice_date, document_type, place_of_supply, expense_category, is_capital_goods, is_rcm_applicable,
                  source_taxable_paise, source_igst_paise, source_cgst_paise, source_sgst_paise, source_cess_paise,
                  source_total_paise, source_filename, worksheet_name, source_row_number
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .run(
                params.gstRegistrationId,
                batchId,
                srcRecId,
                invFy,
                params.returnPeriod,
                reg.gstin,
                suppGstin,
                suppName,
                invNo,
                normInv,
                invDate,
                docType,
                posDigits,
                expCat,
                isCap,
                isRcm,
                taxablePaise,
                igstPaise,
                cgstPaise,
                sgstPaise,
                cessPaise,
                taxablePaise + igstPaise + cgstPaise + sgstPaise + cessPaise,
                params.originalFilename,
                params.worksheetName,
                sourceRowNum
              ).lastInsertRowid
          );

          if (isRcm) {
            db.prepare(
              `INSERT INTO rcm_register (gst_registration_id, purchase_invoice_id, return_period, supplier_name, supplier_gstin, supplier_category, supply_nature, rcm_rule_citation, taxable_paise, gst_rate_bps, igst_liability_paise, cgst_liability_paise, sgst_liability_paise, verification_status)
               VALUES (?, ?, ?, ?, ?, 'Notified RCM', ?, 'Sec 9(3) / 9(4) Imported RCM Flag', ?, 500, ?, ?, ?, 'Pending Review')`
            ).run(params.gstRegistrationId, pId, params.returnPeriod, suppName, suppGstin, expCat, taxablePaise, igstPaise, cgstPaise, sgstPaise);
          }
        } else if (params.registerType === 'gstr2b') {
          const suppGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase();
          const suppName = sanitizeSpreadsheetText(getVal(row, 'party_name')) || suppGstin;
          if (!suppGstin) throw new Error('Supplier GSTIN missing in GSTR-2B row.');
          const rawDocType = sanitizeSpreadsheetText(getVal(row, 'document_type')).toUpperCase();
          const docType =
            rawDocType.includes('CR') || rawDocType === 'C' || rawDocType === 'CN'
              ? 'CRN'
              : rawDocType.includes('DB') || rawDocType === 'D' || rawDocType === 'DN'
                ? 'DBN'
                : 'INV';
          const rawItcAvl = sanitizeSpreadsheetText(getVal(row, 'itc_availability')).toLowerCase();
          const itcAvailabilityPortal =
            rawItcAvl === 'n' || rawItcAvl === 'no' || rawItcAvl.includes('inelig') ? 'No' : 'Yes';
          const portalReason = sanitizeSpreadsheetText(getVal(row, 'portal_reason')) || null;

          db.prepare(
            `INSERT INTO gstr2b_records (
              gst_registration_id, import_batch_id, return_period, recipient_gstin, supplier_gstin,
              supplier_name, document_type, invoice_number, normalized_invoice_number, invoice_date,
              taxable_paise, igst_paise, cgst_paise, sgst_paise, cess_paise,
              itc_availability_portal, portal_reason, source_filename, source_row_number
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            params.gstRegistrationId,
            batchId,
            params.returnPeriod,
            reg.gstin,
            suppGstin,
            suppName,
            docType,
            invNo,
            normInv,
            invDate,
            taxablePaise,
            igstPaise,
            cgstPaise,
            sgstPaise,
            cessPaise,
            itcAvailabilityPortal,
            portalReason,
            params.originalFilename,
            sourceRowNum
          );
        } else if (params.registerType === 'discount_register') {
          const rowSuppGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase();
          const targetReg = (rowSuppGstin && regByGstin.get(rowSuppGstin)) || reg;
          gstinsTouched.add(targetReg.gstin);
          if (targetReg.id !== reg.id) {
            db.prepare(
              `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
               VALUES (?, ?, ?, ?, 'Imported')`
            ).run(targetReg.id, getFinancialYearFromDate(invDate), params.returnPeriod, params.returnPeriod);
          }

          const partyName = sanitizeSpreadsheetText(getVal(row, 'party_name')) || 'Customer';
          const custGstin = sanitizeSpreadsheetText(getVal(row, 'customer_gstin')).toUpperCase() || null;
          const origInvNo = sanitizeSpreadsheetText(getVal(row, 'original_invoice_number')) || null;
          const cat = sanitizeSpreadsheetText(getVal(row, 'expense_category')) || sanitizeSpreadsheetText(getVal(row, 'supply_type')) || 'Commercial Credit Note';
          const hasTaxCols = igstPaise + cgstPaise + sgstPaise + cessPaise > 0;
          const isSameGstin = Boolean(custGstin && custGstin === targetReg.gstin);
          const isExplicitCommercial = cat.toLowerCase().includes('commercial') && !hasTaxCols;
          const isGstCn = !isSameGstin && !isExplicitCommercial && (cat.toLowerCase().includes('gst') || hasTaxCols);

          let origInvId: number | null = null;
          if (origInvNo) {
            const matchedInv = db
              .prepare('SELECT id FROM sales_invoices WHERE gst_registration_id = ? AND normalized_invoice_number = ? LIMIT 1')
              .get(targetReg.id, normalizeInvoiceNumber(origInvNo)) as { id: number } | undefined;
            if (matchedInv) origInvId = matchedInv.id;
          }

          db.prepare(
            `INSERT INTO discounts (gst_registration_id, import_batch_id, return_period, discount_category, note_number, note_date, original_invoice_number, original_invoice_id, customer_gstin, customer_name, accounting_value_paise, gst_adjustable_value_paise, igst_paise, cgst_paise, sgst_paise, cess_paise, statutory_status, source_filename, source_row_number)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            targetReg.id,
            batchId,
            params.returnPeriod,
            cat,
            invNo,
            invDate,
            origInvNo,
            origInvId,
            custGstin,
            partyName,
            taxablePaise,
            isGstCn ? taxablePaise : 0,
            isGstCn ? igstPaise : 0,
            isGstCn ? cgstPaise : 0,
            isGstCn ? sgstPaise : 0,
            isGstCn ? cessPaise : 0,
            isSameGstin
              ? 'Verified Commercial Only'
              : isGstCn
                ? 'Approved GST Credit Note'
                : 'Verified Commercial Only',
            params.originalFilename,
            sourceRowNum
          );
        } else if (params.registerType === 'einvoice_portal') {
          const rowSuppGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase();
          const targetReg = (rowSuppGstin && regByGstin.get(rowSuppGstin)) || reg;
          gstinsTouched.add(targetReg.gstin);
          if (targetReg.id !== reg.id) {
            db.prepare(
              `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
               VALUES (?, ?, ?, ?, 'Imported')`
            ).run(targetReg.id, getFinancialYearFromDate(invDate), params.returnPeriod, params.returnPeriod);
          }

          const irnVal = sanitizeSpreadsheetText(getVal(row, 'irn'));
          if (!irnVal) {
            throw new Error('Missing IRN in IRN Portal row.');
          }
          const ackNo = sanitizeSpreadsheetText(getVal(row, 'ack_no')) || null;
          const ackDate = normalizeDateStr(getVal(row, 'ack_date')) || invDate;
          const rawDocType = sanitizeSpreadsheetText(getVal(row, 'document_type')).toUpperCase();
          const docType =
            rawDocType.includes('CR') || rawDocType === 'C' || rawDocType === 'CN'
              ? 'CRN'
              : rawDocType.includes('DB') || rawDocType === 'D' || rawDocType === 'DN'
                ? 'DBN'
                : rawDocType || 'INV';
          const buyerGstin = sanitizeSpreadsheetText(getVal(row, 'customer_gstin')).toUpperCase() || null;
          const buyerName = sanitizeSpreadsheetText(getVal(row, 'party_name')) || buyerGstin || null;
          const ewbNo = sanitizeSpreadsheetText(getVal(row, 'eway_bill_no')) || null;
          const rawStatus = sanitizeSpreadsheetText(getVal(row, 'portal_status')).toLowerCase();
          const irnStatus = rawStatus.includes('cancel') || rawStatus === 'cnl' ? 'Cancelled' : 'Active';
          const computedTax = igstPaise + cgstPaise + sgstPaise + cessPaise || explicitTaxPaise;
          const computedTotal = totalValuePaise || taxablePaise + computedTax;

          db.prepare(
            `INSERT INTO einvoice_records (
              gst_registration_id, import_batch_id, return_period, irn, ack_no, ack_date,
              document_number, normalized_document_number, document_date, document_type,
              supplier_gstin, buyer_gstin, buyer_name, taxable_paise, tax_paise,
              igst_paise, cgst_paise, sgst_paise, cess_paise, total_value_paise,
              eway_bill_no, irn_status, reconciliation_status, source_filename, source_row_number
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending Verification', ?, ?)
            ON CONFLICT(irn) DO UPDATE SET
              import_batch_id = excluded.import_batch_id,
              ack_no = COALESCE(excluded.ack_no, einvoice_records.ack_no),
              ack_date = COALESCE(excluded.ack_date, einvoice_records.ack_date),
              document_number = excluded.document_number,
              normalized_document_number = excluded.normalized_document_number,
              document_date = excluded.document_date,
              document_type = excluded.document_type,
              buyer_gstin = COALESCE(excluded.buyer_gstin, einvoice_records.buyer_gstin),
              buyer_name = COALESCE(excluded.buyer_name, einvoice_records.buyer_name),
              taxable_paise = excluded.taxable_paise,
              tax_paise = excluded.tax_paise,
              igst_paise = excluded.igst_paise,
              cgst_paise = excluded.cgst_paise,
              sgst_paise = excluded.sgst_paise,
              cess_paise = excluded.cess_paise,
              total_value_paise = excluded.total_value_paise,
              eway_bill_no = COALESCE(excluded.eway_bill_no, einvoice_records.eway_bill_no),
              irn_status = excluded.irn_status,
              source_filename = excluded.source_filename,
              source_row_number = excluded.source_row_number`
          ).run(
            targetReg.id,
            batchId,
            params.returnPeriod,
            irnVal,
            ackNo,
            ackDate,
            invNo,
            normInv,
            invDate,
            docType,
            rowSuppGstin || targetReg.gstin,
            buyerGstin,
            buyerName,
            taxablePaise,
            computedTax,
            igstPaise,
            cgstPaise,
            sgstPaise,
            cessPaise,
            computedTotal,
            ewbNo,
            irnStatus,
            params.originalFilename,
            sourceRowNum
          );
        } else if (params.registerType === 'eway_bills') {
          const rowSuppGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase();
          const targetReg = (rowSuppGstin && regByGstin.get(rowSuppGstin)) || reg;
          gstinsTouched.add(targetReg.gstin);
          if (targetReg.id !== reg.id) {
            db.prepare(
              `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
               VALUES (?, ?, ?, ?, 'Imported')`
            ).run(targetReg.id, getFinancialYearFromDate(invDate), params.returnPeriod, params.returnPeriod);
          }

          const ewbNo = sanitizeSpreadsheetText(getVal(row, 'eway_bill_no'));
          if (!ewbNo) {
            throw new Error('Missing E-Way Bill Number (EWB No) in Waybill row.');
          }
          const ewbDate = normalizeDateStr(getVal(row, 'eway_bill_date')) || invDate;
          const validUpto = normalizeDateStr(getVal(row, 'valid_upto')) || null;
          const rawDocType = sanitizeSpreadsheetText(getVal(row, 'document_type')).toUpperCase();
          const docType =
            rawDocType.includes('CHL') || rawDocType.includes('CHALLAN') || rawDocType === 'DC'
              ? 'CHL'
              : rawDocType.includes('CR') || rawDocType === 'C' || rawDocType === 'CN'
                ? 'CRN'
                : rawDocType.includes('DB') || rawDocType === 'D' || rawDocType === 'DN'
                  ? 'DBN'
                  : rawDocType || 'INV';
          const supType = sanitizeSpreadsheetText(getVal(row, 'supply_type')) || (docType === 'CHL' ? 'Outward - Stock Transfer' : 'Outward - Supply');
          const toGstin = sanitizeSpreadsheetText(getVal(row, 'customer_gstin')).toUpperCase() || null;
          const toParty = sanitizeSpreadsheetText(getVal(row, 'party_name')) || toGstin || null;
          const hsnCode = sanitizeSpreadsheetText(getVal(row, 'hsn_code')) || null;
          const vehicleNo = sanitizeSpreadsheetText(getVal(row, 'vehicle_no')).toUpperCase() || null;
          const transporter = sanitizeSpreadsheetText(getVal(row, 'transporter_name')) || null;
          const distanceKm = Math.max(0, Math.round(parseSafeNumber(getVal(row, 'distance_km'), 0)));
          const linkedIrn = sanitizeSpreadsheetText(getVal(row, 'irn')) || null;
          const rawStatus = sanitizeSpreadsheetText(getVal(row, 'portal_status')).toLowerCase();
          const ewbStatus = rawStatus.includes('cancel')
            ? 'Cancelled'
            : rawStatus.includes('reject')
              ? 'Rejected'
              : 'Active';
          const computedTax = igstPaise + cgstPaise + sgstPaise + cessPaise || explicitTaxPaise;
          const computedTotal = totalValuePaise || taxablePaise + computedTax;

          db.prepare(
            `INSERT INTO eway_bills (
              gst_registration_id, import_batch_id, return_period, ewb_no, ewb_date, valid_upto,
              document_number, normalized_document_number, document_date, document_type, supply_type,
              from_gstin, to_gstin, to_party_name, hsn_code,
              taxable_paise, igst_paise, cgst_paise, sgst_paise, cess_paise, total_value_paise,
              vehicle_no, transporter_name, distance_km, ewb_status, linked_irn,
              reconciliation_status, source_filename, source_row_number
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending Verification', ?, ?)
            ON CONFLICT(gst_registration_id, ewb_no) DO UPDATE SET
              import_batch_id = excluded.import_batch_id,
              valid_upto = COALESCE(excluded.valid_upto, eway_bills.valid_upto),
              document_number = excluded.document_number,
              normalized_document_number = excluded.normalized_document_number,
              document_date = excluded.document_date,
              document_type = excluded.document_type,
              supply_type = excluded.supply_type,
              to_gstin = COALESCE(excluded.to_gstin, eway_bills.to_gstin),
              to_party_name = COALESCE(excluded.to_party_name, eway_bills.to_party_name),
              taxable_paise = excluded.taxable_paise,
              igst_paise = excluded.igst_paise,
              cgst_paise = excluded.cgst_paise,
              sgst_paise = excluded.sgst_paise,
              cess_paise = excluded.cess_paise,
              total_value_paise = excluded.total_value_paise,
              vehicle_no = COALESCE(excluded.vehicle_no, eway_bills.vehicle_no),
              transporter_name = COALESCE(excluded.transporter_name, eway_bills.transporter_name),
              ewb_status = excluded.ewb_status,
              linked_irn = COALESCE(excluded.linked_irn, eway_bills.linked_irn),
              source_filename = excluded.source_filename,
              source_row_number = excluded.source_row_number`
          ).run(
            targetReg.id,
            batchId,
            params.returnPeriod,
            ewbNo,
            ewbDate,
            validUpto,
            invNo,
            normInv,
            invDate,
            docType,
            supType,
            rowSuppGstin || targetReg.gstin,
            toGstin,
            toParty,
            hsnCode,
            taxablePaise,
            igstPaise,
            cgstPaise,
            sgstPaise,
            cessPaise,
            computedTotal,
            vehicleNo,
            transporter,
            distanceKm,
            ewbStatus,
            linkedIrn,
            params.originalFilename,
            sourceRowNum
          );
        } else if (params.registerType === 'isd_services') {
          const vendorGstin = sanitizeSpreadsheetText(getVal(row, 'supplier_gstin')).toUpperCase();
          const gstCheck = validateGstin(vendorGstin);
          if (!gstCheck.valid) {
            throw new Error(`Invalid Vendor GSTIN (${vendorGstin || 'empty'}): ${gstCheck.reason}`);
          }
          const vendorName = sanitizeSpreadsheetText(getVal(row, 'party_name')) || vendorGstin;
          const sacCode = sanitizeSpreadsheetText(getVal(row, 'hsn_code')) || '998311';
          const svcDesc = sanitizeSpreadsheetText(getVal(row, 'product_description')) || 'Common Input Service';
          const isRcm = ['yes', 'y', '1', 'true', 'rcm'].includes(String(getVal(row, 'rcm_flag') || '').trim().toLowerCase()) ? 1 : 0;
          const hintStr = `${sanitizeSpreadsheetText(getVal(row, 'expense_category'))} ${sanitizeSpreadsheetText(getVal(row, 'supply_type'))}`.toLowerCase();
          const eligStatus =
            hintStr.includes('ineligible') || hintStr.includes('blocked') || hintStr.includes('17(5)')
              ? 'Ineligible / Blocked Sec 17(5)'
              : 'Eligible';
          const directCustGstin = sanitizeSpreadsheetText(getVal(row, 'customer_gstin')).toUpperCase();
          const directReg = directCustGstin ? regByGstin.get(directCustGstin) : undefined;
          const distBasis =
            directReg || hintStr.includes('direct')
              ? 'Direct Attributable'
              : hintStr.includes('equal')
                ? 'Equal Split'
                : 'Turnover Ratio (Rule 39)';
          if (distBasis === 'Direct Attributable' && !directReg) {
            throw new Error(`Direct recipient GSTIN (${directCustGstin || 'missing'}) is not registered as an active company GSTIN.`);
          }
          const invFy = getFinancialYearFromDate(invDate);
          const effIgst = igstPaise || (cgstPaise === 0 && sgstPaise === 0 ? explicitTaxPaise : 0);

          db.prepare(
            `INSERT INTO isd_inward_services (
               isd_gst_registration_id, import_batch_id, financial_year, return_period,
               vendor_gstin, vendor_name, invoice_number, normalized_invoice_number, invoice_date,
               sac_code, service_description, taxable_paise, igst_paise, cgst_paise, sgst_paise, cess_paise,
               is_rcm_service, eligibility_status, distribution_basis, direct_recipient_gstin_id,
               distribution_status, source_filename, source_row_number
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending Distribution', ?, ?)`
          ).run(
            params.gstRegistrationId,
            batchId,
            invFy,
            params.returnPeriod,
            vendorGstin,
            vendorName,
            invNo,
            normInv,
            invDate,
            sacCode,
            svcDesc,
            taxablePaise,
            effIgst,
            cgstPaise,
            sgstPaise,
            cessPaise,
            isRcm,
            eligStatus,
            distBasis,
            directReg ? directReg.id : null,
            params.originalFilename,
            sourceRowNum
          );
        }

        importedRows++;
        controlTaxablePaise += taxablePaise;
        controlTaxPaise += igstPaise + cgstPaise + sgstPaise + cessPaise || explicitTaxPaise;
      } catch (err: any) {
        rejectedRows++;
        const reason = err?.message?.includes('UNIQUE constraint')
          ? `Duplicate invoice detected (${invNo}) — prevented duplicate processing.`
          : err?.message || 'Validation error';
        errors.push({ row: sourceRowNum, reason });
        db.prepare(`UPDATE source_records SET validation_status = 'Rejected', rejection_reason = ? WHERE id = ?`).run(reason, srcRecId);
      }
    }

    db.prepare(
      `UPDATE import_batches SET imported_rows = ?, rejected_rows = ?, control_taxable_paise = ?, control_tax_paise = ? WHERE id = ?`
    ).run(importedRows, rejectedRows, controlTaxablePaise, controlTaxPaise, batchId);

    logAuditEvent(params.actorUserId, params.actorUsername, 'IMPORT_REGISTER', 'import_batches', batchId, null, {
      registerType: params.registerType,
      filename: params.originalFilename,
      importedRows,
      rejectedRows,
      gstinsTouched: Array.from(gstinsTouched),
    });
    return batchId;
  });

  const batchId = tx();

  for (const oldPath of removedArchivePaths) {
    try {
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    } catch {
      // ignore archive unlink errors
    }
  }

  const safeGstin = path.basename(reg.gstin);
  const safePeriod = path.basename(params.returnPeriod.replace(/[^0-9A-Za-z_-]/g, ''));
  const safeOrig = path.basename(params.originalFilename).replace(/[^0-9A-Za-z._-]/g, '_');
  const destDir = path.join(UPLOADS_DIR, safeGstin, safePeriod);
  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, `${batchCode}_${safeOrig}`);
  fs.writeFileSync(destFile, params.buffer);
  const savedInputPath = `${safeGstin}/${safePeriod}/${batchCode}_${safeOrig}`;

  return {
    batchId,
    batchCode,
    totalRows: rows.length,
    importedRows,
    rejectedRows,
    controlTaxablePaise,
    controlTaxPaise,
    savedInputPath,
    gstinsTouched: Array.from(gstinsTouched),
    errors,
  };
}

function getBatchArchivePath(batch: { gst_registration_id: number; return_period: string; batch_code: string; original_filename: string }, db: ReturnType<typeof getDb>): string | null {
  const reg = db.prepare('SELECT gstin FROM gst_registrations WHERE id = ?').get(batch.gst_registration_id) as { gstin: string } | undefined;
  if (!reg) return null;
  const safeGstin = path.basename(reg.gstin);
  const safePeriod = path.basename(String(batch.return_period || '').replace(/[^0-9A-Za-z_-]/g, ''));
  const safeOrig = path.basename(String(batch.original_filename || '')).replace(/[^0-9A-Za-z._-]/g, '_');
  const candidate = path.resolve(UPLOADS_DIR, safeGstin, safePeriod, `${batch.batch_code}_${safeOrig}`);
  if (!candidate.startsWith(UPLOADS_DIR + path.sep)) return null;
  return candidate;
}

export function findArchivedBatchFile(batchId: number): { batch: any; buffer: Buffer; filePath: string } | null {
  const db = getDb();
  const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId) as any;
  if (!batch) return null;
  const candidate = getBatchArchivePath(batch, db);
  if (!candidate || !fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
  return { batch, buffer: fs.readFileSync(candidate), filePath: candidate };
}

function assertPeriodUnlocked(db: ReturnType<typeof getDb>, gstRegistrationId: number, returnPeriod: string) {
  const periodRow = db
    .prepare('SELECT status FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(gstRegistrationId, returnPeriod) as { status: string } | undefined;
  if (periodRow?.status === 'Locked') {
    throw new Error(`Return period ${returnPeriod} is Locked. Unlock or use an amendment period before deleting imported records.`);
  }
}

function removeBatchInsideTx(db: ReturnType<typeof getDb>, batchId: number): string[] {
  const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId) as any;
  if (!batch) throw new Error('Import batch not found.');
  assertPeriodUnlocked(db, batch.gst_registration_id, batch.return_period);

  const archivePaths: string[] = [];
  const p = getBatchArchivePath(batch, db);
  if (p) archivePaths.push(p);

  // Clean references to sales_invoices from this batch
  const saleIdsSql = 'SELECT id FROM sales_invoices WHERE import_batch_id = ?';
  db.prepare(`UPDATE discounts SET original_invoice_id = NULL WHERE original_invoice_id IN (${saleIdsSql})`).run(batchId);
  db.prepare(
    `UPDATE einvoice_records SET matched_sales_invoice_id = NULL, reconciliation_status = 'Pending Verification', mismatch_reason = NULL
     WHERE matched_sales_invoice_id IN (${saleIdsSql})`
  ).run(batchId);
  db.prepare(
    `UPDATE eway_bills SET matched_sales_invoice_id = NULL, reconciliation_status = 'Pending Verification', mismatch_reason = NULL
     WHERE matched_sales_invoice_id IN (${saleIdsSql})`
  ).run(batchId);
  // Clean stock transfers created by this batch's sales invoices
  const batchSales = db
    .prepare('SELECT gst_registration_id, invoice_number FROM sales_invoices WHERE import_batch_id = ?')
    .all(batchId) as { gst_registration_id: number; invoice_number: string }[];
  for (const s of batchSales) {
    const stRows = db
      .prepare('SELECT id FROM stock_transfers WHERE from_gst_registration_id = ? AND challan_or_invoice_no = ?')
      .all(s.gst_registration_id, s.invoice_number) as { id: number }[];
    for (const st of stRows) {
      db.prepare('UPDATE eway_bills SET matched_stock_transfer_id = NULL WHERE matched_stock_transfer_id = ?').run(st.id);
      db.prepare('DELETE FROM stock_transfers WHERE id = ?').run(st.id);
    }
  }
  db.prepare('DELETE FROM sales_invoices WHERE import_batch_id = ?').run(batchId);

  // Clean discounts from this batch
  const discIdsSql = 'SELECT id FROM discounts WHERE import_batch_id = ?';
  db.prepare(`UPDATE einvoice_records SET matched_discount_id = NULL WHERE matched_discount_id IN (${discIdsSql})`).run(batchId);
  db.prepare(`UPDATE eway_bills SET matched_discount_id = NULL WHERE matched_discount_id IN (${discIdsSql})`).run(batchId);
  db.prepare('DELETE FROM discounts WHERE import_batch_id = ?').run(batchId);

  // Clean purchase invoices from this batch
  const purchIdsSql = 'SELECT id FROM purchase_invoices WHERE import_batch_id = ?';
  db.prepare(`UPDATE gstr2b_records SET matched_purchase_id = NULL, match_status = 'Pending' WHERE matched_purchase_id IN (${purchIdsSql})`).run(batchId);
  db.prepare(`UPDATE itc_register SET purchase_invoice_id = NULL WHERE purchase_invoice_id IN (${purchIdsSql})`).run(batchId);
  db.prepare(`DELETE FROM rcm_register WHERE purchase_invoice_id IN (${purchIdsSql})`).run(batchId);
  db.prepare('DELETE FROM purchase_invoices WHERE import_batch_id = ?').run(batchId);

  // Clean gstr2b records from this batch
  const g2bIdsSql = 'SELECT id FROM gstr2b_records WHERE import_batch_id = ?';
  db.prepare(`DELETE FROM ims_actions WHERE gstr2b_record_id IN (${g2bIdsSql})`).run(batchId);
  const itcIdsSql = `SELECT id FROM itc_register WHERE gstr2b_record_id IN (${g2bIdsSql})`;
  db.prepare(`DELETE FROM itc_reclaims WHERE reversal_id IN (SELECT id FROM itc_reversals WHERE itc_register_id IN (${itcIdsSql}))`).run(batchId);
  db.prepare(`DELETE FROM itc_reversals WHERE itc_register_id IN (${itcIdsSql})`).run(batchId);
  db.prepare(`DELETE FROM itc_register WHERE gstr2b_record_id IN (${g2bIdsSql})`).run(batchId);
  db.prepare('DELETE FROM gstr2b_records WHERE import_batch_id = ?').run(batchId);

  // Clean einvoices, eway_bills & ISD inward services from this batch
  db.prepare('DELETE FROM einvoice_records WHERE import_batch_id = ?').run(batchId);
  db.prepare('DELETE FROM eway_bills WHERE import_batch_id = ?').run(batchId);

  const isdSvcIdsSql = 'SELECT id FROM isd_inward_services WHERE import_batch_id = ?';
  const isdItcIdsSql = `SELECT recipient_itc_register_id FROM isd_distributions WHERE isd_inward_service_id IN (${isdSvcIdsSql}) AND recipient_itc_register_id IS NOT NULL`;
  db.prepare(`DELETE FROM itc_reclaims WHERE reversal_id IN (SELECT id FROM itc_reversals WHERE itc_register_id IN (${isdItcIdsSql}))`).run(batchId);
  db.prepare(`DELETE FROM itc_reversals WHERE itc_register_id IN (${isdItcIdsSql})`).run(batchId);
  db.prepare(`DELETE FROM itc_register WHERE id IN (${isdItcIdsSql})`).run(batchId);
  db.prepare('DELETE FROM isd_inward_services WHERE import_batch_id = ?').run(batchId);

  // Clean open audit exceptions linked to this batch's source filename & period
  db.prepare(
    `DELETE FROM audit_exceptions
     WHERE gst_registration_id = ? AND return_period = ? AND source_filename = ? AND status = 'Open'`
  ).run(batch.gst_registration_id, batch.return_period, batch.original_filename);

  // Delete batch (source_records cascades)
  db.prepare('DELETE FROM import_batches WHERE id = ?').run(batchId);

  return archivePaths;
}

export function deleteImportBatch(batchId: number, actorUserId: number, actorUsername: string): { deletedBatchCode: string } {
  const db = getDb();
  const batch = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId) as any;
  if (!batch) throw new Error('Import batch not found.');

  let archivePaths: string[] = [];
  const tx = db.transaction(() => {
    archivePaths = removeBatchInsideTx(db, batchId);
    logAuditEvent(actorUserId, actorUsername, 'DELETE_IMPORT_BATCH', 'import_batches', batchId, batch, null);
  });
  tx();

  for (const p of archivePaths) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore file cleanup failure
    }
  }
  return { deletedBatchCode: batch.batch_code };
}

export function clearRegisterForPeriod(
  gstRegistrationId: number,
  returnPeriod: string,
  registerType: string,
  actorUserId: number,
  actorUsername: string
): { deletedRows: number; deletedBatches: number } {
  const db = getDb();
  assertPeriodUnlocked(db, gstRegistrationId, returnPeriod);

  const archivePaths: string[] = [];
  let deletedRows = 0;
  let deletedBatches = 0;

  const tx = db.transaction(() => {
    if (registerType === 'sales_register') {
      const saleIdsSql = 'SELECT id FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?';
      db.prepare(`UPDATE discounts SET original_invoice_id = NULL WHERE original_invoice_id IN (${saleIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(
        `UPDATE einvoice_records SET matched_sales_invoice_id = NULL, reconciliation_status = 'Pending Verification', mismatch_reason = NULL
         WHERE matched_sales_invoice_id IN (${saleIdsSql})`
      ).run(gstRegistrationId, returnPeriod);
      db.prepare(
        `UPDATE eway_bills SET matched_sales_invoice_id = NULL, reconciliation_status = 'Pending Verification', mismatch_reason = NULL
         WHERE matched_sales_invoice_id IN (${saleIdsSql})`
      ).run(gstRegistrationId, returnPeriod);

      // Remove stock transfers matching sales invoices in this period
      db.prepare(
        `UPDATE eway_bills SET matched_stock_transfer_id = NULL
         WHERE matched_stock_transfer_id IN (
           SELECT st.id FROM stock_transfers st
           WHERE st.from_gst_registration_id = ? AND st.return_period = ?
             AND st.challan_or_invoice_no IN (SELECT invoice_number FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?)
         )`
      ).run(gstRegistrationId, returnPeriod, gstRegistrationId, returnPeriod);
      db.prepare(
        `DELETE FROM stock_transfers
         WHERE from_gst_registration_id = ? AND return_period = ?
           AND challan_or_invoice_no IN (SELECT invoice_number FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?)`
      ).run(gstRegistrationId, returnPeriod, gstRegistrationId, returnPeriod);

      deletedRows = db
        .prepare('DELETE FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
      db.prepare(
        `DELETE FROM audit_exceptions
         WHERE gst_registration_id = ? AND return_period = ?
           AND audit_category IN ('GSTIN Validation', 'AUD-001 Sales Verification', 'Sales Register Verification')`
      ).run(gstRegistrationId, returnPeriod);
    } else if (registerType === 'discount_register') {
      const discIdsSql = 'SELECT id FROM discounts WHERE gst_registration_id = ? AND return_period = ?';
      db.prepare(`UPDATE einvoice_records SET matched_discount_id = NULL WHERE matched_discount_id IN (${discIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(`UPDATE eway_bills SET matched_discount_id = NULL WHERE matched_discount_id IN (${discIdsSql})`).run(gstRegistrationId, returnPeriod);
      deletedRows = db
        .prepare('DELETE FROM discounts WHERE gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
    } else if (registerType === 'einvoice_portal') {
      deletedRows = db
        .prepare('DELETE FROM einvoice_records WHERE gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
      db.prepare(
        `DELETE FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'AUD-003 E-Invoice'`
      ).run(gstRegistrationId, returnPeriod);
    } else if (registerType === 'eway_bills') {
      deletedRows = db
        .prepare('DELETE FROM eway_bills WHERE gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
      db.prepare(
        `DELETE FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'AUD-021 E-Way Bill'`
      ).run(gstRegistrationId, returnPeriod);
    } else if (registerType === 'purchase_register') {
      const purchIdsSql = 'SELECT id FROM purchase_invoices WHERE gst_registration_id = ? AND return_period = ?';
      db.prepare(`UPDATE gstr2b_records SET matched_purchase_id = NULL, match_status = 'Pending', match_stage = NULL, taxable_diff_paise = 0, tax_diff_paise = 0, igst_diff_paise = 0, cgst_diff_paise = 0, sgst_diff_paise = 0, problem_category = NULL, problem_summary = NULL WHERE matched_purchase_id IN (${purchIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(`UPDATE itc_register SET purchase_invoice_id = NULL WHERE purchase_invoice_id IN (${purchIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(`DELETE FROM rcm_register WHERE purchase_invoice_id IN (${purchIdsSql})`).run(gstRegistrationId, returnPeriod);
      deletedRows = db
        .prepare('DELETE FROM purchase_invoices WHERE gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
      db.prepare(
        `DELETE FROM audit_exceptions
         WHERE gst_registration_id = ? AND return_period = ?
           AND audit_category IN ('Purchase Register Verification', 'Purchase GSTIN Check', 'Sec 17(5) Blocked ITC', 'Duplicate Purchase Claim', 'Purchase Tax Head / POS', 'GSTR-2B Reconciliation')`
      ).run(gstRegistrationId, returnPeriod);
    } else if (registerType === 'gstr2b') {
      const g2bIdsSql = 'SELECT id FROM gstr2b_records WHERE gst_registration_id = ? AND return_period = ?';
      db.prepare(`DELETE FROM ims_actions WHERE gstr2b_record_id IN (${g2bIdsSql})`).run(gstRegistrationId, returnPeriod);
      const itcIdsSql = `SELECT id FROM itc_register WHERE gstr2b_record_id IN (${g2bIdsSql})`;
      db.prepare(`DELETE FROM itc_reclaims WHERE reversal_id IN (SELECT id FROM itc_reversals WHERE itc_register_id IN (${itcIdsSql}))`).run(gstRegistrationId, returnPeriod);
      db.prepare(`DELETE FROM itc_reversals WHERE itc_register_id IN (${itcIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(`DELETE FROM itc_register WHERE gstr2b_record_id IN (${g2bIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(`UPDATE purchase_invoices SET matched_gstr2b_id = NULL, gstr2b_match_status = 'Pending 2B Check', gstr2b_diff_reason = NULL WHERE gst_registration_id = ? AND return_period = ?`).run(gstRegistrationId, returnPeriod);
      deletedRows = db
        .prepare('DELETE FROM gstr2b_records WHERE gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
      db.prepare(
        `DELETE FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'GSTR-2B Reconciliation'`
      ).run(gstRegistrationId, returnPeriod);
    } else if (registerType === 'isd_services') {
      const isdSvcIdsSql = 'SELECT id FROM isd_inward_services WHERE isd_gst_registration_id = ? AND return_period = ?';
      const isdItcIdsSql = `SELECT recipient_itc_register_id FROM isd_distributions WHERE isd_inward_service_id IN (${isdSvcIdsSql}) AND recipient_itc_register_id IS NOT NULL`;
      db.prepare(`DELETE FROM itc_reclaims WHERE reversal_id IN (SELECT id FROM itc_reversals WHERE itc_register_id IN (${isdItcIdsSql}))`).run(gstRegistrationId, returnPeriod);
      db.prepare(`DELETE FROM itc_reversals WHERE itc_register_id IN (${isdItcIdsSql})`).run(gstRegistrationId, returnPeriod);
      db.prepare(`DELETE FROM itc_register WHERE id IN (${isdItcIdsSql})`).run(gstRegistrationId, returnPeriod);
      deletedRows = db
        .prepare('DELETE FROM isd_inward_services WHERE isd_gst_registration_id = ? AND return_period = ?')
        .run(gstRegistrationId, returnPeriod).changes;
    } else {
      throw new Error(`Unsupported register type: ${registerType}`);
    }

    // Detach any cross-GSTIN rows still referencing batches of this GSTIN+period+type, then delete batches
    const batches = db
      .prepare('SELECT * FROM import_batches WHERE gst_registration_id = ? AND return_period = ? AND register_type = ?')
      .all(gstRegistrationId, returnPeriod, registerType) as any[];
    for (const b of batches) {
      const p = getBatchArchivePath(b, db);
      if (p) archivePaths.push(p);
      db.prepare('UPDATE sales_invoices SET import_batch_id = NULL, source_record_id = NULL WHERE import_batch_id = ?').run(b.id);
      db.prepare('UPDATE discounts SET import_batch_id = NULL WHERE import_batch_id = ?').run(b.id);
      db.prepare('UPDATE purchase_invoices SET import_batch_id = NULL, source_record_id = NULL WHERE import_batch_id = ?').run(b.id);
      db.prepare('UPDATE gstr2b_records SET import_batch_id = NULL WHERE import_batch_id = ?').run(b.id);
      db.prepare('UPDATE einvoice_records SET import_batch_id = NULL WHERE import_batch_id = ?').run(b.id);
      db.prepare('UPDATE eway_bills SET import_batch_id = NULL WHERE import_batch_id = ?').run(b.id);
      db.prepare('UPDATE isd_inward_services SET import_batch_id = NULL WHERE import_batch_id = ?').run(b.id);
      deletedBatches += db.prepare('DELETE FROM import_batches WHERE id = ?').run(b.id).changes;
    }

    logAuditEvent(actorUserId, actorUsername, 'CLEAR_REGISTER_FOR_REUPLOAD', registerType, `${gstRegistrationId}:${returnPeriod}`, null, {
      deletedRows,
      deletedBatches,
    });
  });
  tx();

  for (const p of archivePaths) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // ignore
    }
  }
  return { deletedRows, deletedBatches };
}

export function getRegisterRowCounts(gstRegistrationId: number, returnPeriod: string): Record<string, number> {
  const db = getDb();
  const count = (sql: string) => (db.prepare(sql).get(gstRegistrationId, returnPeriod) as { c: number }).c;
  return {
    sales_register: count('SELECT COUNT(*) as c FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?'),
    discount_register: count('SELECT COUNT(*) as c FROM discounts WHERE gst_registration_id = ? AND return_period = ?'),
    einvoice_portal: count('SELECT COUNT(*) as c FROM einvoice_records WHERE gst_registration_id = ? AND return_period = ?'),
    eway_bills: count('SELECT COUNT(*) as c FROM eway_bills WHERE gst_registration_id = ? AND return_period = ?'),
    purchase_register: count('SELECT COUNT(*) as c FROM purchase_invoices WHERE gst_registration_id = ? AND return_period = ?'),
    gstr2b: count('SELECT COUNT(*) as c FROM gstr2b_records WHERE gst_registration_id = ? AND return_period = ?'),
    isd_services: count('SELECT COUNT(*) as c FROM isd_inward_services WHERE isd_gst_registration_id = ? AND return_period = ?'),
  };
}

export function updateMappingProfile(
  id: number,
  payload: {
    profile_name: string;
    register_type: string;
    header_row_index?: number;
    worksheet_name?: string | null;
    column_mapping: Record<string, string>;
  },
  actorUserId: number,
  actorUsername: string
): void {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM import_mapping_profiles WHERE id = ?').get(id) as any;
  if (!existing) throw new Error('Mapping profile not found.');
  const cleanName = String(payload.profile_name || '').trim();
  if (!cleanName) throw new Error('Profile name is required.');

  const cleanedMapping: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload.column_mapping || {})) {
    if (String(v || '').trim()) cleanedMapping[k] = String(v).trim();
  }

  db.prepare(
    `UPDATE import_mapping_profiles
     SET profile_name = ?, register_type = ?, header_row_index = ?, worksheet_name = ?, column_mapping_json = ?
     WHERE id = ?`
  ).run(
    cleanName,
    String(payload.register_type || existing.register_type),
    Math.max(1, Math.round(parseSafeNumber(payload.header_row_index, existing.header_row_index || 1))),
    payload.worksheet_name ? String(payload.worksheet_name).trim() : null,
    JSON.stringify(cleanedMapping),
    id
  );
  logAuditEvent(actorUserId, actorUsername, 'UPDATE_MAPPING_PROFILE', 'import_mapping_profiles', id, existing, {
    profile_name: cleanName,
    register_type: payload.register_type,
  });
}

export function deleteMappingProfile(id: number, actorUserId: number, actorUsername: string): void {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM import_mapping_profiles WHERE id = ?').get(id) as any;
  if (!existing) throw new Error('Mapping profile not found.');
  db.prepare('DELETE FROM import_mapping_profiles WHERE id = ?').run(id);
  logAuditEvent(actorUserId, actorUsername, 'DELETE_MAPPING_PROFILE', 'import_mapping_profiles', id, existing, null);
}

export function moveRegisterPeriod(
  gstRegistrationId: number,
  registerType: string,
  fromPeriod: string,
  toPeriod: string,
  actorUserId: number,
  actorUsername: string
): { movedRows: number; movedBatches: number } {
  const db = getDb();
  if (!/^\d{6}$/.test(toPeriod)) throw new Error(`Invalid target return period: ${toPeriod}`);
  if (fromPeriod === toPeriod) throw new Error('Source and target return periods are the same.');
  assertPeriodUnlocked(db, gstRegistrationId, fromPeriod);
  assertPeriodUnlocked(db, gstRegistrationId, toPeriod);

  const reg = db.prepare('SELECT gstin FROM gst_registrations WHERE id = ?').get(gstRegistrationId) as { gstin: string } | undefined;
  if (!reg) throw new Error('GSTIN registration not found.');

  const batches = db
    .prepare('SELECT * FROM import_batches WHERE gst_registration_id = ? AND return_period = ? AND register_type = ?')
    .all(gstRegistrationId, fromPeriod, registerType) as any[];

  let movedRows = 0;
  let movedBatches = 0;

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
       VALUES (?, ?, ?, ?, 'Imported')`
    ).run(gstRegistrationId, getFyFromPeriod(toPeriod), toPeriod, toPeriod);

    if (registerType === 'sales_register') {
      db.prepare(
        `UPDATE stock_transfers SET return_period = ?
         WHERE from_gst_registration_id = ? AND return_period = ?
           AND challan_or_invoice_no IN (SELECT invoice_number FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?)`
      ).run(toPeriod, gstRegistrationId, fromPeriod, gstRegistrationId, fromPeriod);
      movedRows = db
        .prepare('UPDATE sales_invoices SET return_period = ? WHERE gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
    } else if (registerType === 'discount_register') {
      movedRows = db
        .prepare('UPDATE discounts SET return_period = ? WHERE gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
    } else if (registerType === 'einvoice_portal') {
      movedRows = db
        .prepare('UPDATE einvoice_records SET return_period = ? WHERE gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
    } else if (registerType === 'eway_bills') {
      movedRows = db
        .prepare('UPDATE eway_bills SET return_period = ? WHERE gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
    } else if (registerType === 'purchase_register') {
      movedRows = db
        .prepare('UPDATE purchase_invoices SET return_period = ? WHERE gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
    } else if (registerType === 'gstr2b') {
      movedRows = db
        .prepare('UPDATE gstr2b_records SET return_period = ? WHERE gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
    } else if (registerType === 'isd_services') {
      movedRows = db
        .prepare('UPDATE isd_inward_services SET return_period = ? WHERE isd_gst_registration_id = ? AND return_period = ?')
        .run(toPeriod, gstRegistrationId, fromPeriod).changes;
      db.prepare(
        `UPDATE itc_register SET return_period = ?
         WHERE id IN (
           SELECT recipient_itc_register_id FROM isd_distributions
           WHERE isd_gst_registration_id = ? AND return_period = ? AND recipient_itc_register_id IS NOT NULL
         )`
      ).run(toPeriod, gstRegistrationId, fromPeriod);
      db.prepare('UPDATE isd_distributions SET return_period = ? WHERE isd_gst_registration_id = ? AND return_period = ?').run(
        toPeriod,
        gstRegistrationId,
        fromPeriod
      );
    } else {
      throw new Error(`Unsupported register type: ${registerType}`);
    }

    for (const b of batches) {
      db.prepare('UPDATE source_records SET return_period = ? WHERE import_batch_id = ?').run(toPeriod, b.id);
      movedBatches += db.prepare('UPDATE import_batches SET return_period = ? WHERE id = ?').run(toPeriod, b.id).changes;
    }

    db.prepare(
      `UPDATE audit_exceptions SET return_period = ?
       WHERE gst_registration_id = ? AND return_period = ?
         AND audit_category IN (
           'GSTIN Validation', 'AUD-001 Sales Tax', 'AUD-001 Sales Verification', 'Sales Register Verification',
           'Purchase Register Verification', 'Purchase GSTIN Check', 'Sec 17(5) Blocked ITC', 'Duplicate Purchase Claim', 'Purchase Tax Head / POS',
           'GSTR-2B Reconciliation'
         )`
    ).run(toPeriod, gstRegistrationId, fromPeriod);

    logAuditEvent(actorUserId, actorUsername, 'MOVE_REGISTER_PERIOD', registerType, `${gstRegistrationId}:${fromPeriod}->${toPeriod}`, {
      fromPeriod,
    }, {
      toPeriod,
      movedRows,
      movedBatches,
    });
  });

  tx();

  // Relocate archived files to match new period folder
  const safeGstin = path.basename(reg.gstin);
  const safeTo = path.basename(toPeriod.replace(/[^0-9A-Za-z_-]/g, ''));
  const toDir = path.join(UPLOADS_DIR, safeGstin, safeTo);
  for (const b of batches) {
    const oldPath = getBatchArchivePath(b, db);
    if (oldPath && fs.existsSync(oldPath)) {
      try {
        fs.mkdirSync(toDir, { recursive: true });
        fs.renameSync(oldPath, path.join(toDir, path.basename(oldPath)));
      } catch {
        // ignore archive relocation failure
      }
    }
  }

  return { movedRows, movedBatches };
}


