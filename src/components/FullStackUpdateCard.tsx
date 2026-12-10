import { hudFetch } from '../lib/api';
import { writeClipboardTextSafe } from '../lib/clipboard';
import { StageAndVerifyPanel } from './StageAndVerifyPanel';
import React from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import type { CoreSwapPhase, FullStackUpdateState } from '../shared/types';

const ML_POOLOPS_RELEASES_URL = 'https://github.com/TheFlyingHotDog/ml-poolops/releases';
const MINTLAYER_CORE_RELEASES_URL = 'https://github.com/mintlayer/mintlayer-core/releases';

export type UpdateDrillType =
  | 'routine_core_swap'
  | 'failed_health_rollback'
  | 'hard_fork_pause'
  | 'app_self_update'
  | 'staged_sha_mismatch';

interface FullStackUpdateCardProps {
  updater: FullStackUpdateState;
  isMainnet?: boolean;
  onUpdateSettings: (partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }) => Promise<void>;
  onCheckAndApplyNow: () => Promise<void>;
  onApplyCoreSwap: () => Promise<void>;
  onApplyAppSelfUpdate: () => Promise<void>;
  onRollbackNow: () => Promise<void>;
  onTriggerDrill: (drill: UpdateDrillType) => Promise<void>;
}

const SWAP_PIPELINE_STEPS: Array<{
  id: string;
  label: string;
  activePhases: CoreSwapPhase[];
  completedAfter: CoreSwapPhase[];
}> = [
  {
    id: 'stage',
    label: '1. Stage & SHA-256',
    activePhases: ['staging_download', 'verifying_sha256'],
    completedAfter: [
      'waiting_tx_quiesce',
      'stopping_wallet_first',
      'stopping_node_second',
      'swapping_versioned_bin',
      'relaunching_sync_order',
      'idle_up_to_date',
      'paused_hard_fork',
    ],
  },
  {
    id: 'quiesce',
    label: '2. Tx Quiesce',
    activePhases: ['waiting_tx_quiesce'],
    completedAfter: [
      'stopping_wallet_first',
      'stopping_node_second',
      'swapping_versioned_bin',
      'relaunching_sync_order',
      'idle_up_to_date',
    ],
  },
  {
    id: 'stop',
    label: '3. Wallet -> Node Stop',
    activePhases: ['stopping_wallet_first', 'stopping_node_second'],
    completedAfter: ['swapping_versioned_bin', 'relaunching_sync_order', 'idle_up_to_date'],
  },
  {
    id: 'swap',
    label: '4. Versioned Swap',
    activePhases: ['swapping_versioned_bin'],
    completedAfter: ['relaunching_sync_order', 'idle_up_to_date'],
  },
  {
    id: 'relaunch',
    label: '5. Sync-Order Boot & Health',
    activePhases: ['relaunching_sync_order', 'health_timeout_rollback'],
    completedAfter: ['idle_up_to_date'],
  },
];

interface PlainEnglishComponentCard {
  id: string;
  friendlyName: string;
  currentVersion: string;
  latestVersion: string;
  status: string;
  requiresRestart: boolean;
  plainEnglishNotice: string;
}

function formatFriendlyUpdateBadge(status: string): string {
  switch (status) {
    case 'up_to_date':
      return 'Up to Date';
    case 'waiting_for_safe_window':
      return 'Waiting for Safe Moment';
    case 'ready_to_apply':
      return 'Update Notice';
    case 'applied':
      return 'Updated';
    case 'blocked_safety_check':
      return 'Safety Check Blocked';
    case 'rolled_back':
      return 'Restored';
    default:
      return 'Monitored';
  }
}

function formatComponentDeliveryNote(card: PlainEnglishComponentCard): string {
  switch (card.id) {
    case 'protocol_config':
      return 'Local settings only';
    case 'mintlayer_core_binaries':
      return 'PowerShell patch script or manual ZIP';
    case 'app_bundle':
      return 'GitHub Releases installer';
    case 'electron_shell':
      return 'GitHub Releases installer';
    default:
      return card.requiresRestart ? 'Manual install / restart' : 'Local configuration';
  }
}

function getComponentBadgeTone(status: string): string {
  switch (status) {
    case 'blocked_safety_check':
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
    case 'waiting_for_safe_window':
    case 'ready_to_apply':
    case 'rolled_back':
      return 'border-amber-500/40 bg-amber-500/15 text-amber-200';
    default:
      return 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300';
  }
}

function ComponentUpdateCardsSection() {
  const [cards, setCards] = React.useState<PlainEnglishComponentCard[]>([]);

  React.useEffect(() => {
    let active = true;
    const loadCards = async () => {
      try {
        const res = await hudFetch('/api/updates/components');
        if (!res.ok) return;
        const data = await res.json();
        if (active && data?.ok && Array.isArray(data.components)) {
          setCards(data.components);
        }
      } catch {
        // Non-fatal while server starts up
      }
    };
    void loadCards();
    const timer = window.setInterval(() => {
      void loadCards();
    }, 10_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  if (cards.length === 0) return null;

  return (
    <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
      {cards.map((card) => (
        <div
          key={card.id}
          className="rounded-xl border border-slate-700/70 bg-slate-900/60 p-4 shadow-sm"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="min-w-0 truncate text-sm font-semibold text-slate-100">
              {card.friendlyName}
            </h4>
            <span
              className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${getComponentBadgeTone(card.status)}`}
            >
              {formatFriendlyUpdateBadge(card.status)}
            </span>
          </div>
          <p className="mt-1.5 text-xs text-slate-300 leading-relaxed">
            {card.plainEnglishNotice}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <span className="font-mono">Current: {card.currentVersion}</span>
            <span className="text-right">{formatComponentDeliveryNote(card)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

export function FullStackUpdateCard({
  updater,
  isMainnet = false,
  onUpdateSettings,
  onCheckAndApplyNow,
  onApplyCoreSwap,
  onApplyAppSelfUpdate,
  onRollbackNow,
  onTriggerDrill,
}: FullStackUpdateCardProps) {
  const [checking, setChecking] = useState(false);
  const [copiedVerifyCmd, setCopiedVerifyCmd] = useState(false);

  const core = updater.coreBinaryUpdate;
  const app = updater.appSelfUpdate;
  const appReleasesUrl = app.releasePageUrl || ML_POOLOPS_RELEASES_URL;
  const supportedRange = core.supportedCoreRangeLabel || 'v1.5.x (>=1.5.0 <1.6.0)';
  const isUnsupportedCore =
    core.phase === 'unsupported_newer_core' ||
    core.coreCompatibility?.status === 'unsupported_newer_core' ||
    core.coreCompatibility?.status === 'prerelease_blocked' ||
    Boolean(core.coreCompatibility?.requiresPoolOpsUpdate);
  const verifyCommand =
    app.verifyHashCommand ||
    `Get-FileHash .\\${app.installerAssetName || `ML-PoolOps-Setup-${app.latestAppVersion.replace(/^v/, '')}-x64.exe`} -Algorithm SHA256`;

  const handleCopyVerifyCmd = async () => {
    const res = await writeClipboardTextSafe(verifyCommand, { sensitive: false });
    if (res.ok) {
      setCopiedVerifyCmd(true);
      window.setTimeout(() => setCopiedVerifyCmd(false), 2000);
    }
  };

  const isBusy =
    checking ||
    core.phase === 'checking_releases' ||
    core.phase === 'staging_download' ||
    core.phase === 'verifying_sha256' ||
    core.phase === 'waiting_tx_quiesce' ||
    core.phase === 'stopping_wallet_first' ||
    core.phase === 'stopping_node_second' ||
    core.phase === 'swapping_versioned_bin' ||
    core.phase === 'relaunching_sync_order' ||
    core.phase === 'health_timeout_rollback' ||
    app.status === 'checking' ||
    app.status === 'downloading_verifying' ||
    app.status === 'applying_preserving_state' ||
    app.status === 're_syncing_endpoints';

  const handleCheckAndApply = async () => {
    setChecking(true);
    try {
      await onCheckAndApplyNow();
    } finally {
      setChecking(false);
    }
  };

  const badgeTone =
    updater.hudBadgeState === 'up_to_date'
      ? 'text-emerald-400'
      : updater.hudBadgeState === 'action_needed_hard_fork'
        ? 'text-rose-400'
        : updater.hudBadgeState === 'app_update_available'
          ? 'text-sky-300'
          : 'text-amber-300';

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
      {/* Top Header & Primary Action */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-base font-semibold text-white">
              Mintlayer Core &amp; ML-PoolOps Update Monitor
            </h2>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className={`font-mono text-xs font-semibold ${badgeTone}`}>
              {updater.hudBadgeLabel}
            </span>
          </div>
          <p className="max-w-3xl text-xs leading-relaxed text-slate-400">
            Monitors official Mintlayer Core and ML-PoolOps GitHub Releases every 6 hours. Community desktop installers and breaking Core minor, major, or hard-fork upgrades always require your review and a verified GitHub Releases download.
          </p>
        </div>

        <button
          type="button"
          data-help="check_releases_now"
          disabled={isBusy}
          onClick={handleCheckAndApply}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
          <span>{isBusy ? 'Checking Releases…' : 'Check Releases & Sync Now'}</span>
        </button>
      </div>

      {/* Explicit Automation Boundary Summary */}
      <div className="mt-4 grid grid-cols-1 gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-[11px] md:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <div className="font-semibold text-emerald-300">Automatic Monitoring &amp; Local Sync</div>
          <p className="leading-relaxed text-slate-300">
            Discovers local <span className="font-mono">127.0.0.1</span> RPC ports and cookies, fails over public indexer traffic to your local node, and checks Mintlayer Core and ML-PoolOps GitHub Releases every 6 hours.
          </p>
        </div>
        <div className="min-w-0 space-y-1 md:border-l md:border-slate-800 md:pl-3.5">
          <div className="font-semibold text-amber-300">Manual Review &amp; GitHub Releases</div>
          <p className="leading-relaxed text-slate-300">
            Installs ML-PoolOps desktop updates from GitHub Releases with <span className="font-mono">SHA256SUMS.txt</span> verification, reviews breaking Core minor, major, or hard-fork upgrades, and runs external Core binary swaps.
          </p>
        </div>
      </div>

      {/* Update Script Preferences Row */}
      <div className="grid grid-cols-1 gap-4 border-b border-slate-800 py-4 md:grid-cols-2">
        {/* Toggle 1: Scripted Compatible Core Patch Updates */}
        <div
          data-help="auto_install_updates"
          className="flex items-start justify-between gap-4"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-white">
              <Cpu className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>Allow Scripted Core Patch Updates</span>
              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-300">
                {supportedRange}
              </span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Configures the optional <span className="font-mono text-slate-300">ml-poolops-autoupdater.ps1</span> script to SHA-256 verify and swap compatible Core patch releases during safe windows. Always blocks breaking minor, major, and hard-fork Core releases and never auto-installs ML-PoolOps app builds.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={updater.autoInstallEnabled}
            onClick={() =>
              void onUpdateSettings({ autoInstallEnabled: !updater.autoInstallEnabled })
            }
            className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
              updater.autoInstallEnabled ? 'bg-emerald-600' : 'bg-slate-700'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                updater.autoInstallEnabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>

        {/* Toggle 2: Scripted Auto-Rollback on Failure Safety Lock */}
        <div
          data-help="auto_rollback_lock"
          className="flex items-start justify-between gap-4 md:border-l md:border-slate-800 md:pl-4"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Lock className="h-3.5 w-3.5 shrink-0 text-sky-400" />
              <span>Scripted Auto-Rollback on Failure</span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Configures <span className="font-mono text-slate-300">ml-poolops-autoupdater.ps1</span> to retain your previous verified binary folder ({core.previousVersion || 'created on first scripted swap'}) and restore it automatically if a swapped patch fails health checks within {core.healthCheckTimeoutSeconds}s.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={updater.autoRollbackOnFailure}
            onClick={() =>
              void onUpdateSettings({ autoRollbackOnFailure: !updater.autoRollbackOnFailure })
            }
            className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
              updater.autoRollbackOnFailure ? 'bg-emerald-600' : 'bg-slate-700'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                updater.autoRollbackOnFailure ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>
      </div>

      {/* Unsupported Newer Mintlayer Core / Compatibility Gate Banner */}
      {isUnsupportedCore && (
        <div
          data-help="core_compatibility_range"
          className="mt-4 rounded-lg border border-rose-500/45 bg-rose-950/35 p-4 text-xs"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2 font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>
                  {core.coreCompatibility?.headline ||
                    `Action Needed — Mintlayer Core ${core.latestVersion} Is Outside Tested Range (${supportedRange})`}
                </span>
              </div>
              <p className="text-rose-100/90">
                {core.coreCompatibility?.detail ||
                  'ML-PoolOps cannot automatically adapt to breaking Mintlayer Core minor, major, CLI, JSON-RPC, or Indexer API changes. Scripted auto-updates are blocked until you install a compatible ML-PoolOps release from GitHub.'}
              </p>
              {core.hardForkInstructions.length > 0 && (
                <ol className="space-y-1 text-[11px] text-rose-200/90">
                  {core.hardForkInstructions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ol>
              )}
              <p className="text-[11px] font-medium text-rose-100">
                Check <span className="font-mono">TheFlyingHotDog/ml-poolops</span> GitHub Releases for a compatible ML-PoolOps version BEFORE upgrading <span className="font-mono">node-daemon.exe</span> and <span className="font-mono">wallet-rpc-daemon.exe</span>.
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <a
                href={appReleasesUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                <span>Check ML-PoolOps Releases</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" />
              </a>
              <a
                href={MINTLAYER_CORE_RELEASES_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/40 bg-rose-950/60 px-3 py-2 text-xs font-medium text-rose-100 whitespace-nowrap hover:bg-rose-900/60"
              >
                <span>Core Release Notes</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" />
              </a>
            </div>
          </div>
        </div>
      )}

      {/* Hard-Fork Pause Notice with Exact Plain-English Instructions */}
      {!isUnsupportedCore &&
        core.hardForkPausedAutoSwap &&
        core.hardForkInstructions.length > 0 && (
        <div className="mt-4 rounded-lg border border-rose-500/45 bg-rose-950/35 p-4 text-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-2">
              <div className="flex items-center gap-2 font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>
                  Action Needed — Hard Fork Notice ({core.latestVersion}): Auto-Swap Paused Safely
                </span>
              </div>
              <p className="text-rose-100/90">{core.phaseSummary}</p>
              <ol className="space-y-1 text-[11px] text-rose-200/90">
                {core.hardForkInstructions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ol>
              <p className="text-[11px] font-medium text-rose-100">
                Always check <span className="font-mono">github.com/TheFlyingHotDog/ml-poolops/releases</span> for a compatible ML-PoolOps update before installing a hard-fork or new minor/major Mintlayer Core release.
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <a
                href={appReleasesUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                <span>Open ML-PoolOps Releases</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
              <a
                href={MINTLAYER_CORE_RELEASES_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/40 bg-rose-950/60 px-3 py-2 text-xs font-medium text-rose-100 whitespace-nowrap hover:bg-rose-900/60"
              >
                <span>Mintlayer Core Releases</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
              {!isMainnet && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void onApplyCoreSwap()}
                  className="shrink-0 rounded-lg border border-rose-400/50 bg-rose-500/20 px-3.5 py-2 text-xs font-semibold text-rose-100 whitespace-nowrap hover:bg-rose-500/30 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Simulate Hard-Fork Swap Drill ({core.latestVersion})
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Staged SHA-256 Rejection Notice */}
      {core.phase === 'rejected_sha256_mismatch' && (
        <div className="mt-4 rounded-lg border border-rose-500/45 bg-rose-950/35 p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>Staged Binary Rejected — SHA-256 Checksum Mismatch</span>
              </div>
              <p className="text-rose-100/90">{core.phaseSummary}</p>
            </div>
            <button
              type="button"
              disabled={isBusy}
              onClick={handleCheckAndApply}
              className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Re-Check Official Release
            </button>
          </div>
        </div>
      )}

      {/* Daemon Version Skew or IBD Safe Deferral Notice */}
      {core.daemonVersionSkewWarning && (
        <div className="mt-4 rounded-lg border border-rose-500/45 bg-rose-950/35 p-3.5 text-xs text-rose-100">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <div className="font-semibold text-white">
                Coupled Upgrade Required — Daemon Version Mismatch Detected
              </div>
              <p className="mt-0.5 text-rose-200/90">{core.daemonVersionSkewWarning}</p>
            </div>
          </div>
        </div>
      )}
      {core.ibdSafeDeferralActive && (
        <div className="mt-4 rounded-lg border border-amber-500/40 bg-amber-950/25 p-3.5 text-xs text-amber-100">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div className="font-semibold text-white">
                Initial Block Download (IBD) Safety Gate Active
              </div>
              <p className="mt-0.5 text-amber-200/90">
                Automatic binary swaps and forced restarts are paused while node-daemon completes IBD to protect the LMDB chainstate database.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Rollback Recovery Banner */}
      {core.lastRollbackReason && core.phase !== 'rejected_sha256_mismatch' && (
        <div className="mt-4 rounded-lg border border-amber-500/40 bg-amber-950/25 p-3.5 text-xs text-amber-100">
          <div className="flex items-start gap-2.5">
            <RotateCcw className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div className="font-semibold text-white">
                Rollback Protection Active — Running Verified {core.installedVersion}
              </div>
              <p className="mt-0.5 text-amber-200/90">{core.lastRollbackReason}</p>
            </div>
          </div>
        </div>
      )}

      {/* Main 2-Column Details: Mintlayer Core Binaries vs ML-PoolOps App GitHub Releases */}
      <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Mintlayer Core Binaries (node-daemon & wallet-rpc-daemon) */}
        <div className="min-w-0 space-y-4 lg:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0" data-help="core_compatibility_range">
              <h3 className="text-xs font-semibold text-white">
                Mintlayer Core Binaries (node-daemon &amp; wallet-rpc-daemon)
              </h3>
              <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                Tested Range: <span className="text-emerald-300">{supportedRange}</span> ·{' '}
                {core.installedVersionVerifiedFromDisk
                  ? `Detected ${core.installedVersion} on disk`
                  : `Tracked ${core.installedVersion} (not verified on disk)`}
              </div>
            </div>
            {core.previousVersion && !isMainnet && (
              <button
                type="button"
                data-help="auto_rollback_lock"
                disabled={isBusy}
                onClick={() => void onRollbackNow()}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-[11px] font-medium text-slate-300 whitespace-nowrap hover:border-amber-500/50 hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Simulate Rollback to {core.previousVersion}</span>
              </button>
            )}
          </div>

          {/* 5-Stage Swap Pipeline Bar (Only shows completed green stages when a drill/swap actually ran) */}
          <div className="space-y-1.5">
            <div className="text-[10px] font-medium text-slate-400">
              {isMainnet
                ? 'External Script Core Swap Pipeline (no in-app live swap runs on Mainnet)'
                : 'Simulation Core Swap Pipeline'}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {SWAP_PIPELINE_STEPS.map((st) => {
                const active = st.activePhases.includes(core.phase);
                const done =
                  st.completedAfter.includes(core.phase) &&
                  (core.phase !== 'idle_up_to_date' || core.lastSwapAt !== null);
                const isErr =
                  (core.phase === 'rejected_sha256_mismatch' ||
                    core.phase === 'unsupported_newer_core') &&
                  st.id === 'stage';
                return (
                  <div
                    key={st.id}
                    className={`rounded-lg border px-2.5 py-2 text-[11px] ${
                      isErr
                        ? 'border-rose-500/50 bg-rose-950/30 text-rose-200'
                        : active
                          ? 'border-amber-500/50 bg-amber-950/25 text-amber-200'
                          : done
                            ? 'border-emerald-500/30 bg-[#0b1120] text-emerald-300'
                            : 'border-slate-800 bg-[#0b1120] text-slate-500'
                    }`}
                  >
                    <div className="font-mono font-medium">{st.label}</div>
                  </div>
                );
              })}
            </div>
          </div>

          <p className="text-xs leading-relaxed text-slate-300">{core.phaseSummary}</p>

          {/* Clean Tabular Path & Verification Table */}
          <div className="divide-y divide-slate-800/80 border-t border-slate-800 text-xs">
            <div
              data-help="core_compatibility_range"
              className="flex items-center justify-between gap-3 py-2"
            >
              <span className="shrink-0 text-slate-400">Compatibility Status</span>
              <span
                className={`min-w-0 truncate text-right font-mono text-[11px] ${
                  isUnsupportedCore
                    ? 'text-rose-400'
                    : core.coreCompatibility?.status === 'upgrade_required_below_min'
                      ? 'text-amber-300'
                      : 'text-emerald-400'
                }`}
              >
                {core.coreCompatibility?.status === 'compatible'
                  ? `Compatible · ${supportedRange}`
                  : core.coreCompatibility?.headline || supportedRange}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="shrink-0 text-slate-400">Active Bin Folder</span>
              <span className="min-w-0 truncate text-right font-mono text-[11px] text-emerald-300">
                {core.activeBinDir}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="shrink-0 text-slate-400">Preserved Rollback Folder</span>
              <span className="min-w-0 truncate text-right font-mono text-[11px] text-slate-300">
                {core.previousBinDir || 'None detected yet'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="shrink-0 text-slate-400">Staged Update Directory</span>
              <span className="min-w-0 truncate text-right font-mono text-[11px] text-slate-300">
                {core.stagingDir}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="shrink-0 text-slate-400">In-Flight Transaction Gate</span>
              <span className="font-mono tabular-nums text-[11px] text-slate-200">
                {core.inFlightTxCount} pending · {core.healthCheckTimeoutSeconds}s health timeout
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="shrink-0 text-slate-400">SHA-256 Digest Status</span>
              <span
                className={`min-w-0 truncate text-right font-mono text-[11px] ${
                  core.phase === 'rejected_sha256_mismatch'
                    ? 'text-rose-400'
                    : isMainnet
                      ? core.expectedSha256FromRelease
                        ? 'text-sky-300'
                        : 'text-slate-300'
                      : core.sha256Verified
                        ? 'text-emerald-400'
                        : 'text-slate-300'
                }`}
              >
                {core.phase === 'rejected_sha256_mismatch'
                  ? 'Rejected — SHA-256 Mismatch'
                  : isMainnet
                    ? core.expectedSha256FromRelease
                      ? `Release Hash: ${core.expectedSha256FromRelease.slice(0, 12).toUpperCase()}… (Verify Externally)`
                      : 'Verify via Updater Script or Get-FileHash'
                    : core.sha256Verified
                      ? `Simulated Pass (${core.stagedArchiveSha256?.slice(0, 12).toUpperCase() || 'OK'})`
                      : 'Run Simulation Drill or Verify Externally'}
              </span>
            </div>
          </div>
        </div>

        {/* Right: ML-PoolOps App Releases (GitHub) & User-Data Preservation */}
        <div className="min-w-0 space-y-4 lg:col-span-6 lg:border-l lg:border-slate-800 lg:pl-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0" data-help="app_github_releases">
              <h3 className="text-xs font-semibold text-white">
                ML-PoolOps App Releases &amp; User-Data Preservation
              </h3>
              <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                Installed {app.currentAppVersion} · Latest GitHub: {app.latestAppVersion} ·{' '}
                {app.releaseApiSource === 'github_live' ? 'GitHub Live' : 'Cached'}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-amber-300/90">
                {app.deliveryMode === 'signed_electron_updater' && app.signatureVerified
                  ? 'Authenticode-Signed Build · Verified Auto-Updater Active'
                  : 'Community Build · Manual Update via GitHub Releases + SHA256SUMS.txt'}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <a
                href={appReleasesUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-help="app_github_releases"
                className="inline-flex items-center gap-1.5 rounded border border-sky-500/40 bg-sky-500/15 px-3 py-1 text-[11px] font-semibold text-sky-300 whitespace-nowrap hover:bg-sky-500/25"
              >
                <span>Open GitHub Releases</span>
                <ExternalLink className="h-3 w-3" />
              </a>
              {!isMainnet && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void onApplyAppSelfUpdate()}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-[11px] font-medium text-slate-300 whitespace-nowrap hover:border-sky-500/50 hover:text-sky-200 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  <span>Simulate App Drill</span>
                </button>
              )}
            </div>
          </div>

          <p className="text-xs leading-relaxed text-slate-300">{app.statusMessage}</p>

          {/* GitHub Release Update / SHA256SUMS Verification Box */}
          <div
            data-help="app_github_releases"
            className={`rounded-lg border p-3 text-xs ${
              app.updateAvailable
                ? 'border-sky-500/45 bg-sky-950/30 text-sky-100'
                : 'border-slate-800 bg-[#0b1120] text-slate-300'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-white">
                {app.updateAvailable
                  ? `New ML-PoolOps Release Available: ${app.latestAppVersion}`
                  : 'Verify Any Manual ML-PoolOps Release Installer (SHA-256)'}
              </span>
              {app.expectedInstallerSha256 && (
                <span className="font-mono text-[10px] text-emerald-300">
                  SHA256SUMS: {app.expectedInstallerSha256.slice(0, 16).toUpperCase()}…
                </span>
              )}
            </div>
            {app.updateAvailable && app.releaseNotesSummary && (
              <p className="mt-1 text-[11px] text-sky-200/90">{app.releaseNotesSummary}</p>
            )}
            <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
              Download <span className="font-mono text-slate-200">{app.installerAssetName || `ML-PoolOps-Setup-${app.latestAppVersion.replace(/^v/, '')}-x64.exe`}</span> and{' '}
              <span className="font-mono text-slate-200">{app.checksumAssetName || 'SHA256SUMS.txt'}</span> from{' '}
              <span className="font-mono text-sky-300">TheFlyingHotDog/ml-poolops</span>, verify in PowerShell, then run Setup:
            </p>
            <div className="mt-2 flex min-w-0 items-center justify-between gap-2 rounded border border-slate-800 bg-[#070b12] px-2.5 py-1.5 font-mono text-[11px] text-emerald-300">
              <span className="min-w-0 truncate">{verifyCommand}</span>
              <button
                type="button"
                onClick={() => void handleCopyVerifyCmd()}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
              >
                {copiedVerifyCmd ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-400" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="border-t border-slate-800 pt-3">
            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>Preserved Across Updates (%LOCALAPPDATA%\ML-PoolOps\user-data\)</span>
            </div>
            <ul className="divide-y divide-slate-800/70 text-xs">
              {app.preservedAssets.map((asset) => (
                <li key={asset.id} className="flex items-start justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <div className="font-medium text-slate-200">{asset.label}</div>
                    <div className="truncate font-mono text-[11px] text-slate-400">
                      {asset.detail}
                    </div>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Intact</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {/* Interactive Simulation-Only Update & Rollback Safety Drills */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-3.5">
        <span className="text-[11px] text-slate-400">
          {isMainnet
            ? 'Simulation update drills are locked while Live Mainnet is active (no disk binaries or app files are modified):'
            : 'Simulation-only update safety drills (models swap, hard-fork pause, rollback & SHA-256 reject without modifying disk binaries):'}
        </span>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('routine_core_swap')}
            className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 whitespace-nowrap hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Simulate Core Swap</span>
          </button>
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('failed_health_rollback')}
            className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 whitespace-nowrap hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Simulate Failed-Health Rollback</span>
          </button>
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('hard_fork_pause')}
            className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Simulate Hard-Fork Pause</span>
          </button>
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('staged_sha_mismatch')}
            className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Simulate SHA-256 Reject</span>
          </button>
        </div>
      </div>

      <ComponentUpdateCardsSection />
      {!isMainnet && <StageAndVerifyPanel isMainnet={isMainnet} />}
    </section>
  );
}
