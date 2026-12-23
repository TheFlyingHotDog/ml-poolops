import { validateMintlayerAddress } from '../shared/bech32.ts';
import { getAverageBlockRewardOverSpan, getBlockRewardMl } from '../shared/blockReward.ts';
import type {
  AuditLogEntry,
  DashboardAnomalyItem,
  DashboardTelemetryState,
  HoldDurationOption,
  LiveDaemonWalletState,
  OperatingMode,
  OrchestratorState,
  PoolWalletRegistryState,
  StakingPool,
  TaxEventType,
} from '../shared/types.ts';
import type { LocalRpcTelemetrySnapshot } from './hotWalletRpcService.ts';
import {
  discoverOnChainUnbondingLocks,
  type DiscoveredOnChainLock,
  type MintlayerRpcMethod,
  parseDecimalToAtoms,
  parseMarginRatioPct,
  parseOptionalDecimal,
  probeMainnetPoolAndDelegationIndexer,
  RECOMMENDED_CORE_VERSION,
  resolveIndexerBaseUrl,
} from './mintlayerRpc.ts';
import {
  AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS,
  atomsToMlNumberFloor,
  AUTOPILOT_HARVEST_PACING_MS,
  AUTOPILOT_MAX_HARVESTS_PER_TICK,
  BLOCK_TIME_SECONDS,
  INDEXER_BATCH_CONCURRENCY,
  INDEXER_BATCH_PACING_MS,
  INDEXER_CACHE_TTL_MS,
  INDEXER_MAX_POOLS_PER_TICK,
  MIN_PLEDGE_ML,
  mlToAtomsFloor,
  SELF_DELEGATION_MAX_ADVANCES_PER_TICK,
  SELF_DELEGATION_PACING_MS,
  UNBONDING_BLOCKS,
} from './orchestratorMath.ts';
import type { LocalUserDataStore } from './userDataStore.ts';

export interface MainnetIndexerPoolMetrics {
  totalStakeMl: number | null;
  pledgeMl: number | null;
  initialPledgeMl?: number | null;
  delegationBalanceMl: number | null;
  costPerBlockMl: number | null;
  marginRatioPct: number | null;
  decommissionDestination: string | null;
  decommissioned: boolean | null;
}

export interface MainnetSyncHost {
  getState: () => OrchestratorState;
  getPublicState: () => OrchestratorState;
  getStorageIsolationInfo: () => ReturnType<LocalUserDataStore['getStorageIsolationInfo']>;
  getEffectiveMainWalletForDisplay: () => string;
  getEffectiveColdAddressForPool: () => string;
  getWalletLockState: () => 'unlocked' | 'locked' | 'unknown';
  getRpcTelemetry: () => LocalRpcTelemetrySnapshot;
  getModeEpoch: () => number;
  getEngineStartedAt: () => { ms: number; iso: string };
  isNodeDaemonReachable: () => boolean;
  setNodeDaemonReachable: (reachable: boolean) => void;
  isLiveWalletRpcConnected: () => boolean;
  getIsInitialBlockDownload: () => boolean | null;
  setIsInitialBlockDownload: (ibd: boolean | null) => void;
  hasConfirmedMainnetTipHeight: () => boolean;
  setHasConfirmedMainnetTipHeight: (confirmed: boolean) => void;
  getActiveBlockHeight: () => number;
  getMainnetAccountTotalBlocksProduced: () => number;
  setMainnetAccountTotalBlocksProduced: (count: number) => void;
  setPeerCountRpcState: (stale: boolean, error: string | null) => void;
  getAutopilotTelemetry: () => {
    lastMainnetAutopilotWallMs: number | null;
    lastHarvestBatchDispatched: number;
    lastHarvestBatchRunAt: string | null;
  };
  createAutoHarvestableAtomsResolver?: () => (pool: StakingPool) => bigint;
  getPendingSelfDelegationTx: (poolId: string) =>
    | {
        delegationId: string;
        txId?: string | null;
        baselineBalanceAtoms: bigint;
        basePrincipalAtoms?: bigint;
        targetAtoms: bigint;
        dispatchedAtMs?: number;
        ambiguousTimeout?: boolean;
        principalAlreadyCredited?: boolean;
        source?: 'auto_fill' | 'manual_topup' | 'policy_update' | 'pool_creation';
      }
    | undefined;
  deletePendingSelfDelegationTx: (poolId: string) => boolean | void;
  rollbackEvictedSelfDelegationStake?: (opts: {
    txHash?: string | null;
    targetAtoms: bigint;
    source?: 'auto_fill' | 'manual_topup' | 'policy_update' | 'pool_creation';
  }) => void;
  clearPendingColdRequest: (poolId: string) => void;
  getBroadcastColdDecommMeta?: (poolId: string) => {
    txId: string | null;
    feeMl: number;
    outputAddress: string;
    broadcastAt: string | null;
  } | null;
  clearBroadcastColdDecommOnEviction?: (poolId: string) => void;
  rollbackEvictedHarvestTaxEvent?: (opts: {
    txHash?: string | null;
    poolLabel: string;
    amountMl: number;
    lastHarvestAt?: string | null;
  }) => void;
  confirmDelegationUnbondingLock?: (opts: {
    txHash?: string | null;
    poolId?: string | null;
    delegationId?: string | null;
    confirmedHeight: number | null;
  }) => boolean | void;
  removeEvictedUnbondingLock?: (txHash: string) => boolean;
  advanceUnbondingLocksForHeight?: (liveTipHeight: number) => boolean;
  advanceAllUnbondingCountdownsForHeight?: (liveTipHeight: number) => boolean;
  reconcileDiscoveredOnChainUnbondingLocks?: (
    discovered: DiscoveredOnChainLock[],
    currentTipHeight: number
  ) => boolean;
  hasDeferredColdSweep: (poolId: string) => boolean;
  executeDeferredSelfDelegationSweepForPool: (
    pool: StakingPool,
    reasonPrefix?: string
  ) => Promise<boolean>;
  callLocalMintlayerRpc: (
    target: 'node' | 'wallet',
    method: MintlayerRpcMethod,
    params: unknown[] | Record<string, unknown>,
    timeoutOverrideMs?: number
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  probeLiveDaemonWallet: () => Promise<{
    ok: boolean;
    liveDaemonWallet: LiveDaemonWalletState;
    error?: string;
  }>;
  checkPendingTxStatus: (
    txId: string
  ) => Promise<'confirmed' | 'mempool' | 'not_found' | 'unknown'>;
  checkPendingTxDetails?: (txId: string) => Promise<{
    status: 'confirmed' | 'mempool' | 'not_found' | 'unknown';
    blockHeight: number | null;
  }>;
  ensureMainnetStakingStarted: () => Promise<boolean>;
  advancePendingMainnetSelfDelegation: (pool: StakingPool) => Promise<boolean>;
  getNextPoolNumber: () => number;
  createMainnetPoolObject: (opts: {
    index: number;
    poolAddress: string;
    pledgeMl: number;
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
  }) => StakingPool;
  recalcPoolMetrics: (pool: StakingPool) => void;
  persistMainnetPoolsSafe: (expectedEpoch?: number) => void;
  recomputeDerivedState: () => void;
  withMainnetTxLock: <T>(fn: () => Promise<T>) => Promise<T>;
  recordTaxEvent: (
    eventType: TaxEventType | 'delegation_stake',
    poolLabel: string,
    mlAmount: number,
    feeMl: number,
    destinationAddress: string,
    notes: string,
    txHash?: string
  ) => void;
  appendLog: (
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity?: AuditLogEntry['severity'],
    rpcMethod?: string,
    poolId?: string
  ) => void;
}

export class MainnetSyncService {
  private readonly host: MainnetSyncHost;
  private readonly mainnetIndexerCache = new Map<
    string,
    MainnetIndexerPoolMetrics & { fetchedAtMs: number }
  >();
  private mainnetIndexerCursor = 0;
  private indexer429Count = 0;
  private indexerErrorCount = 0;
  private indexerLastBatchDurationMs: number | null = null;
  private indexerLastBatchAt: string | null = null;
  private lastBlockTimestampIso: string | null = null;
  private readonly blockTipSamples: Array<{ height: number; timestampSec: number }> = [];
  private lastObservedCreatedBlockCount: number | null = null;
  private lastOnChainLockDiscoveryAtMs = 0;
  private onChainLockDiscoveryInFlight = false;
  private static readonly ONCHAIN_LOCK_DISCOVERY_INTERVAL_MS = 5 * 60_000;
  private readonly lastObservedDelgAtomsByPool = new Map<
    string,
    { atoms: bigint; observedAtMs: number; blockHeight: number }
  >();
  private readonly blockProductionEvents: Array<{
    timestampMs: number;
    count: number;
    mode: OperatingMode;
  }> = [];

  constructor(host: MainnetSyncHost) {
    this.host = host;
  }

  public deleteIndexerCacheEntry(poolAddress: string): void {
    this.mainnetIndexerCache.delete(poolAddress);
  }

  public recordBlockTipObservation(height: number, timestampSec: number | null): void {
    if (!Number.isFinite(height) || height <= 0) return;
    const roundedHeight = Math.round(height);
    if (timestampSec !== null && Number.isFinite(timestampSec) && timestampSec > 1_600_000_000) {
      this.lastBlockTimestampIso = new Date(timestampSec * 1000).toISOString();
      const last = this.blockTipSamples[this.blockTipSamples.length - 1];
      if (!last || roundedHeight > last.height) {
        this.blockTipSamples.push({ height: roundedHeight, timestampSec });
        // Retain up to 180 samples (~6h of blocks) so observed cadence isn't dominated by 10-block Poisson streaks
        if (this.blockTipSamples.length > 180) {
          this.blockTipSamples.shift();
        }
      }
    }
  }

  public recordBlockProductionEvent(count: number, mode: OperatingMode): void {
    if (!Number.isFinite(count) || count <= 0) return;
    const nowMs = Date.now();
    this.blockProductionEvents.push({ timestampMs: nowMs, count: Math.round(count), mode });
    const cutoff30d = nowMs - 30 * 86_400_000;
    while (
      this.blockProductionEvents.length > 0 &&
      this.blockProductionEvents[0].timestampMs < cutoff30d
    ) {
      this.blockProductionEvents.shift();
    }
  }

  public buildPoolWalletRegistrySnapshot(): PoolWalletRegistryState {
    const state = this.host.getState();
    const walletLockState = this.host.getWalletLockState();
    const opSource = 'live_wallet_rpc' as const;
    const isolation = this.host.getStorageIsolationInfo();
    const mainAddr = this.host.getEffectiveMainWalletForDisplay();
    const coldAddr = this.host.getEffectiveColdAddressForPool();
    const liveWallet = state.liveDaemonWallet;
    const hotAddressForRegistry =
      liveWallet.primaryDepositAddress || 'Open or create hot wallet in wallet-rpc-daemon';
    const delgOwnerForRegistry =
      liveWallet.delegationOwnerAddress ||
      liveWallet.primaryDepositAddress ||
      'Open or create hot wallet in wallet-rpc-daemon';
    const hotMask = liveWallet.walletOpen
      ? `DAEMON-WALLET:${(liveWallet.walletId || 'OPEN').slice(0, 12)}`
      : 'WALLET-RPC-DAEMON (NOT LOADED)';
    const delgMask = liveWallet.walletOpen
      ? 'DAEMON-ACCOUNT-0 (AUTO-HARVEST SIGNER)'
      : 'WALLET-RPC-DAEMON (NOT LOADED)';
    const coldMask = 'EXTERNAL COLD STORAGE (NO LOCAL PRIVATE KEY)';
    const encLabel = 'Official Mintlayer wallet-rpc-daemon SQLite';
    const now = new Date().toISOString();

    return {
      executionMode: opSource,
      executionBadgeLabel: `LIVE wallet-rpc-daemon (${state.sharedNodeDaemon.walletRpcBindAddress})`,
      executionExplanation: `Live Mainnet mode routes staking, funding, and reward harvesting strictly through your local 127.0.0.1 wallet-rpc-daemon (${liveWallet.managedWalletPath}).`,
      storageDisplayPath: `${isolation.windowsDisplayPath}pool-wallet-registry.json`,
      vaultFileDisplayPath: liveWallet.managedWalletPath,
      vaultProtectionLabel: encLabel,
      dpapiActive: false,
      rawPrivateKeysMasked: true,
      lastSyncedAt: now,
      wallets: [
        {
          id: 'reg-wallet-hot',
          role: 'hot_staking',
          label: 'PC Hot Staking Wallet (wallet-rpc-daemon)',
          publicAddress: hotAddressForRegistry,
          maskedKeyRef: hotMask,
          storageLocation: liveWallet.managedWalletPath,
          encryptionStatus: liveWallet.walletOpen
            ? liveWallet.walletLocked || walletLockState === 'locked'
              ? 'wallet-rpc-daemon Encrypted (Locked)'
              : walletLockState === 'unlocked'
                ? 'wallet-rpc-daemon Active (Unlocked)'
                : 'wallet-rpc-daemon Open (Lock Status Unverified)'
            : 'wallet-rpc-daemon Not Loaded',
          operationSource: opSource,
        },
        {
          id: 'reg-wallet-delg',
          role: 'delegation_withdrawal',
          label: 'Self-Delegation Owner (PC Auto-Harvester)',
          publicAddress: delgOwnerForRegistry,
          maskedKeyRef: delgMask,
          storageLocation: liveWallet.managedWalletPath,
          encryptionStatus: 'Owned by PC wallet-rpc-daemon Account 0; Payouts Sweep to Main Wallet',
          operationSource: opSource,
        },
        {
          id: 'reg-wallet-main',
          role: 'main_harvest',
          label: 'Main Wallet Deposit Destination',
          publicAddress: mainAddr,
          maskedKeyRef: 'EXTERNAL DESTINATION (NO LOCAL PRIVATE KEY)',
          storageLocation: `${isolation.windowsDisplayPath}user-profile.json`,
          encryptionStatus: 'Public Bech32m Address Only',
          operationSource: opSource,
        },
        {
          id: 'reg-wallet-cold',
          role: 'cold_decommission',
          label: 'Cold Decommission Wallet (Pledge Recovery)',
          publicAddress: coldAddr,
          maskedKeyRef: coldMask,
          storageLocation: `${isolation.windowsDisplayPath}user-profile.json`,
          encryptionStatus: 'External Cold Storage (Zero Local Private Key)',
          operationSource: opSource,
        },
      ],
      pools: state.pools.map((p) => ({
        poolId: p.id,
        label: p.label,
        poolAddress: p.poolAddress,
        status: p.state,
        pledgeMl: p.pledgeMl,
        selfDelegationMl: p.selfDelegation.stakedMl,
        externalDelegatedMl: p.externalDelegatedMl,
        totalStakeMl: p.totalStakeMl,
        coldDecommissionAddress: p.coldDecommissionAddress,
        delegationId: p.selfDelegation.delegationId,
        unbondingStartHeight: p.unbondingStartHeight ?? null,
        unbondingBlocksRemaining: p.unbondingBlocksRemaining,
        unbondingTotalBlocks: p.unbondingTotalBlocks,
        maskedSigningKeyRef: hotMask,
        operationSource: opSource,
        lastUpdatedAt: p.lastUpdatedAt,
      })),
    };
  }

  public computeDashboardTelemetry(): DashboardTelemetryState {
    const state = this.host.getState();
    const walletLockState = this.host.getWalletLockState();
    const engineStartedAt = this.host.getEngineStartedAt();
    const isInitialBlockDownload = this.host.getIsInitialBlockDownload();
    const autopilotTelemetry = this.host.getAutopilotTelemetry();
    const nowMs = Date.now();
    const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const rs = state.rewardStrategy;
    const lw = state.liveDaemonWallet;
    const rg = state.resourceGuard;

    // 1. Node & Sync Health (strict live reachability on 127.0.0.1)
    const nodeDaemonReachable = this.host.isNodeDaemonReachable();
    const walletDaemonReachable = lw.daemonReachable || this.host.isLiveWalletRpcConnected();

    // 2. Network Pulse (observed average block time from passive tip ring buffer)
    // Require at least 6 samples spanning >= 30 blocks (~1h) so short PoS Poisson streaks
    // (e.g. 10 fast blocks averaging 67.5s) never distort live cadence telemetry.
    let observedAvgBlockTimeSeconds: number | null = null;
    if (this.blockTipSamples.length >= 6) {
      const first = this.blockTipSamples[0];
      const last = this.blockTipSamples[this.blockTipSamples.length - 1];
      const deltaBlocks = last.height - first.height;
      const deltaSec = last.timestampSec - first.timestampSec;
      if (deltaBlocks >= 30 && deltaSec > 0) {
        const avg = deltaSec / deltaBlocks;
        if (avg >= 10 && avg <= 1200) {
          observedAvgBlockTimeSeconds = Number(avg.toFixed(1));
        }
      }
    }
    const currentHeight =
      state.benchmark.liveChainHeight ??
      state.configSync.indexer.liveChainHeight ??
      state.sharedNodeDaemon.chainHeight;

    // 3. Fleet Yield & Block Production
    const totalPledgeMl = Number(activePools.reduce((s, p) => s + p.pledgeMl, 0).toFixed(2));
    const totalCompoundedMl = Number(
      activePools.reduce((s, p) => s + p.compoundedPledgeRewardsMl, 0).toFixed(2)
    );
    const totalSelfDelegatedMl = Number(
      activePools.reduce((s, p) => s + p.selfDelegation.stakedMl, 0).toFixed(2)
    );
    const totalExternalDelegatedMl = Number(
      activePools.reduce((s, p) => s + p.externalDelegatedMl, 0).toFixed(2)
    );
    const totalFleetStakeMl = Number(
      activePools.reduce((s, p) => s + p.totalStakeMl, 0).toFixed(2)
    );
    const perPoolBlocksProduced = state.pools.reduce((s, p) => s + (p.blocksSigned || 0), 0);
    const totalBlocksProduced = Math.max(
      perPoolBlocksProduced,
      this.host.getMainnetAccountTotalBlocksProduced()
    );

    const cut24h = nowMs - 86_400_000;
    const cut7d = nowMs - 7 * 86_400_000;
    const cut30d = nowMs - 30 * 86_400_000;
    let blocks24h = 0;
    let blocks7d = 0;
    let blocks30d = 0;
    for (const ev of this.blockProductionEvents) {
      if (ev.mode !== state.mode) continue;
      if (ev.timestampMs >= cut30d) blocks30d += ev.count;
      if (ev.timestampMs >= cut7d) blocks7d += ev.count;
      if (ev.timestampMs >= cut24h) blocks24h += ev.count;
    }

    const networkTotalStakeMl = state.benchmark.liveNetworkStakeMl ?? 200_000_000;
    const blocksPerMonth = 21_600; // 720 blocks/day * 30 days
    const avgRewardMl = getAverageBlockRewardOverSpan(currentHeight, blocksPerMonth);
    let estMonthlyYieldMl = 0;
    for (const pool of activePools) {
      if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
      if (pool.totalStakeMl <= 0) continue;
      const expectedBlocksMonth = blocksPerMonth * (pool.effectiveBalanceMl / networkTotalStakeMl);
      const grossMonthMl = expectedBlocksMonth * avgRewardMl;
      const costFeeMl = Math.min(grossMonthMl, expectedBlocksMonth * pool.costPerBlockMl);
      const remainder = Math.max(0, grossMonthMl - costFeeMl);
      const marginFeeMl = remainder * (pool.marginRatioPct / 100);
      const delegatorPoolShare = remainder - marginFeeMl;
      const operatorOwnRatio =
        (pool.pledgeMl + pool.compoundedPledgeRewardsMl + pool.selfDelegation.stakedMl) /
        pool.totalStakeMl;
      estMonthlyYieldMl += costFeeMl + marginFeeMl + delegatorPoolShare * operatorOwnRatio;
    }
    estMonthlyYieldMl = Number(estMonthlyYieldMl.toFixed(2));
    const estDailyYieldMl = Number((estMonthlyYieldMl / 30).toFixed(2));

    // 4. Autopilot & Harvest Queue
    const activeHarvestTriggerMl =
      rs.mode === 'hold_and_accumulate' || rs.mode === 'auto_fill_pools'
        ? rs.harvestThresholdMl
        : rs.sweepThresholdMl;
    const activeHarvestTriggerAtoms = mlToAtomsFloor(activeHarvestTriggerMl);
    const resolveHarvestableAtoms = this.host.createAutoHarvestableAtomsResolver
      ? this.host.createAutoHarvestableAtomsResolver()
      : (pool: StakingPool) =>
          mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
    let eligiblePoolCount = 0;
    let inMempoolCooldownCount = 0;
    let latestHarvestMs = 0;
    let latestHarvestIso: string | null = null;
    let totalAutoHarvestedMl = 0;
    for (const pool of state.pools) {
      totalAutoHarvestedMl += pool.selfDelegation.totalHarvestedMl;
      if (pool.selfDelegation.lastHarvestAt) {
        const ts = Date.parse(pool.selfDelegation.lastHarvestAt);
        if (Number.isFinite(ts) && ts > latestHarvestMs) {
          latestHarvestMs = ts;
          latestHarvestIso = pool.selfDelegation.lastHarvestAt;
        }
      }
      if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
      if (!pool.selfDelegation.enabled) continue;
      if (!pool.selfDelegation.delegationId) continue;
      const lastMs = pool.selfDelegation.lastHarvestAt
        ? Date.parse(pool.selfDelegation.lastHarvestAt)
        : 0;
      const pendingStake = this.host.getPendingSelfDelegationTx(pool.poolAddress);
      const hasInFlightStake = Boolean(
        pendingStake &&
          (!pendingStake.ambiguousTimeout ||
            (typeof pendingStake.dispatchedAtMs === 'number' &&
              nowMs - pendingStake.dispatchedAtMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS))
      );
      const inCooldown =
        Boolean(pool.selfDelegation.pendingHarvestTxId) ||
        hasInFlightStake ||
        (Number.isFinite(lastMs) && lastMs > 0 && nowMs - lastMs < 300_000);
      if (inCooldown) {
        inMempoolCooldownCount += 1;
        continue;
      }
      if (resolveHarvestableAtoms(pool) >= activeHarvestTriggerAtoms) {
        eligiblePoolCount += 1;
      }
    }
    const nextBatchCount = Math.min(eligiblePoolCount, AUTOPILOT_MAX_HARVESTS_PER_TICK);
    const remainingAfterNextBatch = Math.max(0, eligiblePoolCount - nextBatchCount);
    const nextAutopilotSyncInSeconds =
      autopilotTelemetry.lastMainnetAutopilotWallMs !== null
        ? Math.max(
            0,
            Math.ceil((autopilotTelemetry.lastMainnetAutopilotWallMs + 30_000 - nowMs) / 1000)
          )
        : null;

    // 5. RPC & Indexer Telemetry (100% passive from existing calls & 120s cache)
    const rpcTelemetry = this.host.getRpcTelemetry();
    let indexerFreshPoolCount = 0;
    let indexerStalePoolCount = 0;
    const activeOnChainCount = activePools.filter(
      (p) => !p.poolAddress.startsWith('pending-tx:')
    ).length;
    for (const cached of this.mainnetIndexerCache.values()) {
      if (nowMs - cached.fetchedAtMs < INDEXER_CACHE_TTL_MS) {
        indexerFreshPoolCount += 1;
      } else {
        indexerStalePoolCount += 1;
      }
    }
    const uncachedActive = Math.max(0, activeOnChainCount - this.mainnetIndexerCache.size);
    if (uncachedActive > 0) {
      indexerStalePoolCount += uncachedActive;
    }

    // 6. Fleet Alerts & Anomalies
    const anomalies: DashboardAnomalyItem[] = [];
    if (rg.lowDiskBrake.emergencyBrakeActive) {
      anomalies.push({
        id: 'low-disk-brake',
        severity: 'critical',
        title: `Low-Disk Emergency Brake (${rg.metrics.ssdFreeGb.toFixed(1)} GB free)`,
        detail: 'Free SSD space dropped under 5 GB — new pool launches paused.',
        targetTab: 'system',
      });
    }
    if (rg.hardwareLimit.liveRamPressureBlocked) {
      anomalies.push({
        id: 'ram-pressure-brake',
        severity: 'critical',
        title: `Live RAM Pressure Gate (${rg.metrics.ramUsedPct}% used)`,
        detail: `RAM exceeded the ${rg.hardwareLimit.liveRamPressureBrakePct}% threshold — new pool creation paused.`,
        targetTab: 'system',
      });
    }
    if (state.safeguards.clockDrift.alertActive) {
      anomalies.push({
        id: 'clock-drift',
        severity: 'critical',
        title: `PoS Clock Drift Exceeded (${(state.safeguards.clockDrift.driftMs / 1000).toFixed(2)}s)`,
        detail: `System clock exceeds Mintlayer ±${(state.safeguards.clockDrift.maxAllowedDriftMs / 1000).toFixed(1)}s PoS slot tolerance — resync Windows Time.`,
        targetTab: 'system',
      });
    }
    const exposedAnom = state.hostExposureAudit?.exposedRpcSockets ?? [];
    if (exposedAnom.length > 0) {
      anomalies.push({
        id: 'exposed-rpc-socket',
        severity: 'critical',
        title: `Exposed Non-Loopback RPC Socket (${exposedAnom.length})`,
        detail: exposedAnom
          .map((s) => `${s.processName} listening on ${s.localAddress}:${s.localPort}`)
          .join('; '),
        targetTab: 'system',
      });
    }
    if (
      state.upsPower &&
      (state.upsPower.powerSource === 'battery' || state.upsPower.powerSource === 'ups')
    ) {
      anomalies.push({
        id: 'power-on-battery',
        severity: state.upsPower.quiesceTriggered ? 'critical' : 'warning',
        title: `Host Running on ${state.upsPower.powerSource.toUpperCase()} Power${state.upsPower.batteryPercent !== null ? ` (${state.upsPower.batteryPercent}%)` : ''}`,
        detail: state.upsPower.quiesceTriggered
          ? 'Critical battery/UPS threshold reached — graceful daemon quiesce triggered.'
          : `Monitoring battery/UPS threshold (${state.upsPower.criticalPowerThresholdPct}%) for safe graceful quiesce.`,
        targetTab: 'system',
      });
    }
    const waitingOnPhase1Ibd =
      state.daemonManager?.status === 'syncing_node' ||
      state.daemonManager?.status === 'starting_node' ||
      (nodeDaemonReachable && isInitialBlockDownload === true);
    if (lw.walletLocked || walletLockState === 'locked') {
      anomalies.push({
        id: 'wallet-locked',
        severity: 'critical',
        title: 'PC Hot Staking Wallet Locked',
        detail: 'Unlock wallet-rpc-daemon in Wallets & Custody to resume signing & harvesting.',
        targetTab: 'wallets',
      });
    } else if (lw.daemonReachable && lw.walletOpen && walletLockState === 'unknown') {
      anomalies.push({
        id: 'wallet-lock-unverified',
        severity: 'warning',
        title: 'PC Hot Wallet Lock Status Unverified',
        detail:
          'Explicitly unlock wallet-rpc-daemon or confirm active staking before creating pools or harvesting.',
        targetTab: 'wallets',
      });
    } else if (!lw.daemonReachable && !waitingOnPhase1Ibd) {
      anomalies.push({
        id: 'daemon-offline',
        severity: 'critical',
        title: 'Local wallet-rpc-daemon Unreachable',
        detail: lw.lastError || `No response on ${state.sharedNodeDaemon.walletRpcBindAddress}.`,
        targetTab: 'system',
      });
    }
    if (state.configSync.coreUpdater.daemonVersionSkewDetected) {
      anomalies.push({
        id: 'daemon-version-skew',
        severity: state.configSync.coreUpdater.daemonVersionSkewCritical ? 'critical' : 'warning',
        title: state.configSync.coreUpdater.daemonVersionSkewCritical
          ? 'Mixed Core <1.5.0 / >=1.5.0 Daemons Detected'
          : 'Mintlayer Core Daemon Version Skew',
        detail:
          state.configSync.coreUpdater.daemonVersionSkewWarning ||
          'node-daemon.exe and wallet-rpc-daemon.exe versions do not match — upgrade both binaries together.',
        targetTab: 'system',
      });
    }
    const coreCompatAnom = state.configSync.coreUpdater.coreCompatibility;
    if (
      state.configSync.coreUpdater.status === 'unsupported_newer_core' ||
      coreCompatAnom?.status === 'unsupported_newer_core' ||
      coreCompatAnom?.status === 'prerelease_blocked'
    ) {
      anomalies.push({
        id: 'core-compatibility-blocked',
        severity: 'critical',
        title: coreCompatAnom?.headline || 'Unsupported Mintlayer Core Version Detected',
        detail:
          coreCompatAnom?.detail ||
          'A Mintlayer Core release outside ML-PoolOps’s tested compatibility range (>=1.5.0 <1.6.0) was detected. Check TheFlyingHotDog/ml-poolops GitHub Releases before upgrading Core.',
        targetTab: 'system',
      });
    }
    const v150Upgrade = state.configSync.coreUpdater.v150UpgradeReadiness;
    if (v150Upgrade?.upgradeRequired && !state.configSync.coreUpdater.daemonVersionSkewCritical) {
      anomalies.push({
        id: 'core-v150-upgrade',
        severity: v150Upgrade.severity === 'critical' ? 'critical' : 'warning',
        title:
          v150Upgrade.blocksRemaining !== null
            ? `Core v1.5.x (${RECOMMENDED_CORE_VERSION}) Upgrade Needed (${v150Upgrade.blocksRemaining.toLocaleString()} blocks to #806,500)`
            : `Core v1.5.x (${RECOMMENDED_CORE_VERSION}) Upgrade Needed Before Block #806,500`,
        detail: v150Upgrade.detail,
        targetTab: 'system',
      });
    }
    if (state.sharedNodeDaemon.syncProgressPct < 100 || isInitialBlockDownload === true) {
      const ibdStalled = Boolean(state.daemonManager?.ibdStallDetected);
      const stalledMins = state.daemonManager?.ibdStalledMinutes ?? 0;
      const stalledHeight = state.daemonManager?.ibdStalledAtHeight ?? state.sharedNodeDaemon.chainHeight;
      const autoRestarts = state.daemonManager?.ibdStallAutoRestartCount ?? 0;
      if (ibdStalled) {
        anomalies.push({
          id: 'ibd-sync-stalled',
          severity: autoRestarts >= 3 ? 'critical' : 'warning',
          title: `Node IBD Sync Stalled (Block #${stalledHeight.toLocaleString()} · ${stalledMins}m)`,
          detail:
            autoRestarts >= 3
              ? `No block progress after ${autoRestarts} graceful restarts (check internet connectivity or peer firewall on TCP 3031, then click Restart Node Safely).`
              : 'Initial Block Download has not advanced for 10+ minutes (common when P2P peers wedge in Core). Click Restart Node Safely to flush LMDB and reconnect fresh peers.',
          targetTab: 'system',
        });
      } else {
        anomalies.push({
          id: 'sync-drift',
          severity: 'warning',
          title: `Node Syncing (${state.sharedNodeDaemon.syncProgressPct.toFixed(1)}%)`,
          detail:
            isInitialBlockDownload === true
              ? 'Initial Block Download (IBD) active — block production, launches, and binary swaps wait until 100% sync. Never force-kill node-daemon during IBD.'
              : 'Block production & new launches wait until shared node-daemon reaches 100% tip sync.',
          targetTab: 'system',
        });
      }
    }
    if (state.safeguards.peerFirewall.peerWarningActive) {
      anomalies.push({
        id: 'low-peers',
        severity: 'warning',
        title: `Low P2P Peer Count (${state.safeguards.peerFirewall.activePeerCount} peers)`,
        detail:
          'Below recommended 4-peer minimum — check Windows Firewall rule for node-daemon.exe (TCP 3031) or router connectivity.',
        targetTab: 'system',
      });
    }
    const pendingColdMap = state.pendingColdDecommissionRequests;
    const pendingColdList = Object.values(pendingColdMap);
    for (const req of pendingColdList) {
      anomalies.push({
        id: `cold-decomm-${req.poolId}`,
        severity: 'warning',
        title: `Cold Decommission Signature Pending (${req.poolLabel})`,
        detail: 'Scan the unsigned PTX QR with Mintlayer AIO Cold Vault to complete decommission.',
        targetTab: 'wallets',
        poolId: req.poolId,
      });
    }
    for (const pool of activePools) {
      if (pool.state === 'DECOMMISSIONING' && !pendingColdMap[pool.poolAddress]) {
        anomalies.push({
          id: `decomm-${pool.id}`,
          severity: 'warning',
          title: `${pool.label} Awaiting Decommission Confirmation`,
          detail: 'Pool decommission initiated — awaiting Cold Vault broadcast & on-chain confirmation.',
          targetTab: 'wallets',
          poolId: pool.id,
        });
      }
      if (pool.state === 'CREATING_POOL') {
        const ageMs = nowMs - Date.parse(pool.createdAt || engineStartedAt.iso);
        if (Number.isFinite(ageMs) && ageMs > 10 * 60_000) {
          anomalies.push({
            id: `stuck-create-${pool.id}`,
            severity: 'warning',
            title: `${pool.label} Confirmation Delayed (>10m)`,
            detail: 'CreateStakePool tx still awaiting block confirmation in wallet-rpc-daemon.',
            targetTab: 'overview',
            poolId: pool.id,
          });
        }
      }
      if (pool.state === 'OVERSATURATED_HOLD') {
        anomalies.push({
          id: `oversat-${pool.id}`,
          severity: 'warning',
          title: `${pool.label} Oversaturated (${pool.saturationPct.toFixed(1)}%)`,
          detail:
            pool.holdPolicy.type === 'indefinite'
              ? `Holding indefinitely (${pool.yieldDilutionPct.toFixed(1)}% yield dilution).`
              : `Hold countdown active before auto-decommission (${pool.yieldDilutionPct.toFixed(1)}% dilution).`,
          targetTab: 'overview',
          poolId: pool.id,
        });
      }
      if (
        pool.state === 'STAKING_ACTIVE' &&
        pool.selfDelegation.enabled &&
        pool.selfDelegation.stakedMl > 0 &&
        pool.selfDelegation.pendingRewardsMl === 0
      ) {
        const refIso = pool.selfDelegation.lastHarvestAt || pool.createdAt;
        const stalledMs = refIso ? nowMs - Date.parse(refIso) : 0;
        if (Number.isFinite(stalledMs) && stalledMs > 48 * 3_600_000) {
          anomalies.push({
            id: `stalled-rewards-${pool.id}`,
            severity: 'warning',
            title: `${pool.label} Stalled Rewards (>48h)`,
            detail: 'No pending self-delegation rewards observed in >48h — verify staking_status & peers.',
            targetTab: 'overview',
            poolId: pool.id,
          });
        }
      }
    }
    if (this.indexer429Count > 0) {
      anomalies.push({
        id: 'indexer-429',
        severity: 'warning',
        title: `Indexer Rate-Limit Hits (${this.indexer429Count} × HTTP 429)`,
        detail:
          'Staggered 120s cache is throttling external requests; local wallet-rpc-daemon balances remain live.',
        targetTab: 'activity',
      });
    }
    if (
      rpcTelemetry.walletRpcErrorCount > 0 &&
      rpcTelemetry.walletRpcLastError &&
      !(waitingOnPhase1Ibd && !walletDaemonReachable)
    ) {
      anomalies.push({
        id: 'rpc-errors',
        severity: 'warning',
        title: `Recent Local RPC Errors (${rpcTelemetry.walletRpcErrorCount})`,
        detail: rpcTelemetry.walletRpcLastError.slice(0, 140),
        targetTab: 'activity',
      });
    }

    return {
      nodeHealth: {
        nodeDaemonReachable,
        walletDaemonReachable,
        isInitialBlockDownload,
        uptimeSeconds: Math.max(0, Math.floor((nowMs - engineStartedAt.ms) / 1000)),
        engineStartedAt: engineStartedAt.iso,
      },
      networkPulse: {
        currentHeight,
        targetBlockTimeSeconds: BLOCK_TIME_SECONDS,
        observedAvgBlockTimeSeconds,
        lastBlockTimestamp: this.lastBlockTimestampIso,
        sampleCount: this.blockTipSamples.length,
      },
      fleetYield: {
        activePoolCount: activePools.length,
        totalPledgeMl,
        totalCompoundedMl,
        totalSelfDelegatedMl,
        totalExternalDelegatedMl,
        totalFleetStakeMl,
        blocks24h,
        blocks7d,
        blocks30d,
        totalBlocksProduced,
        windowSource: 'observed_session',
        estDailyYieldMl,
        estMonthlyYieldMl,
      },
      harvestQueue: {
        eligiblePoolCount,
        nextBatchCount,
        remainingAfterNextBatch,
        inMempoolCooldownCount,
        maxPerTick: AUTOPILOT_MAX_HARVESTS_PER_TICK,
        pacingMs: AUTOPILOT_HARVEST_PACING_MS,
        lastHarvestAt: latestHarvestIso,
        lastBatchDispatchedCount: autopilotTelemetry.lastHarvestBatchDispatched,
        lastBatchRunAt: autopilotTelemetry.lastHarvestBatchRunAt,
        totalAutoHarvestedMl: Number(totalAutoHarvestedMl.toFixed(2)),
        nextAutopilotSyncInSeconds,
      },
      rpcIndexer: {
        walletRpcLastLatencyMs: rpcTelemetry.walletRpcLastLatencyMs,
        walletRpcAvgLatencyMs: rpcTelemetry.walletRpcAvgLatencyMs,
        walletRpcTotalCalls: rpcTelemetry.walletRpcTotalCalls,
        walletRpcErrorCount: rpcTelemetry.walletRpcErrorCount,
        walletRpcLastError: rpcTelemetry.walletRpcLastError,
        walletRpcLastSuccessAt: rpcTelemetry.walletRpcLastSuccessAt,
        nodeRpcLastLatencyMs: rpcTelemetry.nodeRpcLastLatencyMs,
        indexerFreshPoolCount,
        indexerStalePoolCount,
        indexerTotalTrackedPools: this.mainnetIndexerCache.size,
        indexerBatchSizePerTick: INDEXER_MAX_POOLS_PER_TICK,
        indexerCacheTtlSeconds: Math.round(INDEXER_CACHE_TTL_MS / 1000),
        indexerCursorIndex: this.mainnetIndexerCursor,
        indexer429Count: this.indexer429Count,
        indexerErrorCount: this.indexerErrorCount,
        indexerLastBatchDurationMs: this.indexerLastBatchDurationMs,
        indexerLastBatchAt: this.indexerLastBatchAt,
      },
      anomalies: anomalies.slice(0, 12),
    };
  }

  /**
   * Staggered rolling-batch indexer fetcher for external delegation & balance metrics.
   * Prevents 100-250 pool fleets from issuing 200-500 HTTPS requests every 30s tick:
   * - Caches each pool's indexer response for 120s (one Mintlayer block interval).
   * - Refreshes at most `maxPerTick` stale pools per sync using round-robin cursoring,
   *   bounded concurrency (3), and 150ms inter-batch pacing.
   * - Non-refreshed pools reuse cached indexer metrics or fall back cleanly to local wallet-rpc-daemon balances.
   */
  public async fetchStaggeredIndexerMetricsForPools(
    entries: Array<{ poolId: string; delegationId?: string | null }>,
    maxPerTick = INDEXER_MAX_POOLS_PER_TICK
  ): Promise<Map<string, MainnetIndexerPoolMetrics>> {
    const resultMap = new Map<string, MainnetIndexerPoolMetrics>();
    if (entries.length === 0) return resultMap;

    const nowMs = Date.now();
    const staleToFetch: Array<{ poolId: string; delegationId?: string | null }> = [];
    const total = entries.length;
    const startIdx = this.mainnetIndexerCursor % total;
    let inspected = 0;

    for (let offset = 0; offset < total; offset++) {
      const entry = entries[(startIdx + offset) % total];
      const cached = this.mainnetIndexerCache.get(entry.poolId);
      if (cached) {
        resultMap.set(entry.poolId, {
          totalStakeMl: cached.totalStakeMl,
          pledgeMl: cached.pledgeMl,
          initialPledgeMl: cached.initialPledgeMl ?? null,
          delegationBalanceMl: cached.delegationBalanceMl,
          costPerBlockMl: cached.costPerBlockMl,
          marginRatioPct: cached.marginRatioPct,
          decommissionDestination: cached.decommissionDestination,
          decommissioned: cached.decommissioned,
        });
      } else {
        resultMap.set(entry.poolId, {
          totalStakeMl: null,
          pledgeMl: null,
          initialPledgeMl: null,
          delegationBalanceMl: null,
          costPerBlockMl: null,
          marginRatioPct: null,
          decommissionDestination: null,
          decommissioned: null,
        });
      }
      const isStale = !cached || nowMs - cached.fetchedAtMs >= INDEXER_CACHE_TTL_MS;
      if (isStale && staleToFetch.length < maxPerTick) {
        staleToFetch.push(entry);
        inspected = offset + 1;
      }
    }

    if (staleToFetch.length > 0) {
      const batchStartedMs = Date.now();
      this.mainnetIndexerCursor = (startIdx + Math.max(1, inspected)) % total;
      for (let i = 0; i < staleToFetch.length; i += INDEXER_BATCH_CONCURRENCY) {
        if (i > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, INDEXER_BATCH_PACING_MS));
        }
        const chunk = staleToFetch.slice(i, i + INDEXER_BATCH_CONCURRENCY);
        const batchResults = await Promise.all(
          chunk.map(async (item) => {
            const metrics = await probeMainnetPoolAndDelegationIndexer(
              item.poolId,
              item.delegationId
            );
            return { poolId: item.poolId, metrics };
          })
        );
        const fetchedAtMs = Date.now();
        let hitRateLimit = false;
        for (const { poolId, metrics } of batchResults) {
          this.indexer429Count += metrics.http429Count;
          this.indexerErrorCount += metrics.errorCount;
          if (metrics.http429Count > 0) {
            hitRateLimit = true;
          }
          const prior = this.mainnetIndexerCache.get(poolId);
          // Preserve prior non-null cache metrics on transient error/429 instead of clobbering with null
          if (metrics.errorCount > 0 && prior) {
            resultMap.set(poolId, {
              totalStakeMl: prior.totalStakeMl,
              pledgeMl: prior.pledgeMl,
              initialPledgeMl: prior.initialPledgeMl ?? null,
              delegationBalanceMl: prior.delegationBalanceMl,
              costPerBlockMl: prior.costPerBlockMl,
              marginRatioPct: prior.marginRatioPct,
              decommissionDestination: prior.decommissionDestination,
              decommissioned: prior.decommissioned,
            });
          } else if (metrics.errorCount === 0) {
            this.mainnetIndexerCache.set(poolId, {
              fetchedAtMs,
              totalStakeMl: metrics.totalStakeMl,
              pledgeMl: metrics.pledgeMl,
              initialPledgeMl: metrics.initialPledgeMl ?? null,
              delegationBalanceMl: metrics.delegationBalanceMl,
              costPerBlockMl: metrics.costPerBlockMl,
              marginRatioPct: metrics.marginRatioPct,
              decommissionDestination: metrics.decommissionDestination,
              decommissioned: metrics.decommissioned,
            });
            resultMap.set(poolId, {
              totalStakeMl: metrics.totalStakeMl,
              pledgeMl: metrics.pledgeMl,
              initialPledgeMl: metrics.initialPledgeMl ?? null,
              delegationBalanceMl: metrics.delegationBalanceMl,
              costPerBlockMl: metrics.costPerBlockMl,
              marginRatioPct: metrics.marginRatioPct,
              decommissionDestination: metrics.decommissionDestination,
              decommissioned: metrics.decommissioned,
            });
          }
        }
        if (hitRateLimit) {
          break;
        }
      }
      this.indexerLastBatchDurationMs = Math.max(0, Date.now() - batchStartedMs);
      this.indexerLastBatchAt = new Date().toISOString();
    }

    // Prune decommissioned pools no longer on-chain from cache
    const activeIds = new Set(entries.map((e) => e.poolId));
    for (const cachedKey of this.mainnetIndexerCache.keys()) {
      if (!activeIds.has(cachedKey)) {
        this.mainnetIndexerCache.delete(cachedKey);
      }
    }

    return resultMap;
  }

  private async checkPendingTxWithHeight(txId: string): Promise<{
    status: 'confirmed' | 'mempool' | 'not_found' | 'unknown';
    blockHeight: number | null;
  }> {
    if (this.host.checkPendingTxDetails) {
      return this.host.checkPendingTxDetails(txId);
    }
    const status = await this.host.checkPendingTxStatus(txId);
    return { status, blockHeight: null };
  }

  private async reconcilePendingUnbondingLocks(isEpochStale: () => boolean): Promise<void> {
    const state = this.host.getState();
    const pendingLocks = (state.unbondingLocks || []).filter(
      (lk) =>
        lk.status === 'UNBONDING_LOCK' &&
        lk.pendingMempool === true &&
        typeof lk.txHash === 'string' &&
        /^[0-9a-f]{64}$/i.test(lk.txHash.trim())
    );
    if (pendingLocks.length === 0) return;

    const checkedByTx = new Map<
      string,
      { status: 'confirmed' | 'mempool' | 'not_found' | 'unknown'; blockHeight: number | null }
    >();
    let uniqueChecked = 0;

    for (const lock of pendingLocks) {
      if (isEpochStale()) return;
      const cleanTx = lock.txHash.trim().toLowerCase();
      let details = checkedByTx.get(cleanTx);
      if (!details) {
        if (uniqueChecked >= 24) continue;
        uniqueChecked += 1;
        details = await this.checkPendingTxWithHeight(cleanTx);
        if (isEpochStale()) return;
        checkedByTx.set(cleanTx, details);
      }

      if (details.status === 'confirmed') {
        const confirmedHeight =
          details.blockHeight !== null && details.blockHeight > 0
            ? details.blockHeight
            : this.host.hasConfirmedMainnetTipHeight() && this.host.getActiveBlockHeight() > 0
              ? this.host.getActiveBlockHeight()
              : null;
        this.host.confirmDelegationUnbondingLock?.({
          txHash: cleanTx,
          poolId: lock.poolId,
          delegationId: lock.delegationId,
          confirmedHeight,
        });
      } else if (details.status === 'not_found') {
        if (lock.kind === 'delegation_harvest') {
          this.host.rollbackEvictedHarvestTaxEvent?.({
            txHash: cleanTx,
            poolLabel: lock.poolLabel,
            amountMl: lock.amountMl,
            lastHarvestAt: lock.startedAt,
          });
        } else {
          const removed = this.host.removeEvictedUnbondingLock?.(cleanTx);
          if (removed) {
            this.host.appendLog(
              'lifecycle',
              `Removed evicted unbonding lock on ${lock.poolLabel} (${lock.amountMl.toLocaleString()} ML)`,
              `Transaction ${cleanTx.slice(0, 12)}… was evicted / not found in local wallet-rpc-daemon or Mainnet indexer.`,
              'warning',
              undefined,
              lock.poolId
            );
          }
        }
      }
    }
  }

  private async maybeDiscoverOnChainUnbondingLocks(
    quiet: boolean,
    isEpochStale: () => boolean
  ): Promise<void> {
    const state = this.host.getState();
    if (state.mode !== 'mainnet' || this.onChainLockDiscoveryInFlight) return;
    if (resolveIndexerBaseUrl() === null) return;

    const nowMs = Date.now();
    const due =
      !quiet ||
      this.lastOnChainLockDiscoveryAtMs === 0 ||
      nowMs - this.lastOnChainLockDiscoveryAtMs >= MainnetSyncService.ONCHAIN_LOCK_DISCOVERY_INTERVAL_MS;
    if (!due) return;

    const candidateAddresses: string[] = [];
    if (state.vault.mainWalletDepositAddress) {
      candidateAddresses.push(state.vault.mainWalletDepositAddress);
    }
    if (state.vault.coldDecommissionAddress) {
      candidateAddresses.push(state.vault.coldDecommissionAddress);
    }
    if (state.liveDaemonWallet.primaryDepositAddress) {
      candidateAddresses.push(state.liveDaemonWallet.primaryDepositAddress);
    }
    if (state.liveDaemonWallet.delegationOwnerAddress) {
      candidateAddresses.push(state.liveDaemonWallet.delegationOwnerAddress);
    }
    for (const addr of state.liveDaemonWallet.accountAddresses || []) {
      if (addr) candidateAddresses.push(addr);
    }
    for (const p of state.pools) {
      if (p.coldDecommissionAddress) candidateAddresses.push(p.coldDecommissionAddress);
    }
    if (candidateAddresses.length === 0) return;

    this.onChainLockDiscoveryInFlight = true;
    try {
      const tipHeight = this.host.hasConfirmedMainnetTipHeight()
        ? this.host.getActiveBlockHeight()
        : 0;
      const res = await discoverOnChainUnbondingLocks(candidateAddresses, tipHeight);
      if (isEpochStale()) return;
      if (!res.skippedOffline) {
        this.lastOnChainLockDiscoveryAtMs = Date.now();
      }
      if (res.locks.length > 0) {
        this.host.reconcileDiscoveredOnChainUnbondingLocks?.(res.locks, tipHeight);
      }
    } finally {
      this.onChainLockDiscoveryInFlight = false;
    }
  }

  private async resolveStartHeightForDecommPool(
    pool: StakingPool,
    broadcastTxId: string | null,
    fallbackTipHeight: number
  ): Promise<number | null> {
    if (
      typeof pool.unbondingStartHeight === 'number' &&
      Number.isFinite(pool.unbondingStartHeight) &&
      pool.unbondingStartHeight > 0
    ) {
      return Math.round(pool.unbondingStartHeight);
    }
    const state = this.host.getState();
    const poolAddrLower = (pool.poolAddress || '').trim().toLowerCase();
    if (poolAddrLower) {
      const matchingLock = (state.unbondingLocks || []).find(
        (lk) =>
          lk.kind === 'pool_decommission' &&
          typeof lk.startHeight === 'number' &&
          Number.isFinite(lk.startHeight) &&
          lk.startHeight > 0 &&
          (lk.poolId || '').trim().toLowerCase() === poolAddrLower
      );
      if (matchingLock && matchingLock.startHeight !== null) {
        return Math.round(matchingLock.startHeight);
      }
    }
    const cleanTx = (broadcastTxId || '').trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(cleanTx)) {
      const txDetails = await this.checkPendingTxWithHeight(cleanTx);
      if (txDetails.status === 'confirmed' && txDetails.blockHeight !== null && txDetails.blockHeight > 0) {
        return Math.round(txDetails.blockHeight);
      }
    }
    return fallbackTipHeight > 0 ? Math.round(fallbackTipHeight) : null;
  }

  public async syncLiveMainnetFromWalletRpc(quiet = false): Promise<{
    ok: boolean;
    stakingEnabled?: boolean;
    syncedPools?: number;
    syncedDelegations?: number;
    message?: string;
    error?: string;
    state?: OrchestratorState;
  }> {
    const state = this.host.getState();
    if (state.mode !== 'mainnet') {
      return {
        ok: false,
        error: 'Switch to Live Mainnet mode before syncing from local wallet-rpc-daemon.',
      };
    }
    const epoch = this.host.getModeEpoch();
    const isEpochStale = () =>
      this.host.getState().mode !== 'mainnet' || this.host.getModeEpoch() !== epoch;

    // Ensure wallet-rpc-daemon scans any newly mined blocks before querying balances and pools
    await this.host.callLocalMintlayerRpc('wallet', 'wallet_sync', []);
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }
    const walletProbe = await this.host.probeLiveDaemonWallet();
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // O(1) constant local RPC calls regardless of pool count (reuses staking_status from probeLiveDaemonWallet)
    const [poolsRpc, delgsRpc, chainInfoRpc, createdBlocksRpc, peerCountRpc] = await Promise.all([
      this.host.callLocalMintlayerRpc('wallet', 'staking_list_pools', { account: 0 }),
      this.host.callLocalMintlayerRpc('wallet', 'delegation_list_ids', { account: 0 }),
      this.host.callLocalMintlayerRpc('node', 'chainstate_info', []),
      this.host.callLocalMintlayerRpc('wallet', 'staking_list_created_block_ids', { account: 0 }),
      this.host.callLocalMintlayerRpc('node', 'p2p_get_peer_count', []),
    ]);
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Process local node-daemon telemetry (chainstate_info & p2p_get_peer_count) BEFORE
    // early-returning on wallet-RPC failures so node height, IBD, and peer status stay truthful (H7).
    if (chainInfoRpc.ok && chainInfoRpc.result && typeof chainInfoRpc.result === 'object') {
      this.host.setNodeDaemonReachable(true);
      const ci = chainInfoRpc.result as Record<string, unknown>;
      const liveHeight = Number(ci.best_block_height ?? ci.bestBlockHeight ?? 0);
      let rawIbd: unknown = ci.is_initial_block_download ?? ci.isInitialBlockDownload;
      if (typeof rawIbd !== 'boolean') {
        const ibdFallback = await this.host.callLocalMintlayerRpc(
          'node',
          'chainstate_is_initial_block_download',
          [],
          3_000
        );
        if (ibdFallback.ok && typeof ibdFallback.result === 'boolean') {
          rawIbd = ibdFallback.result;
        }
      }
      const networkTip = state.benchmark.liveChainHeight ?? 0;
      const computeIbdPct = (): number => {
        if (Number.isFinite(liveHeight) && liveHeight > 0 && networkTip > 0) {
          return Math.max(1, Math.min(99, Math.round((liveHeight / networkTip) * 100)));
        }
        return Math.max(
          1,
          Math.min(
            99,
            state.sharedNodeDaemon.syncProgressPct > 0 && state.sharedNodeDaemon.syncProgressPct < 100
              ? state.sharedNodeDaemon.syncProgressPct
              : 1
          )
        );
      };
      if (rawIbd === false) {
        this.host.setIsInitialBlockDownload(false);
        state.sharedNodeDaemon.syncProgressPct = 100;
      } else if (rawIbd === true) {
        this.host.setIsInitialBlockDownload(true);
        state.sharedNodeDaemon.syncProgressPct = computeIbdPct();
      } else {
        // Fail closed when IBD flag is omitted — never claim 100% synced blindly (M3)
        this.host.setIsInitialBlockDownload(null);
        state.sharedNodeDaemon.syncProgressPct = computeIbdPct();
      }
      const rawTs = ci.best_block_timestamp ?? ci.bestBlockTimestamp;
      const tsSec =
        typeof rawTs === 'number'
          ? rawTs
          : rawTs &&
              typeof rawTs === 'object' &&
              typeof (rawTs as { timestamp?: unknown }).timestamp === 'number'
            ? (rawTs as { timestamp: number }).timestamp
            : null;
      if (Number.isFinite(liveHeight) && liveHeight > 0) {
        const roundedHeight = Math.round(liveHeight);
        state.sharedNodeDaemon.chainHeight = roundedHeight;
        // Only treat local node height as the Mainnet network tip when the node is confirmed
        // out of IBD (or has genuinely surpassed a previously known tip). Setting benchmark
        // tip to a partial IBD height would make localHeight / tip === 100% (clamped to 99%).
        const prevTip =
          typeof state.benchmark.liveChainHeight === 'number' &&
          Number.isFinite(state.benchmark.liveChainHeight) &&
          state.benchmark.liveChainHeight > 0
            ? state.benchmark.liveChainHeight
            : 0;
        if (rawIbd === false || (prevTip > 0 && roundedHeight > prevTip)) {
          state.benchmark.liveChainHeight = Math.max(roundedHeight, prevTip);
          this.host.setHasConfirmedMainnetTipHeight(true);
        }
        this.recordBlockTipObservation(roundedHeight, tsSec);
      }
    } else {
      this.host.setNodeDaemonReachable(false);
      this.host.setIsInitialBlockDownload(null);
      state.sharedNodeDaemon.syncProgressPct = 0;
    }

    if (
      peerCountRpc.ok &&
      typeof peerCountRpc.result === 'number' &&
      Number.isFinite(peerCountRpc.result)
    ) {
      state.watchdogStatus.peerCount = Math.max(0, Math.round(peerCountRpc.result));
      this.host.setPeerCountRpcState(false, null);
    } else if (this.host.isNodeDaemonReachable()) {
      // Mark peer count explicitly stale/unknown instead of silently holding an old green count
      this.host.setPeerCountRpcState(
        true,
        peerCountRpc.error ||
          'p2p_get_peer_count RPC failed while node-daemon is reachable — peer count is stale.'
      );
    } else {
      state.watchdogStatus.peerCount = 0;
      this.host.setPeerCountRpcState(
        true,
        peerCountRpc.error || 'Local node-daemon is unreachable on 127.0.0.1.'
      );
    }

    // BUG 3: Advance countdowns as soon as confirmed tip height is known — EVEN if wallet-rpc-daemon is offline/unloaded!
    const earlyTipHeight = this.host.hasConfirmedMainnetTipHeight()
      ? this.host.getActiveBlockHeight()
      : 0;
    if (earlyTipHeight > 0) {
      this.host.advanceAllUnbondingCountdownsForHeight?.(earlyTipHeight);
    }

    if ((!walletProbe.ok || !state.liveDaemonWallet.walletOpen) && !poolsRpc.ok && !delgsRpc.ok) {
      await this.reconcilePendingUnbondingLocks(isEpochStale);
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      await this.maybeDiscoverOnChainUnbondingLocks(quiet, isEpochStale);
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      const postEarlyTip = this.host.hasConfirmedMainnetTipHeight()
        ? this.host.getActiveBlockHeight()
        : 0;
      if (postEarlyTip > 0) {
        this.host.advanceAllUnbondingCountdownsForHeight?.(postEarlyTip);
      }
      this.host.recomputeDerivedState();
      return {
        ok: false,
        error:
          walletProbe.error ||
          poolsRpc.error ||
          'No hot wallet is currently loaded in local wallet-rpc-daemon on 127.0.0.1.',
      };
    }

    const stakingStatus = state.liveDaemonWallet.stakingStatus;
    const stakingEnabled = stakingStatus === 'staking';
    const stakingConfirmedPaused =
      stakingStatus === 'paused' || Boolean(state.liveDaemonWallet.walletLocked);

    const rawPools = Array.isArray(poolsRpc.result) ? poolsRpc.result : [];
    const rawDelgs = Array.isArray(delgsRpc.result) ? delgsRpc.result : [];
    const createdBlocksList = Array.isArray(createdBlocksRpc.result)
      ? createdBlocksRpc.result
      : [];
    // M23: Attribute per-pool created blocks when staking_list_created_block_ids entries include pool_id
    const createdBlocksByPool = new Map<string, number>();
    for (const blk of createdBlocksList) {
      if (blk && typeof blk === 'object') {
        const rec = blk as Record<string, unknown>;
        const blkPoolId = String(rec.pool_id || rec.poolId || '').trim();
        if (blkPoolId) {
          createdBlocksByPool.set(blkPoolId, (createdBlocksByPool.get(blkPoolId) ?? 0) + 1);
        }
      }
    }
    if (createdBlocksRpc.ok) {
      this.host.setMainnetAccountTotalBlocksProduced(createdBlocksList.length);
      if (
        this.lastObservedCreatedBlockCount !== null &&
        createdBlocksList.length > this.lastObservedCreatedBlockCount
      ) {
        this.recordBlockProductionEvent(
          createdBlocksList.length - this.lastObservedCreatedBlockCount,
          'mainnet'
        );
      }
      this.lastObservedCreatedBlockCount = createdBlocksList.length;
    }

    // Track ALL Account 0 delegations per pool with exact BigInt atoms so rewards never round up into principal
    const delgsByPool = new Map<
      string,
      Array<{ delegationId: string; balanceMl: number; balanceAtoms: bigint }>
    >();
    for (const item of rawDelgs) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      const poolId = String(d.pool_id || d.poolId || '').trim();
      const delegationId = String(d.delegation_id || d.delegationId || '').trim();
      if (
        !poolId ||
        !delegationId ||
        !validateMintlayerAddress(poolId, ['mpool']).valid ||
        !validateMintlayerAddress(delegationId, ['mdelg']).valid
      ) {
        continue;
      }
      const balObj = d.balance as { decimal?: string } | undefined;
      const rawBal =
        balObj?.decimal ??
        (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
      const balanceAtoms = mlToAtomsFloor(rawBal);
      const balanceMl = atomsToMlNumberFloor(balanceAtoms, 6);
      const list = delgsByPool.get(poolId) ?? [];
      list.push({ delegationId, balanceMl, balanceAtoms });
      delgsByPool.set(poolId, list);
    }

    const pickPrimaryDelegation = (
      poolId: string,
      preferredDelegationId?: string | null
    ): {
      primary?: { delegationId: string; balanceMl: number; balanceAtoms: bigint };
      allIds: string[];
      combinedBalanceMl: number;
      combinedBalanceAtoms: bigint;
    } => {
      const list = delgsByPool.get(poolId) ?? [];
      if (list.length === 0) return { allIds: [], combinedBalanceMl: 0, combinedBalanceAtoms: 0n };
      const allIds = list.map((x) => x.delegationId);
      const combinedAtoms = list.reduce((sum, x) => sum + x.balanceAtoms, 0n);
      const combinedBalanceMl = atomsToMlNumberFloor(combinedAtoms, 6);
      if (preferredDelegationId) {
        const matched = list.find((x) => x.delegationId === preferredDelegationId);
        if (matched) {
          return {
            primary: matched,
            allIds,
            combinedBalanceMl,
            combinedBalanceAtoms: combinedAtoms,
          };
        }
      }
      const sorted = [...list].sort((a, b) =>
        b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
      );
      return {
        primary: sorted[0],
        allIds,
        combinedBalanceMl,
        combinedBalanceAtoms: combinedAtoms,
      };
    };

    // Staggered rolling-batch indexer lookup (max 12 stale pools per background tick, 24 on manual sync)
    const parsedPoolEntries: Array<{
      poolId: string;
      pledgeMl: number;
      pledgeAtoms: bigint;
      initialPledgeAtoms: bigint | null;
      rpcTotalBalanceMl: number | null;
      rpcTotalBalanceAtoms: bigint | null;
      rpcCostPerBlockMl: number | null;
      rpcMarginRatioPct: number | null;
      rpcDecommissionDest: string | null;
      rpcDecommissioned: boolean | null;
      creationTxId: string | null;
      delg?: { delegationId: string; balanceMl: number; balanceAtoms: bigint };
      allDelegationIds: string[];
      combinedOwnedDelgBalMl: number;
      combinedOwnedDelgAtoms: bigint;
    }> = [];
    for (const item of rawPools) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Record<string, unknown>;
      const poolId = String(p.pool_id || p.poolId || '').trim();
      if (!poolId || !validateMintlayerAddress(poolId, ['mpool']).valid) continue;
      const rawInitialPledgeAtoms = parseDecimalToAtoms(p.pledge);
      const parsedPledgeAtoms = parseDecimalToAtoms(p.staker_balance) ?? rawInitialPledgeAtoms;
      const parsedTotalBalAtoms = parseDecimalToAtoms(p.balance);
      const pledgeAtoms =
        parsedPledgeAtoms !== null
          ? parsedPledgeAtoms
          : parsedTotalBalAtoms !== null
            ? parsedTotalBalAtoms
            : mlToAtomsFloor(MIN_PLEDGE_ML);
      const pledgeMl = atomsToMlNumberFloor(pledgeAtoms, 6);
      const rpcTotalBalanceAtoms =
        parsedTotalBalAtoms !== null && parsedTotalBalAtoms > 0n ? parsedTotalBalAtoms : null;
      const rpcTotalBalanceMl =
        rpcTotalBalanceAtoms !== null ? atomsToMlNumberFloor(rpcTotalBalanceAtoms, 6) : null;
      const rpcCostPerBlockMl = parseOptionalDecimal(p.cost_per_block ?? p.costPerBlock);
      const rpcMarginRatioPct = parseMarginRatioPct(
        p.margin_ratio_per_thousand ?? p.marginRatioPerThousand ?? p.margin_ratio
      );
      const rawDecomm = String(
        p.decommission_destination ??
          p.decommission_key ??
          p.decommission_address ??
          p.decommissionDestination ??
          ''
      ).trim();
      const rpcDecommissionDest =
        rawDecomm && validateMintlayerAddress(rawDecomm, ['mtc']).valid ? rawDecomm : null;
      const rpcDecommissioned = typeof p.decommissioned === 'boolean' ? p.decommissioned : null;
      const creationTxId = String(p.creation_tx_id || p.tx_id || '').trim() || null;

      const existingPool = state.pools.find((x) => x.poolAddress === poolId);
      const picked = pickPrimaryDelegation(poolId, existingPool?.selfDelegation.delegationId);
      parsedPoolEntries.push({
        poolId,
        pledgeMl,
        pledgeAtoms,
        initialPledgeAtoms: rawInitialPledgeAtoms,
        rpcTotalBalanceMl,
        rpcTotalBalanceAtoms,
        rpcCostPerBlockMl,
        rpcMarginRatioPct,
        rpcDecommissionDest,
        rpcDecommissioned,
        creationTxId,
        delg: picked.primary,
        allDelegationIds: picked.allIds,
        combinedOwnedDelgBalMl: picked.combinedBalanceMl,
        combinedOwnedDelgAtoms: picked.combinedBalanceAtoms,
      });
    }

    const indexerMetricsByPool = await this.fetchStaggeredIndexerMetricsForPools(
      parsedPoolEntries.map((e) => ({
        poolId: e.poolId,
        delegationId: e.delg?.delegationId,
      })),
      quiet ? INDEXER_MAX_POOLS_PER_TICK : INDEXER_MAX_POOLS_PER_TICK * 2
    );
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    let syncedPools = 0;
    const onChainPoolIds = new Set<string>();
    const syncNowMs = Date.now();
    for (const entry of parsedPoolEntries) {
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      const {
        poolId,
        pledgeAtoms,
        initialPledgeAtoms,
        rpcTotalBalanceMl,
        rpcTotalBalanceAtoms,
        rpcCostPerBlockMl,
        rpcMarginRatioPct,
        rpcDecommissionDest,
        rpcDecommissioned,
        creationTxId,
        delg,
        allDelegationIds,
        combinedOwnedDelgAtoms,
      } = entry;
      onChainPoolIds.add(poolId);

      const idxMetrics = indexerMetricsByPool.get(poolId) ?? {
        totalStakeMl: null,
        pledgeMl: null,
        initialPledgeMl: null,
        delegationBalanceMl: null,
        costPerBlockMl: null,
        marginRatioPct: null,
        decommissionDestination: null,
        decommissioned: null,
      };
      const effectiveStakerBalAtoms =
        idxMetrics.pledgeMl !== null ? mlToAtomsFloor(idxMetrics.pledgeMl) : pledgeAtoms;
      const effectiveInitialPledgeAtoms =
        initialPledgeAtoms ??
        (idxMetrics.initialPledgeMl !== null && idxMetrics.initialPledgeMl !== undefined
          ? mlToAtomsFloor(idxMetrics.initialPledgeMl)
          : null);
      const effectivePledgeAtoms = effectiveStakerBalAtoms;
      const effectivePledgeMl = atomsToMlNumberFloor(effectiveStakerBalAtoms, 6);
      const effectiveCostPerBlockMl = rpcCostPerBlockMl ?? idxMetrics.costPerBlockMl;
      const effectiveMarginRatioPct = rpcMarginRatioPct ?? idxMetrics.marginRatioPct;
      const effectiveDecommissionDest = rpcDecommissionDest ?? idxMetrics.decommissionDestination;
      const effectiveDecommissioned = rpcDecommissioned ?? idxMetrics.decommissioned;
      // ALWAYS prefer live local wallet-rpc-daemon delegation_list_ids balance over stale external indexer cache!
      const effectiveDelgAtoms = delg
        ? delg.balanceAtoms
        : mlToAtomsFloor(idxMetrics.delegationBalanceMl ?? 0);
      const effectiveDelgBalMl = atomsToMlNumberFloor(effectiveDelgAtoms, 6);
      // Fall back to local staking_list_pools `p.balance` when external indexer is offline/429
      const confirmedTotalStakeAtoms =
        idxMetrics.totalStakeMl !== null
          ? mlToAtomsFloor(idxMetrics.totalStakeMl)
          : rpcTotalBalanceAtoms;
      const confirmedTotalStakeMl =
        confirmedTotalStakeAtoms !== null
          ? atomsToMlNumberFloor(confirmedTotalStakeAtoms, 6)
          : rpcTotalBalanceMl;

      let existing = state.pools.find((x) => x.poolAddress === poolId);
      let promotedFromCreating = false;
      if (!existing) {
        // Deterministic CREATING_POOL binding:
        // 1) Strictly match pendingCreationTxId === creationTxId first.
        // 2) If multiple CREATING_POOL entries exist and tx_id is unavailable, match uniquely by immutable
        //    on-chain parameters (pledge, cost_per_block, margin_ratio, decommission_destination) rather than
        //    blindly binding the first CREATING_POOL.
        let pendingMatch: StakingPool | undefined;
        if (creationTxId) {
          pendingMatch = state.pools.find(
            (x) =>
              (x.state === 'CREATING_POOL' || x.poolAddress.startsWith('pending-tx:')) &&
              x.pendingCreationTxId === creationTxId
          );
        }
        if (!pendingMatch) {
          const creatingCandidates = state.pools.filter(
            (x) => x.state === 'CREATING_POOL' || x.poolAddress.startsWith('pending-tx:')
          );
          if (creatingCandidates.length === 1) {
            const sole = creatingCandidates[0];
            const destCompatible =
              !effectiveDecommissionDest ||
              !sole.coldDecommissionAddress ||
              sole.coldDecommissionAddress.trim().toLowerCase() ===
                effectiveDecommissionDest.toLowerCase();
            if (destCompatible) {
              pendingMatch = sole;
            }
          } else if (creatingCandidates.length > 1) {
            const matchedByParams = creatingCandidates.filter((cand) => {
              const pledgeMatches = Math.abs(cand.pledgeMl - effectivePledgeMl) <= 0.01;
              const costMatches =
                effectiveCostPerBlockMl === null ||
                Math.abs(cand.costPerBlockMl - effectiveCostPerBlockMl) <= 0.0001;
              const marginMatches =
                effectiveMarginRatioPct === null ||
                Math.abs(cand.marginRatioPct - effectiveMarginRatioPct) <= 0.05;
              const destMatches =
                !effectiveDecommissionDest ||
                cand.coldDecommissionAddress.trim().toLowerCase() ===
                  effectiveDecommissionDest.toLowerCase();
              return pledgeMatches && costMatches && marginMatches && destMatches;
            });
            if (matchedByParams.length === 1) {
              pendingMatch = matchedByParams[0];
            }
          }
        }
        if (pendingMatch) {
          pendingMatch.poolAddress = poolId;
          pendingMatch.pendingCreationTxId = null;
          existing = pendingMatch;
          promotedFromCreating = true;
        }
      }
      if (existing) {
        // Populate compoundedPledgeRewardsMl accurately on Mainnet (M9):
        // Separate base operator pledge (`pledge`) from accrued rewards (`staker_balance - pledge`).
        const resolvedBasePledgeAtoms =
          effectiveInitialPledgeAtoms !== null && effectiveStakerBalAtoms >= effectiveInitialPledgeAtoms
            ? effectiveInitialPledgeAtoms
            : existing.pledgeMl > 0 && effectiveStakerBalAtoms >= mlToAtomsFloor(existing.pledgeMl)
              ? mlToAtomsFloor(existing.pledgeMl)
              : effectiveStakerBalAtoms;
        const resolvedCompoundedAtoms =
          effectiveStakerBalAtoms > resolvedBasePledgeAtoms
            ? effectiveStakerBalAtoms - resolvedBasePledgeAtoms
            : 0n;
        existing.pledgeMl = atomsToMlNumberFloor(resolvedBasePledgeAtoms, 6);
        existing.compoundedPledgeRewardsMl = atomsToMlNumberFloor(resolvedCompoundedAtoms, 6);
        // Sync immutable on-chain parameters onto existing pool so decommission_destination, cost, and margin are authoritative
        if (effectiveCostPerBlockMl !== null) {
          existing.costPerBlockMl = effectiveCostPerBlockMl;
        }
        if (effectiveMarginRatioPct !== null) {
          existing.marginRatioPct = effectiveMarginRatioPct;
        }
        if (effectiveDecommissionDest) {
          existing.coldDecommissionAddress = effectiveDecommissionDest;
        }
        if (allDelegationIds.length > 0) {
          existing.allDelegationIds = allDelegationIds;
        }
        if (delg) {
          existing.selfDelegation.delegationId = delg.delegationId;
          const pendingStakeRec = this.host.getPendingSelfDelegationTx(poolId);
          let reconciledPendingStakeThisSync = false;
          if (
            pendingStakeRec &&
            pendingStakeRec.delegationId === delg.delegationId &&
            effectiveDelgAtoms >= pendingStakeRec.baselineBalanceAtoms + pendingStakeRec.targetAtoms
          ) {
            // H9: Preserve unharvested rewards and NEVER double-add targetAtoms when principal
            // was already optimistically credited at broadcast time.
            const expectedPrincipalAtoms =
              pendingStakeRec.basePrincipalAtoms !== undefined
                ? pendingStakeRec.basePrincipalAtoms + pendingStakeRec.targetAtoms
                : pendingStakeRec.principalAlreadyCredited
                  ? mlToAtomsFloor(existing.selfDelegation.stakedMl)
                  : mlToAtomsFloor(existing.selfDelegation.stakedMl) + pendingStakeRec.targetAtoms;
            const boundedPrincipalAtoms =
              expectedPrincipalAtoms <= effectiveDelgAtoms
                ? expectedPrincipalAtoms
                : effectiveDelgAtoms;
            existing.selfDelegation.stakedMl = atomsToMlNumberFloor(boundedPrincipalAtoms, 6);
            existing.pendingSelfDelegationTargetMl = null;
            this.host.deletePendingSelfDelegationTx(poolId);
            reconciledPendingStakeThisSync = true;
          } else if (
            pendingStakeRec &&
            pendingStakeRec.delegationId === delg.delegationId &&
            !pendingStakeRec.ambiguousTimeout &&
            pendingStakeRec.txId &&
            typeof pendingStakeRec.dispatchedAtMs === 'number' &&
            syncNowMs - pendingStakeRec.dispatchedAtMs > 180_000
          ) {
            const txStatus = await this.host.checkPendingTxStatus(pendingStakeRec.txId);
            if (isEpochStale()) {
              return {
                ok: false,
                error: 'Aborted Live Mainnet sync due to operating mode change.',
              };
            }
            if (txStatus === 'not_found') {
              const currentPending = this.host.getPendingSelfDelegationTx(poolId);
              if (
                currentPending &&
                currentPending.txId === pendingStakeRec.txId &&
                this.host.deletePendingSelfDelegationTx(poolId) !== false
              ) {
                if (
                  pendingStakeRec.principalAlreadyCredited &&
                  pendingStakeRec.basePrincipalAtoms !== undefined
                ) {
                  existing.selfDelegation.stakedMl = atomsToMlNumberFloor(
                    pendingStakeRec.basePrincipalAtoms,
                    6
                  );
                }
                this.host.rollbackEvictedSelfDelegationStake?.({
                  txHash: pendingStakeRec.txId,
                  targetAtoms: pendingStakeRec.targetAtoms,
                  source: pendingStakeRec.source,
                });
                this.host.appendLog(
                  'rpc',
                  `Cleared evicted delegation_stake tx on ${existing.label}`,
                  `Transaction ${pendingStakeRec.txId.slice(0, 14)}… was not found in mempool or chain after 3m; rolled back optimistic self-delegation principal to ${existing.selfDelegation.stakedMl.toLocaleString()} ML.`,
                  'warning',
                  'delegation_stake',
                  existing.id
                );
              }
            } else if (txStatus === 'confirmed') {
              const expectedPrincipalAtoms =
                pendingStakeRec.basePrincipalAtoms !== undefined
                  ? pendingStakeRec.basePrincipalAtoms + pendingStakeRec.targetAtoms
                  : pendingStakeRec.principalAlreadyCredited
                    ? mlToAtomsFloor(existing.selfDelegation.stakedMl)
                    : mlToAtomsFloor(existing.selfDelegation.stakedMl) + pendingStakeRec.targetAtoms;
              // Guard against external-indexer confirmation while local wallet-rpc-daemon is still 1 block behind:
              // only reconcile early when local delegation_list_ids already reflects >= expectedPrincipalAtoms
              // (e.g., concurrent harvest lowered total balance below baseline+target while principal is intact),
              // or after a 30-minute safety window if an external withdrawal genuinely reduced principal.
              if (
                effectiveDelgAtoms >= expectedPrincipalAtoms ||
                syncNowMs - pendingStakeRec.dispatchedAtMs > 1_800_000
              ) {
                const boundedPrincipalAtoms =
                  expectedPrincipalAtoms <= effectiveDelgAtoms
                    ? expectedPrincipalAtoms
                    : effectiveDelgAtoms;
                existing.selfDelegation.stakedMl = atomsToMlNumberFloor(boundedPrincipalAtoms, 6);
                existing.pendingSelfDelegationTargetMl = null;
                this.host.deletePendingSelfDelegationTx(poolId);
                reconciledPendingStakeThisSync = true;
              }
            }
          }

          let baseStakeAtoms =
            existing.selfDelegation.stakedMl > 0
              ? mlToAtomsFloor(existing.selfDelegation.stakedMl)
              : effectiveDelgAtoms;

          const activePendingStake = this.host.getPendingSelfDelegationTx(poolId);
          const prevDelgObs = this.lastObservedDelgAtomsByPool.get(poolId);
          const currentTipH = this.host.getActiveBlockHeight();
          // H10: Fall back to persisted stakedMl + pendingRewardsMl on first sync after restart
          // so offline external self-delegation top-ups are still reconciled instead of auto-harvested.
          const persistedLastMs = Date.parse(existing.lastUpdatedAt || '');
          const effectiveBaselineObs =
            prevDelgObs ??
            (existing.selfDelegation.stakedMl > 0
              ? {
                  atoms:
                    mlToAtomsFloor(existing.selfDelegation.stakedMl) +
                    mlToAtomsFloor(Math.max(0, existing.selfDelegation.pendingRewardsMl || 0)),
                  observedAtMs: Number.isFinite(persistedLastMs) ? persistedLastMs : syncNowMs,
                  blockHeight: currentTipH,
                }
              : null);

          // H10: Reconcile external self-delegation withdrawals & top-ups so external withdrawals don't
          // freeze reward tracking forever and external capital top-ups are NOT auto-harvested as taxable income.
          // Skip in the same tick that we just reconciled our own confirmed pending delegation_stake!
          if (
            !existing.selfDelegation.pendingHarvestTxId &&
            !activePendingStake &&
            !reconciledPendingStakeThisSync
          ) {
            if (effectiveDelgAtoms < baseStakeAtoms) {
              const dropMl = atomsToMlNumberFloor(baseStakeAtoms - effectiveDelgAtoms, 6);
              baseStakeAtoms = effectiveDelgAtoms;
              existing.selfDelegation.stakedMl = atomsToMlNumberFloor(baseStakeAtoms, 6);
              if (dropMl >= 0.01) {
                this.host.appendLog(
                  'harvest',
                  `Reconciled external self-delegation withdrawal (-${dropMl.toLocaleString()} ML) on ${existing.label}`,
                  `Adjusted tracked self-delegation principal to ${existing.selfDelegation.stakedMl.toLocaleString()} ML so reward tracking resumes accurately.`,
                  'info',
                  undefined,
                  existing.id
                );
              }
            } else if (effectiveBaselineObs && effectiveDelgAtoms > effectiveBaselineObs.atoms) {
              const deltaAtoms = effectiveDelgAtoms - effectiveBaselineObs.atoms;
              const elapsedBlocks = Math.max(
                1,
                prevDelgObs && currentTipH > prevDelgObs.blockHeight
                  ? currentTipH - prevDelgObs.blockHeight
                  : Math.ceil(
                      Math.max(1, syncNowMs - effectiveBaselineObs.observedAtMs) /
                        (BLOCK_TIME_SECONDS * 1000)
                    )
              );
              const blockRewardMl = Math.max(1, getBlockRewardMl(currentTipH));
              const netStakeMl = state.benchmark.liveNetworkStakeMl ?? 200_000_000;
              const poolShare = Math.min(
                1,
                Math.max(0.0001, (existing.totalStakeMl || 40_000) / Math.max(1, netStakeMl))
              );
              const maxPlausibleBlocks = Math.max(2, Math.ceil(elapsedBlocks * poolShare * 6) + 2);
              const maxPlausibleRewardMl = maxPlausibleBlocks * blockRewardMl;
              if (deltaAtoms > mlToAtomsFloor(maxPlausibleRewardMl)) {
                const topUpMl = atomsToMlNumberFloor(deltaAtoms, 6);
                baseStakeAtoms =
                  baseStakeAtoms + deltaAtoms > effectiveDelgAtoms
                    ? effectiveDelgAtoms
                    : baseStakeAtoms + deltaAtoms;
                existing.selfDelegation.stakedMl = atomsToMlNumberFloor(baseStakeAtoms, 6);
                this.host.appendLog(
                  'harvest',
                  `Detected external self-delegation top-up (+${topUpMl.toLocaleString()} ML) on ${existing.label}`,
                  `Adjusted principal to ${existing.selfDelegation.stakedMl.toLocaleString()} ML so deposited capital is never auto-harvested as taxable reward income.`,
                  'warning',
                  undefined,
                  existing.id
                );
              }
            }
          }
          this.lastObservedDelgAtomsByPool.set(poolId, {
            atoms: effectiveDelgAtoms,
            observedAtMs: syncNowMs,
            blockHeight: currentTipH,
          });

          existing.selfDelegation.stakedMl = atomsToMlNumberFloor(baseStakeAtoms, 6);
          const rawPendingAtoms =
            effectiveDelgAtoms > baseStakeAtoms ? effectiveDelgAtoms - baseStakeAtoms : 0n;
          const rawPending = atomsToMlNumberFloor(rawPendingAtoms, 6);
          const lastHarvestMs = existing.selfDelegation.lastHarvestAt
            ? Date.parse(existing.selfDelegation.lastHarvestAt)
            : 0;
          const harvestElapsedMs =
            Number.isFinite(lastHarvestMs) && lastHarvestMs > 0
              ? syncNowMs - lastHarvestMs
              : Infinity;

          if (existing.selfDelegation.pendingHarvestTxId) {
            const preBalAtoms =
              existing.selfDelegation.preHarvestBalanceMl !== null &&
              existing.selfDelegation.preHarvestBalanceMl !== undefined
                ? mlToAtomsFloor(existing.selfDelegation.preHarvestBalanceMl)
                : null;
            const pendingAmtAtoms = mlToAtomsFloor(
              existing.selfDelegation.pendingHarvestAmountMl ?? 0
            );
            const minDropAtoms =
              pendingAmtAtoms / 2n > 10_000_000n ? pendingAmtAtoms / 2n : 10_000_000n;
            const balanceConfirmedDropped =
              (preBalAtoms !== null &&
                preBalAtoms > minDropAtoms &&
                effectiveDelgAtoms <= preBalAtoms - minDropAtoms) ||
              rawPendingAtoms < minDropAtoms;

            const pendingHarvestTxId = existing.selfDelegation.pendingHarvestTxId;
            const isSyntheticPendingHarvest = pendingHarvestTxId.startsWith('pending-harvest-');
            let earlyConfirmedTxDetails: {
              status: 'confirmed' | 'mempool' | 'not_found' | 'unknown';
              blockHeight: number | null;
            } | null = null;
            if (
              !balanceConfirmedDropped &&
              !isSyntheticPendingHarvest &&
              harvestElapsedMs >= 120_000 &&
              harvestElapsedMs <= 1_800_000
            ) {
              const checked = await this.checkPendingTxWithHeight(pendingHarvestTxId);
              if (isEpochStale()) {
                return {
                  ok: false,
                  error: 'Aborted Live Mainnet sync due to operating mode change.',
                };
              }
              const localBalanceOrChainCaughtUp =
                preBalAtoms === null ||
                effectiveDelgAtoms !== preBalAtoms ||
                (checked.blockHeight !== null &&
                  checked.blockHeight > 0 &&
                  state.sharedNodeDaemon.chainHeight >= checked.blockHeight);
              if (checked.status === 'confirmed' && localBalanceOrChainCaughtUp) {
                earlyConfirmedTxDetails = checked;
              }
            }

            if (balanceConfirmedDropped || earlyConfirmedTxDetails) {
              const confirmedPendingTxId = pendingHarvestTxId;
              let resolvedConfirmHeight: number | null = this.host.hasConfirmedMainnetTipHeight()
                ? this.host.getActiveBlockHeight()
                : null;
              if (
                earlyConfirmedTxDetails?.blockHeight !== null &&
                earlyConfirmedTxDetails?.blockHeight !== undefined &&
                earlyConfirmedTxDetails.blockHeight > 0
              ) {
                resolvedConfirmHeight = earlyConfirmedTxDetails.blockHeight;
              } else if (
                !earlyConfirmedTxDetails &&
                /^[0-9a-f]{64}$/i.test(confirmedPendingTxId.trim())
              ) {
                const txDetails = await this.checkPendingTxWithHeight(confirmedPendingTxId);
                if (isEpochStale()) {
                  return {
                    ok: false,
                    error: 'Aborted Live Mainnet sync due to operating mode change.',
                  };
                }
                if (txDetails.blockHeight !== null && txDetails.blockHeight > 0) {
                  resolvedConfirmHeight = txDetails.blockHeight;
                }
              }
              existing.selfDelegation.pendingHarvestTxId = null;
              existing.selfDelegation.preHarvestBalanceMl = null;
              existing.selfDelegation.pendingHarvestAmountMl = null;
              existing.selfDelegation.pendingHarvestCountedAsSwept = null;
              existing.selfDelegation.pendingRewardsMl = rawPending;
              this.host.confirmDelegationUnbondingLock?.({
                txHash: confirmedPendingTxId,
                poolId: existing.poolAddress || existing.id,
                delegationId: existing.selfDelegation.delegationId,
                confirmedHeight: resolvedConfirmHeight,
              });
            } else if (harvestElapsedMs > 1_800_000) {
              const pendingTxId = existing.selfDelegation.pendingHarvestTxId;
              const isSyntheticSentinel = pendingTxId.startsWith('pending-harvest-');
              const txDetails = isSyntheticSentinel
                ? { status: 'not_found' as const, blockHeight: null }
                : await this.checkPendingTxWithHeight(pendingTxId);
              const txStatus = txDetails.status;
              if (isEpochStale()) {
                return {
                  ok: false,
                  error: 'Aborted Live Mainnet sync due to operating mode change.',
                };
              }
              if (txStatus === 'not_found' || txStatus === 'confirmed') {
                // H11: Roll back optimistic harvest accounting & unconfirmed tax row when tx was evicted / not found
                if (txStatus === 'not_found') {
                  const rollbackAmtMl = existing.selfDelegation.pendingHarvestAmountMl ?? 0;
                  const rollbackAtoms = mlToAtomsFloor(rollbackAmtMl);
                  if (rollbackAtoms > 0n) {
                    const prevTotalH = mlToAtomsFloor(existing.selfDelegation.totalHarvestedMl);
                    existing.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
                      prevTotalH > rollbackAtoms ? prevTotalH - rollbackAtoms : 0n,
                      6
                    );
                    // Only decrement totalSweptToMainWalletMl if this harvest was actually counted as swept
                    // (never corrupt totalSweptToMainWalletMl on Hold-mode PC Staging Wallet harvests!)
                    const countedAsSwept =
                      existing.selfDelegation.pendingHarvestCountedAsSwept !== undefined &&
                      existing.selfDelegation.pendingHarvestCountedAsSwept !== null
                        ? existing.selfDelegation.pendingHarvestCountedAsSwept
                        : state.rewardStrategy.mode === 'sweep_to_wallet';
                    if (countedAsSwept) {
                      const prevSwept = mlToAtomsFloor(state.rewardStrategy.totalSweptToMainWalletMl);
                      state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
                        prevSwept > rollbackAtoms ? prevSwept - rollbackAtoms : 0n,
                        6
                      );
                    }
                    this.host.rollbackEvictedHarvestTaxEvent?.({
                      txHash: isSyntheticSentinel ? null : pendingTxId,
                      poolLabel: existing.label,
                      amountMl: rollbackAmtMl,
                      lastHarvestAt: existing.selfDelegation.lastHarvestAt,
                    });
                  }
                }
                if (txStatus === 'confirmed') {
                  const confirmedHeight =
                    txDetails.blockHeight !== null && txDetails.blockHeight > 0
                      ? txDetails.blockHeight
                      : this.host.hasConfirmedMainnetTipHeight()
                        ? this.host.getActiveBlockHeight()
                        : null;
                  this.host.confirmDelegationUnbondingLock?.({
                    txHash: pendingTxId,
                    poolId: existing.poolAddress || existing.id,
                    delegationId: existing.selfDelegation.delegationId,
                    confirmedHeight,
                  });
                }
                existing.selfDelegation.pendingHarvestTxId = null;
                existing.selfDelegation.preHarvestBalanceMl = null;
                existing.selfDelegation.pendingHarvestAmountMl = null;
                existing.selfDelegation.pendingHarvestCountedAsSwept = null;
                existing.selfDelegation.pendingRewardsMl = rawPending;
                this.host.appendLog(
                  'harvest',
                  isSyntheticSentinel
                    ? `Cleared unconfirmed harvest sentinel on ${existing.label} after 30m (no tx_id returned)`
                    : `Cleared pending harvest tx on ${existing.label} after verified ${txStatus} status`,
                  isSyntheticSentinel
                    ? 'Balance did not drop after 30 minutes and daemon returned no tx_id; rolled back optimistic harvest total and re-enabled harvesting.'
                    : `Verified transaction ${pendingTxId} status = ${txStatus}${txStatus === 'not_found' ? ' (rolled back unconfirmed harvest accounting)' : ''} before re-enabling reward harvesting.`,
                  txStatus === 'not_found' ? 'warning' : 'info',
                  undefined,
                  existing.id
                );
              } else {
                // Still in mempool or status unverifiable: keep pendingHarvestTxId set and deduct only pending harvest amount
                existing.selfDelegation.pendingRewardsMl =
                  pendingAmtAtoms > 0n && rawPendingAtoms > pendingAmtAtoms
                    ? atomsToMlNumberFloor(rawPendingAtoms - pendingAmtAtoms, 6)
                    : 0;
              }
            } else {
              // Still confirming in mempool — deduct only pending harvest amount so cap-preserving compounded rewards stay visible
              existing.selfDelegation.pendingRewardsMl =
                pendingAmtAtoms > 0n && rawPendingAtoms > pendingAmtAtoms
                  ? atomsToMlNumberFloor(rawPendingAtoms - pendingAmtAtoms, 6)
                  : 0;
            }
          } else {
            existing.selfDelegation.pendingRewardsMl = rawPending;
          }
          existing.selfDelegation.enabled =
            effectiveDelgAtoms > 0n || (Boolean(activePendingStake) && baseStakeAtoms > 0n);
        } else {
          // Handle mempool eviction rollback when a brand-new delegation slot has not appeared in delegation_list_ids yet
          const pendingStakeRec = this.host.getPendingSelfDelegationTx(poolId);
          if (
            pendingStakeRec &&
            !pendingStakeRec.ambiguousTimeout &&
            pendingStakeRec.txId &&
            typeof pendingStakeRec.dispatchedAtMs === 'number' &&
            syncNowMs - pendingStakeRec.dispatchedAtMs > 180_000
          ) {
            const txStatus = await this.host.checkPendingTxStatus(pendingStakeRec.txId);
            if (isEpochStale()) {
              return {
                ok: false,
                error: 'Aborted Live Mainnet sync due to operating mode change.',
              };
            }
            if (txStatus === 'not_found') {
              const currentPending = this.host.getPendingSelfDelegationTx(poolId);
              if (
                currentPending &&
                currentPending.txId === pendingStakeRec.txId &&
                this.host.deletePendingSelfDelegationTx(poolId) !== false
              ) {
                if (
                  pendingStakeRec.principalAlreadyCredited &&
                  pendingStakeRec.basePrincipalAtoms !== undefined
                ) {
                  existing.selfDelegation.stakedMl = atomsToMlNumberFloor(
                    pendingStakeRec.basePrincipalAtoms,
                    6
                  );
                  existing.selfDelegation.enabled = pendingStakeRec.basePrincipalAtoms > 0n;
                }
                this.host.rollbackEvictedSelfDelegationStake?.({
                  txHash: pendingStakeRec.txId,
                  targetAtoms: pendingStakeRec.targetAtoms,
                  source: pendingStakeRec.source,
                });
                this.host.appendLog(
                  'rpc',
                  `Cleared evicted delegation_stake tx on ${existing.label}`,
                  `Transaction ${pendingStakeRec.txId.slice(0, 14)}… was not found in mempool or chain after 3m; rolled back optimistic self-delegation principal to ${existing.selfDelegation.stakedMl.toLocaleString()} ML.`,
                  'warning',
                  'delegation_stake',
                  existing.id
                );
              }
            }
          }
        }
        if (confirmedTotalStakeAtoms !== null) {
          const trackedSelfAtoms =
            mlToAtomsFloor(existing.selfDelegation.stakedMl) +
            mlToAtomsFloor(existing.selfDelegation.pendingRewardsMl);
          // Exclude unconfirmed mempool optimistic self-delegation credit from confirmed owned stake
          // so confirmed externalDelegatedMl is never falsely reduced while a top-up is in mempool.
          const unconfirmedPendingRec = this.host.getPendingSelfDelegationTx(poolId);
          const unconfirmedCreditAtoms =
            unconfirmedPendingRec &&
            !unconfirmedPendingRec.ambiguousTimeout &&
            unconfirmedPendingRec.principalAlreadyCredited
              ? unconfirmedPendingRec.targetAtoms
              : 0n;
          const confirmedTrackedSelfAtoms =
            trackedSelfAtoms > unconfirmedCreditAtoms
              ? trackedSelfAtoms - unconfirmedCreditAtoms
              : 0n;
          let totalOwnedSelfAtoms =
            effectiveDelgAtoms > combinedOwnedDelgAtoms
              ? effectiveDelgAtoms
              : combinedOwnedDelgAtoms;
          if (confirmedTrackedSelfAtoms > totalOwnedSelfAtoms) {
            totalOwnedSelfAtoms = confirmedTrackedSelfAtoms;
          }
          const operatorOwnedAtoms = effectivePledgeAtoms + totalOwnedSelfAtoms;
          const externalAtoms =
            confirmedTotalStakeAtoms > operatorOwnedAtoms
              ? confirmedTotalStakeAtoms - operatorOwnedAtoms
              : 0n;
          existing.externalDelegatedMl = atomsToMlNumberFloor(externalAtoms, 2);
          existing.lastSaturationConfirmedAtMs = syncNowMs;
        }
        const perPoolBlocks = createdBlocksByPool.get(poolId);
        if (perPoolBlocks !== undefined) {
          existing.blocksSigned = perPoolBlocks;
        } else if (createdBlocksList.length > 0 && rawPools.length === 1) {
          existing.blocksSigned = createdBlocksList.length;
        }
        if (effectiveDecommissioned === true) {
          const tipH = this.host.hasConfirmedMainnetTipHeight()
            ? this.host.getActiveBlockHeight()
            : 0;
          const preservedStartH =
            typeof existing.unbondingStartHeight === 'number' &&
            Number.isFinite(existing.unbondingStartHeight) &&
            existing.unbondingStartHeight > 0
              ? existing.unbondingStartHeight
              : null;
          if (existing.state !== 'UNBONDING_LOCK' && existing.state !== 'SWEPT_COMPLETE') {
            const broadcastMeta = this.host.getBroadcastColdDecommMeta?.(poolId) ?? null;
            const resolvedStartH = await this.resolveStartHeightForDecommPool(
              existing,
              broadcastMeta?.txId ?? null,
              tipH
            );
            if (isEpochStale()) {
              return {
                ok: false,
                error: 'Aborted Live Mainnet sync due to operating mode change.',
              };
            }
            existing.state = 'UNBONDING_LOCK';
            existing.unbondingStartHeight = resolvedStartH;
            existing.unbondingTotalBlocks = UNBONDING_BLOCKS;
            existing.unbondingBlocksRemaining =
              tipH > 0 && existing.unbondingStartHeight !== null
                ? Math.max(0, UNBONDING_BLOCKS - Math.max(0, tipH - existing.unbondingStartHeight))
                : UNBONDING_BLOCKS;
            existing.holdRemainingSeconds = null;
            existing.oversaturationDeadlineMs = null;
            existing.externalDelegatedMl = 0;
            const hasDeferred = this.host.hasDeferredColdSweep(poolId);
            this.host.clearPendingColdRequest(poolId);
            if (
              hasDeferred ||
              (existing.selfDelegation.enabled &&
                existing.selfDelegation.delegationId &&
                (existing.selfDelegation.stakedMl > 0 ||
                  existing.selfDelegation.pendingRewardsMl > 0))
            ) {
              await this.host.executeDeferredSelfDelegationSweepForPool(
                existing,
                'Post-decommission'
              );
              if (isEpochStale()) {
                return {
                  ok: false,
                  error: 'Aborted Live Mainnet sync due to operating mode change.',
                };
              }
            }
            // H12: Always record pool_decommission tax event when transitioning into UNBONDING_LOCK
            const decommTotalMl = atomsToMlNumberFloor(
              mlToAtomsFloor(existing.pledgeMl) + mlToAtomsFloor(existing.compoundedPledgeRewardsMl),
              6
            );
            this.host.recordTaxEvent(
              'pool_decommission',
              existing.label,
              decommTotalMl,
              broadcastMeta?.feeMl ?? 0,
              broadcastMeta?.outputAddress || existing.coldDecommissionAddress,
              'Confirmed on-chain pool decommission — entered 7,200-block unbonding lock.',
              broadcastMeta?.txId || ''
            );
          } else if (existing.state === 'UNBONDING_LOCK' && preservedStartH !== null) {
            // Preserve persisted unbondingStartHeight strictly across syncs — never reset it
            existing.unbondingStartHeight = preservedStartH;
          }
        } else if (promotedFromCreating) {
          const startedNow = stakingEnabled || (await this.host.ensureMainnetStakingStarted());
          if (isEpochStale()) {
            return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
          }
          existing.state = startedNow ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
          this.host.appendLog(
            'lifecycle',
            `${existing.label} confirmed on Mainnet (${poolId})`,
            `Bound on-chain pool ID from wallet-rpc-daemon. Block signing: ${startedNow ? 'ACTIVE' : 'PAUSED'}.`,
            'success',
            'staking_list_pools',
            existing.id
          );
        } else if (
          existing.state !== 'DECOMMISSIONING' &&
          existing.state !== 'UNBONDING_LOCK' &&
          existing.state !== 'OVERSATURATED_HOLD'
        ) {
          if (stakingEnabled) {
            existing.state = 'STAKING_ACTIVE';
          } else if (stakingConfirmedPaused) {
            existing.state = 'PAUSED_MAINTENANCE';
          }
          // When stakingStatus === 'unknown' (transient RPC error while unlocked), preserve existing pool state
        }
        this.host.recalcPoolMetrics(existing);
      } else {
        const nextNum = this.host.getNextPoolNumber();
        const cfg = state.globalConfig;
        const ownedSelfAtoms =
          effectiveDelgAtoms > combinedOwnedDelgAtoms
            ? effectiveDelgAtoms
            : combinedOwnedDelgAtoms;
        const extDelegated =
          confirmedTotalStakeAtoms !== null
            ? atomsToMlNumberFloor(
                confirmedTotalStakeAtoms > effectivePledgeAtoms + ownedSelfAtoms
                  ? confirmedTotalStakeAtoms - effectivePledgeAtoms - ownedSelfAtoms
                  : 0n,
                2
              )
            : 0;
        const createdBasePledgeAtoms =
          effectiveInitialPledgeAtoms !== null && effectiveStakerBalAtoms >= effectiveInitialPledgeAtoms
            ? effectiveInitialPledgeAtoms
            : effectiveStakerBalAtoms;
        const createdCompoundedAtoms =
          effectiveStakerBalAtoms > createdBasePledgeAtoms
            ? effectiveStakerBalAtoms - createdBasePledgeAtoms
            : 0n;
        const created = this.host.createMainnetPoolObject({
          index: nextNum,
          poolAddress: poolId,
          pledgeMl: atomsToMlNumberFloor(createdBasePledgeAtoms, 6),
          selfDelegationMl: effectiveDelgBalMl,
          externalDelegatedMl: extDelegated,
          costPerBlockMl: effectiveCostPerBlockMl ?? cfg.defaultCostPerBlockMl,
          marginRatioPct: effectiveMarginRatioPct ?? cfg.defaultMarginRatioPct,
          oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
          holdPolicy: cfg.defaultHoldPolicy,
          coldDecommissionAddress:
            effectiveDecommissionDest || this.host.getEffectiveColdAddressForPool(),
          delegationId: delg?.delegationId ?? null,
          state:
            effectiveDecommissioned === true
              ? 'UNBONDING_LOCK'
              : stakingEnabled
                ? 'STAKING_ACTIVE'
                : 'PAUSED_MAINTENANCE',
        });
        created.compoundedPledgeRewardsMl = atomsToMlNumberFloor(createdCompoundedAtoms, 6);
        created.allDelegationIds = allDelegationIds;
        const perPoolCreatedBlocks = createdBlocksByPool.get(poolId);
        created.blocksSigned =
          perPoolCreatedBlocks !== undefined
            ? perPoolCreatedBlocks
            : rawPools.length === 1
              ? createdBlocksList.length
              : 0;
        if (effectiveDecommissioned === true) {
          const tipH = this.host.hasConfirmedMainnetTipHeight()
            ? this.host.getActiveBlockHeight()
            : 0;
          const resolvedStartH = await this.resolveStartHeightForDecommPool(created, null, tipH);
          if (isEpochStale()) {
            return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
          }
          created.unbondingStartHeight = resolvedStartH;
          created.unbondingTotalBlocks = UNBONDING_BLOCKS;
          created.unbondingBlocksRemaining =
            tipH > 0 && created.unbondingStartHeight !== null
              ? Math.max(0, UNBONDING_BLOCKS - Math.max(0, tipH - created.unbondingStartHeight))
              : UNBONDING_BLOCKS;
        }
        if (confirmedTotalStakeMl !== null) {
          created.lastSaturationConfirmedAtMs = syncNowMs;
        }
        this.host.recalcPoolMetrics(created);
        state.pools.push(created);
      }
      syncedPools += 1;
    }

    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Complete any pending Mainnet self-delegation setup (delegation_create -> delegation_stake)
    // once its pool has confirmed on-chain and wallet-rpc-daemon is unlocked (staggered per tick, serialized).
    const poolsNeedingSelfDelg = state.pools.filter(
      (p) => (p.pendingSelfDelegationTargetMl ?? 0) > 0 && !p.poolAddress.startsWith('pending-tx:')
    );
    if (poolsNeedingSelfDelg.length > 0) {
      await this.host.withMainnetTxLock(async () => {
        let selfDelgAdvancesThisTick = 0;
        for (const pool of poolsNeedingSelfDelg) {
          if (isEpochStale()) return;
          if (selfDelgAdvancesThisTick >= SELF_DELEGATION_MAX_ADVANCES_PER_TICK) break;
          if ((pool.pendingSelfDelegationTargetMl ?? 0) <= 0) continue;
          if (selfDelgAdvancesThisTick > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, SELF_DELEGATION_PACING_MS));
            if (isEpochStale()) return;
          }
          await this.host.advancePendingMainnetSelfDelegation(pool);
          selfDelgAdvancesThisTick += 1;
        }
      });
    }

    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Independent pending-mempool lock reconciliation (BUG 4 & 5) + throttled on-chain UTXO lock discovery (BUG 1)
    await this.reconcilePendingUnbondingLocks(isEpochStale);
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }
    await this.maybeDiscoverOnChainUnbondingLocks(quiet, isEpochStale);
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Reconcile DECOMMISSIONING & externally decommissioned pools broadcast directly to Mainnet
    // and advance real-block 7,200-block UNBONDING_LOCK countdowns ONLY when confirmed Mainnet height is known.
    const liveTipHeight = this.host.hasConfirmedMainnetTipHeight()
      ? this.host.getActiveBlockHeight()
      : 0;
    for (const pool of state.pools) {
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      const broadcastMeta = this.host.getBroadcastColdDecommMeta?.(pool.poolAddress) ?? null;
      let externallyDecommissioned = false;
      if (
        poolsRpc.ok &&
        !onChainPoolIds.has(pool.poolAddress) &&
        broadcastMeta === null &&
        (pool.state === 'STAKING_ACTIVE' ||
          pool.state === 'PAUSED_MAINTENANCE' ||
          pool.state === 'OVERSATURATED_HOLD') &&
        validateMintlayerAddress(pool.poolAddress, ['mpool']).valid &&
        resolveIndexerBaseUrl() !== null
      ) {
        const poolIdx = await probeMainnetPoolAndDelegationIndexer(pool.poolAddress);
        if (isEpochStale()) {
          return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
        }
        if (poolIdx.decommissioned === true) {
          externallyDecommissioned = true;
        }
      }
      const isDecommissionedMissingPool =
        poolsRpc.ok &&
        !onChainPoolIds.has(pool.poolAddress) &&
        (pool.state === 'DECOMMISSIONING' ||
          externallyDecommissioned ||
          (broadcastMeta !== null &&
            pool.state !== 'UNBONDING_LOCK' &&
            pool.state !== 'SWEPT_COMPLETE' &&
            pool.state !== 'CREATING_POOL'));

      if (isDecommissionedMissingPool) {
        const resolvedStartH = await this.resolveStartHeightForDecommPool(
          pool,
          broadcastMeta?.txId ?? null,
          liveTipHeight
        );
        if (isEpochStale()) {
          return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
        }
        pool.state = 'UNBONDING_LOCK';
        pool.unbondingStartHeight = resolvedStartH;
        pool.unbondingTotalBlocks = UNBONDING_BLOCKS;
        pool.unbondingBlocksRemaining =
          liveTipHeight > 0 && pool.unbondingStartHeight !== null
            ? Math.max(0, UNBONDING_BLOCKS - Math.max(0, liveTipHeight - pool.unbondingStartHeight))
            : UNBONDING_BLOCKS;
        pool.holdRemainingSeconds = null;
        pool.oversaturationDeadlineMs = null;
        pool.externalDelegatedMl = 0;
        this.host.recalcPoolMetrics(pool);
        const hasDeferred = this.host.hasDeferredColdSweep(pool.poolAddress);
        this.host.clearPendingColdRequest(pool.poolAddress);
        // Run deferred self-delegation sweep once the pool exit is confirmed on-chain
        if (
          hasDeferred ||
          (pool.selfDelegation.enabled &&
            pool.selfDelegation.delegationId &&
            (pool.selfDelegation.stakedMl > 0 || pool.selfDelegation.pendingRewardsMl > 0))
        ) {
          await this.host.executeDeferredSelfDelegationSweepForPool(pool, 'Post-decommission');
          if (isEpochStale()) {
            return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
          }
        }
        const decommTotalMl = atomsToMlNumberFloor(
          mlToAtomsFloor(pool.pledgeMl) + mlToAtomsFloor(pool.compoundedPledgeRewardsMl),
          6
        );
        this.host.recordTaxEvent(
          'pool_decommission',
          pool.label,
          decommTotalMl,
          broadcastMeta?.feeMl ?? 0,
          broadcastMeta?.outputAddress || pool.coldDecommissionAddress,
          'Confirmed on-chain pool decommission (signed externally via Cold Vault) — entered 7,200-block unbonding lock.',
          broadcastMeta?.txId || ''
        );
        this.host.appendLog(
          'lifecycle',
          `${pool.label} decommission confirmed on Mainnet — 7,200-block unbonding started`,
          `Detected ${pool.poolAddress} consumed on-chain. Pledge + compounded rewards locked for 7,200 blocks -> ${pool.coldDecommissionAddress}.`,
          'success',
          'staking_list_pools',
          pool.id
        );
      } else if (
        pool.state === 'DECOMMISSIONING' &&
        poolsRpc.ok &&
        onChainPoolIds.has(pool.poolAddress) &&
        broadcastMeta?.broadcastAt
      ) {
        // H12: Detect mempool eviction of a broadcast cold-decommission tx so pool is never stranded in DECOMMISSIONING
        // (handles both real txIds after 15m AND missing-txId broadcasts after 30m)
        const broadcastMs = Date.parse(broadcastMeta.broadcastAt);
        const minWaitMs = broadcastMeta.txId ? 15 * 60_000 : 30 * 60_000;
        if (Number.isFinite(broadcastMs) && syncNowMs - broadcastMs > minWaitMs) {
          const txStatus = broadcastMeta.txId
            ? await this.host.checkPendingTxStatus(broadcastMeta.txId)
            : 'not_found';
          if (isEpochStale()) {
            return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
          }
          if (txStatus === 'not_found') {
            this.host.clearBroadcastColdDecommOnEviction?.(pool.poolAddress);
            pool.state = stakingEnabled ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
            this.host.recalcPoolMetrics(pool);
            this.host.appendLog(
              'lifecycle',
              `Cold decommission tx for ${pool.label} was not found in mempool — restored active status`,
              `${broadcastMeta.txId ? `Broadcast tx ${broadcastMeta.txId.slice(0, 12)}…` : 'Broadcast transaction (no tx_id)'} was evicted or not included before timeout. Restored ${pool.label} to ${pool.state} and refreshed pending request for re-signing if still desired.`,
              'warning',
              undefined,
              pool.id
            );
          }
        }
      }
    }

    if (this.host.hasConfirmedMainnetTipHeight() && liveTipHeight > 0) {
      if (this.host.advanceAllUnbondingCountdownsForHeight) {
        this.host.advanceAllUnbondingCountdownsForHeight(liveTipHeight);
      } else {
        this.host.advanceUnbondingLocksForHeight?.(liveTipHeight);
      }
    }

    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }
    const activeMainnetPools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const activePoolCount = activeMainnetPools.length;
    state.globalConfig.targetPoolCount = activePoolCount;
    this.host.persistMainnetPoolsSafe(epoch);

    this.host.recomputeDerivedState();
    const message = `Synced ${syncedPools} on-chain pool(s), ${rawDelgs.length} delegation(s), and ${state.liveDaemonWallet.confirmedSpendableMl.toLocaleString()} ML spendable from wallet-rpc-daemon (staking: ${stakingEnabled ? 'ACTIVE' : stakingConfirmedPaused ? 'PAUSED' : 'UNKNOWN'}).`;
    if (!quiet) {
      this.host.appendLog(
        'rpc',
        'Live Mainnet on-chain sync complete',
        message,
        'success',
        'staking_list_pools'
      );
    }
    return {
      ok: true,
      stakingEnabled,
      syncedPools,
      syncedDelegations: rawDelgs.length,
      message,
      state: this.host.getPublicState(),
    };
  }
}
