// Local System Vault (IndexedDB) — Keeps the organization's SQLite database snapshot
// synced on the user's computer/device across sign-outs, browser closes, and server restarts
// until the user explicitly removes/uninstalls the application or clears site storage.

const VAULT_DB_NAME = 'gst_compliance_system_vault';
const VAULT_STORE = 'snapshots';
const PRIMARY_KEY = 'primary_db';

export interface VaultSnapshotRecord {
  key: string;
  buffer: ArrayBuffer;
  savedAt: string;
  sizeBytes: number;
}

export interface VaultMetadata {
  savedAt: string;
  sizeBytes: number;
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

export async function saveVaultSnapshot(buffer: ArrayBuffer): Promise<VaultMetadata> {
  const db = await openVaultDb();
  const savedAt = new Date().toISOString();
  const record: VaultSnapshotRecord = {
    key: PRIMARY_KEY,
    buffer,
    savedAt,
    sizeBytes: buffer.byteLength,
  };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(VAULT_STORE, 'readwrite');
    tx.objectStore(VAULT_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Failed to save vault snapshot'));
  });
  db.close();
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
    return record;
  } catch {
    return null;
  }
}

export async function getVaultMetadata(): Promise<VaultMetadata | null> {
  const rec = await loadVaultSnapshot();
  if (!rec) return null;
  return { savedAt: rec.savedAt, sizeBytes: rec.sizeBytes };
}

let inFlightSync: Promise<VaultMetadata | null> | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

export async function syncVaultFromServer(authToken: string | null): Promise<VaultMetadata | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') return null;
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
      return await saveVaultSnapshot(buf);
    } catch {
      return null;
    } finally {
      inFlightSync = null;
    }
  })();

  return inFlightSync;
}

export function scheduleVaultSync(getToken: () => string | null, delayMs = 400): void {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncVaultFromServer(getToken());
  }, delayMs);
}

export async function tryHydrateServerFromVault(): Promise<{ restored: boolean; savedAt?: string }> {
  const snap = await loadVaultSnapshot();
  if (!snap || !snap.buffer || snap.buffer.byteLength < 4096) {
    return { restored: false };
  }
  try {
    const res = await fetch('/api/system/hydrate', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Requested-With': 'GSTComplianceApp',
      },
      body: snap.buffer,
    });
    if (!res.ok) {
      return { restored: false };
    }
    return { restored: true, savedAt: snap.savedAt };
  } catch {
    return { restored: false };
  }
}
