import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  computeAutoFillRedistributionFlow,
  createEmptyAutoFillFlow,
} from '../shared/autoFillFlow.ts';
import {
  generateDeterministicMintlayerAddress,
  validateMintlayerAddress,
} from '../shared/bech32.ts';
import { formatSaturationPct } from '../shared/collapsibleSections.ts';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AuditLogEntry,
  type AutoFillPoolSelection,
  type DashboardTelemetryState,
  type DesktopPowerEventPayload,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type HostExposureAudit,
  type LaunchThresholdPreset,
  type LiveDaemonWalletState,
  type OrchestratorState,
  type PcResourceGuardState,
  type PendingColdDecommissionRequest,
  type PersistedSafeguardsPreferences,
  type PoolLaunchBehavior,
  type PoolOpsSseEventType,
  type PoolWalletRegistryState,
  type PreFlightCheckItem,
  type RewardStrategyMode,
  type SafeShutdownResult,
  type ShutdownMode,
  type StakingPool,
  type TaxLedgerEvent,
  type UnbondingMaturityLock,
  type UnstakeSelfDelegationDestination,
  type UnstakeSelfDelegationMode,
  type UpsPowerGuardConfig,
  type UpsPowerStatus,
  type WalletRpcAuthMode,
  type WatchdogStatus,
} from '../shared/types.ts';
import { type PoolOpsSseEventV1 } from './companionInterop.ts';
import {
  buildDefaultBenchmark,
  type DiscoveredOnChainLock,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  type MintlayerRpcMethod,
  probeLiveMlUsdPrice,
  probeMintlayerMainnetIndexer,
  RECOMMENDED_CORE_VERSION,
  SUPPORTED_CORE_RANGE_LABEL,
} from './mintlayerRpc.ts';
import { ColdDecommissionService } from './coldDecommissionService.ts';
import { ConfigUpdateEngine } from './configUpdateEngine.ts';
import { DaemonManager } from './daemonManager.ts';
import {
  HotWalletRpcService,
  isAmbiguousMintlayerRpcResult,
} from './hotWalletRpcService.ts';
import { MainnetAutopilotService } from './mainnetAutopilotService.ts';
import {
  findInitialPledgeAtomsFromLedger,
  MainnetSyncService,
  type PoolBlockWindowCounts,
  repairCorruptedInitialPledgesFromLedger,
} from './mainnetSyncService.ts';
import { PcResourceGuard } from './pcResourceGuard.ts';
import {
  buildTaxLedgerCsv,
  StakingSafeguardsManager,
} from './stakingSafeguards.ts';
import { StartupController } from './startupController.ts';
import {
  LocalUserDataStore,
  type PersistedUserProfile,
} from './userDataStore.ts';

import {
  AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS,
  ATOMS_PER_ML,
  atomsToFixedDecimal,
  atomsToMlNumberFloor,
  AUTO_FILL_DEFAULT_MIN_BATCH_ML,
  AUTO_FILL_DEFAULT_TARGET_SATURATION_PCT,
  AUTO_FILL_MAX_MIN_BATCH_ML,
  AUTO_FILL_MAX_TARGET_SATURATION_PCT,
  AUTO_FILL_MIN_TARGET_SATURATION_PCT,
  AUTO_TRIM_DEFAULT_THRESHOLD_ML,
  AUTO_TRIM_MAX_THRESHOLD_ML,
  AUTO_TRIM_MIN_THRESHOLD_ML,
  AUTOPILOT_HARVEST_PACING_MS,
  AUTOPILOT_MAX_HARVESTS_PER_TICK,
  BLOCK_TIME_SECONDS,
  computeAutoFillCapMlForPool,
  computeAutoTrimPlanAtoms,
  computeEffectivePoolBalanceAtoms,
  computeEffectivePoolBalanceMl,
  computeEffectiveYieldEfficiencyRatio,
  computePoolFillHeadroomAtoms,
  computePoolSaturationPercent,
  ESTIMATED_NETWORK_FEE_ML,
  extractRpcTransactionFeeMl,
  FEE_BUFFER_PER_POOL_ML,
  INDEXER_CACHE_TTL_MS,
  INDEXER_MAX_POOLS_PER_TICK,
  MAINNET_FINAL_SUPPLY_ATOMS,
  MAINNET_FINAL_SUPPLY_ML,
  MANUAL_TOPUP_GAS_RESERVE_ML,
  MIN_PLEDGE_ML,
  ML_ATOM_DECIMALS,
  mlToAtomsFloor,
  OPTIMAL_POOL_SATURATION_CAP_ML,
  PLEDGE_INFLUENCE_DEN,
  PLEDGE_INFLUENCE_NUM,
  POOL_SATURATION_K,
  UNBONDING_BLOCKS,
  validateLocalLoopbackBindAddress,
} from './orchestratorMath.ts';

export {
  ATOMS_PER_ML,
  AUTO_FILL_DEFAULT_MIN_BATCH_ML,
  AUTO_FILL_DEFAULT_TARGET_SATURATION_PCT,
  AUTO_FILL_MAX_MIN_BATCH_ML,
  AUTO_FILL_MAX_TARGET_SATURATION_PCT,
  AUTO_FILL_MIN_TARGET_SATURATION_PCT,
  AUTO_TRIM_DEFAULT_THRESHOLD_ML,
  AUTO_TRIM_MAX_THRESHOLD_ML,
  AUTO_TRIM_MIN_THRESHOLD_ML,
  computeAutoFillCapMlForPool,
  computeAutoTrimPlanAtoms,
  computeEffectivePoolBalanceAtoms,
  computeEffectivePoolBalanceMl,
  computeEffectiveYieldEfficiencyRatio,
  computePoolFillHeadroomAtoms,
  computePoolSaturationPercent,
  extractRpcTransactionFeeMl,
  MAINNET_FINAL_SUPPLY_ATOMS,
  MAINNET_FINAL_SUPPLY_ML,
  MANUAL_TOPUP_GAS_RESERVE_ML,
  ML_ATOM_DECIMALS,
  OPTIMAL_POOL_SATURATION_CAP_ML,
  PLEDGE_INFLUENCE_DEN,
  PLEDGE_INFLUENCE_NUM,
  POOL_SATURATION_K,
  validateLocalLoopbackBindAddress,
};

export class OrchestratorEngine {
  public readonly userDataStore: LocalUserDataStore;
  public readonly configUpdateEngine: ConfigUpdateEngine;
  public readonly startupController: StartupController;
  public readonly daemonManager: DaemonManager;
  public readonly pcResourceGuard: PcResourceGuard;
  public readonly safeguards: StakingSafeguardsManager;
  private readonly hotWalletRpcService: HotWalletRpcService;
  private readonly coldDecommissionService: ColdDecommissionService;
  private readonly mainnetSyncService: MainnetSyncService;
  private readonly mainnetAutopilotService: MainnetAutopilotService;
  private state: OrchestratorState;
  private allMainnetTaxLedger: TaxLedgerEvent[] = [];
  private isHydratingBootState = true;
  private daemonDesiredRunning = false;
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private mainnetLoopHandle: ReturnType<typeof setInterval> | null = null;
  private startupProbesTimer: ReturnType<typeof setTimeout> | null = null;
  private hostExposurePollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private lastUpsQuiesceAtMs = 0;
  private mainnetTxChain: Promise<void> = Promise.resolve();
  private modeEpoch = 0;
  private walletLockState: 'unlocked' | 'locked' | 'unknown' = 'unknown';
  private confirmedSpendableAtoms = 0n;
  private companionCallbackBaseUrlResolver: (() => string | null | undefined) | null = null;
  private companionPairedChecker: (() => boolean) | null = null;
  private operationalEventPublisher:
    | ((ev: Omit<PoolOpsSseEventV1, 'schema_version' | 'event_id' | 'timestamp_ms'>) => void)
    | null = null;
  private desktopRuntimeTelemetry: {
    powerBlockerActive: boolean | null;
    openAtLogin: boolean | null;
    trayActive: boolean | null;
    webRtcHardened: boolean | null;
    updatedAt: string | null;
  } = {
    powerBlockerActive: null,
    openAtLogin: null,
    trayActive: null,
    webRtcHardened: null,
    updatedAt: null,
  };
  private peerCountStaleFromRpc = false;
  private peerCountRpcError: string | null = null;
  private lastCriticalDiskQuiesceAtMs = 0;
  private lastDiskProbeDir: string | null = null;
  private prevAlertFlags = {
    lowDiskBrake: false,
    clockDrift: false,
    walletLockedAfterReboot: false,
    exposedRpcSocket: false,
    ibdSyncStalled: false,
  };
  private operatorPausedMainnetStaking = false;
  private deferAutoFillFallbackUntilMs = 0;
  private hasConfirmedMainnetTipHeight = false;
  private lastAdvancedUnbondingTipHeight = 0;
  private mainnetAccountTotalBlocksProduced = 0;
  private liveWalletRpcConnected = false;
  private readonly engineStartedAtMs = Date.now();
  private readonly engineStartedAtIso = new Date(this.engineStartedAtMs).toISOString();
  private nodeDaemonReachable = false;
  private isInitialBlockDownload: boolean | null = null;

  constructor() {
    this.userDataStore = new LocalUserDataStore();
    this.hotWalletRpcService = new HotWalletRpcService({
      getState: () => this.state,
      getPublicState: () => this.getState(),
      getUserDataDir: () => this.userDataStore.userDataDir,
      getRpcDataDir: () => this.userDataStore.rpcDataDir,
      getModeEpoch: () => this.modeEpoch,
      getWalletLockState: () => this.walletLockState,
      setWalletLockState: (next) => this.setWalletLockState(next),
      setNodeDaemonReachable: (reachable) => {
        this.nodeDaemonReachable = reachable;
      },
      setLiveWalletRpcConnected: (connected) => {
        this.liveWalletRpcConnected = connected;
      },
      setConfirmedSpendableAtoms: (atoms) => {
        this.confirmedSpendableAtoms = atoms;
      },
      isOperatorPausedMainnetStaking: () => this.operatorPausedMainnetStaking,
      ensureMainnetStakingStarted: () => this.ensureMainnetStakingStarted(),
      recomputeDerivedState: () => this.recomputeDerivedState(),
      withMainnetTxLock: (fn) => this.withMainnetTxLock(fn),
      appendLog: (category, summary, detail, severity, rpcMethod, poolId) =>
        this.appendLog(category, summary, detail, severity, rpcMethod, poolId),
    });
    this.coldDecommissionService = new ColdDecommissionService({
      getState: () => this.state,
      getUserDataDir: () => this.userDataStore.userDataDir,
      isOutsideAppDir: () => this.userDataStore.isOutsideAppDir,
      getModeEpoch: () => this.modeEpoch,
      getWalletLockState: () => this.walletLockState,
      setWalletLockState: (next) => this.setWalletLockState(next),
      hasConfirmedMainnetTipHeight: () => this.hasConfirmedMainnetTipHeight,
      getActiveBlockHeight: () => this.getActiveBlockHeight(),
      getEffectiveMainWalletForDisplay: () => this.getEffectiveMainWalletForDisplay(),
      resolveCompanionBroadcastCallbackUrl: (cb) => this.resolveCompanionBroadcastCallbackUrl(cb),
      callLocalMintlayerRpc: (target, method, params, timeoutOverrideMs) =>
        this.callLocalMintlayerRpc(target, method, params, timeoutOverrideMs),
      extractAddressList: (raw) => this.extractAddressList(raw),
      extractPoolIdSet: (raw) => this.extractPoolIdSet(raw),
      fetchLiveDaemonHotAddresses: () => this.fetchLiveDaemonHotAddresses(),
      fetchLiveDaemonHotAddressesWithStatus: () =>
        this.hotWalletRpcService.fetchLiveDaemonHotAddressesWithStatus(),
      resolveActualMainnetTxFeeMl: (rpcResult, txId) =>
        this.resolveActualMainnetTxFeeMl(rpcResult, txId),
      deleteIndexerCacheEntry: (poolAddress) => {
        this.mainnetSyncService.deleteIndexerCacheEntry(poolAddress);
      },
      recalcPoolMetrics: (pool) => this.recalcPoolMetrics(pool),
      persistMainnetPoolsSafe: (expectedEpoch) => this.persistMainnetPoolsSafe(expectedEpoch),
      saveMainnetPools: (pools) => this.userDataStore.saveMainnetPools(pools),
      recomputeDerivedState: () => this.recomputeDerivedState(),
      withMainnetTxLock: (fn) => this.withMainnetTxLock(fn),
      recordTaxEvent: (eventType, poolLabel, mlAmount, feeMl, destinationAddress, notes, txHash) =>
        this.recordTaxEvent(eventType, poolLabel, mlAmount, feeMl, destinationAddress, notes, txHash),
      recordDelegationUnbondingLock: (opts) => {
        this.recordDelegationUnbondingLock(opts);
      },
      getAmbiguousHarvestHoldoffRemainingSec: (poolAddress) =>
        this.mainnetAutopilotService.getAmbiguousHarvestHoldoffRemainingSec(poolAddress),
      getAmbiguousDecommissionHoldoffRemainingSec: (poolAddress) =>
        this.mainnetAutopilotService.getAmbiguousDecommissionHoldoffRemainingSec(poolAddress),
      recordAmbiguousDecommissionHoldoff: (poolAddress) => {
        this.mainnetAutopilotService.recordAmbiguousDecommissionHoldoff(poolAddress);
      },
      appendLog: (category, summary, detail, severity, rpcMethod, poolId) =>
        this.appendLog(category, summary, detail, severity, rpcMethod, poolId),
    });
    this.mainnetSyncService = new MainnetSyncService({
      getState: () => this.state,
      getPublicState: () => this.getState(),
      getStorageIsolationInfo: () => this.userDataStore.getStorageIsolationInfo(),
      getEffectiveMainWalletForDisplay: () => this.getEffectiveMainWalletForDisplay(),
      getEffectiveColdAddressForPool: () => this.getEffectiveColdAddressForPool(),
      getWalletLockState: () => this.walletLockState,
      getRpcTelemetry: () => this.hotWalletRpcService.getRpcTelemetry(),
      getModeEpoch: () => this.modeEpoch,
      getEngineStartedAt: () => ({ ms: this.engineStartedAtMs, iso: this.engineStartedAtIso }),
      isNodeDaemonReachable: () => this.nodeDaemonReachable,
      setNodeDaemonReachable: (reachable) => {
        this.nodeDaemonReachable = reachable;
      },
      isLiveWalletRpcConnected: () => this.liveWalletRpcConnected,
      getIsInitialBlockDownload: () => this.isInitialBlockDownload,
      setIsInitialBlockDownload: (ibd) => {
        this.isInitialBlockDownload = ibd;
      },
      hasConfirmedMainnetTipHeight: () => this.hasConfirmedMainnetTipHeight,
      setHasConfirmedMainnetTipHeight: (confirmed) => {
        this.hasConfirmedMainnetTipHeight = confirmed;
      },
      getActiveBlockHeight: () => this.getActiveBlockHeight(),
      getMainnetAccountTotalBlocksProduced: () => this.mainnetAccountTotalBlocksProduced,
      setMainnetAccountTotalBlocksProduced: (count) => {
        this.mainnetAccountTotalBlocksProduced = count;
      },
      setPeerCountRpcState: (stale, error) => {
        this.peerCountStaleFromRpc = stale;
        this.peerCountRpcError = error;
        const peerFirewallState = this.safeguards.getState().peerFirewall;
        peerFirewallState.peerCountStale = stale;
        peerFirewallState.peerCountError = error;
      },
      getAutopilotTelemetry: () => this.mainnetAutopilotService.getAutopilotTelemetry(),
      createAutoHarvestableAtomsResolver: () =>
        this.mainnetAutopilotService.createAutoHarvestableAtomsResolver(),
      getPendingSelfDelegationTx: (poolId) =>
        this.mainnetAutopilotService.getPendingSelfDelegationTx(poolId),
      deletePendingSelfDelegationTx: (poolId) =>
        this.mainnetAutopilotService.deletePendingSelfDelegationTx(poolId),
      clearPendingPoolCreateTimeout: () =>
        this.mainnetAutopilotService.clearPendingPoolCreateTimeout(),
      rollbackEvictedSelfDelegationStake: (opts) => {
        this.rollbackEvictedSelfDelegationStake(opts);
      },
      clearPendingColdRequest: (poolId, opts) =>
        this.coldDecommissionService.clearPendingRequest(poolId, opts),
      getBroadcastColdDecommMeta: (poolId) =>
        this.coldDecommissionService.getBroadcastDecommMeta(poolId),
      clearBroadcastColdDecommOnEviction: (poolId) =>
        this.coldDecommissionService.clearBroadcastAttemptOnEviction(poolId),
      rollbackEvictedHarvestTaxEvent: (opts) => {
        this.rollbackEvictedHarvestTaxEvent(opts);
      },
      rollbackEvictedDelegationUnstakeTaxEvents: (opts) => {
        this.rollbackEvictedDelegationUnstakeTaxEvents(opts);
      },
      confirmDelegationUnbondingLock: (opts) =>
        this.confirmDelegationUnbondingLock(opts),
      recordDelegationUnbondingLock: (opts) => {
        this.recordDelegationUnbondingLock(opts);
      },
      removeEvictedUnbondingLock: (txHash) =>
        this.removeEvictedUnbondingLock(txHash),
      advanceUnbondingLocksForHeight: (liveTipHeight) =>
        this.advanceUnbondingLocksForHeight(liveTipHeight),
      advanceAllUnbondingCountdownsForHeight: (liveTipHeight) =>
        this.advanceAllUnbondingCountdownsForHeight(liveTipHeight),
      reconcileDiscoveredOnChainUnbondingLocks: (discovered, currentTipHeight) =>
        this.reconcileDiscoveredOnChainUnbondingLocks(discovered, currentTipHeight),
      hasDeferredColdSweep: (poolId) => this.coldDecommissionService.hasDeferredSweep(poolId),
      clearDeferredSweepTracking: (poolId) =>
        this.coldDecommissionService.clearDeferredSweepTracking(poolId),
      executeDeferredSelfDelegationSweepForPool: (pool, reasonPrefix, opts) =>
        this.executeDeferredSelfDelegationSweepForPool(pool, reasonPrefix, opts),
      callLocalMintlayerRpc: (target, method, params, timeoutOverrideMs) =>
        this.callLocalMintlayerRpc(target, method, params, timeoutOverrideMs),
      probeLiveDaemonWallet: () => this.probeLiveDaemonWallet(),
      checkPendingTxStatus: (txId) => this.checkPendingTxStatus(txId),
      checkPendingTxDetails: (txId) => this.checkPendingTxDetails(txId),
      ensureMainnetStakingStarted: () => this.ensureMainnetStakingStarted(),
      advancePendingMainnetSelfDelegation: (pool) => this.advancePendingMainnetSelfDelegation(pool),
      getNextPoolNumber: () => this.getNextPoolNumber(),
      createMainnetPoolObject: (opts) => this.createMainnetPoolObject(opts),
      resolveInitialPledgeAtomsFromLedger: (pool, maxAllowedAtoms) =>
        findInitialPledgeAtomsFromLedger(
          pool,
          this.getAllTaxLedgerEvents(),
          maxAllowedAtoms,
          this.state.pools
        ),
      recalcPoolMetrics: (pool) => this.recalcPoolMetrics(pool),
      persistMainnetPoolsSafe: (expectedEpoch) => this.persistMainnetPoolsSafe(expectedEpoch),
      persistLocalUserProfile: () => this.persistLocalUserProfile(),
      recomputeDerivedState: () => this.recomputeDerivedState(),
      withMainnetTxLock: (fn) => this.withMainnetTxLock(fn),
      recordTaxEvent: (eventType, poolLabel, mlAmount, feeMl, destinationAddress, notes, txHash) =>
        this.recordTaxEvent(eventType, poolLabel, mlAmount, feeMl, destinationAddress, notes, txHash),
      appendLog: (category, summary, detail, severity, rpcMethod, poolId) =>
        this.appendLog(category, summary, detail, severity, rpcMethod, poolId),
    });
    this.mainnetAutopilotService = new MainnetAutopilotService({
      getState: () => this.state,
      getPublicState: () => this.getState(),
      getUserDataDir: () => this.userDataStore.userDataDir,
      isOutsideAppDir: () => this.userDataStore.isOutsideAppDir,
      getModeEpoch: () => this.modeEpoch,
      getWalletLockState: () => this.walletLockState,
      setWalletLockState: (next) => this.setWalletLockState(next),
      getConfirmedSpendableAtoms: () => this.confirmedSpendableAtoms,
      isOperatorPausedMainnetStaking: () => this.operatorPausedMainnetStaking,
      canScalePoolsTo: (targetPoolCount, currentPoolCount) =>
        this.pcResourceGuard.canScalePoolsTo(targetPoolCount, currentPoolCount),
      callLocalMintlayerRpc: (target, method, params, timeoutOverrideMs) =>
        this.callLocalMintlayerRpc(target, method, params, timeoutOverrideMs),
      probeLiveDaemonWallet: () => this.probeLiveDaemonWallet(),
      fetchLiveDaemonHotAddresses: () => this.fetchLiveDaemonHotAddresses(),
      fetchLiveDaemonHotAddressesWithStatus: () =>
        this.hotWalletRpcService.fetchLiveDaemonHotAddressesWithStatus(),
      extractPoolIdSet: (raw) => this.extractPoolIdSet(raw),
      resolveNewPoolIdAfterCreate: (rpcResult, existingPoolIds) =>
        this.resolveNewPoolIdAfterCreate(rpcResult, existingPoolIds),
      resolveActualMainnetTxFeeMl: (rpcResult, txId) =>
        this.resolveActualMainnetTxFeeMl(rpcResult, txId),
      ensureDaemonDelegationOwnerAddress: () => this.ensureDaemonDelegationOwnerAddress(),
      checkPendingTxStatus: (txId) => this.checkPendingTxStatus(txId),
      syncLiveMainnetFromWalletRpc: (quiet) => this.syncLiveMainnetFromWalletRpc(quiet),
      initiateDecommissionUnlocked: (pool, reason) =>
        this.initiateDecommissionUnlocked(pool, reason),
      deleteIndexerCacheEntry: (poolAddress) =>
        this.mainnetSyncService.deleteIndexerCacheEntry(poolAddress),
      getNextPoolNumber: () => this.getNextPoolNumber(),
      createMainnetPoolObject: (opts) => this.createMainnetPoolObject(opts),
      recalcPoolMetrics: (pool) => this.recalcPoolMetrics(pool),
      persistMainnetPoolsSafe: (expectedEpoch) => this.persistMainnetPoolsSafe(expectedEpoch),
      persistLocalUserProfile: () => this.persistLocalUserProfile(),
      recomputeDerivedState: () => this.recomputeDerivedState(),
      withMainnetTxLock: (fn) => this.withMainnetTxLock(fn),
      recordTaxEvent: (eventType, poolLabel, mlAmount, feeMl, destinationAddress, notes, txHash) =>
        this.recordTaxEvent(eventType, poolLabel, mlAmount, feeMl, destinationAddress, notes, txHash),
      recordDelegationUnbondingLock: (opts) => {
        this.recordDelegationUnbondingLock(opts);
      },
      rollbackEvictedSelfDelegationStake: (opts) => {
        this.rollbackEvictedSelfDelegationStake(opts);
      },
      appendLog: (category, summary, detail, severity, rpcMethod, poolId) =>
        this.appendLog(category, summary, detail, severity, rpcMethod, poolId),
    });
    this.configUpdateEngine = new ConfigUpdateEngine(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      },
      this.userDataStore.userDataDir
    );
    this.configUpdateEngine.setLiveModeChecker(() => true);
    this.startupController = new StartupController(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      () => {
        const cs = this.configUpdateEngine.getState();
        return {
          version: cs.coreUpdater.installedVersion,
          nodeBind: `${cs.nodeRpc.host}:${cs.nodeRpc.port}`,
          walletBind: `${cs.walletRpc.host}:${cs.walletRpc.port}`,
          dataDir: cs.dataDirPath,
          autopilotEnabled: this.state ? this.state.autopilotEnabled : false,
          mode: 'mainnet',
          liveDaemonRpcVerified: this.liveWalletRpcConnected,
          installedVersionVerifiedFromDisk: cs.coreUpdater.installedVersionVerifiedFromDisk,
          expectedSha256FromRelease: cs.coreUpdater.expectedSha256FromRelease,
          nodeDaemonReachable: this.nodeDaemonReachable,
          isInitialBlockDownload: this.isInitialBlockDownload,
          liveWalletOpen: this.state?.liveDaemonWallet?.walletOpen ?? false,
          liveStakingActive: this.state?.liveDaemonWallet?.stakingStatus === 'staking',
          livePeerCount: this.nodeDaemonReachable
            ? (this.state?.watchdogStatus?.peerCount ?? 0)
            : 0,
          actualSha256: this.readInstalledArchiveSha256(),
          daemonManagerState: this.daemonManager ? this.daemonManager.getState() : null,
        };
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      }
    );
    this.pcResourceGuard = new PcResourceGuard(
      (category, summary, detail, severity) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity);
        }
      },
      () => {
        const activePoolCount = this.state
          ? this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length
          : 0;
        const isHeavySyncing = this.isInitialBlockDownload === true;
        const dmState = this.daemonManager ? this.daemonManager.getState() : null;
        const managedDaemonPids = [dmState?.managedNodePid, dmState?.managedWalletPid].filter(
          (pid): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0
        );
        return { activePoolCount, isHeavySyncing, managedDaemonPids };
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      }
    );
    this.safeguards = new StakingSafeguardsManager(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      () => ({
        peerCount: this.state ? this.state.watchdogStatus.peerCount : 0,
        isNodeSynced: this.state ? this.state.sharedNodeDaemon.syncProgressPct >= 100 : false,
        lockedUnbondingPoolCount: this.state
          ? this.state.pools.filter((p) => p.state === 'UNBONDING_LOCK').length
          : 0,
        stagingVaultBalanceMl: this.state ? this.state.vault.stagingVaultBalanceMl : 0,
        unitLabel: 'ML',
        blockHeight: this.state ? this.getActiveBlockHeight() : 0,
        effectiveMlUsdPrice: this.state ? this.state.rewardStrategy.effectiveMlUsdPrice : 0.085,
        mode: 'mainnet',
        liveWalletRpcConnected: this.liveWalletRpcConnected,
      })
    );
    // Zero-Personal-Data Architecture:
    // Fresh installs ALWAYS start with completely blank Main Wallet & Cold Decommission addresses.
    // Personal user settings are loaded strictly from isolated %LOCALAPPDATA%\ML-PoolOps\user-data\.
    const savedProfile = this.userDataStore.loadUserProfile();
    this.daemonDesiredRunning = Boolean(savedProfile?.daemonDesiredRunning);

    this.daemonManager = new DaemonManager({
      managedRootDir: this.userDataStore.getManagedRootDir(),
      userDataDir: this.userDataStore.userDataDir,
      rpcCall: (target, method, params, timeoutMs) =>
        this.callLocalMintlayerRpc(
          target,
          method as MintlayerRpcMethod,
          (params as unknown[] | Record<string, unknown>) ?? [],
          timeoutMs
        ),
      isLowDiskBrakeActiveFn: () => {
        this.pcResourceGuard.refreshDiskProbeSyncIfPending?.();
        return this.pcResourceGuard.getState().lowDiskBrake.emergencyBrakeActive;
      },
      getNetworkTipHeight: () => {
        const benchTip = this.state?.benchmark?.liveChainHeight ?? null;
        if (benchTip !== null && benchTip > 0) return benchTip;
        const idx = this.state?.configSync?.indexer;
        if (
          idx &&
          idx.liveChainHeight !== null &&
          idx.liveChainHeight > 0 &&
          (idx.status !== 'failover_local_rpc' || this.isInitialBlockDownload === false)
        ) {
          return idx.liveChainHeight;
        }
        return null;
      },
      onNodeProbeTelemetry: ({ bestBlockHeight, isInitialBlockDownload }) => {
        if (!this.state || this.state.mode !== 'mainnet') return;
        this.nodeDaemonReachable = true;
        if (typeof isInitialBlockDownload === 'boolean') {
          this.isInitialBlockDownload = isInitialBlockDownload;
        }
        if (
          typeof bestBlockHeight === 'number' &&
          Number.isFinite(bestBlockHeight) &&
          bestBlockHeight > 0
        ) {
          const roundedHeight = Math.round(bestBlockHeight);
          this.state.sharedNodeDaemon.chainHeight = roundedHeight;
          const prevTip =
            typeof this.state.benchmark.liveChainHeight === 'number' &&
            Number.isFinite(this.state.benchmark.liveChainHeight) &&
            this.state.benchmark.liveChainHeight > 0
              ? this.state.benchmark.liveChainHeight
              : 0;
          if (isInitialBlockDownload === false || (prevTip > 0 && roundedHeight > prevTip)) {
            const nextTip = Math.max(roundedHeight, prevTip);
            this.state.benchmark.liveChainHeight = nextTip;
            this.hasConfirmedMainnetTipHeight = true;
            this.advanceAllUnbondingCountdownsForHeight(nextTip);
          }
        }
      },
      getEndpoints: () => {
        const cs = this.configUpdateEngine.getState();
        return {
          nodeBind: `${cs.nodeRpc.host}:${cs.nodeRpc.port}`,
          walletBind: `${cs.walletRpc.host}:${cs.walletRpc.port}`,
          dataDir: this.getActiveChainDataDir(),
          authMode: this.startupController.getAuthMode(),
          detectedNodeCookiePath: this.configUpdateEngine.findActiveCookiePath('node-rpc-cookie'),
        };
      },
      getWalletStatus: () => ({
        walletOpen: this.state?.liveDaemonWallet?.walletOpen ?? false,
        walletLocked: Boolean(this.state?.liveDaemonWallet?.walletLocked),
        walletConfiguredOnDisk: Boolean(
          this.state?.liveDaemonWallet?.managedWalletPath &&
            fs.existsSync(this.state.liveDaemonWallet.managedWalletPath)
        ),
      }),
      loadPersistedDesiredRunning: () => this.daemonDesiredRunning,
      savePersistedDesiredRunning: (desired) => {
        this.daemonDesiredRunning = desired;
        if (this.state) {
          this.persistLocalUserProfile();
        }
      },
      loadManagedRecord: () => this.userDataStore.loadManagedDaemonsRecord(),
      saveManagedRecord: (rec) => this.userDataStore.saveManagedDaemonsRecord(rec),
      clearManagedRecord: () => this.userDataStore.clearManagedDaemonsRecord(),
      onStateChanged: () => {
        if (this.state) {
          this.state.daemonManager = this.daemonManager.getState();
          this.state.startupController = this.startupController.getState();
        }
      },
      onConfigResync: async () => {
        await this.configUpdateEngine.detectAndSyncDiskCoreVersion();
        await this.configUpdateEngine.runLocalDiscoveryAndCookieSync(false);
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      },
      onWalletProbe: async () => {
        await this.probeLiveDaemonWallet();
      },
      log: (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
    });

    this.safeguards.setPeerProbeCallback(() => this.probeLiveNodePeerCount());

    const activeChainDataDir = this.getActiveChainDataDir();
    this.lastDiskProbeDir = activeChainDataDir;
    this.pcResourceGuard.setDataDirProbePath(activeChainDataDir);
    this.pcResourceGuard.setCriticalDiskCallback((info) => {
      if (!this.state) return;
      const isDrill = this.pcResourceGuard.getState().metrics.telemetrySource === 'drill_override';
      if (!isDrill) {
        this.emitOperationalAlertAndSse({
          eventType: 'low_disk_brake',
          severity: 'CRITICAL',
          title: `CRITICAL SSD Free Space (< 2 GB): ${info.freeGb.toFixed(1)} GB left`,
          message: info.reason,
          urgent: true,
          newValue: info.freeGb,
        });
      }
      if (
        info.autoQuiesceEnabled &&
        this.state.mode === 'mainnet' &&
        !isDrill &&
        Date.now() - this.lastCriticalDiskQuiesceAtMs > 60_000
      ) {
        this.lastCriticalDiskQuiesceAtMs = Date.now();
        void this.executeGracefulDaemonStop(
          `Critical low SSD space (${info.freeGb.toFixed(1)} GB < 2 GB on ${info.probePath})`,
          { clearDesiredRunning: true }
        );
      }
    });

    const initialMainWallet = savedProfile?.mainWalletDepositAddress || '';
    const initialColdDecommission = savedProfile?.coldDecommissionAddress || '';
    const initialBenchmark = buildDefaultBenchmark();
    const persistedMainnetEvents = this.userDataStore
      .readPersistedLedgerEvents()
      .filter((ev) => ev.unit === 'ML') as unknown as TaxLedgerEvent[];
    persistedMainnetEvents.sort(
      (a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || '')
    );
    this.allMainnetTaxLedger = [...persistedMainnetEvents];
    const initialMainnetLedger = persistedMainnetEvents.slice(0, 500);
    // M8: Exclude Hold-mode reward_harvest rows sent to PC Staging Wallet so Hold-mode
    // rewards aren't double-counted alongside their later reward_sweep to Main Wallet.
    const initialMainWalletLower = initialMainWallet.trim().toLowerCase();
    const initialMainnetSweptTotal = Number(
      persistedMainnetEvents
        .filter((ev) => {
          if (ev.eventType === 'reward_sweep') return true;
          if (ev.eventType !== 'reward_harvest') return false;
          if (/PC Staging Wallet/i.test(ev.notes || '')) return false;
          if (initialMainWalletLower) {
            return (ev.destinationAddress || '').trim().toLowerCase() === initialMainWalletLower;
          }
          return true;
        })
        .reduce((sum, ev) => sum + (Number.isFinite(ev.mlAmount) ? ev.mlAmount : 0), 0)
        .toFixed(4)
    );
    const initialMainnetPools = this.userDataStore.loadMainnetPools();
    // Safe one-time repair for persisted pools whose pledgeMl was previously overwritten upward
    // with compounded rewards (strictly cross-referenced against unit === 'ML' pool_creation rows),
    // plus refreshing any persisted yieldDilutionPct values from the old oversaturation cliff.
    {
      const pledgeRepair = repairCorruptedInitialPledgesFromLedger(
        initialMainnetPools,
        this.allMainnetTaxLedger
      );
      const repairedSet = new Set(pledgeRepair.repairedPoolIds);
      const zAtoms = MAINNET_FINAL_SUPPLY_ATOMS / POOL_SATURATION_K;
      let refreshedMetrics = false;
      for (const pool of initialMainnetPools) {
        if (repairedSet.has(pool.id)) {
          this.recalcPoolMetrics(pool);
          refreshedMetrics = true;
        } else if (pool.state !== 'SWEPT_COMPLETE') {
          const componentTotalAtoms =
            mlToAtomsFloor(pool.pledgeMl) +
            mlToAtomsFloor(Math.max(0, pool.compoundedPledgeRewardsMl || 0)) +
            mlToAtomsFloor(pool.selfDelegation?.stakedMl || 0) +
            mlToAtomsFloor(Math.max(0, pool.selfDelegation?.pendingRewardsMl || 0)) +
            mlToAtomsFloor(Math.max(0, pool.secondarySelfDelegationMl || 0)) +
            mlToAtomsFloor(pool.externalDelegatedMl || 0);
          const totalAtoms =
            componentTotalAtoms > 0n ? componentTotalAtoms : mlToAtomsFloor(pool.totalStakeMl);
          const expectedDilution =
            totalAtoms > zAtoms && totalAtoms > 0n
              ? Number(((totalAtoms - zAtoms) * 10_000n + totalAtoms / 2n) / totalAtoms) / 100
              : 0;
          if ((pool.yieldDilutionPct || 0) !== expectedDilution) {
            pool.yieldDilutionPct = expectedDilution;
            refreshedMetrics = true;
          }
        }
      }
      if (pledgeRepair.repairedCount > 0 || pledgeRepair.stampedCount > 0 || refreshedMetrics) {
        this.userDataStore.saveMainnetPools(initialMainnetPools);
      }
    }
    const initialUnbondingLocks = this.userDataStore.loadUnbondingLocks();
    const knownMainnetHeight = initialBenchmark.liveChainHeight ?? 0;
    // Backfill recent Mainnet reward_harvest ledger rows into unbondingLocks on boot if not already tracked
    {
      const existingTxSet = new Set<string>();
      for (const lk of initialUnbondingLocks) {
        const cleanTx = (lk.txHash || '').trim().toLowerCase();
        if (/^[0-9a-f]{64}$/.test(cleanTx)) existingTxSet.add(cleanTx);
      }
      let latestKnownHeight = knownMainnetHeight > 0 ? knownMainnetHeight : 0;
      for (const ev of this.allMainnetTaxLedger) {
        if (typeof ev.blockHeight === 'number' && Number.isFinite(ev.blockHeight) && ev.blockHeight > latestKnownHeight) {
          latestKnownHeight = Math.round(ev.blockHeight);
        }
      }
      for (const p of initialMainnetPools) {
        if (
          typeof p.unbondingStartHeight === 'number' &&
          Number.isFinite(p.unbondingStartHeight) &&
          p.unbondingStartHeight > latestKnownHeight
        ) {
          latestKnownHeight = Math.round(p.unbondingStartHeight);
        }
      }
      for (const lk of initialUnbondingLocks) {
        if (typeof lk.startHeight === 'number' && Number.isFinite(lk.startHeight) && lk.startHeight > latestKnownHeight) {
          latestKnownHeight = Math.round(lk.startHeight);
        }
      }
      const bootNowMs = Date.now();
      const elevenDaysMs = 11 * 86_400_000;
      let backfilledAny = false;
      // Group recent untracked reward_harvest + delegation_unstake ledger rows by 64-hex txHash so
      // split unstakes (principal + rewards sharing one tx_id) backfill into one exact delegation_unstake lock.
      const backfillByTx = new Map<
        string,
        {
          kind: 'delegation_harvest' | 'delegation_unstake';
          amountAtoms: bigint;
          poolLabel: string;
          destinationAddress: string;
          blockHeight: number;
          timestamp: string;
        }
      >();
      for (const ev of this.allMainnetTaxLedger) {
        if (ev.eventType !== 'reward_harvest' && ev.eventType !== 'delegation_unstake') continue;
        const cleanTx = (ev.txHash || '').trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(cleanTx) || existingTxSet.has(cleanTx)) continue;
        if (typeof ev.mlAmount !== 'number' || !Number.isFinite(ev.mlAmount) || ev.mlAmount <= 0) continue;
        const evHeight =
          typeof ev.blockHeight === 'number' && Number.isFinite(ev.blockHeight) && ev.blockHeight > 0
            ? Math.round(ev.blockHeight)
            : 0;
        if (evHeight <= 0) continue;
        const withinHeightWindow =
          latestKnownHeight > 0
            ? latestKnownHeight - evHeight < UNBONDING_BLOCKS
            : true;
        const evTsMs = Date.parse(ev.timestamp || '');
        const withinTimeWindow =
          knownMainnetHeight > 0
            ? true
            : Number.isFinite(evTsMs) && bootNowMs - evTsMs >= -300_000 && bootNowMs - evTsMs <= elevenDaysMs;
        if (!withinHeightWindow || !withinTimeWindow) continue;

        const prev = backfillByTx.get(cleanTx);
        const addAtoms = mlToAtomsFloor(ev.mlAmount);
        if (prev) {
          prev.amountAtoms += addAtoms;
          if (ev.eventType === 'delegation_unstake') {
            prev.kind = 'delegation_unstake';
          }
          if (!prev.destinationAddress && ev.destinationAddress) {
            prev.destinationAddress = ev.destinationAddress.trim();
          }
        } else {
          backfillByTx.set(cleanTx, {
            kind: ev.eventType === 'delegation_unstake' ? 'delegation_unstake' : 'delegation_harvest',
            amountAtoms: addAtoms,
            poolLabel: (ev.poolLabel || '').trim(),
            destinationAddress: (ev.destinationAddress || '').trim(),
            blockHeight: evHeight,
            timestamp: ev.timestamp || new Date(bootNowMs).toISOString(),
          });
        }
      }
      for (const [cleanTx, agg] of backfillByTx.entries()) {
        if (initialUnbondingLocks.length >= 200) break;
        const unlockH = agg.blockHeight + UNBONDING_BLOCKS;
        const remBlocks =
          knownMainnetHeight > 0 ? Math.max(0, unlockH - knownMainnetHeight) : UNBONDING_BLOCKS;
        if (remBlocks === 0) continue;

        const matchedPool = initialMainnetPools.find(
          (p) => p.label.trim().toLowerCase() === agg.poolLabel.toLowerCase()
        );
        initialUnbondingLocks.push({
          id: `unbond-backfill-${cleanTx.slice(0, 12)}`,
          kind: agg.kind,
          status: 'UNBONDING_LOCK',
          poolId: matchedPool?.poolAddress || matchedPool?.id || '',
          poolLabel: (agg.poolLabel || matchedPool?.label || 'Staking Pool').trim() || 'Staking Pool',
          delegationId: matchedPool?.selfDelegation?.delegationId ?? null,
          amountMl: atomsToMlNumberFloor(agg.amountAtoms, 6),
          destinationAddress: agg.destinationAddress,
          txHash: cleanTx,
          source: 'ledger_backfill',
          startHeight: agg.blockHeight,
          totalBlocks: UNBONDING_BLOCKS,
          blocksRemaining: remBlocks,
          unlockHeight: unlockH,
          startedAt: agg.timestamp,
          maturedAt: null,
          pendingMempool: false,
        });
        existingTxSet.add(cleanTx);
        backfilledAny = true;
      }
      if (backfilledAny) {
        this.userDataStore.saveUnbondingLocks(initialUnbondingLocks);
      }
    }
    const initialActivePoolsCount = initialMainnetPools.filter(
      (p) => p.state !== 'SWEPT_COMPLETE'
    ).length;
    this.hasConfirmedMainnetTipHeight = knownMainnetHeight > 0;

    this.state = {
      mode: 'mainnet',
      autopilotEnabled: false,
      daemonManager: this.daemonManager.getState(),
      sharedNodeDaemon: {
        version: `mintlayer-core ${RECOMMENDED_CORE_VERSION} (RBB Lab Official)`,
        binarySha256: '',
        syncProgressPct: 0,
        chainHeight: 0,
        diskUsageGb: 0,
        diskSavedBySharedNodeGb: 0,
        rpcBindAddress: '127.0.0.1:3030',
        walletRpcBindAddress: '127.0.0.1:3034',
      },
      liveDaemonWallet: {
        daemonReachable: false,
        walletOpen: false,
        walletLocked: false,
        encryptionEnabled: false,
        walletId: null,
        managedWalletPath: path.join(this.userDataStore.userDataDir, 'mainnet-hot-wallet.sqlite'),
        primaryDepositAddress: null,
        delegationOwnerAddress: null,
        accountAddresses: [],
        seedStoredInDaemon: null,
        confirmedSpendableMl: 0,
        stakingStatus: 'unknown',
        lastSyncedAt: null,
        lastError: null,
      },
      pendingColdDecommissionRequest: null,
      pendingColdDecommissionRequests: {},
      configSync: this.configUpdateEngine.getState(),
      startupController: this.startupController.getState(),
      resourceGuard: this.pcResourceGuard.getState(),
      safeguards: this.safeguards.getState(),
      rewardStrategy: {
        mode: 'hold_and_accumulate',
        maxPoolCap: 10,
        sweepThresholdMl: 25,
        harvestThresholdMl: 1_176, // ~$100 USD at $0.085 (Balanced preset)
        harvestPreset: 'balanced_100_usd',
        harvestCustomUsdAnchor: null,
        minLaunchThresholdMl: MIN_PLEDGE_ML + FEE_BUFFER_PER_POOL_ML, // 40,025 ML protocol floor + fee buffer
        customLaunchThresholdMl: 51_790, // 40,000 + ~$1,000 USD self-delegation + 25 fee
        launchSelfDelegationMl: 11_765,
        launchPreset: 'balanced_1000_usd',
        launchSelfCustomUsdAnchor: null,
        launchBehavior: 'manual_hold',
        autoLaunchConfirmedAt: null,
        autoLaunchPausedReason: null,
        autoLaunchLastCreatedAt: null,
        autoLaunchTimeoutCooldownRemainingSec: null,
        autoAdjustWithPrice: true,
        baseMlUsdPrice: 0.085,
        effectiveMlUsdPrice: 0.085,
        priceFeedStatus: 'cached_fallback',
        priceFeedSourceLabel: 'Cached ML reference price ($0.085 — probing live feed…)',
        lastPriceUpdatedAt: null,
        estimatedNetworkFeeMl: ESTIMATED_NETWORK_FEE_ML,
        adaptivePresets: {
          harvestFrequentMl: 294,
          harvestBalancedMl: 1_176,
          harvestBatchSaverMl: 5_882,
          launchFastestTotalMl: 40_319,
          launchFastestSelfMl: 294,
          launchBalancedTotalMl: 51_790,
          launchBalancedSelfMl: 11_765,
          launchPeakMatchTotalMl: 80_025,
          launchPeakMatchSelfMl: 40_000,
        },
        readyToLaunchPool: false,
        readyPoolsCount: 0,
        launchPlanSummary:
          'Launches 1 pool (40,000 ML pledge + 11,765 ML self-delegation + 25 ML fee)',
        nextPoolReserveMl: 0,
        nextPoolRequiredMl: 51_790,
        nextPoolProgressPct: 0,
        nextPoolNumber: 1,
        totalSweptToMainWalletMl: initialMainnetSweptTotal,
        pendingUnlockedSweepMl: 0,
        autoFallbackTriggeredAt: null,
        autoFallbackReason: null,
        lastStrategySwitchAt: null,
        autoSpawnBlockedReason: null,
        autoFillTargetSaturationPct: AUTO_FILL_DEFAULT_TARGET_SATURATION_PCT,
        autoFillPoolSelection: 'lowest_saturation',
        autoFillTargetPoolId: null,
        autoFillMinBatchMl: AUTO_FILL_DEFAULT_MIN_BATCH_ML,
        autoFillTargetCapMl: computeAutoFillCapMlForPool(AUTO_FILL_DEFAULT_TARGET_SATURATION_PCT),
        autoFillActivePoolId: null,
        autoFillActivePoolLabel: null,
        autoFillActivePoolSaturationPct: null,
        autoFillRemainingToTargetMl: 0,
        autoFillTotalFleetRemainingMl: 0,
        autoFillPhase: 'accumulating_next_pool',
        autoFillStatusSummary: 'No active pools yet — accumulating Staging reserve toward Pool #1.',
        autoFillLastStakedAt: null,
        autoFillTotalStakedMl: 0,
        autoFillFlow: createEmptyAutoFillFlow(),
        autoTrimExcessSelfDelegationEnabled: false,
        autoTrimThresholdMl: AUTO_TRIM_DEFAULT_THRESHOLD_ML,
        autoTrimTotalTrimmedMl: 0,
        autoTrimLastTrimmedAt: null,
      },
      globalConfig: {
        targetPoolCount: Math.max(1, initialActivePoolsCount),
        defaultPledgeMl: 40_000,
        defaultSelfDelegationMl: 100,
        defaultCostPerBlockMl: 2,
        defaultMarginRatioPct: 3.5,
        defaultOversaturationThresholdPct: 105,
        defaultHoldPolicy: { type: 'days', days: 7 },
        referenceMlUsdPrice: 0.085,
        priceSourceNote:
          'User-editable reference valuation (no fabricated live ticker; adjust to current market rate).',
        targetMonthlyProfitMl: 2_500,
        targetMonthlyProfitUsd: 212.5,
      },
      pools: initialMainnetPools,
      unbondingLocks: initialUnbondingLocks,
      vault: {
        mainWalletDepositAddress: initialMainWallet,
        coldDecommissionAddress: initialColdDecommission,
        isFreshInstallUnconfigured: !initialMainWallet && !initialColdDecommission,
        stagingVaultBalanceMl: 0,
        requiredFundingMl: 0,
        feeBufferPerPoolMl: FEE_BUFFER_PER_POOL_ML,
        keyOrigin: 'wallet_rpc_daemon_mainnet',
        keyOriginLabel: 'Mainnet wallet-rpc-daemon Wallet (Official Mintlayer Core)',
        keys: [],
      },
      poolWalletRegistry: {
        executionMode: 'live_wallet_rpc',
        executionBadgeLabel: 'LIVE wallet-rpc-daemon (127.0.0.1:3034)',
        executionExplanation:
          'Live Mainnet mode routes staking, funding, and reward harvesting strictly through your local 127.0.0.1 wallet-rpc-daemon.',
        storageDisplayPath: `${this.userDataStore.getStorageIsolationInfo().windowsDisplayPath}pool-wallet-registry.json`,
        vaultFileDisplayPath: path.join(this.userDataStore.userDataDir, 'mainnet-hot-wallet.sqlite'),
        vaultProtectionLabel: 'Official Mintlayer wallet-rpc-daemon SQLite',
        dpapiActive: false,
        rawPrivateKeysMasked: true,
        lastSyncedAt: new Date().toISOString(),
        wallets: [],
        pools: [],
      },
      storageIsolation: this.userDataStore.getStorageIsolationInfo(),
      watchdogConfig: {
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        minimizeToTrayOnClose: true,
      },
      watchdogStatus: {
        pcWatchdogState: 'unverified',
        pcWatchdogTip:
          'Preferences enabled — awaiting live Windows Desktop runtime confirmation for powerSaveBlocker & login auto-start.',
        loopbackBound: '127.0.0.1',
        peerCount: 0,
        indexerBackoffSeconds: 0,
        lastRebootRecoveryAt: null,
        desktopPowerBlockerActive: null,
        desktopOpenAtLogin: null,
        desktopTrayActive: null,
      },
      hostExposureAudit: this.safeguards.getState().hostExposure,
      upsPower: this.pcResourceGuard.getUpsPowerStatus(),
      preFlightChecks: [],
      preFlightPassed: false,
      benchmark: initialBenchmark,
      onboardingChecklist: {
        daemonConnectedDone: false,
        walletsConfiguredDone: false,
        pcWatchdogDone: false,
        companionPairedDone: false,
      },
      dashboardTelemetry: {
        nodeHealth: {
          nodeDaemonReachable: false,
          walletDaemonReachable: false,
          isInitialBlockDownload: null,
          uptimeSeconds: 0,
          engineStartedAt: this.engineStartedAtIso,
        },
        networkPulse: {
          currentHeight: knownMainnetHeight,
          targetBlockTimeSeconds: BLOCK_TIME_SECONDS,
          observedAvgBlockTimeSeconds: null,
          lastBlockTimestamp: null,
          sampleCount: 0,
        },
        fleetYield: {
          activePoolCount: 0,
          totalPledgeMl: 0,
          totalCompoundedMl: 0,
          totalSelfDelegatedMl: 0,
          totalExternalDelegatedMl: 0,
          totalFleetStakeMl: 0,
          blocks24h: 0,
          blocks7d: 0,
          blocks30d: 0,
          totalBlocksProduced: 0,
          windowSource: 'observed_session',
          estDailyYieldMl: 0,
          estMonthlyYieldMl: 0,
        },
        harvestQueue: {
          eligiblePoolCount: 0,
          nextBatchCount: 0,
          remainingAfterNextBatch: 0,
          inMempoolCooldownCount: 0,
          maxPerTick: AUTOPILOT_MAX_HARVESTS_PER_TICK,
          pacingMs: AUTOPILOT_HARVEST_PACING_MS,
          lastHarvestAt: null,
          lastBatchDispatchedCount: 0,
          lastBatchRunAt: null,
          totalAutoHarvestedMl: 0,
          nextAutopilotSyncInSeconds: null,
        },
        rpcIndexer: {
          walletRpcLastLatencyMs: null,
          walletRpcAvgLatencyMs: null,
          walletRpcTotalCalls: 0,
          walletRpcErrorCount: 0,
          walletRpcLastError: null,
          walletRpcLastSuccessAt: null,
          nodeRpcLastLatencyMs: null,
          indexerFreshPoolCount: 0,
          indexerStalePoolCount: 0,
          indexerTotalTrackedPools: 0,
          indexerBatchSizePerTick: INDEXER_MAX_POOLS_PER_TICK,
          indexerCacheTtlSeconds: Math.round(INDEXER_CACHE_TTL_MS / 1000),
          indexerCursorIndex: 0,
          indexer429Count: 0,
          indexerErrorCount: 0,
          indexerLastBatchDurationMs: null,
          indexerLastBatchAt: null,
        },
        anomalies: [],
      },
      taxLedger: initialMainnetLedger,
      auditLogs: [],
    };

    // Hydrate user's persisted strategy thresholds & optimizer defaults from isolated local profile if present
    if (savedProfile) {
      if (savedProfile.rewardStrategyMode) {
        this.state.rewardStrategy.mode = savedProfile.rewardStrategyMode;
      }
      if (typeof savedProfile.maxPoolCap === 'number' && Number.isFinite(savedProfile.maxPoolCap)) {
        this.state.rewardStrategy.maxPoolCap = Math.min(
          MAX_GLOBAL_FLEET_POOLS,
          Math.max(1, Math.round(savedProfile.maxPoolCap))
        );
      }
      if (
        typeof savedProfile.sweepThresholdMl === 'number' &&
        Number.isFinite(savedProfile.sweepThresholdMl) &&
        savedProfile.sweepThresholdMl >= 0.5
      ) {
        this.state.rewardStrategy.sweepThresholdMl = savedProfile.sweepThresholdMl;
      }
      if (savedProfile.harvestPreset) {
        this.state.rewardStrategy.harvestPreset = savedProfile.harvestPreset;
      }
      if (
        savedProfile.harvestCustomUsdAnchor === null ||
        (typeof savedProfile.harvestCustomUsdAnchor === 'number' &&
          Number.isFinite(savedProfile.harvestCustomUsdAnchor))
      ) {
        this.state.rewardStrategy.harvestCustomUsdAnchor = savedProfile.harvestCustomUsdAnchor;
      }
      if (
        typeof savedProfile.harvestThresholdMl === 'number' &&
        Number.isFinite(savedProfile.harvestThresholdMl) &&
        savedProfile.harvestThresholdMl >= 1
      ) {
        this.state.rewardStrategy.harvestThresholdMl = savedProfile.harvestThresholdMl;
      }
      if (savedProfile.launchPreset) {
        this.state.rewardStrategy.launchPreset = savedProfile.launchPreset;
      }
      if (
        savedProfile.launchSelfCustomUsdAnchor === null ||
        (typeof savedProfile.launchSelfCustomUsdAnchor === 'number' &&
          Number.isFinite(savedProfile.launchSelfCustomUsdAnchor))
      ) {
        this.state.rewardStrategy.launchSelfCustomUsdAnchor = savedProfile.launchSelfCustomUsdAnchor;
      }
      if (
        typeof savedProfile.launchSelfDelegationMl === 'number' &&
        Number.isFinite(savedProfile.launchSelfDelegationMl) &&
        savedProfile.launchSelfDelegationMl >= 0
      ) {
        this.state.rewardStrategy.launchSelfDelegationMl = savedProfile.launchSelfDelegationMl;
      }
      if (
        typeof savedProfile.customLaunchThresholdMl === 'number' &&
        Number.isFinite(savedProfile.customLaunchThresholdMl)
      ) {
        this.state.rewardStrategy.customLaunchThresholdMl = Math.max(
          MIN_PLEDGE_ML + FEE_BUFFER_PER_POOL_ML,
          savedProfile.customLaunchThresholdMl
        );
      }
      if (
        typeof savedProfile.autoLaunchPausedReason === 'string' &&
        savedProfile.autoLaunchPausedReason.trim().length > 0 &&
        savedProfile.autoLaunchPausedReason.trim().length <= 400 &&
        !/[\x00-\x1f\x7f]/.test(savedProfile.autoLaunchPausedReason)
      ) {
        this.state.rewardStrategy.autoLaunchPausedReason =
          savedProfile.autoLaunchPausedReason.trim();
      }
      const hydratedConfirmedAt =
        typeof savedProfile.autoLaunchConfirmedAt === 'string' &&
        savedProfile.autoLaunchConfirmedAt.trim().length > 0 &&
        savedProfile.autoLaunchConfirmedAt.trim().length <= 64 &&
        !/[\x00-\x1f\x7f]/.test(savedProfile.autoLaunchConfirmedAt) &&
        Number.isFinite(Date.parse(savedProfile.autoLaunchConfirmedAt.trim()))
          ? savedProfile.autoLaunchConfirmedAt.trim()
          : null;
      const hydratedColdAddr = (this.state.vault.coldDecommissionAddress || '').trim();
      const hydratedMainAddr = (this.state.vault.mainWalletDepositAddress || '').trim();
      const hydratedColdValid =
        validateMintlayerAddress(hydratedColdAddr, ['mtc']).valid &&
        (!hydratedMainAddr ||
          hydratedColdAddr.toLowerCase() !== hydratedMainAddr.toLowerCase());
      if (
        savedProfile.launchBehavior === 'auto_launch' &&
        hydratedConfirmedAt !== null &&
        this.state.rewardStrategy.mode !== 'sweep_to_wallet' &&
        hydratedColdValid &&
        !this.mainnetAutopilotService.hasActivePoolCreateTimeout()
      ) {
        this.state.rewardStrategy.launchBehavior = 'auto_launch';
        this.state.rewardStrategy.autoLaunchConfirmedAt = hydratedConfirmedAt;
        this.state.rewardStrategy.autoLaunchPausedReason = null;
      } else {
        this.state.rewardStrategy.launchBehavior = 'manual_hold';
        this.state.rewardStrategy.autoLaunchConfirmedAt = null;
      }
      if (typeof savedProfile.autoAdjustWithPrice === 'boolean') {
        this.state.rewardStrategy.autoAdjustWithPrice = savedProfile.autoAdjustWithPrice;
      }
      if (
        typeof savedProfile.manualBaseMlUsdPrice === 'number' &&
        Number.isFinite(savedProfile.manualBaseMlUsdPrice) &&
        savedProfile.manualBaseMlUsdPrice >= 0.0001
      ) {
        this.state.rewardStrategy.baseMlUsdPrice = savedProfile.manualBaseMlUsdPrice;
        this.state.rewardStrategy.priceFeedStatus = 'manual';
        this.state.rewardStrategy.priceFeedSourceLabel = 'Manual ML/USD reference price';
      }
      if (
        typeof savedProfile.autoFillTargetSaturationPct === 'number' &&
        Number.isFinite(savedProfile.autoFillTargetSaturationPct)
      ) {
        this.state.rewardStrategy.autoFillTargetSaturationPct =
          Math.round(
            Math.max(
              AUTO_FILL_MIN_TARGET_SATURATION_PCT,
              Math.min(AUTO_FILL_MAX_TARGET_SATURATION_PCT, savedProfile.autoFillTargetSaturationPct)
            ) * 10
          ) / 10;
      }
      if (
        savedProfile.autoFillPoolSelection === 'lowest_saturation' ||
        savedProfile.autoFillPoolSelection === 'selected_pool'
      ) {
        this.state.rewardStrategy.autoFillPoolSelection = savedProfile.autoFillPoolSelection;
      }
      if (
        savedProfile.autoFillTargetPoolId === null ||
        (typeof savedProfile.autoFillTargetPoolId === 'string' &&
          savedProfile.autoFillTargetPoolId.trim().length > 0)
      ) {
        this.state.rewardStrategy.autoFillTargetPoolId = savedProfile.autoFillTargetPoolId
          ? savedProfile.autoFillTargetPoolId.trim()
          : null;
      }
      if (
        typeof savedProfile.autoFillMinBatchMl === 'number' &&
        Number.isFinite(savedProfile.autoFillMinBatchMl)
      ) {
        this.state.rewardStrategy.autoFillMinBatchMl = Math.max(
          1,
          Math.min(AUTO_FILL_MAX_MIN_BATCH_ML, this.roundCleanMl(savedProfile.autoFillMinBatchMl, 1))
        );
      }
      if (
        typeof savedProfile.autoFillTotalStakedMl === 'number' &&
        Number.isFinite(savedProfile.autoFillTotalStakedMl) &&
        savedProfile.autoFillTotalStakedMl >= 0
      ) {
        this.state.rewardStrategy.autoFillTotalStakedMl = Number(
          savedProfile.autoFillTotalStakedMl.toFixed(6)
        );
      }
      if (
        typeof savedProfile.autoTrimThresholdMl === 'number' &&
        Number.isFinite(savedProfile.autoTrimThresholdMl)
      ) {
        this.state.rewardStrategy.autoTrimThresholdMl = Math.max(
          AUTO_TRIM_MIN_THRESHOLD_ML,
          Math.min(
            AUTO_TRIM_MAX_THRESHOLD_ML,
            this.roundCleanMl(savedProfile.autoTrimThresholdMl, AUTO_TRIM_MIN_THRESHOLD_ML)
          )
        );
      }
      if (
        typeof savedProfile.autoTrimTotalTrimmedMl === 'number' &&
        Number.isFinite(savedProfile.autoTrimTotalTrimmedMl) &&
        savedProfile.autoTrimTotalTrimmedMl >= 0
      ) {
        this.state.rewardStrategy.autoTrimTotalTrimmedMl = Number(
          savedProfile.autoTrimTotalTrimmedMl.toFixed(6)
        );
      }
      if (
        typeof savedProfile.autoTrimLastTrimmedAt === 'string' &&
        savedProfile.autoTrimLastTrimmedAt.trim().length > 0 &&
        savedProfile.autoTrimLastTrimmedAt.trim().length <= 64 &&
        !/[\x00-\x1f\x7f]/.test(savedProfile.autoTrimLastTrimmedAt) &&
        Number.isFinite(Date.parse(savedProfile.autoTrimLastTrimmedAt.trim()))
      ) {
        this.state.rewardStrategy.autoTrimLastTrimmedAt = savedProfile.autoTrimLastTrimmedAt.trim();
      }
      this.state.rewardStrategy.autoTrimExcessSelfDelegationEnabled =
        savedProfile.autoTrimExcessSelfDelegationEnabled === true &&
        this.state.rewardStrategy.mode !== 'sweep_to_wallet';
      if (savedProfile.globalConfigDefaults) {
        const g = savedProfile.globalConfigDefaults;
        if (
          typeof g.defaultPledgeMl === 'number' &&
          Number.isFinite(g.defaultPledgeMl) &&
          g.defaultPledgeMl >= MIN_PLEDGE_ML
        ) {
          this.state.globalConfig.defaultPledgeMl = Math.round(g.defaultPledgeMl);
        }
        if (
          typeof g.defaultSelfDelegationMl === 'number' &&
          Number.isFinite(g.defaultSelfDelegationMl) &&
          g.defaultSelfDelegationMl >= 0
        ) {
          this.state.globalConfig.defaultSelfDelegationMl =
            g.defaultSelfDelegationMl > 0 ? Math.max(1, Math.round(g.defaultSelfDelegationMl)) : 0;
        }
        if (
          typeof g.defaultCostPerBlockMl === 'number' &&
          Number.isFinite(g.defaultCostPerBlockMl) &&
          g.defaultCostPerBlockMl >= 0 &&
          g.defaultCostPerBlockMl <= 100
        ) {
          this.state.globalConfig.defaultCostPerBlockMl = g.defaultCostPerBlockMl;
        }
        if (
          typeof g.defaultMarginRatioPct === 'number' &&
          Number.isFinite(g.defaultMarginRatioPct) &&
          g.defaultMarginRatioPct >= 0 &&
          g.defaultMarginRatioPct <= 100
        ) {
          this.state.globalConfig.defaultMarginRatioPct = g.defaultMarginRatioPct;
        }
        if (
          typeof g.defaultOversaturationThresholdPct === 'number' &&
          Number.isFinite(g.defaultOversaturationThresholdPct) &&
          g.defaultOversaturationThresholdPct >= 80 &&
          g.defaultOversaturationThresholdPct <= 200
        ) {
          this.state.globalConfig.defaultOversaturationThresholdPct = g.defaultOversaturationThresholdPct;
        }
        if (g.defaultHoldPolicy && g.defaultHoldPolicy.type === 'indefinite') {
          this.state.globalConfig.defaultHoldPolicy = { type: 'indefinite' };
        } else if (
          g.defaultHoldPolicy &&
          g.defaultHoldPolicy.type === 'days' &&
          typeof g.defaultHoldPolicy.days === 'number' &&
          Number.isFinite(g.defaultHoldPolicy.days) &&
          g.defaultHoldPolicy.days >= 1
        ) {
          this.state.globalConfig.defaultHoldPolicy = {
            type: 'days',
            days: Math.min(365, Math.max(1, Math.round(g.defaultHoldPolicy.days))),
          };
        }
        if (
          typeof g.targetMonthlyProfitMl === 'number' &&
          Number.isFinite(g.targetMonthlyProfitMl) &&
          g.targetMonthlyProfitMl >= 0
        ) {
          this.state.globalConfig.targetMonthlyProfitMl = g.targetMonthlyProfitMl;
        }
      }
      if (savedProfile.watchdogConfig) {
        this.state.watchdogConfig = {
          ...this.state.watchdogConfig,
          autoResumeAfterReboot:
            typeof savedProfile.watchdogConfig.autoResumeAfterReboot === 'boolean'
              ? savedProfile.watchdogConfig.autoResumeAfterReboot
              : true,
          keepPcAwakeWhileStaking:
            typeof savedProfile.watchdogConfig.keepPcAwakeWhileStaking === 'boolean'
              ? savedProfile.watchdogConfig.keepPcAwakeWhileStaking
              : true,
          minimizeToTrayOnClose:
            typeof savedProfile.watchdogConfig.minimizeToTrayOnClose === 'boolean'
              ? savedProfile.watchdogConfig.minimizeToTrayOnClose
              : true,
        };
      }
      if (savedProfile.resourceGuardConfig) {
        this.pcResourceGuard.hydrateConfig(savedProfile.resourceGuardConfig);
        this.state.resourceGuard = this.pcResourceGuard.getState();
      }
      if (savedProfile.safeguards) {
        this.safeguards.hydratePersistedConfig(savedProfile.safeguards);
        this.state.safeguards = this.safeguards.getState();
      }
      if (savedProfile.authMode) {
        this.startupController.hydrateAuthMode(savedProfile.authMode);
        this.state.startupController = this.startupController.getState();
      }
      if (savedProfile.upsPower) {
        this.pcResourceGuard.hydrateUpsPowerConfig(savedProfile.upsPower);
        this.state.upsPower = this.pcResourceGuard.getUpsPowerStatus();
      }
    }

    this.hydratePendingColdDecommStore();
    this.isHydratingBootState = false;
    this.recomputeDerivedState();
    this.appendLog(
      'lifecycle',
      'Orchestrator booted in Live Mainnet Mode (Autopilot paused)',
      'Bound to local 127.0.0.1 RPC endpoints. Manage Mintlayer Core daemons directly from Overview or System.',
      'info'
    );

    // Persist profile & pool/wallet registry strictly inside isolated user-data dir
    this.persistLocalUserProfile();

    // Probe real Mintlayer Mainnet indexer, live ML/USD price, DaemonManager discovery/auto-resume, and local wallet-rpc-daemon asynchronously
    void this.refreshMainnetIndexer();
    void this.refreshLiveMlPrice(false);
    void this.daemonManager.initialize().catch(() => undefined);
    void this.syncLiveMainnetFromWalletRpc(true).catch(() => undefined);
    this.startTicker();

    // Schedule silent essential PoS health probe & periodic unref'd polling shortly after boot
    this.startupProbesTimer = setTimeout(() => {
      this.startupProbesTimer = null;
      if (this.disposed) return;
      void this.runHostExposureAudit().catch(() => undefined);

      this.hostExposurePollTimer = setInterval(() => {
        if (!this.disposed) {
          void this.runHostExposureAudit().catch(() => undefined);
        }
      }, 10 * 60_000);
      this.hostExposurePollTimer.unref?.();
    }, 1500);
    this.startupProbesTimer.unref?.();
  }

  private async withMainnetTxLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.mainnetTxChain;
    this.mainnetTxChain = prev.then(
      () => next,
      () => next
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public getWalletLockState(): 'unlocked' | 'locked' | 'unknown' {
    return this.walletLockState;
  }

  private setWalletLockState(next: 'unlocked' | 'locked' | 'unknown'): void {
    this.walletLockState = next;
    if (next === 'locked') {
      this.state.liveDaemonWallet.walletLocked = true;
    } else if (next === 'unlocked') {
      this.state.liveDaemonWallet.walletLocked = false;
    } else {
      // Unknown lock state is tracked separately via walletLockState and treated conservatively
      // in pre-flight checks & write gates (never falsely reported as unlocked).
      this.state.liveDaemonWallet.walletLocked = false;
    }
  }

  private getKnownDaemonHotAddresses(): Set<string> {
    return this.hotWalletRpcService.getKnownDaemonHotAddresses();
  }

  private async fetchLiveDaemonHotAddresses(): Promise<Set<string>> {
    return this.hotWalletRpcService.fetchLiveDaemonHotAddresses();
  }

  private persistMainnetPoolsSafe(expectedEpoch?: number): void {
    if (this.state.mode !== 'mainnet') return;
    if (expectedEpoch !== undefined && this.modeEpoch !== expectedEpoch) return;
    this.userDataStore.saveMainnetPools(this.state.pools);
  }

  private hydratePendingColdDecommStore(): void {
    this.coldDecommissionService.hydratePendingColdDecommStore();
  }

  private resolveCompanionBroadcastCallbackUrl(explicitCallbackUrl?: string): string | undefined {
    const raw =
      (explicitCallbackUrl && explicitCallbackUrl.trim()) ||
      (this.companionCallbackBaseUrlResolver?.() || '').trim();
    if (!raw) return undefined;
    const normalized = raw.replace(/\/+$/, '');
    if (normalized.endsWith('/api/poolops/v1/cold-decommission/broadcast')) {
      return normalized;
    }
    return `${normalized}/api/poolops/v1/cold-decommission/broadcast`;
  }

  public setCompanionCallbackBaseUrlResolver(
    resolver: (() => string | null | undefined) | null
  ): void {
    this.companionCallbackBaseUrlResolver = resolver;
  }

  public setOperationalEventPublisher(
    publisher:
      | ((ev: Omit<PoolOpsSseEventV1, 'schema_version' | 'event_id' | 'timestamp_ms'>) => void)
      | null
  ): void {
    this.operationalEventPublisher = publisher;
  }

  public setCompanionPairedChecker(checker: (() => boolean) | null): void {
    this.companionPairedChecker = checker;
  }

  private getActiveChainDataDir(): string {
    const raw = (this.configUpdateEngine?.getState()?.dataDirPath || '').trim();
    if (raw) {
      if (process.platform === 'win32' && /%LOCALAPPDATA%/i.test(raw)) {
        const localAppData =
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        return path.resolve(raw.replace(/%LOCALAPPDATA%/gi, localAppData));
      }
      if (!raw.includes('%')) {
        return path.resolve(raw);
      }
    }
    return path.resolve(path.dirname(this.userDataStore.userDataDir), 'mainnet-ssd');
  }

  private emitOperationalAlertAndSse(opts: {
    eventType: PoolOpsSseEventType;
    severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';
    title: string;
    message: string;
    urgent?: boolean;
    previousValue?: number | null;
    newValue?: number | null;
  }): void {
    try {
      this.operationalEventPublisher?.({
        event_type: opts.eventType,
        severity: opts.severity,
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: opts.previousValue ?? null,
        new_value: opts.newValue ?? null,
        title: opts.title,
        message: opts.message,
      });
    } catch {
      // Non-fatal SSE broadcast failure
    }
  }

  private async awaitMainnetTxMutexWithTimeout(timeoutMs = 5_000): Promise<{ drained: boolean }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const drained = await Promise.race<boolean>([
        this.mainnetTxChain.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(100, timeoutMs));
          timer.unref?.();
        }),
      ]);
      return { drained };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private async probeLiveNodePeerCount(): Promise<{
    ok: boolean;
    peerCount?: number | null;
    error?: string | null;
  }> {
    if (!this.state) {
      return { ok: false, peerCount: null, error: 'Orchestrator state not initialized.' };
    }
    const rpc = await this.callLocalMintlayerRpc('node', 'p2p_get_peer_count', [], 4_000);
    if (rpc.ok && typeof rpc.result === 'number' && Number.isFinite(rpc.result)) {
      const count = Math.max(0, Math.round(rpc.result));
      this.state.watchdogStatus.peerCount = count;
      this.peerCountStaleFromRpc = false;
      this.peerCountRpcError = null;
      return { ok: true, peerCount: count };
    }
    this.peerCountStaleFromRpc = true;
    this.peerCountRpcError =
      rpc.error || 'p2p_get_peer_count RPC failed on 127.0.0.1 — peer count may be stale.';
    if (!this.nodeDaemonReachable) {
      this.state.watchdogStatus.peerCount = 0;
    }
    return {
      ok: false,
      peerCount: null,
      error: this.peerCountRpcError,
    };
  }

  private syncWatchdogDerivedStatus(): void {
    if (!this.state) return;
    const wcfg = this.state.watchdogConfig;
    const ws = this.state.watchdogStatus;

    ws.desktopPowerBlockerActive = this.desktopRuntimeTelemetry.powerBlockerActive;
    ws.desktopOpenAtLogin = this.desktopRuntimeTelemetry.openAtLogin;
    ws.desktopTrayActive = this.desktopRuntimeTelemetry.trayActive;
    ws.desktopWebRtcHardened = this.desktopRuntimeTelemetry.webRtcHardened;

    const wantsAutoResume = wcfg.autoResumeAfterReboot;
    const wantsKeepAwake = wcfg.keepPcAwakeWhileStaking;
    if (!wantsAutoResume && !wantsKeepAwake) {
      ws.pcWatchdogState = 'disabled';
      ws.pcWatchdogTip =
        'Auto-Resume on login and Keep PC Awake sleep guard are both turned off.';
    } else if (this.desktopRuntimeTelemetry.updatedAt !== null) {
      const autoResumeOk = !wantsAutoResume || this.desktopRuntimeTelemetry.openAtLogin === true;
      const sleepGuardOk =
        !wantsKeepAwake || this.desktopRuntimeTelemetry.powerBlockerActive === true;
      if (wantsAutoResume && wantsKeepAwake && autoResumeOk && sleepGuardOk) {
        ws.pcWatchdogState = 'protected';
        ws.pcWatchdogTip =
          'Desktop runtime confirmed: Keep-Awake powerSaveBlocker is active and Windows login auto-start is registered.';
      } else if (
        (wantsAutoResume && this.desktopRuntimeTelemetry.openAtLogin === true) ||
        (wantsKeepAwake && this.desktopRuntimeTelemetry.powerBlockerActive === true)
      ) {
        ws.pcWatchdogState = 'partial';
        const parts: string[] = [];
        parts.push(
          this.desktopRuntimeTelemetry.powerBlockerActive === true
            ? 'Keep-Awake powerSaveBlocker active'
            : wantsKeepAwake
              ? 'Keep-Awake idle (paused or awaiting active staking)'
              : 'Keep-Awake OFF'
        );
        parts.push(
          this.desktopRuntimeTelemetry.openAtLogin === true
            ? 'Windows login auto-start active'
            : wantsAutoResume
              ? 'Windows login auto-start not registered (requires packaged desktop app)'
              : 'Login auto-start OFF'
        );
        ws.pcWatchdogTip = parts.join(' · ');
      } else {
        ws.pcWatchdogState = 'unverified';
        ws.pcWatchdogTip =
          'Desktop runtime reported sleep-guard and login auto-start are not currently active (packaged Windows desktop app & active staking required for enforcement).';
      }
    } else if (wantsAutoResume && wantsKeepAwake) {
      ws.pcWatchdogState = 'unverified';
      ws.pcWatchdogTip =
        'Preferences enabled, awaiting live Windows Desktop runtime confirmation (powerSaveBlocker & login auto-start require the packaged Electron desktop app).';
    } else {
      ws.pcWatchdogState = 'partial';
      ws.pcWatchdogTip =
        'Only one of Auto-Resume / Keep PC Awake is enabled, and live desktop OS enforcement has not yet been confirmed.';
    }
  }

  public async setPendingColdDecommissionCallback(
    poolId: string,
    callbackUrl: string
  ): Promise<{
    ok: boolean;
    deepLinkUri?: string;
    deepLinkQrDataUrl?: string | null;
    error?: string;
  }> {
    return this.coldDecommissionService.setPendingColdDecommissionCallback(poolId, callbackUrl);
  }

  private async checkPendingTxStatus(
    txId: string
  ): Promise<'confirmed' | 'mempool' | 'not_found' | 'unknown'> {
    return this.hotWalletRpcService.checkPendingTxStatus(txId);
  }

  private async checkPendingTxDetails(txId: string): Promise<{
    status: 'confirmed' | 'mempool' | 'not_found' | 'unknown';
    blockHeight: number | null;
  }> {
    return this.hotWalletRpcService.checkPendingTxDetails(txId);
  }

  private async executeDeferredSelfDelegationSweepForPool(
    pool: StakingPool,
    reasonPrefix = 'Post-decommission',
    opts?: {
      respectBackoff?: boolean;
      liveDelegationBalanceAtoms?: bigint | null;
    }
  ): Promise<boolean> {
    return this.coldDecommissionService.executeDeferredSelfDelegationSweepForPool(
      pool,
      reasonPrefix,
      opts
    );
  }

  private getEffectiveMainWalletForDisplay(): string {
    if (this.state.vault.mainWalletDepositAddress.trim()) {
      return this.state.vault.mainWalletDepositAddress.trim();
    }
    return '(Not configured yet)';
  }

  private getEffectiveColdAddressForPool(): string {
    if (this.state.vault.coldDecommissionAddress.trim()) {
      return this.state.vault.coldDecommissionAddress.trim();
    }
    return '(Not configured yet)';
  }

  private getActiveBlockHeight(): number {
    const liveHeight =
      this.state.benchmark.liveChainHeight ??
      this.state.configSync.indexer.liveChainHeight ??
      this.state.sharedNodeDaemon.chainHeight;
    if (typeof liveHeight === 'number' && Number.isFinite(liveHeight) && liveHeight > 0) {
      return Math.round(liveHeight);
    }
    return 0;
  }

  /** Pure, side-effect-free block height snapshot safe to call from SSE/event publishers without re-entering recomputeDerivedState(). */
  public getActiveBlockHeightSnapshot(): number {
    return this.getActiveBlockHeight();
  }

  private async resolveActualMainnetTxFeeMl(
    rpcResult: unknown,
    txId?: string | null
  ): Promise<number> {
    return this.hotWalletRpcService.resolveActualMainnetTxFeeMl(rpcResult, txId);
  }

  private recordTaxEvent(
    eventType: import('../shared/types.ts').TaxEventType | 'delegation_stake',
    poolLabel: string,
    mlAmount: number,
    feeMl: number,
    destinationAddress: string,
    notes: string,
    txHash?: string
  ): void {
    const price = this.state.rewardStrategy.effectiveMlUsdPrice;
    const cleanMl = atomsToMlNumberFloor(mlToAtomsFloor(mlAmount), 6);
    const cleanFeeMl = atomsToMlNumberFloor(mlToAtomsFloor(feeMl), 6);
    const rawTx = typeof txHash === 'string' ? txHash.trim() : '';
    const finalTxHash =
      rawTx &&
      !rawTx.startsWith('pending-harvest-') &&
      !rawTx.startsWith('pending-unstake-') &&
      !rawTx.startsWith('ambiguous-unstake-')
        ? rawTx
        : '';
    const entry: import('../shared/types.ts').TaxLedgerEvent = {
      id: `tax-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      eventType: eventType as unknown as import('../shared/types.ts').TaxEventType,
      poolLabel,
      mlAmount: cleanMl,
      unit: 'ML',
      usdPriceAtEvent: Number(price.toFixed(4)),
      usdValueAtEvent: Number((cleanMl * price).toFixed(2)),
      feeMl: cleanFeeMl,
      destinationAddress,
      txHash: finalTxHash,
      blockHeight: this.getActiveBlockHeight(),
      notes,
    };
    this.userDataStore.appendTaxLedgerEvents([entry as unknown as Record<string, unknown>]);
    this.allMainnetTaxLedger.unshift(entry);
    this.state.taxLedger.unshift(entry);
    if (this.state.taxLedger.length > 500) {
      this.state.taxLedger.length = 500;
    }
  }

  private rollbackEvictedHarvestTaxEvent(opts: {
    txHash?: string | null;
    poolLabel: string;
    amountMl: number;
    lastHarvestAt?: string | null;
  }): void {
    const cleanHash = (opts.txHash || '').trim().toLowerCase();
    const hasValidHash = /^[0-9a-f]{64}$/.test(cleanHash);
    this.userDataStore.removeEvictedHarvestTaxEvent(opts);
    if (hasValidHash) {
      const keepRow = (ev: TaxLedgerEvent) =>
        !(
          ev.eventType === 'reward_harvest' &&
          (ev.txHash || '').trim().toLowerCase() === cleanHash
        );
      this.allMainnetTaxLedger = this.allMainnetTaxLedger.filter(keepRow);
    } else if (
      opts.poolLabel &&
      typeof opts.amountMl === 'number' &&
      Number.isFinite(opts.amountMl) &&
      opts.amountMl > 0
    ) {
      const targetHarvestMs = opts.lastHarvestAt ? Date.parse(opts.lastHarvestAt) : NaN;
      let removedOne = false;
      this.allMainnetTaxLedger = this.allMainnetTaxLedger.filter((ev) => {
        if (removedOne) return true;
        if (
          ev.eventType === 'reward_harvest' &&
          (ev.txHash || '').trim() === '' &&
          (ev.poolLabel || '').trim() === opts.poolLabel.trim() &&
          Math.abs(ev.mlAmount - opts.amountMl) < 1e-5
        ) {
          const rowTsMs = Date.parse(ev.timestamp || '');
          if (
            !Number.isFinite(targetHarvestMs) ||
            (Number.isFinite(rowTsMs) && Math.abs(rowTsMs - targetHarvestMs) <= 120_000)
          ) {
            removedOne = true;
            return false;
          }
        }
        return true;
      });
    }
    this.state.taxLedger = this.allMainnetTaxLedger.slice(0, 500);
    // Also roll back any matching unconfirmed/evicted delegation unbonding countdown entry
    const currentLocks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    if (currentLocks.length > 0) {
      let nextLocks = currentLocks;
      if (hasValidHash) {
        nextLocks = currentLocks.filter(
          (lk) =>
            !(
              lk.kind === 'delegation_harvest' &&
              (lk.txHash || '').trim().toLowerCase() === cleanHash
            )
        );
      } else if (
        opts.poolLabel &&
        typeof opts.amountMl === 'number' &&
        Number.isFinite(opts.amountMl) &&
        opts.amountMl > 0
      ) {
        const targetHarvestMs = opts.lastHarvestAt ? Date.parse(opts.lastHarvestAt) : NaN;
        let removedLock = false;
        nextLocks = currentLocks.filter((lk) => {
          if (removedLock) return true;
          const cleanLkTx = (lk.txHash || '').trim();
          const isSyntheticOrBlank = cleanLkTx === '' || cleanLkTx.startsWith('pending-harvest-');
          if (
            lk.kind === 'delegation_harvest' &&
            lk.status === 'UNBONDING_LOCK' &&
            lk.pendingMempool === true &&
            isSyntheticOrBlank &&
            (lk.poolLabel || '').trim() === opts.poolLabel.trim() &&
            Math.abs(lk.amountMl - opts.amountMl) < 1e-5
          ) {
            const startedMs = Date.parse(lk.startedAt || '');
            if (
              !Number.isFinite(targetHarvestMs) ||
              (Number.isFinite(startedMs) && Math.abs(startedMs - targetHarvestMs) <= 120_000)
            ) {
              removedLock = true;
              return false;
            }
          }
          return true;
        });
      }
      if (nextLocks.length !== currentLocks.length) {
        this.state.unbondingLocks = nextLocks;
        this.userDataStore.saveUnbondingLocks(nextLocks);
      }
    }
  }

  private rollbackEvictedSelfDelegationStake(opts: {
    txHash?: string | null;
    targetAtoms: bigint;
    source?: 'auto_fill' | 'manual_topup' | 'policy_update' | 'pool_creation';
  }): void {
    if (opts.source === 'auto_fill' && opts.targetAtoms > 0n) {
      const rs = this.state.rewardStrategy;
      const prevAutoAtoms = mlToAtomsFloor(rs.autoFillTotalStakedMl);
      rs.autoFillTotalStakedMl = atomsToMlNumberFloor(
        prevAutoAtoms > opts.targetAtoms ? prevAutoAtoms - opts.targetAtoms : 0n,
        6
      );
      if (rs.autoFillTotalStakedMl <= 0) {
        rs.autoFillLastStakedAt = null;
      }
      if (!this.isHydratingBootState) {
        this.persistLocalUserProfile();
      }
    }
    const cleanHash = (opts.txHash || '').trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(cleanHash)) {
      this.userDataStore.removeEvictedStakeTaxEvent(cleanHash);
      const keepRow = (ev: TaxLedgerEvent) =>
        !(
          ev.eventType === 'delegation_stake' &&
          (ev.txHash || '').trim().toLowerCase() === cleanHash
        );
      this.allMainnetTaxLedger = this.allMainnetTaxLedger.filter(keepRow);
      this.state.taxLedger = this.allMainnetTaxLedger.slice(0, 500);
      this.safeguards.syncDerived(this.getAllTaxLedgerEvents());
    }
  }

  private rollbackEvictedDelegationUnstakeTaxEvents(opts: {
    txHash?: string | null;
    syntheticLockId?: string | null;
    poolLabel: string;
    totalAmountMl: number;
    principalAmountMl: number;
    rewardsAmountMl: number;
    startedAt?: string | null;
    isAutoTrim?: boolean;
  }): void {
    if (opts.isAutoTrim && opts.totalAmountMl > 0) {
      const rs = this.state.rewardStrategy;
      const rollbackAtoms = mlToAtomsFloor(opts.totalAmountMl);
      const prevTrimAtoms = mlToAtomsFloor(rs.autoTrimTotalTrimmedMl);
      rs.autoTrimTotalTrimmedMl = atomsToMlNumberFloor(
        prevTrimAtoms > rollbackAtoms ? prevTrimAtoms - rollbackAtoms : 0n,
        6
      );
      if (rs.autoTrimTotalTrimmedMl <= 0) {
        rs.autoTrimLastTrimmedAt = null;
      }
      if (!this.isHydratingBootState) {
        this.persistLocalUserProfile();
      }
    }
    const cleanHash = (opts.txHash || '').trim().toLowerCase();
    const hasValidHash = /^[0-9a-f]{64}$/.test(cleanHash);
    const cleanSynthId = (opts.syntheticLockId || '').trim();
    const hasSynthId =
      cleanSynthId.startsWith('pending-unstake-') || cleanSynthId.startsWith('ambiguous-unstake-');
    if (opts.rewardsAmountMl > 0) {
      this.rollbackEvictedHarvestTaxEvent({
        txHash: hasValidHash ? cleanHash : null,
        poolLabel: opts.poolLabel,
        amountMl: opts.rewardsAmountMl,
        lastHarvestAt: opts.startedAt,
      });
    }
    if (opts.principalAmountMl > 0) {
      this.userDataStore.removeEvictedUnstakeTaxEvent({
        txHash: hasValidHash ? cleanHash : null,
        poolLabel: opts.poolLabel,
        amountMl: opts.principalAmountMl,
        startedAt: opts.startedAt,
      });
      if (hasValidHash) {
        const keepRow = (ev: TaxLedgerEvent) =>
          !(
            ev.eventType === 'delegation_unstake' &&
            (ev.txHash || '').trim().toLowerCase() === cleanHash
          );
        this.allMainnetTaxLedger = this.allMainnetTaxLedger.filter(keepRow);
      } else if (opts.poolLabel) {
        const targetMs = opts.startedAt ? Date.parse(opts.startedAt) : NaN;
        let removedOne = false;
        this.allMainnetTaxLedger = this.allMainnetTaxLedger.filter((ev) => {
          if (removedOne) return true;
          if (
            ev.eventType === 'delegation_unstake' &&
            (ev.txHash || '').trim() === '' &&
            (ev.poolLabel || '').trim() === opts.poolLabel.trim() &&
            Math.abs(ev.mlAmount - opts.principalAmountMl) < 1e-5
          ) {
            const rowTsMs = Date.parse(ev.timestamp || '');
            if (
              !Number.isFinite(targetMs) ||
              (Number.isFinite(rowTsMs) && Math.abs(rowTsMs - targetMs) <= 120_000)
            ) {
              removedOne = true;
              return false;
            }
          }
          return true;
        });
      }
      this.state.taxLedger = this.allMainnetTaxLedger.slice(0, 500);
    }

    const currentLocks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    if (currentLocks.length > 0) {
      let nextLocks = currentLocks;
      if (hasValidHash) {
        nextLocks = currentLocks.filter(
          (lk) =>
            !(
              lk.kind === 'delegation_unstake' &&
              lk.status === 'UNBONDING_LOCK' &&
              lk.pendingMempool === true &&
              (lk.txHash || '').trim().toLowerCase() === cleanHash
            )
        );
      } else if (hasSynthId) {
        nextLocks = currentLocks.filter(
          (lk) =>
            !(
              lk.kind === 'delegation_unstake' &&
              lk.status === 'UNBONDING_LOCK' &&
              lk.pendingMempool === true &&
              (lk.txHash || '').trim() === cleanSynthId
            )
        );
      } else if (opts.poolLabel && opts.totalAmountMl > 0) {
        const targetMs = opts.startedAt ? Date.parse(opts.startedAt) : NaN;
        let removedLock = false;
        nextLocks = currentLocks.filter((lk) => {
          if (removedLock) return true;
          const lkTx = (lk.txHash || '').trim();
          const isSynth =
            lkTx === '' ||
            lkTx.startsWith('pending-unstake-') ||
            lkTx.startsWith('ambiguous-unstake-');
          if (
            lk.kind === 'delegation_unstake' &&
            lk.status === 'UNBONDING_LOCK' &&
            lk.pendingMempool === true &&
            isSynth &&
            (lk.poolLabel || '').trim() === opts.poolLabel.trim() &&
            Math.abs(lk.amountMl - opts.totalAmountMl) < 1e-5
          ) {
            const startedMs = Date.parse(lk.startedAt || '');
            if (
              !Number.isFinite(targetMs) ||
              (Number.isFinite(startedMs) && Math.abs(startedMs - targetMs) <= 120_000)
            ) {
              removedLock = true;
              return false;
            }
          }
          return true;
        });
      }
      if (nextLocks.length !== currentLocks.length) {
        this.state.unbondingLocks = nextLocks;
        this.userDataStore.saveUnbondingLocks(nextLocks);
      }
    }
    this.safeguards.syncDerived(this.getAllTaxLedgerEvents());
  }

  public removeEvictedUnbondingLock(txHash: string): boolean {
    const cleanHash = String(txHash || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanHash)) return false;
    const currentLocks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    const nextLocks = currentLocks.filter(
      (lk) =>
        !(
          lk.status === 'UNBONDING_LOCK' &&
          lk.pendingMempool === true &&
          (lk.txHash || '').trim().toLowerCase() === cleanHash
        )
    );
    if (nextLocks.length !== currentLocks.length) {
      this.state.unbondingLocks = nextLocks;
      this.userDataStore.saveUnbondingLocks(nextLocks);
      return true;
    }
    return false;
  }

  public recordDelegationUnbondingLock(opts: {
    kind: 'delegation_unstake' | 'delegation_harvest';
    poolId: string;
    poolLabel: string;
    delegationId: string | null;
    amountMl: number;
    destinationAddress: string;
    txHash?: string | null;
    outputIndex?: number;
    source?: UnbondingMaturityLock['source'];
    pendingMempool?: boolean;
  }): UnbondingMaturityLock | null {
    if (!Number.isFinite(opts.amountMl) || opts.amountMl <= 0) return null;
    const cleanTx = String(opts.txHash || '').trim();
    const cleanTxLower = cleanTx.toLowerCase();
    const cleanPoolId = String(opts.poolId || '').trim();
    const cleanDelegId = opts.delegationId ? String(opts.delegationId).trim() : null;
    const cleanAmountMl = Number(opts.amountMl.toFixed(6));
    const hasExplicitOutIdx =
      typeof opts.outputIndex === 'number' &&
      Number.isInteger(opts.outputIndex) &&
      opts.outputIndex >= 0;
    const outputIndex = hasExplicitOutIdx ? opts.outputIndex : undefined;
    const locks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];

    // BUG 13: Deduplicate by (txHash, outputIndex) when txHash is non-empty so multi-output
    // unstake transactions never collide, and by (kind, poolId, delegationId, amountMl, <=60s)
    // when txHash is empty.
    if (cleanTx) {
      const existing = locks.find((lk) => {
        if ((lk.txHash || '').trim().toLowerCase() !== cleanTxLower) return false;
        if (outputIndex !== undefined) {
          if (lk.outputIndex !== undefined) {
            return lk.outputIndex === outputIndex;
          }
          return outputIndex === 0 && lk.kind === opts.kind;
        }
        return (
          lk.kind === opts.kind &&
          (cleanDelegId ? (lk.delegationId || '').toLowerCase() === cleanDelegId.toLowerCase() : true)
        );
      });
      if (existing) {
        if (outputIndex !== undefined && existing.outputIndex === undefined) {
          existing.outputIndex = outputIndex;
          this.userDataStore.saveUnbondingLocks(locks);
        }
        return existing;
      }
    } else {
      const nowMs = Date.now();
      const existingBlank = locks.find((lk) => {
        if ((lk.txHash || '').trim() !== '') return false;
        if (lk.kind !== opts.kind) return false;
        if ((lk.poolId || '').trim().toLowerCase() !== cleanPoolId.toLowerCase()) return false;
        if ((lk.delegationId || '').trim().toLowerCase() !== (cleanDelegId || '').toLowerCase()) {
          return false;
        }
        if (Math.abs(lk.amountMl - cleanAmountMl) > 1e-5) return false;
        const startedMs = Date.parse(lk.startedAt || '');
        return Number.isFinite(startedMs) && Math.abs(nowMs - startedMs) <= 60_000;
      });
      if (existingBlank) return existingBlank;
    }

    const isPending = opts.pendingMempool === true;
    const confirmedTip =
      !isPending && this.hasConfirmedMainnetTipHeight && this.getActiveBlockHeight() > 0
        ? this.getActiveBlockHeight()
        : null;
    const totalBlocks = UNBONDING_BLOCKS;
    const unlockHeight = confirmedTip !== null ? confirmedTip + totalBlocks : null;
    const nowIso = new Date().toISOString();

    const entry: UnbondingMaturityLock = {
      id: `unbond-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      kind: opts.kind,
      status: 'UNBONDING_LOCK',
      poolId: cleanPoolId,
      poolLabel: String(opts.poolLabel || 'Staking Pool').trim(),
      delegationId: cleanDelegId,
      amountMl: cleanAmountMl,
      destinationAddress: String(opts.destinationAddress || '').trim(),
      txHash: cleanTx,
      ...(outputIndex !== undefined ? { outputIndex } : {}),
      source: opts.source ?? 'local_action',
      startHeight: confirmedTip,
      totalBlocks,
      blocksRemaining: totalBlocks,
      unlockHeight,
      startedAt: nowIso,
      maturedAt: null,
      pendingMempool: isPending,
    };

    const nextLocks = [entry, ...locks].slice(0, 200);
    this.state.unbondingLocks = nextLocks;
    this.userDataStore.saveUnbondingLocks(nextLocks);
    return entry;
  }

  public reconcileDiscoveredOnChainUnbondingLocks(
    discovered: DiscoveredOnChainLock[],
    currentTipHeight: number
  ): boolean {
    if (!Array.isArray(discovered) || discovered.length === 0) return false;
    const tip =
      typeof currentTipHeight === 'number' &&
      Number.isFinite(currentTipHeight) &&
      currentTipHeight > 0
        ? Math.round(currentTipHeight)
        : this.hasConfirmedMainnetTipHeight
          ? this.getActiveBlockHeight()
          : 0;
    const locks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    let changed = false;
    let poolsChanged = false;

    for (const item of discovered) {
      const cleanTx = (item.txHash || '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(cleanTx)) continue;
      if (!Number.isFinite(item.amountMl) || item.amountMl <= 0) continue;
      const outIdx =
        typeof item.outputIndex === 'number' && Number.isInteger(item.outputIndex) && item.outputIndex >= 0
          ? item.outputIndex
          : 0;

      // Resolve friendly poolId / poolLabel from known fleet pools or historical ledger
      const matchedPool = this.state.pools.find((p) => {
        if (item.poolId && p.poolAddress.toLowerCase() === item.poolId.toLowerCase()) return true;
        if (item.delegationId) {
          if (
            p.selfDelegation.delegationId &&
            p.selfDelegation.delegationId.toLowerCase() === item.delegationId.toLowerCase()
          ) {
            return true;
          }
          if (
            Array.isArray(p.allDelegationIds) &&
            p.allDelegationIds.some((d) => d.toLowerCase() === item.delegationId!.toLowerCase())
          ) {
            return true;
          }
        }
        return false;
      });
      const matchedLedger = this.allMainnetTaxLedger.find(
        (ev) => (ev.txHash || '').trim().toLowerCase() === cleanTx
      );
      const resolvedPoolId = item.poolId || matchedPool?.poolAddress || matchedPool?.id || '';
      const resolvedPoolLabel =
        matchedPool?.label ||
        (matchedLedger?.poolLabel && matchedLedger.poolLabel.trim()) ||
        (item.kind === 'pool_decommission' ? 'Decommissioned Pool' : 'Delegation Unstake');

      // If this is a pool_decommission lock with a real startHeight and the pool is in UNBONDING_LOCK without one, anchor it
      if (
        item.kind === 'pool_decommission' &&
        matchedPool &&
        matchedPool.state === 'UNBONDING_LOCK' &&
        item.startHeight !== null &&
        item.startHeight > 0 &&
        (matchedPool.unbondingStartHeight == null || matchedPool.unbondingStartHeight <= 0)
      ) {
        const total = matchedPool.unbondingTotalBlocks > 0 ? matchedPool.unbondingTotalBlocks : UNBONDING_BLOCKS;
        matchedPool.unbondingStartHeight = item.startHeight;
        matchedPool.unbondingBlocksRemaining =
          tip > 0 ? Math.max(0, item.startHeight + total - tip) : total;
        poolsChanged = true;
      }

      // Match existing lock:
      // 1) Exact (txHash, outputIndex)
      // 2) Local/backfilled lock with same txHash and undefined outputIndex (upgrade in-place)
      // 3) Pending synthetic/blank local lock with same delegationId and matching amount
      let existing = locks.find(
        (lk) =>
          (lk.txHash || '').trim().toLowerCase() === cleanTx &&
          lk.outputIndex === outIdx
      );
      if (!existing) {
        existing = locks.find(
          (lk) =>
            (lk.txHash || '').trim().toLowerCase() === cleanTx &&
            lk.outputIndex === undefined
        );
      }
      if (!existing && item.delegationId) {
        existing = locks.find((lk) => {
          const lkTx = (lk.txHash || '').trim();
          const isSyntheticOrBlank =
            lkTx === '' ||
            lkTx.startsWith('pending-harvest-') ||
            lkTx.startsWith('pending-unstake-') ||
            lkTx.startsWith('ambiguous-unstake-');
          return (
            isSyntheticOrBlank &&
            (lk.pendingMempool === true || lkTx === '') &&
            (lk.delegationId || '').trim().toLowerCase() === item.delegationId!.toLowerCase() &&
            Math.abs(lk.amountMl - item.amountMl) <= 0.05
          );
        });
      }

      const computedRem = item.pendingMempool
        ? item.totalBlocks
        : item.unlockHeight !== null && tip > 0
          ? Math.max(0, item.unlockHeight - tip)
          : item.blocksRemaining;
      const computedStatus =
        !item.pendingMempool && computedRem === 0 ? ('MATURED' as const) : ('UNBONDING_LOCK' as const);

      if (existing) {
        if (existing.outputIndex === undefined) {
          existing.outputIndex = outIdx;
          changed = true;
        }
        if ((existing.txHash || '').trim().toLowerCase() !== cleanTx) {
          existing.txHash = cleanTx;
          changed = true;
        }
        if (item.delegationId && !existing.delegationId) {
          existing.delegationId = item.delegationId;
          changed = true;
        }
        if (resolvedPoolId && !existing.poolId) {
          existing.poolId = resolvedPoolId;
          changed = true;
        }
        if (
          resolvedPoolLabel &&
          (existing.poolLabel === 'Staking Pool' || existing.poolLabel === 'Delegation Unstake')
        ) {
          existing.poolLabel = resolvedPoolLabel;
          changed = true;
        }
        if (!item.pendingMempool && item.unlockHeight !== null) {
          if (
            existing.pendingMempool === true ||
            existing.startHeight !== item.startHeight ||
            existing.unlockHeight !== item.unlockHeight ||
            existing.totalBlocks !== item.totalBlocks ||
            existing.blocksRemaining !== computedRem
          ) {
            existing.pendingMempool = false;
            existing.startHeight = item.startHeight;
            existing.unlockHeight = item.unlockHeight;
            existing.totalBlocks = item.totalBlocks;
            existing.blocksRemaining = computedRem;
            changed = true;
          }
          if (computedStatus === 'MATURED' && existing.status !== 'MATURED') {
            existing.status = 'MATURED';
            existing.maturedAt = existing.maturedAt || new Date().toISOString();
            changed = true;
          }
        }
      } else {
        const entry: UnbondingMaturityLock = {
          id: `unbond-onchain-${cleanTx.slice(0, 12)}-${outIdx}`,
          kind: item.kind,
          status: computedStatus,
          poolId: resolvedPoolId,
          poolLabel: resolvedPoolLabel,
          delegationId: item.delegationId,
          amountMl: Number(item.amountMl.toFixed(6)),
          destinationAddress: item.destinationAddress,
          txHash: cleanTx,
          outputIndex: outIdx,
          source: 'onchain_utxo',
          startHeight: item.startHeight,
          totalBlocks: item.totalBlocks,
          blocksRemaining: computedRem,
          unlockHeight: item.unlockHeight,
          startedAt: item.startedAt,
          maturedAt: computedStatus === 'MATURED' ? new Date().toISOString() : null,
          pendingMempool: item.pendingMempool,
        };
        locks.unshift(entry);
        changed = true;
      }
    }

    if (locks.length > 200) {
      locks.length = 200;
      changed = true;
    }
    if (changed) {
      this.state.unbondingLocks = locks;
      this.userDataStore.saveUnbondingLocks(locks);
    }
    if (poolsChanged) {
      this.persistMainnetPoolsSafe();
    }
    return changed || poolsChanged;
  }

  public confirmDelegationUnbondingLock(opts: {
    txHash?: string | null;
    poolId?: string | null;
    delegationId?: string | null;
    confirmedHeight: number | null;
  }): boolean {
    const locks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    if (locks.length === 0) return false;
    const height =
      typeof opts.confirmedHeight === 'number' &&
      Number.isFinite(opts.confirmedHeight) &&
      opts.confirmedHeight > 0
        ? Math.round(opts.confirmedHeight)
        : null;
    // BUG 5: Never clear pendingMempool without a real confirmed block height (> 0)
    if (height === null) return false;

    const cleanTx = String(opts.txHash || '').trim().toLowerCase();
    const cleanPool = String(opts.poolId || '').trim().toLowerCase();
    const cleanDeleg = String(opts.delegationId || '').trim().toLowerCase();

    const isRealTxHash = /^[0-9a-f]{64}$/.test(cleanTx);
    const hasExactTxMatch =
      cleanTx !== '' &&
      locks.some(
        (lk) =>
          lk.status === 'UNBONDING_LOCK' &&
          (lk.txHash || '').trim().toLowerCase() === cleanTx
      );

    const activeTip = this.hasConfirmedMainnetTipHeight ? this.getActiveBlockHeight() : 0;
    const currentTip = Math.max(height, activeTip, this.lastAdvancedUnbondingTipHeight);
    let changed = false;
    for (const lock of locks) {
      if (lock.status !== 'UNBONDING_LOCK') continue;
      const lockTx = (lock.txHash || '').trim().toLowerCase();
      const matchesTx = cleanTx !== '' && lockTx === cleanTx;
      const lockHasDifferentRealTx =
        /^[0-9a-f]{64}$/.test(lockTx) && cleanTx !== '' && lockTx !== cleanTx;
      const lockIsSyntheticOrBlank =
        lockTx === '' ||
        lockTx.startsWith('pending-harvest-') ||
        lockTx.startsWith('pending-unstake-') ||
        lockTx.startsWith('ambiguous-unstake-');
      const allowTargetFallback =
        !hasExactTxMatch &&
        !lockHasDifferentRealTx &&
        (!isRealTxHash || lockIsSyntheticOrBlank);
      const matchesPendingTarget =
        allowTargetFallback &&
        lock.pendingMempool === true &&
        ((cleanDeleg !== '' && (lock.delegationId || '').trim().toLowerCase() === cleanDeleg) ||
          (cleanPool !== '' && (lock.poolId || '').trim().toLowerCase() === cleanPool));
      if (!matchesTx && !matchesPendingTarget) continue;

      if (lock.pendingMempool) {
        lock.pendingMempool = false;
        changed = true;
      }
      if (isRealTxHash && lockIsSyntheticOrBlank && lockTx !== cleanTx) {
        lock.txHash = cleanTx;
        changed = true;
      }
      if (lock.startHeight === null || !Number.isFinite(lock.startHeight) || lock.startHeight <= 0) {
        const total = lock.totalBlocks > 0 ? lock.totalBlocks : UNBONDING_BLOCKS;
        const unlockH = height + total;
        const elapsed = Math.max(0, currentTip - height);
        const rem = Math.max(0, total - elapsed);
        lock.startHeight = height;
        lock.unlockHeight = unlockH;
        lock.blocksRemaining = rem;
        if (rem === 0) {
          lock.status = 'MATURED';
          lock.maturedAt = new Date().toISOString();
        }
        changed = true;
      }
    }
    if (changed) {
      this.userDataStore.saveUnbondingLocks(locks);
    }
    return changed;
  }

  public advanceUnbondingLocksForHeight(liveTipHeight: number): boolean {
    if (!Number.isFinite(liveTipHeight) || liveTipHeight <= 0) return false;
    const tip = Math.round(liveTipHeight);
    if (tip > this.lastAdvancedUnbondingTipHeight) {
      this.lastAdvancedUnbondingTipHeight = tip;
    }
    const locks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    if (locks.length === 0) return false;

    let changed = false;
    for (const lock of locks) {
      if (lock.status === 'MATURED') continue;
      if (lock.pendingMempool === true) continue;

      const total = lock.totalBlocks > 0 ? lock.totalBlocks : UNBONDING_BLOCKS;
      const preservedStart =
        typeof lock.startHeight === 'number' &&
        Number.isFinite(lock.startHeight) &&
        lock.startHeight > 0
          ? Math.round(lock.startHeight)
          : null;
      const preservedUnlock =
        typeof lock.unlockHeight === 'number' &&
        Number.isFinite(lock.unlockHeight) &&
        lock.unlockHeight > 0
          ? Math.round(lock.unlockHeight)
          : null;

      let startH: number | null;
      let unlockH: number | null;
      let nextRemaining: number;

      if (preservedStart !== null) {
        startH = preservedStart;
        unlockH =
          preservedUnlock !== null && preservedUnlock >= startH
            ? preservedUnlock
            : startH + total;
        nextRemaining = Math.max(0, unlockH - tip);
      } else if (preservedUnlock !== null) {
        // BUG 8: Preserve explicit unlockHeight (e.g. UntilHeight lock) without fabricating startHeight = tip
        startH = null;
        unlockH = preservedUnlock;
        nextRemaining = Math.max(0, unlockH - tip);
      } else if (lock.source === 'onchain_utxo') {
        // Wait for authoritative on-chain block height instead of fabricating startHeight = tip
        continue;
      } else {
        startH = tip;
        unlockH = tip + total;
        nextRemaining = total;
      }

      // Never regress a confirmed lock's blocksRemaining backwards on a lagged tip observation
      if (
        (preservedStart !== null || preservedUnlock !== null) &&
        typeof lock.blocksRemaining === 'number' &&
        Number.isFinite(lock.blocksRemaining) &&
        lock.blocksRemaining >= 0 &&
        lock.blocksRemaining <= total &&
        nextRemaining > lock.blocksRemaining
      ) {
        nextRemaining = lock.blocksRemaining;
      }

      if (
        lock.startHeight !== startH ||
        lock.unlockHeight !== unlockH ||
        lock.blocksRemaining !== nextRemaining
      ) {
        lock.startHeight = startH;
        lock.unlockHeight = unlockH;
        lock.blocksRemaining = nextRemaining;
        changed = true;
      }

      if (nextRemaining === 0) {
        lock.status = 'MATURED';
        lock.maturedAt = new Date().toISOString();
        changed = true;
        this.appendLog(
          'lifecycle',
          `${lock.poolLabel} delegation unbonding matured — ${lock.amountMl.toLocaleString()} ML spendable`,
          `Completed ${total.toLocaleString()}-block maturity lock at block #${tip.toLocaleString()} -> ${lock.destinationAddress || 'configured payout wallet'}.`,
          'success',
          undefined,
          lock.poolId
        );
      }
    }

    if (changed) {
      this.userDataStore.saveUnbondingLocks(locks);
    }
    return changed;
  }

  public advanceAllUnbondingCountdownsForHeight(liveTipHeight: number): boolean {
    if (!Number.isFinite(liveTipHeight) || liveTipHeight <= 0) return false;
    const tip = Math.round(liveTipHeight);
    if (tip > this.lastAdvancedUnbondingTipHeight) {
      this.lastAdvancedUnbondingTipHeight = tip;
    }

    let poolsChanged = false;
    const locks = Array.isArray(this.state.unbondingLocks) ? this.state.unbondingLocks : [];
    for (const pool of this.state.pools) {
      if (pool.state !== 'UNBONDING_LOCK') continue;
      const total = pool.unbondingTotalBlocks > 0 ? pool.unbondingTotalBlocks : UNBONDING_BLOCKS;
      const preservedStartH =
        typeof pool.unbondingStartHeight === 'number' &&
        Number.isFinite(pool.unbondingStartHeight) &&
        pool.unbondingStartHeight > 0
          ? Math.round(pool.unbondingStartHeight)
          : null;
      let startH = preservedStartH;
      if (startH === null) {
        const matchingDecommLock = locks.find(
          (lk) =>
            lk.kind === 'pool_decommission' &&
            lk.startHeight !== null &&
            lk.startHeight > 0 &&
            lk.poolId.trim().toLowerCase() === pool.poolAddress.trim().toLowerCase()
        );
        startH = matchingDecommLock?.startHeight ?? tip;
      }
      const elapsed = Math.max(0, tip - startH);
      let nextRemaining = Math.max(0, total - elapsed);
      if (
        preservedStartH !== null &&
        typeof pool.unbondingBlocksRemaining === 'number' &&
        Number.isFinite(pool.unbondingBlocksRemaining) &&
        pool.unbondingBlocksRemaining >= 0 &&
        pool.unbondingBlocksRemaining <= total &&
        nextRemaining > pool.unbondingBlocksRemaining
      ) {
        nextRemaining = pool.unbondingBlocksRemaining;
      }

      if (
        pool.unbondingStartHeight !== startH ||
        pool.unbondingBlocksRemaining !== nextRemaining ||
        pool.unbondingTotalBlocks !== total
      ) {
        pool.unbondingStartHeight = startH;
        pool.unbondingTotalBlocks = total;
        pool.unbondingBlocksRemaining = nextRemaining;
        poolsChanged = true;
      }

      if (nextRemaining === 0) {
        pool.state = 'SWEPT_COMPLETE';
        poolsChanged = true;
        const unlockedTotal = atomsToMlNumberFloor(
          mlToAtomsFloor(pool.pledgeMl) + mlToAtomsFloor(pool.compoundedPledgeRewardsMl),
          6
        );
        this.recordTaxEvent(
          'unbonding_maturity_sweep',
          pool.label,
          unlockedTotal,
          0,
          pool.coldDecommissionAddress,
          'Live Mainnet 7,200-block unbonding matured — unlocked pledge + compounded rewards spendable in Cold Decommission Vault',
          ''
        );
        this.appendLog(
          'lifecycle',
          `${pool.label} finished 7,200-block unbonding on Mainnet — ${unlockedTotal.toLocaleString()} ML unlocked in Cold Vault`,
          `Matured at block #${tip.toLocaleString()} -> ${pool.coldDecommissionAddress}.`,
          'success',
          undefined,
          pool.id
        );
      }
    }

    if (poolsChanged) {
      this.persistMainnetPoolsSafe();
    }
    const locksChanged = this.advanceUnbondingLocksForHeight(tip);
    return poolsChanged || locksChanged;
  }

  private readInstalledArchiveSha256(): string | null {
    try {
      const binDir = path.resolve(this.userDataStore.getManagedRootDir(), 'bin');
      const metaPath = path.resolve(binDir, 'active-version.json');
      if (!fs.existsSync(metaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { archiveSha256?: unknown };
      return typeof meta?.archiveSha256 === 'string' && /^[0-9a-f]{64}$/i.test(meta.archiveSha256)
        ? meta.archiveSha256.toLowerCase()
        : null;
    } catch {
      return null;
    }
  }

  private buildPoolWalletRegistrySnapshot(): PoolWalletRegistryState {
    return this.mainnetSyncService.buildPoolWalletRegistrySnapshot();
  }

  private buildPersistedUserProfilePayload(): PersistedUserProfile {
    const now = new Date().toISOString();
    const rs = this.state.rewardStrategy;
    const cfg = this.state.globalConfig;
    return {
      schemaVersion: 1,
      updatedAt: now,
      mainWalletDepositAddress: this.state.vault.mainWalletDepositAddress,
      coldDecommissionAddress: this.state.vault.coldDecommissionAddress,
      rewardStrategyMode: rs.mode,
      maxPoolCap: rs.maxPoolCap,
      sweepThresholdMl: rs.sweepThresholdMl,
      harvestThresholdMl: rs.harvestThresholdMl,
      harvestPreset: rs.harvestPreset,
      harvestCustomUsdAnchor: rs.harvestCustomUsdAnchor,
      customLaunchThresholdMl: rs.customLaunchThresholdMl,
      launchSelfDelegationMl: rs.launchSelfDelegationMl,
      launchPreset: rs.launchPreset,
      launchSelfCustomUsdAnchor: rs.launchSelfCustomUsdAnchor,
      launchBehavior: rs.launchBehavior,
      autoLaunchConfirmedAt: rs.autoLaunchConfirmedAt,
      autoLaunchPausedReason: rs.autoLaunchPausedReason,
      autoAdjustWithPrice: rs.autoAdjustWithPrice,
      manualBaseMlUsdPrice: rs.priceFeedStatus === 'manual' ? rs.baseMlUsdPrice : null,
      autoFillTargetSaturationPct: rs.autoFillTargetSaturationPct,
      autoFillPoolSelection: rs.autoFillPoolSelection,
      autoFillTargetPoolId: rs.autoFillTargetPoolId,
      autoFillMinBatchMl: rs.autoFillMinBatchMl,
      autoFillTotalStakedMl: rs.autoFillTotalStakedMl,
      autoTrimExcessSelfDelegationEnabled: rs.autoTrimExcessSelfDelegationEnabled,
      autoTrimThresholdMl: rs.autoTrimThresholdMl,
      autoTrimTotalTrimmedMl: rs.autoTrimTotalTrimmedMl,
      autoTrimLastTrimmedAt: rs.autoTrimLastTrimmedAt,
      globalConfigDefaults: {
        defaultPledgeMl: cfg.defaultPledgeMl,
        defaultSelfDelegationMl: cfg.defaultSelfDelegationMl,
        defaultCostPerBlockMl: cfg.defaultCostPerBlockMl,
        defaultMarginRatioPct: cfg.defaultMarginRatioPct,
        defaultOversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
        defaultHoldPolicy: cfg.defaultHoldPolicy,
        targetMonthlyProfitMl: cfg.targetMonthlyProfitMl,
      },
      watchdogConfig: this.state.watchdogConfig,
      resourceGuardConfig: this.pcResourceGuard.getState().config,
      safeguards: this.safeguards.exportPersistedConfig(),
      authMode: this.startupController.getAuthMode(),
      upsPower: this.pcResourceGuard.exportUpsPowerConfig(),
      daemonDesiredRunning: this.daemonDesiredRunning,
    };
  }

  private persistLocalUserProfile(): void {
    this.userDataStore.saveUserProfile(this.buildPersistedUserProfilePayload());
    const registry = this.buildPoolWalletRegistrySnapshot();
    this.state.poolWalletRegistry = registry;
    this.userDataStore.savePoolWalletRegistry(registry);
  }

  private getNextPoolNumber(): number {
    let maxExistingNumber = 0;
    for (const pool of this.state.pools) {
      const labelMatch = /Pool\s*#(\d+)/i.exec(pool.label);
      if (labelMatch) {
        const parsed = Number.parseInt(labelMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > maxExistingNumber) {
          maxExistingNumber = parsed;
        }
      }
      const idMatch = /^pool-(\d+)$/i.exec(pool.id);
      if (idMatch) {
        const parsed = Number.parseInt(idMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > maxExistingNumber) {
          maxExistingNumber = parsed;
        }
      }
    }
    return maxExistingNumber + 1;
  }

  private async callLocalMintlayerRpc(
    target: 'wallet' | 'node',
    method: MintlayerRpcMethod,
    params: Record<string, unknown> | unknown[],
    timeoutOverrideMs?: number
  ): Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    rpcResponded?: boolean;
    ambiguousTransport?: boolean;
    rpcErrorCode?: number;
    ambiguousTxId?: string | null;
  }> {
    return this.hotWalletRpcService.callLocalMintlayerRpc(target, method, params, timeoutOverrideMs);
  }

  /**
   * Dedicated Mainnet pool constructor preserving exact fractional on-chain ML balances
   * and zero fabricated rewards/harvest timestamps.
   */
  private createMainnetPoolObject(opts: {
    index: number;
    poolAddress: string;
    pledgeMl: number;
    initialPledgeMl?: number | null;
    selfDelegationMl: number;
    externalDelegatedMl: number;
    costPerBlockMl: number;
    marginRatioPct: number;
    oversaturationThresholdPct: number;
    holdPolicy: HoldDurationOption;
    coldDecommissionAddress: string;
    delegationId?: string | null;
    state?: StakingPool['state'];
    pendingCreationTxId?: string | null;
    pendingSelfDelegationTargetMl?: number | null;
  }): StakingPool {
    const safePledge = Number(Math.max(0, Number.isFinite(opts.pledgeMl) ? opts.pledgeMl : 0).toFixed(6));
    const safeInitialPledge =
      opts.initialPledgeMl === undefined
        ? safePledge
        : opts.initialPledgeMl !== null &&
            Number.isFinite(opts.initialPledgeMl) &&
            opts.initialPledgeMl > 0
          ? Number(opts.initialPledgeMl.toFixed(6))
          : null;
    const safeSelf = Number(
      Math.max(0, Number.isFinite(opts.selfDelegationMl) ? opts.selfDelegationMl : 0).toFixed(6)
    );
    const safeExt = Number(
      Math.max(0, Number.isFinite(opts.externalDelegatedMl) ? opts.externalDelegatedMl : 0).toFixed(2)
    );
    const now = new Date().toISOString();
    const pool: StakingPool = {
      id: `pool-${opts.index}-${crypto.randomBytes(2).toString('hex')}`,
      poolAddress: opts.poolAddress,
      label: `Pool #${String(opts.index).padStart(2, '0')}`,
      state: opts.state ?? 'STAKING_ACTIVE',
      pledgeMl: safePledge,
      initialPledgeMl: safeInitialPledge,
      compoundedPledgeRewardsMl: 0,
      externalDelegatedMl: safeExt,
      totalStakeMl: 0,
      effectiveBalanceMl: 0,
      saturationPct: 0,
      yieldDilutionPct: 0,
      costPerBlockMl: opts.costPerBlockMl,
      marginRatioPct: opts.marginRatioPct,
      coldDecommissionAddress: opts.coldDecommissionAddress,
      selfDelegation: {
        enabled: safeSelf > 0,
        delegationId: opts.delegationId ?? null,
        stakedMl: safeSelf,
        pendingRewardsMl: 0,
        totalHarvestedMl: 0,
        lastHarvestAt: null,
        pendingHarvestTxId: null,
        preHarvestBalanceMl: null,
        pendingHarvestAmountMl: null,
      },
      oversaturationThresholdPct: opts.oversaturationThresholdPct,
      holdPolicy: opts.holdPolicy,
      oversaturatedSinceWallMs: null,
      oversaturationDeadlineMs: null,
      lastSaturationConfirmedAtMs: null,
      holdRemainingSeconds: null,
      unbondingBlocksRemaining: 0,
      unbondingTotalBlocks: UNBONDING_BLOCKS,
      pendingCreationTxId: opts.pendingCreationTxId ?? null,
      pendingSelfDelegationTargetMl: opts.pendingSelfDelegationTargetMl ?? null,
      allDelegationIds: opts.delegationId ? [opts.delegationId] : [],
      blocksSigned: 0,
      createdAt: now,
      lastUpdatedAt: now,
    };
    this.recalcPoolMetrics(pool);
    return pool;
  }

  private recalcPoolMetrics(pool: StakingPool): void {
    const pledgeAtoms = mlToAtomsFloor(pool.pledgeMl);
    const compoundedAtoms = mlToAtomsFloor(pool.compoundedPledgeRewardsMl);
    const selfStakedAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    const selfPendingAtoms = mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
    const secondarySelfAtoms = mlToAtomsFloor(Math.max(0, pool.secondarySelfDelegationMl || 0));
    const extAtoms = mlToAtomsFloor(pool.externalDelegatedMl);
    const totalAtoms =
      pledgeAtoms + compoundedAtoms + selfStakedAtoms + selfPendingAtoms + secondarySelfAtoms + extAtoms;
    const operatorPledgeAtoms = pledgeAtoms + compoundedAtoms;

    pool.totalStakeMl = atomsToMlNumberFloor(totalAtoms, 2);
    const effectiveAtoms = computeEffectivePoolBalanceAtoms(operatorPledgeAtoms, totalAtoms);
    pool.effectiveBalanceMl = atomsToMlNumberFloor(effectiveAtoms, 2);
    pool.saturationPct = computePoolSaturationPercent(pool.totalStakeMl);
    // Continuous oversaturation dilution above optimal cap z = final_supply / 1000 (599,990.8 ML):
    // for totalStake > z, effectiveBalance is capped at effectiveBalance(pledge, z), so excess stake
    // above z dilutes per-ML yield continuously by (totalStake - z) / totalStake (zero step cliff at z).
    const zAtoms = MAINNET_FINAL_SUPPLY_ATOMS / POOL_SATURATION_K;
    pool.yieldDilutionPct =
      totalAtoms > zAtoms && totalAtoms > 0n
        ? Number(((totalAtoms - zAtoms) * 10_000n + totalAtoms / 2n) / totalAtoms) / 100
        : 0;
  }

  private syncDynamicConfigIntoState(): void {
    const activeHeight = this.getActiveBlockHeight();
    if (activeHeight > 0) {
      this.configUpdateEngine.updateUpgradeReadinessContext(activeHeight);
    }
    const cs = this.configUpdateEngine.getState();
    const sc = this.startupController.getState();
    const activeDataDir = this.getActiveChainDataDir();
    if (activeDataDir && activeDataDir !== this.lastDiskProbeDir) {
      this.lastDiskProbeDir = activeDataDir;
      this.pcResourceGuard.setDataDirProbePath(activeDataDir);
    }
    const rg = this.pcResourceGuard.getState();

    // Update benchmark.liveChainHeight monotonically FIRST so both sharedNodeDaemon and DaemonManager
    // compute IBD progress against the exact same verified tip height (never downgraded by local IBD fallback).
    const prevBenchmarkTip =
      typeof this.state.benchmark.liveChainHeight === 'number' &&
      Number.isFinite(this.state.benchmark.liveChainHeight) &&
      this.state.benchmark.liveChainHeight > 0
        ? this.state.benchmark.liveChainHeight
        : 0;
    const indexerTipTrusted =
      cs.indexer.liveChainHeight !== null &&
      cs.indexer.liveChainHeight > 0 &&
      (cs.indexer.status !== 'failover_local_rpc' || this.isInitialBlockDownload === false);
    if (indexerTipTrusted) {
      this.state.benchmark.liveIndexerConnected = cs.indexer.status !== 'failover_local_rpc';
      const syncedLocalH =
        this.state.mode === 'mainnet' &&
        this.nodeDaemonReachable &&
        this.isInitialBlockDownload === false
          ? this.state.sharedNodeDaemon.chainHeight
          : 0;
      const bestH = Math.max(prevBenchmarkTip, syncedLocalH, cs.indexer.liveChainHeight!);
      this.state.benchmark.liveChainHeight = bestH;
      this.state.benchmark.sourceLabel = `Live Mintlayer Mainnet API (${cs.indexer.activeApiVersion})`;
      // M6: NEVER overwrite local sharedNodeDaemon.chainHeight with remote public indexer height!
      if (this.state.mode === 'mainnet' && bestH > 0) {
        this.hasConfirmedMainnetTipHeight = true;
        this.advanceAllUnbondingCountdownsForHeight(bestH);
      }
    }

    const dmSnapshotBeforeSync = this.daemonManager.getState();
    if (this.state.mode === 'mainnet') {
      if (this.nodeDaemonReachable && this.isInitialBlockDownload === false) {
        this.state.sharedNodeDaemon.syncProgressPct = 100;
      } else if (this.nodeDaemonReachable && this.isInitialBlockDownload !== false) {
        const localH = this.state.sharedNodeDaemon.chainHeight;
        const trustedIndexerTip =
          cs.indexer.status !== 'failover_local_rpc' ? cs.indexer.liveChainHeight : null;
        const netTip = this.state.benchmark.liveChainHeight ?? trustedIndexerTip ?? 0;
        const dmPct = dmSnapshotBeforeSync.syncProgressPct ?? 0;
        const computedPct =
          localH > 0 && netTip > 0
            ? Math.max(1, Math.min(99, Math.round((localH / netTip) * 100)))
            : dmPct > 0 && dmPct < 100
              ? dmPct
              : this.state.sharedNodeDaemon.syncProgressPct > 0 &&
                  this.state.sharedNodeDaemon.syncProgressPct < 100
                ? this.state.sharedNodeDaemon.syncProgressPct
                : 1;
        this.state.sharedNodeDaemon.syncProgressPct = computedPct;
      } else {
        this.state.sharedNodeDaemon.syncProgressPct = 0;
      }
    } else {
      this.state.sharedNodeDaemon.syncProgressPct = sc.nodePhase.syncProgressPct;
    }

    this.daemonManager.syncFromRuntimeTelemetry({
      nodeReachable: this.nodeDaemonReachable,
      walletReachable: this.liveWalletRpcConnected || Boolean(this.state.liveDaemonWallet.daemonReachable),
      isInitialBlockDownload: this.isInitialBlockDownload,
      syncProgressPct: this.state.sharedNodeDaemon.syncProgressPct,
      bestBlockHeight: this.state.sharedNodeDaemon.chainHeight,
      availableVersion: cs.coreUpdater.latestVersion,
      updateAvailable:
        cs.coreUpdater.status === 'routine_available' ||
        cs.coreUpdater.status === 'mandatory_hard_fork',
      walletOpen: this.state.liveDaemonWallet.walletOpen,
      walletLocked: this.state.liveDaemonWallet.walletLocked,
    });
    this.state.daemonManager = this.daemonManager.getState();
    this.state.configSync = cs;
    this.state.startupController = sc;
    this.state.resourceGuard = rg;
    // H17: Compute taxLedgerSummary over the complete untruncated Mainnet ledger (not the 500-row UI slice)
    this.safeguards.syncDerived(
      this.allMainnetTaxLedger.length >= this.state.taxLedger.length
        ? this.allMainnetTaxLedger
        : this.state.taxLedger
    );
    this.state.safeguards = this.safeguards.getState();
    this.state.hostExposureAudit = this.state.safeguards.hostExposure;
    this.state.upsPower = this.pcResourceGuard.getUpsPowerStatus();
    this.syncWatchdogDerivedStatus();

    // Update sharedNodeDaemon.diskUsageGb strictly from measured chain directory size (never hardcoded 18.4 GB — L6)
    if (
      typeof rg.metrics.measuredChainDirGb === 'number' &&
      Number.isFinite(rg.metrics.measuredChainDirGb)
    ) {
      this.state.sharedNodeDaemon.diskUsageGb = rg.metrics.measuredChainDirGb;
    } else {
      this.state.sharedNodeDaemon.diskUsageGb = 0;
    }

    // Edge-triggered out-of-band alerting & Companion SSE for real host/runtime faults (never fires on synthetic drills).
    // IMPORTANT: Always latch prevAlertFlags BEFORE emitting so synchronous SSE publishers can never re-enter and storm duplicate events.
    const isRealDiskBrake =
      rg.lowDiskBrake.emergencyBrakeActive && rg.metrics.telemetrySource !== 'drill_override';
    const shouldEmitDiskBrake = isRealDiskBrake && !this.prevAlertFlags.lowDiskBrake;
    this.prevAlertFlags.lowDiskBrake = isRealDiskBrake;
    if (shouldEmitDiskBrake) {
      this.emitOperationalAlertAndSse({
        eventType: 'low_disk_brake',
        severity: 'CRITICAL',
        title: 'Low-Disk Emergency Brake Engaged (< 5 GB)',
        message:
          rg.lowDiskBrake.bannerMessage ||
          `SSD free space dropped to ${rg.metrics.ssdFreeGb.toFixed(1)} GB on ${rg.metrics.dataDirProbePath || 'chain volume'}.`,
        urgent: true,
        newValue: rg.metrics.ssdFreeGb,
      });
    }

    const cdNow = this.state.safeguards.clockDrift;
    const isRealClockDrift =
      cdNow.alertActive && !String(cdNow.timeSourceLabel || '').toLowerCase().includes('simulated');
    const shouldEmitClockDrift = isRealClockDrift && !this.prevAlertFlags.clockDrift;
    this.prevAlertFlags.clockDrift = isRealClockDrift;
    if (shouldEmitClockDrift) {
      this.emitOperationalAlertAndSse({
        eventType: 'clock_drift',
        severity: 'CRITICAL',
        title: 'System Clock Drift Exceeded PoS Slot Limit',
        message: cdNow.plainEnglishSummary,
        urgent: true,
        newValue: cdNow.driftMs,
      });
    }

    const walletLockedNow =
      this.state.mode === 'mainnet' &&
      this.state.liveDaemonWallet.daemonReachable &&
      (this.state.liveDaemonWallet.walletLocked || this.walletLockState === 'locked');
    const shouldEmitWalletLocked = walletLockedNow && !this.prevAlertFlags.walletLockedAfterReboot;
    this.prevAlertFlags.walletLockedAfterReboot = walletLockedNow;
    if (shouldEmitWalletLocked) {
      this.emitOperationalAlertAndSse({
        eventType: 'wallet_locked_after_reboot',
        severity: 'CRITICAL',
        title: 'Mainnet Hot Wallet Locked — Block Signing Paused',
        message:
          'Local wallet-rpc-daemon is locked (e.g. after reboot or restart). Unlock your hot wallet in ML-PoolOps to resume PoS signing.',
        urgent: true,
        previousValue: 0,
        newValue: 1,
      });
    }

    const exposedCountNow = this.state.hostExposureAudit?.exposedRpcSockets?.length ?? 0;
    const exposedNow = exposedCountNow > 0;
    const shouldEmitExposed = exposedNow && !this.prevAlertFlags.exposedRpcSocket;
    this.prevAlertFlags.exposedRpcSocket = exposedNow;
    if (shouldEmitExposed) {
      this.emitOperationalAlertAndSse({
        eventType: 'exposed_rpc_socket',
        severity: 'CRITICAL',
        title: 'CRITICAL: Non-Loopback Mintlayer RPC Socket Detected',
        message:
          'node-daemon or wallet-rpc-daemon RPC is listening on a non-loopback address. Rebind strictly to 127.0.0.1 immediately.',
        urgent: true,
        previousValue: 0,
        newValue: exposedCountNow,
      });
    }

    const ibdStalledNow = Boolean(this.state.daemonManager?.ibdStallDetected);
    const shouldEmitIbdStall = ibdStalledNow && !this.prevAlertFlags.ibdSyncStalled;
    this.prevAlertFlags.ibdSyncStalled = ibdStalledNow;
    if (shouldEmitIbdStall) {
      const stallH =
        this.state.daemonManager?.ibdStalledAtHeight ?? this.state.sharedNodeDaemon.chainHeight;
      const stallM = this.state.daemonManager?.ibdStalledMinutes ?? 10;
      this.emitOperationalAlertAndSse({
        eventType: 'node_lag',
        severity: 'HIGH',
        title: `IBD Sync Stalled at Block #${stallH.toLocaleString()} (${stallM}m)`,
        message:
          'node-daemon has not advanced during Initial Block Download (typical of wedged P2P peers). ML-PoolOps will attempt graceful auto-recovery for managed nodes or you can click Restart Node Safely.',
        urgent: false,
        newValue: stallH,
      });
    }
    const cleanVer = cs.coreUpdater.installedVersion.replace(/^mintlayer-core\s+/i, '').trim();
    this.state.sharedNodeDaemon.version = `mintlayer-core ${cleanVer} (RBB Lab Official)`;
    this.state.sharedNodeDaemon.binarySha256 =
      this.state.mode === 'mainnet'
        ? cs.coreUpdater.expectedSha256FromRelease || ''
        : sc.binaryInstaller.expectedSha256;
    this.state.sharedNodeDaemon.rpcBindAddress = `${cs.nodeRpc.host}:${cs.nodeRpc.port}`;
    this.state.sharedNodeDaemon.walletRpcBindAddress = `${cs.walletRpc.host}:${cs.walletRpc.port}`;
  }

  private recomputeDerivedState(): void {
    this.syncDynamicConfigIntoState();
    if (this.state.mode === 'mainnet' && this.hasConfirmedMainnetTipHeight) {
      const tip = this.getActiveBlockHeight();
      if (tip > 0 && tip >= this.lastAdvancedUnbondingTipHeight) {
        this.advanceAllUnbondingCountdownsForHeight(tip);
      }
    }
    const activePoolCount = this.state.pools.filter(
      (p) => p.state !== 'SWEPT_COMPLETE'
    ).length;

    // Shared node disk savings based on real measured chain directory footprint
    this.state.sharedNodeDaemon.diskSavedBySharedNodeGb = Number(
      (Math.max(0, activePoolCount - 1) * this.state.sharedNodeDaemon.diskUsageGb).toFixed(1)
    );

    // Minimum protocol floor: 40,000 ML pledge + 25 ML fee buffer (self-delegation freely adjustable 0..560,000+ ML)
    const minLaunchFloor = this.getMinLaunchThresholdMl();
    const perPoolNeeded =
      Math.max(MIN_PLEDGE_ML, this.state.globalConfig.defaultPledgeMl) +
      this.state.globalConfig.defaultSelfDelegationMl +
      FEE_BUFFER_PER_POOL_ML;
    this.state.vault.requiredFundingMl =
      perPoolNeeded * Math.max(1, this.state.globalConfig.targetPoolCount);

    const rs = this.state.rewardStrategy;
    rs.minLaunchThresholdMl = minLaunchFloor;
    rs.autoLaunchTimeoutCooldownRemainingSec =
      this.mainnetAutopilotService.getPoolCreateTimeoutRemainingSec();
    this.syncPriceAndAdaptiveThresholds();

    rs.customLaunchThresholdMl = Math.max(minLaunchFloor, this.roundCleanMl(rs.customLaunchThresholdMl, minLaunchFloor));
    rs.launchSelfDelegationMl = Math.max(
      0,
      Number((rs.customLaunchThresholdMl - minLaunchFloor).toFixed(2))
    );
    rs.nextPoolReserveMl = Number(Math.max(0, this.state.vault.stagingVaultBalanceMl).toFixed(2));
    rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
    rs.nextPoolProgressPct = Number(
      Math.min(100, (rs.nextPoolReserveMl / Math.max(1, rs.customLaunchThresholdMl)) * 100).toFixed(1)
    );
    rs.nextPoolNumber = this.getNextPoolNumber();

    const plan = this.computeLaunchPlan(rs.customLaunchThresholdMl, activePoolCount);
    rs.launchPlanSummary = plan.summary;

    // Evaluate Auto-Fill Existing Pools target & phase before readyToLaunchPool / auto-fallback
    const afStatus = this.mainnetAutopilotService.evaluateAutoFillStatus();
    rs.autoFillTargetCapMl = afStatus.targetCapMl;
    rs.autoFillActivePoolId = afStatus.activePool?.id ?? null;
    rs.autoFillActivePoolLabel = afStatus.activePool?.label ?? null;
    rs.autoFillActivePoolSaturationPct =
      afStatus.activePool !== null ? afStatus.activePool.saturationPct : null;
    rs.autoFillRemainingToTargetMl = afStatus.remainingToTargetMl;
    rs.autoFillTotalFleetRemainingMl = afStatus.totalFleetRemainingMl;
    rs.autoFillPhase = afStatus.phase;
    rs.autoFillStatusSummary = afStatus.statusSummary;
    rs.autoFillFlow = computeAutoFillRedistributionFlow({
      pools: this.state.pools,
      taxLedger: this.getAllTaxLedgerEvents(),
      unbondingLocks: this.state.unbondingLocks,
      mainWalletDepositAddress: this.state.vault.mainWalletDepositAddress,
      confirmedSpendableMl: this.state.liveDaemonWallet.confirmedSpendableMl,
      persistedAutoFillTotalStakedMl: rs.autoFillTotalStakedMl,
      persistedAutoFillLastStakedAt: rs.autoFillLastStakedAt,
      activeTargetPoolId: afStatus.activePool?.id ?? null,
    });
    if (!rs.autoFillLastStakedAt && rs.autoFillFlow.lastAutoFillAt) {
      rs.autoFillLastStakedAt = rs.autoFillFlow.lastAutoFillAt;
    }

    const remainingCap = Math.max(0, rs.maxPoolCap - activePoolCount);
    const hasEnoughForThreshold = rs.nextPoolReserveMl >= rs.customLaunchThresholdMl;
    const modeAllowsNextPoolLaunch =
      rs.mode === 'hold_and_accumulate' ||
      (rs.mode === 'auto_fill_pools' && afStatus.phase === 'accumulating_next_pool');
    if (modeAllowsNextPoolLaunch && remainingCap > 0 && hasEnoughForThreshold) {
      const guardCheck = this.pcResourceGuard.canScalePoolsTo(
        activePoolCount + 1,
        activePoolCount
      );
      if (!guardCheck.allowed) {
        rs.autoSpawnBlockedReason = guardCheck.reason || 'Paused by PC Resource Guard safety limit.';
        rs.readyToLaunchPool = false;
        rs.readyPoolsCount = 0;
      } else {
        rs.autoSpawnBlockedReason = null;
        rs.readyToLaunchPool = true;
        rs.readyPoolsCount = plan.poolsToSpawn;
      }
    } else {
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      if (!hasEnoughForThreshold) {
        rs.autoSpawnBlockedReason = null;
        this.mainnetAutopilotService.resetManualHoldNotified();
      }
    }

    if (
      rs.mode !== 'auto_fill_pools' ||
      afStatus.phase !== 'saturated_at_cap' ||
      activePoolCount < rs.maxPoolCap
    ) {
      this.deferAutoFillFallbackUntilMs = 0;
    }
    const autoFillFallbackDeferred = this.deferAutoFillFallbackUntilMs > Date.now();

    // Auto-Fallback Rule: once active pools reach user's Max Pool Cap (and for Auto-Fill, once target
    // pool(s) have ALSO reached their target saturation cap), flip back to Sweep Mode so rewards never sit idle.
    const shouldAutoFallback =
      (rs.mode === 'hold_and_accumulate' && activePoolCount >= rs.maxPoolCap) ||
      (!autoFillFallbackDeferred &&
        rs.mode === 'auto_fill_pools' &&
        activePoolCount >= rs.maxPoolCap &&
        afStatus.phase === 'saturated_at_cap');
    if (shouldAutoFallback) {
      const wasAutoFill = rs.mode === 'auto_fill_pools';
      rs.mode = 'sweep_to_wallet';
      rs.launchBehavior = 'manual_hold';
      rs.autoLaunchConfirmedAt = null;
      rs.autoLaunchPausedReason = null;
      rs.autoTrimExcessSelfDelegationEnabled = false;
      this.mainnetAutopilotService.resetAutoLaunchRuntimeState();
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      rs.autoFallbackTriggeredAt = new Date().toISOString();
      rs.autoFallbackReason = wasAutoFill
        ? `Target pool(s) reached your ${rs.autoFillTargetSaturationPct}% Auto-Fill cap and active pools reached Max Pool Cap (${activePoolCount}/${rs.maxPoolCap}) — automatically switched to Sweep to Main Wallet so excess rewards never sit idle.`
        : `Active pools reached your Max Pool Cap (${activePoolCount}/${rs.maxPoolCap}) — automatically switched to Sweep to Main Wallet so excess rewards never sit idle.`;
      this.appendLog(
        'lifecycle',
        wasAutoFill
          ? `Pools filled to ${rs.autoFillTargetSaturationPct}% cap & fleet cap reached (${activePoolCount}/${rs.maxPoolCap}) — switched to Sweep to Main Wallet`
          : `Fleet cap reached (${activePoolCount}/${rs.maxPoolCap} pools) — switched to Sweep to Main Wallet`,
        rs.autoFallbackReason,
        'success'
      );
      // L7: Persist the auto-fallback strategy switch so it survives restarts
      if (!this.isHydratingBootState) {
        this.userDataStore.saveUserProfile(this.buildPersistedUserProfilePayload());
      }
    }

    // Refresh key role list & Pool/Wallet Registry snapshot with latest cold address & pool balances
    const lwCtx = this.state.liveDaemonWallet;
    const keyOrigin = 'wallet_rpc_daemon_mainnet' as const;
    const hotPubAddr =
      lwCtx.primaryDepositAddress || 'Open or create hot wallet in wallet-rpc-daemon';
    const delgPubAddr =
      lwCtx.delegationOwnerAddress ||
      lwCtx.primaryDepositAddress ||
      'Open or create hot wallet in wallet-rpc-daemon';
    const coldPubAddr = this.getEffectiveColdAddressForPool();
    const encScheme = 'Official Mintlayer wallet-rpc-daemon SQLite';
    const hashAddr = (seed: string): string =>
      crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);

    this.state.vault.keyOrigin = keyOrigin;
    this.state.vault.keyOriginLabel = 'Mainnet wallet-rpc-daemon Wallet (Official Mintlayer Core)';
    this.state.vault.keys = [
      {
        id: 'key-hot-staking',
        role: 'hot_staking',
        keyOrigin,
        label: 'PC Hot Staking Wallet (wallet-rpc-daemon)',
        plainEnglishRole:
          'Signs PoS blocks and pool transactions locally via 127.0.0.1 wallet-rpc-daemon.',
        publicAddress: hotPubAddr,
        encryptionScheme: encScheme,
        checksumSha256: hashAddr(`hot:${hotPubAddr}`),
        storedLocally: true,
        exportedAt: null,
        verifiedAt: null,
      },
      {
        id: 'key-delegation-withdrawal',
        role: 'delegation_withdrawal',
        keyOrigin,
        label: 'Self-Delegation Owner (Account 0)',
        plainEnglishRole:
          'Controls self-delegation staking and harvesting; payouts sweep directly to Main Wallet.',
        publicAddress: delgPubAddr,
        encryptionScheme: encScheme,
        checksumSha256: hashAddr(`delg:${delgPubAddr}`),
        storedLocally: true,
        exportedAt: null,
        verifiedAt: null,
      },
      {
        id: 'key-cold-decommission',
        role: 'cold_decommission',
        keyOrigin,
        label: 'External Cold Decommission Address',
        plainEnglishRole:
          'Public destination for decommissioned pool pledges. Private key stays offline on your Cold Vault.',
        publicAddress: coldPubAddr,
        encryptionScheme: 'External Cold Storage (Zero Local Private Key)',
        checksumSha256: hashAddr(`cold:${coldPubAddr}`),
        storedLocally: false,
        exportedAt: null,
        verifiedAt: null,
      },
    ];
    this.state.poolWalletRegistry = this.buildPoolWalletRegistrySnapshot();

    // Recompute Pre-Flight Checks (Mainnet readiness strictly requires distinct Mainnet 'mtc' Bech32m addresses — never 'tmt' testnet or hot-as-cold)
    const mainTrimmed = this.state.vault.mainWalletDepositAddress.trim();
    const coldTrimmed = this.state.vault.coldDecommissionAddress.trim();
    const mainAddrValid = validateMintlayerAddress(mainTrimmed, ['mtc']).valid;
    const coldAddrValid = validateMintlayerAddress(coldTrimmed, ['mtc']).valid;
    const addressesDistinct =
      mainAddrValid && coldAddrValid && mainTrimmed.toLowerCase() !== coldTrimmed.toLowerCase();
    const coldMatchesDaemonHot =
      coldAddrValid && this.getKnownDaemonHotAddresses().has(coldTrimmed.toLowerCase());
    const addressesCustodySafe = mainAddrValid && coldAddrValid && addressesDistinct && !coldMatchesDaemonHot;

    const cs = this.state.configSync;
    const sc = this.state.startupController;
    const v150Readiness = cs.coreUpdater.v150UpgradeReadiness;
    const coreCompat = cs.coreUpdater.coreCompatibility;
    const unsupportedCoreDetected =
      cs.coreUpdater.status === 'unsupported_newer_core' ||
      coreCompat?.status === 'unsupported_newer_core' ||
      coreCompat?.status === 'prerelease_blocked';
    const binCheckStatus: PreFlightCheckItem['status'] =
      cs.coreUpdater.status === 'mandatory_hard_fork' ||
      unsupportedCoreDetected ||
      cs.coreUpdater.daemonVersionSkewCritical === true ||
      v150Readiness?.severity === 'critical'
        ? 'fail'
        : cs.coreUpdater.daemonVersionSkewDetected === true ||
            v150Readiness?.upgradeRequired === true
          ? 'warn'
          : 'pass';
    const binCheckDetail = cs.coreUpdater.daemonVersionSkewWarning
      ? cs.coreUpdater.daemonVersionSkewWarning
      : unsupportedCoreDetected
        ? coreCompat.detail
        : cs.coreUpdater.status === 'mandatory_hard_fork'
          ? `Mandatory consensus upgrade ${cs.coreUpdater.latestVersion} required before Block #${cs.coreUpdater.forkBlockHeight?.toLocaleString() ?? MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}`
          : v150Readiness?.upgradeRequired
            ? v150Readiness.detail
            : cs.coreUpdater.installedVersionVerifiedFromDisk || this.daemonManager.getState().installed
              ? `${sc.binaryInstaller.version} installed & verified (${cs.coreUpdater.supportedCoreRangeLabel})`
              : `${sc.binaryInstaller.version} compatibility baseline (${cs.coreUpdater.supportedCoreRangeLabel}) · Click "Install & Start Mintlayer Core" for 1-click setup`;
    const checks: PreFlightCheckItem[] = [
      {
        id: 'core-compat',
        label: 'Mintlayer Core Binaries & Compatibility Range',
        plainEnglish:
          `Confirms node-daemon.exe and wallet-rpc-daemon.exe share matching versions within ML-PoolOps’s audited Core range (${SUPPORTED_CORE_RANGE_LABEL}) and meet Mainnet Block #806,500 upgrade readiness.`,
        status: binCheckStatus,
        detail: binCheckDetail,
      },
      {
        id: 'chain-sync',
        label: 'Shared node-daemon 100% Synced',
        plainEnglish:
          'Your PC runs one shared Mainnet chain database for all pools (disk footprint is measured directly from your chain data folder).',
        status:
          this.nodeDaemonReachable &&
          this.isInitialBlockDownload === false &&
          this.state.sharedNodeDaemon.syncProgressPct >= 100 &&
          (lwCtx.daemonReachable || this.liveWalletRpcConnected) &&
          lwCtx.walletOpen &&
          this.walletLockState === 'unlocked' &&
          !lwCtx.walletLocked
            ? 'pass'
            : 'fail',
        detail: !this.nodeDaemonReachable
          ? 'node-daemon unreachable on 127.0.0.1 — click "Start Mintlayer Node" before staking'
          : this.isInitialBlockDownload !== false
            ? `node-daemon Initial Block Download in progress (${this.state.sharedNodeDaemon.syncProgressPct.toFixed(1)}%)`
            : !(lwCtx.daemonReachable || this.liveWalletRpcConnected)
              ? 'wallet-rpc-daemon unreachable on 127.0.0.1'
              : !lwCtx.walletOpen
                ? 'node-daemon 100% synced · open/create hot wallet in wallet-rpc-daemon'
                : lwCtx.walletLocked || this.walletLockState === 'locked'
                  ? 'node-daemon 100% synced · hot wallet locked (unlock to sign blocks)'
                  : this.walletLockState !== 'unlocked'
                    ? 'node-daemon 100% synced · hot wallet lock state unverified (unlock wallet or confirm active staking)'
                    : `100.0% · Block #${this.state.sharedNodeDaemon.chainHeight.toLocaleString()} · Hot wallet unlocked`,
      },
      (() => {
        const cd = this.state.safeguards.clockDrift;
        const clockStatus: PreFlightCheckItem['status'] = cd.alertActive
          ? 'fail'
          : cd.status === 'unknown' || cd.status === 'amber_drift_warning'
            ? 'warn'
            : 'pass';
        const signedMs = `${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms`;
        const clockDetail =
          cd.status === 'unknown'
            ? 'Unverified — awaiting live SNTP UDP/123 or w32tm measurement (fails closed offline)'
            : cd.alertActive
              ? `${signedMs} (EXCEEDS ${(cd.maxAllowedDriftMs / 1000).toFixed(1)}s PoS LIMIT — Sync Clock Now)`
              : cd.status === 'amber_drift_warning'
                ? `${signedMs} (Amber warning > ${cd.amberWarningThresholdMs ?? 500} ms · via ${cd.measurementMethod || 'sntp'})`
                : `${signedMs} (Healthy · via ${cd.measurementMethod || 'sntp'})`;
        return {
          id: 'ntp-clock',
          label: 'System Clock Drift Guard (< 1.5s PoS Tolerance)',
          plainEnglish:
            'Measures Windows system clock offset via RFC 4330 SNTP UDP/123 (with w32tm stripchart fallback) on startup and every 20 minutes so PoS block slots are never missed.',
          status: clockStatus,
          detail: clockDetail,
        };
      })(),
      (() => {
        const pf = this.state.safeguards.peerFirewall;
        const fwStatus: PreFlightCheckItem['status'] =
          pf.firewallRuleStatus === 'block_rule_detected'
            ? 'fail'
            : pf.peerWarningActive ||
                pf.peerCountStale ||
                pf.publicProfileWarning ||
                pf.firewallRuleStatus !== 'verified'
              ? 'warn'
              : 'pass';
        const fwLabel =
          pf.firewallRuleStatus === 'verified'
            ? 'verified (Allow TCP 3031)'
            : pf.firewallRuleStatus === 'block_rule_detected'
              ? 'BLOCK RULE DETECTED on TCP 3031'
              : pf.firewallRuleStatus === 'needs_check'
                ? 'not verified / needs setup'
                : 'unverified';
        const peerLabel = pf.peerCountStale
          ? `${pf.activePeerCount} peers (stale RPC)`
          : `${pf.activePeerCount} active peers`;
        const profileNote = pf.publicProfileWarning ? ' · Public network profile active' : '';
        return {
          id: 'peer-firewall',
          label: 'P2P Peer Count (>= 4 Peers) & Windows Firewall Rule',
          plainEnglish:
            'Confirms your node has at least 4 live Mintlayer peers and verifies an enabled Windows Firewall Allow rule for node-daemon.exe (TCP 3031).',
          status: fwStatus,
          detail: `${peerLabel} · Firewall rule ${fwLabel}${profileNote}`,
        };
      })(),
      {
        id: 'ssd-space',
        label: 'Free SSD Space (>= 15 GB Recommended · 5 GB Emergency Brake)',
        plainEnglish:
          'Monitors free NVMe/SSD storage on the active chain data volume in real time. Warns below 15 GB and engages the Low-Disk Emergency Brake below 5 GB.',
        status:
          this.state.resourceGuard.lowDiskBrake.emergencyBrakeActive
            ? 'fail'
            : this.state.resourceGuard.lowDiskBrake.warningActive
              ? 'warn'
              : 'pass',
        detail: `${this.state.resourceGuard.metrics.ssdFreeGb.toFixed(1)} GB free of ${this.state.resourceGuard.metrics.ssdTotalGb.toFixed(0)} GB (${this.state.resourceGuard.metrics.ssdLabel})`,
      },
      (() => {
        const exposure = this.state.hostExposureAudit ?? this.state.safeguards.hostExposure;
        const exposedSockets = exposure?.exposedRpcSockets ?? [];
        const netProfile = exposure?.activeNetworkProfile ?? 'Unknown';
        const keepAwake = this.state.watchdogConfig.keepPcAwakeWhileStaking;
        const powerBlockerActive = this.desktopRuntimeTelemetry.powerBlockerActive;

        let status: PreFlightCheckItem['status'];
        let detail: string;
        if (exposedSockets.length > 0) {
          status = 'fail';
          detail = `CRITICAL: ${exposedSockets.length} non-loopback Mintlayer RPC listener(s) detected (${exposedSockets.map((s) => `${s.processName} ${s.localAddress}:${s.localPort}`).join(', ')}) — rebind RPC strictly to 127.0.0.1`;
        } else {
          const sleepPart = !keepAwake
            ? 'Sleep guard disabled'
            : powerBlockerActive === true
              ? 'Desktop sleep guard active (powerSaveBlocker)'
              : powerBlockerActive === false
                ? 'Sleep guard enabled (idle while staking paused)'
                : 'Sleep guard preference ON (awaiting desktop runtime confirmation)';
          const netPart =
            netProfile === 'Public'
              ? ' · Active network profile is Public (Private/Domain firewall rules skipped)'
              : ` · Network profile: ${netProfile}`;
          status =
            keepAwake && powerBlockerActive === true && netProfile !== 'Public'
              ? 'pass'
              : 'warn';
          detail = `127.0.0.1 loopback RPC verified · ${sleepPart}${netPart}`;
        }

        return {
          id: 'host-loopback',
          label: 'Host Loopback Exposure & Sleep Guard',
          plainEnglish:
            'Verifies Mintlayer RPC sockets listen strictly on 127.0.0.1 and reports real desktop sleep-guard enforcement without fabricating status.',
          status,
          detail,
        };
      })(),
      {
        id: 'bech32-addresses',
        label: 'Bech32 Main Wallet & Cold Decommission Addresses',
        plainEnglish:
          'Checks both mtc1... addresses with strict Bech32m checksums and custody separation so rewards and decommissioned pledges never go to a typo or the PC hot wallet.',
        status: addressesCustodySafe ? 'pass' : 'fail',
        detail: addressesCustodySafe
          ? 'Both Main Wallet and Cold Decommission checksums valid & strictly separated'
          : !mainTrimmed && !coldTrimmed
            ? 'Not configured yet — enter your own mtc1... addresses in Wallets & Keys (blank by default for zero-personal-data privacy)'
            : mainAddrValid && coldAddrValid && !addressesDistinct
              ? 'Main Wallet and Cold Decommission Address must be distinct addresses (custody separation required)'
              : coldMatchesDaemonHot
                ? 'Cold Decommission Address belongs to local PC wallet-rpc-daemon — use an external offline/mobile Cold Vault address'
                : 'Enter valid Bech32m mtc1... addresses in Wallets & Keys',
      },
    ];

    this.state.preFlightChecks = checks;
    this.state.preFlightPassed = checks.every((c) => c.status !== 'fail');

    this.state.vault.isFreshInstallUnconfigured =
      !this.state.vault.mainWalletDepositAddress.trim() &&
      !this.state.vault.coldDecommissionAddress.trim();

    this.state.onboardingChecklist = {
      daemonConnectedDone:
        this.nodeDaemonReachable && this.liveWalletRpcConnected && Boolean(lwCtx.walletOpen),
      walletsConfiguredDone: addressesCustodySafe,
      pcWatchdogDone:
        this.state.watchdogConfig.autoResumeAfterReboot &&
        this.state.watchdogConfig.keepPcAwakeWhileStaking,
      companionPairedDone: this.companionPairedChecker ? this.companionPairedChecker() : false,
    };

    this.state.dashboardTelemetry = this.computeDashboardTelemetry();
  }

  private recordBlockTipObservation(height: number, timestampSec: number | null): void {
    this.mainnetSyncService.recordBlockTipObservation(height, timestampSec);
  }

  private computeDashboardTelemetry(): DashboardTelemetryState {
    return this.mainnetSyncService.computeDashboardTelemetry();
  }

  public async refreshMainnetIndexer(): Promise<void> {
    const probe = await probeMintlayerMainnetIndexer();
    const prevBenchmarkTip =
      typeof this.state.benchmark.liveChainHeight === 'number' &&
      Number.isFinite(this.state.benchmark.liveChainHeight) &&
      this.state.benchmark.liveChainHeight > 0
        ? this.state.benchmark.liveChainHeight
        : 0;
    const syncedLocalHeight =
      this.state.mode === 'mainnet' &&
      this.nodeDaemonReachable &&
      this.isInitialBlockDownload === false
        ? this.state.sharedNodeDaemon.chainHeight
        : 0;
    const bestTip = Math.max(prevBenchmarkTip, syncedLocalHeight, probe.chainHeight ?? 0);
    const effectiveHeight = bestTip > 0 ? bestTip : null;
    this.state.benchmark = buildDefaultBenchmark({
      ...probe,
      chainHeight: effectiveHeight,
    });
    // M6: Keep sharedNodeDaemon.chainHeight strictly bound to local node-daemon height
    if (effectiveHeight && effectiveHeight > 0 && this.state.mode === 'mainnet') {
      this.hasConfirmedMainnetTipHeight = true;
      this.advanceAllUnbondingCountdownsForHeight(effectiveHeight);
    }
    if (probe.chainHeight && probe.tipTimestamp) {
      const tsSec = Math.floor(Date.parse(probe.tipTimestamp) / 1000);
      if (Number.isFinite(tsSec)) {
        this.recordBlockTipObservation(probe.chainHeight, tsSec);
      }
    }
  }

  private appendLog(
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity: AuditLogEntry['severity'] = 'info',
    rpcMethod?: string,
    poolId?: string
  ): void {
    const entry: AuditLogEntry = {
      id: `log-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      blockHeight: this.getActiveBlockHeight(),
      category,
      rpcMethod,
      poolId,
      summary,
      detail,
      severity,
    };
    this.state.auditLogs.unshift(entry);
    if (this.state.auditLogs.length > 150) {
      this.state.auditLogs.length = 150;
    }
  }

  public recordSecurityAuditLog(
    summary: string,
    detail: string,
    severity: AuditLogEntry['severity'] = 'info'
  ): void {
    this.appendLog('security', summary, detail, severity);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.tickHandle !== null) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    if (this.mainnetLoopHandle !== null) {
      clearInterval(this.mainnetLoopHandle);
      this.mainnetLoopHandle = null;
    }
    if (this.startupProbesTimer !== null) {
      clearTimeout(this.startupProbesTimer);
      this.startupProbesTimer = null;
    }
    if (this.hostExposurePollTimer !== null) {
      clearInterval(this.hostExposurePollTimer);
      this.hostExposurePollTimer = null;
    }
    this.daemonManager.dispose();
    this.startupController.dispose();
    this.configUpdateEngine.dispose();
    this.pcResourceGuard.dispose();
    this.safeguards.dispose();
  }

  /**
   * Executes a genuine ordered daemon quiesce via DaemonManager:
   *   1. `staking_stop` -> `wallet_close` -> `shutdown` on local wallet-rpc-daemon (Account 0)
   *   2. `node_shutdown` on local node-daemon (fail-closed IBD-safe 180s LMDB flush; never force-kills mid-IBD)
   */
  public async executeGracefulDaemonStop(
    reason: string,
    opts: { clearDesiredRunning?: boolean } = {}
  ): Promise<{
    ok: boolean;
    stakingStoppedViaRpc: boolean;
    walletClosedViaRpc: boolean;
    nodeShutdownViaRpc: boolean;
    daemonsActuallyStopped: boolean;
    ibdFlushStillInProgress: boolean;
    walletStoppedFirstAt: string | null;
    nodeStoppedSecondAt: string | null;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const drain = await this.awaitMainnetTxMutexWithTimeout(5_000);
    if (!drain.drained) {
      warnings.push('An in-flight Mainnet RPC transaction did not finish within 5s before quiesce.');
    }

    // H8: Only clear daemonDesiredRunning when operator explicitly stops daemons (or autoResumeAfterReboot is OFF).
    // OS shutdown & UPS battery quiesce pass clearDesiredRunning: false so Core auto-resumes after reboot!
    const stopRes = await this.daemonManager.stop({
      clearDesiredRunning: opts.clearDesiredRunning !== false,
      reason,
    });
    warnings.push(...stopRes.warnings);

    if (stopRes.stakingStoppedViaRpc) {
      this.operatorPausedMainnetStaking = true;
      this.state.liveDaemonWallet.stakingStatus = 'paused';
      for (const p of this.state.pools) {
        if (p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD') {
          p.state = 'PAUSED_MAINTENANCE';
        }
      }
      this.userDataStore.saveMainnetPools(this.state.pools);
    }
    if (stopRes.walletClosedViaRpc) {
      this.state.liveDaemonWallet.walletOpen = false;
      this.state.liveDaemonWallet.stakingStatus = 'paused';
    }
    if (stopRes.nodeShutdownViaRpc && !stopRes.ibdFlushStillInProgress) {
      this.nodeDaemonReachable = false;
    }

    this.persistLocalUserProfile();

    return {
      ok: stopRes.ok,
      stakingStoppedViaRpc: stopRes.stakingStoppedViaRpc,
      walletClosedViaRpc: stopRes.walletClosedViaRpc,
      nodeShutdownViaRpc: stopRes.nodeShutdownViaRpc,
      daemonsActuallyStopped: stopRes.daemonsActuallyStopped,
      ibdFlushStillInProgress: stopRes.ibdFlushStillInProgress,
      walletStoppedFirstAt: stopRes.walletStoppedFirstAt,
      nodeStoppedSecondAt: stopRes.nodeStoppedSecondAt,
      warnings,
    };
  }

  /**
   * Honest Desktop Safe Shutdown:
   * - `hud_only`: closes HUD & timers cleanly while leaving detached Mintlayer daemons running.
   * - `stop_staking_and_daemons`: delegates to `DaemonManager.stop()` (IBD-safe up to 180s).
   *   If LMDB flush is still active after 180s (`ibdFlushStillInProgress: true`), skips `dispose()`
   *   so Electron aborts quitting and keeps the window open until node-daemon finishes cleanly.
   */
  public async executeGracefulShutdown(
    mode: ShutdownMode = 'hud_only'
  ): Promise<SafeShutdownResult> {
    const resolvedMode: ShutdownMode =
      mode === 'stop_staking_and_daemons' ? 'stop_staking_and_daemons' : 'hud_only';
    const warnings: string[] = [];

    const mutexDrain = await this.awaitMainnetTxMutexWithTimeout(5_000);
    if (!mutexDrain.drained) {
      warnings.push('In-flight Mainnet RPC transaction exceeded 5s shutdown drain window.');
    }

    try {
      this.persistLocalUserProfile();
      this.userDataStore.saveMainnetPools(this.state.pools);
    } catch {
      warnings.push('Unable to flush local user profile during shutdown.');
    }

    if (resolvedMode === 'hud_only') {
      const rec = this.startupController.recordCleanShutdown({
        mode: 'hud_only',
        daemonsActuallyStopped: false,
        stakingStoppedViaRpc: false,
        nodeShutdownViaRpc: false,
      });
      this.dispose();
      return {
        ok: true,
        mode: 'hud_only',
        daemonsActuallyStopped: false,
        stakingStoppedViaRpc: false,
        nodeShutdownViaRpc: false,
        ibdFlushStillInProgress: false,
        walletStoppedFirstAt: null,
        nodeStoppedSecondAt: null,
        verifiedCleanFlush: false,
        shutdownAt: rec.shutdownAt,
        timersDisposed: true,
        summary: rec.summary,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const stopRes = await this.executeGracefulDaemonStop(
      'Desktop Safe Quit (Stop Staking & Daemons)'
    );
    warnings.push(...stopRes.warnings);

    if (stopRes.ibdFlushStillInProgress) {
      const summary =
        warnings[warnings.length - 1] ||
        'Mintlayer Node is still flushing chainstate safely during IBD — quit aborted to protect blockchain data.';
      return {
        ok: false,
        mode: 'stop_staking_and_daemons',
        daemonsActuallyStopped: false,
        stakingStoppedViaRpc: stopRes.stakingStoppedViaRpc,
        nodeShutdownViaRpc: stopRes.nodeShutdownViaRpc,
        ibdFlushStillInProgress: true,
        walletStoppedFirstAt: stopRes.walletStoppedFirstAt,
        nodeStoppedSecondAt: null,
        verifiedCleanFlush: false,
        shutdownAt: new Date().toISOString(),
        timersDisposed: false,
        summary,
        warnings,
      };
    }

    const rec = this.startupController.recordCleanShutdown({
      mode: 'stop_staking_and_daemons',
      daemonsActuallyStopped: stopRes.daemonsActuallyStopped,
      stakingStoppedViaRpc: stopRes.stakingStoppedViaRpc,
      nodeShutdownViaRpc: stopRes.nodeShutdownViaRpc,
      walletStoppedFirstAt: stopRes.walletStoppedFirstAt,
      nodeStoppedSecondAt: stopRes.nodeStoppedSecondAt,
      error: !stopRes.ok && warnings.length > 0 ? warnings[0] : undefined,
    });
    this.dispose();

    return {
      ok: stopRes.ok,
      mode: 'stop_staking_and_daemons',
      daemonsActuallyStopped: rec.daemonsActuallyStopped,
      stakingStoppedViaRpc: rec.stakingStoppedViaRpc,
      nodeShutdownViaRpc: rec.nodeShutdownViaRpc,
      ibdFlushStillInProgress: false,
      walletStoppedFirstAt: rec.walletStoppedFirstAt,
      nodeStoppedSecondAt: rec.nodeStoppedSecondAt,
      verifiedCleanFlush: rec.verifiedCleanFlush,
      shutdownAt: rec.shutdownAt,
      timersDisposed: true,
      summary: rec.summary,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  public prepareGracefulShutdown(): {
    shutdownAt: string;
    shutdownOrder: ['wallet-rpc-daemon', 'node-daemon'];
    timersDisposed: boolean;
    walletStoppedFirstAt: string | null;
    nodeStoppedSecondAt: string | null;
    verifiedCleanFlush: boolean;
    daemonsActuallyStopped: boolean;
    summary: string;
  } {
    const rec = this.startupController.recordCleanShutdown({
      mode: 'hud_only',
      daemonsActuallyStopped: false,
      stakingStoppedViaRpc: false,
      nodeShutdownViaRpc: false,
    });
    this.dispose();
    return {
      shutdownAt: rec.shutdownAt,
      shutdownOrder: ['wallet-rpc-daemon', 'node-daemon'],
      timersDisposed: true,
      walletStoppedFirstAt: rec.walletStoppedFirstAt,
      nodeStoppedSecondAt: rec.nodeStoppedSecondAt,
      verifiedCleanFlush: rec.verifiedCleanFlush,
      daemonsActuallyStopped: rec.daemonsActuallyStopped,
      summary: rec.summary,
    };
  }

  private startTicker(): void {
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }

    if (this.mainnetLoopHandle) clearInterval(this.mainnetLoopHandle);
    // Safe 30-second Live Mainnet sync & optional autopilot harvest/launch loop (strictly guarded by mutex)
    this.mainnetLoopHandle = setInterval(() => {
      void this.stepMainnetAutopilot();
    }, 30_000);
    this.mainnetLoopHandle.unref?.();
  }

  private roundCleanMl(value: number, minVal = 0): number {
    return this.mainnetAutopilotService.roundCleanMl(value, minVal);
  }

  private mlFromUsd(usdAmount: number, effectivePrice: number, minMl = 1): number {
    return this.mainnetAutopilotService.mlFromUsd(usdAmount, effectivePrice, minMl);
  }

  private syncPriceAndAdaptiveThresholds(): void {
    this.mainnetAutopilotService.syncPriceAndAdaptiveThresholds();
  }

  private getMinLaunchThresholdMl(): number {
    return this.mainnetAutopilotService.getMinLaunchThresholdMl();
  }

  private computeLaunchPlan(
    thresholdMl: number,
    activePoolCount: number
  ): {
    poolsToSpawn: number;
    pledgePerPoolMl: number;
    selfDelegationPerPoolMl: number;
    totalDeployCostMl: number;
    summary: string;
  } {
    return this.mainnetAutopilotService.computeLaunchPlan(thresholdMl, activePoolCount);
  }

  private async tryAutoSpawnPoolFromReserveUnlocked(forceManualLaunch = false): Promise<{
    ok: boolean;
    error?: string;
    spawnedCount?: number;
  }> {
    return this.mainnetAutopilotService.tryAutoSpawnPoolFromReserveUnlocked(forceManualLaunch);
  }

  public async launchReadyPools(): Promise<{ ok: boolean; error?: string; spawnedCount?: number }> {
    return this.mainnetAutopilotService.launchReadyPools();
  }

  /**
   * Explicit, operator-confirmed Live Mainnet pool deployment endpoint (POST /api/mainnet/create-pool).
   * Decoupled completely from parameter updates (updateGlobalConfig) and serialized under mainnetTxMutex.
   */
  public async createMainnetPoolConfirmed(opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
  }): Promise<{ ok: boolean; createdCount: number; error?: string; state: OrchestratorState }> {
    return this.mainnetAutopilotService.createMainnetPoolConfirmed(opts);
  }

  private unitLabel(): string {
    return 'ML';
  }

  private async initiateDecommissionUnlocked(
    pool: StakingPool,
    reason: string
  ): Promise<{
    ok: boolean;
    error?: string;
    requiresColdSignature?: boolean;
    pendingColdDecommission?: PendingColdDecommissionRequest;
  }> {
    return this.coldDecommissionService.initiateDecommissionUnlocked(pool, reason);
  }

  // --- Public API Methods ---

  public getState(): OrchestratorState {
    this.recomputeDerivedState();
    this.state.daemonManager = this.daemonManager.getState();
    return this.state;
  }

  public getPerPoolBlockWindows(): ReadonlyMap<string, PoolBlockWindowCounts> {
    return this.mainnetSyncService.getPerPoolBlockWindows();
  }

  public getLastCreatedBlockInfo(): { height: number | null; estimatedAtMs: number | null } {
    return this.mainnetSyncService.getLastCreatedBlockInfo();
  }

  public setAutopilot(enabled: boolean): { ok: boolean; error?: string } {
    if (enabled) {
      this.recomputeDerivedState();
      if (!this.state.preFlightPassed) {
        const failed = this.state.preFlightChecks
          .filter((c) => c.status === 'fail')
          .map((c) => `${c.label}: ${c.detail}`);
        const reason =
          failed[0] ||
          'Live Mainnet Autopilot blocked until all required Pre-Flight Checks pass.';
        this.state.autopilotEnabled = false;
        this.appendLog('security', 'Autopilot activation rejected on Mainnet', reason, 'warning');
        return { ok: false, error: reason };
      }
    }
    this.state.autopilotEnabled = enabled;
    if (enabled && this.deferAutoFillFallbackUntilMs > Date.now() + 60_000) {
      this.deferAutoFillFallbackUntilMs = 0;
      this.recomputeDerivedState();
    }
    this.appendLog(
      'lifecycle',
      enabled ? 'Autopilot Enabled — hands-off lifecycle active' : 'Autopilot Paused — manual control active',
      enabled
        ? 'Orchestrator will autonomously sign blocks, harvest self-delegations, and enforce oversaturation hold timers.'
        : 'Automated sweeps and hold-timer transitions are paused until re-enabled.',
      'info'
    );
    return { ok: true };
  }

  public updateResourceGuardConfig(
    partial: Partial<PcResourceGuardState['config']>
  ): void {
    this.pcResourceGuard.updateConfig(partial);
    this.syncDynamicConfigIntoState();
    this.persistLocalUserProfile();
  }

  public async updateGlobalConfig(
    partial: Partial<OrchestratorState['globalConfig']>
  ): Promise<{ ok: boolean; error?: string }> {
    const raw = (partial && typeof partial === 'object' ? partial : {}) as Record<string, unknown>;
    const numericFields: Array<[keyof OrchestratorState['globalConfig'], string]> = [
      ['targetPoolCount', 'targetPoolCount'],
      ['defaultPledgeMl', 'defaultPledgeMl'],
      ['defaultSelfDelegationMl', 'defaultSelfDelegationMl'],
      ['defaultCostPerBlockMl', 'defaultCostPerBlockMl'],
      ['defaultMarginRatioPct', 'defaultMarginRatioPct'],
      ['defaultOversaturationThresholdPct', 'defaultOversaturationThresholdPct'],
      ['referenceMlUsdPrice', 'referenceMlUsdPrice'],
      ['targetMonthlyProfitMl', 'targetMonthlyProfitMl'],
      ['targetMonthlyProfitUsd', 'targetMonthlyProfitUsd'],
    ];
    for (const [key, label] of numericFields) {
      if (raw[key] !== undefined) {
        const val = Number(raw[key]);
        if (!Number.isFinite(val)) {
          return { ok: false, error: `Invalid numeric value for ${label}.` };
        }
      }
    }

    let validatedHoldPolicy: HoldDurationOption | undefined;
    if (raw.defaultHoldPolicy !== undefined) {
      const hp = raw.defaultHoldPolicy as Record<string, unknown> | null;
      if (!hp || typeof hp !== 'object' || Array.isArray(hp)) {
        return { ok: false, error: 'Invalid defaultHoldPolicy object.' };
      }
      if (hp.type === 'indefinite') {
        validatedHoldPolicy = { type: 'indefinite' };
      } else if (hp.type === 'days') {
        const daysNum = Number(hp.days);
        if (!Number.isFinite(daysNum) || daysNum < 1 || daysNum > 365) {
          return { ok: false, error: 'defaultHoldPolicy.days must be a finite integer between 1 and 365.' };
        }
        validatedHoldPolicy = { type: 'days', days: Math.round(daysNum) };
      } else {
        return { ok: false, error: 'defaultHoldPolicy.type must be "days" or "indefinite".' };
      }
    }

    const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const cur = this.state.globalConfig;
    const requestedTargetCount =
      raw.targetPoolCount !== undefined
        ? Math.max(
            this.state.mode === 'mainnet' ? 0 : 1,
            Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(Number(raw.targetPoolCount)))
          )
        : this.state.mode === 'mainnet'
          ? activePools.length
          : Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(cur.targetPoolCount)));

    const next: OrchestratorState['globalConfig'] = {
      targetPoolCount: requestedTargetCount,
      defaultPledgeMl:
        raw.defaultPledgeMl !== undefined
          ? Math.max(MIN_PLEDGE_ML, Math.round(Number(raw.defaultPledgeMl)))
          : cur.defaultPledgeMl,
      defaultSelfDelegationMl:
        raw.defaultSelfDelegationMl !== undefined
          ? Number(raw.defaultSelfDelegationMl) > 0
            ? Math.max(1, Math.round(Number(raw.defaultSelfDelegationMl)))
            : 0
          : cur.defaultSelfDelegationMl,
      defaultCostPerBlockMl:
        raw.defaultCostPerBlockMl !== undefined
          ? Math.max(0, Math.min(100, Number(raw.defaultCostPerBlockMl)))
          : cur.defaultCostPerBlockMl,
      defaultMarginRatioPct:
        raw.defaultMarginRatioPct !== undefined
          ? Math.round(Math.max(0, Math.min(100, Number(raw.defaultMarginRatioPct))) * 10) / 10
          : cur.defaultMarginRatioPct,
      defaultOversaturationThresholdPct:
        raw.defaultOversaturationThresholdPct !== undefined
          ? Math.max(80, Math.min(200, Number(raw.defaultOversaturationThresholdPct)))
          : cur.defaultOversaturationThresholdPct,
      defaultHoldPolicy: validatedHoldPolicy ?? cur.defaultHoldPolicy,
      referenceMlUsdPrice:
        raw.referenceMlUsdPrice !== undefined
          ? Math.max(0.0001, Number(raw.referenceMlUsdPrice))
          : cur.referenceMlUsdPrice,
      priceSourceNote:
        typeof raw.priceSourceNote === 'string' && raw.priceSourceNote.trim().length > 0
          ? raw.priceSourceNote.trim().slice(0, 240)
          : cur.priceSourceNote,
      targetMonthlyProfitMl:
        raw.targetMonthlyProfitMl !== undefined
          ? Math.max(0, Number(raw.targetMonthlyProfitMl))
          : cur.targetMonthlyProfitMl,
      targetMonthlyProfitUsd:
        raw.targetMonthlyProfitUsd !== undefined
          ? Math.max(0, Number(raw.targetMonthlyProfitUsd))
          : cur.targetMonthlyProfitUsd,
    };

    // On Live Mainnet, NEVER broadcast staking_create_pool from parameter updates (updateGlobalConfig / presets).
    // Explicit Mainnet pool deployments must go through createMainnetPoolConfirmed (POST /api/mainnet/create-pool).
    if (this.state.mode === 'mainnet' && raw.targetPoolCount !== undefined) {
      if (next.targetPoolCount < activePools.length) {
        return {
          ok: false,
          error:
            'In Live Mainnet mode, active pools cannot be removed by lowering the fleet slider. Use Permanent Decommission (7,200-block unbonding) on an individual pool instead.',
        };
      }
      if (next.targetPoolCount > activePools.length) {
        return {
          ok: false,
          error:
            'In Live Mainnet mode, new pools are never deployed automatically from config updates. Use the confirmed "Deploy Mainnet Pool" button (POST /api/mainnet/create-pool).',
        };
      }
    }

    // M11: Only flip priceFeedStatus to 'manual' when the operator ACTUALLY changed referenceMlUsdPrice
    if (
      raw.referenceMlUsdPrice !== undefined &&
      Math.abs(next.referenceMlUsdPrice - this.state.rewardStrategy.baseMlUsdPrice) > 1e-6
    ) {
      this.state.rewardStrategy.baseMlUsdPrice = Number(
        Math.max(0.0001, next.referenceMlUsdPrice).toFixed(6)
      );
      this.state.rewardStrategy.priceFeedStatus = 'manual';
      this.state.rewardStrategy.priceFeedSourceLabel = 'Manual ML/USD reference price';
      this.state.rewardStrategy.lastPriceUpdatedAt = new Date().toISOString();
    }

    this.state.globalConfig = next;

    if (
      raw.defaultOversaturationThresholdPct !== undefined ||
      validatedHoldPolicy !== undefined
    ) {
      const nowMs = Date.now();
      for (const pool of this.state.pools) {
        if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
          if (raw.defaultOversaturationThresholdPct !== undefined) {
            pool.oversaturationThresholdPct = next.defaultOversaturationThresholdPct;
          }
          if (validatedHoldPolicy !== undefined) {
            pool.holdPolicy = validatedHoldPolicy;
            if (pool.state === 'OVERSATURATED_HOLD') {
              pool.holdRemainingSeconds =
                validatedHoldPolicy.type === 'days'
                  ? validatedHoldPolicy.days * 86_400
                  : null;
              pool.oversaturationDeadlineMs =
                validatedHoldPolicy.type === 'days'
                  ? nowMs + validatedHoldPolicy.days * 86_400_000
                  : null;
            }
          }
        }
      }
      this.userDataStore.saveMainnetPools(this.state.pools);
    }

    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return { ok: true };
  }

  public async applyOptimalPreset(): Promise<void> {
    const opt = this.state.benchmark.recommendedOptimal;
    await this.updateGlobalConfig({
      defaultCostPerBlockMl: opt.costPerBlockMl,
      defaultMarginRatioPct: opt.marginRatioPct,
      defaultSelfDelegationMl: opt.selfDelegationMl,
      defaultOversaturationThresholdPct: opt.oversaturationThresholdPct,
      defaultHoldPolicy: { type: 'days', days: opt.holdDays },
    });
    // Also apply threshold & hold policy to existing active pools (note: cost/margin are immutable once created on-chain)
    for (const pool of this.state.pools) {
      if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
        pool.oversaturationThresholdPct = opt.oversaturationThresholdPct;
        pool.holdPolicy = { type: 'days', days: opt.holdDays };
      }
    }
    this.appendLog(
      'lifecycle',
      'Applied Recommended Optimal Preset across orchestrator',
      `Cost/Block: ${opt.costPerBlockMl} ML · Margin: ${opt.marginRatioPct}% · Self-Delegation: ${opt.selfDelegationMl} ML · Oversaturation: ${opt.oversaturationThresholdPct}% (${opt.holdDays}-day hold). Note: existing pools keep on-chain cost/margin until recreated.`,
      'success'
    );
  }

  public async applyFairMarketPreset(): Promise<void> {
    const fm = this.state.benchmark.fairMarket;
    await this.updateGlobalConfig({
      defaultCostPerBlockMl: fm.medianCostPerBlockMl,
      defaultMarginRatioPct: fm.medianMarginRatioPct,
      defaultSelfDelegationMl: 100,
      defaultOversaturationThresholdPct: 100,
      defaultHoldPolicy: { type: 'days', days: 7 },
    });
    for (const pool of this.state.pools) {
      if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
        pool.oversaturationThresholdPct = 100;
        pool.holdPolicy = { type: 'days', days: 7 };
      }
    }
    this.appendLog(
      'lifecycle',
      'Applied Fair Market Preset across orchestrator',
      `Cost/Block: ${fm.medianCostPerBlockMl} ML · Margin: ${fm.medianMarginRatioPct}% · Oversaturation: 100% (7-day hold). Matches Mintlayer Mainnet median pool settings.`,
      'info'
    );
  }

  public async refreshLiveMlPrice(
    logResult = false,
    opts?: { forceOverrideManual?: boolean }
  ): Promise<void> {
    const rs = this.state.rewardStrategy;
    // M11: Never clobber an operator's persisted manual ML/USD reference price on automatic boot/background refreshes
    if (!logResult && !opts?.forceOverrideManual && rs.priceFeedStatus === 'manual') {
      return;
    }
    const probe = await probeLiveMlUsdPrice();
    if (probe.connected && probe.priceUsd !== null) {
      rs.baseMlUsdPrice = probe.priceUsd;
      rs.priceFeedStatus = 'live';
      rs.priceFeedSourceLabel = probe.sourceLabel;
      rs.lastPriceUpdatedAt = new Date().toISOString();
      this.syncPriceAndAdaptiveThresholds();
      this.recomputeDerivedState();
      if (logResult) {
        this.appendLog(
          'lifecycle',
          `Live ML price refreshed: $${probe.priceUsd.toFixed(4)} USD`,
          rs.autoAdjustWithPrice
            ? `Auto-adjusted USD-anchored thresholds (Harvest: ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} · Launch: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()}).`
            : 'Auto-Adjust with ML Price is OFF — existing ML threshold values kept unchanged.',
          'success'
        );
      }
    } else {
      if (rs.priceFeedStatus !== 'manual') {
        rs.priceFeedStatus = 'cached_fallback';
      }
      rs.priceFeedSourceLabel = probe.sourceLabel;
      this.syncPriceAndAdaptiveThresholds();
      this.recomputeDerivedState();
      if (logResult) {
        this.appendLog(
          'lifecycle',
          `Live ML price feed unavailable — safely using cached $${rs.baseMlUsdPrice.toFixed(4)} USD`,
          'You can type any manual ML/USD price at any time without interrupting your pools.',
          'warning'
        );
      }
    }
  }

  public updateRewardStrategy(partial: {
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
    confirmAutoLaunch?: boolean;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    autoFillTargetSaturationPct?: number;
    autoFillPoolSelection?: AutoFillPoolSelection;
    autoFillTargetPoolId?: string | null;
    autoFillMinBatchMl?: number;
    autoTrimExcessSelfDelegationEnabled?: boolean;
    autoTrimThresholdMl?: number;
  }): { ok: boolean; error?: string; statusCode?: number } {
    const rs = this.state.rewardStrategy;
    const prevMode = rs.mode;
    const minFloor = this.getMinLaunchThresholdMl();

    const changedSummaryParts: string[] = [];

    const MAX_REWARD_ML_BOUND = MAINNET_FINAL_SUPPLY_ML;
    const MAX_REWARD_USD_BOUND = 1_000_000_000;
    const parseStrictNumber = (val: unknown): number | null => {
      if (typeof val !== 'number' || !Number.isFinite(val)) return null;
      return val;
    };

    // Atomic pre-validation pass: validate ALL fields before mutating any property on rs.
    if (
      partial.mode !== undefined &&
      partial.mode !== 'sweep_to_wallet' &&
      partial.mode !== 'hold_and_accumulate' &&
      partial.mode !== 'auto_fill_pools'
    ) {
      return {
        ok: false,
        statusCode: 400,
        error:
          'Invalid reward strategy mode. Allowed: "sweep_to_wallet", "hold_and_accumulate", or "auto_fill_pools".',
      };
    }

    if (partial.baseMlUsdPrice !== undefined) {
      const p = parseStrictNumber(partial.baseMlUsdPrice);
      if (p === null || p < 0.0001 || p > 1_000_000) {
        return {
          ok: false,
          statusCode: 400,
          error: 'baseMlUsdPrice must be a finite number between 0.0001 and 1,000,000.',
        };
      }
    }

    if (partial.maxPoolCap !== undefined) {
      const cap = parseStrictNumber(partial.maxPoolCap);
      if (cap === null) {
        return { ok: false, statusCode: 400, error: 'maxPoolCap must be a finite number.' };
      }
    }

    if (partial.sweepThresholdMl !== undefined) {
      const sweepThr = parseStrictNumber(partial.sweepThresholdMl);
      if (sweepThr === null || sweepThr < 0.5 || sweepThr > MAX_REWARD_ML_BOUND) {
        return {
          ok: false,
          statusCode: 400,
          error: `sweepThresholdMl must be a finite number between 0.5 and ${MAX_REWARD_ML_BOUND.toLocaleString()} ML.`,
        };
      }
    }

    if (partial.harvestPreset === undefined || partial.harvestPreset === 'custom') {
      if (partial.harvestThresholdUsd !== undefined) {
        const rawUsd = parseStrictNumber(partial.harvestThresholdUsd);
        if (rawUsd === null || rawUsd < 0.01 || rawUsd > MAX_REWARD_USD_BOUND) {
          return {
            ok: false,
            statusCode: 400,
            error: `harvestThresholdUsd must be a finite number between 0.01 and ${MAX_REWARD_USD_BOUND.toLocaleString()} USD.`,
          };
        }
      } else if (partial.harvestThresholdMl !== undefined) {
        const rawMl = parseStrictNumber(partial.harvestThresholdMl);
        if (rawMl === null || rawMl < 1 || rawMl > MAX_REWARD_ML_BOUND) {
          return {
            ok: false,
            statusCode: 400,
            error: `harvestThresholdMl must be a finite number between 1 and ${MAX_REWARD_ML_BOUND.toLocaleString()} ML.`,
          };
        }
      }
    }

    if (partial.launchPreset === undefined || partial.launchPreset === 'custom') {
      if (partial.launchSelfDelegationMl !== undefined) {
        const rawSelf = parseStrictNumber(partial.launchSelfDelegationMl);
        if (rawSelf === null || rawSelf < 0 || rawSelf > MAX_REWARD_ML_BOUND - minFloor) {
          return {
            ok: false,
            statusCode: 400,
            error: `launchSelfDelegationMl must be a finite number between 0 and ${(MAX_REWARD_ML_BOUND - minFloor).toLocaleString()} ML.`,
          };
        }
      } else if (partial.customLaunchThresholdUsd !== undefined) {
        const rawUsd = parseStrictNumber(partial.customLaunchThresholdUsd);
        if (rawUsd === null || rawUsd < 0.01 || rawUsd > MAX_REWARD_USD_BOUND) {
          return {
            ok: false,
            statusCode: 400,
            error: `customLaunchThresholdUsd must be a finite number between 0.01 and ${MAX_REWARD_USD_BOUND.toLocaleString()} USD.`,
          };
        }
      } else if (partial.customLaunchThresholdMl !== undefined) {
        const rawTotal = parseStrictNumber(partial.customLaunchThresholdMl);
        if (rawTotal === null || rawTotal < 0 || rawTotal > MAX_REWARD_ML_BOUND) {
          return {
            ok: false,
            statusCode: 400,
            error: `customLaunchThresholdMl must be a finite number up to ${MAX_REWARD_ML_BOUND.toLocaleString()} ML.`,
          };
        }
      }
    }

    if (partial.confirmAutoLaunch !== undefined && typeof partial.confirmAutoLaunch !== 'boolean') {
      return {
        ok: false,
        statusCode: 400,
        error: 'confirmAutoLaunch must be a boolean.',
      };
    }

    if (
      partial.launchBehavior !== undefined &&
      partial.launchBehavior !== 'auto_launch' &&
      partial.launchBehavior !== 'manual_hold'
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: 'Invalid launchBehavior. Allowed: "auto_launch" or "manual_hold".',
      };
    }

    const effectiveMode = partial.mode ?? rs.mode;
    if (partial.launchBehavior === 'auto_launch') {
      if (partial.confirmAutoLaunch !== true) {
        return {
          ok: false,
          statusCode: 400,
          error:
            'Explicit Mainnet confirmation (confirmAutoLaunch: true) is required before enabling Auto-Launch New Pools.',
        };
      }
      if (effectiveMode === 'sweep_to_wallet') {
        return {
          ok: false,
          statusCode: 400,
          error:
            'Auto-Launch New Pools cannot be enabled while in Sweep to Main Wallet mode. Switch to Compound & Grow Fleet first.',
        };
      }
      const coldAddr = (this.state.vault.coldDecommissionAddress || '').trim();
      const mainAddr = (this.state.vault.mainWalletDepositAddress || '').trim();
      const coldCheck = validateMintlayerAddress(coldAddr, ['mtc']);
      if (!coldCheck.valid) {
        return {
          ok: false,
          statusCode: 400,
          error: `Configure a valid external Cold Decommission Address (mtc1...) before enabling Auto-Launch New Pools: ${coldCheck.error}`,
        };
      }
      if (mainAddr && coldAddr.toLowerCase() === mainAddr.toLowerCase()) {
        return {
          ok: false,
          statusCode: 400,
          error:
            'Cold Decommission Address must be distinct from your Main Wallet Deposit Address before enabling Auto-Launch New Pools.',
        };
      }
      if (this.mainnetAutopilotService.hasActivePoolCreateTimeout()) {
        const remSec = this.mainnetAutopilotService.getPoolCreateTimeoutRemainingSec() ?? 0;
        return {
          ok: false,
          statusCode: 409,
          error: `Cannot re-enable Auto-Launch while an ambiguous staking_create_pool RPC timeout hold-off is active (${remSec}s remaining). Sync your wallet and inspect Active Staking Pools first.`,
        };
      }
    }

    if (partial.autoFillTargetSaturationPct !== undefined) {
      const sat = parseStrictNumber(partial.autoFillTargetSaturationPct);
      if (
        sat === null ||
        sat < AUTO_FILL_MIN_TARGET_SATURATION_PCT ||
        sat > AUTO_FILL_MAX_TARGET_SATURATION_PCT
      ) {
        return {
          ok: false,
          statusCode: 400,
          error: `autoFillTargetSaturationPct must be a finite number between ${AUTO_FILL_MIN_TARGET_SATURATION_PCT} and ${AUTO_FILL_MAX_TARGET_SATURATION_PCT}%.`,
        };
      }
    }

    if (partial.autoFillMinBatchMl !== undefined) {
      const batch = parseStrictNumber(partial.autoFillMinBatchMl);
      if (batch === null || batch < 1 || batch > AUTO_FILL_MAX_MIN_BATCH_ML) {
        return {
          ok: false,
          statusCode: 400,
          error: `autoFillMinBatchMl must be a finite number between 1 and ${AUTO_FILL_MAX_MIN_BATCH_ML.toLocaleString()} ML.`,
        };
      }
    }

    let validatedAutoFillTargetPool: StakingPool | null | undefined = undefined;
    if (partial.autoFillTargetPoolId !== undefined) {
      if (partial.autoFillTargetPoolId === null || partial.autoFillTargetPoolId === '') {
        validatedAutoFillTargetPool = null;
      } else {
        if (
          typeof partial.autoFillTargetPoolId !== 'string' ||
          partial.autoFillTargetPoolId.trim().length > 128 ||
          /[\x00-\x1f\x7f]/.test(partial.autoFillTargetPoolId)
        ) {
          return { ok: false, statusCode: 400, error: 'Invalid autoFillTargetPoolId.' };
        }
        const cleanId = partial.autoFillTargetPoolId.trim();
        const matchedPool = this.state.pools.find(
          (p) => p.id === cleanId || p.poolAddress === cleanId
        );
        if (!matchedPool) {
          return {
            ok: false,
            statusCode: 400,
            error: `Selected Auto-Fill pool "${cleanId}" was not found in your active fleet.`,
          };
        }
        if (
          matchedPool.state === 'DECOMMISSIONING' ||
          matchedPool.state === 'UNBONDING_LOCK' ||
          matchedPool.state === 'SWEPT_COMPLETE'
        ) {
          return {
            ok: false,
            statusCode: 400,
            error: `Cannot select ${matchedPool.label} for Auto-Fill because it is ${matchedPool.state.replace(/_/g, ' ')}.`,
          };
        }
        validatedAutoFillTargetPool = matchedPool;
      }
    }

    if (
      partial.autoFillPoolSelection !== undefined &&
      partial.autoFillPoolSelection !== 'lowest_saturation' &&
      partial.autoFillPoolSelection !== 'selected_pool'
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: 'autoFillPoolSelection must be "lowest_saturation" or "selected_pool".',
      };
    }

    if (
      partial.autoTrimExcessSelfDelegationEnabled !== undefined &&
      typeof partial.autoTrimExcessSelfDelegationEnabled !== 'boolean'
    ) {
      return {
        ok: false,
        statusCode: 400,
        error: 'autoTrimExcessSelfDelegationEnabled must be a boolean.',
      };
    }

    if (partial.autoTrimExcessSelfDelegationEnabled === true && effectiveMode === 'sweep_to_wallet') {
      return {
        ok: false,
        statusCode: 400,
        error:
          'Auto-Trim Excess Self-Delegation requires Compound & Grow Fleet mode (Hold & Accumulate or Auto-Fill Existing Pools) so trimmed ML routes to your PC Staging Wallet.',
      };
    }

    if (partial.autoTrimThresholdMl !== undefined) {
      const trimThr = parseStrictNumber(partial.autoTrimThresholdMl);
      if (
        trimThr === null ||
        trimThr < AUTO_TRIM_MIN_THRESHOLD_ML ||
        trimThr > AUTO_TRIM_MAX_THRESHOLD_ML
      ) {
        return {
          ok: false,
          statusCode: 400,
          error: `autoTrimThresholdMl must be a finite number between ${AUTO_TRIM_MIN_THRESHOLD_ML} and ${AUTO_TRIM_MAX_THRESHOLD_ML.toLocaleString()} ML.`,
        };
      }
    }

    // All validations succeeded — apply mutations atomically.
    rs.minLaunchThresholdMl = minFloor;

    // 1. Price & Auto-Adjust Controls FIRST so subsequent ML/USD conversions use the updated effective price
    if (partial.baseMlUsdPrice !== undefined) {
      const p = partial.baseMlUsdPrice;
      rs.baseMlUsdPrice = Number(p.toFixed(6));
      rs.priceFeedStatus = 'manual';
      rs.priceFeedSourceLabel = `Manual ML price ($${rs.baseMlUsdPrice.toFixed(4)} USD)`;
      rs.lastPriceUpdatedAt = new Date().toISOString();
      changedSummaryParts.push(`Base ML price: $${rs.baseMlUsdPrice.toFixed(4)}`);
    }

    if (partial.autoAdjustWithPrice !== undefined) {
      rs.autoAdjustWithPrice = Boolean(partial.autoAdjustWithPrice);
      changedSummaryParts.push(
        `Auto-Adjust with Price: ${rs.autoAdjustWithPrice ? 'ON' : 'OFF'}`
      );
    }

    // Recompute effective price & adaptive presets right away
    this.syncPriceAndAdaptiveThresholds();
    const effectivePrice = rs.effectiveMlUsdPrice;

    // 2. Pool Cap & Sweep Threshold
    if (partial.maxPoolCap !== undefined) {
      rs.maxPoolCap = Math.max(
        1,
        Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(partial.maxPoolCap))
      );
      changedSummaryParts.push(`Cap: ${rs.maxPoolCap} pools`);
    }
    if (partial.sweepThresholdMl !== undefined) {
      rs.sweepThresholdMl = partial.sweepThresholdMl;
      changedSummaryParts.push(`Sweep threshold: ${rs.sweepThresholdMl} ${this.unitLabel()}`);
    }

    // 3. Minimum Harvest Threshold (Preset or Coupled ML / USD with finite bounds)
    if (partial.harvestPreset !== undefined && partial.harvestPreset !== 'custom') {
      rs.harvestPreset = partial.harvestPreset;
      rs.harvestCustomUsdAnchor = null;
      if (partial.harvestPreset === 'frequent_25_usd') {
        rs.harvestThresholdMl = rs.adaptivePresets.harvestFrequentMl;
      } else if (partial.harvestPreset === 'balanced_100_usd') {
        rs.harvestThresholdMl = rs.adaptivePresets.harvestBalancedMl;
      } else if (partial.harvestPreset === 'batch_500_usd') {
        rs.harvestThresholdMl = rs.adaptivePresets.harvestBatchSaverMl;
      }
      changedSummaryParts.push(
        `Harvest preset: ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} (~$${(rs.harvestThresholdMl * effectivePrice).toFixed(0)})`
      );
    } else if (partial.harvestThresholdUsd !== undefined) {
      const usdVal = Math.max(0.01, partial.harvestThresholdUsd);
      rs.harvestPreset = 'custom';
      rs.harvestCustomUsdAnchor = Number(usdVal.toFixed(2));
      rs.harvestThresholdMl = Math.min(MAX_REWARD_ML_BOUND, this.mlFromUsd(usdVal, effectivePrice, 1));
      changedSummaryParts.push(
        `Harvest threshold: ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} ($${usdVal.toLocaleString()})`
      );
    } else if (partial.harvestThresholdMl !== undefined) {
      const mlVal = this.roundCleanMl(partial.harvestThresholdMl, 1);
      rs.harvestPreset = 'custom';
      rs.harvestCustomUsdAnchor = null;
      rs.harvestThresholdMl = mlVal;
      changedSummaryParts.push(`Harvest threshold: ${mlVal.toLocaleString()} ${this.unitLabel()}`);
    }

    // 4. New Pool Launch Threshold (Fixed 40,000 ML pledge + fee buffer + bounded self-delegation)
    if (partial.launchPreset !== undefined && partial.launchPreset !== 'custom') {
      rs.launchPreset = partial.launchPreset;
      rs.launchSelfCustomUsdAnchor = null;
      if (partial.launchPreset === 'fastest_25_usd') {
        rs.launchSelfDelegationMl = rs.adaptivePresets.launchFastestSelfMl;
        rs.customLaunchThresholdMl = rs.adaptivePresets.launchFastestTotalMl;
      } else if (partial.launchPreset === 'balanced_1000_usd') {
        rs.launchSelfDelegationMl = rs.adaptivePresets.launchBalancedSelfMl;
        rs.customLaunchThresholdMl = rs.adaptivePresets.launchBalancedTotalMl;
      } else if (partial.launchPreset === 'peak_match_40k') {
        rs.launchSelfDelegationMl = rs.adaptivePresets.launchPeakMatchSelfMl;
        rs.customLaunchThresholdMl = rs.adaptivePresets.launchPeakMatchTotalMl;
      }
      rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
      changedSummaryParts.push(
        `Launch preset: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()}`
      );
    } else if (partial.launchSelfDelegationMl !== undefined) {
      const selfMl = Math.max(0, this.roundCleanMl(partial.launchSelfDelegationMl, 0));
      rs.launchPreset = 'custom';
      rs.launchSelfCustomUsdAnchor = null;
      rs.launchSelfDelegationMl = selfMl;
      rs.customLaunchThresholdMl = Number((minFloor + selfMl).toFixed(2));
      rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
      changedSummaryParts.push(
        `Launch threshold: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} (${selfMl.toLocaleString()} self)`
      );
    } else if (partial.customLaunchThresholdUsd !== undefined) {
      const targetUsd = Math.max(0.01, partial.customLaunchThresholdUsd);
      const requestedTotalMl = Math.min(
        MAX_REWARD_ML_BOUND,
        this.mlFromUsd(targetUsd, effectivePrice, minFloor)
      );
      const selfMl = Math.max(0, Number((requestedTotalMl - minFloor).toFixed(2)));
      rs.launchPreset = 'custom';
      rs.launchSelfDelegationMl = selfMl;
      rs.launchSelfCustomUsdAnchor = Number((selfMl * effectivePrice).toFixed(2));
      rs.customLaunchThresholdMl = Number((minFloor + selfMl).toFixed(2));
      rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
      changedSummaryParts.push(
        `Launch threshold: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} ($${(rs.customLaunchThresholdMl * effectivePrice).toLocaleString(undefined, { maximumFractionDigits: 2 })})`
      );
    } else if (partial.customLaunchThresholdMl !== undefined) {
      const totalMl = Math.max(minFloor, this.roundCleanMl(partial.customLaunchThresholdMl, minFloor));
      const selfMl = Math.max(0, Number((totalMl - minFloor).toFixed(2)));
      rs.launchPreset = 'custom';
      rs.launchSelfCustomUsdAnchor = null;
      rs.launchSelfDelegationMl = selfMl;
      rs.customLaunchThresholdMl = totalMl;
      rs.nextPoolRequiredMl = totalMl;
      changedSummaryParts.push(
        `Launch threshold: ${totalMl.toLocaleString()} ${this.unitLabel()} (${selfMl.toLocaleString()} self)`
      );
    }

    // 5. Launch Behavior Toggle (Explicit Mainnet opt-in required for auto_launch)
    let autoLaunchConfirmedInCall = false;
    if (partial.launchBehavior === 'auto_launch') {
      rs.launchBehavior = 'auto_launch';
      rs.autoLaunchConfirmedAt = new Date().toISOString();
      rs.autoLaunchPausedReason = null;
      this.mainnetAutopilotService.resetAutoLaunchRuntimeState();
      this.mainnetAutopilotService.resetManualHoldNotified();
      changedSummaryParts.push('Launch mode: Auto-Launch New Pools (Confirmed)');
      autoLaunchConfirmedInCall = true;
    } else if (partial.launchBehavior === 'manual_hold') {
      rs.launchBehavior = 'manual_hold';
      rs.autoLaunchConfirmedAt = null;
      rs.autoLaunchPausedReason = null;
      this.mainnetAutopilotService.resetAutoLaunchRuntimeState();
      this.mainnetAutopilotService.resetManualHoldNotified();
      changedSummaryParts.push('Launch mode: Notify & Hold (Manual Go)');
    }

    // 6. Auto-Fill Existing Pools Settings
    if (partial.autoFillTargetSaturationPct !== undefined) {
      rs.autoFillTargetSaturationPct = Math.round(partial.autoFillTargetSaturationPct * 10) / 10;
      changedSummaryParts.push(
        `Auto-Fill cap: ${rs.autoFillTargetSaturationPct}% (~${computeAutoFillCapMlForPool(rs.autoFillTargetSaturationPct).toLocaleString()} ML)`
      );
    }

    if (partial.autoFillMinBatchMl !== undefined) {
      rs.autoFillMinBatchMl = Math.min(
        AUTO_FILL_MAX_MIN_BATCH_ML,
        this.roundCleanMl(partial.autoFillMinBatchMl, 1)
      );
      changedSummaryParts.push(`Auto-Fill min batch: ${rs.autoFillMinBatchMl.toLocaleString()} ML`);
    }

    if (partial.autoFillPoolSelection !== undefined) {
      rs.autoFillPoolSelection = partial.autoFillPoolSelection;
      if (
        partial.autoFillPoolSelection === 'selected_pool' &&
        partial.autoFillTargetPoolId === undefined
      ) {
        const currentTargetKey = (rs.autoFillTargetPoolId || '').trim();
        const existingTarget = currentTargetKey
          ? this.state.pools.find(
              (p) =>
                (p.id === currentTargetKey || p.poolAddress === currentTargetKey) &&
                p.state !== 'DECOMMISSIONING' &&
                p.state !== 'UNBONDING_LOCK' &&
                p.state !== 'SWEPT_COMPLETE'
            )
          : undefined;
        if (!existingTarget) {
          // Prefer lowest-saturation unfilled STAKING_ACTIVE pool so switching to Selected Pool
          // never auto-selects an already-full pool when unfilled pools exist.
          const lowestUnfilled = this.state.pools
            .filter((p) => p.state === 'STAKING_ACTIVE')
            .map((pool) => ({
              pool,
              headroom: computePoolFillHeadroomAtoms(
                pool.totalStakeMl,
                rs.autoFillTargetSaturationPct,
                pool.oversaturationThresholdPct,
                this.mainnetAutopilotService.getQueuedSelfDelegationAtomsForPool(pool)
              ),
            }))
            .filter((entry) => entry.headroom.remainingAtoms >= ATOMS_PER_ML)
            .sort(
              (a, b) =>
                a.pool.saturationPct - b.pool.saturationPct ||
                a.pool.totalStakeMl - b.pool.totalStakeMl ||
                a.pool.createdAt.localeCompare(b.pool.createdAt) ||
                a.pool.id.localeCompare(b.pool.id)
            )[0]?.pool;
          const fallbackActive = this.state.pools.find(
            (p) => p.state === 'STAKING_ACTIVE' || p.state === 'PAUSED_MAINTENANCE'
          );
          const chosenDefault = lowestUnfilled ?? fallbackActive;
          if (chosenDefault) {
            rs.autoFillTargetPoolId = chosenDefault.id;
          }
        }
      }
      changedSummaryParts.push(
        `Auto-Fill target rule: ${partial.autoFillPoolSelection === 'selected_pool' ? 'Selected Pool' : 'Lowest Saturation'}`
      );
    }

    if (validatedAutoFillTargetPool !== undefined) {
      if (validatedAutoFillTargetPool === null) {
        rs.autoFillTargetPoolId = null;
        changedSummaryParts.push('Auto-Fill target pool: Cleared');
      } else {
        rs.autoFillTargetPoolId = validatedAutoFillTargetPool.id;
        changedSummaryParts.push(`Auto-Fill target pool: ${validatedAutoFillTargetPool.label}`);
      }
    }

    // 7. Auto-Trim Excess Self-Delegation Above Cap Settings
    if (partial.autoTrimThresholdMl !== undefined) {
      rs.autoTrimThresholdMl = Math.min(
        AUTO_TRIM_MAX_THRESHOLD_ML,
        this.roundCleanMl(partial.autoTrimThresholdMl, AUTO_TRIM_MIN_THRESHOLD_ML)
      );
      changedSummaryParts.push(
        `Auto-Trim excess threshold: ${rs.autoTrimThresholdMl.toLocaleString()} ML`
      );
    }

    if (partial.autoTrimExcessSelfDelegationEnabled !== undefined) {
      rs.autoTrimExcessSelfDelegationEnabled = partial.autoTrimExcessSelfDelegationEnabled;
      changedSummaryParts.push(
        `Auto-Trim Excess Self-Delegation: ${rs.autoTrimExcessSelfDelegationEnabled ? `ON (>= ${rs.autoTrimThresholdMl.toLocaleString()} ML above ${rs.autoFillTargetSaturationPct}% cap)` : 'OFF'}`
      );
    }

    if (partial.mode !== undefined && partial.mode !== prevMode) {
      const activeCount = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length;
      if (
        partial.mode === 'hold_and_accumulate' &&
        prevMode === 'sweep_to_wallet' &&
        activeCount >= rs.maxPoolCap
      ) {
        rs.maxPoolCap = Math.min(MAX_GLOBAL_FLEET_POOLS, activeCount + 1);
      } else if (partial.mode === 'auto_fill_pools') {
        const previewAf = this.mainnetAutopilotService.evaluateAutoFillStatus();
        if (activeCount >= rs.maxPoolCap && previewAf.phase === 'saturated_at_cap') {
          rs.maxPoolCap = Math.min(MAX_GLOBAL_FLEET_POOLS, activeCount + 1);
        }
      }

      if (
        prevMode === 'auto_fill_pools' &&
        partial.mode === 'hold_and_accumulate' &&
        rs.launchBehavior === 'auto_launch' &&
        !(partial.launchBehavior === 'auto_launch' && partial.confirmAutoLaunch === true)
      ) {
        rs.launchBehavior = 'manual_hold';
        rs.autoLaunchConfirmedAt = null;
        rs.autoLaunchPausedReason =
          'Paused Auto-Launch when Auto-Fill Existing Pools was turned OFF. Re-enable Auto-Launch if you want Autopilot to create new pools without filling existing pools first.';
        this.mainnetAutopilotService.resetAutoLaunchRuntimeState();
        this.appendLog(
          'lifecycle',
          'Auto-Launch paused — Auto-Fill Existing Pools turned OFF',
          rs.autoLaunchPausedReason,
          'warning'
        );
      }

      rs.mode = partial.mode;
      rs.lastStrategySwitchAt = new Date().toISOString();
      rs.autoFallbackReason = null;

      if (partial.mode === 'sweep_to_wallet') {
        const disabledAutoTrim = rs.autoTrimExcessSelfDelegationEnabled;
        rs.pendingUnlockedSweepMl = 0;
        rs.launchBehavior = 'manual_hold';
        rs.autoLaunchConfirmedAt = null;
        rs.autoLaunchPausedReason = null;
        rs.autoTrimExcessSelfDelegationEnabled = false;
        this.mainnetAutopilotService.resetAutoLaunchRuntimeState();
        this.appendLog(
          'lifecycle',
          'Switched to Sweep to Main Wallet ("Take Profit Mode") — existing PC hot wallet balance preserved',
          `Future withdrawable delegation rewards >= ${rs.sweepThresholdMl} ML will sweep directly to ${this.getEffectiveMainWalletForDisplay()}. Existing hot-wallet ML was NOT auto-swept.${disabledAutoTrim ? ' Auto-Trim Excess Self-Delegation was turned OFF.' : ''}`,
          'success'
        );
      } else if (partial.mode === 'auto_fill_pools') {
        rs.pendingUnlockedSweepMl = 0;
        const capMl = computeAutoFillCapMlForPool(rs.autoFillTargetSaturationPct);
        this.appendLog(
          'lifecycle',
          `Switched to Auto-Fill Existing Pools (Target ${rs.autoFillTargetSaturationPct}% / ~${capMl.toLocaleString()} ML cap)`,
          `Unfilled target pool(s) compound rewards in-place with zero 10-day harvest lockup; excess rewards from saturated or non-target pools (>= ${rs.harvestThresholdMl.toLocaleString()} ML) harvest to PC Staging Wallet and confirmed spendable ML (>= ${rs.autoFillMinBatchMl.toLocaleString()} ML batch) auto-stakes via delegation_stake into your ${rs.autoFillPoolSelection === 'selected_pool' ? 'selected pool' : 'lowest-saturation active pool'} until full, then accumulates toward Pool #${rs.nextPoolNumber} (${rs.launchBehavior === 'auto_launch' ? 'Auto-Launch' : 'Notify & Hold'}).`,
          'info'
        );
      } else {
        rs.pendingUnlockedSweepMl = 0;
        this.appendLog(
          'lifecycle',
          `Switched to Hold & Accumulate ("Auto-Grow Fleet Mode") — building up to ${rs.maxPoolCap} pools`,
          `Withdrawable rewards (>= ${rs.harvestThresholdMl.toLocaleString()} ML batch) and deposits now accumulate until ${rs.customLaunchThresholdMl.toLocaleString()} ML is reached (${rs.launchBehavior === 'auto_launch' ? 'Auto-Launch' : 'Notify & Hold'}).`,
          'info'
        );
      }
    } else if (changedSummaryParts.length > 0) {
      this.appendLog(
        'lifecycle',
        `Updated Reward Strategy settings (${changedSummaryParts.join(' · ')})`,
        `Protocol pledge floor: 40,000 ML + ${FEE_BUFFER_PER_POOL_ML} fee · Effective ML price: $${rs.effectiveMlUsdPrice.toFixed(4)} USD. Changes apply immediately without restarting pools.`,
        'info'
      );
    }

    // Avoid kicking the operator out of Auto-Fill into Sweep Mode synchronously while they are
    // interactively selecting a pool or adjusting target saturation % in the Auto-Fill UI.
    if (partial.mode !== undefined || partial.maxPoolCap !== undefined) {
      this.deferAutoFillFallbackUntilMs = 0;
    } else if (
      rs.mode === 'auto_fill_pools' &&
      (partial.autoFillPoolSelection !== undefined ||
        partial.autoFillTargetPoolId !== undefined ||
        partial.autoFillTargetSaturationPct !== undefined)
    ) {
      this.deferAutoFillFallbackUntilMs = this.state.autopilotEnabled
        ? Date.now() + 60_000
        : Number.POSITIVE_INFINITY;
    }

    this.recomputeDerivedState();
    if (autoLaunchConfirmedInCall && rs.launchBehavior === 'auto_launch') {
      this.appendLog(
        'security',
        'Enabled Auto-Launch New Pools (explicit Mainnet confirmation)',
        `Threshold: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} (${rs.launchSelfDelegationMl.toLocaleString()} self-delg) · Max Pool Cap: ${rs.maxPoolCap} · Cold Decommission: ${this.state.vault.coldDecommissionAddress}.`,
        'warning'
      );
    }
    this.persistLocalUserProfile();
    return { ok: true };
  }

  /**
   * Shared hardened Mainnet self-delegation top-up executor (MUST be called inside mainnetTxLock).
   * Enforces pool lifecycle eligibility, wallet unlock, spendable + gas reserve balance,
   * concurrent pending-tx / ambiguous-timeout reconciliation (H9), Bech32m validation,
   * and optional delegation_create -> delegation_stake.
   */
  private async stakeSelfDelegationDeltaUnlocked(
    pool: StakingPool,
    deltaAtoms: bigint,
    opts: {
      source: 'manual_topup' | 'policy_update';
      deferOnNewSlotUnconfirmed: boolean;
    }
  ): Promise<{ ok: boolean; error?: string; txId?: string | null; deferred?: boolean; message?: string }> {
    const epoch = this.modeEpoch;
    if (
      pool.state !== 'STAKING_ACTIVE' &&
      pool.state !== 'PAUSED_MAINTENANCE' &&
      pool.state !== 'OVERSATURATED_HOLD'
    ) {
      return {
        ok: false,
        error: `Cannot top up self-delegation while ${pool.label} is in state ${pool.state.replace(/_/g, ' ')}.`,
      };
    }
    const poolIdCheck = validateMintlayerAddress(pool.poolAddress, ['mpool']);
    if (!poolIdCheck.valid) {
      return {
        ok: false,
        error: `Invalid Pool ID (mpool1...) for self-delegation: ${poolIdCheck.error}`,
      };
    }
    if ((pool.pendingSelfDelegationTargetMl ?? 0) > 0) {
      return {
        ok: false,
        error: `${pool.label} already has a queued self-delegation top-up (+${pool.pendingSelfDelegationTargetMl?.toLocaleString()} ML) awaiting confirmation. Wait for confirmation before topping up again.`,
      };
    }
    if (pool.selfDelegation.pendingHarvestTxId) {
      return {
        ok: false,
        error: `A reward harvest withdrawal for ${pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before topping up self-delegation.`,
      };
    }
    const ambiguousHarvestHoldoffSec =
      this.mainnetAutopilotService.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress);
    if (ambiguousHarvestHoldoffSec !== null) {
      return {
        ok: false,
        error: `Previous delegation_withdraw outcome for ${pool.label} was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousHarvestHoldoffSec}s remaining). Sync your wallet and verify transaction status before topping up self-delegation.`,
      };
    }
    const ambiguousDecommHoldoffSec =
      this.mainnetAutopilotService.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress);
    if (ambiguousDecommHoldoffSec !== null) {
      return {
        ok: false,
        error: `Previous staking_decommission_pool outcome for ${pool.label} was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousDecommHoldoffSec}s remaining). Sync your wallet and verify pool status before topping up self-delegation.`,
      };
    }
    if (
      pool.selfDelegation.pendingUnstakeTxId &&
      pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep'
    ) {
      return {
        ok: false,
        error: `A self-delegation unstake/sweep for ${pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before topping up self-delegation.`,
      };
    }

    const deltaDecimal = atomsToFixedDecimal(deltaAtoms, 6);
    const flooredDeltaAtoms = mlToAtomsFloor(deltaDecimal);
    const deltaMl = Number(deltaDecimal);
    if (flooredDeltaAtoms <= 0n || !Number.isFinite(deltaMl) || deltaMl <= 0) {
      return { ok: false, error: 'Self-delegation top-up amount must be greater than 0 ML.' };
    }

    await this.probeLiveDaemonWallet();
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
      return { ok: false, error: 'Operating mode changed during self-delegation top-up.' };
    }
    const lw = this.state.liveDaemonWallet;
    if (!lw.daemonReachable || !lw.walletOpen) {
      return {
        ok: false,
        error: 'Local wallet-rpc-daemon is unreachable or no hot wallet is open.',
      };
    }
    if (this.walletLockState !== 'unlocked' || lw.walletLocked) {
      return {
        ok: false,
        error: `Hot staking wallet lock state is "${this.walletLockState}". Unlock wallet-rpc-daemon before staking self-delegation.`,
      };
    }

    const gasReserveAtoms = mlToAtomsFloor(MANUAL_TOPUP_GAS_RESERVE_ML);
    let otherQueuedAtoms = this.mainnetAutopilotService.getAmbiguousPendingSelfDelegationAtomsExcludingPool(
      pool.poolAddress
    );
    for (const p of this.state.pools) {
      if (p.id !== pool.id && p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0) {
        otherQueuedAtoms += mlToAtomsFloor(p.pendingSelfDelegationTargetMl ?? 0);
      }
    }
    const spendableAtoms =
      this.confirmedSpendableAtoms > 0n
        ? this.confirmedSpendableAtoms
        : mlToAtomsFloor(lw.confirmedSpendableMl);
    const requiredAtoms = flooredDeltaAtoms + gasReserveAtoms + otherQueuedAtoms;
    if (spendableAtoms < requiredAtoms) {
      const maxSafeAtoms =
        spendableAtoms > gasReserveAtoms + otherQueuedAtoms
          ? spendableAtoms - gasReserveAtoms - otherQueuedAtoms
          : 0n;
      return {
        ok: false,
        error: `Insufficient confirmed spendable balance (${atomsToFixedDecimal(spendableAtoms, 6)} ML). Keep at least ${MANUAL_TOPUP_GAS_RESERVE_ML} ML for transaction fees${otherQueuedAtoms > 0n ? ` plus ${atomsToFixedDecimal(otherQueuedAtoms, 6)} ML reserved for pending stakes` : ''} (max safe top-up: ${atomsToFixedDecimal(maxSafeAtoms, 6)} ML).`,
      };
    }

    // H9: Query live delegation_list_ids BEFORE delegation_create/delegation_stake so we
    // reuse any existing on-chain delegation slot AND capture real live balance (including rewards!)
    // as baselineBalanceAtoms so pre-existing rewards are NEVER mistaken for a confirmed top-up.
    let delegationId = pool.selfDelegation.delegationId;
    let baselineAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    let liveDelgAtoms = baselineAtoms + mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl));
    const liveDelgsRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
      account: 0,
    });
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
      return { ok: false, error: 'Operating mode changed during self-delegation top-up.' };
    }
    if (liveDelgsRpc.ok && Array.isArray(liveDelgsRpc.result)) {
      for (const item of liveDelgsRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const d = item as Record<string, unknown>;
        const dPool = String(d.pool_id || d.poolId || '').trim();
        const dId = String(d.delegation_id || d.delegationId || '').trim();
        if (!delegationId && dPool === pool.poolAddress && validateMintlayerAddress(dId, ['mdelg']).valid) {
          delegationId = dId;
          pool.selfDelegation.delegationId = dId;
          const existingIds = new Set(pool.allDelegationIds || []);
          existingIds.add(dId);
          pool.allDelegationIds = Array.from(existingIds);
          this.mainnetAutopilotService.clearPendingDelegationCreateTimeout(pool.poolAddress);
        }
        if (delegationId && dId === delegationId) {
          const balObj = d.balance as { decimal?: string } | undefined;
          const rawBal =
            balObj?.decimal ??
            (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
          liveDelgAtoms = mlToAtomsFloor(rawBal);
          break;
        }
      }
    }

    // Reconcile or block on any existing in-flight or timed-out pending delegation_stake for this pool
    const priorPending = this.mainnetAutopilotService.getPendingSelfDelegationTx(pool.poolAddress);
    if (priorPending) {
      if (
        delegationId &&
        priorPending.delegationId === delegationId &&
        liveDelgAtoms >= priorPending.baselineBalanceAtoms + priorPending.targetAtoms
      ) {
        const expectedPrincipalAtoms =
          priorPending.basePrincipalAtoms !== undefined
            ? priorPending.basePrincipalAtoms + priorPending.targetAtoms
            : priorPending.principalAlreadyCredited
              ? mlToAtomsFloor(pool.selfDelegation.stakedMl)
              : mlToAtomsFloor(pool.selfDelegation.stakedMl) + priorPending.targetAtoms;
        const boundedPrincipalAtoms =
          expectedPrincipalAtoms <= liveDelgAtoms ? expectedPrincipalAtoms : liveDelgAtoms;
        pool.selfDelegation.stakedMl = atomsToMlNumberFloor(boundedPrincipalAtoms, 6);
        pool.selfDelegation.enabled = true;
        baselineAtoms = boundedPrincipalAtoms;
        this.mainnetAutopilotService.deletePendingSelfDelegationTx(pool.poolAddress);
        this.recalcPoolMetrics(pool);
        this.persistMainnetPoolsSafe(epoch);
      } else if (priorPending.txId) {
        const txStatus = await this.checkPendingTxStatus(priorPending.txId);
        if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
          return { ok: false, error: 'Operating mode changed during self-delegation top-up.' };
        }
        if (txStatus !== 'not_found') {
          const statusLabel =
            txStatus === 'mempool'
              ? 'in the mempool'
              : txStatus === 'confirmed'
                ? 'awaiting wallet balance sync'
                : 'pending confirmation';
          return {
            ok: false,
            error: `A prior self-delegation stake transaction (${priorPending.txId.slice(0, 12)}…) is still ${statusLabel}. Wait for block confirmation (~2 min) before topping up again.`,
          };
        }
        const currentPending = this.mainnetAutopilotService.getPendingSelfDelegationTx(
          pool.poolAddress
        );
        if (
          currentPending &&
          currentPending.txId === priorPending.txId &&
          this.mainnetAutopilotService.deletePendingSelfDelegationTx(pool.poolAddress)
        ) {
          if (priorPending.principalAlreadyCredited && priorPending.basePrincipalAtoms !== undefined) {
            pool.selfDelegation.stakedMl = atomsToMlNumberFloor(priorPending.basePrincipalAtoms, 6);
            baselineAtoms = priorPending.basePrincipalAtoms;
            this.recalcPoolMetrics(pool);
            this.persistMainnetPoolsSafe(epoch);
          }
          this.rollbackEvictedSelfDelegationStake({
            txHash: priorPending.txId,
            targetAtoms: priorPending.targetAtoms,
            source: priorPending.source,
          });
        }
      } else if (priorPending.ambiguousTimeout) {
        return {
          ok: false,
          error: `A prior delegation_stake on ${pool.label} timed out without a tx_id and has not confirmed yet. Sync your wallet and inspect your on-chain delegation balance before topping up again (prevents double-staking).`,
        };
      }
    }

    let createdNewDelegationSlot = false;
    if (!delegationId) {
      if (this.mainnetAutopilotService.hasPendingDelegationCreateTimeout(pool.poolAddress)) {
        return {
          ok: false,
          error: `Hold-off active on ${pool.label} after a prior delegation_create RPC timeout. Wait for wallet sync to check for any in-flight CreateDelegationId before retrying.`,
        };
      }
      const ownerRes = await this.ensureDaemonDelegationOwnerAddress();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Operating mode changed during self-delegation top-up.' };
      }
      if (!ownerRes.ok || !ownerRes.address) {
        return {
          ok: false,
          error:
            ownerRes.error ||
            'Unable to resolve wallet-rpc-daemon account 0 owner address for delegation_create.',
        };
      }
      const delgCreateRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_create', {
        account: 0,
        address: ownerRes.address,
        pool_id: pool.poolAddress,
        options: {},
      });
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Operating mode changed during self-delegation top-up.' };
      }
      if (!delgCreateRpc.ok) {
        if (isAmbiguousMintlayerRpcResult(delgCreateRpc)) {
          this.mainnetAutopilotService.recordPendingDelegationCreateTimeout(pool.poolAddress);
        }
        return { ok: false, error: delgCreateRpc.error || 'delegation_create failed.' };
      }
      const delgRes = (delgCreateRpc.result ?? {}) as { delegation_id?: string; delegationId?: string };
      delegationId = String(delgRes.delegation_id || delgRes.delegationId || '').trim() || null;
      if (!delegationId || !validateMintlayerAddress(delegationId, ['mdelg']).valid) {
        return { ok: false, error: 'wallet-rpc-daemon did not return a valid mdelg1... delegation_id.' };
      }
      this.mainnetAutopilotService.clearPendingDelegationCreateTimeout(pool.poolAddress);
      pool.selfDelegation.delegationId = delegationId;
      const existingIds = new Set(pool.allDelegationIds || []);
      existingIds.add(delegationId);
      pool.allDelegationIds = Array.from(existingIds);
      liveDelgAtoms = 0n;
      createdNewDelegationSlot = true;
      this.persistMainnetPoolsSafe(epoch);
    } else if (!validateMintlayerAddress(delegationId, ['mdelg']).valid) {
      return {
        ok: false,
        error: `Stored self-delegation ID (${delegationId}) failed strict mdelg1... Bech32m validation.`,
      };
    }

    const stakeRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_stake', {
      account: 0,
      amount: { decimal: deltaDecimal },
      delegation_id: delegationId,
      options: {},
    });
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
      return { ok: false, error: 'Operating mode changed during self-delegation top-up.' };
    }
    if (!stakeRpc.ok) {
      const errText = stakeRpc.error || 'Local wallet-rpc-daemon rejected delegation_stake.';
      const isTimeout = isAmbiguousMintlayerRpcResult(stakeRpc);
      if (isTimeout) {
        this.mainnetAutopilotService.setPendingSelfDelegationTx(pool.poolAddress, {
          delegationId,
          txId: null,
          baselineBalanceAtoms: liveDelgAtoms,
          basePrincipalAtoms: baselineAtoms,
          targetAtoms: flooredDeltaAtoms,
          dispatchedAtMs: Date.now(),
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
          source: opts.source,
        });
        if (opts.source === 'policy_update') {
          pool.pendingSelfDelegationTargetMl = deltaMl;
        }
        this.persistMainnetPoolsSafe(epoch);
        return {
          ok: false,
          error: `Delegation slot ${delegationId} saved; delegation_stake (${deltaDecimal} ML) timed out — paused to prevent double-staking until balance reconciles: ${errText}`,
        };
      }
      const isWalletLockErr = /locked|decrypt|passphrase/i.test(errText);
      const isInsufficientFundsErr = /insufficient|not enough|balance/i.test(errText);
      if (isWalletLockErr) {
        this.setWalletLockState('locked');
        lw.encryptionEnabled = true;
      }
      if (
        createdNewDelegationSlot &&
        opts.deferOnNewSlotUnconfirmed &&
        !isWalletLockErr &&
        !isInsufficientFundsErr
      ) {
        pool.pendingSelfDelegationTargetMl = deltaMl;
        this.persistMainnetPoolsSafe(epoch);
        this.recomputeDerivedState();
        this.appendLog(
          'rpc',
          `Created self-delegation slot for ${pool.label} — queued +${deltaMl.toLocaleString()} ML stake`,
          `Delegation ID ${delegationId} created on Mainnet; staking +${deltaDecimal} ML will complete automatically once confirmed in the next block (~2 min).`,
          'info',
          'delegation_create',
          pool.id
        );
        return {
          ok: true,
          deferred: true,
          txId: null,
          message: `Created self-delegation slot ${delegationId}; staking +${deltaDecimal} ML is queued and will complete automatically on the next block (~2 min).`,
        };
      }
      if (opts.source === 'policy_update') {
        pool.pendingSelfDelegationTargetMl = deltaMl;
        this.persistMainnetPoolsSafe(epoch);
        return {
          ok: false,
          error: `Delegation slot ${delegationId} saved; delegation_stake (${deltaDecimal} ML) deferred until confirmation: ${errText}`,
        };
      }
      this.appendLog(
        'rpc',
        `Manual self-delegation top-up failed for ${pool.label}`,
        errText,
        'warning',
        'delegation_stake',
        pool.id
      );
      return {
        ok: false,
        error: createdNewDelegationSlot
          ? `Created self-delegation slot ${delegationId}, but delegation_stake failed: ${errText}`
          : errText,
      };
    }

    const stakeTxId =
      String((stakeRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || null;
    this.mainnetAutopilotService.setPendingSelfDelegationTx(pool.poolAddress, {
      delegationId,
      txId: stakeTxId,
      baselineBalanceAtoms: liveDelgAtoms,
      basePrincipalAtoms: baselineAtoms,
      targetAtoms: flooredDeltaAtoms,
      dispatchedAtMs: Date.now(),
      ambiguousTimeout: false,
      principalAlreadyCredited: true,
      source: opts.source,
    });
    pool.selfDelegation.delegationId = delegationId;
    pool.selfDelegation.enabled = true;
    pool.selfDelegation.stakedMl = atomsToMlNumberFloor(baselineAtoms + flooredDeltaAtoms, 6);
    pool.pendingSelfDelegationTargetMl = null;
    this.mainnetSyncService.deleteIndexerCacheEntry(pool.poolAddress);
    this.recalcPoolMetrics(pool);
    this.persistMainnetPoolsSafe(epoch);
    this.recordTaxEvent(
      'delegation_stake',
      pool.label,
      deltaMl,
      await this.resolveActualMainnetTxFeeMl(stakeRpc.result, stakeTxId),
      delegationId,
      opts.source === 'manual_topup'
        ? `Manual Live Mainnet self-delegation top-up (+${deltaDecimal} ML -> ${delegationId})`
        : `Live Mainnet self-delegation stake (${deltaDecimal} ML -> ${delegationId})`,
      stakeTxId || ''
    );
    this.appendLog(
      'rpc',
      `Topped up ${pool.label} self-delegation by +${deltaMl.toLocaleString()} ML (${formatSaturationPct(pool.saturationPct)} sat.)`,
      `Executed delegation_stake (${delegationId}) via local wallet-rpc-daemon${stakeTxId ? ` (tx ${stakeTxId})` : ''}.`,
      'success',
      'delegation_stake',
      pool.id
    );
    await this.probeLiveDaemonWallet();
    this.recomputeDerivedState();
    return { ok: true, txId: stakeTxId };
  }

  /**
   * Explicit, operator-confirmed manual self-delegation top-up (POST /api/pools/:poolId/top-up-self-delegation).
   * Takes an exact additive `amountMl` so background principal reconciliations can never shift the stake size.
   */
  public async topUpPoolSelfDelegation(
    poolId: string,
    amountMl: number
  ): Promise<{
    ok: boolean;
    error?: string;
    txId?: string | null;
    deferred?: boolean;
    message?: string;
    state: OrchestratorState;
  }> {
    if (
      typeof amountMl !== 'number' ||
      !Number.isFinite(amountMl) ||
      amountMl < 1 ||
      amountMl > MAINNET_FINAL_SUPPLY_ML
    ) {
      return {
        ok: false,
        error: `Top-up amount must be a finite number between 1 and ${MAINNET_FINAL_SUPPLY_ML.toLocaleString()} ML.`,
        state: this.getState(),
      };
    }
    const cleanKey = String(poolId || '').trim();
    const deltaAtoms = mlToAtomsFloor(amountMl);
    if (deltaAtoms < ATOMS_PER_ML) {
      return {
        ok: false,
        error: 'Top-up amount must be at least 1 ML.',
        state: this.getState(),
      };
    }

    const res = await this.withMainnetTxLock(async () => {
      const pool = this.state.pools.find((p) => p.id === cleanKey || p.poolAddress === cleanKey);
      if (!pool) {
        return { ok: false, error: 'Pool not found.' };
      }
      return this.stakeSelfDelegationDeltaUnlocked(pool, deltaAtoms, {
        source: 'manual_topup',
        deferOnNewSlotUnconfirmed: true,
      });
    });
    return { ...res, state: this.getState() };
  }

  /**
   * Explicit, operator-confirmed manual self-delegation unstake / post-decommission sweep
   * (POST /api/pools/:poolId/unstake-self-delegation).
   * - Active / paused / oversaturated pools: supports partial (`delegation_withdraw`) or full (`staking_sweep_delegation`)
   *   without decommissioning the pool.
   * - Decommissioned pools (`UNBONDING_LOCK` / `SWEPT_COMPLETE`): supports full sweep (`staking_sweep_delegation`)
   *   to recover remaining unswept self-delegation manually.
   * - Destination strictly restricted to verified Main Wallet or local PC Staging Wallet (no arbitrary addresses).
   */
  public async unstakePoolSelfDelegation(
    poolId: string,
    opts: {
      mode: UnstakeSelfDelegationMode;
      amountMl?: number;
      destination?: UnstakeSelfDelegationDestination;
    }
  ): Promise<{
    ok: boolean;
    error?: string;
    txId?: string | null;
    mode?: UnstakeSelfDelegationMode;
    rpcMethod?: 'delegation_withdraw' | 'staking_sweep_delegation';
    unstakedMl?: number;
    withdrawnPrincipalMl?: number;
    withdrawnRewardsMl?: number;
    destinationAddress?: string;
    state: OrchestratorState;
  }> {
    const mode = opts?.mode;
    if (mode !== 'partial' && mode !== 'full') {
      return {
        ok: false,
        error: 'mode must be "partial" or "full".',
        state: this.getState(),
      };
    }
    const destination: UnstakeSelfDelegationDestination = opts?.destination ?? 'main_wallet';
    if (destination !== 'main_wallet' && destination !== 'staging_wallet') {
      return {
        ok: false,
        error: 'destination must be "main_wallet" or "staging_wallet".',
        state: this.getState(),
      };
    }
    let requestedPartialAtoms = 0n;
    if (mode === 'partial') {
      const amountMl = opts?.amountMl;
      if (
        typeof amountMl !== 'number' ||
        !Number.isFinite(amountMl) ||
        amountMl < 1 ||
        amountMl > MAINNET_FINAL_SUPPLY_ML
      ) {
        return {
          ok: false,
          error: `Partial unstake amount must be a finite number between 1 and ${MAINNET_FINAL_SUPPLY_ML.toLocaleString()} ML.`,
          state: this.getState(),
        };
      }
      const reqDecimal = atomsToFixedDecimal(mlToAtomsFloor(amountMl), 6);
      requestedPartialAtoms = mlToAtomsFloor(reqDecimal);
      if (requestedPartialAtoms < ATOMS_PER_ML) {
        return {
          ok: false,
          error: 'Partial unstake amount must be at least 1 ML (use Full Sweep to sweep smaller balances).',
          state: this.getState(),
        };
      }
    }

    const cleanKey = String(poolId || '').trim();
    const res = await this.withMainnetTxLock(async () => {
      const epoch = this.modeEpoch;
      const pool = this.state.pools.find((p) => p.id === cleanKey || p.poolAddress === cleanKey);
      if (!pool) {
        return { ok: false, error: 'Pool not found.' };
      }

      const isActiveEligible =
        pool.state === 'STAKING_ACTIVE' ||
        pool.state === 'PAUSED_MAINTENANCE' ||
        pool.state === 'OVERSATURATED_HOLD';
      const isDecommissionedEligible =
        pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE';
      if (!isActiveEligible && !isDecommissionedEligible) {
        if (pool.state === 'DECOMMISSIONING') {
          return {
            ok: false,
            error: `Cannot unstake self-delegation while ${pool.label} is in state DECOMMISSIONING — once on-chain decommission confirms, self-delegation sweeps automatically or via the manual Sweep button.`,
          };
        }
        return {
          ok: false,
          error: `Cannot unstake self-delegation while ${pool.label} is in state ${pool.state.replace(/_/g, ' ')}.`,
        };
      }
      if (isDecommissionedEligible && mode === 'partial') {
        return {
          ok: false,
          error: `${pool.label} is already decommissioned — use Full Sweep (mode: "full") to sweep all remaining self-delegation via staking_sweep_delegation.`,
        };
      }

      const poolIdCheck = validateMintlayerAddress(pool.poolAddress, ['mpool']);
      if (!poolIdCheck.valid) {
        return {
          ok: false,
          error: `Invalid Pool ID (mpool1...) for self-delegation unstake: ${poolIdCheck.error}`,
        };
      }

      if (pool.selfDelegation.pendingUnstakeTxId) {
        if (pool.selfDelegation.pendingUnstakeAmbiguousTimeout) {
          return {
            ok: false,
            error: `A prior self-delegation unstake on ${pool.label} timed out without a tx_id and has not reconciled yet. Sync your wallet and verify delegation balance before retrying.`,
          };
        }
        return {
          ok: false,
          error: `A self-delegation unstake/sweep for ${pool.label} is already confirming in the mempool. Wait for block confirmation (~2 min) before submitting another.`,
        };
      }
      if (pool.selfDelegation.pendingHarvestTxId) {
        return {
          ok: false,
          error: `A reward harvest withdrawal for ${pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before unstaking self-delegation.`,
        };
      }
      const ambiguousHarvestHoldoffSec =
        this.mainnetAutopilotService.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress);
      if (ambiguousHarvestHoldoffSec !== null) {
        return {
          ok: false,
          error: `Previous delegation_withdraw outcome for ${pool.label} was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousHarvestHoldoffSec}s remaining). Sync your wallet and verify transaction status before unstaking self-delegation.`,
        };
      }
      const ambiguousDecommHoldoffSec =
        this.mainnetAutopilotService.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress);
      if (ambiguousDecommHoldoffSec !== null) {
        return {
          ok: false,
          error: `Previous staking_decommission_pool outcome for ${pool.label} was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousDecommHoldoffSec}s remaining). Sync your wallet and verify pool status before unstaking self-delegation.`,
        };
      }
      if ((pool.pendingSelfDelegationTargetMl ?? 0) > 0) {
        return {
          ok: false,
          error: `${pool.label} has a queued self-delegation top-up (+${pool.pendingSelfDelegationTargetMl?.toLocaleString()} ML) awaiting confirmation. Wait for confirmation before unstaking.`,
        };
      }
      const pendingStake = this.mainnetAutopilotService.getPendingSelfDelegationTx(pool.poolAddress);
      if (
        pendingStake &&
        (!pendingStake.ambiguousTimeout ||
          Date.now() - pendingStake.dispatchedAtMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS)
      ) {
        return {
          ok: false,
          error: `A self-delegation stake transaction for ${pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before unstaking.`,
        };
      }

      await this.probeLiveDaemonWallet();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Operating mode changed during self-delegation unstake.' };
      }
      const lw = this.state.liveDaemonWallet;
      if (!lw.daemonReachable || !lw.walletOpen) {
        return {
          ok: false,
          error: 'Local wallet-rpc-daemon is unreachable or no hot wallet is open.',
        };
      }
      if (this.walletLockState !== 'unlocked' || lw.walletLocked) {
        return {
          ok: false,
          error: `Hot staking wallet lock state is "${this.walletLockState}". Unlock wallet-rpc-daemon before unstaking self-delegation.`,
        };
      }

      let destAddress = '';
      if (destination === 'main_wallet') {
        destAddress = this.state.vault.mainWalletDepositAddress.trim();
        const destCheck = validateMintlayerAddress(destAddress, ['mtc']);
        if (!destCheck.valid) {
          return {
            ok: false,
            error: `Configure a valid Main Wallet payout address (mtc1...) in Wallets & Custody before unstaking to Main Wallet: ${destCheck.error}`,
          };
        }
      } else {
        destAddress = (lw.primaryDepositAddress || '').trim();
        if (!destAddress) {
          const ownerRes = await this.ensureDaemonDelegationOwnerAddress();
          if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
            return { ok: false, error: 'Operating mode changed during self-delegation unstake.' };
          }
          destAddress = (ownerRes.address || '').trim();
        }
        const destCheck = validateMintlayerAddress(destAddress, ['mtc']);
        if (!destCheck.valid) {
          return {
            ok: false,
            error: `Unable to resolve a valid PC Staging Wallet address (mtc1...) in wallet-rpc-daemon Account 0: ${destCheck.error}`,
          };
        }
      }

      // Query live delegation_list_ids inside lock so we verify authoritative on-chain balance & delegation ID
      const liveDelgsRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
        account: 0,
      });
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Operating mode changed during self-delegation unstake.' };
      }
      if (!liveDelgsRpc.ok || !Array.isArray(liveDelgsRpc.result)) {
        return {
          ok: false,
          error: `Unable to verify live on-chain self-delegation balance via delegation_list_ids: ${liveDelgsRpc.error || 'Local daemon error.'}`,
        };
      }

      const matchingDelgs: Array<{ delegationId: string; balanceAtoms: bigint }> = [];
      for (const item of liveDelgsRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const d = item as Record<string, unknown>;
        const dPool = String(d.pool_id || d.poolId || '').trim();
        const dId = String(d.delegation_id || d.delegationId || '').trim();
        if (dPool !== pool.poolAddress || !validateMintlayerAddress(dId, ['mdelg']).valid) {
          continue;
        }
        const balObj = d.balance as { decimal?: string } | undefined;
        const rawBal =
          balObj?.decimal ??
          (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
        matchingDelgs.push({ delegationId: dId, balanceAtoms: mlToAtomsFloor(rawBal) });
      }

      const preferredId = pool.selfDelegation.delegationId;
      const chosenDelg =
        matchingDelgs.find((d) => d.delegationId === preferredId && d.balanceAtoms > 0n) ??
        matchingDelgs
          .filter((d) => d.balanceAtoms > 0n)
          .sort((a, b) =>
            b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
          )[0];

      if (!chosenDelg || chosenDelg.balanceAtoms <= 0n) {
        if (
          pool.selfDelegation.stakedMl > 0 ||
          pool.selfDelegation.pendingRewardsMl > 0 ||
          pool.selfDelegation.enabled
        ) {
          pool.selfDelegation.stakedMl = 0;
          pool.selfDelegation.pendingRewardsMl = 0;
          pool.selfDelegation.enabled = false;
          this.recalcPoolMetrics(pool);
          this.persistMainnetPoolsSafe(epoch);
          this.recomputeDerivedState();
        }
        this.coldDecommissionService.clearDeferredSweepTracking(pool.poolAddress);
        return {
          ok: false,
          error: `No confirmed on-chain self-delegation balance remains on ${pool.label}.`,
        };
      }

      const delegationId = chosenDelg.delegationId;
      const liveDelgAtoms = chosenDelg.balanceAtoms;
      const switchedSlot = Boolean(preferredId) && delegationId !== preferredId;
      const totalLiveOwnAtoms = matchingDelgs.reduce((sum, d) => sum + d.balanceAtoms, 0n);
      const secondaryLiveAtoms =
        totalLiveOwnAtoms > liveDelgAtoms ? totalLiveOwnAtoms - liveDelgAtoms : 0n;
      const secondaryLiveMl =
        secondaryLiveAtoms > 0n ? atomsToMlNumberFloor(secondaryLiveAtoms, 6) : 0;
      const mergedAllDelegationIds = Array.from(
        new Set([...(pool.allDelegationIds || []), ...matchingDelgs.map((d) => d.delegationId)])
      );

      const localStakedAtoms = switchedSlot
        ? liveDelgAtoms
        : mlToAtomsFloor(pool.selfDelegation.stakedMl);
      const localRewardsAtoms = switchedSlot
        ? 0n
        : mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
      const preStakedAtoms =
        localStakedAtoms > 0n && localStakedAtoms <= liveDelgAtoms
          ? localStakedAtoms
          : localStakedAtoms === 0n && localRewardsAtoms > 0n
            ? 0n
            : liveDelgAtoms;
      const preRewardsAtoms =
        liveDelgAtoms > preStakedAtoms ? liveDelgAtoms - preStakedAtoms : 0n;

      const rpcMethod: 'delegation_withdraw' | 'staking_sweep_delegation' =
        mode === 'full' ? 'staking_sweep_delegation' : 'delegation_withdraw';
      let withdrawAtoms = liveDelgAtoms;
      let withdrawDecimal = atomsToFixedDecimal(liveDelgAtoms, 6);
      if (mode === 'partial') {
        if (requestedPartialAtoms > liveDelgAtoms) {
          return {
            ok: false,
            error: `Requested unstake (${atomsToFixedDecimal(requestedPartialAtoms, 6)} ML) exceeds live on-chain self-delegation balance (${atomsToFixedDecimal(liveDelgAtoms, 6)} ML).`,
          };
        }
        withdrawAtoms = requestedPartialAtoms;
        withdrawDecimal = atomsToFixedDecimal(requestedPartialAtoms, 6);
      }

      // Rewards-first accounting: accrued delegation rewards realize first, then principal.
      const withdrawnRewardsAtoms =
        withdrawAtoms < preRewardsAtoms ? withdrawAtoms : preRewardsAtoms;
      const withdrawnPrincipalAtoms = withdrawAtoms - withdrawnRewardsAtoms;
      const postStakedAtoms =
        preStakedAtoms > withdrawnPrincipalAtoms ? preStakedAtoms - withdrawnPrincipalAtoms : 0n;
      const postRewardsAtoms =
        preRewardsAtoms > withdrawnRewardsAtoms ? preRewardsAtoms - withdrawnRewardsAtoms : 0n;

      const withdrawMl = atomsToMlNumberFloor(withdrawAtoms, 6);
      const withdrawnPrincipalMl = atomsToMlNumberFloor(withdrawnPrincipalAtoms, 6);
      const withdrawnRewardsMl = atomsToMlNumberFloor(withdrawnRewardsAtoms, 6);
      const preBalanceMl = atomsToMlNumberFloor(liveDelgAtoms, 6);
      const preStakedMl = atomsToMlNumberFloor(preStakedAtoms, 6);
      const preRewardsMl = atomsToMlNumberFloor(preRewardsAtoms, 6);

      const rpc =
        rpcMethod === 'staking_sweep_delegation'
          ? await this.callLocalMintlayerRpc('wallet', 'staking_sweep_delegation', {
              account: 0,
              destination_address: destAddress,
              delegation_id: delegationId,
              options: {},
            })
          : await this.callLocalMintlayerRpc('wallet', 'delegation_withdraw', {
              account: 0,
              address: destAddress,
              amount: { decimal: withdrawDecimal },
              delegation_id: delegationId,
              options: {},
            });

      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Operating mode changed during self-delegation unstake.' };
      }

      if (!rpc.ok) {
        const errText = rpc.error || `Local wallet-rpc-daemon rejected ${rpcMethod}.`;
        if (/locked|decrypt|passphrase/i.test(errText)) {
          this.setWalletLockState('locked');
          lw.encryptionEnabled = true;
        }
        if (isAmbiguousMintlayerRpcResult(rpc)) {
          const timeoutIso = new Date().toISOString();
          pool.selfDelegation.delegationId = delegationId;
          pool.secondarySelfDelegationMl = secondaryLiveMl;
          pool.allDelegationIds = mergedAllDelegationIds;
          if (switchedSlot || !preferredId) {
            pool.selfDelegation.stakedMl = preStakedMl;
            pool.selfDelegation.pendingRewardsMl = preRewardsMl;
            pool.selfDelegation.enabled = liveDelgAtoms > 0n;
          }
          pool.selfDelegation.pendingUnstakeTxId = `ambiguous-unstake-${Date.now()}`;
          pool.selfDelegation.pendingUnstakeKind = isDecommissionedEligible
            ? 'post_decommission_sweep'
            : 'active_unstake';
          pool.selfDelegation.pendingUnstakeAmountMl = withdrawMl;
          pool.selfDelegation.pendingUnstakePreBalanceMl = preBalanceMl;
          pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
          pool.selfDelegation.pendingUnstakePreRewardsMl = preRewardsMl;
          pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = 0;
          pool.selfDelegation.pendingUnstakeCountedAsSwept = false;
          pool.selfDelegation.pendingUnstakeDestination = destAddress;
          pool.selfDelegation.pendingUnstakeStartedAt = timeoutIso;
          pool.selfDelegation.pendingUnstakeDelegationId = delegationId;
          pool.selfDelegation.pendingUnstakeAmbiguousTimeout = true;
          pool.selfDelegation.pendingUnstakeIsAutoTrim = false;
          this.recalcPoolMetrics(pool);
          this.persistMainnetPoolsSafe(epoch);
          this.recomputeDerivedState();
          const unstakeTxNote = rpc.ambiguousTxId
            ? ` Check tx ${rpc.ambiguousTxId} before retrying.`
            : '';
          this.appendLog(
            'rpc',
            `Self-delegation ${rpcMethod} timed out on ${pool.label} — hold-off enabled`,
            `${errText}${unstakeTxNote} Sync wallet and inspect delegation balance before retrying to prevent double-unstaking.`,
            'warning',
            rpcMethod,
            pool.id
          );
          return {
            ok: false,
            error: rpc.ambiguousTxId
              ? `${rpcMethod} outcome unknown (Check tx ${rpc.ambiguousTxId} before retrying) — paused retries until delegation balance reconciles to prevent double-unstaking: ${errText}`
              : `${rpcMethod} timed out without a tx_id — paused retries until delegation balance reconciles to prevent double-unstaking: ${errText}`,
          };
        }
        this.appendLog(
          'rpc',
          `Manual self-delegation ${rpcMethod} failed for ${pool.label}`,
          errText,
          'warning',
          rpcMethod,
          pool.id
        );
        const feeHint =
          rpcMethod === 'delegation_withdraw' && /insufficient|not enough|utxo|fee|balance/i.test(errText)
            ? ' Tip: "Unstake All (Full Sweep)" uses staking_sweep_delegation, which deducts the fee directly from the delegation balance.'
            : '';
        return { ok: false, error: `${errText}${feeHint}` };
      }

      const now = new Date().toISOString();
      const realTxId = String(
        (rpc.result as Record<string, unknown> | undefined)?.tx_id || ''
      ).trim();
      const pendingUnstakeLockId = realTxId || `pending-unstake-${Date.now()}`;
      const actualFeeMl = await this.resolveActualMainnetTxFeeMl(rpc.result, realTxId);
      const countedAsSwept = destination === 'main_wallet' && withdrawnRewardsAtoms > 0n;

      if (mode === 'full') {
        this.coldDecommissionService.clearDeferredSweepTracking(pool.poolAddress);
      }

      pool.selfDelegation.delegationId = delegationId;
      pool.secondarySelfDelegationMl = secondaryLiveMl;
      pool.allDelegationIds = mergedAllDelegationIds;
      pool.selfDelegation.stakedMl = atomsToMlNumberFloor(postStakedAtoms, 6);
      pool.selfDelegation.pendingRewardsMl = atomsToMlNumberFloor(postRewardsAtoms, 6);
      pool.selfDelegation.enabled = postStakedAtoms > 0n || postRewardsAtoms > 0n;
      if (withdrawnRewardsAtoms > 0n) {
        pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
          mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + withdrawnRewardsAtoms,
          6
        );
        pool.selfDelegation.lastHarvestAt = now;
        if (countedAsSwept) {
          this.state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
            mlToAtomsFloor(this.state.rewardStrategy.totalSweptToMainWalletMl) +
              withdrawnRewardsAtoms,
            6
          );
        }
      }
      pool.selfDelegation.pendingUnstakeTxId = pendingUnstakeLockId;
      pool.selfDelegation.pendingUnstakeKind = isDecommissionedEligible
        ? 'post_decommission_sweep'
        : 'active_unstake';
      pool.selfDelegation.pendingUnstakeAmountMl = withdrawMl;
      pool.selfDelegation.pendingUnstakePreBalanceMl = preBalanceMl;
      pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
      pool.selfDelegation.pendingUnstakePreRewardsMl = preRewardsMl;
      pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = withdrawnRewardsMl;
      pool.selfDelegation.pendingUnstakeCountedAsSwept = countedAsSwept;
      pool.selfDelegation.pendingUnstakeDestination = destAddress;
      pool.selfDelegation.pendingUnstakeStartedAt = now;
      pool.selfDelegation.pendingUnstakeDelegationId = delegationId;
      pool.selfDelegation.pendingUnstakeAmbiguousTimeout = false;
      pool.selfDelegation.pendingUnstakeIsAutoTrim = false;

      this.mainnetSyncService.deleteIndexerCacheEntry(pool.poolAddress);
      this.recalcPoolMetrics(pool);
      this.persistMainnetPoolsSafe(epoch);

      this.recordDelegationUnbondingLock({
        kind: 'delegation_unstake',
        poolId: pool.poolAddress || pool.id,
        poolLabel: pool.label,
        delegationId,
        amountMl: withdrawMl,
        destinationAddress: destAddress,
        txHash: realTxId || pendingUnstakeLockId,
        pendingMempool: true,
      });

      const destLabel = destination === 'staging_wallet' ? 'PC Staging Wallet' : 'Main Wallet';
      if (withdrawnRewardsMl > 0) {
        this.recordTaxEvent(
          'reward_harvest',
          pool.label,
          withdrawnRewardsMl,
          actualFeeMl,
          destAddress,
          isDecommissionedEligible
            ? `Manual post-decommission self-delegation reward sweep to ${destLabel} (${delegationId})`
            : `Accrued self-delegation rewards included in manual unstake to ${destLabel} (${delegationId})`,
          realTxId
        );
      }
      if (withdrawnPrincipalMl > 0) {
        this.recordTaxEvent(
          'delegation_unstake',
          pool.label,
          withdrawnPrincipalMl,
          withdrawnRewardsMl > 0 ? 0 : actualFeeMl,
          destAddress,
          isDecommissionedEligible
            ? `Manual post-decommission self-delegation principal sweep to ${destLabel} (${delegationId})`
            : `Manual active-pool self-delegation principal unstake (${mode}) to ${destLabel} (${delegationId})`,
          realTxId
        );
      }

      this.appendLog(
        'rpc',
        isDecommissionedEligible
          ? `Manually swept remaining self-delegation (${withdrawMl.toLocaleString()} ML) from decommissioned ${pool.label}`
          : `Unstaked ${withdrawMl.toLocaleString()} ML self-delegation from ${pool.label} (${formatSaturationPct(pool.saturationPct)} sat.)`,
        `Executed ${rpcMethod} (${delegationId}) -> ${destLabel} ${destAddress}${realTxId ? ` (tx ${realTxId})` : ''}. 7,200-block (~10-day) maturity lock queued.${isActiveEligible ? ' Pool remains active.' : ''}`,
        'success',
        rpcMethod,
        pool.id
      );

      await this.probeLiveDaemonWallet();
      this.recomputeDerivedState();
      return {
        ok: true,
        txId: realTxId || null,
        mode,
        rpcMethod,
        unstakedMl: withdrawMl,
        withdrawnPrincipalMl,
        withdrawnRewardsMl,
        destinationAddress: destAddress,
      };
    });

    return { ...res, state: this.getState() };
  }

  public async updatePoolPolicy(
    poolId: string,
    updates: {
      oversaturationThresholdPct?: number;
      holdPolicy?: HoldDurationOption;
      selfDelegationMl?: number;
    }
  ): Promise<{ ok: boolean; error?: string }> {
    const pool = this.state.pools.find((p) => p.id === poolId);
    if (!pool) return { ok: false, error: 'Pool not found.' };

    if (updates.oversaturationThresholdPct !== undefined) {
      if (
        typeof updates.oversaturationThresholdPct !== 'number' ||
        !Number.isFinite(updates.oversaturationThresholdPct)
      ) {
        return { ok: false, error: 'oversaturationThresholdPct must be a finite number (80–200).' };
      }
    }
    if (updates.selfDelegationMl !== undefined) {
      if (
        typeof updates.selfDelegationMl !== 'number' ||
        !Number.isFinite(updates.selfDelegationMl) ||
        updates.selfDelegationMl < 0
      ) {
        return { ok: false, error: 'selfDelegationMl must be a finite non-negative number.' };
      }
    }
    if (updates.holdPolicy !== undefined) {
      if (
        updates.holdPolicy.type === 'days' &&
        (!Number.isFinite(updates.holdPolicy.days) || updates.holdPolicy.days < 1)
      ) {
        return { ok: false, error: 'holdPolicy.days must be a finite integer >= 1.' };
      }
    }

    if (typeof updates.selfDelegationMl === 'number') {
      const nextSelf =
        updates.selfDelegationMl > 0
          ? Number(Math.max(1, updates.selfDelegationMl).toFixed(6))
          : 0;
      if (this.state.mode === 'mainnet') {
        const stakeRes = await this.withMainnetTxLock(async () => {
          const baselineAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
          const nextSelfAtoms = mlToAtomsFloor(nextSelf);
          if (nextSelfAtoms < baselineAtoms) {
            return {
              ok: false,
              error:
                'On Live Mainnet, reducing a self-delegation requires an on-chain withdrawal. Use "Unstake Self-Delegation" on the pool card instead of lowering the slider.',
            };
          }
          const deltaAtoms = nextSelfAtoms - baselineAtoms;
          if (deltaAtoms > 0n) {
            return await this.stakeSelfDelegationDeltaUnlocked(pool, deltaAtoms, {
              source: 'policy_update',
              deferOnNewSlotUnconfirmed: false,
            });
          }
          return { ok: true };
        });
        if (!stakeRes.ok) return stakeRes;
      } else {
        const roundedSimSelf = updates.selfDelegationMl > 0 ? Math.max(1, Math.round(updates.selfDelegationMl)) : 0;
        pool.selfDelegation.enabled = roundedSimSelf >= 1;
        pool.selfDelegation.stakedMl = roundedSimSelf;
        if (roundedSimSelf >= 1 && !pool.selfDelegation.delegationId) {
          pool.selfDelegation.delegationId = generateDeterministicMintlayerAddress(
            'mdelg',
            `self-delg-${pool.poolAddress}`
          );
        }
      }
    }

    if (typeof updates.oversaturationThresholdPct === 'number') {
      pool.oversaturationThresholdPct = Math.max(
        80,
        Math.min(200, updates.oversaturationThresholdPct)
      );
    }
    if (updates.holdPolicy) {
      pool.holdPolicy =
        updates.holdPolicy.type === 'days'
          ? { type: 'days', days: Math.max(1, Math.min(365, Math.round(updates.holdPolicy.days))) }
          : { type: 'indefinite' };
      if (pool.state === 'OVERSATURATED_HOLD') {
        pool.holdRemainingSeconds =
          pool.holdPolicy.type === 'days' ? pool.holdPolicy.days * 86_400 : null;
        pool.oversaturationDeadlineMs =
          pool.holdPolicy.type === 'days' ? Date.now() + pool.holdPolicy.days * 86_400_000 : null;
      }
    }

    this.recalcPoolMetrics(pool);
    if (this.state.mode === 'mainnet') {
      this.userDataStore.saveMainnetPools(this.state.pools);
    }
    this.appendLog(
      'oversaturation',
      `Updated lifecycle policy on ${pool.label}`,
      `Threshold: ${pool.oversaturationThresholdPct}% · Hold: ${pool.holdPolicy.type === 'indefinite' ? 'Indefinite' : `${pool.holdPolicy.days} Days`} · Self-Delegation: ${pool.selfDelegation.stakedMl} ${this.unitLabel()}`,
      'info',
      undefined,
      pool.id
    );
    return { ok: true };
  }

  public async performFleetStakingAction(
    action: 'pause_maintenance' | 'resume_staking'
  ): Promise<{ ok: boolean; error?: string }> {
    if (action !== 'pause_maintenance' && action !== 'resume_staking') {
      return { ok: false, error: 'Unsupported fleet staking action.' };
    }
    return await this.withMainnetTxLock(async () => {
      if (action === 'pause_maintenance') {
        const hasPausablePool = this.state.pools.some(
          (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
        );
        if (!hasPausablePool && this.state.liveDaemonWallet.stakingStatus !== 'staking') {
          return { ok: false, error: 'No active staking pools are currently running to pause.' };
        }
        const rpc = await this.callLocalMintlayerRpc('wallet', 'staking_stop', { account: 0 });
        if (!rpc.ok) {
          this.appendLog(
            'rpc',
            `Live Mainnet staking_stop failed for Account 0`,
            rpc.error || 'Local daemon unreachable.',
            'warning',
            'staking_stop'
          );
          return { ok: false, error: rpc.error };
        }
        this.operatorPausedMainnetStaking = true;
        this.state.liveDaemonWallet.stakingStatus = 'paused';
        let pausedCount = 0;
        for (const p of this.state.pools) {
          if (p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD') {
            p.state = 'PAUSED_MAINTENANCE';
            pausedCount += 1;
          }
        }
        this.userDataStore.saveMainnetPools(this.state.pools);
        this.recomputeDerivedState();
        this.appendLog(
          'rpc',
          `Account 0 Maintenance Pause enabled across ${pausedCount} pool(s) (Zero Lockup)`,
          `Executed account-wide staking_stop({ account: 0 }). All ${pausedCount} active Mainnet pool(s) on Account 0 paused cleanly; Autopilot will not auto-resume until you click Resume Fleet.`,
          'warning',
          'staking_stop'
        );
        return { ok: true };
      }

      const hasPausedPool = this.state.pools.some((p) => p.state === 'PAUSED_MAINTENANCE');
      if (
        !hasPausedPool &&
        !this.operatorPausedMainnetStaking &&
        this.state.liveDaemonWallet.stakingStatus !== 'paused'
      ) {
        return { ok: false, error: 'Fleet staking is not currently paused.' };
      }
      const rpc = await this.callLocalMintlayerRpc('wallet', 'staking_start', { account: 0 });
      if (!rpc.ok) {
        this.appendLog(
          'rpc',
          `Live Mainnet staking_start failed for Account 0`,
          rpc.error || 'Local daemon unreachable.',
          'warning',
          'staking_start'
        );
        return { ok: false, error: rpc.error };
      }
      this.operatorPausedMainnetStaking = false;
      this.state.liveDaemonWallet.stakingStatus = 'staking';
      let resumedCount = 0;
      const resumeNowMs = Date.now();
      for (const p of this.state.pools) {
        if (p.state === 'PAUSED_MAINTENANCE') {
          // M12: Preserve active OVERSATURATED_HOLD timer across pause_maintenance -> resume_staking
          const hasActiveHoldTimer =
            (p.oversaturatedSinceWallMs !== null || p.oversaturationDeadlineMs !== null) &&
            p.saturationPct >= p.oversaturationThresholdPct;
          if (hasActiveHoldTimer) {
            p.state = 'OVERSATURATED_HOLD';
            if (typeof p.oversaturationDeadlineMs === 'number') {
              p.holdRemainingSeconds = Math.max(
                0,
                Math.round((p.oversaturationDeadlineMs - resumeNowMs) / 1000)
              );
            }
          } else {
            p.state = 'STAKING_ACTIVE';
          }
          resumedCount += 1;
        }
      }
      this.userDataStore.saveMainnetPools(this.state.pools);
      this.recomputeDerivedState();
      this.appendLog(
        'rpc',
        `Account 0 block signing resumed across ${resumedCount} pool(s)`,
        `Executed account-wide staking_start({ account: 0 }). All ${resumedCount} paused Mainnet pool(s) resumed.`,
        'success',
        'staking_start'
      );
      return { ok: true };
    });
  }

  public async performPoolAction(
    poolId: string,
    action:
      | 'pause_maintenance'
      | 'resume_staking'
      | 'decommission_permanent'
      | 'harvest_now'
      | 'extend_hold_3d'
      | 'cancel_hold_indefinite'
  ): Promise<{ ok: boolean; error?: string }> {
    const pool = this.state.pools.find((p) => p.id === poolId);
    if (!pool) return { ok: false, error: 'Pool not found.' };

    switch (action) {
      case 'pause_maintenance': {
        if (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') {
          return { ok: false, error: 'Cannot pause a pool that is already decommissioning or swept.' };
        }
        return await this.performFleetStakingAction('pause_maintenance');
      }

      case 'resume_staking': {
        if (pool.state !== 'PAUSED_MAINTENANCE') {
          return { ok: false, error: 'Pool is not currently paused.' };
        }
        return await this.performFleetStakingAction('resume_staking');
      }

      case 'decommission_permanent': {
        if (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') {
          return { ok: false, error: 'Pool is already in unbonding lock or completed.' };
        }
        const runDecomm = () =>
          this.initiateDecommissionUnlocked(
            pool,
            'Operator confirmed permanent pool decommissioning.'
          );
        return await this.withMainnetTxLock(runDecomm);
      }

      case 'harvest_now': {
        if (!pool.selfDelegation.enabled) {
          return {
            ok: false,
            error:
              'Self-delegation is set to 0 ML (Pure-Compound Mode). Rewards on the pledge compound inside the pool until decommissioning.',
          };
        }
        if (this.state.mode === 'mainnet') {
          return await this.withMainnetTxLock(async () => {
            const manualDest = this.getEffectiveMainWalletForDisplay();
            const destCheck = validateMintlayerAddress(manualDest, ['mtc']);
            if (!destCheck.valid) {
              return {
                ok: false,
                error: `Invalid Main Wallet harvest destination: ${destCheck.error}`,
              };
            }
            if (!pool.selfDelegation.delegationId) {
              return {
                ok: false,
                error: 'No confirmed on-chain self-delegation ID is bound to this pool.',
              };
            }
            const delgCheck = validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']);
            if (!delgCheck.valid) {
              return {
                ok: false,
                error: `Invalid Self-Delegation ID (mdelg1...): ${delgCheck.error}`,
              };
            }
            if (pool.selfDelegation.pendingHarvestTxId) {
              return {
                ok: false,
                error:
                  'A reward withdrawal for this pool is still awaiting on-chain confirmation in the mempool. Wait for confirmation before harvesting again.',
              };
            }
            if (
              pool.selfDelegation.pendingUnstakeTxId &&
              pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep'
            ) {
              return {
                ok: false,
                error:
                  'A self-delegation unstake/sweep for this pool is currently confirming in the mempool. Wait for confirmation before harvesting rewards.',
              };
            }
            const pendingStake = this.mainnetAutopilotService.getPendingSelfDelegationTx(
              pool.poolAddress
            );
            if (
              pendingStake &&
              (!pendingStake.ambiguousTimeout ||
                Date.now() - pendingStake.dispatchedAtMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS)
            ) {
              return {
                ok: false,
                error:
                  'A self-delegation stake transaction for this pool is currently confirming in the mempool. Wait for confirmation before harvesting rewards.',
              };
            }
            const ambiguousHoldoffSec =
              this.mainnetAutopilotService.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress);
            if (ambiguousHoldoffSec !== null) {
              return {
                ok: false,
                error: `Previous delegation_withdraw outcome was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousHoldoffSec}s remaining). Sync your wallet and verify transaction status before retrying.`,
              };
            }
            const ambiguousDecommHoldoffSec =
              this.mainnetAutopilotService.getAmbiguousDecommissionHoldoffRemainingSec(
                pool.poolAddress
              );
            if (ambiguousDecommHoldoffSec !== null) {
              return {
                ok: false,
                error: `Previous staking_decommission_pool outcome was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousDecommHoldoffSec}s remaining). Sync your wallet and verify pool status before harvesting rewards.`,
              };
            }
            const lastMs = pool.selfDelegation.lastHarvestAt
              ? Date.parse(pool.selfDelegation.lastHarvestAt)
              : 0;
            if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < 300_000) {
              const waitSec = Math.max(1, Math.ceil((300_000 - (Date.now() - lastMs)) / 1000));
              return {
                ok: false,
                error: `Duplicate-harvest safety cooldown active (${waitSec}s remaining) while the previous delegation_withdraw confirms.`,
              };
            }
            const harvestAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
            const amtDecimal = atomsToFixedDecimal(harvestAtoms, 6);
            const amt = Number(amtDecimal);
            if (harvestAtoms <= 0n || !Number.isFinite(amt) || amt <= 0) {
              return {
                ok: false,
                error:
                  'No confirmed pending self-delegation rewards are currently available to withdraw on Live Mainnet.',
              };
            }
            const preBalMl = atomsToMlNumberFloor(
              mlToAtomsFloor(pool.selfDelegation.stakedMl) + harvestAtoms,
              6
            );
            const rpc = await this.callLocalMintlayerRpc('wallet', 'delegation_withdraw', {
              account: 0,
              address: manualDest,
              amount: { decimal: amtDecimal },
              delegation_id: pool.selfDelegation.delegationId,
              options: {},
            });
            if (!rpc.ok) {
              const errText = rpc.error || 'Local daemon unreachable.';
              if (isAmbiguousMintlayerRpcResult(rpc)) {
                this.mainnetAutopilotService.recordAmbiguousHarvestHoldoff(pool.poolAddress);
                const txNote = rpc.ambiguousTxId
                  ? ` Check tx ${rpc.ambiguousTxId} before retrying.`
                  : '';
                this.appendLog(
                  'rpc',
                  `Live Mainnet delegation_withdraw outcome unknown for ${pool.label} — 10m hold-off enabled`,
                  `${errText}${txNote} Holding retries for 10 minutes to prevent duplicate reward withdrawals.`,
                  'warning',
                  'delegation_withdraw',
                  pool.id
                );
              } else {
                this.appendLog(
                  'rpc',
                  `Live Mainnet delegation_withdraw failed for ${pool.label}`,
                  errText,
                  'warning',
                  'delegation_withdraw',
                  pool.id
                );
              }
              return { ok: false, error: rpc.error };
            }
            const realTxId = String(
              (rpc.result as Record<string, unknown> | undefined)?.tx_id || ''
            ).trim();
            const pendingHarvestLockId = realTxId || `pending-harvest-${Date.now()}`;
            pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
              mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + harvestAtoms,
              6
            );
            this.state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
              mlToAtomsFloor(this.state.rewardStrategy.totalSweptToMainWalletMl) + harvestAtoms,
              6
            );
            pool.selfDelegation.pendingRewardsMl = 0;
            pool.selfDelegation.lastHarvestAt = new Date().toISOString();
            pool.selfDelegation.pendingHarvestTxId = pendingHarvestLockId;
            pool.selfDelegation.preHarvestBalanceMl = preBalMl;
            pool.selfDelegation.pendingHarvestAmountMl = amt;
            pool.selfDelegation.pendingHarvestCountedAsSwept = true;
            this.mainnetSyncService.deleteIndexerCacheEntry(pool.poolAddress);
            this.recalcPoolMetrics(pool);
            this.userDataStore.saveMainnetPools(this.state.pools);
            this.recordDelegationUnbondingLock({
              kind: 'delegation_harvest',
              poolId: pool.poolAddress || pool.id,
              poolLabel: pool.label,
              delegationId: pool.selfDelegation.delegationId,
              amountMl: amt,
              destinationAddress: manualDest,
              txHash: realTxId || pendingHarvestLockId,
              pendingMempool: true,
            });
            this.recordTaxEvent(
              'reward_harvest',
              pool.label,
              amt,
              await this.resolveActualMainnetTxFeeMl(rpc.result, realTxId),
              manualDest,
              'Manual operator self-delegation reward harvest',
              realTxId
            );
            this.appendLog(
              'harvest',
              `Manual harvest of ${amt.toFixed(2)} ML from ${pool.label}`,
              `Executed delegation_withdraw (${pool.selfDelegation.delegationId}) -> ${manualDest}. Pool remains active.`,
              'success',
              'delegation_withdraw',
              pool.id
            );
            return { ok: true };
          });
        }

        const manualDest = this.getEffectiveMainWalletForDisplay();
        const amt = Math.max(pool.selfDelegation.pendingRewardsMl, 0.75);
        pool.selfDelegation.totalHarvestedMl = Number(
          (pool.selfDelegation.totalHarvestedMl + amt).toFixed(4)
        );
        this.state.rewardStrategy.totalSweptToMainWalletMl = Number(
          (this.state.rewardStrategy.totalSweptToMainWalletMl + amt).toFixed(4)
        );
        pool.selfDelegation.pendingRewardsMl = 0;
        pool.selfDelegation.lastHarvestAt = new Date().toISOString();
        this.recordTaxEvent(
          'reward_harvest',
          pool.label,
          amt,
          ESTIMATED_NETWORK_FEE_ML,
          manualDest,
          'Manual operator self-delegation reward harvest'
        );
        this.appendLog(
          'harvest',
          `Manual harvest of ${amt.toFixed(2)} ${this.unitLabel()} from ${pool.label}`,
          `Executed delegation_withdraw (${pool.selfDelegation.delegationId}) -> ${manualDest}. Pool remains active.`,
          'success',
          'delegation_withdraw',
          pool.id
        );
        return { ok: true };
      }

      case 'extend_hold_3d': {
        if (pool.state !== 'OVERSATURATED_HOLD') {
          return { ok: false, error: 'Pool is not currently in an oversaturation hold countdown.' };
        }
        pool.holdRemainingSeconds = (pool.holdRemainingSeconds ?? 0) + 3 * 86_400;
        pool.oversaturationDeadlineMs =
          Math.max(Date.now(), pool.oversaturationDeadlineMs ?? Date.now()) + 3 * 86_400_000;
        if (this.state.mode === 'mainnet') {
          this.userDataStore.saveMainnetPools(this.state.pools);
        }
        this.appendLog(
          'oversaturation',
          `Extended oversaturation hold timer on ${pool.label} by +3 Days`,
          `Manual operator override applied.`,
          'info',
          undefined,
          pool.id
        );
        return { ok: true };
      }

      case 'cancel_hold_indefinite': {
        pool.holdPolicy = { type: 'indefinite' };
        pool.holdRemainingSeconds = null;
        pool.oversaturationDeadlineMs = null;
        if (this.state.mode === 'mainnet') {
          this.userDataStore.saveMainnetPools(this.state.pools);
        }
        this.appendLog(
          'oversaturation',
          `Switched ${pool.label} hold timer to Indefinite (auto-decommission disabled)`,
          'Pool will remain active even while oversaturated and display yield-dilution telemetry.',
          'info',
          undefined,
          pool.id
        );
        return { ok: true };
      }
    }
  }

  public updateWalletAddresses(
    mainWalletDepositAddress: string,
    coldDecommissionAddress: string
  ): { ok: boolean; error?: string } {
    const mainClean = (mainWalletDepositAddress || '').trim();
    const coldClean = (coldDecommissionAddress || '').trim();
    const mainRes = validateMintlayerAddress(mainClean, ['mtc']);
    if (!mainRes.valid) {
      return { ok: false, error: `Main Wallet Address invalid: ${mainRes.error}` };
    }
    const coldRes = validateMintlayerAddress(coldClean, ['mtc']);
    if (!coldRes.valid) {
      return { ok: false, error: `Cold Decommission Address invalid: ${coldRes.error}` };
    }
    if (mainClean.toLowerCase() === coldClean.toLowerCase()) {
      return {
        ok: false,
        error:
          'Main Wallet Deposit Address and Cold Decommission Address must be distinct addresses for proper custody separation.',
      };
    }
    if (this.getKnownDaemonHotAddresses().has(coldClean.toLowerCase())) {
      return {
        ok: false,
        error:
          'Cold Decommission Address cannot belong to the PC hot wallet-rpc-daemon. Use an isolated external Cold Decommission Vault address.',
      };
    }

    const prevCold = (this.state.vault.coldDecommissionAddress || '').trim();
    this.state.vault.mainWalletDepositAddress = mainClean;
    this.state.vault.coldDecommissionAddress = coldClean;
    if (
      this.state.rewardStrategy.launchBehavior === 'auto_launch' &&
      coldClean.toLowerCase() !== prevCold.toLowerCase()
    ) {
      this.state.rewardStrategy.launchBehavior = 'manual_hold';
      this.state.rewardStrategy.autoLaunchConfirmedAt = null;
      this.state.rewardStrategy.autoLaunchPausedReason =
        'Paused Auto-Launch because your Cold Decommission Address changed. Review and re-enable Auto-Launch to confirm the new Cold destination.';
      this.mainnetAutopilotService.resetAutoLaunchRuntimeState();
      this.appendLog(
        'security',
        'Auto-Launch paused — Cold Decommission Address changed',
        this.state.rewardStrategy.autoLaunchPausedReason,
        'warning'
      );
    }
    for (const pool of this.state.pools) {
      // On Live Mainnet, a pool's on-chain decommission key is immutable at creation — NEVER mutate
      // coldDecommissionAddress on already-deployed pools (only pre-creation templates).
      const canUpdatePoolCold =
        pool.state === 'PROVISIONING' || pool.state === 'KEY_BACKUP_GATE';
      if (canUpdatePoolCold) {
        pool.coldDecommissionAddress = coldClean;
      }
    }
    this.coldDecommissionService.resetDeferredSweepRetryBackoff();
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      'Validated & saved personal Main Wallet and Cold Decommission addresses to isolated local profile',
      `Stored strictly in ${this.state.storageIsolation.windowsDisplayPath} · Harvest Destination: ${this.state.vault.mainWalletDepositAddress} · Cold Decommission: ${this.state.vault.coldDecommissionAddress}`,
      'success'
    );
    return { ok: true };
  }

  public updateWatchdogConfig(partial: Partial<OrchestratorState['watchdogConfig']>): void {
    this.state.watchdogConfig = {
      autoResumeAfterReboot:
        typeof partial.autoResumeAfterReboot === 'boolean'
          ? partial.autoResumeAfterReboot
          : this.state.watchdogConfig.autoResumeAfterReboot,
      keepPcAwakeWhileStaking:
        typeof partial.keepPcAwakeWhileStaking === 'boolean'
          ? partial.keepPcAwakeWhileStaking
          : this.state.watchdogConfig.keepPcAwakeWhileStaking,
      minimizeToTrayOnClose:
        typeof partial.minimizeToTrayOnClose === 'boolean'
          ? partial.minimizeToTrayOnClose
          : this.state.watchdogConfig.minimizeToTrayOnClose,
    };

    const cfg = this.state.watchdogConfig;
    this.syncWatchdogDerivedStatus();

    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'watchdog',
      'Updated Windows 11 PC Watchdog settings',
      `Auto-Resume: ${cfg.autoResumeAfterReboot ? 'ON' : 'OFF'} · Sleep Guard: ${cfg.keepPcAwakeWhileStaking ? 'ON' : 'OFF'} · Minimize to Tray: ${cfg.minimizeToTrayOnClose ? 'ON' : 'OFF'}`,
      'info'
    );
  }

  // --- Live wallet-rpc-daemon Hot Wallet Lifecycle (delegated to HotWalletRpcService) ---

  private extractAddressList(raw: unknown): string[] {
    return this.hotWalletRpcService.extractAddressList(raw);
  }

  private extractPoolIdSet(raw: unknown): Set<string> {
    return this.hotWalletRpcService.extractPoolIdSet(raw);
  }

  private async resolveNewPoolIdAfterCreate(
    createResult: unknown,
    existingPoolIds: Set<string>
  ): Promise<string | null> {
    return this.hotWalletRpcService.resolveNewPoolIdAfterCreate(createResult, existingPoolIds);
  }

  private async ensureDaemonDelegationOwnerAddress(): Promise<{
    ok: boolean;
    address?: string;
    error?: string;
  }> {
    return this.hotWalletRpcService.ensureDaemonDelegationOwnerAddress();
  }

  public async probeLiveDaemonWallet(): Promise<{
    ok: boolean;
    liveDaemonWallet: LiveDaemonWalletState;
    error?: string;
    state: OrchestratorState;
  }> {
    return this.hotWalletRpcService.probeLiveDaemonWallet();
  }

  public async createOrRecoverDaemonHotWallet(opts: {
    action: 'create' | 'recover';
    mnemonic?: string;
    encryptionPassword?: string;
    passphrase?: string | null;
  }): Promise<{
    ok: boolean;
    generatedMnemonic?: string;
    words?: string[];
    checksumSha256?: string;
    primaryDepositAddress?: string | null;
    coldSeedCollision?: boolean;
    error?: string;
    state: OrchestratorState;
  }> {
    return this.hotWalletRpcService.createOrRecoverDaemonHotWallet(opts);
  }

  public async encryptDaemonHotWallet(
    encryptionPassword: string
  ): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    return this.hotWalletRpcService.encryptDaemonHotWallet(encryptionPassword);
  }

  public async openDaemonHotWallet(opts: {
    password?: string;
  }): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    return this.hotWalletRpcService.openDaemonHotWallet(opts);
  }

  public async unlockDaemonHotWallet(
    password: string
  ): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const res = await this.hotWalletRpcService.unlockDaemonHotWallet(password);
    if (res.ok) {
      this.coldDecommissionService.resetDeferredSweepRetryBackoff();
    }
    return res;
  }

  public async lockDaemonHotWallet(): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    return this.hotWalletRpcService.lockDaemonHotWallet();
  }

  public async newDaemonDepositAddress(): Promise<{
    ok: boolean;
    address?: string;
    error?: string;
    state: OrchestratorState;
  }> {
    return this.hotWalletRpcService.newDaemonDepositAddress();
  }

  public async revealDaemonHotWalletSeed(opts: {
    confirmReveal: boolean;
    password?: string;
  }): Promise<{
    ok: boolean;
    mnemonic?: string;
    words?: string[];
    checksumSha256?: string;
    shortChecksum?: string;
    error?: string;
    state: OrchestratorState;
  }> {
    return this.hotWalletRpcService.revealDaemonHotWalletSeed(opts);
  }

  public async purgeDaemonHotWalletSeed(opts: {
    confirmPurge: boolean;
    password?: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    state: OrchestratorState;
  }> {
    return this.hotWalletRpcService.purgeDaemonHotWalletSeed(opts);
  }

  private async advancePendingMainnetSelfDelegation(pool: StakingPool): Promise<boolean> {
    return this.mainnetAutopilotService.advancePendingMainnetSelfDelegation(pool);
  }

  private async ensureMainnetStakingStarted(): Promise<boolean> {
    return this.mainnetAutopilotService.ensureMainnetStakingStarted();
  }

  private async sweepMainnetStagingReserveUnlocked(): Promise<void> {
    return this.mainnetAutopilotService.sweepMainnetStagingReserveUnlocked();
  }

  private async stepMainnetAutopilot(): Promise<void> {
    return this.mainnetAutopilotService.stepMainnetAutopilot();
  }

  // --- 24/7 Production Safeguards & Tax Export Public API ---

  public async syncLiveMainnetFromWalletRpc(quiet = false): Promise<{
    ok: boolean;
    stakingEnabled?: boolean;
    syncedPools?: number;
    syncedDelegations?: number;
    delegationsRpcOk?: boolean;
    message?: string;
    error?: string;
    state?: OrchestratorState;
  }> {
    return this.mainnetSyncService.syncLiveMainnetFromWalletRpc(quiet);
  }

  public async requestColdDecommissionHex(
    poolId: string,
    outputAddressOrOpts?:
      | string
      | {
          outputAddress?: string;
          callbackUrl?: string;
        }
  ): Promise<{
    ok: boolean;
    unsignedHex?: string;
    unsignedHexSha256?: string;
    poolId?: string;
    outputAddress?: string;
    broadcastNonce?: string;
    callbackUrl?: string;
    deepLinkUri?: string;
    deepLinkQrDataUrl?: string | null;
    pendingColdDecommission?: PendingColdDecommissionRequest;
    error?: string;
  }> {
    return this.coldDecommissionService.requestColdDecommissionHex(poolId, outputAddressOrOpts);
  }

  public async broadcastSignedTransaction(
    signedTxHex: string,
    opts: {
      expectedPoolId?: string;
      requirePendingMatch?: boolean;
      broadcastNonce?: string;
      requireBroadcastNonce?: boolean;
    } = {}
  ): Promise<{ ok: boolean; txId?: string; result?: unknown; error?: string }> {
    return this.coldDecommissionService.broadcastSignedTransaction(signedTxHex, opts);
  }

  private getAllTaxLedgerEvents(): TaxLedgerEvent[] {
    return this.allMainnetTaxLedger.length >= this.state.taxLedger.length
      ? this.allMainnetTaxLedger
      : this.state.taxLedger;
  }

  public getTaxLedgerCsv(): string {
    return buildTaxLedgerCsv(this.getAllTaxLedgerEvents());
  }

  public getFilteredTaxLedgerExport(opts: {
    format: 'csv' | 'json';
    from?: string;
    to?: string;
  }): { format: 'csv' | 'json'; content: string } {
    const parseDateBound = (raw: string | undefined, endOfDay: boolean): number => {
      const trimmed = (raw || '').trim();
      if (!trimmed) return NaN;
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return Date.parse(endOfDay ? `${trimmed}T23:59:59.999Z` : `${trimmed}T00:00:00.000Z`);
      }
      return Date.parse(trimmed);
    };
    const fromMs = parseDateBound(opts.from, false);
    const toMs = parseDateBound(opts.to, true);
    const filtered = this.getAllTaxLedgerEvents().filter((entry) => {
      const ts = Date.parse(entry.timestamp);
      if (!Number.isFinite(ts)) return true;
      if (Number.isFinite(fromMs) && ts < fromMs) return false;
      if (Number.isFinite(toMs) && ts > toMs) return false;
      return true;
    });
    if (opts.format === 'json') {
      return { format: 'json', content: JSON.stringify(filtered, null, 2) };
    }
    return { format: 'csv', content: buildTaxLedgerCsv(filtered) };
  }

  public updateSafeguardsConfig(partial: PersistedSafeguardsPreferences): void {
    this.safeguards.updateConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
  }

  public setStartupAuthMode(authMode: WalletRpcAuthMode): void {
    this.startupController.setAuthMode(authMode);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
  }

  public async checkClockDriftNow(): Promise<void> {
    await this.safeguards.checkClockDrift(true);
    this.recomputeDerivedState();
  }

  public async syncWindowsClockNow(): Promise<{
    ok: boolean;
    message: string;
    requiresElevation?: boolean;
    remediationCommand?: string | null;
  }> {
    const res = await this.safeguards.triggerWindowsTimeSync();
    this.recomputeDerivedState();
    return res;
  }

  public async verifyPeerFirewallNow(): Promise<void> {
    await this.safeguards.verifyPeerAndFirewallReadiness(() => this.probeLiveNodePeerCount());
    this.recomputeDerivedState();
  }

  public getHostExposureAudit(): HostExposureAudit {
    return (
      this.safeguards.getState().hostExposure ?? {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        lastCheckedAt: null,
        probeError: null,
      }
    );
  }

  public async runHostExposureAudit(): Promise<HostExposureAudit> {
    const audit = await this.safeguards.runHostExposureAudit();
    this.recomputeDerivedState();
    return audit;
  }

  public getUpsPowerStatus(): UpsPowerStatus {
    return this.pcResourceGuard.getUpsPowerStatus();
  }

  public updateUpsPowerConfig(partial: Partial<UpsPowerGuardConfig>): OrchestratorState {
    this.pcResourceGuard.updateUpsPowerConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return this.state;
  }

  public async handleDesktopPowerEvent(payload: DesktopPowerEventPayload): Promise<{
    ok: boolean;
    actionTaken: string;
    upsPower: UpsPowerStatus;
  }> {
    const rec = this.pcResourceGuard.recordDesktopPowerEvent(payload);
    let actionTaken = rec.actionTaken;

    if (payload.event === 'on-ac') {
      this.lastUpsQuiesceAtMs = 0;
    }

    // P-7: Invalidate the cached session password verifier whenever the workstation locks, suspends, or shuts down
    if (
      payload.event === 'lock-screen' ||
      payload.event === 'suspend' ||
      payload.event === 'shutdown'
    ) {
      this.hotWalletRpcService.clearSessionPasswordVerifier();
    }

    if (
      payload.event === 'on-battery' ||
      rec.upsPower.powerSource === 'battery' ||
      rec.upsPower.powerSource === 'ups'
    ) {
      this.emitOperationalAlertAndSse({
        eventType: 'power_on_battery',
        severity: rec.shouldQuiesce ? 'CRITICAL' : 'HIGH',
        title: rec.shouldQuiesce
          ? `CRITICAL Power Event (${payload.event}) — Graceful Quiesce`
          : 'Staking Host Switched to Battery / UPS Power',
        message: `Desktop power event "${payload.event}" (${rec.upsPower.powerSource}${rec.upsPower.batteryPercent !== null ? `, ${rec.upsPower.batteryPercent}%` : ''}).`,
        urgent: rec.shouldQuiesce,
        newValue: rec.upsPower.batteryPercent,
      });
    }

    if (rec.shouldQuiesce) {
      const nowMs = Date.now();
      const isUrgentShutdown = payload.event === 'shutdown';
      // L7: Enforce 60s UPS quiesce debounce so rapid battery-percent polls don't fire duplicate daemon stops
      if (!isUrgentShutdown && nowMs - this.lastUpsQuiesceAtMs < 60_000) {
        actionTaken = 'quiesce_debounced';
      } else {
        this.lastUpsQuiesceAtMs = nowMs;
        // H8: Preserve daemonDesiredRunning when autoResumeAfterReboot is enabled so Core auto-resumes after power returns!
        const preserveDesiredForReboot = Boolean(this.state.watchdogConfig.autoResumeAfterReboot);
        const stopRes = await this.executeGracefulDaemonStop(`OS power event (${payload.event})`, {
          clearDesiredRunning: !preserveDesiredForReboot,
        });
        actionTaken = stopRes.daemonsActuallyStopped
          ? 'daemons_quiesced_cleanly'
          : 'daemon_quiesce_attempted';
      }
    } else if (payload.event === 'resume') {
      void this.checkClockDriftNow().catch(() => undefined);
      void this.verifyPeerFirewallNow().catch(() => undefined);
      void this.runHostExposureAudit().catch(() => undefined);
      const probe = await this.probeLiveDaemonWallet().catch(() => null);
      if (probe?.liveDaemonWallet?.daemonReachable && probe.liveDaemonWallet.walletLocked) {
        this.emitOperationalAlertAndSse({
          eventType: 'wallet_locked_after_reboot',
          severity: 'CRITICAL',
          title: 'Hot Wallet Locked After System Resume',
          message:
            'Host resumed from sleep/suspend and wallet-rpc-daemon is locked. Unlock your hot wallet to resume PoS signing.',
          urgent: true,
          newValue: 1,
        });
      }
      actionTaken = 'resume_reverify_triggered';
    }

    this.recomputeDerivedState();
    return {
      ok: true,
      actionTaken,
      upsPower: this.pcResourceGuard.getUpsPowerStatus(),
    };
  }

  public syncDesktopRuntimeTelemetry(payload: {
    powerBlockerActive?: boolean | null;
    openAtLogin?: boolean | null;
    trayActive?: boolean | null;
    webRtcHardened?: boolean | null;
  }): WatchdogStatus {
    if (typeof payload.powerBlockerActive === 'boolean' || payload.powerBlockerActive === null) {
      this.desktopRuntimeTelemetry.powerBlockerActive = payload.powerBlockerActive;
    }
    if (typeof payload.openAtLogin === 'boolean' || payload.openAtLogin === null) {
      this.desktopRuntimeTelemetry.openAtLogin = payload.openAtLogin;
    }
    if (typeof payload.trayActive === 'boolean' || payload.trayActive === null) {
      this.desktopRuntimeTelemetry.trayActive = payload.trayActive;
    }
    if (typeof payload.webRtcHardened === 'boolean' || payload.webRtcHardened === null) {
      this.desktopRuntimeTelemetry.webRtcHardened = payload.webRtcHardened;
    }
    this.desktopRuntimeTelemetry.updatedAt = new Date().toISOString();
    this.recomputeDerivedState();
    return this.state.watchdogStatus;
  }
}
