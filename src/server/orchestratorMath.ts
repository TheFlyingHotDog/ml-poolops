import { parseDecimalToAtoms } from './mintlayerRpc.ts';

export const ML_ATOM_DECIMALS = 11;
export const ATOMS_PER_ML = 100_000_000_000n;
export const MAINNET_FINAL_SUPPLY_ML = 599_990_800;
export const MAINNET_FINAL_SUPPLY_ATOMS = 59_999_080_000_000_000_000n;
export const POOL_SATURATION_K = 1000n;
export const OPTIMAL_POOL_SATURATION_CAP_ML = 599_990.8; // z = 599,990,800 / 1,000
export const PLEDGE_INFLUENCE_NUM = 75_375_728n;
export const PLEDGE_INFLUENCE_DEN = 1_000_000_000n;

export const MIN_PLEDGE_ML = 40_000;
export const FEE_BUFFER_PER_POOL_ML = 25;
export const ESTIMATED_NETWORK_FEE_ML = 0.01; // ~0.01 ML tx fee => >= 1 ML keeps fee under 1%
export const UNBONDING_BLOCKS = 7_200; // ~10 days at 120s/block
export const BLOCK_TIME_SECONDS = 120;
export const INDEXER_CACHE_TTL_MS = 120_000; // Align per-pool external indexer refresh with 120s Mintlayer block cadence
export const INDEXER_MAX_POOLS_PER_TICK = 12; // Rolling batch cap per 30s tick so 100-250 pools never hammer indexer or event loop
export const INDEXER_BATCH_CONCURRENCY = 3;
export const INDEXER_BATCH_PACING_MS = 150;
export const AUTOPILOT_MAX_HARVESTS_PER_TICK = 5;
export const AUTOPILOT_HARVEST_PACING_MS = 250;
export const AUTOPILOT_MAX_TRIMS_PER_TICK = 3;
export const AUTOPILOT_TRIM_PACING_MS = 250;
export const SELF_DELEGATION_MAX_ADVANCES_PER_TICK = 4;
export const SELF_DELEGATION_PACING_MS = 150;
export const AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS = 10 * 60_000;
export const AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS = 10 * 60_000;
export const AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS = 60_000;
export const AUTO_FILL_MIN_TARGET_SATURATION_PCT = 50;
export const AUTO_FILL_MAX_TARGET_SATURATION_PCT = 100;
export const AUTO_FILL_DEFAULT_TARGET_SATURATION_PCT = 100;
export const AUTO_FILL_DEFAULT_MIN_BATCH_ML = 100;
export const AUTO_FILL_MAX_MIN_BATCH_ML = 599_990;
export const AUTO_TRIM_DEFAULT_THRESHOLD_ML = 1_000;
export const AUTO_TRIM_MIN_THRESHOLD_ML = 1;
export const AUTO_TRIM_MAX_THRESHOLD_ML = 599_990;
export const AUTO_TRIM_MIN_GAS_UTXO_ML = 0.02;
export const MANUAL_TOPUP_GAS_RESERVE_ML = 0.5;

/**
 * Exact Mintlayer Core `consensus/src/pos/effective_pool_balance.rs` pledge-weighted
 * effective pool balance calculation using exact BigInt atoms (10^11 atoms = 1 ML).
 */
export function computeEffectivePoolBalanceAtoms(
  pledgeAtoms: bigint,
  poolBalanceAtoms: bigint,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): bigint {
  if (poolBalanceAtoms <= 0n || finalSupplyAtoms <= 0n) return 0n;
  const z = finalSupplyAtoms / POOL_SATURATION_K;
  if (z <= 0n) return 0n;
  const clampedPledge =
    pledgeAtoms <= 0n ? 0n : pledgeAtoms > poolBalanceAtoms ? poolBalanceAtoms : pledgeAtoms;
  const sigma = poolBalanceAtoms < z ? poolBalanceAtoms : z;
  const s = clampedPledge < z ? clampedPledge : z;
  const zSq = z * z;
  const term1 = (z - sigma) * s;
  const term2 = (z * sigma - term1) * s;
  const adjNum = (sigma * zSq - term2) * PLEDGE_INFLUENCE_NUM;
  const anAd = PLEDGE_INFLUENCE_DEN + PLEDGE_INFLUENCE_NUM;
  const adjustment = (adjNum / anAd) / zSq;
  const effective = sigma - adjustment;
  return effective > 0n ? effective : 0n;
}

export function computeEffectivePoolBalanceMl(
  operatorPledgeMl: number,
  totalPoolStakedMl: number,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  const effectiveAtoms = computeEffectivePoolBalanceAtoms(
    mlToAtomsFloor(operatorPledgeMl),
    mlToAtomsFloor(totalPoolStakedMl),
    finalSupplyAtoms
  );
  return atomsToMlNumberFloor(effectiveAtoms, 4);
}

/**
 * Computes pool saturation percentage relative to Mintlayer Core's optimal pool threshold
 * `z = final_supply / 1000` (`599,990.8 ML` on Mainnet). Intentionally UNCLAMPED above 100%
 * so oversaturation thresholds (e.g. 105%, 115%, 125%) continue operating accurately.
 */
export function computePoolSaturationPercent(
  totalPoolStakedMl: number,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  if (!Number.isFinite(totalPoolStakedMl) || totalPoolStakedMl <= 0 || finalSupplyAtoms <= 0n) {
    return 0;
  }
  const zAtoms = finalSupplyAtoms / POOL_SATURATION_K;
  if (zAtoms <= 0n) return 0;
  const totalAtoms = mlToAtomsFloor(totalPoolStakedMl);
  // Compute percentage with 2 decimal places (basis points * 100) using exact BigInt division
  const scaledPct = (totalAtoms * 10_000n) / zAtoms;
  return Number(scaledPct) / 100;
}

/**
 * Computes the effective-yield efficiency ratio (`effectivePoolBalance / totalPoolStaked`)
 * in `[0, 1]` using exact Mintlayer Core pledge-weighted BigInt atoms math.
 */
export function computeEffectiveYieldEfficiencyRatio(
  operatorPledgeMl: number,
  totalPoolStakedMl: number,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  const totalAtoms = mlToAtomsFloor(totalPoolStakedMl);
  if (totalAtoms <= 0n) return 0;
  const effectiveAtoms = computeEffectivePoolBalanceAtoms(
    mlToAtomsFloor(operatorPledgeMl),
    totalAtoms,
    finalSupplyAtoms
  );
  // Scale by 1,000,000 in BigInt for 6-decimal precision without losing safe integer range
  const ratioScaled = (effectiveAtoms * 1_000_000n) / totalAtoms;
  return Math.max(0, Math.min(1, Number(ratioScaled) / 1_000_000));
}

/**
 * Computes the whole-ML auto-fill stake ceiling for a pool given target saturation % (50..100%)
 * and the pool's oversaturationThresholdPct, anchored to Mintlayer Core's optimal cap
 * z = final_supply / 1000 (599,990.8 ML on Mainnet -> 599,990 ML at 100% = 99.99%).
 * Strictly stays below 100% optimal dilution and below the pool's oversaturation trigger.
 */
export function computeAutoFillCapMlForPool(
  targetSaturationPct: number,
  oversaturationThresholdPct?: number | null,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  if (finalSupplyAtoms <= 0n) return 0;
  const zAtoms = finalSupplyAtoms / POOL_SATURATION_K;
  if (zAtoms <= 0n) return 0;
  const safeTarget = Number.isFinite(targetSaturationPct)
    ? Math.max(
        AUTO_FILL_MIN_TARGET_SATURATION_PCT,
        Math.min(AUTO_FILL_MAX_TARGET_SATURATION_PCT, targetSaturationPct)
      )
    : AUTO_FILL_DEFAULT_TARGET_SATURATION_PCT;
  const hasOversat =
    typeof oversaturationThresholdPct === 'number' &&
    Number.isFinite(oversaturationThresholdPct) &&
    oversaturationThresholdPct > 0;
  const effectivePct = hasOversat ? Math.min(safeTarget, oversaturationThresholdPct) : safeTarget;
  if (effectivePct <= 0) return 0;
  const scaledPctBp = BigInt(Math.round(effectivePct * 100));
  const rawCapAtoms = (zAtoms * scaledPctBp) / 10_000n;
  let capMl = Math.floor(atomsToMlNumberFloor(rawCapAtoms, 6));
  while (capMl > 0 && computePoolSaturationPercent(capMl, finalSupplyAtoms) >= 100) {
    capMl -= 1;
  }
  if (hasOversat) {
    while (
      capMl > 0 &&
      computePoolSaturationPercent(capMl, finalSupplyAtoms) >= oversaturationThresholdPct
    ) {
      capMl -= 1;
    }
  }
  return Math.max(0, capMl);
}

/**
 * Computes remaining BigInt-atom headroom below a pool's auto-fill saturation cap,
 * accounting for any already-queued or uncredited pending self-delegation target atoms.
 * Remaining headroom under 1 ML is treated as 0 (effectively filled; avoids dust txs).
 */
export function computePoolFillHeadroomAtoms(
  poolTotalStakeMl: number,
  targetSaturationPct: number,
  oversaturationThresholdPct?: number | null,
  queuedAdditionalAtoms: bigint = 0n,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): {
  capMl: number;
  capAtoms: bigint;
  remainingAtoms: bigint;
  remainingMl: number;
} {
  const capMl = computeAutoFillCapMlForPool(
    targetSaturationPct,
    oversaturationThresholdPct,
    finalSupplyAtoms
  );
  const capAtoms = mlToAtomsFloor(capMl);
  const currentAtoms = mlToAtomsFloor(poolTotalStakeMl);
  const projectedAtoms = currentAtoms + (queuedAdditionalAtoms > 0n ? queuedAdditionalAtoms : 0n);
  const rawRemaining = capAtoms > projectedAtoms ? capAtoms - projectedAtoms : 0n;
  const remainingAtoms = rawRemaining >= ATOMS_PER_ML ? rawRemaining : 0n;
  return {
    capMl,
    capAtoms,
    remainingAtoms,
    remainingMl: atomsToMlNumberFloor(remainingAtoms, 6),
  };
}

export interface AutoTrimPlanAtoms {
  capMl: number;
  capAtoms: bigint;
  totalStakeAtoms: bigint;
  excessAtoms: bigint;
  thresholdAtoms: bigint;
  liveDelegationAtoms: bigint;
  trimAtoms: bigint;
  trimMl: number;
  useFullSweep: boolean;
  shouldTrim: boolean;
  skipReason: 'none' | 'below_threshold' | 'no_self_delegation' | 'below_min_unit';
}

/**
 * Computes the exact BigInt-atom Auto-Trim withdrawal plan for an active pool whose total stake
 * exceeds its target saturation cap (`computeAutoFillCapMlForPool`).
 *
 * Guarantees:
 * - Never withdraws more than `excessAtoms`, so post-trim `totalStakeAtoms >= capAtoms` strictly,
 *   preventing any Auto-Fill <-> Auto-Trim oscillation.
 * - Adjusts `poolTotalStakeMl` conservatively downward if `liveDelegationAtoms < cachedDelegationAtoms`
 *   so stale cached totals can never over-trim below cap.
 * - Uses partial `delegation_withdraw` (6-decimal floor) when remaining self-delegation exceeds
 *   `excessAtoms`, and switches to `staking_sweep_delegation` (`useFullSweep: true`) when
 *   draining the entire remaining `liveDelegationAtoms <= excessAtoms` (>= 1 ML).
 */
export function computeAutoTrimPlanAtoms(opts: {
  poolTotalStakeMl: number;
  livePoolTotalStakeAtoms?: bigint | null;
  liveDelegationAtoms: bigint;
  totalLiveOwnDelegationAtoms?: bigint;
  cachedDelegationAtoms?: bigint;
  targetSaturationPct: number;
  oversaturationThresholdPct?: number | null;
  autoTrimThresholdMl: number;
  allowMinUnitRescue?: boolean;
  finalSupplyAtoms?: bigint;
}): AutoTrimPlanAtoms {
  const finalSupplyAtoms = opts.finalSupplyAtoms ?? MAINNET_FINAL_SUPPLY_ATOMS;
  const capMl = computeAutoFillCapMlForPool(
    opts.targetSaturationPct,
    opts.oversaturationThresholdPct,
    finalSupplyAtoms
  );
  const capAtoms = mlToAtomsFloor(capMl);
  const liveDelegationAtoms = opts.liveDelegationAtoms > 0n ? opts.liveDelegationAtoms : 0n;
  const totalLiveOwnAtoms =
    opts.totalLiveOwnDelegationAtoms !== undefined
      ? opts.totalLiveOwnDelegationAtoms > 0n
        ? opts.totalLiveOwnDelegationAtoms
        : 0n
      : liveDelegationAtoms;
  const reportedTotalAtoms = mlToAtomsFloor(opts.poolTotalStakeMl);
  let totalStakeAtoms =
    opts.livePoolTotalStakeAtoms !== undefined &&
    opts.livePoolTotalStakeAtoms !== null &&
    opts.livePoolTotalStakeAtoms > 0n
      ? opts.livePoolTotalStakeAtoms
      : reportedTotalAtoms;
  if (
    (opts.livePoolTotalStakeAtoms === undefined ||
      opts.livePoolTotalStakeAtoms === null ||
      opts.livePoolTotalStakeAtoms <= 0n) &&
    opts.cachedDelegationAtoms !== undefined &&
    opts.cachedDelegationAtoms > totalLiveOwnAtoms
  ) {
    const dropAtoms = opts.cachedDelegationAtoms - totalLiveOwnAtoms;
    totalStakeAtoms = reportedTotalAtoms > dropAtoms ? reportedTotalAtoms - dropAtoms : 0n;
  }
  const excessAtoms = totalStakeAtoms > capAtoms ? totalStakeAtoms - capAtoms : 0n;
  const safeThresholdMl = Number.isFinite(opts.autoTrimThresholdMl)
    ? Math.max(
        AUTO_TRIM_MIN_THRESHOLD_ML,
        Math.min(AUTO_TRIM_MAX_THRESHOLD_ML, opts.autoTrimThresholdMl)
      )
    : AUTO_TRIM_DEFAULT_THRESHOLD_ML;
  const thresholdAtoms = mlToAtomsFloor(safeThresholdMl);

  // When rescuing an expiring OVERSATURATED_HOLD pool whose live total stake is >= oversaturationThresholdPct
  // yet its excess above integer capMl is strictly in (0, 1) ML (e.g., 599,990.80 ML = 100.00% vs cap 599,990 ML),
  // rounding the rescue withdrawal up to exact 1 ML (ATOMS_PER_ML) drops the pool below oversaturation while
  // leaving (1 - excess) < 1 ML below cap, so computePoolFillHeadroomAtoms still returns 0n (zero oscillation).
  const hasOversatThreshold =
    typeof opts.oversaturationThresholdPct === 'number' &&
    Number.isFinite(opts.oversaturationThresholdPct) &&
    opts.oversaturationThresholdPct > 0;
  const minUnitRescueActive =
    opts.allowMinUnitRescue === true &&
    hasOversatThreshold &&
    excessAtoms > 0n &&
    excessAtoms < ATOMS_PER_ML &&
    computePoolSaturationPercent(
      atomsToMlNumberFloor(totalStakeAtoms, 6),
      finalSupplyAtoms
    ) >= (opts.oversaturationThresholdPct as number);

  if (excessAtoms < thresholdAtoms && !minUnitRescueActive) {
    return {
      capMl,
      capAtoms,
      totalStakeAtoms,
      excessAtoms,
      thresholdAtoms,
      liveDelegationAtoms,
      trimAtoms: 0n,
      trimMl: 0,
      useFullSweep: false,
      shouldTrim: false,
      skipReason: 'below_threshold',
    };
  }

  if (liveDelegationAtoms <= 0n) {
    return {
      capMl,
      capAtoms,
      totalStakeAtoms,
      excessAtoms,
      thresholdAtoms,
      liveDelegationAtoms,
      trimAtoms: 0n,
      trimMl: 0,
      useFullSweep: false,
      shouldTrim: false,
      skipReason: 'no_self_delegation',
    };
  }

  const effectiveTargetTrimAtoms = minUnitRescueActive ? ATOMS_PER_ML : excessAtoms;

  if (liveDelegationAtoms <= effectiveTargetTrimAtoms) {
    if (liveDelegationAtoms < ATOMS_PER_ML) {
      return {
        capMl,
        capAtoms,
        totalStakeAtoms,
        excessAtoms,
        thresholdAtoms,
        liveDelegationAtoms,
        trimAtoms: 0n,
        trimMl: 0,
        useFullSweep: false,
        shouldTrim: false,
        skipReason: 'below_min_unit',
      };
    }
    return {
      capMl,
      capAtoms,
      totalStakeAtoms,
      excessAtoms,
      thresholdAtoms,
      liveDelegationAtoms,
      trimAtoms: liveDelegationAtoms,
      trimMl: atomsToMlNumberFloor(liveDelegationAtoms, 6),
      useFullSweep: true,
      shouldTrim: true,
      skipReason: 'none',
    };
  }

  const trimDecimal = atomsToFixedDecimal(effectiveTargetTrimAtoms, 6);
  const flooredTrimAtoms = mlToAtomsFloor(trimDecimal);
  const trimMl = Number(trimDecimal);
  if (flooredTrimAtoms < ATOMS_PER_ML || !Number.isFinite(trimMl) || trimMl < 1) {
    return {
      capMl,
      capAtoms,
      totalStakeAtoms,
      excessAtoms,
      thresholdAtoms,
      liveDelegationAtoms,
      trimAtoms: 0n,
      trimMl: 0,
      useFullSweep: false,
      shouldTrim: false,
      skipReason: 'below_min_unit',
    };
  }

  return {
    capMl,
    capAtoms,
    totalStakeAtoms,
    excessAtoms,
    thresholdAtoms,
    liveDelegationAtoms,
    trimAtoms: flooredTrimAtoms,
    trimMl,
    useFullSweep: false,
    shouldTrim: true,
    skipReason: 'none',
  };
}

export function extractRpcTransactionFeeMl(rpcResult: unknown): number | null {
  if (!rpcResult || typeof rpcResult !== 'object' || Array.isArray(rpcResult)) {
    return null;
  }
  const rec = rpcResult as Record<string, unknown>;
  const candidates: unknown[] = [
    rec.fee,
    rec.tx_fee,
    rec.txFee,
    rec.network_fee,
    rec.networkFee,
    rec.fees,
    rec.fee_ml,
    rec.feeMl,
  ];
  for (const cand of candidates) {
    const atoms = parseDecimalToAtoms(cand);
    if (atoms !== null) {
      return atomsToMlNumberFloor(atoms, 6);
    }
  }
  if (rec.fee_atoms !== undefined || rec.feeAtoms !== undefined) {
    const rawAtoms = String(rec.fee_atoms ?? rec.feeAtoms ?? '').trim();
    if (/^\d+$/.test(rawAtoms)) {
      return atomsToMlNumberFloor(BigInt(rawAtoms), 6);
    }
  }
  return null;
}

/**
 * Strict loopback-only bind validator (`127.0.0.1:<port>`). Fails closed on any non-loopback,
 * wildcard (`0.0.0.0`), hostname, or malformed bind string — never silently falls back to default ports.
 */
export function validateLocalLoopbackBindAddress(
  bindRaw: string | undefined
): { ok: true; host: '127.0.0.1'; port: number } | { ok: false; error: string } {
  const trimmed = (bindRaw || '').trim();
  const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Refused non-loopback or invalid local RPC bind address "${trimmed || '(empty)'}" — must be strictly 127.0.0.1:<port>.`,
    };
  }
  const port = Number.parseInt(match[1], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      error: `Refused out-of-range local RPC port in "${trimmed}".`,
    };
  }
  return { ok: true, host: '127.0.0.1', port };
}

export function isStrictLoopbackRpcEnvUrl(rawEnvUrl: string | undefined): boolean {
  const trimmed = (rawEnvUrl || '').trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CHARSET_MAP: Record<string, number> = {};
for (let i = 0; i < BECH32_CHARSET.length; i += 1) {
  BECH32_CHARSET_MAP[BECH32_CHARSET[i]] = i;
}

function expandScientificDecimalString(raw: string): string | null {
  const m = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(raw);
  if (!m) return null;
  const intPart = m[1];
  const fracPart = m[2] || '';
  const exp = Number.parseInt(m[3], 10);
  if (!Number.isInteger(exp) || exp > 100 || exp < -100) return null;
  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

export function mlToAtomsFloor(raw: number | string | null | undefined): bigint {
  if (raw === null || raw === undefined) return 0n;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0n;
    const str = String(raw);
    const expanded = /[eE]/.test(str) ? expandScientificDecimalString(str) : str;
    return expanded ? mlToAtomsFloor(expanded) : 0n;
  }
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return 0n;
  const normalized = /[eE]/.test(clean) ? (expandScientificDecimalString(clean) ?? '') : clean;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!m) {
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? mlToAtomsFloor(n) : 0n;
  }
  const whole = BigInt(m[1]);
  const fracRaw = (m[2] || '').slice(0, ML_ATOM_DECIMALS).padEnd(ML_ATOM_DECIMALS, '0');
  return whole * ATOMS_PER_ML + BigInt(fracRaw);
}

export function atomsToFixedDecimal(atoms: bigint, maxDecimals = 6): string {
  if (atoms <= 0n) return '0';
  const clampedDec = Math.max(0, Math.min(ML_ATOM_DECIMALS, maxDecimals));
  const dropFactor = 10n ** BigInt(ML_ATOM_DECIMALS - clampedDec);
  const floored = atoms / dropFactor;
  if (floored <= 0n) return '0';
  if (clampedDec === 0) return floored.toString();
  const scale = 10n ** BigInt(clampedDec);
  const whole = floored / scale;
  const frac = (floored % scale).toString().padStart(clampedDec, '0').replace(/0+$/, '');
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

export function atomsToMlNumberFloor(atoms: bigint, maxDecimals = 6): number {
  return Number(atomsToFixedDecimal(atoms, maxDecimals));
}

export function decodeBech32mPayloadHex(addr: string): string | null {
  const lower = (addr || '').trim().toLowerCase();
  const sepIdx = lower.lastIndexOf('1');
  if (sepIdx < 1 || sepIdx + 7 > lower.length) return null;
  const dataPart = lower.slice(sepIdx + 1, -6);
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < dataPart.length; i += 1) {
    const val = BECH32_CHARSET_MAP[dataPart[i]];
    if (val === undefined) return null;
    acc = (acc << 5) | val;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  if (bytes.length < 20) return null;
  return Buffer.from(bytes).toString('hex');
}

export function readScaleCompact(
  buf: Buffer,
  offset: number
): { value: bigint; nextOffset: number } | null {
  if (offset < 0 || offset >= buf.length) return null;
  const first = buf[offset];
  const mode = first & 0b11;
  if (mode === 0) {
    return { value: BigInt(first >>> 2), nextOffset: offset + 1 };
  }
  if (mode === 1) {
    if (offset + 2 > buf.length) return null;
    const raw = buf.readUInt16LE(offset);
    return { value: BigInt(raw >>> 2), nextOffset: offset + 2 };
  }
  if (mode === 2) {
    if (offset + 4 > buf.length) return null;
    const raw = buf.readUInt32LE(offset);
    return { value: BigInt(raw >>> 2), nextOffset: offset + 4 };
  }
  const byteLen = (first >>> 2) + 4;
  if (byteLen > 32 || offset + 1 + byteLen > buf.length) return null;
  let val = 0n;
  for (let i = 0; i < byteLen; i += 1) {
    val |= BigInt(buf[offset + 1 + i]) << BigInt(i * 8);
  }
  return { value: val, nextOffset: offset + 1 + byteLen };
}

export function encodeScaleCompactSmall(value: number): string {
  if (value < 0 || value >= 16_384) {
    throw new Error(`Unsupported small SCALE compact length: ${value}`);
  }
  if (value < 64) {
    return Buffer.from([(value << 2) & 0xff]).toString('hex');
  }
  const b = Buffer.alloc(2);
  b.writeUInt16LE(((value << 2) | 0b01) & 0xffff, 0);
  return b.toString('hex');
}

/**
 * Extracts the exact SCALE-serialized `Transaction::V1` body bytes (`0x01 ...`) from a
 * Mintlayer `PartiallySignedTransaction::V1` (`0x40 || txBytes || witnesses(Option::None) || ...`).
 * Verifies the exact transaction boundary against the trailing unsigned `witnesses` vector
 * (`Compact(numInputs) + 0x00 * numInputs`) immediately following `txEnd`.
 */
export function extractScaleV1TransactionBodyFromPtx(
  ptxBuf: Buffer,
  expectedDestCoreHex?: string | null
): { txBodyHex: string; numInputs: number } | null {
  if (ptxBuf.length < 10 || ptxBuf[0] !== 0x40 || ptxBuf[1] !== 0x01) {
    return null;
  }

  const parseDestination = (start: number): number | null => {
    let pos = start;
    if (pos >= ptxBuf.length) return null;
    const destTag = ptxBuf[pos++];
    if (destTag === 0x00) {
      return pos; // AnyoneCanSpend
    }
    if (destTag === 0x01 || destTag === 0x04) {
      // PublicKeyHash (0x01) or ClassicMultisig (0x04): 20 bytes
      return pos + 20 <= ptxBuf.length ? pos + 20 : null;
    }
    if (destTag === 0x02) {
      // PublicKey (0x02): 1-byte key kind (0x00) + 33-byte compressed key
      if (pos + 34 > ptxBuf.length || ptxBuf[pos] !== 0x00) return null;
      return pos + 34;
    }
    if (destTag === 0x03) {
      // ScriptHash (0x03): 32 bytes
      return pos + 32 <= ptxBuf.length ? pos + 32 : null;
    }
    return null;
  };

  const parseTimeLock = (start: number, timelockCompact: boolean): number | null => {
    let pos = start;
    if (pos >= ptxBuf.length) return null;
    const lockTag = ptxBuf[pos++];
    if (lockTag > 0x03) return null;
    if (timelockCompact) {
      const lockVal = readScaleCompact(ptxBuf, pos);
      if (!lockVal) return null;
      return lockVal.nextOffset;
    }
    return pos + 8 <= ptxBuf.length ? pos + 8 : null;
  };

  const tryParse = (
    flagsCompact: boolean,
    destBeforeTimelock: boolean,
    timelockCompact: boolean
  ): { txBodyHex: string; numInputs: number } | null => {
    let pos = 2; // right after 0x40 (PTX V1) and 0x01 (Transaction::V1)
    if (flagsCompact) {
      const flags = readScaleCompact(ptxBuf, pos);
      if (!flags) return null;
      pos = flags.nextOffset;
    } else {
      pos += 16; // fixed 16-byte LE u128 flags
      if (pos > ptxBuf.length) return null;
    }

    const inputsCount = readScaleCompact(ptxBuf, pos);
    if (!inputsCount || inputsCount.value < 1n || inputsCount.value > 64n) return null;
    const numInputs = Number(inputsCount.value);
    pos = inputsCount.nextOffset;

    for (let i = 0; i < numInputs; i += 1) {
      if (pos >= ptxBuf.length) return null;
      const inputTag = ptxBuf[pos++];
      if (inputTag !== 0x00) return null; // Cold decommission strictly uses TxInput::Utxo
      if (pos >= ptxBuf.length) return null;
      const sourceTag = ptxBuf[pos++];
      if (sourceTag !== 0x00 && sourceTag !== 0x01) return null; // Transaction (0) or BlockReward (1)
      pos += 32 + 4; // 32-byte H256 source_id + 4-byte LE output_index
      if (pos > ptxBuf.length) return null;
    }

    const outputsCount = readScaleCompact(ptxBuf, pos);
    if (!outputsCount || outputsCount.value < 1n || outputsCount.value > 64n) return null;
    const numOutputs = Number(outputsCount.value);
    pos = outputsCount.nextOffset;

    for (let j = 0; j < numOutputs; j += 1) {
      if (pos >= ptxBuf.length) return null;
      const outputTag = ptxBuf[pos++];
      if (outputTag !== 0x00 && outputTag !== 0x01) return null; // Transfer (0) or LockThenTransfer (1)

      // OutputValue
      if (pos >= ptxBuf.length) return null;
      const valueTag = ptxBuf[pos++];
      if (valueTag === 0x00) {
        const amt = readScaleCompact(ptxBuf, pos);
        if (!amt) return null;
        pos = amt.nextOffset;
      } else if (valueTag === 0x02) {
        pos += 32; // TokenId
        const amt = readScaleCompact(ptxBuf, pos);
        if (!amt) return null;
        pos = amt.nextOffset;
      } else {
        return null;
      }

      if (outputTag === 0x00) {
        const afterDest = parseDestination(pos);
        if (afterDest === null) return null;
        pos = afterDest;
      } else if (destBeforeTimelock) {
        const afterDest = parseDestination(pos);
        if (afterDest === null) return null;
        const afterLock = parseTimeLock(afterDest, timelockCompact);
        if (afterLock === null) return null;
        pos = afterLock;
      } else {
        const afterLock = parseTimeLock(pos, timelockCompact);
        if (afterLock === null) return null;
        const afterDest = parseDestination(afterLock);
        if (afterDest === null) return null;
        pos = afterDest;
      }
    }

    const txEnd = pos;
    // Verify unsigned witnesses vector right at txEnd: Compact(numInputs) + numInputs * 0x00 (Option::None)
    const witCount = readScaleCompact(ptxBuf, txEnd);
    if (!witCount || Number(witCount.value) !== numInputs) return null;
    const witStart = witCount.nextOffset;
    const afterWitnesses = witStart + numInputs;
    if (afterWitnesses > ptxBuf.length) return null;
    for (let k = 0; k < numInputs; k += 1) {
      if (ptxBuf[witStart + k] !== 0x00) return null;
    }
    // If trailing input_utxos metadata is present, verify its length prefix also equals numInputs
    if (afterWitnesses < ptxBuf.length) {
      const utxosCount = readScaleCompact(ptxBuf, afterWitnesses);
      if (!utxosCount || Number(utxosCount.value) !== numInputs) return null;
    }

    const txBodyHex = ptxBuf.subarray(1, txEnd).toString('hex');
    if (expectedDestCoreHex && !txBodyHex.includes(expectedDestCoreHex)) {
      return null;
    }
    return { txBodyHex, numInputs };
  };

  for (const flagsCompact of [true, false]) {
    for (const destBeforeTimelock of [true, false]) {
      for (const timelockCompact of [true, false]) {
        const parsed = tryParse(flagsCompact, destBeforeTimelock, timelockCompact);
        if (parsed) return parsed;
      }
    }
  }
  return null;
}
