import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AutoTrimConfirmModal,
  CommandCenter,
} from '../src/components/CommandCenter.tsx';
import { OperatorGuideModal } from '../src/components/OperatorGuideModal.tsx';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import {
  ATOMS_PER_ML,
  AUTO_TRIM_DEFAULT_THRESHOLD_ML,
  AUTO_TRIM_MAX_THRESHOLD_ML,
  AUTO_TRIM_MIN_THRESHOLD_ML,
  computeAutoFillCapMlForPool,
  computeAutoTrimPlanAtoms,
  computePoolFillHeadroomAtoms,
  OrchestratorEngine,
} from '../src/server/orchestratorEngine.ts';
import { mlToAtomsFloor } from '../src/server/orchestratorMath.ts';
import { encodeBech32m } from '../src/shared/bech32.ts';
import { validateAutoTrimThresholdInput } from '../src/shared/overviewClarity.ts';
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

async function startMockRpcServer(
  handler: (
    method: string,
    params: unknown
  ) => Promise<Record<string, unknown>> | Record<string, unknown>
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', async () => {
      let id: unknown = 1;
      try {
        const parsed = JSON.parse(raw) as { id?: unknown; method?: string; params?: unknown };
        id = parsed.id ?? 1;
        const reply = await handler(String(parsed.method || ''), parsed.params);
        if (typeof reply.__httpStatus === 'number') {
          res.writeHead(reply.__httpStatus, { 'Content-Type': 'text/plain' });
          res.end(String(reply.__httpBody || 'Simulated HTTP transport error'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          })
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function getFreeLoopbackPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

function makeSeededPool(overrides: Partial<StakingPool> = {}): StakingPool {
  const poolAddr = makeMainnetAddr('mpool', 0x41);
  const coldAddr = makeMainnetAddr('mtc', 0xaa);
  const delgAddr = makeMainnetAddr('mdelg', 0x51);
  const now = new Date().toISOString();
  return {
    id: 'pool-1',
    poolAddress: poolAddr,
    label: 'Pool #1',
    state: 'STAKING_ACTIVE',
    pledgeMl: 40_000,
    initialPledgeMl: 40_000,
    compoundedPledgeRewardsMl: 0,
    externalDelegatedMl: 0,
    totalStakeMl: 599_990,
    effectiveBalanceMl: 599_990,
    saturationPct: 99.99,
    yieldDilutionPct: 0,
    costPerBlockMl: 2,
    marginRatioPct: 100,
    coldDecommissionAddress: coldAddr,
    selfDelegation: {
      enabled: true,
      delegationId: delgAddr,
      stakedMl: 559_990,
      pendingRewardsMl: 0,
      totalHarvestedMl: 0,
      lastHarvestAt: null,
    },
    oversaturationThresholdPct: 105,
    holdPolicy: { type: 'days', days: 7 },
    holdRemainingSeconds: null,
    lastSaturationConfirmedAtMs: Date.now(),
    unbondingBlocksRemaining: 0,
    unbondingTotalBlocks: 7200,
    blocksSigned: 10,
    createdAt: now,
    lastUpdatedAt: now,
    ...overrides,
  };
}

async function runSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-autotrim-'));
  const prevEnv = {
    ML_POOLOPS_DATA_ROOT: process.env.ML_POOLOPS_DATA_ROOT,
    ML_POOLOPS_USER_DATA_DIR: process.env.ML_POOLOPS_USER_DATA_DIR,
    ML_POOLOPS_OFFLINE_TEST_MODE: process.env.ML_POOLOPS_OFFLINE_TEST_MODE,
    MINTLAYER_NODE_RPC_URL: process.env.MINTLAYER_NODE_RPC_URL,
    MINTLAYER_WALLET_RPC_URL: process.env.MINTLAYER_WALLET_RPC_URL,
    MINTLAYER_INDEXER_URL: process.env.MINTLAYER_INDEXER_URL,
  };

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
    process.env.MINTLAYER_NODE_RPC_URL = 'http://127.0.0.1:1';
    process.env.MINTLAYER_WALLET_RPC_URL = 'http://127.0.0.1:1';
    process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

    // -------------------------------------------------------------------------
    // SUITE 1: Exact BigInt Auto-Trim Math, Zero-Oscillation Proof & Validators
    // -------------------------------------------------------------------------
    {
      // Exact boundary: excess === threshold (1,000 ML) at 100% cap (599,990 ML)
      const exactPlan = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 600_990,
        liveDelegationAtoms: mlToAtomsFloor(559_990),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 105,
        autoTrimThresholdMl: 1_000,
      });
      assert.equal(exactPlan.capMl, 599_990);
      assert.equal(exactPlan.shouldTrim, true);
      assert.equal(exactPlan.useFullSweep, false);
      assert.equal(exactPlan.trimMl, 1_000);
      assert.equal(exactPlan.skipReason, 'none');

      // 0.01 ML below threshold -> must NOT trim
      const belowPlan = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 600_989.99,
        liveDelegationAtoms: mlToAtomsFloor(559_990),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 105,
        autoTrimThresholdMl: 1_000,
      });
      assert.equal(belowPlan.shouldTrim, false);
      assert.equal(belowPlan.skipReason, 'below_threshold');

      // Tighter pool oversaturation threshold (85%) overrides 100% target saturation
      const tightOversatPlan = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 511_500,
        liveDelegationAtoms: mlToAtomsFloor(400_000),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 85,
        autoTrimThresholdMl: 1_000,
      });
      const expectedTightCap = computeAutoFillCapMlForPool(100, 85);
      assert.equal(tightOversatPlan.capMl, expectedTightCap);
      assert.equal(tightOversatPlan.shouldTrim, true);
      assert.equal(tightOversatPlan.trimMl, Number((511_500 - expectedTightCap).toFixed(6)));

      // Zero-oscillation invariant across all cap & fractional stake combinations:
      // post-trim poolTotalStakeMl must ALWAYS leave Auto-Fill headroom === 0n.
      for (const [satPct, oversatPct, totalMl, delgMl, threshMl] of [
        [100, 105, 600_990.789123, 559_990, 1_000],
        [100, 100, 601_234.56, 559_990, 1_000],
        [95, 105, 575_000.45, 500_000, 500],
        [90, 105, 545_000.99, 450_000, 1_000],
        [80, 90, 485_000.12, 400_000, 250],
        [100, 105, 602_500, 800, 1_000], // final full sweep remainder <= excess
      ] as const) {
        const p = computeAutoTrimPlanAtoms({
          poolTotalStakeMl: totalMl,
          liveDelegationAtoms: mlToAtomsFloor(delgMl),
          targetSaturationPct: satPct,
          oversaturationThresholdPct: oversatPct,
          autoTrimThresholdMl: threshMl,
        });
        assert.equal(p.shouldTrim, true, `Expected trim for sat=${satPct}, total=${totalMl}`);
        const postTotalMl = Number((totalMl - p.trimMl).toFixed(6));
        const headroom = computePoolFillHeadroomAtoms(postTotalMl, satPct, oversatPct, 0n);
        assert.equal(
          headroom.remainingAtoms,
          0n,
          `Zero-oscillation failed: postTotal=${postTotalMl} left headroom ${headroom.remainingMl} ML for sat=${satPct}`
        );
      }

      // Final remainder <= excess triggers staking_sweep_delegation (useFullSweep: true)
      const finalDrain = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 601_500,
        liveDelegationAtoms: mlToAtomsFloor(450.5),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 105,
        autoTrimThresholdMl: 1_000,
      });
      assert.equal(finalDrain.shouldTrim, true);
      assert.equal(finalDrain.useFullSweep, true);
      assert.equal(finalDrain.trimMl, 450.5);

      // Sub-1 ML remaining self-delegation is suppressed as dust
      const dustDrain = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 601_500,
        liveDelegationAtoms: mlToAtomsFloor(0.75),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 105,
        autoTrimThresholdMl: 1_000,
      });
      assert.equal(dustDrain.shouldTrim, false);
      assert.equal(dustDrain.skipReason, 'below_min_unit');

      // Zero self-delegation skips cleanly
      const noDelg = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 605_000,
        liveDelegationAtoms: 0n,
        targetSaturationPct: 100,
        oversaturationThresholdPct: 105,
        autoTrimThresholdMl: 1_000,
      });
      assert.equal(noDelg.shouldTrim, false);
      assert.equal(noDelg.skipReason, 'no_self_delegation');

      // Conservative stale-cache downward adjustment prevents over-trimming when live delg dropped
      const staleAdjusted = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 601_200, // cached total before 500 ML unstake reflected
        liveDelegationAtoms: mlToAtomsFloor(559_490),
        cachedDelegationAtoms: mlToAtomsFloor(559_990), // 500 ML already left on-chain
        targetSaturationPct: 100,
        oversaturationThresholdPct: 105,
        autoTrimThresholdMl: 1_000,
      });
      // Adjusted total = 600,700 -> excess 710 ML < 1,000 ML -> must NOT trim
      assert.equal(staleAdjusted.shouldTrim, false);
      assert.equal(staleAdjusted.skipReason, 'below_threshold');

      // Sub-1 ML oversaturation rescue (allowMinUnitRescue: true):
      // 599,990.80 ML = 100.00% >= 100% oversaturation threshold, excess = 0.80 ML < 1 ML -> trims exact 1 ML
      // with ZERO Auto-Fill oscillation (postTotal = 599,989.80 ML -> raw headroom 0.20 ML < 1 ML -> 0n)!
      const sub1RescuePartial = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 599_990.8,
        liveDelegationAtoms: mlToAtomsFloor(559_990),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 100,
        autoTrimThresholdMl: 1,
        allowMinUnitRescue: true,
      });
      assert.equal(sub1RescuePartial.shouldTrim, true);
      assert.equal(sub1RescuePartial.useFullSweep, false);
      assert.equal(sub1RescuePartial.trimMl, 1);
      assert.equal(
        computePoolFillHeadroomAtoms(599_989.8, 100, 100, 0n).remainingAtoms,
        0n,
        'Sub-1 ML rescue must leave 0n Auto-Fill headroom (zero oscillation)'
      );

      // Exact 1 ML remaining self-delegation during sub-1 ML rescue uses staking_sweep_delegation
      const sub1RescueExactSweep = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 599_990.8,
        liveDelegationAtoms: ATOMS_PER_ML,
        targetSaturationPct: 100,
        oversaturationThresholdPct: 100,
        autoTrimThresholdMl: 1,
        allowMinUnitRescue: true,
      });
      assert.equal(sub1RescueExactSweep.shouldTrim, true);
      assert.equal(sub1RescueExactSweep.useFullSweep, true);
      assert.equal(sub1RescueExactSweep.trimMl, 1);

      // Dust-only (< 1 ML) self-delegation at 599,990.80 ML returns below_min_unit (so Cold Decommission isn't deadlocked!)
      const sub1RescueDust = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 599_990.8,
        liveDelegationAtoms: mlToAtomsFloor(0.5),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 100,
        autoTrimThresholdMl: 1,
        allowMinUnitRescue: true,
      });
      assert.equal(sub1RescueDust.shouldTrim, false);
      assert.equal(sub1RescueDust.skipReason, 'below_min_unit');

      // Below oversaturation (599,990.50 ML = 99.99% < 100%) must NOT trigger min-unit rescue
      const sub1BelowOversat = computeAutoTrimPlanAtoms({
        poolTotalStakeMl: 599_990.5,
        liveDelegationAtoms: mlToAtomsFloor(559_990),
        targetSaturationPct: 100,
        oversaturationThresholdPct: 100,
        autoTrimThresholdMl: 1,
        allowMinUnitRescue: true,
      });
      assert.equal(sub1BelowOversat.shouldTrim, false);
      assert.equal(sub1BelowOversat.skipReason, 'below_threshold');

      // Shared UI validator parity
      assert.equal(validateAutoTrimThresholdInput('', 1_000).ok, false);
      assert.equal(validateAutoTrimThresholdInput('abc', 1_000).ok, false);
      assert.equal(validateAutoTrimThresholdInput('0.5', 1_000).ok, false);
      assert.equal(validateAutoTrimThresholdInput('0', 1_000).ok, false);
      assert.equal(validateAutoTrimThresholdInput('600000', 1_000).ok, false);
      const vSmall = validateAutoTrimThresholdInput('2.556', 1_000);
      assert.equal(vSmall.ok, true);
      if (vSmall.ok) assert.equal(vSmall.value, 2.56);
      const vWhole = validateAutoTrimThresholdInput('1500.4', 1_000);
      assert.equal(vWhole.ok, true);
      if (vWhole.ok) assert.equal(vWhole.value, 1_500);

      results.push({
        suite: 'BigInt Auto-Trim Math, Zero-Oscillation Proof & Shared Validators',
        detail:
          'Verified exact threshold boundaries, 100%/95%/90%/80% & tight oversaturation caps, zero Auto-Fill oscillation, full-sweep remainder switching, dust suppression, stale-cache downward protection, and shared UI validator parity.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Opt-In Contract, Atomic Validation, Persistence & Sweep Guard
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite2-profile');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        const rs0 = engine.getState().rewardStrategy;
        assert.equal(rs0.autoTrimExcessSelfDelegationEnabled, false, 'Must default OFF');
        assert.equal(rs0.autoTrimThresholdMl, AUTO_TRIM_DEFAULT_THRESHOLD_ML);
        assert.equal(rs0.autoTrimTotalTrimmedMl, 0);
        assert.equal(rs0.autoTrimLastTrimmedAt, null);

        // Atomic rejection on invalid type / out-of-range threshold (must not partially mutate!)
        const badBool = engine.updateRewardStrategy({
          autoTrimExcessSelfDelegationEnabled: 'yes' as unknown as boolean,
          autoTrimThresholdMl: 2_000,
        });
        assert.equal(badBool.ok, false);
        assert.equal(badBool.statusCode, 400);
        assert.equal(engine.getState().rewardStrategy.autoTrimThresholdMl, 1_000);

        for (const badThr of [0, -10, 0.5, AUTO_TRIM_MAX_THRESHOLD_ML + 1, Number.NaN]) {
          const r = engine.updateRewardStrategy({ autoTrimThresholdMl: badThr });
          assert.equal(r.ok, false, `Expected rejection for threshold=${badThr}`);
          assert.equal(r.statusCode, 400);
        }

        // Cannot enable Auto-Trim while in sweep_to_wallet
        assert.equal(engine.updateRewardStrategy({ mode: 'sweep_to_wallet' }).ok, true);
        const sweepReject = engine.updateRewardStrategy({
          autoTrimExcessSelfDelegationEnabled: true,
          autoTrimThresholdMl: 2_500,
        });
        assert.equal(sweepReject.ok, false);
        assert.equal(sweepReject.statusCode, 400);
        assert.equal(engine.getState().rewardStrategy.autoTrimExcessSelfDelegationEnabled, false);
        assert.equal(
          engine.getState().rewardStrategy.autoTrimThresholdMl,
          1_000,
          'Atomic validation must not mutate threshold when enabling in sweep_to_wallet fails'
        );

        // Updating threshold alone while in sweep_to_wallet IS allowed
        assert.equal(engine.updateRewardStrategy({ autoTrimThresholdMl: 2_500 }).ok, true);
        assert.equal(engine.getState().rewardStrategy.autoTrimThresholdMl, 2_500);

        // Atomically switching to auto_fill_pools + enabling Auto-Trim succeeds
        const enableRes = engine.updateRewardStrategy({
          mode: 'auto_fill_pools',
          autoTrimExcessSelfDelegationEnabled: true,
          autoTrimThresholdMl: 1_250,
          maxPoolCap: 5,
        });
        assert.equal(enableRes.ok, true);
        assert.equal(engine.getState().rewardStrategy.autoTrimExcessSelfDelegationEnabled, true);
        assert.equal(engine.getState().rewardStrategy.autoTrimThresholdMl, 1_250);
      } finally {
        engine.dispose();
      }

        // Restart persistence check
      const engineReloaded = new OrchestratorEngine();
      try {
        const rsReload = engineReloaded.getState().rewardStrategy;
        assert.equal(rsReload.mode, 'auto_fill_pools');
        assert.equal(rsReload.autoTrimExcessSelfDelegationEnabled, true);
        assert.equal(rsReload.autoTrimThresholdMl, 1_250);

        // Auto-Fallback when maxPoolCap is reached with saturated pool MUST turn OFF Auto-Trim
        // while preserving autoTrimThresholdMl
        const internalReload = engineReloaded as unknown as { state: OrchestratorState };
        internalReload.state.pools = [
          makeSeededPool({
            id: 'pool-fallback-1',
            totalStakeMl: 599_990,
            saturationPct: 99.99,
          }),
        ];
        assert.equal(engineReloaded.updateRewardStrategy({ maxPoolCap: 1 }).ok, true);
        assert.equal(engineReloaded.getState().rewardStrategy.mode, 'sweep_to_wallet');
        assert.equal(
          engineReloaded.getState().rewardStrategy.autoTrimExcessSelfDelegationEnabled,
          false,
          'Auto-Fallback to sweep_to_wallet must turn OFF Auto-Trim'
        );
        assert.equal(
          engineReloaded.getState().rewardStrategy.autoTrimThresholdMl,
          1_250,
          'Auto-Fallback must preserve autoTrimThresholdMl'
        );

        // Re-enable in hold_and_accumulate, then explicit switch to sweep_to_wallet turns OFF Auto-Trim
        assert.equal(
          engineReloaded.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            maxPoolCap: 3,
            autoTrimExcessSelfDelegationEnabled: true,
          }).ok,
          true
        );
        assert.equal(
          engineReloaded.getState().rewardStrategy.autoTrimExcessSelfDelegationEnabled,
          true
        );
        assert.equal(engineReloaded.updateRewardStrategy({ mode: 'sweep_to_wallet' }).ok, true);
        assert.equal(
          engineReloaded.getState().rewardStrategy.autoTrimExcessSelfDelegationEnabled,
          false
        );
        assert.equal(engineReloaded.getState().rewardStrategy.autoTrimThresholdMl, 1_250);
      } finally {
        engineReloaded.dispose();
      }

      // Fail-closed hydration: tampered disk profile with sweep_to_wallet + autoTrim=true must hydrate OFF
      const profilePath = path.join(dataDir, 'user-profile.json');
      const rawProf = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as Record<string, unknown>;
      rawProf.rewardStrategyMode = 'sweep_to_wallet';
      rawProf.autoTrimExcessSelfDelegationEnabled = true;
      fs.writeFileSync(profilePath, JSON.stringify(rawProf, null, 2), 'utf8');
      const engineTampered = new OrchestratorEngine();
      try {
        assert.equal(engineTampered.getState().rewardStrategy.mode, 'sweep_to_wallet');
        assert.equal(
          engineTampered.getState().rewardStrategy.autoTrimExcessSelfDelegationEnabled,
          false,
          'Fail-closed boot hydration must force autoTrim OFF in sweep_to_wallet'
        );
      } finally {
        engineTampered.dispose();
      }

      results.push({
        suite: 'Opt-In Contract, Atomic Validation, Persistence & Fail-Closed Sweep Guard',
        detail:
          'Verified default OFF, atomic 400 rejections, sweep_to_wallet enable block & auto-disable, threshold preservation, restart persistence, and fail-closed hydration.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: Live Mainnet Autopilot End-to-End (100% Margin, Rescue, Mixed, Sweep, Timeout, Eviction)
    // -------------------------------------------------------------------------
    {
      const hotAddr = makeMainnetAddr('mtc', 0x11);
      const mainAddr = makeMainnetAddr('mtc', 0x22);
      const coldAddr = makeMainnetAddr('mtc', 0x33);
      const pool1Addr = makeMainnetAddr('mpool', 0x61);
      const delg1Addr = makeMainnetAddr('mdelg', 0x71);
      const pool2Addr = makeMainnetAddr('mpool', 0x62);
      const delg2Addr = makeMainnetAddr('mdelg', 0x72);

      let spendableMl = 50;
      let chainTipHeight = 860_100;
      let pool1StakerBalMl = 41_250; // 40,000 pledge + 1,250 compounded pledge rewards (100% margin)
      let pool1DelgBalMl = 559_990; // total = 601,240 ML (> 599,990 cap by 1,250 ML!)
      let pool1MarginPct = 100;
      let includePool2 = false;
      let pool2DelgBalMl = 10_000; // Pool #2 unfilled at 50,000 ML total
      let walletLocked = false;
      let nextWithdrawMode: 'ok' | 'timeout' | 'error' = 'ok';
      let nextTxId = 'a1'.repeat(32);
      let txLookupState: 'in_mempool' | 'confirmed' | 'not_found' = 'in_mempool';
      const withdrawCalls: Array<{ address: string; amount: string; delegation_id: string }> = [];
      const sweepCalls: Array<{ destination_address: string; delegation_id: string }> = [];
      const stakeCalls: Array<{ amount: string; delegation_id: string }> = [];
      const decommCalls: Array<unknown> = [];

      const mockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') {
          return {
            result: {
              wallet_id: 'w-autotrim',
              account_names: ['default'],
              is_encrypted: walletLocked,
              is_locked: walletLocked,
            },
          };
        }
        if (method === 'account_balance') {
          return {
            result: {
              coins: { decimal: String(spendableMl) },
              locked_coins: { decimal: '0' },
            },
          };
        }
        if (method === 'address_show') {
          return { result: [{ address: hotAddr }] };
        }
        if (method === 'staking_status') {
          return { result: 'Staking' };
        }
        if (method === 'staking_list_pools') {
          const pools: Array<Record<string, unknown>> = [
            {
              pool_id: pool1Addr,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: String(pool1StakerBalMl) },
              balance: { decimal: String(pool1StakerBalMl + pool1DelgBalMl) },
              cost_per_block: { decimal: '2' },
              margin_ratio_per_thousand: `${pool1MarginPct}%`,
              decommission_key: coldAddr,
            },
          ];
          if (includePool2) {
            pools.push({
              pool_id: pool2Addr,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40000' },
              balance: { decimal: String(40_000 + pool2DelgBalMl) },
              cost_per_block: { decimal: '2' },
              margin_ratio_per_thousand: '100%',
              decommission_key: coldAddr,
            });
          }
          return { result: pools };
        }
        if (method === 'delegation_list_ids') {
          const delgs: Array<Record<string, unknown>> = [];
          if (pool1DelgBalMl > 0) {
            delgs.push({
              pool_id: pool1Addr,
              delegation_id: delg1Addr,
              balance: { decimal: String(pool1DelgBalMl) },
            });
          }
          if (includePool2 && pool2DelgBalMl > 0) {
            delgs.push({
              pool_id: pool2Addr,
              delegation_id: delg2Addr,
              balance: { decimal: String(pool2DelgBalMl) },
            });
          }
          return { result: delgs };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids_paginated') {
          return { result: { block_ids: [], next_cursor: null } };
        }
        if (method === 'utxo_list_owned') return { result: [] };
        if (method === 'delegation_withdraw') {
          const p = (params ?? {}) as {
            address?: string;
            amount?: { decimal?: string };
            delegation_id?: string;
          };
          withdrawCalls.push({
            address: String(p.address || ''),
            amount: String(p.amount?.decimal || ''),
            delegation_id: String(p.delegation_id || ''),
          });
          if (nextWithdrawMode === 'timeout') {
            return { error: { code: -32000, message: 'RPC request timed out after 30000ms' } };
          }
          if (nextWithdrawMode === 'error') {
            return { error: { code: -32000, message: 'Simulated daemon rejection' } };
          }
          return { result: { tx_id: nextTxId, fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_sweep_delegation') {
          const p = (params ?? {}) as {
            destination_address?: string;
            delegation_id?: string;
          };
          sweepCalls.push({
            destination_address: String(p.destination_address || ''),
            delegation_id: String(p.delegation_id || ''),
          });
          return { result: { tx_id: nextTxId, fee: { decimal: '0.01' } } };
        }
        if (method === 'delegation_stake') {
          const p = (params ?? {}) as { amount?: { decimal?: string }; delegation_id?: string };
          stakeCalls.push({
            amount: String(p.amount?.decimal || ''),
            delegation_id: String(p.delegation_id || ''),
          });
          return { result: { tx_id: 'f9'.repeat(32), fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_decommission_pool_request') {
          decommCalls.push(params);
          return { result: { transaction: '400100' } };
        }
        if (method === 'transaction_get') {
          if (txLookupState === 'not_found') {
            return { error: { code: -32000, message: 'Transaction not found' } };
          }
          if (txLookupState === 'confirmed') {
            return { result: { state: { confirmed: { block_height: 860_100 } } } };
          }
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });

      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: chainTipHeight, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const s3Dir = path.join(tempRoot, 'suite3-mainnet');
      process.env.ML_POOLOPS_USER_DATA_DIR = s3Dir;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

      const engine = new OrchestratorEngine();
      try {
        const internal = engine as unknown as {
          state: OrchestratorState;
          walletLockState: 'unlocked' | 'locked' | 'unknown';
          mainnetAutopilotService: {
            stepMainnetAutopilot: () => Promise<void>;
            autoTrimExcessSelfDelegationUnlocked: () => Promise<{
              ok: boolean;
              trimmedCount: number;
              totalTrimmedMl: number;
              skippedReason?: string;
            }>;
          };
        };

        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 5,
            autoFillTargetSaturationPct: 100,
            autoFillMinBatchMl: 100,
            autoTrimExcessSelfDelegationEnabled: false,
            autoTrimThresholdMl: 1_000,
          }).ok,
          true
        );

        // Seed Pool #1 (100% margin, 40k pledge + 1,250 compounded + 559,990 self-delg = 601,240 ML)
        await engine.syncLiveMainnetFromWalletRpc(true);
        internal.walletLockState = 'unlocked';
        internal.state.liveDaemonWallet.walletOpen = true;
        internal.state.liveDaemonWallet.walletLocked = false;
        internal.state.liveDaemonWallet.primaryDepositAddress = hotAddr;
        const p1 = internal.state.pools.find((p) => p.poolAddress === pool1Addr);
        assert.ok(p1, 'Pool #1 must sync from mock wallet');
        p1.selfDelegation.stakedMl = 559_990;
        p1.selfDelegation.pendingRewardsMl = 0;

        // 3a. Disabled by default -> 0 trims even with Autopilot ON
        internal.state.autopilotEnabled = true;
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 0, 'Auto-Trim OFF must not dispatch delegation_withdraw');

        // 3b. Enable Auto-Trim, but Autopilot OFF -> 0 trims
        assert.equal(
          engine.updateRewardStrategy({ autoTrimExcessSelfDelegationEnabled: true }).ok,
          true
        );
        internal.state.autopilotEnabled = false;
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 0, 'Autopilot OFF must not dispatch Auto-Trim');

        // 3c. Turn Autopilot ON with 100%-margin Pool #1 at 601,240 ML -> trims exact 1,250 ML to PC Staging Wallet!
        internal.state.autopilotEnabled = true;
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 1, 'Expected exactly 1 Auto-Trim delegation_withdraw');
        assert.equal(
          withdrawCalls[0].address,
          hotAddr,
          'Auto-Trim MUST route strictly to PC Staging Wallet (not Main Wallet)'
        );
        assert.equal(withdrawCalls[0].delegation_id, delg1Addr);
        assert.equal(withdrawCalls[0].amount, '1250');
        assert.equal(stakeCalls.length, 0, 'Auto-Fill must NOT re-stake into trimmed pool');

        const p1AfterTrim = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.equal(p1AfterTrim.state, 'STAKING_ACTIVE', 'Pool must stay active after Auto-Trim');
        assert.equal(p1AfterTrim.totalStakeMl, 599_990, 'Pool must be pinned right at 599,990 ML cap');
        assert.equal(p1AfterTrim.saturationPct, 99.99);
        assert.equal(p1AfterTrim.selfDelegation.stakedMl, 558_740);
        assert.equal(p1AfterTrim.selfDelegation.pendingUnstakeTxId, nextTxId);
        assert.equal(p1AfterTrim.selfDelegation.pendingUnstakeIsAutoTrim, true);
        assert.equal(engine.getState().rewardStrategy.autoTrimTotalTrimmedMl, 1_250);
        assert.ok(engine.getState().rewardStrategy.autoTrimLastTrimmedAt);

        // Verify tax ledger logged delegation_unstake (NOT taxable reward_harvest!) + unbonding lock queued
        const ledger1 = engine.getState().taxLedger;
        assert.ok(
          ledger1.some(
            (ev) =>
              ev.eventType === 'delegation_unstake' &&
              ev.mlAmount === 1_250 &&
              ev.destinationAddress === hotAddr &&
              ev.txHash === nextTxId
          ),
          '100%-margin Auto-Trim must record delegation_unstake ledger row'
        );
        assert.equal(
          ledger1.some((ev) => ev.eventType === 'reward_harvest' && ev.txHash === nextTxId),
          false,
          '100%-margin Auto-Trim with 0 pendingRewardsMl must NOT record taxable reward_harvest'
        );
        assert.ok(
          (engine.getState().unbondingLocks ?? []).some(
              (lk) =>
                lk.kind === 'delegation_unstake' &&
                lk.txHash === nextTxId &&
                lk.amountMl === 1_250 &&
                lk.destinationAddress === hotAddr
            ),
          'Auto-Trim must queue 7,200-block delegation_unstake unbonding lock'
        );

        // 3d. Next tick while tx is still in mempool -> NO duplicate trim!
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 1, 'Pending mempool trim must prevent duplicate trim');

        // 3e. Confirm tx on-chain -> pendingUnstakeTxId clears cleanly
        pool1DelgBalMl = 558_740;
        txLookupState = 'confirmed';
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        const p1Confirmed = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.equal(p1Confirmed.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p1Confirmed.selfDelegation.pendingUnstakeIsAutoTrim, null);
        assert.equal(p1Confirmed.totalStakeMl, 599_990);

        // 3f. Works identically in hold_and_accumulate (Auto-Fill OFF) + OVERSATURATED_HOLD expired-hold rescue!
        assert.equal(engine.updateRewardStrategy({ mode: 'hold_and_accumulate' }).ok, true);
        pool1StakerBalMl = 42_760; // +1,510 ML more compounded rewards -> total 601,500 ML
        const p1Mut = internal.state.pools.find((p) => p.poolAddress === pool1Addr)!;
        p1Mut.oversaturationThresholdPct = 100;
        p1Mut.state = 'OVERSATURATED_HOLD';
        p1Mut.holdPolicy = { type: 'days', days: 1 };
        p1Mut.oversaturatedSinceWallMs = Date.now() - 2 * 86_400_000;
        p1Mut.oversaturationDeadlineMs = Date.now() - 1_000; // EXPIRED!
        p1Mut.holdRemainingSeconds = 0;
        nextTxId = 'b2'.repeat(32);
        txLookupState = 'in_mempool';

        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommCalls.length,
          0,
          'Auto-Trim must rescue expired OVERSATURATED_HOLD pool BEFORE initiating Cold Decommission'
        );
        assert.equal(withdrawCalls.length, 2, 'Auto-Trim must run in hold_and_accumulate mode');
        assert.equal(withdrawCalls[1].amount, '1510');
        const p1Rescued = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.equal(
          p1Rescued.state,
          'STAKING_ACTIVE',
          'Auto-Trim dropping pool below 100% must immediately reset OVERSATURATED_HOLD to STAKING_ACTIVE'
        );
        assert.equal(p1Rescued.oversaturationDeadlineMs, null);
        assert.equal(engine.getState().rewardStrategy.autoTrimTotalTrimmedMl, 2_760);

        // 3g. Eviction rollback of auto-trim tx restores stakedMl AND decrements autoTrimTotalTrimmedMl!
        txLookupState = 'not_found';
        p1Mut.selfDelegation.pendingUnstakeStartedAt = new Date(Date.now() - 240_000).toISOString();
        await engine.syncLiveMainnetFromWalletRpc(true);
        const p1RolledBack = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.equal(p1RolledBack.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p1RolledBack.selfDelegation.stakedMl, 558_740);
        assert.equal(
          engine.getState().rewardStrategy.autoTrimTotalTrimmedMl,
          1_250,
          'Evicted Auto-Trim tx must roll back autoTrimTotalTrimmedMl cleanly'
        );

        // 3h. Low spendable gas UTXO (< 0.02 ML) defers partial delegation_withdraw cleanly
        spendableMl = 0.01;
        p1Mut.oversaturationThresholdPct = 105;
        p1Mut.state = 'STAKING_ACTIVE';
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          withdrawCalls.length,
          2,
          'Partial Auto-Trim must defer cleanly when PC Staging Wallet has < 0.02 ML gas UTXO'
        );

        // 3i. Final remainder full sweep (liveDelg <= excess) uses staking_sweep_delegation even with 0 ML gas UTXO!
        spendableMl = 0;
        pool1StakerBalMl = 601_050; // compounded pledge now > 600k!
        pool1DelgBalMl = 450; // only 450 ML self-delegation remains (< 1,510 ML excess)
        p1Mut.selfDelegation.stakedMl = 450;
        p1Mut.selfDelegation.pendingRewardsMl = 0;
        nextTxId = 'c3'.repeat(32);
        txLookupState = 'in_mempool';
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          sweepCalls.length,
          1,
          'When remaining self-delegation <= excess, Auto-Trim must use staking_sweep_delegation'
        );
        assert.equal(sweepCalls[0].destination_address, hotAddr);
        assert.equal(sweepCalls[0].delegation_id, delg1Addr);
        assert.equal(engine.getState().rewardStrategy.autoTrimTotalTrimmedMl, 1_700);
        pool1DelgBalMl = 0;
        txLookupState = 'confirmed';
        await engine.syncLiveMainnetFromWalletRpc(true);

        // 3j. Mixed rewards + principal (Margin 3.5%, pendingRewards=300 < harvestThreshold=5000, excess=1200)
        //     -> rewards-first splits 300 ML reward_harvest + 900 ML delegation_unstake!
        spendableMl = 25;
        pool1MarginPct = 3.5;
        pool1StakerBalMl = 50_000;
        pool1DelgBalMl = 550_890; // establish principal baseline first
        p1Mut.marginRatioPct = 3.5;
        assert.equal(engine.updateRewardStrategy({ harvestThresholdMl: 5_000 }).ok, true);
        await engine.syncLiveMainnetFromWalletRpc(true);
        // Accrue +300 ML rewards over 200 blocks (Year 4: 85 ML/block) -> total = 601,190 -> excess = 1,200 ML
        chainTipHeight = 860_300;
        pool1DelgBalMl = 551_190;
        nextTxId = 'd4'.repeat(32);
        txLookupState = 'in_mempool';
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 3);
        assert.equal(withdrawCalls[2].amount, '1200');
        const ledgerMixed = engine.getState().taxLedger;
        assert.ok(
          ledgerMixed.some(
            (ev) =>
              ev.eventType === 'reward_harvest' &&
              ev.mlAmount === 300 &&
              ev.txHash === nextTxId
          ),
          'Mixed Auto-Trim must log accrued rewards portion as reward_harvest'
        );
        assert.ok(
          ledgerMixed.some(
            (ev) =>
              ev.eventType === 'delegation_unstake' &&
              ev.mlAmount === 900 &&
              ev.txHash === nextTxId
          ),
          'Mixed Auto-Trim must log principal portion as delegation_unstake'
        );
        pool1DelgBalMl = 549_990;
        txLookupState = 'confirmed';
        await engine.syncLiveMainnetFromWalletRpc(true);

        // 3k. Ambiguous RPC timeout -> sets hold-off, blocks duplicate retry, reconciles totalTrimmed on drop!
        pool1StakerBalMl = 51_500; // total = 601,490 -> excess = 1,500 ML
        p1Mut.selfDelegation.stakedMl = 549_990;
        p1Mut.selfDelegation.pendingRewardsMl = 0;
        nextWithdrawMode = 'timeout';
        const trimmedBeforeTimeout = engine.getState().rewardStrategy.autoTrimTotalTrimmedMl;
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 4);
        const p1TimedOut = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.equal(p1TimedOut.selfDelegation.pendingUnstakeAmbiguousTimeout, true);
        assert.equal(p1TimedOut.selfDelegation.pendingUnstakeIsAutoTrim, true);
        assert.equal(
          engine.getState().rewardStrategy.autoTrimTotalTrimmedMl,
          trimmedBeforeTimeout,
          'Ambiguous timeout must not optimistically credit autoTrimTotalTrimmedMl before drop'
        );
        // Next tick while timed out -> 0 duplicate RPCs!
        nextWithdrawMode = 'ok';
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, 4, 'Ambiguous timeout hold-off must block duplicate retry');
        // On-chain balance actually dropped by 1,500 ML -> sync reconciles & credits autoTrimTotalTrimmedMl!
        pool1DelgBalMl = 548_490;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          engine.getState().pools.find((p) => p.poolAddress === pool1Addr)?.selfDelegation
            .pendingUnstakeTxId,
          null
        );
        assert.equal(
          engine.getState().rewardStrategy.autoTrimTotalTrimmedMl,
          trimmedBeforeTimeout + 1_500,
          'Reconciling timed-out Auto-Trim balance drop must credit autoTrimTotalTrimmedMl'
        );

        // 3l. Stale saturation data (> 5m old) & locked wallet must skip cleanly
        pool1StakerBalMl = 53_000; // excess again
        p1Mut.lastSaturationConfirmedAtMs = Date.now() - 400_000;
        const staleRes = await internal.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked();
        assert.equal(staleRes.trimmedCount, 0);
        assert.equal(staleRes.skippedReason, 'no_eligible_pool');

        p1Mut.lastSaturationConfirmedAtMs = Date.now();
        walletLocked = true;
        internal.walletLockState = 'locked';
        internal.state.liveDaemonWallet.walletLocked = true;
        const lockedRes = await internal.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked();
        assert.equal(lockedRes.trimmedCount, 0);
        assert.equal(lockedRes.skippedReason, 'wallet_locked_or_closed');

        // 3m. Multi-pool flow: Pool #1 trimmed above cap -> Auto-Fill routes spendable Staging ML
        //     ONLY into unfilled Pool #2, NEVER back into Pool #1!
        walletLocked = false;
        internal.walletLockState = 'unlocked';
        internal.state.liveDaemonWallet.walletLocked = false;
        includePool2 = true;
        spendableMl = 500;
        pool1MarginPct = 100;
        pool1StakerBalMl = 53_000; // +1,500 ML excess over 599,990 when combined with 548,490 delg -> 601,490
        pool1DelgBalMl = 548_490;
        pool2DelgBalMl = 10_000;
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            autoFillTargetSaturationPct: 100,
            autoFillMinBatchMl: 100,
            autoTrimExcessSelfDelegationEnabled: true,
            autoTrimThresholdMl: 1_000,
          }).ok,
          true
        );
        nextWithdrawMode = 'ok';
        nextTxId = 'e5'.repeat(32);
        txLookupState = 'in_mempool';
        const withdrawsBefore3m = withdrawCalls.length;
        const stakesBefore3m = stakeCalls.length;
        await internal.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawCalls.length, withdrawsBefore3m + 1, 'Pool #1 must trim excess 1,500 ML');
        assert.equal(withdrawCalls[withdrawCalls.length - 1].delegation_id, delg1Addr);
        assert.equal(withdrawCalls[withdrawCalls.length - 1].amount, '1500');
        assert.equal(
          stakeCalls.length,
          stakesBefore3m + 1,
          'Auto-Fill must stake spendable Staging ML into unfilled Pool #2'
        );
        assert.equal(
          stakeCalls[stakeCalls.length - 1].delegation_id,
          delg2Addr,
          'Auto-Fill must target ONLY Pool #2, NEVER re-staking into trimmed Pool #1'
        );
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }

      results.push({
        suite: 'Live Mainnet Autopilot Auto-Trim E2E (100% Margin, Rescue, Mixed, Full Sweep, Timeout & Eviction)',
        detail:
          'Verified 100%-margin excess trim to PC Staging Wallet, zero Auto-Fill re-stake oscillation, mempool dedupe & confirmation, hold_and_accumulate support, expired OVERSATURATED_HOLD rescue, eviction rollback, low-gas deferral, 0-gas full sweep, rewards-first split, ambiguous timeout reconciliation, and stale/locked guards.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: Express HTTP Route (/api/reward-strategy) End-to-End
    // -------------------------------------------------------------------------
    {
      const httpPort = await getFreeLoopbackPort();
      const srvMockWallet = await startMockRpcServer(async (method) => {
        if (method === 'wallet_info') {
          return { result: { wallet_id: 'w-srv', account_names: ['default'] } };
        }
        if (method === 'account_balance') {
          return {
            result: {
              coins: { decimal: '100' },
              locked_coins: { decimal: '0' },
            },
          };
        }
        if (method === 'staking_status') return { result: 'NotStaking' };
        if (method === 'staking_list_pools') return { result: [] };
        if (method === 'delegation_list_ids') return { result: [] };
        return { result: null };
      });
      const srvMockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 860_200, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 6 };
        return { result: null };
      });

      const token = 'test-autotrim-session-token-256bit-value';
      const srvUserData = path.join(tempRoot, 'suite4-server-data');
      fs.mkdirSync(srvUserData, { recursive: true });

      const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'server.ts')], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PORT: String(httpPort),
          NODE_ENV: 'production',
          ML_DESKTOP_SESSION_TOKEN: token,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: srvUserData,
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: srvMockNode.url,
          MINTLAYER_WALLET_RPC_URL: srvMockWallet.url,
          MINTLAYER_INDEXER_URL: 'http://127.0.0.1:1',
        },
        stdio: 'pipe',
      });

      const base = `http://127.0.0.1:${httpPort}`;
      const headers = {
        'Content-Type': 'application/json',
        'X-PoolOps-HUD': '1',
        'X-PoolOps-Desktop-Token': token,
      };
      try {
        let ready = false;
        for (let i = 0; i < 60; i++) {
          try {
            const probe = await fetch(`${base}/api/state`, { headers });
            if (probe.ok) {
              ready = true;
              break;
            }
          } catch {
            // wait for startup
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        assert.ok(ready, 'Isolated Express server must become ready');

        // Valid enable + custom threshold in auto_fill_pools -> HTTP 200
        const okRes = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            mode: 'auto_fill_pools',
            autoTrimExcessSelfDelegationEnabled: true,
            autoTrimThresholdMl: 2_000,
          }),
        });
        assert.equal(okRes.status, 200);
        const okJson = (await okRes.json()) as OrchestratorState;
        assert.equal(okJson.rewardStrategy.autoTrimExcessSelfDelegationEnabled, true);
        assert.equal(okJson.rewardStrategy.autoTrimThresholdMl, 2_000);

        // Invalid payloads -> HTTP 400
        for (const badPayload of [
          { autoTrimExcessSelfDelegationEnabled: 'true' },
          { autoTrimExcessSelfDelegationEnabled: 1 },
          { autoTrimThresholdMl: 0 },
          { autoTrimThresholdMl: -1 },
          { autoTrimThresholdMl: 600_000 },
          { autoTrimThresholdMl: 'not-a-number' },
          { mode: 'sweep_to_wallet', autoTrimExcessSelfDelegationEnabled: true },
        ]) {
          const badRes = await fetch(`${base}/api/reward-strategy`, {
            method: 'POST',
            headers,
            body: JSON.stringify(badPayload),
          });
          assert.equal(
            badRes.status,
            400,
            `Expected HTTP 400 for payload ${JSON.stringify(badPayload)}, got ${badRes.status}`
          );
        }

        // Disable cleanly -> HTTP 200
        const offRes = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ autoTrimExcessSelfDelegationEnabled: false }),
        });
        assert.equal(offRes.status, 200);
        const offJson = (await offRes.json()) as OrchestratorState;
        assert.equal(offJson.rewardStrategy.autoTrimExcessSelfDelegationEnabled, false);
        assert.equal(offJson.rewardStrategy.autoTrimThresholdMl, 2_000);
      } finally {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 300));
        await srvMockWallet.close();
        await srvMockNode.close();
      }

      results.push({
        suite: 'Express HTTP Route (/api/reward-strategy) End-to-End Validation',
        detail:
          'Verified live HTTP 200 for Auto-Trim enable/threshold/disable and strict HTTP 400 rejections for non-boolean flags, out-of-range thresholds, and sweep_to_wallet enabling.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: React SSR UI Verification, Companion Telemetry & LF/BOM Hygiene
    // -------------------------------------------------------------------------
    {
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'suite5-ssr');
      process.env.MINTLAYER_NODE_RPC_URL = 'http://127.0.0.1:1';
      process.env.MINTLAYER_WALLET_RPC_URL = 'http://127.0.0.1:1';
      const ssrEngine = new OrchestratorEngine();
      const ssrCompanion = new PoolOpsCompanionService(ssrEngine, 49125);
      let baseState: OrchestratorState;
      try {
        assert.equal(
          ssrEngine.updateWalletAddresses(
            makeMainnetAddr('mtc', 0x22),
            makeMainnetAddr('mtc', 0x33)
          ).ok,
          true
        );
        assert.equal(
          ssrEngine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 5,
            autoTrimExcessSelfDelegationEnabled: true,
            autoTrimThresholdMl: 1_500,
          }).ok,
          true
        );
        const ssrInternal = ssrEngine as unknown as { state: OrchestratorState };
        ssrInternal.state.rewardStrategy.autoTrimTotalTrimmedMl = 3_250;
        ssrInternal.state.rewardStrategy.autoTrimLastTrimmedAt = '2026-06-15T12:00:00.000Z';

        // Live runtime Companion /api/poolops/v1/health payload verification (not just static grep!)
        const healthPayload = ssrCompanion.buildHealthPayload() as {
          telemetry?: { reward_strategy?: Record<string, unknown> };
        };
        const compRs = healthPayload.telemetry?.reward_strategy;
        assert.ok(compRs, 'Companion health payload must include telemetry.reward_strategy');
        assert.equal(compRs.auto_trim_enabled, true);
        assert.equal(compRs.auto_trim_threshold_ml, 1_500);
        assert.equal(compRs.auto_trim_total_trimmed_ml, 3_250);
        assert.equal(compRs.auto_trim_last_trimmed_at, '2026-06-15T12:00:00.000Z');
        baseState = ssrEngine.getState();
      } finally {
        ssrCompanion.dispose();
        ssrEngine.dispose();
      }

      const poolSeed = makeSeededPool({
        totalStakeMl: 601_000,
        saturationPct: 100.16,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x51),
          stakedMl: 559_990,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
          pendingUnstakeTxId: 'aa'.repeat(32),
          pendingUnstakeAmountMl: 1_010,
          pendingUnstakeIsAutoTrim: true,
        },
      });
      baseState.pools = [poolSeed];
      baseState.autopilotEnabled = false;
      baseState.rewardStrategy.autoTrimTotalTrimmedMl = 3_250;
      // Simulate a lower unfilled-pool autoFillTargetCapMl (e.g. 509,992 ML) to prove global 100% cap
      // copy still accurately displays ~599,990 ML instead of leaking the unfilled pool's 85% cap.
      baseState.rewardStrategy.autoFillTargetCapMl = 509_992;

      const noopAsync = async () => true;
      const noopVoid = async () => undefined;
      const ccHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: baseState,
          advancedMode: true,
          onUpdateRewardStrategy: noopAsync,
          onLaunchReadyPool: noopAsync,
          onCreateMainnetPoolConfirmed: noopAsync,
          onRefreshLiveMlPrice: noopVoid,
          onRefreshIndexer: noopVoid,
          onUpdateGlobalConfig: noopAsync,
          onApplyOptimalPreset: noopAsync,
          onApplyFairMarketPreset: noopAsync,
          onUpdatePoolPolicy: noopAsync,
          onFleetStakingAction: noopAsync,
          onPoolAction: noopAsync,
          onTopUpPoolSelfDelegation: noopAsync,
          onUnstakePoolSelfDelegation: noopAsync,
          onInstallCore: noopVoid,
          onStartCore: noopVoid,
          onStopCore: noopVoid,
          onRestartCore: noopVoid,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );

      // Exact 2 role="switch" invariant preserved
      const switches = ccHtml.match(/<button[^>]*role="switch"[^>]*>/g) ?? [];
      assert.equal(switches.length, 2, 'Must preserve exactly 2 role="switch" toggles');
      assert.ok(ccHtml.includes('id="strategy-autotrim-toggle"'));
      assert.ok(ccHtml.includes('Auto-Trim Excess Self-Delegation Above Cap'));
      assert.ok(ccHtml.includes('Trimmed 3,250 ML'));
      assert.ok(ccHtml.includes('Auto-Trim is armed'));
      assert.ok(ccHtml.includes('Trim Excess &gt;=:'));
      assert.ok(ccHtml.includes('Custom: 1,500 ML'));
      assert.ok(ccHtml.includes('~599,990 ML'), '100% global cap label must display ~599,990 ML');
      assert.ok(
        !ccHtml.includes('exceeds 100% cap (~509,992 ML)'),
        'Global 100% cap label must NOT leak another pool&#39;s tighter 85% cap'
      );
      assert.ok(ccHtml.includes('Pending Auto-Trim: -1,010 ML awaiting confirmation'));
      assert.ok(ccHtml.includes('Auto-Fill Existing Pools Parameters'));
      assert.ok(ccHtml.includes('id="strategy-autotrim-threshold"'));
      assert.ok(ccHtml.includes('Auto-Trim Excess Threshold'));
      assert.ok(ccHtml.includes('step="any"'));

      // Basic mode (advancedMode=false) in hold_and_accumulate renders inline Threshold + Cap quick controls
      const holdBasicState = structuredClone(baseState);
      holdBasicState.rewardStrategy.mode = 'hold_and_accumulate';
      holdBasicState.rewardStrategy.autoTrimThresholdMl = 1_000;
      const holdBasicHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: holdBasicState,
          advancedMode: false,
          onUpdateRewardStrategy: noopAsync,
          onLaunchReadyPool: noopAsync,
          onCreateMainnetPoolConfirmed: noopAsync,
          onRefreshLiveMlPrice: noopVoid,
          onRefreshIndexer: noopVoid,
          onUpdateGlobalConfig: noopAsync,
          onApplyOptimalPreset: noopAsync,
          onApplyFairMarketPreset: noopAsync,
          onUpdatePoolPolicy: noopAsync,
          onFleetStakingAction: noopAsync,
          onPoolAction: noopAsync,
          onTopUpPoolSelfDelegation: noopAsync,
          onUnstakePoolSelfDelegation: noopAsync,
          onInstallCore: noopVoid,
          onStartCore: noopVoid,
          onStopCore: noopVoid,
          onRestartCore: noopVoid,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );
      assert.equal((holdBasicHtml.match(/<button[^>]*role="switch"[^>]*>/g) ?? []).length, 2);
      assert.ok(holdBasicHtml.includes('Trim Excess &gt;=:'));
      assert.ok(holdBasicHtml.includes('500 ML'));
      assert.ok(holdBasicHtml.includes('1,000 ML'));
      assert.ok(holdBasicHtml.includes('Cap:'));
      assert.ok(holdBasicHtml.includes('90%'));
      assert.ok(holdBasicHtml.includes('100%'));

      // Hidden in sweep_to_wallet
      const sweepState = structuredClone(baseState);
      sweepState.rewardStrategy.mode = 'sweep_to_wallet';
      sweepState.rewardStrategy.autoTrimExcessSelfDelegationEnabled = false;
      const sweepHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: sweepState,
          advancedMode: false,
          onUpdateRewardStrategy: noopAsync,
          onLaunchReadyPool: noopAsync,
          onCreateMainnetPoolConfirmed: noopAsync,
          onRefreshLiveMlPrice: noopVoid,
          onRefreshIndexer: noopVoid,
          onUpdateGlobalConfig: noopAsync,
          onApplyOptimalPreset: noopAsync,
          onApplyFairMarketPreset: noopAsync,
          onUpdatePoolPolicy: noopAsync,
          onFleetStakingAction: noopAsync,
          onPoolAction: noopAsync,
          onTopUpPoolSelfDelegation: noopAsync,
          onUnstakePoolSelfDelegation: noopAsync,
          onInstallCore: noopVoid,
          onStartCore: noopVoid,
          onStopCore: noopVoid,
          onRestartCore: noopVoid,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );
      assert.equal(sweepHtml.includes('id="strategy-autotrim-toggle"'), false);

      // AutoTrimConfirmModal SSR check
      const modalHtml = renderToStaticMarkup(
        React.createElement(AutoTrimConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          autoTrimThresholdMl: 1_500,
          stagingWalletAddress: makeMainnetAddr('mtc', 0x11),
          autopilotEnabled: false,
          busy: false,
          errorMessage: 'Sample trim modal error.',
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(modalHtml.includes('<dialog'));
      assert.ok(modalHtml.includes('Confirm Enable Auto-Trim Excess Self-Delegation'));
      assert.ok(modalHtml.includes('599,990 ML'));
      assert.ok(modalHtml.includes('1,500 ML'));
      assert.ok(modalHtml.includes('601,490 ML'));
      assert.ok(modalHtml.includes('7,200 blocks'));
      assert.ok(modalHtml.includes('Autopilot is currently OFF'));
      assert.ok(modalHtml.includes('Sample trim modal error.'));

      // OperatorGuideModal documents Auto-Trim + 100% Margin Ratio guidance
      const guideHtml = renderToStaticMarkup(
        React.createElement(OperatorGuideModal, {
          open: true,
          state: baseState,
          initialTopic: 'all',
          onClose: () => {},
        })
      );
      assert.ok(guideHtml.includes('Auto-Trim Excess Self-Delegation Above Cap'));
      assert.ok(guideHtml.includes('100% Margin Ratio effect:'));

      // App.tsx Autopilot modal discloses Auto-Trim; companionInterop.ts exports telemetry
      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      assert.ok(appSrc.includes('autoTrimExcessSelfDelegationEnabled'));
      assert.ok(appSrc.includes('Auto-Trim Excess Self-Delegation:'));
      const compSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'server', 'companionInterop.ts'),
        'utf8'
      );
      assert.ok(compSrc.includes('auto_trim_enabled'));
      assert.ok(compSrc.includes('auto_trim_threshold_ml'));
      assert.ok(compSrc.includes('auto_trim_total_trimmed_ml'));
      assert.ok(compSrc.includes('auto_trim_last_trimmed_at'));

      // Release pipeline & CI sync + LF/UTF-8 no-BOM hygiene across all touched files
      const releasePrepSrc = fs.readFileSync(
        path.join(repoRoot, 'scripts', 'release-prep.mjs'),
        'utf8'
      );
      assert.ok(releasePrepSrc.includes("'scripts/verify-auto-trim-excess.ts'"));
      const pkgSrc = fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8');
      assert.ok(pkgSrc.includes('scripts/verify-auto-trim-excess.ts'));

      const touchedFiles = [
        'src/shared/types.ts',
        'src/shared/collapsibleSections.ts',
        'src/server/orchestratorMath.ts',
        'src/shared/overviewClarity.ts',
        'src/server/userDataStore.ts',
        'src/server/coldDecommissionService.ts',
        'src/server/mainnetSyncService.ts',
        'src/server/mainnetAutopilotService.ts',
        'src/server/orchestratorEngine.ts',
        'src/server/companionInterop.ts',
        'server.ts',
        'src/lib/api.ts',
        'src/components/TopSummaryRibbon.tsx',
        'src/components/CommandCenter.tsx',
        'src/App.tsx',
        'src/components/OperatorGuideModal.tsx',
        'scripts/verify-auto-trim-excess.ts',
        'scripts/release-prep.mjs',
        '.github/workflows/ci.yml',
        'package.json',
        'README.md',
        'SECURITY.md',
      ];
      for (const rel of touchedFiles) {
        const buf = fs.readFileSync(path.join(repoRoot, rel));
        assert.ok(
          !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
          `${rel} must be UTF-8 without BOM`
        );
        assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only`);
      }

      results.push({
        suite: 'React SSR UI, Runtime Companion Telemetry, Release Pipeline & LF/BOM Hygiene',
        detail:
          'Verified runtime Companion buildHealthPayload auto_trim_* fields, CommandCenter toggle & Basic Mode quick controls (preserving 2 role="switch" controls), global cap consistency, Pending Auto-Trim pool card label, Advanced threshold input, modals, guide, App.tsx disclosure, and LF/no-BOM across all 22 files.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: Deep Adversarial Regressions (Multi-Delegation Slot Switch & Cascade,
    //          Stale External Indexer Defense, Expired-Hold Below-Threshold & Priority
    //          Rescue, and Single-UTXO Multi-Pool Partial Trim Gas Re-Probe)
    // -------------------------------------------------------------------------
    {
      const hotAddr = makeMainnetAddr('mtc', 0x81);
      const mainAddr = makeMainnetAddr('mtc', 0x82);
      const coldAddr = makeMainnetAddr('mtc', 0x83);
      const pAddr1 = makeMainnetAddr('mpool', 0x91);
      const pAddr2 = makeMainnetAddr('mpool', 0x92);
      const pAddr3 = makeMainnetAddr('mpool', 0x93);
      const pAddr4 = makeMainnetAddr('mpool', 0x94);
      const dAddr1A = makeMainnetAddr('mdelg', 0xa1);
      const dAddr1B = makeMainnetAddr('mdelg', 0xa2);
      const dAddr2 = makeMainnetAddr('mdelg', 0xa3);
      const dAddr3 = makeMainnetAddr('mdelg', 0xa4);
      const dAddr4 = makeMainnetAddr('mdelg', 0xa5);

      let s6SpendableMl = 50;
      let s6SingleUtxoMode = false;
      let s6Pools: Array<Record<string, unknown>> = [];
      let s6Delgs: Array<Record<string, unknown>> = [];
      let s6IdxBalanceByPool: Record<string, string> = {};
      let s6TxState: 'in_mempool' | 'confirmed' = 'in_mempool';
      let s6TxSeq = 1;
      const s6Withdraws: Array<{ amount: string; delegation_id: string }> = [];
      const s6Sweeps: Array<{ delegation_id: string }> = [];
      const s6Decomms: Array<unknown> = [];

      const s6Wallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') {
          return {
            result: {
              wallet_id: 'w-s6',
              account_names: ['default'],
              is_encrypted: false,
              is_locked: false,
            },
          };
        }
        if (method === 'account_balance') {
          return {
            result: {
              coins: { decimal: String(s6SpendableMl) },
              locked_coins: { decimal: '0' },
            },
          };
        }
        if (method === 'address_show') return { result: [{ address: hotAddr }] };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'staking_list_pools') return { result: s6Pools };
        if (method === 'delegation_list_ids') return { result: s6Delgs };
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids_paginated') {
          return { result: { block_ids: [], next_cursor: null } };
        }
        if (method === 'utxo_list_owned') return { result: [] };
        if (method === 'delegation_withdraw') {
          const p = (params ?? {}) as { amount?: { decimal?: string }; delegation_id?: string };
          s6Withdraws.push({
            amount: String(p.amount?.decimal || ''),
            delegation_id: String(p.delegation_id || ''),
          });
          if (s6SingleUtxoMode) {
            s6SpendableMl = 0; // Single UTXO consumed in mempool
          }
          const hex = String(s6TxSeq++).padStart(2, '0').repeat(32);
          return { result: { tx_id: hex, fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_sweep_delegation') {
          const p = (params ?? {}) as { delegation_id?: string };
          s6Sweeps.push({ delegation_id: String(p.delegation_id || '') });
          const hex = String(s6TxSeq++).padStart(2, '0').repeat(32);
          return { result: { tx_id: hex, fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_decommission_pool_request') {
          s6Decomms.push(params);
          return { result: { transaction: '400100' } };
        }
        if (method === 'transaction_get') {
          if (s6TxState === 'confirmed') {
            return { result: { state: { confirmed: { block_height: 860_500 } } } };
          }
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });

      const s6Node = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 860_500, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const s6Indexer = http.createServer((req, res) => {
        const urlStr = req.url || '';
        const poolMatch = /\/api\/v2\/pool\/(mpool1[a-z0-9]+)/i.exec(urlStr);
        if (poolMatch) {
          const pId = poolMatch[1];
          const idxBal = s6IdxBalanceByPool[pId];
          if (idxBal) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                pool_id: pId,
                staker_balance: { decimal: '41250' },
                balance: { decimal: idxBal },
                cost_per_block: { decimal: '2' },
                margin_ratio_per_thousand: '100%',
                decommissioned: false,
              })
            );
            return;
          }
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      });
      await new Promise<void>((resolve) => s6Indexer.listen(0, '127.0.0.1', resolve));
      const s6IndexerPort = (s6Indexer.address() as net.AddressInfo).port;

      const s6Dir = path.join(tempRoot, 'suite6-adversarial');
      process.env.ML_POOLOPS_USER_DATA_DIR = s6Dir;
      process.env.MINTLAYER_NODE_RPC_URL = s6Node.url;
      process.env.MINTLAYER_WALLET_RPC_URL = s6Wallet.url;
      process.env.MINTLAYER_INDEXER_URL = `http://127.0.0.1:${s6IndexerPort}`;

      const eng6 = new OrchestratorEngine();
      try {
        const int6 = eng6 as unknown as {
          state: OrchestratorState;
          walletLockState: 'unlocked' | 'locked' | 'unknown';
          mainnetAutopilotService: {
            stepMainnetAutopilot: () => Promise<void>;
            autoTrimExcessSelfDelegationUnlocked: (opts?: {
              rescuePoolIds?: ReadonlySet<string>;
            }) => Promise<{
              ok: boolean;
              trimmedCount: number;
              totalTrimmedMl: number;
              deferredDueToTickCapPoolIds: string[];
              skippedReason?: string;
            }>;
          };
        };

        assert.equal(eng6.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal(
          eng6.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 10,
            autoFillTargetSaturationPct: 100,
            autoTrimExcessSelfDelegationEnabled: true,
            autoTrimThresholdMl: 1_000,
          }).ok,
          true
        );
        int6.state.autopilotEnabled = true;
        int6.walletLockState = 'unlocked';
        int6.state.liveDaemonWallet.walletOpen = true;
        int6.state.liveDaemonWallet.walletLocked = false;
        int6.state.liveDaemonWallet.primaryDepositAddress = hotAddr;

        // 6A: Multi-delegation slot switch MUST NOT classify sibling slot principal as taxable rewards!
        s6Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '41250' },
            balance: { decimal: '601240' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        // Preferred dAddr1A dropped to 0 externally while sibling dAddr1B holds 559,990 ML!
        s6Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559990' } },
        ];
        int6.state.pools = [
          makeSeededPool({
            id: 's6a-pool',
            poolAddress: pAddr1,
            label: 'Pool #1',
            pledgeMl: 40_000,
            compoundedPledgeRewardsMl: 1_250,
            totalStakeMl: 601_240,
            saturationPct: 100.2,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 500, // Old slot A's small balance — MUST NOT become slot B's principal baseline!
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const res6a = await int6.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked();
        assert.equal(res6a.trimmedCount, 1);
        assert.equal(res6a.totalTrimmedMl, 1_250);
        const p6a = eng6.getState().pools.find((p) => p.poolAddress === pAddr1)!;
        assert.equal(p6a.selfDelegation.delegationId, dAddr1B);
        assert.equal(
          p6a.selfDelegation.stakedMl,
          558_740,
          'Switching to sibling slot B must treat slot B balance as principal (559,990 - 1,250 = 558,740)'
        );
        assert.equal(
          p6a.selfDelegation.pendingRewardsMl,
          0,
          'Switching to sibling slot B must NEVER turn 558k principal into fake taxable pendingRewardsMl'
        );
        assert.equal(
          eng6.getState().taxLedger.some((ev) => ev.eventType === 'reward_harvest'),
          false,
          'Slot-switch Auto-Trim must NOT log taxable reward_harvest on principal'
        );

        // 6B: Active pool with 2 non-zero Account-0 delegations (dAddr1A=500 + dAddr1B=559,490, total=601,490)
        //     -> Sync preserves 0 externalDelegatedMl & exact 601,490 totalStakeMl; Tick 1 sweeps 500 ML on A;
        //        Confirm + Tick 2 cascades to B and partially trims remaining 1,000 ML to pin at 599,990!
        s6Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '41500' },
            balance: { decimal: '601490' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s6Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '500' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        int6.state.pools = [
          makeSeededPool({
            id: 's6b-pool',
            poolAddress: pAddr1,
            label: 'Pool #1',
            pledgeMl: 40_000,
            compoundedPledgeRewardsMl: 1_500,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 500,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const sweepsBefore6b = s6Sweeps.length;
        const withdrawsBefore6b = s6Withdraws.length;
        s6TxState = 'in_mempool';
        await eng6.syncLiveMainnetFromWalletRpc(true);
        const p6bSynced = eng6.getState().pools.find((p) => p.poolAddress === pAddr1)!;
        assert.equal(p6bSynced.externalDelegatedMl, 0, 'Secondary own slot must not be misattributed as external');
        assert.equal(p6bSynced.selfDelegation.stakedMl, 500);
        assert.equal(p6bSynced.secondarySelfDelegationMl, 559_490);
        assert.equal(p6bSynced.totalStakeMl, 601_490, 'Multi-delegation totalStakeMl must include secondary slot');

        await int6.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s6Sweeps.length, sweepsBefore6b + 1, 'Tick 1 must sweep full 500 ML on slot A');
        assert.equal(s6Sweeps[s6Sweeps.length - 1].delegation_id, dAddr1A);
        const p6bAfterSweepA = eng6.getState().pools.find((p) => p.poolAddress === pAddr1)!;
        assert.equal(p6bAfterSweepA.totalStakeMl, 600_990, 'Post-sweep totalStakeMl must retain slot B (600,990 ML)');

        // Confirm slot A = 0 -> sync clears pendingUnstake, next tick cascades to slot B and trims remaining 1,000 ML!
        s6Pools[0].balance = { decimal: '600990' };
        s6Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        s6TxState = 'confirmed';
        await eng6.syncLiveMainnetFromWalletRpc(true);
        s6TxState = 'in_mempool';
        await int6.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s6Withdraws.length, withdrawsBefore6b + 1, 'Tick 2 must cascade partial trim onto slot B');
        assert.equal(s6Withdraws[s6Withdraws.length - 1].delegation_id, dAddr1B);
        assert.equal(s6Withdraws[s6Withdraws.length - 1].amount, '1000');
        const p6bPinned = eng6.getState().pools.find((p) => p.poolAddress === pAddr1)!;
        assert.equal(p6bPinned.totalStakeMl, 599_990, 'Cascade trim on slot B must pin pool at exact 599,990 ML');
        assert.equal(p6bPinned.secondarySelfDelegationMl, 0);

        // 6C: Stale external indexer returning 601,240 AFTER local node confirms 599,990 MUST NOT cause double-trim!
        s6Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '41250' },
            balance: { decimal: '599990' }, // Local node already reflects confirmed trim!
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s6Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '558740' } }];
        s6IdxBalanceByPool = { [pAddr1]: '601240' }; // External explorer API still lagged at pre-trim 601,240!
        s6TxState = 'confirmed';
        const withdrawsBefore6c = s6Withdraws.length;
        await int6.mainnetAutopilotService.stepMainnetAutopilot();
        const p6c = eng6.getState().pools.find((p) => p.poolAddress === pAddr1)!;
        assert.equal(
          p6c.externalDelegatedMl,
          0,
          'Live Core v1.5.x local staking_list_pools.balance (599,990) must beat stale external indexer (601,240)'
        );
        assert.equal(p6c.totalStakeMl, 599_990);
        assert.equal(
          s6Withdraws.length,
          withdrawsBefore6c,
          'Stale external indexer must NEVER trigger a double Auto-Trim'
        );

        // Defense layer 2: Even if cached pool state had phantom externalDelegatedMl=1,250, live staking_list_pools check blocks trim!
        const p6cMut = int6.state.pools.find((p) => p.poolAddress === pAddr1)!;
        p6cMut.externalDelegatedMl = 1_250;
        p6cMut.totalStakeMl = 601_240;
        const res6cDirect = await int6.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked();
        assert.equal(res6cDirect.trimmedCount, 0, 'Live staking_list_pools check in Auto-Trim must block stale-cache double-trim');
        s6IdxBalanceByPool = {};

        // 6D: Expired OVERSATURATED_HOLD rescue:
        //     (1) Rescues even when excess (610 ML) < routine autoTrimThresholdMl (2,000 ML) -> 0 decommissions!
        //     (2) Prioritizes expiring rescue pool ahead of 3 higher-excess non-expiring pools & never kills 4th expiring pool on tick cap!
        assert.equal(eng6.updateRewardStrategy({ autoTrimThresholdMl: 2_000 }).ok, true);
        s6Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40610' },
            balance: { decimal: '600600' }, // excess = 610 ML (< 2,000 ML routine threshold!)
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s6Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559990' } }];
        int6.state.pools = [
          makeSeededPool({
            id: 's6d-rescue-low',
            poolAddress: pAddr1,
            label: 'Pool #1',
            state: 'OVERSATURATED_HOLD',
            pledgeMl: 40_000,
            compoundedPledgeRewardsMl: 610,
            totalStakeMl: 600_600,
            saturationPct: 100.1,
            oversaturationThresholdPct: 100,
            holdPolicy: { type: 'days', days: 1 },
            oversaturatedSinceWallMs: Date.now() - 2 * 86_400_000,
            oversaturationDeadlineMs: Date.now() - 1_000, // EXPIRED!
            holdRemainingSeconds: 0,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1B,
              stakedMl: 559_990,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const withdrawsBefore6d1 = s6Withdraws.length;
        s6TxState = 'in_mempool';
        await int6.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s6Decomms.length, 0, 'Expired OVERSATURATED_HOLD with excess < routine threshold must be rescued, NOT decommissioned');
        assert.equal(s6Withdraws.length, withdrawsBefore6d1 + 1);
        assert.equal(s6Withdraws[s6Withdraws.length - 1].amount, '610');
        assert.equal(
          eng6.getState().pools.find((p) => p.poolAddress === pAddr1)?.state,
          'STAKING_ACTIVE'
        );

        // 6D-2: 4 expiring OVERSATURATED_HOLD pools (Pools 1-3 higher excess + Pool 4 lower excess) ->
        //       AUTOPILOT_MAX_TRIMS_PER_TICK=3 trims first 3 and defers Pool 4 WITHOUT decommission!
        //       Also verify 3 non-expiring higher-excess pools do NOT starve 1 expiring rescue pool!
        assert.equal(eng6.updateRewardStrategy({ autoTrimThresholdMl: 1_000 }).ok, true);
        s6Pools = [
          { pool_id: pAddr1, pledge: { decimal: '40000' }, staker_balance: { decimal: '45000' }, balance: { decimal: '604990' }, cost_per_block: { decimal: '2' }, margin_ratio_per_thousand: '100%', decommission_key: coldAddr },
          { pool_id: pAddr2, pledge: { decimal: '40000' }, staker_balance: { decimal: '44000' }, balance: { decimal: '603990' }, cost_per_block: { decimal: '2' }, margin_ratio_per_thousand: '100%', decommission_key: coldAddr },
          { pool_id: pAddr3, pledge: { decimal: '40000' }, staker_balance: { decimal: '43000' }, balance: { decimal: '602990' }, cost_per_block: { decimal: '2' }, margin_ratio_per_thousand: '100%', decommission_key: coldAddr },
          { pool_id: pAddr4, pledge: { decimal: '40000' }, staker_balance: { decimal: '41500' }, balance: { decimal: '601490' }, cost_per_block: { decimal: '2' }, margin_ratio_per_thousand: '100%', decommission_key: coldAddr },
        ];
        s6Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559990' } },
          { pool_id: pAddr2, delegation_id: dAddr2, balance: { decimal: '559990' } },
          { pool_id: pAddr3, delegation_id: dAddr3, balance: { decimal: '559990' } },
          { pool_id: pAddr4, delegation_id: dAddr4, balance: { decimal: '559990' } },
        ];
        const mkP = (id: string, addr: string, delg: string, label: string, comp: number, expiring: boolean) =>
          makeSeededPool({
            id,
            poolAddress: addr,
            label,
            state: expiring ? 'OVERSATURATED_HOLD' : 'STAKING_ACTIVE',
            pledgeMl: 40_000,
            compoundedPledgeRewardsMl: comp,
            totalStakeMl: 599_990 + comp,
            saturationPct: 100.2,
            oversaturationThresholdPct: expiring ? 100 : 105,
            holdPolicy: { type: 'days', days: 1 },
            oversaturatedSinceWallMs: expiring ? Date.now() - 2 * 86_400_000 : null,
            oversaturationDeadlineMs: expiring ? Date.now() - 1_000 : null,
            holdRemainingSeconds: expiring ? 0 : null,
            selfDelegation: {
              enabled: true,
              delegationId: delg,
              stakedMl: 559_990,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          });
        int6.state.pools = [
          mkP('p1', pAddr1, dAddr1B, 'Pool #1', 5_000, false),
          mkP('p2', pAddr2, dAddr2, 'Pool #2', 4_000, false),
          mkP('p3', pAddr3, dAddr3, 'Pool #3', 3_000, false),
          mkP('p4', pAddr4, dAddr4, 'Pool #4', 1_500, true), // Lower excess, but EXPIRING!
        ];
        const withdrawsBefore6d2 = s6Withdraws.length;
        await int6.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s6Decomms.length, 0, 'Expiring Pool #4 must sort FIRST ahead of 3 routine pools -> 0 decommissions');
        assert.equal(s6Withdraws.length, withdrawsBefore6d2 + 3, 'Tick cap is 3 trims');
        assert.equal(
          s6Withdraws[withdrawsBefore6d2].delegation_id,
          dAddr4,
          'Expiring Pool #4 MUST be trimmed FIRST ahead of higher-excess routine pools'
        );
        assert.equal(eng6.getState().pools.find((p) => p.id === 'p4')?.state, 'STAKING_ACTIVE');

        // Also test 4 simultaneous expiring pools -> 3 trimmed, 4th deferred (NOT decommissioned!)
        int6.state.pools = [
          mkP('e1', pAddr1, dAddr1B, 'Pool #1', 5_000, true),
          mkP('e2', pAddr2, dAddr2, 'Pool #2', 4_000, true),
          mkP('e3', pAddr3, dAddr3, 'Pool #3', 3_000, true),
          mkP('e4', pAddr4, dAddr4, 'Pool #4', 1_500, true),
        ];
        await int6.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          s6Decomms.length,
          0,
          '4th expiring pool skipped solely by per-tick trim cap must be deferred to next tick, NOT decommissioned'
        );

        // 6E: Single-UTXO multi-pool partial trim re-probes spendable gas before trim #2 -> clean deferral, 0 doomed RPCs!
        s6SpendableMl = 0.05;
        s6SingleUtxoMode = true;
        s6Pools = [
          { pool_id: pAddr1, pledge: { decimal: '40000' }, staker_balance: { decimal: '41500' }, balance: { decimal: '601490' }, cost_per_block: { decimal: '2' }, margin_ratio_per_thousand: '100%', decommission_key: coldAddr },
          { pool_id: pAddr2, pledge: { decimal: '40000' }, staker_balance: { decimal: '41500' }, balance: { decimal: '601490' }, cost_per_block: { decimal: '2' }, margin_ratio_per_thousand: '100%', decommission_key: coldAddr },
        ];
        s6Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559990' } },
          { pool_id: pAddr2, delegation_id: dAddr2, balance: { decimal: '559990' } },
        ];
        int6.state.pools = [
          mkP('u1', pAddr1, dAddr1B, 'Pool #1', 1_500, false),
          mkP('u2', pAddr2, dAddr2, 'Pool #2', 1_500, false),
        ];
        const withdrawsBefore6e = s6Withdraws.length;
        const res6e = await int6.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked();
        assert.equal(res6e.trimmedCount, 1, 'Single-UTXO wallet must trim Pool #1 and cleanly defer Pool #2 after re-probing gas');
        assert.equal(s6Withdraws.length, withdrawsBefore6e + 1, 'Must NOT fire a doomed 2nd delegation_withdraw RPC after single UTXO consumed');
      } finally {
        eng6.dispose();
        await s6Wallet.close();
        await s6Node.close();
        await new Promise<void>((resolve) => s6Indexer.close(() => resolve()));
      }

      results.push({
        suite: 'Deep Adversarial Regressions (Multi-Delg Slot Switch & Cascade, Stale Indexer, Hold Rescue & Single-UTXO)',
        detail:
          'Verified sibling slot-switch principal protection (0 false taxable rewards), 2-slot active pool sync/sweep/cascade trim, stale external indexer defense (sync + live staking_list_pools check), expired OVERSATURATED_HOLD below-threshold & priority rescue (0 false decommissions), and single-UTXO multi-pool partial trim gas re-probe.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 7: Expiring OVERSATURATED_HOLD Rescue Safety vs. Non-Rescuable Fallthrough
    //          (Transient Deferrals/Errors, Rescue Timeout, Multi-Slot Partial Rescue,
    //           Already In-Flight pendingUnstakeTxId, Dust-Slot Skip, & True Non-Rescuables)
    // -------------------------------------------------------------------------
    {
      const hotAddr = makeMainnetAddr('mtc', 0xb1);
      const mainAddr = makeMainnetAddr('mtc', 0xb2);
      const coldAddr = makeMainnetAddr('mtc', 0xb3);
      const pAddr1 = makeMainnetAddr('mpool', 0xc1);
      const pAddr2 = makeMainnetAddr('mpool', 0xc2);
      const pAddrCreating = makeMainnetAddr('mpool', 0xc9);
      const dAddr1A = makeMainnetAddr('mdelg', 0xd1);
      const dAddr1B = makeMainnetAddr('mdelg', 0xd2);
      const dAddr2 = makeMainnetAddr('mdelg', 0xd3);

      let s7SpendableMl = 50;
      let s7WalletLocked = false;
      let s7LockOnNthWalletInfo = 0; // when > 0, return is_locked=true on/after Nth wallet_info call
      let s7WalletInfoCalls = 0;
      let s7FailDelgsMode: 'none' | 'after_first' | 'first_only' | 'all' = 'none';
      let s7DelgsCallsThisTick = 0;
      let s7ReturnEmptyAddresses = false;
      let s7WithdrawMode: 'ok' | 'timeout' | 'http408' | 'error' = 'ok';
      let s7TxState: 'in_mempool' | 'confirmed' = 'in_mempool';
      let s7TxSeq = 1;
      let s7Pools: Array<Record<string, unknown>> = [];
      let s7Delgs: Array<Record<string, unknown>> = [];
      const s7Withdraws: Array<{ amount: string; delegation_id: string }> = [];
      const s7Sweeps: Array<{ delegation_id: string }> = [];
      const s7DecommRpcs: Array<unknown> = [];

      const s7Wallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') {
          s7WalletInfoCalls += 1;
          const lockedNow =
            s7WalletLocked ||
            (s7LockOnNthWalletInfo > 0 && s7WalletInfoCalls >= s7LockOnNthWalletInfo);
          return {
            result: {
              wallet_id: 'w-s7',
              account_names: ['default'],
              is_encrypted: lockedNow,
              is_locked: lockedNow,
            },
          };
        }
        if (method === 'account_balance') {
          return {
            result: {
              coins: { decimal: String(s7SpendableMl) },
              locked_coins: { decimal: '0' },
            },
          };
        }
        if (method === 'address_show') {
          return { result: s7ReturnEmptyAddresses ? [] : [{ address: hotAddr }] };
        }
        if (method === 'address_new') {
          if (s7ReturnEmptyAddresses) {
            return { error: { code: -32000, message: 'Temporary address_new failure' } };
          }
          return { result: { address: hotAddr } };
        }
        if (method === 'staking_status') {
          const lockedNow =
            s7WalletLocked ||
            (s7LockOnNthWalletInfo > 0 && s7WalletInfoCalls >= s7LockOnNthWalletInfo);
          return { result: lockedNow ? 'NotStaking' : 'Staking' };
        }
        if (method === 'staking_list_pools') return { result: s7Pools };
        if (method === 'delegation_list_ids') {
          s7DelgsCallsThisTick += 1;
          if (
            s7FailDelgsMode === 'all' ||
            (s7FailDelgsMode === 'after_first' && s7DelgsCallsThisTick >= 2) ||
            (s7FailDelgsMode === 'first_only' && s7DelgsCallsThisTick === 1)
          ) {
            return { error: { code: -32000, message: 'Transient delegation_list_ids RPC failure' } };
          }
          return { result: s7Delgs };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids_paginated') {
          return { result: { block_ids: [], next_cursor: null } };
        }
        if (method === 'utxo_list_owned') return { result: [] };
        if (method === 'delegation_withdraw') {
          const p = (params ?? {}) as { amount?: { decimal?: string }; delegation_id?: string };
          s7Withdraws.push({
            amount: String(p.amount?.decimal || ''),
            delegation_id: String(p.delegation_id || ''),
          });
          if (s7WithdrawMode === 'http408') {
            return { __httpStatus: 408, __httpBody: 'Request Timeout' };
          }
          if (s7WithdrawMode === 'timeout') {
            return { error: { code: -32000, message: 'RPC request timed out after 30000ms' } };
          }
          if (s7WithdrawMode === 'error') {
            return { error: { code: -32000, message: 'Temporary daemon UTXO contention' } };
          }
          const hex = String(s7TxSeq++).padStart(2, '0').repeat(32);
          return { result: { tx_id: hex, fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_sweep_delegation') {
          const p = (params ?? {}) as { delegation_id?: string };
          s7Sweeps.push({ delegation_id: String(p.delegation_id || '') });
          const hex = String(s7TxSeq++).padStart(2, '0').repeat(32);
          return { result: { tx_id: hex, fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_decommission_pool_request') {
          s7DecommRpcs.push(params);
          return { result: { transaction: '400100' } };
        }
        if (method === 'transaction_get') {
          if (s7TxState === 'confirmed') {
            return { result: { state: { confirmed: { block_height: 860_600 } } } };
          }
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });

      const s7Node = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 860_600, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const s7Dir = path.join(tempRoot, 'suite7-rescue-safety');
      process.env.ML_POOLOPS_USER_DATA_DIR = s7Dir;
      process.env.MINTLAYER_NODE_RPC_URL = s7Node.url;
      process.env.MINTLAYER_WALLET_RPC_URL = s7Wallet.url;
      process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

      const eng7 = new OrchestratorEngine();
      try {
        const int7 = eng7 as unknown as {
          state: OrchestratorState;
          walletLockState: 'unlocked' | 'locked' | 'unknown';
          initiateDecommissionUnlocked: (
            pool: StakingPool,
            reason: string
          ) => Promise<Record<string, unknown>>;
          mainnetAutopilotService: {
            stepMainnetAutopilot: () => Promise<void>;
            setPendingSelfDelegationTx: (
              poolId: string,
              rec: {
                delegationId: string;
                txId: string | null;
                baselineBalanceAtoms: bigint;
                basePrincipalAtoms?: bigint;
                targetAtoms: bigint;
                dispatchedAtMs: number;
                ambiguousTimeout?: boolean;
                principalAlreadyCredited?: boolean;
                source?: 'auto_fill' | 'manual_topup' | 'pool_creation';
              }
            ) => void;
            deletePendingSelfDelegationTx: (poolId: string) => boolean;
            recordPendingDelegationCreateTimeout: (poolAddress: string, nowMs?: number) => void;
            clearPendingDelegationCreateTimeout: (poolAddress: string) => void;
            autoTrimExcessSelfDelegationUnlocked: (opts?: {
              rescuePoolIds?: ReadonlySet<string>;
            }) => Promise<{
              ok: boolean;
              trimmedCount: number;
              totalTrimmedMl: number;
              deferredDueToTickCapPoolIds: string[];
              confirmedUnrescuableRescuePoolIds: string[];
              skippedReason?: string;
              error?: string;
            }>;
          };
        };

        // Spy on initiateDecommissionUnlocked directly so tests prove neither Step 1 nor Step 2b
        // even invokes decommission on deferred/in-flight/rescuable pools (not relying on inner guards).
        const decommInvokeLog: Array<{ poolId: string; reason: string }> = [];
        const origInitiateDecomm = int7.initiateDecommissionUnlocked.bind(eng7);
        int7.initiateDecommissionUnlocked = async (pool: StakingPool, reason: string) => {
          decommInvokeLog.push({ poolId: pool.id, reason });
          return origInitiateDecomm(pool, reason);
        };

        // Also spy on autoTrimExcessSelfDelegationUnlocked to prove each subcase exercised its exact Step 2b path.
        type AutoTrimResSnapshot = {
          ok: boolean;
          trimmedCount: number;
          totalTrimmedMl: number;
          deferredDueToTickCapPoolIds: string[];
          confirmedUnrescuableRescuePoolIds: string[];
          skippedReason?: string;
          error?: string;
        };
        const autoTrimSpy: { lastRes: AutoTrimResSnapshot | null } = { lastRes: null };
        const getLastAutoTrimRes = (): AutoTrimResSnapshot | null => autoTrimSpy.lastRes;
        const origAutoTrim = int7.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked.bind(
          int7.mainnetAutopilotService
        );
        int7.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked = async (opts) => {
          const res = await origAutoTrim(opts);
          autoTrimSpy.lastRes = res;
          return res;
        };

        assert.equal(eng7.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal(
          eng7.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 10,
            autoFillTargetSaturationPct: 100,
            autoTrimExcessSelfDelegationEnabled: true,
            autoTrimThresholdMl: 1_000,
          }).ok,
          true
        );
        int7.state.autopilotEnabled = true;
        int7.walletLockState = 'unlocked';
        int7.state.liveDaemonWallet.walletOpen = true;
        int7.state.liveDaemonWallet.walletLocked = false;
        int7.state.liveDaemonWallet.primaryDepositAddress = hotAddr;

        const mkExpiringPool = (overrides: Partial<StakingPool> = {}): StakingPool =>
          makeSeededPool({
            id: 's7-pool-1',
            poolAddress: pAddr1,
            label: 'Pool #1',
            state: 'OVERSATURATED_HOLD',
            pledgeMl: 40_000,
            compoundedPledgeRewardsMl: 1_500,
            externalDelegatedMl: 0,
            totalStakeMl: 601_490,
            saturationPct: 100.25,
            oversaturationThresholdPct: 100,
            holdPolicy: { type: 'days', days: 1 },
            oversaturatedSinceWallMs: Date.now() - 2 * 86_400_000,
            oversaturationDeadlineMs: Date.now() - 1_000,
            holdRemainingSeconds: 0,
            lastSaturationConfirmedAtMs: Date.now(),
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 559_990,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
            ...overrides,
          });

        const resetRescuablePool1 = () => {
          autoTrimSpy.lastRes = null;
          s7SpendableMl = 50;
          s7WalletLocked = false;
          s7LockOnNthWalletInfo = 0;
          s7WalletInfoCalls = 0;
          s7FailDelgsMode = 'none';
          s7DelgsCallsThisTick = 0;
          s7ReturnEmptyAddresses = false;
          s7WithdrawMode = 'ok';
          s7TxState = 'in_mempool';
          int7.walletLockState = 'unlocked';
          int7.state.liveDaemonWallet.walletOpen = true;
          int7.state.liveDaemonWallet.walletLocked = false;
          int7.state.liveDaemonWallet.primaryDepositAddress = hotAddr;
          s7Pools = [
            {
              pool_id: pAddr1,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '41500' },
              balance: { decimal: '601490' },
              cost_per_block: { decimal: '2' },
              margin_ratio_per_thousand: '100%',
              decommission_key: coldAddr,
            },
          ];
          s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '559990' } }];
          int7.state.pools = [mkExpiringPool()];
        };

        // 7A-1: Transient pool_creation_in_flight (CREATING_POOL sibling) -> 0 decommissions!
        resetRescuablePool1();
        int7.state.pools.push(
          makeSeededPool({
            id: 's7-creating',
            poolAddress: pAddrCreating,
            label: 'Pool #2',
            state: 'CREATING_POOL',
            pendingCreationTxId: 'cc'.repeat(32),
            selfDelegation: {
              enabled: false,
              delegationId: '',
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          })
        );
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(autoTrimSpy.lastRes?.skippedReason, 'pool_creation_in_flight');
        assert.deepEqual(autoTrimSpy.lastRes?.confirmedUnrescuableRescuePoolIds, []);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-1: pool_creation_in_flight must NOT cold-decommission a rescuable expiring pool'
        );
        assert.equal(s7DecommRpcs.length, 0);

        // 7A-2: Transient delegation_list_ids RPC failure in Step 2b -> 0 decommissions!
        resetRescuablePool1();
        s7FailDelgsMode = 'after_first';
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.ok(s7DelgsCallsThisTick >= 2, '7A-2 must exercise Step 2b delegation_list_ids RPC');
        assert.equal(autoTrimSpy.lastRes?.ok, false);
        assert.ok(autoTrimSpy.lastRes?.error?.includes('Transient delegation_list_ids'));
        assert.deepEqual(autoTrimSpy.lastRes?.confirmedUnrescuableRescuePoolIds, []);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-2: Transient delegation_list_ids RPC error must NOT cold-decommission a rescuable pool'
        );
        assert.equal(s7DecommRpcs.length, 0);

        // 7A-3: Low gas UTXO (< 0.02 ML) on partial rescue -> 0 decommissions!
        resetRescuablePool1();
        s7SpendableMl = 0.005;
        const withdrawsBefore7a3 = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.ok(s7DelgsCallsThisTick >= 2, '7A-3 must reach Step 2b live gas check');
        assert.equal(s7Withdraws.length, withdrawsBefore7a3);
        assert.equal(autoTrimSpy.lastRes?.trimmedCount, 0);
        assert.deepEqual(autoTrimSpy.lastRes?.confirmedUnrescuableRescuePoolIds, []);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-3: Low PC Staging Wallet gas UTXO must defer partial rescue, NOT cold-decommission'
        );
        assert.equal(s7DecommRpcs.length, 0);

        // 7A-4: Missing staging wallet address -> 0 decommissions!
        resetRescuablePool1();
        s7ReturnEmptyAddresses = true;
        int7.state.liveDaemonWallet.primaryDepositAddress = '';
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(autoTrimSpy.lastRes?.skippedReason, 'missing_staging_address');
        assert.deepEqual(autoTrimSpy.lastRes?.confirmedUnrescuableRescuePoolIds, []);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-4: missing_staging_address must NOT cold-decommission a rescuable expiring pool'
        );
        assert.equal(s7DecommRpcs.length, 0);

        // 7A-5: Wallet locked in Step 1 AND wallet locking mid-tick before Step 2b probe -> 0 decommissions!
        resetRescuablePool1();
        s7WalletLocked = true;
        int7.walletLockState = 'locked';
        int7.state.liveDaemonWallet.walletLocked = true;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(getLastAutoTrimRes(), null, '7A-5a returns early after Step 1 when wallet is locked');
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-5a: Locked hot wallet in Step 1 while Auto-Trim is armed must NOT cold-decommission a rescuable pool'
        );

        resetRescuablePool1();
        // Sync calls wallet_info once during probeLiveDaemonWallet; Step 2b calls it a 2nd time -> lock on 2nd call!
        s7LockOnNthWalletInfo = 2;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(getLastAutoTrimRes()?.skippedReason, 'wallet_locked_or_closed');
        assert.deepEqual(getLastAutoTrimRes()?.confirmedUnrescuableRescuePoolIds, []);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-5b: Wallet locking mid-tick (wallet_locked_or_closed in Step 2b) must NOT cold-decommission'
        );

        // 7A-6: Transient non-timeout delegation_withdraw RPC rejection -> 0 decommissions!
        resetRescuablePool1();
        s7WithdrawMode = 'error';
        const withdrawsBefore7a6 = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7a6 + 1, '7A-6 must dispatch and fail delegation_withdraw');
        assert.deepEqual(getLastAutoTrimRes()?.confirmedUnrescuableRescuePoolIds, []);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7A-6: Transient delegation_withdraw RPC error must NOT cold-decommission a rescuable pool'
        );

        // Once transient blocker clears, the very next tick rescues the pool cleanly!
        s7WithdrawMode = 'ok';
        const withdrawsBeforeRecovery = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBeforeRecovery + 1);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '1500');
        assert.equal(eng7.getState().pools.find((p) => p.id === 's7-pool-1')?.state, 'STAKING_ACTIVE');
        assert.equal(decommInvokeLog.length, 0);

        // 7B: Ambiguous RPC timeout during rescue -> 0 decommissions on timeout tick AND on next tick while pending,
        //     then reconciles & resets OVERSATURATED_HOLD -> STAKING_ACTIVE once on-chain drop lands!
        resetRescuablePool1();
        s7WithdrawMode = 'timeout';
        const withdrawsBefore7b = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7b + 1);
        const p7bTimeout = eng7.getState().pools.find((p) => p.id === 's7-pool-1')!;
        assert.equal(p7bTimeout.selfDelegation.pendingUnstakeAmbiguousTimeout, true);
        assert.ok(p7bTimeout.selfDelegation.pendingUnstakeTxId);
        assert.ok(p7bTimeout.saturationPct >= 100, 'Timeout does not optimistically decrement saturation');
        assert.equal(
          decommInvokeLog.length,
          0,
          '7B: Ambiguous rescue timeout must NOT trigger Cold Decommission on the timeout tick'
        );
        // Next tick while ambiguous timeout is still pending -> Step 1 must defer (0 decommissions, 0 duplicate retries!)
        s7WithdrawMode = 'ok';
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          0,
          '7B+7D: Subsequent tick while ambiguous timeout pendingUnstakeTxId is active must NOT call initiateDecommissionUnlocked'
        );
        assert.equal(s7Withdraws.length, withdrawsBefore7b + 1, 'No duplicate retry during timeout hold-off');
        // Timed-out withdrawal actually confirmed on-chain (delg dropped by 1,500 ML -> 558,490 ML, total 599,990 ML)
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '558490' } }];
        s7Pools[0].balance = { decimal: '599990' };
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        const p7bRecovered = eng7.getState().pools.find((p) => p.id === 's7-pool-1')!;
        assert.equal(p7bRecovered.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p7bRecovered.state, 'STAKING_ACTIVE');
        assert.equal(decommInvokeLog.length, 0);

        // 7C: Multi-slot partial rescue on expiring OVERSATURATED_HOLD pool:
        //     Slot A = 500 ML + Slot B = 559,490 ML (total 601,490 ML = 100.25% >= 100%).
        //     Tick 1 sweeps Slot A -> still 600,990 ML (>= 100%) with pendingUnstakeTxId & secondarySelfDelegationMl > 0 -> 0 decommissions!
        //     Tick 2 (Slot A sweep in mempool) -> Step 1 defers -> 0 decommissions!
        //     Tick 3 (Slot A confirmed = 0) -> Step 2b cascades to Slot B, trims 1,000 ML -> 599,990 ML (STAKING_ACTIVE), 0 decommissions!
        resetRescuablePool1();
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '500' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-multislot',
            secondarySelfDelegationMl: 559_490,
            allDelegationIds: [dAddr1A, dAddr1B],
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 500,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const sweepsBefore7c = s7Sweeps.length;
        const withdrawsBefore7c = s7Withdraws.length;
        // Tick 1: sweeps Slot A (500 ML)
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Sweeps.length, sweepsBefore7c + 1);
        assert.equal(s7Sweeps[s7Sweeps.length - 1].delegation_id, dAddr1A);
        const p7cAfterT1 = eng7.getState().pools.find((p) => p.id === 's7-multislot')!;
        assert.equal(p7cAfterT1.totalStakeMl, 600_990);
        assert.equal(p7cAfterT1.secondarySelfDelegationMl, 559_490);
        assert.ok(p7cAfterT1.selfDelegation.pendingUnstakeTxId);
        assert.equal(
          decommInvokeLog.length,
          0,
          '7C: Multi-slot partial rescue (Slot A swept, Slot B remaining) must NOT cold-decommission on Tick 1'
        );
        // Tick 2: Slot A sweep still in mempool
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          0,
          '7C+7D: Tick 2 while Slot A rescue sweep is confirming in mempool must NOT call initiateDecommissionUnlocked'
        );
        assert.equal(s7Sweeps.length, sweepsBefore7c + 1);
        assert.equal(s7Withdraws.length, withdrawsBefore7c);
        // Tick 3: Slot A confirmed at 0 -> cascades to Slot B and trims 1,000 ML -> rescued!
        s7TxState = 'confirmed';
        s7Pools[0].balance = { decimal: '600990' };
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7c + 1, 'Tick 3 must cascade partial trim onto Slot B');
        assert.equal(s7Withdraws[s7Withdraws.length - 1].delegation_id, dAddr1B);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '1000');
        const p7cRescued = eng7.getState().pools.find((p) => p.id === 's7-multislot')!;
        assert.equal(p7cRescued.state, 'STAKING_ACTIVE', '2-slot expiring pool must be rescued to STAKING_ACTIVE');
        assert.equal(p7cRescued.totalStakeMl, 599_990);
        assert.equal(decommInvokeLog.length, 0);

        // 7D: Already in-flight pendingUnstakeTxId on hold expiry in Step 1 (even before Step 2b ever ran)
        resetRescuablePool1();
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-inflight-step1',
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 559_990,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
              pendingUnstakeTxId: 'aa'.repeat(32),
              pendingUnstakeKind: 'active_unstake',
              pendingUnstakeAmountMl: 1_500,
              pendingUnstakePreBalanceMl: 559_990,
              pendingUnstakeStartedAt: new Date().toISOString(),
              pendingUnstakeDelegationId: dAddr1A,
              pendingUnstakeAmbiguousTimeout: false,
              pendingUnstakeIsAutoTrim: true,
            },
          }),
        ];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          0,
          '7D: Expiring OVERSATURATED_HOLD pool with already in-flight pendingUnstakeTxId must defer in Step 1 without calling initiateDecommissionUnlocked'
        );

        // 7E-1: Truly non-rescuable pool (0 self-delegation, no delegationId, external delegation keeps pool >= 100%)
        //       -> MUST cleanly fall through to Cold Decommission!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '620000' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-nonrescuable-zero',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 580_000,
            totalStakeMl: 620_000,
            saturationPct: 103.33,
            allDelegationIds: [],
            selfDelegation: {
              enabled: false,
              delegationId: '',
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7e1 = decommInvokeLog.length;
        const rpcDecommBefore7e1 = s7DecommRpcs.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          decommBefore7e1 + 1,
          '7E-1: Truly non-rescuable pool with 0 self-delegation must call initiateDecommissionUnlocked'
        );
        assert.equal(decommInvokeLog[decommInvokeLog.length - 1].poolId, 's7-nonrescuable-zero');
        assert.equal(
          s7DecommRpcs.length,
          rpcDecommBefore7e1 + 1,
          '7E-1: Cold Decommission request RPC must fire for non-rescuable pool'
        );

        // 7E-2: Truly non-rescuable pool WITH remembered delegationId but 0 live balance in delegation_list_ids
        //       -> Step 2b verifies live balances cleanly, marks confirmedUnrescuable, and falls through on SAME tick!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '620000' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-nonrescuable-remembered-id',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 580_000,
            totalStakeMl: 620_000,
            saturationPct: 103.33,
            selfDelegation: {
              enabled: false,
              delegationId: dAddr1A,
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7e2 = decommInvokeLog.length;
        const rpcDecommBefore7e2 = s7DecommRpcs.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.deepEqual(getLastAutoTrimRes()?.confirmedUnrescuableRescuePoolIds, [
          's7-nonrescuable-remembered-id',
        ]);
        assert.equal(
          decommInvokeLog.length,
          decommBefore7e2 + 1,
          '7E-2: Pool with stale delegationId and 0 live balance must cleanly fall through to Cold Decommission'
        );
        assert.equal(decommInvokeLog[decommInvokeLog.length - 1].poolId, 's7-nonrescuable-remembered-id');
        assert.equal(s7DecommRpcs.length, rpcDecommBefore7e2 + 1);

        // 7E-3: Pool with 500 ML self-delegation + 580,000 ML external delegation (total 620,500 ML = 103.41%):
        //       Tick 1 sweeps all 500 ML to PC Staging Wallet (0 decomm while sweep in mempool);
        //       Tick 2 (in mempool) -> 0 decomm;
        //       Tick 3 (confirmed, 0 live self-delg left, external alone keeps pool at 620,000 = 103.33% >= 100%)
        //       -> cleanly falls through to Cold Decommission!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '620500' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '500' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-nonrescuable-after-sweep',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 580_000,
            totalStakeMl: 620_500,
            saturationPct: 103.41,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 500,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const sweepsBefore7e3 = s7Sweeps.length;
        const decommBefore7e3 = decommInvokeLog.length;
        const rpcDecommBefore7e3 = s7DecommRpcs.length;
        // Tick 1: sweeps all 500 ML self-delegation
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Sweeps.length, sweepsBefore7e3 + 1, 'Tick 1 must full-sweep remaining 500 ML self-delegation');
        assert.equal(decommInvokeLog.length, decommBefore7e3, 'Must wait for sweep confirmation before Cold Decommission');
        // Tick 2: still in mempool
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(decommInvokeLog.length, decommBefore7e3, 'Must still defer while full sweep confirms in mempool');
        // Tick 3: confirmed on-chain -> 0 live self-delg left, external alone still >= 100% -> Cold Decommission!
        s7TxState = 'confirmed';
        s7Pools[0].balance = { decimal: '620000' };
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } }];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          decommBefore7e3 + 1,
          '7E-3: After full self-delegation sweep confirms with external stake still >= 100%, pool must cleanly fall through to Cold Decommission'
        );
        assert.equal(decommInvokeLog[decommInvokeLog.length - 1].poolId, 's7-nonrescuable-after-sweep');
        assert.equal(s7DecommRpcs.length, rpcDecommBefore7e3 + 1);

        // 7E-4: Dust-only (< 1 ML) self-delegation + external delegation >= 100% -> confirms unrescuable & decommissions!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '620000.5' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0.5' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-nonrescuable-dust',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 580_000,
            totalStakeMl: 620_000.5,
            saturationPct: 103.33,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 0.5,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7e4 = decommInvokeLog.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.deepEqual(getLastAutoTrimRes()?.confirmedUnrescuableRescuePoolIds, [
          's7-nonrescuable-dust',
        ]);
        assert.equal(
          decommInvokeLog.length,
          decommBefore7e4 + 1,
          '7E-4: Sub-1 ML dust self-delegation with external oversaturation must cleanly fall through to Cold Decommission'
        );
        assert.equal(decommInvokeLog[decommInvokeLog.length - 1].poolId, 's7-nonrescuable-dust');

        // 7E-5: Dust preferred slot A (0.5 ML) + large sibling slot B (559,490 ML) -> skips dust A and rescues via B!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '41500' },
            balance: { decimal: '600990.5' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0.5' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-dust-plus-sibling',
            secondarySelfDelegationMl: 559_490,
            allDelegationIds: [dAddr1A, dAddr1B],
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 0.5,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7e5 = decommInvokeLog.length;
        const withdrawsBefore7e5 = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          decommBefore7e5,
          '7E-5: Dust preferred slot must NOT mask trimmable sibling slot B'
        );
        assert.equal(s7Withdraws.length, withdrawsBefore7e5 + 1);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].delegation_id, dAddr1B);
        assert.equal(eng7.getState().pools.find((p) => p.id === 's7-dust-plus-sibling')?.state, 'STAKING_ACTIVE');

        // 7E-6: Per-pool isolation on same tick: Pool #1 non-rescuable (0 live self-delg) + Pool #2 rescuable
        //       but deferred by low gas UTXO -> ONLY Pool #1 decommissions, Pool #2 stays protected!
        resetRescuablePool1();
        s7SpendableMl = 0.005;
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '620000' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
          {
            pool_id: pAddr2,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '41500' },
            balance: { decimal: '601490' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } },
          { pool_id: pAddr2, delegation_id: dAddr2, balance: { decimal: '559990' } },
        ];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-mixed-nonrescuable',
            poolAddress: pAddr1,
            label: 'Pool #1',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 580_000,
            totalStakeMl: 620_000,
            saturationPct: 103.33,
            selfDelegation: {
              enabled: false,
              delegationId: dAddr1A,
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
          mkExpiringPool({
            id: 's7-mixed-lowgas',
            poolAddress: pAddr2,
            label: 'Pool #2',
            selfDelegation: {
              enabled: true,
              delegationId: dAddr2,
              stakedMl: 559_990,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7e6 = decommInvokeLog.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.deepEqual(getLastAutoTrimRes()?.confirmedUnrescuableRescuePoolIds, [
          's7-mixed-nonrescuable',
        ]);
        assert.equal(
          decommInvokeLog.length,
          decommBefore7e6 + 1,
          '7E-6: Only the confirmed non-rescuable pool may fall through to Cold Decommission'
        );
        assert.equal(decommInvokeLog[decommInvokeLog.length - 1].poolId, 's7-mixed-nonrescuable');
        assert.equal(
          eng7.getState().pools.find((p) => p.id === 's7-mixed-lowgas')?.state,
          'OVERSATURATED_HOLD',
          '7E-6: Low-gas deferred rescuable Pool #2 must remain protected'
        );

        // 7A-7: Transient delegation_list_ids failure during sync on an expiring pool with NO cached
        //       delegationId yet (e.g. CLI/AIO self-delegation or fresh import) -> Step 1 MUST NOT
        //       bypass Step 2b! When Step 2b fails -> 0 decommissions; when Step 2b succeeds -> rescues
        //       AND reconciles externalDelegatedMl without double-counting! Also verify locked wallet
        //       with delegationsRpcOk=false defers cleanly.
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '601500' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '561500' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-uncached-delg-sync-fail',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 561_500,
            totalStakeMl: 601_500,
            saturationPct: 100.25,
            allDelegationIds: [],
            selfDelegation: {
              enabled: false,
              delegationId: '',
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        s7FailDelgsMode = 'all';
        const decommBefore7a7 = decommInvokeLog.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(getLastAutoTrimRes()?.ok, false);
        assert.equal(
          decommInvokeLog.length,
          decommBefore7a7,
          '7A-7a: Uncached self-delegation with failing delegation_list_ids in sync & Step 2b must NOT cold-decommission'
        );

        // Locked wallet with delegationsRpcOk=false and no cached delegationId must ALSO defer in Step 1!
        s7DelgsCallsThisTick = 0;
        s7WalletLocked = true;
        int7.walletLockState = 'locked';
        int7.state.liveDaemonWallet.walletLocked = true;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          decommBefore7a7,
          '7A-7b: Locked wallet with failed sync delegation_list_ids must defer in Step 1 without cold-decommissioning'
        );

        // Now wallet unlocked, sync delegation_list_ids fails once, Step 2b delegation_list_ids succeeds ->
        // discovers 561,500 ML live, trims 1,510 ML, clears externalDelegatedMl (NO double-counting!), rescues!
        s7WalletLocked = false;
        int7.walletLockState = 'unlocked';
        int7.state.liveDaemonWallet.walletLocked = false;
        s7DelgsCallsThisTick = 0;
        s7FailDelgsMode = 'first_only';
        const withdrawsBefore7a7c = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7a7c + 1);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '1510');
        const p7a7Rescued = eng7.getState().pools.find((p) => p.id === 's7-uncached-delg-sync-fail')!;
        assert.equal(p7a7Rescued.externalDelegatedMl, 0, '7A-7c must clear stale externalDelegatedMl so totalStakeMl is not double-counted');
        assert.equal(p7a7Rescued.totalStakeMl, 599_990);
        assert.equal(p7a7Rescued.state, 'STAKING_ACTIVE');
        assert.equal(decommInvokeLog.length, decommBefore7a7);

        // 7B-2: Real HTTP 408 (ambiguousTransport: true via HotWalletRpcService) during Step 2b rescue ->
        //       sets pendingUnstakeAmbiguousTimeout = true and 0 premature Cold Decommissions!
        resetRescuablePool1();
        s7WithdrawMode = 'http408';
        const decommBefore7b2 = decommInvokeLog.length;
        const withdrawsBefore7b2 = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7b2 + 1);
        const p7b2 = eng7.getState().pools.find((p) => p.id === 's7-pool-1')!;
        assert.equal(
          p7b2.selfDelegation.pendingUnstakeAmbiguousTimeout,
          true,
          '7B-2: Real HTTP 408 ambiguousTransport must set pendingUnstakeAmbiguousTimeout=true'
        );
        assert.ok(p7b2.selfDelegation.pendingUnstakeTxId);
        assert.equal(
          decommInvokeLog.length,
          decommBefore7b2,
          '7B-2: Real HTTP 408 rescue timeout must NOT trigger Cold Decommission'
        );

        // 7C-2: Multi-slot cascade when swept Slot A DISAPPEARS completely from delegation_list_ids on confirmation:
        //       Sync must immediately promote Slot B (stakedMl=559,490, totalStakeMl=600,990, NOT 41,500!)
        //       so OVERSATURATED_HOLD is NOT falsely cleared and Step 2b cascades partial trim on Slot B same tick!
        resetRescuablePool1();
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '500' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-multislot-vanish',
            secondarySelfDelegationMl: 559_490,
            allDelegationIds: [dAddr1A, dAddr1B],
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 500,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7c2 = decommInvokeLog.length;
        const sweepsBefore7c2 = s7Sweeps.length;
        const withdrawsBefore7c2 = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Sweeps.length, sweepsBefore7c2 + 1);
        assert.equal(decommInvokeLog.length, decommBefore7c2);
        // Slot A confirms and vanishes completely from delegation_list_ids (only Slot B remains!)
        s7TxState = 'confirmed';
        s7Pools[0].balance = { decimal: '600990' };
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } }];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          s7Withdraws.length,
          withdrawsBefore7c2 + 1,
          '7C-2: Vanished Slot A must promote Slot B cleanly and cascade partial trim on the same tick'
        );
        assert.equal(s7Withdraws[s7Withdraws.length - 1].delegation_id, dAddr1B);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '1000');
        const p7c2Rescued = eng7.getState().pools.find((p) => p.id === 's7-multislot-vanish')!;
        assert.equal(p7c2Rescued.selfDelegation.delegationId, dAddr1B);
        assert.equal(p7c2Rescued.selfDelegation.stakedMl, 558_490);
        assert.equal(p7c2Rescued.secondarySelfDelegationMl, 0);
        assert.equal(p7c2Rescued.totalStakeMl, 599_990);
        assert.equal(p7c2Rescued.state, 'STAKING_ACTIVE');
        assert.equal(decommInvokeLog.length, decommBefore7c2);

        // 7D-2: Step 1 deferral for all 3 hasInFlightSelfStake subcases
        //       (pendingSelfDelegationTargetMl > 0, active pendingSelfDelegationTxByPool, pendingDelegationCreateTimeout)
        const decommBefore7d2 = decommInvokeLog.length;
        resetRescuablePool1();
        int7.state.pools = [mkExpiringPool({ id: 's7-inflight-target', pendingSelfDelegationTargetMl: 500 })];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(decommInvokeLog.length, decommBefore7d2, '7D-2a: pendingSelfDelegationTargetMl > 0 must defer in Step 1');

        resetRescuablePool1();
        int7.mainnetAutopilotService.setPendingSelfDelegationTx(pAddr1, {
          delegationId: dAddr1A,
          txId: 'ab'.repeat(32),
          baselineBalanceAtoms: mlToAtomsFloor(559_990),
          targetAtoms: mlToAtomsFloor(500),
          dispatchedAtMs: Date.now(),
          source: 'auto_fill',
        });
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        int7.mainnetAutopilotService.deletePendingSelfDelegationTx(pAddr1);
        assert.equal(decommInvokeLog.length, decommBefore7d2, '7D-2b: active pendingSelfDelegationTxByPool must defer in Step 1');

        resetRescuablePool1();
        int7.mainnetAutopilotService.recordPendingDelegationCreateTimeout(pAddr1, Date.now());
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        int7.mainnetAutopilotService.clearPendingDelegationCreateTimeout(pAddr1);
        assert.equal(decommInvokeLog.length, decommBefore7d2, '7D-2c: pendingDelegationCreateTimeout must defer in Step 1');

        // 7D-3: Step 2 (Reward Harvest) dispatches a partial delegation_withdraw right before Step 2b on an
        //       expiring OVERSATURATED_HOLD pool whose post-harvest saturation is STILL >= 100% ->
        //       Step 2b skips (pendingHarvestTxId set), fallback loop calls 0 decommissions, next pending tick
        //       defers, and once harvest confirms Step 2b trims remaining excess to rescue cleanly!
        resetRescuablePool1();
        assert.equal(eng7.updateRewardStrategy({ harvestThresholdMl: 500 }).ok, true);
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '43000' },
            balance: { decimal: '601600' }, // 43,000 staker + 558,000 principal + 600 accrued rewards = 601,600 ML
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '3.5%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '558600' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-step2-harvest-then-trim',
            marginRatioPct: 3.5,
            compoundedPledgeRewardsMl: 3_000,
            totalStakeMl: 601_600,
            saturationPct: 100.26,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 558_000,
              pendingRewardsMl: 600,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7d3 = decommInvokeLog.length;
        const withdrawsBefore7d3 = s7Withdraws.length;
        // Tick 1: Step 2 harvests 600 ML (sets pendingHarvestTxId), post-harvest still 601,000 >= 100%, 0 decommissions!
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7d3 + 1);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '600');
        const p7d3T1 = eng7.getState().pools.find((p) => p.id === 's7-step2-harvest-then-trim')!;
        assert.ok(p7d3T1.selfDelegation.pendingHarvestTxId);
        assert.equal(p7d3T1.totalStakeMl, 601_000);
        assert.equal(decommInvokeLog.length, decommBefore7d3, '7D-3: Step 2 harvest leaving pool >= 100% must NOT trigger Cold Decommission');
        // Tick 2: harvest confirming in mempool -> Step 1 defers -> 0 decommissions!
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(decommInvokeLog.length, decommBefore7d3, '7D-3: Pending harvest tick must defer in Step 1');
        assert.equal(s7Withdraws.length, withdrawsBefore7d3 + 1);
        // Tick 3: harvest confirmed (558,000 delg, 601,000 total) -> Step 2b rescues remaining 1,010 ML!
        s7TxState = 'confirmed';
        s7Pools[0].balance = { decimal: '601000' };
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '558000' } }];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7d3 + 2);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '1010');
        const p7d3Rescued = eng7.getState().pools.find((p) => p.id === 's7-step2-harvest-then-trim')!;
        assert.equal(p7d3Rescued.state, 'STAKING_ACTIVE');
        assert.equal(p7d3Rescued.totalStakeMl, 599_990);
        assert.equal(decommInvokeLog.length, decommBefore7d3);

        // 7F-1: Slot switch (dust Slot A 0.5 ML -> sibling Slot B 559,490 ML) + transient RPC error AND
        //       ambiguous timeout MUST NOT corrupt delegationId/stakedMl or turn 559k principal into fake taxable rewards!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '41500' },
            balance: { decimal: '600990.5' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0.5' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '559490' } },
        ];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-slotswitch-fail-safety',
            secondarySelfDelegationMl: 559_490,
            allDelegationIds: [dAddr1A, dAddr1B],
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 0.5,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7f1 = decommInvokeLog.length;
        const rewardTaxRowsBefore7f1 = eng7
          .getState()
          .taxLedger.filter((ev) => ev.eventType === 'reward_harvest').length;
        // Tick 1: transient non-timeout RPC error on Slot B -> pool MUST remain anchored to Slot A (0.5 / 559,490)!
        s7WithdrawMode = 'error';
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        const p7f1AfterErr = eng7.getState().pools.find((p) => p.id === 's7-slotswitch-fail-safety')!;
        assert.equal(p7f1AfterErr.selfDelegation.delegationId, dAddr1A, '7F-1a: Failed slot-switch RPC must NOT mutate delegationId prematurely');
        assert.equal(p7f1AfterErr.selfDelegation.stakedMl, 0.5);
        assert.equal(p7f1AfterErr.secondarySelfDelegationMl, 559_490);
        assert.equal(p7f1AfterErr.totalStakeMl, 600_990.5);
        assert.equal(decommInvokeLog.length, decommBefore7f1);

        // Tick 2: ambiguous timeout on Slot B -> binds Slot B WITH consistent 559,490 ML principal baseline (NO totalStake collapse!)
        s7WithdrawMode = 'timeout';
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        const p7f1AfterTimeout = eng7.getState().pools.find((p) => p.id === 's7-slotswitch-fail-safety')!;
        assert.equal(p7f1AfterTimeout.selfDelegation.delegationId, dAddr1B);
        assert.equal(p7f1AfterTimeout.selfDelegation.stakedMl, 559_490, '7F-1b: Slot-switch timeout must preserve 559,490 ML principal baseline');
        assert.equal(p7f1AfterTimeout.selfDelegation.pendingRewardsMl, 0);
        assert.equal(p7f1AfterTimeout.secondarySelfDelegationMl, 0.5);
        assert.equal(p7f1AfterTimeout.totalStakeMl, 600_990.5, '7F-1b: Slot-switch timeout must NOT collapse totalStakeMl');
        assert.equal(p7f1AfterTimeout.selfDelegation.pendingUnstakeAmbiguousTimeout, true);
        assert.equal(decommInvokeLog.length, decommBefore7f1);
        assert.equal(
          eng7.getState().taxLedger.filter((ev) => ev.eventType === 'reward_harvest').length,
          rewardTaxRowsBefore7f1,
          '7F-1b: Slot-switch failure/timeout must NEVER emit fake taxable reward_harvest entries'
        );
        // Reconcile balance drop after timeout -> Slot B drops by 1,000.5 ML -> 599,990 ML (STAKING_ACTIVE), 0 fake reward_harvest!
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0.5' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '558489.5' } },
        ];
        s7Pools[0].balance = { decimal: '599990' };
        s7WithdrawMode = 'ok';
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        const p7f1Recovered = eng7.getState().pools.find((p) => p.id === 's7-slotswitch-fail-safety')!;
        assert.equal(p7f1Recovered.state, 'STAKING_ACTIVE');
        assert.equal(p7f1Recovered.selfDelegation.stakedMl, 558_489.5);
        assert.equal(p7f1Recovered.selfDelegation.pendingRewardsMl, 0);
        assert.equal(
          eng7.getState().taxLedger.filter((ev) => ev.eventType === 'reward_harvest').length,
          rewardTaxRowsBefore7f1,
          '7F-1c: Reconciling slot-switch timeout drop must log delegation_unstake only, 0 fake reward_harvest'
        );

        // 7F-2: Sub-1 ML excess rescue deadlock fix at 599,990.80 ML (100.00% >= 100%, excess = 0.80 ML):
        //       (a) With >= 1 ML self-delegation -> rescues by trimming exact 1 ML to 599,989.80 ML (STAKING_ACTIVE)!
        //       (b) With 0.5 ML dust-only self-delegation -> confirms unrescuable & cleanly falls through to Cold Decommission!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000.8' },
            balance: { decimal: '599990.8' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '559990' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-sub1-rescue',
            compoundedPledgeRewardsMl: 0.8,
            totalStakeMl: 599_990.8,
            saturationPct: 100,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 559_990,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const decommBefore7f2 = decommInvokeLog.length;
        const withdrawsBefore7f2 = s7Withdraws.length;
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(s7Withdraws.length, withdrawsBefore7f2 + 1);
        assert.equal(s7Withdraws[s7Withdraws.length - 1].amount, '1');
        const p7f2Rescued = eng7.getState().pools.find((p) => p.id === 's7-sub1-rescue')!;
        assert.equal(p7f2Rescued.state, 'STAKING_ACTIVE', '7F-2a: Sub-1 ML excess expiring pool with >= 1 ML self-delg must rescue to STAKING_ACTIVE');
        assert.equal(p7f2Rescued.totalStakeMl, 599_989.8);
        assert.equal(decommInvokeLog.length, decommBefore7f2);

        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '599990.8' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [{ pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0.5' } }];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-sub1-dust-fallthrough',
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 559_990.3,
            totalStakeMl: 599_990.8,
            saturationPct: 100,
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 0.5,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        await int7.mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(
          decommInvokeLog.length,
          decommBefore7f2 + 1,
          '7F-2b: Sub-1 ML excess expiring pool with only 0.5 ML dust self-delg must fall through to Cold Decommission'
        );
        assert.equal(decommInvokeLog[decommInvokeLog.length - 1].poolId, 's7-sub1-dust-fallthrough');

        // 7F-3: livePoolConfirmedBelowOversat precision & stale-cache defense:
        //       (a) 605,990.708 ML at oversaturationThresholdPct=101 (exact 101.00% >= 101%, 0 live self-delg) ->
        //           MUST NOT falsely truncate to 100.99%; must mark confirmedUnrescuable!
        //       (b) Stale cached pool.totalStakeMl=610,000 (101.66%) while live staking_list_pools=590,000 (98.33% < 100%)
        //           with 0 live self-delg -> livePoolConfirmedBelowOversat=true blocks false Cold Decommission!
        resetRescuablePool1();
        s7Pools = [
          {
            pool_id: pAddr1,
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40000' },
            balance: { decimal: '605990.708' },
            cost_per_block: { decimal: '2' },
            margin_ratio_per_thousand: '100%',
            decommission_key: coldAddr,
          },
        ];
        s7Delgs = [];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-precision-101',
            oversaturationThresholdPct: 101,
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 565_990.71,
            totalStakeMl: 605_990.71,
            saturationPct: 101,
            selfDelegation: {
              enabled: false,
              delegationId: dAddr1A,
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const res7f3a = await int7.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked({
          rescuePoolIds: new Set(['s7-precision-101']),
        });
        assert.deepEqual(
          res7f3a.confirmedUnrescuableRescuePoolIds,
          ['s7-precision-101'],
          '7F-3a: 605,990.708 ML (exact 101.00%) must not truncate to 100.99% and block confirmedUnrescuable'
        );

        s7Pools[0].balance = { decimal: '590000' }; // live node dropped below 100% while cached pool is stale 610,000
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-live-below-oversat',
            oversaturationThresholdPct: 100,
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 570_000,
            totalStakeMl: 610_000,
            saturationPct: 101.66,
            selfDelegation: {
              enabled: false,
              delegationId: dAddr1A,
              stakedMl: 0,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        const res7f3b = await int7.mainnetAutopilotService.autoTrimExcessSelfDelegationUnlocked({
          rescuePoolIds: new Set(['s7-live-below-oversat']),
        });
        assert.deepEqual(
          res7f3b.confirmedUnrescuableRescuePoolIds,
          [],
          '7F-3b: live staking_list_pools < oversaturationThresholdPct must block false confirmedUnrescuable even with 0 self-delg'
        );

        // 7F-4: Manual unstakePoolSelfDelegation slot-switch safety (over-balance rejection, transient
        //       RPC failure, and real HTTP 408 ambiguousTransport) must NOT mutate delegationId/secondary
        //       prematurely or corrupt principal baseline!
        resetRescuablePool1();
        s7Delgs = [
          { pool_id: pAddr1, delegation_id: dAddr1A, balance: { decimal: '0' } },
          { pool_id: pAddr1, delegation_id: dAddr1B, balance: { decimal: '5000' } },
        ];
        int7.state.pools = [
          mkExpiringPool({
            id: 's7-manual-slotswitch',
            secondarySelfDelegationMl: 5_000,
            allDelegationIds: [dAddr1A, dAddr1B],
            selfDelegation: {
              enabled: true,
              delegationId: dAddr1A,
              stakedMl: 10,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];
        // Over-balance partial unstake rejection must leave delegationId=dAddr1A untouched
        const overRes = await eng7.unstakePoolSelfDelegation('s7-manual-slotswitch', {
          mode: 'partial',
          amountMl: 6_000,
          destination: 'staging_wallet',
        });
        assert.equal(overRes.ok, false);
        const p7f4a = eng7.getState().pools.find((p) => p.id === 's7-manual-slotswitch')!;
        assert.equal(p7f4a.selfDelegation.delegationId, dAddr1A);
        assert.equal(p7f4a.selfDelegation.stakedMl, 10);
        assert.equal(p7f4a.secondarySelfDelegationMl, 5_000);

        // Transient non-timeout RPC error must also leave delegationId=dAddr1A untouched
        s7WithdrawMode = 'error';
        const errRes = await eng7.unstakePoolSelfDelegation('s7-manual-slotswitch', {
          mode: 'partial',
          amountMl: 1_000,
          destination: 'staging_wallet',
        });
        assert.equal(errRes.ok, false);
        const p7f4b = eng7.getState().pools.find((p) => p.id === 's7-manual-slotswitch')!;
        assert.equal(p7f4b.selfDelegation.delegationId, dAddr1A);
        assert.equal(p7f4b.selfDelegation.stakedMl, 10);
        assert.equal(p7f4b.secondarySelfDelegationMl, 5_000);

        // Real HTTP 408 ambiguousTransport must bind Slot B with consistent 5,000 ML principal baseline
        s7WithdrawMode = 'http408';
        const http408Res = await eng7.unstakePoolSelfDelegation('s7-manual-slotswitch', {
          mode: 'partial',
          amountMl: 1_000,
          destination: 'staging_wallet',
        });
        assert.equal(http408Res.ok, false);
        const p7f4c = eng7.getState().pools.find((p) => p.id === 's7-manual-slotswitch')!;
        assert.equal(p7f4c.selfDelegation.delegationId, dAddr1B);
        assert.equal(p7f4c.selfDelegation.stakedMl, 5_000);
        assert.equal(p7f4c.selfDelegation.pendingRewardsMl, 0);
        assert.equal(p7f4c.secondarySelfDelegationMl, 0);
        assert.equal(p7f4c.selfDelegation.pendingUnstakeAmbiguousTimeout, true);
      } finally {
        eng7.dispose();
        await s7Wallet.close();
        await s7Node.close();
      }

      results.push({
        suite: 'Expiring OVERSATURATED_HOLD Rescue Fail-Closed Safety & Non-Rescuable Fallthrough',
        detail:
          'Verified zero premature Cold Decommission on pool_creation_in_flight, delegation_list_ids RPC failure (Step 1 sync & Step 2b), low gas UTXO, missing staging address, wallet lock (Step 1 & mid-tick), transient withdraw RPC error, rescue RPC timeout & real HTTP 408 ambiguousTransport, 2-slot partial rescue cascade (including vanished Slot A), Step 2 harvest->Step 2b overlap, already in-flight pendingUnstakeTxId/self-stake, slot-switch failure/timeout principal preservation (Auto-Trim & manual unstake), sub-1 ML excess rescue deadlock fix, livePoolConfirmedBelowOversat 6-decimal precision & stale-cache defense, and clean Cold Decommission fallthrough for truly non-rescuable pools.',
      });
    }

    console.log('\n=== ML-PoolOps Auto-Trim Excess Self-Delegation Verification ===');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}\n         ${r.detail}`);
    }
    console.log(`\nALL ${results.length}/${results.length} AUTO-TRIM EXCESS SUITES PASSED.\n`);
  } finally {
    if (prevEnv.ML_POOLOPS_DATA_ROOT === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevEnv.ML_POOLOPS_DATA_ROOT;
    if (prevEnv.ML_POOLOPS_USER_DATA_DIR === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevEnv.ML_POOLOPS_USER_DATA_DIR;
    if (prevEnv.ML_POOLOPS_OFFLINE_TEST_MODE === undefined) {
      delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    } else {
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevEnv.ML_POOLOPS_OFFLINE_TEST_MODE;
    }
    if (prevEnv.MINTLAYER_NODE_RPC_URL === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevEnv.MINTLAYER_NODE_RPC_URL;
    if (prevEnv.MINTLAYER_WALLET_RPC_URL === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevEnv.MINTLAYER_WALLET_RPC_URL;
    if (prevEnv.MINTLAYER_INDEXER_URL === undefined) delete process.env.MINTLAYER_INDEXER_URL;
    else process.env.MINTLAYER_INDEXER_URL = prevEnv.MINTLAYER_INDEXER_URL;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
