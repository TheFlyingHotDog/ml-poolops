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
  AutoFillModeConfirmModal,
  CommandCenter,
  TopUpSelfDelegationModal,
} from '../src/components/CommandCenter.tsx';
import { OperatorGuideModal } from '../src/components/OperatorGuideModal.tsx';
import { TopSummaryRibbon } from '../src/components/TopSummaryRibbon.tsx';
import {
  ATOMS_PER_ML,
  computeAutoFillCapMlForPool,
  computePoolFillHeadroomAtoms,
  computePoolSaturationPercent,
  OrchestratorEngine,
} from '../src/server/orchestratorEngine.ts';
import { encodeBech32m } from '../src/shared/bech32.ts';
import {
  buildTopUpSelfDelegationPreview,
  computeAutoFillCapMlClient,
  computeMaxSafeTopUpMl,
  validateAutoFillMinBatchInput,
  validateAutoFillTargetSaturationInput,
  validateTopUpAmountInput,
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

async function startMockRpcServer(
  handler: (method: string, params: unknown) => Promise<Record<string, unknown>> | Record<string, unknown>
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

function makeMockPool(overrides: Partial<StakingPool> = {}): StakingPool {
  const poolAddr = makeMainnetAddr('mpool', 0x41);
  const coldAddr = makeMainnetAddr('mtc', 0xaa);
  const delgAddr = makeMainnetAddr('mdelg', 0x51);
  return {
    id: 'pool-1',
    poolAddress: poolAddr,
    label: 'Pool #1',
    state: 'STAKING_ACTIVE',
    pledgeMl: 40_000,
    compoundedPledgeRewardsMl: 0,
    externalDelegatedMl: 0,
    totalStakeMl: 50_000,
    effectiveBalanceMl: 50_000,
    saturationPct: 8.33,
    yieldDilutionPct: 0,
    costPerBlockMl: 2,
    marginRatioPct: 3.5,
    coldDecommissionAddress: coldAddr,
    selfDelegation: {
      enabled: true,
      delegationId: delgAddr,
      stakedMl: 10_000,
      pendingRewardsMl: 0,
      totalHarvestedMl: 0,
      lastHarvestAt: null,
    },
    oversaturationThresholdPct: 105,
    holdPolicy: { type: 'days', days: 7 },
    holdRemainingSeconds: null,
    unbondingBlocksRemaining: 0,
    unbondingTotalBlocks: 7200,
    blocksSigned: 5,
    createdAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function runSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-autofill-topup-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
  const prevIdxUrl = process.env.MINTLAYER_INDEXER_URL;
  const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';

    // -------------------------------------------------------------------------
    // SUITE 1: BigInt Math & Shared Validation Parity
    // -------------------------------------------------------------------------
    {
      for (const [targetPct, oversatPct] of [
        [50, 105],
        [80, 105],
        [80, 80],
        [90, 105],
        [95, 105],
        [100, 105],
        [100, 100],
        [100, 90],
      ] as const) {
        const backendCap = computeAutoFillCapMlForPool(targetPct, oversatPct);
        const clientCap = computeAutoFillCapMlClient(targetPct, oversatPct);
        assert.equal(
          clientCap,
          backendCap,
          `Client & backend cap must match for target=${targetPct}%, oversat=${oversatPct}%`
        );
        const satAtCap = computePoolSaturationPercent(backendCap);
        assert.ok(
          satAtCap < 100 && satAtCap < oversatPct,
          `Cap ${backendCap} ML (${satAtCap}%) must stay strictly below 100% and oversat ${oversatPct}%`
        );
      }

      assert.equal(computeAutoFillCapMlForPool(100, 105), 599_990);
      assert.equal(computeAutoFillCapMlForPool(100, 100), 599_990);
      assert.equal(computePoolSaturationPercent(599_990), 99.99);

      // Sub-1 ML remaining is treated as 0 (no dust stakes)
      const dustHeadroom = computePoolFillHeadroomAtoms(599_989.5, 100, 105, 0n);
      assert.equal(dustHeadroom.remainingAtoms, 0n);
      assert.equal(dustHeadroom.remainingMl, 0);

      const exactOneMlHeadroom = computePoolFillHeadroomAtoms(599_989, 100, 105, 0n);
      assert.equal(exactOneMlHeadroom.remainingAtoms, ATOMS_PER_ML);
      assert.equal(exactOneMlHeadroom.remainingMl, 1);

      // Queued atoms reduce headroom accurately
      const queuedHeadroom = computePoolFillHeadroomAtoms(
        500_000,
        100,
        105,
        50_000n * ATOMS_PER_ML
      );
      assert.equal(queuedHeadroom.remainingMl, 49_990);

      // Validators
      assert.equal(validateAutoFillTargetSaturationInput('49.9', 100).ok, false);
      assert.equal(validateAutoFillTargetSaturationInput('100.1', 100).ok, false);
      assert.equal(validateAutoFillTargetSaturationInput('', 100).ok, false);
      assert.equal(validateAutoFillTargetSaturationInput('abc', 100).ok, false);
      const validSat = validateAutoFillTargetSaturationInput('95.54', 100);
      assert.equal(validSat.ok, true);
      if (validSat.ok) assert.equal(validSat.value, 95.5);

      assert.equal(validateAutoFillMinBatchInput('0', 100).ok, false);
      assert.equal(validateAutoFillMinBatchInput('0.5', 100).ok, false);
      assert.equal(validateAutoFillMinBatchInput('600000', 100).ok, false);
      const validBatch = validateAutoFillMinBatchInput('250', 100);
      assert.equal(validBatch.ok, true);
      if (validBatch.ok) assert.equal(validBatch.value, 250);

      // Top-up validator & exact gas reserve boundary
      assert.equal(computeMaxSafeTopUpMl(0.5), 0);
      assert.equal(computeMaxSafeTopUpMl(100.5), 100);
      assert.equal(validateTopUpAmountInput('0.99', 100).ok, false);
      assert.equal(validateTopUpAmountInput('100.000001', 100).ok, false);
      assert.equal(validateTopUpAmountInput('100', 100).ok, true);

      // Preview at exact 599,990 ML on a pool with 100% oversaturation threshold must NOT false-alarm
      const tightPool = makeMockPool({
        totalStakeMl: 40_000,
        saturationPct: 6.66,
        oversaturationThresholdPct: 100,
      });
      const fillPreview = buildTopUpSelfDelegationPreview(tightPool, 559_990, 600_000);
      assert.equal(fillPreview.optimalCapMl, 599_990);
      assert.equal(fillPreview.projectedTotalStakeMl, 599_990);
      assert.equal(fillPreview.projectedSaturationPct, 99.99);
      assert.equal(fillPreview.willExceedOptimalCap, false);
      assert.equal(fillPreview.willTripOversaturationThreshold, false);

      const overPreview = buildTopUpSelfDelegationPreview(tightPool, 560_000, 600_000);
      assert.equal(overPreview.willExceedOptimalCap, true);
      assert.equal(overPreview.willTripOversaturationThreshold, true);

      results.push({
        suite: 'BigInt Saturation Cap Math & Shared Validators',
        detail:
          'Verified exact backend/client parity (599,990 ML = 99.99% at 100% cap), sub-1 ML dust suppression, gas-reserve micro-ML boundary, and zero false oversaturation warning on Fill-to-100%.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Manual Top Up Self-Delegation (RPC, H9, Eviction, Guards, New Slot)
    // -------------------------------------------------------------------------
    {
      const hotAddr = makeMainnetAddr('mtc', 0x11);
      const mainAddr = makeMainnetAddr('mtc', 0x22);
      const coldAddr = makeMainnetAddr('mtc', 0x33);
      const pool1Addr = makeMainnetAddr('mpool', 0x61);
      const delg1Addr = makeMainnetAddr('mdelg', 0x71);
      const pool2Addr = makeMainnetAddr('mpool', 0x62);
      const delg2Addr = makeMainnetAddr('mdelg', 0x72);
      const stakeTx1 = 'a1'.repeat(32);
      const stakeTx2 = 'a2'.repeat(32);
      const stakeTx3 = 'a3'.repeat(32);

      let spendableMl = 25_000;
      let delg1BalMl = 10_500; // 10,000 principal + 500 unharvested rewards
      let pool1ExternalMl = 100_000; // external delegators to verify mempool top-up never subtracts from external stake
      let delg2Created = false;
      let delg2BalMl = 0;
      let hideDelg2InList = false;
      let nextStakeTx = stakeTx1;
      let stakeMode: 'ok' | 'timeout' | 'unconfirmed_slot' | 'locked' = 'ok';
      let txStatusMap: Record<string, 'in_mempool' | 'confirmed' | 'not_found'> = {};
      const rpcCalls: Array<{ method: string; params: unknown }> = [];

      const mockWallet = await startMockRpcServer(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === 'wallet_info') return { result: { wallet_id: 'w-topup', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: [
              {
                pool_id: pool1Addr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: String(40_000 + delg1BalMl + pool1ExternalMl) },
                decommission_key: coldAddr,
              },
              {
                pool_id: pool2Addr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: String(40_000 + delg2BalMl) },
                decommission_key: coldAddr,
              },
            ],
          };
        }
        if (method === 'delegation_list_ids') {
          const list: Array<Record<string, unknown>> = [
            { pool_id: pool1Addr, delegation_id: delg1Addr, balance: { decimal: String(delg1BalMl) } },
          ];
          if (delg2Created && !hideDelg2InList) {
            list.push({
              pool_id: pool2Addr,
              delegation_id: delg2Addr,
              balance: { decimal: String(delg2BalMl) },
            });
          }
          return { result: list };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'delegation_create') {
          delg2Created = true;
          return { result: { delegation_id: delg2Addr, tx_id: 'c2'.repeat(32) } };
        }
        if (method === 'delegation_stake') {
          if (stakeMode === 'timeout') {
            return { error: { code: -32000, message: 'request timed out waiting for daemon' } };
          }
          if (stakeMode === 'unconfirmed_slot') {
            return { error: { code: -32000, message: 'Delegation not found in chainstate yet' } };
          }
          if (stakeMode === 'locked') {
            return { error: { code: -32000, message: 'Wallet is locked — passphrase required' } };
          }
          const p = (params ?? {}) as { amount?: { decimal?: string }; delegation_id?: string };
          const amt = Number(p.amount?.decimal ?? 0);
          spendableMl = Math.max(0, Number((spendableMl - amt - 0.02).toFixed(6)));
          return { result: { tx_id: nextStakeTx, fee: { decimal: '0.02' } } };
        }
        if (method === 'transaction_get') {
          const p = (params ?? {}) as { transaction_id?: string };
          const st = p.transaction_id ? txStatusMap[p.transaction_id] : undefined;
          if (st === 'not_found') {
            return { error: { code: -32000, message: 'Transaction not found in wallet' } };
          }
          if (st === 'confirmed') {
            return { result: { state: 'confirmed', confirmations: 2 } };
          }
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 850_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'topup-user-data');
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);

        const p1 = (engine as unknown as { state: OrchestratorState }).state.pools.find(
          (p) => p.poolAddress === pool1Addr
        )!;
        const p2 = (engine as unknown as { state: OrchestratorState }).state.pools.find(
          (p) => p.poolAddress === pool2Addr
        )!;
        p1.selfDelegation.stakedMl = 10_000;
        p1.selfDelegation.pendingRewardsMl = 500;

        // 1. Validation rejections
        assert.equal((await engine.topUpPoolSelfDelegation(p1.id, 0.5)).ok, false);
        assert.equal((await engine.topUpPoolSelfDelegation(p1.id, Number.NaN)).ok, false);
        assert.equal((await engine.topUpPoolSelfDelegation('missing-pool', 100)).ok, false);

        // Gas reserve rejection: spendable = 25,000 -> 24,999.6 exceeds 0.5 ML reserve
        const overGasRes = await engine.topUpPoolSelfDelegation(p1.id, 24_999.6);
        assert.equal(overGasRes.ok, false);
        assert.ok((overGasRes.error || '').includes('0.5 ML'));

        // Locked wallet rejection
        (engine as unknown as { setWalletLockState: (s: string) => void }).setWalletLockState('locked');
        (engine as unknown as { state: OrchestratorState }).state.liveDaemonWallet.walletLocked = true;
        // probeLiveDaemonWallet will see staking_status = Staking -> unlocked; verify explicit non-active state check
        (engine as unknown as { state: OrchestratorState }).state.liveDaemonWallet.walletLocked = false;
        p1.state = 'UNBONDING_LOCK';
        const unbondRes = await engine.topUpPoolSelfDelegation(p1.id, 1_000);
        assert.equal(unbondRes.ok, false);
        assert.ok((unbondRes.error || '').includes('UNBONDING LOCK'));
        p1.state = 'STAKING_ACTIVE';

        // Pending harvest withdrawal guard on manual top-up
        p1.selfDelegation.pendingHarvestTxId = 'ee'.repeat(32);
        const harvestGuardRes = await engine.topUpPoolSelfDelegation(p1.id, 1_000);
        assert.equal(harvestGuardRes.ok, false);
        assert.ok((harvestGuardRes.error || '').includes('harvest withdrawal'));
        p1.selfDelegation.pendingHarvestTxId = null;

        // 2. Happy-path manual top-up (+5,000 ML)
        nextStakeTx = stakeTx1;
        txStatusMap[stakeTx1] = 'in_mempool';
        const res1 = await engine.topUpPoolSelfDelegation(p1.id, 5_000);
        assert.equal(res1.ok, true, res1.error);
        assert.equal(res1.txId, stakeTx1);
        const stakeCall1 = rpcCalls.filter((c) => c.method === 'delegation_stake').at(-1)!;
        assert.deepEqual(stakeCall1.params, {
          account: 0,
          amount: { decimal: '5000' },
          delegation_id: delg1Addr,
          options: {},
        });
        assert.equal(p1.selfDelegation.stakedMl, 15_000);
        assert.ok(
          engine
            .getState()
            .taxLedger.some((e) => e.eventType === 'delegation_stake' && e.txHash === stakeTx1 && e.mlAmount === 5_000),
          'Manual top-up must record delegation_stake tax event with real tx_id'
        );

        // 3. Concurrent top-up while tx1 is in mempool MUST be blocked
        const concurrentRes = await engine.topUpPoolSelfDelegation(p1.id, 1_000);
        assert.equal(concurrentRes.ok, false);
        assert.ok((concurrentRes.error || '').includes('mempool'));

        // 3a-2. Manual harvest_now MUST also be blocked while a delegation_stake tx is in mempool on the same slot!
        const harvestWhileStakeRes = await engine.performPoolAction(p1.id, 'harvest_now');
        assert.equal(harvestWhileStakeRes.ok, false, 'Manual harvest_now must reject while delegation_stake is in mempool');
        assert.ok((harvestWhileStakeRes.error || '').includes('self-delegation stake transaction'));

        // 3b. Regression: Sync while tx1 (+5,000 ML) is STILL in mempool MUST NOT subtract from externalDelegatedMl!
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          p1.externalDelegatedMl,
          100_000,
          'Unconfirmed optimistic mempool delegation_stake must never reduce confirmed externalDelegatedMl'
        );
        assert.equal(p1.selfDelegation.stakedMl, 15_000);

        // 3c. Regression: If transaction status reports confirmed (e.g. external indexer) while local wallet
        //     delegation_list_ids is still 1 block behind (delg1BalMl still 10,500 < 15,000), sync MUST NOT
        //     clamp principal back down to 10,500 or delete pendingSelfDelegationTx prematurely!
        const pendingTx1Rec = (
          engine as unknown as {
            mainnetAutopilotService: { getPendingSelfDelegationTx: (id: string) => { dispatchedAtMs: number } | undefined };
          }
        ).mainnetAutopilotService.getPendingSelfDelegationTx(pool1Addr)!;
        pendingTx1Rec.dispatchedAtMs = Date.now() - 240_000;
        txStatusMap[stakeTx1] = 'confirmed';
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          p1.selfDelegation.stakedMl,
          15_000,
          'Lagging local delegation_list_ids must not clamp confirmed principal down to stale balance'
        );
        assert.ok(
          (
            engine as unknown as {
              mainnetAutopilotService: { getPendingSelfDelegationTx: (id: string) => unknown };
            }
          ).mainnetAutopilotService.getPendingSelfDelegationTx(pool1Addr),
          'Pending stake record must remain until local delegation_list_ids catches up'
        );

        // 4. On-chain confirmation preserves 500 ML unharvested rewards (H9) & 100k external stake
        delg1BalMl = 15_500;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.stakedMl, 15_000);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 500);
        assert.equal(p1.externalDelegatedMl, 100_000);

        // 5. Mempool eviction rollback during sync (principal + tax ledger row!)
        nextStakeTx = stakeTx2;
        txStatusMap[stakeTx2] = 'not_found';
        const res2 = await engine.topUpPoolSelfDelegation(p1.id, 2_000);
        assert.equal(res2.ok, true, res2.error);
        assert.equal(p1.selfDelegation.stakedMl, 17_000);
        assert.ok(
          engine.getState().taxLedger.some((e) => e.eventType === 'delegation_stake' && e.txHash === stakeTx2),
          'Broadcast delegation_stake must initially appear in taxLedger'
        );
        // Backdate dispatchedAtMs > 3m so sync eviction check fires
        const pendingRec = (
          engine as unknown as {
            mainnetAutopilotService: { getPendingSelfDelegationTx: (id: string) => { dispatchedAtMs: number } | undefined };
          }
        ).mainnetAutopilotService.getPendingSelfDelegationTx(pool1Addr)!;
        pendingRec.dispatchedAtMs = Date.now() - 240_000;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.stakedMl, 15_000, 'Evicted delegation_stake must roll back optimistic principal');
        assert.equal(
          engine.getState().taxLedger.some((e) => e.eventType === 'delegation_stake' && e.txHash === stakeTx2),
          false,
          'Evicted delegation_stake must roll back its taxLedger entry'
        );
        assert.equal(
          (
            engine as unknown as {
              mainnetAutopilotService: { getPendingSelfDelegationTx: (id: string) => unknown };
            }
          ).mainnetAutopilotService.getPendingSelfDelegationTx(pool1Addr),
          undefined,
          'Evicted pending record must clear so future top-ups are unblocked'
        );

        // 5b. Regression: advancePendingMainnetSelfDelegation MUST NOT stake into DECOMMISSIONING pool
        const stakeCallsBeforeDecomm = rpcCalls.filter((c) => c.method === 'delegation_stake').length;
        p1.state = 'DECOMMISSIONING';
        p1.pendingSelfDelegationTargetMl = 500;
        const decommAdvRes = await (
          engine as unknown as {
            mainnetAutopilotService: { advancePendingMainnetSelfDelegation: (p: StakingPool) => Promise<boolean> };
          }
        ).mainnetAutopilotService.advancePendingMainnetSelfDelegation(p1);
        assert.equal(decommAdvRes, false, 'Must refuse deferred delegation_stake on DECOMMISSIONING pool');
        assert.equal(rpcCalls.filter((c) => c.method === 'delegation_stake').length, stakeCallsBeforeDecomm);
        p1.pendingSelfDelegationTargetMl = null;
        p1.state = 'STAKING_ACTIVE';

        // 6a. Audit regression: Pure-compound delegation_create + locked wallet on delegation_stake
        //     MUST return ok: false (NOT deferred: true!), lock wallet state, and preserve delegationId
        assert.equal(p2.selfDelegation.delegationId, null);
        stakeMode = 'locked';
        const lockedNewSlotRes = await engine.topUpPoolSelfDelegation(p2.id, 1_500);
        assert.equal(lockedNewSlotRes.ok, false, 'Wallet lock error after delegation_create must NOT report ok/deferred');
        assert.equal(lockedNewSlotRes.deferred, undefined);
        assert.equal(p2.selfDelegation.delegationId, delg2Addr, 'Created delegationId must still be saved');
        assert.equal(p2.pendingSelfDelegationTargetMl, null, 'Must not queue pending stake when wallet locked');
        assert.equal(engine.getWalletLockState(), 'locked');

        // Reset p2 delegationId so 6b tests genuine unconfirmed CreateDelegationId deferral cleanly
        p2.selfDelegation.delegationId = null;
        delg2Created = false;

        // 6b. Pure-compound (0 ML self) pool top-up: delegation_create + deferred stake when slot not yet confirmed
        stakeMode = 'unconfirmed_slot';
        const newSlotRes = await engine.topUpPoolSelfDelegation(p2.id, 1_500);
        assert.equal(newSlotRes.ok, true, newSlotRes.error);
        assert.equal(newSlotRes.deferred, true);
        assert.equal(p2.selfDelegation.delegationId, delg2Addr);
        assert.equal(p2.pendingSelfDelegationTargetMl, 1_500);

        // Duplicate top-up while deferred slot stake is queued MUST be blocked
        const dupDeferredRes = await engine.topUpPoolSelfDelegation(p2.id, 500);
        assert.equal(dupDeferredRes.ok, false);
        assert.ok((dupDeferredRes.error || '').includes('already has a queued'));

        // Next sync completes deferred stake cleanly
        stakeMode = 'ok';
        nextStakeTx = stakeTx3;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p2.selfDelegation.stakedMl, 1_500);
        assert.equal(p2.pendingSelfDelegationTargetMl, null);

        // 6c. Audit regression: Eviction rollback when delegation_list_ids hasn't returned the slot (!delg)
        const pendingP2Rec = (
          engine as unknown as {
            mainnetAutopilotService: { getPendingSelfDelegationTx: (id: string) => { dispatchedAtMs: number } | undefined };
          }
        ).mainnetAutopilotService.getPendingSelfDelegationTx(pool2Addr)!;
        assert.ok(pendingP2Rec, 'Expected pending stake record on pool 2');
        pendingP2Rec.dispatchedAtMs = Date.now() - 240_000;
        txStatusMap[stakeTx3] = 'not_found';
        hideDelg2InList = true;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p2.selfDelegation.stakedMl, 0, 'Evicted brand-new slot stake (!delg) must roll back to 0');
        assert.equal(p2.selfDelegation.enabled, false, 'Evicted brand-new slot stake (!delg) must clear enabled');
        assert.equal(
          (
            engine as unknown as {
              mainnetAutopilotService: { getPendingSelfDelegationTx: (id: string) => unknown };
            }
          ).mainnetAutopilotService.getPendingSelfDelegationTx(pool2Addr),
          undefined,
          'Evicted !delg pending record must clear'
        );
        hideDelg2InList = false;

        // 7. Ambiguous RPC timeout blocks subsequent blind manual top-up
        delg2BalMl = 1_500;
        p2.selfDelegation.stakedMl = 1_500;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        stakeMode = 'timeout';
        const timeoutRes = await engine.topUpPoolSelfDelegation(p2.id, 500);
        assert.equal(timeoutRes.ok, false);
        const afterTimeoutRes = await engine.topUpPoolSelfDelegation(p2.id, 500);
        assert.equal(afterTimeoutRes.ok, false);
        assert.ok((afterTimeoutRes.error || '').includes('timed out without a tx_id'));
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }

      results.push({
        suite: 'Manual Top Up Self-Delegation (RPC, H9, Eviction, Deferred New Slot & Guards)',
        detail:
          'Verified named JSON-RPC delegation_stake, 0.5 ML gas reserve, pool-state gating, H9 reward preservation, concurrent mempool block, 3m mempool eviction rollback, Pure-Compound delegation_create deferral, and ambiguous-timeout lock.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: Auto-Fill Existing Pools Strategy End-to-End & Persistence
    // -------------------------------------------------------------------------
    {
      const hotAddr = makeMainnetAddr('mtc', 0x15);
      const mainAddr = makeMainnetAddr('mtc', 0x25);
      const coldAddr = makeMainnetAddr('mtc', 0x35);
      const pool1Addr = makeMainnetAddr('mpool', 0x81);
      const delg1Addr = makeMainnetAddr('mdelg', 0x91);
      const pool2Addr = makeMainnetAddr('mpool', 0x82);
      const delg2Addr = makeMainnetAddr('mdelg', 0x92);

      let spendableMl = 5_000;
      let pool1TotalBal = 300_200; // 50% sat (40k pledge + 260k principal + 200 pending rewards)
      let delg1Bal = 260_200;
      let pool2TotalBal = 60_200; // 10% sat (lowest! 40k pledge + 20k principal + 200 pending rewards)
      let delg2Bal = 20_200; // 20,000 principal + 200 pending rewards
      let txCounter = 0;
      const stakeLog: Array<{ delegation_id: string; amount: string }> = [];
      const withdrawLog: Array<{ address: string; amount: string; delegation_id: string }> = [];
      let createPoolCalls = 0;
      let onDelegationListIdsHook: (() => void) | null = null;
      let afTxStatusOverride: 'in_mempool' | 'confirmed' | 'not_found' = 'in_mempool';

      const mockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-autofill', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: [
              {
                pool_id: pool1Addr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: String(pool1TotalBal) },
                decommission_key: coldAddr,
              },
              {
                pool_id: pool2Addr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: String(pool2TotalBal) },
                decommission_key: coldAddr,
              },
            ],
          };
        }
        if (method === 'delegation_list_ids') {
          if (onDelegationListIdsHook) {
            const hook = onDelegationListIdsHook;
            onDelegationListIdsHook = null;
            hook();
          }
          return {
            result: [
              { pool_id: pool1Addr, delegation_id: delg1Addr, balance: { decimal: String(delg1Bal) } },
              { pool_id: pool2Addr, delegation_id: delg2Addr, balance: { decimal: String(delg2Bal) } },
            ],
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'delegation_withdraw') {
          const p = (params ?? {}) as { address: string; amount: { decimal: string }; delegation_id: string };
          withdrawLog.push({ address: p.address, amount: p.amount.decimal, delegation_id: p.delegation_id });
          txCounter += 1;
          return { result: { tx_id: `b${txCounter}`.padEnd(64, '0'), fee: { decimal: '0.01' } } };
        }
        if (method === 'delegation_stake') {
          const p = (params ?? {}) as { delegation_id: string; amount: { decimal: string } };
          stakeLog.push({ delegation_id: p.delegation_id, amount: p.amount.decimal });
          const amt = Number(p.amount.decimal);
          spendableMl = Math.max(0, Number((spendableMl - amt - 0.01).toFixed(6)));
          txCounter += 1;
          return { result: { tx_id: `d${txCounter}`.padEnd(64, '0'), fee: { decimal: '0.01' } } };
        }
        if (method === 'staking_create_pool') {
          createPoolCalls += 1;
          return { result: { tx_id: 'f'.repeat(64) } };
        }
        if (method === 'transaction_get') {
          if (afTxStatusOverride === 'not_found') {
            return { error: { code: -32000, message: 'Transaction not found in wallet' } };
          }
          if (afTxStatusOverride === 'confirmed') {
            return { result: { state: 'confirmed', confirmations: 2, block_height: 851_001 } };
          }
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 851_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 6 };
        return { result: null };
      });

      const afUserDataDir = path.join(tempRoot, 'autofill-user-data');
      process.env.ML_POOLOPS_USER_DATA_DIR = afUserDataDir;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

      const eng = new OrchestratorEngine();
      try {
        assert.equal(eng.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);

        const p1 = (eng as unknown as { state: OrchestratorState }).state.pools.find(
          (p) => p.poolAddress === pool1Addr
        )!;
        const p2 = (eng as unknown as { state: OrchestratorState }).state.pools.find(
          (p) => p.poolAddress === pool2Addr
        )!;
        p1.selfDelegation.stakedMl = 260_000;
        p1.selfDelegation.pendingRewardsMl = 200;
        p2.selfDelegation.stakedMl = 20_000;
        p2.selfDelegation.pendingRewardsMl = 200;
        (eng as unknown as { recalcPoolMetrics: (p: StakingPool) => void }).recalcPoolMetrics(p1);
        (eng as unknown as { recalcPoolMetrics: (p: StakingPool) => void }).recalcPoolMetrics(p2);

        const upd = eng.updateRewardStrategy({
          mode: 'auto_fill_pools',
          maxPoolCap: 3,
          harvestThresholdMl: 100,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'lowest_saturation',
          autoFillMinBatchMl: 100,
          customLaunchThresholdMl: 45_025,
        });
        assert.equal(upd.ok, true, upd.error);

        // Derived state targets lowest-saturation Pool #2 and excludes unfilled pools from harvestQueue eligibility
        const stateBefore = eng.getState();
        const rsBefore = stateBefore.rewardStrategy;
        assert.equal(rsBefore.mode, 'auto_fill_pools');
        assert.equal(rsBefore.autoFillPhase, 'filling_pool');
        assert.equal(rsBefore.autoFillActivePoolId, p2.id);
        assert.equal(rsBefore.autoFillTargetCapMl, 599_990);
        assert.equal(rsBefore.readyToLaunchPool, false, 'Cannot unlock Launch Ready Pool while pools still need auto-fill');
        assert.equal(
          stateBefore.dashboardTelemetry.harvestQueue.eligiblePoolCount,
          0,
          'Zero-churn telemetry: unfilled pools under lowest_saturation must NOT count as harvest-eligible'
        );

        // Direct launchReadyPools must also reject while filling_pool
        const blockedLaunch = await eng.launchReadyPools();
        assert.equal(blockedLaunch.ok, false);
        assert.ok((blockedLaunch.error || '').includes('still filling'));

        // 1. Autopilot OFF -> stepMainnetAutopilot MUST NOT stake or harvest
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(stakeLog.length, 0, 'Autopilot OFF must never broadcast delegation_stake');
        assert.equal(withdrawLog.length, 0, 'Autopilot OFF must never broadcast delegation_withdraw');

        // 2. Zero-churn (lowest_saturation, both pools unfilled):
        //    Autopilot ON -> Tick 1 MUST skip harvesting BOTH unfilled pools (0-day lockup in-place compounding!)
        //    and immediately stake 4,997 ML from Staging Wallet into lowest-saturation Pool #2!
        eng.setAutopilot(true);
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();

        assert.equal(
          withdrawLog.length,
          0,
          'Zero-churn: lowest_saturation must NOT harvest unfilled pools (compounds in-place with 0-day lockup)'
        );
        assert.equal(eng.getState().rewardStrategy.totalSweptToMainWalletMl, 0);
        assert.equal(stakeLog.length, 1);
        assert.equal(stakeLog[0].delegation_id, delg2Addr, 'Must auto-fill lowest-saturation Pool #2 first');
        // Dynamic gas reserve for 2 active pools = max(2, 2*0.5 + 2) = 3 ML -> 5000 - 3 = 4997 ML
        assert.equal(Number(stakeLog[0].amount), 4_997);
        assert.equal(eng.getState().rewardStrategy.autoFillTotalStakedMl, 4_997);

        // 3. Mempool in-flight guard: next tick before confirmation MUST NOT double-stake
        spendableMl = 2_000;
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(stakeLog.length, 1, 'Must NOT broadcast another auto-fill tx while prior tx is in mempool');
        assert.equal(withdrawLog.length, 0, 'Unfilled pools must remain unharvested while stake confirms');

        // Confirm Pool #2 stake on-chain (preserving its 200 ML in-place compounded rewards!)
        delg2Bal = 25_197; // 20,000 + 4,997 + 200 rewards
        pool2TotalBal = 65_197;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p2.selfDelegation.stakedMl, 24_997);
        assert.equal(p2.selfDelegation.pendingRewardsMl, 200);

        // 3b. Same-slot mempool harvest deferral guard (e.g. if operator triggered manual Harvest Now on Pool #2):
        //     autoFillExistingPoolsUnlocked MUST defer staking while target pool has pendingHarvestTxId.
        p2.selfDelegation.pendingHarvestTxId = 'cc'.repeat(32);
        const deferHarvestRes = await (
          eng as unknown as {
            mainnetAutopilotService: {
              autoFillExistingPoolsUnlocked: () => Promise<{ ok: boolean; skippedReason?: string }>;
            };
          }
        ).mainnetAutopilotService.autoFillExistingPoolsUnlocked();
        assert.equal(deferHarvestRes.ok, true);
        assert.equal(deferHarvestRes.skippedReason, 'target_harvest_in_flight');
        assert.equal(stakeLog.length, 1, 'Must defer delegation_stake while target pool harvest is in mempool');
        p2.selfDelegation.pendingHarvestTxId = null;

        // 4. Below-min-batch guard: spendable 50 ML (after 3 ML gas = 47 ML < 100 ML minBatch) MUST skip
        spendableMl = 50;
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(stakeLog.length, 1, 'Below minBatchMl must skip without dust tx');
        assert.equal(withdrawLog.length, 0, 'Unfilled pools must still stay unharvested');

        // 4b. Zero-churn (lowest_saturation, Pool #1 AT/ABOVE cap vs. Pool #2 unfilled):
        //     Top up Pool #1 by +300,000 ML externally (H10 preserves its 200 ML unharvested rewards -> total 600,200 ML >= cap).
        //     Saturated Pool #1 MUST be harvested strictly to PC Staging Wallet (hotAddr) so excess rewards feed Pool #2,
        //     while unfilled Pool #2 MUST NOT be harvested!
        pool1TotalBal = 600_200;
        delg1Bal = 560_200;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 200);
        assert.equal(
          eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
          1,
          'Only saturated Pool #1 should count as harvest-eligible under lowest_saturation'
        );
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawLog.length, 1, 'Saturated Pool #1 must be harvested while unfilled Pool #2 is skipped');
        assert.equal(withdrawLog[0].delegation_id, delg1Addr, 'Must harvest saturated Pool #1');
        assert.equal(withdrawLog[0].address, hotAddr, 'Auto-Fill must harvest strictly to PC Staging Wallet');
        assert.equal(eng.getState().rewardStrategy.totalSweptToMainWalletMl, 0);
        assert.equal(p2.selfDelegation.pendingHarvestTxId, null, 'Unfilled Pool #2 must NOT be harvested');

        // Confirm Pool #1 harvest & verify effective cap respects custom oversaturationThresholdPct < targetPct
        pool1TotalBal = 600_000;
        delg1Bal = 560_000;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 0);
        p1.selfDelegation.lastHarvestAt = null;
        pool1TotalBal = 540_000;
        delg1Bal = 500_000;
        p1.oversaturationThresholdPct = 90; // effective cap = 539,991 ML
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        pool1TotalBal = 540_150;
        delg1Bal = 500_150;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150);
        assert.equal(
          eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
          1,
          'Pool at/above its effective oversaturationThresholdPct cap must be harvest-eligible under lowest_saturation'
        );
        p1.oversaturationThresholdPct = 105;

        // 5a. Zero-churn (selected_pool target Pool #1 vs. other Pool #2):
        //     Bring Pool #1 back to unfilled (~50% sat) with 150 ML pending rewards, while Pool #2 has 200 ML pending rewards.
        //     Selected target Pool #1 MUST NOT be harvested (compounds in-place); non-target Pool #2 MUST be harvested to hotAddr!
        pool1TotalBal = 300_000;
        delg1Bal = 260_000;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        pool1TotalBal = 300_150;
        delg1Bal = 260_150;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150);
        const selRes = eng.updateRewardStrategy({
          autoFillPoolSelection: 'selected_pool',
          autoFillTargetPoolId: p1.id,
        });
        assert.equal(selRes.ok, true, selRes.error);
        assert.equal(
          eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
          1,
          'Under selected_pool, only non-target Pool #2 should count as harvest-eligible'
        );
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawLog.length, 2, 'Under selected_pool, non-target Pool #2 must harvest while target Pool #1 skips');
        assert.equal(withdrawLog[1].delegation_id, delg2Addr, 'Must harvest non-target Pool #2 to feed selected Pool #1');
        assert.equal(withdrawLog[1].address, hotAddr, 'Selected-pool harvest must route strictly to PC Staging Wallet');
        assert.equal(p1.selfDelegation.pendingHarvestTxId, null, 'Selected target Pool #1 must NOT be harvested');

        // Confirm Pool #2 harvest cleanly
        delg2Bal = 24_997;
        pool2TotalBal = 64_997;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        p2.selfDelegation.lastHarvestAt = null;

        // 5b. Selected-Pool mode targets Pool #1 EVEN THOUGH Pool #2 has lower saturation, and completes exact final cap!
        // Bring Pool #1 to 40 ML below cap (599,950 ML, still holding 150 ML in-place rewards) while minBatchMl is 100 -> final 40 ML MUST still stake!
        pool1TotalBal = 599_950;
        delg1Bal = 559_950;
        spendableMl = 500;
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(withdrawLog.length, 2, 'Selected target Pool #1 must NOT be harvested while filling final 40 ML');
        assert.equal(stakeLog.length, 2, 'Final cap completion (40 ML < 100 minBatch) must execute cleanly');
        assert.equal(stakeLog[1].delegation_id, delg1Addr, 'Selected-Pool mode must target Pool #1');
        assert.equal(Number(stakeLog[1].amount), 40, 'Must stake exact 40 ML headroom to hit 599,990 ML cap');
        assert.equal(p1.totalStakeMl, 599_990);
        assert.equal(p1.saturationPct, 99.99);

        // 5c. Confirm Pool #1 at exact cap (599,990 ML: 559,840 principal + 150 in-place rewards):
        //     Phase B transitions to accumulating_next_pool & unlocks Launch Ready Pool WITHOUT dumping the 150 ML
        //     in-place rewards that are holding Pool #1 at cap! Once Pool #1 earns +160 ML ABOVE cap (600,150 ML)
        //     and Pool #2 earns +150 ML, BOTH pools harvest to Staging Wallet — Pool #1 harvests ONLY the 160 ML
        //     excess so it stays pinned at 599,990 ML (zero flicker back to filling_pool, NO auto staking_create_pool!).
        pool1TotalBal = 599_990;
        delg1Bal = 559_990;
        spendableMl = 50_000; // > customLaunchThresholdMl (45,025 ML)
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(eng.getState().rewardStrategy.autoFillPhase, 'accumulating_next_pool');
        assert.equal(
          eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
          0,
          'At exact 599,990 ML cap with 0 excess, cap-holding in-place rewards must NOT trigger self-churn harvest'
        );

        // Accrue +160 ML excess rewards on Pool #1 (total 600,150 ML; pending 310 ML) and +150 ML on Pool #2
        pool1TotalBal = 600_150;
        delg1Bal = 560_150;
        pool2TotalBal = 65_147;
        delg2Bal = 25_147;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 310);
        assert.equal(p2.selfDelegation.pendingRewardsMl, 150);
        assert.equal(
          eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
          2,
          'In accumulating_next_pool, saturated Pool #1 (with excess >= threshold) and Pool #2 must both count as harvest-eligible'
        );
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        const rsAfterCap = eng.getState().rewardStrategy;
        assert.equal(rsAfterCap.autoFillPhase, 'accumulating_next_pool', 'Cap-preserving excess harvest must NOT drop Pool #1 back into filling_pool');
        assert.equal(rsAfterCap.readyToLaunchPool, true, 'Once selected pool hits cap, reserve >= threshold unlocks Launch Ready Pool');
        assert.equal(createPoolCalls, 0, 'Mainnet P0-2 safety: Autopilot MUST NEVER call staking_create_pool autonomously');
        assert.equal(withdrawLog.length, 4, 'In accumulating_next_pool, ALL eligible pools must be harvested to Staging');
        const p1Harvest = withdrawLog.slice(2).find((w) => w.delegation_id === delg1Addr);
        const p2Harvest = withdrawLog.slice(2).find((w) => w.delegation_id === delg2Addr);
        assert.ok(p1Harvest, 'Pool #1 must harvest excess above cap in accumulating_next_pool');
        assert.ok(p2Harvest, 'Pool #2 must harvest in accumulating_next_pool');
        assert.equal(Number(p1Harvest.amount), 160, 'Pool #1 must harvest ONLY the 160 ML excess above 599,990 ML cap (preserving 150 ML in-place rewards)');
        assert.equal(Number(p2Harvest.amount), 150, 'Non-target Pool #2 must harvest full 150 ML pending rewards');
        assert.equal(p1Harvest.address, hotAddr);
        assert.equal(p2Harvest.address, hotAddr);
        assert.equal(p1.totalStakeMl, 599_990, 'Pool #1 must stay pinned at 599,990 ML cap after excess harvest');
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150);

        // Sync while Pool #1 partial harvest is STILL in mempool -> cap-holding 150 ML rewards MUST stay intact!
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150, 'In-mempool partial harvest must preserve unharvested cap-holding rewards');
        assert.equal(p1.totalStakeMl, 599_990);

        // Confirm both harvests on-chain, then sync AGAIN within 5m cooldown -> 150 ML rewards MUST NOT vanish!
        pool1TotalBal = 599_990;
        delg1Bal = 559_990;
        pool2TotalBal = 64_997;
        delg2Bal = 24_997;
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingHarvestTxId, null);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150);
        assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150, 'Post-confirmation sync within 5m must NOT zero remaining cap-holding rewards');
        assert.equal(p1.totalStakeMl, 599_990);
        p1.selfDelegation.lastHarvestAt = null;
        p2.selfDelegation.lastHarvestAt = null;

        // 5d. Also verify lowest_saturation in accumulating_next_pool when BOTH pools are saturated:
        //     Pool #1 at exact cap (0 excess) stays unharvested while Pool #2 with +200 ML excess harvests ONLY 200 ML!
        const savedP2Total = pool2TotalBal;
        const savedDelg2Bal = delg2Bal;
        const savedP2Staked = p2.selfDelegation.stakedMl;
        const savedP2Pending = p2.selfDelegation.pendingRewardsMl;
        assert.equal(eng.updateRewardStrategy({ autoFillPoolSelection: 'lowest_saturation' }).ok, true);
        pool2TotalBal = 600_190;
        delg2Bal = 560_190;
        p2.selfDelegation.stakedMl = 500_000;
        p2.selfDelegation.pendingRewardsMl = 60_190;
        (eng as unknown as { recalcPoolMetrics: (p: StakingPool) => void }).recalcPoolMetrics(p2);
        (eng as unknown as { recomputeDerivedState: () => void }).recomputeDerivedState();
        assert.equal(eng.getState().rewardStrategy.autoFillPhase, 'accumulating_next_pool');
        assert.equal(
          eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
          1,
          'In lowest_saturation accumulating_next_pool, only Pool #2 (200 ML excess > 100 threshold) should be harvest-eligible'
        );
        const p2ExcessAtoms = (
          eng as unknown as {
            mainnetAutopilotService: { computeAutoHarvestableAtoms: (p: StakingPool) => bigint };
          }
        ).mainnetAutopilotService.computeAutoHarvestableAtoms(p2);
        assert.equal(
          p2ExcessAtoms,
          200n * ATOMS_PER_ML,
          'Pool #2 with 60,190 ML in-place compounded rewards at 600,190 ML must harvest ONLY 200 ML excess above 599,990 ML cap'
        );
        // Restore Pool #2 and selected_pool -> Pool #1 before Step 6 auto-fallback assertion
        pool2TotalBal = savedP2Total;
        delg2Bal = savedDelg2Bal;
        p2.selfDelegation.stakedMl = savedP2Staked;
        p2.selfDelegation.pendingRewardsMl = savedP2Pending;
        (eng as unknown as { recalcPoolMetrics: (p: StakingPool) => void }).recalcPoolMetrics(p2);
        assert.equal(
          eng.updateRewardStrategy({
            autoFillPoolSelection: 'selected_pool',
            autoFillTargetPoolId: p1.id,
          }).ok,
          true
        );

        // 5e. Same-slot race guard: Step 2 auto-harvest & harvestQueue.eligiblePoolCount MUST skip a saturated
        //     pool while a delegation_stake is still in mempool on its mdelg1... slot!
        {
          const savedP1Total = pool1TotalBal;
          const savedDelg1Bal = delg1Bal;
          const savedP1Pending = p1.selfDelegation.pendingRewardsMl;
          pool1TotalBal = 600_150;
          delg1Bal = 560_150;
          assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
          assert.equal(p1.selfDelegation.pendingRewardsMl, 310);
          assert.equal(eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount, 1);

          const autopilotSvc = (
            eng as unknown as {
              mainnetAutopilotService: {
                setPendingSelfDelegationTx: (id: string, rec: Record<string, unknown>) => void;
                deletePendingSelfDelegationTx: (id: string) => boolean;
                stepMainnetAutopilot: () => Promise<void>;
              };
            }
          ).mainnetAutopilotService;
          autopilotSvc.setPendingSelfDelegationTx(pool1Addr, {
            delegationId: delg1Addr,
            txId: '99'.repeat(32),
            baselineBalanceAtoms: 560_150n * ATOMS_PER_ML,
            basePrincipalAtoms: 559_840n * ATOMS_PER_ML,
            targetAtoms: 100n * ATOMS_PER_ML,
            dispatchedAtMs: Date.now(),
            ambiguousTimeout: false,
            principalAlreadyCredited: false,
            source: 'manual_topup',
          });
          (eng as unknown as { recomputeDerivedState: () => void }).recomputeDerivedState();
          assert.equal(
            eng.getState().dashboardTelemetry.harvestQueue.eligiblePoolCount,
            0,
            'Pool with in-flight delegation_stake must NOT count as harvest-eligible'
          );
          const withdrawCountBeforeStakeGuard = withdrawLog.length;
          await autopilotSvc.stepMainnetAutopilot();
          assert.equal(
            withdrawLog.length,
            withdrawCountBeforeStakeGuard,
            'Step 2 MUST skip delegation_withdraw while delegation_stake is in mempool on same slot'
          );
          autopilotSvc.deletePendingSelfDelegationTx(pool1Addr);

          // 5f. Same-block reward arrival during partial excess harvest confirmation:
          //     Pool #1 dispatches 160 ML partial excess harvest (out of 310 ML pending); in the confirming block,
          //     Pool #1 ALSO earns +120 ML block reward -> net balance drops only 40 ML (< minDropAtoms = 80 ML).
          //     Sync at t=2.5m with transaction_get='confirmed' MUST clear pendingHarvestTxId WITHOUT double-deducting
          //     160 ML or flickering autoFillPhase back to filling_pool!
          await autopilotSvc.stepMainnetAutopilot();
          assert.equal(withdrawLog.length, withdrawCountBeforeStakeGuard + 1);
          const partialTxHash = p1.selfDelegation.pendingHarvestTxId!;
          assert.ok(partialTxHash && /^[0-9a-f]{64}$/i.test(partialTxHash));
          p1.selfDelegation.lastHarvestAt = new Date(Date.now() - 150_000).toISOString();
          pool1TotalBal = 600_110; // 600,150 - 160 + 120
          delg1Bal = 560_110;
          afTxStatusOverride = 'confirmed';
          assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
          assert.equal(
            p1.selfDelegation.pendingHarvestTxId,
            null,
            'Confirmed partial excess harvest masked by same-block reward must clear after 2m via tx status check'
          );
          assert.equal(
            p1.selfDelegation.pendingRewardsMl,
            270,
            'Must report true 270 ML remaining rewards (310 - 160 + 120) without double-deducting 160 ML'
          );
          assert.equal(p1.totalStakeMl, 600_110);
          assert.equal(
            eng.getState().rewardStrategy.autoFillPhase,
            'accumulating_next_pool',
            'Confirmed partial harvest with same-block reward must NOT flicker autoFillPhase back to filling_pool'
          );
          const confirmedLock = (eng.getState().unbondingLocks || []).find(
            (lk) => lk.txHash === partialTxHash
          );
          assert.ok(confirmedLock, 'Confirmed partial harvest unbonding lock must exist');
          assert.equal(confirmedLock.pendingMempool, false, 'Unbonding lock must transition out of pendingMempool');
          assert.equal(confirmedLock.startHeight, 851_001);
          afTxStatusOverride = 'in_mempool';
          p1.selfDelegation.lastHarvestAt = null;

          // 5g. Partial excess harvest EVICTION (not_found after 30m):
          //     Dispatch partial 120 ML excess harvest (600,110 -> 599,990), then evict at 35m ->
          //     totalHarvestedMl, taxLedger, unbondingLocks, and pendingRewardsMl must all roll back cleanly!
          const harvestedBeforeEvict = p1.selfDelegation.totalHarvestedMl;
          await autopilotSvc.stepMainnetAutopilot();
          assert.equal(withdrawLog.length, withdrawCountBeforeStakeGuard + 2);
          const evictedPartialTxHash = p1.selfDelegation.pendingHarvestTxId!;
          assert.ok(evictedPartialTxHash && /^[0-9a-f]{64}$/i.test(evictedPartialTxHash));
          assert.equal(p1.selfDelegation.pendingHarvestAmountMl, 120);
          assert.equal(p1.selfDelegation.pendingRewardsMl, 150);
          assert.equal(p1.selfDelegation.totalHarvestedMl, Number((harvestedBeforeEvict + 120).toFixed(6)));
          assert.ok(
            eng.getState().taxLedger.some((e) => e.eventType === 'reward_harvest' && e.txHash === evictedPartialTxHash)
          );
          assert.ok((eng.getState().unbondingLocks || []).some((lk) => lk.txHash === evictedPartialTxHash));

          p1.selfDelegation.lastHarvestAt = new Date(Date.now() - 35 * 60_000).toISOString();
          afTxStatusOverride = 'not_found';
          assert.equal((await eng.syncLiveMainnetFromWalletRpc(true)).ok, true);
          assert.equal(p1.selfDelegation.pendingHarvestTxId, null, 'Evicted partial harvest must clear pendingHarvestTxId');
          assert.equal(p1.selfDelegation.pendingRewardsMl, 270, 'Evicted partial harvest must restore full 270 ML pending rewards');
          assert.equal(
            p1.selfDelegation.totalHarvestedMl,
            harvestedBeforeEvict,
            'Evicted partial harvest must roll back totalHarvestedMl'
          );
          assert.equal(eng.getState().rewardStrategy.totalSweptToMainWalletMl, 0, 'Evicted Auto-Fill harvest must keep totalSweptToMainWalletMl at 0');
          assert.equal(
            eng.getState().taxLedger.some((e) => e.eventType === 'reward_harvest' && e.txHash === evictedPartialTxHash),
            false,
            'Evicted partial harvest must remove its taxLedger row'
          );
          assert.equal(
            (eng.getState().unbondingLocks || []).some((lk) => lk.txHash === evictedPartialTxHash),
            false,
            'Evicted partial harvest must remove its unbonding lock'
          );
          afTxStatusOverride = 'in_mempool';
          p1.selfDelegation.lastHarvestAt = null;

          // 5h. oversaturationThresholdPct === 100 (capMl = 599,990 ML):
          //     Crossing 599,990.8 ML puts Pool #1 into OVERSATURATED_HOLD -> excess harvest drops it back to
          //     599,990 ML (99.99%) -> next tick Step 1 auto-resets OVERSATURATED_HOLD back to STAKING_ACTIVE!
          p1.oversaturationThresholdPct = 100;
          await autopilotSvc.stepMainnetAutopilot();
          assert.equal(p1.state, 'OVERSATURATED_HOLD', 'Crossing 100% threshold at 600,110 ML enters OVERSATURATED_HOLD');
          assert.equal(withdrawLog.length, withdrawCountBeforeStakeGuard + 3, 'Excess harvest must still run in OVERSATURATED_HOLD');
          assert.equal(Number(withdrawLog.at(-1)!.amount), 120);
          assert.equal(p1.totalStakeMl, 599_990);
          assert.equal(p1.saturationPct, 99.99);
          // Confirm harvest on-chain -> next tick auto-resets OVERSATURATED_HOLD -> STAKING_ACTIVE
          pool1TotalBal = 599_990;
          delg1Bal = 559_990;
          await autopilotSvc.stepMainnetAutopilot();
          assert.equal(p1.state, 'STAKING_ACTIVE', 'Dropping back to 599,990 ML (99.99%) must auto-reset OVERSATURATED_HOLD');
          p1.oversaturationThresholdPct = 105;
          p1.selfDelegation.lastHarvestAt = null;

          // Restore exact Pool #1 state for Step 6
          pool1TotalBal = savedP1Total;
          delg1Bal = savedDelg1Bal;
          p1.selfDelegation.pendingRewardsMl = savedP1Pending;
          (eng as unknown as { recalcPoolMetrics: (p: StakingPool) => void }).recalcPoolMetrics(p1);
          (eng as unknown as { recomputeDerivedState: () => void }).recomputeDerivedState();
        }

        // 6. Auto-Fallback when maxPoolCap is reached AND target pool(s) are already at cap
        assert.equal(eng.updateRewardStrategy({ maxPoolCap: 2 }).ok, true);
        assert.equal(
          eng.getState().rewardStrategy.mode,
          'sweep_to_wallet',
          'Reaching both target saturation cap AND maxPoolCap must auto-fallback to sweep_to_wallet'
        );
        assert.ok((eng.getState().rewardStrategy.autoFallbackReason || '').includes('Auto-Fill cap'));

        // Switch back to auto_fill_pools with lowest_saturation (Pool #2 still at ~10.8%!) and maxPoolCap = 2:
        // Must STAY in auto_fill_pools (NOT snap back to sweep_to_wallet) because Pool #2 still has room to fill!
        assert.equal(
          eng.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 2,
            autoFillPoolSelection: 'lowest_saturation',
            autoFillTargetSaturationPct: 95,
            autoFillMinBatchMl: 250,
          }).ok,
          true
        );
        assert.equal(eng.getState().rewardStrategy.mode, 'auto_fill_pools');
        assert.equal(eng.getState().rewardStrategy.maxPoolCap, 2);
        assert.equal(eng.getState().rewardStrategy.autoFillPhase, 'filling_pool');

        // 7a. Audit regression: Rejected targetPoolId MUST NOT partially mutate autoFillPoolSelection
        const badSelRes = eng.updateRewardStrategy({
          autoFillPoolSelection: 'selected_pool',
          autoFillTargetPoolId: 'non-existent-pool-id',
        });
        assert.equal(badSelRes.ok, false);
        assert.equal(
          eng.getState().rewardStrategy.autoFillPoolSelection,
          'lowest_saturation',
          'Rejected autoFillTargetPoolId must not leave autoFillPoolSelection mutated'
        );

        // 7b. Audit regression: Stale saturation (> 300s old) must skip Auto-Fill safely
        const savedConfirmedAt = [p1.lastSaturationConfirmedAtMs, p2.lastSaturationConfirmedAtMs];
        p1.lastSaturationConfirmedAtMs = Date.now() - 400_000;
        p2.lastSaturationConfirmedAtMs = Date.now() - 400_000;
        const staleAutoFillRes = await (
          eng as unknown as {
            mainnetAutopilotService: {
              autoFillExistingPoolsUnlocked: () => Promise<{ ok: boolean; skippedReason?: string }>;
            };
          }
        ).mainnetAutopilotService.autoFillExistingPoolsUnlocked();
        assert.equal(staleAutoFillRes.ok, true);
        assert.equal(staleAutoFillRes.skippedReason, 'no_executable_target');
        assert.equal(stakeLog.length, 2, 'Stale saturation must never broadcast delegation_stake');
        p1.lastSaturationConfirmedAtMs = savedConfirmedAt[0];
        p2.lastSaturationConfirmedAtMs = savedConfirmedAt[1];

        // 7c. Audit regression: Mid-RPC target switch while STILL in auto_fill_pools aborts cleanly with 0 stake broadcasts
        assert.equal(eng.updateRewardStrategy({ maxPoolCap: 3 }).ok, true);
        spendableMl = 5_000;
        onDelegationListIdsHook = () => {
          // Operator switches Auto-Fill target pool mid-RPC while staying in auto_fill_pools (maxPoolCap = 3)
          eng.updateRewardStrategy({
            autoFillPoolSelection: 'selected_pool',
            autoFillTargetPoolId: p1.id,
          });
        };
        const midRpcRaceRes = await (
          eng as unknown as {
            mainnetAutopilotService: {
              autoFillExistingPoolsUnlocked: () => Promise<{ ok: boolean; skippedReason?: string }>;
            };
          }
        ).mainnetAutopilotService.autoFillExistingPoolsUnlocked();
        assert.equal(midRpcRaceRes.ok, true);
        assert.equal(midRpcRaceRes.skippedReason, 'state_changed');
        assert.equal(eng.getState().rewardStrategy.mode, 'auto_fill_pools', 'Should still be in auto_fill_pools');
        assert.equal(stakeLog.length, 2, 'Mid-RPC target switch must abort delegation_stake cleanly');
        // Restore lowest_saturation + maxPoolCap 2 + 95% + 250 minBatch for restart persistence assertion below
        assert.equal(
          eng.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 2,
            autoFillPoolSelection: 'lowest_saturation',
            autoFillTargetSaturationPct: 95,
            autoFillMinBatchMl: 250,
          }).ok,
          true
        );

        // 7d. Edge case: UNBONDING-only fleet at maxPoolCap must return awaiting_pool_or_funds, NOT saturated_at_cap
        const savedStates = [p1.state, p2.state];
        p1.state = 'UNBONDING_LOCK';
        p2.state = 'UNBONDING_LOCK';
        const unbondEval = (
          eng as unknown as {
            mainnetAutopilotService: { evaluateAutoFillStatus: () => { phase: string } };
          }
        ).mainnetAutopilotService.evaluateAutoFillStatus();
        assert.equal(unbondEval.phase, 'awaiting_pool_or_funds');
        p1.state = savedStates[0];
        p2.state = savedStates[1];

        // 7e. Regression: Switching to selected_pool with Pool #1 full and Pool #2 unfilled at maxPoolCap = 2
        //     MUST auto-pick unfilled Pool #2 (NOT full Pool #1!) and stay in auto_fill_pools; explicitly
        //     selecting already-full Pool #1 or lowering cap interactively MUST NOT abruptly kick to sweep_to_wallet!
        assert.equal(eng.updateRewardStrategy({ autoFillTargetPoolId: null }).ok, true);
        assert.equal(eng.updateRewardStrategy({ autoFillPoolSelection: 'selected_pool' }).ok, true);
        assert.equal(
          eng.getState().rewardStrategy.mode,
          'auto_fill_pools',
          'Clicking Selected Pool must stay in auto_fill_pools'
        );
        assert.equal(
          eng.getState().rewardStrategy.autoFillTargetPoolId,
          p2.id,
          'Default Selected Pool must prefer lowest-saturation unfilled Pool #2 over already-full Pool #1'
        );
        assert.equal(
          eng.updateRewardStrategy({ autoFillPoolSelection: 'selected_pool', autoFillTargetPoolId: p1.id }).ok,
          true
        );
        assert.equal(
          eng.getState().rewardStrategy.mode,
          'auto_fill_pools',
          'Selecting already-full Pool #1 interactively must stay in auto_fill_pools instead of kicking out to Sweep Mode'
        );
        assert.equal(eng.getState().rewardStrategy.autoFillPhase, 'saturated_at_cap');

        // 7f. Regression: OVERSATURATED_HOLD with remaining headroom (after threshold raise) returns awaiting_pool_or_funds,
        //     and lowest_saturation targetCapMl respects pool oversaturationThresholdPct < targetPct!
        p2.oversaturationThresholdPct = 90;
        assert.equal(
          eng.updateRewardStrategy({
            autoFillPoolSelection: 'lowest_saturation',
            autoFillTargetSaturationPct: 100,
          }).ok,
          true
        );
        assert.equal(
          eng.getState().rewardStrategy.autoFillTargetCapMl,
          computeAutoFillCapMlForPool(100, 90),
          'lowest_saturation targetCapMl must respect target pool oversaturationThresholdPct'
        );
        p2.oversaturationThresholdPct = 105;
        p2.state = 'OVERSATURATED_HOLD';
        assert.equal(
          eng.updateRewardStrategy({
            autoFillPoolSelection: 'selected_pool',
            autoFillTargetPoolId: p2.id,
          }).ok,
          true
        );
        assert.equal(eng.getState().rewardStrategy.autoFillPhase, 'awaiting_pool_or_funds');
        p2.state = 'STAKING_ACTIVE';

        // Restore lowest_saturation + maxPoolCap 2 + 95% + 250 minBatch and dispatch an auto-fill tx that
        // will be evicted AFTER restart to verify persisted source='auto_fill' rolls back autoFillTotalStakedMl + taxLedger!
        assert.equal(
          eng.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 2,
            autoFillPoolSelection: 'lowest_saturation',
            autoFillTargetSaturationPct: 95,
            autoFillMinBatchMl: 250,
          }).ok,
          true
        );
        spendableMl = 503; // minus 3 ML dynamic reserve -> stakes exactly 500 ML into Pool #2
        await (
          eng as unknown as { mainnetAutopilotService: { stepMainnetAutopilot: () => Promise<void> } }
        ).mainnetAutopilotService.stepMainnetAutopilot();
        assert.equal(stakeLog.length, 3);
        assert.equal(Number(stakeLog[2].amount), 500);
        assert.equal(eng.getState().rewardStrategy.autoFillTotalStakedMl, 5_537);
        (eng as unknown as { persistMainnetPoolsSafe: () => void }).persistMainnetPoolsSafe();
      } finally {
        eng.dispose();
      }

      // 8. Restart persistence + post-restart evicted Auto-Fill rollback verification
      const engRestart = new OrchestratorEngine();
      try {
        const rsRestored = engRestart.getState().rewardStrategy;
        assert.equal(rsRestored.mode, 'auto_fill_pools');
        assert.equal(rsRestored.autoFillTargetSaturationPct, 95);
        assert.equal(rsRestored.autoFillPoolSelection, 'lowest_saturation');
        assert.equal(rsRestored.autoFillMinBatchMl, 250);
        assert.equal(rsRestored.autoFillTotalStakedMl, 5_537);

        // Simulate 3m eviction of the 500 ML auto-fill tx after restart -> MUST roll back BOTH
        // autoFillTotalStakedMl (5,537 -> 5,037) AND the delegation_stake taxLedger row!
        const evictedPending = (
          engRestart as unknown as {
            mainnetAutopilotService: {
              getPendingSelfDelegationTx: (id: string) => { txId: string | null; dispatchedAtMs: number; source?: string } | undefined;
            };
          }
        ).mainnetAutopilotService.getPendingSelfDelegationTx(pool2Addr)!;
        assert.ok(evictedPending, 'Pending auto-fill tx must survive restart');
        assert.equal(evictedPending.source, 'auto_fill', 'Pending auto-fill source must survive restart');
        const evictedTxHash = evictedPending.txId!;
        evictedPending.dispatchedAtMs = Date.now() - 240_000;
        afTxStatusOverride = 'not_found';
        assert.equal((await engRestart.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          engRestart.getState().rewardStrategy.autoFillTotalStakedMl,
          5_037,
          'Evicted Auto-Fill delegation_stake must roll back cumulative autoFillTotalStakedMl'
        );
        assert.equal(
          engRestart
            .getState()
            .taxLedger.some((e) => e.eventType === 'delegation_stake' && e.txHash === evictedTxHash),
          false,
          'Evicted Auto-Fill delegation_stake must roll back its taxLedger entry'
        );
      } finally {
        engRestart.dispose();
        await mockWallet.close();
        await mockNode.close();
      }

      results.push({
        suite: 'Auto-Fill Existing Pools End-to-End, Phase B, Auto-Fallback & Persistence',
        detail:
          'Verified Staging-only harvesting, lowest-saturation & selected-pool routing, dynamic gas reserve, min-batch & final-cap completion, mempool double-stake guard, Phase B Launch Ready unlock (0 autonomous staking_create_pool), smart auto-fallback, and full restart persistence.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: Live Express API End-to-End (HTTP 200, 400, 409, 429 & Security Guards)
    // -------------------------------------------------------------------------
    {
      const httpPort = await getFreeLoopbackPort();
      const srvHotAddr = makeMainnetAddr('mtc', 0x45);
      const srvColdAddr = makeMainnetAddr('mtc', 0x46);
      const srvPoolAddr = makeMainnetAddr('mpool', 0x47);
      const srvDelgAddr = makeMainnetAddr('mdelg', 0x48);
      const srvStakeTx1 = 'e1'.repeat(32);
      let srvSpendableMl = 20_000;
      const srvDelgBalMl = 10_000;

      const srvMockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-http', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: srvHotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(srvSpendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: [
              {
                pool_id: srvPoolAddr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: String(40_000 + srvDelgBalMl) },
                decommission_key: srvColdAddr,
              },
            ],
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: [
              { pool_id: srvPoolAddr, delegation_id: srvDelgAddr, balance: { decimal: String(srvDelgBalMl) } },
            ],
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'delegation_stake') {
          const p = (params ?? {}) as { amount?: { decimal?: string } };
          srvSpendableMl = Math.max(0, Number((srvSpendableMl - Number(p.amount?.decimal ?? 0) - 0.01).toFixed(6)));
          return { result: { tx_id: srvStakeTx1, fee: { decimal: '0.01' } } };
        }
        if (method === 'transaction_get') {
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });
      const srvMockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 852_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const token = 'test-autofill-topup-session-token-256bit';
      const srvUserData = path.join(tempRoot, 'server-user-data');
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
            const r = await fetch(`${base}/api/state`, { headers });
            if (r.ok) {
              ready = true;
              break;
            }
          } catch {
            // wait
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(ready, true, 'Isolated Express server must boot within 15s');

        // Sync mocked Mainnet pool over real HTTP
        const syncRes = await fetch(`${base}/api/mainnet/sync`, { method: 'POST', headers });
        assert.equal(syncRes.status, 200, 'POST /api/mainnet/sync must succeed against mocked wallet RPC');
        const syncJson = (await syncRes.json()) as { ok: boolean; state: OrchestratorState };
        assert.equal(syncJson.ok, true);
        const livePool = syncJson.state.pools.find((p) => p.poolAddress === srvPoolAddr);
        assert.ok(livePool, 'Synced live pool must appear in server state');

        // Valid Auto-Fill strategy update returns 200
        const okStrat = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            mode: 'auto_fill_pools',
            autoFillTargetSaturationPct: 95,
            autoFillMinBatchMl: 200,
            autoFillPoolSelection: 'lowest_saturation',
          }),
        });
        assert.equal(okStrat.status, 200);
        const stratJson = (await okStrat.json()) as OrchestratorState;
        assert.equal(stratJson.rewardStrategy.mode, 'auto_fill_pools');
        assert.equal(stratJson.rewardStrategy.autoFillTargetSaturationPct, 95);
        assert.equal(stratJson.rewardStrategy.autoFillMinBatchMl, 200);

        // Invalid payloads rejected with 400
        for (const badBody of [
          { mode: 'invalid_mode' },
          { autoFillTargetSaturationPct: 49 },
          { autoFillTargetSaturationPct: 101 },
          { autoFillTargetSaturationPct: true },
          { autoFillMinBatchMl: 0 },
          { autoFillMinBatchMl: 600_000 },
          { autoFillPoolSelection: 'random_pool' },
          { autoFillTargetPoolId: 'pool\u0000bad' },
          { autoFillTargetPoolId: 'nonexistent-pool-id' },
        ]) {
          const r = await fetch(`${base}/api/reward-strategy`, {
            method: 'POST',
            headers,
            body: JSON.stringify(badBody),
          });
          assert.equal(r.status, 400, `Expected 400 for invalid /api/reward-strategy body ${JSON.stringify(badBody)}, got ${r.status}`);
        }

        // Top-up route live HTTP 200 OK
        const okTopUp = await fetch(`${base}/api/pools/${encodeURIComponent(livePool.id)}/top-up-self-delegation`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ confirmTopUp: true, amountMl: 1_500 }),
        });
        assert.equal(okTopUp.status, 200, 'Confirmed manual top-up must return HTTP 200');
        const okTopUpJson = (await okTopUp.json()) as { ok: boolean; txId: string | null; state: OrchestratorState };
        assert.equal(okTopUpJson.ok, true);
        assert.equal(okTopUpJson.txId, srvStakeTx1);
        assert.equal(
          okTopUpJson.state.pools.find((p) => p.id === livePool.id)?.selfDelegation.stakedMl,
          11_500
        );

        // Second top-up while tx1 is in mempool MUST return HTTP 409 Conflict (Bug 2 regression!)
        const conflictTopUp = await fetch(
          `${base}/api/pools/${encodeURIComponent(livePool.id)}/top-up-self-delegation`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ confirmTopUp: true, amountMl: 500 }),
          }
        );
        assert.equal(
          conflictTopUp.status,
          409,
          'Concurrent manual top-up while prior tx is in mempool must return HTTP 409 Conflict'
        );

        // Top-up route requires confirmTopUp: true and strict finite amountMl >= 1 -> HTTP 400
        for (const badTopUp of [
          { amountMl: 100 }, // missing confirmTopUp
          { confirmTopUp: false, amountMl: 100 },
          { confirmTopUp: true, amountMl: 0.5 },
          { confirmTopUp: true, amountMl: 'abc' },
          { confirmTopUp: true, amountMl: true },
          { confirmTopUp: true, amountMl: 999_999_999 },
          { confirmTopUp: true, amountMl: 100 }, // unknown pool id
        ]) {
          const r = await fetch(`${base}/api/pools/pool-999/top-up-self-delegation`, {
            method: 'POST',
            headers,
            body: JSON.stringify(badTopUp),
          });
          assert.equal(r.status, 400, `Expected 400 for invalid top-up payload ${JSON.stringify(badTopUp)}, got ${r.status}`);
        }

        // Exceeding 10 req / 60s rate limit MUST return HTTP 429 Too Many Requests
        // (we already sent 2 + 7 = 9 requests; request #10 succeeds/400s, request #11 triggers 429)
        const req10 = await fetch(`${base}/api/pools/pool-999/top-up-self-delegation`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ confirmTopUp: true, amountMl: 100 }),
        });
        assert.equal(req10.status, 400);
        const req11 = await fetch(`${base}/api/pools/pool-999/top-up-self-delegation`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ confirmTopUp: true, amountMl: 100 }),
        });
        assert.equal(req11.status, 429, '11th top-up request within 60s must return HTTP 429 Too Many Requests');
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
        suite: 'Express HTTP Route End-to-End (200 / 400 / 409 / 429 & Confirmation Gating)',
        detail:
          'Verified /api/reward-strategy accepts auto_fill_pools + bounds-checks all 4 Auto-Fill fields, and /api/pools/:poolId/top-up-self-delegation returns live HTTP 200 on broadcast, 409 Conflict during mempool, 400 on invalid payloads, and 429 on rate limit.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: React SSR Verification & LF/BOM Source Hygiene
    // -------------------------------------------------------------------------
    {
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'ssr-user-data');
      const ssrEngine = new OrchestratorEngine();
      let ssrState: OrchestratorState;
      try {
        ssrState = structuredClone(ssrEngine.getState());
      } finally {
        ssrEngine.dispose();
      }

      const pool1 = makeMockPool({
        id: 'pool-1',
        label: 'Pool #1',
        totalStakeMl: 120_000,
        saturationPct: 20,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x55),
          stakedMl: 80_000,
          pendingRewardsMl: 15,
          totalHarvestedMl: 100,
          lastHarvestAt: null,
        },
        pendingSelfDelegationTargetMl: null,
      });
      const pool2 = makeMockPool({
        id: 'pool-2',
        poolAddress: makeMainnetAddr('mpool', 0x42),
        label: 'Pool #2',
        totalStakeMl: 40_000,
        saturationPct: 6.66,
        marginRatioPct: 100,
        selfDelegation: {
          enabled: false,
          delegationId: null,
          stakedMl: 0,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
        pendingSelfDelegationTargetMl: 2_500,
      });

      ssrState.pools = [pool1, pool2];
      ssrState.liveDaemonWallet.daemonReachable = true;
      ssrState.liveDaemonWallet.walletOpen = true;
      ssrState.liveDaemonWallet.walletLocked = false;
      ssrState.liveDaemonWallet.confirmedSpendableMl = 15_000;
      ssrState.rewardStrategy.mode = 'auto_fill_pools';
      ssrState.rewardStrategy.autoFillTargetSaturationPct = 100;
      ssrState.rewardStrategy.autoFillTargetCapMl = 599_990;
      ssrState.rewardStrategy.autoFillPhase = 'filling_pool';
      ssrState.rewardStrategy.autoFillActivePoolId = pool2.id;
      ssrState.rewardStrategy.autoFillActivePoolLabel = pool2.label;
      ssrState.rewardStrategy.autoFillActivePoolSaturationPct = 6.66;
      ssrState.rewardStrategy.autoFillRemainingToTargetMl = 557_490;
      ssrState.rewardStrategy.autoFillTotalFleetRemainingMl = 1_037_480;
      ssrState.rewardStrategy.autoFillTotalStakedMl = 12_500;

      const noopAsync = async () => {};
      const ccHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: ssrState,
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
          onTopUpPoolSelfDelegation: noopAsync,
          onInstallCore: noopAsync,
          onStartCore: noopAsync,
          onStopCore: noopAsync,
          onRestartCore: noopAsync,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );

      assert.ok(ccHtml.includes('Compound &amp; Grow Fleet'));
      assert.equal(
        (ccHtml.match(/role="radio"/g) ?? []).length,
        2,
        'CommandCenter must render the merged 2-card strategy radio group'
      );
      assert.ok(ccHtml.includes('Auto-Fill Existing Pools'));
      assert.ok(ccHtml.includes('Auto-Launch New Pools'));
      assert.ok(ccHtml.includes('Auto-Filling'));
      assert.ok(ccHtml.includes('Lowest Saturation'));
      assert.ok(ccHtml.includes('Selected Pool'));
      assert.ok(ccHtml.includes('Top Up Self-Delegation'));
      assert.ok(ccHtml.includes('Pending top-up: +2,500 ML awaiting confirmation'));
      assert.ok(ccHtml.includes('Auto-Fill Existing Pools Parameters'));
      assert.ok(ccHtml.includes('id="strategy-autofill-sat"'));
      assert.ok(
        /id="strategy-autofill-sat"[^>]*step="any"/.test(ccHtml),
        '#strategy-autofill-sat must use step="any" to avoid spurious :user-invalid on accepted decimals like 99.95'
      );
      assert.ok(ccHtml.includes('id="strategy-autofill-batch"'));
      assert.ok(ccHtml.includes('id="strategy-autofill-selection"'));
      assert.ok(
        ccHtml.includes('Auto-Grow and Auto-Fill modes (unfilled Auto-Fill target pools compound in-place'),
        'Min Harvest Threshold helper text must cover Auto-Grow & Auto-Fill zero-churn compounding'
      );

      // TopUpSelfDelegationModal SSR checks (normal, unaffordable Fill-to-Cap disabled, pending harvest guard, oversaturation warning, locked wallet, inline error)
      const topUpHtml = renderToStaticMarkup(
        React.createElement(TopUpSelfDelegationModal, {
          open: true,
          pool: pool1,
          confirmedSpendableMl: 15_000,
          reservedForOtherPendingStakesMl: 2_500,
          mlUsdPrice: 0.085,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          initialAmountMl: 10_000,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(topUpHtml.includes('<dialog'));
      assert.ok(topUpHtml.includes('aria-labelledby="top-up-self-delg-modal-title"'));
      assert.ok(topUpHtml.includes('Top Up Self-Delegation — Pool #1'));
      assert.ok(
        /<button[^>]*disabled=""[^>]*>Fill to 100% Cap \(479,990 ML\)<\/button>/.test(topUpHtml),
        'Fill to 100% Cap must show true 479,990 ML target and be disabled when spendable is insufficient'
      );
      assert.ok(
        topUpHtml.includes('Max Safe (12,499.5 ML)'),
        'Max Safe must subtract reservedForOtherPendingStakesMl + 0.5 ML gas reserve'
      );
      assert.ok(topUpHtml.includes('Confirm &amp; Stake +10,000 ML'));

      // Pending harvest withdrawal in mempool MUST disable confirm and display alert inside modal
      const pool1WithHarvest: StakingPool = {
        ...pool1,
        selfDelegation: { ...pool1.selfDelegation, pendingHarvestTxId: 'cc'.repeat(32) },
      };
      const topUpHarvestHtml = renderToStaticMarkup(
        React.createElement(TopUpSelfDelegationModal, {
          open: true,
          pool: pool1WithHarvest,
          confirmedSpendableMl: 500_000,
          mlUsdPrice: 0.085,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          initialAmountMl: 10_000,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(topUpHarvestHtml.includes('reward harvest withdrawal for Pool #1 is currently confirming'));
      assert.ok(/<button[^>]*disabled=""[^>]*>Confirm &amp; Stake \+10,000 ML<\/button>/.test(topUpHarvestHtml));

      // Pool with oversaturationThresholdPct < 100 must label button Fill to 90% Cap (not 100%)
      const pool90Cap: StakingPool = { ...pool1, oversaturationThresholdPct: 90 };
      const topUp90Html = renderToStaticMarkup(
        React.createElement(TopUpSelfDelegationModal, {
          open: true,
          pool: pool90Cap,
          confirmedSpendableMl: 500_000,
          mlUsdPrice: 0.085,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          initialAmountMl: 10_000,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(topUp90Html.includes('Fill to 90% Cap (419,991 ML)'));

      const topUpOverHtml = renderToStaticMarkup(
        React.createElement(TopUpSelfDelegationModal, {
          open: true,
          pool: pool1,
          confirmedSpendableMl: 600_000,
          mlUsdPrice: 0.085,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          initialAmountMl: 500_000,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(topUpOverHtml.includes('Oversaturation warning:'));

      const topUpLockedHtml = renderToStaticMarkup(
        React.createElement(TopUpSelfDelegationModal, {
          open: true,
          pool: pool2,
          confirmedSpendableMl: 5_000,
          mlUsdPrice: 0.085,
          walletReady: false,
          walletNotReadyReason: 'Hot staking wallet is locked.',
          busy: false,
          errorMessage: 'RPC rejected stake.',
          initialAmountMl: 1_000,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(topUpLockedHtml.includes('Hot staking wallet is locked.'));
      assert.ok(topUpLockedHtml.includes('RPC rejected stake.'));
      assert.ok(topUpLockedHtml.includes('New slot (delegation_create)'));
      assert.ok(topUpLockedHtml.includes('100% Margin Ratio'));
      assert.ok(/<button[^>]*disabled=""[^>]*>Confirm &amp; Stake \+1,000 ML<\/button>/.test(topUpLockedHtml));

      const afModalHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'lowest_saturation',
          selectedPoolLabel: null,
          harvestThresholdMl: 1_176,
          minBatchMl: 100,
          customLaunchThresholdMl: 51_790,
          confirmedSpendableMl: 50,
          activePoolCount: 2,
          autopilotEnabled: false,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(afModalHtml.includes('<dialog'));
      assert.ok(afModalHtml.includes('Confirm Switch to Auto-Fill Existing Pools'));
      assert.ok(afModalHtml.includes('Autopilot is currently OFF'));
      assert.ok(afModalHtml.includes('compounding in-place'));
      assert.equal(
        afModalHtml.includes('Existing Staging Wallet Balance:'),
        false,
        'Staging Wallet balance disclosure must stay hidden when spendable ML < autoFillMinBatchMl'
      );

      // Staging Wallet balance disclosure MUST surface when spendable ML >= autoFillMinBatchMl
      const afModalWithStagingHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'selected_pool',
          selectedPoolLabel: 'Pool #1',
          harvestThresholdMl: 1_176,
          minBatchMl: 100,
          customLaunchThresholdMl: 51_790,
          confirmedSpendableMl: 15_000,
          activePoolCount: 2,
          autoFillPhase: 'filling_pool',
          remainingToTargetMl: 500_000,
          autopilotEnabled: true,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(afModalWithStagingHtml.includes('Existing Staging Wallet Balance:'));
      assert.ok(afModalWithStagingHtml.includes('15,000 ML'));
      assert.ok(afModalWithStagingHtml.includes('~14,997 ML'));
      assert.ok(afModalWithStagingHtml.includes('Pool #1'));
      assert.ok(afModalWithStagingHtml.includes('3 ML'));
      assert.ok(afModalWithStagingHtml.includes('7,200-block (~10-day) maturity lock'));

      // Filling pool bounded by remaining target headroom (1,200 ML left on Pool #2 with 15,000 ML spendable)
      const afModalHeadroomCapHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'lowest_saturation',
          selectedPoolLabel: null,
          activeTargetPoolLabel: 'Pool #2',
          remainingToTargetMl: 1_200,
          harvestThresholdMl: 1_176,
          minBatchMl: 100,
          customLaunchThresholdMl: 51_790,
          confirmedSpendableMl: 15_000,
          activePoolCount: 2,
          autoFillPhase: 'filling_pool',
          autopilotEnabled: true,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(afModalHeadroomCapHtml.includes('~1,200 ML'));
      assert.ok(afModalHeadroomCapHtml.includes('Pool #2 (lowest-saturation active pool)'));

      // Gas-reserve boundary: 101 ML spendable - 3 ML dynamic reserve = 98 ML (< 100 ML minBatch) MUST NOT claim next-tick stake
      const afModalGasBoundaryHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'lowest_saturation',
          selectedPoolLabel: null,
          harvestThresholdMl: 1_176,
          minBatchMl: 100,
          customLaunchThresholdMl: 51_790,
          confirmedSpendableMl: 101,
          activePoolCount: 2,
          autoFillPhase: 'filling_pool',
          remainingToTargetMl: 500_000,
          autopilotEnabled: true,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(afModalGasBoundaryHtml.includes('Existing Staging Wallet Balance:'));
      assert.ok(afModalGasBoundaryHtml.includes('101 ML'));
      assert.ok(afModalGasBoundaryHtml.includes('~98 ML'));
      assert.ok(afModalGasBoundaryHtml.includes('below your'));
      assert.equal(afModalGasBoundaryHtml.includes('On the next Autopilot tick, Autopilot will stake'), false);

      // Already-at-cap (accumulating_next_pool) MUST explicitly disclose that Autopilot will NOT stake on next tick
      const afModalFullPoolHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'lowest_saturation',
          selectedPoolLabel: null,
          harvestThresholdMl: 1_176,
          minBatchMl: 100,
          customLaunchThresholdMl: 51_790,
          confirmedSpendableMl: 50_000,
          activePoolCount: 2,
          autoFillPhase: 'accumulating_next_pool',
          autopilotEnabled: true,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(afModalFullPoolHtml.includes('Existing Staging Wallet Balance:'));
      assert.ok(afModalFullPoolHtml.includes('50,000 ML'));
      assert.ok(afModalFullPoolHtml.includes('already at your 100% saturation cap'));
      assert.ok(afModalFullPoolHtml.includes('will <strong class="text-white">not</strong> stake this balance on the next tick'));
      assert.ok(afModalFullPoolHtml.includes('7,200-block (~10-day) maturity lock'));

      // Awaiting target pool disclosure
      const afModalAwaitingHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'selected_pool',
          selectedPoolLabel: null,
          harvestThresholdMl: 1_176,
          minBatchMl: 100,
          customLaunchThresholdMl: 51_790,
          confirmedSpendableMl: 5_000,
          activePoolCount: 2,
          autoFillPhase: 'awaiting_pool_or_funds',
          autopilotEnabled: true,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(afModalAwaitingHtml.includes('No active unfilled target pool is ready to auto-fill yet'));

      // App.tsx Autopilot confirmation modal copy parity check (zero-churn + cap-preserving excess-only harvest)
      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      assert.ok(
        appSrc.includes('Leaves unfilled target pool rewards compounding in-place (zero 10-day lockup)'),
        'App.tsx Autopilot confirmation modal must document zero-churn in-place compounding'
      );
      assert.ok(
        appSrc.includes('excess rewards above cap on the selected pool once full') &&
          appSrc.includes('excess rewards above cap on saturated pools (preserving cap-holding stake)'),
        'App.tsx Autopilot confirmation modal must document cap-preserving excess-only harvesting'
      );

      const ribbonHtml = renderToStaticMarkup(
        React.createElement(TopSummaryRibbon, { state: ssrState, onNavigateTab: () => {} })
      );
      assert.ok(ribbonHtml.includes('AUTO-FILL POOLS (100% Cap)'));
      assert.ok(ribbonHtml.includes('Filling Pool #2'));

      const guideHtml = renderToStaticMarkup(
        React.createElement(OperatorGuideModal, {
          open: true,
          state: ssrState,
          initialTopic: 'all',
          onClose: () => {},
        })
      );
      assert.ok(guideHtml.includes('Compound &amp; Grow Fleet'));
      assert.ok(guideHtml.includes('Auto-Fill Existing Pools'));
      assert.ok(guideHtml.includes('Auto-Launch New Pools'));
      assert.ok(guideHtml.includes('Manual Top Up Self-Delegation:'));
      assert.ok(
        guideHtml.includes('In <strong class="text-white">Compound &amp; Grow Fleet</strong>') &&
          guideHtml.includes('<strong class="text-white">Auto-Fill Existing Pools</strong> OFF, or once target pool(s) reach'),
        'OperatorGuideModal Section 2 When visible must cover Compound & Grow Fleet and Auto-Fill Existing Pools'
      );

      // Release pipeline & CI consistency checks
      const releasePrepSrc = fs.readFileSync(path.join(repoRoot, 'scripts', 'release-prep.mjs'), 'utf8');
      assert.ok(
        releasePrepSrc.includes("'scripts/verify-autofill-and-topup.ts'"),
        'scripts/release-prep.mjs must execute scripts/verify-autofill-and-topup.ts'
      );
      const ciYmlSrc = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
      assert.ok(
        /\b(?:1[89]|[2-9]\d)-suite\b/.test(ciYmlSrc),
        '.github/workflows/ci.yml step title must reflect the >=18-suite test pipeline'
      );

      // LF-only & UTF-8 without BOM hygiene across all modified files
      const touchedFiles = [
        'src/shared/types.ts',
        'src/shared/overviewClarity.ts',
        'src/server/orchestratorMath.ts',
        'src/server/userDataStore.ts',
        'src/server/mainnetSyncService.ts',
        'src/server/mainnetAutopilotService.ts',
        'src/server/orchestratorEngine.ts',
        'server.ts',
        'src/lib/api.ts',
        'src/App.tsx',
        'src/components/TopSummaryRibbon.tsx',
        'src/components/AuditLogs.tsx',
        'src/components/OperatorGuideModal.tsx',
        'src/components/CommandCenter.tsx',
        'scripts/verify-autofill-and-topup.ts',
        'scripts/release-prep.mjs',
        '.github/workflows/ci.yml',
        'package.json',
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
        suite: 'React SSR Verification & LF/BOM Source Hygiene',
        detail:
          'Verified merged 2-card strategy switcher (Compound & Grow Fleet + Auto-Fill & Auto-Launch switches), Auto-Fill context bar & Advanced controls (step="any"), pool-card Top Up button & pending badge, TopUpSelfDelegationModal & AutoFillModeConfirmModal (all Staging balance disclosure branches) native <dialog> rendering, App.tsx Autopilot modal copy, TopSummaryRibbon, OperatorGuideModal, release-prep/CI sync, and LF/no-BOM across all 18 touched files.',
      });
    }

    console.log('\n=== ML-PoolOps Auto-Fill & Manual Top-Up Verification ===');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}\n         ${r.detail}`);
    }
    console.log(`\nALL ${results.length}/${results.length} AUTO-FILL & TOP-UP SUITES PASSED.\n`);
  } finally {
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
    if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
    if (prevIdxUrl === undefined) delete process.env.MINTLAYER_INDEXER_URL;
    else process.env.MINTLAYER_INDEXER_URL = prevIdxUrl;
    if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp handle race
    }
  }
}

runSuite().catch((err) => {
  console.error('\n[FAIL] Auto-Fill & Top-Up verification failed:', err);
  process.exit(1);
});
