import { scheduleVaultSync, syncVaultFromServer, tryHydrateServerFromVault } from './utils/systemVault';

const SESSION_TOKEN_KEY = 'gst_compliance_session_token';

function readStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(SESSION_TOKEN_KEY) || window.sessionStorage.getItem(SESSION_TOKEN_KEY);
  } catch {
    return null;
  }
}

let authToken: string | null = readStoredToken();

export function setAuthToken(token: string | null, rememberMe = true) {
  authToken = token;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(SESSION_TOKEN_KEY);
    window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
    if (token) {
      if (rememberMe) {
        window.localStorage.setItem(SESSION_TOKEN_KEY, token);
      } else {
        window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
      }
    }
  } catch {
    // ignore storage restrictions
  }
}

export function getAuthToken(): string | null {
  if (!authToken) {
    authToken = readStoredToken();
  }
  return authToken;
}

async function probeApiGateway(): Promise<'ok' | 'html' | 'error'> {
  try {
    const res = await fetch('/api/auth/status', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Requested-With': 'GSTComplianceApp' },
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const txt = (await res.text()).trim();
    if (ct.includes('text/html') || txt.startsWith('<')) return 'html';
    if (!res.ok) return 'error';
    JSON.parse(txt);
    return 'ok';
  } catch {
    return 'error';
  }
}

function notifyGatewayAuthRequired() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('gst:gateway-auth-required'));
  }
}

async function attemptColdStartVaultRecovery(): Promise<boolean> {
  try {
    const statusRes = await fetch('/api/auth/status', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Requested-With': 'GSTComplianceApp' },
    });
    if (!statusRes.ok) return false;
    const ct = (statusRes.headers.get('content-type') || '').toLowerCase();
    const txt = (await statusRes.text()).trim();
    if (ct.includes('text/html') || txt.startsWith('<')) {
      notifyGatewayAuthRequired();
      return false;
    }
    const status = JSON.parse(txt);
    if (!status?.needsBootstrap) return false;
    const hydrated = await tryHydrateServerFromVault();
    return hydrated.restored;
  } catch {
    return false;
  }
}

export async function apiFetch<T = any>(url: string, options: RequestInit = {}, _isRetry = false): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'GSTComplianceApp');
  const activeToken = getAuthToken();
  if (activeToken) {
    headers.set('Authorization', `Bearer ${activeToken}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options, headers });

  if (
    res.status === 401 &&
    !_isRetry &&
    !url.startsWith('/api/auth/login') &&
    !url.startsWith('/api/auth/bootstrap') &&
    !url.startsWith('/api/auth/status') &&
    !url.startsWith('/api/system/')
  ) {
    const recovered = await attemptColdStartVaultRecovery();
    if (recovered) {
      return apiFetch<T>(url, options, true);
    }
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawText = await res.text();
  const trimmed = rawText.trim();
  const looksLikeHtml = contentType.includes('text/html') || trimmed.startsWith('<');

  if (looksLikeHtml) {
    if (!_isRetry) {
      await new Promise((r) => setTimeout(r, 350));
      const probe = await probeApiGateway();
      if (probe === 'ok') {
        return apiFetch<T>(url, options, true);
      }
      if (probe === 'html') {
        notifyGatewayAuthRequired();
      }
    } else {
      notifyGatewayAuthRequired();
    }
    throw new Error(
      'Your browser session with the web host expired (the proxy returned a webpage instead of data). Click "Refresh & Reconnect" at the top of the page to resume — your saved data is safe.'
    );
  }

  let parsed: any = null;
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const msg = parsed?.error || `Request failed (${res.status})`;
    throw new Error(msg);
  }

  if (trimmed && parsed === null) {
    throw new Error(
      'Received an unexpected non-JSON response from the server. Please refresh the page and try again.'
    );
  }

  const method = (options.method || 'GET').toUpperCase();
  if (
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
    !url.startsWith('/api/auth/logout') &&
    !url.startsWith('/api/system/hydrate')
  ) {
    if (
      url.startsWith('/api/import/commit') ||
      url.startsWith('/api/import/register') ||
      url.startsWith('/api/import/batches') ||
      url.startsWith('/api/sales/verify') ||
      url.startsWith('/api/purchases/verify') ||
      url.startsWith('/api/gstr2b/reconcile')
    ) {
      void syncVaultFromServer(getAuthToken());
    } else {
      scheduleVaultSync(getAuthToken, 200);
    }
  }

  return parsed as T;
}

export async function apiDownload(
  url: string,
  options: RequestInit = {},
  fallbackFilename = 'download',
  _isRetry = false
): Promise<{ blob: Blob; filename: string }> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'GSTComplianceApp');
  const activeToken = getAuthToken();
  if (activeToken) {
    headers.set('Authorization', `Bearer ${activeToken}`);
  }
  if (!(options.body instanceof FormData) && options.method === 'POST' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options, headers });
  if (res.status === 401 && !_isRetry && !url.startsWith('/api/auth/') && !url.startsWith('/api/system/')) {
    const recovered = await attemptColdStartVaultRecovery();
    if (recovered) {
      return apiDownload(url, options, fallbackFilename, true);
    }
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    if (!_isRetry) {
      await new Promise((r) => setTimeout(r, 350));
      const probe = await probeApiGateway();
      if (probe === 'ok') {
        return apiDownload(url, options, fallbackFilename, true);
      }
      if (probe === 'html') {
        notifyGatewayAuthRequired();
      }
    } else {
      notifyGatewayAuthRequired();
    }
    throw new Error(
      'Your browser session with the web host expired (the proxy returned a webpage instead of the file). Click "Refresh & Reconnect" at the top of the page to resume.'
    );
  }

  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try {
      const txt = await res.text();
      if (txt.trim().startsWith('<')) {
        notifyGatewayAuthRequired();
        msg = `Your browser session with the web host expired (HTTP ${res.status}). Click "Refresh & Reconnect" to resume.`;
      } else {
        const errData = JSON.parse(txt);
        if (errData?.error) msg = errData.error;
      }
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const disp = res.headers.get('Content-Disposition') || '';
  const match = /filename="([^"]+)"/.exec(disp);
  const filename = match ? match[1] : fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 15000);
  return { blob, filename };
}
