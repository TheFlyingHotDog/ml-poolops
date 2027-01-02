export type OperatingMode = 'mainnet';

export type RewardStrategyMode = 'sweep_to_wallet' | 'hold_and_accumulate' | 'auto_fill_pools';

export type AutoFillPoolSelection = 'lowest_saturation' | 'selected_pool';

export type AutoFillPhase =
  | 'filling_pool'
  | 'accumulating_next_pool'
  | 'awaiting_pool_or_funds'
  | 'saturated_at_cap';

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

export interface AutoFillPoolFlowItem {
  poolId: string;
  poolAddress: string;
  poolLabel: string;
  saturationPct: number;
  isAutoFillTarget: boolean;
  harvestedOutMl: number;
  harvestedOutCount: number;
  lastHarvestOutAt: string | null;
  maturingOutMl: number;
  autoFilledInMl: number;
  autoFilledInCount: number;
  lastAutoFillInAt: string | null;
  netFlowMl: number;
}

export interface AutoFillTransferEvent {
  id: string;
  timestamp: string;
  direction: 'harvest_out' | 'auto_fill_in';
  poolLabel: string;
  mlAmount: number;
  txHash: string;
  notes: string;
}

export interface AutoFillRedistributionFlow {
  totalHarvestedToStagingMl: number;
  harvestedToStagingCount: number;
  lastHarvestToStagingAt: string | null;
  maturingHarvestMl: number;
  maturingHarvestCount: number;
  nextMaturingHarvestBlocks: number | null;
  spendableStagingMl: number;
  totalAutoFilledMl: number;
  autoFillStakeCount: number;
  lastAutoFillAt: string | null;
  perPool: AutoFillPoolFlowItem[];
  recentTransfers: AutoFillTransferEvent[];
}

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
  autoLaunchConfirmedAt: string | null; // ISO timestamp of explicit Mainnet opt-in; null in manual_hold
  autoLaunchPausedReason: string | null; // persisted reason when Auto-Launch auto-pauses
  autoLaunchLastCreatedAt: string | null; // ISO timestamp of last autonomous staking_create_pool broadcast
  autoLaunchTimeoutCooldownRemainingSec: number | null; // remaining seconds of 10m ambiguous staking_create_pool hold-off
  autoAdjustWithPrice: boolean; // auto-recalculates USD-anchored presets when ML USD price changes
  baseMlUsdPrice: number; // live fetched or cached/manual ML price in USD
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
  autoFillTargetSaturationPct: number; // 50..100% (default 100% -> ~599,990 ML optimal cap)
  autoFillPoolSelection: AutoFillPoolSelection; // 'lowest_saturation' | 'selected_pool'
  autoFillTargetPoolId: string | null; // explicit pool id/address when 'selected_pool'
  autoFillMinBatchMl: number; // >= 1 ML minimum spendable batch before auto-staking (default 100 ML)
  autoFillTargetCapMl: number; // derived ML cap for target saturation % (e.g. 599,990 ML at 100%)
  autoFillActivePoolId: string | null; // resolved active target pool id (null when all target pools full)
  autoFillActivePoolLabel: string | null; // resolved active target pool label
  autoFillActivePoolSaturationPct: number | null; // resolved active target pool saturation %
  autoFillRemainingToTargetMl: number; // ML needed to fill resolved target pool to cap
  autoFillTotalFleetRemainingMl: number; // ML needed to fill all eligible target pool(s) to cap
  autoFillPhase: AutoFillPhase; // current phase of Auto-Fill Existing Pools
  autoFillStatusSummary: string; // plain-English summary of Auto-Fill progress / status
  autoFillLastStakedAt: string | null; // ISO timestamp of last autonomous auto-fill delegation_stake
  autoFillTotalStakedMl: number; // cumulative ML auto-staked via Auto-Fill Existing Pools
  autoFillFlow?: AutoFillRedistributionFlow; // live source -> maturing -> staging -> target redistribution breakdown
  autoTrimExcessSelfDelegationEnabled: boolean; // opt-in: auto-unstake excess self-delegation above target cap -> PC Staging Wallet
  autoTrimThresholdMl: number; // minimum excess ML above cap before auto-trimming (1..599,990 ML, default 1,000 ML)
  autoTrimTotalTrimmedMl: number; // cumulative ML auto-trimmed back to PC Staging Wallet
  autoTrimLastTrimmedAt: string | null; // ISO timestamp of last autonomous excess self-delegation trim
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

export type UnstakeSelfDelegationMode = 'partial' | 'full';

export type UnstakeSelfDelegationDestination = 'main_wallet' | 'staging_wallet';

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
  pendingHarvestCountedAsSwept?: boolean | null;
  pendingUnstakeTxId?: string | null;
  pendingUnstakeKind?: 'active_unstake' | 'post_decommission_sweep' | null;
  pendingUnstakeAmountMl?: number | null;
  pendingUnstakePreBalanceMl?: number | null;
  pendingUnstakePreStakedMl?: number | null;
  pendingUnstakePreRewardsMl?: number | null;
  pendingUnstakeWithdrawnRewardsMl?: number | null;
  pendingUnstakeCountedAsSwept?: boolean | null;
  pendingUnstakeDestination?: string | null;
  pendingUnstakeStartedAt?: string | null;
  pendingUnstakeDelegationId?: string | null;
  pendingUnstakeAmbiguousTimeout?: boolean | null;
  pendingUnstakeIsAutoTrim?: boolean | null;
}

export type UnbondingLockKind =
  | 'pool_decommission'
  | 'delegation_unstake'
  | 'delegation_harvest';

export type UnbondingLockStatus = 'UNBONDING_LOCK' | 'MATURED';

export type UnbondingLockSource = 'local_action' | 'onchain_utxo' | 'ledger_backfill';

export interface UnbondingMaturityLock {
  id: string;
  kind: UnbondingLockKind;
  status: UnbondingLockStatus;
  poolId: string;
  poolLabel: string;
  delegationId: string | null;
  amountMl: number;
  destinationAddress: string;
  txHash: string;
  outputIndex?: number;
  source?: UnbondingLockSource;
  startHeight: number | null;
  totalBlocks: number;
  blocksRemaining: number;
  unlockHeight: number | null;
  startedAt: string;
  maturedAt?: string | null;
  pendingMempool?: boolean;
}

export interface StakingPool {
  id: string;
  poolAddress: string; // mpool1...
  label: string;
  state: PoolLifecycleState;
  pledgeMl: number; // >= 40,000 ML (original operator pledge; never overwritten upward by compounded rewards)
  initialPledgeMl?: number | null; // immutable original operator pledge persisted at creation or repaired from ML ledger
  compoundedPledgeRewardsMl: number; // compounds inside pool until decommission
  secondarySelfDelegationMl?: number; // balance of additional Account 0 mdelg1... slots beyond primary selfDelegation
  externalDelegatedMl: number; // third-party delegators
  totalStakeMl: number; // pledge + compounded + selfDelegation + secondarySelfDelegation + externalDelegated
  effectiveBalanceMl: number; // capped at 600,000 ML
  saturationPct: number; // (totalStakeMl / 600,000) * 100
  yieldDilutionPct: number; // % of theoretical yield lost when > 600,000 ML
  costPerBlockMl: number; // fixed at pool creation
  marginRatioPct: number; // fixed at pool creation (0 - 100%)
  coldDecommissionAddress: string; // mtc1...
  selfDelegation: SelfDelegationSlot;
  oversaturationThresholdPct: number; // default 100% (or 105%, 115%, 125%)
  holdPolicy: HoldDurationOption; // 1 Day to Indefinite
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

export type HudTabId = 'overview' | 'wallets' | 'companion' | 'activity' | 'system';

export interface WatchdogConfig {
  autoResumeAfterReboot: boolean; // ON by default
  keepPcAwakeWhileStaking: boolean; // ON by default (SetThreadExecutionState)
  minimizeToTrayOnClose: boolean; // ON by default
}

export type PcWatchdogState = 'protected' | 'partial' | 'recovering' | 'unverified' | 'disabled';

export interface ExposedRpcSocket {
  processName: string;
  pid: number;
  localAddress: string;
  localPort: number;
}

export type HostNetworkProfile = 'Private' | 'DomainAuthenticated' | 'Public' | 'Unknown';

/**
 * Read-only local host exposure audit: non-loopback RPC listeners and Windows network profile.
 */
export interface HostExposureAudit {
  exposedRpcSockets: ExposedRpcSocket[];
  activeNetworkProfile: HostNetworkProfile;
  activeNetworkAdapterName?: string | null;
  lastCheckedAt: string | null;
  probeError?: string | null;
}

export interface WatchdogStatus {
  pcWatchdogState: PcWatchdogState;
  pcWatchdogTip: string;
  loopbackBound: string; // 127.0.0.1
  peerCount: number;
  indexerBackoffSeconds: number;
  lastRebootRecoveryAt: string | null;
  desktopPowerBlockerActive?: boolean | null;
  desktopOpenAtLogin?: boolean | null;
  desktopTrayActive?: boolean | null;
  desktopWebRtcHardened?: boolean | null;
}

export interface PreFlightCheckItem {
  id: string;
  label: string;
  plainEnglish: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export type VaultKeyOrigin = 'wallet_rpc_daemon_mainnet';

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

export interface WalletRegistryEntry {
  id: string;
  role: 'hot_staking' | 'delegation_withdrawal' | 'main_harvest' | 'cold_decommission';
  label: string;
  publicAddress: string;
  maskedKeyRef: string;
  storageLocation: string;
  encryptionStatus: string;
  operationSource: 'live_wallet_rpc';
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
  unbondingStartHeight?: number | null;
  unbondingBlocksRemaining?: number;
  unbondingTotalBlocks?: number;
  maskedSigningKeyRef: string;
  operationSource: 'live_wallet_rpc';
  lastUpdatedAt: string;
}

export interface PoolWalletRegistryState {
  executionMode: 'live_wallet_rpc';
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
  stagingVaultBalanceMl: number;
  requiredFundingMl: number;
  feeBufferPerPoolMl: number;
  keyOrigin: VaultKeyOrigin;
  keyOriginLabel: string;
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

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  blockHeight: number;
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
  | 'delegation_stake'
  | 'delegation_unstake'
  | 'pool_decommission'
  | 'unbonding_maturity_sweep';

export interface TaxLedgerEvent {
  id: string;
  timestamp: string; // ISO-8601 UTC
  eventType: TaxEventType;
  poolLabel: string;
  mlAmount: number;
  unit: 'ML';
  usdPriceAtEvent: number;
  usdValueAtEvent: number;
  feeMl: number;
  destinationAddress: string;
  txHash: string;
  blockHeight: number;
  notes: string;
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
  daemonConnectedDone: boolean;
  walletsConfiguredDone: boolean;
  pcWatchdogDone: boolean;
  companionPairedDone?: boolean;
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
  maxAuditedVersion: string;
  maxTestedVersionExclusive: string;
  rangeLabel: string;
  headline: string;
  detail: string;
  requiresPoolOpsUpdate: boolean;
}

export interface CoreReleaseStatus {
  releaseMonitorEnabled: boolean;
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

export type AppReleaseChecksumSource =
  | 'sha256sums_and_digest'
  | 'sha256sums'
  | 'body_and_digest'
  | 'body'
  | 'digest'
  | 'mismatch_rejected'
  | 'none';

export interface AppReleaseStatus {
  installedVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  dismissedVersion: string | null;
  status: 'up_to_date' | 'checking' | 'update_available';
  releaseName: string | null;
  releaseUrl: string;
  releasePublishedAt: string | null;
  releaseSummary: string;
  installerAssetName: string | null;
  checksumAssetName: string | null;
  checksumAssetUrl: string | null;
  expectedInstallerSha256: string | null;
  checksumSource: AppReleaseChecksumSource;
  checksumMismatchDetected: boolean;
  verifyHashCommand: string | null;
  lastCheckedAt: string | null;
  nextScheduledCheckAt: string;
  source: 'github_live' | 'official_cache';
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
  appUpdater: AppReleaseStatus;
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
 * Canonical Companion SSE event types.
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
  'clock_drift',
  'low_disk_brake',
  'wallet_locked_after_reboot',
  'power_on_battery',
  'exposed_rpc_socket',
] as const;

export type PoolOpsSseEventType = (typeof POOLOPS_SSE_EVENT_TYPES)[number];

/**
 * Explicit desktop shutdown mode so Safe Quit never misleads operators about daemon state.
 */
export type ShutdownMode = 'hud_only' | 'stop_staking_and_daemons';

export type DaemonManagerStatus =
  | 'not_installed'
  | 'installed_stopped'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'starting_node'
  | 'syncing_node'
  | 'starting_wallet'
  | 'running'
  | 'stopping'
  | 'error';

export interface DaemonManagerState {
  status: DaemonManagerStatus;
  desiredRunning: boolean;
  installed: boolean;
  installedVersion: string | null;
  availableVersion: string | null;
  updateAvailable: boolean;
  installSupported: boolean;
  binDir: string;
  nodeExePath: string | null;
  walletExePath: string | null;
  managedNodePid: number | null;
  managedWalletPid: number | null;
  adoptedExternalNode: boolean;
  adoptedExternalWallet: boolean;
  externalWatchdogDetected: boolean;
  downloadProgressPct: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  syncProgressPct: number;
  isInitialBlockDownload: boolean | null;
  nodeRunning: boolean;
  walletRunning: boolean;
  walletNeedsUnlockNotice: boolean;
  ibdShutdownInProgress: boolean;
  ibdShutdownElapsedSec: number;
  ibdStallDetected: boolean;
  ibdStalledMinutes: number;
  ibdStalledAtHeight: number | null;
  ibdStallAutoRestartCount: number;
  crashRetryCount: number;
  nextRetryAt: string | null;
  headline: string;
  lastError: string | null;
  lastActionAt: string | null;
}

export interface SafeShutdownResult {
  ok: boolean;
  mode: ShutdownMode;
  daemonsActuallyStopped: boolean;
  stakingStoppedViaRpc: boolean;
  nodeShutdownViaRpc: boolean;
  ibdFlushStillInProgress?: boolean;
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
  | 'task-xml';

export interface WindowsDeploymentArtifact {
  id: WindowsDeploymentArtifactId | string;
  filename: string;
  title: string;
  description: string;
  content: string;
  requiresElevation?: boolean;
}

/**
 * Structured collection of generated Windows 11 watchdog & Task Scheduler startup artifacts.
 */
export interface Windows11Artifacts {
  watchdogPs1: string;
  taskSchedulerXml: string;
  items?: WindowsDeploymentArtifact[];
}

export interface PersistedSafeguardsPreferences {
  clockAutoSyncEnabled?: boolean;
}

/**
 * Unified persisted PC protection preferences stored in isolated user-data.
 */
export interface PersistedProtectionPreferences {
  safeguards?: PersistedSafeguardsPreferences;
  authMode?: WalletRpcAuthMode;
  upsGuard?: Partial<UpsPowerGuardConfig>;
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
  targetTab: HudTabId;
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
    windowSource: 'observed_session' | 'onchain_history';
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
  daemonManager: DaemonManagerState;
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
  unbondingLocks?: UnbondingMaturityLock[];
  vault: VaultState;
  poolWalletRegistry: PoolWalletRegistryState;
  storageIsolation: StorageIsolationInfo;
  watchdogConfig: WatchdogConfig;
  watchdogStatus: WatchdogStatus;
  hostExposureAudit?: HostExposureAudit;
  upsPower?: UpsPowerStatus;
  preFlightChecks: PreFlightCheckItem[];
  preFlightPassed: boolean;
  benchmark: NetworkBenchmark;
  onboardingChecklist: OnboardingChecklistState;
  dashboardTelemetry: DashboardTelemetryState;
  taxLedger: TaxLedgerEvent[];
  auditLogs: AuditLogEntry[];
}
