import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Layers,
  ShieldAlert,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { formatMl, formatUsd } from '../lib/api';
import { formatSaturationPct } from '../shared/collapsibleSections';
import type { HudTabId, OrchestratorState } from '../shared/types';

interface TopSummaryRibbonProps {
  state: OrchestratorState;
  onNavigateTab: (tab: HudTabId) => void;
}

export function TopSummaryRibbon({ state, onNavigateTab }: TopSummaryRibbonProps) {
  const rs = state.rewardStrategy;
  const price = state.globalConfig.referenceMlUsdPrice;
  const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');

  // 1. Total Staked
  const totalStakedMl = activePools.reduce((sum, p) => sum + p.totalStakeMl, 0);
  const operatorOwnStakeMl = activePools.reduce(
    (sum, p) =>
      sum +
      p.pledgeMl +
      (p.compoundedPledgeRewardsMl || 0) +
      p.selfDelegation.stakedMl +
      Math.max(0, p.secondarySelfDelegationMl || 0),
    0
  );

  // 2. Total Earned (Lifetime)
  const totalEarnedMl = state.pools.reduce(
    (sum, p) =>
      sum +
      p.compoundedPledgeRewardsMl +
      p.selfDelegation.totalHarvestedMl +
      p.selfDelegation.pendingRewardsMl,
    0
  );

  // 3 & 4. Node & PoS Health (Strict 127.0.0.1 Daemon & Wallet checks + Peers, Clock, Disk, Exposure)
  const dm = state.daemonManager;
  const dmStatus = dm?.status;
  const dmSetupPending = dmStatus === 'not_installed' || dmStatus === 'installed_stopped';
  const dmTransitional =
    dmStatus === 'downloading' ||
    dmStatus === 'verifying' ||
    dmStatus === 'extracting' ||
    dmStatus === 'starting_node' ||
    dmStatus === 'syncing_node' ||
    dmStatus === 'starting_wallet' ||
    dmStatus === 'stopping';
  const nodeHealth = state.dashboardTelemetry?.nodeHealth;
  const liveNodeReachable = Boolean(nodeHealth?.nodeDaemonReachable);
  const liveWalletReachable = Boolean(
    nodeHealth?.walletDaemonReachable || state.liveDaemonWallet.daemonReachable
  );
  const liveWalletOpen = state.liveDaemonWallet.walletOpen;
  const liveWalletLocked = state.liveDaemonWallet.walletLocked;
  // M3: Fail closed when isInitialBlockDownload is null (unknown) — agree across all HUD views
  const liveIbdActive = nodeHealth?.isInitialBlockDownload !== false;
  const effectiveSyncPct =
    dmStatus === 'syncing_node' &&
    typeof dm?.syncProgressPct === 'number' &&
    dm.syncProgressPct > 0
      ? dm.syncProgressPct
      : state.sharedNodeDaemon.syncProgressPct || 0;
  const nodeSynced =
    liveNodeReachable &&
    nodeHealth?.isInitialBlockDownload === false &&
    effectiveSyncPct >= 100;

  const activePeers = state.safeguards.peerFirewall.activePeerCount;
  const lowPeers = state.safeguards.peerFirewall.peerWarningActive;
  const firewallBlockRule =
    state.safeguards.peerFirewall.firewallRuleStatus === 'block_rule_detected';

  const clockDrift = state.safeguards.clockDrift;
  const clockDriftAlert = clockDrift.alertActive || clockDrift.status === 'warning_drift_exceeded';
  const clockDriftAmber = clockDrift.status === 'amber_drift_warning';
  const clockDriftUnknown = clockDrift.status === 'unknown';
  const clockDriftSyncing = clockDrift.status === 'syncing';

  const cpuCritical = state.resourceGuard.metrics.cpuStatus === 'red';
  const meetsMinimumRam = state.resourceGuard.hardwareLimit.meetsMinimumRam;
  const pcGuardHealthy =
    !state.resourceGuard.lowDiskBrake.emergencyBrakeActive &&
    state.resourceGuard.metrics.ramUsedPct < 85 &&
    !state.resourceGuard.lowDiskBrake.warningActive &&
    !cpuCritical &&
    meetsMinimumRam;

  const exposureAudit = state.hostExposureAudit ?? state.safeguards.hostExposure;
  const exposedRpcCount = exposureAudit?.exposedRpcSockets?.length ?? 0;
  const exposedRpcCritical = exposedRpcCount > 0;
  const upsPowerSource = state.upsPower?.powerSource;
  const onBatteryPower = upsPowerSource === 'battery' || upsPowerSource === 'ups';
  const upsQuiesceTriggered = Boolean(state.upsPower?.quiesceTriggered);

  const coreUpdater = state.configSync.coreUpdater;
  const hardForkBlocked = coreUpdater.status === 'mandatory_hard_fork';
  const unsupportedCore =
    coreUpdater.status === 'unsupported_newer_core' ||
    Boolean(coreUpdater.coreCompatibility?.requiresPoolOpsUpdate);
  const daemonSkewCritical = Boolean(coreUpdater.daemonVersionSkewCritical);

  const mainnetDaemonDown = !dmSetupPending && !dmTransitional && (!liveNodeReachable || !liveWalletReachable);
  const mainnetWalletBlocked = liveWalletReachable && (!liveWalletOpen || liveWalletLocked);

  const healthSeverity: 'green' | 'amber' | 'red' =
    exposedRpcCritical ||
    firewallBlockRule ||
    state.resourceGuard.lowDiskBrake.emergencyBrakeActive ||
    upsQuiesceTriggered ||
    cpuCritical ||
    !meetsMinimumRam ||
    daemonSkewCritical ||
    unsupportedCore ||
    hardForkBlocked ||
    clockDriftAlert ||
    dmStatus === 'error' ||
    mainnetDaemonDown ||
    (liveWalletOpen && liveWalletLocked) ||
    (!dmSetupPending && !dmTransitional && activePeers === 0)
      ? 'red'
      : dmSetupPending ||
          dmTransitional ||
          !nodeSynced ||
          mainnetWalletBlocked ||
          !pcGuardHealthy ||
          onBatteryPower ||
          clockDriftAmber ||
          clockDriftUnknown ||
          clockDriftSyncing ||
          lowPeers
        ? 'amber'
        : 'green';

  const clockLimitLabel = ((clockDrift.maxAllowedDriftMs || 1500) / 1000).toFixed(1);

  const healthHeadline =
    healthSeverity === 'red'
      ? exposedRpcCritical
        ? `CRITICAL: ${exposedRpcCount} Exposed RPC Socket${exposedRpcCount === 1 ? '' : 's'} · Bind to 127.0.0.1`
        : state.resourceGuard.lowDiskBrake.emergencyBrakeActive
          ? `Action Needed: Low-Disk Brake (<5 GB) · ${activePeers} Peers`
          : upsQuiesceTriggered
            ? `Critical Battery/UPS Quiesce Triggered · ${activePeers} Peers`
            : firewallBlockRule
              ? `Action Needed: Windows Firewall Blocking P2P · ${activePeers} Peers`
              : dmStatus === 'error'
                ? `Core Error — ${dm?.lastError || 'Check System & Settings'}`
                : !liveNodeReachable
                  ? 'Node Offline — Start Mintlayer Node in System'
                  : !liveWalletReachable
                    ? 'Wallet Offline — Start Local wallet-rpc-daemon'
                    : liveWalletOpen && liveWalletLocked
                      ? `Wallet Locked — Unlock Hot Wallet · ${activePeers} Peers`
                      : daemonSkewCritical || unsupportedCore || hardForkBlocked
                        ? `Core Compatibility Attention · ${activePeers} Peers`
                        : clockDriftAlert
                          ? `Clock Drift Alert (${clockDrift.driftMs >= 0 ? '+' : ''}${(clockDrift.driftMs / 1000).toFixed(2)}s > ${clockLimitLabel}s)`
                          : !meetsMinimumRam
                            ? `Below Min RAM (${state.resourceGuard.metrics.ramTotalGb.toFixed(1)} GB)`
                            : cpuCritical
                              ? `Critical CPU Load (${state.resourceGuard.metrics.cpuLoadPct}%)`
                              : 'Disconnected: 0 Peers'
      : healthSeverity === 'amber'
        ? dmStatus === 'not_installed'
          ? 'Mintlayer Core Not Installed — Click Install & Start'
          : dmStatus === 'installed_stopped'
            ? 'Mintlayer Node Stopped — Click Start Node'
            : dmTransitional
              ? dm?.headline || 'Starting Local Mintlayer Core…'
              : !liveWalletOpen
                ? 'No Hot Wallet Loaded — Open or Create in Wallets'
                : onBatteryPower
                  ? `Running on Battery/UPS · ${activePeers} Peers`
                  : lowPeers
                    ? `Low Peers (${activePeers}/4 min)`
                    : clockDriftAmber
                      ? `Clock Drift Warning (${clockDrift.driftMs >= 0 ? '+' : ''}${Math.round(clockDrift.driftMs)} ms)`
                      : !nodeSynced
                        ? `Syncing Node (${effectiveSyncPct.toFixed(0)}%) · ${activePeers} Peers`
                        : !pcGuardHealthy
                          ? `Attention: High RAM or Low SSD · ${activePeers} Peers`
                          : clockDriftSyncing
                            ? `Syncing Clock · ${activePeers} Peers`
                            : `Clock Unchecked · ${activePeers} Peers`
        : `Healthy: Node Synced · ${activePeers} Peers · 127.0.0.1`;

  const healthTargetTab: HudTabId =
    healthSeverity === 'red' &&
    !exposedRpcCritical &&
    !state.resourceGuard.lowDiskBrake.emergencyBrakeActive &&
    !upsQuiesceTriggered &&
    !firewallBlockRule &&
    liveNodeReachable &&
    (!liveWalletReachable || !liveWalletOpen || liveWalletLocked)
      ? 'wallets'
      : healthSeverity === 'amber' && !dmSetupPending && !dmTransitional && !liveWalletOpen
        ? 'wallets'
        : 'system';

  return (
    <section
      aria-label="At-a-Glance Fleet Summary"
      className="border-b border-slate-800/90 bg-[#0c1220] px-5 py-3 lg:px-6"
    >
      {/* Top Status Line */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-2.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="font-mono font-semibold tracking-wide text-emerald-400">
            LIVE MAINNET
          </span>
          <span className="text-slate-700" aria-hidden="true">
            /
          </span>
          <button
            type="button"
            onClick={() => onNavigateTab('overview')}
            className="inline-flex items-center gap-1.5 font-mono font-semibold text-white transition-colors hover:text-emerald-300"
          >
            {rs.mode === 'sweep_to_wallet' ? (
              <>
                <Wallet className="h-3.5 w-3.5 text-sky-400" />
                <span>SWEEP TO WALLET</span>
              </>
            ) : rs.mode === 'auto_fill_pools' ? (
              <>
                <Layers className="h-3.5 w-3.5 text-violet-400" />
                <span>
                  AUTO-FILL POOLS ({rs.autoFillTargetSaturationPct}% Cap)
                </span>
              </>
            ) : (
              <>
                <TrendingUp className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  COMPOUND &amp; GROW ({activePools.length} / {rs.maxPoolCap} Pools)
                </span>
              </>
            )}
          </button>
          <span className="hidden text-slate-700 sm:inline" aria-hidden="true">
            ·
          </span>
          <span className="hidden font-mono text-[11px] text-slate-400 sm:inline tabular-nums">
            Block #
            {(
              state.benchmark.liveChainHeight ??
              state.configSync.indexer.liveChainHeight ??
              state.sharedNodeDaemon.chainHeight
            ).toLocaleString()}
          </span>
        </div>

        <button
          type="button"
          onClick={() => onNavigateTab(healthTargetTab)}
          className={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
            healthSeverity === 'green'
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
              : healthSeverity === 'amber'
                ? 'border-amber-500/45 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                : 'border-rose-500/50 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
          }`}
        >
          {healthSeverity === 'green' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : healthSeverity === 'amber' ? (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          ) : (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          )}
          <span className="truncate">{healthHeadline}</span>
          <ArrowUpRight className="h-3 w-3 shrink-0 opacity-70" />
        </button>
      </div>

      {/* 4 Key Metrics */}
      <div className="grid grid-cols-2 gap-3 border-t border-slate-800/80 pt-2.5 xl:grid-cols-4">
        {/* Metric 1: Total Staked */}
        <div className="min-w-0">
          <div className="text-[11px] text-slate-400">Total Staked</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 font-mono tabular-nums">
            <span className="text-base font-bold text-white">
              {formatMl(Math.round(totalStakedMl), state.mode)}
            </span>
            <span className="text-xs text-slate-400">{formatUsd(totalStakedMl * price)}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            Your capital: {formatMl(Math.round(operatorOwnStakeMl), state.mode)}
          </div>
        </div>

        {/* Metric 2: Rewards Earned */}
        <div className="min-w-0 xl:border-l xl:border-slate-800/80 xl:pl-4">
          <div className="text-[11px] text-slate-400">Rewards Earned</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 font-mono tabular-nums">
            <span className="text-base font-bold text-emerald-400">
              {formatMl(Number(totalEarnedMl.toFixed(1)), state.mode, 1)}
            </span>
            <span className="text-xs text-slate-400">{formatUsd(totalEarnedMl * price)}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            Swept to Main: {formatMl(Number(rs.totalSweptToMainWalletMl.toFixed(1)), state.mode, 1)}
          </div>
        </div>

        {/* Metric 3: Active Pools */}
        <div className="min-w-0 xl:border-l xl:border-slate-800/80 xl:pl-4">
          <div className="text-[11px] text-slate-400">Active Pools</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 font-mono tabular-nums">
            <span className="text-base font-bold text-white">
              {activePools.length}{' '}
              <span className="text-xs font-normal text-slate-400">
                / {rs.maxPoolCap} cap
              </span>
            </span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            {rs.mode === 'hold_and_accumulate'
              ? `Next pool: ${rs.nextPoolProgressPct.toFixed(0)}% (${Math.round(rs.nextPoolReserveMl).toLocaleString()} ML)`
              : rs.mode === 'auto_fill_pools'
                ? rs.autoFillPhase === 'filling_pool' && rs.autoFillActivePoolLabel
                  ? `Filling ${rs.autoFillActivePoolLabel} (${formatSaturationPct(rs.autoFillActivePoolSaturationPct ?? 0)} -> ${rs.autoFillTargetSaturationPct}%)`
                  : rs.autoFillPhase === 'accumulating_next_pool'
                    ? `Filled · Next pool: ${rs.nextPoolProgressPct.toFixed(0)}% (${Math.round(rs.nextPoolReserveMl).toLocaleString()} ML)`
                    : `Auto-fill target: ${rs.autoFillTargetSaturationPct}% (~${rs.autoFillTargetCapMl.toLocaleString()} ML)`
                : `Auto-sweep >= ${rs.sweepThresholdMl} ML`}
          </div>
        </div>

        {/* Metric 4: Node & PoS Health */}
        <div className="min-w-0 xl:border-l xl:border-slate-800/80 xl:pl-4">
          <div className="text-[11px] text-slate-400">Node &amp; PoS Health</div>
          <div className="mt-0.5 font-mono tabular-nums">
            <span
              className={`text-sm font-bold ${
                healthSeverity === 'green'
                  ? 'text-emerald-400'
                  : healthSeverity === 'amber'
                    ? 'text-amber-300'
                    : 'text-rose-400'
              }`}
            >
              {healthSeverity === 'green'
                ? 'Healthy & Ready'
                : healthSeverity === 'amber'
                  ? 'Attention Needed'
                  : 'Action Required'}
            </span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            CPU {state.resourceGuard.metrics.cpuLoadPct}% · RAM {state.resourceGuard.metrics.ramUsedPct}% · SSD{' '}
            {state.resourceGuard.metrics.ssdFreeGb.toFixed(0)} GB · {activePeers} peers
          </div>
        </div>
      </div>
    </section>
  );
}
