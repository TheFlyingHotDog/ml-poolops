export type OperatingMode = 'simulation' | 'mainnet';

export type SimSpeed = 1 | 100 | 1000;

export type RewardStrategyMode = 'sweep_to_wallet' | 'hold_and_accumulate';

export type PoolLaunchBehavior = 'auto_launch' | 'manual_hold';

export type HarvestThresholdPreset =
  | 'frequent_25_usd'
  | 'balanced_100_usd'
  | 'batch_500_usd'
  | 'custom';

export type LaunchThresholdPreset =
  | 'fastest_25_usd'
  | 'balanced_1000_usd'
  | 'peak_match_40k'
  | 'custom';

export type PriceFeedStatus = 'live' | 'cached_fallback' | 'manual';

export interface RewardStrategyState {
  mode: RewardStrategyMode;
  maxPoolCap: number; // 1 to 250 pools
  sweepThresholdMl: number; // minimum reward payout threshold in ML (Sweep Mode)
  harvestThresholdMl: number; // minimum reward harvest batch in ML (Hold & Accumulate Mode — >= 1 ML, no upper cap)
  harvestPreset: HarvestThresholdPreset;
  harvestCustomUsdAnchor: number | null;
  minLaunchThresholdMl: number; // enforced protocol floor: 40,000 ML pledge + 25 ML fee buffer (40,025 ML)
  customLaunchThresholdMl: number; // user-configured total ML target (>= minLaunchThresholdMl, no upper cap)
  launchSelfDelegationMl: number; // adjustable self-delegation portion (0 ML up to 560,000+ ML)
  launchPreset: LaunchThresholdPreset;
  launchSelfCustomUsdAnchor: number | null;
  launchBehavior: PoolLaunchBehavior; // 'auto_launch' hands-off vs 'manual_hold' green Launch button
  autoAdjustWithPrice: boolean; // auto-recalculates USD-anchored presets when ML USD price changes
  baseMlUsdPrice: number; // live fetched or cached/manual ML price in USD
  simPriceMultiplier: number; // 1x..100x price stress multiplier in Simulation Mode (always 1x on Mainnet)
  effectiveMlUsdPrice: number; // active price used for all USD calculations
  priceFeedStatus: PriceFeedStatus;
  priceFeedSourceLabel: string;
  lastPriceUpdatedAt: string | null;
  estimatedNetworkFeeMl: number; // used for <1% harvest fee safety floor
  adaptivePresets: {
    harvestFrequentMl: number; // ~$25 USD (fee < 1% safe floor)
    harvestBalancedMl: number; // ~$100 USD
    harvestBatchSaverMl: number; // ~$500 USD
    launchFastestTotalMl: number; // 40,000 + ~$25 USD self + fee
    launchFastestSelfMl: number;
    launchBalancedTotalMl: number; // 40,000 + ~$1,000 USD self + fee
    launchBalancedSelfMl: number;
    launchPeakMatchTotalMl: number; // 40,000 + 40,000 self + fee
    launchPeakMatchSelfMl: number;
  };
  readyToLaunchPool: boolean; // true when staging reserve >= customLaunchThresholdMl
  readyPoolsCount: number; // pools to launch at threshold
  launchPlanSummary: string; // plain-English summary of what launches at threshold
  nextPoolReserveMl: number; // spendable ML accumulated toward next pool
  nextPoolRequiredMl: number; // tracks customLaunchThresholdMl for progress bars
  nextPoolProgressPct: number; // 0..100
  nextPoolNumber: number; // activePools + 1
  totalSweptToMainWalletMl: number; // lifetime rewards + reserve swept to Main Wallet
  pendingUnlockedSweepMl: number; // reserve queued to sweep to Main Wallet on next cycle
  autoFallbackTriggeredAt: string | null;
  autoFallbackReason: string | null;
  lastStrategySwitchAt: string | null;
  autoSpawnBlockedReason: string | null;
}

export type PoolLifecycleState =
  | 'PROVISIONING'
  | 'KEY_BACKUP_GATE'
  | 'FUNDING'
  | 'CREATING_POOL'
  | 'STAKING_ACTIVE'
  | 'PAUSED_MAINTENANCE'
  | 'OVERSATURATED_HOLD'
  | 'DECOMMISSIONING'
  | 'UNBONDING_LOCK'
  | 'SWEPT_COMPLETE';

export type HoldDurationOption =
  | { type: 'days'; days: number }
  | { type: 'indefinite' };

export interface SelfDelegationSlot {
  enabled: boolean;
  delegationId: string | null;
  stakedMl: number; // 0 for pure-compound, >= 1 ML for continuous reward harvesting
  pendingRewardsMl: number;
  totalHarvestedMl: number;
  lastHarvestAt: string | null;
  pendingHarvestTxId?: string | null;
  preHarvestBalanceMl?: number | null;
  pendingHarvestAmountMl?: number | null;
}

export interface StakingPool {
  id: string;
  poolAddress: string; // mpool1...
  label: string;
  state: PoolLifecycleState;
  pledgeMl: number; // >= 40,000 ML
  compoundedPledgeRewardsMl: number; // compounds inside pool until decommission
  externalDelegatedMl: number; // third-party delegators
  totalStakeMl: number; // pledge + compounded + selfDelegation + externalDelegated
  effectiveBalanceMl: number; // capped at 600,000 ML
  saturationPct: number; // (totalStakeMl / 600,000) * 100
  yieldDilutionPct: number; // % of theoretical yield lost when > 600,000 ML
  costPerBlockMl: number; // fixed at pool creation
  marginRatioPct: number; // fixed at pool creation (0 - 100%)
  coldDecommissionAddress: string; // mtc1...
  selfDelegation: SelfDelegationSlot;
  oversaturationThresholdPct: number; // default 100% (or 105%, 115%, 125%)
  holdPolicy: HoldDurationOption; // 1 Day to Indefinite
  oversaturatedSinceSimSeconds: number | null;
  oversaturatedSinceWallMs?: number | null;
  oversaturationDeadlineMs?: number | null;
  lastSaturationConfirmedAtMs?: number | null;
  holdRemainingSeconds: number | null;
  unbondingStartHeight?: number | null;
  unbondingBlocksRemaining: number; // 7,200 blocks (~10 days) when decommissioning
  unbondingTotalBlocks: number;
  pendingCreationTxId?: string | null;
  pendingSelfDelegationTargetMl?: number | null;
  allDelegationIds?: string[];
  blocksSigned: number;
  createdAt: string;
  lastUpdatedAt: string;
}

export interface WatchdogConfig {
  autoResumeAfterReboot: boolean; // ON by default
  keepPcAwakeWhileStaking: boolean; // ON by default (SetThreadExecutionState)
  expressVpnDropGuard: boolean; // Legacy persisted key kept in sync with vpnDropGuard (ON by default, works with any VPN)
  vpnDropGuard?: boolean; // Vendor-neutral alias (ON by default — 127.0.0.1 loopback + peer reconnect for any VPN)
  minimizeToTrayOnClose: boolean; // ON by default
  vpnCheckupCompleted: {
    launchAndConnectOnStartup: boolean;
    pinnedSingleNearbyCity: boolean;
    matchedSplitTunneling: boolean;
  };
}

export type PcWatchdogState = 'protected' | 'partial' | 'recovering' | 'unverified' | 'disabled';

export type VpnLinkState =
  | 'detected'
  | 'not_detected'
  | 'split_tunnel_leak'
  | 'unknown'
  | 'reconnecting'
  | 'disabled'
  | 'stable';

/**
 * Detected Windows/OS VPN tunnel adapter summary (explicitly excludes Hyper-V, WSL, Docker, VMware).
 */
export interface VpnAdapterInfo {
  name: string;
  description: string;
  interfaceIndex: number;
  status: 'Up' | 'Down' | 'Disconnected' | 'Unknown' | string;
  vendorHint: string | null;
  ipv4Addresses: string[];
  ipv6Addresses: string[];
  isDefaultRoute: boolean;
  tunnelType?:
    | 'wireguard'
    | 'openvpn'
    | 'wintun'
    | 'tap'
    | 'ras_vpn'
    | 'tailscale'
    | 'packet_filter'
    | 'router_vpn'
    | 'unknown';
}

/**
 * Opt-in VPN enforcement & leak monitoring preferences persisted under user-data.
 */
export interface VpnNetworkGuardConfig {
  /** Require an active VPN tunnel before starting/continuing staking (opt-in, default false). */
  requireVpnForStaking: boolean;
  /** Invoke staking_stop via local wallet-rpc-daemon if VPN tunnel drops past hysteresis (opt-in, default false). */
  autoPauseStakingOnVpnDrop: boolean;
  /** Emit alert / audit event when baseline egress IP changes unexpectedly. */
  egressIpAlertEnabled: boolean;
  /** Opt-in external egress IP probe against allowlisted endpoint (default false for zero-external-probe privacy). */
  egressIpProbeEnabled?: boolean;
  /** Whether the elevated OS-level Windows Firewall/WFP kill-switch policy for node-daemon.exe is installed. */
  killSwitchPolicyInstalled?: boolean;
  /** Require explicit operator action to resume staking after an automatic VPN-drop pause. */
  manualResumeRequired?: boolean;
  /** Optional pinned VPN adapter name for split-tunnel & OS kill-switch verification. */
  pinnedAdapterName?: string | null;
  /** Consecutive drop probes before auto-pausing staking (default 3). */
  dropHysteresisSamples?: number;
  /** Opt-in Router-Level VPN mode (GL.iNet / pfSense / Aircove) verified strictly against expectedRouterVpnEgressIp (default false). */
  routerVpnMode?: boolean;
  /** Expected static/dedicated egress IP for Router-Level VPN verification (never auto-fakes without exact live match). */
  expectedRouterVpnEgressIp?: string | null;
}

/**
 * On-demand IPv6, DNS/DoH, and WebRTC leak posture diagnostics.
 */
export interface VpnLeakDiagnostics {
  ipv6GlobalNonVpnAddresses: string[];
  ipv6LeakRisk: boolean;
  dnsServers: string[];
  dohEnabled: boolean;
  dnsLeakRisk: boolean;
  /** True when dnsLeakRisk is flagged on the physical NIC while a full-tunnel kernel packet-filter VPN (e.g. ExpressVPN Lightway with Network Lock ON & Split Tunnel OFF) intercepts DNS in-kernel. */
  kernelVpnDnsIntercepted?: boolean;
  webRtcHardened: boolean;
  lastLeakCheckAt: string | null;
  summary?: string;
  probeError?: string | null;
}

/**
 * Opt-in outbound proxy routing mode for non-consensus HTTP metadata requests
 * (indexer polling and Core/App release checks). Never affects local loopback RPCs.
 */
export type OutboundProxyMode = 'direct' | 'socks5h';

/**
 * Opt-in local Tor/SOCKS5h proxy configuration (loopback-only host).
 */
export interface OutboundProxyConfig {
  enabled: boolean;
  mode: OutboundProxyMode;
  host: '127.0.0.1' | '::1';
  port: number;
  applyToIndexer: boolean;
  applyToReleaseChecks: boolean;
  failClosedWhenProxyDown: boolean;
}

/**
 * Live reachability and latency status for the opt-in outbound Tor/SOCKS5h proxy.
 */
export interface OutboundProxyStatus {
  config: OutboundProxyConfig;
  configuredEndpoint: string | null;
  lastReachable: boolean | null;
  lastLatencyMs: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  summary: string;
}

/**
 * Per-peer WireGuard handshake freshness and transfer telemetry (public key truncated to prefix).
 */
export interface WireGuardPeerTelemetry {
  publicKeyPrefix: string;
  endpoint: string | null;
  latestHandshakeEpochSec: number | null;
  latestHandshakeAgeSec: number | null;
  stale: boolean;
  rxBytes: number;
  txBytes: number;
}

/**
 * Native WireGuard tunnel telemetry probed via `wg show` when available.
 */
export interface WireGuardTelemetryStatus {
  status: 'active' | 'stale_handshake' | 'no_tunnels' | 'unavailable' | 'requires_elevation';
  interfaceName: string | null;
  latestHandshakeAgeSec: number | null;
  staleHandshakeWarning: boolean;
  totalRxBytes: number;
  totalTxBytes: number;
  peers: WireGuardPeerTelemetry[];
  lastCheckedAt: string | null;
  detail: string;
}

/**
 * Native Tailscale exit-node telemetry probed via `tailscale status --json` when available.
 */
export interface TailscaleExitNodeStatus {
  active: boolean;
  exitNodeId: string | null;
  exitNodeHostName: string | null;
  online: boolean | null;
  tailscaleIps: string[];
  lastCheckedAt: string | null;
  detail: string;
}

/**
 * Native ExpressVPN CLI (`expressvpnctl.exe status`) telemetry for Lightway packet-filter /
 * WFP callout and Dedicated IP connections where Wintun/OpenVPN adapters remain Disconnected.
 * Never exposes raw Dedicated IP addresses or private `dip-*` subscription identifiers.
 */
export interface ExpressVpnTelemetryStatus {
  connected: boolean;
  state: 'connected' | 'connecting' | 'disconnected' | 'unavailable';
  dedicatedIp: boolean;
  protocol: string | null;
  networkLockActive: boolean | null;
  splitTunnelEnabled: boolean | null;
  lastCheckedAt: string | null;
  detail: string;
}

/**
 * Native Cloudflare WARP CLI (`warp-cli.exe status`) telemetry (strictly Program Files, read-only).
 */
export interface CloudflareWarpTelemetryStatus {
  connected: boolean;
  state: 'connected' | 'connecting' | 'disconnected' | 'unavailable';
  proxyOnlyMode: boolean;
  lastCheckedAt: string | null;
  detail: string;
}

/**
 * Native Mullvad CLI (`mullvad.exe status`) telemetry (strictly Program Files, read-only).
 */
export interface MullvadTelemetryStatus {
  connected: boolean;
  state: 'connected' | 'connecting' | 'disconnected' | 'blocked' | 'unavailable';
  protocol: string | null;
  lastCheckedAt: string | null;
  detail: string;
}

/**
 * Live read-only VPN tunnel, route, node-daemon socket coherence, and egress IP status.
 */
export interface VpnNetworkGuardStatus {
  vpnDetected: boolean;
  vpnLinkState: VpnLinkState;
  adapterName: string | null;
  adapterDescription: string | null;
  vendorHint: string | null;
  activeAdapters?: VpnAdapterInfo[];
  defaultRouteUsesVpn: boolean | null;
  nodeDaemonSocketsOnVpn: boolean | null;
  splitTunnelCoherent: boolean | null;
  baselineEgressIp: string | null;
  currentEgressIp: string | null;
  egressIpChanged: boolean;
  stakingPausedByVpnGuard?: boolean;
  manualResumeRequired?: boolean;
  consecutiveDropSamples?: number;
  killSwitchPolicyInstalled?: boolean;
  killSwitchPolicyDetail?: string | null;
  lastCheckedAt: string | null;
  probeError: string | null;
  leakDiagnostics?: VpnLeakDiagnostics;
  wireGuardTelemetry?: WireGuardTelemetryStatus;
  tailscaleExitNode?: TailscaleExitNodeStatus;
  expressVpnTelemetry?: ExpressVpnTelemetryStatus;
  cloudflareWarpTelemetry?: CloudflareWarpTelemetryStatus;
  mullvadTelemetry?: MullvadTelemetryStatus;
  summary?: string;
}

export interface ExposedRpcSocket {
  processName: string;
  pid: number;
  localAddress: string;
  localPort: number;
}

export type HostNetworkProfile = 'Private' | 'DomainAuthenticated' | 'Public' | 'Unknown';

export type DefenderExclusionStatus = 'verified' | 'not_excluded' | 'unverified';

/**
 * Read-only local host exposure audit: non-loopback RPC listeners, Windows network profile,
 * and honest Windows Defender chain-folder exclusion status.
 */
export interface HostExposureAudit {
  exposedRpcSockets: ExposedRpcSocket[];
  activeNetworkProfile: HostNetworkProfile;
  activeNetworkAdapterName?: string | null;
  defenderExclusionStatus: DefenderExclusionStatus;
  defenderExclusionDetail: string;
  defenderCheckedPath?: string | null;
  lastCheckedAt: string | null;
  probeError?: string | null;
}

export interface WatchdogStatus {
  pcWatchdogState: PcWatchdogState;
  pcWatchdogTip: string;
  vpnLinkState: VpnLinkState;
  vpnLinkTip: string;
  loopbackBound: string; // 127.0.0.1
  peerCount: number;
  indexerBackoffSeconds: number;
  lastRebootRecoveryAt: string | null;
  lastVpnRecoveryAt: string | null;
  vpnGuard?: VpnNetworkGuardStatus;
  desktopPowerBlockerActive?: boolean | null;
  desktopOpenAtLogin?: boolean | null;
  desktopTrayActive?: boolean | null;
}

export interface PreFlightCheckItem {
  id: string;
  label: string;
  plainEnglish: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export type VaultKeyOrigin = 'local_simulation_vault' | 'wallet_rpc_daemon_mainnet';

export interface KeyRoleRecord {
  id: string;
  role: 'hot_staking' | 'delegation_withdrawal' | 'cold_decommission';
  keyOrigin: VaultKeyOrigin;
  label: string;
  plainEnglishRole: string;
  publicAddress: string;
  encryptionScheme: string;
  checksumSha256: string;
  storedLocally: boolean;
  exportedAt: string | null;
  verifiedAt: string | null;
}

export interface VaultIntegrityCheckItem {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface VaultIntegrityReport {
  verified: boolean;
  checkedAt: string;
  keyOrigin: VaultKeyOrigin;
  vaultChecksumShort: string;
  encryptionScheme: string;
  dpapiActive: boolean;
  storagePathDisplay: string;
  rawKeysMasked: boolean;
  summary: string;
  checks: VaultIntegrityCheckItem[];
}

export interface VaultBundleVerificationResult {
  verified: boolean;
  matchesActiveVault: boolean;
  keyOrigin: VaultKeyOrigin | null;
  bundleSchema: string;
  cipher: string;
  kdfUsed: string | null;
  vaultChecksumShort: string | null;
  exportedAt: string | null;
  hotStakingPublicAddress: string | null;
  coldDecommissionAddress: string | null;
  message: string;
}

export interface WalletRegistryEntry {
  id: string;
  role: 'hot_staking' | 'delegation_withdrawal' | 'main_harvest' | 'cold_decommission';
  label: string;
  publicAddress: string;
  maskedKeyRef: string;
  storageLocation: string;
  encryptionStatus: string;
  operationSource: 'simulated' | 'live_wallet_rpc';
}

export interface PoolRegistryEntry {
  poolId: string;
  label: string;
  poolAddress: string;
  status: PoolLifecycleState;
  pledgeMl: number;
  selfDelegationMl: number;
  externalDelegatedMl: number;
  totalStakeMl: number;
  coldDecommissionAddress: string;
  delegationId: string | null;
  maskedSigningKeyRef: string;
  operationSource: 'simulated' | 'live_wallet_rpc';
  lastUpdatedAt: string;
}

export interface PoolWalletRegistryState {
  executionMode: 'simulated' | 'live_wallet_rpc';
  executionBadgeLabel: string;
  executionExplanation: string;
  storageDisplayPath: string;
  vaultFileDisplayPath: string;
  vaultProtectionLabel: string;
  dpapiActive: boolean;
  rawPrivateKeysMasked: true;
  lastSyncedAt: string;
  wallets: WalletRegistryEntry[];
  pools: PoolRegistryEntry[];
}

export interface VaultState {
  mainWalletDepositAddress: string;
  coldDecommissionAddress: string;
  isFreshInstallUnconfigured: boolean;
  simulationDemoAddresses: {
    mainWallet: string;
    coldDecommission: string;
  };
  stagingVaultBalanceMl: number;
  requiredFundingMl: number;
  feeBufferPerPoolMl: number;
  backupExported: boolean;
  spotCheckVerified: boolean;
  spotCheckIndices: [number, number];
  vaultChecksumSha256: string;
  keyOrigin: VaultKeyOrigin;
  keyOriginLabel: string;
  encryptionBackendLabel: string;
  dpapiActive: boolean;
  encryptedAtRestPathDisplay: string;
  vaultRecoveryError?: string | null;
  lastIntegrityReport: VaultIntegrityReport | null;
  keys: KeyRoleRecord[];
}

export interface IsolatedStorageArtifact {
  label: string;
  fileName: string;
  purpose: string;
}

export interface StorageIsolationInfo {
  windowsDisplayPath: string;
  resolvedUserDataDir: string;
  runtimeDisplayPath: string;
  appInstallDir: string;
  isStrictlyOutsideAppDir: boolean;
  isolatedArtifacts: IsolatedStorageArtifact[];
}

export interface ShareabilityCheckItem {
  id: string;
  label: string;
  passed: boolean;
  severity: 'pass' | 'warn' | 'fail';
  detail: string;
  offendingPaths: string[];
}

export interface ShareabilityScanReport {
  clean: boolean;
  scannedAt: string;
  scannedFileCount: number;
  appDirectoryDisplay: string;
  userDataDirectoryDisplay: string;
  summaryBanner: string;
  checks: ShareabilityCheckItem[];
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  simBlockHeight: number;
  category: 'rpc' | 'lifecycle' | 'harvest' | 'oversaturation' | 'security' | 'watchdog';
  rpcMethod?: string;
  poolId?: string;
  summary: string;
  detail: string;
  severity: 'info' | 'success' | 'warning' | 'critical';
}

export type TaxEventType =
  | 'reward_harvest'
  | 'reward_sweep'
  | 'pool_creation'
  | 'pool_decommission'
  | 'unbonding_maturity_sweep'
  | 'utxo_consolidation';

export interface TaxLedgerEvent {
  id: string;
  timestamp: string; // ISO-8601 UTC
  eventType: TaxEventType;
  poolLabel: string;
  mlAmount: number;
  unit: 'ML' | 'simML';
  usdPriceAtEvent: number;
  usdValueAtEvent: number;
  feeMl: number;
  destinationAddress: string;
  txHash: string;
  blockHeight: number;
  notes: string;
}

export type UtxoConsolidationStatus =
  | 'optimal'
  | 'fragmented_waiting_idle'
  | 'consolidating'
  | 'skipped_busy'
  | 'managed_by_wallet_daemon';

export interface UtxoConsolidationState {
  autoConsolidateEnabled: boolean;
  spendableSmallUtxoCount: number;
  spendableConsolidatedUtxoCount: number;
  lockedUnbondingUtxoCount: number; // Strictly protected 7,200-block unbonding locks (never touched)
  fragmentThresholdCount: number; // Auto-consolidate when >= 12 small UTXOs (Simulation Mode)
  idleLowFeeWindowActive: boolean;
  estimatedFeeRateMlPerTx: number;
  status: UtxoConsolidationStatus;
  statusSummary: string;
  totalConsolidationsRun: number;
  totalUtxosMerged: number;
  lastConsolidatedAt: string | null;
  lastConsolidationTxHash: string | null;
  /** True on Live Mainnet where wallet-rpc-daemon owns coin selection & change management. */
  managedByWalletDaemon?: boolean;
  /** Explicit count of staking pools in 7,200-block unbonding lock (distinct from UTXO count). */
  poolCount?: number;
  /** Real spendable UTXO count when directly measurable, or null when daemon does not expose UTXOs. */
  utxoCount?: number | null;
  /** Alias clarifying locked unbonding pool count rather than UTXO count. */
  lockedUnbondingPoolCount?: number;
  /** Indicates consolidation controls are Simulation-sandbox-only in current mode. */
  simulationOnly?: boolean;
}

export type FirewallRuleStatus =
  | 'configured_by_installer'
  | 'needs_check'
  | 'verified'
  | 'block_rule_detected'
  | 'unverified';

export type FirewallVerificationMethod = 'powershell_netfirewall' | 'netsh' | 'unverified';

export interface PeerFirewallState {
  activePeerCount: number;
  minHealthyPeers: number; // 4 peers
  peerHealth: 'healthy' | 'low_peers_warning' | 'disconnected';
  peerWarningActive: boolean;
  warningMessage: string | null;
  p2pListenPort: number; // 3031
  firewallRuleName: string;
  firewallRuleStatus: FirewallRuleStatus;
  installerFirewallIncluded: boolean;
  lastCheckedAt: string;
  verificationMethod?: FirewallVerificationMethod;
  actionVerified?: boolean;
  programVerified?: boolean;
  portVerified?: boolean;
  profiles?: string[];
  publicProfileWarning?: boolean;
  peerCountStale?: boolean;
  peerCountError?: string | null;
  lastPeerReconnectAttemptAt?: string | null;
}

/** Alias for PeerFirewallState. */
export type FirewallState = PeerFirewallState;

export type ClockDriftStatus =
  | 'healthy'
  | 'amber_drift_warning'
  | 'warning_drift_exceeded'
  | 'syncing'
  | 'unknown';

export type ClockMeasurementMethod = 'sntp' | 'w32tm_stripchart' | 'https_date' | 'unmeasured';

export type W32TimeServiceStatus = 'running' | 'stopped' | 'unknown';

export interface ClockDriftGuardState {
  autoSyncEnabled: boolean;
  driftMs: number; // signed ms offset relative to reference time (0 when unmeasured/unknown)
  absDriftMs: number;
  maxAllowedDriftMs: number; // 2,000 ms (or 1,500 ms critical PoS threshold)
  amberWarningThresholdMs?: number; // e.g. 500 ms early warning
  status: ClockDriftStatus;
  alertActive: boolean;
  timeSourceLabel: string;
  lastCheckedAt: string;
  nextScheduledCheckAt: string;
  lastSyncedAt: string | null;
  plainEnglishSummary: string;
  windowsSyncCommand: string;
  measurementMethod?: ClockMeasurementMethod;
  w32TimeServiceStatus?: W32TimeServiceStatus;
  lastResyncError?: string | null;
  requiresElevationForResync?: boolean;
  measuredSampleCount?: number;
  lastSyncSucceeded?: boolean | null;
  remediationCommand?: string | null;
}

/** Alias for ClockDriftGuardState. */
export type ClockDriftState = ClockDriftGuardState;

export interface StakingSafeguardsState {
  utxoConsolidation: UtxoConsolidationState;
  peerFirewall: PeerFirewallState;
  clockDrift: ClockDriftGuardState;
  hostExposure?: HostExposureAudit;
  taxLedgerSummary: {
    totalEvents: number;
    harvestCount: number;
    sweepCount: number;
    poolCreationCount: number;
    decommissionCount: number;
    totalTaxableRewardsMl: number;
    totalTaxableRewardsUsd: number;
    lastEventAt: string | null;
  };
}

export interface NetworkBenchmark {
  sourceLabel: string;
  liveIndexerConnected: boolean;
  liveChainHeight: number | null;
  livePoolCount: number | null;
  liveNetworkStakeMl: number | null;
  protocolEffectiveBalanceCapMl: number; // 600,000 ML
  protocolMinPledgeMl: number; // 40,000 ML
  protocolUnbondingBlocks: number; // 7,200 blocks
  protocolBlockTimeSeconds: number; // 120s
  fairMarket: {
    medianCostPerBlockMl: number;
    medianMarginRatioPct: number;
    typicalSaturationHeadroomPct: number;
    estimatedAnnualYieldRangePct: [number, number];
  };
  recommendedOptimal: {
    costPerBlockMl: number;
    marginRatioPct: number;
    targetSaturationPct: number;
    selfDelegationMl: number;
    oversaturationThresholdPct: number;
    holdDays: number;
    rationale: string;
  };
}

export interface OnboardingChecklistState {
  simulatedTestRunDone: boolean;
  keyBackupAndSpotCheckDone: boolean;
  walletsConfiguredDone: boolean;
  pcAndVpnCheckupDone: boolean;
}

export type ConfigSyncEndpointStatus =
  | 'synced'
  | 'reassigned'
  | 'recovering'
  | 'offline_port_free'
  | 'not_running';

export interface DynamicDaemonEndpoint {
  url: string;
  host: string;
  port: number;
  authSource: 'cookie_file' | 'auto_synced' | 'env_fallback' | 'none';
  cookieDetected: boolean;
  cookieFileName: string;
  cookieFingerprint: string;
  status: ConfigSyncEndpointStatus;
  daemonReachable?: boolean;
  plainEnglishNote: string;
}

export interface IndexerEndpointCandidate {
  id: string;
  label: string;
  url: string;
  apiVersion: string;
  kind: 'official_api' | 'local_node_rpc';
  status: 'active' | 'standby' | 'degraded' | 'unreachable';
  httpStatus: number | null;
  latencyMs: number | null;
  schemaCompatible: boolean;
  lastCheckedAt: string | null;
}

export interface CoreV150UpgradeReadiness {
  targetVersion: string;
  recommendedVersion?: string;
  activationBlockHeight: number;
  blocksRemaining: number | null;
  estimatedDaysRemaining: number | null;
  isCoreV150OrNewer: boolean;
  upgradeRequired: boolean;
  severity: 'ok' | 'warning' | 'critical';
  headline: string;
  detail: string;
}

export type CoreCompatibilityStatus =
  | 'compatible'
  | 'upgrade_required_below_min'
  | 'unsupported_newer_core'
  | 'prerelease_blocked';

export interface CoreCompatibilityInfo {
  status: CoreCompatibilityStatus;
  minSupportedVersion: string;
  maxTestedVersionExclusive: string;
  rangeLabel: string;
  headline: string;
  detail: string;
  requiresPoolOpsUpdate: boolean;
}

export interface CoreReleaseStatus {
  autoUpdateEnabled: boolean;
  installedVersion: string;
  installedVersionVerifiedFromDisk: boolean;
  latestVersion: string;
  status:
    | 'up_to_date'
    | 'checking'
    | 'routine_available'
    | 'downloading_verifying'
    | 'mandatory_hard_fork'
    | 'unsupported_newer_core';
  updateClassification:
    | 'none'
    | 'routine_non_consensus'
    | 'mandatory_hard_fork'
    | 'unsupported_minor_or_major';
  forkBlockHeight: number | null;
  releaseUrl: string;
  releasePublishedAt: string | null;
  releaseSummary: string;
  expectedAssetName: string;
  expectedSha256FromRelease: string | null;
  sha256Verified: boolean;
  supportedCoreRangeLabel: string;
  coreCompatibility: CoreCompatibilityInfo;
  lastCheckedAt: string;
  nextScheduledCheckAt: string;
  source: 'github_live' | 'official_cache';
  windowsNotificationSent: boolean;
  nodeDaemonVersion?: string | null;
  walletDaemonVersion?: string | null;
  daemonVersionSkewDetected?: boolean;
  daemonVersionSkewCritical?: boolean;
  daemonVersionSkewWarning?: string | null;
  v150UpgradeReadiness?: CoreV150UpgradeReadiness;
}

export interface ConfigSyncState {
  overallState: 'synced' | 'attention' | 'updating' | 'offline';
  lastAutoDiscoveryAt: string;
  discoveryIntervalSeconds: number;
  dataDirPath: string;
  configStoreSynced: boolean;
  nodeRpc: DynamicDaemonEndpoint;
  walletRpc: DynamicDaemonEndpoint;
  indexer: {
    activeUrl: string;
    activeApiVersion: string;
    status: 'healthy' | 'failover_local_rpc' | 'probing';
    httpStatus: number | null;
    schemaCompatible: boolean;
    tipFreshnessNote: string;
    liveChainHeight: number | null;
    lastCheckedAt: string;
    registry: IndexerEndpointCandidate[];
  };
  coreUpdater: CoreReleaseStatus;
}

export type StartupPhaseId =
  | 'verifying_binaries'
  | 'syncing_node'
  | 'syncing_wallet'
  | 'staking_active'
  | 'shutting_down'
  | 'recovering_node_crash'
  | 'error_hash_mismatch';

export type WalletRpcAuthMode = 'cookie_file' | 'user_pass';

export interface StartupStepView {
  step: 1 | 2 | 3 | 4;
  label: string;
  status: 'pending' | 'active' | 'completed' | 'error';
  detail: string;
}

export interface StartupControllerState {
  phase: StartupPhaseId;
  statusHeadline: string;
  steps: StartupStepView[];
  binaryInstaller: {
    targetDir: string;
    version: string;
    archiveName: string;
    checksumAssetName: string;
    expectedSha256: string;
    actualSha256: string | null;
    verificationStatus: 'verified' | 'downloading' | 'verifying_hash' | 'hash_mismatch_aborted';
    corruptedFileDeleted: boolean;
    errorMessage: string | null;
    extractedBinaries: string[];
  };
  nodePhase: {
    running: boolean;
    network: 'mainnet';
    bindAddress: string;
    dataDir: string;
    peerCount: number;
    syncProgressPct: number;
    syncedToTip: boolean;
    cliPreview: string;
    safeIbdModeFlagApplied?: boolean;
  };
  walletPhase: {
    running: boolean;
    network: 'mainnet';
    nodeRpcAddress: string;
    walletRpcBindAddress: string;
    authMode: WalletRpcAuthMode;
    noConflictingAuthFlags: boolean;
    prematureStakingFlagOmitted: boolean;
    walletLoaded: boolean;
    walletSynced: boolean;
    cliPreview: string;
  };
  stakingPhase: {
    rpcMethodCalled: 'staking_start' | null;
    stakingStatusResult: 'Staking' | 'NotStaking' | 'PausedForRecovery';
    verifiedActive: boolean;
    activeAccount: number;
  };
  lastShutdownOrder: {
    walletStoppedFirstAt: string | null;
    nodeStoppedSecondAt: string | null;
    verifiedCleanFlush: boolean;
    mode?: ShutdownMode;
    daemonsActuallyStopped?: boolean;
    stakingStoppedViaRpc?: boolean;
    nodeShutdownViaRpc?: boolean;
    summary?: string;
  };
}

export type CoreSwapPhase =
  | 'idle_up_to_date'
  | 'checking_releases'
  | 'staging_download'
  | 'verifying_sha256'
  | 'waiting_tx_quiesce'
  | 'stopping_wallet_first'
  | 'stopping_node_second'
  | 'swapping_versioned_bin'
  | 'relaunching_sync_order'
  | 'health_timeout_rollback'
  | 'paused_hard_fork'
  | 'unsupported_newer_core'
  | 'rejected_sha256_mismatch';

export type AppSelfUpdateStatus =
  | 'up_to_date'
  | 'checking'
  | 'update_available'
  | 'downloading_verifying'
  | 'applying_preserving_state'
  | 're_syncing_endpoints'
  | 'rolled_back';

export interface PreservedStateItem {
  id: string;
  label: string;
  detail: string;
  verifiedIntact: boolean;
}

export interface FullStackUpdateState {
  autoInstallEnabled: boolean; // Scripted compatible Core patch update preference (ml-poolops-autoupdater.ps1)
  autoRollbackOnFailure: boolean; // "Auto-Rollback on Failure" safety lock for scripted patch swaps
  hudBadgeState:
    | 'up_to_date'
    | 'staged_applying'
    | 'action_needed_hard_fork'
    | 'app_update_available'
    | 'rolled_back';
  hudBadgeLabel: string;
  coreBinaryUpdate: {
    installedVersion: string;
    installedVersionVerifiedFromDisk: boolean;
    previousVersion: string | null;
    latestVersion: string;
    stagedVersion: string | null;
    stagingDir: string;
    activeBinDir: string;
    previousBinDir: string | null;
    phase: CoreSwapPhase;
    phaseSummary: string;
    inFlightTxCount: number;
    sha256Verified: boolean;
    expectedSha256FromRelease: string | null;
    stagedArchiveSha256: string | null;
    supportedCoreRangeLabel: string;
    coreCompatibility: CoreCompatibilityInfo;
    healthCheckTimeoutSeconds: number;
    lastSwapAt: string | null;
    lastSwapResult: string;
    lastRollbackAt: string | null;
    lastRollbackReason: string | null;
    hardForkPausedAutoSwap: boolean;
    hardForkInstructions: string[];
    ibdSafeDeferralActive?: boolean;
    daemonVersionSkewWarning?: string | null;
  };
  appSelfUpdate: {
    currentAppVersion: string;
    latestAppVersion: string;
    previousAppVersion: string | null;
    releaseFeedUrl: string;
    releasePageUrl: string;
    releaseApiSource: 'github_live' | 'cached_fallback';
    updateAvailable: boolean;
    releasePublishedAt: string | null;
    releaseNotesSummary: string | null;
    installerAssetName: string | null;
    checksumAssetName: string | null;
    expectedInstallerSha256: string | null;
    verifyHashCommand: string | null;
    deliveryMode: 'manual_github_verified' | 'signed_electron_updater';
    status: AppSelfUpdateStatus;
    statusMessage: string;
    signatureVerified: boolean;
    sha256Verified: boolean;
    packageSha256: string | null;
    lastCheckedAt: string;
    lastAppliedAt: string | null;
    postUpdateEndpointResynced: boolean;
    preservedAssets: PreservedStateItem[];
  };
}

export type ResourceHealthLevel = 'green' | 'amber' | 'red';

export const MAX_GLOBAL_FLEET_POOLS = 250;

export type ResourceGuardScalingTier =
  | 'conservative'
  | 'balanced'
  | 'high_capacity'
  | 'unrestricted';

export type ResourceGuardBottleneck =
  | 'ram'
  | 'cpu'
  | 'tier_ceiling'
  | 'global_ceiling'
  | 'unrestricted'
  | 'below_min_ram';

export interface ResourceGuardTierPreview {
  tier: ResourceGuardScalingTier;
  label: string;
  maxPools: number;
  ramCap: number;
  cpuCap: number;
  windowsBufferPct: number;
  perPoolRamGb: number;
  poolsPerThread: number;
  tierCeiling: number;
  limitingFactor: ResourceGuardBottleneck;
}

export type ResourceGuardEnforcementMode = 'reported_only' | 'ps_script_only' | 'enforced';

export interface PcResourceGuardState {
  config: {
    ecoModeEnabled: boolean;
    belowNormalDuringSync: boolean;
    autoEnforceHardwareLimit: boolean;
    scalingTier: ResourceGuardScalingTier;
    customPoolCap: number;
    lowDiskBrakeEnabled: boolean;
    autoQuiesceOnCriticalDisk?: boolean;
  };
  metrics: {
    ramTotalGb: number;
    ramUsedGb: number;
    ramUsedPct: number;
    ramStatus: ResourceHealthLevel;
    ramLabel: string;
    cpuLoadPct: number;
    cpuCores: number;
    cpuStatus: ResourceHealthLevel;
    cpuLabel: string;
    ssdTotalGb: number;
    ssdFreeGb: number;
    ssdUsedPct: number;
    ssdStatus: ResourceHealthLevel;
    ssdLabel: string;
    sampledAt: string;
    telemetrySource: 'live_os' | 'drill_override';
    /** Exact filesystem path probed for free disk space (honors custom --datadir when configured). */
    dataDirProbePath?: string;
    /** Measured disk size in GB of the Mintlayer chain data directory (null if absent or unreadable). */
    measuredChainDirGb?: number | null;
  };
  hardwareLimit: {
    minimumRequiredRamGb: number;
    globalHardCapPools: number;
    activeTier: ResourceGuardScalingTier;
    windowsReservedBufferPct: number;
    windowsBufferGb: number;
    availableForOrchestratorGb: number;
    meetsMinimumRam: boolean;
    maxSafePools: number;
    ramCapPools: number;
    cpuCapPools: number;
    limitingFactor: ResourceGuardBottleneck;
    liveRamPressureBrakePct: number;
    liveRamPressureBlocked: boolean;
    currentActivePools: number;
    atHardwareCap: boolean;
    plainEnglishExplanation: string;
    tierPreviews: ResourceGuardTierPreview[];
  };
  cpuThrottling: {
    daemonPriority: 'Normal' | 'BelowNormal';
    syncHeavyActive: boolean;
    windowsPriorityNote: string;
    enforcementMode?: ResourceGuardEnforcementMode;
    enforcedPids?: number[];
  };
  lowDiskBrake: {
    warningActive: boolean;
    emergencyBrakeActive: boolean;
    warningThresholdGb: number;
    emergencyThresholdGb: number;
    bannerMessage: string | null;
    hysteresisSampleCount?: number;
    hysteresisThresholdSamples?: number;
    criticalDiskActionPending?: boolean;
    criticalDiskActionReason?: string | null;
  };
  warnings: string[];
}

/**
 * Unprivileged Windows Update pending-reboot & Active Hours status.
 */
export interface WindowsUpdateGuardStatus {
  pendingReboot: boolean;
  pendingRebootSources: string[];
  activeHoursStart: number | null;
  activeHoursEnd: number | null;
  updatesPausedUntil: string | null;
  lastCheckedAt: string | null;
  probeError?: string | null;
  maintenanceWindowAligned?: boolean | null;
  summary?: string;
}

export type HostPowerSource = 'ac' | 'battery' | 'ups' | 'unknown';

export interface UpsPowerGuardConfig {
  criticalPowerThresholdPct: number;
  criticalRuntimeMinutes?: number;
  autoQuiesceOnCriticalPower: boolean;
}

/**
 * Host AC / Battery / UPS telemetry and graceful-quiesce protection status.
 */
export interface UpsPowerStatus {
  powerSource: HostPowerSource;
  batteryPercent: number | null;
  estimatedRuntimeMinutes: number | null;
  criticalPowerThresholdPct: number;
  autoQuiesceOnCriticalPower: boolean;
  lastPowerEvent: string | null;
  lastPowerEventAt: string | null;
  quiesceTriggered?: boolean;
  lastCheckedAt?: string | null;
  probeError?: string | null;
}

/**
 * Thermal & CPU throttling guard health status level.
 */
export type ThermalGuardStatusLevel =
  | 'healthy'
  | 'warn'
  | 'critical'
  | 'unsupported'
  | 'unverified'
  | 'disabled';

/**
 * Operator configuration for Tier 3 #14 Thermal & CPU Throttling Guard.
 */
export interface ThermalGuardConfig {
  enabled: boolean;
  warnTempC: number;
  criticalTempC: number;
  autoEcoModeOnThermalWarn: boolean;
}

/**
 * Individual host temperature reading collected from ACPI, NVMe/SMART, or WMI sensors.
 */
export interface ThermalSensorReading {
  label: string;
  tempC: number;
  source: 'acpi' | 'nvme' | 'wmi';
}

/**
 * Live host CPU/NVMe thermal telemetry and automatic Eco Mode throttling status.
 */
export interface ThermalGuardStatus {
  config: ThermalGuardConfig;
  status: ThermalGuardStatusLevel;
  cpuTempC: number | null;
  nvmeTempC: number | null;
  maxTempC: number | null;
  readings: ThermalSensorReading[];
  supported: boolean;
  requiresElevation: boolean;
  consecutiveWarnSamples: number;
  ecoModeAutoEngaged: boolean;
  lastCheckedAt: string | null;
  probeError: string | null;
  summary: string;
}

/**
 * Operator configuration for Tier 3 #16 Unauthorized Wallet Spend & Ransomware Canary Guard.
 */
export interface WalletSpendCanaryConfig {
  spendGuardEnabled: boolean;
  minUnexpectedDropMlt: number;
  confirmationLagPolls: number;
  autoLockOnUnexpectedSpend: boolean;
  canaryEnabled: boolean;
  autoLockOnCanaryTrip: boolean;
}

/**
 * Authorized outbound spend record tracked by PoolOps to distinguish expected spends
 * from unexpected out-of-band wallet balance drops.
 */
export interface KnownOutboundSpendRecord {
  id: string;
  amountMlt: number;
  reason: string;
  txId?: string | null;
  recordedAtMs: number;
  expiresAtMs: number;
}

/**
 * Out-of-band unauthorized wallet spend detector status level.
 */
export type WalletSpendGuardStatusLevel =
  | 'monitoring'
  | 'alert_unexpected_spend'
  | 'disabled'
  | 'uninitialized';

/**
 * Live state of the out-of-band unauthorized wallet spend detector.
 */
export interface WalletSpendGuardStatus {
  enabled: boolean;
  status: WalletSpendGuardStatusLevel;
  lastObservedSpendableMlt: number | null;
  baselineSpendableMlt: number | null;
  lastUnexpectedDropMlt: number | null;
  consecutiveUnexpectedPolls: number;
  knownPendingOutboundMlt: number;
  autoLockTriggered: boolean;
  lastAlertAt: string | null;
  lastCheckedAt: string | null;
  summary: string;
}

/**
 * Isolated user-data ransomware canary integrity status level.
 */
export type RansomwareCanaryStatusLevel =
  | 'intact'
  | 'tampered'
  | 'missing'
  | 'suspicious_extension'
  | 'disabled'
  | 'uninitialized';

/**
 * Live integrity status of the local ransomware canary sentinel and suspicious-extension scan.
 */
export interface RansomwareCanaryStatus {
  enabled: boolean;
  status: RansomwareCanaryStatusLevel;
  canaryFilePath: string | null;
  expectedSha256Prefix: string | null;
  suspiciousFiles: string[];
  autoLockTriggered: boolean;
  lastVerifiedAt: string | null;
  lastTripAt: string | null;
  detail: string;
}

/**
 * Combined state for Tier 3 #16 Unauthorized Wallet Spend & Ransomware Canary Guard.
 */
export interface WalletSpendCanaryState {
  config: WalletSpendCanaryConfig;
  spendGuard: WalletSpendGuardStatus;
  ransomwareCanary: RansomwareCanaryStatus;
}

/**
 * Tier 2 #11 SSD / NVMe SMART health and chain-data growth forecast status level.
 */
export type SsdSmartStatusLevel =
  | 'healthy'
  | 'warn'
  | 'critical'
  | 'unsupported'
  | 'unverified';

/**
 * Per-drive SSD / NVMe SMART wear, thermal, and uncorrected error telemetry.
 */
export interface SsdSmartDriveHealth {
  friendlyName: string;
  mediaType: string;
  healthStatus: string;
  wearPct: number | null;
  temperatureC: number | null;
  readErrorsUncorrected: number | null;
  writeErrorsUncorrected: number | null;
  powerOnHours: number | null;
}

/**
 * Daily Mintlayer chain-data directory size and free-disk observation for linear growth forecasting.
 */
export interface ChainGrowthSample {
  dateIso: string;
  chainDirGb: number;
  freeDiskGb: number;
}

/**
 * Oversized log file detected inside Mintlayer data or PoolOps user-data directories.
 */
export interface BloatedLogFile {
  fileName: string;
  sizeMb: number;
  locationLabel: string;
}

/**
 * Operator configuration for Tier 2 #11 SSD / NVMe SMART Health & Chain-Data Growth Forecasting.
 */
export interface SsdSmartGuardConfig {
  enabled: boolean;
  wearWarnPct: number;
  forecastWarnDays: number;
  logBloatThresholdMb: number;
}

/**
 * Live SSD / NVMe SMART health telemetry, chain-data growth forecast, and bloated log audit.
 */
export interface SsdSmartForecastStatus {
  config: SsdSmartGuardConfig;
  status: SsdSmartStatusLevel;
  drives: SsdSmartDriveHealth[];
  maxWearPct: number | null;
  totalUncorrectedErrors: number;
  supported: boolean;
  requiresElevation: boolean;
  growthSamples: ChainGrowthSample[];
  dailyGrowthGbPerDay: number | null;
  daysUntil15GbWarning: number | null;
  daysUntil5GbBrake: number | null;
  bloatedLogs: BloatedLogFile[];
  lastCheckedAt: string | null;
  probeError: string | null;
  summary: string;
}

/**
 * Tier 2 #12 continuous runtime binary integrity verification status level.
 */
export type BinaryIntegrityStatusLevel =
  | 'verified'
  | 'mismatch'
  | 'unbaselined'
  | 'not_installed'
  | 'unverified';

/**
 * Managed daemon or watchdog artifact kind monitored by runtime binary integrity verification.
 */
export type BinaryIntegrityArtifactKind =
  | 'node_daemon'
  | 'wallet_rpc_daemon'
  | 'watchdog_script';

/**
 * Per-binary SHA-256 baseline comparison and running executable path coherence record.
 */
export interface BinaryIntegrityEntry {
  kind: BinaryIntegrityArtifactKind;
  fileName: string;
  expectedSha256: string | null;
  observedSha256: string | null;
  diskPath: string | null;
  runningExePath: string | null;
  runningProcessMatches: boolean | null;
  status: BinaryIntegrityStatusLevel;
  version?: string | null;
  detail: string;
}

/**
 * Operator configuration for Tier 2 #12 Continuous Runtime Binary Integrity Verification.
 */
export interface BinaryIntegrityConfig {
  enabled: boolean;
  enforcePreOpGate: boolean;
}

/**
 * Live continuous runtime binary integrity status, sealed manifest metadata, and gate audit trail.
 */
export interface BinaryIntegrityStatus {
  config: BinaryIntegrityConfig;
  status: BinaryIntegrityStatusLevel;
  manifestSealedWithDpapi: boolean;
  baselineRecordedAt: string | null;
  entries: BinaryIntegrityEntry[];
  mismatchedFiles: string[];
  lastVerifiedAt: string | null;
  lastBlockedOperation: string | null;
  lastBlockedAt: string | null;
  summary: string;
}

/**
 * Vault backup or sensitive key file found in an exposed or cloud-synced folder (filename only, no raw path leak).
 */
export interface ExposedBackupFile {
  fileName: string;
  folderCategory: string;
  riskReason: string;
  sizeBytes: number;
}

/**
 * Rotated DPAPI-sealed configuration snapshot metadata stored in isolated user-data.
 */
export interface ConfigSnapshotSummary {
  fileName: string;
  createdAt: string;
  sizeBytes: number;
  dpapiSealed: boolean;
}

/**
 * Metadata recorded when the operator last exported an encrypted vault backup bundle,
 * used to detect backup drift after fleet or cold-address changes.
 */
export interface LastVaultBackupMetadata {
  exportedAt: string;
  poolCountAtExport: number;
  coldAddressHash: string;
  formatVersion?: number;
}

/**
 * Operator configuration for Tier 2 #13 Backup Drift Detection, Scheduled Integrity Checks & Cloud-Sync Exposure Warning.
 */
export interface BackupGuardConfig {
  scheduledIntegrityCheckEnabled: boolean;
  integrityCheckIntervalDays: number;
  configSnapshotsEnabled: boolean;
  maxConfigSnapshots: number;
  cloudSyncScanEnabled: boolean;
}

/**
 * Live backup drift posture, scheduled vault integrity verification, rotated config snapshots,
 * and cloud-sync / Downloads backup exposure warning status.
 */
export interface BackupGuardStatus {
  config: BackupGuardConfig;
  backupDrifted: boolean;
  driftReasons: string[];
  lastBackupMeta: LastVaultBackupMetadata | null;
  currentPoolCount: number;
  currentColdAddressHash: string;
  lastScheduledIntegrityCheckAt: string | null;
  nextScheduledIntegrityCheckAt: string | null;
  lastIntegrityOk: boolean | null;
  lastIntegrityDetail: string;
  configSnapshots: ConfigSnapshotSummary[];
  lastSnapshotAt: string | null;
  exposedBackupFiles: ExposedBackupFile[];
  lastCloudScanAt: string | null;
  cloudScanError: string | null;
  summary: string;
}

export type DesktopPowerEventType =
  | 'on-battery'
  | 'on-ac'
  | 'suspend'
  | 'resume'
  | 'shutdown'
  | 'lock-screen'
  | 'unlock-screen';

export interface DesktopPowerEventPayload {
  event: DesktopPowerEventType;
  timestampIso?: string;
  onBattery?: boolean;
  batteryPercent?: number | null;
  estimatedRuntimeMinutes?: number | null;
}

/**
 * Canonical Companion SSE & Out-of-Band Alerting event types.
 */
export const POOLOPS_SSE_EVENT_TYPES = [
  'pool_decommissioned',
  'pool_margin_changed',
  'pool_cost_changed',
  'delegation_surge',
  'block_produced',
  'node_lag',
  'staking_stopped',
  'mempool_tx_seen',
  'vpn_dropped',
  'clock_drift',
  'low_disk_brake',
  'wallet_locked_after_reboot',
  'power_on_battery',
  'windows_reboot_pending',
  'exposed_rpc_socket',
  'thermal_throttling',
  'unexpected_wallet_spend',
  'ransomware_canary_tripped',
  'ssd_smart_warning',
  'binary_integrity_alert',
  'backup_exposure_warning',
] as const;

export type PoolOpsSseEventType = (typeof POOLOPS_SSE_EVENT_TYPES)[number];

export type AlertNotifierProvider = 'none' | 'webhook' | 'telegram' | 'discord';

export type AlertSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';

/**
 * Sanitized Out-of-Band Alerting configuration returned to the HUD.
 * Raw webhook URLs / bot tokens are NEVER exposed to the frontend; only `configuredSecretSaved`.
 */
export interface AlertNotifierConfig {
  enabled: boolean;
  provider: AlertNotifierProvider;
  configuredSecretSaved: boolean;
  telegramChatId?: string;
  cooldownSeconds: number;
  respectQuietHours: boolean;
  urgentOverrideQuietHours: boolean;
  redactAddressesAndBalances: boolean;
  subscribedEvents: string[];
}

/**
 * Write-only update payload for POST /api/alerts/config.
 * `secretUrlOrToken` is DPAPI-sealed on disk and never echoed back.
 */
export interface AlertNotifierConfigUpdatePayload {
  enabled?: boolean;
  provider?: AlertNotifierProvider;
  secretUrlOrToken?: string;
  clearSecret?: boolean;
  telegramChatId?: string;
  cooldownSeconds?: number;
  respectQuietHours?: boolean;
  urgentOverrideQuietHours?: boolean;
  redactAddressesAndBalances?: boolean;
  subscribedEvents?: string[];
}

export interface AlertNotifierStatus extends AlertNotifierConfig {
  lastSentAt: string | null;
  lastError: string | null;
  lastEventType?: string | null;
  suppressedByQuietHoursCount?: number;
  suppressedByCooldownCount?: number;
}

export interface AlertDispatchEvent {
  eventType: PoolOpsSseEventType | string;
  severity: AlertSeverity;
  title: string;
  message: string;
  urgent?: boolean;
  timestampIso?: string;
}

export interface AlertTestResult {
  ok: boolean;
  delivered: boolean;
  provider: AlertNotifierProvider;
  message: string;
  sentAt: string | null;
  error: string | null;
}

/**
 * Desktop HUD security & screen-capture / idle-lock preferences.
 */
export interface HudSecurityConfig {
  contentProtectionEnabled: boolean;
  idleLockMinutes: number;
  lockOnWindowsLockScreen: boolean;
  closeToTrayOnClose: boolean;
  hudPinConfigured?: boolean;
  hudLocked?: boolean;
}

/**
 * Live Electron desktop security status reported via IPC.
 */
export interface HudSecurityRuntimeStatus {
  contentProtectionEnabled: boolean;
  contentProtectionSupported: boolean;
  idleLockMinutes: number;
  lockOnWindowsLockScreen: boolean;
  closeToTrayOnClose: boolean;
  hudLocked: boolean;
  systemIdleSeconds: number;
  webRtcPolicyApplied: boolean;
}

/**
 * Explicit desktop shutdown mode so Safe Quit never misleads operators about daemon state.
 */
export type ShutdownMode = 'hud_only' | 'stop_staking_and_daemons';

export interface SafeShutdownResult {
  ok: boolean;
  mode: ShutdownMode;
  daemonsActuallyStopped: boolean;
  stakingStoppedViaRpc: boolean;
  nodeShutdownViaRpc: boolean;
  walletStoppedFirstAt: string | null;
  nodeStoppedSecondAt: string | null;
  verifiedCleanFlush: boolean;
  shutdownAt: string;
  timersDisposed: boolean;
  summary: string;
  warnings?: string[];
}

export type WindowsDeploymentArtifactId =
  | 'ps-watchdog'
  | 'ps-autoupdater'
  | 'task-xml'
  | 'vpn-config'
  | 'vpn-killswitch-ps1'
  | 'vpn-killswitch-rollback-ps1'
  | 'windows-active-hours-sync-ps1';

export interface WindowsDeploymentArtifact {
  id: WindowsDeploymentArtifactId | string;
  filename: string;
  title: string;
  description: string;
  content: string;
  requiresElevation?: boolean;
}

/**
 * Structured collection of generated Windows 11 deployment, watchdog, kill-switch, and active-hours scripts.
 */
export interface Windows11Artifacts {
  watchdogPs1: string;
  autoUpdaterPs1: string;
  taskSchedulerXml: string;
  vpnLoopbackGuardJson: string;
  vpnKillSwitchPs1?: string;
  vpnKillSwitchRollbackPs1?: string;
  windowsActiveHoursSyncPs1?: string;
  items?: WindowsDeploymentArtifact[];
}

export interface PersistedSafeguardsPreferences {
  autoConsolidateEnabled?: boolean;
  fragmentThresholdCount?: number;
  clockAutoSyncEnabled?: boolean;
}

/**
 * Unified persisted PC & VPN protection preferences stored in isolated user-data.
 */
export interface PersistedProtectionPreferences {
  safeguards?: PersistedSafeguardsPreferences;
  authMode?: WalletRpcAuthMode;
  autoRollbackOnFailure?: boolean;
  autoInstallEnabled?: boolean;
  vpnGuard?: Partial<VpnNetworkGuardConfig>;
  alertNotifier?: Partial<AlertNotifierConfig>;
  hudSecurity?: Partial<HudSecurityConfig>;
  upsGuard?: Partial<UpsPowerGuardConfig>;
  thermalGuard?: ThermalGuardConfig;
  outboundProxy?: OutboundProxyConfig;
  walletSpendCanary?: WalletSpendCanaryConfig;
  ssdSmartGuard?: SsdSmartGuardConfig;
  binaryIntegrity?: BinaryIntegrityConfig;
  backupGuard?: BackupGuardConfig;
  lastVaultBackupMeta?: LastVaultBackupMetadata | null;
}

export type SmokeTestCheckStatus = 'pass' | 'awaiting_user' | 'fail';

export interface SmokeTestCheckResult {
  id: string;
  title: string;
  passed: boolean;
  status: SmokeTestCheckStatus;
  durationMs: number;
  detail: string;
}

export interface SmokeTestReport {
  ok: boolean;
  ranAt: string;
  totalDurationMs: number;
  mode: OperatingMode;
  passedCount: number;
  awaitingUserCount: number;
  failedCount: number;
  totalCount: number;
  mainnetReady: boolean;
  summary: string;
  checks: SmokeTestCheckResult[];
}

export interface LiveDaemonWalletState {
  daemonReachable: boolean;
  walletOpen: boolean;
  walletLocked: boolean;
  encryptionEnabled: boolean;
  walletId: string | null;
  managedWalletPath: string;
  primaryDepositAddress: string | null;
  delegationOwnerAddress: string | null;
  accountAddresses?: string[];
  seedStoredInDaemon?: boolean | null;
  confirmedSpendableMl: number;
  stakingStatus: 'staking' | 'paused' | 'unknown';
  lastSyncedAt: string | null;
  lastError: string | null;
}

export interface PendingColdDecommissionRequest {
  poolId: string;
  poolLabel: string;
  outputAddress: string;
  unsignedHex: string;
  deepLinkUri: string;
  deepLinkQrDataUrl: string | null;
  createdAt: string;
}

export interface DashboardAnomalyItem {
  id: string;
  severity: 'warning' | 'critical';
  title: string;
  detail: string;
  targetTab: 'command' | 'vault' | 'protection' | 'audit' | 'oversaturation';
  poolId?: string;
}

export interface DashboardTelemetryState {
  nodeHealth: {
    nodeDaemonReachable: boolean;
    walletDaemonReachable: boolean;
    isInitialBlockDownload: boolean | null;
    uptimeSeconds: number;
    engineStartedAt: string;
  };
  networkPulse: {
    currentHeight: number;
    targetBlockTimeSeconds: number;
    observedAvgBlockTimeSeconds: number | null;
    lastBlockTimestamp: string | null;
    sampleCount: number;
  };
  fleetYield: {
    activePoolCount: number;
    totalPledgeMl: number;
    totalCompoundedMl: number;
    totalSelfDelegatedMl: number;
    totalExternalDelegatedMl: number;
    totalFleetStakeMl: number;
    blocks24h: number;
    blocks7d: number;
    blocks30d: number;
    totalBlocksProduced: number;
    windowSource: 'observed_session' | 'simulation';
    estDailyYieldMl: number;
    estMonthlyYieldMl: number;
  };
  harvestQueue: {
    eligiblePoolCount: number;
    nextBatchCount: number;
    remainingAfterNextBatch: number;
    inMempoolCooldownCount: number;
    maxPerTick: number;
    pacingMs: number;
    lastHarvestAt: string | null;
    lastBatchDispatchedCount: number;
    lastBatchRunAt: string | null;
    totalAutoHarvestedMl: number;
    nextAutopilotSyncInSeconds: number | null;
  };
  rpcIndexer: {
    walletRpcLastLatencyMs: number | null;
    walletRpcAvgLatencyMs: number | null;
    walletRpcTotalCalls: number;
    walletRpcErrorCount: number;
    walletRpcLastError: string | null;
    walletRpcLastSuccessAt: string | null;
    nodeRpcLastLatencyMs: number | null;
    indexerFreshPoolCount: number;
    indexerStalePoolCount: number;
    indexerTotalTrackedPools: number;
    indexerBatchSizePerTick: number;
    indexerCacheTtlSeconds: number;
    indexerCursorIndex: number;
    indexer429Count: number;
    indexerErrorCount: number;
    indexerLastBatchDurationMs: number | null;
    indexerLastBatchAt: string | null;
  };
  anomalies: DashboardAnomalyItem[];
}

export interface OrchestratorState {
  mode: OperatingMode;
  autopilotEnabled: boolean;
  simSpeed: SimSpeed;
  simElapsedSeconds: number;
  simBlockHeight: number;
  sharedNodeDaemon: {
    version: string;
    binarySha256: string;
    syncProgressPct: number;
    chainHeight: number;
    diskUsageGb: number;
    diskSavedBySharedNodeGb: number;
    rpcBindAddress: string;
    walletRpcBindAddress: string;
  };
  liveDaemonWallet: LiveDaemonWalletState;
  pendingColdDecommissionRequest: PendingColdDecommissionRequest | null;
  pendingColdDecommissionRequests: Record<string, PendingColdDecommissionRequest>;
  configSync: ConfigSyncState;
  startupController: StartupControllerState;
  fullStackUpdater: FullStackUpdateState;
  resourceGuard: PcResourceGuardState;
  safeguards: StakingSafeguardsState;
  rewardStrategy: RewardStrategyState;
  globalConfig: {
    targetPoolCount: number;
    defaultPledgeMl: number;
    defaultSelfDelegationMl: number;
    defaultCostPerBlockMl: number;
    defaultMarginRatioPct: number;
    defaultOversaturationThresholdPct: number;
    defaultHoldPolicy: HoldDurationOption;
    referenceMlUsdPrice: number;
    priceSourceNote: string;
    targetMonthlyProfitMl: number;
    targetMonthlyProfitUsd: number;
  };
  pools: StakingPool[];
  vault: VaultState;
  poolWalletRegistry: PoolWalletRegistryState;
  storageIsolation: StorageIsolationInfo;
  lastShareabilityScan: ShareabilityScanReport | null;
  lastSmokeTestReport: SmokeTestReport | null;
  watchdogConfig: WatchdogConfig;
  watchdogStatus: WatchdogStatus;
  vpnGuardConfig?: VpnNetworkGuardConfig;
  vpnGuardStatus?: VpnNetworkGuardStatus;
  hostExposureAudit?: HostExposureAudit;
  windowsUpdateGuard?: WindowsUpdateGuardStatus;
  upsPower?: UpsPowerStatus;
  thermalGuard?: ThermalGuardStatus;
  outboundProxy?: OutboundProxyStatus;
  walletSpendCanary?: WalletSpendCanaryState;
  ssdSmartForecast?: SsdSmartForecastStatus;
  binaryIntegrity?: BinaryIntegrityStatus;
  backupGuard?: BackupGuardStatus;
  alertNotifier?: AlertNotifierStatus;
  hudSecurity?: HudSecurityConfig;
  preFlightChecks: PreFlightCheckItem[];
  preFlightPassed: boolean;
  benchmark: NetworkBenchmark;
  onboardingChecklist: OnboardingChecklistState;
  dashboardTelemetry: DashboardTelemetryState;
  taxLedger: TaxLedgerEvent[];
  auditLogs: AuditLogEntry[];
}
