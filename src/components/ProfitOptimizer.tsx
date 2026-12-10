import { Check, RefreshCw, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatMl, formatUsd } from '../lib/api';
import { getAverageBlockRewardOverSpan } from '../shared/blockReward';
import { MAX_GLOBAL_FLEET_POOLS, type OrchestratorState } from '../shared/types';
import { NoviceTerm } from './NoviceTerm';

interface ProfitOptimizerProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onUpdateConfig: (partial: Partial<OrchestratorState['globalConfig']>) => Promise<boolean | void>;
  onApplyOptimal: () => Promise<boolean | void>;
  onRefreshIndexer: () => Promise<void>;
}

const EFFECTIVE_CAP_ML = 600_000;
const FALLBACK_NETWORK_STAKE_ML = 189_000_000;
const BLOCKS_PER_MONTH = 21_600; // 720 blocks/day * 30 days
const MAX_FLEET_POOLS = MAX_GLOBAL_FLEET_POOLS;

export function ProfitOptimizer({
  state,
  noviceMode,
  onUpdateConfig,
  onApplyOptimal,
  onRefreshIndexer,
}: ProfitOptimizerProps) {
  const cfg = state.globalConfig;
  const isMainnet = state.mode === 'mainnet';
  const [poolCount, setPoolCount] = useState(Math.max(1, cfg.targetPoolCount));
  const [pledgeMl, setPledgeMl] = useState(cfg.defaultPledgeMl);
  const [selfDelegationMl, setSelfDelegationMl] = useState(cfg.defaultSelfDelegationMl);
  const [costPerBlockMl, setCostPerBlockMl] = useState(cfg.defaultCostPerBlockMl);
  const [marginRatioPct, setMarginRatioPct] = useState(cfg.defaultMarginRatioPct);
  const [expectedExternalMl, setExpectedExternalMl] = useState(390_000);
  const [referencePrice, setReferencePrice] = useState(cfg.referenceMlUsdPrice);
  const [targetMonthlyMl, setTargetMonthlyMl] = useState(cfg.targetMonthlyProfitMl);
  const [saving, setSaving] = useState(false);
  const [probingIndexer, setProbingIndexer] = useState(false);
  const [appliedBanner, setAppliedBanner] = useState<string | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync local editor state when globalConfig changes externally (e.g. presets or other tabs)
  useEffect(() => {
    setPoolCount(Math.max(1, cfg.targetPoolCount));
  }, [cfg.targetPoolCount]);

  useEffect(() => {
    setPledgeMl(cfg.defaultPledgeMl);
  }, [cfg.defaultPledgeMl]);

  useEffect(() => {
    setSelfDelegationMl(cfg.defaultSelfDelegationMl);
  }, [cfg.defaultSelfDelegationMl]);

  useEffect(() => {
    setCostPerBlockMl(cfg.defaultCostPerBlockMl);
  }, [cfg.defaultCostPerBlockMl]);

  useEffect(() => {
    setMarginRatioPct(cfg.defaultMarginRatioPct);
  }, [cfg.defaultMarginRatioPct]);

  useEffect(() => {
    setReferencePrice(cfg.referenceMlUsdPrice);
  }, [cfg.referenceMlUsdPrice]);

  useEffect(() => {
    setTargetMonthlyMl(cfg.targetMonthlyProfitMl);
  }, [cfg.targetMonthlyProfitMl]);

  // Clean up any pending confirmation banner timer on unmount
  useEffect(() => {
    return () => {
      if (bannerTimerRef.current !== null) {
        clearTimeout(bannerTimerRef.current);
        bannerTimerRef.current = null;
      }
    };
  }, []);

  const showAppliedBanner = (message: string) => {
    if (bannerTimerRef.current !== null) {
      clearTimeout(bannerTimerRef.current);
    }
    setAppliedBanner(message);
    bannerTimerRef.current = setTimeout(() => {
      bannerTimerRef.current = null;
      setAppliedBanner(null);
    }, 3500);
  };

  const activeTierLabel =
    state.resourceGuard.config.scalingTier === 'high_capacity'
      ? 'High Capacity'
      : state.resourceGuard.config.scalingTier === 'balanced'
        ? 'Balanced'
        : state.resourceGuard.config.scalingTier === 'unrestricted'
          ? 'Unrestricted'
          : 'Conservative';
  const maxPoolSlider = Math.min(
    MAX_FLEET_POOLS,
    Math.max(1, state.resourceGuard.hardwareLimit.maxSafePools)
  );
  const effectivePoolCount = Math.max(1, Math.min(poolCount, maxPoolSlider));

  // Exact Mintlayer single-pool & fleet yield math
  const totalStakePerPool = pledgeMl + selfDelegationMl + expectedExternalMl;
  const effectiveBalancePerPool = Math.min(totalStakePerPool, EFFECTIVE_CAP_ML);
  const saturationPct = (totalStakePerPool / EFFECTIVE_CAP_ML) * 100;
  const dilutionPct =
    totalStakePerPool > EFFECTIVE_CAP_ML
      ? (1 - EFFECTIVE_CAP_ML / totalStakePerPool) * 100
      : 0;

  const rawNetStake = state.benchmark?.liveNetworkStakeMl;
  const networkTotalStakeMl =
    typeof rawNetStake === 'number' && Number.isFinite(rawNetStake) && rawNetStake > 0
      ? rawNetStake
      : FALLBACK_NETWORK_STAKE_ML;
  const expectedBlocksPerMonthPerPool =
    BLOCKS_PER_MONTH * (effectiveBalancePerPool / networkTotalStakeMl);
  const currentBlockRewardMl = getAverageBlockRewardOverSpan(state.benchmark?.liveChainHeight ?? state.simBlockHeight, BLOCKS_PER_MONTH);
  const grossMonthlyMlPerPool = expectedBlocksPerMonthPerPool * currentBlockRewardMl;
  const operatorCostFeeMl = Math.min(
    grossMonthlyMlPerPool,
    expectedBlocksPerMonthPerPool * costPerBlockMl
  );
  const afterCostMl = Math.max(0, grossMonthlyMlPerPool - operatorCostFeeMl);
  const operatorMarginFeeMl = afterCostMl * (marginRatioPct / 100);
  const delegatorPoolShareMl = afterCostMl - operatorMarginFeeMl;

  const pledgeShareMl =
    totalStakePerPool > 0 ? delegatorPoolShareMl * (pledgeMl / totalStakePerPool) : 0;
  const selfDelgShareMl =
    totalStakePerPool > 0 && selfDelegationMl >= 1
      ? delegatorPoolShareMl * (selfDelegationMl / totalStakePerPool)
      : 0;

  // Total monthly ML earned by the user per pool:
  // (Compounded inside pool = cost fee + margin fee + pledge share) + (Harvestable = self-delegation share)
  const monthlyCompoundedPerPool = operatorCostFeeMl + operatorMarginFeeMl + pledgeShareMl;
  const monthlyHarvestablePerPool = selfDelgShareMl;
  const monthlyTotalPerPool = monthlyCompoundedPerPool + monthlyHarvestablePerPool;

  const fleetMonthlyMl = monthlyTotalPerPool * effectivePoolCount;
  const fleetMonthlyUsd = fleetMonthlyMl * referencePrice;
  const fleetAnnualMl = fleetMonthlyMl * 12;
  const userCapitalPerPool = pledgeMl + selfDelegationMl;
  const fleetCapitalMl = userCapitalPerPool * effectivePoolCount;
  const modeledAnnualRoiPct =
    fleetCapitalMl > 0 ? (fleetAnnualMl / fleetCapitalMl) * 100 : 0;

  // Target Profit solver (ML and USD)
  const targetMonthlyUsd = targetMonthlyMl * referencePrice;
  const poolsNeededForTarget =
    monthlyTotalPerPool > 0 ? Math.ceil(targetMonthlyMl / monthlyTotalPerPool) : 1;

  const handleSaveConfig = async () => {
    setSaving(true);
    try {
      const payload: Partial<OrchestratorState['globalConfig']> = {
        defaultPledgeMl: Math.max(40_000, pledgeMl),
        defaultSelfDelegationMl: selfDelegationMl > 0 ? Math.max(1, selfDelegationMl) : 0,
        defaultCostPerBlockMl: costPerBlockMl,
        defaultMarginRatioPct: marginRatioPct,
        referenceMlUsdPrice: referencePrice,
        targetMonthlyProfitMl: targetMonthlyMl,
        targetMonthlyProfitUsd: Number((targetMonthlyMl * referencePrice).toFixed(2)),
      };
      // In Live Mainnet mode, never couple modeling pool count to pool deployment;
      // live pools must only be created via explicit confirmed Mainnet pool deployment.
      if (!isMainnet) {
        payload.targetPoolCount = effectivePoolCount;
      }
      const ok = await onUpdateConfig(payload);
      if (ok !== false) {
        showAppliedBanner(
          isMainnet
            ? 'Default Mainnet pool parameters & profit targets saved (no pools were deployed).'
            : 'Fleet configuration & profit targets synced to orchestrator.'
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleApplyOptimalClick = async () => {
    setSaving(true);
    try {
      const opt = state.benchmark.recommendedOptimal;
      setCostPerBlockMl(opt.costPerBlockMl);
      setMarginRatioPct(opt.marginRatioPct);
      setSelfDelegationMl(opt.selfDelegationMl);
      const ok = await onApplyOptimal();
      if (ok !== false) {
        showAppliedBanner('Recommended Optimal preset applied across orchestrator.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleProbeIndexerClick = async () => {
    if (probingIndexer) return;
    setProbingIndexer(true);
    try {
      await onRefreshIndexer();
    } finally {
      setProbingIndexer(false);
    }
  };

  // Build SVG points for the 600,000 ML Effective Balance & Yield Efficiency Curve
  const chartW = 540;
  const chartH = 180;
  const padL = 42;
  const padR = 16;
  const padT = 18;
  const padB = 28;
  const maxStakePlot = 900_000;

  const xOf = (stake: number) =>
    padL + (Math.min(stake, maxStakePlot) / maxStakePlot) * (chartW - padL - padR);
  const yEffOf = (effRatio: number) =>
    padT + (1 - Math.min(1, Math.max(0, effRatio))) * (chartH - padT - padB);

  const curveSamples = Array.from({ length: 37 }, (_, i) => i * 25_000);
  const efficiencyPath = curveSamples
    .map((s, i) => {
      const eff = s <= EFFECTIVE_CAP_ML ? 1 : EFFECTIVE_CAP_ML / s;
      return `${i === 0 ? 'M' : 'L'} ${xOf(s).toFixed(1)} ${yEffOf(eff).toFixed(1)}`;
    })
    .join(' ');

  const currentX = xOf(totalStakePerPool);
  const currentEff =
    totalStakePerPool <= EFFECTIVE_CAP_ML ? 1 : EFFECTIVE_CAP_ML / totalStakePerPool;
  const currentY = yEffOf(currentEff);

  return (
    <div className="space-y-6">
      {/* Header & Indexer Status */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-white">
            Profit &amp; Fee Optimizer
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Model Mintlayer’s 40,000 ML pledge, self-delegation harvesting, fixed Cost per Block &amp; Margin Ratio, and the 600,000 ML Effective Balance cap.
          </p>
        </div>
        <button
          type="button"
          data-help="indexer_probe"
          disabled={probingIndexer}
          onClick={() => void handleProbeIndexerClick()}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-[#111827] px-3.5 py-2 text-xs font-medium text-slate-200 whitespace-nowrap hover:border-slate-600 hover:bg-slate-800 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${probingIndexer ? 'animate-spin' : ''}`} />
          <span>{probingIndexer ? 'Probing Indexer…' : 'Probe api-server.mintlayer.org'}</span>
        </button>
      </div>

      {appliedBanner && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs font-medium text-emerald-300">
          <Check className="h-4 w-4 shrink-0" />
          <span>{appliedBanner}</span>
        </div>
      )}

      {/* Main 2-Column Split: Controls + Live Model & Curve */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Fleet & Fee Parameters */}
        <section className="space-y-5 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-6">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-emerald-400" />
              <h2 className="font-display text-base font-semibold text-white">
                Fleet &amp; Staking Parameters
              </h2>
            </div>
            <span className="text-xs text-slate-400">
              {state.mode === 'simulation' ? 'Simulation (simML)' : 'Mainnet (ML)'}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {/* Number of Pools (capped by active PC Resource Guard scaling tier, up to 250 shared-daemon ceiling) */}
            <div data-help="pool_count_control">
              <label className="mb-1.5 flex items-center justify-between text-xs text-slate-300">
                <span>
                  {isMainnet
                    ? 'Modeled Pools (Calculator Only)'
                    : 'Number of Nodes / Pools'}
                </span>
                <span className="font-mono font-semibold text-white">
                  {effectivePoolCount}{' '}
                  <span className="text-[11px] font-normal text-slate-400">
                    / {maxPoolSlider} ({activeTierLabel})
                  </span>
                </span>
              </label>
              <input
                type="range"
                min={1}
                max={maxPoolSlider}
                value={effectivePoolCount}
                onChange={(e) => setPoolCount(Number(e.target.value))}
                className="w-full"
              />
              <div className="mt-1 flex justify-between font-mono text-[11px] text-slate-500">
                <span>{isMainnet ? 'Yield model only' : '1 pool'}</span>
                <span>
                  {state.resourceGuard.lowDiskBrake.emergencyBrakeActive
                    ? 'Paused: <5 GB SSD Brake'
                    : `${activeTierLabel} cap: ${maxPoolSlider} / ${MAX_FLEET_POOLS} (${state.resourceGuard.metrics.ramTotalGb} GB · ${state.resourceGuard.metrics.cpuCores}T)`}
                </span>
              </div>
            </div>

            {/* Operator Pledge */}
            <div data-help="pool_pledge">
              <label className="mb-1.5 block text-xs text-slate-300">
                Pool Operator Pledge (Min 40,000 ML)
              </label>
              <input
                type="number"
                min={40000}
                step={5000}
                value={pledgeMl}
                onChange={(e) => setPledgeMl(Math.max(40000, Number(e.target.value) || 40000))}
                className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">
                Pledge rewards compound inside pool until decommissioning.
              </p>
            </div>

            {/* Self-Delegation Slot */}
            <div data-help="self_delegation">
              <div className="mb-1.5 flex items-center justify-between text-xs text-slate-300">
                <NoviceTerm
                  termKey="self_delegation"
                  label="Self-Delegation Slot"
                  noviceMode={noviceMode}
                />
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => setSelfDelegationMl(0)}
                    className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                      selfDelegationMl === 0
                        ? 'bg-slate-700 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    0 ML Pure
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelfDelegationMl(Math.max(100, selfDelegationMl || 100))}
                    className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                      selfDelegationMl >= 1
                        ? 'bg-sky-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    &gt;= 1 ML Harvest
                  </button>
                </div>
              </div>
              <input
                type="number"
                min={0}
                step={10}
                value={selfDelegationMl}
                onChange={(e) => setSelfDelegationMl(Math.max(0, Number(e.target.value) || 0))}
                className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-sm text-white focus:border-sky-500 focus:outline-none"
              />
              <p className="mt-1 text-[11px] text-slate-400">
                {selfDelegationMl >= 1
                  ? 'Recommended: harvests rewards to Main Wallet without decommissioning.'
                  : 'Pure-Compound Mode: zero intermediate sweeps until decommission.'}
              </p>
            </div>

            {/* External Delegated Stake Scenario */}
            <div data-help="effective_balance_saturation">
              <label className="mb-1.5 flex items-center justify-between text-xs text-slate-300">
                <span>Modeled External Delegation / Pool</span>
                <span className="font-mono text-slate-200">
                  {expectedExternalMl.toLocaleString()} ML
                </span>
              </label>
              <input
                type="range"
                min={0}
                max={800000}
                step={10000}
                value={expectedExternalMl}
                onChange={(e) => setExpectedExternalMl(Number(e.target.value))}
                className="w-full"
              />
              <div className="mt-1 flex justify-between font-mono text-[11px] text-slate-500">
                <span>0 ML</span>
                <span>600k cap</span>
                <span>800k oversat</span>
              </div>
            </div>

            {/* Cost per Block */}
            <div data-help="cost_per_block">
              <label className="mb-1.5 block text-xs text-slate-300">
                <NoviceTerm
                  termKey="cost_per_block"
                  label="Cost per Block (ML · Fixed at Creation)"
                  noviceMode={noviceMode}
                />
              </label>
              <input
                type="number"
                min={0}
                max={100}
                step={0.5}
                value={costPerBlockMl}
                onChange={(e) => setCostPerBlockMl(Math.max(0, Number(e.target.value) || 0))}
                className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {/* Margin Ratio */}
            <div data-help="margin_ratio">
              <label className="mb-1.5 block text-xs text-slate-300">
                <NoviceTerm
                  termKey="margin_ratio"
                  label="Margin Ratio (% · Fixed at Creation)"
                  noviceMode={noviceMode}
                />
              </label>
              <input
                type="number"
                min={0}
                max={100}
                step={0.5}
                value={marginRatioPct}
                onChange={(e) =>
                  setMarginRatioPct(Math.max(0, Math.min(100, Number(e.target.value) || 0)))
                }
                className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Target Profit (ML & USD) + Editable Reference Valuation */}
          <div className="space-y-3 border-t border-slate-800 pt-4">
            <h3 className="text-xs font-semibold text-slate-200">
              Target Monthly Profit (ML &amp; USD) &amp; Valuation Reference
            </h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div data-help="profit_target_goal">
                <label className="mb-1 block text-[11px] text-slate-400">
                  Target Profit (ML / mo)
                </label>
                <input
                  type="number"
                  min={100}
                  step={100}
                  value={targetMonthlyMl}
                  onChange={(e) => setTargetMonthlyMl(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div data-help="profit_target_goal">
                <label className="mb-1 block text-[11px] text-slate-400">
                  Target Profit (USD / mo)
                </label>
                <input
                  type="number"
                  min={1}
                  step={10}
                  value={Number(targetMonthlyUsd.toFixed(2))}
                  onChange={(e) => {
                    const usd = Math.max(0, Number(e.target.value) || 0);
                    setTargetMonthlyMl(
                      referencePrice > 0 ? Math.round(usd / referencePrice) : 0
                    );
                  }}
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div data-help="reference_ml_price">
                <label className="mb-1 block text-[11px] text-slate-400">
                  Reference ML / USD Price
                </label>
                <input
                  type="number"
                  min={0.001}
                  step={0.005}
                  value={referencePrice}
                  onChange={(e) =>
                    setReferencePrice(Math.max(0.0001, Number(e.target.value) || 0.01))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>
            <p className="text-[11px] text-slate-400">
              {cfg.priceSourceNote} To reach{' '}
              <span className="font-mono text-white">
                {targetMonthlyMl.toLocaleString()} ML ({formatUsd(targetMonthlyUsd)})/mo
              </span>{' '}
              at current pool parameters, model estimates{' '}
              <span className="font-mono font-semibold text-emerald-400">
                {poolsNeededForTarget} pool{poolsNeededForTarget === 1 ? '' : 's'}
              </span>{' '}
              ({formatMl(poolsNeededForTarget * userCapitalPerPool, state.mode)} operator capital).
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            {isMainnet ? (
              <span className="text-[11px] text-slate-400">
                Updates default Mainnet templates only — never deploys pools automatically.
              </span>
            ) : (
              <span />
            )}
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveConfig}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
            >
              {saving
                ? 'Syncing…'
                : isMainnet
                  ? 'Save Default Parameters'
                  : 'Sync Parameters to Fleet'}
            </button>
          </div>
        </section>

        {/* Right: Modeled Output & 600,000 ML Effective Balance Curve */}
        <section className="space-y-5 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-6">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              Modeled Fleet Yield &amp; Effective Balance Cap
            </h2>
            <span className="font-mono text-xs text-slate-400">
              {state.benchmark.liveIndexerConnected
                ? `Live Tip #${state.benchmark.liveChainHeight?.toLocaleString()}`
                : 'Protocol Reference Model'}
            </span>
          </div>

          {/* 3-Column Modeled Yield Summary */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="text-[11px] text-slate-400">Est. Fleet Monthly</div>
              <div className="mt-1 font-mono text-lg font-semibold text-emerald-400">
                {formatMl(fleetMonthlyMl, state.mode, 1)}
              </div>
              <div className="font-mono text-xs text-slate-400">{formatUsd(fleetMonthlyUsd)} / mo</div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="text-[11px] text-slate-400">Harvestable vs Compounded</div>
              <div className="mt-1 font-mono text-sm font-semibold text-sky-300">
                {(monthlyHarvestablePerPool * effectivePoolCount).toFixed(2)} ML liquid
              </div>
              <div className="font-mono text-xs text-slate-400">
                {(monthlyCompoundedPerPool * effectivePoolCount).toFixed(1)} ML compounded
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="text-[11px] text-slate-400">Modeled Annual Range</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white">
                {modeledAnnualRoiPct.toFixed(1)}%
              </div>
              <div className="text-[11px] text-slate-400">
                {dilutionPct > 0
                  ? `Diluted -${dilutionPct.toFixed(1)}% (>600k)`
                  : `Headroom: ${(100 - saturationPct).toFixed(0)}%`}
              </div>
            </div>
          </div>

          {/* Effective Balance Saturation Curve SVG */}
          <div
            data-help="effective_balance_saturation"
            className="rounded-lg border border-slate-800 bg-[#0b1120] p-4"
          >
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="font-medium text-slate-200">
                Effective Balance Efficiency Curve (600,000 ML Hard Cap)
              </span>
              <span className="font-mono text-slate-400">
                Current: {totalStakePerPool.toLocaleString()} ML ({saturationPct.toFixed(0)}%)
              </span>
            </div>
            <svg viewBox={`0 0 ${chartW} ${chartH}`} className="h-44 w-full">
              {/* Grid lines */}
              {[0.25, 0.5, 0.75, 1].map((r) => (
                <g key={r}>
                  <line
                    x1={padL}
                    y1={yEffOf(r)}
                    x2={chartW - padR}
                    y2={yEffOf(r)}
                    stroke="rgba(148,163,184,0.12)"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={padL - 8}
                    y={yEffOf(r) + 3}
                    textAnchor="end"
                    fill="#94a3b8"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {Math.round(r * 100)}%
                  </text>
                </g>
              ))}

              {/* 600,000 ML vertical saturation cap threshold */}
              <line
                x1={xOf(EFFECTIVE_CAP_ML)}
                y1={padT}
                x2={xOf(EFFECTIVE_CAP_ML)}
                y2={chartH - padB}
                stroke="#f59e0b"
                strokeWidth="1.5"
                strokeDasharray="4 4"
              />
              <text
                x={xOf(EFFECTIVE_CAP_ML) + 5}
                y={padT + 12}
                fill="#fbbf24"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                z = 600,000 ML cap
              </text>

              {/* Efficiency curve */}
              <path
                d={efficiencyPath}
                fill="none"
                stroke="#10b981"
                strokeWidth="2.5"
              />

              {/* Current modeled pool operating point */}
              <circle
                cx={currentX}
                cy={currentY}
                r="5.5"
                fill={dilutionPct > 0 ? '#f59e0b' : '#38bdf8'}
                stroke="#090d16"
                strokeWidth="2"
              />

              {/* X-Axis labels */}
              {[0, 300_000, 600_000, 900_000].map((v) => (
                <text
                  key={v}
                  x={xOf(v)}
                  y={chartH - 8}
                  textAnchor="middle"
                  fill="#94a3b8"
                  fontSize="10"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {v === 0 ? '0' : `${v / 1000}k ML`}
                </text>
              ))}
            </svg>
            <p className="mt-1 text-[11px] text-slate-400">
              Mintlayer caps pool reward weight at <strong className="text-slate-200">600,000 ML</strong>. Above 600k ML, efficiency falls along <span className="font-mono">600,000 / total_stake</span>, which is why Oversaturation Hold Timers protect your yield.
            </p>
          </div>
        </section>
      </div>

      {/* Fair Market vs Recommended Optimal Engine */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-white">
              Fair Market Peer Averages vs. Recommended Optimal Engine
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Source: {state.benchmark.sourceLabel}. Estimates are protocol-modeled ranges and never fabricated live ticker guarantees.
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            data-help="preset_optimal"
            onClick={handleApplyOptimalClick}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Apply Recommended Optimal (1-Click)</span>
          </button>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 pr-4 font-medium">Parameter</th>
                <th className="px-4 py-2.5 font-medium">Fair Market Peer Median</th>
                <th className="px-4 py-2.5 font-medium text-emerald-300">Recommended Optimal</th>
                <th className="px-4 py-2.5 font-medium">Your Current Setting</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono">
              <tr>
                <td className="py-3 pr-4 font-sans text-slate-300">Cost per Block (Fixed)</td>
                <td className="px-4 py-3 text-slate-300">
                  {state.benchmark.fairMarket.medianCostPerBlockMl} ML
                </td>
                <td className="px-4 py-3 font-semibold text-emerald-400">
                  {state.benchmark.recommendedOptimal.costPerBlockMl} ML
                </td>
                <td className="px-4 py-3 text-white">{costPerBlockMl} ML</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-sans text-slate-300">Margin Ratio (Fixed)</td>
                <td className="px-4 py-3 text-slate-300">
                  {state.benchmark.fairMarket.medianMarginRatioPct.toFixed(1)}%
                </td>
                <td className="px-4 py-3 font-semibold text-emerald-400">
                  {state.benchmark.recommendedOptimal.marginRatioPct.toFixed(1)}%
                </td>
                <td className="px-4 py-3 text-white">{marginRatioPct.toFixed(1)}%</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-sans text-slate-300">Self-Delegation Harvest Slot</td>
                <td className="px-4 py-3 font-sans text-slate-400">Often omitted (0 ML)</td>
                <td className="px-4 py-3 font-semibold text-emerald-400">
                  {state.benchmark.recommendedOptimal.selfDelegationMl} ML (&gt;= 1 ML)
                </td>
                <td className="px-4 py-3 text-white">{selfDelegationMl} ML</td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-sans text-slate-300">Oversaturation Trigger &amp; Hold</td>
                <td className="px-4 py-3 font-sans text-slate-400">Manual monitoring</td>
                <td className="px-4 py-3 font-semibold text-emerald-400">
                  {state.benchmark.recommendedOptimal.oversaturationThresholdPct}% ·{' '}
                  {state.benchmark.recommendedOptimal.holdDays}-Day Hold
                </td>
                <td className="px-4 py-3 text-white">
                  {cfg.defaultOversaturationThresholdPct}% ·{' '}
                  {cfg.defaultHoldPolicy.type === 'indefinite'
                    ? 'Indefinite'
                    : `${cfg.defaultHoldPolicy.days}d`}
                </td>
              </tr>
              <tr>
                <td className="py-3 pr-4 font-sans text-slate-300">Modeled Annual Yield Range</td>
                <td className="px-4 py-3 text-slate-300">
                  {state.benchmark.fairMarket.estimatedAnnualYieldRangePct[0]}% –{' '}
                  {state.benchmark.fairMarket.estimatedAnnualYieldRangePct[1]}%
                </td>
                <td className="px-4 py-3 font-sans text-emerald-300">
                  Target ~{state.benchmark.recommendedOptimal.targetSaturationPct}% saturation headroom
                </td>
                <td className="px-4 py-3 text-sky-300">{modeledAnnualRoiPct.toFixed(1)}% est.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <p className="mt-4 text-xs leading-relaxed text-slate-400">
          <strong className="text-slate-200">Optimal Rationale:</strong>{' '}
          {state.benchmark.recommendedOptimal.rationale}
        </p>
      </section>
    </div>
  );
}
