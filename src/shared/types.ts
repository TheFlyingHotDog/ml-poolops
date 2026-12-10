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

export interface WatchdogStatus {
  pcWatchdogState: 'protected' | 'recovering' | 'disabled';
  pcWatchdogTip: string;
  vpnLinkState: 'stable' | 'reconnecting' | 'disabled';
  vpnLinkTip: string;
  loopbackBound: string; // 127.0.0.1
  peerCount: number;
  indexerBackoffSeconds: number;
  lastRebootRecoveryAt: string | null;
  lastVpnRecoveryAt: string | null;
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

export interface UtxoConsolidationState {
  autoConsolidateEnabled: boolean;
  spendableSmallUtxoCount: number;
  spendableConsolidatedUtxoCount: number;
  lockedUnbondingUtxoCount: number; // Strictly protected 7,200-block unbonding UTXOs (never touched)
  fragmentThresholdCount: number; // Auto-consolidate when >= 12 small UTXOs
  idleLowFeeWindowActive: boolean;
  estimatedFeeRateMlPerTx: number;
  status: 'optimal' | 'fragmented_waiting_idle' | 'consolidating' | 'skipped_busy';
  statusSummary: string;
  totalConsolidationsRun: number;
  totalUtxosMerged: number;
  lastConsolidatedAt: string | null;
  lastConsolidationTxHash: string | null;
}

export interface PeerFirewallState {
  activePeerCount: number;
  minHealthyPeers: number; // 4 peers
  peerHealth: 'healthy' | 'low_peers_warning' | 'disconnected';
  peerWarningActive: boolean;
  warningMessage: string | null;
  p2pListenPort: number; // 3031
  firewallRuleName: string;
  firewallRuleStatus: 'configured_by_installer' | 'needs_check' | 'verified';
  installerFirewallIncluded: boolean;
  lastCheckedAt: string;
}

export interface ClockDriftGuardState {
  autoSyncEnabled: boolean;
  driftMs: number; // signed ms offset relative to reference time
  absDriftMs: number;
  maxAllowedDriftMs: number; // 2,000 ms (2 seconds)
  status: 'healthy' | 'warning_drift_exceeded' | 'syncing';
  alertActive: boolean;
  timeSourceLabel: string;
  lastCheckedAt: string;
  nextScheduledCheckAt: string;
  lastSyncedAt: string | null;
  plainEnglishSummary: string;
  windowsSyncCommand: string;
}

export interface StakingSafeguardsState {
  utxoConsolidation: UtxoConsolidationState;
  peerFirewall: PeerFirewallState;
  clockDrift: ClockDriftGuardState;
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

export interface DynamicDaemonEndpoint {
  url: string;
  host: string;
  port: number;
  authSource: 'cookie_file' | 'auto_synced' | 'env_fallback';
  cookieDetected: boolean;
  cookieFileName: string;
  cookieFingerprint: string;
  status: 'synced' | 'reassigned' | 'recovering';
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
  overallState: 'synced' | 'attention' | 'updating';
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

export interface PcResourceGuardState {
  config: {
    ecoModeEnabled: boolean;
    belowNormalDuringSync: boolean;
    autoEnforceHardwareLimit: boolean;
    scalingTier: ResourceGuardScalingTier;
    customPoolCap: number;
    lowDiskBrakeEnabled: boolean;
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
  };
  lowDiskBrake: {
    warningActive: boolean;
    emergencyBrakeActive: boolean;
    warningThresholdGb: number;
    emergencyThresholdGb: number;
    bannerMessage: string | null;
  };
  warnings: string[];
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
  preFlightChecks: PreFlightCheckItem[];
  preFlightPassed: boolean;
  benchmark: NetworkBenchmark;
  onboardingChecklist: OnboardingChecklistState;
  dashboardTelemetry: DashboardTelemetryState;
  taxLedger: TaxLedgerEvent[];
  auditLogs: AuditLogEntry[];
}
