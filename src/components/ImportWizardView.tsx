import React, { useEffect, useRef, useState } from 'react';
import {
  UploadCloud,
  Download,
  AlertCircle,
  CheckCircle2,
  FolderOpen,
  Edit3,
  Trash2,
  RefreshCw,
  Check,
  X,
} from 'lucide-react';
import { apiFetch, apiDownload } from '../api';
import { formatINR } from '../types';
import {
  isFolderPickerSupported,
  connectWorkspaceFolder,
  getConnectedFolderName,
  listConnectedInputFiles,
  LocalFolderFile,
} from '../utils/localFolderSync';

interface ImportWizardViewProps {
  selectedGstinId: number | null;
  selectedPeriod: string;
  onSelectPeriod?: (period: string) => void;
}

const REGISTER_TYPES = [
  { key: 'sales_register', label: 'Sales Register (Outward Invoices)', shortLabel: 'Sales Register' },
  { key: 'discount_register', label: 'Discount & Credit Note Register', shortLabel: 'Discount Register' },
  { key: 'einvoice_portal', label: 'IRN Portal Submitted Details (IRP E-Invoice Export)', shortLabel: 'IRN Portal Register' },
  { key: 'eway_bills', label: 'E-Way Bill Register / Portal Waybills', shortLabel: 'E-Way Bill Register' },
  { key: 'purchase_register', label: 'Purchase Register (Inward Invoices)', shortLabel: 'Purchase Register' },
  { key: 'gstr2b', label: 'Official GSTR-2B Portal Statement (JSON / Excel)', shortLabel: 'GSTR-2B Statement' },
  { key: 'isd_services', label: 'ISD Common Input Services Register (GSTR-6 Table 3)', shortLabel: 'ISD Services' },
];

const CANONICAL_FIELDS = [
  { key: 'invoice_number', label: 'Invoice / Note / Document Number', required: true },
  { key: 'invoice_date', label: 'Invoice / Note / Document Date' },
  { key: 'document_type', label: 'Document Type (INV / CRN / DBN / CHL)' },
  { key: 'supply_type', label: 'Supply Type (B2B / Outward / Stock Transfer / Self Consumption)' },
  { key: 'customer_gstin', label: 'Customer / Buyer / To-GSTIN' },
  { key: 'supplier_gstin', label: 'Supplier / Plant / From-GSTIN (Multi-GSTIN Routing)' },
  { key: 'original_invoice_number', label: 'Original Invoice No (Discounts/Credit Notes)' },
  { key: 'party_name', label: 'Customer / Buyer / Consignee Name' },
  { key: 'place_of_supply', label: 'Place of Supply (State Code)' },
  { key: 'hsn_code', label: 'HSN / SAC Code' },
  { key: 'product_description', label: 'Product Description' },
  { key: 'quantity', label: 'Quantity' },
  { key: 'basic_value', label: 'Basic Value' },
  { key: 'discount', label: 'Invoice Discount' },
  { key: 'taxable_value', label: 'Taxable Value' },
  { key: 'gst_rate', label: 'GST Rate (%)' },
  { key: 'igst', label: 'IGST Amount' },
  { key: 'cgst', label: 'CGST Amount' },
  { key: 'sgst', label: 'SGST / UTGST Amount' },
  { key: 'cess', label: 'Cess Amount' },
  { key: 'tax_amount', label: 'Combined Tax Amount (If Not Split)' },
  { key: 'total_value', label: 'Total Invoice / Document Value (Incl. GST)' },
  { key: 'irn', label: 'E-Invoice IRN' },
  { key: 'ack_no', label: 'IRP Ack No' },
  { key: 'ack_date', label: 'IRP Ack Date' },
  { key: 'portal_status', label: 'IRN / E-Way Bill Portal Status (Active / Cancelled)' },
  { key: 'eway_bill_no', label: 'E-Way Bill No (Waybill)' },
  { key: 'eway_bill_date', label: 'E-Way Bill Date' },
  { key: 'valid_upto', label: 'E-Way Bill Valid Upto' },
  { key: 'vehicle_no', label: 'Vehicle No' },
  { key: 'transporter_name', label: 'Transporter Name' },
  { key: 'distance_km', label: 'Distance (KM)' },
  { key: 'expense_category', label: 'Expense / Discount Category' },
  { key: 'rcm_flag', label: 'RCM Applicable (Yes/No)' },
  { key: 'capital_goods_flag', label: 'Capital Goods (Yes/No)' },
];

interface ReplacingBatchInfo {
  id: number;
  batch_code: string;
  original_filename: string;
}

interface EditingProfileState {
  id: number;
  profile_name: string;
  register_type: string;
  header_row_index: number;
  worksheet_name: string;
  column_mapping: Record<string, string>;
}

export const ImportWizardView: React.FC<ImportWizardViewProps> = ({
  selectedGstinId,
  selectedPeriod,
  onSelectPeriod,
}) => {
  const [registerType, setRegisterType] = useState('sales_register');
  const [targetPeriod, setTargetPeriod] = useState(selectedPeriod);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [updateSelectedProfile, setUpdateSelectedProfile] = useState(false);
  const [profileName, setProfileName] = useState('');
  const [batches, setBatches] = useState<any[]>([]);
  const [profiles, setProfiles] = useState<any[]>([]);
  const [registerCounts, setRegisterCounts] = useState<Record<string, number> | null>(null);
  const [commitResult, setCommitResult] = useState<any>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedFolder, setConnectedFolder] = useState<string | null>(getConnectedFolderName());
  const [folderFiles, setFolderFiles] = useState<LocalFolderFile[]>([]);
  const [savedInputFiles, setSavedInputFiles] = useState<any[]>([]);

  const [replacingBatch, setReplacingBatch] = useState<ReplacingBatchInfo | null>(null);
  const [confirmClearRegister, setConfirmClearRegister] = useState(false);
  const [confirmDeleteBatchId, setConfirmDeleteBatchId] = useState<number | null>(null);
  const [confirmDeleteProfileId, setConfirmDeleteProfileId] = useState<number | null>(null);
  const [editingProfile, setEditingProfile] = useState<EditingProfileState | null>(null);

  const wizardRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const activeRegisterMeta = REGISTER_TYPES.find((r) => r.key === registerType) || REGISTER_TYPES[0];
  const activeRegisterRowCount = registerCounts?.[registerType] ?? 0;
  const activeRegisterBatchCount = batches.filter(
    (b) => b.register_type === registerType && b.return_period === selectedPeriod
  ).length;

  const loadHistory = async () => {
    try {
      const qs = selectedGstinId
        ? `?gstinId=${selectedGstinId}&period=${encodeURIComponent(selectedPeriod)}`
        : `?period=${encodeURIComponent(selectedPeriod)}`;
      const [batchRes, wsRes] = await Promise.all([
        apiFetch(`/api/import/batches${qs}`),
        apiFetch('/api/workspace-files'),
      ]);
      setBatches(batchRes.batches || []);
      setProfiles(batchRes.profiles || []);
      setRegisterCounts(batchRes.registerCounts || null);
      setSavedInputFiles(wsRes.inputFiles || []);
    } catch (err: any) {
      setError(err?.message || 'Failed to load import history.');
    }
  };

  const handleConnectFolder = async () => {
    setError(null);
    try {
      const { name } = await connectWorkspaceFolder();
      setConnectedFolder(name);
      setFolderFiles(await listConnectedInputFiles());
    } catch (err: any) {
      if (err?.name !== 'AbortError') setError(err.message);
    }
  };

  useEffect(() => {
    setTargetPeriod(selectedPeriod);
    loadHistory();
  }, [selectedGstinId, selectedPeriod]);

  const handleInspect = async (selectedFile: File, worksheet?: string) => {
    if (!selectedGstinId) {
      setError('Please select a GSTIN in the top filter bar before importing accounting registers.');
      return;
    }
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    setCommitResult(null);
    setReplacingBatch(null);
    try {
      const fd = new FormData();
      fd.append('file', selectedFile);
      fd.append('gstRegistrationId', String(selectedGstinId));
      fd.append('returnPeriod', selectedPeriod);
      if (worksheet) fd.append('worksheet', worksheet);
      const res = await apiFetch('/api/import/preview', { method: 'POST', body: fd });
      setPreview(res);
      if (selectedProfileId) {
        const prof = profiles.find((p) => String(p.id) === selectedProfileId);
        if (prof) {
          setMapping(JSON.parse(prof.column_mapping_json));
        } else {
          setMapping(res.suggestedMapping || {});
        }
      } else {
        setMapping(res.suggestedMapping || {});
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleEditBatchMapping = async (batch: any, worksheet?: string) => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    setCommitResult(null);
    setConfirmDeleteBatchId(null);
    try {
      const res = await apiFetch(`/api/import/batches/${batch.id}/preview-archived`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(worksheet ? { worksheet } : {}),
      });
      setFile(null);
      setRegisterType(batch.register_type);
      setTargetPeriod(batch.return_period || selectedPeriod);
      setPreview(res.preview);
      setMapping(res.preview?.suggestedMapping || {});
      setReplacingBatch({
        id: batch.id,
        batch_code: batch.batch_code,
        original_filename: batch.original_filename,
      });
      setTimeout(() => {
        wizardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if ((!file && !replacingBatch) || !preview || !selectedGstinId) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const fd = new FormData();
      if (file) fd.append('file', file);
      if (replacingBatch) fd.append('replaceBatchId', String(replacingBatch.id));
      fd.append('gstRegistrationId', String(selectedGstinId));
      fd.append('returnPeriod', targetPeriod);
      fd.append('registerType', registerType);
      fd.append('worksheetName', preview.selectedWorksheet);
      fd.append('headerRow', String(preview.detectedHeaderRow));
      fd.append('mapping', JSON.stringify(mapping));
      if (profileName.trim()) fd.append('saveProfileName', profileName.trim());
      if (selectedProfileId && updateSelectedProfile) {
        fd.append('updateProfileId', selectedProfileId);
      }
      const res = await apiFetch('/api/import/commit', { method: 'POST', body: fd });
      setCommitResult(res);
      setPreview(null);
      setFile(null);
      setReplacingBatch(null);
      setProfileName('');
      setUpdateSelectedProfile(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (onSelectPeriod && targetPeriod !== selectedPeriod) {
        onSelectPeriod(targetPeriod);
      }
      await loadHistory();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleMoveBatchPeriod = async (batch: any, toPeriod: string) => {
    if (!selectedGstinId) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await apiFetch('/api/import/move-period', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gstRegistrationId: selectedGstinId,
          registerType: batch.register_type,
          fromPeriod: batch.return_period,
          toPeriod,
        }),
      });
      setStatusMessage(
        `Moved ${res.movedRows} ${batch.register_type} record(s) from period ${batch.return_period} to ${toPeriod}.`
      );
      await loadHistory();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBatch = async (batchId: number) => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await apiFetch(`/api/import/batches/${batchId}`, { method: 'DELETE' });
      setConfirmDeleteBatchId(null);
      if (replacingBatch?.id === batchId) {
        setReplacingBatch(null);
        setPreview(null);
      }
      setStatusMessage(
        `Deleted import batch ${res.deletedBatchCode} and removed its imported rows. You can now upload a fresh register.`
      );
      await loadHistory();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleClearRegister = async () => {
    if (!selectedGstinId) {
      setError('Please select a GSTIN first.');
      return;
    }
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    setCommitResult(null);
    try {
      const res = await apiFetch('/api/import/register', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gstRegistrationId: selectedGstinId,
          returnPeriod: selectedPeriod,
          registerType,
        }),
      });
      setConfirmClearRegister(false);
      setPreview(null);
      setFile(null);
      setReplacingBatch(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setStatusMessage(
        `Cleared total ${activeRegisterMeta.shortLabel} for period ${selectedPeriod} (${res.deletedRows} record(s), ${res.deletedBatches} batch(es) removed). Ready to re-upload.`
      );
      await loadHistory();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleStartEditProfile = (p: any) => {
    let parsedMap: Record<string, string> = {};
    try {
      parsedMap = JSON.parse(p.column_mapping_json || '{}');
    } catch {
      parsedMap = {};
    }
    setConfirmDeleteProfileId(null);
    setEditingProfile({
      id: p.id,
      profile_name: p.profile_name || '',
      register_type: p.register_type || 'sales_register',
      header_row_index: Number(p.header_row_index || 1),
      worksheet_name: p.worksheet_name || '',
      column_mapping: parsedMap,
    });
  };

  const handleSaveProfileEdit = async () => {
    if (!editingProfile) return;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      await apiFetch(`/api/import/profiles/${editingProfile.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile_name: editingProfile.profile_name,
          register_type: editingProfile.register_type,
          header_row_index: editingProfile.header_row_index,
          worksheet_name: editingProfile.worksheet_name || null,
          column_mapping: editingProfile.column_mapping,
        }),
      });
      if (selectedProfileId === String(editingProfile.id)) {
        setMapping(editingProfile.column_mapping);
      }
      setStatusMessage(`Updated saved mapping profile "${editingProfile.profile_name}".`);
      setEditingProfile(null);
      await loadHistory();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (profileId: number) => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      await apiFetch(`/api/import/profiles/${profileId}`, { method: 'DELETE' });
      setConfirmDeleteProfileId(null);
      if (selectedProfileId === String(profileId)) {
        setSelectedProfileId('');
        setUpdateSelectedProfile(false);
      }
      if (editingProfile?.id === profileId) {
        setEditingProfile(null);
      }
      setStatusMessage('Saved mapping profile deleted.');
      await loadHistory();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
            Import Accounting Registers
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Accepts XLS, XLSX, CSV &amp; JSON. Edit saved mappings, re-map uploaded batches, or clear &amp; re-upload registers anytime before filing lock.
          </p>
        </div>
        <button
          onClick={async () => {
            setError(null);
            try {
              await apiDownload(`/api/import/sample-template/${registerType}`, {}, `Sample_${registerType}.xlsx`);
            } catch (err: any) {
              setError(err.message);
            }
          }}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Download Sample Register Template</span>
        </button>
      </div>

      {error && (
        <div className="p-3.5 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {statusMessage && (
        <div className="p-3.5 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-900 text-xs text-sky-800 dark:text-sky-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{statusMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusMessage(null)}
            className="text-sky-700 dark:text-sky-300 hover:opacity-75"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {commitResult && (
        <div className="p-4 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs space-y-1">
          <div className="flex items-center gap-2 font-semibold text-emerald-800 dark:text-emerald-300">
            <CheckCircle2 className="w-4 h-4" />
            <span>Import Batch {commitResult.batchCode} Completed</span>
          </div>
          <div className="font-mono text-slate-700 dark:text-slate-300">
            Total Rows: {commitResult.totalRows} · Imported: {commitResult.importedRows} · Quarantined/Rejected: {commitResult.rejectedRows} · Control Taxable: {formatINR(commitResult.controlTaxablePaise)} · Control Tax: {formatINR(commitResult.controlTaxPaise)}
          </div>
          {commitResult.savedInputPath && (
            <div className="text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
              Archived in server input folder: input_files/{commitResult.savedInputPath}
            </div>
          )}
          {Array.isArray(commitResult.gstinsTouched) && commitResult.gstinsTouched.length > 0 && (
            <div className="text-[11px] font-mono text-emerald-800 dark:text-emerald-300">
              GSTINs updated: {commitResult.gstinsTouched.join(', ')}
            </div>
          )}
        </div>
      )}

      {/* Workspace Folder Connection (Optional Single-Folder Workflow) */}
      <div className="p-4 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs">
            <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <FolderOpen className="w-4 h-4 text-[#0F2942] dark:text-sky-400" />
              <span>Workspace Input &amp; Output Folders (Persisted Across Logouts)</span>
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Uploaded registers are archived in <code className="font-mono">input_files/</code> and generated returns are saved in <code className="font-mono">output_files/</code> permanently across sign-outs.
              {isFolderPickerSupported() && ' In Chrome/Edge, you can also connect one local PC folder to pick files here and auto-save outputs into its output_files/ subfolder.'}
            </p>
          </div>
          {isFolderPickerSupported() && (
            <button
              type="button"
              onClick={handleConnectFolder}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-medium text-slate-800 dark:text-slate-100 shrink-0"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>{connectedFolder ? `Connected: ${connectedFolder}` : 'Connect PC Folder'}</span>
            </button>
          )}
        </div>

        {connectedFolder && (
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-2">
              Files in <span className="font-mono">{connectedFolder}</span> (click to load into wizard; exports auto-save to <span className="font-mono">{connectedFolder}/output_files/</span>):
            </div>
            {folderFiles.length === 0 ? (
              <div className="text-[11px] text-slate-500">No .xlsx, .xls, .csv, or .json files found in this folder or its input_files/ subfolder.</div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {folderFiles.map((lf) => (
                  <button
                    key={lf.subpath}
                    type="button"
                    onClick={() => {
                      setFile(lf.file);
                      handleInspect(lf.file);
                    }}
                    className="px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-mono"
                  >
                    {lf.subpath}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Upload & Register Selector */}
      <div
        ref={wizardRef}
        className="p-5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4"
      >
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">1. Register Type</label>
            <select
              value={registerType}
              onChange={(e) => {
                setRegisterType(e.target.value);
                setConfirmClearRegister(false);
              }}
              className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
            >
              {REGISTER_TYPES.map((t) => (
                <option key={t.key} value={t.key}>{t.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">2. Apply Saved Profile (Optional)</label>
            <select
              value={selectedProfileId}
              onChange={(e) => {
                const val = e.target.value;
                setSelectedProfileId(val);
                if (!val) {
                  setUpdateSelectedProfile(false);
                  if (preview?.suggestedMapping) setMapping(preview.suggestedMapping);
                  return;
                }
                const prof = profiles.find((p) => String(p.id) === val);
                if (prof) {
                  setMapping(JSON.parse(prof.column_mapping_json));
                }
              }}
              className="w-full px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
            >
              <option value="">Auto-detect columns</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>{p.profile_name} ({p.register_type})</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">3. Upload Register File</label>
            <label className="flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-dashed border-slate-400 dark:border-slate-600 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 text-xs text-slate-700 dark:text-slate-200">
              <UploadCloud className="w-4 h-4 text-[#0F2942] dark:text-sky-400" />
              <span className="truncate">{file ? file.name : 'Choose XLS / XLSX / CSV / JSON'}</span>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xls,.xlsx,.csv,.json"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    setFile(f);
                    handleInspect(f);
                  }
                }}
              />
            </label>
          </div>
        </div>

        {/* Register Status & Clear-for-Reupload Bar */}
        {selectedGstinId && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 text-xs">
            <div className="text-slate-700 dark:text-slate-300">
              <span className="font-semibold">{activeRegisterMeta.shortLabel}:</span>{' '}
              <span className="font-mono font-semibold text-slate-900 dark:text-white">{activeRegisterRowCount}</span> record(s) loaded for period{' '}
              <span className="font-mono">{selectedPeriod}</span>{' '}
              ({activeRegisterBatchCount} batch{activeRegisterBatchCount === 1 ? '' : 'es'})
            </div>
            {(activeRegisterRowCount > 0 || activeRegisterBatchCount > 0) && (
              <div className="flex items-center gap-2">
                {!confirmClearRegister ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setConfirmClearRegister(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/50 text-xs font-medium disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete Total {activeRegisterMeta.shortLabel} &amp; Re-upload</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-2 bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 rounded-md px-2.5 py-1">
                    <span className="text-[11px] font-medium text-red-800 dark:text-red-200">
                      Remove all {activeRegisterRowCount} row(s) &amp; batches?
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleClearRegister}
                      className="px-2 py-0.5 rounded bg-red-600 hover:bg-red-700 text-white text-[11px] font-semibold disabled:opacity-50"
                    >
                      Confirm Delete All
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmClearRegister(false)}
                      className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-700 dark:text-slate-300"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Column Mapping Wizard */}
        {preview && (
          <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-4">
            {replacingBatch && (
              <div className="p-3 rounded-lg bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 flex flex-wrap items-center justify-between gap-3 text-xs text-indigo-900 dark:text-indigo-200">
                <div className="flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 shrink-0" />
                  <span>
                    Editing mapping for uploaded batch <strong className="font-mono">{replacingBatch.batch_code}</strong> ({replacingBatch.original_filename}). Re-importing will atomically replace that batch&apos;s previous rows.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setReplacingBatch(null);
                    setPreview(null);
                    setFile(null);
                  }}
                  className="px-2.5 py-1 rounded border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-slate-900 text-[11px] font-medium hover:bg-indigo-100/50"
                >
                  Cancel Re-map
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="font-mono text-slate-600 dark:text-slate-300">
                Sheet: <strong>{preview.selectedWorksheet}</strong> · Detected Header Row: <strong>{preview.detectedHeaderRow}</strong> · Data Rows: <strong>{preview.totalRows}</strong> · Target Period: <strong>{targetPeriod}</strong>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-[11px] text-slate-500">Target Period:</label>
                <input
                  type="text"
                  value={targetPeriod}
                  onChange={(e) => setTargetPeriod(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="MMYYYY"
                  className="w-24 px-2 py-1 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
                {preview.worksheets.length > 1 && (file || replacingBatch) && (
                  <select
                    value={preview.selectedWorksheet}
                    onChange={(e) => {
                      const ws = e.target.value;
                      if (file) {
                        handleInspect(file, ws);
                      } else if (replacingBatch) {
                        handleEditBatchMapping(replacingBatch, ws);
                      }
                    }}
                    className="px-2.5 py-1 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    {preview.worksheets.map((ws: string) => (
                      <option key={ws} value={ws}>{ws}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {preview.detectedPeriod && preview.detectedPeriod !== targetPeriod && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900 dark:text-amber-200">
                <span>
                  Document dates inside this file belong to return period <strong className="font-mono">{preview.detectedPeriod}</strong>, while target period is <strong className="font-mono">{targetPeriod}</strong>.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setTargetPeriod(preview.detectedPeriod);
                    if (onSelectPeriod) onSelectPeriod(preview.detectedPeriod);
                  }}
                  className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold"
                >
                  Import into {preview.detectedPeriod} &amp; Switch Workspace
                </button>
              </div>
            )}

            {preview.duplicateFileWarning && !replacingBatch && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-300">
                Duplicate File Warning: This exact file checksum has already been imported for this GSTIN and return period. Duplicate invoice keys will be rejected automatically — or use &quot;Delete Total {activeRegisterMeta.shortLabel} &amp; Re-upload&quot; / &quot;Edit Mapping&quot; below to replace existing rows.
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {CANONICAL_FIELDS.map((field) => (
                <div key={field.key} className="flex flex-col gap-1">
                  <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                    {field.label} {field.required ? '*' : ''}
                  </label>
                  <select
                    value={mapping[field.key] || ''}
                    onChange={(e) => setMapping({ ...mapping, [field.key]: e.target.value })}
                    className="px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="">-- Unmapped --</option>
                    {preview.headers.map((h: string) => (
                      <option key={h} value={h}>{h}</option>
                    ))}
                    {mapping[field.key] && !preview.headers.includes(mapping[field.key]) && (
                      <option value={mapping[field.key]}>{mapping[field.key]} (saved)</option>
                    )}
                  </select>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-200 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  value={profileName}
                  onChange={(e) => setProfileName(e.target.value)}
                  placeholder="Save mapping profile as (e.g. PCIL SAP Sales Format)"
                  className="w-72 px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
                {selectedProfileId && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={updateSelectedProfile}
                      onChange={(e) => setUpdateSelectedProfile(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-700"
                    />
                    <span>Update selected saved profile</span>
                  </label>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPreview(null);
                    setFile(null);
                    setReplacingBatch(null);
                    if (fileInputRef.current) fileInputRef.current.value = '';
                  }}
                  className="px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  onClick={handleCommit}
                  disabled={busy}
                  className="px-4 py-2 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium disabled:opacity-50"
                >
                  {busy
                    ? 'Importing & Hashing...'
                    : replacingBatch
                      ? `Re-import Batch with Updated Mapping (${preview.totalRows} rows)`
                      : `Commit ${preview.totalRows} Source Rows`}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Saved Mapping Profiles (Edit / Delete) */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
            Saved Column Mapping Profiles
          </h3>
          <span className="text-[11px] font-mono text-slate-500">{profiles.length} saved profile(s)</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-2.5 px-3.5">Profile Name</th>
                <th className="py-2.5 px-3.5">Register Type</th>
                <th className="py-2.5 px-3.5">Worksheet</th>
                <th className="py-2.5 px-3.5 text-right">Header Row</th>
                <th className="py-2.5 px-3.5 text-right">Mapped Columns</th>
                <th className="py-2.5 px-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {profiles.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500">
                    No saved mapping profiles yet. Save one from the mapping wizard above when importing a register.
                  </td>
                </tr>
              ) : (
                profiles.map((p) => {
                  let mappedCount = 0;
                  try {
                    mappedCount = Object.values(JSON.parse(p.column_mapping_json || '{}')).filter(Boolean).length;
                  } catch {
                    mappedCount = 0;
                  }
                  const isEditingThis = editingProfile?.id === p.id;
                  return (
                    <React.Fragment key={p.id}>
                      <tr className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                        <td className="py-2.5 px-3.5 font-medium text-slate-900 dark:text-white">{p.profile_name}</td>
                        <td className="py-2.5 px-3.5 font-mono text-[11px]">{p.register_type}</td>
                        <td className="py-2.5 px-3.5 text-slate-600 dark:text-slate-400">{p.worksheet_name || 'Auto'}</td>
                        <td className="py-2.5 px-3.5 text-right font-mono">{p.header_row_index || 1}</td>
                        <td className="py-2.5 px-3.5 text-right font-mono">{mappedCount}</td>
                        <td className="py-2.5 px-3.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => (isEditingThis ? setEditingProfile(null) : handleStartEditProfile(p))}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>{isEditingThis ? 'Close' : 'Edit'}</span>
                            </button>
                            {confirmDeleteProfileId === p.id ? (
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => handleDeleteProfile(p.id)}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-red-600 hover:bg-red-700 text-white text-[11px] font-medium"
                                >
                                  <Check className="w-3 h-3" />
                                  <span>Confirm</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setConfirmDeleteProfileId(null)}
                                  className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px]"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmDeleteProfileId(p.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/50 text-[11px] font-medium"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isEditingThis && editingProfile && (
                        <tr className="bg-slate-50/90 dark:bg-slate-800/40">
                          <td colSpan={6} className="p-4 space-y-4">
                            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                              <div>
                                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                                  Profile Name
                                </label>
                                <input
                                  type="text"
                                  value={editingProfile.profile_name}
                                  onChange={(e) =>
                                    setEditingProfile({ ...editingProfile, profile_name: e.target.value })
                                  }
                                  className="w-full px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                                  Register Type
                                </label>
                                <select
                                  value={editingProfile.register_type}
                                  onChange={(e) =>
                                    setEditingProfile({ ...editingProfile, register_type: e.target.value })
                                  }
                                  className="w-full px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                                >
                                  {REGISTER_TYPES.map((t) => (
                                    <option key={t.key} value={t.key}>{t.label}</option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                                  Worksheet Name
                                </label>
                                <input
                                  type="text"
                                  value={editingProfile.worksheet_name}
                                  onChange={(e) =>
                                    setEditingProfile({ ...editingProfile, worksheet_name: e.target.value })
                                  }
                                  placeholder="Optional"
                                  className="w-full px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                                  Header Row Index
                                </label>
                                <input
                                  type="number"
                                  min={1}
                                  value={editingProfile.header_row_index}
                                  onChange={(e) =>
                                    setEditingProfile({
                                      ...editingProfile,
                                      header_row_index: Math.max(1, Number(e.target.value) || 1),
                                    })
                                  }
                                  className="w-full px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                                />
                              </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                              {CANONICAL_FIELDS.map((field) => (
                                <div key={field.key} className="flex flex-col gap-1">
                                  <label className="text-[11px] text-slate-600 dark:text-slate-400">
                                    {field.label}
                                  </label>
                                  <input
                                    type="text"
                                    value={editingProfile.column_mapping[field.key] || ''}
                                    onChange={(e) =>
                                      setEditingProfile({
                                        ...editingProfile,
                                        column_mapping: {
                                          ...editingProfile.column_mapping,
                                          [field.key]: e.target.value,
                                        },
                                      })
                                    }
                                    placeholder="Source header column name"
                                    className="px-2.5 py-1 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
                                  />
                                </div>
                              ))}
                            </div>

                            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                              <button
                                type="button"
                                onClick={() => setEditingProfile(null)}
                                className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={handleSaveProfileEdit}
                                className="px-3.5 py-1.5 rounded bg-[#0F2942] hover:bg-[#163A5F] text-white text-xs font-medium disabled:opacity-50"
                              >
                                Save Profile Changes
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Immutable Import Batch History */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Immutable Import Batches &amp; Control Totals</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-2.5 px-3.5">Batch Code</th>
                <th className="py-2.5 px-3.5">Period</th>
                <th className="py-2.5 px-3.5">Register</th>
                <th className="py-2.5 px-3.5">Original Filename</th>
                <th className="py-2.5 px-3.5 text-right">Total / OK / Rej</th>
                <th className="py-2.5 px-3.5 text-right">Control Taxable</th>
                <th className="py-2.5 px-3.5 text-right">Control Tax</th>
                <th className="py-2.5 px-3.5">Imported At</th>
                <th className="py-2.5 px-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {batches.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-slate-500">No import batches recorded yet.</td>
                </tr>
              ) : (
                batches.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-3.5 font-mono font-medium">{b.batch_code}</td>
                    <td className="py-2.5 px-3.5 font-mono">
                      <span>{b.return_period}</span>
                      {b.return_period !== selectedPeriod && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleMoveBatchPeriod(b, selectedPeriod)}
                          title={`Move all ${b.register_type} rows in ${b.return_period} to active period ${selectedPeriod}`}
                          className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 text-[10px] font-sans font-medium hover:bg-amber-200"
                        >
                          Move → {selectedPeriod}
                        </button>
                      )}
                    </td>
                    <td className="py-2.5 px-3.5">{b.register_type}</td>
                    <td className="py-2.5 px-3.5 truncate max-w-[220px]">{b.original_filename}</td>
                    <td className="py-2.5 px-3.5 text-right font-mono tabular-nums">
                      {b.total_rows} / {b.imported_rows} / {b.rejected_rows}
                    </td>
                    <td className="py-2.5 px-3.5 text-right font-mono tabular-nums">{formatINR(b.control_taxable_paise)}</td>
                    <td className="py-2.5 px-3.5 text-right font-mono tabular-nums">{formatINR(b.control_tax_paise)}</td>
                    <td className="py-2.5 px-3.5 font-mono text-[11px] text-slate-500">{b.imported_at}</td>
                    <td className="py-2.5 px-3.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleEditBatchMapping(b)}
                          title="Open archived file in Column Mapping Wizard and re-import"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                        >
                          <Edit3 className="w-3 h-3" />
                          <span>Edit Mapping</span>
                        </button>
                        {confirmDeleteBatchId === b.id ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleDeleteBatch(b.id)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded bg-red-600 hover:bg-red-700 text-white text-[11px] font-medium disabled:opacity-50"
                            >
                              <Check className="w-3 h-3" />
                              <span>Confirm</span>
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirmDeleteBatchId(null)}
                              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px]"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmDeleteBatchId(b.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/50 text-[11px] font-medium disabled:opacity-50"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Delete</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Persisted Input Files Folder Archive */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Saved Input Files Folder (input_files/)</h3>
          <span className="text-[11px] font-mono text-slate-500">{savedInputFiles.length} file(s) retained</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                <th className="py-2 px-3.5">Folder Path (GSTIN / Period / File)</th>
                <th className="py-2 px-3.5 text-right">Size</th>
                <th className="py-2 px-3.5">Saved At</th>
                <th className="py-2 px-3.5 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {savedInputFiles.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-6 text-center text-slate-500">No uploaded input files archived yet.</td>
                </tr>
              ) : (
                savedInputFiles.slice(0, 20).map((f) => (
                  <tr key={f.relativePath}>
                    <td className="py-2 px-3.5 font-mono text-[11px]">input_files/{f.relativePath}</td>
                    <td className="py-2 px-3.5 text-right font-mono">{(f.sizeBytes / 1024).toFixed(1)} KB</td>
                    <td className="py-2 px-3.5 font-mono text-[11px] text-slate-500">{f.modifiedAt.slice(0, 19).replace('T', ' ')}</td>
                    <td className="py-2 px-3.5 text-right">
                      <button
                        onClick={async () => {
                          setError(null);
                          try {
                            await apiDownload(
                              `/api/workspace-files/download?folder=input_files&path=${encodeURIComponent(f.relativePath)}`,
                              {},
                              f.filename
                            );
                          } catch (err: any) {
                            setError(err.message);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-[11px] font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Download className="w-3 h-3" />
                        <span>Download</span>
                      </button>
                    </td>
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
