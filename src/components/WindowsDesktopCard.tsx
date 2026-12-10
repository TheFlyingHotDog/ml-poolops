import appIconUrl from '../assets/images/ml_poolops_app_icon_1795222591661.jpg';
import { MaintenanceWindowPanel } from './MaintenanceWindowPanel';
import { writeClipboardTextSafe } from '../lib/clipboard';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Minimize2,
  Monitor,
  Power,
  ShieldCheck,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { DesktopRuntimeStatus } from '../types/electron';

const ML_POOLOPS_RELEASES_URL = 'https://github.com/TheFlyingHotDog/ml-poolops/releases';

interface WindowsDesktopCardProps {
  minimizeToTrayOnClose: boolean;
  keepPcAwakeWhileStaking: boolean;
  autoResumeAfterReboot: boolean;
  nodeRpcBind: string;
  walletRpcBind: string;
}

const APP_ICON_URL = appIconUrl;

export function WindowsDesktopCard({
  minimizeToTrayOnClose,
  keepPcAwakeWhileStaking,
  autoResumeAfterReboot,
  nodeRpcBind,
  walletRpcBind,
}: WindowsDesktopCardProps) {
  const [desktopStatus, setDesktopStatus] = useState<DesktopRuntimeStatus | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [iconFailed, setIconFailed] = useState(false);
  const [confirmQuit, setConfirmQuit] = useState(false);
  const [quitting, setQuitting] = useState(false);

  const isElectron = typeof window !== 'undefined' && Boolean(window.mlDesktop?.isElectron);

  useEffect(() => {
    if (!window.mlDesktop?.isElectron) return;
    void window.mlDesktop.getDesktopStatus().then(setDesktopStatus).catch(() => {});
  }, []);

  useEffect(() => {
    if (!window.mlDesktop?.isElectron) return;
    void window.mlDesktop
      .syncDesktopPreferences({
        minimizeToTrayOnClose,
        keepPcAwakeWhileStaking,
        autoResumeAfterReboot,
      })
      .then(setDesktopStatus)
      .catch(() => {});
  }, [minimizeToTrayOnClose, keepPcAwakeWhileStaking, autoResumeAfterReboot]);

  const handleCopyBuildCommand = async () => {
    const res = await writeClipboardTextSafe('npm run dist:win', { sensitive: false });
    if (res.ok) {
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    }
  };

  const autoUpdateStatus = desktopStatus?.autoUpdateStatus;
  const signedAutoUpdaterActive = Boolean(
    autoUpdateStatus?.enabled && autoUpdateStatus?.verifiedSignature
  );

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
                  isElectron ? 'text-emerald-400' : 'text-sky-300'
                }`}
              >
                {isElectron
                  ? `Desktop Active · v${desktopStatus?.appVersion || '1.4.5'}`
                  : 'Windows x64 NSIS Installer'}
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
              Packaged with Electron and electron-builder for Windows 11 x64 with Start Menu and Desktop shortcuts, multi-resolution custom icons, native System Tray integration, and an embedded 127.0.0.1 backend for local Mintlayer daemon &amp; RPC management.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isElectron && window.mlDesktop ? (
            <>
              <button
                type="button"
                onClick={() => void window.mlDesktop?.minimizeToTray()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:border-slate-500 hover:text-white"
              >
                <Minimize2 className="h-3.5 w-3.5 text-sky-400" />
                <span>Minimize to System Tray</span>
              </button>
              {!confirmQuit ? (
                <button
                  type="button"
                  disabled={quitting}
                  onClick={() => setConfirmQuit(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 whitespace-nowrap hover:bg-rose-500/25 disabled:opacity-40"
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>Safe Quit (Wallet -&gt; Node)</span>
                </button>
              ) : (
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={quitting}
                    onClick={() => {
                      setQuitting(true);
                      void window.mlDesktop?.quitSafely().finally(() => setQuitting(false));
                    }}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500 disabled:opacity-40"
                  >
                    {quitting ? 'Quitting…' : 'Confirm Quit (Stops Staking)'}
                  </button>
                  <button
                    type="button"
                    disabled={quitting}
                    onClick={() => setConfirmQuit(false)}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:text-white disabled:opacity-40"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={handleCopyBuildCommand}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-1.5 font-mono text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25"
            >
              {copiedCmd ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  <span>Copied: npm run dist:win</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>Copy Build Cmd: npm run dist:win</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Desktop Packaging & Native Integration Matrix */}
      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1 border-slate-800 md:border-r md:pr-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-white">Windows 11 Installer</span>
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          </div>
          <div className="font-mono text-[11px] text-slate-300">NSIS Setup (.exe)</div>
          <p className="text-[11px] leading-relaxed text-slate-400">
            Creates Start Menu shortcut (<span className="font-mono">Mintlayer / ML-PoolOps</span>), Desktop shortcut, and preserves <span className="font-mono">.mlvault</span> keys on uninstall. Verify <span className="font-mono">SHA256SUMS.txt</span> from GitHub Releases when updating.
          </p>
        </div>

        <div className="space-y-1 border-slate-800 lg:border-r lg:pr-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-white">Custom App &amp; Tray Icons</span>
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          </div>
          <div className="font-mono text-[11px] text-slate-300">build/icon.ico (7 sizes)</div>
          <p className="text-[11px] leading-relaxed text-slate-400">
            Multi-resolution 16px–256px Windows ICO for Explorer, Start Menu, Taskbar &amp; NSIS installer plus crisp 32px notification tray icon.
          </p>
        </div>

        <div className="space-y-1 border-slate-800 md:border-r md:pr-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-white">Windows System Tray</span>
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          </div>
          <div className="font-mono text-[11px] text-slate-300">
            Close-to-Tray: {minimizeToTrayOnClose ? 'ON' : 'OFF'} · Sleep Guard:{' '}
            {keepPcAwakeWhileStaking ? 'ON' : 'OFF'}
          </div>
          <p className="text-[11px] leading-relaxed text-slate-400">
            Clicking window X hides cleanly to the system tray with native controls for checking releases, safe shutdown, and Simulation-mode restart drills. Unsigned community builds update manually via GitHub Releases.
          </p>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-white">Embedded Local Daemon Bridge</span>
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
          </div>
          <div className="font-mono text-[11px] text-slate-300">
            {nodeRpcBind} · {walletRpcBind}
          </div>
          <p className="text-[11px] leading-relaxed text-slate-400">
            Runs the Express orchestrator strictly on <span className="font-mono">127.0.0.1</span> with sandboxed IPC and wallet-first graceful quit.
          </p>
        </div>
      </div>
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
    </section>
  );
}
