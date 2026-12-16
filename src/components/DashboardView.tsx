import React, { useEffect, useState } from 'react';
import { ArrowUpRight, RefreshCw, ShieldAlert, CheckCircle2, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../api';
import { NavKey, formatINR, formatShortINR } from '../types';

interface DashboardViewProps {
  selectedGstinId: number | null;
  selectedPeriod: string;
  onNavigate: (key: NavKey) => void;
  onRefreshContext: () => void;
  onSelectPeriod?: (period: string) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  selectedGstinId,
  selectedPeriod,
  onNavigate,
  onRefreshContext,
  onSelectPeriod,
}) => {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [runningAudit, setRunningAudit] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ period: selectedPeriod });
      if (selectedGstinId) qs.set('gstinId', String(selectedGstinId));
      const res = await apiFetch(`/api/dashboard?${qs.toString()}`);
      setData(res);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDashboard();
  }, [selectedGstinId, selectedPeriod]);

  const handleRunFullAudit = async () => {
    if (!selectedGstinId) return;
    setRunningAudit(true);
    try {
      await apiFetch('/api/audit/run', {
        method: 'POST',
        body: JSON.stringify({ gstinId: selectedGstinId, period: selectedPeriod }),
      });
      await loadDashboard();
      onRefreshContext();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setRunningAudit(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-24 rounded-lg bg-slate-200 dark:bg-slate-800" />
          ))}
        </div>
        <div className="h-64 rounded-lg bg-slate-200 dark:bg-slate-800" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm text-red-700 dark:text-red-300">
        {error}
      </div>
    );
  }

  const k = data?.kpis || {};
  const g2bOv = data?.gstr2bOverview || {};
  const trends: any[] = data?.monthlyTrends || [];
  const maxTrend = Math.max(1, ...trends.map((t) => Number(t.taxable || 0)));

  const primaryKpis: { label: string; value: string; sub: string; target: NavKey; tone?: 'danger' | 'warn' | 'ok' }[] = [
    {
      label: 'Total Taxable Sales',
      value: formatINR(k.taxableSales),
      sub: `${k.totalSalesInvoices || 0} sales invoices`,
      target: 'sales_verification',
    },
    {
      label: 'Total Output GST Liability',
      value: formatINR(k.totalOutputGst),
      sub: `IGST ${formatShortINR(k.igstLiability)} · CGST ${formatShortINR(k.cgstLiability)} · SGST ${formatShortINR(k.sgstLiability)}`,
      target: 'gstr1_preparation',
    },
    {
      label: 'Official GSTR-2B ITC Uploaded',
      value: formatINR(k.gstr2bTax),
      sub: `${k.gstr2bCount || 0} 2B docs · Portal Eligible ${formatShortINR(k.gstr2bItcEligiblePortal)} · Net Books ITC ${formatShortINR(k.eligibleItc)}`,
      target: 'gstr2b_reconciliation',
    },
    {
      label: 'Estimated Cash Tax Payable',
      value: formatINR(k.estimatedCashPayable),
      sub: `Incl. RCM Liability ${formatShortINR(k.rcmLiability)}`,
      target: 'gstr3b_preparation',
    },
  ];

  const secondaryMetrics: { label: string; value: string; target: NavKey; alert?: boolean }[] = [
    { label: 'Purchase Value / Tax', value: `${formatShortINR(k.purchaseValue)} / ${formatShortINR(k.purchaseTax)}`, target: 'purchase_verification' },
    { label: 'Purchase Docs (Exc)', value: `${k.totalPurchaseInvoices || 0} (${k.purchaseExceptionCount || 0})`, target: 'purchase_verification', alert: (k.purchaseExceptionCount || 0) > 0 },
    { label: 'GSTR-2B Matched', value: String(k.matchedInvoices || 0), target: 'gstr2b_reconciliation' },
    { label: '2B Discrepancies / Probable', value: `${k.gstr2bDiscrepancies || 0} / ${k.gstr2bProbable || 0}`, target: 'gstr2b_reconciliation', alert: (k.gstr2bDiscrepancies || 0) > 0 },
    { label: 'Missing in 2B (Books→2B)', value: String(k.purchaseMissingIn2B || 0), target: 'gstr2b_reconciliation', alert: (k.purchaseMissingIn2B || 0) > 0 },
    { label: 'Missing in Books (2B→Books)', value: String(k.gstr2bMissingInBooks || 0), target: 'gstr2b_reconciliation', alert: (k.gstr2bMissingInBooks || 0) > 0 },
    { label: 'Critical Exceptions', value: String(k.criticalExceptions || 0), target: 'audit_exceptions', alert: (k.criticalExceptions || 0) > 0 },
    { label: 'Pending Approvals', value: String(k.pendingApprovals || 0), target: 'historical_returns' },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            Compliance Overview
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Click any compliance figure to drill down directly to source invoices, 2B diagnostics, and audit logs.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {selectedGstinId && (
            <button
              onClick={handleRunFullAudit}
              disabled={runningAudit}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${runningAudit ? 'animate-spin' : ''}`} />
              <span>{runningAudit ? 'Running 22-Point Audit...' : 'Run Complete Verification'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Primary 4 KPI Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {primaryKpis.map((item) => (
          <button
            key={item.label}
            onClick={() => onNavigate(item.target)}
            className="text-left p-5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-[#0F2942] dark:hover:border-sky-500 transition-colors group"
          >
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">{item.label}</span>
              <ArrowUpRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-[#0F2942] dark:group-hover:text-sky-400" />
            </div>
            <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white mb-1.5">
              {item.value}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate">
              {item.sub}
            </div>
          </button>
        ))}
      </div>

      {/* Secondary Operational Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3">
        {secondaryMetrics.map((m) => (
          <button
            key={m.label}
            onClick={() => onNavigate(m.target)}
            className="text-left p-3.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-slate-400 dark:hover:border-slate-600 transition-colors"
          >
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mb-1 truncate">{m.label}</div>
            <div
              className={`text-sm font-semibold font-mono tabular-nums ${
                m.alert ? 'text-red-600 dark:text-red-400' : 'text-slate-900 dark:text-slate-100'
              }`}
            >
              {m.value}
            </div>
          </button>
        ))}
      </div>

      {/* GSTR-2B & Purchase Bidirectional Reconciliation Summary Panel */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/40">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              GSTR-2B &amp; Purchase Register Bidirectional Verification (Period {selectedPeriod})
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Cross-checks Purchase Books → GSTR-2B and GSTR-2B → Purchase Books, plus Sec 16(2)(aa), Sec 17(5) &amp; RCM controls.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => onNavigate('purchase_verification')}
              className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium"
            >
              Verify Purchase Register →
            </button>
            <button
              onClick={() => onNavigate('gstr2b_reconciliation')}
              className="px-3 py-1.5 rounded bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium"
            >
              Inspect 2B Problem Diagnosis →
            </button>
          </div>
        </div>

        <div className="p-4 grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          <div className="p-3 rounded border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] text-slate-500">Portal GSTR-2B</div>
            <div className="font-mono font-bold text-sm mt-0.5">{g2bOv.portalCount || 0} invoices</div>
            <div className="font-mono text-[11px] text-slate-500 mt-0.5">
              Taxable {formatShortINR(g2bOv.portalTaxable)} · Tax {formatShortINR(g2bOv.portalTax)}
            </div>
          </div>
          <div className="p-3 rounded border border-slate-200 dark:border-slate-800">
            <div className="text-[11px] text-slate-500">Purchase Register (Books)</div>
            <div className="font-mono font-bold text-sm mt-0.5">{g2bOv.purchaseCount || 0} invoices</div>
            <div className="font-mono text-[11px] text-slate-500 mt-0.5">
              Taxable {formatShortINR(g2bOv.purchaseTaxable)} · Tax {formatShortINR(g2bOv.purchaseTax)}
            </div>
          </div>
          <div className="p-3 rounded border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/20">
            <div className="text-[11px] text-emerald-700 dark:text-emerald-300">Matched (2B ↔ Books)</div>
            <div className="font-mono font-bold text-sm text-emerald-700 dark:text-emerald-300 mt-0.5">
              {g2bOv.matchedCount || 0}
            </div>
            <div className="text-[11px] text-emerald-700/80 dark:text-emerald-400">Net Eligible ITC {formatShortINR(k.eligibleItc)}</div>
          </div>
          <div className="p-3 rounded border border-amber-200 dark:border-amber-900 bg-amber-50/40 dark:bg-amber-950/20">
            <div className="text-[11px] text-amber-800 dark:text-amber-300">Value / Tax / Date Mismatches</div>
            <div className="font-mono font-bold text-sm text-amber-800 dark:text-amber-300 mt-0.5">
              {(g2bOv.discrepancyCount || 0) + (g2bOv.probableCount || 0)}
            </div>
            <div className="text-[11px] text-amber-700 dark:text-amber-400">
              {g2bOv.discrepancyCount || 0} discrepancy · {g2bOv.probableCount || 0} probable
            </div>
          </div>
          <div className="p-3 rounded border border-red-200 dark:border-red-900 bg-red-50/40 dark:bg-red-950/20">
            <div className="text-[11px] text-red-700 dark:text-red-300">Books → 2B: Missing in 2B</div>
            <div className="font-mono font-bold text-sm text-red-700 dark:text-red-300 mt-0.5">
              {g2bOv.missingIn2BCount || 0}
            </div>
            <div className="font-mono text-[11px] text-red-600 dark:text-red-400">
              Held u/s 16(2)(aa): {formatShortINR(g2bOv.missingIn2BTax)}
            </div>
          </div>
          <div className="p-3 rounded border border-indigo-200 dark:border-indigo-900 bg-indigo-50/40 dark:bg-indigo-950/20">
            <div className="text-[11px] text-indigo-800 dark:text-indigo-300">2B → Books: Unrecorded in Books</div>
            <div className="font-mono font-bold text-sm text-indigo-800 dark:text-indigo-300 mt-0.5">
              {g2bOv.missingInBooksCount || 0}
            </div>
            <div className="text-[11px] text-indigo-700 dark:text-indigo-400">
              Blocked 17(5): {k.purchaseBlocked175Count || 0} · RCM: {k.purchaseRcmCount || 0}
            </div>
          </div>
        </div>

        {(((g2bOv.portalCount || 0) === 0 && (g2bOv.g2bOtherPeriods || []).length > 0) ||
          ((g2bOv.purchaseCount || 0) === 0 && (g2bOv.purchaseOtherPeriods || []).length > 0)) && (
          <div className="px-4 pb-4">
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs flex flex-wrap items-center justify-between gap-2">
              <div className="text-amber-900 dark:text-amber-200">
                <strong>Cross-Period Notice:</strong>{' '}
                {(g2bOv.portalCount || 0) === 0 && (g2bOv.g2bOtherPeriods || []).length > 0 && (
                  <span>
                    GSTR-2B uploaded in {(g2bOv.g2bOtherPeriods || []).map((x: any) => `${x.return_period} (${x.count})`).join(', ')}.{' '}
                  </span>
                )}
                {(g2bOv.purchaseCount || 0) === 0 && (g2bOv.purchaseOtherPeriods || []).length > 0 && (
                  <span>
                    Purchase Register uploaded in {(g2bOv.purchaseOtherPeriods || []).map((x: any) => `${x.return_period} (${x.count})`).join(', ')}.
                  </span>
                )}
              </div>
              {onSelectPeriod && ((g2bOv.g2bOtherPeriods || [])[0] || (g2bOv.purchaseOtherPeriods || [])[0]) && (
                <button
                  type="button"
                  onClick={() => onSelectPeriod((g2bOv.g2bOtherPeriods?.[0] || g2bOv.purchaseOtherPeriods?.[0]).return_period)}
                  className="px-3 py-1 rounded bg-[#0F2942] text-white text-[11px] font-medium"
                >
                  Switch to {(g2bOv.g2bOtherPeriods?.[0] || g2bOv.purchaseOtherPeriods?.[0]).return_period}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Clear Actionable Critical & High Exceptions Breakdown */}
      {(data?.criticalList || []).length > 0 && (
        <div className="bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900/70 rounded-lg overflow-hidden">
          <div className="px-5 py-3 bg-red-50 dark:bg-red-950/40 border-b border-red-200 dark:border-red-900/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-red-800 dark:text-red-300">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>Open Critical / High Issues Requiring Rectification ({data.criticalList.length})</span>
            </div>
            <button
              onClick={() => onNavigate('audit_exceptions')}
              className="px-3 py-1 rounded bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium"
            >
              Solve &amp; Mark Rectified →
            </button>
          </div>
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {(data.criticalList || []).map((ex: any) => (
              <div key={ex.id} className="p-4 flex flex-wrap items-start justify-between gap-4 text-xs">
                <div className="space-y-1 max-w-3xl">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`px-2 py-0.5 rounded text-[10px] font-semibold ${ex.severity === 'Critical' ? 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'}`}>
                      {ex.severity}
                    </span>
                    <span className="font-mono font-semibold text-slate-900 dark:text-white">{ex.audit_category}</span>
                    <span className="text-slate-400">·</span>
                    <span className="font-mono text-slate-700 dark:text-slate-300">{ex.invoice_number} ({ex.invoice_date})</span>
                    {ex.party_name && <span className="text-slate-500">· {ex.party_name}</span>}
                    {ex.source_filename && (
                      <span className="text-[11px] text-slate-400 font-mono">
                        [{ex.source_filename} row #{ex.source_row_number}]
                      </span>
                    )}
                  </div>
                  <p className="text-slate-700 dark:text-slate-200 leading-relaxed">{ex.reason}</p>
                  {ex.corrective_action && (
                    <p className="text-[11px] text-emerald-700 dark:text-emerald-400">
                      <strong>How to solve:</strong> {ex.corrective_action}
                    </p>
                  )}
                </div>
                <div className="text-right shrink-0 space-y-1 font-mono tabular-nums">
                  <div className="text-[11px] text-slate-500">
                    Booked: {formatINR(ex.original_value_paise)} · Expected: {formatINR(ex.expected_value_paise)}
                  </div>
                  <div className="font-semibold text-red-600 dark:text-red-400">
                    Variance: {formatINR(ex.difference_paise)}
                  </div>
                  <button
                    onClick={() => onNavigate('audit_exceptions')}
                    className="mt-1 inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-sans text-[11px] font-medium"
                  >
                    Rectify Issue
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Two-Column Split: GSTIN Filing Status & Monthly Tax Trend */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              GSTIN-Wise Compliance &amp; Filing Status
            </h3>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">Period {selectedPeriod}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  <th className="py-2.5 px-4">GSTIN</th>
                  <th className="py-2.5 px-4">State</th>
                  <th className="py-2.5 px-4 text-right">Sales</th>
                  <th className="py-2.5 px-4 text-right">Purch / 2B</th>
                  <th className="py-2.5 px-4 text-right">Critical Exc</th>
                  <th className="py-2.5 px-4">Workflow Stage</th>
                  <th className="py-2.5 px-4">GSTR-3B ARN</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
                {(data?.gstinStatus || []).length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No GSTIN registrations configured yet. Open GSTIN Master or load synthetic pilot data.
                    </td>
                  </tr>
                ) : (
                  (data?.gstinStatus || []).map((row: any) => (
                    <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 font-mono font-medium text-slate-900 dark:text-slate-100">{row.gstin}</td>
                      <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">{row.state_name}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{row.sales_count}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                        {row.purchase_count || 0} / {row.g2b_count || 0}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                        {row.critical_count > 0 ? (
                          <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-semibold">
                            <ShieldAlert className="w-3.5 h-3.5" />
                            {row.critical_count}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            0
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300">{row.period_status}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-500">{row.gstr3b_arn || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Monthly Trend Bar Chart */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg p-5 flex flex-col justify-between">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-1">
              Monthly Taxable &amp; Output Tax Trend
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-4">
              Segregated by selected registration filter
            </p>
          </div>
          {trends.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">No monthly transaction data available yet.</div>
          ) : (
            <div className="space-y-3">
              {trends.map((t) => {
                const pct = Math.max(6, Math.round((Number(t.taxable) / maxTrend) * 100));
                const taxPct = Math.max(4, Math.round((Number(t.output_tax) / maxTrend) * 100));
                return (
                  <div key={t.return_period} className="space-y-1">
                    <div className="flex justify-between text-xs font-mono tabular-nums">
                      <span className="text-slate-700 dark:text-slate-300">{t.return_period}</span>
                      <span className="text-slate-500 dark:text-slate-400">
                        {formatShortINR(t.taxable)} / Tax {formatShortINR(t.output_tax)}
                      </span>
                    </div>
                    <div className="h-2.5 w-full bg-slate-100 dark:bg-slate-800 rounded overflow-hidden">
                      <div className="h-full bg-[#0F2942] dark:bg-sky-500" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded overflow-hidden">
                      <div className="h-full bg-amber-600 dark:bg-amber-400" style={{ width: `${taxPct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          {k.criticalExceptions > 0 && (
            <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-400">
                <AlertTriangle className="w-3.5 h-3.5" />
                Official export gated until {k.criticalExceptions} critical item(s) resolved
              </span>
              <button
                onClick={() => onNavigate('audit_exceptions')}
                className="font-medium text-[#0F2942] dark:text-sky-400 hover:underline whitespace-nowrap"
              >
                Inspect
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
