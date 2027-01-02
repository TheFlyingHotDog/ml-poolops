import { validateMintlayerAddress } from '../shared/bech32.ts';
import { getAverageBlockRewardOverSpan, getBlockRewardMl } from '../shared/blockReward.ts';
import { formatDilutionPct, formatSaturationPct } from '../shared/collapsibleSections.ts';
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
  TaxLedgerEvent,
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
  SUPPORTED_CORE_RANGE_LABEL,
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
  totalStakeAtoms?: bigint | null;
  pledgeAtoms?: bigint | null;
  initialPledgeAtoms?: bigint | null;
  delegationBalanceAtoms?: bigint | null;
  costPerBlockMl: number | null;
  marginRatioPct: number | null;
  decommissionDestination: string | null;
  decommissioned: boolean | null;
}

export interface PoolBlockWindowCounts {
  blocks24h: number;
  blocks7d: number;
  blocks30d: number;
  totalBlocks: number;
  lastBlockHeight: number | null;
}

const LEDGER_CREATION_TIMESTAMP_WINDOW_MS = 10 * 60_000;
const BLOCKS_PER_24H = Math.round(86_400 / BLOCK_TIME_SECONDS); // 720 blocks
const BLOCKS_PER_7D = BLOCKS_PER_24H * 7; // 5,040 blocks
const BLOCKS_PER_30D = BLOCKS_PER_24H * 30; // 21,600 blocks

/**
 * Resolves a pool's immutable initial operator pledge (in 10^11 atoms) from Mainnet `rewards.jsonl`
 * `pool_creation` events. Strictly filters `ev.unit === 'ML'` (never `simML`) and correlates by
 * `poolLabel`, `coldDecommissionAddress`, and creation timestamp proximity so recycled labels or
 * legacy simulation rows can never corrupt live Mainnet pledges.
 */
export function findInitialPledgeAtomsFromLedger(
  pool: Pick<StakingPool, 'label' | 'coldDecommissionAddress' | 'createdAt'>,
  ledgerEvents: readonly TaxLedgerEvent[],
  maxAllowedAtoms?: bigint | null,
  allPools?: readonly Pick<StakingPool, 'label'>[]
): bigint | null {
  const targetLabel = (pool.label || '').trim().toLowerCase();
  if (!targetLabel || !Array.isArray(ledgerEvents) || ledgerEvents.length === 0) return null;
  const poolColdLower = (pool.coldDecommissionAddress || '').trim().toLowerCase();
  const minPledgeAtoms = mlToAtomsFloor(MIN_PLEDGE_ML);

  const candidates: Array<{ amountAtoms: bigint; tsMs: number }> = [];
  for (const ev of ledgerEvents) {
    if (!ev || ev.unit !== 'ML' || ev.eventType !== 'pool_creation') continue;
    if ((ev.poolLabel || '').trim().toLowerCase() !== targetLabel) continue;
    if (typeof ev.mlAmount !== 'number' || !Number.isFinite(ev.mlAmount)) continue;
    const amountAtoms = mlToAtomsFloor(ev.mlAmount);
    if (amountAtoms < minPledgeAtoms) continue;
    if (maxAllowedAtoms !== null && maxAllowedAtoms !== undefined && amountAtoms > maxAllowedAtoms) {
      continue;
    }
    const evDestLower = (ev.destinationAddress || '').trim().toLowerCase();
    if (poolColdLower && evDestLower && evDestLower !== poolColdLower) continue;
    candidates.push({
      amountAtoms,
      tsMs: typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN,
    });
  }
  if (candidates.length === 0) return null;

  const poolCreatedMs = typeof pool.createdAt === 'string' ? Date.parse(pool.createdAt) : NaN;
  if (Number.isFinite(poolCreatedMs)) {
    const closeMatches = candidates
      .filter((c) => Number.isFinite(c.tsMs) && Math.abs(c.tsMs - poolCreatedMs) <= LEDGER_CREATION_TIMESTAMP_WINDOW_MS)
      .sort((a, b) => Math.abs(a.tsMs - poolCreatedMs) - Math.abs(b.tsMs - poolCreatedMs));
    if (closeMatches.length === 1) {
      return closeMatches[0].amountAtoms;
    }
    if (closeMatches.length > 1) {
      const bestDiff = Math.abs(closeMatches[0].tsMs - poolCreatedMs);
      const tiedBest = closeMatches.filter((c) => Math.abs(c.tsMs - poolCreatedMs) === bestDiff);
      const uniqueAmounts = new Set(tiedBest.map((c) => c.amountAtoms.toString()));
      if (uniqueAmounts.size === 1) {
        return tiedBest[0].amountAtoms;
      }
      return null;
    }
  }

  // Fallback for cold-discovered pools whose `createdAt` is discovery time rather than creation time:
  // only match when the pool label is unique across both the fleet and ML pool_creation history,
  // the creation event occurred at or before discovery, AND all ML pool_creation events for this
  // cold address (within maxAllowedAtoms) agree on a single unambiguous pledge amount so arbitrary
  // RPC discovery order can never mis-attribute one pool's pledge to a different pool.
  const sameLabelPoolCount = allPools
    ? allPools.filter((p) => (p.label || '').trim().toLowerCase() === targetLabel).length
    : 1;
  if (candidates.length === 1 && sameLabelPoolCount <= 1) {
    const only = candidates[0];
    const walletWideCreationAmounts = new Set<string>();
    for (const ev of ledgerEvents) {
      if (!ev || ev.unit !== 'ML' || ev.eventType !== 'pool_creation') continue;
      if (typeof ev.mlAmount !== 'number' || !Number.isFinite(ev.mlAmount)) continue;
      const amt = mlToAtomsFloor(ev.mlAmount);
      if (amt < minPledgeAtoms) continue;
      if (maxAllowedAtoms !== null && maxAllowedAtoms !== undefined && amt > maxAllowedAtoms) {
        continue;
      }
      const evDestLower = (ev.destinationAddress || '').trim().toLowerCase();
      if (poolColdLower && evDestLower && evDestLower !== poolColdLower) continue;
      walletWideCreationAmounts.add(amt.toString());
    }
    if (
      walletWideCreationAmounts.size === 1 &&
      (!Number.isFinite(poolCreatedMs) ||
        !Number.isFinite(only.tsMs) ||
        only.tsMs <= poolCreatedMs + LEDGER_CREATION_TIMESTAMP_WINDOW_MS)
    ) {
      return only.amountAtoms;
    }
  }
  return null;
}

/**
 * One-time idempotent repair for persisted `mainnet-pools.json` entries whose `pledgeMl` was
 * overwritten upward with compounded rewards on cold-cache startup sync (or drifted by micro-ML).
 * Restores `pledgeMl` and transfers the exact difference back into `compoundedPledgeRewardsMl`
 * while stamping immutable `initialPledgeMl` on each correlated pool.
 */
export function repairCorruptedInitialPledgesFromLedger(
  pools: StakingPool[],
  ledgerEvents: readonly TaxLedgerEvent[]
): { repairedCount: number; stampedCount: number; repairedPoolIds: string[] } {
  let repairedCount = 0;
  let stampedCount = 0;
  const repairedPoolIds: string[] = [];
  if (!Array.isArray(pools) || pools.length === 0) {
    return { repairedCount, stampedCount, repairedPoolIds };
  }
  const minPledgeAtoms = mlToAtomsFloor(MIN_PLEDGE_ML);

  for (const pool of pools) {
    if (!pool || typeof pool !== 'object') continue;
    const hasConfirmedInitial =
      typeof pool.initialPledgeMl === 'number' &&
      Number.isFinite(pool.initialPledgeMl) &&
      mlToAtomsFloor(pool.initialPledgeMl) >= minPledgeAtoms;
    if (hasConfirmedInitial) continue;

    const currentPledgeAtoms = mlToAtomsFloor(pool.pledgeMl);
    const currentCompoundedAtoms = mlToAtomsFloor(Math.max(0, pool.compoundedPledgeRewardsMl || 0));
    const totalStakerAtoms = currentPledgeAtoms + currentCompoundedAtoms;
    if (totalStakerAtoms < minPledgeAtoms) continue;

    const ledgerInitialAtoms = findInitialPledgeAtomsFromLedger(
      pool,
      ledgerEvents,
      totalStakerAtoms,
      pools
    );
    if (ledgerInitialAtoms === null) continue;

    const restoredInitialMl = atomsToMlNumberFloor(ledgerInitialAtoms, 6);
    pool.initialPledgeMl = restoredInitialMl;
    if (ledgerInitialAtoms !== currentPledgeAtoms) {
      pool.pledgeMl = restoredInitialMl;
      pool.compoundedPledgeRewardsMl = atomsToMlNumberFloor(
        totalStakerAtoms - ledgerInitialAtoms,
        6
      );
      repairedCount += 1;
      repairedPoolIds.push(pool.id);
    } else {
      stampedCount += 1;
    }
  }

  return { repairedCount, stampedCount, repairedPoolIds };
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
  clearPendingPoolCreateTimeout?: () => boolean;
  rollbackEvictedSelfDelegationStake?: (opts: {
    txHash?: string | null;
    targetAtoms: bigint;
    source?: 'auto_fill' | 'manual_topup' | 'policy_update' | 'pool_creation';
  }) => void;
  clearPendingColdRequest: (
    poolId: string,
    opts?: { preserveDeferredSweep?: boolean }
  ) => void;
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
  rollbackEvictedDelegationUnstakeTaxEvents?: (opts: {
    txHash?: string | null;
    syntheticLockId?: string | null;
    poolLabel: string;
    totalAmountMl: number;
    principalAmountMl: number;
    rewardsAmountMl: number;
    startedAt?: string | null;
    isAutoTrim?: boolean;
  }) => void;
  confirmDelegationUnbondingLock?: (opts: {
    txHash?: string | null;
    poolId?: string | null;
    delegationId?: string | null;
    confirmedHeight: number | null;
  }) => boolean | void;
  recordDelegationUnbondingLock?: (opts: {
    kind: 'delegation_unstake' | 'delegation_harvest';
    poolId: string;
    poolLabel: string;
    delegationId: string | null;
    amountMl: number;
    destinationAddress: string;
    txHash?: string | null;
    outputIndex?: number;
    source?: 'local_action' | 'onchain_utxo' | 'ledger_backfill';
    pendingMempool?: boolean;
  }) => void;
  removeEvictedUnbondingLock?: (txHash: string) => boolean;
  advanceUnbondingLocksForHeight?: (liveTipHeight: number) => boolean;
  advanceAllUnbondingCountdownsForHeight?: (liveTipHeight: number) => boolean;
  reconcileDiscoveredOnChainUnbondingLocks?: (
    discovered: DiscoveredOnChainLock[],
    currentTipHeight: number
  ) => boolean;
  hasDeferredColdSweep: (poolId: string) => boolean;
  clearDeferredSweepTracking?: (poolId: string) => void;
  executeDeferredSelfDelegationSweepForPool: (
    pool: StakingPool,
    reasonPrefix?: string,
    opts?: {
      respectBackoff?: boolean;
      liveDelegationBalanceAtoms?: bigint | null;
    }
  ) => Promise<boolean>;
  callLocalMintlayerRpc: (
    target: 'node' | 'wallet',
    method: MintlayerRpcMethod,
    params: unknown[] | Record<string, unknown>,
    timeoutOverrideMs?: number
  ) => Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    rpcResponded?: boolean;
    rpcErrorCode?: number;
  }>;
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
  }) => StakingPool;
  resolveInitialPledgeAtomsFromLedger?: (
    pool: Pick<StakingPool, 'label' | 'coldDecommissionAddress' | 'createdAt'>,
    maxAllowedAtoms: bigint
  ) => bigint | null;
  recalcPoolMetrics: (pool: StakingPool) => void;
  persistMainnetPoolsSafe: (expectedEpoch?: number) => void;
  persistLocalUserProfile?: () => void;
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
  private liveSyncTail: Promise<unknown> = Promise.resolve();
  private paginatedCreatedBlocksUnsupportedKey: string | null = null;
  private static readonly CREATED_BLOCKS_PAGE_LIMIT = 1000;
  private static readonly CREATED_BLOCKS_MAX_PAGES = 100;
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
  private hasOnChainBlockHistory = false;
  private onChainFleetBlockWindows: {
    blocks24h: number;
    blocks7d: number;
    blocks30d: number;
    totalBlocks: number;
    lastBlockHeight: number | null;
    lastBlockEstimatedAtMs: number | null;
  } | null = null;
  private readonly onChainPoolBlockWindows = new Map<string, PoolBlockWindowCounts>();

  constructor(host: MainnetSyncHost) {
    this.host = host;
  }

  public getPerPoolBlockWindows(): ReadonlyMap<string, PoolBlockWindowCounts> {
    return this.onChainPoolBlockWindows;
  }

  public getLastCreatedBlockInfo(): { height: number | null; estimatedAtMs: number | null } {
    return {
      height: this.onChainFleetBlockWindows?.lastBlockHeight ?? null,
      estimatedAtMs: this.onChainFleetBlockWindows?.lastBlockEstimatedAtMs ?? null,
    };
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
      activePools
        .reduce((s, p) => s + p.selfDelegation.stakedMl + Math.max(0, p.secondarySelfDelegationMl || 0), 0)
        .toFixed(2)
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
    let windowSource: 'observed_session' | 'onchain_history' = 'observed_session';
    if (this.hasOnChainBlockHistory && this.onChainFleetBlockWindows !== null) {
      blocks24h = this.onChainFleetBlockWindows.blocks24h;
      blocks7d = this.onChainFleetBlockWindows.blocks7d;
      blocks30d = this.onChainFleetBlockWindows.blocks30d;
      windowSource = 'onchain_history';
    } else {
      for (const ev of this.blockProductionEvents) {
        if (ev.mode !== state.mode) continue;
        if (ev.timestampMs >= cut30d) blocks30d += ev.count;
        if (ev.timestampMs >= cut7d) blocks7d += ev.count;
        if (ev.timestampMs >= cut24h) blocks24h += ev.count;
      }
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
      const operatorOwnRatio = Math.max(
        0,
        Math.min(
          1,
          (pool.pledgeMl +
            pool.compoundedPledgeRewardsMl +
            pool.selfDelegation.stakedMl +
            Math.max(0, pool.selfDelegation.pendingRewardsMl || 0) +
            Math.max(0, pool.secondarySelfDelegationMl || 0)) /
            pool.totalStakeMl
        )
      );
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
        Boolean(pool.selfDelegation.pendingUnstakeTxId) ||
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
          `A Mintlayer Core release outside ML-PoolOps’s audited compatibility range (${SUPPORTED_CORE_RANGE_LABEL}) was detected. Check TheFlyingHotDog/ml-poolops GitHub Releases before upgrading Core.`,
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
    for (const pool of state.pools) {
      if (
        (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') &&
        !pool.selfDelegation.pendingUnstakeTxId &&
        Boolean(pool.selfDelegation.delegationId)
      ) {
        const unsweptAtoms =
          mlToAtomsFloor(pool.selfDelegation.stakedMl) +
          mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
        if (unsweptAtoms > 0n) {
          const unsweptMl = atomsToMlNumberFloor(unsweptAtoms, 6);
          anomalies.push({
            id: `unswept-decomm-delg-${pool.id}`,
            severity: 'warning',
            title: `Unswept Self-Delegation on ${pool.label} (${unsweptMl.toLocaleString()} ML)`,
            detail:
              lw.walletLocked || walletLockState === 'locked'
                ? 'Pool is decommissioned (0% yield), but remaining self-delegation has not entered its 7,200-block unbonding lock yet. Unlock your hot wallet for automatic retry or click Sweep Self-Delegation in Overview.'
                : 'Pool is decommissioned (0% yield), and remaining self-delegation has not swept yet. ML-PoolOps will auto-retry or you can click Sweep Self-Delegation in Overview.',
            targetTab: 'overview',
            poolId: pool.id,
          });
        }
      }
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
        const satDisplay = formatSaturationPct(pool.saturationPct);
        const dilDisplay = formatDilutionPct(pool.yieldDilutionPct) ?? '0.0%';
        anomalies.push({
          id: `oversat-${pool.id}`,
          severity: 'warning',
          title: `${pool.label} Oversaturated (${satDisplay})`,
          detail:
            pool.holdPolicy.type === 'indefinite'
              ? `Holding indefinitely (${dilDisplay} yield dilution).`
              : `Hold countdown active before auto-decommission (${dilDisplay} dilution).`,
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
        windowSource,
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
          totalStakeAtoms: cached.totalStakeAtoms ?? null,
          pledgeAtoms: cached.pledgeAtoms ?? null,
          initialPledgeAtoms: cached.initialPledgeAtoms ?? null,
          delegationBalanceAtoms: cached.delegationBalanceAtoms ?? null,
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
          totalStakeAtoms: null,
          pledgeAtoms: null,
          initialPledgeAtoms: null,
          delegationBalanceAtoms: null,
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
              totalStakeAtoms: prior.totalStakeAtoms ?? null,
              pledgeAtoms: prior.pledgeAtoms ?? null,
              initialPledgeAtoms: prior.initialPledgeAtoms ?? null,
              delegationBalanceAtoms: prior.delegationBalanceAtoms ?? null,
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
              totalStakeAtoms: metrics.totalStakeAtoms ?? null,
              pledgeAtoms: metrics.pledgeAtoms ?? null,
              initialPledgeAtoms: metrics.initialPledgeAtoms ?? null,
              delegationBalanceAtoms: metrics.delegationBalanceAtoms ?? null,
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
              totalStakeAtoms: metrics.totalStakeAtoms ?? null,
              pledgeAtoms: metrics.pledgeAtoms ?? null,
              initialPledgeAtoms: metrics.initialPledgeAtoms ?? null,
              delegationBalanceAtoms: metrics.delegationBalanceAtoms ?? null,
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

  private clearPendingUnstakeFields(slot: StakingPool['selfDelegation']): void {
    slot.pendingUnstakeTxId = null;
    slot.pendingUnstakeKind = null;
    slot.pendingUnstakeAmountMl = null;
    slot.pendingUnstakePreBalanceMl = null;
    slot.pendingUnstakePreStakedMl = null;
    slot.pendingUnstakePreRewardsMl = null;
    slot.pendingUnstakeWithdrawnRewardsMl = null;
    slot.pendingUnstakeCountedAsSwept = null;
    slot.pendingUnstakeDestination = null;
    slot.pendingUnstakeStartedAt = null;
    slot.pendingUnstakeDelegationId = null;
    slot.pendingUnstakeAmbiguousTimeout = null;
    slot.pendingUnstakeIsAutoTrim = null;
  }

  private async reconcilePendingUnstakeForPool(
    pool: StakingPool,
    effectiveDelgAtoms: bigint,
    syncNowMs: number,
    currentTipH: number,
    isEpochStale: () => boolean,
    knownPendingUnstakeTxIdAtFetchStart?: string | null
  ): Promise<'still_pending' | 'reconciled' | 'aborted'> {
    const state = this.host.getState();
    const slot = pool.selfDelegation;
    const pendingTxId = slot.pendingUnstakeTxId;
    if (!pendingTxId) return 'reconciled';
    // Never reconcile a newly created/updated pendingUnstakeTxId against a stale
    // delegation_list_ids snapshot fetched before that pending unstake was recorded.
    if (
      knownPendingUnstakeTxIdAtFetchStart !== undefined &&
      knownPendingUnstakeTxIdAtFetchStart !== pendingTxId
    ) {
      return 'still_pending';
    }

    const startedMs = slot.pendingUnstakeStartedAt ? Date.parse(slot.pendingUnstakeStartedAt) : 0;
    const elapsedMs =
      Number.isFinite(startedMs) && startedMs > 0 ? syncNowMs - startedMs : Infinity;
    const preBalAtoms = mlToAtomsFloor(slot.pendingUnstakePreBalanceMl ?? 0);
    const pendingAmtAtoms = mlToAtomsFloor(slot.pendingUnstakeAmountMl ?? 0);
    const halfPending = pendingAmtAtoms > 1n ? pendingAmtAtoms / 2n : 1n;
    const minDropAtoms =
      pendingAmtAtoms < 10_000_000n
        ? halfPending
        : halfPending > 10_000_000n
          ? halfPending
          : 10_000_000n;
    const isFullSweepPending =
      slot.pendingUnstakeKind === 'post_decommission_sweep' ||
      (preBalAtoms > 0n && pendingAmtAtoms >= preBalAtoms);
    const balanceConfirmedDropped =
      (isFullSweepPending && effectiveDelgAtoms === 0n) ||
      (preBalAtoms > 0n &&
        preBalAtoms >= minDropAtoms &&
        effectiveDelgAtoms <= preBalAtoms - minDropAtoms);

    if (slot.pendingUnstakeAmbiguousTimeout) {
      if (balanceConfirmedDropped) {
        const preStakedAtoms = mlToAtomsFloor(slot.pendingUnstakePreStakedMl ?? slot.stakedMl);
        const preRewardsAtoms = mlToAtomsFloor(
          slot.pendingUnstakePreRewardsMl ?? Math.max(0, slot.pendingRewardsMl || 0)
        );
        const droppedAtoms =
          preBalAtoms > effectiveDelgAtoms
            ? preBalAtoms - effectiveDelgAtoms
            : effectiveDelgAtoms === 0n && pendingAmtAtoms > 0n
              ? pendingAmtAtoms
              : 0n;
        const withdrawnRewardsAtoms =
          droppedAtoms < preRewardsAtoms ? droppedAtoms : preRewardsAtoms;
        const withdrawnPrincipalAtoms =
          droppedAtoms > withdrawnRewardsAtoms ? droppedAtoms - withdrawnRewardsAtoms : 0n;
        const droppedMl = atomsToMlNumberFloor(droppedAtoms, 6);
        const withdrawnRewardsMl = atomsToMlNumberFloor(withdrawnRewardsAtoms, 6);
        const withdrawnPrincipalMl = atomsToMlNumberFloor(withdrawnPrincipalAtoms, 6);
        const destAddress = (
          slot.pendingUnstakeDestination ||
          state.vault.mainWalletDepositAddress ||
          ''
        ).trim();
        const targetDelgId = slot.pendingUnstakeDelegationId || slot.delegationId;
        const isPostDecommTimeout = slot.pendingUnstakeKind === 'post_decommission_sweep';
        const isAutoTrimTimeout = slot.pendingUnstakeIsAutoTrim === true;

        if (effectiveDelgAtoms === 0n) {
          slot.stakedMl = 0;
          slot.pendingRewardsMl = 0;
          slot.enabled = false;
        } else {
          const nextStakedAtoms =
            preStakedAtoms > withdrawnPrincipalAtoms
              ? preStakedAtoms - withdrawnPrincipalAtoms
              : 0n;
          const boundedStaked =
            nextStakedAtoms <= effectiveDelgAtoms ? nextStakedAtoms : effectiveDelgAtoms;
          slot.stakedMl = atomsToMlNumberFloor(boundedStaked, 6);
          slot.pendingRewardsMl = atomsToMlNumberFloor(effectiveDelgAtoms - boundedStaked, 6);
          slot.enabled = true;
        }

        if (withdrawnRewardsAtoms > 0n) {
          slot.totalHarvestedMl = atomsToMlNumberFloor(
            mlToAtomsFloor(slot.totalHarvestedMl) + withdrawnRewardsAtoms,
            6
          );
          slot.lastHarvestAt = new Date(syncNowMs).toISOString();
          const mainLower = state.vault.mainWalletDepositAddress.trim().toLowerCase();
          if (mainLower && destAddress.toLowerCase() === mainLower) {
            state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
              mlToAtomsFloor(state.rewardStrategy.totalSweptToMainWalletMl) +
                withdrawnRewardsAtoms,
              6
            );
          }
        }
        if (droppedMl > 0) {
          this.host.recordDelegationUnbondingLock?.({
            kind: 'delegation_unstake',
            poolId: pool.poolAddress || pool.id,
            poolLabel: pool.label,
            delegationId: targetDelgId,
            amountMl: droppedMl,
            destinationAddress: destAddress,
            txHash: '',
            pendingMempool: false,
          });
          if (isAutoTrimTimeout && droppedAtoms > 0n) {
            state.rewardStrategy.autoTrimTotalTrimmedMl = atomsToMlNumberFloor(
              mlToAtomsFloor(state.rewardStrategy.autoTrimTotalTrimmedMl) + droppedAtoms,
              6
            );
            state.rewardStrategy.autoTrimLastTrimmedAt = new Date(syncNowMs).toISOString();
            this.host.persistLocalUserProfile?.();
          }
        }
        if (withdrawnRewardsMl > 0) {
          this.host.recordTaxEvent(
            'reward_harvest',
            pool.label,
            withdrawnRewardsMl,
            0,
            destAddress,
            isPostDecommTimeout
              ? `Reconciled timed-out post-decommission self-delegation reward sweep for ${pool.label}`
              : isAutoTrimTimeout
                ? `Reconciled timed-out Auto-Trim accrued reward withdrawal for ${pool.label}`
                : `Reconciled timed-out self-delegation reward withdrawal for ${pool.label}`,
            ''
          );
        }
        if (withdrawnPrincipalMl > 0) {
          this.host.recordTaxEvent(
            'delegation_unstake',
            pool.label,
            withdrawnPrincipalMl,
            0,
            destAddress,
            isPostDecommTimeout
              ? `Reconciled timed-out post-decommission self-delegation principal sweep for ${pool.label}`
              : isAutoTrimTimeout
                ? `Reconciled timed-out Auto-Trim excess self-delegation withdrawal for ${pool.label}`
                : `Reconciled timed-out self-delegation principal unstake for ${pool.label}`,
            ''
          );
        }
        if (isFullSweepPending) {
          this.host.clearDeferredSweepTracking?.(pool.poolAddress);
        }
        this.clearPendingUnstakeFields(slot);
        this.lastObservedDelgAtomsByPool.set(pool.poolAddress, {
          atoms: effectiveDelgAtoms,
          observedAtMs: syncNowMs,
          blockHeight: currentTipH,
        });
        this.host.recalcPoolMetrics(pool);
        this.host.appendLog(
          'lifecycle',
          `Reconciled timed-out delegation unstake on ${pool.label}`,
          `On-chain delegation balance updated to ${atomsToMlNumberFloor(effectiveDelgAtoms, 6).toLocaleString()} ML (${droppedMl.toLocaleString()} ML withdrawn; 7,200-block unbonding lock & ledger reconciled).`,
          'info',
          undefined,
          pool.id
        );
        return 'reconciled';
      }
      if (elapsedMs > AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS) {
        this.clearPendingUnstakeFields(slot);
        this.host.appendLog(
          'rpc',
          `Cleared timed-out delegation unstake hold-off on ${pool.label} after 10m`,
          'On-chain delegation balance did not drop; unstake/sweep controls are re-enabled.',
          'warning',
          undefined,
          pool.id
        );
        return 'reconciled';
      }
      return 'still_pending';
    }

    const isSyntheticUnstake =
      pendingTxId.startsWith('pending-unstake-') || pendingTxId.startsWith('ambiguous-unstake-');
    let earlyChecked: {
      status: 'confirmed' | 'mempool' | 'not_found' | 'unknown';
      blockHeight: number | null;
    } | null = null;
    if (!balanceConfirmedDropped && !isSyntheticUnstake && elapsedMs >= 120_000) {
      earlyChecked = await this.checkPendingTxWithHeight(pendingTxId);
      if (isEpochStale()) return 'aborted';
    }

    const evictedRealTx =
      !balanceConfirmedDropped && earlyChecked?.status === 'not_found' && elapsedMs >= 180_000;
    const evictedSyntheticTx =
      !balanceConfirmedDropped && isSyntheticUnstake && elapsedMs > 1_800_000;

    if (evictedRealTx || evictedSyntheticTx) {
      const preStakedAtoms = mlToAtomsFloor(slot.pendingUnstakePreStakedMl ?? 0);
      const preRewardsAtoms = mlToAtomsFloor(slot.pendingUnstakePreRewardsMl ?? 0);
      const restoredStakedAtoms =
        preStakedAtoms > 0n && preStakedAtoms <= effectiveDelgAtoms
          ? preStakedAtoms
          : preStakedAtoms === 0n && preRewardsAtoms > 0n
            ? 0n
            : effectiveDelgAtoms;
      slot.stakedMl = atomsToMlNumberFloor(restoredStakedAtoms, 6);
      slot.pendingRewardsMl = atomsToMlNumberFloor(
        effectiveDelgAtoms > restoredStakedAtoms ? effectiveDelgAtoms - restoredStakedAtoms : 0n,
        6
      );
      slot.enabled = effectiveDelgAtoms > 0n;

      const withdrawnRewardsMl = slot.pendingUnstakeWithdrawnRewardsMl ?? 0;
      const withdrawnRewardsAtoms = mlToAtomsFloor(withdrawnRewardsMl);
      if (withdrawnRewardsAtoms > 0n) {
        const prevTotalH = mlToAtomsFloor(slot.totalHarvestedMl);
        slot.totalHarvestedMl = atomsToMlNumberFloor(
          prevTotalH > withdrawnRewardsAtoms ? prevTotalH - withdrawnRewardsAtoms : 0n,
          6
        );
        if (slot.pendingUnstakeCountedAsSwept) {
          const prevSwept = mlToAtomsFloor(state.rewardStrategy.totalSweptToMainWalletMl);
          state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
            prevSwept > withdrawnRewardsAtoms ? prevSwept - withdrawnRewardsAtoms : 0n,
            6
          );
        }
      }
      if (slot.pendingUnstakeStartedAt && slot.lastHarvestAt === slot.pendingUnstakeStartedAt) {
        slot.lastHarvestAt = null;
      }
      const totalRollbackMl = slot.pendingUnstakeAmountMl ?? 0;
      const principalRollbackAtoms =
        pendingAmtAtoms > withdrawnRewardsAtoms ? pendingAmtAtoms - withdrawnRewardsAtoms : 0n;
      this.host.rollbackEvictedDelegationUnstakeTaxEvents?.({
        txHash: isSyntheticUnstake ? null : pendingTxId,
        syntheticLockId: isSyntheticUnstake ? pendingTxId : null,
        poolLabel: pool.label,
        totalAmountMl: totalRollbackMl,
        principalAmountMl: atomsToMlNumberFloor(principalRollbackAtoms, 6),
        rewardsAmountMl: withdrawnRewardsMl,
        startedAt: slot.pendingUnstakeStartedAt,
        isAutoTrim: slot.pendingUnstakeIsAutoTrim === true,
      });
      this.clearPendingUnstakeFields(slot);
      this.lastObservedDelgAtomsByPool.set(pool.poolAddress, {
        atoms: effectiveDelgAtoms,
        observedAtMs: syncNowMs,
        blockHeight: currentTipH,
      });
      this.host.recalcPoolMetrics(pool);
      this.host.appendLog(
        'rpc',
        `Cleared evicted delegation unstake tx on ${pool.label}`,
        isSyntheticUnstake
          ? 'Unstake balance did not drop after 30m (no tx_id returned); rolled back optimistic unstake state.'
          : `Transaction ${pendingTxId.slice(0, 14)}… was not found in mempool or chain; rolled back self-delegation balance to ${atomsToMlNumberFloor(effectiveDelgAtoms, 6).toLocaleString()} ML.`,
        'warning',
        undefined,
        pool.id
      );
      return 'reconciled';
    }

    // Guard against external-indexer or lagged-wallet confirmation while local wallet-rpc-daemon's
    // delegation_list_ids still reports the stale pre-unstake balance:
    // anchor the unbonding lock height promptly, but wait for local delegation_list_ids to reflect
    // the post-unstake balance (or 30m safety valve) before clearing pendingUnstakeTxId so we NEVER
    // re-sweep a full sweep or turn withdrawn principal into fake pendingRewardsMl!
    if (!balanceConfirmedDropped && earlyChecked?.status === 'confirmed') {
      const earlyConfirmHeight: number | null =
        earlyChecked.blockHeight !== null && earlyChecked.blockHeight > 0
          ? earlyChecked.blockHeight
          : this.host.hasConfirmedMainnetTipHeight()
            ? this.host.getActiveBlockHeight()
            : null;
      if (earlyConfirmHeight !== null) {
        this.host.confirmDelegationUnbondingLock?.({
          txHash: pendingTxId,
          poolId: pool.poolAddress || pool.id,
          delegationId: slot.pendingUnstakeDelegationId || slot.delegationId,
          confirmedHeight: earlyConfirmHeight,
        });
      }
    }

    const localBalanceReflectsConfirmedTx =
      preBalAtoms === 0n ||
      (isFullSweepPending
        ? effectiveDelgAtoms === 0n || elapsedMs > 1_800_000
        : effectiveDelgAtoms !== preBalAtoms || elapsedMs > 1_800_000);
    const confirmedByTxCheck =
      !balanceConfirmedDropped &&
      earlyChecked?.status === 'confirmed' &&
      localBalanceReflectsConfirmedTx;

    if (balanceConfirmedDropped || confirmedByTxCheck) {
      let resolvedConfirmHeight: number | null = this.host.hasConfirmedMainnetTipHeight()
        ? this.host.getActiveBlockHeight()
        : null;
      if (
        earlyChecked?.blockHeight !== null &&
        earlyChecked?.blockHeight !== undefined &&
        earlyChecked.blockHeight > 0
      ) {
        resolvedConfirmHeight = earlyChecked.blockHeight;
      } else if (!earlyChecked && /^[0-9a-f]{64}$/i.test(pendingTxId.trim())) {
        const txDetails = await this.checkPendingTxWithHeight(pendingTxId);
        if (isEpochStale()) return 'aborted';
        if (txDetails.blockHeight !== null && txDetails.blockHeight > 0) {
          resolvedConfirmHeight = txDetails.blockHeight;
        }
      }
      const targetDelgId = slot.pendingUnstakeDelegationId || slot.delegationId;
      const hadPreStakedMeta =
        slot.pendingUnstakePreStakedMl !== null && slot.pendingUnstakePreStakedMl !== undefined;
      const preStakedMetaAtoms = mlToAtomsFloor(slot.pendingUnstakePreStakedMl ?? 0);
      const withdrawnRewardsMetaAtoms = mlToAtomsFloor(slot.pendingUnstakeWithdrawnRewardsMl ?? 0);
      const withdrawnPrincipalMetaAtoms =
        pendingAmtAtoms > withdrawnRewardsMetaAtoms
          ? pendingAmtAtoms - withdrawnRewardsMetaAtoms
          : 0n;
      const expectedPostStakedAtoms =
        preStakedMetaAtoms > withdrawnPrincipalMetaAtoms
          ? preStakedMetaAtoms - withdrawnPrincipalMetaAtoms
          : 0n;

      this.host.confirmDelegationUnbondingLock?.({
        txHash: pendingTxId,
        poolId: pool.poolAddress || pool.id,
        delegationId: targetDelgId,
        confirmedHeight: resolvedConfirmHeight,
      });
      if (isFullSweepPending) {
        this.host.clearDeferredSweepTracking?.(pool.poolAddress);
      }
      this.clearPendingUnstakeFields(slot);
      if (effectiveDelgAtoms === 0n) {
        slot.stakedMl = 0;
        slot.pendingRewardsMl = 0;
        slot.enabled = false;
      } else if (hadPreStakedMeta) {
        const boundedStaked =
          expectedPostStakedAtoms <= effectiveDelgAtoms
            ? expectedPostStakedAtoms
            : effectiveDelgAtoms;
        slot.stakedMl = atomsToMlNumberFloor(boundedStaked, 6);
        slot.pendingRewardsMl = atomsToMlNumberFloor(effectiveDelgAtoms - boundedStaked, 6);
        slot.enabled = true;
      } else {
        const curStaked = mlToAtomsFloor(slot.stakedMl);
        const boundedStaked =
          curStaked > 0n && curStaked <= effectiveDelgAtoms ? curStaked : effectiveDelgAtoms;
        slot.stakedMl = atomsToMlNumberFloor(boundedStaked, 6);
        slot.pendingRewardsMl = atomsToMlNumberFloor(effectiveDelgAtoms - boundedStaked, 6);
        slot.enabled = true;
      }
      this.lastObservedDelgAtomsByPool.set(pool.poolAddress, {
        atoms: effectiveDelgAtoms,
        observedAtMs: syncNowMs,
        blockHeight: currentTipH,
      });
      this.host.recalcPoolMetrics(pool);
      return 'reconciled';
    }

    return 'still_pending';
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
          const trackedPoolUnstake = state.pools.find(
            (p) => (p.selfDelegation.pendingUnstakeTxId || '').trim().toLowerCase() === cleanTx
          );
          if (trackedPoolUnstake) {
            const startedMs = trackedPoolUnstake.selfDelegation.pendingUnstakeStartedAt
              ? Date.parse(trackedPoolUnstake.selfDelegation.pendingUnstakeStartedAt)
              : 0;
            if (Number.isFinite(startedMs) && startedMs > 0 && Date.now() - startedMs < 180_000) {
              continue;
            }
          }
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

  /**
   * Fetches created staking blocks for Account 0, preferring Mintlayer Core v1.5.2's
   * cursor-paginated `staking_list_created_block_ids_paginated` RPC (1,000 blocks/page,
   * clean single restart on `-32602` reorg cursor invalidation) with transparent fallback
   * to `staking_list_created_block_ids` on Core v1.5.0/v1.5.1 daemons (`-32601`).
   */
  private async fetchCreatedStakingBlocks(
    isEpochStale: () => boolean
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const state = this.host.getState();
    const walletBind = (state.sharedNodeDaemon.walletRpcBindAddress || '').trim();
    const envWalletUrl = (process.env.MINTLAYER_WALLET_RPC_URL || '').trim();
    const walletVer = (
      state.configSync?.coreUpdater?.walletDaemonVersion ||
      state.configSync?.coreUpdater?.installedVersion ||
      ''
    ).trim();
    const capabilityKey = `${envWalletUrl}|${walletBind}|${walletVer}`;

    const fetchLegacy = () =>
      this.host.callLocalMintlayerRpc('wallet', 'staking_list_created_block_ids', { account: 0 });

    if (this.paginatedCreatedBlocksUnsupportedKey === capabilityKey) {
      return fetchLegacy();
    }

    const isMethodNotFound = (res: { rpcErrorCode?: number; error?: string }): boolean => {
      if (res.rpcErrorCode === -32601) return true;
      if (res.rpcErrorCode !== undefined) return false;
      const errLower = (res.error || '').toLowerCase();
      return (
        errLower.includes('method not found') ||
        errLower.includes('unknown method') ||
        errLower.includes('unknown wallet rpc')
      );
    };

    const isCursorInvalidated = (res: { rpcErrorCode?: number; error?: string }): boolean => {
      if (res.rpcErrorCode === -32602) return true;
      const errLower = (res.error || '').toLowerCase();
      return errLower.includes('cursor') && errLower.includes('restart');
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const collected: unknown[] = [];
      const seenBlockKeys = new Set<string>();
      const seenCursorKeys = new Set<string>();
      let cursor: { id: string; height: number } | null = null;
      let restartForReorg = false;

      for (let pageIdx = 0; pageIdx < MainnetSyncService.CREATED_BLOCKS_MAX_PAGES; pageIdx += 1) {
        if (isEpochStale()) {
          return { ok: false, error: 'Aborted created-blocks pagination due to operating mode change.' };
        }
        const params: Record<string, unknown> = {
          account: 0,
          limit: MainnetSyncService.CREATED_BLOCKS_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        };
        const pageRpc = await this.host.callLocalMintlayerRpc(
          'wallet',
          'staking_list_created_block_ids_paginated',
          params
        );
        if (isEpochStale()) {
          return { ok: false, error: 'Aborted created-blocks pagination due to operating mode change.' };
        }
        if (!pageRpc.ok) {
          if (pageIdx === 0 && isMethodNotFound(pageRpc)) {
            this.paginatedCreatedBlocksUnsupportedKey = capabilityKey;
            return fetchLegacy();
          }
          if (cursor !== null && attempt === 0 && isCursorInvalidated(pageRpc)) {
            restartForReorg = true;
            break;
          }
          return { ok: false, error: pageRpc.error };
        }

        const pageObj =
          pageRpc.result && typeof pageRpc.result === 'object' && !Array.isArray(pageRpc.result)
            ? (pageRpc.result as {
                blocks?: unknown;
                next_cursor?: { id?: unknown; height?: unknown } | null;
              })
            : null;
        if (!pageObj || !Array.isArray(pageObj.blocks)) {
          if (pageIdx === 0) {
            this.paginatedCreatedBlocksUnsupportedKey = capabilityKey;
            return fetchLegacy();
          }
          // Fail closed on mid-pagination malformed payload so truncated counts never corrupt blocksSigned
          return {
            ok: false,
            error: `Malformed paginated created-blocks response on page ${pageIdx + 1}.`,
          };
        }

        for (const entry of pageObj.blocks) {
          if (entry && typeof entry === 'object') {
            const rec = entry as Record<string, unknown>;
            const idStr = String(rec.id || '').trim().toLowerCase();
            const hNum = typeof rec.height === 'number' ? rec.height : Number(rec.height);
            if (idStr && Number.isFinite(hNum)) {
              const bKey = `${Math.round(hNum)}:${idStr}`;
              if (seenBlockKeys.has(bKey)) continue;
              seenBlockKeys.add(bKey);
            }
          }
          collected.push(entry);
        }

        const nextRaw = pageObj.next_cursor;
        if (
          !nextRaw ||
          typeof nextRaw !== 'object' ||
          typeof nextRaw.id !== 'string' ||
          !nextRaw.id.trim() ||
          typeof nextRaw.height !== 'number' ||
          !Number.isFinite(nextRaw.height)
        ) {
          return { ok: true, result: collected };
        }

        const nextCursor = { id: nextRaw.id.trim(), height: Math.round(nextRaw.height) };
        const cursorKey = `${nextCursor.height}:${nextCursor.id.toLowerCase()}`;
        if (seenCursorKeys.has(cursorKey)) {
          // Fail closed on looping cursor so truncated history never overwrites blocksSigned
          return {
            ok: false,
            error: 'Paginated created-blocks RPC returned a repeating cursor; aborted to preserve existing counts.',
          };
        }
        seenCursorKeys.add(cursorKey);
        cursor = nextCursor;
      }

      if (!restartForReorg) {
        return {
          ok: false,
          error: `Paginated created-blocks RPC exceeded ${MainnetSyncService.CREATED_BLOCKS_MAX_PAGES}-page cap without reaching end of history.`,
        };
      }
    }

    return { ok: false, error: 'Staking created-block pagination aborted after repeated cursor invalidation.' };
  }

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
    // Serialize concurrent sync ticks so an older RPC snapshot can never interleave with
    // or clobber a newer sync's pool state or duplicate post-decommission sweeps.
    const prev = this.liveSyncTail.catch(() => undefined);
    const run = prev.then(() => this.runSyncLiveMainnetFromWalletRpc(quiet));
    this.liveSyncTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async runSyncLiveMainnetFromWalletRpc(quiet = false): Promise<{
    ok: boolean;
    stakingEnabled?: boolean;
    syncedPools?: number;
    syncedDelegations?: number;
    delegationsRpcOk?: boolean;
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

    // Snapshot pendingUnstakeTxId per immutable pool.id immediately before fetching delegation_list_ids so
    // any concurrent unstake/sweep recorded mid-RPC is never reconciled against this older snapshot.
    const knownPendingUnstakeByPoolId = new Map<string, string | null>(
      state.pools.map((p) => [p.id, p.selfDelegation.pendingUnstakeTxId ?? null])
    );

    // O(1) constant local RPC calls regardless of pool count (reuses staking_status from probeLiveDaemonWallet)
    const [poolsRpc, delgsRpc, chainInfoRpc, createdBlocksRpc, peerCountRpc] = await Promise.all([
      this.host.callLocalMintlayerRpc('wallet', 'staking_list_pools', { account: 0 }),
      this.host.callLocalMintlayerRpc('wallet', 'delegation_list_ids', { account: 0 }),
      this.host.callLocalMintlayerRpc('node', 'chainstate_info', []),
      this.fetchCreatedStakingBlocks(isEpochStale),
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
    // M23: Attribute per-pool created blocks and backfill exact 24h/7d/30d windowed counts
    // from staking_list_created_block_ids[_paginated] heights so restarts never reset telemetry to 0.
    const createdBlocksByPool = new Map<string, number>();
    const createdBlockEntries: Array<{
      poolId: string | null;
      height: number | null;
      timestampMs: number | null;
    }> = [];
    let validPoolIdCount = 0;
    let validHeightCount = 0;
    let validTimestampCount = 0;
    let maxCreatedBlockHeight: number | null = null;
    let maxCreatedBlockTimestampMs: number | null = null;
    for (const blk of createdBlocksList) {
      if (blk && typeof blk === 'object') {
        const rec = blk as Record<string, unknown>;
        const blkPoolId = String(rec.pool_id || rec.poolId || '').trim() || null;
        if (blkPoolId) {
          validPoolIdCount += 1;
          createdBlocksByPool.set(blkPoolId, (createdBlocksByPool.get(blkPoolId) ?? 0) + 1);
        }
        const rawH = typeof rec.height === 'number' ? rec.height : Number(rec.height);
        const height = Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : null;
        if (height !== null) {
          validHeightCount += 1;
          if (maxCreatedBlockHeight === null || height > maxCreatedBlockHeight) {
            maxCreatedBlockHeight = height;
            maxCreatedBlockTimestampMs = null;
          }
        }
        const rawTsField = rec.timestamp ?? rec.block_timestamp ?? rec.timestamp_sec;
        const rawTs =
          rawTsField &&
          typeof rawTsField === 'object' &&
          'timestamp' in (rawTsField as Record<string, unknown>)
            ? (rawTsField as { timestamp?: unknown }).timestamp
            : rawTsField;
        let timestampMs: number | null = null;
        if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 1_600_000_000) {
          timestampMs = rawTs > 1e12 ? Math.round(rawTs) : Math.round(rawTs * 1000);
        } else if (typeof rawTs === 'string' && rawTs.trim()) {
          const parsedTs = Date.parse(rawTs);
          if (Number.isFinite(parsedTs) && parsedTs > 1_600_000_000_000) {
            timestampMs = parsedTs;
          }
        }
        if (timestampMs !== null) {
          validTimestampCount += 1;
          if (height !== null && height === maxCreatedBlockHeight) {
            maxCreatedBlockTimestampMs = timestampMs;
          } else if (
            maxCreatedBlockHeight === null &&
            (maxCreatedBlockTimestampMs === null || timestampMs > maxCreatedBlockTimestampMs)
          ) {
            maxCreatedBlockTimestampMs = timestampMs;
          }
        }
        createdBlockEntries.push({ poolId: blkPoolId, height, timestampMs });
      }
    }
    const allEntriesHavePoolId =
      createdBlocksList.length > 0 && validPoolIdCount === createdBlocksList.length;
    const soleRpcPoolId =
      rawPools.length === 1 && rawPools[0] && typeof rawPools[0] === 'object'
        ? String(
            (rawPools[0] as Record<string, unknown>).pool_id ||
              (rawPools[0] as Record<string, unknown>).poolId ||
              ''
          ).trim() || null
        : null;
    const otherDistinctPoolExists =
      soleRpcPoolId !== null &&
      state.pools.some(
        (p) =>
          Boolean(p.poolAddress) &&
          validateMintlayerAddress(p.poolAddress, ['mpool']).valid &&
          p.poolAddress !== soleRpcPoolId
      );
    const canAttributeToSolePool = Boolean(soleRpcPoolId && !otherDistinctPoolExists);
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

      // Never treat an unconfirmed IBD partial node height as the Mainnet tip for block-age windows
      const syncedLocalTip =
        this.host.getIsInitialBlockDownload() === false
          ? state.sharedNodeDaemon.chainHeight || 0
          : 0;
      const tipHeightForWindows = Math.max(
        syncedLocalTip,
        state.benchmark.liveChainHeight || 0,
        state.configSync?.indexer?.liveChainHeight || 0
      );
      if (createdBlocksList.length === 0) {
        this.onChainPoolBlockWindows.clear();
        this.hasOnChainBlockHistory = true;
        this.onChainFleetBlockWindows = {
          blocks24h: 0,
          blocks7d: 0,
          blocks30d: 0,
          totalBlocks: 0,
          lastBlockHeight: null,
          lastBlockEstimatedAtMs: null,
        };
      } else if ((validHeightCount > 0 && tipHeightForWindows > 0) || validTimestampCount > 0) {
        const effectiveTipHeight = Math.max(tipHeightForWindows, maxCreatedBlockHeight ?? 0);
        const windowNowMs = Date.now();
        // Only anchor to lastBlockTimestampIso when it matches effectiveTipHeight; otherwise use windowNowMs
        const tipAnchorMs = (() => {
          if (
            this.lastBlockTimestampIso &&
            syncedLocalTip > 0 &&
            syncedLocalTip === effectiveTipHeight
          ) {
            const parsed = Date.parse(this.lastBlockTimestampIso);
            if (Number.isFinite(parsed) && parsed > 1_600_000_000_000) return parsed;
          }
          return windowNowMs;
        })();
        let fleet24h = 0;
        let fleet7d = 0;
        let fleet30d = 0;
        const nextPoolWindows = new Map<string, PoolBlockWindowCounts>();
        for (const entry of createdBlockEntries) {
          let in24h = false;
          let in7d = false;
          let in30d = false;
          if (entry.timestampMs !== null) {
            const ageMs = Math.max(0, windowNowMs - entry.timestampMs);
            in24h = ageMs <= 86_400_000;
            in7d = ageMs <= 7 * 86_400_000;
            in30d = ageMs <= 30 * 86_400_000;
          } else if (entry.height !== null && effectiveTipHeight > 0) {
            const ageBlocks = Math.max(0, effectiveTipHeight - entry.height);
            in24h = ageBlocks < BLOCKS_PER_24H;
            in7d = ageBlocks < BLOCKS_PER_7D;
            in30d = ageBlocks < BLOCKS_PER_30D;
          }
          if (in24h) fleet24h += 1;
          if (in7d) fleet7d += 1;
          if (in30d) fleet30d += 1;

          const attributedPoolId =
            entry.poolId ??
            (validPoolIdCount === 0 && canAttributeToSolePool ? soleRpcPoolId : null);
          if (attributedPoolId) {
            const prev = nextPoolWindows.get(attributedPoolId) ?? {
              blocks24h: 0,
              blocks7d: 0,
              blocks30d: 0,
              totalBlocks: 0,
              lastBlockHeight: null,
            };
            prev.totalBlocks += 1;
            if (in24h) prev.blocks24h += 1;
            if (in7d) prev.blocks7d += 1;
            if (in30d) prev.blocks30d += 1;
            if (
              entry.height !== null &&
              (prev.lastBlockHeight === null || entry.height > prev.lastBlockHeight)
            ) {
              prev.lastBlockHeight = entry.height;
            }
            nextPoolWindows.set(attributedPoolId, prev);
          }
        }
        const lastBlockEstimatedAtMs =
          maxCreatedBlockTimestampMs !== null
            ? maxCreatedBlockTimestampMs
            : maxCreatedBlockHeight !== null && effectiveTipHeight > 0
              ? Math.max(
                  0,
                  tipAnchorMs -
                    Math.max(0, effectiveTipHeight - maxCreatedBlockHeight) *
                      BLOCK_TIME_SECONDS *
                      1000
                )
              : null;
        this.onChainPoolBlockWindows.clear();
        for (const [k, v] of nextPoolWindows.entries()) {
          this.onChainPoolBlockWindows.set(k, v);
        }
        this.hasOnChainBlockHistory = true;
        this.onChainFleetBlockWindows = {
          blocks24h: fleet24h,
          blocks7d: fleet7d,
          blocks30d: fleet30d,
          totalBlocks: createdBlocksList.length,
          lastBlockHeight: maxCreatedBlockHeight,
          lastBlockEstimatedAtMs,
        };
      } else if (validHeightCount === 0 && validTimestampCount === 0) {
        this.onChainPoolBlockWindows.clear();
        this.onChainFleetBlockWindows = null;
        this.hasOnChainBlockHistory = false;
      }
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
      existingPool?: StakingPool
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
      const preferredDelegationId = existingPool?.selfDelegation.delegationId;
      const hasPendingTxOnPreferred = Boolean(
        existingPool &&
          (existingPool.selfDelegation.pendingUnstakeTxId ||
            existingPool.selfDelegation.pendingHarvestTxId ||
            (existingPool.pendingSelfDelegationTargetMl ?? 0) > 0 ||
            this.host.getPendingSelfDelegationTx(poolId)?.delegationId === preferredDelegationId)
      );
      if (preferredDelegationId) {
        const matched = list.find((x) => x.delegationId === preferredDelegationId);
        if (matched && (matched.balanceAtoms > 0n || hasPendingTxOnPreferred)) {
          return {
            primary: matched,
            allIds,
            combinedBalanceMl,
            combinedBalanceAtoms: combinedAtoms,
          };
        }
        const sortedNonZero = list
          .filter((x) => x.balanceAtoms > 0n)
          .sort((a, b) =>
            b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
          );
        if (sortedNonZero.length > 0) {
          return {
            primary: sortedNonZero[0],
            allIds,
            combinedBalanceMl,
            combinedBalanceAtoms: combinedAtoms,
          };
        }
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
      hasRpcPledge: boolean;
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
      // On live Mintlayer Core v1.5.2 `staking_list_pools`, there is NO `staker_balance` field:
      // `p.pledge` returns the current compounded staker balance in full 11-decimal atoms.
      // Only treat `p.pledge` as immutable initial pledge when `p.staker_balance` is ALSO present
      // AND `p.pledge` is proven distinct (`< staker_balance`) or at the exact 40,000 ML protocol floor,
      // or when a valid `initial_pledge` field is explicitly returned.
      const minPledgeAtomsRpc = mlToAtomsFloor(MIN_PLEDGE_ML);
      const rawRpcStakerBalAtoms = parseDecimalToAtoms(p.staker_balance);
      const rawRpcPledgeFieldAtoms = parseDecimalToAtoms(p.pledge);
      const rawExplicitInitialPledgeAtoms = parseDecimalToAtoms(
        p.initial_pledge ?? p.initialPledge
      );
      const parsedPledgeAtoms = rawRpcStakerBalAtoms ?? rawRpcPledgeFieldAtoms;
      const rawInitialPledgeAtoms =
        rawExplicitInitialPledgeAtoms !== null &&
        rawExplicitInitialPledgeAtoms >= minPledgeAtomsRpc &&
        (parsedPledgeAtoms === null || rawExplicitInitialPledgeAtoms <= parsedPledgeAtoms)
          ? rawExplicitInitialPledgeAtoms
          : rawRpcStakerBalAtoms !== null &&
              rawRpcPledgeFieldAtoms !== null &&
              rawRpcPledgeFieldAtoms >= minPledgeAtomsRpc &&
              (rawRpcPledgeFieldAtoms < rawRpcStakerBalAtoms ||
                (rawRpcPledgeFieldAtoms === rawRpcStakerBalAtoms &&
                  rawRpcPledgeFieldAtoms === minPledgeAtomsRpc))
            ? rawRpcPledgeFieldAtoms
            : null;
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
      const picked = pickPrimaryDelegation(poolId, existingPool);
      parsedPoolEntries.push({
        poolId,
        pledgeMl,
        pledgeAtoms,
        hasRpcPledge: parsedPledgeAtoms !== null,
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
    const attemptedPostDecommSweepThisTick = new Set<string>();
    const syncNowMs = Date.now();
    for (const entry of parsedPoolEntries) {
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      const {
        poolId,
        pledgeAtoms,
        hasRpcPledge,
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
        totalStakeAtoms: null,
        pledgeAtoms: null,
        initialPledgeAtoms: null,
        delegationBalanceAtoms: null,
        costPerBlockMl: null,
        marginRatioPct: null,
        decommissionDestination: null,
        decommissioned: null,
      };
      // Preserve full 11-decimal BigInt atoms from both local wallet-rpc-daemon and indexer (never drop to 6-dec float).
      const idxStakerAtoms =
        idxMetrics.pledgeAtoms !== undefined && idxMetrics.pledgeAtoms !== null
          ? idxMetrics.pledgeAtoms
          : idxMetrics.pledgeMl !== null
            ? mlToAtomsFloor(idxMetrics.pledgeMl)
            : null;
      const idxInitialPledgeAtoms =
        idxMetrics.initialPledgeAtoms !== undefined && idxMetrics.initialPledgeAtoms !== null
          ? idxMetrics.initialPledgeAtoms
          : idxMetrics.initialPledgeMl !== null && idxMetrics.initialPledgeMl !== undefined
            ? mlToAtomsFloor(idxMetrics.initialPledgeMl)
            : null;
      const idxDelgAtoms =
        idxMetrics.delegationBalanceAtoms !== undefined && idxMetrics.delegationBalanceAtoms !== null
          ? idxMetrics.delegationBalanceAtoms
          : mlToAtomsFloor(idxMetrics.delegationBalanceMl ?? 0);
      const idxTotalStakeAtoms =
        idxMetrics.totalStakeAtoms !== undefined && idxMetrics.totalStakeAtoms !== null
          ? idxMetrics.totalStakeAtoms
          : idxMetrics.totalStakeMl !== null
            ? mlToAtomsFloor(idxMetrics.totalStakeMl)
            : null;

      // Active pool staker balance is strictly monotonic on-chain: prefer live local RPC 11-decimal atoms
      // (avoiding 120s-stale indexer cache regressions), while allowing a higher indexer staker_balance if
      // local RPC omitted staker_balance or returned only a static initial pledge.
      const effectiveStakerBalAtoms = hasRpcPledge
        ? idxStakerAtoms !== null && idxStakerAtoms > pledgeAtoms
          ? idxStakerAtoms
          : pledgeAtoms
        : idxStakerAtoms ?? pledgeAtoms;
      const minPledgeAtomsForMerge = mlToAtomsFloor(MIN_PLEDGE_ML);
      const validRpcInitialAtoms =
        initialPledgeAtoms !== null &&
        initialPledgeAtoms >= minPledgeAtomsForMerge &&
        initialPledgeAtoms <= effectiveStakerBalAtoms
          ? initialPledgeAtoms
          : null;
      const validIdxInitialAtoms =
        idxInitialPledgeAtoms !== null &&
        idxInitialPledgeAtoms >= minPledgeAtomsForMerge &&
        idxInitialPledgeAtoms <= effectiveStakerBalAtoms
          ? idxInitialPledgeAtoms
          : null;
      // Prefer a valid strictly-distinct (`< effectiveStakerBalAtoms`) initial pledge over an
      // unverified equal (`=== effectiveStakerBalAtoms`) or invalid candidate from the other source.
      const effectiveInitialPledgeAtoms =
        validRpcInitialAtoms !== null && validRpcInitialAtoms < effectiveStakerBalAtoms
          ? validRpcInitialAtoms
          : validIdxInitialAtoms !== null && validIdxInitialAtoms < effectiveStakerBalAtoms
            ? validIdxInitialAtoms
            : validRpcInitialAtoms ?? validIdxInitialAtoms;
      const effectivePledgeAtoms = effectiveStakerBalAtoms;
      const effectivePledgeMl = atomsToMlNumberFloor(effectiveStakerBalAtoms, 6);
      const effectiveCostPerBlockMl = rpcCostPerBlockMl ?? idxMetrics.costPerBlockMl;
      const effectiveMarginRatioPct = rpcMarginRatioPct ?? idxMetrics.marginRatioPct;
      const effectiveDecommissionDest = rpcDecommissionDest ?? idxMetrics.decommissionDestination;
      const effectiveDecommissioned = rpcDecommissioned ?? idxMetrics.decommissioned;
      // ALWAYS prefer live local wallet-rpc-daemon delegation_list_ids balance over stale external indexer cache!
      const effectiveDelgAtoms = delg ? delg.balanceAtoms : idxDelgAtoms;
      const effectiveDelgBalMl = atomsToMlNumberFloor(effectiveDelgAtoms, 6);
      // Prefer live local staking_list_pools `p.balance` whenever it is proven to include delegations
      // (Core v1.5.x full pool balance > pledge and >= pledge + owned delegations), when it is higher
      // than a 120s-stale indexer cache, or when external indexer is offline/429; only fall back to
      // external indexer when an older RPC omits delegated balance (`p.balance <= pledge`).
      const rpcBalanceIncludesDelegations =
        rpcTotalBalanceAtoms !== null &&
        rpcTotalBalanceAtoms > effectivePledgeAtoms &&
        rpcTotalBalanceAtoms >= effectivePledgeAtoms + combinedOwnedDelgAtoms;
      const confirmedTotalStakeAtoms =
        rpcTotalBalanceAtoms !== null &&
        (idxTotalStakeAtoms === null ||
          rpcBalanceIncludesDelegations ||
          rpcTotalBalanceAtoms > idxTotalStakeAtoms ||
          idxTotalStakeAtoms < effectivePledgeAtoms + effectiveDelgAtoms)
          ? rpcTotalBalanceAtoms
          : idxTotalStakeAtoms ?? rpcTotalBalanceAtoms;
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
        // Sync immutable on-chain parameters first so coldDecommissionAddress is authoritative for ledger correlation
        if (effectiveCostPerBlockMl !== null) {
          existing.costPerBlockMl = effectiveCostPerBlockMl;
        }
        if (effectiveMarginRatioPct !== null) {
          existing.marginRatioPct = effectiveMarginRatioPct;
        }
        if (effectiveDecommissionDest) {
          existing.coldDecommissionAddress = effectiveDecommissionDest;
        }
        // Populate compoundedPledgeRewardsMl accurately on Mainnet (M9):
        // Separate immutable base operator pledge (`initialPledgeMl` / original `pledgeMl`) from accrued rewards
        // (`effectiveStakerBalAtoms - basePledgeAtoms`) without ever overwriting `pledgeMl` upward with compounded rewards.
        const minPledgeAtoms = mlToAtomsFloor(MIN_PLEDGE_ML);
        const existingPledgeAtoms =
          existing.pledgeMl > 0 ? mlToAtomsFloor(existing.pledgeMl) : 0n;
        const hasValidExistingPledge = existingPledgeAtoms >= minPledgeAtoms;
        let persistedInitialPledgeAtoms =
          typeof existing.initialPledgeMl === 'number' &&
          Number.isFinite(existing.initialPledgeMl) &&
          mlToAtomsFloor(existing.initialPledgeMl) >= minPledgeAtoms
            ? mlToAtomsFloor(existing.initialPledgeMl)
            : null;
        // Strict no-upward-overwrite invariant: when a valid existing base pledge (>= MIN_PLEDGE_ML) is already known,
        // an inferred `effectiveInitialPledgeAtoms` (e.g. duplicate `staker_balance === pledge` alias fields)
        // can NEVER move `resolvedBasePledgeAtoms` or `existing.initialPledgeMl` upward above `existingPledgeAtoms`.
        const acceptableInferredInitialAtoms =
          effectiveInitialPledgeAtoms !== null &&
          effectiveInitialPledgeAtoms >= minPledgeAtoms &&
          effectiveStakerBalAtoms >= effectiveInitialPledgeAtoms &&
          (!hasValidExistingPledge || effectiveInitialPledgeAtoms <= existingPledgeAtoms)
            ? effectiveInitialPledgeAtoms
            : null;
        if (persistedInitialPledgeAtoms === null) {
          const isProvenInferredInitial =
            acceptableInferredInitialAtoms !== null &&
            (acceptableInferredInitialAtoms < effectiveStakerBalAtoms ||
              acceptableInferredInitialAtoms === minPledgeAtoms);
          const ledgerInitialAtoms =
            acceptableInferredInitialAtoms === null ||
            acceptableInferredInitialAtoms === effectiveStakerBalAtoms ||
            (hasValidExistingPledge &&
              acceptableInferredInitialAtoms === existingPledgeAtoms &&
              acceptableInferredInitialAtoms > minPledgeAtoms)
              ? (this.host.resolveInitialPledgeAtomsFromLedger?.(
                  existing,
                  effectiveStakerBalAtoms
                ) ?? null)
              : null;
          const acceptableLedgerInitialAtoms =
            ledgerInitialAtoms !== null &&
            ledgerInitialAtoms >= minPledgeAtoms &&
            effectiveStakerBalAtoms >= ledgerInitialAtoms &&
            (!hasValidExistingPledge || ledgerInitialAtoms <= existingPledgeAtoms)
              ? ledgerInitialAtoms
              : null;
          if (
            isProvenInferredInitial &&
            acceptableInferredInitialAtoms !== null &&
            (acceptableLedgerInitialAtoms === null ||
              acceptableInferredInitialAtoms <= acceptableLedgerInitialAtoms)
          ) {
            persistedInitialPledgeAtoms = acceptableInferredInitialAtoms;
            existing.initialPledgeMl = atomsToMlNumberFloor(acceptableInferredInitialAtoms, 6);
          } else if (acceptableLedgerInitialAtoms !== null) {
            persistedInitialPledgeAtoms = acceptableLedgerInitialAtoms;
            existing.initialPledgeMl = atomsToMlNumberFloor(acceptableLedgerInitialAtoms, 6);
          }
        }
        const resolvedBasePledgeAtoms =
          persistedInitialPledgeAtoms !== null &&
          effectiveStakerBalAtoms >= persistedInitialPledgeAtoms
            ? persistedInitialPledgeAtoms
            : acceptableInferredInitialAtoms !== null
              ? acceptableInferredInitialAtoms
              : hasValidExistingPledge && effectiveStakerBalAtoms >= existingPledgeAtoms
                ? existingPledgeAtoms
                : existingPledgeAtoms > 0n &&
                    existingPledgeAtoms < minPledgeAtoms &&
                    effectiveStakerBalAtoms >= minPledgeAtoms
                  ? minPledgeAtoms
                  : effectiveStakerBalAtoms;
        const resolvedCompoundedAtoms =
          effectiveStakerBalAtoms > resolvedBasePledgeAtoms
            ? effectiveStakerBalAtoms - resolvedBasePledgeAtoms
            : 0n;
        existing.pledgeMl = atomsToMlNumberFloor(resolvedBasePledgeAtoms, 6);
        existing.compoundedPledgeRewardsMl = atomsToMlNumberFloor(resolvedCompoundedAtoms, 6);
        if (allDelegationIds.length > 0) {
          existing.allDelegationIds = allDelegationIds;
        }
        let keptPriorPendingSlot = false;
        if (delg) {
          const prevDelegationId = existing.selfDelegation.delegationId;
          const switchedDelegationSlot =
            Boolean(prevDelegationId) && prevDelegationId !== delg.delegationId;
          if (
            existing.selfDelegation.pendingUnstakeTxId &&
            existing.selfDelegation.pendingUnstakeKind === 'post_decommission_sweep' &&
            effectiveDecommissioned !== true &&
            existing.state !== 'UNBONDING_LOCK' &&
            existing.state !== 'SWEPT_COMPLETE'
          ) {
            this.clearPendingUnstakeFields(existing.selfDelegation);
          }
          let handledPendingUnstakeThisSync = false;
          if (existing.selfDelegation.pendingUnstakeTxId) {
            const unstakeTargetId =
              existing.selfDelegation.pendingUnstakeDelegationId ||
              prevDelegationId ||
              delg.delegationId;
            const unstakeTargetEntry =
              (delgsByPool.get(poolId) ?? []).find((x) => x.delegationId === unstakeTargetId) ??
              (unstakeTargetId === delg.delegationId ? delg : undefined);
            const liveUnstakeAtoms = unstakeTargetEntry ? unstakeTargetEntry.balanceAtoms : 0n;
            const unstakeOutcome = await this.reconcilePendingUnstakeForPool(
              existing,
              liveUnstakeAtoms,
              syncNowMs,
              this.host.getActiveBlockHeight(),
              isEpochStale,
              knownPendingUnstakeByPoolId.get(existing.id) ?? null
            );
            if (unstakeOutcome === 'aborted') {
              return {
                ok: false,
                error: 'Aborted Live Mainnet sync due to operating mode change.',
              };
            }
            handledPendingUnstakeThisSync = true;
            if (unstakeOutcome === 'reconciled') {
              existing.selfDelegation.delegationId = delg.delegationId;
              if (unstakeTargetId !== delg.delegationId) {
                // Swept/unstaked prior slot disappeared from delegation_list_ids and reconciled
                // cleanly; immediately promote the remaining live primary slot so totalStakeMl
                // and saturationPct never collapse for a tick!
                existing.selfDelegation.stakedMl = atomsToMlNumberFloor(effectiveDelgAtoms, 6);
                existing.selfDelegation.pendingRewardsMl = 0;
                existing.selfDelegation.enabled = effectiveDelgAtoms > 0n;
                this.lastObservedDelgAtomsByPool.set(poolId, {
                  atoms: effectiveDelgAtoms,
                  observedAtMs: syncNowMs,
                  blockHeight: this.host.getActiveBlockHeight(),
                });
                this.host.recalcPoolMetrics(existing);
              }
            } else if (unstakeTargetId !== delg.delegationId) {
              // Still pending on prior slot: keep delegationId anchored to unstakeTargetId so
              // secondarySelfDelegationMl reflects remaining sibling slots accurately.
              keptPriorPendingSlot = true;
            } else {
              existing.selfDelegation.delegationId = delg.delegationId;
            }
          } else {
            existing.selfDelegation.delegationId = delg.delegationId;
          }

          if (!handledPendingUnstakeThisSync) {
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

          let baseStakeAtoms = switchedDelegationSlot
            ? effectiveDelgAtoms
            : existing.selfDelegation.stakedMl > 0
              ? mlToAtomsFloor(existing.selfDelegation.stakedMl)
              : existing.selfDelegation.pendingRewardsMl > 0
                ? 0n
                : effectiveDelgAtoms;

          const activePendingStake = this.host.getPendingSelfDelegationTx(poolId);
          const prevDelgObs = switchedDelegationSlot
            ? undefined
            : this.lastObservedDelgAtomsByPool.get(poolId);
          const currentTipH = this.host.getActiveBlockHeight();
          // H10: Fall back to persisted stakedMl + pendingRewardsMl on first sync after restart
          // so offline external self-delegation top-ups are still reconciled instead of auto-harvested.
          const persistedLastMs = Date.parse(existing.lastUpdatedAt || '');
          const effectiveBaselineObs = switchedDelegationSlot
            ? null
            : prevDelgObs ??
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
            !switchedDelegationSlot &&
            !existing.selfDelegation.pendingHarvestTxId &&
            !existing.selfDelegation.pendingUnstakeTxId &&
            !activePendingStake &&
            !reconciledPendingStakeThisSync &&
            !handledPendingUnstakeThisSync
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
          }
        } else {
          if (delgsRpc.ok && existing.selfDelegation.pendingUnstakeTxId) {
            const unstakeOutcome = await this.reconcilePendingUnstakeForPool(
              existing,
              0n,
              syncNowMs,
              this.host.getActiveBlockHeight(),
              isEpochStale,
              knownPendingUnstakeByPoolId.get(existing.id) ?? null
            );
            if (unstakeOutcome === 'aborted') {
              return {
                ok: false,
                error: 'Aborted Live Mainnet sync due to operating mode change.',
              };
            }
          }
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
        if (delgsRpc.ok) {
          const primaryAtomsForSecondary = keptPriorPendingSlot
            ? ((delgsByPool.get(poolId) ?? []).find(
                (x) => x.delegationId === existing.selfDelegation.delegationId
              )?.balanceAtoms ?? 0n)
            : delg
              ? effectiveDelgAtoms
              : 0n;
          const secondaryOwnedAtoms =
            combinedOwnedDelgAtoms > primaryAtomsForSecondary
              ? combinedOwnedDelgAtoms - primaryAtomsForSecondary
              : 0n;
          existing.secondarySelfDelegationMl =
            secondaryOwnedAtoms > 0n ? atomsToMlNumberFloor(secondaryOwnedAtoms, 6) : 0;
        }
        if (confirmedTotalStakeAtoms !== null) {
          const trackedSelfAtoms =
            mlToAtomsFloor(existing.selfDelegation.stakedMl) +
            mlToAtomsFloor(existing.selfDelegation.pendingRewardsMl) +
            mlToAtomsFloor(Math.max(0, existing.secondarySelfDelegationMl || 0));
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
        if (createdBlocksRpc.ok) {
          const perPoolBlocks = createdBlocksByPool.get(poolId);
          if (perPoolBlocks !== undefined) {
            existing.blocksSigned = perPoolBlocks;
          } else if (createdBlocksList.length === 0 || allEntriesHavePoolId) {
            existing.blocksSigned = 0;
          } else if (canAttributeToSolePool) {
            existing.blocksSigned = createdBlocksList.length;
          }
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
            this.host.clearPendingColdRequest(poolId, { preserveDeferredSweep: true });
            if (
              hasDeferred ||
              (existing.selfDelegation.delegationId &&
                (existing.selfDelegation.stakedMl > 0 ||
                  existing.selfDelegation.pendingRewardsMl > 0))
            ) {
              attemptedPostDecommSweepThisTick.add(poolId);
              await this.host.withMainnetTxLock(async () => {
                if (isEpochStale()) return;
                await this.host.executeDeferredSelfDelegationSweepForPool(
                  existing,
                  'Post-decommission',
                  { liveDelegationBalanceAtoms: delg ? delg.balanceAtoms : null }
                );
              });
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
        const candidateLabel = `Pool #${String(nextNum).padStart(2, '0')}`;
        const resolvedColdDest =
          effectiveDecommissionDest || this.host.getEffectiveColdAddressForPool();
        const minCreatedPledgeAtoms = mlToAtomsFloor(MIN_PLEDGE_ML);
        const validInferredCreatedInitialAtoms =
          effectiveInitialPledgeAtoms !== null &&
          effectiveInitialPledgeAtoms >= minCreatedPledgeAtoms &&
          effectiveStakerBalAtoms >= effectiveInitialPledgeAtoms
            ? effectiveInitialPledgeAtoms
            : null;
        const isProvenCreatedInitial =
          validInferredCreatedInitialAtoms !== null &&
          (validInferredCreatedInitialAtoms < effectiveStakerBalAtoms ||
            validInferredCreatedInitialAtoms === minCreatedPledgeAtoms);
        const ledgerInitialPledgeAtoms =
          validInferredCreatedInitialAtoms === null ||
          validInferredCreatedInitialAtoms === effectiveStakerBalAtoms
            ? (this.host.resolveInitialPledgeAtomsFromLedger?.(
                {
                  label: candidateLabel,
                  coldDecommissionAddress: resolvedColdDest,
                  createdAt: new Date(syncNowMs).toISOString(),
                },
                effectiveStakerBalAtoms
              ) ?? null)
            : null;
        const validLedgerCreatedInitialAtoms =
          ledgerInitialPledgeAtoms !== null &&
          ledgerInitialPledgeAtoms >= minCreatedPledgeAtoms &&
          effectiveStakerBalAtoms >= ledgerInitialPledgeAtoms
            ? ledgerInitialPledgeAtoms
            : null;
        const confirmedCreatedInitialPledgeAtoms =
          isProvenCreatedInitial &&
          validInferredCreatedInitialAtoms !== null &&
          (validLedgerCreatedInitialAtoms === null ||
            validInferredCreatedInitialAtoms <= validLedgerCreatedInitialAtoms)
            ? validInferredCreatedInitialAtoms
            : validLedgerCreatedInitialAtoms;
        const createdBasePledgeAtoms =
          confirmedCreatedInitialPledgeAtoms ?? effectiveStakerBalAtoms;
        const createdCompoundedAtoms =
          effectiveStakerBalAtoms > createdBasePledgeAtoms
            ? effectiveStakerBalAtoms - createdBasePledgeAtoms
            : 0n;
        const created = this.host.createMainnetPoolObject({
          index: nextNum,
          poolAddress: poolId,
          pledgeMl: atomsToMlNumberFloor(createdBasePledgeAtoms, 6),
          initialPledgeMl:
            confirmedCreatedInitialPledgeAtoms !== null
              ? atomsToMlNumberFloor(confirmedCreatedInitialPledgeAtoms, 6)
              : null,
          selfDelegationMl: effectiveDelgBalMl,
          externalDelegatedMl: extDelegated,
          costPerBlockMl: effectiveCostPerBlockMl ?? cfg.defaultCostPerBlockMl,
          marginRatioPct: effectiveMarginRatioPct ?? cfg.defaultMarginRatioPct,
          oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
          holdPolicy: cfg.defaultHoldPolicy,
          coldDecommissionAddress: resolvedColdDest,
          delegationId: delg?.delegationId ?? null,
          state:
            effectiveDecommissioned === true
              ? 'UNBONDING_LOCK'
              : stakingEnabled
                ? 'STAKING_ACTIVE'
                : 'PAUSED_MAINTENANCE',
        });
        created.compoundedPledgeRewardsMl = atomsToMlNumberFloor(createdCompoundedAtoms, 6);
        const createdSecondaryAtoms =
          delgsRpc.ok && delg && combinedOwnedDelgAtoms > effectiveDelgAtoms
            ? combinedOwnedDelgAtoms - effectiveDelgAtoms
            : 0n;
        created.secondarySelfDelegationMl =
          createdSecondaryAtoms > 0n ? atomsToMlNumberFloor(createdSecondaryAtoms, 6) : 0;
        created.allDelegationIds = allDelegationIds;
        const perPoolCreatedBlocks = createdBlocksByPool.get(poolId);
        created.blocksSigned = !createdBlocksRpc.ok
          ? 0
          : perPoolCreatedBlocks !== undefined
            ? perPoolCreatedBlocks
            : !allEntriesHavePoolId && canAttributeToSolePool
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
        if (effectiveDecommissioned !== true) {
          this.host.clearPendingPoolCreateTimeout?.();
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
      (p) =>
        (p.pendingSelfDelegationTargetMl ?? 0) > 0 &&
        !p.selfDelegation.pendingUnstakeTxId &&
        !p.poolAddress.startsWith('pending-tx:')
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
      if (createdBlocksRpc.ok && !onChainPoolIds.has(pool.poolAddress)) {
        const historicalBlocks = createdBlocksByPool.get(pool.poolAddress);
        if (historicalBlocks !== undefined) {
          pool.blocksSigned = historicalBlocks;
        }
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
        this.host.clearPendingColdRequest(pool.poolAddress, { preserveDeferredSweep: true });
        // Bind any live Account 0 delegation from delegation_list_ids before running post-decommission sweep
        // (covers externally decommissioned pools or pools with newly discovered delegation IDs).
        const liveDecommDelgs = delgsRpc.ok ? (delgsByPool.get(pool.poolAddress) ?? []) : [];
        const liveNonZeroDecommDelg =
          liveDecommDelgs.find(
            (d) => d.delegationId === pool.selfDelegation.delegationId && d.balanceAtoms > 0n
          ) ??
          liveDecommDelgs
            .filter((d) => d.balanceAtoms > 0n)
            .sort((a, b) =>
              b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
            )[0];
        if (liveNonZeroDecommDelg && !pool.selfDelegation.pendingUnstakeTxId) {
          const sameDecommSlot =
            liveNonZeroDecommDelg.delegationId === pool.selfDelegation.delegationId;
          pool.selfDelegation.delegationId = liveNonZeroDecommDelg.delegationId;
          pool.allDelegationIds = liveDecommDelgs.map((d) => d.delegationId);
          const totalDecommDelgAtoms = liveDecommDelgs.reduce((s, d) => s + d.balanceAtoms, 0n);
          const secondaryDecommAtoms =
            totalDecommDelgAtoms > liveNonZeroDecommDelg.balanceAtoms
              ? totalDecommDelgAtoms - liveNonZeroDecommDelg.balanceAtoms
              : 0n;
          pool.secondarySelfDelegationMl =
            secondaryDecommAtoms > 0n ? atomsToMlNumberFloor(secondaryDecommAtoms, 6) : 0;
          const curStakedAtoms = sameDecommSlot ? mlToAtomsFloor(pool.selfDelegation.stakedMl) : 0n;
          const boundedStaked =
            curStakedAtoms > 0n && curStakedAtoms <= liveNonZeroDecommDelg.balanceAtoms
              ? curStakedAtoms
              : liveNonZeroDecommDelg.balanceAtoms;
          pool.selfDelegation.stakedMl = atomsToMlNumberFloor(boundedStaked, 6);
          pool.selfDelegation.pendingRewardsMl = atomsToMlNumberFloor(
            liveNonZeroDecommDelg.balanceAtoms - boundedStaked,
            6
          );
          pool.selfDelegation.enabled = true;
          this.host.recalcPoolMetrics(pool);
        }
        // Run deferred self-delegation sweep once the pool exit is confirmed on-chain
        if (
          hasDeferred ||
          (pool.selfDelegation.delegationId &&
            (pool.selfDelegation.stakedMl > 0 || pool.selfDelegation.pendingRewardsMl > 0))
        ) {
          attemptedPostDecommSweepThisTick.add(pool.poolAddress);
          await this.host.withMainnetTxLock(async () => {
            if (isEpochStale()) return;
            await this.host.executeDeferredSelfDelegationSweepForPool(pool, 'Post-decommission', {
              liveDelegationBalanceAtoms: liveNonZeroDecommDelg
                ? liveNonZeroDecommDelg.balanceAtoms
                : null,
            });
          });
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

    // Reconcile live delegation_list_ids onto UNBONDING_LOCK & SWEPT_COMPLETE pools that are no longer
    // returned by staking_list_pools, and automatically retry any unswept post-decommission self-delegations
    // once the hot wallet is unlocked.
    if (delgsRpc.ok) {
      const currentTipForDecomm = this.host.getActiveBlockHeight();
      const poolsNeedingPostDecommRetry: Array<{ pool: StakingPool; liveAtoms: bigint }> = [];
      for (const pool of state.pools) {
        if (isEpochStale()) {
          return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
        }
        if (pool.state !== 'UNBONDING_LOCK' && pool.state !== 'SWEPT_COMPLETE') continue;

        const poolDelgs = delgsByPool.get(pool.poolAddress) ?? [];
        if (poolDelgs.length > 0) {
          pool.allDelegationIds = poolDelgs.map((d) => d.delegationId);
        }

        if (!onChainPoolIds.has(pool.poolAddress)) {
          let unstakeStillPending = false;
          if (pool.selfDelegation.pendingUnstakeTxId) {
            const targetDelgId =
              pool.selfDelegation.pendingUnstakeDelegationId || pool.selfDelegation.delegationId;
            const matchedDelg = targetDelgId
              ? poolDelgs.find((d) => d.delegationId === targetDelgId)
              : undefined;
            const liveAtomsForPending = matchedDelg ? matchedDelg.balanceAtoms : 0n;
            const outcome = await this.reconcilePendingUnstakeForPool(
              pool,
              liveAtomsForPending,
              syncNowMs,
              currentTipForDecomm,
              isEpochStale,
              knownPendingUnstakeByPoolId.get(pool.id) ?? null
            );
            if (outcome === 'aborted') {
              return {
                ok: false,
                error: 'Aborted Live Mainnet sync due to operating mode change.',
              };
            }
            unstakeStillPending = outcome === 'still_pending';
          }

          if (!unstakeStillPending && !pool.selfDelegation.pendingUnstakeTxId) {
            const nextNonZeroDelg =
              poolDelgs.find(
                (d) => d.delegationId === pool.selfDelegation.delegationId && d.balanceAtoms > 0n
              ) ??
              poolDelgs
                .filter((d) => d.balanceAtoms > 0n)
                .sort((a, b) =>
                  b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
                )[0];

            if (nextNonZeroDelg) {
              const sameSlot = nextNonZeroDelg.delegationId === pool.selfDelegation.delegationId;
              pool.selfDelegation.delegationId = nextNonZeroDelg.delegationId;
              const totalPoolDelgAtoms = poolDelgs.reduce((s, d) => s + d.balanceAtoms, 0n);
              const secondaryPoolDelgAtoms =
                totalPoolDelgAtoms > nextNonZeroDelg.balanceAtoms
                  ? totalPoolDelgAtoms - nextNonZeroDelg.balanceAtoms
                  : 0n;
              pool.secondarySelfDelegationMl =
                secondaryPoolDelgAtoms > 0n ? atomsToMlNumberFloor(secondaryPoolDelgAtoms, 6) : 0;
              const curStakedAtoms = sameSlot ? mlToAtomsFloor(pool.selfDelegation.stakedMl) : 0n;
              const curRewardsAtoms = sameSlot
                ? mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0))
                : 0n;
              const boundedStaked =
                curStakedAtoms > 0n && curStakedAtoms <= nextNonZeroDelg.balanceAtoms
                  ? curStakedAtoms
                  : sameSlot && curStakedAtoms === 0n && curRewardsAtoms > 0n
                    ? 0n
                    : nextNonZeroDelg.balanceAtoms;
              pool.selfDelegation.stakedMl = atomsToMlNumberFloor(boundedStaked, 6);
              pool.selfDelegation.pendingRewardsMl = atomsToMlNumberFloor(
                nextNonZeroDelg.balanceAtoms - boundedStaked,
                6
              );
              pool.selfDelegation.enabled = true;
              this.host.recalcPoolMetrics(pool);
            } else if (
              pool.selfDelegation.stakedMl > 0 ||
              pool.selfDelegation.pendingRewardsMl > 0 ||
              (pool.secondarySelfDelegationMl ?? 0) > 0 ||
              pool.selfDelegation.enabled
            ) {
              pool.selfDelegation.stakedMl = 0;
              pool.selfDelegation.pendingRewardsMl = 0;
              pool.secondarySelfDelegationMl = 0;
              pool.selfDelegation.enabled = false;
              this.host.recalcPoolMetrics(pool);
              this.host.appendLog(
                'lifecycle',
                `Reconciled zero self-delegation balance on decommissioned ${pool.label}`,
                'No remaining balance reported by delegation_list_ids for this decommissioned pool.',
                'info',
                undefined,
                pool.id
              );
            }
          }
        } else if (!pool.selfDelegation.pendingUnstakeTxId) {
          // Even when staking_list_pools still returns a decommissioned pool, cascade to any remaining
          // non-zero sibling Account 0 delegation slot as soon as the primary slot reaches 0 ML.
          const currentLive = pool.selfDelegation.delegationId
            ? poolDelgs.find((d) => d.delegationId === pool.selfDelegation.delegationId)
            : undefined;
          if (!currentLive || currentLive.balanceAtoms <= 0n) {
            const nextSibling = poolDelgs
              .filter((d) => d.balanceAtoms > 0n)
              .sort((a, b) =>
                b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
              )[0];
            if (nextSibling) {
              pool.selfDelegation.delegationId = nextSibling.delegationId;
              pool.selfDelegation.stakedMl = atomsToMlNumberFloor(nextSibling.balanceAtoms, 6);
              pool.selfDelegation.pendingRewardsMl = 0;
              pool.selfDelegation.enabled = true;
              this.host.recalcPoolMetrics(pool);
            }
          }
        }

        if (
          !attemptedPostDecommSweepThisTick.has(pool.poolAddress) &&
          !pool.selfDelegation.pendingUnstakeTxId &&
          !pool.selfDelegation.pendingHarvestTxId &&
          Boolean(pool.selfDelegation.delegationId)
        ) {
          const matchedLive = poolDelgs.find(
            (d) => d.delegationId === pool.selfDelegation.delegationId
          );
          const liveAtoms = matchedLive ? matchedLive.balanceAtoms : 0n;
          if (liveAtoms > 0n) {
            poolsNeedingPostDecommRetry.push({ pool, liveAtoms });
          }
        }
      }

      const lwNow = state.liveDaemonWallet;
      if (
        poolsNeedingPostDecommRetry.length > 0 &&
        lwNow.walletOpen &&
        !lwNow.walletLocked &&
        this.host.getWalletLockState() === 'unlocked'
      ) {
        await this.host.withMainnetTxLock(async () => {
          for (const { pool, liveAtoms } of poolsNeedingPostDecommRetry) {
            if (isEpochStale()) return;
            if (
              !state.liveDaemonWallet.walletOpen ||
              state.liveDaemonWallet.walletLocked ||
              this.host.getWalletLockState() !== 'unlocked'
            ) {
              break;
            }
            if (pool.state !== 'UNBONDING_LOCK' && pool.state !== 'SWEPT_COMPLETE') continue;
            if (pool.selfDelegation.pendingUnstakeTxId || pool.selfDelegation.pendingHarvestTxId) {
              continue;
            }
            await this.host.executeDeferredSelfDelegationSweepForPool(
              pool,
              'Post-decommission retry',
              {
                respectBackoff: true,
                liveDelegationBalanceAtoms: liveAtoms,
              }
            );
          }
        });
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
      delegationsRpcOk: delgsRpc.ok,
      message,
      state: this.host.getPublicState(),
    };
  }
}
