import { hudFetch } from '../lib/api';
import { StageAndVerifyPanel } from './StageAndVerifyPanel';
import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Lock,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import type { CoreSwapPhase, FullStackUpdateState } from '../shared/types';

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
      return 'Ready to Apply';
    case 'applied':
      return 'Updated Safely';
    case 'blocked_safety_check':
      return 'Safety Check Paused';
    case 'rolled_back':
      return 'Restored Safely';
    default:
      return 'Checked & Ready';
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
            <h4 className="text-sm font-semibold text-slate-100">{card.friendlyName}</h4>
            <span className="rounded-full bg-slate-800 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
              {formatFriendlyUpdateBadge(card.status)}
            </span>
          </div>
          <p className="mt-1.5 text-xs text-slate-300 leading-relaxed">
            {card.plainEnglishNotice}
          </p>
          <div className="mt-2.5 flex items-center justify-between text-[11px] text-slate-400">
            <span>Current: {card.currentVersion}</span>
            <span>{card.requiresRestart ? 'Applies cleanly on restart' : 'Applies automatically'}</span>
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

  const core = updater.coreBinaryUpdate;
  const app = updater.appSelfUpdate;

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
        : 'text-amber-300';

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
      {/* Top Header & Primary Action */}
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-base font-semibold text-white">
              Autonomous Full-Stack Update Engine
            </h2>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className={`font-mono text-xs font-semibold ${badgeTone}`}>
              {updater.hudBadgeLabel}
            </span>
          </div>
          <p className="max-w-3xl text-xs leading-relaxed text-slate-400">
            Monitors official Mintlayer / RBB Lab releases every 6 hours and verified Windows 11 app packages — staging downloads, checking SHA-256 hashes, pausing on hard-fork notices, swapping versioned binaries cleanly between blocks, and auto-rolling back if health checks fail.
          </p>
        </div>

        <button
          type="button"
          data-help="auto_install_updates"
          disabled={isBusy}
          onClick={handleCheckAndApply}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
          <span>{isBusy ? 'Updating Safely…' : 'Check & Apply Updates Now'}</span>
        </button>
      </div>

      {/* Novice-Friendly Update Controls Row */}
      <div className="grid grid-cols-1 gap-4 border-b border-slate-800 py-4 md:grid-cols-2">
        {/* Toggle 1: Auto-Install Official Updates Automatically (Recommended — ON) */}
        <div
          data-help="auto_install_updates"
          className="flex items-start justify-between gap-4"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Cpu className="h-3.5 w-3.5 text-emerald-400" />
              <span>Auto-Install Official Updates Automatically (Recommended — ON)</span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Automatically stages, SHA-256 verifies, and swaps routine Mintlayer Core &amp; orchestrator updates without touching your keys. Always pauses on mandatory hard-fork notices.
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

        {/* Toggle 2: Auto-Rollback on Failure Safety Lock */}
        <div
          data-help="auto_rollback_lock"
          className="flex items-start justify-between gap-4 md:border-l md:border-slate-800 md:pl-4"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Lock className="h-3.5 w-3.5 text-sky-400" />
              <span>Auto-Rollback on Failure (Safety Lock)</span>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Keeps your previous verified binary folder intact ({core.previousVersion || 'v1.4.5'}). If a new release fails health or chain sync within {core.healthCheckTimeoutSeconds}s, the app automatically restores the previous version and resumes staking.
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

      {/* Hard-Fork Pause Notice with Exact Plain-English Instructions */}
      {core.hardForkPausedAutoSwap && core.hardForkInstructions.length > 0 && (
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
            </div>
            <button
              type="button"
              disabled={isBusy || isMainnet}
              title={
                isMainnet
                  ? 'Simulated binary swap is locked on Live Mainnet — install official Mintlayer Core releases manually or via verified Windows installer.'
                  : undefined
              }
              onClick={() => void onApplyCoreSwap()}
              className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Approve &amp; Apply Hard-Fork Swap ({core.latestVersion})
            </button>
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

      {/* Main 2-Column Details: Core Binary Swap Engine vs Orchestrator App Self-Updater */}
      <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Mintlayer Core Binary Updater (node-daemon & wallet-rpc-daemon) */}
        <div className="space-y-4 lg:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-white">
              Mintlayer / RBB Lab Binaries (node-daemon &amp; wallet-rpc-daemon)
            </h3>
            {core.previousVersion && (
              <button
                type="button"
                data-help="auto_rollback_lock"
                disabled={isBusy || isMainnet}
                title={
                  isMainnet
                    ? 'Simulated binary rollback is locked while Live Mainnet is active'
                    : undefined
                }
                onClick={() => void onRollbackNow()}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-[11px] font-medium text-slate-300 whitespace-nowrap hover:border-amber-500/50 hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Roll Back to {core.previousVersion}</span>
              </button>
            )}
          </div>

          {/* 5-Stage Safe Swap Pipeline Bar */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {SWAP_PIPELINE_STEPS.map((st) => {
              const active = st.activePhases.includes(core.phase);
              const done = st.completedAfter.includes(core.phase);
              const isErr =
                core.phase === 'rejected_sha256_mismatch' && st.id === 'stage';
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

          <p className="text-xs leading-relaxed text-slate-300">{core.phaseSummary}</p>

          {/* Clean Tabular Path & Verification Table */}
          <div className="divide-y divide-slate-800/80 border-t border-slate-800 text-xs">
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="text-slate-400">Active Versioned Bin Folder</span>
              <span className="truncate font-mono text-[11px] text-emerald-300">
                {core.activeBinDir}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="text-slate-400">Preserved Rollback Folder</span>
              <span className="truncate font-mono text-[11px] text-slate-300">
                {core.previousBinDir || 'None yet'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="text-slate-400">Staged Update Directory</span>
              <span className="truncate font-mono text-[11px] text-slate-300">
                {core.stagingDir}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="text-slate-400">In-Flight Transaction Gate</span>
              <span className="font-mono tabular-nums text-[11px] text-slate-200">
                {core.inFlightTxCount} pending · {core.healthCheckTimeoutSeconds}s health timeout
              </span>
            </div>
            <div className="flex items-center justify-between gap-3 py-2">
              <span className="text-slate-400">SHA-256 Digest Status</span>
              <span
                className={`font-mono text-[11px] ${
                  core.sha256Verified ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {core.sha256Verified
                  ? `Verified (${core.stagedArchiveSha256?.slice(0, 12).toUpperCase() || 'OK'})`
                  : 'Verification Required / Rejected'}
              </span>
            </div>
          </div>
        </div>

        {/* Right: Orchestrator App Self-Update & Preserved Vault/Config Guarantees */}
        <div className="space-y-4 lg:col-span-6 lg:border-l lg:border-slate-800 lg:pl-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-white">
                Orchestrator App Self-Update &amp; State Preservation
              </h3>
              <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                Installed {app.currentAppVersion} · SHA-256 &amp; Signature{' '}
                {app.sha256Verified && app.signatureVerified ? 'Verified' : 'Checking…'} · Post-Update Endpoint Sync{' '}
                {app.postUpdateEndpointResynced ? 'OK' : 'Pending'}
              </div>
            </div>
            <button
              type="button"
              disabled={isBusy || isMainnet}
              title={isMainnet ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => void onApplyAppSelfUpdate()}
              className="inline-flex items-center gap-1.5 rounded border border-sky-500/40 bg-sky-500/15 px-3 py-1 text-[11px] font-semibold text-sky-300 whitespace-nowrap hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Download className="h-3 w-3" />
              <span>Test App Self-Update</span>
            </button>
          </div>

          <p className="text-xs leading-relaxed text-slate-300">{app.statusMessage}</p>

          <div className="border-t border-slate-800 pt-3">
            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-slate-300">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              <span>Guaranteed Preserved Across All App &amp; Binary Updates</span>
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

      {/* Interactive Update & Rollback Verification Drills */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-3.5">
        <span className="text-[11px] text-slate-400">
          {isMainnet
            ? 'Simulation update drills are locked while Live Mainnet is active:'
            : 'Verify autonomous update, hard-fork pause, rollback & vault preservation flows:'}
        </span>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('routine_core_swap')}
            className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300 whitespace-nowrap hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Safe Core Swap</span>
          </button>
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('failed_health_rollback')}
            className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-200 whitespace-nowrap hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Failed-Health Auto-Rollback</span>
          </button>
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('hard_fork_pause')}
            className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Hard-Fork Pause Notice</span>
          </button>
          <button
            type="button"
            disabled={isBusy || isMainnet}
            onClick={() => void onTriggerDrill('staged_sha_mismatch')}
            className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-3 w-3" />
            <span>Staged SHA-256 Reject</span>
          </button>
        </div>
      </div>

      <ComponentUpdateCardsSection />
      {!isMainnet && <StageAndVerifyPanel isMainnet={isMainnet} />}
    </section>
  );
}
