import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import multer from 'multer';
import ExcelJS from 'exceljs';
import {
  getDb,
  hashPassword,
  verifyPassword,
  logAuditEvent,
  exportDatabaseSnapshot,
  hydrateDatabaseFromBuffer,
  BACKUPS_DIR,
  UPLOADS_DIR,
  EXPORTS_DIR,
  DB_PATH,
  DATA_ROOT,
} from './server/db.ts';
import {
  validateGstin,
  INDIAN_STATES,
  normalizeInvoiceNumber,
  buildPartyKeys,
  getPrimaryPartyKey,
  resolveSupplyClassification,
} from './server/engines/gstUtils.ts';
import { loadSyntheticPilotData, removeSyntheticPilotData } from './server/engines/pilotFixtures.ts';
import {
  inspectUploadedFile,
  commitRegisterImport,
  deleteImportBatch,
  clearRegisterForPeriod,
  findArchivedBatchFile,
  getRegisterRowCounts,
  updateMappingProfile,
  deleteMappingProfile,
  moveRegisterPeriod,
} from './server/engines/importEngine.ts';
import {
  runSalesVerification,
  runPurchaseVerification,
  runGstr2bReconciliation,
  runIrnAndEwayBillVerification,
  prepareGstr1Return,
  prepareGstr3bReturn,
  runMandatoryCrossVerification,
  getIsdWorkspaceData,
  saveIsdTurnoverRatios,
  recordIsdInwardService,
  deleteIsdInwardService,
  runIsdRule39Distribution,
  getFinancialYearFromPeriod,
} from './server/engines/complianceEngine.ts';
import {
  REPORT_CATALOG,
  generateExportArtifact,
  generateAllGstinGstr1ExcelFiles,
  buildGstr1AllZipBuffer,
  createBackupArchive,
  previewBackupArchive,
  restoreBackupArchive,
} from './server/engines/exportAndBackupEngine.ts';

const PORT = Number(process.env.PORT) || 3000;
const _fallbackSecret = crypto.randomBytes(32).toString('hex');
function getSessionSecret(): string {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  return _fallbackSecret;
}
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

interface AuthenticatedContext {
  userId: number;
  username: string;
  roleCode: string;
  fullName: string;
  tokenHash: string;
  permissions: any;
}

function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createPersistentSession(userId: number, rememberMe = true): { token: string; maxAgeMs: number } {
  const db = getDb();
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(token);
  const maxAgeDays = rememberMe ? 180 : 1;
  const maxAgeMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const expiresAt = new Date(Date.now() + maxAgeMs).toISOString().replace('T', ' ').slice(0, 19);

  db.prepare(
    `INSERT INTO auth_sessions (user_id, token_hash, remember_me, expires_at)
     VALUES (?, ?, ?, ?)`
  ).run(userId, tokenHash, rememberMe ? 1 : 0, expiresAt);

  return { token, maxAgeMs };
}

function parseCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

function isRequestHttps(req: express.Request): boolean {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || xfProto === 'https';
}

function setSessionCookie(req: express.Request, res: express.Response, token: string, maxAgeMs: number) {
  const isHttps = isRequestHttps(req);
  const maxAgeSec = Math.max(60, Math.floor(maxAgeMs / 1000));
  if (isHttps) {
    // Emit Partitioned (CHIPS) cookie directly for iframe & cross-session persistence
    res.append(
      'Set-Cookie',
      `gst_session=${encodeURIComponent(token)}; Max-Age=${maxAgeSec}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`
    );
  } else {
    res.cookie('gst_session', token, {
      httpOnly: true,
      path: '/',
      maxAge: maxAgeMs,
      sameSite: 'lax',
      secure: false,
    });
  }
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  const isHttps = isRequestHttps(req);
  if (isHttps) {
    res.append(
      'Set-Cookie',
      'gst_session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned'
    );
  } else {
    res.clearCookie('gst_session', { path: '/', sameSite: 'lax', secure: false });
  }
}

function extractRequestToken(req: express.Request): { token: string | null; viaCookieOnly: boolean } {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (bearerToken) return { token: bearerToken, viaCookieOnly: false };
  const cookieToken = parseCookie(req.headers.cookie, 'gst_session');
  return { token: cookieToken, viaCookieOnly: Boolean(cookieToken) };
}

function isSameOriginOrCustomHeader(req: express.Request): boolean {
  if (req.headers['x-requested-with'] === 'GSTComplianceApp') return true;
  const origin = req.headers.origin;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (origin && host) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return false;
}

function getAuthenticatedUser(req: express.Request): AuthenticatedContext | null {
  const { token } = extractRequestToken(req);
  if (!token) return null;
  const db = getDb();
  const tokenHash = hashSessionToken(token);
  const row = db
    .prepare(
      `SELECT s.id as session_id, s.expires_at,
              u.id, u.username, u.full_name, u.role_code, r.role_name, u.is_active,
              r.can_import, r.can_prepare, r.can_review, r.can_approve, r.can_export, r.can_admin
       FROM auth_sessions s
       JOIN users u ON u.id = s.user_id
       JOIN user_roles r ON r.role_code = u.role_code
       WHERE s.token_hash = ?
         AND s.revoked_at IS NULL
         AND u.is_active = 1
         AND datetime(s.expires_at) > datetime('now')`
    )
    .get(tokenHash) as any;
  if (!row) return null;
  // Touch last_seen_at opportunistically (and keep secret helper referenced cleanly)
  void getSessionSecret();
  return {
    userId: row.id,
    username: row.username,
    roleCode: row.role_code,
    fullName: row.full_name,
    tokenHash,
    permissions: row,
  };
}

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const { viaCookieOnly } = extractRequestToken(req);
  if (viaCookieOnly && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isSameOriginOrCustomHeader(req)) {
    res.status(403).json({ error: 'Cross-origin cookie mutation blocked.' });
    return;
  }
  const user = getAuthenticatedUser(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  (req as any).user = user;
  next();
}

function requirePerm(perm: 'can_import' | 'can_prepare' | 'can_review' | 'can_approve' | 'can_export' | 'can_admin') {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const user = (req as any).user;
    if (!user?.permissions?.[perm]) {
      res.status(403).json({ error: `Access denied: role '${user?.roleCode}' does not hold '${perm}' privilege.` });
      return;
    }
    next();
  };
}

async function startServer() {
  getDb(); // Initialize SQLite schema & migrations on startup
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10mb' }));

  // --- Auth & First-Run Bootstrap ---
  app.get('/api/auth/status', (_req, res) => {
    const db = getDb();
    const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    const companyCount = (db.prepare('SELECT COUNT(*) as c FROM companies').get() as { c: number }).c;
    const pilotRow = db.prepare("SELECT id FROM companies WHERE pan = 'AAACP4829K'").get();
    res.json({
      needsBootstrap: userCount === 0,
      hasCompany: companyCount > 0,
      hasPilotData: Boolean(pilotRow),
      dataRoot: DATA_ROOT,
      envPasscodeConfigured: Boolean(process.env.PCIL_ADMIN_PASSCODE),
    });
  });

  app.post('/api/auth/bootstrap', (req, res) => {
    const db = getDb();
    const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    if (userCount > 0) {
      res.status(409).json({ error: 'Administrator account already exists. Please sign in.' });
      return;
    }
    const { organizationName, pan, industry, username, fullName, password, email, loadPilot, rememberMe } = req.body || {};
    if (!organizationName || !pan || String(pan).trim().length !== 10) {
      res.status(400).json({ error: 'Organization Legal Name and a 10-character PAN are required.' });
      return;
    }
    if (!username || !fullName || !password || String(password).length < 6) {
      res.status(400).json({ error: 'Username, full name, and a password of at least 6 characters are required.' });
      return;
    }

    const adminHash = hashPassword(String(password));
    const result = db
      .prepare(
        `INSERT INTO users (username, full_name, email, password_hash, role_code, allowed_gstin_ids)
         VALUES (?, ?, ?, ?, 'ADMIN', 'ALL')`
      )
      .run(String(username).trim(), String(fullName).trim(), email ? String(email).trim() : null, adminHash);
    const userId = Number(result.lastInsertRowid);

    db.prepare(
      `INSERT INTO companies (legal_name, trade_name, pan, industry)
       VALUES (?, ?, ?, ?)`
    ).run(
      String(organizationName).trim(),
      String(organizationName).trim(),
      String(pan).trim().toUpperCase(),
      industry ? String(industry).trim() : 'General Business'
    );

    logAuditEvent(userId, String(username).trim(), 'BOOTSTRAP_ADMIN', 'users', userId, null, {
      role: 'ADMIN',
      organizationName: String(organizationName).trim(),
    });

    if (loadPilot) {
      loadSyntheticPilotData(userId, String(username).trim());
    }

    const { token, maxAgeMs } = createPersistentSession(userId, rememberMe !== false);

    const userRow = db
      .prepare(
        `SELECT u.id, u.username, u.full_name, u.role_code, r.role_name, r.can_import, r.can_prepare, r.can_review, r.can_approve, r.can_export, r.can_admin
         FROM users u JOIN user_roles r ON r.role_code = u.role_code WHERE u.id = ?`
      )
      .get(userId);

    setSessionCookie(req, res, token, maxAgeMs);
    res.json({ token, user: userRow });
  });

  app.post('/api/auth/login', (req, res) => {
    const { username, password, rememberMe } = req.body || {};
    if (!username || !password) {
      res.status(400).json({ error: 'Username and password are required.' });
      return;
    }
    const db = getDb();
    const user = db
      .prepare(
        `SELECT u.*, r.role_name, r.can_import, r.can_prepare, r.can_review, r.can_approve, r.can_export, r.can_admin
         FROM users u JOIN user_roles r ON r.role_code = u.role_code
         WHERE u.username = ? AND u.is_active = 1`
      )
      .get(String(username).trim()) as any;

    const envPasscode = process.env.PCIL_ADMIN_PASSCODE;
    const isEnvAdminLogin = Boolean(envPasscode && user?.role_code === 'ADMIN' && password === envPasscode);

    if (!user || (!isEnvAdminLogin && !verifyPassword(String(password), user.password_hash))) {
      res.status(401).json({ error: 'Invalid credentials or inactive account.' });
      return;
    }

    db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
    logAuditEvent(user.id, user.username, 'USER_LOGIN', 'users', user.id);

    const { token, maxAgeMs } = createPersistentSession(user.id, rememberMe !== false);

    const { password_hash: _omit, ...safeUser } = user;
    setSessionCookie(req, res, token, maxAgeMs);
    res.json({ token, user: safeUser });
  });

  app.post('/api/auth/logout', (req, res) => {
    const { token } = extractRequestToken(req);
    if (token) {
      const db = getDb();
      db.prepare("UPDATE auth_sessions SET revoked_at = datetime('now') WHERE token_hash = ?").run(hashSessionToken(token));
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: (req as any).user.permissions });
  });

  // --- System Vault Snapshot & Auto-Hydrate (Persists across Sign-Out & Server Restarts) ---
  app.get('/api/system/snapshot', requireAuth, (_req, res) => {
    try {
      const buf = exportDatabaseSnapshot();
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buf);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to capture database snapshot.' });
    }
  });

  app.post(
    '/api/system/hydrate',
    express.raw({ type: 'application/octet-stream', limit: '50mb' }),
    (req, res) => {
      if (!isSameOriginOrCustomHeader(req)) {
        res.status(403).json({ error: 'Cross-origin vault hydration rejected.' });
        return;
      }
      const db = getDb();
      const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
      if (userCount > 0) {
        const authUser = getAuthenticatedUser(req);
        if (!authUser?.permissions?.can_admin) {
          res.status(409).json({ error: 'Workspace is already initialized. Sign in as administrator to restore.' });
          return;
        }
      }
      try {
        const bodyBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
        const restored = hydrateDatabaseFromBuffer(bodyBuf);
        res.json({ ok: true, restored });
      } catch (err: any) {
        res.status(400).json({ error: err.message || 'Invalid database snapshot.' });
      }
    }
  );

  // --- Context & Pilot Fixture Loader ---
  app.get('/api/context', requireAuth, (_req, res) => {
    const db = getDb();
    const companies = db.prepare('SELECT * FROM companies ORDER BY id').all();
    const gstins = db.prepare('SELECT * FROM gst_registrations ORDER BY state_code, gstin').all();
    const branches = db.prepare('SELECT * FROM branches ORDER BY id').all();
    const returnPeriods = db.prepare('SELECT * FROM return_periods ORDER BY return_period DESC').all();
    res.json({ companies, gstins, branches, returnPeriods, indianStates: INDIAN_STATES });
  });

  app.post('/api/pilot/load', requireAuth, requirePerm('can_admin'), (req, res) => {
    const u = (req as any).user;
    const result = loadSyntheticPilotData(u.userId, u.username);
    res.json(result);
  });

  app.post('/api/pilot/remove', requireAuth, requirePerm('can_admin'), (req, res) => {
    const u = (req as any).user;
    const result = removeSyntheticPilotData(u.userId, u.username);
    res.json(result);
  });

  // --- Dashboard Metrics (All 24 KPIs + GSTIN Filing Status + Monthly Trends) ---
  app.get('/api/dashboard', requireAuth, (req, res) => {
    const db = getDb();
    const gstinIdParam = req.query.gstinId ? Number(req.query.gstinId) : null;
    const period = req.query.period ? String(req.query.period) : '102026';

    const whereGstin = gstinIdParam ? 'AND gst_registration_id = ?' : '';
    const args = gstinIdParam ? [period, gstinIdParam] : [period];

    const salesAgg = db
      .prepare(
        `SELECT COUNT(*) as count,
                COALESCE(SUM(source_taxable_paise), 0) as taxable,
                COALESCE(SUM(source_igst_paise), 0) as igst,
                COALESCE(SUM(source_cgst_paise), 0) as cgst,
                COALESCE(SUM(source_sgst_paise), 0) as sgst,
                COALESCE(SUM(source_cess_paise), 0) as cess
         FROM sales_invoices WHERE return_period = ? AND is_cancelled = 0 ${whereGstin}`
      )
      .get(...args) as any;

    const purAgg = db
      .prepare(
        `SELECT COUNT(*) as count,
                COALESCE(SUM(source_taxable_paise), 0) as taxable,
                COALESCE(SUM(source_igst_paise + source_cgst_paise + source_sgst_paise + source_cess_paise), 0) as tax
         FROM purchase_invoices WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const g2bAgg = db
      .prepare(
        `SELECT COUNT(*) as total_count,
                COALESCE(SUM(taxable_paise), 0) as total_taxable,
                COALESCE(SUM(igst_paise + cgst_paise + sgst_paise + cess_paise), 0) as total_tax,
                COALESCE(SUM(CASE WHEN LOWER(COALESCE(itc_availability_portal, 'Yes')) LIKE 'y%' THEN igst_paise + cgst_paise + sgst_paise + cess_paise ELSE 0 END), 0) as itc_eligible_portal,
                SUM(CASE WHEN match_status IN ('Fully Matched', 'Matched (Within Tolerance)', 'Partially Matched (Normalized Inv)', 'Matched via Value & Date (Verify Inv No)', 'Manually Approved Match') THEN 1 ELSE 0 END) as matched,
                SUM(CASE WHEN match_status LIKE 'Value / Tax Discrepancy%' OR match_status LIKE 'Date / Header Discrepancy%' OR match_status = 'Portal ITC Marked Ineligible' OR match_status = 'Pending Supplier Correction' THEN 1 ELSE 0 END) as discrepancies,
                SUM(CASE WHEN match_status = 'Probable Match (Review Required)' THEN 1 ELSE 0 END) as probable,
                SUM(CASE WHEN match_status = 'Missing in Purchase Register' THEN 1 ELSE 0 END) as missing_in_books,
                SUM(CASE WHEN match_status NOT IN ('Fully Matched', 'Matched (Within Tolerance)', 'Partially Matched (Normalized Inv)', 'Matched via Value & Date (Verify Inv No)', 'Manually Approved Match') THEN 1 ELSE 0 END) as unmatched
         FROM gstr2b_records WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const purchDiag = db
      .prepare(
        `SELECT
           SUM(CASE WHEN verification_status = 'Verified' THEN 1 ELSE 0 END) as verified_count,
           SUM(CASE WHEN verification_status = 'Exception' THEN 1 ELSE 0 END) as exception_count,
           SUM(CASE WHEN is_rcm_applicable = 1 THEN 1 ELSE 0 END) as rcm_count,
           SUM(CASE WHEN sec17_5_blocked_flag = 1 THEN 1 ELSE 0 END) as blocked_175_count,
           SUM(CASE WHEN is_rcm_applicable = 0 AND gstr2b_match_status = 'Missing in GSTR-2B' THEN 1 ELSE 0 END) as missing_in_2b_count,
           COALESCE(SUM(CASE WHEN is_rcm_applicable = 0 AND gstr2b_match_status = 'Missing in GSTR-2B' THEN source_igst_paise + source_cgst_paise + source_sgst_paise + source_cess_paise ELSE 0 END), 0) as missing_in_2b_tax
         FROM purchase_invoices WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const g2bOtherPeriods = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM gstr2b_records
         WHERE return_period != ? ${whereGstin}
         GROUP BY return_period ORDER BY return_period DESC`
      )
      .all(...args);

    const purchaseOtherPeriods = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM purchase_invoices
         WHERE return_period != ? ${whereGstin}
         GROUP BY return_period ORDER BY return_period DESC`
      )
      .all(...args);

    const itcAgg = db
      .prepare(
        `SELECT
           COALESCE(SUM(igst_paise + cgst_paise + sgst_paise + cess_paise), 0) as total_avail,
           COALESCE(SUM(CASE WHEN eligibility_status IN ('Eligible', 'Reclaimed') THEN igst_paise + cgst_paise + sgst_paise + cess_paise ELSE 0 END), 0) as eligible,
           COALESCE(SUM(CASE WHEN eligibility_status IN ('Ineligible', 'Blocked Sec 17(5)', 'Pending Verification', 'Pending Supplier Reporting') THEN igst_paise + cgst_paise + sgst_paise + cess_paise ELSE 0 END), 0) as ineligible
         FROM itc_register WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const revAgg = db
      .prepare(
        `SELECT COALESCE(SUM(igst_paise + cgst_paise + sgst_paise + cess_paise), 0) as reversed
         FROM itc_reversals WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const recAgg = db
      .prepare(
        `SELECT COALESCE(SUM(igst_paise + cgst_paise + sgst_paise + cess_paise), 0) as reclaimed
         FROM itc_reclaims WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const rcmAgg = db
      .prepare(
        `SELECT COALESCE(SUM(igst_liability_paise + cgst_liability_paise + sgst_liability_paise), 0) as rcm_liability
         FROM rcm_register WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const excAgg = db
      .prepare(
        `SELECT
           SUM(CASE WHEN severity = 'Critical' AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected') THEN 1 ELSE 0 END) as critical_open,
           COUNT(*) as total_exceptions
         FROM audit_exceptions WHERE return_period = ? ${whereGstin}`
      )
      .get(...args) as any;

    const totalOutputGst = salesAgg.igst + salesAgg.cgst + salesAgg.sgst + salesAgg.cess;
    const netEligibleItc = Math.max(0, itcAgg.eligible - revAgg.reversed);
    const estCashPayable = Math.max(0, totalOutputGst - netEligibleItc) + rcmAgg.rcm_liability;

    const gstinStatus = db
      .prepare(
        `SELECT g.id, g.gstin, g.state_name, COALESCE(rp.status, 'Not Started') as period_status,
                rp.gstr1_arn, rp.gstr3b_arn,
                (SELECT COUNT(*) FROM sales_invoices s WHERE s.gst_registration_id = g.id AND s.return_period = ?) as sales_count,
                (SELECT COUNT(*) FROM gstr2b_records g2 WHERE g2.gst_registration_id = g.id AND g2.return_period = ?) as g2b_count,
                (SELECT COUNT(*) FROM purchase_invoices p2 WHERE p2.gst_registration_id = g.id AND p2.return_period = ?) as purchase_count,
                (SELECT COUNT(*) FROM audit_exceptions ae WHERE ae.gst_registration_id = g.id AND ae.return_period = ? AND ae.severity = 'Critical' AND ae.status NOT IN ('Resolved', 'Approved explanation', 'Corrected')) as critical_count
         FROM gst_registrations g
         LEFT JOIN return_periods rp ON rp.gst_registration_id = g.id AND rp.return_period = ?`
      )
      .all(period, period, period, period, period);

    const criticalList = db
      .prepare(
        `SELECT ae.*, g.gstin
         FROM audit_exceptions ae
         JOIN gst_registrations g ON g.id = ae.gst_registration_id
         WHERE ae.return_period = ?
           ${gstinIdParam ? 'AND ae.gst_registration_id = ?' : ''}
           AND ae.severity IN ('Critical', 'High')
           AND ae.status NOT IN ('Resolved', 'Approved explanation', 'Corrected')
         ORDER BY CASE ae.severity WHEN 'Critical' THEN 0 ELSE 1 END, ae.id DESC
         LIMIT 10`
      )
      .all(...args);

    const pendingApprovals = db
      .prepare(
        `SELECT rp.*, g.gstin, g.state_name FROM return_periods rp
         JOIN gst_registrations g ON g.id = rp.gst_registration_id
         WHERE rp.status IN ('Reconciled', 'Reviewer Approved')`
      )
      .all();

    const monthlyTrends = db
      .prepare(
        `SELECT return_period,
                COALESCE(SUM(source_taxable_paise), 0) as taxable,
                COALESCE(SUM(source_igst_paise + source_cgst_paise + source_sgst_paise + source_cess_paise), 0) as output_tax
         FROM sales_invoices WHERE is_cancelled = 0 ${gstinIdParam ? 'AND gst_registration_id = ?' : ''}
         GROUP BY return_period ORDER BY return_period`
      )
      .all(...(gstinIdParam ? [gstinIdParam] : []));

    res.json({
      kpis: {
        taxableSales: salesAgg.taxable,
        purchaseValue: purAgg.taxable,
        purchaseTax: purAgg.tax,
        igstLiability: salesAgg.igst,
        cgstLiability: salesAgg.cgst,
        sgstLiability: salesAgg.sgst,
        cessLiability: salesAgg.cess,
        totalOutputGst,
        itcAvailable: itcAgg.total_avail,
        eligibleItc: netEligibleItc,
        ineligibleItc: itcAgg.ineligible,
        itcReversals: revAgg.reversed,
        itcReclaims: recAgg.reclaimed,
        rcmLiability: rcmAgg.rcm_liability,
        estimatedCashPayable: estCashPayable,
        totalSalesInvoices: salesAgg.count,
        totalPurchaseInvoices: purAgg.count,
        gstr2bCount: g2bAgg.total_count || 0,
        gstr2bTaxable: g2bAgg.total_taxable || 0,
        gstr2bTax: g2bAgg.total_tax || 0,
        gstr2bItcEligiblePortal: g2bAgg.itc_eligible_portal || 0,
        matchedInvoices: g2bAgg.matched || 0,
        unmatchedInvoices: g2bAgg.unmatched || 0,
        gstr2bDiscrepancies: g2bAgg.discrepancies || 0,
        gstr2bProbable: g2bAgg.probable || 0,
        gstr2bMissingInBooks: g2bAgg.missing_in_books || 0,
        purchaseMissingIn2B: purchDiag.missing_in_2b_count || 0,
        purchaseMissingIn2BTax: purchDiag.missing_in_2b_tax || 0,
        purchaseVerifiedCount: purchDiag.verified_count || 0,
        purchaseExceptionCount: purchDiag.exception_count || 0,
        purchaseRcmCount: purchDiag.rcm_count || 0,
        purchaseBlocked175Count: purchDiag.blocked_175_count || 0,
        duplicateInvoices: 0,
        criticalExceptions: excAgg.critical_open || 0,
        totalExceptions: excAgg.total_exceptions || 0,
        pendingApprovals: pendingApprovals.length,
      },
      gstr2bOverview: {
        portalCount: g2bAgg.total_count || 0,
        portalTaxable: g2bAgg.total_taxable || 0,
        portalTax: g2bAgg.total_tax || 0,
        portalEligibleItc: g2bAgg.itc_eligible_portal || 0,
        purchaseCount: purAgg.count || 0,
        purchaseTaxable: purAgg.taxable || 0,
        purchaseTax: purAgg.tax || 0,
        matchedCount: g2bAgg.matched || 0,
        discrepancyCount: g2bAgg.discrepancies || 0,
        probableCount: g2bAgg.probable || 0,
        missingInBooksCount: g2bAgg.missing_in_books || 0,
        missingIn2BCount: purchDiag.missing_in_2b_count || 0,
        missingIn2BTax: purchDiag.missing_in_2b_tax || 0,
        g2bOtherPeriods,
        purchaseOtherPeriods,
      },
      gstinStatus,
      criticalList,
      pendingApprovals,
      monthlyTrends,
    });
  });

  // --- Masters CRUD ---
  app.get('/api/masters/:type', requireAuth, (req, res) => {
    const db = getDb();
    const { type } = req.params;
    const queries: Record<string, string> = {
      companies: 'SELECT * FROM companies ORDER BY id',
      gstins: 'SELECT g.*, c.legal_name as company_name FROM gst_registrations g JOIN companies c ON c.id = g.company_id ORDER BY g.state_code',
      branches: 'SELECT b.*, g.gstin, g.state_name FROM branches b JOIN gst_registrations g ON g.id = b.gst_registration_id ORDER BY b.id',
      customers: 'SELECT * FROM customers ORDER BY legal_name',
      suppliers: 'SELECT * FROM suppliers ORDER BY legal_name',
      products: `SELECT p.*,
                        h.description as hsn_desc,
                        h.supply_type,
                        t.igst_bps as current_igst_bps,
                        t.cgst_bps as current_cgst_bps,
                        t.sgst_bps as current_sgst_bps,
                        t.effective_from as rate_effective_from
                 FROM products p
                 LEFT JOIN hsn_master h ON h.hsn_code = p.hsn_code
                 LEFT JOIN tax_rates t ON t.id = (
                   SELECT tr.id FROM tax_rates tr
                   WHERE tr.hsn_code = p.hsn_code AND tr.effective_to IS NULL
                   ORDER BY tr.effective_from DESC, tr.version DESC LIMIT 1
                 )
                 ORDER BY p.product_code`,
      hsn: `SELECT h.*,
                   t.igst_bps as current_igst_bps,
                   t.cgst_bps as current_cgst_bps,
                   t.sgst_bps as current_sgst_bps,
                   t.cess_bps as current_cess_bps,
                   t.cess_per_unit_paise as current_cess_paise,
                   t.effective_from as rate_effective_from,
                   t.legal_basis as rate_legal_basis
            FROM hsn_master h
            LEFT JOIN tax_rates t ON t.id = (
              SELECT tr.id FROM tax_rates tr
              WHERE tr.hsn_code = h.hsn_code AND tr.effective_to IS NULL
              ORDER BY tr.effective_from DESC, tr.version DESC LIMIT 1
            )
            ORDER BY h.chapter, h.hsn_code`,
      tax_rates: `SELECT t.*,
                         h.description as hsn_desc,
                         h.supply_type,
                         CASE WHEN t.effective_to IS NULL THEN 'Active (Current)' ELSE 'Historical (Superseded)' END as rate_status
                  FROM tax_rates t
                  LEFT JOIN hsn_master h ON h.hsn_code = t.hsn_code
                  ORDER BY (t.effective_to IS NOT NULL) ASC, t.hsn_code ASC, t.effective_from DESC, t.version DESC`,
      gst_rules: 'SELECT * FROM gst_rules ORDER BY effective_from DESC, rule_code, version DESC',
    };
    const sql = queries[type];
    if (!sql) {
      res.status(404).json({ error: 'Unknown master type' });
      return;
    }
    res.json({ rows: db.prepare(sql).all() });
  });

  app.post('/api/masters/companies', requireAuth, requirePerm('can_admin'), (req, res) => {
    const { legal_name, trade_name, pan, cin, registered_address } = req.body || {};
    const cleanName = String(legal_name || '').trim();
    const cleanPan = String(pan || '').trim().toUpperCase();
    if (!cleanName || !cleanPan) {
      res.status(400).json({ error: 'Legal name and PAN are required.' });
      return;
    }
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
      res.status(400).json({ error: 'PAN must be a valid 10-character PAN (e.g. AAACP4829K).' });
      return;
    }
    const db = getDb();
    try {
      const r = db
        .prepare('INSERT INTO companies (legal_name, trade_name, pan, cin, registered_address) VALUES (?, ?, ?, ?, ?)')
        .run(cleanName, trade_name ? String(trade_name).trim() : null, cleanPan, cin ? String(cin).trim() : null, registered_address ? String(registered_address).trim() : null);
      res.json({ id: r.lastInsertRowid });
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE')) {
        res.status(409).json({ error: `A company with PAN ${cleanPan} already exists.` });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/masters/gstins', requireAuth, requirePerm('can_admin'), (req, res) => {
    const { company_id, gstin, registration_type, filing_frequency, effective_from } = req.body || {};
    const check = validateGstin(gstin);
    if (!check.valid) {
      res.status(400).json({ error: check.reason });
      return;
    }
    const db = getDb();
    try {
      const r = db
        .prepare(
          `INSERT INTO gst_registrations (company_id, gstin, state_code, state_name, registration_type, filing_frequency, effective_from)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          Number(company_id),
          String(gstin).trim().toUpperCase(),
          check.stateCode,
          check.stateName,
          registration_type || 'Regular',
          filing_frequency || 'Monthly',
          effective_from || '2017-07-01'
        );
      res.json({ id: r.lastInsertRowid, stateCode: check.stateCode, stateName: check.stateName });
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE')) {
        res.status(409).json({ error: `GSTIN ${String(gstin).trim().toUpperCase()} is already registered.` });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/masters/branches', requireAuth, requirePerm('can_admin'), (req, res) => {
    const { gst_registration_id, branch_code, branch_name, branch_type, state_code, address } = req.body || {};
    const gstRegId = Number(gst_registration_id);
    if (!Number.isFinite(gstRegId) || gstRegId <= 0) {
      res.status(400).json({ error: 'Please select a valid GSTIN registration.' });
      return;
    }
    const cleanCode = String(branch_code || '').trim().toUpperCase();
    const cleanName = String(branch_name || '').trim();
    const cleanType = String(branch_type || '').trim();
    const cleanState = String(state_code || '').trim().padStart(2, '0');
    if (!cleanCode || !cleanName || !cleanType || !/^\d{2}$/.test(cleanState)) {
      res.status(400).json({ error: 'Branch code, name, type, and 2-digit state code are required.' });
      return;
    }
    const db = getDb();
    try {
      const r = db
        .prepare(
          `INSERT INTO branches (gst_registration_id, branch_code, branch_name, branch_type, state_code, address)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(gstRegId, cleanCode, cleanName, cleanType, cleanState, address ? String(address).trim() : null);
      res.json({ id: r.lastInsertRowid });
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE')) {
        res.status(409).json({ error: `Branch code ${cleanCode} already exists for this GSTIN.` });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/masters/hsn', requireAuth, requirePerm('can_admin'), (req, res) => {
    const { hsn_code, description, supply_type, approved_uqc, cement_category, igst_pct, effective_from, legal_basis } = req.body || {};
    const cleanHsn = String(hsn_code || '').trim().replace(/\s+/g, '');
    if (!/^\d{4,8}$/.test(cleanHsn)) {
      res.status(400).json({ error: 'HSN / SAC code must be 4 to 8 numeric digits.' });
      return;
    }
    if (!String(description || '').trim()) {
      res.status(400).json({ error: 'HSN / SAC description is required.' });
      return;
    }
    const chapter = cleanHsn.slice(0, 2);
    const sType = supply_type === 'Services' || chapter === '99' ? 'Services' : 'Goods';
    const uqc = String(approved_uqc || (sType === 'Services' ? 'OTH' : 'NOS')).trim().toUpperCase();
    const db = getDb();

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO hsn_master (hsn_code, description, chapter, supply_type, approved_uqc, cement_category)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(hsn_code) DO UPDATE SET
           description = excluded.description,
           supply_type = excluded.supply_type,
           approved_uqc = excluded.approved_uqc,
           cement_category = COALESCE(excluded.cement_category, hsn_master.cement_category)`
      ).run(cleanHsn, String(description).trim(), chapter, sType, uqc, cement_category || (sType === 'Services' ? 'Services' : 'General'));

      if (igst_pct !== undefined && igst_pct !== '') {
        const rateNum = Number(igst_pct);
        if (!Number.isFinite(rateNum) || rateNum < 0 || rateNum > 100) {
          throw new Error('GST rate percentage must be a valid number between 0 and 100.');
        }
        const effFrom = String(effective_from || '2025-09-22').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(effFrom)) {
          throw new Error('Effective From date must be in YYYY-MM-DD format.');
        }
        const igstBps = Math.round(rateNum * 100);
        const halfBps = Math.round(igstBps / 2);
        const maxVer = (db.prepare('SELECT COALESCE(MAX(version), 0) as v FROM tax_rates WHERE hsn_code = ?').get(cleanHsn) as any).v;
        db.prepare(
          `UPDATE tax_rates SET effective_to = date(?, '-1 day')
           WHERE hsn_code = ? AND effective_to IS NULL AND effective_from < ?`
        ).run(effFrom, cleanHsn, effFrom);
        db.prepare(
          `INSERT INTO tax_rates (hsn_code, cgst_bps, sgst_bps, igst_bps, effective_from, legal_basis, version, approval_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Approved')`
        ).run(cleanHsn, halfBps, halfBps, igstBps, effFrom, legal_basis || 'CBIC Notification 09/2025-CT(R)', maxVer + 1);
      }
    });
    try {
      tx();
      res.json({ hsn_code: cleanHsn });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/masters/products', requireAuth, requirePerm('can_admin'), (req, res) => {
    const {
      company_id,
      product_code,
      product_name,
      product_group,
      hsn_code,
      hsn_description,
      supply_type,
      uqc,
      igst_pct,
      effective_from,
      legal_basis,
    } = req.body || {};

    const cleanHsn = String(hsn_code || '').trim().replace(/\s+/g, '');
    const cleanCode = String(product_code || '').trim().toUpperCase();
    const cleanName = String(product_name || '').trim();
    if (!cleanCode || !cleanName) {
      res.status(400).json({ error: 'Item / Product code and name are required.' });
      return;
    }
    if (!/^\d{4,8}$/.test(cleanHsn)) {
      res.status(400).json({ error: 'HSN / SAC code must be 4 to 8 numeric digits.' });
      return;
    }

    const db = getDb();
    let compId = company_id ? Number(company_id) : 0;
    if (!compId) {
      const firstComp = db.prepare('SELECT id FROM companies ORDER BY id LIMIT 1').get() as { id: number } | undefined;
      if (!firstComp) {
        res.status(400).json({ error: 'Please create a Company record first before adding items.' });
        return;
      }
      compId = firstComp.id;
    }

    const ALLOWED_GROUPS = new Set([
      'OPC',
      'PPC',
      'Clinker',
      'Other Cement',
      'Packing Material',
      'Scrap',
      'Raw Material',
      'Coal & Fuel',
      'Gypsum & Fly Ash',
      'Capital Goods',
      'Services',
    ]);
    const chapter = cleanHsn.slice(0, 2);
    const sType = supply_type === 'Services' || chapter === '99' ? 'Services' : 'Goods';
    const mappedGroup = ALLOWED_GROUPS.has(String(product_group))
      ? String(product_group)
      : sType === 'Services'
        ? 'Services'
        : 'Raw Material';
    const cleanUqc = String(uqc || (sType === 'Services' ? 'OTH' : 'NOS')).trim().toUpperCase();

    const tx = db.transaction(() => {
      const existingHsn = db.prepare('SELECT hsn_code FROM hsn_master WHERE hsn_code = ?').get(cleanHsn);
      if (!existingHsn) {
        db.prepare(
          `INSERT INTO hsn_master (hsn_code, description, chapter, supply_type, approved_uqc, cement_category)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(cleanHsn, String(hsn_description || cleanName).trim(), chapter, sType, cleanUqc, mappedGroup);
      }

      if (igst_pct !== undefined && igst_pct !== '') {
        const rateNum = Number(igst_pct);
        if (!Number.isFinite(rateNum) || rateNum < 0 || rateNum > 100) {
          throw new Error('GST rate percentage must be a valid number between 0 and 100.');
        }
        const effFrom = String(effective_from || '2025-09-22').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(effFrom)) {
          throw new Error('Effective From date must be in YYYY-MM-DD format.');
        }
        const igstBps = Math.round(rateNum * 100);
        const halfBps = Math.round(igstBps / 2);
        const activeRate = db
          .prepare('SELECT id, igst_bps FROM tax_rates WHERE hsn_code = ? AND effective_to IS NULL ORDER BY effective_from DESC, version DESC LIMIT 1')
          .get(cleanHsn) as { id: number; igst_bps: number } | undefined;

        if (!activeRate || activeRate.igst_bps !== igstBps) {
          if (activeRate) {
            db.prepare(
              `UPDATE tax_rates SET effective_to = date(?, '-1 day')
               WHERE id = ? AND effective_from < ?`
            ).run(effFrom, activeRate.id, effFrom);
          }
          const maxVer = (db.prepare('SELECT COALESCE(MAX(version), 0) as v FROM tax_rates WHERE hsn_code = ?').get(cleanHsn) as any).v;
          db.prepare(
            `INSERT INTO tax_rates (hsn_code, cgst_bps, sgst_bps, igst_bps, effective_from, legal_basis, version, approval_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'Approved')`
          ).run(cleanHsn, halfBps, halfBps, igstBps, effFrom, legal_basis || 'CBIC Notification 09/2025-CT(R)', maxVer + 1);
        }
      }

      const r = db
        .prepare(
          `INSERT INTO products (company_id, product_code, product_name, product_group, hsn_code, uqc)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(company_id, product_code) DO UPDATE SET
             product_name = excluded.product_name,
             product_group = excluded.product_group,
             hsn_code = excluded.hsn_code,
             uqc = excluded.uqc`
        )
        .run(compId, cleanCode, cleanName, mappedGroup, cleanHsn, cleanUqc);

      return Number(r.lastInsertRowid);
    });

    try {
      const id = tx();
      res.json({ id, product_code: cleanCode, hsn_code: cleanHsn });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.patch('/api/masters/tax_rates/:id/end-date', requireAuth, requirePerm('can_admin'), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid tax rate ID.' });
      return;
    }
    const { effective_to } = req.body || {};
    const endDate = effective_to ? String(effective_to).trim() : null;
    if (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      res.status(400).json({ error: 'End date must be in YYYY-MM-DD format.' });
      return;
    }
    const db = getDb();
    const row = db.prepare('SELECT * FROM tax_rates WHERE id = ?').get(id) as any;
    if (!row) {
      res.status(404).json({ error: 'Tax rate record not found.' });
      return;
    }
    if (endDate && endDate < row.effective_from) {
      res.status(400).json({ error: `End date (${endDate}) cannot be earlier than start date (${row.effective_from}).` });
      return;
    }
    db.prepare('UPDATE tax_rates SET effective_to = ? WHERE id = ?').run(endDate, id);
    res.json({ ok: true, effective_to: endDate });
  });

  app.post('/api/masters/tax_rates', requireAuth, requirePerm('can_admin'), (req, res) => {
    const {
      hsn_code,
      description,
      supply_type,
      igst_pct,
      cess_pct,
      effective_from,
      legal_basis,
      previous_rate_id,
      previous_effective_to,
    } = req.body || {};
    const cleanHsn = String(hsn_code || '').trim().replace(/\s+/g, '');
    if (!/^\d{4,8}$/.test(cleanHsn)) {
      res.status(400).json({ error: 'HSN / SAC code must be 4 to 8 numeric digits.' });
      return;
    }
    const effFrom = String(effective_from || '2025-09-22').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effFrom)) {
      res.status(400).json({ error: 'Effective From date must be in YYYY-MM-DD format.' });
      return;
    }
    const prevEnd = previous_effective_to ? String(previous_effective_to).trim() : '';
    if (prevEnd) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(prevEnd)) {
        res.status(400).json({ error: 'Previous Tax End Date must be in YYYY-MM-DD format.' });
        return;
      }
      if (prevEnd >= effFrom) {
        res.status(400).json({ error: `Previous Tax End Date (${prevEnd}) must be before New Tax Start Date (${effFrom}).` });
        return;
      }
    }

    const igstNum = Number(igst_pct);
    const cessNum = cess_pct !== undefined && cess_pct !== '' ? Number(cess_pct) : 0;
    if (!Number.isFinite(igstNum) || igstNum < 0 || igstNum > 100) {
      res.status(400).json({ error: 'IGST rate percentage must be a valid number between 0 and 100.' });
      return;
    }
    if (!Number.isFinite(cessNum) || cessNum < 0) {
      res.status(400).json({ error: 'Cess percentage must be a non-negative number.' });
      return;
    }
    const igstBps = Math.round(igstNum * 100);
    const halfBps = Math.round(igstBps / 2);
    const cessBps = Math.round(cessNum * 100);
    const db = getDb();

    const tx = db.transaction(() => {
      const existingHsn = db.prepare('SELECT hsn_code FROM hsn_master WHERE hsn_code = ?').get(cleanHsn);
      if (!existingHsn) {
        const chapter = cleanHsn.slice(0, 2);
        const sType = supply_type === 'Services' || chapter === '99' ? 'Services' : 'Goods';
        db.prepare(
          `INSERT INTO hsn_master (hsn_code, description, chapter, supply_type, approved_uqc, cement_category)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(cleanHsn, String(description || `HSN/SAC ${cleanHsn}`).trim(), chapter, sType, sType === 'Services' ? 'OTH' : 'NOS', 'General');
      }

      if (previous_rate_id) {
        if (prevEnd) {
          db.prepare('UPDATE tax_rates SET effective_to = ? WHERE id = ?').run(prevEnd, Number(previous_rate_id));
        } else {
          db.prepare(`UPDATE tax_rates SET effective_to = date(?, '-1 day') WHERE id = ? AND effective_from < ?`).run(
            effFrom,
            Number(previous_rate_id),
            effFrom
          );
        }
      } else if (prevEnd) {
        db.prepare(`UPDATE tax_rates SET effective_to = ? WHERE hsn_code = ? AND effective_to IS NULL AND effective_from <= ?`).run(
          prevEnd,
          cleanHsn,
          prevEnd
        );
      } else {
        db.prepare(
          `UPDATE tax_rates SET effective_to = date(?, '-1 day')
           WHERE hsn_code = ? AND effective_to IS NULL AND effective_from < ?`
        ).run(effFrom, cleanHsn, effFrom);
      }

      const maxVer = (db.prepare('SELECT COALESCE(MAX(version), 0) as v FROM tax_rates WHERE hsn_code = ?').get(cleanHsn) as any).v;
      return db
        .prepare(
          `INSERT INTO tax_rates (hsn_code, cgst_bps, sgst_bps, igst_bps, cess_bps, effective_from, legal_basis, version, approval_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Approved')`
        )
        .run(cleanHsn, halfBps, halfBps, igstBps, cessBps, effFrom, legal_basis || 'CBIC Rate Notification', maxVer + 1);
    });
    try {
      const r = tx();
      res.json({ id: Number(r.lastInsertRowid) });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Data Import Engine ---
  app.get('/api/import/batches', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = req.query.gstinId ? Number(req.query.gstinId) : null;
    const period = req.query.period ? String(req.query.period) : '102026';
    const rows = gstinId
      ? db.prepare('SELECT * FROM import_batches WHERE gst_registration_id = ? ORDER BY id DESC').all(gstinId)
      : db.prepare('SELECT * FROM import_batches ORDER BY id DESC').all();
    const profiles = db.prepare('SELECT * FROM import_mapping_profiles ORDER BY id DESC').all();
    const registerCounts = gstinId ? getRegisterRowCounts(gstinId, period) : null;
    res.json({ batches: rows, profiles, registerCounts });
  });

  app.put('/api/import/profiles/:id', requireAuth, requirePerm('can_import'), (req, res) => {
    const u = (req as any).user;
    try {
      updateMappingProfile(Number(req.params.id), req.body || {}, u.userId, u.username);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/import/profiles/:id', requireAuth, requirePerm('can_import'), (req, res) => {
    const u = (req as any).user;
    try {
      deleteMappingProfile(Number(req.params.id), u.userId, u.username);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/import/batches/:id/preview-archived', requireAuth, requirePerm('can_import'), (req, res) => {
    const batchId = Number(req.params.id);
    const worksheet = req.body?.worksheet ? String(req.body.worksheet) : undefined;
    const found = findArchivedBatchFile(batchId);
    if (!found) {
      res.status(404).json({ error: 'Archived source file for this batch is no longer on disk. Delete the batch and re-upload your register file.' });
      return;
    }
    try {
      const preview = inspectUploadedFile(found.buffer, found.batch.original_filename, found.batch.gst_registration_id, found.batch.return_period, worksheet);
      res.json({ preview, batch: found.batch });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/import/batches/:id', requireAuth, requirePerm('can_import'), (req, res) => {
    const u = (req as any).user;
    try {
      const out = deleteImportBatch(Number(req.params.id), u.userId, u.username);
      res.json({ ok: true, ...out });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/import/register', requireAuth, requirePerm('can_import'), (req, res) => {
    const u = (req as any).user;
    const gstRegistrationId = Number(req.body?.gstRegistrationId || req.query.gstinId);
    const returnPeriod = String(req.body?.returnPeriod || req.query.period || '102026');
    const registerType = String(req.body?.registerType || req.query.registerType || '');
    if (!gstRegistrationId || !registerType) {
      res.status(400).json({ error: 'gstRegistrationId and registerType are required.' });
      return;
    }
    try {
      const out = clearRegisterForPeriod(gstRegistrationId, returnPeriod, registerType, u.userId, u.username);
      res.json({ ok: true, ...out });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/import/move-period', requireAuth, requirePerm('can_import'), (req, res) => {
    const u = (req as any).user;
    const { gstRegistrationId, registerType, fromPeriod, toPeriod } = req.body || {};
    if (!gstRegistrationId || !registerType || !fromPeriod || !toPeriod) {
      res.status(400).json({ error: 'gstRegistrationId, registerType, fromPeriod, and toPeriod are required.' });
      return;
    }
    try {
      const regTypeStr = String(registerType);
      const gstRegIdNum = Number(gstRegistrationId);
      const toPeriodStr = String(toPeriod);
      const out = moveRegisterPeriod(
        gstRegIdNum,
        regTypeStr,
        String(fromPeriod),
        toPeriodStr,
        u.userId,
        u.username
      );
      let verificationSummary: any = null;
      if (regTypeStr === 'purchase_register' || regTypeStr === 'gstr2b') {
        verificationSummary = runGstr2bReconciliation(gstRegIdNum, toPeriodStr, 100, u.userId, u.username);
      }
      res.json({ ok: true, ...out, verificationSummary });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/import/sample-template/:registerType', requireAuth, async (req, res) => {
    try {
      const registerType = String(req.params.registerType || '').replace(/[^a-z0-9_]/gi, '');
      const wb = new ExcelJS.Workbook();
      const sheet = wb.addWorksheet(registerType || 'template');
      if (registerType === 'sales_register') {
      sheet.columns = [
        { header: 'Invoice No', key: 'inv', width: 22 },
        { header: 'Invoice Date', key: 'dt', width: 14 },
        { header: 'Supplier GSTIN', key: 'sgstin', width: 18 },
        { header: 'Supply Type', key: 'stype', width: 24 },
        { header: 'Customer GSTIN', key: 'cgstin', width: 18 },
        { header: 'Customer Name', key: 'cname', width: 26 },
        { header: 'Place of Supply', key: 'pos', width: 15 },
        { header: 'HSN Code', key: 'hsn', width: 12 },
        { header: 'Product Description', key: 'desc', width: 26 },
        { header: 'Quantity', key: 'qty', width: 10 },
        { header: 'Basic Value', key: 'basic', width: 14 },
        { header: 'Discount', key: 'disc', width: 12 },
        { header: 'Taxable Value', key: 'taxable', width: 14 },
        { header: 'GST Rate', key: 'rate', width: 10 },
        { header: 'IGST', key: 'igst', width: 12 },
        { header: 'CGST', key: 'cgst', width: 12 },
        { header: 'SGST', key: 'sgst', width: 12 },
      ];
      sheet.addRow({
        inv: 'PCIL/TS/26-27/9001',
        dt: '2026-10-28',
        sgstin: '36AAACP4829K1Z5',
        stype: 'B2B',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd',
        pos: '36',
        hsn: '25232910',
        desc: 'OPC 53 Cement',
        qty: 100,
        basic: 500000,
        disc: 0,
        taxable: 500000,
        rate: 18,
        igst: 0,
        cgst: 45000,
        sgst: 45000,
      });
      sheet.addRow({
        inv: 'DC/TS/26-27/0011',
        dt: '2026-10-28',
        sgstin: '36AAACP4829K1Z5',
        stype: 'Stock Transfer (Same GSTIN)',
        cgstin: '36AAACP4829K1Z5',
        cname: 'Nalgonda Depot (Same GSTIN)',
        pos: '36',
        hsn: '25232910',
        desc: 'OPC 53 Cement - Depot Transfer',
        qty: 40,
        basic: 200000,
        disc: 0,
        taxable: 200000,
        rate: 0,
        igst: 0,
        cgst: 0,
        sgst: 0,
      });
      sheet.addRow({
        inv: 'SC/TS/26-27/0004',
        dt: '2026-10-29',
        sgstin: '36AAACP4829K1Z5',
        stype: 'Self Consumption',
        cgstin: '36AAACP4829K1Z5',
        cname: 'Internal Captive Consumption',
        pos: '36',
        hsn: '25232910',
        desc: 'Cement for Internal Plant Civil Work',
        qty: 10,
        basic: 50000,
        disc: 0,
        taxable: 50000,
        rate: 0,
        igst: 0,
        cgst: 0,
        sgst: 0,
      });
    } else if (registerType === 'discount_register') {
      sheet.columns = [
        { header: 'Note No', key: 'note_no', width: 20 },
        { header: 'Note Date', key: 'dt', width: 14 },
        { header: 'Supplier GSTIN', key: 'sgstin', width: 18 },
        { header: 'Customer GSTIN', key: 'cgstin', width: 18 },
        { header: 'Customer Name', key: 'cname', width: 26 },
        { header: 'Original Invoice No', key: 'orig_inv', width: 22 },
        { header: 'Category', key: 'cat', width: 22 },
        { header: 'Taxable Value', key: 'taxable', width: 14 },
        { header: 'IGST', key: 'igst', width: 12 },
        { header: 'CGST', key: 'cgst', width: 12 },
        { header: 'SGST', key: 'sgst', width: 12 },
      ];
      sheet.addRow({
        note_no: 'CN/TS/26-27/0101',
        dt: '2026-10-30',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd',
        orig_inv: 'PCIL/TS/26-27/9001',
        cat: 'Pre-Agreed Trade Discount',
        taxable: 20000,
        igst: 0,
        cgst: 1800,
        sgst: 1800,
      });
      sheet.addRow({
        note_no: 'CDN/TS/26-27/0102',
        dt: '2026-10-30',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd',
        orig_inv: 'PCIL/TS/26-27/9001',
        cat: 'Commercial Target Rebate',
        taxable: 10000,
        igst: 0,
        cgst: 0,
        sgst: 0,
      });
    } else if (registerType === 'einvoice_portal') {
      sheet.columns = [
        { header: 'IRN', key: 'irn', width: 48 },
        { header: 'Ack No', key: 'ack_no', width: 18 },
        { header: 'Ack Date', key: 'ack_date', width: 14 },
        { header: 'Document No', key: 'doc_no', width: 22 },
        { header: 'Document Date', key: 'doc_dt', width: 14 },
        { header: 'Document Type', key: 'doc_type', width: 14 },
        { header: 'Supplier GSTIN', key: 'sgstin', width: 18 },
        { header: 'Buyer GSTIN', key: 'cgstin', width: 18 },
        { header: 'Buyer Name', key: 'cname', width: 26 },
        { header: 'Taxable Value', key: 'taxable', width: 14 },
        { header: 'IGST', key: 'igst', width: 12 },
        { header: 'CGST', key: 'cgst', width: 12 },
        { header: 'SGST', key: 'sgst', width: 12 },
        { header: 'Total Invoice Value', key: 'total', width: 16 },
        { header: 'E-Way Bill No', key: 'ewb_no', width: 16 },
        { header: 'IRN Status', key: 'status', width: 12 },
      ];
      sheet.addRow({
        irn: 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff',
        ack_no: '1126109001001',
        ack_date: '2026-10-28',
        doc_no: 'PCIL/TS/26-27/9001',
        doc_dt: '2026-10-28',
        doc_type: 'INV',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd',
        taxable: 500000,
        igst: 0,
        cgst: 45000,
        sgst: 45000,
        total: 590000,
        ewb_no: '141009900101',
        status: 'Active',
      });
      sheet.addRow({
        irn: 'f9e8d7c6b5a4938271605f4e3d2c1b0a99887766554433221100ffeeddccbbaa',
        ack_no: '1126109001002',
        ack_date: '2026-10-30',
        doc_no: 'CN/TS/26-27/0101',
        doc_dt: '2026-10-30',
        doc_type: 'CRN',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd',
        taxable: 20000,
        igst: 0,
        cgst: 1800,
        sgst: 1800,
        total: 23600,
        ewb_no: '',
        status: 'Active',
      });
      sheet.addRow({
        irn: '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff',
        ack_no: '1126109001003',
        ack_date: '2026-10-30',
        doc_no: 'PCIL/TS/26-27/9002',
        doc_dt: '2026-10-30',
        doc_type: 'INV',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd (IRP Total-Only Row)',
        taxable: '',
        igst: '',
        cgst: '',
        sgst: '',
        total: 118000,
        ewb_no: '141009900109',
        status: 'Active',
      });
    } else if (registerType === 'eway_bills') {
      sheet.columns = [
        { header: 'EWB No', key: 'ewb_no', width: 18 },
        { header: 'EWB Date', key: 'ewb_dt', width: 14 },
        { header: 'Valid Upto', key: 'valid', width: 14 },
        { header: 'Document No', key: 'doc_no', width: 22 },
        { header: 'Document Date', key: 'doc_dt', width: 14 },
        { header: 'Document Type', key: 'doc_type', width: 12 },
        { header: 'Supply Type', key: 'stype', width: 22 },
        { header: 'From GSTIN', key: 'sgstin', width: 18 },
        { header: 'To GSTIN', key: 'cgstin', width: 18 },
        { header: 'To Party Name', key: 'cname', width: 26 },
        { header: 'HSN Code', key: 'hsn', width: 12 },
        { header: 'Taxable Value', key: 'taxable', width: 14 },
        { header: 'IGST', key: 'igst', width: 12 },
        { header: 'CGST', key: 'cgst', width: 12 },
        { header: 'SGST', key: 'sgst', width: 12 },
        { header: 'Vehicle No', key: 'veh', width: 15 },
        { header: 'Transporter Name', key: 'trans', width: 22 },
        { header: 'Distance (KM)', key: 'dist', width: 13 },
        { header: 'Status', key: 'status', width: 12 },
      ];
      sheet.addRow({
        ewb_no: '141009900101',
        ewb_dt: '2026-10-28',
        valid: '2026-10-30',
        doc_no: 'PCIL/TS/26-27/9001',
        doc_dt: '2026-10-28',
        doc_type: 'INV',
        stype: 'Outward - Supply',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AABCU9603R1ZN',
        cname: 'Sample Infra Buyer Ltd',
        hsn: '25232910',
        taxable: 500000,
        igst: 0,
        cgst: 45000,
        sgst: 45000,
        veh: 'TS09UB4421',
        trans: 'Deccan Roadways',
        dist: 145,
        status: 'Active',
      });
      sheet.addRow({
        ewb_no: '141009900102',
        ewb_dt: '2026-10-28',
        valid: '2026-10-30',
        doc_no: 'DC/TS/26-27/0011',
        doc_dt: '2026-10-28',
        doc_type: 'CHL',
        stype: 'Outward - SKD/CKD/Lots / Stock Transfer',
        sgstin: '36AAACP4829K1Z5',
        cgstin: '36AAACP4829K1Z5',
        cname: 'Nalgonda Depot (Same GSTIN)',
        hsn: '25232910',
        taxable: 200000,
        igst: 0,
        cgst: 0,
        sgst: 0,
        veh: 'TS08CD1190',
        trans: 'Internal Fleet',
        dist: 95,
        status: 'Active',
      });
    } else if (registerType === 'isd_services') {
      sheet.columns = [
        { header: 'Invoice No', key: 'inv', width: 22 },
        { header: 'Invoice Date', key: 'dt', width: 14 },
        { header: 'Vendor GSTIN', key: 'vgstin', width: 19 },
        { header: 'Vendor Name', key: 'vname', width: 28 },
        { header: 'SAC Code', key: 'sac', width: 12 },
        { header: 'Service Description', key: 'desc', width: 32 },
        { header: 'Taxable Value', key: 'taxable', width: 15 },
        { header: 'IGST', key: 'igst', width: 13 },
        { header: 'CGST', key: 'cgst', width: 13 },
        { header: 'SGST', key: 'sgst', width: 13 },
        { header: 'Cess', key: 'cess', width: 11 },
        { header: 'Expense Category', key: 'elig', width: 28 },
        { header: 'Direct Recipient GSTIN', key: 'dgstin', width: 20 },
        { header: 'Is RCM', key: 'rcm', width: 10 },
      ];
      sheet.addRow({
        inv: 'AUDIT/26-27/041',
        dt: '2026-10-15',
        vgstin: '36AAACF1234D1ZT',
        vname: 'Apex Statutory Auditors LLP',
        sac: '998221',
        desc: 'Pan-India Statutory & Tax Audit Fee',
        taxable: 500000,
        igst: 0,
        cgst: 45000,
        sgst: 45000,
        cess: 0,
        elig: 'Eligible - Turnover Ratio',
        dgstin: '',
        rcm: 'No',
      });
      sheet.addRow({
        inv: 'CLOUD/26-27/118',
        dt: '2026-10-20',
        vgstin: '29AABCM5678E1ZV',
        vname: 'Deccan Cloud ERP Solutions Pvt Ltd',
        sac: '998314',
        desc: 'Enterprise ERP Hosting Common License',
        taxable: 300000,
        igst: 54000,
        cgst: 0,
        sgst: 0,
        cess: 0,
        elig: 'Eligible - Turnover Ratio',
        dgstin: '',
        rcm: 'No',
      });
    } else {
      sheet.columns = [
        { header: 'Invoice No', key: 'inv', width: 20 },
        { header: 'Invoice Date', key: 'dt', width: 14 },
        { header: 'Supplier GSTIN', key: 'sgstin', width: 18 },
        { header: 'Supplier Name', key: 'sname', width: 26 },
        { header: 'Expense Category', key: 'cat', width: 18 },
        { header: 'Taxable Value', key: 'taxable', width: 14 },
        { header: 'IGST', key: 'igst', width: 12 },
        { header: 'CGST', key: 'cgst', width: 12 },
        { header: 'SGST', key: 'sgst', width: 12 },
      ];
    }
      const buf = await wb.xlsx.writeBuffer();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="Sample_${registerType || 'register'}.xlsx"`);
      res.send(Buffer.from(buf));
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to generate sample template.' });
    }
  });

  app.post('/api/import/preview', requireAuth, requirePerm('can_import'), upload.single('file'), (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }
    const gstRegistrationId = Number(req.body.gstRegistrationId);
    const returnPeriod = String(req.body.returnPeriod || '102026');
    const worksheet = req.body.worksheet ? String(req.body.worksheet) : undefined;
    try {
      const preview = inspectUploadedFile(req.file.buffer, req.file.originalname, gstRegistrationId, returnPeriod, worksheet);
      res.json(preview);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/import/commit', requireAuth, requirePerm('can_import'), upload.single('file'), (req, res) => {
    const u = (req as any).user;
    const replaceBatchId = req.body.replaceBatchId ? Number(req.body.replaceBatchId) : undefined;
    let fileBuffer: Buffer | null = req.file ? req.file.buffer : null;
    let origFilename = req.file ? req.file.originalname : '';

    if (!fileBuffer && replaceBatchId) {
      const archived = findArchivedBatchFile(replaceBatchId);
      if (archived) {
        fileBuffer = archived.buffer;
        origFilename = archived.batch.original_filename;
      }
    }
    if (!fileBuffer) {
      res.status(400).json({ error: 'No file uploaded.' });
      return;
    }

    try {
      const mapping = JSON.parse(String(req.body.mapping || '{}'));
      const regTypeStr = String(req.body.registerType || 'sales_register');
      const gstRegIdNum = Number(req.body.gstRegistrationId);
      const periodStr = String(req.body.returnPeriod || '102026');
      const result = commitRegisterImport({
        buffer: fileBuffer,
        originalFilename: origFilename,
        worksheetName: String(req.body.worksheetName || ''),
        headerRow: Number(req.body.headerRow || 1),
        gstRegistrationId: gstRegIdNum,
        returnPeriod: periodStr,
        registerType: regTypeStr,
        mapping,
        saveProfileName: req.body.saveProfileName ? String(req.body.saveProfileName) : undefined,
        updateProfileId: req.body.updateProfileId ? Number(req.body.updateProfileId) : undefined,
        replaceBatchId,
        actorUserId: u.userId,
        actorUsername: u.username,
      });

      let verificationSummary: any = null;
      if ((regTypeStr === 'purchase_register' || regTypeStr === 'gstr2b') && result.importedRows > 0) {
        try {
          verificationSummary = runGstr2bReconciliation(gstRegIdNum, periodStr, 100, u.userId, u.username);
        } catch {
          // Do not block commit response if reconciliation auto-run hits an edge case
        }
      }

      res.json({ ...result, verificationSummary });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Sales, Discounts, Purchases, E-Invoices, Stock Transfers ---
  app.get('/api/sales', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ rows: [], otherPeriodsWithSales: [], branches: [], partyRules: [] });
      return;
    }
    const reg = db
      .prepare('SELECT id, company_id, gstin, state_code, state_name FROM gst_registrations WHERE id = ?')
      .get(gstinId) as any;
    const rows = db
      .prepare(
        `SELECT s.*, b.branch_name as matched_branch_name, b.branch_code as matched_branch_code
         FROM sales_invoices s
         LEFT JOIN branches b ON b.id = s.branch_id
         WHERE s.gst_registration_id = ? AND s.return_period = ?
         ORDER BY s.invoice_date, s.invoice_number`
      )
      .all(gstinId, period);
    const otherPeriodsWithSales = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM sales_invoices
         WHERE gst_registration_id = ? AND return_period != ?
         GROUP BY return_period
         ORDER BY return_period DESC`
      )
      .all(gstinId, period);
    const branches = db
      .prepare(
        `SELECT id, branch_code, branch_name, branch_type, address, state_code, is_active
         FROM branches
         WHERE gst_registration_id = ? AND is_active = 1
         ORDER BY branch_name`
      )
      .all(gstinId);
    const partyRules = reg?.company_id
      ? db
          .prepare(
            `SELECT id, party_key, party_gstin, party_name, classification, clarification, updated_by_username, updated_at
             FROM party_gst_classifications
             WHERE company_id = ?
             ORDER BY updated_at DESC, id DESC`
          )
          .all(reg.company_id)
      : [];
    res.json({ rows, otherPeriodsWithSales, branches, partyRules });
  });

  app.post('/api/sales/verify', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period } = req.body || {};
    if (!gstinId || !period) {
      res.status(400).json({ error: 'Please select a GSTIN registration and return period before running Sales Verification.' });
      return;
    }
    try {
      const result = runSalesVerification(Number(gstinId), String(period), u.userId, u.username);
      const db = getDb();
      const otherPeriodsWithSales = db
        .prepare(
          `SELECT return_period, COUNT(*) as count
           FROM sales_invoices
           WHERE gst_registration_id = ? AND return_period != ?
           GROUP BY return_period
           ORDER BY return_period DESC`
        )
        .all(Number(gstinId), String(period));
      res.json({ ...result, period: String(period), otherPeriodsWithSales });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/sales/:id/classify', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    const { classification, clarification, applyToParty } = req.body || {};
    const cls = String(classification || '');
    const allowed = [
      'B2B',
      'B2C',
      'SEZWP',
      'SEZWOP',
      'Stock Transfer (Same GSTIN)',
      'Self Consumption',
      'Inter-GSTIN Stock Transfer',
    ];
    if (!allowed.includes(cls)) {
      res.status(400).json({ error: 'Invalid classification value.' });
      return;
    }

    const inv = db.prepare('SELECT * FROM sales_invoices WHERE id = ?').get(id) as any;
    if (!inv) {
      res.status(404).json({ error: 'Sales invoice not found.' });
      return;
    }
    const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(inv.gst_registration_id) as any;
    if (!reg) {
      res.status(404).json({ error: 'GST registration not found.' });
      return;
    }

    const rpLock = db
      .prepare('SELECT status FROM return_periods WHERE gst_registration_id = ? AND return_period = ?')
      .get(inv.gst_registration_id, inv.return_period) as { status?: string } | undefined;
    if (rpLock && ['Filed', 'Locked'].includes(rpLock.status || '')) {
      res.status(400).json({ error: `Return period ${inv.return_period} is ${rpLock.status} and cannot be modified.` });
      return;
    }

    const clarificationNote = clarification !== undefined && clarification !== null ? String(clarification).trim() : '';
    const shouldApplyToParty = Boolean(applyToParty);
    if (shouldApplyToParty && (cls === 'SEZWP' || cls === 'SEZWOP') && !clarificationNote) {
      res.status(400).json({ error: 'Please enter a clarification / LUT or SEZ endorsement note when saving a party-wide SEZ classification.' });
      return;
    }

    const targetPartyKeys = new Set(buildPartyKeys(inv.customer_gstin, inv.customer_name));
    const affectedPeriods = new Map<string, { gstinId: number; period: string }>();
    let updatedInvoicesCount = 0;

    const tx = db.transaction(() => {
      if (shouldApplyToParty && targetPartyKeys.size > 0) {
        const primaryKey = getPrimaryPartyKey(inv.customer_gstin, inv.customer_name);
        db.prepare(
          `INSERT INTO party_gst_classifications (
             company_id, party_key, party_gstin, party_name, classification, clarification, updated_by, updated_by_username, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(company_id, party_key) DO UPDATE SET
             party_gstin = COALESCE(excluded.party_gstin, party_gst_classifications.party_gstin),
             party_name = excluded.party_name,
             classification = excluded.classification,
             clarification = excluded.clarification,
             updated_by = excluded.updated_by,
             updated_by_username = excluded.updated_by_username,
             updated_at = datetime('now')`
        ).run(
          reg.company_id,
          primaryKey,
          inv.customer_gstin || null,
          inv.customer_name,
          cls,
          clarificationNote || null,
          u.userId,
          u.username
        );
      }

      const candidateInvoices: any[] = shouldApplyToParty
        ? (db
            .prepare(
              `SELECT s.*, g.state_code as reg_state_code, g.state_name as reg_state_name, g.gstin as reg_gstin
               FROM sales_invoices s
               JOIN gst_registrations g ON g.id = s.gst_registration_id
               LEFT JOIN return_periods rp ON rp.gst_registration_id = s.gst_registration_id AND rp.return_period = s.return_period
               WHERE g.company_id = ?
                 AND COALESCE(rp.status, 'Draft') NOT IN ('Filed', 'Locked')`
            )
            .all(reg.company_id) as any[])
        : [
            {
              ...inv,
              reg_state_code: reg.state_code,
              reg_state_name: reg.state_name,
              reg_gstin: reg.gstin,
            },
          ];

      for (const row of candidateInvoices) {
        if (shouldApplyToParty && row.id !== inv.id) {
          const rowKeys = buildPartyKeys(row.customer_gstin, row.customer_name);
          const matchesParty = rowKeys.some((k) => targetPartyKeys.has(k));
          if (!matchesParty) continue;
        }

        const rowPosInter = Boolean(row.place_of_supply && row.reg_state_code && String(row.place_of_supply) !== String(row.reg_state_code));
        const resolved = resolveSupplyClassification(cls, {
          sourceTaxablePaise: row.source_taxable_paise || 0,
          isInterstatePos: rowPosInter,
          existingIrn: row.irn,
        });

        const nextNote = clarificationNote || (row.id === inv.id ? null : row.clarification_note || null);

        db.prepare(
          `UPDATE sales_invoices
           SET customer_category = ?, supply_category = ?, irn_status = ?, is_interstate = ?,
               clarification_note = COALESCE(?, clarification_note),
               customer_gstin = CASE WHEN ? IN ('Stock Transfer (Same GSTIN)', 'Self Consumption') AND (customer_gstin IS NULL OR customer_gstin = '') THEN ? ELSE customer_gstin END
           WHERE id = ?`
        ).run(
          resolved.customerCategory,
          resolved.supplyCategory,
          resolved.irnStatus,
          resolved.isInterstate,
          clarificationNote ? nextNote : null,
          resolved.customerCategory,
          row.reg_gstin || null,
          row.id
        );

        if (['Stock Transfer (Same GSTIN)', 'Self Consumption', 'Inter-GSTIN Stock Transfer'].includes(cls)) {
          const item = db.prepare('SELECT * FROM sales_items WHERE sales_invoice_id = ? LIMIT 1').get(row.id) as any;
          const isInternal = cls === 'Stock Transfer (Same GSTIN)' || cls === 'Self Consumption';
          const toReg =
            !isInternal && row.customer_gstin
              ? (db.prepare('SELECT id, state_name FROM gst_registrations WHERE UPPER(gstin) = UPPER(?)').get(row.customer_gstin) as any)
              : { id: row.gst_registration_id, state_name: row.reg_state_name };
          const stStatus =
            cls === 'Self Consumption'
              ? 'Self Consumption'
              : isInternal
                ? 'Intra-GSTIN (Non-Taxable)'
                : 'Inter-GSTIN (Taxable B2B)';
          db.prepare(
            `INSERT INTO stock_transfers (
               from_gst_registration_id, to_gst_registration_id, from_branch_name, to_branch_name, to_gstin,
               return_period, challan_or_invoice_no, transfer_date, hsn_code, product_description,
               quantity_milli, uqc, taxable_paise, igst_paise, cgst_paise, sgst_paise, receipt_confirmed, reconciliation_status
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(from_gst_registration_id, challan_or_invoice_no) DO UPDATE SET
               to_gst_registration_id = excluded.to_gst_registration_id,
               to_branch_name = excluded.to_branch_name,
               to_gstin = excluded.to_gstin,
               taxable_paise = excluded.taxable_paise,
               igst_paise = excluded.igst_paise,
               cgst_paise = excluded.cgst_paise,
               sgst_paise = excluded.sgst_paise,
               reconciliation_status = excluded.reconciliation_status`
          ).run(
            row.gst_registration_id,
            toReg?.id || row.gst_registration_id,
            row.reg_state_name || 'Plant',
            row.customer_name || toReg?.state_name || 'Internal Branch',
            isInternal ? row.reg_gstin || row.supplier_gstin : row.customer_gstin || row.reg_gstin || '',
            row.return_period,
            row.invoice_number,
            row.invoice_date,
            item?.hsn_code || '25232910',
            item?.product_description || cls,
            item?.quantity_milli || 0,
            item?.uqc || 'NOS',
            row.source_taxable_paise,
            isInternal ? 0 : row.source_igst_paise,
            isInternal ? 0 : row.source_cgst_paise,
            isInternal ? 0 : row.source_sgst_paise,
            isInternal ? 1 : 0,
            stStatus
          );
        } else {
          db.prepare('DELETE FROM stock_transfers WHERE from_gst_registration_id = ? AND challan_or_invoice_no = ?').run(
            row.gst_registration_id,
            row.invoice_number
          );
        }

        updatedInvoicesCount++;
        affectedPeriods.set(`${row.gst_registration_id}:${row.return_period}`, {
          gstinId: row.gst_registration_id,
          period: row.return_period,
        });
      }
    });
    tx();

    for (const pair of affectedPeriods.values()) {
      runSalesVerification(pair.gstinId, pair.period, u.userId, u.username);
    }

    const primaryResolved = resolveSupplyClassification(cls, {
      sourceTaxablePaise: inv.source_taxable_paise || 0,
      isInterstatePos: Boolean(inv.place_of_supply && reg.state_code && inv.place_of_supply !== reg.state_code),
      existingIrn: inv.irn,
    });
    logAuditEvent(
      u.userId,
      u.username,
      'CLASSIFY_SALES_SUPPLY',
      'sales_invoices',
      id,
      { customer_category: inv.customer_category, supply_category: inv.supply_category },
      { classification: cls, clarification: clarificationNote, applyToParty: shouldApplyToParty, updatedInvoicesCount }
    );
    res.json({
      ok: true,
      customer_category: primaryResolved.customerCategory,
      supply_category: primaryResolved.supplyCategory,
      clarification_note: clarificationNote || inv.clarification_note || null,
      appliedToParty: shouldApplyToParty,
      updatedInvoicesCount,
    });
  });

  app.delete('/api/sales/party-rules/:id', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM party_gst_classifications WHERE id = ?').get(id) as any;
    if (!existing) {
      res.status(404).json({ error: 'Party classification rule not found.' });
      return;
    }
    db.prepare('DELETE FROM party_gst_classifications WHERE id = ?').run(id);
    logAuditEvent(u.userId, u.username, 'DELETE_PARTY_CLASSIFICATION_RULE', 'party_gst_classifications', id, existing, null);
    res.json({ ok: true });
  });

  app.get('/api/discounts', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ discounts: [], notes: [] });
      return;
    }
    const discounts = db
      .prepare('SELECT * FROM discounts WHERE gst_registration_id = ? AND return_period = ? ORDER BY note_date')
      .all(gstinId, period);
    const notes = db
      .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ? ORDER BY note_date')
      .all(gstinId, period);
    res.json({ discounts, notes });
  });

  app.post('/api/discounts/:id/approve-treatment', requireAuth, requirePerm('can_review'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    const { treatment } = req.body; // 'Commercial Only' or 'GST Credit Note'
    const row = db.prepare('SELECT * FROM discounts WHERE id = ?').get(id) as any;
    if (!row) {
      res.status(404).json({ error: 'Discount record not found' });
      return;
    }
    if (treatment === 'Commercial Only') {
      db.prepare("UPDATE discounts SET gst_adjustable_value_paise = 0, igst_paise = 0, cgst_paise = 0, sgst_paise = 0, statutory_status = 'Verified Commercial Only', approved_by = ? WHERE id = ?").run(
        u.userId,
        id
      );
    } else {
      let igst = row.igst_paise || 0;
      let cgst = row.cgst_paise || 0;
      let sgst = row.sgst_paise || 0;
      const adjVal = row.accounting_value_paise || 0;
      if (igst + cgst + sgst === 0 && adjVal > 0) {
        const reg = db.prepare('SELECT state_code FROM gst_registrations WHERE id = ?').get(row.gst_registration_id) as { state_code: string } | undefined;
        const orig = row.original_invoice_id
          ? (db.prepare('SELECT * FROM sales_invoices WHERE id = ?').get(row.original_invoice_id) as any)
          : null;
        if (orig && orig.source_taxable_paise > 0 && orig.source_igst_paise + orig.source_cgst_paise + orig.source_sgst_paise > 0) {
          const ratio = adjVal / orig.source_taxable_paise;
          igst = Math.round(orig.source_igst_paise * ratio);
          cgst = Math.round(orig.source_cgst_paise * ratio);
          sgst = Math.round(orig.source_sgst_paise * ratio);
        } else {
          const custState = row.customer_gstin ? String(row.customer_gstin).slice(0, 2) : reg?.state_code;
          const isInter = Boolean(custState && reg?.state_code && custState !== reg.state_code);
          const totalTax = Math.round((adjVal * 18) / 100);
          if (isInter) {
            igst = totalTax;
          } else {
            cgst = Math.round(totalTax / 2);
            sgst = totalTax - cgst;
          }
        }
      }
      db.prepare(
        "UPDATE discounts SET gst_adjustable_value_paise = ?, igst_paise = ?, cgst_paise = ?, sgst_paise = ?, statutory_status = 'Approved GST Credit Note', approved_by = ? WHERE id = ?"
      ).run(adjVal, igst, cgst, sgst, u.userId, id);
    }
    logAuditEvent(u.userId, u.username, 'APPROVE_DISCOUNT_TREATMENT', 'discounts', id, { status: row.statutory_status }, { treatment });
    res.json({ ok: true });
  });

  app.get('/api/purchases', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ rows: [], summary: null, otherPeriodsWithPurchases: [], otherPeriodsWith2B: [] });
      return;
    }
    const rows = db
      .prepare(
        `SELECT p.*,
                g.invoice_number as gstr2b_invoice_number,
                g.invoice_date as gstr2b_invoice_date,
                g.taxable_paise as gstr2b_taxable_paise,
                g.igst_paise as gstr2b_igst_paise,
                g.cgst_paise as gstr2b_cgst_paise,
                g.sgst_paise as gstr2b_sgst_paise,
                g.cess_paise as gstr2b_cess_paise,
                g.itc_availability_portal as gstr2b_itc_available,
                g.problem_category as gstr2b_problem_category,
                g.problem_summary as gstr2b_problem_summary
         FROM purchase_invoices p
         LEFT JOIN gstr2b_records g ON g.id = p.matched_gstr2b_id
         WHERE p.gst_registration_id = ? AND p.return_period = ?
         ORDER BY p.invoice_date, p.invoice_number`
      )
      .all(gstinId, period) as any[];

    const otherPeriodsWithPurchases = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM purchase_invoices
         WHERE gst_registration_id = ? AND return_period != ?
         GROUP BY return_period ORDER BY return_period DESC`
      )
      .all(gstinId, period);
    const otherPeriodsWith2B = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM gstr2b_records
         WHERE gst_registration_id = ? AND return_period != ?
         GROUP BY return_period ORDER BY return_period DESC`
      )
      .all(gstinId, period);

    const summary = {
      total: rows.length,
      verified: rows.filter((r) => r.verification_status === 'Verified').length,
      exceptions: rows.filter((r) => r.verification_status === 'Exception').length,
      pending: rows.filter((r) => !['Verified', 'Exception'].includes(r.verification_status || '')).length,
      rcm: rows.filter((r) => r.is_rcm_applicable === 1).length,
      blocked175: rows.filter((r) => r.sec17_5_blocked_flag === 1).length,
      matchedIn2B: rows.filter((r) =>
        ['Fully Matched', 'Matched (Within Tolerance)', 'Partially Matched (Normalized Inv)', 'Matched via Value & Date (Verify Inv No)', 'Manually Approved Match'].includes(
          r.gstr2b_match_status || ''
        )
      ).length,
      missingIn2B: rows.filter((r) => !r.is_rcm_applicable && r.gstr2b_match_status === 'Missing in GSTR-2B').length,
      totalTaxablePaise: rows.reduce((a, r) => a + Number(r.source_taxable_paise || 0), 0),
      totalTaxPaise: rows.reduce(
        (a, r) => a + Number(r.source_igst_paise || 0) + Number(r.source_cgst_paise || 0) + Number(r.source_sgst_paise || 0) + Number(r.source_cess_paise || 0),
        0
      ),
    };
    res.json({ rows, summary, otherPeriodsWithPurchases, otherPeriodsWith2B });
  });

  app.post('/api/purchases/verify', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period, toleranceRupees } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    const tolNum = Number(toleranceRupees ?? 1);
    const tolPaise = Number.isFinite(tolNum) ? Math.max(0, Math.round(tolNum * 100)) : 100;
    try {
      const reconCounts = runGstr2bReconciliation(gstIdNum, String(period), tolPaise, u.userId, u.username);
      const db = getDb();
      const otherPeriodsWithPurchases = db
        .prepare(
          `SELECT return_period, COUNT(*) as count
           FROM purchase_invoices
           WHERE gst_registration_id = ? AND return_period != ?
           GROUP BY return_period ORDER BY return_period DESC`
        )
        .all(gstIdNum, String(period));
      res.json({
        ...(reconCounts.purchaseVerification || { total: 0, verifiedCount: 0, exceptionCount: 0, rcmCount: 0, blocked175Count: 0, rule37RiskCount: 0 }),
        gstr2bReconciliation: reconCounts,
        otherPeriodsWithPurchases,
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/einvoices', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({
        einvoices: [],
        ewayBills: [],
        missingFromIrp: [],
        salesMissingIrn: [],
        discountsMissingIrn: [],
        dispatchesMissingEwb: [],
        summary: {
          irnTotal: 0,
          irnMatchedSales: 0,
          irnMatchedDiscounts: 0,
          irnMismatches: 0,
          irnMissingInBooks: 0,
          booksMissingIrn: 0,
          ewbTotal: 0,
          ewbMatched: 0,
          ewbMismatches: 0,
          ewbMissingInBooks: 0,
          dispatchesMissingEwb: 0,
        },
        regGstin: '',
      });
      return;
    }
    const reg = db.prepare('SELECT id, gstin, state_name FROM gst_registrations WHERE id = ?').get(gstinId) as any;

    const einvoices = db
      .prepare('SELECT * FROM einvoice_records WHERE gst_registration_id = ? AND return_period = ? ORDER BY document_date DESC, id DESC')
      .all(gstinId, period) as any[];
    const ewayBills = db
      .prepare('SELECT * FROM eway_bills WHERE gst_registration_id = ? AND return_period = ? ORDER BY ewb_date DESC, id DESC')
      .all(gstinId, period) as any[];
    const allSales = db
      .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? AND is_cancelled = 0 ORDER BY invoice_date, invoice_number')
      .all(gstinId, period) as any[];
    const discounts = db
      .prepare('SELECT * FROM discounts WHERE gst_registration_id = ? AND return_period = ? ORDER BY note_date, note_number')
      .all(gstinId, period) as any[];
    const stockTransfers = db
      .prepare('SELECT * FROM stock_transfers WHERE from_gst_registration_id = ? AND return_period = ? ORDER BY transfer_date, challan_or_invoice_no')
      .all(gstinId, period) as any[];

    const salesHsn = new Map<number, string>();
    const itemRows = db
      .prepare(
        `SELECT si.sales_invoice_id, si.hsn_code FROM sales_items si
         JOIN sales_invoices s ON s.id = si.sales_invoice_id
         WHERE s.gst_registration_id = ? AND s.return_period = ?`
      )
      .all(gstinId, period) as any[];
    for (const r of itemRows) {
      if (!salesHsn.has(r.sales_invoice_id) && r.hsn_code) salesHsn.set(r.sales_invoice_id, String(r.hsn_code));
    }

    const activeIrnKeys = new Set<string>(
      einvoices
        .filter((e) => !String(e.irn_status || '').toLowerCase().includes('cancel'))
        .map((e) => e.normalized_document_number || normalizeInvoiceNumber(e.document_number))
    );
    const activeEwbKeys = new Set<string>(
      ewayBills
        .filter((w) => !['cancelled', 'rejected'].some((k) => String(w.ewb_status || '').toLowerCase().includes(k)))
        .map((w) => w.normalized_document_number || normalizeInvoiceNumber(w.document_number))
    );

    const regGstinUpper = String(reg?.gstin || '').toUpperCase();
    const isInternalSale = (s: any) =>
      ['Stock Transfer (Same GSTIN)', 'Self Consumption'].includes(String(s.customer_category || '')) ||
      ['Intra-GSTIN Stock Transfer', 'Self Consumption'].includes(String(s.supply_category || '')) ||
      (s.customer_gstin && regGstinUpper && String(s.customer_gstin).toUpperCase() === regGstinUpper);

    const salesMissingIrn = allSales.filter((s) => {
      if (isInternalSale(s)) return false;
      if (!['B2B', 'Export', 'SEZ', 'Deemed Export', 'Registered'].includes(s.customer_category)) return false;
      const key = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
      return einvoices.length > 0 ? !activeIrnKeys.has(key) : !(activeIrnKeys.has(key) || s.irn);
    });

    const discountsMissingIrn = discounts.filter((d) => {
      if ((d.gst_adjustable_value_paise || 0) <= 0 || d.statutory_status === 'Verified Commercial Only') return false;
      if (!d.customer_gstin || String(d.customer_gstin).toUpperCase() === regGstinUpper) return false;
      return !activeIrnKeys.has(normalizeInvoiceNumber(d.note_number));
    });

    const dispatchesMissingEwb: any[] = [];
    if (ewayBills.length > 0) {
      for (const s of allSales) {
        if (s.customer_category === 'Self Consumption' || s.supply_category === 'Self Consumption') continue;
        const hsn = salesHsn.get(s.id) || '';
        if (hsn.startsWith('99')) continue;
        const totalVal = s.source_total_paise || s.source_taxable_paise;
        if (totalVal <= 5000000) continue;
        const key = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
        if (!activeEwbKeys.has(key)) {
          dispatchesMissingEwb.push({
            id: `SLS-${s.id}`,
            source: isInternalSale(s) ? 'Stock Transfer (Sales Reg)' : 'Sales Register',
            document_number: s.invoice_number,
            document_date: s.invoice_date,
            party_name: s.customer_name,
            party_gstin: s.customer_gstin || 'B2C',
            hsn_code: hsn,
            total_value_paise: totalVal,
          });
        }
      }
      for (const st of stockTransfers) {
        if (String(st.reconciliation_status || '').startsWith('Self Consumption')) continue;
        if (String(st.hsn_code || '').startsWith('99')) continue;
        const totalVal = st.taxable_paise + st.igst_paise + st.cgst_paise + st.sgst_paise;
        if (totalVal <= 5000000) continue;
        if (!activeEwbKeys.has(normalizeInvoiceNumber(st.challan_or_invoice_no))) {
          dispatchesMissingEwb.push({
            id: `ST-${st.id}`,
            source: 'Stock Transfer',
            document_number: st.challan_or_invoice_no,
            document_date: st.transfer_date,
            party_name: st.to_branch_name,
            party_gstin: st.to_gstin || regGstinUpper,
            hsn_code: st.hsn_code,
            total_value_paise: totalVal,
          });
        }
      }
    }

    const salesByNorm = new Map<string, any>();
    for (const s of allSales) {
      const k = s.normalized_invoice_number || normalizeInvoiceNumber(s.invoice_number);
      if (k && !salesByNorm.has(k)) salesByNorm.set(k, s);
    }
    const discByNorm = new Map<string, any>();
    for (const d of discounts) {
      const k = normalizeInvoiceNumber(d.note_number);
      if (k && !discByNorm.has(k)) discByNorm.set(k, d);
    }
    const cdnByNorm = new Map<string, any>();
    const cdns = db
      .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ?')
      .all(gstinId, period) as any[];
    for (const c of cdns) {
      const k = normalizeInvoiceNumber(c.note_number);
      if (k && !cdnByNorm.has(k)) cdnByNorm.set(k, c);
    }

    const enrichedEinvoices = einvoices.map((e) => {
      const key = e.normalized_document_number || normalizeInvoiceNumber(e.document_number);
      const docType = String(e.document_type || 'INV').toUpperCase();
      const s = docType === 'INV' ? salesByNorm.get(key) : null;
      const d = discByNorm.get(key) || cdnByNorm.get(key);
      let bookTotalPaise: number | null = null;
      let bookTaxablePaise: number | null = null;
      let bookTaxPaise: number | null = null;
      if (s) {
        const sTax = (s.source_igst_paise || 0) + (s.source_cgst_paise || 0) + (s.source_sgst_paise || 0) + (s.source_cess_paise || 0);
        bookTaxablePaise = s.source_taxable_paise || 0;
        bookTaxPaise = sTax;
        bookTotalPaise = (s.source_total_paise || 0) > 0 ? s.source_total_paise : bookTaxablePaise + sTax;
      } else if (d) {
        const dTaxable = d.gst_adjustable_value_paise ?? d.taxable_paise ?? 0;
        const dTax = (d.igst_paise || 0) + (d.cgst_paise || 0) + (d.sgst_paise || 0) + (d.cess_paise || 0);
        bookTaxablePaise = dTaxable;
        bookTaxPaise = dTax;
        bookTotalPaise = dTaxable + dTax;
      }
      return {
        ...e,
        book_total_paise: bookTotalPaise,
        book_taxable_paise: bookTaxablePaise,
        book_tax_paise: bookTaxPaise,
      };
    });

    const summary = {
      irnTotal: einvoices.length,
      irnMatchedSales: einvoices.filter((e) => e.reconciliation_status === 'Matched with Sales Register').length,
      irnMatchedDiscounts: einvoices.filter((e) => e.reconciliation_status === 'Matched with Discount / Credit Note').length,
      irnMismatches: einvoices.filter((e) =>
        [
          'Value / Tax Mismatch',
          'Total Value Mismatch',
          'Buyer GSTIN Mismatch',
          'Cancelled IRN — Invoice Active in Books',
          'Active IRN — Invoice Cancelled in Books',
          'Commercial Discount Has Active IRN',
          'Commercial Note with Active IRN',
        ].includes(e.reconciliation_status || '')
      ).length,
      irnMissingInBooks: einvoices.filter((e) => e.reconciliation_status === 'Missing in Sales & Discount Registers').length,
      booksMissingIrn: salesMissingIrn.length + discountsMissingIrn.length,
      ewbTotal: ewayBills.length,
      ewbMatched: ewayBills.filter((w) => String(w.reconciliation_status || '').startsWith('Matched with')).length,
      ewbMismatches: ewayBills.filter(
        (w) =>
          !String(w.reconciliation_status || '').startsWith('Matched with') &&
          !['Missing in Sales & Discount Registers', 'Cancelled EWB (Not in Books)', 'Unmatched'].includes(w.reconciliation_status || '')
      ).length,
      ewbMissingInBooks: ewayBills.filter((w) => w.reconciliation_status === 'Missing in Sales & Discount Registers').length,
      dispatchesMissingEwb: dispatchesMissingEwb.length,
    };

    res.json({
      einvoices: enrichedEinvoices,
      ewayBills,
      missingFromIrp: salesMissingIrn,
      salesMissingIrn,
      discountsMissingIrn,
      dispatchesMissingEwb,
      summary,
      regGstin: reg?.gstin || '',
    });
  });

  app.post('/api/einvoices/reconcile', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period, toleranceRupees } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0) {
      res.status(400).json({ error: 'Valid gstinId is required.' });
      return;
    }
    const tolNum = Number(toleranceRupees ?? 1);
    const tolPaise = Number.isFinite(tolNum) ? Math.max(0, Math.round(tolNum * 100)) : 100;
    try {
      const result = runIrnAndEwayBillVerification(gstIdNum, String(period || '102026'), tolPaise, u.userId, u.username);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/stock-transfers', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ rows: [] });
      return;
    }
    const rows = db
      .prepare('SELECT * FROM stock_transfers WHERE (from_gst_registration_id = ? OR to_gst_registration_id = ?) AND return_period = ? ORDER BY transfer_date DESC, id DESC')
      .all(gstinId, gstinId, period);
    res.json({ rows });
  });

  app.post('/api/stock-transfers', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const {
      gstinId,
      period,
      transfer_type,
      challan_or_invoice_no,
      transfer_date,
      to_branch_name,
      to_gstin,
      hsn_code,
      product_description,
      quantity,
      uqc,
      taxable_value,
      gst_rate,
    } = req.body || {};

    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0) {
      res.status(400).json({ error: 'Source GSTIN registration is required.' });
      return;
    }
    const fromReg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstIdNum) as any;
    if (!fromReg) {
      res.status(404).json({ error: 'Source GSTIN registration not found.' });
      return;
    }
    if (!String(challan_or_invoice_no || '').trim() || !String(transfer_date || '').trim() || !String(to_branch_name || '').trim()) {
      res.status(400).json({ error: 'Challan/Document No, Transfer Date, and Recipient Branch/Unit are required.' });
      return;
    }

    const typeStr = String(transfer_type || 'Intra-GSTIN Stock Transfer');
    const isInternalSameGstin = typeStr === 'Intra-GSTIN Stock Transfer' || typeStr === 'Self Consumption';
    const cleanToGstin = isInternalSameGstin ? fromReg.gstin : String(to_gstin || '').trim().toUpperCase();
    if (!isInternalSameGstin) {
      const check = validateGstin(cleanToGstin);
      if (!check.valid) {
        res.status(400).json({ error: `Invalid recipient GSTIN for Inter-GSTIN Stock Transfer: ${check.reason}` });
        return;
      }
      if (cleanToGstin === fromReg.gstin) {
        res.status(400).json({ error: 'Recipient GSTIN matches source GSTIN; choose Intra-GSTIN Stock Transfer or Self Consumption.' });
        return;
      }
    }

    const taxableNum = Number(taxable_value || 0);
    const rateNum = isInternalSameGstin ? 0 : Number(gst_rate ?? 18);
    const qtyNum = Number(quantity || 1);
    if (!Number.isFinite(taxableNum) || taxableNum < 0 || !Number.isFinite(rateNum) || rateNum < 0 || !Number.isFinite(qtyNum) || qtyNum <= 0) {
      res.status(400).json({ error: 'Taxable value, GST rate, and quantity must be valid numbers.' });
      return;
    }

    const toReg = isInternalSameGstin
      ? fromReg
      : (db.prepare('SELECT * FROM gst_registrations WHERE UPPER(gstin) = UPPER(?)').get(cleanToGstin) as any);
    const taxablePaise = Math.round(taxableNum * 100);
    const totalTaxPaise = isInternalSameGstin ? 0 : Math.round((taxablePaise * rateNum) / 100);
    const isInterState = !isInternalSameGstin && cleanToGstin.slice(0, 2) !== fromReg.state_code;
    const igstPaise = isInterState ? totalTaxPaise : 0;
    const cgstPaise = !isInterState && !isInternalSameGstin ? Math.round(totalTaxPaise / 2) : 0;
    const sgstPaise = !isInterState && !isInternalSameGstin ? totalTaxPaise - cgstPaise : 0;

    const reconStatus =
      typeStr === 'Self Consumption'
        ? 'Self Consumption'
        : isInternalSameGstin
          ? 'Intra-GSTIN (Non-Taxable)'
          : 'Inter-GSTIN (Taxable B2B)';

    try {
      const r = db
        .prepare(
          `INSERT INTO stock_transfers (
             from_gst_registration_id, to_gst_registration_id, from_branch_name, to_branch_name, to_gstin,
             return_period, challan_or_invoice_no, transfer_date, hsn_code, product_description,
             quantity_milli, uqc, taxable_paise, igst_paise, cgst_paise, sgst_paise, receipt_confirmed, reconciliation_status
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          fromReg.id,
          toReg?.id || null,
          fromReg.state_name,
          String(to_branch_name).trim(),
          cleanToGstin,
          String(period || '102026'),
          String(challan_or_invoice_no).trim(),
          String(transfer_date),
          String(hsn_code || '25232910').trim(),
          String(product_description || typeStr).trim(),
          Math.round(qtyNum * 1000),
          String(uqc || 'NOS').trim().toUpperCase(),
          taxablePaise,
          igstPaise,
          cgstPaise,
          sgstPaise,
          isInternalSameGstin ? 1 : 0,
          reconStatus
        );

      logAuditEvent(u.userId, u.username, 'CREATE_STOCK_TRANSFER', 'stock_transfers', Number(r.lastInsertRowid), null, {
        transfer_type: typeStr,
        challan_or_invoice_no,
        to_gstin: cleanToGstin,
      });
      res.json({ id: Number(r.lastInsertRowid) });
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE')) {
        res.status(409).json({ error: `Stock transfer challan/invoice '${String(challan_or_invoice_no).trim()}' already exists under this GSTIN.` });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/stock-transfers/:id/confirm', requireAuth, requirePerm('can_review'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM stock_transfers WHERE id = ?').get(id) as any;
    if (!existing) {
      res.status(404).json({ error: 'Stock transfer record not found.' });
      return;
    }
    db.prepare("UPDATE stock_transfers SET receipt_confirmed = 1, receipt_date = COALESCE(receipt_date, date('now')) WHERE id = ?").run(id);
    logAuditEvent(u.userId, u.username, 'CONFIRM_STOCK_TRANSFER_RECEIPT', 'stock_transfers', id, { receipt_confirmed: existing.receipt_confirmed }, { receipt_confirmed: 1 });
    res.json({ ok: true });
  });

  // --- GSTR-1, GSTR-1A, GSTR-2B, IMS, ITC, RCM, GSTR-3B ---
  app.get('/api/gstr1', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({
        returnPeriod: null,
        tables: [],
        hsnSummary: [],
        gstDiscounts: [],
        commercialDiscounts: [],
        creditNotes: [],
        internalTransfersAndSelfUse: [],
      });
      return;
    }
    const reg = db.prepare('SELECT * FROM gst_registrations WHERE id = ?').get(gstinId) as any;
    const rp = db.prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?').get(gstinId, period) as any;
    const tables = rp
      ? db.prepare('SELECT * FROM gstr1_returns WHERE return_period_id = ? AND version_number = ? ORDER BY table_code').all(rp.id, rp.current_version)
      : [];
    const hsnSummary = reg
      ? db
          .prepare(
            `SELECT si.hsn_code, s.customer_category, si.uqc, SUM(si.quantity_milli) as qty_milli,
                    SUM(si.taxable_paise) as taxable_paise, SUM(si.source_igst_paise) as igst_paise,
                    SUM(si.source_cgst_paise) as cgst_paise, SUM(si.source_sgst_paise) as sgst_paise
             FROM sales_items si JOIN sales_invoices s ON s.id = si.sales_invoice_id
             WHERE s.gst_registration_id = ? AND s.return_period = ? AND s.is_cancelled = 0
               AND s.customer_category NOT IN ('Self Consumption', 'Stock Transfer (Same GSTIN)')
               AND COALESCE(s.supply_category, '') NOT IN ('Self Consumption', 'Intra-GSTIN Stock Transfer')
               AND (s.customer_gstin IS NULL OR UPPER(s.customer_gstin) != UPPER(?))
             GROUP BY si.hsn_code, s.customer_category, si.uqc`
          )
          .all(gstinId, period, reg.gstin)
      : [];

    const gstDiscounts = db
      .prepare(
        `SELECT * FROM discounts
         WHERE gst_registration_id = ? AND return_period = ?
           AND gst_adjustable_value_paise > 0
           AND statutory_status != 'Verified Commercial Only'
         ORDER BY note_date`
      )
      .all(gstinId, period);
    const commercialDiscounts = db
      .prepare(
        `SELECT * FROM discounts
         WHERE gst_registration_id = ? AND return_period = ?
           AND (gst_adjustable_value_paise = 0 OR statutory_status = 'Verified Commercial Only')
         ORDER BY note_date`
      )
      .all(gstinId, period);
    const creditNotes = db
      .prepare('SELECT * FROM credit_debit_notes WHERE gst_registration_id = ? AND return_period = ? ORDER BY note_date')
      .all(gstinId, period);

    const internalSales = reg
      ? (db
          .prepare(
            `SELECT invoice_number as doc_no, invoice_date as doc_date, customer_name as party, customer_gstin as gstin,
                    COALESCE(supply_category, customer_category) as classification, source_taxable_paise as value_paise,
                    (source_igst_paise + source_cgst_paise + source_sgst_paise) as tax_paise
             FROM sales_invoices
             WHERE gst_registration_id = ? AND return_period = ? AND is_cancelled = 0
               AND (customer_category IN ('Self Consumption', 'Stock Transfer (Same GSTIN)')
                    OR supply_category IN ('Self Consumption', 'Intra-GSTIN Stock Transfer')
                    OR UPPER(COALESCE(customer_gstin, '')) = UPPER(?))`
          )
          .all(gstinId, period, reg.gstin) as any[])
      : [];
    const seenInternalDocs = new Set(internalSales.map((x) => normalizeInvoiceNumber(x.doc_no)));
    const internalTransfers = reg
      ? (db
          .prepare(
            `SELECT challan_or_invoice_no as doc_no, transfer_date as doc_date, to_branch_name as party, to_gstin as gstin,
                    reconciliation_status as classification, taxable_paise as value_paise,
                    (igst_paise + cgst_paise + sgst_paise) as tax_paise
             FROM stock_transfers
             WHERE from_gst_registration_id = ? AND return_period = ? AND UPPER(to_gstin) = UPPER(?)`
          )
          .all(gstinId, period, reg.gstin) as any[]).filter((t) => !seenInternalDocs.has(normalizeInvoiceNumber(t.doc_no)))
      : [];

    res.json({
      returnPeriod: rp,
      tables,
      hsnSummary,
      gstDiscounts,
      commercialDiscounts,
      creditNotes,
      internalTransfersAndSelfUse: [...internalSales, ...internalTransfers],
    });
  });

  app.post('/api/gstr1/prepare', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    try {
      const tables = prepareGstr1Return(gstIdNum, String(period), u.userId, u.username);
      res.json({ tables });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/gstr1/prepare-all', requireAuth, requirePerm('can_prepare'), async (req, res) => {
    const u = (req as any).user;
    const period = String(req.body?.period || '102026');
    try {
      const files = await generateAllGstinGstr1ExcelFiles({
        returnPeriod: period,
        actorUserId: u.userId,
        actorUsername: u.username,
        allowDraft: true,
      });
      res.json({ period, files });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/gstr1/download-all-zip', requireAuth, requirePerm('can_export'), async (req, res) => {
    const u = (req as any).user;
    const period = String(req.query.period || '102026');
    try {
      const zipBundle = await buildGstr1AllZipBuffer(period, u.userId, u.username);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${zipBundle.filename}"`);
      res.send(zipBundle.buffer);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/gstr1a', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ rows: [] });
      return;
    }
    const rows = db
      .prepare('SELECT * FROM gstr1a_returns WHERE gst_registration_id = ? AND return_period = ? ORDER BY id DESC')
      .all(gstinId, period);
    res.json({ rows });
  });

  app.post('/api/gstr1a', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const db = getDb();
    const { gstinId, period, original_invoice_number, amendment_reason, revised_invoice_number, original_taxable, revised_taxable, diff_igst, diff_cgst, diff_sgst } = req.body || {};
    const gstIdNum = Number(gstinId);
    const origNum = Number(original_taxable);
    const revNum = Number(revised_taxable);
    const dIgst = Number(diff_igst || 0);
    const dCgst = Number(diff_cgst || 0);
    const dSgst = Number(diff_sgst || 0);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !String(period || '').trim()) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    if (!String(original_invoice_number || '').trim() || !String(amendment_reason || '').trim()) {
      res.status(400).json({ error: 'Original Invoice No and Amendment Reason are required.' });
      return;
    }
    if (!Number.isFinite(origNum) || !Number.isFinite(revNum) || !Number.isFinite(dIgst) || !Number.isFinite(dCgst) || !Number.isFinite(dSgst)) {
      res.status(400).json({ error: 'Original and Revised taxable/tax amounts must be valid numbers.' });
      return;
    }
    const origP = Math.round(origNum * 100);
    const revP = Math.round(revNum * 100);
    try {
      const r = db
        .prepare(
          `INSERT INTO gstr1a_returns (gst_registration_id, return_period, original_invoice_number, amendment_reason, revised_invoice_number, original_taxable_paise, revised_taxable_paise, diff_taxable_paise, diff_igst_paise, diff_cgst_paise, diff_sgst_paise, approval_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Approved')`
        )
        .run(
          gstIdNum,
          String(period),
          String(original_invoice_number).trim(),
          String(amendment_reason).trim(),
          String(revised_invoice_number || original_invoice_number).trim(),
          origP,
          revP,
          revP - origP,
          Math.round(dIgst * 100),
          Math.round(dCgst * 100),
          Math.round(dSgst * 100)
        );
      res.json({ id: r.lastInsertRowid });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/gstr2b', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({
        records: [],
        purchaseSide: [],
        missingIn2B: [],
        summary: null,
        otherPeriodsWith2B: [],
        otherPeriodsWithPurchases: [],
      });
      return;
    }
    const records = db
      .prepare(
        `SELECT g.*,
                p.invoice_number as book_invoice_number,
                p.invoice_date as book_invoice_date,
                p.supplier_gstin as book_supplier_gstin,
                p.supplier_name as book_supplier_name,
                p.source_taxable_paise as book_taxable_paise,
                p.source_igst_paise as book_igst_paise,
                p.source_cgst_paise as book_cgst_paise,
                p.source_sgst_paise as book_sgst_paise,
                p.source_cess_paise as book_cess_paise,
                p.expense_category as book_expense_category,
                p.verification_status as book_verification_status,
                p.itc_eligibility_status as book_itc_eligibility_status
         FROM gstr2b_records g
         LEFT JOIN purchase_invoices p ON p.id = g.matched_purchase_id
         WHERE g.gst_registration_id = ? AND g.return_period = ?
         ORDER BY g.supplier_gstin, g.invoice_date, g.invoice_number`
      )
      .all(gstinId, period) as any[];

    const purchaseSide = db
      .prepare(
        `SELECT p.*,
                g.invoice_number as portal_invoice_number,
                g.invoice_date as portal_invoice_date,
                g.taxable_paise as portal_taxable_paise,
                g.igst_paise as portal_igst_paise,
                g.cgst_paise as portal_cgst_paise,
                g.sgst_paise as portal_sgst_paise,
                g.cess_paise as portal_cess_paise,
                g.match_status as portal_match_status,
                g.problem_category as portal_problem_category,
                g.problem_summary as portal_problem_summary
         FROM purchase_invoices p
         LEFT JOIN gstr2b_records g ON g.id = p.matched_gstr2b_id
         WHERE p.gst_registration_id = ? AND p.return_period = ?
         ORDER BY p.supplier_gstin, p.invoice_date, p.invoice_number`
      )
      .all(gstinId, period) as any[];

    const missingIn2B = purchaseSide.filter((p) => !p.is_rcm_applicable && !p.matched_gstr2b_id);

    const matchedStatuses = new Set([
      'Fully Matched',
      'Matched (Within Tolerance)',
      'Partially Matched (Normalized Inv)',
      'Matched via Value & Date (Verify Inv No)',
      'Manually Approved Match',
    ]);
    const isMatchedRec = (r: any) => matchedStatuses.has(r.match_status || '');

    const summary = {
      portalCount: records.length,
      portalTaxablePaise: records.reduce((a, r) => a + Number(r.taxable_paise || 0), 0),
      portalTaxPaise: records.reduce(
        (a, r) => a + Number(r.igst_paise || 0) + Number(r.cgst_paise || 0) + Number(r.sgst_paise || 0) + Number(r.cess_paise || 0),
        0
      ),
      booksCount: purchaseSide.length,
      booksTaxablePaise: purchaseSide.reduce((a, p) => a + Number(p.source_taxable_paise || 0), 0),
      booksTaxPaise: purchaseSide.reduce(
        (a, p) =>
          a +
          Number(p.source_igst_paise || 0) +
          Number(p.source_cgst_paise || 0) +
          Number(p.source_sgst_paise || 0) +
          Number(p.source_cess_paise || 0),
        0
      ),
      matchedCount: records.filter(isMatchedRec).length,
      discrepancyCount: records.filter(
        (r) => !isMatchedRec(r) && !['Probable Match (Review Required)', 'Missing in Purchase Register', 'Pending'].includes(r.match_status || '')
      ).length,
      probableCount: records.filter((r) => r.match_status === 'Probable Match (Review Required)').length,
      missingInBooksCount: records.filter((r) => r.match_status === 'Missing in Purchase Register').length,
      missingInBooksTaxPaise: records
        .filter((r) => r.match_status === 'Missing in Purchase Register')
        .reduce((a, r) => a + Number(r.igst_paise || 0) + Number(r.cgst_paise || 0) + Number(r.sgst_paise || 0) + Number(r.cess_paise || 0), 0),
      missingIn2BCount: missingIn2B.length,
      missingIn2BTaxPaise: missingIn2B.reduce(
        (a, p) =>
          a +
          Number(p.source_igst_paise || 0) +
          Number(p.source_cgst_paise || 0) +
          Number(p.source_sgst_paise || 0) +
          Number(p.source_cess_paise || 0),
        0
      ),
      rcmPurchaseCount: purchaseSide.filter((p) => p.is_rcm_applicable === 1).length,
    };

    const otherPeriodsWith2B = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM gstr2b_records
         WHERE gst_registration_id = ? AND return_period != ?
         GROUP BY return_period ORDER BY return_period DESC`
      )
      .all(gstinId, period);
    const otherPeriodsWithPurchases = db
      .prepare(
        `SELECT return_period, COUNT(*) as count
         FROM purchase_invoices
         WHERE gst_registration_id = ? AND return_period != ?
         GROUP BY return_period ORDER BY return_period DESC`
      )
      .all(gstinId, period);

    res.json({
      records,
      purchaseSide,
      missingIn2B,
      summary,
      otherPeriodsWith2B,
      otherPeriodsWithPurchases,
    });
  });

  app.post('/api/gstr2b/reconcile', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period, toleranceRupees } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    const tolNum = Number(toleranceRupees ?? 1);
    const tolPaise = Number.isFinite(tolNum) ? Math.max(0, Math.round(tolNum * 100)) : 100;
    try {
      const counts = runGstr2bReconciliation(gstIdNum, String(period), tolPaise, u.userId, u.username);
      res.json(counts);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/gstr2b/:id/manual-match', requireAuth, requirePerm('can_review'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid GSTR-2B record ID.' });
      return;
    }
    const existing = db.prepare('SELECT * FROM gstr2b_records WHERE id = ?').get(id) as any;
    if (!existing) {
      res.status(404).json({ error: 'GSTR-2B record not found.' });
      return;
    }
    const { action, purchaseId } = req.body || {};
    if (!['approve_match', 'reject', 'ims_pending'].includes(String(action))) {
      res.status(400).json({ error: 'Action must be approve_match, reject, or ims_pending.' });
      return;
    }

    const linkedPurchaseId = purchaseId ? Number(purchaseId) : existing.matched_purchase_id || null;
    const tx = db.transaction(() => {
      if (action === 'approve_match') {
        if (linkedPurchaseId) {
          const purch = db.prepare('SELECT * FROM purchase_invoices WHERE id = ? AND gst_registration_id = ?').get(linkedPurchaseId, existing.gst_registration_id) as any;
          if (!purch) throw new Error('Selected Purchase Register invoice does not belong to this GSTIN.');

          const tDiff = Number(purch.source_taxable_paise || 0) - Number(existing.taxable_paise || 0);
          const igDiff = Number(purch.source_igst_paise || 0) - Number(existing.igst_paise || 0);
          const cgDiff = Number(purch.source_cgst_paise || 0) - Number(existing.cgst_paise || 0);
          const sgDiff = Number(purch.source_sgst_paise || 0) - Number(existing.sgst_paise || 0);
          const pTax = Number(purch.source_igst_paise || 0) + Number(purch.source_cgst_paise || 0) + Number(purch.source_sgst_paise || 0) + Number(purch.source_cess_paise || 0);
          const gTax = Number(existing.igst_paise || 0) + Number(existing.cgst_paise || 0) + Number(existing.sgst_paise || 0) + Number(existing.cess_paise || 0);
          const xDiff = pTax - gTax;

          // Clear any old links for that purchase invoice first
          db.prepare('UPDATE gstr2b_records SET matched_purchase_id = NULL WHERE matched_purchase_id = ? AND id != ?').run(linkedPurchaseId, id);
          db.prepare('UPDATE purchase_invoices SET matched_gstr2b_id = NULL WHERE matched_gstr2b_id = ? AND id != ?').run(id, linkedPurchaseId);

          db.prepare(
            `UPDATE gstr2b_records
             SET matched_purchase_id = ?, match_status = 'Manually Approved Match', match_stage = 'Stage 6: Manual Review',
                 taxable_diff_paise = ?, tax_diff_paise = ?, igst_diff_paise = ?, cgst_diff_paise = ?, sgst_diff_paise = ?,
                 problem_category = 'Manual Reviewer Approved',
                 problem_summary = ?
             WHERE id = ?`
          ).run(
            linkedPurchaseId,
            tDiff,
            xDiff,
            igDiff,
            cgDiff,
            sgDiff,
            `Manually linked & approved by ${u.username} against Book Invoice "${purch.invoice_number}"`,
            id
          );

          db.prepare(
            `UPDATE purchase_invoices
             SET matched_gstr2b_id = ?, gstr2b_match_status = 'Manually Approved Match',
                 gstr2b_diff_reason = ?,
                 itc_eligibility_status = CASE WHEN sec17_5_blocked_flag = 1 THEN 'Blocked Sec 17(5)' ELSE 'Eligible' END
             WHERE id = ?`
          ).run(id, `Manually matched by ${u.username} to GSTR-2B "${existing.invoice_number}"`, linkedPurchaseId);

          db.prepare(
            `UPDATE itc_register
             SET gstr2b_record_id = ?,
                 eligibility_status = CASE WHEN eligibility_status IN ('Blocked Sec 17(5)', 'Reversed') THEN eligibility_status ELSE 'Eligible' END
             WHERE gst_registration_id = ? AND purchase_invoice_id = ?`
          ).run(id, existing.gst_registration_id, linkedPurchaseId);
        } else {
          db.prepare(
            `UPDATE gstr2b_records
             SET match_status = 'Manually Approved Match', match_stage = 'Stage 6: Manual Review',
                 problem_category = 'Manual Reviewer Approved',
                 problem_summary = COALESCE(problem_summary, 'Approved by reviewer')
             WHERE id = ?`
          ).run(id);
        }

        db.prepare(
          `UPDATE ims_actions
           SET recommended_action = 'Accept', actual_portal_action = 'Accept (Manually Approved)', updated_by = ?
           WHERE gstr2b_record_id = ?`
        ).run(u.userId, id);
        db.prepare(
          `UPDATE audit_exceptions
           SET status = 'Approved explanation', resolution_notes = ?
           WHERE gst_registration_id = ? AND return_period = ? AND audit_category = 'GSTR-2B Reconciliation' AND invoice_number = ? AND status = 'Open'`
        ).run(`Manually approved by ${u.username}`, existing.gst_registration_id, existing.return_period, existing.invoice_number);
      } else {
        const nextStatus = action === 'ims_pending' ? 'IMS Pending Action' : 'Pending Supplier Correction';
        const nextRec = action === 'ims_pending' ? 'Pending' : 'Reject';
        const summaryMsg =
          action === 'ims_pending'
            ? `Kept Pending in IMS by ${u.username} awaiting clarification/correction`
            : `Flagged for supplier correction / rejected by ${u.username}`;

        db.prepare(
          `UPDATE gstr2b_records
           SET match_status = ?, match_stage = 'Stage 6: Manual Review',
               problem_category = ?, problem_summary = ?
           WHERE id = ?`
        ).run(nextStatus, nextStatus, summaryMsg, id);

        if (linkedPurchaseId) {
          db.prepare(
            `UPDATE purchase_invoices
             SET gstr2b_match_status = ?, gstr2b_diff_reason = ?,
                 itc_eligibility_status = CASE WHEN sec17_5_blocked_flag = 1 THEN 'Blocked Sec 17(5)' ELSE 'Pending Verification' END
             WHERE id = ?`
          ).run(nextStatus, summaryMsg, linkedPurchaseId);
          db.prepare(
            `UPDATE itc_register
             SET eligibility_status = CASE WHEN eligibility_status IN ('Blocked Sec 17(5)', 'Reversed') THEN eligibility_status ELSE 'Pending Verification' END
             WHERE gst_registration_id = ? AND purchase_invoice_id = ?`
          ).run(existing.gst_registration_id, linkedPurchaseId);
        }

        const gTax = Number(existing.igst_paise || 0) + Number(existing.cgst_paise || 0) + Number(existing.sgst_paise || 0) + Number(existing.cess_paise || 0);
        const existingIms = db.prepare('SELECT id FROM ims_actions WHERE gstr2b_record_id = ?').get(id);
        if (existingIms) {
          db.prepare(
            `UPDATE ims_actions SET recommended_action = ?, actual_portal_action = ?, reason = ?, updated_by = ? WHERE gstr2b_record_id = ?`
          ).run(nextRec, `${nextRec} (2B Review)`, summaryMsg, u.userId, id);
        } else {
          db.prepare(
            `INSERT INTO ims_actions (gst_registration_id, gstr2b_record_id, return_period, supplier_gstin, supplier_name, invoice_number, invoice_date, total_tax_paise, recommended_action, actual_portal_action, reason, updated_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            existing.gst_registration_id,
            id,
            existing.return_period,
            existing.supplier_gstin,
            existing.supplier_name,
            existing.invoice_number,
            existing.invoice_date,
            gTax,
            nextRec,
            `${nextRec} (2B Review)`,
            summaryMsg,
            u.userId
          );
        }
      }
    });
    tx();

    logAuditEvent(u.userId, u.username, 'MANUAL_2B_MATCH', 'gstr2b_records', id, null, { action, purchaseId: linkedPurchaseId });
    res.json({ ok: true });
  });

  app.get('/api/ims', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ rows: [] });
      return;
    }
    const rows = db
      .prepare('SELECT * FROM ims_actions WHERE gst_registration_id = ? AND return_period = ? ORDER BY id DESC')
      .all(gstinId, period);
    res.json({ rows });
  });

  app.post('/api/ims/:id/action', requireAuth, requirePerm('can_review'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid IMS record ID.' });
      return;
    }
    const existing = db.prepare('SELECT id FROM ims_actions WHERE id = ?').get(id);
    if (!existing) {
      res.status(404).json({ error: 'IMS record not found.' });
      return;
    }
    const { recommended_action, actual_portal_action, reviewer_approval } = req.body || {};
    if (!['Accept', 'Reject', 'Pending'].includes(String(recommended_action))) {
      res.status(400).json({ error: 'Recommended action must be Accept, Reject, or Pending.' });
      return;
    }
    db.prepare(
      `UPDATE ims_actions SET recommended_action = ?, actual_portal_action = ?, reviewer_approval = ?, reviewer_id = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(recommended_action, actual_portal_action || 'Not Recorded', reviewer_approval || 'Approved', u.userId, id);
    logAuditEvent(u.userId, u.username, 'UPDATE_IMS_ACTION', 'ims_actions', id, null, { recommended_action, actual_portal_action });
    res.json({ ok: true });
  });

  app.get('/api/itc', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ register: [], reversals: [], reclaims: [] });
      return;
    }
    const register = db
      .prepare(
        `SELECT i.*, p.invoice_number, p.supplier_name, p.supplier_gstin
         FROM itc_register i LEFT JOIN purchase_invoices p ON p.id = i.purchase_invoice_id
         WHERE i.gst_registration_id = ? AND i.return_period = ? ORDER BY i.id`
      )
      .all(gstinId, period);
    const reversals = db.prepare('SELECT * FROM itc_reversals WHERE gst_registration_id = ? AND return_period = ?').all(gstinId, period);
    const reclaims = db.prepare('SELECT * FROM itc_reclaims WHERE gst_registration_id = ? AND return_period = ?').all(gstinId, period);
    res.json({ register, reversals, reclaims });
  });

  app.post('/api/itc/:id/eligibility', requireAuth, requirePerm('can_review'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid ITC register ID.' });
      return;
    }
    const existing = db.prepare('SELECT id FROM itc_register WHERE id = ?').get(id);
    if (!existing) {
      res.status(404).json({ error: 'ITC register record not found.' });
      return;
    }
    const { eligibility_status, legal_basis, supporting_evidence } = req.body || {};
    const allowedStatuses = new Set(['Eligible', 'Ineligible', 'Blocked Sec 17(5)', 'Pending Verification', 'Reversed', 'Reclaimed']);
    if (!allowedStatuses.has(String(eligibility_status))) {
      res.status(400).json({ error: 'Invalid ITC eligibility status.' });
      return;
    }
    db.prepare(
      `UPDATE itc_register SET eligibility_status = ?, legal_basis = COALESCE(?, legal_basis), supporting_evidence = COALESCE(?, supporting_evidence), reviewer_id = ?, reviewed_at = datetime('now') WHERE id = ?`
    ).run(eligibility_status, legal_basis || null, supporting_evidence || null, u.userId, id);
    logAuditEvent(u.userId, u.username, 'UPDATE_ITC_ELIGIBILITY', 'itc_register', id, null, { eligibility_status });
    res.json({ ok: true });
  });

  app.get('/api/rcm', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ rows: [] });
      return;
    }
    const rows = db.prepare('SELECT * FROM rcm_register WHERE gst_registration_id = ? AND return_period = ?').all(gstinId, period);
    res.json({ rows });
  });

  app.get('/api/gstr3b', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ returnPeriod: null, tables: [], ledgers: [] });
      return;
    }
    const rp = db.prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?').get(gstinId, period) as any;
    const tables = rp
      ? db.prepare('SELECT * FROM gstr3b_returns WHERE return_period_id = ? AND version_number = ? ORDER BY id').all(rp.id, rp.current_version)
      : [];
    const ledgers = db.prepare('SELECT * FROM gst_ledgers WHERE gst_registration_id = ? AND return_period = ?').all(gstinId, period);
    res.json({ returnPeriod: rp, tables, ledgers });
  });

  app.post('/api/gstr3b/prepare', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    try {
      const tables = prepareGstr3bReturn(gstIdNum, String(period), u.userId, u.username);
      res.json({ tables });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Input Service Distributor (ISD - CGST Sec 2(61), Sec 20, Rule 39, Form GSTR-6) ---
  app.get('/api/isd', requireAuth, (req, res) => {
    const gstinId = req.query.gstinId ? Number(req.query.gstinId) : null;
    const period = String(req.query.period || '102026');
    try {
      const data = getIsdWorkspaceData(gstinId, period);
      res.json(data);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/isd/ratios', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { companyId, financialYear, period, ratios } = req.body || {};
    try {
      const db = getDb();
      const compId = Number(companyId) || (db.prepare('SELECT id FROM companies ORDER BY id LIMIT 1').get() as any)?.id;
      if (!compId) {
        res.status(400).json({ error: 'Company record not found.' });
        return;
      }
      const fy = String(financialYear || getFinancialYearFromPeriod(String(period || '102026')));
      const saved = saveIsdTurnoverRatios({
        companyId: compId,
        financialYear: fy,
        ratios: Array.isArray(ratios) ? ratios : [],
        actorUserId: u.userId,
        actorUsername: u.username,
      });
      res.json({ ok: true, saved });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/isd/services', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const b = req.body || {};
    try {
      const id = recordIsdInwardService({
        isdGstRegistrationId: Number(b.isdGstRegistrationId),
        returnPeriod: String(b.returnPeriod || '102026'),
        vendorGstin: String(b.vendorGstin || ''),
        vendorName: String(b.vendorName || ''),
        invoiceNumber: String(b.invoiceNumber || ''),
        invoiceDate: String(b.invoiceDate || ''),
        sacCode: b.sacCode ? String(b.sacCode) : '998311',
        serviceDescription: String(b.serviceDescription || 'Common Input Service'),
        taxablePaise: Math.round(Number(b.taxableValue || 0) * 100),
        igstPaise: Math.round(Number(b.igstAmount || 0) * 100),
        cgstPaise: Math.round(Number(b.cgstAmount || 0) * 100),
        sgstPaise: Math.round(Number(b.sgstAmount || 0) * 100),
        cessPaise: Math.round(Number(b.cessAmount || 0) * 100),
        isRcmService: Boolean(b.isRcmService),
        eligibilityStatus: b.eligibilityStatus === 'Ineligible / Blocked Sec 17(5)' ? 'Ineligible / Blocked Sec 17(5)' : 'Eligible',
        distributionBasis:
          b.distributionBasis === 'Direct Attributable'
            ? 'Direct Attributable'
            : b.distributionBasis === 'Equal Split'
              ? 'Equal Split'
              : 'Turnover Ratio (Rule 39)',
        directRecipientGstinId: b.directRecipientGstinId ? Number(b.directRecipientGstinId) : null,
        actorUserId: u.userId,
        actorUsername: u.username,
      });
      res.json({ id });
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE')) {
        res.status(409).json({ error: 'Duplicate vendor invoice number detected under this ISD GSTIN.' });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/isd/services/:id', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    try {
      const out = deleteIsdInwardService(Number(req.params.id), u.userId, u.username);
      res.json(out);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/isd/distribute', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { isdGstRegistrationId, period } = req.body || {};
    if (!isdGstRegistrationId) {
      res.status(400).json({ error: 'Please select an ISD GSTIN registration first.' });
      return;
    }
    try {
      const summary = runIsdRule39Distribution(Number(isdGstRegistrationId), String(period || '102026'), u.userId, u.username);
      res.json(summary);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- 22-Point Cross-Verification Audit & Exceptions ---
  app.get('/api/audit', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ results: [], exceptions: [] });
      return;
    }
    const results = db
      .prepare('SELECT * FROM reconciliation_results WHERE gst_registration_id = ? AND return_period = ? ORDER BY audit_code')
      .all(gstinId, period);
    const exceptions = db
      .prepare('SELECT * FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? ORDER BY severity, id DESC')
      .all(gstinId, period);
    res.json({ results, exceptions });
  });

  app.post('/api/audit/run', requireAuth, requirePerm('can_prepare'), (req, res) => {
    const u = (req as any).user;
    const { gstinId, period } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    try {
      const results = runMandatoryCrossVerification(gstIdNum, String(period), u.userId, u.username);
      res.json({ results });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/exceptions/:id/resolve', requireAuth, requirePerm('can_review'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid exception ID.' });
      return;
    }
    const {
      status,
      corrective_action,
      supporting_evidence,
      apply_statutory_tax,
      new_customer_gstin,
    } = req.body || {};

    const existing = db.prepare('SELECT * FROM audit_exceptions WHERE id = ?').get(id) as any;
    if (!existing) {
      res.status(404).json({ error: 'Exception not found' });
      return;
    }

    const targetStatus = status || 'Resolved';
    // Enforce Maker != Checker separation if assigned_user_id is set to current user
    if (
      existing.assigned_user_id &&
      existing.assigned_user_id === u.userId &&
      ['Resolved', 'Approved explanation', 'Corrected'].includes(targetStatus)
    ) {
      res.status(403).json({ error: 'Maker-Checker control: assigned preparer cannot approve their own exception resolution.' });
      return;
    }

    if (new_customer_gstin) {
      const gstinCheck = validateGstin(new_customer_gstin);
      if (!gstinCheck.valid) {
        res.status(400).json({ error: `Invalid rectified GSTIN: ${gstinCheck.reason}` });
        return;
      }
    }

    const tx = db.transaction(() => {
      // Optional direct invoice rectification
      if (apply_statutory_tax && existing.invoice_number) {
        const inv = db
          .prepare('SELECT * FROM sales_invoices WHERE gst_registration_id = ? AND return_period = ? AND invoice_number = ?')
          .get(existing.gst_registration_id, existing.return_period, existing.invoice_number) as any;
        if (inv) {
          db.prepare(
            `UPDATE sales_invoices
             SET source_igst_paise = calc_igst_paise,
                 source_cgst_paise = calc_cgst_paise,
                 source_sgst_paise = calc_sgst_paise,
                 source_cess_paise = calc_cess_paise,
                 source_total_paise = calc_total_paise,
                 verification_status = 'Verified'
             WHERE id = ?`
          ).run(inv.id);
          db.prepare(
            `UPDATE sales_items
             SET source_igst_paise = calc_igst_paise,
                 source_cgst_paise = calc_cgst_paise,
                 source_sgst_paise = calc_sgst_paise
             WHERE sales_invoice_id = ?`
          ).run(inv.id);
        }
      }

      if (new_customer_gstin && existing.invoice_number) {
        db.prepare(
          `UPDATE sales_invoices SET customer_gstin = ?
           WHERE gst_registration_id = ? AND return_period = ? AND invoice_number = ?`
        ).run(String(new_customer_gstin).trim().toUpperCase(), existing.gst_registration_id, existing.return_period, existing.invoice_number);
      }

      db.prepare(
        `UPDATE audit_exceptions
         SET status = ?,
             corrective_action = COALESCE(?, corrective_action),
             supporting_evidence = COALESCE(?, supporting_evidence),
             reviewer_id = ?,
             approval_date = datetime('now')
         WHERE id = ?`
      ).run(targetStatus, corrective_action || null, supporting_evidence || null, u.userId, id);

      if (supporting_evidence) {
        db.prepare('INSERT INTO exception_evidence (audit_exception_id, note, added_by) VALUES (?, ?, ?)').run(id, supporting_evidence, u.userId);
      }

      // If no open exceptions remain for this invoice, mark invoice Verified
      if (existing.invoice_number) {
        const remainingForInv = (
          db
            .prepare(
              `SELECT COUNT(*) as c FROM audit_exceptions
               WHERE gst_registration_id = ? AND return_period = ? AND invoice_number = ?
               AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')`
            )
            .get(existing.gst_registration_id, existing.return_period, existing.invoice_number) as { c: number }
        ).c;
        if (remainingForInv === 0) {
          db.prepare(
            `UPDATE sales_invoices SET verification_status = 'Verified'
             WHERE gst_registration_id = ? AND return_period = ? AND invoice_number = ?`
          ).run(existing.gst_registration_id, existing.return_period, existing.invoice_number);
        }
      }

      // Immediately refresh 22-point matrix (AUD-001..AUD-022) when rectified
      runMandatoryCrossVerification(existing.gst_registration_id, existing.return_period, u.userId, u.username);

      logAuditEvent(u.userId, u.username, 'RESOLVE_EXCEPTION', 'audit_exceptions', id, { status: existing.status }, {
        status: targetStatus,
        apply_statutory_tax: Boolean(apply_statutory_tax),
        new_customer_gstin: new_customer_gstin || null,
      });
    });

    try {
      tx();
      res.json({ ok: true, status: targetStatus });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Maker-Checker Return Approval, ARN Filing & Locking ---
  app.get('/api/approvals', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = Number(req.query.gstinId);
    const period = String(req.query.period || '102026');
    if (!Number.isFinite(gstinId) || gstinId <= 0) {
      res.json({ returnPeriod: null, history: [], filings: [] });
      return;
    }
    const rp = db.prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?').get(gstinId, period) as any;
    const history = rp
      ? db.prepare('SELECT a.*, u.full_name FROM approval_history a JOIN users u ON u.id = a.actor_id WHERE a.return_period_id = ? ORDER BY a.id DESC').all(rp.id)
      : [];
    const filings = db
      .prepare('SELECT * FROM filing_history WHERE gst_registration_id = ? AND return_period = ? ORDER BY id DESC')
      .all(gstinId, period);
    res.json({ returnPeriod: rp, history, filings });
  });

  app.post('/api/approvals/advance', requireAuth, (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const { gstinId, period, targetStage, remarks } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    if (!['Reviewer Approved', 'Final Approved'].includes(String(targetStage))) {
      res.status(400).json({ error: 'Invalid approval stage requested.' });
      return;
    }
    const rp = db.prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?').get(gstIdNum, String(period)) as any;
    if (!rp) {
      res.status(404).json({ error: 'Return period not found.' });
      return;
    }

    if (targetStage === 'Reviewer Approved' && !u.permissions.can_review) {
      res.status(403).json({ error: 'Only GST Reviewer or Admin can grant Reviewer Approval.' });
      return;
    }
    if (targetStage === 'Final Approved' && !u.permissions.can_approve) {
      res.status(403).json({ error: 'Only Approving Officer or Admin can grant Final Approval.' });
      return;
    }

    // Maker-Checker separation: check last preparer/reviewer on this version
    const priorMaker = db
      .prepare("SELECT actor_id FROM approval_history WHERE return_period_id = ? AND version_number = ? AND stage IN ('Prepared', 'Reviewer Approved') ORDER BY id DESC LIMIT 1")
      .get(rp.id, rp.current_version) as { actor_id: number } | undefined;

    if (priorMaker && priorMaker.actor_id === u.userId && targetStage === 'Final Approved' && u.roleCode !== 'ADMIN') {
      res.status(403).json({ error: 'Maker-Checker Violation: Final Approving Officer must be distinct from the Preparer/Reviewer.' });
      return;
    }

    if (targetStage === 'Reviewer Approved' || targetStage === 'Final Approved') {
      const openCrit = (
        db
          .prepare("SELECT COUNT(*) as c FROM audit_exceptions WHERE gst_registration_id = ? AND return_period = ? AND severity = 'Critical' AND status NOT IN ('Resolved', 'Approved explanation', 'Corrected')")
          .get(gstIdNum, String(period)) as { c: number }
      ).c;
      if (openCrit > 0) {
        res.status(400).json({ error: `Cannot approve: ${openCrit} unresolved Critical audit exception(s) remain.` });
        return;
      }
    }

    try {
      db.prepare('UPDATE return_periods SET status = ? WHERE id = ?').run(targetStage, rp.id);
      db.prepare(
        `INSERT INTO approval_history (return_period_id, version_number, return_type, stage, action, actor_id, actor_role, remarks)
         VALUES (?, ?, 'GSTR3B', ?, 'Approved', ?, ?, ?)`
      ).run(rp.id, rp.current_version, targetStage, u.userId, u.roleCode, remarks || null);

      logAuditEvent(u.userId, u.username, 'ADVANCE_APPROVAL', 'return_periods', rp.id, { status: rp.status }, { status: targetStage });
      res.json({ ok: true, status: targetStage });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/filing/record', requireAuth, requirePerm('can_approve'), async (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const { gstinId, period, returnType, arn, filedDate, lockPeriod } = req.body || {};
    const gstIdNum = Number(gstinId);
    if (!Number.isFinite(gstIdNum) || gstIdNum <= 0 || !period) {
      res.status(400).json({ error: 'Valid GSTIN and return period are required.' });
      return;
    }
    if (!String(arn || '').trim() || !String(filedDate || '').trim()) {
      res.status(400).json({ error: 'ARN and Filed Date are required.' });
      return;
    }
    const rp = db.prepare('SELECT * FROM return_periods WHERE gst_registration_id = ? AND return_period = ?').get(gstIdNum, String(period)) as any;
    if (!rp) {
      res.status(404).json({ error: 'Return period not found.' });
      return;
    }
    try {
      if (lockPeriod) {
        await createBackupArchive({ backupType: 'Pre-Lock', actorUserId: u.userId, actorUsername: u.username });
      }
      const retType = String(returnType || 'GSTR3B');
      const cleanArn = String(arn).trim();
      db.prepare(
        `INSERT INTO filing_history (gst_registration_id, return_period, return_type, version_number, arn, filed_date, recorded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(gstIdNum, String(period), retType, rp.current_version, cleanArn, String(filedDate), u.userId);

      const newStatus = lockPeriod ? 'Locked' : 'Filed';
      db.prepare(
        `UPDATE return_periods SET status = ?, gstr3b_arn = CASE WHEN ? = 'GSTR3B' THEN ? ELSE gstr3b_arn END,
         gstr1_arn = CASE WHEN ? = 'GSTR1' THEN ? ELSE gstr1_arn END,
         locked_by = CASE WHEN ? THEN ? ELSE locked_by END,
         locked_at = CASE WHEN ? THEN datetime('now') ELSE locked_at END
         WHERE id = ?`
      ).run(newStatus, retType, cleanArn, retType, cleanArn, lockPeriod ? 1 : 0, u.userId, lockPeriod ? 1 : 0, rp.id);

      res.json({ ok: true, status: newStatus });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to record filing ARN.' });
    }
  });

  // --- Exports & Reports (25 Official/Audit Files) ---
  app.get('/api/exports/catalog', requireAuth, (req, res) => {
    const db = getDb();
    const gstinId = req.query.gstinId ? Number(req.query.gstinId) : null;
    const history = gstinId
      ? db.prepare('SELECT * FROM export_history WHERE gst_registration_id = ? ORDER BY id DESC LIMIT 50').all(gstinId)
      : db.prepare('SELECT * FROM export_history ORDER BY id DESC LIMIT 50').all();
    res.json({ catalog: REPORT_CATALOG, history });
  });

  app.post('/api/exports/generate', requireAuth, requirePerm('can_export'), async (req, res) => {
    const u = (req as any).user;
    const { reportKey, gstinId, period } = req.body;
    try {
      const artifact = await generateExportArtifact({
        reportKey: String(reportKey),
        gstRegistrationId: Number(gstinId),
        returnPeriod: String(period),
        actorUserId: u.userId,
        actorUsername: u.username,
      });
      res.setHeader('Content-Type', artifact.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      res.setHeader('X-Schema-Validated', String(artifact.schemaValidated));
      res.send(artifact.buffer);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Government Templates & Updates ---
  app.get('/api/gov-templates', requireAuth, (_req, res) => {
    const db = getDb();
    const templates = db.prepare('SELECT * FROM government_templates ORDER BY id DESC').all();
    const rules = db.prepare('SELECT * FROM gst_rules ORDER BY rule_code, version DESC').all();
    res.json({ templates, rules });
  });

  app.post('/api/gov-templates/register', requireAuth, requirePerm('can_admin'), upload.single('templateFile'), (req, res) => {
    const u = (req as any).user;
    const db = getDb();
    const { template_name, return_type, official_source_url, version, applicable_from } = req.body || {};
    if (!String(template_name || '').trim() || !String(return_type || '').trim() || !String(version || '').trim()) {
      res.status(400).json({ error: 'Template name, return type, and version are required.' });
      return;
    }
    const checksum = req.file
      ? crypto.createHash('sha256').update(req.file.buffer).digest('hex')
      : crypto.createHash('sha256').update(`${template_name}:${version}`).digest('hex');
    try {
      const r = db
        .prepare(
          `INSERT INTO government_templates (template_name, return_type, official_source_url, version, applicable_from, download_date, file_checksum, worksheet_names, mandatory_fields, approval_status, imported_by)
           VALUES (?, ?, ?, ?, ?, date('now'), ?, 'b2b,b2cl,b2cs,cdnr,hsn,docs', 'gstin,fp,inum,idt,txval', 'Verified Official', ?)`
        )
        .run(String(template_name).trim(), String(return_type).trim(), official_source_url || 'https://www.gst.gov.in/download/returns', String(version).trim(), applicable_from || '2026-04-01', checksum, u.userId);
      res.json({ id: r.lastInsertRowid, checksum });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- Backup, Restore & Migration ---
  app.get('/api/backups', requireAuth, (_req, res) => {
    const db = getDb();
    const backups = db.prepare('SELECT * FROM backup_history ORDER BY id DESC').all();
    res.json({ backups });
  });

  app.post('/api/backups/create', requireAuth, requirePerm('can_admin'), async (req, res) => {
    const u = (req as any).user;
    const { passphrase } = req.body || {};
    try {
      const info = await createBackupArchive({
        backupType: 'Manual',
        passphrase,
        actorUserId: u.userId,
        actorUsername: u.username,
      });
      res.json(info);
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to create backup archive.' });
    }
  });

  app.get('/api/backups/download/:filename', requireAuth, requirePerm('can_admin'), (req, res) => {
    const safeName = path.basename(String(req.params.filename));
    const resolved = path.resolve(BACKUPS_DIR, safeName);
    if (!resolved.startsWith(BACKUPS_DIR + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Backup file not found.' });
      return;
    }
    res.download(resolved, safeName);
  });

  app.post('/api/backups/preview', requireAuth, requirePerm('can_admin'), upload.single('backupFile'), (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Backup .zip file required.' });
      return;
    }
    try {
      const preview = previewBackupArchive(req.file.buffer, req.body.passphrase);
      res.json(preview);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/backups/restore', requireAuth, requirePerm('can_admin'), upload.single('backupFile'), async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Backup .zip file required.' });
      return;
    }
    const u = (req as any).user;
    try {
      const out = await restoreBackupArchive(req.file.buffer, req.body.passphrase, u.userId, u.username);
      res.json(out);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // --- User Management & Audit Logs ---
  app.get('/api/users', requireAuth, requirePerm('can_admin'), (_req, res) => {
    const db = getDb();
    const users = db
      .prepare(
        `SELECT u.id, u.username, u.full_name, u.email, u.role_code, r.role_name, u.allowed_gstin_ids, u.is_active, u.created_at, u.last_login_at
         FROM users u JOIN user_roles r ON r.role_code = u.role_code ORDER BY u.id`
      )
      .all();
    const roles = db.prepare('SELECT * FROM user_roles ORDER BY id').all();
    res.json({ users, roles });
  });

  app.post('/api/users', requireAuth, requirePerm('can_admin'), (req, res) => {
    const u = (req as any).user;
    const { username, full_name, email, password, role_code } = req.body || {};
    const cleanUser = String(username || '').trim();
    const cleanFull = String(full_name || '').trim();
    const cleanRole = String(role_code || '').trim();
    if (!cleanUser || !cleanFull || !password || !cleanRole) {
      res.status(400).json({ error: 'Username, full name, password, and role are required.' });
      return;
    }
    if (String(password).length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }
    const db = getDb();
    const validRole = db.prepare('SELECT role_code FROM user_roles WHERE role_code = ?').get(cleanRole);
    if (!validRole) {
      res.status(400).json({ error: `Invalid user role: ${cleanRole}.` });
      return;
    }
    try {
      const r = db
        .prepare('INSERT INTO users (username, full_name, email, password_hash, role_code) VALUES (?, ?, ?, ?, ?)')
        .run(cleanUser, cleanFull, email ? String(email).trim() : null, hashPassword(String(password)), cleanRole);
      logAuditEvent(u.userId, u.username, 'CREATE_USER', 'users', Number(r.lastInsertRowid), null, { username: cleanUser, role_code: cleanRole });
      res.json({ id: Number(r.lastInsertRowid) });
    } catch (err: any) {
      if (err?.message?.includes('UNIQUE')) {
        res.status(409).json({ error: `Username '${cleanUser}' already exists. Please choose another username.` });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/audit-logs', requireAuth, (_req, res) => {
    const db = getDb();
    const logs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all();
    res.json({ logs });
  });

  // --- Organized Workspace Input & Output Folders (Persisted Across Logouts) ---
  function listFilesRecursively(baseDir: string, folderKey: 'input_files' | 'output_files') {
    const results: { folder: string; relativePath: string; filename: string; sizeBytes: number; modifiedAt: string }[] = [];
    if (!fs.existsSync(baseDir)) return results;
    const walk = (dir: string, relPrefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          const st = fs.statSync(full);
          results.push({
            folder: folderKey,
            relativePath: rel,
            filename: entry.name,
            sizeBytes: st.size,
            modifiedAt: st.mtime.toISOString(),
          });
        }
      }
    };
    walk(baseDir, '');
    return results.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  app.get('/api/workspace-files', requireAuth, (_req, res) => {
    res.json({
      dataRoot: DATA_ROOT,
      inputFiles: listFilesRecursively(UPLOADS_DIR, 'input_files'),
      outputFiles: listFilesRecursively(EXPORTS_DIR, 'output_files'),
    });
  });

  app.get('/api/workspace-files/download', requireAuth, (req, res) => {
    const folder = String(req.query.folder || '');
    const relPath = String(req.query.path || '');
    const baseDir = folder === 'input_files' ? UPLOADS_DIR : folder === 'output_files' ? EXPORTS_DIR : null;
    if (!baseDir || !relPath) {
      res.status(400).json({ error: 'Invalid folder or file path.' });
      return;
    }
    const resolved = path.resolve(baseDir, relPath);
    if (!resolved.startsWith(baseDir + path.sep) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.status(404).json({ error: 'Workspace file not found.' });
      return;
    }
    res.download(resolved, path.basename(resolved));
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use('/api', (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err?.status || (err?.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
    res.status(status).json({ error: err?.message || 'Unexpected API server error.' });
  });

  // --- Vite / Static Serving ---
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const appRoot = process.env.APP_ROOT ? path.resolve(process.env.APP_ROOT) : process.cwd();
    const distPath = path.resolve(appRoot, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`GST Compliance Manager listening on http://localhost:${PORT}`);
  });
}

startServer();
