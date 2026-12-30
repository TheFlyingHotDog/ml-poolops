import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandCenter } from '../src/components/CommandCenter.tsx';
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
  OVERSAT_RULES_COLLAPSE_STORAGE_KEY,
  readCollapsibleSectionOpen,
  summarizeActivePoolsCollapsed,
  summarizeOversatRulesCollapsed,
  writeCollapsibleSectionOpen,
} from '../src/shared/collapsibleSections.ts';
import { TopSummaryRibbon } from '../src/components/TopSummaryRibbon.tsx';
import type { OrchestratorState, StakingPool } from '../src/shared/types.ts';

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
    initialActivePoolsOpen?: boolean;
    initialOversatRulesOpen?: boolean;
    initialAutoFillFlowOpen?: boolean;
  } = {}
): string {
  const noopAsync = async () => {};
  return renderToStaticMarkup(
    React.createElement(CommandCenter, {
      state,
      advancedMode: opts.advancedMode ?? false,
      initialActivePoolsOpen: opts.initialActivePoolsOpen,
      initialOversatRulesOpen: opts.initialOversatRulesOpen,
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
    // 3. CommandCenter SSR verification: expanded default + compact 3-col cards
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
    assert.ok(
      expandedHtml.includes('aria-expanded="true"') &&
        expandedHtml.includes('aria-controls="active-staking-pools-panel"'),
      'Active Staking Pools disclosure button must default expanded with aria-controls'
    );
    assert.ok(
      expandedHtml.includes('aria-controls="oversaturation-hold-rules-panel"'),
      'Oversaturation Hold Rules disclosure button must include aria-controls'
    );
    assert.ok(
      /<h2[^>]*>\s*<button[^>]*aria-controls="active-staking-pools-panel"/.test(expandedHtml),
      'Heading <h2> must wrap the Active Staking Pools disclosure <button>'
    );
    assert.ok(
      /<h2[^>]*>\s*<button[^>]*aria-controls="oversaturation-hold-rules-panel"/.test(expandedHtml),
      'Heading <h2> must wrap the Oversaturation Hold Rules disclosure <button>'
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
      expandedHtml.includes('Apply Policy to All Pools'),
      'Expanded Hold Rules must display Apply Policy to All Pools button'
    );

    // -------------------------------------------------------------------------
    // 4. CommandCenter SSR: Collapsed Active Staking Pools (populated & empty)
    // -------------------------------------------------------------------------
    const collapsedPoolsHtml = renderCommandCenter(baseState, {
      advancedMode: false,
      initialActivePoolsOpen: false,
    });
    assert.ok(
      /aria-expanded="false"[^>]*aria-controls="active-staking-pools-panel"|aria-controls="active-staking-pools-panel"[^>]*aria-expanded="false"/.test(
        collapsedPoolsHtml
      ),
      'Collapsed Active Staking Pools button must expose aria-expanded="false"'
    );
    assert.ok(
      collapsedPoolsHtml.includes('Deploy Mainnet Pool'),
      'Deploy Mainnet Pool must remain accessible in header when pools are collapsed'
    );
    assert.ok(
      collapsedPoolsHtml.includes('>Pause Fleet<'),
      'Fleet-level Pause Fleet button must remain accessible in header when pools are collapsed'
    );
    assert.equal(
      collapsedPoolsHtml.includes('id="active-staking-pools-panel"'),
      false,
      'Pool cards panel must not render while collapsed'
    );
    assert.ok(
      collapsedPoolsHtml.includes('1 staking') &&
        collapsedPoolsHtml.includes('1 in hold') &&
        collapsedPoolsHtml.includes('1 unbonding') &&
        collapsedPoolsHtml.includes('1 swept') &&
        collapsedPoolsHtml.includes('1 unswept self-delg'),
      'Collapsed summary bar must surface staking, swept, and urgent hold/unbonding/unswept counts'
    );
    const ribbonHtml = renderToStaticMarkup(
      React.createElement(TopSummaryRibbon, {
        state: baseState,
        onNavigateTab: () => {},
      })
    );
    assert.ok(
      collapsedPoolsHtml.includes('623,975 ML') && ribbonHtml.includes('623,975 ML'),
      'Collapsed summary bar Stake must match TopSummaryRibbon Total Staked (including compounded, pending, and external stake while excluding SWEPT_COMPLETE)'
    );
    assert.ok(
      collapsedPoolsHtml.includes('Max sat 112.3%'),
      'Collapsed summary bar must surface max active saturation'
    );
    assert.ok(
      collapsedPoolsHtml.includes('Unbonding &amp; Unstaking Countdowns'),
      'Separate Unbonding & Unstaking Countdowns card must remain visible when pools list collapses'
    );

    const emptyState = structuredClone(baseState);
    emptyState.pools = [];
    const emptyCollapsedHtml = renderCommandCenter(emptyState, {
      advancedMode: false,
      initialActivePoolsOpen: false,
    });
    assert.ok(
      emptyCollapsedHtml.includes('No staking pools deployed yet'),
      'Collapsed empty fleet must show clear empty message'
    );
    assert.equal(
      emptyCollapsedHtml.includes('Max sat'),
      false,
      'Collapsed empty fleet must not display bogus Max sat 0.0%'
    );
    assert.equal(
      emptyCollapsedHtml.includes('>Pause Fleet<') || emptyCollapsedHtml.includes('>Resume Fleet<'),
      false,
      'Empty fleet must hide fleet Pause/Resume control'
    );

    // Fleet-paused state: header switches to Resume Fleet, status banner is visible even when collapsed,
    // and paused pool cards explicitly state "Fleet Paused (No Lockup)".
    const pausedFleetState = structuredClone(baseState);
    pausedFleetState.liveDaemonWallet.stakingStatus = 'paused';
    pausedFleetState.pools = [
      makePool({ id: 'p-paused-1', label: 'Pool #1', state: 'PAUSED_MAINTENANCE' }),
      makePool({ id: 'p-paused-2', label: 'Pool #2', state: 'PAUSED_MAINTENANCE' }),
    ];
    const pausedExpandedHtml = renderCommandCenter(pausedFleetState, {
      advancedMode: false,
      initialActivePoolsOpen: true,
    });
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
    const pausedCollapsedHtml = renderCommandCenter(pausedFleetState, {
      advancedMode: false,
      initialActivePoolsOpen: false,
    });
    assert.ok(
      pausedCollapsedHtml.includes('>Resume Fleet<') &&
        pausedCollapsedHtml.includes('Fleet Staking Paused (Account 0 · 2 pools · Zero Lockup):'),
      'Paused fleet banner and Resume Fleet button must remain visible when pools list is collapsed'
    );

    // Unbonding/swept-only fleet hides fleet Pause/Resume control
    const unbondingOnlyState = structuredClone(baseState);
    unbondingOnlyState.pools = [mixedPools[4], mixedPools[5]];
    const unbondingOnlyHtml = renderCommandCenter(unbondingOnlyState, {
      advancedMode: false,
      initialActivePoolsOpen: true,
    });
    assert.equal(
      unbondingOnlyHtml.includes('>Pause Fleet<') || unbondingOnlyHtml.includes('>Resume Fleet<'),
      false,
      'Unbonding/swept-only fleet must hide fleet Pause/Resume control'
    );

    // -------------------------------------------------------------------------
    // 5. CommandCenter SSR: Collapsed Oversaturation Hold Rules
    // -------------------------------------------------------------------------
    const collapsedRulesHtml = renderCommandCenter(baseState, {
      advancedMode: true,
      initialOversatRulesOpen: false,
    });
    assert.ok(
      /aria-expanded="false"[^>]*aria-controls="oversaturation-hold-rules-panel"|aria-controls="oversaturation-hold-rules-panel"[^>]*aria-expanded="false"/.test(
        collapsedRulesHtml
      ),
      'Collapsed Hold Rules button must expose aria-expanded="false"'
    );
    assert.ok(
      collapsedRulesHtml.includes('105% · 7d') && collapsedRulesHtml.includes('1 in hold'),
      'Collapsed Hold Rules header must display active global policy and hold count'
    );
    assert.equal(
      collapsedRulesHtml.includes('Apply Policy to All Pools'),
      false,
      'Apply Policy to All Pools must be hidden while Hold Rules section is collapsed'
    );
    assert.equal(
      collapsedRulesHtml.includes('id="oversaturation-hold-rules-panel"'),
      false,
      'Hold Rules body must not render while collapsed'
    );

    // Source security & concurrency invariants for fleet staking route/UI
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
      const exact100ExpandedHtml = renderCommandCenter(exact100State, { initialActivePoolsOpen: true });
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
      'src/components/CommandCenter.tsx',
      'src/components/OperatorGuideModal.tsx',
      'src/App.tsx',
      'src/lib/api.ts',
      'src/server/orchestratorEngine.ts',
      'src/server/companionInterop.ts',
      'server.ts',
      'scripts/verify-collapsible-and-compact-pools.ts',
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
