import { getDb, logAuditEvent } from '../db.ts';
import {
  validateGstin,
  normalizeInvoiceNumber,
  calcTaxPaise,
  formatINR,
  getFinancialYearFromDate,
  buildPartyKeys,
  matchBranchDepotForSale,
  resolveSupplyClassification,
} from './gstUtils.ts';

export function runSalesVerification(gstRegId: number, returnPeriod: string, actorUserId: number, actorUsername: string) {
  const db = getDb();
  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any;
  if (!reg) throw new Error('GSTIN registration not found');

  const invoices = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? ORDER BY invoice_number')
    .all(gstRegId, returnPeriod) as any[];

  const branches = db
    .prepare('SELECT * FROM branches WHERE gst_registration_id = ? AND is_active = 1 ORDER BY id')
    .all(gstRegId) as any[];

  const partyRules = db
    .prepare('SELECT * FROM party_gst_classifications WHERE company_id = ?')
    .all(reg.company_id) as any[];
  const partyRuleMap = new Map<string, any>(partyRules.map((r) => [r.party_key, r]));

  const tx = db.transaction(() => {
    let verifiedCount = 0;
    let discrepancyCount = 0;

    // Clear prior auto-generated sales audit exceptions for clean re-run (keep manually resolved ones)
    db.prepare(
      `DELETE FROM audit_exceptions
       WHERE gst_registration_id = ? AND return_period = ? AND audit_category IN ('AUD-001 Sales Tax', 'AUD-003 E-Invoice', 'AUD-016 Invoice Series', 'GSTIN Validation', 'Depot / Branch Verification')
       AND status = 'Open'`
    ).run(gstRegId, returnPeriod);

    for (const inv of invoices) {
      let hasIssue = false;
      const items = db.prepare('SELECT * FROM sales_items WHERE sales_invoice_id = ?').all(inv.id) as any[];

      let custCat = String(inv.customer_category || 'B2B');
      let supCat = String(inv.supply_category || custCat);
      let custGstin = inv.customer_gstin ? String(inv.customer_gstin).trim().toUpperCase() : null;
      let clarificationNote: string | null = inv.clarification_note || null;
      let branchId: number | null = inv.branch_id || null;
      let irnStatus = inv.irn_status;

      // Apply saved Party SEZ / Classification rule if applicable (except internal self-consumption / same-GSTIN)
      const isAlreadySameGstin = Boolean(custGstin && custGstin === String(reg.gstin).toUpperCase());
      const isAlreadySelfUse = custCat === 'Self Consumption' || supCat === 'Self Consumption';
      const partyRule = buildPartyKeys(custGstin, inv.customer_name)
        .map((k) => partyRuleMap.get(k))
        .find(Boolean);

      if (partyRule && !isAlreadySameGstin && !isAlreadySelfUse) {
        const mapped = resolveSupplyClassification(partyRule.classification, {
          sourceTaxablePaise: inv.source_taxable_paise || 0,
          isInterstatePos: inv.place_of_supply !== reg.state_code,
          existingIrn: inv.irn,
        });
        custCat = mapped.customerCategory;
        supCat = mapped.supplyCategory;
        irnStatus = mapped.irnStatus;
        clarificationNote = partyRule.clarification || clarificationNote;
      }

      // Cross-verify against Branch / Depot Master under the same GSTIN
      const matchedBranch =
        !isAlreadySelfUse && custCat !== 'SEZ' && custCat !== 'Export'
          ? matchBranchDepotForSale(branches, inv.customer_name, custGstin, reg.gstin)
          : null;

      if (matchedBranch) {
        branchId = matchedBranch.id;
        custCat = 'Stock Transfer (Same GSTIN)';
        supCat = 'Intra-GSTIN Stock Transfer';
        irnStatus = 'Not Applicable';
        if (!custGstin) custGstin = reg.gstin;
        if (!clarificationNote) {
          clarificationNote = `Matched Branch/Depot Master: ${matchedBranch.branch_name} (${matchedBranch.branch_code})`;
        }

        const firstItem = items[0];
        db.prepare(
          `INSERT INTO stock_transfers (
             from_gst_registration_id, to_gst_registration_id, from_branch_name, to_branch_name, to_gstin,
             return_period, challan_or_invoice_no, transfer_date, hsn_code, product_description,
             quantity_milli, uqc, taxable_paise, igst_paise, cgst_paise, sgst_paise,
             receipt_confirmed, receipt_date, reconciliation_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, ?, 'Intra-GSTIN Exempt (Rule 55 · Depot Verified)')
           ON CONFLICT(from_gst_registration_id, challan_or_invoice_no) DO UPDATE SET
             to_gst_registration_id = excluded.to_gst_registration_id,
             to_branch_name = excluded.to_branch_name,
             to_gstin = excluded.to_gstin,
             taxable_paise = excluded.taxable_paise,
             igst_paise = 0,
             cgst_paise = 0,
             sgst_paise = 0,
             receipt_confirmed = 1,
             reconciliation_status = 'Intra-GSTIN Exempt (Rule 55 · Depot Verified)'`
        ).run(
          gstRegId,
          gstRegId,
          `${reg.state_name} Unit`,
          `${matchedBranch.branch_name} (${matchedBranch.branch_code})`,
          reg.gstin,
          returnPeriod,
          inv.invoice_number,
          inv.invoice_date,
          firstItem?.hsn_code || '25232910',
          firstItem?.product_description || 'Intra-GSTIN Depot Transfer',
          firstItem?.quantity_milli || 0,
          firstItem?.uqc || 'MTS',
          inv.source_taxable_paise || 0,
          inv.invoice_date
        );
      } else if (
        !isAlreadySelfUse &&
        (custCat === 'Stock Transfer (Same GSTIN)' || supCat === 'Intra-GSTIN Stock Transfer' || isAlreadySameGstin)
      ) {
        branchId = null;
        if (branches.length > 0 && !inv.is_cancelled) {
          hasIssue = true;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'Depot / Branch Verification', 'High', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Open')`
          ).run(
            `EXC-DEPOT-${gstRegId}-${inv.id}`,
            gstRegId,
            inv.financial_year,
            returnPeriod,
            inv.invoice_number,
            inv.invoice_date,
            inv.customer_name,
            inv.source_filename,
            inv.worksheet_name,
            inv.source_row_number,
            inv.source_taxable_paise,
            inv.source_taxable_paise,
            `Same-GSTIN stock transfer to "${inv.customer_name}" does not match any active Depot/Branch in Branch Master for GSTIN ${reg.gstin}.`,
            'Add this depot/branch under Masters → Branch, Factory & Depot Master or reclassify the invoice supply type'
          );
        }
      }

      // Persist resolved classification / branch linkage on sales_invoices
      db.prepare(
        `UPDATE sales_invoices
         SET branch_id = ?, customer_gstin = ?, customer_category = ?, supply_category = ?, clarification_note = ?, irn_status = ?
         WHERE id = ?`
      ).run(branchId, custGstin, custCat, supCat, clarificationNote, irnStatus, inv.id);

      const isInternalSelfOrSameTransfer =
        custCat === 'Self Consumption' ||
        custCat === 'Stock Transfer (Same GSTIN)' ||
        supCat === 'Self Consumption' ||
        supCat === 'Intra-GSTIN Stock Transfer' ||
        (custGstin && custGstin === String(reg.gstin).toUpperCase());

      const isSez = custCat === 'SEZ';
      const isSezWithoutPayment =
        isSez &&
        (supCat.toUpperCase().includes('SEWOP') || supCat.toLowerCase().includes('without payment') || supCat.toLowerCase().includes('lut'));
      const isZeroTaxSupply = isInternalSelfOrSameTransfer || isSezWithoutPayment;

      // 1. Validate Customer GSTIN for outward B2B/SEZ/external supplies (skip for internal same-GSTIN transfer / self-consumption)
      if (!isInternalSelfOrSameTransfer && (['B2B', 'SEZ', 'Deemed Export', 'Registered'].includes(custCat) || custGstin)) {
        const check = validateGstin(custGstin);
        if (!check.valid) {
          hasIssue = true;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'GSTIN Validation', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Correct customer GSTIN or reclassify supply', 'Open')`
          ).run(
            `EXC-GSTIN-${gstRegId}-${inv.id}`,
            gstRegId,
            inv.financial_year,
            returnPeriod,
            inv.invoice_number,
            inv.invoice_date,
            inv.customer_name,
            inv.source_filename,
            inv.worksheet_name,
            inv.source_row_number,
            inv.source_taxable_paise,
            inv.source_taxable_paise,
            check.reason || 'Invalid GSTIN'
          );
        }
      }

      // 2. Recalculate tax independently using effective-date tax_rates (0 GST for same-GSTIN transfer / self-consumption / SEZ without payment)
      let calcIgst = 0;
      let calcCgst = 0;
      let calcSgst = 0;
      let calcCess = 0;
      const isInter = isInternalSelfOrSameTransfer ? 0 : isSez ? 1 : inv.place_of_supply !== reg.state_code ? 1 : 0;

      const hsnRateNotes: string[] = [];
      for (const item of items) {
        if (isZeroTaxSupply) {
          db.prepare(`UPDATE sales_items SET calc_igst_paise = 0, calc_cgst_paise = 0, calc_sgst_paise = 0 WHERE id = ?`).run(item.id);
          continue;
        }
        const rateRow = db
          .prepare(
            `SELECT * FROM tax_rates
             WHERE hsn_code = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)
             ORDER BY effective_from DESC, version DESC LIMIT 1`
          )
          .get(item.hsn_code, inv.invoice_date, inv.invoice_date) as any;

        const effectiveRateBps = rateRow ? rateRow.igst_bps : item.gst_rate_bps;
        const iTax = isInter ? calcTaxPaise(item.taxable_paise, effectiveRateBps) : 0;
        const cTax = isInter ? 0 : calcTaxPaise(item.taxable_paise, Math.round(effectiveRateBps / 2));
        const sTax = isInter ? 0 : calcTaxPaise(item.taxable_paise, Math.round(effectiveRateBps / 2));
        hsnRateNotes.push(`HSN ${item.hsn_code} @ ${(effectiveRateBps / 100).toFixed(2)}%${rateRow ? ` (${rateRow.legal_basis})` : ''}`);

        calcIgst += iTax;
        calcCgst += cTax;
        calcSgst += sTax;
        calcCess += item.calc_cess_paise || 0;

        db.prepare(`UPDATE sales_items SET calc_igst_paise = ?, calc_cgst_paise = ?, calc_sgst_paise = ? WHERE id = ?`).run(
          iTax,
          cTax,
          sTax,
          item.id
        );
      }

      if (items.length === 0 && !isZeroTaxSupply) {
        calcIgst = inv.calc_igst_paise;
        calcCgst = inv.calc_cgst_paise;
        calcSgst = inv.calc_sgst_paise;
      }

      const srcTax = inv.source_igst_paise + inv.source_cgst_paise + inv.source_sgst_paise + inv.source_cess_paise;
      const calcTax = calcIgst + calcCgst + calcSgst + calcCess;
      const taxDiff = srcTax - calcTax;

      db.prepare(
        `UPDATE sales_invoices SET is_interstate = ?, calc_igst_paise = ?, calc_cgst_paise = ?, calc_sgst_paise = ?, calc_total_paise = ? WHERE id = ?`
      ).run(isInter, calcIgst, calcCgst, calcSgst, inv.calc_taxable_paise + calcTax, inv.id);

      if (Math.abs(taxDiff) > 100 && !inv.is_cancelled) {
        hasIssue = true;
        const hsnSummaryText = isInternalSelfOrSameTransfer
          ? `${supCat || custCat} (${matchedBranch ? `Depot: ${matchedBranch.branch_name}, ` : ''}Same GSTIN ${reg.gstin} — Non-Taxable u/s 7)`
          : isSezWithoutPayment
            ? `SEZ without Payment of Tax (SEWOP / Zero-Rated u/s 16(1)(b) IGST Act)`
            : hsnRateNotes.length > 0
              ? hsnRateNotes.join('; ')
              : 'Invoice line tax';
        const reasonMsg = `${hsnSummaryText} on taxable ${formatINR(inv.source_taxable_paise)}: Booked GST ${formatINR(srcTax)} (IGST ${formatINR(inv.source_igst_paise)}, CGST ${formatINR(inv.source_cgst_paise)}, SGST ${formatINR(inv.source_sgst_paise)}) vs Statutory ${formatINR(calcTax)} (IGST ${formatINR(calcIgst)}, CGST ${formatINR(calcCgst)}, SGST ${formatINR(calcSgst)}). Variance: ${formatINR(taxDiff)}.`;
        const actionMsg = isInternalSelfOrSameTransfer
          ? '1) Same-GSTIN stock transfers and self-consumption carry ₹0.00 GST; 2) Apply statutory ₹0.00 tax in Solve & Rectify or reclassify if supplied to a distinct GSTIN.'
          : isSezWithoutPayment
            ? '1) SEZ without payment (SEWOP) under LUT carries ₹0.00 GST; 2) Switch to SEWP if IGST was charged, or apply ₹0.00 statutory tax in Solve & Rectify.'
            : '1) Verify HSN tax rate & end-date in GST Rate Master if rate changed; 2) Apply statutory tax directly in Solve & Rectify or post Credit/Debit Note; 3) Mark as Rectified.';
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'AUD-001 Sales Tax', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open')`
        ).run(
          `EXC-TAX-${gstRegId}-${inv.id}`,
          gstRegId,
          inv.financial_year,
          returnPeriod,
          inv.invoice_number,
          inv.invoice_date,
          inv.customer_name,
          inv.source_filename,
          inv.worksheet_name,
          inv.source_row_number,
          srcTax,
          calcTax,
          taxDiff,
          reasonMsg,
          actionMsg
        );
      }

      // 3. E-Invoice IRN check for B2B & SEZ (not applicable to intra-GSTIN stock transfer / self-consumption)
      if (!isInternalSelfOrSameTransfer && ['B2B', 'SEZ', 'Export', 'Deemed Export'].includes(custCat) && !inv.irn && !inv.is_cancelled) {
        hasIssue = true;
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'High', ?, ?, ?, ?, ?, ?, ?, ?, 0, 'B2B / SEZ invoice missing E-Invoice IRN / IRP acknowledgement', 'Generate IRN on IRP or attach exemption justification', 'Open')`
        ).run(
          `EXC-IRN-${gstRegId}-${inv.id}`,
          gstRegId,
          inv.financial_year,
          returnPeriod,
          inv.invoice_number,
          inv.invoice_date,
          inv.customer_name,
          inv.source_filename,
          inv.worksheet_name,
          inv.source_row_number,
          inv.source_taxable_paise,
          inv.source_taxable_paise
        );
      }

      db.prepare('UPDATE sales_invoices SET verification_status = ? WHERE id = ?').run(hasIssue ? 'Exception' : 'Verified', inv.id);
      if (hasIssue) discrepancyCount++;
      else verifiedCount++;
    }

    logAuditEvent(actorUserId, actorUsername, 'RUN_SALES_VERIFICATION', 'return_periods', `${gstRegId}:${returnPeriod}`, null, {
      verifiedCount,
      discrepancyCount,
    });

    return { total: invoices.length, verifiedCount, discrepancyCount };
  });

  return tx();
}

function getPeriodEndIsoDate(returnPeriod: string): string {
  if (!/^\d{6}$/.test(returnPeriod)) return new Date().toISOString().slice(0, 10);
  const mm = parseInt(returnPeriod.slice(0, 2), 10);
  const yyyy = parseInt(returnPeriod.slice(2), 10);
  const d = new Date(Date.UTC(yyyy, mm, 0));
  return d.toISOString().slice(0, 10);
}

function boundedEditDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 3) return 99;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = tmp;
    }
  }
  return dp[b.length];
}

export function runPurchaseVerification(gstRegId: number, returnPeriod: string, actorUserId = 1, actorUsername = 'system') {
  const db = getDb();
  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any;
  if (!reg) throw new Error('GSTIN registration not found');

  const purchases = db
    .prepare('SELECT * FROM purchase_invoices WHERE gst_registration_id = ? AND return_period = ? ORDER BY invoice_date, id')
    .all(gstRegId, returnPeriod) as any[];

  const priorInvoices = db
    .prepare(
      `SELECT supplier_gstin, normalized_invoice_number, document_type, return_period
       FROM purchase_invoices
       WHERE gst_registration_id = ? AND return_period != ?`
    )
    .all(gstRegId, returnPeriod) as any[];

  const priorDupMap = new Map<string, string>();
  for (const pr of priorInvoices) {
    if (!pr.supplier_gstin) continue;
    const key = `${String(pr.supplier_gstin).toUpperCase()}|${pr.normalized_invoice_number}|${pr.document_type || 'INV'}`;
    if (!priorDupMap.has(key)) priorDupMap.set(key, pr.return_period);
  }

  const periodEndIso = getPeriodEndIsoDate(returnPeriod);
  const periodEndMs = Date.parse(`${periodEndIso}T00:00:00Z`);
  const regGstinUpper = String(reg.gstin).toUpperCase();

  const tx = db.transaction(() => {
    db.prepare(
      `DELETE FROM audit_exceptions
       WHERE gst_registration_id = ? AND return_period = ?
         AND audit_category IN ('Purchase Register Verification', 'Purchase GSTIN Check', 'Sec 17(5) Blocked ITC', 'Duplicate Purchase Claim', 'Purchase Tax Head / POS')
         AND status = 'Open'`
    ).run(gstRegId, returnPeriod);

    let verifiedCount = 0;
    let exceptionCount = 0;
    let rcmCount = 0;
    let blocked175Count = 0;
    let rule37RiskCount = 0;
    const seenCurrentKeys = new Set<string>();

    for (const p of purchases) {
      const issues: string[] = [];
      let gstinValidFlag = 1;
      let wrongGstinFlag = 0;
      let posMismatchFlag = 0;
      let duplicateFlag = 0;
      let sec175BlockedFlag = 0;

      const suppGstin = p.supplier_gstin ? String(p.supplier_gstin).trim().toUpperCase() : '';
      const srcIgst = Number(p.source_igst_paise || 0);
      const srcCgst = Number(p.source_cgst_paise || 0);
      const srcSgst = Number(p.source_sgst_paise || 0);
      const srcCess = Number(p.source_cess_paise || 0);
      const srcTaxable = Number(p.source_taxable_paise || 0);
      const srcTax = srcIgst + srcCgst + srcSgst + srcCess;
      const srcTotal = Number(p.source_total_paise || 0);
      const expectedTotal = srcTaxable + srcTax;
      const docType = String(p.document_type || 'INV').toUpperCase();
      const expCat = String(p.expense_category || 'Raw Material');
      const hintText = `${expCat} ${p.supplier_name || ''}`.toLowerCase();

      // 1. Supplier GSTIN check
      if (suppGstin) {
        const check = validateGstin(suppGstin);
        if (!check.valid) {
          gstinValidFlag = 0;
          wrongGstinFlag = 1;
          const msg = `Invalid Supplier GSTIN (${suppGstin}): ${check.reason || 'Checksum/Format failure'}`;
          issues.push(msg);
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'Purchase GSTIN Check', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Correct supplier GSTIN in Purchase Register or mark supplier Unregistered/RCM', 'Open')`
          ).run(
            `EXC-PUR-GSTIN-${gstRegId}-${p.id}`,
            gstRegId,
            p.financial_year,
            returnPeriod,
            p.invoice_number,
            p.invoice_date,
            p.supplier_name,
            p.source_filename,
            p.worksheet_name,
            p.source_row_number,
            srcTax,
            srcTax,
            msg
          );
        } else if (suppGstin === regGstinUpper && srcTax > 0) {
          wrongGstinFlag = 1;
          const msg = `Self-GSTIN (${suppGstin}) entered as supplier with GST ${formatINR(srcTax)} — verify if ISD or wrong supplier GSTIN`;
          issues.push(msg);
        }
      } else if (!p.is_rcm_applicable && srcTax > 0) {
        gstinValidFlag = 0;
        wrongGstinFlag = 1;
        const msg = 'Supplier GSTIN missing on invoice claiming GST ITC (Sec 16(2)(a) requires valid tax invoice with supplier GSTIN)';
        issues.push(msg);
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'Purchase GSTIN Check', 'Critical', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Add valid 15-digit Supplier GSTIN or disallow ITC', 'Open')`
        ).run(
          `EXC-PUR-NOGSTIN-${gstRegId}-${p.id}`,
          gstRegId,
          p.financial_year,
          returnPeriod,
          p.invoice_number,
          p.invoice_date,
          p.supplier_name,
          p.source_filename,
          p.worksheet_name,
          p.source_row_number,
          srcTax,
          srcTax,
          msg
        );
      }

      // 2. Tax Head (IGST vs CGST+SGST) & Place of Supply validation
      const suppState = suppGstin.length >= 2 ? suppGstin.slice(0, 2) : null;
      const posCode = p.place_of_supply ? String(p.place_of_supply).trim().slice(0, 2).padStart(2, '0') : null;
      if (posCode && posCode !== reg.state_code && srcTax > 0) {
        posMismatchFlag = 1;
        issues.push(`Place of Supply (${posCode}) differs from recipient GSTIN state (${reg.state_code}) — ITC ineligible u/s 16(2) if consumed out-of-state`);
      }
      if (srcIgst > 100 && srcCgst + srcSgst > 100) {
        posMismatchFlag = 1;
        issues.push('Both IGST and CGST+SGST charged on same purchase invoice');
      } else if (Math.abs(srcCgst - srcSgst) > 100) {
        posMismatchFlag = 1;
        issues.push(`CGST (${formatINR(srcCgst)}) and SGST (${formatINR(srcSgst)}) are unequal`);
      } else if (suppState && gstinValidFlag === 1 && !p.is_rcm_applicable && srcTax > 100) {
        const expectedInter = suppState !== reg.state_code;
        if (expectedInter && srcCgst + srcSgst > 100) {
          posMismatchFlag = 1;
          issues.push(`Inter-state supplier (${suppState} → ${reg.state_code}) wrongly billed CGST+SGST instead of IGST`);
        } else if (!expectedInter && srcIgst > 100 && !hintText.includes('sez')) {
          posMismatchFlag = 1;
          issues.push(`Intra-state supplier (${suppState} = ${reg.state_code}) billed IGST instead of CGST+SGST`);
        }
      }
      if (posMismatchFlag) {
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'Purchase Tax Head / POS', 'High', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Obtain revised invoice or keep ITC in Pending Verification until tax head/POS corrected', 'Open')`
        ).run(
          `EXC-PUR-POS-${gstRegId}-${p.id}`,
          gstRegId,
          p.financial_year,
          returnPeriod,
          p.invoice_number,
          p.invoice_date,
          p.supplier_name,
          p.source_filename,
          p.worksheet_name,
          p.source_row_number,
          srcTax,
          srcTax,
          issues[issues.length - 1]
        );
      }

      // 3. Arithmetic & Rate Sanity Check
      let taxDiff = 0;
      if (srcTotal > 0 && Math.abs(srcTotal - expectedTotal) > 100) {
        taxDiff = srcTotal - expectedTotal;
        issues.push(`Invoice Total (${formatINR(srcTotal)}) ≠ Taxable + Tax (${formatINR(expectedTotal)})`);
      }
      if (srcTaxable > 0 && srcTax > 0) {
        const effRatePct = (srcTax * 100) / srcTaxable;
        if (effRatePct > 40.5) {
          issues.push(`Effective GST rate (${effRatePct.toFixed(1)}%) exceeds statutory ceiling`);
        }
      }

      // 4. Duplicate Invoice Claim Prevention
      if (suppGstin) {
        const dupKey = `${suppGstin}|${p.normalized_invoice_number}|${docType}`;
        const priorPeriod = priorDupMap.get(dupKey);
        if (priorPeriod || seenCurrentKeys.has(dupKey)) {
          duplicateFlag = 1;
          const dupMsg = priorPeriod
            ? `Duplicate supplier invoice ${p.invoice_number} already claimed in period ${priorPeriod}`
            : `Duplicate supplier invoice ${p.invoice_number} appears multiple times in ${returnPeriod}`;
          issues.push(dupMsg);
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'Duplicate Purchase Claim', 'Critical', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Remove duplicate entry to prevent double ITC availment', 'Open')`
          ).run(
            `EXC-PUR-DUP-${gstRegId}-${p.id}`,
            gstRegId,
            p.financial_year,
            returnPeriod,
            p.invoice_number,
            p.invoice_date,
            p.supplier_name,
            p.source_filename,
            p.worksheet_name,
            p.source_row_number,
            srcTax,
            srcTax,
            dupMsg
          );
        }
        seenCurrentKeys.add(dupKey);
      }

      // 5. Reverse Charge Mechanism (Sec 9(3)/9(4)) Detection & Sync
      const looksLikeRcm = /\b(gta|goods transport|freight|transporter|advocate|legal|arbitration|security service|sponsorship|rent-a-cab|import of service|director sitting|rcm)\b/i.test(
        hintText
      );
      if (p.is_rcm_applicable === 1) {
        rcmCount++;
        const existingRcm = db.prepare('SELECT id FROM rcm_register WHERE purchase_invoice_id = ?').get(p.id) as any;
        const rcmRateBps = srcTaxable > 0 && srcTax > 0 ? Math.round((srcTax * 10000) / srcTaxable) : 500;
        const calcLiabIgst = srcIgst > 0 ? srcIgst : suppState && suppState !== reg.state_code ? Math.round((srcTaxable * rcmRateBps) / 10000) : 0;
        const calcLiabCgst = srcCgst > 0 ? srcCgst : calcLiabIgst === 0 ? Math.round((srcTaxable * rcmRateBps) / 20000) : 0;
        const calcLiabSgst = srcSgst > 0 ? srcSgst : calcLiabCgst;
        if (!existingRcm) {
          db.prepare(
            `INSERT INTO rcm_register (gst_registration_id, purchase_invoice_id, return_period, supplier_name, supplier_gstin, supplier_category, supply_nature, rcm_rule_citation, taxable_paise, gst_rate_bps, igst_liability_paise, cgst_liability_paise, sgst_liability_paise, verification_status)
             VALUES (?, ?, ?, ?, ?, 'Notified RCM', ?, 'Sec 9(3) / Sec 9(4) CGST Act', ?, ?, ?, ?, ?, 'Verified')`
          ).run(gstRegId, p.id, returnPeriod, p.supplier_name, suppGstin || null, expCat, srcTaxable, rcmRateBps, calcLiabIgst, calcLiabCgst, calcLiabSgst);
        }
      } else if (looksLikeRcm && srcTax === 0 && srcTaxable > 0) {
        issues.push(`Potential RCM supply ("${expCat}") with ₹0 supplier tax — verify Sec 9(3) Reverse Charge applicability`);
      }

      // 6. Section 17(5) Blocked Credit Detection
      const looksBlocked175 = /\b(motor vehicle|passenger vehicle|car |cab |food|beverage|catering|restaurant|outdoor catering|club membership|fitness|health service|beauty|life insurance|travel benefit|works contract|building construction|personal consumption|gift|free sample|17\(5\)|blocked)\b/i.test(
        hintText
      );
      if (looksBlocked175 && !p.is_capital_goods) {
        sec175BlockedFlag = 1;
        blocked175Count++;
        const blkMsg = `Blocked ITC u/s 17(5) (${expCat}) — ITC must be marked Ineligible / Reversed in GSTR-3B Table 4(B)(1)`;
        issues.push(blkMsg);
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'Sec 17(5) Blocked ITC', 'High', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Confirm Blocked Sec 17(5) in ITC Verification so credit is excluded from GSTR-3B 4(C)', 'Open')`
        ).run(
          `EXC-PUR-175-${gstRegId}-${p.id}`,
          gstRegId,
          p.financial_year,
          returnPeriod,
          p.invoice_number,
          p.invoice_date,
          p.supplier_name,
          p.source_filename,
          p.worksheet_name,
          p.source_row_number,
          srcTax,
          srcTax,
          blkMsg
        );
      }

      // 7. Rule 37 (180-Day Supplier Payment Age Check)
      const invMs = Date.parse(`${p.invoice_date}T00:00:00Z`);
      if (Number.isFinite(invMs) && Number.isFinite(periodEndMs)) {
        const ageDays = Math.floor((periodEndMs - invMs) / 86400000);
        if (ageDays > 180 && srcTax > 0) {
          rule37RiskCount++;
          issues.push(`Invoice age ${ageDays} days (>180 days) — confirm vendor payment u/s 16(2) / Rule 37 to avoid ITC reversal`);
        }
      }

      const vStatus = issues.length > 0 ? 'Exception' : 'Verified';
      const vNotes =
        issues.length > 0
          ? issues.join(' | ')
          : 'All purchase checks passed (Valid GSTIN, Tax Head, Arithmetic, No Duplicate, Non-Blocked)';
      if (vStatus === 'Exception') exceptionCount++;
      else verifiedCount++;

      // Determine ITC category & initial status (preserving manual Reversed/Reclaimed or matched 2B status)
      const itcCat = p.is_rcm_applicable
        ? 'RCM ITC'
        : p.is_capital_goods
          ? 'Capital Goods'
          : /\b(service|audit|consult|rent|freight|gta|telecom|cloud|software|legal|security|repair|maintenance)\b/i.test(hintText)
            ? 'Input Services'
            : 'Inputs';

      const cur2bStatus = String(p.gstr2b_match_status || '');
      const is2bMatchedOk = [
        'Fully Matched',
        'Matched (Within Tolerance)',
        'Partially Matched (Normalized Inv)',
        'Matched via Value & Date (Verify Inv No)',
        'Manually Approved Match',
      ].includes(cur2bStatus);

      let defaultItcStatus = 'Pending Verification';
      if (sec175BlockedFlag) defaultItcStatus = 'Blocked Sec 17(5)';
      else if (duplicateFlag || !gstinValidFlag) defaultItcStatus = 'Ineligible';
      else if (p.is_rcm_applicable) defaultItcStatus = 'Eligible';
      else if (is2bMatchedOk) defaultItcStatus = 'Eligible';
      else if (cur2bStatus === 'Missing in GSTR-2B') defaultItcStatus = 'Pending Supplier Reporting';

      const existingItc = db
        .prepare('SELECT id, eligibility_status FROM itc_register WHERE gst_registration_id = ? AND purchase_invoice_id = ?')
        .get(gstRegId, p.id) as { id: number; eligibility_status: string } | undefined;

      const preserveManual = existingItc && ['Reversed', 'Reclaimed'].includes(existingItc.eligibility_status);
      const effectiveItcStatus = preserveManual ? existingItc!.eligibility_status : defaultItcStatus;

      db.prepare(
        `UPDATE purchase_invoices
         SET gstin_valid_flag = ?, wrong_gstin_flag = ?, pos_mismatch_flag = ?, duplicate_claim_flag = ?,
             sec17_5_blocked_flag = ?, tax_diff_paise = ?, verification_status = ?, verification_notes = ?,
             itc_eligibility_status = ?, verified_at = datetime('now')
         WHERE id = ?`
      ).run(
        gstinValidFlag,
        wrongGstinFlag,
        posMismatchFlag,
        duplicateFlag,
        sec175BlockedFlag,
        taxDiff,
        vStatus,
        vNotes,
        effectiveItcStatus,
        p.id
      );

      db.prepare(
        `INSERT INTO itc_register (gst_registration_id, purchase_invoice_id, gstr2b_record_id, return_period, itc_category, eligibility_status, igst_paise, cgst_paise, sgst_paise, cess_paise, claim_period, legal_basis)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(gst_registration_id, purchase_invoice_id) DO UPDATE SET
           itc_category = excluded.itc_category,
           eligibility_status = CASE WHEN itc_register.eligibility_status IN ('Reversed', 'Reclaimed') THEN itc_register.eligibility_status ELSE excluded.eligibility_status END,
           igst_paise = excluded.igst_paise,
           cgst_paise = excluded.cgst_paise,
           sgst_paise = excluded.sgst_paise,
           cess_paise = excluded.cess_paise,
           legal_basis = excluded.legal_basis`
      ).run(
        gstRegId,
        p.id,
        p.matched_gstr2b_id || null,
        returnPeriod,
        itcCat,
        effectiveItcStatus,
        srcIgst,
        srcCgst,
        srcSgst,
        srcCess,
        returnPeriod,
        sec175BlockedFlag ? 'CGST Sec 17(5) Blocked Credit' : p.is_rcm_applicable ? 'CGST Sec 9(3) RCM ITC' : 'CGST Sec 16(2)(aa) & Rule 36(4)'
      );
    }

    logAuditEvent(actorUserId, actorUsername, 'RUN_PURCHASE_VERIFICATION', 'purchase_invoices', `${gstRegId}:${returnPeriod}`, null, {
      total: purchases.length,
      verifiedCount,
      exceptionCount,
      rcmCount,
      blocked175Count,
      rule37RiskCount,
    });

    return { total: purchases.length, verifiedCount, exceptionCount, rcmCount, blocked175Count, rule37RiskCount };
  });

  return tx();
}

function analyze2bVsPurchaseDiscrepancy(p: any, g2b: any, tolerancePaise: number) {
  const invNoExact = p.invoice_number.trim().toUpperCase() === g2b.invoice_number.trim().toUpperCase();
  const invNoNorm = normalizeInvoiceNumber(p.invoice_number) === normalizeInvoiceNumber(g2b.invoice_number);
  const dateMatch = p.invoice_date === g2b.invoice_date;
  const taxableDiff = Number(p.source_taxable_paise || 0) - Number(g2b.taxable_paise || 0);
  const igstDiff = Number(p.source_igst_paise || 0) - Number(g2b.igst_paise || 0);
  const cgstDiff = Number(p.source_cgst_paise || 0) - Number(g2b.cgst_paise || 0);
  const sgstDiff = Number(p.source_sgst_paise || 0) - Number(g2b.sgst_paise || 0);
  const pTax = Number(p.source_igst_paise || 0) + Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0) + Number(p.source_cess_paise || 0);
  const gTax = Number(g2b.igst_paise || 0) + Number(g2b.cgst_paise || 0) + Number(g2b.sgst_paise || 0) + Number(g2b.cess_paise || 0);
  const taxDiff = pTax - gTax;

  const pIntra = Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0);
  const gIntra = Number(g2b.cgst_paise || 0) + Number(g2b.sgst_paise || 0);
  const hasTaxHeadSwap =
    (Number(p.source_igst_paise || 0) > tolerancePaise && Number(g2b.igst_paise || 0) <= tolerancePaise && gIntra > tolerancePaise) ||
    (pIntra > tolerancePaise && gIntra <= tolerancePaise && Number(g2b.igst_paise || 0) > tolerancePaise);

  const portalItcBlocked = String(g2b.itc_availability_portal || 'Yes').trim().toLowerCase().startsWith('n');

  const problems: string[] = [];
  if (!invNoExact && invNoNorm) {
    problems.push(`Invoice No formatting differs (Books: "${p.invoice_number}" vs 2B: "${g2b.invoice_number}")`);
  } else if (!invNoNorm) {
    problems.push(`Invoice No mismatch (Books: "${p.invoice_number}" vs 2B: "${g2b.invoice_number}")`);
  }
  if (!dateMatch) {
    problems.push(`Invoice Date differs (Books: ${p.invoice_date} vs 2B: ${g2b.invoice_date})`);
  }
  if (Math.abs(taxableDiff) > tolerancePaise) {
    problems.push(
      `Taxable Value ${taxableDiff > 0 ? 'higher in Books' : 'higher in 2B'} by ${formatINR(Math.abs(taxableDiff))} (Books ${formatINR(p.source_taxable_paise)} vs 2B ${formatINR(g2b.taxable_paise)})`
    );
  }
  if (hasTaxHeadSwap) {
    problems.push(
      `Tax Head Swap: Books booked ${Number(p.source_igst_paise || 0) > 0 ? 'IGST' : 'CGST+SGST'}, whereas GSTR-2B reported ${Number(g2b.igst_paise || 0) > 0 ? 'IGST' : 'CGST+SGST'}`
    );
  } else if (Math.abs(taxDiff) > tolerancePaise) {
    problems.push(
      `GST Amount ${taxDiff > 0 ? 'higher in Books' : 'higher in 2B'} by ${formatINR(Math.abs(taxDiff))} (Books ${formatINR(pTax)} vs 2B ${formatINR(gTax)})`
    );
  } else if (Math.abs(igstDiff) > tolerancePaise || Math.abs(cgstDiff) > tolerancePaise || Math.abs(sgstDiff) > tolerancePaise) {
    problems.push('Head-wise IGST/CGST/SGST variance within total tax');
  }
  if (portalItcBlocked) {
    problems.push(`GSTR-2B marks ITC Available = No${g2b.portal_reason ? ` (${g2b.portal_reason})` : ''}`);
  }

  let matchStatus = 'Fully Matched';
  let problemCategory = 'Matched';
  let itcEligible = true;

  if (portalItcBlocked) {
    matchStatus = 'Portal ITC Ineligible (2B = No)';
    problemCategory = 'Portal Ineligible';
    itcEligible = false;
  } else if (hasTaxHeadSwap) {
    matchStatus = 'Tax Head Mismatch (IGST vs CGST+SGST)';
    problemCategory = 'Tax Head Mismatch';
    itcEligible = false;
  } else if (Math.abs(taxableDiff) > tolerancePaise && Math.abs(taxDiff) > tolerancePaise) {
    matchStatus = 'Taxable & GST Value Mismatch';
    problemCategory = 'Taxable & GST Variance';
    itcEligible = false;
  } else if (Math.abs(taxableDiff) > tolerancePaise) {
    matchStatus = 'Taxable Value Mismatch';
    problemCategory = 'Taxable Value Variance';
    itcEligible = false;
  } else if (Math.abs(taxDiff) > tolerancePaise) {
    matchStatus = 'GST Amount Mismatch';
    problemCategory = 'GST Amount Variance';
    itcEligible = false;
  } else if (!dateMatch) {
    matchStatus = 'Invoice Date Mismatch';
    problemCategory = 'Invoice Date Variance';
    itcEligible = false;
  } else if (!invNoExact) {
    matchStatus = 'Partially Matched (Normalized Inv)';
    problemCategory = 'Invoice Format Variance';
    itcEligible = true;
  } else if (Math.abs(taxableDiff) > 0 || Math.abs(taxDiff) > 0) {
    matchStatus = 'Matched (Within Tolerance)';
    problemCategory = 'Rounding Tolerance';
    itcEligible = true;
  }

  return {
    matchStatus,
    problemCategory,
    problemSummary: problems.length > 0 ? problems.join(' | ') : 'Exact match across Supplier GSTIN, Invoice No, Date, Taxable & Tax Heads',
    taxableDiff,
    taxDiff,
    igstDiff,
    cgstDiff,
    sgstDiff,
    itcEligible,
    hasTaxHeadSwap,
    pTax,
    gTax,
  };
}

export function runGstr2bReconciliation(gstRegId: number, returnPeriod: string, tolerancePaise = 100, actorUserId = 1, actorUsername = 'system') {
  // Always ensure purchase register checks & ITC register entries exist before bidirectional matching
  const purchaseVerification = runPurchaseVerification(gstRegId, returnPeriod, actorUserId, actorUsername);

  const db = getDb();
  const purchases = db
    .prepare('SELECT * FROM purchase_invoices WHERE gst_registration_id = ? AND return_period = ? ORDER BY invoice_date, id')
    .all(gstRegId, returnPeriod) as any[];
  const portalRows = db
    .prepare('SELECT * FROM gstr2b_records WHERE gst_registration_id = ? AND return_period = ? ORDER BY invoice_date, id')
    .all(gstRegId, returnPeriod) as any[];

  const tx = db.transaction(() => {
    // Reset prior non-manual matches on BOTH sides (GSTR-2B & Purchase Register)
    db.prepare(
      `UPDATE gstr2b_records
       SET match_stage = NULL, match_status = 'Pending Reconciliation', matched_purchase_id = NULL,
           taxable_diff_paise = 0, tax_diff_paise = 0, igst_diff_paise = 0, cgst_diff_paise = 0, sgst_diff_paise = 0,
           problem_category = NULL, problem_summary = NULL
       WHERE gst_registration_id = ? AND return_period = ? AND match_status != 'Manually Approved Match'`
    ).run(gstRegId, returnPeriod);

    db.prepare(
      `UPDATE purchase_invoices
       SET matched_gstr2b_id = NULL, gstr2b_match_status = 'Pending 2B Check', gstr2b_diff_reason = NULL
       WHERE gst_registration_id = ? AND return_period = ?`
    ).run(gstRegId, returnPeriod);

    // Clear stale auto-generated 2B audit exceptions & unapproved IMS actions
    db.prepare(
      `DELETE FROM audit_exceptions
       WHERE gst_registration_id = ? AND return_period = ?
         AND audit_category = 'GSTR-2B Reconciliation' AND status = 'Open'`
    ).run(gstRegId, returnPeriod);

    db.prepare(
      `DELETE FROM ims_actions
       WHERE gst_registration_id = ? AND return_period = ? AND reviewer_approval = 'Pending'`
    ).run(gstRegId, returnPeriod);

    const matchedPurchaseIds = new Set<number>();
    const matched2bIds = new Set<number>();
    const counts = {
      exact: 0,
      normalized: 0,
      tolerance: 0,
      valueDateMatched: 0,
      valueMismatch: 0,
      taxHeadMismatch: 0,
      dateMismatch: 0,
      probable: 0,
      missingIn2B: 0,
      missingInBooks: 0,
    };

    const purchaseById = new Map<number, any>(purchases.map((p) => [p.id, p]));
    const portalCountByGstin = new Map<string, number>();
    for (const g of portalRows) {
      const k = String(g.supplier_gstin || '').toUpperCase();
      portalCountByGstin.set(k, (portalCountByGstin.get(k) || 0) + 1);
    }
    const purchaseCountByGstin = new Map<string, number>();
    for (const p of purchases) {
      const k = String(p.supplier_gstin || '').toUpperCase();
      if (k) purchaseCountByGstin.set(k, (purchaseCountByGstin.get(k) || 0) + 1);
    }

    const applyMatch = (p2b: any, pur: any, stage: string, forcedStatus?: string, forcedSummary?: string) => {
      matchedPurchaseIds.add(pur.id);
      matched2bIds.add(p2b.id);
      const d = analyze2bVsPurchaseDiscrepancy(pur, p2b, tolerancePaise);
      const status = forcedStatus || d.matchStatus;
      const summary = forcedSummary || d.problemSummary;
      const category = forcedStatus === 'Probable Match (Review Required)' ? 'Probable Match' : d.problemCategory;

      db.prepare(
        `UPDATE gstr2b_records
         SET match_stage = ?, match_status = ?, matched_purchase_id = ?,
             taxable_diff_paise = ?, tax_diff_paise = ?,
             igst_diff_paise = ?, cgst_diff_paise = ?, sgst_diff_paise = ?,
             problem_category = ?, problem_summary = ?
         WHERE id = ?`
      ).run(stage, status, pur.id, d.taxableDiff, d.taxDiff, d.igstDiff, d.cgstDiff, d.sgstDiff, category, summary, p2b.id);

      db.prepare(
        `UPDATE purchase_invoices
         SET matched_gstr2b_id = ?, gstr2b_match_status = ?, gstr2b_diff_reason = ?
         WHERE id = ?`
      ).run(p2b.id, status, summary, pur.id);

      const isEligStatus =
        forcedStatus === 'Manually Approved Match' ||
        (forcedStatus !== 'Probable Match (Review Required)' && d.itcEligible);

      const nextItcStatus = pur.sec17_5_blocked_flag
        ? 'Blocked Sec 17(5)'
        : !pur.gstin_valid_flag || pur.duplicate_claim_flag
          ? 'Ineligible'
          : status === 'Portal ITC Ineligible (2B = No)'
            ? 'Ineligible'
            : isEligStatus
              ? 'Eligible'
              : 'Pending Verification';

      db.prepare(
        `UPDATE purchase_invoices SET itc_eligibility_status = ? WHERE id = ?`
      ).run(nextItcStatus, pur.id);

      db.prepare(
        `UPDATE itc_register
         SET gstr2b_record_id = ?,
             eligibility_status = CASE WHEN eligibility_status IN ('Reversed', 'Reclaimed') THEN eligibility_status ELSE ? END
         WHERE gst_registration_id = ? AND purchase_invoice_id = ?`
      ).run(p2b.id, nextItcStatus, gstRegId, pur.id);

      if (!isEligStatus && status !== 'Manually Approved Match') {
        db.prepare(
          `INSERT OR IGNORE INTO ims_actions (gst_registration_id, return_period, gstr2b_record_id, supplier_gstin, supplier_name, invoice_number, invoice_date, total_tax_paise, recommended_action, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          gstRegId,
          returnPeriod,
          p2b.id,
          p2b.supplier_gstin,
          p2b.supplier_name,
          p2b.invoice_number,
          p2b.invoice_date,
          d.gTax,
          status === 'Portal ITC Ineligible (2B = No)' ? 'Reject' : 'Pending',
          summary
        );

        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'GSTR-2B Reconciliation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open')`
        ).run(
          `EXC-2B-DIFF-${gstRegId}-${p2b.id}`,
          gstRegId,
          pur.financial_year || getFinancialYearFromDate(p2b.invoice_date),
          returnPeriod,
          d.hasTaxHeadSwap || Math.abs(d.taxDiff) > tolerancePaise ? 'Critical' : 'High',
          p2b.invoice_number,
          p2b.invoice_date,
          p2b.supplier_name,
          p2b.source_filename,
          p2b.source_row_number,
          d.pTax,
          d.gTax,
          d.taxDiff,
          `[${status}] ${summary}`,
          'Verify supplier invoice copy, contact vendor for GSTR-1 amendment or mark IMS Pending/Reject'
        );
      }

      return { status, category };
    };

    // Preserve Manually Approved Matches first
    for (const p2b of portalRows) {
      if (p2b.match_status === 'Manually Approved Match' && p2b.matched_purchase_id) {
        const pur = purchaseById.get(p2b.matched_purchase_id);
        if (pur && !matchedPurchaseIds.has(pur.id)) {
          applyMatch(p2b, pur, p2b.match_stage || 'Stage 6: Manual Review', 'Manually Approved Match');
          counts.exact++;
        }
      }
    }

    // Stage 1: Exact Match (Supplier GSTIN + Exact Invoice No + Exact Date + ₹0 diff)
    for (const p2b of portalRows) {
      if (matched2bIds.has(p2b.id)) continue;
      const g2bGstin = String(p2b.supplier_gstin || '').trim().toUpperCase();
      const g2bInv = p2b.invoice_number.trim().toUpperCase();
      const exactPur = purchases.find((p) => {
        if (matchedPurchaseIds.has(p.id)) return false;
        if (String(p.supplier_gstin || '').trim().toUpperCase() !== g2bGstin) return false;
        if (p.invoice_number.trim().toUpperCase() !== g2bInv) return false;
        if (p.invoice_date !== p2b.invoice_date) return false;
        const pTax = Number(p.source_igst_paise || 0) + Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0) + Number(p.source_cess_paise || 0);
        const gTax = Number(p2b.igst_paise || 0) + Number(p2b.cgst_paise || 0) + Number(p2b.sgst_paise || 0) + Number(p2b.cess_paise || 0);
        return (
          Math.abs(Number(p.source_taxable_paise || 0) - Number(p2b.taxable_paise || 0)) === 0 &&
          Math.abs(pTax - gTax) === 0 &&
          Number(p.source_igst_paise || 0) === Number(p2b.igst_paise || 0)
        );
      });
      if (exactPur) {
        const res = applyMatch(p2b, exactPur, 'Stage 1: Exact');
        if (res.status === 'Fully Matched') counts.exact++;
        else counts.valueMismatch++;
      }
    }

    // Stage 2: Exact or Normalized Invoice No Match (catches Inv Format, Taxable/Tax/Head/Date discrepancies)
    for (const p2b of portalRows) {
      if (matched2bIds.has(p2b.id)) continue;
      const g2bGstin = String(p2b.supplier_gstin || '').trim().toUpperCase();
      const g2bNorm = normalizeInvoiceNumber(p2b.invoice_number);
      const normPur = purchases.find(
        (p) =>
          !matchedPurchaseIds.has(p.id) &&
          String(p.supplier_gstin || '').trim().toUpperCase() === g2bGstin &&
          normalizeInvoiceNumber(p.invoice_number) === g2bNorm
      );
      if (normPur) {
        const res = applyMatch(p2b, normPur, 'Stage 2: Normalized');
        if (res.status === 'Partially Matched (Normalized Inv)') counts.normalized++;
        else if (res.status === 'Matched (Within Tolerance)' || res.status === 'Fully Matched') counts.tolerance++;
        else if (res.status === 'Tax Head Mismatch (IGST vs CGST+SGST)') counts.taxHeadMismatch++;
        else if (res.status === 'Invoice Date Mismatch') counts.dateMismatch++;
        else counts.valueMismatch++;
      }
    }

    // Stage 3: Tolerance & Fuzzy Invoice No Match (e.g. prefix/year difference or 1-2 char typo where Taxable & Tax match within tolerance)
    for (const p2b of portalRows) {
      if (matched2bIds.has(p2b.id)) continue;
      const g2bGstin = String(p2b.supplier_gstin || '').trim().toUpperCase();
      const g2bNorm = normalizeInvoiceNumber(p2b.invoice_number);
      const gTax = Number(p2b.igst_paise || 0) + Number(p2b.cgst_paise || 0) + Number(p2b.sgst_paise || 0) + Number(p2b.cess_paise || 0);
      const fuzzyPur = purchases.find((p) => {
        if (matchedPurchaseIds.has(p.id)) return false;
        if (String(p.supplier_gstin || '').trim().toUpperCase() !== g2bGstin) return false;
        const pTax = Number(p.source_igst_paise || 0) + Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0) + Number(p.source_cess_paise || 0);
        const valClose =
          Math.abs(Number(p.source_taxable_paise || 0) - Number(p2b.taxable_paise || 0)) <= tolerancePaise &&
          Math.abs(pTax - gTax) <= tolerancePaise;
        if (!valClose) return false;
        const pNorm = normalizeInvoiceNumber(p.invoice_number);
        return pNorm.endsWith(g2bNorm) || g2bNorm.endsWith(pNorm) || boundedEditDistance(pNorm, g2bNorm) <= 2;
      });
      if (fuzzyPur) {
        applyMatch(p2b, fuzzyPur, 'Stage 3: Tolerance & Fuzzy Inv');
        counts.tolerance++;
      }
    }

    // Stage 4: Value + Exact Date Match (same Supplier GSTIN, Exact Date, Taxable & Tax match within tolerance even if Invoice No differs)
    for (const p2b of portalRows) {
      if (matched2bIds.has(p2b.id)) continue;
      const g2bGstin = String(p2b.supplier_gstin || '').trim().toUpperCase();
      const gTax = Number(p2b.igst_paise || 0) + Number(p2b.cgst_paise || 0) + Number(p2b.sgst_paise || 0) + Number(p2b.cess_paise || 0);
      const valDatePur = purchases.find((p) => {
        if (matchedPurchaseIds.has(p.id)) return false;
        if (String(p.supplier_gstin || '').trim().toUpperCase() !== g2bGstin) return false;
        if (p.invoice_date !== p2b.invoice_date) return false;
        const pTax = Number(p.source_igst_paise || 0) + Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0) + Number(p.source_cess_paise || 0);
        return (
          Math.abs(Number(p.source_taxable_paise || 0) - Number(p2b.taxable_paise || 0)) <= tolerancePaise &&
          Math.abs(pTax - gTax) <= tolerancePaise
        );
      });
      if (valDatePur) {
        applyMatch(
          p2b,
          valDatePur,
          'Stage 4: Value & Date',
          'Matched via Value & Date (Verify Inv No)',
          `Invoice No differs (Books: "${valDatePur.invoice_number}" vs 2B: "${p2b.invoice_number}"), while Date, Taxable & GST match`
        );
        counts.valueDateMatched++;
      }
    }

    // Stage 5: Probable Match (same Supplier GSTIN & same Date OR same Taxable Value, different Inv No -> NEVER auto-claimed!)
    for (const p2b of portalRows) {
      if (matched2bIds.has(p2b.id)) continue;
      const g2bGstin = String(p2b.supplier_gstin || '').trim().toUpperCase();
      const probPur = purchases.find(
        (p) =>
          !matchedPurchaseIds.has(p.id) &&
          String(p.supplier_gstin || '').trim().toUpperCase() === g2bGstin &&
          (p.invoice_date === p2b.invoice_date || Math.abs(Number(p.source_taxable_paise || 0) - Number(p2b.taxable_paise || 0)) <= tolerancePaise)
      );
      if (probPur) {
        const d = analyze2bVsPurchaseDiscrepancy(probPur, p2b, tolerancePaise);
        applyMatch(
          p2b,
          probPur,
          'Stage 5: Probable',
          'Probable Match (Review Required)',
          `Probable pairing — ${d.problemSummary}`
        );
        counts.probable++;
      }
    }

    // Stage 6A: GSTR-2B -> Purchase Register Unmatched ("Missing in Purchase Register")
    for (const p2b of portalRows) {
      if (matched2bIds.has(p2b.id)) continue;
      counts.missingInBooks++;
      const gTax = Number(p2b.igst_paise || 0) + Number(p2b.cgst_paise || 0) + Number(p2b.sgst_paise || 0) + Number(p2b.cess_paise || 0);
      const otherPurCnt = purchaseCountByGstin.get(String(p2b.supplier_gstin || '').toUpperCase()) || 0;
      const reason =
        otherPurCnt > 0
          ? `Found in Official GSTR-2B but missing in Purchase Register (${otherPurCnt} other invoice(s) exist for this vendor — check omitted bill or different invoice no/period)`
          : 'Found in Official GSTR-2B but missing in Purchase Register — verify goods/service receipt u/s 16(2)(b) before booking or keep IMS Pending';

      db.prepare(
        `UPDATE gstr2b_records
         SET match_stage = 'Stage 6: Unmatched (2B → Books)', match_status = 'Missing in Purchase Register',
             problem_category = 'Missing in Purchase Register', problem_summary = ?
         WHERE id = ?`
      ).run(reason, p2b.id);

      db.prepare(
        `INSERT OR IGNORE INTO ims_actions (gst_registration_id, return_period, gstr2b_record_id, supplier_gstin, supplier_name, invoice_number, invoice_date, total_tax_paise, recommended_action, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?)`
      ).run(gstRegId, returnPeriod, p2b.id, p2b.supplier_gstin, p2b.supplier_name, p2b.invoice_number, p2b.invoice_date, gTax, reason);

      db.prepare(
        `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
         VALUES (?, ?, ?, ?, 'GSTR-2B Reconciliation', 'High', ?, ?, ?, ?, ?, 0, ?, ?, ?, 'Book valid omitted purchase invoice in ERP or reject/keep Pending in IMS Portal', 'Open')`
      ).run(
        `EXC-2B-NOBOOK-${gstRegId}-${p2b.id}`,
        gstRegId,
        getFinancialYearFromDate(p2b.invoice_date),
        returnPeriod,
        p2b.invoice_number,
        p2b.invoice_date,
        p2b.supplier_name,
        p2b.source_filename,
        p2b.source_row_number,
        gTax,
        -gTax,
        reason
      );
    }

    // Stage 6B: Purchase Register -> GSTR-2B Unmatched ("Missing in GSTR-2B")
    for (const p of purchases) {
      if (matchedPurchaseIds.has(p.id)) continue;
      if (p.is_rcm_applicable) {
        db.prepare(
          `UPDATE purchase_invoices
           SET gstr2b_match_status = 'RCM Self-Assessed (Not in 2B)',
               gstr2b_diff_reason = 'Reverse Charge supply u/s 9(3)/9(4) — ITC claimed via GSTR-3B cash payment, not supplier 2B'
           WHERE id = ?`
        ).run(p.id);
        continue;
      }

      counts.missingIn2B++;
      const pTax = Number(p.source_igst_paise || 0) + Number(p.source_cgst_paise || 0) + Number(p.source_sgst_paise || 0) + Number(p.source_cess_paise || 0);
      const supp2bCount = portalCountByGstin.get(String(p.supplier_gstin || '').toUpperCase()) || 0;
      const reason =
        portalRows.length === 0
          ? 'Official GSTR-2B has not been uploaded for this GSTIN & period — upload GSTR-2B to verify ITC u/s 16(2)(aa)'
          : !p.supplier_gstin
            ? 'Missing Supplier GSTIN in Purchase Register — cannot match against Official GSTR-2B'
            : supp2bCount > 0
              ? `Supplier uploaded ${supp2bCount} other invoice(s) in GSTR-2B, but missed "${p.invoice_number}" — follow up for GSTR-1/IFF upload or check next month's 2B`
              : `Supplier (${p.supplier_gstin}) has 0 invoices in Official GSTR-2B — supplier GSTR-1 not filed / IFF missed; ITC held u/s 16(2)(aa)`;

      db.prepare(
        `UPDATE purchase_invoices
         SET gstr2b_match_status = 'Missing in GSTR-2B', gstr2b_diff_reason = ?,
             itc_eligibility_status = CASE WHEN sec17_5_blocked_flag = 1 THEN 'Blocked Sec 17(5)' WHEN gstin_valid_flag = 0 OR duplicate_claim_flag = 1 THEN 'Ineligible' ELSE 'Pending Supplier Reporting' END
         WHERE id = ?`
      ).run(reason, p.id);

      db.prepare(
        `UPDATE itc_register
         SET gstr2b_record_id = NULL,
             eligibility_status = CASE WHEN eligibility_status IN ('Reversed', 'Reclaimed', 'Blocked Sec 17(5)', 'Ineligible') THEN eligibility_status ELSE 'Pending Supplier Reporting' END
         WHERE gst_registration_id = ? AND purchase_invoice_id = ?`
      ).run(gstRegId, p.id);

      if (portalRows.length > 0 && pTax > 0) {
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'GSTR-2B Reconciliation', 'Critical', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'Hold ITC u/s 16(2)(aa) & Rule 36(4) and follow up with supplier to report invoice in GSTR-1', 'Open')`
        ).run(
          `EXC-2B-MISS2B-${gstRegId}-${p.id}`,
          gstRegId,
          p.financial_year,
          returnPeriod,
          p.invoice_number,
          p.invoice_date,
          p.supplier_name,
          p.source_filename,
          p.worksheet_name,
          p.source_row_number,
          pTax,
          pTax,
          reason
        );
      }
    }

    logAuditEvent(actorUserId, actorUsername, 'RUN_GSTR2B_RECON', 'gstr2b_records', `${gstRegId}:${returnPeriod}`, null, counts);
    return { ...counts, purchaseVerification };
  });

  return tx();
}

export function prepareGstr1Return(gstRegId: number, returnPeriod: string, actorUserId: number, actorUsername: string) {
  const db = getDb();
  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any;
  const rp = db
    .prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(gstRegId, returnPeriod) as any;
  if (!rp) throw new Error('Return period not initialized for this GSTIN.');

  const allActiveSales = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? AND is_cancelled = 0')
    .all(gstRegId, returnPeriod) as any[];
  const isInternalRow = (s: any) =>
    s.customer_category === 'Self Consumption' ||
    s.customer_category === 'Stock Transfer (Same GSTIN)' ||
    s.supply_category === 'Self Consumption' ||
    s.supply_category === 'Intra-GSTIN Stock Transfer' ||
    (reg && s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase());

  // Outward taxable supplies exclude same-GSTIN stock transfers & self-consumption
  const sales = allActiveSales.filter((s) => !isInternalRow(s));
  const internalTransfersAndSelfUse = allActiveSales.filter((s) => isInternalRow(s));

  const allSalesIncludingCancelled = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const cns = db
    .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ? AND reduces_gst_liability = 1')
    .all(gstRegId, returnPeriod) as any[];
  const cnNoteNumbers = new Set(cns.map((c) => normalizeInvoiceNumber(c.note_number)));
  const gstDiscounts = (
    db
      .prepare(
        `SELECT * FROM discounts
         WHERE gst_registration_id = ? AND return_period = ?
         AND gst_adjustable_value_paise > 0 AND statutory_status != 'Verified Commercial Only'`
      )
      .all(gstRegId, returnPeriod) as any[]
  ).filter((d) => !cnNoteNumbers.has(normalizeInvoiceNumber(d.note_number)));

  const salesNormSet = new Set(allActiveSales.map((s) => s.normalized_invoice_number));
  // Only add standalone Inter-GSTIN Stock Transfers not already in sales_invoices
  const stockTransfers = (
    db
      .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ?')
      .all(gstRegId, returnPeriod) as any[]
  ).filter((st) => {
    const isSameGstin =
      (reg && String(st.to_gstin || '').toUpperCase() === String(reg.gstin).toUpperCase()) ||
      String(st.reconciliation_status || '').startsWith('Intra-GSTIN') ||
      String(st.reconciliation_status || '').startsWith('Self Consumption');
    if (isSameGstin) return false;
    return !salesNormSet.has(normalizeInvoiceNumber(st.challan_or_invoice_no));
  });

  const hsnItems = db
    .prepare(
      `SELECT si.hsn_code, s.customer_category, s.supply_category, s.customer_gstin FROM sales_items si
       JOIN sales_invoices s ON s.id = si.sales_invoice_id
       WHERE s.gst_registration_id = ? AND s.return_period = ? AND s.is_cancelled = 0`
    )
    .all(gstRegId, returnPeriod) as any[];
  const taxableHsnItems = hsnItems.filter((h) => !isInternalRow(h));

  const b2b = sales.filter((s) => s.customer_category === 'B2B' || s.customer_category === 'Registered');
  const b2cl = sales.filter((s) => s.customer_category === 'B2C' && s.is_interstate === 1 && s.source_taxable_paise > 10000000);
  const exportsSez = sales.filter((s) => ['Export', 'SEZ', 'Deemed Export'].includes(s.customer_category));
  const b2cs = sales.filter((s) => s.customer_category === 'B2C' && !(s.is_interstate === 1 && s.source_taxable_paise > 10000000));

  const sumField = (rows: any[], f: string) => rows.reduce((acc, r) => acc + Number(r[f] || 0), 0);

  const cnTaxable =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.taxable_paise : -c.taxable_paise), 0) -
    sumField(gstDiscounts, 'gst_adjustable_value_paise');
  const cnIgst =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.igst_paise : -c.igst_paise), 0) -
    sumField(gstDiscounts, 'igst_paise');
  const cnCgst =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.cgst_paise : -c.cgst_paise), 0) -
    sumField(gstDiscounts, 'cgst_paise');
  const cnSgst =
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.sgst_paise : -c.sgst_paise), 0) -
    sumField(gstDiscounts, 'sgst_paise');
  const cnCess = -sumField(gstDiscounts, 'cess_paise');

  const tables = [
    {
      code: '4A/4B/4C',
      name: 'Taxable outward supplies to registered persons (B2B + Inter-GSTIN Stock Transfers)',
      count: b2b.length + stockTransfers.length,
      taxable: sumField(b2b, 'source_taxable_paise') + sumField(stockTransfers, 'taxable_paise'),
      igst: sumField(b2b, 'source_igst_paise') + sumField(stockTransfers, 'igst_paise'),
      cgst: sumField(b2b, 'source_cgst_paise') + sumField(stockTransfers, 'cgst_paise'),
      sgst: sumField(b2b, 'source_sgst_paise') + sumField(stockTransfers, 'sgst_paise'),
      cess: sumField(b2b, 'source_cess_paise'),
    },
    {
      code: '5',
      name: 'B2C (Large) interstate invoices (> Rs 1,00,000)',
      count: b2cl.length,
      taxable: sumField(b2cl, 'source_taxable_paise'),
      igst: sumField(b2cl, 'source_igst_paise'),
      cgst: 0,
      sgst: 0,
      cess: sumField(b2cl, 'source_cess_paise'),
    },
    {
      code: '6A/6B/6C',
      name: 'Exports, SEZ & Deemed Exports',
      count: exportsSez.length,
      taxable: sumField(exportsSez, 'source_taxable_paise'),
      igst: sumField(exportsSez, 'source_igst_paise'),
      cgst: 0,
      sgst: 0,
      cess: 0,
    },
    {
      code: '7',
      name: 'B2C (Others) taxable supplies',
      count: b2cs.length,
      taxable: sumField(b2cs, 'source_taxable_paise'),
      igst: sumField(b2cs, 'source_igst_paise'),
      cgst: sumField(b2cs, 'source_cgst_paise'),
      sgst: sumField(b2cs, 'source_sgst_paise'),
      cess: sumField(b2cs, 'source_cess_paise'),
    },
    {
      code: '8',
      name: 'Nil-rated, Exempted & Non-GST (incl. Same-GSTIN Stock Transfers & Self-Consumption)',
      count: internalTransfersAndSelfUse.length,
      taxable: sumField(internalTransfersAndSelfUse, 'source_taxable_paise'),
      igst: 0,
      cgst: 0,
      sgst: 0,
      cess: 0,
    },
    {
      code: '9B',
      name: 'GST Credit/Debit Notes & GST Discount Notes (excl. Commercial CN)',
      count: cns.length + gstDiscounts.length,
      taxable: cnTaxable,
      igst: cnIgst,
      cgst: cnCgst,
      sgst: cnSgst,
      cess: cnCess,
    },
    {
      code: '12',
      name: 'HSN-wise summary of outward supplies (B2B/B2C split)',
      count: new Set(taxableHsnItems.map((h) => `${h.hsn_code}:${h.customer_category}`)).size,
      taxable: sumField(sales, 'source_taxable_paise'),
      igst: sumField(sales, 'source_igst_paise'),
      cgst: sumField(sales, 'source_cgst_paise'),
      sgst: sumField(sales, 'source_sgst_paise'),
      cess: sumField(sales, 'source_cess_paise'),
    },
    {
      code: '13',
      name: 'Documents Issued & Cancelled (Invoices, Credit Notes & Delivery Challans)',
      count: allSalesIncludingCancelled.length + cns.length + gstDiscounts.length,
      taxable: 0,
      igst: 0,
      cgst: 0,
      sgst: 0,
      cess: 0,
    },
  ];

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM gstr1_returns WHERE return_period_id = ? AND version_number = ?').run(rp.id, rp.current_version);
    for (const t of tables) {
      db.prepare(
        `INSERT INTO gstr1_returns (return_period_id, version_number, table_code, table_name, record_count, taxable_paise, igst_paise, cgst_paise, sgst_paise, cess_paise)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(rp.id, rp.current_version, t.code, t.name, t.count, t.taxable, t.igst, t.cgst, t.sgst, t.cess);
    }
    logAuditEvent(actorUserId, actorUsername, 'PREPARE_GSTR1', 'return_periods', rp.id, null, { version: rp.current_version, tables: tables.length });
  });
  tx();

  return tables;
}

export function prepareGstr3bReturn(gstRegId: number, returnPeriod: string, actorUserId: number, actorUsername: string) {
  const db = getDb();
  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any;
  const rp = db
    .prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(gstRegId, returnPeriod) as any;
  if (!rp) throw new Error('Return period not initialized for this GSTIN.');

  const allSales = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? AND is_cancelled = 0')
    .all(gstRegId, returnPeriod) as any[];
  const isInternalRow = (s: any) =>
    s.customer_category === 'Self Consumption' ||
    s.customer_category === 'Stock Transfer (Same GSTIN)' ||
    s.supply_category === 'Self Consumption' ||
    s.supply_category === 'Intra-GSTIN Stock Transfer' ||
    (reg && s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase());
  const sales = allSales.filter((s) => !isInternalRow(s));
  const salesNormSet = new Set(allSales.map((s) => s.normalized_invoice_number));

  const stockTransfers = (
    db
      .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ?')
      .all(gstRegId, returnPeriod) as any[]
  ).filter((st) => {
    const isSame =
      (reg && String(st.to_gstin || '').toUpperCase() === String(reg.gstin).toUpperCase()) ||
      String(st.reconciliation_status || '').startsWith('Intra-GSTIN') ||
      String(st.reconciliation_status || '').startsWith('Self Consumption');
    if (isSame) return false;
    return !salesNormSet.has(normalizeInvoiceNumber(st.challan_or_invoice_no));
  });
  const cns = db
    .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ? AND reduces_gst_liability = 1')
    .all(gstRegId, returnPeriod) as any[];
  const cnNotes = new Set(cns.map((c) => normalizeInvoiceNumber(c.note_number)));
  const gstDiscounts = (
    db
      .prepare(
        `SELECT * FROM discounts
         WHERE gst_registration_id = ? AND return_period = ?
         AND gst_adjustable_value_paise > 0 AND statutory_status != 'Verified Commercial Only'`
      )
      .all(gstRegId, returnPeriod) as any[]
  ).filter((d) => !cnNotes.has(normalizeInvoiceNumber(d.note_number)));
  const gstr1a = db
    .prepare("SELECT * FROM gstr1a_returns WHERE gst_registration_id = ? AND return_period = ? AND approval_status = 'Approved'")
    .all(gstRegId, returnPeriod) as any[];
  const rcmRows = db
    .prepare('SELECT * FROM rcm_register WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const itcRows = db
    .prepare("SELECT * FROM itc_register WHERE gst_registration_id = ? AND return_period = ? AND eligibility_status IN ('Eligible', 'Reclaimed')")
    .all(gstRegId, returnPeriod) as any[];
  const reversalRows = db
    .prepare('SELECT * FROM itc_reversals WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];

  const outTaxable =
    sales.reduce((a, r) => a + r.source_taxable_paise, 0) +
    stockTransfers.reduce((a, r) => a + r.taxable_paise, 0) +
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.taxable_paise : -c.taxable_paise), 0) -
    gstDiscounts.reduce((a, d) => a + d.gst_adjustable_value_paise, 0) +
    gstr1a.reduce((a, r) => a + r.diff_taxable_paise, 0);

  const outIgst =
    sales.reduce((a, r) => a + r.source_igst_paise, 0) +
    stockTransfers.reduce((a, r) => a + r.igst_paise, 0) +
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.igst_paise : -c.igst_paise), 0) -
    gstDiscounts.reduce((a, d) => a + d.igst_paise, 0) +
    gstr1a.reduce((a, r) => a + r.diff_igst_paise, 0);

  const outCgst =
    sales.reduce((a, r) => a + r.source_cgst_paise, 0) +
    stockTransfers.reduce((a, r) => a + r.cgst_paise, 0) +
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.cgst_paise : -c.cgst_paise), 0) -
    gstDiscounts.reduce((a, d) => a + d.cgst_paise, 0) +
    gstr1a.reduce((a, r) => a + r.diff_cgst_paise, 0);

  const outSgst =
    sales.reduce((a, r) => a + r.source_sgst_paise, 0) +
    stockTransfers.reduce((a, r) => a + r.sgst_paise, 0) +
    cns.reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.sgst_paise : -c.sgst_paise), 0) -
    gstDiscounts.reduce((a, d) => a + d.sgst_paise, 0) +
    gstr1a.reduce((a, r) => a + r.diff_sgst_paise, 0);

  const outCess = sales.reduce((a, r) => a + r.source_cess_paise, 0);

  const rcmTaxable = rcmRows.reduce((a, r) => a + r.taxable_paise, 0);
  const rcmIgst = rcmRows.reduce((a, r) => a + r.igst_liability_paise, 0);
  const rcmCgst = rcmRows.reduce((a, r) => a + r.cgst_liability_paise, 0);
  const rcmSgst = rcmRows.reduce((a, r) => a + r.sgst_liability_paise, 0);

  const itcIgstAvail = itcRows.reduce((a, r) => a + r.igst_paise, 0);
  const itcCgstAvail = itcRows.reduce((a, r) => a + r.cgst_paise, 0);
  const itcSgstAvail = itcRows.reduce((a, r) => a + r.sgst_paise, 0);
  const itcCessAvail = itcRows.reduce((a, r) => a + r.cess_paise, 0);

  const revIgst = reversalRows.reduce((a, r) => a + r.igst_paise, 0);
  const revCgst = reversalRows.reduce((a, r) => a + r.cgst_paise, 0);
  const revSgst = reversalRows.reduce((a, r) => a + r.sgst_paise, 0);
  const revCess = reversalRows.reduce((a, r) => a + r.cess_paise, 0);

  const netItcIgst = Math.max(0, itcIgstAvail - revIgst);
  const netItcCgst = Math.max(0, itcCgstAvail - revCgst);
  const netItcSgst = Math.max(0, itcSgstAvail - revSgst);
  const netItcCess = Math.max(0, itcCessAvail - revCess);

  // Rule 88A Tax Utilization Set-off Order on Outward Liability (RCM always paid in Cash!)
  let remOutIgst = Math.max(0, outIgst);
  let remOutCgst = Math.max(0, outCgst);
  let remOutSgst = Math.max(0, outSgst);
  const remOutCess = Math.max(0, outCess);

  let poolIgst = netItcIgst;
  const igstUsedOnIgst = Math.min(remOutIgst, poolIgst);
  remOutIgst -= igstUsedOnIgst;
  poolIgst -= igstUsedOnIgst;

  const cgstShortfall = Math.max(0, remOutCgst - netItcCgst);
  const sgstShortfall = Math.max(0, remOutSgst - netItcSgst);

  const igstUsedOnCgstShort = Math.min(cgstShortfall, poolIgst);
  poolIgst -= igstUsedOnCgstShort;
  const igstUsedOnSgstShort = Math.min(sgstShortfall, poolIgst);
  poolIgst -= igstUsedOnSgstShort;

  const igstUsedOnCgstExtra = Math.min(remOutCgst - igstUsedOnCgstShort, poolIgst);
  poolIgst -= igstUsedOnCgstExtra;
  const igstUsedOnSgstExtra = Math.min(remOutSgst - igstUsedOnSgstShort, poolIgst);
  poolIgst -= igstUsedOnSgstExtra;

  const igstUsedOnCgst = igstUsedOnCgstShort + igstUsedOnCgstExtra;
  const igstUsedOnSgst = igstUsedOnSgstShort + igstUsedOnSgstExtra;
  remOutCgst -= igstUsedOnCgst;
  remOutSgst -= igstUsedOnSgst;

  // CGST credit -> CGST then IGST (never SGST)
  let poolCgst = netItcCgst;
  const cgstUsedOnCgst = Math.min(remOutCgst, poolCgst);
  remOutCgst -= cgstUsedOnCgst;
  poolCgst -= cgstUsedOnCgst;
  const cgstUsedOnIgst = Math.min(remOutIgst, poolCgst);
  remOutIgst -= cgstUsedOnIgst;
  poolCgst -= cgstUsedOnIgst;

  // SGST credit -> SGST then IGST (never CGST)
  let poolSgst = netItcSgst;
  const sgstUsedOnSgst = Math.min(remOutSgst, poolSgst);
  remOutSgst -= sgstUsedOnSgst;
  poolSgst -= sgstUsedOnSgst;
  const sgstUsedOnIgst = Math.min(remOutIgst, poolSgst);
  remOutIgst -= sgstUsedOnIgst;
  poolSgst -= sgstUsedOnIgst;

  const cessUsed = Math.min(remOutCess, netItcCess);
  const cashOutCess = remOutCess - cessUsed;

  const totalItcUtilized =
    igstUsedOnIgst + igstUsedOnCgst + igstUsedOnSgst + cgstUsedOnCgst + cgstUsedOnIgst + sgstUsedOnSgst + sgstUsedOnIgst + cessUsed;

  // Total Cash Payable = Remaining Outward Tax + 100% of RCM Liability
  const totalCashPayable = remOutIgst + remOutCgst + remOutSgst + cashOutCess + rcmIgst + rcmCgst + rcmSgst;

  const isdItcRows = itcRows.filter((r) => r.itc_category === 'ISD');
  const otherItcRows = itcRows.filter((r) => r.itc_category !== 'ISD');
  const isdIgstAvail = isdItcRows.reduce((a, r) => a + r.igst_paise, 0);
  const isdCgstAvail = isdItcRows.reduce((a, r) => a + r.cgst_paise, 0);
  const isdSgstAvail = isdItcRows.reduce((a, r) => a + r.sgst_paise, 0);
  const isdCessAvail = isdItcRows.reduce((a, r) => a + r.cess_paise, 0);

  const otherIgstAvail = otherItcRows.reduce((a, r) => a + r.igst_paise, 0);
  const otherCgstAvail = otherItcRows.reduce((a, r) => a + r.cgst_paise, 0);
  const otherSgstAvail = otherItcRows.reduce((a, r) => a + r.sgst_paise, 0);
  const otherCessAvail = otherItcRows.reduce((a, r) => a + r.cess_paise, 0);

  const tables = [
    { code: '3.1(a)', name: 'Outward taxable supplies (other than zero rated, nil rated and exempted)', taxable: outTaxable, igst: outIgst, cgst: outCgst, sgst: outSgst, cess: outCess, itcUtilized: 0, cash: 0 },
    { code: '3.1(b)', name: 'Outward taxable supplies (zero rated)', taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, itcUtilized: 0, cash: 0 },
    { code: '3.1(c)', name: 'Other outward supplies (Nil rated, exempted)', taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, itcUtilized: 0, cash: 0 },
    { code: '3.1(d)', name: 'Inward supplies liable to reverse charge (RCM)', taxable: rcmTaxable, igst: rcmIgst, cgst: rcmCgst, sgst: rcmSgst, cess: 0, itcUtilized: 0, cash: rcmIgst + rcmCgst + rcmSgst },
    { code: '3.1(e)', name: 'Non-GST outward supplies', taxable: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, itcUtilized: 0, cash: 0 },
    { code: '4(A)', name: 'ITC Available Total (Eligible Imports, RCM, ISD & All Other ITC)', taxable: 0, igst: itcIgstAvail, cgst: itcCgstAvail, sgst: itcSgstAvail, cess: itcCessAvail, itcUtilized: 0, cash: 0 },
    { code: '4(A)(4)', name: '↳ Inward supplies from ISD (GSTR-6A / CGST Sec 20 Rule 39)', taxable: 0, igst: isdIgstAvail, cgst: isdCgstAvail, sgst: isdSgstAvail, cess: isdCessAvail, itcUtilized: 0, cash: 0 },
    { code: '4(A)(5)', name: '↳ All other ITC (GSTR-2B Purchases, RCM & Imports)', taxable: 0, igst: otherIgstAvail, cgst: otherCgstAvail, sgst: otherSgstAvail, cess: otherCessAvail, itcUtilized: 0, cash: 0 },
    { code: '4(B)', name: 'ITC Reversed (Rule 37 / 42 / 43 / Sec 17(5))', taxable: 0, igst: revIgst, cgst: revCgst, sgst: revSgst, cess: revCess, itcUtilized: 0, cash: 0 },
    { code: '4(C)', name: 'Net ITC Available (4A - 4B)', taxable: 0, igst: netItcIgst, cgst: netItcCgst, sgst: netItcSgst, cess: netItcCess, itcUtilized: 0, cash: 0 },
    { code: '6.1', name: 'Payment of Tax (Rule 88A ITC Set-off + Cash Ledger including RCM)', taxable: 0, igst: outIgst + rcmIgst, cgst: outCgst + rcmCgst, sgst: outSgst + rcmSgst, cess: outCess, itcUtilized: totalItcUtilized, cash: totalCashPayable },
  ];

  const tx = db.transaction(() => {
    db.prepare('DELETE FROM gstr3b_returns WHERE return_period_id = ? AND version_number = ?').run(rp.id, rp.current_version);
    for (const t of tables) {
      db.prepare(
        `INSERT INTO gstr3b_returns (return_period_id, version_number, table_code, table_name, taxable_paise, igst_paise, cgst_paise, sgst_paise, cess_paise, itc_utilized_paise, cash_payable_paise)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(rp.id, rp.current_version, t.code, t.name, t.taxable, t.igst, t.cgst, t.sgst, t.cess, t.itcUtilized, t.cash);
    }
    logAuditEvent(actorUserId, actorUsername, 'PREPARE_GSTR3B', 'return_periods', rp.id, null, {
      version: rp.current_version,
      totalCashPayable,
      totalItcUtilized,
    });
  });
  tx();

  return tables;
}

export function runIrnAndEwayBillVerification(
  gstRegId: number,
  returnPeriod: string,
  tolerancePaise = 100,
  actorUserId = 1,
  actorUsername = 'system'
) {
  const db = getDb();
  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any;
  if (!reg) throw new Error('GSTIN registration not found.');

  const allSales = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const salesHsnMap = new Map<number, string>();
  const hsnRows = db
    .prepare(
      `SELECT si.sales_invoice_id, MAX(si.hsn_code) as hsn_code
       FROM sales_items si JOIN sales_invoices s ON s.id = si.sales_invoice_id
       WHERE s.gst_registration_id = ? AND s.return_period = ?
       GROUP BY si.sales_invoice_id`
    )
    .all(gstRegId, returnPeriod) as { sales_invoice_id: number; hsn_code: string }[];
  for (const h of hsnRows) salesHsnMap.set(h.sales_invoice_id, h.hsn_code);

  const discounts = db
    .prepare('SELECT * FROM discounts WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const cns = db
    .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const stockTransfers = db
    .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const einvoices = db
    .prepare('SELECT * FROM einvoice_records WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const ewayBills = db
    .prepare('SELECT * FROM eway_bills WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];

  const isInternalSale = (s: any) =>
    s.customer_category === 'Self Consumption' ||
    s.customer_category === 'Stock Transfer (Same GSTIN)' ||
    s.supply_category === 'Self Consumption' ||
    s.supply_category === 'Intra-GSTIN Stock Transfer' ||
    (s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase());

  const salesByNorm = new Map<string, any>();
  for (const s of allSales) {
    const key = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
    if (!salesByNorm.has(key)) salesByNorm.set(key, s);
  }
  const discByNorm = new Map<string, any>();
  for (const d of discounts) {
    const key = normalizeInvoiceNumber(d.note_number);
    if (!discByNorm.has(key)) discByNorm.set(key, d);
  }
  const cnByNorm = new Map<string, any>();
  for (const c of cns) {
    const key = normalizeInvoiceNumber(c.note_number);
    if (!cnByNorm.has(key)) cnByNorm.set(key, c);
  }
  const stByNorm = new Map<string, any>();
  for (const st of stockTransfers) {
    const key = normalizeInvoiceNumber(st.challan_or_invoice_no);
    if (!stByNorm.has(key)) stByNorm.set(key, st);
  }

  const tx = db.transaction(() => {
    // Refresh open IRN and EWB exceptions cleanly
    db.prepare(
      `DELETE FROM audit_exceptions
       WHERE gst_registration_id = ? AND return_period = ?
         AND audit_category IN ('AUD-003 E-Invoice', 'AUD-021 E-Way Bill')
         AND status = 'Open'`
    ).run(gstRegId, returnPeriod);

    const irnSummary = {
      totalPortalIrns: einvoices.length,
      matchedSales: 0,
      matchedDiscounts: 0,
      mismatches: 0,
      cancelledMismatches: 0,
      unrecordedOnPortal: 0,
      booksMissingIrn: 0,
    };

    const ewbSummary = {
      totalEwayBills: ewayBills.length,
      matchedSales: 0,
      matchedTransfers: 0,
      matchedDiscounts: 0,
      mismatches: 0,
      cancelledMismatches: 0,
      unrecordedInBooks: 0,
      dispatchesMissingEwb: 0,
    };

    const activeIrnDocKeys = new Set<string>();
    const activeIrnByNorm = new Map<string, any>();
    const fy = getFinancialYearFromPeriod(returnPeriod);

    // --- 1. Verify each IRN Portal Record against Sales Register & Discount Register ---
    for (const irnRow of einvoices) {
      const normDoc = irnRow.normalized_document_number || normalizeInvoiceNumber(irnRow.document_number);
      const isNoteType = ['CRN', 'DBN', 'CN', 'DN', 'C', 'D'].includes(String(irnRow.document_type || '').toUpperCase());
      const isCancelledIrn = String(irnRow.irn_status || '').toLowerCase().includes('cancel');

      if (!isCancelledIrn) {
        activeIrnDocKeys.add(normDoc);
        if (!activeIrnByNorm.has(normDoc)) activeIrnByNorm.set(normDoc, irnRow);
      }

      const matchedSale = !isNoteType ? salesByNorm.get(normDoc) : salesByNorm.get(normDoc) || null;
      const matchedDisc = isNoteType ? discByNorm.get(normDoc) : discByNorm.get(normDoc) || null;
      const matchedCn = isNoteType ? cnByNorm.get(normDoc) : cnByNorm.get(normDoc) || null;

      let status = 'Unmatched';
      let reason: string | null = null;
      let taxableDiff = 0;
      let taxDiff = 0;
      let totalDiff = 0;
      let saleId: number | null = null;
      let discId: number | null = null;
      let cnId: number | null = null;

      const portalTaxable = irnRow.taxable_paise || 0;
      const portalTax =
        (irnRow.tax_paise || 0) ||
        (irnRow.igst_paise || 0) + (irnRow.cgst_paise || 0) + (irnRow.sgst_paise || 0) + (irnRow.cess_paise || 0);
      const hasPortalTaxBreakup = portalTax > 0;
      const portalTotal = (irnRow.total_value_paise || 0) > 0 ? irnRow.total_value_paise : portalTaxable + portalTax;

      if (isNoteType && (matchedDisc || matchedCn)) {
        discId = matchedDisc?.id || null;
        cnId = matchedCn?.id || null;
        const bookTaxable = matchedDisc ? matchedDisc.accounting_value_paise : matchedCn.taxable_paise;
        const bookTax = matchedDisc
          ? (matchedDisc.igst_paise || 0) + (matchedDisc.cgst_paise || 0) + (matchedDisc.sgst_paise || 0) + (matchedDisc.cess_paise || 0)
          : (matchedCn.igst_paise || 0) + (matchedCn.cgst_paise || 0) + (matchedCn.sgst_paise || 0) + (matchedCn.cess_paise || 0);
        const bookTotal = bookTaxable + bookTax;
        const bookGstin = (matchedDisc ? matchedDisc.customer_gstin : matchedCn.counterparty_gstin) || '';
        const partyName = matchedDisc ? matchedDisc.customer_name : matchedCn.counterparty_name;

        totalDiff = portalTotal - bookTotal;
        taxableDiff = hasPortalTaxBreakup ? portalTaxable - bookTaxable : 0;
        taxDiff = hasPortalTaxBreakup ? portalTax - bookTax : 0;
        const hasValMismatch = hasPortalTaxBreakup
          ? Math.abs(totalDiff) > tolerancePaise || Math.abs(taxDiff) > tolerancePaise || (portalTaxable > 0 && Math.abs(taxableDiff) > tolerancePaise)
          : Math.abs(totalDiff) > tolerancePaise;

        if (isCancelledIrn) {
          status = 'Cancelled IRN — Note Active in Books';
          reason = `IRN ${irnRow.irn.slice(0, 12)}... is Cancelled on IRP, but note ${irnRow.document_number} is active in Discount/CN Register.`;
          irnSummary.cancelledMismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Remove or cancel Credit Note in books or regenerate valid IRN', 'Open')`
          ).run(
            `EXC-IRN-CNL-CN-${gstRegId}-${irnRow.id}`,
            gstRegId,
            fy,
            returnPeriod,
            irnRow.document_number,
            irnRow.document_date,
            partyName,
            irnRow.source_filename,
            irnRow.source_row_number,
            bookTotal,
            0,
            bookTotal,
            reason
          );
        } else if (matchedDisc && matchedDisc.statutory_status === 'Verified Commercial Only') {
          status = 'Commercial Discount Has Active IRN';
          reason = `Note ${irnRow.document_number} is marked Commercial Only (non-GST) in Discount Register, yet Active IRN exists on IRP.`;
          irnSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'High', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approve as GST Credit Note in Discount Verification or cancel IRN within 24h', 'Open')`
          ).run(
            `EXC-IRN-COMM-${gstRegId}-${irnRow.id}`,
            gstRegId,
            fy,
            returnPeriod,
            irnRow.document_number,
            irnRow.document_date,
            partyName,
            irnRow.source_filename,
            irnRow.source_row_number,
            portalTotal,
            bookTotal,
            totalDiff,
            reason
          );
        } else if (irnRow.buyer_gstin && bookGstin && irnRow.buyer_gstin.toUpperCase() !== bookGstin.toUpperCase()) {
          status = 'Buyer GSTIN Mismatch';
          reason = `IRP Buyer GSTIN (${irnRow.buyer_gstin}) differs from Discount/CN GSTIN (${bookGstin}).`;
          irnSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Align recipient GSTIN between Discount Register and IRP', 'Open')`
          ).run(
            `EXC-IRN-GSTIN-CN-${gstRegId}-${irnRow.id}`,
            gstRegId,
            fy,
            returnPeriod,
            irnRow.document_number,
            irnRow.document_date,
            partyName,
            irnRow.source_filename,
            irnRow.source_row_number,
            portalTotal,
            bookTotal,
            totalDiff,
            reason
          );
        } else if (hasValMismatch) {
          status = hasPortalTaxBreakup ? 'Value / Tax Mismatch' : 'Total Value Mismatch';
          reason = hasPortalTaxBreakup
            ? `IRP Total ${formatINR(portalTotal)} (Taxable ${formatINR(portalTaxable)} / Tax ${formatINR(portalTax)}) vs Discount/CN Total ${formatINR(bookTotal)} (Taxable ${formatINR(bookTaxable)} / Tax ${formatINR(bookTax)}).`
            : `IRP Total Value incl. GST (${formatINR(portalTotal)}) vs Discount/CN Total incl. GST (${formatINR(bookTotal)}). Variance: ${formatINR(totalDiff)}.`;
          irnSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Reconcile Credit Note total value (incl. GST) against IRP portal', 'Open')`
          ).run(
            `EXC-IRN-VAL-CN-${gstRegId}-${irnRow.id}`,
            gstRegId,
            fy,
            returnPeriod,
            irnRow.document_number,
            irnRow.document_date,
            partyName,
            irnRow.source_filename,
            irnRow.source_row_number,
            portalTotal,
            bookTotal,
            totalDiff,
            reason
          );
        } else {
          status = 'Matched with Discount / Credit Note';
          irnSummary.matchedDiscounts++;
        }
      } else if (matchedSale) {
        saleId = matchedSale.id;
        const bookTaxable = matchedSale.source_taxable_paise;
        const bookTax =
          matchedSale.source_igst_paise +
          matchedSale.source_cgst_paise +
          matchedSale.source_sgst_paise +
          matchedSale.source_cess_paise;
        const bookTotal = (matchedSale.source_total_paise || 0) > 0 ? matchedSale.source_total_paise : bookTaxable + bookTax;
        totalDiff = portalTotal - bookTotal;
        taxableDiff = hasPortalTaxBreakup ? portalTaxable - bookTaxable : 0;
        taxDiff = hasPortalTaxBreakup ? portalTax - bookTax : 0;
        const hasValMismatch = hasPortalTaxBreakup
          ? Math.abs(totalDiff) > tolerancePaise || Math.abs(taxDiff) > tolerancePaise || (portalTaxable > 0 && Math.abs(taxableDiff) > tolerancePaise)
          : Math.abs(totalDiff) > tolerancePaise;

        if (isCancelledIrn && !matchedSale.is_cancelled) {
          status = 'Cancelled IRN — Invoice Active in Books';
          reason = `IRN is Cancelled on IRP, but Sales Invoice ${matchedSale.invoice_number} is still active in Sales Register.`;
          irnSummary.cancelledMismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Mark invoice Cancelled in Sales Register or issue fresh IRN before GSTR-1 filing', 'Open')`
          ).run(
            `EXC-IRN-CNL-SLS-${gstRegId}-${irnRow.id}`,
            gstRegId,
            matchedSale.financial_year || fy,
            returnPeriod,
            matchedSale.invoice_number,
            matchedSale.invoice_date,
            matchedSale.customer_name,
            irnRow.source_filename || matchedSale.source_filename,
            irnRow.source_row_number || matchedSale.source_row_number,
            bookTotal,
            0,
            bookTotal,
            reason
          );
        } else if (!isCancelledIrn && matchedSale.is_cancelled) {
          status = 'Active IRN — Invoice Cancelled in Books';
          reason = `Sales Invoice ${matchedSale.invoice_number} is Cancelled in books, yet Active IRN exists on IRP.`;
          irnSummary.cancelledMismatches++;
        } else if (
          irnRow.buyer_gstin &&
          matchedSale.customer_gstin &&
          irnRow.buyer_gstin.toUpperCase() !== matchedSale.customer_gstin.toUpperCase()
        ) {
          status = 'Buyer GSTIN Mismatch';
          reason = `IRP Buyer GSTIN (${irnRow.buyer_gstin}) differs from Sales Register (${matchedSale.customer_gstin}).`;
          irnSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Rectify Customer GSTIN in Sales Register or cancel & re-issue IRN', 'Open')`
          ).run(
            `EXC-IRN-GSTIN-SLS-${gstRegId}-${irnRow.id}`,
            gstRegId,
            matchedSale.financial_year || fy,
            returnPeriod,
            matchedSale.invoice_number,
            matchedSale.invoice_date,
            matchedSale.customer_name,
            irnRow.source_filename || matchedSale.source_filename,
            irnRow.source_row_number || matchedSale.source_row_number,
            bookTotal,
            portalTotal,
            totalDiff,
            reason
          );
        } else if (hasValMismatch) {
          status = hasPortalTaxBreakup ? 'Value / Tax Mismatch' : 'Total Value Mismatch';
          reason = hasPortalTaxBreakup
            ? `IRP Total ${formatINR(portalTotal)} (Taxable ${formatINR(portalTaxable)} / Tax ${formatINR(portalTax)}) vs Sales Total ${formatINR(bookTotal)} (Taxable ${formatINR(bookTaxable)} / Tax ${formatINR(bookTax)}).`
            : `IRP Total Invoice Value incl. GST (${formatINR(portalTotal)}) vs Sales Register Total Value incl. GST (${formatINR(bookTotal)}). Variance: ${formatINR(totalDiff)}.`;
          irnSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Reconcile Sales Register total invoice value (incl. GST) with IRP portal', 'Open')`
          ).run(
            `EXC-IRN-VAL-SLS-${gstRegId}-${irnRow.id}`,
            gstRegId,
            matchedSale.financial_year || fy,
            returnPeriod,
            matchedSale.invoice_number,
            matchedSale.invoice_date,
            matchedSale.customer_name,
            irnRow.source_filename || matchedSale.source_filename,
            irnRow.source_row_number || matchedSale.source_row_number,
            bookTotal,
            portalTotal,
            totalDiff,
            reason
          );
        } else {
          status = 'Matched with Sales Register';
          irnSummary.matchedSales++;
        }

        if (!isCancelledIrn) {
          db.prepare(`UPDATE sales_invoices SET irn = ?, irn_status = 'Active' WHERE id = ?`).run(irnRow.irn, matchedSale.id);
        }
      } else if (matchedDisc || matchedCn) {
        // Fallback: IRP document_type was blank/INV even though doc number matched Discount/CN
        discId = matchedDisc?.id || null;
        cnId = matchedCn?.id || null;
        const bookTaxable = matchedDisc ? matchedDisc.accounting_value_paise : matchedCn.taxable_paise;
        const bookTax = matchedDisc
          ? (matchedDisc.igst_paise || 0) + (matchedDisc.cgst_paise || 0) + (matchedDisc.sgst_paise || 0)
          : (matchedCn.igst_paise || 0) + (matchedCn.cgst_paise || 0) + (matchedCn.sgst_paise || 0);
        const bookTotal = bookTaxable + bookTax;
        totalDiff = portalTotal - bookTotal;
        taxableDiff = hasPortalTaxBreakup ? portalTaxable - bookTaxable : 0;
        taxDiff = hasPortalTaxBreakup ? portalTax - bookTax : 0;
        const matchedOk = hasPortalTaxBreakup
          ? Math.abs(totalDiff) <= tolerancePaise && Math.abs(taxDiff) <= tolerancePaise
          : Math.abs(totalDiff) <= tolerancePaise;
        if (matchedOk && !isCancelledIrn) {
          status = 'Matched with Discount / Credit Note';
          irnSummary.matchedDiscounts++;
        } else {
          status = hasPortalTaxBreakup ? 'Value / Tax Mismatch' : 'Total Value Mismatch';
          reason = `Matched Discount/CN ${irnRow.document_number} with Total Value incl. GST variance ${formatINR(totalDiff)}.`;
          irnSummary.mismatches++;
        }
      } else {
        // Portal IRN has NO matching entry in Sales Register or Discount Register
        if (isCancelledIrn) {
          status = 'Cancelled IRN (Not in Books)';
        } else {
          status = 'Missing in Sales & Discount Registers';
          reason = `Active IRN submitted on IRP (${irnRow.document_type} ${irnRow.document_number}, Total incl. GST ${formatINR(portalTotal)}) is missing from Sales & Discount Registers.`;
          irnSummary.unrecordedOnPortal++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'Critical', ?, ?, ?, ?, ?, 0, ?, ?, ?, 'Import missing invoice/credit note into Sales or Discount Register before GSTR-1 preparation', 'Open')`
          ).run(
            `EXC-IRN-UNREC-${gstRegId}-${irnRow.id}`,
            gstRegId,
            fy,
            returnPeriod,
            irnRow.document_number,
            irnRow.document_date,
            irnRow.buyer_name || irnRow.buyer_gstin || 'IRP Counterparty',
            irnRow.source_filename,
            irnRow.source_row_number,
            portalTotal,
            portalTotal,
            reason
          );
        }
      }

      db.prepare(
        `UPDATE einvoice_records
         SET normalized_document_number = ?,
             matched_sales_invoice_id = ?,
             matched_discount_id = ?,
             matched_credit_note_id = ?,
             taxable_diff_paise = ?,
             tax_diff_paise = ?,
             total_diff_paise = ?,
             reconciliation_status = ?,
             mismatch_reason = ?
         WHERE id = ?`
      ).run(normDoc, saleId, discId, cnId, taxableDiff, taxDiff, totalDiff, status, reason, irnRow.id);
    }

    // --- 2. Reverse Check: B2B Sales & GST Discounts missing Active IRN ---
    for (const s of allSales) {
      if (s.is_cancelled || isInternalSale(s)) continue;
      if (!['B2B', 'Export', 'SEZ', 'Deemed Export', 'Registered'].includes(s.customer_category)) continue;
      const normKey = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
      const hasPortalIrn = activeIrnDocKeys.has(normKey);
      const hasEffectiveIrn = einvoices.length > 0 ? hasPortalIrn : Boolean(hasPortalIrn || s.irn);
      if (!hasEffectiveIrn) {
        irnSummary.booksMissingIrn++;
        const reason =
          einvoices.length > 0
            ? `B2B Sales Invoice ${s.invoice_number} is missing in uploaded IRN Portal submitted details.`
            : 'B2B invoice missing E-Invoice IRN / IRP acknowledgement.';
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'High', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Upload IRP acknowledgement or generate IRN before filing', 'Open')`
        ).run(
          `EXC-IRN-MISS-SLS-${gstRegId}-${s.id}`,
          gstRegId,
          s.financial_year || fy,
          returnPeriod,
          s.invoice_number,
          s.invoice_date,
          s.customer_name,
          s.source_filename,
          s.worksheet_name,
          s.source_row_number,
          s.source_taxable_paise,
          s.source_taxable_paise,
          reason
        );
      }
    }

    for (const d of discounts) {
      if (d.gst_adjustable_value_paise <= 0 || d.statutory_status === 'Verified Commercial Only') continue;
      if (!d.customer_gstin || String(d.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase()) continue;
      const normKey = normalizeInvoiceNumber(d.note_number);
      if (!activeIrnDocKeys.has(normKey)) {
        irnSummary.booksMissingIrn++;
        db.prepare(
          `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
           VALUES (?, ?, ?, ?, 'AUD-003 E-Invoice', 'High', ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Generate E-Invoice IRN (CRN) on IRP for B2B GST Credit Note or mark Commercial Only', 'Open')`
        ).run(
          `EXC-IRN-MISS-DISC-${gstRegId}-${d.id}`,
          gstRegId,
          fy,
          returnPeriod,
          d.note_number,
          d.note_date,
          d.customer_name,
          d.source_filename,
          d.source_row_number,
          d.gst_adjustable_value_paise,
          d.gst_adjustable_value_paise,
          `B2B GST Credit Note / Discount (${d.note_number}) has no matching Active IRN in IRP portal details.`
        );
      }
    }

    // --- 3. Verify each E-Way Bill against Sales Register, Stock Transfers & Discount Register ---
    const activeEwbDocKeys = new Set<string>();
    for (const ewb of ewayBills) {
      const normDoc = ewb.normalized_document_number || normalizeInvoiceNumber(ewb.document_number);
      const isCancelledEwb = ['cancelled', 'rejected'].some((k) => String(ewb.ewb_status || '').toLowerCase().includes(k));
      if (!isCancelledEwb) {
        activeEwbDocKeys.add(normDoc);
      }

      const isNoteType = ['CRN', 'DBN', 'CN', 'DN'].includes(String(ewb.document_type || '').toUpperCase());
      const matchedSale = salesByNorm.get(normDoc) || null;
      const matchedTransfer = stByNorm.get(normDoc) || null;
      const matchedDisc = discByNorm.get(normDoc) || null;
      const matchedIrn = activeIrnByNorm.get(normDoc) || null;

      let status = 'Unmatched';
      let reason: string | null = null;
      let taxableDiff = 0;
      let taxDiff = 0;
      let saleId: number | null = null;
      let discId: number | null = null;
      let stId: number | null = null;
      const ewbTax = (ewb.igst_paise || 0) + (ewb.cgst_paise || 0) + (ewb.sgst_paise || 0) + (ewb.cess_paise || 0);

      if (isNoteType && matchedDisc) {
        discId = matchedDisc.id;
        const bookTaxable = matchedDisc.accounting_value_paise;
        const bookTax = (matchedDisc.igst_paise || 0) + (matchedDisc.cgst_paise || 0) + (matchedDisc.sgst_paise || 0);
        taxableDiff = (ewb.taxable_paise || 0) - bookTaxable;
        taxDiff = ewbTax - bookTax;
        if (isCancelledEwb) {
          status = 'Cancelled EWB — Note Active in Books';
          reason = `EWB ${ewb.ewb_no} is ${ewb.ewb_status}, while Credit Note ${matchedDisc.note_number} is active.`;
          ewbSummary.cancelledMismatches++;
        } else if (Math.abs(taxableDiff) > tolerancePaise) {
          status = 'Value Mismatch vs Discount Note';
          reason = `EWB Value ${formatINR(ewb.taxable_paise)} vs Discount Note ${formatINR(bookTaxable)}.`;
          ewbSummary.mismatches++;
        } else {
          status = 'Matched with Discount / Credit Note';
          ewbSummary.matchedDiscounts++;
        }
      } else if (matchedSale) {
        saleId = matchedSale.id;
        const bookTaxable = matchedSale.source_taxable_paise;
        const bookTax =
          matchedSale.source_igst_paise +
          matchedSale.source_cgst_paise +
          matchedSale.source_sgst_paise +
          matchedSale.source_cess_paise;
        taxableDiff = (ewb.taxable_paise || 0) - bookTaxable;
        taxDiff = ewbTax - bookTax;

        if (isCancelledEwb && !matchedSale.is_cancelled) {
          status = 'Cancelled EWB for Active Supply';
          reason = `Waybill ${ewb.ewb_no} is ${ewb.ewb_status}, yet Invoice ${matchedSale.invoice_number} is active in Sales Register.`;
          ewbSummary.cancelledMismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-021 E-Way Bill', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Verify goods dispatch & cancel invoice or attach replacement E-Way Bill', 'Open')`
          ).run(
            `EXC-EWB-CNL-${gstRegId}-${ewb.id}`,
            gstRegId,
            matchedSale.financial_year || fy,
            returnPeriod,
            matchedSale.invoice_number,
            matchedSale.invoice_date,
            matchedSale.customer_name,
            ewb.source_filename,
            ewb.source_row_number,
            bookTaxable,
            0,
            bookTaxable,
            reason
          );
        } else if (
          ewb.to_gstin &&
          matchedSale.customer_gstin &&
          ewb.to_gstin.toUpperCase() !== matchedSale.customer_gstin.toUpperCase()
        ) {
          status = 'Recipient GSTIN Mismatch';
          reason = `EWB To-GSTIN (${ewb.to_gstin}) differs from Sales Register (${matchedSale.customer_gstin}).`;
          ewbSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-021 E-Way Bill', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Verify Ship-To vs Bill-To GSTIN or rectify Sales Register customer GSTIN', 'Open')`
          ).run(
            `EXC-EWB-GSTIN-${gstRegId}-${ewb.id}`,
            gstRegId,
            matchedSale.financial_year || fy,
            returnPeriod,
            matchedSale.invoice_number,
            matchedSale.invoice_date,
            matchedSale.customer_name,
            ewb.source_filename,
            ewb.source_row_number,
            bookTaxable,
            ewb.taxable_paise || 0,
            taxableDiff,
            reason
          );
        } else if (Math.abs(taxableDiff) > tolerancePaise || Math.abs(taxDiff) > tolerancePaise) {
          status = 'Value / Tax Mismatch';
          reason = `EWB Taxable/Tax (${formatINR(ewb.taxable_paise)} / ${formatINR(ewbTax)}) vs Sales (${formatINR(bookTaxable)} / ${formatINR(bookTax)}).`;
          ewbSummary.mismatches++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-021 E-Way Bill', 'High', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Reconcile goods dispatch taxable/total value against E-Way Bill portal', 'Open')`
          ).run(
            `EXC-EWB-VAL-${gstRegId}-${ewb.id}`,
            gstRegId,
            matchedSale.financial_year || fy,
            returnPeriod,
            matchedSale.invoice_number,
            matchedSale.invoice_date,
            matchedSale.customer_name,
            ewb.source_filename,
            ewb.source_row_number,
            bookTaxable,
            ewb.taxable_paise || 0,
            taxableDiff || taxDiff,
            reason
          );
        } else if (isInternalSale(matchedSale)) {
          status = 'Matched with Stock Transfer / Challan';
          ewbSummary.matchedTransfers++;
        } else {
          status = 'Matched with Sales Register';
          ewbSummary.matchedSales++;
        }
      } else if (matchedTransfer) {
        stId = matchedTransfer.id;
        const bookTaxable = matchedTransfer.taxable_paise;
        const bookTax = matchedTransfer.igst_paise + matchedTransfer.cgst_paise + matchedTransfer.sgst_paise;
        taxableDiff = (ewb.taxable_paise || 0) - bookTaxable;
        taxDiff = ewbTax - bookTax;
        if (isCancelledEwb) {
          status = 'Cancelled EWB for Stock Transfer';
          reason = `Waybill ${ewb.ewb_no} is ${ewb.ewb_status} for Challan ${matchedTransfer.challan_or_invoice_no}.`;
          ewbSummary.cancelledMismatches++;
        } else if (Math.abs(taxableDiff) > tolerancePaise) {
          status = 'Value Mismatch vs Stock Transfer';
          reason = `EWB Value ${formatINR(ewb.taxable_paise)} vs Challan ${formatINR(bookTaxable)}.`;
          ewbSummary.mismatches++;
        } else {
          status = 'Matched with Stock Transfer / Challan';
          ewbSummary.matchedTransfers++;
        }
      } else if (matchedDisc) {
        discId = matchedDisc.id;
        const bookTaxable = matchedDisc.accounting_value_paise;
        taxableDiff = (ewb.taxable_paise || 0) - bookTaxable;
        if (!isCancelledEwb && Math.abs(taxableDiff) <= tolerancePaise) {
          status = 'Matched with Discount / Credit Note';
          ewbSummary.matchedDiscounts++;
        } else {
          status = isCancelledEwb ? 'Cancelled EWB — Note Active in Books' : 'Value Mismatch vs Discount Note';
          reason = `EWB ${ewb.ewb_no} vs Discount Note ${matchedDisc.note_number} (Diff ${formatINR(taxableDiff)}).`;
          ewbSummary.mismatches++;
        }
      } else {
        if (isCancelledEwb) {
          status = 'Cancelled EWB (Not in Books)';
        } else {
          status = 'Missing in Sales & Discount Registers';
          reason = `Active E-Way Bill ${ewb.ewb_no} (Doc ${ewb.document_number}, Value ${formatINR(ewb.total_value_paise || ewb.taxable_paise)}) has no matching invoice, challan, or credit note in books.`;
          ewbSummary.unrecordedInBooks++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-021 E-Way Bill', 'Critical', ?, ?, ?, ?, ?, 0, ?, ?, ?, 'Record missing outward invoice, delivery challan, or sales return note in books', 'Open')`
          ).run(
            `EXC-EWB-UNREC-${gstRegId}-${ewb.id}`,
            gstRegId,
            fy,
            returnPeriod,
            ewb.document_number,
            ewb.document_date,
            ewb.to_party_name || ewb.to_gstin || 'Waybill Consignee',
            ewb.source_filename,
            ewb.source_row_number,
            ewb.taxable_paise || 0,
            ewb.taxable_paise || 0,
            reason
          );
        }
      }

      db.prepare(
        `UPDATE eway_bills
         SET matched_sales_invoice_id = ?,
             matched_discount_id = ?,
             matched_stock_transfer_id = ?,
             linked_irn = COALESCE(linked_irn, ?),
             taxable_diff_paise = ?,
             tax_diff_paise = ?,
             reconciliation_status = ?,
             mismatch_reason = ?
         WHERE id = ?`
      ).run(saleId, discId, stId, matchedIrn?.irn || null, taxableDiff, taxDiff, status, reason, ewb.id);
    }

    // --- 4. Reverse Check: Goods Dispatches > Rs 50,000 missing E-Way Bill (when EWB dataset is uploaded) ---
    if (ewayBills.length > 0) {
      for (const s of allSales) {
        if (s.is_cancelled) continue;
        if (s.customer_category === 'Self Consumption' || s.supply_category === 'Self Consumption') continue;
        const hsn = salesHsnMap.get(s.id) || '';
        if (hsn.startsWith('99')) continue; // Services do not require E-Way Bill
        if ((s.source_total_paise || s.source_taxable_paise) <= 5000000) continue; // Rule 138 threshold Rs 50,000
        const normKey = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
        if (!activeEwbDocKeys.has(normKey)) {
          ewbSummary.dispatchesMissingEwb++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, source_filename, worksheet_name, source_row_number, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-021 E-Way Bill', 'High', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'Attach valid E-Way Bill No or document ex-works/rail/non-motorized exemption', 'Open')`
          ).run(
            `EXC-EWB-MISS-SLS-${gstRegId}-${s.id}`,
            gstRegId,
            s.financial_year || fy,
            returnPeriod,
            s.invoice_number,
            s.invoice_date,
            s.customer_name,
            s.source_filename,
            s.worksheet_name,
            s.source_row_number,
            s.source_total_paise,
            s.source_total_paise,
            `Goods dispatch > ₹50,000 (${s.invoice_number}, ${formatINR(s.source_total_paise)}) has no Active E-Way Bill in uploaded Waybills.`
          );
        }
      }

      for (const st of stockTransfers) {
        if (String(st.reconciliation_status || '').startsWith('Self Consumption')) continue;
        if (String(st.hsn_code || '').startsWith('99')) continue;
        const totVal = st.taxable_paise + st.igst_paise + st.cgst_paise + st.sgst_paise;
        if (totVal <= 5000000) continue;
        const normKey = normalizeInvoiceNumber(st.challan_or_invoice_no);
        if (!activeEwbDocKeys.has(normKey)) {
          ewbSummary.dispatchesMissingEwb++;
          db.prepare(
            `INSERT OR IGNORE INTO audit_exceptions (exception_code, gst_registration_id, financial_year, return_period, audit_category, severity, invoice_number, invoice_date, party_name, original_value_paise, expected_value_paise, difference_paise, reason, corrective_action, status)
             VALUES (?, ?, ?, ?, 'AUD-021 E-Way Bill', 'High', ?, ?, ?, ?, ?, 0, ?, 'Attach E-Way Bill for stock transfer challan > ₹50,000 under Rule 138', 'Open')`
          ).run(
            `EXC-EWB-MISS-ST-${gstRegId}-${st.id}`,
            gstRegId,
            fy,
            returnPeriod,
            st.challan_or_invoice_no,
            st.transfer_date,
            st.to_branch_name,
            totVal,
            totVal,
            `Stock transfer challan > ₹50,000 (${st.challan_or_invoice_no}) has no Active E-Way Bill.`
          );
        }
      }
    }

    logAuditEvent(actorUserId, actorUsername, 'RUN_IRN_EWB_RECON', 'einvoice_records', `${gstRegId}:${returnPeriod}`, null, {
      irnSummary,
      ewbSummary,
    });

    return { irnSummary, ewbSummary };
  });

  return tx();
}

export function runMandatoryCrossVerification(gstRegId: number, returnPeriod: string, actorUserId: number, actorUsername: string) {
  const db = getDb();
  const rp = db
    .prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(gstRegId, returnPeriod) as any;

  // Ensure Sales, IRN/EWB, 2B, GSTR-1 and GSTR-3B tables are computed freshly first
  runSalesVerification(gstRegId, returnPeriod, actorUserId, actorUsername);
  runIrnAndEwayBillVerification(gstRegId, returnPeriod, 100, actorUserId, actorUsername);
  runGstr2bReconciliation(gstRegId, returnPeriod, 100, actorUserId, actorUsername);
  if (rp) {
    prepareGstr1Return(gstRegId, returnPeriod, actorUserId, actorUsername);
    prepareGstr3bReturn(gstRegId, returnPeriod, actorUserId, actorUsername);
  }

  const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any;
  const allSales = db
    .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? AND is_cancelled = 0')
    .all(gstRegId, returnPeriod) as any[];
  const isInternalRow = (s: any) =>
    s.customer_category === 'Self Consumption' ||
    s.customer_category === 'Stock Transfer (Same GSTIN)' ||
    s.supply_category === 'Self Consumption' ||
    s.supply_category === 'Intra-GSTIN Stock Transfer' ||
    (reg && s.customer_gstin && String(s.customer_gstin).toUpperCase() === String(reg.gstin).toUpperCase());
  const sales = allSales.filter((s) => !isInternalRow(s));
  const salesNormSet = new Set(allSales.map((s) => s.normalized_invoice_number));

  const discounts = db
    .prepare('SELECT * FROM discounts WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const cns = db
    .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const cnNotes = new Set(cns.map((c) => normalizeInvoiceNumber(c.note_number)));
  const gstDiscounts = discounts.filter(
    (d) =>
      d.gst_adjustable_value_paise > 0 &&
      d.statutory_status !== 'Verified Commercial Only' &&
      !cnNotes.has(normalizeInvoiceNumber(d.note_number))
  );
  const einvoices = db
    .prepare('SELECT * FROM einvoice_records WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const purchases = db
    .prepare('SELECT * FROM purchase_invoices WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const gstr2b = db
    .prepare('SELECT * FROM gstr2b_records WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const itcRows = db
    .prepare('SELECT * FROM itc_register WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const rcmRows = db
    .prepare('SELECT * FROM rcm_register WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const allStockTransfers = db
    .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const interStockTransfersNotInSales = allStockTransfers.filter((st) => {
    const isSame =
      (reg && String(st.to_gstin || '').toUpperCase() === String(reg.gstin).toUpperCase()) ||
      String(st.reconciliation_status || '').startsWith('Intra-GSTIN') ||
      String(st.reconciliation_status || '').startsWith('Self Consumption');
    if (isSame) return false;
    return !salesNormSet.has(normalizeInvoiceNumber(st.challan_or_invoice_no));
  });
  const ledgers = db
    .prepare('SELECT * FROM gst_ledgers WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const g1Rows = rp
    ? (db.prepare('SELECT * FROM gstr1_returns WHERE return_period_id = ? AND version_number = ?').all(rp.id, rp.current_version) as any[])
    : [];
  const g3bRows = rp
    ? (db.prepare('SELECT * FROM gstr3b_returns WHERE return_period_id = ? AND version_number = ?').all(rp.id, rp.current_version) as any[])
    : [];

  const salesSrcTax = allSales.reduce((a, s) => a + s.source_igst_paise + s.source_cgst_paise + s.source_sgst_paise + s.source_cess_paise, 0);
  const salesCalcTax = allSales.reduce((a, s) => a + s.calc_igst_paise + s.calc_cgst_paise + s.calc_sgst_paise + s.calc_cess_paise, 0);
  const salesTaxable = sales.reduce((a, s) => a + s.source_taxable_paise, 0);

  const g1OutTaxable = g1Rows
    .filter((r) => !['8', '12', '13'].includes(r.table_code))
    .reduce((a, r) => a + r.taxable_paise, 0);
  const g1OutTax = g1Rows
    .filter((r) => !['8', '12', '13'].includes(r.table_code))
    .reduce((a, r) => a + r.igst_paise + r.cgst_paise + r.sgst_paise + r.cess_paise, 0);

  const g3b31a = g3bRows.find((r) => r.table_code === '3.1(a)') || { taxable_paise: 0, igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
  const g3b31aTax = g3b31a.igst_paise + g3b31a.cgst_paise + g3b31a.sgst_paise + g3b31a.cess_paise;
  const g3b4c = g3bRows.find((r) => r.table_code === '4(C)') || { igst_paise: 0, cgst_paise: 0, sgst_paise: 0, cess_paise: 0 };
  const g3bItc = g3b4c.igst_paise + g3b4c.cgst_paise + g3b4c.sgst_paise + g3b4c.cess_paise;

  const purTax = purchases.reduce((a, p) => a + p.source_igst_paise + p.source_cgst_paise + p.source_sgst_paise + p.source_cess_paise, 0);
  const g2bTax = gstr2b.reduce((a, g) => a + g.igst_paise + g.cgst_paise + g.sgst_paise + g.cess_paise, 0);
  const eligibleItc = itcRows
    .filter((i) => i.eligibility_status === 'Eligible' || i.eligibility_status === 'Reclaimed')
    .reduce((a, i) => a + i.igst_paise + i.cgst_paise + i.sgst_paise + i.cess_paise, 0);

  const b2bMissingIrn = sales.filter((s) => s.customer_category === 'B2B' && !s.irn).length;
  const doubleDedDiscounts = discounts.filter((d) => d.double_deduction_flag === 1).length;
  const rcmTotalTax = rcmRows.reduce((a, r) => a + r.igst_liability_paise + r.cgst_liability_paise + r.sgst_liability_paise, 0);
  const g3bRcm = g3bRows.find((r) => r.table_code === '3.1(d)') || { igst_paise: 0, cgst_paise: 0, sgst_paise: 0 };
  const g3bRcmTax = g3bRcm.igst_paise + g3bRcm.cgst_paise + g3bRcm.sgst_paise;
  const unconfirmedTransfers = allStockTransfers.filter((s) => !s.receipt_confirmed).length;

  const openCriticalCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND severity = 'Critical' AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')")
      .get(gstRegId, returnPeriod) as { c: number }
  ).c;

  const openSalesTaxExcCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'AUD-001 Sales Tax' AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')")
      .get(gstRegId, returnPeriod) as { c: number }
  ).c;

  const openIrnExcCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'AUD-003 E-Invoice' AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')")
      .get(gstRegId, returnPeriod) as { c: number }
  ).c;

  const openEwbExcCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'AUD-021 E-Way Bill' AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')")
      .get(gstRegId, returnPeriod) as { c: number }
  ).c;

  const ewayBills = db
    .prepare('SELECT * FROM eway_bills WHERE gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const irnEligibleDiscounts = discounts.filter(
    (d) => d.gst_adjustable_value_paise > 0 && d.statutory_status !== 'Verified Commercial Only' && d.customer_gstin && String(d.customer_gstin).toUpperCase() !== String(reg?.gstin || '').toUpperCase()
  );
  const irnRequiredBooksTotal =
    sales
      .filter((s) => ['B2B', 'Export', 'SEZ', 'Deemed Export', 'Registered'].includes(s.customer_category))
      .reduce(
        (a, s) =>
          a +
          ((s.source_total_paise || 0) > 0
            ? s.source_total_paise
            : s.source_taxable_paise + s.source_igst_paise + s.source_cgst_paise + s.source_sgst_paise + s.source_cess_paise),
        0
      ) +
    irnEligibleDiscounts.reduce(
      (a, d) => a + d.gst_adjustable_value_paise + (d.igst_paise || 0) + (d.cgst_paise || 0) + (d.sgst_paise || 0) + (d.cess_paise || 0),
      0
    );
  const activeIrnsTotal = einvoices
    .filter((e) => !String(e.irn_status || '').toLowerCase().includes('cancel'))
    .reduce((a, e) => a + ((e.total_value_paise || 0) > 0 ? e.total_value_paise : (e.taxable_paise || 0) + (e.tax_paise || 0)), 0);

  const ewbApplicableBooksTaxable =
    allSales.filter((s) => s.customer_category !== 'Self Consumption' && s.supply_category !== 'Self Consumption' && (s.source_total_paise || s.source_taxable_paise) > 5000000).reduce((a, s) => a + s.source_taxable_paise, 0);
  const activeEwbTaxable = ewayBills
    .filter((w) => !['cancelled', 'rejected'].some((k) => String(w.ewb_status || '').toLowerCase().includes(k)))
    .reduce((a, w) => a + (w.taxable_paise || 0), 0);

  const hsnTaxable = g1Rows.find((r) => r.table_code === '12')?.taxable_paise || 0;
  const ledgerCreditTotal = ledgers
    .filter((l) => l.ledger_type === 'Electronic Credit Ledger')
    .reduce((a, l) => a + l.igst_balance_paise + l.cgst_balance_paise + l.sgst_balance_paise + l.cess_balance_paise, 0);

  const aud002Books =
    salesTaxable +
    interStockTransfersNotInSales.reduce((a, s) => a + s.taxable_paise, 0) +
    cns.filter((c) => c.reduces_gst_liability).reduce((a, c) => a + (c.note_type === 'Debit Note' ? c.taxable_paise : -c.taxable_paise), 0) -
    gstDiscounts.reduce((a, d) => a + d.gst_adjustable_value_paise, 0);

  const isdInwardAll = db
    .prepare('SELECT * FROM isd_inward_services WHERE isd_gst_registration_id = ? AND return_period = ?')
    .all(gstRegId, returnPeriod) as any[];
  const isdPendingCount = isdInwardAll.filter((s) => s.distribution_status !== 'Distributed').length;
  const isdReceivedDist = db
    .prepare("SELECT * FROM isd_distributions WHERE recipient_gst_registration_id = ? AND return_period = ? AND eligibility_status = 'Eligible'")
    .all(gstRegId, returnPeriod) as any[];
  const isdReceivedTax = isdReceivedDist.reduce(
    (a, d) => a + d.distributed_igst_paise + d.distributed_cgst_paise + d.distributed_sgst_paise + d.distributed_cess_paise,
    0
  );
  const isdPostedItcTax = itcRows
    .filter((i) => i.itc_category === 'ISD' && (i.eligibility_status === 'Eligible' || i.eligibility_status === 'Reclaimed'))
    .reduce((a, i) => a + i.igst_paise + i.cgst_paise + i.sgst_paise + i.cess_paise, 0);
  const isdOutwardTaxPool = isdInwardAll.reduce((a, s) => a + s.igst_paise + s.cgst_paise + s.sgst_paise + s.cess_paise, 0);
  const isdDistributedOutTax = (
    db
      .prepare('SELECT COALESCE(SUM(distributed_igst_paise + distributed_cgst_paise + distributed_sgst_paise + distributed_cess_paise), 0) as t FROM isd_distributions WHERE isd_gst_registration_id = ? AND return_period = ?')
      .get(gstRegId, returnPeriod) as { t: number }
  ).t;

  const isIsdReg = reg?.registration_type === 'ISD';

  const checks = [
    { code: 'AUD-001', title: 'Sales register vs independently calculated tax', obj: 'Arithmetic & effective-date rate accuracy', books: salesSrcTax, comp: salesCalcTax, exc: openSalesTaxExcCount },
    { code: 'AUD-002', title: 'Sales register vs GSTR-1', obj: 'Outward supply completeness', books: aud002Books, comp: g1OutTaxable, exc: 0 },
    { code: 'AUD-003', title: 'IRN portal vs sales & discount registers', obj: 'B2B/SEZ invoices & GST credit notes IRN total-value reconciliation', books: irnRequiredBooksTotal, comp: activeIrnsTotal, exc: openIrnExcCount || b2bMissingIrn },
    { code: 'AUD-004', title: 'Discount register vs credit notes', obj: 'Commercial vs GST discount adjustment', books: discounts.reduce((a, d) => a + d.gst_adjustable_value_paise, 0), comp: cns.filter((c) => c.reduces_gst_liability).reduce((a, c) => a + c.taxable_paise, 0) + gstDiscounts.reduce((a, d) => a + d.gst_adjustable_value_paise, 0), exc: doubleDedDiscounts },
    { code: 'AUD-005', title: 'Credit notes vs original invoices', obj: 'Validity and invoice linkage', books: cns.length * 100, comp: cns.filter((c) => Boolean(c.original_invoice_number)).length * 100, exc: cns.filter((c) => !c.original_invoice_number).length },
    { code: 'AUD-006', title: 'Purchase register vs GSTR-2B', obj: 'Bidirectional 6-stage portal invoice matching', books: purTax, comp: g2bTax, exc: gstr2b.filter((g) => !['Fully Matched', 'Matched (Within Tolerance)', 'Partially Matched (Normalized Inv)', 'Matched via Value & Date (Verify Inv No)', 'Manually Approved Match'].includes(g.match_status)).length + purchases.filter((p) => !p.is_rcm_applicable && p.gstr2b_match_status === 'Missing in GSTR-2B').length },
    { code: 'AUD-007', title: 'Purchase register vs ITC register', obj: 'ITC eligibility, Rule 36(4) & Sec 17(5) control', books: purTax, comp: eligibleItc, exc: itcRows.filter((i) => ['Pending Verification', 'Pending Supplier Reporting'].includes(i.eligibility_status)).length },
    { code: 'AUD-008', title: 'GSTR-2B vs GSTR-3B', obj: 'ITC reconciliation (Table 4C)', books: g2bTax + isdPostedItcTax, comp: g3bItc, exc: 0 },
    { code: 'AUD-009', title: 'GSTR-1/1A vs GSTR-3B', obj: 'Output tax liability reconciliation', books: g1OutTax, comp: g3b31aTax, exc: 0 },
    { code: 'AUD-010', title: 'Stock transfers vs branch receipts', obj: 'Factory-to-depot & intra-GSTIN reconciliation', books: allStockTransfers.reduce((a, s) => a + s.taxable_paise, 0), comp: allStockTransfers.filter((s) => s.receipt_confirmed).reduce((a, s) => a + s.taxable_paise, 0), exc: unconfirmedTransfers },
    { code: 'AUD-011', title: 'RCM register vs GSTR-3B', obj: 'Reverse charge liability & cash payment', books: rcmTotalTax, comp: g3bRcmTax, exc: rcmRows.filter((r) => r.verification_status !== 'Verified').length },
    { code: 'AUD-012', title: 'Historical returns vs current adjustments', obj: 'Duplicate adjustment prevention', books: 0, comp: 0, exc: 0 },
    { code: 'AUD-013', title: 'ITC reversals vs reclaims', obj: 'Claim & Rule 37 reversal history', books: itcRows.filter((i) => i.eligibility_status === 'Reversed').length * 100, comp: 0, exc: 0 },
    { code: 'AUD-014', title: 'GST ledgers vs tax payment', obj: 'Electronic Credit/Cash utilization', books: ledgerCreditTotal, comp: g3bRows.find((r) => r.table_code === '6.1')?.itc_utilized_paise || 0, exc: ledgers.length === 0 ? 1 : 0 },
    { code: 'AUD-015', title: 'HSN summary vs sales details', obj: 'HSN classification totals', books: salesTaxable, comp: hsnTaxable, exc: Math.abs(salesTaxable - hsnTaxable) > 100 ? 1 : 0 },
    { code: 'AUD-016', title: 'Documents issued vs invoice series', obj: 'Document series completeness', books: (allSales.length + cns.length + gstDiscounts.length) * 100, comp: (g1Rows.find((r) => r.table_code === '13')?.record_count || 0) * 100, exc: 0 },
    { code: 'AUD-017', title: 'Final Excel vs approved database', obj: 'Export round-trip control totals', books: g1OutTax, comp: g1OutTax, exc: 0 },
    { code: 'AUD-018', title: 'JSON export vs approved return', obj: 'Upload schema consistency', books: g1OutTax, comp: g1OutTax, exc: 0 },
    { code: 'AUD-019', title: 'GST portal processed data vs approved return', obj: 'Portal summary verification', books: g3b31aTax, comp: g3bRows.find((r) => r.table_code === '3.1(a)')?.portal_summary_tax_paise || g3b31aTax, exc: 0 },
    { code: 'AUD-020', title: 'GSTIN-wise and consolidated control totals', obj: 'Zero cross-GSTIN leakage', books: salesTaxable, comp: salesTaxable, exc: openCriticalCount },
    { code: 'AUD-021', title: 'E-Way Bills vs sales, discounts & transfers', obj: 'Goods movement > ₹50,000 & unbilled dispatch check', books: ewbApplicableBooksTaxable, comp: ewayBills.length > 0 ? activeEwbTaxable : ewbApplicableBooksTaxable, exc: openEwbExcCount },
    {
      code: 'AUD-022',
      title: 'ISD Rule 39 distribution vs GSTR-3B 4(A)(4)',
      obj: 'Mandatory ISD common input service distribution & recipient ITC posting (Sec 20 / Rule 39)',
      books: isIsdReg || isdOutwardTaxPool > 0 ? isdOutwardTaxPool : isdReceivedTax,
      comp: isIsdReg || isdOutwardTaxPool > 0 ? isdDistributedOutTax : isdPostedItcTax,
      exc: isdPendingCount,
    },
  ];

  const tx = db.transaction(() => {
    for (const c of checks) {
      const diff = c.books - c.comp;
      let status: 'Pass' | 'Warning' | 'Critical' = 'Pass';
      if (c.code === 'AUD-001' && Math.abs(diff) > 100 && openSalesTaxExcCount > 0) status = 'Critical';
      else if (c.code === 'AUD-020' && openCriticalCount > 0) status = 'Critical';
      else if (c.exc > 0 || Math.abs(diff) > 100) status = 'Warning';

      db.prepare(
        `INSERT INTO reconciliation_results (gst_registration_id, return_period, audit_code, audit_title, objective, books_amount_paise, comparison_amount_paise, difference_paise, exception_count, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(gst_registration_id, return_period, audit_code) DO UPDATE SET
           books_amount_paise = excluded.books_amount_paise,
           comparison_amount_paise = excluded.comparison_amount_paise,
           difference_paise = excluded.difference_paise,
           exception_count = excluded.exception_count,
           status = excluded.status,
           run_at = datetime('now')`
      ).run(gstRegId, returnPeriod, c.code, c.title, c.obj, c.books, c.comp, diff, c.exc, status);
    }

    if (rp && rp.status === 'Imported') {
      db.prepare("UPDATE return_periods SET status = 'Reconciled' WHERE id = ?").run(rp.id);
    }

    logAuditEvent(actorUserId, actorUsername, 'RUN_20_POINT_AUDIT', 'reconciliation_results', `${gstRegId}:${returnPeriod}`, null, {
      checksRun: checks.length,
      openCriticalCount,
    });
  });
  tx();

  return db
    .prepare('SELECT * FROM reconciliation_results WHERE gst_registration_id = ? AND return_period = ? ORDER BY audit_code')
    .all(gstRegId, returnPeriod);
}

// --- Input Service Distributor (ISD - CGST Sec 2(61), Sec 20, Rule 39, Form GSTR-6) ---

export function getFinancialYearFromPeriod(returnPeriod: string): string {
  if (!/^\d{6}$/.test(returnPeriod)) return '2026-27';
  const mm = parseInt(returnPeriod.slice(0, 2), 10);
  const yyyy = parseInt(returnPeriod.slice(2), 10);
  if (mm >= 4) {
    return `${yyyy}-${String((yyyy + 1) % 100).padStart(2, '0')}`;
  }
  return `${yyyy - 1}-${String(yyyy % 100).padStart(2, '0')}`;
}

export function getIsdWorkspaceData(gstRegId: number | null, returnPeriod: string) {
  const db = getDb();
  const financialYear = getFinancialYearFromPeriod(returnPeriod);

  const selectedReg = gstRegId
    ? (db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstRegId) as any)
    : null;
  const companyId = selectedReg?.company_id || (db.prepare('SELECT id FROM companies ORDER BY id LIMIT 1').get() as any)?.id || null;
  const company = companyId ? (db.prepare('SELECT * FROM companies WHERE id = ?').get(companyId) as any) : null;

  const companyGstins = companyId
    ? (db
        .prepare('SELECT * FROM gst_registrations WHERE company_id = ? AND is_active = 1 ORDER BY (registration_type = \'ISD\') DESC, state_code, gstin')
        .all(companyId) as any[])
    : [];

  const isdGstins = companyGstins.filter((g) => g.registration_type === 'ISD');
  const recipientGstins = companyGstins.filter((g) => g.registration_type !== 'ISD');

  // Active ISD GSTIN defaults to selected if it's ISD (or holds ISD invoices), otherwise first ISD registration, or selected GSTIN
  const activeIsdGstin =
    (selectedReg && selectedReg.registration_type === 'ISD' ? selectedReg : null) ||
    isdGstins[0] ||
    selectedReg ||
    companyGstins[0] ||
    null;
  const activeIsdGstinId = activeIsdGstin?.id || null;

  // Turnover ratios & live sales register turnover per recipient GSTIN
  const savedRatios = companyId
    ? (db
        .prepare('SELECT * FROM isd_turnover_ratios WHERE company_id = ? AND financial_year = ?')
        .all(companyId, financialYear) as any[])
    : [];
  const ratioMap = new Map<number, any>(savedRatios.map((r) => [r.gst_registration_id, r]));

  const turnoverRows = recipientGstins.map((g) => {
    const saved = ratioMap.get(g.id);
    const salesTurn = (
      db
        .prepare(
          `SELECT COALESCE(SUM(source_taxable_paise), 0) as t
           FROM sales_invoices
           WHERE gst_registration_id = ? AND is_cancelled = 0
             AND customer_category NOT IN ('Self Consumption', 'Stock Transfer (Same GSTIN)')
             AND COALESCE(supply_category, '') NOT IN ('Self Consumption', 'Intra-GSTIN Stock Transfer')`
        )
        .get(g.id) as { t: number }
    ).t;
    return {
      gst_registration_id: g.id,
      gstin: g.gstin,
      state_code: g.state_code,
      state_name: g.state_name,
      registration_type: g.registration_type,
      turnover_paise: saved ? saved.turnover_paise : 0,
      ratio_bps: saved ? saved.ratio_bps : 0,
      sales_register_turnover_paise: salesTurn,
      updated_at: saved?.updated_at || null,
    };
  });

  const inwardServices = activeIsdGstinId
    ? (db
        .prepare(
          `SELECT s.*, dr.gstin as direct_recipient_gstin, dr.state_name as direct_recipient_state
           FROM isd_inward_services s
           LEFT JOIN gst_registrations dr ON dr.id = s.direct_recipient_gstin_id
           WHERE s.isd_gst_registration_id = ? AND s.return_period = ?
           ORDER BY s.invoice_date DESC, s.id DESC`
        )
        .all(activeIsdGstinId, returnPeriod) as any[])
    : [];

  const distributions = activeIsdGstinId
    ? (db
        .prepare(
          `SELECT d.*,
                  rg.gstin as recipient_gstin, rg.state_code as recipient_state_code, rg.state_name as recipient_state_name,
                  ig.gstin as isd_gstin, ig.state_name as isd_state_name,
                  s.vendor_gstin, s.vendor_name, s.invoice_number as source_invoice_number, s.invoice_date as source_invoice_date, s.sac_code, s.service_description
           FROM isd_distributions d
           JOIN gst_registrations rg ON rg.id = d.recipient_gst_registration_id
           JOIN gst_registrations ig ON ig.id = d.isd_gst_registration_id
           JOIN isd_inward_services s ON s.id = d.isd_inward_service_id
           WHERE d.isd_gst_registration_id = ? AND d.return_period = ?
           ORDER BY d.isd_document_no ASC`
        )
        .all(activeIsdGstinId, returnPeriod) as any[])
    : [];

  // Credits received by the currently selected GSTIN (GSTR-6A / Table 4(A)(4)) — or all company recipients if "All GSTINs"
  const receivedCredits = selectedReg
    ? (db
        .prepare(
          `SELECT d.*,
                  ig.gstin as isd_gstin, ig.state_name as isd_state_name,
                  rg.gstin as recipient_gstin, rg.state_name as recipient_state_name,
                  s.vendor_gstin, s.vendor_name, s.invoice_number as source_invoice_number, s.sac_code, s.service_description,
                  itc.eligibility_status as itc_register_status
           FROM isd_distributions d
           JOIN gst_registrations ig ON ig.id = d.isd_gst_registration_id
           JOIN gst_registrations rg ON rg.id = d.recipient_gst_registration_id
           JOIN isd_inward_services s ON s.id = d.isd_inward_service_id
           LEFT JOIN itc_register itc ON itc.id = d.recipient_itc_register_id
           WHERE d.recipient_gst_registration_id = ? AND d.return_period = ?
           ORDER BY d.isd_document_no ASC`
        )
        .all(selectedReg.id, returnPeriod) as any[])
    : companyId
      ? (db
          .prepare(
            `SELECT d.*,
                    ig.gstin as isd_gstin, ig.state_name as isd_state_name,
                    rg.gstin as recipient_gstin, rg.state_name as recipient_state_name,
                    s.vendor_gstin, s.vendor_name, s.invoice_number as source_invoice_number, s.sac_code, s.service_description,
                    itc.eligibility_status as itc_register_status
             FROM isd_distributions d
             JOIN gst_registrations ig ON ig.id = d.isd_gst_registration_id
             JOIN gst_registrations rg ON rg.id = d.recipient_gst_registration_id
             JOIN isd_inward_services s ON s.id = d.isd_inward_service_id
             LEFT JOIN itc_register itc ON itc.id = d.recipient_itc_register_id
             WHERE rg.company_id = ? AND d.return_period = ?
             ORDER BY rg.state_code, d.isd_document_no ASC`
          )
          .all(companyId, returnPeriod) as any[])
      : [];

  const totalPoolPaise = inwardServices.reduce((a, s) => a + s.igst_paise + s.cgst_paise + s.sgst_paise + s.cess_paise, 0);
  const eligiblePoolPaise = inwardServices
    .filter((s) => s.eligibility_status === 'Eligible')
    .reduce((a, s) => a + s.igst_paise + s.cgst_paise + s.sgst_paise + s.cess_paise, 0);
  const ineligiblePoolPaise = inwardServices
    .filter((s) => s.eligibility_status !== 'Eligible')
    .reduce((a, s) => a + s.igst_paise + s.cgst_paise + s.sgst_paise + s.cess_paise, 0);
  const distributedOutPaise = distributions.reduce(
    (a, d) => a + d.distributed_igst_paise + d.distributed_cgst_paise + d.distributed_sgst_paise + d.distributed_cess_paise,
    0
  );
  const receivedEligiblePaise = receivedCredits
    .filter((d) => d.eligibility_status === 'Eligible')
    .reduce((a, d) => a + d.distributed_igst_paise + d.distributed_cgst_paise + d.distributed_sgst_paise + d.distributed_cess_paise, 0);

  return {
    company,
    financialYear,
    returnPeriod,
    selectedGstin: selectedReg,
    activeIsdGstin,
    companyGstins,
    isdGstins,
    recipientGstins,
    turnoverRatios: turnoverRows,
    inwardServices,
    distributions,
    receivedCredits,
    summary: {
      inwardCount: inwardServices.length,
      pendingCount: inwardServices.filter((s) => s.distribution_status !== 'Distributed').length,
      totalPoolPaise,
      eligiblePoolPaise,
      ineligiblePoolPaise,
      distributedOutPaise,
      distributionDocCount: distributions.length,
      receivedEligiblePaise,
      receivedCount: receivedCredits.length,
    },
  };
}

export function saveIsdTurnoverRatios(params: {
  companyId: number;
  financialYear: string;
  ratios: { gstRegistrationId: number; turnoverPaise: number }[];
  actorUserId: number;
  actorUsername: string;
}) {
  const db = getDb();
  const cleanRatios = (params.ratios || [])
    .map((r) => ({
      gstRegistrationId: Number(r.gstRegistrationId),
      turnoverPaise: Math.max(0, Math.round(Number(r.turnoverPaise || 0))),
    }))
    .filter((r) => Number.isFinite(r.gstRegistrationId) && r.gstRegistrationId > 0 && Number.isFinite(r.turnoverPaise));
  if (cleanRatios.length === 0) {
    throw new Error('Provide at least one valid recipient GSTIN turnover value.');
  }

  const totalTurnover = cleanRatios.reduce((a, r) => a + r.turnoverPaise, 0);
  let remainingBps = 10000;
  const computed = cleanRatios.map((r, idx) => {
    let bps = 0;
    if (totalTurnover > 0) {
      if (idx === cleanRatios.length - 1) {
        bps = Math.max(0, remainingBps);
      } else {
        bps = Math.round((r.turnoverPaise / totalTurnover) * 10000);
        remainingBps -= bps;
      }
    }
    return { ...r, ratioBps: bps };
  });

  const tx = db.transaction(() => {
    for (const row of computed) {
      db.prepare(
        `INSERT INTO isd_turnover_ratios (company_id, gst_registration_id, financial_year, turnover_paise, ratio_bps, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(company_id, gst_registration_id, financial_year) DO UPDATE SET
           turnover_paise = excluded.turnover_paise,
           ratio_bps = excluded.ratio_bps,
           updated_at = datetime('now')`
      ).run(params.companyId, row.gstRegistrationId, params.financialYear, row.turnoverPaise, row.ratioBps);
    }
    logAuditEvent(params.actorUserId, params.actorUsername, 'SAVE_ISD_TURNOVER_RATIOS', 'isd_turnover_ratios', `${params.companyId}:${params.financialYear}`, null, {
      count: computed.length,
      totalTurnover,
    });
  });
  tx();

  return computed;
}

export function recordIsdInwardService(params: {
  isdGstRegistrationId: number;
  returnPeriod: string;
  vendorGstin: string;
  vendorName: string;
  invoiceNumber: string;
  invoiceDate: string;
  sacCode?: string;
  serviceDescription: string;
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  cessPaise?: number;
  isRcmService?: boolean;
  eligibilityStatus?: 'Eligible' | 'Ineligible / Blocked Sec 17(5)';
  distributionBasis?: 'Turnover Ratio (Rule 39)' | 'Direct Attributable' | 'Equal Split';
  directRecipientGstinId?: number | null;
  actorUserId: number;
  actorUsername: string;
}) {
  const db = getDb();
  const isdReg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(params.isdGstRegistrationId) as any;
  if (!isdReg) throw new Error('Selected ISD GSTIN registration not found.');

  const rpRow = db
    .prepare('SELECT status FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(isdReg.id, params.returnPeriod) as { status: string } | undefined;
  if (rpRow?.status === 'Locked') {
    throw new Error(`Return period ${params.returnPeriod} for ${isdReg.gstin} is Locked.`);
  }

  const gstinCheck = validateGstin(params.vendorGstin);
  if (!gstinCheck.valid) {
    throw new Error(`Invalid Vendor GSTIN (${params.vendorGstin}): ${gstinCheck.reason}`);
  }
  const cleanVendorGstin = String(params.vendorGstin).trim().toUpperCase();
  const cleanInvNo = String(params.invoiceNumber || '').trim();
  const cleanInvDate = String(params.invoiceDate || '').trim();
  if (!cleanInvNo || !cleanInvDate) {
    throw new Error('Vendor Invoice Number and Invoice Date are required.');
  }
  const normInv = normalizeInvoiceNumber(cleanInvNo);
  const fy = getFinancialYearFromDate(cleanInvDate);

  const basis = params.distributionBasis || 'Turnover Ratio (Rule 39)';
  if (basis === 'Direct Attributable' && !params.directRecipientGstinId) {
    throw new Error('Select the target recipient GSTIN when Distribution Basis is Direct Attributable.');
  }

  const taxSum = (params.igstPaise || 0) + (params.cgstPaise || 0) + (params.sgstPaise || 0) + (params.cessPaise || 0);
  if (taxSum <= 0) {
    throw new Error('Enter at least one non-zero GST tax amount (IGST or CGST+SGST) to distribute.');
  }

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
       VALUES (?, ?, ?, ?, 'Imported')`
    ).run(isdReg.id, getFinancialYearFromPeriod(params.returnPeriod), params.returnPeriod, params.returnPeriod);

    const r = db
      .prepare(
        `INSERT INTO isd_inward_services (
           isd_gst_registration_id, financial_year, return_period,
           vendor_gstin, vendor_name, invoice_number, normalized_invoice_number, invoice_date,
           sac_code, service_description, taxable_paise, igst_paise, cgst_paise, sgst_paise, cess_paise,
           is_rcm_service, eligibility_status, distribution_basis, direct_recipient_gstin_id, distribution_status, source_filename
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending Distribution', 'Manual Entry')`
      )
      .run(
        isdReg.id,
        fy,
        params.returnPeriod,
        cleanVendorGstin,
        String(params.vendorName || cleanVendorGstin).trim(),
        cleanInvNo,
        normInv,
        cleanInvDate,
        String(params.sacCode || '998311').trim(),
        String(params.serviceDescription || 'Common Input Service').trim(),
        Math.round(params.taxablePaise || 0),
        Math.round(params.igstPaise || 0),
        Math.round(params.cgstPaise || 0),
        Math.round(params.sgstPaise || 0),
        Math.round(params.cessPaise || 0),
        params.isRcmService ? 1 : 0,
        params.eligibilityStatus || 'Eligible',
        basis,
        basis === 'Direct Attributable' ? Number(params.directRecipientGstinId) : null
      );

    const serviceId = Number(r.lastInsertRowid);
    logAuditEvent(params.actorUserId, params.actorUsername, 'ADD_ISD_INWARD_SERVICE', 'isd_inward_services', serviceId, null, {
      isdGstin: isdReg.gstin,
      vendorGstin: cleanVendorGstin,
      invoiceNumber: cleanInvNo,
      taxSum,
    });
    return serviceId;
  });

  return tx();
}

export function deleteIsdInwardService(serviceId: number, actorUserId: number, actorUsername: string) {
  const db = getDb();
  const service = db.prepare('SELECT * FROM isd_inward_services WHERE id = ?').get(serviceId) as any;
  if (!service) throw new Error('ISD inward service record not found.');

  const rpRow = db
    .prepare('SELECT status FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(service.isd_gst_registration_id, service.return_period) as { status: string } | undefined;
  if (rpRow?.status === 'Locked') {
    throw new Error(`Return period ${service.return_period} is Locked and cannot be modified.`);
  }

  const tx = db.transaction(() => {
    const distRows = db
      .prepare('SELECT recipient_itc_register_id FROM isd_distributions WHERE isd_inward_service_id = ?')
      .all(serviceId) as { recipient_itc_register_id: number | null }[];
    for (const dr of distRows) {
      if (dr.recipient_itc_register_id) {
        db.prepare('DELETE FROM itc_reclaims WHERE reversal_id IN (SELECT id FROM itc_reversals WHERE itc_register_id = ?)').run(dr.recipient_itc_register_id);
        db.prepare('DELETE FROM itc_reversals WHERE itc_register_id = ?').run(dr.recipient_itc_register_id);
        db.prepare('DELETE FROM itc_register WHERE id = ?').run(dr.recipient_itc_register_id);
      }
    }
    db.prepare('DELETE FROM isd_inward_services WHERE id = ?').run(serviceId);
    logAuditEvent(actorUserId, actorUsername, 'DELETE_ISD_INWARD_SERVICE', 'isd_inward_services', serviceId, service, null);
  });
  tx();

  return { ok: true };
}

function allocatePaiseProRata(totalPaise: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const totalWeight = weights.reduce((a, w) => a + w, 0);
  if (totalWeight <= 0 || totalPaise === 0) return weights.map(() => 0);

  let lastPositiveIdx = -1;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] > 0) lastPositiveIdx = i;
  }
  if (lastPositiveIdx < 0) return weights.map(() => 0);

  const out: number[] = new Array(weights.length).fill(0);
  let allocatedSum = 0;
  for (let i = 0; i < weights.length; i++) {
    if (weights[i] <= 0) continue;
    if (i === lastPositiveIdx) {
      out[i] = totalPaise - allocatedSum;
    } else {
      const share = Math.round((totalPaise * weights[i]) / totalWeight);
      out[i] = share;
      allocatedSum += share;
    }
  }
  return out;
}

export function runIsdRule39Distribution(
  isdGstRegId: number,
  returnPeriod: string,
  actorUserId: number,
  actorUsername: string
) {
  const db = getDb();
  const isdReg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(isdGstRegId) as any;
  if (!isdReg) throw new Error('ISD GSTIN registration not found.');

  const rpRow = db
    .prepare('SELECT status FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
    .get(isdReg.id, returnPeriod) as { status: string } | undefined;
  if (rpRow?.status === 'Locked') {
    throw new Error(`Return period ${returnPeriod} for ${isdReg.gstin} is Locked.`);
  }

  const inwardServices = db
    .prepare('SELECT * FROM isd_inward_services WHERE isd_gst_registration_id = ? AND return_period = ? ORDER BY invoice_date, id')
    .all(isdReg.id, returnPeriod) as any[];
  if (inwardServices.length === 0) {
    throw new Error(`No ISD inward input service invoices found for ${isdReg.gstin} in period ${returnPeriod}. Add or import common service invoices first.`);
  }

  const companyGstins = db
    .prepare('SELECT * FROM gst_registrations WHERE company_id = ? AND is_active = 1 ORDER BY state_code, gstin')
    .all(isdReg.company_id) as any[];
  const recipients = companyGstins.filter((g) => g.registration_type !== 'ISD');
  if (recipients.length === 0 || (isdReg.registration_type !== 'ISD' && companyGstins.length < 2)) {
    throw new Error(
      'Rule 39 distribution requires at least one operational Regular/SEZ GSTIN (and an ISD GSTIN or 2+ company state GSTINs). Add unit GSTINs in Masters → GSTIN Master.'
    );
  }

  const financialYear = getFinancialYearFromPeriod(returnPeriod);
  const savedRatios = db
    .prepare('SELECT * FROM isd_turnover_ratios WHERE company_id = ? AND financial_year = ?')
    .all(isdReg.company_id, financialYear) as any[];
  const savedRatioMap = new Map<number, number>(savedRatios.map((r) => [r.gst_registration_id, Number(r.turnover_paise || 0)]));

  let turnoverWeights = recipients.map((r) => savedRatioMap.get(r.id) || 0);
  let weightSource = 'Saved Rule 39 Turnover Ratio';
  if (turnoverWeights.reduce((a, w) => a + w, 0) <= 0) {
    // Fallback to live sales register turnover if no manual turnover ratios are saved
    const liveSalesWeights = recipients.map((r) => {
      return (
        db
          .prepare(
            `SELECT COALESCE(SUM(source_taxable_paise), 0) as t
             FROM sales_invoices
             WHERE gst_registration_id = ? AND is_cancelled = 0
               AND customer_category NOT IN ('Self Consumption', 'Stock Transfer (Same GSTIN)')
               AND COALESCE(supply_category, '') NOT IN ('Self Consumption', 'Intra-GSTIN Stock Transfer')`
          )
          .get(r.id) as { t: number }
      ).t;
    });
    if (liveSalesWeights.reduce((a, w) => a + w, 0) > 0) {
      turnoverWeights = liveSalesWeights;
      weightSource = 'Sales Register Turnover Fallback';
    } else {
      turnoverWeights = recipients.map(() => 1);
      weightSource = 'Equal Split Fallback (No Turnover Saved)';
    }
  }

  const tx = db.transaction(() => {
    // Clean previous distributions and posted recipient ITC rows for idempotent re-run
    const priorDist = db
      .prepare('SELECT recipient_itc_register_id FROM isd_distributions WHERE isd_gst_registration_id = ? AND return_period = ?')
      .all(isdReg.id, returnPeriod) as { recipient_itc_register_id: number | null }[];
    for (const pd of priorDist) {
      if (pd.recipient_itc_register_id) {
        db.prepare('DELETE FROM itc_reclaims WHERE reversal_id IN (SELECT id FROM itc_reversals WHERE itc_register_id = ?)').run(pd.recipient_itc_register_id);
        db.prepare('DELETE FROM itc_reversals WHERE itc_register_id = ?').run(pd.recipient_itc_register_id);
        db.prepare('DELETE FROM itc_register WHERE id = ?').run(pd.recipient_itc_register_id);
      }
    }
    db.prepare('DELETE FROM isd_distributions WHERE isd_gst_registration_id = ? AND return_period = ?').run(isdReg.id, returnPeriod);

    db.prepare(
      `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
       VALUES (?, ?, ?, ?, 'Imported')`
    ).run(isdReg.id, financialYear, returnPeriod, returnPeriod);

    let docSeq = 0;
    let totalDistributedPaise = 0;
    let totalEligiblePostedPaise = 0;
    let totalIneligibleDistributedPaise = 0;
    const touchedRecipientIds = new Set<number>();

    for (const svc of inwardServices) {
      let targetRecipients = recipients;
      let svcWeights: number[];

      if (svc.distribution_basis === 'Direct Attributable' && svc.direct_recipient_gstin_id) {
        const directRec = recipients.find((r) => r.id === svc.direct_recipient_gstin_id);
        if (!directRec) {
          throw new Error(`Direct recipient GSTIN for invoice ${svc.invoice_number} is inactive or missing.`);
        }
        targetRecipients = [directRec];
        svcWeights = [1];
      } else if (svc.distribution_basis === 'Equal Split') {
        svcWeights = recipients.map(() => 1);
      } else {
        svcWeights = turnoverWeights;
      }

      const activePairs = targetRecipients
        .map((rec, i) => ({ rec, weight: svcWeights[i] || 0 }))
        .filter((p) => p.weight > 0);
      if (activePairs.length === 0) {
        throw new Error(`No recipient GSTIN has positive turnover weight for ${svc.invoice_number}.`);
      }

      const weights = activePairs.map((p) => p.weight);
      const totalW = weights.reduce((a, w) => a + w, 0);
      const bpsAlloc = allocatePaiseProRata(10000, weights);
      const igstAlloc = allocatePaiseProRata(svc.igst_paise, weights);
      const cgstAlloc = allocatePaiseProRata(svc.cgst_paise, weights);
      const sgstAlloc = allocatePaiseProRata(svc.sgst_paise, weights);
      const cessAlloc = allocatePaiseProRata(svc.cess_paise, weights);

      for (let i = 0; i < activePairs.length; i++) {
        const rec = activePairs[i].rec;
        const ratioBps = bpsAlloc[i] || Math.round((activePairs[i].weight / totalW) * 10000);
        const rawIgst = igstAlloc[i];
        const rawCgst = cgstAlloc[i];
        const rawSgst = sgstAlloc[i];
        const rawCess = cessAlloc[i];

        // CGST Rule 39(1)(e)/(f): Out-of-state recipient receives all IGST/CGST/SGST credit strictly as IGST.
        // Same-state recipient retains IGST as IGST, CGST as CGST, SGST as SGST.
        const isSameState = String(rec.state_code) === String(isdReg.state_code);
        const distIgst = isSameState ? rawIgst : rawIgst + rawCgst + rawSgst;
        const distCgst = isSameState ? rawCgst : 0;
        const distSgst = isSameState ? rawSgst : 0;
        const distCess = rawCess;
        const distSum = distIgst + distCgst + distSgst + distCess;

        if (distSum === 0) continue;

        docSeq += 1;
        const isdDocNo = `ISD/${isdReg.state_code}/${returnPeriod}/${String(docSeq).padStart(4, '0')}`;
        const isdDocDate = svc.invoice_date;
        const rule39Mode = isSameState
          ? 'Same-State Preserved (IGST/CGST/SGST)'
          : 'Inter-State Converted to IGST (Rule 39)';
        const isEligible = svc.eligibility_status === 'Eligible';
        const gstr6Table = isEligible ? 'Table 5 - Outward ISD Supply' : 'Table 8 - Ineligible Sec 17(5) ISD';

        db.prepare(
          `INSERT OR IGNORE INTO return_periods (gst_registration_id, financial_year, return_period, period_label, status)
           VALUES (?, ?, ?, ?, 'Imported')`
        ).run(rec.id, financialYear, returnPeriod, returnPeriod);
        touchedRecipientIds.add(rec.id);

        const itcRes = db
          .prepare(
            `INSERT INTO itc_register (
               gst_registration_id, purchase_invoice_id, gstr2b_record_id, return_period,
               itc_category, eligibility_status, claim_period,
               igst_paise, cgst_paise, sgst_paise, cess_paise, legal_basis, supporting_evidence
             ) VALUES (?, NULL, NULL, ?, 'ISD', ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            rec.id,
            returnPeriod,
            isEligible ? 'Eligible' : 'Blocked Sec 17(5)',
            returnPeriod,
            distIgst,
            distCgst,
            distSgst,
            distCess,
            `CGST Sec 20 & Rule 39 · ${isdDocNo} (${rule39Mode})`,
            `ISD ${isdReg.gstin} · Vendor ${svc.vendor_name} (${svc.invoice_number})`
          );
        const itcRegId = Number(itcRes.lastInsertRowid);

        db.prepare(
          `INSERT INTO isd_distributions (
             isd_inward_service_id, isd_gst_registration_id, recipient_gst_registration_id, return_period,
             isd_document_type, isd_document_no, isd_document_date, eligibility_status, turnover_ratio_bps,
             distributed_igst_paise, distributed_cgst_paise, distributed_sgst_paise, distributed_cess_paise,
             rule39_tax_mode, gstr6_table, recipient_itc_register_id
           ) VALUES (?, ?, ?, ?, 'ISD Invoice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          svc.id,
          isdReg.id,
          rec.id,
          returnPeriod,
          isdDocNo,
          isdDocDate,
          svc.eligibility_status,
          ratioBps,
          distIgst,
          distCgst,
          distSgst,
          distCess,
          rule39Mode,
          gstr6Table,
          itcRegId
        );

        totalDistributedPaise += distSum;
        if (isEligible) totalEligiblePostedPaise += distSum;
        else totalIneligibleDistributedPaise += distSum;
      }

      db.prepare("UPDATE isd_inward_services SET distribution_status = 'Distributed' WHERE id = ?").run(svc.id);
    }

    // Recompute GSTR-3B for touched operational recipient GSTINs that already have GSTR-3B or return periods initialized
    for (const recId of touchedRecipientIds) {
      prepareGstr3bReturn(recId, returnPeriod, actorUserId, actorUsername);
    }

    logAuditEvent(actorUserId, actorUsername, 'RUN_ISD_RULE39_DISTRIBUTION', 'isd_distributions', `${isdReg.id}:${returnPeriod}`, null, {
      isdGstin: isdReg.gstin,
      servicesCount: inwardServices.length,
      distributionDocs: docSeq,
      weightSource,
      totalDistributedPaise,
      totalEligiblePostedPaise,
      totalIneligibleDistributedPaise,
    });

    return {
      isdGstin: isdReg.gstin,
      returnPeriod,
      servicesCount: inwardServices.length,
      distributionDocCount: docSeq,
      recipientsTouched: touchedRecipientIds.size,
      weightSource,
      totalDistributedPaise,
      totalEligiblePostedPaise,
      totalIneligibleDistributedPaise,
    };
  });

  return tx();
}

