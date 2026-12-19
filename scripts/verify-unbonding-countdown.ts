import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuditLogs } from '../src/components/AuditLogs.tsx';
import { CommandCenter } from '../src/components/CommandCenter.tsx';
import { WalletsVault } from '../src/components/WalletsVault.tsx';
import { formatBlocksToEta, formatUnbondingCountdown } from '../src/lib/api.ts';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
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

    return 'Verified days/hours/minutes/seconds formatting, clamp guard, mempool gating, observed block time, and matured state.';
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
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].poolLabel, 'Staking Pool');
      assert.equal(loaded[0].txHash, '');
      assert.equal(loaded[0].startHeight, null, 'pendingMempool entry must not carry stale startHeight');
      assert.equal(loaded[0].unlockHeight, null);
      return 'Verified malformed unbonding-locks.json fields are safely normalized without runtime crashes.';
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
      assert.ok(ccHtml.includes('Pool Unbonding Countdown'), 'CommandCenter must render pool unbonding countdown');
      assert.ok(ccHtml.includes('Delegation Unstaking Countdown'), 'CommandCenter must render delegation countdown');
      assert.ok(ccHtml.includes('Unbonding &amp; Unstaking Countdowns'), 'CommandCenter must render overview section');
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

      // 4b. Verify observedBlockTimeSec consistency between CommandCenter traffic-light badge & countdown card,
      //     +N more truncation indicators (>3 per pool card and >6 in overview), and WalletsVault live ticker hygiene.
      const customState = structuredClone(state);
      customState.dashboardTelemetry.networkPulse.observedAvgBlockTimeSeconds = 100;
      customState.pools[0].unbondingBlocksRemaining = 36; // 36 * 100s = 3600s = 1h 0m (vs 120s -> 1h 12m)
      customState.poolWalletRegistry.pools[0].unbondingBlocksRemaining = 36;
      const delgAddr2 = generateDeterministicMintlayerAddress('mdelg', 'ssr-delg-2');
      customState.unbondingLocks = Array.from({ length: 8 }, (_, idx) => ({
        id: `ssr-lk-trunc-${idx + 1}`,
        kind: idx % 2 === 0 ? ('delegation_unstake' as const) : ('delegation_harvest' as const),
        status: 'UNBONDING_LOCK' as const,
        poolId: idx < 5 ? poolAddr1 : poolAddrZero,
        poolLabel: idx < 5 ? 'Alpha Pool #1' : 'Zero-Block Pool #2',
        delegationId: idx < 5 ? delgAddr1 : delgAddr2,
        amountMl: 100 + idx * 10,
        destinationAddress: mainAddr,
        txHash: `${String(idx + 1).padStart(2, '0')}`.repeat(32),
        startHeight: 800_000 + idx * 10,
        totalBlocks: 7200,
        blocksRemaining: 1000 + idx * 100,
        unlockHeight: 807_200 + idx * 10,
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
        ccCustomHtml.includes('Unbonding: ~1h 0m left (36 blocks)'),
        'CommandCenter traffic-light badge must use observedAvgBlockTimeSeconds (1h 0m, not hardcoded 120s 1h 12m)'
      );
      assert.ok(
        ccCustomHtml.includes('1h 0m remaining'),
        'CommandCenter countdown card must match traffic-light badge (1h 0m)'
      );
      assert.equal(
        ccCustomHtml.includes('1h 12m'),
        false,
        'CommandCenter must NOT fall back to hardcoded 120s block time when observedAvgBlockTimeSeconds is 100s'
      );
      assert.ok(
        ccCustomHtml.includes('+2 more active delegation locks'),
        'Pool card must display +N more indicator when >3 active delegation locks exist'
      );
      assert.ok(
        ccCustomHtml.includes('+2 more active delegation unbonding locks'),
        'Overview section must display +N more indicator when >6 active delegation locks exist'
      );
      assert.ok(
        ccCustomHtml.includes('Open Full Maturity Queue (10)'),
        'Overview truncation footer button must match total queue count (2 unbonding pools + 8 active delegations = 10)'
      );

      // 4c. Verify WalletsVault prefers live state.pools unbondingBlocksRemaining over stale poolWalletRegistry snapshot,
      //     handles singular 1 block/blk formatting, and checks remBlocks > 0 for timer activation.
      const staleRegistryState = structuredClone(customState);
      staleRegistryState.pools[0].unbondingBlocksRemaining = 1;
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
        vaultCustomHtml.includes('1h 0m · 36 blks'),
        'WalletsVault registry countdown must respect observedAvgBlockTimeSeconds'
      );
      const vaultLiveOverrideHtml = renderToStaticMarkup(
        React.createElement(WalletsVault, { state: staleRegistryState, onStateChange: () => {} })
      );
      assert.ok(
        vaultLiveOverrideHtml.includes('1m 40s · 1 blk'),
        'WalletsVault must prefer live state.pools unbondingBlocksRemaining (1 blk @ 100s = 1m 40s) over stale registry snapshot (3600)'
      );
      assert.equal(
        vaultLiveOverrideHtml.includes('3,600 blks'),
        false,
        'WalletsVault must NOT show stale registry 3,600 blks when live matchedPool has 1 blk'
      );

      // Verify timer useEffect dependencies use primitive booleans (never newly-filtered arrays)
      const ccSrc = fs.readFileSync(path.resolve('src/components/CommandCenter.tsx'), 'utf8');
      const auditSrc = fs.readFileSync(path.resolve('src/components/AuditLogs.tsx'), 'utf8');
      const vaultSrc = fs.readFileSync(path.resolve('src/components/WalletsVault.tsx'), 'utf8');
      assert.ok(
        ccSrc.includes('[hasActiveUnbonding, hasImminentUnbonding]'),
        'CommandCenter timer useEffect must depend only on primitive booleans'
      );
      assert.ok(
        auditSrc.includes('[hasLiveUnbonding, hasImminentUnbonding]'),
        'AuditLogs timer useEffect must depend only on primitive booleans'
      );
      assert.ok(
        vaultSrc.includes('[hasRegistryUnbonding, hasImminentRegistryUnbonding]'),
        'WalletsVault timer useEffect must depend only on primitive booleans'
      );
      assert.ok(
        vaultSrc.includes('registryUnbondingEntries.some((item) => item.remBlocks > 0)'),
        'WalletsVault timer guard must only run interval when at least one unbonding entry has remBlocks > 0'
      );
      assert.ok(
        vaultSrc.includes('elapsedSinceAnchorSec: registryElapsedSinceAnchorSec'),
        'WalletsVault must pass live anchor elapsed seconds to formatUnbondingCountdown'
      );

      return 'Verified SSR markup for CommandCenter, AuditLogs, WalletsVault (observedBlockTimeSec parity, live pool precedence over stale registry, +N more truncation & queue count, singular 1 blk/block, zero "Matured left") and primitive useEffect timer deps.';
    } finally {
      eng?.dispose();
      if (prevEnv === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevEnv;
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
