import appIconUrl from '../assets/images/ml_poolops_app_icon_1795222591661.jpg';
import { MaintenanceWindowPanel } from './MaintenanceWindowPanel';
import {
  ExternalLink,
  Minimize2,
  Monitor,
  Power,
} from 'lucide-react';
import { useEffect, useState } from 'react';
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
                  ? `Desktop Active · v${desktopStatus?.appVersion || '1.4.8'}`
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
              Windows 11 desktop controls for native System Tray minimizing, safe wallet-first shutdown, desktop update guard status, and local maintenance notifications.
            </p>
          </div>
        </div>

        {isElectron && window.mlDesktop && (
          <div className="flex flex-wrap items-center gap-2">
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
          </div>
        )}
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
