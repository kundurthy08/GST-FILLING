// Hybrid Local (IndexedDB + OPFS) + Cloud (Firebase Firestore) System Vault
// Persists organization setup, credentials, and GST records across sign-outs,
// browser restarts, shared URLs, and server container resets until explicitly deleted.

import {
  auth,
  CloudWorkspaceSummary,
  getCloudWorkspaceSummary,
  loadWorkspaceSnapshotFromCloud,
  saveWorkspaceSnapshotToCloud,
} from '../firebase';

const VAULT_DB_NAME = 'gst_compliance_system_vault';
const VAULT_STORE = 'snapshots';
const PRIMARY_KEY = 'primary_db';
const OPFS_FILENAME = 'pcil_gst_vault.db';

export interface VaultSnapshotRecord {
  key: string;
  buffer: ArrayBuffer;
  savedAt: string;
  sizeBytes: number;
  organizationName?: string;
  pan?: string;
}

export interface VaultMetadata {
  savedAt: string;
  sizeBytes: number;
  cloudSyncedAt?: string;
}

let cachedOrgMeta: { organizationName?: string; pan?: string } = {};

export function setVaultOrgMeta(meta: { organizationName?: string; pan?: string }) {
  cachedOrgMeta = {
    organizationName: meta.organizationName || cachedOrgMeta.organizationName,
    pan: meta.pan || cachedOrgMeta.pan,
  };
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(VAULT_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(VAULT_STORE)) {
        db.createObjectStore(VAULT_STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB vault'));
  });
}

async function saveOpfsSnapshot(buffer: ArrayBuffer): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return;
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(OPFS_FILENAME, { create: true });
    const writable = await handle.createWritable();
    await writable.write(new Uint8Array(buffer));
    await writable.close();
  } catch {
    // OPFS may be unavailable in restricted contexts
  }
}

async function loadOpfsSnapshot(): Promise<ArrayBuffer | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(OPFS_FILENAME, { create: false });
    const file = await handle.getFile();
    if (!file || file.size < 4096) return null;
    return await file.arrayBuffer();
  } catch {
    return null;
  }
}

export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
      const already = await navigator.storage.persisted?.().catch(() => false);
      if (already) return true;
      return await navigator.storage.persist();
    }
  } catch {
    // ignore browser permission denials
  }
  return false;
}

export async function saveVaultSnapshot(
  buffer: ArrayBuffer,
  meta?: { organizationName?: string; pan?: string }
): Promise<VaultMetadata> {
  if (meta) setVaultOrgMeta(meta);
  const savedAt = new Date().toISOString();
  try {
    const db = await openVaultDb();
    const record: VaultSnapshotRecord = {
      key: PRIMARY_KEY,
      buffer,
      savedAt,
      sizeBytes: buffer.byteLength,
      organizationName: cachedOrgMeta.organizationName,
      pan: cachedOrgMeta.pan,
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(VAULT_STORE, 'readwrite');
      tx.objectStore(VAULT_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to save vault snapshot'));
    });
    db.close();
  } catch {
    // fallback to OPFS below
  }
  await saveOpfsSnapshot(buffer);
  return { savedAt, sizeBytes: buffer.byteLength };
}

export async function loadVaultSnapshot(): Promise<VaultSnapshotRecord | null> {
  try {
    const db = await openVaultDb();
    const record = await new Promise<VaultSnapshotRecord | null>((resolve, reject) => {
      const tx = db.transaction(VAULT_STORE, 'readonly');
      const req = tx.objectStore(VAULT_STORE).get(PRIMARY_KEY);
      req.onsuccess = () => resolve((req.result as VaultSnapshotRecord) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (record?.buffer && record.buffer.byteLength >= 4096) {
      return record;
    }
  } catch {
    // try OPFS fallback
  }

  const opfsBuf = await loadOpfsSnapshot();
  if (opfsBuf && opfsBuf.byteLength >= 4096) {
    return {
      key: PRIMARY_KEY,
      buffer: opfsBuf,
      savedAt: new Date().toISOString(),
      sizeBytes: opfsBuf.byteLength,
    };
  }
  return null;
}

export async function getVaultMetadata(): Promise<VaultMetadata | null> {
  const rec = await loadVaultSnapshot();
  const cloudSum = await getCloudWorkspaceSummary().catch(() => null);
  if (!rec && !cloudSum) return null;
  return {
    savedAt: rec?.savedAt || cloudSum?.updatedAtIso || new Date().toISOString(),
    sizeBytes: rec?.sizeBytes || cloudSum?.totalBytes || 0,
    cloudSyncedAt: cloudSum?.updatedAtIso,
  };
}

let inFlightSync: Promise<VaultMetadata | null> | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

export async function syncVaultFromServer(
  authToken: string | null,
  orgMeta?: { organizationName?: string; pan?: string }
): Promise<VaultMetadata | null> {
  if (typeof window === 'undefined') return null;
  if (orgMeta) setVaultOrgMeta(orgMeta);
  if (inFlightSync) return inFlightSync;

  inFlightSync = (async () => {
    try {
      const headers = new Headers();
      headers.set('X-Requested-With', 'GSTComplianceApp');
      if (authToken) {
        headers.set('Authorization', `Bearer ${authToken}`);
      }
      const res = await fetch('/api/system/snapshot', {
        method: 'GET',
        credentials: 'same-origin',
        headers,
        cache: 'no-store',
      });
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 4096) return null;

      const meta = await saveVaultSnapshot(buf, orgMeta);
      if (auth.currentUser?.emailVerified) {
        const cloudRes = await saveWorkspaceSnapshotToCloud(buf, cachedOrgMeta).catch(() => null);
        if (cloudRes) {
          meta.cloudSyncedAt = cloudRes.updatedAtIso;
        }
      }
      return meta;
    } catch {
      return null;
    } finally {
      inFlightSync = null;
    }
  })();

  return inFlightSync;
}

export function scheduleVaultSync(getToken: () => string | null, delayMs = 250): void {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncVaultFromServer(getToken());
  }, delayMs);
}

async function hydrateBufferToServer(buffer: ArrayBuffer): Promise<boolean> {
  const res = await fetch('/api/system/hydrate', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Requested-With': 'GSTComplianceApp',
    },
    body: buffer,
  });
  return res.ok;
}

export async function tryHydrateServerFromVault(): Promise<{
  restored: boolean;
  source?: 'local' | 'cloud';
  savedAt?: string;
}> {
  const snap = await loadVaultSnapshot();
  if (snap && snap.buffer && snap.buffer.byteLength >= 4096) {
    try {
      const ok = await hydrateBufferToServer(snap.buffer);
      if (ok) {
        return { restored: true, source: 'local', savedAt: snap.savedAt };
      }
    } catch {
      // fall through to cloud vault
    }
  }

  if (auth.currentUser?.emailVerified) {
    const cloud = await loadWorkspaceSnapshotFromCloud().catch(() => null);
    if (cloud && cloud.buffer.byteLength >= 4096) {
      try {
        const ok = await hydrateBufferToServer(cloud.buffer);
        if (ok) {
          await saveVaultSnapshot(cloud.buffer, {
            organizationName: cloud.summary.organizationName,
            pan: cloud.summary.pan,
          });
          return { restored: true, source: 'cloud', savedAt: cloud.summary.updatedAtIso };
        }
      } catch {
        // ignore
      }
    }
  }

  return { restored: false };
}

export async function restoreWorkspaceFromCloudNow(): Promise<{
  restored: boolean;
  summary?: CloudWorkspaceSummary;
}> {
  const cloud = await loadWorkspaceSnapshotFromCloud();
  if (!cloud || cloud.buffer.byteLength < 4096) {
    return { restored: false };
  }
  const ok = await hydrateBufferToServer(cloud.buffer);
  if (!ok) {
    return { restored: false };
  }
  await saveVaultSnapshot(cloud.buffer, {
    organizationName: cloud.summary.organizationName,
    pan: cloud.summary.pan,
  });
  return { restored: true, summary: cloud.summary };
}
