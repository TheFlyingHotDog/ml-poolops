import {
  Activity,
  AlertCircle,
  AlertTriangle,
  BatteryCharging,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  EyeOff,
  FileWarning,
  Globe,
  Laptop,
  Lock,
  Network,
  Power,
  RefreshCw,
  Send,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Wifi,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  acknowledgeWalletSpendCanary,
  api,
  baselineBinaryIntegrityNow,
  checkWalletSpendCanaryNow,
  checkWindowsUpdateGuard,
  downloadTextFile,
  probeVpnGuardNow,
  resumeVpnGuardStaking,
  runVpnLeakDiagnostics,
  sendTestAlert,
  testOutboundProxyNow,
  updateAlertNotifierConfig,
  updateBinaryIntegrityConfig,
  updateHudSecurityConfig,
  updateOutboundProxyConfig,
  updateUpsPowerConfig,
  updateVpnGuardConfig,
  updateWalletSpendCanaryConfig,
  verifyBinaryIntegrityNow,
} from '../lib/api';
import type {
  AlertNotifierProvider,
  BinaryIntegrityEntry,
  BinaryIntegrityStatus,
  BinaryIntegrityStatusLevel,
  HudSecurityConfig,
  HudSecurityRuntimeStatus,
  OrchestratorState,
  OutboundProxyConfig,
  OutboundProxyStatus,
  PcWatchdogState,
  RansomwareCanaryStatusLevel,
  VpnLinkState,
  VpnNetworkGuardConfig,
  WalletRpcAuthMode,
  WalletSpendCanaryState,
  WalletSpendGuardStatusLevel,
  WindowsDeploymentArtifact,
  WireGuardTelemetryStatus,
} from '../shared/types';
import type { DesktopRuntimeStatus } from '../types/electron';
import { ConfigSyncCard } from './ConfigSyncCard';
import { FullStackUpdateCard } from './FullStackUpdateCard';
import { NoviceTerm } from './NoviceTerm';
import { PcResourceGuardCard } from './PcResourceGuardCard';
import { StartupControllerCard } from './StartupControllerCard';
import { StakingSafeguardsCard } from './StakingSafeguardsCard';
import { WindowsDesktopCard } from './WindowsDesktopCard';

interface PcVpnProtectionProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onStateChange: (next: OrchestratorState) => void;
  onUpdateWatchdog: (partial: Partial<OrchestratorState['watchdogConfig']>) => Promise<void>;
  onRedetectConfigSync: () => Promise<void>;
  onSetAuthMode: (mode: WalletRpcAuthMode) => Promise<void>;
  onUpdateFullStackSettings: (partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }) => Promise<void>;
  onCheckAndApplyUpdatesNow: () => Promise<void>;
  onUpdateResourceGuard: (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) => Promise<void>;
}

const ALERT_EVENT_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'vpn_dropped', label: 'VPN Dropped / Split-Tunnel Leak' },
  { id: 'clock_drift', label: 'Clock Drift Exceeded' },
  { id: 'low_disk_brake', label: 'Low Disk Brake (<5 GB / <2 GB)' },
  { id: 'wallet_locked_after_reboot', label: 'Hot Wallet Locked After Reboot' },
  { id: 'power_on_battery', label: 'Battery / UPS Power Loss' },
  { id: 'windows_reboot_pending', label: 'Windows Update Reboot Pending' },
  { id: 'exposed_rpc_socket', label: 'Exposed Non-Loopback RPC Socket' },
  { id: 'thermal_throttling', label: 'Thermal Warning / CPU Throttling' },
  { id: 'unexpected_wallet_spend', label: 'Unexpected Out-of-Band Wallet Spend' },
  { id: 'ransomware_canary_tripped', label: 'Ransomware Canary Tripped' },
  { id: 'ssd_smart_warning', label: 'SSD SMART Wear / Growth Warning' },
  { id: 'binary_integrity_alert', label: 'Runtime Binary Integrity Mismatch' },
  { id: 'backup_exposure_warning', label: 'Cloud-Sync / Downloads Backup Exposure' },
  { id: 'staking_stopped', label: 'Staking Stopped' },
  { id: 'node_lag', label: 'Node Sync Lag / Disconnected' },
];

type MainnetDisableConfirmTarget = {
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  action: () => Promise<void>;
};

const DEFAULT_OUTBOUND_PROXY_STATUS: OutboundProxyStatus = {
  config: {
    enabled: false,
    mode: 'direct',
    host: '127.0.0.1',
    port: 9050,
    applyToIndexer: true,
    applyToReleaseChecks: true,
    failClosedWhenProxyDown: true,
  },
  configuredEndpoint: null,
  lastReachable: null,
  lastLatencyMs: null,
  lastCheckedAt: null,
  lastError: null,
  summary: 'Outbound proxy is disabled (direct HTTPS for indexer & release checks).',
};

const DEFAULT_WALLET_SPEND_CANARY_STATE: WalletSpendCanaryState = {
  config: {
    spendGuardEnabled: true,
    minUnexpectedDropMlt: 50,
    confirmationLagPolls: 2,
    autoLockOnUnexpectedSpend: false,
    canaryEnabled: true,
    autoLockOnCanaryTrip: false,
  },
  spendGuard: {
    enabled: true,
    status: 'uninitialized',
    lastObservedSpendableMlt: null,
    baselineSpendableMlt: null,
    lastUnexpectedDropMlt: null,
    consecutiveUnexpectedPolls: 0,
    knownPendingOutboundMlt: 0,
    autoLockTriggered: false,
    lastAlertAt: null,
    lastCheckedAt: null,
    summary: 'Waiting for Live Mainnet spendable balance baseline.',
  },
  ransomwareCanary: {
    enabled: true,
    status: 'uninitialized',
    canaryFilePath: null,
    expectedSha256Prefix: null,
    suspiciousFiles: [],
    autoLockTriggered: false,
    lastVerifiedAt: null,
    lastTripAt: null,
    detail: 'Ransomware canary not yet initialized.',
  },
};

const DEFAULT_BINARY_INTEGRITY_STATUS: BinaryIntegrityStatus = {
  config: {
    enabled: true,
    enforcePreOpGate: true,
  },
  status: 'unbaselined',
  manifestSealedWithDpapi: false,
  baselineRecordedAt: null,
  entries: [
    {
      kind: 'node_daemon',
      fileName: 'node-daemon.exe',
      expectedSha256: null,
      observedSha256: null,
      diskPath: null,
      runningExePath: null,
      runningProcessMatches: null,
      status: 'unbaselined',
      detail: 'Click Baseline Current Binaries or Verify Binaries Now to compute SHA-256.',
    },
    {
      kind: 'wallet_rpc_daemon',
      fileName: 'wallet-rpc-daemon.exe',
      expectedSha256: null,
      observedSha256: null,
      diskPath: null,
      runningExePath: null,
      runningProcessMatches: null,
      status: 'unbaselined',
      detail: 'Click Baseline Current Binaries or Verify Binaries Now to compute SHA-256.',
    },
    {
      kind: 'watchdog_script',
      fileName: 'ml-poolops-watchdog.ps1',
      expectedSha256: null,
      observedSha256: null,
      diskPath: null,
      runningExePath: null,
      runningProcessMatches: null,
      status: 'unbaselined',
      detail: 'Click Baseline Current Binaries or Verify Binaries Now to compute SHA-256.',
    },
  ],
  mismatchedFiles: [],
  lastVerifiedAt: null,
  lastBlockedOperation: null,
  lastBlockedAt: null,
  summary:
    'No DPAPI-sealed SHA-256 baseline recorded yet. Verify your official binaries and click Baseline Current Binaries to lock their hashes.',
};

function truncateSha256(hash: string | null | undefined): string {
  if (!hash || !hash.trim()) return '—';
  const clean = hash.trim();
  if (clean.length <= 18) return clean;
  return `${clean.slice(0, 10)}…${clean.slice(-6)}`;
}

function getBinaryIntegrityBadgeMeta(
  status: BinaryIntegrityStatusLevel,
  enabled = true
): {
  label: string;
  badgeClass: string;
  textClass: string;
} {
  if (status === 'mismatch') {
    return {
      label: 'CRITICAL: Binary Mismatch',
      badgeClass: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
      textClass: 'text-rose-400',
    };
  }
  if (!enabled) {
    return {
      label: 'Disabled',
      badgeClass: 'border-slate-700 bg-slate-800 text-slate-400',
      textClass: 'text-slate-400',
    };
  }
  switch (status) {
    case 'verified':
      return {
        label: 'Verified',
        badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
        textClass: 'text-emerald-400',
      };
    case 'unbaselined':
      return {
        label: 'Baseline Needed',
        badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
        textClass: 'text-amber-300',
      };
    case 'not_installed':
      return {
        label: 'Not Installed',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
        textClass: 'text-slate-300',
      };
    case 'unverified':
    default:
      return {
        label: 'Unverified',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
        textClass: 'text-slate-300',
      };
  }
}

function formatBytesCompact(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function getWireGuardBadgeMeta(status?: WireGuardTelemetryStatus['status']): {
  label: string;
  badgeClass: string;
  textClass: string;
} {
  switch (status) {
    case 'active':
      return {
        label: 'Active',
        badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
        textClass: 'text-emerald-400',
      };
    case 'stale_handshake':
      return {
        label: 'Stale Handshake (>180s)',
        badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
        textClass: 'text-amber-300',
      };
    case 'requires_elevation':
      return {
        label: 'Requires Elevation',
        badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
        textClass: 'text-amber-300',
      };
    case 'no_tunnels':
      return {
        label: 'No Tunnels',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
        textClass: 'text-slate-300',
      };
    case 'unavailable':
    default:
      return {
        label: 'Unavailable',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-400',
        textClass: 'text-slate-400',
      };
  }
}

function getSpendGuardBadgeMeta(status: WalletSpendGuardStatusLevel): {
  label: string;
  badgeClass: string;
  textClass: string;
} {
  switch (status) {
    case 'monitoring':
      return {
        label: 'Monitoring',
        badgeClass: 'border-teal-500/40 bg-teal-500/15 text-teal-300',
        textClass: 'text-teal-300',
      };
    case 'alert_unexpected_spend':
      return {
        label: 'CRITICAL: Unexpected Spend',
        badgeClass: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
        textClass: 'text-rose-400',
      };
    case 'disabled':
      return {
        label: 'Disabled',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-400',
        textClass: 'text-slate-400',
      };
    case 'uninitialized':
    default:
      return {
        label: 'Uninitialized',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
        textClass: 'text-slate-300',
      };
  }
}

function getCanaryBadgeMeta(status: RansomwareCanaryStatusLevel): {
  label: string;
  badgeClass: string;
  textClass: string;
} {
  switch (status) {
    case 'intact':
      return {
        label: 'Intact',
        badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
        textClass: 'text-emerald-400',
      };
    case 'tampered':
      return {
        label: 'CRITICAL: Tampered',
        badgeClass: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
        textClass: 'text-rose-400',
      };
    case 'missing':
      return {
        label: 'CRITICAL: Canary Missing',
        badgeClass: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
        textClass: 'text-rose-400',
      };
    case 'suspicious_extension':
      return {
        label: 'CRITICAL: Suspicious Files',
        badgeClass: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
        textClass: 'text-rose-400',
      };
    case 'disabled':
      return {
        label: 'Disabled',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-400',
        textClass: 'text-slate-400',
      };
    case 'uninitialized':
    default:
      return {
        label: 'Uninitialized',
        badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
        textClass: 'text-slate-300',
      };
  }
}

function getPcWatchdogMeta(state: PcWatchdogState): {
  label: string;
  cardClass: string;
  textClass: string;
} {
  switch (state) {
    case 'protected':
      return {
        label: 'Protected (Verified)',
        cardClass: 'border-emerald-500/30 bg-emerald-950/15',
        textClass: 'text-emerald-400',
      };
    case 'partial':
      return {
        label: 'Partially Enforced',
        cardClass: 'border-amber-500/40 bg-amber-950/15',
        textClass: 'text-amber-300',
      };
    case 'recovering':
      return {
        label: 'Reboot Recovery in Progress',
        cardClass: 'border-amber-500/45 bg-amber-950/20',
        textClass: 'text-amber-300',
      };
    case 'unverified':
      return {
        label: 'Unverified / Browser Mode',
        cardClass: 'border-slate-700 bg-slate-900/60',
        textClass: 'text-slate-300',
      };
    case 'disabled':
    default:
      return {
        label: 'Action Needed / Disabled',
        cardClass: 'border-rose-500/35 bg-rose-950/15',
        textClass: 'text-rose-400',
      };
  }
}

function getVpnStateMeta(
  linkState: VpnLinkState,
  vpnDetected: boolean,
  requireVpnForStaking: boolean
): {
  label: string;
  cardClass: string;
  textClass: string;
  badgeClass: string;
} {
  if (linkState === 'split_tunnel_leak') {
    return {
      label: 'Split-Tunnel Leak Detected',
      cardClass: 'border-rose-500/55 bg-rose-950/25',
      textClass: 'text-rose-400',
      badgeClass: 'border-rose-500/50 bg-rose-500/15 text-rose-300',
    };
  }
  if ((linkState === 'detected' || linkState === 'stable') && vpnDetected) {
    return {
      label: 'VPN Tunnel Detected',
      cardClass: 'border-emerald-500/30 bg-emerald-950/15',
      textClass: 'text-emerald-400',
      badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (linkState === 'reconnecting') {
    return {
      label: 'VPN Reconnecting',
      cardClass: 'border-amber-500/45 bg-amber-950/20',
      textClass: 'text-amber-300',
      badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
    };
  }
  if (linkState === 'not_detected') {
    return requireVpnForStaking
      ? {
          label: 'VPN Not Detected (Required)',
          cardClass: 'border-rose-500/50 bg-rose-950/25',
          textClass: 'text-rose-400',
          badgeClass: 'border-rose-500/50 bg-rose-500/15 text-rose-300',
        }
      : {
          label: 'VPN Not Detected (Direct)',
          cardClass: 'border-amber-500/40 bg-amber-950/15',
          textClass: 'text-amber-300',
          badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
        };
  }
  if (linkState === 'disabled') {
    return {
      label: 'VPN Monitor Disabled',
      cardClass: 'border-slate-700 bg-slate-900/60',
      textClass: 'text-slate-300',
      badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
    };
  }
  return {
    label: 'Unverified / Probe Pending',
    cardClass: 'border-slate-700 bg-slate-900/60',
    textClass: 'text-amber-300',
    badgeClass: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
  };
}

function formatHourRange(start: number | null, end: number | null): string {
  if (start === null || end === null) return 'Not configured / unreadable';
  const pad = (n: number) => `${String(n).padStart(2, '0')}:00`;
  return `${pad(start)} – ${pad(end)}`;
}

export function PcVpnProtection({
  state,
  noviceMode,
  onStateChange,
  onUpdateWatchdog,
  onRedetectConfigSync,
  onSetAuthMode,
  onUpdateFullStackSettings,
  onCheckAndApplyUpdatesNow,
  onUpdateResourceGuard,
}: PcVpnProtectionProps) {
  const cfg = state.watchdogConfig;
  const status = state.watchdogStatus;
  const isMainnet = state.mode === 'mainnet';
  const isElectron = typeof window !== 'undefined' && Boolean(window.mlDesktop?.isElectron);

  const vpnConfig: VpnNetworkGuardConfig = state.vpnGuardConfig ?? {
    requireVpnForStaking: false,
    autoPauseStakingOnVpnDrop: false,
    egressIpAlertEnabled: false,
    egressIpProbeEnabled: false,
  };
  const vpnStatus = state.vpnGuardStatus ?? status.vpnGuard ?? null;
  const windowsUpdate = state.windowsUpdateGuard ?? null;
  const upsPower = state.upsPower ?? null;
  const alertStatus = state.alertNotifier ?? null;
  const outboundProxy: OutboundProxyStatus = state.outboundProxy ?? DEFAULT_OUTBOUND_PROXY_STATUS;
  const walletSpendCanary: WalletSpendCanaryState =
    state.walletSpendCanary ?? DEFAULT_WALLET_SPEND_CANARY_STATE;
  const spendGuard = walletSpendCanary.spendGuard;
  const ransomwareCanary = walletSpendCanary.ransomwareCanary;
  const spendCanaryConfig = walletSpendCanary.config;
  const binaryIntegrity: BinaryIntegrityStatus =
    state.binaryIntegrity ?? DEFAULT_BINARY_INTEGRITY_STATUS;
  const binaryEntries: BinaryIntegrityEntry[] =
    binaryIntegrity.entries.length > 0
      ? binaryIntegrity.entries
      : DEFAULT_BINARY_INTEGRITY_STATUS.entries;
  const hudSecurity: HudSecurityConfig = state.hudSecurity ?? {
    contentProtectionEnabled: true,
    idleLockMinutes: 15,
    lockOnWindowsLockScreen: true,
    closeToTrayOnClose: cfg.minimizeToTrayOnClose,
  };

  // Keep reference to onUpdateWatchdog for full prop usage parity (used as fallback if direct API unused)
  void onUpdateWatchdog;

  const [artifacts, setArtifacts] = useState<WindowsDeploymentArtifact[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);

  const [desktopStatus, setDesktopStatus] = useState<DesktopRuntimeStatus | null>(null);
  const [hudRuntime, setHudRuntime] = useState<HudSecurityRuntimeStatus | null>(null);

  // Per-control busy & inline notices (fixes M19 / M20 / M21)
  const [busyControls, setBusyControls] = useState<Record<string, boolean>>({});
  const [inlineNotice, setInlineNotice] = useState<{
    type: 'ok' | 'info' | 'warn' | 'err';
    text: string;
  } | null>(null);
  const [mainnetConfirm, setMainnetConfirm] = useState<MainnetDisableConfirmTarget | null>(null);

  // UPS threshold draft
  const [upsThresholdDraft, setUpsThresholdDraft] = useState<number>(
    upsPower?.criticalPowerThresholdPct ?? 15
  );
  useEffect(() => {
    if (typeof upsPower?.criticalPowerThresholdPct === 'number') {
      setUpsThresholdDraft(upsPower.criticalPowerThresholdPct);
    }
  }, [upsPower?.criticalPowerThresholdPct]);

  // Opt-in Router-Level VPN expected static egress IP draft
  const [routerVpnIpDraft, setRouterVpnIpDraft] = useState<string>(
    vpnConfig.expectedRouterVpnEgressIp ?? ''
  );
  useEffect(() => {
    setRouterVpnIpDraft(vpnConfig.expectedRouterVpnEgressIp ?? '');
  }, [vpnConfig.expectedRouterVpnEgressIp]);

  // Alerting form state (write-only secret input, synced cleanly with non-secret server state)
  const [alertEnabledDraft, setAlertEnabledDraft] = useState<boolean>(
    Boolean(alertStatus?.enabled)
  );
  const [alertProviderDraft, setAlertProviderDraft] = useState<AlertNotifierProvider>(
    alertStatus?.provider ?? 'none'
  );
  const [alertSecretDraft, setAlertSecretDraft] = useState<string>('');
  const [alertTelegramChatIdDraft, setAlertTelegramChatIdDraft] = useState<string>(
    alertStatus?.telegramChatId ?? ''
  );
  const [alertCooldownDraft, setAlertCooldownDraft] = useState<number>(
    alertStatus?.cooldownSeconds ?? 300
  );
  const [alertRespectQuietDraft, setAlertRespectQuietDraft] = useState<boolean>(
    alertStatus?.respectQuietHours ?? true
  );
  const [alertUrgentOverrideDraft, setAlertUrgentOverrideDraft] = useState<boolean>(
    alertStatus?.urgentOverrideQuietHours ?? true
  );
  const [alertRedactDraft, setAlertRedactDraft] = useState<boolean>(
    alertStatus?.redactAddressesAndBalances ?? true
  );
  const [alertEventsDraft, setAlertEventsDraft] = useState<string[]>(
    alertStatus?.subscribedEvents ?? [
      'vpn_dropped',
      'clock_drift',
      'low_disk_brake',
      'wallet_locked_after_reboot',
      'power_on_battery',
      'windows_reboot_pending',
      'exposed_rpc_socket',
    ]
  );
  const [alertFormDirty, setAlertFormDirty] = useState(false);

  // Tier 3 collapsible drawer & draft state
  const spendAlertActive = spendGuard.status === 'alert_unexpected_spend';
  const canaryTrippedActive =
    ransomwareCanary.status === 'tampered' ||
    ransomwareCanary.status === 'missing' ||
    ransomwareCanary.status === 'suspicious_extension';
  const tier3CriticalAlert = spendAlertActive || canaryTrippedActive;

  const [tier3Expanded, setTier3Expanded] = useState<boolean>(
    Boolean(tier3CriticalAlert || outboundProxy.config.enabled || !noviceMode)
  );
  useEffect(() => {
    if (tier3CriticalAlert) {
      setTier3Expanded(true);
    }
  }, [tier3CriticalAlert]);

  // Tier 3A: Outbound Tor/SOCKS5h proxy form drafts
  const [proxyEnabledDraft, setProxyEnabledDraft] = useState<boolean>(outboundProxy.config.enabled);
  const [proxyHostDraft, setProxyHostDraft] = useState<'127.0.0.1' | '::1'>(
    outboundProxy.config.host
  );
  const [proxyPortDraft, setProxyPortDraft] = useState<number>(outboundProxy.config.port);
  const [proxyIndexerDraft, setProxyIndexerDraft] = useState<boolean>(
    outboundProxy.config.applyToIndexer
  );
  const [proxyReleaseDraft, setProxyReleaseDraft] = useState<boolean>(
    outboundProxy.config.applyToReleaseChecks
  );
  const [proxyFailClosedDraft, setProxyFailClosedDraft] = useState<boolean>(
    outboundProxy.config.failClosedWhenProxyDown
  );
  const [proxyFormDirty, setProxyFormDirty] = useState(false);
  const [proxyInlineError, setProxyInlineError] = useState<string | null>(null);
  const [proxyTestFeedback, setProxyTestFeedback] = useState<{
    reachable: boolean;
    latencyMs: number | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (proxyFormDirty) return;
    setProxyEnabledDraft(outboundProxy.config.enabled);
    setProxyHostDraft(outboundProxy.config.host);
    setProxyPortDraft(outboundProxy.config.port);
    setProxyIndexerDraft(outboundProxy.config.applyToIndexer);
    setProxyReleaseDraft(outboundProxy.config.applyToReleaseChecks);
    setProxyFailClosedDraft(outboundProxy.config.failClosedWhenProxyDown);
  }, [outboundProxy.config, proxyFormDirty]);

  // Tier 3B: Spend Guard form drafts
  const [spendEnabledDraft, setSpendEnabledDraft] = useState<boolean>(
    spendCanaryConfig.spendGuardEnabled
  );
  const [minDropDraft, setMinDropDraft] = useState<number>(spendCanaryConfig.minUnexpectedDropMlt);
  const [lagPollsDraft, setLagPollsDraft] = useState<number>(
    spendCanaryConfig.confirmationLagPolls
  );
  const [spendAutoLockDraft, setSpendAutoLockDraft] = useState<boolean>(
    spendCanaryConfig.autoLockOnUnexpectedSpend
  );
  const [spendFormDirty, setSpendFormDirty] = useState(false);
  const [spendInlineError, setSpendInlineError] = useState<string | null>(null);

  useEffect(() => {
    if (spendFormDirty) return;
    setSpendEnabledDraft(spendCanaryConfig.spendGuardEnabled);
    setMinDropDraft(spendCanaryConfig.minUnexpectedDropMlt);
    setLagPollsDraft(spendCanaryConfig.confirmationLagPolls);
    setSpendAutoLockDraft(spendCanaryConfig.autoLockOnUnexpectedSpend);
  }, [spendCanaryConfig, spendFormDirty]);

  const [canaryInlineError, setCanaryInlineError] = useState<string | null>(null);
  const [binaryIntegrityNotice, setBinaryIntegrityNotice] = useState<{
    text: string;
    tone: 'ok' | 'info' | 'warn' | 'err';
  } | null>(null);

  useEffect(() => {
    if (!alertStatus || alertFormDirty) return;
    setAlertEnabledDraft(alertStatus.enabled);
    setAlertProviderDraft(alertStatus.provider);
    setAlertTelegramChatIdDraft(alertStatus.telegramChatId ?? '');
    setAlertCooldownDraft(alertStatus.cooldownSeconds);
    setAlertRespectQuietDraft(alertStatus.respectQuietHours);
    setAlertUrgentOverrideDraft(alertStatus.urgentOverrideQuietHours);
    setAlertRedactDraft(alertStatus.redactAddressesAndBalances);
    if (Array.isArray(alertStatus.subscribedEvents)) {
      setAlertEventsDraft(alertStatus.subscribedEvents);
    }
  }, [alertStatus, alertFormDirty]);

  const setControlBusy = (key: string, busy: boolean) => {
    setBusyControls((prev) => ({ ...prev, [key]: busy }));
  };

  const runControlAction = async (key: string, fn: () => Promise<void>) => {
    if (busyControls[key]) return;
    setControlBusy(key, true);
    try {
      await fn();
    } catch (err) {
      setInlineNotice({
        type: 'err',
        text: err instanceof Error ? err.message : 'Protection update failed.',
      });
    } finally {
      setControlBusy(key, false);
    }
  };

  const loadWindowsArtifacts = useCallback(async () => {
    setArtifactsLoading(true);
    setArtifactsError(null);
    try {
      const res = await api.getWindowsArtifacts();
      setArtifacts(res.artifacts);
    } catch (err) {
      setArtifactsError(
        err instanceof Error
          ? `Failed to load Windows deployment scripts: ${err.message}`
          : 'Failed to load Windows deployment scripts.'
      );
    } finally {
      setArtifactsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWindowsArtifacts();
  }, [
    loadWindowsArtifacts,
    cfg.autoResumeAfterReboot,
    cfg.keepPcAwakeWhileStaking,
    cfg.expressVpnDropGuard,
    vpnConfig.pinnedAdapterName,
    state.sharedNodeDaemon.rpcBindAddress,
    state.sharedNodeDaemon.walletRpcBindAddress,
    state.startupController.walletPhase.authMode,
    state.fullStackUpdater.autoInstallEnabled,
    state.fullStackUpdater.autoRollbackOnFailure,
    state.resourceGuard.config.belowNormalDuringSync,
  ]);

  useEffect(() => {
    if (!window.mlDesktop?.isElectron) return;
    let active = true;
    void window.mlDesktop
      .getDesktopStatus()
      .then((res) => {
        if (active) {
          setDesktopStatus(res);
          if (res.hudSecurity) setHudRuntime(res.hudSecurity);
        }
      })
      .catch(() => {
        // WindowsDesktopCard surfaces detailed IPC status errors
      });
    if (window.mlDesktop.getHudSecurity) {
      void window.mlDesktop
        .getHudSecurity()
        .then((res) => {
          if (active) setHudRuntime(res);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [
    cfg.autoResumeAfterReboot,
    cfg.keepPcAwakeWhileStaking,
    cfg.minimizeToTrayOnClose,
    hudSecurity.contentProtectionEnabled,
    hudSecurity.idleLockMinutes,
    hudSecurity.lockOnWindowsLockScreen,
    hudSecurity.closeToTrayOnClose,
  ]);

  const requestOrRunMainnetDisable = (
    shouldConfirm: boolean,
    confirmSpec: Omit<MainnetDisableConfirmTarget, 'action'>,
    action: () => Promise<void>
  ) => {
    if (isMainnet && shouldConfirm) {
      setMainnetConfirm({ ...confirmSpec, action });
      return;
    }
    void action();
  };

  const toggleWatchdogSwitch = (
    key:
      | 'autoResumeAfterReboot'
      | 'keepPcAwakeWhileStaking'
      | 'expressVpnDropGuard'
      | 'minimizeToTrayOnClose'
  ) => {
    const nextVal = !cfg[key];
    const exec = () =>
      runControlAction(`wd_${key}`, async () => {
        const payload =
          key === 'expressVpnDropGuard'
            ? { expressVpnDropGuard: nextVal, vpnDropGuard: nextVal }
            : { [key]: nextVal };
        const next = await api.updateWatchdog(payload);
        onStateChange(next);
        if (key === 'minimizeToTrayOnClose') {
          const nextHud = await updateHudSecurityConfig({ closeToTrayOnClose: nextVal });
          onStateChange(nextHud);
          if (window.mlDesktop?.syncHudSecurity) {
            const rt = await window.mlDesktop.syncHudSecurity({ closeToTrayOnClose: nextVal });
            setHudRuntime(rt);
          }
        }
      });

    if (key === 'autoResumeAfterReboot' && !nextVal) {
      requestOrRunMainnetDisable(
        true,
        {
          title: 'Disable Auto-Resume on Windows Sign-In?',
          description:
            'Disabling Auto-Resume removes the ML-PoolOps HKCU Windows login item on Live Mainnet. After an overnight reboot, ML-PoolOps will not relaunch automatically at sign-in.',
          confirmLabel: 'Disable Auto-Resume',
        },
        exec
      );
      return;
    }
    if (key === 'keepPcAwakeWhileStaking' && !nextVal) {
      requestOrRunMainnetDisable(
        true,
        {
          title: 'Disable Keep PC Awake While Staking?',
          description:
            'Turning off Keep PC Awake allows Windows 11 to enter idle sleep while Live Mainnet pools are active, which disconnects your node and causes missed PoS block rewards.',
          confirmLabel: 'Disable Keep-Awake',
        },
        exec
      );
      return;
    }
    if (key === 'expressVpnDropGuard' && !nextVal) {
      requestOrRunMainnetDisable(
        true,
        {
          title: 'Disable VPN & Loopback Monitoring?',
          description:
            'Turning off VPN monitoring stops active VPN drop and split-tunnel alerts on Live Mainnet.',
          confirmLabel: 'Disable VPN Monitor',
        },
        exec
      );
      return;
    }
    void exec();
  };

  // M19: Send ONLY the single changed checkbox key with per-checkbox busy lock
  const toggleCheckup = (
    key: keyof OrchestratorState['watchdogConfig']['vpnCheckupCompleted']
  ) => {
    const nextVal = !cfg.vpnCheckupCompleted[key];
    void runControlAction(`checkup_${key}`, async () => {
      const next = await api.updateWatchdog({
        vpnCheckupCompleted: { [key]: nextVal },
      });
      onStateChange(next);
    });
  };

  const toggleVpnGuardSetting = (
    key: keyof Pick<
      VpnNetworkGuardConfig,
      | 'requireVpnForStaking'
      | 'autoPauseStakingOnVpnDrop'
      | 'egressIpProbeEnabled'
      | 'egressIpAlertEnabled'
    >,
    label: string
  ) => {
    const nextVal = !Boolean(vpnConfig[key]);
    const exec = () =>
      runControlAction(`vpn_${key}`, async () => {
        const next = await updateVpnGuardConfig({ [key]: nextVal });
        onStateChange(next);
        setInlineNotice({
          type: 'ok',
          text: `${label} ${nextVal ? 'enabled' : 'disabled'}.`,
        });
      });

    if (
      (key === 'requireVpnForStaking' || key === 'autoPauseStakingOnVpnDrop') &&
      !nextVal
    ) {
      requestOrRunMainnetDisable(
        true,
        {
          title: `Disable ${label} on Live Mainnet?`,
          description:
            'Disabling this VPN staking guard allows Mintlayer staking to continue even if your VPN tunnel disconnects, potentially exposing your residential ISP IP on P2P traffic.',
          confirmLabel: `Disable ${label}`,
        },
        exec
      );
      return;
    }
    void exec();
  };

  const applyHudSecurityPatch = (
    key: string,
    patch: Partial<HudSecurityConfig>,
    successMsg?: string
  ) => {
    void runControlAction(`hud_${key}`, async () => {
      const next = await updateHudSecurityConfig(patch);
      onStateChange(next);
      if (typeof patch.closeToTrayOnClose === 'boolean') {
        const nextWd = await api.updateWatchdog({
          minimizeToTrayOnClose: patch.closeToTrayOnClose,
        });
        onStateChange(nextWd);
      }
      if (window.mlDesktop?.syncHudSecurity) {
        const rt = await window.mlDesktop.syncHudSecurity(patch);
        setHudRuntime(rt);
      } else if (
        typeof patch.contentProtectionEnabled === 'boolean' &&
        window.mlDesktop?.setContentProtection
      ) {
        await window.mlDesktop.setContentProtection({
          enabled: patch.contentProtectionEnabled,
        });
      }
      if (successMsg) {
        setInlineNotice({ type: 'ok', text: successMsg });
      }
    });
  };

  const findArtifact = (filename: string): WindowsDeploymentArtifact | undefined =>
    artifacts.find((a) => a.filename === filename);

  const openOrDownloadArtifact = (filename: string, mode: 'inspect' | 'download') => {
    const art = findArtifact(filename);
    if (!art) {
      setInlineNotice({
        type: 'warn',
        text: `Script ${filename} is not loaded yet — click Retry Scripts in the Deployment Bundle section.`,
      });
      return;
    }
    if (mode === 'download') {
      downloadTextFile(art.filename, art.content);
      setInlineNotice({ type: 'ok', text: `Downloaded ${art.filename}.` });
      return;
    }
    setActivePreviewId(art.id);
    const el = document.getElementById(`artifact-card-${art.id}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  // Three-state enforcement badges (H12)
  const autoResumeBadge = !isElectron
    ? { label: 'Not Enforced (Browser/Dev)', cls: 'border-slate-700 bg-slate-800 text-slate-300' }
    : cfg.autoResumeAfterReboot && desktopStatus?.openAtLogin
      ? { label: 'Enforced (HKCU) · Script-Required (Daemons)', cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' }
      : { label: 'Script-Required / Inactive', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-200' };

  const keepAwakeBadge = !isElectron
    ? { label: 'Not Enforced (Browser/Dev)', cls: 'border-slate-700 bg-slate-800 text-slate-300' }
    : desktopStatus?.powerBlockerActive
      ? { label: 'Enforced', cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' }
      : cfg.keepPcAwakeWhileStaking
        ? { label: 'Standby (Activates While Staking)', cls: 'border-sky-500/40 bg-sky-500/15 text-sky-300' }
        : { label: 'Disabled', cls: 'border-slate-700 bg-slate-800 text-slate-400' };

  const closeToTrayEnabled = hudSecurity.closeToTrayOnClose ?? cfg.minimizeToTrayOnClose;
  const closeToTrayBadge = !isElectron
    ? { label: 'Not Enforced (Browser/Dev)', cls: 'border-slate-700 bg-slate-800 text-slate-300' }
    : desktopStatus?.trayActive === false
      ? { label: 'Tray Unavailable', cls: 'border-amber-500/45 bg-amber-500/15 text-amber-200' }
      : closeToTrayEnabled
        ? { label: 'Enforced', cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300' }
        : { label: 'Disabled', cls: 'border-slate-700 bg-slate-800 text-slate-400' };

  const pcWatchdogMeta = getPcWatchdogMeta(status.pcWatchdogState);
  const effectiveVpnLinkState: VpnLinkState =
    status.vpnLinkState === 'disabled' || status.vpnLinkState === 'reconnecting'
      ? status.vpnLinkState
      : (vpnStatus?.vpnLinkState ?? status.vpnLinkState);
  const effectiveVpnDetected = Boolean(vpnStatus?.vpnDetected);
  const vpnMeta = getVpnStateMeta(
    effectiveVpnLinkState,
    effectiveVpnDetected,
    vpnConfig.requireVpnForStaking
  );

  const leakDiag = vpnStatus?.leakDiagnostics ?? null;
  const leakProbeFailed = Boolean(leakDiag?.probeError);
  const windowsUpdateProbeFailed = Boolean(windowsUpdate?.probeError);
  const vpnPausedLatched = Boolean(
    vpnStatus?.stakingPausedByVpnGuard || vpnStatus?.manualResumeRequired
  );

  const preFlightPassCount = state.preFlightChecks.filter((c) => c.status === 'pass').length;
  const preFlightWarnCount = state.preFlightChecks.filter((c) => c.status === 'warn').length;
  const preFlightFailCount = state.preFlightChecks.filter((c) => c.status === 'fail').length;

  const contentProtectionActive = Boolean(
    (hudRuntime?.contentProtectionEnabled ?? hudSecurity.contentProtectionEnabled) &&
      hudRuntime?.contentProtectionSupported !== false
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-semibold text-white">
            PC, VPN &amp; Release Compatibility Protection
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Live VPN tunnel &amp; split-tunnel guard, Windows Update &amp; UPS power protection, out-of-band alerting, HUD anti-capture lock, and Mintlayer Core release compatibility monitoring.
          </p>
        </div>
      </div>

      {/* Persistent Dismissible Inline Protection Notice (M20 / M21) */}
      {inlineNotice && (
        <div
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
            inlineNotice.type === 'err'
              ? 'border-rose-500/50 bg-rose-950/35 text-rose-100'
              : inlineNotice.type === 'warn'
                ? 'border-amber-500/45 bg-amber-950/25 text-amber-100'
                : inlineNotice.type === 'info'
                  ? 'border-sky-500/40 bg-sky-950/25 text-sky-100'
                  : 'border-emerald-500/40 bg-emerald-950/25 text-emerald-100'
          }`}
        >
          <span>{inlineNotice.text}</span>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setInlineNotice(null)}
            className="shrink-0 rounded p-0.5 opacity-80 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* PC Resource Guard — Live RAM/CPU/SSD Gauges, Enforcement Modes, 3D Eco, Disk Brakes, SMART Forecast & Thermal Guard */}
      <PcResourceGuardCard
        guard={state.resourceGuard}
        isMainnet={isMainnet}
        onUpdateConfig={onUpdateResourceGuard}
        thermalGuard={state.thermalGuard}
        ssdSmartForecast={state.ssdSmartForecast}
        onStateChange={onStateChange}
      />

      {/* 24/7 Production Staking Safeguards & Host Exposure Audit */}
      <StakingSafeguardsCard state={state} onStateChange={onStateChange} />

      {/* Live VPN Tunnel, Split-Tunnel Coherence, Leak Diagnostics & Staking Guard (C1 / Tier 1 #1 / Tier 2 #9 & #10) */}
      <section
        data-help="vpn_network_guard"
        className={`space-y-4 rounded-xl border p-5 ${
          effectiveVpnLinkState === 'split_tunnel_leak' || vpnPausedLatched
            ? 'border-rose-500/55 bg-rose-950/20'
            : 'border-slate-800 bg-[#111827]'
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <Shield className="h-5 w-5 text-sky-400" />
              <h2 className="font-display text-base font-semibold text-white">
                Real VPN Tunnel, Split-Tunnel &amp; Leak Guard
              </h2>
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${vpnMeta.badgeClass}`}
              >
                {vpnMeta.label}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Live OS inspection of Windows VPN adapters, default route,{' '}
              <span className="font-mono text-slate-300">node-daemon.exe</span> outbound socket coherence, OS firewall kill-switch rules, and IPv6/DNS/WebRTC leak posture.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={Boolean(busyControls.vpn_probe)}
              onClick={() =>
                void runControlAction('vpn_probe', async () => {
                  const res = await probeVpnGuardNow({
                    checkEgressIp: Boolean(vpnConfig.egressIpProbeEnabled),
                  });
                  onStateChange(res.state);
                  setInlineNotice({
                    type:
                      res.status.vpnLinkState === 'split_tunnel_leak'
                        ? 'err'
                        : res.status.vpnDetected
                          ? 'ok'
                          : 'warn',
                    text:
                      res.status.summary ||
                      (res.status.vpnDetected
                        ? `VPN detected on ${res.status.adapterName || 'tunnel adapter'}.`
                        : 'No active VPN tunnel adapter detected on host.'),
                  });
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${busyControls.vpn_probe ? 'animate-spin' : ''}`}
              />
              <span>{busyControls.vpn_probe ? 'Probing VPN…' : 'Probe VPN Now'}</span>
            </button>

            <button
              type="button"
              disabled={Boolean(busyControls.vpn_leak)}
              onClick={() =>
                void runControlAction('vpn_leak', async () => {
                  const res = await runVpnLeakDiagnostics();
                  onStateChange(res.state);
                  const isKernelInterceptedDns = Boolean(
                    res.diagnostics.dnsLeakRisk && res.diagnostics.kernelVpnDnsIntercepted
                  );
                  const hasActiveLeak =
                    res.diagnostics.ipv6LeakRisk ||
                    (res.diagnostics.dnsLeakRisk && !isKernelInterceptedDns);
                  setInlineNotice(
                    res.diagnostics.probeError
                      ? {
                          type: 'warn',
                          text: `Probe Failed — Unverified: ${res.diagnostics.probeError}`,
                        }
                      : {
                          type: hasActiveLeak
                            ? 'warn'
                            : isKernelInterceptedDns
                              ? 'info'
                              : 'ok',
                          text:
                            res.diagnostics.summary ||
                            (hasActiveLeak
                              ? 'Potential IPv6 or plaintext DNS leak risk detected — review diagnostics below.'
                              : isKernelInterceptedDns
                                ? 'Kernel VPN DNS is active via Network Lock; physical NIC still lists plaintext fallback DNS without Windows DoH.'
                                : 'IPv6, DNS/DoH, and WebRTC leak check completed with no active leak risks detected.'),
                        }
                  );
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>{busyControls.vpn_leak ? 'Checking Leaks…' : 'Run Leak Check'}</span>
            </button>
          </div>
        </div>

        {/* VPN Drop Guard Staking Latch Banner + Explicit Resume Button */}
        {vpnPausedLatched && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-500/60 bg-rose-950/45 px-4 py-3 text-xs text-rose-100">
            <div className="flex items-start gap-2.5">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div>
                <div className="font-semibold text-white">
                  Staking Paused by VPN Drop Guard (Manual Resume Required)
                </div>
                <p className="mt-0.5 text-rose-200">
                  VPN tunnel loss or split-tunnel leak triggered an automatic staking pause. Reconnect your VPN, click{' '}
                  <strong className="text-white">Probe VPN Now</strong>, then click{' '}
                  <strong className="text-white">Resume Staking</strong> to clear the safety latch.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={Boolean(busyControls.vpn_resume)}
              onClick={() =>
                void runControlAction('vpn_resume', async () => {
                  const res = await resumeVpnGuardStaking();
                  onStateChange(res.state);
                  setInlineNotice({
                    type: res.ok ? 'ok' : 'warn',
                    text: res.message,
                  });
                })
              }
              className="shrink-0 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {busyControls.vpn_resume ? 'Resuming…' : 'Resume Staking'}
            </button>
          </div>
        )}

        {/* Live Telemetry Grid */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="text-[11px] text-slate-400">VPN Tunnel &amp; Adapter</div>
            <div className={`mt-1 font-mono font-semibold ${vpnMeta.textClass}`}>
              {vpnStatus?.vpnDetected
                ? vpnStatus.adapterName || 'Active VPN Tunnel'
                : 'No VPN Detected'}
            </div>
            <div className="mt-1 truncate text-[11px] text-slate-400" title={vpnStatus?.adapterDescription || ''}>
              {vpnStatus?.vendorHint
                ? `Vendor: ${vpnStatus.vendorHint}`
                : vpnStatus?.adapterDescription || 'Excludes Hyper-V, WSL, Docker, VMware'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="text-[11px] text-slate-400">Route &amp; Split-Tunnel Coherence</div>
            <div
              className={`mt-1 font-mono font-semibold ${
                vpnStatus?.splitTunnelCoherent === false
                  ? 'text-rose-400'
                  : vpnStatus?.splitTunnelCoherent === true
                    ? 'text-emerald-400'
                    : 'text-slate-300'
              }`}
            >
              {vpnStatus?.splitTunnelCoherent === true
                ? 'Coherent (Sockets on VPN)'
                : vpnStatus?.splitTunnelCoherent === false
                  ? 'LEAK: Bypassing VPN'
                  : 'Not Measured / Idle'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              Default Route VPN:{' '}
              <span className="font-mono text-slate-200">
                {vpnStatus?.defaultRouteUsesVpn === true
                  ? 'Yes'
                  : vpnStatus?.defaultRouteUsesVpn === false
                    ? 'No'
                    : 'Unknown'}
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="text-[11px] text-slate-400">OS Kill-Switch Firewall Policy</div>
            <div
              className={`mt-1 font-mono font-semibold ${
                vpnStatus?.killSwitchPolicyInstalled ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {vpnStatus?.killSwitchPolicyInstalled
                ? 'Installed (Audited)'
                : 'Not Installed (Script-Required)'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {vpnStatus?.killSwitchPolicyDetail ||
                'Run elevated ml-poolops-vpn-killswitch.ps1 to lock node-daemon.exe to your VPN.'}
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs">
            <div className="text-[11px] text-slate-400">Optional Egress IP Monitor</div>
            <div
              className={`mt-1 font-mono font-semibold ${
                vpnStatus?.egressIpChanged
                  ? 'text-amber-300'
                  : vpnStatus?.currentEgressIp
                    ? 'text-emerald-400'
                    : 'text-slate-300'
              }`}
            >
              {vpnStatus?.currentEgressIp
                ? vpnStatus.egressIpChanged
                  ? `${vpnStatus.currentEgressIp} (Changed!)`
                  : vpnStatus.currentEgressIp
                : vpnConfig.egressIpProbeEnabled
                  ? 'Awaiting Probe'
                  : 'Opt-In Off (Private)'}
            </div>
            <div className="mt-1 text-[11px] text-slate-400">
              {vpnStatus?.baselineEgressIp
                ? `Baseline: ${vpnStatus.baselineEgressIp}`
                : 'Zero external IP checks unless opted in.'}
            </div>
          </div>
        </div>

        {/* Leak Diagnostics Sub-Panel */}
        <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
            <span className="font-semibold text-white">
              IPv6, DNS/DoH &amp; WebRTC Leak Diagnostics
            </span>
            <span className="font-mono text-[10px] text-slate-500">
              {leakDiag?.lastLeakCheckAt
                ? `Checked ${new Date(leakDiag.lastLeakCheckAt).toLocaleTimeString()}`
                : 'Click Run Leak Check to inspect host IPv6 & DNS posture'}
            </span>
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3 text-[11px]">
            <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
              <div className="text-slate-400">IPv6 Non-VPN Leak Risk</div>
              <div
                className={`mt-0.5 font-mono font-semibold ${
                  leakProbeFailed
                    ? 'text-amber-300'
                    : !leakDiag?.lastLeakCheckAt
                      ? 'text-slate-400'
                      : leakDiag.ipv6LeakRisk
                        ? 'text-rose-400'
                        : 'text-emerald-400'
                }`}
              >
                {leakProbeFailed
                  ? 'Probe Failed — Unverified'
                  : !leakDiag?.lastLeakCheckAt
                    ? 'Not Checked'
                    : leakDiag.ipv6LeakRisk
                      ? `Risk (${leakDiag.ipv6GlobalNonVpnAddresses.length} global IPv6)`
                      : 'No Non-VPN Global IPv6'}
              </div>
            </div>

            <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
              <div className="text-slate-400">DNS &amp; DoH Posture</div>
              <div
                className={`mt-0.5 font-mono font-semibold ${
                  leakProbeFailed
                    ? 'text-amber-300'
                    : !leakDiag?.lastLeakCheckAt
                      ? 'text-slate-400'
                      : leakDiag.dnsLeakRisk
                        ? leakDiag.kernelVpnDnsIntercepted
                          ? 'text-sky-300'
                          : 'text-amber-300'
                        : 'text-emerald-400'
                }`}
              >
                {leakProbeFailed
                  ? 'Probe Failed — Unverified'
                  : !leakDiag?.lastLeakCheckAt
                    ? 'Not Checked'
                    : leakDiag.dnsLeakRisk
                      ? leakDiag.kernelVpnDnsIntercepted
                        ? 'Kernel VPN DNS Active (Fallback Plaintext)'
                        : 'Plaintext / Non-VPN DNS Risk'
                      : leakDiag.dohEnabled
                        ? 'DoH / VPN DNS Protected'
                        : 'No DNS Leak Detected'}
              </div>
              {!leakProbeFailed && leakDiag?.dnsLeakRisk && leakDiag?.kernelVpnDnsIntercepted && (
                <div className="mt-0.5 text-[10px] leading-snug text-slate-400">
                  ExpressVPN Network Lock routes DNS in-kernel; enable Windows DoH for encrypted fallback if VPN disconnects.
                </div>
              )}
              {leakDiag && leakDiag.dnsServers.length > 0 && (
                <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500" title={leakDiag.dnsServers.join(', ')}>
                  Servers: {leakDiag.dnsServers.slice(0, 3).join(', ')}
                </div>
              )}
            </div>

            <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
              <div className="text-slate-400">WebRTC IP Handling</div>
              <div
                className={`mt-0.5 font-mono font-semibold ${
                  desktopStatus?.webRtcHardened || leakDiag?.webRtcHardened
                    ? 'text-emerald-400'
                    : 'text-amber-300'
                }`}
              >
                {desktopStatus?.webRtcHardened || leakDiag?.webRtcHardened
                  ? 'Hardened (Non-Proxied UDP Disabled)'
                  : isElectron
                    ? 'Unverified'
                    : 'Browser Default'}
              </div>
            </div>
          </div>
          {leakDiag?.probeError && (
            <div className="mt-2 text-[11px] text-amber-300">{leakDiag.probeError}</div>
          )}
        </div>

        {/* Tier 3 #15: Native WireGuard & Tailscale Exit-Node Telemetry */}
        {(() => {
          const wg = vpnStatus?.wireGuardTelemetry ?? null;
          const wgMeta = getWireGuardBadgeMeta(wg?.status);
          const ts = vpnStatus?.tailscaleExitNode ?? null;
          const tsBadge = !ts
            ? {
                label: 'Not Probed',
                cls: 'border-slate-700 bg-slate-800 text-slate-400',
              }
            : ts.active && ts.online !== false
              ? {
                  label: 'Exit Node Active',
                  cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
                }
              : ts.active && ts.online === false
                ? {
                    label: 'Exit Node Offline',
                    cls: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
                  }
                : {
                    label: 'No Exit Node',
                    cls: 'border-slate-700 bg-slate-800 text-slate-300',
                  };

          return (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div
                data-help="vpn_wireguard_telemetry"
                className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                  <div className="flex items-center gap-2 font-semibold text-white">
                    <Network className="h-3.5 w-3.5 text-sky-400" />
                    <span>Native WireGuard Telemetry</span>
                  </div>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${wgMeta.badgeClass}`}
                  >
                    {wgMeta.label}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-4">
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">Interface</div>
                    <div className="mt-0.5 truncate font-semibold text-white">
                      {wg?.interfaceName || 'None'}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">Handshake</div>
                    <div className={`mt-0.5 font-semibold ${wgMeta.textClass}`}>
                      {typeof wg?.latestHandshakeAgeSec === 'number'
                        ? `${wg.latestHandshakeAgeSec}s ago`
                        : 'N/A'}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">Peers</div>
                    <div className="mt-0.5 font-semibold text-white">
                      {wg?.peers?.length ?? 0}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">RX / TX</div>
                    <div className="mt-0.5 truncate text-[10px] font-semibold text-slate-200">
                      {wg
                        ? `${formatBytesCompact(wg.totalRxBytes)} / ${formatBytesCompact(wg.totalTxBytes)}`
                        : '0 B / 0 B'}
                    </div>
                  </div>
                </div>

                {wg && wg.peers.length > 0 && (
                  <div className="space-y-1">
                    {wg.peers.slice(0, 3).map((peer, idx) => (
                      <div
                        key={`${peer.publicKeyPrefix}-${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800/80 bg-[#111827] px-2.5 py-1 font-mono text-[10px] text-slate-300"
                      >
                        <span className="truncate">
                          Peer {peer.publicKeyPrefix}
                          {peer.endpoint ? ` · ${peer.endpoint}` : ''}
                        </span>
                        <span className={peer.stale ? 'text-amber-300' : 'text-emerald-300'}>
                          {typeof peer.latestHandshakeAgeSec === 'number'
                            ? `${peer.latestHandshakeAgeSec}s ago`
                            : 'No handshake'}
                          {peer.stale ? ' (Stale)' : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <p className="text-[11px] leading-relaxed text-slate-400">
                  {wg?.detail ||
                    'Click Probe VPN Now to inspect local WireGuard handshake freshness via wg.exe.'}
                </p>
              </div>

              <div
                data-help="vpn_tailscale_exit_node"
                className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                  <div className="flex items-center gap-2 font-semibold text-white">
                    <Activity className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Tailscale Exit-Node Telemetry</span>
                  </div>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${tsBadge.cls}`}
                  >
                    {tsBadge.label}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-3">
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">Exit Node Host</div>
                    <div className="mt-0.5 truncate font-semibold text-white">
                      {ts?.exitNodeHostName || (ts?.active ? ts.exitNodeId || 'Active' : 'None')}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">Status</div>
                    <div
                      className={`mt-0.5 font-semibold ${
                        ts?.online === true
                          ? 'text-emerald-400'
                          : ts?.online === false
                            ? 'text-amber-300'
                            : 'text-slate-400'
                      }`}
                    >
                      {ts?.online === true
                        ? 'Online'
                        : ts?.online === false
                          ? 'Offline'
                          : 'N/A'}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400">Tailscale IPs</div>
                    <div
                      className="mt-0.5 truncate font-semibold text-sky-300"
                      title={ts?.tailscaleIps?.join(', ') || ''}
                    >
                      {ts?.tailscaleIps && ts.tailscaleIps.length > 0
                        ? ts.tailscaleIps.join(', ')
                        : 'None'}
                    </div>
                  </div>
                </div>

                <p className="text-[11px] leading-relaxed text-slate-400">
                  {ts?.detail ||
                    'Click Probe VPN Now to inspect Tailscale exit-node routing via tailscale.exe.'}
                </p>
              </div>
            </div>
          );
        })()}

        {/* Opt-In VPN Staking Enforcement Toggles + Elevated Script Quick Buttons */}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#0b1120] px-4 py-1">
            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">Require VPN for Staking (Opt-In)</div>
                <p className="text-[11px] text-slate-400">
                  Flags missing VPN tunnels as critical and blocks automated staking actions when no VPN adapter is active.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={vpnConfig.requireVpnForStaking}
                disabled={Boolean(busyControls.vpn_requireVpnForStaking)}
                onClick={() =>
                  toggleVpnGuardSetting('requireVpnForStaking', 'Require VPN for Staking')
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  vpnConfig.requireVpnForStaking ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    vpnConfig.requireVpnForStaking ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">
                  Auto-Pause Staking on VPN Drop (Opt-In)
                </div>
                <p className="text-[11px] text-slate-400">
                  Invokes <span className="font-mono text-slate-300">staking_stop</span> on{' '}
                  <span className="font-mono text-slate-300">wallet-rpc-daemon</span> after consecutive drop/leak probes and latches manual resume.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={vpnConfig.autoPauseStakingOnVpnDrop}
                disabled={Boolean(busyControls.vpn_autoPauseStakingOnVpnDrop)}
                onClick={() =>
                  toggleVpnGuardSetting(
                    'autoPauseStakingOnVpnDrop',
                    'Auto-Pause Staking on VPN Drop'
                  )
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  vpnConfig.autoPauseStakingOnVpnDrop ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    vpnConfig.autoPauseStakingOnVpnDrop ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">
                  Opt-In Egress IP Change Probe &amp; Alert
                </div>
                <p className="text-[11px] text-slate-400">
                  Off by default for zero external probes. When ON, checks your baseline public egress IP and alerts if it shifts unexpectedly.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(vpnConfig.egressIpProbeEnabled)}
                disabled={Boolean(busyControls.vpn_egressIpProbeEnabled)}
                onClick={() =>
                  void runControlAction('vpn_egressIpProbeEnabled', async () => {
                    const nextVal = !Boolean(vpnConfig.egressIpProbeEnabled);
                    const next = await updateVpnGuardConfig({
                      egressIpProbeEnabled: nextVal,
                      egressIpAlertEnabled: nextVal,
                    });
                    onStateChange(next);
                  })
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  vpnConfig.egressIpProbeEnabled ? 'bg-sky-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    vpnConfig.egressIpProbeEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="space-y-2 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-0.5 text-xs">
                  <div className="font-semibold text-white">
                    Router-Level VPN Mode (GL.iNet / pfSense / Aircove)
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Off by default. For VPNs running on your router (no Windows adapter), verifies live public egress IP strictly against your expected static/dedicated VPN IP (fails closed on mismatch).
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(vpnConfig.routerVpnMode)}
                  disabled={Boolean(busyControls.vpn_routerVpnMode)}
                  onClick={() =>
                    void runControlAction('vpn_routerVpnMode', async () => {
                      const nextVal = !Boolean(vpnConfig.routerVpnMode);
                      const trimmedIp = routerVpnIpDraft.trim();
                      const next = await updateVpnGuardConfig({
                        routerVpnMode: nextVal,
                        ...(nextVal && trimmedIp ? { expectedRouterVpnEgressIp: trimmedIp } : {}),
                        ...(nextVal ? { egressIpProbeEnabled: true } : {}),
                      });
                      onStateChange(next);
                    })
                  }
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                    vpnConfig.routerVpnMode ? 'bg-indigo-600' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      vpnConfig.routerVpnMode ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
              {vpnConfig.routerVpnMode && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    type="text"
                    value={routerVpnIpDraft}
                    onChange={(e) => setRouterVpnIpDraft(e.target.value)}
                    placeholder="Expected static router VPN egress IP (e.g. 198.51.100.42)"
                    className="min-w-[240px] flex-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={Boolean(busyControls.vpn_routerVpnIpSave)}
                    onClick={() =>
                      void runControlAction('vpn_routerVpnIpSave', async () => {
                        const trimmedIp = routerVpnIpDraft.trim();
                        const next = await updateVpnGuardConfig({
                          routerVpnMode: true,
                          expectedRouterVpnEgressIp: trimmedIp || null,
                          egressIpProbeEnabled: true,
                        });
                        onStateChange(next);
                      })
                    }
                    className="rounded border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-indigo-200 hover:bg-indigo-500/25 disabled:opacity-50"
                  >
                    Save Expected IP
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  Elevated Windows Firewall VPN Kill-Switch Scripts
                </span>
                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
                  Script-Required (Admin)
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                ML-PoolOps runs unprivileged and never mutates OS firewall rules silently. Download and run these elevated PowerShell scripts to bind{' '}
                <span className="font-mono text-slate-300">node-daemon.exe</span> strictly to your VPN interface + 127.0.0.1 loopback (with 1-click rollback).
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => openOrDownloadArtifact('ml-poolops-vpn-killswitch.ps1', 'download')}
                className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25"
              >
                <Download className="h-3 w-3" />
                <span>Download Kill-Switch PS1</span>
              </button>
              <button
                type="button"
                onClick={() => openOrDownloadArtifact('ml-poolops-vpn-killswitch.ps1', 'inspect')}
                className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
              >
                Inspect Kill-Switch
              </button>
              <button
                type="button"
                onClick={() =>
                  openOrDownloadArtifact('ml-poolops-vpn-killswitch-rollback.ps1', 'download')
                }
                className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25"
              >
                <Download className="h-3 w-3" />
                <span>Rollback PS1</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Windows Update Active Hours Guard & UPS/Battery Power Guard (Tier 1 #3 & #4) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Tier 1 #4: Windows Update & Active Hours Guard */}
        <section
          data-help="windows_update_guard"
          className={`flex flex-col justify-between space-y-4 rounded-xl border p-5 ${
            windowsUpdate?.pendingReboot || windowsUpdateProbeFailed
              ? 'border-amber-500/55 bg-amber-950/20'
              : 'border-slate-800 bg-[#111827]'
          }`}
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <RefreshCw className="h-4 w-4 text-sky-400" />
                <h2 className="font-display text-base font-semibold text-white">
                  Windows Update &amp; Active Hours Guard
                </h2>
              </div>
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                  windowsUpdateProbeFailed
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                    : windowsUpdate?.pendingReboot
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                      : windowsUpdate?.lastCheckedAt
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800 text-slate-300'
                }`}
              >
                {windowsUpdateProbeFailed
                  ? 'Probe Failed — Unverified'
                  : windowsUpdate?.pendingReboot
                    ? 'Reboot Pending'
                    : windowsUpdate?.lastCheckedAt
                      ? 'No Pending Reboot'
                      : 'Not Yet Checked'}
              </span>
            </div>

            {windowsUpdateProbeFailed && windowsUpdate?.probeError && (
              <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/45 bg-amber-950/30 p-3 text-xs text-amber-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <div>
                  <div className="font-semibold text-white">
                    Windows Update Probe Failed — Status Unverified
                  </div>
                  <p className="mt-0.5 text-[11px] text-amber-200/90">
                    {windowsUpdate.probeError}
                  </p>
                </div>
              </div>
            )}

            {!windowsUpdateProbeFailed && windowsUpdate?.pendingReboot && (
              <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/50 bg-amber-950/35 p-3 text-xs text-amber-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <div>
                  <div className="font-semibold text-white">
                    Windows Update Reboot Pending — Plan Manual Unlock After Restart
                  </div>
                  <p className="mt-0.5 text-[11px] text-amber-200/90">
                    Windows is waiting to restart ({windowsUpdate.pendingRebootSources.join(', ') || 'RebootRequired'}). An unattended reboot leaves your Mainnet hot wallet locked until you sign back in and unlock it.
                  </p>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <div className="text-[11px] text-slate-400">Windows Active Hours</div>
                <div className="mt-0.5 font-mono font-semibold text-white">
                  {formatHourRange(
                    windowsUpdate?.activeHoursStart ?? null,
                    windowsUpdate?.activeHoursEnd ?? null
                  )}
                </div>
                <div className="mt-0.5 text-[10px] text-slate-400">
                  {windowsUpdate?.maintenanceWindowAligned === true
                    ? 'Aligned with maintenance window'
                    : windowsUpdate?.maintenanceWindowAligned === false
                      ? 'Not aligned with maintenance window'
                      : 'Unprivileged registry check'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <div className="text-[11px] text-slate-400">Updates Pause Status</div>
                <div className="mt-0.5 font-mono font-semibold text-slate-200">
                  {windowsUpdate?.updatesPausedUntil
                    ? `Paused until ${new Date(windowsUpdate.updatesPausedUntil).toLocaleDateString()}`
                    : 'Not Paused'}
                </div>
                <div className="mt-0.5 text-[10px] text-slate-500">
                  {windowsUpdate?.lastCheckedAt
                    ? `Checked ${new Date(windowsUpdate.lastCheckedAt).toLocaleTimeString()}`
                    : 'Run check to read Windows Update keys'}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={Boolean(busyControls.win_update)}
              onClick={() =>
                void runControlAction('win_update', async () => {
                  const res = await checkWindowsUpdateGuard();
                  onStateChange(res.state);
                  setInlineNotice(
                    res.status.probeError
                      ? {
                          type: 'warn',
                          text: `Probe Failed — Unverified: ${res.status.probeError}`,
                        }
                      : {
                          type: res.status.pendingReboot ? 'warn' : 'ok',
                          text:
                            res.status.summary ||
                            (res.status.pendingReboot
                              ? 'Windows Update reboot is pending on this host.'
                              : 'No pending Windows Update reboot detected.'),
                        }
                  );
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${busyControls.win_update ? 'animate-spin' : ''}`}
              />
              <span>
                {busyControls.win_update ? 'Checking…' : 'Check Windows Update'}
              </span>
            </button>
            <button
              type="button"
              onClick={() =>
                openOrDownloadArtifact('ml-poolops-active-hours-sync.ps1', 'download')
              }
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Active Hours Sync PS1</span>
            </button>
          </div>
        </section>

        {/* Tier 1 #3: UPS / Battery Power Guard */}
        <section
          data-help="ups_power_guard"
          className={`flex flex-col justify-between space-y-4 rounded-xl border p-5 ${
            upsPower?.powerSource === 'battery' || upsPower?.powerSource === 'ups'
              ? 'border-amber-500/55 bg-amber-950/20'
              : 'border-slate-800 bg-[#111827]'
          }`}
        >
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <BatteryCharging className="h-4 w-4 text-emerald-400" />
                <h2 className="font-display text-base font-semibold text-white">
                  UPS &amp; Battery Power Guard
                </h2>
              </div>
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                  upsPower?.powerSource === 'ac'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : upsPower?.powerSource === 'battery' || upsPower?.powerSource === 'ups'
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                }`}
              >
                {upsPower?.powerSource === 'ac'
                  ? 'AC Power'
                  : upsPower?.powerSource === 'ups'
                    ? 'On UPS Battery'
                    : upsPower?.powerSource === 'battery'
                      ? 'On Battery'
                      : 'Power Unknown'}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-center font-mono text-xs">
              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-2.5">
                <div className="text-[10px] text-slate-400">Charge</div>
                <div className="mt-0.5 text-sm font-bold text-white">
                  {typeof upsPower?.batteryPercent === 'number'
                    ? `${upsPower.batteryPercent}%`
                    : 'N/A'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-2.5">
                <div className="text-[10px] text-slate-400">Est. Runtime</div>
                <div className="mt-0.5 text-sm font-bold text-sky-300">
                  {typeof upsPower?.estimatedRuntimeMinutes === 'number'
                    ? `${upsPower.estimatedRuntimeMinutes} min`
                    : 'N/A'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-2.5">
                <div className="text-[10px] text-slate-400">Quiesce Floor</div>
                <div className="mt-0.5 text-sm font-bold text-amber-300">
                  &le;{upsPower?.criticalPowerThresholdPct ?? 15}%
                </div>
              </div>
            </div>

            <div className="flex items-start justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
              <div className="text-xs">
                <div className="font-semibold text-white">
                  Auto-Quiesce Staking &amp; Daemons on Critical Battery / UPS
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Gracefully executes <span className="font-mono text-slate-300">staking_stop</span>{' '}
                  &amp; <span className="font-mono text-slate-300">node_shutdown</span> before power loss to protect LMDB &amp; wallet SQLite integrity.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(upsPower?.autoQuiesceOnCriticalPower)}
                disabled={Boolean(busyControls.ups_toggle)}
                onClick={() =>
                  void runControlAction('ups_toggle', async () => {
                    const nextVal = !Boolean(upsPower?.autoQuiesceOnCriticalPower);
                    const next = await updateUpsPowerConfig({
                      autoQuiesceOnCriticalPower: nextVal,
                    });
                    onStateChange(next);
                  })
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  upsPower?.autoQuiesceOnCriticalPower ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    upsPower?.autoQuiesceOnCriticalPower ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs text-slate-300">
              <label className="flex flex-1 items-center gap-2">
                <span className="whitespace-nowrap text-[11px] text-slate-400">
                  Critical Threshold (%):
                </span>
                <input
                  type="range"
                  min={5}
                  max={50}
                  step={1}
                  value={upsThresholdDraft}
                  onChange={(e) => setUpsThresholdDraft(Number(e.target.value))}
                  className="w-full"
                />
                <span className="w-10 text-right font-mono font-semibold text-white">
                  {upsThresholdDraft}%
                </span>
              </label>
              <button
                type="button"
                disabled={Boolean(busyControls.ups_threshold)}
                onClick={() =>
                  void runControlAction('ups_threshold', async () => {
                    const next = await updateUpsPowerConfig({
                      criticalPowerThresholdPct: upsThresholdDraft,
                    });
                    onStateChange(next);
                    setInlineNotice({
                      type: 'ok',
                      text: `Saved critical UPS/battery threshold (${upsThresholdDraft}%).`,
                    });
                  })
                }
                className="rounded-md border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                {busyControls.ups_threshold ? 'Saving…' : 'Save Threshold'}
              </button>
            </div>

            {upsPower?.lastPowerEvent && (
              <div className="font-mono text-[10px] text-slate-400">
                Last power event: {upsPower.lastPowerEvent}
                {upsPower.lastPowerEventAt
                  ? ` (${new Date(upsPower.lastPowerEventAt).toLocaleTimeString()})`
                  : ''}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Out-of-Band Critical Alerting & HUD Security Controls (Tier 1 #5 & #6) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Tier 1 #5: Out-of-Band Critical Alerting */}
        <section
          data-help="out_of_band_alerts"
          className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-sky-400" />
              <div>
                <h2 className="font-display text-base font-semibold text-white">
                  Out-of-Band Critical Alerting (Webhook / Telegram / Discord)
                </h2>
                <p className="text-[11px] text-slate-400">
                  Receive off-PC critical alerts with DPAPI-sealed secrets, cooldowns, quiet hours, and strict PII/balance redaction.
                </p>
              </div>
            </div>
            <span
              className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                alertStatus?.configuredSecretSaved
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-slate-800 text-slate-400'
              }`}
            >
              {alertStatus?.configuredSecretSaved ? 'Secret Saved (DPAPI)' : 'No Secret Saved'}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
              <span className="font-medium text-white">Enable Out-of-Band Alerts</span>
              <input
                type="checkbox"
                checked={alertEnabledDraft}
                onChange={(e) => {
                  setAlertFormDirty(true);
                  setAlertEnabledDraft(e.target.checked);
                }}
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
              <span className="text-slate-300">Provider</span>
              <select
                value={alertProviderDraft}
                onChange={(e) => {
                  setAlertFormDirty(true);
                  setAlertProviderDraft(e.target.value as AlertNotifierProvider);
                }}
                className="rounded border border-slate-700 bg-[#111827] px-2 py-1 text-xs text-white"
              >
                <option value="none">None (Disabled)</option>
                <option value="webhook">HTTPS Webhook</option>
                <option value="telegram">Telegram Bot</option>
                <option value="discord">Discord Webhook</option>
              </select>
            </label>
          </div>

          <div className="space-y-2.5 text-xs">
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label htmlFor="alert-secret-input" className="text-[11px] font-medium text-slate-300">
                  {alertProviderDraft === 'telegram'
                    ? 'Telegram Bot Token (Write-Only — Never Echoed)'
                    : 'HTTPS Webhook URL (Write-Only — Never Echoed)'}
                </label>
                {alertStatus?.configuredSecretSaved && (
                  <button
                    type="button"
                    disabled={Boolean(busyControls.alerts_clear)}
                    onClick={() =>
                      void runControlAction('alerts_clear', async () => {
                        const res = await updateAlertNotifierConfig({ clearSecret: true });
                        onStateChange(res.state);
                        setAlertSecretDraft('');
                        setInlineNotice({
                          type: 'info',
                          text: 'Cleared stored DPAPI alert secret.',
                        });
                      })
                    }
                    className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                  >
                    Clear Secret
                  </button>
                )}
              </div>
              <input
                id="alert-secret-input"
                type="password"
                value={alertSecretDraft}
                onChange={(e) => {
                  setAlertFormDirty(true);
                  setAlertSecretDraft(e.target.value);
                }}
                placeholder={
                  alertStatus?.configuredSecretSaved
                    ? '•••••••• (leave blank to keep saved DPAPI secret, or type new secret)'
                    : alertProviderDraft === 'telegram'
                      ? '123456789:ABCdef...'
                      : 'https://...'
                }
                className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-white placeholder-slate-500"
              />
            </div>

            {alertProviderDraft === 'telegram' && (
              <div className="space-y-1">
                <label htmlFor="alert-telegram-chat" className="text-[11px] font-medium text-slate-300">
                  Telegram Chat ID
                </label>
                <input
                  id="alert-telegram-chat"
                  type="text"
                  value={alertTelegramChatIdDraft}
                  onChange={(e) => {
                    setAlertFormDirty(true);
                    setAlertTelegramChatIdDraft(e.target.value);
                  }}
                  placeholder="-1001234567890"
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-white placeholder-slate-500"
                />
              </div>
            )}

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2">
                <span className="text-[11px] text-slate-300">Cooldown (sec)</span>
                <input
                  type="number"
                  min={30}
                  max={86400}
                  value={alertCooldownDraft}
                  onChange={(e) => {
                    setAlertFormDirty(true);
                    setAlertCooldownDraft(Number(e.target.value));
                  }}
                  className="w-20 rounded border border-slate-700 bg-[#111827] px-2 py-0.5 text-right font-mono text-xs text-white"
                />
              </label>

              <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px] text-slate-200">
                <input
                  type="checkbox"
                  checked={alertRedactDraft}
                  onChange={(e) => {
                    setAlertFormDirty(true);
                    setAlertRedactDraft(e.target.checked);
                  }}
                />
                <span>Redact Addresses &amp; Balances</span>
              </label>

              <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px] text-slate-200">
                <input
                  type="checkbox"
                  checked={alertRespectQuietDraft}
                  onChange={(e) => {
                    setAlertFormDirty(true);
                    setAlertRespectQuietDraft(e.target.checked);
                  }}
                />
                <span>Respect Maintenance Quiet Hours</span>
              </label>

              <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px] text-slate-200">
                <input
                  type="checkbox"
                  checked={alertUrgentOverrideDraft}
                  onChange={(e) => {
                    setAlertFormDirty(true);
                    setAlertUrgentOverrideDraft(e.target.checked);
                  }}
                />
                <span>CRITICAL Overrides Quiet Hours</span>
              </label>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">Subscribed Alert Events</div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {ALERT_EVENT_OPTIONS.map((evt) => {
                  const checked = alertEventsDraft.includes(evt.id);
                  return (
                    <label
                      key={evt.id}
                      className="flex cursor-pointer items-center gap-2 rounded border border-slate-800 bg-[#0b1120] px-2.5 py-1.5 text-[11px] text-slate-200 hover:border-slate-700"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setAlertFormDirty(true);
                          setAlertEventsDraft((prev) =>
                            checked ? prev.filter((x) => x !== evt.id) : [...prev, evt.id]
                          );
                        }}
                      />
                      <span className="truncate">{evt.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="font-mono text-[10px] text-slate-400">
              {alertStatus?.lastSentAt
                ? `Last sent: ${new Date(alertStatus.lastSentAt).toLocaleTimeString()}`
                : 'No alerts sent yet'}
              {alertStatus?.lastError && (
                <span className="ml-2 text-rose-300">· Last error: {alertStatus.lastError}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={Boolean(busyControls.alerts_save)}
                onClick={() =>
                  void runControlAction('alerts_save', async () => {
                    const res = await updateAlertNotifierConfig({
                      enabled: alertEnabledDraft,
                      provider: alertProviderDraft,
                      ...(alertSecretDraft.trim() ? { secretUrlOrToken: alertSecretDraft.trim() } : {}),
                      telegramChatId: alertTelegramChatIdDraft.trim(),
                      cooldownSeconds: Math.max(30, Math.round(alertCooldownDraft || 300)),
                      respectQuietHours: alertRespectQuietDraft,
                      urgentOverrideQuietHours: alertUrgentOverrideDraft,
                      redactAddressesAndBalances: alertRedactDraft,
                      subscribedEvents: alertEventsDraft,
                    });
                    onStateChange(res.state);
                    setAlertSecretDraft('');
                    setAlertFormDirty(false);
                    setInlineNotice({
                      type: 'ok',
                      text: 'Saved out-of-band alerting settings.',
                    });
                  })
                }
                className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                {busyControls.alerts_save ? 'Saving…' : 'Save Alerts'}
              </button>
              <button
                type="button"
                disabled={Boolean(busyControls.alerts_test)}
                onClick={() =>
                  void runControlAction('alerts_test', async () => {
                    const res = await sendTestAlert();
                    setInlineNotice({
                      type: res.ok && res.delivered ? 'ok' : 'err',
                      text: res.error || res.message,
                    });
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                <span>{busyControls.alerts_test ? 'Sending…' : 'Send Test Alert'}</span>
              </button>
            </div>
          </div>
        </section>

        {/* Tier 1 #6: HUD Security Controls */}
        <section
          data-help="hud_security_controls"
          className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-emerald-400" />
              <div>
                <h2 className="font-display text-base font-semibold text-white">
                  HUD Security &amp; Privacy Lock
                </h2>
                <p className="text-[11px] text-slate-400">
                  Protects seeds, balances, and QR codes on screen without interrupting background PoS block signing.
                </p>
              </div>
            </div>
            <span
              className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                !isElectron
                  ? 'border-slate-700 bg-slate-800 text-slate-300'
                  : contentProtectionActive
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-amber-500/40 bg-amber-500/15 text-amber-200'
              }`}
            >
              {!isElectron
                ? 'Browser Mode'
                : contentProtectionActive
                  ? 'Capture Blocked'
                  : 'Capture Allowed'}
            </span>
          </div>

          <div className="divide-y divide-slate-800/80">
            <div className="flex items-start justify-between gap-3 py-3 first:pt-0">
              <div className="space-y-0.5 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-white">
                  <EyeOff className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Anti-Screen-Capture (setContentProtection)</span>
                </div>
                <p className="text-[11px] text-slate-400">
                  Blocks Windows Recall, screen-capture tools, and screen sharing from recording your HUD window.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={hudSecurity.contentProtectionEnabled}
                disabled={Boolean(busyControls.hud_content_protection)}
                onClick={() => {
                  const nextVal = !hudSecurity.contentProtectionEnabled;
                  applyHudSecurityPatch(
                    'content_protection',
                    { contentProtectionEnabled: nextVal },
                    `Anti-screen-capture ${nextVal ? 'enabled' : 'disabled'}.`
                  );
                }}
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  hudSecurity.contentProtectionEnabled ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    hudSecurity.contentProtectionEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 py-3 text-xs">
              <div>
                <div className="font-semibold text-white">HUD Idle Lock Timeout</div>
                <p className="text-[11px] text-slate-400">
                  Locks the HUD view &amp; wipes clipboard after inactivity (wallet-rpc-daemon keeps staking).
                </p>
              </div>
              <select
                aria-label="HUD Idle Lock Timeout"
                value={hudSecurity.idleLockMinutes}
                disabled={Boolean(busyControls.hud_idle_lock)}
                onChange={(e) => {
                  const mins = Number(e.target.value);
                  applyHudSecurityPatch(
                    'idle_lock',
                    { idleLockMinutes: mins },
                    mins === 0 ? 'HUD idle lock turned off.' : `HUD idle lock set to ${mins} minutes.`
                  );
                }}
                className="rounded-lg border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white"
              >
                <option value={0}>Off</option>
                <option value={5}>5 min</option>
                <option value={15}>15 min</option>
                <option value={30}>30 min</option>
                <option value={60}>60 min</option>
              </select>
            </div>

            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">Lock HUD on Windows Lock Screen</div>
                <p className="text-[11px] text-slate-400">
                  Closes sensitive modals, clears clipboard, and locks the HUD overlay whenever Windows locks (Win+L).
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={hudSecurity.lockOnWindowsLockScreen}
                disabled={Boolean(busyControls.hud_win_lock)}
                onClick={() => {
                  const nextVal = !hudSecurity.lockOnWindowsLockScreen;
                  applyHudSecurityPatch(
                    'win_lock',
                    { lockOnWindowsLockScreen: nextVal },
                    `Lock HUD on Windows Lock Screen ${nextVal ? 'enabled' : 'disabled'}.`
                  );
                }}
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  hudSecurity.lockOnWindowsLockScreen ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    hudSecurity.lockOnWindowsLockScreen ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-start justify-between gap-3 py-3 last:pb-0">
              <div className="space-y-0.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-white">Close Button Minimizes to Tray</span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${closeToTrayBadge.cls}`}
                  >
                    {closeToTrayBadge.label}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400">
                  Clicking the window X button hides the HUD to the Windows 11 system tray instead of closing the interface.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={closeToTrayEnabled}
                disabled={Boolean(busyControls.hud_close_to_tray)}
                onClick={() => {
                  const nextVal = !closeToTrayEnabled;
                  applyHudSecurityPatch(
                    'close_to_tray',
                    { closeToTrayOnClose: nextVal },
                    `Close-to-tray ${nextVal ? 'enabled' : 'disabled'}.`
                  );
                }}
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  closeToTrayEnabled ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    closeToTrayEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* Tier 2 #12: Continuous Runtime Binary Integrity Verification (Post-Install Defense) */}
      {(() => {
        const binMeta = getBinaryIntegrityBadgeMeta(
          binaryIntegrity.status,
          binaryIntegrity.config.enabled
        );
        const hasExistingBaseline = Boolean(
          binaryIntegrity.baselineRecordedAt ||
            binaryIntegrity.status === 'mismatch' ||
            binaryIntegrity.entries.some((entry) => Boolean(entry.expectedSha256))
        );

        const handleToggleBinaryEnabled = () => {
          const nextVal = !binaryIntegrity.config.enabled;
          const exec = () =>
            runControlAction('bin_enabled', async () => {
              const next = await updateBinaryIntegrityConfig({ enabled: nextVal });
              onStateChange(next);
              setBinaryIntegrityNotice({
                text: `Runtime Binary Integrity Verification ${nextVal ? 'enabled' : 'disabled'}.`,
                tone: nextVal ? 'ok' : 'warn',
              });
            });
          if (!nextVal) {
            requestOrRunMainnetDisable(
              true,
              {
                title: 'Disable Runtime Binary Integrity Verification?',
                description:
                  'Disabling continuous SHA-256 verification stops detecting post-install tampering of node-daemon.exe, wallet-rpc-daemon.exe, and ml-poolops-watchdog.ps1 on Live Mainnet.',
                confirmLabel: 'Disable Verification',
              },
              exec
            );
            return;
          }
          void exec();
        };

        const handleTogglePreOpGate = () => {
          const nextVal = !binaryIntegrity.config.enforcePreOpGate;
          const exec = () =>
            runControlAction('bin_preop', async () => {
              const next = await updateBinaryIntegrityConfig({ enforcePreOpGate: nextVal });
              onStateChange(next);
              setBinaryIntegrityNotice({
                text: nextVal
                  ? 'Fail-Closed Pre-Op Gate enabled — hot-wallet unlock, pool creation, and tx broadcast will block on any SHA-256 mismatch.'
                  : 'Fail-Closed Pre-Op Gate disabled (alert-only mode on binary mismatch).',
                tone: nextVal ? 'ok' : 'warn',
              });
            });
          if (!nextVal) {
            requestOrRunMainnetDisable(
              true,
              {
                title: 'Disable Fail-Closed Pre-Op Gate on Live Mainnet?',
                description:
                  'Disabling the Fail-Closed Pre-Op Gate allows hot-wallet unlock, pool creation, and signed transaction broadcast to proceed even if a binary SHA-256 mismatch is detected.',
                confirmLabel: 'Disable Pre-Op Gate',
              },
              exec
            );
            return;
          }
          void exec();
        };

        const handleVerifyBinaries = () => {
          void runControlAction('bin_verify', async () => {
            const res = await verifyBinaryIntegrityNow();
            onStateChange(res.state);
            const st = res.status.status;
            const tone: 'ok' | 'info' | 'warn' | 'err' =
              st === 'mismatch'
                ? 'err'
                : st === 'unbaselined'
                  ? 'warn'
                  : st === 'verified'
                    ? 'ok'
                    : 'info';
            setBinaryIntegrityNotice({
              text: res.status.summary || `Binary integrity verification status: ${st}.`,
              tone,
            });
          });
        };

        const runBaselineCall = (confirmOverwrite: boolean) =>
          runControlAction('bin_baseline', async () => {
            const res = await baselineBinaryIntegrityNow({ confirmOverwrite });
            onStateChange(res.state);
            const st = res.status.status;
            const tone: 'ok' | 'info' | 'warn' | 'err' =
              st === 'mismatch'
                ? 'err'
                : st === 'verified'
                  ? 'ok'
                  : st === 'unbaselined'
                    ? 'warn'
                    : 'info';
            setBinaryIntegrityNotice({
              text:
                res.status.summary ||
                'Recorded DPAPI-sealed SHA-256 baseline for detected binaries.',
              tone,
            });
          });

        const handleBaselineBinaries = () => {
          if (hasExistingBaseline) {
            setMainnetConfirm({
              title: 'Overwrite Existing DPAPI Binary Integrity Baseline?',
              description:
                'A sealed SHA-256 baseline or tampered manifest already exists on disk. Only overwrite this baseline after you intentionally upgraded and verified official node-daemon.exe, wallet-rpc-daemon.exe, and ml-poolops-watchdog.ps1 binaries against official SHA256SUMS.',
              confirmLabel: 'Overwrite Baseline',
              cancelLabel: 'Keep Existing Baseline',
              action: () => runBaselineCall(true),
            });
            return;
          }
          void runBaselineCall(false);
        };

        return (
          <section
            data-help="security_binary_integrity"
            className={`space-y-4 rounded-xl border p-5 ${
              binaryIntegrity.status === 'mismatch'
                ? 'border-rose-500/65 bg-rose-950/25'
                : binaryIntegrity.status === 'unbaselined'
                  ? 'border-amber-500/45 bg-amber-950/10'
                  : 'border-slate-800 bg-[#111827]'
            }`}
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <ShieldCheck
                    className={`h-5 w-5 ${
                      binaryIntegrity.status === 'mismatch'
                        ? 'text-rose-400'
                        : binaryIntegrity.status === 'verified'
                          ? 'text-emerald-400'
                          : 'text-amber-400'
                    }`}
                  />
                  <h2 className="font-display text-base font-semibold text-white">
                    Runtime Binary Integrity Verification (Post-Install Defense)
                  </h2>
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${binMeta.badgeClass}`}
                  >
                    {binMeta.label}
                  </span>
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                      binaryIntegrity.manifestSealedWithDpapi
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800 text-slate-300'
                    }`}
                  >
                    {binaryIntegrity.manifestSealedWithDpapi
                      ? 'DPAPI Sealed Manifest'
                      : 'Manifest Not DPAPI Sealed'}
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  Continuously hashes <span className="font-mono text-slate-300">node-daemon.exe</span>,{' '}
                  <span className="font-mono text-slate-300">wallet-rpc-daemon.exe</span>, and{' '}
                  <span className="font-mono text-slate-300">ml-poolops-watchdog.ps1</span> against a DPAPI-sealed SHA-256 baseline and checks live running executable paths.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={Boolean(busyControls.bin_verify)}
                  onClick={handleVerifyBinaries}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${busyControls.bin_verify ? 'animate-spin' : ''}`}
                  />
                  <span>
                    {busyControls.bin_verify ? 'Verifying…' : 'Verify Binaries Now'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyControls.bin_baseline)}
                  onClick={handleBaselineBinaries}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/45 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 whitespace-nowrap hover:bg-amber-500/25 disabled:opacity-50"
                >
                  <Shield className="h-3.5 w-3.5" />
                  <span>
                    {busyControls.bin_baseline
                      ? 'Baselining…'
                      : 'Baseline Current Binaries'}
                  </span>
                </button>
              </div>
            </div>

            {binaryIntegrityNotice && (
              <div
                className={`rounded-lg border px-3.5 py-2 text-xs ${
                  binaryIntegrityNotice.tone === 'err'
                    ? 'border-rose-500/50 bg-rose-950/35 text-rose-200'
                    : binaryIntegrityNotice.tone === 'warn'
                      ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                      : binaryIntegrityNotice.tone === 'ok'
                        ? 'border-emerald-500/40 bg-emerald-950/25 text-emerald-200'
                        : 'border-slate-700 bg-slate-900/70 text-slate-200'
                }`}
              >
                {binaryIntegrityNotice.text}
              </div>
            )}

            {/* Critical Binary Mismatch Alert Banner */}
            {binaryIntegrity.status === 'mismatch' && (
              <div className="flex items-start gap-2.5 rounded-lg border border-rose-500/70 bg-rose-950/50 p-3.5 text-xs text-rose-100">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div className="space-y-1">
                  <div className="font-semibold text-white">
                    CRITICAL: Post-Install Binary SHA-256 Mismatch Detected
                    {binaryIntegrity.mismatchedFiles.length > 0
                      ? ` (${binaryIntegrity.mismatchedFiles.join(', ')})`
                      : ''}
                  </div>
                  <p className="text-[11px] text-rose-200">
                    {binaryIntegrity.summary} Do NOT unlock your hot wallet or broadcast transactions until you confirm an intentional verified upgrade or restore official binaries.
                  </p>
                </div>
              </div>
            )}

            {/* Last Blocked Pre-Op Warning Banner */}
            {binaryIntegrity.lastBlockedOperation && (
              <div className="flex items-start gap-2.5 rounded-lg border border-rose-500/55 bg-rose-950/35 p-3 text-xs text-rose-100">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <div className="font-semibold text-white">
                    Fail-Closed Pre-Op Gate Blocked Operation:{' '}
                    <span className="font-mono text-rose-200">
                      {binaryIntegrity.lastBlockedOperation}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-rose-200/90">
                    Blocked at{' '}
                    <span className="font-mono">
                      {binaryIntegrity.lastBlockedAt
                        ? new Date(binaryIntegrity.lastBlockedAt).toLocaleString()
                        : 'recent check'}
                    </span>{' '}
                    due to an unresolved binary integrity mismatch.
                  </p>
                </div>
              </div>
            )}

            {/* Metadata Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3.5 py-2 font-mono text-[11px] text-slate-400">
              <span>
                Baseline Recorded:{' '}
                <strong className="text-slate-200">
                  {binaryIntegrity.baselineRecordedAt
                    ? new Date(binaryIntegrity.baselineRecordedAt).toLocaleString()
                    : 'Not baselined yet'}
                </strong>
              </span>
              <span>
                Last Verified:{' '}
                <strong className="text-slate-200">
                  {binaryIntegrity.lastVerifiedAt
                    ? new Date(binaryIntegrity.lastVerifiedAt).toLocaleTimeString()
                    : 'Never'}
                </strong>
              </span>
            </div>

            {/* 3 Monitored Artifacts Table */}
            <div className="overflow-x-auto rounded-lg border border-slate-800 bg-[#0b1120]">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-[10px] uppercase tracking-wider text-slate-400">
                    <th className="px-3 py-2 font-semibold">Artifact</th>
                    <th className="px-3 py-2 font-semibold">Status</th>
                    <th className="px-3 py-2 font-semibold">Expected SHA-256</th>
                    <th className="px-3 py-2 font-semibold">Observed SHA-256</th>
                    <th className="px-3 py-2 font-semibold">Running Process</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80 text-[11px]">
                  {binaryEntries.map((entry) => {
                    const entryMeta = getBinaryIntegrityBadgeMeta(entry.status, true);
                    const procBadge =
                      entry.runningProcessMatches === true
                        ? {
                            label: 'Path Matched',
                            cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
                          }
                        : entry.runningProcessMatches === false
                          ? {
                              label: 'Path Mismatch',
                              cls: 'border-rose-500/55 bg-rose-500/20 text-rose-200',
                            }
                          : {
                              label: 'Not Running / N/A',
                              cls: 'border-slate-700 bg-slate-800 text-slate-400',
                            };
                    return (
                      <tr key={entry.kind} className="align-top">
                        <td className="px-3 py-2.5">
                          <div className="font-mono font-semibold text-white">
                            {entry.fileName}
                            {entry.version ? (
                              <span className="ml-1.5 text-[10px] font-normal text-slate-400">
                                ({entry.version})
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 text-[10px] text-slate-400">{entry.detail}</div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span
                            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${entryMeta.badgeClass}`}
                          >
                            {entryMeta.label}
                          </span>
                        </td>
                        <td
                          className="px-3 py-2.5 font-mono text-[11px] text-slate-300 whitespace-nowrap"
                          title={entry.expectedSha256 || 'No baseline SHA-256 recorded'}
                        >
                          {truncateSha256(entry.expectedSha256)}
                        </td>
                        <td
                          className={`px-3 py-2.5 font-mono text-[11px] whitespace-nowrap ${
                            entry.status === 'mismatch'
                              ? 'font-semibold text-rose-300'
                              : entry.status === 'verified'
                                ? 'text-emerald-300'
                                : 'text-slate-300'
                          }`}
                          title={entry.observedSha256 || 'No observed SHA-256'}
                        >
                          {truncateSha256(entry.observedSha256)}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span
                            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${procBadge.cls}`}
                            title={entry.runningExePath || 'Process not detected'}
                          >
                            {procBadge.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Binary Integrity & Fail-Closed Pre-Op Gate Toggles */}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="flex items-start justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
                <div className="space-y-0.5 text-xs">
                  <div className="font-semibold text-white">
                    Enable Continuous Binary Integrity Verification
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Re-hashes Mintlayer Core daemons and the PowerShell watchdog periodically against your DPAPI-sealed manifest.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Enable Continuous Binary Integrity Verification"
                  aria-checked={binaryIntegrity.config.enabled}
                  disabled={Boolean(busyControls.bin_enabled)}
                  onClick={handleToggleBinaryEnabled}
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                    binaryIntegrity.config.enabled ? 'bg-emerald-600' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      binaryIntegrity.config.enabled ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              <div
                data-help="security_binary_preop_gate"
                className="flex items-start justify-between gap-3 rounded-lg border border-emerald-500/30 bg-[#0b1120] p-3.5"
              >
                <div className="space-y-0.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2 font-semibold text-white">
                    <span>Fail-Closed Pre-Op Gate</span>
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${
                        binaryIntegrity.config.enforcePreOpGate
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          : 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                      }`}
                    >
                      {binaryIntegrity.config.enforcePreOpGate ? 'Fail-Closed Active' : 'Alert-Only'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Blocks hot-wallet unlock, pool creation, and signed transaction broadcast whenever any baselined binary has a SHA-256 or running-process mismatch.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Fail-Closed Pre-Op Gate"
                  aria-checked={binaryIntegrity.config.enforcePreOpGate}
                  disabled={Boolean(busyControls.bin_preop)}
                  onClick={handleTogglePreOpGate}
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                    binaryIntegrity.config.enforcePreOpGate ? 'bg-emerald-600' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      binaryIntegrity.config.enforcePreOpGate ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>
          </section>
        );
      })()}

      {/* Collapsible Tier 3 Panel: Advanced / Optional Protections (#15 Tor/SOCKS5h + #16 Spend Guard & Ransomware Canary) */}
      {(() => {
        const spendMeta = getSpendGuardBadgeMeta(spendGuard.status);
        const canaryMeta = getCanaryBadgeMeta(ransomwareCanary.status);
        const proxyStatusBadge =
          !outboundProxy.config.enabled || outboundProxy.config.mode === 'direct'
            ? {
                label: 'Direct (Opt-In Off)',
                cls: 'border-slate-700 bg-slate-800 text-slate-300',
              }
            : outboundProxy.lastReachable === true
              ? {
                  label:
                    typeof outboundProxy.lastLatencyMs === 'number'
                      ? `SOCKS5h Reachable (${outboundProxy.lastLatencyMs} ms)`
                      : 'SOCKS5h Reachable',
                  cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
                }
              : outboundProxy.lastReachable === false
                ? {
                    label: outboundProxy.config.failClosedWhenProxyDown
                      ? 'Proxy Unreachable (Fail-Closed)'
                      : 'Proxy Unreachable',
                    cls: 'border-rose-500/50 bg-rose-500/15 text-rose-300',
                  }
                : {
                    label: 'SOCKS5h Enabled (Untested)',
                    cls: 'border-sky-500/40 bg-sky-500/15 text-sky-200',
                  };

        const handleSaveProxy = () => {
          const parsedPort = Math.round(Number(proxyPortDraft));
          if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            setProxyInlineError('Port must be an integer between 1 and 65535 (e.g., 9050 for Tor).');
            return;
          }
          setProxyInlineError(null);
          void runControlAction('proxy_save', async () => {
            const payload: Partial<OutboundProxyConfig> = {
              enabled: proxyEnabledDraft,
              mode: proxyEnabledDraft ? 'socks5h' : 'direct',
              host: proxyHostDraft,
              port: parsedPort,
              applyToIndexer: proxyIndexerDraft,
              applyToReleaseChecks: proxyReleaseDraft,
              failClosedWhenProxyDown: proxyFailClosedDraft,
            };
            const next = await updateOutboundProxyConfig(payload);
            onStateChange(next);
            setProxyFormDirty(false);
            setInlineNotice({
              type: 'ok',
              text: proxyEnabledDraft
                ? `Saved loopback SOCKS5h proxy (${proxyHostDraft}:${parsedPort}).`
                : 'Saved outbound proxy setting (Direct HTTPS).',
            });
          });
        };

        const handleTestProxy = () => {
          const parsedPort = Math.round(Number(proxyPortDraft));
          if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            setProxyInlineError('Enter a valid loopback port (1–65535) before testing.');
            return;
          }
          setProxyInlineError(null);
          void runControlAction('proxy_test', async () => {
            const res = await testOutboundProxyNow({
              host: proxyHostDraft,
              port: parsedPort,
            });
            onStateChange(res.state);
            setProxyTestFeedback({
              reachable: res.reachable,
              latencyMs: res.latencyMs,
              error: res.error,
            });
            setInlineNotice({
              type: res.reachable ? 'ok' : 'warn',
              text: res.reachable
                ? `SOCKS5h handshake succeeded on ${proxyHostDraft}:${parsedPort}${
                    typeof res.latencyMs === 'number' ? ` (${res.latencyMs} ms)` : ''
                  }.`
                : `SOCKS5h handshake failed on ${proxyHostDraft}:${parsedPort}: ${
                    res.error || 'Proxy unreachable'
                  }`,
            });
          });
        };

        const handleSaveSpendGuard = () => {
          const minDrop = Number(minDropDraft);
          const lagPolls = Math.round(Number(lagPollsDraft));
          if (!Number.isFinite(minDrop) || minDrop <= 0) {
            setSpendInlineError('Min Unexpected Drop (MLT) must be a positive number.');
            return;
          }
          if (!Number.isInteger(lagPolls) || lagPolls < 1 || lagPolls > 10) {
            setSpendInlineError('Confirmation Lag Polls must be an integer between 1 and 10.');
            return;
          }
          setSpendInlineError(null);

          const persistSpendGuard = () =>
            runControlAction('spend_save', async () => {
              const next = await updateWalletSpendCanaryConfig({
                spendGuardEnabled: spendEnabledDraft,
                minUnexpectedDropMlt: minDrop,
                confirmationLagPolls: lagPolls,
                autoLockOnUnexpectedSpend: spendAutoLockDraft,
              });
              onStateChange(next);
              setSpendFormDirty(false);
              setInlineNotice({
                type: 'ok',
                text: 'Saved Out-of-Band Wallet Spend Guard settings.',
              });
            });

          if (
            isMainnet &&
            spendAutoLockDraft &&
            !spendCanaryConfig.autoLockOnUnexpectedSpend
          ) {
            setMainnetConfirm({
              title: 'Enable Auto-Lock Wallet & Stop Staking on Unexpected Spend?',
              description:
                'This guard is alert-only by default to prevent surprise staking halts. Enabling Auto-Lock will automatically invoke wallet_lock_private_keys and staking_stop on Live Mainnet if an unexpected spendable drop exceeds your threshold across consecutive polls.',
              confirmLabel: 'Enable Auto-Lock',
              cancelLabel: 'Keep Alert-Only',
              action: persistSpendGuard,
            });
            return;
          }
          void persistSpendGuard();
        };

        const handleToggleCanaryAutoLock = () => {
          const nextVal = !spendCanaryConfig.autoLockOnCanaryTrip;
          setCanaryInlineError(null);
          const exec = () =>
            runControlAction('canary_autolock', async () => {
              const next = await updateWalletSpendCanaryConfig({
                autoLockOnCanaryTrip: nextVal,
              });
              onStateChange(next);
              setInlineNotice({
                type: 'ok',
                text: `Ransomware Canary auto-lock ${nextVal ? 'enabled' : 'disabled (alert-only)'}.`,
              });
            });

          if (isMainnet && nextVal) {
            setMainnetConfirm({
              title: 'Enable Auto-Lock Wallet & Stop Staking on Canary Trip?',
              description:
                'Ransomware Canary is alert-only by default so unexpected local file edits do not halt Mainnet staking unexpectedly. Enabling Auto-Lock invokes wallet_lock_private_keys and staking_stop immediately if the canary is modified, deleted, or ransomware extensions appear in user-data.',
              confirmLabel: 'Enable Canary Auto-Lock',
              cancelLabel: 'Keep Alert-Only',
              action: exec,
            });
            return;
          }
          void exec();
        };

        return (
          <section
            className={`rounded-xl border ${
              tier3CriticalAlert
                ? 'border-rose-500/65 bg-rose-950/20'
                : 'border-slate-800 bg-[#111827]'
            }`}
          >
            <button
              type="button"
              aria-expanded={tier3Expanded}
              onClick={() => setTier3Expanded((prev) => !prev)}
              className="flex w-full flex-wrap items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-slate-900/40"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  {tier3Expanded ? (
                    <ChevronDown className="h-4 w-4 text-slate-400" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400" />
                  )}
                  <ShieldAlert
                    className={`h-4 w-4 ${
                      tier3CriticalAlert ? 'text-rose-400' : 'text-sky-400'
                    }`}
                  />
                  <h2 className="font-display text-base font-semibold text-white">
                    Advanced / Optional Protections (Tier 3)
                  </h2>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${proxyStatusBadge.cls}`}
                  >
                    {outboundProxy.config.enabled ? 'SOCKS5h On' : 'Proxy Off'}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${spendMeta.badgeClass}`}
                  >
                    Spend: {spendMeta.label}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${canaryMeta.badgeClass}`}
                  >
                    Canary: {canaryMeta.label}
                  </span>
                </div>
                <p className="pl-6 text-xs text-slate-400">
                  Opt-in Tor/SOCKS5h loopback routing for indexer &amp; GitHub checks, out-of-band unauthorized wallet spend monitoring, and isolated ransomware canary integrity verification.
                </p>
              </div>
              <span className="font-mono text-[11px] font-semibold text-sky-300">
                {tier3Expanded ? 'Collapse Panel' : 'Expand Advanced'}
              </span>
            </button>

            {tier3Expanded && (
              <div className="space-y-5 border-t border-slate-800 p-5">
                {/* A) Opt-In Tor / SOCKS5h Outbound Indexer Proxy */}
                <div
                  data-help="vpn_socks5_proxy"
                  className="space-y-4 rounded-xl border border-slate-800 bg-[#0b1120] p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-800 pb-3">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Globe className="h-4 w-4 text-sky-400" />
                        <h3 className="text-sm font-semibold text-white">
                          Opt-In Tor / SOCKS5h Outbound Indexer &amp; Release Proxy
                        </h3>
                        <span
                          className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${proxyStatusBadge.cls}`}
                        >
                          {proxyStatusBadge.label}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400">
                        Routes external indexer queries and GitHub release checks through a local loopback SOCKS5h daemon (with remote DNS resolution). Never affects local 127.0.0.1 node or wallet RPCs.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="Enable Loopback SOCKS5h Proxy"
                      aria-checked={proxyEnabledDraft}
                      disabled={Boolean(busyControls.proxy_save)}
                      onClick={() => {
                        setProxyFormDirty(true);
                        setProxyEnabledDraft((prev) => !prev);
                      }}
                      className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                        proxyEnabledDraft ? 'bg-emerald-600' : 'bg-slate-700'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                          proxyEnabledDraft ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>

                  {proxyInlineError && (
                    <div className="rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
                      {proxyInlineError}
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-3 md:grid-cols-12 text-xs">
                    <div className="space-y-1 md:col-span-4">
                      <label
                        htmlFor="proxy-loopback-host"
                        className="block text-[11px] font-medium text-slate-300"
                      >
                        Loopback Host (Strictly Local)
                      </label>
                      <select
                        id="proxy-loopback-host"
                        value={proxyHostDraft}
                        disabled={Boolean(busyControls.proxy_save || busyControls.proxy_test)}
                        onChange={(e) => {
                          setProxyFormDirty(true);
                          setProxyHostDraft(e.target.value as '127.0.0.1' | '::1');
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                      >
                        <option value="127.0.0.1">127.0.0.1 (IPv4 Loopback)</option>
                        <option value="::1">::1 (IPv6 Loopback)</option>
                      </select>
                    </div>

                    <div className="space-y-1 md:col-span-4">
                      <div className="flex items-center justify-between">
                        <label
                          htmlFor="proxy-loopback-port"
                          className="text-[11px] font-medium text-slate-300"
                        >
                          SOCKS5h Port
                        </label>
                        <div className="flex items-center gap-1 font-mono text-[10px]">
                          <button
                            type="button"
                            onClick={() => {
                              setProxyFormDirty(true);
                              setProxyPortDraft(9050);
                            }}
                            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:text-white"
                          >
                            9050 Tor
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setProxyFormDirty(true);
                              setProxyPortDraft(9150);
                            }}
                            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:text-white"
                          >
                            9150 Browser
                          </button>
                        </div>
                      </div>
                      <input
                        id="proxy-loopback-port"
                        type="number"
                        min={1}
                        max={65535}
                        value={proxyPortDraft}
                        disabled={Boolean(busyControls.proxy_save || busyControls.proxy_test)}
                        onChange={(e) => {
                          setProxyFormDirty(true);
                          setProxyPortDraft(Number(e.target.value));
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                      />
                    </div>

                    <div className="flex flex-col justify-end space-y-1 md:col-span-4">
                      <div className="text-[10px] text-slate-400">Active Endpoint</div>
                      <div className="rounded-lg border border-slate-800 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-slate-200">
                        {outboundProxy.configuredEndpoint ||
                          (proxyEnabledDraft
                            ? `socks5h://${proxyHostDraft}:${proxyPortDraft} (unsaved)`
                            : 'Direct HTTPS')}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 text-[11px]">
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-[#111827] px-3 py-2 text-slate-200">
                      <input
                        type="checkbox"
                        checked={proxyIndexerDraft}
                        disabled={Boolean(busyControls.proxy_save)}
                        onChange={(e) => {
                          setProxyFormDirty(true);
                          setProxyIndexerDraft(e.target.checked);
                        }}
                      />
                      <span>Route Indexer Queries</span>
                    </label>

                    <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-[#111827] px-3 py-2 text-slate-200">
                      <input
                        type="checkbox"
                        checked={proxyReleaseDraft}
                        disabled={Boolean(busyControls.proxy_save)}
                        onChange={(e) => {
                          setProxyFormDirty(true);
                          setProxyReleaseDraft(e.target.checked);
                        }}
                      />
                      <span>Route GitHub Release Checks</span>
                    </label>

                    <label
                      data-help="vpn_socks5_fail_closed"
                      className="flex cursor-pointer items-center gap-2 rounded-lg border border-emerald-500/30 bg-[#111827] px-3 py-2 text-slate-200"
                    >
                      <input
                        type="checkbox"
                        checked={proxyFailClosedDraft}
                        disabled={Boolean(busyControls.proxy_save)}
                        onChange={(e) => {
                          setProxyFormDirty(true);
                          setProxyFailClosedDraft(e.target.checked);
                        }}
                      />
                      <span>Fail Closed if Proxy Down</span>
                    </label>
                  </div>

                  <p className="text-[11px] leading-relaxed text-slate-400">
                    <strong className="text-slate-200">Fail-Closed Privacy:</strong> Keeping{' '}
                    <em>Fail Closed if Proxy Down</em> ON refuses clearnet fallback whenever Tor/SOCKS5 stops so your{' '}
                    <span className="font-mono text-slate-300">mpool1…</span> pool IDs never leak over your direct ISP IP.
                  </p>

                  {(proxyTestFeedback || outboundProxy.lastError || outboundProxy.lastCheckedAt) && (
                    <div
                      className={`rounded-lg border px-3 py-2 font-mono text-[11px] ${
                        (proxyTestFeedback ? proxyTestFeedback.reachable : outboundProxy.lastReachable) ===
                        true
                          ? 'border-emerald-500/35 bg-emerald-950/25 text-emerald-200'
                          : (proxyTestFeedback
                                ? proxyTestFeedback.reachable
                                : outboundProxy.lastReachable) === false
                            ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                            : 'border-slate-800 bg-[#111827] text-slate-300'
                      }`}
                    >
                      {proxyTestFeedback ? (
                        proxyTestFeedback.reachable ? (
                          <span>
                            Handshake OK · Reachable
                            {typeof proxyTestFeedback.latencyMs === 'number'
                              ? ` · ${proxyTestFeedback.latencyMs} ms`
                              : ''}
                          </span>
                        ) : (
                          <span>
                            Handshake Failed · {proxyTestFeedback.error || 'Proxy unreachable'}
                          </span>
                        )
                      ) : (
                        <span>
                          {outboundProxy.summary}
                          {outboundProxy.lastError ? ` · Error: ${outboundProxy.lastError}` : ''}
                        </span>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="font-mono text-[10px] text-slate-500">
                      {outboundProxy.lastCheckedAt
                        ? `Last tested ${new Date(outboundProxy.lastCheckedAt).toLocaleTimeString()}`
                        : 'Run handshake test to confirm local Tor / SOCKS5 daemon is listening'}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={Boolean(busyControls.proxy_save)}
                        onClick={handleSaveProxy}
                        className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                      >
                        {busyControls.proxy_save ? 'Saving…' : 'Save Proxy'}
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busyControls.proxy_test)}
                        onClick={handleTestProxy}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${busyControls.proxy_test ? 'animate-spin' : ''}`}
                        />
                        <span>
                          {busyControls.proxy_test ? 'Testing…' : 'Test SOCKS5h Handshake'}
                        </span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* B & C) Out-of-Band Unauthorized Wallet Spend Guard + Ransomware Canary Guard */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* B) Out-of-Band Unauthorized Wallet Spend Guard */}
                  <div
                    data-help="security_wallet_spend_guard"
                    className={`flex flex-col justify-between space-y-3.5 rounded-xl border p-4 ${
                      spendAlertActive
                        ? 'border-rose-500/60 bg-rose-950/25'
                        : 'border-slate-800 bg-[#0b1120]'
                    }`}
                  >
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-800 pb-2.5">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <ShieldAlert className="h-4 w-4 text-teal-400" />
                            <h3 className="text-sm font-semibold text-white">
                              Out-of-Band Unauthorized Wallet Spend Guard
                            </h3>
                          </div>
                          <p className="text-[11px] text-slate-400">
                            Compares Live Mainnet Account 0 spendable ML against ML-PoolOps&apos;s known authorized transactions.
                          </p>
                        </div>
                        <span
                          className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${spendMeta.badgeClass}`}
                        >
                          {spendMeta.label}
                        </span>
                      </div>

                      {spendAlertActive && (
                        <div className="space-y-2 rounded-lg border border-rose-500/60 bg-rose-950/45 p-3 text-xs text-rose-100">
                          <div className="font-semibold text-white">
                            Unexpected Spendable Balance Drop Detected
                            {typeof spendGuard.lastUnexpectedDropMlt === 'number'
                              ? ` (-${spendGuard.lastUnexpectedDropMlt.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML)`
                              : ''}
                          </div>
                          <p className="text-[11px] text-rose-200">{spendGuard.summary}</p>
                          <button
                            type="button"
                            disabled={Boolean(busyControls.spend_ack)}
                            onClick={() =>
                              void runControlAction('spend_ack', async () => {
                                const res = await acknowledgeWalletSpendCanary({
                                  clearSpendAlert: true,
                                  reinitializeCanary: false,
                                });
                                onStateChange(res.state);
                                setInlineNotice({
                                  type: 'ok',
                                  text: res.message || 'Spend alert acknowledged and re-baselined.',
                                });
                              })
                            }
                            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                          >
                            {busyControls.spend_ack
                              ? 'Re-Baselining…'
                              : 'Acknowledge & Re-Baseline'}
                          </button>
                        </div>
                      )}

                      {spendInlineError && (
                        <div className="rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
                          {spendInlineError}
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                        <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                          <div className="text-[10px] text-slate-400">Baseline Spendable</div>
                          <div className="mt-0.5 font-semibold text-white">
                            {typeof spendGuard.baselineSpendableMlt === 'number'
                              ? `${spendGuard.baselineSpendableMlt.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML`
                              : 'Pending Sync'}
                          </div>
                        </div>
                        <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                          <div className="text-[10px] text-slate-400">Last Observed</div>
                          <div className="mt-0.5 font-semibold text-sky-300">
                            {typeof spendGuard.lastObservedSpendableMlt === 'number'
                              ? `${spendGuard.lastObservedSpendableMlt.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML`
                              : 'N/A'}
                          </div>
                        </div>
                        <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                          <div className="text-[10px] text-slate-400">Known Pending Outbound</div>
                          <div className="mt-0.5 font-semibold text-slate-200">
                            {spendGuard.knownPendingOutboundMlt.toLocaleString(undefined, {
                              maximumFractionDigits: 2,
                            })}{' '}
                            ML
                          </div>
                        </div>
                        <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                          <div className="text-[10px] text-slate-400">Last Unexpected Drop</div>
                          <div
                            className={`mt-0.5 font-semibold ${
                              typeof spendGuard.lastUnexpectedDropMlt === 'number'
                                ? 'text-rose-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {typeof spendGuard.lastUnexpectedDropMlt === 'number'
                              ? `${spendGuard.lastUnexpectedDropMlt.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML`
                              : 'None'}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#111827] px-3 py-1.5 text-[11px]">
                        <span className="text-slate-400">Auto-Lock Triggered</span>
                        <span
                          className={`font-mono font-semibold ${
                            spendGuard.autoLockTriggered ? 'text-rose-400' : 'text-slate-300'
                          }`}
                        >
                          {spendGuard.autoLockTriggered ? 'YES — Wallet Locked' : 'No'}
                        </span>
                      </div>

                      <div className="space-y-2.5 text-xs">
                        <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] px-3 py-2">
                          <span className="font-semibold text-white">Enable Spend Guard</span>
                          <button
                            type="button"
                            role="switch"
                            aria-label="Enable Spend Guard"
                            aria-checked={spendEnabledDraft}
                            disabled={Boolean(busyControls.spend_save)}
                            onClick={() => {
                              setSpendFormDirty(true);
                              setSpendEnabledDraft((prev) => !prev);
                            }}
                            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                              spendEnabledDraft ? 'bg-emerald-600' : 'bg-slate-700'
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                                spendEnabledDraft ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </div>

                        <div className="grid grid-cols-2 gap-2.5">
                          <label className="space-y-1">
                            <span className="block text-[11px] text-slate-300">
                              Min Unexpected Drop (MLT)
                            </span>
                            <input
                              type="number"
                              min={0.1}
                              step={1}
                              value={minDropDraft}
                              disabled={Boolean(busyControls.spend_save)}
                              onChange={(e) => {
                                setSpendFormDirty(true);
                                setMinDropDraft(Number(e.target.value));
                              }}
                              className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="block text-[11px] text-slate-300">
                              Confirmation Lag Polls (1–10)
                            </span>
                            <input
                              type="number"
                              min={1}
                              max={10}
                              step={1}
                              value={lagPollsDraft}
                              disabled={Boolean(busyControls.spend_save)}
                              onChange={(e) => {
                                setSpendFormDirty(true);
                                setLagPollsDraft(Number(e.target.value));
                              }}
                              className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                            />
                          </label>
                        </div>

                        <div
                          data-help="security_spend_auto_lock"
                          className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/15 p-3"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="space-y-0.5">
                              <div className="font-semibold text-white">
                                Auto-Lock Wallet &amp; Stop Staking on Unexpected Spend (Opt-In)
                              </div>
                              <p className="text-[11px] leading-relaxed text-amber-200/90">
                                Alert-only by default to prevent surprise Mainnet staking halts. Enabling calls{' '}
                                <span className="font-mono text-white">wallet_lock_private_keys</span> +{' '}
                                <span className="font-mono text-white">staking_stop</span> on trip.
                              </p>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-label="Auto-Lock Wallet and Stop Staking on Unexpected Spend"
                              aria-checked={spendAutoLockDraft}
                              disabled={Boolean(busyControls.spend_save)}
                              onClick={() => {
                                setSpendFormDirty(true);
                                setSpendAutoLockDraft((prev) => !prev);
                              }}
                              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                                spendAutoLockDraft ? 'bg-rose-600' : 'bg-slate-700'
                              }`}
                            >
                              <span
                                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                                  spendAutoLockDraft ? 'translate-x-6' : 'translate-x-1'
                                }`}
                              />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="font-mono text-[10px] text-slate-500">
                        {spendGuard.lastCheckedAt
                          ? `Checked ${new Date(spendGuard.lastCheckedAt).toLocaleTimeString()}`
                          : 'Mainnet balance monitor'}
                      </span>
                      <button
                        type="button"
                        disabled={Boolean(busyControls.spend_save)}
                        onClick={handleSaveSpendGuard}
                        className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                      >
                        {busyControls.spend_save ? 'Saving…' : 'Save'}
                      </button>
                    </div>
                  </div>

                  {/* C) Ransomware Canary Guard */}
                  <div
                    data-help="security_ransomware_canary"
                    className={`flex flex-col justify-between space-y-3.5 rounded-xl border p-4 ${
                      canaryTrippedActive
                        ? 'border-rose-500/60 bg-rose-950/25'
                        : 'border-slate-800 bg-[#0b1120]'
                    }`}
                  >
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-800 pb-2.5">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <FileWarning className="h-4 w-4 text-amber-400" />
                            <h3 className="text-sm font-semibold text-white">
                              Ransomware Canary Guard
                            </h3>
                          </div>
                          <p className="text-[11px] text-slate-400">
                            Verifies an isolated SHA-256 sentinel file &amp; scans user-data for ransomware extensions.
                          </p>
                        </div>
                        <span
                          className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${canaryMeta.badgeClass}`}
                        >
                          {canaryMeta.label}
                        </span>
                      </div>

                      {canaryInlineError && (
                        <div className="rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
                          {canaryInlineError}
                        </div>
                      )}

                      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                        <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                          <div className="text-[10px] text-slate-400">Expected SHA-256 Prefix</div>
                          <div className="mt-0.5 truncate font-semibold text-emerald-300">
                            {ransomwareCanary.expectedSha256Prefix || 'Not initialized'}
                          </div>
                        </div>
                        <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                          <div className="text-[10px] text-slate-400">Last Verified</div>
                          <div className="mt-0.5 font-semibold text-slate-200">
                            {ransomwareCanary.lastVerifiedAt
                              ? new Date(ransomwareCanary.lastVerifiedAt).toLocaleTimeString()
                              : 'Not verified yet'}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#111827] px-3 py-1.5 text-[11px]">
                        <span className="text-slate-400">Auto-Lock Triggered</span>
                        <span
                          className={`font-mono font-semibold ${
                            ransomwareCanary.autoLockTriggered ? 'text-rose-400' : 'text-slate-300'
                          }`}
                        >
                          {ransomwareCanary.autoLockTriggered ? 'YES — Wallet Locked' : 'No'}
                        </span>
                      </div>

                      {ransomwareCanary.suspiciousFiles.length > 0 && (
                        <div className="space-y-1 rounded-lg border border-rose-500/60 bg-rose-950/45 p-3 text-[11px] text-rose-100">
                          <div className="font-semibold text-white">
                            Suspicious Filenames Detected ({ransomwareCanary.suspiciousFiles.length})
                          </div>
                          <ul className="list-disc space-y-0.5 pl-4 font-mono text-[10px] text-rose-200">
                            {ransomwareCanary.suspiciousFiles.slice(0, 8).map((fname) => (
                              <li key={fname} className="truncate">
                                {fname}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <p className="text-[11px] leading-relaxed text-slate-400">
                        {ransomwareCanary.detail}
                      </p>

                      <div className="space-y-2.5 text-xs">
                        <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] px-3 py-2">
                          <span className="font-semibold text-white">Enable Ransomware Canary</span>
                          <button
                            type="button"
                            role="switch"
                            aria-label="Enable Ransomware Canary"
                            aria-checked={spendCanaryConfig.canaryEnabled}
                            disabled={Boolean(busyControls.canary_toggle)}
                            onClick={() =>
                              void runControlAction('canary_toggle', async () => {
                                const nextVal = !spendCanaryConfig.canaryEnabled;
                                const next = await updateWalletSpendCanaryConfig({
                                  canaryEnabled: nextVal,
                                });
                                onStateChange(next);
                                setInlineNotice({
                                  type: 'ok',
                                  text: `Ransomware Canary ${nextVal ? 'enabled' : 'disabled'}.`,
                                });
                              })
                            }
                            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                              spendCanaryConfig.canaryEnabled ? 'bg-emerald-600' : 'bg-slate-700'
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                                spendCanaryConfig.canaryEnabled ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>
                        </div>

                        <div
                          data-help="security_canary_auto_lock"
                          className="rounded-lg border border-amber-500/35 bg-amber-950/15 p-3"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="space-y-0.5">
                              <div className="font-semibold text-white">
                                Auto-Lock Wallet &amp; Stop Staking on Canary Trip (Opt-In)
                              </div>
                              <p className="text-[11px] leading-relaxed text-amber-200/90">
                                Alert-only by default to avoid unexpected staking pauses. Enabling automatically locks the hot wallet and halts staking if tampering is detected.
                              </p>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-label="Auto-Lock Wallet and Stop Staking on Canary Trip"
                              aria-checked={spendCanaryConfig.autoLockOnCanaryTrip}
                              disabled={Boolean(busyControls.canary_autolock)}
                              onClick={handleToggleCanaryAutoLock}
                              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                                spendCanaryConfig.autoLockOnCanaryTrip
                                  ? 'bg-rose-600'
                                  : 'bg-slate-700'
                              }`}
                            >
                              <span
                                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                                  spendCanaryConfig.autoLockOnCanaryTrip
                                    ? 'translate-x-6'
                                    : 'translate-x-1'
                                }`}
                              />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        disabled={Boolean(busyControls.canary_verify)}
                        onClick={() =>
                          void runControlAction('canary_verify', async () => {
                            const res = await checkWalletSpendCanaryNow();
                            onStateChange(res.state);
                            const st = res.status.ransomwareCanary.status;
                            setInlineNotice({
                              type:
                                st === 'intact'
                                  ? 'ok'
                                  : st === 'disabled' || st === 'uninitialized'
                                    ? 'info'
                                    : 'err',
                              text:
                                res.status.ransomwareCanary.detail ||
                                `Ransomware canary status: ${st}.`,
                            });
                          })
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${
                            busyControls.canary_verify ? 'animate-spin' : ''
                          }`}
                        />
                        <span>
                          {busyControls.canary_verify ? 'Verifying…' : 'Verify Canary Now'}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={Boolean(busyControls.canary_reinit)}
                        onClick={() =>
                          setMainnetConfirm({
                            title: 'Reinitialize Ransomware Canary File?',
                            description:
                              'Reinitializing creates a fresh canary sentinel file and SHA-256 baseline inside user-data. Only reinitialize after verifying no ransomware or unauthorized file-encryption process is running on this PC.',
                            confirmLabel: 'Reinitialize Canary',
                            cancelLabel: 'Cancel',
                            action: () =>
                              runControlAction('canary_reinit', async () => {
                                const res = await acknowledgeWalletSpendCanary({
                                  clearSpendAlert: false,
                                  reinitializeCanary: true,
                                });
                                onStateChange(res.state);
                                setInlineNotice({
                                  type: 'ok',
                                  text:
                                    res.message || 'Ransomware canary reinitialized with fresh SHA-256 hash.',
                                });
                              }),
                          })
                        }
                        className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                      >
                        {busyControls.canary_reinit ? 'Reinitializing…' : 'Reinitialize Canary'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>
        );
      })()}

      {/* Windows 11 Native Desktop App, System Tray & Maintenance Notifications */}
      <WindowsDesktopCard
        minimizeToTrayOnClose={closeToTrayEnabled}
        keepPcAwakeWhileStaking={cfg.keepPcAwakeWhileStaking}
        autoResumeAfterReboot={cfg.autoResumeAfterReboot}
      />

      {/* Mintlayer Core & ML-PoolOps Update Monitor */}
      <FullStackUpdateCard
        updater={state.fullStackUpdater}
        isMainnet={isMainnet}
        onUpdateSettings={onUpdateFullStackSettings}
        onCheckAndApplyNow={onCheckAndApplyUpdatesNow}
      />

      {/* Sync-Order Startup Monitor & Watchdog Script Config */}
      <StartupControllerCard
        controller={state.startupController}
        isMainnet={isMainnet}
        onSetAuthMode={onSetAuthMode}
      />

      {/* Plain-English "Connection & Config Sync" Status Card */}
      <ConfigSyncCard
        configSync={state.configSync}
        isMainnet={isMainnet}
        onRedetectAndSync={onRedetectConfigSync}
      />

      {/* Live Protection Status Readout */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className={`rounded-xl border p-4 ${pcWatchdogMeta.cardClass}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Laptop className="h-4 w-4 text-emerald-400" />
              <span>PC Watchdog &amp; Desktop Enforcement</span>
            </div>
            <span className={`font-mono text-xs font-semibold ${pcWatchdogMeta.textClass}`}>
              {pcWatchdogMeta.label}
            </span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-slate-300">{status.pcWatchdogTip}</p>
        </div>

        <div className={`rounded-xl border p-4 ${vpnMeta.cardClass}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Wifi className="h-4 w-4 text-sky-400" />
              <span>VPN &amp; Local Loopback Link (Any VPN)</span>
            </div>
            <span className={`font-mono text-xs font-semibold ${vpnMeta.textClass}`}>
              {vpnMeta.label} · {status.peerCount} Peers
            </span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-slate-300">
            {effectiveVpnLinkState === 'disabled' || effectiveVpnLinkState === 'reconnecting'
              ? status.vpnLinkTip
              : vpnStatus?.summary || status.vpnLinkTip}
          </p>
        </div>
      </section>

      {/* Main 2-Column Layout: Honest Windows Uptime Toggles + 1-Minute VPN Checkup Card */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Core Plain-English Windows & VPN Uptime Toggles */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              Windows 11 &amp; VPN Uptime Safeguards
            </h2>
            <p className="text-xs text-slate-400">
              Honest enforcement status for Windows sign-in launch, active-staking sleep blocker, and 127.0.0.1 VPN resilience.
            </p>
          </div>

          <div className="divide-y divide-slate-800/80">
            {/* Toggle 1: Auto-Resume After Windows Update / Reboot */}
            <div
              data-help="auto_resume_reboot"
              className="flex items-start justify-between gap-4 py-4 first:pt-1"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Power className="h-4 w-4 text-emerald-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Auto-Resume After Windows Update / Reboot
                  </h3>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${autoResumeBadge.cls}`}
                  >
                    {autoResumeBadge.label}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  Registers a Windows per-user login item (HKCU Run) so the packaged desktop app launches minimized to the system tray upon interactive Windows 11 sign-in. For automatic local daemon restart after sign-in, also import the optional Task Scheduler logon trigger XML (<span className="font-mono text-slate-200">ml-poolops-task.xml</span>) and{' '}
                  <span className="font-mono text-slate-200">ml-poolops-watchdog.ps1</span> (on Live Mainnet, unlock your hot wallet once after reboot to resume block signing).
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Desktop app: HKCU Run login item (interactive sign-in) · Optional manual Task Scheduler logon trigger XML for daemons
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.autoResumeAfterReboot}
                disabled={Boolean(busyControls.wd_autoResumeAfterReboot)}
                onClick={() => toggleWatchdogSwitch('autoResumeAfterReboot')}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  cfg.autoResumeAfterReboot ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    cfg.autoResumeAfterReboot ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* Toggle 2: Keep PC Awake While Staking */}
            <div
              data-help="keep_pc_awake"
              className="flex items-start justify-between gap-4 py-4"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Laptop className="h-4 w-4 text-emerald-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Keep PC Awake While Staking
                  </h3>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${keepAwakeBadge.cls}`}
                  >
                    {keepAwakeBadge.label}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  Uses Electron <span className="font-mono text-slate-200">powerSaveBlocker(&apos;prevent-app-suspension&apos;)</span> tied to active staking in the desktop app so Windows 11 does not enter idle sleep while pools are signing blocks, and lets your PC sleep normally when staking is paused. Does not override forced Windows Update reboots or critical battery hibernation.
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Desktop app: Electron prevent-app-suspension (active staking only) · Downloaded PS1 watchdog: SetThreadExecutionState
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.keepPcAwakeWhileStaking}
                disabled={Boolean(busyControls.wd_keepPcAwakeWhileStaking)}
                onClick={() => toggleWatchdogSwitch('keepPcAwakeWhileStaking')}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  cfg.keepPcAwakeWhileStaking ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    cfg.keepPcAwakeWhileStaking ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* Toggle 3: VPN Drop Guard (Any VPN) */}
            <div
              data-help="vpn_drop_guard"
              className="flex items-start justify-between gap-4 py-4 last:pb-1"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Shield className="h-4 w-4 text-sky-400" />
                  <h3 className="text-sm font-semibold text-white">
                    <NoviceTerm
                      termKey="loopback_127"
                      label="VPN Drop Guard (Any VPN)"
                      noviceMode={noviceMode}
                    />
                  </h3>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${vpnMeta.badgeClass}`}
                  >
                    {vpnMeta.label}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  Monitors real Windows VPN tunnel adapters, route coherence, and split-tunnel sockets for any VPN (ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, etc.), while keeping local RPC strictly on 127.0.0.1 loopback. For hard OS-level packet blocking on tunnel drop, install the elevated kill-switch script above.
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Live adapter &amp; socket monitor · 127.0.0.1 loopback RPC · Opt-in staking pause &amp; elevated firewall kill-switch PS1
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.expressVpnDropGuard}
                disabled={Boolean(busyControls.wd_expressVpnDropGuard)}
                onClick={() => toggleWatchdogSwitch('expressVpnDropGuard')}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  cfg.expressVpnDropGuard ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    cfg.expressVpnDropGuard ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </section>

        {/* Right: 1-Minute VPN Checkup Card (Any VPN) — Per-Key Atomic Updates (M19) */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          <div className="border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              1-Minute VPN Checkup Card (Any VPN)
            </h2>
            <p className="text-xs text-slate-400">
              Using ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, or another VPN on Windows 11? Confirm these three simple settings for rock-solid staking uptime:
            </p>
          </div>

          <div className="space-y-3">
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 transition-colors hover:border-slate-700">
              <input
                type="checkbox"
                checked={cfg.vpnCheckupCompleted.launchAndConnectOnStartup}
                disabled={Boolean(busyControls.checkup_launchAndConnectOnStartup)}
                onChange={() => toggleCheckup('launchAndConnectOnStartup')}
                className="mt-0.5 rounded border-slate-600 bg-slate-900 disabled:opacity-50"
              />
              <div className="text-xs">
                <div className="font-semibold text-white">
                  1. Turn on “Launch on startup &amp; Connect on launch”
                </div>
                <p className="mt-0.5 text-slate-400">
                  Ensures your VPN tunnel reconnects automatically right after a Windows 11 Update reboot.
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 transition-colors hover:border-slate-700">
              <input
                type="checkbox"
                checked={cfg.vpnCheckupCompleted.pinnedSingleNearbyCity}
                disabled={Boolean(busyControls.checkup_pinnedSingleNearbyCity)}
                onChange={() => toggleCheckup('pinnedSingleNearbyCity')}
                className="mt-0.5 rounded border-slate-600 bg-slate-900 disabled:opacity-50"
              />
              <div className="text-xs">
                <div className="font-semibold text-white">
                  2. Pick one nearby VPN city (avoid auto-hopping)
                </div>
                <p className="mt-0.5 text-slate-400">
                  Pinning one nearby VPN server city keeps Mintlayer P2P latency low and prevents unnecessary peer drops across any VPN client.
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 transition-colors hover:border-slate-700">
              <input
                type="checkbox"
                checked={cfg.vpnCheckupCompleted.matchedSplitTunneling}
                disabled={Boolean(busyControls.checkup_matchedSplitTunneling)}
                onChange={() => toggleCheckup('matchedSplitTunneling')}
                className="mt-0.5 rounded border-slate-600 bg-slate-900 disabled:opacity-50"
              />
              <div className="text-xs">
                <div className="font-semibold text-white">
                  3. Keep node-daemon &amp; wallet-rpc-daemon on the same Split Tunneling setting
                </div>
                <p className="mt-0.5 text-slate-400">
                  If your VPN uses split tunneling, put both Mintlayer executables either both inside VPN or both outside VPN so they always share the same network path.
                </p>
              </div>
            </label>
          </div>
        </section>
      </div>

      {/* Zero-CLI Pre-Flight Check & Windows 11 Native Deployment Bundle */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Zero-CLI Pre-Flight Diagnostics
              </h2>
              <p className="text-xs text-slate-400">
                {preFlightFailCount > 0
                  ? 'Mainnet pool creation stays locked until every failing check below is resolved.'
                  : preFlightWarnCount > 0
                    ? 'Required Mainnet checks pass, with advisory warnings below to review.'
                    : 'All pre-flight checks are currently green.'}
              </p>
            </div>
            <span
              className={`font-mono text-xs font-semibold ${
                preFlightFailCount > 0
                  ? 'text-rose-400'
                  : preFlightWarnCount > 0
                    ? 'text-amber-300'
                    : 'text-emerald-400'
              }`}
            >
              {preFlightPassCount}/{state.preFlightChecks.length} Passed
              {preFlightWarnCount > 0 ? ` · ${preFlightWarnCount} Warn` : ''}
              {preFlightFailCount > 0 ? ` · ${preFlightFailCount} Fail` : ''}
            </span>
          </div>

          <div className="mt-3 divide-y divide-slate-800/70">
            {state.preFlightChecks.map((chk) => (
              <div key={chk.id} className="flex items-start justify-between gap-3 py-3 text-xs">
                <div className="flex items-start gap-2.5">
                  {chk.status === 'pass' ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                  ) : (
                    <AlertCircle
                      className={`mt-0.5 h-4 w-4 shrink-0 ${
                        chk.status === 'warn' ? 'text-amber-400' : 'text-rose-400'
                      }`}
                    />
                  )}
                  <div>
                    <div className="font-medium text-white">{chk.label}</div>
                    <div className="mt-0.5 text-slate-400">{chk.detail}</div>
                  </div>
                </div>
                <span
                  className={`shrink-0 font-mono text-[11px] uppercase ${
                    chk.status === 'pass'
                      ? 'text-emerald-400'
                      : chk.status === 'warn'
                        ? 'text-amber-400'
                        : 'text-rose-400'
                  }`}
                >
                  {chk.status}
                </span>
              </div>
            ))}
          </div>
        </section>

        {/* Downloadable Windows 11 Native Orchestrator & Elevated Helper Scripts */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Windows 11 Native Deployment Bundle
              </h2>
              <p className="text-xs text-slate-400">
                Generated directly from your live dynamic ports, auth mode, VPN adapter, maintenance window, and toggles.
              </p>
            </div>
            <button
              type="button"
              disabled={artifactsLoading}
              onClick={() => void loadWindowsArtifacts()}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:border-slate-500 hover:text-white disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${artifactsLoading ? 'animate-spin' : ''}`} />
              <span>{artifactsLoading ? 'Refreshing…' : 'Refresh Scripts'}</span>
            </button>
          </div>

          {artifactsError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-xs text-rose-200">
              <span>{artifactsError}</span>
              <button
                type="button"
                onClick={() => void loadWindowsArtifacts()}
                className="shrink-0 rounded border border-rose-400/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-100 hover:bg-rose-500/25"
              >
                Retry Scripts
              </button>
            </div>
          )}

          <div className="space-y-3">
            {artifacts.map((art) => (
              <div
                key={art.id}
                id={`artifact-card-${art.id}`}
                className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-white">{art.title}</span>
                      {art.requiresElevation && (
                        <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-amber-200">
                          Admin Required
                        </span>
                      )}
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">{art.filename}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setActivePreviewId(activePreviewId === art.id ? null : art.id)
                      }
                      className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                    >
                      {activePreviewId === art.id ? 'Hide Code' : 'Inspect'}
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadTextFile(art.filename, art.content)}
                      className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
                    >
                      <Download className="h-3 w-3" />
                      <span>Download</span>
                    </button>
                  </div>
                </div>
                <p className="mt-1.5 text-xs text-slate-400">{art.description}</p>
                {activePreviewId === art.id && (
                  <pre className="mt-3 max-h-52 overflow-auto rounded border border-slate-800 bg-[#070b12] p-3 font-mono text-[11px] leading-relaxed text-slate-300">
                    {art.content}
                  </pre>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Mainnet Confirmation Modal When Disabling Active Protections (M20 / M21) */}
      {mainnetConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-500/50 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-base font-semibold text-white">
                  {mainnetConfirm.title}
                </h3>
                <p className="leading-relaxed">{mainnetConfirm.description}</p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setMainnetConfirm(null)}
                className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                {mainnetConfirm.cancelLabel || 'Keep Enabled (Recommended)'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = mainnetConfirm;
                  setMainnetConfirm(null);
                  void target.action();
                }}
                className="rounded-lg border border-rose-500/45 bg-rose-600/20 px-3.5 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-600/35"
              >
                {mainnetConfirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
