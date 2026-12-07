import React, { useEffect, useState } from 'react';
import { CalendarClock, Plus, Search } from 'lucide-react';
import { apiFetch } from '../api';

interface MastersViewProps {
  masterKey:
    | 'company_master'
    | 'gstin_master'
    | 'branch_master'
    | 'customer_master'
    | 'supplier_master'
    | 'product_hsn_master'
    | 'gst_rate_master';
  onContextUpdated: () => void;
}

const ENDPOINT_MAP: Record<MastersViewProps['masterKey'], { type: string; title: string; subtitle: string }> = {
  company_master: { type: 'companies', title: 'Company Master', subtitle: 'Legal entities, PAN, CIN, and registration root' },
  gstin_master: { type: 'gstins', title: 'GSTIN Master', subtitle: 'State-wise GST registrations with Mod-36 checksum validation' },
  branch_master: { type: 'branches', title: 'Branch, Factory & Depot Master', subtitle: 'Manufacturing plants, clinker units, railheads, and depots mapped to GSTINs' },
  customer_master: { type: 'customers', title: 'Customer Master', subtitle: 'B2B dealers, institutional buyers, SEZ, exports, and B2C classifications' },
  supplier_master: { type: 'suppliers', title: 'Supplier Master', subtitle: 'Coal, gypsum, fly ash, packing, GTA transporters, and capital goods vendors' },
  product_hsn_master: { type: 'hsn', title: 'Product & HSN / SAC Master', subtitle: 'Add items, HSN/SAC codes, and GST rates across Goods & Services' },
  gst_rate_master: { type: 'tax_rates', title: 'Versioned GST Rate Master', subtitle: 'Set end dates on old tax rates and create revised effective-dated GST rates' },
};

const HIDDEN_COLUMNS = new Set(['is_active', 'approval_status', 'is_exempt', 'is_nil_rated', 'is_non_gst']);

function dayBefore(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return '';
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export const MastersView: React.FC<MastersViewProps> = ({ masterKey, onContextUpdated }) => {
  const cfg = ENDPOINT_MAP[masterKey];
  const [rows, setRows] = useState<any[]>([]);
  const [companies, setCompanies] = useState<any[]>([]);
  const [gstins, setGstins] = useState<any[]>([]);
  const [search, setSearch] = useState('');
  const [productTab, setProductTab] = useState<'hsn' | 'products'>('hsn');
  const [rateViewMode, setRateViewMode] = useState<'active' | 'all'>('active');
  const [supplyFilter, setSupplyFilter] = useState<'ALL' | 'Goods' | 'Services'>('ALL');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Add / Revise form states
  const [showForm, setShowForm] = useState(false);
  const [formState, setFormState] = useState<Record<string, string>>({});
  const [reviseTarget, setReviseTarget] = useState<any | null>(null);
  const [reviseMode, setReviseMode] = useState<'replace' | 'end_only'>('replace');

  const activeEndpointType = masterKey === 'product_hsn_master' ? productTab : cfg.type;

  const load = async () => {
    setError(null);
    try {
      const [res, ctx] = await Promise.all([apiFetch(`/api/masters/${activeEndpointType}`), apiFetch('/api/context')]);
      setRows(res.rows || []);
      setCompanies(ctx.companies || []);
      setGstins(ctx.gstins || []);
    } catch (err: any) {
      setError(err.message);
    }
  };

  useEffect(() => {
    setShowForm(false);
    setReviseTarget(null);
    setFormState({});
    setSuccess(null);
    setSupplyFilter('ALL');
    load();
  }, [masterKey, productTab]);

  const openAddForm = () => {
    setReviseTarget(null);
    const next = !showForm;
    setShowForm(next);
    if (next) {
      if (masterKey === 'gstin_master') {
        setFormState({
          company_id: companies.length === 1 ? String(companies[0].id) : '',
          registration_type: 'Regular',
          effective_from: '2026-04-01',
        });
      } else if (masterKey === 'product_hsn_master' && productTab === 'products') {
        setFormState({
          company_id: companies.length === 1 ? String(companies[0].id) : '',
          product_group: 'Raw Material',
          supply_type: 'Goods',
          uqc: 'NOS',
          igst_pct: '18',
          effective_from: '2025-09-22',
          legal_basis: 'CBIC Notification 09/2025-CT(R)',
        });
      } else if (masterKey === 'product_hsn_master') {
        setFormState({
          supply_type: 'Goods',
          approved_uqc: 'NOS',
          igst_pct: '18',
          effective_from: '2025-09-22',
          legal_basis: 'CBIC Notification 09/2025-CT(R)',
        });
      } else if (masterKey === 'gst_rate_master') {
        setFormState({
          supply_type: 'Goods',
          effective_from: '2025-09-22',
          legal_basis: 'CBIC Notification 09/2025-CT(R)',
        });
      } else {
        setFormState({});
      }
    }
  };

  const openReviseRate = (rateRow: any) => {
    setShowForm(false);
    setError(null);
    setSuccess(null);
    const today = new Date().toISOString().slice(0, 10);
    setReviseTarget(rateRow);
    setReviseMode('replace');
    setFormState({
      hsn_code: rateRow.hsn_code,
      previous_rate_id: String(rateRow.id),
      previous_effective_to: dayBefore(today) || '2026-11-27',
      effective_from: today,
      igst_pct: String(Number(rateRow.igst_bps || 0) / 100),
      legal_basis: 'CBIC Rate Revision Notification',
    });
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const endpoint =
        masterKey === 'company_master'
          ? '/api/masters/companies'
          : masterKey === 'gstin_master'
            ? '/api/masters/gstins'
            : masterKey === 'branch_master'
              ? '/api/masters/branches'
              : masterKey === 'product_hsn_master' && productTab === 'products'
                ? '/api/masters/products'
                : masterKey === 'product_hsn_master'
                  ? '/api/masters/hsn'
                  : '/api/masters/tax_rates';
      await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(formState) });
      setSuccess(
        masterKey === 'product_hsn_master' && productTab === 'products'
          ? 'Item / Product (and HSN tax rate) saved.'
          : 'Master record saved.'
      );
      setShowForm(false);
      setFormState({});
      await load();
      onContextUpdated();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleReviseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviseTarget || busy) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      if (reviseMode === 'end_only') {
        await apiFetch(`/api/masters/tax_rates/${reviseTarget.id}/end-date`, {
          method: 'PATCH',
          body: JSON.stringify({ effective_to: formState.previous_effective_to }),
        });
        setSuccess(`End date ${formState.previous_effective_to} saved on HSN ${reviseTarget.hsn_code} (${(Number(reviseTarget.igst_bps) / 100).toFixed(2)}%).`);
      } else {
        await apiFetch('/api/masters/tax_rates', {
          method: 'POST',
          body: JSON.stringify({
            hsn_code: reviseTarget.hsn_code,
            previous_rate_id: reviseTarget.id,
            previous_effective_to: formState.previous_effective_to,
            effective_from: formState.effective_from,
            igst_pct: formState.igst_pct,
            legal_basis: formState.legal_basis,
          }),
        });
        setSuccess(
          `Closed old rate on ${formState.previous_effective_to} and activated new ${formState.igst_pct}% rate from ${formState.effective_from} for HSN ${reviseTarget.hsn_code}.`
        );
      }
      setReviseTarget(null);
      setFormState({});
      await load();
      onContextUpdated();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const filtered = rows.filter((r) => {
    if (masterKey === 'gst_rate_master' && rateViewMode === 'active' && r.effective_to) {
      return false;
    }
    if (masterKey === 'product_hsn_master' && productTab === 'hsn' && supplyFilter !== 'ALL' && r.supply_type !== supplyFilter) {
      return false;
    }
    return JSON.stringify(r).toLowerCase().includes(search.toLowerCase());
  });

  const columns =
    filtered.length > 0
      ? Object.keys(filtered[0]).filter((k) => !k.endsWith('_id') && k !== 'id' && !HIDDEN_COLUMNS.has(k))
      : [];
  const canCreate = ['company_master', 'gstin_master', 'branch_master', 'product_hsn_master', 'gst_rate_master'].includes(masterKey);

  const formatCell = (col: string, val: any) => {
    if (val === null || val === undefined || val === '') return '—';
    if (col.endsWith('_bps')) return `${(Number(val) / 100).toFixed(2)}%`;
    if (col === 'cess_per_unit_paise' || col === 'current_cess_paise') {
      const num = Number(val);
      return num > 0 ? `₹${(num / 100).toFixed(2)}/unit` : '₹0';
    }
    return String(val);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            {cfg.title} <span className="text-xs font-mono font-normal text-slate-500 dark:text-slate-400">({filtered.length})</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">{cfg.subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {masterKey === 'product_hsn_master' && (
            <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setProductTab('hsn')}
                className={`px-3 py-1.5 font-medium transition-colors ${
                  productTab === 'hsn'
                    ? 'bg-[#0F2942] text-white'
                    : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50'
                }`}
              >
                HSN / SAC &amp; Tax Directory
              </button>
              <button
                type="button"
                onClick={() => setProductTab('products')}
                className={`px-3 py-1.5 font-medium transition-colors ${
                  productTab === 'products'
                    ? 'bg-[#0F2942] text-white'
                    : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50'
                }`}
              >
                Items / Products Catalog
              </button>
            </div>
          )}

          {masterKey === 'gst_rate_master' && (
            <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setRateViewMode('active')}
                className={`px-3 py-1.5 font-medium transition-colors ${
                  rateViewMode === 'active'
                    ? 'bg-[#0F2942] text-white'
                    : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50'
                }`}
              >
                Active Rates (Current)
              </button>
              <button
                type="button"
                onClick={() => setRateViewMode('all')}
                className={`px-3 py-1.5 font-medium transition-colors ${
                  rateViewMode === 'all'
                    ? 'bg-[#0F2942] text-white'
                    : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50'
                }`}
              >
                All Versions (2017–2026)
              </button>
            </div>
          )}

          {masterKey === 'product_hsn_master' && productTab === 'hsn' && (
            <div className="inline-flex rounded-lg border border-slate-300 dark:border-slate-700 overflow-hidden text-xs">
              {(['ALL', 'Goods', 'Services'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setSupplyFilter(t)}
                  className={`px-2.5 py-1.5 font-medium transition-colors ${
                    supplyFilter === t
                      ? 'bg-[#0F2942] text-white'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50'
                  }`}
                >
                  {t === 'ALL' ? 'All HSN/SAC' : t}
                </button>
              ))}
            </div>
          )}

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search code, item, chapter..."
              className="pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100"
            />
          </div>
          {canCreate && (
            <button
              onClick={openAddForm}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>
                {masterKey === 'product_hsn_master'
                  ? productTab === 'products'
                    ? 'Add Item + HSN & Tax'
                    : 'Add HSN / SAC + Tax'
                  : masterKey === 'gst_rate_master'
                    ? 'Add New Rate'
                    : 'Add Record'}
              </span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {success && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {success}
        </div>
      )}

      {/* Tax Rate Revision / End-Date Panel */}
      {masterKey === 'gst_rate_master' && reviseTarget && (
        <form onSubmit={handleReviseSubmit} className="p-5 rounded-lg bg-amber-50/60 dark:bg-amber-950/20 border border-amber-300 dark:border-amber-800 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <CalendarClock className="w-4 h-4 text-amber-700 dark:text-amber-400" />
                <span>Revise GST Rate for HSN {reviseTarget.hsn_code}</span>
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                Current Active Rate: <strong className="font-mono">{(Number(reviseTarget.igst_bps) / 100).toFixed(2)}%</strong>{' '}
                (started <span className="font-mono">{reviseTarget.effective_from}</span>) · {reviseTarget.hsn_desc || 'Item'}
              </p>
            </div>
            <div className="inline-flex rounded-lg border border-amber-300 dark:border-amber-700 overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setReviseMode('replace')}
                className={`px-3 py-1 font-medium ${reviseMode === 'replace' ? 'bg-amber-700 text-white' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'}`}
              >
                Set End Date &amp; Create New Rate
              </button>
              <button
                type="button"
                onClick={() => setReviseMode('end_only')}
                className={`px-3 py-1 font-medium ${reviseMode === 'end_only' ? 'bg-amber-700 text-white' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'}`}
              >
                Set End Date Only
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
            <div>
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                Old Tax End Date (effective_to)
              </label>
              <input
                required
                type="date"
                value={formState.previous_effective_to ?? ''}
                onChange={(e) => setFormState({ ...formState, previous_effective_to: e.target.value })}
                className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </div>

            {reviseMode === 'replace' && (
              <>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                    New Tax Start Date (effective_from)
                  </label>
                  <input
                    required
                    type="date"
                    value={formState.effective_from ?? ''}
                    onChange={(e) => {
                      const nextStart = e.target.value;
                      setFormState({
                        ...formState,
                        effective_from: nextStart,
                        previous_effective_to: dayBefore(nextStart) || formState.previous_effective_to,
                      });
                    }}
                    className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                    New GST Rate % (IGST)
                  </label>
                  <input
                    required
                    type="number"
                    step="0.5"
                    value={formState.igst_pct ?? ''}
                    onChange={(e) => setFormState({ ...formState, igst_pct: e.target.value })}
                    className="w-full px-3 py-2 font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                    CBIC Notification / Reason
                  </label>
                  <input
                    required
                    value={formState.legal_basis ?? ''}
                    onChange={(e) => setFormState({ ...formState, legal_basis: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
              </>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setReviseTarget(null)}
              className="px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900"
            >
              Cancel
            </button>
            <button type="submit" disabled={busy} className="px-4 py-1.5 text-xs rounded-lg bg-[#0F2942] text-white font-medium disabled:opacity-50">
              {reviseMode === 'end_only' ? 'Save End Date' : 'Close Old Rate & Create New Rate'}
            </button>
          </div>
        </form>
      )}

      {showForm && (
        <form onSubmit={handleCreate} className="p-5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 grid grid-cols-1 md:grid-cols-3 gap-4">
          {masterKey === 'company_master' && (
            <>
              <input required value={formState.legal_name ?? ''} placeholder="Legal Name" onChange={(e) => setFormState({ ...formState, legal_name: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <input required value={formState.pan ?? ''} placeholder="PAN (10 chars)" maxLength={10} onChange={(e) => setFormState({ ...formState, pan: e.target.value.toUpperCase() })} className="px-3 py-2 text-xs font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <input value={formState.registered_address ?? ''} placeholder="Registered Address" onChange={(e) => setFormState({ ...formState, registered_address: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </>
          )}
          {masterKey === 'gstin_master' && (
            <>
              <select
                required
                value={formState.company_id ?? ''}
                onChange={(e) => setFormState({ ...formState, company_id: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">Select Company</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>{c.legal_name}</option>
                ))}
              </select>
              <input required placeholder="15-digit GSTIN (Mod-36 validated)" maxLength={15} onChange={(e) => setFormState({ ...formState, gstin: e.target.value })} className="px-3 py-2 text-xs font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <select
                required
                value={formState.registration_type ?? 'Regular'}
                onChange={(e) => setFormState({ ...formState, registration_type: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="Regular">Regular Taxpayer</option>
                <option value="ISD">ISD (Input Service Distributor — GSTR-6)</option>
                <option value="SEZ">SEZ Unit / Developer</option>
                <option value="Composition">Composition</option>
              </select>
              <input
                placeholder="Effective From (YYYY-MM-DD)"
                value={formState.effective_from ?? '2026-04-01'}
                onChange={(e) => setFormState({ ...formState, effective_from: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </>
          )}
          {masterKey === 'branch_master' && (
            <>
              <select required onChange={(e) => setFormState({ ...formState, gst_registration_id: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950">
                <option value="">Select GSTIN</option>
                {gstins.map((g) => (
                  <option key={g.id} value={g.id}>{g.gstin} ({g.state_name})</option>
                ))}
              </select>
              <input required placeholder="Branch Code (e.g. TS-DEP-02)" onChange={(e) => setFormState({ ...formState, branch_code: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <input required placeholder="Branch / Depot Name" onChange={(e) => setFormState({ ...formState, branch_name: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <select required onChange={(e) => setFormState({ ...formState, branch_type: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950">
                <option value="">Branch Type</option>
                <option value="Factory">Factory</option>
                <option value="Depot">Depot</option>
                <option value="Branch">Branch</option>
                <option value="Head Office">Head Office</option>
                <option value="ISD">ISD (Input Service Distributor Office)</option>
              </select>
              <input required placeholder="State Code (e.g. 36)" maxLength={2} onChange={(e) => setFormState({ ...formState, state_code: e.target.value })} className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </>
          )}
          {masterKey === 'product_hsn_master' && productTab === 'products' && (
            <>
              <select
                required
                value={formState.company_id ?? ''}
                onChange={(e) => setFormState({ ...formState, company_id: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="">Select Company</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>{c.legal_name}</option>
                ))}
              </select>
              <input
                required
                placeholder="Item / Product Code (e.g. ITEM-001)"
                onChange={(e) => setFormState({ ...formState, product_code: e.target.value })}
                className="px-3 py-2 text-xs font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                required
                placeholder="Item / Product Name"
                onChange={(e) => setFormState({ ...formState, product_name: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                required
                placeholder="HSN / SAC Code (auto-adds if new)"
                maxLength={8}
                onChange={(e) => setFormState({ ...formState, hsn_code: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <select
                value={formState.product_group ?? 'Raw Material'}
                onChange={(e) => setFormState({ ...formState, product_group: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="OPC">OPC Cement</option>
                <option value="PPC">PPC Cement</option>
                <option value="Clinker">Clinker</option>
                <option value="Other Cement">Other Cement / Building Goods</option>
                <option value="Raw Material">Raw Material / General Goods</option>
                <option value="Packing Material">Packing Material</option>
                <option value="Coal & Fuel">Coal &amp; Fuel</option>
                <option value="Gypsum & Fly Ash">Gypsum &amp; Fly Ash</option>
                <option value="Scrap">Scrap &amp; Waste</option>
                <option value="Capital Goods">Capital Goods / Machinery</option>
                <option value="Services">Services (SAC)</option>
              </select>
              <input
                placeholder="UQC (NOS / MTS / KGS / OTH)"
                value={formState.uqc ?? 'NOS'}
                onChange={(e) => setFormState({ ...formState, uqc: e.target.value })}
                className="px-3 py-2 text-xs font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <select
                value={formState.igst_pct ?? '18'}
                onChange={(e) => setFormState({ ...formState, igst_pct: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="0">0% GST (Nil / Exempt)</option>
                <option value="5">5% GST (Merit Slab)</option>
                <option value="18">18% GST (Standard Slab)</option>
                <option value="40">40% GST (Demerit Slab)</option>
                <option value="12">12% GST (Special / Legacy)</option>
                <option value="28">28% GST (Pre-Sept 2025)</option>
              </select>
              <input
                type="date"
                value={formState.effective_from ?? '2025-09-22'}
                onChange={(e) => setFormState({ ...formState, effective_from: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                placeholder="CBIC Notification / Tax Basis"
                value={formState.legal_basis ?? 'CBIC Notification 09/2025-CT(R)'}
                onChange={(e) => setFormState({ ...formState, legal_basis: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </>
          )}
          {masterKey === 'product_hsn_master' && productTab === 'hsn' && (
            <>
              <input
                required
                placeholder="HSN / SAC Code (4–8 digits)"
                maxLength={8}
                onChange={(e) => setFormState({ ...formState, hsn_code: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                required
                placeholder="Item / Goods / Service Description"
                onChange={(e) => setFormState({ ...formState, description: e.target.value })}
                className="md:col-span-2 px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <select
                value={formState.supply_type ?? 'Goods'}
                onChange={(e) => setFormState({ ...formState, supply_type: e.target.value })}
                className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="Goods">Goods (HSN)</option>
                <option value="Services">Services (SAC 99xxxx)</option>
              </select>
              <input
                placeholder="UQC (NOS / MTS / KGS / OTH)"
                value={formState.approved_uqc ?? 'NOS'}
                onChange={(e) => setFormState({ ...formState, approved_uqc: e.target.value })}
                className="px-3 py-2 text-xs font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <select
                value={formState.igst_pct ?? '18'}
                onChange={(e) => setFormState({ ...formState, igst_pct: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                <option value="0">0% GST (Nil / Exempt)</option>
                <option value="5">5% GST (Merit Slab)</option>
                <option value="18">18% GST (Standard Slab)</option>
                <option value="40">40% GST (Demerit Slab)</option>
                <option value="12">12% GST (Special / Legacy)</option>
                <option value="28">28% GST (Legacy Pre-Sept 2025)</option>
              </select>
              <input
                required
                type="date"
                value={formState.effective_from ?? '2025-09-22'}
                onChange={(e) => setFormState({ ...formState, effective_from: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                placeholder="CBIC Notification Citation"
                value={formState.legal_basis ?? 'CBIC Notification 09/2025-CT(R)'}
                onChange={(e) => setFormState({ ...formState, legal_basis: e.target.value })}
                className="md:col-span-2 px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </>
          )}
          {masterKey === 'gst_rate_master' && (
            <>
              <input required placeholder="HSN / SAC Code (e.g. 25232910)" onChange={(e) => setFormState({ ...formState, hsn_code: e.target.value })} className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <input placeholder="Item Description (if new HSN)" onChange={(e) => setFormState({ ...formState, description: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <input required type="number" step="0.5" placeholder="New IGST Rate % (e.g. 5, 18, 40)" onChange={(e) => setFormState({ ...formState, igst_pct: e.target.value })} className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
              <input
                type="date"
                title="End date for any prior active rate on this HSN"
                placeholder="Previous Tax End Date (optional)"
                value={formState.previous_effective_to ?? ''}
                onChange={(e) => setFormState({ ...formState, previous_effective_to: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input
                required
                type="date"
                title="Start date for new rate"
                value={formState.effective_from ?? '2025-09-22'}
                onChange={(e) => setFormState({ ...formState, effective_from: e.target.value })}
                className="px-3 py-2 text-xs font-mono rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
              <input required placeholder="CBIC Notification / Legal Basis" value={formState.legal_basis ?? 'CBIC Notification 09/2025-CT(R)'} onChange={(e) => setFormState({ ...formState, legal_basis: e.target.value })} className="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </>
          )}
          <div className="md:col-span-3 flex justify-end gap-2">
            <button type="button" onClick={() => setShowForm(false)} className="px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700">Cancel</button>
            <button type="submit" disabled={busy} className="px-4 py-1.5 text-xs rounded-lg bg-[#0F2942] text-white font-medium disabled:opacity-50">{busy ? 'Saving...' : 'Save Master'}</button>
          </div>
        </form>
      )}

      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                {columns.map((c) => (
                  <th key={c} className="py-2.5 px-3.5 whitespace-nowrap capitalize">{c.replace(/_/g, ' ')}</th>
                ))}
                {masterKey === 'gst_rate_master' && (
                  <th className="py-2.5 px-3.5 whitespace-nowrap">Actions</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 text-xs">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={Math.max(1, columns.length + (masterKey === 'gst_rate_master' ? 1 : 0))} className="py-10 text-center text-slate-500">
                    {masterKey === 'product_hsn_master' && productTab === 'products'
                      ? 'No company items added yet. Click "Add Item + HSN & Tax" to add an item along with its HSN code and GST rate.'
                      : 'No master records match your filter.'}
                  </td>
                </tr>
              ) : (
                filtered.map((row, idx) => (
                  <tr key={row.id || row.hsn_code || idx} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    {columns.map((c) => (
                      <td key={c} className="py-2.5 px-3.5 font-mono text-[11px] text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {c === 'rate_status' ? (
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-sans font-semibold ${
                              String(row[c]).startsWith('Active')
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 border border-slate-200 dark:border-slate-700'
                            }`}
                          >
                            {String(row[c])}
                          </span>
                        ) : (
                          formatCell(c, row[c])
                        )}
                      </td>
                    ))}
                    {masterKey === 'gst_rate_master' && (
                      <td className="py-2.5 px-3.5 whitespace-nowrap">
                        {!row.effective_to ? (
                          <button
                            type="button"
                            onClick={() => openReviseRate(row)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 text-[11px] font-medium hover:bg-amber-100 dark:hover:bg-amber-900/50"
                          >
                            <CalendarClock className="w-3 h-3" />
                            <span>Change Rate / End Date</span>
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400">Closed {row.effective_to}</span>
                        )}
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
