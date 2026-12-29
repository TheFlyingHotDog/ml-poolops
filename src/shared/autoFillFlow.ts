import type {
  AutoFillPoolFlowItem,
  AutoFillRedistributionFlow,
  AutoFillTransferEvent,
  StakingPool,
  TaxLedgerEvent,
  UnbondingMaturityLock,
} from './types.ts';

function roundMl4(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Number(value.toFixed(4));
}

function roundSignedMl4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(4));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function pickNewerIso(a: string | null | undefined, b: string | null | undefined): string | null {
  const aMs = parseIsoMs(a);
  const bMs = parseIsoMs(b);
  if (aMs <= 0 && bMs <= 0) return null;
  return bMs > aMs ? (b ?? null) : (a ?? null);
}

/**
 * Classifies whether a live Mainnet `reward_harvest` ledger event was routed to the
 * local PC Staging Wallet (for Auto-Fill / Hold & Accumulate redistribution) rather
 * than swept externally to the Main Wallet or a post-decommission payout.
 */
export function isStagingRedistributionHarvestEvent(
  ev: Pick<TaxLedgerEvent, 'eventType' | 'unit' | 'destinationAddress' | 'notes'>,
  mainWalletDepositAddress: string
): boolean {
  if (ev.eventType !== 'reward_harvest' || ev.unit !== 'ML') return false;
  const notes = (ev.notes || '').toLowerCase();
  if (
    notes.includes('main wallet') ||
    notes.includes('pre-decommission') ||
    notes.includes('post-decommission') ||
    notes.includes('manual operator') ||
    notes.includes('manual unstake') ||
    notes.includes('reward sweep')
  ) {
    return false;
  }
  if (notes.includes('pc staging wallet') || notes.includes('auto-fill')) {
    return true;
  }
  const dest = (ev.destinationAddress || '').trim().toLowerCase();
  const mainAddr = (mainWalletDepositAddress || '').trim().toLowerCase();
  return Boolean(dest && mainAddr && dest !== mainAddr);
}

/**
 * Classifies whether a live Mainnet `delegation_stake` ledger event was dispatched
 * autonomously by Auto-Fill Existing Pools.
 */
export function isAutoFillStakeEvent(
  ev: Pick<TaxLedgerEvent, 'eventType' | 'unit' | 'notes'>
): boolean {
  if (ev.eventType !== 'delegation_stake' || ev.unit !== 'ML') return false;
  const notes = (ev.notes || '').toLowerCase();
  return notes.includes('auto-fill existing pools') || notes.includes('auto-fill');
}

export interface ComputeAutoFillFlowInput {
  pools: readonly StakingPool[];
  taxLedger: readonly TaxLedgerEvent[];
  unbondingLocks?: readonly UnbondingMaturityLock[];
  mainWalletDepositAddress: string;
  confirmedSpendableMl: number;
  persistedAutoFillTotalStakedMl: number;
  persistedAutoFillLastStakedAt: string | null;
  activeTargetPoolId: string | null;
  maxRecentTransfers?: number;
}

export function createEmptyAutoFillFlow(): AutoFillRedistributionFlow {
  return {
    totalHarvestedToStagingMl: 0,
    harvestedToStagingCount: 0,
    lastHarvestToStagingAt: null,
    maturingHarvestMl: 0,
    maturingHarvestCount: 0,
    nextMaturingHarvestBlocks: null,
    spendableStagingMl: 0,
    totalAutoFilledMl: 0,
    autoFillStakeCount: 0,
    lastAutoFillAt: null,
    perPool: [],
    recentTransfers: [],
  };
}

/**
 * Pure, deterministic aggregator for the Auto-Fill & Reward Redistribution loop:
 *   Source Pools (reward_harvest -> Staging)
 *     -> 7,200-block (~10d) Harvest Unbonding Lock (in transit)
 *     -> Spendable Staging Balance
 *     -> Target Pool (Auto-Fill delegation_stake).
 *
 * Strictly filters to `unit === 'ML'` so legacy `simML` demo ledger rows never pollute
 * Mainnet flow metrics.
 */
export function computeAutoFillRedistributionFlow(
  input: ComputeAutoFillFlowInput
): AutoFillRedistributionFlow {
  const mainAddrLower = (input.mainWalletDepositAddress || '').trim().toLowerCase();
  const maxRecent = Math.max(1, Math.min(50, Math.round(input.maxRecentTransfers ?? 20)));

  interface PoolFlowAccum {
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
    isSwept: boolean;
  }

  const accums: PoolFlowAccum[] = [];
  const byLabelLower = new Map<string, PoolFlowAccum>();
  const byIdLower = new Map<string, PoolFlowAccum>();
  const byAddrLower = new Map<string, PoolFlowAccum>();
  const byDelgLower = new Map<string, PoolFlowAccum>();

  const targetKeyLower = (input.activeTargetPoolId || '').trim().toLowerCase();

  for (const p of input.pools) {
    const isTarget = Boolean(
      targetKeyLower &&
        (p.id.trim().toLowerCase() === targetKeyLower ||
          p.poolAddress.trim().toLowerCase() === targetKeyLower)
    );
    const rec: PoolFlowAccum = {
      poolId: p.id,
      poolAddress: p.poolAddress,
      poolLabel: p.label,
      saturationPct: Number.isFinite(p.saturationPct) ? p.saturationPct : 0,
      isAutoFillTarget: isTarget,
      harvestedOutMl: 0,
      harvestedOutCount: 0,
      lastHarvestOutAt: null,
      maturingOutMl: 0,
      autoFilledInMl: 0,
      autoFilledInCount: 0,
      lastAutoFillInAt: null,
      isSwept: p.state === 'SWEPT_COMPLETE',
    };
    accums.push(rec);
    if (p.label) byLabelLower.set(p.label.trim().toLowerCase(), rec);
    if (p.id) byIdLower.set(p.id.trim().toLowerCase(), rec);
    if (p.poolAddress) byAddrLower.set(p.poolAddress.trim().toLowerCase(), rec);
    if (p.selfDelegation?.delegationId) {
      byDelgLower.set(p.selfDelegation.delegationId.trim().toLowerCase(), rec);
    }
    for (const delgId of p.allDelegationIds || []) {
      if (delgId) byDelgLower.set(delgId.trim().toLowerCase(), rec);
    }
  }

  const resolvePoolAccum = (
    poolLabel: string | undefined,
    poolIdOrAddr?: string | undefined,
    delgId?: string | undefined
  ): PoolFlowAccum | null => {
    const idKey = (poolIdOrAddr || '').trim().toLowerCase();
    if (idKey) {
      const hit = byAddrLower.get(idKey) || byIdLower.get(idKey);
      if (hit) return hit;
    }
    const delgKey = (delgId || '').trim().toLowerCase();
    if (delgKey) {
      const hit = byDelgLower.get(delgKey);
      if (hit) return hit;
    }
    const labelKey = (poolLabel || '').trim().toLowerCase();
    if (labelKey) {
      const hit = byLabelLower.get(labelKey);
      if (hit) return hit;
    }
    return null;
  };

  let totalHarvestedToStagingMl = 0;
  let harvestedToStagingCount = 0;
  let lastHarvestToStagingAt: string | null = null;

  let ledgerAutoFillMl = 0;
  let autoFillStakeCount = 0;
  let lastAutoFillAt: string | null =
    parseIsoMs(input.persistedAutoFillLastStakedAt) > 0
      ? input.persistedAutoFillLastStakedAt
      : null;

  const transfers: AutoFillTransferEvent[] = [];

  for (const ev of input.taxLedger || []) {
    if (!ev || ev.unit !== 'ML') continue;
    const amt = typeof ev.mlAmount === 'number' && Number.isFinite(ev.mlAmount) && ev.mlAmount > 0
      ? ev.mlAmount
      : 0;
    if (amt <= 0) continue;

    if (isStagingRedistributionHarvestEvent(ev, input.mainWalletDepositAddress)) {
      totalHarvestedToStagingMl += amt;
      harvestedToStagingCount += 1;
      lastHarvestToStagingAt = pickNewerIso(lastHarvestToStagingAt, ev.timestamp);

      const poolRec = resolvePoolAccum(ev.poolLabel);
      if (poolRec) {
        poolRec.harvestedOutMl += amt;
        poolRec.harvestedOutCount += 1;
        poolRec.lastHarvestOutAt = pickNewerIso(poolRec.lastHarvestOutAt, ev.timestamp);
      }
      transfers.push({
        id: ev.id || `harv-${ev.timestamp}-${transfers.length}`,
        timestamp: ev.timestamp || '',
        direction: 'harvest_out',
        poolLabel: ev.poolLabel || poolRec?.poolLabel || 'Pool',
        mlAmount: roundMl4(amt),
        txHash: ev.txHash || '',
        notes: ev.notes || '',
      });
    } else if (isAutoFillStakeEvent(ev)) {
      ledgerAutoFillMl += amt;
      autoFillStakeCount += 1;
      lastAutoFillAt = pickNewerIso(lastAutoFillAt, ev.timestamp);

      const poolRec = resolvePoolAccum(ev.poolLabel, undefined, ev.destinationAddress);
      if (poolRec) {
        poolRec.autoFilledInMl += amt;
        poolRec.autoFilledInCount += 1;
        poolRec.lastAutoFillInAt = pickNewerIso(poolRec.lastAutoFillInAt, ev.timestamp);
      }
      transfers.push({
        id: ev.id || `af-${ev.timestamp}-${transfers.length}`,
        timestamp: ev.timestamp || '',
        direction: 'auto_fill_in',
        poolLabel: ev.poolLabel || poolRec?.poolLabel || 'Pool',
        mlAmount: roundMl4(amt),
        txHash: ev.txHash || '',
        notes: ev.notes || '',
      });
    }
  }

  let maturingHarvestMl = 0;
  let maturingHarvestCount = 0;
  let nextMaturingHarvestBlocks: number | null = null;

  for (const lk of input.unbondingLocks || []) {
    if (!lk || lk.status !== 'UNBONDING_LOCK' || lk.kind !== 'delegation_harvest') continue;
    const destLower = (lk.destinationAddress || '').trim().toLowerCase();
    // Skip harvests explicitly heading to external Main Wallet
    if (mainAddrLower && destLower && destLower === mainAddrLower) continue;
    const amt = typeof lk.amountMl === 'number' && Number.isFinite(lk.amountMl) && lk.amountMl > 0
      ? lk.amountMl
      : 0;
    if (amt <= 0) continue;

    maturingHarvestMl += amt;
    maturingHarvestCount += 1;
    const rem =
      typeof lk.blocksRemaining === 'number' && Number.isFinite(lk.blocksRemaining)
        ? Math.max(0, Math.round(lk.blocksRemaining))
        : null;
    if (rem !== null && (nextMaturingHarvestBlocks === null || rem < nextMaturingHarvestBlocks)) {
      nextMaturingHarvestBlocks = rem;
    }

    const poolRec = resolvePoolAccum(lk.poolLabel, lk.poolId, lk.delegationId ?? undefined);
    if (poolRec) {
      poolRec.maturingOutMl += amt;
    }
  }

  transfers.sort((a, b) => parseIsoMs(b.timestamp) - parseIsoMs(a.timestamp));

  const perPool: AutoFillPoolFlowItem[] = accums
    .filter(
      (r) =>
        !r.isSwept ||
        r.harvestedOutMl > 0 ||
        r.maturingOutMl > 0 ||
        r.autoFilledInMl > 0
    )
    .map((r) => {
      const harvestedOutMl = roundMl4(r.harvestedOutMl);
      const maturingOutMl = roundMl4(r.maturingOutMl);
      const autoFilledInMl = roundMl4(r.autoFilledInMl);
      return {
        poolId: r.poolId,
        poolAddress: r.poolAddress,
        poolLabel: r.poolLabel,
        saturationPct: r.saturationPct,
        isAutoFillTarget: r.isAutoFillTarget,
        harvestedOutMl,
        harvestedOutCount: r.harvestedOutCount,
        lastHarvestOutAt: r.lastHarvestOutAt,
        maturingOutMl,
        autoFilledInMl,
        autoFilledInCount: r.autoFilledInCount,
        lastAutoFillInAt: r.lastAutoFillInAt,
        netFlowMl: roundSignedMl4(autoFilledInMl - harvestedOutMl),
      };
    });

  const persistedTotal =
    typeof input.persistedAutoFillTotalStakedMl === 'number' &&
    Number.isFinite(input.persistedAutoFillTotalStakedMl) &&
    input.persistedAutoFillTotalStakedMl > 0
      ? input.persistedAutoFillTotalStakedMl
      : 0;

  return {
    totalHarvestedToStagingMl: roundMl4(totalHarvestedToStagingMl),
    harvestedToStagingCount,
    lastHarvestToStagingAt,
    maturingHarvestMl: roundMl4(maturingHarvestMl),
    maturingHarvestCount,
    nextMaturingHarvestBlocks,
    spendableStagingMl: roundMl4(input.confirmedSpendableMl),
    totalAutoFilledMl: roundMl4(Math.max(ledgerAutoFillMl, persistedTotal)),
    autoFillStakeCount,
    lastAutoFillAt,
    perPool,
    recentTransfers: transfers.slice(0, maxRecent),
  };
}
