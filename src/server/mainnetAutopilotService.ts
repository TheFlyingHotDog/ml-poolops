import fs from 'fs';
import path from 'path';
import { validateMintlayerAddress } from '../shared/bech32.ts';
import { formatDilutionPct, formatSaturationPct } from '../shared/collapsibleSections.ts';
import { writeJsonAtomically } from './userDataStore.ts';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AuditLogEntry,
  type AutoFillPhase,
  type HoldDurationOption,
  type LiveDaemonWalletState,
  type OrchestratorState,
  type PendingColdDecommissionRequest,
  type StakingPool,
  type TaxEventType,
} from '../shared/types.ts';
import { parseDecimalToAtoms, type MintlayerRpcMethod } from './mintlayerRpc.ts';
import { isAmbiguousMintlayerRpcResult } from './hotWalletRpcService.ts';
import {
  AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS,
  AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS,
  ATOMS_PER_ML,
  atomsToFixedDecimal,
  atomsToMlNumberFloor,
  AUTOPILOT_HARVEST_PACING_MS,
  AUTOPILOT_MAX_HARVESTS_PER_TICK,
  AUTOPILOT_MAX_TRIMS_PER_TICK,
  AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS,
  AUTOPILOT_TRIM_PACING_MS,
  AUTO_TRIM_MIN_GAS_UTXO_ML,
  AUTO_TRIM_MIN_THRESHOLD_ML,
  computeAutoFillCapMlForPool,
  computeAutoTrimPlanAtoms,
  computePoolFillHeadroomAtoms,
  computePoolSaturationPercent,
  ESTIMATED_NETWORK_FEE_ML,
  FEE_BUFFER_PER_POOL_ML,
  MIN_PLEDGE_ML,
  mlToAtomsFloor,
} from './orchestratorMath.ts';

export type PendingSelfDelegationSource =
  | 'auto_fill'
  | 'manual_topup'
  | 'policy_update'
  | 'pool_creation';

export interface PendingSelfDelegationTxRecord {
  delegationId: string;
  txId: string | null;
  baselineBalanceAtoms: bigint;
  basePrincipalAtoms?: bigint;
  targetAtoms: bigint;
  dispatchedAtMs: number;
  ambiguousTimeout: boolean;
  principalAlreadyCredited?: boolean;
  source?: PendingSelfDelegationSource;
}

export interface MainnetAutopilotHost {
  getState: () => OrchestratorState;
  getPublicState: () => OrchestratorState;
  getUserDataDir?: () => string;
  isOutsideAppDir?: () => boolean;
  getModeEpoch: () => number;
  getWalletLockState: () => 'unlocked' | 'locked' | 'unknown';
  setWalletLockState: (next: 'unlocked' | 'locked' | 'unknown') => void;
  getConfirmedSpendableAtoms: () => bigint;
  isOperatorPausedMainnetStaking: () => boolean;
  canScalePoolsTo: (
    targetPoolCount: number,
    currentPoolCount: number
  ) => { allowed: boolean; reason?: string };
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
    ambiguousTransport?: boolean;
    ambiguousTxId?: string | null;
  }>;
  probeLiveDaemonWallet: () => Promise<{
    ok: boolean;
    liveDaemonWallet: LiveDaemonWalletState;
    error?: string;
  }>;
  fetchLiveDaemonHotAddresses: () => Promise<Set<string>>;
  fetchLiveDaemonHotAddressesWithStatus?: () => Promise<{
    ok: boolean;
    addresses: Set<string>;
    error?: string;
  }>;
  extractPoolIdSet: (raw: unknown) => Set<string>;
  resolveNewPoolIdAfterCreate: (
    rpcResult: unknown,
    existingPoolIds: Set<string>
  ) => Promise<string | null>;
  resolveActualMainnetTxFeeMl: (rpcResult: unknown, txId?: string | null) => Promise<number>;
  ensureDaemonDelegationOwnerAddress: () => Promise<{
    ok: boolean;
    address?: string;
    error?: string;
  }>;
  checkPendingTxStatus: (
    txId: string
  ) => Promise<'confirmed' | 'mempool' | 'not_found' | 'unknown'>;
  syncLiveMainnetFromWalletRpc: (quiet?: boolean) => Promise<{
    ok: boolean;
    stakingEnabled?: boolean;
    syncedPools?: number;
    syncedDelegations?: number;
    delegationsRpcOk?: boolean;
    message?: string;
    error?: string;
    state?: OrchestratorState;
  }>;
  initiateDecommissionUnlocked: (
    pool: StakingPool,
    reason: string
  ) => Promise<{
    ok: boolean;
    error?: string;
    requiresColdSignature?: boolean;
    pendingColdDecommission?: PendingColdDecommissionRequest;
  }>;
  deleteIndexerCacheEntry: (poolAddress: string) => void;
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
  recordDelegationUnbondingLock?: (opts: {
    kind: 'delegation_unstake' | 'delegation_harvest';
    poolId: string;
    poolLabel: string;
    delegationId: string | null;
    amountMl: number;
    destinationAddress: string;
    txHash?: string | null;
    pendingMempool?: boolean;
  }) => void;
  rollbackEvictedSelfDelegationStake?: (opts: {
    txHash?: string | null;
    targetAtoms: bigint;
    source?: PendingSelfDelegationSource;
  }) => void;
  appendLog: (
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity?: AuditLogEntry['severity'],
    rpcMethod?: string,
    poolId?: string
  ) => void;
}

export class MainnetAutopilotService {
  private readonly host: MainnetAutopilotHost;
  private readonly pendingSelfDelegationTxByPool = new Map<string, PendingSelfDelegationTxRecord>();
  private readonly pendingDelegationCreateTimeoutByPool = new Map<string, number>();
  private pendingPoolCreateTimeoutAtMs: number | null = null;
  private autoLaunchConsecutiveFailures = 0;
  private autoLaunchBackoffUntilMs = 0;
  private lastAutoLaunchBackoffLogAtMs = 0;
  private mainnetTickInFlight = false;
  private lastMainnetAutopilotWallMs: number | null = null;
  private manualHoldNotifiedAtReserve = false;
  private lastHarvestBatchDispatched = 0;
  private lastHarvestBatchRunAt: string | null = null;
  private lastAutoTrimLowGasLogAtMs = 0;
  private readonly lastHoldDecommDeferLogAtByPool = new Map<string, number>();
  private readonly ambiguousHarvestHoldoffUntilByPool = new Map<string, number>();
  private readonly ambiguousDecommissionHoldoffUntilByPool = new Map<string, number>();
  private ambiguousSweepHoldoffUntilMs: number | null = null;

  constructor(host: MainnetAutopilotHost) {
    this.host = host;
    this.hydratePendingSelfDelegationStore();
  }

  private getPendingSelfDelegationFilePath(): string | null {
    if (!this.host.getUserDataDir || this.host.isOutsideAppDir?.() === false) return null;
    return path.join(this.host.getUserDataDir(), 'pending-self-delegations.json');
  }

  private persistPendingSelfDelegationStore(): void {
    const filePath = this.getPendingSelfDelegationFilePath();
    if (!filePath) return;
    try {
      const items = Array.from(this.pendingSelfDelegationTxByPool.entries()).map(([poolId, rec]) => ({
        poolId,
        delegationId: rec.delegationId,
        txId: rec.txId,
        baselineBalanceAtoms: rec.baselineBalanceAtoms.toString(),
        basePrincipalAtoms:
          rec.basePrincipalAtoms !== undefined ? rec.basePrincipalAtoms.toString() : undefined,
        targetAtoms: rec.targetAtoms.toString(),
        dispatchedAtMs: rec.dispatchedAtMs,
        ambiguousTimeout: rec.ambiguousTimeout,
        principalAlreadyCredited: rec.principalAlreadyCredited === true,
        ...(rec.source ? { source: rec.source } : {}),
      }));
      const createTimeouts = Array.from(this.pendingDelegationCreateTimeoutByPool.entries()).map(
        ([poolId, dispatchedAtMs]) => ({ poolId, dispatchedAtMs })
      );
      const nowMs = Date.now();
      const ambiguousHarvestHoldoffs = Array.from(this.ambiguousHarvestHoldoffUntilByPool.entries())
        .filter(([, holdoffUntilMs]) => Number.isFinite(holdoffUntilMs) && holdoffUntilMs > nowMs)
        .map(([poolId, holdoffUntilMs]) => ({ poolId, holdoffUntilMs }));
      const ambiguousDecommissionHoldoffs = Array.from(
        this.ambiguousDecommissionHoldoffUntilByPool.entries()
      )
        .filter(([, holdoffUntilMs]) => Number.isFinite(holdoffUntilMs) && holdoffUntilMs > nowMs)
        .map(([poolId, holdoffUntilMs]) => ({ poolId, holdoffUntilMs }));
      const activeSweepHoldoffUntilMs =
        this.ambiguousSweepHoldoffUntilMs !== null &&
        Number.isFinite(this.ambiguousSweepHoldoffUntilMs) &&
        this.ambiguousSweepHoldoffUntilMs > nowMs
          ? this.ambiguousSweepHoldoffUntilMs
          : null;
      writeJsonAtomically(
        filePath,
        {
          schemaVersion: 1,
          updatedAt: new Date().toISOString(),
          items,
          createTimeouts,
          pendingPoolCreateTimeoutAtMs: this.pendingPoolCreateTimeoutAtMs,
          ambiguousHarvestHoldoffs,
          ambiguousDecommissionHoldoffs,
          ambiguousSweepHoldoffUntilMs: activeSweepHoldoffUntilMs,
        },
        'pending-self-delegations'
      );
    } catch {
      // Non-fatal persistence failure
    }
  }

  public hydratePendingSelfDelegationStore(): void {
    const filePath = this.getPendingSelfDelegationFilePath();
    if (!filePath || !fs.existsSync(filePath)) return;
    let shouldPruneOnDisk = false;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as {
        items?: unknown;
        createTimeouts?: unknown;
        pendingPoolCreateTimeoutAtMs?: unknown;
        ambiguousHarvestHoldoffs?: unknown;
        ambiguousDecommissionHoldoffs?: unknown;
        ambiguousSweepHoldoffUntilMs?: unknown;
      };
      if (Array.isArray(parsed?.items)) {
        for (const item of parsed.items) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const poolId = String(rec.poolId || '').trim();
          const delegationId = String(rec.delegationId || '').trim();
          const baseStr = String(rec.baselineBalanceAtoms || '').trim();
          const targetStr = String(rec.targetAtoms || '').trim();
          const dispatchedAtMs = Number(rec.dispatchedAtMs);
          if (
            !validateMintlayerAddress(poolId, ['mpool']).valid ||
            !validateMintlayerAddress(delegationId, ['mdelg']).valid ||
            !/^\d+$/.test(baseStr) ||
            !/^\d+$/.test(targetStr) ||
            !Number.isFinite(dispatchedAtMs)
          ) {
            continue;
          }
          const basePrincipalStr =
            typeof rec.basePrincipalAtoms === 'string' && /^\d+$/.test(rec.basePrincipalAtoms.trim())
              ? rec.basePrincipalAtoms.trim()
              : null;
          const rawSource = typeof rec.source === 'string' ? rec.source.trim() : '';
          const validSource: PendingSelfDelegationSource | undefined =
            rawSource === 'auto_fill' ||
            rawSource === 'manual_topup' ||
            rawSource === 'policy_update' ||
            rawSource === 'pool_creation'
              ? rawSource
              : undefined;
          this.pendingSelfDelegationTxByPool.set(poolId, {
            delegationId,
            txId: typeof rec.txId === 'string' && rec.txId.trim() ? rec.txId.trim() : null,
            baselineBalanceAtoms: BigInt(baseStr),
            ...(basePrincipalStr !== null ? { basePrincipalAtoms: BigInt(basePrincipalStr) } : {}),
            targetAtoms: BigInt(targetStr),
            dispatchedAtMs,
            ambiguousTimeout: rec.ambiguousTimeout === true,
            principalAlreadyCredited: rec.principalAlreadyCredited === true,
            ...(validSource ? { source: validSource } : {}),
          });
        }
      }
      if (Array.isArray(parsed?.createTimeouts)) {
        for (const item of parsed.createTimeouts) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const poolId = String(rec.poolId || '').trim();
          const dispatchedAtMs = Number(rec.dispatchedAtMs);
          if (validateMintlayerAddress(poolId, ['mpool']).valid && Number.isFinite(dispatchedAtMs)) {
            this.pendingDelegationCreateTimeoutByPool.set(poolId, dispatchedAtMs);
          }
        }
      }
      if (
        typeof parsed?.pendingPoolCreateTimeoutAtMs === 'number' &&
        Number.isFinite(parsed.pendingPoolCreateTimeoutAtMs) &&
        parsed.pendingPoolCreateTimeoutAtMs > 0
      ) {
        if (Date.now() - parsed.pendingPoolCreateTimeoutAtMs < AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS) {
          this.pendingPoolCreateTimeoutAtMs = parsed.pendingPoolCreateTimeoutAtMs;
        } else {
          this.pendingPoolCreateTimeoutAtMs = null;
          shouldPruneOnDisk = true;
        }
      }
      const hydrateNowMs = Date.now();
      if (Array.isArray(parsed?.ambiguousHarvestHoldoffs)) {
        for (const item of parsed.ambiguousHarvestHoldoffs) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const poolId = String(rec.poolId || '').trim();
          const holdoffUntilMs = Number(rec.holdoffUntilMs);
          if (
            validateMintlayerAddress(poolId, ['mpool']).valid &&
            Number.isFinite(holdoffUntilMs) &&
            holdoffUntilMs > hydrateNowMs
          ) {
            this.ambiguousHarvestHoldoffUntilByPool.set(poolId, holdoffUntilMs);
          } else {
            shouldPruneOnDisk = true;
          }
        }
      }
      if (Array.isArray(parsed?.ambiguousDecommissionHoldoffs)) {
        for (const item of parsed.ambiguousDecommissionHoldoffs) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const poolId = String(rec.poolId || '').trim();
          const holdoffUntilMs = Number(rec.holdoffUntilMs);
          if (
            validateMintlayerAddress(poolId, ['mpool']).valid &&
            Number.isFinite(holdoffUntilMs) &&
            holdoffUntilMs > hydrateNowMs
          ) {
            this.ambiguousDecommissionHoldoffUntilByPool.set(poolId, holdoffUntilMs);
          } else {
            shouldPruneOnDisk = true;
          }
        }
      }
      if (
        typeof parsed?.ambiguousSweepHoldoffUntilMs === 'number' &&
        Number.isFinite(parsed.ambiguousSweepHoldoffUntilMs) &&
        parsed.ambiguousSweepHoldoffUntilMs > 0
      ) {
        if (parsed.ambiguousSweepHoldoffUntilMs > hydrateNowMs) {
          this.ambiguousSweepHoldoffUntilMs = parsed.ambiguousSweepHoldoffUntilMs;
        } else {
          this.ambiguousSweepHoldoffUntilMs = null;
          shouldPruneOnDisk = true;
        }
      }
    } catch {
      // Corrupt file ignored safely
    }
    if (shouldPruneOnDisk) {
      this.persistPendingSelfDelegationStore();
    }
  }

  public getAutopilotTelemetry(): {
    lastMainnetAutopilotWallMs: number | null;
    lastHarvestBatchDispatched: number;
    lastHarvestBatchRunAt: string | null;
  } {
    return {
      lastMainnetAutopilotWallMs: this.lastMainnetAutopilotWallMs,
      lastHarvestBatchDispatched: this.lastHarvestBatchDispatched,
      lastHarvestBatchRunAt: this.lastHarvestBatchRunAt,
    };
  }

  public getPendingSelfDelegationTx(poolId: string): PendingSelfDelegationTxRecord | undefined {
    return this.pendingSelfDelegationTxByPool.get(poolId);
  }

  public setPendingSelfDelegationTx(poolId: string, rec: PendingSelfDelegationTxRecord): void {
    this.pendingSelfDelegationTxByPool.set(poolId, rec);
    this.persistPendingSelfDelegationStore();
  }

  public deletePendingSelfDelegationTx(poolId: string): boolean {
    if (this.pendingSelfDelegationTxByPool.delete(poolId)) {
      this.persistPendingSelfDelegationStore();
      return true;
    }
    return false;
  }

  public hasPendingDelegationCreateTimeout(poolAddress: string, nowMs = Date.now()): boolean {
    const priorMs = this.pendingDelegationCreateTimeoutByPool.get(poolAddress);
    return priorMs !== undefined && nowMs - priorMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS;
  }

  public recordPendingDelegationCreateTimeout(poolAddress: string, nowMs = Date.now()): void {
    this.pendingDelegationCreateTimeoutByPool.set(poolAddress, nowMs);
    this.persistPendingSelfDelegationStore();
  }

  public clearPendingDelegationCreateTimeout(poolAddress: string): void {
    if (this.pendingDelegationCreateTimeoutByPool.delete(poolAddress)) {
      this.persistPendingSelfDelegationStore();
    }
  }

  public getAmbiguousHarvestHoldoffRemainingSec(
    poolAddress: string,
    nowMs = Date.now()
  ): number | null {
    const until = this.ambiguousHarvestHoldoffUntilByPool.get(poolAddress);
    if (until === undefined) return null;
    if (nowMs < until) {
      return Math.max(1, Math.ceil((until - nowMs) / 1000));
    }
    this.ambiguousHarvestHoldoffUntilByPool.delete(poolAddress);
    this.persistPendingSelfDelegationStore();
    return null;
  }

  public recordAmbiguousHarvestHoldoff(poolAddress: string, nowMs = Date.now()): void {
    this.ambiguousHarvestHoldoffUntilByPool.set(
      poolAddress,
      nowMs + AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS
    );
    this.persistPendingSelfDelegationStore();
  }

  public getAmbiguousDecommissionHoldoffRemainingSec(
    poolAddress: string,
    nowMs = Date.now()
  ): number | null {
    const until = this.ambiguousDecommissionHoldoffUntilByPool.get(poolAddress);
    if (until === undefined) return null;
    if (nowMs < until) {
      return Math.max(1, Math.ceil((until - nowMs) / 1000));
    }
    this.ambiguousDecommissionHoldoffUntilByPool.delete(poolAddress);
    this.persistPendingSelfDelegationStore();
    return null;
  }

  public recordAmbiguousDecommissionHoldoff(poolAddress: string, nowMs = Date.now()): void {
    this.ambiguousDecommissionHoldoffUntilByPool.set(
      poolAddress,
      nowMs + AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS
    );
    this.persistPendingSelfDelegationStore();
  }

  public getAmbiguousSweepHoldoffRemainingSec(nowMs = Date.now()): number | null {
    if (this.ambiguousSweepHoldoffUntilMs === null) return null;
    if (nowMs < this.ambiguousSweepHoldoffUntilMs) {
      return Math.max(1, Math.ceil((this.ambiguousSweepHoldoffUntilMs - nowMs) / 1000));
    }
    this.ambiguousSweepHoldoffUntilMs = null;
    this.persistPendingSelfDelegationStore();
    return null;
  }

  public recordAmbiguousSweepHoldoff(nowMs = Date.now()): void {
    this.ambiguousSweepHoldoffUntilMs = nowMs + AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS;
    this.persistPendingSelfDelegationStore();
  }

  public getQueuedSelfDelegationAtomsForPool(pool: StakingPool): bigint {
    let queued =
      (pool.pendingSelfDelegationTargetMl ?? 0) > 0
        ? mlToAtomsFloor(pool.pendingSelfDelegationTargetMl ?? 0)
        : 0n;
    const pendingRec = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
    if (pendingRec && !pendingRec.principalAlreadyCredited) {
      queued += pendingRec.targetAtoms;
    }
    return queued;
  }

  public getAmbiguousPendingSelfDelegationAtomsExcludingPool(excludePoolAddress: string): bigint {
    let reserved = 0n;
    for (const [poolAddr, rec] of this.pendingSelfDelegationTxByPool.entries()) {
      if (poolAddr === excludePoolAddress) continue;
      if (rec.ambiguousTimeout && !rec.principalAlreadyCredited) {
        reserved += rec.targetAtoms;
      }
    }
    return reserved;
  }

  public evaluateAutoFillStatus(): {
    targetCapMl: number;
    activePool: StakingPool | null;
    remainingToTargetMl: number;
    totalFleetRemainingMl: number;
    phase: AutoFillPhase;
    hasUnfilledTarget: boolean;
    statusSummary: string;
  } {
    const state = this.host.getState();
    const rs = state.rewardStrategy;
    const targetPct = rs.autoFillTargetSaturationPct;
    const targetCapMl = computeAutoFillCapMlForPool(targetPct);
    const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const getHeadroom = (pool: StakingPool) =>
      computePoolFillHeadroomAtoms(
        pool.totalStakeMl,
        targetPct,
        pool.oversaturationThresholdPct,
        this.getQueuedSelfDelegationAtomsForPool(pool)
      );
    const describePendingFill = (
      pool: StakingPool
    ): {
      targetCapMl: number;
      activePool: StakingPool;
      remainingToTargetMl: number;
      totalFleetRemainingMl: number;
      phase: AutoFillPhase;
      hasUnfilledTarget: boolean;
      statusSummary: string;
    } | null => {
      const rec = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
      if (!rec) return null;
      const h = getHeadroom(pool);
      if (rec.ambiguousTimeout) {
        return {
          targetCapMl: h.capMl || targetCapMl,
          activePool: pool,
          remainingToTargetMl: h.remainingMl,
          totalFleetRemainingMl: h.remainingMl,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: true,
          statusSummary: `Auto-Fill delegation_stake on ${pool.label} timed out without confirmation — sync wallet and verify pool balance.`,
        };
      }
      return {
        targetCapMl: h.capMl || targetCapMl,
        activePool: pool,
        remainingToTargetMl: h.remainingMl,
        totalFleetRemainingMl: h.remainingMl,
        phase: 'awaiting_pool_or_funds',
        hasUnfilledTarget: true,
        statusSummary: `Waiting for in-flight Auto-Fill delegation_stake on ${pool.label} to confirm on Mainnet (~2 min).`,
      };
    };

    if (rs.autoFillPoolSelection === 'selected_pool') {
      const targetKey = (rs.autoFillTargetPoolId || '').trim();
      const selected = targetKey
        ? state.pools.find((p) => p.id === targetKey || p.poolAddress === targetKey) ?? null
        : null;
      if (!selected) {
        return {
          targetCapMl,
          activePool: null,
          remainingToTargetMl: 0,
          totalFleetRemainingMl: 0,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: false,
          statusSummary:
            'Select an active pool to auto-fill, or switch selection to Lowest Saturation.',
        };
      }
      if (
        selected.state === 'DECOMMISSIONING' ||
        selected.state === 'UNBONDING_LOCK' ||
        selected.state === 'SWEPT_COMPLETE'
      ) {
        return {
          targetCapMl,
          activePool: null,
          remainingToTargetMl: 0,
          totalFleetRemainingMl: 0,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: false,
          statusSummary: `${selected.label} is no longer active (${selected.state.replace(/_/g, ' ')}) — choose another pool or switch to Lowest Saturation.`,
        };
      }
      const h = getHeadroom(selected);
      const effectiveSelectedPct =
        selected.oversaturationThresholdPct > 0
          ? Math.min(targetPct, selected.oversaturationThresholdPct)
          : targetPct;
      if (selected.state === 'CREATING_POOL') {
        return {
          targetCapMl: h.capMl || targetCapMl,
          activePool: selected,
          remainingToTargetMl: h.remainingMl,
          totalFleetRemainingMl: h.remainingMl,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: true,
          statusSummary: `Waiting for ${selected.label} to confirm on Mainnet before auto-filling toward ${effectiveSelectedPct}% cap.`,
        };
      }
      if (selected.state === 'PAUSED_MAINTENANCE' && h.remainingAtoms >= ATOMS_PER_ML) {
        return {
          targetCapMl: h.capMl,
          activePool: selected,
          remainingToTargetMl: h.remainingMl,
          totalFleetRemainingMl: h.remainingMl,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: true,
          statusSummary: `${selected.label} is paused for maintenance (~${Math.round(h.remainingMl).toLocaleString()} ML remaining to ${effectiveSelectedPct}% cap). Resume staking to auto-fill.`,
        };
      }
      if (selected.state === 'OVERSATURATED_HOLD' && h.remainingAtoms >= ATOMS_PER_ML) {
        return {
          targetCapMl: h.capMl,
          activePool: selected,
          remainingToTargetMl: h.remainingMl,
          totalFleetRemainingMl: h.remainingMl,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: true,
          statusSummary: `${selected.label} is in Oversaturated Hold — waiting for hold reset before auto-filling toward ${effectiveSelectedPct}% cap.`,
        };
      }
      if (!validateMintlayerAddress(selected.poolAddress, ['mpool']).valid) {
        return {
          targetCapMl: h.capMl || targetCapMl,
          activePool: null,
          remainingToTargetMl: 0,
          totalFleetRemainingMl: 0,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: false,
          statusSummary: `${selected.label} does not have a confirmed mpool1… address yet.`,
        };
      }
      if (selected.state === 'STAKING_ACTIVE' && h.remainingAtoms >= ATOMS_PER_ML) {
        return {
          targetCapMl: h.capMl,
          activePool: selected,
          remainingToTargetMl: h.remainingMl,
          totalFleetRemainingMl: h.remainingMl,
          phase: 'filling_pool',
          hasUnfilledTarget: true,
          statusSummary: `Routing spendable Staging ML into ${selected.label} (${formatSaturationPct(selected.saturationPct)} -> ${effectiveSelectedPct}% cap · ~${Math.round(h.remainingMl).toLocaleString()} ML left).`,
        };
      }
      const pendingSelected = describePendingFill(selected);
      if (pendingSelected) {
        return pendingSelected;
      }
      if (activePools.length >= rs.maxPoolCap) {
        return {
          targetCapMl: h.capMl,
          activePool: null,
          remainingToTargetMl: 0,
          totalFleetRemainingMl: 0,
          phase: 'saturated_at_cap',
          hasUnfilledTarget: false,
          statusSummary: `${selected.label} reached ${effectiveSelectedPct}% cap and fleet hit Max Pool Cap (${activePools.length}/${rs.maxPoolCap}).`,
        };
      }
      return {
        targetCapMl: h.capMl,
        activePool: null,
        remainingToTargetMl: 0,
        totalFleetRemainingMl: 0,
        phase: 'accumulating_next_pool',
        hasUnfilledTarget: false,
        statusSummary: `${selected.label} reached ${effectiveSelectedPct}% cap — accumulating Staging reserve toward Pool #${rs.nextPoolNumber} (${rs.customLaunchThresholdMl.toLocaleString()} ML).`,
      };
    }

    // Lowest-saturation mode across all active staking pools
    const unfilledActive = state.pools
      .filter(
        (p) => p.state === 'STAKING_ACTIVE' && validateMintlayerAddress(p.poolAddress, ['mpool']).valid
      )
      .map((pool) => ({ pool, headroom: getHeadroom(pool) }))
      .filter((entry) => entry.headroom.remainingAtoms >= ATOMS_PER_ML)
      .sort(
        (a, b) =>
          a.pool.saturationPct - b.pool.saturationPct ||
          a.pool.totalStakeMl - b.pool.totalStakeMl ||
          a.pool.createdAt.localeCompare(b.pool.createdAt) ||
          a.pool.id.localeCompare(b.pool.id)
      );

    if (unfilledActive.length > 0) {
      const top = unfilledActive[0];
      const effectiveTopPct =
        top.pool.oversaturationThresholdPct > 0
          ? Math.min(targetPct, top.pool.oversaturationThresholdPct)
          : targetPct;
      let totalRemAtoms = 0n;
      for (const entry of unfilledActive) {
        totalRemAtoms += entry.headroom.remainingAtoms;
      }
      const totalFleetRemainingMl = atomsToMlNumberFloor(totalRemAtoms, 2);
      return {
        targetCapMl: top.headroom.capMl,
        activePool: top.pool,
        remainingToTargetMl: top.headroom.remainingMl,
        totalFleetRemainingMl,
        phase: 'filling_pool',
        hasUnfilledTarget: true,
        statusSummary: `Routing spendable Staging ML into lowest-saturation ${top.pool.label} (${formatSaturationPct(top.pool.saturationPct)} -> ${effectiveTopPct}% cap · ~${Math.round(top.headroom.remainingMl).toLocaleString()} ML left${unfilledActive.length > 1 ? ` · ${unfilledActive.length} pools under cap` : ''}).`,
      };
    }

    const creatingPools = state.pools.filter((p) => p.state === 'CREATING_POOL');
    if (creatingPools.length > 0) {
      const first = creatingPools[0];
      const h = getHeadroom(first);
      return {
        targetCapMl,
        activePool: first,
        remainingToTargetMl: h.remainingMl,
        totalFleetRemainingMl: h.remainingMl,
        phase: 'awaiting_pool_or_funds',
        hasUnfilledTarget: true,
        statusSummary: `Waiting for ${first.label} to confirm on Mainnet before auto-filling toward ${targetPct}% cap.`,
      };
    }

    const pausedUnfilled = state.pools
      .filter((p) => p.state === 'PAUSED_MAINTENANCE')
      .map((pool) => ({ pool, headroom: getHeadroom(pool) }))
      .filter((entry) => entry.headroom.remainingAtoms >= ATOMS_PER_ML);
    if (pausedUnfilled.length > 0) {
      let totalPausedAtoms = 0n;
      for (const entry of pausedUnfilled) totalPausedAtoms += entry.headroom.remainingAtoms;
      return {
        targetCapMl,
        activePool: pausedUnfilled[0].pool,
        remainingToTargetMl: pausedUnfilled[0].headroom.remainingMl,
        totalFleetRemainingMl: atomsToMlNumberFloor(totalPausedAtoms, 2),
        phase: 'awaiting_pool_or_funds',
        hasUnfilledTarget: true,
        statusSummary: `${pausedUnfilled.length} paused pool${pausedUnfilled.length === 1 ? '' : 's'} below ${targetPct}% cap — resume staking to auto-fill.`,
      };
    }

    const stakingPools = state.pools.filter(
      (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
    );

    if (stakingPools.length === 0) {
      if (activePools.length >= rs.maxPoolCap && activePools.length > 0) {
        return {
          targetCapMl,
          activePool: null,
          remainingToTargetMl: 0,
          totalFleetRemainingMl: 0,
          phase: 'awaiting_pool_or_funds',
          hasUnfilledTarget: false,
          statusSummary: `No active staking pools available to auto-fill (existing pool(s) are paused, decommissioning, or unbonding at Max Pool Cap ${activePools.length}/${rs.maxPoolCap}).`,
        };
      }
      return {
        targetCapMl,
        activePool: null,
        remainingToTargetMl: 0,
        totalFleetRemainingMl: 0,
        phase: 'accumulating_next_pool',
        hasUnfilledTarget: false,
        statusSummary: `No active staking pools yet — accumulating Staging reserve toward Pool #${rs.nextPoolNumber} (${rs.customLaunchThresholdMl.toLocaleString()} ML).`,
      };
    }

    const activeStakingPools = state.pools.filter((p) => p.state === 'STAKING_ACTIVE');
    let firstPendingFill: ReturnType<typeof describePendingFill> = null;
    for (const p of activeStakingPools) {
      const rec = this.pendingSelfDelegationTxByPool.get(p.poolAddress);
      if (!rec) continue;
      if (rec.ambiguousTimeout) {
        const desc = describePendingFill(p);
        if (desc) return desc;
      } else if (!firstPendingFill) {
        firstPendingFill = describePendingFill(p);
      }
    }
    if (firstPendingFill) {
      return firstPendingFill;
    }

    if (activePools.length >= rs.maxPoolCap && activePools.length > 0) {
      return {
        targetCapMl,
        activePool: null,
        remainingToTargetMl: 0,
        totalFleetRemainingMl: 0,
        phase: 'saturated_at_cap',
        hasUnfilledTarget: false,
        statusSummary: `All ${stakingPools.length} active pool(s) reached ${targetPct}% cap and Max Pool Cap (${rs.maxPoolCap}) is full.`,
      };
    }

    return {
      targetCapMl,
      activePool: null,
      remainingToTargetMl: 0,
      totalFleetRemainingMl: 0,
      phase: 'accumulating_next_pool',
      hasUnfilledTarget: false,
      statusSummary: `All ${stakingPools.length} active pool(s) reached ${targetPct}% cap — accumulating Staging reserve toward Pool #${rs.nextPoolNumber} (${rs.customLaunchThresholdMl.toLocaleString()} ML).`,
    };
  }

  /**
   * Zero-churn harvest amount resolver for Strategy #3 ("Auto-Fill Existing Pools"):
   * - Leaving earned delegation rewards inside an unfilled pool's mdelg1... slot compounds them
   *   immediately with 0-day lockup and 0 fees, whereas delegation_withdraw locks withdrawn
   *   rewards for 7,200 blocks (~10 days) earning 0% yield and burns 2 tx fees.
   * - For cap-protected Auto-Fill pools (all pools in lowest_saturation; the selected target
   *   pool in selected_pool), only rewards strictly in excess of the pool's effective target cap
   *   are harvestable — so unfilled pools compound in-place AND pools that reached cap via
   *   in-place compounding never dump their cap-holding rewards back below cap.
   * - Non-target pools in selected_pool (and all pools outside auto_fill_pools) harvest full
   *   pendingRewardsMl normally.
   */
  public computeAutoHarvestableAtoms(
    pool: StakingPool,
    precomputedStatus?: ReturnType<MainnetAutopilotService['evaluateAutoFillStatus']> | null
  ): bigint {
    const pendingAtoms = mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
    if (pendingAtoms <= 0n) return 0n;

    const state = this.host.getState();
    const rs = state.rewardStrategy;
    if (rs.mode !== 'auto_fill_pools') {
      return pendingAtoms;
    }

    const afStatus = precomputedStatus ?? this.evaluateAutoFillStatus();
    let isCapProtected = false;
    if (rs.autoFillPoolSelection === 'selected_pool') {
      const activeTarget = afStatus.activePool;
      const targetKey = (rs.autoFillTargetPoolId || '').trim();
      if (activeTarget) {
        isCapProtected =
          pool.id === activeTarget.id ||
          (Boolean(activeTarget.poolAddress) && pool.poolAddress === activeTarget.poolAddress);
      } else if (targetKey) {
        isCapProtected = pool.id === targetKey || pool.poolAddress === targetKey;
      }
    } else {
      isCapProtected = true;
    }

    if (!isCapProtected) {
      return pendingAtoms;
    }

    const capMl = computeAutoFillCapMlForPool(
      rs.autoFillTargetSaturationPct,
      pool.oversaturationThresholdPct
    );
    const capAtoms = mlToAtomsFloor(capMl);
    const reportedTotalAtoms = mlToAtomsFloor(pool.totalStakeMl);
    const componentTotalAtoms =
      mlToAtomsFloor(pool.pledgeMl) +
      mlToAtomsFloor(pool.compoundedPledgeRewardsMl) +
      mlToAtomsFloor(pool.selfDelegation.stakedMl) +
      pendingAtoms +
      mlToAtomsFloor(Math.max(0, pool.secondarySelfDelegationMl || 0)) +
      mlToAtomsFloor(pool.externalDelegatedMl);
    const totalStakeAtoms =
      componentTotalAtoms > reportedTotalAtoms &&
      componentTotalAtoms - reportedTotalAtoms <= ATOMS_PER_ML / 10n
        ? componentTotalAtoms
        : reportedTotalAtoms;

    const excessAboveCapAtoms = totalStakeAtoms > capAtoms ? totalStakeAtoms - capAtoms : 0n;
    return pendingAtoms < excessAboveCapAtoms ? pendingAtoms : excessAboveCapAtoms;
  }

  public createAutoHarvestableAtomsResolver(): (pool: StakingPool) => bigint {
    const state = this.host.getState();
    if (state.rewardStrategy.mode !== 'auto_fill_pools') {
      return (pool: StakingPool) =>
        mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
    }
    const afStatus = this.evaluateAutoFillStatus();
    return (pool: StakingPool) => this.computeAutoHarvestableAtoms(pool, afStatus);
  }

  public resetManualHoldNotified(): void {
    this.manualHoldNotifiedAtReserve = false;
  }

  public hasActivePoolCreateTimeout(nowMs = Date.now()): boolean {
    if (this.pendingPoolCreateTimeoutAtMs === null) return false;
    if (nowMs - this.pendingPoolCreateTimeoutAtMs >= AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS) {
      this.pendingPoolCreateTimeoutAtMs = null;
      this.persistPendingSelfDelegationStore();
      return false;
    }
    return true;
  }

  public getPoolCreateTimeoutRemainingSec(nowMs = Date.now()): number | null {
    if (!this.hasActivePoolCreateTimeout(nowMs) || this.pendingPoolCreateTimeoutAtMs === null) {
      return null;
    }
    return Math.max(
      1,
      Math.ceil(
        (AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS - (nowMs - this.pendingPoolCreateTimeoutAtMs)) /
          1000
      )
    );
  }

  public recordPendingPoolCreateTimeout(nowMs = Date.now(), reason?: string): void {
    this.pendingPoolCreateTimeoutAtMs = nowMs;
    this.persistPendingSelfDelegationStore();
    const rs = this.host.getState().rewardStrategy;
    if (rs.launchBehavior === 'auto_launch') {
      this.pauseAutoLaunchWithReason(
        reason ||
          'Paused Auto-Launch after an ambiguous staking_create_pool RPC timeout to prevent duplicate pool creation. Sync your wallet and inspect Active Staking Pools before re-enabling.',
        'critical'
      );
    }
  }

  public clearPendingPoolCreateTimeout(): boolean {
    if (this.pendingPoolCreateTimeoutAtMs === null) return false;
    this.pendingPoolCreateTimeoutAtMs = null;
    this.persistPendingSelfDelegationStore();
    return true;
  }

  public resetAutoLaunchRuntimeState(): void {
    this.autoLaunchConsecutiveFailures = 0;
    this.autoLaunchBackoffUntilMs = 0;
    this.lastAutoLaunchBackoffLogAtMs = 0;
  }

  private pauseAutoLaunchWithReason(
    reason: string,
    severity: 'warning' | 'critical' = 'critical'
  ): void {
    const rs = this.host.getState().rewardStrategy;
    rs.launchBehavior = 'manual_hold';
    rs.autoLaunchConfirmedAt = null;
    rs.autoLaunchPausedReason = reason;
    this.resetAutoLaunchRuntimeState();
    this.host.persistLocalUserProfile?.();
    this.host.appendLog(
      severity === 'critical' ? 'security' : 'lifecycle',
      'Auto-Launch New Pools paused automatically',
      reason,
      severity
    );
  }

  private isAmbiguousPoolCreateError(rpcRes: {
    error?: string;
    rpcResponded?: boolean;
    rpcErrorCode?: number;
    ambiguousTransport?: boolean;
  }): boolean {
    if (isAmbiguousMintlayerRpcResult(rpcRes)) return true;
    const errText = rpcRes.error || '';
    if (rpcRes.ambiguousTransport === false) return false;
    return (
      !rpcRes.rpcResponded &&
      !/connection refused|econnrefused|no rpc cookie|cookie file|returned http (?:401|403|429)\b/i.test(
        errText
      )
    );
  }

  private isAutoLaunchAllowedOnMainnet(): boolean {
    const state = this.host.getState();
    const rs = state.rewardStrategy;
    return (
      state.autopilotEnabled &&
      rs.launchBehavior === 'auto_launch' &&
      Boolean(rs.autoLaunchConfirmedAt) &&
      (rs.mode === 'hold_and_accumulate' || rs.mode === 'auto_fill_pools')
    );
  }

  private formatFixedDecimalMl(val: number): string {
    return atomsToFixedDecimal(mlToAtomsFloor(val), 6);
  }

  private formatMarginPerThousandPct(pct: number): string {
    const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    const roundedTenth = Math.round(clamped * 10) / 10;
    return `${roundedTenth}%`;
  }

  private formatShortAddress(addr: string): string {
    if (!addr || addr.length < 18) return addr || 'Not set';
    return `${addr.slice(0, 12)}…${addr.slice(-6)}`;
  }

  private unitLabel(): string {
    return 'ML';
  }

  public roundCleanMl(value: number, minVal = 0): number {
    if (!Number.isFinite(value)) return minVal;
    const clamped = Math.max(minVal, value);
    if (clamped >= 10) return Math.round(clamped);
    return Number(clamped.toFixed(2));
  }

  public mlFromUsd(usdAmount: number, effectivePrice: number, minMl = 1): number {
    const safePrice = Math.max(0.0001, effectivePrice);
    const raw = usdAmount / safePrice;
    return this.roundCleanMl(raw, minMl);
  }

  public computeAdaptivePresets(
    effectivePrice: number
  ): OrchestratorState['rewardStrategy']['adaptivePresets'] {
    const feeSafeMinMl = Math.max(1, Math.ceil(ESTIMATED_NETWORK_FEE_ML * 100)); // keeps fee < 1% of harvest
    const harvestFrequentMl = this.mlFromUsd(25, effectivePrice, feeSafeMinMl);
    const harvestBalancedMl = this.mlFromUsd(100, effectivePrice, feeSafeMinMl);
    const harvestBatchSaverMl = this.mlFromUsd(500, effectivePrice, feeSafeMinMl);

    const launchFastestSelfMl = this.mlFromUsd(25, effectivePrice, 1);
    const launchBalancedSelfMl = this.mlFromUsd(1_000, effectivePrice, 1);
    const launchPeakMatchSelfMl = 40_000;

    const floor = this.getMinLaunchThresholdMl();
    return {
      harvestFrequentMl,
      harvestBalancedMl,
      harvestBatchSaverMl,
      launchFastestSelfMl,
      launchFastestTotalMl: Number((floor + launchFastestSelfMl).toFixed(2)),
      launchBalancedSelfMl,
      launchBalancedTotalMl: Number((floor + launchBalancedSelfMl).toFixed(2)),
      launchPeakMatchSelfMl,
      launchPeakMatchTotalMl: floor + launchPeakMatchSelfMl,
    };
  }

  public syncPriceAndAdaptiveThresholds(): void {
    const state = this.host.getState();
    const rs = state.rewardStrategy;
    const effectivePrice = Number(Math.max(0.0001, rs.baseMlUsdPrice).toFixed(6));
    rs.effectiveMlUsdPrice = effectivePrice;
    state.globalConfig.referenceMlUsdPrice = effectivePrice;
    state.globalConfig.targetMonthlyProfitUsd = Number(
      (state.globalConfig.targetMonthlyProfitMl * effectivePrice).toFixed(2)
    );

    const presets = this.computeAdaptivePresets(effectivePrice);
    rs.adaptivePresets = presets;

    if (!rs.autoAdjustWithPrice) return;

    // Auto-adjust Minimum Harvest Threshold for USD-anchored presets (or custom USD anchor)
    if (rs.harvestPreset === 'frequent_25_usd') {
      rs.harvestThresholdMl = presets.harvestFrequentMl;
    } else if (rs.harvestPreset === 'balanced_100_usd') {
      rs.harvestThresholdMl = presets.harvestBalancedMl;
    } else if (rs.harvestPreset === 'batch_500_usd') {
      rs.harvestThresholdMl = presets.harvestBatchSaverMl;
    } else if (rs.harvestPreset === 'custom' && rs.harvestCustomUsdAnchor !== null) {
      rs.harvestThresholdMl = this.mlFromUsd(rs.harvestCustomUsdAnchor, effectivePrice, 1);
    }

    // Auto-adjust New Pool Launch Threshold self-delegation portion while preserving 40,000 ML pledge + 25 ML fee floor
    const floor = this.getMinLaunchThresholdMl();
    if (rs.launchPreset === 'fastest_25_usd') {
      rs.launchSelfDelegationMl = presets.launchFastestSelfMl;
      rs.customLaunchThresholdMl = presets.launchFastestTotalMl;
    } else if (rs.launchPreset === 'balanced_1000_usd') {
      rs.launchSelfDelegationMl = presets.launchBalancedSelfMl;
      rs.customLaunchThresholdMl = presets.launchBalancedTotalMl;
    } else if (rs.launchPreset === 'peak_match_40k') {
      rs.launchSelfDelegationMl = presets.launchPeakMatchSelfMl;
      rs.customLaunchThresholdMl = presets.launchPeakMatchTotalMl;
    } else if (rs.launchPreset === 'custom' && rs.launchSelfCustomUsdAnchor !== null) {
      const nextSelf =
        rs.launchSelfCustomUsdAnchor <= 0
          ? 0
          : this.mlFromUsd(rs.launchSelfCustomUsdAnchor, effectivePrice, 1);
      rs.launchSelfDelegationMl = nextSelf;
      rs.customLaunchThresholdMl = Number((floor + nextSelf).toFixed(2));
    }
  }

  public getMinLaunchThresholdMl(): number {
    // Mintlayer's mandatory 40,000 ML protocol pledge + 25 ML fee buffer.
    // Self-delegation is freely adjustable from 0 ML (1 ML recommended) up to 560,000+ ML.
    return MIN_PLEDGE_ML + FEE_BUFFER_PER_POOL_ML;
  }

  public computeLaunchPlan(
    thresholdMl: number,
    _activePoolCount: number
  ): {
    poolsToSpawn: number;
    pledgePerPoolMl: number;
    selfDelegationPerPoolMl: number;
    totalDeployCostMl: number;
    summary: string;
  } {
    const minFloor = this.getMinLaunchThresholdMl();
    const clampedTarget = Math.max(minFloor, this.roundCleanMl(thresholdMl, minFloor));
    const unit = this.unitLabel();
    const initialSelf = Math.max(0, Number((clampedTarget - minFloor).toFixed(2)));
    const totalDeployCostMl = Number((minFloor + initialSelf).toFixed(2));

    let selfDescriptor = `${initialSelf.toLocaleString()} ${unit} self-delegation`;
    if (initialSelf === 0) {
      selfDescriptor = `0 ${unit} self (Pure Compound)`;
    } else if (initialSelf === 40_000) {
      selfDescriptor = `40,000 ${unit} self (Peak Balance Match)`;
    }

    return {
      poolsToSpawn: 1,
      pledgePerPoolMl: MIN_PLEDGE_ML,
      selfDelegationPerPoolMl: initialSelf,
      totalDeployCostMl,
      summary: `Launches 1 pool (${MIN_PLEDGE_ML.toLocaleString()} ${unit} pledge + ${selfDescriptor} + ${FEE_BUFFER_PER_POOL_ML} ${unit} fee)`,
    };
  }

  public async tryAutoSpawnPoolFromReserveUnlocked(forceManualLaunch = false): Promise<{
    ok: boolean;
    error?: string;
    spawnedCount?: number;
  }> {
    const state = this.host.getState();
    const rs = state.rewardStrategy;
    if (state.mode === 'mainnet' && !forceManualLaunch) {
      if (!this.isAutoLaunchAllowedOnMainnet()) {
        return {
          ok: false,
          spawnedCount: 0,
          error:
            'Autonomous background Mainnet staking_create_pool requires Autopilot ON, explicit Auto-Launch confirmation, and Compound & Grow Fleet strategy.',
        };
      }
      if (this.host.isOperatorPausedMainnetStaking()) {
        return {
          ok: false,
          spawnedCount: 0,
          error:
            'Autonomous background Mainnet staking_create_pool paused because Account 0 staking was paused by the operator.',
        };
      }
      if (this.hasActivePoolCreateTimeout()) {
        const remSec = this.getPoolCreateTimeoutRemainingSec() ?? 0;
        return {
          ok: false,
          spawnedCount: 0,
          error: `Autonomous background Mainnet staking_create_pool held off after an ambiguous RPC timeout (${remSec}s remaining).`,
        };
      }
      if (Date.now() < this.autoLaunchBackoffUntilMs) {
        return {
          ok: false,
          spawnedCount: 0,
          error: `Autonomous staking_create_pool is backing off after a transient UTXO/mempool error (${Math.ceil((this.autoLaunchBackoffUntilMs - Date.now()) / 1000)}s remaining).`,
        };
      }
      if (state.pools.some((p) => p.state === 'CREATING_POOL')) {
        return {
          ok: false,
          spawnedCount: 0,
          error:
            'Autonomous background Mainnet staking_create_pool deferred while an in-flight pool creation is confirming on-chain.',
        };
      }
      if (
        state.pools.some(
          (p) => p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0
        )
      ) {
        return {
          ok: false,
          spawnedCount: 0,
          error:
            'Autonomous background Mainnet staking_create_pool deferred while a self-delegation top-up is queued.',
        };
      }
      if (this.pendingSelfDelegationTxByPool.size > 0) {
        return {
          ok: false,
          spawnedCount: 0,
          error:
            'Autonomous background Mainnet staking_create_pool deferred while an in-flight delegation_stake transaction is confirming on-chain.',
        };
      }
    }
    if (state.mode === 'mainnet') {
      const gateEpoch = this.host.getModeEpoch();
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== gateEpoch) {
        return {
          ok: false,
          spawnedCount: 0,
          error: 'Mode changed during Mainnet pre-launch verification.',
        };
      }
    }
    const cfg = state.globalConfig;
    const minFloor = this.getMinLaunchThresholdMl();
    rs.minLaunchThresholdMl = minFloor;
    this.syncPriceAndAdaptiveThresholds();
    rs.customLaunchThresholdMl = Math.max(
      minFloor,
      this.roundCleanMl(rs.customLaunchThresholdMl, minFloor)
    );

    const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const remainingCap = Math.max(0, rs.maxPoolCap - activePools.length);

    if (rs.mode === 'auto_fill_pools') {
      const afStatus = this.evaluateAutoFillStatus();
      if (afStatus.hasUnfilledTarget) {
        rs.readyToLaunchPool = false;
        rs.readyPoolsCount = 0;
        return {
          ok: false,
          error:
            'Auto-Fill Existing Pools is still filling active pool(s) below your target saturation cap. Wait until full, switch strategies, or use manual Deploy Mainnet Pool.',
        };
      }
      if (afStatus.phase !== 'accumulating_next_pool') {
        rs.readyToLaunchPool = false;
        rs.readyPoolsCount = 0;
        return {
          ok: false,
          error: afStatus.statusSummary,
        };
      }
    }

    if (remainingCap <= 0) {
      rs.autoSpawnBlockedReason = null;
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      return { ok: false, error: `Max Pool Cap (${rs.maxPoolCap} pools) is already reached.` };
    }

    if (state.vault.stagingVaultBalanceMl < rs.customLaunchThresholdMl) {
      rs.autoSpawnBlockedReason = null;
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      return {
        ok: false,
        error: `Staging Vault needs ${Math.ceil(rs.customLaunchThresholdMl - state.vault.stagingVaultBalanceMl).toLocaleString()} more ${this.unitLabel()} to reach your ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} launch threshold.`,
      };
    }

    const plan = this.computeLaunchPlan(rs.customLaunchThresholdMl, activePools.length);

    // Check hardware cap for at least 1 pool, and trim batch size if hardware cap is tighter
    let allowedPoolsToSpawn = plan.poolsToSpawn;
    while (allowedPoolsToSpawn > 0) {
      const guardCheck = this.host.canScalePoolsTo(
        activePools.length + allowedPoolsToSpawn,
        activePools.length
      );
      if (guardCheck.allowed) break;
      if (allowedPoolsToSpawn === 1) {
        rs.autoSpawnBlockedReason =
          guardCheck.reason || 'Paused by PC Resource Guard safety limit.';
        rs.readyToLaunchPool = false;
        rs.readyPoolsCount = 0;
        return { ok: false, error: rs.autoSpawnBlockedReason };
      }
      allowedPoolsToSpawn -= 1;
    }

    rs.autoSpawnBlockedReason = null;

    // Notify & Hold (Manual Go): hold funds safely in Staging Vault until operator clicks "Launch Ready Pool"
    if (rs.launchBehavior === 'manual_hold' && !forceManualLaunch) {
      rs.readyToLaunchPool = true;
      rs.readyPoolsCount = allowedPoolsToSpawn;
      if (!this.manualHoldNotifiedAtReserve) {
        this.manualHoldNotifiedAtReserve = true;
        this.host.appendLog(
          'lifecycle',
          `Next-Pool Reserve reached ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} — holding for your manual Launch click`,
          `Notify & Hold is enabled (${plan.summary}). Click "Launch Ready Pool" whenever you are ready to deploy.`,
          'info'
        );
      }
      return { ok: true, spawnedCount: 0 };
    }

    const costPerPool =
      allowedPoolsToSpawn === plan.poolsToSpawn
        ? plan.totalDeployCostMl / plan.poolsToSpawn
        : minFloor;
    const totalDeployCost = Number((costPerPool * allowedPoolsToSpawn).toFixed(2));
    const selfDelegationPerPool =
      allowedPoolsToSpawn === 1 ? plan.selfDelegationPerPoolMl : cfg.defaultSelfDelegationMl;

    // In Live Mainnet mode, route every pool creation through local 127.0.0.1 wallet-rpc-daemon
    // BEFORE mutating any state; abort cleanly if the local daemon is unreachable.
    if (state.mode === 'mainnet') {
      if (
        !forceManualLaunch &&
        (!this.isAutoLaunchAllowedOnMainnet() ||
          this.host.isOperatorPausedMainnetStaking() ||
          this.hasActivePoolCreateTimeout())
      ) {
        return {
          ok: false,
          spawnedCount: 0,
          error: 'Autonomous background Mainnet staking_create_pool gate refused execution.',
        };
      }
      const epoch = this.host.getModeEpoch();
      const coldAddr = state.vault.coldDecommissionAddress.trim();
      const mainAddr = state.vault.mainWalletDepositAddress.trim();
      const coldValid = validateMintlayerAddress(coldAddr, ['mtc']);
      if (!coldValid.valid) {
        const err = `Refused Live Mainnet staking_create_pool: invalid Cold Decommission address (${coldValid.error}).`;
        if (!forceManualLaunch) {
          this.pauseAutoLaunchWithReason(
            `Paused Auto-Launch immediately due to custody validation failure: invalid Cold Decommission address (${coldValid.error}).`,
            'critical'
          );
        }
        return { ok: false, spawnedCount: 0, error: err };
      }
      if (mainAddr && coldAddr.toLowerCase() === mainAddr.toLowerCase()) {
        const err =
          'Refused Live Mainnet staking_create_pool: Cold Decommission Address must be distinct from Main Wallet Deposit Address.';
        if (!forceManualLaunch) {
          this.pauseAutoLaunchWithReason(
            'Paused Auto-Launch immediately due to custody violation: Cold Decommission Address matches Main Wallet Deposit Address.',
            'critical'
          );
        }
        return { ok: false, spawnedCount: 0, error: err };
      }

      await this.host.probeLiveDaemonWallet();
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return { ok: false, error: 'Mode changed during Mainnet pre-launch verification.' };
      }
      if (
        !forceManualLaunch &&
        (!this.isAutoLaunchAllowedOnMainnet() ||
          this.host.isOperatorPausedMainnetStaking() ||
          this.hasActivePoolCreateTimeout())
      ) {
        return {
          ok: false,
          spawnedCount: 0,
          error: 'Auto-Launch state changed during Mainnet pre-launch verification.',
        };
      }
      const lw = state.liveDaemonWallet;
      if (!lw.daemonReachable || !lw.walletOpen) {
        return {
          ok: false,
          error:
            'Refused Live Mainnet staking_create_pool: local wallet-rpc-daemon wallet is not open/reachable.',
        };
      }
      const lockState = this.host.getWalletLockState();
      if (lockState !== 'unlocked' || lw.walletLocked) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: hot wallet lock state is "${lockState}". Explicitly unlock wallet-rpc-daemon first.`,
        };
      }
      const hotAddrCheck = this.host.fetchLiveDaemonHotAddressesWithStatus
        ? await this.host.fetchLiveDaemonHotAddressesWithStatus()
        : { ok: true, addresses: await this.host.fetchLiveDaemonHotAddresses() };
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return { ok: false, error: 'Mode changed during Mainnet pre-launch verification.' };
      }
      if (
        !forceManualLaunch &&
        (!this.isAutoLaunchAllowedOnMainnet() ||
          this.host.isOperatorPausedMainnetStaking() ||
          this.hasActivePoolCreateTimeout())
      ) {
        return {
          ok: false,
          spawnedCount: 0,
          error: 'Auto-Launch state changed during Mainnet custody verification.',
        };
      }
      if (!hotAddrCheck.ok) {
        const err = `Refused Live Mainnet staking_create_pool: unable to verify hot-wallet custody separation via live wallet-rpc-daemon address_show (${hotAddrCheck.error || 'RPC error'}).`;
        if (!forceManualLaunch) {
          this.pauseAutoLaunchWithReason(
            `Paused Auto-Launch immediately due to custody check failure: live wallet-rpc-daemon address_show failed (${hotAddrCheck.error || 'RPC error'}).`,
            'critical'
          );
        }
        return { ok: false, spawnedCount: 0, error: err };
      }
      if (hotAddrCheck.addresses.has(coldAddr.toLowerCase())) {
        const err =
          'Refused Live Mainnet staking_create_pool: Cold Decommission Address belongs to local PC wallet-rpc-daemon hot wallet. Configure an external Cold Vault address.';
        if (!forceManualLaunch) {
          this.pauseAutoLaunchWithReason(
            'Paused Auto-Launch immediately due to custody violation: Cold Decommission Address belongs to your PC hot wallet-rpc-daemon.',
            'critical'
          );
        }
        return { ok: false, spawnedCount: 0, error: err };
      }

      const effectiveFeeReserveMl = Math.max(
        FEE_BUFFER_PER_POOL_ML,
        activePools.length * 0.5 + 2
      );
      let otherQueuedSelfDelgAtoms = 0n;
      for (const p of state.pools) {
        if (p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0) {
          otherQueuedSelfDelgAtoms += mlToAtomsFloor(p.pendingSelfDelegationTargetMl ?? 0);
        }
      }
      for (const rec of this.pendingSelfDelegationTxByPool.values()) {
        if (rec.ambiguousTimeout && !rec.principalAlreadyCredited) {
          otherQueuedSelfDelgAtoms += rec.targetAtoms;
        }
      }
      const perPoolNeededAtoms =
        mlToAtomsFloor(MIN_PLEDGE_ML) +
        mlToAtomsFloor(selfDelegationPerPool) +
        mlToAtomsFloor(effectiveFeeReserveMl);
      const totalNeededAtoms =
        perPoolNeededAtoms * BigInt(allowedPoolsToSpawn) + otherQueuedSelfDelgAtoms;
      const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
      const spendableAtoms =
        confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
      if (spendableAtoms < totalNeededAtoms) {
        return {
          ok: false,
          spawnedCount: 0,
          error: `Refused Live Mainnet staking_create_pool: confirmed spendable balance (${atomsToFixedDecimal(spendableAtoms, 6)} ML) is below required ${atomsToFixedDecimal(totalNeededAtoms, 6)} ML for ${allowedPoolsToSpawn} pool(s) (including ${effectiveFeeReserveMl} ML fee reserve and queued self-delegations).`,
        };
      }

      const createdPools: StakingPool[] = [];
      const spawnedLabels: string[] = [];
      let pendingConfirmCount = 0;
      let nextNum = this.host.getNextPoolNumber();
      let loopError: string | undefined;

      try {
        for (let i = 0; i < allowedPoolsToSpawn; i++) {
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
            loopError = 'Aborted pool launch loop due to operating mode change.';
            break;
          }
          if (
            !forceManualLaunch &&
            (!this.isAutoLaunchAllowedOnMainnet() ||
              this.host.isOperatorPausedMainnetStaking() ||
              this.hasActivePoolCreateTimeout())
          ) {
            loopError = 'Aborted autonomous pool launch loop due to Auto-Launch safety gate change.';
            break;
          }
          const beforePoolsRpc = await this.host.callLocalMintlayerRpc(
            'wallet',
            'staking_list_pools',
            { account: 0 }
          );
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
            loopError = 'Aborted pool launch loop due to operating mode change.';
            break;
          }
          if (
            !forceManualLaunch &&
            (!this.isAutoLaunchAllowedOnMainnet() ||
              this.host.isOperatorPausedMainnetStaking() ||
              this.hasActivePoolCreateTimeout())
          ) {
            loopError = 'Aborted autonomous pool launch loop due to Auto-Launch safety gate change.';
            break;
          }
          const existingPoolIds = this.host.extractPoolIdSet(
            beforePoolsRpc.ok ? beforePoolsRpc.result : []
          );

          const createRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_create_pool', {
            account: 0,
            amount: { decimal: this.formatFixedDecimalMl(MIN_PLEDGE_ML) },
            cost_per_block: { decimal: this.formatFixedDecimalMl(cfg.defaultCostPerBlockMl) },
            margin_ratio_per_thousand: this.formatMarginPerThousandPct(cfg.defaultMarginRatioPct),
            decommission_address: coldAddr,
            staker_address: null,
            vrf_public_key: null,
            options: {},
          });
          if (!createRpc.ok) {
            const errText = createRpc.error || 'Local daemon unreachable.';
            const isTimeout = this.isAmbiguousPoolCreateError(createRpc);
            const isLocked =
              /wallet\s+(?:is\s+)?locked|wallet.*decrypt|decrypt.*wallet|passphrase/i.test(errText);
            const isTransient =
              /insufficient\s+(?:funds|balance|utxo|confirmed)|not\s+enough\s+(?:funds|balance|utxo|confirmed|coins)|utxo|mempool|unconfirmed\s+(?:change|balance|utxo|funds)/i.test(
                errText
              );
            if (isTimeout) {
              const txNote = createRpc.ambiguousTxId
                ? ` Check tx ${createRpc.ambiguousTxId} before re-enabling.`
                : '';
              this.recordPendingPoolCreateTimeout(
                Date.now(),
                `Paused Auto-Launch after an ambiguous staking_create_pool RPC timeout to prevent duplicate pool creation.${txNote} Sync your wallet and inspect Active Staking Pools before re-enabling.`
              );
            } else if (isLocked) {
              this.host.setWalletLockState('locked');
              lw.encryptionEnabled = true;
            } else if (!forceManualLaunch && isTransient) {
              const now = Date.now();
              this.autoLaunchBackoffUntilMs = now + AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS;
              if (
                now - this.lastAutoLaunchBackoffLogAtMs >=
                AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS
              ) {
                this.lastAutoLaunchBackoffLogAtMs = now;
                this.host.appendLog(
                  'rpc',
                  'Auto-Launch staking_create_pool hit transient UTXO/mempool condition — backing off 60s',
                  errText,
                  'warning',
                  'staking_create_pool'
                );
              }
            } else if (!forceManualLaunch) {
              this.autoLaunchConsecutiveFailures += 1;
              if (this.autoLaunchConsecutiveFailures >= 3) {
                this.pauseAutoLaunchWithReason(
                  `Paused Auto-Launch after ${this.autoLaunchConsecutiveFailures} consecutive staking_create_pool RPC errors. Last error: ${errText}`,
                  'critical'
                );
              }
            }
            this.host.appendLog(
              'rpc',
              'Live Mainnet staking_create_pool failed',
              errText,
              'warning',
              'staking_create_pool'
            );
            loopError = errText;
            break;
          }
          this.autoLaunchConsecutiveFailures = 0;
          this.autoLaunchBackoffUntilMs = 0;
          this.lastAutoLaunchBackoffLogAtMs = 0;
          const creationTxId = String(
            (createRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
          ).trim();
          const realPoolId = await this.host.resolveNewPoolIdAfterCreate(
            createRpc.result,
            existingPoolIds
          );

          const newPool = this.host.createMainnetPoolObject({
            index: nextNum,
            poolAddress: realPoolId || `pending-tx:${creationTxId || Date.now()}`,
            pledgeMl: MIN_PLEDGE_ML,
            selfDelegationMl: 0,
            externalDelegatedMl: 0,
            costPerBlockMl: cfg.defaultCostPerBlockMl,
            marginRatioPct: cfg.defaultMarginRatioPct,
            oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
            holdPolicy: cfg.defaultHoldPolicy,
            coldDecommissionAddress: coldAddr,
            state: realPoolId ? 'STAKING_ACTIVE' : 'CREATING_POOL',
            pendingCreationTxId: realPoolId ? null : creationTxId || null,
            pendingSelfDelegationTargetMl:
              selfDelegationPerPool > 0 ? selfDelegationPerPool : null,
          });

          // Commit & persist IMMEDIATELY after each individual on-chain pool creation succeeds
          state.pools.push(newPool);
          createdPools.push(newPool);
          spawnedLabels.push(newPool.label);
          if (newPool.state === 'CREATING_POOL') {
            pendingConfirmCount += 1;
          }
          const prevStagingAtoms = mlToAtomsFloor(state.vault.stagingVaultBalanceMl);
          const costPerPoolAtoms = mlToAtomsFloor(costPerPool);
          state.vault.stagingVaultBalanceMl = atomsToMlNumberFloor(
            prevStagingAtoms > costPerPoolAtoms ? prevStagingAtoms - costPerPoolAtoms : 0n,
            2
          );
          let shouldPersistProfile = false;
          if (rs.mode === 'auto_fill_pools' && rs.autoFillPoolSelection === 'selected_pool') {
            rs.autoFillTargetPoolId = newPool.id;
            shouldPersistProfile = true;
            this.host.appendLog(
              'lifecycle',
              `Auto-Fill target advanced to ${newPool.label}`,
              `Selected Pool mode automatically targeted newly created ${newPool.label} so it fills before another pool can launch.`,
              'info',
              undefined,
              newPool.id
            );
          }
          if (!forceManualLaunch) {
            rs.autoLaunchLastCreatedAt = new Date().toISOString();
            shouldPersistProfile = true;
          }
          if (shouldPersistProfile) {
            this.host.persistLocalUserProfile?.();
          }
          this.host.persistMainnetPoolsSafe(epoch);

          if (realPoolId && selfDelegationPerPool > 0) {
            await this.advancePendingMainnetSelfDelegation(newPool);
            this.host.persistMainnetPoolsSafe(epoch);
          }

          // M8: Record ONLY the pool pledge in `pool_creation`; self-delegation is recorded
          // separately as its own `delegation_stake` transaction so capital is never double-counted.
          this.host.recordTaxEvent(
            'pool_creation',
            newPool.label,
            MIN_PLEDGE_ML,
            await this.host.resolveActualMainnetTxFeeMl(createRpc.result, creationTxId),
            newPool.coldDecommissionAddress,
            newPool.state === 'CREATING_POOL'
              ? `Live Mainnet CreateStakePool broadcast (${MIN_PLEDGE_ML.toLocaleString()} ML pledge; ${selfDelegationPerPool.toLocaleString()} ML self-delegation queued for block confirmation)`
              : `Live Mainnet pool creation via wallet-rpc-daemon (${MIN_PLEDGE_ML.toLocaleString()} ML pledge${newPool.selfDelegation.stakedMl > 0 ? `; ${newPool.selfDelegation.stakedMl.toLocaleString()} ML self-delegation logged separately` : ''})`,
            creationTxId
          );
          nextNum += 1;
        }
      } finally {
        if (createdPools.length > 0 && state.mode === 'mainnet' && this.host.getModeEpoch() === epoch) {
          const stakingStarted = await this.ensureMainnetStakingStarted();
          for (const newPool of createdPools) {
            if (newPool.state !== 'CREATING_POOL') {
              newPool.state = stakingStarted ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
            }
            this.host.recalcPoolMetrics(newPool);
          }
          state.globalConfig.targetPoolCount = state.pools.filter(
            (p) => p.state !== 'SWEPT_COMPLETE'
          ).length;
          this.host.persistMainnetPoolsSafe(epoch);
          this.manualHoldNotifiedAtReserve = false;
        }
      }

      if (createdPools.length > 0 && state.mode === 'mainnet' && this.host.getModeEpoch() === epoch) {
        await this.host.probeLiveDaemonWallet();
      }

      if (loopError) {
        return { ok: false, error: loopError, spawnedCount: createdPools.length };
      }

      this.host.appendLog(
        'rpc',
        pendingConfirmCount > 0
          ? `Live Mainnet broadcast ${spawnedLabels.join(', ')} — awaiting 1st block confirmation (~2 min)`
          : `Live Mainnet launched ${spawnedLabels.join(', ')} via wallet-rpc-daemon (${totalDeployCost.toLocaleString()} ML)`,
        pendingConfirmCount > 0
          ? `CreateStakePool transaction accepted by local wallet-rpc-daemon (${MIN_PLEDGE_ML.toLocaleString()} ML pledge). Autopilot will bind mpool1…, call staking_start, and auto-stake ${selfDelegationPerPool.toLocaleString()} ML self-delegation once confirmed on-chain.`
          : `Dispatched staking_create_pool (${MIN_PLEDGE_ML.toLocaleString()} ML pledge + ${selfDelegationPerPool.toLocaleString()} ML self-delegation) to 127.0.0.1 local wallet-rpc-daemon.`,
        'success',
        'staking_create_pool',
        state.pools[state.pools.length - 1]?.id
      );

      return { ok: true, spawnedCount: createdPools.length };
    }
    return { ok: false, error: 'Mainnet pool creation requires live wallet-rpc-daemon.' };
  }

  public async launchReadyPools(): Promise<{ ok: boolean; error?: string; spawnedCount?: number }> {
    const run = async () => {
      const res = await this.tryAutoSpawnPoolFromReserveUnlocked(true);
      this.host.recomputeDerivedState();
      return res;
    };
    return this.host.getState().mode === 'mainnet' ? this.host.withMainnetTxLock(run) : run();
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
    return this.host.withMainnetTxLock(async () => {
      const state = this.host.getState();
      if (state.mode !== 'mainnet') {
        return {
          ok: false,
          createdCount: 0,
          error: 'Explicit Mainnet pool creation is only available in Live Mainnet mode.',
          state: this.host.getPublicState(),
        };
      }

      const cfg = state.globalConfig;
      const rawCount = opts?.count ?? 1;
      if (
        typeof rawCount !== 'number' ||
        !Number.isFinite(rawCount) ||
        rawCount < 1 ||
        rawCount > 25
      ) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Pool creation count must be a finite integer between 1 and 25.',
          state: this.host.getPublicState(),
        };
      }
      const count = Math.round(rawCount);

      const rawPledge = opts?.pledgeMl ?? cfg.defaultPledgeMl;
      if (
        typeof rawPledge !== 'number' ||
        !Number.isFinite(rawPledge) ||
        rawPledge < MIN_PLEDGE_ML
      ) {
        return {
          ok: false,
          createdCount: 0,
          error: `Pledge must be a finite amount >= ${MIN_PLEDGE_ML.toLocaleString()} ML.`,
          state: this.host.getPublicState(),
        };
      }
      const pledgeMl = Number(rawPledge.toFixed(6));

      const rawSelf = opts?.selfDelegationMl ?? cfg.defaultSelfDelegationMl;
      if (typeof rawSelf !== 'number' || !Number.isFinite(rawSelf) || rawSelf < 0) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Self-delegation must be a finite amount >= 0 ML.',
          state: this.host.getPublicState(),
        };
      }
      const selfDelegationMl = rawSelf > 0 ? Number(rawSelf.toFixed(6)) : 0;

      const rawCost = opts?.costPerBlockMl ?? cfg.defaultCostPerBlockMl;
      if (typeof rawCost !== 'number' || !Number.isFinite(rawCost) || rawCost < 0 || rawCost > 100) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Cost per block must be a finite number between 0 and 100 ML.',
          state: this.host.getPublicState(),
        };
      }
      const costPerBlockMl = Number(rawCost.toFixed(6));

      const rawMargin = opts?.marginRatioPct ?? cfg.defaultMarginRatioPct;
      if (
        typeof rawMargin !== 'number' ||
        !Number.isFinite(rawMargin) ||
        rawMargin < 0 ||
        rawMargin > 100
      ) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Margin ratio must be a finite number between 0 and 100%.',
          state: this.host.getPublicState(),
        };
      }
      const marginRatioPct = Math.round(rawMargin * 10) / 10;

      const coldAddr = state.vault.coldDecommissionAddress.trim();
      const mainAddr = state.vault.mainWalletDepositAddress.trim();
      const coldValid = validateMintlayerAddress(coldAddr, ['mtc']);
      if (!coldValid.valid) {
        return {
          ok: false,
          createdCount: 0,
          error: `Invalid Cold Decommission address: ${coldValid.error}`,
          state: this.host.getPublicState(),
        };
      }
      if (mainAddr && coldAddr.toLowerCase() === mainAddr.toLowerCase()) {
        return {
          ok: false,
          createdCount: 0,
          error:
            'Cold Decommission Address must be distinct from Main Wallet Deposit Address before creating Mainnet pools.',
          state: this.host.getPublicState(),
        };
      }

      const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
      if (activePools.length + count > MAX_GLOBAL_FLEET_POOLS) {
        return {
          ok: false,
          createdCount: 0,
          error: `Fleet ceiling is ${MAX_GLOBAL_FLEET_POOLS} pools (currently ${activePools.length} active).`,
          state: this.host.getPublicState(),
        };
      }

      const guardCheck = this.host.canScalePoolsTo(activePools.length + count, activePools.length);
      if (!guardCheck.allowed) {
        this.host.appendLog(
          'watchdog',
          'PC Resource Guard blocked Mainnet pool creation',
          guardCheck.reason ||
            'Hardware RAM limit or 5 GB Low-Disk Emergency Brake prevented scaling.',
          'warning'
        );
        return {
          ok: false,
          createdCount: 0,
          error: guardCheck.reason || 'Blocked by PC Resource Guard.',
          state: this.host.getPublicState(),
        };
      }

      const epoch = this.host.getModeEpoch();
      await this.host.probeLiveDaemonWallet();
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Operating mode changed during Mainnet pre-creation checks.',
          state: this.host.getPublicState(),
        };
      }
      const lw = state.liveDaemonWallet;
      if (!lw.daemonReachable || !lw.walletOpen) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Local wallet-rpc-daemon is unreachable or no hot wallet is open.',
          state: this.host.getPublicState(),
        };
      }
      const lockState = this.host.getWalletLockState();
      if (lockState !== 'unlocked' || lw.walletLocked) {
        return {
          ok: false,
          createdCount: 0,
          error: `Hot staking wallet lock state is "${lockState}". Explicitly unlock wallet-rpc-daemon before deploying Mainnet pools.`,
          state: this.host.getPublicState(),
        };
      }

      const hotAddrCheck = this.host.fetchLiveDaemonHotAddressesWithStatus
        ? await this.host.fetchLiveDaemonHotAddressesWithStatus()
        : { ok: true, addresses: await this.host.fetchLiveDaemonHotAddresses() };
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Operating mode changed during Mainnet custody verification.',
          state: this.host.getPublicState(),
        };
      }
      if (!hotAddrCheck.ok) {
        return {
          ok: false,
          createdCount: 0,
          error: `Refused Live Mainnet pool creation: unable to verify hot-wallet custody separation via live wallet-rpc-daemon address_show (${hotAddrCheck.error || 'RPC error'}).`,
          state: this.host.getPublicState(),
        };
      }
      if (hotAddrCheck.addresses.has(coldAddr.toLowerCase())) {
        return {
          ok: false,
          createdCount: 0,
          error:
            'Refused Live Mainnet pool creation: Cold Decommission Address belongs to your PC hot wallet-rpc-daemon. Configure an isolated external Cold Vault address.',
          state: this.host.getPublicState(),
        };
      }

      const perPoolRequiredAtoms =
        mlToAtomsFloor(pledgeMl) +
        mlToAtomsFloor(selfDelegationMl) +
        mlToAtomsFloor(FEE_BUFFER_PER_POOL_ML);
      const totalRequiredAtoms = perPoolRequiredAtoms * BigInt(count);
      const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
      const availableAtoms =
        confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
      if (availableAtoms < totalRequiredAtoms) {
        return {
          ok: false,
          createdCount: 0,
          error: `Insufficient confirmed spendable balance (${atomsToFixedDecimal(availableAtoms, 6)} ML) to create ${count} pool(s); requires at least ${atomsToFixedDecimal(totalRequiredAtoms, 6)} ML (pledge + self-delegation + ${FEE_BUFFER_PER_POOL_ML} ML/pool fee buffer).`,
          state: this.host.getPublicState(),
        };
      }

      const createdPools: StakingPool[] = [];
      let nextNum = this.host.getNextPoolNumber();
      let loopError: string | undefined;

      try {
        for (let i = 0; i < count; i++) {
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
            loopError = 'Aborted Mainnet pool creation loop due to mode change.';
            break;
          }
          const beforePoolsRpc = await this.host.callLocalMintlayerRpc(
            'wallet',
            'staking_list_pools',
            {
              account: 0,
            }
          );
          const existingPoolIds = this.host.extractPoolIdSet(
            beforePoolsRpc.ok ? beforePoolsRpc.result : []
          );

          const createRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_create_pool', {
            account: 0,
            amount: { decimal: this.formatFixedDecimalMl(pledgeMl) },
            cost_per_block: { decimal: this.formatFixedDecimalMl(costPerBlockMl) },
            margin_ratio_per_thousand: this.formatMarginPerThousandPct(marginRatioPct),
            decommission_address: coldAddr,
            staker_address: null,
            vrf_public_key: null,
            options: {},
          });
          if (!createRpc.ok) {
            const errText = createRpc.error || 'Local daemon unreachable.';
            if (this.isAmbiguousPoolCreateError(createRpc)) {
              const txNote = createRpc.ambiguousTxId
                ? ` Check tx ${createRpc.ambiguousTxId} before re-enabling.`
                : '';
              this.recordPendingPoolCreateTimeout(
                Date.now(),
                `Paused Auto-Launch after a manual staking_create_pool RPC timeout to prevent duplicate pool creation.${txNote} Sync your wallet and inspect Active Staking Pools before re-enabling.`
              );
              this.host.appendLog(
                'rpc',
                'Live Mainnet staking_create_pool outcome unknown — 10m hold-off enabled',
                `${errText}${txNote}`,
                'warning',
                'staking_create_pool'
              );
            } else {
              this.host.appendLog(
                'rpc',
                'Live Mainnet staking_create_pool failed',
                errText,
                'warning',
                'staking_create_pool'
              );
            }
            loopError = errText;
            break;
          }

          const creationTxId = String(
            (createRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
          ).trim();
          const resolvedPoolId = await this.host.resolveNewPoolIdAfterCreate(
            createRpc.result,
            existingPoolIds
          );

          const newPool = this.host.createMainnetPoolObject({
            index: nextNum,
            poolAddress: resolvedPoolId || `pending-tx:${creationTxId || Date.now()}`,
            pledgeMl,
            selfDelegationMl: 0,
            externalDelegatedMl: 0,
            costPerBlockMl,
            marginRatioPct,
            oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
            holdPolicy: cfg.defaultHoldPolicy,
            coldDecommissionAddress: coldAddr,
            state: resolvedPoolId ? 'STAKING_ACTIVE' : 'CREATING_POOL',
            pendingCreationTxId: resolvedPoolId ? null : creationTxId || null,
            pendingSelfDelegationTargetMl: selfDelegationMl > 0 ? selfDelegationMl : null,
          });

          // Commit & persist IMMEDIATELY after each individual on-chain pool creation succeeds
          state.pools.push(newPool);
          createdPools.push(newPool);
          this.host.persistMainnetPoolsSafe(epoch);

          if (resolvedPoolId && selfDelegationMl > 0) {
            await this.advancePendingMainnetSelfDelegation(newPool);
            this.host.persistMainnetPoolsSafe(epoch);
          }

          // M8: Record ONLY the pool pledge in `pool_creation`; self-delegation is logged as its own `delegation_stake` event.
          this.host.recordTaxEvent(
            'pool_creation',
            newPool.label,
            pledgeMl,
            await this.host.resolveActualMainnetTxFeeMl(createRpc.result, creationTxId),
            newPool.coldDecommissionAddress,
            newPool.state === 'CREATING_POOL'
              ? `Live Mainnet CreateStakePool broadcast (${pledgeMl.toLocaleString()} ML pledge; ${selfDelegationMl.toLocaleString()} ML self-delegation queued for block confirmation)`
              : `Live Mainnet pool creation via wallet-rpc-daemon (${pledgeMl.toLocaleString()} ML pledge${newPool.selfDelegation.stakedMl > 0 ? `; ${newPool.selfDelegation.stakedMl.toLocaleString()} ML self-delegation logged separately` : ''})`,
            creationTxId
          );
          this.host.appendLog(
            'rpc',
            newPool.state === 'CREATING_POOL'
              ? `Broadcasted ${newPool.label} CreateStakePool (${pledgeMl.toLocaleString()} ML pledge) — awaiting 1st block confirmation`
              : `Provisioned ${newPool.label} on Live Mainnet (${pledgeMl.toLocaleString()} ML pledge)`,
            newPool.state === 'CREATING_POOL'
              ? `CreateStakePool tx accepted. Waiting for Mainnet block inclusion (~2 min) to bind mpool1… ID and stake ${selfDelegationMl.toLocaleString()} ML self-delegation.`
              : `Pool ${newPool.poolAddress} created via local wallet-rpc-daemon -> Cold Decommission ${coldAddr}.`,
            'success',
            'staking_create_pool',
            newPool.id
          );
          nextNum += 1;
        }
      } finally {
        if (
          createdPools.length > 0 &&
          state.mode === 'mainnet' &&
          this.host.getModeEpoch() === epoch
        ) {
          const stakingStarted = await this.ensureMainnetStakingStarted();
          for (const newPool of createdPools) {
            if (newPool.state !== 'CREATING_POOL') {
              newPool.state = stakingStarted ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
            }
            this.host.recalcPoolMetrics(newPool);
          }
          state.globalConfig.targetPoolCount = state.pools.filter(
            (p) => p.state !== 'SWEPT_COMPLETE'
          ).length;
          this.host.persistMainnetPoolsSafe(epoch);
          this.host.recomputeDerivedState();
        }
      }

      if (loopError) {
        this.host.recomputeDerivedState();
        return {
          ok: false,
          createdCount: createdPools.length,
          error: loopError,
          state: this.host.getPublicState(),
        };
      }
      return {
        ok: true,
        createdCount: createdPools.length,
        state: this.host.getPublicState(),
      };
    });
  }

  public async advancePendingMainnetSelfDelegation(pool: StakingPool): Promise<boolean> {
    const state = this.host.getState();
    if (state.mode !== 'mainnet') return false;
    const epoch = this.host.getModeEpoch();
    const targetMl = pool.pendingSelfDelegationTargetMl ?? 0;
    const targetAtoms = mlToAtomsFloor(targetMl);
    if (targetAtoms <= 0n) return false;
    if (
      !pool.poolAddress ||
      pool.poolAddress.startsWith('pending-tx:') ||
      (pool.selfDelegation.pendingUnstakeTxId &&
        pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep') ||
      pool.state === 'CREATING_POOL' ||
      pool.state === 'DECOMMISSIONING' ||
      pool.state === 'UNBONDING_LOCK' ||
      pool.state === 'SWEPT_COMPLETE'
    ) {
      return false;
    }
    if (!validateMintlayerAddress(pool.poolAddress, ['mpool']).valid) {
      return false;
    }
    const lw = state.liveDaemonWallet;
    if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
      return false;
    }

    if (!pool.selfDelegation.delegationId) {
      // H9: First check on-chain delegation_list_ids to prevent creating duplicate orphan mdelg1... IDs
      // if a prior delegation_create timed out or confirmed on-chain before our state updated.
      const existingDelgsRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
        account: 0,
      });
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
      if (existingDelgsRpc.ok && Array.isArray(existingDelgsRpc.result)) {
        for (const item of existingDelgsRpc.result) {
          if (!item || typeof item !== 'object') continue;
          const d = item as Record<string, unknown>;
          const dPool = String(d.pool_id || d.poolId || '').trim();
          const dId = String(d.delegation_id || d.delegationId || '').trim();
          if (dPool === pool.poolAddress && validateMintlayerAddress(dId, ['mdelg']).valid) {
            pool.selfDelegation.delegationId = dId;
            const existingIds = new Set(pool.allDelegationIds || []);
            existingIds.add(dId);
            pool.allDelegationIds = Array.from(existingIds);
            if (this.pendingDelegationCreateTimeoutByPool.delete(pool.poolAddress)) {
              this.persistPendingSelfDelegationStore();
            }
            this.host.persistMainnetPoolsSafe(epoch);
            break;
          }
        }
      }
    }

    if (!pool.selfDelegation.delegationId) {
      const priorCreateTimeoutMs = this.pendingDelegationCreateTimeoutByPool.get(pool.poolAddress);
      if (priorCreateTimeoutMs && Date.now() - priorCreateTimeoutMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS) {
        this.host.appendLog(
          'rpc',
          `Hold-off active on ${pool.label} delegation_create after RPC timeout`,
          'Waiting for any in-flight CreateDelegationId transaction to appear in delegation_list_ids before retrying (prevents orphan mdelg1... slots).',
          'warning',
          'delegation_create',
          pool.id
        );
        return false;
      }
      const ownerRes = await this.host.ensureDaemonDelegationOwnerAddress();
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
      if (!ownerRes.ok || !ownerRes.address) {
        return false;
      }
      const delgCreateRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_create', {
        account: 0,
        address: ownerRes.address,
        pool_id: pool.poolAddress,
        options: {},
      });
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
      if (!delgCreateRpc.ok) {
        if (isAmbiguousMintlayerRpcResult(delgCreateRpc)) {
          this.pendingDelegationCreateTimeoutByPool.set(pool.poolAddress, Date.now());
          this.persistPendingSelfDelegationStore();
        }
        this.host.appendLog(
          'rpc',
          `Deferred delegation_create for ${pool.label} (retrying automatically on next sync)`,
          delgCreateRpc.error || 'Waiting for pool confirmation in chainstate.',
          'warning',
          'delegation_create',
          pool.id
        );
        return false;
      }
      const delgRes = (delgCreateRpc.result ?? {}) as {
        delegation_id?: string;
        delegationId?: string;
      };
      const realDelegationId = String(delgRes.delegation_id || delgRes.delegationId || '').trim();
      if (!realDelegationId || !validateMintlayerAddress(realDelegationId, ['mdelg']).valid) {
        return false;
      }
      if (this.pendingDelegationCreateTimeoutByPool.delete(pool.poolAddress)) {
        this.persistPendingSelfDelegationStore();
      }
      pool.selfDelegation.delegationId = realDelegationId;
      const existingIds = new Set(pool.allDelegationIds || []);
      existingIds.add(realDelegationId);
      pool.allDelegationIds = Array.from(existingIds);
      this.host.persistMainnetPoolsSafe(epoch);
      this.host.appendLog(
        'rpc',
        `Created self-delegation slot for ${pool.label} (${realDelegationId})`,
        `Owned by PC wallet-rpc-daemon Account 0 (${ownerRes.address}). Proceeding to stake ${atomsToFixedDecimal(targetAtoms, 6)} ML.`,
        'success',
        'delegation_create',
        pool.id
      );
    } else if (!validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']).valid) {
      return false;
    }

    // Reconcile live on-chain delegation balance BEFORE issuing delegation_stake so a prior RPC timeout
    // or in-flight mempool transaction can NEVER double-stake the same self-delegation target.
    let liveDelgAtoms =
      mlToAtomsFloor(pool.selfDelegation.stakedMl) +
      mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl));
    const liveDelgsRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
      account: 0,
    });
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
    if (liveDelgsRpc.ok && Array.isArray(liveDelgsRpc.result)) {
      for (const item of liveDelgsRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const d = item as Record<string, unknown>;
        const did = String(d.delegation_id || d.delegationId || '').trim();
        if (did === pool.selfDelegation.delegationId) {
          const balObj = d.balance as { decimal?: string } | undefined;
          const rawBal =
            balObj?.decimal ??
            (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
          liveDelgAtoms = mlToAtomsFloor(rawBal);
          break;
        }
      }
    }

    const priorPending = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
    if (priorPending && priorPending.delegationId === pool.selfDelegation.delegationId) {
      if (liveDelgAtoms >= priorPending.baselineBalanceAtoms + priorPending.targetAtoms) {
        // H9: Preserve unharvested rewards and NEVER double-add targetAtoms if already credited at broadcast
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
        pool.pendingSelfDelegationTargetMl = null;
        this.deletePendingSelfDelegationTx(pool.poolAddress);
        this.host.recalcPoolMetrics(pool);
        this.host.persistMainnetPoolsSafe(epoch);
        this.host.appendLog(
          'rpc',
          `Reconciled prior delegation_stake for ${pool.label} (${pool.selfDelegation.stakedMl.toLocaleString()} ML confirmed)`,
          'Detected prior stake on-chain via delegation_list_ids; prevented duplicate delegation_stake retry.',
          'success',
          'delegation_stake',
          pool.id
        );
        return true;
      }
      if (priorPending.txId) {
        const txStatus = await this.host.checkPendingTxStatus(priorPending.txId);
        if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
        if (txStatus !== 'not_found') {
          this.host.appendLog(
            'rpc',
            `Skipped duplicate delegation_stake for ${pool.label} — prior tx ${priorPending.txId.slice(0, 12)}… status is ${txStatus}`,
            'Waiting for on-chain confirmation before re-attempting self-delegation stake.',
            'info',
            'delegation_stake',
            pool.id
          );
          return false;
        }
        // Prior tx was evicted before inclusion — claim & delete atomically before rolling back once
        const stillPending = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
        if (stillPending && stillPending.txId === priorPending.txId && this.deletePendingSelfDelegationTx(pool.poolAddress)) {
          if (priorPending.principalAlreadyCredited && priorPending.basePrincipalAtoms !== undefined) {
            pool.selfDelegation.stakedMl = atomsToMlNumberFloor(priorPending.basePrincipalAtoms, 6);
            this.host.recalcPoolMetrics(pool);
            this.host.persistMainnetPoolsSafe(epoch);
          }
          this.host.rollbackEvictedSelfDelegationStake?.({
            txHash: priorPending.txId,
            targetAtoms: priorPending.targetAtoms,
            source: priorPending.source,
          });
        }
      } else if (priorPending.ambiguousTimeout) {
        const elapsedMs = Date.now() - priorPending.dispatchedAtMs;
        if (elapsedMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS) {
          this.host.appendLog(
            'rpc',
            `Hold-off active on ${pool.label} delegation_stake after RPC timeout (${Math.ceil((AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS - elapsedMs) / 1000)}s remaining)`,
            'Refusing blind retry after ambiguous timeout to prevent double-staking while monitoring live delegation balance.',
            'warning',
            'delegation_stake',
            pool.id
          );
          return false;
        }
        // H9: NEVER blindly re-broadcast delegation_stake after an ambiguous RPC timeout!
        // Keep the pending timeout record paused and clear pendingSelfDelegationTargetMl so
        // an unconfirmed mempool tx can never be double-staked automatically.
        pool.pendingSelfDelegationTargetMl = null;
        this.host.persistMainnetPoolsSafe(epoch);
        this.host.appendLog(
          'rpc',
          `Paused auto-retry of timed-out delegation_stake on ${pool.label} to prevent double-staking`,
          'Prior delegation_stake timed out without a tx_id and has not confirmed yet. Sync your wallet and inspect delegation balance before manually topping up.',
          'critical',
          'delegation_stake',
          pool.id
        );
        return false;
      }
    }

    const stakeDecimalStr = atomsToFixedDecimal(targetAtoms, 6);
    const flooredTargetAtoms = mlToAtomsFloor(stakeDecimalStr);
    const stakeMlFloored = Number(stakeDecimalStr);
    if (flooredTargetAtoms <= 0n || !Number.isFinite(stakeMlFloored) || stakeMlFloored <= 0) return false;

    const stakeRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_stake', {
      account: 0,
      amount: { decimal: stakeDecimalStr },
      delegation_id: pool.selfDelegation.delegationId,
      options: {},
    });
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
    const preStakePrincipalAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    if (!stakeRpc.ok) {
      if (isAmbiguousMintlayerRpcResult(stakeRpc)) {
        this.setPendingSelfDelegationTx(pool.poolAddress, {
          delegationId: pool.selfDelegation.delegationId,
          txId: null,
          baselineBalanceAtoms: liveDelgAtoms,
          basePrincipalAtoms: preStakePrincipalAtoms,
          targetAtoms: flooredTargetAtoms,
          dispatchedAtMs: Date.now(),
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
          source: 'pool_creation',
        });
      }
      this.host.appendLog(
        'rpc',
        `Deferred delegation_stake (${stakeMlFloored.toLocaleString()} ML) for ${pool.label} — reconciling before retry`,
        stakeRpc.error || 'Waiting for CreateDelegationId confirmation in next block.',
        'warning',
        'delegation_stake',
        pool.id
      );
      return false;
    }

    const stakeTxId =
      String((stakeRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || null;
    this.setPendingSelfDelegationTx(pool.poolAddress, {
      delegationId: pool.selfDelegation.delegationId,
      txId: stakeTxId,
      baselineBalanceAtoms: liveDelgAtoms,
      basePrincipalAtoms: preStakePrincipalAtoms,
      targetAtoms: flooredTargetAtoms,
      dispatchedAtMs: Date.now(),
      ambiguousTimeout: false,
      principalAlreadyCredited: true,
      source: 'pool_creation',
    });
    const nextPrincipalAtoms = preStakePrincipalAtoms + flooredTargetAtoms;
    pool.selfDelegation.stakedMl = atomsToMlNumberFloor(nextPrincipalAtoms, 6);
    pool.selfDelegation.enabled = true;
    pool.pendingSelfDelegationTargetMl = null;
    this.host.deleteIndexerCacheEntry(pool.poolAddress);
    this.host.recalcPoolMetrics(pool);
    this.host.persistMainnetPoolsSafe(epoch);
    this.host.recordTaxEvent(
      'delegation_stake',
      pool.label,
      stakeMlFloored,
      await this.host.resolveActualMainnetTxFeeMl(stakeRpc.result, stakeTxId),
      pool.selfDelegation.delegationId,
      `Deferred Live Mainnet self-delegation stake (${stakeDecimalStr} ML -> ${pool.selfDelegation.delegationId})`,
      stakeTxId || ''
    );
    this.host.appendLog(
      'rpc',
      `Auto-staked ${stakeMlFloored.toLocaleString()} ML self-delegation into ${pool.label}`,
      `Delegation ID ${pool.selfDelegation.delegationId} is now live on Mintlayer Mainnet${stakeTxId ? ` (tx ${stakeTxId})` : ''}.`,
      'success',
      'delegation_stake',
      pool.id
    );
    return true;
  }

  public async ensureMainnetStakingStarted(): Promise<boolean> {
    if (this.host.isOperatorPausedMainnetStaking()) {
      return false;
    }
    const state = this.host.getState();
    const startRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_start', {
      account: 0,
    });
    if (startRpc.ok) {
      state.liveDaemonWallet.stakingStatus = 'staking';
      return true;
    }
    // Check if staking was already active
    const statusRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_status', {
      account: 0,
    });
    const alreadyStaking =
      statusRpc.ok &&
      (typeof statusRpc.result === 'boolean'
        ? statusRpc.result
        : String(statusRpc.result || '').toLowerCase() === 'staking');
    if (alreadyStaking) {
      state.liveDaemonWallet.stakingStatus = 'staking';
      return true;
    }
    this.host.appendLog(
      'rpc',
      'Live Mainnet staking_start deferred after pool creation',
      startRpc.error ||
        'Wallet may be syncing the new pool transaction; click Resume Staking or wait for next sync.',
      'warning',
      'staking_start'
    );
    return false;
  }

  public async sweepMainnetStagingReserveUnlocked(): Promise<void> {
    const state = this.host.getState();
    if (state.mode !== 'mainnet') return;
    const epoch = this.host.getModeEpoch();
    const rs = state.rewardStrategy;
    if (rs.mode !== 'sweep_to_wallet' || rs.pendingUnlockedSweepMl <= 0) return;

    const mainDest = state.vault.mainWalletDepositAddress.trim();
    if (!validateMintlayerAddress(mainDest, ['mtc']).valid) return;
    if (this.getAmbiguousSweepHoldoffRemainingSec() !== null) return;

    await this.host.probeLiveDaemonWallet();
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
    const lw = state.liveDaemonWallet;
    if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) return;

    const activePoolCount = state.pools.filter(
      (p) => p.state !== 'SWEPT_COMPLETE' && p.state !== 'UNBONDING_LOCK'
    ).length;
    // Always preserve a dynamic gas reserve (>= 2 ML even when activePoolCount === 0) plus any
    // queued pendingSelfDelegationTargetMl across active pools — NEVER drain the hot wallet via all:true.
    const feeReserveMl = Math.max(2, activePoolCount * 0.5 + 2);
    const feeReserveAtoms = mlToAtomsFloor(feeReserveMl);
    let pendingSelfDelgAtoms = 0n;
    for (const p of state.pools) {
      if (p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0) {
        pendingSelfDelgAtoms += mlToAtomsFloor(p.pendingSelfDelegationTargetMl ?? 0);
      }
    }
    const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
    const spendableAtoms =
      confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
    const totalReservedAtoms = feeReserveAtoms + pendingSelfDelgAtoms;

    if (spendableAtoms <= totalReservedAtoms) {
      // M10: Preserve rs.pendingUnlockedSweepMl while freshly harvested UTXOs await confirmation
      return;
    }

    const availableAfterReserveAtoms = spendableAtoms - totalReservedAtoms;
    const requestedSweepAtoms = mlToAtomsFloor(rs.pendingUnlockedSweepMl);
    const targetAtoms =
      requestedSweepAtoms > 0n && requestedSweepAtoms < availableAfterReserveAtoms
        ? requestedSweepAtoms
        : availableAfterReserveAtoms;
    const thresholdAtoms = mlToAtomsFloor(rs.sweepThresholdMl);

    if (targetAtoms < thresholdAtoms || targetAtoms <= 0n) {
      // M10: Preserve pendingUnlockedSweepMl until enough confirmed spendable ML clears reserve + threshold
      return;
    }

    const sweptDecimalStr = atomsToFixedDecimal(targetAtoms, 6);
    const sweptMl = Number(sweptDecimalStr);
    if (!Number.isFinite(sweptMl) || sweptMl <= 0) {
      rs.pendingUnlockedSweepMl = 0;
      return;
    }

    const methodUsed = 'address_send' as const;
    const rpcRes = await this.host.callLocalMintlayerRpc('wallet', 'address_send', {
      account: 0,
      address: mainDest,
      amount: { decimal: sweptDecimalStr },
      selected_utxos: [],
      options: {},
    });
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;

    if (!rpcRes.ok) {
      const errText = rpcRes.error || 'Local daemon error.';
      if (isAmbiguousMintlayerRpcResult(rpcRes)) {
        this.recordAmbiguousSweepHoldoff();
        const txNote = rpcRes.ambiguousTxId
          ? ` Check tx ${rpcRes.ambiguousTxId} before retrying.`
          : '';
        this.host.appendLog(
          'rpc',
          `Live Mainnet Staging Reserve sweep (${methodUsed}) outcome unknown — 10m hold-off enabled`,
          `${errText}${txNote} Holding automated sweep retries for 10 minutes to prevent duplicate payouts.`,
          'warning',
          methodUsed
        );
      } else {
        this.host.appendLog(
          'rpc',
          `Live Mainnet Staging Reserve sweep (${methodUsed}) failed`,
          errText,
          'warning',
          methodUsed
        );
      }
      return;
    }

    const realTxId = String(
      (rpcRes.result as Record<string, unknown> | undefined)?.tx_id || ''
    ).trim();
    rs.pendingUnlockedSweepMl = 0;
    rs.totalSweptToMainWalletMl = atomsToMlNumberFloor(
      mlToAtomsFloor(rs.totalSweptToMainWalletMl) + targetAtoms,
      6
    );
    this.host.recordTaxEvent(
      'reward_sweep',
      'PC Staging Wallet Reserve',
      sweptMl,
      await this.host.resolveActualMainnetTxFeeMl(rpcRes.result, realTxId),
      mainDest,
      `Live Mainnet Sweep Mode reserve payout (${methodUsed}; retained ${atomsToFixedDecimal(totalReservedAtoms, 6)} ML reserved for gas + pending self-delegations)`,
      realTxId
    );
    this.host.appendLog(
      'harvest',
      `Live Mainnet swept ${sweptMl.toLocaleString()} ML from PC Staging Wallet to Main Wallet (${this.formatShortAddress(mainDest)})`,
      `Executed ${methodUsed} -> ${mainDest} (retained ${atomsToFixedDecimal(totalReservedAtoms, 6)} ML reserve${realTxId ? `, tx ${realTxId}` : ''}).`,
      'success',
      methodUsed
    );
    await this.host.probeLiveDaemonWallet();
  }

  /**
   * Autonomous "Auto-Fill Existing Pools" execution step (called inside stepMainnetAutopilot's
   * mainnetTxLock when Autopilot is ON, wallet is unlocked, and strategy === 'auto_fill_pools').
   * Routes confirmed spendable PC Staging Wallet ML (preserving dynamic gas reserve + pending
   * self-delegation targets) into the lowest-saturation or operator-selected active pool via
   * delegation_create (if needed) + delegation_stake until it reaches the configured saturation cap.
   */
  public async autoFillExistingPoolsUnlocked(): Promise<{
    ok: boolean;
    stakedMl?: number;
    poolId?: string;
    txId?: string | null;
    skippedReason?: string;
    error?: string;
  }> {
    const state = this.host.getState();
    if (state.mode !== 'mainnet' || !state.autopilotEnabled) {
      return { ok: true, skippedReason: 'autopilot_inactive' };
    }
    const rs = state.rewardStrategy;
    if (rs.mode !== 'auto_fill_pools') {
      return { ok: true, skippedReason: 'mode_not_auto_fill' };
    }
    const epoch = this.host.getModeEpoch();
    const tickNowMs = Date.now();

    const lw = state.liveDaemonWallet;
    if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
      return { ok: true, skippedReason: 'wallet_locked_or_closed' };
    }

    // Do not auto-fill while an unknown-outcome PC Staging Reserve sweep (Core v1.5.3) is settling
    if (this.getAmbiguousSweepHoldoffRemainingSec(tickNowMs) !== null) {
      return { ok: true, skippedReason: 'ambiguous_sweep_holdoff' };
    }

    // Do not auto-fill while a newly created pool is still confirming on-chain
    if (state.pools.some((p) => p.state === 'CREATING_POOL')) {
      return { ok: true, skippedReason: 'pool_creation_in_flight' };
    }

    // Do not broadcast a second delegation_stake while any prior self-delegation tx is still in mempool
    for (const rec of this.pendingSelfDelegationTxByPool.values()) {
      if (!rec.ambiguousTimeout) {
        return { ok: true, skippedReason: 'self_delegation_mempool_inflight' };
      }
    }

    const candidatesRaw: StakingPool[] =
      rs.autoFillPoolSelection === 'selected_pool'
        ? (() => {
            const key = (rs.autoFillTargetPoolId || '').trim();
            if (!key) return [];
            const match = state.pools.find((p) => p.id === key || p.poolAddress === key);
            return match ? [match] : [];
          })()
        : state.pools
            .filter(
              (p) =>
                p.state === 'STAKING_ACTIVE' && validateMintlayerAddress(p.poolAddress, ['mpool']).valid
            )
            .slice()
            .sort(
              (a, b) =>
                a.saturationPct - b.saturationPct ||
                a.totalStakeMl - b.totalStakeMl ||
                a.createdAt.localeCompare(b.createdAt) ||
                a.id.localeCompare(b.id)
            );

    let chosenPool: StakingPool | null = null;
    let chosenHeadroom: ReturnType<typeof computePoolFillHeadroomAtoms> | null = null;
    for (const pool of candidatesRaw) {
      if (pool.state !== 'STAKING_ACTIVE') continue;
      if (!validateMintlayerAddress(pool.poolAddress, ['mpool']).valid) continue;
      const h = computePoolFillHeadroomAtoms(
        pool.totalStakeMl,
        rs.autoFillTargetSaturationPct,
        pool.oversaturationThresholdPct,
        0n
      );
      if (h.remainingAtoms < ATOMS_PER_ML) continue;
      if (
        pool.selfDelegation.pendingHarvestTxId ||
        this.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress, tickNowMs) !== null ||
        this.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress, tickNowMs) !== null
      ) {
        // Wait ~1 block (or until a Core v1.5.3 ambiguous delegation_withdraw / staking_decommission_pool hold-off clears)
        // for the target pool's in-flight/unknown-outcome mutation to settle rather than racing
        // delegation_stake on the same slot or jumping to a higher-saturation pool.
        return { ok: true, skippedReason: 'target_harvest_in_flight' };
      }
      if (
        pool.selfDelegation.pendingUnstakeTxId &&
        pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep'
      ) {
        // Wait ~1 block for the target pool's in-flight self-delegation unstake/sweep to confirm
        // rather than racing delegation_withdraw/staking_sweep_delegation + delegation_stake.
        return { ok: true, skippedReason: 'target_unstake_in_flight' };
      }
      if ((pool.pendingSelfDelegationTargetMl ?? 0) > 0) continue;
      if (this.pendingSelfDelegationTxByPool.has(pool.poolAddress)) continue;
      if (this.hasPendingDelegationCreateTimeout(pool.poolAddress, tickNowMs)) continue;
      const hasFreshSaturation =
        pool.lastSaturationConfirmedAtMs != null &&
        tickNowMs - pool.lastSaturationConfirmedAtMs <= 300_000;
      if (!hasFreshSaturation) continue;
      chosenPool = pool;
      chosenHeadroom = h;
      break;
    }

    if (!chosenPool || !chosenHeadroom) {
      return { ok: true, skippedReason: 'no_executable_target' };
    }

    const revalidateTarget = (requiredStakeAtoms = ATOMS_PER_ML): {
      ok: boolean;
      headroom: ReturnType<typeof computePoolFillHeadroomAtoms>;
    } => {
      const freshHeadroom = computePoolFillHeadroomAtoms(
        chosenPool.totalStakeMl,
        state.rewardStrategy.autoFillTargetSaturationPct,
        chosenPool.oversaturationThresholdPct,
        0n
      );
      if (
        state.mode !== 'mainnet' ||
        this.host.getModeEpoch() !== epoch ||
        !state.autopilotEnabled ||
        state.rewardStrategy.mode !== 'auto_fill_pools'
      ) {
        return { ok: false, headroom: freshHeadroom };
      }
      if (
        !state.pools.includes(chosenPool) ||
        chosenPool.state !== 'STAKING_ACTIVE' ||
        chosenPool.selfDelegation.pendingHarvestTxId ||
        this.getAmbiguousHarvestHoldoffRemainingSec(chosenPool.poolAddress) !== null ||
        this.getAmbiguousDecommissionHoldoffRemainingSec(chosenPool.poolAddress) !== null ||
        this.getAmbiguousSweepHoldoffRemainingSec() !== null ||
        (chosenPool.selfDelegation.pendingUnstakeTxId &&
          chosenPool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep') ||
        (chosenPool.pendingSelfDelegationTargetMl ?? 0) > 0 ||
        this.pendingSelfDelegationTxByPool.has(chosenPool.poolAddress)
      ) {
        return { ok: false, headroom: freshHeadroom };
      }
      if (state.rewardStrategy.autoFillPoolSelection === 'selected_pool') {
        const curKey = (state.rewardStrategy.autoFillTargetPoolId || '').trim();
        if (!curKey || (chosenPool.id !== curKey && chosenPool.poolAddress !== curKey)) {
          return { ok: false, headroom: freshHeadroom };
        }
      }
      if (freshHeadroom.remainingAtoms < requiredStakeAtoms) {
        return { ok: false, headroom: freshHeadroom };
      }
      return { ok: true, headroom: freshHeadroom };
    };

    await this.host.probeLiveDaemonWallet();
    const afterProbeCheck = revalidateTarget(ATOMS_PER_ML);
    if (!afterProbeCheck.ok) {
      return { ok: true, skippedReason: 'state_changed' };
    }
    chosenHeadroom = afterProbeCheck.headroom;
    if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
      return { ok: true, skippedReason: 'wallet_locked_or_closed' };
    }

    const activePoolCount = state.pools.filter(
      (p) => p.state !== 'SWEPT_COMPLETE' && p.state !== 'UNBONDING_LOCK'
    ).length;
    const feeReserveMl = Math.max(2, activePoolCount * 0.5 + 2);
    const feeReserveAtoms = mlToAtomsFloor(feeReserveMl);
    let reservedPendingAtoms = 0n;
    for (const p of state.pools) {
      if (p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0) {
        reservedPendingAtoms += mlToAtomsFloor(p.pendingSelfDelegationTargetMl ?? 0);
      }
    }
    for (const rec of this.pendingSelfDelegationTxByPool.values()) {
      if (rec.ambiguousTimeout && !rec.principalAlreadyCredited) {
        reservedPendingAtoms += rec.targetAtoms;
      }
    }
    const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
    const spendableAtoms =
      confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
    const totalReservedAtoms = feeReserveAtoms + reservedPendingAtoms;
    if (spendableAtoms <= totalReservedAtoms) {
      return { ok: true, skippedReason: 'below_gas_reserve' };
    }

    const availableAtoms = spendableAtoms - totalReservedAtoms;
    const stakeAtoms =
      availableAtoms < chosenHeadroom.remainingAtoms
        ? availableAtoms
        : chosenHeadroom.remainingAtoms;
    const minBatchAtoms = mlToAtomsFloor(Math.max(1, rs.autoFillMinBatchMl));
    const isFinalCapCompletion =
      chosenHeadroom.remainingAtoms < minBatchAtoms &&
      stakeAtoms === chosenHeadroom.remainingAtoms &&
      stakeAtoms >= ATOMS_PER_ML;
    if (stakeAtoms < minBatchAtoms && !isFinalCapCompletion) {
      return { ok: true, skippedReason: 'below_min_batch' };
    }

    const stakeDecimalStr = atomsToFixedDecimal(stakeAtoms, 6);
    const stakeMl = Number(stakeDecimalStr);
    const flooredStakeAtoms = mlToAtomsFloor(stakeDecimalStr);
    if (flooredStakeAtoms < ATOMS_PER_ML || !Number.isFinite(stakeMl) || stakeMl < 1) {
      return { ok: true, skippedReason: 'below_min_unit' };
    }

    // H9: Query live delegation_list_ids BEFORE delegation_create / delegation_stake to reuse any
    // existing slot AND capture live balance (including unharvested rewards!) as baselineBalanceAtoms.
    let delegationId = chosenPool.selfDelegation.delegationId;
    const preStakePrincipalAtoms = mlToAtomsFloor(chosenPool.selfDelegation.stakedMl);
    let liveDelgAtoms =
      preStakePrincipalAtoms + mlToAtomsFloor(Math.max(0, chosenPool.selfDelegation.pendingRewardsMl));
    const liveDelgsRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
      account: 0,
    });
    if (!revalidateTarget(flooredStakeAtoms).ok) {
      return { ok: true, skippedReason: 'state_changed' };
    }
    if (liveDelgsRpc.ok && Array.isArray(liveDelgsRpc.result)) {
      for (const item of liveDelgsRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const d = item as Record<string, unknown>;
        const dPool = String(d.pool_id || d.poolId || '').trim();
        const dId = String(d.delegation_id || d.delegationId || '').trim();
        if (
          !delegationId &&
          dPool === chosenPool.poolAddress &&
          validateMintlayerAddress(dId, ['mdelg']).valid
        ) {
          delegationId = dId;
          chosenPool.selfDelegation.delegationId = dId;
          const existingIds = new Set(chosenPool.allDelegationIds || []);
          existingIds.add(dId);
          chosenPool.allDelegationIds = Array.from(existingIds);
          this.clearPendingDelegationCreateTimeout(chosenPool.poolAddress);
          this.host.persistMainnetPoolsSafe(epoch);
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

    if (!delegationId) {
      const ownerRes = await this.host.ensureDaemonDelegationOwnerAddress();
      if (!revalidateTarget(flooredStakeAtoms).ok) {
        return { ok: true, skippedReason: 'state_changed' };
      }
      if (!ownerRes.ok || !ownerRes.address) {
        return { ok: false, error: ownerRes.error || 'Unable to resolve delegation owner address.' };
      }
      const delgCreateRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_create', {
        account: 0,
        address: ownerRes.address,
        pool_id: chosenPool.poolAddress,
        options: {},
      });
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return { ok: true, skippedReason: 'state_changed' };
      }
      if (!delgCreateRpc.ok) {
        if (isAmbiguousMintlayerRpcResult(delgCreateRpc)) {
          this.recordPendingDelegationCreateTimeout(chosenPool.poolAddress);
        }
        this.host.appendLog(
          'rpc',
          `Auto-Fill deferred delegation_create for ${chosenPool.label}`,
          delgCreateRpc.error || 'Local wallet-rpc-daemon rejected delegation_create.',
          'warning',
          'delegation_create',
          chosenPool.id
        );
        return { ok: false, error: delgCreateRpc.error };
      }
      const delgRes = (delgCreateRpc.result ?? {}) as {
        delegation_id?: string;
        delegationId?: string;
      };
      const realDelegationId = String(delgRes.delegation_id || delgRes.delegationId || '').trim();
      if (!realDelegationId || !validateMintlayerAddress(realDelegationId, ['mdelg']).valid) {
        return { ok: false, error: 'wallet-rpc-daemon returned invalid mdelg1... delegation_id.' };
      }
      this.clearPendingDelegationCreateTimeout(chosenPool.poolAddress);
      delegationId = realDelegationId;
      chosenPool.selfDelegation.delegationId = realDelegationId;
      const existingIds = new Set(chosenPool.allDelegationIds || []);
      existingIds.add(realDelegationId);
      chosenPool.allDelegationIds = Array.from(existingIds);
      liveDelgAtoms = 0n;
      this.host.persistMainnetPoolsSafe(epoch);
      this.host.appendLog(
        'rpc',
        `Auto-Fill created self-delegation slot for ${chosenPool.label} (${realDelegationId})`,
        `Owned by PC wallet-rpc-daemon Account 0 (${ownerRes.address}). Proceeding to stake ${stakeDecimalStr} ML.`,
        'success',
        'delegation_create',
        chosenPool.id
      );
      if (!revalidateTarget(flooredStakeAtoms).ok) {
        return { ok: true, skippedReason: 'state_changed' };
      }
    } else if (!validateMintlayerAddress(delegationId, ['mdelg']).valid) {
      return { ok: false, error: `Invalid stored delegation ID (${delegationId}).` };
    }

    if (!revalidateTarget(flooredStakeAtoms).ok) {
      return { ok: true, skippedReason: 'state_changed' };
    }

    const stakeRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_stake', {
      account: 0,
      amount: { decimal: stakeDecimalStr },
      delegation_id: delegationId,
      options: {},
    });
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
      return { ok: true, skippedReason: 'state_changed' };
    }
    if (!stakeRpc.ok) {
      const errText = stakeRpc.error || 'Local wallet-rpc-daemon rejected delegation_stake.';
      if (isAmbiguousMintlayerRpcResult(stakeRpc)) {
        this.setPendingSelfDelegationTx(chosenPool.poolAddress, {
          delegationId,
          txId: null,
          baselineBalanceAtoms: liveDelgAtoms,
          basePrincipalAtoms: preStakePrincipalAtoms,
          targetAtoms: flooredStakeAtoms,
          dispatchedAtMs: Date.now(),
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
          source: 'auto_fill',
        });
      }
      if (/locked|decrypt|passphrase/i.test(errText)) {
        this.host.setWalletLockState('locked');
        lw.encryptionEnabled = true;
      }
      this.host.appendLog(
        'rpc',
        `Auto-Fill delegation_stake (${stakeMl.toLocaleString()} ML) deferred for ${chosenPool.label}`,
        errText,
        'warning',
        'delegation_stake',
        chosenPool.id
      );
      return { ok: false, error: errText };
    }

    const stakeTxId =
      String((stakeRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || null;
    this.setPendingSelfDelegationTx(chosenPool.poolAddress, {
      delegationId,
      txId: stakeTxId,
      baselineBalanceAtoms: liveDelgAtoms,
      basePrincipalAtoms: preStakePrincipalAtoms,
      targetAtoms: flooredStakeAtoms,
      dispatchedAtMs: Date.now(),
      ambiguousTimeout: false,
      principalAlreadyCredited: true,
      source: 'auto_fill',
    });
    chosenPool.selfDelegation.stakedMl = atomsToMlNumberFloor(
      preStakePrincipalAtoms + flooredStakeAtoms,
      6
    );
    chosenPool.selfDelegation.enabled = true;
    this.host.deleteIndexerCacheEntry(chosenPool.poolAddress);
    this.host.recalcPoolMetrics(chosenPool);
    rs.autoFillLastStakedAt = new Date().toISOString();
    rs.autoFillTotalStakedMl = atomsToMlNumberFloor(
      mlToAtomsFloor(rs.autoFillTotalStakedMl) + flooredStakeAtoms,
      6
    );
    this.host.persistMainnetPoolsSafe(epoch);
    this.host.persistLocalUserProfile?.();
    this.host.recordTaxEvent(
      'delegation_stake',
      chosenPool.label,
      stakeMl,
      await this.host.resolveActualMainnetTxFeeMl(stakeRpc.result, stakeTxId),
      delegationId,
      `Live Mainnet Auto-Fill Existing Pools stake (${stakeDecimalStr} ML -> ${delegationId}; target ${rs.autoFillTargetSaturationPct}% cap)`,
      stakeTxId || ''
    );
    this.host.appendLog(
      'harvest',
      `Auto-Fill staked +${stakeMl.toLocaleString()} ML into ${chosenPool.label} (${formatSaturationPct(chosenPool.saturationPct)} sat.)`,
      `Dispatched delegation_stake (${delegationId}) from PC Staging Wallet (retained ${atomsToFixedDecimal(totalReservedAtoms, 6)} ML reserve${stakeTxId ? `, tx ${stakeTxId}` : ''}).`,
      'success',
      'delegation_stake',
      chosenPool.id
    );
    await this.host.probeLiveDaemonWallet();
    return { ok: true, stakedMl: stakeMl, poolId: chosenPool.id, txId: stakeTxId };
  }

  /**
   * Autonomous "Auto-Trim Excess Self-Delegation Above Cap" execution step (called inside
   * stepMainnetAutopilot's mainnetTxLock when Autopilot is ON, wallet is unlocked, strategy is
   * Compound & Grow Fleet, and autoTrimExcessSelfDelegationEnabled is explicitly opted in).
   *
   * Detects active pools (`STAKING_ACTIVE` or `OVERSATURATED_HOLD`) whose confirmed `totalStakeMl`
   * exceeds their target saturation cap (`computeAutoFillCapMlForPool`) by at least
   * `autoTrimThresholdMl`, verifies authoritative on-chain self-delegation balance via
   * `delegation_list_ids`, and runs `delegation_withdraw` (or `staking_sweep_delegation` when
   * draining the final remainder <= excess) strictly to the local PC Staging Wallet.
   */
  public async autoTrimExcessSelfDelegationUnlocked(opts?: {
    rescuePoolIds?: ReadonlySet<string>;
  }): Promise<{
    ok: boolean;
    trimmedCount: number;
    totalTrimmedMl: number;
    trimmedPools: Array<{
      poolId: string;
      poolLabel: string;
      amountMl: number;
      rpcMethod: 'delegation_withdraw' | 'staking_sweep_delegation';
      txId: string | null;
    }>;
    deferredDueToTickCapPoolIds: string[];
    confirmedUnrescuableRescuePoolIds: string[];
    skippedReason?: string;
    error?: string;
  }> {
    const emptyRes = (skippedReason?: string, error?: string) => ({
      ok: !error,
      trimmedCount: 0,
      totalTrimmedMl: 0,
      trimmedPools: [] as Array<{
        poolId: string;
        poolLabel: string;
        amountMl: number;
        rpcMethod: 'delegation_withdraw' | 'staking_sweep_delegation';
        txId: string | null;
      }>,
      deferredDueToTickCapPoolIds: [] as string[],
      confirmedUnrescuableRescuePoolIds: [] as string[],
      ...(skippedReason ? { skippedReason } : {}),
      ...(error ? { error } : {}),
    });

    const state = this.host.getState();
    if (state.mode !== 'mainnet' || !state.autopilotEnabled) {
      return emptyRes('autopilot_inactive');
    }
    const rs = state.rewardStrategy;
    if (!rs.autoTrimExcessSelfDelegationEnabled) {
      return emptyRes('auto_trim_disabled');
    }
    if (rs.mode === 'sweep_to_wallet') {
      return emptyRes('mode_is_sweep');
    }

    const epoch = this.host.getModeEpoch();
    const tickNowMs = Date.now();
    const lw = state.liveDaemonWallet;
    if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
      return emptyRes('wallet_locked_or_closed');
    }

    if (state.pools.some((p) => p.state === 'CREATING_POOL')) {
      return emptyRes('pool_creation_in_flight');
    }

    const isPoolEligible = (pool: StakingPool, nowMs: number): boolean => {
      if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') return false;
      if (!validateMintlayerAddress(pool.poolAddress, ['mpool']).valid) return false;
      if (
        pool.lastSaturationConfirmedAtMs == null ||
        nowMs - pool.lastSaturationConfirmedAtMs > 300_000
      ) {
        return false;
      }
      if (pool.selfDelegation.pendingHarvestTxId) return false;
      if (this.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress, nowMs) !== null) {
        return false;
      }
      if (this.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress, nowMs) !== null) {
        return false;
      }
      if (pool.selfDelegation.pendingUnstakeTxId) return false;
      if ((pool.pendingSelfDelegationTargetMl ?? 0) > 0) return false;
      const pendingStake = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
      if (
        pendingStake &&
        (!pendingStake.ambiguousTimeout ||
          nowMs - pendingStake.dispatchedAtMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS)
      ) {
        return false;
      }
      if (this.hasPendingDelegationCreateTimeout(pool.poolAddress, nowMs)) return false;
      return true;
    };

    const rescuePoolIds = opts?.rescuePoolIds;
    const thresholdAtoms = mlToAtomsFloor(Math.max(1, rs.autoTrimThresholdMl));
    const candidates: Array<{ pool: StakingPool; preExcessAtoms: bigint; isRescue: boolean }> = [];
    for (const pool of state.pools) {
      if (!isPoolEligible(pool, tickNowMs)) continue;
      const isRescue = Boolean(rescuePoolIds?.has(pool.id));
      const cachedDelgAtoms =
        mlToAtomsFloor(pool.selfDelegation.stakedMl) +
        mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0)) +
        mlToAtomsFloor(Math.max(0, pool.secondarySelfDelegationMl || 0));
      if (
        !isRescue &&
        cachedDelgAtoms <= 0n &&
        !pool.selfDelegation.delegationId &&
        !(pool.allDelegationIds?.length)
      ) {
        continue;
      }
      const capMl = computeAutoFillCapMlForPool(
        rs.autoFillTargetSaturationPct,
        pool.oversaturationThresholdPct
      );
      const capAtoms = mlToAtomsFloor(capMl);
      const totalAtoms = mlToAtomsFloor(pool.totalStakeMl);
      const preExcessAtoms = totalAtoms > capAtoms ? totalAtoms - capAtoms : 0n;
      if (!isRescue && preExcessAtoms < thresholdAtoms) continue;
      candidates.push({ pool, preExcessAtoms, isRescue });
    }

    if (candidates.length === 0) {
      return emptyRes('no_eligible_pool');
    }

    // Prioritize expiring OVERSATURATED_HOLD rescue pools FIRST so routine trims never consume
    // the per-tick trim cap ahead of a pool about to be cold-decommissioned.
    candidates.sort((a, b) => {
      if (a.isRescue !== b.isRescue) return a.isRescue ? -1 : 1;
      if (b.preExcessAtoms > a.preExcessAtoms) return 1;
      if (b.preExcessAtoms < a.preExcessAtoms) return -1;
      return (
        a.pool.createdAt.localeCompare(b.pool.createdAt) || a.pool.id.localeCompare(b.pool.id)
      );
    });

    const isStillArmed = (): boolean =>
      state.mode === 'mainnet' &&
      this.host.getModeEpoch() === epoch &&
      state.autopilotEnabled &&
      state.rewardStrategy.autoTrimExcessSelfDelegationEnabled &&
      state.rewardStrategy.mode !== 'sweep_to_wallet';

    // Strictly resolve local PC Staging Wallet destination (NEVER fall back to Main Wallet).
    let destAddress = (lw.primaryDepositAddress || '').trim();
    if (!destAddress) {
      const ownerRes = await this.host.ensureDaemonDelegationOwnerAddress();
      if (!isStillArmed()) return emptyRes('state_changed');
      destAddress = (ownerRes.address || '').trim();
    }
    if (!destAddress || !validateMintlayerAddress(destAddress, ['mtc']).valid) {
      return emptyRes('missing_staging_address');
    }

    await this.host.probeLiveDaemonWallet();
    if (!isStillArmed()) return emptyRes('state_changed');
    if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
      return emptyRes('wallet_locked_or_closed');
    }

    const [liveDelgsRpc, livePoolsRpc] = await Promise.all([
      this.host.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
        account: 0,
      }),
      this.host.callLocalMintlayerRpc('wallet', 'staking_list_pools', {
        account: 0,
      }),
    ]);
    if (!isStillArmed()) return emptyRes('state_changed');
    if (!liveDelgsRpc.ok || !Array.isArray(liveDelgsRpc.result)) {
      const errText = liveDelgsRpc.error || 'Local wallet-rpc-daemon rejected delegation_list_ids.';
      this.host.appendLog(
        'rpc',
        'Auto-Trim deferred — unable to query live delegation_list_ids',
        errText,
        'warning',
        'delegation_list_ids'
      );
      return emptyRes(undefined, errText);
    }

    const delgsByPool = new Map<string, Array<{ delegationId: string; balanceAtoms: bigint }>>();
    for (const item of liveDelgsRpc.result) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      const dPool = String(d.pool_id || d.poolId || '').trim();
      const dId = String(d.delegation_id || d.delegationId || '').trim();
      if (
        !validateMintlayerAddress(dPool, ['mpool']).valid ||
        !validateMintlayerAddress(dId, ['mdelg']).valid
      ) {
        continue;
      }
      const balObj = d.balance as { decimal?: string } | undefined;
      const rawBal =
        balObj?.decimal ??
        (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
      const list = delgsByPool.get(dPool) ?? [];
      list.push({ delegationId: dId, balanceAtoms: mlToAtomsFloor(rawBal) });
      delgsByPool.set(dPool, list);
    }

    // Authoritative local node pool balances from staking_list_pools prevent stale external-indexer
    // caches from triggering double-trims immediately after a prior withdrawal confirms on-chain.
    const livePoolInfoByPool = new Map<
      string,
      { stakerAtoms: bigint; totalBalanceAtoms: bigint }
    >();
    if (livePoolsRpc.ok && Array.isArray(livePoolsRpc.result)) {
      for (const item of livePoolsRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const p = item as Record<string, unknown>;
        const pId = String(p.pool_id || p.poolId || '').trim();
        if (!validateMintlayerAddress(pId, ['mpool']).valid) continue;
        const stakerAtoms =
          parseDecimalToAtoms(p.staker_balance) ?? parseDecimalToAtoms(p.pledge);
        const totalBalanceAtoms = parseDecimalToAtoms(p.balance);
        if (
          stakerAtoms !== null &&
          totalBalanceAtoms !== null &&
          totalBalanceAtoms > 0n
        ) {
          livePoolInfoByPool.set(pId, { stakerAtoms, totalBalanceAtoms });
        }
      }
    }

    const trimmedPools: Array<{
      poolId: string;
      poolLabel: string;
      amountMl: number;
      rpcMethod: 'delegation_withdraw' | 'staking_sweep_delegation';
      txId: string | null;
    }> = [];
    const deferredDueToTickCapPoolIds: string[] = [];
    const confirmedUnrescuableRescuePoolIds: string[] = [];
    let totalTrimmedAtoms = 0n;
    const minGasUtxoAtoms = mlToAtomsFloor(AUTO_TRIM_MIN_GAS_UTXO_ML);

    for (let idx = 0; idx < candidates.length; idx += 1) {
      const { pool, isRescue } = candidates[idx];
      if (trimmedPools.length >= AUTOPILOT_MAX_TRIMS_PER_TICK) {
        for (let rem = idx; rem < candidates.length; rem += 1) {
          if (candidates[rem].isRescue) {
            deferredDueToTickCapPoolIds.push(candidates[rem].pool.id);
          }
        }
        break;
      }
      if (!isStillArmed()) break;
      const loopNowMs = Date.now();
      if (!state.pools.includes(pool) || !isPoolEligible(pool, loopNowMs)) continue;

      const matchingDelgs = delgsByPool.get(pool.poolAddress) ?? [];
      const totalLiveOwnAtoms = matchingDelgs.reduce((sum, d) => sum + d.balanceAtoms, 0n);
      const livePoolInfo = livePoolInfoByPool.get(pool.poolAddress);
      const livePoolTotalStakeAtoms =
        livePoolInfo &&
        livePoolInfo.totalBalanceAtoms > livePoolInfo.stakerAtoms &&
        livePoolInfo.totalBalanceAtoms >= livePoolInfo.stakerAtoms + totalLiveOwnAtoms
          ? livePoolInfo.totalBalanceAtoms
          : null;
      const livePoolConfirmedBelowOversat =
        livePoolTotalStakeAtoms !== null &&
        computePoolSaturationPercent(atomsToMlNumberFloor(livePoolTotalStakeAtoms, 6)) <
          pool.oversaturationThresholdPct;

      const preferredId = pool.selfDelegation.delegationId;
      const chosenDelg =
        matchingDelgs.find((d) => d.delegationId === preferredId && d.balanceAtoms >= ATOMS_PER_ML) ??
        matchingDelgs
          .filter((d) => d.balanceAtoms >= ATOMS_PER_ML)
          .sort((a, b) =>
            b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
          )[0] ??
        matchingDelgs.find((d) => d.delegationId === preferredId && d.balanceAtoms > 0n) ??
        matchingDelgs.find((d) => d.balanceAtoms > 0n);
      if (!chosenDelg || chosenDelg.balanceAtoms < ATOMS_PER_ML) {
        if (isRescue && !livePoolConfirmedBelowOversat) {
          confirmedUnrescuableRescuePoolIds.push(pool.id);
        }
        continue;
      }

      const cachedPrimaryAtoms =
        mlToAtomsFloor(pool.selfDelegation.stakedMl) +
        mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
      const cachedSecondaryAtoms = mlToAtomsFloor(Math.max(0, pool.secondarySelfDelegationMl || 0));
      const cachedDelgAtoms =
        chosenDelg.delegationId === preferredId || cachedSecondaryAtoms > 0n
          ? cachedPrimaryAtoms + cachedSecondaryAtoms
          : undefined;

      const plan = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: pool.totalStakeMl,
        livePoolTotalStakeAtoms,
        liveDelegationAtoms: chosenDelg.balanceAtoms,
        totalLiveOwnDelegationAtoms: totalLiveOwnAtoms,
        cachedDelegationAtoms: cachedDelgAtoms,
        targetSaturationPct: rs.autoFillTargetSaturationPct,
        oversaturationThresholdPct: pool.oversaturationThresholdPct,
        autoTrimThresholdMl: isRescue ? AUTO_TRIM_MIN_THRESHOLD_ML : rs.autoTrimThresholdMl,
        allowMinUnitRescue: isRescue,
      });
      if (!plan.shouldTrim) {
        if (
          isRescue &&
          !livePoolConfirmedBelowOversat &&
          (plan.skipReason === 'no_self_delegation' || plan.skipReason === 'below_min_unit')
        ) {
          confirmedUnrescuableRescuePoolIds.push(pool.id);
        }
        continue;
      }

      if (trimmedPools.length > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, AUTOPILOT_TRIM_PACING_MS));
        if (!isStillArmed()) break;
        if (!plan.useFullSweep) {
          // Re-probe confirmed spendable gas UTXOs before dispatching a subsequent partial trim
          // in the same tick so a single-UTXO wallet defers cleanly instead of failing RPC.
          await this.host.probeLiveDaemonWallet();
          if (!isStillArmed()) break;
          if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
            break;
          }
        }
        if (!state.pools.includes(pool) || !isPoolEligible(pool, Date.now())) continue;
      }

      if (!plan.useFullSweep) {
        const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
        const spendableAtoms =
          confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
        if (spendableAtoms < minGasUtxoAtoms) {
          if (loopNowMs - this.lastAutoTrimLowGasLogAtMs >= 300_000) {
            this.lastAutoTrimLowGasLogAtMs = loopNowMs;
            this.host.appendLog(
              'rpc',
              `Auto-Trim deferred for ${pool.label} — low PC Staging Wallet gas UTXO`,
              `Partial delegation_withdraw needs at least ${AUTO_TRIM_MIN_GAS_UTXO_ML} ML confirmed spendable in PC Staging Wallet for tx fees (currently ${atomsToFixedDecimal(spendableAtoms, 6)} ML).`,
              'warning',
              'delegation_withdraw',
              pool.id
            );
          }
          continue;
        }
      }

      const delegationId = chosenDelg.delegationId;
      const liveDelgAtoms = chosenDelg.balanceAtoms;
      const switchedSlot = Boolean(preferredId) && delegationId !== preferredId;
      const mergedAllDelegationIds = Array.from(
        new Set([...(pool.allDelegationIds || []), ...matchingDelgs.map((d) => d.delegationId)])
      );
      const secondaryLiveAtoms =
        totalLiveOwnAtoms > liveDelgAtoms ? totalLiveOwnAtoms - liveDelgAtoms : 0n;
      const secondaryLiveMl =
        secondaryLiveAtoms > 0n ? atomsToMlNumberFloor(secondaryLiveAtoms, 6) : 0;
      const liveExternalAtoms =
        livePoolTotalStakeAtoms !== null && livePoolInfo
          ? livePoolTotalStakeAtoms > livePoolInfo.stakerAtoms + totalLiveOwnAtoms
            ? livePoolTotalStakeAtoms - (livePoolInfo.stakerAtoms + totalLiveOwnAtoms)
            : 0n
          : null;

      // Rewards-first accounting: accrued delegation rewards realize first, then self-delegation principal.
      // When switching to a different delegation slot (mdelg1...), NEVER reuse the old slot's stakedMl
      // baseline or sibling principal would be misclassified as taxable pendingRewardsMl!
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
      const withdrawnRewardsAtoms =
        plan.trimAtoms < preRewardsAtoms ? plan.trimAtoms : preRewardsAtoms;
      const withdrawnPrincipalAtoms = plan.trimAtoms - withdrawnRewardsAtoms;
      const postStakedAtoms =
        preStakedAtoms > withdrawnPrincipalAtoms ? preStakedAtoms - withdrawnPrincipalAtoms : 0n;
      const postRewardsAtoms =
        preRewardsAtoms > withdrawnRewardsAtoms ? preRewardsAtoms - withdrawnRewardsAtoms : 0n;

      const trimMl = plan.trimMl;
      const withdrawnRewardsMl = atomsToMlNumberFloor(withdrawnRewardsAtoms, 6);
      const withdrawnPrincipalMl = atomsToMlNumberFloor(withdrawnPrincipalAtoms, 6);
      const preBalanceMl = atomsToMlNumberFloor(liveDelgAtoms, 6);
      const preStakedMl = atomsToMlNumberFloor(preStakedAtoms, 6);
      const preRewardsMl = atomsToMlNumberFloor(preRewardsAtoms, 6);
      const trimDecimal = atomsToFixedDecimal(plan.trimAtoms, 6);
      const rpcMethod: 'delegation_withdraw' | 'staking_sweep_delegation' = plan.useFullSweep
        ? 'staking_sweep_delegation'
        : 'delegation_withdraw';

      const rpc =
        rpcMethod === 'staking_sweep_delegation'
          ? await this.host.callLocalMintlayerRpc('wallet', 'staking_sweep_delegation', {
              account: 0,
              destination_address: destAddress,
              delegation_id: delegationId,
              options: {},
            })
          : await this.host.callLocalMintlayerRpc('wallet', 'delegation_withdraw', {
              account: 0,
              address: destAddress,
              amount: { decimal: trimDecimal },
              delegation_id: delegationId,
              options: {},
            });

      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return {
          ok: true,
          trimmedCount: trimmedPools.length,
          totalTrimmedMl: atomsToMlNumberFloor(totalTrimmedAtoms, 6),
          trimmedPools,
          deferredDueToTickCapPoolIds,
          confirmedUnrescuableRescuePoolIds: [],
          skippedReason: 'mode_changed',
        };
      }

      if (!rpc.ok) {
        const errText = rpc.error || `Local wallet-rpc-daemon rejected ${rpcMethod}.`;
        if (/locked|decrypt|passphrase/i.test(errText)) {
          this.host.setWalletLockState('locked');
          lw.encryptionEnabled = true;
          this.host.appendLog(
            'rpc',
            `Auto-Trim paused for ${pool.label} — hot wallet locked`,
            errText,
            'warning',
            rpcMethod,
            pool.id
          );
          break;
        }
        if (isAmbiguousMintlayerRpcResult(rpc)) {
          const timeoutIso = new Date().toISOString();
          pool.selfDelegation.delegationId = delegationId;
          pool.allDelegationIds = mergedAllDelegationIds;
          pool.secondarySelfDelegationMl = secondaryLiveMl;
          if (liveExternalAtoms !== null) {
            pool.externalDelegatedMl = atomsToMlNumberFloor(liveExternalAtoms, 2);
          }
          if (switchedSlot || !preferredId) {
            pool.selfDelegation.stakedMl = preStakedMl;
            pool.selfDelegation.pendingRewardsMl = preRewardsMl;
            pool.selfDelegation.enabled = liveDelgAtoms > 0n;
          }
          pool.selfDelegation.pendingUnstakeTxId = `ambiguous-unstake-${Date.now()}`;
          pool.selfDelegation.pendingUnstakeKind = 'active_unstake';
          pool.selfDelegation.pendingUnstakeAmountMl = trimMl;
          pool.selfDelegation.pendingUnstakePreBalanceMl = preBalanceMl;
          pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
          pool.selfDelegation.pendingUnstakePreRewardsMl = preRewardsMl;
          pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = 0;
          pool.selfDelegation.pendingUnstakeCountedAsSwept = false;
          pool.selfDelegation.pendingUnstakeDestination = destAddress;
          pool.selfDelegation.pendingUnstakeStartedAt = timeoutIso;
          pool.selfDelegation.pendingUnstakeDelegationId = delegationId;
          pool.selfDelegation.pendingUnstakeAmbiguousTimeout = true;
          pool.selfDelegation.pendingUnstakeIsAutoTrim = true;
          this.host.recalcPoolMetrics(pool);
          this.host.persistMainnetPoolsSafe(epoch);
          const trimTxNote = rpc.ambiguousTxId
            ? ` Check tx ${rpc.ambiguousTxId} before retrying.`
            : '';
          this.host.appendLog(
            'rpc',
            `Auto-Trim ${rpcMethod} timed out on ${pool.label} — 10m hold-off enabled`,
            `${errText}${trimTxNote} Monitoring live delegation balance before allowing another trim to prevent double-unstaking.`,
            'warning',
            rpcMethod,
            pool.id
          );
          continue;
        }
        this.host.appendLog(
          'rpc',
          `Auto-Trim ${rpcMethod} failed for ${pool.label}`,
          errText,
          'warning',
          rpcMethod,
          pool.id
        );
        continue;
      }

      // Commit pending unstake state & persist synchronously BEFORE async fee lookup so
      // concurrent readers/ticks immediately see pendingUnstakeTxId with zero race window.
      const now = new Date().toISOString();
      const realTxId = String(
        (rpc.result as Record<string, unknown> | undefined)?.tx_id || ''
      ).trim();
      const pendingUnstakeLockId = realTxId || `pending-unstake-${Date.now()}`;

      pool.selfDelegation.delegationId = delegationId;
      pool.allDelegationIds = mergedAllDelegationIds;
      pool.secondarySelfDelegationMl = secondaryLiveMl;
      if (liveExternalAtoms !== null) {
        pool.externalDelegatedMl = atomsToMlNumberFloor(liveExternalAtoms, 2);
      }
      pool.selfDelegation.stakedMl = atomsToMlNumberFloor(postStakedAtoms, 6);
      pool.selfDelegation.pendingRewardsMl = atomsToMlNumberFloor(postRewardsAtoms, 6);
      pool.selfDelegation.enabled = postStakedAtoms > 0n || postRewardsAtoms > 0n;
      if (withdrawnRewardsAtoms > 0n) {
        pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
          mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + withdrawnRewardsAtoms,
          6
        );
        pool.selfDelegation.lastHarvestAt = now;
      }
      pool.selfDelegation.pendingUnstakeTxId = pendingUnstakeLockId;
      pool.selfDelegation.pendingUnstakeKind = 'active_unstake';
      pool.selfDelegation.pendingUnstakeAmountMl = trimMl;
      pool.selfDelegation.pendingUnstakePreBalanceMl = preBalanceMl;
      pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
      pool.selfDelegation.pendingUnstakePreRewardsMl = preRewardsMl;
      pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = withdrawnRewardsMl;
      pool.selfDelegation.pendingUnstakeCountedAsSwept = false;
      pool.selfDelegation.pendingUnstakeDestination = destAddress;
      pool.selfDelegation.pendingUnstakeStartedAt = now;
      pool.selfDelegation.pendingUnstakeDelegationId = delegationId;
      pool.selfDelegation.pendingUnstakeAmbiguousTimeout = false;
      pool.selfDelegation.pendingUnstakeIsAutoTrim = true;

      this.host.deleteIndexerCacheEntry(pool.poolAddress);
      this.host.recalcPoolMetrics(pool);

      if (
        pool.state === 'OVERSATURATED_HOLD' &&
        pool.saturationPct < pool.oversaturationThresholdPct
      ) {
        pool.state = 'STAKING_ACTIVE';
        pool.oversaturatedSinceWallMs = null;
        pool.oversaturationDeadlineMs = null;
        pool.holdRemainingSeconds = null;
        this.lastHoldDecommDeferLogAtByPool.delete(pool.id);
        this.host.appendLog(
          'oversaturation',
          `${pool.label} returned below ${pool.oversaturationThresholdPct}% after Auto-Trim — hold timer cleared`,
          `Post-trim saturation is ${formatSaturationPct(pool.saturationPct)}. Pool remains active and pinned at cap.`,
          'success',
          undefined,
          pool.id
        );
      }

      totalTrimmedAtoms += plan.trimAtoms;
      rs.autoTrimTotalTrimmedMl = atomsToMlNumberFloor(
        mlToAtomsFloor(rs.autoTrimTotalTrimmedMl) + plan.trimAtoms,
        6
      );
      rs.autoTrimLastTrimmedAt = now;
      this.host.persistMainnetPoolsSafe(epoch);
      this.host.persistLocalUserProfile?.();

      this.host.recordDelegationUnbondingLock?.({
        kind: 'delegation_unstake',
        poolId: pool.poolAddress || pool.id,
        poolLabel: pool.label,
        delegationId,
        amountMl: trimMl,
        destinationAddress: destAddress,
        txHash: realTxId || pendingUnstakeLockId,
        pendingMempool: true,
      });

      const actualFeeMl = await this.host.resolveActualMainnetTxFeeMl(rpc.result, realTxId);

      if (withdrawnRewardsMl > 0) {
        this.host.recordTaxEvent(
          'reward_harvest',
          pool.label,
          withdrawnRewardsMl,
          actualFeeMl,
          destAddress,
          `Live Mainnet Autopilot Auto-Trim accrued rewards above ${rs.autoFillTargetSaturationPct}% cap (~${plan.capMl.toLocaleString()} ML) to PC Staging Wallet (${delegationId})`,
          realTxId
        );
      }
      if (withdrawnPrincipalMl > 0) {
        this.host.recordTaxEvent(
          'delegation_unstake',
          pool.label,
          withdrawnPrincipalMl,
          withdrawnRewardsMl > 0 ? 0 : actualFeeMl,
          destAddress,
          `Live Mainnet Autopilot Auto-Trim excess self-delegation above ${rs.autoFillTargetSaturationPct}% cap (~${plan.capMl.toLocaleString()} ML) to PC Staging Wallet (${delegationId})`,
          realTxId
        );
      }

      this.host.appendLog(
        'harvest',
        `Auto-Trim unstaked ${trimMl.toLocaleString()} ML excess self-delegation from ${pool.label} (${formatSaturationPct(pool.saturationPct)} sat.)`,
        `Dispatched ${rpcMethod} (${delegationId}) -> PC Staging Wallet ${destAddress}${realTxId ? ` (tx ${realTxId})` : ''}. Pool remains active at target cap (~${plan.capMl.toLocaleString()} ML); 7,200-block (~10-day) maturity lock queued.`,
        'success',
        rpcMethod,
        pool.id
      );

      trimmedPools.push({
        poolId: pool.id,
        poolLabel: pool.label,
        amountMl: trimMl,
        rpcMethod,
        txId: realTxId || null,
      });

      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return {
          ok: true,
          trimmedCount: trimmedPools.length,
          totalTrimmedMl: atomsToMlNumberFloor(totalTrimmedAtoms, 6),
          trimmedPools,
          deferredDueToTickCapPoolIds,
          confirmedUnrescuableRescuePoolIds: [],
          skippedReason: 'mode_changed',
        };
      }
    }

    if (trimmedPools.length > 0 && state.mode === 'mainnet' && this.host.getModeEpoch() === epoch) {
      await this.host.probeLiveDaemonWallet();
    }

    return {
      ok: true,
      trimmedCount: trimmedPools.length,
      totalTrimmedMl: atomsToMlNumberFloor(totalTrimmedAtoms, 6),
      trimmedPools,
      deferredDueToTickCapPoolIds,
      confirmedUnrescuableRescuePoolIds,
    };
  }

  public async stepMainnetAutopilot(): Promise<void> {
    const state = this.host.getState();
    if (state.mode !== 'mainnet' || this.mainnetTickInFlight) return;
    const epoch = this.host.getModeEpoch();
    this.mainnetTickInFlight = true;
    try {
      const nowMs = Date.now();
      this.lastMainnetAutopilotWallMs = nowMs;

      const syncRes = await this.host.syncLiveMainnetFromWalletRpc(true);
      if (!syncRes.ok || state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;

      await this.host.withMainnetTxLock(async () => {
        if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
        const tickNowMs = Date.now();

        // 1. Live Mainnet Oversaturation Hold Timer Countdown (computed from persisted wall-clock deadline;
        // requires fresh confirmed saturation data before auto-decommissioning)
        const autoTrimArmed =
          state.autopilotEnabled &&
          state.rewardStrategy.autoTrimExcessSelfDelegationEnabled &&
          state.rewardStrategy.mode !== 'sweep_to_wallet';
        const walletUnlocked =
          state.liveDaemonWallet.walletOpen &&
          this.host.getWalletLockState() === 'unlocked' &&
          !state.liveDaemonWallet.walletLocked;
        const delegationsVerifiedThisTick = syncRes.delegationsRpcOk !== false;
        const deferredAutoTrimRescueDecommPools: StakingPool[] = [];
        for (const pool of state.pools) {
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
          if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
          this.host.recalcPoolMetrics(pool);
          const hasFreshSaturation =
            pool.lastSaturationConfirmedAtMs != null &&
            tickNowMs - pool.lastSaturationConfirmedAtMs <= 300_000;
          const isOver = pool.saturationPct >= pool.oversaturationThresholdPct;

          if (isOver) {
            if (pool.state === 'STAKING_ACTIVE') {
              if (!hasFreshSaturation) continue;
              // M12: Preserve any existing oversaturatedSinceWallMs / oversaturationDeadlineMs across pauses
              const existingSince = pool.oversaturatedSinceWallMs ?? tickNowMs;
              const existingDeadline =
                pool.holdPolicy.type === 'days'
                  ? (pool.oversaturationDeadlineMs ?? existingSince + pool.holdPolicy.days * 86_400_000)
                  : null;
              pool.state = 'OVERSATURATED_HOLD';
              pool.oversaturatedSinceWallMs = existingSince;
              pool.oversaturationDeadlineMs = existingDeadline;
              pool.holdRemainingSeconds =
                existingDeadline !== null
                  ? Math.max(0, Math.round((existingDeadline - tickNowMs) / 1000))
                  : null;
              this.host.appendLog(
                'oversaturation',
                `${pool.label} crossed ${pool.oversaturationThresholdPct}% oversaturation (${formatSaturationPct(pool.saturationPct)}) on Live Mainnet`,
                pool.holdPolicy.type === 'indefinite'
                  ? `Hold policy is Indefinite — pool stays online while tracking ${formatDilutionPct(pool.yieldDilutionPct) ?? '0.0%'} yield dilution.`
                  : `Started real-time ${pool.holdPolicy.days}-day oversaturation hold countdown before triggering Cold Decommission request.`,
                'warning',
                undefined,
                pool.id
              );
            } else if (pool.state === 'OVERSATURATED_HOLD' && pool.holdPolicy.type === 'days') {
              const deadlineMs =
                pool.oversaturationDeadlineMs ??
                (pool.oversaturatedSinceWallMs ?? tickNowMs) + pool.holdPolicy.days * 86_400_000;
              pool.oversaturationDeadlineMs = deadlineMs;
              pool.holdRemainingSeconds = Math.max(0, Math.round((deadlineMs - tickNowMs) / 1000));
              if (pool.holdRemainingSeconds <= 0 && state.autopilotEnabled) {
                const hasInFlightUnstake = Boolean(
                  pool.selfDelegation.pendingUnstakeTxId &&
                    pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep'
                );
                const ambiguousHarvestHoldoffSec = this.getAmbiguousHarvestHoldoffRemainingSec(
                  pool.poolAddress,
                  tickNowMs
                );
                const ambiguousDecommHoldoffSec =
                  this.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress, tickNowMs);
                const hasInFlightHarvest =
                  Boolean(pool.selfDelegation.pendingHarvestTxId) ||
                  ambiguousHarvestHoldoffSec !== null ||
                  ambiguousDecommHoldoffSec !== null;
                const pendingStakeRec = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
                const hasInFlightSelfStake =
                  (pool.pendingSelfDelegationTargetMl ?? 0) > 0 ||
                  Boolean(
                    pendingStakeRec &&
                      (!pendingStakeRec.ambiguousTimeout ||
                        tickNowMs - pendingStakeRec.dispatchedAtMs <
                          AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS)
                  ) ||
                  this.hasPendingDelegationCreateTimeout(pool.poolAddress, tickNowMs);
                const hasPotentialSelfDelegation =
                  pool.selfDelegation.stakedMl > 0 ||
                  pool.selfDelegation.pendingRewardsMl > 0 ||
                  (pool.secondarySelfDelegationMl ?? 0) > 0 ||
                  Boolean(pool.selfDelegation.delegationId) ||
                  (pool.allDelegationIds?.length ?? 0) > 0;

                if (!hasFreshSaturation) {
                  this.host.appendLog(
                    'oversaturation',
                    `Deferred auto-decommission on ${pool.label} — saturation data stale`,
                    'Waiting for fresh confirmed on-chain/indexer saturation balance before auto-decommissioning.',
                    'warning',
                    undefined,
                    pool.id
                  );
                } else if (hasInFlightUnstake || hasInFlightHarvest) {
                  const lastLogMs = this.lastHoldDecommDeferLogAtByPool.get(pool.id) ?? 0;
                  if (tickNowMs - lastLogMs >= 300_000) {
                    this.lastHoldDecommDeferLogAtByPool.set(pool.id, tickNowMs);
                    const isAmbiguousDecomm = ambiguousDecommHoldoffSec !== null;
                    const isAmbiguousHoldoffOnly =
                      !isAmbiguousDecomm &&
                      ambiguousHarvestHoldoffSec !== null &&
                      !hasInFlightUnstake &&
                      !pool.selfDelegation.pendingHarvestTxId;
                    this.host.appendLog(
                      'oversaturation',
                      isAmbiguousDecomm
                        ? `Deferred auto-decommission on ${pool.label} — Core v1.5.3 decommission hold-off active`
                        : isAmbiguousHoldoffOnly
                          ? `Deferred auto-decommission on ${pool.label} — Core v1.5.3 harvest hold-off active`
                          : `Deferred auto-decommission on ${pool.label} — self-delegation withdrawal confirming`,
                      isAmbiguousDecomm
                        ? `Waiting for the unknown-outcome staking_decommission_pool hold-off (${ambiguousDecommHoldoffSec}s remaining) to settle before retrying decommission.`
                        : isAmbiguousHoldoffOnly
                          ? `Waiting for the unknown-outcome delegation_withdraw hold-off (${ambiguousHarvestHoldoffSec}s remaining) to settle before evaluating Cold Decommission.`
                          : 'Waiting for the in-flight self-delegation unstake/harvest transaction to confirm or reconcile before evaluating Cold Decommission.',
                      'info',
                      undefined,
                      pool.id
                    );
                  }
                } else if (autoTrimArmed && walletUnlocked && !hasInFlightSelfStake) {
                  // Always let Step 2b verify live delegation_list_ids before Cold Decommission
                  // when Auto-Trim is armed and wallet is unlocked — protects against transient
                  // sync delegation_list_ids errors or externally created Account 0 delegations
                  // while still decommissioning genuinely 0-self-delegation pools on the same tick.
                  deferredAutoTrimRescueDecommPools.push(pool);
                } else if (
                  autoTrimArmed &&
                  (hasPotentialSelfDelegation || hasInFlightSelfStake || !delegationsVerifiedThisTick)
                ) {
                  const lastLogMs = this.lastHoldDecommDeferLogAtByPool.get(pool.id) ?? 0;
                  if (tickNowMs - lastLogMs >= 300_000) {
                    this.lastHoldDecommDeferLogAtByPool.set(pool.id, tickNowMs);
                    this.host.appendLog(
                      'oversaturation',
                      `Deferred auto-decommission on ${pool.label} — awaiting Auto-Trim rescue`,
                      !walletUnlocked
                        ? 'Auto-Trim Excess Self-Delegation is armed — unlock the PC hot wallet so Auto-Trim can verify and rescue excess self-delegation before Cold Decommission.'
                        : hasInFlightSelfStake
                          ? 'Waiting for in-flight self-delegation activity to settle so Auto-Trim can verify live balances before evaluating Cold Decommission.'
                          : 'Waiting for live delegation_list_ids verification before evaluating Cold Decommission.',
                      'info',
                      undefined,
                      pool.id
                    );
                  }
                } else {
                  await this.host.initiateDecommissionUnlocked(
                    pool,
                    `Live Mainnet oversaturation hold timer (${pool.holdPolicy.days}d) expired at ${formatSaturationPct(pool.saturationPct)} saturation.`
                  );
                  if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
                }
              }
            }
          } else if (pool.state === 'OVERSATURATED_HOLD') {
            pool.state = 'STAKING_ACTIVE';
            pool.oversaturatedSinceWallMs = null;
            pool.oversaturationDeadlineMs = null;
            pool.holdRemainingSeconds = null;
            this.lastHoldDecommDeferLogAtByPool.delete(pool.id);
            this.host.appendLog(
              'oversaturation',
              `${pool.label} dropped below ${pool.oversaturationThresholdPct}% — hold timer auto-reset`,
              `Current saturation is ${formatSaturationPct(pool.saturationPct)}. Resumed normal active staking.`,
              'success',
              undefined,
              pool.id
            );
          }
        }

        if (!state.autopilotEnabled) {
          this.host.persistMainnetPoolsSafe(epoch);
          this.host.recomputeDerivedState();
          return;
        }

        const lw = state.liveDaemonWallet;
        if (!lw.walletOpen || this.host.getWalletLockState() !== 'unlocked' || lw.walletLocked) {
          this.host.persistMainnetPoolsSafe(epoch);
          this.host.recomputeDerivedState();
          return;
        }

        const rs = state.rewardStrategy;
        const isAccumulatingMode =
          rs.mode === 'hold_and_accumulate' || rs.mode === 'auto_fill_pools';
        const activeHarvestTriggerMl = isAccumulatingMode
          ? rs.harvestThresholdMl
          : rs.sweepThresholdMl;
        const activeHarvestTriggerAtoms = mlToAtomsFloor(activeHarvestTriggerMl);
        let autoFillHarvestStatus =
          rs.mode === 'auto_fill_pools' ? this.evaluateAutoFillStatus() : null;
        let autoFillHarvestSelection = rs.autoFillPoolSelection;
        let autoFillHarvestTargetId = rs.autoFillTargetPoolId;
        let autoFillHarvestTargetSatPct = rs.autoFillTargetSaturationPct;

        // 2. Autonomous Self-Delegation Reward Harvest on Live Mainnet (floor-truncated BigInt atoms; staggered)
        const harvestNowMs = Date.now();
        let harvestsDispatchedThisTick = 0;
        for (const pool of state.pools) {
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
          if (harvestsDispatchedThisTick >= AUTOPILOT_MAX_HARVESTS_PER_TICK) break;
          if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
          if (!pool.selfDelegation.enabled || !pool.selfDelegation.delegationId) continue;
          if (!validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']).valid) {
            continue;
          }
          if (
            pool.selfDelegation.pendingHarvestTxId ||
            (pool.selfDelegation.pendingUnstakeTxId &&
              pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep')
          ) {
            continue;
          }
          if (
            this.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress, harvestNowMs) !== null ||
            this.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress, harvestNowMs) !== null
          ) {
            continue;
          }
          const pendingStake = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
          if (
            pendingStake &&
            (!pendingStake.ambiguousTimeout ||
              harvestNowMs - pendingStake.dispatchedAtMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS)
          ) {
            continue;
          }
          const fullPendingAtoms = mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
          if (fullPendingAtoms < activeHarvestTriggerAtoms) continue;
          let harvestAtoms = fullPendingAtoms;
          if (rs.mode === 'auto_fill_pools') {
            if (
              !autoFillHarvestStatus ||
              rs.autoFillPoolSelection !== autoFillHarvestSelection ||
              rs.autoFillTargetPoolId !== autoFillHarvestTargetId ||
              rs.autoFillTargetSaturationPct !== autoFillHarvestTargetSatPct
            ) {
              autoFillHarvestStatus = this.evaluateAutoFillStatus();
              autoFillHarvestSelection = rs.autoFillPoolSelection;
              autoFillHarvestTargetId = rs.autoFillTargetPoolId;
              autoFillHarvestTargetSatPct = rs.autoFillTargetSaturationPct;
            }
            harvestAtoms = this.computeAutoHarvestableAtoms(pool, autoFillHarvestStatus);
            if (harvestAtoms < activeHarvestTriggerAtoms) {
              continue;
            }
          }
          // Guard against double-harvesting while a recent delegation_withdraw is still confirming in mempool (~120s/block)
          const lastHarvestMs = pool.selfDelegation.lastHarvestAt
            ? Date.parse(pool.selfDelegation.lastHarvestAt)
            : 0;
          if (
            Number.isFinite(lastHarvestMs) &&
            lastHarvestMs > 0 &&
            harvestNowMs - lastHarvestMs < 300_000
          ) {
            continue;
          }

          const harvestDecimalStr = atomsToFixedDecimal(harvestAtoms, 6);
          const flooredHarvestAtoms = mlToAtomsFloor(harvestDecimalStr);
          const harvestAmt = Number(harvestDecimalStr);
          if (flooredHarvestAtoms <= 0n || !Number.isFinite(harvestAmt) || harvestAmt <= 0) continue;
          let destAddress = '';
          if (isAccumulatingMode) {
            // M10: Strictly harvest to the local PC Staging Wallet in Hold & Accumulate / Auto-Fill mode;
            // NEVER silently fall back to mainWalletDepositAddress while logging "to PC Staging Wallet".
            destAddress = (lw.primaryDepositAddress || '').trim();
            if (!destAddress) {
              const ownerRes = await this.host.ensureDaemonDelegationOwnerAddress();
              if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
              destAddress = (ownerRes.address || '').trim();
            }
          } else {
            destAddress = state.vault.mainWalletDepositAddress.trim();
          }
          if (!destAddress || !validateMintlayerAddress(destAddress, ['mtc']).valid) continue;

          if (harvestsDispatchedThisTick > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, AUTOPILOT_HARVEST_PACING_MS));
            if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
          }

          const preBalMl = atomsToMlNumberFloor(
            mlToAtomsFloor(pool.selfDelegation.stakedMl) + fullPendingAtoms,
            6
          );
          const withdrawRpc = await this.host.callLocalMintlayerRpc(
            'wallet',
            'delegation_withdraw',
            {
              account: 0,
              address: destAddress,
              amount: { decimal: harvestDecimalStr },
              delegation_id: pool.selfDelegation.delegationId,
              options: {},
            }
          );
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
          if (withdrawRpc.ok) {
            harvestsDispatchedThisTick += 1;
            const realTxId = String(
              (withdrawRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
            ).trim();
            const pendingHarvestLockId = realTxId || `pending-harvest-${Date.now()}`;
            pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
              mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + flooredHarvestAtoms,
              6
            );
            const remainingPendingAtoms =
              fullPendingAtoms > flooredHarvestAtoms ? fullPendingAtoms - flooredHarvestAtoms : 0n;
            pool.selfDelegation.pendingRewardsMl = atomsToMlNumberFloor(remainingPendingAtoms, 6);
            pool.selfDelegation.lastHarvestAt = new Date().toISOString();
            pool.selfDelegation.pendingHarvestTxId = pendingHarvestLockId;
            pool.selfDelegation.preHarvestBalanceMl = preBalMl;
            pool.selfDelegation.pendingHarvestAmountMl = harvestAmt;
            pool.selfDelegation.pendingHarvestCountedAsSwept = !isAccumulatingMode;
            this.host.deleteIndexerCacheEntry(pool.poolAddress);
            this.host.recalcPoolMetrics(pool);
            if (!isAccumulatingMode) {
              rs.totalSweptToMainWalletMl = atomsToMlNumberFloor(
                mlToAtomsFloor(rs.totalSweptToMainWalletMl) + flooredHarvestAtoms,
                6
              );
            }
            this.host.persistMainnetPoolsSafe(epoch);
            this.host.recordDelegationUnbondingLock?.({
              kind: 'delegation_harvest',
              poolId: pool.poolAddress || pool.id,
              poolLabel: pool.label,
              delegationId: pool.selfDelegation.delegationId,
              amountMl: harvestAmt,
              destinationAddress: destAddress,
              txHash: realTxId || pendingHarvestLockId,
              pendingMempool: true,
            });
            this.host.recordTaxEvent(
              'reward_harvest',
              pool.label,
              harvestAmt,
              await this.host.resolveActualMainnetTxFeeMl(withdrawRpc.result, realTxId),
              destAddress,
              rs.mode === 'auto_fill_pools'
                ? 'Live Mainnet Autopilot harvest to PC Staging Wallet (Auto-Fill Existing Pools)'
                : rs.mode === 'hold_and_accumulate'
                  ? 'Live Mainnet Autopilot harvest to PC Staging Wallet'
                  : 'Live Mainnet Autopilot reward sweep to Mintlayer AIO Main Wallet',
              realTxId
            );
            this.host.appendLog(
              'harvest',
              `Live Mainnet Autopilot harvested ${harvestAmt.toFixed(2)} ML from ${pool.label}`,
              `Dispatched delegation_withdraw (${pool.selfDelegation.delegationId}) -> ${destAddress}.`,
              'success',
              'delegation_withdraw',
              pool.id
            );
          } else {
            const errText =
              withdrawRpc.error || 'Local wallet-rpc-daemon rejected delegation_withdraw.';
            if (isAmbiguousMintlayerRpcResult(withdrawRpc)) {
              this.recordAmbiguousHarvestHoldoff(pool.poolAddress);
              const txNote = withdrawRpc.ambiguousTxId
                ? ` Check tx ${withdrawRpc.ambiguousTxId} before retrying.`
                : '';
              this.host.appendLog(
                'rpc',
                `Live Mainnet Autopilot harvest outcome unknown for ${pool.label} — 10m hold-off enabled`,
                `${errText}${txNote} Holding retries for 10 minutes to prevent duplicate reward withdrawals.`,
                'warning',
                'delegation_withdraw',
                pool.id
              );
            } else {
              this.host.appendLog(
                'rpc',
                `Live Mainnet Autopilot harvest failed for ${pool.label}`,
                errText,
                'warning',
                'delegation_withdraw',
                pool.id
              );
            }
            if (/locked|decrypt|passphrase/i.test(errText)) {
              this.host.setWalletLockState('locked');
              lw.encryptionEnabled = true;
              break;
            }
          }
        }

        if (harvestsDispatchedThisTick > 0) {
          this.lastHarvestBatchDispatched = harvestsDispatchedThisTick;
          this.lastHarvestBatchRunAt = new Date().toISOString();
        }

        // 2b. Autonomous Excess Self-Delegation Auto-Trim (opt-in): withdraw self-delegation
        //     above target saturation cap -> PC Staging Wallet, keeping pools active and pinned at cap.
        const rescuePoolIds = new Set(deferredAutoTrimRescueDecommPools.map((p) => p.id));
        const autoTrimRes = await this.autoTrimExcessSelfDelegationUnlocked({ rescuePoolIds });
        if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;

        // Only fall through to Cold Decommission when Auto-Trim actually verified live balances
        // cleanly (without transient deferral, wallet lock, RPC failure, low gas, tick cap,
        // ambiguous timeout, or in-flight/partial multi-slot unstake) and explicitly confirmed
        // no remaining trimmable self-delegation can rescue the pool.
        const confirmedUnrescuableSet = new Set(
          autoTrimRes.confirmedUnrescuableRescuePoolIds || []
        );
        for (const pool of deferredAutoTrimRescueDecommPools) {
          if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
          if (!state.autopilotEnabled) break;
          if (!state.pools.includes(pool)) continue;
          if (!confirmedUnrescuableSet.has(pool.id)) continue;
          if (
            (pool.selfDelegation.pendingUnstakeTxId &&
              pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep') ||
            pool.selfDelegation.pendingHarvestTxId ||
            this.getAmbiguousHarvestHoldoffRemainingSec(pool.poolAddress) !== null ||
            this.getAmbiguousDecommissionHoldoffRemainingSec(pool.poolAddress) !== null
          ) {
            continue;
          }
          this.host.recalcPoolMetrics(pool);
          if (
            pool.state === 'OVERSATURATED_HOLD' &&
            pool.holdPolicy.type === 'days' &&
            (pool.holdRemainingSeconds ?? 0) <= 0 &&
            pool.saturationPct >= pool.oversaturationThresholdPct
          ) {
            await this.host.initiateDecommissionUnlocked(
              pool,
              `Live Mainnet oversaturation hold timer (${pool.holdPolicy.days}d) expired at ${formatSaturationPct(pool.saturationPct)} saturation.`
            );
            if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
          }
        }

        // 3. Sweep Queued Unlocked Staging Reserve when explicitly queued in Sweep Mode
        await this.sweepMainnetStagingReserveUnlocked();
        if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;

        // 3b. Auto-Fill Existing Pools: route spendable PC Staging Wallet ML via delegation_stake
        //     into the lowest-saturation or operator-selected active pool until it reaches target cap.
        const autoFillRes = await this.autoFillExistingPoolsUnlocked();
        if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;

        // 4. Pool Creation Gate: autonomous staking_create_pool (only when explicitly confirmed & serialized)
        //    or Notify & Hold when manual_hold is active.
        if (rs.launchBehavior === 'auto_launch') {
          const timeoutCheckMs = Date.now();
          for (const [poolAddr, pendingRec] of this.pendingSelfDelegationTxByPool.entries()) {
            if (
              pendingRec.ambiguousTimeout &&
              timeoutCheckMs - pendingRec.dispatchedAtMs >= AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS
            ) {
              const matchedPool = state.pools.find((p) => p.poolAddress === poolAddr);
              const poolName = matchedPool?.label || poolAddr;
              const stakeKind =
                pendingRec.source === 'auto_fill'
                  ? 'Auto-Fill delegation_stake'
                  : 'delegation_stake';
              this.pauseAutoLaunchWithReason(
                `Paused Auto-Launch because ${stakeKind} on ${poolName} timed out more than 10 minutes ago without on-chain confirmation. Sync your wallet and verify ${poolName}'s balance before re-enabling.`,
                'critical'
              );
              break;
            }
          }
        }

        const hasInFlightPoolCreation = state.pools.some((p) => p.state === 'CREATING_POOL');
        const hasQueuedSelfDelegation = state.pools.some(
          (p) => p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0
        );
        const hasInFlightSelfDelegationTx = this.pendingSelfDelegationTxByPool.size > 0;
        const txDispatchedThisTick =
          harvestsDispatchedThisTick > 0 ||
          autoTrimRes.trimmedCount > 0 ||
          Boolean(autoFillRes.stakedMl && autoFillRes.stakedMl > 0);
        if (
          !hasInFlightPoolCreation &&
          !hasQueuedSelfDelegation &&
          !hasInFlightSelfDelegationTx &&
          !txDispatchedThisTick
        ) {
          const readyForNextPool =
            rs.mode === 'hold_and_accumulate' ||
            (rs.mode === 'auto_fill_pools' &&
              this.evaluateAutoFillStatus().phase === 'accumulating_next_pool');
          const activeCount = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length;
          if (readyForNextPool && activeCount < rs.maxPoolCap) {
            const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
            const spendableAtoms =
              confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
            const thresholdAtoms = mlToAtomsFloor(rs.customLaunchThresholdMl);
            if (rs.launchBehavior === 'auto_launch' && rs.autoLaunchConfirmedAt) {
              if (
                !this.host.isOperatorPausedMainnetStaking() &&
                !this.hasActivePoolCreateTimeout() &&
                this.getAmbiguousSweepHoldoffRemainingSec() === null &&
                Date.now() >= this.autoLaunchBackoffUntilMs &&
                spendableAtoms >= thresholdAtoms
              ) {
                await this.tryAutoSpawnPoolFromReserveUnlocked(false);
                if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;
              }
            } else if (
              lw.confirmedSpendableMl >= rs.customLaunchThresholdMl &&
              !this.manualHoldNotifiedAtReserve
            ) {
              this.manualHoldNotifiedAtReserve = true;
              this.host.appendLog(
                'lifecycle',
                `Next-Pool Reserve Ready (${lw.confirmedSpendableMl.toLocaleString()} ML) — awaiting explicit operator launch`,
                'Notify & Hold is active. Click "Launch Ready Pool" or confirm deployment when ready.',
                'info'
              );
            }
          }
        }
        this.host.persistMainnetPoolsSafe(epoch);
        this.host.recomputeDerivedState();
      });
    } finally {
      this.mainnetTickInFlight = false;
    }
  }
}
