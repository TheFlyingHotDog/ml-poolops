import fs from 'fs';
import path from 'path';
import { validateMintlayerAddress } from '../shared/bech32.ts';
import { writeJsonAtomically } from './userDataStore.ts';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AuditLogEntry,
  type HoldDurationOption,
  type LiveDaemonWalletState,
  type OrchestratorState,
  type PendingColdDecommissionRequest,
  type StakingPool,
  type TaxEventType,
} from '../shared/types.ts';
import type { MintlayerRpcMethod } from './mintlayerRpc.ts';
import {
  AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS,
  atomsToFixedDecimal,
  atomsToMlNumberFloor,
  AUTOPILOT_HARVEST_PACING_MS,
  AUTOPILOT_MAX_HARVESTS_PER_TICK,
  ESTIMATED_NETWORK_FEE_ML,
  FEE_BUFFER_PER_POOL_ML,
  MIN_PLEDGE_ML,
  mlToAtomsFloor,
} from './orchestratorMath.ts';

export interface PendingSelfDelegationTxRecord {
  delegationId: string;
  txId: string | null;
  baselineBalanceAtoms: bigint;
  basePrincipalAtoms?: bigint;
  targetAtoms: bigint;
  dispatchedAtMs: number;
  ambiguousTimeout: boolean;
  principalAlreadyCredited?: boolean;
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
  ) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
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
  private mainnetTickInFlight = false;
  private lastMainnetAutopilotWallMs: number | null = null;
  private manualHoldNotifiedAtReserve = false;
  private lastHarvestBatchDispatched = 0;
  private lastHarvestBatchRunAt: string | null = null;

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
      }));
      const createTimeouts = Array.from(this.pendingDelegationCreateTimeoutByPool.entries()).map(
        ([poolId, dispatchedAtMs]) => ({ poolId, dispatchedAtMs })
      );
      writeJsonAtomically(
        filePath,
        {
          schemaVersion: 1,
          updatedAt: new Date().toISOString(),
          items,
          createTimeouts,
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
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { items?: unknown; createTimeouts?: unknown };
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
          this.pendingSelfDelegationTxByPool.set(poolId, {
            delegationId,
            txId: typeof rec.txId === 'string' && rec.txId.trim() ? rec.txId.trim() : null,
            baselineBalanceAtoms: BigInt(baseStr),
            ...(basePrincipalStr !== null ? { basePrincipalAtoms: BigInt(basePrincipalStr) } : {}),
            targetAtoms: BigInt(targetStr),
            dispatchedAtMs,
            ambiguousTimeout: rec.ambiguousTimeout === true,
            principalAlreadyCredited: rec.principalAlreadyCredited === true,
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
    } catch {
      // Corrupt file ignored safely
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

  public deletePendingSelfDelegationTx(poolId: string): void {
    if (this.pendingSelfDelegationTxByPool.delete(poolId)) {
      this.persistPendingSelfDelegationStore();
    }
  }

  public resetManualHoldNotified(): void {
    this.manualHoldNotifiedAtReserve = false;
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
    if (state.mode === 'mainnet' && !forceManualLaunch) {
      return {
        ok: false,
        spawnedCount: 0,
        error:
          'Autonomous background Mainnet staking_create_pool is disabled by safety policy. Click "Launch Ready Pool" or use confirmed POST /api/mainnet/create-pool to deploy Mainnet pools.',
      };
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
    const rs = state.rewardStrategy;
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
      if (!forceManualLaunch) {
        return {
          ok: false,
          error:
            'Autonomous background Mainnet staking_create_pool is disabled by safety policy. Click "Launch Ready Pool" or use confirmed POST /api/mainnet/create-pool to deploy Mainnet pools.',
        };
      }
      const epoch = this.host.getModeEpoch();
      const coldAddr = state.vault.coldDecommissionAddress.trim();
      const mainAddr = state.vault.mainWalletDepositAddress.trim();
      const coldValid = validateMintlayerAddress(coldAddr, ['mtc']);
      if (!coldValid.valid) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: invalid Cold Decommission address (${coldValid.error}).`,
        };
      }
      if (mainAddr && coldAddr.toLowerCase() === mainAddr.toLowerCase()) {
        return {
          ok: false,
          error:
            'Refused Live Mainnet staking_create_pool: Cold Decommission Address must be distinct from Main Wallet Deposit Address.',
        };
      }

      await this.host.probeLiveDaemonWallet();
      if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
        return { ok: false, error: 'Mode changed during Mainnet pre-launch verification.' };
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
      if (!hotAddrCheck.ok) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: unable to verify hot-wallet custody separation via live wallet-rpc-daemon address_show (${hotAddrCheck.error || 'RPC error'}).`,
        };
      }
      if (hotAddrCheck.addresses.has(coldAddr.toLowerCase())) {
        return {
          ok: false,
          error:
            'Refused Live Mainnet staking_create_pool: Cold Decommission Address belongs to local PC wallet-rpc-daemon hot wallet. Configure an external Cold Vault address.',
        };
      }

      const perPoolNeededAtoms =
        mlToAtomsFloor(MIN_PLEDGE_ML) +
        mlToAtomsFloor(selfDelegationPerPool) +
        mlToAtomsFloor(FEE_BUFFER_PER_POOL_ML);
      const totalNeededAtoms = perPoolNeededAtoms * BigInt(allowedPoolsToSpawn);
      const confirmedAtoms = this.host.getConfirmedSpendableAtoms();
      const spendableAtoms =
        confirmedAtoms > 0n ? confirmedAtoms : mlToAtomsFloor(lw.confirmedSpendableMl);
      if (spendableAtoms < totalNeededAtoms) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: confirmed spendable balance (${atomsToFixedDecimal(spendableAtoms, 6)} ML) is below required ${atomsToFixedDecimal(totalNeededAtoms, 6)} ML for ${allowedPoolsToSpawn} pool(s).`,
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
          const beforePoolsRpc = await this.host.callLocalMintlayerRpc(
            'wallet',
            'staking_list_pools',
            { account: 0 }
          );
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
            this.host.appendLog(
              'rpc',
              'Live Mainnet staking_create_pool failed',
              createRpc.error || 'Local daemon unreachable.',
              'warning',
              'staking_create_pool'
            );
            loopError = createRpc.error || 'Local daemon unreachable.';
            break;
          }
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
            this.host.appendLog(
              'rpc',
              'Live Mainnet staking_create_pool failed',
              createRpc.error || 'Local daemon unreachable.',
              'warning',
              'staking_create_pool'
            );
            loopError = createRpc.error || 'Local daemon unreachable.';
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
      pool.state === 'CREATING_POOL'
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
        if (/timed out|timeout|abort|socket|econnreset/i.test(delgCreateRpc.error || '')) {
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
    let liveDelgAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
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
        // Prior tx was evicted before inclusion — roll back any optimistically credited principal before retrying
        if (priorPending.principalAlreadyCredited && priorPending.basePrincipalAtoms !== undefined) {
          pool.selfDelegation.stakedMl = atomsToMlNumberFloor(priorPending.basePrincipalAtoms, 6);
          this.host.recalcPoolMetrics(pool);
          this.host.persistMainnetPoolsSafe(epoch);
        }
        this.deletePendingSelfDelegationTx(pool.poolAddress);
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
    const stakeMlFloored = Number(stakeDecimalStr);
    if (stakeMlFloored <= 0) return false;

    const stakeRpc = await this.host.callLocalMintlayerRpc('wallet', 'delegation_stake', {
      account: 0,
      amount: { decimal: stakeDecimalStr },
      delegation_id: pool.selfDelegation.delegationId,
      options: {},
    });
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return false;
    const preStakePrincipalAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    if (!stakeRpc.ok) {
      if (/timed out|timeout|abort|socket|econnreset/i.test(stakeRpc.error || '')) {
        this.setPendingSelfDelegationTx(pool.poolAddress, {
          delegationId: pool.selfDelegation.delegationId,
          txId: null,
          baselineBalanceAtoms: liveDelgAtoms,
          basePrincipalAtoms: preStakePrincipalAtoms,
          targetAtoms,
          dispatchedAtMs: Date.now(),
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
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
      targetAtoms,
      dispatchedAtMs: Date.now(),
      ambiguousTimeout: false,
      principalAlreadyCredited: true,
    });
    const nextPrincipalAtoms = preStakePrincipalAtoms + targetAtoms;
    pool.selfDelegation.stakedMl = atomsToMlNumberFloor(nextPrincipalAtoms, 6);
    pool.selfDelegation.enabled = true;
    pool.pendingSelfDelegationTargetMl = null;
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
      this.host.appendLog(
        'rpc',
        `Live Mainnet Staging Reserve sweep (${methodUsed}) failed`,
        rpcRes.error || 'Local daemon error.',
        'warning',
        methodUsed
      );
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
                `${pool.label} crossed ${pool.oversaturationThresholdPct}% oversaturation (${pool.saturationPct.toFixed(1)}%) on Live Mainnet`,
                pool.holdPolicy.type === 'indefinite'
                  ? `Hold policy is Indefinite — pool stays online while tracking ${pool.yieldDilutionPct.toFixed(1)}% yield dilution.`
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
                if (!hasFreshSaturation) {
                  this.host.appendLog(
                    'oversaturation',
                    `Deferred auto-decommission on ${pool.label} — saturation data stale`,
                    'Waiting for fresh confirmed on-chain/indexer saturation balance before auto-decommissioning.',
                    'warning',
                    undefined,
                    pool.id
                  );
                } else {
                  await this.host.initiateDecommissionUnlocked(
                    pool,
                    `Live Mainnet oversaturation hold timer (${pool.holdPolicy.days}d) expired at ${pool.saturationPct.toFixed(1)}% saturation.`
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
            this.host.appendLog(
              'oversaturation',
              `${pool.label} dropped below ${pool.oversaturationThresholdPct}% — hold timer auto-reset`,
              `Current saturation is ${pool.saturationPct.toFixed(1)}%. Resumed normal active staking.`,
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
        const activeHarvestTriggerMl =
          rs.mode === 'hold_and_accumulate' ? rs.harvestThresholdMl : rs.sweepThresholdMl;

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
          if (pool.selfDelegation.pendingHarvestTxId) continue;
          if (pool.selfDelegation.pendingRewardsMl < activeHarvestTriggerMl) continue;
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

          const harvestAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
          const harvestDecimalStr = atomsToFixedDecimal(harvestAtoms, 6);
          const harvestAmt = Number(harvestDecimalStr);
          if (harvestAtoms <= 0n || !Number.isFinite(harvestAmt) || harvestAmt <= 0) continue;
          let destAddress = '';
          if (rs.mode === 'hold_and_accumulate') {
            // M10: Strictly harvest to the local PC Staging Wallet in Hold & Accumulate mode;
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
            mlToAtomsFloor(pool.selfDelegation.stakedMl) + harvestAtoms,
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
              mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + harvestAtoms,
              6
            );
            pool.selfDelegation.pendingRewardsMl = 0;
            pool.selfDelegation.lastHarvestAt = new Date().toISOString();
            pool.selfDelegation.pendingHarvestTxId = pendingHarvestLockId;
            pool.selfDelegation.preHarvestBalanceMl = preBalMl;
            pool.selfDelegation.pendingHarvestAmountMl = harvestAmt;
            pool.selfDelegation.pendingHarvestCountedAsSwept = rs.mode === 'sweep_to_wallet';
            this.host.deleteIndexerCacheEntry(pool.poolAddress);
            this.host.recalcPoolMetrics(pool);
            if (rs.mode === 'sweep_to_wallet') {
              rs.totalSweptToMainWalletMl = atomsToMlNumberFloor(
                mlToAtomsFloor(rs.totalSweptToMainWalletMl) + harvestAtoms,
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
              rs.mode === 'hold_and_accumulate'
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
            this.host.appendLog(
              'rpc',
              `Live Mainnet Autopilot harvest failed for ${pool.label}`,
              errText,
              'warning',
              'delegation_withdraw',
              pool.id
            );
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

        // 3. Sweep Queued Unlocked Staging Reserve when explicitly queued in Sweep Mode
        await this.sweepMainnetStagingReserveUnlocked();
        if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) return;

        // 4. Mainnet Safety Policy (P0-2): NEVER fire staking_create_pool autonomously in background Autopilot.
        //    Only notify the operator when the reserve crosses customLaunchThresholdMl so they can confirm launch explicitly.
        const hasInFlightPoolCreation = state.pools.some((p) => p.state === 'CREATING_POOL');
        if (
          !hasInFlightPoolCreation &&
          rs.mode === 'hold_and_accumulate' &&
          lw.confirmedSpendableMl >= rs.customLaunchThresholdMl &&
          !this.manualHoldNotifiedAtReserve
        ) {
          const activeCount = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length;
          if (activeCount < rs.maxPoolCap) {
            this.manualHoldNotifiedAtReserve = true;
            this.host.appendLog(
              'lifecycle',
              `Next-Pool Reserve Ready (${lw.confirmedSpendableMl.toLocaleString()} ML) — awaiting explicit operator launch`,
              'Autonomous background staking_create_pool is disabled on Live Mainnet. Click "Launch Ready Pool" or confirm deployment when ready.',
              'info'
            );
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
