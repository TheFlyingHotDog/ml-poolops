import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuditLogs } from '../src/components/AuditLogs.tsx';
import { CommandCenter } from '../src/components/CommandCenter.tsx';
import { WalletsVault } from '../src/components/WalletsVault.tsx';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import {
  computeAutoFillRedistributionFlow,
  isAutoFillStakeEvent,
  isStagingRedistributionHarvestEvent,
} from '../src/shared/autoFillFlow.ts';
import { encodeBech32m } from '../src/shared/bech32.ts';
import {
  ACTIVE_POOLS_COLLAPSE_STORAGE_KEY,
  formatSaturationPct,
  getEffectiveLockBlocksRemaining,
  getEffectivePoolUnbondingBlocksRemaining,
  hasImminentOverviewUnbonding,
  isRetiringOverviewPool,
  orderOverviewPools,
  OVERSAT_RULES_COLLAPSE_STORAGE_KEY,
  partitionOverviewPools,
  partitionOverviewUnbondingLocks,
  readCollapsibleSectionOpen,
  summarizeActivePoolsCollapsed,
  summarizeOversatRulesCollapsed,
  summarizePoolDelegationLocks,
  summarizePoolMaturityPopover,
  writeCollapsibleSectionOpen,
} from '../src/shared/collapsibleSections.ts';
import { TopSummaryRibbon } from '../src/components/TopSummaryRibbon.tsx';
import type {
  OrchestratorState,
  StakingPool,
  UnbondingMaturityLock,
} from '../src/shared/types.ts';

function makeMainnetAddr(hrp: 'mtc' | 'mpool' | 'mdelg', fillByte: number): string {
  if (hrp === 'mtc') {
    const payload = new Uint8Array(21);
    payload[0] = 0x01;
    payload.fill(fillByte, 1);
    return encodeBech32m('mtc', payload);
  }
  return encodeBech32m(hrp, new Uint8Array(32).fill(fillByte));
}

function makePool(overrides: Partial<StakingPool> = {}): StakingPool {
  return {
    id: 'pool-1',
    poolAddress: makeMainnetAddr('mpool', 0x11),
    label: 'Pool #1',
    state: 'STAKING_ACTIVE',
    pledgeMl: 40_000,
    compoundedPledgeRewardsMl: 250,
    externalDelegatedMl: 0,
    totalStakeMl: 540_000,
    effectiveBalanceMl: 540_000,
    saturationPct: 90,
    yieldDilutionPct: 0,
    costPerBlockMl: 5,
    marginRatioPct: 5,
    coldDecommissionAddress: makeMainnetAddr('mtc', 0xaa),
    selfDelegation: {
      enabled: true,
      delegationId: makeMainnetAddr('mdelg', 0x21),
      stakedMl: 500_000,
      pendingRewardsMl: 120.5,
      totalHarvestedMl: 430,
      lastHarvestAt: null,
    },
    oversaturationThresholdPct: 105,
    holdPolicy: { type: 'days', days: 7 },
    holdRemainingSeconds: null,
    unbondingBlocksRemaining: 0,
    unbondingTotalBlocks: 7200,
    blocksSigned: 12,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastUpdatedAt: '2026-12-28T00:00:00.000Z',
    ...overrides,
  };
}

function renderCommandCenter(
  state: OrchestratorState,
  opts: {
    advancedMode?: boolean;
    initialAutoFillFlowOpen?: boolean;
  } = {}
): string {
  const noopAsync = async () => {};
  return renderToStaticMarkup(
    React.createElement(CommandCenter, {
      state,
      advancedMode: opts.advancedMode ?? false,
      initialAutoFillFlowOpen: opts.initialAutoFillFlowOpen,
      onUpdateRewardStrategy: noopAsync,
      onLaunchReadyPool: noopAsync,
      onCreateMainnetPoolConfirmed: noopAsync,
      onRefreshLiveMlPrice: noopAsync,
      onRefreshIndexer: noopAsync,
      onUpdateGlobalConfig: noopAsync,
      onApplyOptimalPreset: noopAsync,
      onApplyFairMarketPreset: noopAsync,
      onUpdatePoolPolicy: noopAsync,
      onPoolAction: noopAsync,
      onTopUpPoolSelfDelegation: async () => ({ ok: true }),
      onUnstakePoolSelfDelegation: async () => ({ ok: true }),
      onInstallCore: noopAsync,
      onStartCore: noopAsync,
      onStopCore: noopAsync,
      onRestartCore: noopAsync,
      onNavigateTab: () => {},
      onOpenGuide: () => {},
    })
  );
}

function run(): void {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-collapsible-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'user-data');

    // -------------------------------------------------------------------------
    // 1. Storage key constants & SSR / error-resilient persistence helpers
    // -------------------------------------------------------------------------
    assert.equal(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, 'ml-poolops:section:active-pools-open');
    assert.equal(OVERSAT_RULES_COLLAPSE_STORAGE_KEY, 'ml-poolops:section:oversat-rules-open');

    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, true, null), true);
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, false, null), false);
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY), true);

    const store = new Map<string, string>();
    const mockStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: (k) => (store.has(k) ? store.get(k)! : null),
      setItem: (k, v) => {
        store.set(k, v);
      },
    };

    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, true, mockStorage), true);

    writeCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, false, mockStorage);
    assert.equal(store.get(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY), 'false');
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, true, mockStorage), false);

    writeCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, true, mockStorage);
    assert.equal(store.get(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY), 'true');
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, false, mockStorage), true);

    store.set(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, 'maybe');
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, true, mockStorage), true);
    store.set(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, '');
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, false, mockStorage), false);

    const throwingStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    assert.equal(readCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, true, throwingStorage), true);
    assert.doesNotThrow(() =>
      writeCollapsibleSectionOpen(ACTIVE_POOLS_COLLAPSE_STORAGE_KEY, false, throwingStorage)
    );

    // -------------------------------------------------------------------------
    // 2. Pure summary helpers
    // -------------------------------------------------------------------------
    const emptySummary = summarizeActivePoolsCollapsed([]);
    assert.equal(emptySummary.totalPools, 0);
    assert.equal(emptySummary.stakingCount, 0);
    assert.equal(emptySummary.totalPledgeMl, 0);
    assert.equal(emptySummary.totalSelfDelegationMl, 0);
    assert.equal(emptySummary.totalStakeMl, 0);
    assert.equal(emptySummary.totalEarnedMl, 0);
    assert.equal(emptySummary.maxSaturationPct, 0);

    // Saturation formatter avoids 99.99% vs 100.01% collision at 100.0%
    assert.equal(formatSaturationPct(99.99), '99.99%');
    assert.equal(formatSaturationPct(99.95), '99.95%');
    assert.equal(formatSaturationPct(99.94), '99.9%');
    assert.equal(formatSaturationPct(100), '100.0%');
    assert.equal(formatSaturationPct(100.01), '100.01%');
    assert.equal(formatSaturationPct(100.03), '100.03%');
    assert.equal(formatSaturationPct(100.05), '100.05%');
    assert.equal(formatSaturationPct(100.06), '100.1%');
    assert.equal(formatSaturationPct(99.999), '99.99%');
    assert.equal(formatSaturationPct(100.001), '100.01%');
    assert.equal(formatSaturationPct(112.3), '112.3%');
    assert.equal(formatSaturationPct(0), '0.0%');
    assert.equal(formatSaturationPct(Number.NaN), '0.0%');

    const mixedPools: StakingPool[] = [
      makePool({
        id: 'p-active',
        label: 'Pool #1',
        poolAddress: makeMainnetAddr('mpool', 0x31),
        state: 'STAKING_ACTIVE',
        pledgeMl: 40_000,
        compoundedPledgeRewardsMl: 200,
        externalDelegatedMl: 1_000,
        totalStakeMl: 531_250,
        saturationPct: 88.5,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x41),
          stakedMl: 490_000,
          pendingRewardsMl: 50,
          totalHarvestedMl: 300,
          lastHarvestAt: null,
        },
      }),
      makePool({
        id: 'p-hold',
        label: 'Pool #2',
        poolAddress: makeMainnetAddr('mpool', 0x32),
        state: 'OVERSATURATED_HOLD',
        pledgeMl: 40_000,
        compoundedPledgeRewardsMl: 100,
        totalStakeMl: 40_100,
        saturationPct: 112.3,
        yieldDilutionPct: 10.9,
        holdRemainingSeconds: 3600 * 24 * 5,
        selfDelegation: {
          enabled: false,
          delegationId: null,
          stakedMl: 50_000,
          pendingRewardsMl: 0,
          totalHarvestedMl: 20,
          lastHarvestAt: null,
        },
      }),
      makePool({
        id: 'p-paused',
        label: 'Pool #3',
        poolAddress: makeMainnetAddr('mpool', 0x33),
        state: 'PAUSED_MAINTENANCE',
        pledgeMl: 40_000,
        compoundedPledgeRewardsMl: 0,
        totalStakeMl: 50_005,
        saturationPct: Number.NaN,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x43),
          stakedMl: 10_000,
          pendingRewardsMl: 5,
          totalHarvestedMl: 15,
          lastHarvestAt: null,
        },
      }),
      makePool({
        id: 'p-cold',
        label: 'Pool #4',
        poolAddress: makeMainnetAddr('mpool', 0x34),
        state: 'DECOMMISSIONING',
        pledgeMl: 40_000,
        compoundedPledgeRewardsMl: 0,
        totalStakeMl: 40_000,
        saturationPct: 70,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x44),
          stakedMl: 0,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
      }),
      makePool({
        id: 'p-unbond-unswept',
        label: 'Pool #5',
        poolAddress: makeMainnetAddr('mpool', 0x35),
        state: 'UNBONDING_LOCK',
        pledgeMl: 40_000,
        compoundedPledgeRewardsMl: 50,
        totalStakeMl: 52_625,
        saturationPct: 150,
        unbondingBlocksRemaining: 3_600,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x45),
          stakedMl: 12_000,
          pendingRewardsMl: 575,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
      }),
      makePool({
        id: 'p-swept',
        label: 'Pool #6 (Swept)',
        poolAddress: makeMainnetAddr('mpool', 0x36),
        state: 'SWEPT_COMPLETE',
        pledgeMl: 40_000, // historical pledge must NOT be counted as active stake
        compoundedPledgeRewardsMl: 80,
        totalStakeMl: 40_080, // historical totalStakeMl must NOT be counted as active stake
        saturationPct: 0,
        unbondingBlocksRemaining: 0,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x46),
          stakedMl: 0,
          pendingRewardsMl: 0,
          totalHarvestedMl: 20,
          lastHarvestAt: null,
        },
      }),
    ];

    const fleetSummary = summarizeActivePoolsCollapsed(mixedPools);
    assert.equal(fleetSummary.totalPools, 6);
    assert.equal(fleetSummary.stakingCount, 1);
    assert.equal(fleetSummary.oversaturatedHoldCount, 1);
    assert.equal(fleetSummary.pausedCount, 1);
    assert.equal(fleetSummary.awaitingColdSignCount, 1);
    assert.equal(fleetSummary.unbondingCount, 1);
    assert.equal(fleetSummary.sweptCount, 1);
    assert.equal(fleetSummary.unsweptSelfDelegationCount, 1);
    // Active pledge excludes SWEPT_COMPLETE (5 * 40,000 = 200,000, not 240,000)
    assert.equal(fleetSummary.totalPledgeMl, 200_000);
    assert.equal(fleetSummary.totalSelfDelegationMl, 512_000);
    // Active totalStakeMl includes compounded, pending, and external stake while excluding SWEPT_COMPLETE
    assert.equal(fleetSummary.totalStakeMl, 713_980);
    // Lifetime earned includes SWEPT_COMPLETE (1,315 + 80 + 20 = 1,415)
    assert.equal(fleetSummary.totalEarnedMl, 1_415);
    assert.equal(fleetSummary.maxSaturationPct, 112.3);

    const daysPolicy = summarizeOversatRulesCollapsed(mixedPools, 105, 'days', 7);
    assert.equal(daysPolicy.poolCount, 6);
    assert.equal(daysPolicy.inHoldCount, 1);
    assert.equal(daysPolicy.globalPolicyLabel, '105% · 7d');

    const indefPolicy = summarizeOversatRulesCollapsed(mixedPools, 110, 'indefinite', 14);
    assert.equal(indefPolicy.globalPolicyLabel, '110% · Indefinite');

    // -------------------------------------------------------------------------
    // 3. CommandCenter SSR verification: confined scrollable windows (non-collapsible)
    // -------------------------------------------------------------------------
    const engine = new OrchestratorEngine();
    let baseState: OrchestratorState;
    try {
      baseState = structuredClone(engine.getState());
    } finally {
      engine.dispose();
    }
    baseState.globalConfig.defaultOversaturationThresholdPct = 105;
    baseState.globalConfig.defaultHoldPolicy = { type: 'days', days: 7 };
    baseState.rewardStrategy.effectiveMlUsdPrice = 0.05;
    baseState.pools = [
      mixedPools[0],
      mixedPools[1],
      mixedPools[4],
      mixedPools[5],
    ];

    const expandedHtml = renderCommandCenter(baseState, { advancedMode: true });
    assert.equal(
      expandedHtml.includes('aria-controls="active-staking-pools-panel"'),
      false,
      'Active Staking Pools must NOT render a collapsible disclosure toggle button'
    );
    assert.equal(
      expandedHtml.includes('aria-controls="oversaturation-hold-rules-panel"'),
      false,
      'Oversaturation Hold Rules must NOT render a collapsible disclosure toggle button'
    );
    assert.ok(
      expandedHtml.includes('id="active-staking-pools-window"') &&
        expandedHtml.includes('data-scroll-window="active-pools"') &&
        expandedHtml.includes('ml-scroll-window ml-scroll-window--hints max-h-[480px] overflow-y-auto') &&
        expandedHtml.includes('role="region"') &&
        expandedHtml.includes('aria-label="Active Staking Pools"') &&
        expandedHtml.includes('tabIndex="0"'.toLowerCase()),
      'Active Staking Pools must render inside a keyboard-focusable bounded scrollable window'
    );
    assert.ok(
      expandedHtml.includes('id="oversaturation-pools-window"') &&
        expandedHtml.includes('aria-label="Per-Pool Oversaturation Hold Rules"') &&
        expandedHtml.includes('max-h-64 overflow-y-auto'),
      'Oversaturation Hold Rules per-pool list must render inside a bounded scrollable window'
    );
    assert.ok(
      expandedHtml.includes('id="recent-activity-feed-window"') &&
        expandedHtml.includes('aria-label="Recent Activity Feed"') &&
        expandedHtml.includes('max-h-72 overflow-y-auto'),
      'Recent Activity Feed must render always-visible inside a bounded scrollable window'
    );
    assert.equal(
      /<button[^>]*>(?:(?!<\/button>)[\s\S])*Recent Activity Feed/.test(expandedHtml),
      false,
      'Recent Activity Feed heading must NOT be wrapped in a collapsible toggle button'
    );
    assert.ok(
      expandedHtml.includes('md:grid-cols-2 xl:grid-cols-3'),
      'Active Staking Pools grid must use compact responsive 2/3-column grid'
    );
    assert.ok(
      expandedHtml.includes('<header class="flex flex-wrap') && expandedHtml.includes('<footer'),
      'Compact pool cards must use wrapping semantic <header> and <footer> so long statuses never crush pool labels'
    );
    assert.equal(
      expandedHtml.includes('aria-valuenow="112"'),
      false,
      'Oversaturated saturation progressbar must clamp aria-valuenow to aria-valuemax (100)'
    );
    assert.ok(
      expandedHtml.includes('aria-valuetext="112.3%"'),
      'Oversaturated saturation progressbar must expose exact percentage in aria-valuetext'
    );
    assert.ok(
      expandedHtml.includes('aria-label="Top Up Self-Delegation for Pool #1"'),
      'Compact card must preserve Top Up Self-Delegation ARIA label'
    );
    assert.ok(
      expandedHtml.includes('aria-label="Unstake Self-Delegation for Pool #1"'),
      'Compact card must preserve Unstake Self-Delegation ARIA label'
    );
    assert.ok(
      expandedHtml.includes('aria-label="Sweep Self-Delegation for Pool #5"'),
      'Compact card must preserve Sweep Self-Delegation ARIA label'
    );
    assert.ok(
      expandedHtml.includes('role="progressbar"') && expandedHtml.includes('112.3%'),
      'Compact card must render saturation progressbar and full saturation metric'
    );
    assert.ok(
      expandedHtml.includes('Blocks signed') && expandedHtml.includes('12 blocks'),
      'Compact pool card must render pool.blocksSigned'
    );
    assert.ok(
      expandedHtml.includes('aria-describedby="fleet-staking-btn-desc"') &&
        expandedHtml.includes('>Pause Fleet<'),
      'Active Staking Pools header must render a single fleet-level Pause Fleet button'
    );
    assert.equal(
      (expandedHtml.match(/aria-describedby="fleet-staking-btn-desc"/g) ?? []).length,
      1,
      'Pause Fleet button must appear exactly once at the fleet header level, never duplicated per pool card'
    );
    assert.equal(
      /aria-label="(?:Pause|Resume) Pool #/.test(expandedHtml),
      false,
      'Individual pool cards must NOT render per-pool Pause/Resume buttons'
    );
    assert.equal(
      expandedHtml.includes('>Pause<') || expandedHtml.includes('>Resume<'),
      false,
      'Individual pool cards must not show ambiguous bare Pause/Resume labels'
    );
    assert.ok(
      expandedHtml.includes('Apply Policy to All Pools') &&
        expandedHtml.includes('1 in hold'),
      'Oversaturation Hold Rules must always render Apply Policy to All Pools button and hold count pill in Advanced view'
    );

    // -------------------------------------------------------------------------
    // 4. CommandCenter SSR: Fleet states (retiring pills, empty, paused, retiring-only)
    // -------------------------------------------------------------------------
    const ribbonHtml = renderToStaticMarkup(
      React.createElement(TopSummaryRibbon, {
        state: baseState,
        onNavigateTab: () => {},
      })
    );
    assert.ok(
      ribbonHtml.includes('623,975 ML') &&
        Math.round(summarizeActivePoolsCollapsed(baseState.pools).totalStakeMl) === 623_975,
      'Active fleet stake summary helper must match TopSummaryRibbon Total Staked (excluding SWEPT_COMPLETE)'
    );
    assert.equal(
      (expandedHtml.match(/>1 unbonding</g) ?? []).length,
      1,
      'Pools header must display "1 unbonding" pill once'
    );
    assert.equal(
      (expandedHtml.match(/>1 swept</g) ?? []).length,
      1,
      'Pools header must display "1 swept" pill once'
    );
    assert.equal(
      expandedHtml.includes('Unbonding &amp; Unstaking Countdowns'),
      false,
      'Duplicate bottom Unbonding & Unstaking Countdowns section must NOT render on Overview when 0 orphan locks exist'
    );
    assert.equal(
      expandedHtml.includes('id="orphan-unbonding-locks-strip"'),
      false,
      'Orphan unbonding fallback strip must NOT render when 0 orphan locks exist'
    );

    const emptyState = structuredClone(baseState);
    emptyState.pools = [];
    const emptyHtml = renderCommandCenter(emptyState, { advancedMode: false });
    assert.ok(
      emptyHtml.includes('No Live Mainnet staking pools deployed yet.'),
      'Empty fleet must show clear deployment placeholder'
    );
    assert.equal(
      emptyHtml.includes('id="active-staking-pools-window"'),
      false,
      'Empty fleet must not render an empty scrollable pools window'
    );
    assert.equal(
      emptyHtml.includes('>Pause Fleet<') || emptyHtml.includes('>Resume Fleet<'),
      false,
      'Empty fleet must hide fleet Pause/Resume control'
    );

    // Fleet-paused state: header switches to Resume Fleet, status banner is pinned above scroll window,
    // and paused pool cards explicitly state "Fleet Paused (No Lockup)".
    const pausedFleetState = structuredClone(baseState);
    pausedFleetState.liveDaemonWallet.stakingStatus = 'paused';
    pausedFleetState.pools = [
      makePool({ id: 'p-paused-1', label: 'Pool #1', state: 'PAUSED_MAINTENANCE' }),
      makePool({ id: 'p-paused-2', label: 'Pool #2', state: 'PAUSED_MAINTENANCE' }),
    ];
    const pausedExpandedHtml = renderCommandCenter(pausedFleetState, { advancedMode: false });
    assert.equal(
      (pausedExpandedHtml.match(/aria-describedby="fleet-staking-btn-desc"/g) ?? []).length,
      1,
      'Paused fleet header must render exactly one Resume Fleet button'
    );
    assert.ok(
      pausedExpandedHtml.includes('>Resume Fleet</span></button>'),
      'Paused fleet header button must be labeled Resume Fleet'
    );
    assert.ok(
      pausedExpandedHtml.includes('Fleet Staking Paused (Account 0 · 2 pools · Zero Lockup):'),
      'Paused fleet must display prominent Account 0 Fleet Staking Paused status banner'
    );
    assert.ok(
      pausedExpandedHtml.includes('Fleet Paused (No Lockup)'),
      'Paused pool cards must label their state as Fleet Paused (No Lockup)'
    );
    assert.equal(
      /aria-label="(?:Pause|Resume) Pool #/.test(pausedExpandedHtml),
      false,
      'Paused pool cards must not render per-pool Resume buttons'
    );

    // Unbonding/swept-only fleet hides fleet Pause/Resume control and renders retiring-only status cleanly
    const unbondingOnlyState = structuredClone(baseState);
    unbondingOnlyState.pools = [mixedPools[4], mixedPools[5]];
    const unbondingOnlyHtml = renderCommandCenter(unbondingOnlyState, { advancedMode: false });
    assert.equal(
      unbondingOnlyHtml.includes('>Pause Fleet<') || unbondingOnlyHtml.includes('>Resume Fleet<'),
      false,
      'Unbonding/swept-only fleet must hide fleet Pause/Resume control'
    );
    assert.equal(
      unbondingOnlyHtml.includes('No Live Mainnet staking pools deployed yet.'),
      false,
      'Retiring-only fleet must NOT show the empty-fleet deployment placeholder'
    );
    assert.ok(
      unbondingOnlyHtml.includes('id="active-staking-pools-window"') &&
        unbondingOnlyHtml.includes('id="staking-pools-grid"') &&
        unbondingOnlyHtml.includes('>Pool #5<') &&
        unbondingOnlyHtml.includes('>Pool #6 (Swept)<') &&
        unbondingOnlyHtml.includes('1 unbonding') &&
        unbondingOnlyHtml.includes('1 swept') &&
        !unbondingOnlyHtml.includes('id="retiring-staking-pools-section"'),
      'Retiring-only fleet must render directly inside the bounded scrollable unified staking-pools-grid with header status pills'
    );

    // -------------------------------------------------------------------------
    // 4b. Partitioning Operating vs. Retiring pools + Compact Delegation Lock Popover
    // -------------------------------------------------------------------------
    const emptyPartition = partitionOverviewPools([]);
    assert.equal(emptyPartition.operatingPools.length, 0);
    assert.equal(emptyPartition.retiringPools.length, 0);
    assert.equal(emptyPartition.decommissioningCount, 0);
    assert.equal(emptyPartition.unbondingCount, 0);
    assert.equal(emptyPartition.sweptCount, 0);

    const extraUnbondPool = makePool({
      id: 'p-unbond-early',
      label: 'Pool #01',
      poolAddress: makeMainnetAddr('mpool', 0x39),
      state: 'UNBONDING_LOCK',
      unbondingBlocksRemaining: 2126,
    });
    const partitioned = partitionOverviewPools([
      mixedPools[5], // SWEPT_COMPLETE
      extraUnbondPool, // UNBONDING_LOCK (#01)
      mixedPools[0], // STAKING_ACTIVE (#1)
      mixedPools[3], // DECOMMISSIONING (#4)
      mixedPools[1], // OVERSATURATED_HOLD (#2)
      mixedPools[4], // UNBONDING_LOCK (#5)
      mixedPools[2], // PAUSED_MAINTENANCE (#3)
    ]);
    assert.deepEqual(
      partitioned.operatingPools.map((p) => p.id),
      ['p-active', 'p-hold', 'p-paused'],
      'Operating pools must preserve exact original numeric order'
    );
    assert.deepEqual(
      partitioned.retiringPools.map((p) => p.id),
      ['p-cold', 'p-unbond-early', 'p-unbond-unswept', 'p-swept'],
      'Retiring pools must order DECOMMISSIONING -> UNBONDING_LOCK -> SWEPT_COMPLETE while preserving order within each state'
    );
    assert.equal(partitioned.decommissioningCount, 1);
    assert.equal(partitioned.unbondingCount, 2);
    assert.equal(partitioned.sweptCount, 1);
    assert.equal(isRetiringOverviewPool(mixedPools[0]), false);
    assert.equal(isRetiringOverviewPool(mixedPools[3]), true);
    assert.equal(isRetiringOverviewPool(mixedPools[4]), true);
    assert.equal(isRetiringOverviewPool(mixedPools[5]), true);

    // summarizePoolDelegationLocks unit cases
    const emptyLockSummary = summarizePoolDelegationLocks([]);
    assert.equal(emptyLockSummary.count, 0);
    assert.equal(emptyLockSummary.nextLock, null);

    const makeLock = (overrides: Partial<UnbondingMaturityLock> = {}): UnbondingMaturityLock => ({
      id: 'lk-1',
      kind: 'delegation_unstake',
      status: 'UNBONDING_LOCK',
      poolId: mixedPools[0].poolAddress,
      poolLabel: 'Pool #1',
      delegationId: mixedPools[0].selfDelegation.delegationId,
      amountMl: 100.51,
      destinationAddress: makeMainnetAddr('mtc', 0xbb),
      txHash: 'aa'.repeat(32),
      startHeight: 800_000,
      totalBlocks: 7200,
      blocksRemaining: 2127,
      unlockHeight: 807_200,
      startedAt: '2026-12-28T00:00:00.000Z',
      maturedAt: null,
      pendingMempool: false,
      ...overrides,
    });

    const singleUnstakeSum = summarizePoolDelegationLocks([makeLock()]);
    assert.equal(singleUnstakeSum.count, 1);
    assert.equal(singleUnstakeSum.compactSummaryLabel, '100.51 ML unstaking');
    assert.equal(singleUnstakeSum.allPendingMempool, false);

    const singleHarvestSum = summarizePoolDelegationLocks([
      makeLock({ id: 'lk-h', kind: 'delegation_harvest', amountMl: 75 }),
    ]);
    assert.equal(singleHarvestSum.compactSummaryLabel, '75 ML harvest lock');

    const dustLockSum = summarizePoolDelegationLocks([
      makeLock({ id: 'lk-dust', amountMl: 0.004 }),
    ]);
    assert.equal(dustLockSum.compactAmountLabel, '0.004 ML');

    const multiLocksUnsorted = summarizePoolDelegationLocks([
      makeLock({ id: 'lk-mem', pendingMempool: true, blocksRemaining: 7200, amountMl: 50 }),
      makeLock({ id: 'lk-far', blocksRemaining: 5000, amountMl: 200 }),
      makeLock({ id: 'lk-near', blocksRemaining: 1200, amountMl: 150 }),
    ]);
    assert.equal(multiLocksUnsorted.count, 3);
    assert.equal(multiLocksUnsorted.totalAmountMl, 400);
    assert.equal(multiLocksUnsorted.nextLock?.id, 'lk-near');
    assert.equal(multiLocksUnsorted.compactSummaryLabel, '3 unstaking · 400 ML');

    const mixedKindLocks = summarizePoolDelegationLocks([
      makeLock({ id: 'lk-m1', kind: 'delegation_unstake', amountMl: 100 }),
      makeLock({ id: 'lk-m2', kind: 'delegation_harvest', amountMl: 25.5 }),
    ]);
    assert.equal(mixedKindLocks.compactSummaryLabel, '2 locks · 125.5 ML');

    const allMempoolLocks = summarizePoolDelegationLocks([
      makeLock({ id: 'lk-p1', pendingMempool: true, amountMl: 10 }),
      makeLock({ id: 'lk-p2', pendingMempool: true, amountMl: -5 }), // negative defensively clamped
    ]);
    assert.equal(allMempoolLocks.allPendingMempool, true);
    assert.equal(allMempoolLocks.totalAmountMl, 10);
    assert.equal(allMempoolLocks.maturedCount, 0);
    assert.equal(allMempoolLocks.allMatured, false);

    // BUG 11 parity: getEffectiveLockBlocksRemaining & summarizePoolDelegationLocks reconcile
    // stale blocksRemaining against unlockHeight - currentHeight and track partial vs full maturity
    const staleSoonestLock = makeLock({
      id: 'lk-stale-soonest',
      amountMl: 250.25,
      startHeight: 800_000,
      unlockHeight: 807_200,
      blocksRemaining: 7200, // stale! real remaining at height 806,700 is 500 blocks
    });
    const freshLaterLock = makeLock({
      id: 'lk-fresh-later',
      amountMl: 100,
      startHeight: 801_500,
      unlockHeight: 808_700,
      blocksRemaining: 2000,
    });
    assert.equal(getEffectiveLockBlocksRemaining(staleSoonestLock, 806_700), 500);
    assert.equal(
      getEffectiveLockBlocksRemaining(
        makeLock({ pendingMempool: true, unlockHeight: 800_100, blocksRemaining: 7200 }),
        806_700
      ),
      7200,
      'Pending mempool lock must never decrement from currentHeight'
    );
    const reconciledSum = summarizePoolDelegationLocks(
      [freshLaterLock, staleSoonestLock],
      806_700
    );
    assert.equal(
      reconciledSum.nextLock?.id,
      'lk-stale-soonest',
      'summarizePoolDelegationLocks must select the soonest lock reconciled against currentHeight'
    );
    assert.equal(reconciledSum.maturedCount, 0);
    assert.equal(reconciledSum.allMatured, false);

    const partialMaturedSum = summarizePoolDelegationLocks(
      [
        makeLock({ id: 'lk-mat', unlockHeight: 806_600, blocksRemaining: 100, amountMl: 50 }),
        makeLock({ id: 'lk-act', unlockHeight: 810_700, blocksRemaining: 4000, amountMl: 500 }),
      ],
      806_700
    );
    assert.equal(partialMaturedSum.maturedCount, 1);
    assert.equal(partialMaturedSum.allMatured, false);
    assert.equal(partialMaturedSum.nextLock?.id, 'lk-mat');

    const fullMaturedSum = summarizePoolDelegationLocks(
      [
        makeLock({ id: 'lk-mat-1', unlockHeight: 806_600, blocksRemaining: 0, amountMl: 50 }),
        makeLock({ id: 'lk-mat-2', unlockHeight: 806_700, blocksRemaining: 0, amountMl: 75 }),
      ],
      806_700
    );
    assert.equal(fullMaturedSum.maturedCount, 2);
    assert.equal(fullMaturedSum.allMatured, true);

    // 4c. Task 1 unit cases: orderOverviewPools, partitionOverviewUnbondingLocks,
    //     getEffectivePoolUnbondingBlocksRemaining, summarizePoolMaturityPopover & collapsed lock counts
    const orderedUnified = orderOverviewPools([
      mixedPools[5], // SWEPT_COMPLETE
      extraUnbondPool, // UNBONDING_LOCK (#01)
      mixedPools[0], // STAKING_ACTIVE (#1)
      mixedPools[3], // DECOMMISSIONING (#4)
      mixedPools[1], // OVERSATURATED_HOLD (#2)
      mixedPools[4], // UNBONDING_LOCK (#5)
      mixedPools[2], // PAUSED_MAINTENANCE (#3)
    ]);
    assert.deepEqual(
      orderedUnified.orderedPools.map((p) => p.id),
      ['p-active', 'p-hold', 'p-paused', 'p-cold', 'p-unbond-early', 'p-unbond-unswept', 'p-swept'],
      'orderOverviewPools must place operating pools first (numeric order), followed by DECOMMISSIONING -> UNBONDING_LOCK -> SWEPT_COMPLETE'
    );
    assert.equal(orderedUnified.operatingCount, 3);
    assert.equal(orderedUnified.decommissioningCount, 1);
    assert.equal(orderedUnified.unbondingCount, 2);
    assert.equal(orderedUnified.sweptCount, 1);

    // Strict 1:1 lock-to-pool attribution + orphan extraction (poolId takes precedence over delegationId)
    const sharedDelgId = makeMainnetAddr('mdelg', 0xee);
    const secondaryDelgId = makeMainnetAddr('mdelg', 0xef);
    const poolA = makePool({
      id: 'p-attr-a',
      poolAddress: makeMainnetAddr('mpool', 0xe1),
      allDelegationIds: [sharedDelgId, secondaryDelgId],
      selfDelegation: {
        enabled: true,
        delegationId: sharedDelgId,
        stakedMl: 1000,
        pendingRewardsMl: 0,
        totalHarvestedMl: 0,
        lastHarvestAt: null,
      },
    });
    const poolB = makePool({
      id: 'p-attr-b',
      poolAddress: makeMainnetAddr('mpool', 0xe2),
      selfDelegation: {
        enabled: true,
        delegationId: makeMainnetAddr('mdelg', 0xe2),
        stakedMl: 1000,
        pendingRewardsMl: 0,
        totalHarvestedMl: 0,
        lastHarvestAt: null,
      },
    });
    const lockByPoolBAddrWithPoolADelg = makeLock({
      id: 'lk-attr-poolb-wins',
      poolId: poolB.poolAddress.toUpperCase(), // case-insensitive poolId match -> must assign ONLY to poolB
      delegationId: sharedDelgId,
      amountMl: 200,
    });
    const lockByDelgFallback = makeLock({
      id: 'lk-attr-delg-fallback',
      poolId: '',
      delegationId: sharedDelgId.toUpperCase(), // falls back to poolA by delegationId
      amountMl: 150,
    });
    const lockBySecondaryDelgFallback = makeLock({
      id: 'lk-attr-secondary-delg',
      poolId: '',
      delegationId: secondaryDelgId.toUpperCase(), // falls back to poolA via pool.allDelegationIds
      amountMl: 95,
    });
    const orphanExtLock = makeLock({
      id: 'lk-attr-orphan',
      kind: 'pool_decommission',
      poolId: makeMainnetAddr('mpool', 0xfe),
      delegationId: null,
      amountMl: 40_000,
    });
    const lockPartition = partitionOverviewUnbondingLocks(
      [poolA, poolB],
      [lockByPoolBAddrWithPoolADelg, lockByDelgFallback, lockBySecondaryDelgFallback, orphanExtLock]
    );
    assert.deepEqual(
      (lockPartition.locksByPoolId[poolB.id] ?? []).map((l) => l.id),
      ['lk-attr-poolb-wins'],
      'poolId match must attribute lock exclusively to Pool B without duplicating onto Pool A'
    );
    assert.deepEqual(
      (lockPartition.locksByPoolId[poolA.id] ?? []).map((l) => l.id),
      ['lk-attr-delg-fallback', 'lk-attr-secondary-delg'],
      'delegationId fallback must match both selfDelegation.delegationId and pool.allDelegationIds'
    );
    assert.deepEqual(
      lockPartition.orphanLocks.map((l) => l.id),
      ['lk-attr-orphan'],
      'Unmatched external lock must route to orphanLocks'
    );

    // Reconciled imminent unbonding cadence check (Important #2): stale pool blocksRemaining reconciled via currentHeight
    assert.equal(
      hasImminentOverviewUnbonding(
        [
          makePool({
            id: 'p-imm-stale-high',
            state: 'UNBONDING_LOCK',
            unbondingStartHeight: 800_000,
            unbondingTotalBlocks: 7200,
            unbondingBlocksRemaining: 50, // stale > 30, real remaining = 15 <= 30
          }),
        ],
        [],
        807_185
      ),
      true,
      'hasImminentOverviewUnbonding must reconcile stale pool unbondingBlocksRemaining against activeChainHeight (15 <= 30 -> true)'
    );
    assert.equal(
      hasImminentOverviewUnbonding(
        [
          makePool({
            id: 'p-imm-stale-matured',
            state: 'UNBONDING_LOCK',
            unbondingStartHeight: 800_000,
            unbondingTotalBlocks: 7200,
            unbondingBlocksRemaining: 10, // stale in 1..30, real remaining = 0 (already matured)
          }),
        ],
        [],
        807_250
      ),
      false,
      'hasImminentOverviewUnbonding must return false when a pool is already matured at activeChainHeight (0 blocks left)'
    );

    // Pool unbonding height reconciliation
    assert.equal(
      getEffectivePoolUnbondingBlocksRemaining(
        { unbondingBlocksRemaining: 7000, unbondingTotalBlocks: 7200, unbondingStartHeight: 800_000 },
        805_516
      ),
      1684,
      'getEffectivePoolUnbondingBlocksRemaining must reconcile startHeight + totalBlocks - currentHeight over stale blocksRemaining'
    );
    assert.equal(
      getEffectivePoolUnbondingBlocksRemaining(
        { unbondingBlocksRemaining: 500, unbondingTotalBlocks: 7200, unbondingStartHeight: 800_000 },
        808_000
      ),
      0,
      'getEffectivePoolUnbondingBlocksRemaining must clamp matured pool to 0'
    );
    assert.equal(
      getEffectivePoolUnbondingBlocksRemaining(
        { unbondingBlocksRemaining: 1684, unbondingTotalBlocks: 7200, unbondingStartHeight: null },
        805_516
      ),
      1684,
      'getEffectivePoolUnbondingBlocksRemaining must fall back to unbondingBlocksRemaining when startHeight is null'
    );

    // Unified summarizePoolMaturityPopover unit cases
    const poolOnlyMat = summarizePoolMaturityPopover({
      poolUnbonding: {
        amountMl: 40_226,
        blocksRemaining: 1684,
        totalBlocks: 7200,
        startHeight: 756_819,
      },
      delegationLocks: [],
      currentHeight: 762_335,
    });
    assert.equal(poolOnlyMat.tone, 'rose');
    assert.equal(poolOnlyMat.totalCount, 1);
    assert.equal(poolOnlyMat.hasPoolUnbonding, true);
    assert.equal(poolOnlyMat.soonestSource, 'pool');
    assert.equal(poolOnlyMat.soonestBlocksRemaining, 1684);
    assert.equal(poolOnlyMat.compactSummaryLabel, 'Pool unbonding · 40,226 ML');

    const mixedPoolAndDelgSooner = summarizePoolMaturityPopover({
      poolUnbonding: {
        amountMl: 40_226,
        blocksRemaining: 1684,
        totalBlocks: 7200,
        startHeight: 800_000, // unlock 807,200 -> 1,684 left at 805,516
      },
      delegationLocks: [
        makeLock({
          id: 'lk-sooner',
          kind: 'delegation_unstake',
          amountMl: 100.51,
          startHeight: 798_816,
          unlockHeight: 806_016, // 500 left at 805,516
          blocksRemaining: 2000, // stale
        }),
      ],
      currentHeight: 805_516,
    });
    assert.equal(mixedPoolAndDelgSooner.tone, 'rose');
    assert.equal(mixedPoolAndDelgSooner.totalCount, 2);
    assert.equal(mixedPoolAndDelgSooner.compactSummaryLabel, 'Pool + 1 unstaking');
    assert.equal(mixedPoolAndDelgSooner.soonestSource, 'delegation');
    assert.equal(mixedPoolAndDelgSooner.soonestBlocksRemaining, 500);
    assert.equal(mixedPoolAndDelgSooner.maturedCount, 0);
    assert.equal(mixedPoolAndDelgSooner.allPendingMempool, false);

    const confirmedPoolWithPendingDelg = summarizePoolMaturityPopover({
      poolUnbonding: {
        amountMl: 40_000,
        blocksRemaining: 1684,
        totalBlocks: 7200,
        startHeight: 800_000,
      },
      delegationLocks: [
        makeLock({
          id: 'lk-mem-only',
          kind: 'delegation_harvest',
          pendingMempool: true,
          blocksRemaining: 7200,
          startHeight: null,
          unlockHeight: null,
        }),
      ],
      currentHeight: 805_516,
    });
    assert.equal(confirmedPoolWithPendingDelg.allPendingMempool, false);
    assert.equal(confirmedPoolWithPendingDelg.soonestSource, 'pool');
    assert.equal(confirmedPoolWithPendingDelg.compactSummaryLabel, 'Pool + 1 harvest lock');

    const maturedPoolWithActiveDelg = summarizePoolMaturityPopover({
      poolUnbonding: {
        amountMl: 40_000,
        blocksRemaining: 500, // stale! already unlocked at 807,200
        totalBlocks: 7200,
        startHeight: 800_000,
      },
      delegationLocks: [
        makeLock({
          id: 'lk-still-locked',
          kind: 'delegation_unstake',
          unlockHeight: 808_500,
          blocksRemaining: 1000,
        }),
        makeLock({
          id: 'lk-harv-locked',
          kind: 'delegation_harvest',
          unlockHeight: 809_000,
          blocksRemaining: 1500,
        }),
      ],
      currentHeight: 807_500,
    });
    assert.equal(maturedPoolWithActiveDelg.totalCount, 3);
    assert.equal(maturedPoolWithActiveDelg.maturedCount, 1);
    assert.equal(maturedPoolWithActiveDelg.allMatured, false);
    assert.equal(maturedPoolWithActiveDelg.compactSummaryLabel, 'Pool + 2 locks');

    const delgOnlyMat = summarizePoolMaturityPopover({
      poolUnbonding: null,
      delegationLocks: [makeLock({ id: 'lk-delg-only', amountMl: 100.51 })],
      currentHeight: 805_073,
    });
    assert.equal(delgOnlyMat.tone, 'amber');
    assert.equal(delgOnlyMat.hasPoolUnbonding, false);
    assert.equal(delgOnlyMat.compactSummaryLabel, '100.51 ML unstaking');
    assert.equal(delgOnlyMat.soonestSource, 'delegation');

    // Collapsed summary includes active delegation lock count while staying backward-compatible for 1-arg calls
    const collapsedNoLocksArg = summarizeActivePoolsCollapsed(mixedPools);
    assert.equal(collapsedNoLocksArg.activeDelegationLockCount, 0);
    const collapsedWithLocksArg = summarizeActivePoolsCollapsed(mixedPools, [
      makeLock({ id: 'lk-c1', status: 'UNBONDING_LOCK' }),
      makeLock({ id: 'lk-c2', status: 'MATURED' }),
      makeLock({ id: 'lk-c3', status: 'UNBONDING_LOCK' }),
    ]);
    assert.equal(collapsedWithLocksArg.activeDelegationLockCount, 2);

    // Mixed fleet SSR: single unified grid (`id="staking-pools-grid"`, `items-stretch`) orders
    // operating pools first, then retiring pools (`DECOMMISSIONING -> UNBONDING_LOCK -> SWEPT_COMPLETE`),
    // with zero separate retiring sub-section and zero duplicate bottom countdown panel.
    const unifiedGridIdx = expandedHtml.indexOf('id="staking-pools-grid"');
    assert.ok(unifiedGridIdx > 0, 'Expanded Overview must render the unified id="staking-pools-grid"');
    assert.equal(
      expandedHtml.includes('id="retiring-staking-pools-section"'),
      false,
      'Separate Decommissioning & Unbonding sub-section must NOT render in unified grid mode'
    );
    assert.equal(
      expandedHtml.includes('Unbonding &amp; Unstaking Countdowns'),
      false,
      'Duplicate bottom Unbonding & Unstaking Countdowns section must NOT render when 0 orphan locks exist'
    );
    assert.equal(
      expandedHtml.includes('Separated below live signing pools'),
      false,
      'Leaked layout-rationale copy must NEVER appear in the UI'
    );
    const p1Idx = expandedHtml.indexOf('>Pool #1<', unifiedGridIdx);
    const p2Idx = expandedHtml.indexOf('>Pool #2<', unifiedGridIdx);
    const p5Idx = expandedHtml.indexOf('>Pool #5<', unifiedGridIdx);
    const p6Idx = expandedHtml.indexOf('>Pool #6 (Swept)<', unifiedGridIdx);
    assert.ok(
      p1Idx > unifiedGridIdx && p2Idx > p1Idx && p5Idx > p2Idx && p6Idx > p5Idx,
      'Unified grid must render operating pools (#1, #2) before retiring pools (#5 UNBONDING_LOCK -> #6 SWEPT_COMPLETE)'
    );

    // Out-of-order 6-pool SSR check: operating pools first, then DECOMMISSIONING -> UNBONDING_LOCK -> SWEPT_COMPLETE
    const fullOrderState = structuredClone(baseState);
    fullOrderState.pools = [
      mixedPools[5], // SWEPT (#6)
      mixedPools[4], // UNBONDING (#5)
      mixedPools[0], // STAKING (#1)
      mixedPools[3], // DECOMMISSIONING (#4)
      mixedPools[1], // HOLD (#2)
      mixedPools[2], // PAUSED (#3)
    ];
    const fullOrderHtml = renderCommandCenter(fullOrderState, { advancedMode: false });
    const fullGridIdx = fullOrderHtml.indexOf('id="staking-pools-grid"');
    const o1 = fullOrderHtml.indexOf('>Pool #1<', fullGridIdx);
    const o2 = fullOrderHtml.indexOf('>Pool #2<', fullGridIdx);
    const o3 = fullOrderHtml.indexOf('>Pool #3<', fullGridIdx);
    const o4 = fullOrderHtml.indexOf('>Pool #4<', fullGridIdx);
    const o5 = fullOrderHtml.indexOf('>Pool #5<', fullGridIdx);
    const o6 = fullOrderHtml.indexOf('>Pool #6 (Swept)<', fullGridIdx);
    assert.ok(
      o1 > fullGridIdx && o2 > o1 && o3 > o2 && o4 > o3 && o5 > o4 && o6 > o5,
      'Unified grid must reorder mixed 6-pool fleet into operating (#1, #2, #3) followed by DECOMMISSIONING (#4) -> UNBONDING_LOCK (#5) -> SWEPT_COMPLETE (#6)'
    );
    assert.ok(
      expandedHtml.includes('items-stretch') &&
        expandedHtml.includes('Pool unbonding ·') &&
        expandedHtml.includes('pool-delg-popover--rose') &&
        expandedHtml.includes('Pool Unbonding Countdown') &&
        expandedHtml.includes('Unswept Self-Delegation Remaining'),
      'Unified grid must use items-stretch, collapse pool unbonding into a rose floating popover, and keep Unswept Self-Delegation Remaining actionable'
    );

    // All-operating fleet hides retiring status pills and orphan strip completely
    const operatingOnlyState = structuredClone(baseState);
    operatingOnlyState.pools = [mixedPools[0], mixedPools[1]];
    const operatingOnlyHtml = renderCommandCenter(operatingOnlyState, { advancedMode: false });
    assert.ok(operatingOnlyHtml.includes('id="staking-pools-grid"'));
    assert.equal(
      operatingOnlyHtml.includes('id="retiring-staking-pools-section"'),
      false,
      'Retiring sub-section must NOT render for all-operating fleets'
    );
    assert.equal(
      operatingOnlyHtml.includes('id="orphan-unbonding-locks-strip"'),
      false,
      'Orphan strip must NOT render when 0 orphan locks exist'
    );

    // Swept-only fleet renders directly inside unified grid with swept header pill
    const sweptOnlyState = structuredClone(baseState);
    sweptOnlyState.pools = [mixedPools[5]];
    const sweptOnlyHtml = renderCommandCenter(sweptOnlyState, { advancedMode: false });
    assert.ok(
      sweptOnlyHtml.includes('id="staking-pools-grid"') &&
        sweptOnlyHtml.includes('>Pool #6 (Swept)<') &&
        sweptOnlyHtml.includes('1 swept'),
      'Swept-only fleet must render inside unified grid with 1 swept status pill'
    );

    // Compact 1-line unified Maturity Popover SSR assertions (rose mixed pool+delegation + amber delegation-only)
    const popoverTestState = structuredClone(baseState);
    popoverTestState.benchmark.liveChainHeight = 805_073;
    popoverTestState.sharedNodeDaemon.chainHeight = 805_073;
    popoverTestState.pools = [extraUnbondPool, mixedPools[0]];
    popoverTestState.unbondingLocks = [
      makeLock({
        id: 'lk-pop-single',
        poolId: extraUnbondPool.poolAddress,
        poolLabel: 'Pool #01',
        delegationId: makeMainnetAddr('mdelg', 0x91),
        amountMl: 100.51,
        blocksRemaining: 2127,
        startHeight: 800_000,
        unlockHeight: 807_200,
      }),
      ...Array.from({ length: 5 }, (_, idx) =>
        makeLock({
          id: `lk-pop-multi-${idx}`,
          kind: idx % 2 === 0 ? 'delegation_unstake' : 'delegation_harvest',
          poolId: mixedPools[0].poolAddress,
          poolLabel: 'Pool #1',
          delegationId: mixedPools[0].selfDelegation.delegationId,
          amountMl: 100 + idx * 10,
          blocksRemaining: 1000 + idx * 100,
          startHeight: 800_000,
          unlockHeight: 806_073 + idx * 100,
        })
      ),
    ];
    const popoverHtml = renderCommandCenter(popoverTestState, { advancedMode: false });
    assert.equal(
      (popoverHtml.match(/popover="auto"/g) ?? []).length,
      2,
      'Pool #01 (pool unbonding + 1 delegation) and Pool #1 (5 delegations) must each render exactly ONE unified popover (2 total, never stacked)'
    );
    assert.ok(
      popoverHtml.includes('Pool + 1 unstaking') &&
        popoverHtml.includes('Unbonding &amp; Unstaking (2)') &&
        popoverHtml.includes('class="pool-delg-popover pool-delg-popover--rose"') &&
        popoverHtml.includes('POOL UNBONDING') &&
        popoverHtml.includes('100.51 ML') &&
        popoverHtml.includes('5 locks · 600 ML') &&
        popoverHtml.includes('class="pool-delg-popover"') &&
        popoverHtml.includes('popoverTarget="pool-delg-popover-') &&
        popoverHtml.includes('popoverTargetAction="hide"') &&
        popoverHtml.includes('min-h-6 min-w-6') &&
        popoverHtml.includes('anchor-name:--pool-delg-anchor-') &&
        popoverHtml.includes('position-anchor:--pool-delg-anchor-'),
      'Pool cards must render unified 1-line rose/amber bars paired with anchored top-layer [popover="auto"] and 24x24px close targets'
    );
    assert.ok(
      popoverHtml.includes('class="font-semibold whitespace-nowrap text-rose-200">Unbonding &amp; Unstaking (2)<') &&
        popoverHtml.includes('class="font-semibold whitespace-nowrap text-amber-200">Delegation Unstaking Countdown (5)<') &&
        popoverHtml.includes('whitespace-nowrap text-amber-300/90">7,200-block lock<'),
      'Popover headers must apply whitespace-nowrap to both title and 7,200-block lock badge to prevent orphan wrapping'
    );
    assert.equal(
      popoverHtml.includes('Esc or click outside to close'),
      false,
      'Popover footer must stay clean without noisy keyboard-dismiss boilerplate'
    );
    assert.equal(
      popoverHtml.includes('aria-haspopup='),
      false,
      'Popover trigger must not declare aria-haspopup without a matching ARIA menu/listbox role'
    );

    // Orphan external lock SSR verification: fallback strip renders ONLY when unmatched locks exist
    const orphanOnlyState = structuredClone(popoverTestState);
    orphanOnlyState.unbondingLocks = [
      ...(orphanOnlyState.unbondingLocks ?? []),
      makeLock({
        id: 'lk-orphan-ext',
        kind: 'pool_decommission',
        poolId: makeMainnetAddr('mpool', 0xfd),
        poolLabel: 'Legacy Pool #99',
        delegationId: null,
        amountMl: 40_000,
        blocksRemaining: 900,
        startHeight: 798_773,
        unlockHeight: 805_973,
      }),
    ];
    const orphanHtml = renderCommandCenter(orphanOnlyState, { advancedMode: false });
    assert.ok(
      orphanHtml.includes('id="orphan-unbonding-locks-strip"') &&
        orphanHtml.includes('External unbonding · 40,000 ML unbonding') &&
        orphanHtml.includes('External Unbonding Locks (1)') &&
        orphanHtml.includes('Open Maturity Queue'),
      'Orphan external lock must render compact id="orphan-unbonding-locks-strip" with top-layer popover and Maturity Queue link'
    );

    // SSR reconciliation & partial-maturity badge verification
    const reconciledSsrState = structuredClone(baseState);
    reconciledSsrState.benchmark.liveChainHeight = 806_700;
    reconciledSsrState.sharedNodeDaemon.chainHeight = 806_700;
    reconciledSsrState.pools = [mixedPools[0], mixedPools[1]];
    reconciledSsrState.unbondingLocks = [
      makeLock({
        id: 'lk-ssr-stale',
        poolId: mixedPools[0].poolAddress,
        poolLabel: 'Pool #1',
        delegationId: mixedPools[0].selfDelegation.delegationId,
        amountMl: 250.25,
        startHeight: 800_000,
        unlockHeight: 807_200, // 500 blocks = 16h 40m
        blocksRemaining: 7200, // stale!
      }),
      makeLock({
        id: 'lk-ssr-later',
        poolId: mixedPools[0].poolAddress,
        poolLabel: 'Pool #1',
        delegationId: mixedPools[0].selfDelegation.delegationId,
        amountMl: 100,
        startHeight: 801_500,
        unlockHeight: 808_700, // 2000 blocks = 2d 18h 40m
        blocksRemaining: 2000,
      }),
      makeLock({
        id: 'lk-ssr-mat-1',
        poolId: mixedPools[1].poolAddress,
        poolLabel: 'Pool #2',
        delegationId: makeMainnetAddr('mdelg', 0x95),
        amountMl: 50,
        startHeight: 799_400,
        unlockHeight: 806_600, // matured
        blocksRemaining: 0,
      }),
      makeLock({
        id: 'lk-ssr-mat-2',
        poolId: mixedPools[1].poolAddress,
        poolLabel: 'Pool #2',
        delegationId: makeMainnetAddr('mdelg', 0x95),
        amountMl: 500,
        startHeight: 803_500,
        unlockHeight: 810_700, // 4000 blocks remaining
        blocksRemaining: 4000,
      }),
    ];
    const reconciledSsrHtml = renderCommandCenter(reconciledSsrState, { advancedMode: false });
    assert.ok(
      reconciledSsrHtml.includes('Next 16h 40m') &&
        !reconciledSsrHtml.includes('Next 2d 18h 40m'),
      'Compact trigger bar must reconcile stale blocksRemaining against unlockHeight - currentHeight'
    );
    assert.ok(
      reconciledSsrHtml.includes('1/2 matured'),
      'Multi-lock trigger bar with 1 matured and 1 unbonding lock must show 1/2 matured instead of misleading Matured'
    );
    assert.ok(
      reconciledSsrHtml.indexOf('250.25 ML') < reconciledSsrHtml.indexOf('100.00 ML'),
      'Popover lock list must sort reconciled soonest-unlocking lock first'
    );

    // CSS anchor positioning & popover progressive-enhancement invariants
    const indexCss = fs.readFileSync(path.join(repoRoot, 'src/index.css'), 'utf8');
    assert.ok(
      indexCss.includes('@supports (position-area: block-end)') &&
        indexCss.includes('@supports not (position-area: block-end)') &&
        indexCss.includes('position-try-order: most-block-size;') &&
        indexCss.includes(
          'position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline, block-end span-all, block-start span-all;'
        ) &&
        indexCss.includes('position-visibility: anchors-visible;') &&
        indexCss.includes('max-block-size: min(26rem, calc(100% - 1rem));') &&
        indexCss.includes('block-size: fit-content;'),
      'src/index.css must gate anchor positioning with @supports, cap popover block-size to the position-area IMCB, hide off-screen anchors, and configure full viewport edge flip + centered fallbacks'
    );
    const basePopoverRuleMatch = indexCss.match(/\.pool-delg-popover\[popover\]\s*\{([^}]*)\}/);
    assert.ok(
      basePopoverRuleMatch && !/\bdisplay\s*:/.test(basePopoverRuleMatch[1]),
      'Base .pool-delg-popover[popover] CSS rule must NOT set display so closed popovers remain hidden'
    );
    const rosePopoverRuleMatch = indexCss.match(/\.pool-delg-popover--rose\[popover\]\s*\{([^}]*)\}/);
    assert.ok(
      rosePopoverRuleMatch && !/\bdisplay\s*:/.test(rosePopoverRuleMatch[1]),
      'Rose .pool-delg-popover--rose[popover] CSS variant must exist and must NOT set display'
    );

    // CSS scroll-window + WCAG contrast + scroll-state affordances + WebKit fallback invariants
    const popoverBaseIdx = indexCss.indexOf('.pool-delg-popover[popover] {');
    const scrollbarFallbackIdx = indexCss.indexOf('@supports not (scrollbar-color: auto)');
    assert.ok(
      indexCss.includes('.ml-scroll-window {') &&
        indexCss.includes('scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);') &&
        indexCss.includes('scrollbar-width: thin;') &&
        indexCss.includes('overscroll-behavior: contain;') &&
        indexCss.includes('@media (prefers-contrast: more)') &&
        scrollbarFallbackIdx > popoverBaseIdx &&
        indexCss.includes('scrollbar-width: auto;') &&
        indexCss.includes('.ml-scroll-window::-webkit-scrollbar-thumb:hover') &&
        indexCss.includes('.ml-scroll-window--hints {') &&
        indexCss.includes('container-type: scroll-state;') &&
        indexCss.includes('@container scroll-state(scrollable: block-start)') &&
        indexCss.includes('@container scroll-state(scrollable: block-end)') &&
        indexCss.includes('@supports (animation-timeline: scroll()) and (not (container-type: scroll-state))'),
      'src/index.css must define .ml-scroll-window with standard scrollbar-color/width, prefers-contrast override, post-popover WebKit fallback with hover contrast, and guarded scroll-driven animation fallback'
    );

    // -------------------------------------------------------------------------
    // 5. AuditLogs & WalletsVault SSR: Confined Scrollable Windows & Full List Reachability
    // -------------------------------------------------------------------------
    const scrollViewsState = structuredClone(baseState);
    scrollViewsState.taxLedger = Array.from({ length: 20 }, (_, idx) => ({
      id: `tx-scroll-${idx + 1}`,
      timestamp: `2026-12-${String((idx % 28) + 1).padStart(2, '0')}T12:00:00.000Z`,
      eventType: 'reward_harvest' as const,
      poolLabel: `Pool #${idx + 1}`,
      mlAmount: 100 + idx,
      unit: 'ML' as const,
      usdPriceAtEvent: 0.05,
      usdValueAtEvent: (100 + idx) * 0.05,
      feeMl: 0.01,
      txHash: `${String(idx + 10).padStart(2, '0')}`.repeat(32),
      blockHeight: 850_000 + idx,
      destinationAddress: makeMainnetAddr('mtc', 0xbb),
      notes: 'Scroll test harvest row',
    }));
    scrollViewsState.unbondingLocks = Array.from({ length: 8 }, (_, idx) =>
      makeLock({
        id: `lk-vault-scroll-${idx + 1}`,
        poolLabel: `Pool #${idx + 1}`,
        amountMl: 50 + idx * 10,
        blocksRemaining: 1000 + idx * 100,
      })
    );
    scrollViewsState.poolWalletRegistry = {
      ...scrollViewsState.poolWalletRegistry,
      pools: Array.from({ length: 8 }, (_, idx) => ({
        poolId: `reg-pool-${idx + 1}`,
        label: `Registry Pool #${idx + 1}`,
        poolAddress: makeMainnetAddr('mpool', 0xa0 + idx),
        status: 'STAKING_ACTIVE' as const,
        pledgeMl: 40_000,
        selfDelegationMl: 100_000,
        externalDelegatedMl: 0,
        totalStakeMl: 140_000,
        coldDecommissionAddress: makeMainnetAddr('mtc', 0xaa),
        delegationId: makeMainnetAddr('mdelg', 0xb0 + idx),
        maskedSigningKeyRef: 'wallet-rpc-daemon:account-0 [MASKED]',
        operationSource: 'live_wallet_rpc' as const,
        lastUpdatedAt: '2026-12-31T00:00:00.000Z',
      })),
    };

    const auditScrollHtml = renderToStaticMarkup(
      React.createElement(AuditLogs, { state: scrollViewsState })
    );
    assert.ok(
      auditScrollHtml.includes('id="tax-accounting-ledger-window"') &&
        auditScrollHtml.includes('ml-scroll-window mt-3 max-h-60 overflow-auto') &&
        auditScrollHtml.includes('border-separate border-spacing-0') &&
        auditScrollHtml.includes('sticky top-0 z-10 bg-[#111827]') &&
        auditScrollHtml.includes('>Pool #20<'),
      'AuditLogs Tax & Accounting Event Ledger must render all 20 rows inside its bounded sticky-header border-separate scrollable window (not truncated at 15)'
    );
    assert.ok(
      auditScrollHtml.includes('id="unbonding-maturity-queue-window"') &&
        auditScrollHtml.includes('ml-scroll-window ml-scroll-window--hints mt-3 max-h-80 overflow-y-auto') &&
        auditScrollHtml.includes('role="region"') &&
        auditScrollHtml.includes('aria-label="Unbonding and Unstaking Maturity Queue"'),
      'AuditLogs Unbonding & Unstaking Maturity Queue must render inside a bounded keyboard-focusable scrollable window'
    );
    assert.ok(
      auditScrollHtml.includes('id="audit-rpc-log-window"') &&
        auditScrollHtml.includes('max-h-[460px] overflow-y-auto'),
      'AuditLogs RPC & Security Audit Log must render with shared .ml-scroll-window region semantics'
    );

    const vaultScrollHtml = renderToStaticMarkup(
      React.createElement(WalletsVault, { state: scrollViewsState, onStateChange: () => {} })
    );
    assert.ok(
      vaultScrollHtml.includes('id="custody-registry-pools-window"') &&
        vaultScrollHtml.includes('ml-scroll-window max-h-80 overflow-auto') &&
        vaultScrollHtml.includes('border-separate border-spacing-0') &&
        vaultScrollHtml.includes('sticky top-0 z-10 bg-[#111827]') &&
        vaultScrollHtml.includes('>Registry Pool #8<'),
      'WalletsVault Pool & Wallet Custody Registry table must render inside a bounded sticky-header border-separate scrollable window'
    );
    assert.ok(
      vaultScrollHtml.includes('id="vault-unbonding-locks-window"') &&
        vaultScrollHtml.includes('ml-scroll-window ml-scroll-window--hints max-h-60 overflow-y-auto') &&
        vaultScrollHtml.includes('Pool #8') &&
        !vaultScrollHtml.includes('Show all 8'),
      'WalletsVault Active Delegation Unstaking & Harvest Locks must show all active locks inside a bounded scrollable window without Show all expansion'
    );

    // Source security & concurrency invariants for fleet staking route/UI + inner-scroll popover dismissal
    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
    assert.ok(
      serverSrc.includes("'/api/fleet/staking'") &&
        serverSrc.includes('enforceFleetStakingRateLimit') &&
        serverSrc.includes('performFleetStakingAction'),
      'server.ts must mount /api/fleet/staking with rate limiting and performFleetStakingAction'
    );
    const appSrc = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf8');
    assert.ok(
      appSrc.includes("const lockKey = 'fleet:staking';"),
      'App.tsx must serialize pause and resume behind a shared fleet:staking in-flight lock key'
    );
    const ccSrc = fs.readFileSync(path.join(repoRoot, 'src/components/CommandCenter.tsx'), 'utf8');
    assert.ok(
      ccSrc.includes('liveActionSubmittingRef') && ccSrc.includes('liveActionStaleNotice'),
      'CommandCenter.tsx must enforce synchronous double-click ref lock and stale-state modal guard'
    );
    assert.ok(
      ccSrc.includes("document.addEventListener('scroll', handleScroll, { passive: true, capture: true })") &&
        ccSrc.includes("trigger.closest('[data-scroll-window]')") &&
        ccSrc.includes('popover.contains(target)') &&
        ccSrc.includes('target.contains(trigger)'),
      'PoolMaturityPopover must capture inner scroll-window scroll events to dismiss scrolled-out triggers while ignoring scrolls inside the popover or unrelated scroll containers'
    );

    // -------------------------------------------------------------------------
    // 5b. Auto-Fill Redistribution Flow Aggregator, Companion Telemetry & Drawer UI
    // -------------------------------------------------------------------------
    const mainAddr = makeMainnetAddr('mtc', 0xbb);
    const stagingAddr = makeMainnetAddr('mtc', 0xcc);
    const flowSourcePool = makePool({
      id: 'pool-src-1',
      label: 'Pool #01',
      poolAddress: makeMainnetAddr('mpool', 0x71),
      saturationPct: 100.04,
      selfDelegation: {
        enabled: true,
        delegationId: makeMainnetAddr('mdelg', 0x81),
        stakedMl: 560_000,
        pendingRewardsMl: 80,
        totalHarvestedMl: 1_200,
        lastHarvestAt: '2026-12-28T10:00:00.000Z',
      },
    });
    const flowTargetPool = makePool({
      id: 'pool-tgt-5',
      label: 'Pool #05',
      poolAddress: makeMainnetAddr('mpool', 0x75),
      saturationPct: 86.2,
      selfDelegation: {
        enabled: true,
        delegationId: makeMainnetAddr('mdelg', 0x85),
        stakedMl: 477_200,
        pendingRewardsMl: 10,
        totalHarvestedMl: 0,
        lastHarvestAt: null,
      },
    });
    const sampleLedger: OrchestratorState['taxLedger'] = [
      // Included: live ML harvest routed to PC Staging Wallet
      {
        id: 'ev-harv-staging',
        timestamp: '2026-12-28T10:00:00.000Z',
        eventType: 'reward_harvest',
        poolLabel: 'Pool #01',
        mlAmount: 950.5,
        unit: 'ML',
        usdPriceAtEvent: 0.05,
        usdValueAtEvent: 47.52,
        feeMl: 0.01,
        txHash: 'aa'.repeat(32),
        blockHeight: 850_000,
        destinationAddress: stagingAddr,
        notes: 'Autopilot harvest routed to PC Staging Wallet for Auto-Fill redistribution',
      },
      // Excluded: external Main Wallet sweep
      {
        id: 'ev-harv-main',
        timestamp: '2026-12-28T10:05:00.000Z',
        eventType: 'reward_harvest',
        poolLabel: 'Pool #01',
        mlAmount: 500,
        unit: 'ML',
        usdPriceAtEvent: 0.05,
        usdValueAtEvent: 25,
        feeMl: 0.01,
        txHash: 'bb'.repeat(32),
        blockHeight: 850_001,
        destinationAddress: mainAddr,
        notes: 'Swept directly to Main Wallet',
      },
      // Excluded: legacy simML demo row (runtime check)
      {
        id: 'ev-harv-sim',
        timestamp: '2026-12-28T10:10:00.000Z',
        eventType: 'reward_harvest',
        poolLabel: 'Pool #01',
        mlAmount: 9_999,
        unit: 'simML' as unknown as 'ML',
        usdPriceAtEvent: 0.05,
        usdValueAtEvent: 500,
        feeMl: 0,
        txHash: 'cc'.repeat(32),
        blockHeight: 850_002,
        destinationAddress: stagingAddr,
        notes: 'PC Staging Wallet demo',
      },
      // Included: autonomous Auto-Fill delegation_stake
      {
        id: 'ev-af-in',
        timestamp: '2026-12-29T12:30:00.000Z',
        eventType: 'delegation_stake',
        poolLabel: 'Pool #05',
        mlAmount: 600,
        unit: 'ML',
        usdPriceAtEvent: 0.05,
        usdValueAtEvent: 30,
        feeMl: 0.01,
        txHash: 'dd'.repeat(32),
        blockHeight: 850_200,
        destinationAddress: flowTargetPool.selfDelegation.delegationId!,
        notes: 'Auto-Fill Existing Pools re-stake into lowest-saturation target',
      },
      // Excluded: manual operator top-up
      {
        id: 'ev-manual-topup',
        timestamp: '2026-12-29T13:00:00.000Z',
        eventType: 'delegation_stake',
        poolLabel: 'Pool #05',
        mlAmount: 2_000,
        unit: 'ML',
        usdPriceAtEvent: 0.05,
        usdValueAtEvent: 100,
        feeMl: 0.01,
        txHash: 'ee'.repeat(32),
        blockHeight: 850_210,
        destinationAddress: flowTargetPool.selfDelegation.delegationId!,
        notes: 'Manual operator self-delegation top-up',
      },
    ];
    const sampleLocks: NonNullable<OrchestratorState['unbondingLocks']> = [
      {
        id: 'lk-staging-1',
        kind: 'delegation_harvest',
        status: 'UNBONDING_LOCK',
        poolId: flowSourcePool.poolAddress,
        poolLabel: 'Pool #01',
        delegationId: flowSourcePool.selfDelegation.delegationId,
        amountMl: 350.5,
        destinationAddress: stagingAddr,
        txHash: 'aa'.repeat(32),
        startHeight: 850_000,
        totalBlocks: 7_200,
        blocksRemaining: 4_120,
        unlockHeight: 857_200,
        startedAt: '2026-12-28T10:00:00.000Z',
        maturedAt: null,
        pendingMempool: false,
      },
      // Excluded: harvest heading to external Main Wallet
      {
        id: 'lk-main-1',
        kind: 'delegation_harvest',
        status: 'UNBONDING_LOCK',
        poolId: flowSourcePool.poolAddress,
        poolLabel: 'Pool #01',
        delegationId: flowSourcePool.selfDelegation.delegationId,
        amountMl: 500,
        destinationAddress: mainAddr,
        txHash: 'bb'.repeat(32),
        startHeight: 850_001,
        totalBlocks: 7_200,
        blocksRemaining: 1_000,
        unlockHeight: 857_201,
        startedAt: '2026-12-28T10:05:00.000Z',
        maturedAt: null,
        pendingMempool: false,
      },
    ];

    assert.equal(isStagingRedistributionHarvestEvent(sampleLedger[0], mainAddr), true);
    assert.equal(isStagingRedistributionHarvestEvent(sampleLedger[1], mainAddr), false);
    assert.equal(isStagingRedistributionHarvestEvent(sampleLedger[2], mainAddr), false);
    // Audit regression: manual unstake to PC Staging Wallet & pre-decommission sweeps must NOT be counted as Autopilot harvests
    assert.equal(
      isStagingRedistributionHarvestEvent(
        {
          eventType: 'reward_harvest',
          unit: 'ML',
          destinationAddress: stagingAddr,
          notes: 'Accrued self-delegation rewards included in manual unstake to PC Staging Wallet (mdelg1test)',
        },
        mainAddr
      ),
      false
    );
    assert.equal(
      isStagingRedistributionHarvestEvent(
        {
          eventType: 'reward_harvest',
          unit: 'ML',
          destinationAddress: stagingAddr,
          notes: 'Pre-decommission self-delegation reward sweep for Pool #01',
        },
        mainAddr
      ),
      false
    );
    assert.equal(isAutoFillStakeEvent(sampleLedger[3]), true);
    assert.equal(isAutoFillStakeEvent(sampleLedger[4]), false);

    const computedFlow = computeAutoFillRedistributionFlow({
      pools: [flowSourcePool, flowTargetPool],
      taxLedger: sampleLedger,
      unbondingLocks: sampleLocks,
      mainWalletDepositAddress: mainAddr,
      confirmedSpendableMl: 425.25,
      persistedAutoFillTotalStakedMl: 0,
      persistedAutoFillLastStakedAt: null,
      activeTargetPoolId: flowTargetPool.id,
    });
    assert.equal(computedFlow.totalHarvestedToStagingMl, 950.5);
    assert.equal(computedFlow.harvestedToStagingCount, 1);
    assert.equal(computedFlow.lastHarvestToStagingAt, '2026-12-28T10:00:00.000Z');
    assert.equal(computedFlow.maturingHarvestMl, 350.5);
    assert.equal(computedFlow.maturingHarvestCount, 1);
    assert.equal(computedFlow.nextMaturingHarvestBlocks, 4_120);
    assert.equal(computedFlow.spendableStagingMl, 425.25);
    assert.equal(computedFlow.totalAutoFilledMl, 600);
    assert.equal(computedFlow.autoFillStakeCount, 1);
    assert.equal(computedFlow.lastAutoFillAt, '2026-12-29T12:30:00.000Z');
    assert.equal(computedFlow.recentTransfers.length, 2);
    assert.equal(computedFlow.recentTransfers[0].direction, 'auto_fill_in');
    assert.equal(computedFlow.recentTransfers[1].direction, 'harvest_out');
    const srcFlowRow = computedFlow.perPool.find((p) => p.poolId === flowSourcePool.id)!;
    const tgtFlowRow = computedFlow.perPool.find((p) => p.poolId === flowTargetPool.id)!;
    assert.equal(srcFlowRow.harvestedOutMl, 950.5);
    assert.equal(srcFlowRow.maturingOutMl, 350.5);
    assert.equal(srcFlowRow.netFlowMl, -950.5);
    assert.equal(srcFlowRow.isAutoFillTarget, false);
    assert.equal(tgtFlowRow.autoFilledInMl, 600);
    assert.equal(tgtFlowRow.netFlowMl, 600);
    assert.equal(tgtFlowRow.isAutoFillTarget, true);

    // Companion Interop additive reward_strategy & per-pool flow fields
    const flowEngine = new OrchestratorEngine();
    let companionSvc: PoolOpsCompanionService | null = null;
    try {
      const engState = (flowEngine as unknown as { state: OrchestratorState }).state;
      engState.vault.mainWalletDepositAddress = mainAddr;
      engState.liveDaemonWallet.confirmedSpendableMl = 425.25;
      engState.pools = [structuredClone(flowSourcePool), structuredClone(flowTargetPool)];
      engState.taxLedger = structuredClone(sampleLedger);
      engState.unbondingLocks = structuredClone(sampleLocks);
      engState.rewardStrategy.mode = 'auto_fill_pools';
      engState.rewardStrategy.harvestThresholdMl = 100;
      (flowEngine as unknown as { recomputeDerivedState: () => void }).recomputeDerivedState();

      assert.equal(
        flowEngine.getState().rewardStrategy.autoFillLastStakedAt,
        '2026-12-29T12:30:00.000Z',
        'recomputeDerivedState must backfill autoFillLastStakedAt from ledger'
      );

      companionSvc = new PoolOpsCompanionService(flowEngine, 3000);
      const healthPayload = companionSvc.buildHealthPayload() as {
        telemetry?: { reward_strategy?: Record<string, unknown> };
      };
      const rsPayload = healthPayload.telemetry?.reward_strategy;
      assert.ok(rsPayload, 'Companion /health must include telemetry.reward_strategy');
      assert.equal(rsPayload!.mode, 'auto_fill_pools');
      assert.equal(rsPayload!.auto_fill_active_pool_label, 'Pool #05');
      assert.equal(rsPayload!.flow_harvested_out_ml, 950.5);
      assert.equal(rsPayload!.flow_maturing_harvest_ml, 350.5);
      assert.equal(rsPayload!.flow_next_maturing_blocks, 4_120);
      assert.equal(rsPayload!.staging_spendable_ml, 425.25);
      assert.equal(rsPayload!.flow_auto_filled_in_ml, 600);
      assert.equal(rsPayload!.auto_fill_last_staked_at, '2026-12-29T12:30:00.000Z');
      assert.equal((rsPayload!.flow_recent_transfers as unknown[]).length, 2);

      const poolsPayload = companionSvc.buildPoolsPayload() as {
        pools: Array<Record<string, unknown>>;
      };
      const compSrc = poolsPayload.pools.find((p) => p.pool_name === 'Pool #01')!;
      const compTgt = poolsPayload.pools.find((p) => p.pool_name === 'Pool #05')!;
      assert.equal(compSrc.is_auto_fill_target, false);
      assert.equal(compSrc.harvested_out_ml, 950.5);
      assert.equal(compSrc.maturing_out_ml, 350.5);
      assert.equal(compSrc.net_auto_fill_flow_ml, -950.5);
      assert.equal(compTgt.is_auto_fill_target, true);
      assert.equal(compTgt.auto_filled_in_ml, 600);
      assert.equal(compTgt.net_auto_fill_flow_ml, 600);

      // Companion health_flags saturation gating: mutually exclusive NEAR_SATURATION (85..99.99%) vs
      // OVERSATURATED (>= 100%), and never emitted on decommissioned/unbonding pools
      const satBoundaryPools = [
        makePool({
          id: 'sat-healthy',
          label: 'Sat Healthy',
          poolAddress: makeMainnetAddr('mpool', 0x91),
          totalStakeMl: 450_000, // 75%
          saturationPct: 75,
        }),
        makePool({
          id: 'sat-near',
          label: 'Sat Near',
          poolAddress: makeMainnetAddr('mpool', 0x92),
          totalStakeMl: 599_990, // 99.99%
          saturationPct: 99.99,
        }),
        makePool({
          id: 'sat-exact-100',
          label: 'Sat Exact 100',
          poolAddress: makeMainnetAddr('mpool', 0x93),
          totalStakeMl: 599_991, // floors to 100.0% (diluting above z = 599,990.8)
          saturationPct: 100,
        }),
        makePool({
          id: 'sat-over',
          label: 'Sat Over',
          poolAddress: makeMainnetAddr('mpool', 0x94),
          totalStakeMl: 600_668, // 100.11%
          saturationPct: 100.11,
        }),
        makePool({
          id: 'sat-decomm',
          label: 'Sat Decomm',
          poolAddress: makeMainnetAddr('mpool', 0x95),
          state: 'UNBONDING_LOCK',
          totalStakeMl: 600_500,
          saturationPct: 100.08,
        }),
      ];
      const prevPoolsForSatTest = engState.pools;
      engState.pools = satBoundaryPools;
      try {
        const satPayload = companionSvc.buildPoolsPayload() as {
          pools: Array<{ pool_name: string; health_flags: string[] }>;
        };
        const flagsByName = new Map(satPayload.pools.map((p) => [p.pool_name, p.health_flags]));
        assert.equal(flagsByName.get('Sat Healthy')!.includes('NEAR_SATURATION'), false);
        assert.equal(flagsByName.get('Sat Healthy')!.includes('OVERSATURATED'), false);
        assert.equal(flagsByName.get('Sat Near')!.includes('NEAR_SATURATION'), true);
        assert.equal(flagsByName.get('Sat Near')!.includes('OVERSATURATED'), false);
        assert.equal(flagsByName.get('Sat Exact 100')!.includes('OVERSATURATED'), true);
        assert.equal(flagsByName.get('Sat Exact 100')!.includes('NEAR_SATURATION'), false);
        assert.equal(flagsByName.get('Sat Over')!.includes('OVERSATURATED'), true);
        assert.equal(flagsByName.get('Sat Over')!.includes('NEAR_SATURATION'), false);
        assert.equal(flagsByName.get('Sat Decomm')!.includes('NEAR_SATURATION'), false);
        assert.equal(flagsByName.get('Sat Decomm')!.includes('OVERSATURATED'), false);
        assert.equal(flagsByName.get('Sat Decomm')!.includes('DECOMMISSIONED'), true);
      } finally {
        engState.pools = prevPoolsForSatTest;
      }

      // Desktop CommandCenter SSR: exact 100.0% saturation (>= 100) uses rose styling (not amber)
      const exact100State = structuredClone(flowEngine.getState());
      exact100State.pools = [satBoundaryPools[2]];
      const exact100ExpandedHtml = renderCommandCenter(exact100State);
      assert.ok(
        exact100ExpandedHtml.includes('bg-rose-500') && exact100ExpandedHtml.includes('text-rose-400'),
        'Pool at exact 100.0% (>= 100) must render rose saturation styling on desktop'
      );

      // CommandCenter SSR: Redistribution Flow summary bar, expanded drawer, semantic table & right-pinned toolbar
      const afUiState = structuredClone(flowEngine.getState());
      const afCollapsedHtml = renderCommandCenter(afUiState, { initialAutoFillFlowOpen: false });
      assert.ok(
        afCollapsedHtml.includes('Redistribution Flow:') &&
          afCollapsedHtml.includes('aria-controls="autofill-redistribution-flow-panel"') &&
          afCollapsedHtml.includes('Last fill:'),
        'Auto-Fill context bar must show Redistribution Flow pills, toggle button, and Last fill timestamp'
      );
      assert.equal(
        afCollapsedHtml.includes('id="autofill-redistribution-flow-panel"'),
        false,
        'Redistribution Flow drawer must stay collapsed by default'
      );
      assert.ok(
        afCollapsedHtml.includes('ml-auto flex shrink-0 flex-col items-end gap-1'),
        'Active Staking Pools Pause Fleet / Deploy Mainnet Pool dock must be pinned cleanly to the right side'
      );

      const afExpandedHtml = renderCommandCenter(afUiState, { initialAutoFillFlowOpen: true });
      assert.ok(
        afExpandedHtml.includes('id="autofill-redistribution-flow-panel"') &&
          afExpandedHtml.includes('1. Harvested Out (Sources)') &&
          afExpandedHtml.includes('2. Maturing (10d Lock)') &&
          afExpandedHtml.includes('3. Staging Ready') &&
          afExpandedHtml.includes('4. Auto-Filled In (Targets)'),
        'Expanded Redistribution Flow drawer must render all 4 pipeline stages'
      );
      assert.ok(
        afExpandedHtml.includes('<caption class="sr-only">') &&
          afExpandedHtml.includes('scope="col"') &&
          afExpandedHtml.includes('>TARGET<') &&
          afExpandedHtml.includes('AUTO-FILL IN') &&
          afExpandedHtml.includes('HARVEST OUT'),
        'Expanded Redistribution Flow drawer must render accessible semantic per-pool table and recent transfers'
      );

      // High-threshold warning hint when harvestThresholdMl > 10,000 and 0 harvests recorded
      const highThreshState = structuredClone(afUiState);
      highThreshState.rewardStrategy.harvestThresholdMl = 560_000;
      highThreshState.rewardStrategy.autoFillFlow = {
        ...computedFlow,
        totalHarvestedToStagingMl: 0,
        harvestedToStagingCount: 0,
        recentTransfers: [],
      };
      const highThreshHtml = renderCommandCenter(highThreshState, { initialAutoFillFlowOpen: true });
      assert.ok(
        highThreshHtml.includes('560,000 ML') && highThreshHtml.includes('Min Harvest Threshold'),
        'High harvestThresholdMl (> 10,000 ML) with 0 harvests must display guidance hint'
      );
    } finally {
      companionSvc?.dispose();
      flowEngine.dispose();
    }

    // -------------------------------------------------------------------------
    // 6. Source hygiene: LF-only & UTF-8 without BOM
    // -------------------------------------------------------------------------
    for (const rel of [
      'src/shared/collapsibleSections.ts',
      'src/shared/autoFillFlow.ts',
      'src/shared/types.ts',
      'src/index.css',
      'src/components/AuditLogs.tsx',
      'src/components/CommandCenter.tsx',
      'src/components/WalletsVault.tsx',
      'src/components/OperatorGuideModal.tsx',
      'src/App.tsx',
      'src/lib/api.ts',
      'src/server/orchestratorEngine.ts',
      'src/server/companionInterop.ts',
      'server.ts',
      'scripts/verify-collapsible-and-compact-pools.ts',
      'scripts/verify-rewards-blocks-accuracy.ts',
    ]) {
      const buf = fs.readFileSync(path.join(repoRoot, rel));
      assert.ok(
        !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
        `${rel} must be UTF-8 without BOM`
      );
      assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only`);
    }

    console.log('[PASS] Collapsible sections & compact 3-column pool cards verification passed.');
  } finally {
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock cleanup
    }
  }
}

run();
