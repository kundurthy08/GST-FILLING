import React, { useEffect, useState } from 'react';
import { ShieldCheck, Lock, Globe, Cloud, RefreshCw } from 'lucide-react';
import type { User } from 'firebase/auth';
import { apiFetch, setAuthToken } from '../api';
import { UserSession } from '../types';
import { PWAInstallButton } from './PWAInstallButton';
import {
  getVaultMetadata,
  restoreWorkspaceFromCloudNow,
  syncVaultFromServer,
  VaultMetadata,
} from '../utils/systemVault';
import { signInWithGoogleCloud, subscribeFirebaseAuth } from '../firebase';

interface AuthGateProps {
  needsBootstrap: boolean;
  dataRoot: string;
  onAuthenticated: (user: UserSession) => void;
  onWorkspaceRestored?: () => Promise<void> | void;
}

export const AuthGate: React.FC<AuthGateProps> = ({
  needsBootstrap,
  dataRoot,
  onAuthenticated,
  onWorkspaceRestored,
}) => {
  const [organizationName, setOrganizationName] = useState('');
  const [pan, setPan] = useState('');
  const [industry, setIndustry] = useState('Manufacturing');
  const [username, setUsername] = useState(needsBootstrap ? 'admin' : '');
  const [fullName, setFullName] = useState(needsBootstrap ? 'GST Compliance Administrator' : '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loadPilot, setLoadPilot] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [vaultMeta, setVaultMeta] = useState<VaultMetadata | null>(null);
  const [cloudUser, setCloudUser] = useState<User | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudMessage, setCloudMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void getVaultMetadata().then(setVaultMeta);
    const unsub = subscribeFirebaseAuth((u) => {
      setCloudUser(u);
      void getVaultMetadata().then(setVaultMeta);
    });
    if (needsBootstrap) {
      setUsername((prev) => prev || 'admin');
      setFullName((prev) => prev || 'GST Compliance Administrator');
    } else {
      setPassword('');
    }
    return unsub;
  }, [needsBootstrap]);

  const handleCloudConnectOrRestore = async () => {
    setError(null);
    setCloudMessage(null);
    setCloudBusy(true);
    try {
      const signedInUser = cloudUser || (await signInWithGoogleCloud());
      setCloudUser(signedInUser);
      if (needsBootstrap) {
        const result = await restoreWorkspaceFromCloudNow();
        if (result.restored) {
          setCloudMessage(
            `Restored ${result.summary?.organizationName || 'your organization'} workspace from Cloud Backup. Sign in below with your officer credentials.`
          );
          await getVaultMetadata().then(setVaultMeta);
          if (onWorkspaceRestored) {
            await onWorkspaceRestored();
          }
        } else {
          setCloudMessage(
            `Google Cloud Backup linked (${signedInUser.email}). No previous backup exists yet for this account — complete setup below to start auto-saving.`
          );
        }
      } else {
        setCloudMessage(`Google Cloud Backup linked (${signedInUser.email}). Your workspace syncs automatically after sign-in.`);
      }
    } catch (err: any) {
      setError(err?.message || 'Google Cloud sign-in was cancelled or blocked.');
    } finally {
      setCloudBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const endpoint = needsBootstrap ? '/api/auth/bootstrap' : '/api/auth/login';
      const body = needsBootstrap
        ? { organizationName, pan, industry, username, fullName, email, password, loadPilot, rememberMe }
        : { username, password, rememberMe };
      const res = await apiFetch<{ token: string; user: UserSession }>(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setAuthToken(res.token, rememberMe);
      await syncVaultFromServer(
        res.token,
        needsBootstrap ? { organizationName, pan } : undefined
      );
      onAuthenticated(res.user);
    } catch (err: any) {
      setError(err.message || 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-100 dark:bg-slate-950 px-4 py-12">
      <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-8">
        <div className="flex items-center justify-between gap-3 mb-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-[#0F2942] text-white flex items-center justify-center shrink-0">
              {needsBootstrap ? <ShieldCheck className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900 dark:text-white tracking-tight">
                GST Compliance Manager
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Web-Based GST Return Preparation, Reconciliation &amp; Audit Workspace
              </p>
            </div>
          </div>
          <PWAInstallButton />
        </div>

        <div className="mb-5 p-3.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 text-xs text-slate-600 dark:text-slate-300 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-slate-800 dark:text-slate-200">
              <Globe className="w-3.5 h-3.5 text-[#0F2942] dark:text-sky-400" />
              <span>Protected Persistent System Workspace</span>
            </div>
            {cloudUser?.email && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                <Cloud className="w-3 h-3" />
                <span>{cloudUser.email}</span>
              </span>
            )}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Your login credentials, companies, and GST records stay saved on this system across sign-outs until you remove the app
            {vaultMeta
              ? ` · Saved ${(vaultMeta.sizeBytes / 1024).toFixed(0)} KB (${new Date(vaultMeta.savedAt).toLocaleString()})`
              : dataRoot
                ? ' · Vault ready'
                : ''}
            .
          </div>
          <div className="pt-1 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={cloudBusy}
              onClick={handleCloudConnectOrRestore}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 text-[11px] font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              {cloudBusy ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Cloud className="w-3 h-3" />}
              <span>
                {needsBootstrap
                  ? cloudUser
                    ? 'Restore Previous Backup from Cloud'
                    : 'Restore Existing Workspace (Google Sign-In)'
                  : cloudUser
                    ? 'Cloud Vault Linked'
                    : 'Link Google Cloud Backup'}
              </span>
            </button>
          </div>
          {cloudMessage && (
            <div className="text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 rounded px-2.5 py-1.5">
              {cloudMessage}
            </div>
          )}
        </div>

        <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 mb-1">
          {needsBootstrap ? 'First-Time Organization & Administrator Setup' : 'Authorized Officer Sign In'}
        </h2>
        <p className="text-sm text-slate-500 dark:text-slate-400 mb-5">
          {needsBootstrap
            ? 'Enter your organization details and create the initial Administrator account to get started.'
            : 'Sign in with your saved credentials. Signing out locks access only and never deletes your organization data.'}
        </p>

        {error && (
          <div className="mb-4 p-3 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {needsBootstrap && (
            <>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Organization Legal Name *
                </label>
                <input
                  type="text"
                  required
                  value={organizationName}
                  onChange={(e) => setOrganizationName(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942] dark:focus:ring-sky-500"
                  placeholder="Enter your company / organization name"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Organization PAN *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={10}
                    minLength={10}
                    value={pan}
                    onChange={(e) => setPan(e.target.value.toUpperCase())}
                    className="w-full px-3 py-2 text-sm font-mono uppercase rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942]"
                    placeholder="e.g. AAACA1234B"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Industry Sector
                  </label>
                  <input
                    type="text"
                    value={industry}
                    onChange={(e) => setIndustry(e.target.value)}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942]"
                    placeholder="Manufacturing / Trading / Services"
                  />
                </div>
              </div>
            </>
          )}

          <div className={needsBootstrap ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : ''}>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Username</label>
              <input
                type="text"
                required
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942] dark:focus:ring-sky-500"
                placeholder="e.g. admin"
              />
            </div>

            {needsBootstrap && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Admin Full Name</label>
                <input
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942]"
                />
              </div>
            )}
          </div>

          {needsBootstrap && (
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Official Email (Optional)</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942]"
                placeholder="compliance@organization.com"
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Password</label>
            <input
              type="password"
              required
              minLength={6}
              autoComplete={needsBootstrap ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0F2942] dark:focus:ring-sky-500"
              placeholder={needsBootstrap ? 'Minimum 6 characters' : 'Enter password'}
            />
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              className="rounded border-slate-300 text-[#0F2942] focus:ring-[#0F2942]"
            />
            <span>Keep me signed in continuously on this system (until Sign Out or app removal)</span>
          </label>

          {needsBootstrap && (
            <label className="flex items-start gap-2.5 p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 cursor-pointer">
              <input
                type="checkbox"
                checked={loadPilot}
                onChange={(e) => setLoadPilot(e.target.checked)}
                className="mt-0.5 rounded border-slate-300 text-[#0F2942] focus:ring-[#0F2942]"
              />
              <span className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Also load optional <strong className="text-slate-900 dark:text-white">Synthetic Sample Dataset</strong> for workflow testing (you can leave this unchecked to start purely with your organization&apos;s own GSTINs and registers).
              </span>
            </label>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 rounded-lg bg-[#0F2942] hover:bg-[#163A5F] text-white text-sm font-medium transition-colors disabled:opacity-50"
          >
            {submitting
              ? 'Initializing...'
              : needsBootstrap
                ? 'Initialize Organization & Start'
                : 'Sign In to Workspace'}
          </button>
        </form>
      </div>
    </div>
  );
};
