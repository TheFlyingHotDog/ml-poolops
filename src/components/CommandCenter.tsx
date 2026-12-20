import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Infinity as InfinityIcon,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  formatCountdownSeconds,
  formatMl,
  formatUnbondingCountdown,
  formatUsd,
} from '../lib/api';
import { getAverageBlockRewardOverSpan } from '../shared/blockReward';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type HudTabId,
  type LaunchThresholdPreset,
  type OrchestratorState,
  type PoolLaunchBehavior,
  type RewardStrategyMode,
  type StakingPool,
} from '../shared/types';

interface CommandCenterProps {
  state: OrchestratorState;
  advancedMode: boolean;
  onUpdateRewardStrategy: (partial: {
    mode?: RewardStrategyMode;
    maxPoolCap?: number;
    sweepThresholdMl?: number;
    harvestThresholdMl?: number;
    harvestThresholdUsd?: number;
    harvestPreset?: HarvestThresholdPreset;
    customLaunchThresholdMl?: number;
    customLaunchThresholdUsd?: number;
    launchSelfDelegationMl?: number;
    launchPreset?: LaunchThresholdPreset;
    launchBehavior?: PoolLaunchBehavior;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
  }) => Promise<boolean | void>;
  onLaunchReadyPool: () => Promise<boolean | void>;
  onCreateMainnetPoolConfirmed: (opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
  }) => Promise<boolean | void>;
  onRefreshLiveMlPrice: () => Promise<void>;
  onRefreshIndexer: () => Promise<void>;
  onUpdateGlobalConfig: (partial: Partial<OrchestratorState['globalConfig']>) => Promise<boolean | void>;
  onApplyOptimalPreset: () => Promise<boolean | void>;
  onApplyFairMarketPreset: () => Promise<boolean | void>;
  onUpdatePoolPolicy: (
    poolId: string,
    updates: {
      oversaturationThresholdPct?: number;
      holdPolicy?: HoldDurationOption;
      selfDelegationMl?: number;
    }
  ) => Promise<boolean | void>;
  onPoolAction: (
    poolId: string,
    action:
      | 'pause_maintenance'
      | 'resume_staking'
      | 'decommission_permanent'
      | 'harvest_now'
      | 'extend_hold_3d'
      | 'cancel_hold_indefinite'
  ) => Promise<boolean | void>;
  onInstallCore: (autoStart?: boolean) => Promise<void>;
  onStartCore: () => Promise<void>;
  onStopCore: () => Promise<void>;
  onRestartCore: () => Promise<void>;
  onNavigateTab: (tab: HudTabId) => void;
}

const EFFECTIVE_CAP_ML = 600_000;
const FALLBACK_NETWORK_STAKE_ML = 189_000_000;
const BLOCKS_PER_MONTH = 21_600;
const PRESET_THRESHOLDS = [100, 105, 115, 125];
const PRESET_HOLD_DAYS = [1, 3, 7, 14, 30];

function getTrafficLightMeta(
  pool: StakingPool,
  observedBlockTimeSec = 120,
  elapsedSinceAnchorSec = 0,
  nowMs?: number,
  currentHeight?: number | null,
  anchorMs?: number
): {
  label: string;
  toneText: string;
  toneBorder: string;
} {
  switch (pool.state) {
    case 'CREATING_POOL':
      return {
        label: 'Confirming on Mainnet (~2 min)',
        toneText: 'text-sky-300',
        toneBorder: 'border-sky-500/45',
      };
    case 'STAKING_ACTIVE':
      return {
        label: 'Healthy & Signing',
        toneText: 'text-emerald-400',
        toneBorder: 'border-emerald-500/35',
      };
    case 'OVERSATURATED_HOLD':
      return {
        label:
          pool.holdPolicy.type === 'indefinite'
            ? 'Oversaturated · Indefinite Hold'
            : `Oversaturation Timer: ${formatCountdownSeconds(pool.holdRemainingSeconds)} left`,
        toneText: 'text-amber-300',
        toneBorder: 'border-amber-500/45',
      };
    case 'PAUSED_MAINTENANCE':
      return {
        label: 'Paused (No Lockup)',
        toneText: 'text-sky-400',
        toneBorder: 'border-sky-500/40',
      };
    case 'DECOMMISSIONING':
      return {
        label: 'Awaiting Cold Signature (Open Wallets)',
        toneText: 'text-amber-300',
        toneBorder: 'border-amber-500/50',
      };
    case 'UNBONDING_LOCK': {
      const cd = formatUnbondingCountdown({
        blocksRemaining: pool.unbondingBlocksRemaining,
        totalBlocks: pool.unbondingTotalBlocks,
        startHeight: pool.unbondingStartHeight,
        currentHeight,
        blockTimeSeconds: observedBlockTimeSec,
        elapsedSinceAnchorSec,
        anchorMs,
        nowMs,
      });
      return {
        label: cd.isMatured
          ? 'Unbonding: Matured (0 blocks)'
          : `Unbonding: ~${cd.etaShort} left (${cd.remainingBlocks.toLocaleString()} ${cd.remainingBlocks === 1 ? 'block' : 'blocks'})`,
        toneText: cd.isMatured ? 'text-emerald-400' : 'text-rose-400',
        toneBorder: cd.isMatured ? 'border-emerald-500/45' : 'border-rose-500/45',
      };
    }
    case 'SWEPT_COMPLETE':
      return {
        label: 'Completed · Swept to Cold Wallet',
        toneText: 'text-slate-400',
        toneBorder: 'border-slate-700',
      };
    default:
      return {
        label: pool.state.replace(/_/g, ' '),
        toneText: 'text-slate-300',
        toneBorder: 'border-slate-700',
      };
  }
}

export function CommandCenter({
  state,
  advancedMode,
  onUpdateRewardStrategy,
  onLaunchReadyPool,
  onCreateMainnetPoolConfirmed,
  onRefreshLiveMlPrice,
  onRefreshIndexer,
  onUpdateGlobalConfig,
  onApplyOptimalPreset,
  onApplyFairMarketPreset,
  onUpdatePoolPolicy,
  onPoolAction,
  onInstallCore,
  onStartCore,
  onStopCore,
  onRestartCore,
  onNavigateTab,
}: CommandCenterProps) {
  const rs = state.rewardStrategy;
  const cfg = state.globalConfig;
  const price = rs.effectiveMlUsdPrice || cfg.referenceMlUsdPrice;
  const unit = 'ML';
  const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
  const unbondingPools = state.pools
    .filter((p) => p.state === 'UNBONDING_LOCK')
    .sort((a, b) => a.unbondingBlocksRemaining - b.unbondingBlocksRemaining);
  const unbondingPoolKeys = new Set<string>();
  for (const p of unbondingPools) {
    if (p.id) unbondingPoolKeys.add(p.id.trim().toLowerCase());
    if (p.poolAddress) unbondingPoolKeys.add(p.poolAddress.trim().toLowerCase());
  }
  const activeUnbondingDelegations = (state.unbondingLocks ?? [])
    .filter((lk) => {
      if (lk.status !== 'UNBONDING_LOCK') return false;
      if (lk.kind !== 'pool_decommission') return true;
      const lkPoolId = (lk.poolId || '').trim().toLowerCase();
      return !lkPoolId || !unbondingPoolKeys.has(lkPoolId);
    })
    .slice()
    .sort((a, b) => {
      const aPending = a.pendingMempool === true ? 1 : 0;
      const bPending = b.pendingMempool === true ? 1 : 0;
      if (aPending !== bPending) return aPending - bPending;
      return a.blocksRemaining - b.blocksRemaining;
    });
  const hasActiveUnbonding = unbondingPools.length > 0 || activeUnbondingDelegations.length > 0;
  const hasImminentUnbonding =
    unbondingPools.some((p) => p.unbondingBlocksRemaining > 0 && p.unbondingBlocksRemaining <= 30) ||
    activeUnbondingDelegations.some(
      (lk) => !lk.pendingMempool && lk.blocksRemaining > 0 && lk.blocksRemaining <= 30
    );
  const activeChainHeight =
    state.benchmark.liveChainHeight ??
    state.configSync.indexer.liveChainHeight ??
    state.sharedNodeDaemon.chainHeight;
  // Anchor multi-day unbonding countdowns to Mintlayer's protocol target (120s/block) so
  // short-term PoS block-time streaks never skew 7,200-block maturity ETAs by days.
  const observedBlockTimeSec =
    state.dashboardTelemetry.networkPulse.targetBlockTimeSeconds ?? 120;
  const unbondingAnchorKey = `${unbondingPools
    .map((p) => `${p.id}=${p.unbondingBlocksRemaining}`)
    .join(',')}:${activeUnbondingDelegations
    .map((l) => `${l.id}=${l.blocksRemaining}:${l.pendingMempool ? 1 : 0}`)
    .join(',')}`;
  const [unbondingAnchorMs, setUnbondingAnchorMs] = useState<number>(() => Date.now());
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
  const [showAllOverviewUnbonding, setShowAllOverviewUnbonding] = useState(false);
  const [expandedPoolUnbondingIds, setExpandedPoolUnbondingIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const now = Date.now();
    setUnbondingAnchorMs(now);
    setCountdownNowMs(now);
  }, [unbondingAnchorKey]);

  useEffect(() => {
    if (!hasActiveUnbonding) return;
    const intervalMs = hasImminentUnbonding ? 1_000 : 15_000;
    const timer = window.setInterval(() => {
      setCountdownNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [hasActiveUnbonding, hasImminentUnbonding]);

  const elapsedSinceAnchorSec = Math.max(0, (countdownNowMs - unbondingAnchorMs) / 1000);
  const dm = state.daemonManager;
  const [coreActionBusy, setCoreActionBusy] = useState(false);

  // Lifecycle & pool action states
  const [confirmDecommissionId, setConfirmDecommissionId] = useState<string | null>(null);
  const [confirmLivePoolAction, setConfirmLivePoolAction] = useState<{
    pool: StakingPool;
    action: 'pause_maintenance' | 'resume_staking' | 'harvest_now';
  } | null>(null);
  const [confirmSweepModalOpen, setConfirmSweepModalOpen] = useState(false);
  const [confirmLaunchReadyOpen, setConfirmLaunchReadyOpen] = useState(false);
  const [deployPoolModalOpen, setDeployPoolModalOpen] = useState(false);
  const [deployingPool, setDeployingPool] = useState(false);
  const [strategyBusy, setStrategyBusy] = useState(false);
  const [launchingPool, setLaunchingPool] = useState(false);
  const [busyPoolIds, setBusyPoolIds] = useState<Record<string, boolean>>({});
  const [feedOpen, setFeedOpen] = useState(true);
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});

  // Advanced Reward Strategy drafts
  const focusedFieldRef = useRef<string | null>(null);
  const capDraggingRef = useRef<boolean>(false);
  const calcDirtyRef = useRef<boolean>(false);
  const oversatDirtyRef = useRef<boolean>(false);
  const [capDraft, setCapDraft] = useState<number>(rs.maxPoolCap);
  const [launchTotalMlText, setLaunchTotalMlText] = useState<string>(String(rs.customLaunchThresholdMl));
  const [harvestMlText, setHarvestMlText] = useState<string>(String(rs.harvestThresholdMl));
  const [basePriceText, setBasePriceText] = useState<string>(String(rs.baseMlUsdPrice));
  const [refreshingPrice, setRefreshingPrice] = useState(false);

  // Advanced Yield & Fee Calculator drafts (migrated from ProfitOptimizer)
  const [calcPoolCount, setCalcPoolCount] = useState(Math.max(1, cfg.targetPoolCount));
  const [calcPledgeText, setCalcPledgeText] = useState(String(cfg.defaultPledgeMl));
  const [calcSelfDelgText, setCalcSelfDelgText] = useState(String(cfg.defaultSelfDelegationMl));
  const [calcCostText, setCalcCostText] = useState(String(cfg.defaultCostPerBlockMl));
  const [calcMarginText, setCalcMarginText] = useState(String(cfg.defaultMarginRatioPct));
  const [calcExternalMl, setCalcExternalMl] = useState(390_000);
  const [calcRefPrice, setCalcRefPrice] = useState(cfg.referenceMlUsdPrice);
  const [calcTargetMonthlyMl, setCalcTargetMonthlyMl] = useState(cfg.targetMonthlyProfitMl);
  const [calcSaving, setCalcSaving] = useState(false);
  const [probingIndexer, setProbingIndexer] = useState(false);
  const [calcBanner, setCalcBanner] = useState<string | null>(null);

  const parsedCalcPledge = Number(calcPledgeText);
  const calcPledgeMl =
    calcPledgeText.trim() !== '' && Number.isFinite(parsedCalcPledge) && parsedCalcPledge >= 40_000
      ? parsedCalcPledge
      : Math.max(40_000, cfg.defaultPledgeMl);
  const parsedCalcSelf = Number(calcSelfDelgText);
  const calcSelfDelgMl =
    calcSelfDelgText.trim() !== '' && Number.isFinite(parsedCalcSelf) && parsedCalcSelf >= 0
      ? parsedCalcSelf
      : 0;
  const parsedCalcCost = Number(calcCostText);
  const calcCostPerBlockMl =
    calcCostText.trim() !== '' && Number.isFinite(parsedCalcCost) && parsedCalcCost >= 0
      ? Math.min(100, parsedCalcCost)
      : 0;
  const parsedCalcMargin = Number(calcMarginText);
  const calcMarginRatioPct =
    calcMarginText.trim() !== '' && Number.isFinite(parsedCalcMargin) && parsedCalcMargin >= 0
      ? Math.min(100, parsedCalcMargin)
      : 0;

  // Advanced Oversaturation Rules drafts (migrated from OversaturationRules)
  const cfgHoldType = cfg.defaultHoldPolicy.type;
  const cfgHoldDays = cfg.defaultHoldPolicy.type === 'days' ? cfg.defaultHoldPolicy.days : 7;
  const [globalThreshold, setGlobalThreshold] = useState(cfg.defaultOversaturationThresholdPct);
  const [globalHoldMode, setGlobalHoldMode] = useState<'days' | 'indefinite'>(cfgHoldType);
  const [globalHoldDays, setGlobalHoldDays] = useState(cfgHoldDays);
  const [applyingOversatAll, setApplyingOversatAll] = useState(false);
  const [oversatBanner, setOversatBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    if (!capDraggingRef.current) {
      setCapDraft(rs.maxPoolCap);
    }
  }, [rs.maxPoolCap]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'launchTotalMl') {
      setLaunchTotalMlText(String(rs.customLaunchThresholdMl));
    }
  }, [rs.customLaunchThresholdMl]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'harvestMl') {
      setHarvestMlText(String(rs.harvestThresholdMl));
    }
  }, [rs.harvestThresholdMl]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'basePrice') {
      setBasePriceText(String(rs.baseMlUsdPrice));
    }
  }, [rs.baseMlUsdPrice]);

  // H18: Depend strictly on primitive config values and respect dirty edits so 2s state polling
  // never wipes unsaved Yield Calculator or Oversaturation Hold rule drafts.
  useEffect(() => {
    if (calcDirtyRef.current) return;
    setCalcPoolCount(Math.max(1, cfg.targetPoolCount));
    setCalcPledgeText(String(cfg.defaultPledgeMl));
    setCalcSelfDelgText(String(cfg.defaultSelfDelegationMl));
    setCalcCostText(String(cfg.defaultCostPerBlockMl));
    setCalcMarginText(String(cfg.defaultMarginRatioPct));
    setCalcRefPrice(cfg.referenceMlUsdPrice);
    setCalcTargetMonthlyMl(cfg.targetMonthlyProfitMl);
  }, [
    cfg.targetPoolCount,
    cfg.defaultPledgeMl,
    cfg.defaultSelfDelegationMl,
    cfg.defaultCostPerBlockMl,
    cfg.defaultMarginRatioPct,
    cfg.referenceMlUsdPrice,
    cfg.targetMonthlyProfitMl,
  ]);

  useEffect(() => {
    if (oversatDirtyRef.current) return;
    setGlobalThreshold(cfg.defaultOversaturationThresholdPct);
    setGlobalHoldMode(cfgHoldType);
    if (cfgHoldType === 'days') {
      setGlobalHoldDays(cfgHoldDays);
    }
  }, [cfg.defaultOversaturationThresholdPct, cfgHoldType, cfgHoldDays]);

  const hasMainAddr = state.vault.mainWalletDepositAddress.trim().length > 0;
  const shortMainAddr = hasMainAddr
    ? formatAddressPreviewEnds(state.vault.mainWalletDepositAddress)
    : 'Not configured yet';

  const runStrategyModeSwitch = async (mode: RewardStrategyMode) => {
    if (strategyBusy || rs.mode === mode) return;
    if (mode === 'sweep_to_wallet') {
      setConfirmSweepModalOpen(true);
      return;
    }
    setStrategyBusy(true);
    try {
      await onUpdateRewardStrategy({ mode });
    } finally {
      setStrategyBusy(false);
    }
  };

  const confirmMainnetSweepMode = async () => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    try {
      await onUpdateRewardStrategy({ mode: 'sweep_to_wallet' });
      setConfirmSweepModalOpen(false);
    } finally {
      setStrategyBusy(false);
    }
  };

  const runLaunchReady = async () => {
    if (launchingPool) return;
    setLaunchingPool(true);
    try {
      await onLaunchReadyPool();
      setConfirmLaunchReadyOpen(false);
    } finally {
      setLaunchingPool(false);
    }
  };

  const handleLaunchReadyClick = () => {
    if (launchingPool) return;
    setConfirmLaunchReadyOpen(true);
  };

  const handleConfirmDeployMainnetPool = async () => {
    if (deployingPool) return;
    setDeployingPool(true);
    try {
      const ok = await onCreateMainnetPoolConfirmed({
        count: 1,
        pledgeMl: cfg.defaultPledgeMl,
        selfDelegationMl: cfg.defaultSelfDelegationMl,
        costPerBlockMl: cfg.defaultCostPerBlockMl,
        marginRatioPct: cfg.defaultMarginRatioPct,
      });
      if (ok !== false) {
        setDeployPoolModalOpen(false);
      }
    } finally {
      setDeployingPool(false);
    }
  };

  const runPoolActionLocked = async (
    poolId: string,
    action: Parameters<CommandCenterProps['onPoolAction']>[1]
  ) => {
    if (busyPoolIds[poolId]) return;
    setBusyPoolIds((prev) => ({ ...prev, [poolId]: true }));
    try {
      await onPoolAction(poolId, action);
    } finally {
      setBusyPoolIds((prev) => ({ ...prev, [poolId]: false }));
    }
  };

  const requestPoolAction = (
    pool: StakingPool,
    action: 'pause_maintenance' | 'resume_staking' | 'harvest_now'
  ) => {
    if (busyPoolIds[pool.id]) return;
    setConfirmLivePoolAction({ pool, action });
  };

  // Yield & Fee Calculator math
  const maxPoolSlider = Math.min(
    MAX_GLOBAL_FLEET_POOLS,
    Math.max(1, state.resourceGuard.hardwareLimit.maxSafePools)
  );
  const effectiveCalcPools = Math.max(1, Math.min(calcPoolCount, maxPoolSlider));
  const totalStakePerPool = calcPledgeMl + calcSelfDelgMl + calcExternalMl;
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
  const currentBlockRewardMl = getAverageBlockRewardOverSpan(
    state.benchmark?.liveChainHeight ??
      state.configSync.indexer.liveChainHeight ??
      state.sharedNodeDaemon.chainHeight,
    BLOCKS_PER_MONTH
  );
  const grossMonthlyMlPerPool = expectedBlocksPerMonthPerPool * currentBlockRewardMl;
  const operatorCostFeeMl = Math.min(
    grossMonthlyMlPerPool,
    expectedBlocksPerMonthPerPool * calcCostPerBlockMl
  );
  const afterCostMl = Math.max(0, grossMonthlyMlPerPool - operatorCostFeeMl);
  const operatorMarginFeeMl = afterCostMl * (calcMarginRatioPct / 100);
  const delegatorPoolShareMl = afterCostMl - operatorMarginFeeMl;
  const pledgeShareMl =
    totalStakePerPool > 0 ? delegatorPoolShareMl * (calcPledgeMl / totalStakePerPool) : 0;
  const selfDelgShareMl =
    totalStakePerPool > 0 && calcSelfDelgMl >= 1
      ? delegatorPoolShareMl * (calcSelfDelgMl / totalStakePerPool)
      : 0;
  const monthlyCompoundedPerPool = operatorCostFeeMl + operatorMarginFeeMl + pledgeShareMl;
  const monthlyHarvestablePerPool = selfDelgShareMl;
  const monthlyTotalPerPool = monthlyCompoundedPerPool + monthlyHarvestablePerPool;
  const fleetMonthlyMl = monthlyTotalPerPool * effectiveCalcPools;
  const fleetMonthlyUsd = fleetMonthlyMl * calcRefPrice;
  const userCapitalPerPool = calcPledgeMl + calcSelfDelgMl;
  const fleetCapitalMl = userCapitalPerPool * effectiveCalcPools;
  const modeledAnnualRoiPct =
    fleetCapitalMl > 0 ? ((fleetMonthlyMl * 12) / fleetCapitalMl) * 100 : 0;
  const poolsNeededForTarget =
    monthlyTotalPerPool > 0 ? Math.ceil(calcTargetMonthlyMl / monthlyTotalPerPool) : 1;

  // Efficiency Curve SVG coordinates
  const chartW = 540;
  const chartH = 165;
  const padL = 42;
  const padR = 16;
  const padT = 16;
  const padB = 26;
  const maxStakePlot = 900_000;
  const xOf = (stake: number) =>
    padL + (Math.min(stake, maxStakePlot) / maxStakePlot) * (chartW - padL - padR);
  const yEffOf = (effRatio: number) =>
    padT + (1 - Math.min(1, Math.max(0, effRatio))) * (chartH - padT - padB);
  const efficiencyPath = Array.from({ length: 37 }, (_, i) => i * 25_000)
    .map((s, i) => {
      const eff = s <= EFFECTIVE_CAP_ML ? 1 : EFFECTIVE_CAP_ML / s;
      return `${i === 0 ? 'M' : 'L'} ${xOf(s).toFixed(1)} ${yEffOf(eff).toFixed(1)}`;
    })
    .join(' ');
  const currentX = xOf(totalStakePerPool);
  const currentY = yEffOf(
    totalStakePerPool <= EFFECTIVE_CAP_ML ? 1 : EFFECTIVE_CAP_ML / totalStakePerPool
  );

  const handleSaveCalcConfig = async () => {
    setCalcSaving(true);
    try {
      const normalizedPledge = Math.max(40_000, calcPledgeMl);
      const normalizedSelf = calcSelfDelgMl > 0 ? Math.max(1, calcSelfDelgMl) : 0;
      const normalizedCost = Math.max(0, Math.min(100, calcCostPerBlockMl));
      const normalizedMargin = Math.max(0, Math.min(100, calcMarginRatioPct));
      setCalcPledgeText(String(normalizedPledge));
      setCalcSelfDelgText(String(normalizedSelf));
      setCalcCostText(String(normalizedCost));
      setCalcMarginText(String(normalizedMargin));
      const payload: Partial<OrchestratorState['globalConfig']> = {
        defaultPledgeMl: normalizedPledge,
        defaultSelfDelegationMl: normalizedSelf,
        defaultCostPerBlockMl: normalizedCost,
        defaultMarginRatioPct: normalizedMargin,
        // M11: Only send referenceMlUsdPrice when the user actually changed it so saving
        // calculator defaults does not spuriously flip priceFeedStatus from live to manual
        ...(Math.abs(calcRefPrice - cfg.referenceMlUsdPrice) > 1e-8
          ? { referenceMlUsdPrice: calcRefPrice }
          : {}),
        targetMonthlyProfitMl: calcTargetMonthlyMl,
        targetMonthlyProfitUsd: Number((calcTargetMonthlyMl * calcRefPrice).toFixed(2)),
      };
      const ok = await onUpdateGlobalConfig(payload);
      if (ok !== false) {
        calcDirtyRef.current = false;
        setCalcBanner('Default Mainnet pool parameters saved (no pools were deployed).');
        window.setTimeout(() => setCalcBanner(null), 3500);
      }
    } finally {
      setCalcSaving(false);
    }
  };

  const applyGlobalOversatToAll = async () => {
    if (applyingOversatAll) return;
    setApplyingOversatAll(true);
    setOversatBanner(null);
    try {
      const policy: HoldDurationOption =
        globalHoldMode === 'indefinite'
          ? { type: 'indefinite' }
          : { type: 'days', days: Math.max(1, Math.min(365, globalHoldDays)) };
      const globalOk = await onUpdateGlobalConfig({
        defaultOversaturationThresholdPct: globalThreshold,
        defaultHoldPolicy: policy,
      });
      let failed = globalOk === false ? 1 : 0;
      for (const pool of state.pools) {
        if (pool.state !== 'UNBONDING_LOCK' && pool.state !== 'SWEPT_COMPLETE') {
          const ok = await onUpdatePoolPolicy(pool.id, {
            oversaturationThresholdPct: globalThreshold,
            holdPolicy: policy,
          });
          if (ok === false) failed += 1;
        }
      }
      if (failed === 0) {
        oversatDirtyRef.current = false;
      }
      setOversatBanner(
        failed === 0
          ? { type: 'ok', text: 'Oversaturation threshold and hold timer applied to all active pools.' }
          : { type: 'err', text: `Completed with ${failed} rejected update(s).` }
      );
    } finally {
      setApplyingOversatAll(false);
    }
  };

  const recentLogs = state.auditLogs.slice(0, 10);
  const rpcTelemetry = state.dashboardTelemetry.rpcIndexer;
  const harvestQueue = state.dashboardTelemetry.harvestQueue;

  const dmBusyStatus =
    dm &&
    (dm.status === 'downloading' ||
      dm.status === 'verifying' ||
      dm.status === 'extracting' ||
      dm.status === 'starting_node' ||
      dm.status === 'syncing_node' ||
      dm.status === 'starting_wallet' ||
      dm.status === 'stopping');
  const showCoreSetupCard =
    Boolean(dm) &&
    (dm.ibdShutdownInProgress ||
      (dm.status !== 'running' &&
        !(dm.adoptedExternalNode && dm.adoptedExternalWallet)));

  const runCoreAction = async (fn: () => Promise<void>) => {
    if (coreActionBusy) return;
    setCoreActionBusy(true);
    try {
      await fn();
    } finally {
      setCoreActionBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* 0. 1-Click Mintlayer Core Setup / Lifecycle Card */}
      {showCoreSetupCard && dm && (
        <section
          aria-label="Mintlayer Core Node Setup"
          className={`rounded-xl border p-5 ${
            dm.ibdShutdownInProgress || dm.status === 'error'
              ? 'border-rose-500/45 bg-rose-950/20'
              : dm.status === 'not_installed'
                ? 'border-emerald-500/40 bg-emerald-950/20'
                : 'border-sky-500/40 bg-sky-950/20'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              {dm.ibdShutdownInProgress ? (
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              ) : dmBusyStatus ? (
                <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-sky-400" />
              ) : dm.status === 'error' ? (
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              ) : (
                <Server className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              )}
              <div className="min-w-0 space-y-1">
                <h2 className="font-display text-base font-semibold text-white">
                  {dm.ibdShutdownInProgress
                    ? 'Do NOT Shut Down Windows — Node Still Flushing LMDB Database'
                    : dm.status === 'not_installed'
                      ? 'Get Started: Install & Start Mintlayer Core'
                      : dm.status === 'installed_stopped'
                        ? `Mintlayer Core ${dm.installedVersion ? `${dm.installedVersion} ` : ''}Installed — Ready to Start`
                        : dm.status === 'error'
                          ? 'Mintlayer Core Needs Attention'
                          : dm.status === 'stopping'
                            ? 'Safely Flushing Blockchain Database (LMDB)…'
                            : 'Starting Local Mintlayer Core…'}
                </h2>
                <p className="text-xs leading-relaxed text-slate-300">
                  {dm.status === 'error' && dm.lastError
                    ? dm.lastError
                    : dm.headline ||
                      'Download, SHA-256 verify, and run the official Mintlayer Mainnet node & wallet locally in one click.'}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {dm.status === 'not_installed' && (
                <button
                  type="button"
                  disabled={coreActionBusy}
                  onClick={() => void runCoreAction(() => onInstallCore(true))}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Download className="h-4 w-4" />
                  <span>{coreActionBusy ? 'Starting Install…' : 'Install & Start Mintlayer Core'}</span>
                </button>
              )}

              {dm.status === 'installed_stopped' && (
                <button
                  type="button"
                  disabled={coreActionBusy}
                  onClick={() => void runCoreAction(() => onStartCore())}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Play className="h-4 w-4" />
                  <span>{coreActionBusy ? 'Starting…' : 'Start Mintlayer Node'}</span>
                </button>
              )}

              {dm.status === 'error' && (
                <button
                  type="button"
                  disabled={coreActionBusy}
                  onClick={() =>
                    void runCoreAction(() =>
                      dm.installed ? onStartCore() : onInstallCore(true)
                    )
                  }
                  className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500 disabled:opacity-50"
                >
                  <RefreshCw className="h-4 w-4" />
                  <span>{dm.installed ? 'Retry Start' : 'Retry Install'}</span>
                </button>
              )}

              {dm.status === 'syncing_node' && !dm.externalWatchdogDetected && dm.installed && (
                <button
                  type="button"
                  disabled={coreActionBusy}
                  onClick={() => void runCoreAction(() => onRestartCore())}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold whitespace-nowrap disabled:opacity-50 ${
                    dm.ibdStallDetected
                      ? 'bg-amber-600 text-white hover:bg-amber-500'
                      : 'border border-sky-500/40 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
                  }`}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Restart Node Safely</span>
                </button>
              )}

              {dmBusyStatus && dm.status !== 'stopping' && (
                <button
                  type="button"
                  disabled={coreActionBusy}
                  onClick={() => void runCoreAction(() => onStopCore())}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:opacity-50"
                >
                  <Square className="h-3.5 w-3.5" />
                  <span>Cancel</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => onNavigateTab('system')}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-300 whitespace-nowrap hover:bg-slate-800 hover:text-white"
              >
                <span>System Controls</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {(dm.status === 'downloading' || dm.status === 'syncing_node') && (() => {
            const effectiveSyncPct =
              dm.status === 'syncing_node' &&
              typeof dm.syncProgressPct === 'number' &&
              dm.syncProgressPct > 0
                ? dm.syncProgressPct
                : state.sharedNodeDaemon.syncProgressPct || 0;
            const cleanAvailVer = dm.availableVersion
              ? `v${dm.availableVersion.replace(/^v+/i, '')}`
              : '';
            const networkTip = state.benchmark.liveChainHeight;
            return (
              <div className="mt-3 space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px] text-sky-200">
                  <span>
                    {dm.status === 'downloading'
                      ? `Downloading official Mintlayer Core${cleanAvailVer ? ` ${cleanAvailVer}` : ''}…`
                      : `Syncing Mainnet blockchain (Local Block #${state.sharedNodeDaemon.chainHeight.toLocaleString()}${
                          networkTip && networkTip > state.sharedNodeDaemon.chainHeight
                            ? ` / Tip #${networkTip.toLocaleString()}`
                            : ''
                        })…`}
                  </span>
                  <span>
                    {(dm.status === 'downloading'
                      ? dm.downloadProgressPct ?? 0
                      : effectiveSyncPct
                    ).toFixed(1)}
                    %
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      dm.ibdStallDetected ? 'bg-amber-400' : 'bg-sky-500'
                    }`}
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(
                          3,
                          dm.status === 'downloading'
                            ? dm.downloadProgressPct ?? 3
                            : effectiveSyncPct
                        )
                      )}%`,
                    }}
                  />
                </div>
                {dm.ibdStallDetected && (
                  <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/35 px-3 py-2 text-xs text-amber-100">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span>
                      Sync appears stalled at Block #
                      {(dm.ibdStalledAtHeight ?? state.sharedNodeDaemon.chainHeight).toLocaleString()}{' '}
                      ({dm.ibdStalledMinutes}m without new blocks — typical of wedged P2P peers in Core).
                      Click <strong>Restart Node Safely</strong> to flush LMDB cleanly and reconnect fresh peers without losing synced blocks.
                    </span>
                  </div>
                )}
              </div>
            );
          })()}
        </section>
      )}

      {/* 1. Simple Reward Strategy Toggle */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-lg font-semibold text-white">
              Reward Strategy — Switch Anytime Without Restarting Pools
            </h1>
            <p className="mt-0.5 text-xs text-slate-400">
              Choose whether withdrawable delegation rewards sweep straight to your Main Wallet or accumulate to launch new pools automatically.
            </p>
          </div>
          {rs.lastStrategySwitchAt && (
            <span className="font-mono text-[11px] text-slate-500">
              Last switched {new Date(rs.lastStrategySwitchAt).toLocaleTimeString()}
            </span>
          )}
        </div>

        <div
          role="radiogroup"
          aria-label="Reward Strategy Mode"
          className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          <button
            type="button"
            role="radio"
            aria-checked={rs.mode === 'sweep_to_wallet'}
            disabled={strategyBusy}
            onClick={() => void runStrategyModeSwitch('sweep_to_wallet')}
            className={`flex flex-col justify-between rounded-lg border p-4 text-left transition-colors disabled:opacity-60 ${
              rs.mode === 'sweep_to_wallet'
                ? 'border-sky-500/70 bg-sky-950/30'
                : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Wallet
                  className={`h-5 w-5 shrink-0 ${
                    rs.mode === 'sweep_to_wallet' ? 'text-sky-400' : 'text-slate-500'
                  }`}
                />
                <div className="font-display text-sm font-semibold text-white">
                  Sweep to Main Wallet{' '}
                  <span className="font-normal text-sky-300">(Take Profit)</span>
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[11px] font-semibold uppercase ${
                  rs.mode === 'sweep_to_wallet' ? 'text-sky-400' : 'text-slate-500'
                }`}
              >
                {rs.mode === 'sweep_to_wallet' ? 'Active' : 'Select'}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              Send withdrawable rewards directly to your Main Wallet (
              <span className="font-mono text-sky-300">{shortMainAddr}</span>).
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
              <span>Threshold: &gt;= {rs.sweepThresholdMl} {unit}</span>
              <span aria-hidden="true">·</span>
              <span>Swept: {formatMl(Number(rs.totalSweptToMainWalletMl.toFixed(1)), state.mode, 1)}</span>
            </div>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={rs.mode === 'hold_and_accumulate'}
            disabled={strategyBusy}
            onClick={() => void runStrategyModeSwitch('hold_and_accumulate')}
            className={`flex flex-col justify-between rounded-lg border p-4 text-left transition-colors disabled:opacity-60 ${
              rs.mode === 'hold_and_accumulate'
                ? 'border-emerald-500/70 bg-emerald-950/30'
                : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <TrendingUp
                  className={`h-5 w-5 shrink-0 ${
                    rs.mode === 'hold_and_accumulate' ? 'text-emerald-400' : 'text-slate-500'
                  }`}
                />
                <div className="font-display text-sm font-semibold text-white">
                  Compound &amp; Auto-Grow{' '}
                  <span className="font-normal text-emerald-300">(Build New Pools)</span>
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[11px] font-semibold uppercase ${
                  rs.mode === 'hold_and_accumulate' ? 'text-emerald-400' : 'text-slate-500'
                }`}
              >
                {rs.mode === 'hold_and_accumulate' ? 'Active' : 'Select'}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              Save rewards to automatically launch new pools up to{' '}
              <span className="font-mono font-semibold text-emerald-300">{rs.maxPoolCap} pools</span>.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
              <span>
                Target: {rs.customLaunchThresholdMl.toLocaleString()} {unit} ({formatUsd(rs.customLaunchThresholdMl * price)})
              </span>
              <span aria-hidden="true">·</span>
              <span>Notify &amp; Hold (Manual Go)</span>
            </div>
          </button>
        </div>

        {/* Context Bar */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4 border-t border-slate-800 pt-3.5 text-xs">
          {rs.mode === 'hold_and_accumulate' ? (
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-slate-200">
                  Next-Pool Reserve toward Pool #{rs.nextPoolNumber}:{' '}
                  <span className="font-mono font-semibold text-emerald-400 tabular-nums">
                    {Math.round(rs.nextPoolReserveMl).toLocaleString()} /{' '}
                    {rs.customLaunchThresholdMl.toLocaleString()} {unit}
                  </span>{' '}
                  <span className="font-mono text-slate-400 tabular-nums">
                    ({rs.nextPoolProgressPct.toFixed(1)}%)
                  </span>
                </span>
                <span className="font-mono text-[11px] text-slate-400">{rs.launchPlanSummary}</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    rs.readyToLaunchPool ? 'bg-emerald-400' : 'bg-emerald-500'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(2, rs.nextPoolProgressPct))}%` }}
                />
              </div>
              {rs.autoSpawnBlockedReason && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{rs.autoSpawnBlockedReason}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-slate-300">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-sky-400" />
              <span>
                {rs.pendingUnlockedSweepMl > 0
                  ? `Routing ${Math.round(rs.pendingUnlockedSweepMl).toLocaleString()} ${unit} spendable reserve to your Main Wallet on the next cycle.`
                  : `Take Profit active: rewards >= ${rs.sweepThresholdMl} ${unit} sweep to ${shortMainAddr}.`}
              </span>
            </div>
          )}

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {/* M11: Never hide Launch Ready Pool behind legacy launchBehavior */}
            {rs.mode === 'hold_and_accumulate' && rs.readyToLaunchPool && (
                <button
                  type="button"
                  disabled={launchingPool}
                  onClick={handleLaunchReadyClick}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 whitespace-nowrap hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  <span>
                    {launchingPool
                      ? 'Launching…'
                      : `Launch Ready ${rs.readyPoolsCount > 1 ? `Pools (${rs.readyPoolsCount})` : 'Pool'}`}
                  </span>
                </button>
              )}
          </div>
        </div>
      </section>

      {/* 2. Active Staking Pools */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Active Staking Pools ({activePools.length} of {rs.maxPoolCap} Cap)
            </h2>
            <p className="text-xs text-slate-400">
              All pools share one local <span className="font-mono text-slate-300">node-daemon</span> on 127.0.0.1.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={deployingPool || state.resourceGuard.lowDiskBrake.emergencyBrakeActive}
              onClick={() => setDeployPoolModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
            >
              <Rocket className="h-3.5 w-3.5" />
              <span>{deployingPool ? 'Deploying…' : 'Deploy Mainnet Pool'}</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {state.pools.length === 0 && (
            <div className="rounded-xl border border-slate-800 bg-[#111827] p-6 text-center text-xs text-slate-400 xl:col-span-2">
              <p className="font-medium text-slate-200">
                No Live Mainnet staking pools deployed yet.
              </p>
              <p className="mt-1">
                Fund Account 0 in Wallets &amp; Custody with &gt;= 40,025 ML, then click Deploy Mainnet Pool above.
              </p>
            </div>
          )}

          {state.pools.map((pool) => {
            const traffic = getTrafficLightMeta(
              pool,
              observedBlockTimeSec,
              elapsedSinceAnchorSec,
              countdownNowMs,
              activeChainHeight,
              unbondingAnchorMs
            );
            const earnedMl =
              pool.compoundedPledgeRewardsMl +
              pool.selfDelegation.totalHarvestedMl +
              pool.selfDelegation.pendingRewardsMl;
            const satBarWidth = Math.min(100, Math.max(2, pool.saturationPct));
            const satColor =
              pool.saturationPct > 100
                ? 'bg-rose-500'
                : pool.saturationPct >= 85
                  ? 'bg-amber-400'
                  : 'bg-emerald-500';
            const isCreating = pool.state === 'CREATING_POOL';
            const isAwaitingColdSign = pool.state === 'DECOMMISSIONING';
            const isDecommissioningOrDone =
              isCreating ||
              isAwaitingColdSign ||
              pool.state === 'UNBONDING_LOCK' ||
              pool.state === 'SWEPT_COMPLETE';
            const isPaused = pool.state === 'PAUSED_MAINTENANCE';

            return (
              <article
                key={pool.id}
                className={`rounded-xl border bg-[#111827] p-4 transition-colors ${traffic.toneBorder}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {pool.state === 'STAKING_ACTIVE' ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    ) : pool.state === 'OVERSATURATED_HOLD' ? (
                      <Clock className="h-4 w-4 shrink-0 text-amber-400" />
                    ) : pool.state === 'PAUSED_MAINTENANCE' ? (
                      <Pause className="h-4 w-4 shrink-0 text-sky-400" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                    )}
                    <h3 className="font-display text-sm font-semibold text-white">
                      {pool.label}
                    </h3>
                    <span className="font-mono text-[11px] text-slate-500">
                      {pool.poolAddress.slice(0, 12)}…{pool.poolAddress.slice(-5)}
                    </span>
                  </div>
                  <span className={`font-mono text-xs font-semibold ${traffic.toneText}`}>
                    {traffic.label}
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-800/80 pt-3 sm:grid-cols-2">
                  <div>
                    <div className="text-[11px] text-slate-400">Pledge &amp; Self-Delegation</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-white tabular-nums">
                      {formatMl(pool.pledgeMl, state.mode)}{' '}
                      <span className="text-slate-600">+</span>{' '}
                      <span className="text-sky-400">
                        {pool.selfDelegation.enabled
                          ? `${pool.selfDelegation.stakedMl.toLocaleString()} ${unit} self`
                          : '0 self'}
                      </span>
                    </div>
                  </div>

                  <div className="sm:text-right">
                    <div className="text-[11px] text-slate-400">Earned Rewards</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-emerald-400 tabular-nums">
                      {formatMl(Number(earnedMl.toFixed(1)), state.mode, 1)}{' '}
                      <span className="text-xs font-normal text-slate-400">
                        ({formatUsd(earnedMl * price)})
                      </span>
                    </div>
                  </div>
                </div>

                <div className="mt-3">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-slate-400">Saturation (600,000 ML Cap)</span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        pool.saturationPct > 100
                          ? 'text-rose-400'
                          : pool.saturationPct >= 85
                            ? 'text-amber-300'
                            : 'text-emerald-400'
                      }`}
                    >
                      {pool.saturationPct.toFixed(1)}%
                      {pool.yieldDilutionPct > 0
                        ? ` · -${pool.yieldDilutionPct.toFixed(1)}% dilution`
                        : ''}
                    </span>
                  </div>
                  <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${satColor}`}
                      style={{ width: `${satBarWidth}%` }}
                    />
                  </div>
                </div>

                {pool.state === 'UNBONDING_LOCK' && (() => {
                  const cd = formatUnbondingCountdown({
                    blocksRemaining: pool.unbondingBlocksRemaining,
                    totalBlocks: pool.unbondingTotalBlocks,
                    startHeight: pool.unbondingStartHeight,
                    currentHeight: activeChainHeight,
                    blockTimeSeconds: observedBlockTimeSec,
                    elapsedSinceAnchorSec,
                    anchorMs: unbondingAnchorMs,
                    nowMs: countdownNowMs,
                  });
                  return (
                    <div className="mt-3 rounded-lg border border-rose-500/35 bg-rose-500/10 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-rose-200">
                          <Clock className="h-3.5 w-3.5 text-rose-400" />
                          <span>Pool Unbonding Countdown</span>
                        </span>
                        <span className="font-mono font-semibold text-rose-300 tabular-nums">
                          {cd.isMatured ? 'Matured · Ready to Spend' : `${cd.etaShort} remaining`}
                        </span>
                      </div>
                      <div
                        className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                        role="progressbar"
                        aria-label={`${pool.label} unbonding progress`}
                        aria-valuenow={Math.round(cd.progressPct)}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className="h-full rounded-full bg-rose-500 transition-all duration-300"
                          style={{ width: `${cd.progressPct}%` }}
                        />
                      </div>
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-300 tabular-nums">
                        <span>
                          {cd.remainingBlocks.toLocaleString()} of {cd.totalBlocks.toLocaleString()} blocks left ({cd.progressPct.toFixed(1)}%)
                        </span>
                        <span>
                          {cd.unlockHeight !== null ? `Unlock #${cd.unlockHeight.toLocaleString()}` : '7,200-block lock'}
                          {cd.unlockDateLabel ? ` · Est. ${cd.unlockDateLabel}` : ''}
                        </span>
                      </div>
                    </div>
                  );
                })()}

                {(() => {
                  const poolUnbondingDelgs = activeUnbondingDelegations.filter(
                    (lk) =>
                      (lk.poolId &&
                        (lk.poolId.toLowerCase() === pool.poolAddress.toLowerCase() ||
                          lk.poolId.toLowerCase() === pool.id.toLowerCase())) ||
                      (pool.selfDelegation.delegationId &&
                        lk.delegationId &&
                        lk.delegationId.toLowerCase() ===
                          pool.selfDelegation.delegationId.toLowerCase())
                  );
                  if (poolUnbondingDelgs.length === 0) return null;
                  return (
                    <div className="mt-3 space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-amber-200">
                          <Clock className="h-3.5 w-3.5 text-amber-400" />
                          <span>
                            Delegation Unstaking Countdown ({poolUnbondingDelgs.length})
                          </span>
                        </span>
                        <span className="font-mono text-amber-300/90">7,200-block lock</span>
                      </div>
                      {(expandedPoolUnbondingIds[pool.id]
                        ? poolUnbondingDelgs
                        : poolUnbondingDelgs.slice(0, 3)
                      ).map((lk) => {
                        const cd = formatUnbondingCountdown({
                          blocksRemaining: lk.blocksRemaining,
                          totalBlocks: lk.totalBlocks,
                          startHeight: lk.startHeight,
                          unlockHeight: lk.unlockHeight,
                          currentHeight: activeChainHeight,
                          blockTimeSeconds: observedBlockTimeSec,
                          elapsedSinceAnchorSec: lk.pendingMempool ? 0 : elapsedSinceAnchorSec,
                          anchorMs: unbondingAnchorMs,
                          nowMs: countdownNowMs,
                          pendingMempool: lk.pendingMempool === true,
                        });
                        return (
                          <div
                            key={lk.id}
                            className="rounded-md border border-amber-500/20 bg-[#0b1120]/80 px-2.5 py-2 text-[11px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-mono font-semibold text-white tabular-nums">
                                {formatMl(lk.amountMl, state.mode, 2)}{' '}
                                <span className="font-normal text-slate-400">
                                  ({lk.kind === 'delegation_unstake'
                                    ? 'Unstake Sweep'
                                    : lk.kind === 'pool_decommission'
                                      ? 'Pool Decommission'
                                      : 'Harvest Lock'})
                                </span>
                              </span>
                              <span className="font-mono font-semibold text-amber-300 tabular-nums">
                                {lk.pendingMempool
                                  ? `Mempool · ~${cd.etaShort}`
                                  : cd.isMatured
                                    ? 'Matured · Spendable'
                                    : `${cd.etaShort} (${cd.remainingBlocks.toLocaleString()} blks)`}
                              </span>
                            </div>
                            <div
                              className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-slate-800"
                              role="progressbar"
                              aria-label={`${lk.poolLabel} delegation unbonding progress`}
                              aria-valuenow={Math.round(cd.progressPct)}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <div
                                className="h-full rounded-full bg-amber-400 transition-all duration-300"
                                style={{ width: `${cd.progressPct}%` }}
                              />
                            </div>
                            <div className="mt-1 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-slate-400 tabular-nums">
                              <span>
                                {lk.delegationId
                                  ? `${lk.delegationId.slice(0, 11)}…${lk.delegationId.slice(-5)}`
                                  : lk.poolLabel}
                              </span>
                              <span>
                                {lk.pendingMempool
                                  ? 'Countdown starts on confirmation'
                                  : `${cd.unlockHeight !== null ? `Unlock #${cd.unlockHeight.toLocaleString()}` : ''}${cd.unlockDateLabel ? `${cd.unlockHeight !== null ? ' · ' : ''}Est. ${cd.unlockDateLabel}` : ''}`}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                      {poolUnbondingDelgs.length > 3 && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-amber-200/90">
                          <span className="font-mono">
                            {expandedPoolUnbondingIds[pool.id]
                              ? `Showing all ${poolUnbondingDelgs.length} active delegation locks`
                              : `+${poolUnbondingDelgs.length - 3} more active delegation lock${poolUnbondingDelgs.length - 3 === 1 ? '' : 's'}`}
                          </span>
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedPoolUnbondingIds((prev) => ({
                                  ...prev,
                                  [pool.id]: !prev[pool.id],
                                }))
                              }
                              className="font-semibold text-amber-300 underline decoration-amber-400/60 underline-offset-2 hover:text-amber-200"
                            >
                              {expandedPoolUnbondingIds[pool.id]
                                ? 'Show fewer'
                                : `Show all ${poolUnbondingDelgs.length}`}
                            </button>
                            <button
                              type="button"
                              onClick={() => onNavigateTab('activity')}
                              className="font-medium text-amber-300 underline decoration-amber-400/60 underline-offset-2 hover:text-amber-200"
                            >
                              View all in Maturity Queue
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {isAwaitingColdSign && (
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/30 pt-3">
                    <span className="text-xs text-amber-200">
                      Unsigned Cold Decommission request ready — sign in Wallets &amp; Custody.
                    </span>
                    <button
                      type="button"
                      onClick={() => onNavigateTab('wallets')}
                      className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
                    >
                      Open Wallets &amp; Scan QR
                    </button>
                  </div>
                )}

                {!isDecommissioningOrDone && (
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={Boolean(busyPoolIds[pool.id])}
                        onClick={() =>
                          requestPoolAction(pool, isPaused ? 'resume_staking' : 'pause_maintenance')
                        }
                        className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 whitespace-nowrap hover:bg-sky-500/20 disabled:opacity-50"
                      >
                        {busyPoolIds[pool.id] ? (
                          <span>Working…</span>
                        ) : isPaused ? (
                          <>
                            <Play className="h-3.5 w-3.5" />
                            <span>Resume Fleet</span>
                          </>
                        ) : (
                          <>
                            <Pause className="h-3.5 w-3.5" />
                            <span>Pause Fleet (No Lock)</span>
                          </>
                        )}
                      </button>

                      {pool.selfDelegation.enabled &&
                        (pool.state === 'STAKING_ACTIVE' ||
                          pool.state === 'OVERSATURATED_HOLD') && (
                          <button
                            type="button"
                            disabled={Boolean(busyPoolIds[pool.id])}
                            onClick={() => requestPoolAction(pool, 'harvest_now')}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 whitespace-nowrap hover:bg-emerald-500/20 disabled:opacity-50"
                          >
                            <span>Harvest Now</span>
                          </button>
                        )}
                    </div>

                    <button
                      type="button"
                      disabled={Boolean(busyPoolIds[pool.id])}
                      onClick={() => setConfirmDecommissionId(pool.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      <AlertTriangle className="h-3.5 w-3.5" />
                      <span>Decommission</span>
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>

        {hasActiveUnbonding && (
          <div className="rounded-xl border border-amber-500/35 bg-[#111827] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Clock className="h-4 w-4 text-amber-400" />
                <div>
                  <h3 className="font-display text-sm font-semibold text-white">
                    Unbonding &amp; Unstaking Countdowns ({unbondingPools.length + activeUnbondingDelegations.length})
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Live 7,200-block (~10-day) maturity lock timers across decommissioned pools and withdrawn delegations.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigateTab('activity')}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-amber-500/50 hover:text-white"
              >
                <span>Open Full Maturity Queue</span>
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-2.5 lg:grid-cols-2">
              {unbondingPools.map((pool) => {
                const cd = formatUnbondingCountdown({
                  blocksRemaining: pool.unbondingBlocksRemaining,
                  totalBlocks: pool.unbondingTotalBlocks,
                  startHeight: pool.unbondingStartHeight,
                  currentHeight: activeChainHeight,
                  blockTimeSeconds: observedBlockTimeSec,
                  elapsedSinceAnchorSec,
                  anchorMs: unbondingAnchorMs,
                  nowMs: countdownNowMs,
                });
                return (
                  <div
                    key={`ov-unbond-pool-${pool.id}`}
                    className="rounded-lg border border-rose-500/30 bg-[#0b1120] p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-2">
                        <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-300">
                          POOL UNBONDING
                        </span>
                        <span className="font-semibold text-white">{pool.label}</span>
                      </div>
                      <span className="font-mono font-semibold text-rose-300 tabular-nums">
                        {cd.isMatured ? 'Matured · Ready to Spend' : `${cd.etaShort} left`}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-slate-300 tabular-nums">
                      <span>{formatMl(pool.pledgeMl + pool.compoundedPledgeRewardsMl, state.mode, 2)}</span>
                      <span>
                        {cd.remainingBlocks.toLocaleString()} of {cd.totalBlocks.toLocaleString()} blocks left
                        {cd.unlockDateLabel ? ` · Est. ${cd.unlockDateLabel}` : ''}
                      </span>
                    </div>
                    <div
                      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                      role="progressbar"
                      aria-label={`${pool.label} pool unbonding progress`}
                      aria-valuenow={Math.round(cd.progressPct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="h-full rounded-full bg-rose-500 transition-all duration-300"
                        style={{ width: `${cd.progressPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
              {(showAllOverviewUnbonding
                ? activeUnbondingDelegations
                : activeUnbondingDelegations.slice(0, 6)
              ).map((lk) => {
                const cd = formatUnbondingCountdown({
                  blocksRemaining: lk.blocksRemaining,
                  totalBlocks: lk.totalBlocks,
                  startHeight: lk.startHeight,
                  unlockHeight: lk.unlockHeight,
                  currentHeight: activeChainHeight,
                  blockTimeSeconds: observedBlockTimeSec,
                  elapsedSinceAnchorSec: lk.pendingMempool ? 0 : elapsedSinceAnchorSec,
                  anchorMs: unbondingAnchorMs,
                  nowMs: countdownNowMs,
                  pendingMempool: lk.pendingMempool === true,
                });
                return (
                  <div
                    key={`ov-unbond-delg-${lk.id}`}
                    className={`rounded-lg border bg-[#0b1120] p-3 text-xs ${
                      lk.kind === 'pool_decommission'
                        ? 'border-rose-500/30'
                        : 'border-amber-500/30'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                            lk.kind === 'pool_decommission'
                              ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                              : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          {lk.kind === 'delegation_unstake'
                            ? 'DELEGATION UNSTAKING'
                            : lk.kind === 'pool_decommission'
                              ? 'POOL UNBONDING'
                              : 'DELEGATION HARVEST'}
                        </span>
                        <span className="font-semibold text-white">{lk.poolLabel}</span>
                      </div>
                      <span className="font-mono font-semibold text-amber-300 tabular-nums">
                        {lk.pendingMempool
                          ? `Mempool · ~${cd.etaShort}`
                          : cd.isMatured
                            ? 'Matured · Spendable'
                            : `${cd.etaShort} left`}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-slate-300 tabular-nums">
                      <span>{formatMl(lk.amountMl, state.mode, 2)}</span>
                      <span>
                        {cd.remainingBlocks.toLocaleString()} of {cd.totalBlocks.toLocaleString()} blocks left
                        {!lk.pendingMempool && cd.unlockDateLabel ? ` · Est. ${cd.unlockDateLabel}` : ''}
                      </span>
                    </div>
                    <div
                      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                      role="progressbar"
                      aria-label={`${lk.poolLabel} delegation unbonding progress`}
                      aria-valuenow={Math.round(cd.progressPct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="h-full rounded-full bg-amber-400 transition-all duration-300"
                        style={{ width: `${cd.progressPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
            {activeUnbondingDelegations.length > 6 && (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-[#0b1120] px-3 py-2 text-xs text-amber-200/90">
                <span className="font-mono">
                  {showAllOverviewUnbonding
                    ? `Showing all ${activeUnbondingDelegations.length} active delegation unbonding locks`
                    : `+${activeUnbondingDelegations.length - 6} more active delegation unbonding lock${activeUnbondingDelegations.length - 6 === 1 ? '' : 's'} not shown here`}
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setShowAllOverviewUnbonding((prev) => !prev)}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25"
                  >
                    <span>
                      {showAllOverviewUnbonding
                        ? 'Show fewer'
                        : `Show all ${activeUnbondingDelegations.length}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigateTab('activity')}
                    className="inline-flex items-center gap-1 font-semibold text-amber-300 hover:text-amber-200"
                  >
                    <span>
                      Open Full Maturity Queue ({unbondingPools.length + activeUnbondingDelegations.length})
                    </span>
                    <ArrowRight className="h-3 w-3" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3. ADVANCED VIEW — Yield & Fee Calculator, Oversaturation Rules & RPC/Harvest Telemetry */}
      {advancedMode && (
        <div className="space-y-6">
          {/* 3A. Advanced Strategy Parameters */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-emerald-400" />
                <h2 className="font-display text-base font-semibold text-white">
                  Reward Strategy Parameters &amp; Thresholds
                </h2>
              </div>
              <button
                type="button"
                disabled={refreshingPrice}
                onClick={async () => {
                  setRefreshingPrice(true);
                  try {
                    await onRefreshLiveMlPrice();
                  } finally {
                    setRefreshingPrice(false);
                  }
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshingPrice ? 'animate-spin' : ''}`} />
                <span>Refresh Live ML Price (${rs.baseMlUsdPrice.toFixed(4)})</span>
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4 text-xs">
              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <label className="block text-slate-400">Max Pool Cap (Auto-Grow)</label>
                <div className="flex items-center justify-between font-mono text-white">
                  <span>{capDraft} / {MAX_GLOBAL_FLEET_POOLS} pools</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={MAX_GLOBAL_FLEET_POOLS}
                  value={capDraft}
                  onPointerDown={() => {
                    capDraggingRef.current = true;
                  }}
                  onChange={(e) => setCapDraft(Number(e.target.value))}
                  onPointerUp={(e) => {
                    capDraggingRef.current = false;
                    const nextCap = Number((e.currentTarget as HTMLInputElement).value);
                    if (nextCap !== rs.maxPoolCap) {
                      void onUpdateRewardStrategy({ maxPoolCap: nextCap }).then((ok) => {
                        if (ok === false) setCapDraft(rs.maxPoolCap);
                      });
                    }
                  }}
                  onKeyUp={(e) => {
                    const nextCap = Number((e.currentTarget as HTMLInputElement).value);
                    if (nextCap !== rs.maxPoolCap) {
                      void onUpdateRewardStrategy({ maxPoolCap: nextCap }).then((ok) => {
                        if (ok === false) setCapDraft(rs.maxPoolCap);
                      });
                    }
                  }}
                  onBlur={(e) => {
                    capDraggingRef.current = false;
                    const nextCap = Number((e.currentTarget as HTMLInputElement).value);
                    if (nextCap !== rs.maxPoolCap) {
                      void onUpdateRewardStrategy({ maxPoolCap: nextCap }).then((ok) => {
                        if (ok === false) setCapDraft(rs.maxPoolCap);
                      });
                    }
                  }}
                  className="w-full"
                />
              </div>

              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <label className="block text-slate-400">New Pool Launch Threshold ({unit})</label>
                <input
                  type="number"
                  min={rs.minLaunchThresholdMl}
                  value={launchTotalMlText}
                  onFocus={() => {
                    focusedFieldRef.current = 'launchTotalMl';
                  }}
                  onChange={(e) => setLaunchTotalMlText(e.target.value)}
                  onBlur={(e) => {
                    focusedFieldRef.current = null;
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= rs.minLaunchThresholdMl) {
                      void onUpdateRewardStrategy({ customLaunchThresholdMl: v });
                    }
                  }}
                  className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                />
                <div className="font-mono text-[10px] text-slate-400">
                  ≈ {formatUsd((Number(launchTotalMlText) || rs.customLaunchThresholdMl) * price)} (Self-Delg: {rs.launchSelfDelegationMl} {unit})
                </div>
              </div>

              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <label className="block text-slate-400">Min Harvest Threshold ({unit})</label>
                <input
                  type="number"
                  min={1}
                  value={harvestMlText}
                  onFocus={() => {
                    focusedFieldRef.current = 'harvestMl';
                  }}
                  onChange={(e) => setHarvestMlText(e.target.value)}
                  onBlur={(e) => {
                    focusedFieldRef.current = null;
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= 1) {
                      void onUpdateRewardStrategy({ harvestThresholdMl: v });
                    }
                  }}
                  className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                />
                <div className="font-mono text-[10px] text-slate-400">
                  ≈ {formatUsd((Number(harvestMlText) || rs.harvestThresholdMl) * price)} · Sweep &gt;= {rs.sweepThresholdMl} {unit}
                </div>
              </div>

              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <label className="block text-slate-400">Base ML Price (USD)</label>
                <input
                  type="number"
                  min={0.0001}
                  step={0.005}
                  value={basePriceText}
                  onFocus={() => {
                    focusedFieldRef.current = 'basePrice';
                  }}
                  onChange={(e) => setBasePriceText(e.target.value)}
                  onBlur={(e) => {
                    focusedFieldRef.current = null;
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= 0.0001) {
                      void onUpdateRewardStrategy({ baseMlUsdPrice: v });
                    }
                  }}
                  className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                />
                <div className="flex items-center justify-between text-[10px]">
                  <span className="text-slate-400">Launch behavior:</span>
                  <span className="font-mono font-semibold text-emerald-300">
                    Notify &amp; Hold (Mainnet Safety)
                  </span>
                </div>
              </div>
            </div>
          </section>

          {/* 3B. Yield & Fee Calculator (migrated cleanly from ProfitOptimizer) */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 text-sky-400" />
                <div>
                  <h2 className="font-display text-base font-semibold text-white">
                    Yield &amp; Fee Calculator (600,000 ML Effective Balance Cap)
                  </h2>
                  <p className="text-xs text-slate-400">
                    Model Mintlayer pledge, self-delegation, Cost per Block, and Margin Ratio.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={probingIndexer}
                  onClick={async () => {
                    setProbingIndexer(true);
                    try {
                      await onRefreshIndexer();
                    } finally {
                      setProbingIndexer(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${probingIndexer ? 'animate-spin' : ''}`} />
                  <span>Probe Indexer</span>
                </button>
                <button
                  type="button"
                  disabled={calcSaving}
                  onClick={() => void onApplyFairMarketPreset()}
                  className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                >
                  Fair Market Preset
                </button>
                <button
                  type="button"
                  disabled={calcSaving}
                  onClick={() => void onApplyOptimalPreset()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Apply Optimal Preset</span>
                </button>
              </div>
            </div>

            {calcBanner && (
              <div className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-300">
                <Check className="h-4 w-4 shrink-0" />
                <span>{calcBanner}</span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-6">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
                  <div>
                    <label className="mb-1 flex justify-between text-slate-300">
                      <span>Modeled Pools</span>
                      <span className="font-mono text-white">{effectiveCalcPools} / {maxPoolSlider}</span>
                    </label>
                    <input
                      type="range"
                      min={1}
                      max={maxPoolSlider}
                      value={effectiveCalcPools}
                      onChange={(e) => {
                        calcDirtyRef.current = true;
                        setCalcPoolCount(Number(e.target.value));
                      }}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="mb-1 flex justify-between text-slate-300">
                      <span>Modeled External Delegation</span>
                      <span className="font-mono text-white">{calcExternalMl.toLocaleString()} ML</span>
                    </label>
                    <input
                      type="range"
                      min={0}
                      max={800000}
                      step={10000}
                      value={calcExternalMl}
                      onChange={(e) => setCalcExternalMl(Number(e.target.value))}
                      className="w-full"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-300">Default Pledge (Min 40,000 ML)</label>
                    <input
                      type="number"
                      min={40000}
                      step={5000}
                      value={calcPledgeText}
                      onChange={(e) => {
                        calcDirtyRef.current = true;
                        setCalcPledgeText(e.target.value);
                      }}
                      onBlur={() => {
                        const n = Number(calcPledgeText);
                        setCalcPledgeText(
                          String(Number.isFinite(n) ? Math.max(40_000, n) : Math.max(40_000, cfg.defaultPledgeMl))
                        );
                      }}
                      className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-300">Default Self-Delegation (ML)</label>
                    <input
                      type="number"
                      min={0}
                      step={10}
                      value={calcSelfDelgText}
                      onChange={(e) => {
                        calcDirtyRef.current = true;
                        setCalcSelfDelgText(e.target.value);
                      }}
                      onBlur={() => {
                        const n = Number(calcSelfDelgText);
                        setCalcSelfDelgText(String(Number.isFinite(n) ? Math.max(0, n) : 0));
                      }}
                      className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-300">Cost per Block (ML)</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={0.5}
                      value={calcCostText}
                      onChange={(e) => {
                        calcDirtyRef.current = true;
                        setCalcCostText(e.target.value);
                      }}
                      onBlur={() => {
                        const n = Number(calcCostText);
                        setCalcCostText(String(Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0));
                      }}
                      className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-xs text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-slate-300">Margin Ratio (%)</label>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={0.5}
                      value={calcMarginText}
                      onChange={(e) => {
                        calcDirtyRef.current = true;
                        setCalcMarginText(e.target.value);
                      }}
                      onBlur={() => {
                        const n = Number(calcMarginText);
                        setCalcMarginText(String(Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0));
                      }}
                      className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-xs text-white"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3 text-xs">
                  <span className="text-slate-400">
                    To earn {calcTargetMonthlyMl.toLocaleString()} ML/mo: est.{' '}
                    <strong className="font-mono text-emerald-400">{poolsNeededForTarget} pools</strong>
                  </span>
                  <button
                    type="button"
                    disabled={calcSaving}
                    onClick={() => void handleSaveCalcConfig()}
                    className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {calcSaving ? 'Saving…' : 'Save Default Parameters'}
                  </button>
                </div>
              </div>

              <div className="space-y-3 lg:col-span-6">
                <div className="grid grid-cols-3 gap-3 text-xs">
                  <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                    <div className="text-[11px] text-slate-400">Est. Fleet Monthly</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-emerald-400">
                      {formatMl(fleetMonthlyMl, state.mode, 1)}
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">{formatUsd(fleetMonthlyUsd)}</div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                    <div className="text-[11px] text-slate-400">Liquid / Compounded</div>
                    <div className="mt-0.5 font-mono text-xs font-semibold text-sky-300">
                      {(monthlyHarvestablePerPool * effectiveCalcPools).toFixed(1)} liquid
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">
                      {(monthlyCompoundedPerPool * effectiveCalcPools).toFixed(1)} comp.
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                    <div className="text-[11px] text-slate-400">Est. Annual ROI</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold text-white">
                      {modeledAnnualRoiPct.toFixed(1)}%
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {dilutionPct > 0 ? `-${dilutionPct.toFixed(1)}% diluted` : `${saturationPct.toFixed(0)}% sat.`}
                    </div>
                  </div>
                </div>

                <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                  <svg viewBox={`0 0 ${chartW} ${chartH}`} className="h-36 w-full">
                    <line
                      x1={xOf(EFFECTIVE_CAP_ML)}
                      y1={padT}
                      x2={xOf(EFFECTIVE_CAP_ML)}
                      y2={chartH - padB}
                      stroke="#f59e0b"
                      strokeWidth="1.5"
                      strokeDasharray="4 4"
                    />
                    <path d={efficiencyPath} fill="none" stroke="#10b981" strokeWidth="2.5" />
                    <circle
                      cx={currentX}
                      cy={currentY}
                      r="5"
                      fill={dilutionPct > 0 ? '#f59e0b' : '#38bdf8'}
                    />
                    {[0, 300_000, 600_000, 900_000].map((v) => (
                      <text
                        key={v}
                        x={xOf(v)}
                        y={chartH - 6}
                        textAnchor="middle"
                        fill="#94a3b8"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        {v === 0 ? '0' : `${v / 1000}k`}
                      </text>
                    ))}
                  </svg>
                </div>
              </div>
            </div>
          </section>

          {/* 3C. Global & Per-Pool Oversaturation Hold Rules (migrated cleanly from OversaturationRules) */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-amber-400" />
                <div>
                  <h2 className="font-display text-base font-semibold text-white">
                    Global &amp; Per-Pool Oversaturation Hold Rules
                  </h2>
                  <p className="text-xs text-slate-400">
                    Set saturation trigger % (relative to 600,000 ML) and grace hold duration before automated decommission.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={applyingOversatAll}
                onClick={() => void applyGlobalOversatToAll()}
                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {applyingOversatAll ? 'Applying…' : 'Apply Policy to All Pools'}
              </button>
            </div>

            {oversatBanner && (
              <div
                className={`rounded-lg border px-3.5 py-2 text-xs ${
                  oversatBanner.type === 'ok'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                }`}
              >
                {oversatBanner.text}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 text-xs">
              <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
                <div className="flex justify-between">
                  <span className="font-medium text-slate-200">Trigger Threshold</span>
                  <span className="font-mono font-semibold text-amber-300">{globalThreshold}%</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PRESET_THRESHOLDS.map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => {
                        oversatDirtyRef.current = true;
                        setGlobalThreshold(pct);
                      }}
                      className={`rounded border px-2.5 py-1 font-mono text-xs ${
                        globalThreshold === pct
                          ? 'border-amber-500 bg-amber-500/20 text-amber-200'
                          : 'border-slate-700 bg-[#111827] text-slate-300'
                      }`}
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
                <div className="flex justify-between">
                  <span className="font-medium text-slate-200">Grace Hold Period</span>
                  <span className="font-mono font-semibold text-sky-300">
                    {globalHoldMode === 'indefinite' ? 'Indefinite' : `${globalHoldDays} Days`}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PRESET_HOLD_DAYS.map((days) => (
                    <button
                      key={days}
                      type="button"
                      onClick={() => {
                        oversatDirtyRef.current = true;
                        setGlobalHoldMode('days');
                        setGlobalHoldDays(days);
                      }}
                      className={`rounded border px-2.5 py-1 font-mono text-xs ${
                        globalHoldMode === 'days' && globalHoldDays === days
                          ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                          : 'border-slate-700 bg-[#111827] text-slate-300'
                      }`}
                    >
                      {days}d
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      oversatDirtyRef.current = true;
                      setGlobalHoldMode('indefinite');
                    }}
                    className={`inline-flex items-center gap-1 rounded border px-2.5 py-1 text-xs ${
                      globalHoldMode === 'indefinite'
                        ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700 bg-[#111827] text-slate-300'
                    }`}
                  >
                    <InfinityIcon className="h-3.5 w-3.5" />
                    <span>Indefinite</span>
                  </button>
                </div>
              </div>
            </div>

            {state.pools.length > 0 && (
              <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#0b1120]">
                {state.pools.map((pool) => {
                  const poolBusy = Boolean(busyPoolIds[pool.id]);
                  const locked = pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE';
                  return (
                    <div
                      key={pool.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                    >
                      <div>
                        <span className="font-semibold text-white">{pool.label}</span>
                        <span className="ml-2 font-mono text-slate-400">
                          {pool.saturationPct.toFixed(1)}% sat.
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label={`Threshold for ${pool.label}`}
                          disabled={applyingOversatAll || poolBusy || locked}
                          value={pool.oversaturationThresholdPct}
                          onChange={(e) =>
                            void onUpdatePoolPolicy(pool.id, {
                              oversaturationThresholdPct: Number(e.target.value),
                            })
                          }
                          className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-white"
                        >
                          {Array.from(
                            new Set([100, 105, 110, 115, 125, 150, pool.oversaturationThresholdPct])
                          )
                            .sort((a, b) => a - b)
                            .map((t) => (
                              <option key={t} value={t}>
                                {t}%
                              </option>
                            ))}
                        </select>

                        <select
                          aria-label={`Hold policy for ${pool.label}`}
                          disabled={applyingOversatAll || poolBusy || locked}
                          value={
                            pool.holdPolicy.type === 'indefinite'
                              ? 'indefinite'
                              : String(pool.holdPolicy.days)
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            void onUpdatePoolPolicy(pool.id, {
                              holdPolicy:
                                val === 'indefinite'
                                  ? { type: 'indefinite' }
                                  : { type: 'days', days: Number(val) },
                            });
                          }}
                          className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-white"
                        >
                          {Array.from(
                            new Set([
                              1,
                              3,
                              7,
                              14,
                              30,
                              ...(pool.holdPolicy.type === 'days' ? [pool.holdPolicy.days] : []),
                            ])
                          )
                            .sort((a, b) => a - b)
                            .map((d) => (
                              <option key={d} value={String(d)}>
                                {d}d
                              </option>
                            ))}
                          <option value="indefinite">Indefinite</option>
                        </select>

                        {pool.state === 'OVERSATURATED_HOLD' && (
                          <button
                            type="button"
                            disabled={poolBusy}
                            onClick={() => void runPoolActionLocked(pool.id, 'extend_hold_3d')}
                            className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                          >
                            +3d Hold
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3D. RPC & Harvest Queue Telemetry */}
          <section className="grid grid-cols-1 gap-4 rounded-xl border border-slate-800 bg-[#111827] p-5 text-xs md:grid-cols-2">
            <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-4">
              <div className="font-semibold text-white">RPC &amp; Indexer Telemetry</div>
              <div className="font-mono text-slate-300">
                Wallet RPC Latency: {rpcTelemetry.walletRpcLastLatencyMs ?? '—'} ms (avg{' '}
                {rpcTelemetry.walletRpcAvgLatencyMs ?? '—'} ms) · Calls {rpcTelemetry.walletRpcTotalCalls} · Errors{' '}
                {rpcTelemetry.walletRpcErrorCount}
              </div>
              <div className="font-mono text-slate-400">
                Node RPC Latency: {rpcTelemetry.nodeRpcLastLatencyMs ?? '—'} ms · Tracked Pools{' '}
                {rpcTelemetry.indexerFreshPoolCount}/{rpcTelemetry.indexerTotalTrackedPools} fresh
              </div>
            </div>
            <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-4">
              <div className="font-semibold text-white">Harvest Queue Telemetry</div>
              <div className="font-mono text-slate-300">
                Eligible: {harvestQueue.eligiblePoolCount} · Next Batch: {harvestQueue.nextBatchCount} · Cooldown:{' '}
                {harvestQueue.inMempoolCooldownCount}
              </div>
              <div className="font-mono text-slate-400">
                Total Auto-Harvested: {formatMl(harvestQueue.totalAutoHarvestedMl, state.mode, 2)} · Max/tick:{' '}
                {harvestQueue.maxPerTick}
              </div>
            </div>
          </section>
        </div>
      )}

      {/* 4. Plain-English Activity Feed */}
      <section className="rounded-xl border border-slate-800 bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <button
            type="button"
            onClick={() => setFeedOpen((v) => !v)}
            className="flex items-center gap-2.5 text-left"
          >
            {feedOpen ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronUp className="h-4 w-4 text-slate-400" />
            )}
            <div>
              <h2 className="font-display text-sm font-semibold text-white">
                Recent Activity Feed
              </h2>
              <p className="text-[11px] text-slate-400">
                Chronological summary of rewards, pool lifecycle, and system checks.
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigateTab('activity')}
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 whitespace-nowrap hover:text-sky-300"
          >
            <span>Open Activity &amp; Tax Ledger</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {feedOpen && (
          <div className="max-h-72 divide-y divide-slate-800/80 overflow-y-auto border-t border-slate-800">
            {recentLogs.length === 0 ? (
              <div className="px-5 py-6 text-center text-xs text-slate-400">
                Waiting for pool or daemon events…
              </div>
            ) : (
              recentLogs.map((entry) => {
                const isExpanded = Boolean(expandedLogIds[entry.id]);
                const toneText =
                  entry.severity === 'critical'
                    ? 'text-rose-400'
                    : entry.severity === 'warning'
                      ? 'text-amber-300'
                      : entry.severity === 'success'
                        ? 'text-emerald-400'
                        : 'text-sky-400';

                return (
                  <div key={entry.id} className="px-5 py-3 text-xs">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                            {new Date(entry.timestamp).toLocaleTimeString()}
                          </span>
                          <span className="text-slate-700" aria-hidden="true">·</span>
                          <span className={`font-medium ${toneText}`}>
                            {entry.category === 'harvest'
                              ? 'Rewards'
                              : entry.category === 'oversaturation'
                                ? 'Oversaturation'
                                : entry.category === 'watchdog'
                                  ? 'System'
                                  : entry.category === 'security'
                                    ? 'Security'
                                    : 'Fleet'}
                          </span>
                          <span className="text-slate-700" aria-hidden="true">·</span>
                          <span className="font-medium text-slate-100">{entry.summary}</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          setExpandedLogIds((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))
                        }
                        className="shrink-0 font-mono text-[11px] text-slate-400 hover:text-slate-200"
                      >
                        {isExpanded ? 'Hide' : 'Details'}
                      </button>
                    </div>

                    {isExpanded && (
                      <div className="mt-2 rounded-md border border-slate-800 bg-[#0b1120] px-3 py-2 font-mono text-[11px] text-slate-400 break-all">
                        <div>
                          Block #{entry.blockHeight.toLocaleString()}
                          {entry.rpcMethod ? ` · RPC: ${entry.rpcMethod}` : ''}
                        </div>
                        <div className="mt-1 text-slate-300">{entry.detail}</div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* Modals */}
      {confirmSweepModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-sky-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Wallet className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Sweep to Main Wallet (Live Mainnet)
                </h3>
                <p>
                  Routes future harvested rewards above {rs.sweepThresholdMl} ML to{' '}
                  <span className="font-mono text-sky-300">
                    {formatAddressPreviewEnds(state.vault.mainWalletDepositAddress || '')}
                  </span>.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={strategyBusy}
                onClick={() => setConfirmSweepModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={strategyBusy}
                onClick={() => void confirmMainnetSweepMode()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
              >
                {strategyBusy ? 'Switching…' : 'Confirm Switch'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmLaunchReadyOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-emerald-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Live Mainnet Launch ({rs.readyPoolsCount} Pool{rs.readyPoolsCount === 1 ? '' : 's'})
                </h3>
                <p>
                  Broadcasts real <span className="font-mono">staking_create_pool</span> transaction(s) on Mintlayer Mainnet.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={launchingPool}
                onClick={() => setConfirmLaunchReadyOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={launchingPool}
                onClick={() => void runLaunchReady()}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                {launchingPool ? 'Launching…' : 'Confirm & Launch'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmLivePoolAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  {confirmLivePoolAction.action === 'harvest_now'
                    ? `Confirm Harvest — ${confirmLivePoolAction.pool.label}`
                    : confirmLivePoolAction.action === 'pause_maintenance'
                      ? 'Confirm Pause Fleet (Account 0)'
                      : 'Confirm Resume Fleet (Account 0)'}
                </h3>
                <p>
                  Executes live Mainnet RPC via local <span className="font-mono">wallet-rpc-daemon</span>.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmLivePoolAction.pool.id])}
                onClick={() => setConfirmLivePoolAction(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={Boolean(busyPoolIds[confirmLivePoolAction.pool.id])}
                onClick={async () => {
                  const target = confirmLivePoolAction;
                  await runPoolActionLocked(target.pool.id, target.action);
                  setConfirmLivePoolAction(null);
                }}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {(() => {
        const decommTarget = confirmDecommissionId
          ? state.pools.find((p) => p.id === confirmDecommissionId) ?? null
          : null;
        if (!decommTarget) return null;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
            <div className="w-full max-w-lg rounded-xl border border-rose-500/45 bg-[#111827] p-6 shadow-2xl">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                <div className="space-y-2 text-xs text-slate-300">
                  <h3 className="font-display text-lg font-semibold text-white">
                    Confirm Permanent Decommission — {decommTarget.label}
                  </h3>
                  <p>
                    Permanent 7,200-block (~10-day) unbonding lock returning funds to{' '}
                    <span className="font-mono text-amber-300">
                      {formatAddressPreviewEnds(decommTarget.coldDecommissionAddress || '')}
                    </span>.
                  </p>
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2.5">
                <button
                  type="button"
                  disabled={Boolean(busyPoolIds[decommTarget.id])}
                  onClick={() => setConfirmDecommissionId(null)}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={Boolean(busyPoolIds[decommTarget.id])}
                  onClick={async () => {
                    await runPoolActionLocked(decommTarget.id, 'decommission_permanent');
                    setConfirmDecommissionId(null);
                  }}
                  className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  {busyPoolIds[decommTarget.id] ? 'Processing…' : 'Confirm Decommission'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {deployPoolModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-emerald-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Deploy New Live Mainnet Pool (Pool #{activePools.length + 1})
                </h3>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Operator Pledge</span>
                    <span className="text-white">{cfg.defaultPledgeMl.toLocaleString()} ML</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Self-Delegation</span>
                    <span className="text-sky-300">{cfg.defaultSelfDelegationMl.toLocaleString()} ML</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Cost / Margin</span>
                    <span className="text-slate-200">{cfg.defaultCostPerBlockMl} ML · {cfg.defaultMarginRatioPct}%</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Cold Decommission Dest</span>
                    <span className="text-amber-300">
                      {formatAddressPreviewEnds(state.vault.coldDecommissionAddress || '')}
                    </span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={deployingPool}
                onClick={() => setDeployPoolModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deployingPool || !state.vault.coldDecommissionAddress}
                onClick={() => void handleConfirmDeployMainnetPool()}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {deployingPool ? 'Broadcasting…' : 'Confirm & Broadcast Pool'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
