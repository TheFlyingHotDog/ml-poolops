import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeBech32m } from '../src/shared/bech32.ts';
import type { OrchestratorState, StakingPool } from '../src/shared/types.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import {
  AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS,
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

runSuite1().catch((err) => {
  console.error(err);
  process.exit(1);
});
