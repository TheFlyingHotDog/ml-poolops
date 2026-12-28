import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CommandCenter,
  DeployMainnetPoolConfirmModal,
  LaunchReadyConfirmModal,
} from '../src/components/CommandCenter.tsx';
import { OperatorGuideModal } from '../src/components/OperatorGuideModal.tsx';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { encodeBech32m } from '../src/shared/bech32.ts';
import {
  buildLaunchReadyBreakdown,
  buildManualDeployBreakdown,
  compareLaunchVsManualDeploy,
  getHundredPercentMarginHarvestNote,
  MAX_BASE_ML_USD_PRICE,
  MAX_CONFIG_STAKE_ML,
  MAX_HARVEST_THRESHOLD_ML,
  MAX_LAUNCH_THRESHOLD_ML,
  normalizeCalcCostInput,
  normalizeCalcMarginInput,
  normalizeCalcPledgeInput,
  normalizeCalcSelfDelegationInput,
  PROTOCOL_MIN_LAUNCH_THRESHOLD_ML,
  validateBaseMlPriceInput,
  validateHarvestThresholdInput,
  validateLaunchThresholdInput,
} from '../src/shared/overviewClarity.ts';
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

function makeMockPool(overrides: Partial<StakingPool> = {}): StakingPool {
  const poolAddr = makeMainnetAddr('mpool', 0x22);
  const coldAddr = makeMainnetAddr('mtc', 0xaa);
  const delgAddr = makeMainnetAddr('mdelg', 0x33);
  return {
    id: 'pool-1',
    poolAddress: poolAddr,
    label: 'Pool #1',
    state: 'STAKING_ACTIVE',
    pledgeMl: 40_000,
    compoundedPledgeRewardsMl: 120,
    externalDelegatedMl: 50_000,
    totalStakeMl: 90_220,
    effectiveBalanceMl: 90_220,
    saturationPct: 15.04,
    yieldDilutionPct: 0,
    costPerBlockMl: 2,
    marginRatioPct: 3.5,
    coldDecommissionAddress: coldAddr,
    selfDelegation: {
      enabled: true,
      delegationId: delgAddr,
      stakedMl: 100,
      pendingRewardsMl: 12.5,
      totalHarvestedMl: 45,
      lastHarvestAt: null,
    },
    oversaturationThresholdPct: 105,
    holdPolicy: { type: 'days', days: 7 },
    holdRemainingSeconds: null,
    unbondingBlocksRemaining: 0,
    unbondingTotalBlocks: 7200,
    blocksSigned: 12,
    createdAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function runOverviewClaritySuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-overview-clarity-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'user-data');

    // -------------------------------------------------------------------------
    // SUITE 1: Pure Validation Helpers (No Silent Validation Failures)
    // -------------------------------------------------------------------------
    {
      const belowFloor = validateLaunchThresholdInput('30000', 40_025, 51_790);
      assert.equal(belowFloor.ok, false);
      assert.equal(belowFloor.reason, 'below_min');
      assert.equal(belowFloor.suggestedValue, 40_025);
      assert.ok(belowFloor.message.includes('Not saved'));
      assert.ok(belowFloor.message.includes('40,025 ML'));
      assert.ok(belowFloor.message.includes('51,790 ML'));

      const justBelowFloor = validateLaunchThresholdInput('40024.99', 40_025, 51_790);
      assert.equal(justBelowFloor.ok, false);
      assert.equal(justBelowFloor.reason, 'below_min');

      const emptyLaunch = validateLaunchThresholdInput('   ', 40_025, 51_790);
      assert.equal(emptyLaunch.ok, false);
      assert.equal(emptyLaunch.reason, 'empty');

      const nanLaunch = validateLaunchThresholdInput('abc', 40_025, 51_790);
      assert.equal(nanLaunch.ok, false);
      assert.equal(nanLaunch.reason, 'not_finite');

      const tooHighLaunch = validateLaunchThresholdInput(
        String(MAX_LAUNCH_THRESHOLD_ML + 100),
        40_025,
        51_790
      );
      assert.equal(tooHighLaunch.ok, false);
      assert.equal(tooHighLaunch.reason, 'above_max');
      assert.equal(tooHighLaunch.suggestedValue, MAX_LAUNCH_THRESHOLD_ML);

      const exactFloor = validateLaunchThresholdInput('40025', 40_025, 51_790);
      assert.equal(exactFloor.ok, true);
      assert.equal(exactFloor.value, PROTOCOL_MIN_LAUNCH_THRESHOLD_ML);
      assert.equal(exactFloor.derivedSelfDelegationMl, 0);

      const validLaunch = validateLaunchThresholdInput('51790', 40_025, 40_025);
      assert.equal(validLaunch.ok, true);
      assert.equal(validLaunch.value, 51_790);
      assert.equal(validLaunch.derivedSelfDelegationMl, 11_765);

      const badHarvestLow = validateHarvestThresholdInput('0', 1176);
      assert.equal(badHarvestLow.ok, false);
      assert.equal(badHarvestLow.reason, 'below_min');
      assert.equal(badHarvestLow.suggestedValue, 1);

      const badHarvestHigh = validateHarvestThresholdInput(
        String(MAX_HARVEST_THRESHOLD_ML + 1),
        1176
      );
      assert.equal(badHarvestHigh.ok, false);
      assert.equal(badHarvestHigh.reason, 'above_max');
      assert.equal(badHarvestHigh.suggestedValue, MAX_HARVEST_THRESHOLD_ML);

      const badHarvestEmpty = validateHarvestThresholdInput('', 1176);
      assert.equal(badHarvestEmpty.ok, false);
      assert.equal(badHarvestEmpty.reason, 'empty');

      const goodHarvest = validateHarvestThresholdInput('2.5', 1176);
      assert.equal(goodHarvest.ok, true);
      assert.equal(goodHarvest.value, 2.5);

      const badPriceLow = validateBaseMlPriceInput('0.00001', 0.085);
      assert.equal(badPriceLow.ok, false);
      assert.equal(badPriceLow.reason, 'below_min');

      const badPriceHigh = validateBaseMlPriceInput(
        String(MAX_BASE_ML_USD_PRICE + 1),
        0.085
      );
      assert.equal(badPriceHigh.ok, false);
      assert.equal(badPriceHigh.reason, 'above_max');
      assert.equal(badPriceHigh.suggestedValue, MAX_BASE_ML_USD_PRICE);

      const goodPrice = validateBaseMlPriceInput('0.125', 0.085);
      assert.equal(goodPrice.ok, true);
      assert.equal(goodPrice.value, 0.125);

      // Calculator default normalizers (matching server.ts & orchestratorEngine.ts bounds/rounding)
      const lowPledge = normalizeCalcPledgeInput('30000', 50_000);
      assert.equal(lowPledge.value, 40_000, 'Finite pledge < 40,000 must clamp to 40,000 (not fallback 50,000)');
      assert.equal(lowPledge.adjusted, true);
      assert.equal(normalizeCalcPledgeInput('', 50_000).value, 50_000);
      assert.equal(normalizeCalcPledgeInput(String(MAX_CONFIG_STAKE_ML + 1), 40_000).value, MAX_CONFIG_STAKE_ML);
      assert.equal(normalizeCalcPledgeInput('42000.4', 40_000).value, 42_000);

      assert.equal(normalizeCalcSelfDelegationInput('0.5').value, 1);
      assert.equal(normalizeCalcSelfDelegationInput('100.6').value, 101);
      assert.equal(normalizeCalcSelfDelegationInput('').value, 0);
      assert.equal(normalizeCalcSelfDelegationInput(String(MAX_CONFIG_STAKE_ML + 5)).value, MAX_CONFIG_STAKE_ML);

      assert.equal(normalizeCalcCostInput('125').value, 100);
      assert.equal(normalizeCalcCostInput('0.25').value, 0.25);
      assert.equal(normalizeCalcMarginInput('3.52').value, 3.5);
      assert.equal(normalizeCalcMarginInput('120').value, 100);

      results.push({
        suite: 'Validation & Normalization Helpers (Aligned with server.ts)',
        detail:
          'Verified launch threshold (40,025..100M), harvest threshold (1..10M), base price ($0.0001..$100k), and calculator pledge/self-delg/cost/margin clamping & rounding match backend bounds exactly.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Launch Ready vs. Deploy Mainnet Pool Breakdowns & 100% Margin Note
    // -------------------------------------------------------------------------
    const engine = new OrchestratorEngine();
    let baseState: OrchestratorState;
    try {
      baseState = structuredClone(engine.getState());
    } finally {
      engine.dispose();
    }

    const mainAddr = makeMainnetAddr('mtc', 0x55);
    const coldAddr = makeMainnetAddr('mtc', 0xaa);
    baseState.vault.mainWalletDepositAddress = mainAddr;
    baseState.vault.coldDecommissionAddress = coldAddr;
    baseState.vault.feeBufferPerPoolMl = 25;
    baseState.globalConfig.defaultPledgeMl = 45_000;
    baseState.globalConfig.defaultSelfDelegationMl = 100;
    baseState.globalConfig.defaultCostPerBlockMl = 2;
    baseState.globalConfig.defaultMarginRatioPct = 3.5;
    baseState.rewardStrategy.mode = 'hold_and_accumulate';
    baseState.rewardStrategy.customLaunchThresholdMl = 51_790;
    baseState.rewardStrategy.minLaunchThresholdMl = 40_025;
    baseState.rewardStrategy.launchSelfDelegationMl = 11_765;
    baseState.rewardStrategy.readyToLaunchPool = true;
    baseState.rewardStrategy.readyPoolsCount = 1;
    baseState.rewardStrategy.nextPoolReserveMl = 52_000;
    baseState.rewardStrategy.nextPoolProgressPct = 100;
    baseState.rewardStrategy.nextPoolNumber = 2;

    {
      const launchBd = buildLaunchReadyBreakdown(baseState);
      assert.equal(launchBd.pledgePerPoolMl, 40_000, 'Launch Ready Pool pledge must stay fixed at 40,000 ML');
      assert.equal(launchBd.selfDelegationPerPoolMl, 11_765);
      assert.equal(launchBd.feeBufferPerPoolMl, 25);
      assert.equal(launchBd.totalPerPoolMl, 51_790);
      assert.equal(launchBd.costPerBlockMl, 2);
      assert.equal(launchBd.marginRatioPct, 3.5);
      assert.equal(launchBd.hasColdAddress, true);

      const manualBd = buildManualDeployBreakdown(baseState);
      assert.equal(manualBd.pledgePerPoolMl, 45_000, 'Deploy Mainnet Pool must use saved defaultPledgeMl');
      assert.equal(manualBd.selfDelegationPerPoolMl, 100);
      assert.equal(manualBd.feeBufferPerPoolMl, 25);
      assert.equal(manualBd.totalPerPoolMl, 45_125);

      const diff = compareLaunchVsManualDeploy(baseState);
      assert.equal(diff.differsInPledge, true);
      assert.equal(diff.differsInSelfDelegation, true);
      assert.equal(diff.differsInAnyStake, true);

      // Aligned configuration should report no stake divergence
      const alignedState = structuredClone(baseState);
      alignedState.globalConfig.defaultPledgeMl = 40_000;
      alignedState.globalConfig.defaultSelfDelegationMl = 100;
      alignedState.rewardStrategy.customLaunchThresholdMl = 40_125;
      alignedState.rewardStrategy.launchSelfDelegationMl = 100;
      const alignedDiff = compareLaunchVsManualDeploy(alignedState);
      assert.equal(alignedDiff.differsInPledge, false);
      assert.equal(alignedDiff.differsInSelfDelegation, false);
      assert.equal(alignedDiff.differsInAnyStake, false);

      // 100% Margin Ratio contextual note detection
      const normalNote = getHundredPercentMarginHarvestNote(baseState);
      assert.equal(normalNote.show, false);

      const default100State = structuredClone(baseState);
      default100State.globalConfig.defaultMarginRatioPct = 100;
      const default100Note = getHundredPercentMarginHarvestNote(default100State);
      assert.equal(default100Note.show, true);
      assert.equal(default100Note.reason, 'default_only');
      assert.ok(default100Note.detail.includes('0 ML harvestable delegation rewards'));

      const pool100State = structuredClone(baseState);
      pool100State.pools = [makeMockPool({ marginRatioPct: 100 })];
      const pool100Note = getHundredPercentMarginHarvestNote(pool100State);
      assert.equal(pool100Note.show, true);
      assert.equal(pool100Note.reason, 'pools_only');
      assert.equal(pool100Note.affectedActivePoolCount, 1);

      const both100State = structuredClone(default100State);
      both100State.pools = [makeMockPool({ marginRatioPct: 100 })];
      const both100Note = getHundredPercentMarginHarvestNote(both100State);
      assert.equal(both100Note.show, true);
      assert.equal(both100Note.reason, 'default_and_pools');

      results.push({
        suite: 'Breakdown Builders, Divergence Detection & 100% Margin Note',
        detail:
          'Verified fixed 40,000 ML pledge + (threshold - 40,025) self-delegation for Launch Ready Pool, saved-defaults breakdown for Deploy Mainnet Pool, divergence flags, and 100% margin harvest note across all states.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: SSR Verification of Upgraded Confirmation Modals
    // -------------------------------------------------------------------------
    {
      const launchBd = buildLaunchReadyBreakdown(baseState);
      const manualBd = buildManualDeployBreakdown(baseState);
      const diff = compareLaunchVsManualDeploy(baseState);

      const launchModalHtml = renderToStaticMarkup(
        React.createElement(LaunchReadyConfirmModal, {
          open: true,
          breakdown: launchBd,
          comparison: diff,
          nextPoolNumber: 2,
          customLaunchThresholdMl: 51_790,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(launchModalHtml.includes('<dialog'), 'LaunchReadyConfirmModal must use native <dialog>');
      assert.ok(launchModalHtml.includes('aria-labelledby="launch-ready-modal-title"'));
      assert.ok(launchModalHtml.includes('Confirm Live Mainnet Launch (1 Pool)'));
      assert.ok(launchModalHtml.includes('Pool Count'));
      assert.ok(launchModalHtml.includes('1 pool (next: Pool #2)'));
      assert.ok(launchModalHtml.includes('Operator Pledge (Fixed)'));
      assert.ok(launchModalHtml.includes('40,000 ML'));
      assert.ok(launchModalHtml.includes('Self-Delegation (Auto-Grow)'));
      assert.ok(launchModalHtml.includes('11,765 ML'));
      assert.ok(launchModalHtml.includes('Fee Buffer'));
      assert.ok(launchModalHtml.includes('25 ML / pool'));
      assert.ok(launchModalHtml.includes('Cost per Block (Default)'));
      assert.ok(launchModalHtml.includes('2 ML'));
      assert.ok(launchModalHtml.includes('Margin Ratio (Default)'));
      assert.ok(launchModalHtml.includes('3.5%'));
      assert.ok(launchModalHtml.includes('Cold Decommission Dest'));
      assert.ok(launchModalHtml.includes('Uses Auto-Grow sizing'));

      // Missing cold address blocks Launch Ready confirmation
      const noColdState = structuredClone(baseState);
      noColdState.vault.coldDecommissionAddress = '';
      const noColdLaunchHtml = renderToStaticMarkup(
        React.createElement(LaunchReadyConfirmModal, {
          open: true,
          breakdown: buildLaunchReadyBreakdown(noColdState),
          comparison: compareLaunchVsManualDeploy(noColdState),
          nextPoolNumber: 2,
          customLaunchThresholdMl: 51_790,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(noColdLaunchHtml.includes('Not configured'));
      assert.ok(noColdLaunchHtml.includes('role="alert"'));
      assert.ok(/<button[^>]*disabled=""[^>]*>Confirm &amp; Launch<\/button>/.test(noColdLaunchHtml));

      const deployModalHtml = renderToStaticMarkup(
        React.createElement(DeployMainnetPoolConfirmModal, {
          open: true,
          breakdown: manualBd,
          comparison: diff,
          isAutoGrowActive: true,
          nextPoolNumber: 2,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(deployModalHtml.includes('<dialog'), 'DeployMainnetPoolConfirmModal must use native <dialog>');
      assert.ok(deployModalHtml.includes('Deploy New Live Mainnet Pool (Pool #2)'));
      assert.ok(deployModalHtml.includes('45,000 ML'));
      assert.ok(deployModalHtml.includes('100 ML'));
      assert.ok(deployModalHtml.includes('Fee Buffer'));
      assert.ok(deployModalHtml.includes('25 ML'));
      assert.ok(deployModalHtml.includes('45,125 ML'));
      assert.ok(deployModalHtml.includes('Cost per Block (Default)'));
      assert.ok(deployModalHtml.includes('Margin Ratio (Default)'));
      assert.ok(deployModalHtml.includes('Cold Decommission Dest'));
      assert.ok(deployModalHtml.includes('Uses your saved Defaults'));

      // Inline top-layer errorMessage renders visibly inside BOTH confirmation modals
      const launchErrHtml = renderToStaticMarkup(
        React.createElement(LaunchReadyConfirmModal, {
          open: true,
          breakdown: launchBd,
          comparison: diff,
          nextPoolNumber: 2,
          customLaunchThresholdMl: 51_790,
          busy: false,
          errorMessage: 'Hot wallet is locked — unlock before launching.',
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(launchErrHtml.includes('Hot wallet is locked — unlock before launching.'));

      const deployErrHtml = renderToStaticMarkup(
        React.createElement(DeployMainnetPoolConfirmModal, {
          open: true,
          breakdown: manualBd,
          comparison: diff,
          isAutoGrowActive: true,
          nextPoolNumber: 2,
          busy: false,
          errorMessage: 'Insufficient confirmed spendable balance.',
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(deployErrHtml.includes('Insufficient confirmed spendable balance.'));

      results.push({
        suite: 'Confirmation Modal SSR Verification (Launch Ready & Deploy Mainnet)',
        detail:
          'Verified native <dialog> modals display symmetric pre-broadcast breakdowns (pool count, pledge, self-delegation, 25 ML fee buffer, cost/block, margin, cold destination), inline error alerts inside the top layer, and disable confirm when Cold address is missing.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: CommandCenter SSR Verification (Overview Clarity, Thresholds & Calculator)
    // -------------------------------------------------------------------------
    {
      const noopAsync = async () => {};
      const advHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: baseState,
          advancedMode: true,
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
          onInstallCore: noopAsync,
          onStartCore: noopAsync,
          onStopCore: noopAsync,
          onRestartCore: noopAsync,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );

      // Launch Ready vs Deploy Mainnet clarity on Overview (and no duplicate stacked divergence banners when ready)
      assert.ok(advHtml.includes('Launch Ready Pool'));
      assert.ok(advHtml.includes('Deploy Mainnet Pool'));
      assert.ok(advHtml.includes('aria-describedby="launch-ready-btn-desc"'));
      assert.ok(advHtml.includes('aria-describedby="deploy-mainnet-btn-desc"'));
      assert.ok(advHtml.includes('Different stake size than Deploy Mainnet Pool'));
      assert.equal(
        advHtml.includes('Two launch paths differ in stake size'),
        false,
        'Avoid duplicate divergence banner in Section 2 when Section 1 Launch Ready banner is already shown'
      );
      assert.ok(advHtml.includes('Compare in Guide'));

      // When reserve is NOT yet ready, Section 2 sky divergence banner renders cleanly
      const notReadyState = structuredClone(baseState);
      notReadyState.rewardStrategy.readyToLaunchPool = false;
      const notReadyHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: notReadyState,
          advancedMode: false,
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
          onInstallCore: noopAsync,
          onStartCore: noopAsync,
          onStopCore: noopAsync,
          onRestartCore: noopAsync,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );
      assert.ok(notReadyHtml.includes('Two launch paths differ in stake size'));

      // HTML5 step attributes avoid false :user-invalid red borders on valid values (e.g. $0.085, 42000, 3.2%)
      assert.ok(/id="strategy-base-ml-price"[^>]*step="any"/.test(advHtml));
      assert.ok(/id="strategy-harvest-threshold"[^>]*step="any"/.test(advHtml));
      assert.ok(/id="calc-default-cost"[^>]*step="any"/.test(advHtml));
      assert.ok(/id="calc-default-margin"[^>]*step="0\.1"/.test(advHtml));
      assert.ok(/id="calc-default-pledge"[^>]*step="1"/.test(advHtml));
      assert.ok(/id="calc-default-self-delg"[^>]*step="1"/.test(advHtml));

      // Reward Strategy Parameters & Thresholds helper copy + labels
      assert.ok(advHtml.includes('for="strategy-max-pool-cap"'));
      assert.ok(advHtml.includes('Max pools Auto-Grow / Launch Ready Pool can scale to'));
      assert.ok(advHtml.includes('for="strategy-launch-threshold"'));
      assert.ok(advHtml.includes('40,025 ML = 40,000 ML pledge + 25 ML fee buffer'));
      assert.ok(advHtml.includes('for="strategy-harvest-threshold"'));
      assert.ok(advHtml.includes('delegation rewards'));
      assert.ok(advHtml.includes('for="strategy-base-ml-price"'));
      assert.ok(advHtml.includes('Reference price used for USD value estimates'));
      assert.equal(
        advHtml.includes('Saved Default Margin Ratio is 100%'),
        false,
        '100% margin harvest note must NOT appear when margin is 3.5%'
      );

      // Yield & Fee Calculator visual separation & scope note
      assert.ok(advHtml.includes('<fieldset'));
      assert.ok(advHtml.includes('What-If Simulation Only'));
      assert.ok(advHtml.includes('Not Saved'));
      assert.ok(advHtml.includes('Saved Default Pool Parameters'));
      assert.ok(advHtml.includes('What Save Default Parameters affects:'));
      assert.ok(advHtml.includes('never alters existing pools'));
      assert.ok(advHtml.includes('never deploys a pool'));

      // Verify 100% margin contextual note renders when Margin Ratio is 100%
      const margin100State = structuredClone(baseState);
      margin100State.globalConfig.defaultMarginRatioPct = 100;
      const margin100Html = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: margin100State,
          advancedMode: true,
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
          onInstallCore: noopAsync,
          onStartCore: noopAsync,
          onStopCore: noopAsync,
          onRestartCore: noopAsync,
          onNavigateTab: () => {},
        })
      );
      assert.ok(margin100Html.includes('Saved Default Margin Ratio is 100%'));
      assert.ok(margin100Html.includes('0 ML harvestable delegation rewards'));

      results.push({
        suite: 'CommandCenter SSR Verification (Overview Buttons, Thresholds & Calculator)',
        detail:
          'Verified button subtitles & divergence highlights, all 4 threshold helper descriptions, conditional 100% margin harvest note, and separated What-If vs Saved Default calculator fieldsets.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: OperatorGuideModal SSR Verification
    // -------------------------------------------------------------------------
    {
      const allGuideHtml = renderToStaticMarkup(
        React.createElement(OperatorGuideModal, {
          open: true,
          state: baseState,
          initialTopic: 'all',
          onClose: () => {},
          onNavigateTab: () => {},
          onOpenSetupWizard: () => {},
        })
      );
      assert.ok(allGuideHtml.includes('<dialog'));
      assert.ok(allGuideHtml.includes('aria-labelledby="operator-guide-title"'));
      assert.ok(allGuideHtml.includes('ML-PoolOps Operator Guide &amp; Quick Reference'));
      assert.ok(allGuideHtml.includes('1. Sweep to Main Wallet vs. Compound &amp; Grow Fleet'));
      assert.ok(allGuideHtml.includes('2. Launch Ready Pool vs. Deploy Mainnet Pool'));
      assert.ok(allGuideHtml.includes('3. Reward Strategy Thresholds vs. Yield Calculator Defaults'));
      assert.ok(allGuideHtml.includes('4. Cost/Margin Compounding vs. Harvestable Delegation Rewards'));
      assert.ok(allGuideHtml.includes('5. Cold Decommission &amp; Hot / Main / Cold Custody Safety'));
      assert.ok(allGuideHtml.includes('100% Margin Ratio effect:'));
      assert.ok(allGuideHtml.includes('Current settings differ:'));
      assert.ok(allGuideHtml.includes('Open 4-Step Setup Wizard'));

      // Topic filtering
      const filteredGuideHtml = renderToStaticMarkup(
        React.createElement(OperatorGuideModal, {
          open: true,
          state: baseState,
          initialTopic: 'launch-vs-deploy',
          onClose: () => {},
        })
      );
      assert.ok(filteredGuideHtml.includes('2. Launch Ready Pool vs. Deploy Mainnet Pool'));
      assert.equal(
        filteredGuideHtml.includes('5. Cold Decommission &amp; Hot / Main / Cold Custody Safety'),
        false,
        'Topic filter must isolate the selected guide topic'
      );

      results.push({
        suite: 'OperatorGuideModal SSR & Topic Filter Verification',
        detail:
          'Verified native <dialog> Operator Guide renders all 5 plain-English sections, live stake comparison callout, semantic comparison table, and topic filtering.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: Mainnet Safety Policy & Repo Hygiene Audit
    // -------------------------------------------------------------------------
    {
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'safety-user-data');
      const safetyEngine = new OrchestratorEngine();
      try {
        // Parameter saves must never deploy pools on Mainnet
        const saveRes = await safetyEngine.updateGlobalConfig({
          defaultPledgeMl: 50_000,
          defaultSelfDelegationMl: 500,
          defaultCostPerBlockMl: 3,
          defaultMarginRatioPct: 5,
        });
        assert.equal(saveRes.ok, true);
        assert.equal(
          safetyEngine.getState().pools.length,
          0,
          'Saving globalConfig defaults must NEVER deploy any Mainnet pool'
        );

        const tryScaleViaConfig = await safetyEngine.updateGlobalConfig({ targetPoolCount: 2 });
        assert.equal(
          tryScaleViaConfig.ok,
          false,
          'updateGlobalConfig must reject increasing targetPoolCount on Mainnet'
        );

        // Reward strategy must reject unconfirmed auto_launch and preserve manual_hold (Notify & Hold)
        const unconfirmedStratRes = safetyEngine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          customLaunchThresholdMl: 60_025,
        });
        assert.equal(unconfirmedStratRes.ok, false);
        assert.equal(
          safetyEngine.getState().rewardStrategy.launchBehavior,
          'manual_hold',
          'Mainnet must reject unconfirmed auto_launch and preserve manual_hold (Notify & Hold)'
        );
        const stratRes = safetyEngine.updateRewardStrategy({
          customLaunchThresholdMl: 60_025,
        });
        assert.equal(stratRes.ok, true);
        assert.equal(safetyEngine.getState().rewardStrategy.launchSelfDelegationMl, 20_000);
      } finally {
        safetyEngine.dispose();
      }

      // Source hygiene: LF-only, UTF-8 without BOM, zero forbidden legacy symbols, lazy-loaded OperatorGuideModal
      const checkedFiles = [
        'src/shared/overviewClarity.ts',
        'src/components/OperatorGuideModal.tsx',
        'src/components/CommandCenter.tsx',
        'src/App.tsx',
        'src/index.css',
        'scripts/verify-overview-clarity.ts',
      ];
      for (const rel of checkedFiles) {
        const full = path.join(repoRoot, rel);
        const buf = fs.readFileSync(full);
        assert.ok(
          !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
          `${rel} must be UTF-8 without BOM`
        );
        assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only`);
        if (!rel.startsWith('scripts/')) {
          const text = buf.toString('utf8');
          assert.equal(/\bUserGuide\b/.test(text), false, `${rel} must not reference removed UserGuide`);
          assert.equal(/\bHoverHelpProvider\b/.test(text), false, `${rel} must not reference removed HoverHelpProvider`);
          assert.equal(/\bNoviceTerm\b/.test(text), false, `${rel} must not reference removed NoviceTerm`);
        }
      }

      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      assert.ok(
        /lazy\(\s*\(\)\s*=>\s*import\(\s*['"]\.\/components\/OperatorGuideModal['"]\s*\)/.test(appSrc),
        'App.tsx must lazy-load OperatorGuideModal'
      );
      assert.ok(appSrc.includes('Operator Guide'), 'App.tsx must expose Operator Guide button');

      results.push({
        suite: 'Mainnet Safety Policies, Lazy Loading & LF/BOM Hygiene',
        detail:
          'Confirmed parameter saves never deploy pools, Mainnet enforces manual_hold, OperatorGuideModal is React.lazy code-split, zero forbidden symbols exist, and all modified files are LF/no-BOM UTF-8.',
      });
    }

    console.log('\n=== ML-PoolOps Overview Clarity & Operator Guide Verification ===');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}\n         ${r.detail}`);
    }
    console.log(`\nALL ${results.length}/${results.length} OVERVIEW CLARITY SUITES PASSED.\n`);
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

runOverviewClaritySuite().catch((err) => {
  console.error('\n[FAIL] Overview clarity verification failed:', err);
  process.exit(1);
});
