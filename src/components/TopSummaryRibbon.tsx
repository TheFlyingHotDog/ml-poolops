import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ShieldAlert,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { formatMl, formatUsd } from '../lib/api';
import type { OrchestratorState } from '../shared/types';
import type { HudTabId } from './OnboardingModal';

interface TopSummaryRibbonProps {
  state: OrchestratorState;
  onNavigateTab: (tab: HudTabId) => void;
}

export function TopSummaryRibbon({ state, onNavigateTab }: TopSummaryRibbonProps) {
  const rs = state.rewardStrategy;
  const price = state.globalConfig.referenceMlUsdPrice;
  const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');

  // 1. Total Staked (Total Pledge + Self-Delegation + External Delegations across active pools)
  const totalStakedMl = activePools.reduce((sum, p) => sum + p.totalStakeMl, 0);
  const operatorOwnStakeMl = activePools.reduce(
    (sum, p) => sum + p.pledgeMl + p.selfDelegation.stakedMl,
    0
  );

  // 2. Total Earned (Lifetime compounded pledge rewards + harvested & pending self-delegation rewards)
  const totalEarnedMl = state.pools.reduce(
    (sum, p) =>
      sum +
      p.compoundedPledgeRewardsMl +
      p.selfDelegation.totalHarvestedMl +
      p.selfDelegation.pendingRewardsMl,
    0
  );

  // 4. Unified System Health evaluation (Strict Live Daemon & Wallet checks on Mainnet + Peers · Clock · VPN · PC Guard)
  const isMainnet = state.mode === 'mainnet';
  const nodeHealth = state.dashboardTelemetry?.nodeHealth;
  const liveNodeReachable = isMainnet
    ? Boolean(nodeHealth?.nodeDaemonReachable)
    : true;
  const liveWalletReachable = isMainnet
    ? Boolean(nodeHealth?.walletDaemonReachable || state.liveDaemonWallet.daemonReachable)
    : true;
  const liveWalletOpen = isMainnet ? state.liveDaemonWallet.walletOpen : true;
  const liveWalletLocked = isMainnet ? state.liveDaemonWallet.walletLocked : false;
  const liveIbdActive = isMainnet ? nodeHealth?.isInitialBlockDownload === true : false;
  const nodeSynced = isMainnet
    ? liveNodeReachable && !liveIbdActive && state.sharedNodeDaemon.syncProgressPct >= 100
    : state.sharedNodeDaemon.syncProgressPct >= 100 && state.startupController.phase === 'staking_active';
  const vpnStable = state.watchdogStatus.vpnLinkState === 'stable';
  const activePeers = state.safeguards.peerFirewall.activePeerCount;
  const lowPeers = state.safeguards.peerFirewall.peerWarningActive;
  const clockDriftAlert = state.safeguards.clockDrift.alertActive;
  const pcGuardHealthy =
    !state.resourceGuard.lowDiskBrake.emergencyBrakeActive &&
    state.resourceGuard.metrics.ramUsedPct < 85 &&
    !state.resourceGuard.lowDiskBrake.warningActive;
  const coreUpdater = state.configSync.coreUpdater;
  const fullUpdater = state.fullStackUpdater;
  const hardForkBlocked =
    coreUpdater.status === 'mandatory_hard_fork' ||
    fullUpdater.coreBinaryUpdate.hardForkPausedAutoSwap;
  const unsupportedCore =
    coreUpdater.status === 'unsupported_newer_core' ||
    fullUpdater.coreBinaryUpdate.phase === 'unsupported_newer_core' ||
    Boolean(coreUpdater.coreCompatibility?.requiresPoolOpsUpdate);
  const daemonSkewCritical = Boolean(coreUpdater.daemonVersionSkewCritical);
  const v150Critical =
    isMainnet &&
    Boolean(coreUpdater.v150UpgradeReadiness?.upgradeRequired) &&
    coreUpdater.v150UpgradeReadiness?.severity === 'critical';
  const v150Warning =
    isMainnet &&
    Boolean(coreUpdater.v150UpgradeReadiness?.upgradeRequired) &&
    !v150Critical;
  const appUpdateAvailable = Boolean(fullUpdater.appSelfUpdate?.updateAvailable);

  const mainnetDaemonDown = isMainnet && (!liveNodeReachable || !liveWalletReachable);
  const mainnetWalletBlocked = isMainnet && liveWalletReachable && (!liveWalletOpen || liveWalletLocked);

  const healthSeverity: 'green' | 'amber' | 'red' =
    state.resourceGuard.lowDiskBrake.emergencyBrakeActive ||
    state.startupController.phase === 'error_hash_mismatch' ||
    daemonSkewCritical ||
    unsupportedCore ||
    hardForkBlocked ||
    v150Critical ||
    clockDriftAlert ||
    mainnetDaemonDown ||
    (isMainnet && liveWalletOpen && liveWalletLocked) ||
    activePeers === 0
      ? 'red'
      : !nodeSynced ||
          mainnetWalletBlocked ||
          !vpnStable ||
          !pcGuardHealthy ||
          lowPeers ||
          v150Warning ||
          appUpdateAvailable
        ? 'amber'
        : 'green';

  const healthHeadline =
    healthSeverity === 'red'
      ? state.resourceGuard.lowDiskBrake.emergencyBrakeActive
        ? `Action Needed: Low-Disk Brake (<5 GB) · ${activePeers} Peers`
        : isMainnet && !liveNodeReachable
          ? 'Mainnet Node Offline — Start Local node-daemon (127.0.0.1)'
          : isMainnet && !liveWalletReachable
            ? 'Wallet Daemon Offline — Start Local wallet-rpc-daemon'
            : isMainnet && liveWalletOpen && liveWalletLocked
              ? `Wallet Locked — Unlock Hot Wallet to Sign Blocks · ${activePeers} Peers`
              : daemonSkewCritical
                ? `Daemon Version Mismatch (<1.5.0 / >=1.5.0) · ${activePeers} Peers`
                : unsupportedCore
                  ? `Core ${coreUpdater.latestVersion} Unsupported — Check ML-PoolOps Releases`
                  : clockDriftAlert
                    ? `Clock Drift Alert (${state.safeguards.clockDrift.driftMs >= 0 ? '+' : ''}${(state.safeguards.clockDrift.driftMs / 1000).toFixed(2)}s > 2s) · ${activePeers} Peers`
                    : hardForkBlocked
                      ? `Hard-Fork Notice — Check ML-PoolOps Releases · ${activePeers} Peers`
                      : v150Critical
                        ? `Core v1.5.0 Upgrade Needed (Block #806,500) · ${activePeers} Peers`
                        : activePeers === 0
                          ? 'Disconnected: 0 Peers — Check Firewall / VPN'
                          : `Action Needed: Binary Check Failed · ${activePeers} Peers`
      : healthSeverity === 'amber'
        ? isMainnet && !liveWalletOpen
          ? `No Mainnet Hot Wallet Loaded — Open or Create in Vault · ${activePeers} Peers`
          : v150Warning
            ? `Attention: Core v1.5.0 Upgrade Upcoming · ${activePeers} Peers`
            : lowPeers
              ? `Low Peers (${activePeers}/4 min) — Check Firewall / VPN`
              : !vpnStable
                ? `Attention: VPN Reconnecting · ${activePeers} Peers`
                : !nodeSynced
                  ? `Syncing Node (${state.sharedNodeDaemon.syncProgressPct.toFixed(0)}%) · ${activePeers} Peers`
                  : !pcGuardHealthy
                    ? `Attention: High RAM or Low SSD · ${activePeers} Peers`
                    : `ML-PoolOps ${fullUpdater.appSelfUpdate.latestAppVersion} Available on GitHub · ${activePeers} Peers`
        : `All Green: Node Synced · ${activePeers} Peers · VPN Stable · PC Guard ON`;

  const healthTargetTab: HudTabId =
    isMainnet && (!liveWalletReachable || !liveWalletOpen || liveWalletLocked)
      ? 'vault'
      : 'protection';

  return (
    <section
      aria-label="At-a-Glance Fleet Summary"
      className="border-b border-slate-800/90 bg-[#0c1220] px-5 py-3 lg:px-6"
    >
      {/* Top Status Line: Mode Badge, Active Strategy & System Health */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-2.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span
            data-help={state.mode === 'mainnet' ? 'mode_mainnet' : 'mode_simulation'}
            className={`font-mono font-semibold tracking-wide ${
              state.mode === 'mainnet' ? 'text-emerald-400' : 'text-sky-400'
            }`}
          >
            {state.mode === 'mainnet' ? 'LIVE MAINNET' : 'SIMULATION SANDBOX'}
          </span>
          <span className="text-slate-700" aria-hidden="true">
            /
          </span>
          <button
            type="button"
            onClick={() => onNavigateTab('command')}
            data-help="ribbon_active_strategy"
            className="inline-flex items-center gap-1.5 font-mono font-semibold text-white transition-colors hover:text-emerald-300"
          >
            {rs.mode === 'sweep_to_wallet' ? (
              <>
                <Wallet className="h-3.5 w-3.5 text-sky-400" />
                <span>SWEEP TO WALLET</span>
              </>
            ) : (
              <>
                <TrendingUp className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  HOLD &amp; GROW ({activePools.length} / {rs.maxPoolCap} Pools)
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
              state.mode === 'mainnet'
                ? state.benchmark.liveChainHeight ??
                  state.configSync.indexer.liveChainHeight ??
                  state.sharedNodeDaemon.chainHeight
                : state.simBlockHeight
            ).toLocaleString()}
          </span>
        </div>

        {/* Unified System Health Interactive Readout */}
        <button
          type="button"
          onClick={() => onNavigateTab(healthTargetTab)}
          data-help="ribbon_system_health"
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

      {/* 4 Key At-a-Glance Numbers */}
      <div className="grid grid-cols-2 gap-3 border-t border-slate-800/80 pt-2.5 xl:grid-cols-4">
        {/* KPI 1: Total Staked */}
        <div className="min-w-0" data-help="ribbon_total_staked">
          <div className="text-[11px] text-slate-400">Total Staked (Pledge + Delegations)</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 font-mono tabular-nums">
            <span className="text-base font-bold text-white">
              {formatMl(Math.round(totalStakedMl), state.mode)}
            </span>
            <span className="text-xs text-slate-400">{formatUsd(totalStakedMl * price)}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            Your capital: {formatMl(Math.round(operatorOwnStakeMl), state.mode)} across{' '}
            {activePools.length} {activePools.length === 1 ? 'pool' : 'pools'}
          </div>
        </div>

        {/* KPI 2: Total Earned */}
        <div className="min-w-0 xl:border-l xl:border-slate-800/80 xl:pl-4" data-help="ribbon_total_earned">
          <div className="text-[11px] text-slate-400">Total Earned (Lifetime)</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 font-mono tabular-nums">
            <span className="text-base font-bold text-emerald-400">
              {formatMl(Number(totalEarnedMl.toFixed(1)), state.mode, 1)}
            </span>
            <span className="text-xs text-slate-400">{formatUsd(totalEarnedMl * price)}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            Swept to Main Wallet: {formatMl(Number(rs.totalSweptToMainWalletMl.toFixed(1)), state.mode, 1)}
          </div>
        </div>

        {/* KPI 3: Next-Pool Progress or Sweeping Status */}
        <div
          className="min-w-0 xl:border-l xl:border-slate-800/80 xl:pl-4"
          data-help={rs.mode === 'hold_and_accumulate' ? 'ribbon_next_pool_progress' : 'strategy_sweep'}
        >
          <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <span className="truncate">
              {rs.mode === 'hold_and_accumulate'
                ? rs.readyToLaunchPool && rs.launchBehavior === 'manual_hold'
                  ? `Pool #${rs.nextPoolNumber} Ready to Launch`
                  : `Next-Pool Progress (Pool #${rs.nextPoolNumber})`
                : 'Reward Routing Status'}
            </span>
            {rs.mode === 'hold_and_accumulate' && (
              <span className="shrink-0 font-mono font-semibold text-emerald-400 tabular-nums">
                {rs.nextPoolProgressPct.toFixed(0)}%
              </span>
            )}
          </div>
          {rs.mode === 'hold_and_accumulate' ? (
            <>
              <div className="mt-0.5 flex flex-wrap items-baseline gap-x-1.5 font-mono text-sm font-bold text-white tabular-nums">
                <span>
                  {Math.round(rs.nextPoolReserveMl).toLocaleString()} /{' '}
                  {rs.customLaunchThresholdMl.toLocaleString()}{' '}
                  <span className="text-xs font-normal text-slate-400">
                    {state.mode === 'simulation' ? 'simML' : 'ML'}
                  </span>
                </span>
                <span className="text-[11px] font-normal text-slate-500">
                  ({formatUsd(rs.customLaunchThresholdMl * price)})
                </span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    rs.readyToLaunchPool ? 'bg-emerald-400' : 'bg-emerald-500'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(2, rs.nextPoolProgressPct))}%` }}
                />
              </div>
              {rs.readyToLaunchPool && rs.launchBehavior === 'manual_hold' && (
                <button
                  type="button"
                  onClick={() => onNavigateTab('command')}
                  data-help="launch_ready_pool_btn"
                  className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-emerald-300 hover:text-emerald-200"
                >
                  <span>
                    Threshold hit — Launch {rs.readyPoolsCount > 1 ? `${rs.readyPoolsCount} Ready Pools` : 'Ready Pool'}
                  </span>
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              )}
            </>
          ) : (
            <>
              <div className="mt-0.5 font-mono text-sm font-bold text-sky-400">
                Sweeping to Main Wallet
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
                {rs.pendingUnlockedSweepMl > 0
                  ? `Routing ${Math.round(rs.pendingUnlockedSweepMl).toLocaleString()} ${state.mode === 'simulation' ? 'simML' : 'ML'} reserve on next cycle…`
                  : `Auto-payout >= ${rs.sweepThresholdMl} ${state.mode === 'simulation' ? 'simML' : 'ML'} · Zero restart`}
              </div>
            </>
          )}
        </div>

        {/* KPI 4: System Health & PC Capacity */}
        <div className="min-w-0 xl:border-l xl:border-slate-800/80 xl:pl-4" data-help="ribbon_system_health">
          <div className="text-[11px] text-slate-400">PC &amp; Network Health</div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 font-mono tabular-nums">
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
                ? 'Healthy & Protected'
                : healthSeverity === 'amber'
                  ? appUpdateAvailable &&
                    nodeSynced &&
                    !mainnetWalletBlocked &&
                    vpnStable &&
                    pcGuardHealthy &&
                    !lowPeers &&
                    !v150Warning
                    ? 'App Update on GitHub'
                    : 'Attention Needed'
                  : mainnetDaemonDown
                    ? 'Daemon Offline'
                    : isMainnet && liveWalletOpen && liveWalletLocked
                      ? 'Wallet Locked'
                      : daemonSkewCritical || unsupportedCore || hardForkBlocked || v150Critical
                        ? 'Update Required'
                        : 'Emergency Guard'}
            </span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500 tabular-nums">
            RAM {state.resourceGuard.metrics.ramUsedPct}% · SSD{' '}
            {state.resourceGuard.metrics.ssdFreeGb.toFixed(0)} GB free ·{' '}
            <span className={lowPeers ? 'font-semibold text-amber-300' : ''}>
              {activePeers} peers
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
