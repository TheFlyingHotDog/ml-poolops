import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Box,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  KeyRound,
  Leaf,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  formatBlocksToEta,
  formatCountdownSeconds,
  formatMl,
  formatUsd,
} from '../lib/api';
import { writeClipboardTextSafe } from '../lib/clipboard';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type LaunchThresholdPreset,
  type OrchestratorState,
  type PcWatchdogState,
  type PoolLaunchBehavior,
  type RewardStrategyMode,
  type SimSpeed,
  type StakingPool,
  type VpnLinkState,
} from '../shared/types';
import { NoviceTerm } from './NoviceTerm';
import type { HudTabId } from './OnboardingModal';

interface CommandCenterProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onUpdateRewardStrategy: (partial: {
    mode?: RewardStrategyMode;
    maxPoolCap?: number;
    sweepThresholdMl?: number;
    harvestThresholdMl?: number;
    harvestThresholdUsd?: number;
    harvestPreset?: HarvestThresholdPreset;
    customLaunchThresholdMl?: number;
    customLaunchThresholdUsd?: number;
    launchSelfDelegationMl?: number;
    launchPreset?: LaunchThresholdPreset;
    launchBehavior?: PoolLaunchBehavior;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    simPriceMultiplier?: number;
  }) => Promise<boolean | void>;
  onLaunchReadyPool: () => Promise<boolean | void>;
  onCreateMainnetPoolConfirmed: (opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
    coldDecommissionAddress?: string;
    label?: string;
  }) => Promise<boolean | void>;
  onRefreshLiveMlPrice: () => Promise<void>;
  onUpdateGlobalConfig: (partial: Partial<OrchestratorState['globalConfig']>) => Promise<boolean | void>;
  onApplyOptimalPreset: () => Promise<boolean | void>;
  onApplyFairMarketPreset: () => Promise<boolean | void>;
  onPoolAction: (
    poolId: string,
    action:
      | 'pause_maintenance'
      | 'resume_staking'
      | 'decommission_permanent'
      | 'harvest_now'
      | 'extend_hold_3d'
      | 'cancel_hold_indefinite'
      | 'simulate_surge'
      | 'simulate_outflow'
  ) => Promise<boolean | void>;
  onDepositReserve: (amountMl: number) => Promise<void>;
  onSetSimSpeed: (speed: SimSpeed) => Promise<void>;
  onUpdateWatchdog: (partial: Partial<OrchestratorState['watchdogConfig']>) => Promise<void>;
  onUpdateResourceGuard: (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) => Promise<void>;
  onNavigateTab: (tab: HudTabId) => void;
}

type AccordionId = 'reward_mode' | 'profit_targets' | 'oversaturation' | 'wallets_guard';

function getHonestVpnMeta(
  vpnLinkState: VpnLinkState,
  requireVpnForStaking: boolean
): { label: string; toneClass: string; severity: 'green' | 'amber' | 'red' | 'neutral' } {
  switch (vpnLinkState) {
    case 'detected':
      return { label: 'VPN Detected', toneClass: 'text-emerald-400', severity: 'green' };
    case 'stable':
      return { label: 'VPN Active', toneClass: 'text-emerald-400', severity: 'green' };
    case 'split_tunnel_leak':
      return { label: 'VPN Split-Tunnel Leak', toneClass: 'text-rose-400', severity: 'red' };
    case 'not_detected':
      return {
        label: 'VPN Not Detected',
        toneClass: requireVpnForStaking ? 'text-rose-400' : 'text-amber-300',
        severity: requireVpnForStaking ? 'red' : 'amber',
      };
    case 'reconnecting':
      return { label: 'VPN Reconnecting', toneClass: 'text-amber-300', severity: 'amber' };
    case 'disabled':
      return {
        label: 'VPN Monitor Off',
        toneClass: requireVpnForStaking ? 'text-rose-400' : 'text-slate-400',
        severity: requireVpnForStaking ? 'red' : 'neutral',
      };
    case 'unknown':
    default:
      return {
        label: 'VPN Unchecked',
        toneClass: requireVpnForStaking ? 'text-rose-400' : 'text-amber-300',
        severity: requireVpnForStaking ? 'red' : 'amber',
      };
  }
}

function getHonestPcGuardMeta(pcState: PcWatchdogState): {
  label: string;
  toneClass: string;
} {
  switch (pcState) {
    case 'protected':
      return { label: 'PC Guard Protected', toneClass: 'text-emerald-400' };
    case 'partial':
      return { label: 'PC Guard Partial', toneClass: 'text-amber-300' };
    case 'recovering':
      return { label: 'PC Guard Recovering', toneClass: 'text-amber-300' };
    case 'unverified':
      return { label: 'PC Guard Unverified', toneClass: 'text-amber-300' };
    case 'disabled':
    default:
      return { label: 'PC Guard Off', toneClass: 'text-slate-400' };
  }
}

function getTrafficLightMeta(pool: StakingPool): {
  label: string;
  toneText: string;
  toneBorder: string;
  toneDot: string;
} {
  switch (pool.state) {
    case 'CREATING_POOL':
      return {
        label: 'Confirming on Mainnet (~2 min)',
        toneText: 'text-sky-300',
        toneBorder: 'border-sky-500/45',
        toneDot: 'bg-sky-400',
      };
    case 'STAKING_ACTIVE':
      return {
        label: 'Healthy & Signing',
        toneText: 'text-emerald-400',
        toneBorder: 'border-emerald-500/35',
        toneDot: 'bg-emerald-400',
      };
    case 'OVERSATURATED_HOLD':
      return {
        label:
          pool.holdPolicy.type === 'indefinite'
            ? 'Oversaturated · Indefinite Hold'
            : `Oversaturation Timer: ${formatCountdownSeconds(pool.holdRemainingSeconds)} left`,
        toneText: 'text-amber-300',
        toneBorder: 'border-amber-500/45',
        toneDot: 'bg-amber-400',
      };
    case 'PAUSED_MAINTENANCE':
      return {
        label: 'Paused (No Lockup)',
        toneText: 'text-sky-400',
        toneBorder: 'border-sky-500/40',
        toneDot: 'bg-sky-400',
      };
    case 'DECOMMISSIONING':
      return {
        label: 'Awaiting Cold Signature (Scan QR in Mintlayer AIO)',
        toneText: 'text-amber-300',
        toneBorder: 'border-amber-500/50',
        toneDot: 'bg-amber-400',
      };
    case 'UNBONDING_LOCK':
      return {
        label: `Unbonding: ${formatBlocksToEta(pool.unbondingBlocksRemaining)} left (${pool.unbondingBlocksRemaining.toLocaleString()} blocks)`,
        toneText: 'text-rose-400',
        toneBorder: 'border-rose-500/45',
        toneDot: 'bg-rose-400',
      };
    case 'SWEPT_COMPLETE':
      return {
        label: 'Completed · Swept to Cold Wallet',
        toneText: 'text-slate-400',
        toneBorder: 'border-slate-700',
        toneDot: 'bg-slate-500',
      };
    default:
      return {
        label: pool.state.replace(/_/g, ' '),
        toneText: 'text-slate-300',
        toneBorder: 'border-slate-700',
        toneDot: 'bg-slate-400',
      };
  }
}

export function CommandCenter({
  state,
  noviceMode,
  onUpdateRewardStrategy,
  onLaunchReadyPool,
  onCreateMainnetPoolConfirmed,
  onRefreshLiveMlPrice,
  onUpdateGlobalConfig,
  onApplyOptimalPreset,
  onApplyFairMarketPreset,
  onPoolAction,
  onDepositReserve,
  onSetSimSpeed,
  onUpdateWatchdog,
  onUpdateResourceGuard,
  onNavigateTab,
}: CommandCenterProps) {
  const rs = state.rewardStrategy;
  const cfg = state.globalConfig;
  const isMainnet = state.mode === 'mainnet';
  const price = rs.effectiveMlUsdPrice || cfg.referenceMlUsdPrice;
  const unit = state.mode === 'simulation' ? 'simML' : 'ML';
  const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');

  const [openAccordion, setOpenAccordion] = useState<AccordionId>('reward_mode');
  const [confirmDecommissionId, setConfirmDecommissionId] = useState<string | null>(null);
  const [confirmLivePoolAction, setConfirmLivePoolAction] = useState<{
    pool: StakingPool;
    action: 'pause_maintenance' | 'resume_staking' | 'harvest_now';
  } | null>(null);
  const [confirmSweepModalOpen, setConfirmSweepModalOpen] = useState(false);
  const [confirmLaunchReadyOpen, setConfirmLaunchReadyOpen] = useState(false);
  const [deployPoolModalOpen, setDeployPoolModalOpen] = useState(false);
  const [reviewedDeployParams, setReviewedDeployParams] = useState<{
    count: number;
    pledgeMl: number;
    selfDelegationMl: number;
    costPerBlockMl: number;
    marginRatioPct: number;
    coldDecommissionAddress: string;
    label: string;
  } | null>(null);
  const [deployingPool, setDeployingPool] = useState(false);
  const [strategyBusy, setStrategyBusy] = useState(false);
  const [launchingPool, setLaunchingPool] = useState(false);
  const [busyPoolIds, setBusyPoolIds] = useState<Record<string, boolean>>({});
  const [guardToggleBusy, setGuardToggleBusy] = useState<string | null>(null);
  const [confirmDisableProtection, setConfirmDisableProtection] = useState<{
    key: 'autoResumeAfterReboot' | 'vpnDropGuard';
    label: string;
    impact: string;
  } | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const focusedFieldRef = useRef<string | null>(null);

  const effectiveVpnLinkState: VpnLinkState = state.watchdogStatus.vpnLinkState;
  const requireVpnForStaking = Boolean(state.vpnGuardConfig?.requireVpnForStaking);
  const stakingPausedByVpnGuard = Boolean(state.vpnGuardStatus?.stakingPausedByVpnGuard);
  const vpnMeta = getHonestVpnMeta(effectiveVpnLinkState, requireVpnForStaking);
  const pcGuardMeta = getHonestPcGuardMeta(state.watchdogStatus.pcWatchdogState);
  const vpnDropGuardEnabled =
    state.watchdogConfig.vpnDropGuard ?? state.watchdogConfig.expressVpnDropGuard;

  const exposureAudit = state.hostExposureAudit ?? state.safeguards.hostExposure;
  const exposedRpcSockets = exposureAudit?.exposedRpcSockets ?? [];
  const pendingWindowsReboot = Boolean(state.windowsUpdateGuard?.pendingReboot);
  const upsPower = state.upsPower;
  const onBatteryOrUps =
    upsPower?.powerSource === 'battery' || upsPower?.powerSource === 'ups';

  const criticalProtectionAlerts: Array<{
    id: string;
    severity: 'critical' | 'warning';
    title: string;
    detail: string;
    helpKey?: string;
    targetTab?: HudTabId;
  }> = [];

  const ransomwareCanary = state.walletSpendCanary?.ransomwareCanary;
  if (
    ransomwareCanary &&
    (ransomwareCanary.status === 'tampered' ||
      ransomwareCanary.status === 'missing' ||
      ransomwareCanary.status === 'suspicious_extension')
  ) {
    const statusLabel =
      ransomwareCanary.status === 'tampered'
        ? 'Canary File Tampered'
        : ransomwareCanary.status === 'missing'
          ? 'Canary File Missing'
          : 'Suspicious Encrypted Files Detected';
    const suspiciousSnippet =
      ransomwareCanary.suspiciousFiles.length > 0
        ? ` Flagged: ${ransomwareCanary.suspiciousFiles.slice(0, 3).join(', ')}${
            ransomwareCanary.suspiciousFiles.length > 3
              ? ` (+${ransomwareCanary.suspiciousFiles.length - 3} more)`
              : ''
          }.`
        : '';
    criticalProtectionAlerts.push({
      id: 'ransomware_canary_tripped',
      severity: 'critical',
      title: `Ransomware Canary Tripped (${statusLabel})`,
      detail: `${
        ransomwareCanary.detail ||
        'Isolated user-data ransomware sentinel integrity check failed.'
      }${suspiciousSnippet} ${
        ransomwareCanary.autoLockTriggered
          ? 'Auto-lock triggered: hot wallet locked and staking paused.'
          : 'Alert-only mode: auto-lock was not triggered — verify host integrity immediately.'
      }`,
      helpKey: 'security_ransomware_canary',
    });
  }
  const walletSpendGuard = state.walletSpendCanary?.spendGuard;
  if (walletSpendGuard?.status === 'alert_unexpected_spend') {
    const dropSuffix =
      typeof walletSpendGuard.lastUnexpectedDropMlt === 'number'
        ? ` (-${walletSpendGuard.lastUnexpectedDropMlt.toLocaleString(undefined, {
            maximumFractionDigits: 4,
          })} MLT)`
        : '';
    criticalProtectionAlerts.push({
      id: 'unexpected_wallet_spend',
      severity: 'critical',
      title: `Unexpected Out-of-Band Wallet Spend Detected${dropSuffix}`,
      detail: `${
        walletSpendGuard.summary ||
        'Spendable Mainnet wallet balance dropped outside known ML-PoolOps actions.'
      } ${
        walletSpendGuard.autoLockTriggered
          ? 'Auto-lock triggered: hot wallet locked and staking stopped.'
          : 'Alert-only mode: auto-lock was not triggered — inspect wallet activity and acknowledge in PC & VPN Protection.'
      }`,
      helpKey: 'security_wallet_spend_guard',
    });
  }
  const binaryIntegrity = state.binaryIntegrity;
  if (binaryIntegrity?.status === 'mismatch') {
    const filesSnippet =
      binaryIntegrity.mismatchedFiles.length > 0
        ? ` Mismatched: ${binaryIntegrity.mismatchedFiles.slice(0, 3).join(', ')}${
            binaryIntegrity.mismatchedFiles.length > 3
              ? ` (+${binaryIntegrity.mismatchedFiles.length - 3} more)`
              : ''
          }.`
        : '';
    const blockedSnippet = binaryIntegrity.lastBlockedOperation
      ? ` Last blocked: ${binaryIntegrity.lastBlockedOperation}.`
      : '';
    criticalProtectionAlerts.push({
      id: 'binary_integrity_alert',
      severity: 'critical',
      title: 'Binary Integrity Mismatch Detected',
      detail: `${
        binaryIntegrity.summary ||
        'Runtime SHA-256 verification detected modified Mintlayer binaries — sensitive Mainnet operations are blocked.'
      }${filesSnippet}${blockedSnippet}`,
      helpKey: 'security_binary_integrity',
    });
  }
  if (exposedRpcSockets.length > 0) {
    criticalProtectionAlerts.push({
      id: 'exposed_rpc_socket',
      severity: 'critical',
      title: `Exposed Non-Loopback RPC Socket (${exposedRpcSockets.length})`,
      detail: `${exposedRpcSockets
        .map((s) => `${s.processName} on ${s.localAddress}:${s.localPort}`)
        .join(', ')} — Mintlayer RPC must be bound strictly to 127.0.0.1.`,
    });
  }
  if (effectiveVpnLinkState === 'split_tunnel_leak') {
    criticalProtectionAlerts.push({
      id: 'vpn_split_tunnel_leak',
      severity: 'critical',
      title: 'VPN Split-Tunnel Leak Detected',
      detail:
        state.vpnGuardStatus?.summary ||
        'node-daemon.exe outbound connections were detected bypassing the active VPN tunnel.',
    });
  }
  if (stakingPausedByVpnGuard) {
    criticalProtectionAlerts.push({
      id: 'vpn_guard_paused_staking',
      severity: 'critical',
      title: 'Staking Paused by VPN Drop Guard',
      detail:
        'Automatic VPN-drop protection halted live staking. Confirm your VPN tunnel is active and resume manually in PC & VPN Protection.',
    });
  } else if (
    requireVpnForStaking &&
    (effectiveVpnLinkState === 'not_detected' ||
      effectiveVpnLinkState === 'disabled' ||
      effectiveVpnLinkState === 'unknown')
  ) {
    criticalProtectionAlerts.push({
      id: 'vpn_required_missing',
      severity: 'critical',
      title: `VPN Required for Staking — ${vpnMeta.label}`,
      detail:
        'Your Require VPN for Staking policy is active, but no healthy VPN tunnel is currently verified.',
    });
  }
  const thermalGuard = state.thermalGuard;
  if (
    thermalGuard?.config?.enabled === true &&
    (thermalGuard.status === 'critical' || thermalGuard.status === 'warn')
  ) {
    const isCriticalThermal = thermalGuard.status === 'critical';
    const tempSuffix =
      typeof thermalGuard.maxTempC === 'number'
        ? ` (${thermalGuard.maxTempC.toFixed(1)} °C)`
        : '';
    criticalProtectionAlerts.push({
      id: 'thermal_throttling',
      severity: isCriticalThermal ? 'critical' : 'warning',
      title: isCriticalThermal
        ? `Critical Node Temperature Detected${tempSuffix}`
        : `Node Thermal Warning${tempSuffix}`,
      detail: `${
        thermalGuard.summary ||
        `Host thermal sensors crossed the ${
          isCriticalThermal
            ? `critical (${thermalGuard.config.criticalTempC} °C)`
            : `warning (${thermalGuard.config.warnTempC} °C)`
        } threshold.`
      }${
        thermalGuard.ecoModeAutoEngaged
          ? ' 3D Eco Mode auto-engaged to reduce heat.'
          : ''
      }`,
      helpKey: 'pc_thermal_guard',
    });
  }
  const ssdSmartForecast = state.ssdSmartForecast;
  if (
    ssdSmartForecast &&
    (ssdSmartForecast.status === 'critical' || ssdSmartForecast.status === 'warn')
  ) {
    const isCriticalSsd = ssdSmartForecast.status === 'critical';
    const wearSuffix =
      typeof ssdSmartForecast.maxWearPct === 'number'
        ? ` (${ssdSmartForecast.maxWearPct.toFixed(0)}% wear)`
        : '';
    criticalProtectionAlerts.push({
      id: 'ssd_smart_warning',
      severity: isCriticalSsd ? 'critical' : 'warning',
      title: isCriticalSsd
        ? `SSD / NVMe SMART Critical Warning${wearSuffix}`
        : `SSD / NVMe SMART & Growth Warning${wearSuffix}`,
      detail:
        ssdSmartForecast.summary ||
        'SSD / NVMe SMART telemetry or chain-data growth forecast crossed a warning threshold. Inspect PC & VPN Protection.',
      helpKey: 'pc_ssd_smart_forecast',
    });
  }
  const wgTelemetry = state.vpnGuardStatus?.wireGuardTelemetry;
  if (wgTelemetry?.staleHandshakeWarning === true) {
    const ifaceSuffix = wgTelemetry.interfaceName ? ` (${wgTelemetry.interfaceName})` : '';
    const ageSuffix =
      typeof wgTelemetry.latestHandshakeAgeSec === 'number'
        ? ` (${wgTelemetry.latestHandshakeAgeSec}s ago)`
        : '';
    criticalProtectionAlerts.push({
      id: 'wireguard_handshake_stale',
      severity: 'warning',
      title: `WireGuard Handshake Stale${ifaceSuffix}`,
      detail:
        wgTelemetry.detail ||
        `Native WireGuard telemetry detected a stale peer handshake${ageSuffix} (> 180s). Verify tunnel health in PC & VPN Protection.`,
    });
  }
  if (onBatteryOrUps || upsPower?.quiesceTriggered) {
    criticalProtectionAlerts.push({
      id: 'ups_battery_power',
      severity: upsPower?.quiesceTriggered ? 'critical' : 'warning',
      title: upsPower?.quiesceTriggered
        ? 'UPS / Battery Critical Quiesce Triggered'
        : `Running on ${upsPower?.powerSource === 'ups' ? 'UPS' : 'Battery'} Power${
            typeof upsPower?.batteryPercent === 'number'
              ? ` (${Math.round(upsPower.batteryPercent)}%)`
              : ''
          }`,
      detail: upsPower?.quiesceTriggered
        ? 'Critical power threshold reached — staking quiesce was triggered to protect wallet and LMDB chainstate.'
        : `Monitoring critical power threshold (${upsPower?.criticalPowerThresholdPct ?? 15}%).${
            typeof upsPower?.estimatedRuntimeMinutes === 'number'
              ? ` Est. ~${Math.round(upsPower.estimatedRuntimeMinutes)} min remaining.`
              : ''
          }`,
    });
  }
  if (pendingWindowsReboot) {
    criticalProtectionAlerts.push({
      id: 'windows_reboot_pending',
      severity: 'warning',
      title: 'Windows Update Reboot Pending',
      detail:
        state.windowsUpdateGuard?.summary ||
        'Windows has a pending restart queued. An unattended reboot will lock your Mainnet hot wallet until you sign back in and unlock it.',
    });
  }
  const exposedBackupFiles = state.backupGuard?.exposedBackupFiles ?? [];
  if (exposedBackupFiles.length > 0) {
    const fileSnippet = exposedBackupFiles
      .slice(0, 3)
      .map((f) => `${f.fileName} (${f.folderCategory})`)
      .join(', ');
    const moreSuffix =
      exposedBackupFiles.length > 3 ? ` (+${exposedBackupFiles.length - 3} more)` : '';
    criticalProtectionAlerts.push({
      id: 'backup_exposure_warning',
      severity: 'warning',
      title: `Sensitive Backup Files Exposed in Cloud-Sync / Public Folder (${exposedBackupFiles.length})`,
      detail: `Found ${fileSnippet}${moreSuffix}. Move encrypted backups and recovery sheets to offline storage and remove copies from synced or public folders.`,
      helpKey: 'vault_cloud_sync_warning',
      targetTab: 'vault',
    });
  }
  const hasCriticalProtectionAlert = criticalProtectionAlerts.some(
    (item) => item.severity === 'critical'
  );

  const runWatchdogToggle = async (
    key: 'autoResumeAfterReboot' | 'vpnDropGuard',
    nextEnabled: boolean
  ) => {
    if (guardToggleBusy) return;
    setGuardToggleBusy(key);
    try {
      if (key === 'autoResumeAfterReboot') {
        await onUpdateWatchdog({ autoResumeAfterReboot: nextEnabled });
      } else {
        await onUpdateWatchdog({
          vpnDropGuard: nextEnabled,
          expressVpnDropGuard: nextEnabled,
        });
      }
      setConfirmDisableProtection(null);
    } finally {
      setGuardToggleBusy(null);
    }
  };

  const handleRequestWatchdogToggle = (
    key: 'autoResumeAfterReboot' | 'vpnDropGuard',
    currentlyEnabled: boolean
  ) => {
    if (guardToggleBusy) return;
    const nextEnabled = !currentlyEnabled;
    if (isMainnet && !nextEnabled) {
      setConfirmDisableProtection({
        key,
        label:
          key === 'autoResumeAfterReboot'
            ? 'Windows Reboot Auto-Resume'
            : 'VPN Drop Guard (Any VPN · 127.0.0.1)',
        impact:
          key === 'autoResumeAfterReboot'
            ? 'Disabling Auto-Resume turns off the Windows sign-in launch item (HKCU Run) so ML-PoolOps will not automatically open after a Windows restart.'
            : 'Disabling VPN Drop Guard turns off live VPN tunnel/split-tunnel monitoring and loopback-resilience watchdog supervision for this Mainnet host.',
      });
      return;
    }
    void runWatchdogToggle(key, nextEnabled);
  };

  const handleToggleEcoMode = async () => {
    if (guardToggleBusy) return;
    setGuardToggleBusy('ecoModeEnabled');
    try {
      await onUpdateResourceGuard({
        ecoModeEnabled: !state.resourceGuard.config.ecoModeEnabled,
      });
    } finally {
      setGuardToggleBusy(null);
    }
  };

  const runStrategyModeSwitch = async (mode: RewardStrategyMode) => {
    if (strategyBusy || rs.mode === mode) return;
    if (isMainnet && mode === 'sweep_to_wallet') {
      setConfirmSweepModalOpen(true);
      return;
    }
    setStrategyBusy(true);
    try {
      await onUpdateRewardStrategy({ mode });
    } finally {
      setStrategyBusy(false);
    }
  };

  const confirmMainnetSweepMode = async () => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    try {
      await onUpdateRewardStrategy({ mode: 'sweep_to_wallet' });
      setConfirmSweepModalOpen(false);
    } finally {
      setStrategyBusy(false);
    }
  };

  const runLaunchReady = async () => {
    if (launchingPool) return;
    setLaunchingPool(true);
    try {
      await onLaunchReadyPool();
      setConfirmLaunchReadyOpen(false);
    } finally {
      setLaunchingPool(false);
    }
  };

  const handleLaunchReadyClick = () => {
    if (launchingPool) return;
    if (isMainnet) {
      setConfirmLaunchReadyOpen(true);
      return;
    }
    void runLaunchReady();
  };

  const openDeployMainnetPoolModal = () => {
    setReviewedDeployParams({
      count: 1,
      pledgeMl: cfg.defaultPledgeMl,
      selfDelegationMl: cfg.defaultSelfDelegationMl,
      costPerBlockMl: cfg.defaultCostPerBlockMl,
      marginRatioPct: cfg.defaultMarginRatioPct,
      coldDecommissionAddress: state.vault.coldDecommissionAddress,
      label: `Pool #${activePools.length + 1}`,
    });
    setDeployPoolModalOpen(true);
  };

  const handleConfirmDeployMainnetPool = async () => {
    if (deployingPool) return;
    const params = reviewedDeployParams ?? {
      count: 1,
      pledgeMl: cfg.defaultPledgeMl,
      selfDelegationMl: cfg.defaultSelfDelegationMl,
      costPerBlockMl: cfg.defaultCostPerBlockMl,
      marginRatioPct: cfg.defaultMarginRatioPct,
      coldDecommissionAddress: state.vault.coldDecommissionAddress,
      label: `Pool #${activePools.length + 1}`,
    };
    setDeployingPool(true);
    try {
      const ok = await onCreateMainnetPoolConfirmed({
        count: params.count,
        pledgeMl: params.pledgeMl,
        selfDelegationMl: params.selfDelegationMl,
        costPerBlockMl: params.costPerBlockMl,
        marginRatioPct: params.marginRatioPct,
        coldDecommissionAddress: params.coldDecommissionAddress,
        label: params.label,
      });
      if (ok !== false) {
        setDeployPoolModalOpen(false);
        setReviewedDeployParams(null);
      }
    } finally {
      setDeployingPool(false);
    }
  };

  const runPoolActionLocked = async (
    poolId: string,
    action: Parameters<CommandCenterProps['onPoolAction']>[1]
  ) => {
    if (busyPoolIds[poolId]) return;
    setBusyPoolIds((prev) => ({ ...prev, [poolId]: true }));
    try {
      await onPoolAction(poolId, action);
    } finally {
      setBusyPoolIds((prev) => ({ ...prev, [poolId]: false }));
    }
  };

  const requestPoolAction = (
    pool: StakingPool,
    action: 'pause_maintenance' | 'resume_staking' | 'harvest_now'
  ) => {
    if (busyPoolIds[pool.id]) return;
    if (isMainnet) {
      setConfirmLivePoolAction({ pool, action });
      return;
    }
    void runPoolActionLocked(pool.id, action);
  };
  const [feedOpen, setFeedOpen] = useState(true);
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});
  const [copiedAddr, setCopiedAddr] = useState<'main' | 'cold' | null>(null);
  const [targetMonthlyInput, setTargetMonthlyInput] = useState<number>(cfg.targetMonthlyProfitMl);
  const [capDraft, setCapDraft] = useState<number>(rs.maxPoolCap);

  // Coupled ML <-> USD text drafts (no arbitrary upper caps)
  const [launchTotalMlText, setLaunchTotalMlText] = useState<string>(
    String(rs.customLaunchThresholdMl)
  );
  const [launchTotalUsdText, setLaunchTotalUsdText] = useState<string>(
    (rs.customLaunchThresholdMl * price).toFixed(2)
  );
  const [launchSelfMlText, setLaunchSelfMlText] = useState<string>(
    String(rs.launchSelfDelegationMl)
  );
  const [launchFloorNotice, setLaunchFloorNotice] = useState<string | null>(null);

  const [harvestMlText, setHarvestMlText] = useState<string>(String(rs.harvestThresholdMl));
  const [harvestUsdText, setHarvestUsdText] = useState<string>(
    (rs.harvestThresholdMl * price).toFixed(2)
  );

  const [basePriceText, setBasePriceText] = useState<string>(String(rs.baseMlUsdPrice));
  const [simMultDraft, setSimMultDraft] = useState<number>(rs.simPriceMultiplier);
  const [refreshingPrice, setRefreshingPrice] = useState(false);
  const [sweepThresholdDraft, setSweepThresholdDraft] = useState<number>(rs.sweepThresholdMl);

  useEffect(() => {
    setCapDraft(rs.maxPoolCap);
  }, [rs.maxPoolCap]);

  useEffect(() => {
    if (
      focusedFieldRef.current !== 'launchTotalMl' &&
      focusedFieldRef.current !== 'launchTotalUsd' &&
      focusedFieldRef.current !== 'launchSelfMl'
    ) {
      setLaunchTotalMlText(String(rs.customLaunchThresholdMl));
      setLaunchTotalUsdText((rs.customLaunchThresholdMl * price).toFixed(2));
      setLaunchSelfMlText(String(rs.launchSelfDelegationMl));
    }
  }, [rs.customLaunchThresholdMl, rs.launchSelfDelegationMl, price]);

  useEffect(() => {
    if (
      focusedFieldRef.current !== 'harvestMl' &&
      focusedFieldRef.current !== 'harvestUsd'
    ) {
      setHarvestMlText(String(rs.harvestThresholdMl));
      setHarvestUsdText((rs.harvestThresholdMl * price).toFixed(2));
    }
  }, [rs.harvestThresholdMl, price]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'basePrice') {
      setBasePriceText(String(rs.baseMlUsdPrice));
    }
  }, [rs.baseMlUsdPrice]);

  useEffect(() => {
    setSimMultDraft(rs.simPriceMultiplier);
  }, [rs.simPriceMultiplier]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'sweepThreshold') {
      setSweepThresholdDraft(rs.sweepThresholdMl);
    }
  }, [rs.sweepThresholdMl]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'targetMonthly') {
      setTargetMonthlyInput(cfg.targetMonthlyProfitMl);
    }
  }, [cfg.targetMonthlyProfitMl]);

  const roundDisplayMl = (val: number, minVal = 0): number => {
    if (!Number.isFinite(val)) return minVal;
    const clamped = Math.max(minVal, val);
    return clamped >= 10 ? Math.round(clamped) : Number(clamped.toFixed(2));
  };

  // Non-linear wide-range sliders (smooth fine control near low values + full reach up to 560k / 100k)
  const LAUNCH_SELF_SLIDER_MAX_ML = 560_000;
  const HARVEST_SLIDER_MAX_ML = 100_000;

  const selfMlToSlider = (selfMl: number): number =>
    Math.round(
      1000 * Math.cbrt(Math.min(LAUNCH_SELF_SLIDER_MAX_ML, Math.max(0, selfMl)) / LAUNCH_SELF_SLIDER_MAX_ML)
    );
  const sliderToSelfMl = (pos: number): number =>
    Math.round(LAUNCH_SELF_SLIDER_MAX_ML * Math.pow(Math.max(0, Math.min(1000, pos)) / 1000, 3));

  const harvestMlToSlider = (ml: number): number =>
    Math.round(
      1000 * Math.cbrt(Math.min(HARVEST_SLIDER_MAX_ML - 1, Math.max(0, ml - 1)) / (HARVEST_SLIDER_MAX_ML - 1))
    );
  const sliderToHarvestMl = (pos: number): number =>
    Math.max(1, Math.round(1 + (HARVEST_SLIDER_MAX_ML - 1) * Math.pow(Math.max(0, Math.min(1000, pos)) / 1000, 3)));

  const currentLaunchTotalMlNum = Math.max(
    rs.minLaunchThresholdMl,
    Number(launchTotalMlText) || rs.customLaunchThresholdMl
  );
  const currentLaunchSelfMlNum = Math.max(
    0,
    Number(launchSelfMlText) >= 0 && launchSelfMlText !== ''
      ? Number(launchSelfMlText)
      : rs.launchSelfDelegationMl
  );
  const currentHarvestMlNum = Math.max(1, Number(harvestMlText) || rs.harvestThresholdMl);

  const commitLaunchTotalMl = (rawValue: number) => {
    const floor = rs.minLaunchThresholdMl;
    const parsed = Number.isFinite(rawValue) ? rawValue : floor;
    if (parsed < floor) {
      setLaunchTotalMlText(String(floor));
      setLaunchTotalUsdText((floor * price).toFixed(2));
      setLaunchSelfMlText('0');
      setLaunchFloorNotice(
        `Enforced Mintlayer protocol floor: ${floor.toLocaleString()} ${unit} (40,000 pledge + ${state.vault.feeBufferPerPoolMl} fee). Self-delegation set to 0 ${unit}.`
      );
      void onUpdateRewardStrategy({ customLaunchThresholdMl: floor });
      return;
    }
    const clean = roundDisplayMl(parsed, floor);
    setLaunchFloorNotice(null);
    setLaunchTotalMlText(String(clean));
    setLaunchTotalUsdText((clean * price).toFixed(2));
    setLaunchSelfMlText(String(Math.max(0, Number((clean - floor).toFixed(2)))));
    void onUpdateRewardStrategy({ customLaunchThresholdMl: clean });
  };

  const commitLaunchTotalUsd = (rawUsd: number) => {
    const floor = rs.minLaunchThresholdMl;
    const minUsd = floor * price;
    if (!Number.isFinite(rawUsd) || rawUsd <= 0) return;
    if (rawUsd < minUsd) {
      setLaunchFloorNotice(
        `Minimum USD at $${price.toFixed(4)}/ML is ${formatUsd(minUsd)} (Mintlayer’s fixed 40,000 ML pledge + ${state.vault.feeBufferPerPoolMl} ML fee).`
      );
      void onUpdateRewardStrategy({ customLaunchThresholdMl: floor });
      return;
    }
    setLaunchFloorNotice(null);
    void onUpdateRewardStrategy({ customLaunchThresholdUsd: rawUsd });
  };

  const commitLaunchSelfMl = (rawSelf: number) => {
    const cleanSelf = Math.max(0, roundDisplayMl(Number.isFinite(rawSelf) ? rawSelf : 0, 0));
    const total = Number((rs.minLaunchThresholdMl + cleanSelf).toFixed(2));
    setLaunchFloorNotice(null);
    setLaunchSelfMlText(String(cleanSelf));
    setLaunchTotalMlText(String(total));
    setLaunchTotalUsdText((total * price).toFixed(2));
    void onUpdateRewardStrategy({ launchSelfDelegationMl: cleanSelf });
  };

  const commitHarvestMl = (rawValue: number) => {
    const clean = roundDisplayMl(Number.isFinite(rawValue) ? rawValue : 1, 1);
    setHarvestMlText(String(clean));
    setHarvestUsdText((clean * price).toFixed(2));
    void onUpdateRewardStrategy({ harvestThresholdMl: clean });
  };

  const commitHarvestUsd = (rawUsd: number) => {
    if (!Number.isFinite(rawUsd) || rawUsd <= 0) return;
    const computedMl = roundDisplayMl(rawUsd / Math.max(0.0001, price), 1);
    setHarvestMlText(String(computedMl));
    setHarvestUsdText(rawUsd.toFixed(2));
    void onUpdateRewardStrategy({ harvestThresholdUsd: rawUsd });
  };

  const handleRefreshPriceClick = async () => {
    setRefreshingPrice(true);
    try {
      await onRefreshLiveMlPrice();
    } finally {
      setRefreshingPrice(false);
    }
  };

  const harvestFeePct = Number(
    ((rs.estimatedNetworkFeeMl / Math.max(1, currentHarvestMlNum)) * 100).toFixed(2)
  );

  const hasMainAddr = state.vault.mainWalletDepositAddress.trim().length > 0;
  const hasColdAddr = state.vault.coldDecommissionAddress.trim().length > 0;
  const shortMainAddr = hasMainAddr
    ? `${state.vault.mainWalletDepositAddress.slice(0, 12)}…${state.vault.mainWalletDepositAddress.slice(-6)}`
    : state.mode === 'simulation'
      ? `${state.vault.simulationDemoAddresses.mainWallet.slice(0, 18)}… (Demo)`
      : 'Not configured yet';
  const shortColdAddr = hasColdAddr
    ? `${state.vault.coldDecommissionAddress.slice(0, 12)}…${state.vault.coldDecommissionAddress.slice(-6)}`
    : state.mode === 'simulation'
      ? `${state.vault.simulationDemoAddresses.coldDecommission.slice(0, 18)}… (Demo)`
      : 'Not configured yet';

  const copyAddress = async (which: 'main' | 'cold', value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    setCopyError(null);
    const res = await writeClipboardTextSafe(trimmed);
    if (!res.ok) {
      setCopiedAddr(null);
      setCopyError(
        'Clipboard write or anti-clipper read-back verification failed — clipboard cleared for safety.'
      );
      return;
    }
    setCopiedAddr(which);
    window.setTimeout(() => setCopiedAddr((prev) => (prev === which ? null : prev)), 1800);
  };

  const toggleLogDetail = (id: string) => {
    setExpandedLogIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleGlobalHoldSelect = (opt: HoldDurationOption) => {
    void onUpdateGlobalConfig({ defaultHoldPolicy: opt });
  };

  const recentLogs = state.auditLogs.slice(0, 12);

  return (
    <div className="space-y-6">
      {/* Critical / High PC & VPN Protection Alert Strip */}
      {criticalProtectionAlerts.length > 0 && (
        <section
          role="alert"
          aria-label="PC and VPN Protection Alerts"
          className={`space-y-2 rounded-xl border p-4 ${
            hasCriticalProtectionAlert
              ? 'border-rose-500/45 bg-rose-950/25'
              : 'border-amber-500/45 bg-amber-950/25'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              {hasCriticalProtectionAlert ? (
                <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
              )}
              <span>
                PC &amp; VPN Protection Attention ({criticalProtectionAlerts.length}{' '}
                {criticalProtectionAlerts.length === 1 ? 'Active Alert' : 'Active Alerts'})
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab('protection')}
              className={`inline-flex items-center gap-1 rounded-lg border px-3 py-1 text-xs font-semibold text-white whitespace-nowrap ${
                hasCriticalProtectionAlert
                  ? 'border-rose-400/45 bg-rose-600 hover:bg-rose-500'
                  : 'border-amber-400/45 bg-amber-600 hover:bg-amber-500'
              }`}
            >
              <span>Inspect in PC &amp; VPN Protection</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="space-y-1.5">
            {criticalProtectionAlerts.map((item) => (
              <div
                key={item.id}
                data-help={item.helpKey}
                className={`flex items-start justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                  item.severity === 'critical'
                    ? 'border-rose-500/45 bg-rose-950/45 text-rose-100'
                    : 'border-amber-500/40 bg-amber-950/35 text-amber-100'
                }`}
              >
                <div className="flex min-w-0 items-start gap-2">
                  <AlertTriangle
                    className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                      item.severity === 'critical' ? 'text-rose-400' : 'text-amber-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <strong className="text-white">{item.title}:</strong> {item.detail}
                  </div>
                </div>
                {item.targetTab === 'vault' && (
                  <button
                    type="button"
                    onClick={() => onNavigateTab('vault')}
                    className="shrink-0 rounded border border-amber-400/40 bg-amber-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-amber-100 whitespace-nowrap hover:bg-amber-900/60"
                  >
                    Open Vault
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 1. Prominent Instant "Reward Strategy" Mode Switcher */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-lg font-semibold text-white">
              Reward Strategy — Switch Anytime Without Restarting Pools
            </h1>
            <p className="mt-0.5 text-xs text-slate-400">
              Choose whether withdrawable delegation rewards sweep straight to your Main Wallet or accumulate to launch new pools automatically.
            </p>
          </div>
          {rs.lastStrategySwitchAt && (
            <span className="font-mono text-[11px] text-slate-500">
              Last switched {new Date(rs.lastStrategySwitchAt).toLocaleTimeString()}
            </span>
          )}
        </div>

        {/* 2-Option Segmented Switcher */}
        <div
          role="radiogroup"
          aria-label="Reward Strategy Mode"
          className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          {/* Mode A — Sweep to Main Wallet */}
          <button
            type="button"
            role="radio"
            aria-checked={rs.mode === 'sweep_to_wallet'}
            disabled={strategyBusy}
            data-help="strategy_sweep"
            onClick={() => void runStrategyModeSwitch('sweep_to_wallet')}
            className={`flex flex-col justify-between rounded-lg border p-4 text-left transition-colors disabled:opacity-60 ${
              rs.mode === 'sweep_to_wallet'
                ? 'border-sky-500/70 bg-sky-950/30'
                : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Wallet
                  className={`h-5 w-5 shrink-0 ${
                    rs.mode === 'sweep_to_wallet' ? 'text-sky-400' : 'text-slate-500'
                  }`}
                />
                <div>
                  <div className="font-display text-sm font-semibold text-white">
                    Sweep to Main Wallet{' '}
                    <span className="font-normal text-sky-300">(Take Profit Mode)</span>
                  </div>
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[11px] font-semibold uppercase ${
                  rs.mode === 'sweep_to_wallet' ? 'text-sky-400' : 'text-slate-500'
                }`}
              >
                {rs.mode === 'sweep_to_wallet' ? 'Active' : 'Select'}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              “Send all withdrawable delegation rewards directly to my Main Wallet (
              <span className="font-mono text-sky-300">{shortMainAddr}</span>).”
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
              <span>Payout threshold: &gt;= {rs.sweepThresholdMl} {unit}</span>
              <span aria-hidden="true">·</span>
              <span>Swept lifetime: {formatMl(Number(rs.totalSweptToMainWalletMl.toFixed(1)), state.mode, 1)}</span>
            </div>
          </button>

          {/* Mode B — Hold & Accumulate */}
          <button
            type="button"
            role="radio"
            aria-checked={rs.mode === 'hold_and_accumulate'}
            disabled={strategyBusy}
            data-help="strategy_hold_grow"
            onClick={() => void runStrategyModeSwitch('hold_and_accumulate')}
            className={`flex flex-col justify-between rounded-lg border p-4 text-left transition-colors disabled:opacity-60 ${
              rs.mode === 'hold_and_accumulate'
                ? 'border-emerald-500/70 bg-emerald-950/30'
                : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <TrendingUp
                  className={`h-5 w-5 shrink-0 ${
                    rs.mode === 'hold_and_accumulate' ? 'text-emerald-400' : 'text-slate-500'
                  }`}
                />
                <div>
                  <div className="font-display text-sm font-semibold text-white">
                    Hold &amp; Accumulate{' '}
                    <span className="font-normal text-emerald-300">(Auto-Grow Fleet Mode)</span>
                  </div>
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[11px] font-semibold uppercase ${
                  rs.mode === 'hold_and_accumulate' ? 'text-emerald-400' : 'text-slate-500'
                }`}
              >
                {rs.mode === 'hold_and_accumulate' ? 'Active' : 'Select'}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              “Save rewards and deposits to automatically build new pools (up to my chosen cap of{' '}
              <span className="font-mono font-semibold text-emerald-300">{rs.maxPoolCap} pools</span>).”
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
              <span>
                Target: {rs.customLaunchThresholdMl.toLocaleString()} {unit} ({formatUsd(rs.customLaunchThresholdMl * price)})
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {rs.launchBehavior === 'auto_launch' ? 'Auto-Launch' : 'Notify & Hold'}
              </span>
            </div>
          </button>
        </div>

        {/* Live Context Footer Bar for Selected Strategy */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-slate-800 pt-3.5 text-xs">
          {rs.mode === 'hold_and_accumulate' ? (
            <div className="flex min-w-0 flex-1 flex-col gap-1.5" data-help="ribbon_next_pool_progress">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-slate-200">
                  Next-Pool Reserve toward Pool #{rs.nextPoolNumber}:{' '}
                  <span className="font-mono font-semibold text-emerald-400 tabular-nums">
                    {Math.round(rs.nextPoolReserveMl).toLocaleString()} /{' '}
                    {rs.customLaunchThresholdMl.toLocaleString()} {unit}
                  </span>{' '}
                  <span className="font-mono text-slate-400 tabular-nums">
                    ({rs.nextPoolProgressPct.toFixed(1)}% · {formatUsd(rs.customLaunchThresholdMl * price)})
                  </span>
                </span>
                <span className="font-mono text-[11px] text-slate-400">
                  {rs.launchPlanSummary}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    rs.readyToLaunchPool ? 'bg-emerald-400' : 'bg-emerald-500'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(2, rs.nextPoolProgressPct))}%` }}
                />
              </div>
              {rs.autoSpawnBlockedReason && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{rs.autoSpawnBlockedReason}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-slate-300">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-sky-400" />
              <span>
                {rs.pendingUnlockedSweepMl > 0
                  ? `Smooth switch active: routing ${Math.round(rs.pendingUnlockedSweepMl).toLocaleString()} ${unit} spendable reserve to your Main Wallet on the next cycle.`
                  : rs.autoFallbackReason
                    ? rs.autoFallbackReason
                    : `Take Profit Mode active: all withdrawable delegation rewards >= ${rs.sweepThresholdMl} ${unit} sweep automatically to ${shortMainAddr}.`}
              </span>
            </div>
          )}

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {rs.mode === 'hold_and_accumulate' &&
              rs.readyToLaunchPool &&
              rs.launchBehavior === 'manual_hold' && (
                <button
                  type="button"
                  data-help="launch_ready_pool_btn"
                  disabled={launchingPool}
                  onClick={handleLaunchReadyClick}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/70 bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 whitespace-nowrap shadow-sm shadow-emerald-500/25 transition-colors hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  <span>
                    {launchingPool
                      ? 'Launching...'
                      : `Launch Ready ${rs.readyPoolsCount > 1 ? `Pools (${rs.readyPoolsCount})` : 'Pool'}`}
                  </span>
                </button>
              )}

            {state.mode === 'simulation' && rs.mode === 'hold_and_accumulate' && (
              <button
                type="button"
                data-help="deposit_reserve"
                onClick={() => void onDepositReserve(12_000)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-emerald-500/45 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>+12,000 simML Deposit to Reserve</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 2. Main Command Center 3-Zone Grid: Zone 1 (Pool Cards) + Zone 2 (4 Accordion Controls) */}
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
        {/* ZONE 1 — Fleet & Pool Cards (Left / Center) */}
        <section className="space-y-4 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Active Staking Fleet ({activePools.length} of {rs.maxPoolCap} Cap)
              </h2>
              <p className="text-xs text-slate-400">
                Every pool shares one synced <span className="font-mono text-slate-300">node-daemon</span> ({state.sharedNodeDaemon.diskUsageGb} GB total disk).
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {state.mode === 'simulation' && (
                <div
                  data-help="sim_speed"
                  className="inline-flex items-center rounded-lg border border-slate-800 bg-[#111827] p-0.5 text-xs"
                >
                  {([1, 100, 1000] as SimSpeed[]).map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      onClick={() => void onSetSimSpeed(spd)}
                      className={`rounded-md px-2 py-1 font-mono text-[11px] font-medium whitespace-nowrap transition-colors ${
                        state.simSpeed === spd
                          ? 'bg-emerald-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      {spd.toLocaleString()}x
                    </button>
                  ))}
                </div>
              )}

              {isMainnet && (
                <button
                  type="button"
                  disabled={deployingPool || state.resourceGuard.lowDiskBrake.emergencyBrakeActive}
                  onClick={openDeployMainnetPoolModal}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  <span>{deployingPool ? 'Deploying…' : 'Deploy Mainnet Pool'}</span>
                </button>
              )}

              <button
                type="button"
                data-help="open_3d_fleet"
                onClick={() => onNavigateTab('topology')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:border-slate-600 hover:text-white"
              >
                <Box className="h-3.5 w-3.5 text-emerald-400" />
                <span>Open 3D Fleet View</span>
              </button>
            </div>
          </div>

          {/* Orderly Pool Cards — Strictly the 5 Things That Matter at a Glance */}
          <div className="space-y-3">
            {state.pools.length === 0 && (
              <div className="rounded-xl border border-slate-800 bg-[#111827] p-6 text-center text-xs text-slate-400">
                <p className="font-medium text-slate-200">
                  {isMainnet
                    ? 'No Live Mainnet staking pools deployed yet.'
                    : 'No simulated pools active.'}
                </p>
                <p className="mt-1">
                  {isMainnet
                    ? 'Fund Account 0 in Wallets & Keys Vault with >= 40,025 ML, then click Deploy Mainnet Pool above (or enable Autopilot).'
                    : 'Adjust your pool count or deposit simML to launch a simulated pool.'}
                </p>
              </div>
            )}
            {state.pools.map((pool) => {
              const traffic = getTrafficLightMeta(pool);
              const earnedMl =
                pool.compoundedPledgeRewardsMl +
                pool.selfDelegation.totalHarvestedMl +
                pool.selfDelegation.pendingRewardsMl;
              const satBarWidth = Math.min(100, Math.max(2, pool.saturationPct));
              const satColor =
                pool.saturationPct > 100
                  ? 'bg-rose-500'
                  : pool.saturationPct >= 85
                    ? 'bg-amber-400'
                    : 'bg-emerald-500';
              const isCreating = pool.state === 'CREATING_POOL';
              const isAwaitingColdSign = pool.state === 'DECOMMISSIONING';
              const isDecommissioningOrDone =
                isCreating ||
                isAwaitingColdSign ||
                pool.state === 'UNBONDING_LOCK' ||
                pool.state === 'SWEPT_COMPLETE';
              const isPaused = pool.state === 'PAUSED_MAINTENANCE';

              return (
                <article
                  key={pool.id}
                  className={`rounded-xl border bg-[#111827] p-4 transition-colors ${traffic.toneBorder}`}
                >
                  {/* 1. Header: Pool Name + Traffic-Light Status */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {pool.state === 'STAKING_ACTIVE' ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                      ) : pool.state === 'OVERSATURATED_HOLD' ? (
                        <Clock className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                      ) : pool.state === 'PAUSED_MAINTENANCE' ? (
                        <Pause className="h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
                      )}
                      <h3 className="font-display text-sm font-semibold text-white">
                        {pool.label}
                      </h3>
                      <span className="font-mono text-[11px] text-slate-500">
                        {pool.poolAddress.slice(0, 12)}…{pool.poolAddress.slice(-5)}
                      </span>
                    </div>
                    <span className={`font-mono text-xs font-semibold ${traffic.toneText}`}>
                      {traffic.label}
                    </span>
                  </div>

                  {/* 2 & 4. Pledge + Self-Delegation | Earned Rewards */}
                  <div className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-800/80 pt-3 sm:grid-cols-2">
                    <div data-help="pool_pledge">
                      <div className="text-[11px] text-slate-400">
                        Pledge (&gt;= 40,000 ML) &amp; Self-Delegation
                      </div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-white tabular-nums">
                        {formatMl(pool.pledgeMl, state.mode)}{' '}
                        <span className="text-slate-600">+</span>{' '}
                        <span className="text-sky-400" data-help="self_delegation">
                          {pool.selfDelegation.enabled
                            ? `${pool.selfDelegation.stakedMl.toLocaleString()} ${unit} self`
                            : '0 self (Pure Compound)'}
                        </span>
                      </div>
                    </div>

                    <div className="sm:text-right" data-help="pool_earned_rewards">
                      <div className="text-[11px] text-slate-400">Earned Rewards</div>
                      <div className="mt-0.5 font-mono text-sm font-semibold text-emerald-400 tabular-nums">
                        {formatMl(Number(earnedMl.toFixed(1)), state.mode, 1)}{' '}
                        <span className="text-xs font-normal text-slate-400">
                          ({formatUsd(earnedMl * price)})
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 3. Saturation Meter (0% to 100%+ of 600,000 ML Effective Balance Cap) */}
                  <div className="mt-3" data-help="effective_balance_saturation">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-400">
                        Saturation (600,000 ML Effective Balance Cap)
                      </span>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          pool.saturationPct > 100
                            ? 'text-rose-400'
                            : pool.saturationPct >= 85
                              ? 'text-amber-300'
                              : 'text-emerald-400'
                        }`}
                      >
                        {pool.saturationPct.toFixed(1)}%
                        {pool.yieldDilutionPct > 0
                          ? ` · -${pool.yieldDilutionPct.toFixed(1)}% yield dilution`
                          : ''}
                      </span>
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${satColor}`}
                        style={{ width: `${satBarWidth}%` }}
                      />
                    </div>
                  </div>

                  {/* 5. Two Clearly Separated Action Buttons: Pause (No Lock) vs Decommission (~10-Day Lock) */}
                  {isCreating && (
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-xs text-sky-300">
                      <span>
                        CreateStakePool broadcast — waiting for 1st Mintlayer block (~2 min) to bind mpool1… &amp; auto-stake self-delegation.
                      </span>
                    </div>
                  )}
                  {isAwaitingColdSign && (
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/30 pt-3">
                      <span className="text-xs text-amber-200">
                        Unsigned Cold Decommission request ready — sign with your phone&rsquo;s Cold Decommission Vault.
                      </span>
                      <button
                        type="button"
                        onClick={() => onNavigateTab('vault')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-amber-500"
                      >
                        <span>Open Vault &amp; Scan Cold QR</span>
                      </button>
                    </div>
                  )}
                  {!isDecommissioningOrDone && (
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          data-help="maintenance_pause"
                          disabled={Boolean(busyPoolIds[pool.id])}
                          title={
                            isMainnet
                              ? 'Live Mainnet staking_stop / staking_start applies fleet-wide to all pools on Account 0 (requires confirmation).'
                              : undefined
                          }
                          onClick={() =>
                            requestPoolAction(pool, isPaused ? 'resume_staking' : 'pause_maintenance')
                          }
                          className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 whitespace-nowrap transition-colors hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {busyPoolIds[pool.id] ? (
                            <span>Working...</span>
                          ) : isPaused ? (
                            <>
                              <Play className="h-3.5 w-3.5" />
                              <span>
                                {isMainnet ? 'Resume Fleet (Acct 0)' : 'Resume Signing'}
                              </span>
                            </>
                          ) : (
                            <>
                              <Pause className="h-3.5 w-3.5" />
                              <span>
                                {isMainnet
                                  ? 'Pause Fleet (Acct 0 · No Lock)'
                                  : 'Pause (No Lock)'}
                              </span>
                            </>
                          )}
                        </button>

                        {pool.selfDelegation.enabled &&
                          (pool.state === 'STAKING_ACTIVE' ||
                            pool.state === 'OVERSATURATED_HOLD') && (
                            <button
                              type="button"
                              disabled={Boolean(busyPoolIds[pool.id])}
                              title={
                                isMainnet
                                  ? 'Broadcasts live Mainnet delegation_withdraw RPC (requires confirmation)'
                                  : 'Harvest pending self-delegation rewards'
                              }
                              onClick={() => requestPoolAction(pool, 'harvest_now')}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 whitespace-nowrap transition-colors hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <span>Harvest Now</span>
                            </button>
                          )}
                      </div>

                      <button
                        type="button"
                        data-help="decommission_permanent"
                        disabled={Boolean(busyPoolIds[pool.id])}
                        onClick={() => setConfirmDecommissionId(pool.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 whitespace-nowrap transition-colors hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <AlertTriangle className="h-3.5 w-3.5" />
                        <span>Decommission (~10-Day Lock)</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>

        {/* ZONE 2 — Quick Controls & Strategy Panel (Right: 4 Tidy Collapsible Accordions) */}
        <aside className="space-y-3 lg:col-span-5" aria-label="Quick Controls and Strategy Panel">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Quick Controls &amp; Strategy
            </h2>
            <p className="text-xs text-slate-400">
              All core settings grouped cleanly in 4 expandable panels.
            </p>
          </div>

          {/* Accordion 1: Reward Mode & Auto-Grow */}
          <div className="rounded-xl border border-slate-800 bg-[#111827]">
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(openAccordion === 'reward_mode' ? 'profit_targets' : 'reward_mode')
              }
              className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
            >
              <div className="flex items-center gap-2.5">
                <TrendingUp className="h-4 w-4 text-emerald-400" />
                <div>
                  <div className="text-xs font-semibold text-white">
                    1. Reward Mode &amp; Auto-Grow
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {rs.mode === 'sweep_to_wallet'
                      ? `Sweep Mode · >= ${rs.sweepThresholdMl} ${unit}`
                      : `Hold & Grow · Launch ${rs.customLaunchThresholdMl.toLocaleString()} ${unit} · Cap ${rs.maxPoolCap}`}
                  </div>
                </div>
              </div>
              {openAccordion === 'reward_mode' ? (
                <ChevronUp className="h-4 w-4 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-slate-400" />
              )}
            </button>

            {openAccordion === 'reward_mode' && (
              <div className="space-y-4 border-t border-slate-800 px-4 py-4 text-xs">
                {/* Auto-Adjust Thresholds with ML Price + Live/Cached Price & Sim Price Multiplier */}
                <div className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                  <div
                    data-help="auto_adjust_price_toggle"
                    className="flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-slate-200">
                        Auto-Adjust Thresholds with ML Price
                      </div>
                      <div className="text-[10px] text-slate-400">
                        Recommended — ON · Recalculates USD presets as ML price moves
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({
                          autoAdjustWithPrice: !rs.autoAdjustWithPrice,
                        })
                      }
                      className={`shrink-0 rounded-md border px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                        rs.autoAdjustWithPrice
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-700 bg-[#111827] text-slate-400 hover:text-white'
                      }`}
                    >
                      {rs.autoAdjustWithPrice ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  {/* Active ML Price Strip (Live / Cached Fallback / Manual Input) */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2">
                    <div className="flex items-center gap-1.5 text-[11px]">
                      <span
                        className={`inline-block h-1.5 w-1.5 rounded-full ${
                          rs.priceFeedStatus === 'live'
                            ? 'bg-emerald-400'
                            : rs.priceFeedStatus === 'manual'
                              ? 'bg-sky-400'
                              : 'bg-amber-400'
                        }`}
                      />
                      <span className="text-slate-400">Base ML:</span>
                      <span className="relative inline-flex items-center">
                        <span className="pointer-events-none absolute left-1.5 font-mono text-[11px] text-slate-500">
                          $
                        </span>
                        <input
                          type="number"
                          min={0.0001}
                          step={0.005}
                          value={basePriceText}
                          onFocus={() => {
                            focusedFieldRef.current = 'basePrice';
                          }}
                          onChange={(e) => setBasePriceText(e.target.value)}
                          onBlur={(e) => {
                            focusedFieldRef.current = null;
                            const val = Number(e.target.value);
                            if (Number.isFinite(val) && val >= 0.0001) {
                              void onUpdateRewardStrategy({ baseMlUsdPrice: val });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              const val = Number((e.target as HTMLInputElement).value);
                              if (Number.isFinite(val) && val >= 0.0001) {
                                void onUpdateRewardStrategy({ baseMlUsdPrice: val });
                              }
                            }
                          }}
                          aria-label="Base ML Price in USD"
                          className="w-20 rounded border border-slate-700 bg-[#111827] py-0.5 pr-1.5 pl-4 text-right font-mono text-[11px] text-white focus:border-emerald-500 focus:outline-none"
                        />
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        {rs.priceFeedStatus === 'live'
                          ? 'Live'
                          : rs.priceFeedStatus === 'manual'
                            ? 'Manual'
                            : 'Cached'}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleRefreshPriceClick()}
                      disabled={refreshingPrice}
                      className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#111827] px-2 py-0.5 font-mono text-[10px] text-slate-300 transition-colors hover:border-slate-600 hover:text-white disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-2.5 w-2.5 ${refreshingPrice ? 'animate-spin' : ''}`}
                      />
                      <span>Refresh Price</span>
                    </button>
                  </div>

                  {/* Simulation-Only: Simulated ML Price Multiplier (1x, 5x, 20x, 100x) */}
                  {state.mode === 'simulation' && (
                    <div
                      data-help="sim_price_multiplier"
                      className="space-y-1.5 border-t border-slate-800/80 pt-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-sky-300">
                          Simulated ML Price Multiplier
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-white tabular-nums">
                          {simMultDraft}x{' '}
                          <span className="font-normal text-slate-400">
                            ($
                            {rs.baseMlUsdPrice * simMultDraft < 0.05
                              ? (rs.baseMlUsdPrice * simMultDraft).toFixed(5)
                              : (rs.baseMlUsdPrice * simMultDraft).toFixed(3)}{' '}
                            / ML)
                          </span>
                        </span>
                      </div>
                      <div className="grid grid-cols-4 gap-1.5">
                        {[1, 5, 20, 100].map((mult) => (
                          <button
                            key={mult}
                            type="button"
                            onClick={() => {
                              setSimMultDraft(mult);
                              void onUpdateRewardStrategy({ simPriceMultiplier: mult });
                            }}
                            className={`rounded-md border py-1 font-mono text-[11px] font-semibold transition-colors ${
                              rs.simPriceMultiplier === mult
                                ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                                : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                            }`}
                          >
                            {mult}x
                          </button>
                        ))}
                      </div>
                      <input
                        type="range"
                        min={1}
                        max={100}
                        step={1}
                        value={Math.min(100, Math.max(1, simMultDraft))}
                        onChange={(e) => setSimMultDraft(Number(e.target.value))}
                        onMouseUp={(e) =>
                          void onUpdateRewardStrategy({
                            simPriceMultiplier: Number((e.currentTarget as HTMLInputElement).value),
                          })
                        }
                        onTouchEnd={(e) =>
                          void onUpdateRewardStrategy({
                            simPriceMultiplier: Number((e.currentTarget as HTMLInputElement).value),
                          })
                        }
                        onKeyUp={(e) =>
                          void onUpdateRewardStrategy({
                            simPriceMultiplier: Number((e.currentTarget as HTMLInputElement).value),
                          })
                        }
                        className="w-full"
                      />
                    </div>
                  )}
                </div>

                {/* New Pool Launch Threshold (Fixed 40,000 ML Pledge + Price-Aware Self-Delegation, No Upper Cap) */}
                <div
                  data-help="custom_launch_threshold"
                  className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium text-slate-200">New Pool Launch Threshold</span>
                    <div className="font-mono tabular-nums">
                      <span className="font-semibold text-emerald-400">
                        {currentLaunchTotalMlNum.toLocaleString()} {unit}
                      </span>{' '}
                      <span className="text-[11px] text-slate-400">
                        (≈ {formatUsd(currentLaunchTotalMlNum * price)})
                      </span>
                    </div>
                  </div>

                  {/* Price-Adaptive Launch Smart Presets */}
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ launchPreset: 'fastest_25_usd' })
                      }
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.launchPreset === 'fastest_25_usd'
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Fastest</div>
                      <div className="font-mono text-[10px] opacity-85 tabular-nums">
                        40k + ~$25 ({rs.adaptivePresets.launchFastestSelfMl.toLocaleString()})
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ launchPreset: 'balanced_1000_usd' })
                      }
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.launchPreset === 'balanced_1000_usd'
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Balanced</div>
                      <div className="font-mono text-[10px] opacity-85 tabular-nums">
                        40k + ~$1k ({rs.adaptivePresets.launchBalancedSelfMl.toLocaleString()})
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ launchPreset: 'peak_match_40k' })
                      }
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.launchPreset === 'peak_match_40k'
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Peak Match</div>
                      <div className="font-mono text-[10px] opacity-85 tabular-nums">
                        40k + 40k self
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => commitLaunchTotalMl(currentLaunchTotalMlNum)}
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.launchPreset === 'custom'
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Custom</div>
                      <div className="font-mono text-[10px] opacity-85">Any ML / USD</div>
                    </button>
                  </div>

                  {/* Wide-Range Self-Delegation Slider (0 ML to 560,000 ML self; unlimited via typing) */}
                  <div>
                    <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-slate-500">
                      <span>40,025 (0 self)</span>
                      <span>Self-Delegation: {currentLaunchSelfMlNum.toLocaleString()} {unit}</span>
                      <span>600k+ (560k+ self)</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1000}
                      step={1}
                      value={selfMlToSlider(currentLaunchSelfMlNum)}
                      onChange={(e) => {
                        const nextSelf = sliderToSelfMl(Number(e.target.value));
                        const nextTotal = rs.minLaunchThresholdMl + nextSelf;
                        setLaunchFloorNotice(null);
                        setLaunchSelfMlText(String(nextSelf));
                        setLaunchTotalMlText(String(nextTotal));
                        setLaunchTotalUsdText((nextTotal * price).toFixed(2));
                      }}
                      onMouseUp={(e) =>
                        commitLaunchSelfMl(sliderToSelfMl(Number((e.currentTarget as HTMLInputElement).value)))
                      }
                      onTouchEnd={(e) =>
                        commitLaunchSelfMl(sliderToSelfMl(Number((e.currentTarget as HTMLInputElement).value)))
                      }
                      onKeyUp={(e) =>
                        commitLaunchSelfMl(sliderToSelfMl(Number((e.currentTarget as HTMLInputElement).value)))
                      }
                      className="w-full"
                    />
                  </div>

                  {/* Coupled Dual-Unit Inputs: Total ML <-> Total USD + Self-Delegation ML (No Upper Cap) */}
                  <div className="grid grid-cols-3 gap-2">
                    <label className="block">
                      <span className="block font-mono text-[10px] text-slate-400">
                        Total ({unit})
                      </span>
                      <input
                        type="number"
                        min={rs.minLaunchThresholdMl}
                        step="any"
                        value={launchTotalMlText}
                        onFocus={() => {
                          focusedFieldRef.current = 'launchTotalMl';
                        }}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setLaunchTotalMlText(raw);
                          const num = Number(raw);
                          if (Number.isFinite(num) && num >= 0) {
                            setLaunchTotalUsdText((num * price).toFixed(2));
                            setLaunchSelfMlText(
                              String(Math.max(0, Number((num - rs.minLaunchThresholdMl).toFixed(2))))
                            );
                          }
                        }}
                        onBlur={(e) => {
                          focusedFieldRef.current = null;
                          commitLaunchTotalMl(Number(e.target.value));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            commitLaunchTotalMl(Number((e.target as HTMLInputElement).value));
                          }
                        }}
                        aria-label="New Pool Launch Threshold in ML"
                        className="mt-0.5 w-full rounded-md border border-slate-700 bg-[#111827] px-2 py-1 text-right font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                      />
                    </label>
                    <label className="block">
                      <span className="block font-mono text-[10px] text-slate-400">
                        Total (USD)
                      </span>
                      <div className="relative mt-0.5">
                        <span className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 font-mono text-xs text-slate-500">
                          $
                        </span>
                        <input
                          type="number"
                          min={0.01}
                          step="any"
                          value={launchTotalUsdText}
                          onFocus={() => {
                            focusedFieldRef.current = 'launchTotalUsd';
                          }}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setLaunchTotalUsdText(raw);
                            const usd = Number(raw);
                            if (Number.isFinite(usd) && usd > 0) {
                              const ml = roundDisplayMl(usd / Math.max(0.0001, price), rs.minLaunchThresholdMl);
                              setLaunchTotalMlText(String(ml));
                              setLaunchSelfMlText(
                                String(Math.max(0, Number((ml - rs.minLaunchThresholdMl).toFixed(2))))
                              );
                            }
                          }}
                          onBlur={(e) => {
                            focusedFieldRef.current = null;
                            commitLaunchTotalUsd(Number(e.target.value));
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              commitLaunchTotalUsd(Number((e.target as HTMLInputElement).value));
                            }
                          }}
                          aria-label="New Pool Launch Threshold in USD"
                          className="w-full rounded-md border border-slate-700 bg-[#111827] py-1 pr-2 pl-5 text-right font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                        />
                      </div>
                    </label>
                    <label className="block">
                      <span className="block font-mono text-[10px] text-slate-400">
                        Self-Delg ({unit})
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={launchSelfMlText}
                        onFocus={() => {
                          focusedFieldRef.current = 'launchSelfMl';
                        }}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setLaunchSelfMlText(raw);
                          const selfVal = Number(raw);
                          if (Number.isFinite(selfVal) && selfVal >= 0) {
                            const total = Number((rs.minLaunchThresholdMl + selfVal).toFixed(2));
                            setLaunchTotalMlText(String(total));
                            setLaunchTotalUsdText((total * price).toFixed(2));
                          }
                        }}
                        onBlur={(e) => {
                          focusedFieldRef.current = null;
                          commitLaunchSelfMl(Number(e.target.value));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            commitLaunchSelfMl(Number((e.target as HTMLInputElement).value));
                          }
                        }}
                        aria-label="Launch Self-Delegation in ML"
                        className="mt-0.5 w-full rounded-md border border-slate-700 bg-[#111827] px-2 py-1 text-right font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                      />
                    </label>
                  </div>

                  <div className="font-mono text-[10px] text-slate-500">
                    Fixed Protocol Floor: 40,000 {unit} pledge + {state.vault.feeBufferPerPoolMl} fee · Self-delegation: 0 to unlimited (1+ rec.)
                  </div>
                  <div className="text-[11px] text-slate-400">{rs.launchPlanSummary}</div>
                  {launchFloorNotice && (
                    <div className="text-[11px] text-amber-300">{launchFloorNotice}</div>
                  )}
                </div>

                {/* Launch Behavior Toggle: Auto-Launch vs Notify & Hold */}
                <div data-help="launch_behavior_toggle" className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-slate-300">When Threshold Is Reached</span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {rs.launchBehavior === 'auto_launch' ? 'Hands-Off' : 'Manual Go'}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ launchBehavior: 'auto_launch' })
                      }
                      className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        rs.launchBehavior === 'auto_launch'
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                          : 'border-slate-800 bg-[#0b1120] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[11px] font-semibold">Auto-Launch</div>
                      <div className="mt-0.5 text-[10px] opacity-80">
                        Deploy automatically 24/7
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ launchBehavior: 'manual_hold' })
                      }
                      className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        rs.launchBehavior === 'manual_hold'
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                          : 'border-slate-800 bg-[#0b1120] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[11px] font-semibold">Notify &amp; Hold</div>
                      <div className="mt-0.5 text-[10px] opacity-80">
                        Hold for my Launch click
                      </div>
                    </button>
                  </div>

                  {rs.mode === 'hold_and_accumulate' &&
                    rs.readyToLaunchPool &&
                    rs.launchBehavior === 'manual_hold' && (
                      <button
                        type="button"
                        data-help="launch_ready_pool_btn"
                        disabled={launchingPool}
                        onClick={handleLaunchReadyClick}
                        className="flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-400/70 bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 shadow-sm shadow-emerald-500/25 transition-colors hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Rocket className="h-3.5 w-3.5" />
                        <span>
                          {launchingPool
                            ? 'Launching...'
                            : `Launch Ready ${rs.readyPoolsCount > 1 ? `Pools (${rs.readyPoolsCount})` : 'Pool'} Now`}
                        </span>
                      </button>
                    )}
                </div>

                {/* Minimum Harvest Threshold (Dual-Unit ML & USD Coupled Inputs, USD-Anchored Presets, No Upper Cap) */}
                <div
                  data-help="reward_harvest_threshold"
                  className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium text-slate-200">Minimum Harvest Threshold</span>
                    <div className="font-mono tabular-nums">
                      <span className="font-semibold text-sky-300">
                        {currentHarvestMlNum.toLocaleString()} {unit}
                      </span>{' '}
                      <span className="text-[11px] text-slate-400">
                        (≈ {formatUsd(currentHarvestMlNum * price)})
                      </span>
                    </div>
                  </div>

                  {/* USD-Anchored Smart Presets */}
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ harvestPreset: 'frequent_25_usd' })
                      }
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.harvestPreset === 'frequent_25_usd'
                          ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Frequent (~$25)</div>
                      <div className="font-mono text-[10px] opacity-85 tabular-nums">
                        {rs.adaptivePresets.harvestFrequentMl.toLocaleString()} {unit}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ harvestPreset: 'balanced_100_usd' })
                      }
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.harvestPreset === 'balanced_100_usd'
                          ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Balanced (~$100)</div>
                      <div className="font-mono text-[10px] opacity-85 tabular-nums">
                        {rs.adaptivePresets.harvestBalancedMl.toLocaleString()} {unit} · Rec
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateRewardStrategy({ harvestPreset: 'batch_500_usd' })
                      }
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.harvestPreset === 'batch_500_usd'
                          ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Batch (~$500)</div>
                      <div className="font-mono text-[10px] opacity-85 tabular-nums">
                        {rs.adaptivePresets.harvestBatchSaverMl.toLocaleString()} {unit}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => commitHarvestMl(currentHarvestMlNum)}
                      className={`rounded-md border px-2 py-1.5 text-left transition-colors ${
                        rs.harvestPreset === 'custom'
                          ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                          : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-white'
                      }`}
                    >
                      <div className="text-[10px] font-semibold">Custom</div>
                      <div className="font-mono text-[10px] opacity-85">Any ML / USD</div>
                    </button>
                  </div>

                  {/* Wide-Range Slider (1 ML to 100,000 ML; unlimited via direct typing) */}
                  <div>
                    <div className="mb-1 flex items-center justify-between font-mono text-[10px] text-slate-500">
                      <span>1 {unit}</span>
                      <span>Est. Fee: {harvestFeePct}% (&lt;1% safe)</span>
                      <span>100,000+ {unit}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1000}
                      step={1}
                      value={harvestMlToSlider(currentHarvestMlNum)}
                      onChange={(e) => {
                        const nextMl = sliderToHarvestMl(Number(e.target.value));
                        setHarvestMlText(String(nextMl));
                        setHarvestUsdText((nextMl * price).toFixed(2));
                      }}
                      onMouseUp={(e) =>
                        commitHarvestMl(sliderToHarvestMl(Number((e.currentTarget as HTMLInputElement).value)))
                      }
                      onTouchEnd={(e) =>
                        commitHarvestMl(sliderToHarvestMl(Number((e.currentTarget as HTMLInputElement).value)))
                      }
                      onKeyUp={(e) =>
                        commitHarvestMl(sliderToHarvestMl(Number((e.currentTarget as HTMLInputElement).value)))
                      }
                      className="w-full"
                    />
                  </div>

                  {/* Coupled Dual-Unit Inputs: Harvest ML <-> Harvest USD (No Upper Cap) */}
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="block font-mono text-[10px] text-slate-400">
                        Harvest Amount ({unit})
                      </span>
                      <input
                        type="number"
                        min={1}
                        step="any"
                        value={harvestMlText}
                        onFocus={() => {
                          focusedFieldRef.current = 'harvestMl';
                        }}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setHarvestMlText(raw);
                          const ml = Number(raw);
                          if (Number.isFinite(ml) && ml > 0) {
                            setHarvestUsdText((ml * price).toFixed(2));
                          }
                        }}
                        onBlur={(e) => {
                          focusedFieldRef.current = null;
                          commitHarvestMl(Number(e.target.value));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            commitHarvestMl(Number((e.target as HTMLInputElement).value));
                          }
                        }}
                        aria-label="Minimum Harvest Threshold in ML"
                        className="mt-0.5 w-full rounded-md border border-slate-700 bg-[#111827] px-2.5 py-1 text-right font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                    </label>
                    <label className="block">
                      <span className="block font-mono text-[10px] text-slate-400">
                        Harvest Value (USD)
                      </span>
                      <div className="relative mt-0.5">
                        <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-xs text-slate-500">
                          $
                        </span>
                        <input
                          type="number"
                          min={0.01}
                          step="any"
                          value={harvestUsdText}
                          onFocus={() => {
                            focusedFieldRef.current = 'harvestUsd';
                          }}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setHarvestUsdText(raw);
                            const usd = Number(raw);
                            if (Number.isFinite(usd) && usd > 0) {
                              setHarvestMlText(
                                String(roundDisplayMl(usd / Math.max(0.0001, price), 1))
                              );
                            }
                          }}
                          onBlur={(e) => {
                            focusedFieldRef.current = null;
                            commitHarvestUsd(Number(e.target.value));
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              commitHarvestUsd(Number((e.target as HTMLInputElement).value));
                            }
                          }}
                          aria-label="Minimum Harvest Threshold in USD"
                          className="w-full rounded-md border border-slate-700 bg-[#111827] py-1 pr-2.5 pl-6 text-right font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                        />
                      </div>
                    </label>
                  </div>

                  <p className="text-[11px] leading-relaxed text-slate-500">
                    Each delegation withdrawal locks for 7,200 blocks (~10 days). USD-anchored batching scales down in ML automatically if ML rises.
                  </p>
                </div>

                {/* Max Pool Cap (1 to 250 shared-daemon pools) */}
                <div data-help="max_pool_cap">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-slate-300">Max Pool Cap (Auto-Grow Limit)</span>
                    <span className="font-mono font-semibold text-white tabular-nums">
                      {capDraft} / {MAX_GLOBAL_FLEET_POOLS} pools
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={MAX_GLOBAL_FLEET_POOLS}
                    value={capDraft}
                    onChange={(e) => setCapDraft(Number(e.target.value))}
                    onMouseUp={(e) =>
                      void onUpdateRewardStrategy({
                        maxPoolCap: Number((e.currentTarget as HTMLInputElement).value),
                      })
                    }
                    onTouchEnd={(e) =>
                      void onUpdateRewardStrategy({
                        maxPoolCap: Number((e.currentTarget as HTMLInputElement).value),
                      })
                    }
                    onKeyUp={(e) =>
                      void onUpdateRewardStrategy({
                        maxPoolCap: Number((e.currentTarget as HTMLInputElement).value),
                      })
                    }
                    className="w-full"
                  />
                  <div className="mt-1 flex justify-between font-mono text-[11px] text-slate-500">
                    <span>1 pool</span>
                    <span>
                      PC tier cap: {state.resourceGuard.hardwareLimit.maxSafePools} · Sweep at {capDraft}
                    </span>
                    <span>{MAX_GLOBAL_FLEET_POOLS}</span>
                  </div>
                </div>

                {/* Sweep Mode Payout Threshold */}
                <div
                  className="flex items-center justify-between gap-3 border-t border-slate-800/80 pt-3"
                  data-help="payout_threshold"
                >
                  <div>
                    <div className="text-slate-300">Sweep Mode Payout Threshold ({unit})</div>
                    <div className="text-[11px] text-slate-500">
                      Used when Sweep Mode sends rewards directly to your Main Wallet.
                    </div>
                  </div>
                  <input
                    type="number"
                    min={0.5}
                    step="any"
                    value={sweepThresholdDraft}
                    onFocus={() => {
                      focusedFieldRef.current = 'sweepThreshold';
                    }}
                    onChange={(e) => setSweepThresholdDraft(Number(e.target.value))}
                    onBlur={(e) => {
                      focusedFieldRef.current = null;
                      const val = Number(e.target.value);
                      if (Number.isFinite(val) && val >= 0.5) {
                        void onUpdateRewardStrategy({ sweepThresholdMl: val });
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        const val = Number((e.target as HTMLInputElement).value);
                        if (Number.isFinite(val) && val >= 0.5) {
                          void onUpdateRewardStrategy({ sweepThresholdMl: val });
                        }
                      }
                    }}
                    className="w-24 rounded-md border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 text-right font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Accordion 2: Profit Targets & Optimizer */}
          <div className="rounded-xl border border-slate-800 bg-[#111827]">
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(
                  openAccordion === 'profit_targets' ? 'oversaturation' : 'profit_targets'
                )
              }
              className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
            >
              <div className="flex items-center gap-2.5">
                <SlidersHorizontal className="h-4 w-4 text-sky-400" />
                <div>
                  <div className="text-xs font-semibold text-white">
                    2. Profit Targets &amp; Optimizer
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {cfg.defaultCostPerBlockMl} ML/block · {cfg.defaultMarginRatioPct}% margin · Target{' '}
                    {cfg.targetMonthlyProfitMl.toLocaleString()} {unit}/mo
                  </div>
                </div>
              </div>
              {openAccordion === 'profit_targets' ? (
                <ChevronUp className="h-4 w-4 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-slate-400" />
              )}
            </button>

            {openAccordion === 'profit_targets' && (
              <div className="space-y-4 border-t border-slate-800 px-4 py-4 text-xs">
                <div data-help="profit_target_goal">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-slate-300">Monthly Profit Goal ({unit})</span>
                    <span className="font-mono text-emerald-400 tabular-nums">
                      ≈ {formatUsd(targetMonthlyInput * price)} / mo
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="number"
                      min={100}
                      step={250}
                      value={targetMonthlyInput}
                      onFocus={() => {
                        focusedFieldRef.current = 'targetMonthly';
                      }}
                      onBlur={() => {
                        focusedFieldRef.current = null;
                      }}
                      onChange={(e) => setTargetMonthlyInput(Math.max(0, Number(e.target.value) || 0))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const nextVal = Math.max(0, Number((e.target as HTMLInputElement).value) || 0);
                          void onUpdateGlobalConfig({
                            targetMonthlyProfitMl: nextVal,
                            targetMonthlyProfitUsd: Number((nextVal * price).toFixed(2)),
                          });
                        }
                      }}
                      className="w-full rounded-md border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        void onUpdateGlobalConfig({
                          targetMonthlyProfitMl: targetMonthlyInput,
                          targetMonthlyProfitUsd: Number((targetMonthlyInput * price).toFixed(2)),
                        })
                      }
                      className="shrink-0 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 font-medium text-white hover:bg-slate-700"
                    >
                      Save
                    </button>
                  </div>
                </div>

                {/* 1-Click Fair Market vs Recommended Optimal Presets */}
                <div className="space-y-2">
                  <div className="text-[11px] text-slate-400">1-Click Fee Presets:</div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-help="preset_fair_market"
                      onClick={() => void onApplyFairMarketPreset()}
                      className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 text-left transition-colors hover:border-slate-500"
                    >
                      <div className="font-semibold text-white">Fair Market</div>
                      <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                        {state.benchmark.fairMarket.medianCostPerBlockMl} ML ·{' '}
                        {state.benchmark.fairMarket.medianMarginRatioPct}% margin
                      </div>
                    </button>
                    <button
                      type="button"
                      data-help="preset_optimal"
                      onClick={() => void onApplyOptimalPreset()}
                      className="rounded-lg border border-emerald-500/45 bg-emerald-500/10 px-3 py-2 text-left transition-colors hover:bg-emerald-500/20"
                    >
                      <div className="font-semibold text-emerald-300">Recommended Optimal</div>
                      <div className="mt-0.5 font-mono text-[10px] text-emerald-200/80">
                        {state.benchmark.recommendedOptimal.costPerBlockMl} ML ·{' '}
                        {state.benchmark.recommendedOptimal.marginRatioPct}% margin
                      </div>
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onNavigateTab('optimizer')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 hover:text-sky-300"
                >
                  <span>Open full Profit &amp; Yield Curve Calculator</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Accordion 3: Oversaturation Rule */}
          <div className="rounded-xl border border-slate-800 bg-[#111827]">
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(
                  openAccordion === 'oversaturation' ? 'wallets_guard' : 'oversaturation'
                )
              }
              className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
            >
              <div className="flex items-center gap-2.5">
                <Activity className="h-4 w-4 text-amber-400" />
                <div>
                  <div className="text-xs font-semibold text-white">3. Oversaturation Rule</div>
                  <div className="font-mono text-[11px] text-slate-400">
                    Trigger at {cfg.defaultOversaturationThresholdPct}% · Hold{' '}
                    {cfg.defaultHoldPolicy.type === 'indefinite'
                      ? 'Indefinite'
                      : `${cfg.defaultHoldPolicy.days}d`}
                  </div>
                </div>
              </div>
              {openAccordion === 'oversaturation' ? (
                <ChevronUp className="h-4 w-4 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-slate-400" />
              )}
            </button>

            {openAccordion === 'oversaturation' && (
              <div className="space-y-4 border-t border-slate-800 px-4 py-4 text-xs">
                <div data-help="oversaturation_threshold">
                  <div className="mb-1.5 text-slate-300">
                    <NoviceTerm
                      termKey="oversaturation"
                      label="Oversaturation Trigger Threshold"
                      noviceMode={noviceMode}
                    />
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {[100, 105, 115, 125].map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() =>
                          void onUpdateGlobalConfig({ defaultOversaturationThresholdPct: pct })
                        }
                        className={`rounded-md border py-1.5 font-mono text-xs font-semibold transition-colors ${
                          cfg.defaultOversaturationThresholdPct === pct
                            ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                            : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:text-white'
                        }`}
                      >
                        {pct}%
                      </button>
                    ))}
                  </div>
                </div>

                <div data-help="oversaturation_hold_timer">
                  <div className="mb-1.5 text-slate-300">Grace Hold Timer (Before Decommission)</div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {(
                      [
                        [{ type: 'days', days: 1 }, '1d'],
                        [{ type: 'days', days: 3 }, '3d'],
                        [{ type: 'days', days: 7 }, '7d'],
                        [{ type: 'days', days: 14 }, '14d'],
                        [{ type: 'indefinite' }, 'Indef'],
                      ] as Array<[HoldDurationOption, string]>
                    ).map(([opt, label]) => {
                      const active =
                        opt.type === 'indefinite'
                          ? cfg.defaultHoldPolicy.type === 'indefinite'
                          : cfg.defaultHoldPolicy.type === 'days' &&
                            cfg.defaultHoldPolicy.days === opt.days;
                      return (
                        <button
                          key={label}
                          type="button"
                          onClick={() => handleGlobalHoldSelect(opt)}
                          className={`rounded-md border py-1.5 font-mono text-xs font-semibold transition-colors ${
                            active
                              ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                              : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-400">
                    If saturation drops back below threshold before the grace timer expires, the timer resets automatically.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => onNavigateTab('oversaturation')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 hover:text-sky-300"
                >
                  <span>Customize per-pool hold timers</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* Accordion 4: Wallets, Keys & PC/VPN Guard */}
          <div className="rounded-xl border border-slate-800 bg-[#111827]">
            <button
              type="button"
              onClick={() =>
                setOpenAccordion(openAccordion === 'wallets_guard' ? 'reward_mode' : 'wallets_guard')
              }
              className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
            >
              <div className="flex items-center gap-2.5">
                <Shield
                  className={`h-4 w-4 ${
                    vpnMeta.severity === 'red' ||
                    exposedRpcSockets.length > 0 ||
                    binaryIntegrity?.status === 'mismatch' ||
                    ssdSmartForecast?.status === 'critical'
                      ? 'text-rose-400'
                      : vpnMeta.severity === 'green' &&
                          state.watchdogStatus.pcWatchdogState === 'protected' &&
                          ssdSmartForecast?.status !== 'warn' &&
                          exposedBackupFiles.length === 0
                        ? 'text-emerald-400'
                        : 'text-amber-400'
                  }`}
                />
                <div>
                  <div className="text-xs font-semibold text-white">
                    4. Wallets, Keys &amp; PC/VPN Guard
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {state.vault.spotCheckVerified ? 'Backup Verified' : 'Backup Needed'} ·{' '}
                    <span className={vpnMeta.toneClass}>{vpnMeta.label}</span>
                  </div>
                </div>
              </div>
              {openAccordion === 'wallets_guard' ? (
                <ChevronUp className="h-4 w-4 text-slate-400" />
              ) : (
                <ChevronDown className="h-4 w-4 text-slate-400" />
              )}
            </button>

            {openAccordion === 'wallets_guard' && (
              <div className="space-y-3.5 border-t border-slate-800 px-4 py-4 text-xs">
                {/* Main Wallet & Cold Decommission Quick Copy */}
                <div className="space-y-2">
                  <div
                    data-help="main_wallet_address"
                    className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-[11px] text-slate-400">Main Wallet (Sweep Destination)</div>
                      <div
                        className={`truncate font-mono text-xs ${
                          hasMainAddr ? 'text-sky-300' : 'text-amber-300'
                        }`}
                      >
                        {shortMainAddr}
                      </div>
                    </div>
                    {hasMainAddr ? (
                      <button
                        type="button"
                        onClick={() => void copyAddress('main', state.vault.mainWalletDepositAddress)}
                        className="ml-2 inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:text-white"
                      >
                        {copiedAddr === 'main' ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedAddr === 'main' ? 'Copied' : 'Copy'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onNavigateTab('vault')}
                        className="ml-2 inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20"
                      >
                        Set Yours
                      </button>
                    )}
                  </div>

                  <div
                    data-help="cold_decommission_address"
                    className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-[11px] text-slate-400">Cold Decommission Address</div>
                      <div className="truncate font-mono text-xs text-amber-300">{shortColdAddr}</div>
                    </div>
                    {hasColdAddr ? (
                      <button
                        type="button"
                        onClick={() => void copyAddress('cold', state.vault.coldDecommissionAddress)}
                        className="ml-2 inline-flex shrink-0 items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:text-white"
                      >
                        {copiedAddr === 'cold' ? (
                          <Check className="h-3 w-3 text-emerald-400" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedAddr === 'cold' ? 'Copied' : 'Copy'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onNavigateTab('vault')}
                        className="ml-2 inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20"
                      >
                        Set Yours
                      </button>
                    )}
                  </div>
                  {copyError && (
                    <div
                      role="alert"
                      className="rounded-lg border border-rose-500/45 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300"
                    >
                      {copyError}
                    </div>
                  )}
                </div>

                {/* .mlvault Key Backup Check */}
                <div
                  data-help="mlvault_export"
                  className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2.5"
                >
                  <div className="flex items-center gap-2">
                    <KeyRound
                      className={`h-4 w-4 ${
                        state.vault.spotCheckVerified ? 'text-emerald-400' : 'text-amber-400'
                      }`}
                    />
                    <div>
                      <div className="font-semibold text-white">
                        {state.vault.spotCheckVerified
                          ? '.mlvault Backup Verified'
                          : 'Export .mlvault Key Backup'}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {state.vault.spotCheckVerified
                          ? '2-Word spot-check passed'
                          : 'Required before Live Mainnet'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigateTab('vault')}
                    className="rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
                  >
                    Open Vault
                  </button>
                </div>

                {/* Live Honest PC & VPN Protection Posture */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px]">
                  <span className="text-slate-400">Live Guard Posture</span>
                  <div className="flex flex-wrap items-center gap-2 font-mono font-semibold">
                    <span className={pcGuardMeta.toneClass}>{pcGuardMeta.label}</span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span className={vpnMeta.toneClass}>{vpnMeta.label}</span>
                  </div>
                </div>

                {/* Quick Windows Reboot, VPN Drop Guard (Any VPN) & 3D Eco Toggles */}
                <div className="space-y-2 border-t border-slate-800 pt-2.5">
                  <label
                    data-help="auto_resume_reboot"
                    className="flex cursor-pointer items-center justify-between gap-2"
                  >
                    <span className="text-slate-300">
                      Windows Reboot Auto-Resume
                      {isMainnet && state.watchdogConfig.autoResumeAfterReboot && (
                        <span className="ml-1.5 font-mono text-[10px] text-slate-500">
                          (confirm to disable)
                        </span>
                      )}
                    </span>
                    <input
                      type="checkbox"
                      disabled={guardToggleBusy !== null}
                      checked={state.watchdogConfig.autoResumeAfterReboot}
                      onChange={() =>
                        handleRequestWatchdogToggle(
                          'autoResumeAfterReboot',
                          state.watchdogConfig.autoResumeAfterReboot
                        )
                      }
                      className="rounded border-slate-600 bg-slate-900 disabled:opacity-50"
                    />
                  </label>
                  <label
                    data-help="vpn_drop_guard"
                    className="flex cursor-pointer items-center justify-between gap-2"
                  >
                    <span className="text-slate-300">
                      VPN Drop Guard (Any VPN · 127.0.0.1)
                      {isMainnet && vpnDropGuardEnabled && (
                        <span className="ml-1.5 font-mono text-[10px] text-slate-500">
                          (confirm to disable)
                        </span>
                      )}
                    </span>
                    <input
                      type="checkbox"
                      disabled={guardToggleBusy !== null}
                      checked={vpnDropGuardEnabled}
                      onChange={() =>
                        handleRequestWatchdogToggle('vpnDropGuard', vpnDropGuardEnabled)
                      }
                      className="rounded border-slate-600 bg-slate-900 disabled:opacity-50"
                    />
                  </label>
                  <label
                    data-help="eco_3d_mode"
                    className="flex cursor-pointer items-center justify-between gap-2"
                  >
                    <span className="inline-flex items-center gap-1.5 text-slate-300">
                      <Leaf className="h-3.5 w-3.5 text-emerald-400" />
                      <span>3D HUD Eco / Low-Power Mode</span>
                    </span>
                    <input
                      type="checkbox"
                      disabled={guardToggleBusy !== null}
                      checked={state.resourceGuard.config.ecoModeEnabled}
                      onChange={() => void handleToggleEcoMode()}
                      className="rounded border-slate-600 bg-slate-900 disabled:opacity-50"
                    />
                  </label>
                </div>

                <button
                  type="button"
                  onClick={() => onNavigateTab('protection')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 hover:text-sky-300"
                >
                  <span>Open full PC Resource Guard &amp; Update Monitor</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* ZONE 3 — Plain-English Activity Feed (Collapsible Bottom Drawer) */}
      <section className="rounded-xl border border-slate-800 bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <button
            type="button"
            onClick={() => setFeedOpen((v) => !v)}
            className="flex items-center gap-2.5 text-left"
          >
            {feedOpen ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronUp className="h-4 w-4 text-slate-400" />
            )}
            <div>
              <h2 className="font-display text-sm font-semibold text-white">
                Plain-English Activity Feed
              </h2>
              <p className="text-[11px] text-slate-400">
                Chronological summary of rewards, Auto-Grow progress, sweeps, and safety actions (technical RPC details hidden unless expanded).
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigateTab('audit')}
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 whitespace-nowrap hover:text-sky-300"
          >
            <span>Full Audit &amp; Unbonding Logs</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {feedOpen && (
          <div className="max-h-72 divide-y divide-slate-800/80 overflow-y-auto border-t border-slate-800">
            {recentLogs.length === 0 ? (
              <div className="px-5 py-6 text-center text-xs text-slate-400">
                Waiting for the next block cycle…
              </div>
            ) : (
              recentLogs.map((entry) => {
                const isExpanded = Boolean(expandedLogIds[entry.id]);
                const toneText =
                  entry.severity === 'critical'
                    ? 'text-rose-400'
                    : entry.severity === 'warning'
                      ? 'text-amber-300'
                      : entry.severity === 'success'
                        ? 'text-emerald-400'
                        : 'text-sky-400';

                return (
                  <div key={entry.id} className="px-5 py-3 text-xs">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                            {new Date(entry.timestamp).toLocaleTimeString()}
                          </span>
                          <span className="text-slate-700" aria-hidden="true">
                            ·
                          </span>
                          <span className={`font-medium ${toneText}`}>
                            {entry.category === 'harvest'
                              ? 'Rewards'
                              : entry.category === 'oversaturation'
                                ? 'Oversaturation'
                                : entry.category === 'watchdog'
                                  ? 'PC / VPN Guard'
                                  : entry.category === 'security'
                                    ? 'Security'
                                    : 'Fleet'}
                          </span>
                          <span className="text-slate-700" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-medium text-slate-100">{entry.summary}</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => toggleLogDetail(entry.id)}
                        className="shrink-0 font-mono text-[11px] text-slate-400 hover:text-slate-200"
                      >
                        {isExpanded ? 'Hide details' : 'Technical details'}
                      </button>
                    </div>

                    {isExpanded && (
                      <div className="mt-2 rounded-md border border-slate-800 bg-[#0b1120] px-3 py-2 font-mono text-[11px] text-slate-400 break-all">
                        <div>
                          Block #{entry.simBlockHeight.toLocaleString()}
                          {entry.rpcMethod ? ` · RPC: ${entry.rpcMethod}` : ''}
                        </div>
                        <div className="mt-1 text-slate-300">{entry.detail}</div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>
      {/* Mainnet Confirmation Modal: Switch to Sweep to Main Wallet */}
      {confirmSweepModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-sky-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Wallet className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
              <div className="space-y-2">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Sweep to Main Wallet (Live Mainnet)
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  Switching to <strong className="text-sky-300">Sweep to Main Wallet</strong> on
                  Live Mainnet routes future harvested self-delegation rewards above the payout
                  threshold directly to your Main Wallet address without draining existing staged
                  pool capital.
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Destination (Main Wallet)</span>
                    <span className="font-mono text-sky-300">
                      {formatAddressPreviewEnds(state.vault.mainWalletDepositAddress || '')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Current Spendable Balance</span>
                    <span className="font-mono font-semibold text-white">
                      {formatMl(state.vault.stagingVaultBalanceMl, 'mainnet', 2)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Sweep Payout Threshold</span>
                    <span className="font-mono text-slate-200">&gt;= {rs.sweepThresholdMl} ML</span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={strategyBusy}
                onClick={() => setConfirmSweepModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={strategyBusy}
                onClick={() => void confirmMainnetSweepMode()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
              >
                {strategyBusy ? 'Switching…' : 'Confirm Switch to Sweep Mode'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mainnet Confirmation Modal: Launch Ready Pool(s) */}
      {confirmLaunchReadyOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-emerald-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div className="space-y-2">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Live Mainnet Launch ({rs.readyPoolsCount}{' '}
                  {rs.readyPoolsCount === 1 ? 'Pool' : 'Pools'})
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  This broadcasts real on-chain <span className="font-mono">staking_create_pool</span>{' '}
                  transaction(s) on Mintlayer Mainnet. Pool pledge funds lock until permanent
                  decommission (<strong className="text-rose-300">7,200 blocks / ~10 days</strong>).
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Pools to Launch</span>
                    <span className="font-mono font-semibold text-white">{rs.readyPoolsCount}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Per-Pool Target (Pledge + Self-Delg + Fee)</span>
                    <span className="font-mono font-semibold text-emerald-300">
                      {rs.customLaunchThresholdMl.toLocaleString()} ML
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Fixed Fees (Immutable)</span>
                    <span className="font-mono text-slate-200">
                      {cfg.defaultCostPerBlockMl} ML/blk · {cfg.defaultMarginRatioPct}% margin
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Cold Decommission Address</span>
                    <span className="font-mono text-amber-300">
                      {formatAddressPreviewEnds(state.vault.coldDecommissionAddress || '')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={launchingPool}
                onClick={() => setConfirmLaunchReadyOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={launchingPool}
                onClick={() => void runLaunchReady()}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {launchingPool ? 'Broadcasting…' : 'Confirm & Launch on Mainnet'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mainnet Confirmation Modal: Live RPC Pool Action (Pause Fleet / Resume Fleet / Harvest Now) */}
      {confirmLivePoolAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  {confirmLivePoolAction.action === 'harvest_now'
                    ? `Confirm Live Mainnet Harvest — ${confirmLivePoolAction.pool.label}`
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'Confirm Live Mainnet Pause Fleet (Account 0)'
                      : 'Confirm Live Mainnet Resume Fleet (Account 0)'}
                </h3>
                <p className="leading-relaxed">
                  {confirmLivePoolAction.action === 'harvest_now' ? (
                    <>
                      This broadcasts a live Mainnet{' '}
                      <span className="font-mono text-sky-300">delegation_withdraw</span> RPC
                      transaction from your local <span className="font-mono">wallet-rpc-daemon</span>.
                      Withdrawn rewards enter Mintlayer&rsquo;s mandatory{' '}
                      <strong className="text-amber-300">7,200-block (~10-day)</strong> maturity lock
                      before becoming spendable in your Main Wallet.
                    </>
                  ) : confirmLivePoolAction.action === 'pause_maintenance' ? (
                    <>
                      This executes <span className="font-mono text-sky-300">staking_stop</span> on
                      your live Mainnet <span className="font-mono">wallet-rpc-daemon</span>. It
                      halts block signing across <strong className="text-amber-300">all Account 0 pools</strong>{' '}
                      until resumed (no 7,200-block lockup; active delegations remain untouched).
                    </>
                  ) : (
                    <>
                      This executes <span className="font-mono text-emerald-300">staking_start</span>{' '}
                      on your live Mainnet <span className="font-mono">wallet-rpc-daemon</span>,
                      resuming live PoS block signing across all Account 0 staking pools.
                    </>
                  )}
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Operating Mode</span>
                    <span className="font-semibold text-amber-300">LIVE MAINNET RPC</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Target Action / RPC</span>
                    <span className="text-white">
                      {confirmLivePoolAction.action === 'harvest_now'
                        ? 'Harvest Now (delegation_withdraw)'
                        : confirmLivePoolAction.action === 'pause_maintenance'
                          ? 'Pause Fleet (staking_stop)'
                          : 'Resume Fleet (staking_start)'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Target Scope</span>
                    <span className="text-slate-200">
                      {confirmLivePoolAction.action === 'harvest_now'
                        ? `${confirmLivePoolAction.pool.label} (${confirmLivePoolAction.pool.poolAddress.slice(0, 14)}…)`
                        : `Account 0 Fleet (${activePools.length} pool${activePools.length === 1 ? '' : 's'})`}
                    </span>
                  </div>
                  {confirmLivePoolAction.action === 'harvest_now' && (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">Pending Self-Delegation Rewards</span>
                        <span className="font-semibold text-emerald-300">
                          {formatMl(confirmLivePoolAction.pool.selfDelegation.pendingRewardsMl, 'mainnet', 3)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-400">Destination (Main Wallet)</span>
                        <span className="text-sky-300">
                          {formatAddressPreviewEnds(state.vault.mainWalletDepositAddress || '')}
                        </span>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmLivePoolAction.pool.id])}
                onClick={() => setConfirmLivePoolAction(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmLivePoolAction.pool.id])}
                onClick={async () => {
                  const target = confirmLivePoolAction;
                  await runPoolActionLocked(target.pool.id, target.action);
                  setConfirmLivePoolAction(null);
                }}
                className={`rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 ${
                  confirmLivePoolAction.action === 'harvest_now'
                    ? 'bg-emerald-600 hover:bg-emerald-500'
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'bg-amber-600 hover:bg-amber-500'
                      : 'bg-sky-600 hover:bg-sky-500'
                }`}
              >
                {busyPoolIds[confirmLivePoolAction.pool.id]
                  ? 'Executing RPC…'
                  : confirmLivePoolAction.action === 'harvest_now'
                    ? 'Confirm & Broadcast Harvest'
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'Confirm Pause Fleet'
                      : 'Confirm Resume Fleet'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal: Permanent Pool Decommission (~10-Day Lockup) */}
      {(() => {
        const decommTarget = confirmDecommissionId
          ? state.pools.find((p) => p.id === confirmDecommissionId) ?? null
          : null;
        if (!decommTarget) return null;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
            <div className="w-full max-w-lg rounded-xl border border-rose-500/45 bg-[#111827] p-6 shadow-2xl">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                <div className="space-y-2 text-xs text-slate-300">
                  <h3 className="font-display text-lg font-semibold text-white">
                    Confirm Permanent Decommission — {decommTarget.label}
                  </h3>
                  <p className="leading-relaxed">
                    Decommissioning permanently closes this pool on the Mintlayer blockchain ({isMainnet ? 'Live Mainnet' : 'Simulation'}).
                    Unlike <strong className="text-sky-300">Pause (No Lock)</strong>, this action cannot be undone.
                  </p>
                  <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Operating Mode</span>
                      <span className={isMainnet ? 'font-semibold text-rose-300' : 'text-amber-300'}>
                        {isMainnet ? 'LIVE MAINNET' : 'SIMULATION'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Pool ID</span>
                      <span className="truncate text-slate-200">{decommTarget.poolAddress}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Pledge + Compounded</span>
                      <span className="font-semibold text-white">
                        {formatMl(
                          decommTarget.pledgeMl + decommTarget.compoundedPledgeRewardsMl,
                          state.mode,
                          2
                        )}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Maturity Timelock</span>
                      <span className="font-semibold text-rose-300">7,200 blocks (~10 days)</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Cold Decommission Dest</span>
                      <span className="truncate text-amber-300">
                        {formatAddressPreviewEnds(decommTarget.coldDecommissionAddress || '')}
                      </span>
                    </div>
                  </div>
                  {isMainnet && (
                    <p className="text-[11px] text-amber-200/90">
                      Generates an unsigned Cold Decommission request for your Mintlayer AIO Cold Decommission Vault. Self-delegation sweep is deferred until after Cold signature broadcast.
                    </p>
                  )}
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2.5">
                <button
                  type="button"
                  disabled={Boolean(busyPoolIds[decommTarget.id])}
                  onClick={() => setConfirmDecommissionId(null)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                >
                  Cancel (Keep Pool Active)
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyPoolIds[decommTarget.id])}
                  onClick={async () => {
                    await runPoolActionLocked(decommTarget.id, 'decommission_permanent');
                    setConfirmDecommissionId(null);
                  }}
                  className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
                >
                  {busyPoolIds[decommTarget.id] ? 'Processing…' : 'Confirm Permanent Decommission'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Explicit Confirmed Deploy Mainnet Pool Modal */}
      {deployPoolModalOpen && (() => {
        const reviewed = reviewedDeployParams ?? {
          count: 1,
          pledgeMl: cfg.defaultPledgeMl,
          selfDelegationMl: cfg.defaultSelfDelegationMl,
          costPerBlockMl: cfg.defaultCostPerBlockMl,
          marginRatioPct: cfg.defaultMarginRatioPct,
          coldDecommissionAddress: state.vault.coldDecommissionAddress,
          label: `Pool #${activePools.length + 1}`,
        };
        return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-emerald-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div className="space-y-2">
                <h3 className="font-display text-lg font-semibold text-white">
                  Deploy New Live Mainnet Staking Pool ({reviewed.label})
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  Review the exact immutable parameters before broadcasting{' '}
                  <span className="font-mono">staking_create_pool</span> from Account 0. Your
                  pledge enters Mintlayer&rsquo;s 7,200-block (~10-day) maturity lock whenever
                  decommissioned.
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Pool Label</span>
                    <span className="font-mono font-semibold text-white">{reviewed.label}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Operator Pledge</span>
                    <span className="font-mono font-semibold text-white">
                      {reviewed.pledgeMl.toLocaleString()} ML
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Initial Self-Delegation</span>
                    <span className="font-mono text-sky-300">
                      {reviewed.selfDelegationMl.toLocaleString()} ML
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Cost / Block &amp; Margin (Fixed at Creation)</span>
                    <span className="font-mono text-slate-200">
                      {reviewed.costPerBlockMl} ML · {reviewed.marginRatioPct}%
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Cold Decommission Address</span>
                    <span className="font-mono text-amber-300">
                      {formatAddressPreviewEnds(reviewed.coldDecommissionAddress || '')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-slate-800 pt-1.5">
                    <span className="text-slate-400">Account 0 Confirmed Spendable</span>
                    <span className="font-mono font-semibold text-emerald-300">
                      {state.liveDaemonWallet.confirmedSpendableMl.toLocaleString()} ML
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={deployingPool}
                onClick={() => {
                  setDeployPoolModalOpen(false);
                  setReviewedDeployParams(null);
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deployingPool || !reviewed.coldDecommissionAddress}
                onClick={() => void handleConfirmDeployMainnetPool()}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {deployingPool ? 'Broadcasting Pool…' : 'Confirm & Broadcast Pool'}
              </button>
            </div>
          </div>
        </div>
        );
      })()}
      {/* Explicit Confirmation Modal: Disable PC / VPN Protection on Live Mainnet */}
      {confirmDisableProtection && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Disable {confirmDisableProtection.label} on Live Mainnet?
                </h3>
                <p className="leading-relaxed">{confirmDisableProtection.impact}</p>
                <p className="text-[11px] text-amber-200/90">
                  Live Mainnet protection guards require explicit confirmation before disabling so
                  accidental clicks never leave your staking host unprotected.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={guardToggleBusy !== null}
                onClick={() => setConfirmDisableProtection(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Keep Protection ON
              </button>
              <button
                type="button"
                disabled={guardToggleBusy !== null}
                onClick={() => void runWatchdogToggle(confirmDisableProtection.key, false)}
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
              >
                {guardToggleBusy ? 'Updating…' : 'Confirm Disable'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
