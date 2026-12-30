import {
  AlertTriangle,
  BatteryCharging,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  HardDrive,
  Loader2,
  LogOut,
  Minimize2,
  Monitor,
  Network,
  Play,
  Power,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Square,
  Terminal,
  Wallet,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api, downloadTextFile, updateUpsPowerConfig } from '../lib/api';
import { writeClipboardTextSafe } from '../lib/clipboard';
import { isRemoteAppVersionNewer, sanitizeAppReleaseUrl } from '../shared/appUpdateNotice';
import type {
  OrchestratorState,
  ResourceGuardScalingTier,
  ShutdownMode,
  WalletRpcAuthMode,
  WindowsDeploymentArtifact,
} from '../shared/types';
import type { DesktopRuntimeStatus } from '../types/electron';

interface SystemSettingsProps {
  state: OrchestratorState;
  advancedMode: boolean;
  onStateChange: (next: OrchestratorState) => void;
  onUpdateWatchdog: (partial: Partial<OrchestratorState['watchdogConfig']>) => Promise<void>;
  onRedetectConfigSync: () => Promise<void>;
  onSetAuthMode: (mode: WalletRpcAuthMode) => Promise<void>;
  onUpdateResourceGuard: (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) => Promise<void>;
  onInstallCore: (autoStart?: boolean) => Promise<void>;
  onStartCore: () => Promise<void>;
  onStopCore: () => Promise<void>;
  onRestartCore: () => Promise<void>;
}

const TIER_META: Record<
  ResourceGuardScalingTier,
  { title: string; subtitle: string; detail: string }
> = {
  conservative: {
    title: 'Conservative',
    subtitle: 'Daily-Driver PC',
    detail: '25% Win buffer · 0.75 GB/pool · 3/thread · max 50',
  },
  balanced: {
    title: 'Balanced',
    subtitle: 'Mixed-Use Staking PC',
    detail: '20% Win buffer · 0.30 GB/pool · 6/thread · max 120',
  },
  high_capacity: {
    title: 'High Capacity',
    subtitle: 'Dedicated PC',
    detail: '15% Win buffer · 0.12 GB/pool · 12/thread · max 250',
  },
  unrestricted: {
    title: 'Unrestricted',
    subtitle: 'Custom Override',
    detail: 'Bypass RAM/CPU cap up to 250 · keeps SSD brake',
  },
};

export function SystemSettings({
  state,
  advancedMode,
  onStateChange,
  onUpdateWatchdog,
  onRedetectConfigSync,
  onSetAuthMode,
  onUpdateResourceGuard,
  onInstallCore,
  onStartCore,
  onStopCore,
  onRestartCore,
}: SystemSettingsProps) {
  const cfg = state.watchdogConfig;
  const dm = state.daemonManager;
  const rg = state.resourceGuard;
  const sg = state.safeguards;
  const pf = sg.peerFirewall;
  const cd = sg.clockDrift;
  const exposure = state.hostExposureAudit ?? sg.hostExposure ?? null;
  const exposedSockets = exposure?.exposedRpcSockets ?? [];
  const configSync = state.configSync;
  const appUpdater = configSync.appUpdater;
  const ups = state.upsPower;
  const isElectron = typeof window !== 'undefined' && Boolean(window.mlDesktop?.isElectron);

  const [desktopStatus, setDesktopStatus] = useState<DesktopRuntimeStatus | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'ok' | 'warn' | 'err';
    text: string;
  } | null>(null);
  const [confirmDisableToggle, setConfirmDisableToggle] = useState<{
    key: 'autoResumeAfterReboot' | 'keepPcAwakeWhileStaking';
    title: string;
    description: string;
  } | null>(null);
  const [confirmStopDaemonsOpen, setConfirmStopDaemonsOpen] = useState(false);
  const [confirmStopNodeOpen, setConfirmStopNodeOpen] = useState(false);
  const [confirmUpdateCoreOpen, setConfirmUpdateCoreOpen] = useState(false);
  const [quittingMode, setQuittingMode] = useState<ShutdownMode | null>(null);

  const [artifacts, setArtifacts] = useState<WindowsDeploymentArtifact[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clockRemediationCmd, setClockRemediationCmd] = useState<string | null>(
    cd.remediationCommand ?? null
  );
  const [upsThresholdDraft, setUpsThresholdDraft] = useState<string>(
    String(ups?.criticalPowerThresholdPct ?? 15)
  );
  const [upsThresholdEditing, setUpsThresholdEditing] = useState(false);

  // M26: Keep clockRemediationCmd synchronized with live backend clock-drift state after mount
  useEffect(() => {
    setClockRemediationCmd(cd.remediationCommand ?? null);
  }, [cd.remediationCommand]);

  useEffect(() => {
    if (!upsThresholdEditing && typeof ups?.criticalPowerThresholdPct === 'number') {
      setUpsThresholdDraft(String(ups.criticalPowerThresholdPct));
    }
  }, [ups?.criticalPowerThresholdPct, upsThresholdEditing]);

  const refreshDesktopStatus = useCallback(async () => {
    if (!window.mlDesktop?.isElectron) return;
    try {
      const next = await window.mlDesktop.getDesktopStatus();
      setDesktopStatus(next);
    } catch {
      // Non-fatal in browser or restricted mode
    }
  }, []);

  useEffect(() => {
    void refreshDesktopStatus();
  }, [
    cfg.autoResumeAfterReboot,
    cfg.keepPcAwakeWhileStaking,
    cfg.minimizeToTrayOnClose,
    refreshDesktopStatus,
  ]);

  const loadArtifacts = useCallback(async () => {
    if (!advancedMode) return;
    setArtifactsLoading(true);
    try {
      const res = await api.getWindowsArtifacts();
      setArtifacts(res.artifacts || []);
    } catch {
      // Ignore transient error; user can retry
    } finally {
      setArtifactsLoading(false);
    }
  }, [advancedMode]);

  useEffect(() => {
    void loadArtifacts();
  }, [
    loadArtifacts,
    cfg.autoResumeAfterReboot,
    cfg.keepPcAwakeWhileStaking,
    state.sharedNodeDaemon.rpcBindAddress,
    state.sharedNodeDaemon.walletRpcBindAddress,
    state.startupController.walletPhase.authMode,
    rg.config.belowNormalDuringSync,
  ]);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyKey !== null) return;
    setBusyKey(key);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Action failed.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleWatchdog = (
    key: 'autoResumeAfterReboot' | 'keepPcAwakeWhileStaking' | 'minimizeToTrayOnClose'
  ) => {
    const nextVal = !cfg[key];
    if (!nextVal && (key === 'autoResumeAfterReboot' || key === 'keepPcAwakeWhileStaking')) {
      setConfirmDisableToggle({
        key,
        title:
          key === 'autoResumeAfterReboot'
            ? 'Disable Auto-Resume on Windows Sign-In?'
            : 'Disable Keep PC Awake While Staking?',
        description:
          key === 'autoResumeAfterReboot'
            ? 'Disabling Auto-Resume turns off the Windows sign-in launch item so ML-PoolOps will not relaunch automatically after a Windows restart.'
            : 'Turning off Keep PC Awake allows Windows 11 to enter idle sleep while staking, which disconnects your node and pauses PoS block signing.',
      });
      return;
    }
    void runAction(`wd_${key}`, async () => {
      await onUpdateWatchdog({ [key]: nextVal });
    });
  };

  const handleSafeQuit = async (mode: ShutdownMode) => {
    if (!window.mlDesktop?.quitSafely || quittingMode !== null) return;
    setQuittingMode(mode);
    setFeedback(null);
    try {
      const res = await window.mlDesktop.quitSafely(mode);
      if (res && !res.ok) {
        setFeedback({ type: 'err', text: res.summary || 'Graceful shutdown reported an error.' });
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Quit request failed.',
      });
    } finally {
      setQuittingMode(null);
      setConfirmStopDaemonsOpen(false);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    const res = await writeClipboardTextSafe(text, { sensitive: false });
    if (res.ok) {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    }
  };

  // Connection & PoS health indicators
  const nodeHealth = state.dashboardTelemetry?.nodeHealth;
  const nodeReachable = Boolean(nodeHealth?.nodeDaemonReachable || dm?.nodeRunning);
  const walletReachable = Boolean(
    nodeHealth?.walletDaemonReachable || state.liveDaemonWallet.daemonReachable || dm?.walletRunning
  );
  const effectiveSyncPct =
    dm?.status === 'syncing_node' &&
    typeof dm.syncProgressPct === 'number' &&
    dm.syncProgressPct > 0
      ? dm.syncProgressPct
      : state.sharedNodeDaemon.syncProgressPct || 0;
  const nodeSynced =
    nodeReachable &&
    nodeHealth?.isInitialBlockDownload === false &&
    effectiveSyncPct >= 100;
  const activeChainHeight =
    state.benchmark.liveChainHeight ??
    configSync.indexer.liveChainHeight ??
    state.sharedNodeDaemon.chainHeight;
  const dmBusy =
    dm?.status === 'downloading' ||
    dm?.status === 'verifying' ||
    dm?.status === 'extracting' ||
    dm?.status === 'starting_node' ||
    dm?.status === 'syncing_node' ||
    dm?.status === 'starting_wallet' ||
    dm?.status === 'stopping';
  const stakingActive = state.liveDaemonWallet.stakingStatus === 'staking';
  const coreUpdateEligible = Boolean(
    dm?.updateAvailable &&
      dm.availableVersion &&
      (!dm.installedVersion || isRemoteAppVersionNewer(dm.availableVersion, dm.installedVersion)) &&
      !dm.adoptedExternalNode &&
      !dm.adoptedExternalWallet &&
      !dm.externalWatchdogDetected
  );
  const dmProgressPct =
    dm?.status === 'downloading'
      ? dm.downloadProgressPct
      : dm?.status === 'syncing_node'
        ? Math.round(effectiveSyncPct)
        : null;

  // L10: Distinguish critical, amber warning, unknown, syncing, and verified healthy clock states cleanly
  const clockCritical = cd.alertActive || cd.status === 'warning_drift_exceeded';
  const clockAmber = !clockCritical && cd.status === 'amber_drift_warning';
  const clockUnknown = !clockCritical && !clockAmber && cd.status === 'unknown';
  const clockSyncing = !clockCritical && !clockAmber && !clockUnknown && cd.status === 'syncing';
  const clockOk = !clockCritical && !clockAmber && !clockUnknown && !clockSyncing;
  const clockNeedsSync = clockCritical || clockAmber;
  const clockToneClass = clockCritical
    ? 'text-rose-400'
    : clockAmber
      ? 'text-amber-300'
      : clockUnknown || clockSyncing
        ? 'text-slate-400'
        : 'text-emerald-400';
  const clockStatusLabel =
    cd.status === 'unknown'
      ? 'Not Checked Yet'
      : cd.status === 'syncing'
        ? 'Syncing…'
        : `${cd.driftMs >= 0 ? '+' : ''}${
            cd.absDriftMs >= 1000 ? `${(cd.driftMs / 1000).toFixed(2)}s` : `${Math.round(cd.driftMs)} ms`
          }`;
  const peersOk = !pf.peerWarningActive && pf.activePeerCount >= pf.minHealthyPeers;
  const diskOk = !rg.lowDiskBrake.emergencyBrakeActive && !rg.lowDiskBrake.warningActive;
  // H20: Fail-closed loopback audit — NEVER green/verified unless an audit actually succeeded with zero probe errors
  const loopbackAudited = Boolean(exposure?.lastCheckedAt) && !exposure?.probeError;
  const loopbackOk = loopbackAudited && exposedSockets.length === 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-white">
            System &amp; Settings
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            1-click Mintlayer Core node management on <span className="font-mono text-emerald-300">127.0.0.1</span>, silent PoS health checks, and Windows uptime controls.
          </p>
        </div>
        <button
          type="button"
          disabled={busyKey !== null}
          onClick={() => void runAction('redetect', () => onRedetectConfigSync())}
          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-45"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busyKey === 'redetect' ? 'animate-spin' : ''}`} />
          <span>{busyKey === 'redetect' ? 'Scanning…' : 'Re-Detect Local Daemons'}</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              : feedback.type === 'warn'
                ? 'border-amber-500/45 bg-amber-950/30 text-amber-200'
                : 'border-rose-500/45 bg-rose-950/35 text-rose-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* SIMPLE VIEW — Always visible */}
      {/* 1. Local 127.0.0.1 Daemon Connection + Silent PoS Health Badges */}
      <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-base font-semibold text-white">
              Local Node &amp; PoS Health (127.0.0.1)
            </h2>
          </div>
          <span className="font-mono text-xs text-slate-400">
            {state.sharedNodeDaemon.chainHeight > 0
              ? `Local #${state.sharedNodeDaemon.chainHeight.toLocaleString()}${
                  activeChainHeight > state.sharedNodeDaemon.chainHeight
                    ? ` / Tip #${activeChainHeight.toLocaleString()}`
                    : ''
                }`
              : `Tip #${activeChainHeight.toLocaleString()}`}{' '}
            · Sync {effectiveSyncPct.toFixed(0)}%
          </span>
        </div>

        {/* 1-Click In-App Mintlayer Core Lifecycle Control Bar */}
        <div className="space-y-3 rounded-lg border border-emerald-500/25 bg-[#0b1120] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-white">
                <span>Mintlayer Core (Local Node &amp; Wallet)</span>
                {dm?.installedVersion && (
                  <span className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                    {dm.installedVersion}
                  </span>
                )}
                {(dm?.adoptedExternalNode || dm?.adoptedExternalWallet) && (
                  <span className="rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                    External Daemon
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-300">
                {dm?.headline || 'Checking local Mintlayer Core status…'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(!dm || dm.status === 'not_installed') && (
                <button
                  type="button"
                  disabled={busyKey !== null || dm?.installSupported === false}
                  onClick={() => void runAction('dm_install_start', () => onInstallCore(true))}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>Install &amp; Start Mintlayer Core</span>
                </button>
              )}

              {dm?.status === 'installed_stopped' && (
                <>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => void runAction('dm_start', () => onStartCore())}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>Start Mintlayer Node</span>
                  </button>
                  {coreUpdateEligible && dm.availableVersion && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => void runAction('dm_update', () => onInstallCore(false))}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-45"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Update to {dm.availableVersion}</span>
                    </button>
                  )}
                </>
              )}

              {dm?.status === 'syncing_node' && !dm.externalWatchdogDetected && dm.installed && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void runAction('dm_restart', () => onRestartCore())}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold disabled:opacity-45 ${
                    dm.ibdStallDetected
                      ? 'bg-amber-600 text-white hover:bg-amber-500'
                      : 'border border-sky-500/40 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
                  }`}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Restart Node Safely</span>
                </button>
              )}

              {dmBusy && dm?.status !== 'stopping' && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() => void runAction('dm_cancel', () => onStopCore())}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/45 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-45"
                >
                  <Square className="h-3.5 w-3.5" />
                  <span>Cancel / Stop</span>
                </button>
              )}

              {dm?.status === 'stopping' && (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs font-semibold text-amber-200">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>
                    {dm.ibdShutdownInProgress
                      ? `Flushing LMDB (${dm.ibdShutdownElapsedSec}s / 180s)…`
                      : 'Stopping Safely…'}
                  </span>
                </span>
              )}

              {dm?.status === 'running' && (
                <>
                  {coreUpdateEligible && dm.availableVersion && (
                    <button
                      type="button"
                      disabled={busyKey !== null}
                      onClick={() => {
                        if (stakingActive) {
                          setConfirmUpdateCoreOpen(true);
                        } else {
                          void runAction('dm_update_run', () => onInstallCore(true));
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-45"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Update to {dm.availableVersion}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => {
                      if (stakingActive) {
                        setConfirmStopNodeOpen(true);
                      } else {
                        void runAction('dm_stop', () => onStopCore());
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/45 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-45"
                  >
                    <Square className="h-3.5 w-3.5" />
                    <span>Stop Node</span>
                  </button>
                </>
              )}

              {dm?.status === 'error' && (
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    void runAction('dm_retry', () =>
                      dm.installed ? onStartCore() : onInstallCore(true)
                    )
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Retry</span>
                </button>
              )}
            </div>
          </div>

          {dmBusy && (
            <div className="space-y-1">
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    dm?.status === 'stopping' || dm?.ibdStallDetected
                      ? 'bg-amber-400'
                      : 'bg-emerald-500'
                  }`}
                  style={{
                    width:
                      dmProgressPct !== null
                        ? `${Math.max(4, Math.min(100, dmProgressPct))}%`
                        : '45%',
                  }}
                />
              </div>
              {dm?.status === 'downloading' && dm.downloadedBytes > 0 && (
                <div className="text-[11px] font-mono text-slate-400">
                  {(dm.downloadedBytes / (1024 * 1024)).toFixed(1)} MB
                  {dm.totalBytes ? ` / ${(dm.totalBytes / (1024 * 1024)).toFixed(1)} MB` : ''}
                  {dmProgressPct !== null ? ` (${dmProgressPct}%)` : ''}
                </div>
              )}
            </div>
          )}

          {dm?.ibdStallDetected && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-950/35 px-3 py-2 text-xs text-amber-100">
              Sync stalled at Block #
              {(dm.ibdStalledAtHeight ?? state.sharedNodeDaemon.chainHeight).toLocaleString()} (
              {dm.ibdStalledMinutes}m without progress — typical of wedged P2P peers in Core). Click{' '}
              <strong>Restart Node Safely</strong> to issue a clean <code>node_shutdown</code> LMDB
              flush and reconnect fresh peers without losing synced blocks.
            </div>
          )}

          {(configSync.coreUpdater.status === 'unsupported_newer_core' ||
            configSync.coreUpdater.coreCompatibility?.requiresPoolOpsUpdate) && (
            <div className="rounded-lg border border-amber-500/45 bg-amber-950/35 px-3 py-2 text-xs text-amber-100">
              <div className="font-semibold text-amber-200">
                {configSync.coreUpdater.coreCompatibility?.headline ||
                  'Unaudited Mintlayer Core Release Blocked'}
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-amber-100/90">
                {configSync.coreUpdater.coreCompatibility?.detail ||
                  `Release Monitor & 1-Click Core Updater is pinned to audited Mintlayer Core ${configSync.coreUpdater.supportedCoreRangeLabel}. Update ML-PoolOps before upgrading to a newer Core release.`}
              </p>
            </div>
          )}

          {dm?.lastError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
              {dm.lastError}
            </div>
          )}
        </div>

        {/* Node & Wallet Daemon Status */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
            <div className="flex items-center gap-2.5">
              <Server className={`h-4 w-4 ${nodeReachable ? 'text-emerald-400' : 'text-amber-400'}`} />
              <div>
                <div className="font-semibold text-white">Mintlayer Node (node-daemon)</div>
                <div className="font-mono text-[11px] text-slate-400">
                  {configSync.nodeRpc.url}
                </div>
              </div>
            </div>
            <span
              className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-semibold ${
                nodeSynced
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : nodeReachable
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                    : 'border-slate-700 bg-slate-800 text-slate-300'
              }`}
            >
              {nodeSynced ? 'Online & Synced' : nodeReachable ? 'Syncing' : 'Offline'}
            </span>
          </div>

          <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
            <div className="flex items-center gap-2.5">
              <Wallet className={`h-4 w-4 ${walletReachable ? 'text-sky-400' : 'text-amber-400'}`} />
              <div>
                <div className="font-semibold text-white">Wallet Daemon (wallet-rpc-daemon)</div>
                <div className="font-mono text-[11px] text-slate-400">
                  {configSync.walletRpc.url}
                </div>
              </div>
            </div>
            <span
              className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-semibold ${
                walletReachable
                  ? state.liveDaemonWallet.walletOpen && !state.liveDaemonWallet.walletLocked
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                  : 'border-slate-700 bg-slate-800 text-slate-300'
              }`}
            >
              {walletReachable
                ? state.liveDaemonWallet.walletOpen
                  ? state.liveDaemonWallet.walletLocked
                    ? 'Locked'
                    : 'Open & Unlocked'
                  : 'No Wallet Open'
                : 'Offline'}
            </span>
          </div>
        </div>

        {/* 4 Essential Silent PoS Health Badges */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-slate-300">
                <Clock className="h-3.5 w-3.5 text-sky-400" />
                <span>Clock Drift (&lt;1.5s)</span>
              </span>
              <span className={`font-mono font-semibold ${clockToneClass}`}>
                {clockStatusLabel}
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-slate-300">
                <Network className="h-3.5 w-3.5 text-emerald-400" />
                <span>P2P Peers (&ge;4)</span>
              </span>
              <span className={`font-mono font-semibold ${peersOk ? 'text-emerald-400' : 'text-amber-300'}`}>
                {pf.activePeerCount} peers
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-slate-300">
                <HardDrive className="h-3.5 w-3.5 text-sky-400" />
                <span>SSD Free Space</span>
              </span>
              <span className={`font-mono font-semibold ${diskOk ? 'text-emerald-400' : 'text-rose-400'}`}>
                {rg.metrics.ssdFreeGb.toFixed(1)} GB
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-slate-300">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                <span>Loopback RPC</span>
              </span>
              <span
                className={`font-mono font-semibold ${
                  exposedSockets.length > 0
                    ? 'text-rose-400'
                    : exposure?.probeError
                      ? 'text-amber-300'
                      : loopbackOk
                        ? 'text-emerald-400'
                        : 'text-slate-400'
                }`}
              >
                {exposedSockets.length > 0
                  ? `${exposedSockets.length} Exposed`
                  : exposure?.probeError
                    ? 'Audit Failed'
                    : loopbackOk
                      ? '127.0.0.1 Only'
                      : 'Not Audited'}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* 2. Windows 11 Uptime, Tray & Safe Quit */}
      <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-sky-400" />
            <h2 className="font-display text-base font-semibold text-white">
              Windows 11 Uptime &amp; Desktop Controls
            </h2>
          </div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
            <BatteryCharging className="h-3.5 w-3.5 text-emerald-400" />
            <span>
              Power: {ups?.powerSource === 'battery' ? 'Battery' : ups?.powerSource === 'ups' ? 'UPS' : 'AC Mains'}
              {typeof ups?.batteryPercent === 'number' ? ` (${Math.round(ups.batteryPercent)}%)` : ''}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 text-xs md:grid-cols-3">
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] px-3.5 py-2.5">
            <div>
              <div className="font-medium text-white">Minimize to System Tray on Close</div>
              <div className="text-[11px] text-slate-400">
                Keeps local staking &amp; Mobile Companion running when you close the window.
              </div>
            </div>
            <input
              type="checkbox"
              checked={cfg.minimizeToTrayOnClose}
              disabled={busyKey !== null}
              onChange={() => handleToggleWatchdog('minimizeToTrayOnClose')}
              className="h-4 w-4 rounded border-slate-600 bg-slate-900"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] px-3.5 py-2.5">
            <div>
              <div className="font-medium text-white">Keep PC Awake While Staking</div>
              <div className="text-[11px] text-slate-400">
                Prevents Windows idle sleep while pools are actively signing PoS blocks.
              </div>
            </div>
            <input
              type="checkbox"
              checked={cfg.keepPcAwakeWhileStaking}
              disabled={busyKey !== null}
              onChange={() => handleToggleWatchdog('keepPcAwakeWhileStaking')}
              className="h-4 w-4 rounded border-slate-600 bg-slate-900"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] px-3.5 py-2.5">
            <div>
              <div className="font-medium text-white">Auto-Start at Windows Sign-In</div>
              <div className="text-[11px] text-slate-400">
                Reopens ML-PoolOps &amp; resumes your local Mintlayer node after a Windows reboot.
              </div>
            </div>
            <input
              type="checkbox"
              checked={cfg.autoResumeAfterReboot}
              disabled={busyKey !== null}
              onChange={() => handleToggleWatchdog('autoResumeAfterReboot')}
              className="h-4 w-4 rounded border-slate-600 bg-slate-900"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
          <button
            type="button"
            disabled={busyKey !== null}
            onClick={() =>
              void runAction('app_update_check', async () => {
                const next = await api.checkAppUpdates(true);
                onStateChange(next);
                const nextApp = next.configSync.appUpdater;
                const hasNewer =
                  nextApp.updateAvailable &&
                  isRemoteAppVersionNewer(nextApp.latestVersion, nextApp.installedVersion);
                if (hasNewer && nextApp.checksumMismatchDetected) {
                  setFeedback({
                    type: 'warn',
                    text: `ML-PoolOps ${nextApp.latestVersion} was found, but release checksum metadata disagreed (fail-closed). Inspect SHA256SUMS.txt directly on GitHub Releases before installing.`,
                  });
                } else if (hasNewer && nextApp.source !== 'github_live') {
                  setFeedback({
                    type: 'warn',
                    text: `GitHub Releases temporarily unreachable or rate-limited; showing last cached notice for ML-PoolOps ${nextApp.latestVersion} (installed: ${nextApp.installedVersion}).`,
                  });
                } else if (hasNewer) {
                  setFeedback({
                    type: 'ok',
                    text: `ML-PoolOps ${nextApp.latestVersion} is available on GitHub Releases (installed: ${nextApp.installedVersion}). See the update banner above for SHA256SUMS.txt verification.`,
                  });
                } else if (nextApp.source === 'github_live') {
                  setFeedback({
                    type: 'ok',
                    text: `ML-PoolOps ${nextApp.installedVersion} is up to date with GitHub Releases.`,
                  });
                } else {
                  setFeedback({
                    type: 'warn',
                    text: `GitHub Releases temporarily unreachable or rate-limited; keeping last known status for ML-PoolOps ${nextApp.installedVersion}.`,
                  });
                }
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyKey === 'app_update_check' ? 'animate-spin' : ''}`} />
            <span>
              {busyKey === 'app_update_check' ? 'Checking Releases…' : 'Check for App Updates'}
            </span>
          </button>

          {appUpdater && (
            <a
              href={sanitizeAppReleaseUrl(appUpdater.releaseUrl, appUpdater.latestVersion)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-[11px] text-slate-300 hover:border-sky-500/45 hover:text-white"
            >
              <span>
                ML-PoolOps {appUpdater.installedVersion}
                {appUpdater.updateAvailable &&
                isRemoteAppVersionNewer(appUpdater.latestVersion, appUpdater.installedVersion)
                  ? ` → ${appUpdater.latestVersion} available`
                  : ''}
              </span>
              <ExternalLink className="h-3 w-3 text-sky-400" aria-hidden="true" />
              <span className="sr-only"> (opens in external browser)</span>
            </a>
          )}

          {isElectron && window.mlDesktop?.openUserDataFolder && (
            <button
              type="button"
              onClick={() => void window.mlDesktop?.openUserDataFolder?.()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <FolderOpen className="h-3.5 w-3.5 text-emerald-400" />
              <span>Open User Data Folder</span>
            </button>
          )}
          {isElectron && window.mlDesktop?.minimizeToTray && (
            <button
              type="button"
              disabled={desktopStatus?.trayActive === false}
              onClick={() => void window.mlDesktop?.minimizeToTray?.()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40"
            >
              <Minimize2 className="h-3.5 w-3.5 text-sky-400" />
              <span>Minimize to Tray</span>
            </button>
          )}
          {isElectron && window.mlDesktop?.quitSafely && (
            <>
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => void handleSafeQuit('hud_only')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-40"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>{quittingMode === 'hud_only' ? 'Closing…' : 'Quit HUD (Keep Daemons)'}</span>
              </button>
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => setConfirmStopDaemonsOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/45 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-40"
              >
                <Power className="h-3.5 w-3.5" />
                <span>Stop Daemons &amp; Quit</span>
              </button>
            </>
          )}
          {!isElectron && (
            <span className="text-[11px] text-slate-400">
              Tray &amp; Safe Quit buttons are active inside the Windows desktop app (<span className="font-mono">ML-PoolOps.exe</span>).
            </span>
          )}
        </div>
      </section>

      {/* ADVANCED VIEW — Shown only when advancedMode === true */}
      {advancedMode && (
        <div className="space-y-6">
          {/* 3. RPC Endpoints, Auth Mode & Mintlayer Core Compatibility */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-emerald-400" />
                <h2 className="font-display text-base font-semibold text-white">
                  RPC Endpoints, Auth Mode &amp; Core Compatibility
                </h2>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-400">Wallet RPC Auth:</span>
                {(['cookie_file', 'user_pass'] as WalletRpcAuthMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => void onSetAuthMode(mode)}
                    className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium ${
                      state.startupController.walletPhase.authMode === mode
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-[#0b1120] text-slate-400 hover:text-white'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                <div className="font-semibold text-white">Node RPC Cookie &amp; Endpoint</div>
                <div className="mt-1 font-mono text-sky-300">{configSync.nodeRpc.url}</div>
                <div className="mt-1 text-[11px] text-slate-400">{configSync.nodeRpc.plainEnglishNote}</div>
                <div className="mt-1.5 font-mono text-[10px] text-slate-500">
                  {configSync.nodeRpc.authSource === 'none'
                    ? 'No cookie detected'
                    : `${configSync.nodeRpc.cookieFileName} · ${configSync.nodeRpc.cookieFingerprint}`}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                <div className="font-semibold text-white">Wallet RPC Cookie &amp; Endpoint</div>
                <div className="mt-1 font-mono text-sky-300">{configSync.walletRpc.url}</div>
                <div className="mt-1 text-[11px] text-slate-400">{configSync.walletRpc.plainEnglishNote}</div>
                <div className="mt-1.5 font-mono text-[10px] text-slate-500">
                  {configSync.walletRpc.authSource === 'none'
                    ? 'No cookie detected'
                    : `${configSync.walletRpc.cookieFileName} · ${configSync.walletRpc.cookieFingerprint}`}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                    <Globe className="h-3.5 w-3.5 text-sky-400" />
                    <span>Release Monitor &amp; 1-Click Core Updater</span>
                  </span>
                  <span className="font-mono text-[11px] text-emerald-300">
                    {configSync.coreUpdater.supportedCoreRangeLabel || 'v1.5.0-v1.5.2'}
                  </span>
                </div>
                <div className="mt-1 font-mono text-slate-200">
                  Core {configSync.coreUpdater.installedVersion} · Latest {configSync.coreUpdater.latestVersion}
                </div>
                <div className="mt-1 font-mono text-[11px] text-slate-400">
                  Release Monitor:{' '}
                  {configSync.coreUpdater.releaseMonitorEnabled ? 'ON (6h GitHub check)' : 'Paused'}
                </div>
                <div className="mt-1 truncate font-mono text-[11px] text-slate-400">
                  Indexer: {configSync.indexer.activeUrl}
                </div>
                <div className="mt-1 text-[11px] text-slate-400">
                  {configSync.coreUpdater.coreCompatibility?.headline}
                </div>
              </div>
            </div>
          </section>

          {/* 4. Hardware Scaling Tier, Low-Disk Brake & Power Guard */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Sliders className="h-4 w-4 text-sky-400" />
                <h2 className="font-display text-base font-semibold text-white">
                  Hardware Scaling Tier &amp; Low-Disk Brake
                </h2>
              </div>
              <span className="font-mono text-xs text-slate-300">
                RAM {rg.metrics.ramUsedGb.toFixed(1)}/{rg.metrics.ramTotalGb.toFixed(1)} GB ({rg.metrics.ramUsedPct}%) · CPU {rg.metrics.cpuLoadPct}% ({rg.metrics.cpuCores}T) · Max Safe Pools: {rg.hardwareLimit.maxSafePools}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {(['conservative', 'balanced', 'high_capacity', 'unrestricted'] as ResourceGuardScalingTier[]).map(
                (tier) => {
                  const active = rg.config.scalingTier === tier;
                  const meta = TIER_META[tier];
                  return (
                    <button
                      key={tier}
                      type="button"
                      onClick={() => void onUpdateResourceGuard({ scalingTier: tier })}
                      className={`rounded-lg border p-3 text-left text-xs transition-colors ${
                        active
                          ? 'border-emerald-500/65 bg-emerald-500/15 text-white'
                          : 'border-slate-800 bg-[#0b1120] text-slate-300 hover:border-slate-600'
                      }`}
                    >
                      <div className="font-semibold">{meta.title}</div>
                      <div className="text-[11px] text-slate-400">{meta.subtitle}</div>
                      <div className="mt-1 font-mono text-[10px] text-slate-400">{meta.detail}</div>
                    </button>
                  );
                }
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-4 text-xs">
              <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2.5">
                <span className="text-slate-200">Low-Disk Brake (&lt;5 GB)</span>
                <input
                  type="checkbox"
                  checked={rg.config.lowDiskBrakeEnabled}
                  disabled={rg.config.scalingTier === 'unrestricted'}
                  onChange={() =>
                    void onUpdateResourceGuard({
                      lowDiskBrakeEnabled: !rg.config.lowDiskBrakeEnabled,
                    })
                  }
                  className="h-4 w-4 rounded border-slate-600 bg-slate-900"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2.5">
                <span className="text-slate-200">Auto-Quiesce &lt;2 GB Disk</span>
                <input
                  type="checkbox"
                  checked={Boolean(rg.config.autoQuiesceOnCriticalDisk)}
                  onChange={() =>
                    void onUpdateResourceGuard({
                      autoQuiesceOnCriticalDisk: !rg.config.autoQuiesceOnCriticalDisk,
                    })
                  }
                  className="h-4 w-4 rounded border-slate-600 bg-slate-900"
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2.5">
                <span className="text-slate-200">BelowNormal Sync Priority</span>
                <input
                  type="checkbox"
                  checked={rg.config.belowNormalDuringSync}
                  onChange={() =>
                    void onUpdateResourceGuard({
                      belowNormalDuringSync: !rg.config.belowNormalDuringSync,
                    })
                  }
                  className="h-4 w-4 rounded border-slate-600 bg-slate-900"
                />
              </label>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
                <span className="text-slate-300">Battery Quiesce %</span>
                <input
                  type="number"
                  min={5}
                  max={50}
                  value={upsThresholdDraft}
                  onFocus={() => setUpsThresholdEditing(true)}
                  onChange={(e) => setUpsThresholdDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      (e.currentTarget as HTMLInputElement).blur();
                    }
                  }}
                  onBlur={() => {
                    setUpsThresholdEditing(false);
                    const parsed = Number(upsThresholdDraft);
                    const clamped = Number.isFinite(parsed)
                      ? Math.min(50, Math.max(5, Math.round(parsed)))
                      : (ups?.criticalPowerThresholdPct ?? 15);
                    setUpsThresholdDraft(String(clamped));
                    if (clamped === (ups?.criticalPowerThresholdPct ?? 15)) return;
                    void runAction('ups_cfg', async () => {
                      const next = await updateUpsPowerConfig({
                        criticalPowerThresholdPct: clamped,
                      });
                      onStateChange(next);
                    });
                  }}
                  className="w-16 rounded border border-slate-700 bg-[#111827] px-2 py-1 text-right font-mono text-xs text-white"
                />
              </div>
            </div>
          </section>

          {/* 5. Manual PoS Diagnostic Checks (Clock Sync, Peer/Firewall Check, Loopback Exposure) */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <h2 className="font-display text-base font-semibold text-white">
              Manual PoS Diagnostics &amp; Loopback Audit
            </h2>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {/* Clock Drift */}
              <div className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">Clock Drift (SNTP / w32tm)</span>
                    <span className={`shrink-0 font-mono font-semibold ${clockToneClass}`}>
                      {clockStatusLabel}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">{cd.plainEnglishSummary}</p>
                  <p className="text-[10px] leading-relaxed text-slate-400">
                    {clockOk
                      ? 'Clock drift is already healthy — Windows Time sync is not needed. Sync Clock (Admin) requires Administrator elevation.'
                      : clockUnknown
                        ? 'Use Check Clock to re-verify drift (no Admin required). Sync Clock (Admin) requires Administrator elevation and is only needed if drift exceeds tolerance.'
                        : clockSyncing
                          ? 'Running Windows Time resync and post-sync clock verification…'
                          : 'Sync Clock (Admin) runs w32tm /resync /force and requires Administrator elevation under a standard Windows account.'}
                  </p>
                  {clockRemediationCmd && (
                    <div className="flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-950/25 px-2 py-1.5 font-mono text-[10px] text-amber-200">
                      <span className="break-all">{clockRemediationCmd}</span>
                      <button
                        type="button"
                        onClick={() => void handleCopy('clock-cmd', clockRemediationCmd)}
                        className="shrink-0 rounded border border-amber-500/40 px-1.5 py-0.5 text-[10px]"
                      >
                        {copiedId === 'clock-cmd' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() =>
                      void runAction('clock_check', async () => {
                        const next = await api.checkClockDriftNow();
                        onStateChange(next);
                        const nextCd = next.safeguards.clockDrift;
                        if (nextCd.status === 'warning_drift_exceeded' || nextCd.alertActive) {
                          setFeedback({ type: 'err', text: nextCd.plainEnglishSummary });
                        } else if (nextCd.status === 'healthy') {
                          setFeedback({ type: 'ok', text: nextCd.plainEnglishSummary });
                        } else {
                          setFeedback({ type: 'warn', text: nextCd.plainEnglishSummary });
                        }
                      })
                    }
                    className={`flex-1 min-w-fit whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs disabled:opacity-45 ${
                      clockNeedsSync
                        ? 'border-slate-700 bg-slate-800 font-medium text-slate-200 hover:bg-slate-700'
                        : 'border-emerald-500/40 bg-emerald-500/15 font-semibold text-emerald-300 hover:bg-emerald-500/25'
                    }`}
                  >
                    {busyKey === 'clock_check' ? 'Checking…' : 'Check Clock'}
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    title={
                      clockOk
                        ? 'Clock drift is already healthy — Windows Time sync is not needed. Sync Clock (Admin) runs w32tm /resync /force and requires Administrator elevation.'
                        : 'Runs w32tm /resync /force (requires Administrator elevation under a standard Windows user session).'
                    }
                    onClick={() =>
                      void runAction('clock_sync', async () => {
                        const res = await api.syncWindowsClockNow();
                        onStateChange(res.state);
                        if (!res.ok || res.requiresElevation) {
                          setClockRemediationCmd(res.remediationCommand || 'w32tm /resync /force');
                          setFeedback({ type: 'warn', text: res.message });
                        } else {
                          setClockRemediationCmd(null);
                          setFeedback({ type: 'ok', text: res.message });
                        }
                      })
                    }
                    className={`flex-1 min-w-fit whitespace-nowrap rounded-lg border px-2.5 py-1.5 text-xs disabled:opacity-45 ${
                      clockNeedsSync
                        ? 'border-amber-500/50 bg-amber-500/15 font-semibold text-amber-200 hover:bg-amber-500/25'
                        : 'border-slate-700 bg-slate-800 font-medium text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {busyKey === 'clock_sync' ? 'Syncing…' : 'Sync Clock (Admin)'}
                  </button>
                </div>
              </div>

              {/* Peers & Firewall */}
              <div className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">Peers &amp; TCP {pf.p2pListenPort}</span>
                    <span className={`font-mono font-semibold ${peersOk ? 'text-emerald-400' : 'text-amber-300'}`}>
                      {pf.activePeerCount} / {pf.minHealthyPeers} min
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Firewall rule: <span className="font-mono text-slate-200">{pf.firewallRuleStatus}</span>
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    void runAction('fw_check', async () => {
                      const next = await api.verifyPeerFirewallNow();
                      onStateChange(next);
                      const nextPf = next.safeguards.peerFirewall;
                      // L10: Surface block rules, 0 peers, and low-peer/unverified firewall results in red/amber, never emerald
                      if (nextPf.firewallRuleStatus === 'block_rule_detected') {
                        setFeedback({
                          type: 'err',
                          text: `Windows Firewall BLOCK rule detected on TCP ${nextPf.p2pListenPort} (${nextPf.activePeerCount} active peers).`,
                        });
                      } else if (nextPf.activePeerCount === 0) {
                        setFeedback({
                          type: 'err',
                          text: `0 active peers connected — verify local node-daemon and Windows Firewall TCP ${nextPf.p2pListenPort}.`,
                        });
                      } else if (
                        nextPf.peerWarningActive ||
                        nextPf.firewallRuleStatus === 'needs_check' ||
                        nextPf.firewallRuleStatus === 'unverified'
                      ) {
                        setFeedback({
                          type: 'warn',
                          text: `Peer check: ${nextPf.activePeerCount} active peers · firewall status: ${nextPf.firewallRuleStatus}.`,
                        });
                      } else {
                        setFeedback({
                          type: 'ok',
                          text: `Peer & firewall check passed: ${nextPf.activePeerCount} active peers · rule verified.`,
                        });
                      }
                    })
                  }
                  className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-45"
                >
                  Check Peers &amp; Firewall
                </button>
              </div>

              {/* Host Loopback Exposure */}
              <div className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-white">Loopback RPC Audit</span>
                    <span
                      className={`font-mono font-semibold ${
                        exposedSockets.length > 0
                          ? 'text-rose-400'
                          : exposure?.probeError
                            ? 'text-amber-300'
                            : loopbackOk
                              ? 'text-emerald-400'
                              : 'text-slate-400'
                      }`}
                    >
                      {exposedSockets.length > 0
                        ? `${exposedSockets.length} Exposed`
                        : exposure?.probeError
                          ? 'Audit Failed'
                          : loopbackOk
                            ? 'Clean'
                            : 'Not Audited'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Profile: <span className="font-mono text-slate-200">{exposure?.activeNetworkProfile || 'Unknown'}</span>
                    {exposure?.probeError ? (
                      <span className="block mt-1 text-amber-300">{exposure.probeError}</span>
                    ) : null}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    void runAction('exposure_audit', async () => {
                      const res = await api.runHostExposureAudit();
                      onStateChange(res.state);
                      // H20: Fail closed when res.ok is false or audit.probeError is set
                      if (!res.ok || res.audit?.probeError) {
                        setFeedback({
                          type: 'err',
                          text: `Loopback RPC exposure audit failed (${res.audit?.probeError || 'probe error'}) — listener binding remains unverified.`,
                        });
                      } else if (res.audit.exposedRpcSockets.length > 0) {
                        setFeedback({
                          type: 'err',
                          text: `Detected ${res.audit.exposedRpcSockets.length} non-loopback RPC sockets.`,
                        });
                      } else {
                        setFeedback({
                          type: 'ok',
                          text: 'Verified: all Mintlayer RPC listeners are bound strictly to 127.0.0.1.',
                        });
                      }
                    })
                  }
                  className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-45"
                >
                  Run Exposure Audit
                </button>
              </div>
            </div>
          </section>

          {/* 6. Windows Watchdog Helper Scripts (ps-watchdog & task-xml ONLY) */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-sky-400" />
                <div>
                  <h2 className="font-display text-base font-semibold text-white">
                    Windows Watchdog Helper Scripts
                  </h2>
                  <p className="text-xs text-slate-400">
                    Optional PowerShell &amp; Task Scheduler templates to supervise local <span className="font-mono">node-daemon</span> and <span className="font-mono">wallet-rpc-daemon</span> startup order.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={artifactsLoading}
                onClick={() => void loadArtifacts()}
                className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                {artifactsLoading ? 'Generating…' : 'Refresh Scripts'}
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {artifacts.map((art) => (
                <div
                  key={art.id}
                  className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-white">{art.title}</span>
                      <span className="font-mono text-[11px] text-sky-300">{art.filename}</span>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-400">{art.description}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => downloadTextFile(art.filename, art.content)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Download {art.filename}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopy(`art-${art.id}`, art.content)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
                    >
                      {copiedId === `art-${art.id}` ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      {/* Confirm Disable Protection on Mainnet */}
      {confirmDisableToggle && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  {confirmDisableToggle.title}
                </h3>
                <p className="leading-relaxed">{confirmDisableToggle.description}</p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmDisableToggle(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Keep Protection ON
              </button>
              <button
                type="button"
                onClick={() => {
                  const key = confirmDisableToggle.key;
                  setConfirmDisableToggle(null);
                  void runAction(`wd_${key}`, async () => {
                    await onUpdateWatchdog({ [key]: false });
                  });
                }}
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500"
              >
                Confirm Disable
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Update Mintlayer Core While Staking */}
      {confirmUpdateCoreOpen && dm?.availableVersion && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Update Mintlayer Core to {dm.availableVersion}?
                </h3>
                <p className="leading-relaxed">
                  Your pools are actively signing blocks. ML-PoolOps will download and SHA-256 verify{' '}
                  <span className="font-mono text-sky-200">{dm.availableVersion}</span> first, then cleanly pause staking, close the wallet, promote the new binaries, and restart both daemons. You will need to unlock your hot wallet after the restart to resume staking.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmUpdateCoreOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmUpdateCoreOpen(false);
                  void runAction('dm_update_run_confirmed', () => onInstallCore(true));
                }}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
              >
                Confirm Update to {dm.availableVersion}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Stop Active Staking Node */}
      {confirmStopNodeOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Stop Mintlayer Node &amp; Wallet?
                </h3>
                <p className="leading-relaxed">
                  Your pools are actively signing blocks. Stopping the node cleanly pauses staking first, closes the wallet, and flushes blockchain data safely (up to 3 minutes if syncing).
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmStopNodeOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmStopNodeOpen(false);
                  void runAction('dm_stop_confirmed', () => onStopCore());
                }}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
              >
                Confirm Stop Node
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Stop Staking & Daemons + Quit */}
      {confirmStopDaemonsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-rose-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Stop Staking &amp; Daemons + Quit?
                </h3>
                <p className="leading-relaxed">
                  This gracefully stops <span className="font-mono">wallet-rpc-daemon</span> and{' '}
                  <span className="font-mono">node-daemon</span> before closing ML-PoolOps. During Initial Block Download, flushing chainstate safely can take up to 3 minutes—if it is still flushing, ML-PoolOps will stay open to protect your database.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => setConfirmStopDaemonsOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={quittingMode !== null}
                onClick={() => void handleSafeQuit('stop_staking_and_daemons')}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-45"
              >
                {quittingMode === 'stop_staking_and_daemons' ? 'Stopping Safely…' : 'Confirm Stop & Quit'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
