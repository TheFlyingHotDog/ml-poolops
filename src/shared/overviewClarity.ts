import type {
  OrchestratorState,
  StakingPool,
  UnstakeSelfDelegationMode,
} from './types';

export const PROTOCOL_MIN_PLEDGE_ML = 40_000;
export const PROTOCOL_DEFAULT_FEE_BUFFER_ML = 25;
export const PROTOCOL_MIN_LAUNCH_THRESHOLD_ML =
  PROTOCOL_MIN_PLEDGE_ML + PROTOCOL_DEFAULT_FEE_BUFFER_ML;
export const MAX_LAUNCH_THRESHOLD_ML = 100_000_000;
export const MAX_HARVEST_THRESHOLD_ML = 10_000_000;
export const MAX_CONFIG_STAKE_ML = 100_000_000;
export const MIN_HARVEST_THRESHOLD_ML = 1;
export const MIN_BASE_ML_USD_PRICE = 0.0001;
export const MAX_BASE_ML_USD_PRICE = 100_000;
export const OPTIMAL_POOL_SATURATION_CAP_ML_UI = 599_990.8;
export const MIN_AUTO_FILL_SATURATION_PCT = 50;
export const MAX_AUTO_FILL_SATURATION_PCT = 100;
export const MIN_AUTO_FILL_BATCH_ML = 1;
export const MAX_AUTO_FILL_BATCH_ML = 599_990;
export const MIN_AUTO_TRIM_THRESHOLD_ML = 1;
export const MAX_AUTO_TRIM_THRESHOLD_ML = 599_990;
export const DEFAULT_AUTO_TRIM_THRESHOLD_ML = 1_000;
export const MANUAL_TOPUP_MIN_ML = 1;
export const MANUAL_TOPUP_MAX_ML = 599_990_800;
export const MANUAL_TOPUP_GAS_RESERVE_ML_UI = 0.5;
export const MANUAL_UNSTAKE_MIN_ML = 1;
export const MANUAL_UNSTAKE_MAX_ML = 599_990_800;

export type OperatorGuideTopic =
  | 'strategies'
  | 'launch-vs-deploy'
  | 'thresholds-vs-defaults'
  | 'compounding-vs-harvest'
  | 'cold-safety';

export interface PoolDeployBreakdown {
  source: 'launch_ready' | 'manual_deploy';
  poolCount: number;
  pledgePerPoolMl: number;
  selfDelegationPerPoolMl: number;
  feeBufferPerPoolMl: number;
  totalPerPoolMl: number;
  totalAllPoolsMl: number;
  costPerBlockMl: number;
  marginRatioPct: number;
  coldDecommissionAddress: string;
  hasColdAddress: boolean;
}

export interface LaunchVsManualComparison {
  differsInPledge: boolean;
  differsInSelfDelegation: boolean;
  differsInAnyStake: boolean;
  launchPledgeMl: number;
  manualPledgeMl: number;
  launchSelfDelegationMl: number;
  manualSelfDelegationMl: number;
  launchTotalPerPoolMl: number;
  manualTotalPerPoolMl: number;
}

export interface NumericValidationSuccess {
  ok: true;
  value: number;
  derivedSelfDelegationMl?: number;
}

export interface NumericValidationFailure {
  ok: false;
  reason: 'empty' | 'not_finite' | 'below_min' | 'above_max';
  message: string;
  suggestedValue?: number;
}

export type NumericValidationResult = NumericValidationSuccess | NumericValidationFailure;

export interface HundredPercentMarginNote {
  show: boolean;
  reason: 'none' | 'default_and_pools' | 'default_only' | 'pools_only' | 'draft_only';
  affectedActivePoolCount: number;
  headline: string;
  detail: string;
}

export function getFeeBufferPerPoolMl(state: Pick<OrchestratorState, 'vault'>): number {
  const raw = state.vault?.feeBufferPerPoolMl;
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? raw
    : PROTOCOL_DEFAULT_FEE_BUFFER_ML;
}

export function getMinLaunchFloorMl(
  state: Pick<OrchestratorState, 'rewardStrategy' | 'vault'>
): number {
  const raw = state.rewardStrategy?.minLaunchThresholdMl;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= PROTOCOL_MIN_PLEDGE_ML) {
    return raw;
  }
  return PROTOCOL_MIN_PLEDGE_ML + getFeeBufferPerPoolMl(state);
}

/**
 * Exact pre-broadcast breakdown for "Launch Ready Pool" (Compound & Auto-Grow -> Notify & Hold).
 * Mirrors MainnetAutopilotService.computeLaunchPlan & tryAutoSpawnPoolFromReserveUnlocked:
 * - Operator Pledge is always fixed at 40,000 ML.
 * - Self-Delegation is (customLaunchThresholdMl - minLaunchThresholdMl), floored at 0 ML.
 * - Fee Buffer is 25 ML (from vault.feeBufferPerPoolMl).
 * - Cost per Block and Margin Ratio come from globalConfig saved defaults.
 * - Cold Decommission Destination comes from vault.coldDecommissionAddress.
 */
export function buildLaunchReadyBreakdown(
  state: Pick<OrchestratorState, 'rewardStrategy' | 'globalConfig' | 'vault'>
): PoolDeployBreakdown {
  const rs = state.rewardStrategy;
  const cfg = state.globalConfig;
  const feeBufferPerPoolMl = getFeeBufferPerPoolMl(state);
  const minFloorMl = getMinLaunchFloorMl(state);
  const clampedThresholdMl = Math.max(
    minFloorMl,
    Number.isFinite(rs.customLaunchThresholdMl) ? rs.customLaunchThresholdMl : minFloorMl
  );
  const selfDelegationPerPoolMl = Math.max(
    0,
    Number((clampedThresholdMl - minFloorMl).toFixed(2))
  );
  const poolCount = Math.max(1, Math.round(rs.readyPoolsCount || 1));
  const pledgePerPoolMl = PROTOCOL_MIN_PLEDGE_ML;
  const totalPerPoolMl = Number(
    (pledgePerPoolMl + selfDelegationPerPoolMl + feeBufferPerPoolMl).toFixed(2)
  );
  const totalAllPoolsMl = Number((totalPerPoolMl * poolCount).toFixed(2));
  const coldDecommissionAddress = (state.vault.coldDecommissionAddress || '').trim();

  return {
    source: 'launch_ready',
    poolCount,
    pledgePerPoolMl,
    selfDelegationPerPoolMl,
    feeBufferPerPoolMl,
    totalPerPoolMl,
    totalAllPoolsMl,
    costPerBlockMl: cfg.defaultCostPerBlockMl,
    marginRatioPct: cfg.defaultMarginRatioPct,
    coldDecommissionAddress,
    hasColdAddress: coldDecommissionAddress.length > 0,
  };
}

/**
 * Exact pre-broadcast breakdown for "Deploy Mainnet Pool" (manual deploy button).
 * Mirrors CommandCenter.handleConfirmDeployMainnetPool & MainnetAutopilotService.createMainnetPoolConfirmed:
 * - Always deploys 1 pool using globalConfig saved defaults (Default Pledge + Default Self-Delegation + 25 ML fee buffer).
 */
export function buildManualDeployBreakdown(
  state: Pick<OrchestratorState, 'globalConfig' | 'vault'>
): PoolDeployBreakdown {
  const cfg = state.globalConfig;
  const feeBufferPerPoolMl = getFeeBufferPerPoolMl(state);
  const pledgePerPoolMl = Math.max(
    PROTOCOL_MIN_PLEDGE_ML,
    Number.isFinite(cfg.defaultPledgeMl) ? cfg.defaultPledgeMl : PROTOCOL_MIN_PLEDGE_ML
  );
  const selfDelegationPerPoolMl =
    Number.isFinite(cfg.defaultSelfDelegationMl) && cfg.defaultSelfDelegationMl > 0
      ? cfg.defaultSelfDelegationMl
      : 0;
  const totalPerPoolMl = Number(
    (pledgePerPoolMl + selfDelegationPerPoolMl + feeBufferPerPoolMl).toFixed(2)
  );
  const coldDecommissionAddress = (state.vault.coldDecommissionAddress || '').trim();

  return {
    source: 'manual_deploy',
    poolCount: 1,
    pledgePerPoolMl,
    selfDelegationPerPoolMl,
    feeBufferPerPoolMl,
    totalPerPoolMl,
    totalAllPoolsMl: totalPerPoolMl,
    costPerBlockMl: cfg.defaultCostPerBlockMl,
    marginRatioPct: cfg.defaultMarginRatioPct,
    coldDecommissionAddress,
    hasColdAddress: coldDecommissionAddress.length > 0,
  };
}

export function compareLaunchVsManualDeploy(
  state: Pick<OrchestratorState, 'rewardStrategy' | 'globalConfig' | 'vault'>
): LaunchVsManualComparison {
  const launch = buildLaunchReadyBreakdown(state);
  const manual = buildManualDeployBreakdown(state);
  const differsInPledge = Math.abs(launch.pledgePerPoolMl - manual.pledgePerPoolMl) > 1e-6;
  const differsInSelfDelegation =
    Math.abs(launch.selfDelegationPerPoolMl - manual.selfDelegationPerPoolMl) > 1e-6;

  return {
    differsInPledge,
    differsInSelfDelegation,
    differsInAnyStake: differsInPledge || differsInSelfDelegation,
    launchPledgeMl: launch.pledgePerPoolMl,
    manualPledgeMl: manual.pledgePerPoolMl,
    launchSelfDelegationMl: launch.selfDelegationPerPoolMl,
    manualSelfDelegationMl: manual.selfDelegationPerPoolMl,
    launchTotalPerPoolMl: launch.totalPerPoolMl,
    manualTotalPerPoolMl: manual.totalPerPoolMl,
  };
}

export function validateLaunchThresholdInput(
  rawText: string,
  minFloorMl: number,
  savedValueMl: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  const safeMin =
    Number.isFinite(minFloorMl) && minFloorMl >= PROTOCOL_MIN_PLEDGE_ML
      ? minFloorMl
      : PROTOCOL_MIN_LAUNCH_THRESHOLD_ML;
  const savedLabel = `${savedValueMl.toLocaleString()} ML`;

  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Not saved — enter at least ${safeMin.toLocaleString()} ML (40,000 ML pledge + ${safeMin - PROTOCOL_MIN_PLEDGE_ML} ML fee buffer). Kept saved value: ${savedLabel}.`,
      suggestedValue: safeMin,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: `Not saved — enter a valid number of at least ${safeMin.toLocaleString()} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: safeMin,
    };
  }
  if (parsed < safeMin) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Not saved — minimum is ${safeMin.toLocaleString()} ML (40,000 ML pledge + ${safeMin - PROTOCOL_MIN_PLEDGE_ML} ML fee buffer). Kept saved value: ${savedLabel}.`,
      suggestedValue: safeMin,
    };
  }
  if (parsed > MAX_LAUNCH_THRESHOLD_ML) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Not saved — maximum is ${MAX_LAUNCH_THRESHOLD_ML.toLocaleString()} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_LAUNCH_THRESHOLD_ML,
    };
  }
  const normalized = parsed >= 10 ? Math.round(parsed) : Number(parsed.toFixed(2));
  const derivedSelfDelegationMl = Math.max(0, Number((normalized - safeMin).toFixed(2)));
  return {
    ok: true,
    value: normalized,
    derivedSelfDelegationMl,
  };
}

export function validateHarvestThresholdInput(
  rawText: string,
  savedValueMl: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  const savedLabel = `${savedValueMl.toLocaleString()} ML`;

  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Not saved — enter at least ${MIN_HARVEST_THRESHOLD_ML} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_HARVEST_THRESHOLD_ML,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: `Not saved — enter a valid number (${MIN_HARVEST_THRESHOLD_ML} ML or higher). Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_HARVEST_THRESHOLD_ML,
    };
  }
  if (parsed < MIN_HARVEST_THRESHOLD_ML) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Not saved — minimum is ${MIN_HARVEST_THRESHOLD_ML} ML (keeps network fee under ~1%). Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_HARVEST_THRESHOLD_ML,
    };
  }
  if (parsed > MAX_HARVEST_THRESHOLD_ML) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Not saved — maximum is ${MAX_HARVEST_THRESHOLD_ML.toLocaleString()} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_HARVEST_THRESHOLD_ML,
    };
  }
  const normalized = parsed >= 10 ? Math.round(parsed) : Number(parsed.toFixed(2));
  return { ok: true, value: normalized };
}

export function validateBaseMlPriceInput(
  rawText: string,
  savedValueUsd: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  const savedLabel = `$${savedValueUsd.toFixed(4)}`;

  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Not saved — enter a USD price between $${MIN_BASE_ML_USD_PRICE} and $${MAX_BASE_ML_USD_PRICE.toLocaleString()}. Kept saved value: ${savedLabel}.`,
      suggestedValue: savedValueUsd,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: `Not saved — enter a valid USD price. Kept saved value: ${savedLabel}.`,
      suggestedValue: savedValueUsd,
    };
  }
  if (parsed < MIN_BASE_ML_USD_PRICE) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Not saved — minimum price is $${MIN_BASE_ML_USD_PRICE}. Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_BASE_ML_USD_PRICE,
    };
  }
  if (parsed > MAX_BASE_ML_USD_PRICE) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Not saved — maximum price is $${MAX_BASE_ML_USD_PRICE.toLocaleString()}. Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_BASE_ML_USD_PRICE,
    };
  }
  return { ok: true, value: Number(parsed.toFixed(6)) };
}

export interface NormalizedCalcFieldResult {
  value: number;
  adjusted: boolean;
  notice: string | null;
}

/**
 * Normalizes Yield & Fee Calculator Saved Default Pool Parameters to match backend
 * server.ts + orchestratorEngine.ts validation & rounding exactly.
 */
export function normalizeCalcPledgeInput(
  rawText: string,
  fallbackPledgeMl: number
): NormalizedCalcFieldResult {
  const trimmed = rawText.trim();
  const safeFallback = Math.max(
    PROTOCOL_MIN_PLEDGE_ML,
    Math.min(MAX_CONFIG_STAKE_ML, Math.round(fallbackPledgeMl || PROTOCOL_MIN_PLEDGE_ML))
  );
  if (trimmed === '') {
    return {
      value: safeFallback,
      adjusted: true,
      notice: `Default Pledge restored to ${safeFallback.toLocaleString()} ML (minimum ${PROTOCOL_MIN_PLEDGE_ML.toLocaleString()} ML).`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      value: safeFallback,
      adjusted: true,
      notice: `Default Pledge restored to ${safeFallback.toLocaleString()} ML (enter a finite number >= ${PROTOCOL_MIN_PLEDGE_ML.toLocaleString()} ML).`,
    };
  }
  if (parsed < PROTOCOL_MIN_PLEDGE_ML) {
    return {
      value: PROTOCOL_MIN_PLEDGE_ML,
      adjusted: true,
      notice: `Default Pledge adjusted to minimum ${PROTOCOL_MIN_PLEDGE_ML.toLocaleString()} ML protocol requirement.`,
    };
  }
  if (parsed > MAX_CONFIG_STAKE_ML) {
    return {
      value: MAX_CONFIG_STAKE_ML,
      adjusted: true,
      notice: `Default Pledge capped at maximum ${MAX_CONFIG_STAKE_ML.toLocaleString()} ML.`,
    };
  }
  const rounded = Math.round(parsed);
  return {
    value: rounded,
    adjusted: Math.abs(rounded - parsed) > 1e-9,
    notice:
      Math.abs(rounded - parsed) > 1e-9
        ? `Default Pledge rounded to whole ML (${rounded.toLocaleString()} ML).`
        : null,
  };
}

export function normalizeCalcSelfDelegationInput(rawText: string): NormalizedCalcFieldResult {
  const trimmed = rawText.trim();
  if (trimmed === '') {
    return {
      value: 0,
      adjusted: true,
      notice: 'Default Self-Delegation set to 0 ML (Pure Compound).',
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return {
      value: 0,
      adjusted: true,
      notice: 'Default Self-Delegation adjusted to minimum 0 ML.',
    };
  }
  if (parsed === 0) {
    return { value: 0, adjusted: false, notice: null };
  }
  if (parsed > MAX_CONFIG_STAKE_ML) {
    return {
      value: MAX_CONFIG_STAKE_ML,
      adjusted: true,
      notice: `Default Self-Delegation capped at maximum ${MAX_CONFIG_STAKE_ML.toLocaleString()} ML.`,
    };
  }
  if (parsed > 0 && parsed < 1) {
    return {
      value: 1,
      adjusted: true,
      notice: 'Non-zero Default Self-Delegation adjusted to minimum 1 ML (use 0 for Pure Compound).',
    };
  }
  const rounded = Math.max(1, Math.round(parsed));
  return {
    value: rounded,
    adjusted: Math.abs(rounded - parsed) > 1e-9,
    notice:
      Math.abs(rounded - parsed) > 1e-9
        ? `Default Self-Delegation rounded to whole ML (${rounded.toLocaleString()} ML).`
        : null,
  };
}

export function normalizeCalcCostInput(rawText: string): NormalizedCalcFieldResult {
  const trimmed = rawText.trim();
  if (trimmed === '') {
    return {
      value: 0,
      adjusted: true,
      notice: 'Cost per Block set to 0 ML.',
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    const clamped = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
    return {
      value: clamped,
      adjusted: true,
      notice: 'Cost per Block adjusted to valid range (0–100 ML).',
    };
  }
  return { value: parsed, adjusted: false, notice: null };
}

export function normalizeCalcMarginInput(rawText: string): NormalizedCalcFieldResult {
  const trimmed = rawText.trim();
  if (trimmed === '') {
    return {
      value: 0,
      adjusted: true,
      notice: 'Margin Ratio set to 0%.',
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    const clamped = Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed)) : 0;
    return {
      value: Math.round(clamped * 10) / 10,
      adjusted: true,
      notice: 'Margin Ratio adjusted to valid range (0–100%).',
    };
  }
  const rounded = Math.round(parsed * 10) / 10;
  return {
    value: rounded,
    adjusted: Math.abs(rounded - parsed) > 1e-9,
    notice:
      Math.abs(rounded - parsed) > 1e-9
        ? `Margin Ratio rounded to 0.1% Mintlayer precision (${rounded}%).`
        : null,
  };
}

/**
 * Surfaces a contextual explanation whenever Margin Ratio is 100%, because 100% margin
 * compounds all block rewards directly into the pool pledge leaving 0 ML in harvestable
 * delegation rewards.
 */
export function getHundredPercentMarginHarvestNote(
  state: Pick<OrchestratorState, 'globalConfig' | 'pools'>,
  draftMarginRatioPct?: number
): HundredPercentMarginNote {
  const defaultIs100 = state.globalConfig.defaultMarginRatioPct >= 100;
  const activePools = state.pools.filter(
    (p) => p.state !== 'SWEPT_COMPLETE' && p.state !== 'UNBONDING_LOCK'
  );
  const poolsAt100 = activePools.filter((p) => p.marginRatioPct >= 100);
  const draftIs100 = typeof draftMarginRatioPct === 'number' && draftMarginRatioPct >= 100;

  if (defaultIs100 && poolsAt100.length > 0) {
    return {
      show: true,
      reason: 'default_and_pools',
      affectedActivePoolCount: poolsAt100.length,
      headline: `100% Margin active on defaults & ${poolsAt100.length} active pool${poolsAt100.length === 1 ? '' : 's'}`,
      detail:
        'At 100% Margin Ratio, all rewards compound into pool pledge with 0 ML harvestable delegation rewards — auto-harvest will not trigger on 100%-margin pools.',
    };
  }
  if (defaultIs100) {
    return {
      show: true,
      reason: 'default_only',
      affectedActivePoolCount: 0,
      headline: 'Saved Default Margin Ratio is 100%',
      detail:
        'Pools created at 100% margin compound all rewards into pledge with 0 ML harvestable delegation rewards, so this harvest threshold will not trigger on them.',
    };
  }
  if (poolsAt100.length > 0) {
    return {
      show: true,
      reason: 'pools_only',
      affectedActivePoolCount: poolsAt100.length,
      headline: `${poolsAt100.length} active pool${poolsAt100.length === 1 ? ' uses' : 's use'} 100% Margin Ratio`,
      detail:
        '100%-margin pools compound all rewards into pledge with 0 ML harvestable delegation rewards; this threshold only applies to pools with Margin < 100% and active self-delegation.',
    };
  }
  if (draftIs100) {
    return {
      show: true,
      reason: 'draft_only',
      affectedActivePoolCount: 0,
      headline: 'Calculator Margin Ratio is set to 100%',
      detail:
        'Saving 100% margin means newly deployed pools compound all rewards into pledge with 0 ML harvestable delegation rewards.',
    };
  }
  return {
    show: false,
    reason: 'none',
    affectedActivePoolCount: 0,
    headline: '',
    detail: '',
  };
}

/**
 * Mirrors backend `computeAutoFillCapMlForPool` (using z = 599,990.8 ML) for UI previews
 * so client-side cap projections match backend BigInt-atom caps to the ML.
 */
export function computeAutoFillCapMlClient(
  targetSaturationPct: number,
  oversaturationThresholdPct?: number | null
): number {
  const safeTarget = Number.isFinite(targetSaturationPct)
    ? Math.max(
        MIN_AUTO_FILL_SATURATION_PCT,
        Math.min(MAX_AUTO_FILL_SATURATION_PCT, targetSaturationPct)
      )
    : MAX_AUTO_FILL_SATURATION_PCT;
  const hasOversat =
    typeof oversaturationThresholdPct === 'number' &&
    Number.isFinite(oversaturationThresholdPct) &&
    oversaturationThresholdPct > 0;
  const effectivePct = hasOversat ? Math.min(safeTarget, oversaturationThresholdPct) : safeTarget;
  if (effectivePct <= 0) return 0;
  const zAtoms = 59_999_080_000_000_000n;
  const scaledBp = BigInt(Math.round(effectivePct * 100));
  const rawCapAtoms = (zAtoms * scaledBp) / 10_000n;
  let capMl = Number(rawCapAtoms / 100_000_000_000n);
  const satPctOf = (ml: number) =>
    Number(((BigInt(ml) * 100_000_000_000n * 10_000n) / zAtoms)) / 100;
  while (capMl > 0 && satPctOf(capMl) >= 100) {
    capMl -= 1;
  }
  if (hasOversat) {
    while (capMl > 0 && satPctOf(capMl) >= oversaturationThresholdPct) {
      capMl -= 1;
    }
  }
  return Math.max(0, capMl);
}

export function validateAutoFillTargetSaturationInput(
  rawText: string,
  savedPct: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  const savedLabel = `${savedPct}%`;
  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Not saved — enter a target saturation between ${MIN_AUTO_FILL_SATURATION_PCT}% and ${MAX_AUTO_FILL_SATURATION_PCT}%. Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_AUTO_FILL_SATURATION_PCT,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: `Not saved — enter a valid percentage (${MIN_AUTO_FILL_SATURATION_PCT}–${MAX_AUTO_FILL_SATURATION_PCT}%). Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_AUTO_FILL_SATURATION_PCT,
    };
  }
  if (parsed < MIN_AUTO_FILL_SATURATION_PCT) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Not saved — minimum target saturation is ${MIN_AUTO_FILL_SATURATION_PCT}%. Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_AUTO_FILL_SATURATION_PCT,
    };
  }
  if (parsed > MAX_AUTO_FILL_SATURATION_PCT) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Not saved — maximum target saturation is ${MAX_AUTO_FILL_SATURATION_PCT}% (~599,990 ML optimal cap to prevent yield dilution). Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_AUTO_FILL_SATURATION_PCT,
    };
  }
  const rounded = Math.round(parsed * 10) / 10;
  return { ok: true, value: rounded };
}

export function validateAutoFillMinBatchInput(
  rawText: string,
  savedMl: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  const savedLabel = `${savedMl.toLocaleString()} ML`;
  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Not saved — enter at least ${MIN_AUTO_FILL_BATCH_ML} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_AUTO_FILL_BATCH_ML,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: `Not saved — enter a valid ML amount (${MIN_AUTO_FILL_BATCH_ML}–${MAX_AUTO_FILL_BATCH_ML.toLocaleString()} ML). Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_AUTO_FILL_BATCH_ML,
    };
  }
  if (parsed < MIN_AUTO_FILL_BATCH_ML) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Not saved — minimum auto-fill batch is ${MIN_AUTO_FILL_BATCH_ML} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_AUTO_FILL_BATCH_ML,
    };
  }
  if (parsed > MAX_AUTO_FILL_BATCH_ML) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Not saved — maximum auto-fill batch is ${MAX_AUTO_FILL_BATCH_ML.toLocaleString()} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_AUTO_FILL_BATCH_ML,
    };
  }
  const normalized = parsed >= 10 ? Math.round(parsed) : Number(parsed.toFixed(2));
  return { ok: true, value: normalized };
}

export function validateAutoTrimThresholdInput(
  rawText: string,
  savedMl: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  const savedLabel = `${savedMl.toLocaleString()} ML`;
  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Not saved — enter at least ${MIN_AUTO_TRIM_THRESHOLD_ML} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: DEFAULT_AUTO_TRIM_THRESHOLD_ML,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: `Not saved — enter a valid ML amount (${MIN_AUTO_TRIM_THRESHOLD_ML}–${MAX_AUTO_TRIM_THRESHOLD_ML.toLocaleString()} ML). Kept saved value: ${savedLabel}.`,
      suggestedValue: DEFAULT_AUTO_TRIM_THRESHOLD_ML,
    };
  }
  if (parsed < MIN_AUTO_TRIM_THRESHOLD_ML) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Not saved — minimum auto-trim excess threshold is ${MIN_AUTO_TRIM_THRESHOLD_ML} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MIN_AUTO_TRIM_THRESHOLD_ML,
    };
  }
  if (parsed > MAX_AUTO_TRIM_THRESHOLD_ML) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Not saved — maximum auto-trim excess threshold is ${MAX_AUTO_TRIM_THRESHOLD_ML.toLocaleString()} ML. Kept saved value: ${savedLabel}.`,
      suggestedValue: MAX_AUTO_TRIM_THRESHOLD_ML,
    };
  }
  const normalized = parsed >= 10 ? Math.round(parsed) : Number(parsed.toFixed(2));
  return { ok: true, value: normalized };
}

export interface TopUpSelfDelegationPreview {
  addAmountMl: number;
  maxSafeTopUpMl: number;
  optimalCapMl: number;
  remainingToOptimalCapMl: number;
  currentSelfDelegationMl: number;
  projectedSelfDelegationMl: number;
  currentTotalStakeMl: number;
  projectedTotalStakeMl: number;
  currentSaturationPct: number;
  projectedSaturationPct: number;
  willExceedOptimalCap: boolean;
  willTripOversaturationThreshold: boolean;
  exceedsSafeSpendable: boolean;
}

export function computeMaxSafeTopUpMl(confirmedSpendableMl: number): number {
  if (!Number.isFinite(confirmedSpendableMl) || confirmedSpendableMl <= MANUAL_TOPUP_GAS_RESERVE_ML_UI) {
    return 0;
  }
  const raw = Math.max(0, confirmedSpendableMl - MANUAL_TOPUP_GAS_RESERVE_ML_UI);
  return Math.floor(raw * 1_000_000) / 1_000_000;
}

export function validateTopUpAmountInput(
  rawText: string,
  maxSafeTopUpMl: number
): NumericValidationResult {
  const trimmed = rawText.trim();
  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Enter an amount to stake (minimum ${MANUAL_TOPUP_MIN_ML} ML).`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: 'Enter a valid numeric ML amount.',
    };
  }
  if (parsed < MANUAL_TOPUP_MIN_ML) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Minimum manual top-up is ${MANUAL_TOPUP_MIN_ML} ML.`,
      suggestedValue: MANUAL_TOPUP_MIN_ML,
    };
  }
  if (parsed > MANUAL_TOPUP_MAX_ML) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Amount cannot exceed Mainnet supply (${MANUAL_TOPUP_MAX_ML.toLocaleString()} ML).`,
      suggestedValue: Math.min(maxSafeTopUpMl, MANUAL_TOPUP_MAX_ML),
    };
  }
  const floored = Math.floor(parsed * 1_000_000) / 1_000_000;
  const maxSafeFloored = Math.floor(Math.max(0, maxSafeTopUpMl) * 1_000_000) / 1_000_000;
  if (floored > maxSafeFloored) {
    return {
      ok: false,
      reason: 'above_max',
      message:
        maxSafeFloored >= MANUAL_TOPUP_MIN_ML
          ? `Exceeds spendable PC Staging Wallet balance after ${MANUAL_TOPUP_GAS_RESERVE_ML_UI} ML gas reserve (max safe: ${maxSafeFloored.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML).`
          : `Insufficient spendable balance in PC Staging Wallet (need at least ${(MANUAL_TOPUP_MIN_ML + MANUAL_TOPUP_GAS_RESERVE_ML_UI).toFixed(1)} ML including ${MANUAL_TOPUP_GAS_RESERVE_ML_UI} ML gas reserve).`,
      suggestedValue:
        maxSafeFloored >= MANUAL_TOPUP_MIN_ML ? Math.floor(maxSafeFloored * 100) / 100 : undefined,
    };
  }
  return { ok: true, value: floored };
}

export function buildTopUpSelfDelegationPreview(
  pool: Pick<
    StakingPool,
    'totalStakeMl' | 'saturationPct' | 'oversaturationThresholdPct' | 'selfDelegation'
  >,
  addAmountMl: number,
  confirmedSpendableMl: number
): TopUpSelfDelegationPreview {
  const safeAdd = Number.isFinite(addAmountMl) && addAmountMl > 0 ? addAmountMl : 0;
  const maxSafeTopUpMl = computeMaxSafeTopUpMl(confirmedSpendableMl);
  const optimalCapMl = computeAutoFillCapMlClient(100, pool.oversaturationThresholdPct);
  const currentTotalStakeMl = Number.isFinite(pool.totalStakeMl) ? Math.max(0, pool.totalStakeMl) : 0;
  const currentSelfDelegationMl = Number.isFinite(pool.selfDelegation?.stakedMl)
    ? Math.max(0, pool.selfDelegation.stakedMl)
    : 0;
  const rawRem = Math.max(0, optimalCapMl - currentTotalStakeMl);
  const remainingToOptimalCapMl = rawRem >= 1 ? Math.floor(rawRem * 100) / 100 : 0;
  const projectedSelfDelegationMl = Number((currentSelfDelegationMl + safeAdd).toFixed(6));
  const projectedTotalStakeMl = Number((currentTotalStakeMl + safeAdd).toFixed(6));
  const projectedSaturationPct =
    Math.floor((projectedTotalStakeMl / OPTIMAL_POOL_SATURATION_CAP_ML_UI) * 10_000) / 100;
  return {
    addAmountMl: safeAdd,
    maxSafeTopUpMl,
    optimalCapMl,
    remainingToOptimalCapMl,
    currentSelfDelegationMl,
    projectedSelfDelegationMl,
    currentTotalStakeMl,
    projectedTotalStakeMl,
    currentSaturationPct: Number.isFinite(pool.saturationPct) ? pool.saturationPct : 0,
    projectedSaturationPct,
    willExceedOptimalCap: projectedTotalStakeMl > OPTIMAL_POOL_SATURATION_CAP_ML_UI,
    willTripOversaturationThreshold:
      projectedSaturationPct >= (pool.oversaturationThresholdPct || 100),
    exceedsSafeSpendable:
      Math.floor(safeAdd * 1_000_000) > Math.floor(maxSafeTopUpMl * 1_000_000),
  };
}

export interface UnstakeSelfDelegationPreview {
  mode: UnstakeSelfDelegationMode;
  isDecommissionedPool: boolean;
  totalDelegationBalanceMl: number;
  currentSelfDelegationMl: number;
  currentPendingRewardsMl: number;
  withdrawAmountMl: number;
  estimatedRewardsPortionMl: number;
  estimatedPrincipalPortionMl: number;
  projectedSelfDelegationMl: number;
  projectedPendingRewardsMl: number;
  currentTotalStakeMl: number;
  projectedTotalStakeMl: number;
  currentSaturationPct: number;
  projectedSaturationPct: number;
  rpcMethodLabel: 'delegation_withdraw' | 'staking_sweep_delegation';
  exceedsAvailableBalance: boolean;
}

function floorMicroMl(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw * 1_000_000 + 1e-9);
}

export function getPoolSelfDelegationTotalMl(
  pool: Pick<StakingPool, 'selfDelegation'> | null | undefined
): number {
  if (!pool?.selfDelegation) return 0;
  const stakedMicro = floorMicroMl(pool.selfDelegation.stakedMl);
  const rewardsMicro = floorMicroMl(pool.selfDelegation.pendingRewardsMl);
  return (stakedMicro + rewardsMicro) / 1_000_000;
}

export function hasUnsweptPostDecommissionSelfDelegation(
  pool: Pick<StakingPool, 'state' | 'selfDelegation'> | null | undefined
): boolean {
  if (!pool?.selfDelegation) return false;
  if (pool.state !== 'UNBONDING_LOCK' && pool.state !== 'SWEPT_COMPLETE') return false;
  if (pool.selfDelegation.pendingUnstakeTxId) return false;
  if (!pool.selfDelegation.delegationId) return false;
  return getPoolSelfDelegationTotalMl(pool) > 0;
}

export function validateUnstakeAmountInput(
  rawText: string,
  maxAvailableMl: number
): NumericValidationResult {
  const maxMicro = floorMicroMl(maxAvailableMl);
  const maxFloored = maxMicro / 1_000_000;
  if (maxFloored < MANUAL_UNSTAKE_MIN_ML) {
    return {
      ok: false,
      reason: 'below_min',
      message:
        maxFloored > 0
          ? `Remaining self-delegation balance (${maxFloored.toLocaleString(undefined, { maximumFractionDigits: 6 })} ML) is below ${MANUAL_UNSTAKE_MIN_ML} ML — use "Unstake All (Full Sweep)" instead.`
          : 'No self-delegation balance is currently available to unstake.',
    };
  }
  const trimmed = rawText.trim();
  if (trimmed === '') {
    return {
      ok: false,
      reason: 'empty',
      message: `Enter an amount to unstake (minimum ${MANUAL_UNSTAKE_MIN_ML} ML).`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      ok: false,
      reason: 'not_finite',
      message: 'Enter a valid numeric ML amount.',
    };
  }
  if (parsed < MANUAL_UNSTAKE_MIN_ML) {
    return {
      ok: false,
      reason: 'below_min',
      message: `Minimum partial unstake is ${MANUAL_UNSTAKE_MIN_ML} ML (use "Unstake All (Full Sweep)" to sweep smaller balances).`,
      suggestedValue: MANUAL_UNSTAKE_MIN_ML,
    };
  }
  if (parsed > MANUAL_UNSTAKE_MAX_ML) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Amount cannot exceed Mainnet supply (${MANUAL_UNSTAKE_MAX_ML.toLocaleString()} ML).`,
      suggestedValue: Math.min(maxFloored, MANUAL_UNSTAKE_MAX_ML),
    };
  }
  const parsedMicro = floorMicroMl(parsed);
  if (parsedMicro > maxMicro) {
    return {
      ok: false,
      reason: 'above_max',
      message: `Exceeds self-delegation balance (${maxFloored.toLocaleString(undefined, { maximumFractionDigits: 6 })} ML available).`,
      suggestedValue: Math.floor(maxFloored * 100) / 100,
    };
  }
  return { ok: true, value: parsedMicro / 1_000_000 };
}

export function buildUnstakeSelfDelegationPreview(
  pool: Pick<
    StakingPool,
    'state' | 'totalStakeMl' | 'saturationPct' | 'selfDelegation'
  >,
  mode: UnstakeSelfDelegationMode,
  requestedAmountMl: number
): UnstakeSelfDelegationPreview {
  const isDecommissionedPool =
    pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE';
  const effectiveMode: UnstakeSelfDelegationMode = isDecommissionedPool ? 'full' : mode;
  const stakedMicro = floorMicroMl(pool.selfDelegation?.stakedMl);
  const rewardsMicro = floorMicroMl(pool.selfDelegation?.pendingRewardsMl);
  const totalDelgMicro = stakedMicro + rewardsMicro;
  const reqMicro =
    effectiveMode === 'full'
      ? totalDelgMicro
      : Math.min(floorMicroMl(requestedAmountMl), totalDelgMicro);
  const exceedsAvailableBalance =
    effectiveMode === 'partial' && floorMicroMl(requestedAmountMl) > totalDelgMicro;

  // Rewards-first withdrawal accounting (matches backend unstakePoolSelfDelegation):
  // accrued delegation rewards realize first, followed by staked principal.
  const estRewardsMicro = Math.min(reqMicro, rewardsMicro);
  const estPrincipalMicro = Math.max(0, reqMicro - estRewardsMicro);
  const projStakedMicro = Math.max(0, stakedMicro - estPrincipalMicro);
  const projRewardsMicro = Math.max(0, rewardsMicro - estRewardsMicro);

  const currentTotalStakeMl = Number.isFinite(pool.totalStakeMl) ? Math.max(0, pool.totalStakeMl) : 0;
  const currentTotalMicro = floorMicroMl(currentTotalStakeMl);
  const projectedTotalStakeMl = Math.max(0, currentTotalMicro - reqMicro) / 1_000_000;
  const projectedSaturationPct =
    Math.floor((projectedTotalStakeMl / OPTIMAL_POOL_SATURATION_CAP_ML_UI) * 10_000) / 100;

  return {
    mode: effectiveMode,
    isDecommissionedPool,
    totalDelegationBalanceMl: totalDelgMicro / 1_000_000,
    currentSelfDelegationMl: stakedMicro / 1_000_000,
    currentPendingRewardsMl: rewardsMicro / 1_000_000,
    withdrawAmountMl: reqMicro / 1_000_000,
    estimatedRewardsPortionMl: estRewardsMicro / 1_000_000,
    estimatedPrincipalPortionMl: estPrincipalMicro / 1_000_000,
    projectedSelfDelegationMl: projStakedMicro / 1_000_000,
    projectedPendingRewardsMl: projRewardsMicro / 1_000_000,
    currentTotalStakeMl,
    projectedTotalStakeMl,
    currentSaturationPct: Number.isFinite(pool.saturationPct) ? pool.saturationPct : 0,
    projectedSaturationPct,
    rpcMethodLabel:
      effectiveMode === 'full' ? 'staking_sweep_delegation' : 'delegation_withdraw',
    exceedsAvailableBalance,
  };
}
