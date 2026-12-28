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
  AutoLaunchConfirmModal,
  CommandCenter,
  resolveGrowFleetCardAction,
  SweepModeConfirmModal,
} from '../src/components/CommandCenter.tsx';
import { OperatorGuideModal } from '../src/components/OperatorGuideModal.tsx';
import { WalletsVault } from '../src/components/WalletsVault.tsx';
import { encodeBech32m } from '../src/shared/bech32.ts';
import type { OrchestratorState, StakingPool } from '../src/shared/types.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import {
  AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS,
  AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS,
  AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS,
} from '../src/server/orchestratorMath.ts';

function makeMainnetAddr(hrp: 'mtc' | 'mpool' | 'mdelg', fillByte: number): string {
  if (hrp === 'mtc') {
    const payload = new Uint8Array(21);
    payload[0] = 0x01;
    payload.fill(fillByte, 1);
    return encodeBech32m('mtc', payload);
  }
  return encodeBech32m(hrp, new Uint8Array(32).fill(fillByte));
}

async function getFreeLoopbackPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function makeSeededActivePool(coldAddr: string, overrides: Partial<StakingPool> = {}): StakingPool {
  const now = new Date().toISOString();
  const poolAddr = makeMainnetAddr('mpool', 0x31);
  const delgAddr = makeMainnetAddr('mdelg', 0x41);
  return {
    id: 'pool-seed-1',
    label: 'Mainnet Pool #1',
    poolAddress: poolAddr,
    state: 'STAKING_ACTIVE',
    pledgeMl: 40_000,
    selfDelegatedMl: 10_000,
    externalDelegatedMl: 0,
    totalStakeMl: 50_000,
    effectiveBalanceMl: 50_000,
    saturationPct: 8.33,
    estimatedApyPct: 12.5,
    costPerBlockMl: 2,
    marginRatioPct: 3.5,
    oversaturationThresholdPct: 105,
    autoRebalanceEnabled: true,
    holdPolicy: { type: 'days', days: 7 },
    coldDecommissionAddress: coldAddr,
    vrfPublicKey: '',
    decommissionKeyHash: '',
    unbondingBlocksRemaining: 0,
    unbondingTotalBlocks: 7_200,
    blocksProduced: 0,
    totalRewardsMl: 0,
    pendingRewardsMl: 0,
    lastBlockAt: null,
    createdAt: now,
    updatedAt: now,
    selfDelegation: {
      enabled: true,
      delegationId: delgAddr,
      stakedMl: 10_000,
      pendingRewardsMl: 0,
      totalHarvestedMl: 0,
      lastHarvestAt: null,
    },
    ...(overrides as Partial<StakingPool>),
  } as StakingPool;
}

function writeProfile(dataDir: string, profile: Record<string, unknown>): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'user-profile.json'), JSON.stringify(profile, null, 2), 'utf8');
}

function readProfile(dataDir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'user-profile.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

function writeSeededPools(dataDir: string, pools: StakingPool[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'mainnet-pools.json'),
    JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), pools }, null, 2),
    'utf8'
  );
}

async function runSuite1(): Promise<void> {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const repoRoot = path.resolve(__dirname, '..');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-auto-launch-s1-'));
  const prevEnv = {
    ML_POOLOPS_DATA_ROOT: process.env.ML_POOLOPS_DATA_ROOT,
    ML_POOLOPS_USER_DATA_DIR: process.env.ML_POOLOPS_USER_DATA_DIR,
    ML_POOLOPS_OFFLINE_TEST_MODE: process.env.ML_POOLOPS_OFFLINE_TEST_MODE,
    MINTLAYER_NODE_RPC_URL: process.env.MINTLAYER_NODE_RPC_URL,
    MINTLAYER_WALLET_RPC_URL: process.env.MINTLAYER_WALLET_RPC_URL,
    MINTLAYER_INDEXER_URL: process.env.MINTLAYER_INDEXER_URL,
  };

  process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
  process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'root');
  process.env.MINTLAYER_NODE_RPC_URL = 'http://127.0.0.1:1';
  process.env.MINTLAYER_WALLET_RPC_URL = 'http://127.0.0.1:1';
  process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

  const mainAddr = makeMainnetAddr('mtc', 0x11);
  const coldAddrA = makeMainnetAddr('mtc', 0xaa);
  const coldAddrB = makeMainnetAddr('mtc', 0xbb);

  try {
    // 1. Constants & forward-compatible stubs
    assert.equal(AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS, 10 * 60_000);
    assert.equal(AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS, 60_000);

    // 2. Fresh defaults + atomic rejection of unconfirmed Auto-Launch + confirmation lifecycle
    {
      const dataDir = path.join(tempRoot, 'fresh-contract');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        const rs0 = engine.getState().rewardStrategy;
        assert.equal(rs0.launchBehavior, 'manual_hold');
        assert.equal(rs0.autoLaunchConfirmedAt, null);
        assert.equal(rs0.autoLaunchPausedReason, null);
        assert.equal(rs0.autoLaunchLastCreatedAt, null);
        assert.equal(rs0.autoLaunchTimeoutCooldownRemainingSec, null);

        // Forward-compatible stubs on MainnetAutopilotService
        const autopilotSvc = (
          engine as unknown as {
            mainnetAutopilotService: {
              hasActivePoolCreateTimeout: (nowMs?: number) => boolean;
              getPoolCreateTimeoutRemainingSec: (nowMs?: number) => number | null;
              resetAutoLaunchRuntimeState: () => void;
            };
          }
        ).mainnetAutopilotService;
        assert.equal(autopilotSvc.hasActivePoolCreateTimeout(), false);
        assert.equal(autopilotSvc.getPoolCreateTimeoutRemainingSec(), null);
        autopilotSvc.resetAutoLaunchRuntimeState();

        // Atomic validation: unconfirmed auto_launch must fail 400 and NOT mutate sibling fields
        const initialLaunchThreshold = rs0.customLaunchThresholdMl;
        const initialCap = rs0.maxPoolCap;
        const initialSweepThr = rs0.sweepThresholdMl;
        const unconfirmedRes = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          customLaunchThresholdMl: 55_025,
          maxPoolCap: 15,
          sweepThresholdMl: 50,
        });
        assert.equal(unconfirmedRes.ok, false);
        assert.equal(unconfirmedRes.statusCode, 400);
        const rsAfterUnconfirmed = engine.getState().rewardStrategy;
        assert.equal(rsAfterUnconfirmed.launchBehavior, 'manual_hold');
        assert.equal(rsAfterUnconfirmed.autoLaunchConfirmedAt, null);
        assert.equal(
          rsAfterUnconfirmed.customLaunchThresholdMl,
          initialLaunchThreshold,
          'Rejected unconfirmed auto_launch must NOT mutate customLaunchThresholdMl'
        );
        assert.equal(rsAfterUnconfirmed.maxPoolCap, initialCap);
        assert.equal(rsAfterUnconfirmed.sweepThresholdMl, initialSweepThr);

        // Non-boolean confirmAutoLaunch rejected with 400
        const badBoolRes = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: 'yes' as unknown as boolean,
        });
        assert.equal(badBoolRes.ok, false);
        assert.equal(badBoolRes.statusCode, 400);

        // Explicit confirmAutoLaunch: false rejected with 400
        const falseConfirmRes = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: false,
        });
        assert.equal(falseConfirmRes.ok, false);
        assert.equal(falseConfirmRes.statusCode, 400);

        // Confirmed auto_launch fails when Cold address is blank
        const noColdRes = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        });
        assert.equal(noColdRes.ok, false);
        assert.equal(noColdRes.statusCode, 400);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');

        // Save valid Main & Cold addresses
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddrA).ok, true);

        // Confirmed auto_launch fails in sweep_to_wallet mode (simultaneous mode change)
        const sweepSimultaneous = engine.updateRewardStrategy({
          mode: 'sweep_to_wallet',
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        });
        assert.equal(sweepSimultaneous.ok, false);
        assert.equal(sweepSimultaneous.statusCode, 400);
        assert.equal(engine.getState().rewardStrategy.mode, 'hold_and_accumulate');

        // Confirmed auto_launch fails when currently in sweep_to_wallet mode
        assert.equal(engine.updateRewardStrategy({ mode: 'sweep_to_wallet' }).ok, true);
        const sweepCurrent = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        });
        assert.equal(sweepCurrent.ok, false);
        assert.equal(sweepCurrent.statusCode, 400);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');

        // Switch back to hold_and_accumulate and confirm auto_launch -> succeeds & persists
        assert.equal(engine.updateRewardStrategy({ mode: 'hold_and_accumulate' }).ok, true);
        const enableRes = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        });
        assert.equal(enableRes.ok, true);
        const rsEnabled = engine.getState().rewardStrategy;
        assert.equal(rsEnabled.launchBehavior, 'auto_launch');
        assert.ok(
          typeof rsEnabled.autoLaunchConfirmedAt === 'string' &&
            Number.isFinite(Date.parse(rsEnabled.autoLaunchConfirmedAt)),
          'autoLaunchConfirmedAt must be a valid ISO timestamp'
        );
        assert.equal(rsEnabled.autoLaunchPausedReason, null);
        const confirmedAtHold = rsEnabled.autoLaunchConfirmedAt;

        const savedAfterEnable = readProfile(dataDir);
        assert.equal(savedAfterEnable.launchBehavior, 'auto_launch');
        assert.equal(savedAfterEnable.autoLaunchConfirmedAt, confirmedAtHold);

        // Security audit entry logged on enable
        assert.ok(
          engine
            .getState()
            .auditLogs.some((l) => l.category === 'security' && /auto-launch/i.test(l.summary)),
          'Enabling Auto-Launch must emit a security audit log'
        );

        // Turning Auto-Fill ON (hold_and_accumulate -> auto_fill_pools) preserves Auto-Launch & confirmedAt
        assert.equal(engine.updateRewardStrategy({ mode: 'auto_fill_pools' }).ok, true);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(engine.getState().rewardStrategy.autoLaunchConfirmedAt, confirmedAtHold);

        // Turning Auto-Fill OFF (auto_fill_pools -> hold_and_accumulate) pauses Auto-Launch
        assert.equal(engine.updateRewardStrategy({ mode: 'hold_and_accumulate' }).ok, true);
        const rsAfterAfOff = engine.getState().rewardStrategy;
        assert.equal(rsAfterAfOff.launchBehavior, 'manual_hold');
        assert.equal(rsAfterAfOff.autoLaunchConfirmedAt, null);
        assert.ok(
          typeof rsAfterAfOff.autoLaunchPausedReason === 'string' &&
            rsAfterAfOff.autoLaunchPausedReason.length > 0,
          'Turning Auto-Fill OFF must set autoLaunchPausedReason'
        );
        assert.ok(
          engine
            .getState()
            .auditLogs.some((l) => l.severity === 'warning' && /auto-launch/i.test(l.summary)),
          'Pausing Auto-Launch on Auto-Fill OFF must emit a warning audit log'
        );

        // Re-confirm inside auto_fill_pools then explicitly re-confirm while switching Auto-Fill OFF -> stays ON
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        const confirmedBeforeColdCheck = engine.getState().rewardStrategy.autoLaunchConfirmedAt;

        // Re-saving IDENTICAL Cold address does NOT pause Auto-Launch
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddrA).ok, true);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(
          engine.getState().rewardStrategy.autoLaunchConfirmedAt,
          confirmedBeforeColdCheck
        );

        // Updating Cold address to a DIFFERENT valid mtc1... pauses Auto-Launch
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddrB).ok, true);
        const rsAfterColdEdit = engine.getState().rewardStrategy;
        assert.equal(rsAfterColdEdit.launchBehavior, 'manual_hold');
        assert.equal(rsAfterColdEdit.autoLaunchConfirmedAt, null);
        assert.ok(
          typeof rsAfterColdEdit.autoLaunchPausedReason === 'string' &&
            /cold/i.test(rsAfterColdEdit.autoLaunchPausedReason),
          'Changing Cold Decommission address must set autoLaunchPausedReason mentioning Cold'
        );
        assert.equal(readProfile(dataDir).launchBehavior, 'manual_hold');
        assert.equal(readProfile(dataDir).autoLaunchConfirmedAt, null);
        assert.equal(
          readProfile(dataDir).autoLaunchPausedReason,
          rsAfterColdEdit.autoLaunchPausedReason
        );

        // Manual switch to sweep_to_wallet clears launchBehavior, autoLaunchConfirmedAt, AND autoLaunchPausedReason
        assert.equal(engine.updateRewardStrategy({ mode: 'sweep_to_wallet' }).ok, true);
        const rsAfterSweep = engine.getState().rewardStrategy;
        assert.equal(rsAfterSweep.launchBehavior, 'manual_hold');
        assert.equal(rsAfterSweep.autoLaunchConfirmedAt, null);
        assert.equal(rsAfterSweep.autoLaunchPausedReason, null);

        // Disabling back to manual_hold clears fields without confirmation
        assert.equal(engine.updateRewardStrategy({ mode: 'hold_and_accumulate' }).ok, true);
        assert.equal(
          engine.updateRewardStrategy({
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(engine.updateRewardStrategy({ launchBehavior: 'manual_hold' }).ok, true);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.equal(engine.getState().rewardStrategy.autoLaunchConfirmedAt, null);
        assert.equal(engine.getState().rewardStrategy.autoLaunchPausedReason, null);
      } finally {
        engine.dispose();
      }
    }

    // 3. Auto-Fill OFF at activeCount === maxPoolCap must NOT silently bump maxPoolCap + Auto-Fallback resets Auto-Launch
    {
      const dataDir = path.join(tempRoot, 'cap-no-bump-and-fallback');
      const confirmedIso = '2026-12-27T01:00:00.000Z';
      writeSeededPools(dataDir, [makeSeededActivePool(coldAddrA, { totalStakeMl: 50_000, saturationPct: 8.33 })]);
      writeProfile(dataDir, {
        schemaVersion: 1,
        updatedAt: confirmedIso,
        mainWalletDepositAddress: mainAddr,
        coldDecommissionAddress: coldAddrA,
        rewardStrategyMode: 'auto_fill_pools',
        maxPoolCap: 1,
        launchBehavior: 'auto_launch',
        autoLaunchConfirmedAt: confirmedIso,
      });
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.getState().pools.length, 1);
        assert.equal(engine.getState().rewardStrategy.mode, 'auto_fill_pools');
        assert.equal(engine.getState().rewardStrategy.maxPoolCap, 1);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');

        // Toggle Auto-Fill OFF at activeCount === maxPoolCap -> maxPoolCap stays 1, falls back to sweep_to_wallet
        assert.equal(engine.updateRewardStrategy({ mode: 'hold_and_accumulate' }).ok, true);
        const rs = engine.getState().rewardStrategy;
        assert.equal(rs.maxPoolCap, 1, 'Toggling Auto-Fill OFF must NOT silently bump maxPoolCap');
        assert.equal(rs.mode, 'sweep_to_wallet');
        assert.equal(rs.launchBehavior, 'manual_hold');
        assert.equal(rs.autoLaunchConfirmedAt, null);
        assert.equal(rs.autoLaunchPausedReason, null);

        // Combined sweep_to_wallet -> hold_and_accumulate + auto_launch must log post-bump Max Pool Cap (2, not 1)
        const enableCountBeforeBump = engine
          .getState()
          .auditLogs.filter(
            (l) =>
              l.category === 'security' &&
              l.summary === 'Enabled Auto-Launch New Pools (explicit Mainnet confirmation)'
          ).length;
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        assert.equal(engine.getState().rewardStrategy.maxPoolCap, 2);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        const enableLogsAfterBump = engine
          .getState()
          .auditLogs.filter(
            (l) =>
              l.category === 'security' &&
              l.summary === 'Enabled Auto-Launch New Pools (explicit Mainnet confirmation)'
          );
        assert.equal(enableLogsAfterBump.length, enableCountBeforeBump + 1);
        assert.ok(
          enableLogsAfterBump[0].detail.includes('Max Pool Cap: 2'),
          `Expected security audit log to record post-bump Max Pool Cap: 2, got: ${enableLogsAfterBump[0].detail}`
        );

        // Auto-Fallback triggered by lowering maxPoolCap in hold_and_accumulate while Auto-Launch is ON
        assert.equal(engine.updateRewardStrategy({ maxPoolCap: 1 }).ok, true);
        const rsFallback = engine.getState().rewardStrategy;
        assert.equal(rsFallback.mode, 'sweep_to_wallet');
        assert.equal(rsFallback.launchBehavior, 'manual_hold');
        assert.equal(rsFallback.autoLaunchConfirmedAt, null);
        assert.equal(rsFallback.autoLaunchPausedReason, null);

        // No premature enable log when immediate Auto-Fallback prevents Auto-Launch from staying armed
        assert.equal(
          engine.updateRewardStrategy({ mode: 'hold_and_accumulate', maxPoolCap: 2 }).ok,
          true
        );
        const enableCountBeforeImmediateFallback = engine
          .getState()
          .auditLogs.filter(
            (l) =>
              l.category === 'security' &&
              l.summary === 'Enabled Auto-Launch New Pools (explicit Mainnet confirmation)'
          ).length;
        assert.equal(
          engine.updateRewardStrategy({
            maxPoolCap: 1,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        assert.equal(engine.getState().rewardStrategy.mode, 'sweep_to_wallet');
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        const enableCountAfterImmediateFallback = engine
          .getState()
          .auditLogs.filter(
            (l) =>
              l.category === 'security' &&
              l.summary === 'Enabled Auto-Launch New Pools (explicit Mainnet confirmation)'
          ).length;
        assert.equal(
          enableCountAfterImmediateFallback,
          enableCountBeforeImmediateFallback,
          'Immediate Auto-Fallback must NOT emit a premature Enabled Auto-Launch security log'
        );
      } finally {
        engine.dispose();
      }
    }

    // 4. Boot hydration: valid confirmed profile survives restart; legacy/corrupt profiles fail closed
    {
      const validIso = '2026-12-27T02:30:00.000Z';
      const validDir = path.join(tempRoot, 'hydrate-valid');
      writeProfile(validDir, {
        schemaVersion: 1,
        updatedAt: validIso,
        mainWalletDepositAddress: mainAddr,
        coldDecommissionAddress: coldAddrA,
        rewardStrategyMode: 'hold_and_accumulate',
        launchBehavior: 'auto_launch',
        autoLaunchConfirmedAt: validIso,
        autoLaunchPausedReason: 'Stale reason from earlier pause',
      });
      process.env.ML_POOLOPS_USER_DATA_DIR = validDir;
      const validEng = new OrchestratorEngine();
      try {
        assert.equal(validEng.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(validEng.getState().rewardStrategy.autoLaunchConfirmedAt, validIso);
        assert.equal(validEng.getState().rewardStrategy.autoLaunchPausedReason, null);
      } finally {
        validEng.dispose();
      }

      const invalidCases: Array<{ name: string; profile: Record<string, unknown> }> = [
        {
          name: 'missing-confirmed-at',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: coldAddrA,
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
          },
        },
        {
          name: 'empty-confirmed-at',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: coldAddrA,
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            autoLaunchConfirmedAt: '',
          },
        },
        {
          name: 'invalid-date-confirmed-at',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: coldAddrA,
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            autoLaunchConfirmedAt: 'not-a-date',
          },
        },
        {
          name: 'sweep-mode-with-confirmed-at',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: coldAddrA,
            rewardStrategyMode: 'sweep_to_wallet',
            launchBehavior: 'auto_launch',
            autoLaunchConfirmedAt: validIso,
          },
        },
        {
          name: 'blank-cold-addr',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: '',
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            autoLaunchConfirmedAt: validIso,
          },
        },
        {
          name: 'invalid-cold-addr',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: 'mtc1invalid',
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            autoLaunchConfirmedAt: validIso,
          },
        },
        {
          name: 'cold-equals-main',
          profile: {
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: mainAddr,
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            autoLaunchConfirmedAt: validIso,
          },
        },
      ];

      for (const tc of invalidCases) {
        const dir = path.join(tempRoot, `hydrate-bad-${tc.name}`);
        writeProfile(dir, {
          schemaVersion: 1,
          updatedAt: validIso,
          ...tc.profile,
        });
        process.env.ML_POOLOPS_USER_DATA_DIR = dir;
        const eng = new OrchestratorEngine();
        try {
          assert.equal(
            eng.getState().rewardStrategy.launchBehavior,
            'manual_hold',
            `Case ${tc.name} must coerce launchBehavior to manual_hold`
          );
          assert.equal(
            eng.getState().rewardStrategy.autoLaunchConfirmedAt,
            null,
            `Case ${tc.name} must coerce autoLaunchConfirmedAt to null`
          );
        } finally {
          eng.dispose();
        }
      }

      // Persisted autoLaunchPausedReason survives restart cleanly
      const pausedReason = 'Paused Auto-Launch after simulated Cold address update.';
      const pausedDir = path.join(tempRoot, 'hydrate-paused-reason');
      writeProfile(pausedDir, {
        schemaVersion: 1,
        updatedAt: validIso,
        mainWalletDepositAddress: mainAddr,
        coldDecommissionAddress: coldAddrA,
        rewardStrategyMode: 'hold_and_accumulate',
        launchBehavior: 'manual_hold',
        autoLaunchConfirmedAt: null,
        autoLaunchPausedReason: pausedReason,
      });
      process.env.ML_POOLOPS_USER_DATA_DIR = pausedDir;
      const pausedEng = new OrchestratorEngine();
      try {
        assert.equal(pausedEng.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.equal(pausedEng.getState().rewardStrategy.autoLaunchPausedReason, pausedReason);
      } finally {
        pausedEng.dispose();
      }
    }

    // 5. Live loopback Express POST /api/reward-strategy contract
    {
      const port = await getFreeLoopbackPort();
      const srvUserData = path.join(tempRoot, 'express-srv-user-data');
      fs.mkdirSync(srvUserData, { recursive: true });
      const token = 'test-auto-launch-s1-session-token-256bit';

      const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'server.ts')], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PORT: String(port),
          NODE_ENV: 'production',
          ML_DESKTOP_SESSION_TOKEN: token,
          ML_POOLOPS_DATA_ROOT: path.join(tempRoot, 'express-root'),
          ML_POOLOPS_USER_DATA_DIR: srvUserData,
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:1',
          MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:1',
          MINTLAYER_INDEXER_URL: 'http://127.0.0.1:1',
        },
        stdio: 'pipe',
      });

      const base = `http://127.0.0.1:${port}`;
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

        const missingConfirm = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ launchBehavior: 'auto_launch' }),
        });
        assert.equal(missingConfirm.status, 400);

        const nonBoolConfirm = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ launchBehavior: 'auto_launch', confirmAutoLaunch: 'yes' }),
        });
        assert.equal(nonBoolConfirm.status, 400);

        const saveAddrs = await fetch(`${base}/api/vault/addresses`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            mainWalletDepositAddress: mainAddr,
            coldDecommissionAddress: coldAddrA,
          }),
        });
        assert.equal(saveAddrs.status, 200);

        const confirmEnable = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ launchBehavior: 'auto_launch', confirmAutoLaunch: true }),
        });
        assert.equal(confirmEnable.status, 200);
        const enabledState = (await confirmEnable.json()) as OrchestratorState;
        assert.equal(enabledState.rewardStrategy.launchBehavior, 'auto_launch');
        assert.ok(
          typeof enabledState.rewardStrategy.autoLaunchConfirmedAt === 'string' &&
            Number.isFinite(Date.parse(enabledState.rewardStrategy.autoLaunchConfirmedAt))
        );
      } finally {
        if (!child.killed) {
          child.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore
              }
              resolve();
            }, 3_000);
            child.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }
    }

    // 6. LF-only & UTF-8 no-BOM hygiene for Task 1 files
    const checkedFiles = [
      'src/shared/types.ts',
      'src/server/orchestratorMath.ts',
      'src/server/userDataStore.ts',
      'src/server/mainnetAutopilotService.ts',
      'src/server/mainnetSyncService.ts',
      'src/server/hotWalletRpcService.ts',
      'src/server/orchestratorEngine.ts',
      'server.ts',
      'src/lib/api.ts',
      'scripts/verify-auto-launch.ts',
    ];
    for (const rel of checkedFiles) {
      const buf = fs.readFileSync(path.join(repoRoot, rel));
      assert.ok(
        !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
        `${rel} must be UTF-8 without BOM`
      );
      assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only`);
    }

    console.log('verify-auto-launch Suite 1 PASSED (types, persistence, opt-in contract, HTTP API, hygiene)');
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
    if (prevEnv.MINTLAYER_WALLET_RPC_URL === undefined) {
      delete process.env.MINTLAYER_WALLET_RPC_URL;
    } else {
      process.env.MINTLAYER_WALLET_RPC_URL = prevEnv.MINTLAYER_WALLET_RPC_URL;
    }
    if (prevEnv.MINTLAYER_INDEXER_URL === undefined) delete process.env.MINTLAYER_INDEXER_URL;
    else process.env.MINTLAYER_INDEXER_URL = prevEnv.MINTLAYER_INDEXER_URL;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function startMockRpcServer(
  handler: (
    method: string,
    params: unknown,
    req: http.IncomingMessage
  ) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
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
        const reply = await handler(String(parsed.method || ''), parsed.params, req);
        if (reply === null) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
      } catch (err) {
        if (req.socket.destroyed || res.destroyed) return;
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

type AutopilotSvcHandle = {
  stepMainnetAutopilot: () => Promise<void>;
  evaluateAutoFillStatus: () => { phase: string; hasUnfilledTarget: boolean; statusSummary: string };
  hasActivePoolCreateTimeout: (nowMs?: number) => boolean;
  getPoolCreateTimeoutRemainingSec: (nowMs?: number) => number | null;
  recordPendingPoolCreateTimeout: (nowMs?: number, reason?: string) => void;
  clearPendingPoolCreateTimeout: () => boolean;
  resetAutoLaunchRuntimeState: () => void;
  tryAutoSpawnPoolFromReserveUnlocked: (forceManualLaunch?: boolean) => Promise<{
    ok: boolean;
    error?: string;
    spawnedCount?: number;
  }>;
  autoLaunchBackoffUntilMs: number;
  pendingSelfDelegationTxByPool: Map<
    string,
    {
      delegationId: string;
      txId: string | null;
      baselineBalanceAtoms: bigint;
      basePrincipalAtoms?: bigint;
      targetAtoms: bigint;
      dispatchedAtMs: number;
      ambiguousTimeout: boolean;
      principalAlreadyCredited?: boolean;
      source?: string;
    }
  >;
};

function getAutopilotSvc(engine: OrchestratorEngine): AutopilotSvcHandle {
  return (engine as unknown as { mainnetAutopilotService: AutopilotSvcHandle })
    .mainnetAutopilotService;
}

function getInternalState(engine: OrchestratorEngine): OrchestratorState {
  return (engine as unknown as { state: OrchestratorState }).state;
}

async function runSuite2(): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-auto-launch-s2-'));
  const prevEnv = {
    ML_POOLOPS_DATA_ROOT: process.env.ML_POOLOPS_DATA_ROOT,
    ML_POOLOPS_USER_DATA_DIR: process.env.ML_POOLOPS_USER_DATA_DIR,
    ML_POOLOPS_OFFLINE_TEST_MODE: process.env.ML_POOLOPS_OFFLINE_TEST_MODE,
    MINTLAYER_NODE_RPC_URL: process.env.MINTLAYER_NODE_RPC_URL,
    MINTLAYER_WALLET_RPC_URL: process.env.MINTLAYER_WALLET_RPC_URL,
    MINTLAYER_INDEXER_URL: process.env.MINTLAYER_INDEXER_URL,
  };

  process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
  process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'root');
  process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

  const hotAddr = makeMainnetAddr('mtc', 0x21);
  const mainAddr = makeMainnetAddr('mtc', 0x22);
  const coldAddr = makeMainnetAddr('mtc', 0x23);

  try {
    // 1. Auto-Fill ON + Auto-Launch ON full multi-pool lifecycle (maxPoolCap: 3, 40,025 ML, 100% cap)
    {
      const pool1Addr = makeMainnetAddr('mpool', 0x51);
      const delg1Addr = makeMainnetAddr('mdelg', 0x61);
      const pool2Addr = makeMainnetAddr('mpool', 0x52);
      const delg2Addr = makeMainnetAddr('mdelg', 0x62);
      const pool3Addr = makeMainnetAddr('mpool', 0x53);
      const delg3Addr = makeMainnetAddr('mdelg', 0x63);

      let spendableMl = 1_500_000;
      let createSeq = 0;
      let stakeSeq = 0;
      const rpcCalls: Array<{ method: string; params: unknown }> = [];
      const chainPools: Array<{ poolId: string; pledgeMl: number; balanceMl: number; txId: string }> = [
        { poolId: pool1Addr, pledgeMl: 40_000, balanceMl: 599_990, txId: '11'.repeat(32) },
      ];
      const chainDelgs: Array<{ poolId: string; delegationId: string; balanceMl: number }> = [
        { poolId: pool1Addr, delegationId: delg1Addr, balanceMl: 559_990 },
      ];
      const txStatus = new Map<string, 'in_mempool' | 'confirmed'>();
      const pendingCreated: Array<{ poolId: string; txId: string }> = [];

      const mockWallet = await startMockRpcServer(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-1', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: chainPools.map((p) => ({
              pool_id: p.poolId,
              pledge: { decimal: String(p.pledgeMl) },
              staker_balance: { decimal: String(p.pledgeMl) },
              balance: { decimal: String(p.balanceMl) },
              decommission_key: coldAddr,
              creation_tx_id: p.txId,
            })),
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: chainDelgs.map((d) => ({
              pool_id: d.poolId,
              delegation_id: d.delegationId,
              balance: { decimal: String(d.balanceMl) },
            })),
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_start') return { result: null };
        if (method === 'staking_create_pool') {
          createSeq += 1;
          const poolId = createSeq === 1 ? pool2Addr : pool3Addr;
          const txId = (createSeq === 1 ? 'b2' : 'b3').repeat(32);
          pendingCreated.push({ poolId, txId });
          txStatus.set(txId, 'in_mempool');
          spendableMl = Math.max(0, Number((spendableMl - 40_000.05).toFixed(6)));
          return { result: { tx_id: txId, fee: { decimal: '0.05' } } };
        }
        if (method === 'delegation_create') {
          const p = (params ?? {}) as { pool_id?: string };
          const dId = p.pool_id === pool2Addr ? delg2Addr : delg3Addr;
          chainDelgs.push({ poolId: String(p.pool_id), delegationId: dId, balanceMl: 0 });
          return { result: { delegation_id: dId, tx_id: 'dc'.repeat(32) } };
        }
        if (method === 'delegation_stake') {
          stakeSeq += 1;
          const p = (params ?? {}) as { amount?: { decimal?: string }; delegation_id?: string };
          const amt = Number(p.amount?.decimal ?? 0);
          const txId = (stakeSeq === 1 ? 'd2' : 'd3').repeat(32);
          txStatus.set(txId, 'in_mempool');
          spendableMl = Math.max(0, Number((spendableMl - amt - 0.02).toFixed(6)));
          return { result: { tx_id: txId, fee: { decimal: '0.02' } } };
        }
        if (method === 'transaction_get') {
          const p = (params ?? {}) as { transaction_id?: string };
          const st = p.transaction_id ? txStatus.get(p.transaction_id) : undefined;
          if (st === 'confirmed') return { result: { state: 'confirmed', confirmations: 1 } };
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 's2-lifecycle');
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        const rsUp = engine.updateRewardStrategy({
          mode: 'auto_fill_pools',
          maxPoolCap: 3,
          customLaunchThresholdMl: 40_025,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'lowest_saturation',
          autoAdjustWithPrice: false,
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        });
        assert.equal(rsUp.ok, true);
        engine.setAutopilot(true);

        const svc = getAutopilotSvc(engine);
        const countMethod = (m: string) => rpcCalls.filter((c) => c.method === m).length;

        // Tick 1: Pool #1 at 100% -> spawns Pool #2 (CREATING_POOL)
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 1);
        assert.equal(countMethod('delegation_stake'), 0);
        const pool2Creating = engine.getState().pools.find((p) => p.state === 'CREATING_POOL');
        assert.ok(pool2Creating, 'Tick 1 must create Pool #2 in CREATING_POOL state');
        assert.ok(
          typeof engine.getState().rewardStrategy.autoLaunchLastCreatedAt === 'string' &&
            Number.isFinite(Date.parse(engine.getState().rewardStrategy.autoLaunchLastCreatedAt!)),
          'autoLaunchLastCreatedAt must be populated on autonomous pool creation'
        );

        // Tick 2: Pool #2 still CREATING_POOL -> 0 new creates, 0 stakes
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 1);
        assert.equal(countMethod('delegation_stake'), 0);

        // Pool #2 confirms on-chain -> Tick 3: Auto-Fills Pool #2 (+559,990 ML), 0 creates on same tick
        chainPools.push({ poolId: pool2Addr, pledgeMl: 40_000, balanceMl: 40_000, txId: pendingCreated[0].txId });
        txStatus.set(pendingCreated[0].txId, 'confirmed');
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('delegation_create'), 1);
        assert.equal(countMethod('delegation_stake'), 1);
        const stake1Params = rpcCalls.find((c) => c.method === 'delegation_stake')?.params as {
          amount?: { decimal?: string };
        };
        assert.equal(Number(stake1Params?.amount?.decimal), 559_990);
        assert.equal(countMethod('staking_create_pool'), 1, 'Must NOT spawn Pool #3 on same tick as Auto-Fill');

        // Tick 4: Pool #2 delegation_stake still in mempool -> awaiting_pool_or_funds, 0 creates
        await svc.stepMainnetAutopilot();
        assert.equal(svc.evaluateAutoFillStatus().phase, 'awaiting_pool_or_funds');
        assert.equal(countMethod('staking_create_pool'), 1);

        // Pool #2 fill confirms on-chain -> Tick 5: spawns Pool #3 (activePools === 3 === maxPoolCap), stays auto_fill_pools
        chainPools.find((p) => p.poolId === pool2Addr)!.balanceMl = 599_990;
        chainDelgs.find((d) => d.poolId === pool2Addr)!.balanceMl = 559_990;
        txStatus.set('d2'.repeat(32), 'confirmed');
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 2);
        assert.equal(engine.getState().pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length, 3);
        assert.equal(engine.getState().rewardStrategy.mode, 'auto_fill_pools');

        // Pool #3 confirms -> Tick 6: Auto-Fills Pool #3 (+559,990 ML); while in mempool stays awaiting_pool_or_funds & auto_fill_pools
        chainPools.push({ poolId: pool3Addr, pledgeMl: 40_000, balanceMl: 40_000, txId: pendingCreated[1].txId });
        txStatus.set(pendingCreated[1].txId, 'confirmed');
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('delegation_stake'), 2);
        assert.equal(engine.getState().rewardStrategy.autoFillPhase, 'awaiting_pool_or_funds');
        assert.equal(
          engine.getState().rewardStrategy.mode,
          'auto_fill_pools',
          'Must NOT prematurely Auto-Fallback to sweep_to_wallet while Pool #3 fill is in mempool'
        );

        // Pool #3 fill confirms on-chain -> Tick 7: saturated_at_cap -> Auto-Fallback to sweep_to_wallet + reset Auto-Launch
        chainPools.find((p) => p.poolId === pool3Addr)!.balanceMl = 599_990;
        chainDelgs.find((d) => d.poolId === pool3Addr)!.balanceMl = 559_990;
        txStatus.set('d3'.repeat(32), 'confirmed');
        await svc.stepMainnetAutopilot();
        const rsDone = engine.getState().rewardStrategy;
        assert.equal(rsDone.autoFillPhase, 'saturated_at_cap');
        assert.equal(rsDone.mode, 'sweep_to_wallet');
        assert.equal(rsDone.launchBehavior, 'manual_hold');
        assert.equal(rsDone.autoLaunchConfirmedAt, null);
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 2. Auto-Fill (selected_pool) + Auto-Launch ON: autoFillTargetPoolId advances to newly created Pool #2
    {
      const pool1Addr = makeMainnetAddr('mpool', 0x71);
      const delg1Addr = makeMainnetAddr('mdelg', 0x81);
      const pool2Addr = makeMainnetAddr('mpool', 0x72);
      const delg2Addr = makeMainnetAddr('mdelg', 0x82);
      let spendableMl = 1_000_000;
      const rpcCalls: Array<{ method: string; params: unknown }> = [];
      const chainPools = [
        { poolId: pool1Addr, pledgeMl: 40_000, balanceMl: 599_990, txId: '21'.repeat(32) },
      ];
      const chainDelgs = [
        { poolId: pool1Addr, delegationId: delg1Addr, balanceMl: 559_990 },
      ];
      const txStatus = new Map<string, 'in_mempool' | 'confirmed'>();

      const mockWallet = await startMockRpcServer(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-2', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: chainPools.map((p) => ({
              pool_id: p.poolId,
              pledge: { decimal: String(p.pledgeMl) },
              staker_balance: { decimal: String(p.pledgeMl) },
              balance: { decimal: String(p.balanceMl) },
              decommission_key: coldAddr,
              creation_tx_id: p.txId,
            })),
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: chainDelgs.map((d) => ({
              pool_id: d.poolId,
              delegation_id: d.delegationId,
              balance: { decimal: String(d.balanceMl) },
            })),
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_start') return { result: null };
        if (method === 'staking_create_pool') {
          const txId = 'e2'.repeat(32);
          txStatus.set(txId, 'in_mempool');
          spendableMl = Math.max(0, Number((spendableMl - 40_000.05).toFixed(6)));
          return { result: { tx_id: txId, fee: { decimal: '0.05' } } };
        }
        if (method === 'delegation_create') {
          chainDelgs.push({ poolId: pool2Addr, delegationId: delg2Addr, balanceMl: 0 });
          return { result: { delegation_id: delg2Addr, tx_id: 'f2'.repeat(32) } };
        }
        if (method === 'delegation_stake') {
          const p = (params ?? {}) as { amount?: { decimal?: string } };
          spendableMl = Math.max(0, Number((spendableMl - Number(p.amount?.decimal ?? 0) - 0.02).toFixed(6)));
          txStatus.set('f3'.repeat(32), 'in_mempool');
          return { result: { tx_id: 'f3'.repeat(32), fee: { decimal: '0.02' } } };
        }
        if (method === 'transaction_get') {
          const p = (params ?? {}) as { transaction_id?: string };
          return { result: { state: txStatus.get(p.transaction_id || '') || 'in_mempool' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const dataDir = path.join(tempRoot, 's2-selected-pool');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        const pool1 = engine.getState().pools[0];
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 4,
            customLaunchThresholdMl: 40_025,
            autoFillTargetSaturationPct: 100,
            autoFillPoolSelection: 'selected_pool',
            autoFillTargetPoolId: pool1.id,
            autoAdjustWithPrice: false,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        engine.setAutopilot(true);

        const svc = getAutopilotSvc(engine);
        await svc.stepMainnetAutopilot();
        const pool2 = engine.getState().pools.find((p) => p.id !== pool1.id);
        assert.ok(pool2, 'Pool #2 must be spawned');
        assert.equal(
          engine.getState().rewardStrategy.autoFillTargetPoolId,
          pool2.id,
          'selected_pool mode must auto-advance autoFillTargetPoolId to newly created Pool #2'
        );
        assert.equal(readProfile(dataDir).autoFillTargetPoolId, pool2.id);

        // Confirm Pool #2 on-chain -> must fill Pool #2 instead of launching Pool #3
        chainPools.push({ poolId: pool2Addr, pledgeMl: 40_000, balanceMl: 40_000, txId: 'e2'.repeat(32) });
        txStatus.set('e2'.repeat(32), 'confirmed');
        await svc.stepMainnetAutopilot();
        assert.equal(rpcCalls.filter((c) => c.method === 'staking_create_pool').length, 1);
        assert.equal(rpcCalls.filter((c) => c.method === 'delegation_stake').length, 1);
        const stakeCall = rpcCalls.find((c) => c.method === 'delegation_stake')?.params as {
          delegation_id?: string;
        };
        assert.equal(stakeCall?.delegation_id, delg2Addr);
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 3. Auto-Fill OFF (hold_and_accumulate) + Auto-Launch ON (50,025 ML => 10,000 ML self-delegation)
    {
      const pool1Addr = makeMainnetAddr('mpool', 0x91);
      const delg1Addr = makeMainnetAddr('mdelg', 0x92);
      const pool2Addr = makeMainnetAddr('mpool', 0x93);
      let spendableMl = 250_000;
      let createSeq = 0;
      const rpcCalls: Array<{ method: string; params: unknown }> = [];
      const chainPools: Array<{ poolId: string; pledgeMl: number; balanceMl: number; txId: string }> = [];
      const chainDelgs: Array<{ poolId: string; delegationId: string; balanceMl: number }> = [];
      const txStatus = new Map<string, 'in_mempool' | 'confirmed'>();

      const mockWallet = await startMockRpcServer(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-3', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: chainPools.map((p) => ({
              pool_id: p.poolId,
              pledge: { decimal: String(p.pledgeMl) },
              staker_balance: { decimal: String(p.pledgeMl) },
              balance: { decimal: String(p.balanceMl) },
              decommission_key: coldAddr,
              creation_tx_id: p.txId,
            })),
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: chainDelgs.map((d) => ({
              pool_id: d.poolId,
              delegation_id: d.delegationId,
              balance: { decimal: String(d.balanceMl) },
            })),
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_start') return { result: null };
        if (method === 'staking_create_pool') {
          createSeq += 1;
          const txId = (createSeq === 1 ? 'a1' : 'a2').repeat(32);
          txStatus.set(txId, 'in_mempool');
          spendableMl = Math.max(0, Number((spendableMl - 40_000.05).toFixed(6)));
          return { result: { tx_id: txId, fee: { decimal: '0.05' } } };
        }
        if (method === 'delegation_create') {
          chainDelgs.push({ poolId: pool1Addr, delegationId: delg1Addr, balanceMl: 0 });
          return { result: { delegation_id: delg1Addr, tx_id: 'c1'.repeat(32) } };
        }
        if (method === 'delegation_stake') {
          const p = (params ?? {}) as { amount?: { decimal?: string } };
          spendableMl = Math.max(0, Number((spendableMl - Number(p.amount?.decimal ?? 0) - 0.02).toFixed(6)));
          txStatus.set('c2'.repeat(32), 'in_mempool');
          return { result: { tx_id: 'c2'.repeat(32), fee: { decimal: '0.02' } } };
        }
        if (method === 'transaction_get') {
          const p = (params ?? {}) as { transaction_id?: string };
          return { result: { state: txStatus.get(p.transaction_id || '') || 'in_mempool' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 's2-hold-and-accumulate');
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            maxPoolCap: 2,
            customLaunchThresholdMl: 50_025,
            autoAdjustWithPrice: false,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        engine.setAutopilot(true);
        const svc = getAutopilotSvc(engine);
        const countMethod = (m: string) => rpcCalls.filter((c) => c.method === m).length;

        // Tick 1: spawns Pool #1 (CREATING_POOL)
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 1);

        // Tick 2: waits while CREATING_POOL
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 1);

        // Pool #1 confirms -> sync queues & stakes 10,000 ML self-delegation; must NOT launch Pool #2 yet
        chainPools.push({ poolId: pool1Addr, pledgeMl: 40_000, balanceMl: 40_000, txId: 'a1'.repeat(32) });
        txStatus.set('a1'.repeat(32), 'confirmed');
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('delegation_stake'), 1);
        const selfStakeParams = rpcCalls.find((c) => c.method === 'delegation_stake')?.params as {
          amount?: { decimal?: string };
        };
        assert.equal(Number(selfStakeParams?.amount?.decimal), 10_000);
        assert.equal(countMethod('staking_create_pool'), 1);

        // Tick 4: pendingSelfDelegationTxByPool still in mempool -> must wait
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 1);

        // Self-delegation confirms -> Tick 5: spawns Pool #2 (reaches maxPoolCap: 2) -> auto-fallback to sweep_to_wallet & reset Auto-Launch
        chainPools[0].balanceMl = 50_000;
        chainDelgs[0].balanceMl = 10_000;
        txStatus.set('c2'.repeat(32), 'confirmed');
        await svc.stepMainnetAutopilot();
        assert.equal(countMethod('staking_create_pool'), 2);
        const rsEnd = engine.getState().rewardStrategy;
        assert.equal(rsEnd.mode, 'sweep_to_wallet');
        assert.equal(rsEnd.launchBehavior, 'manual_hold');
        assert.equal(rsEnd.autoLaunchConfirmedAt, null);
        // keep pool2Addr referenced cleanly
        assert.ok(validatePoolAddrHelper(pool2Addr));
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 4. Ambiguous staking_create_pool timeout (autonomous, manual launchReadyPools, manual createMainnetPoolConfirmed, socket drop, restart persistence, clear on discovery)
    {
      const discoveredPoolAddr = makeMainnetAddr('mpool', 0xa5);
      let createError: string | null = 'request timed out waiting for wallet-rpc-daemon';
      let dropSocketOnCreate = false;
      let chainPools: Array<{ poolId: string; pledgeMl: number; balanceMl: number; txId: string }> = [];
      let spendableMl = 200_000;

      const mockWallet = await startMockRpcServer(async (method) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-4', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: chainPools.map((p) => ({
              pool_id: p.poolId,
              pledge: { decimal: String(p.pledgeMl) },
              staker_balance: { decimal: String(p.pledgeMl) },
              balance: { decimal: String(p.balanceMl) },
              decommission_key: coldAddr,
              creation_tx_id: p.txId,
            })),
          };
        }
        if (method === 'delegation_list_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_create_pool') {
          if (dropSocketOnCreate) {
            return null;
          }
          if (createError) {
            return { error: { code: -32000, message: createError } };
          }
          return { result: { tx_id: '77'.repeat(32) } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const dataDir = path.join(tempRoot, 's2-timeout');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            maxPoolCap: 3,
            customLaunchThresholdMl: 40_025,
            autoAdjustWithPrice: false,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        engine.setAutopilot(true);
        const svc = getAutopilotSvc(engine);

        // Autonomous timeout
        await svc.stepMainnetAutopilot();
        const rsAfterAutoTimeout = engine.getState().rewardStrategy;
        assert.equal(rsAfterAutoTimeout.launchBehavior, 'manual_hold');
        assert.equal(rsAfterAutoTimeout.autoLaunchConfirmedAt, null);
        assert.ok(rsAfterAutoTimeout.autoLaunchPausedReason && /timeout/i.test(rsAfterAutoTimeout.autoLaunchPausedReason));
        assert.ok(
          typeof rsAfterAutoTimeout.autoLaunchTimeoutCooldownRemainingSec === 'number' &&
            rsAfterAutoTimeout.autoLaunchTimeoutCooldownRemainingSec > 0
        );
        const persistedPending = JSON.parse(
          fs.readFileSync(path.join(dataDir, 'pending-self-delegations.json'), 'utf8')
        ) as { pendingPoolCreateTimeoutAtMs?: number | null };
        assert.ok(typeof persistedPending.pendingPoolCreateTimeoutAtMs === 'number');

        // Re-confirming during cooldown -> 409
        const reEnableBlocked = engine.updateRewardStrategy({
          launchBehavior: 'auto_launch',
          confirmAutoLaunch: true,
        });
        assert.equal(reEnableBlocked.ok, false);
        assert.equal(reEnableBlocked.statusCode, 409);

        // Restart persistence: engine reloaded while cooldown active stays manual_hold
        engine.dispose();
        const restarted = new OrchestratorEngine();
        try {
          assert.equal(restarted.getState().rewardStrategy.launchBehavior, 'manual_hold');
          const stillBlocked = restarted.updateRewardStrategy({
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          });
          assert.equal(stillBlocked.ok, false);
          assert.equal(stillBlocked.statusCode, 409);

          // Discovering a new confirmed mpool1... pool clears pendingPoolCreateTimeoutAtMs immediately
          chainPools = [
            { poolId: discoveredPoolAddr, pledgeMl: 40_000, balanceMl: 40_000, txId: 'aa'.repeat(32) },
          ];
          assert.equal((await restarted.syncLiveMainnetFromWalletRpc(true)).ok, true);
          assert.equal(restarted.getState().rewardStrategy.autoLaunchTimeoutCooldownRemainingSec, null);
          assert.equal(
            restarted.updateRewardStrategy({
              launchBehavior: 'auto_launch',
              confirmAutoLaunch: true,
            }).ok,
            true
          );

          // Manual launchReadyPools() timeout while Auto-Launch ON also records timeout & pauses Auto-Launch
          const launchTimeoutRes = await getAutopilotSvc(restarted).hasActivePoolCreateTimeout();
          assert.equal(launchTimeoutRes, false);
          const manualLaunchRes = await restarted.launchReadyPools();
          assert.equal(manualLaunchRes.ok, false);
          assert.equal(restarted.getState().rewardStrategy.launchBehavior, 'manual_hold');
          assert.equal(getAutopilotSvc(restarted).hasActivePoolCreateTimeout(), true);

          // Clear timeout via helper, re-confirm, test manual createMainnetPoolConfirmed() timeout
          assert.equal(getAutopilotSvc(restarted).clearPendingPoolCreateTimeout(), true);
          assert.equal(
            restarted.updateRewardStrategy({
              launchBehavior: 'auto_launch',
              confirmAutoLaunch: true,
            }).ok,
            true
          );
          const manualCreateRes = await restarted.createMainnetPoolConfirmed({ count: 1 });
          assert.equal(manualCreateRes.ok, false);
          assert.equal(restarted.getState().rewardStrategy.launchBehavior, 'manual_hold');
          assert.equal(getAutopilotSvc(restarted).hasActivePoolCreateTimeout(), true);
          assert.equal(
            manualCreateRes.state.rewardStrategy.launchBehavior,
            'manual_hold',
            'createMainnetPoolConfirmed() timeout must return fresh launchBehavior: manual_hold'
          );
          assert.ok(
            typeof manualCreateRes.state.rewardStrategy.autoLaunchTimeoutCooldownRemainingSec ===
              'number' &&
              manualCreateRes.state.rewardStrategy.autoLaunchTimeoutCooldownRemainingSec > 0,
            'createMainnetPoolConfirmed() timeout must return fresh autoLaunchTimeoutCooldownRemainingSec > 0'
          );

          // Mid-response socket drop on staking_create_pool (post-send disconnect with no JSON-RPC reply)
          assert.equal(getAutopilotSvc(restarted).clearPendingPoolCreateTimeout(), true);
          assert.equal(
            restarted.updateRewardStrategy({
              launchBehavior: 'auto_launch',
              confirmAutoLaunch: true,
            }).ok,
            true
          );
          restarted.setAutopilot(true);
          dropSocketOnCreate = true;
          await getAutopilotSvc(restarted).stepMainnetAutopilot();
          assert.equal(
            restarted.getState().rewardStrategy.launchBehavior,
            'manual_hold',
            'Post-send socket drop on autonomous staking_create_pool must pause Auto-Launch'
          );
          assert.equal(getAutopilotSvc(restarted).hasActivePoolCreateTimeout(), true);
          assert.ok(
            typeof restarted.getState().rewardStrategy.autoLaunchTimeoutCooldownRemainingSec ===
              'number' &&
              restarted.getState().rewardStrategy.autoLaunchTimeoutCooldownRemainingSec! > 0
          );
          dropSocketOnCreate = false;

          // Also verify manual createMainnetPoolConfirmed() mid-response socket drop sets cooldown on returned state
          assert.equal(getAutopilotSvc(restarted).clearPendingPoolCreateTimeout(), true);
          assert.equal(
            restarted.updateRewardStrategy({
              launchBehavior: 'auto_launch',
              confirmAutoLaunch: true,
            }).ok,
            true
          );
          dropSocketOnCreate = true;
          const socketDropManualRes = await restarted.createMainnetPoolConfirmed({ count: 1 });
          assert.equal(socketDropManualRes.ok, false);
          assert.equal(socketDropManualRes.state.rewardStrategy.launchBehavior, 'manual_hold');
          assert.ok(
            typeof socketDropManualRes.state.rewardStrategy
              .autoLaunchTimeoutCooldownRemainingSec === 'number' &&
              socketDropManualRes.state.rewardStrategy.autoLaunchTimeoutCooldownRemainingSec > 0
          );
          dropSocketOnCreate = false;

          // Verify fallback classification when rpcResponded/ambiguousTransport are undefined vs ECONNREFUSED
          const hostRef = (
            getAutopilotSvc(restarted) as unknown as {
              host: {
                callLocalMintlayerRpc: (
                  target: 'node' | 'wallet',
                  method: string,
                  params: unknown
                ) => Promise<{
                  ok: boolean;
                  result?: unknown;
                  error?: string;
                  rpcResponded?: boolean;
                  ambiguousTransport?: boolean;
                }>;
              };
            }
          ).host;
          const origCallRpc = hostRef.callLocalMintlayerRpc;
          try {
            // Unreachable message without rpcResponded/ambiguousTransport -> ambiguous timeout
            assert.equal(getAutopilotSvc(restarted).clearPendingPoolCreateTimeout(), true);
            assert.equal(
              restarted.updateRewardStrategy({
                launchBehavior: 'auto_launch',
                confirmAutoLaunch: true,
              }).ok,
              true
            );
            restarted.setAutopilot(true);
            hostRef.callLocalMintlayerRpc = async (target, method, params) => {
              if (method === 'staking_create_pool') {
                return {
                  ok: false,
                  error:
                    'Cannot reach local Mintlayer wallet-rpc-daemon at http://127.0.0.1:12345 for staking_create_pool. Verify node-daemon and wallet-rpc-daemon are running.',
                };
              }
              return origCallRpc(target, method, params);
            };
            await getAutopilotSvc(restarted).stepMainnetAutopilot();
            assert.equal(restarted.getState().rewardStrategy.launchBehavior, 'manual_hold');
            assert.equal(getAutopilotSvc(restarted).hasActivePoolCreateTimeout(), true);

            // Explicit ECONNREFUSED (ambiguousTransport: false) -> must NOT trigger ambiguous timeout hold-off
            assert.equal(getAutopilotSvc(restarted).clearPendingPoolCreateTimeout(), true);
            assert.equal(
              restarted.updateRewardStrategy({
                launchBehavior: 'auto_launch',
                confirmAutoLaunch: true,
              }).ok,
              true
            );
            hostRef.callLocalMintlayerRpc = async (target, method, params) => {
              if (method === 'staking_create_pool') {
                return {
                  ok: false,
                  rpcResponded: false,
                  ambiguousTransport: false,
                  error:
                    'Local wallet-rpc-daemon is not listening on http://127.0.0.1:12345 (connection refused). Start node-daemon and wallet-rpc-daemon first.',
                };
              }
              return origCallRpc(target, method, params);
            };
            await getAutopilotSvc(restarted).stepMainnetAutopilot();
            assert.equal(
              getAutopilotSvc(restarted).hasActivePoolCreateTimeout(),
              false,
              'Pre-connect ECONNREFUSED must NOT trigger ambiguous timeout hold-off'
            );
            assert.equal(restarted.getState().rewardStrategy.launchBehavior, 'auto_launch');
          } finally {
            hostRef.callLocalMintlayerRpc = origCallRpc;
          }
          createError = null;
        } finally {
          restarted.dispose();
        }
      } finally {
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 5. Ambiguous Auto-Fill delegation_stake timeout (within 10m vs past 10m)
    {
      const pool1Addr = makeMainnetAddr('mpool', 0xb1);
      const delg1Addr = makeMainnetAddr('mdelg', 0xb2);
      const mockWallet = await startMockRpcServer(async (method) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-5', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: '1000000' }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: [
              {
                pool_id: pool1Addr,
                pledge: { decimal: '40000' },
                staker_balance: { decimal: '40000' },
                balance: { decimal: '599990' },
                decommission_key: coldAddr,
                creation_tx_id: '51'.repeat(32),
              },
            ],
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: [
              { pool_id: pool1Addr, delegation_id: delg1Addr, balance: { decimal: '559990' } },
            ],
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 's2-autofill-timeout');
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'auto_fill_pools',
            maxPoolCap: 1,
            autoFillTargetSaturationPct: 100,
            autoFillPoolSelection: 'lowest_saturation',
            autoAdjustWithPrice: false,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        engine.setAutopilot(true);
        const svc = getAutopilotSvc(engine);
        const pool1 = engine.getState().pools[0];

        // Inject unresolved ambiguous delegation_stake timeout within 10m
        svc.pendingSelfDelegationTxByPool.set(pool1Addr, {
          delegationId: delg1Addr,
          txId: null,
          baselineBalanceAtoms: 559_990n * 100_000_000_000n,
          targetAtoms: 1000n * 100_000_000_000n,
          dispatchedAtMs: Date.now() - 60_000,
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
          source: 'auto_fill',
        });
        assert.equal(svc.evaluateAutoFillStatus().phase, 'awaiting_pool_or_funds');
        await svc.stepMainnetAutopilot();
        assert.equal(engine.getState().rewardStrategy.mode, 'auto_fill_pools', 'Must NOT fall back prematurely');
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');

        // Age dispatchedAtMs past 10m cooldown -> auto-pauses Auto-Launch while keeping awaiting_pool_or_funds
        svc.pendingSelfDelegationTxByPool.get(pool1Addr)!.dispatchedAtMs =
          Date.now() - AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS - 5_000;
        await svc.stepMainnetAutopilot();
        assert.equal(svc.evaluateAutoFillStatus().phase, 'awaiting_pool_or_funds');
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.ok(
          engine.getState().rewardStrategy.autoLaunchPausedReason?.includes(pool1.label),
          'Paused reason must mention the affected pool label'
        );

        // Final Audit Finding 1: Aged (>10m) ambiguous delegation_stake timeout must ALSO auto-pause
        // in hold_and_accumulate, on a non-selected / PAUSED_MAINTENANCE pool, and fall back to poolAddr.
        svc.pendingSelfDelegationTxByPool.clear();
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            maxPoolCap: 5,
            customLaunchThresholdMl: 40_025,
            autoAdjustWithPrice: false,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        engine.setAutopilot(true);
        pool1.state = 'PAUSED_MAINTENANCE';
        svc.pendingSelfDelegationTxByPool.set(pool1Addr, {
          delegationId: delg1Addr,
          txId: null,
          baselineBalanceAtoms: 559_990n * 100_000_000_000n,
          targetAtoms: 1_000n * 100_000_000_000n,
          dispatchedAtMs: Date.now() - AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS - 1_000,
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
          source: 'manual_topup',
        });
        await svc.stepMainnetAutopilot();
        assert.equal(
          engine.getState().rewardStrategy.launchBehavior,
          'manual_hold',
          'Aged ambiguous timeout in hold_and_accumulate on PAUSED_MAINTENANCE pool must auto-pause'
        );
        assert.ok(
          engine.getState().rewardStrategy.autoLaunchPausedReason?.includes(pool1.label),
          'Paused reason in hold_and_accumulate must name the affected pool label'
        );

        // Also check fallback to raw poolAddr when the pool is not in state.pools, at exact >= 10m boundary
        svc.pendingSelfDelegationTxByPool.clear();
        const orphanPoolAddr = makeMainnetAddr('mpool', 0xbe);
        const orphanDelgAddr = makeMainnetAddr('mdelg', 0xbf);
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        svc.pendingSelfDelegationTxByPool.set(orphanPoolAddr, {
          delegationId: orphanDelgAddr,
          txId: null,
          baselineBalanceAtoms: 0n,
          targetAtoms: 500n * 100_000_000_000n,
          dispatchedAtMs: Date.now() - AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS,
          ambiguousTimeout: true,
          principalAlreadyCredited: false,
          source: 'pool_creation',
        });
        await svc.stepMainnetAutopilot();
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.ok(
          engine.getState().rewardStrategy.autoLaunchPausedReason?.includes(orphanPoolAddr),
          'Paused reason must fall back to poolAddr when pool is not in state.pools'
        );
        svc.pendingSelfDelegationTxByPool.clear();
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 6. Error classification & safety gates
    {
      let addressShowMode: 'ok' | 'fail' | 'cold_in_hot' = 'ok';
      let createError: string | null = null;
      let createCalls = 0;
      let spendableMl = 50_000;

      const mockWallet = await startMockRpcServer(async (method) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-6', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') {
          if (addressShowMode === 'fail') {
            return { error: { code: -32000, message: 'address_show failed' } };
          }
          if (addressShowMode === 'cold_in_hot') {
            return { result: [{ index: 0, address: coldAddr }] };
          }
          return { result: [{ index: 0, address: hotAddr }] };
        }
        if (method === 'account_balance') {
          return { result: { coins: { decimal: String(spendableMl) }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') return { result: [] };
        if (method === 'delegation_list_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_create_pool') {
          createCalls += 1;
          return { error: { code: -32000, message: createError || 'Generic RPC failure' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 's2-errors-and-gates');
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        const reArm = () => {
          assert.equal(
            engine.updateRewardStrategy({
              mode: 'hold_and_accumulate',
              maxPoolCap: 5,
              customLaunchThresholdMl: 40_025,
              autoAdjustWithPrice: false,
              launchBehavior: 'auto_launch',
              confirmAutoLaunch: true,
            }).ok,
            true
          );
          engine.setAutopilot(true);
        };
        const svc = getAutopilotSvc(engine);

        // 6a. Transient UTXO error -> keeps auto_launch + 60s backoff
        reArm();
        createError = 'Not enough confirmed UTXOs';
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 1);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.ok(svc.autoLaunchBackoffUntilMs > Date.now());
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 1, 'Immediate second tick during 60s backoff must NOT call staking_create_pool');
        svc.autoLaunchBackoffUntilMs = 0;

        // 6b. Wallet locked error -> sets lock state 'locked', keeps auto_launch
        createError = 'Wallet is locked — passphrase required';
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 2);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(
          (engine as unknown as { walletLockState: string }).walletLockState,
          'locked'
        );

        // 6c. 3 consecutive hard RPC errors (including bare "coin", "timelocked", and bare "change") -> pause Auto-Launch without backoff or false lock
        createError = 'Invalid coin parameter in staking request';
        await svc.stepMainnetAutopilot();
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(
          svc.autoLaunchBackoffUntilMs,
          0,
          'Non-transient "invalid coin parameter" must NOT trigger 60s transient backoff'
        );
        createError = 'Cannot spend timelocked output before maturity';
        await svc.stepMainnetAutopilot();
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'auto_launch');
        assert.equal(
          (engine as unknown as { walletLockState: string }).walletLockState,
          'unlocked',
          'On-chain "timelocked output" must NOT falsely mark wallet locked'
        );
        createError = 'Rejected pool parameter change';
        await svc.stepMainnetAutopilot();
        assert.equal(
          svc.autoLaunchBackoffUntilMs,
          0,
          'Non-transient "parameter change" must NOT trigger 60s transient backoff'
        );
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.ok(engine.getState().rewardStrategy.autoLaunchPausedReason);
        assert.equal(createCalls, 5);

        // 6d. Custody failure: Cold in Hot pauses immediately on 1st failure
        reArm();
        addressShowMode = 'cold_in_hot';
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.ok(/cold|hot/i.test(engine.getState().rewardStrategy.autoLaunchPausedReason || ''));

        // 6e. Custody failure: address_show failure pauses immediately on 1st failure
        addressShowMode = 'ok';
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        reArm();
        assert.equal(engine.getState().autopilotEnabled, true);
        addressShowMode = 'fail';
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5);
        assert.equal(engine.getState().rewardStrategy.launchBehavior, 'manual_hold');
        assert.ok(/address_show|custody/i.test(engine.getState().rewardStrategy.autoLaunchPausedReason || ''));
        addressShowMode = 'ok';
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);

        // 6f. Operator-paused staking blocks autonomous staking_create_pool
        reArm();
        (engine as unknown as { operatorPausedMainnetStaking: boolean }).operatorPausedMainnetStaking = true;
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5);
        (engine as unknown as { operatorPausedMainnetStaking: boolean }).operatorPausedMainnetStaking = false;

        // 6g. PC Resource Guard cap blocks autonomous staking_create_pool
        const guard = (engine as unknown as {
          pcResourceGuard: {
            updateConfig: (p: Record<string, unknown>) => unknown;
            triggerDrill: (d: string) => void;
          };
        }).pcResourceGuard;
        const st = getInternalState(engine);
        const seedPool = makeSeededActivePool(coldAddr);
        st.pools.push(seedPool);
        guard.updateConfig({ scalingTier: 'unrestricted', customPoolCap: 1 });
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5);
        guard.updateConfig({ scalingTier: 'unrestricted', customPoolCap: 10 });

        // 6h. Low-Disk Emergency Brake blocks autonomous staking_create_pool
        guard.triggerDrill('low_disk_emergency_brake');
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5);
        guard.triggerDrill('normal');

        // 6i. Dynamic gas + queued self-delegation reserve protection blocks autonomous staking_create_pool
        seedPool.pendingSelfDelegationTargetMl = 20_000;
        spendableMl = 50_000; // 40,000 + 25 + 20,000 = 60,025 > 50,000
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5);

        // Dynamic gas scaling alone: 50 active pools -> effectiveFeeReserveMl = max(25, 50*0.5+2) = 27 ML
        seedPool.pendingSelfDelegationTargetMl = null;
        const extraPools: StakingPool[] = [];
        for (let i = 2; i <= 50; i++) {
          const p = makeSeededActivePool(coldAddr, {
            id: `pool-dyn-${i}`,
            label: `Pool #${i}`,
            poolAddress: makeMainnetAddr('mpool', i + 0x40),
          });
          extraPools.push(p);
          st.pools.push(p);
        }
        assert.equal(
          engine.updateRewardStrategy({ maxPoolCap: 60 }).ok,
          true
        );
        guard.updateConfig({ scalingTier: 'unrestricted', customPoolCap: 60 });
        spendableMl = 40_026; // >= customLaunchThresholdMl (40,025), < 40,000 + 27 dynamic fee reserve
        await svc.stepMainnetAutopilot();
        assert.equal(createCalls, 5, 'Dynamic gas reserve (27 ML for 50 pools) must block 40,026 ML launch');
        // cleanup
        st.pools = st.pools.filter((p) => !extraPools.includes(p));

        // Final Audit Finding 4: Direct tryAutoSpawnPoolFromReserveUnlocked(false) serialization guards
        spendableMl = 200_000;
        st.vault.stagingVaultBalanceMl = 200_000;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          engine.updateRewardStrategy({
            mode: 'hold_and_accumulate',
            maxPoolCap: 10,
            customLaunchThresholdMl: 40_025,
            autoAdjustWithPrice: false,
            launchBehavior: 'auto_launch',
            confirmAutoLaunch: true,
          }).ok,
          true
        );
        engine.setAutopilot(true);
        guard.updateConfig({ scalingTier: 'unrestricted', customPoolCap: 10 });
        svc.autoLaunchBackoffUntilMs = 0;

        // 4a. Blocked while another pool is CREATING_POOL
        const creatingGuardPool = makeSeededActivePool(coldAddr, {
          id: 'pool-guard-creating',
          label: 'Guard Creating Pool',
          poolAddress: `pending-tx:${'cc'.repeat(32)}`,
          state: 'CREATING_POOL',
        });
        st.pools.push(creatingGuardPool);
        const directCreatingRes = await svc.tryAutoSpawnPoolFromReserveUnlocked(false);
        assert.equal(directCreatingRes.ok, false);
        assert.equal(directCreatingRes.spawnedCount, 0);
        assert.equal(createCalls, 5, 'Direct call must NOT invoke staking_create_pool during CREATING_POOL');
        st.pools = st.pools.filter((p) => p !== creatingGuardPool);

        // 4b. Blocked while a non-SWEPT_COMPLETE pool has pendingSelfDelegationTargetMl > 0
        seedPool.pendingSelfDelegationTargetMl = 500;
        const directQueuedRes = await svc.tryAutoSpawnPoolFromReserveUnlocked(false);
        assert.equal(directQueuedRes.ok, false);
        assert.equal(directQueuedRes.spawnedCount, 0);
        assert.equal(
          createCalls,
          5,
          'Direct call must NOT invoke staking_create_pool while self-delegation is queued'
        );
        seedPool.pendingSelfDelegationTargetMl = null;

        // 4c. Blocked while pendingSelfDelegationTxByPool has an in-flight entry
        svc.pendingSelfDelegationTxByPool.set(seedPool.poolAddress, {
          delegationId: makeMainnetAddr('mdelg', 0xce),
          txId: 'dd'.repeat(32),
          baselineBalanceAtoms: 0n,
          targetAtoms: 100n * 100_000_000_000n,
          dispatchedAtMs: Date.now(),
          ambiguousTimeout: false,
          principalAlreadyCredited: false,
          source: 'auto_fill',
        });
        const directInFlightRes = await svc.tryAutoSpawnPoolFromReserveUnlocked(false);
        assert.equal(directInFlightRes.ok, false);
        assert.equal(directInFlightRes.spawnedCount, 0);
        assert.equal(
          createCalls,
          5,
          'Direct call must NOT invoke staking_create_pool while pendingSelfDelegationTxByPool is non-empty'
        );
        svc.pendingSelfDelegationTxByPool.clear();
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 7. Final Audit Finding 2: promoting tracked CREATING_POOL does NOT clear pendingPoolCreateTimeoutAtMs;
    //    discovering a brand-new untracked mpool1... pool DOES clear it.
    {
      const poolAAddr = makeMainnetAddr('mpool', 0xd1);
      const poolBAddr = makeMainnetAddr('mpool', 0xd2);
      const txA = '1a'.repeat(32);
      const txB = '2b'.repeat(32);
      let chainPools: Array<{ poolId: string; pledgeMl: number; balanceMl: number; txId: string }> = [
        { poolId: poolAAddr, pledgeMl: 40_000, balanceMl: 40_000, txId: txA },
      ];
      const mockWallet = await startMockRpcServer(async (method) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-s2-7', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') {
          return { result: { coins: { decimal: '100000' }, locked_coins: { decimal: '0' } } };
        }
        if (method === 'staking_list_pools') {
          return {
            result: chainPools.map((p) => ({
              pool_id: p.poolId,
              pledge: { decimal: String(p.pledgeMl) },
              staker_balance: { decimal: String(p.pledgeMl) },
              balance: { decimal: String(p.balanceMl) },
              decommission_key: coldAddr,
              creation_tx_id: p.txId,
            })),
          };
        }
        if (method === 'delegation_list_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids') return { result: [] };
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') {
          return { result: { best_block_height: 900_000, is_initial_block_download: false } };
        }
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 's2-promoted-timeout-preserve');
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        const st = getInternalState(engine);
        st.pools.push(
          makeSeededActivePool(coldAddr, {
            id: 'pool-a-creating',
            label: 'Pool A',
            poolAddress: `pending-tx:${txA}`,
            state: 'CREATING_POOL',
            pendingCreationTxId: txA,
            pledgeMl: 40_000,
          })
        );
        const svc = getAutopilotSvc(engine);
        svc.recordPendingPoolCreateTimeout(Date.now(), 'Concurrent Pool B ambiguous timeout');
        assert.equal(svc.hasActivePoolCreateTimeout(), true);

        // Sync promotes tracked Pool A -> MUST preserve Pool B's timeout hold-off
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        const promotedA = engine.getState().pools.find((p) => p.id === 'pool-a-creating');
        assert.ok(promotedA);
        assert.equal(promotedA.poolAddress, poolAAddr);
        assert.equal(promotedA.state, 'STAKING_ACTIVE');
        assert.equal(
          svc.hasActivePoolCreateTimeout(),
          true,
          'Promoting an already-tracked CREATING_POOL must NOT clear pendingPoolCreateTimeoutAtMs'
        );

        // Now chain reveals brand-new untracked Pool B -> MUST clear timeout hold-off
        chainPools = [
          ...chainPools,
          { poolId: poolBAddr, pledgeMl: 40_000, balanceMl: 40_000, txId: txB },
        ];
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.ok(engine.getState().pools.some((p) => p.poolAddress === poolBAddr));
        assert.equal(
          svc.hasActivePoolCreateTimeout(),
          false,
          'Discovering a brand-new untracked mpool1... pool MUST clear pendingPoolCreateTimeoutAtMs'
        );
      } finally {
        engine.dispose();
        await mockWallet.close();
        await mockNode.close();
      }
    }

    // 8. Final Audit Finding 3: HTTP 408 and 499 on staking_create_pool are ambiguousTransport: true
    {
      for (const statusCode of [408, 499] as const) {
        const httpServer = http.createServer((req, res) => {
          let raw = '';
          req.on('data', (chunk) => {
            raw += chunk.toString('utf8');
          });
          req.on('end', () => {
            const parsed = JSON.parse(raw) as { id?: unknown; method?: string };
            const method = String(parsed.method || '');
            if (method === 'staking_create_pool') {
              res.writeHead(statusCode, { 'Content-Type': 'text/plain' });
              res.end(`HTTP ${statusCode}`);
              return;
            }
            let result: unknown = null;
            if (method === 'wallet_info') result = { wallet_id: `w-http-${statusCode}`, account_names: ['default'] };
            else if (method === 'staking_status') result = 'Staking';
            else if (method === 'address_show') result = [{ index: 0, address: hotAddr }];
            else if (method === 'account_balance') {
              result = { coins: { decimal: '100000' }, locked_coins: { decimal: '0' } };
            } else if (method === 'staking_list_pools') result = [];
            else if (method === 'delegation_list_ids') result = [];
            else if (method === 'staking_list_created_block_ids') result = [];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result }));
          });
        });
        await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
        const httpPort = (httpServer.address() as net.AddressInfo).port;
        const mockNode = await startMockRpcServer(async (method) => {
          if (method === 'chainstate_info') {
            return { result: { best_block_height: 900_000, is_initial_block_download: false } };
          }
          if (method === 'p2p_get_peer_count') return { result: 8 };
          return { result: null };
        });

        process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, `s2-http-${statusCode}`);
        process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
        process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${httpPort}`;
        const engine = new OrchestratorEngine();
        try {
          assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
          assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
          assert.equal(
            engine.updateRewardStrategy({
              mode: 'hold_and_accumulate',
              maxPoolCap: 3,
              customLaunchThresholdMl: 40_025,
              autoAdjustWithPrice: false,
              launchBehavior: 'auto_launch',
              confirmAutoLaunch: true,
            }).ok,
            true
          );
          engine.setAutopilot(true);
          const svc = getAutopilotSvc(engine);

          const hostRef = (
            svc as unknown as {
              host: {
                callLocalMintlayerRpc: (
                  target: 'node' | 'wallet',
                  method: string,
                  params: unknown
                ) => Promise<{
                  ok: boolean;
                  rpcResponded?: boolean;
                  ambiguousTransport?: boolean;
                }>;
              };
            }
          ).host;
          const directRpcRes = await hostRef.callLocalMintlayerRpc('wallet', 'staking_create_pool', {});
          assert.equal(directRpcRes.ok, false);
          assert.equal(
            directRpcRes.rpcResponded,
            false,
            `HTTP ${statusCode} must set rpcResponded: false`
          );
          assert.equal(
            directRpcRes.ambiguousTransport,
            true,
            `HTTP ${statusCode} must set ambiguousTransport: true`
          );

          await svc.stepMainnetAutopilot();
          assert.equal(
            svc.hasActivePoolCreateTimeout(),
            true,
            `HTTP ${statusCode} on staking_create_pool must trigger recordPendingPoolCreateTimeout()`
          );
          assert.equal(
            engine.getState().rewardStrategy.launchBehavior,
            'manual_hold',
            `HTTP ${statusCode} on staking_create_pool must pause Auto-Launch`
          );
        } finally {
          engine.dispose();
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
          await mockNode.close();
        }
      }
    }

    console.log(
      'verify-auto-launch Suite 2 PASSED (multi-pool lifecycle, selected_pool advance, hold_and_accumulate, timeouts, error classification, safety gates)'
    );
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
    if (prevEnv.MINTLAYER_WALLET_RPC_URL === undefined) {
      delete process.env.MINTLAYER_WALLET_RPC_URL;
    } else {
      process.env.MINTLAYER_WALLET_RPC_URL = prevEnv.MINTLAYER_WALLET_RPC_URL;
    }
    if (prevEnv.MINTLAYER_INDEXER_URL === undefined) delete process.env.MINTLAYER_INDEXER_URL;
    else process.env.MINTLAYER_INDEXER_URL = prevEnv.MINTLAYER_INDEXER_URL;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function validatePoolAddrHelper(addr: string): boolean {
  return addr.startsWith('mpool1');
}

async function runSuite3(): Promise<void> {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const repoRoot = path.resolve(__dirname, '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-auto-launch-s3-'));
  const prevEnv = {
    ML_POOLOPS_DATA_ROOT: process.env.ML_POOLOPS_DATA_ROOT,
    ML_POOLOPS_USER_DATA_DIR: process.env.ML_POOLOPS_USER_DATA_DIR,
    ML_POOLOPS_OFFLINE_TEST_MODE: process.env.ML_POOLOPS_OFFLINE_TEST_MODE,
    MINTLAYER_NODE_RPC_URL: process.env.MINTLAYER_NODE_RPC_URL,
    MINTLAYER_WALLET_RPC_URL: process.env.MINTLAYER_WALLET_RPC_URL,
    MINTLAYER_INDEXER_URL: process.env.MINTLAYER_INDEXER_URL,
  };

  process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
  process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'root');
  process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'user-data');
  process.env.MINTLAYER_NODE_RPC_URL = 'http://127.0.0.1:1';
  process.env.MINTLAYER_WALLET_RPC_URL = 'http://127.0.0.1:1';
  process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

  const mainAddr = makeMainnetAddr('mtc', 0x11);
  const coldAddr = makeMainnetAddr('mtc', 0xaa);

  try {
    const engine = new OrchestratorEngine();
    let baseState: OrchestratorState;
    try {
      assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
      baseState = structuredClone(engine.getState());
    } finally {
      engine.dispose();
    }

    const seededPool = makeSeededActivePool(coldAddr, {
      id: 'pool-s3-1',
      label: 'Pool #1',
      totalStakeMl: 120_000,
      saturationPct: 20,
      selfDelegation: {
        enabled: true,
        delegationId: makeMainnetAddr('mdelg', 0x51),
        stakedMl: 80_000,
        pendingRewardsMl: 0,
        totalHarvestedMl: 0,
        lastHarvestAt: null,
      },
    });
    baseState.pools = [seededPool];
    baseState.liveDaemonWallet.daemonReachable = true;
    baseState.liveDaemonWallet.walletOpen = true;
    baseState.liveDaemonWallet.walletLocked = false;
    baseState.liveDaemonWallet.confirmedSpendableMl = 90_000;
    baseState.rewardStrategy.maxPoolCap = 5;
    baseState.rewardStrategy.customLaunchThresholdMl = 45_025;
    baseState.rewardStrategy.launchSelfDelegationMl = 5_000;
    baseState.rewardStrategy.nextPoolReserveMl = 90_000;
    baseState.rewardStrategy.nextPoolProgressPct = 100;
    baseState.rewardStrategy.readyToLaunchPool = true;
    baseState.rewardStrategy.readyPoolsCount = 2;

    const noopAsync = async () => {};
    const renderCc = (st: OrchestratorState, advancedMode = true): string =>
      renderToStaticMarkup(
        React.createElement(CommandCenter, {
          state: st,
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
          onTopUpPoolSelfDelegation: noopAsync,
          onInstallCore: noopAsync,
          onStartCore: noopAsync,
          onStopCore: noopAsync,
          onRestartCore: noopAsync,
          onNavigateTab: () => {},
          onOpenGuide: () => {},
        })
      );

    // 1. Merged 2-card radio group (NOT 3 cards)
    {
      const sweepState = structuredClone(baseState);
      sweepState.rewardStrategy.mode = 'sweep_to_wallet';
      sweepState.rewardStrategy.launchBehavior = 'manual_hold';
      const sweepHtml = renderCc(sweepState, true);
      const radioMatches = sweepHtml.match(/role="radio"/g) ?? [];
      assert.equal(
        radioMatches.length,
        2,
        `CommandCenter must render exactly 2 strategy radio cards, found ${radioMatches.length}`
      );
      assert.ok(sweepHtml.includes('Sweep to Main Wallet'));
      assert.ok(sweepHtml.includes('Compound &amp; Grow Fleet'));
      assert.equal(
        (sweepHtml.match(/role="switch"/g) ?? []).length,
        0,
        'Growth toggle switches should stay hidden when Sweep to Main Wallet is active'
      );
    }

    // 2. All 4 combinations of role="switch" toggles when Compound & Grow Fleet is active
    const combos: Array<{
      name: string;
      mode: 'hold_and_accumulate' | 'auto_fill_pools';
      launchBehavior: 'manual_hold' | 'auto_launch';
      autoFillChecked: boolean;
      autoLaunchChecked: boolean;
      expectedFooter: string;
    }> = [
      {
        name: 'OFF/OFF',
        mode: 'hold_and_accumulate',
        launchBehavior: 'manual_hold',
        autoFillChecked: false,
        autoLaunchChecked: false,
        expectedFooter: 'Notify &amp; Hold (Manual Go)',
      },
      {
        name: 'OFF/ON',
        mode: 'hold_and_accumulate',
        launchBehavior: 'auto_launch',
        autoFillChecked: false,
        autoLaunchChecked: true,
        expectedFooter: 'Auto-Launch (Confirmed)',
      },
      {
        name: 'ON/OFF',
        mode: 'auto_fill_pools',
        launchBehavior: 'manual_hold',
        autoFillChecked: true,
        autoLaunchChecked: false,
        expectedFooter: 'Notify &amp; Hold (Manual Go)',
      },
      {
        name: 'ON/ON',
        mode: 'auto_fill_pools',
        launchBehavior: 'auto_launch',
        autoFillChecked: true,
        autoLaunchChecked: true,
        expectedFooter: 'Auto-Launch (Confirmed)',
      },
    ];

    for (const c of combos) {
      const st = structuredClone(baseState);
      st.rewardStrategy.mode = c.mode;
      st.rewardStrategy.launchBehavior = c.launchBehavior;
      st.rewardStrategy.autoLaunchConfirmedAt =
        c.launchBehavior === 'auto_launch' ? '2026-12-27T05:00:00.000Z' : null;
      st.rewardStrategy.autoFillPhase =
        c.mode === 'auto_fill_pools' ? 'accumulating_next_pool' : 'awaiting_pool_or_funds';
      st.rewardStrategy.readyToLaunchPool = true;
      st.autopilotEnabled = true;

      const html = renderCc(st, true);
      const radioMatches = html.match(/role="radio"/g) ?? [];
      assert.equal(radioMatches.length, 2, `${c.name}: must render exactly 2 strategy radio cards`);

      const switchMatches = html.match(/<button[^>]*role="switch"[^>]*>/g) ?? [];
      assert.equal(
        switchMatches.length,
        2,
        `${c.name}: must render exactly 2 role="switch" toggles, found ${switchMatches.length}`
      );
      assert.ok(html.includes('Auto-Fill Existing Pools'), `${c.name}: missing Auto-Fill switch label`);
      assert.ok(html.includes('Auto-Launch New Pools'), `${c.name}: missing Auto-Launch switch label`);

      assert.ok(
        new RegExp(`aria-checked="${c.autoFillChecked}"`).test(switchMatches[0]),
        `${c.name}: Auto-Fill switch must have aria-checked="${c.autoFillChecked}", got ${switchMatches[0]}`
      );
      assert.ok(
        new RegExp(`aria-checked="${c.autoLaunchChecked}"`).test(switchMatches[1]),
        `${c.name}: Auto-Launch switch must have aria-checked="${c.autoLaunchChecked}", got ${switchMatches[1]}`
      );

      // 4. Launch Ready Pool <button> stays visible even when Auto-Launch is ON (preserves M11)
      assert.match(
        html,
        /<button[^>]*aria-describedby="launch-ready-btn-desc"[^>]*>[\s\S]*?Launch Ready (?:Pool|Pools \(\d+\))/,
        `${c.name}: Launch Ready Pool <button> must remain rendered when readyToLaunchPool is true`
      );

      // Verify the actual <button> is absent when readyToLaunchPool is false (even though #launch-ready-btn-desc text remains)
      const notReadyState = structuredClone(st);
      notReadyState.rewardStrategy.readyToLaunchPool = false;
      notReadyState.rewardStrategy.readyPoolsCount = 0;
      const notReadyHtml = renderCc(notReadyState, true);
      assert.equal(
        /<button[^>]*aria-describedby="launch-ready-btn-desc"/.test(notReadyHtml),
        false,
        `${c.name}: Launch Ready Pool <button> must be absent when readyToLaunchPool is false`
      );

      // 5. Advanced Parameters footer reflects live launchBehavior
      assert.ok(
        html.includes(c.expectedFooter),
        `${c.name}: Advanced Parameters footer must display "${c.expectedFooter}"`
      );
    }

    // 3. Paused-reason alert banner rendered cleanly when autoLaunchPausedReason is non-null
    {
      const pausedState = structuredClone(baseState);
      pausedState.rewardStrategy.mode = 'hold_and_accumulate';
      pausedState.rewardStrategy.launchBehavior = 'manual_hold';
      pausedState.rewardStrategy.autoLaunchPausedReason =
        'Paused Auto-Launch after ambiguous staking_create_pool RPC timeout.';
      const html = renderCc(pausedState, true);
      assert.ok(
        html.includes('Paused Auto-Launch after ambiguous staking_create_pool RPC timeout.'),
        'CommandCenter must render autoLaunchPausedReason alert banner'
      );
    }

    // 3b. Final Audit Finding 5: Armed Auto-Launch banner reflects live readiness accurately
    {
      const makeArmed = () => {
        const st = structuredClone(baseState);
        st.autopilotEnabled = true;
        st.rewardStrategy.launchBehavior = 'auto_launch';
        st.rewardStrategy.autoLaunchConfirmedAt = '2026-12-27T05:00:00.000Z';
        st.rewardStrategy.mode = 'hold_and_accumulate';
        st.rewardStrategy.customLaunchThresholdMl = 45_025;
        st.rewardStrategy.maxPoolCap = 5;
        st.rewardStrategy.nextPoolNumber = 2;
        st.rewardStrategy.autoSpawnBlockedReason = null;
        st.rewardStrategy.readyToLaunchPool = false;
        st.liveDaemonWallet.walletOpen = true;
        st.liveDaemonWallet.walletLocked = false;
        return st;
      };

      // Hot wallet locked
      const lockedSt = makeArmed();
      lockedSt.liveDaemonWallet.walletLocked = true;
      lockedSt.rewardStrategy.readyToLaunchPool = true;
      const lockedHtml = renderCc(lockedSt, true);
      assert.ok(
        lockedHtml.includes(
          'Auto-Launch armed — waiting for hot wallet to be unlocked before launching Pool #2.'
        ),
        'Locked wallet must show waiting-for-unlock banner'
      );
      assert.equal(lockedHtml.includes('will create Pool #2 automatically on next eligible tick'), false);

      // Active CREATING_POOL
      const creatingSt = makeArmed();
      creatingSt.pools = [
        makeSeededActivePool(coldAddr, {
          id: 'pool-creating-banner',
          state: 'CREATING_POOL',
          poolAddress: `pending-tx:${'ab'.repeat(32)}`,
        }),
      ];
      const creatingHtml = renderCc(creatingSt, true);
      assert.ok(
        creatingHtml.includes(
          'Auto-Launch armed — waiting for in-flight pool confirmation on Mainnet (~2 min) before next launch.'
        ),
        'CREATING_POOL must show waiting-for-confirmation banner'
      );
      assert.equal(creatingHtml.includes('will create Pool #2 automatically on next eligible tick'), false);

      // Auto-Fill filling_pool
      const fillingSt = makeArmed();
      fillingSt.rewardStrategy.mode = 'auto_fill_pools';
      fillingSt.rewardStrategy.autoFillPhase = 'filling_pool';
      fillingSt.rewardStrategy.autoFillTargetSaturationPct = 100;
      const fillingHtml = renderCc(fillingSt, true);
      assert.ok(
        fillingHtml.includes(
          'Auto-Launch armed — filling existing pool(s) to 100% cap first; will launch Pool #2 automatically once full and Staging reaches 45,025 ML.'
        ),
        'Auto-Fill filling_pool must show filling-first banner'
      );
      assert.equal(fillingHtml.includes('will create Pool #2 automatically on next eligible tick'), false);

      // Auto-Fill awaiting_pool_or_funds
      const awaitingSt = makeArmed();
      awaitingSt.rewardStrategy.mode = 'auto_fill_pools';
      awaitingSt.rewardStrategy.autoFillPhase = 'awaiting_pool_or_funds';
      const awaitingHtml = renderCc(awaitingSt, true);
      assert.ok(
        awaitingHtml.includes(
          'Auto-Launch armed — waiting for active pool readiness/confirmation before launching Pool #2.'
        ),
        'Auto-Fill awaiting_pool_or_funds must show readiness banner'
      );

      // autoSpawnBlockedReason
      const blockedSt = makeArmed();
      blockedSt.rewardStrategy.autoSpawnBlockedReason = 'PC Resource Guard RAM ceiling reached';
      const blockedHtml = renderCc(blockedSt, true);
      assert.ok(
        blockedHtml.includes(
          'Auto-Launch armed — paused by safety guard (PC Resource Guard RAM ceiling reached).'
        ),
        'autoSpawnBlockedReason must show safety guard banner'
      );

      // Reserve below threshold (accumulating)
      const accumSt = makeArmed();
      accumSt.rewardStrategy.readyToLaunchPool = false;
      const accumHtml = renderCc(accumSt, true);
      assert.ok(
        accumHtml.includes(
          'Auto-Launch armed — accumulating Staging reserve toward 45,025 ML for Pool #2 (up to 5 pools).'
        ),
        'Reserve below threshold must show accumulating banner'
      );
      assert.equal(accumHtml.includes('will create Pool #2 automatically on next eligible tick'), false);

      // Ready to launch
      const readySt = makeArmed();
      readySt.rewardStrategy.readyToLaunchPool = true;
      const readyHtml = renderCc(readySt, true);
      assert.ok(
        readyHtml.includes(
          'Auto-Launch active — will create Pool #2 automatically on next eligible tick (1 pool at a time up to Max Pool Cap).'
        ),
        'readyToLaunchPool: true must show active next-tick launch banner'
      );
    }

    // 6. AutoLaunchConfirmModal SSR checks
    {
      const enabledAfHtml = renderToStaticMarkup(
        React.createElement(AutoLaunchConfirmModal, {
          open: true,
          mode: 'auto_fill_pools',
          customLaunchThresholdMl: 45_025,
          launchSelfDelegationMl: 5_000,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          activePoolCount: 1,
          maxPoolCap: 5,
          confirmedSpendableMl: 95_000,
          coldDecommissionAddress: coldAddr,
          autopilotEnabled: false,
          timeoutCooldownRemainingSec: null,
          busy: false,
          errorMessage: null,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(enabledAfHtml.includes('<dialog'));
      assert.ok(enabledAfHtml.includes('COMPOUND &amp; GROW · MAINNET AUTO-LAUNCH'));
      assert.ok(enabledAfHtml.includes('Confirm Enable Auto-Launch New Pools'));
      assert.ok(enabledAfHtml.includes('Auto-Fill &amp; Auto-Launch'));
      assert.ok(enabledAfHtml.includes('40,000 ML pledge + 5,000 ML self-delg + 25 ML fee'));
      assert.ok(enabledAfHtml.includes('45,025 ML'));
      assert.ok(enabledAfHtml.includes('Post-Creation Fill'));
      assert.ok(enabledAfHtml.includes('599,990 ML'));
      assert.ok(enabledAfHtml.includes('Active 1 / 5 pools (up to 4 new pools)'));
      assert.ok(enabledAfHtml.includes('7,200'));
      assert.ok(enabledAfHtml.includes('Autopilot is currently OFF'));
      assert.ok(
        enabledAfHtml.includes(coldAddr.slice(0, 10)),
        'AutoLaunchConfirmModal must preview Cold Decommission address'
      );
      assert.equal(
        /<button[^>]*disabled=""[^>]*>Confirm Enable Auto-Launch<\/button>/.test(enabledAfHtml),
        false,
        'Confirm button must be enabled when Cold address is valid and no cooldown is active'
      );

      // Missing Cold Decommission address disables confirm button
      const missingColdHtml = renderToStaticMarkup(
        React.createElement(AutoLaunchConfirmModal, {
          open: true,
          mode: 'hold_and_accumulate',
          customLaunchThresholdMl: 40_025,
          launchSelfDelegationMl: 0,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          activePoolCount: 1,
          maxPoolCap: 5,
          confirmedSpendableMl: 95_000,
          coldDecommissionAddress: '',
          autopilotEnabled: true,
          timeoutCooldownRemainingSec: null,
          busy: false,
          errorMessage: null,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(missingColdHtml.includes('Auto-Grow &amp; Auto-Launch'));
      assert.equal(
        missingColdHtml.includes('Post-Creation Fill'),
        false,
        'Post-Creation Fill note should only render when mode is auto_fill_pools'
      );
      assert.ok(
        /<button[^>]*disabled=""[^>]*>Confirm Enable Auto-Launch<\/button>/.test(missingColdHtml),
        'Confirm button must be disabled when Cold Decommission address is missing'
      );

      // Active timeout cooldown shows alert & disables confirm button
      const cooldownHtml = renderToStaticMarkup(
        React.createElement(AutoLaunchConfirmModal, {
          open: true,
          mode: 'hold_and_accumulate',
          customLaunchThresholdMl: 40_025,
          launchSelfDelegationMl: 0,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          activePoolCount: 1,
          maxPoolCap: 5,
          confirmedSpendableMl: 95_000,
          coldDecommissionAddress: coldAddr,
          autopilotEnabled: true,
          timeoutCooldownRemainingSec: 420,
          busy: false,
          errorMessage: 'Cannot re-enable Auto-Launch during timeout hold-off.',
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(/cooldown|hold-off|420|7m/i.test(cooldownHtml), 'Cooldown alert must be visible');
      assert.ok(cooldownHtml.includes('Cannot re-enable Auto-Launch during timeout hold-off.'));
      assert.ok(
        /<button[^>]*disabled=""[^>]*>Confirm Enable Auto-Launch<\/button>/.test(cooldownHtml),
        'Confirm button must be disabled when timeoutCooldownRemainingSec > 0'
      );
    }

    // 7. AutoFillModeConfirmModal reflects launchBehavior & renders inline errorMessage; SweepModeConfirmModal renders inline errorMessage
    {
      const afAutoHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'lowest_saturation',
          selectedPoolLabel: null,
          harvestThresholdMl: 100,
          minBatchMl: 100,
          customLaunchThresholdMl: 45_025,
          launchBehavior: 'auto_launch',
          autopilotEnabled: true,
          busy: false,
          errorMessage: 'Backend rejected Auto-Fill switch.',
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(
        afAutoHtml.includes('Auto-Launch next pool at 45,025 ML'),
        'AutoFillModeConfirmModal must reflect Auto-Launch next pool when launchBehavior is auto_launch'
      );
      assert.ok(
        afAutoHtml.includes('role="alert"') && afAutoHtml.includes('Backend rejected Auto-Fill switch.'),
        'AutoFillModeConfirmModal must render inline role="alert" errorMessage when supplied'
      );

      const afManualHtml = renderToStaticMarkup(
        React.createElement(AutoFillModeConfirmModal, {
          open: true,
          targetSaturationPct: 100,
          targetCapMl: 599_990,
          poolSelection: 'lowest_saturation',
          selectedPoolLabel: null,
          harvestThresholdMl: 100,
          minBatchMl: 100,
          customLaunchThresholdMl: 45_025,
          launchBehavior: 'manual_hold',
          autopilotEnabled: true,
          busy: false,
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(
        afManualHtml.includes('Accumulate to 45,025 ML (Notify &amp; Hold)'),
        'AutoFillModeConfirmModal must reflect Notify & Hold when launchBehavior is manual_hold'
      );

      const sweepErrHtml = renderToStaticMarkup(
        React.createElement(SweepModeConfirmModal, {
          open: true,
          sweepThresholdMl: 25,
          mainWalletDepositAddress: mainAddr,
          busy: false,
          errorMessage: 'Backend rejected Sweep mode switch.',
          onCancel: () => {},
          onConfirm: () => {},
        })
      );
      assert.ok(sweepErrHtml.includes('<dialog'));
      assert.ok(
        sweepErrHtml.includes('role="alert"') &&
          sweepErrHtml.includes('Backend rejected Sweep mode switch.'),
        'SweepModeConfirmModal must render inline role="alert" errorMessage when supplied'
      );

      // 7b. resolveGrowFleetCardAction scopes selected_pool headroom check strictly to target pool
      const fullPool = makeSeededActivePool(coldAddr, {
        id: 'pool-full',
        poolAddress: makeMainnetAddr('mpool', 0x61),
        totalStakeMl: 599_990,
        oversaturationThresholdPct: 105,
        pendingSelfDelegationTargetMl: null,
      });
      const unfilledOtherPool = makeSeededActivePool(coldAddr, {
        id: 'pool-unfilled',
        poolAddress: makeMainnetAddr('mpool', 0x62),
        totalStakeMl: 50_000,
        oversaturationThresholdPct: 105,
        pendingSelfDelegationTargetMl: null,
      });
      assert.equal(
        resolveGrowFleetCardAction({
          activePools: [fullPool, unfilledOtherPool],
          maxPoolCap: 2,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'selected_pool',
          autoFillTargetPoolId: fullPool.id,
        }),
        'switch_hold',
        'selected_pool at cap must NOT open AutoFillModeConfirmModal just because another pool has headroom'
      );
      assert.equal(
        resolveGrowFleetCardAction({
          activePools: [fullPool, unfilledOtherPool],
          maxPoolCap: 2,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'selected_pool',
          autoFillTargetPoolId: fullPool.poolAddress,
        }),
        'switch_hold',
        'selected_pool matching by poolAddress at cap must NOT open AutoFillModeConfirmModal'
      );
      assert.equal(
        resolveGrowFleetCardAction({
          activePools: [fullPool, unfilledOtherPool],
          maxPoolCap: 2,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'selected_pool',
          autoFillTargetPoolId: unfilledOtherPool.id,
        }),
        'open_auto_fill_modal',
        'selected_pool with headroom must open AutoFillModeConfirmModal'
      );
      assert.equal(
        resolveGrowFleetCardAction({
          activePools: [fullPool, unfilledOtherPool],
          maxPoolCap: 2,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'lowest_saturation',
          autoFillTargetPoolId: fullPool.id,
        }),
        'open_auto_fill_modal',
        'lowest_saturation must check all STAKING_ACTIVE pools for headroom'
      );
      assert.equal(
        resolveGrowFleetCardAction({
          activePools: Array.from({ length: 250 }, (_, idx) =>
            makeSeededActivePool(coldAddr, {
              id: `pool-cap-${idx}`,
              poolAddress: makeMainnetAddr('mpool', (idx % 200) + 1),
              totalStakeMl: 599_990,
              oversaturationThresholdPct: 105,
              pendingSelfDelegationTargetMl: null,
            })
          ),
          maxPoolCap: 250,
          autoFillTargetSaturationPct: 100,
          autoFillPoolSelection: 'lowest_saturation',
          autoFillTargetPoolId: null,
        }),
        'blocked_at_ceiling',
        'At 250/250 with all pools saturated must return blocked_at_ceiling'
      );
    }

    // 8. OperatorGuideModal documents merged Compound & Grow Fleet and both toggle switches
    {
      const guideHtml = renderToStaticMarkup(
        React.createElement(OperatorGuideModal, {
          open: true,
          state: baseState,
          initialTopic: 'all',
          onClose: () => {},
        })
      );
      assert.ok(guideHtml.includes('Compound &amp; Grow Fleet'));
      assert.ok(guideHtml.includes('Auto-Fill Existing Pools'));
      assert.ok(guideHtml.includes('Auto-Launch New Pools'));
      assert.ok(guideHtml.includes('Notify &amp; Hold'));
    }

    // 9. WalletsVault inline Auto-Launch Cold-address-change pause notice
    {
      const armedState = structuredClone(baseState);
      armedState.rewardStrategy.mode = 'hold_and_accumulate';
      armedState.rewardStrategy.launchBehavior = 'auto_launch';
      armedState.rewardStrategy.autoLaunchConfirmedAt = '2026-12-27T05:00:00.000Z';
      const wvArmedHtml = renderToStaticMarkup(
        React.createElement(WalletsVault, {
          state: armedState,
          onStateChange: () => {},
        })
      );
      assert.ok(
        wvArmedHtml.includes('Auto-Launch New Pools') && /pause/i.test(wvArmedHtml),
        'WalletsVault must display inline Auto-Launch Cold-address-change pause notice when armed'
      );

      const manualState = structuredClone(baseState);
      manualState.rewardStrategy.launchBehavior = 'manual_hold';
      const wvManualHtml = renderToStaticMarkup(
        React.createElement(WalletsVault, {
          state: manualState,
          onStateChange: () => {},
        })
      );
      assert.equal(
        wvManualHtml.includes('Saving a changed Cold Decommission Address will automatically pause'),
        false,
        'WalletsVault must omit Auto-Launch Cold-address-change pause notice in manual_hold'
      );
    }

    // 10. App.tsx confirmation modal discloses Auto-Launch New Pools / staking_create_pool
    {
      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      assert.ok(appSrc.includes('confirmAutoLaunch?: boolean'));
      assert.ok(appSrc.includes('Compound & Grow Fleet'));
      assert.ok(
        appSrc.includes("state.rewardStrategy.launchBehavior === 'auto_launch'") &&
          appSrc.includes("state.rewardStrategy.mode !== 'sweep_to_wallet'"),
        'App.tsx Autopilot modal must guard Auto-Launch disclosure on launchBehavior === auto_launch and mode !== sweep_to_wallet'
      );
      assert.ok(appSrc.includes('Auto-Launch New Pools:'));
      assert.ok(appSrc.includes('staking_create_pool'));
    }

    // 11. LF/UTF-8 (no BOM) hygiene across all files touched in Tasks 1-3
    const touchedFiles = [
      'src/shared/types.ts',
      'src/server/orchestratorMath.ts',
      'src/server/userDataStore.ts',
      'src/server/mainnetAutopilotService.ts',
      'src/server/mainnetSyncService.ts',
      'src/server/hotWalletRpcService.ts',
      'src/server/orchestratorEngine.ts',
      'server.ts',
      'src/lib/api.ts',
      'src/components/CommandCenter.tsx',
      'src/App.tsx',
      'src/components/WalletsVault.tsx',
      'src/components/OperatorGuideModal.tsx',
      'scripts/verify-auto-launch.ts',
      'scripts/verify-autofill-and-topup.ts',
      'scripts/verify-overview-clarity.ts',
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

    console.log(
      'verify-auto-launch Suite 3 PASSED (2-card UI, role="switch" matrix, modals, guide, WalletsVault notice, App.tsx disclosure, LF/BOM hygiene)'
    );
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
    if (prevEnv.MINTLAYER_WALLET_RPC_URL === undefined) {
      delete process.env.MINTLAYER_WALLET_RPC_URL;
    } else {
      process.env.MINTLAYER_WALLET_RPC_URL = prevEnv.MINTLAYER_WALLET_RPC_URL;
    }
    if (prevEnv.MINTLAYER_INDEXER_URL === undefined) delete process.env.MINTLAYER_INDEXER_URL;
    else process.env.MINTLAYER_INDEXER_URL = prevEnv.MINTLAYER_INDEXER_URL;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runSuite1()
  .then(() => runSuite2())
  .then(() => runSuite3())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
