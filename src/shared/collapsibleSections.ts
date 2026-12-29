import { hasUnsweptPostDecommissionSelfDelegation } from './overviewClarity';
import type { StakingPool } from './types';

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
