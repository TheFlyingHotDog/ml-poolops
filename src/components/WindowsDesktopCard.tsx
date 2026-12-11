import appIconUrl from '../assets/images/ml_poolops_app_icon_1795222591661.jpg';
import { MaintenanceWindowPanel } from './MaintenanceWindowPanel';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  EyeOff,
  LogOut,
  Minimize2,
  Monitor,
  Power,
  RefreshCw,
  Shield,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { ShutdownMode } from '../shared/types';
import type { DesktopRuntimeStatus } from '../types/electron';

const ML_POOLOPS_RELEASES_URL = 'https://github.com/TheFlyingHotDog/ml-poolops/releases';

interface WindowsDesktopCardProps {
  minimizeToTrayOnClose: boolean;
  keepPcAwakeWhileStaking: boolean;
  autoResumeAfterReboot: boolean;
}

const APP_ICON_URL = appIconUrl;

export function WindowsDesktopCard({
  minimizeToTrayOnClose,
  keepPcAwakeWhileStaking,
  autoResumeAfterReboot,
}: WindowsDesktopCardProps) {
  const [desktopStatus, setDesktopStatus] = useState<DesktopRuntimeStatus | null>(null);
  const [iconFailed, setIconFailed] = useState(false);
  const [confirmStopDaemonsOpen, setConfirmStopDaemonsOpen] = useState(false);
  const [quittingMode, setQuittingMode] = useState<ShutdownMode | null>(null);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [ipcNotice, setIpcNotice] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(
    null
  );

  const isElectron = typeof window !== 'undefined' && Boolean(window.mlDesktop?.isElectron);

  const refreshDesktopStatus = useCallback(async () => {
    if (!window.mlDesktop?.isElectron) return;
    setRefreshingStatus(true);
    try {
      const next = await window.mlDesktop.getDesktopStatus();
      setDesktopStatus(next);
    } catch (err) {
      setIpcNotice({
        type: 'err',
        text:
          err instanceof Error
            ? `Desktop IPC status query failed: ${err.message}`
            : 'Desktop IPC status query failed.',
      });
    } finally {
      setRefreshingStatus(false);
    }
  }, []);

  // Read-only status refresh (App.tsx owns desktop preference IPC synchronization)
  useEffect(() => {
    if (!window.mlDesktop?.isElectron) return;
    void refreshDesktopStatus();
    const followUp = window.setTimeout(() => {
      void refreshDesktopStatus();
    }, 350);
    return () => window.clearTimeout(followUp);
  }, [
    minimizeToTrayOnClose,
    keepPcAwakeWhileStaking,
    autoResumeAfterReboot,
    refreshDesktopStatus,
  ]);

  const handleMinimizeToTray = async () => {
    if (!window.mlDesktop?.minimizeToTray) return;
    setIpcNotice(null);
    try {
      const res = await window.mlDesktop.minimizeToTray();
      if (!res?.ok) {
        setIpcNotice({
          type: 'warn',
          text:
            res?.reason ||
            'System tray icon is currently unavailable, so the window was kept visible to avoid stranding the HUD.',
        });
      }
    } catch (err) {
      setIpcNotice({
        type: 'err',
        text:
          err instanceof Error
            ? `Minimize to tray failed: ${err.message}`
            : 'Minimize to tray failed.',
      });
    }
  };

  const executeSafeQuit = async (mode: ShutdownMode) => {
    if (!window.mlDesktop?.quitSafely || quittingMode !== null) return;
    setQuittingMode(mode);
    setIpcNotice(null);
    try {
      const result = await window.mlDesktop.quitSafely(mode);
      if (result && !result.ok) {
        setIpcNotice({
          type: 'err',
          text: result.summary || 'Graceful shutdown reported an error.',
        });
      }
    } catch (err) {
      setIpcNotice({
        type: 'err',
        text:
          err instanceof Error
            ? `Quit request failed: ${err.message}`
            : 'Quit request failed.',
      });
    } finally {
      setQuittingMode(null);
      setConfirmStopDaemonsOpen(false);
    }
  };

  const autoUpdateStatus = desktopStatus?.autoUpdateStatus;
  const signedAutoUpdaterActive = Boolean(
    autoUpdateStatus?.enabled && autoUpdateStatus?.verifiedSignature
  );
  const contentProtectionActive = Boolean(
    desktopStatus?.hudSecurity?.contentProtectionEnabled &&
      desktopStatus?.hudSecurity?.contentProtectionSupported
  );
  const versionLabel = desktopStatus?.appVersion ? `v${desktopStatus.appVersion}` : 'Unknown';

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="flex items-start gap-3.5">
          {!iconFailed ? (
            <img
              src={APP_ICON_URL}
              alt="ML-PoolOps Windows 11 Desktop Application Icon"
              referrerPolicy="no-referrer"
              onError={() => setIconFailed(true)}
              className="h-12 w-12 shrink-0 rounded-xl border border-slate-700 object-cover"
            />
          ) : (
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-emerald-500/40 bg-slate-900 text-emerald-400">
              <Monitor className="h-6 w-6" />
            </div>
          )}

          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-base font-semibold text-white">
                Windows 11 Native Desktop App &amp; Installer
              </h2>
              <span className="text-slate-600" aria-hidden="true">·</span>
              <span
                className={`font-mono text-xs font-semibold ${
                  isElectron ? 'text-emerald-400' : 'text-amber-300'
                }`}
              >
                {isElectron
                  ? `Desktop Active · ${versionLabel}`
                  : 'Browser / Dev Mode (Desktop IPC Inactive)'}
              </span>
              <span className="text-slate-600" aria-hidden="true">·</span>
              <span
                data-help="app_github_releases"
                className={`font-mono text-[11px] font-medium ${
                  signedAutoUpdaterActive ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                {signedAutoUpdaterActive
                  ? 'Signed Auto-Updater Active'
                  : 'Community Build · Manual GitHub Updates'}
              </span>
            </div>
            <p className="max-w-3xl text-xs leading-relaxed text-slate-400">
              Live Windows 11 Electron runtime controls for System Tray minimizing, explicit HUD-only vs. full daemon shutdown, desktop update guard status, and local maintenance notifications.
            </p>
          </div>
        </div>

        {isElectron && window.mlDesktop && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={refreshingStatus || quittingMode !== null}
              onClick={() => void refreshDesktopStatus()}
              title="Refresh live Electron IPC enforcement status"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 text-xs font-medium text-slate-300 whitespace-nowrap hover:border-slate-500 hover:text-white disabled:opacity-40"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingStatus ? 'animate-spin' : ''}`} />
              <span>Refresh IPC</span>
            </button>
            <button
              type="button"
              disabled={quittingMode !== null || desktopStatus?.trayActive === false}
              onClick={() => void handleMinimizeToTray()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:border-slate-500 hover:text-white disabled:opacity-40"
            >
              <Minimize2 className="h-3.5 w-3.5 text-sky-400" />
              <span>Minimize to System Tray</span>
            </button>
            <button
              type="button"
              disabled={quittingMode !== null}
              onClick={() => void executeSafeQuit('hud_only')}
              title="Closes the ML-PoolOps desktop window cleanly while Mintlayer node-daemon and wallet-rpc-daemon continue staking in the background."
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-40"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>
                {quittingMode === 'hud_only'
                  ? 'Closing HUD…'
                  : 'Quit HUD (Daemons Keep Staking)'}
              </span>
            </button>
            <button
              type="button"
              disabled={quittingMode !== null}
              onClick={() => setConfirmStopDaemonsOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/45 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 whitespace-nowrap hover:bg-rose-500/25 disabled:opacity-40"
            >
              <Power className="h-3.5 w-3.5" />
              <span>
                {quittingMode === 'stop_staking_and_daemons'
                  ? 'Stopping Daemons…'
                  : 'Stop Staking & Daemons + Quit'}
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Live Electron IPC Enforcement Readout */}
      <div className="mt-4 grid grid-cols-2 gap-2.5 text-[11px] sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
          <div className="text-slate-400">Power Save Blocker</div>
          <div
            className={`mt-0.5 inline-flex items-center gap-1 font-mono font-semibold ${
              !isElectron
                ? 'text-slate-400'
                : desktopStatus?.powerBlockerActive
                  ? 'text-emerald-400'
                  : 'text-amber-300'
            }`}
          >
            {isElectron ? (
              desktopStatus?.powerBlockerActive ? (
                <>
                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                  <span>Active</span>
                </>
              ) : (
                <span>Inactive</span>
              )
            ) : (
              <span>Browser Mode</span>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
          <div className="text-slate-400">Windows Login Item</div>
          <div
            className={`mt-0.5 inline-flex items-center gap-1 font-mono font-semibold ${
              !isElectron
                ? 'text-slate-400'
                : desktopStatus?.loginItemError
                  ? 'text-rose-400'
                  : desktopStatus?.openAtLogin
                    ? 'text-emerald-400'
                    : 'text-slate-300'
            }`}
          >
            {isElectron
              ? desktopStatus?.loginItemError
                ? 'Error'
                : desktopStatus?.openAtLogin
                  ? 'Enabled (HKCU)'
                  : 'Disabled'
              : 'Not Enforced'}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
          <div className="text-slate-400">System Tray</div>
          <div
            className={`mt-0.5 font-mono font-semibold ${
              !isElectron
                ? 'text-slate-400'
                : desktopStatus?.trayActive
                  ? 'text-emerald-400'
                  : 'text-amber-300'
            }`}
          >
            {isElectron ? (desktopStatus?.trayActive ? 'Active' : 'Unavailable') : 'Not Enforced'}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
          <div className="text-slate-400">Close-to-Tray</div>
          <div
            className={`mt-0.5 font-mono font-semibold ${
              !isElectron
                ? 'text-slate-400'
                : desktopStatus?.minimizeToTrayOnClose
                  ? 'text-emerald-400'
                  : 'text-slate-300'
            }`}
          >
            {isElectron
              ? desktopStatus?.minimizeToTrayOnClose
                ? 'ON'
                : 'OFF (Quits HUD)'
              : minimizeToTrayOnClose
                ? 'Saved ON (Browser)'
                : 'OFF'}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
          <div className="flex items-center gap-1 text-slate-400">
            <Shield className="h-3 w-3 text-sky-400" />
            <span>WebRTC Policy</span>
          </div>
          <div
            className={`mt-0.5 font-mono font-semibold ${
              !isElectron
                ? 'text-slate-400'
                : desktopStatus?.webRtcHardened
                  ? 'text-emerald-400'
                  : 'text-amber-300'
            }`}
          >
            {isElectron
              ? desktopStatus?.webRtcHardened
                ? 'Hardened'
                : 'Unverified'
              : 'Browser Default'}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
          <div className="flex items-center gap-1 text-slate-400">
            <EyeOff className="h-3 w-3 text-emerald-400" />
            <span>Screen Capture</span>
          </div>
          <div
            className={`mt-0.5 font-mono font-semibold ${
              !isElectron
                ? 'text-slate-400'
                : contentProtectionActive
                  ? 'text-emerald-400'
                  : 'text-amber-300'
            }`}
          >
            {isElectron
              ? contentProtectionActive
                ? 'Blocked'
                : desktopStatus?.hudSecurity?.contentProtectionSupported === false
                  ? 'Unsupported'
                  : 'Allowed (OFF)'
              : 'Not Enforced'}
          </div>
        </div>
      </div>

      {isElectron && desktopStatus?.loginItemError && (
        <div className="mt-3 flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/25 px-3.5 py-2 text-[11px] text-rose-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <div>
            <strong className="text-white">Windows Login Item Error:</strong>{' '}
            <span>{desktopStatus.loginItemError}</span>
          </div>
        </div>
      )}

      {isElectron && (
        <p className="mt-2.5 text-[11px] leading-relaxed text-slate-400">
          <strong className="text-slate-200">Shutdown Behavior:</strong>{' '}
          <span className="text-sky-300">Quit HUD (Daemons Keep Staking)</span> closes only this desktop interface while{' '}
          <span className="font-mono text-slate-300">node-daemon</span> and{' '}
          <span className="font-mono text-slate-300">wallet-rpc-daemon</span> keep running and staking in the background. Use{' '}
          <span className="text-rose-300">Stop Staking &amp; Daemons + Quit</span> when you explicitly want to send{' '}
          <span className="font-mono text-slate-300">staking_stop</span> and{' '}
          <span className="font-mono text-slate-300">node_shutdown</span> before exiting.
        </p>
      )}

      {ipcNotice && (
        <div
          className={`mt-3 rounded-lg border px-3.5 py-2 text-xs ${
            ipcNotice.type === 'err'
              ? 'border-rose-500/45 bg-rose-950/30 text-rose-200'
              : ipcNotice.type === 'warn'
                ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-200'
          }`}
        >
          {ipcNotice.text}
        </div>
      )}

      {isElectron && autoUpdateStatus && !signedAutoUpdaterActive && (
        <div
          data-help="app_github_releases"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-950/20 px-3.5 py-2.5 text-[11px] text-amber-100"
        >
          <div className="min-w-0 flex-1 leading-relaxed">
            <strong className="text-amber-200">Desktop Self-Update Guard:</strong>{' '}
            <span>{autoUpdateStatus.reason}</span>
          </div>
          <a
            href={ML_POOLOPS_RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 font-medium text-amber-200 hover:bg-amber-500/25"
          >
            <span>Open GitHub Releases</span>
            <ExternalLink className="h-3 w-3 shrink-0" />
          </a>
        </div>
      )}

      <MaintenanceWindowPanel />

      {/* Explicit Confirmation Modal: Stop Staking & Daemons + Quit */}
      {confirmStopDaemonsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-rose-500/50 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-base font-semibold text-white">
                  Stop Staking &amp; Local Daemons Before Quitting?
                </h3>
                <p className="leading-relaxed">
                  This will await any in-flight transactions, call{' '}
                  <span className="font-mono text-rose-300">staking_stop</span> on{' '}
                  <span className="font-mono text-slate-200">wallet-rpc-daemon</span>, close the hot wallet, send{' '}
                  <span className="font-mono text-rose-300">node_shutdown</span> to{' '}
                  <span className="font-mono text-slate-200">node-daemon</span>, and then exit ML-PoolOps.
                </p>
                <p className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-[11px] text-slate-300">
                  Your pools will stop signing blocks until daemons are restarted and your hot wallet is unlocked again. If you only want to close this window while staking continues in the background, choose{' '}
                  <strong className="text-sky-300">Quit HUD (Daemons Keep Staking)</strong> instead.
                </p>
              </div>
            </div>
            <div className="mt-5 flex flex-wrap justify-end gap-2.5">
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => setConfirmStopDaemonsOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => void executeSafeQuit('hud_only')}
                className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-40"
              >
                Quit HUD Only (Keep Staking)
              </button>
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => void executeSafeQuit('stop_staking_and_daemons')}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
              >
                {quittingMode === 'stop_staking_and_daemons'
                  ? 'Stopping Staking & Daemons…'
                  : 'Confirm Stop Daemons & Quit'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
