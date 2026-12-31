import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommandCenter } from '../src/components/CommandCenter.tsx';
import { TopSummaryRibbon } from '../src/components/TopSummaryRibbon.tsx';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import {
  findInitialPledgeAtomsFromLedger,
  repairCorruptedInitialPledgesFromLedger,
} from '../src/server/mainnetSyncService.ts';
import {
  parseDecimalToAtoms,
  probeMainnetPoolAndDelegationIndexer,
} from '../src/server/mintlayerRpc.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import {
  atomsToMlNumberFloor,
  mlToAtomsFloor,
} from '../src/server/orchestratorMath.ts';
import { encodeBech32m } from '../src/shared/bech32.ts';
import { getBlockRewardMl } from '../src/shared/blockReward.ts';
import {
  formatDilutionPct,
  formatSaturationPct,
  summarizeActivePoolsCollapsed,
} from '../src/shared/collapsibleSections.ts';
import type { OrchestratorState, StakingPool, TaxLedgerEvent } from '../src/shared/types.ts';

function makeMainnetAddr(hrp: 'mtc' | 'mpool' | 'mdelg', fillByte: number): string {
  if (hrp === 'mtc') {
    const payload = new Uint8Array(21);
    payload[0] = 0x01;
    payload.fill(fillByte, 1);
    return encodeBech32m('mtc', payload);
  }
  return encodeBech32m(hrp, new Uint8Array(32).fill(fillByte));
}

function startLocalHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local mock server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function startMockRpcServer(
  dispatch: (method: string, params: unknown) => Promise<{ result?: unknown; error?: { code: number; message: string } }>
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  return startLocalHttpServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      void (async () => {
        try {
          const parsed = JSON.parse(body || '{}') as { id?: number; method?: string; params?: unknown };
          const outcome = await dispatch(parsed.method || '', parsed.params);
          res.setHeader('Content-Type', 'application/json');
          if (outcome.error) {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, error: outcome.error }));
          } else {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: outcome.result }));
          }
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err));
        }
      })();
    });
  });
}

function renderCommandCenter(
  state: OrchestratorState,
  advancedMode = false
): string {
  const noopAsync = async () => {};
  return renderToStaticMarkup(
    React.createElement(CommandCenter, {
      state,
      advancedMode,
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

async function run(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-rewards-blocks-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
  const prevIndexerUrl = process.env.MINTLAYER_INDEXER_URL;
  const prevOfflineTestMode = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;

  try {
    // Prevent background live api-server.mintlayer.org tip polls from overriding
    // deterministic mock chainstate_info heights (loopback mock indexers stay allowed).
    process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
    // -------------------------------------------------------------------------
    // SUITE 1: Zero IEEE-754 micro-ML drift in mlToAtomsFloor & parseDecimalToAtoms
    // -------------------------------------------------------------------------
    {
      const trickyFloats = [
        40007.533458,
        40007.533457,
        40022.621642,
        40015.066916,
        40008.626235,
        40007.547858,
        40045.231887,
        599990.8,
        0.000001,
      ];
      for (const value of trickyFloats) {
        const expectedAtoms = mlToAtomsFloor(String(value));
        assert.equal(
          mlToAtomsFloor(value),
          expectedAtoms,
          `mlToAtomsFloor(${value}) must not truncate IEEE-754 float64 downward`
        );
        assert.equal(
          parseDecimalToAtoms(value),
          expectedAtoms,
          `parseDecimalToAtoms(${value}) must match exact string atoms`
        );
        // 50 consecutive round-trip ticks must remain a fixed point with 0 micro-ML drift
        let cur = value;
        for (let tick = 0; tick < 50; tick += 1) {
          cur = atomsToMlNumberFloor(mlToAtomsFloor(cur), 6);
        }
        assert.equal(
          cur,
          value,
          `50 consecutive sync round-trips on ${value} must suffer 0 micro-ML drift`
        );
      }

      // Boundary & scientific notation values
      assert.equal(parseDecimalToAtoms(0), 0n);
      assert.equal(parseDecimalToAtoms(1e-7), 10_000n);
      assert.equal(parseDecimalToAtoms(1e-11), 1n);
      assert.equal(parseDecimalToAtoms(1e-12), 0n);
      assert.equal(parseDecimalToAtoms(1e-200), 0n);
      assert.equal(parseDecimalToAtoms(-0.000001), null);
      assert.equal(parseDecimalToAtoms(Number.NaN), null);
      assert.equal(parseDecimalToAtoms(Number.POSITIVE_INFINITY), null);
      assert.equal(parseDecimalToAtoms('40022.60037667294'), 4_002_260_037_667_294n);
      assert.equal(mlToAtomsFloor(1e-11), 1n);
      assert.equal(mlToAtomsFloor(1e-12), 0n);
      assert.equal(mlToAtomsFloor(1e21), 10n ** 32n);
      assert.equal(mlToAtomsFloor('40022.60037667294'), 4_002_260_037_667_294n);

      console.log('  [PASS] Suite 1: Zero IEEE-754 micro-ML drift in mlToAtomsFloor & parseDecimalToAtoms');
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Live Core v1.5.2 staking_list_pools (p.pledge = staker balance, NO staker_balance)
    //          + api-server v2 (staker_balance, NO pledge) + 11-dec atom precision
    // -------------------------------------------------------------------------
    {
      const suiteDir = path.join(tempRoot, 'suite2');
      process.env.ML_POOLOPS_DATA_ROOT = suiteDir;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(suiteDir, 'user-data');

      const mainAddr = makeMainnetAddr('mtc', 0x10);
      const coldAddr = makeMainnetAddr('mtc', 0x11);
      const hotAddr = makeMainnetAddr('mtc', 0x12);
      const pool2Addr = makeMainnetAddr('mpool', 0x22);
      const delg2Addr = makeMainnetAddr('mdelg', 0x22);
      const poolDualAddr = makeMainnetAddr('mpool', 0x23);

      // Verify probeMainnetPoolAndDelegationIndexer returns null initialPledgeAtoms on live api-server v2 schema
      const mockApiV2 = await startLocalHttpServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === `/api/v2/pool/${pool2Addr}`) {
          res.end(
            JSON.stringify({
              staker_balance: { decimal: '40022.60037667294' },
              delegations_balance: { decimal: '560306.39962332706' },
              balance: { decimal: '600329.00000000000' },
              cost_per_block: { decimal: '0' },
              margin_ratio_per_thousand: '0.0%',
              decommission_destination: coldAddr,
              decommissioned: false,
            })
          );
          return;
        }
        if (req.url === `/api/v2/pool/${poolDualAddr}`) {
          res.end(
            JSON.stringify({
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40125.50000012345' },
              balance: { decimal: '40125.50000012345' },
              cost_per_block: { decimal: '0' },
              margin_ratio_per_thousand: '0.0%',
              decommission_destination: coldAddr,
              decommissioned: false,
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });

      const probedV2 = await probeMainnetPoolAndDelegationIndexer(pool2Addr, null, {
        baseUrl: mockApiV2.url,
      });
      assert.equal(probedV2.pledgeAtoms, 4_002_260_037_667_294n, 'Must preserve exact 11-dec staker_balance atoms');
      assert.equal(probedV2.initialPledgeAtoms, null, 'api-server v2 without separate pledge field must keep initialPledgeAtoms null');
      const probedDual = await probeMainnetPoolAndDelegationIndexer(poolDualAddr, null, {
        baseUrl: mockApiV2.url,
      });
      assert.equal(probedDual.initialPledgeAtoms, 4_000_000_000_000_000n, 'Distinct pledge + staker_balance must populate initialPledgeAtoms');
      assert.equal(probedDual.pledgeAtoms, 4_012_550_000_012_345n, 'Must preserve full 11-dec staker_balance atoms');

      let rpcStakerDecimal = '40022.60037667294';
      const mockWallet = await startMockRpcServer(async (method) => {
        if (method === 'wallet_sync') return { result: null };
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') return { result: { coins: { decimal: '100' }, locked_coins: { decimal: '0' } } };
        if (method === 'staking_list_pools') {
          // Exact Core v1.5.2 schema: NO staker_balance field; p.pledge IS current compounded staker balance!
          return {
            result: [
              {
                pool_id: pool2Addr,
                pledge: { decimal: rpcStakerDecimal },
                balance: { decimal: '600329.00000000000' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr,
              },
              {
                pool_id: poolDualAddr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40125.50000012345' },
                balance: { decimal: '40125.50000012345' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr,
              },
            ],
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: [{ pool_id: pool2Addr, delegation_id: delg2Addr, balance: { decimal: '560306.39962332706' } }],
          };
        }
        if (method === 'staking_list_created_block_ids_paginated') {
          return {
            result: {
              blocks: [
                { id: '11'.repeat(32), height: 760_790, pool_id: pool2Addr },
                { id: '22'.repeat(32), height: 760_780, pool_id: pool2Addr },
                { id: '33'.repeat(32), height: 760_770, pool_id: pool2Addr },
              ],
            },
          };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 760_800, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      // Pre-seed persisted mainnet-pools.json with pool2 at 40,000 ML pledge (cold cache startup sync!)
      fs.mkdirSync(path.join(suiteDir, 'user-data'), { recursive: true });
      fs.writeFileSync(
        path.join(suiteDir, 'user-data', 'mainnet-pools.json'),
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2026-12-28T04:15:13.050Z',
          pools: [
            {
              id: 'pool-2-s2',
              poolAddress: pool2Addr,
              label: 'Pool #02',
              state: 'STAKING_ACTIVE',
              pledgeMl: 40_000,
              compoundedPledgeRewardsMl: 0,
              externalDelegatedMl: 0,
              totalStakeMl: 599_990,
              effectiveBalanceMl: 560_738.92,
              saturationPct: 99.99,
              yieldDilutionPct: 0,
              costPerBlockMl: 0,
              marginRatioPct: 0,
              coldDecommissionAddress: coldAddr,
              selfDelegation: {
                enabled: true,
                delegationId: delg2Addr,
                stakedMl: 559_990,
                pendingRewardsMl: 0,
                totalHarvestedMl: 0,
                lastHarvestAt: null,
              },
              oversaturationThresholdPct: 105,
              holdPolicy: { type: 'days', days: 7 },
              holdRemainingSeconds: null,
              unbondingBlocksRemaining: 0,
              unbondingTotalBlocks: 7200,
              blocksSigned: 0,
              createdAt: '2026-12-28T04:15:13.050Z',
              lastUpdatedAt: '2026-12-28T04:15:13.050Z',
            },
          ],
        }),
        'utf8'
      );

      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      process.env.MINTLAYER_INDEXER_URL = mockApiV2.url;

      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        // Run 5 consecutive sync ticks (cold-cache + warm-cache + fresh block reward from local RPC!)
        for (let i = 0; i < 4; i += 1) {
          const syncRes = await engine.syncLiveMainnetFromWalletRpc(true);
          assert.equal(syncRes.ok, true, syncRes.error);
        }
        const p2 = engine.getState().pools.find((p) => p.poolAddress === pool2Addr);
        assert.ok(p2);
        assert.equal(p2.pledgeMl, 40_000, 'Core v1.5.2 p.pledge MUST NOT overwrite existing.pledgeMl upward');
        assert.equal(p2.compoundedPledgeRewardsMl, 22.600376, 'Compounded pledge rewards must equal staker_balance - 40,000 with 0 drift');
        // Continuous yieldDilutionPct (600,329 vs 599,990.8 = 0.06%, NOT 6.59% step cliff!)
        assert.ok(
          p2.yieldDilutionPct > 0 && p2.yieldDilutionPct < 0.2,
          `Expected continuous ~0.06% oversaturation dilution, got ${p2.yieldDilutionPct}%`
        );

        // Now local RPC advances by +7.533458 ML while external indexer cache is STILL stale for 120s!
        rpcStakerDecimal = '40030.13383467294';
        const syncAfterBlock = await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(syncAfterBlock.ok, true, syncAfterBlock.error);
        const p2After = engine.getState().pools.find((p) => p.poolAddress === pool2Addr);
        assert.ok(p2After);
        assert.equal(p2After.pledgeMl, 40_000, 'pledgeMl must remain 40,000 after new block');
        assert.equal(
          p2After.compoundedPledgeRewardsMl,
          30.133834,
          'Live local RPC staker balance must beat stale 120s indexer cache'
        );

        // Dual-field pool discovered cold must still separate 40,000 initial pledge vs 125.5 compounded
        const pDual = engine.getState().pools.find((p) => p.poolAddress === poolDualAddr);
        assert.ok(pDual);
        assert.equal(pDual.pledgeMl, 40_000);
        assert.equal(pDual.initialPledgeMl, 40_000);
        assert.equal(pDual.compoundedPledgeRewardsMl, 125.5);
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
        await mockApiV2.close();
      }

      console.log('  [PASS] Suite 2: Core v1.5.2 pledge preservation, live RPC priority & 11-dec atom precision');
    }

    // -------------------------------------------------------------------------
    // SUITE 3: Safe One-Time Repair of Corrupted mainnet-pools.json from rewards.jsonl
    //          (strict unit === 'ML' filter, simML immunity, label ambiguity fail-closed, idempotency)
    // -------------------------------------------------------------------------
    {
      const suiteDir = path.join(tempRoot, 'suite3');
      const userDataDir = path.join(suiteDir, 'user-data');
      const ledgerDir = path.join(userDataDir, 'ledger');
      fs.mkdirSync(ledgerDir, { recursive: true });
      process.env.ML_POOLOPS_DATA_ROOT = suiteDir;
      process.env.ML_POOLOPS_USER_DATA_DIR = userDataDir;
      delete process.env.MINTLAYER_NODE_RPC_URL;
      delete process.env.MINTLAYER_WALLET_RPC_URL;
      delete process.env.MINTLAYER_INDEXER_URL;

      const coldAddr = makeMainnetAddr('mtc', 0x31);
      const pool1Addr = makeMainnetAddr('mpool', 0x31);
      const pool2Addr = makeMainnetAddr('mpool', 0x32);
      const pool6Addr = makeMainnetAddr('mpool', 0x36);
      const pool12Addr = makeMainnetAddr('mpool', 0x3c);
      const poolAmbAddr = makeMainnetAddr('mpool', 0x3f);

      const ledgerLines = [
        // Legacy simML rows MUST be strictly ignored!
        JSON.stringify({
          id: 'sim-1',
          timestamp: '2026-11-23T00:14:55.473Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #01',
          mlAmount: 50150,
          unit: 'simML',
          usdPriceAtEvent: 0.085,
          usdValueAtEvent: 4262.75,
          feeMl: 25,
          destinationAddress: 'mtc1q_simulation_demo_cold_0000000000',
          txHash: 'a'.repeat(64),
          blockHeight: 418920,
          notes: 'Legacy simML row',
        }),
        JSON.stringify({
          id: 'sim-2',
          timestamp: '2026-12-28T04:15:13.500Z', // Deliberately right next to Pool #02 createdAt!
          eventType: 'pool_creation',
          poolLabel: 'Pool #02',
          mlAmount: 45100,
          unit: 'simML',
          usdPriceAtEvent: 0.085,
          usdValueAtEvent: 3833.5,
          feeMl: 25,
          destinationAddress: coldAddr,
          txHash: 'b'.repeat(64),
          blockHeight: 760481,
          notes: 'Adversarial simML row with matching coldAddr & timestamp',
        }),
        // Real ML pool_creation rows
        JSON.stringify({
          id: 'ml-1',
          timestamp: '2026-12-15T02:23:46.699Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #01',
          mlAmount: 40000,
          unit: 'ML',
          usdPriceAtEvent: 0.0019,
          usdValueAtEvent: 76.92,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: '1'.repeat(64),
          blockHeight: 751143,
          notes: 'Live Mainnet CreateStakePool broadcast',
        }),
        JSON.stringify({
          id: 'ml-2',
          timestamp: '2026-12-28T04:15:14.057Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #02',
          mlAmount: 40000,
          unit: 'ML',
          usdPriceAtEvent: 0.0019,
          usdValueAtEvent: 77.96,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: '2'.repeat(64),
          blockHeight: 760481,
          notes: 'Live Mainnet CreateStakePool broadcast',
        }),
        JSON.stringify({
          id: 'ml-6',
          timestamp: '2026-12-28T11:45:35.672Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #06',
          mlAmount: 40000,
          unit: 'ML',
          usdPriceAtEvent: 0.002,
          usdValueAtEvent: 78.24,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: '6'.repeat(64),
          blockHeight: 760711,
          notes: 'Live Mainnet CreateStakePool broadcast',
        }),
        JSON.stringify({
          id: 'ml-12',
          timestamp: '2026-12-28T12:10:38.210Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #12',
          mlAmount: 40000,
          unit: 'ML',
          usdPriceAtEvent: 0.002,
          usdValueAtEvent: 78.24,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: 'c'.repeat(64),
          blockHeight: 760724,
          notes: 'Live Mainnet CreateStakePool broadcast',
        }),
        // Ambiguous Pool #99 with conflicting creation events at exact same timestamp
        JSON.stringify({
          id: 'ml-99a',
          timestamp: '2026-12-28T12:20:00.000Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #99',
          mlAmount: 40000,
          unit: 'ML',
          usdPriceAtEvent: 0.002,
          usdValueAtEvent: 80,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: 'd'.repeat(64),
          blockHeight: 760730,
          notes: 'Conflict A',
        }),
        JSON.stringify({
          id: 'ml-99b',
          timestamp: '2026-12-28T12:20:00.000Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #99',
          mlAmount: 41000,
          unit: 'ML',
          usdPriceAtEvent: 0.002,
          usdValueAtEvent: 82,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: 'e'.repeat(64),
          blockHeight: 760730,
          notes: 'Conflict B',
        }),
      ];
      fs.writeFileSync(path.join(ledgerDir, 'rewards.jsonl'), ledgerLines.join('\n') + '\n', 'utf8');

      // Direct unit check on findInitialPledgeAtomsFromLedger with raw simML events passed in memory
      const adversarialEvents = [
        {
          id: 'sim-direct',
          timestamp: '2026-12-28T04:15:13.050Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #02',
          mlAmount: 45100,
          unit: 'simML',
          usdPriceAtEvent: 0.085,
          usdValueAtEvent: 3833.5,
          feeMl: 25,
          destinationAddress: coldAddr,
          txHash: '0'.repeat(64),
          blockHeight: 760481,
          notes: 'Direct simML injection',
        } as unknown as TaxLedgerEvent,
      ];
      assert.equal(
        findInitialPledgeAtomsFromLedger(
          { label: 'Pool #02', coldDecommissionAddress: coldAddr, createdAt: '2026-12-28T04:15:13.050Z' },
          adversarialEvents
        ),
        null,
        'findInitialPledgeAtomsFromLedger must strictly reject unit !== ML'
      );

      // Corrupted persisted mainnet-pools.json matching exact v1.7.6 bug state
      const corruptedPools: StakingPool[] = [
        {
          id: 'pool-1-corrupt',
          poolAddress: pool1Addr,
          label: 'Pool #01',
          state: 'UNBONDING_LOCK',
          pledgeMl: 40000,
          compoundedPledgeRewardsMl: 225.488344,
          externalDelegatedMl: 0,
          totalStakeMl: 40225.48,
          effectiveBalanceMl: 37418.65,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          costPerBlockMl: 5,
          marginRatioPct: 5,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: false,
            delegationId: null,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalHarvestedMl: 0.511654,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 2924,
          unbondingTotalBlocks: 7200,
          blocksSigned: 2,
          createdAt: '2026-12-15T02:23:45.676Z',
          lastUpdatedAt: '2026-12-23T01:20:39.506Z',
        },
        {
          id: 'pool-2-corrupt',
          poolAddress: pool2Addr,
          label: 'Pool #02',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40015.066916,
          compoundedPledgeRewardsMl: 7.53346,
          externalDelegatedMl: 0,
          totalStakeMl: 600328.99,
          effectiveBalanceMl: 560741.25,
          saturationPct: 100.05,
          yieldDilutionPct: 6.59,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: true,
            delegationId: makeMainnetAddr('mdelg', 0x32),
            stakedMl: 559990,
            pendingRewardsMl: 316.399623,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 3,
          createdAt: '2026-12-28T04:15:13.050Z',
          lastUpdatedAt: '2026-12-28T04:15:13.050Z',
        },
        {
          id: 'pool-6-corrupt',
          poolAddress: pool6Addr,
          label: 'Pool #06',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40007.533452,
          compoundedPledgeRewardsMl: 0.000005,
          externalDelegatedMl: 0,
          totalStakeMl: 600102.99,
          effectiveBalanceMl: 560740.19,
          saturationPct: 100.01,
          yieldDilutionPct: 6.56,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: true,
            delegationId: makeMainnetAddr('mdelg', 0x36),
            stakedMl: 559990,
            pendingRewardsMl: 105.466541,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 1,
          createdAt: '2026-12-28T11:45:34.612Z',
          lastUpdatedAt: '2026-12-28T11:45:34.612Z',
        },
        {
          id: 'pool-12-corrupt',
          poolAddress: pool12Addr,
          label: 'Pool #12',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40008.626235,
          compoundedPledgeRewardsMl: 8.626244,
          externalDelegatedMl: 0,
          totalStakeMl: 524208.64,
          effectiveBalanceMl: 489892.57,
          saturationPct: 87.36,
          yieldDilutionPct: 0,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: true,
            delegationId: makeMainnetAddr('mdelg', 0x3c),
            stakedMl: 483982.641,
            pendingRewardsMl: 208.74752,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 2,
          createdAt: '2026-12-28T12:10:37.143Z',
          lastUpdatedAt: '2026-12-28T12:10:37.143Z',
        },
        {
          id: 'pool-99-ambiguous',
          poolAddress: poolAmbAddr,
          label: 'Pool #99',
          state: 'STAKING_ACTIVE',
          pledgeMl: 42000,
          compoundedPledgeRewardsMl: 10,
          externalDelegatedMl: 0,
          totalStakeMl: 42010,
          effectiveBalanceMl: 40000,
          saturationPct: 7,
          yieldDilutionPct: 0,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: false,
            delegationId: null,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 0,
          createdAt: '2026-12-28T12:20:00.000Z',
          lastUpdatedAt: '2026-12-28T12:20:00.000Z',
        },
      ];
      fs.writeFileSync(
        path.join(userDataDir, 'mainnet-pools.json'),
        JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-29T00:00:00.000Z', pools: corruptedPools }),
        'utf8'
      );

      // Boot OrchestratorEngine -> safe one-time hydration repair runs automatically!
      const engine1 = new OrchestratorEngine();
      try {
        const pools1 = engine1.getState().pools;
        const p1 = pools1.find((p) => p.id === 'pool-1-corrupt')!;
        const p2 = pools1.find((p) => p.id === 'pool-2-corrupt')!;
        const p6 = pools1.find((p) => p.id === 'pool-6-corrupt')!;
        const p12 = pools1.find((p) => p.id === 'pool-12-corrupt')!;
        const p99 = pools1.find((p) => p.id === 'pool-99-ambiguous')!;

        assert.equal(p1.pledgeMl, 40000);
        assert.equal(p1.initialPledgeMl, 40000);
        assert.equal(p1.compoundedPledgeRewardsMl, 225.488344);

        assert.equal(p2.pledgeMl, 40000, 'Pool #02 pledgeMl must be restored to 40,000 ML (ignoring simML 45,100)');
        assert.equal(p2.initialPledgeMl, 40000);
        assert.equal(p2.compoundedPledgeRewardsMl, 22.600376, 'Pool #02 swallowed rewards must transfer back to compoundedPledgeRewardsMl');
        assert.equal(p2.yieldDilutionPct, 0.06, 'Pool #02 cliff dilution (6.59%) must update to continuous 0.06%');

        assert.equal(p6.pledgeMl, 40000);
        assert.equal(p6.initialPledgeMl, 40000);
        assert.equal(p6.compoundedPledgeRewardsMl, 7.533457);
        assert.equal(p6.yieldDilutionPct, 0.02, 'Pool #06 cliff dilution (6.56%) must update to continuous 0.02%');

        assert.equal(p12.pledgeMl, 40000);
        assert.equal(p12.initialPledgeMl, 40000);
        assert.equal(p12.compoundedPledgeRewardsMl, 17.252479);

        // Ambiguous Pool #99 must fail closed and stay untouched
        assert.equal(p99.pledgeMl, 42000);
        assert.equal(p99.initialPledgeMl, undefined);
      } finally {
        engine1.dispose();
      }

      // Second boot must be 100% idempotent
      const engine2 = new OrchestratorEngine();
      try {
        const p2Again = engine2.getState().pools.find((p) => p.id === 'pool-2-corrupt')!;
        assert.equal(p2Again.pledgeMl, 40000);
        assert.equal(p2Again.initialPledgeMl, 40000);
        assert.equal(p2Again.compoundedPledgeRewardsMl, 22.600376);
        const noopRepair = repairCorruptedInitialPledgesFromLedger(
          [structuredClone(p2Again)],
          []
        );
        assert.equal(noopRepair.repairedCount, 0);
        assert.equal(noopRepair.stampedCount, 0);
      } finally {
        engine2.dispose();
      }

      console.log('  [PASS] Suite 3: Safe one-time ledger repair (ML-only, simML-immune, fail-closed & idempotent)');
    }

    // -------------------------------------------------------------------------
    // SUITE 4: Desktop UI — blocksSigned on cards, collapsed Stake parity,
    //          continuous yieldDilutionPct & non-colliding 99.99% vs 100.01% saturation
    // -------------------------------------------------------------------------
    {
      const suiteDir = path.join(tempRoot, 'suite4');
      process.env.ML_POOLOPS_DATA_ROOT = suiteDir;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(suiteDir, 'user-data');

      const coldAddr = makeMainnetAddr('mtc', 0x41);
      const engine = new OrchestratorEngine();
      let st: OrchestratorState;
      try {
        st = structuredClone(engine.getState());
      } finally {
        engine.dispose();
      }
      st.pools = [
        {
          id: 'ui-p5',
          poolAddress: makeMainnetAddr('mpool', 0x45),
          label: 'Pool #05',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40_000,
          initialPledgeMl: 40_000,
          compoundedPledgeRewardsMl: 0,
          externalDelegatedMl: 0,
          totalStakeMl: 599_990,
          effectiveBalanceMl: 560_738.92,
          saturationPct: 99.99,
          yieldDilutionPct: 0,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: true,
            delegationId: makeMainnetAddr('mdelg', 0x45),
            stakedMl: 559_990,
            pendingRewardsMl: 0,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 0,
          createdAt: '2026-12-28T11:33:07.567Z',
          lastUpdatedAt: '2026-12-28T11:33:07.567Z',
        },
        {
          id: 'ui-p6',
          poolAddress: makeMainnetAddr('mpool', 0x46),
          label: 'Pool #06',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40_000,
          initialPledgeMl: 40_000,
          compoundedPledgeRewardsMl: 7.533458,
          externalDelegatedMl: 0,
          totalStakeMl: 600_102.99,
          effectiveBalanceMl: 560_740.19,
          saturationPct: 100.01,
          yieldDilutionPct: 0.02,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: true,
            delegationId: makeMainnetAddr('mdelg', 0x46),
            stakedMl: 559_990,
            pendingRewardsMl: 105.466541,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 1,
          createdAt: '2026-12-28T11:45:34.612Z',
          lastUpdatedAt: '2026-12-28T11:45:34.612Z',
        },
        {
          id: 'ui-p4',
          poolAddress: makeMainnetAddr('mpool', 0x44),
          label: 'Pool #04',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40_000,
          initialPledgeMl: 40_000,
          compoundedPledgeRewardsMl: 45.231887,
          externalDelegatedMl: 1_500,
          totalStakeMl: 602_168.46,
          effectiveBalanceMl: 560_742.83,
          saturationPct: 100.36,
          yieldDilutionPct: 0.36,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: true,
            delegationId: makeMainnetAddr('mdelg', 0x44),
            stakedMl: 559_990,
            pendingRewardsMl: 633.235112,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 6,
          createdAt: '2026-12-28T11:31:33.996Z',
          lastUpdatedAt: '2026-12-28T11:31:33.996Z',
        },
      ];

      const expandedHtml = renderCommandCenter(st, false);
      assert.ok(expandedHtml.includes('Blocks signed'), 'Active Staking Pool cards must display Blocks signed');
      assert.ok(expandedHtml.includes('0 blocks'), 'Pool #05 must display 0 blocks');
      assert.ok(expandedHtml.includes('1 block'), 'Pool #06 must display singular 1 block');
      assert.ok(expandedHtml.includes('6 blocks'), 'Pool #04 must display 6 blocks');
      assert.ok(expandedHtml.includes('99.99%'), '99.99% pool must display 99.99% (never round up to 100.0%)');
      assert.ok(expandedHtml.includes('100.01%'), '100.01% pool must display 100.01% (never round down to 100.0%)');
      assert.ok(expandedHtml.includes('-0.02% dilution'), 'Sub-0.1% dilution must render 2 decimals (-0.02% dilution)');
      assert.equal(expandedHtml.includes('-0.0% dilution'), false, 'Must never render -0.0% dilution');
      assert.equal(formatSaturationPct(100.05), '100.05%');

      const ribbonHtml = renderToStaticMarkup(
        React.createElement(TopSummaryRibbon, { state: st, onNavigateTab: () => {} })
      );
      const summary = summarizeActivePoolsCollapsed(st.pools);
      const expectedTotalRounded = Math.round(599_990 + 600_102.99 + 602_168.46); // 1,802,261
      assert.equal(Math.round(summary.totalStakeMl), expectedTotalRounded);
      assert.ok(
        ribbonHtml.includes('1,802,261 ML'),
        'summarizeActivePoolsCollapsed Stake must equal TopSummaryRibbon Total Staked'
      );

      // Verify Yield & Fee Calculator renders 99.99% sat. (never 100% sat.) at 599,990 ML modeled stake
      const calcState = structuredClone(st);
      calcState.globalConfig.defaultPledgeMl = 40_000;
      calcState.globalConfig.defaultSelfDelegationMl = 169_990; // + 390,000 default external = 599,990 ML (99.9983% of 600k)
      const advancedHtml = renderCommandCenter(calcState, true);
      assert.ok(
        advancedHtml.includes('99.99% sat.'),
        'Yield & Fee Calculator must render 99.99% sat. at 599,990 ML (never 100% sat.)'
      );
      assert.equal(advancedHtml.includes('100% sat.'), false, 'Calculator must not round 99.998% up to 100% sat.');

      console.log('  [PASS] Suite 4: Desktop UI blocksSigned, collapsed Stake parity, saturation & dilution formatting');
    }

    // -------------------------------------------------------------------------
    // SUITE 5: Restart-safe block backfill, stale blocksSigned reset,
    //          Companion exact per-pool counts & decommission SSE payload
    // -------------------------------------------------------------------------
    {
      const suiteDir = path.join(tempRoot, 'suite5');
      const userDataDir = path.join(suiteDir, 'user-data');
      fs.mkdirSync(userDataDir, { recursive: true });
      process.env.ML_POOLOPS_DATA_ROOT = suiteDir;
      process.env.ML_POOLOPS_USER_DATA_DIR = userDataDir;
      delete process.env.MINTLAYER_INDEXER_URL;

      const mainAddr = makeMainnetAddr('mtc', 0x50);
      const coldAddr = makeMainnetAddr('mtc', 0x51);
      const hotAddr = makeMainnetAddr('mtc', 0x52);

      // 1 unbonding Pool #01 + 11 active pools (#02..#12), mirroring user's exact 11-active-pool fleet
      const pool1Addr = makeMainnetAddr('mpool', 0x61); // UNBONDING_LOCK
      const activeAddrs = Array.from({ length: 11 }, (_, idx) => makeMainnetAddr('mpool', 0x62 + idx));
      const pool4Addr = activeAddrs[2]; // Pool #04
      const pool5Addr = activeAddrs[3]; // Pool #05 (stale blocksSigned=4 -> must reset to 0!)
      const pool12Addr = activeAddrs[10]; // Pool #12 (87.36% sat, 1 block in 24h -> must NOT round to 0!)

      const seededPools: StakingPool[] = [
        {
          id: 'p1-unbond',
          poolAddress: pool1Addr,
          label: 'Pool #01',
          state: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          initialPledgeMl: 40_000,
          compoundedPledgeRewardsMl: 225.488344,
          externalDelegatedMl: 0,
          totalStakeMl: 40_225.48,
          effectiveBalanceMl: 37_418.65,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          costPerBlockMl: 5,
          marginRatioPct: 5,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: false,
            delegationId: null,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingStartHeight: 756_819,
          unbondingBlocksRemaining: 2_019,
          unbondingTotalBlocks: 7200,
          blocksSigned: 1,
          createdAt: '2026-12-15T02:23:45.676Z',
          lastUpdatedAt: '2026-12-23T01:20:39.506Z',
        },
        ...activeAddrs.map((addr, idx): StakingPool => {
          const num = idx + 2;
          const isP12 = addr === pool12Addr;
          const selfMl = isP12 ? 483_982.641 : 559_990;
          return {
            id: `p-${num}`,
            poolAddress: addr,
            label: `Pool #${String(num).padStart(2, '0')}`,
            state: 'STAKING_ACTIVE',
            pledgeMl: 40_000,
            initialPledgeMl: 40_000,
            compoundedPledgeRewardsMl: addr === pool4Addr ? 22.6 : 0,
            externalDelegatedMl: 0,
            totalStakeMl: 40_000 + selfMl,
            effectiveBalanceMl: isP12 ? 489_892.57 : 560_738.92,
            saturationPct: isP12 ? 87.36 : 99.99,
            yieldDilutionPct: 0,
            costPerBlockMl: 0,
            marginRatioPct: 0,
            coldDecommissionAddress: coldAddr,
            selfDelegation: {
              enabled: true,
              delegationId: makeMainnetAddr('mdelg', 0x62 + idx),
              stakedMl: selfMl,
              pendingRewardsMl: 0,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
            oversaturationThresholdPct: 105,
            holdPolicy: { type: 'days', days: 7 },
            holdRemainingSeconds: null,
            unbondingBlocksRemaining: 0,
            unbondingTotalBlocks: 7200,
            // Seed Pool #05 with stale blocksSigned=4 to verify authoritative reset to 0!
            blocksSigned: addr === pool5Addr ? 4 : 0,
            createdAt: '2026-12-28T11:30:00.000Z',
            lastUpdatedAt: '2026-12-28T11:30:00.000Z',
          };
        }),
      ];
      fs.writeFileSync(
        path.join(userDataDir, 'mainnet-pools.json'),
        JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-29T00:00:00.000Z', pools: seededPools }),
        'utf8'
      );

      let malformedBlocksPage = false;
      const tipHeight = 762_000;
      const mockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_sync') return { result: null };
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s5', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') return { result: { coins: { decimal: '100' }, locked_coins: { decimal: '0' } } };
        if (method === 'staking_list_pools') {
          return {
            result: activeAddrs.map((addr) => {
              const isP12 = addr === pool12Addr;
              const selfMl = isP12 ? 483_982.641 : 559_990;
              const stakerStr = addr === pool4Addr ? '40022.60037667294' : '40000';
              return {
                pool_id: addr,
                pledge: { decimal: stakerStr },
                balance: { decimal: String(Number(stakerStr) + selfMl) },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr,
              };
            }),
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: activeAddrs.map((addr, idx) => ({
              pool_id: addr,
              delegation_id: makeMainnetAddr('mdelg', 0x62 + idx),
              balance: { decimal: addr === pool12Addr ? '483982.641' : '559990' },
            })),
          };
        }
        if (method === 'staking_list_created_block_ids_paginated') {
          const p = (params ?? {}) as { cursor?: { id?: string; height?: number } };
          if (malformedBlocksPage) {
            if (!p.cursor) {
              return {
                result: {
                  blocks: [{ id: 'f1'.repeat(32), height: 761_990, pool_id: pool12Addr }],
                  next_cursor: { id: 'f1'.repeat(32), height: 761_990 },
                },
              };
            }
            return { result: { bad_page: true } };
          }
          // Tip = 762,000 -> 24h cutoff = 761,280 (720 blks), 7d = 756,960 (5,040 blks), 30d = 740,400 (21,600 blks)
          return {
            result: {
              blocks: [
                { id: 'a1'.repeat(32), height: 761_990, pool_id: pool12Addr }, // 24h, 7d, 30d
                { id: 'a2'.repeat(32), height: 761_900, pool_id: pool4Addr }, // 24h, 7d, 30d
                { id: 'a3'.repeat(32), height: 760_500, pool_id: pool4Addr }, // 7d, 30d (outside 24h)
                { id: 'a4'.repeat(32), height: 755_000, pool_id: pool1Addr }, // 30d only (outside 7d)
              ],
            },
          };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return {
            result: {
              best_block_height: tipHeight,
              best_block_timestamp: Math.floor(Date.now() / 1000),
              is_initial_block_download: false,
            },
          };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

      const engine = new OrchestratorEngine();
      const comp = new PoolOpsCompanionService(engine, 49123);
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        const syncRes = await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(syncRes.ok, true, syncRes.error);

        const st = engine.getState();
        assert.equal(st.dashboardTelemetry.fleetYield.windowSource, 'onchain_history');
        assert.equal(st.dashboardTelemetry.fleetYield.blocks24h, 2, 'Restart backfill must report 2 fleet blocks in 24h (not 0)');
        assert.equal(st.dashboardTelemetry.fleetYield.blocks7d, 3, 'Restart backfill must report 3 fleet blocks in 7d');
        assert.equal(st.dashboardTelemetry.fleetYield.blocks30d, 4, 'Restart backfill must report 4 fleet blocks in 30d');

        // Stale blocksSigned=4 on Pool #05 must be reset cleanly to 0
        assert.equal(st.pools.find((p) => p.poolAddress === pool5Addr)?.blocksSigned, 0, 'Stale blocksSigned on Pool #05 must reset to 0');
        assert.equal(st.pools.find((p) => p.poolAddress === pool12Addr)?.blocksSigned, 1);
        assert.equal(st.pools.find((p) => p.poolAddress === pool4Addr)?.blocksSigned, 2);
        assert.equal(st.pools.find((p) => p.poolAddress === pool1Addr)?.blocksSigned, 1);

        // Companion /health and /pools payloads must report exact per-pool counts with ZERO rounding-to-zero trap!
        const health = comp.buildHealthPayload() as {
          staking: {
            blocks_produced_24h: number;
            blocks_produced_7d: number;
            blocks_produced_30d: number;
            last_block_produced_height: number;
          };
        };
        assert.equal(health.staking.blocks_produced_24h, 2);
        assert.equal(health.staking.blocks_produced_7d, 3);
        assert.equal(health.staking.blocks_produced_30d, 4);
        assert.equal(health.staking.last_block_produced_height, 761_990);

        const poolsPayload = comp.buildPoolsPayload() as {
          pools: Array<{
            pool_id: string;
            blocks_produced_24h: number;
            blocks_produced_7d: number;
            blocks_produced_30d: number;
            blocks_signed_total: number;
            rewards_earned_24h_ml: number;
          }>;
        };
        const cP12 = poolsPayload.pools.find((p) => p.pool_id === pool12Addr)!;
        const cP4 = poolsPayload.pools.find((p) => p.pool_id === pool4Addr)!;
        const cP5 = poolsPayload.pools.find((p) => p.pool_id === pool5Addr)!;
        const cP1 = poolsPayload.pools.find((p) => p.pool_id === pool1Addr)!;

        assert.equal(cP12.blocks_produced_24h, 1, 'Pool #12 (87.36% sat) must report actual 1 block in 24h (not rounded to 0)');
        assert.equal(cP12.blocks_produced_7d, 1);
        assert.equal(cP12.blocks_signed_total, 1);
        assert.ok(cP12.rewards_earned_24h_ml > 50, `Pool #12 realized 24h reward must reflect 1 block, got ${cP12.rewards_earned_24h_ml}`);

        assert.equal(cP4.blocks_produced_24h, 1);
        assert.equal(cP4.blocks_produced_7d, 2);
        assert.equal(cP4.blocks_signed_total, 2);
        assert.ok(cP4.rewards_earned_24h_ml > 50);

        assert.equal(cP5.blocks_produced_24h, 0);
        assert.equal(cP5.blocks_produced_7d, 0);
        assert.equal(cP5.blocks_signed_total, 0);
        assert.equal(cP5.rewards_earned_24h_ml, 0);

        assert.equal(cP1.blocks_produced_24h, 0);
        assert.equal(cP1.blocks_produced_7d, 0);
        assert.equal(cP1.blocks_produced_30d, 1);
        assert.equal(cP1.blocks_signed_total, 1);

        const sumPerPool24h = poolsPayload.pools.reduce((s, p) => s + p.blocks_produced_24h, 0);
        assert.equal(
          sumPerPool24h,
          health.staking.blocks_produced_24h,
          'Sum of per-pool blocks_produced_24h must exactly equal fleet blocks_produced_24h'
        );

        // Fail-closed check: malformed page 2 must preserve existing blocksSigned and windowed counts
        malformedBlocksPage = true;
        await engine.syncLiveMainnetFromWalletRpc(true);
        const stAfterFail = engine.getState();
        assert.equal(stAfterFail.pools.find((p) => p.poolAddress === pool12Addr)?.blocksSigned, 1);
        assert.equal(stAfterFail.pools.find((p) => p.poolAddress === pool4Addr)?.blocksSigned, 2);
        assert.equal(stAfterFail.dashboardTelemetry.fleetYield.blocks24h, 2);

        // Companion SSE pool_decommissioned alert must include pledgeMl + compoundedPledgeRewardsMl!
        const compAny = comp as unknown as {
          diffOrchestratorState: () => void;
          eventRing: Array<{ event_type: string; pool_id: string; amount_ml: number; previous_value: number | null }>;
        };
        compAny.diffOrchestratorState();
        const p4Live = engine.getState().pools.find((p) => p.poolAddress === pool4Addr)!;
        const expectedDecommMl = atomsToMlNumberFloor(
          mlToAtomsFloor(p4Live.pledgeMl) + mlToAtomsFloor(p4Live.compoundedPledgeRewardsMl),
          6
        );
        assert.ok(expectedDecommMl > 40_020, `Expected compounded staker balance > 40,020 ML, got ${expectedDecommMl}`);
        p4Live.state = 'DECOMMISSIONING';
        compAny.diffOrchestratorState();
        const decommEv = compAny.eventRing.find(
          (e) => e.event_type === 'pool_decommissioned' && e.pool_id === pool4Addr
        );
        assert.ok(decommEv, 'Expected pool_decommissioned SSE event');
        assert.equal(
          decommEv.amount_ml,
          expectedDecommMl,
          'Companion decommission SSE amount_ml must equal pledgeMl + compoundedPledgeRewardsMl'
        );
        assert.equal(
          decommEv.previous_value,
          expectedDecommMl,
          'Companion decommission SSE previous_value must equal pledgeMl + compoundedPledgeRewardsMl'
        );
      } finally {
        comp.dispose();
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }

      console.log('  [PASS] Suite 5: Restart block backfill, stale reset, Companion per-pool counts & decomm SSE');
    }

    // -------------------------------------------------------------------------
    // SUITE 6: Deep Adversarial Regressions (v1.5.1 sole-pool theft, IBD height guard,
    //          {timestamp} serde & heightless clear, operatorOwnRatio pendingRewardsMl,
    //          heterogeneous cold-discovery fail-closed, exact last_block_produced_height,
    //          stale indexer totalStake dip, formatDilutionPct & full 12-pool +159.362178 ML repair)
    // -------------------------------------------------------------------------
    {
      // 6a. formatDilutionPct edge cases
      assert.equal(formatDilutionPct(0), null);
      assert.equal(formatDilutionPct(-1), null);
      assert.equal(formatDilutionPct(Number.NaN), null);
      assert.equal(formatDilutionPct(0.004), '0.01%');
      assert.equal(formatDilutionPct(0.02), '0.02%');
      assert.equal(formatDilutionPct(0.09), '0.09%');
      assert.equal(formatDilutionPct(0.1), '0.1%');
      assert.equal(formatDilutionPct(0.36), '0.4%');
      assert.equal(formatDilutionPct(6.59), '6.6%');

      // 6b. Heterogeneous cold-discovery fail-closed vs homogeneous fleet match
      const coldAddr = makeMainnetAddr('mtc', 0x71);
      const heteroLedger: TaxLedgerEvent[] = [
        {
          id: 'h-1',
          timestamp: '2026-12-20T01:00:00.000Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #01',
          mlAmount: 40_000,
          unit: 'ML',
          usdPriceAtEvent: 0.002,
          usdValueAtEvent: 80,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: '1'.repeat(64),
          blockHeight: 755_000,
          notes: '40k pool',
        },
        {
          id: 'h-2',
          timestamp: '2026-12-20T02:00:00.000Z',
          eventType: 'pool_creation',
          poolLabel: 'Pool #02',
          mlAmount: 50_000,
          unit: 'ML',
          usdPriceAtEvent: 0.002,
          usdValueAtEvent: 100,
          feeMl: 0,
          destinationAddress: coldAddr,
          txHash: '2'.repeat(64),
          blockHeight: 755_030,
          notes: '50k pool',
        },
      ];
      // Cold-discovered 50k pool assigned synthetic label 'Pool #01' days later MUST fail closed!
      assert.equal(
        findInitialPledgeAtomsFromLedger(
          { label: 'Pool #01', coldDecommissionAddress: coldAddr, createdAt: '2026-12-29T00:00:00.000Z' },
          heteroLedger,
          mlToAtomsFloor(50_015),
          []
        ),
        null,
        'Heterogeneous cold-discovery without timestamp correlation must fail closed (never fabricate +10k ML rewards)'
      );
      // Persisted pool WITH matching createdAt within +-10m STILL resolves accurately even in heterogeneous fleet!
      assert.equal(
        findInitialPledgeAtomsFromLedger(
          { label: 'Pool #02', coldDecommissionAddress: coldAddr, createdAt: '2026-12-20T02:00:05.000Z' },
          heteroLedger,
          mlToAtomsFloor(50_015),
          []
        ),
        mlToAtomsFloor(50_000),
        'Timestamp-correlated persisted pool must resolve exact 50,000 ML in heterogeneous fleet'
      );
      // Homogeneous cold-discovery (all ML creations = 40,000 ML) safely resolves 40,000 ML
      const homoLedger = heteroLedger.map((ev) => ({ ...ev, mlAmount: 40_000 }));
      assert.equal(
        findInitialPledgeAtomsFromLedger(
          { label: 'Pool #01', coldDecommissionAddress: coldAddr, createdAt: '2026-12-29T00:00:00.000Z' },
          homoLedger,
          mlToAtomsFloor(40_015),
          []
        ),
        mlToAtomsFloor(40_000),
        'Homogeneous fleet cold-discovery must resolve unambiguous 40,000 ML pledge'
      );

      // 6c. Full 12-pool realistic live fleet restoration (+159.362178 ML exact recovery)
      {
        const s6cDir = path.join(tempRoot, 'suite6c');
        const ud6c = path.join(s6cDir, 'user-data');
        const led6c = path.join(ud6c, 'ledger');
        fs.mkdirSync(led6c, { recursive: true });
        process.env.ML_POOLOPS_DATA_ROOT = s6cDir;
        process.env.ML_POOLOPS_USER_DATA_DIR = ud6c;
        delete process.env.MINTLAYER_NODE_RPC_URL;
        delete process.env.MINTLAYER_WALLET_RPC_URL;
        delete process.env.MINTLAYER_INDEXER_URL;

        const fleetSpecs: Array<{
          num: number;
          state: StakingPool['state'];
          pledge: number;
          comp: number;
          selfStaked: number;
          pend: number;
          harv: number;
          blocks: number;
          dil: number;
          created: string;
          ledgerTs: string;
        }> = [
          { num: 1, state: 'UNBONDING_LOCK', pledge: 40000, comp: 225.488344, selfStaked: 0, pend: 0, harv: 0.511654, blocks: 2, dil: 0, created: '2026-12-15T02:23:45.676Z', ledgerTs: '2026-12-15T02:23:46.699Z' },
          { num: 2, state: 'STAKING_ACTIVE', pledge: 40015.066916, comp: 7.53346, selfStaked: 559990, pend: 316.399623, harv: 0, blocks: 3, dil: 6.59, created: '2026-12-28T04:15:13.050Z', ledgerTs: '2026-12-28T04:15:14.057Z' },
          { num: 3, state: 'STAKING_ACTIVE', pledge: 40022.621636, comp: 0.000006, selfStaked: 559990, pend: 316.697356, harv: 0, blocks: 3, dil: 6.59, created: '2026-12-28T11:27:33.559Z', ledgerTs: '2026-12-28T11:27:34.580Z' },
          { num: 4, state: 'STAKING_ACTIVE', pledge: 40045.231887, comp: 0, selfStaked: 559990, pend: 633.235112, harv: 0, blocks: 6, dil: 6.65, created: '2026-12-28T11:31:33.996Z', ledgerTs: '2026-12-28T11:31:35.004Z' },
          { num: 5, state: 'STAKING_ACTIVE', pledge: 40000, comp: 0, selfStaked: 559990, pend: 0, harv: 0, blocks: 0, dil: 0, created: '2026-12-28T11:33:07.567Z', ledgerTs: '2026-12-28T11:33:08.618Z' },
          { num: 6, state: 'STAKING_ACTIVE', pledge: 40007.533452, comp: 7.533464, selfStaked: 559990, pend: 210.933082, harv: 0, blocks: 2, dil: 6.58, created: '2026-12-28T11:45:34.612Z', ledgerTs: '2026-12-28T11:45:35.672Z' },
          { num: 7, state: 'STAKING_ACTIVE', pledge: 40015.066916, comp: 0, selfStaked: 559990, pend: 210.933082, harv: 0, blocks: 2, dil: 6.58, created: '2026-12-28T11:46:37.916Z', ledgerTs: '2026-12-28T11:46:38.965Z' },
          { num: 8, state: 'STAKING_ACTIVE', pledge: 40015.066916, comp: 0, selfStaked: 559990, pend: 210.933082, harv: 0, blocks: 2, dil: 6.58, created: '2026-12-28T11:55:04.518Z', ledgerTs: '2026-12-28T11:55:05.577Z' },
          { num: 9, state: 'STAKING_ACTIVE', pledge: 40007.547852, comp: 0.000006, selfStaked: 559990, pend: 105.66814, harv: 0, blocks: 1, dil: 6.56, created: '2026-12-28T12:03:34.155Z', ledgerTs: '2026-12-28T12:03:35.221Z' },
          { num: 10, state: 'STAKING_ACTIVE', pledge: 40015.066916, comp: 0, selfStaked: 559990, pend: 210.933082, harv: 0, blocks: 2, dil: 6.58, created: '2026-12-28T12:06:04.869Z', ledgerTs: '2026-12-28T12:06:05.925Z' },
          { num: 11, state: 'STAKING_ACTIVE', pledge: 40007.533452, comp: 0.000005, selfStaked: 559990, pend: 105.466541, harv: 0, blocks: 1, dil: 6.56, created: '2026-12-28T12:08:34.308Z', ledgerTs: '2026-12-28T12:08:35.376Z' },
          { num: 12, state: 'STAKING_ACTIVE', pledge: 40008.626235, comp: 8.626244, selfStaked: 483982.641, pend: 208.74752, harv: 0, blocks: 2, dil: 0, created: '2026-12-28T12:10:37.143Z', ledgerTs: '2026-12-28T12:10:38.210Z' },
        ];
        const rows6c = [
          JSON.stringify({ id: 'sim-01', timestamp: '2026-11-23T00:14:55.473Z', eventType: 'pool_creation', poolLabel: 'Pool #01', mlAmount: 50150, unit: 'simML', usdPriceAtEvent: 0.085, usdValueAtEvent: 4262.75, feeMl: 25, destinationAddress: 'mtc1q_simulation_demo_cold_0000000000', txHash: 'a'.repeat(64), blockHeight: 418920, notes: 'simML' }),
          JSON.stringify({ id: 'sim-02', timestamp: '2026-11-23T00:14:55.474Z', eventType: 'pool_creation', poolLabel: 'Pool #02', mlAmount: 45100, unit: 'simML', usdPriceAtEvent: 0.085, usdValueAtEvent: 3833.5, feeMl: 25, destinationAddress: 'mtc1q_simulation_demo_cold_0000000000', txHash: 'b'.repeat(64), blockHeight: 418920, notes: 'simML' }),
          ...fleetSpecs.map((s) =>
            JSON.stringify({
              id: `ml-f-${s.num}`,
              timestamp: s.ledgerTs,
              eventType: 'pool_creation',
              poolLabel: `Pool #${String(s.num).padStart(2, '0')}`,
              mlAmount: 40000,
              unit: 'ML',
              usdPriceAtEvent: 0.002,
              usdValueAtEvent: 80,
              feeMl: 0,
              destinationAddress: coldAddr,
              txHash: String(s.num).padStart(64, '0'),
              blockHeight: 760_700 + s.num,
              notes: 'Live Mainnet CreateStakePool broadcast',
            })
          ),
        ];
        fs.writeFileSync(path.join(led6c, 'rewards.jsonl'), rows6c.join('\n') + '\n', 'utf8');
        const pools6c: StakingPool[] = fleetSpecs.map((s) => ({
          id: `live-p-${s.num}`,
          poolAddress: makeMainnetAddr('mpool', 0x80 + s.num),
          label: `Pool #${String(s.num).padStart(2, '0')}`,
          state: s.state,
          pledgeMl: s.pledge,
          compoundedPledgeRewardsMl: s.comp,
          externalDelegatedMl: 0,
          totalStakeMl: Number((s.pledge + s.comp + s.selfStaked + s.pend).toFixed(2)),
          effectiveBalanceMl: 560_740,
          saturationPct: Number((((s.pledge + s.comp + s.selfStaked + s.pend) / 599_990.8) * 100).toFixed(2)),
          yieldDilutionPct: s.dil,
          costPerBlockMl: s.num === 1 ? 5 : 0,
          marginRatioPct: s.num === 1 ? 5 : 0,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: s.selfStaked > 0,
            delegationId: makeMainnetAddr('mdelg', 0x80 + s.num),
            stakedMl: s.selfStaked,
            pendingRewardsMl: s.pend,
            totalHarvestedMl: s.harv,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingBlocksRemaining: s.state === 'UNBONDING_LOCK' ? 2908 : 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: s.blocks,
          createdAt: s.created,
          lastUpdatedAt: s.created,
        }));
        const earnedBefore6c = pools6c.reduce(
          (acc, p) => acc + p.compoundedPledgeRewardsMl + p.selfDelegation.totalHarvestedMl + p.selfDelegation.pendingRewardsMl,
          0
        );
        fs.writeFileSync(
          path.join(ud6c, 'mainnet-pools.json'),
          JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-29T01:45:53.345Z', pools: pools6c }),
          'utf8'
        );

        const eng6c = new OrchestratorEngine();
        try {
          const st6c = eng6c.getState();
          const earnedAfter6c = st6c.pools.reduce(
            (acc, p) => acc + p.compoundedPledgeRewardsMl + p.selfDelegation.totalHarvestedMl + p.selfDelegation.pendingRewardsMl,
            0
          );
          const recoveredDelta = Number((earnedAfter6c - earnedBefore6c).toFixed(6));
          assert.equal(recoveredDelta, 159.362178, `Expected exact +159.362178 ML recovered, got ${recoveredDelta}`);
          for (const p of st6c.pools) {
            assert.equal(p.pledgeMl, 40_000, `${p.label} must restore pledgeMl to 40,000`);
            assert.equal(p.initialPledgeMl, 40_000, `${p.label} must persist initialPledgeMl = 40,000`);
            assert.ok(p.yieldDilutionPct <= 0.15, `${p.label} dilution must be continuous <= 0.15%, got ${p.yieldDilutionPct}%`);
          }
          // Verify OVERSATURATED_HOLD anomaly uses formatSaturationPct & formatDilutionPct (never 100.0% / 0.0%)
          const p6Live = st6c.pools.find((p) => p.label === 'Pool #06')!;
          p6Live.state = 'OVERSATURATED_HOLD';
          p6Live.saturationPct = 100.01;
          p6Live.yieldDilutionPct = 0.02;
          const recomputed = eng6c.getState();
          // Trigger derived telemetry recomputation via refresh
          (eng6c as unknown as { recomputeDerivedState: () => void }).recomputeDerivedState();
          const oversatAnom = recomputed.dashboardTelemetry.anomalies.find((a) => a.id === `oversat-${p6Live.id}`);
          assert.ok(oversatAnom, 'Expected oversat anomaly for Pool #06');
          assert.ok(oversatAnom.title.includes('100.01%'), `Anomaly title must format 100.01%, got: ${oversatAnom.title}`);
          assert.ok(oversatAnom.detail.includes('0.02%'), `Anomaly detail must format 0.02% dilution, got: ${oversatAnom.detail}`);
        } finally {
          eng6c.dispose();
        }
      }

      // 6d. Core v1.5.1 sole-pool theft prevention, IBD height guard, {timestamp} serde,
      //     heightless clear, operatorOwnRatio pendingRewardsMl, exact last_block_produced_height,
      //     and live local p.balance beating stale 120s indexer cache!
      {
        const s6dDir = path.join(tempRoot, 'suite6d');
        const ud6d = path.join(s6dDir, 'user-data');
        fs.mkdirSync(ud6d, { recursive: true });
        process.env.ML_POOLOPS_DATA_ROOT = s6dDir;
        process.env.ML_POOLOPS_USER_DATA_DIR = ud6d;

        const mainAddr = makeMainnetAddr('mtc', 0x90);
        const coldAddr6d = makeMainnetAddr('mtc', 0x91);
        const hotAddr6d = makeMainnetAddr('mtc', 0x92);
        const poolUnbondAddr = makeMainnetAddr('mpool', 0x91);
        const poolActiveAddr = makeMainnetAddr('mpool', 0x92);
        const delgActiveAddr = makeMainnetAddr('mdelg', 0x92);

        fs.writeFileSync(
          path.join(ud6d, 'mainnet-pools.json'),
          JSON.stringify({
            schemaVersion: 1,
            updatedAt: '2026-12-29T00:00:00.000Z',
            pools: [
              {
                id: 'p1-unbond-6d',
                poolAddress: poolUnbondAddr,
                label: 'Pool #01',
                state: 'UNBONDING_LOCK',
                pledgeMl: 40_000,
                initialPledgeMl: 40_000,
                compoundedPledgeRewardsMl: 200,
                externalDelegatedMl: 0,
                totalStakeMl: 40_200,
                effectiveBalanceMl: 37_400,
                saturationPct: 6.7,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6d,
                selfDelegation: { enabled: false, delegationId: null, stakedMl: 0, pendingRewardsMl: 0, totalHarvestedMl: 0, lastHarvestAt: null },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingStartHeight: 756_000,
                unbondingBlocksRemaining: 1200,
                unbondingTotalBlocks: 7200,
                blocksSigned: 5,
                createdAt: '2026-12-15T00:00:00.000Z',
                lastUpdatedAt: '2026-12-23T00:00:00.000Z',
              },
              {
                id: 'p2-active-6d',
                poolAddress: poolActiveAddr,
                label: 'Pool #02',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_000,
                initialPledgeMl: 40_000,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 10_000,
                totalStakeMl: 599_990,
                effectiveBalanceMl: 560_738,
                saturationPct: 99.99,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6d,
                selfDelegation: { enabled: true, delegationId: delgActiveAddr, stakedMl: 549_990, pendingRewardsMl: 0, totalHarvestedMl: 0, lastHarvestAt: null },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T04:00:00.000Z',
                lastUpdatedAt: '2026-12-28T04:00:00.000Z',
              },
            ],
          }),
          'utf8'
        );

        let scenario:
          | 'v151_sole_with_unbond'
          | 'ibd_partial_height'
          | 'timestamp_object_and_exact_height'
          | 'heightless_clear' = 'v151_sole_with_unbond';
        let rpcStaker = '40000';
        let rpcDelg = '549990';
        let rpcTotalBal = '599990';
        let nodeHeight = 762_000;
        let nodeIbd = false;
        let idxTotalBal = '599990';

        const mockIdx6d = await startLocalHttpServer((req, res) => {
          res.setHeader('Content-Type', 'application/json');
          if (req.url === `/api/v2/pool/${poolActiveAddr}`) {
            res.end(
              JSON.stringify({
                staker_balance: { decimal: '40000' },
                delegations_balance: { decimal: '559990' },
                balance: { decimal: idxTotalBal },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_destination: coldAddr6d,
                decommissioned: false,
              })
            );
            return;
          }
          res.statusCode = 404;
          res.end('{}');
        });

        const mockWallet6d = await startMockRpcServer(async (method) => {
          if (method === 'wallet_sync') return { result: null };
          if (method === 'wallet_info') return { result: { wallet_id: 'w-6d', account_names: ['default'] } };
          if (method === 'staking_status') return { result: 'Staking' };
          if (method === 'address_show') return { result: [{ index: 0, address: hotAddr6d }] };
          if (method === 'account_balance') return { result: { coins: { decimal: '100' }, locked_coins: { decimal: '0' } } };
          if (method === 'staking_list_pools') {
            return {
              result: [
                {
                  pool_id: poolActiveAddr,
                  pledge: { decimal: rpcStaker },
                  balance: { decimal: rpcTotalBal },
                  cost_per_block: { decimal: '0' },
                  margin_ratio_per_thousand: '0.0%',
                  decommission_key: coldAddr6d,
                },
              ],
            };
          }
          if (method === 'delegation_list_ids') {
            return {
              result: [{ pool_id: poolActiveAddr, delegation_id: delgActiveAddr, balance: { decimal: rpcDelg } }],
            };
          }
          if (method === 'staking_list_created_block_ids_paginated') {
            if (scenario === 'v151_sole_with_unbond') {
              return { error: { code: -32601, message: 'Method not found' } };
            }
            if (scenario === 'ibd_partial_height') {
              return {
                result: {
                  blocks: [
                    { id: 'aa'.repeat(32), height: 750_000, pool_id: poolActiveAddr },
                  ],
                },
              };
            }
            if (scenario === 'timestamp_object_and_exact_height') {
              const nowSec = Math.floor(Date.now() / 1000) - 60;
              return {
                result: {
                  blocks: [
                    {
                      id: 'bb'.repeat(32),
                      height: 762_005,
                      pool_id: poolActiveAddr,
                      timestamp: { timestamp: nowSec },
                    },
                  ],
                },
              };
            }
            // heightless_clear
            return {
              result: {
                blocks: [{ id: 'cc'.repeat(32), pool_id: poolActiveAddr }],
              },
            };
          }
          if (method === 'staking_list_created_block_ids') {
            // Core v1.5.1 response WITHOUT pool_id (5 historical blocks belonging to Pool #01)
            return {
              result: [
                { id: '01'.repeat(32), height: 755_001 },
                { id: '02'.repeat(32), height: 755_002 },
                { id: '03'.repeat(32), height: 755_003 },
                { id: '04'.repeat(32), height: 755_004 },
                { id: '05'.repeat(32), height: 755_005 },
              ],
            };
          }
          return { result: null };
        });

        const mockNode6d = await startMockRpcServer(async (method) => {
          if (method === 'chainstate_info') {
            return {
              result: {
                best_block_height: nodeHeight,
                best_block_timestamp: Math.floor(Date.now() / 1000),
                is_initial_block_download: nodeIbd,
              },
            };
          }
          if (method === 'p2p_get_peer_count') return { result: 8 };
          return { result: null };
        });

        process.env.MINTLAYER_NODE_RPC_URL = mockNode6d.url;
        process.env.MINTLAYER_WALLET_RPC_URL = mockWallet6d.url;
        process.env.MINTLAYER_INDEXER_URL = mockIdx6d.url;

        const eng6d = new OrchestratorEngine();
        const comp6d = new PoolOpsCompanionService(eng6d, 49124);
        try {
          assert.equal(eng6d.updateWalletAddresses(mainAddr, coldAddr6d).ok, true);

          // 1) Core v1.5.1 sole-active-pool must NOT steal Pool #01's 5 historical blocks!
          scenario = 'v151_sole_with_unbond';
          const r1 = await eng6d.syncLiveMainnetFromWalletRpc(true);
          assert.equal(r1.ok, true, r1.error);
          const p2s1 = eng6d.getState().pools.find((p) => p.poolAddress === poolActiveAddr)!;
          assert.equal(p2s1.blocksSigned, 0, 'Sole active pool must NOT steal historical blocks when another pool exists in state.pools');
          assert.equal(eng6d.getPerPoolBlockWindows().get(poolActiveAddr), undefined, 'Unattributed blocks must not populate sole pool windows when historical pool exists');
          assert.equal(eng6d.getState().dashboardTelemetry.fleetYield.totalBlocksProduced, 5, 'Fleet totalBlocksProduced must not double-count 5+5=10');

          // Reset capability cache on fresh engine for IBD partial-height test
          const s6eDir = path.join(tempRoot, 'suite6e');
          fs.mkdirSync(path.join(s6eDir, 'user-data'), { recursive: true });
          process.env.ML_POOLOPS_DATA_ROOT = s6eDir;
          process.env.ML_POOLOPS_USER_DATA_DIR = path.join(s6eDir, 'user-data');
          scenario = 'ibd_partial_height';
          nodeHeight = 120_000;
          nodeIbd = true;
          const engIbd = new OrchestratorEngine();
          try {
            engIbd.getState().benchmark.liveChainHeight = null;
            engIbd.getState().configSync.indexer.liveChainHeight = null;
            const rIbd = await engIbd.syncLiveMainnetFromWalletRpc(true);
            assert.equal(rIbd.ok, true, rIbd.error);
            assert.equal(
              engIbd.getState().dashboardTelemetry.fleetYield.blocks24h,
              0,
              'IBD partial height (120,000) must NOT classify old height-750,000 blocks as blocks24h'
            );
            assert.equal(engIbd.getState().dashboardTelemetry.fleetYield.windowSource, 'observed_session');
          } finally {
            engIbd.dispose();
          }

          // 2) Live local p.balance beats 120s-stale indexer cache on new block + operatorOwnRatio includes pendingRewardsMl
          //    + { timestamp: sec } serde + exact last_block_produced_height (762,005 vs tip 762,006)!
          process.env.ML_POOLOPS_DATA_ROOT = s6dDir;
          process.env.ML_POOLOPS_USER_DATA_DIR = ud6d;
          // Clear paginated unsupported cache by updating wallet version or using fresh engine
          const engExact = new OrchestratorEngine();
          const compExact = new PoolOpsCompanionService(engExact, 49125);
          try {
            assert.equal(engExact.updateWalletAddresses(mainAddr, coldAddr6d).ok, true);
            // First sync warms indexer cache at 599,990 ML (40,000 + 549,990 + 10,000 external)
            scenario = 'timestamp_object_and_exact_height';
            nodeIbd = false;
            nodeHeight = 762_006; // 1 block AFTER the created block 762,005!
            rpcStaker = '40000';
            rpcDelg = '549990';
            rpcTotalBal = '599990';
            idxTotalBal = '599990';
            await engExact.syncLiveMainnetFromWalletRpc(true);
            const pWarm = engExact.getState().pools.find((p) => p.poolAddress === poolActiveAddr)!;
            assert.equal(pWarm.externalDelegatedMl, 10_000);

            // Now a new block is mined on local node (+113 ML: +7.53 staker, +103.58 selfDelg, +1.89 external)
            // while external indexer cache is STILL 120s stale at 599,990!
            rpcStaker = '40007.533458';
            rpcDelg = '550093.58';
            rpcTotalBal = '600103.003458';
            await engExact.syncLiveMainnetFromWalletRpc(true);
            const pAfterBlk = engExact.getState().pools.find((p) => p.poolAddress === poolActiveAddr)!;
            assert.ok(
              pAfterBlk.externalDelegatedMl >= 10_000,
              `Live local p.balance must beat stale 120s indexer cache (expected external >= 10,000, got ${pAfterBlk.externalDelegatedMl})`
            );

            // Verify Companion diffOrchestratorState uses exact actualBlockHeight (762,005), NOT higher liveTipHeight (762,006)!
            const compExactAny = compExact as unknown as { diffOrchestratorState: () => void };
            compExactAny.diffOrchestratorState();
            const healthExact = compExact.buildHealthPayload() as {
              staking: { last_block_produced_height: number; last_block_produced_at_ms: number; blocks_produced_24h: number };
            };
            assert.equal(
              healthExact.staking.last_block_produced_height,
              762_005,
              'last_block_produced_height must report actual created block height (762,005), not higher tip (762,006)'
            );
            assert.ok(healthExact.staking.last_block_produced_at_ms > 1_700_000_000_000, '{ timestamp } serde must populate last_block_produced_at_ms');
            assert.equal(healthExact.staking.blocks_produced_24h, 1);

            // Verify operatorOwnRatio includes selfDelegation.pendingRewardsMl (0 external -> exact 100% of blockSubsidyMl)
            pAfterBlk.externalDelegatedMl = 0;
            pAfterBlk.selfDelegation.pendingRewardsMl = 633.235112;
            (engExact as unknown as { recalcPoolMetrics: (p: StakingPool) => void }).recalcPoolMetrics(pAfterBlk);
            const expectedSubsidy = getBlockRewardMl(762_006);
            const poolsExact = compExact.buildPoolsPayload() as {
              pools: Array<{ pool_id: string; rewards_earned_24h_ml: number }>;
            };
            const cPoolExact = poolsExact.pools.find((p) => p.pool_id === poolActiveAddr)!;
            assert.equal(
              cPoolExact.rewards_earned_24h_ml,
              Number(expectedSubsidy.toFixed(4)),
              `100%-operator pool with 633 ML pendingRewardsMl must receive full block subsidy (${expectedSubsidy}), got ${cPoolExact.rewards_earned_24h_ml}`
            );

            // Verify heightless/timestampless valid RPC clears stale onChainPoolBlockWindows
            scenario = 'heightless_clear';
            await engExact.syncLiveMainnetFromWalletRpc(true);
            assert.equal(engExact.getPerPoolBlockWindows().size, 0, 'Heightless valid RPC must clear stale onChainPoolBlockWindows');
            assert.equal(engExact.getLastCreatedBlockInfo().height, null, 'Heightless valid RPC must clear stale lastBlockHeight');
          } finally {
            compExact.dispose();
            engExact.dispose();
          }
        } finally {
          comp6d.dispose();
          eng6d.dispose();
          await mockWallet6d.close();
          await mockNode6d.close();
          await mockIdx6d.close();
        }
      }

      // 6e. Strict no-upward-overwrite invariant on duplicate `staker_balance === pledge` alias fields
      //     (both RPC & indexer), corrupted-high downward repair via ledger, cold-discovery non-poisoning,
      //     and autopilot saturation/dilution formatting (99.99% / 100.01% / 0.02%, never 100.0% / 0.0% / %%)
      {
        const s6eDir = path.join(tempRoot, 'suite6e-no-upward-overwrite');
        const ud6e = path.join(s6eDir, 'user-data');
        const led6e = path.join(ud6e, 'ledger');
        fs.mkdirSync(led6e, { recursive: true });
        process.env.ML_POOLOPS_DATA_ROOT = s6eDir;
        process.env.ML_POOLOPS_USER_DATA_DIR = ud6e;

        const mainAddr6e = makeMainnetAddr('mtc', 0xa0);
        const coldAddr6e = makeMainnetAddr('mtc', 0xa1);
        const hotAddr6e = makeMainnetAddr('mtc', 0xa2);
        const poolRpcAliasAddr = makeMainnetAddr('mpool', 0xa1);
        const poolCorruptRepairAddr = makeMainnetAddr('mpool', 0xa2);
        const poolIdxAliasAddr = makeMainnetAddr('mpool', 0xa3);
        const poolColdAliasAddr = makeMainnetAddr('mpool', 0xa4);
        const delgRpcAliasAddr = makeMainnetAddr('mdelg', 0xa1);

        // Seed ledger ONLY for Pool #02 (corrupted-high repair test); Pool #01 & #03 have NO ledger events.
        fs.writeFileSync(
          path.join(led6e, 'rewards.jsonl'),
          JSON.stringify({
            id: 'ml-6e-p2',
            timestamp: '2026-12-28T05:00:01.000Z',
            eventType: 'pool_creation',
            poolLabel: 'Pool #02',
            mlAmount: 40_000,
            unit: 'ML',
            usdPriceAtEvent: 0.002,
            usdValueAtEvent: 80,
            feeMl: 0,
            destinationAddress: coldAddr6e,
            txHash: 'a'.repeat(64),
            blockHeight: 760_500,
            notes: 'Pool #02 real 40k creation',
          }) + '\n',
          'utf8'
        );

        // Seed legacy mainnet-pools.json (no `initialPledgeMl` field on any pool)
        fs.writeFileSync(
          path.join(ud6e, 'mainnet-pools.json'),
          JSON.stringify({
            schemaVersion: 1,
            updatedAt: '2026-12-29T00:00:00.000Z',
            pools: [
              {
                id: 'p1-rpc-alias',
                poolAddress: poolRpcAliasAddr,
                label: 'Pool #01',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_000,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 599_980,
                effectiveBalanceMl: 560_730,
                saturationPct: 99.99,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6e,
                selfDelegation: {
                  enabled: true,
                  delegationId: delgRpcAliasAddr,
                  stakedMl: 559_980,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 100,
                holdPolicy: { type: 'indefinite' },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T04:00:00.000Z',
                lastUpdatedAt: '2026-12-28T04:00:00.000Z',
              },
              {
                id: 'p2-corrupt-repair',
                poolAddress: poolCorruptRepairAddr,
                label: 'Pool #02',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_015.066917,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 40_015.06,
                effectiveBalanceMl: 37_200,
                saturationPct: 6.66,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6e,
                selfDelegation: {
                  enabled: false,
                  delegationId: null,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T05:00:00.000Z',
                lastUpdatedAt: '2026-12-28T05:00:00.000Z',
              },
              {
                id: 'p3-idx-alias',
                poolAddress: poolIdxAliasAddr,
                label: 'Pool #03',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_000,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 40_000,
                effectiveBalanceMl: 37_200,
                saturationPct: 6.66,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6e,
                selfDelegation: {
                  enabled: false,
                  delegationId: null,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T06:00:00.000Z',
                lastUpdatedAt: '2026-12-28T06:00:00.000Z',
              },
            ],
          }),
          'utf8'
        );

        let p1StakerDec = '40015.066917';
        let p1DelgDec = '559964.933083'; // total = 599,980 -> 99.99% saturation
        let p2StakerDec = '40015.066917';
        let includeColdPool = true;

        const mockIdx6e = await startLocalHttpServer((req, res) => {
          res.setHeader('Content-Type', 'application/json');
          if (req.url === `/api/v2/pool/${poolIdxAliasAddr}`) {
            // Indexer returns duplicate alias staker_balance === pledge === 40015.066917!
            res.end(
              JSON.stringify({
                staker_balance: { decimal: '40015.066917' },
                pledge: { decimal: '40015.066917' },
                delegations_balance: { decimal: '0' },
                balance: { decimal: '40015.066917' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_destination: coldAddr6e,
                decommissioned: false,
              })
            );
            return;
          }
          res.statusCode = 404;
          res.end('{}');
        });

        const mockWallet6e = await startMockRpcServer(async (method) => {
          if (method === 'wallet_sync') return { result: null };
          if (method === 'wallet_info') return { result: { wallet_id: 'w-6e', account_names: ['default'] } };
          if (method === 'staking_status') return { result: 'Staking' };
          if (method === 'address_show') return { result: [{ index: 0, address: hotAddr6e }] };
          if (method === 'account_balance') return { result: { coins: { decimal: '100' }, locked_coins: { decimal: '0' } } };
          if (method === 'staking_list_pools') {
            const p1TotalDec = (Number(p1StakerDec) + Number(p1DelgDec)).toFixed(6);
            const list: Array<Record<string, unknown>> = [
              {
                // Duplicate alias fields: BOTH staker_balance and pledge equal 40015.066917!
                pool_id: poolRpcAliasAddr,
                staker_balance: { decimal: p1StakerDec },
                pledge: { decimal: p1StakerDec },
                balance: { decimal: p1TotalDec },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr6e,
              },
              {
                // Corrupted-high pool receiving duplicate alias staker_balance === pledge!
                pool_id: poolCorruptRepairAddr,
                staker_balance: { decimal: p2StakerDec },
                pledge: { decimal: p2StakerDec },
                balance: { decimal: p2StakerDec },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr6e,
              },
              {
                // RPC omits staker_balance; external indexer supplies duplicate alias staker_balance === pledge!
                pool_id: poolIdxAliasAddr,
                pledge: { decimal: '40015.066917' },
                balance: { decimal: '40015.066917' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr6e,
              },
            ];
            if (includeColdPool) {
              list.push({
                pool_id: poolColdAliasAddr,
                staker_balance: { decimal: '40015.066917' },
                pledge: { decimal: '40015.066917' },
                balance: { decimal: '40015.066917' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_key: coldAddr6e,
              });
            }
            return { result: list };
          }
          if (method === 'delegation_list_ids') {
            return {
              result: [
                {
                  pool_id: poolRpcAliasAddr,
                  delegation_id: delgRpcAliasAddr,
                  balance: { decimal: p1DelgDec },
                },
              ],
            };
          }
          if (method === 'staking_list_created_block_ids_paginated') {
            return { result: { blocks: [] } };
          }
          return { result: null };
        });

        const mockNode6e = await startMockRpcServer(async (method) => {
          if (method === 'chainstate_info') {
            return {
              result: {
                best_block_height: 762_010,
                best_block_timestamp: Math.floor(Date.now() / 1000),
                is_initial_block_download: false,
              },
            };
          }
          if (method === 'p2p_get_peer_count') return { result: 8 };
          return { result: null };
        });

        process.env.MINTLAYER_NODE_RPC_URL = mockNode6e.url;
        process.env.MINTLAYER_WALLET_RPC_URL = mockWallet6e.url;
        process.env.MINTLAYER_INDEXER_URL = mockIdx6e.url;

        const eng6e = new OrchestratorEngine();
        try {
          assert.equal(eng6e.updateWalletAddresses(mainAddr6e, coldAddr6e).ok, true);

          // Simulate legacy corrupted-high Pool #02 in memory before live sync (bypassing boot repair)
          // to verify live sync itself repairs downward cleanly via resolveInitialPledgeAtomsFromLedger
          // even when RPC returns duplicate staker_balance === pledge === 40015.066917!
          const p2Before = eng6e.getState().pools.find((p) => p.poolAddress === poolCorruptRepairAddr)!;
          p2Before.initialPledgeMl = undefined;
          p2Before.pledgeMl = 40_015.066917;
          p2Before.compoundedPledgeRewardsMl = 0;

          const rSync1 = await eng6e.syncLiveMainnetFromWalletRpc(true);
          assert.equal(rSync1.ok, true, rSync1.error);

          const p1After = eng6e.getState().pools.find((p) => p.poolAddress === poolRpcAliasAddr)!;
          assert.equal(
            p1After.pledgeMl,
            40_000,
            'Duplicate RPC staker_balance === pledge (40015.066917) MUST NOT overwrite existing 40,000 ML pledgeMl upward'
          );
          assert.equal(
            p1After.initialPledgeMl ?? null,
            null,
            'Duplicate RPC alias MUST NOT stamp initialPledgeMl upward above existing 40,000 ML pledge'
          );
          assert.equal(
            p1After.compoundedPledgeRewardsMl,
            15.066917,
            'compoundedPledgeRewardsMl must capture exact 15.066917 ML difference on duplicate RPC alias'
          );

          const p3After = eng6e.getState().pools.find((p) => p.poolAddress === poolIdxAliasAddr)!;
          assert.equal(
            p3After.pledgeMl,
            40_000,
            'Duplicate indexer staker_balance === pledge MUST NOT overwrite existing 40,000 ML pledgeMl upward'
          );
          assert.equal(p3After.initialPledgeMl ?? null, null);
          assert.equal(p3After.compoundedPledgeRewardsMl, 15.066917);

          const p2AfterEq = eng6e.getState().pools.find((p) => p.poolAddress === poolCorruptRepairAddr)!;
          assert.equal(
            p2AfterEq.pledgeMl,
            40_000,
            'Corrupted-high legacy pool receiving equal duplicate staker_balance === pledge must repair downward via ledger'
          );
          assert.equal(p2AfterEq.initialPledgeMl, 40_000);
          assert.equal(p2AfterEq.compoundedPledgeRewardsMl, 15.066917);

          // Also verify corrupted-high pool receiving HIGHER duplicate staker_balance === pledge (40022.600375)
          p2AfterEq.initialPledgeMl = undefined;
          p2AfterEq.pledgeMl = 40_015.066917;
          p2AfterEq.compoundedPledgeRewardsMl = 0;
          p2StakerDec = '40022.600375';
          const rSync2 = await eng6e.syncLiveMainnetFromWalletRpc(true);
          assert.equal(rSync2.ok, true, rSync2.error);
          assert.equal(p2AfterEq.pledgeMl, 40_000, 'Corrupted-high pool receiving higher duplicate alias must repair downward to 40,000');
          assert.equal(p2AfterEq.initialPledgeMl, 40_000);
          assert.equal(p2AfterEq.compoundedPledgeRewardsMl, 22.600375);

          // Cold-discovered pool with ambiguous duplicate alias above 40k (no matching ledger) must NOT freeze initialPledgeMl
          const pCold = eng6e.getState().pools.find((p) => p.poolAddress === poolColdAliasAddr)!;
          assert.equal(pCold.pledgeMl, 40_015.066917);
          assert.equal(pCold.initialPledgeMl, null, 'Ambiguous duplicate alias on cold-discovered pool must leave initialPledgeMl unconfirmed (null)');

          // Verify Auto-Fill statusSummary formats 99.99% (never 100.0% or %%) in both selected_pool & lowest_saturation modes
          includeColdPool = false;
          const eng6eAny = eng6e as unknown as {
            mainnetAutopilotService: {
              evaluateAutoFillStatus: () => { phase: string; statusSummary: string };
              stepMainnetAutopilot: () => Promise<void>;
            };
          };
          const st6e = eng6e.getState();
          st6e.rewardStrategy.mode = 'auto_fill_pools';
          st6e.rewardStrategy.autoFillTargetSaturationPct = 100;
          st6e.rewardStrategy.autoFillPoolSelection = 'selected_pool';
          st6e.rewardStrategy.autoFillTargetPoolId = p1After.id;
          // Ensure only p1After is at 99.99% with ~10 ML headroom (599,980 vs 599,990 cap)
          p1After.oversaturationThresholdPct = 100;
          const afSpecific = eng6eAny.mainnetAutopilotService.evaluateAutoFillStatus();
          assert.equal(afSpecific.phase, 'filling_pool');
          assert.ok(
            afSpecific.statusSummary.includes('99.99% -> 100% cap'),
            `selected_pool Auto-Fill statusSummary must render 99.99%, got: ${afSpecific.statusSummary}`
          );
          assert.equal(afSpecific.statusSummary.includes('100.0%'), false);
          assert.equal(afSpecific.statusSummary.includes('%%'), false);

          // Test lowest_saturation mode with only Pool #01 active (pause others temporarily)
          p2AfterEq.state = 'PAUSED_MAINTENANCE';
          p3After.state = 'PAUSED_MAINTENANCE';
          pCold.state = 'PAUSED_MAINTENANCE';
          st6e.rewardStrategy.autoFillPoolSelection = 'lowest_saturation';
          const afLowest = eng6eAny.mainnetAutopilotService.evaluateAutoFillStatus();
          assert.equal(afLowest.phase, 'filling_pool');
          assert.ok(
            afLowest.statusSummary.includes('99.99% -> 100% cap'),
            `lowest_saturation Auto-Fill statusSummary must render 99.99%, got: ${afLowest.statusSummary}`
          );
          assert.equal(afLowest.statusSummary.includes('100.0%'), false);
          assert.equal(afLowest.statusSummary.includes('%%'), false);

          // Test stepMainnetAutopilot oversaturation crossing at 100.01% saturation / 0.02% yield dilution
          // AND reset back below 100% at 99.99% saturation!
          st6e.autopilotEnabled = false; // only run oversaturation state machine without dispatching txs
          p1StakerDec = '40015.066917';
          p1DelgDec = '560087.933083'; // total = 600,103 ML -> 100.01% sat, 0.02% continuous yield dilution
          await eng6eAny.mainnetAutopilotService.stepMainnetAutopilot();
          assert.equal(p1After.state, 'OVERSATURATED_HOLD');
          const crossLog = st6e.auditLogs.find(
            (l) => l.category === 'oversaturation' && l.summary.includes('crossed 100% oversaturation')
          );
          assert.ok(crossLog, 'Expected oversaturation crossing log entry');
          assert.ok(
            crossLog.summary.includes('(100.01%)'),
            `Oversaturation crossing summary must render (100.01%), got: ${crossLog.summary}`
          );
          assert.ok(
            crossLog.detail.includes('0.02% yield dilution'),
            `Oversaturation crossing detail must render 0.02% yield dilution, got: ${crossLog.detail}`
          );
          assert.equal(crossLog.summary.includes('%%') || crossLog.detail.includes('%%'), false);

          // Now drop slightly below 100% (599,950 ML -> 99.99% saturation) and verify hold-reset log renders 99.99%
          p1DelgDec = '559934.933083'; // total = 599,950 ML -> 99.99% sat
          await eng6eAny.mainnetAutopilotService.stepMainnetAutopilot();
          assert.equal(p1After.state, 'STAKING_ACTIVE');
          const resetLog = st6e.auditLogs.find(
            (l) => l.category === 'oversaturation' && l.summary.includes('hold timer auto-reset')
          );
          assert.ok(resetLog, 'Expected oversaturation hold-reset log entry');
          assert.ok(
            resetLog.detail.includes('Current saturation is 99.99%.'),
            `Oversaturation reset detail must render 99.99%, got: ${resetLog.detail}`
          );
          assert.equal(resetLog.detail.includes('100.0%'), false);
          assert.equal(resetLog.detail.includes('%%'), false);
        } finally {
          eng6e.dispose();
          await mockWallet6e.close();
          await mockNode6e.close();
          await mockIdx6e.close();
        }
      }

      // 6f. Stale-indexer duplicate-alias non-poisoning (fresher RPC > stale indexer), RPC/indexer
      //     initial_pledge merge priority, sub-MIN_PLEDGE_ML (< 40k) repair, and runtime 99.99%/100.01%
      //     verification of Auto-Fill stake, manual top-up, manual unstake, and hold-expiry decommission logs.
      {
        const s6fDir = path.join(tempRoot, 'suite6f-stale-alias-and-boundary-logs');
        const ud6f = path.join(s6fDir, 'user-data');
        const led6f = path.join(ud6f, 'ledger');
        fs.mkdirSync(led6f, { recursive: true });
        process.env.ML_POOLOPS_DATA_ROOT = s6fDir;
        process.env.ML_POOLOPS_USER_DATA_DIR = ud6f;

        const mainAddr6f = makeMainnetAddr('mtc', 0xb0);
        const coldAddr6f = makeMainnetAddr('mtc', 0xb1);
        const hotAddr6f = makeMainnetAddr('mtc', 0xb2);
        const poolStaleExistingAddr = makeMainnetAddr('mpool', 0xb1);
        const poolStaleColdAddr = makeMainnetAddr('mpool', 0xb2);
        const poolMergeAddr = makeMainnetAddr('mpool', 0xb3);
        const poolSubMinAddr = makeMainnetAddr('mpool', 0xb4);
        const poolOpsLogsAddr = makeMainnetAddr('mpool', 0xb5);
        const poolFloorIdxAddr = makeMainnetAddr('mpool', 0xb6);
        const delgOpsLogsAddr = makeMainnetAddr('mdelg', 0xb5);

        fs.writeFileSync(
          path.join(led6f, 'rewards.jsonl'),
          JSON.stringify({
            id: 'ml-6f-p1',
            timestamp: '2026-12-28T05:00:01.000Z',
            eventType: 'pool_creation',
            poolLabel: 'Pool #01',
            mlAmount: 40_000,
            unit: 'ML',
            usdPriceAtEvent: 0.002,
            usdValueAtEvent: 80,
            feeMl: 0,
            destinationAddress: coldAddr6f,
            txHash: 'c'.repeat(64),
            blockHeight: 760_600,
            notes: 'Pool #01 real 40k creation',
          }) + '\n',
          'utf8'
        );

        fs.writeFileSync(
          path.join(ud6f, 'mainnet-pools.json'),
          JSON.stringify({
            schemaVersion: 1,
            updatedAt: '2026-12-29T00:00:00.000Z',
            pools: [
              {
                id: 'p1-stale-existing',
                poolAddress: poolStaleExistingAddr,
                label: 'Pool #01',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_015.066917,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 40_015.06,
                effectiveBalanceMl: 37_200,
                saturationPct: 6.66,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6f,
                selfDelegation: {
                  enabled: false,
                  delegationId: null,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T05:00:00.000Z',
                lastUpdatedAt: '2026-12-28T05:00:00.000Z',
              },
              {
                id: 'p3-merge',
                poolAddress: poolMergeAddr,
                label: 'Pool #03',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_015.066917,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 40_015.06,
                effectiveBalanceMl: 37_200,
                saturationPct: 6.66,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6f,
                selfDelegation: {
                  enabled: false,
                  delegationId: null,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T06:00:00.000Z',
                lastUpdatedAt: '2026-12-28T06:00:00.000Z',
              },
              {
                id: 'p4-submin',
                poolAddress: poolSubMinAddr,
                label: 'Pool #04',
                state: 'STAKING_ACTIVE',
                pledgeMl: 39_999.999999,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 39_999.99,
                effectiveBalanceMl: 37_180,
                saturationPct: 6.66,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                coldDecommissionAddress: coldAddr6f,
                selfDelegation: {
                  enabled: false,
                  delegationId: null,
                  stakedMl: 0,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 105,
                holdPolicy: { type: 'days', days: 7 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T07:00:00.000Z',
                lastUpdatedAt: '2026-12-28T07:00:00.000Z',
              },
              {
                id: 'p5-ops-logs',
                poolAddress: poolOpsLogsAddr,
                label: 'Pool #05',
                state: 'STAKING_ACTIVE',
                pledgeMl: 40_000,
                initialPledgeMl: 40_000,
                compoundedPledgeRewardsMl: 0,
                externalDelegatedMl: 0,
                totalStakeMl: 599_980,
                effectiveBalanceMl: 560_730,
                saturationPct: 99.99,
                yieldDilutionPct: 0,
                costPerBlockMl: 0,
                marginRatioPct: 0,
                // Daemon-owned decommission key for direct hold-expiry decommission log test
                coldDecommissionAddress: hotAddr6f,
                selfDelegation: {
                  enabled: true,
                  delegationId: delgOpsLogsAddr,
                  stakedMl: 559_980,
                  pendingRewardsMl: 0,
                  totalHarvestedMl: 0,
                  lastHarvestAt: null,
                },
                oversaturationThresholdPct: 100,
                holdPolicy: { type: 'days', days: 1 },
                holdRemainingSeconds: null,
                unbondingBlocksRemaining: 0,
                unbondingTotalBlocks: 7200,
                blocksSigned: 0,
                createdAt: '2026-12-28T08:00:00.000Z',
                lastUpdatedAt: '2026-12-28T08:00:00.000Z',
              },
            ],
          }),
          'utf8'
        );

        let rpcMergeInitialPledge = '0'; // invalid < MIN_PLEDGE_ML first, then equal to staker_balance
        let p5DelgDec = '559980'; // 40,000 + 559,980 = 599,980 ML -> 10 ML below 599,990 cap
        let includeOpsPoolOnly = false;
        let opsSpendableDec = '500';
        let nextTxSeq = 1;

        const mockIdx6f = await startLocalHttpServer((req, res) => {
          res.setHeader('Content-Type', 'application/json');
          if (req.url === `/api/v2/pool/${poolStaleExistingAddr}` || req.url === `/api/v2/pool/${poolStaleColdAddr}`) {
            // 120s-stale indexer response with duplicate alias staker_balance === pledge === 40015.066917
            // while fresher local RPC has already moved to 40022.600375!
            res.end(
              JSON.stringify({
                staker_balance: { decimal: '40015.066917' },
                pledge: { decimal: '40015.066917' },
                delegations_balance: { decimal: '0' },
                balance: { decimal: '40015.066917' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_destination: coldAddr6f,
                decommissioned: false,
              })
            );
            return;
          }
          if (req.url === `/api/v2/pool/${poolMergeAddr}`) {
            // Indexer returns valid distinct pledge: 40000 < staker_balance: 40015.066917 (with invalid initial_pledge: 0)
            res.end(
              JSON.stringify({
                initial_pledge: { decimal: '0' },
                staker_balance: { decimal: '40015.066917' },
                pledge: { decimal: '40000' },
                delegations_balance: { decimal: '0' },
                balance: { decimal: '40015.066917' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_destination: coldAddr6f,
                decommissioned: false,
              })
            );
            return;
          }
          if (req.url === `/api/v2/pool/${poolFloorIdxAddr}`) {
            // Exact protocol floor 40,000 === 40,000
            res.end(
              JSON.stringify({
                staker_balance: { decimal: '40000' },
                pledge: { decimal: '40000' },
                delegations_balance: { decimal: '0' },
                balance: { decimal: '40000' },
                cost_per_block: { decimal: '0' },
                margin_ratio_per_thousand: '0.0%',
                decommission_destination: coldAddr6f,
                decommissioned: false,
              })
            );
            return;
          }
          res.statusCode = 404;
          res.end('{}');
        });

        const mockWallet6f = await startMockRpcServer(async (method) => {
          if (method === 'wallet_sync') return { result: null };
          if (method === 'wallet_info') return { result: { wallet_id: 'w-6f', account_names: ['default'] } };
          if (method === 'staking_status') return { result: 'Staking' };
          if (method === 'address_show') return { result: [{ index: 0, address: hotAddr6f }] };
          if (method === 'account_balance') {
            return { result: { coins: { decimal: opsSpendableDec }, locked_coins: { decimal: '0' } } };
          }
          if (method === 'staking_list_pools') {
            const p5Total = (40_000 + Number(p5DelgDec)).toFixed(6);
            if (includeOpsPoolOnly) {
              return {
                result: [
                  {
                    pool_id: poolOpsLogsAddr,
                    pledge: { decimal: '40000' },
                    balance: { decimal: p5Total },
                    cost_per_block: { decimal: '0' },
                    margin_ratio_per_thousand: '0.0%',
                    decommission_key: hotAddr6f,
                  },
                ],
              };
            }
            return {
              result: [
                {
                  // Live Core v1.5.2 (no staker_balance): fresher balance 40022.600375 > stale indexer alias 40015.066917
                  pool_id: poolStaleExistingAddr,
                  pledge: { decimal: '40022.600375' },
                  balance: { decimal: '40022.600375' },
                  cost_per_block: { decimal: '0' },
                  margin_ratio_per_thousand: '0.0%',
                  decommission_key: coldAddr6f,
                },
                {
                  // Cold-discovered pool: live Core v1.5.2 40022.600375 vs stale indexer alias 40015.066917
                  pool_id: poolStaleColdAddr,
                  pledge: { decimal: '40022.600375' },
                  balance: { decimal: '40022.600375' },
                  cost_per_block: { decimal: '0' },
                  margin_ratio_per_thousand: '0.0%',
                  decommission_key: coldAddr6f,
                },
                {
                  // RPC returns invalid/unverified initial_pledge while indexer has valid distinct 40000
                  pool_id: poolMergeAddr,
                  initial_pledge: { decimal: rpcMergeInitialPledge },
                  staker_balance: { decimal: '40015.066917' },
                  pledge: { decimal: '40015.066917' },
                  balance: { decimal: '40015.066917' },
                  cost_per_block: { decimal: '0' },
                  margin_ratio_per_thousand: '0.0%',
                  decommission_key: coldAddr6f,
                },
                {
                  // Corrupted sub-MIN_PLEDGE_ML (< 40k) existing pool with live Core v1.5.2 response
                  pool_id: poolSubMinAddr,
                  pledge: { decimal: '40015.066917' },
                  balance: { decimal: '40015.066917' },
                  cost_per_block: { decimal: '0' },
                  margin_ratio_per_thousand: '0.0%',
                  decommission_key: coldAddr6f,
                },
                {
                  pool_id: poolOpsLogsAddr,
                  pledge: { decimal: '40000' },
                  balance: { decimal: p5Total },
                  cost_per_block: { decimal: '0' },
                  margin_ratio_per_thousand: '0.0%',
                  decommission_key: hotAddr6f,
                },
              ],
            };
          }
          if (method === 'delegation_list_ids') {
            return {
              result: [
                {
                  pool_id: poolOpsLogsAddr,
                  delegation_id: delgOpsLogsAddr,
                  balance: { decimal: p5DelgDec },
                },
              ],
            };
          }
          if (method === 'delegation_stake' || method === 'delegation_withdraw' || method === 'staking_sweep_delegation' || method === 'staking_decommission_pool') {
            const txHex = String(nextTxSeq++).padStart(64, 'd');
            return { result: { tx_id: txHex, fee: { decimal: '0.01' } } };
          }
          if (method === 'staking_list_created_block_ids_paginated') {
            return { result: { blocks: [] } };
          }
          return { result: null };
        });

        const mockNode6f = await startMockRpcServer(async (method) => {
          if (method === 'chainstate_info') {
            return {
              result: {
                best_block_height: 762_100,
                best_block_timestamp: Math.floor(Date.now() / 1000),
                is_initial_block_download: false,
              },
            };
          }
          if (method === 'p2p_get_peer_count') return { result: 8 };
          return { result: null };
        });

        process.env.MINTLAYER_NODE_RPC_URL = mockNode6f.url;
        process.env.MINTLAYER_WALLET_RPC_URL = mockWallet6f.url;
        process.env.MINTLAYER_INDEXER_URL = mockIdx6f.url;

        // Direct unit verification of probeMainnetPoolAndDelegationIndexer duplicate-alias & floor guards
        const probedStaleAlias = await probeMainnetPoolAndDelegationIndexer(poolStaleExistingAddr, null, {
          baseUrl: mockIdx6f.url,
        });
        assert.equal(
          probedStaleAlias.initialPledgeAtoms,
          null,
          'Indexer duplicate alias (staker_balance === pledge > 40k) MUST return initialPledgeAtoms === null'
        );
        const probedFloorExact = await probeMainnetPoolAndDelegationIndexer(poolFloorIdxAddr, null, {
          baseUrl: mockIdx6f.url,
        });
        assert.equal(
          probedFloorExact.initialPledgeAtoms,
          4_000_000_000_000_000n,
          'Indexer exact 40,000 ML protocol floor (staker_balance === pledge === 40k) must populate initialPledgeAtoms'
        );
        const probedInvalidExplicitFallback = await probeMainnetPoolAndDelegationIndexer(poolMergeAddr, null, {
          baseUrl: mockIdx6f.url,
        });
        assert.equal(
          probedInvalidExplicitFallback.initialPledgeAtoms,
          4_000_000_000_000_000n,
          'Indexer invalid initial_pledge (0) must fall back to distinct pledge < staker_balance (40,000 ML)'
        );

        const eng6f = new OrchestratorEngine();
        try {
          assert.equal(eng6f.updateWalletAddresses(mainAddr6f, coldAddr6f).ok, true);

          // Reset Pool #01 to corrupted-high in memory to test live sync directly (bypassing boot repair)
          const p1Stale = eng6f.getState().pools.find((p) => p.poolAddress === poolStaleExistingAddr)!;
          p1Stale.initialPledgeMl = undefined;
          p1Stale.pledgeMl = 40_015.066917;
          p1Stale.compoundedPledgeRewardsMl = 0;

          const r6f1 = await eng6f.syncLiveMainnetFromWalletRpc(true);
          assert.equal(r6f1.ok, true, r6f1.error);

          // Bug 1 (existing corrupted-high pool): stale indexer alias 40015.066917 vs fresh RPC 40022.600375
          assert.equal(
            p1Stale.pledgeMl,
            40_000,
            'Stale indexer duplicate alias (40015.066917) MUST NOT poison existing pool or block ledger repair when fresh RPC is 40022.600375'
          );
          assert.equal(p1Stale.initialPledgeMl, 40_000);
          assert.equal(p1Stale.compoundedPledgeRewardsMl, 22.600375);

          // Bug 1 (cold-discovered pool): stale indexer alias MUST NOT freeze initialPledgeMl at 40015.066917
          const pColdStale = eng6f.getState().pools.find((p) => p.poolAddress === poolStaleColdAddr)!;
          assert.equal(
            pColdStale.initialPledgeMl,
            null,
            'Cold-discovered pool with stale indexer duplicate alias MUST NOT freeze initialPledgeMl at 40015.066917'
          );
          assert.equal(pColdStale.pledgeMl, 40_022.600375);
          assert.equal(pColdStale.compoundedPledgeRewardsMl, 0);

          // Bug 2a: RPC invalid initial_pledge ("0") MUST NOT shadow valid distinct indexer 40,000 ML
          const pMerge = eng6f.getState().pools.find((p) => p.poolAddress === poolMergeAddr)!;
          assert.equal(pMerge.pledgeMl, 40_000, 'RPC invalid initial_pledge=0 must not shadow valid distinct indexer 40,000 ML');
          assert.equal(pMerge.initialPledgeMl, 40_000);
          assert.equal(pMerge.compoundedPledgeRewardsMl, 15.066917);

          // Bug 2b: RPC unverified explicit initial_pledge === staker_balance (40015.066917) MUST NOT shadow
          // valid strictly-smaller indexer 40,000 ML!
          pMerge.initialPledgeMl = undefined;
          pMerge.pledgeMl = 40_015.066917;
          pMerge.compoundedPledgeRewardsMl = 0;
          rpcMergeInitialPledge = '40015.066917';
          const r6f2 = await eng6f.syncLiveMainnetFromWalletRpc(true);
          assert.equal(r6f2.ok, true, r6f2.error);
          assert.equal(
            pMerge.pledgeMl,
            40_000,
            'RPC unverified initial_pledge === staker_balance must yield to strictly-smaller distinct indexer 40,000 ML'
          );
          assert.equal(pMerge.initialPledgeMl, 40_000);
          assert.equal(pMerge.compoundedPledgeRewardsMl, 15.066917);

          // Bug 3: Corrupted sub-MIN_PLEDGE_ML (< 40k) existing pool repairs cleanly to 40,000 ML preserving rewards
          const pSubMin = eng6f.getState().pools.find((p) => p.poolAddress === poolSubMinAddr)!;
          assert.equal(
            pSubMin.pledgeMl,
            40_000,
            'Sub-MIN_PLEDGE_ML corrupted existing pool (39,999.999999) must repair to 40,000 ML protocol floor'
          );
          assert.equal(
            pSubMin.compoundedPledgeRewardsMl,
            15.066917,
            'Sub-MIN_PLEDGE_ML repair must preserve exact 15.066917 ML compounded rewards (not wipe to 0)'
          );

          // Gap 5: End-to-end 99.99% / 100.01% boundary assertions on all 4 previously shallow-verified server logs!
          includeOpsPoolOnly = true;
          const st6f = eng6f.getState();
          const pOps = st6f.pools.find((p) => p.poolAddress === poolOpsLogsAddr)!;
          // Pause all other pools so Auto-Fill targets Pool #05 cleanly
          for (const p of st6f.pools) {
            if (p.id !== pOps.id) p.state = 'PAUSED_MAINTENANCE';
          }
          await eng6f.probeLiveDaemonWallet();
          // Ensure live wallet lock state is unlocked via probe
          st6f.liveDaemonWallet.walletOpen = true;
          st6f.liveDaemonWallet.walletLocked = false;
          st6f.autopilotEnabled = true;
          st6f.rewardStrategy.mode = 'auto_fill_pools';
          st6f.rewardStrategy.autoFillTargetSaturationPct = 100;
          st6f.rewardStrategy.autoFillMinBatchMl = 10;
          st6f.rewardStrategy.autoFillPoolSelection = 'selected_pool';
          st6f.rewardStrategy.autoFillTargetPoolId = pOps.id;
          pOps.oversaturationThresholdPct = 100;

          const eng6fAny = eng6f as unknown as {
            mainnetAutopilotService: {
              autoFillExistingPoolsUnlocked: () => Promise<{ ok: boolean; stakedMl?: number; error?: string }>;
              deletePendingSelfDelegationTx: (poolAddr: string) => void;
              stepMainnetAutopilot: () => Promise<void>;
            };
          };

          // 1) mainnetAutopilotService.ts:2788 — Auto-Fill stake log at 99.99% sat.
          const afStakeRes = await eng6fAny.mainnetAutopilotService.autoFillExistingPoolsUnlocked();
          assert.equal(afStakeRes.ok, true, `Auto-Fill stake must succeed: ${afStakeRes.error ?? ''}`);
          assert.equal(afStakeRes.stakedMl, 10, 'Auto-Fill should stake exact 10 ML headroom to reach 599,990 ML');
          const afStakeLog = st6f.auditLogs.find((l) => l.summary.includes('Auto-Fill staked +10 ML into Pool #05'));
          assert.ok(afStakeLog, 'Expected Auto-Fill stake audit log');
          assert.ok(
            afStakeLog.summary.includes('(99.99% sat.)'),
            `Auto-Fill stake log must render (99.99% sat.), got: ${afStakeLog.summary}`
          );
          assert.equal(afStakeLog.summary.includes('100.0%') || afStakeLog.summary.includes('%%'), false);

          // 2) orchestratorEngine.ts:5082 — Manual top-up log at 99.99% sat.
          p5DelgDec = '559970'; // 40,000 + 559,970 = 599,970 -> top up +20 ML -> 599,990 ML (99.99% sat.)
          pOps.selfDelegation.stakedMl = 559_970;
          pOps.selfDelegation.pendingRewardsMl = 0;
          eng6fAny.mainnetAutopilotService.deletePendingSelfDelegationTx(pOps.poolAddress);
          const topUpRes = await eng6f.topUpPoolSelfDelegation(pOps.id, 20);
          assert.equal(topUpRes.ok, true, topUpRes.error);
          const topUpLog = st6f.auditLogs.find((l) =>
            l.summary.includes('Topped up Pool #05 self-delegation by +20 ML')
          );
          assert.ok(topUpLog, 'Expected manual top-up audit log');
          assert.ok(
            topUpLog.summary.includes('(99.99% sat.)'),
            `Manual top-up log must render (99.99% sat.), got: ${topUpLog.summary}`
          );
          assert.equal(topUpLog.summary.includes('100.0%') || topUpLog.summary.includes('%%'), false);

          // 3) orchestratorEngine.ts:5607 — Manual unstake log at 99.99% sat.
          p5DelgDec = '560090'; // 40,000 + 560,090 = 600,090 -> unstake 100 ML -> 599,990 ML (99.99% sat.)
          pOps.selfDelegation.stakedMl = 560_090;
          pOps.selfDelegation.pendingRewardsMl = 0;
          eng6fAny.mainnetAutopilotService.deletePendingSelfDelegationTx(pOps.poolAddress);
          const unstakeRes = await eng6f.unstakePoolSelfDelegation(pOps.id, {
            mode: 'partial',
            amountMl: 100,
            destination: 'staging_wallet',
          });
          assert.equal(unstakeRes.ok, true, unstakeRes.error);
          const unstakeLog = st6f.auditLogs.find((l) =>
            l.summary.includes('Unstaked 100 ML self-delegation from Pool #05')
          );
          assert.ok(unstakeLog, 'Expected manual unstake audit log');
          assert.ok(
            unstakeLog.summary.includes('(99.99% sat.)'),
            `Manual unstake log must render (99.99% sat.), got: ${unstakeLog.summary}`
          );
          assert.equal(unstakeLog.summary.includes('100.0%') || unstakeLog.summary.includes('%%'), false);

          // 4) mainnetAutopilotService.ts:2870 — Hold-timer expiry decommission reason at 100.01% sat.
          p5DelgDec = '560103'; // 40,000 + 560,103 = 600,103 ML -> 100.01% sat.
          pOps.selfDelegation.pendingUnstakeTxId = null;
          pOps.selfDelegation.pendingUnstakeKind = null;
          pOps.selfDelegation.pendingUnstakeAmountMl = null;
          pOps.selfDelegation.pendingUnstakeDelegationId = null;
          pOps.selfDelegation.pendingUnstakeDestination = null;
          pOps.selfDelegation.stakedMl = 560_103;
          pOps.selfDelegation.pendingRewardsMl = 0;
          pOps.state = 'OVERSATURATED_HOLD';
          pOps.holdPolicy = { type: 'days', days: 1 };
          pOps.oversaturatedSinceWallMs = Date.now() - 2 * 86_400_000;
          pOps.oversaturationDeadlineMs = Date.now() - 10_000; // already expired!
          await eng6fAny.mainnetAutopilotService.stepMainnetAutopilot();
          const holdExpiryLog = st6f.auditLogs.find(
            (l) =>
              l.summary.includes('Decommissioned Pool #05') &&
              l.detail.includes('Live Mainnet oversaturation hold timer (1d) expired at')
          );
          assert.ok(holdExpiryLog, 'Expected hold-timer expiry decommission audit log');
          assert.ok(
            holdExpiryLog.detail.includes('expired at 100.01% saturation.'),
            `Hold-timer expiry log must render 100.01% saturation, got: ${holdExpiryLog.detail}`
          );
          assert.equal(holdExpiryLog.detail.includes('100.0%') || holdExpiryLog.detail.includes('%%'), false);
        } finally {
          eng6f.dispose();
          await mockWallet6f.close();
          await mockNode6f.close();
          await mockIdx6f.close();
        }
      }

      console.log('  [PASS] Suite 6: Deep adversarial regressions (v1.5.1 sole-pool, IBD, serde ts, 100% own ratio, hetero fail-closed, 12-pool +159.36 ML, duplicate alias no-upward-overwrite, stale-alias/merge/sub-40k & all 99.99%/100.01% server logs)');
    }

    // -------------------------------------------------------------------------
    // SUITE 7: Source hygiene (UTF-8 no BOM, LF-only across all touched files)
    // -------------------------------------------------------------------------
    for (const rel of [
      'src/shared/types.ts',
      'src/server/orchestratorMath.ts',
      'src/server/mintlayerRpc.ts',
      'src/server/mainnetSyncService.ts',
      'src/server/mainnetAutopilotService.ts',
      'src/server/orchestratorEngine.ts',
      'src/server/companionInterop.ts',
      'src/shared/collapsibleSections.ts',
      'src/components/CommandCenter.tsx',
      'src/components/TopSummaryRibbon.tsx',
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
    console.log('  [PASS] Suite 7: LF-only & UTF-8 no-BOM hygiene across all touched files');

    console.log('\nALL 7/7 REWARDS, BLOCK COUNTS & SATURATION ACCURACY SUITES PASSED.');
  } finally {
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
    if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
    if (prevIndexerUrl === undefined) delete process.env.MINTLAYER_INDEXER_URL;
    else process.env.MINTLAYER_INDEXER_URL = prevIndexerUrl;
    if (prevOfflineTestMode === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOfflineTestMode;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock cleanup
    }
  }
}

run().catch((err) => {
  console.error('[FAIL] verify-rewards-blocks-accuracy:', err);
  process.exit(1);
});
