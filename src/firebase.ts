import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as firebaseSignOut,
  onAuthStateChanged,
  User,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  collection,
  query,
  where,
  limit,
  writeBatch,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firebase Firestore client appears offline. Verify firebase-applet-config.json.');
    }
  }
}
void testConnection();

export function subscribeFirebaseAuth(cb: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, cb);
}

export async function signInWithGoogleCloud(): Promise<User> {
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutGoogleCloud(): Promise<void> {
  await firebaseSignOut(auth);
}

async function compressBuffer(buffer: ArrayBuffer): Promise<{ bytes: Uint8Array; compression: 'gzip' | 'none' }> {
  if (typeof CompressionStream !== 'undefined') {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.write(new Uint8Array(buffer));
    await writer.close();
    const out = await new Response(cs.readable).arrayBuffer();
    return { bytes: new Uint8Array(out), compression: 'gzip' };
  }
  return { bytes: new Uint8Array(buffer), compression: 'none' };
}

async function decompressBuffer(bytes: Uint8Array, compression: 'gzip' | 'none'): Promise<ArrayBuffer> {
  if (compression === 'gzip' && typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    await writer.write(new Uint8Array(bytes));
    await writer.close();
    return await new Response(ds.readable).arrayBuffer();
  }
  return bytes.slice().buffer;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface CloudWorkspaceSummary {
  organizationName: string;
  pan: string;
  snapshotVersion: number;
  totalBytes: number;
  totalChunks: number;
  dbSha256: string;
  updatedAtIso: string;
}

const CHUNK_CHAR_LIMIT = 550000;

export async function getCloudWorkspaceSummary(): Promise<CloudWorkspaceSummary | null> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return null;
  const path = `userWorkspaces/${user.uid}`;
  try {
    const snap = await getDoc(doc(db, 'userWorkspaces', user.uid));
    if (!snap.exists()) return null;
    const d = snap.data() as any;
    const updatedAtIso =
      d.updatedAt instanceof Timestamp
        ? d.updatedAt.toDate().toISOString()
        : new Date().toISOString();
    return {
      organizationName: String(d.organizationName || 'Organization'),
      pan: String(d.pan || 'UNKNOWN000'),
      snapshotVersion: Number(d.snapshotVersion || 1),
      totalBytes: Number(d.totalBytes || 0),
      totalChunks: Number(d.totalChunks || 0),
      dbSha256: String(d.dbSha256 || ''),
      updatedAtIso,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function saveWorkspaceSnapshotToCloud(
  buffer: ArrayBuffer,
  meta: { organizationName?: string; pan?: string }
): Promise<CloudWorkspaceSummary | null> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return null;
  if (buffer.byteLength < 4096) return null;

  const dbSha256 = await sha256Hex(buffer);
  const wsRef = doc(db, 'userWorkspaces', user.uid);
  const wsPath = `userWorkspaces/${user.uid}`;

  let existingData: any = null;
  try {
    const existingSnap = await getDoc(wsRef);
    if (existingSnap.exists()) {
      existingData = existingSnap.data();
      if (existingData?.dbSha256 === dbSha256) {
        return {
          organizationName: String(existingData.organizationName || 'Organization'),
          pan: String(existingData.pan || 'PAN000000A'),
          snapshotVersion: Number(existingData.snapshotVersion || 1),
          totalBytes: Number(existingData.totalBytes || buffer.byteLength),
          totalChunks: Number(existingData.totalChunks || 1),
          dbSha256,
          updatedAtIso:
            existingData.updatedAt instanceof Timestamp
              ? existingData.updatedAt.toDate().toISOString()
              : new Date().toISOString(),
        };
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, wsPath);
  }

  const { bytes, compression } = await compressBuffer(buffer);
  const b64 = uint8ToBase64(bytes);
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK_CHAR_LIMIT) {
    chunks.push(b64.slice(i, i + CHUNK_CHAR_LIMIT));
  }
  if (chunks.length === 0 || chunks.length > 50) {
    return null;
  }

  const nextVersion = existingData ? Number(existingData.snapshotVersion || 0) + 1 : 1;
  const cleanOrg = String(meta.organizationName || existingData?.organizationName || 'GST Organization')
    .trim()
    .slice(0, 200) || 'GST Organization';
  const rawPan = String(meta.pan || existingData?.pan || 'AAACP0000A')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const cleanPan = rawPan.length === 10 ? rawPan : 'AAACP0000A';

  const existingChunksSnap = await getDocs(
    query(collection(db, 'userWorkspaces', user.uid, 'vaultChunks'), where('ownerId', '==', user.uid), limit(50))
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${wsPath}/vaultChunks`));

  const existingChunksById = new Map<string, any>();
  existingChunksSnap.docs.forEach((d) => existingChunksById.set(d.id, d.data()));

  const batch = writeBatch(db);
  const nowTs = serverTimestamp();

  if (existingData) {
    batch.update(wsRef, {
      ownerId: user.uid,
      organizationName: cleanOrg,
      pan: cleanPan,
      snapshotVersion: nextVersion,
      totalChunks: chunks.length,
      totalBytes: buffer.byteLength,
      dbSha256,
      compression,
      status: 'active',
      createdAt: existingData.createdAt,
      updatedAt: nowTs,
    });
  } else {
    batch.set(wsRef, {
      ownerId: user.uid,
      organizationName: cleanOrg,
      pan: cleanPan,
      snapshotVersion: nextVersion,
      totalChunks: chunks.length,
      totalBytes: buffer.byteLength,
      dbSha256,
      compression,
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
    });
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunkId = `chunk_${i}`;
    const cRef = doc(db, 'userWorkspaces', user.uid, 'vaultChunks', chunkId);
    const prevChunk = existingChunksById.get(chunkId);
    if (prevChunk) {
      batch.update(cRef, {
        ownerId: user.uid,
        workspaceId: user.uid,
        snapshotVersion: nextVersion,
        chunkIndex: i,
        totalChunks: chunks.length,
        data: chunks[i],
        createdAt: prevChunk.createdAt,
        updatedAt: nowTs,
      });
    } else {
      batch.set(cRef, {
        ownerId: user.uid,
        workspaceId: user.uid,
        snapshotVersion: nextVersion,
        chunkIndex: i,
        totalChunks: chunks.length,
        data: chunks[i],
        createdAt: nowTs,
        updatedAt: nowTs,
      });
    }
  }

  for (const oldDoc of existingChunksSnap.docs) {
    const idx = Number(oldDoc.data()?.chunkIndex ?? -1);
    if (idx < 0 || idx >= chunks.length) {
      batch.delete(oldDoc.ref);
    }
  }

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, wsPath);
  }

  return {
    organizationName: cleanOrg,
    pan: cleanPan,
    snapshotVersion: nextVersion,
    totalBytes: buffer.byteLength,
    totalChunks: chunks.length,
    dbSha256,
    updatedAtIso: new Date().toISOString(),
  };
}

export async function loadWorkspaceSnapshotFromCloud(): Promise<{
  buffer: ArrayBuffer;
  summary: CloudWorkspaceSummary;
} | null> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return null;

  const wsPath = `userWorkspaces/${user.uid}`;
  let wsData: any = null;
  try {
    const snap = await getDoc(doc(db, 'userWorkspaces', user.uid));
    if (!snap.exists()) return null;
    wsData = snap.data();
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, wsPath);
  }

  const chunkDocs = await getDocs(
    query(
      collection(db, 'userWorkspaces', user.uid, 'vaultChunks'),
      where('ownerId', '==', user.uid),
      where('workspaceId', '==', user.uid),
      limit(50)
    )
  ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${wsPath}/vaultChunks`));

  const parts = chunkDocs.docs
    .map((d) => d.data() as any)
    .filter((c) => Number(c.snapshotVersion) === Number(wsData.snapshotVersion))
    .sort((a, b) => Number(a.chunkIndex) - Number(b.chunkIndex));

  if (parts.length === 0 || parts.length !== Number(wsData.totalChunks)) {
    return null;
  }

  const joined = parts.map((p) => String(p.data || '')).join('');
  const compressedBytes = base64ToUint8(joined);
  const rawBuffer = await decompressBuffer(compressedBytes, wsData.compression === 'none' ? 'none' : 'gzip');

  return {
    buffer: rawBuffer,
    summary: {
      organizationName: String(wsData.organizationName || 'Organization'),
      pan: String(wsData.pan || 'AAACP0000A'),
      snapshotVersion: Number(wsData.snapshotVersion || 1),
      totalBytes: Number(wsData.totalBytes || rawBuffer.byteLength),
      totalChunks: Number(wsData.totalChunks || parts.length),
      dbSha256: String(wsData.dbSha256 || ''),
      updatedAtIso:
        wsData.updatedAt instanceof Timestamp
          ? wsData.updatedAt.toDate().toISOString()
          : new Date().toISOString(),
    },
  };
}
