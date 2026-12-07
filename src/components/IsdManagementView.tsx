import React, { useEffect, useMemo, useState } from 'react';
import {
  Play,
  Download,
  Plus,
  Trash2,
  Check,
  X,
  RefreshCw,
  Search,
  Building2,
  ArrowRight,
  UploadCloud,
} from 'lucide-react';
import { apiFetch, apiDownload } from '../api';
import { formatINR, NavKey } from '../types';

interface IsdManagementViewProps {
  selectedGstinId: number | null;
  selectedPeriod: string;
  onNavigate?: (key: NavKey) => void;
  onContextUpdated?: () => void;
}

type IsdTab = 'services' | 'ratios' | 'distributions' | 'received';

export const IsdManagementView: React.FC<IsdManagementViewProps> = ({
  selectedGstinId,
  selectedPeriod,
  onNavigate,
  onContextUpdated,
}) => {
  const [data, setData] = useState<any>(null);
  const [activeIsdId, setActiveIsdId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<IsdTab>('services');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add inward service form
  const [showAddForm, setShowAddForm] = useState(false);
  const [serviceForm, setServiceForm] = useState({
    vendorGstin: '',
    vendorName: '',
    invoiceNumber: '',
    invoiceDate: '2026-10-15',
    sacCode: '998311',
    serviceDescription: '',
    taxableValue: '',
    igstAmount: '0',
    cgstAmount: '0',
    sgstAmount: '0',
    cessAmount: '0',
    isRcmService: false,
    eligibilityStatus: 'Eligible',
    distributionBasis: 'Turnover Ratio (Rule 39)',
    directRecipientGstinId: '',
  });
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  // Editable turnover values in Rupees keyed by recipient gst_registration_id
  const [turnoverInputs, setTurnoverInputs] = useState<Record<number, string>>({});

  const load = async (overrideIsdId?: number | null) => {
    setError(null);
    const targetGstin = overrideIsdId !== undefined ? overrideIsdId : activeIsdId || selectedGstinId || '';
    try {
      const res = await apiFetch(`/api/isd?gstinId=${targetGstin}&period=${selectedPeriod}`);
      setData(res);
      if (res?.activeIsdGstin?.id && overrideIsdId === undefined && !activeIsdId) {
        setActiveIsdId(res.activeIsdGstin.id);
      } else if (res?.activeIsdGstin?.id && overrideIsdId !== undefined) {
        setActiveIsdId(res.activeIsdGstin.id);
      }
      const nextInputs: Record<number, string> = {};
      for (const r of res?.turnoverRatios || []) {
        const rupees = Number(r.turnover_paise || 0) / 100;
        nextInputs[r.gst_registration_id] = rupees > 0 ? String(rupees) : '';
      }
      setTurnoverInputs(nextInputs);
    } catch (err: any) {
      setError(err.message);
    }
  };

  useEffect(() => {
    load(selectedGstinId || null);
  }, [selectedGstinId, selectedPeriod]);

  const isdGstins: any[] = data?.isdGstins || [];
  const recipientGstins: any[] = data?.recipientGstins || [];
  const activeIsd = data?.activeIsdGstin || null;
  const resolvedIsdId = activeIsd?.id || activeIsdId || null;

  const liveTotalTurnoverRupees = useMemo(() => {
    return recipientGstins.reduce((sum, g) => {
      const val = Number(turnoverInputs[g.id] || 0);
      return sum + (Number.isFinite(val) && val > 0 ? val : 0);
    }, 0);
  }, [recipientGstins, turnoverInputs]);

  const handleAutoFillFromSales = () => {
    const next: Record<number, string> = { ...turnoverInputs };
    for (const r of data?.turnoverRatios || []) {
      const salesRupees = Number(r.sales_register_turnover_paise || 0) / 100;
      if (salesRupees > 0) {
        next[r.gst_registration_id] = salesRupees.toFixed(2);
      }
    }
    setTurnoverInputs(next);
    setNotice('Loaded turnover figures from each Regular GSTIN Sales Register. Review and click Save Turnover Ratios.');
  };

  const handleSaveRatios = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data?.company?.id) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const ratios = recipientGstins.map((g) => ({
        gstRegistrationId: g.id,
        turnoverPaise: Math.round((Number(turnoverInputs[g.id] || 0) || 0) * 100),
      }));
      await apiFetch('/api/isd/ratios', {
        method: 'POST',
        body: JSON.stringify({
          companyId: data.company.id,
          financialYear: data.financialYear,
          period: selectedPeriod,
          ratios,
        }),
      });
      setNotice(`Saved Rule 39 turnover ratios for ${data.financialYear}.`);
      await load(resolvedIsdId);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleAddService = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolvedIsdId) {
      setError('Select or register an ISD GSTIN in GSTIN Master first.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch('/api/isd/services', {
        method: 'POST',
        body: JSON.stringify({
          isdGstRegistrationId: resolvedIsdId,
          returnPeriod: selectedPeriod,
          vendorGstin: serviceForm.vendorGstin,
          vendorName: serviceForm.vendorName,
          invoiceNumber: serviceForm.invoiceNumber,
          invoiceDate: serviceForm.invoiceDate,
          sacCode: serviceForm.sacCode,
          serviceDescription: serviceForm.serviceDescription,
          taxableValue: Number(serviceForm.taxableValue || 0),
          igstAmount: Number(serviceForm.igstAmount || 0),
          cgstAmount: Number(serviceForm.cgstAmount || 0),
          sgstAmount: Number(serviceForm.sgstAmount || 0),
          cessAmount: Number(serviceForm.cessAmount || 0),
          isRcmService: serviceForm.isRcmService,
          eligibilityStatus: serviceForm.eligibilityStatus,
          distributionBasis: serviceForm.distributionBasis,
          directRecipientGstinId:
            serviceForm.distributionBasis === 'Direct Attributable' && serviceForm.directRecipientGstinId
              ? Number(serviceForm.directRecipientGstinId)
              : null,
        }),
      });
      setShowAddForm(false);
      setServiceForm({
        vendorGstin: '',
        vendorName: '',
        invoiceNumber: '',
        invoiceDate: '2026-10-15',
        sacCode: '998311',
        serviceDescription: '',
        taxableValue: '',
        igstAmount: '0',
        cgstAmount: '0',
        sgstAmount: '0',
        cessAmount: '0',
        isRcmService: false,
        eligibilityStatus: 'Eligible',
        distributionBasis: 'Turnover Ratio (Rule 39)',
        directRecipientGstinId: '',
      });
      setNotice('Common input service invoice saved in GSTR-6 Table 3 pool.');
      await load(resolvedIsdId);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteService = async (id: number) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(`/api/isd/services/${id}`, { method: 'DELETE' });
      setConfirmDeleteId(null);
      setNotice('Inward service invoice deleted.');
      await load(resolvedIsdId);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleRunDistribution = async () => {
    if (!resolvedIsdId) {
      setError('Select or register an ISD GSTIN before running Rule 39 distribution.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch('/api/isd/distribute', {
        method: 'POST',
        body: JSON.stringify({ isdGstRegistrationId: resolvedIsdId, period: selectedPeriod }),
      });
      setNotice(
        `Distributed ${res.servicesCount} inward service invoice(s) into ${res.distributionDocCount} GSTR-6 credit document(s) across ${res.recipientsTouched} recipient GSTIN(s) using ${res.weightSource}. Recipient GSTR-3B Table 4(A)(4) updated.`
      );
      await load(resolvedIsdId);
      onContextUpdated?.();
      setActiveTab('distributions');
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleExportGstr6 = async () => {
    if (!resolvedIsdId) {
      setError('Select an ISD GSTIN to export its GSTR-6 workbook.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiDownload(
        '/api/exports/generate',
        {
          method: 'POST',
          body: JSON.stringify({
            reportKey: 'GSTR6_ISD_Return',
            gstinId: resolvedIsdId,
            period: selectedPeriod,
          }),
        },
        `GSTR6_ISD_${activeIsd?.gstin || 'Return'}_${selectedPeriod}.xlsx`
      );
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const summary = data?.summary || {};
  const q = search.trim().toLowerCase();
  const inwardServices = (data?.inwardServices || []).filter(
    (s: any) => !q || JSON.stringify(s).toLowerCase().includes(q)
  );
  const distributions = (data?.distributions || []).filter(
    (d: any) => !q || JSON.stringify(d).toLowerCase().includes(q)
  );
  const receivedCredits = (data?.receivedCredits || []).filter(
    (r: any) => !q || JSON.stringify(r).toLowerCase().includes(q)
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            Input Service Distributor (ISD) &amp; GSTR-6
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            CGST Sec 2(61), Sec 20 &amp; Rule 39 (mandatory w.e.f. 01 Apr 2025) · Period {selectedPeriod} · {data?.financialYear || 'FY 2026-27'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isdGstins.length > 0 && (
            <select
              value={resolvedIsdId ?? ''}
              onChange={(e) => {
                const nextId = e.target.value ? Number(e.target.value) : null;
                setActiveIsdId(nextId);
                load(nextId);
              }}
              aria-label="Select ISD GSTIN"
              className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
            >
              {isdGstins.map((g: any) => (
                <option key={g.id} value={g.id}>
                  ISD: {g.gstin} ({g.state_name})
                </option>
              ))}
            </select>
          )}

          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('import_registers')}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <UploadCloud className="w-3.5 h-3.5" />
              <span>Import ISD Excel</span>
            </button>
          )}

          <button
            type="button"
            disabled={busy || !resolvedIsdId}
            onClick={handleRunDistribution}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] disabled:opacity-50 text-white text-xs font-medium whitespace-nowrap"
          >
            <Play className="w-3.5 h-3.5" />
            <span>Distribute Credits (Rule 39)</span>
          </button>

          <button
            type="button"
            disabled={busy || !resolvedIsdId}
            onClick={handleExportGstr6}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-50 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export GSTR-6 Excel</span>
          </button>
        </div>
      </div>

      {/* Statutory Rule 39 Summary Notice */}
      <div className="p-3.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="font-semibold text-slate-900 dark:text-white">
            Rule 39 Pro-Rata Allocation &amp; Tax Head Conversion Engine
          </div>
          <div>
            Out-of-state recipient branches receive distributed CGST, SGST, and IGST converted into pure <strong className="text-slate-900 dark:text-white">IGST</strong>; same-state branches preserve exact CGST/SGST/IGST heads. Eligible credits auto-post to recipients&apos; ITC Register and <strong className="text-slate-900 dark:text-white">GSTR-3B Table 4(A)(4)</strong>.
          </div>
        </div>
        {isdGstins.length === 0 && onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate('gstin_master')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-medium shrink-0"
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>Register ISD GSTIN in Master</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {isdGstins.length === 0 && (
        <div className="p-4 rounded-lg bg-amber-50/70 dark:bg-amber-950/25 border border-amber-300 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200">
          No GSTIN with Registration Type <strong>ISD</strong> is registered under {data?.company?.legal_name || 'your company'} yet. Go to <strong>GSTIN Master</strong> to add your Head Office ISD GSTIN (Registration Type: ISD), or inspect <strong>Inward ISD Received (GSTR-6A)</strong> below.
        </div>
      )}

      {error && (
        <div className="p-3.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {/* 4-Card KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="p-4 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Common Inward Service Pool</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-slate-900 dark:text-white">
            {formatINR(summary.totalPoolPaise || 0)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {summary.inwardCount || 0} invoice(s) · {formatINR(summary.eligiblePoolPaise || 0)} eligible
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">GSTR-6 Distributed Outward</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-[#0F2942] dark:text-sky-400">
            {formatINR(summary.distributedOutPaise || 0)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {summary.distributionDocCount || 0} ISD document(s) · Table 5 &amp; 8
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Eligible ITC 4(A)(4) Received</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-emerald-700 dark:text-emerald-400">
            {formatINR(summary.receivedEligiblePaise || 0)}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {summary.receivedCount || 0} credit line(s) across branches
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Pending Distribution &amp; Blocked</div>
          <div className="mt-1 font-mono tabular-nums text-lg font-bold text-amber-700 dark:text-amber-400">
            {summary.pendingCount || 0} pending
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Sec 17(5) Ineligible: {formatINR(summary.ineligiblePoolPaise || 0)}
          </div>
        </div>
      </div>

      {/* Sub-Tabs & Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden text-xs">
          {(
            [
              { key: 'services', label: `Common Input Services (${data?.inwardServices?.length || 0})` },
              { key: 'ratios', label: `Turnover Ratios (${recipientGstins.length})` },
              { key: 'distributions', label: `GSTR-6 Outward (${data?.distributions?.length || 0})` },
              { key: 'received', label: `GSTR-6A / 3B 4(A)(4) Received (${data?.receivedCredits?.length || 0})` },
            ] as { key: IsdTab; label: string }[]
          ).map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setActiveTab(t.key)}
              className={`px-3.5 py-2 font-medium transition-colors whitespace-nowrap ${
                activeTab === t.key
                  ? 'bg-[#0F2942] text-white'
                  : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter vendor, invoice, GSTIN, SAC..."
              className="pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
            />
          </div>
          {activeTab === 'services' && resolvedIsdId && (
            <button
              type="button"
              onClick={() => setShowAddForm(!showAddForm)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Inward Service Invoice</span>
            </button>
          )}
        </div>
      </div>

      {/* Tab 1: Common Input Services (GSTR-6 Table 3) */}
      {activeTab === 'services' && (
        <div className="space-y-4">
          {showAddForm && (
            <form
              onSubmit={handleAddService}
              className="p-5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs"
            >
              <div className="sm:col-span-2 lg:col-span-4 flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2">
                <span className="font-semibold text-slate-900 dark:text-white">
                  Record Common Input Service Invoice under ISD ({activeIsd?.gstin})
                </span>
                <button type="button" onClick={() => setShowAddForm(false)} className="text-slate-400 hover:text-slate-600">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Vendor / Supplier GSTIN</label>
                <input
                  required
                  maxLength={15}
                  placeholder="36AAACP1234A1Z5"
                  value={serviceForm.vendorGstin}
                  onChange={(e) => setServiceForm({ ...serviceForm, vendorGstin: e.target.value.toUpperCase() })}
                  className="w-full px-3 py-2 font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Vendor Name</label>
                <input
                  required
                  placeholder="Audit / Software / Security Agency"
                  value={serviceForm.vendorName}
                  onChange={(e) => setServiceForm({ ...serviceForm, vendorName: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Invoice Number</label>
                <input
                  required
                  placeholder="SRV/26-27/001"
                  value={serviceForm.invoiceNumber}
                  onChange={(e) => setServiceForm({ ...serviceForm, invoiceNumber: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Invoice Date</label>
                <input
                  required
                  type="date"
                  value={serviceForm.invoiceDate}
                  onChange={(e) => setServiceForm({ ...serviceForm, invoiceDate: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">SAC Code</label>
                <input
                  required
                  maxLength={8}
                  placeholder="998311"
                  value={serviceForm.sacCode}
                  onChange={(e) => setServiceForm({ ...serviceForm, sacCode: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-[11px] text-slate-500 mb-1">Service Description</label>
                <input
                  placeholder="Shared ERP licensing, statutory audit, brand campaign"
                  value={serviceForm.serviceDescription}
                  onChange={(e) => setServiceForm({ ...serviceForm, serviceDescription: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Taxable Value (INR)</label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="500000"
                  value={serviceForm.taxableValue}
                  onChange={(e) => setServiceForm({ ...serviceForm, taxableValue: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">IGST (INR)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={serviceForm.igstAmount}
                  onChange={(e) => setServiceForm({ ...serviceForm, igstAmount: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">CGST (INR)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={serviceForm.cgstAmount}
                  onChange={(e) => setServiceForm({ ...serviceForm, cgstAmount: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">SGST (INR)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={serviceForm.sgstAmount}
                  onChange={(e) => setServiceForm({ ...serviceForm, sgstAmount: e.target.value })}
                  className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">ITC Eligibility (Rule 39(1)(d))</label>
                <select
                  value={serviceForm.eligibilityStatus}
                  onChange={(e) => setServiceForm({ ...serviceForm, eligibilityStatus: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="Eligible">Eligible ITC (Distribute as Eligible)</option>
                  <option value="Ineligible">Ineligible / Blocked Sec 17(5) (Distribute Separately)</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] text-slate-500 mb-1">Distribution Basis</label>
                <select
                  value={serviceForm.distributionBasis}
                  onChange={(e) => setServiceForm({ ...serviceForm, distributionBasis: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="Turnover Ratio (Rule 39)">Turnover Ratio (Rule 39 Pro-Rata)</option>
                  <option value="Direct Attributable">Direct Attributable (Single Branch GSTIN)</option>
                  <option value="Equal Split">Equal Split Across Active GSTINs</option>
                </select>
              </div>

              {serviceForm.distributionBasis === 'Direct Attributable' && (
                <div>
                  <label className="block text-[11px] text-slate-500 mb-1">Direct Recipient GSTIN</label>
                  <select
                    required
                    value={serviceForm.directRecipientGstinId}
                    onChange={(e) => setServiceForm({ ...serviceForm, directRecipientGstinId: e.target.value })}
                    className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    <option value="">Select Recipient GSTIN</option>
                    {recipientGstins.map((g: any) => (
                      <option key={g.id} value={g.id}>
                        {g.gstin} ({g.state_name})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="flex items-end pb-1">
                <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={serviceForm.isRcmService}
                    onChange={(e) => setServiceForm({ ...serviceForm, isRcmService: e.target.checked })}
                  />
                  <span>RCM Service (Sec 9(3)/(4) paid via regular GSTIN)</span>
                </label>
              </div>

              <div className="sm:col-span-2 lg:col-span-4 flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddForm(false)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-1.5 rounded-lg bg-[#0F2942] text-white font-medium"
                >
                  Save Service Invoice
                </button>
              </div>
            </form>
          )}

          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                  <th className="py-2.5 px-3">Vendor &amp; Invoice</th>
                  <th className="py-2.5 px-3">SAC / Service</th>
                  <th className="py-2.5 px-3 text-right">Taxable</th>
                  <th className="py-2.5 px-3 text-right">IGST</th>
                  <th className="py-2.5 px-3 text-right">CGST</th>
                  <th className="py-2.5 px-3 text-right">SGST</th>
                  <th className="py-2.5 px-3">Basis &amp; Eligibility</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {inwardServices.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-slate-500">
                      No common input service invoices recorded for {activeIsd?.gstin || 'this ISD GSTIN'} in period {selectedPeriod}. Add one above or import an ISD Services Excel register.
                    </td>
                  </tr>
                ) : (
                  inwardServices.map((s: any) => (
                    <tr key={s.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-3">
                        <div className="font-mono font-semibold text-slate-900 dark:text-white">{s.invoice_number}</div>
                        <div className="text-[11px] text-slate-500 font-mono">
                          {s.vendor_gstin} · {s.invoice_date}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-300 truncate max-w-[200px]">
                          {s.vendor_name}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-mono">{s.sac_code}</div>
                        <div className="text-[11px] text-slate-500 truncate max-w-[180px]">{s.service_description || '—'}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(s.taxable_paise)}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(s.igst_paise)}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(s.cgst_paise)}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(s.sgst_paise)}</td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-800 dark:text-slate-200">{s.distribution_basis}</div>
                        <div className="text-[11px] text-slate-500">
                          <span className={s.eligibility_status !== 'Eligible' ? 'text-red-600 dark:text-red-400 font-medium' : 'text-emerald-700 dark:text-emerald-400 font-medium'}>
                            {s.eligibility_status}
                          </span>
                          {s.direct_recipient_gstin ? ` · ${s.direct_recipient_gstin}` : ''}
                          {s.is_rcm_service ? ' · RCM' : ''}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`font-medium ${
                            s.distribution_status === 'Distributed'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-amber-700 dark:text-amber-400'
                          }`}
                        >
                          {s.distribution_status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        {confirmDeleteId === s.id ? (
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleDeleteService(s.id)}
                              className="p-1 rounded bg-red-600 text-white hover:bg-red-700"
                              title="Confirm Delete"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="p-1 rounded border border-slate-300 dark:border-slate-700"
                              title="Cancel"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(s.id)}
                            className="p-1.5 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                            title="Delete Inward Service"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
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

      {/* Tab 2: Rule 39 Turnover Ratios */}
      {activeTab === 'ratios' && (
        <form onSubmit={handleSaveRatios} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-slate-900 dark:text-white">
                Preceding Financial Year State/Unit Turnover Weights ({data?.financialYear || 'FY 2026-27'})
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Used by Rule 39(1)(b) pro-rata formula: Credit × (Unit Turnover ÷ Aggregate Recipient Turnover)
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleAutoFillFromSales}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Auto-Fill from Sales Register</span>
              </button>
              <button
                type="submit"
                disabled={busy || recipientGstins.length === 0}
                className="px-3.5 py-1.5 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] disabled:opacity-50 text-white text-xs font-medium"
              >
                Save Turnover Ratios
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                  <th className="py-2.5 px-3">Recipient GSTIN</th>
                  <th className="py-2.5 px-3">State &amp; Registration Type</th>
                  <th className="py-2.5 px-3 text-right">Sales Register Reference</th>
                  <th className="py-2.5 px-3 text-right">Turnover Weight (INR)</th>
                  <th className="py-2.5 px-3 text-right">Rule 39 Share (%)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {(data?.turnoverRatios || []).length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-slate-500">
                      Add Regular / SEZ company GSTINs in GSTIN Master to configure recipient turnover ratios.
                    </td>
                  </tr>
                ) : (
                  (data?.turnoverRatios || []).map((r: any) => {
                    const enteredRupees = Number(turnoverInputs[r.gst_registration_id] || 0) || 0;
                    const livePct =
                      liveTotalTurnoverRupees > 0
                        ? (enteredRupees / liveTotalTurnoverRupees) * 100
                        : recipientGstins.length > 0
                          ? 100 / recipientGstins.length
                          : 0;
                    return (
                      <tr key={r.gst_registration_id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2.5 px-3 font-mono font-semibold">{r.gstin}</td>
                        <td className="py-2.5 px-3">
                          {r.state_code} · {r.state_name} · <span className="text-slate-500">{r.registration_type}</span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                          {formatINR(r.sales_register_turnover_paise || 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="0.00"
                            value={turnoverInputs[r.gst_registration_id] ?? ''}
                            onChange={(e) =>
                              setTurnoverInputs({
                                ...turnoverInputs,
                                [r.gst_registration_id]: e.target.value,
                              })
                            }
                            className="w-44 text-right px-2.5 py-1.5 font-mono tabular-nums rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                          />
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-[#0F2942] dark:text-sky-400">
                          {livePct.toFixed(2)}%
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </form>
      )}

      {/* Tab 3: GSTR-6 Outward Distributions (Table 5 & 8) */}
      {activeTab === 'distributions' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                <th className="py-2.5 px-3">ISD Invoice / Doc</th>
                <th className="py-2.5 px-3">Recipient GSTIN &amp; State</th>
                <th className="py-2.5 px-3">Source Service Invoice</th>
                <th className="py-2.5 px-3 text-right">Share (%)</th>
                <th className="py-2.5 px-3 text-right">IGST</th>
                <th className="py-2.5 px-3 text-right">CGST</th>
                <th className="py-2.5 px-3 text-right">SGST</th>
                <th className="py-2.5 px-3">Rule 39 Mode &amp; Table</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {distributions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-500">
                    No ISD distribution documents generated yet for period {selectedPeriod}. Click &ldquo;Distribute Credits (Rule 39)&rdquo; above.
                  </td>
                </tr>
              ) : (
                distributions.map((d: any) => (
                  <tr key={d.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-3">
                      <div className="font-mono font-semibold">{d.isd_document_no}</div>
                      <div className="text-[11px] text-slate-500 font-mono">{d.isd_document_date}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-mono font-medium">{d.recipient_gstin}</div>
                      <div className="text-[11px] text-slate-500">{d.recipient_state_code} · {d.recipient_state_name}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-mono">{d.source_invoice_number}</div>
                      <div className="text-[11px] text-slate-500 truncate max-w-[180px]">{d.vendor_name}</div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {(Number(d.turnover_ratio_bps || 0) / 100).toFixed(2)}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(d.distributed_igst_paise)}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(d.distributed_cgst_paise)}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(d.distributed_sgst_paise)}</td>
                    <td className="py-2.5 px-3">
                      <div className="font-medium text-slate-800 dark:text-slate-200">{d.gstr6_table}</div>
                      <div className="text-[11px] text-slate-500">
                        {d.rule39_tax_mode} ·{' '}
                        <span
                          className={
                            String(d.eligibility_status || '').startsWith('Ineligible') ||
                            String(d.eligibility_status || '').includes('Blocked')
                              ? 'text-red-600 dark:text-red-400 font-medium'
                              : 'text-emerald-700 dark:text-emerald-400 font-medium'
                          }
                        >
                          {d.eligibility_status}
                        </span>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Tab 4: Inward ISD Received (GSTR-6A / GSTR-3B 4(A)(4)) */}
      {activeTab === 'received' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold">
                <th className="py-2.5 px-3">Recipient GSTIN</th>
                <th className="py-2.5 px-3">From ISD GSTIN</th>
                <th className="py-2.5 px-3">ISD Credit Doc</th>
                <th className="py-2.5 px-3">Original Vendor Invoice</th>
                <th className="py-2.5 px-3 text-right">IGST</th>
                <th className="py-2.5 px-3 text-right">CGST</th>
                <th className="py-2.5 px-3 text-right">SGST</th>
                <th className="py-2.5 px-3">GSTR-3B 4(A)(4) Posting</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {receivedCredits.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-500">
                    No inward ISD credits received for period {selectedPeriod}. Distribute common services from the ISD GSTIN to populate GSTR-3B Table 4(A)(4).
                  </td>
                </tr>
              ) : (
                receivedCredits.map((r: any) => (
                  <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-3">
                      <div className="font-mono font-semibold">{r.recipient_gstin}</div>
                      <div className="text-[11px] text-slate-500">{r.recipient_state_name}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-mono">{r.isd_gstin}</div>
                      <div className="text-[11px] text-slate-500">{r.isd_state_name}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-mono font-medium">{r.isd_document_no}</div>
                      <div className="text-[11px] text-slate-500 font-mono">{r.isd_document_date}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-mono">{r.source_invoice_number} · SAC {r.sac_code}</div>
                      <div className="text-[11px] text-slate-500 truncate max-w-[180px]">{r.vendor_name}</div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.distributed_igst_paise)}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.distributed_cgst_paise)}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatINR(r.distributed_sgst_paise)}</td>
                    <td className="py-2.5 px-3">
                      <span
                        className={`font-medium ${
                          String(r.eligibility_status || '').startsWith('Ineligible') ||
                          String(r.eligibility_status || '').includes('Blocked')
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {r.itc_register_status || r.eligibility_status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
