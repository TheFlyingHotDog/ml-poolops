import { hasUnsweptPostDecommissionSelfDelegation } from './overviewClarity';
import type { StakingPool, UnbondingMaturityLock } from './types';

export const ACTIVE_POOLS_COLLAPSE_STORAGE_KEY = 'ml-poolops:section:active-pools-open';
export const OVERSAT_RULES_COLLAPSE_STORAGE_KEY = 'ml-poolops:section:oversat-rules-open';

function resolveBrowserStorage(
  storage?: Pick<Storage, 'getItem'> | Pick<Storage, 'setItem'> | null
): Storage | Pick<Storage, 'getItem'> | Pick<Storage, 'setItem'> | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readCollapsibleSectionOpen(
  storageKey: string,
  defaultOpen = true,
  storage?: Pick<Storage, 'getItem'> | null
): boolean {
  const target = resolveBrowserStorage(storage) as Pick<Storage, 'getItem'> | null;
  if (!target || typeof target.getItem !== 'function') return defaultOpen;
  try {
    const raw = target.getItem(storageKey);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return defaultOpen;
  } catch {
    return defaultOpen;
  }
}

export function writeCollapsibleSectionOpen(
  storageKey: string,
  isOpen: boolean,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  const target = resolveBrowserStorage(storage) as Pick<Storage, 'setItem'> | null;
  if (!target || typeof target.setItem !== 'function') return;
  try {
    target.setItem(storageKey, isOpen ? 'true' : 'false');
  } catch {
    // Ignore storage quota or privacy-mode errors gracefully
  }
}

export interface ActivePoolsCollapsedSummary {
  totalPools: number;
  stakingCount: number;
  pausedCount: number;
  oversaturatedHoldCount: number;
  creatingCount: number;
  awaitingColdSignCount: number;
  unbondingCount: number;
  sweptCount: number;
  unsweptSelfDelegationCount: number;
  totalPledgeMl: number;
  totalSelfDelegationMl: number;
  totalStakeMl: number;
  totalEarnedMl: number;
  maxSaturationPct: number;
}

/**
 * Formats pool saturation percentages without colliding across the 100% optimal-cap boundary:
 * values in `[99.95, 100)` (e.g. `99.99%`) and `(100, 100.05)` (e.g. `100.01%`) render with
 * 2 decimals so `99.99%` never rounds up to `"100.0%"` and `100.01%` never rounds down to `"100.0%"`.
 */
export function formatSaturationPct(pct: number | null | undefined): string {
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0) return '0.0%';
  const oneDec = pct.toFixed(1);
  if (pct !== 100 && oneDec === '100.0') {
    const twoDec = pct.toFixed(2);
    if (twoDec !== '100.00') return `${twoDec}%`;
    return pct < 100 ? '99.99%' : '100.01%';
  }
  return `${oneDec}%`;
}

/**
 * Formats positive oversaturation dilution percentages so sub-0.1% dilution (e.g. `0.02%`)
 * never rounds down to `"0.0%"` or `"0.00%"`. Returns `null` when dilution is `<= 0` or non-finite.
 */
export function formatDilutionPct(pct: number | null | undefined): string | null {
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct <= 0) return null;
  if (pct >= 0.1) return `${pct.toFixed(1)}%`;
  const twoDec = pct.toFixed(2);
  return twoDec === '0.00' ? '0.01%' : `${twoDec}%`;
}

function safeNonNegative(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function summarizeActivePoolsCollapsed(pools: StakingPool[]): ActivePoolsCollapsedSummary {
  let stakingCount = 0;
  let pausedCount = 0;
  let oversaturatedHoldCount = 0;
  let creatingCount = 0;
  let awaitingColdSignCount = 0;
  let unbondingCount = 0;
  let sweptCount = 0;
  let unsweptSelfDelegationCount = 0;
  let totalPledgeMl = 0;
  let totalSelfDelegationMl = 0;
  let totalStakeMl = 0;
  let totalEarnedMl = 0;
  let maxSaturationPct = 0;

  for (const pool of pools) {
    switch (pool.state) {
      case 'STAKING_ACTIVE':
        stakingCount += 1;
        break;
      case 'PAUSED_MAINTENANCE':
        pausedCount += 1;
        break;
      case 'OVERSATURATED_HOLD':
        oversaturatedHoldCount += 1;
        break;
      case 'CREATING_POOL':
        creatingCount += 1;
        break;
      case 'DECOMMISSIONING':
        awaitingColdSignCount += 1;
        break;
      case 'UNBONDING_LOCK':
        unbondingCount += 1;
        break;
      case 'SWEPT_COMPLETE':
        sweptCount += 1;
        break;
      default:
        break;
    }

    const hasUnsweptSelfDelg = hasUnsweptPostDecommissionSelfDelegation(pool);
    if (hasUnsweptSelfDelg) {
      unsweptSelfDelegationCount += 1;
    }

    if (pool.state !== 'SWEPT_COMPLETE') {
      totalPledgeMl += safeNonNegative(pool.pledgeMl);
      const declaredTotal = safeNonNegative(pool.totalStakeMl);
      totalStakeMl +=
        declaredTotal > 0
          ? declaredTotal
          : safeNonNegative(pool.pledgeMl) +
            safeNonNegative(pool.compoundedPledgeRewardsMl) +
            safeNonNegative(pool.externalDelegatedMl) +
            (pool.selfDelegation?.enabled
              ? safeNonNegative(pool.selfDelegation.stakedMl) +
                safeNonNegative(pool.selfDelegation.pendingRewardsMl)
              : 0);
    } else if (hasUnsweptSelfDelg) {
      totalStakeMl +=
        safeNonNegative(pool.selfDelegation?.stakedMl) +
        safeNonNegative(pool.selfDelegation?.pendingRewardsMl);
    }
    if (pool.selfDelegation?.enabled && (pool.state !== 'SWEPT_COMPLETE' || hasUnsweptSelfDelg)) {
      totalSelfDelegationMl += safeNonNegative(pool.selfDelegation.stakedMl);
    }
    totalEarnedMl +=
      safeNonNegative(pool.compoundedPledgeRewardsMl) +
      safeNonNegative(pool.selfDelegation?.totalHarvestedMl) +
      safeNonNegative(pool.selfDelegation?.pendingRewardsMl);

    if (pool.state !== 'UNBONDING_LOCK' && pool.state !== 'SWEPT_COMPLETE') {
      const sat = safeNonNegative(pool.saturationPct);
      if (sat > maxSaturationPct) {
        maxSaturationPct = sat;
      }
    }
  }

  return {
    totalPools: pools.length,
    stakingCount,
    pausedCount,
    oversaturatedHoldCount,
    creatingCount,
    awaitingColdSignCount,
    unbondingCount,
    sweptCount,
    unsweptSelfDelegationCount,
    totalPledgeMl,
    totalSelfDelegationMl,
    totalStakeMl,
    totalEarnedMl,
    maxSaturationPct,
  };
}

export interface OversatRulesCollapsedSummary {
  poolCount: number;
  inHoldCount: number;
  globalPolicyLabel: string;
}

export function summarizeOversatRulesCollapsed(
  pools: StakingPool[],
  globalThresholdPct: number,
  globalHoldMode: 'days' | 'indefinite',
  globalHoldDays: number
): OversatRulesCollapsedSummary {
  const safeThreshold =
    typeof globalThresholdPct === 'number' && Number.isFinite(globalThresholdPct)
      ? globalThresholdPct
      : 100;
  const safeDays =
    typeof globalHoldDays === 'number' && Number.isFinite(globalHoldDays) && globalHoldDays > 0
      ? Math.round(globalHoldDays)
      : 7;
  const holdText = globalHoldMode === 'indefinite' ? 'Indefinite' : `${safeDays}d`;

  return {
    poolCount: pools.length,
    inHoldCount: pools.filter((p) => p.state === 'OVERSATURATED_HOLD').length,
    globalPolicyLabel: `${safeThreshold}% · ${holdText}`,
  };
}

export function isRetiringOverviewPool(pool: Pick<StakingPool, 'state'>): boolean {
  return (
    pool.state === 'DECOMMISSIONING' ||
    pool.state === 'UNBONDING_LOCK' ||
    pool.state === 'SWEPT_COMPLETE'
  );
}

export interface OverviewPoolsPartition {
  operatingPools: StakingPool[];
  retiringPools: StakingPool[];
  decommissioningCount: number;
  unbondingCount: number;
  sweptCount: number;
}

function retiringStatePriority(state: StakingPool['state']): number {
  switch (state) {
    case 'DECOMMISSIONING':
      return 0;
    case 'UNBONDING_LOCK':
      return 1;
    case 'SWEPT_COMPLETE':
      return 2;
    default:
      return 3;
  }
}

/**
 * Splits fleet pools for the Overview grid so retiring pools (DECOMMISSIONING, UNBONDING_LOCK,
 * SWEPT_COMPLETE) render in their own sub-section below live signing pools without stretching
 * active cards. Operating pools keep exact original numeric order; retiring pools sort by
 * actionable lifecycle priority (DECOMMISSIONING -> UNBONDING_LOCK -> SWEPT_COMPLETE) while
 * preserving original order within each state.
 */
export function partitionOverviewPools(pools: StakingPool[]): OverviewPoolsPartition {
  const operatingPools: StakingPool[] = [];
  const retiringIndexed: Array<{ pool: StakingPool; index: number }> = [];
  let decommissioningCount = 0;
  let unbondingCount = 0;
  let sweptCount = 0;

  for (let i = 0; i < pools.length; i += 1) {
    const pool = pools[i];
    if (isRetiringOverviewPool(pool)) {
      retiringIndexed.push({ pool, index: i });
      if (pool.state === 'DECOMMISSIONING') decommissioningCount += 1;
      else if (pool.state === 'UNBONDING_LOCK') unbondingCount += 1;
      else if (pool.state === 'SWEPT_COMPLETE') sweptCount += 1;
    } else {
      operatingPools.push(pool);
    }
  }

  retiringIndexed.sort((a, b) => {
    const diff = retiringStatePriority(a.pool.state) - retiringStatePriority(b.pool.state);
    return diff !== 0 ? diff : a.index - b.index;
  });

  return {
    operatingPools,
    retiringPools: retiringIndexed.map((entry) => entry.pool),
    decommissioningCount,
    unbondingCount,
    sweptCount,
  };
}

export interface PoolDelegationLocksSummary {
  count: number;
  totalAmountMl: number;
  unstakeCount: number;
  harvestCount: number;
  decommissionCount: number;
  pendingMempoolCount: number;
  allPendingMempool: boolean;
  maturedCount: number;
  allMatured: boolean;
  compactAmountLabel: string;
  compactSummaryLabel: string;
  nextLock: UnbondingMaturityLock | null;
}

/**
 * Reconciles effective remaining blocks for an unbonding lock using `unlockHeight - currentHeight`
 * (or `startHeight + totalBlocks - currentHeight`) whenever confirmed heights are available,
 * matching `formatUnbondingCountdown` so stale stored `blocksRemaining` never distorts sort order
 * or soonest-unlock selection.
 */
export function getEffectiveLockBlocksRemaining(
  lock: Pick<
    UnbondingMaturityLock,
    'blocksRemaining' | 'totalBlocks' | 'startHeight' | 'unlockHeight' | 'pendingMempool'
  >,
  currentHeight?: number | null
): number {
  const safeTotal = Math.max(1, Math.round(Number(lock.totalBlocks) || 7200));
  const isPending = lock.pendingMempool === true;
  if (isPending) {
    return typeof lock.blocksRemaining === 'number' &&
      Number.isFinite(lock.blocksRemaining) &&
      lock.blocksRemaining > 0
      ? Math.round(lock.blocksRemaining)
      : safeTotal;
  }

  const explicitUnlockH =
    typeof lock.unlockHeight === 'number' &&
    Number.isFinite(lock.unlockHeight) &&
    lock.unlockHeight > 0
      ? Math.round(lock.unlockHeight)
      : null;
  const startH =
    typeof lock.startHeight === 'number' &&
    Number.isFinite(lock.startHeight) &&
    lock.startHeight > 0
      ? Math.round(lock.startHeight)
      : null;
  const curH =
    typeof currentHeight === 'number' &&
    Number.isFinite(currentHeight) &&
    currentHeight > 0
      ? Math.round(currentHeight)
      : null;
  const unlockH = explicitUnlockH !== null ? explicitUnlockH : startH !== null ? startH + safeTotal : null;

  if (unlockH !== null && curH !== null) {
    return Math.max(0, unlockH - curH);
  }
  return typeof lock.blocksRemaining === 'number' &&
    Number.isFinite(lock.blocksRemaining) &&
    lock.blocksRemaining >= 0
    ? Math.round(lock.blocksRemaining)
    : Number.POSITIVE_INFINITY;
}

function formatCompactLockMl(amountMl: number): string {
  const safe = safeNonNegative(amountMl);
  if (safe > 0 && safe < 0.01) {
    return `${safe.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML`;
  }
  return `${safe.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML`;
}

/**
 * Summarizes active delegation unstaking / harvest locks on a single pool card for the
 * compact 1-line popover trigger bar, selecting the soonest confirmed unlock (reconciled
 * against `currentHeight` when available, or first mempool lock when all locks are unconfirmed).
 */
export function summarizePoolDelegationLocks(
  locks: UnbondingMaturityLock[],
  currentHeight?: number | null
): PoolDelegationLocksSummary {
  if (locks.length === 0) {
    return {
      count: 0,
      totalAmountMl: 0,
      unstakeCount: 0,
      harvestCount: 0,
      decommissionCount: 0,
      pendingMempoolCount: 0,
      allPendingMempool: false,
      maturedCount: 0,
      allMatured: false,
      compactAmountLabel: '0 ML',
      compactSummaryLabel: '0 locks',
      nextLock: null,
    };
  }

  let totalAmountMl = 0;
  let unstakeCount = 0;
  let harvestCount = 0;
  let decommissionCount = 0;
  let pendingMempoolCount = 0;
  let maturedCount = 0;
  let nextLock: UnbondingMaturityLock | null = null;
  let nextLockPending = 2;
  let nextLockBlocks = Number.POSITIVE_INFINITY;

  for (const lk of locks) {
    totalAmountMl += safeNonNegative(lk.amountMl);
    if (lk.kind === 'delegation_unstake') unstakeCount += 1;
    else if (lk.kind === 'delegation_harvest') harvestCount += 1;
    else if (lk.kind === 'pool_decommission') decommissionCount += 1;

    const isPending = lk.pendingMempool === true;
    if (isPending) pendingMempoolCount += 1;

    const pendingRank = isPending ? 1 : 0;
    const remBlocks = getEffectiveLockBlocksRemaining(lk, currentHeight);
    if (!isPending && remBlocks === 0) {
      maturedCount += 1;
    }
    if (
      nextLock === null ||
      pendingRank < nextLockPending ||
      (pendingRank === nextLockPending && remBlocks < nextLockBlocks)
    ) {
      nextLock = lk;
      nextLockPending = pendingRank;
      nextLockBlocks = remBlocks;
    }
  }

  const count = locks.length;
  const compactAmountLabel = formatCompactLockMl(totalAmountMl);
  let compactSummaryLabel: string;
  if (count === 1) {
    const singleKind =
      locks[0].kind === 'delegation_unstake'
        ? 'unstaking'
        : locks[0].kind === 'delegation_harvest'
          ? 'harvest lock'
          : 'unbonding';
    compactSummaryLabel = `${compactAmountLabel} ${singleKind}`;
  } else {
    const groupKind =
      unstakeCount === count
        ? 'unstaking'
        : harvestCount === count
          ? 'harvest locks'
          : 'locks';
    compactSummaryLabel = `${count} ${groupKind} · ${compactAmountLabel}`;
  }

  return {
    count,
    totalAmountMl,
    unstakeCount,
    harvestCount,
    decommissionCount,
    pendingMempoolCount,
    allPendingMempool: pendingMempoolCount === count,
    maturedCount,
    allMatured: maturedCount === count,
    compactAmountLabel,
    compactSummaryLabel,
    nextLock,
  };
}
