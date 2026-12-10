import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { ConfigUpdateEngine } from '../src/server/configUpdateEngine.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { runShareabilityScan } from '../src/server/shareabilityScanner.ts';
import { LocalUserDataStore } from '../src/server/userDataStore.ts';

function listenMockHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral loopback server'));
        return;
      }
      resolve({
        server,
        port: addr.port,
        close: () =>
          new Promise<void>((resClose) => {
            server.close(() => resClose());
          }),
      });
    });
  });
}

async function runBugAuditVerification(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-bug-audit-'));
  const prevUserDataEnv = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevNodeRpcEnv = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletRpcEnv = process.env.MINTLAYER_WALLET_RPC_URL;

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: Active Mintlayer JSON-RPC Daemon Port Preservation vs Foreign Conflict
    // -------------------------------------------------------------------------
    const mockNodeDaemon = await listenMockHttpServer((_req, res) => {
      // Simulate real node-daemon.exe with cookie auth enabled (HTTP 401 challenge)
      res.writeHead(401, {
        'Content-Type': 'text/plain',
        'WWW-Authenticate': 'Basic realm="jsonrpc"',
      });
      res.end('Unauthorized');
    });

    const mockWalletDaemon = await listenMockHttpServer((_req, res) => {
      // Simulate real wallet-rpc-daemon.exe returning JSON-RPC 2.0 envelope
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32601, message: 'Method not found' },
        })
      );
    });

    const cfgDir1 = path.join(tempRoot, 'cfg-daemon-active');
    process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${mockNodeDaemon.port}`;
    process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${mockWalletDaemon.port}`;

    const cfgEngine = new ConfigUpdateEngine(() => {}, () => {}, cfgDir1);
    try {
      await cfgEngine.runLocalDiscoveryAndCookieSync(true);
      const stActive = cfgEngine.getState();
      assert.equal(
        stActive.nodeRpc.port,
        mockNodeDaemon.port,
        'Active Mintlayer node-daemon (HTTP 401) must NOT be falsely reassigned as a busy port conflict'
      );
      assert.equal(stActive.nodeRpc.status, 'synced');
      assert.equal(
        stActive.walletRpc.port,
        mockWalletDaemon.port,
        'Active Mintlayer wallet-rpc-daemon (JSON-RPC 2.0) must NOT be falsely reassigned as a busy port conflict'
      );
      assert.equal(stActive.walletRpc.status, 'synced');
    } finally {
      cfgEngine.dispose();
      await mockNodeDaemon.close();
      await mockWalletDaemon.close();
    }

    // Now bind a foreign non-Mintlayer HTTP server (plain HTML) and confirm port conflict rebinding still works
    const foreignServer = await listenMockHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Unrelated Local Web Service</body></html>');
    });
    const cfgDir2 = path.join(tempRoot, 'cfg-foreign-conflict');
    process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${foreignServer.port}`;
    delete process.env.MINTLAYER_WALLET_RPC_URL;

    const cfgEngineConflict = new ConfigUpdateEngine(() => {}, () => {}, cfgDir2);
    try {
      await cfgEngineConflict.runLocalDiscoveryAndCookieSync(true);
      const stConflict = cfgEngineConflict.getState();
      assert.notEqual(
        stConflict.nodeRpc.port,
        foreignServer.port,
        'Non-Mintlayer service occupying Node RPC port must be automatically rebound to an open loopback port'
      );
      assert.equal(stConflict.nodeRpc.status, 'reassigned');
    } finally {
      cfgEngineConflict.dispose();
      await foreignServer.close();
    }

    delete process.env.MINTLAYER_NODE_RPC_URL;
    delete process.env.MINTLAYER_WALLET_RPC_URL;

    results.push({
      suite: 'ConfigUpdateEngine Live Daemon vs Foreign Port Conflict',
      detail: 'Active node-daemon/wallet-rpc-daemon preserved on 127.0.0.1; foreign port conflict rebound cleanly',
    });

    // -------------------------------------------------------------------------
    // SUITE 2: Unbonding Maturity Cold Wallet Separation + Pre-Decommission & Manual Harvest Accounting
    // -------------------------------------------------------------------------
    const engineDataDir = path.join(tempRoot, 'engine-user-data');
    process.env.ML_POOLOPS_USER_DATA_DIR = engineDataDir;

    const engine = new OrchestratorEngine();
    try {
      // Seed pending self-delegation rewards on Pool #02 and test manual harvest_now
      const state0 = engine.getState();
      const pool2 = state0.pools[1];
      assert.ok(pool2, 'Pool #02 must exist');
      const pool2Id = pool2.id;
      pool2.selfDelegation.pendingRewardsMl = 15.5;
      const sweptBeforeManual = state0.rewardStrategy.totalSweptToMainWalletMl;

      const manualRes = await engine.performPoolAction(pool2Id, 'harvest_now');
      assert.equal(manualRes.ok, true);
      const stateAfterManual = engine.getState();
      assert.equal(
        Number((stateAfterManual.rewardStrategy.totalSweptToMainWalletMl - sweptBeforeManual).toFixed(4)),
        15.5,
        'Manual harvest_now must increment totalSweptToMainWalletMl'
      );

      // Seed pending self-delegation rewards on Pool #01 and permanently decommission it
      const pool1 = stateAfterManual.pools[0];
      assert.ok(pool1, 'Pool #01 must exist');
      const pool1Id = pool1.id;
      pool1.selfDelegation.pendingRewardsMl = 12.25;
      const sweptBeforeDecomm = stateAfterManual.rewardStrategy.totalSweptToMainWalletMl;
      const harvestTaxCountBefore = stateAfterManual.taxLedger.filter(
        (e) => e.eventType === 'reward_harvest'
      ).length;

      const decommRes = await engine.performPoolAction(pool1Id, 'decommission_permanent');
      assert.equal(decommRes.ok, true);

      const stateAfterDecomm = engine.getState();
      assert.equal(
        Number((stateAfterDecomm.rewardStrategy.totalSweptToMainWalletMl - sweptBeforeDecomm).toFixed(4)),
        12.25,
        'Pre-decommission self-delegation sweep must increment totalSweptToMainWalletMl'
      );
      const harvestTaxCountAfter = stateAfterDecomm.taxLedger.filter(
        (e) => e.eventType === 'reward_harvest'
      ).length;
      assert.equal(
        harvestTaxCountAfter,
        harvestTaxCountBefore + 1,
        'Pre-decommission self-delegation sweep must record a reward_harvest tax event'
      );

      // Fast-forward Pool #01 to 1 block remaining and step simulation to complete 7,200-block unbonding
      const decommPool = stateAfterDecomm.pools.find((p) => p.id === pool1Id)!;
      assert.equal(decommPool.state, 'UNBONDING_LOCK');
      decommPool.unbondingBlocksRemaining = 1;
      const stagingBeforeUnlock = stateAfterDecomm.vault.stagingVaultBalanceMl;

      // Invoke stepSimulation(1.5) via 1000x simSpeed
      engine.setSimSpeed(1000);
      (engine as unknown as { stepSimulation: (wallSeconds: number) => void }).stepSimulation(1.5);

      const stateAfterUnlock = engine.getState();
      const finishedPool = stateAfterUnlock.pools.find((p) => p.id === pool1Id)!;
      assert.equal(finishedPool.state, 'SWEPT_COMPLETE');
      assert.ok(
        stateAfterUnlock.vault.stagingVaultBalanceMl < stagingBeforeUnlock + 1_000,
        `Decommissioned 50,000+ pledge must route to Cold Wallet, NOT hot stagingVaultBalanceMl (got ${stateAfterUnlock.vault.stagingVaultBalanceMl})`
      );
      assert.ok(
        stateAfterUnlock.taxLedger.some((e) => e.eventType === 'unbonding_maturity_sweep'),
        'Unbonding maturity must record unbonding_maturity_sweep tax event to Cold Decommission Address'
      );

      results.push({
        suite: 'Unbonding Cold-Wallet Separation & Harvest Accounting',
        detail: '50k+ pledge excluded from hot Staging Vault; manual & pre-decommission harvests recorded in KPI + tax ledger',
      });

      // -----------------------------------------------------------------------
      // SUITE 3: Full User Profile Persistence Round-Trip Across Engine Restarts
      // -----------------------------------------------------------------------
      const updStrat = engine.updateRewardStrategy({
        mode: 'hold_and_accumulate',
        maxPoolCap: 19,
        sweepThresholdMl: 14.5,
        harvestThresholdMl: 420,
        launchSelfDelegationMl: 3_500,
        launchBehavior: 'manual_hold',
        autoAdjustWithPrice: false,
        baseMlUsdPrice: 0.24,
      });
      assert.equal(updStrat.ok, true);

      const updGlobal = await engine.updateGlobalConfig({
        defaultCostPerBlockMl: 4.5,
        defaultMarginRatioPct: 5.25,
        defaultOversaturationThresholdPct: 108,
        defaultHoldPolicy: { type: 'days', days: 14 },
        targetMonthlyProfitMl: 12_500,
      });
      assert.equal(updGlobal.ok, true);
    } finally {
      engine.dispose();
    }

    // Boot a brand-new OrchestratorEngine reading from the same isolated userDataDir
    const engineRestarted = new OrchestratorEngine();
    try {
      const restored = engineRestarted.getState();
      assert.equal(restored.rewardStrategy.mode, 'hold_and_accumulate');
      assert.equal(restored.rewardStrategy.maxPoolCap, 19);
      assert.equal(restored.rewardStrategy.sweepThresholdMl, 14.5);
      assert.equal(restored.rewardStrategy.harvestThresholdMl, 420);
      assert.equal(restored.rewardStrategy.launchSelfDelegationMl, 3_500);
      assert.equal(restored.rewardStrategy.launchBehavior, 'manual_hold');
      assert.equal(restored.rewardStrategy.autoAdjustWithPrice, false);
      assert.equal(restored.rewardStrategy.baseMlUsdPrice, 0.24);
      assert.equal(restored.rewardStrategy.priceFeedStatus, 'manual');
      assert.equal(restored.globalConfig.defaultCostPerBlockMl, 4.5);
      // Mintlayer protocol enforces 0.1% per-mille margin steps: 5.25 rounds to 5.3
      assert.equal(restored.globalConfig.defaultMarginRatioPct, 5.3);
      assert.equal(restored.globalConfig.defaultOversaturationThresholdPct, 108);
      assert.equal(restored.globalConfig.targetMonthlyProfitMl, 12_500);

      results.push({
        suite: 'User Profile Persistence Across Restarts',
        detail: 'All Reward Strategy, manual ML/USD price, and Profit Optimizer defaults survived engine restart',
      });

      // -----------------------------------------------------------------------
      // SUITE 4: Live Mainnet Block Height Propagation & Drill Cleanup on Mode Switch
      // -----------------------------------------------------------------------
      const testMainAddr = generateDeterministicMintlayerAddress('mtc', 'bug-audit-main-wallet');
      const testColdAddr = generateDeterministicMintlayerAddress('mtc', 'bug-audit-cold-wallet');
      const addrRes = engineRestarted.updateWalletAddresses(testMainAddr, testColdAddr);
      assert.equal(addrRes.ok, true);

      // Inject simulation drills first, then switch to Live Mainnet and verify drills auto-clear
      engineRestarted.pcResourceGuard.triggerDrill('low_disk_emergency_brake');
      engineRestarted.triggerSafeguardDrill('clock_drift');
      assert.equal(engineRestarted.getState().resourceGuard.lowDiskBrake.emergencyBrakeActive, true);
      assert.equal(engineRestarted.getState().safeguards.clockDrift.alertActive, true);

      const backupPkg = engineRestarted.vaultCrypto.revealBackupPayloadForUser();
      engineRestarted.markBackupExported();
      const [idxA, idxB] = engineRestarted.getState().vault.spotCheckIndices;
      const spotRes = engineRestarted.verifyBackupSpotCheck(
        backupPkg.words[idxA - 1],
        backupPkg.words[idxB - 1],
        backupPkg.checksumSha256.slice(0, 6)
      );
      assert.equal(spotRes.verified, true);

      // Inject live chain height 814,250 into configSync indexer before switching to Mainnet
      engineRestarted.configUpdateEngine.getState().indexer.liveChainHeight = 814_250;
      const modeRes = engineRestarted.setMode('mainnet');
      assert.equal(modeRes.ok, true, modeRes.error);

      const mainnetState = engineRestarted.getState();
      assert.equal(mainnetState.mode, 'mainnet');
      assert.equal(
        mainnetState.sharedNodeDaemon.chainHeight,
        814_250,
        'Live Mainnet mode must propagate liveChainHeight to sharedNodeDaemon.chainHeight'
      );
      assert.equal(
        mainnetState.auditLogs[0].simBlockHeight,
        814_250,
        'Live Mainnet audit logs must record live chain height instead of frozen 742,000'
      );
      assert.equal(
        mainnetState.resourceGuard.metrics.telemetrySource,
        'live_os',
        'Switching to Live Mainnet must clear simulation drill_override'
      );
      assert.equal(
        mainnetState.safeguards.clockDrift.alertActive,
        false,
        'Switching to Live Mainnet must clear simulated clock drift drill'
      );

      results.push({
        suite: 'Live Mainnet Block Height & Drill Reset',
        detail: 'Block #814,250 propagated to sharedNodeDaemon & audit logs; simulation drill overrides cleared on Mainnet switch',
      });

      // -----------------------------------------------------------------------
      // SUITE 5: 8-Point Pre-Flight Smoke-Test Suite & Zero-Personal-Data Shareability Scan
      // -----------------------------------------------------------------------
      engineRestarted.setMode('simulation');
      const smokeRes = await engineRestarted.runAutomatedSmokeTest();
      assert.equal(smokeRes.ok, true);
      assert.ok(smokeRes.report);
      assert.equal(smokeRes.report.failedCount, 0, `Smoke test had failures: ${JSON.stringify(smokeRes.report.checks)}`);
      assert.equal(smokeRes.report.totalCount, 8);

      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const shareScan = runShareabilityScan(new LocalUserDataStore(repoRoot));
      assert.equal(
        shareScan.clean,
        true,
        `Shareability scan failed: ${shareScan.summaryBanner}`
      );

      results.push({
        suite: '8-Point Pre-Flight Smoke Test & Zero-Leak Repo Scan',
        detail: `${smokeRes.report.passedCount}/${smokeRes.report.totalCount} smoke checks passed (0 failed) · repo shareability clean = ${shareScan.clean} (${shareScan.scannedFileCount} files)`,
      });
    } finally {
      engineRestarted.dispose();
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Functional & Protocol Bug-Audit Suite: ALL PASSED');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}`);
      console.log(`         ${r.detail}`);
    }
    console.log('');
  } finally {
    if (prevUserDataEnv === undefined) {
      delete process.env.ML_POOLOPS_USER_DATA_DIR;
    } else {
      process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDataEnv;
    }
    if (prevNodeRpcEnv === undefined) {
      delete process.env.MINTLAYER_NODE_RPC_URL;
    } else {
      process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpcEnv;
    }
    if (prevWalletRpcEnv === undefined) {
      delete process.env.MINTLAYER_WALLET_RPC_URL;
    } else {
      process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpcEnv;
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock cleanup
    }
  }
}

runBugAuditVerification().catch((err) => {
  console.error('\n[FAIL] ML-PoolOps Bug-Audit Verification Failed:', err);
  process.exit(1);
});
