import type { OrchestratorState } from './types';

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
