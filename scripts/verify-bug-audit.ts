import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { ConfigUpdateEngine } from '../src/server/configUpdateEngine.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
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
    // SUITE 2: Mainnet-Only Clean Boot & Zero Synthetic State Verification
    // -------------------------------------------------------------------------
    const engineDataDir = path.join(tempRoot, 'engine-user-data');
    process.env.ML_POOLOPS_USER_DATA_DIR = engineDataDir;

    const engine = new OrchestratorEngine();
    try {
      const state0 = engine.getState();
      assert.equal(state0.mode, 'mainnet', 'Default boot must start in Mainnet mode');
      assert.equal(state0.autopilotEnabled, false, 'Fresh Mainnet boot must keep autopilot paused');
      assert.equal(state0.pools.length, 0, 'Mainnet-only boot must have 0 synthetic pools');
      assert.equal(state0.vault.stagingVaultBalanceMl, 0, 'Mainnet-only boot must have 0 synthetic staging balance');
      assert.equal(state0.taxLedger.length, 0, 'Mainnet-only boot must have 0 synthetic tax ledger rows');
      assert.ok(state0.daemonManager, 'OrchestratorState must expose daemonManager');

      results.push({
        suite: 'Mainnet-Only Clean Boot & Zero Synthetic State',
        detail: 'Verified paused Mainnet boot with 0 synthetic pools, 0 staging balance, 0 tax rows, and active daemonManager state',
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
      // SUITE 4: Live Mainnet Block Height Propagation to Daemon & Audit Logs
      // -----------------------------------------------------------------------
      const testMainAddr = generateDeterministicMintlayerAddress('mtc', 'bug-audit-main-wallet');
      const testColdAddr = generateDeterministicMintlayerAddress('mtc', 'bug-audit-cold-wallet');

      // Inject live chain height 814,250 into configSync indexer before triggering a Mainnet audit log
      engineRestarted.configUpdateEngine.getState().indexer.liveChainHeight = 814_250;
      const addrRes = engineRestarted.updateWalletAddresses(testMainAddr, testColdAddr);
      assert.equal(addrRes.ok, true);

      const mainnetState = engineRestarted.getState();
      assert.equal(mainnetState.mode, 'mainnet');
      assert.equal(
        mainnetState.benchmark.liveChainHeight,
        814_250,
        'Live Mainnet mode must propagate public indexer liveChainHeight to benchmark.liveChainHeight'
      );
      assert.equal(
        mainnetState.sharedNodeDaemon.chainHeight,
        0,
        'M6: Remote public indexer height must NOT overwrite local sharedNodeDaemon.chainHeight when local node-daemon is offline'
      );
      assert.equal(
        mainnetState.auditLogs[0].blockHeight,
        814_250,
        'Live Mainnet audit logs must record live chain height instead of frozen 742,000'
      );

      results.push({
        suite: 'Live Mainnet Block Height Propagation',
        detail: 'Block #814,250 propagated to benchmark.liveChainHeight and auditLogs[0].blockHeight while keeping offline sharedNodeDaemon.chainHeight at 0',
      });

      // -----------------------------------------------------------------------
      // SUITE 5: Isolated UserDataStore & Zero-Personal-Data Repo Hygiene Check
      // -----------------------------------------------------------------------
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const isolatedStore = new LocalUserDataStore(repoRoot);
      assert.equal(
        isolatedStore.userDataDir,
        engineDataDir,
        'Isolated ML_POOLOPS_USER_DATA_DIR must resolve outside repo root'
      );
      for (const forbidden of ['.env', 'vault.mlvault', 'node-rpc-cookie', 'wallet-rpc-cookie']) {
        assert.equal(
          fs.existsSync(path.join(repoRoot, forbidden)),
          false,
          `Repo root must not contain personal/runtime artifact ${forbidden}`
        );
      }

      results.push({
        suite: 'Isolated UserDataStore & Zero-Leak Repo Hygiene',
        detail: 'User data isolated outside repo root; 0 personal secrets/cookies/vault artifacts in repository root',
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
