import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  Info,
  Infinity as InfinityIcon,
  Layers,
  Loader2,
  MinusCircle,
  Pause,
  Play,
  PlusCircle,
  RefreshCw,
  Rocket,
  RotateCcw,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  formatCountdownSeconds,
  formatMl,
  formatUnbondingCountdown,
  formatUsd,
} from '../lib/api';
import { computeAutoFillRedistributionFlow } from '../shared/autoFillFlow';
import { getAverageBlockRewardOverSpan } from '../shared/blockReward';
import { validateMintlayerAddress } from '../shared/bech32';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import {
  formatDilutionPct,
  formatSaturationPct,
  getEffectiveLockBlocksRemaining,
  hasImminentOverviewUnbonding,
  orderOverviewPools,
  partitionOverviewUnbondingLocks,
  summarizePoolMaturityPopover,
} from '../shared/collapsibleSections';
import {
  buildLaunchReadyBreakdown,
  buildManualDeployBreakdown,
  buildTopUpSelfDelegationPreview,
  buildUnstakeSelfDelegationPreview,
  compareLaunchVsManualDeploy,
  computeAutoFillCapMlClient,
  computeMaxSafeTopUpMl,
  getHundredPercentMarginHarvestNote,
  getMinLaunchFloorMl,
  getPoolSelfDelegationTotalMl,
  hasUnsweptPostDecommissionSelfDelegation,
  MANUAL_TOPUP_GAS_RESERVE_ML_UI,
  MANUAL_TOPUP_MIN_ML,
  MANUAL_UNSTAKE_MIN_ML,
  MAX_AUTO_FILL_BATCH_ML,
  MAX_AUTO_FILL_SATURATION_PCT,
  MAX_AUTO_TRIM_THRESHOLD_ML,
  MAX_BASE_ML_USD_PRICE,
  MAX_CONFIG_STAKE_ML,
  MAX_HARVEST_THRESHOLD_ML,
  MAX_LAUNCH_THRESHOLD_ML,
  MIN_AUTO_FILL_BATCH_ML,
  MIN_AUTO_FILL_SATURATION_PCT,
  MIN_AUTO_TRIM_THRESHOLD_ML,
  MIN_BASE_ML_USD_PRICE,
  MIN_HARVEST_THRESHOLD_ML,
  normalizeCalcCostInput,
  normalizeCalcMarginInput,
  normalizeCalcPledgeInput,
  normalizeCalcSelfDelegationInput,
  OPTIMAL_POOL_SATURATION_CAP_ML_UI,
  PROTOCOL_MIN_PLEDGE_ML,
  validateAutoFillMinBatchInput,
  validateAutoFillTargetSaturationInput,
  validateAutoTrimThresholdInput,
  validateBaseMlPriceInput,
  validateHarvestThresholdInput,
  validateLaunchThresholdInput,
  validateTopUpAmountInput,
  validateUnstakeAmountInput,
  type LaunchVsManualComparison,
  type OperatorGuideTopic,
  type PoolDeployBreakdown,
} from '../shared/overviewClarity';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AutoFillPhase,
  type AutoFillPoolSelection,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type HudTabId,
  type LaunchThresholdPreset,
  type OrchestratorState,
  type PoolLaunchBehavior,
  type RewardStrategyMode,
  type StakingPool,
  type UnbondingMaturityLock,
  type UnstakeSelfDelegationDestination,
  type UnstakeSelfDelegationMode,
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
    confirmAutoLaunch?: boolean;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    autoFillTargetSaturationPct?: number;
    autoFillPoolSelection?: AutoFillPoolSelection;
    autoFillTargetPoolId?: string | null;
    autoFillMinBatchMl?: number;
    autoTrimExcessSelfDelegationEnabled?: boolean;
    autoTrimThresholdMl?: number;
  }) => Promise<boolean | { ok: boolean; error?: string } | void>;
  onLaunchReadyPool: () => Promise<boolean | { ok: boolean; error?: string } | void>;
  onCreateMainnetPoolConfirmed: (opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
  }) => Promise<boolean | { ok: boolean; error?: string } | void>;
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
  onFleetStakingAction?: (
    action: 'pause_maintenance' | 'resume_staking'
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
  onTopUpPoolSelfDelegation?: (
    poolId: string,
    amountMl: number
  ) => Promise<
    boolean | { ok: boolean; error?: string; deferred?: boolean; message?: string | null } | void
  >;
  onUnstakePoolSelfDelegation?: (
    poolId: string,
    opts: {
      mode: UnstakeSelfDelegationMode;
      amountMl?: number;
      destination?: UnstakeSelfDelegationDestination;
    }
  ) => Promise<
    | boolean
    | {
        ok: boolean;
        error?: string;
        txId?: string | null;
        unstakedMl?: number;
        rpcMethod?: 'delegation_withdraw' | 'staking_sweep_delegation' | null;
        destinationAddress?: string | null;
      }
    | void
  >;
  onInstallCore: (autoStart?: boolean) => Promise<void>;
  onStartCore: () => Promise<void>;
  onStopCore: () => Promise<void>;
  onRestartCore: () => Promise<void>;
  onNavigateTab: (tab: HudTabId) => void;
  onOpenGuide?: (topic?: OperatorGuideTopic) => void;
  initialAutoFillFlowOpen?: boolean;
}

const EFFECTIVE_CAP_ML = 600_000;
const FALLBACK_NETWORK_STAKE_ML = 189_000_000;
const BLOCKS_PER_MONTH = 21_600;
const PRESET_THRESHOLDS = [100, 105, 115, 125];
const PRESET_HOLD_DAYS = [1, 3, 7, 14, 30];

type StrategyFieldKey =
  | 'maxPoolCap'
  | 'launchTotalMl'
  | 'harvestMl'
  | 'basePrice'
  | 'autoFillSatPct'
  | 'autoFillMinBatch'
  | 'autoTrimThreshold';

interface NativeModalDialogProps {
  open: boolean;
  labelledBy: string;
  borderClassName: string;
  busy?: boolean;
  onClose: () => void;
  children: React.ReactNode;
}

function NativeModalDialog({
  open,
  labelledBy,
  borderClassName,
  busy = false,
  onClose,
  children,
}: NativeModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el || !open) return;
    if (!el.open && typeof el.showModal === 'function') {
      el.showModal();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={labelledBy}
      {...({ closedby: busy ? 'none' : 'closerequest' } as Record<string, string>)}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClose={() => {
        if (busy) {
          const el = dialogRef.current;
          if (el && !el.open && typeof el.showModal === 'function') {
            el.showModal();
          }
          return;
        }
        onClose();
      }}
      className={`m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border bg-[#111827] p-6 text-slate-100 shadow-2xl ${borderClassName}`}
    >
      {children}
    </dialog>
  );
}

interface PoolUnbondingMeta {
  amountMl: number;
  blocksRemaining: number;
  totalBlocks: number;
  startHeight: number | null;
}

interface PoolMaturityPopoverProps {
  poolLabel: string;
  poolUnbonding?: PoolUnbondingMeta | null;
  locks: UnbondingMaturityLock[];
  mode: OrchestratorState['mode'];
  activeChainHeight: number | null;
  observedBlockTimeSec: number;
  elapsedSinceAnchorSec: number;
  unbondingAnchorMs: number;
  countdownNowMs: number;
  expanded: boolean;
  onToggleExpanded: () => void;
  onOpenMaturityQueue: () => void;
  orphanMode?: boolean;
  containerClassName?: string;
}

function PoolMaturityPopover({
  poolLabel,
  poolUnbonding = null,
  locks,
  mode,
  activeChainHeight,
  observedBlockTimeSec,
  elapsedSinceAnchorSec,
  unbondingAnchorMs,
  countdownNowMs,
  expanded,
  onToggleExpanded,
  onOpenMaturityQueue,
  orphanMode = false,
  containerClassName = 'mt-2',
}: PoolMaturityPopoverProps) {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const popoverId = `pool-delg-popover-${safeId}`;
  const headingId = `pool-delg-popover-title-${safeId}`;
  const anchorName = `--pool-delg-anchor-${safeId}`;
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);

  // Dismiss cleanly if the user scrolls the trigger button behind the sticky top header,
  // out of view, or past the clip bounds of an enclosing scrollable window (without dismissing
  // when scrolling inside the popover itself or inside an unrelated scroll container).
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;
    const handleScroll = (event: Event) => {
      const trigger = triggerRef.current;
      const popover = popoverRef.current;
      if (!trigger || !popover) return;
      const target = event.target;
      if (target === popover || (target instanceof Node && popover.contains(target))) {
        return;
      }
      if (
        target !== document &&
        target !== document.documentElement &&
        target !== document.body &&
        !(target instanceof Node && target.contains(trigger))
      ) {
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const stickyHeader = document.querySelector('header.sticky');
      const stickyBottom = stickyHeader ? Math.max(0, stickyHeader.getBoundingClientRect().bottom) : 0;
      const scrollWindow = trigger.closest('[data-scroll-window]');
      const containerRect = scrollWindow?.getBoundingClientRect();
      const visibleTop = containerRect ? Math.max(stickyBottom, containerRect.top) : stickyBottom;
      const visibleBottom = containerRect
        ? Math.min(window.innerHeight, containerRect.bottom)
        : window.innerHeight;
      if (rect.bottom <= visibleTop + 2 || rect.top >= visibleBottom - 2) {
        try {
          popover.hidePopover?.();
        } catch {
          // Ignore if already closed
        }
      }
    };
    document.addEventListener('scroll', handleScroll, { passive: true, capture: true });
    return () => {
      document.removeEventListener('scroll', handleScroll, { capture: true });
    };
  }, [isOpen]);

  if (!poolUnbonding && locks.length === 0) return null;

  const summary = summarizePoolMaturityPopover({
    poolUnbonding,
    delegationLocks: locks,
    currentHeight: activeChainHeight,
  });
  const isRose = summary.tone === 'rose';

  const poolCd = poolUnbonding
    ? formatUnbondingCountdown({
        blocksRemaining: poolUnbonding.blocksRemaining,
        totalBlocks: poolUnbonding.totalBlocks,
        startHeight: poolUnbonding.startHeight,
        currentHeight: activeChainHeight,
        blockTimeSeconds: observedBlockTimeSec,
        elapsedSinceAnchorSec,
        anchorMs: unbondingAnchorMs,
        nowMs: countdownNowMs,
      })
    : null;

  const nextDelgLock = summary.nextDelegationLock;
  const nextDelgCd = nextDelgLock
    ? formatUnbondingCountdown({
        blocksRemaining: nextDelgLock.blocksRemaining,
        totalBlocks: nextDelgLock.totalBlocks,
        startHeight: nextDelgLock.startHeight,
        unlockHeight: nextDelgLock.unlockHeight,
        currentHeight: activeChainHeight,
        blockTimeSeconds: observedBlockTimeSec,
        elapsedSinceAnchorSec: nextDelgLock.pendingMempool ? 0 : elapsedSinceAnchorSec,
        anchorMs: unbondingAnchorMs,
        nowMs: countdownNowMs,
        pendingMempool: nextDelgLock.pendingMempool === true,
      })
    : null;

  const soonestCd =
    summary.soonestSource === 'pool'
      ? poolCd
      : summary.soonestSource === 'delegation'
        ? nextDelgCd
        : null;

  const compactEtaLabel =
    summary.allPendingMempool || !soonestCd
      ? 'Mempool'
      : summary.allMatured || (summary.totalCount === 1 && soonestCd.isMatured)
        ? 'Matured'
        : summary.maturedCount > 0 || soonestCd.isMatured
          ? `${Math.max(1, summary.maturedCount)}/${summary.totalCount} matured`
          : summary.totalCount > 1
            ? `Next ${soonestCd.etaShort}`
            : soonestCd.etaShort;

  const triggerLabel = orphanMode
    ? `External unbonding · ${summary.compactSummaryLabel}`
    : summary.compactSummaryLabel;

  const popoverTitle = orphanMode
    ? `External Unbonding Locks (${locks.length})`
    : poolUnbonding && locks.length > 0
      ? `Unbonding & Unstaking (${summary.totalCount})`
      : poolUnbonding
        ? 'Pool Unbonding Countdown'
        : `Delegation Unstaking Countdown (${locks.length})`;

  const closePopoverAndOpenQueue = () => {
    try {
      popoverRef.current?.hidePopover?.();
    } catch {
      // Ignore if already closed
    }
    onOpenMaturityQueue();
  };

  return (
    <div className={containerClassName || undefined}>
      <button
        ref={triggerRef}
        type="button"
        popoverTarget={popoverId}
        aria-expanded={isOpen}
        aria-controls={popoverId}
        title={`View ${summary.totalCount} unbonding/unstaking countdown${summary.totalCount === 1 ? '' : 's'} for ${poolLabel}`}
        style={{ ['anchorName' as string]: anchorName } as React.CSSProperties}
        className={`flex h-8 w-full items-center justify-between gap-2 rounded-lg border px-2.5 text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 ${
          isRose
            ? isOpen
              ? 'border-rose-400/70 bg-rose-500/20 text-rose-100 focus-visible:outline-rose-400'
              : 'border-rose-500/35 bg-rose-500/10 text-rose-200 hover:border-rose-400/55 hover:bg-rose-500/15 focus-visible:outline-rose-400'
            : isOpen
              ? 'border-amber-400/70 bg-amber-500/20 text-amber-100 focus-visible:outline-amber-400'
              : 'border-amber-500/35 bg-amber-500/10 text-amber-200 hover:border-amber-400/55 hover:bg-amber-500/15 focus-visible:outline-amber-400'
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Clock
            className={`h-3 w-3 shrink-0 ${isRose ? 'text-rose-400' : 'text-amber-400'}`}
            aria-hidden="true"
          />
          <span className="truncate font-medium tabular-nums">
            {triggerLabel}
          </span>
        </span>
        <span
          className={`flex shrink-0 items-center gap-1 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums ${
            isRose ? 'text-rose-300' : 'text-amber-300'
          }`}
        >
          <span>{compactEtaLabel}</span>
          <ChevronDown
            className={`h-3 w-3 shrink-0 motion-safe:transition-transform duration-150 ${
              isRose ? 'text-rose-300/80' : 'text-amber-300/80'
            } ${isOpen ? 'rotate-180' : 'rotate-0'}`}
            aria-hidden="true"
          />
        </span>
      </button>

      <div
        ref={popoverRef}
        id={popoverId}
        popover="auto"
        role="region"
        aria-labelledby={headingId}
        style={{ ['positionAnchor' as string]: anchorName } as React.CSSProperties}
        onToggle={(e) => {
          const nextState =
            e.newState ??
            (e.nativeEvent as unknown as { newState?: string } | undefined)?.newState;
          const opened = nextState === 'open';
          setIsOpen(opened);
          if (!opened && restoreFocusOnCloseRef.current) {
            restoreFocusOnCloseRef.current = false;
            triggerRef.current?.focus({ preventScroll: true });
          }
        }}
        className={isRose ? 'pool-delg-popover pool-delg-popover--rose' : 'pool-delg-popover'}
      >
        <div className="space-y-2">
          <div
            className={`flex items-start justify-between gap-2 border-b pb-2 text-[11px] ${
              isRose ? 'border-rose-500/20' : 'border-amber-500/20'
            }`}
          >
            <div className="flex min-h-6 min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <Clock
                  className={`h-3.5 w-3.5 shrink-0 ${isRose ? 'text-rose-400' : 'text-amber-400'}`}
                  aria-hidden="true"
                />
                <span
                  id={headingId}
                  className={`font-semibold whitespace-nowrap ${
                    isRose ? 'text-rose-200' : 'text-amber-200'
                  }`}
                >
                  {popoverTitle}
                </span>
              </div>
              <span
                className={`font-mono text-[10px] whitespace-nowrap ${
                  isRose ? 'text-rose-300/90' : 'text-amber-300/90'
                }`}
              >
                7,200-block lock
              </span>
            </div>
            <button
              type="button"
              popoverTarget={popoverId}
              popoverTargetAction="hide"
              aria-label={`Close unbonding countdown details for ${poolLabel}`}
              onClick={() => {
                restoreFocusOnCloseRef.current = true;
              }}
              className={`inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded border border-slate-700/80 bg-slate-900/90 text-slate-400 focus-visible:outline-2 focus-visible:outline-offset-1 ${
                isRose
                  ? 'hover:border-rose-500/40 hover:text-rose-200 focus-visible:outline-rose-400'
                  : 'hover:border-amber-500/40 hover:text-amber-200 focus-visible:outline-amber-400'
              }`}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="space-y-1.5">
            {poolUnbonding && poolCd && (
              <div className="rounded-md border border-rose-500/30 bg-rose-950/20 px-2.5 py-2 text-[10px]">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-rose-300">
                      POOL UNBONDING
                    </span>
                    <span className="font-mono font-semibold text-white tabular-nums">
                      {formatMl(poolUnbonding.amountMl, mode, 2)}
                    </span>
                  </div>
                  <span className="font-mono font-semibold text-rose-300 tabular-nums">
                    {poolCd.isMatured ? 'Matured · Ready to Spend' : `${poolCd.etaShort} remaining`}
                  </span>
                </div>
                <div
                  className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                  role="progressbar"
                  aria-label={`${poolLabel} unbonding progress`}
                  aria-valuenow={Math.round(poolCd.progressPct)}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="h-full rounded-full bg-rose-500 transition-all duration-300"
                    style={{ width: `${poolCd.progressPct}%` }}
                  />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-slate-300 tabular-nums">
                  <span>
                    {poolCd.remainingBlocks.toLocaleString()} of {poolCd.totalBlocks.toLocaleString()} blocks left ({poolCd.progressPct.toFixed(1)}%)
                  </span>
                  <span>
                    {poolCd.unlockHeight !== null ? `Unlock #${poolCd.unlockHeight.toLocaleString()}` : '7,200-block lock'}
                    {poolCd.unlockDateLabel ? ` · Est. ${poolCd.unlockDateLabel}` : ''}
                  </span>
                </div>
              </div>
            )}

            {(expanded ? locks : locks.slice(0, 3)).map((lk) => {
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
              const isDecommLock = lk.kind === 'pool_decommission';
              return (
                <div
                  key={lk.id}
                  className={`rounded-md border bg-[#0b1120]/90 px-2.5 py-2 text-[10px] ${
                    isDecommLock ? 'border-rose-500/25' : 'border-amber-500/20'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-mono font-semibold text-white tabular-nums">
                      {formatMl(lk.amountMl, mode, 2)}{' '}
                      <span className="font-normal text-slate-400">
                        ({lk.kind === 'delegation_unstake'
                          ? 'Unstake Sweep'
                          : isDecommLock
                            ? 'Pool Decommission'
                            : 'Harvest Lock'})
                      </span>
                    </span>
                    <span
                      className={`font-mono font-semibold tabular-nums ${
                        isDecommLock ? 'text-rose-300' : 'text-amber-300'
                      }`}
                    >
                      {lk.pendingMempool
                        ? `Mempool · ~${cd.etaShort}`
                        : cd.isMatured
                          ? 'Matured · Spendable'
                          : `${cd.etaShort} (${cd.remainingBlocks.toLocaleString()} blks)`}
                    </span>
                  </div>
                  <div
                    className="mt-1 h-1 w-full overflow-hidden rounded-full bg-slate-800"
                    role="progressbar"
                    aria-label={`${lk.poolLabel} delegation unbonding progress`}
                    aria-valuenow={Math.round(cd.progressPct)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        isDecommLock ? 'bg-rose-500' : 'bg-amber-400'
                      }`}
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
          </div>

          {locks.length > 3 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-1.5 text-[10px] text-amber-200/90">
              <span className="font-mono">
                {expanded
                  ? `Showing all ${locks.length} active delegation locks`
                  : `+${locks.length - 3} more active delegation lock${locks.length - 3 === 1 ? '' : 's'}`}
              </span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={onToggleExpanded}
                  className="font-semibold text-amber-300 underline decoration-amber-400/60 underline-offset-2 hover:text-amber-200"
                >
                  {expanded ? 'Show fewer' : `Show all ${locks.length}`}
                </button>
                <button
                  type="button"
                  onClick={closePopoverAndOpenQueue}
                  className="font-medium text-amber-300 underline decoration-amber-400/60 underline-offset-2 hover:text-amber-200"
                >
                  Open Maturity Queue
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 border-t border-slate-800/80 pt-1.5 text-[10px] text-slate-400">
              <span className="truncate font-medium text-slate-300">{poolLabel}</span>
              <button
                type="button"
                onClick={closePopoverAndOpenQueue}
                className={`shrink-0 font-medium underline underline-offset-2 whitespace-nowrap ${
                  isRose
                    ? 'text-rose-300 decoration-rose-400/60 hover:text-rose-200'
                    : 'text-amber-300 decoration-amber-400/60 hover:text-amber-200'
                }`}
              >
                Open Maturity Queue
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface LaunchReadyConfirmModalProps {
  open: boolean;
  breakdown: PoolDeployBreakdown;
  comparison: LaunchVsManualComparison;
  nextPoolNumber: number;
  customLaunchThresholdMl: number;
  busy: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function LaunchReadyConfirmModal({
  open,
  breakdown,
  comparison,
  nextPoolNumber,
  customLaunchThresholdMl,
  busy,
  errorMessage = null,
  onCancel,
  onConfirm,
}: LaunchReadyConfirmModalProps) {
  const launchMinFloorMl = breakdown.pledgePerPoolMl + breakdown.feeBufferPerPoolMl;
  const perPoolSuffix = breakdown.poolCount > 1 ? ' / pool' : '';

  return (
    <NativeModalDialog
      open={open}
      labelledBy="launch-ready-modal-title"
      borderClassName="border-emerald-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2.5 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
              COMPOUND &amp; AUTO-GROW · NOTIFY &amp; HOLD
            </span>
          </div>
          <h1
            id="launch-ready-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Confirm Live Mainnet Launch ({breakdown.poolCount} Pool
            {breakdown.poolCount === 1 ? '' : 's'})
          </h1>
          <p className="leading-relaxed">
            Broadcasts real <span className="font-mono text-slate-200">staking_create_pool</span>{' '}
            transaction{breakdown.poolCount === 1 ? '' : 's'} on Mintlayer Mainnet using your
            Auto-Grow threshold (<span className="font-mono text-emerald-300">{customLaunchThresholdMl.toLocaleString()} ML</span>):
            fixed <span className="font-mono text-white">{breakdown.pledgePerPoolMl.toLocaleString()} ML</span> pledge plus reserve above{' '}
            <span className="font-mono text-white">{launchMinFloorMl.toLocaleString()} ML</span> as self-delegation.
          </p>

          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Pool Count</span>
              <span className="text-white">
                {breakdown.poolCount} pool{breakdown.poolCount === 1 ? '' : 's'} (next: Pool #{nextPoolNumber})
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Operator Pledge (Fixed)</span>
              <span className="text-white">
                {breakdown.pledgePerPoolMl.toLocaleString()} ML{perPoolSuffix}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Self-Delegation (Auto-Grow)</span>
              <span className="text-sky-300">
                {breakdown.selfDelegationPerPoolMl.toLocaleString()} ML{perPoolSuffix}
                {breakdown.selfDelegationPerPoolMl === 0 ? ' (Pure Compound)' : ''}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Fee Buffer</span>
              <span className="text-slate-200">{breakdown.feeBufferPerPoolMl.toLocaleString()} ML / pool</span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-300">Total Reserve Required</span>
              <span className="font-semibold text-emerald-300">
                {breakdown.totalAllPoolsMl.toLocaleString()} ML
              </span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Cost per Block (Default)</span>
              <span className="text-slate-200">{breakdown.costPerBlockMl} ML</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Margin Ratio (Default)</span>
              <span className="text-slate-200">{breakdown.marginRatioPct}%</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Cold Decommission Dest</span>
              <span className={breakdown.hasColdAddress ? 'text-amber-300' : 'text-rose-400'}>
                {breakdown.hasColdAddress
                  ? formatAddressPreviewEnds(breakdown.coldDecommissionAddress)
                  : 'Not configured'}
              </span>
            </div>
          </div>

          {comparison.differsInAnyStake && (
            <div className="rounded-lg border border-sky-500/30 bg-sky-950/25 px-3 py-2 text-[11px] text-sky-200">
              Uses Auto-Grow sizing ({breakdown.pledgePerPoolMl.toLocaleString()} ML pledge +{' '}
              {breakdown.selfDelegationPerPoolMl.toLocaleString()} ML self-delg), not your manual
              Deploy Mainnet Pool defaults ({comparison.manualPledgeMl.toLocaleString()} ML +{' '}
              {comparison.manualSelfDelegationMl.toLocaleString()} ML self-delg).
            </div>
          )}

          {!breakdown.hasColdAddress && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                Configure an external Cold Decommission Address (<span className="font-mono">mtc1…</span>)
                in Wallets &amp; Custody before launching a Mainnet pool.
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !breakdown.hasColdAddress}
          onClick={onConfirm}
          className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
        >
          {busy ? 'Launching…' : 'Confirm & Launch'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export interface DeployMainnetPoolConfirmModalProps {
  open: boolean;
  breakdown: PoolDeployBreakdown;
  comparison: LaunchVsManualComparison;
  isAutoGrowActive: boolean;
  nextPoolNumber: number;
  busy: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeployMainnetPoolConfirmModal({
  open,
  breakdown,
  comparison,
  isAutoGrowActive,
  nextPoolNumber,
  busy,
  errorMessage = null,
  onCancel,
  onConfirm,
}: DeployMainnetPoolConfirmModalProps) {
  return (
    <NativeModalDialog
      open={open}
      labelledBy="deploy-pool-modal-title"
      borderClassName="border-emerald-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2.5 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-300">
              MANUAL DEPLOY · SAVED GLOBAL DEFAULTS
            </span>
          </div>
          <h1
            id="deploy-pool-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Deploy New Live Mainnet Pool (Pool #{nextPoolNumber})
          </h1>
          <p className="leading-relaxed">
            Broadcasts 1 real <span className="font-mono text-slate-200">staking_create_pool</span>{' '}
            transaction immediately using your saved Global Default Parameters, regardless of Reward Strategy mode or Auto-Grow reserve target.
          </p>

          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Pool Count</span>
              <span className="text-white">1 pool (Pool #{nextPoolNumber})</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Operator Pledge (Default)</span>
              <span className="text-white">{breakdown.pledgePerPoolMl.toLocaleString()} ML</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Self-Delegation (Default)</span>
              <span className="text-sky-300">
                {breakdown.selfDelegationPerPoolMl.toLocaleString()} ML
                {breakdown.selfDelegationPerPoolMl === 0 ? ' (Pure Compound)' : ''}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Fee Buffer</span>
              <span className="text-slate-200">{breakdown.feeBufferPerPoolMl.toLocaleString()} ML</span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-300">Total Spendable Required</span>
              <span className="font-semibold text-emerald-300">
                {breakdown.totalPerPoolMl.toLocaleString()} ML
              </span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Cost per Block (Default)</span>
              <span className="text-slate-200">{breakdown.costPerBlockMl} ML</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Margin Ratio (Default)</span>
              <span className="text-slate-200">{breakdown.marginRatioPct}%</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Cold Decommission Dest</span>
              <span className={breakdown.hasColdAddress ? 'text-amber-300' : 'text-rose-400'}>
                {breakdown.hasColdAddress
                  ? formatAddressPreviewEnds(breakdown.coldDecommissionAddress)
                  : 'Not configured'}
              </span>
            </div>
          </div>

          {isAutoGrowActive && comparison.differsInAnyStake && (
            <div className="rounded-lg border border-sky-500/30 bg-sky-950/25 px-3 py-2 text-[11px] text-sky-200">
              Uses your saved Defaults ({breakdown.pledgePerPoolMl.toLocaleString()} ML pledge +{' '}
              {breakdown.selfDelegationPerPoolMl.toLocaleString()} ML self-delg), rather than
              Auto-Grow&apos;s Launch Ready size ({comparison.launchPledgeMl.toLocaleString()} ML +{' '}
              {comparison.launchSelfDelegationMl.toLocaleString()} ML self-delg).
            </div>
          )}

          {!breakdown.hasColdAddress && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                Configure an external Cold Decommission Address (<span className="font-mono">mtc1…</span>)
                in Wallets &amp; Custody before deploying a Mainnet pool.
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !breakdown.hasColdAddress}
          onClick={onConfirm}
          className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
        >
          {busy ? 'Broadcasting…' : 'Confirm & Broadcast Pool'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export interface TopUpSelfDelegationModalProps {
  open: boolean;
  pool: StakingPool | null;
  confirmedSpendableMl: number;
  reservedForOtherPendingStakesMl?: number;
  mlUsdPrice: number;
  walletReady: boolean;
  walletNotReadyReason: string | null;
  busy: boolean;
  errorMessage?: string | null;
  initialAmountMl?: number | null;
  onCancel: () => void;
  onConfirm: (amountMl: number) => void;
}

export function TopUpSelfDelegationModal({
  open,
  pool,
  confirmedSpendableMl,
  reservedForOtherPendingStakesMl = 0,
  mlUsdPrice,
  walletReady,
  walletNotReadyReason,
  busy,
  errorMessage = null,
  initialAmountMl = null,
  onCancel,
  onConfirm,
}: TopUpSelfDelegationModalProps) {
  const safeReservedOtherMl =
    Number.isFinite(reservedForOtherPendingStakesMl) && reservedForOtherPendingStakesMl > 0
      ? reservedForOtherPendingStakesMl
      : 0;
  const effectiveSpendableMl = Math.max(0, confirmedSpendableMl - safeReservedOtherMl);
  const maxSafeTopUpMl = computeMaxSafeTopUpMl(effectiveSpendableMl);
  const defaultSuggestedAmount = (targetPool: StakingPool | null): string => {
    if (typeof initialAmountMl === 'number' && Number.isFinite(initialAmountMl) && initialAmountMl >= 1) {
      return String(initialAmountMl);
    }
    if (!targetPool) return '';
    const prev = buildTopUpSelfDelegationPreview(targetPool, 0, effectiveSpendableMl);
    const fill = Math.min(prev.remainingToOptimalCapMl, prev.maxSafeTopUpMl);
    if (fill >= 1) return String(Math.floor(fill * 100) / 100);
    return '';
  };

  const [amountText, setAmountText] = useState<string>(() => defaultSuggestedAmount(pool));
  const poolIdKey = pool?.id ?? null;

  useEffect(() => {
    if (open && pool) {
      setAmountText(defaultSuggestedAmount(pool));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, poolIdKey]);

  if (!open || !pool) return null;

  const validation = validateTopUpAmountInput(amountText, maxSafeTopUpMl);
  const effectiveAddMl = validation.ok ? validation.value : 0;
  const showInlineAmountError =
    !validation.ok && (amountText.trim() !== '' || maxSafeTopUpMl < MANUAL_TOPUP_MIN_ML);
  const preview = buildTopUpSelfDelegationPreview(pool, effectiveAddMl, effectiveSpendableMl);
  const capPctLabel =
    pool.oversaturationThresholdPct > 0 && pool.oversaturationThresholdPct < 100
      ? `${pool.oversaturationThresholdPct}%`
      : '100%';
  const canReachFullCap =
    preview.remainingToOptimalCapMl >= 1 &&
    preview.maxSafeTopUpMl >= preview.remainingToOptimalCapMl;
  const maxSafePresetMl = Math.floor(maxSafeTopUpMl * 100) / 100;
  const hasPendingHarvest = Boolean(pool.selfDelegation.pendingHarvestTxId);
  const hasPendingUnstake = Boolean(pool.selfDelegation.pendingUnstakeTxId);
  const hasQueuedTopUp = (pool.pendingSelfDelegationTargetMl ?? 0) > 0;
  const canConfirm =
    !busy &&
    walletReady &&
    !hasPendingHarvest &&
    !hasPendingUnstake &&
    !hasQueuedTopUp &&
    validation.ok &&
    effectiveAddMl >= MANUAL_TOPUP_MIN_ML;

  return (
    <NativeModalDialog
      open={open}
      labelledBy="top-up-self-delg-modal-title"
      borderClassName="border-violet-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <PlusCircle className="mt-0.5 h-5 w-5 shrink-0 text-violet-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-3 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200">
              LIVE MAINNET · DELEGATION_STAKE
            </span>
          </div>
          <h1
            id="top-up-self-delg-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Top Up Self-Delegation — {pool.label}
          </h1>
          <p className="leading-relaxed">
            Stakes confirmed spendable ML from your PC Staging Wallet directly into{' '}
            <span className="font-mono text-white">{pool.label}</span>&apos;s self-delegation slot via{' '}
            <span className="font-mono text-slate-200">delegation_stake</span>
            {!pool.selfDelegation.delegationId
              ? ' (automatically running delegation_create first for Account 0)'
              : ''}. Staking activates on confirmation (~2 min) with zero restart.
          </p>

          {/* Amount Input + Quick Presets */}
          <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="top-up-amount-input" className="font-medium text-slate-200">
                Amount to Add (ML)
              </label>
              <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                Staging Spendable: {confirmedSpendableMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
                {' · '}Max Safe: {maxSafeTopUpMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
              </span>
            </div>
            <input
              id="top-up-amount-input"
              type="number"
              min={MANUAL_TOPUP_MIN_ML}
              step="any"
              disabled={busy}
              value={amountText}
              aria-invalid={showInlineAmountError ? 'true' : 'false'}
              aria-describedby={
                showInlineAmountError ? 'top-up-amount-help top-up-amount-error' : 'top-up-amount-help'
              }
              onChange={(e) => setAmountText(e.target.value)}
              className={`w-full rounded-lg border bg-[#111827] px-3 py-2 font-mono text-sm text-white ${
                showInlineAmountError
                  ? 'border-rose-500/80 bg-rose-950/20'
                  : 'border-slate-700'
              }`}
              placeholder="e.g. 10000"
            />
            <div className="flex flex-wrap gap-1.5">
              {[1_000, 10_000, 50_000].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={busy || maxSafeTopUpMl < preset}
                  onClick={() => setAmountText(String(preset))}
                  className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-[11px] text-slate-200 hover:border-violet-500/50 hover:text-white disabled:opacity-40"
                >
                  +{preset.toLocaleString()} ML
                </button>
              ))}
              {preview.remainingToOptimalCapMl >= 1 && (
                <button
                  type="button"
                  disabled={busy || !canReachFullCap}
                  title={
                    canReachFullCap
                      ? `Fill ${pool.label} to ${capPctLabel} cap (~${preview.optimalCapMl.toLocaleString()} ML)`
                      : `Requires ${preview.remainingToOptimalCapMl.toLocaleString()} ML spendable to reach ${capPctLabel} cap (use Max Safe to stake all available funds)`
                  }
                  onClick={() => setAmountText(String(preview.remainingToOptimalCapMl))}
                  className="rounded border border-violet-500/45 bg-violet-500/15 px-2 py-1 font-mono text-[11px] font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-40"
                >
                  Fill to {capPctLabel} Cap ({preview.remainingToOptimalCapMl.toLocaleString()} ML)
                </button>
              )}
              {maxSafePresetMl >= 1 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setAmountText(String(maxSafePresetMl))}
                  className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-[11px] text-slate-300 hover:border-slate-500 hover:text-white disabled:opacity-40"
                >
                  Max Safe ({maxSafePresetMl.toLocaleString()} ML)
                </button>
              )}
            </div>
            <p id="top-up-amount-help" className="text-[11px] text-slate-400">
              Retains {MANUAL_TOPUP_GAS_RESERVE_ML_UI} ML gas reserve in Account 0
              {safeReservedOtherMl > 0
                ? ` plus ${safeReservedOtherMl.toLocaleString()} ML reserved for other queued self-delegations`
                : ''}. Withdrawing later triggers Mintlayer&apos;s 7,200-block (~10-day) maturity lock.
            </p>
            {showInlineAmountError && !validation.ok && (
              <p id="top-up-amount-error" className="text-[11px] text-rose-300">
                {validation.message}
              </p>
            )}
          </div>

          {/* Pre-Broadcast Breakdown */}
          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Pool ID</span>
              <span className="text-slate-200">{formatAddressPreviewEnds(pool.poolAddress)}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Delegation Slot</span>
              <span className="text-sky-300">
                {pool.selfDelegation.delegationId
                  ? formatAddressPreviewEnds(pool.selfDelegation.delegationId)
                  : 'New slot (delegation_create)'}
              </span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Amount to Stake</span>
              <span className="font-semibold text-violet-300">
                +{effectiveAddMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML ({formatUsd(effectiveAddMl * mlUsdPrice)})
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Projected Self-Delegation</span>
              <span className="text-white">
                {preview.currentSelfDelegationMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} →{' '}
                {preview.projectedSelfDelegationMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Projected Total Pool Stake</span>
              <span className="text-white">
                {Math.round(preview.currentTotalStakeMl).toLocaleString()} →{' '}
                {Math.round(preview.projectedTotalStakeMl).toLocaleString()} ML
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Projected Saturation ({OPTIMAL_POOL_SATURATION_CAP_ML_UI.toLocaleString()} ML Cap)</span>
              <span
                className={
                  preview.willExceedOptimalCap
                    ? 'font-semibold text-rose-400'
                    : preview.projectedSaturationPct >= 85
                      ? 'font-semibold text-amber-300'
                      : 'font-semibold text-emerald-400'
                }
              >
                {formatSaturationPct(preview.currentSaturationPct)} → {formatSaturationPct(preview.projectedSaturationPct)}
              </span>
            </div>
          </div>

          {!walletReady && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>{walletNotReadyReason || 'Open and unlock your hot wallet in Wallets & Custody before staking.'}</span>
            </div>
          )}

          {hasPendingHarvest && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-amber-500/45 bg-amber-950/35 px-3 py-2 text-[11px] text-amber-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
              <span>
                A reward harvest withdrawal for {pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before topping up self-delegation.
              </span>
            </div>
          )}

          {hasPendingUnstake && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-amber-500/45 bg-amber-950/35 px-3 py-2 text-[11px] text-amber-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
              <span>
                A self-delegation unstake/sweep for {pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before topping up self-delegation.
              </span>
            </div>
          )}

          {hasQueuedTopUp && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-violet-500/45 bg-violet-950/35 px-3 py-2 text-[11px] text-violet-100"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-300" aria-hidden="true" />
              <span>
                {pool.label} already has a queued self-delegation top-up (+{(pool.pendingSelfDelegationTargetMl ?? 0).toLocaleString()} ML) awaiting confirmation.
              </span>
            </div>
          )}

          {effectiveAddMl > 0 && (preview.willExceedOptimalCap || preview.willTripOversaturationThreshold) && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-100">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
              <span>
                <strong className="text-amber-300">Oversaturation warning:</strong>{' '}
                Adding {effectiveAddMl.toLocaleString()} ML raises {pool.label} to{' '}
                <span className="font-mono text-white">{formatSaturationPct(preview.projectedSaturationPct)}</span>
                {preview.willExceedOptimalCap
                  ? ` (above Mintlayer's ${OPTIMAL_POOL_SATURATION_CAP_ML_UI.toLocaleString()} ML effective balance cap — excess stake dilutes yield)`
                  : ''}
                {preview.willTripOversaturationThreshold
                  ? ` and reaches your ${pool.oversaturationThresholdPct}% oversaturation hold threshold.`
                  : '.'}
              </span>
            </div>
          )}

          {pool.marginRatioPct >= 100 && (
            <div className="rounded-lg border border-sky-500/30 bg-sky-950/25 px-3 py-2 text-[11px] text-sky-200">
              This pool has 100% Margin Ratio: adding self-delegation increases total pool stake toward the 599,990 ML cap so you capture more blocks, while all block rewards compound directly into pool pledge.
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>

      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!canConfirm}
          onClick={() => {
            if (canConfirm) onConfirm(effectiveAddMl);
          }}
          className="rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
        >
          {busy
            ? 'Staking…'
            : effectiveAddMl >= MANUAL_TOPUP_MIN_ML
              ? `Confirm & Stake +${effectiveAddMl.toLocaleString()} ML`
              : 'Confirm & Stake'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export interface UnstakeSelfDelegationModalProps {
  open: boolean;
  pool: StakingPool | null;
  mainWalletAddress: string;
  stagingWalletAddress: string;
  confirmedSpendableMl: number;
  mlUsdPrice: number;
  walletReady: boolean;
  walletNotReadyReason: string | null;
  autoFillActiveWithAutopilot?: boolean;
  busy: boolean;
  errorMessage?: string | null;
  initialMode?: UnstakeSelfDelegationMode;
  initialDestination?: UnstakeSelfDelegationDestination;
  initialAmountMl?: number | null;
  onCancel: () => void;
  onConfirm: (opts: {
    mode: UnstakeSelfDelegationMode;
    amountMl?: number;
    destination: UnstakeSelfDelegationDestination;
  }) => void;
}

export function UnstakeSelfDelegationModal({
  open,
  pool,
  mainWalletAddress,
  stagingWalletAddress,
  confirmedSpendableMl,
  mlUsdPrice,
  walletReady,
  walletNotReadyReason,
  autoFillActiveWithAutopilot = false,
  busy,
  errorMessage = null,
  initialMode,
  initialDestination = 'main_wallet',
  initialAmountMl = null,
  onCancel,
  onConfirm,
}: UnstakeSelfDelegationModalProps) {
  const isDecommissionedPool =
    pool?.state === 'UNBONDING_LOCK' || pool?.state === 'SWEPT_COMPLETE';
  const totalAvailableMl = getPoolSelfDelegationTotalMl(pool);
  const canUsePartial = !isDecommissionedPool && totalAvailableMl >= MANUAL_UNSTAKE_MIN_ML;
  const resolveDefaultMode = (): UnstakeSelfDelegationMode => {
    if (!canUsePartial) return 'full';
    if (initialMode === 'full' || initialMode === 'partial') return initialMode;
    return 'partial';
  };
  const resolveDefaultAmount = (): string => {
    if (typeof initialAmountMl === 'number' && Number.isFinite(initialAmountMl) && initialAmountMl >= 1) {
      return String(initialAmountMl);
    }
    if (!pool || !canUsePartial) return '';
    const half = Math.floor((totalAvailableMl / 2) * 100) / 100;
    if (half >= 1) return String(half);
    return String(Math.floor(totalAvailableMl * 100) / 100);
  };
  const resolveDefaultDestination = (): UnstakeSelfDelegationDestination => {
    const hasMain = mainWalletAddress.trim().length > 0;
    const hasStaging = stagingWalletAddress.trim().length > 0;
    if (initialDestination === 'staging_wallet' && hasStaging) return 'staging_wallet';
    if (hasMain) return 'main_wallet';
    if (hasStaging) return 'staging_wallet';
    return 'main_wallet';
  };

  const [mode, setMode] = useState<UnstakeSelfDelegationMode>(() => resolveDefaultMode());
  const [destination, setDestination] = useState<UnstakeSelfDelegationDestination>(() =>
    resolveDefaultDestination()
  );
  const [amountText, setAmountText] = useState<string>(() => resolveDefaultAmount());
  const poolIdKey = pool?.id ?? null;

  useEffect(() => {
    if (open && pool) {
      setMode(resolveDefaultMode());
      setDestination(resolveDefaultDestination());
      setAmountText(resolveDefaultAmount());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, poolIdKey, isDecommissionedPool]);

  if (!open || !pool) return null;

  const effectiveMode: UnstakeSelfDelegationMode = canUsePartial ? mode : 'full';
  const validation =
    effectiveMode === 'partial'
      ? validateUnstakeAmountInput(amountText, totalAvailableMl)
      : totalAvailableMl > 0
        ? ({ ok: true, value: totalAvailableMl } as const)
        : ({
            ok: false,
            reason: 'below_min' as const,
            message: 'No self-delegation balance is currently available to sweep.',
          } as const);
  const effectiveWithdrawMl =
    effectiveMode === 'full'
      ? totalAvailableMl
      : validation.ok
        ? validation.value
        : 0;
  const showInlineAmountError =
    effectiveMode === 'partial' && !validation.ok && amountText.trim() !== '';
  const preview = buildUnstakeSelfDelegationPreview(pool, effectiveMode, effectiveWithdrawMl);

  const cleanMain = mainWalletAddress.trim();
  const cleanStaging = stagingWalletAddress.trim();
  const selectedDestAddr = destination === 'staging_wallet' ? cleanStaging : cleanMain;
  const hasSelectedDest = selectedDestAddr.length > 0;
  const hasPendingHarvest = Boolean(pool.selfDelegation.pendingHarvestTxId);
  const hasPendingUnstake = Boolean(pool.selfDelegation.pendingUnstakeTxId);
  const hasQueuedTopUp = (pool.pendingSelfDelegationTargetMl ?? 0) > 0;
  const canConfirm =
    !busy &&
    walletReady &&
    hasSelectedDest &&
    !hasPendingHarvest &&
    !hasPendingUnstake &&
    !hasQueuedTopUp &&
    validation.ok &&
    effectiveWithdrawMl > 0;

  return (
    <NativeModalDialog
      open={open}
      labelledBy="unstake-self-delg-modal-title"
      borderClassName="border-amber-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <MinusCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-3 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
              {isDecommissionedPool
                ? 'POST-DECOMMISSION RECOVERY · STAKING_SWEEP_DELEGATION'
                : effectiveMode === 'full'
                  ? 'LIVE MAINNET · STAKING_SWEEP_DELEGATION'
                  : 'LIVE MAINNET · DELEGATION_WITHDRAW'}
            </span>
          </div>
          <h1
            id="unstake-self-delg-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            {isDecommissionedPool
              ? `Sweep Remaining Self-Delegation — ${pool.label}`
              : `Unstake Self-Delegation — ${pool.label}`}
          </h1>
          <p className="leading-relaxed">
            {isDecommissionedPool ? (
              <>
                Sweeps all remaining self-delegated ML out of decommissioned{' '}
                <span className="font-mono text-white">{pool.label}</span> via{' '}
                <span className="font-mono text-slate-200">staking_sweep_delegation</span> so your
                7,200-block (~10-day) maturity countdown begins immediately.
              </>
            ) : (
              <>
                Withdraws self-delegated ML from <span className="font-mono text-white">{pool.label}</span>{' '}
                <strong className="text-emerald-300">without decommissioning the pool</strong> (your
                pool stays online signing blocks). Withdrawn ML enters Mintlayer&apos;s protocol{' '}
                <strong className="text-amber-300">7,200-block (~10-day) maturity lock</strong>{' '}
                before becoming spendable.
              </>
            )}
          </p>

          {/* Mode Selector (Active Pools Only) */}
          {!isDecommissionedPool && (
            <div className="grid grid-cols-2 gap-2" role="group" aria-label="Unstake mode">
              <button
                type="button"
                disabled={busy || !canUsePartial}
                aria-pressed={effectiveMode === 'partial'}
                onClick={() => setMode('partial')}
                className={`rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-40 ${
                  effectiveMode === 'partial'
                    ? 'border-amber-500/70 bg-amber-500/15 text-white'
                    : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:border-slate-500'
                }`}
              >
                <div className="font-semibold">Partial Unstake</div>
                <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                  delegation_withdraw · custom ML
                </div>
              </button>
              <button
                type="button"
                disabled={busy || totalAvailableMl <= 0}
                aria-pressed={effectiveMode === 'full'}
                onClick={() => setMode('full')}
                className={`rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-40 ${
                  effectiveMode === 'full'
                    ? 'border-amber-500/70 bg-amber-500/15 text-white'
                    : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:border-slate-500'
                }`}
              >
                <div className="font-semibold">Unstake All (Full Sweep)</div>
                <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                  staking_sweep_delegation · 0 dust
                </div>
              </button>
            </div>
          )}

          {/* Partial Amount Input + Presets */}
          {effectiveMode === 'partial' && (
            <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="unstake-amount-input" className="font-medium text-slate-200">
                  Amount to Unstake (ML)
                </label>
                <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                  Available: {totalAvailableMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML
                </span>
              </div>
              <input
                id="unstake-amount-input"
                type="number"
                min={MANUAL_UNSTAKE_MIN_ML}
                step="any"
                disabled={busy}
                value={amountText}
                aria-invalid={showInlineAmountError ? 'true' : 'false'}
                aria-describedby={
                  showInlineAmountError
                    ? 'unstake-amount-help unstake-amount-error'
                    : 'unstake-amount-help'
                }
                onChange={(e) => setAmountText(e.target.value)}
                className={`w-full rounded-lg border bg-[#111827] px-3 py-2 font-mono text-sm text-white ${
                  showInlineAmountError
                    ? 'border-rose-500/80 bg-rose-950/20'
                    : 'border-slate-700'
                }`}
                placeholder="e.g. 10000"
              />
              <div className="flex flex-wrap gap-1.5">
                {[0.25, 0.5, 0.75].map((frac) => {
                  const presetVal = Math.floor(totalAvailableMl * frac * 100) / 100;
                  return (
                    <button
                      key={frac}
                      type="button"
                      disabled={busy || presetVal < MANUAL_UNSTAKE_MIN_ML}
                      onClick={() => setAmountText(String(presetVal))}
                      className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-[11px] text-slate-200 hover:border-amber-500/50 hover:text-white disabled:opacity-40"
                    >
                      {Math.round(frac * 100)}% ({presetVal.toLocaleString()} ML)
                    </button>
                  );
                })}
                <button
                  type="button"
                  disabled={busy || totalAvailableMl < MANUAL_UNSTAKE_MIN_ML}
                  onClick={() => setMode('full')}
                  className="rounded border border-amber-500/45 bg-amber-500/15 px-2 py-1 font-mono text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-40"
                >
                  100% Full Sweep ({totalAvailableMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML)
                </button>
              </div>
              <p id="unstake-amount-help" className="text-[11px] text-slate-400">
                Accrued delegation rewards realize first (logged as taxable harvest income), then staked
                principal (non-taxable capital return). To empty 100% with 0 dust or 0 ML gas balance,
                select Unstake All (Full Sweep).
              </p>
              {showInlineAmountError && !validation.ok && (
                <p id="unstake-amount-error" className="text-[11px] text-rose-300">
                  {validation.message}
                </p>
              )}
            </div>
          )}

          {/* Destination Selector (strict verified wallet choices only) */}
          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
            <div className="font-medium text-slate-200">
              Payout Destination (Unlocks after 7,200 blocks / ~10 days)
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="group" aria-label="Unstake destination">
              <button
                type="button"
                disabled={busy || !cleanMain}
                aria-pressed={destination === 'main_wallet'}
                onClick={() => setDestination('main_wallet')}
                className={`rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-40 ${
                  destination === 'main_wallet'
                    ? 'border-sky-500/70 bg-sky-500/15 text-white'
                    : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-slate-500'
                }`}
              >
                <div className="font-semibold">Main Wallet (Default)</div>
                <div className="mt-0.5 font-mono text-[10px] text-sky-300">
                  {cleanMain ? formatAddressPreviewEnds(cleanMain) : 'Not configured in Wallets'}
                </div>
              </button>
              <button
                type="button"
                disabled={busy || !cleanStaging}
                aria-pressed={destination === 'staging_wallet'}
                onClick={() => setDestination('staging_wallet')}
                className={`rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-40 ${
                  destination === 'staging_wallet'
                    ? 'border-violet-500/70 bg-violet-500/15 text-white'
                    : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-slate-500'
                }`}
              >
                <div className="font-semibold">PC Staging Wallet (Re-Stake)</div>
                <div className="mt-0.5 font-mono text-[10px] text-violet-300">
                  {cleanStaging ? formatAddressPreviewEnds(cleanStaging) : 'Hot wallet address unavailable'}
                </div>
              </button>
            </div>
          </div>

          {/* Pre-Broadcast Breakdown */}
          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Pool ID</span>
              <span className="text-slate-200">{formatAddressPreviewEnds(pool.poolAddress)}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Delegation Slot</span>
              <span className="text-sky-300">
                {pool.selfDelegation.delegationId
                  ? formatAddressPreviewEnds(pool.selfDelegation.delegationId)
                  : 'Verified via delegation_list_ids'}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">RPC Method</span>
              <span className="text-amber-200">{preview.rpcMethodLabel}</span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Amount to Unstake</span>
              <span className="font-semibold text-amber-300">
                -{preview.withdrawAmountMl.toLocaleString(undefined, { maximumFractionDigits: 6 })} ML (
                {formatUsd(preview.withdrawAmountMl * mlUsdPrice)})
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Principal / Accrued Rewards</span>
              <span className="text-slate-200">
                {preview.estimatedPrincipalPortionMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML principal
                {preview.estimatedRewardsPortionMl > 0
                  ? ` + ${preview.estimatedRewardsPortionMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML rewards`
                  : ''}
              </span>
            </div>
            {!isDecommissionedPool && (
              <>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Projected Self-Delegation</span>
                  <span className="text-white">
                    {preview.currentSelfDelegationMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} →{' '}
                    {preview.projectedSelfDelegationMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Projected Pool Saturation</span>
                  <span className="text-emerald-300">
                    {formatSaturationPct(preview.currentSaturationPct)} → {formatSaturationPct(preview.projectedSaturationPct)}
                  </span>
                </div>
              </>
            )}
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Protocol Maturity Lock</span>
              <span className="text-amber-300">7,200 blocks (~10 days)</span>
            </div>
          </div>

          {!walletReady && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                {walletNotReadyReason || 'Open and unlock your hot wallet in Wallets & Custody before unstaking.'}
              </span>
            </div>
          )}

          {!hasSelectedDest && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                Selected payout wallet address is not configured. Configure your Main Wallet in Wallets &amp; Custody or select PC Staging Wallet.
              </span>
            </div>
          )}

          {(hasPendingHarvest || hasPendingUnstake || hasQueuedTopUp) && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-amber-500/45 bg-amber-950/35 px-3 py-2 text-[11px] text-amber-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
              <span>
                {hasPendingUnstake
                  ? `An unstake/sweep for ${pool.label} is already pending confirmation.`
                  : hasPendingHarvest
                    ? `A reward harvest for ${pool.label} is confirming in the mempool.`
                    : `${pool.label} has a queued self-delegation top-up awaiting confirmation.`}{' '}
                Wait for block confirmation (~2 min) before submitting another delegation transaction.
              </span>
            </div>
          )}

          {effectiveMode === 'partial' && confirmedSpendableMl < 0.05 && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
              <span>
                Partial <span className="font-mono">delegation_withdraw</span> pays its small network fee
                (~0.01 ML) from PC Staging Wallet UTXOs (currently{' '}
                {confirmedSpendableMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML). If your
                Staging balance is 0 ML, switch to <strong className="text-white">Unstake All (Full Sweep)</strong>,
                which deducts the fee directly from the delegation balance.
              </span>
            </div>
          )}

          {autoFillActiveWithAutopilot && !isDecommissionedPool && (
            <div className="flex items-start gap-2 rounded-lg border border-violet-500/40 bg-violet-950/25 px-3 py-2 text-[11px] text-violet-100">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-300" aria-hidden="true" />
              <span>
                <strong className="text-violet-200">Auto-Fill Existing Pools is ON:</strong>{' '}
                Autopilot automatically re-stakes spendable PC Staging Wallet ML into unfilled target pools.
                {destination === 'staging_wallet'
                  ? ' Funds maturing back into PC Staging Wallet will be auto-staked again unless you switch strategy or pause Autopilot.'
                  : ' Unstaking to your Main Wallet keeps these funds safely outside the PC Staging Wallet.'}
              </span>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>

      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={!canConfirm}
          onClick={() => {
            if (canConfirm) {
              onConfirm({
                mode: effectiveMode,
                ...(effectiveMode === 'partial' ? { amountMl: effectiveWithdrawMl } : {}),
                destination,
              });
            }
          }}
          className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
        >
          {busy
            ? effectiveMode === 'full'
              ? 'Sweeping…'
              : 'Unstaking…'
            : effectiveMode === 'full'
              ? `Confirm & Sweep ${effectiveWithdrawMl.toLocaleString(undefined, { maximumFractionDigits: effectiveWithdrawMl > 0 && effectiveWithdrawMl < 1 ? 6 : 2 })} ML`
              : `Confirm & Unstake -${effectiveWithdrawMl.toLocaleString(undefined, { maximumFractionDigits: effectiveWithdrawMl > 0 && effectiveWithdrawMl < 1 ? 6 : 2 })} ML`}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export interface SweepModeConfirmModalProps {
  open: boolean;
  sweepThresholdMl: number;
  mainWalletDepositAddress: string;
  busy: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function SweepModeConfirmModal({
  open,
  sweepThresholdMl,
  mainWalletDepositAddress,
  busy,
  errorMessage = null,
  onCancel,
  onConfirm,
}: SweepModeConfirmModalProps) {
  return (
    <NativeModalDialog
      open={open}
      labelledBy="sweep-mode-modal-title"
      borderClassName="border-sky-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <Wallet className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2.5 text-xs text-slate-300">
          <h1
            id="sweep-mode-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Confirm Sweep to Main Wallet (Live Mainnet)
          </h1>
          <p className="leading-relaxed">
            Routes future harvested rewards above {sweepThresholdMl} ML to{' '}
            <span className="font-mono text-sky-300">
              {formatAddressPreviewEnds(mainWalletDepositAddress || '')}
            </span>.
          </p>
          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
        >
          {busy ? 'Switching…' : 'Confirm Switch'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export type GrowFleetCardAction = 'switch_hold' | 'open_auto_fill_modal' | 'blocked_at_ceiling';

export function resolveGrowFleetCardAction(params: {
  activePools: ReadonlyArray<
    Pick<
      StakingPool,
      | 'id'
      | 'poolAddress'
      | 'state'
      | 'oversaturationThresholdPct'
      | 'totalStakeMl'
      | 'pendingSelfDelegationTargetMl'
    >
  >;
  maxPoolCap: number;
  autoFillTargetSaturationPct: number;
  autoFillPoolSelection: AutoFillPoolSelection;
  autoFillTargetPoolId: string | null;
}): GrowFleetCardAction {
  const {
    activePools,
    maxPoolCap,
    autoFillTargetSaturationPct,
    autoFillPoolSelection,
    autoFillTargetPoolId,
  } = params;
  if (activePools.length < maxPoolCap) {
    return 'switch_hold';
  }
  const hasPoolHeadroom = (
    p: Pick<
      StakingPool,
      'state' | 'oversaturationThresholdPct' | 'totalStakeMl' | 'pendingSelfDelegationTargetMl'
    >
  ): boolean => {
    if (p.state !== 'STAKING_ACTIVE') return false;
    const capMl = computeAutoFillCapMlClient(
      autoFillTargetSaturationPct,
      p.oversaturationThresholdPct
    );
    return p.totalStakeMl + (p.pendingSelfDelegationTargetMl ?? 0) + 1 <= capMl;
  };
  let hasUnfilledTargetPool = false;
  if (autoFillPoolSelection === 'selected_pool') {
    const targetKey = (autoFillTargetPoolId || '').trim().toLowerCase();
    const selectedPool = targetKey
      ? activePools.find(
          (p) =>
            p.id.trim().toLowerCase() === targetKey ||
            p.poolAddress.trim().toLowerCase() === targetKey
        ) ?? null
      : null;
    hasUnfilledTargetPool = Boolean(selectedPool && hasPoolHeadroom(selectedPool));
  } else {
    hasUnfilledTargetPool = activePools.some(hasPoolHeadroom);
  }
  if (hasUnfilledTargetPool) {
    return 'open_auto_fill_modal';
  }
  if (activePools.length < MAX_GLOBAL_FLEET_POOLS) {
    return 'switch_hold';
  }
  return 'blocked_at_ceiling';
}

export interface AutoFillModeConfirmModalProps {
  open: boolean;
  targetSaturationPct: number;
  targetCapMl: number;
  poolSelection: AutoFillPoolSelection;
  selectedPoolLabel: string | null;
  harvestThresholdMl: number;
  minBatchMl: number;
  customLaunchThresholdMl: number;
  launchBehavior?: PoolLaunchBehavior;
  confirmedSpendableMl?: number;
  activePoolCount?: number;
  autoFillPhase?: AutoFillPhase;
  activeTargetPoolLabel?: string | null;
  remainingToTargetMl?: number | null;
  reservedPendingSelfDelegationMl?: number;
  autopilotEnabled: boolean;
  busy: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function AutoFillModeConfirmModal({
  open,
  targetSaturationPct,
  targetCapMl,
  poolSelection,
  selectedPoolLabel,
  harvestThresholdMl,
  minBatchMl,
  customLaunchThresholdMl,
  launchBehavior = 'manual_hold',
  confirmedSpendableMl = 0,
  activePoolCount = 0,
  autoFillPhase = 'filling_pool',
  activeTargetPoolLabel = null,
  remainingToTargetMl = null,
  reservedPendingSelfDelegationMl = 0,
  autopilotEnabled,
  busy,
  errorMessage = null,
  onCancel,
  onConfirm,
}: AutoFillModeConfirmModalProps) {
  const safeSpendableMl =
    Number.isFinite(confirmedSpendableMl) && confirmedSpendableMl > 0 ? confirmedSpendableMl : 0;
  const safeMinBatchMl = Math.max(1, Number.isFinite(minBatchMl) ? minBatchMl : 1);
  const safeActivePools =
    Number.isFinite(activePoolCount) && activePoolCount >= 0 ? Math.floor(activePoolCount) : 0;
  const dynamicGasReserveMl = Math.max(2, safeActivePools * 0.5 + 2);
  const safeReservedPendingMl =
    Number.isFinite(reservedPendingSelfDelegationMl) && reservedPendingSelfDelegationMl > 0
      ? reservedPendingSelfDelegationMl
      : 0;
  const totalReservedMl = dynamicGasReserveMl + safeReservedPendingMl;
  const netAvailableAfterReserveMl = Math.max(0, safeSpendableMl - totalReservedMl);
  const hasRemainingHeadroom =
    typeof remainingToTargetMl === 'number' &&
    Number.isFinite(remainingToTargetMl) &&
    remainingToTargetMl > 0;
  const isFinalCapCompletion =
    hasRemainingHeadroom &&
    remainingToTargetMl >= 1 &&
    remainingToTargetMl < safeMinBatchMl &&
    netAvailableAfterReserveMl >= remainingToTargetMl;
  const willStakeNextTick =
    autoFillPhase === 'filling_pool' &&
    (netAvailableAfterReserveMl >= safeMinBatchMl || isFinalCapCompletion);
  const estimatedStakeMl = willStakeNextTick
    ? Math.floor(
        (hasRemainingHeadroom
          ? Math.min(netAvailableAfterReserveMl, remainingToTargetMl)
          : netAvailableAfterReserveMl) * 100
      ) / 100
    : 0;
  const showStagingBalanceDisclosure = safeSpendableMl >= safeMinBatchMl;
  const targetPoolPhrase =
    poolSelection === 'selected_pool'
      ? selectedPoolLabel || activeTargetPoolLabel || 'your selected target pool'
      : activeTargetPoolLabel
        ? `${activeTargetPoolLabel} (lowest-saturation active pool)`
        : 'your lowest-saturation active pool';

  return (
    <NativeModalDialog
      open={open}
      labelledBy="autofill-mode-modal-title"
      borderClassName="border-violet-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <Layers className="mt-0.5 h-5 w-5 shrink-0 text-violet-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2.5 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200">
              COMPOUND &amp; GROW · AUTO-FILL EXISTING POOLS
            </span>
          </div>
          <h1
            id="autofill-mode-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Confirm Switch to Auto-Fill Existing Pools
          </h1>
          <p className="leading-relaxed">
            Unfilled target pool(s) keep their own rewards compounding in-place with zero 10-day harvest lockup and zero fees.
            Rewards (&gt;= <span className="font-mono text-white">{harvestThresholdMl.toLocaleString()} ML</span>) harvested from
            already-full pools (or non-target pools in Selected Pool mode) route to your PC Staging Wallet, and confirmed spendable ML
            above your dynamic gas reserve automatically stakes via{' '}
            <span className="font-mono text-slate-200">delegation_stake</span> when Autopilot is ON and your hot wallet is unlocked.
          </p>
          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Pool Target Rule</span>
              <span className="text-violet-300">
                {poolSelection === 'selected_pool'
                  ? selectedPoolLabel
                    ? `Selected (${selectedPoolLabel})`
                    : 'Selected Pool (choose after switch)'
                  : 'Lowest-Saturation Active Pool'}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Target Saturation Cap</span>
              <span className="text-white">
                {targetSaturationPct}% (~{targetCapMl.toLocaleString()} ML)
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Min Auto-Stake Batch</span>
              <span className="text-slate-200">{minBatchMl.toLocaleString()} ML</span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Once Target Pool(s) Full</span>
              <span className="text-emerald-300">
                {launchBehavior === 'auto_launch'
                  ? `Auto-Launch next pool at ${customLaunchThresholdMl.toLocaleString()} ML`
                  : `Accumulate to ${customLaunchThresholdMl.toLocaleString()} ML (Notify & Hold)`}
              </span>
            </div>
          </div>
          {showStagingBalanceDisclosure && (
            <div className="flex items-start gap-2 rounded-lg border border-violet-500/40 bg-violet-950/30 px-3 py-2 text-[11px] text-violet-100">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-300" aria-hidden="true" />
              <span>
                <strong className="text-white">Existing Staging Wallet Balance:</strong>{' '}
                Your PC Staging Wallet (Account 0) currently holds{' '}
                <span className="font-mono font-semibold text-white">
                  {safeSpendableMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
                </span>{' '}
                confirmed spendable.{' '}
                {autoFillPhase === 'accumulating_next_pool' || autoFillPhase === 'saturated_at_cap' ? (
                  <>
                    Because your target pool(s) are already at your {targetSaturationPct}% saturation cap,
                    Autopilot will <strong className="text-white">not</strong> stake this balance on the next tick —
                    it remains in PC Staging Wallet toward your{' '}
                    <span className="font-mono text-white">{customLaunchThresholdMl.toLocaleString()} ML</span>{' '}
                    next-pool reserve (retaining the dynamic{' '}
                    <span className="font-mono text-violet-200">{dynamicGasReserveMl.toLocaleString()} ML</span>{' '}
                    gas reserve). If a target pool later opens headroom below cap, Autopilot will stake spendable ML
                    via <span className="font-mono">delegation_stake</span> (withdrawing staked self-delegation triggers
                    Mintlayer&apos;s 7,200-block (~10-day) maturity lock).
                  </>
                ) : autoFillPhase === 'awaiting_pool_or_funds' ? (
                  <>
                    No active unfilled target pool is ready to auto-fill yet — once an active target pool has headroom
                    below your {targetSaturationPct}% cap{' '}
                    {autopilotEnabled
                      ? '(with your hot wallet unlocked)'
                      : 'and you turn Autopilot ON (with your hot wallet unlocked)'}
                    , Autopilot will stake spendable ML via <span className="font-mono">delegation_stake</span> while
                    retaining the dynamic{' '}
                    <span className="font-mono text-violet-200">{dynamicGasReserveMl.toLocaleString()} ML</span>{' '}
                    gas reserve. Withdrawing staked self-delegation later triggers Mintlayer&apos;s 7,200-block (~10-day) maturity lock.
                  </>
                ) : willStakeNextTick ? (
                  <>
                    {autopilotEnabled
                      ? 'On the next Autopilot tick, Autopilot will stake'
                      : 'Once you turn Autopilot ON (with your hot wallet unlocked), Autopilot will stake'}{' '}
                    up to{' '}
                    <span className="font-mono font-semibold text-white">
                      ~{estimatedStakeMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
                    </span>{' '}
                    into {targetPoolPhrase} via <span className="font-mono">delegation_stake</span> (up to its target saturation cap)
                    while retaining the dynamic{' '}
                    <span className="font-mono text-violet-200">{dynamicGasReserveMl.toLocaleString()} ML</span>{' '}
                    gas reserve
                    {safeReservedPendingMl > 0
                      ? ` (+${safeReservedPendingMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML queued self-delegation reserve)`
                      : ''}
                    . Withdrawing staked self-delegation later triggers Mintlayer&apos;s 7,200-block (~10-day) maturity lock.
                  </>
                ) : (
                  <>
                    After retaining the dynamic{' '}
                    <span className="font-mono text-violet-200">{dynamicGasReserveMl.toLocaleString()} ML</span>{' '}
                    gas reserve
                    {safeReservedPendingMl > 0
                      ? ` (+${safeReservedPendingMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML queued self-delegation reserve)`
                      : ''}
                    , net stakeable balance (
                    <span className="font-mono text-white">
                      ~{netAvailableAfterReserveMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ML
                    </span>
                    ) is below your <span className="font-mono text-white">{safeMinBatchMl.toLocaleString()} ML</span>{' '}
                    Min Auto-Stake Batch — Autopilot will wait until net spendable reaches{' '}
                    {safeMinBatchMl.toLocaleString()} ML (or finishes capping {targetPoolPhrase}) before staking via{' '}
                    <span className="font-mono">delegation_stake</span>. Withdrawing staked self-delegation later triggers
                    Mintlayer&apos;s 7,200-block (~10-day) maturity lock.
                  </>
                )}
              </span>
            </div>
          )}
          {!autopilotEnabled && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
              Autopilot is currently OFF — switching saves your Auto-Fill configuration, and no automatic{' '}
              <span className="font-mono">delegation_stake</span> broadcasts will occur until you turn Autopilot ON.
            </div>
          )}
          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="rounded-lg bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
        >
          {busy ? 'Switching…' : 'Confirm Auto-Fill Mode'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export interface AutoLaunchConfirmModalProps {
  open: boolean;
  mode: RewardStrategyMode;
  customLaunchThresholdMl: number;
  launchSelfDelegationMl: number;
  targetSaturationPct: number;
  targetCapMl: number;
  activePoolCount: number;
  maxPoolCap: number;
  confirmedSpendableMl: number;
  coldDecommissionAddress: string;
  autopilotEnabled: boolean;
  timeoutCooldownRemainingSec?: number | null;
  busy: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function AutoLaunchConfirmModal({
  open,
  mode,
  customLaunchThresholdMl,
  launchSelfDelegationMl,
  targetSaturationPct,
  targetCapMl,
  activePoolCount,
  maxPoolCap,
  confirmedSpendableMl,
  coldDecommissionAddress,
  autopilotEnabled,
  timeoutCooldownRemainingSec = null,
  busy,
  errorMessage = null,
  onCancel,
  onConfirm,
}: AutoLaunchConfirmModalProps) {
  const coldTrimmed = (coldDecommissionAddress || '').trim();
  const hasColdAddress =
    coldTrimmed.length > 0 && validateMintlayerAddress(coldTrimmed, ['mtc']).valid;
  const safeSpendableMl =
    Number.isFinite(confirmedSpendableMl) && confirmedSpendableMl > 0 ? confirmedSpendableMl : 0;
  const safeActiveCount = Math.max(0, Math.floor(activePoolCount));
  const safeMaxCap = Math.max(0, Math.floor(maxPoolCap));
  const remainingSlots = Math.max(0, safeMaxCap - safeActiveCount);
  const affordableNow =
    customLaunchThresholdMl > 0
      ? Math.min(remainingSlots, Math.floor(safeSpendableMl / customLaunchThresholdMl))
      : 0;
  const cooldownSec =
    typeof timeoutCooldownRemainingSec === 'number' &&
    Number.isFinite(timeoutCooldownRemainingSec) &&
    timeoutCooldownRemainingSec > 0
      ? Math.ceil(timeoutCooldownRemainingSec)
      : 0;
  const isAutoFill = mode === 'auto_fill_pools';

  return (
    <NativeModalDialog
      open={open}
      labelledBy="auto-launch-modal-title"
      borderClassName="border-amber-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <Rocket className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2.5 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
              COMPOUND &amp; GROW · MAINNET AUTO-LAUNCH
            </span>
          </div>
          <h1
            id="auto-launch-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Confirm Enable Auto-Launch New Pools
          </h1>
          <p className="leading-relaxed">
            Allows Autopilot to autonomously broadcast live{' '}
            <span className="font-mono text-slate-200">staking_create_pool</span> transactions on
            Mintlayer Mainnet when your confirmed PC Staging Wallet balance reaches{' '}
            <span className="font-mono text-emerald-300">
              {customLaunchThresholdMl.toLocaleString()} ML
            </span>
            .
          </p>

          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Growth Mode</span>
              <span className="text-emerald-300">
                {isAutoFill ? 'Auto-Fill & Auto-Launch' : 'Auto-Grow & Auto-Launch'}
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Per-Pool Creation Size</span>
              <span className="text-right text-white">
                40,000 ML pledge + {launchSelfDelegationMl.toLocaleString()} ML self-delg + 25 ML fee ={' '}
                {customLaunchThresholdMl.toLocaleString()} ML
              </span>
            </div>
            {isAutoFill && (
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Post-Creation Fill</span>
                <span className="text-right text-violet-300">
                  Auto-stake up to {targetSaturationPct}% (~{targetCapMl.toLocaleString()} ML) before next pool
                </span>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Fleet Cap</span>
              <span className="text-white">
                Active {safeActiveCount} / {safeMaxCap} pools (up to {remainingSlots} new pool
                {remainingSlots === 1 ? '' : 's'})
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Confirmed Staging Balance</span>
              <span className="text-slate-200">
                {Math.floor(safeSpendableMl).toLocaleString()} ML (~{affordableNow} pool
                {affordableNow === 1 ? '' : 's'} affordable now)
              </span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Cold Decommission Dest</span>
              <span className={hasColdAddress ? 'text-amber-300' : 'text-rose-400'}>
                {hasColdAddress ? formatAddressPreviewEnds(coldTrimmed) : 'Not configured'}
              </span>
            </div>
          </div>

          <ul className="list-disc space-y-1 pl-4 text-[11px] leading-relaxed text-slate-300">
            <li>
              Each <span className="font-mono text-slate-200">staking_create_pool</span> permanently
              locks <strong className="text-white">40,000 ML</strong> behind Mintlayer&apos;s{' '}
              <span className="font-mono text-amber-300">7,200</span>-block (~10-day) unbonding lock
              controlled solely by your Cold Decommission key.
            </li>
            <li>
              Launches 1 pool at a time after block confirmation (~2 min/block; ~4 min per
              create+fill cycle with Auto-Fill ON), respects PC Resource Guard &amp; Low-Disk Brake,
              and pauses automatically on any ambiguous RPC timeout.
            </li>
            <li>
              Turning off Auto-Launch or switching to Sweep stops autonomous pool creation
              immediately.
            </li>
          </ul>

          {cooldownSec > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                Ambiguous <span className="font-mono">staking_create_pool</span> timeout hold-off
                active ({formatCountdownSeconds(cooldownSec)} / {cooldownSec}s remaining). Sync your
                wallet and inspect Active Staking Pools before re-enabling Auto-Launch.
              </span>
            </div>
          )}

          {!hasColdAddress && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                Configure a valid external Cold Decommission Address (<span className="font-mono">mtc1…</span>)
                in Wallets &amp; Custody before enabling Auto-Launch New Pools.
              </span>
            </div>
          )}

          {!autopilotEnabled && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
              Autopilot is currently OFF — confirming arms Auto-Launch, and no autonomous{' '}
              <span className="font-mono">staking_create_pool</span> broadcasts will occur until you
              turn Autopilot ON.
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !hasColdAddress || cooldownSec > 0}
          onClick={onConfirm}
          className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
        >
          {busy ? 'Enabling…' : 'Confirm Enable Auto-Launch'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

export interface AutoTrimConfirmModalProps {
  open: boolean;
  targetSaturationPct: number;
  targetCapMl: number;
  autoTrimThresholdMl: number;
  stagingWalletAddress: string;
  autopilotEnabled: boolean;
  busy: boolean;
  errorMessage: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function AutoTrimConfirmModal({
  open,
  targetSaturationPct,
  targetCapMl,
  autoTrimThresholdMl,
  stagingWalletAddress,
  autopilotEnabled,
  busy,
  errorMessage,
  onCancel,
  onConfirm,
}: AutoTrimConfirmModalProps) {
  const safeCapMl = Number.isFinite(targetCapMl) ? Math.max(0, targetCapMl) : 599_990;
  const safeThreshMl = Number.isFinite(autoTrimThresholdMl)
    ? Math.max(1, autoTrimThresholdMl)
    : 1_000;
  const triggerTotalMl = safeCapMl + safeThreshMl;
  const stagingTrimmed = (stagingWalletAddress || '').trim();

  return (
    <NativeModalDialog
      open={open}
      labelledBy="auto-trim-modal-title"
      borderClassName="border-cyan-500/45"
      busy={busy}
      onClose={onCancel}
    >
      <div className="flex items-start gap-3">
        <MinusCircle className="mt-0.5 h-5 w-5 shrink-0 text-cyan-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-2.5 text-xs text-slate-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded border border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-200">
              COMPOUND &amp; GROW · AUTO-TRIM EXCESS SELF-DELEGATION
            </span>
          </div>
          <h1
            id="auto-trim-modal-title"
            className="font-display text-lg font-semibold text-white"
          >
            Confirm Enable Auto-Trim Excess Self-Delegation
          </h1>
          <p className="leading-relaxed">
            Allows Autopilot to automatically run{' '}
            <span className="font-mono text-slate-200">delegation_withdraw</span> whenever an
            active pool&apos;s total stake exceeds your target saturation cap by at least{' '}
            <span className="font-mono text-cyan-300">{safeThreshMl.toLocaleString()} ML</span>,
            returning the excess self-delegation to your PC Staging Wallet while leaving the pool
            active and pinned right at cap.
          </p>

          <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Target Pool Cap</span>
              <span className="text-right text-white">
                {targetSaturationPct}% (~{safeCapMl.toLocaleString()} ML)
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Excess Trim Trigger</span>
              <span className="text-right text-cyan-300">
                &gt;= {safeThreshMl.toLocaleString()} ML above cap (&gt;= {triggerTotalMl.toLocaleString()} ML)
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Trim Source</span>
              <span className="text-right text-slate-200">
                Self-delegation (mdelg1…) on active pools
              </span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-slate-400">Destination</span>
              <span className="text-right text-emerald-300">
                PC Staging Wallet{' '}
                {stagingTrimmed ? `(${formatAddressPreviewEnds(stagingTrimmed)})` : '(Account 0)'}
              </span>
            </div>
            <div className="flex justify-between gap-2 border-t border-slate-800 pt-1.5">
              <span className="text-slate-400">Unbonding Lock</span>
              <span className="text-right text-amber-300">7,200 blocks (~10 days) per trim</span>
            </div>
          </div>

          <ul className="list-disc space-y-1 pl-4 text-[11px] leading-relaxed text-slate-300">
            <li>
              Ideal for <strong className="text-white">100%-margin pools</strong> where compounded
              pledge rewards gradually push total stake above cap: Auto-Trim withdraws the matching
              excess from self-delegation to feed your next pool automatically.
            </li>
            <li>
              Never touches your 40,000 ML operator pledge or third-party delegators, never trims
              below target cap (zero Auto-Fill oscillation; if an individual pool has a tighter
              per-pool Oversaturation Threshold, Auto-Trim respects that lower cap), and leaves
              pools actively staking.
            </li>
            <li>
              Partial <span className="font-mono text-slate-200">delegation_withdraw</span> requires
              at least <span className="font-mono text-slate-200">0.02 ML</span> spendable gas UTXO
              in PC Staging Wallet; if remaining self-delegation is less than or equal to the
              excess, <span className="font-mono text-slate-200">staking_sweep_delegation</span>{' '}
              sweeps the final remainder cleanly.
            </li>
            <li>
              Turning off Auto-Trim or switching to Sweep stops autonomous trimming immediately.
            </li>
          </ul>

          {!autopilotEnabled && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
              Autopilot is currently OFF — confirming arms Auto-Trim, and no automatic{' '}
              <span className="font-mono">delegation_withdraw</span> transactions will run until you
              turn Autopilot ON.
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-100"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span className="break-words">{errorMessage}</span>
            </div>
          )}
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button
          type="button"
          autoFocus
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="rounded-lg bg-cyan-600 px-4 py-2 text-xs font-semibold text-white hover:bg-cyan-500 disabled:opacity-40"
        >
          {busy ? 'Enabling…' : 'Confirm Enable Auto-Trim'}
        </button>
      </div>
    </NativeModalDialog>
  );
}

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
        label: 'Fleet Paused (No Lockup)',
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
  onFleetStakingAction,
  onPoolAction,
  onTopUpPoolSelfDelegation,
  onUnstakePoolSelfDelegation,
  onInstallCore,
  onStartCore,
  onStopCore,
  onRestartCore,
  onNavigateTab,
  onOpenGuide,
  initialAutoFillFlowOpen,
}: CommandCenterProps) {
  const rs = state.rewardStrategy;
  const cfg = state.globalConfig;
  const price = rs.effectiveMlUsdPrice || cfg.referenceMlUsdPrice;
  const unit = 'ML';
  const autoFillFlow =
    rs.autoFillFlow ??
    computeAutoFillRedistributionFlow({
      pools: state.pools,
      taxLedger: state.taxLedger,
      unbondingLocks: state.unbondingLocks,
      mainWalletDepositAddress: state.vault.mainWalletDepositAddress,
      confirmedSpendableMl: state.liveDaemonWallet.confirmedSpendableMl,
      persistedAutoFillTotalStakedMl: rs.autoFillTotalStakedMl,
      persistedAutoFillLastStakedAt: rs.autoFillLastStakedAt,
      activeTargetPoolId: rs.autoFillActivePoolId,
    });
  const formatFlowUtcStamp = (iso: string | null | undefined): string => {
    if (!iso || typeof iso !== 'string') return '—';
    const trimmed = iso.trim();
    if (trimmed.length < 16) return trimmed;
    return `${trimmed.slice(0, 10)} ${trimmed.slice(11, 16)} UTC`;
  };
  const formatFlowPillMl = (value: number): string => {
    if (!Number.isFinite(value) || value <= 0) return '0';
    return value.toLocaleString(undefined, {
      maximumFractionDigits: value >= 100 ? 0 : 2,
    });
  };
  const activePools = state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
  const pausableFleetPools = state.pools.filter(
    (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
  );
  const pausedFleetPools = state.pools.filter((p) => p.state === 'PAUSED_MAINTENANCE');
  const hasFleetStakingControl = pausableFleetPools.length > 0 || pausedFleetPools.length > 0;
  const isFleetPaused =
    pausedFleetPools.length > 0 &&
    (pausableFleetPools.length === 0 || state.liveDaemonWallet.stakingStatus === 'paused');
  const activeChainHeight =
    state.benchmark.liveChainHeight ??
    state.configSync.indexer.liveChainHeight ??
    state.sharedNodeDaemon.chainHeight;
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
      return (
        getEffectiveLockBlocksRemaining(a, activeChainHeight) -
        getEffectiveLockBlocksRemaining(b, activeChainHeight)
      );
    });
  const hasActiveUnbonding = unbondingPools.length > 0 || activeUnbondingDelegations.length > 0;
  const hasImminentUnbonding = hasImminentOverviewUnbonding(
    unbondingPools,
    activeUnbondingDelegations,
    activeChainHeight
  );
  // Anchor multi-day unbonding countdowns to Mintlayer's protocol target (120s/block) so
  // short-term PoS block-time streaks never skew 7,200-block maturity ETAs by days.
  const observedBlockTimeSec =
    state.dashboardTelemetry.networkPulse.targetBlockTimeSeconds ?? 120;
  const unbondingAnchorKey = `${unbondingPools
    .map((p) => `${p.id}=${p.unbondingBlocksRemaining}`)
    .join(',')}:${activeUnbondingDelegations
    .map((l) => `${l.id}=${l.blocksRemaining}:${l.pendingMempool ? 1 : 0}`)
    .join(',')}`;
  const orderedPoolData = orderOverviewPools(state.pools);
  const { locksByPoolId, orphanLocks } = partitionOverviewUnbondingLocks(
    state.pools,
    activeUnbondingDelegations
  );
  const [unbondingAnchorMs, setUnbondingAnchorMs] = useState<number>(() => Date.now());
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());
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
  const [fleetStakingBusy, setFleetStakingBusy] = useState(false);
  const liveActionSubmittingRef = useRef(false);
  const [confirmLivePoolAction, setConfirmLivePoolAction] = useState<
    | { scope: 'pool'; pool: StakingPool; action: 'harvest_now' }
    | { scope: 'fleet'; action: 'pause_maintenance' | 'resume_staking' }
    | null
  >(null);
  const [confirmSweepModalOpen, setConfirmSweepModalOpen] = useState(false);
  const [sweepModeError, setSweepModeError] = useState<string | null>(null);
  const [confirmAutoFillModalOpen, setConfirmAutoFillModalOpen] = useState(false);
  const [autoFillModeError, setAutoFillModeError] = useState<string | null>(null);
  const [confirmAutoLaunchModalOpen, setConfirmAutoLaunchModalOpen] = useState(false);
  const [autoLaunchError, setAutoLaunchError] = useState<string | null>(null);
  const [confirmAutoTrimModalOpen, setConfirmAutoTrimModalOpen] = useState(false);
  const [autoTrimError, setAutoTrimError] = useState<string | null>(null);
  const [growFleetBlockedNotice, setGrowFleetBlockedNotice] = useState<string | null>(null);
  const [confirmLaunchReadyOpen, setConfirmLaunchReadyOpen] = useState(false);
  const [launchReadyError, setLaunchReadyError] = useState<string | null>(null);
  const [deployPoolModalOpen, setDeployPoolModalOpen] = useState(false);
  const [deployPoolError, setDeployPoolError] = useState<string | null>(null);
  const [deployingPool, setDeployingPool] = useState(false);
  const [topUpTargetPoolId, setTopUpTargetPoolId] = useState<string | null>(null);
  const [topUpBusy, setTopUpBusy] = useState(false);
  const [topUpError, setTopUpError] = useState<string | null>(null);
  const [topUpNoticeBanner, setTopUpNoticeBanner] = useState<string | null>(null);
  const [unstakeTargetPoolId, setUnstakeTargetPoolId] = useState<string | null>(null);
  const [unstakeBusy, setUnstakeBusy] = useState(false);
  const [unstakeError, setUnstakeError] = useState<string | null>(null);
  const [unstakeNoticeBanner, setUnstakeNoticeBanner] = useState<string | null>(null);
  const [strategyBusy, setStrategyBusy] = useState(false);
  const [launchingPool, setLaunchingPool] = useState(false);
  const [busyPoolIds, setBusyPoolIds] = useState<Record<string, boolean>>({});
  const [autoFillFlowOpen, setAutoFillFlowOpen] = useState<boolean>(
    () => initialAutoFillFlowOpen ?? false
  );
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>({});

  // Advanced Reward Strategy drafts & validation / saved feedback
  const focusedFieldRef = useRef<string | null>(null);
  const capDraggingRef = useRef<boolean>(false);
  const calcDirtyRef = useRef<boolean>(false);
  const calcSimDirtyRef = useRef<boolean>(false);
  const oversatDirtyRef = useRef<boolean>(false);
  const savedTimersRef = useRef<Partial<Record<StrategyFieldKey, number>>>({});
  const lastSubmittedStrategyRef = useRef<Partial<Record<StrategyFieldKey, number>>>({});
  const calcBannerTimerRef = useRef<number | null>(null);
  const [capDraft, setCapDraft] = useState<number>(rs.maxPoolCap);
  const [launchTotalMlText, setLaunchTotalMlText] = useState<string>(String(rs.customLaunchThresholdMl));
  const [harvestMlText, setHarvestMlText] = useState<string>(String(rs.harvestThresholdMl));
  const [basePriceText, setBasePriceText] = useState<string>(String(rs.baseMlUsdPrice));
  const [autoFillSatPctText, setAutoFillSatPctText] = useState<string>(
    String(rs.autoFillTargetSaturationPct)
  );
  const [autoFillMinBatchText, setAutoFillMinBatchText] = useState<string>(
    String(rs.autoFillMinBatchMl)
  );
  const [autoTrimThresholdText, setAutoTrimThresholdText] = useState<string>(
    String(rs.autoTrimThresholdMl)
  );
  const [strategyFieldErrors, setStrategyFieldErrors] = useState<
    Partial<Record<StrategyFieldKey, { message: string; suggestedValue?: number }>>
  >({});
  const [strategyFieldSaved, setStrategyFieldSaved] = useState<
    Partial<Record<StrategyFieldKey, boolean>>
  >({});
  const [strategyLiveAnnouncement, setStrategyLiveAnnouncement] = useState<string>('');
  const [refreshingPrice, setRefreshingPrice] = useState(false);

  // Advanced Yield & Fee Calculator drafts (migrated from ProfitOptimizer)
  const [calcSyncNonce, setCalcSyncNonce] = useState(0);
  const [oversatSyncNonce, setOversatSyncNonce] = useState(0);
  const [calcPoolCount, setCalcPoolCount] = useState(Math.max(1, cfg.targetPoolCount));
  const [calcPledgeText, setCalcPledgeText] = useState(String(cfg.defaultPledgeMl));
  const [calcSelfDelgText, setCalcSelfDelgText] = useState(String(cfg.defaultSelfDelegationMl));
  const [calcCostText, setCalcCostText] = useState(String(cfg.defaultCostPerBlockMl));
  const [calcMarginText, setCalcMarginText] = useState(String(cfg.defaultMarginRatioPct));
  const [calcExternalMl, setCalcExternalMl] = useState(390_000);
  const [calcRefPrice, setCalcRefPrice] = useState(cfg.referenceMlUsdPrice);
  const [calcTargetMonthlyMl, setCalcTargetMonthlyMl] = useState(cfg.targetMonthlyProfitMl);
  const [calcSaving, setCalcSaving] = useState(false);
  const [calcClampNotice, setCalcClampNotice] = useState<string | null>(null);
  const [probingIndexer, setProbingIndexer] = useState(false);
  const [calcBanner, setCalcBanner] = useState<string | null>(null);

  const calcPledgeMl = normalizeCalcPledgeInput(calcPledgeText, cfg.defaultPledgeMl).value;
  const calcSelfDelgMl = normalizeCalcSelfDelegationInput(calcSelfDelgText).value;
  const calcCostPerBlockMl = normalizeCalcCostInput(calcCostText).value;
  const calcMarginRatioPct = normalizeCalcMarginInput(calcMarginText).value;

  // Advanced Oversaturation Rules drafts (migrated from OversaturationRules)
  const cfgHoldType = cfg.defaultHoldPolicy.type;
  const cfgHoldDays = cfg.defaultHoldPolicy.type === 'days' ? cfg.defaultHoldPolicy.days : 7;
  const [globalThreshold, setGlobalThreshold] = useState(cfg.defaultOversaturationThresholdPct);
  const [globalHoldMode, setGlobalHoldMode] = useState<'days' | 'indefinite'>(cfgHoldType);
  const [globalHoldDays, setGlobalHoldDays] = useState(cfgHoldDays);
  const [applyingOversatAll, setApplyingOversatAll] = useState(false);
  const [oversatBanner, setOversatBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    const timers = savedTimersRef.current;
    return () => {
      for (const id of Object.values(timers)) {
        if (typeof id === 'number') window.clearTimeout(id);
      }
      if (calcBannerTimerRef.current !== null) {
        window.clearTimeout(calcBannerTimerRef.current);
      }
    };
  }, []);

  const showCalcBannerTimed = (text: string) => {
    setCalcBanner(text);
    if (calcBannerTimerRef.current !== null) {
      window.clearTimeout(calcBannerTimerRef.current);
    }
    calcBannerTimerRef.current = window.setTimeout(() => {
      setCalcBanner(null);
      calcBannerTimerRef.current = null;
    }, 4500);
  };

  const clearStrategyFieldError = (field: StrategyFieldKey) => {
    setStrategyFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const setStrategyFieldError = (
    field: StrategyFieldKey,
    message: string,
    suggestedValue?: number
  ) => {
    setStrategyFieldSaved((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    setStrategyFieldErrors((prev) => ({ ...prev, [field]: { message, suggestedValue } }));
    setStrategyLiveAnnouncement(message);
  };

  const markStrategyFieldSaved = (field: StrategyFieldKey, announcement: string) => {
    clearStrategyFieldError(field);
    setStrategyFieldSaved((prev) => ({ ...prev, [field]: true }));
    setStrategyLiveAnnouncement(announcement);
    const prevTimer = savedTimersRef.current[field];
    if (typeof prevTimer === 'number') {
      window.clearTimeout(prevTimer);
    }
    savedTimersRef.current[field] = window.setTimeout(() => {
      setStrategyFieldSaved((prev) => {
        if (!prev[field]) return prev;
        const next = { ...prev };
        delete next[field];
        return next;
      });
      delete savedTimersRef.current[field];
    }, 3000);
  };

  useEffect(() => {
    if (!capDraggingRef.current) {
      setCapDraft(rs.maxPoolCap);
      delete lastSubmittedStrategyRef.current.maxPoolCap;
    }
  }, [rs.maxPoolCap]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'launchTotalMl') {
      setLaunchTotalMlText(String(rs.customLaunchThresholdMl));
      clearStrategyFieldError('launchTotalMl');
      delete lastSubmittedStrategyRef.current.launchTotalMl;
    }
  }, [rs.customLaunchThresholdMl]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'harvestMl') {
      setHarvestMlText(String(rs.harvestThresholdMl));
      clearStrategyFieldError('harvestMl');
      delete lastSubmittedStrategyRef.current.harvestMl;
    }
  }, [rs.harvestThresholdMl]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'basePrice') {
      setBasePriceText(String(rs.baseMlUsdPrice));
      clearStrategyFieldError('basePrice');
      delete lastSubmittedStrategyRef.current.basePrice;
    }
  }, [rs.baseMlUsdPrice]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'autoFillSatPct') {
      setAutoFillSatPctText(String(rs.autoFillTargetSaturationPct));
      clearStrategyFieldError('autoFillSatPct');
      delete lastSubmittedStrategyRef.current.autoFillSatPct;
    }
  }, [rs.autoFillTargetSaturationPct]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'autoFillMinBatch') {
      setAutoFillMinBatchText(String(rs.autoFillMinBatchMl));
      clearStrategyFieldError('autoFillMinBatch');
      delete lastSubmittedStrategyRef.current.autoFillMinBatch;
    }
  }, [rs.autoFillMinBatchMl]);

  useEffect(() => {
    if (focusedFieldRef.current !== 'autoTrimThreshold') {
      setAutoTrimThresholdText(String(rs.autoTrimThresholdMl));
      clearStrategyFieldError('autoTrimThreshold');
      delete lastSubmittedStrategyRef.current.autoTrimThreshold;
    }
  }, [rs.autoTrimThresholdMl]);

  // H18: Depend strictly on primitive config values and respect dirty edits so 2s state polling
  // never wipes unsaved Yield Calculator or Oversaturation Hold rule drafts.
  useEffect(() => {
    if (!calcSimDirtyRef.current) {
      setCalcPoolCount(Math.max(1, cfg.targetPoolCount));
    }
  }, [cfg.targetPoolCount]);

  useEffect(() => {
    if (calcDirtyRef.current) return;
    setCalcPledgeText(String(cfg.defaultPledgeMl));
    setCalcSelfDelgText(String(cfg.defaultSelfDelegationMl));
    setCalcCostText(String(cfg.defaultCostPerBlockMl));
    setCalcMarginText(String(cfg.defaultMarginRatioPct));
    setCalcRefPrice(cfg.referenceMlUsdPrice);
    setCalcTargetMonthlyMl(cfg.targetMonthlyProfitMl);
  }, [
    cfg.defaultPledgeMl,
    cfg.defaultSelfDelegationMl,
    cfg.defaultCostPerBlockMl,
    cfg.defaultMarginRatioPct,
    cfg.referenceMlUsdPrice,
    cfg.targetMonthlyProfitMl,
    calcSyncNonce,
  ]);

  useEffect(() => {
    if (oversatDirtyRef.current) return;
    setGlobalThreshold(cfg.defaultOversaturationThresholdPct);
    setGlobalHoldMode(cfgHoldType);
    if (cfgHoldType === 'days') {
      setGlobalHoldDays(cfgHoldDays);
    }
  }, [cfg.defaultOversaturationThresholdPct, cfgHoldType, cfgHoldDays, oversatSyncNonce]);

  const hasMainAddr = state.vault.mainWalletDepositAddress.trim().length > 0;
  const shortMainAddr = hasMainAddr
    ? formatAddressPreviewEnds(state.vault.mainWalletDepositAddress)
    : 'Not configured yet';

  const runStrategyModeSwitch = async (mode: RewardStrategyMode) => {
    if (strategyBusy || rs.mode === mode) return;
    setGrowFleetBlockedNotice(null);
    if (mode === 'sweep_to_wallet') {
      setSweepModeError(null);
      setConfirmSweepModalOpen(true);
      return;
    }
    if (mode === 'auto_fill_pools') {
      setAutoFillModeError(null);
      setConfirmAutoFillModalOpen(true);
      return;
    }
    setStrategyBusy(true);
    try {
      await onUpdateRewardStrategy({ mode });
    } finally {
      setStrategyBusy(false);
    }
  };

  const handleSelectGrowFleetCard = async () => {
    if (strategyBusy || rs.mode !== 'sweep_to_wallet') return;
    setGrowFleetBlockedNotice(null);
    const action = resolveGrowFleetCardAction({
      activePools,
      maxPoolCap: rs.maxPoolCap,
      autoFillTargetSaturationPct: rs.autoFillTargetSaturationPct,
      autoFillPoolSelection: rs.autoFillPoolSelection,
      autoFillTargetPoolId: rs.autoFillTargetPoolId,
    });
    if (action === 'open_auto_fill_modal') {
      setAutoFillModeError(null);
      setConfirmAutoFillModalOpen(true);
      return;
    }
    if (action === 'switch_hold') {
      setStrategyBusy(true);
      try {
        await onUpdateRewardStrategy({ mode: 'hold_and_accumulate' });
      } finally {
        setStrategyBusy(false);
      }
      return;
    }
    setGrowFleetBlockedNotice(
      `Cannot enter Compound & Grow Fleet: your fleet is at the ${MAX_GLOBAL_FLEET_POOLS}-pool ceiling and all active pools have reached your ${rs.autoFillTargetSaturationPct}% saturation cap. Raise the saturation cap or keep Sweep to Main Wallet active.`
    );
  };

  const handleToggleAutoFillSwitch = () => {
    if (strategyBusy) return;
    if (rs.mode === 'auto_fill_pools') {
      void runStrategySettingUpdate({ mode: 'hold_and_accumulate' });
    } else {
      setAutoFillModeError(null);
      setConfirmAutoFillModalOpen(true);
    }
  };

  const handleToggleAutoLaunchSwitch = () => {
    if (strategyBusy) return;
    if (rs.launchBehavior === 'auto_launch') {
      void runStrategySettingUpdate({ launchBehavior: 'manual_hold' });
    } else {
      setAutoLaunchError(null);
      setConfirmAutoLaunchModalOpen(true);
    }
  };

  const confirmMainnetSweepMode = async () => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    setSweepModeError(null);
    try {
      const outcome = parseActionOutcome(
        await onUpdateRewardStrategy({ mode: 'sweep_to_wallet' }),
        'Could not switch to Sweep to Main Wallet.'
      );
      if (!outcome.ok) {
        setSweepModeError(outcome.error || 'Could not switch to Sweep to Main Wallet.');
        return;
      }
      setConfirmSweepModalOpen(false);
    } finally {
      setStrategyBusy(false);
    }
  };

  const confirmMainnetAutoFillMode = async () => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    setAutoFillModeError(null);
    try {
      const outcome = parseActionOutcome(
        await onUpdateRewardStrategy({ mode: 'auto_fill_pools' }),
        'Could not switch to Auto-Fill Existing Pools.'
      );
      if (!outcome.ok) {
        setAutoFillModeError(outcome.error || 'Could not switch to Auto-Fill Existing Pools.');
        return;
      }
      setConfirmAutoFillModalOpen(false);
    } finally {
      setStrategyBusy(false);
    }
  };

  const confirmMainnetAutoLaunch = async () => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    setAutoLaunchError(null);
    try {
      const outcome = parseActionOutcome(
        await onUpdateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        }),
        'Could not enable Auto-Launch New Pools. Verify Cold Decommission address and try again.'
      );
      if (!outcome.ok) {
        setAutoLaunchError(
          outcome.error ||
            'Could not enable Auto-Launch New Pools. Verify Cold Decommission address and try again.'
        );
        return;
      }
      setConfirmAutoLaunchModalOpen(false);
    } finally {
      setStrategyBusy(false);
    }
  };

  const handleToggleAutoTrimCheckbox = () => {
    if (strategyBusy) return;
    if (rs.autoTrimExcessSelfDelegationEnabled) {
      void runStrategySettingUpdate({ autoTrimExcessSelfDelegationEnabled: false });
      return;
    }
    setAutoTrimError(null);
    setConfirmAutoTrimModalOpen(true);
  };

  const confirmMainnetAutoTrim = async () => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    setAutoTrimError(null);
    try {
      const outcome = parseActionOutcome(
        await onUpdateRewardStrategy({ autoTrimExcessSelfDelegationEnabled: true }),
        'Could not enable Auto-Trim Excess Self-Delegation.'
      );
      if (!outcome.ok) {
        setAutoTrimError(outcome.error || 'Could not enable Auto-Trim Excess Self-Delegation.');
        return;
      }
      setConfirmAutoTrimModalOpen(false);
    } finally {
      setStrategyBusy(false);
    }
  };

  const runStrategySettingUpdate = async (
    partial: Parameters<CommandCenterProps['onUpdateRewardStrategy']>[0]
  ) => {
    if (strategyBusy) return;
    setStrategyBusy(true);
    try {
      await onUpdateRewardStrategy(partial);
    } finally {
      setStrategyBusy(false);
    }
  };

  const parseActionOutcome = (
    res: boolean | { ok: boolean; error?: string } | void,
    fallbackError: string
  ): { ok: boolean; error?: string } => {
    if (res === false) return { ok: false, error: fallbackError };
    if (res && typeof res === 'object' && res.ok === false) {
      return { ok: false, error: res.error || fallbackError };
    }
    return { ok: true };
  };

  const runLaunchReady = async () => {
    if (launchingPool) return;
    setLaunchingPool(true);
    setLaunchReadyError(null);
    try {
      const outcome = parseActionOutcome(
        await onLaunchReadyPool(),
        'Mainnet pool launch failed. Check wallet lock status, spendable balance, and node health.'
      );
      if (outcome.ok) {
        setConfirmLaunchReadyOpen(false);
        setLaunchReadyError(null);
      } else {
        setLaunchReadyError(outcome.error || 'Mainnet pool launch failed.');
      }
    } finally {
      setLaunchingPool(false);
    }
  };

  const handleLaunchReadyClick = () => {
    if (launchingPool) return;
    setLaunchReadyError(null);
    setConfirmLaunchReadyOpen(true);
  };

  const handleConfirmDeployMainnetPool = async () => {
    if (deployingPool) return;
    setDeployingPool(true);
    setDeployPoolError(null);
    try {
      const outcome = parseActionOutcome(
        await onCreateMainnetPoolConfirmed({
          count: 1,
          pledgeMl: cfg.defaultPledgeMl,
          selfDelegationMl: cfg.defaultSelfDelegationMl,
          costPerBlockMl: cfg.defaultCostPerBlockMl,
          marginRatioPct: cfg.defaultMarginRatioPct,
        }),
        'Mainnet pool deployment failed. Check wallet lock status, spendable balance, and node health.'
      );
      if (outcome.ok) {
        setDeployPoolModalOpen(false);
        setDeployPoolError(null);
      } else {
        setDeployPoolError(outcome.error || 'Mainnet pool deployment failed.');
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

  const runFleetStakingActionLocked = async (
    action: 'pause_maintenance' | 'resume_staking'
  ): Promise<boolean> => {
    if (liveActionSubmittingRef.current || fleetStakingBusy) return false;
    liveActionSubmittingRef.current = true;
    setFleetStakingBusy(true);
    try {
      if (onFleetStakingAction) {
        await onFleetStakingAction(action);
      } else {
        const fallbackPool =
          action === 'resume_staking' ? pausedFleetPools[0] : pausableFleetPools[0];
        if (fallbackPool) {
          await onPoolAction(fallbackPool.id, action);
        }
      }
      return true;
    } finally {
      liveActionSubmittingRef.current = false;
      setFleetStakingBusy(false);
    }
  };

  const requestFleetStakingAction = (action: 'pause_maintenance' | 'resume_staking') => {
    if (liveActionSubmittingRef.current || fleetStakingBusy) return;
    setConfirmLivePoolAction({ scope: 'fleet', action });
  };

  const requestPoolAction = (pool: StakingPool, action: 'harvest_now') => {
    if (busyPoolIds[pool.id]) return;
    setConfirmLivePoolAction({ scope: 'pool', pool, action });
  };

  const handleConfirmTopUpSelfDelegation = async (amountMl: number) => {
    if (!topUpTargetPoolId || topUpBusy) return;
    const targetPool = state.pools.find((p) => p.id === topUpTargetPoolId) ?? null;
    if (!targetPool) {
      setTopUpTargetPoolId(null);
      return;
    }
    setTopUpBusy(true);
    setTopUpError(null);
    try {
      let outcome: { ok: boolean; error?: string; deferred?: boolean; message?: string | null };
      if (onTopUpPoolSelfDelegation) {
        const res = await onTopUpPoolSelfDelegation(targetPool.id, amountMl);
        if (res && typeof res === 'object') {
          outcome = res;
        } else if (res === false) {
          outcome = { ok: false, error: 'Self-delegation top-up failed.' };
        } else {
          outcome = { ok: true };
        }
      } else {
        const nextTotal = Number((targetPool.selfDelegation.stakedMl + amountMl).toFixed(6));
        const ok = await onUpdatePoolPolicy(targetPool.id, { selfDelegationMl: nextTotal });
        outcome = ok === false ? { ok: false, error: 'Self-delegation top-up failed.' } : { ok: true };
      }
      if (outcome.ok) {
        setTopUpTargetPoolId(null);
        setTopUpError(null);
        if (outcome.deferred && outcome.message) {
          setTopUpNoticeBanner(outcome.message);
        } else {
          setTopUpNoticeBanner(
            `Staked +${amountMl.toLocaleString()} ML self-delegation into ${targetPool.label} via wallet-rpc-daemon.`
          );
        }
      } else {
        setTopUpError(outcome.error || 'Self-delegation top-up failed.');
      }
    } finally {
      setTopUpBusy(false);
    }
  };

  const handleConfirmUnstakeSelfDelegation = async (opts: {
    mode: UnstakeSelfDelegationMode;
    amountMl?: number;
    destination: UnstakeSelfDelegationDestination;
  }) => {
    if (!unstakeTargetPoolId || unstakeBusy) return;
    const targetPool = state.pools.find((p) => p.id === unstakeTargetPoolId) ?? null;
    if (!targetPool) {
      setUnstakeTargetPoolId(null);
      return;
    }
    setUnstakeBusy(true);
    setUnstakeError(null);
    try {
      let outcome: {
        ok: boolean;
        error?: string;
        unstakedMl?: number;
        rpcMethod?: 'delegation_withdraw' | 'staking_sweep_delegation' | null;
      };
      if (onUnstakePoolSelfDelegation) {
        const res = await onUnstakePoolSelfDelegation(targetPool.id, opts);
        if (res && typeof res === 'object') {
          outcome = res;
        } else if (res === false) {
          outcome = { ok: false, error: 'Self-delegation unstake failed.' };
        } else {
          outcome = { ok: true };
        }
      } else {
        outcome = { ok: false, error: 'Unstake handler is not wired.' };
      }
      if (outcome.ok) {
        const amtLabel = (
          outcome.unstakedMl ??
          (opts.mode === 'partial' ? (opts.amountMl ?? 0) : getPoolSelfDelegationTotalMl(targetPool))
        ).toLocaleString(undefined, { maximumFractionDigits: 4 });
        const destLabel = opts.destination === 'staging_wallet' ? 'PC Staging Wallet' : 'Main Wallet';
        setUnstakeTargetPoolId(null);
        setUnstakeError(null);
        setUnstakeNoticeBanner(
          opts.mode === 'full'
            ? `Swept ${amtLabel} ML self-delegation from ${targetPool.label} -> ${destLabel} via staking_sweep_delegation (7,200-block maturity lock started).`
            : `Unstaked ${amtLabel} ML self-delegation from ${targetPool.label} -> ${destLabel} via delegation_withdraw (7,200-block maturity lock started; pool remains active).`
        );
      } else {
        setUnstakeError(outcome.error || 'Self-delegation unstake failed.');
      }
    } finally {
      setUnstakeBusy(false);
    }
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

  const launchBreakdown = buildLaunchReadyBreakdown(state);
  const manualBreakdown = buildManualDeployBreakdown(state);
  const launchVsManual = compareLaunchVsManualDeploy(state);
  const minLaunchFloorMl = getMinLaunchFloorMl(state);
  const hundredPctMarginNote = getHundredPercentMarginHarvestNote(state, calcMarginRatioPct);
  const calcDefaultsDifferFromSaved =
    Math.abs(calcPledgeMl - cfg.defaultPledgeMl) > 1e-6 ||
    Math.abs(calcSelfDelgMl - cfg.defaultSelfDelegationMl) > 1e-6 ||
    Math.abs(calcCostPerBlockMl - cfg.defaultCostPerBlockMl) > 1e-6 ||
    Math.abs(calcMarginRatioPct - cfg.defaultMarginRatioPct) > 1e-6;

  const commitMaxPoolCap = async (nextCap: number) => {
    if (nextCap === rs.maxPoolCap || lastSubmittedStrategyRef.current.maxPoolCap === nextCap) return;
    lastSubmittedStrategyRef.current.maxPoolCap = nextCap;
    const ok = parseActionOutcome(await onUpdateRewardStrategy({ maxPoolCap: nextCap }), '').ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.maxPoolCap;
      setCapDraft(rs.maxPoolCap);
      setStrategyFieldError(
        'maxPoolCap',
        `Not saved — could not update Max Pool Cap. Kept ${rs.maxPoolCap} pools.`
      );
    } else {
      markStrategyFieldSaved('maxPoolCap', `Max Pool Cap saved: ${nextCap} pools.`);
    }
  };

  const commitLaunchThresholdValue = async (rawValue: string) => {
    const result = validateLaunchThresholdInput(
      rawValue,
      minLaunchFloorMl,
      rs.customLaunchThresholdMl
    );
    if (!result.ok) {
      setStrategyFieldError('launchTotalMl', result.message, result.suggestedValue);
      return;
    }
    setLaunchTotalMlText(String(result.value));
    if (
      Math.abs(result.value - rs.customLaunchThresholdMl) < 1e-6 ||
      lastSubmittedStrategyRef.current.launchTotalMl === result.value
    ) {
      clearStrategyFieldError('launchTotalMl');
      return;
    }
    lastSubmittedStrategyRef.current.launchTotalMl = result.value;
    const ok = parseActionOutcome(
      await onUpdateRewardStrategy({ customLaunchThresholdMl: result.value }),
      ''
    ).ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.launchTotalMl;
      setStrategyFieldError(
        'launchTotalMl',
        `Not saved — backend rejected ${result.value.toLocaleString()} ML. Kept saved value: ${rs.customLaunchThresholdMl.toLocaleString()} ML.`
      );
    } else {
      markStrategyFieldSaved(
        'launchTotalMl',
        `New Pool Launch Threshold saved: ${result.value.toLocaleString()} ML.`
      );
    }
  };

  const commitHarvestThresholdValue = async (rawValue: string) => {
    const result = validateHarvestThresholdInput(rawValue, rs.harvestThresholdMl);
    if (!result.ok) {
      setStrategyFieldError('harvestMl', result.message, result.suggestedValue);
      return;
    }
    setHarvestMlText(String(result.value));
    if (
      Math.abs(result.value - rs.harvestThresholdMl) < 1e-6 ||
      lastSubmittedStrategyRef.current.harvestMl === result.value
    ) {
      clearStrategyFieldError('harvestMl');
      return;
    }
    lastSubmittedStrategyRef.current.harvestMl = result.value;
    const ok = parseActionOutcome(
      await onUpdateRewardStrategy({ harvestThresholdMl: result.value }),
      ''
    ).ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.harvestMl;
      setStrategyFieldError(
        'harvestMl',
        `Not saved — backend rejected ${result.value.toLocaleString()} ML. Kept saved value: ${rs.harvestThresholdMl.toLocaleString()} ML.`
      );
    } else {
      markStrategyFieldSaved(
        'harvestMl',
        `Min Harvest Threshold saved: ${result.value.toLocaleString()} ML.`
      );
    }
  };

  const commitBaseMlPriceValue = async (rawValue: string) => {
    const result = validateBaseMlPriceInput(rawValue, rs.baseMlUsdPrice);
    if (!result.ok) {
      setStrategyFieldError('basePrice', result.message, result.suggestedValue);
      return;
    }
    setBasePriceText(String(result.value));
    if (
      Math.abs(result.value - rs.baseMlUsdPrice) < 1e-6 ||
      lastSubmittedStrategyRef.current.basePrice === result.value
    ) {
      clearStrategyFieldError('basePrice');
      return;
    }
    lastSubmittedStrategyRef.current.basePrice = result.value;
    const ok = parseActionOutcome(
      await onUpdateRewardStrategy({ baseMlUsdPrice: result.value }),
      ''
    ).ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.basePrice;
      setStrategyFieldError(
        'basePrice',
        `Not saved — backend rejected $${result.value}. Kept saved value: $${rs.baseMlUsdPrice.toFixed(4)}.`
      );
    } else {
      markStrategyFieldSaved('basePrice', `Base ML Price saved: $${result.value.toFixed(4)} USD.`);
    }
  };

  const commitAutoFillTargetSatPct = async (rawValue: string) => {
    const result = validateAutoFillTargetSaturationInput(rawValue, rs.autoFillTargetSaturationPct);
    if (!result.ok) {
      setStrategyFieldError('autoFillSatPct', result.message, result.suggestedValue);
      return;
    }
    setAutoFillSatPctText(String(result.value));
    if (
      Math.abs(result.value - rs.autoFillTargetSaturationPct) < 1e-6 ||
      lastSubmittedStrategyRef.current.autoFillSatPct === result.value
    ) {
      clearStrategyFieldError('autoFillSatPct');
      return;
    }
    lastSubmittedStrategyRef.current.autoFillSatPct = result.value;
    const ok = parseActionOutcome(
      await onUpdateRewardStrategy({ autoFillTargetSaturationPct: result.value }),
      ''
    ).ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.autoFillSatPct;
      setStrategyFieldError(
        'autoFillSatPct',
        `Not saved — backend rejected ${result.value}%. Kept saved value: ${rs.autoFillTargetSaturationPct}%.`
      );
    } else {
      markStrategyFieldSaved(
        'autoFillSatPct',
        `Auto-Fill Target Saturation saved: ${result.value}% (~${computeAutoFillCapMlClient(result.value).toLocaleString()} ML).`
      );
    }
  };

  const commitAutoFillMinBatchMl = async (rawValue: string) => {
    const result = validateAutoFillMinBatchInput(rawValue, rs.autoFillMinBatchMl);
    if (!result.ok) {
      setStrategyFieldError('autoFillMinBatch', result.message, result.suggestedValue);
      return;
    }
    setAutoFillMinBatchText(String(result.value));
    if (
      Math.abs(result.value - rs.autoFillMinBatchMl) < 1e-6 ||
      lastSubmittedStrategyRef.current.autoFillMinBatch === result.value
    ) {
      clearStrategyFieldError('autoFillMinBatch');
      return;
    }
    lastSubmittedStrategyRef.current.autoFillMinBatch = result.value;
    const ok = parseActionOutcome(
      await onUpdateRewardStrategy({ autoFillMinBatchMl: result.value }),
      ''
    ).ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.autoFillMinBatch;
      setStrategyFieldError(
        'autoFillMinBatch',
        `Not saved — backend rejected ${result.value.toLocaleString()} ML. Kept saved value: ${rs.autoFillMinBatchMl.toLocaleString()} ML.`
      );
    } else {
      markStrategyFieldSaved(
        'autoFillMinBatch',
        `Auto-Fill Min Batch saved: ${result.value.toLocaleString()} ML.`
      );
    }
  };

  const commitAutoTrimThresholdMl = async (rawValue: string) => {
    const result = validateAutoTrimThresholdInput(rawValue, rs.autoTrimThresholdMl);
    if (!result.ok) {
      setStrategyFieldError('autoTrimThreshold', result.message, result.suggestedValue);
      return;
    }
    setAutoTrimThresholdText(String(result.value));
    if (
      Math.abs(result.value - rs.autoTrimThresholdMl) < 1e-6 ||
      lastSubmittedStrategyRef.current.autoTrimThreshold === result.value
    ) {
      clearStrategyFieldError('autoTrimThreshold');
      return;
    }
    lastSubmittedStrategyRef.current.autoTrimThreshold = result.value;
    const ok = parseActionOutcome(
      await onUpdateRewardStrategy({ autoTrimThresholdMl: result.value }),
      ''
    ).ok;
    if (!ok) {
      delete lastSubmittedStrategyRef.current.autoTrimThreshold;
      setStrategyFieldError(
        'autoTrimThreshold',
        `Not saved — backend rejected ${result.value.toLocaleString()} ML. Kept saved value: ${rs.autoTrimThresholdMl.toLocaleString()} ML.`
      );
    } else {
      markStrategyFieldSaved(
        'autoTrimThreshold',
        `Auto-Trim Excess Threshold saved: ${result.value.toLocaleString()} ML.`
      );
    }
  };

  const handleApplyPreset = async (kind: 'optimal' | 'fair_market') => {
    if (calcSaving) return;
    setCalcSaving(true);
    setCalcClampNotice(null);
    try {
      const ok =
        kind === 'optimal' ? await onApplyOptimalPreset() : await onApplyFairMarketPreset();
      if (ok !== false) {
        calcDirtyRef.current = false;
        oversatDirtyRef.current = false;
        setCalcSyncNonce((n) => n + 1);
        setOversatSyncNonce((n) => n + 1);
        showCalcBannerTimed(
          kind === 'optimal'
            ? 'Optimal Preset defaults saved for newly created pools (existing on-chain pools keep their cost/margin; no pools were deployed).'
            : 'Fair Market Preset defaults saved for newly created pools (existing on-chain pools keep their cost/margin; no pools were deployed).'
        );
      }
    } finally {
      setCalcSaving(false);
    }
  };

  const handleSaveCalcConfig = async () => {
    if (calcSaving) return;
    setCalcSaving(true);
    setCalcClampNotice(null);
    try {
      const pledgeNorm = normalizeCalcPledgeInput(calcPledgeText, cfg.defaultPledgeMl);
      const selfNorm = normalizeCalcSelfDelegationInput(calcSelfDelgText);
      const costNorm = normalizeCalcCostInput(calcCostText);
      const marginNorm = normalizeCalcMarginInput(calcMarginText);
      setCalcPledgeText(String(pledgeNorm.value));
      setCalcSelfDelgText(String(selfNorm.value));
      setCalcCostText(String(costNorm.value));
      setCalcMarginText(String(marginNorm.value));
      const payload: Partial<OrchestratorState['globalConfig']> = {
        defaultPledgeMl: pledgeNorm.value,
        defaultSelfDelegationMl: selfNorm.value,
        defaultCostPerBlockMl: costNorm.value,
        defaultMarginRatioPct: marginNorm.value,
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
        setCalcSyncNonce((n) => n + 1);
        showCalcBannerTimed(
          'Saved Default Pool Parameters (Pledge & Self-Delegation -> Deploy Mainnet Pool; Cost/Block & Margin -> both Deploy & Launch Ready for new pools only; no pools deployed).'
        );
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
              Choose whether withdrawable rewards sweep to your Main Wallet, accumulate to launch new pools, or auto-fill your existing pools via <span className="font-mono text-slate-300">delegation_stake</span>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {rs.lastStrategySwitchAt && (
              <span className="font-mono text-[11px] text-slate-500">
                Last switched {new Date(rs.lastStrategySwitchAt).toLocaleTimeString()}
              </span>
            )}
            {onOpenGuide && (
              <button
                type="button"
                onClick={() => onOpenGuide('strategies')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-2.5 py-1 text-[11px] font-medium text-sky-300 hover:border-sky-500/50 hover:text-sky-200"
              >
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Operator Guide</span>
              </button>
            )}
          </div>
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
            aria-checked={rs.mode !== 'sweep_to_wallet'}
            disabled={strategyBusy}
            onClick={() => void handleSelectGrowFleetCard()}
            className={`flex flex-col justify-between rounded-lg border p-4 text-left transition-colors disabled:opacity-60 ${
              rs.mode === 'auto_fill_pools'
                ? 'border-violet-500/70 bg-violet-950/25'
                : rs.mode === 'hold_and_accumulate'
                  ? 'border-emerald-500/70 bg-emerald-950/25'
                  : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <TrendingUp
                  className={`h-5 w-5 shrink-0 ${
                    rs.mode === 'auto_fill_pools'
                      ? 'text-violet-400'
                      : rs.mode === 'hold_and_accumulate'
                        ? 'text-emerald-400'
                        : 'text-slate-500'
                  }`}
                />
                <div className="font-display text-sm font-semibold text-white">
                  Compound &amp; Grow Fleet{' '}
                  <span
                    className={`font-normal ${
                      rs.mode === 'auto_fill_pools' ? 'text-violet-300' : 'text-emerald-300'
                    }`}
                  >
                    (Fill &amp; Build Pools)
                  </span>
                </div>
              </div>
              <span
                className={`shrink-0 font-mono text-[11px] font-semibold uppercase ${
                  rs.mode === 'auto_fill_pools'
                    ? 'text-violet-400'
                    : rs.mode === 'hold_and_accumulate'
                      ? 'text-emerald-400'
                      : 'text-slate-500'
                }`}
              >
                {rs.mode !== 'sweep_to_wallet' ? 'Active' : 'Select'}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              Reinvest rewards &amp; Staging {unit} to fill existing pools and/or launch new pools up
              to <span className="font-mono font-semibold text-emerald-300">{rs.maxPoolCap} pools</span>.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
              <span className={rs.mode === 'auto_fill_pools' ? 'text-violet-300' : 'text-slate-400'}>
                {rs.mode === 'auto_fill_pools'
                  ? `Auto-Fill: ON (${rs.autoFillTargetSaturationPct}%)`
                  : 'Auto-Fill: OFF'}
              </span>
              <span aria-hidden="true">·</span>
              <span className={rs.launchBehavior === 'auto_launch' ? 'text-amber-300' : 'text-slate-400'}>
                {rs.launchBehavior === 'auto_launch'
                  ? `Auto-Launch: ON (Cap ${rs.maxPoolCap})`
                  : 'Notify & Hold'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Target: {rs.customLaunchThresholdMl.toLocaleString()} {unit} ({formatUsd(rs.customLaunchThresholdMl * price)})
              </span>
            </div>
          </button>
        </div>

        {growFleetBlockedNotice && rs.mode === 'sweep_to_wallet' && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
            <span>{growFleetBlockedNotice}</span>
          </div>
        )}

        {/* Growth Toggle Switches (visible when Compound & Grow Fleet is active) */}
        {rs.mode !== 'sweep_to_wallet' && (
          <div className="mt-4 space-y-2.5 border-t border-slate-800 pt-3.5">
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <button
                type="button"
                role="switch"
                aria-checked={rs.mode === 'auto_fill_pools'}
                disabled={strategyBusy}
                onClick={handleToggleAutoFillSwitch}
                className={`flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors disabled:opacity-60 ${
                  rs.mode === 'auto_fill_pools'
                    ? 'border-violet-500/60 bg-violet-950/25'
                    : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                    <Layers
                      className={`h-3.5 w-3.5 shrink-0 ${
                        rs.mode === 'auto_fill_pools' ? 'text-violet-400' : 'text-slate-500'
                      }`}
                      aria-hidden="true"
                    />
                    <span>Auto-Fill Existing Pools</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    Fill active pools to cap via <span className="font-mono">delegation_stake</span> before launching new pools
                  </p>
                </div>
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                    rs.mode === 'auto_fill_pools'
                      ? 'border-violet-400/70 bg-violet-600'
                      : 'border-slate-600 bg-slate-800'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                      rs.mode === 'auto_fill_pools' ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </span>
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={rs.launchBehavior === 'auto_launch'}
                disabled={strategyBusy}
                onClick={handleToggleAutoLaunchSwitch}
                className={`flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors disabled:opacity-60 ${
                  rs.launchBehavior === 'auto_launch'
                    ? 'border-amber-500/60 bg-amber-950/25'
                    : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-white">
                    <Rocket
                      className={`h-3.5 w-3.5 shrink-0 ${
                        rs.launchBehavior === 'auto_launch' ? 'text-amber-400' : 'text-slate-500'
                      }`}
                      aria-hidden="true"
                    />
                    <span>Auto-Launch New Pools</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-400">
                    Automatically create new pools up to Max Pool Cap when Autopilot is ON
                  </p>
                </div>
                <span
                  aria-hidden="true"
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                    rs.launchBehavior === 'auto_launch'
                      ? 'border-amber-400/70 bg-amber-500'
                      : 'border-slate-600 bg-slate-800'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                      rs.launchBehavior === 'auto_launch' ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </span>
              </button>
            </div>

            {/* Opt-in Auto-Trim Excess Self-Delegation Above Cap */}
            <label
              htmlFor="strategy-autotrim-toggle"
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors ${
                strategyBusy ? 'pointer-events-none opacity-60' : ''
              } ${
                rs.autoTrimExcessSelfDelegationEnabled
                  ? 'border-cyan-500/60 bg-cyan-950/25'
                  : 'border-slate-800 bg-[#0b1120] hover:border-slate-700'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-white">
                  <MinusCircle
                    className={`h-3.5 w-3.5 shrink-0 ${
                      rs.autoTrimExcessSelfDelegationEnabled ? 'text-cyan-400' : 'text-slate-500'
                    }`}
                    aria-hidden="true"
                  />
                  <span>Auto-Trim Excess Self-Delegation Above Cap</span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                      rs.autoTrimExcessSelfDelegationEnabled
                        ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-200'
                        : 'border-slate-700 bg-slate-900 text-slate-400'
                    }`}
                  >
                    {rs.autoTrimExcessSelfDelegationEnabled ? 'ON' : 'OFF'}
                  </span>
                  {rs.autoTrimTotalTrimmedMl > 0 && (
                    <span className="font-mono text-[10px] text-cyan-300">
                      · Trimmed {rs.autoTrimTotalTrimmedMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} {unit}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  When an active pool exceeds {rs.autoFillTargetSaturationPct}% cap (~{computeAutoFillCapMlClient(rs.autoFillTargetSaturationPct).toLocaleString()} {unit}) by &gt;= {rs.autoTrimThresholdMl.toLocaleString()} {unit}, auto-unstake the excess from self-delegation via <span className="font-mono">delegation_withdraw</span> → PC Staging Wallet (pins 100%-margin pools at cap while feeding the next pool)
                </p>
              </div>
              <div className="relative flex shrink-0 items-center">
                <input
                  id="strategy-autotrim-toggle"
                  type="checkbox"
                  checked={Boolean(rs.autoTrimExcessSelfDelegationEnabled)}
                  disabled={strategyBusy}
                  onChange={handleToggleAutoTrimCheckbox}
                  className="peer sr-only"
                />
                <span
                  aria-hidden="true"
                  className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-slate-600 bg-slate-800 transition-colors peer-checked:border-cyan-400/70 peer-checked:bg-cyan-600 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-cyan-400"
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                      rs.autoTrimExcessSelfDelegationEnabled ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </span>
              </div>
            </label>

            {rs.autoTrimExcessSelfDelegationEnabled && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-cyan-500/25 bg-[#0b1120] px-3 py-2 text-[11px]">
                <span className="text-slate-400">Trim Excess &gt;=:</span>
                {[500, 1_000, 2_500, 5_000].map((thr) => (
                  <button
                    key={thr}
                    type="button"
                    disabled={strategyBusy}
                    onClick={() => void runStrategySettingUpdate({ autoTrimThresholdMl: thr })}
                    className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                      Math.abs(rs.autoTrimThresholdMl - thr) < 0.01
                        ? 'border-cyan-500/70 bg-cyan-500/20 text-cyan-200'
                        : 'border-slate-700 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {thr.toLocaleString()} {unit}
                  </button>
                ))}
                {![500, 1_000, 2_500, 5_000].some(
                  (thr) => Math.abs(rs.autoTrimThresholdMl - thr) < 0.01
                ) && (
                  <span className="rounded border border-cyan-500/50 bg-cyan-500/15 px-2 py-0.5 font-mono text-[11px] text-cyan-200">
                    Custom: {rs.autoTrimThresholdMl.toLocaleString()} {unit}
                  </span>
                )}
                {rs.mode === 'hold_and_accumulate' && (
                  <>
                    <span className="ml-1 text-slate-400">Cap:</span>
                    {[90, 95, 100].map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        disabled={strategyBusy}
                        onClick={() =>
                          void runStrategySettingUpdate({ autoFillTargetSaturationPct: pct })
                        }
                        className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                          Math.abs(rs.autoFillTargetSaturationPct - pct) < 0.05
                            ? 'border-cyan-500/70 bg-cyan-500/20 text-cyan-200'
                            : 'border-slate-700 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {pct}%
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}

            {rs.autoTrimExcessSelfDelegationEnabled && !state.autopilotEnabled && (
              <div className="flex items-center gap-2 rounded-lg border border-cyan-500/35 bg-cyan-950/20 px-3 py-1.5 text-[11px] text-cyan-100">
                <Info className="h-3.5 w-3.5 shrink-0 text-cyan-400" aria-hidden="true" />
                <span>
                  Auto-Trim is armed (&gt;= {rs.autoTrimThresholdMl.toLocaleString()} {unit} above{' '}
                  {rs.autoFillTargetSaturationPct}% cap), but Autopilot is OFF — turn Autopilot ON to
                  auto-trim excess self-delegation to PC Staging Wallet.
                </span>
              </div>
            )}

            {rs.autoLaunchPausedReason && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-100"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold text-rose-200">Auto-Launch Paused</div>
                  <div>{rs.autoLaunchPausedReason}</div>
                  {typeof rs.autoLaunchTimeoutCooldownRemainingSec === 'number' &&
                    rs.autoLaunchTimeoutCooldownRemainingSec > 0 && (
                      <div className="font-mono text-[10px] text-rose-300">
                        Timeout hold-off remaining:{' '}
                        {formatCountdownSeconds(rs.autoLaunchTimeoutCooldownRemainingSec)} (
                        {Math.ceil(rs.autoLaunchTimeoutCooldownRemainingSec)}s)
                      </div>
                    )}
                </div>
              </div>
            )}

            {rs.launchBehavior === 'auto_launch' &&
              (() => {
                if (!state.autopilotEnabled) {
                  return (
                    <div className="flex items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-1.5 text-[11px] text-amber-100">
                      <Info className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                      <span>
                        Auto-Launch is armed, but Autopilot is OFF — turn Autopilot ON to
                        auto-create pools up to Max Pool Cap ({rs.maxPoolCap}).
                      </span>
                    </div>
                  );
                }
                const hasCreatingPool = state.pools.some((p) => p.state === 'CREATING_POOL');
                let containerCls = 'border-slate-700/70 bg-slate-900/50 text-slate-200';
                let icon = (
                  <Clock className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                );
                let message = `Auto-Launch armed — accumulating Staging reserve toward ${rs.customLaunchThresholdMl.toLocaleString()} ${unit} for Pool #${rs.nextPoolNumber} (up to ${rs.maxPoolCap} pools).`;

                if (!state.liveDaemonWallet.walletOpen || state.liveDaemonWallet.walletLocked) {
                  containerCls = 'border-amber-500/35 bg-amber-950/25 text-amber-100';
                  icon = (
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0 text-amber-400"
                      aria-hidden="true"
                    />
                  );
                  message = `Auto-Launch armed — waiting for hot wallet to be unlocked before launching Pool #${rs.nextPoolNumber}.`;
                } else if (hasCreatingPool) {
                  containerCls = 'border-sky-500/35 bg-sky-950/25 text-sky-100';
                  icon = <Clock className="h-3.5 w-3.5 shrink-0 text-sky-400" aria-hidden="true" />;
                  message =
                    'Auto-Launch armed — waiting for in-flight pool confirmation on Mainnet (~2 min) before next launch.';
                } else if (
                  rs.mode === 'auto_fill_pools' &&
                  rs.autoFillPhase === 'filling_pool'
                ) {
                  containerCls = 'border-violet-500/35 bg-violet-950/25 text-violet-100';
                  icon = (
                    <Layers className="h-3.5 w-3.5 shrink-0 text-violet-400" aria-hidden="true" />
                  );
                  message = `Auto-Launch armed — filling existing pool(s) to ${rs.autoFillTargetSaturationPct}% cap first; will launch Pool #${rs.nextPoolNumber} automatically once full and Staging reaches ${rs.customLaunchThresholdMl.toLocaleString()} ${unit}.`;
                } else if (
                  rs.mode === 'auto_fill_pools' &&
                  rs.autoFillPhase === 'awaiting_pool_or_funds'
                ) {
                  containerCls = 'border-amber-500/35 bg-amber-950/25 text-amber-100';
                  icon = (
                    <Clock className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                  );
                  message = `Auto-Launch armed — waiting for active pool readiness/confirmation before launching Pool #${rs.nextPoolNumber}.`;
                } else if (rs.autoSpawnBlockedReason) {
                  containerCls = 'border-amber-500/35 bg-amber-950/25 text-amber-100';
                  icon = (
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0 text-amber-400"
                      aria-hidden="true"
                    />
                  );
                  message = `Auto-Launch armed — paused by safety guard (${rs.autoSpawnBlockedReason}).`;
                } else if (rs.readyToLaunchPool) {
                  containerCls = 'border-emerald-500/35 bg-emerald-950/20 text-emerald-200';
                  icon = (
                    <CheckCircle2
                      className="h-3.5 w-3.5 shrink-0 text-emerald-400"
                      aria-hidden="true"
                    />
                  );
                  message = `Auto-Launch active — will create Pool #${rs.nextPoolNumber} automatically on next eligible tick (1 pool at a time up to Max Pool Cap).`;
                }

                return (
                  <div
                    className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-[11px] ${containerCls}`}
                  >
                    {icon}
                    <span>{message}</span>
                  </div>
                );
              })()}
          </div>
        )}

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
              <p id="launch-ready-btn-desc" className="text-[11px] leading-relaxed text-slate-400">
                <strong className="text-slate-200">Launch Ready Pool</strong> (Compound &amp; Grow Fleet ·{' '}
                {rs.launchBehavior === 'auto_launch' ? 'Auto-Launch (Confirmed)' : 'Notify & Hold'}):{' '}
                {rs.readyToLaunchPool
                  ? 'Staging Vault reached your Auto-Grow target — ready to deploy '
                  : `unlocks once Staging Vault reserve reaches ${rs.customLaunchThresholdMl.toLocaleString()} ${unit} to deploy `}
                <span className="font-mono text-emerald-300">
                  {launchBreakdown.pledgePerPoolMl.toLocaleString()} {unit} fixed pledge +{' '}
                  {launchBreakdown.selfDelegationPerPoolMl.toLocaleString()} {unit} self-delg
                </span>{' '}
                (+{launchBreakdown.feeBufferPerPoolMl} {unit} fee buffer).
              </p>
              {rs.readyToLaunchPool && launchVsManual.differsInAnyStake && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-100">
                  <div className="flex min-w-0 flex-1 items-start gap-1.5">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                    <span>
                      <strong className="text-amber-300">Different stake size than Deploy Mainnet Pool:</strong>{' '}
                      Launch Ready uses{' '}
                      <span className="font-mono text-white">
                        {launchVsManual.launchPledgeMl.toLocaleString()} + {launchVsManual.launchSelfDelegationMl.toLocaleString()} {unit} self
                      </span>{' '}
                      (Threshold − {minLaunchFloorMl.toLocaleString()} {unit}); manual Deploy Mainnet Pool below uses saved Defaults (
                      <span className="font-mono text-white">
                        {launchVsManual.manualPledgeMl.toLocaleString()} + {launchVsManual.manualSelfDelegationMl.toLocaleString()} {unit} self
                      </span>
                      ).
                    </span>
                  </div>
                  {onOpenGuide && (
                    <button
                      type="button"
                      onClick={() => onOpenGuide('launch-vs-deploy')}
                      className="shrink-0 font-medium text-amber-300 underline decoration-amber-400/60 underline-offset-2 hover:text-amber-200"
                    >
                      Compare in Guide
                    </button>
                  )}
                </div>
              )}
              {rs.autoSpawnBlockedReason && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{rs.autoSpawnBlockedReason}</span>
                </div>
              )}
            </div>
          ) : rs.mode === 'auto_fill_pools' ? (
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-slate-200">
                    {rs.autoFillPhase === 'filling_pool' && rs.autoFillActivePoolLabel ? (
                      <>
                        Auto-Filling{' '}
                        <span className="font-mono font-semibold text-violet-300">
                          {rs.autoFillActivePoolLabel}
                        </span>{' '}
                        toward {rs.autoFillTargetSaturationPct}% cap (~{rs.autoFillTargetCapMl.toLocaleString()} {unit})
                      </>
                    ) : rs.autoFillPhase === 'accumulating_next_pool' ? (
                      <>
                        Target Cap Reached — Next-Pool Reserve toward Pool #{rs.nextPoolNumber}:{' '}
                        <span className="font-mono font-semibold text-emerald-400 tabular-nums">
                          {Math.round(rs.nextPoolReserveMl).toLocaleString()} /{' '}
                          {rs.customLaunchThresholdMl.toLocaleString()} {unit}
                        </span>{' '}
                        <span className="font-mono text-slate-400 tabular-nums">
                          ({rs.nextPoolProgressPct.toFixed(1)}%)
                        </span>
                      </>
                    ) : (
                      <span className="text-amber-200">{rs.autoFillStatusSummary}</span>
                    )}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                  <span className="text-slate-400">
                    Staging: <strong className="text-white">{Math.round(state.liveDaemonWallet.confirmedSpendableMl).toLocaleString()} {unit}</strong>
                  </span>
                  <span aria-hidden="true" className="text-slate-600">·</span>
                  <span className="text-slate-400">
                    Min batch: <strong className="text-slate-200">{rs.autoFillMinBatchMl.toLocaleString()} {unit}</strong>
                  </span>
                  {rs.autoFillTotalStakedMl > 0 && (
                    <>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="text-violet-300">
                        Auto-staked: {Math.round(rs.autoFillTotalStakedMl).toLocaleString()} {unit}
                      </span>
                    </>
                  )}
                  {autoFillFlow.lastAutoFillAt && (
                    <>
                      <span aria-hidden="true" className="text-slate-600">·</span>
                      <span className="text-slate-400">
                        Last fill:{' '}
                        <strong className="text-slate-200">
                          {formatFlowUtcStamp(autoFillFlow.lastAutoFillAt)}
                        </strong>
                      </span>
                    </>
                  )}
                </div>
              </div>

              {rs.autoFillPhase === 'filling_pool' ? (
                <div className="space-y-1">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className="h-full rounded-full bg-violet-500 transition-all duration-300"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            2,
                            ((rs.autoFillActivePoolSaturationPct ?? 0) /
                              Math.max(1, rs.autoFillTargetSaturationPct)) *
                              100
                          )
                        )}%`,
                      }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-400">
                    <span>
                      Current: {formatSaturationPct(rs.autoFillActivePoolSaturationPct ?? 0)} · Remaining on target:{' '}
                      <strong className="text-violet-200">
                        ~{Math.round(rs.autoFillRemainingToTargetMl).toLocaleString()} {unit}
                      </strong>
                    </span>
                    {rs.autoFillTotalFleetRemainingMl > rs.autoFillRemainingToTargetMl + 1 && (
                      <span>
                        All pools remaining: ~{Math.round(rs.autoFillTotalFleetRemainingMl).toLocaleString()} {unit}
                      </span>
                    )}
                  </div>
                </div>
              ) : rs.autoFillPhase === 'accumulating_next_pool' ? (
                <div className="space-y-1">
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        rs.readyToLaunchPool ? 'bg-emerald-400' : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, rs.nextPoolProgressPct))}%` }}
                    />
                  </div>
                  <p id="launch-ready-btn-desc" className="text-[11px] text-slate-400">
                    {rs.autoFillStatusSummary}
                  </p>
                </div>
              ) : null}

              {/* Inline Target Rule & Quick Cap Controls */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                <span className="text-slate-400">Target:</span>
                <div className="inline-flex rounded-md border border-slate-700 bg-[#0b1120] p-0.5">
                  <button
                    type="button"
                    disabled={strategyBusy}
                    onClick={() =>
                      void runStrategySettingUpdate({ autoFillPoolSelection: 'lowest_saturation' })
                    }
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      rs.autoFillPoolSelection === 'lowest_saturation'
                        ? 'bg-violet-600/80 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Lowest Saturation
                  </button>
                  <button
                    type="button"
                    disabled={strategyBusy}
                    onClick={() =>
                      void runStrategySettingUpdate({ autoFillPoolSelection: 'selected_pool' })
                    }
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      rs.autoFillPoolSelection === 'selected_pool'
                        ? 'bg-violet-600/80 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    Selected Pool
                  </button>
                </div>

                {rs.autoFillPoolSelection === 'selected_pool' && (
                  <select
                    aria-label="Auto-Fill target pool"
                    disabled={strategyBusy}
                    value={rs.autoFillTargetPoolId || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      void runStrategySettingUpdate({
                        autoFillPoolSelection: 'selected_pool',
                        autoFillTargetPoolId: val || null,
                      });
                    }}
                    className="rounded border border-slate-700 bg-[#0b1120] px-2 py-0.5 font-mono text-[11px] text-white"
                  >
                    <option value="">Choose active pool…</option>
                    {state.pools
                      .filter(
                        (p) =>
                          p.state !== 'DECOMMISSIONING' &&
                          p.state !== 'UNBONDING_LOCK' &&
                          p.state !== 'SWEPT_COMPLETE'
                      )
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label} ({formatSaturationPct(p.saturationPct)} sat.)
                        </option>
                      ))}
                  </select>
                )}

                <span className="ml-1 text-slate-400">Cap:</span>
                {[90, 95, 100].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    disabled={strategyBusy}
                    onClick={() =>
                      void runStrategySettingUpdate({ autoFillTargetSaturationPct: pct })
                    }
                    className={`rounded border px-2 py-0.5 font-mono text-[11px] ${
                      Math.abs(rs.autoFillTargetSaturationPct - pct) < 0.05
                        ? 'border-violet-500/70 bg-violet-500/20 text-violet-200'
                        : 'border-slate-700 bg-[#0b1120] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {pct}%
                  </button>
                ))}
              </div>

              {/* Redistribution Flow Summary Bar + Expandable Outflows -> Staging -> Target Drawer */}
              <div className="mt-1 rounded-lg border border-slate-800/90 bg-[#0b1120]/90">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[11px] tabular-nums">
                    <span className="font-sans text-[11px] font-semibold text-slate-200">
                      Redistribution Flow:
                    </span>
                    <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-300">
                      Out {formatFlowPillMl(autoFillFlow.totalHarvestedToStagingMl)} {unit}
                    </span>
                    <ArrowRight className="h-3 w-3 text-slate-600" aria-hidden="true" />
                    <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-amber-200">
                      10d Lock {formatFlowPillMl(autoFillFlow.maturingHarvestMl)} {unit}
                    </span>
                    <ArrowRight className="h-3 w-3 text-slate-600" aria-hidden="true" />
                    <span className="rounded border border-slate-700 bg-slate-800/70 px-1.5 py-0.5 text-slate-200">
                      Staging {formatFlowPillMl(autoFillFlow.spendableStagingMl)} {unit}
                    </span>
                    <ArrowRight className="h-3 w-3 text-slate-600" aria-hidden="true" />
                    <span className="rounded border border-violet-500/35 bg-violet-500/15 px-1.5 py-0.5 text-violet-200">
                      In {formatFlowPillMl(autoFillFlow.totalAutoFilledMl)} {unit}
                    </span>
                  </div>

                  <button
                    type="button"
                    aria-expanded={autoFillFlowOpen}
                    aria-controls="autofill-redistribution-flow-panel"
                    onClick={() => setAutoFillFlowOpen((v) => !v)}
                    className="ml-auto inline-flex items-center gap-1 rounded-md border border-slate-700/90 bg-slate-900/90 px-2.5 py-1 text-[11px] font-medium text-sky-300 whitespace-nowrap transition-colors hover:border-sky-500/50 hover:text-sky-200"
                  >
                    <span>{autoFillFlowOpen ? 'Hide Flow Details' : 'Flow Details'}</span>
                    <ChevronDown
                      className={`h-3.5 w-3.5 motion-safe:transition-transform duration-150 ${
                        autoFillFlowOpen ? 'rotate-180' : 'rotate-0'
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                </div>

                {autoFillFlowOpen && (
                  <div
                    id="autofill-redistribution-flow-panel"
                    className="space-y-3 border-t border-slate-800/90 p-3 text-[11px]"
                  >
                    {/* 4-Stage Pipeline Cards */}
                    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                      <div className="rounded-lg border border-emerald-500/25 bg-[#0f172a]/90 p-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-emerald-300">
                          1. Harvested Out (Sources)
                        </div>
                        <div className="mt-1 font-mono text-sm font-bold text-white tabular-nums">
                          {autoFillFlow.totalHarvestedToStagingMl.toLocaleString(undefined, {
                            maximumFractionDigits: 2,
                          })}{' '}
                          {unit}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                          {autoFillFlow.harvestedToStagingCount} harvest
                          {autoFillFlow.harvestedToStagingCount === 1 ? '' : 's'}
                          {autoFillFlow.lastHarvestToStagingAt
                            ? ` · ${formatFlowUtcStamp(autoFillFlow.lastHarvestToStagingAt)}`
                            : ' · None yet'}
                        </div>
                      </div>

                      <div className="rounded-lg border border-amber-500/25 bg-[#0f172a]/90 p-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-amber-300">
                          2. Maturing (10d Lock)
                        </div>
                        <div className="mt-1 font-mono text-sm font-bold text-white tabular-nums">
                          {autoFillFlow.maturingHarvestMl.toLocaleString(undefined, {
                            maximumFractionDigits: 2,
                          })}{' '}
                          {unit}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                          {autoFillFlow.maturingHarvestCount} lock
                          {autoFillFlow.maturingHarvestCount === 1 ? '' : 's'}
                          {autoFillFlow.nextMaturingHarvestBlocks !== null
                            ? ` · Next ${autoFillFlow.nextMaturingHarvestBlocks.toLocaleString()} blks`
                            : ' · Clear'}
                        </div>
                      </div>

                      <div className="rounded-lg border border-slate-700/80 bg-[#0f172a]/90 p-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-300">
                          3. Staging Ready
                        </div>
                        <div className="mt-1 font-mono text-sm font-bold text-white tabular-nums">
                          {autoFillFlow.spendableStagingMl.toLocaleString(undefined, {
                            maximumFractionDigits: 2,
                          })}{' '}
                          {unit}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                          Min batch {rs.autoFillMinBatchMl.toLocaleString()} {unit}
                        </div>
                      </div>

                      <div className="rounded-lg border border-violet-500/30 bg-[#0f172a]/90 p-2.5">
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-violet-300">
                          4. Auto-Filled In (Targets)
                        </div>
                        <div className="mt-1 font-mono text-sm font-bold text-white tabular-nums">
                          {autoFillFlow.totalAutoFilledMl.toLocaleString(undefined, {
                            maximumFractionDigits: 2,
                          })}{' '}
                          {unit}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                          {autoFillFlow.autoFillStakeCount} stake
                          {autoFillFlow.autoFillStakeCount === 1 ? '' : 's'}
                          {autoFillFlow.lastAutoFillAt
                            ? ` · ${formatFlowUtcStamp(autoFillFlow.lastAutoFillAt)}`
                            : ' · None yet'}
                        </div>
                      </div>
                    </div>

                    {rs.harvestThresholdMl > 10_000 && autoFillFlow.harvestedToStagingCount === 0 && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
                        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                        <span>
                          Auto-harvest is currently waiting for a saturated pool to accumulate at least{' '}
                          <strong className="font-mono text-white">
                            {rs.harvestThresholdMl.toLocaleString()} {unit}
                          </strong>{' '}
                          above its {rs.autoFillTargetSaturationPct}% cap before moving rewards to Staging.
                          Lower <strong>Min Harvest Threshold</strong> in Advanced view if you want rewards to circulate sooner.
                        </span>
                      </div>
                    )}

                    {/* Per-Pool Outflow vs Inflow Table */}
                    {autoFillFlow.perPool.length > 0 && (
                      <div
                        tabIndex={0}
                        role="region"
                        aria-label="Per-pool Auto-Fill redistribution flow"
                        className="ml-scroll-window max-h-48 overflow-auto rounded-lg border border-slate-800 bg-[#090d16]/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
                      >
                        <table className="w-full border-separate border-spacing-0 text-left text-[11px]">
                          <caption className="sr-only">
                            Per-pool reward harvest outflows and Auto-Fill staking inflows
                          </caption>
                          <thead className="sticky top-0 z-10 bg-[#111827] text-slate-400">
                            <tr>
                              <th scope="col" className="border-b border-slate-800 px-2.5 py-1.5 font-medium">Pool</th>
                              <th scope="col" className="border-b border-slate-800 px-2.5 py-1.5 text-right font-medium">Sat.</th>
                              <th scope="col" className="border-b border-slate-800 px-2.5 py-1.5 text-right font-medium">Harvested Out</th>
                              <th scope="col" className="border-b border-slate-800 px-2.5 py-1.5 text-right font-medium">Maturing</th>
                              <th scope="col" className="border-b border-slate-800 px-2.5 py-1.5 text-right font-medium">Auto-Filled In</th>
                              <th scope="col" className="border-b border-slate-800 px-2.5 py-1.5 text-right font-medium">Last Flow</th>
                            </tr>
                          </thead>
                          <tbody className="font-mono tabular-nums [&>tr:not(:last-child)>td]:border-b [&>tr:not(:last-child)>td]:border-slate-800/70">
                            {autoFillFlow.perPool.map((pf) => {
                              const inMs = pf.lastAutoFillInAt ? Date.parse(pf.lastAutoFillInAt) : NaN;
                              const outMs = pf.lastHarvestOutAt ? Date.parse(pf.lastHarvestOutAt) : NaN;
                              const lastFlowIso =
                                Number.isFinite(inMs) && Number.isFinite(outMs)
                                  ? inMs >= outMs
                                    ? pf.lastAutoFillInAt
                                    : pf.lastHarvestOutAt
                                  : Number.isFinite(inMs)
                                    ? pf.lastAutoFillInAt
                                    : Number.isFinite(outMs)
                                      ? pf.lastHarvestOutAt
                                      : pf.lastAutoFillInAt || pf.lastHarvestOutAt;
                              return (
                                <tr key={pf.poolId} className="hover:bg-slate-800/30">
                                  <td className="px-2.5 py-1.5 font-sans font-medium text-slate-200 whitespace-nowrap">
                                    <span>{pf.poolLabel}</span>
                                    {pf.isAutoFillTarget && (
                                      <span className="ml-1.5 rounded border border-violet-500/50 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-violet-200">
                                        TARGET
                                      </span>
                                    )}
                                  </td>
                                  <td className="px-2.5 py-1.5 text-right text-slate-300 whitespace-nowrap">
                                    {formatSaturationPct(pf.saturationPct)}
                                  </td>
                                  <td
                                    className={`px-2.5 py-1.5 text-right whitespace-nowrap ${
                                      pf.harvestedOutMl > 0 ? 'text-emerald-300' : 'text-slate-500'
                                    }`}
                                  >
                                    {pf.harvestedOutMl > 0
                                      ? `-${pf.harvestedOutMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit}`
                                      : '—'}
                                  </td>
                                  <td
                                    className={`px-2.5 py-1.5 text-right whitespace-nowrap ${
                                      pf.maturingOutMl > 0 ? 'text-amber-300' : 'text-slate-500'
                                    }`}
                                  >
                                    {pf.maturingOutMl > 0
                                      ? `${pf.maturingOutMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit}`
                                      : '—'}
                                  </td>
                                  <td
                                    className={`px-2.5 py-1.5 text-right whitespace-nowrap ${
                                      pf.autoFilledInMl > 0 ? 'text-violet-300' : 'text-slate-500'
                                    }`}
                                  >
                                    {pf.autoFilledInMl > 0
                                      ? `+${pf.autoFilledInMl.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${unit}`
                                      : '—'}
                                  </td>
                                  <td className="px-2.5 py-1.5 text-right text-slate-400 whitespace-nowrap">
                                    {formatFlowUtcStamp(lastFlowIso)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {/* Recent Harvest Out / Auto-Fill In Transfer Log */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                        <span>Recent Redistribution Transfers</span>
                        <span className="font-mono font-normal">
                          {autoFillFlow.recentTransfers.length === 0
                            ? '0 recorded'
                            : `Latest ${Math.min(10, autoFillFlow.recentTransfers.length)}`}
                        </span>
                      </div>
                      {autoFillFlow.recentTransfers.length === 0 ? (
                        <div className="rounded-lg border border-slate-800/80 bg-[#090d16]/70 px-3 py-2 text-[11px] text-slate-400">
                          No reward harvests to Staging or Auto-Fill re-stakes recorded yet.
                        </div>
                      ) : (
                        <div
                          tabIndex={0}
                          role="region"
                          aria-label="Recent Auto-Fill redistribution transfers"
                          className="ml-scroll-window ml-scroll-window--hints max-h-36 overflow-y-auto rounded-lg border border-slate-800 bg-[#090d16]/85 font-mono text-[10.5px] tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
                        >
                          <div className="divide-y divide-slate-800/60">
                            {autoFillFlow.recentTransfers.slice(0, 10).map((tx) => {
                              const isIn = tx.direction === 'auto_fill_in';
                              return (
                                <div
                                  key={tx.id}
                                  className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                                >
                                  <div className="flex items-center gap-2">
                                    <span
                                      className={`rounded border px-1.5 py-0.5 text-[9.5px] font-semibold ${
                                        isIn
                                          ? 'border-violet-500/45 bg-violet-500/15 text-violet-200'
                                          : 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200'
                                      }`}
                                    >
                                      {isIn ? 'AUTO-FILL IN' : 'HARVEST OUT'}
                                    </span>
                                    <span className="font-sans font-medium text-slate-200">
                                      {tx.poolLabel}
                                    </span>
                                    <span className="text-slate-500">
                                      {formatFlowUtcStamp(tx.timestamp)}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <span
                                      className={`font-semibold ${
                                        isIn ? 'text-violet-300' : 'text-emerald-300'
                                      }`}
                                    >
                                      {isIn ? '+' : '-'}
                                      {tx.mlAmount.toLocaleString(undefined, {
                                        maximumFractionDigits: 2,
                                      })}{' '}
                                      {unit}
                                    </span>
                                    {tx.txHash && (
                                      <span className="text-slate-500" title={tx.txHash}>
                                        {tx.txHash.slice(0, 10)}…
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {rs.autoFillPhase === 'saturated_at_cap' && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-200">
                  <Info className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                  <span>
                    Target pool(s) are already at your {rs.autoFillTargetSaturationPct}% cap at Max Pool Cap ({activePools.length}/{rs.maxPoolCap}). Choose an unfilled pool, switch to Lowest Saturation, raise Max Pool Cap, or switch to Sweep to Main Wallet.
                  </span>
                </div>
              )}

              {!state.autopilotEnabled && rs.autoFillPhase === 'filling_pool' && (
                <div className="flex items-center gap-1.5 text-[11px] text-amber-300">
                  <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Autopilot is OFF — turn Autopilot ON to auto-stake spendable Staging ML automatically, or click <strong>Top Up</strong> on any pool card below.
                  </span>
                </div>
              )}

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

          <div className="flex shrink-0 flex-col items-end gap-1">
            {/* M11: Never hide Launch Ready Pool behind legacy launchBehavior */}
            {(rs.mode === 'hold_and_accumulate' ||
              (rs.mode === 'auto_fill_pools' && rs.autoFillPhase === 'accumulating_next_pool')) &&
              rs.readyToLaunchPool && (
              <>
                <button
                  type="button"
                  disabled={launchingPool}
                  onClick={handleLaunchReadyClick}
                  aria-describedby="launch-ready-btn-desc"
                  title={`Auto-Grow launch: fixed 40,000 ML pledge + ${launchBreakdown.selfDelegationPerPoolMl.toLocaleString()} ML self-delegation + ${launchBreakdown.feeBufferPerPoolMl} ML fee`}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 whitespace-nowrap hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {launchingPool
                      ? 'Launching…'
                      : `Launch Ready ${rs.readyPoolsCount > 1 ? `Pools (${rs.readyPoolsCount})` : 'Pool'}`}
                  </span>
                </button>
                <span className="font-mono text-[10px] text-emerald-300/90">
                  Auto-Grow · 40,000 + {launchBreakdown.selfDelegationPerPoolMl.toLocaleString()} {unit} self
                </span>
              </>
            )}
          </div>
        </div>
      </section>

      {/* 2. Active Staking Pools */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 rounded-xl border border-slate-800/90 bg-gradient-to-r from-[#0d1526]/95 via-[#0d1526]/90 to-[#111b30]/95 px-4 py-3 shadow-sm">
          <div className="min-w-0 flex-1 basis-[260px]">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-display text-base font-semibold text-white">
                Active Staking Pools ({activePools.length} of {rs.maxPoolCap} Cap)
              </h2>
              {orderedPoolData.decommissioningCount > 0 && (
                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
                  {orderedPoolData.decommissioningCount} awaiting cold sign
                </span>
              )}
              {orderedPoolData.unbondingCount > 0 && (
                <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-rose-300">
                  {orderedPoolData.unbondingCount} unbonding
                </span>
              )}
              {orderedPoolData.sweptCount > 0 && (
                <span className="rounded border border-slate-700 bg-slate-800/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-300">
                  {orderedPoolData.sweptCount} swept
                </span>
              )}
            </div>
            <p id="fleet-staking-btn-desc" className="mt-0.5 text-xs text-slate-400">
              Account 0 on <span className="font-mono text-slate-300">127.0.0.1</span> · Pause/Resume affects the full fleet; card buttons act per pool.
            </p>
          </div>

          <div className="ml-auto flex shrink-0 flex-col items-end gap-1">
            <div className="inline-flex flex-wrap items-center justify-end gap-1.5 rounded-lg border border-slate-800/90 bg-[#090d16]/95 p-1 shadow-inner">
              {hasFleetStakingControl && (
                <>
                  <button
                    type="button"
                    disabled={fleetStakingBusy}
                    aria-describedby="fleet-staking-btn-desc"
                    title={
                      isFleetPaused
                        ? `Resume block signing across all ${pausedFleetPools.length} paused Account 0 pool${pausedFleetPools.length === 1 ? '' : 's'} (staking_start)`
                        : `Pause block signing across all ${pausableFleetPools.length} active Account 0 pool${pausableFleetPools.length === 1 ? '' : 's'} with zero lockup (staking_stop)`
                    }
                    onClick={() =>
                      requestFleetStakingAction(
                        isFleetPaused ? 'resume_staking' : 'pause_maintenance'
                      )
                    }
                    className={
                      isFleetPaused
                        ? 'inline-flex h-8 items-center gap-1.5 rounded-md border border-sky-400/60 bg-sky-600 px-3 text-xs font-semibold text-white whitespace-nowrap shadow-sm hover:bg-sky-500 disabled:opacity-50'
                        : 'inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-700/80 bg-slate-900/90 px-3 text-xs font-medium text-sky-200 whitespace-nowrap transition-colors hover:border-sky-500/50 hover:bg-sky-500/15 disabled:opacity-50'
                    }
                  >
                    {fleetStakingBusy ? (
                      <span>Working…</span>
                    ) : isFleetPaused ? (
                      <>
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Resume Fleet</span>
                      </>
                    ) : (
                      <>
                        <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Pause Fleet</span>
                      </>
                    )}
                  </button>
                  <span aria-hidden="true" className="hidden h-4 w-px bg-slate-800 sm:inline-block" />
                </>
              )}
              <button
                type="button"
                disabled={deployingPool || state.resourceGuard.lowDiskBrake.emergencyBrakeActive}
                onClick={() => {
                  setDeployPoolError(null);
                  setDeployPoolModalOpen(true);
                }}
                aria-describedby="deploy-mainnet-btn-desc"
                title={`Manual deploy (always available): uses saved Global Defaults (${manualBreakdown.pledgePerPoolMl.toLocaleString()} ML pledge + ${manualBreakdown.selfDelegationPerPoolMl.toLocaleString()} ML self-delegation + ${manualBreakdown.feeBufferPerPoolMl} ML fee)`}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 text-xs font-semibold text-white whitespace-nowrap shadow-sm transition-colors hover:bg-emerald-500 disabled:opacity-50"
              >
                <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{deployingPool ? 'Deploying…' : 'Deploy Mainnet Pool'}</span>
              </button>
            </div>
            <span
              id="deploy-mainnet-btn-desc"
              className="text-right font-mono text-[10px] text-slate-400"
            >
              Manual deploy · Defaults:{' '}
              <span className="text-slate-200">
                {manualBreakdown.pledgePerPoolMl.toLocaleString()} {unit} +{' '}
                {manualBreakdown.selfDelegationPerPoolMl.toLocaleString()} {unit} self
              </span>{' '}
              (+{manualBreakdown.feeBufferPerPoolMl} {unit} fee)
            </span>
          </div>
        </div>

        {isFleetPaused && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/45 bg-sky-950/35 px-3.5 py-2.5 text-xs text-sky-100"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <Pause className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
              <span>
                <strong className="text-white">
                  Fleet Staking Paused (Account 0 · {pausedFleetPools.length} pool
                  {pausedFleetPools.length === 1 ? '' : 's'} · Zero Lockup):
                </strong>{' '}
                Block signing is stopped across all Account 0 pools and Autopilot will not auto-resume until you click{' '}
                <strong className="text-sky-200">Resume Fleet</strong> above.
              </span>
            </div>
          </div>
        )}

        {topUpNoticeBanner && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-500/40 bg-violet-950/25 px-3.5 py-2 text-xs text-violet-100"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-violet-400" aria-hidden="true" />
              <span>{topUpNoticeBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setTopUpNoticeBanner(null)}
              className="rounded border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 text-[11px] font-medium text-violet-200 hover:bg-violet-500/25"
            >
              Dismiss
            </button>
          </div>
        )}

        {unstakeNoticeBanner && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-950/25 px-3.5 py-2 text-xs text-amber-100"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
              <span>{unstakeNoticeBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => setUnstakeNoticeBanner(null)}
              className="rounded border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-200 hover:bg-amber-500/25"
            >
              Dismiss
            </button>
          </div>
        )}

        <div id="active-staking-pools-panel" className="space-y-3">
            {(rs.mode === 'hold_and_accumulate' ||
              (rs.mode === 'auto_fill_pools' && rs.autoFillPhase === 'accumulating_next_pool')) &&
              !rs.readyToLaunchPool &&
              launchVsManual.differsInAnyStake && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/30 bg-sky-950/20 px-3.5 py-2 text-[11px] text-sky-100">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" aria-hidden="true" />
                  <span>
                    <strong className="text-white">Two launch paths differ in stake size:</strong>{' '}
                    <strong className="text-emerald-300">Launch Ready Pool</strong> (Auto-Grow) deploys{' '}
                    <span className="font-mono text-white">
                      {launchVsManual.launchPledgeMl.toLocaleString()} {unit} pledge +{' '}
                      {launchVsManual.launchSelfDelegationMl.toLocaleString()} {unit} self-delg
                    </span>
                    ; <strong className="text-sky-300">Deploy Mainnet Pool</strong> (manual) deploys saved Defaults (
                    <span className="font-mono text-white">
                      {launchVsManual.manualPledgeMl.toLocaleString()} {unit} pledge +{' '}
                      {launchVsManual.manualSelfDelegationMl.toLocaleString()} {unit} self-delg
                    </span>
                    ) anytime.
                  </span>
                </div>
                {onOpenGuide && (
                  <button
                    type="button"
                    onClick={() => onOpenGuide('launch-vs-deploy')}
                    className="shrink-0 font-medium text-sky-300 underline decoration-sky-400/60 underline-offset-2 hover:text-sky-200"
                  >
                    Compare in Guide
                  </button>
                )}
              </div>
            )}

            {(() => {
              const renderPoolCard = (pool: StakingPool) => {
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
                const safeSatPct =
                  Number.isFinite(pool.saturationPct) && pool.saturationPct >= 0
                    ? pool.saturationPct
                    : 0;
                const formattedSatPct = formatSaturationPct(safeSatPct);
                const safeBlocksSigned =
                  typeof pool.blocksSigned === 'number' &&
                  Number.isFinite(pool.blocksSigned) &&
                  pool.blocksSigned >= 0
                    ? Math.floor(pool.blocksSigned)
                    : 0;
                const formattedDilutionPct = formatDilutionPct(pool.yieldDilutionPct);
                const satBarWidth = Math.min(100, Math.max(2, safeSatPct));
                const satColor =
                  safeSatPct >= 100
                    ? 'bg-rose-500'
                    : safeSatPct >= 85
                      ? 'bg-amber-400'
                      : 'bg-emerald-500';
                const isCreating = pool.state === 'CREATING_POOL';
                const isAwaitingColdSign = pool.state === 'DECOMMISSIONING';
                const isDecommissioningOrDone =
                  isCreating ||
                  isAwaitingColdSign ||
                  pool.state === 'UNBONDING_LOCK' ||
                  pool.state === 'SWEPT_COMPLETE';
                const poolUnbondingDelgs = locksByPoolId[pool.id] ?? [];
                const poolUnbondingMeta: PoolUnbondingMeta | null =
                  pool.state === 'UNBONDING_LOCK'
                    ? {
                        amountMl: pool.pledgeMl + pool.compoundedPledgeRewardsMl,
                        blocksRemaining: pool.unbondingBlocksRemaining,
                        totalBlocks: pool.unbondingTotalBlocks,
                        startHeight: pool.unbondingStartHeight ?? null,
                      }
                    : null;
                const hasMaturityPopover =
                  Boolean(poolUnbondingMeta) || poolUnbondingDelgs.length > 0;
                const hasUnsweptSelfDelg = hasUnsweptPostDecommissionSelfDelegation(pool);

                return (
                  <article
                    key={pool.id}
                    className={`flex flex-col rounded-xl border bg-[#111827] p-3 transition-colors ${traffic.toneBorder}`}
                  >
                    <header className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {pool.state === 'STAKING_ACTIVE' ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
                        ) : pool.state === 'OVERSATURATED_HOLD' ? (
                          <Clock className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                        ) : pool.state === 'PAUSED_MAINTENANCE' ? (
                          <Pause className="h-3.5 w-3.5 shrink-0 text-sky-400" aria-hidden="true" />
                        ) : (
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                        )}
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                          <h3 className="font-display text-[13px] font-semibold leading-tight text-white">
                            {pool.label}
                          </h3>
                          <span
                            className="font-mono text-[10px] text-slate-500"
                            title={pool.poolAddress}
                          >
                            {pool.poolAddress.slice(0, 12)}…{pool.poolAddress.slice(-5)}
                          </span>
                        </div>
                      </div>
                      <span className={`min-w-0 max-w-full font-mono text-[11px] font-semibold leading-tight ${traffic.toneText}`}>
                        {traffic.label}
                      </span>
                    </header>

                    <div className="mt-2 grid grid-cols-2 gap-2 border-t border-slate-800/80 pt-2">
                      <div className="min-w-0">
                        <div className="text-[10px] text-slate-400">Pledge &amp; Self</div>
                        <div className="mt-0.5 font-mono text-xs font-semibold leading-snug text-white tabular-nums">
                          {formatMl(pool.pledgeMl, state.mode)}{' '}
                          <span className="text-slate-600">+</span>{' '}
                          <span className="text-sky-400">
                            {pool.selfDelegation.enabled || (pool.secondarySelfDelegationMl ?? 0) > 0
                              ? `${(pool.selfDelegation.stakedMl + Math.max(0, pool.secondarySelfDelegationMl || 0)).toLocaleString()} ${unit} self`
                              : '0 self'}
                          </span>
                        </div>
                      </div>

                      <div className="min-w-0 text-right">
                        <div className="text-[10px] text-slate-400">Earned</div>
                        <div className="mt-0.5 font-mono text-xs font-semibold leading-snug text-emerald-400 tabular-nums">
                          {formatMl(Number(earnedMl.toFixed(1)), state.mode, 1)}{' '}
                          <span className="text-[10px] font-normal text-slate-400">
                            ({formatUsd(earnedMl * price)})
                          </span>
                        </div>
                      </div>
                    </div>

                    {(pool.pendingSelfDelegationTargetMl ?? 0) > 0 && (
                      <div className="mt-1.5 font-mono text-[10px] text-violet-300">
                        Pending top-up: +{(pool.pendingSelfDelegationTargetMl ?? 0).toLocaleString()} {unit} awaiting confirmation
                      </div>
                    )}
                    {pool.selfDelegation.pendingUnstakeTxId && !isDecommissioningOrDone && (
                      <div className="mt-1.5 font-mono text-[10px] text-amber-300">
                        {pool.selfDelegation.pendingUnstakeAmbiguousTimeout
                          ? pool.selfDelegation.pendingUnstakeIsAutoTrim
                            ? 'Auto-Trim timed out — sync wallet & verify balance before retrying'
                            : 'Unstake timed out — sync wallet & verify balance before retrying'
                          : `${pool.selfDelegation.pendingUnstakeIsAutoTrim ? 'Pending Auto-Trim' : 'Pending unstake'}: -${(pool.selfDelegation.pendingUnstakeAmountMl ?? 0).toLocaleString(undefined, { maximumFractionDigits: 4 })} ${unit} awaiting confirmation`}
                      </div>
                    )}

                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px]">
                      <span className="text-slate-400">Blocks signed</span>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          safeBlocksSigned > 0 ? 'text-slate-200' : 'text-slate-500'
                        }`}
                      >
                        {safeBlocksSigned.toLocaleString()} {safeBlocksSigned === 1 ? 'block' : 'blocks'}
                      </span>
                    </div>

                    <div className="mt-2">
                      <div className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="text-slate-400" title="Saturation (600,000 ML Cap)">
                          Saturation (600k cap)
                        </span>
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            safeSatPct >= 100
                              ? 'text-rose-400'
                              : safeSatPct >= 85
                                ? 'text-amber-300'
                                : 'text-emerald-400'
                          }`}
                        >
                          {formattedSatPct}
                          {formattedDilutionPct !== null
                            ? ` · -${formattedDilutionPct} dilution`
                            : ''}
                        </span>
                      </div>
                      <div
                        className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                        role="progressbar"
                        aria-label={`${pool.label} saturation`}
                        aria-valuenow={Math.min(100, Math.round(safeSatPct))}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuetext={formattedSatPct}
                      >
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${satColor}`}
                          style={{ width: `${satBarWidth}%` }}
                        />
                      </div>
                    </div>

                    {hasUnsweptSelfDelg && (() => {
                      const unsweptTotalMl = getPoolSelfDelegationTotalMl(pool);
                      return (
                        <div
                          role="alert"
                          className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-950/30 px-2.5 py-2 text-[11px]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="inline-flex items-center gap-1.5 font-semibold text-amber-200">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden="true" />
                              <span>
                                Unswept Self-Delegation Remaining (
                                {unsweptTotalMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} {unit})
                              </span>
                            </div>
                            <p className="mt-0.5 text-[10px] leading-snug text-amber-100/85">
                              Earns 0% yield until swept into its 7,200-block unbonding lock.
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={Boolean(busyPoolIds[pool.id]) || unstakeBusy}
                            aria-label={`Sweep Self-Delegation for ${pool.label}`}
                            onClick={() => {
                              setUnstakeError(null);
                              setUnstakeTargetPoolId(pool.id);
                            }}
                            className="inline-flex min-h-[26px] shrink-0 items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white whitespace-nowrap hover:bg-amber-500 disabled:opacity-50"
                          >
                            <MinusCircle className="h-3 w-3" aria-hidden="true" />
                            <span>Sweep Self-Delegation</span>
                          </button>
                        </div>
                      );
                    })()}

                    {(pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') &&
                      pool.selfDelegation.pendingUnstakeTxId && (
                        <div className="mt-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[10px] text-amber-100">
                          {pool.selfDelegation.pendingUnstakeAmbiguousTimeout
                            ? `Post-decommission self-delegation sweep timed out without a tx_id — sync wallet & verify balance before retrying.`
                            : `Post-decommission self-delegation sweep (-${(pool.selfDelegation.pendingUnstakeAmountMl ?? 0).toLocaleString(undefined, { maximumFractionDigits: 4 })} ${unit}) confirming in mempool — 7,200-block unbonding lock begins on confirmation.`}
                        </div>
                      )}

                    {hasMaturityPopover && (!isDecommissioningOrDone || isAwaitingColdSign) && (
                      <PoolMaturityPopover
                        poolLabel={pool.label}
                        poolUnbonding={poolUnbondingMeta}
                        locks={poolUnbondingDelgs}
                        mode={state.mode}
                        activeChainHeight={activeChainHeight}
                        observedBlockTimeSec={observedBlockTimeSec}
                        elapsedSinceAnchorSec={elapsedSinceAnchorSec}
                        unbondingAnchorMs={unbondingAnchorMs}
                        countdownNowMs={countdownNowMs}
                        expanded={Boolean(expandedPoolUnbondingIds[pool.id])}
                        onToggleExpanded={() =>
                          setExpandedPoolUnbondingIds((prev) => ({
                            ...prev,
                            [pool.id]: !prev[pool.id],
                          }))
                        }
                        onOpenMaturityQueue={() => onNavigateTab('activity')}
                      />
                    )}

                    {isAwaitingColdSign && (
                      <footer className="mt-auto pt-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-500/30 pt-2">
                          <span className="text-[11px] text-amber-200">
                            Unsigned Cold Decommission request ready — sign in Wallets &amp; Custody.
                          </span>
                          <button
                            type="button"
                            onClick={() => onNavigateTab('wallets')}
                            className="min-h-[26px] rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-500"
                          >
                            Open Wallets &amp; Scan QR
                          </button>
                        </div>
                      </footer>
                    )}

                    {isDecommissioningOrDone && !isAwaitingColdSign && hasMaturityPopover && (
                      <footer className="mt-auto pt-2.5">
                        <div className="border-t border-slate-800/80 pt-2">
                          <PoolMaturityPopover
                            poolLabel={pool.label}
                            poolUnbonding={poolUnbondingMeta}
                            locks={poolUnbondingDelgs}
                            mode={state.mode}
                            activeChainHeight={activeChainHeight}
                            observedBlockTimeSec={observedBlockTimeSec}
                            elapsedSinceAnchorSec={elapsedSinceAnchorSec}
                            unbondingAnchorMs={unbondingAnchorMs}
                            countdownNowMs={countdownNowMs}
                            expanded={Boolean(expandedPoolUnbondingIds[pool.id])}
                            onToggleExpanded={() =>
                              setExpandedPoolUnbondingIds((prev) => ({
                                ...prev,
                                [pool.id]: !prev[pool.id],
                              }))
                            }
                            onOpenMaturityQueue={() => onNavigateTab('activity')}
                            containerClassName=""
                          />
                        </div>
                      </footer>
                    )}

                    {!isDecommissioningOrDone && (
                      <footer className="mt-auto pt-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-800/80 pt-2">
                          <div className="flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              disabled={
                                Boolean(busyPoolIds[pool.id]) ||
                                topUpBusy ||
                                (pool.pendingSelfDelegationTargetMl ?? 0) > 0 ||
                                Boolean(pool.selfDelegation.pendingUnstakeTxId)
                              }
                              title="Top Up Self-Delegation"
                              aria-label={`Top Up Self-Delegation for ${pool.label}`}
                              onClick={() => {
                                setTopUpError(null);
                                setTopUpTargetPoolId(pool.id);
                              }}
                              className="inline-flex min-h-[26px] items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-200 whitespace-nowrap hover:bg-violet-500/20 disabled:opacity-50"
                            >
                              <PlusCircle className="h-3 w-3" aria-hidden="true" />
                              <span>Top Up</span>
                            </button>

                            {Boolean(pool.selfDelegation.delegationId) &&
                              (getPoolSelfDelegationTotalMl(pool) > 0 ||
                                Boolean(pool.selfDelegation.pendingUnstakeTxId)) && (
                                <button
                                  type="button"
                                  disabled={
                                    Boolean(busyPoolIds[pool.id]) ||
                                    unstakeBusy ||
                                    Boolean(pool.selfDelegation.pendingUnstakeTxId) ||
                                    Boolean(pool.selfDelegation.pendingHarvestTxId) ||
                                    (pool.pendingSelfDelegationTargetMl ?? 0) > 0
                                  }
                                  title="Unstake Self-Delegation"
                                  aria-label={`Unstake Self-Delegation for ${pool.label}`}
                                  onClick={() => {
                                    setUnstakeError(null);
                                    setUnstakeTargetPoolId(pool.id);
                                  }}
                                  className="inline-flex min-h-[26px] items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-200 whitespace-nowrap hover:bg-amber-500/20 disabled:opacity-50"
                                >
                                  <MinusCircle className="h-3 w-3" aria-hidden="true" />
                                  <span>
                                    {pool.selfDelegation.pendingUnstakeTxId
                                      ? 'Unstaking…'
                                      : 'Unstake'}
                                  </span>
                                </button>
                              )}

                            {pool.selfDelegation.enabled &&
                              (pool.state === 'STAKING_ACTIVE' ||
                                pool.state === 'OVERSATURATED_HOLD') && (
                                <button
                                  type="button"
                                  disabled={
                                    Boolean(busyPoolIds[pool.id]) ||
                                    Boolean(pool.selfDelegation.pendingUnstakeTxId)
                                  }
                                  title="Harvest Now"
                                  aria-label={`Harvest Now for ${pool.label}`}
                                  onClick={() => requestPoolAction(pool, 'harvest_now')}
                                  className="inline-flex min-h-[26px] items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-300 whitespace-nowrap hover:bg-emerald-500/20 disabled:opacity-50"
                                >
                                  <span>Harvest</span>
                                </button>
                              )}
                          </div>

                          <button
                            type="button"
                            disabled={
                              Boolean(busyPoolIds[pool.id]) ||
                              Boolean(pool.selfDelegation.pendingUnstakeTxId) ||
                              Boolean(pool.selfDelegation.pendingHarvestTxId)
                            }
                            title={
                              pool.selfDelegation.pendingUnstakeTxId
                                ? 'Wait for the in-flight self-delegation unstake/sweep to confirm before decommissioning.'
                                : pool.selfDelegation.pendingHarvestTxId
                                  ? 'Wait for the in-flight reward harvest to confirm before decommissioning.'
                                  : `Decommission ${pool.label}`
                            }
                            aria-label={`Decommission ${pool.label}`}
                            onClick={() => setConfirmDecommissionId(pool.id)}
                            className="inline-flex min-h-[26px] items-center gap-1 rounded-md border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                            <span>Decommission</span>
                          </button>
                        </div>
                      </footer>
                    )}
                  </article>
                );
              };

              return state.pools.length === 0 ? (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  <div className="rounded-xl border border-slate-800 bg-[#111827] p-6 text-center text-xs text-slate-400 md:col-span-2 xl:col-span-3">
                    <p className="font-medium text-slate-200">
                      No Live Mainnet staking pools deployed yet.
                    </p>
                    <p className="mt-1">
                      Fund Account 0 in Wallets &amp; Custody with &gt;= {manualBreakdown.totalPerPoolMl.toLocaleString()} ML (saved Default Pledge + Self-Delegation + {manualBreakdown.feeBufferPerPoolMl} ML fee buffer), then click Deploy Mainnet Pool above.
                    </p>
                  </div>
                </div>
              ) : (
                <div
                  id="active-staking-pools-window"
                  data-scroll-window="active-pools"
                  tabIndex={0}
                  role="region"
                  aria-label="Active Staking Pools"
                  className="ml-scroll-window ml-scroll-window--hints max-h-[480px] overflow-y-auto rounded-xl border border-slate-800/90 bg-[#0b1120] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
                >
                  <div
                    id="staking-pools-grid"
                    className="grid grid-cols-1 items-stretch gap-3 p-3 md:grid-cols-2 xl:grid-cols-3"
                  >
                    {orderedPoolData.orderedPools.map((pool) => renderPoolCard(pool))}
                  </div>
                </div>
              );
            })()}
          </div>

        {orphanLocks.length > 0 && (
          <div
            id="orphan-unbonding-locks-strip"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/35 bg-[#111827] px-3.5 py-2.5"
          >
            <div className="min-w-[220px] flex-1">
              <PoolMaturityPopover
                poolLabel="External Unbonding"
                locks={orphanLocks}
                mode={state.mode}
                activeChainHeight={activeChainHeight}
                observedBlockTimeSec={observedBlockTimeSec}
                elapsedSinceAnchorSec={elapsedSinceAnchorSec}
                unbondingAnchorMs={unbondingAnchorMs}
                countdownNowMs={countdownNowMs}
                expanded={Boolean(expandedPoolUnbondingIds.__orphans__)}
                onToggleExpanded={() =>
                  setExpandedPoolUnbondingIds((prev) => ({
                    ...prev,
                    __orphans__: !prev.__orphans__,
                  }))
                }
                onOpenMaturityQueue={() => onNavigateTab('activity')}
                orphanMode
                containerClassName=""
              />
            </div>
            <button
              type="button"
              onClick={() => onNavigateTab('activity')}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-[11px] font-medium text-slate-200 whitespace-nowrap hover:border-amber-500/50 hover:text-white"
            >
              <span>Open Maturity Queue</span>
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        )}
      </section>

      {/* 3. ADVANCED VIEW — Yield & Fee Calculator, Oversaturation Rules & RPC/Harvest Telemetry */}
      {advancedMode && (
        <div className="space-y-6">
          {/* 3A. Advanced Strategy Parameters */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="sr-only" aria-live="polite" aria-atomic="true">
              {strategyLiveAnnouncement}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <TrendingUp className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                  <h2 className="font-display text-base font-semibold text-white">
                    Reward Strategy Parameters &amp; Thresholds
                  </h2>
                </div>
                <p className="mt-0.5 text-xs text-slate-400">
                  Changes save automatically when you leave a field, press Enter, or release the slider. Never deploys pools or restarts active pools.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {onOpenGuide && (
                  <button
                    type="button"
                    onClick={() => onOpenGuide('thresholds-vs-defaults')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 text-xs font-medium text-sky-300 hover:border-sky-500/50 hover:text-sky-200"
                  >
                    <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Thresholds vs. Defaults</span>
                  </button>
                )}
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
                  <RefreshCw className={`h-3.5 w-3.5 ${refreshingPrice ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>Refresh Live ML Price (${rs.baseMlUsdPrice.toFixed(4)})</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-4 text-xs">
              {/* Max Pool Cap */}
              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="strategy-max-pool-cap" className="block font-medium text-slate-200">
                    Max Pool Cap (Auto-Grow)
                  </label>
                  {strategyFieldSaved.maxPoolCap && (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>Saved</span>
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between font-mono text-white">
                  <span>{capDraft} / {MAX_GLOBAL_FLEET_POOLS} pools</span>
                </div>
                <input
                  id="strategy-max-pool-cap"
                  type="range"
                  min={1}
                  max={MAX_GLOBAL_FLEET_POOLS}
                  value={capDraft}
                  aria-describedby={
                    strategyFieldErrors.maxPoolCap
                      ? 'strategy-max-pool-cap-help strategy-max-pool-cap-error'
                      : 'strategy-max-pool-cap-help'
                  }
                  onPointerDown={() => {
                    capDraggingRef.current = true;
                  }}
                  onPointerCancel={() => {
                    capDraggingRef.current = false;
                  }}
                  onChange={(e) => {
                    delete lastSubmittedStrategyRef.current.maxPoolCap;
                    setCapDraft(Number(e.target.value));
                    clearStrategyFieldError('maxPoolCap');
                  }}
                  onPointerUp={(e) => {
                    capDraggingRef.current = false;
                    const nextCap = Number((e.currentTarget as HTMLInputElement).value);
                    void commitMaxPoolCap(nextCap);
                  }}
                  onKeyUp={(e) => {
                    const nextCap = Number((e.currentTarget as HTMLInputElement).value);
                    void commitMaxPoolCap(nextCap);
                  }}
                  onBlur={(e) => {
                    capDraggingRef.current = false;
                    const nextCap = Number((e.currentTarget as HTMLInputElement).value);
                    void commitMaxPoolCap(nextCap);
                  }}
                  className="w-full"
                />
                <p id="strategy-max-pool-cap-help" className="text-[11px] leading-snug text-slate-400">
                  Max pools Auto-Grow / Launch Ready Pool can scale to before switching to Sweep. Does not limit manual Deploy Mainnet Pool.
                </p>
                {strategyFieldErrors.maxPoolCap && (
                  <p
                    id="strategy-max-pool-cap-error"
                    className="flex items-start gap-1 text-[11px] text-rose-300"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                    <span>{strategyFieldErrors.maxPoolCap.message}</span>
                  </p>
                )}
              </div>

              {/* New Pool Launch Threshold */}
              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="strategy-launch-threshold" className="block font-medium text-slate-200">
                    New Pool Launch Threshold ({unit})
                  </label>
                  {strategyFieldSaved.launchTotalMl && (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>Saved</span>
                    </span>
                  )}
                </div>
                <input
                  id="strategy-launch-threshold"
                  type="number"
                  min={minLaunchFloorMl}
                  max={MAX_LAUNCH_THRESHOLD_ML}
                  step={1}
                  value={launchTotalMlText}
                  aria-invalid={strategyFieldErrors.launchTotalMl ? 'true' : 'false'}
                  aria-describedby={
                    strategyFieldErrors.launchTotalMl
                      ? 'strategy-launch-threshold-help strategy-launch-threshold-error'
                      : 'strategy-launch-threshold-help'
                  }
                  onFocus={() => {
                    focusedFieldRef.current = 'launchTotalMl';
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    delete lastSubmittedStrategyRef.current.launchTotalMl;
                    setLaunchTotalMlText(val);
                    setStrategyFieldSaved((prev) => (prev.launchTotalMl ? { ...prev, launchTotalMl: false } : prev));
                    if (strategyFieldErrors.launchTotalMl) {
                      const check = validateLaunchThresholdInput(
                        val,
                        minLaunchFloorMl,
                        rs.customLaunchThresholdMl
                      );
                      if (check.ok) clearStrategyFieldError('launchTotalMl');
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void commitLaunchThresholdValue(e.currentTarget.value);
                    }
                  }}
                  onBlur={(e) => {
                    focusedFieldRef.current = null;
                    void commitLaunchThresholdValue(e.target.value);
                  }}
                  className={`w-full rounded border bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white ${
                    strategyFieldErrors.launchTotalMl
                      ? 'border-rose-500/80 bg-rose-950/20'
                      : 'border-slate-700'
                  }`}
                />
                {(() => {
                  const previewCheck = validateLaunchThresholdInput(
                    launchTotalMlText,
                    minLaunchFloorMl,
                    rs.customLaunchThresholdMl
                  );
                  const previewTotal = previewCheck.ok
                    ? previewCheck.value
                    : rs.customLaunchThresholdMl;
                  const previewSelf = previewCheck.ok
                    ? (previewCheck.derivedSelfDelegationMl ?? 0)
                    : launchBreakdown.selfDelegationPerPoolMl;
                  return (
                    <div className="font-mono text-[10px] text-slate-300">
                      {!previewCheck.ok ? 'Saved: ' : ''}≈ {formatUsd(previewTotal * price)} · Self-Delg: {previewSelf.toLocaleString()} {unit}
                    </div>
                  );
                })()}
                <p id="strategy-launch-threshold-help" className="text-[11px] leading-snug text-slate-400">
                  Total reserve required to unlock Launch Ready Pool (min {minLaunchFloorMl.toLocaleString()} {unit} = 40,000 {unit} pledge + {launchBreakdown.feeBufferPerPoolMl} {unit} fee buffer; anything above {minLaunchFloorMl.toLocaleString()} {unit} becomes self-delegation).
                </p>
                {strategyFieldErrors.launchTotalMl && (
                  <div
                    id="strategy-launch-threshold-error"
                    className="space-y-1.5 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200"
                  >
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                      <span>{strategyFieldErrors.launchTotalMl.message}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {strategyFieldErrors.launchTotalMl.suggestedValue !== undefined && (
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            const nextVal = strategyFieldErrors.launchTotalMl?.suggestedValue;
                            if (nextVal !== undefined) {
                              delete lastSubmittedStrategyRef.current.launchTotalMl;
                              setLaunchTotalMlText(String(nextVal));
                              void commitLaunchThresholdValue(String(nextVal));
                            }
                          }}
                          className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-100 hover:bg-rose-500/30"
                        >
                          Use {strategyFieldErrors.launchTotalMl.suggestedValue.toLocaleString()} {unit}
                        </button>
                      )}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          delete lastSubmittedStrategyRef.current.launchTotalMl;
                          setLaunchTotalMlText(String(rs.customLaunchThresholdMl));
                          clearStrategyFieldError('launchTotalMl');
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                      >
                        <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>Reset to {rs.customLaunchThresholdMl.toLocaleString()}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Min Harvest Threshold */}
              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="strategy-harvest-threshold" className="block font-medium text-slate-200">
                    Min Harvest Threshold ({unit})
                  </label>
                  {strategyFieldSaved.harvestMl && (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>Saved</span>
                    </span>
                  )}
                </div>
                <input
                  id="strategy-harvest-threshold"
                  type="number"
                  min={MIN_HARVEST_THRESHOLD_ML}
                  max={MAX_HARVEST_THRESHOLD_ML}
                  step="any"
                  value={harvestMlText}
                  aria-invalid={strategyFieldErrors.harvestMl ? 'true' : 'false'}
                  aria-describedby={
                    strategyFieldErrors.harvestMl
                      ? 'strategy-harvest-threshold-help strategy-harvest-threshold-error'
                      : 'strategy-harvest-threshold-help'
                  }
                  onFocus={() => {
                    focusedFieldRef.current = 'harvestMl';
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    delete lastSubmittedStrategyRef.current.harvestMl;
                    setHarvestMlText(val);
                    setStrategyFieldSaved((prev) => (prev.harvestMl ? { ...prev, harvestMl: false } : prev));
                    if (strategyFieldErrors.harvestMl) {
                      const check = validateHarvestThresholdInput(val, rs.harvestThresholdMl);
                      if (check.ok) clearStrategyFieldError('harvestMl');
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void commitHarvestThresholdValue(e.currentTarget.value);
                    }
                  }}
                  onBlur={(e) => {
                    focusedFieldRef.current = null;
                    void commitHarvestThresholdValue(e.target.value);
                  }}
                  className={`w-full rounded border bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white ${
                    strategyFieldErrors.harvestMl
                      ? 'border-rose-500/80 bg-rose-950/20'
                      : 'border-slate-700'
                  }`}
                />
                {(() => {
                  const previewCheck = validateHarvestThresholdInput(
                    harvestMlText,
                    rs.harvestThresholdMl
                  );
                  const previewMl = previewCheck.ok ? previewCheck.value : rs.harvestThresholdMl;
                  return (
                    <div className="font-mono text-[10px] text-slate-300">
                      {!previewCheck.ok ? 'Saved: ' : ''}≈ {formatUsd(previewMl * price)} · Sweep mode trigger &gt;= {rs.sweepThresholdMl} {unit}
                    </div>
                  );
                })()}
                <p id="strategy-harvest-threshold-help" className="text-[11px] leading-snug text-slate-400">
                  Minimum earned <strong className="text-slate-200">delegation rewards</strong> (not self-delegation principal or launch size) before Autopilot auto-harvests in Auto-Grow and Auto-Fill modes (unfilled Auto-Fill target pools compound in-place without triggering a 10-day harvest lock).
                </p>
                {hundredPctMarginNote.show && (
                  <div className="rounded-md border border-amber-500/35 bg-amber-950/25 px-2.5 py-1.5 text-[10px] leading-snug text-amber-100">
                    <strong className="text-amber-300">{hundredPctMarginNote.headline}:</strong>{' '}
                    {hundredPctMarginNote.detail}
                  </div>
                )}
                {strategyFieldErrors.harvestMl && (
                  <div
                    id="strategy-harvest-threshold-error"
                    className="space-y-1.5 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200"
                  >
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                      <span>{strategyFieldErrors.harvestMl.message}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {strategyFieldErrors.harvestMl.suggestedValue !== undefined && (
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            const nextVal = strategyFieldErrors.harvestMl?.suggestedValue;
                            if (nextVal !== undefined) {
                              delete lastSubmittedStrategyRef.current.harvestMl;
                              setHarvestMlText(String(nextVal));
                              void commitHarvestThresholdValue(String(nextVal));
                            }
                          }}
                          className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-100 hover:bg-rose-500/30"
                        >
                          Use {strategyFieldErrors.harvestMl.suggestedValue.toLocaleString()} {unit}
                        </button>
                      )}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          delete lastSubmittedStrategyRef.current.harvestMl;
                          setHarvestMlText(String(rs.harvestThresholdMl));
                          clearStrategyFieldError('harvestMl');
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                      >
                        <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>Reset to {rs.harvestThresholdMl.toLocaleString()}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Base ML Price */}
              <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="strategy-base-ml-price" className="block font-medium text-slate-200">
                    Base ML Price (USD)
                  </label>
                  {strategyFieldSaved.basePrice && (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>Saved</span>
                    </span>
                  )}
                </div>
                <input
                  id="strategy-base-ml-price"
                  type="number"
                  min={MIN_BASE_ML_USD_PRICE}
                  max={MAX_BASE_ML_USD_PRICE}
                  step="any"
                  value={basePriceText}
                  aria-invalid={strategyFieldErrors.basePrice ? 'true' : 'false'}
                  aria-describedby={
                    strategyFieldErrors.basePrice
                      ? 'strategy-base-ml-price-help strategy-base-ml-price-error'
                      : 'strategy-base-ml-price-help'
                  }
                  onFocus={() => {
                    focusedFieldRef.current = 'basePrice';
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    delete lastSubmittedStrategyRef.current.basePrice;
                    setBasePriceText(val);
                    setStrategyFieldSaved((prev) => (prev.basePrice ? { ...prev, basePrice: false } : prev));
                    if (strategyFieldErrors.basePrice) {
                      const check = validateBaseMlPriceInput(val, rs.baseMlUsdPrice);
                      if (check.ok) clearStrategyFieldError('basePrice');
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void commitBaseMlPriceValue(e.currentTarget.value);
                    }
                  }}
                  onBlur={(e) => {
                    focusedFieldRef.current = null;
                    void commitBaseMlPriceValue(e.target.value);
                  }}
                  className={`w-full rounded border bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white ${
                    strategyFieldErrors.basePrice
                      ? 'border-rose-500/80 bg-rose-950/20'
                      : 'border-slate-700'
                  }`}
                />
                <p id="strategy-base-ml-price-help" className="text-[11px] leading-snug text-slate-400">
                  Reference price used for USD value estimates &amp; USD-anchored presets across the dashboard.
                </p>
                {strategyFieldErrors.basePrice && (
                  <div
                    id="strategy-base-ml-price-error"
                    className="space-y-1.5 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200"
                  >
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                      <span>{strategyFieldErrors.basePrice.message}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {strategyFieldErrors.basePrice.suggestedValue !== undefined &&
                        Math.abs(strategyFieldErrors.basePrice.suggestedValue - rs.baseMlUsdPrice) > 1e-9 && (
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              const nextVal = strategyFieldErrors.basePrice?.suggestedValue;
                              if (nextVal !== undefined) {
                                delete lastSubmittedStrategyRef.current.basePrice;
                                setBasePriceText(String(nextVal));
                                void commitBaseMlPriceValue(String(nextVal));
                              }
                            }}
                            className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-100 hover:bg-rose-500/30"
                          >
                            Use ${strategyFieldErrors.basePrice.suggestedValue.toLocaleString()}
                          </button>
                        )}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          delete lastSubmittedStrategyRef.current.basePrice;
                          setBasePriceText(String(rs.baseMlUsdPrice));
                          clearStrategyFieldError('basePrice');
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                      >
                        <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                        <span>Reset to ${rs.baseMlUsdPrice.toFixed(4)}</span>
                      </button>
                    </div>
                  </div>
                )}
                <div className="flex items-center justify-between border-t border-slate-800/80 pt-1.5 text-[10px]">
                  <span className="text-slate-400">Launch behavior:</span>
                  <span
                    className={`font-mono font-semibold ${
                      rs.launchBehavior === 'auto_launch' ? 'text-amber-300' : 'text-emerald-300'
                    }`}
                  >
                    {rs.launchBehavior === 'auto_launch'
                      ? 'Auto-Launch (Confirmed)'
                      : 'Notify & Hold (Manual Go)'}
                  </span>
                </div>
              </div>
            </div>

            {/* Auto-Fill Existing Pools Advanced Controls */}
            <div className="border-t border-slate-800 pt-4">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5 text-violet-400" aria-hidden="true" />
                  <h3 className="font-display text-xs font-semibold uppercase tracking-wide text-violet-200">
                    Auto-Fill Existing Pools Parameters
                  </h3>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  Cap: {rs.autoFillTargetSaturationPct}% (~{computeAutoFillCapMlClient(rs.autoFillTargetSaturationPct).toLocaleString()} {unit}) · Min Batch: {rs.autoFillMinBatchMl.toLocaleString()} {unit} · Auto-Trim: {rs.autoTrimExcessSelfDelegationEnabled ? `ON (>= ${rs.autoTrimThresholdMl.toLocaleString()} ${unit})` : 'OFF'}
                </span>
              </div>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4 text-xs">
                {/* Auto-Fill Target Saturation % */}
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="strategy-autofill-sat" className="block font-medium text-slate-200">
                      Auto-Fill Target Saturation (%)
                    </label>
                    {strategyFieldSaved.autoFillSatPct && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                        <Check className="h-3 w-3" aria-hidden="true" />
                        <span>Saved</span>
                      </span>
                    )}
                  </div>
                  <input
                    id="strategy-autofill-sat"
                    type="number"
                    min={MIN_AUTO_FILL_SATURATION_PCT}
                    max={MAX_AUTO_FILL_SATURATION_PCT}
                    step="any"
                    value={autoFillSatPctText}
                    aria-invalid={strategyFieldErrors.autoFillSatPct ? 'true' : 'false'}
                    aria-describedby={
                      strategyFieldErrors.autoFillSatPct
                        ? 'strategy-autofill-sat-help strategy-autofill-sat-error'
                        : 'strategy-autofill-sat-help'
                    }
                    onFocus={() => {
                      focusedFieldRef.current = 'autoFillSatPct';
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      delete lastSubmittedStrategyRef.current.autoFillSatPct;
                      setAutoFillSatPctText(val);
                      setStrategyFieldSaved((prev) =>
                        prev.autoFillSatPct ? { ...prev, autoFillSatPct: false } : prev
                      );
                      if (strategyFieldErrors.autoFillSatPct) {
                        const check = validateAutoFillTargetSaturationInput(
                          val,
                          rs.autoFillTargetSaturationPct
                        );
                        if (check.ok) clearStrategyFieldError('autoFillSatPct');
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void commitAutoFillTargetSatPct(e.currentTarget.value);
                      }
                    }}
                    onBlur={(e) => {
                      focusedFieldRef.current = null;
                      void commitAutoFillTargetSatPct(e.target.value);
                    }}
                    className={`w-full rounded border bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white ${
                      strategyFieldErrors.autoFillSatPct
                        ? 'border-rose-500/80 bg-rose-950/20'
                        : 'border-slate-700'
                    }`}
                  />
                  {(() => {
                    const check = validateAutoFillTargetSaturationInput(
                      autoFillSatPctText,
                      rs.autoFillTargetSaturationPct
                    );
                    const pctPreview = check.ok ? check.value : rs.autoFillTargetSaturationPct;
                    const capPreview = computeAutoFillCapMlClient(pctPreview);
                    return (
                      <div className="font-mono text-[10px] text-slate-300">
                        {!check.ok ? 'Saved: ' : ''}Target Cap ≈ {capPreview.toLocaleString()} {unit} (optimal cap {OPTIMAL_POOL_SATURATION_CAP_ML_UI.toLocaleString()} {unit})
                      </div>
                    );
                  })()}
                  <p id="strategy-autofill-sat-help" className="text-[11px] leading-snug text-slate-400">
                    Auto-Fill stops staking into a pool once it reaches this saturation cap (50–100%, strictly below dilution &amp; your oversaturation trigger).
                  </p>
                  {strategyFieldErrors.autoFillSatPct && (
                    <div
                      id="strategy-autofill-sat-error"
                      className="space-y-1.5 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                        <span>{strategyFieldErrors.autoFillSatPct.message}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {strategyFieldErrors.autoFillSatPct.suggestedValue !== undefined && (
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              const nextVal = strategyFieldErrors.autoFillSatPct?.suggestedValue;
                              if (nextVal !== undefined) {
                                delete lastSubmittedStrategyRef.current.autoFillSatPct;
                                setAutoFillSatPctText(String(nextVal));
                                void commitAutoFillTargetSatPct(String(nextVal));
                              }
                            }}
                            className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-100 hover:bg-rose-500/30"
                          >
                            Use {strategyFieldErrors.autoFillSatPct.suggestedValue}%
                          </button>
                        )}
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            delete lastSubmittedStrategyRef.current.autoFillSatPct;
                            setAutoFillSatPctText(String(rs.autoFillTargetSaturationPct));
                            clearStrategyFieldError('autoFillSatPct');
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                        >
                          <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>Reset to {rs.autoFillTargetSaturationPct}%</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Auto-Fill Min Stake Batch (ML) */}
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="strategy-autofill-batch" className="block font-medium text-slate-200">
                      Auto-Fill Min Stake Batch ({unit})
                    </label>
                    {strategyFieldSaved.autoFillMinBatch && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                        <Check className="h-3 w-3" aria-hidden="true" />
                        <span>Saved</span>
                      </span>
                    )}
                  </div>
                  <input
                    id="strategy-autofill-batch"
                    type="number"
                    min={MIN_AUTO_FILL_BATCH_ML}
                    max={MAX_AUTO_FILL_BATCH_ML}
                    step="any"
                    value={autoFillMinBatchText}
                    aria-invalid={strategyFieldErrors.autoFillMinBatch ? 'true' : 'false'}
                    aria-describedby={
                      strategyFieldErrors.autoFillMinBatch
                        ? 'strategy-autofill-batch-help strategy-autofill-batch-error'
                        : 'strategy-autofill-batch-help'
                    }
                    onFocus={() => {
                      focusedFieldRef.current = 'autoFillMinBatch';
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      delete lastSubmittedStrategyRef.current.autoFillMinBatch;
                      setAutoFillMinBatchText(val);
                      setStrategyFieldSaved((prev) =>
                        prev.autoFillMinBatch ? { ...prev, autoFillMinBatch: false } : prev
                      );
                      if (strategyFieldErrors.autoFillMinBatch) {
                        const check = validateAutoFillMinBatchInput(val, rs.autoFillMinBatchMl);
                        if (check.ok) clearStrategyFieldError('autoFillMinBatch');
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void commitAutoFillMinBatchMl(e.currentTarget.value);
                      }
                    }}
                    onBlur={(e) => {
                      focusedFieldRef.current = null;
                      void commitAutoFillMinBatchMl(e.target.value);
                    }}
                    className={`w-full rounded border bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white ${
                      strategyFieldErrors.autoFillMinBatch
                        ? 'border-rose-500/80 bg-rose-950/20'
                        : 'border-slate-700'
                    }`}
                  />
                  {(() => {
                    const check = validateAutoFillMinBatchInput(
                      autoFillMinBatchText,
                      rs.autoFillMinBatchMl
                    );
                    const batchPreview = check.ok ? check.value : rs.autoFillMinBatchMl;
                    return (
                      <div className="font-mono text-[10px] text-slate-300">
                        {!check.ok ? 'Saved: ' : ''}≈ {formatUsd(batchPreview * price)} · Gas reserve retained automatically
                      </div>
                    );
                  })()}
                  <p id="strategy-autofill-batch-help" className="text-[11px] leading-snug text-slate-400">
                    Minimum spendable Staging ML before Autopilot dispatches <span className="font-mono">delegation_stake</span> (a smaller final top-up &gt;= 1 ML still finishes capping the pool).
                  </p>
                  {strategyFieldErrors.autoFillMinBatch && (
                    <div
                      id="strategy-autofill-batch-error"
                      className="space-y-1.5 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                        <span>{strategyFieldErrors.autoFillMinBatch.message}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {strategyFieldErrors.autoFillMinBatch.suggestedValue !== undefined && (
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              const nextVal = strategyFieldErrors.autoFillMinBatch?.suggestedValue;
                              if (nextVal !== undefined) {
                                delete lastSubmittedStrategyRef.current.autoFillMinBatch;
                                setAutoFillMinBatchText(String(nextVal));
                                void commitAutoFillMinBatchMl(String(nextVal));
                              }
                            }}
                            className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-100 hover:bg-rose-500/30"
                          >
                            Use {strategyFieldErrors.autoFillMinBatch.suggestedValue.toLocaleString()} {unit}
                          </button>
                        )}
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            delete lastSubmittedStrategyRef.current.autoFillMinBatch;
                            setAutoFillMinBatchText(String(rs.autoFillMinBatchMl));
                            clearStrategyFieldError('autoFillMinBatch');
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                        >
                          <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>Reset to {rs.autoFillMinBatchMl.toLocaleString()}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Pool Selection Rule */}
                <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                  <label htmlFor="strategy-autofill-selection" className="block font-medium text-slate-200">
                    Auto-Fill Pool Selection Rule
                  </label>
                  <select
                    id="strategy-autofill-selection"
                    disabled={strategyBusy}
                    value={rs.autoFillPoolSelection}
                    onChange={(e) =>
                      void runStrategySettingUpdate({
                        autoFillPoolSelection: e.target.value as AutoFillPoolSelection,
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                  >
                    <option value="lowest_saturation">Lowest-Saturation Active Pool (Auto-Balance)</option>
                    <option value="selected_pool">Specific Selected Pool Only</option>
                  </select>
                  {rs.autoFillPoolSelection === 'selected_pool' && (
                    <select
                      aria-label="Selected pool for Auto-Fill"
                      disabled={strategyBusy}
                      value={rs.autoFillTargetPoolId || ''}
                      onChange={(e) =>
                        void runStrategySettingUpdate({
                          autoFillPoolSelection: 'selected_pool',
                          autoFillTargetPoolId: e.target.value || null,
                        })
                      }
                      className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white"
                    >
                      <option value="">Choose active pool…</option>
                      {state.pools
                        .filter(
                          (p) =>
                            p.state !== 'DECOMMISSIONING' &&
                            p.state !== 'UNBONDING_LOCK' &&
                            p.state !== 'SWEPT_COMPLETE'
                        )
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label} ({formatSaturationPct(p.saturationPct)} sat.)
                          </option>
                        ))}
                    </select>
                  )}
                  <p className="text-[11px] leading-snug text-slate-400">
                    Choose whether to automatically balance across your lowest-saturation pools or fill one specific pool first before accumulating for a new pool.
                  </p>
                </div>

                {/* Auto-Trim Excess Threshold (ML) */}
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="strategy-autotrim-threshold" className="block font-medium text-slate-200">
                      Auto-Trim Excess Threshold ({unit})
                    </label>
                    {strategyFieldSaved.autoTrimThreshold && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                        <Check className="h-3 w-3" aria-hidden="true" />
                        <span>Saved</span>
                      </span>
                    )}
                  </div>
                  <input
                    id="strategy-autotrim-threshold"
                    type="number"
                    min={MIN_AUTO_TRIM_THRESHOLD_ML}
                    max={MAX_AUTO_TRIM_THRESHOLD_ML}
                    step="any"
                    value={autoTrimThresholdText}
                    aria-invalid={strategyFieldErrors.autoTrimThreshold ? 'true' : 'false'}
                    aria-describedby={
                      strategyFieldErrors.autoTrimThreshold
                        ? 'strategy-autotrim-threshold-help strategy-autotrim-threshold-error'
                        : 'strategy-autotrim-threshold-help'
                    }
                    onFocus={() => {
                      focusedFieldRef.current = 'autoTrimThreshold';
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      delete lastSubmittedStrategyRef.current.autoTrimThreshold;
                      setAutoTrimThresholdText(val);
                      setStrategyFieldSaved((prev) =>
                        prev.autoTrimThreshold ? { ...prev, autoTrimThreshold: false } : prev
                      );
                      if (strategyFieldErrors.autoTrimThreshold) {
                        const check = validateAutoTrimThresholdInput(val, rs.autoTrimThresholdMl);
                        if (check.ok) clearStrategyFieldError('autoTrimThreshold');
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void commitAutoTrimThresholdMl(e.currentTarget.value);
                      }
                    }}
                    onBlur={(e) => {
                      focusedFieldRef.current = null;
                      void commitAutoTrimThresholdMl(e.target.value);
                    }}
                    className={`w-full rounded border bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-white ${
                      strategyFieldErrors.autoTrimThreshold
                        ? 'border-rose-500/80 bg-rose-950/20'
                        : 'border-slate-700'
                    }`}
                  />
                  {(() => {
                    const check = validateAutoTrimThresholdInput(
                      autoTrimThresholdText,
                      rs.autoTrimThresholdMl
                    );
                    const threshPreview = check.ok ? check.value : rs.autoTrimThresholdMl;
                    const capCheck = validateAutoFillTargetSaturationInput(
                      autoFillSatPctText,
                      rs.autoFillTargetSaturationPct
                    );
                    const capPreview = computeAutoFillCapMlClient(
                      capCheck.ok ? capCheck.value : rs.autoFillTargetSaturationPct
                    );
                    return (
                      <div className="font-mono text-[10px] text-slate-300">
                        {!check.ok ? 'Saved: ' : ''}Trims when stake &gt;= {(capPreview + threshPreview).toLocaleString()} {unit} (≈ {formatUsd(threshPreview * price)})
                      </div>
                    );
                  })()}
                  <p id="strategy-autotrim-threshold-help" className="text-[11px] leading-snug text-slate-400">
                    Minimum excess above target cap before Auto-Trim withdraws self-delegation to PC Staging Wallet (pairs with 100%-margin pools; 7,200-block maturity lock).
                  </p>
                  {strategyFieldErrors.autoTrimThreshold && (
                    <div
                      id="strategy-autotrim-threshold-error"
                      className="space-y-1.5 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-2 text-[11px] text-rose-200"
                    >
                      <div className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                        <span>{strategyFieldErrors.autoTrimThreshold.message}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        {strategyFieldErrors.autoTrimThreshold.suggestedValue !== undefined && (
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              const nextVal = strategyFieldErrors.autoTrimThreshold?.suggestedValue;
                              if (nextVal !== undefined) {
                                delete lastSubmittedStrategyRef.current.autoTrimThreshold;
                                setAutoTrimThresholdText(String(nextVal));
                                void commitAutoTrimThresholdMl(String(nextVal));
                              }
                            }}
                            className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-0.5 text-[10px] font-semibold text-rose-100 hover:bg-rose-500/30"
                          >
                            Use {strategyFieldErrors.autoTrimThreshold.suggestedValue.toLocaleString()} {unit}
                          </button>
                        )}
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            delete lastSubmittedStrategyRef.current.autoTrimThreshold;
                            setAutoTrimThresholdText(String(rs.autoTrimThresholdMl));
                            clearStrategyFieldError('autoTrimThreshold');
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-600 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:bg-slate-700"
                        >
                          <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" />
                          <span>Reset to {rs.autoTrimThresholdMl.toLocaleString()}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* 3B. Yield & Fee Calculator (migrated cleanly from ProfitOptimizer) */}
          <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 text-sky-400" aria-hidden="true" />
                <div>
                  <h2 className="font-display text-base font-semibold text-white">
                    Yield &amp; Fee Calculator (600,000 ML Effective Balance Cap)
                  </h2>
                  <p className="text-xs text-slate-400">
                    Simulate fleet yield with What-If sliders or save Global Default Parameters for future pool deployments.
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
                  <RefreshCw className={`h-3.5 w-3.5 ${probingIndexer ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>Probe Indexer</span>
                </button>
                <button
                  type="button"
                  disabled={calcSaving}
                  onClick={() => void handleApplyPreset('fair_market')}
                  className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                >
                  Fair Market Preset
                </button>
                <button
                  type="button"
                  disabled={calcSaving}
                  onClick={() => void handleApplyPreset('optimal')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Apply Optimal Preset</span>
                </button>
              </div>
            </div>

            {calcBanner && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-300"
              >
                <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{calcBanner}</span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-6">
                {/* Group 1: What-If Simulation Only (NOT saved) */}
                <fieldset className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120]/70 p-3.5 text-xs">
                  <legend className="px-1 text-[11px] font-semibold uppercase tracking-wide text-slate-300">
                    What-If Simulation Only{' '}
                    <span className="ml-1 rounded border border-slate-700 bg-slate-800/90 px-1.5 py-0.5 font-mono text-[10px] font-medium normal-case text-slate-400">
                      Not Saved
                    </span>
                  </legend>
                  <p className="text-[11px] text-slate-400">
                    Adjusts the modeled yield &amp; saturation chart on the right only — never saved and never creates pools.
                  </p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label htmlFor="calc-modeled-pools" className="mb-1 flex justify-between text-slate-300">
                        <span>Modeled Pools</span>
                        <span className="font-mono text-white">{effectiveCalcPools} / {maxPoolSlider}</span>
                      </label>
                      <input
                        id="calc-modeled-pools"
                        type="range"
                        min={1}
                        max={maxPoolSlider}
                        value={effectiveCalcPools}
                        onChange={(e) => {
                          calcSimDirtyRef.current = true;
                          setCalcPoolCount(Number(e.target.value));
                        }}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <label htmlFor="calc-modeled-external" className="mb-1 flex justify-between text-slate-300">
                        <span>Modeled External Delegation</span>
                        <span className="font-mono text-white">{calcExternalMl.toLocaleString()} ML</span>
                      </label>
                      <input
                        id="calc-modeled-external"
                        type="range"
                        min={0}
                        max={800000}
                        step={10000}
                        value={calcExternalMl}
                        onChange={(e) => setCalcExternalMl(Number(e.target.value))}
                        className="w-full"
                      />
                    </div>
                  </div>
                </fieldset>

                {/* Group 2: Saved Default Pool Parameters */}
                <fieldset className="space-y-3 rounded-lg border border-emerald-500/30 bg-[#0b1120] p-3.5 text-xs">
                  <legend className="px-1 text-[11px] font-semibold uppercase tracking-wide text-emerald-300">
                    Saved Default Pool Parameters{' '}
                    <span
                      className={`ml-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium normal-case ${
                        calcDefaultsDifferFromSaved
                          ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                          : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                      }`}
                    >
                      {calcDefaultsDifferFromSaved ? 'Unsaved Edits' : 'Matches Saved Defaults'}
                    </span>
                  </legend>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <div className="mb-1 flex items-center justify-between gap-1">
                        <label htmlFor="calc-default-pledge" className="text-slate-200">
                          Default Pledge (Min 40,000 ML)
                        </label>
                        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[9px] text-sky-300">
                          Manual Deploy
                        </span>
                      </div>
                      <input
                        id="calc-default-pledge"
                        type="number"
                        min={PROTOCOL_MIN_PLEDGE_ML}
                        max={MAX_CONFIG_STAKE_ML}
                        step={1}
                        value={calcPledgeText}
                        onChange={(e) => {
                          calcDirtyRef.current = true;
                          setCalcClampNotice(null);
                          setCalcPledgeText(e.target.value);
                        }}
                        onBlur={() => {
                          const norm = normalizeCalcPledgeInput(calcPledgeText, cfg.defaultPledgeMl);
                          if (norm.notice) setCalcClampNotice(norm.notice);
                          setCalcPledgeText(String(norm.value));
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 font-mono text-xs text-white"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between gap-1">
                        <label htmlFor="calc-default-self-delg" className="text-slate-200">
                          Default Self-Delegation (ML)
                        </label>
                        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[9px] text-sky-300">
                          Manual Deploy
                        </span>
                      </div>
                      <input
                        id="calc-default-self-delg"
                        type="number"
                        min={0}
                        max={MAX_CONFIG_STAKE_ML}
                        step={1}
                        value={calcSelfDelgText}
                        onChange={(e) => {
                          calcDirtyRef.current = true;
                          setCalcClampNotice(null);
                          setCalcSelfDelgText(e.target.value);
                        }}
                        onBlur={() => {
                          const norm = normalizeCalcSelfDelegationInput(calcSelfDelgText);
                          if (norm.notice) setCalcClampNotice(norm.notice);
                          setCalcSelfDelgText(String(norm.value));
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 font-mono text-xs text-white"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between gap-1">
                        <label htmlFor="calc-default-cost" className="text-slate-200">
                          Cost per Block (ML)
                        </label>
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] text-emerald-300">
                          Both Launches
                        </span>
                      </div>
                      <input
                        id="calc-default-cost"
                        type="number"
                        min={0}
                        max={100}
                        step="any"
                        value={calcCostText}
                        onChange={(e) => {
                          calcDirtyRef.current = true;
                          setCalcClampNotice(null);
                          setCalcCostText(e.target.value);
                        }}
                        onBlur={() => {
                          const norm = normalizeCalcCostInput(calcCostText);
                          if (norm.notice) setCalcClampNotice(norm.notice);
                          setCalcCostText(String(norm.value));
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 font-mono text-xs text-white"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex items-center justify-between gap-1">
                        <label htmlFor="calc-default-margin" className="text-slate-200">
                          Margin Ratio (%)
                        </label>
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] text-emerald-300">
                          Both Launches
                        </span>
                      </div>
                      <input
                        id="calc-default-margin"
                        type="number"
                        min={0}
                        max={100}
                        step={0.1}
                        value={calcMarginText}
                        onChange={(e) => {
                          calcDirtyRef.current = true;
                          setCalcClampNotice(null);
                          setCalcMarginText(e.target.value);
                        }}
                        onBlur={() => {
                          const norm = normalizeCalcMarginInput(calcMarginText);
                          if (norm.notice) setCalcClampNotice(norm.notice);
                          setCalcMarginText(String(norm.value));
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 font-mono text-xs text-white"
                      />
                    </div>
                  </div>

                  {calcMarginRatioPct >= 100 && (
                    <p className="rounded-md border border-amber-500/35 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-100">
                      <strong className="text-amber-300">100% Margin note:</strong> All rewards on
                      pools created at 100% margin compound into pledge with 0 ML harvestable delegation rewards.
                    </p>
                  )}
                </fieldset>

                <div className="space-y-2.5 border-t border-slate-800 pt-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-slate-400">
                      To earn {calcTargetMonthlyMl.toLocaleString()} ML/mo: est.{' '}
                      <strong className="font-mono text-emerald-400">{poolsNeededForTarget} pools</strong>
                    </span>
                    <button
                      type="button"
                      disabled={calcSaving}
                      aria-describedby="save-defaults-scope-note"
                      onClick={() => void handleSaveCalcConfig()}
                      className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {calcSaving ? 'Saving…' : 'Save Default Parameters'}
                    </button>
                  </div>
                  {calcClampNotice && (
                    <p role="status" className="text-[11px] text-amber-300">
                      {calcClampNotice}
                    </p>
                  )}
                  <p
                    id="save-defaults-scope-note"
                    className="rounded-md border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px] leading-relaxed text-slate-400"
                  >
                    <strong className="text-slate-200">What Save Default Parameters affects:</strong>{' '}
                    Default Pledge &amp; Default Self-Delegation apply to{' '}
                    <strong className="text-sky-300">Deploy Mainnet Pool</strong>; Cost per Block &amp; Margin Ratio
                    apply to newly created pools from both <strong className="text-sky-300">Deploy Mainnet Pool</strong> and{' '}
                    <strong className="text-emerald-300">Launch Ready Pool</strong>. Saving never alters existing pools
                    and never deploys a pool.
                  </p>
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
                      {formatDilutionPct(dilutionPct) !== null
                        ? `-${formatDilutionPct(dilutionPct)} diluted`
                        : `${formatSaturationPct(saturationPct)} sat.`}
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
          {(() => {
            const inHoldCount = state.pools.filter((p) => p.state === 'OVERSATURATED_HOLD').length;
            return (
              <section className="rounded-xl border border-slate-800 bg-[#111827] p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Activity className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                      <h2 className="font-display text-base font-semibold text-white">
                        Global &amp; Per-Pool Oversaturation Hold Rules
                      </h2>
                      {inHoldCount > 0 && (
                        <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-300">
                          {inHoldCount} in hold
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-slate-400">
                      Set saturation trigger % (relative to 600,000 ML) and grace hold duration before automated decommission.
                    </p>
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

                <div id="oversaturation-hold-rules-panel" className="mt-4 space-y-4">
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
                          <InfinityIcon className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Indefinite</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {state.pools.length > 0 && (
                    <div
                      id="oversaturation-pools-window"
                      tabIndex={0}
                      role="region"
                      aria-label="Per-Pool Oversaturation Hold Rules"
                      className="ml-scroll-window ml-scroll-window--hints max-h-64 overflow-y-auto rounded-lg border border-slate-800 bg-[#0b1120] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400"
                    >
                      <div className="divide-y divide-slate-800">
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
                                  {formatSaturationPct(pool.saturationPct)} sat.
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
                    </div>
                  )}
                </div>
              </section>
            );
          })()}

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
          <div>
            <h2 className="font-display text-sm font-semibold text-white">
              Recent Activity Feed
            </h2>
            <p className="text-[11px] text-slate-400">
              Chronological summary of rewards, pool lifecycle, and system checks.
            </p>
          </div>

          <button
            type="button"
            onClick={() => onNavigateTab('activity')}
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-400 whitespace-nowrap hover:text-sky-300"
          >
            <span>Open Activity &amp; Tax Ledger</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        <div
          id="recent-activity-feed-window"
          tabIndex={0}
          role="region"
          aria-label="Recent Activity Feed"
          className="ml-scroll-window ml-scroll-window--hints max-h-72 overflow-y-auto rounded-b-xl border-t border-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          {recentLogs.length === 0 ? (
            <div className="px-5 py-6 text-center text-xs text-slate-400">
              Waiting for pool or daemon events…
            </div>
          ) : (
            <div className="divide-y divide-slate-800/80">
              {recentLogs.map((entry) => {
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
              })}
            </div>
          )}
        </div>
      </section>

      {/* Modals */}
      <SweepModeConfirmModal
        open={confirmSweepModalOpen}
        sweepThresholdMl={rs.sweepThresholdMl}
        mainWalletDepositAddress={state.vault.mainWalletDepositAddress}
        busy={strategyBusy}
        errorMessage={sweepModeError}
        onCancel={() => {
          setConfirmSweepModalOpen(false);
          setSweepModeError(null);
        }}
        onConfirm={() => void confirmMainnetSweepMode()}
      />

      <LaunchReadyConfirmModal
        open={confirmLaunchReadyOpen}
        breakdown={launchBreakdown}
        comparison={launchVsManual}
        nextPoolNumber={rs.nextPoolNumber}
        customLaunchThresholdMl={rs.customLaunchThresholdMl}
        busy={launchingPool}
        errorMessage={launchReadyError}
        onCancel={() => {
          setConfirmLaunchReadyOpen(false);
          setLaunchReadyError(null);
        }}
        onConfirm={() => void runLaunchReady()}
      />

      {(() => {
        const livePoolTarget =
          confirmLivePoolAction?.scope === 'pool'
            ? state.pools.find((p) => p.id === confirmLivePoolAction.pool.id) ?? null
            : null;
        const liveActionBusy = confirmLivePoolAction
          ? confirmLivePoolAction.scope === 'fleet'
            ? fleetStakingBusy
            : Boolean(busyPoolIds[confirmLivePoolAction.pool.id])
          : false;
        const fleetTargetCount =
          confirmLivePoolAction?.scope === 'fleet'
            ? confirmLivePoolAction.action === 'pause_maintenance'
              ? pausableFleetPools.length
              : pausedFleetPools.length
            : 0;
        const fleetPoolWord = fleetTargetCount === 1 ? 'pool' : 'pools';
        const liveActionStaleNotice =
          confirmLivePoolAction?.scope === 'fleet'
            ? fleetTargetCount === 0
              ? confirmLivePoolAction.action === 'pause_maintenance'
                ? 'No active Account 0 pools remain to pause.'
                : 'Fleet staking is no longer paused.'
              : null
            : confirmLivePoolAction?.scope === 'pool'
              ? !livePoolTarget ||
                (livePoolTarget.state !== 'STAKING_ACTIVE' &&
                  livePoolTarget.state !== 'OVERSATURATED_HOLD')
                ? `${confirmLivePoolAction.pool.label} is no longer in an active harvestable state.`
                : null
              : null;

        return (
          <NativeModalDialog
            open={Boolean(confirmLivePoolAction)}
            labelledBy="live-pool-action-modal-title"
            borderClassName={
              confirmLivePoolAction?.scope === 'fleet'
                ? 'border-sky-500/45'
                : 'border-amber-500/45'
            }
            busy={liveActionBusy}
            onClose={() => {
              if (!liveActionSubmittingRef.current) setConfirmLivePoolAction(null);
            }}
          >
            {confirmLivePoolAction && (
              <>
                <div className="flex items-start gap-3">
                  <ShieldAlert
                    className={`mt-0.5 h-5 w-5 shrink-0 ${
                      confirmLivePoolAction.scope === 'fleet'
                        ? 'text-sky-400'
                        : 'text-amber-400'
                    }`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1 space-y-2 text-xs text-slate-300">
                    <h1
                      id="live-pool-action-modal-title"
                      className="font-display text-lg font-semibold text-white"
                    >
                      {confirmLivePoolAction.scope === 'pool'
                        ? `Confirm Harvest — ${livePoolTarget?.label ?? confirmLivePoolAction.pool.label}`
                        : confirmLivePoolAction.action === 'pause_maintenance'
                          ? 'Confirm Pause Entire Fleet (Account 0)'
                          : 'Confirm Resume Entire Fleet (Account 0)'}
                    </h1>
                    {confirmLivePoolAction.scope === 'pool' ? (
                      <p className="leading-relaxed">
                        Executes <span className="font-mono text-slate-200">delegation_withdraw</span>{' '}
                        for <strong className="text-white">{livePoolTarget?.label ?? confirmLivePoolAction.pool.label}</strong>{' '}
                        only via local <span className="font-mono text-slate-200">wallet-rpc-daemon</span>.
                        All other pools remain unaffected.
                      </p>
                    ) : confirmLivePoolAction.action === 'pause_maintenance' ? (
                      <>
                        <p className="leading-relaxed">
                          Mintlayer&apos;s <span className="font-mono text-slate-200">wallet-rpc-daemon</span>{' '}
                          only supports account-wide pause/resume (<span className="font-mono text-slate-200">staking_stop</span>{' '}
                          on Account 0) — individual pools cannot be paused separately.
                        </p>
                        <div className="space-y-1 rounded-lg border border-sky-500/30 bg-sky-950/25 px-3 py-2 text-[11px] text-sky-100">
                          <div>
                            <strong className="text-white">Affects:</strong> All{' '}
                            <span className="font-mono text-white">
                              {fleetTargetCount} active {fleetPoolWord}
                            </span>{' '}
                            on Account 0 simultaneously.
                          </div>
                          <div>
                            <strong className="text-white">No lockup / 0 ML fee:</strong> Zero unbonding
                            penalty, and Autopilot will stay paused until you click{' '}
                            <strong className="text-sky-200">Resume Fleet</strong>.
                          </div>
                        </div>
                      </>
                    ) : (
                      <p className="leading-relaxed">
                        Executes account-wide <span className="font-mono text-slate-200">staking_start</span>{' '}
                        on Account 0 via local <span className="font-mono text-slate-200">wallet-rpc-daemon</span>,
                        resuming block signing across all{' '}
                        <strong className="text-white">
                          {fleetTargetCount} paused {fleetPoolWord}
                        </strong>{' '}
                        at once.
                      </p>
                    )}
                    {liveActionStaleNotice && (
                      <div
                        role="status"
                        className="rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200"
                      >
                        {liveActionStaleNotice}
                      </div>
                    )}
                  </div>
                </div>
                <div className="mt-5 flex justify-end gap-2.5">
                  <button
                    type="button"
                    autoFocus
                    disabled={liveActionBusy}
                    onClick={() => {
                      if (!liveActionSubmittingRef.current) setConfirmLivePoolAction(null);
                    }}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={liveActionBusy || Boolean(liveActionStaleNotice)}
                    onClick={async () => {
                      if (liveActionSubmittingRef.current || liveActionStaleNotice) return;
                      const target = confirmLivePoolAction;
                      if (target.scope === 'fleet') {
                        const ran = await runFleetStakingActionLocked(target.action);
                        if (ran) setConfirmLivePoolAction(null);
                      } else {
                        liveActionSubmittingRef.current = true;
                        try {
                          await runPoolActionLocked(target.pool.id, target.action);
                        } finally {
                          liveActionSubmittingRef.current = false;
                        }
                        setConfirmLivePoolAction(null);
                      }
                    }}
                    className={`rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 ${
                      confirmLivePoolAction.scope === 'fleet' &&
                      confirmLivePoolAction.action === 'pause_maintenance'
                        ? 'bg-sky-600 hover:bg-sky-500'
                        : 'bg-emerald-600 hover:bg-emerald-500'
                    }`}
                  >
                    {liveActionBusy
                      ? 'Working…'
                      : confirmLivePoolAction.scope === 'pool'
                        ? 'Confirm Harvest'
                        : confirmLivePoolAction.action === 'pause_maintenance'
                          ? fleetTargetCount > 1
                            ? `Pause All ${fleetTargetCount} Pools`
                            : 'Pause Fleet'
                          : fleetTargetCount > 1
                            ? `Resume All ${fleetTargetCount} Pools`
                            : 'Resume Fleet'}
                  </button>
                </div>
              </>
            )}
          </NativeModalDialog>
        );
      })()}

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
                  {getPoolSelfDelegationTotalMl(decommTarget) > 0 && (
                    <p className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
                      Self-delegation (
                      <span className="font-mono text-white">
                        {getPoolSelfDelegationTotalMl(decommTarget).toLocaleString(undefined, {
                          maximumFractionDigits: 4,
                        })}{' '}
                        ML
                      </span>
                      ) will automatically sweep to your Main Wallet via{' '}
                      <span className="font-mono">staking_sweep_delegation</span> once decommission
                      confirms (with automatic retry and a manual Sweep button on the pool card if your
                      hot wallet is locked).
                    </p>
                  )}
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

      <DeployMainnetPoolConfirmModal
        open={deployPoolModalOpen}
        breakdown={manualBreakdown}
        comparison={launchVsManual}
        isAutoGrowActive={
          rs.mode === 'hold_and_accumulate' ||
          (rs.mode === 'auto_fill_pools' && rs.autoFillPhase === 'accumulating_next_pool')
        }
        nextPoolNumber={rs.nextPoolNumber}
        busy={deployingPool}
        errorMessage={deployPoolError}
        onCancel={() => {
          setDeployPoolModalOpen(false);
          setDeployPoolError(null);
        }}
        onConfirm={() => void handleConfirmDeployMainnetPool()}
      />

      <AutoFillModeConfirmModal
        open={confirmAutoFillModalOpen}
        targetSaturationPct={rs.autoFillTargetSaturationPct}
        targetCapMl={rs.autoFillTargetCapMl}
        poolSelection={rs.autoFillPoolSelection}
        selectedPoolLabel={
          rs.autoFillTargetPoolId
            ? state.pools.find(
                (p) => p.id === rs.autoFillTargetPoolId || p.poolAddress === rs.autoFillTargetPoolId
              )?.label ?? null
            : null
        }
        harvestThresholdMl={rs.harvestThresholdMl}
        minBatchMl={rs.autoFillMinBatchMl}
        customLaunchThresholdMl={rs.customLaunchThresholdMl}
        launchBehavior={rs.launchBehavior}
        confirmedSpendableMl={state.liveDaemonWallet.confirmedSpendableMl}
        activePoolCount={
          state.pools.filter(
            (p) => p.state !== 'SWEPT_COMPLETE' && p.state !== 'UNBONDING_LOCK'
          ).length
        }
        autoFillPhase={rs.autoFillPhase}
        activeTargetPoolLabel={rs.autoFillActivePoolLabel}
        remainingToTargetMl={rs.autoFillRemainingToTargetMl}
        reservedPendingSelfDelegationMl={state.pools.reduce(
          (sum, p) =>
            p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0
              ? sum + (p.pendingSelfDelegationTargetMl ?? 0)
              : sum,
          0
        )}
        autopilotEnabled={state.autopilotEnabled}
        busy={strategyBusy}
        errorMessage={autoFillModeError}
        onCancel={() => {
          setConfirmAutoFillModalOpen(false);
          setAutoFillModeError(null);
        }}
        onConfirm={() => void confirmMainnetAutoFillMode()}
      />

      <AutoLaunchConfirmModal
        open={confirmAutoLaunchModalOpen}
        mode={rs.mode}
        customLaunchThresholdMl={rs.customLaunchThresholdMl}
        launchSelfDelegationMl={rs.launchSelfDelegationMl}
        targetSaturationPct={rs.autoFillTargetSaturationPct}
        targetCapMl={rs.autoFillTargetCapMl}
        activePoolCount={activePools.length}
        maxPoolCap={rs.maxPoolCap}
        confirmedSpendableMl={state.liveDaemonWallet.confirmedSpendableMl}
        coldDecommissionAddress={state.vault.coldDecommissionAddress}
        autopilotEnabled={state.autopilotEnabled}
        timeoutCooldownRemainingSec={rs.autoLaunchTimeoutCooldownRemainingSec}
        busy={strategyBusy}
        errorMessage={autoLaunchError}
        onCancel={() => {
          setConfirmAutoLaunchModalOpen(false);
          setAutoLaunchError(null);
        }}
        onConfirm={() => void confirmMainnetAutoLaunch()}
      />

      <AutoTrimConfirmModal
        open={confirmAutoTrimModalOpen}
        targetSaturationPct={rs.autoFillTargetSaturationPct}
        targetCapMl={computeAutoFillCapMlClient(rs.autoFillTargetSaturationPct)}
        autoTrimThresholdMl={rs.autoTrimThresholdMl}
        stagingWalletAddress={
          state.liveDaemonWallet.primaryDepositAddress ||
          state.liveDaemonWallet.delegationOwnerAddress ||
          ''
        }
        autopilotEnabled={state.autopilotEnabled}
        busy={strategyBusy}
        errorMessage={autoTrimError}
        onCancel={() => {
          setConfirmAutoTrimModalOpen(false);
          setAutoTrimError(null);
        }}
        onConfirm={() => void confirmMainnetAutoTrim()}
      />

      {(() => {
        const topUpPool = topUpTargetPoolId
          ? state.pools.find((p) => p.id === topUpTargetPoolId) ?? null
          : null;
        const reservedForOtherPendingStakesMl = topUpPool
          ? state.pools.reduce(
              (sum, p) =>
                p.id !== topUpPool.id &&
                p.state !== 'SWEPT_COMPLETE' &&
                (p.pendingSelfDelegationTargetMl ?? 0) > 0
                  ? sum + (p.pendingSelfDelegationTargetMl ?? 0)
                  : sum,
              0
            )
          : 0;
        const lw = state.liveDaemonWallet;
        const walletReady = lw.daemonReachable && lw.walletOpen && !lw.walletLocked;
        const walletNotReadyReason = !lw.daemonReachable
          ? 'Local wallet-rpc-daemon is offline — start Mintlayer Core before staking.'
          : !lw.walletOpen
            ? 'No hot staking wallet is open — open or create your hot wallet in Wallets & Custody.'
            : lw.walletLocked
              ? 'Hot staking wallet is locked — unlock wallet-rpc-daemon in Wallets & Custody before staking.'
              : null;
        return (
          <TopUpSelfDelegationModal
            open={Boolean(topUpPool)}
            pool={topUpPool}
            confirmedSpendableMl={lw.confirmedSpendableMl}
            reservedForOtherPendingStakesMl={reservedForOtherPendingStakesMl}
            mlUsdPrice={price}
            walletReady={walletReady}
            walletNotReadyReason={walletNotReadyReason}
            busy={topUpBusy}
            errorMessage={topUpError}
            onCancel={() => {
              setTopUpTargetPoolId(null);
              setTopUpError(null);
            }}
            onConfirm={(amtMl) => void handleConfirmTopUpSelfDelegation(amtMl)}
          />
        );
      })()}

      {(() => {
        const unstakePool = unstakeTargetPoolId
          ? state.pools.find((p) => p.id === unstakeTargetPoolId) ?? null
          : null;
        const lw = state.liveDaemonWallet;
        const walletReady = lw.daemonReachable && lw.walletOpen && !lw.walletLocked;
        const walletNotReadyReason = !lw.daemonReachable
          ? 'Local wallet-rpc-daemon is offline — start Mintlayer Core before unstaking.'
          : !lw.walletOpen
            ? 'No hot staking wallet is open — open or create your hot wallet in Wallets & Custody.'
            : lw.walletLocked
              ? 'Hot staking wallet is locked — unlock wallet-rpc-daemon in Wallets & Custody before unstaking.'
              : null;
        return (
          <UnstakeSelfDelegationModal
            open={Boolean(unstakePool)}
            pool={unstakePool}
            mainWalletAddress={state.vault.mainWalletDepositAddress || ''}
            stagingWalletAddress={
              lw.primaryDepositAddress || lw.delegationOwnerAddress || ''
            }
            confirmedSpendableMl={lw.confirmedSpendableMl}
            mlUsdPrice={price}
            walletReady={walletReady}
            walletNotReadyReason={walletNotReadyReason}
            autoFillActiveWithAutopilot={
              rs.mode === 'auto_fill_pools' && state.autopilotEnabled
            }
            busy={unstakeBusy}
            errorMessage={unstakeError}
            onCancel={() => {
              setUnstakeTargetPoolId(null);
              setUnstakeError(null);
            }}
            onConfirm={(opts) => void handleConfirmUnstakeSelfDelegation(opts)}
          />
        );
      })()}
    </div>
  );
}
