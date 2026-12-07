import React, { useEffect, useState } from 'react';
import { Play, Check, X, Download } from 'lucide-react';
import { apiFetch, apiDownload } from '../api';
import { formatINR } from '../types';

interface VerificationViewsProps {
  viewKey:
    | 'sales_verification'
    | 'discount_verification'
    | 'purchase_verification'
    | 'einvoice_reconciliation'
    | 'gstr2b_reconciliation'
    | 'ims_review'
    | 'itc_verification'
    | 'rcm_verification'
    | 'stock_transfer_verification';
  selectedGstinId: number | null;
  selectedPeriod: string;
  onSelectPeriod?: (period: string) => void;
}

export const VerificationViews: React.FC<VerificationViewsProps> = ({
  viewKey,
  selectedGstinId,
  selectedPeriod,
  onSelectPeriod,
}) => {
  const [data, setData] = useState<any>(null);
  const [tolerance, setTolerance] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{ type: 'success' | 'warning'; text: string } | null>(null);
  const [search, setSearch] = useState('');
  const [salesPage, setSalesPage] = useState(0);
  const [irnSubTab, setIrnSubTab] = useState<'irn' | 'ewb' | 'missing'>('irn');
  const [classifyModal, setClassifyModal] = useState<{
    row: any;
    classification: string;
    clarification: string;
    applyToParty: boolean;
  } | null>(null);
  const [newSt, setNewSt] = useState({
    transfer_type: 'Intra-GSTIN Stock Transfer',
    challan_or_invoice_no: '',
    transfer_date: '2026-10-28',
    to_branch_name: '',
    to_gstin: '',
    hsn_code: '25232910',
    product_description: 'OPC 53 Cement',
    quantity: '10',
    uqc: 'MTS',
    taxable_value: '',
    gst_rate: '18',
  });

  const load = async () => {
    if (!selectedGstinId) return;
    setError(null);
    const qs = `gstinId=${selectedGstinId}&period=${selectedPeriod}`;
    const routeMap: Record<VerificationViewsProps['viewKey'], string> = {
      sales_verification: `/api/sales?${qs}`,
      discount_verification: `/api/discounts?${qs}`,
      purchase_verification: `/api/purchases?${qs}`,
      einvoice_reconciliation: `/api/einvoices?${qs}`,
      gstr2b_reconciliation: `/api/gstr2b?${qs}`,
      ims_review: `/api/ims?${qs}`,
      itc_verification: `/api/itc?${qs}`,
      rcm_verification: `/api/rcm?${qs}`,
      stock_transfer_verification: `/api/stock-transfers?${qs}`,
    };
    try {
      const res = await apiFetch(routeMap[viewKey]);
      setData(res);
    } catch (err: any) {
      setError(err.message);
    }
  };

  useEffect(() => {
    setActionFeedback(null);
    setSalesPage(0);
    load();
  }, [viewKey, selectedGstinId, selectedPeriod]);

  useEffect(() => {
    setSalesPage(0);
  }, [search]);

  if (!selectedGstinId) {
    return (
      <div className="p-8 text-center rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm text-slate-500">
        Select a specific GSTIN registration from the top selector bar to inspect and verify segregated statutory records.
      </div>
    );
  }

  const runAction = async (endpoint: string, body: any): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setActionFeedback(null);
    try {
      const res = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(body) });
      await load();
      if (endpoint === '/api/sales/verify') {
        if ((res?.total || 0) === 0) {
          setActionFeedback({
            type: 'warning',
            text: `No sales invoices exist in period ${selectedPeriod} under this GSTIN. Check the period selector or move an uploaded Sales Register below.`,
          });
        } else {
          setActionFeedback({
            type: 'success',
            text: `Sales Tax Recalculation complete: ${res.total} invoice(s) checked · ${res.verifiedCount} Verified · ${res.discrepancyCount} Exception(s) flagged.`,
          });
        }
      } else if (endpoint === '/api/gstr2b/reconcile') {
        setActionFeedback({ type: 'success', text: '6-Stage GSTR-2B reconciliation completed.' });
      } else if (endpoint === '/api/einvoices/reconcile') {
        setActionFeedback({ type: 'success', text: 'IRN & E-Way Bill cross-verification completed.' });
      } else if (endpoint.includes('/classify')) {
        const msg = res?.appliedToParty
          ? `Supply classification & clarification saved for party (${res.updatedInvoicesCount || 1} invoice(s) updated & verified).`
          : 'Supply classification updated and tax recalculated.';
        setActionFeedback({ type: 'success', text: msg });
      } else if (endpoint === '/api/stock-transfers') {
        setActionFeedback({ type: 'success', text: 'Stock transfer / self-consumption document recorded.' });
      }
      return true;
    } catch (err: any) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePartyRule = async (ruleId: number) => {
    setBusy(true);
    setError(null);
    setActionFeedback(null);
    try {
      await apiFetch(`/api/sales/party-rules/${ruleId}`, { method: 'DELETE' });
      await load();
      setActionFeedback({ type: 'success', text: 'Saved party classification rule removed.' });
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleMoveSalesPeriod = async (fromPeriod: string) => {
    if (!selectedGstinId) return;
    setBusy(true);
    setError(null);
    setActionFeedback(null);
    try {
      const moved = await apiFetch('/api/import/move-period', {
        method: 'POST',
        body: JSON.stringify({
          gstRegistrationId: selectedGstinId,
          registerType: 'sales_register',
          fromPeriod,
          toPeriod: selectedPeriod,
        }),
      });
      setActionFeedback({
        type: 'success',
        text: `Moved ${moved.movedRows} sales invoice(s) from ${fromPeriod} to ${selectedPeriod}. Click "Run Sales Tax Recalculation" to verify.`,
      });
      await load();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight capitalize">
            {viewKey === 'einvoice_reconciliation' ? 'IRN & E-Way Bill Cross-Verification' : viewKey.replace(/_/g, ' ')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Transaction-level audit preserving original source amounts alongside independently computed statutory values.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search invoice / party / GSTIN..."
            className="px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
          />
          {viewKey === 'sales_verification' && (
            <button
              onClick={() => runAction('/api/sales/verify', { gstinId: selectedGstinId, period: selectedPeriod })}
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F2942] text-white text-xs font-medium whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Run Sales Tax Recalculation</span>
            </button>
          )}
          {viewKey === 'gstr2b_reconciliation' && (
            <div className="flex items-center gap-2">
              <label className="text-xs text-slate-500">Tolerance ₹</label>
              <input
                type="number"
                value={tolerance}
                onChange={(e) => setTolerance(e.target.value)}
                className="w-16 px-2 py-1.5 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
              <button
                onClick={() =>
                  runAction('/api/gstr2b/reconcile', {
                    gstinId: selectedGstinId,
                    period: selectedPeriod,
                    toleranceRupees: Math.max(0, Number(tolerance) || 0),
                  })
                }
                disabled={busy}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F2942] text-white text-xs font-medium whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Run 6-Stage 2B Match</span>
              </button>
            </div>
          )}
          {viewKey === 'einvoice_reconciliation' && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs text-slate-500">Tolerance ₹</label>
              <input
                type="number"
                value={tolerance}
                onChange={(e) => setTolerance(e.target.value)}
                className="w-16 px-2 py-1.5 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
              <button
                onClick={() =>
                  runAction('/api/einvoices/reconcile', {
                    gstinId: selectedGstinId,
                    period: selectedPeriod,
                    toleranceRupees: Math.max(0, Number(tolerance) || 0),
                  })
                }
                disabled={busy}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F2942] text-white text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Run IRN &amp; E-Way Bill Verification</span>
              </button>
              <button
                onClick={async () => {
                  try {
                    await apiDownload(
                      '/api/exports/generate',
                      {
                        method: 'POST',
                        body: JSON.stringify({
                          reportKey: 'IRN_EWB_Verification',
                          gstinId: selectedGstinId,
                          period: selectedPeriod,
                        }),
                      },
                      `IRN_EWB_Verification_${selectedPeriod}.xlsx`
                    );
                  } catch (err: any) {
                    setError(err.message);
                  }
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export Verification Excel</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {actionFeedback && (
        <div
          className={`p-3 rounded-lg border text-xs flex items-center justify-between gap-3 ${
            actionFeedback.type === 'warning'
              ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
              : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <span>{actionFeedback.text}</span>
          <button
            type="button"
            onClick={() => setActionFeedback(null)}
            className="opacity-70 hover:opacity-100"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Sales Verification Table */}
      {viewKey === 'sales_verification' && (() => {
        const allSales: any[] = data?.rows || [];
        const otherPeriods: { return_period: string; count: number }[] = data?.otherPeriodsWithSales || [];
        const registeredBranches: any[] = data?.branches || [];
        const partyRules: any[] = data?.partyRules || [];
        const q = search.trim().toLowerCase();
        const filteredSales = q
          ? allSales.filter((r) =>
              `${r.invoice_number} ${r.invoice_date} ${r.customer_name} ${r.customer_gstin || ''} ${r.supply_category || ''} ${r.clarification_note || ''} ${r.matched_branch_name || ''} ${r.verification_status}`
                .toLowerCase()
                .includes(q)
            )
          : allSales;
        const pageSize = 100;
        const totalPages = Math.max(1, Math.ceil(filteredSales.length / pageSize));
        const safePage = Math.min(salesPage, totalPages - 1);
        const pagedSales = filteredSales.slice(safePage * pageSize, (safePage + 1) * pageSize);

        const verifiedCount = allSales.filter((r) => r.verification_status === 'Verified').length;
        const exceptionCount = allSales.filter((r) => r.verification_status === 'Exception').length;
        const pendingCount = allSales.length - verifiedCount - exceptionCount;
        const totalTaxable = allSales.reduce((acc, r) => acc + (r.source_taxable_paise || 0), 0);
        const totalSrcTax = allSales.reduce(
          (acc, r) => acc + (r.source_igst_paise || 0) + (r.source_cgst_paise || 0) + (r.source_sgst_paise || 0) + (r.source_cess_paise || 0),
          0
        );
        const totalCalcTax = allSales.reduce(
          (acc, r) => acc + (r.calc_igst_paise || 0) + (r.calc_cgst_paise || 0) + (r.calc_sgst_paise || 0) + (r.calc_cess_paise || 0),
          0
        );

        return (
          <div className="space-y-4">
            {allSales.length > 0 && (
              <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-xs">
                <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Invoices ({selectedPeriod})</div>
                  <div className="font-mono font-bold text-sm mt-0.5">{allSales.length}</div>
                </div>
                <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Verified / Pending / Exc</div>
                  <div className="font-mono font-semibold text-xs mt-1">
                    <span className="text-emerald-600">{verifiedCount}</span> /{' '}
                    <span className="text-slate-500">{pendingCount}</span> /{' '}
                    <span className="text-red-600">{exceptionCount}</span>
                  </div>
                </div>
                <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Source Taxable</div>
                  <div className="font-mono font-bold text-xs mt-1">{formatINR(totalTaxable)}</div>
                </div>
                <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Source Tax</div>
                  <div className="font-mono font-bold text-xs mt-1">{formatINR(totalSrcTax)}</div>
                </div>
                <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Computed Statutory Tax</div>
                  <div className="font-mono font-bold text-xs mt-1">{formatINR(totalCalcTax)}</div>
                </div>
                <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                  <div className="text-[11px] text-slate-500">Tax Variance</div>
                  <div className={`font-mono font-bold text-xs mt-1 ${Math.abs(totalSrcTax - totalCalcTax) > 100 ? 'text-red-600' : 'text-emerald-600'}`}>
                    {formatINR(totalSrcTax - totalCalcTax)}
                  </div>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="font-semibold text-slate-900 dark:text-white flex items-center justify-between">
                  <span>Branch / Depot Master Check (Same-GSTIN Stock Transfers)</span>
                  <span className="font-mono text-[11px] text-slate-500">{registeredBranches.length} active</span>
                </div>
                {registeredBranches.length === 0 ? (
                  <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1">
                    No Depots/Branches configured for this GSTIN in Branch Master. Add your same-GSTIN Depots in Masters → Branch Master so stock transfers are automatically verified during sales verification.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {registeredBranches.map((b: any) => (
                      <span
                        key={b.id}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-700 dark:text-slate-300"
                      >
                        <span className="font-mono font-semibold">{b.branch_code}</span>
                        <span>{b.branch_name}</span>
                        <span className="text-slate-500">({b.branch_type})</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="font-semibold text-slate-900 dark:text-white flex items-center justify-between">
                  <span>Saved Party SEZ / Supply Clarification Rules</span>
                  <span className="font-mono text-[11px] text-slate-500">{partyRules.length} rule(s)</span>
                </div>
                {partyRules.length === 0 ? (
                  <p className="text-[11px] text-slate-500 mt-1">
                    Select SEZ (or click Clarify) on any invoice and enter a clarification note to apply that rule across all existing &amp; future invoices of that party.
                  </p>
                ) : (
                  <div className="space-y-1.5 mt-2 max-h-28 overflow-y-auto">
                    {partyRules.map((rule: any) => (
                      <div
                        key={rule.id}
                        className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900 text-[11px]"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-slate-900 dark:text-white">{rule.party_name}</span>{' '}
                          <span className="font-mono text-slate-500">({rule.party_gstin || 'No GSTIN'})</span> ·{' '}
                          <span className="font-semibold text-indigo-700 dark:text-indigo-300">{rule.classification}</span>
                          {rule.clarification && (
                            <div className="text-slate-600 dark:text-slate-400 truncate" title={rule.clarification}>
                              Clarification: {rule.clarification}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleDeletePartyRule(rule.id)}
                          title="Remove saved party rule"
                          className="p-1 text-slate-500 hover:text-red-600 shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {allSales.length === 0 && (
              <div className="p-5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs space-y-3">
                <div className="font-semibold text-amber-900 dark:text-amber-200">
                  No Sales Register invoices found for period <span className="font-mono">{selectedPeriod}</span> under this GSTIN.
                </div>
                {otherPeriods.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-amber-800 dark:text-amber-300">
                      Uploaded Sales Register invoices exist under another return period for this GSTIN:
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {otherPeriods.map((op) => (
                        <div
                          key={op.return_period}
                          className="inline-flex flex-wrap items-center gap-2 px-3 py-2 rounded-md bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700"
                        >
                          <span className="font-mono font-semibold text-slate-900 dark:text-white">
                            Period {op.return_period}: {op.count} invoice(s)
                          </span>
                          {onSelectPeriod && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => onSelectPeriod(op.return_period)}
                              className="px-2.5 py-1 rounded bg-[#0F2942] text-white text-[11px] font-medium hover:bg-[#163A5F]"
                            >
                              Switch View to {op.return_period}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleMoveSalesPeriod(op.return_period)}
                            className="px-2.5 py-1 rounded border border-amber-400 text-amber-900 dark:text-amber-200 text-[11px] font-medium hover:bg-amber-100 dark:hover:bg-amber-900/40"
                          >
                            Move Sales to {selectedPeriod}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-amber-800 dark:text-amber-300">
                    Upload your Sales Register in <strong>Import Registers</strong> for period <span className="font-mono">{selectedPeriod}</span> first, then run Sales Verification.
                  </p>
                )}
              </div>
            )}

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                      <th className="py-2.5 px-3">Invoice No</th>
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Customer / GSTIN</th>
                      <th className="py-2.5 px-3">Supply Type &amp; Clarification</th>
                      <th className="py-2.5 px-3">POS</th>
                      <th className="py-2.5 px-3 text-right">Source Taxable</th>
                      <th className="py-2.5 px-3 text-right">Source Tax</th>
                      <th className="py-2.5 px-3 text-right">Calc Tax</th>
                      <th className="py-2.5 px-3 text-right">Diff</th>
                      <th className="py-2.5 px-3">IRN</th>
                      <th className="py-2.5 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {pagedSales.length === 0 ? (
                      <tr>
                        <td colSpan={11} className="py-8 text-center text-slate-500">
                          {allSales.length === 0
                            ? `No sales invoices in period ${selectedPeriod}.`
                            : 'No sales invoices match your current search filter.'}
                        </td>
                      </tr>
                    ) : (
                      pagedSales.map((r: any) => {
                        const srcTax = r.source_igst_paise + r.source_cgst_paise + r.source_sgst_paise + r.source_cess_paise;
                        const calcTax = r.calc_igst_paise + r.calc_cgst_paise + r.calc_sgst_paise + r.calc_cess_paise;
                        const diff = srcTax - calcTax;
                        const currentCls =
                          r.customer_category === 'SEZ'
                            ? String(r.supply_category || '').includes('SEWOP') ||
                              String(r.supply_category || '').toLowerCase().includes('without payment')
                              ? 'SEZWOP'
                              : 'SEZWP'
                            : r.customer_category === 'Self Consumption' || r.supply_category === 'Self Consumption'
                              ? 'Self Consumption'
                              : r.customer_category === 'Stock Transfer (Same GSTIN)' || r.supply_category === 'Intra-GSTIN Stock Transfer'
                                ? 'Stock Transfer (Same GSTIN)'
                                : r.supply_category === 'Inter-GSTIN Stock Transfer'
                                  ? 'Inter-GSTIN Stock Transfer'
                                  : r.customer_category === 'B2C'
                                    ? 'B2C'
                                    : 'B2B';
                        const isInternal = currentCls === 'Self Consumption' || currentCls === 'Stock Transfer (Same GSTIN)';
                        const isSez = currentCls === 'SEZWP' || currentCls === 'SEZWOP';
                        return (
                          <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 align-top">
                            <td className="py-2.5 px-3 font-mono font-medium">{r.invoice_number}</td>
                            <td className="py-2.5 px-3 font-mono whitespace-nowrap">{r.invoice_date}</td>
                            <td className="py-2.5 px-3">
                              <div className="font-medium">{r.customer_name}</div>
                              <div className="font-mono text-[11px] text-slate-500">{r.customer_gstin || 'B2C'}</div>
                              {r.matched_branch_name && (
                                <div className="mt-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                                  Depot Verified: {r.matched_branch_name} ({r.matched_branch_code})
                                </div>
                              )}
                              {currentCls === 'Stock Transfer (Same GSTIN)' && !r.branch_id && registeredBranches.length > 0 && (
                                <div className="mt-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                                  Depot missing in Branch Master
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 space-y-1">
                              <div className="flex items-center gap-1.5">
                                <select
                                  disabled={busy}
                                  value={currentCls}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    if (val === 'SEZWP' || val === 'SEZWOP') {
                                      setClassifyModal({
                                        row: r,
                                        classification: val,
                                        clarification: r.clarification_note || '',
                                        applyToParty: true,
                                      });
                                    } else {
                                      runAction(`/api/sales/${r.id}/classify`, { classification: val });
                                    }
                                  }}
                                  className={`px-2 py-1 text-[11px] rounded border font-medium ${
                                    isSez
                                      ? 'border-indigo-300 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-300'
                                      : isInternal
                                        ? 'border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 text-sky-800 dark:text-sky-300'
                                        : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200'
                                  }`}
                                >
                                  <option value="B2B">B2B (Taxable)</option>
                                  <option value="B2C">B2C (Taxable)</option>
                                  <option value="SEZWP">SEZ with Payment (IGST / SEWP)</option>
                                  <option value="SEZWOP">SEZ without Payment (LUT / SEWOP - 0%)</option>
                                  <option value="Stock Transfer (Same GSTIN)">Stock Transfer (Same GSTIN - 0% GST)</option>
                                  <option value="Self Consumption">Self Consumption (0% GST)</option>
                                  <option value="Inter-GSTIN Stock Transfer">Inter-GSTIN Stock Transfer (Sec 25(4))</option>
                                </select>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    setClassifyModal({
                                      row: r,
                                      classification: currentCls,
                                      clarification: r.clarification_note || '',
                                      applyToParty: true,
                                    })
                                  }
                                  className="px-2 py-1 text-[10px] rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 whitespace-nowrap"
                                >
                                  Clarify
                                </button>
                              </div>
                              {r.clarification_note && (
                                <div className="text-[10px] text-indigo-700 dark:text-indigo-300 max-w-[260px] truncate" title={r.clarification_note}>
                                  Note: {r.clarification_note}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 font-mono">{r.place_of_supply}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.source_taxable_paise)}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(srcTax)}</td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(calcTax)}</td>
                            <td className={`py-2.5 px-3 text-right font-mono tabular-nums ${Math.abs(diff) > 100 ? 'text-red-600 font-semibold' : 'text-slate-500'}`}>
                              {formatINR(diff)}
                            </td>
                            <td className="py-2.5 px-3 text-[11px]">{r.irn_status || '—'}</td>
                            <td className={`py-2.5 px-3 font-medium ${r.verification_status === 'Exception' ? 'text-red-600 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                              {r.verification_status}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
              {filteredSales.length > pageSize && (
                <div className="px-4 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
                  <span>
                    Showing {safePage * pageSize + 1}–{Math.min((safePage + 1) * pageSize, filteredSales.length)} of {filteredSales.length} invoices
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safePage === 0}
                      onClick={() => setSalesPage((p) => Math.max(0, p - 1))}
                      className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40"
                    >
                      Previous
                    </button>
                    <span className="font-mono">
                      Page {safePage + 1} / {totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={safePage + 1 >= totalPages}
                      onClick={() => setSalesPage((p) => Math.min(totalPages - 1, p + 1))}
                      className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Discount & Credit Notes Verification */}
      {viewKey === 'discount_verification' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                <th className="py-2.5 px-3">Note No</th>
                <th className="py-2.5 px-3">Category</th>
                <th className="py-2.5 px-3">Orig Invoice</th>
                <th className="py-2.5 px-3">Customer</th>
                <th className="py-2.5 px-3 text-right">Accounting Value</th>
                <th className="py-2.5 px-3 text-right">GST-Adjustable</th>
                <th className="py-2.5 px-3">Statutory Status</th>
                <th className="py-2.5 px-3">Reviewer Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {(data?.discounts || []).map((d: any) => (
                <tr key={d.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <td className="py-2.5 px-3 font-mono font-medium">{d.note_number}</td>
                  <td className="py-2.5 px-3">{d.discount_category}</td>
                  <td className="py-2.5 px-3 font-mono">{d.original_invoice_number || '—'}</td>
                  <td className="py-2.5 px-3">{d.customer_name}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(d.accounting_value_paise)}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(d.gst_adjustable_value_paise)}</td>
                  <td className="py-2.5 px-3">{d.statutory_status}</td>
                  <td className="py-2.5 px-3 flex gap-2">
                    <button
                      onClick={() => runAction(`/api/discounts/${d.id}/approve-treatment`, { treatment: 'Commercial Only' })}
                      className="px-2 py-1 text-[11px] rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      Commercial Only
                    </button>
                    <button
                      onClick={() => runAction(`/api/discounts/${d.id}/approve-treatment`, { treatment: 'GST Credit Note' })}
                      className="px-2 py-1 text-[11px] rounded bg-[#0F2942] text-white"
                    >
                      Approve GST CN
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* GSTR-2B Reconciliation */}
      {viewKey === 'gstr2b_reconciliation' && (
        <div className="space-y-5">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
            <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold">
              Official Downloaded GSTR-2B vs Purchase Register (Never fabricated from books)
            </div>
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                  <th className="py-2.5 px-3">Supplier &amp; GSTIN</th>
                  <th className="py-2.5 px-3">2B Invoice No</th>
                  <th className="py-2.5 px-3">Book Invoice No</th>
                  <th className="py-2.5 px-3 text-right">2B Taxable</th>
                  <th className="py-2.5 px-3 text-right">Taxable Diff</th>
                  <th className="py-2.5 px-3">Stage</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Manual Review</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {(data?.records || []).map((r: any) => (
                  <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-3">
                      <div className="font-medium">{r.supplier_name}</div>
                      <div className="font-mono text-[11px] text-slate-500">{r.supplier_gstin}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono">{r.invoice_number}</td>
                    <td className="py-2.5 px-3 font-mono text-slate-500">{r.book_invoice_number || '—'}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.taxable_paise)}</td>
                    <td className={`py-2.5 px-3 text-right font-mono tabular-nums ${r.taxable_diff_paise !== 0 ? 'text-amber-600 font-semibold' : ''}`}>
                      {formatINR(r.taxable_diff_paise)}
                    </td>
                    <td className="py-2.5 px-3 text-[11px]">{r.match_stage || '—'}</td>
                    <td className="py-2.5 px-3 font-medium">{r.match_status}</td>
                    <td className="py-2.5 px-3">
                      {r.match_status !== 'Fully Matched' && (
                        <div className="flex gap-1.5">
                          <button
                            onClick={() => runAction(`/api/gstr2b/${r.id}/manual-match`, { action: 'approve_match' })}
                            title="Manually Approve Match"
                            className="p-1 rounded bg-emerald-600 text-white"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => runAction(`/api/gstr2b/${r.id}/manual-match`, { action: 'reject' })}
                            title="Flag Supplier Correction"
                            className="p-1 rounded bg-amber-600 text-white"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {(data?.missingIn2B || []).length > 0 && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
              <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 text-xs font-semibold text-amber-700 dark:text-amber-400">
                Missing in Official GSTR-2B (Present in Books — Follow up with Supplier)
              </div>
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px]">
                    <th className="py-2 px-3">Supplier</th>
                    <th className="py-2 px-3">Invoice No</th>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3 text-right">Taxable</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {data.missingIn2B.map((m: any) => (
                    <tr key={m.id}>
                      <td className="py-2 px-3">{m.supplier_name} ({m.supplier_gstin})</td>
                      <td className="py-2 px-3 font-mono">{m.invoice_number}</td>
                      <td className="py-2 px-3 font-mono">{m.invoice_date}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(m.source_taxable_paise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* IMS Review */}
      {viewKey === 'ims_review' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                <th className="py-2.5 px-3">Supplier</th>
                <th className="py-2.5 px-3">Invoice</th>
                <th className="py-2.5 px-3 text-right">Tax Value</th>
                <th className="py-2.5 px-3">Recommended Action</th>
                <th className="py-2.5 px-3">Portal Action Recorded</th>
                <th className="py-2.5 px-3">Reason</th>
                <th className="py-2.5 px-3">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {(data?.rows || []).length === 0 ? (
                <tr><td colSpan={7} className="py-8 text-center text-slate-500">No IMS exceptions or pending actions for this period.</td></tr>
              ) : (
                (data?.rows || []).map((r: any) => (
                  <tr key={r.id}>
                    <td className="py-2.5 px-3">{r.supplier_name} ({r.supplier_gstin})</td>
                    <td className="py-2.5 px-3 font-mono">{r.invoice_number}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.total_tax_paise)}</td>
                    <td className="py-2.5 px-3 font-medium">{r.recommended_action}</td>
                    <td className="py-2.5 px-3">{r.actual_portal_action}</td>
                    <td className="py-2.5 px-3 max-w-xs">{r.reason}</td>
                    <td className="py-2.5 px-3 flex gap-1.5">
                      {(['Accept', 'Pending', 'Reject'] as const).map((act) => (
                        <button
                          key={act}
                          onClick={() => runAction(`/api/ims/${r.id}/action`, { recommended_action: act, actual_portal_action: `${act} (Authorized Portal)` })}
                          className="px-2 py-1 text-[11px] rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          {act}
                        </button>
                      ))}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* ITC Verification */}
      {viewKey === 'itc_verification' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                <th className="py-2.5 px-3">Invoice</th>
                <th className="py-2.5 px-3">Supplier</th>
                <th className="py-2.5 px-3">Category</th>
                <th className="py-2.5 px-3 text-right">IGST</th>
                <th className="py-2.5 px-3 text-right">CGST+SGST</th>
                <th className="py-2.5 px-3 text-right">Cess</th>
                <th className="py-2.5 px-3">Eligibility Status</th>
                <th className="py-2.5 px-3">Update Classification</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {(data?.register || []).map((i: any) => (
                <tr key={i.id}>
                  <td className="py-2.5 px-3 font-mono">{i.invoice_number || '—'}</td>
                  <td className="py-2.5 px-3">{i.supplier_name || '—'}</td>
                  <td className="py-2.5 px-3">{i.itc_category}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(i.igst_paise)}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(i.cgst_paise + i.sgst_paise)}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(i.cess_paise)}</td>
                  <td className="py-2.5 px-3 font-medium">{i.eligibility_status}</td>
                  <td className="py-2.5 px-3">
                    <select
                      value={i.eligibility_status}
                      onChange={(e) => runAction(`/api/itc/${i.id}/eligibility`, { eligibility_status: e.target.value })}
                      className="px-2 py-1 text-[11px] rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                    >
                      <option value="Eligible">Eligible</option>
                      <option value="Ineligible">Ineligible</option>
                      <option value="Blocked Sec 17(5)">Blocked Sec 17(5)</option>
                      <option value="Pending Verification">Pending Verification</option>
                      <option value="Reversed">Reversed</option>
                      <option value="Reclaimed">Reclaimed</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Stock Transfers & Self-Consumption */}
      {viewKey === 'stock_transfer_verification' && (
        <div className="space-y-5">
          <div className="p-4 rounded-lg bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900 text-xs text-sky-900 dark:text-sky-200">
            <strong>GST Rule:</strong> Supplies to the <strong>same company GSTIN</strong> (Intra-GSTIN Stock Transfer / Self Consumption) attract <strong>₹0.00 GST</strong> and are excluded from GSTR-1 B2B Table 4A (shown on Delivery Challans &amp; audit sheet). Supplies to a <strong>different GSTIN</strong> of the company (Sec 25(4) Distinct Person) remain taxable B2B in GSTR-1.
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const ok = await runAction('/api/stock-transfers', {
                gstinId: selectedGstinId,
                period: selectedPeriod,
                ...newSt,
              });
              if (ok) {
                setNewSt({ ...newSt, challan_or_invoice_no: '', to_branch_name: '', taxable_value: '' });
              }
            }}
            className="p-4 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs"
          >
            <div className="md:col-span-4 font-semibold text-slate-900 dark:text-white">
              Record Stock Transfer or Self Consumption
            </div>
            <select
              value={newSt.transfer_type}
              onChange={(e) => setNewSt({ ...newSt, transfer_type: e.target.value })}
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            >
              <option value="Intra-GSTIN Stock Transfer">Same-GSTIN Stock Transfer (0% GST)</option>
              <option value="Self Consumption">Self Consumption (0% GST)</option>
              <option value="Inter-GSTIN Stock Transfer">Inter-GSTIN Stock Transfer (Sec 25(4) Taxable)</option>
            </select>
            <input
              required
              placeholder="Challan / Invoice No"
              value={newSt.challan_or_invoice_no}
              onChange={(e) => setNewSt({ ...newSt, challan_or_invoice_no: e.target.value })}
              className="px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <input
              required
              type="date"
              value={newSt.transfer_date}
              onChange={(e) => setNewSt({ ...newSt, transfer_date: e.target.value })}
              className="px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <input
              required
              placeholder="Recipient Branch / Plant Unit"
              value={newSt.to_branch_name}
              onChange={(e) => setNewSt({ ...newSt, to_branch_name: e.target.value })}
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            {newSt.transfer_type === 'Inter-GSTIN Stock Transfer' && (
              <input
                required
                maxLength={15}
                placeholder="Recipient Company GSTIN (15 chars)"
                value={newSt.to_gstin}
                onChange={(e) => setNewSt({ ...newSt, to_gstin: e.target.value.toUpperCase() })}
                className="px-3 py-2 font-mono uppercase rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            )}
            <input
              required
              placeholder="HSN Code"
              value={newSt.hsn_code}
              onChange={(e) => setNewSt({ ...newSt, hsn_code: e.target.value })}
              className="px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <input
              required
              placeholder="Material Description"
              value={newSt.product_description}
              onChange={(e) => setNewSt({ ...newSt, product_description: e.target.value })}
              className="px-3 py-2 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <input
              required
              type="number"
              step="0.01"
              placeholder="Value (INR)"
              value={newSt.taxable_value}
              onChange={(e) => setNewSt({ ...newSt, taxable_value: e.target.value })}
              className="px-3 py-2 font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
            <div className="md:col-span-4 flex justify-end">
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-1.5 rounded-lg bg-[#0F2942] text-white font-medium disabled:opacity-50"
              >
                Save Entry
              </button>
            </div>
          </form>

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                  <th className="py-2.5 px-3">Challan / Doc No</th>
                  <th className="py-2.5 px-3">Date</th>
                  <th className="py-2.5 px-3">Type / Treatment</th>
                  <th className="py-2.5 px-3">From → To Unit (GSTIN)</th>
                  <th className="py-2.5 px-3">HSN / Material</th>
                  <th className="py-2.5 px-3 text-right">Value</th>
                  <th className="py-2.5 px-3 text-right">GST</th>
                  <th className="py-2.5 px-3">Receipt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {(data?.rows || []).length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-500">
                      No stock transfers or self-consumption movements recorded for this GSTIN and period.
                    </td>
                  </tr>
                ) : (
                  (data?.rows || [])
                    .filter((r: any) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                    .map((r: any) => (
                      <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2.5 px-3 font-mono font-medium">{r.challan_or_invoice_no}</td>
                        <td className="py-2.5 px-3 font-mono">{r.transfer_date}</td>
                        <td className="py-2.5 px-3 font-medium">{r.reconciliation_status}</td>
                        <td className="py-2.5 px-3">
                          <div>{r.from_branch_name} → {r.to_branch_name}</div>
                          <div className="font-mono text-[11px] text-slate-500">{r.to_gstin}</div>
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-mono text-[11px]">{r.hsn_code}</div>
                          <div className="text-[11px] text-slate-500">{r.product_description}</div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.taxable_paise)}</td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                          {formatINR(r.igst_paise + r.cgst_paise + r.sgst_paise)}
                        </td>
                        <td className="py-2.5 px-3">
                          {r.receipt_confirmed ? (
                            <span className="text-emerald-700 dark:text-emerald-400 font-medium">Confirmed</span>
                          ) : (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => runAction(`/api/stock-transfers/${r.id}/confirm`, {})}
                              className="px-2 py-1 text-[11px] rounded bg-[#0F2942] text-white"
                            >
                              Confirm Receipt
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* IRN Portal & E-Way Bill Cross-Verification vs Sales Register & Discount Register */}
      {viewKey === 'einvoice_reconciliation' && (
        <div className="space-y-4">
          {data?.summary && (
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-3">
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">IRN Portal Records</div>
                <div className="text-lg font-bold font-mono text-slate-900 dark:text-white">{data.summary.irnTotal}</div>
                <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                  Sales: {data.summary.irnMatchedSales} · Disc/CN: {data.summary.irnMatchedDiscounts}
                </div>
              </div>
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">IRN Mismatches / Cancelled</div>
                <div className={`text-lg font-bold font-mono ${data.summary.irnMismatches > 0 ? 'text-red-600' : 'text-slate-900 dark:text-white'}`}>
                  {data.summary.irnMismatches}
                </div>
                <div className="text-[11px] text-slate-500">Unrecorded IRP: {data.summary.irnMissingInBooks}</div>
              </div>
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Books Missing IRN</div>
                <div className={`text-lg font-bold font-mono ${data.summary.booksMissingIrn > 0 ? 'text-amber-600' : 'text-emerald-600'}`}>
                  {data.summary.booksMissingIrn}
                </div>
                <div className="text-[11px] text-slate-500">
                  Sales: {(data.salesMissingIrn || []).length} · Disc: {(data.discountsMissingIrn || []).length}
                </div>
              </div>
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">E-Way Bills Uploaded</div>
                <div className="text-lg font-bold font-mono text-slate-900 dark:text-white">{data.summary.ewbTotal}</div>
                <div className="text-[11px] text-emerald-700 dark:text-emerald-400">Matched: {data.summary.ewbMatched}</div>
              </div>
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">EWB Mismatches / Cancelled</div>
                <div className={`text-lg font-bold font-mono ${data.summary.ewbMismatches > 0 ? 'text-red-600' : 'text-slate-900 dark:text-white'}`}>
                  {data.summary.ewbMismatches}
                </div>
                <div className="text-[11px] text-slate-500">Unbilled EWBs: {data.summary.ewbMissingInBooks}</div>
              </div>
              <div className="p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Dispatches &gt; ₹50k No EWB</div>
                <div className={`text-lg font-bold font-mono ${data.summary.dispatchesMissingEwb > 0 ? 'text-amber-600' : 'text-emerald-600'}`}>
                  {data.summary.dispatchesMissingEwb}
                </div>
                <div className="text-[11px] text-slate-500">Rule 138 Goods Check</div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
            {[
              { id: 'irn', label: `IRN Portal vs Sales & Discounts (${(data?.einvoices || []).length})` },
              { id: 'ewb', label: `E-Way Bills vs Sales, Discounts & Transfers (${(data?.ewayBills || []).length})` },
              {
                id: 'missing',
                label: `Books Missing IRN / E-Way Bill (${(data?.salesMissingIrn || []).length + (data?.discountsMissingIrn || []).length + (data?.dispatchesMissingEwb || []).length})`,
              },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setIrnSubTab(t.id as any)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition ${
                  irnSubTab === t.id
                    ? 'bg-[#0F2942] text-white'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {irnSubTab === 'irn' && (
            <div className="space-y-2">
              <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-600 dark:text-slate-400">
                When e-Invoice Portal (IRP) rows do not include an IGST/CGST/SGST breakup, verification compares <strong>Portal Total Value (Incl. GST)</strong> directly against <strong>Books Total Value (Incl. GST)</strong>.
              </div>
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                      <th className="py-2.5 px-3">IRN / Ack No</th>
                      <th className="py-2.5 px-3">Document No / Type</th>
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Buyer GSTIN / Name</th>
                      <th className="py-2.5 px-3 text-right">Portal Total (Incl. GST)</th>
                      <th className="py-2.5 px-3 text-right">Books Total (Incl. GST)</th>
                      <th className="py-2.5 px-3 text-right">Total Diff</th>
                      <th className="py-2.5 px-3 text-right">Taxable / GST Breakup</th>
                      <th className="py-2.5 px-3">EWB No</th>
                      <th className="py-2.5 px-3">Status &amp; Mismatch Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {(data?.einvoices || []).length === 0 ? (
                      <tr>
                        <td colSpan={10} className="py-8 text-center text-slate-500">
                          No IRN portal records found for this GSTIN and return period. Upload IRN Portal Submitted Details in Import Registers.
                        </td>
                      </tr>
                    ) : (
                      (data?.einvoices || [])
                        .filter((r: any) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                        .map((r: any) => {
                          const ok = String(r.reconciliation_status || '').startsWith('Matched with');
                          const portalTotal =
                            (r.total_value_paise || 0) > 0
                              ? r.total_value_paise
                              : (r.taxable_paise || 0) + (r.tax_paise || 0);
                          const hasBreakup = (r.tax_paise || 0) > 0;
                          const totalDiff = Number(r.total_diff_paise || 0);
                          return (
                            <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className="py-2 px-3">
                                <div className="font-mono text-[11px] truncate max-w-[180px]" title={r.irn}>{r.irn}</div>
                                <div className="text-[11px] text-slate-500 font-mono">Ack: {r.ack_no || '—'} · {r.irn_status}</div>
                              </td>
                              <td className="py-2 px-3">
                                <div className="font-mono font-medium">{r.document_number}</div>
                                <div className="text-[11px] text-slate-500">{r.document_type || 'INV'}</div>
                              </td>
                              <td className="py-2 px-3 font-mono whitespace-nowrap">{r.document_date}</td>
                              <td className="py-2 px-3">
                                <div className="font-mono text-[11px]">{r.buyer_gstin || '—'}</div>
                                <div className="text-[11px] text-slate-500 truncate max-w-[180px]">{r.buyer_name || ''}</div>
                              </td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold">
                                {formatINR(portalTotal)}
                              </td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums">
                                {r.book_total_paise !== null && r.book_total_paise !== undefined ? formatINR(r.book_total_paise) : '—'}
                              </td>
                              <td
                                className={`py-2 px-3 text-right font-mono tabular-nums font-semibold ${
                                  Math.abs(totalDiff) > 100 ? 'text-red-600 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'
                                }`}
                              >
                                {formatINR(totalDiff)}
                              </td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums text-[11px] text-slate-500">
                                {hasBreakup ? `${formatINR(r.taxable_paise)} / ${formatINR(r.tax_paise)}` : 'Total only (no breakup)'}
                              </td>
                              <td className="py-2 px-3 font-mono text-[11px]">{r.eway_bill_no || '—'}</td>
                              <td className="py-2 px-3">
                                <div className={`font-medium ${ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                                  {r.reconciliation_status}
                                </div>
                                {r.mismatch_reason && <div className="text-[11px] text-slate-500 max-w-[260px]">{r.mismatch_reason}</div>}
                              </td>
                            </tr>
                          );
                        })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {irnSubTab === 'ewb' && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                    <th className="py-2.5 px-3">E-Way Bill No / Date</th>
                    <th className="py-2.5 px-3">Document No / Type</th>
                    <th className="py-2.5 px-3">From → To GSTIN / Consignee</th>
                    <th className="py-2.5 px-3 text-right">EWB Taxable</th>
                    <th className="py-2.5 px-3 text-right">EWB Tax</th>
                    <th className="py-2.5 px-3 text-right">Diff</th>
                    <th className="py-2.5 px-3">Vehicle / Transporter</th>
                    <th className="py-2.5 px-3">Linked IRN</th>
                    <th className="py-2.5 px-3">Status &amp; Mismatch Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {(data?.ewayBills || []).length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-8 text-center text-slate-500">
                        No E-Way Bills uploaded for this GSTIN and return period. Upload Waybills in Import Registers.
                      </td>
                    </tr>
                  ) : (
                    (data?.ewayBills || [])
                      .filter((r: any) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                      .map((r: any) => {
                        const ok = String(r.reconciliation_status || '').startsWith('Matched with');
                        const ewbTax = (r.igst_paise || 0) + (r.cgst_paise || 0) + (r.sgst_paise || 0) + (r.cess_paise || 0);
                        return (
                          <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                            <td className="py-2 px-3">
                              <div className="font-mono font-medium">{r.ewb_no}</div>
                              <div className="text-[11px] text-slate-500 font-mono">{r.ewb_date} · {r.ewb_status}</div>
                            </td>
                            <td className="py-2 px-3">
                              <div className="font-mono font-medium">{r.document_number}</div>
                              <div className="text-[11px] text-slate-500">{r.document_type} · {r.document_date}</div>
                            </td>
                            <td className="py-2 px-3">
                              <div className="font-mono text-[11px]">{r.from_gstin} → {r.to_gstin || 'URD'}</div>
                              <div className="text-[11px] text-slate-500 truncate max-w-[180px]">{r.to_party_name || '—'}</div>
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(r.taxable_paise)}</td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(ewbTax)}</td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums text-[11px]">{formatINR(r.taxable_diff_paise)}</td>
                            <td className="py-2 px-3">
                              <div className="font-mono text-[11px]">{r.vehicle_no || '—'}</div>
                              <div className="text-[11px] text-slate-500 truncate max-w-[150px]">{r.transporter_name || ''}</div>
                            </td>
                            <td className="py-2 px-3 font-mono text-[11px] truncate max-w-[140px]" title={r.linked_irn || ''}>
                              {r.linked_irn || '—'}
                            </td>
                            <td className="py-2 px-3">
                              <div className={`font-medium ${ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                                {r.reconciliation_status}
                              </div>
                              {r.mismatch_reason && <div className="text-[11px] text-slate-500 max-w-[260px]">{r.mismatch_reason}</div>}
                            </td>
                          </tr>
                        );
                      })
                  )}
                </tbody>
              </table>
            </div>
          )}

          {irnSubTab === 'missing' && (
            <div className="space-y-4">
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
                <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 font-semibold text-xs text-slate-900 dark:text-white">
                  B2B Sales Invoices &amp; GST Discount Notes Missing Active IRN
                </div>
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                      <th className="py-2 px-3">Source Register</th>
                      <th className="py-2 px-3">Document No</th>
                      <th className="py-2 px-3">Date</th>
                      <th className="py-2 px-3">Customer / GSTIN</th>
                      <th className="py-2 px-3 text-right">Taxable Value</th>
                      <th className="py-2 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {(data?.salesMissingIrn || []).length === 0 && (data?.discountsMissingIrn || []).length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-slate-500">All eligible B2B Sales Invoices &amp; GST Credit Notes have matching Active IRNs.</td>
                      </tr>
                    ) : (
                      <>
                        {(data?.salesMissingIrn || [])
                          .filter((r: any) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                          .map((s: any) => (
                            <tr key={`s-${s.id}`}>
                              <td className="py-2 px-3 font-medium">Sales Register ({s.customer_category})</td>
                              <td className="py-2 px-3 font-mono font-medium">{s.invoice_number}</td>
                              <td className="py-2 px-3 font-mono">{s.invoice_date}</td>
                              <td className="py-2 px-3">{s.customer_name} ({s.customer_gstin || '—'})</td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(s.source_taxable_paise)}</td>
                              <td className="py-2 px-3 text-amber-700 dark:text-amber-400 font-medium">Missing Active IRN</td>
                            </tr>
                          ))}
                        {(data?.discountsMissingIrn || [])
                          .filter((r: any) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                          .map((d: any) => (
                            <tr key={`d-${d.id}`}>
                              <td className="py-2 px-3 font-medium">Discount Register (GST CN)</td>
                              <td className="py-2 px-3 font-mono font-medium">{d.note_number}</td>
                              <td className="py-2 px-3 font-mono">{d.note_date}</td>
                              <td className="py-2 px-3">{d.customer_name} ({d.customer_gstin})</td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(d.gst_adjustable_value_paise)}</td>
                              <td className="py-2 px-3 text-amber-700 dark:text-amber-400 font-medium">Missing Active CRN IRN</td>
                            </tr>
                          ))}
                      </>
                    )}
                  </tbody>
                </table>
              </div>

              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
                <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 font-semibold text-xs text-slate-900 dark:text-white">
                  Goods Dispatches &amp; Stock Transfers &gt; ₹50,000 Missing Active E-Way Bill (Rule 138)
                </div>
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                      <th className="py-2 px-3">Source Register</th>
                      <th className="py-2 px-3">Document / Challan No</th>
                      <th className="py-2 px-3">Date</th>
                      <th className="py-2 px-3">Recipient / GSTIN</th>
                      <th className="py-2 px-3">HSN</th>
                      <th className="py-2 px-3 text-right">Consignment Value</th>
                      <th className="py-2 px-3">Compliance Check</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {(data?.dispatchesMissingEwb || []).length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-6 text-center text-slate-500">
                          {(data?.ewayBills || []).length === 0
                            ? 'Upload Waybills to cross-check goods dispatches > ₹50,000 against E-Way Bills.'
                            : 'All goods dispatches & stock transfers > ₹50,000 have matching Active E-Way Bills.'}
                        </td>
                      </tr>
                    ) : (
                      (data?.dispatchesMissingEwb || [])
                        .filter((r: any) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                        .map((x: any) => (
                          <tr key={x.id}>
                            <td className="py-2 px-3 font-medium">{x.source}</td>
                            <td className="py-2 px-3 font-mono font-medium">{x.document_number}</td>
                            <td className="py-2 px-3 font-mono">{x.document_date}</td>
                            <td className="py-2 px-3">{x.party_name} ({x.party_gstin})</td>
                            <td className="py-2 px-3 font-mono">{x.hsn_code || '—'}</td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums">{formatINR(x.total_value_paise)}</td>
                            <td className="py-2 px-3 text-amber-700 dark:text-amber-400 font-medium">Missing Active E-Way Bill</td>
                          </tr>
                        ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Generic fallback for Purchase, RCM */}
      {['purchase_verification', 'rcm_verification'].includes(viewKey) && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          {(() => {
            const list: any[] = data?.rows || data?.einvoices || [];
            if (list.length === 0) {
              return <div className="py-10 text-center text-xs text-slate-500">No records found for this GSTIN and return period.</div>;
            }
            const cols = Object.keys(list[0]).filter((k) => !k.endsWith('_id') && k !== 'id');
            return (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                    {cols.map((c) => (
                      <th key={c} className="py-2.5 px-3 whitespace-nowrap capitalize">{c.replace(/_paise$/, '').replace(/_/g, ' ')}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {list
                    .filter((r) => JSON.stringify(r).toLowerCase().includes(search.toLowerCase()))
                    .map((r, idx) => (
                      <tr key={r.id || idx} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        {cols.map((c) => (
                          <td key={c} className="py-2 px-3 font-mono text-[11px] whitespace-nowrap tabular-nums">
                            {c.endsWith('_paise') ? formatINR(r[c]) : String(r[c] ?? '—')}
                          </td>
                        ))}
                      </tr>
                    ))}
                </tbody>
              </table>
            );
          })()}
        </div>
      )}
      {/* Supply Classification & Party Clarification Modal */}
      {classifyModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-lg rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-5 space-y-4 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Supply Classification &amp; Party Clarification
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Invoice <span className="font-mono font-semibold">{classifyModal.row.invoice_number}</span> ·{' '}
                  <span className="font-semibold text-slate-800 dark:text-slate-200">{classifyModal.row.customer_name}</span>{' '}
                  (<span className="font-mono">{classifyModal.row.customer_gstin || 'No GSTIN'}</span>)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setClassifyModal(null)}
                className="p-1 text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  GST Supply Classification
                </label>
                <select
                  value={classifyModal.classification}
                  onChange={(e) => setClassifyModal({ ...classifyModal, classification: e.target.value })}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="SEZWP">SEZ with Payment of Tax (IGST Applicable / SEWP)</option>
                  <option value="SEZWOP">SEZ without Payment of Tax (Under LUT / SEWOP - 0% GST)</option>
                  <option value="B2B">B2B (Regular Taxable Supply)</option>
                  <option value="B2C">B2C (Unregistered Supply)</option>
                  <option value="Stock Transfer (Same GSTIN)">Stock Transfer (Same GSTIN - 0% GST)</option>
                  <option value="Self Consumption">Self Consumption (0% GST)</option>
                  <option value="Inter-GSTIN Stock Transfer">Inter-GSTIN Stock Transfer (Sec 25(4))</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Clarification / SEZ Endorsement / LUT Reference
                  {classifyModal.applyToParty && ['SEZWP', 'SEZWOP'].includes(classifyModal.classification) && (
                    <span className="text-red-600 ml-1">*</span>
                  )}
                </label>
                <textarea
                  rows={3}
                  value={classifyModal.clarification}
                  onChange={(e) => setClassifyModal({ ...classifyModal, clarification: e.target.value })}
                  placeholder="e.g. Supply to SEZ Unit u/s 16 IGST Act under valid LUT AD360426001234K (Zero-rated without payment of tax)"
                  className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <label className="flex items-start gap-2 p-2.5 rounded-lg bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900 cursor-pointer">
                <input
                  type="checkbox"
                  checked={classifyModal.applyToParty}
                  onChange={(e) => setClassifyModal({ ...classifyModal, applyToParty: e.target.checked })}
                  className="mt-0.5"
                />
                <span className="text-[11px] text-slate-700 dark:text-slate-300">
                  <strong>Apply to entire party</strong> — update all unlocked invoices for{' '}
                  <span className="font-semibold">{classifyModal.row.customer_name}</span> and save this rule for future Sales Register uploads.
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                disabled={busy}
                onClick={() => setClassifyModal(null)}
                className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  busy ||
                  (classifyModal.applyToParty &&
                    ['SEZWP', 'SEZWOP'].includes(classifyModal.classification) &&
                    !classifyModal.clarification.trim())
                }
                onClick={async () => {
                  const ok = await runAction(`/api/sales/${classifyModal.row.id}/classify`, {
                    classification: classifyModal.classification,
                    clarification: classifyModal.clarification.trim(),
                    applyToParty: classifyModal.applyToParty,
                  });
                  if (ok) setClassifyModal(null);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#0F2942] text-white font-medium disabled:opacity-50"
              >
                <Check className="w-3.5 h-3.5" />
                <span>Save Classification &amp; Verify</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
