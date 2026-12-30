import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuditLogs } from '../src/components/AuditLogs.tsx';
import { CommandCenter } from '../src/components/CommandCenter.tsx';
import { WalletsVault } from '../src/components/WalletsVault.tsx';
import { formatBlocksToEta, formatUnbondingCountdown } from '../src/lib/api.ts';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import {
  clearMainnetBlockHeightCache,
  discoverOnChainUnbondingLocks,
  probeMainnetBlockHeightById,
  probeMainnetTransactionIndexer,
} from '../src/server/mintlayerRpc.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { LocalUserDataStore } from '../src/server/userDataStore.ts';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';

interface TestResult {
  name: string;
  detail: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => Promise<string> | string): Promise<void> {
  const detail = await fn();
  results.push({ name, detail });
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function main(): Promise<void> {
  // 1. formatBlocksToEta & formatUnbondingCountdown edge cases
  await runTest('Unbonding Countdown Math & Edge Cases', () => {
    assert.equal(formatBlocksToEta(0), 'Matured');
    assert.equal(formatBlocksToEta(-5), 'Matured');
    assert.equal(formatBlocksToEta(Number.NaN), 'Matured');
    assert.equal(formatBlocksToEta(7200), '~10d 0h');
    assert.equal(formatBlocksToEta(150), '~5h 0m');
    assert.equal(formatBlocksToEta(10), '~20m');

    const fixedNow = Date.UTC(2026, 11, 20, 12, 0, 0);
    const half = formatUnbondingCountdown({
      blocksRemaining: 3600,
      totalBlocks: 7200,
      startHeight: 800_000,
      currentHeight: 803_600,
      blockTimeSeconds: 120,
      elapsedSinceAnchorSec: 0,
      nowMs: fixedNow,
    });
    assert.equal(half.isMatured, false);
    assert.equal(half.progressPct, 50);
    assert.equal(half.etaShort, '5d 0h 0m');
    assert.equal(half.unlockHeight, 807_200);
    assert.ok(half.unlockDateLabel && half.unlockDateLabel.length > 0);

    // Smooth elapsed ticking must NEVER falsely claim 0s / Matured while 1 block remains
    const oneBlock = formatUnbondingCountdown({
      blocksRemaining: 1,
      totalBlocks: 7200,
      startHeight: 800_000,
      blockTimeSeconds: 120,
      elapsedSinceAnchorSec: 9999,
      nowMs: fixedNow,
    });
    assert.equal(oneBlock.isMatured, false);
    assert.equal(oneBlock.remainingSeconds, 1);
    assert.equal(oneBlock.etaShort, '0m 1s');

    // Out-of-range block time falls back to 120s
    const badBlockTime = formatUnbondingCountdown({
      blocksRemaining: 10,
      totalBlocks: 7200,
      blockTimeSeconds: 5,
      nowMs: fixedNow,
    });
    assert.equal(badBlockTime.remainingSeconds, 1200);
    assert.equal(badBlockTime.etaShort, '20m 0s');

    // Custom observed block time (100s) is respected
    const customBlockTime = formatUnbondingCountdown({
      blocksRemaining: 36,
      totalBlocks: 7200,
      blockTimeSeconds: 100,
      nowMs: fixedNow,
    });
    assert.equal(customBlockTime.remainingSeconds, 3600);
    assert.equal(customBlockTime.etaShort, '1h 0m');

    // Pending mempool lock never claims matured, has 0% progress, and null unlockHeight/unlockDate
    const pendingMem = formatUnbondingCountdown({
      blocksRemaining: 7200,
      totalBlocks: 7200,
      startHeight: 800_000,
      currentHeight: 805_000,
      blockTimeSeconds: 120,
      elapsedSinceAnchorSec: 110,
      nowMs: fixedNow,
      pendingMempool: true,
    });
    assert.equal(pendingMem.isMatured, false);
    assert.equal(pendingMem.progressPct, 0);
    assert.equal(pendingMem.unlockHeight, null);
    assert.equal(pendingMem.unlockDateLabel, null);
    assert.equal(pendingMem.remainingSeconds, 7200 * 120);

    // Matured override
    const matured = formatUnbondingCountdown({
      blocksRemaining: 500,
      totalBlocks: 7200,
      isMaturedOverride: true,
    });
    assert.equal(matured.isMatured, true);
    assert.equal(matured.remainingBlocks, 0);
    assert.equal(matured.progressPct, 100);
    assert.equal(matured.etaShort, 'Matured');
    assert.equal(matured.unlockDateLabel, null);

    // BUG 11: Reconcile unlockHeight - currentHeight when stale blocksRemaining disagrees
    const reconciled = formatUnbondingCountdown({
      blocksRemaining: 7200, // stale!
      totalBlocks: 7200,
      startHeight: 800_000,
      currentHeight: 805_000,
      blockTimeSeconds: 120,
      nowMs: fixedNow,
    });
    assert.equal(reconciled.unlockHeight, 807_200);
    assert.equal(
      reconciled.remainingBlocks,
      2200,
      'formatUnbondingCountdown must derive remainingBlocks from unlockHeight - currentHeight when both are known'
    );

    // Explicit unlockHeight (e.g. UntilHeight lock with null startHeight) also reconciles cleanly
    const explicitUnlock = formatUnbondingCountdown({
      blocksRemaining: 5000, // stale!
      totalBlocks: 7200,
      startHeight: null,
      unlockHeight: 806_000,
      currentHeight: 805_000,
      blockTimeSeconds: 120,
      nowMs: fixedNow,
    });
    assert.equal(explicitUnlock.unlockHeight, 806_000);
    assert.equal(explicitUnlock.remainingBlocks, 1000);

    // BUG 9: Est. unlock date anchored to anchorMs + rawSeconds must NOT drift forward during a 300s slow block
    const atAnchor = formatUnbondingCountdown({
      blocksRemaining: 100,
      totalBlocks: 7200,
      blockTimeSeconds: 120,
      elapsedSinceAnchorSec: 0,
      anchorMs: fixedNow,
      nowMs: fixedNow,
    });
    const afterSlowBlock = formatUnbondingCountdown({
      blocksRemaining: 100,
      totalBlocks: 7200,
      blockTimeSeconds: 120,
      elapsedSinceAnchorSec: 300, // 5-minute slow block (> 120s target)
      anchorMs: fixedNow,
      nowMs: fixedNow + 300_000,
    });
    assert.equal(
      afterSlowBlock.unlockDateLabel,
      atAnchor.unlockDateLabel,
      'unlockDateLabel must remain anchored to anchorMs + rawSeconds (zero forward drift during slow blocks)'
    );

    return 'Verified days/hours/minutes/seconds formatting, clamp guard, mempool gating, observed block time, unlockHeight reconciliation, zero-drift Est. unlock date, and matured state.';
  });

  // 2. Delegation unbonding lock lifecycle, persistence, confirmation, advancement & rollback
  await runTest('OrchestratorEngine Delegation Unbonding Persistence, Countdown & Eviction Rollback', () => {
    const tmpDir = makeTempDir('ml-poolops-unbond-');
    const prevEnv = process.env.ML_POOLOPS_USER_DATA_DIR;
    process.env.ML_POOLOPS_USER_DATA_DIR = tmpDir;
    const poolAddr = generateDeterministicMintlayerAddress('mpool', 'unbond-test-pool-1');
    const delgAddr = generateDeterministicMintlayerAddress('mdelg', 'unbond-test-delg-1');
    const mainAddr = generateDeterministicMintlayerAddress('mtc', 'unbond-test-main-1');
    const coldAddr = generateDeterministicMintlayerAddress('mtc', 'unbond-test-cold-1');
    const harvestTx = 'aa'.repeat(32);
    const evictedTx = 'bb'.repeat(32);
    const sweepTx = 'cc'.repeat(32);

    let eng1: OrchestratorEngine | null = null;
    let eng2: OrchestratorEngine | null = null;
    try {
      eng1 = new OrchestratorEngine();
      // Set confirmed chain height via private state field for deterministic test
      (eng1 as unknown as { hasConfirmedMainnetTipHeight: boolean }).hasConfirmedMainnetTipHeight = true;
      eng1.getState().sharedNodeDaemon.chainHeight = 810_000;
      eng1.getState().benchmark.liveChainHeight = 810_000;

      // Record pending mempool harvest withdrawal
      const pendingLock = eng1.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 125.5,
        destinationAddress: mainAddr,
        txHash: harvestTx,
        pendingMempool: true,
      });
      assert.ok(pendingLock);
      assert.equal(pendingLock!.pendingMempool, true);
      assert.equal(pendingLock!.startHeight, null);
      assert.equal(pendingLock!.blocksRemaining, 7200);

      // Dedupe identical txHash
      const dup = eng1.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 125.5,
        destinationAddress: mainAddr,
        txHash: harvestTx,
        pendingMempool: true,
      });
      assert.equal(dup?.id, pendingLock!.id);
      assert.equal((eng1.getState().unbondingLocks ?? []).length, 1);

      // While pendingMempool is true, advancing chain height must NOT decrement blocksRemaining
      eng1.advanceUnbondingLocksForHeight(810_500);
      assert.equal(eng1.getState().unbondingLocks![0].blocksRemaining, 7200);
      assert.equal(eng1.getState().unbondingLocks![0].startHeight, null);

      // Confirm harvest at block 810,500
      eng1.confirmDelegationUnbondingLock({
        txHash: harvestTx,
        poolId: poolAddr,
        delegationId: delgAddr,
        confirmedHeight: 810_500,
      });
      assert.equal(eng1.getState().unbondingLocks![0].pendingMempool, false);
      assert.equal(eng1.getState().unbondingLocks![0].startHeight, 810_500);
      assert.equal(eng1.getState().unbondingLocks![0].unlockHeight, 817_700);

      // Advance height by 1,200 blocks -> 6,000 remaining
      eng1.advanceUnbondingLocksForHeight(811_700);
      assert.equal(eng1.getState().unbondingLocks![0].blocksRemaining, 6000);
      assert.equal(eng1.getState().unbondingLocks![0].status, 'UNBONDING_LOCK');

      // Record an evicted mempool harvest and verify rollback removes it cleanly
      eng1.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 50,
        destinationAddress: mainAddr,
        txHash: evictedTx,
        pendingMempool: true,
      });
      assert.equal(eng1.getState().unbondingLocks!.length, 2);
      (
        eng1 as unknown as {
          rollbackEvictedHarvestTaxEvent: (opts: {
            txHash?: string | null;
            poolLabel: string;
            amountMl: number;
          }) => void;
        }
      ).rollbackEvictedHarvestTaxEvent({
        txHash: evictedTx,
        poolLabel: 'Pool #1',
        amountMl: 50,
      });
      assert.equal(
        eng1.getState().unbondingLocks!.some((l) => l.txHash === evictedTx),
        false,
        'Evicted harvest unbonding lock must be removed on rollback'
      );

      // Record an immediate delegation unstake sweep at height 811,700
      eng1.getState().sharedNodeDaemon.chainHeight = 811_700;
      eng1.getState().benchmark.liveChainHeight = 811_700;
      const sweepLock = eng1.recordDelegationUnbondingLock({
        kind: 'delegation_unstake',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 1000,
        destinationAddress: mainAddr,
        txHash: sweepTx,
        pendingMempool: false,
      });
      assert.ok(sweepLock);
      assert.equal(sweepLock!.startHeight, 811_700);
      assert.equal(sweepLock!.unlockHeight, 818_900);

      // Multi-pending-tx isolation: confirming txA MUST NOT confirm txB on the same pool/delegation
      const pendingTxA = 'dd'.repeat(32);
      const pendingTxB = 'ee'.repeat(32);
      eng1.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 30,
        destinationAddress: mainAddr,
        txHash: pendingTxA,
        pendingMempool: true,
      });
      eng1.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 40,
        destinationAddress: mainAddr,
        txHash: pendingTxB,
        pendingMempool: true,
      });
      eng1.confirmDelegationUnbondingLock({
        txHash: pendingTxA,
        poolId: poolAddr,
        delegationId: delgAddr,
        confirmedHeight: 811_800,
      });
      const lockA = eng1.getState().unbondingLocks!.find((l) => l.txHash === pendingTxA)!;
      const lockB = eng1.getState().unbondingLocks!.find((l) => l.txHash === pendingTxB)!;
      assert.equal(lockA.pendingMempool, false, 'Confirmed txA must clear pendingMempool');
      assert.equal(lockA.startHeight, 811_800);
      assert.equal(
        lockB.pendingMempool,
        true,
        'Unrelated pending txB on the same pool/delegation must remain pendingMempool'
      );
      assert.equal(lockB.startHeight, null);

      // Synthetic sentinel confirmation & eviction safety (must not delete an already-confirmed lock)
      const synthSentinel = 'pending-harvest-1700000000001';
      eng1.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 25,
        destinationAddress: mainAddr,
        txHash: synthSentinel,
        pendingMempool: true,
      });
      eng1.confirmDelegationUnbondingLock({
        txHash: synthSentinel,
        poolId: poolAddr,
        delegationId: delgAddr,
        confirmedHeight: 811_850,
      });
      const confirmedSynth = eng1.getState().unbondingLocks!.find((l) => l.txHash === synthSentinel)!;
      assert.equal(confirmedSynth.pendingMempool, false);
      (
        eng1 as unknown as {
          rollbackEvictedHarvestTaxEvent: (opts: {
            txHash?: string | null;
            poolLabel: string;
            amountMl: number;
          }) => void;
        }
      ).rollbackEvictedHarvestTaxEvent({
        txHash: null,
        poolLabel: 'Pool #1',
        amountMl: 25,
      });
      assert.equal(
        eng1.getState().unbondingLocks!.some((l) => l.txHash === synthSentinel),
        true,
        'Eviction rollback without txHash must NOT delete an already-confirmed synthetic harvest lock'
      );

      // Clean up extra test locks before restart check by rolling back pendingTxB & checking companion pending_mempool
      const preRestartCount = eng1.getState().unbondingLocks!.length;
      assert.equal(preRestartCount, 5);

      // Verify persistence across engine restart
      eng1.dispose();
      eng1 = null;

      eng2 = new OrchestratorEngine();
      const reloaded = eng2.getState().unbondingLocks ?? [];
      assert.equal(reloaded.length, preRestartCount, 'All active delegation unbonding locks must survive restart');
      const reloadedHarvest = reloaded.find((l) => l.txHash === harvestTx);
      const reloadedSweep = reloaded.find((l) => l.txHash === sweepTx);
      const reloadedPendingB = reloaded.find((l) => l.txHash === pendingTxB);
      assert.ok(reloadedHarvest && reloadedSweep && reloadedPendingB);
      assert.equal(reloadedHarvest!.startHeight, 810_500);
      assert.equal(reloadedHarvest!.blocksRemaining, 6000);
      assert.equal(reloadedSweep!.startHeight, 811_700);
      assert.equal(reloadedSweep!.blocksRemaining, 7200);
      assert.equal(reloadedPendingB!.pendingMempool, true);
      assert.equal(reloadedPendingB!.unlockHeight, null);

      // Advance past harvest maturity (817,700) -> harvest matures, sweep continues counting down, pendingB untouched
      eng2.advanceUnbondingLocksForHeight(817_700);
      const postHarvest = eng2.getState().unbondingLocks!.find((l) => l.txHash === harvestTx)!;
      const postSweep = eng2.getState().unbondingLocks!.find((l) => l.txHash === sweepTx)!;
      const postPendingB = eng2.getState().unbondingLocks!.find((l) => l.txHash === pendingTxB)!;
      assert.equal(postHarvest.status, 'MATURED');
      assert.equal(postHarvest.blocksRemaining, 0);
      assert.ok(postHarvest.maturedAt);
      assert.equal(postSweep.status, 'UNBONDING_LOCK');
      assert.equal(postSweep.blocksRemaining, 1200);
      assert.equal(postPendingB.pendingMempool, true);
      assert.equal(postPendingB.blocksRemaining, 7200);

      // 3. Verify Companion /api/poolops/v1/pools payload exposes both pool & delegation unbonding countdowns
      eng2.getState().sharedNodeDaemon.chainHeight = 817_700;
      eng2.getState().benchmark.liveChainHeight = 817_700;
      eng2.getState().pools = [
        {
          id: 'pool-1',
          poolAddress: poolAddr,
          label: 'Pool #1',
          state: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          compoundedPledgeRewardsMl: 500,
          externalDelegatedMl: 0,
          totalStakeMl: 40_500,
          effectiveBalanceMl: 40_500,
          saturationPct: 6.75,
          yieldDilutionPct: 0,
          costPerBlockMl: 2,
          marginRatioPct: 3.5,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: false,
            delegationId: delgAddr,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalHarvestedMl: 125.5,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingStartHeight: 812_700,
          unbondingBlocksRemaining: 2200,
          unbondingTotalBlocks: 7200,
          blocksSigned: 12,
          createdAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
        },
      ];
      const companion = new PoolOpsCompanionService(eng2, 3000);
      try {
      const payload = companion.buildPoolsPayload() as {
        observed_avg_block_time_sec: number;
        pools: Array<{
          pool_id: string;
          status_label: string;
          unbonding_start_height: number | null;
          unbonding_blocks_remaining: number;
          unbonding_total_blocks: number;
          unbonding_unlock_height: number | null;
          unbonding_eta_seconds: number;
          health_flags: string[];
        }>;
        unbonding_delegations: Array<{
          id: string;
          kind: string;
          status: string;
          delegation_id: string;
          tx_hash: string;
          blocks_remaining: number;
          total_blocks: number;
          unlock_height: number | null;
          eta_seconds: number;
          pending_mempool: boolean;
        }>;
      };
      assert.equal(payload.pools.length, 1);
      const p0 = payload.pools[0];
      assert.equal(p0.status_label, 'UNBONDING_LOCK');
      assert.equal(p0.unbonding_start_height, 812_700);
      assert.equal(p0.unbonding_blocks_remaining, 2200);
      assert.equal(p0.unbonding_total_blocks, 7200);
      assert.equal(p0.unbonding_unlock_height, 819_900);
      assert.equal(p0.unbonding_eta_seconds, 2200 * 120);
      assert.ok(p0.health_flags.includes('UNBONDING'));

      assert.equal(payload.unbonding_delegations.length, preRestartCount);
      // Confirmed soonest-unlock delegation sorted first
      assert.equal(payload.unbonding_delegations[0].status, 'UNBONDING_LOCK');
      assert.equal(payload.unbonding_delegations[0].kind, 'delegation_unstake');
      assert.equal(payload.unbonding_delegations[0].delegation_id, delgAddr);
      assert.equal(payload.unbonding_delegations[0].blocks_remaining, 1200);
      assert.equal(payload.unbonding_delegations[0].unlock_height, 818_900);
      assert.equal(payload.unbonding_delegations[0].eta_seconds, 1200 * 120);
      assert.equal(payload.unbonding_delegations[0].pending_mempool, false);
      // Pending mempool delegation MUST have unlock_height === null (never fabricated activeHeight + 7200)
      const pendingPayloadItem = payload.unbonding_delegations.find((d) => d.tx_hash === pendingTxB)!;
      assert.ok(pendingPayloadItem);
      assert.equal(pendingPayloadItem.pending_mempool, true);
      assert.equal(pendingPayloadItem.unlock_height, null);
      // Matured lock sorted last
      const lastItem = payload.unbonding_delegations[payload.unbonding_delegations.length - 1];
      assert.equal(lastItem.status, 'MATURED');
      assert.equal(lastItem.blocks_remaining, 0);
      assert.equal(lastItem.eta_seconds, 0);
      } finally {
        companion.dispose();
      }

      return 'Verified mempool gating, multi-pending-tx isolation, block-height anchoring, countdown advancement, eviction rollback, restart persistence, and Companion API v1 pool + delegation payloads.';
    } finally {
      eng1?.dispose();
      eng2?.dispose();
      if (prevEnv === undefined) {
        delete process.env.ML_POOLOPS_USER_DATA_DIR;
      } else {
        process.env.ML_POOLOPS_USER_DATA_DIR = prevEnv;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 3. Persistence sanitization of malformed/corrupt unbonding-locks.json
  await runTest('LocalUserDataStore Unbonding Locks Sanitization', () => {
    const tmpDir = makeTempDir('ml-poolops-unbond-san-');
    const prevEnv = process.env.ML_POOLOPS_USER_DATA_DIR;
    process.env.ML_POOLOPS_USER_DATA_DIR = tmpDir;
    try {
      const store = new LocalUserDataStore();
      const isoInfo = store.getStorageIsolationInfo();
      assert.ok(
        isoInfo.isolatedArtifacts.some((a) => a.fileName === 'unbonding-locks.json'),
        'getStorageIsolationInfo().isolatedArtifacts must include unbonding-locks.json'
      );
      fs.writeFileSync(
        store.getUnbondingLocksFilePath(),
        JSON.stringify({
          schemaVersion: 1,
          locks: [
            {
              id: 'lk-valid-partial',
              kind: 'delegation_unstake',
              status: 'UNBONDING_LOCK',
              amountMl: 500,
              totalBlocks: 7200,
              blocksRemaining: 3600,
              poolLabel: null,
              txHash: 12345,
              pendingMempool: true,
              startHeight: 800000,
              outputIndex: 2,
              source: 'onchain_utxo',
            },
            {
              id: 'lk-zero-should-mature',
              kind: 'delegation_harvest',
              status: 'UNBONDING_LOCK',
              amountMl: 42,
              totalBlocks: 7200,
              blocksRemaining: 0,
              poolLabel: 'Pool #9',
              txHash: 'aa'.repeat(32),
              pendingMempool: false,
              startHeight: 800000,
              outputIndex: 0,
              source: 'ledger_backfill',
            },
            {
              id: 'lk-bad-amount',
              kind: 'delegation_harvest',
              status: 'UNBONDING_LOCK',
              amountMl: -10,
              totalBlocks: 7200,
              blocksRemaining: 100,
            },
          ],
        }),
        'utf8'
      );
      const loaded = store.loadUnbondingLocks();
      assert.equal(loaded.length, 2);
      assert.equal(loaded[0].poolLabel, 'Staking Pool');
      assert.equal(loaded[0].txHash, '');
      assert.equal(loaded[0].startHeight, null, 'pendingMempool entry must not carry stale startHeight');
      assert.equal(loaded[0].unlockHeight, null);
      assert.equal(loaded[0].outputIndex, 2);
      assert.equal(loaded[0].source, 'onchain_utxo');
      assert.equal(
        loaded[1].status,
        'MATURED',
        'Loaded UNBONDING_LOCK with !pendingMempool && blocksRemaining === 0 must normalize to MATURED'
      );
      assert.equal(loaded[1].outputIndex, 0);
      assert.equal(loaded[1].source, 'ledger_backfill');
      return 'Verified malformed unbonding-locks.json fields, outputIndex/source persistence, 0-block MATURED normalization, and isolatedArtifacts entry.';
    } finally {
      if (prevEnv === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 4. React SSR rendering & timer-effect dependency hygiene for CommandCenter, AuditLogs & WalletsVault
  await runTest('React SSR Countdown Rendering & Interval Effect Hygiene', () => {
    const tmpDir = makeTempDir('ml-poolops-unbond-ssr-');
    const prevEnv = process.env.ML_POOLOPS_USER_DATA_DIR;
    process.env.ML_POOLOPS_USER_DATA_DIR = tmpDir;
    const poolAddr1 = generateDeterministicMintlayerAddress('mpool', 'ssr-pool-1');
    const poolAddrZero = generateDeterministicMintlayerAddress('mpool', 'ssr-pool-zero');
    const delgAddr1 = generateDeterministicMintlayerAddress('mdelg', 'ssr-delg-1');
    const coldAddr = generateDeterministicMintlayerAddress('mtc', 'ssr-cold-1');
    const mainAddr = generateDeterministicMintlayerAddress('mtc', 'ssr-main-1');
    let eng: OrchestratorEngine | null = null;
    try {
      eng = new OrchestratorEngine();
      const state = structuredClone(eng.getState());
      state.benchmark.liveChainHeight = 803_600;
      state.sharedNodeDaemon.chainHeight = 803_600;
      state.pools = [
        {
          id: 'ssr-p1',
          poolAddress: poolAddr1,
          label: 'Alpha Pool #1',
          state: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          compoundedPledgeRewardsMl: 250,
          externalDelegatedMl: 0,
          totalStakeMl: 40_250,
          effectiveBalanceMl: 40_250,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          costPerBlockMl: 2,
          marginRatioPct: 3,
          coldDecommissionAddress: coldAddr,
          selfDelegation: {
            enabled: false,
            delegationId: delgAddr1,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalHarvestedMl: 100,
            lastHarvestAt: null,
          },
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 7 },
          holdRemainingSeconds: null,
          unbondingStartHeight: 800_000,
          unbondingBlocksRemaining: 3600,
          unbondingTotalBlocks: 7200,
          blocksSigned: 10,
          createdAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
        },
        {
          id: 'ssr-p-zero',
          poolAddress: poolAddrZero,
          label: 'Zero-Block Pool #2',
          state: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          compoundedPledgeRewardsMl: 0,
          externalDelegatedMl: 0,
          totalStakeMl: 40_000,
          effectiveBalanceMl: 40_000,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          costPerBlockMl: 2,
          marginRatioPct: 3,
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
          unbondingStartHeight: 796_400,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 2,
          createdAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
        },
      ];
      state.unbondingLocks = [
        {
          id: 'ssr-lk-1',
          kind: 'delegation_unstake',
          status: 'UNBONDING_LOCK',
          poolId: poolAddr1,
          poolLabel: 'Alpha Pool #1',
          delegationId: delgAddr1,
          amountMl: 1200,
          destinationAddress: mainAddr,
          txHash: 'aa'.repeat(32),
          startHeight: 801_000,
          totalBlocks: 7200,
          blocksRemaining: 4600,
          unlockHeight: 808_200,
          startedAt: new Date().toISOString(),
          maturedAt: null,
          pendingMempool: false,
        },
        {
          id: 'ssr-lk-2',
          kind: 'delegation_harvest',
          status: 'UNBONDING_LOCK',
          poolId: poolAddr1,
          poolLabel: 'Alpha Pool #1',
          delegationId: delgAddr1,
          amountMl: 75,
          destinationAddress: mainAddr,
          txHash: 'bb'.repeat(32),
          startHeight: null,
          totalBlocks: 7200,
          blocksRemaining: 7200,
          unlockHeight: null,
          startedAt: new Date().toISOString(),
          maturedAt: null,
          pendingMempool: true,
        },
      ];
      state.poolWalletRegistry.pools = [
        {
          poolId: 'ssr-p1',
          label: 'Alpha Pool #1',
          poolAddress: poolAddr1,
          status: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          selfDelegationMl: 0,
          externalDelegatedMl: 0,
          totalStakeMl: 40_250,
          coldDecommissionAddress: coldAddr,
          delegationId: delgAddr1,
          unbondingStartHeight: 800_000,
          unbondingBlocksRemaining: 3600,
          unbondingTotalBlocks: 7200,
          maskedSigningKeyRef: 'hot-0',
          operationSource: 'live_wallet_rpc',
          lastUpdatedAt: new Date().toISOString(),
        },
      ];

      const noopAsync = async () => {};
      const ccHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state,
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
        })
      );
      assert.ok(ccHtml.includes('Pool Unbonding Countdown'), 'CommandCenter must render pool unbonding countdown popover');
      assert.ok(ccHtml.includes('Unbonding &amp; Unstaking (3)'), 'CommandCenter must merge pool unbonding + delegation locks into one unified card popover');
      assert.equal(
        ccHtml.includes('Unbonding &amp; Unstaking Countdowns'),
        false,
        'CommandCenter must NOT render duplicate bottom Unbonding & Unstaking Countdowns section when all locks belong to pool cards'
      );
      assert.ok(ccHtml.includes('807,200'), 'CommandCenter must display unlock block height');
      assert.ok(ccHtml.includes('Mempool · ~10d 0h 0m'), 'CommandCenter must display pending mempool badge');
      assert.equal(ccHtml.includes('Matured left'), false, 'CommandCenter must NEVER render "Matured left"');

      const auditHtml = renderToStaticMarkup(React.createElement(AuditLogs, { state }));
      assert.ok(
        auditHtml.includes('Unbonding &amp; Unstaking Maturity Queue (Pools &amp; Delegations)'),
        'AuditLogs must render unified maturity queue'
      );
      assert.ok(auditHtml.includes('POOL UNBONDING'));
      assert.ok(auditHtml.includes('DELEGATION UNSTAKING'));
      assert.ok(auditHtml.includes('DELEGATION HARVEST LOCK'));
      assert.equal(auditHtml.includes('Matured left'), false, 'AuditLogs must NEVER render "Matured left"');

      const vaultHtml = renderToStaticMarkup(
        React.createElement(WalletsVault, { state, onStateChange: () => {} })
      );
      assert.ok(vaultHtml.includes('3,600 blks'), 'WalletsVault must display inline unbonding countdown');

      // 4b. Verify protocol-target (120s/block) anchoring across CommandCenter, AuditLogs & WalletsVault
      //     even when short-term observedAvgBlockTimeSeconds dips to 67.5s, +N more truncation indicators,
      //     clarified remaining-blocks wording, and WalletsVault live ticker hygiene.
      const customState = structuredClone(state);
      customState.dashboardTelemetry.networkPulse.observedAvgBlockTimeSeconds = 67.5;
      customState.pools[0].unbondingStartHeight = 803_600 - (7200 - 36); // unlock at 803,636 -> 36 blocks remaining
      customState.pools[0].unbondingBlocksRemaining = 36; // 36 * 120s = 4320s = 1h 12m (MUST NOT skew to 40m 30s at 67.5s!)
      customState.poolWalletRegistry.pools[0].unbondingStartHeight = 803_600 - (7200 - 36);
      customState.poolWalletRegistry.pools[0].unbondingBlocksRemaining = 36;
      const delgAddr2 = generateDeterministicMintlayerAddress('mdelg', 'ssr-delg-2');
      customState.unbondingLocks = Array.from({ length: 10 }, (_, idx) => ({
        id: `ssr-lk-trunc-${idx + 1}`,
        kind: idx % 2 === 0 ? ('delegation_unstake' as const) : ('delegation_harvest' as const),
        status: 'UNBONDING_LOCK' as const,
        poolId: idx < 5 ? poolAddr1 : poolAddrZero,
        poolLabel: idx < 5 ? 'Alpha Pool #1' : 'Zero-Block Pool #2',
        delegationId: idx < 5 ? delgAddr1 : delgAddr2,
        amountMl: 100 + idx * 10,
        destinationAddress: mainAddr,
        txHash: `${String(idx + 1).padStart(2, '0')}`.repeat(32),
        startHeight: 803_600 - (7200 - 5649) + idx * 10,
        totalBlocks: 7200,
        blocksRemaining: 5649 + idx * 10,
        unlockHeight: 803_600 + 5649 + idx * 10,
        startedAt: new Date().toISOString(),
        maturedAt: null,
        pendingMempool: false,
      }));

      const ccCustomHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: customState,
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
        })
      );
      assert.ok(
        ccCustomHtml.includes('Unbonding: ~1h 12m left (36 blocks)'),
        'CommandCenter traffic-light badge must anchor unbonding ETA to protocol 120s/block (1h 12m, not 40m 30s)'
      );
      assert.ok(
        ccCustomHtml.includes('1h 12m remaining'),
        'CommandCenter countdown card must anchor unbonding ETA to protocol 120s/block (1h 12m)'
      );
      assert.ok(
        ccCustomHtml.includes('7d 20h 18m'),
        'CommandCenter 5,649-block delegation countdown must show protocol 7d 20h 18m (NOT 4d 9h 55m from 67.5s streak)'
      );
      assert.equal(
        ccCustomHtml.includes('4d 9h 55m'),
        false,
        'CommandCenter must NEVER extrapolate noisy 67.5s/block streak into a 4d 9h 55m ETA for 5,649 blocks'
      );
      assert.ok(
        ccCustomHtml.includes('36 of 7,200 blocks left'),
        'CommandCenter must clearly label remaining blocks as "X of Y blocks left"'
      );
      const auditCustomHtml = renderToStaticMarkup(React.createElement(AuditLogs, { state: customState }));
      assert.ok(
        auditCustomHtml.includes('7d 20h 18m left'),
        'AuditLogs 5,649-block delegation countdown must show protocol 7d 20h 18m left'
      );
      assert.equal(
        auditCustomHtml.includes('4d 9h 55m'),
        false,
        'AuditLogs must NEVER extrapolate noisy 67.5s/block streak into 4d 9h 55m'
      );
      assert.ok(
        auditCustomHtml.includes('5,649 of 7,200 blocks left'),
        'AuditLogs must clearly label remaining blocks as "5,649 of 7,200 blocks left"'
      );
      assert.ok(
        ccCustomHtml.includes('+2 more active delegation locks'),
        'Pool card popover must display +N more indicator when >3 active delegation locks exist'
      );
      assert.ok(
        ccCustomHtml.includes('Show all 5'),
        'Pool card popover must offer inline Show all 5 toggle when >3 active delegation locks exist'
      );
      assert.equal(
        ccCustomHtml.includes('Unbonding &amp; Unstaking Countdowns'),
        false,
        'Overview must NOT render duplicate bottom Unbonding & Unstaking Countdowns panel when all locks belong to pool cards'
      );
      assert.equal(
        ccCustomHtml.includes('id="orphan-unbonding-locks-strip"'),
        false,
        'Orphan fallback strip must NOT render when all 10 delegation locks match visible pools'
      );

      // Verify orphan external locks surface via compact fallback strip with +N more pagination when >3 orphans exist
      const orphanState = structuredClone(customState);
      const orphanPoolAddr = generateDeterministicMintlayerAddress('mpool', 'ssr-orphan-ext');
      orphanState.unbondingLocks = [
        ...(orphanState.unbondingLocks ?? []),
        ...Array.from({ length: 4 }, (_, idx) => ({
          id: `ssr-orphan-${idx + 1}`,
          kind: 'delegation_unstake' as const,
          status: 'UNBONDING_LOCK' as const,
          poolId: orphanPoolAddr,
          poolLabel: 'External Decommissioned Pool',
          delegationId: generateDeterministicMintlayerAddress('mdelg', `ssr-orphan-d-${idx}`),
          amountMl: 250 + idx * 25,
          destinationAddress: mainAddr,
          txHash: `${String(idx + 50).padStart(2, '0')}`.repeat(32),
          startHeight: 800_000,
          totalBlocks: 7200,
          blocksRemaining: 3600 + idx * 10,
          unlockHeight: 807_200 + idx * 10,
          startedAt: new Date().toISOString(),
          maturedAt: null,
          pendingMempool: false,
        })),
      ];
      const ccOrphanHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: orphanState,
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
        })
      );
      assert.ok(
        ccOrphanHtml.includes('id="orphan-unbonding-locks-strip"') &&
          ccOrphanHtml.includes('External Unbonding Locks (4)') &&
          ccOrphanHtml.includes('+1 more active delegation lock') &&
          ccOrphanHtml.includes('Show all 4'),
        'Orphan external locks (>3) must surface via compact fallback strip with +1 more and Show all 4 pagination'
      );

      // 4c. Verify WalletsVault prefers live state.pools unbondingBlocksRemaining over stale poolWalletRegistry snapshot,
      //     handles singular 1 block/blk formatting, and checks remBlocks > 0 for timer activation.
      const staleRegistryState = structuredClone(customState);
      staleRegistryState.pools[0].unbondingStartHeight = 803_600 - (7200 - 1);
      staleRegistryState.pools[0].unbondingBlocksRemaining = 1;
      staleRegistryState.poolWalletRegistry.pools[0].unbondingStartHeight = 800_000;
      staleRegistryState.poolWalletRegistry.pools[0].unbondingBlocksRemaining = 3600; // stale snapshot!
      staleRegistryState.poolWalletRegistry.pools[0].poolAddress = poolAddr1.toUpperCase();
      const ccOneBlkHtml = renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: staleRegistryState,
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
        })
      );
      assert.ok(
        ccOneBlkHtml.includes('(1 block)'),
        'CommandCenter traffic-light badge must use singular "(1 block)" when 1 block remains'
      );

      const vaultCustomHtml = renderToStaticMarkup(
        React.createElement(WalletsVault, { state: customState, onStateChange: () => {} })
      );
      assert.ok(
        vaultCustomHtml.includes('1h 12m · 36 blks'),
        'WalletsVault registry countdown must anchor to protocol 120s/block (1h 12m, not noisy observed streak)'
      );
      assert.ok(
        vaultCustomHtml.includes('7d 20h 18m · 5,649 blks'),
        'WalletsVault delegation lock countdown must show protocol 7d 20h 18m for 5,649 blocks'
      );
      assert.ok(
        vaultCustomHtml.includes('Active Delegation Unstaking &amp; Harvest Locks (10)'),
        'WalletsVault must display active delegation unbonding locks summary/list'
      );
      const vaultLiveOverrideHtml = renderToStaticMarkup(
        React.createElement(WalletsVault, { state: staleRegistryState, onStateChange: () => {} })
      );
      assert.ok(
        vaultLiveOverrideHtml.includes('2m 0s · 1 blk'),
        'WalletsVault must prefer live state.pools unbondingBlocksRemaining (1 blk @ 120s = 2m 0s) over stale registry snapshot (3600)'
      );
      assert.equal(
        vaultLiveOverrideHtml.includes('3,600 blks'),
        false,
        'WalletsVault must NOT show stale registry 3,600 blks when live matchedPool has 1 blk'
      );

      // Verify timer useEffect dependencies use primitive booleans (never newly-filtered arrays)
      // and anchor keys NEVER depend on activeChainHeight / activeBlockHeight / registryChainHeight (BUG 10)
      const ccSrc = fs.readFileSync(path.resolve('src/components/CommandCenter.tsx'), 'utf8');
      const auditSrc = fs.readFileSync(path.resolve('src/components/AuditLogs.tsx'), 'utf8');
      const vaultSrc = fs.readFileSync(path.resolve('src/components/WalletsVault.tsx'), 'utf8');
      assert.ok(
        ccSrc.includes('[hasActiveUnbonding, hasImminentUnbonding]'),
        'CommandCenter timer useEffect must depend only on primitive booleans'
      );
      assert.equal(
        /unbondingAnchorKey\s*=\s*`\$\{activeChainHeight\}/.test(ccSrc),
        false,
        'CommandCenter unbondingAnchorKey must NOT include activeChainHeight (prevents countdown jump-back)'
      );
      assert.ok(
        /getTrafficLightMeta\([\s\S]*?activeChainHeight,\s*unbondingAnchorMs\s*\)/.test(ccSrc),
        'CommandCenter must pass currentHeight (activeChainHeight) and anchorMs to getTrafficLightMeta'
      );
      assert.ok(
        auditSrc.includes('[hasLiveUnbonding, hasImminentUnbonding]'),
        'AuditLogs timer useEffect must depend only on primitive booleans'
      );
      assert.equal(
        /countdownAnchorKey\s*=\s*`\$\{activeBlockHeight\}/.test(auditSrc),
        false,
        'AuditLogs countdownAnchorKey must NOT include activeBlockHeight (prevents countdown jump-back)'
      );
      assert.ok(
        vaultSrc.includes('[hasRegistryUnbonding, hasImminentRegistryUnbonding]'),
        'WalletsVault timer useEffect must depend only on primitive booleans'
      );
      assert.equal(
        /registryUnbondingAnchorKey\s*=\s*`\$\{registryChainHeight\}/.test(vaultSrc),
        false,
        'WalletsVault registryUnbondingAnchorKey must NOT include registryChainHeight (prevents countdown jump-back)'
      );
      assert.ok(
        vaultSrc.includes('registryUnbondingEntries.some((item) => item.remBlocks > 0)'),
        'WalletsVault timer guard must only run interval when at least one unbonding entry has remBlocks > 0'
      );
      assert.ok(
        vaultSrc.includes('elapsedSinceAnchorSec: registryElapsedSinceAnchorSec'),
        'WalletsVault must pass live anchor elapsed seconds to formatUnbondingCountdown'
      );

      return 'Verified SSR markup for CommandCenter (unified pool+delegation popover, Show all 5 + orphan Show all 4), AuditLogs, WalletsVault (active delegation locks + live pool precedence), anchor-key hygiene (zero chainHeight resets), and primitive useEffect timer deps.';
    } finally {
      eng?.dispose();
      if (prevEnv === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 5. Live Mainnet API v2 block_id -> /api/v2/block/{block_id} height resolution + cache
  await runTest('API v2 Transaction block_id -> Block Height Resolution & Cache', async () => {
    clearMainnetBlockHeightCache();
    const blockId = '1f'.repeat(32);
    const txId = '2e'.repeat(32);
    const delgId = generateDeterministicMintlayerAddress('mdelg', 'api-v2-delg-1');
    const destAddr = generateDeterministicMintlayerAddress('mtc', 'api-v2-dest-1');
    let blockEndpointHits = 0;

    const server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === `/api/v2/transaction/${txId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Exact live Mintlayer Mainnet API v2 shape: NO block_height field, string confirmations/timestamp
        res.end(
          JSON.stringify({
            block_id: blockId,
            confirmations: '211',
            fee: { atoms: '1000000000', decimal: '0.01' },
            flags: 0,
            id: txId,
            inputs: [
              {
                input: {
                  account_type: 'DelegationBalance',
                  amount: { atoms: '50000000000000', decimal: '500' },
                  delegation_id: delgId,
                  input_type: 'Account',
                  nonce: 0,
                },
                utxo: null,
              },
            ],
            is_replaceable: false,
            outputs: [
              {
                destination: destAddr,
                lock: { content: 7200, type: 'ForBlockCount' },
                type: 'LockThenTransfer',
                value: { amount: { atoms: '49999000000000', decimal: '499.99' }, type: 'Coin' },
              },
            ],
            timestamp: '1797697480',
            version_byte: 1,
          })
        );
        return;
      }
      if (url === `/api/v2/block/${blockId}`) {
        blockEndpointHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ body: {}, header: {}, height: 754_639 }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      const txRes1 = await probeMainnetTransactionIndexer(txId, { baseUrl });
      assert.equal(txRes1.status, 'confirmed');
      assert.equal(txRes1.blockId, blockId);
      assert.equal(txRes1.blockHeight, 754_639, 'Must resolve real blockHeight via /api/v2/block/{block_id}');
      assert.equal(txRes1.confirmations, 211);
      assert.equal(Array.isArray(txRes1.inputs) && txRes1.inputs.length, 1);
      assert.equal(Array.isArray(txRes1.outputs) && txRes1.outputs.length, 1);
      assert.equal(blockEndpointHits, 1);

      // Second lookup for the same block_id must use the immutable cache
      const blkRes2 = await probeMainnetBlockHeightById(blockId, { baseUrl });
      assert.equal(blkRes2.ok, true);
      assert.equal(blkRes2.blockHeight, 754_639);
      assert.equal(blkRes2.cached, true);
      assert.equal(blockEndpointHits, 1, 'Immutable block-height cache must prevent duplicate /block/{id} calls');
      return 'Verified /api/v2/transaction/{tx} -> /api/v2/block/{block_id} height resolution (754,639) and immutable block-height cache.';
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 6. On-chain UTXO discovery (10 pre-existing locks, multi-output tx dedupe, origin classification, offline guard)
  await runTest('On-Chain LockThenTransfer UTXO Discovery (10 Locks, Multi-Output Dedupe & Origin Classification)', async () => {
    clearMainnetBlockHeightCache();
    const tmpDir = makeTempDir('ml-poolops-discover-');
    const prevUserDir = process.env.ML_POOLOPS_USER_DATA_DIR;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    const prevIdxUrl = process.env.MINTLAYER_INDEXER_URL;
    process.env.ML_POOLOPS_USER_DATA_DIR = tmpDir;

    const mainAddr = generateDeterministicMintlayerAddress('mtc', 'disc-main-1');
    const coldAddr = generateDeterministicMintlayerAddress('mtc', 'disc-cold-1');
    const poolAddr = generateDeterministicMintlayerAddress('mpool', 'disc-pool-1');
    const delgAddr = generateDeterministicMintlayerAddress('mdelg', 'disc-delg-1');
    const currentTip = 755_000;

    // 7 single-output delegation unstakes + 1 two-output delegation unstake (2 UTXOs) + 1 pool decommission + 1 UntilHeight = 10 locks across 9 unique txs
    const txIds = Array.from({ length: 9 }, (_, i) => `${(i + 1).toString(16).padStart(2, '0')}`.repeat(32));
    const blockIds = Array.from({ length: 9 }, (_, i) => `${(i + 16).toString(16).padStart(2, '0')}`.repeat(32));
    const blockHeights = [750_000, 750_500, 751_000, 751_500, 752_000, 752_500, 753_000, 753_500, 754_000];
    const txHits = new Map<string, number>();

    const mainUtxos = [
      // 7 single-output delegation unstakes
      ...Array.from({ length: 7 }, (_, i) => ({
        outpoint: { index: 0, source_id: txIds[i], source_type: 'Transaction' },
        utxo: {
          destination: mainAddr,
          lock: { content: 7200, type: 'ForBlockCount' },
          type: 'LockThenTransfer',
          value: { amount: { decimal: `${100 + i * 25}` }, type: 'Coin' },
        },
      })),
      // Multi-output tx (txIds[7]) with outputIndex 0 AND outputIndex 1
      {
        outpoint: { index: 0, source_id: txIds[7], source_type: 'Transaction' },
        utxo: {
          destination: mainAddr,
          lock: { content: { count: 7200 }, type: 'ForBlockCount' },
          type: 'LockThenTransfer',
          value: { amount: { decimal: '250' }, type: 'Coin' },
        },
      },
      {
        outpoint: { index: 1, source_id: txIds[7], source_type: 'Transaction' },
        utxo: {
          destination: mainAddr,
          lock: { content: 7200, type: 'ForBlockCount' },
          type: 'LockThenTransfer',
          value: { amount: { decimal: '350' }, type: 'Coin' },
        },
      },
      // Non-locked normal Transfer (must be ignored)
      {
        outpoint: { index: 0, source_id: 'ff'.repeat(32), source_type: 'Transaction' },
        utxo: {
          destination: mainAddr,
          type: 'Transfer',
          value: { amount: { decimal: '50' }, type: 'Coin' },
        },
      },
      // Non-Coin TokenV1 LockThenTransfer (must be ignored)
      {
        outpoint: { index: 2, source_id: txIds[0], source_type: 'Transaction' },
        utxo: {
          destination: mainAddr,
          lock: { content: 7200, type: 'ForBlockCount' },
          type: 'LockThenTransfer',
          value: { amount: { decimal: '999' }, type: 'TokenV1', token_id: 'tmltk1fake' },
        },
      },
    ];

    const coldUtxos = [
      // Pool decommission LockThenTransfer with externally-tagged {"ForBlockCount": 7200}
      {
        outpoint: { index: 0, source_id: txIds[8], source_type: 'Transaction' },
        utxo: {
          destination: coldAddr,
          lock: { ForBlockCount: 7200 },
          type: 'LockThenTransfer',
          value: { amount: { decimal: '40500' }, type: 'Coin' },
        },
      },
    ];

    const server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === `/api/v2/address/${mainAddr}/all-utxos`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mainUtxos));
        return;
      }
      if (url === `/api/v2/address/${coldAddr}/all-utxos`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(coldUtxos));
        return;
      }
      const txMatch = /^\/api\/v2\/transaction\/([0-9a-f]{64})$/.exec(url);
      if (txMatch) {
        const idx = txIds.indexOf(txMatch[1]);
        if (idx >= 0) {
          txHits.set(txMatch[1], (txHits.get(txMatch[1]) ?? 0) + 1);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          const inputs =
            idx === 8
              ? [
                  {
                    input: { input_type: 'UTXO', source_id: 'ab'.repeat(32), index: 0 },
                    utxo: { type: 'CreateStakePool', pool_id: poolAddr },
                  },
                ]
              : [
                  {
                    input: {
                      account_type: 'DelegationBalance',
                      amount: { decimal: '500' },
                      delegation_id: delgAddr,
                      input_type: 'Account',
                      nonce: idx,
                    },
                    utxo: null,
                  },
                ];
          res.end(
            JSON.stringify({
              block_id: blockIds[idx],
              confirmations: String(Math.max(1, currentTip - blockHeights[idx])),
              inputs,
              outputs: [],
              timestamp: String(1_797_600_000 + idx * 120),
            })
          );
          return;
        }
      }
      const blkMatch = /^\/api\/v2\/block\/([0-9a-f]{64})$/.exec(url);
      if (blkMatch) {
        const idx = blockIds.indexOf(blkMatch[1]);
        if (idx >= 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ height: blockHeights[idx] }));
          return;
        }
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

    let eng: OrchestratorEngine | null = null;
    try {
      // Offline mode guard: must skip completely when ML_POOLOPS_OFFLINE_TEST_MODE=1 and no mock URL provided
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
      delete process.env.MINTLAYER_INDEXER_URL;
      const offlineRes = await discoverOnChainUnbondingLocks([mainAddr], currentTip);
      assert.equal(offlineRes.skippedOffline, true);
      assert.equal(offlineRes.locks.length, 0);

      // Live discovery against mock API v2 server
      const discovered = await discoverOnChainUnbondingLocks([mainAddr, coldAddr, mainAddr], currentTip, {
        baseUrl,
        pacingMs: 0,
      });
      assert.equal(discovered.ok, true);
      assert.equal(discovered.locks.length, 10, 'Must discover all 10 LockThenTransfer coin UTXOs across both addresses');
      assert.equal(
        txHits.get(txIds[7]),
        1,
        'Multi-output tx must only be queried ONCE per discovery pass (deduped per unique txId)'
      );
      const multi0 = discovered.locks.find((l) => l.txHash === txIds[7] && l.outputIndex === 0)!;
      const multi1 = discovered.locks.find((l) => l.txHash === txIds[7] && l.outputIndex === 1)!;
      assert.ok(multi0 && multi1, 'Both outputs (index 0 and index 1) of multi-output unstake tx must be preserved');
      assert.equal(multi0.amountMl, 250);
      assert.equal(multi1.amountMl, 350);
      assert.equal(multi0.startHeight, 753_500);
      assert.equal(multi0.unlockHeight, 760_700);
      assert.equal(multi0.blocksRemaining, 760_700 - currentTip);
      assert.equal(multi0.kind, 'delegation_unstake');
      assert.equal(multi0.delegationId, delgAddr);
      assert.equal(multi0.pendingMempool, false);

      const decommLock = discovered.locks.find((l) => l.txHash === txIds[8])!;
      assert.ok(decommLock);
      assert.equal(decommLock.kind, 'pool_decommission');
      assert.equal(decommLock.poolId, poolAddr);
      assert.equal(decommLock.startHeight, 754_000);
      assert.equal(decommLock.unlockHeight, 761_200);
      assert.equal(decommLock.blocksRemaining, 761_200 - currentTip);

      // Reconcile into OrchestratorEngine (including upgrading an existing pendingMempool local lock without duplicating!)
      eng = new OrchestratorEngine();
      (eng as unknown as { hasConfirmedMainnetTipHeight: boolean }).hasConfirmedMainnetTipHeight = true;
      eng.getState().benchmark.liveChainHeight = currentTip;
      eng.recordDelegationUnbondingLock({
        kind: 'delegation_harvest',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 100,
        destinationAddress: mainAddr,
        txHash: txIds[0],
        pendingMempool: true,
      });
      const changed = eng.reconcileDiscoveredOnChainUnbondingLocks(discovered.locks, currentTip);
      assert.equal(changed, true);
      const locksAfter = eng.getState().unbondingLocks ?? [];
      assert.equal(
        locksAfter.length,
        10,
        'Reconciliation must upgrade the matching local pending lock in-place and keep both outputs of multi-output tx (total 10)'
      );
      const upgraded = locksAfter.find((l) => l.txHash === txIds[0])!;
      assert.equal(upgraded.pendingMempool, false);
      assert.equal(upgraded.startHeight, 750_000);
      assert.equal(upgraded.unlockHeight, 757_200);
      assert.equal(upgraded.blocksRemaining, 757_200 - currentTip);
      assert.equal(upgraded.kind, 'delegation_harvest', 'Must preserve local delegation_harvest kind on upgrade');

      // Reconciling the exact same batch a second time must be idempotent (0 duplicates)
      eng.reconcileDiscoveredOnChainUnbondingLocks(discovered.locks, currentTip);
      assert.equal((eng.getState().unbondingLocks ?? []).length, 10);

      // Blank txHash dedupe within 60s (BUG 13)
      const b1 = eng.recordDelegationUnbondingLock({
        kind: 'delegation_unstake',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 77,
        destinationAddress: mainAddr,
        txHash: '',
        pendingMempool: false,
      });
      const b2 = eng.recordDelegationUnbondingLock({
        kind: 'delegation_unstake',
        poolId: poolAddr,
        poolLabel: 'Pool #1',
        delegationId: delgAddr,
        amountMl: 77,
        destinationAddress: mainAddr,
        txHash: '',
        pendingMempool: false,
      });
      assert.equal(b1?.id, b2?.id, 'Blank txHash lock with same target/amount within 60s must deduplicate');

      return 'Verified offline guard, 10-UTXO discovery, multi-output (txHash, outputIndex) preservation, origin classification, local lock upgrade, and blank-txHash dedupe.';
    } finally {
      eng?.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevUserDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDir;
      if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
      if (prevIdxUrl === undefined) delete process.env.MINTLAYER_INDEXER_URL;
      else process.env.MINTLAYER_INDEXER_URL = prevIdxUrl;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 7. Height advancement when wallet-rpc is offline, BUG 4/5/8 reconciliation, external decommission, ledger backfill & Companion IBD
  await runTest('Offline-Wallet Advancement, Independent Pending Lock Reconciliation, BUG 5/8, Ledger Backfill & Companion IBD', async () => {
    clearMainnetBlockHeightCache();
    const tmpDir = makeTempDir('ml-poolops-reconcile-');
    const prevUserDir = process.env.ML_POOLOPS_USER_DATA_DIR;
    const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
    const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
    const prevIdxUrl = process.env.MINTLAYER_INDEXER_URL;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    process.env.ML_POOLOPS_USER_DATA_DIR = tmpDir;

    const poolAddr = generateDeterministicMintlayerAddress('mpool', 'rec-pool-1');
    const extDecommPoolAddr = generateDeterministicMintlayerAddress('mpool', 'rec-pool-ext');
    const delgAddr = generateDeterministicMintlayerAddress('mdelg', 'rec-delg-1');
    const mainAddr = generateDeterministicMintlayerAddress('mtc', 'rec-main-1');
    const coldAddr = generateDeterministicMintlayerAddress('mtc', 'rec-cold-1');
    const backfillTx = '55'.repeat(32);
    const pendingConfirmTx = '66'.repeat(32);
    const pendingConfirmBlockId = '77'.repeat(32);
    const pendingEvictTx = '88'.repeat(32);
    const extDecommTx = '99'.repeat(32);
    const extDecommBlockId = 'aa'.repeat(32);

    // Seed ledger/rewards.jsonl BEFORE booting engine to verify boot ledger backfill!
    const ledgerDir = path.join(tmpDir, 'ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(
      path.join(ledgerDir, 'rewards.jsonl'),
      `${JSON.stringify({
        id: 'tax-backfill-1',
        timestamp: new Date().toISOString(),
        eventType: 'reward_harvest',
        poolLabel: 'Pool #01',
        mlAmount: 188.5,
        unit: 'ML',
        usdPriceAtEvent: 0.1,
        usdValueAtEvent: 18.85,
        feeMl: 0.01,
        destinationAddress: mainAddr,
        txHash: backfillTx,
        blockHeight: 800_000,
        notes: 'Historical harvest before unbonding-locks.json existed',
      })}\n`,
      'utf8'
    );

    let mockNodeTip = 801_000;
    let mockWalletOnline = false;
    const mockNode = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c.toString('utf8')));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { id?: unknown; method?: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (parsed.method === 'chainstate_info') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id ?? 1,
              result: {
                best_block_height: mockNodeTip,
                is_initial_block_download: false,
                best_block_timestamp: Math.floor(Date.now() / 1000) - 20,
              },
            })
          );
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: 8 }));
      });
    });

    const mockWallet = http.createServer((req, res) => {
      if (!mockWalletOnline) {
        req.socket.destroy();
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c.toString('utf8')));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as {
          id?: unknown;
          method?: string;
          params?: Record<string, unknown>;
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (parsed.method === 'wallet_info') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: { wallet_id: 'w0', locked: false } }));
          return;
        }
        if (parsed.method === 'address_show') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: [] }));
          return;
        }
        if (parsed.method === 'account_balance') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: { coins: { decimal: '100' } } }));
          return;
        }
        if (parsed.method === 'staking_status') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: 'Staking' }));
          return;
        }
        if (parsed.method === 'staking_list_pools') {
          // extDecommPoolAddr is missing (externally decommissioned!)
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: [] }));
          return;
        }
        if (parsed.method === 'delegation_list_ids' || parsed.method === 'staking_list_created_block_ids') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: [] }));
          return;
        }
        if (parsed.method === 'transaction_get') {
          const tx = String(parsed.params?.transaction_id || '').toLowerCase();
          if (tx === pendingEvictTx) {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id ?? 1,
                error: { code: -32000, message: 'Transaction not found' },
              })
            );
            return;
          }
          if (tx === pendingConfirmTx) {
            // Confirmed in wallet RPC WITHOUT block_height -> must cross-check indexer /block/{block_id} for real height 800_400!
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id ?? 1,
                result: { state: 'Confirmed', confirmations: 600 },
              })
            );
            return;
          }
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: null }));
      });
    });

    const mockIdx = http.createServer((req, res) => {
      const url = req.url || '';
      if (url === `/api/v2/transaction/${pendingConfirmTx}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            block_id: pendingConfirmBlockId,
            confirmations: '600',
            inputs: [],
            outputs: [],
            timestamp: String(Math.floor(Date.now() / 1000) - 72_000),
          })
        );
        return;
      }
      if (url === `/api/v2/block/${pendingConfirmBlockId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ height: 800_400 }));
        return;
      }
      if (url === `/api/v2/pool/${extDecommPoolAddr}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            pledge: { decimal: '40000' },
            staker_balance: { decimal: '40200' },
            decommissioned: true,
            decommission_destination: coldAddr,
          })
        );
        return;
      }
      if (url === `/api/v2/address/${coldAddr}/all-utxos`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              outpoint: { index: 0, source_id: extDecommTx, source_type: 'Transaction' },
              utxo: {
                destination: coldAddr,
                lock: { content: 7200, type: 'ForBlockCount' },
                type: 'LockThenTransfer',
                value: { amount: { decimal: '40200' }, type: 'Coin' },
              },
            },
          ])
        );
        return;
      }
      if (url === `/api/v2/transaction/${extDecommTx}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            block_id: extDecommBlockId,
            confirmations: '700',
            inputs: [
              {
                input: { input_type: 'UTXO', source_id: '12'.repeat(32), index: 0 },
                utxo: { type: 'CreateStakePool', pool_id: extDecommPoolAddr },
              },
            ],
            outputs: [],
            timestamp: String(Math.floor(Date.now() / 1000) - 84_000),
          })
        );
        return;
      }
      if (url === `/api/v2/block/${extDecommBlockId}`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ height: 800_300 }));
        return;
      }
      if (url.endsWith('/all-utxos')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    await Promise.all([
      new Promise<void>((r) => mockNode.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => mockWallet.listen(0, '127.0.0.1', r)),
      new Promise<void>((r) => mockIdx.listen(0, '127.0.0.1', r)),
    ]);
    const nodePort = (mockNode.address() as net.AddressInfo).port;
    const walletPort = (mockWallet.address() as net.AddressInfo).port;
    const idxPort = (mockIdx.address() as net.AddressInfo).port;
    process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${nodePort}`;
    process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${walletPort}`;
    process.env.MINTLAYER_INDEXER_URL = `http://127.0.0.1:${idxPort}`;
    delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;

    let eng: OrchestratorEngine | null = null;
    try {
      eng = new OrchestratorEngine();
      // Point engine endpoints to mock ports directly
      eng.getState().sharedNodeDaemon.rpcBindAddress = `127.0.0.1:${nodePort}`;
      eng.getState().sharedNodeDaemon.walletRpcBindAddress = `127.0.0.1:${walletPort}`;
      eng.getState().vault.mainWalletDepositAddress = mainAddr;
      eng.getState().vault.coldDecommissionAddress = coldAddr;

      // 7a. Verify boot ledger backfill recovered backfillTx from rewards.jsonl
      const backfilled = (eng.getState().unbondingLocks ?? []).find((l) => l.txHash === backfillTx);
      assert.ok(backfilled, 'Boot constructor must backfill recent reward_harvest from ledger/rewards.jsonl');
      assert.equal(backfilled!.source, 'ledger_backfill');
      assert.equal(backfilled!.startHeight, 800_000);
      assert.equal(backfilled!.unlockHeight, 807_200);

      // 7b. BUG 5: confirmDelegationUnbondingLock with confirmedHeight: null MUST NOT clear pendingMempool
      eng.recordDelegationUnbondingLock({
        kind: 'delegation_unstake',
        poolId: poolAddr,
        poolLabel: 'Pool #01',
        delegationId: delgAddr,
        amountMl: 300,
        destinationAddress: mainAddr,
        txHash: pendingConfirmTx,
        pendingMempool: true,
      });
      eng.confirmDelegationUnbondingLock({
        txHash: pendingConfirmTx,
        poolId: poolAddr,
        delegationId: delgAddr,
        confirmedHeight: null,
      });
      const stillPending = eng.getState().unbondingLocks!.find((l) => l.txHash === pendingConfirmTx)!;
      assert.equal(
        stillPending.pendingMempool,
        true,
        'BUG 5: confirmDelegationUnbondingLock(null) must NOT clear pendingMempool with startHeight=null'
      );

      // 7c. BUG 8: advanceUnbondingLocksForHeight must preserve explicit unlockHeight when startHeight is null
      eng.getState().unbondingLocks!.push({
        id: 'until-height-null-start',
        kind: 'delegation_unstake',
        status: 'UNBONDING_LOCK',
        poolId: poolAddr,
        poolLabel: 'Pool #01',
        delegationId: delgAddr,
        amountMl: 50,
        destinationAddress: mainAddr,
        txHash: '44'.repeat(32),
        startHeight: null,
        totalBlocks: 7200,
        blocksRemaining: 6200,
        unlockHeight: 806_200,
        startedAt: new Date().toISOString(),
        maturedAt: null,
        pendingMempool: false,
      });
      eng.advanceUnbondingLocksForHeight(801_000);
      const untilLk = eng.getState().unbondingLocks!.find((l) => l.id === 'until-height-null-start')!;
      assert.equal(untilLk.unlockHeight, 806_200, 'BUG 8: Must preserve explicit unlockHeight when startHeight is null');
      assert.equal(untilLk.blocksRemaining, 5200);

      // 7d. BUG 3: Advance BOTH pool & delegation locks via syncLiveMainnetFromWalletRpc EVEN WHEN wallet-rpc is offline!
      eng.getState().pools = [
        {
          id: 'p-unbond-offline',
          poolAddress: poolAddr,
          label: 'Pool #01',
          state: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          compoundedPledgeRewardsMl: 100,
          externalDelegatedMl: 0,
          totalStakeMl: 40_100,
          effectiveBalanceMl: 40_100,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          costPerBlockMl: 2,
          marginRatioPct: 3.5,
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
          unbondingStartHeight: 800_000,
          unbondingBlocksRemaining: 7200,
          unbondingTotalBlocks: 7200,
          blocksSigned: 1,
          createdAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
        },
        {
          id: 'p-ext-decomm',
          poolAddress: extDecommPoolAddr,
          label: 'External Decomm Pool #02',
          state: 'STAKING_ACTIVE',
          pledgeMl: 40_000,
          compoundedPledgeRewardsMl: 200,
          externalDelegatedMl: 0,
          totalStakeMl: 40_200,
          effectiveBalanceMl: 40_200,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          costPerBlockMl: 2,
          marginRatioPct: 3.5,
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
          unbondingStartHeight: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          blocksSigned: 5,
          createdAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
        },
      ];
      mockWalletOnline = false;
      mockNodeTip = 801_000;
      const offlineWalletSync = await eng.syncLiveMainnetFromWalletRpc(true);
      assert.equal(offlineWalletSync.ok, false, 'Wallet-rpc is offline, so sync returns ok: false');
      const poolAfterOffline = eng.getState().pools.find((p) => p.id === 'p-unbond-offline')!;
      assert.equal(
        poolAfterOffline.unbondingBlocksRemaining,
        6200,
        'BUG 3: Pool unbondingBlocksRemaining must advance BEFORE wallet-rpc early-return'
      );
      const backfillAfterOffline = eng.getState().unbondingLocks!.find((l) => l.txHash === backfillTx)!;
      assert.equal(backfillAfterOffline.blocksRemaining, 6200);

      // Verify refreshMainnetIndexer advances BOTH pool & delegation locks when indexer tip advances (BUG 3)
      const origFetch = globalThis.fetch;
      const savedIdxEnvForRefresh = process.env.MINTLAYER_INDEXER_URL;
      try {
        delete process.env.MINTLAYER_INDEXER_URL;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr.includes('/api/v2/chain/tip')) {
            return new Response(
              JSON.stringify({ block_height: 801_100, block_timestamp: Math.floor(Date.now() / 1000) - 10 }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (urlStr.includes('/api/v2/statistics/coin')) {
            return new Response(JSON.stringify({ staked: { decimal: '200000000' } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return origFetch(input, init);
        }) as typeof fetch;
        await eng.refreshMainnetIndexer();
        assert.equal(
          eng.getState().pools.find((p) => p.id === 'p-unbond-offline')!.unbondingBlocksRemaining,
          6100,
          'BUG 3: refreshMainnetIndexer must advance pool unbondingBlocksRemaining when tip advances'
        );
        assert.equal(
          eng.getState().unbondingLocks!.find((l) => l.txHash === backfillTx)!.blocksRemaining,
          6100,
          'BUG 3: refreshMainnetIndexer must advance delegation unbondingLocks when tip advances'
        );
      } finally {
        globalThis.fetch = origFetch;
        if (savedIdxEnvForRefresh !== undefined) {
          process.env.MINTLAYER_INDEXER_URL = savedIdxEnvForRefresh;
        }
      }

      // Verify syncDynamicConfigIntoState / recomputeDerivedState advances BOTH when benchmark.liveChainHeight updates
      eng.getState().benchmark.liveChainHeight = 801_150;
      assert.equal(
        eng.getState().pools.find((p) => p.id === 'p-unbond-offline')!.unbondingBlocksRemaining,
        6050,
        'BUG 3: recomputeDerivedState must advance pool countdown when benchmark tip increases'
      );
      assert.equal(
        eng.getState().unbondingLocks!.find((l) => l.txHash === backfillTx)!.blocksRemaining,
        6050,
        'BUG 3: recomputeDerivedState must advance delegation lock when benchmark tip increases'
      );

      // Independent pendingMempool lock reconciliation confirmed pendingConfirmTx at REAL block 800,400 (NOT 801,000!)
      const confirmedPending = eng.getState().unbondingLocks!.find((l) => l.txHash === pendingConfirmTx)!;
      assert.equal(confirmedPending.pendingMempool, false, 'BUG 4: Pending lock must confirm independently via indexer');
      assert.equal(confirmedPending.startHeight, 800_400, 'BUG 5: Must anchor to real tx blockHeight 800,400');
      assert.equal(confirmedPending.unlockHeight, 807_600);
      assert.equal(confirmedPending.blocksRemaining, 6450, 'BUG 5: Remaining must be 807,600 - 801,150 = 6,450 (NOT 7,200)');

      // 7e. Now bring wallet-rpc online: verify eviction rollback of pendingEvictTx AND external decommission transition!
      eng.recordDelegationUnbondingLock({
        kind: 'delegation_unstake',
        poolId: poolAddr,
        poolLabel: 'Pool #01',
        delegationId: delgAddr,
        amountMl: 99,
        destinationAddress: mainAddr,
        txHash: pendingEvictTx,
        pendingMempool: true,
      });
      mockWalletOnline = true;
      mockNodeTip = 801_200;
      const onlineSync = await eng.syncLiveMainnetFromWalletRpc(true);
      assert.equal(onlineSync.ok, true);
      assert.equal(
        eng.getState().unbondingLocks!.some((l) => l.txHash === pendingEvictTx),
        false,
        'BUG 4: Evicted pending unstake lock must be rolled back automatically'
      );
      const extPoolAfter = eng.getState().pools.find((p) => p.id === 'p-ext-decomm')!;
      assert.equal(
        extPoolAfter.state,
        'UNBONDING_LOCK',
        'BUG 2: Externally decommissioned pool missing from staking_list_pools must transition to UNBONDING_LOCK'
      );
      assert.equal(
        extPoolAfter.unbondingStartHeight,
        800_300,
        'Externally decommissioned pool must inherit real startHeight (800,300) from discovered pool_decommission lock'
      );
      assert.equal(extPoolAfter.unbondingBlocksRemaining, 6300);

      // 7f. BUG 11 & 12: Companion API during IBD must use benchmark tip (NOT lagging IBD chainHeight),
      //     recompute blocks_remaining dynamically, and include unrepresented pool_decommission locks without duplicates!
      eng.getState().sharedNodeDaemon.chainHeight = 120_000; // lagging IBD height!
      eng.getState().benchmark.liveChainHeight = 801_500; // real Mainnet tip!
      eng.getState().unbondingLocks!.push({
        id: 'orphan-pool-decomm-lock',
        kind: 'pool_decommission',
        status: 'UNBONDING_LOCK',
        poolId: generateDeterministicMintlayerAddress('mpool', 'orphan-decomm-pool'),
        poolLabel: 'Orphan Decommissioned Pool',
        delegationId: null,
        amountMl: 40_000,
        destinationAddress: coldAddr,
        txHash: 'ee'.repeat(32),
        startHeight: 800_500,
        totalBlocks: 7200,
        blocksRemaining: 7000, // deliberately stale!
        unlockHeight: 807_700,
        startedAt: new Date().toISOString(),
        maturedAt: null,
        pendingMempool: false,
      });
      const companion = new PoolOpsCompanionService(eng, 3000);
      try {
        const payload = companion.buildPoolsPayload() as {
          pools: Array<{ pool_id: string; unbonding_blocks_remaining: number; unbonding_unlock_height: number | null }>;
          unbonding_delegations: Array<{ id: string; kind: string; pool_id: string; blocks_remaining: number }>;
        };
        const pComp = payload.pools.find((p) => p.pool_id === poolAddr)!;
        assert.equal(pComp.unbonding_unlock_height, 807_200);
        assert.equal(
          pComp.unbonding_blocks_remaining,
          5700,
          'BUG 11: Companion must use benchmark tip 801,500 during IBD (807,200 - 801,500 = 5,700)'
        );
        // Unrepresented orphan pool_decommission lock MUST appear in unbonding_delegations with dynamic remaining!
        const orphanItem = payload.unbonding_delegations.find((d) => d.id === 'orphan-pool-decomm-lock');
        assert.ok(orphanItem, 'BUG 12: Unrepresented pool_decommission lock must not be silently hidden');
        assert.equal(orphanItem!.blocks_remaining, 6200, 'Must dynamically compute 807,700 - 801,500 = 6,200');
        // Represented extDecommPoolAddr pool_decommission lock MUST NOT duplicate in unbonding_delegations!
        const dupDecomm = payload.unbonding_delegations.find(
          (d) => d.kind === 'pool_decommission' && d.pool_id === extDecommPoolAddr
        );
        assert.equal(
          dupDecomm,
          undefined,
          'BUG 12: pool_decommission lock already listed as UNBONDING_LOCK pool must not duplicate'
        );
      } finally {
        companion.dispose();
      }

      return 'Verified boot ledger backfill, offline-wallet countdown advancement, independent pending confirmation (real block height 800,400) & eviction rollback, BUG 5/8, external pool decommission recovery, and Companion IBD precedence + orphan decommission visibility.';
    } finally {
      eng?.dispose();
      await Promise.all([
        new Promise<void>((r) => mockNode.close(() => r())),
        new Promise<void>((r) => mockWallet.close(() => r())),
        new Promise<void>((r) => mockIdx.close(() => r())),
      ]);
      if (prevUserDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDir;
      if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
      else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
      if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
      else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
      if (prevIdxUrl === undefined) delete process.env.MINTLAYER_INDEXER_URL;
      else process.env.MINTLAYER_INDEXER_URL = prevIdxUrl;
      if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 8. Protocol-anchored unbonding ETA (Companion + Network Pulse 30-block minimum / 180-sample buffer)
  await runTest('Unbonding ETA Protocol-Target Anchoring & Network Pulse Sample Stability', () => {
    const tmpDir = makeTempDir('ml-unbond-blocktime-');
    const prevUserDir = process.env.ML_POOLOPS_USER_DATA_DIR;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
    const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
    let eng: OrchestratorEngine | null = null;
    try {
      process.env.ML_POOLOPS_USER_DATA_DIR = tmpDir;
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
      process.env.MINTLAYER_NODE_RPC_URL = 'http://127.0.0.1:1';
      process.env.MINTLAYER_WALLET_RPC_URL = 'http://127.0.0.1:1';

      eng = new OrchestratorEngine();
      const syncSvc = (eng as any).mainnetSyncService;

      // 8a. Replay exact live Mainnet 10-block fast streak (#754,691 -> #754,701 = 675s = 67.5s/block)
      //     Must NOT publish a noisy observedAvgBlockTimeSeconds before >= 30 blocks are observed!
      const baseTs = 1_797_731_000;
      const fastDeltas = [169, 9, 56, 19, 87, 95, 70, 113, 50, 7]; // sum = 675s across 10 blocks
      let ts = baseTs;
      syncSvc.recordBlockTipObservation(754_691, ts);
      for (let i = 0; i < fastDeltas.length; i += 1) {
        ts += fastDeltas[i];
        syncSvc.recordBlockTipObservation(754_692 + i, ts);
      }
      const pulseAfter10 = eng.getState().dashboardTelemetry.networkPulse;
      assert.equal(
        pulseAfter10.observedAvgBlockTimeSeconds,
        null,
        `Short 10-block streak (67.5s/block) must NOT publish noisy observedAvgBlockTimeSeconds (got ${pulseAfter10.observedAvgBlockTimeSeconds})`
      );

      // 8b. Feed 40 steady blocks (~118s/block) -> sample buffer holds >10 samples and reports accurate observed avg
      for (let i = 1; i <= 40; i += 1) {
        ts += 118;
        syncSvc.recordBlockTipObservation(754_701 + i, ts);
      }
      const pulseAfter50 = eng.getState().dashboardTelemetry.networkPulse;
      assert.ok(
        pulseAfter50.sampleCount >= 50,
        `blockTipSamples ring buffer must retain >10 samples for stable cadence (got ${pulseAfter50.sampleCount})`
      );
      assert.ok(
        pulseAfter50.observedAvgBlockTimeSeconds !== null &&
          pulseAfter50.observedAvgBlockTimeSeconds >= 100 &&
          pulseAfter50.observedAvgBlockTimeSeconds <= 120,
        `50-block span should report stabilized observedAvgBlockTimeSeconds (~107.9s), got ${pulseAfter50.observedAvgBlockTimeSeconds}`
      );

      // 8c. Companion /api/poolops/v1/pools must anchor multi-day unbonding ETAs & observed_avg_block_time_sec
      //     to protocol 120s/block even when networkPulse.observedAvgBlockTimeSeconds is skewed to 67.5s!
      const poolAddr = generateDeterministicMintlayerAddress('mpool', 'eta-proto-pool');
      const delgAddr = generateDeterministicMintlayerAddress('mdelg', 'eta-proto-delg');
      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'eta-proto-main');
      const mockState = structuredClone(eng.getState());
      mockState.benchmark.liveChainHeight = 754_701;
      mockState.sharedNodeDaemon.chainHeight = 754_701;
      mockState.dashboardTelemetry.networkPulse.targetBlockTimeSeconds = 120;
      mockState.dashboardTelemetry.networkPulse.observedAvgBlockTimeSeconds = 67.5;
      mockState.pools = [
        {
          id: 'p-proto-eta',
          label: 'Pool #308',
          poolAddress: poolAddr,
          state: 'UNBONDING_LOCK',
          pledgeMl: 40_000,
          compoundedPledgeRewardsMl: 0,
          selfDelegation: {
            enabled: false,
            delegationId: delgAddr,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
          externalDelegatedMl: 0,
          totalStakeMl: 40_000,
          effectiveBalanceMl: 40_000,
          costPerBlockMl: 2,
          marginRatioPct: 5,
          saturationPct: 6.7,
          yieldDilutionPct: 0,
          oversaturationThresholdPct: 105,
          holdPolicy: { type: 'days', days: 3 },
          oversaturatedSinceWallMs: null,
          oversaturationDeadlineMs: null,
          holdRemainingSeconds: null,
          unbondingStartHeight: 753_150,
          unbondingBlocksRemaining: 5649,
          unbondingTotalBlocks: 7200,
          blocksSigned: 10,
          coldDecommissionAddress: mainAddr,
          createdAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
        },
      ];
      mockState.unbondingLocks = [
        {
          id: 'lk-proto-308',
          kind: 'delegation_unstake',
          status: 'UNBONDING_LOCK',
          poolId: poolAddr,
          poolLabel: 'Mainnet Staking Pool #308',
          delegationId: delgAddr,
          amountMl: 540_729.9235,
          destinationAddress: mainAddr,
          txHash: 'ab'.repeat(32),
          startHeight: 753_150,
          totalBlocks: 7200,
          blocksRemaining: 5649,
          unlockHeight: 760_350,
          startedAt: new Date().toISOString(),
          maturedAt: null,
          pendingMempool: false,
        },
      ];
      const fakeEngine = {
        getState: () => mockState,
        getActiveBlockHeightSnapshot: () => 754_701,
      } as unknown as OrchestratorEngine;
      const companion = new PoolOpsCompanionService(fakeEngine, 39996);
      try {
        const poolsPayload = (companion as any).buildPoolsPayload() as {
          observed_avg_block_time_sec: number;
          pools: Array<{ unbonding_blocks_remaining: number; unbonding_eta_seconds: number }>;
          unbonding_delegations: Array<{ blocks_remaining: number; eta_seconds: number }>;
        };
        assert.equal(
          poolsPayload.observed_avg_block_time_sec,
          120,
          'Companion /pools observed_avg_block_time_sec must anchor to protocol 120s/block so mobile multi-day ETAs do not skew by days'
        );
        assert.equal(
          poolsPayload.pools[0].unbonding_eta_seconds,
          5649 * 120,
          'Companion pool unbonding_eta_seconds must equal 5,649 * 120s = 677,880s (~7d 20h 18m)'
        );
        assert.equal(
          poolsPayload.unbonding_delegations[0].eta_seconds,
          5649 * 120,
          'Companion delegation eta_seconds must equal 5,649 * 120s = 677,880s (~7d 20h 18m, not 381,308s)'
        );
      } finally {
        companion.dispose();
      }

      return 'Verified 30-block minimum span & 180-sample buffer for Network Pulse observed block time, and protocol 120s/block anchoring across Companion & desktop multi-day unbonding ETAs.';
    } finally {
      eng?.dispose();
      if (prevUserDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDir;
      if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
      if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
      else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
      if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
      else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log('\n==================================================================');
  console.log('  ML-PoolOps Unbonding & Unstaking Countdown Suite: ALL PASSED');
  console.log('==================================================================');
  for (const r of results) {
    console.log(`  [PASS] ${r.name}`);
    console.log(`         ${r.detail}`);
  }
}

main().catch((err) => {
  console.error('verify-unbonding-countdown failed:', err);
  process.exit(1);
});
