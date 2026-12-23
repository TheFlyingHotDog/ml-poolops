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
import { AuditLogs } from '../src/components/AuditLogs.tsx';
import {
  CommandCenter,
  TopUpSelfDelegationModal,
  UnstakeSelfDelegationModal,
} from '../src/components/CommandCenter.tsx';
import { OperatorGuideModal } from '../src/components/OperatorGuideModal.tsx';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { encodeBech32m } from '../src/shared/bech32.ts';
import {
  buildUnstakeSelfDelegationPreview,
  getPoolSelfDelegationTotalMl,
  hasUnsweptPostDecommissionSelfDelegation,
  validateUnstakeAmountInput,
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
  const poolAddr = makeMainnetAddr('mpool', 0x61);
  const coldAddr = makeMainnetAddr('mtc', 0xaa);
  const delgAddr = makeMainnetAddr('mdelg', 0x71);
  return {
    id: 'pool-1',
    poolAddress: poolAddr,
    label: 'Pool #1',
    state: 'STAKING_ACTIVE',
    pledgeMl: 40_000,
    compoundedPledgeRewardsMl: 0,
    externalDelegatedMl: 0,
    totalStakeMl: 60_150,
    effectiveBalanceMl: 60_150,
    saturationPct: 10.02,
    yieldDilutionPct: 0,
    costPerBlockMl: 2,
    marginRatioPct: 3.5,
    coldDecommissionAddress: coldAddr,
    selfDelegation: {
      enabled: true,
      delegationId: delgAddr,
      stakedMl: 20_000,
      pendingRewardsMl: 150,
      totalHarvestedMl: 0,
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

async function runSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-unstake-'));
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
    // SUITE 1: Shared Unstake Math & Validation Parity
    // -------------------------------------------------------------------------
    {
      const pActive = makeMockPool({
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x71),
          stakedMl: 10_000.123456,
          pendingRewardsMl: 0.876544,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
      });
      assert.equal(getPoolSelfDelegationTotalMl(pActive), 10_001);
      assert.equal(hasUnsweptPostDecommissionSelfDelegation(pActive), false);

      const pUnbondUnswept = makeMockPool({ state: 'UNBONDING_LOCK' });
      assert.equal(hasUnsweptPostDecommissionSelfDelegation(pUnbondUnswept), true);
      const pSweptUnswept = makeMockPool({ state: 'SWEPT_COMPLETE' });
      assert.equal(hasUnsweptPostDecommissionSelfDelegation(pSweptUnswept), true);
      const pUnbondPending = makeMockPool({
        state: 'UNBONDING_LOCK',
        selfDelegation: {
          ...pUnbondUnswept.selfDelegation,
          pendingUnstakeTxId: 'a'.repeat(64),
        },
      });
      assert.equal(hasUnsweptPostDecommissionSelfDelegation(pUnbondPending), false);
      const pUnbondZero = makeMockPool({
        state: 'UNBONDING_LOCK',
        selfDelegation: {
          ...pUnbondUnswept.selfDelegation,
          stakedMl: 0,
          pendingRewardsMl: 0,
          enabled: false,
        },
      });
      assert.equal(hasUnsweptPostDecommissionSelfDelegation(pUnbondZero), false);

      assert.equal(validateUnstakeAmountInput('', 1000).ok, false);
      assert.equal(validateUnstakeAmountInput('abc', 1000).ok, false);
      assert.equal(validateUnstakeAmountInput('0.5', 1000).ok, false);
      assert.equal(validateUnstakeAmountInput('1000.000001', 1000).ok, false);
      const dustCheck = validateUnstakeAmountInput('0.5', 0.45);
      assert.equal(dustCheck.ok, false);
      assert.ok(!dustCheck.ok && dustCheck.message.includes('Full Sweep'));
      const okCheck = validateUnstakeAmountInput('2500.123456', 10_000);
      assert.equal(okCheck.ok, true);
      assert.equal(okCheck.ok && okCheck.value, 2500.123456);

      // Rewards-first preview checks
      const pSplit = makeMockPool(); // 20,000 staked + 150 rewards = 20,150 total
      const partialRewardsOnly = buildUnstakeSelfDelegationPreview(pSplit, 'partial', 100);
      assert.equal(partialRewardsOnly.rpcMethodLabel, 'delegation_withdraw');
      assert.equal(partialRewardsOnly.estimatedRewardsPortionMl, 100);
      assert.equal(partialRewardsOnly.estimatedPrincipalPortionMl, 0);
      assert.equal(partialRewardsOnly.projectedSelfDelegationMl, 20_000);
      assert.equal(partialRewardsOnly.projectedPendingRewardsMl, 50);

      const partialSpanning = buildUnstakeSelfDelegationPreview(pSplit, 'partial', 5_000);
      assert.equal(partialSpanning.estimatedRewardsPortionMl, 150);
      assert.equal(partialSpanning.estimatedPrincipalPortionMl, 4_850);
      assert.equal(partialSpanning.projectedSelfDelegationMl, 15_150);
      assert.equal(partialSpanning.projectedPendingRewardsMl, 0);
      assert.ok(partialSpanning.projectedSaturationPct < partialSpanning.currentSaturationPct);

      const fullActive = buildUnstakeSelfDelegationPreview(pSplit, 'full', 1);
      assert.equal(fullActive.rpcMethodLabel, 'staking_sweep_delegation');
      assert.equal(fullActive.withdrawAmountMl, 20_150);
      assert.equal(fullActive.estimatedRewardsPortionMl, 150);
      assert.equal(fullActive.estimatedPrincipalPortionMl, 20_000);
      assert.equal(fullActive.projectedSelfDelegationMl, 0);

      // Decommissioned pool MUST force full sweep mode even when 'partial' is requested
      const forcedFull = buildUnstakeSelfDelegationPreview(pUnbondUnswept, 'partial', 100);
      assert.equal(forcedFull.isDecommissionedPool, true);
      assert.equal(forcedFull.mode, 'full');
      assert.equal(forcedFull.rpcMethodLabel, 'staking_sweep_delegation');
      assert.equal(forcedFull.withdrawAmountMl, 20_150);

      results.push({
        suite: 'Shared Unstake Math, Rewards-First Preview & Validation',
        detail:
          'Verified micro-ML totals, hasUnsweptPostDecommissionSelfDelegation, partial/dust/excess validation, rewards-first split, and forced full-sweep on decommissioned pools.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Gap 1 — Post-Decommission Sweep Retry, Live Sync, Eviction,
    //          Multi-Delegation, Timeout Guard & Manual Recovery
    // -------------------------------------------------------------------------
    {
      const mainAddr = makeMainnetAddr('mtc', 0x11);
      const coldAddr = makeMainnetAddr('mtc', 0x22);
      const hotAddr = makeMainnetAddr('mtc', 0x33);
      const pool1Addr = makeMainnetAddr('mpool', 0x41);
      const pool2Addr = makeMainnetAddr('mpool', 0x42);
      const pool3Addr = makeMainnetAddr('mpool', 0x43);
      const delg1a = makeMainnetAddr('mdelg', 0x51);
      const delg1b = makeMainnetAddr('mdelg', 0x52);
      const delg2 = makeMainnetAddr('mdelg', 0x53);
      const delg3 = makeMainnetAddr('mdelg', 0x54);

      const sweepTx1 = 'a1'.repeat(32);
      const sweepTx2 = 'a2'.repeat(32);
      const sweepTx1b = 'a3'.repeat(32);
      const manualSweepTx3 = 'a4'.repeat(32);

      let walletLocked = true;
      let chainHeight = 812_000;
      let failSweepTransient = false;
      let timeoutSweepOnce = false;
      let nextSweepTx = sweepTx1;
      const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const txStatusMap: Record<string, Record<string, unknown>> = {};
      let activePoolsRpc: Array<Record<string, unknown>> = [];
      let delegationsRpc: Array<Record<string, unknown>> = [
        { pool_id: pool1Addr, delegation_id: delg1a, balance: { decimal: '25150' } },
      ];

      const mockNode = await startMockRpcServer((method) => {
        if (method === 'chainstate_info') {
          return {
            result: {
              best_block_height: chainHeight,
              best_block_timestamp: Math.floor(Date.now() / 1000),
              is_initial_block_download: false,
            },
          };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { error: { code: -32601, message: `Unknown node RPC: ${method}` } };
      });

      const mockWallet = await startMockRpcServer((method, params) => {
        const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
        rpcCalls.push({ method, params: p });
        switch (method) {
          case 'wallet_sync':
            return { result: null };
          case 'wallet_info':
            return {
              result: {
                wallet_id: 'w-gap1',
                account_names: ['default'],
                encrypted: true,
                locked: walletLocked,
              },
            };
          case 'wallet_unlock_private_keys':
            walletLocked = false;
            return { result: null };
          case 'wallet_lock_private_keys':
            walletLocked = true;
            return { result: null };
          case 'address_show':
            return { result: [{ address: hotAddr }] };
          case 'account_balance':
            return { result: { coins: { decimal: '50' } } };
          case 'staking_status':
            return { result: walletLocked ? 'NotStaking' : 'Staking' };
          case 'staking_list_pools':
            return { result: activePoolsRpc };
          case 'delegation_list_ids':
            return { result: delegationsRpc };
          case 'staking_list_created_block_ids':
            return { result: [] };
          case 'staking_sweep_delegation': {
            if (walletLocked) {
              return { error: { code: -32000, message: 'Wallet is locked; unlock private keys first' } };
            }
            if (timeoutSweepOnce) {
              timeoutSweepOnce = false;
              return { error: { code: -32000, message: 'Request timed out waiting for daemon' } };
            }
            if (failSweepTransient) {
              failSweepTransient = false;
              return { error: { code: -32000, message: 'Temporary daemon mempool busy' } };
            }
            return { result: { tx_id: nextSweepTx, fee: { decimal: '0.02' } } };
          }
          case 'transaction_get': {
            const txId = String(p.transaction_id || '').trim();
            if (txStatusMap[txId]) return { result: txStatusMap[txId] };
            return { error: { code: -1, message: 'Transaction not found' } };
          }
          default:
            return { error: { code: -32601, message: `Unknown wallet RPC: ${method}` } };
        }
      });

      const dataDir = path.join(tempRoot, 'suite2-gap1');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        // Seed Pool #1 in DECOMMISSIONING with 25,000 principal + 150 pending rewards while hot wallet is LOCKED
        engine.getState().pools = [
          makeMockPool({
            id: 'pool-gap1-1',
            poolAddress: pool1Addr,
            label: 'Pool #1',
            state: 'DECOMMISSIONING',
            coldDecommissionAddress: coldAddr,
            selfDelegation: {
              enabled: true,
              delegationId: delg1a,
              stakedMl: 25_000,
              pendingRewardsMl: 150,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }),
        ];

        // 1. First sync transitions Pool #1 -> UNBONDING_LOCK while wallet is locked: MUST NOT call staking_sweep_delegation
        rpcCalls.length = 0;
        const s1 = await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(s1.ok, true, s1.error);
        const p1 = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.equal(p1.state, 'UNBONDING_LOCK');
        assert.equal(
          rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length,
          0,
          'Locked wallet must not spam staking_sweep_delegation'
        );
        assert.equal(p1.selfDelegation.stakedMl, 25_000);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 150);
        assert.equal(hasUnsweptPostDecommissionSelfDelegation(p1), true);
        assert.ok(
          engine
            .getState()
            .dashboardTelemetry.anomalies.some((a) => a.id === `unswept-decomm-delg-${p1.id}`),
          'Dashboard anomalies must surface unswept post-decommission self-delegation'
        );

        // 2. Second sync while STILL locked updates live balance from delegation_list_ids (25,200 ML) with 0 sweep RPCs
        delegationsRpc = [
          { pool_id: pool1Addr, delegation_id: delg1a, balance: { decimal: '25200' } },
        ];
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length, 0);
        assert.equal(p1.selfDelegation.stakedMl, 25_000);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 200);

        // 3. Unlock wallet + transient RPC failure -> exponential backoff prevents immediate spam
        assert.equal((await engine.unlockDaemonHotWallet('pass123')).ok, true);
        failSweepTransient = true;
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length,
          1,
          'Unlocked sync must auto-retry post-decommission sweep'
        );
        assert.equal(p1.selfDelegation.stakedMl, 25_000, 'Failed sweep must preserve stakedMl');
        assert.equal(p1.selfDelegation.pendingUnstakeTxId ?? null, null);

        // Immediate next sync within 60s backoff window MUST NOT spam staking_sweep_delegation
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length,
          0,
          'Exponential backoff must suppress rapid duplicate retry attempts'
        );

        // 4. Re-unlock resets retry backoff -> auto-retry succeeds on next sync!
        assert.equal((await engine.unlockDaemonHotWallet('pass123')).ok, true);
        nextSweepTx = sweepTx1;
        txStatusMap[sweepTx1] = { state: 'InMempool' };
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        const sweepCall1 = rpcCalls.find((c) => c.method === 'staking_sweep_delegation');
        assert.ok(sweepCall1, 'Auto-retry must execute staking_sweep_delegation once backoff clears');
        assert.deepEqual(sweepCall1!.params, {
          account: 0,
          destination_address: mainAddr,
          delegation_id: delg1a,
          options: {},
        });
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, sweepTx1);
        assert.equal(p1.selfDelegation.pendingUnstakeKind, 'post_decommission_sweep');
        assert.equal(p1.selfDelegation.stakedMl, 0);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 0);
        assert.equal(p1.selfDelegation.enabled, false);
        assert.equal(hasUnsweptPostDecommissionSelfDelegation(p1), false);
        assert.equal(
          engine
            .getState()
            .dashboardTelemetry.anomalies.some((a) => a.id === `unswept-decomm-delg-${p1.id}`),
          false,
          'Anomaly must clear while sweep is confirming'
        );
        const lock1 = engine.getState().unbondingLocks!.find((l) => l.txHash === sweepTx1);
        assert.ok(lock1, 'Post-decommission sweep must record delegation_unstake unbonding lock');
        assert.equal(lock1!.kind, 'delegation_unstake');
        assert.equal(lock1!.amountMl, 25_200);
        assert.equal(lock1!.pendingMempool, true);
        assert.equal(
          engine.getState().safeguards.taxLedgerSummary.totalTaxableRewardsMl,
          200,
          'Taxable rewards summary MUST count only accrued 200 ML rewards, never 25,000 ML principal'
        );
        const principalRow = engine
          .getState()
          .taxLedger.find((e) => e.eventType === 'delegation_unstake' && e.txHash === sweepTx1);
        assert.ok(principalRow);
        assert.equal(principalRow!.mlAmount, 25_000);
        assert.equal(principalRow!.feeMl, 0, 'Fee must not be double-counted across split rows');

        // 5. Next sync while sweepTx1 is STILL in mempool (delegation_list_ids still returns 25,200 ML):
        //    MUST NOT restore stakedMl or double-sweep!
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length, 0);
        assert.equal(p1.selfDelegation.stakedMl, 0);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, sweepTx1);

        // 6. Mempool eviction rollback + automatic re-sweep with sweepTx2
        p1.selfDelegation.pendingUnstakeStartedAt = new Date(Date.now() - 240_000).toISOString();
        txStatusMap[sweepTx1] = { state: 'Abandoned' };
        nextSweepTx = sweepTx2;
        txStatusMap[sweepTx2] = { state: 'InMempool' };
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length,
          1,
          'Evicted sweep must roll back and auto-retry with sweepTx2'
        );
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, sweepTx2);
        assert.equal(
          engine.getState().unbondingLocks!.some((l) => l.txHash === sweepTx1),
          false,
          'Evicted sweepTx1 unbonding lock must be removed'
        );
        assert.equal(
          engine.getState().taxLedger.some((e) => e.txHash === sweepTx1),
          false,
          'Evicted sweepTx1 ledger rows must be removed'
        );
        assert.equal(
          engine.getState().safeguards.taxLedgerSummary.totalTaxableRewardsMl,
          200,
          'Taxable rewards must remain exact 200 ML after rollback + retry (no double-count)'
        );

        // 7. Confirmation of sweepTx2 + discovery & auto-sweep of second delegation delg1b on same pool!
        chainHeight = 812_005;
        txStatusMap[sweepTx2] = { state: { Confirmed: [812_002] } };
        nextSweepTx = sweepTx1b;
        txStatusMap[sweepTx1b] = { state: 'InMempool' };
        delegationsRpc = [
          { pool_id: pool1Addr, delegation_id: delg1a, balance: { decimal: '0' } },
          { pool_id: pool1Addr, delegation_id: delg1b, balance: { decimal: '500' } },
        ];
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        const confirmedLock2 = engine.getState().unbondingLocks!.find((l) => l.txHash === sweepTx2);
        assert.ok(confirmedLock2);
        assert.equal(confirmedLock2!.pendingMempool, false);
        assert.equal(confirmedLock2!.startHeight, 812_002);
        assert.equal(confirmedLock2!.unlockHeight, 819_202);
        const delg1bSweepCall = rpcCalls.find(
          (c) => c.method === 'staking_sweep_delegation' && c.params.delegation_id === delg1b
        );
        assert.ok(delg1bSweepCall, 'Second Account 0 delegation delg1b on same decommissioned pool must auto-sweep');
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, sweepTx1b);

        // Confirm delg1b sweep -> 0 balance
        txStatusMap[sweepTx1b] = { state: { Confirmed: [812_006] } };
        chainHeight = 812_007;
        delegationsRpc = [];
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p1.selfDelegation.stakedMl, 0);
        assert.equal(p1.selfDelegation.enabled, false);

        // 8. Ambiguous timeout on post-decommission sweep -> holds retry until delegation drops to 0
        engine.getState().pools.push(
          makeMockPool({
            id: 'pool-gap1-2',
            poolAddress: pool2Addr,
            label: 'Pool #2',
            state: 'UNBONDING_LOCK',
            coldDecommissionAddress: coldAddr,
            selfDelegation: {
              enabled: true,
              delegationId: delg2,
              stakedMl: 3_000,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          })
        );
        delegationsRpc = [{ pool_id: pool2Addr, delegation_id: delg2, balance: { decimal: '3000' } }];
        timeoutSweepOnce = true;
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        const p2 = engine.getState().pools.find((p) => p.poolAddress === pool2Addr)!;
        assert.equal(p2.selfDelegation.pendingUnstakeAmbiguousTimeout, true);
        assert.equal(p2.selfDelegation.stakedMl, 3_000, 'Ambiguous timeout must not zero balance prematurely');
        // Next sync MUST NOT re-broadcast while in timeout hold-off
        rpcCalls.length = 0;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(rpcCalls.filter((c) => c.method === 'staking_sweep_delegation').length, 0);
        // Once on-chain balance drops to 0, reconciles cleanly!
        delegationsRpc = [];
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p2.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p2.selfDelegation.stakedMl, 0);

        // 9. Manual Sweep button flow on UNBONDING_LOCK & SWEPT_COMPLETE (rejects partial, sweeps to staging_wallet)
        engine.getState().pools.push(
          makeMockPool({
            id: 'pool-gap1-3',
            poolAddress: pool3Addr,
            label: 'Pool #3',
            state: 'SWEPT_COMPLETE',
            coldDecommissionAddress: coldAddr,
            selfDelegation: {
              enabled: true,
              delegationId: delg3,
              stakedMl: 4_000,
              pendingRewardsMl: 50,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          })
        );
        delegationsRpc = [{ pool_id: pool3Addr, delegation_id: delg3, balance: { decimal: '4050' } }];
        const partialDecommReject = await engine.unstakePoolSelfDelegation('pool-gap1-3', {
          mode: 'partial',
          amountMl: 1_000,
          destination: 'main_wallet',
        });
        assert.equal(partialDecommReject.ok, false, 'Partial unstake on decommissioned pool must be rejected');

        nextSweepTx = manualSweepTx3;
        txStatusMap[manualSweepTx3] = { state: 'InMempool' };
        rpcCalls.length = 0;
        const manualSweepRes = await engine.unstakePoolSelfDelegation('pool-gap1-3', {
          mode: 'full',
          destination: 'staging_wallet',
        });
        assert.equal(manualSweepRes.ok, true, manualSweepRes.error);
        assert.equal(manualSweepRes.rpcMethod, 'staking_sweep_delegation');
        assert.equal(manualSweepRes.unstakedMl, 4_050);
        assert.equal(manualSweepRes.withdrawnPrincipalMl, 4_000);
        assert.equal(manualSweepRes.withdrawnRewardsMl, 50);
        assert.equal(manualSweepRes.destinationAddress, hotAddr);
        const manualSweepCall = rpcCalls.find((c) => c.method === 'staking_sweep_delegation');
        assert.deepEqual(manualSweepCall!.params, {
          account: 0,
          destination_address: hotAddr,
          delegation_id: delg3,
          options: {},
        });
      } finally {
        engine.dispose();
        await mockNode.close();
        await mockWallet.close();
      }

      results.push({
        suite: 'Gap 1: Post-Decommission Sweep Retry, Live Sync, Eviction, Multi-Delegation & Manual Recovery',
        detail:
          'Verified locked-wallet pause (0 RPC spam), live delegation_list_ids sync on UNBONDING_LOCK, transient backoff & unlock reset, 0-conf protection, eviction rollback + re-sweep, multi-delegation cascade, ambiguous timeout guard, and manual Sweep to staging_wallet.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: Gap 2 — Active-Pool Manual Self-Delegation Unstake
    //          (Partial delegation_withdraw, Full staking_sweep_delegation,
    //           Auto-Fill/Top-Up/Harvest Mutual Exclusion & Eviction Rollback)
    // -------------------------------------------------------------------------
    {
      const mainAddr = makeMainnetAddr('mtc', 0x15);
      const coldAddr = makeMainnetAddr('mtc', 0x25);
      const hotAddr = makeMainnetAddr('mtc', 0x35);
      const pool1Addr = makeMainnetAddr('mpool', 0x45);
      const delg1 = makeMainnetAddr('mdelg', 0x55);

      const withdrawTx1 = 'b1'.repeat(32);
      const withdrawTxEvict = 'b2'.repeat(32);
      const fullSweepActiveTx = 'b3'.repeat(32);

      let walletLocked = false;
      let spendableMl = '5000';
      let chainHeight = 820_000;
      let delgBalance = '20150';
      let includeDelgEntry = true;
      let nextWithdrawTx = withdrawTx1;
      let timeoutNextWithdraw = false;
      const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const txStatusMap: Record<string, Record<string, unknown>> = {};

      const mockNode = await startMockRpcServer((method) => {
        if (method === 'chainstate_info') {
          return {
            result: {
              best_block_height: chainHeight,
              best_block_timestamp: Math.floor(Date.now() / 1000),
              is_initial_block_download: false,
            },
          };
        }
        if (method === 'p2p_get_peer_count') return { result: 10 };
        return { error: { code: -32601, message: `Unknown node RPC: ${method}` } };
      });

      const mockWallet = await startMockRpcServer((method, params) => {
        const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
        rpcCalls.push({ method, params: p });
        switch (method) {
          case 'wallet_sync':
            return { result: null };
          case 'wallet_info':
            return {
              result: {
                wallet_id: 'w-gap2',
                account_names: ['default'],
                encrypted: true,
                locked: walletLocked,
              },
            };
          case 'wallet_unlock_private_keys':
            walletLocked = false;
            return { result: null };
          case 'wallet_lock_private_keys':
            walletLocked = true;
            return { result: null };
          case 'address_show':
            return { result: [{ address: hotAddr }] };
          case 'account_balance':
            return { result: { coins: { decimal: spendableMl } } };
          case 'staking_status':
            return { result: 'Staking' };
          case 'staking_list_pools':
            return {
              result: [
                {
                  pool_id: pool1Addr,
                  pledge: { decimal: '40000' },
                  staker_balance: { decimal: '40000' },
                  balance: { decimal: String(40_000 + Number(includeDelgEntry ? delgBalance : '0')) },
                  cost_per_block: { decimal: '2' },
                  margin_ratio_per_thousand: '3.5%',
                  decommission_destination: coldAddr,
                },
              ],
            };
          case 'delegation_list_ids':
            return {
              result: includeDelgEntry
                ? [{ pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: delgBalance } }]
                : [],
            };
          case 'staking_list_created_block_ids':
            return { result: [] };
          case 'delegation_withdraw':
            if (timeoutNextWithdraw) {
              timeoutNextWithdraw = false;
              return { error: { code: -32000, message: 'RPC timed out while broadcasting' } };
            }
            return { result: { tx_id: nextWithdrawTx, fee: { decimal: '0.01' } } };
          case 'staking_sweep_delegation':
            return { result: { tx_id: fullSweepActiveTx, fee: { decimal: '0.015' } } };
          case 'delegation_stake':
            return { result: { tx_id: 'f9'.repeat(32) } };
          case 'transaction_get': {
            const txId = String(p.transaction_id || '').trim();
            if (txStatusMap[txId]) return { result: txStatusMap[txId] };
            return { error: { code: -1, message: 'Transaction not found' } };
          }
          default:
            return { error: { code: -32601, message: `Unknown wallet RPC: ${method}` } };
        }
      });

      const dataDir = path.join(tempRoot, 'suite3-gap2');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.unlockDaemonHotWallet('pass123')).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);

        const p1 = engine.getState().pools.find((p) => p.poolAddress === pool1Addr)!;
        assert.ok(p1);
        // Set tracked principal = 20,000 so live 20,150 splits cleanly into 20,000 principal + 150 pending rewards
        p1.selfDelegation.stakedMl = 20_000;
        p1.selfDelegation.pendingRewardsMl = 150;
        p1.selfDelegation.enabled = true;

        // 1. Rejects amount exceeding live balance without calling RPC
        rpcCalls.length = 0;
        const overRes = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'partial',
          amountMl: 25_000,
          destination: 'main_wallet',
        });
        assert.equal(overRes.ok, false);
        assert.equal(rpcCalls.filter((c) => c.method === 'delegation_withdraw').length, 0);

        // 2. Partial unstake of 5,000 ML on STAKING_ACTIVE pool -> delegation_withdraw
        nextWithdrawTx = withdrawTx1;
        txStatusMap[withdrawTx1] = { state: 'InMempool' };
        rpcCalls.length = 0;
        const partialRes = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'partial',
          amountMl: 5_000,
          destination: 'main_wallet',
        });
        assert.equal(partialRes.ok, true, partialRes.error);
        assert.equal(partialRes.rpcMethod, 'delegation_withdraw');
        assert.equal(partialRes.txId, withdrawTx1);
        assert.equal(partialRes.unstakedMl, 5_000);
        assert.equal(partialRes.withdrawnRewardsMl, 150);
        assert.equal(partialRes.withdrawnPrincipalMl, 4_850);
        assert.equal(partialRes.destinationAddress, mainAddr);
        const wdCall = rpcCalls.find((c) => c.method === 'delegation_withdraw');
        assert.deepEqual(wdCall!.params, {
          account: 0,
          address: mainAddr,
          amount: { decimal: '5000' },
          delegation_id: delg1,
          options: {},
        });
        assert.equal(p1.state, 'STAKING_ACTIVE', 'Pool must remain STAKING_ACTIVE (never decommissioned)');
        assert.equal(p1.selfDelegation.stakedMl, 15_150);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 0);
        assert.equal(p1.selfDelegation.enabled, true);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, withdrawTx1);
        assert.equal(
          engine.getState().safeguards.taxLedgerSummary.totalTaxableRewardsMl,
          150,
          'Only 150 ML rewards counted as taxable income; 4,850 ML principal is non-taxable'
        );

        // 3. While pendingUnstakeTxId is confirming in mempool:
        //    - sync preserves optimistic post-unstake state (does not turn 5k into pendingRewardsMl or H10 top-up)
        //    - Top Up, Harvest, Duplicate Unstake, and Auto-Fill ALL defer/reject cleanly!
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p1.selfDelegation.stakedMl, 15_150);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 0);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, withdrawTx1);

        const topUpBlocked = await engine.topUpPoolSelfDelegation(p1.id, 1_000);
        assert.equal(topUpBlocked.ok, false);
        assert.ok(topUpBlocked.error?.includes('confirming in the mempool'));

        const harvestBlocked = await engine.performPoolAction(p1.id, 'harvest_now');
        assert.equal(harvestBlocked.ok, false);

        const dupUnstakeBlocked = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'partial',
          amountMl: 1_000,
          destination: 'main_wallet',
        });
        assert.equal(dupUnstakeBlocked.ok, false);

        assert.equal(
          engine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            autoFillTargetSaturationPct: 100,
            autoFillMinBatchMl: 100,
          }).ok,
          true
        );
        engine.setAutopilot(true);
        const autoFillRes = await (
          engine as unknown as {
            mainnetAutopilotService: {
              autoFillExistingPoolsUnlocked: () => Promise<{ ok: boolean; skippedReason?: string }>;
            };
          }
        ).mainnetAutopilotService.autoFillExistingPoolsUnlocked();
        assert.equal(autoFillRes.skippedReason, 'target_unstake_in_flight');
        engine.setAutopilot(false);

        // 4. On-chain confirmation (live balance drops to 15,155 = 15,150 principal + 5 new rewards)
        delgBalance = '15155';
        chainHeight = 820_105;
        txStatusMap[withdrawTx1] = { state: { Confirmed: [820_100] } };
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p1.selfDelegation.stakedMl, 15_150);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 5);
        const confLock1 = engine.getState().unbondingLocks!.find((l) => l.txHash === withdrawTx1);
        assert.ok(confLock1);
        assert.equal(confLock1!.pendingMempool, false);
        assert.equal(confLock1!.startHeight, 820_100);
        assert.equal(confLock1!.unlockHeight, 827_300);

        // 5. Eviction rollback on active pool (withdraw 2,000 ML to staging_wallet, evicted after 3m)
        nextWithdrawTx = withdrawTxEvict;
        txStatusMap[withdrawTxEvict] = { state: 'InMempool' };
        const evictStartRes = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'partial',
          amountMl: 2_000,
          destination: 'staging_wallet',
        });
        assert.equal(evictStartRes.ok, true);
        assert.equal(p1.selfDelegation.stakedMl, 13_155);
        p1.selfDelegation.pendingUnstakeStartedAt = new Date(Date.now() - 240_000).toISOString();
        txStatusMap[withdrawTxEvict] = { state: 'Abandoned' };
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, null);
        assert.equal(p1.selfDelegation.stakedMl, 15_150);
        assert.equal(p1.selfDelegation.pendingRewardsMl, 5);
        assert.equal(
          engine.getState().taxLedger.some((e) => e.txHash === withdrawTxEvict),
          false,
          'Evicted unstake ledger rows must be rolled back'
        );
        assert.equal(
          engine.getState().unbondingLocks!.some((l) => l.txHash === withdrawTxEvict),
          false,
          'Evicted unstake lock must be rolled back'
        );

        // 6. Ambiguous timeout guard on active partial unstake
        timeoutNextWithdraw = true;
        const toRes = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'partial',
          amountMl: 1_000,
          destination: 'main_wallet',
        });
        assert.equal(toRes.ok, false);
        assert.equal(p1.selfDelegation.pendingUnstakeAmbiguousTimeout, true);
        assert.equal(p1.selfDelegation.stakedMl, 15_150);
        // Must block retry until reconciled
        const blockedAfterTo = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'partial',
          amountMl: 1_000,
          destination: 'main_wallet',
        });
        assert.equal(blockedAfterTo.ok, false);
        // Expire 10m cooldown -> clears hold-off cleanly
        p1.selfDelegation.pendingUnstakeStartedAt = new Date(Date.now() - 11 * 60_000).toISOString();
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, null);

        // 7. Full Sweep on OVERSATURATED_HOLD active pool with 0 ML spendable UTXOs -> staking_sweep_delegation!
        p1.state = 'OVERSATURATED_HOLD';
        spendableMl = '0';
        txStatusMap[fullSweepActiveTx] = { state: 'InMempool' };
        rpcCalls.length = 0;
        const fullActiveRes = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'full',
          destination: 'staging_wallet',
        });
        assert.equal(fullActiveRes.ok, true, fullActiveRes.error);
        assert.equal(fullActiveRes.rpcMethod, 'staking_sweep_delegation');
        assert.equal(fullActiveRes.unstakedMl, 15_155);
        assert.equal(p1.state, 'OVERSATURATED_HOLD', 'Full self-delegation sweep must NOT decommission pool');
        assert.equal(p1.selfDelegation.stakedMl, 0);
        assert.equal(p1.selfDelegation.enabled, false);
        assert.equal(p1.selfDelegation.delegationId, delg1, 'Delegation ID preserved for future top-ups');

        // Confirm when delegation_list_ids OMITS 0-balance delegation entry completely!
        includeDelgEntry = false;
        txStatusMap[fullSweepActiveTx] = { state: { Confirmed: [820_120] } };
        chainHeight = 820_125;
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(p1.selfDelegation.pendingUnstakeTxId, null);
        const fullLock = engine.getState().unbondingLocks!.find((l) => l.txHash === fullSweepActiveTx);
        assert.ok(fullLock);
        assert.equal(fullLock!.pendingMempool, false);
        assert.equal(fullLock!.startHeight, 820_120);

        // 8. Rejects DECOMMISSIONING and CREATING_POOL states
        p1.state = 'DECOMMISSIONING';
        const decommBlock = await engine.unstakePoolSelfDelegation(p1.id, {
          mode: 'full',
          destination: 'main_wallet',
        });
        assert.equal(decommBlock.ok, false);
        assert.ok(decommBlock.error?.includes('DECOMMISSIONING'));
      } finally {
        engine.dispose();
        await mockNode.close();
        await mockWallet.close();
      }

      results.push({
        suite: 'Gap 2: Active-Pool Manual Unstake (Partial & Full Sweep, Mutual Exclusion & Rollback)',
        detail:
          'Verified partial delegation_withdraw, rewards-first tax separation, mempool mutual exclusion vs Auto-Fill/Top-Up/Harvest, confirmation & 3m eviction rollback, ambiguous timeout guard, 0-ML-UTXO full staking_sweep_delegation on active pools, and DECOMMISSIONING rejection.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: Express HTTP Route End-to-End (200 / 400 / 409 / 429)
    // -------------------------------------------------------------------------
    {
      const mainAddr = makeMainnetAddr('mtc', 0x19);
      const coldAddr = makeMainnetAddr('mtc', 0x29);
      const hotAddr = makeMainnetAddr('mtc', 0x39);
      const poolActiveAddr = makeMainnetAddr('mpool', 0x49);
      const poolUnbondAddr = makeMainnetAddr('mpool', 0x4a);
      const delgActive = makeMainnetAddr('mdelg', 0x59);
      const delgUnbond = makeMainnetAddr('mdelg', 0x5a);

      let walletLocked = true;

      const mockNode = await startMockRpcServer((method) => {
        if (method === 'chainstate_info') {
          return {
            result: {
              best_block_height: 830_000,
              best_block_timestamp: Math.floor(Date.now() / 1000),
              is_initial_block_download: false,
            },
          };
        }
        if (method === 'p2p_get_peer_count') return { result: 6 };
        return { error: { code: -32601, message: 'Method not found' } };
      });

      const mockWallet = await startMockRpcServer((method) => {
        switch (method) {
          case 'wallet_sync':
            return { result: null };
          case 'wallet_info':
            return {
              result: {
                wallet_id: 'w-http-unstake',
                account_names: ['default'],
                encrypted: true,
                locked: walletLocked,
              },
            };
          case 'wallet_unlock_private_keys':
            walletLocked = false;
            return { result: null };
          case 'wallet_lock_private_keys':
            walletLocked = true;
            return { result: null };
          case 'address_show':
            return { result: [{ address: hotAddr }] };
          case 'account_balance':
            return { result: { coins: { decimal: '100' } } };
          case 'staking_status':
            return { result: walletLocked ? 'NotStaking' : 'Staking' };
          case 'staking_list_pools':
            return {
              result: [
                {
                  pool_id: poolActiveAddr,
                  pledge: { decimal: '40000' },
                  staker_balance: { decimal: '40000' },
                  balance: { decimal: '55000' },
                  cost_per_block: { decimal: '2' },
                  margin_ratio_per_thousand: '3.5%',
                  decommission_destination: coldAddr,
                },
              ],
            };
          case 'delegation_list_ids':
            return {
              result: [
                { pool_id: poolActiveAddr, delegation_id: delgActive, balance: { decimal: '15000' } },
                { pool_id: poolUnbondAddr, delegation_id: delgUnbond, balance: { decimal: '8000' } },
              ],
            };
          case 'staking_list_created_block_ids':
            return { result: [] };
          case 'delegation_withdraw':
            return { result: { tx_id: 'd1'.repeat(32), fee: { decimal: '0.01' } } };
          case 'staking_sweep_delegation':
            return { result: { tx_id: 'd2'.repeat(32), fee: { decimal: '0.01' } } };
          case 'transaction_get':
            return { result: { state: 'InMempool' } };
          default:
            return { error: { code: -32601, message: `Method not found: ${method}` } };
        }
      });

      const serverPort = await getFreeLoopbackPort();
      const serverDataDir = path.join(tempRoot, 'suite4-http');
      fs.mkdirSync(serverDataDir, { recursive: true });
      // Pre-seed an UNBONDING_LOCK pool with unswept self-delegation into mainnet-pools.json
      const preSeededUnbondPool = makeMockPool({
        id: 'pool-unbond-http',
        poolAddress: poolUnbondAddr,
        label: 'Pool #2 (Unbonding)',
        state: 'UNBONDING_LOCK',
        coldDecommissionAddress: coldAddr,
        selfDelegation: {
          enabled: true,
          delegationId: delgUnbond,
          stakedMl: 8_000,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
        unbondingStartHeight: 829_000,
        unbondingBlocksRemaining: 6_200,
      });
      fs.writeFileSync(
        path.join(serverDataDir, 'mainnet-pools.json'),
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date().toISOString(),
          pools: [preSeededUnbondPool],
        }),
        'utf8'
      );

      const desktopToken = 'test-self-delegation-unstake-session-token-256bit';
      const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'server.ts')], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PORT: String(serverPort),
          NODE_ENV: 'production',
          ML_DESKTOP_SESSION_TOKEN: desktopToken,
          ML_POOLOPS_USER_DATA_DIR: serverDataDir,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: mockNode.url,
          MINTLAYER_WALLET_RPC_URL: mockWallet.url,
          MINTLAYER_INDEXER_URL: 'http://127.0.0.1:1',
        },
        stdio: 'pipe',
      });

      const baseUrl = `http://127.0.0.1:${serverPort}`;
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-PoolOps-HUD': '1',
        'X-PoolOps-Desktop-Token': desktopToken,
      };
      const apiPost = async (routePath: string, body: Record<string, unknown>) => {
        const res = await fetch(`${baseUrl}${routePath}`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify(body),
        });
        const json = (await res.json()) as Record<string, unknown>;
        return { status: res.status, headers: res.headers, json };
      };

      try {
        let ready = false;
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          try {
            const r = await fetch(`${baseUrl}/api/state`, {
              headers: authHeaders,
            });
            if (r.ok) {
              ready = true;
              break;
            }
          } catch {
            // booting
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(ready, true, 'Express server must boot on loopback port');

        assert.equal(
          (
            await apiPost('/api/vault/addresses', {
              mainWalletDepositAddress: mainAddr,
              coldDecommissionAddress: coldAddr,
            })
          ).status,
          200
        );
        // Sync while wallet is LOCKED -> discovers active pool while leaving UNBONDING_LOCK pool unswept
        const syncHttp = await apiPost('/api/mainnet/sync', {});
        assert.equal(syncHttp.status, 200);
        const syncedState = (syncHttp.json.state ?? syncHttp.json) as OrchestratorState;
        const activePool = syncedState.pools.find((p) => p.poolAddress === poolActiveAddr)!;
        assert.ok(activePool, 'Active pool must sync from mock daemon');

        // While wallet is locked -> HTTP 409 Conflict!
        const lockedConflict = await apiPost(
          '/api/pools/pool-unbond-http/unstake-self-delegation',
          {
            mode: 'full',
            destination: 'staging_wallet',
            confirmUnstake: true,
          }
        );
        assert.equal(lockedConflict.status, 409, JSON.stringify(lockedConflict.json));

        // Unlock hot wallet (before next sync) so we can exercise manual HTTP sweep on UNBONDING_LOCK
        assert.equal(
          (await apiPost('/api/mainnet/wallet/unlock', { password: 'test-password' })).status,
          200
        );

        // 400 checks: missing confirmUnstake, bad mode, bad destination, bad partial amount
        const noConfirm = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
          mode: 'partial',
          amountMl: 1_000,
        });
        assert.equal(noConfirm.status, 400);

        const badMode = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
          mode: 'invalid',
          confirmUnstake: true,
        });
        assert.equal(badMode.status, 400);

        const badDest = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
          mode: 'full',
          destination: mainAddr, // arbitrary address rejected!
          confirmUnstake: true,
        });
        assert.equal(badDest.status, 400);

        const badAmt = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
          mode: 'partial',
          amountMl: 0,
          confirmUnstake: true,
        });
        assert.equal(badAmt.status, 400);

        // Partial on UNBONDING_LOCK pool -> 400
        const partialUnbond = await apiPost(
          '/api/pools/pool-unbond-http/unstake-self-delegation',
          {
            mode: 'partial',
            amountMl: 1_000,
            confirmUnstake: true,
          }
        );
        assert.equal(partialUnbond.status, 400);

        // Valid manual full sweep on UNBONDING_LOCK pool -> HTTP 200!
        const okDecommSweep = await apiPost(
          '/api/pools/pool-unbond-http/unstake-self-delegation',
          {
            mode: 'full',
            destination: 'staging_wallet',
            confirmUnstake: true,
          }
        );
        assert.equal(okDecommSweep.status, 200, JSON.stringify(okDecommSweep.json));
        assert.equal(okDecommSweep.json.ok, true);
        assert.equal(okDecommSweep.json.rpcMethod, 'staking_sweep_delegation');
        assert.equal(okDecommSweep.json.unstakedMl, 8_000);
        assert.equal(okDecommSweep.json.destinationAddress, hotAddr);

        // Valid partial unstake on active pool -> HTTP 200!
        const okPartial = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
          mode: 'partial',
          amountMl: 2_500,
          destination: 'main_wallet',
          confirmUnstake: true,
        });
        assert.equal(okPartial.status, 200, JSON.stringify(okPartial.json));
        assert.equal(okPartial.json.ok, true);
        assert.equal(okPartial.json.rpcMethod, 'delegation_withdraw');
        assert.equal(okPartial.json.unstakedMl, 2_500);
        assert.equal(okPartial.json.destinationAddress, mainAddr);

        // Duplicate while confirming in mempool -> HTTP 409 Conflict!
        const dupConflict = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
          mode: 'partial',
          amountMl: 1_000,
          confirmUnstake: true,
        });
        assert.equal(dupConflict.status, 409, JSON.stringify(dupConflict.json));

        // Burst past 10 req/min rate limit -> HTTP 429 with Retry-After!
        let saw429 = false;
        for (let i = 0; i < 6; i += 1) {
          const r = await apiPost(`/api/pools/${activePool.id}/unstake-self-delegation`, {
            mode: 'full',
            confirmUnstake: true,
          });
          if (r.status === 429) {
            saw429 = true;
            assert.ok(r.headers.get('retry-after'), '429 response must include Retry-After header');
            break;
          }
        }
        assert.equal(saw429, true, 'Exceeding 10/min rate limit must return HTTP 429');
      } finally {
        child.kill();
        await mockNode.close();
        await mockWallet.close();
      }

      results.push({
        suite: 'Express HTTP Route End-to-End (/api/pools/:poolId/unstake-self-delegation)',
        detail:
          'Verified live HTTP 200 (delegation_withdraw), 400 (missing confirmUnstake, arbitrary destination, bad mode/amount, partial on UNBONDING_LOCK), 409 (mempool & wallet locked), and 429 rate limiting.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: React SSR Verification & Pure LF/No-BOM Source Hygiene
    // -------------------------------------------------------------------------
    {
      const mainAddr = makeMainnetAddr('mtc', 0x71);
      const coldAddr = makeMainnetAddr('mtc', 0x72);
      const hotAddr = makeMainnetAddr('mtc', 0x73);
      const dataDir = path.join(tempRoot, 'suite5-ssr');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const eng = new OrchestratorEngine();
      let ssrState: OrchestratorState;
      try {
        eng.updateWalletAddresses(mainAddr, coldAddr);
        ssrState = eng.getState();
      } finally {
        eng.dispose();
      }

      const activePool = makeMockPool({
        id: 'ssr-active',
        label: 'Pool #1',
        state: 'STAKING_ACTIVE',
        poolAddress: makeMainnetAddr('mpool', 0x81),
        coldDecommissionAddress: coldAddr,
      });
      const pendingUnstakePool = makeMockPool({
        id: 'ssr-pending-unstake',
        label: 'Pool #2',
        state: 'STAKING_ACTIVE',
        poolAddress: makeMainnetAddr('mpool', 0x82),
        coldDecommissionAddress: coldAddr,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x92),
          stakedMl: 10_000,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
          pendingUnstakeTxId: 'cc'.repeat(32),
          pendingUnstakeAmountMl: 5_000,
          pendingUnstakeKind: 'active_unstake',
        },
      });
      const unbondUnsweptPool = makeMockPool({
        id: 'ssr-unbond-unswept',
        label: 'Pool #3',
        state: 'UNBONDING_LOCK',
        poolAddress: makeMainnetAddr('mpool', 0x83),
        coldDecommissionAddress: coldAddr,
        unbondingStartHeight: 810_000,
        unbondingBlocksRemaining: 6_500,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x93),
          stakedMl: 12_500,
          pendingRewardsMl: 75,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
      });
      const unbondConfirmingPool = makeMockPool({
        id: 'ssr-unbond-confirming',
        label: 'Pool #4',
        state: 'UNBONDING_LOCK',
        poolAddress: makeMainnetAddr('mpool', 0x84),
        coldDecommissionAddress: coldAddr,
        unbondingStartHeight: 810_000,
        unbondingBlocksRemaining: 6_400,
        selfDelegation: {
          enabled: false,
          delegationId: makeMainnetAddr('mdelg', 0x94),
          stakedMl: 0,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
          pendingUnstakeTxId: 'dd'.repeat(32),
          pendingUnstakeAmountMl: 9_000,
          pendingUnstakeKind: 'post_decommission_sweep',
        },
      });

      ssrState.pools = [activePool, pendingUnstakePool, unbondUnsweptPool, unbondConfirmingPool];
      ssrState.liveDaemonWallet.daemonReachable = true;
      ssrState.liveDaemonWallet.walletOpen = true;
      ssrState.liveDaemonWallet.walletLocked = false;
      ssrState.liveDaemonWallet.primaryDepositAddress = hotAddr;
      ssrState.taxLedger = [
        {
          id: 'tax-unstake-1',
          timestamp: new Date().toISOString(),
          eventType: 'delegation_unstake',
          poolLabel: 'Pool #1',
          mlAmount: 4_850,
          unit: 'ML',
          usdPriceAtEvent: 0.05,
          usdValueAtEvent: 242.5,
          feeMl: 0.01,
          destinationAddress: mainAddr,
          txHash: 'ee'.repeat(32),
          blockHeight: 820_000,
          notes: 'Manual active-pool principal unstake',
        },
      ];

      const ccHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: ssrState,
          advancedMode: false,
          onUpdateRewardStrategy: async () => true,
          onLaunchReadyPool: async () => true,
          onCreateMainnetPoolConfirmed: async () => true,
          onRefreshLiveMlPrice: async () => {},
          onRefreshIndexer: async () => {},
          onUpdateGlobalConfig: async () => true,
          onApplyOptimalPreset: async () => true,
          onApplyFairMarketPreset: async () => true,
          onUpdatePoolPolicy: async () => true,
          onPoolAction: async () => true,
          onTopUpPoolSelfDelegation: async () => ({ ok: true }),
          onUnstakePoolSelfDelegation: async () => ({ ok: true }),
          onInstallCore: async () => {},
          onStartCore: async () => {},
          onStopCore: async () => {},
          onRestartCore: async () => {},
          onNavigateTab: () => {},
        })
      );
      assert.ok(ccHtml.includes('aria-label="Unstake Self-Delegation for Pool #1"'));
      assert.ok(ccHtml.includes('Pending unstake: -5,000 ML awaiting confirmation'));
      assert.ok(ccHtml.includes('Unstaking…'));
      assert.ok(ccHtml.includes('Unswept Self-Delegation Remaining (12,575 ML)'));
      assert.ok(ccHtml.includes('aria-label="Sweep Self-Delegation for Pool #3"'));
      assert.ok(ccHtml.includes('Post-decommission self-delegation sweep (-9,000 ML) confirming in mempool'));

      // Active partial modal SSR (with Auto-Fill active notice + low-UTXO fee tip)
      const activePartialModalHtml = renderToStaticMarkup(
        React.createElement(UnstakeSelfDelegationModal, {
          open: true,
          pool: activePool,
          mainWalletAddress: mainAddr,
          stagingWalletAddress: hotAddr,
          confirmedSpendableMl: 0,
          mlUsdPrice: 0.05,
          walletReady: true,
          walletNotReadyReason: null,
          autoFillActiveWithAutopilot: true,
          busy: false,
          initialMode: 'partial',
          initialAmountMl: 5_000,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(activePartialModalHtml.includes('<dialog'));
      assert.ok(activePartialModalHtml.includes('LIVE MAINNET · DELEGATION_WITHDRAW'));
      assert.ok(activePartialModalHtml.includes('without decommissioning the pool'));
      assert.ok(activePartialModalHtml.includes('Auto-Fill Existing Pools is ON:'));
      assert.ok(activePartialModalHtml.includes('delegation_withdraw</span> pays its small network fee'));
      assert.ok(activePartialModalHtml.includes('Confirm &amp; Unstake -5,000 ML'));

      // Post-decommission modal SSR (forces full sweep, hides partial toggle)
      const decommModalHtml = renderToStaticMarkup(
        React.createElement(UnstakeSelfDelegationModal, {
          open: true,
          pool: unbondUnsweptPool,
          mainWalletAddress: mainAddr,
          stagingWalletAddress: hotAddr,
          confirmedSpendableMl: 10,
          mlUsdPrice: 0.05,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(decommModalHtml.includes('POST-DECOMMISSION RECOVERY · STAKING_SWEEP_DELEGATION'));
      assert.ok(decommModalHtml.includes('Sweep Remaining Self-Delegation — Pool #3'));
      assert.equal(decommModalHtml.includes('aria-label="Unstake mode"'), false);
      assert.ok(decommModalHtml.includes('Confirm &amp; Sweep 12,575 ML'));

      // Sub-1 ML dust formatting in UnstakeSelfDelegationModal (must NEVER display "0 ML")
      const dustPool = makeMockPool({
        id: 'ssr-dust-unbond',
        label: 'Pool #5',
        state: 'UNBONDING_LOCK',
        poolAddress: makeMainnetAddr('mpool', 0x85),
        coldDecommissionAddress: coldAddr,
        selfDelegation: {
          enabled: true,
          delegationId: makeMainnetAddr('mdelg', 0x95),
          stakedMl: 0.004,
          pendingRewardsMl: 0,
          totalHarvestedMl: 0,
          lastHarvestAt: null,
        },
      });
      const dustModalHtml = renderToStaticMarkup(
        React.createElement(UnstakeSelfDelegationModal, {
          open: true,
          pool: dustPool,
          mainWalletAddress: mainAddr,
          stagingWalletAddress: hotAddr,
          confirmedSpendableMl: 10,
          mlUsdPrice: 0.05,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(
        dustModalHtml.includes('Confirm &amp; Sweep 0.004 ML'),
        'Sub-1 ML dust sweep button must preserve precision instead of rounding to 0 ML'
      );
      assert.ok(
        ccHtml.includes(
          'Wait for the in-flight self-delegation unstake/sweep to confirm before decommissioning.'
        ),
        'Pool card Decommission button must explain why it is disabled during in-flight unstake'
      );

      // TopUpSelfDelegationModal conflict alert when pendingUnstakeTxId is set
      const topUpBlockedHtml = renderToStaticMarkup(
        React.createElement(TopUpSelfDelegationModal, {
          open: true,
          pool: pendingUnstakePool,
          confirmedSpendableMl: 10_000,
          mlUsdPrice: 0.05,
          walletReady: true,
          walletNotReadyReason: null,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(
        topUpBlockedHtml.includes(
          'A self-delegation unstake/sweep for Pool #2 is currently confirming in the mempool'
        )
      );

      // AuditLogs delegation_unstake amber styling
      const auditHtml = renderToStaticMarkup(
        React.createElement(AuditLogs, {
          state: ssrState,
        })
      );
      assert.ok(auditHtml.includes('text-amber-300">delegation_unstake</span>'));

      // OperatorGuideModal mentions new controls
      const guideHtml = renderToStaticMarkup(
        React.createElement(OperatorGuideModal, {
          open: true,
          state: ssrState,
          initialTopic: 'compounding-vs-harvest',
          onClose: () => {},
        })
      );
      assert.ok(guideHtml.includes('Unstake Self-Delegation &amp; Post-Decommission Sweep:'));

      // Pure LF & UTF-8 without BOM hygiene across all touched files
      const touchedFiles = [
        'src/shared/types.ts',
        'src/shared/overviewClarity.ts',
        'src/server/userDataStore.ts',
        'src/server/hotWalletRpcService.ts',
        'src/server/coldDecommissionService.ts',
        'src/server/mainnetSyncService.ts',
        'src/server/mainnetAutopilotService.ts',
        'src/server/orchestratorEngine.ts',
        'server.ts',
        'src/lib/api.ts',
        'src/App.tsx',
        'src/components/AuditLogs.tsx',
        'src/components/OperatorGuideModal.tsx',
        'src/components/CommandCenter.tsx',
        'scripts/verify-self-delegation-unstake.ts',
        'scripts/release-prep.mjs',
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
          'Verified pool-card Unstake button, pending-unstake badges, disabled Decommission guard, UNBONDING_LOCK unswept callout & Sweep button, UnstakeSelfDelegationModal (partial/full/dust/post-decommission/Auto-Fill notice/low-UTXO tip), TopUp conflict guard, AuditLogs styling, OperatorGuideModal, and LF/no-BOM across all 17 files.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: Deep Hardening Regressions — Stale-Wallet Confirmation Guard,
    //          Synthetic Eviction, Multi-Delegation Cascade, Decommission Guard,
    //          Ambiguous Timeout Reconciliation, Pure-Rewards Split & Restart Persistence
    // -------------------------------------------------------------------------
    {
      const mainAddr = makeMainnetAddr('mtc', 0x21);
      const coldAddr = makeMainnetAddr('mtc', 0x22);
      const hotAddr = makeMainnetAddr('mtc', 0x23);
      const pool1Addr = makeMainnetAddr('mpool', 0x61);
      const pool2Addr = makeMainnetAddr('mpool', 0x62);
      const delg1 = makeMainnetAddr('mdelg', 0x71);
      const delg2 = makeMainnetAddr('mdelg', 0x72);
      const delg3 = makeMainnetAddr('mdelg', 0x73);

      let chainHeight = 840_002;
      let walletLocked = false;
      let poolsRpc: Array<Record<string, unknown>> = [];
      let delgsRpc: Array<Record<string, unknown>> = [];
      const txMap: Record<string, Record<string, unknown>> = {};
      let sweepReply: Record<string, unknown> = { result: { tx_id: 'f1'.repeat(32) } };
      let withdrawReply: Record<string, unknown> = { result: { tx_id: 'f2'.repeat(32) } };
      let sweepCallCount = 0;

      const mockNode = await startMockRpcServer((method) => {
        if (method === 'chainstate_info') {
          return {
            result: {
              best_block_height: chainHeight,
              best_block_timestamp: Math.floor(Date.now() / 1000),
              is_initial_block_download: false,
            },
          };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { error: { code: -32601, message: `Unknown node RPC: ${method}` } };
      });
      const mockWallet = await startMockRpcServer((method, params) => {
        const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
        switch (method) {
          case 'wallet_sync':
            return { result: null };
          case 'wallet_info':
            return {
              result: {
                wallet_id: 'w-suite6',
                account_names: ['default'],
                encrypted: true,
                locked: walletLocked,
              },
            };
          case 'wallet_unlock_private_keys':
            walletLocked = false;
            return { result: null };
          case 'wallet_lock_private_keys':
            walletLocked = true;
            return { result: null };
          case 'address_show':
            return { result: [{ address: hotAddr }] };
          case 'account_balance':
            return { result: { coins: { decimal: '100' } } };
          case 'staking_status':
            return { result: walletLocked ? 'NotStaking' : 'Staking' };
          case 'staking_list_pools':
            return { result: poolsRpc };
          case 'delegation_list_ids':
            return { result: delgsRpc };
          case 'staking_list_created_block_ids':
            return { result: [] };
          case 'staking_sweep_delegation':
            sweepCallCount += 1;
            return sweepReply;
          case 'delegation_withdraw':
            return withdrawReply;
          case 'staking_decommission_pool':
            return { result: { tx_id: 'f9'.repeat(32) } };
          case 'transaction_get': {
            const id = String(p.transaction_id || '').trim();
            return txMap[id] ? { result: txMap[id] } : { error: { code: -1, message: 'not found' } };
          }
          default:
            return { error: { code: -32601, message: `Unknown wallet RPC: ${method}` } };
        }
      });

      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

      try {
        // 6A: Lagged wallet delegation_list_ids when transaction_get says Confirmed:
        //     must anchor unbonding lock height WITHOUT duplicating post-decommission sweep or
        //     turning withdrawn principal into fake pendingRewardsMl!
        {
          process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'suite6-a');
          walletLocked = false;
          const eng = new OrchestratorEngine();
          try {
            eng.updateWalletAddresses(mainAddr, coldAddr);
            await eng.unlockDaemonHotWallet('x');
            const txPost = 'e1'.repeat(32);
            const txActive = 'e2'.repeat(32);
            txMap[txPost] = { state: { Confirmed: [840_002] } };
            txMap[txActive] = { state: { Confirmed: [840_002] } };
            poolsRpc = [
              {
                pool_id: pool2Addr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: '60000' },
                decommission_destination: coldAddr,
              },
            ];
            delgsRpc = [
              { pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: '25000' } },
              { pool_id: pool2Addr, delegation_id: delg2, balance: { decimal: '20000' } },
            ];
            eng.getState().pools = [
              makeMockPool({
                id: 's6a-decomm',
                poolAddress: pool1Addr,
                label: 'Pool #1',
                state: 'UNBONDING_LOCK',
                coldDecommissionAddress: coldAddr,
                selfDelegation: {
                  enabled: false,
                  delegationId: delg1,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                  pendingUnstakeTxId: txPost,
                  pendingUnstakeKind: 'post_decommission_sweep',
                  pendingUnstakeAmountMl: 25_000,
                  pendingUnstakePreBalanceMl: 25_000,
                  pendingUnstakePreStakedMl: 25_000,
                  pendingUnstakePreRewardsMl: 0,
                  pendingUnstakeStartedAt: new Date(Date.now() - 150_000).toISOString(),
                  pendingUnstakeDelegationId: delg1,
                  pendingUnstakeAmbiguousTimeout: false,
                },
              }),
              makeMockPool({
                id: 's6a-active',
                poolAddress: pool2Addr,
                label: 'Pool #2',
                state: 'STAKING_ACTIVE',
                coldDecommissionAddress: coldAddr,
                selfDelegation: {
                  enabled: true,
                  delegationId: delg2,
                  stakedMl: 15_000,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                  pendingUnstakeTxId: txActive,
                  pendingUnstakeKind: 'active_unstake',
                  pendingUnstakeAmountMl: 5_000,
                  pendingUnstakePreBalanceMl: 20_000,
                  pendingUnstakePreStakedMl: 20_000,
                  pendingUnstakePreRewardsMl: 0,
                  pendingUnstakeStartedAt: new Date(Date.now() - 150_000).toISOString(),
                  pendingUnstakeDelegationId: delg2,
                  pendingUnstakeAmbiguousTimeout: false,
                },
              }),
            ];
            eng.recordDelegationUnbondingLock({
              kind: 'delegation_unstake',
              poolId: pool1Addr,
              poolLabel: 'Pool #1',
              delegationId: delg1,
              amountMl: 25_000,
              destinationAddress: mainAddr,
              txHash: txPost,
              pendingMempool: true,
            });
            sweepCallCount = 0;
            await eng.syncLiveMainnetFromWalletRpc(true);
            const pDecomm = eng.getState().pools.find((p) => p.id === 's6a-decomm')!;
            const pActive = eng.getState().pools.find((p) => p.id === 's6a-active')!;
            assert.equal(sweepCallCount, 0, 'Lagged wallet must not trigger duplicate post-decomm sweep');
            assert.equal(pDecomm.selfDelegation.pendingUnstakeTxId, txPost);
            assert.equal(pActive.selfDelegation.pendingUnstakeTxId, txActive);
            assert.equal(pActive.selfDelegation.stakedMl, 15_000);
            assert.equal(
              pActive.selfDelegation.pendingRewardsMl,
              0,
              'Lagged wallet must not turn 5,000 ML unstaked principal into fake pendingRewardsMl'
            );
            const lockPost = eng.getState().unbondingLocks!.find((l) => l.txHash === txPost)!;
            assert.equal(lockPost.pendingMempool, false, 'Unbonding lock height must still anchor promptly');
            assert.equal(lockPost.startHeight, 840_002);

            // Once delegation_list_ids catches up, both reconcile cleanly!
            delgsRpc = [
              { pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: '0' } },
              { pool_id: pool2Addr, delegation_id: delg2, balance: { decimal: '15005' } },
            ];
            await eng.syncLiveMainnetFromWalletRpc(true);
            assert.equal(pDecomm.selfDelegation.pendingUnstakeTxId, null);
            assert.equal(pActive.selfDelegation.pendingUnstakeTxId, null);
            assert.equal(pActive.selfDelegation.stakedMl, 15_000);
            assert.equal(pActive.selfDelegation.pendingRewardsMl, 5);
          } finally {
            eng.dispose();
          }
        }

        // 6B: Synthetic (tx_id omitted) post-decommission sweep -> pendingMempool: true ->
        //     clean 30m eviction rollback removes BOTH unbonding lock AND tax row!
        {
          process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'suite6-b');
          walletLocked = false;
          poolsRpc = [];
          delgsRpc = [{ pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: '12000' } }];
          sweepReply = { result: {} }; // no tx_id!
          const eng = new OrchestratorEngine();
          try {
            eng.updateWalletAddresses(mainAddr, coldAddr);
            await eng.unlockDaemonHotWallet('x');
            eng.getState().pools = [
              makeMockPool({
                id: 's6b-synth',
                poolAddress: pool1Addr,
                label: 'Pool #1',
                state: 'UNBONDING_LOCK',
                coldDecommissionAddress: coldAddr,
                selfDelegation: {
                  enabled: true,
                  delegationId: delg1,
                  stakedMl: 12_000,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
              }),
            ];
            await eng.syncLiveMainnetFromWalletRpc(true);
            const p = eng.getState().pools[0];
            assert.ok(p.selfDelegation.pendingUnstakeTxId?.startsWith('pending-unstake-'));
            assert.equal(eng.getState().unbondingLocks!.length, 1);
            assert.equal(
              eng.getState().unbondingLocks![0].pendingMempool,
              true,
              'Synthetic post-decomm sweep lock must start pendingMempool=true'
            );
            const agedIso = new Date(Date.now() - 31 * 60_000).toISOString();
            p.selfDelegation.pendingUnstakeStartedAt = agedIso;
            for (const row of (eng as unknown as { allMainnetTaxLedger: Array<{ timestamp: string }> })
              .allMainnetTaxLedger) {
              row.timestamp = agedIso;
            }
            await eng.lockDaemonHotWallet();
            await eng.syncLiveMainnetFromWalletRpc(true);
            assert.equal(p.selfDelegation.pendingUnstakeTxId, null);
            assert.equal(p.selfDelegation.stakedMl, 12_000);
            assert.equal(
              eng.getState().unbondingLocks!.length,
              0,
              'Synthetic 30m eviction must remove unbonding lock cleanly'
            );
            assert.equal(
              eng.getState().taxLedger.length,
              0,
              'Synthetic 30m eviction must remove delegation_unstake tax row cleanly'
            );
          } finally {
            eng.dispose();
          }
        }

        // 6C: Multi-delegation switching on BOTH active pool AND decommissioned pool still listed
        //     by staking_list_pools, plus Decommission blocked during in-flight unstake!
        {
          process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'suite6-c');
          walletLocked = false;
          sweepReply = { result: { tx_id: 'f5'.repeat(32) } };
          txMap['f5'.repeat(32)] = { state: 'InMempool' };
          poolsRpc = [
            {
              pool_id: pool1Addr,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40000' },
              balance: { decimal: '43000' },
              decommission_destination: hotAddr,
            },
            {
              pool_id: pool2Addr,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40000' },
              balance: { decimal: '42000' },
              decommission_destination: coldAddr,
              decommissioned: true,
            },
          ];
          delgsRpc = [
            { pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: '0' } },
            { pool_id: pool1Addr, delegation_id: delg2, balance: { decimal: '3000' } },
            { pool_id: pool2Addr, delegation_id: delg1, balance: { decimal: '0' } },
            { pool_id: pool2Addr, delegation_id: delg3, balance: { decimal: '2000' } },
          ];
          const eng = new OrchestratorEngine();
          try {
            eng.updateWalletAddresses(mainAddr, coldAddr);
            await eng.unlockDaemonHotWallet('x');
            eng.getState().pools = [
              makeMockPool({
                id: 's6c-active',
                poolAddress: pool1Addr,
                label: 'Pool #1',
                state: 'STAKING_ACTIVE',
                coldDecommissionAddress: hotAddr,
                selfDelegation: {
                  enabled: false,
                  delegationId: delg1,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
              }),
              makeMockPool({
                id: 's6c-decomm-listed',
                poolAddress: pool2Addr,
                label: 'Pool #2',
                state: 'UNBONDING_LOCK',
                coldDecommissionAddress: coldAddr,
                selfDelegation: {
                  enabled: false,
                  delegationId: delg1,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
              }),
            ];
            sweepCallCount = 0;
            await eng.syncLiveMainnetFromWalletRpc(true);
            const pAct = eng.getState().pools.find((p) => p.id === 's6c-active')!;
            const pDec = eng.getState().pools.find((p) => p.id === 's6c-decomm-listed')!;
            assert.equal(pAct.selfDelegation.delegationId, delg2, 'Active pool must switch from 0-ML delg1 to 3,000-ML delg2');
            assert.equal(pAct.selfDelegation.stakedMl, 3_000);
            assert.equal(pAct.selfDelegation.enabled, true);
            assert.equal(
              eng.getState().auditLogs.some((l) => l.summary.includes('Detected external self-delegation top-up')),
              false,
              'Switching to sibling delegation must not log a false external top-up warning'
            );
            assert.equal(pDec.selfDelegation.delegationId, delg3, 'Listed UNBONDING_LOCK pool must cascade to sibling delg3');
            assert.equal(sweepCallCount, 1, 'Sibling delg3 on listed UNBONDING_LOCK pool must auto-sweep');

            // Partial unstake on active pool -> Decommission MUST be rejected while unstake is confirming!
            withdrawReply = { result: { tx_id: 'f6'.repeat(32) } };
            const uRes = await eng.unstakePoolSelfDelegation(pAct.id, {
              mode: 'partial',
              amountMl: 1_000,
              destination: 'main_wallet',
            });
            assert.equal(uRes.ok, true, uRes.error);
            sweepCallCount = 0;
            const decommBlocked = await eng.performPoolAction(pAct.id, 'decommission_permanent');
            assert.equal(decommBlocked.ok, false, 'Decommission must be blocked while unstake is confirming');
            assert.equal(sweepCallCount, 0);
            assert.equal(pAct.selfDelegation.pendingUnstakeTxId, 'f6'.repeat(32));
          } finally {
            eng.dispose();
          }
        }

        // 6D: Ambiguous timeout confirmed on-chain records unbonding lock + tax events + totals
        //     and upgrades cleanly without duplication on UTXO discovery, plus pure-rewards accounting!
        {
          process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'suite6-d');
          walletLocked = false;
          poolsRpc = [
            {
              pool_id: pool2Addr,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40000' },
              balance: { decimal: '40005' },
              decommission_destination: coldAddr,
            },
          ];
          delgsRpc = [{ pool_id: pool2Addr, delegation_id: delg2, balance: { decimal: '5' } }];
          const eng = new OrchestratorEngine();
          try {
            eng.updateWalletAddresses(mainAddr, coldAddr);
            await eng.unlockDaemonHotWallet('x');
            const p100Tx = 'f7'.repeat(32);
            txMap[p100Tx] = { state: { Confirmed: [840_001] } };
            eng.getState().pools = [
              makeMockPool({
                id: 's6d-timeout',
                poolAddress: pool1Addr,
                label: 'Pool #1',
                state: 'UNBONDING_LOCK',
                coldDecommissionAddress: coldAddr,
                selfDelegation: {
                  enabled: true,
                  delegationId: delg1,
                  stakedMl: 10_000,
                  pendingRewardsMl: 120,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                  pendingUnstakeTxId: 'ambiguous-unstake-999',
                  pendingUnstakeKind: 'post_decommission_sweep',
                  pendingUnstakeAmountMl: 10_120,
                  pendingUnstakePreBalanceMl: 10_120,
                  pendingUnstakePreStakedMl: 10_000,
                  pendingUnstakePreRewardsMl: 120,
                  pendingUnstakeDestination: mainAddr,
                  pendingUnstakeStartedAt: new Date().toISOString(),
                  pendingUnstakeDelegationId: delg1,
                  pendingUnstakeAmbiguousTimeout: true,
                },
              }),
              // 100%-principal partial withdrawal (1,000 ML) while 5 ML rewards accrued in mempool!
              makeMockPool({
                id: 's6d-pure-rewards',
                poolAddress: pool2Addr,
                label: 'Pool #2',
                state: 'STAKING_ACTIVE',
                coldDecommissionAddress: coldAddr,
                selfDelegation: {
                  enabled: false,
                  delegationId: delg2,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                  pendingUnstakeTxId: p100Tx,
                  pendingUnstakeKind: 'active_unstake',
                  pendingUnstakeAmountMl: 1_000,
                  pendingUnstakePreBalanceMl: 1_000,
                  pendingUnstakePreStakedMl: 1_000,
                  pendingUnstakePreRewardsMl: 0,
                  pendingUnstakeWithdrawnRewardsMl: 0,
                  pendingUnstakeStartedAt: new Date().toISOString(),
                  pendingUnstakeDelegationId: delg2,
                  pendingUnstakeAmbiguousTimeout: false,
                },
              }),
            ];
            await eng.syncLiveMainnetFromWalletRpc(true);
            const pTimeout = eng.getState().pools.find((p) => p.id === 's6d-timeout')!;
            const pPureRew = eng.getState().pools.find((p) => p.id === 's6d-pure-rewards')!;
            assert.equal(pTimeout.selfDelegation.pendingUnstakeTxId, null);
            assert.equal(pTimeout.selfDelegation.totalHarvestedMl, 120);
            assert.equal(eng.getState().unbondingLocks!.length, 1);
            assert.equal(eng.getState().unbondingLocks![0].amountMl, 10_120);
            assert.equal(eng.getState().safeguards.taxLedgerSummary.totalTaxableRewardsMl, 120);
            assert.ok(
              eng.getState().taxLedger.some((e) => e.eventType === 'delegation_unstake' && e.mlAmount === 10_000)
            );
            // UTXO discovery upgrades timeout-reconciled blank-txHash lock in-place without duplicating
            const realDiscTx = 'f8'.repeat(32);
            eng.reconcileDiscoveredOnChainUnbondingLocks(
              [
                {
                  kind: 'delegation_unstake',
                  poolId: pool1Addr,
                  delegationId: delg1,
                  amountMl: 10_119.98,
                  destinationAddress: mainAddr,
                  txHash: realDiscTx,
                  outputIndex: 0,
                  lockType: 'ForBlockCount',
                  lockValue: 7200,
                  startHeight: 840_001,
                  totalBlocks: 7200,
                  blocksRemaining: 7199,
                  unlockHeight: 847_201,
                  startedAt: new Date().toISOString(),
                  pendingMempool: false,
                },
              ],
              840_002
            );
            assert.equal(eng.getState().unbondingLocks!.length, 1);
            assert.equal(eng.getState().unbondingLocks![0].txHash, realDiscTx);

            // Pure rewards remaining after 100%-principal partial withdrawal must stay rewards across syncs
            assert.equal(pPureRew.selfDelegation.stakedMl, 0);
            assert.equal(pPureRew.selfDelegation.pendingRewardsMl, 5);
            await eng.syncLiveMainnetFromWalletRpc(true);
            assert.equal(pPureRew.selfDelegation.stakedMl, 0, 'Subsequent sync must preserve 0 principal');
            assert.equal(pPureRew.selfDelegation.pendingRewardsMl, 5, 'Subsequent sync must preserve 5 ML rewards');
            sweepReply = { result: { tx_id: 'fa'.repeat(32) } };
            const pureSweep = await eng.unstakePoolSelfDelegation(pPureRew.id, {
              mode: 'full',
              destination: 'main_wallet',
            });
            assert.equal(pureSweep.ok, true, pureSweep.error);
            assert.equal(pureSweep.withdrawnPrincipalMl, 0);
            assert.equal(pureSweep.withdrawnRewardsMl, 5);
          } finally {
            eng.dispose();
          }
        }

        // 6E: Full OrchestratorEngine Restart Persistence Mid-Mempool & Boot Ledger Backfill
        {
          const restartDir = path.join(tempRoot, 'suite6-restart');
          process.env.ML_POOLOPS_USER_DATA_DIR = restartDir;
          walletLocked = false;
          const restartTx = 'fb'.repeat(32);
          txMap[restartTx] = { state: 'InMempool' };
          poolsRpc = [
            {
              pool_id: pool1Addr,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40000' },
              balance: { decimal: '50200' },
              decommission_destination: coldAddr,
            },
          ];
          delgsRpc = [{ pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: '10200' } }];
          withdrawReply = { result: { tx_id: restartTx, fee: { decimal: '0.01' } } };

          const eng1 = new OrchestratorEngine();
          try {
            eng1.updateWalletAddresses(mainAddr, coldAddr);
            await eng1.unlockDaemonHotWallet('x');
            await eng1.syncLiveMainnetFromWalletRpc(true);
            const p = eng1.getState().pools[0];
            p.selfDelegation.stakedMl = 10_000;
            p.selfDelegation.pendingRewardsMl = 200;
            const u = await eng1.unstakePoolSelfDelegation(p.id, {
              mode: 'partial',
              amountMl: 3_000,
              destination: 'main_wallet',
            });
            assert.equal(u.ok, true, u.error);
            assert.equal(u.withdrawnRewardsMl, 200);
            assert.equal(u.withdrawnPrincipalMl, 2_800);
          } finally {
            eng1.dispose();
          }

          // Restart mid-mempool: pendingUnstakeTxId must survive restart and confirm cleanly!
          const eng2 = new OrchestratorEngine();
          try {
            const p2 = eng2.getState().pools.find((x) => x.poolAddress === pool1Addr)!;
            assert.equal(p2.selfDelegation.pendingUnstakeTxId, restartTx);
            assert.equal(p2.selfDelegation.stakedMl, 7_200);
            await eng2.unlockDaemonHotWallet('x');
            delgsRpc = [{ pool_id: pool1Addr, delegation_id: delg1, balance: { decimal: '7200' } }];
            txMap[restartTx] = { state: { Confirmed: [840_002] } };
            await eng2.syncLiveMainnetFromWalletRpc(true);
            assert.equal(p2.selfDelegation.pendingUnstakeTxId, null);
            assert.equal(p2.selfDelegation.stakedMl, 7_200);
            const confLock = eng2.getState().unbondingLocks!.find((l) => l.txHash === restartTx)!;
            assert.equal(confLock.pendingMempool, false);
            assert.equal(confLock.startHeight, 840_002);
          } finally {
            eng2.dispose();
          }

          // Delete unbonding-locks.json and restart -> boot ledger backfill must reconstruct
          // a single combined 3,000 ML delegation_unstake lock from split reward_harvest + delegation_unstake rows!
          fs.rmSync(path.join(restartDir, 'unbonding-locks.json'), { force: true });
          const eng3 = new OrchestratorEngine();
          try {
            const backfilled = eng3
              .getState()
              .unbondingLocks!.filter((l) => l.txHash === restartTx);
            assert.equal(backfilled.length, 1, 'Boot backfill must combine split tx rows into one lock');
            assert.equal(backfilled[0].kind, 'delegation_unstake');
            assert.equal(backfilled[0].amountMl, 3_000);
          } finally {
            eng3.dispose();
          }
        }
      } finally {
        await mockNode.close();
        await mockWallet.close();
      }

      results.push({
        suite:
          'Deep Hardening Regressions (Stale-Wallet Guard, Synthetic Eviction, Multi-Delg, Decomm Guard, Timeout Recovery, Pure-Rewards & Restart Persistence)',
        detail:
          'Verified lagged-wallet confirmation guard (0 duplicate sweeps, 0 fake rewards), synthetic pendingMempool=true + 30m eviction cleanup, active & listed-decomm sibling delegation switching, decommission block during mempool unstake, timeout-confirmed lock/ledger reconciliation + UTXO dedupe, pure-rewards accounting, mid-mempool restart persistence, and split-row ledger backfill.',
      });
    }

    console.log('\n=== ML-PoolOps Self-Delegation Unstake & Post-Decommission Sweep Verification ===');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}\n         ${r.detail}`);
    }
    console.log(
      `\nALL ${results.length}/${results.length} SELF-DELEGATION UNSTAKE SUITES PASSED.\n`
    );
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
  console.error('\n[FAIL] Self-delegation unstake verification failed:', err);
  process.exit(1);
});
