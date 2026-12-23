import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import { ConfigUpdateEngine } from '../src/server/configUpdateEngine.ts';
import { HotWalletRpcService } from '../src/server/hotWalletRpcService.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import type { AuditLogEntry } from '../src/shared/types.ts';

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

async function startMockNodeRpc(height: number): Promise<{
  server: http.Server;
  port: number;
}> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      let id: unknown = 1;
      try {
        id = (JSON.parse(body) as { id?: unknown }).id ?? 1;
      } catch {
        // ignore
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            best_block_height: height,
            is_initial_block_download: false,
          },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return { server, port };
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(process.cwd());

  // 1. Isolated ConfigUpdateEngine must never escape into host %LOCALAPPDATA%\ML-PoolOps cookies or dataDirPath
  await runTest('Isolated ConfigUpdateEngine Cookie & DataDir Containment', () => {
    const tempRoot = makeTempDir('ml-poolops-iso-cfg-');
    const fakeHostLocalAppData = path.join(tempRoot, 'host-localappdata');
    const hostProdMainnetSsd = path.join(fakeHostLocalAppData, 'ML-PoolOps', 'mainnet-ssd');
    const isolatedRoot = path.join(tempRoot, 'isolated-instance');
    const isolatedUserData = path.join(isolatedRoot, 'user-data');
    const isolatedMainnetSsd = path.join(isolatedRoot, 'mainnet-ssd');

    fs.mkdirSync(hostProdMainnetSsd, { recursive: true });
    fs.mkdirSync(isolatedUserData, { recursive: true });
    fs.writeFileSync(path.join(hostProdMainnetSsd, 'node-rpc-cookie'), '__cookie__:host_live_node_secret', 'utf8');
    fs.writeFileSync(path.join(hostProdMainnetSsd, 'wallet-rpc-cookie'), '__cookie__:host_live_wallet_secret', 'utf8');

    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevAppData = process.env.APPDATA;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    try {
      process.env.LOCALAPPDATA = fakeHostLocalAppData;
      process.env.APPDATA = path.join(tempRoot, 'host-appdata');
      delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;

      const cue = new ConfigUpdateEngine(() => {}, () => {}, isolatedUserData);
      try {
        assert.equal(
          path.resolve(cue.getState().dataDirPath).toLowerCase(),
          path.resolve(isolatedMainnetSsd).toLowerCase(),
          `Isolated ConfigUpdateEngine dataDirPath must stay inside isolated root (${isolatedMainnetSsd}), got ${cue.getState().dataDirPath}`
        );
        assert.equal(
          cue.findActiveCookiePath('node-rpc-cookie'),
          null,
          'Isolated ConfigUpdateEngine must NOT read host LOCALAPPDATA\\ML-PoolOps\\mainnet-ssd\\node-rpc-cookie'
        );
        assert.equal(
          cue.findActiveCookiePath('wallet-rpc-cookie'),
          null,
          'Isolated ConfigUpdateEngine must NOT read host LOCALAPPDATA\\ML-PoolOps\\mainnet-ssd\\wallet-rpc-cookie'
        );

        // Cookies explicitly placed inside the isolated root MUST still be found
        fs.mkdirSync(isolatedMainnetSsd, { recursive: true });
        const isoNodeCookie = path.join(isolatedMainnetSsd, 'node-rpc-cookie');
        fs.writeFileSync(isoNodeCookie, '__cookie__:isolated_node_secret', 'utf8');
        assert.equal(
          path.resolve(cue.findActiveCookiePath('node-rpc-cookie') || '').toLowerCase(),
          path.resolve(isoNodeCookie).toLowerCase(),
          'Isolated ConfigUpdateEngine must find cookies placed inside its own isolated mainnet-ssd'
        );
      } finally {
        cue.dispose();
      }

      // Production default userDataDir (inside LOCALAPPDATA\ML-PoolOps\user-data) MUST still find host cookies
      const prodUserData = path.join(fakeHostLocalAppData, 'ML-PoolOps', 'user-data');
      fs.mkdirSync(prodUserData, { recursive: true });
      const prodCue = new ConfigUpdateEngine(() => {}, () => {}, prodUserData);
      try {
        assert.equal(
          path.resolve(prodCue.findActiveCookiePath('node-rpc-cookie') || '').toLowerCase(),
          path.resolve(path.join(hostProdMainnetSsd, 'node-rpc-cookie')).toLowerCase(),
          'Production ConfigUpdateEngine must still discover cookies in LOCALAPPDATA\\ML-PoolOps\\mainnet-ssd'
        );
      } finally {
        prodCue.dispose();
      }

      return 'Verified isolated ConfigUpdateEngine confines dataDirPath and cookie discovery away from host LOCALAPPDATA while preserving production lookup.';
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
      if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // 2. Isolated HotWalletRpcService must never read host APPDATA/LOCALAPPDATA Mintlayer cookies
  await runTest('Isolated HotWalletRpcService Cookie Containment', () => {
    const tempRoot = makeTempDir('ml-poolops-iso-rpc-');
    const fakeHostLocalAppData = path.join(tempRoot, 'host-localappdata');
    const fakeHostAppData = path.join(tempRoot, 'host-appdata');
    const hostMintlayerDir = path.join(fakeHostAppData, 'Mintlayer', 'mainnet');
    const isolatedRoot = path.join(tempRoot, 'isolated-instance');
    const isolatedUserData = path.join(isolatedRoot, 'user-data');
    const isolatedRpcDir = path.join(isolatedUserData, 'rpc');
    const isolatedMainnetSsd = path.join(isolatedRoot, 'mainnet-ssd');

    fs.mkdirSync(hostMintlayerDir, { recursive: true });
    fs.mkdirSync(isolatedRpcDir, { recursive: true });
    fs.writeFileSync(path.join(hostMintlayerDir, 'wallet-rpc-cookie'), '__cookie__:host_wallet', 'utf8');
    fs.writeFileSync(path.join(hostMintlayerDir, 'node-rpc-cookie'), '__cookie__:host_node', 'utf8');

    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevAppData = process.env.APPDATA;
    try {
      process.env.LOCALAPPDATA = fakeHostLocalAppData;
      process.env.APPDATA = fakeHostAppData;

      const svc = new HotWalletRpcService({
        getState: () => ({ configSync: { dataDirPath: isolatedMainnetSsd } }) as any,
        getPublicState: () => ({ configSync: { dataDirPath: isolatedMainnetSsd } }) as any,
        getUserDataDir: () => isolatedUserData,
        getRpcDataDir: () => isolatedRpcDir,
        getModeEpoch: () => 0,
        getWalletLockState: () => 'locked',
        setWalletLockState: () => {},
        setNodeDaemonReachable: () => {},
        setLiveWalletRpcConnected: () => {},
        setConfirmedSpendableAtoms: () => {},
        isOperatorPausedMainnetStaking: () => false,
        ensureMainnetStakingStarted: async () => false,
        recomputeDerivedState: () => {},
        withMainnetTxLock: async (fn) => await fn(),
        appendLog: () => {},
      });

      assert.deepEqual(
        svc.readLocalRpcAuthCandidates('wallet'),
        [],
        'Isolated HotWalletRpcService must NOT read host APPDATA/LOCALAPPDATA wallet cookies'
      );
      assert.deepEqual(
        svc.readLocalRpcAuthCandidates('node'),
        [],
        'Isolated HotWalletRpcService must NOT read host APPDATA/LOCALAPPDATA node cookies'
      );

      return 'Verified isolated HotWalletRpcService never loads host Mintlayer RPC cookies.';
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // 3. Every verification script spawning server.ts / server.mjs must isolate RPC ports & offline test mode
  await runTest('Live-Server Test Scripts RPC & Offline Isolation Guard', () => {
    const scriptsDir = path.join(repoRoot, 'scripts');
    const files = fs
      .readdirSync(scriptsDir)
      .filter((f) => f.startsWith('verify-') && f.endsWith('.ts') && f !== 'verify-daemon-isolation-and-indexer.ts');
    const offenders: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(path.join(scriptsDir, file), 'utf8');
      const spawnRegex = /spawn\([^)]*(?:server\.ts|distServerMjs)[^)]*,\s*\{[\s\S]*?env:\s*\{([\s\S]*?)\}/g;
      let match: RegExpExecArray | null;
      while ((match = spawnRegex.exec(content)) !== null) {
        const envBlock = match[1] || '';
        const missing: string[] = [];
        if (!envBlock.includes('ML_POOLOPS_OFFLINE_TEST_MODE')) missing.push('ML_POOLOPS_OFFLINE_TEST_MODE');
        if (!envBlock.includes('MINTLAYER_NODE_RPC_URL')) missing.push('MINTLAYER_NODE_RPC_URL');
        if (!envBlock.includes('MINTLAYER_WALLET_RPC_URL')) missing.push('MINTLAYER_WALLET_RPC_URL');
        if (missing.length > 0) {
          offenders.push(`${file} (missing ${missing.join(', ')})`);
        }
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Live-server verification scripts must isolate RPC ports and offline test mode so npm test can never stop live daemons: ${offenders.join('; ')}`
    );
    return `Verified all live-server spawn blocks across ${files.length} verification scripts isolate RPC URLs and offline test mode.`;
  });

  // 4. Indexer in-tick retry, 3-miss hysteresis, exact failure diagnostics, severity & in-flight dedupe
  await runTest('Indexer In-Tick Retry, 3-Miss Hysteresis, Exact Diagnostics & Severity', async () => {
    const tempRoot = makeTempDir('ml-poolops-idx-hyst-');
    const userDataDir = path.join(tempRoot, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    let mockNodeOnline = true;
    const mockNode = await startMockNodeRpc(754_500);
    // Replace request handler with toggleable availability so we can test local-offline severity too
    const origListeners = mockNode.server.listeners('request').slice();
    mockNode.server.removeAllListeners('request');
    mockNode.server.on('request', (req, res) => {
      if (!mockNodeOnline) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated offline local node' }));
        return;
      }
      for (const fn of origListeners) {
        (fn as (r: http.IncomingMessage, s: http.ServerResponse) => void)(req, res);
      }
    });

    const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    const origFetch = globalThis.fetch;
    const logs: Array<{
      category: AuditLogEntry['category'];
      summary: string;
      detail: string;
      severity: AuditLogEntry['severity'];
    }> = [];

    type OfficialMode = 'ok' | 'fail_once_then_ok' | 'http_504' | 'abort_timeout' | 'econnreset';
    let officialMode: OfficialMode = 'ok';
    let officialFetchCalls = 0;
    try {
      process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${mockNode.port}`;
      delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.includes('api-server.mintlayer.org')) {
          officialFetchCalls += 1;
          if (officialMode === 'ok') {
            return new Response(
              JSON.stringify({
                block_height: 754_500,
                block_timestamp: Math.floor(Date.now() / 1000) - 30,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (officialMode === 'fail_once_then_ok') {
            officialMode = 'ok';
            return new Response('Bad Gateway', { status: 502 });
          }
          if (officialMode === 'http_504') {
            return new Response('Gateway Timeout', { status: 504 });
          }
          if (officialMode === 'abort_timeout') {
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          const netErr = Object.assign(new TypeError('fetch failed'), {
            cause: { code: 'ECONNRESET' },
          });
          throw netErr;
        }
        // Allow local loopback RPC probes through, but block live external hosts (such as
        // api.github.com release checks) so upstream Mintlayer Core releases cannot inject
        // unrelated audit logs into this indexer-hysteresis test.
        if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(urlStr)) {
          return new Response('offline in unit test', { status: 503 });
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const cue = new ConfigUpdateEngine(
        (category, summary, detail, severity) => {
          logs.push({ category, summary, detail, severity });
        },
        () => {},
        userDataDir
      );
      try {
        // Step 1: Initial healthy official API check
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'healthy');
        assert.equal(cue.getState().indexer.activeUrl, 'https://api-server.mintlayer.org/api/v2');
        assert.equal(logs.length, 0, 'Initial healthy check should not emit switch logs');

        // Step 2: Single transient 502 inside one tick should recover via in-tick retry immediately
        const callsBeforeInTick = officialFetchCalls;
        officialMode = 'fail_once_then_ok';
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'healthy');
        assert.ok(
          officialFetchCalls >= callsBeforeInTick + 2,
          'Transient 502 should trigger an in-tick retry before counting a missed cycle'
        );
        assert.equal(logs.length, 0, 'In-tick retry recovery must emit zero logs');

        // Step 3: Two consecutive missed cycles (HTTP 504) must be absorbed by 3-miss hysteresis
        officialMode = 'http_504';
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'healthy');
        assert.equal(cue.getState().indexer.activeUrl, 'https://api-server.mintlayer.org/api/v2');
        await cue.verifyIndexerEndpoints(false);
        assert.equal(
          cue.getState().indexer.status,
          'healthy',
          'Second consecutive background miss must still be absorbed by 3-miss hysteresis'
        );
        assert.equal(
          cue.getState().indexer.activeUrl,
          'https://api-server.mintlayer.org/api/v2',
          'Active URL must remain official v2 through 2 consecutive misses'
        );
        assert.equal(logs.length, 0, 'Absorbed misses must emit zero audit logs');

        // Concurrent overlapping calls during a probe must share the single in-flight probe (not double-count)
        officialMode = 'ok';
        await cue.verifyIndexerEndpoints(false);
        officialMode = 'http_504';
        await Promise.all([cue.verifyIndexerEndpoints(false), cue.verifyIndexerEndpoints(false)]);
        assert.equal(
          cue.getState().indexer.status,
          'healthy',
          'Overlapping concurrent verifyIndexerEndpoints calls must deduplicate in-flight and count as 1 miss'
        );

        // Step 4: Reach 3rd consecutive missed cycle (HTTP 504) -> failover with EXACT HTTP 504 reason & INFO severity (local node healthy)
        await cue.verifyIndexerEndpoints(false); // miss 2
        assert.equal(cue.getState().indexer.status, 'healthy');
        await cue.verifyIndexerEndpoints(false); // miss 3 -> failover
        assert.equal(cue.getState().indexer.status, 'failover_local_rpc');
        assert.equal(cue.getState().indexer.activeUrl, `http://127.0.0.1:${mockNode.port}`);
        const failoverLogs = logs.filter((l) => l.summary.includes('failover'));
        assert.equal(failoverLogs.length, 1, 'Entering sustained local RPC failover should log once');
        assert.equal(
          failoverLogs[0].severity,
          'info',
          'Healthy local-node failover must log at info severity (not warning) so it does not look like a node failure'
        );
        assert.ok(
          failoverLogs[0].detail.includes('HTTP 504'),
          `Failover detail must include exact HTTP 504 reason, got: ${failoverLogs[0].detail}`
        );

        // 4th consecutive failure must not spam duplicate failover logs
        await cue.verifyIndexerEndpoints(false);
        assert.equal(logs.filter((l) => l.summary.includes('failover')).length, 1);

        // Step 5: Recover -> honest recovery log, NEVER "Detected API path update"
        officialMode = 'ok';
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'healthy');
        assert.equal(cue.getState().indexer.activeUrl, 'https://api-server.mintlayer.org/api/v2');
        const badPathUpdateLogs = logs.filter(
          (l) =>
            l.summary.includes('Automatically switched Indexer API endpoint') ||
            l.detail.includes('Detected API path update')
        );
        assert.deepEqual(badPathUpdateLogs, []);
        assert.equal(logs.filter((l) => l.summary.includes('recovered')).length, 1);

        // Step 6: Timeout (AbortError) reports exact timeout reason (not generic unreachable)
        officialMode = 'abort_timeout';
        await cue.verifyIndexerEndpoints(false);
        await cue.verifyIndexerEndpoints(false);
        await cue.verifyIndexerEndpoints(false);
        const timeoutFailover = logs.filter((l) => l.summary.includes('failover')).at(-1);
        assert.ok(
          timeoutFailover && /timed out after 8s/i.test(timeoutFailover.detail),
          `AbortError failover must report timeout reason, got: ${timeoutFailover?.detail}`
        );

        // Step 7: Recover, then simulate BOTH public ECONNRESET AND local node offline -> MUST log WARNING with ECONNRESET
        officialMode = 'ok';
        await cue.verifyIndexerEndpoints(false);
        mockNodeOnline = false;
        officialMode = 'econnreset';
        await cue.verifyIndexerEndpoints(false);
        await cue.verifyIndexerEndpoints(false);
        await cue.verifyIndexerEndpoints(false);
        const bothOfflineLog = logs.find((l) =>
          l.summary.includes('Indexer API unreachable and local node-daemon RPC offline')
        );
        assert.ok(bothOfflineLog, 'Both public indexer and local node offline must emit warning log');
        assert.equal(
          bothOfflineLog.severity,
          'warning',
          'Both public indexer and local node offline must stay warning severity'
        );
        assert.ok(
          bothOfflineLog.detail.includes('ECONNRESET'),
          `Network failure must include socket error code ECONNRESET, got: ${bothOfflineLog.detail}`
        );
      } finally {
        cue.dispose();
      }

      return 'Verified in-tick retry, 3-miss hysteresis, in-flight dedupe, exact HTTP/timeout/socket diagnostics, info severity on healthy local failover, and warning severity when local node is offline.';
    } finally {
      globalThis.fetch = origFetch;
      if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
      else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
      if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
      await new Promise<void>((resolve) => mockNode.server.close(() => resolve()));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // 5. HotWalletRpcService staking_status transient failure resilience & pool state preservation
  await runTest('Wallet staking_status Transient Retry, Hysteresis & Pool State Preservation', async () => {
    const tempRoot = makeTempDir('ml-poolops-staking-resil-');
    const dataRoot = path.join(tempRoot, 'root');
    const userDataDir = path.join(dataRoot, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });

    const hotAddr = generateDeterministicMintlayerAddress('mtc', 'hot-resil-test');
    const coldAddr = generateDeterministicMintlayerAddress('mtc', 'cold-resil-test');
    const poolId = generateDeterministicMintlayerAddress('mpool', 'pool-resil-test');
    const delgId = generateDeterministicMintlayerAddress('mdelg', 'delg-resil-test');

    let stakingStatusMode: 'staking' | 'fail_once_then_staking' | 'transient_error' | 'not_staking' | 'locked' = 'staking';
    let stakingStatusCalls = 0;

    const mockNode = await startMockNodeRpc(754_670);
    const walletServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c.toString('utf8');
      });
      req.on('end', () => {
        const rpc = JSON.parse(body || '{}') as { id?: unknown; method?: string };
        const reply = (result: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
        };
        const replyErr = (message: string, httpStatus = 200) => {
          res.writeHead(httpStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, error: { code: -32000, message } }));
        };
        switch (rpc.method) {
          case 'wallet_sync':
            reply(null);
            return;
          case 'wallet_info':
            reply({ wallet_id: 'resil-wallet', locked: stakingStatusMode === 'locked' });
            return;
          case 'address_show':
            reply([{ address: hotAddr }]);
            return;
          case 'account_balance':
            reply({ coins: { decimal: '1000' } });
            return;
          case 'staking_status':
            stakingStatusCalls += 1;
            if (stakingStatusMode === 'staking') {
              reply('Staking');
            } else if (stakingStatusMode === 'fail_once_then_staking') {
              stakingStatusMode = 'staking';
              replyErr('RPC server temporarily busy', 503);
            } else if (stakingStatusMode === 'transient_error') {
              replyErr('RPC server temporarily busy', 503);
            } else if (stakingStatusMode === 'locked') {
              replyErr('Wallet controller error: Wallet is locked');
            } else {
              reply('NotStaking');
            }
            return;
          case 'staking_list_pools':
            reply([
              {
                pool_id: poolId,
                staker_balance: { decimal: '40000' },
                balance: { decimal: '40000' },
                cost_per_block: { decimal: '2' },
                margin_ratio_per_thousand: '5%',
                decommission_destination: coldAddr,
                decommissioned: false,
              },
            ]);
            return;
          case 'delegation_list_ids':
            reply([{ pool_id: poolId, delegation_id: delgId, balance: { decimal: '100' } }]);
            return;
          case 'staking_list_created_block_ids':
            reply([]);
            return;
          default:
            reply(null);
        }
      });
    });
    await new Promise<void>((resolve) => walletServer.listen(0, '127.0.0.1', resolve));
    const walletPort = (walletServer.address() as net.AddressInfo).port;

    const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
    const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
    const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
    const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    try {
      process.env.ML_POOLOPS_DATA_ROOT = dataRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = userDataDir;
      process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${mockNode.port}`;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${walletPort}`;
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';

      const engine = new OrchestratorEngine();
      try {
        // 1. Baseline healthy sync -> stakingStatus='staking', pool='STAKING_ACTIVE'
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(engine.getState().liveDaemonWallet.stakingStatus, 'staking');
        assert.equal(engine.getState().pools.find((p) => p.poolAddress === poolId)?.state, 'STAKING_ACTIVE');

        // 2. Transient single RPC failure on staking_status recovers via in-call retry
        const callsBeforeRetry = stakingStatusCalls;
        stakingStatusMode = 'fail_once_then_staking';
        await engine.probeLiveDaemonWallet();
        assert.ok(
          stakingStatusCalls >= callsBeforeRetry + 2,
          'Transient staking_status failure should retry once inside probeLiveDaemonWallet'
        );
        assert.equal(engine.getState().liveDaemonWallet.stakingStatus, 'staking');

        // 3. Full-cycle transient failure (both attempts fail, wallet_info OK & unlocked) -> 1st cycle holds 'staking'
        stakingStatusMode = 'transient_error';
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          engine.getState().liveDaemonWallet.stakingStatus,
          'staking',
          'Single failed staking_status cycle while wallet_info succeeds must preserve confirmed staking status'
        );
        assert.equal(
          engine.getState().pools.find((p) => p.poolAddress === poolId)?.state,
          'STAKING_ACTIVE',
          'Pool must remain STAKING_ACTIVE through a single transient staking_status miss'
        );

        // 4. Sustained 2nd consecutive failed cycle -> transitions to 'unknown', but STILL does NOT flip active pool to PAUSED_MAINTENANCE
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          engine.getState().liveDaemonWallet.stakingStatus,
          'unknown',
          'Sustained staking_status failure across 2 consecutive cycles should report unknown'
        );
        assert.equal(
          engine.getState().pools.find((p) => p.poolAddress === poolId)?.state,
          'STAKING_ACTIVE',
          'stakingStatus=unknown must NOT falsely flip active pool to PAUSED_MAINTENANCE'
        );

        // 5. Explicit NotStaking -> immediately transitions to 'paused' AND PAUSED_MAINTENANCE
        stakingStatusMode = 'not_staking';
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(engine.getState().liveDaemonWallet.stakingStatus, 'paused');
        assert.equal(
          engine.getState().pools.find((p) => p.poolAddress === poolId)?.state,
          'PAUSED_MAINTENANCE',
          'Confirmed NotStaking must set pool state to PAUSED_MAINTENANCE'
        );
      } finally {
        engine.dispose();
      }

      return 'Verified staking_status in-call retry, single-cycle hysteresis, unknown-state pool preservation, and immediate pause on confirmed NotStaking.';
    } finally {
      if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
      else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
      if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
      if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
      else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
      if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
      else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
      if (prevOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOffline;
      await new Promise<void>((resolve) => walletServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockNode.server.close(() => resolve()));
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  // 6. Companion false-alarm prevention (transient unknown staking + healthy external indexer failover)
  await runTest('Companion False-Alarm Prevention for Unknown Staking & Healthy Indexer Failover', () => {
    const tempRoot = makeTempDir('ml-poolops-comp-alerts-');
    const userDataDir = path.join(tempRoot, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });

    const mockState: any = {
      mode: 'mainnet',
      pools: [
        {
          id: 'pool-1',
          label: 'Pool #1',
          poolAddress: generateDeterministicMintlayerAddress('mpool', 'comp-pool-1'),
          state: 'STAKING_ACTIVE',
          marginRatioPct: 5,
          costPerBlockMl: 2,
          pledgeMl: 40_000,
          externalDelegatedMl: 0,
          selfDelegation: { stakedMl: 100, delegationId: '' },
          blocksSigned: 1,
          coldDecommissionAddress: '',
        },
      ],
      auditLogs: [] as AuditLogEntry[],
      storageIsolation: { resolvedUserDataDir: userDataDir },
      vault: { mainWalletDepositAddress: '', coldDecommissionAddress: '' },
      liveDaemonWallet: {
        daemonReachable: true,
        stakingStatus: 'staking',
        walletLocked: false,
        lastSyncedAt: new Date().toISOString(),
      },
      sharedNodeDaemon: { syncProgressPct: 100, chainHeight: 754_674, version: '1.5.1' },
      benchmark: { liveChainHeight: 754_674 },
      watchdogStatus: { peerCount: 18 },
      safeguards: { clockDrift: { alertActive: false } },
      resourceGuard: { lowDiskBrake: { emergencyBrakeActive: false } },
      upsPower: { powerSource: 'ac', batteryPercent: null },
      hostExposureAudit: { exposedRpcSockets: [] },
      dashboardTelemetry: {
        networkPulse: { currentHeight: 754_674 },
      },
    };
    const mockEngine = {
      getState: () => mockState,
      getActiveBlockHeightSnapshot: () => 754_674,
    } as unknown as OrchestratorEngine;

    const companion = new PoolOpsCompanionService(mockEngine, 39995);
    const origDateNow = Date.now;
    let fakeNowMs = origDateNow();
    try {
      Date.now = () => fakeNowMs;
      const runDiff = () => (companion as any).diffOrchestratorState();
      const events = (): Array<{ event_type: string; severity: string; title: string; message: string }> =>
        (companion as any).eventRing;

      // 1. Transient stakingStatus='unknown' while daemonReachable & unlocked must emit ZERO staking_stopped alerts
      mockState.liveDaemonWallet.stakingStatus = 'unknown';
      runDiff();
      fakeNowMs += 30_000;
      runDiff();
      assert.equal(
        events().filter((e) => e.event_type === 'staking_stopped').length,
        0,
        'Transient stakingStatus=unknown (<65s) must NOT fire [CRITICAL] Staking Paused alert'
      );

      // Recovery back to staking clears pending timer with zero alerts
      mockState.liveDaemonWallet.stakingStatus = 'staking';
      fakeNowMs += 3_000;
      runDiff();
      assert.equal(events().filter((e) => e.event_type === 'staking_stopped').length, 0);

      // 2. Sustained stakingStatus='unknown' for >= 65s (2+ sync cycles) emits once without spamming
      mockState.liveDaemonWallet.stakingStatus = 'unknown';
      runDiff();
      fakeNowMs += 66_000;
      runDiff();
      const afterSustainedUnknown = events().filter((e) => e.event_type === 'staking_stopped');
      assert.equal(
        afterSustainedUnknown.length,
        1,
        'Sustained stakingStatus=unknown (>=65s) should emit 1 staking_stopped alert'
      );
      fakeNowMs += 10_000;
      runDiff();
      assert.equal(
        events().filter((e) => e.event_type === 'staking_stopped').length,
        1,
        'Sustained unknown must not spam duplicate staking_stopped alerts'
      );

      // 3. Confirmed 'paused' fires CRITICAL immediately after recovering to staking
      mockState.liveDaemonWallet.stakingStatus = 'staking';
      runDiff();
      mockState.liveDaemonWallet.stakingStatus = 'paused';
      runDiff();
      const pausedAlerts = events().filter((e) => e.event_type === 'staking_stopped');
      assert.equal(pausedAlerts.length, 2, 'Confirmed stakingStatus=paused must fire immediately');
      assert.ok(pausedAlerts[1].message.includes('(paused)'));

      // 4. Confirmed walletLocked fires CRITICAL immediately
      mockState.liveDaemonWallet.stakingStatus = 'staking';
      mockState.liveDaemonWallet.walletLocked = false;
      runDiff();
      mockState.liveDaemonWallet.walletLocked = true;
      runDiff();
      const lockedAlerts = events().filter((e) => e.event_type === 'staking_stopped');
      assert.equal(lockedAlerts.length, 3, 'Confirmed walletLocked must fire immediately');
      assert.ok(lockedAlerts[2].message.includes('(wallet locked)'));

      // 5. Healthy external-indexer failover (even if logged as watchdog warning) must emit ZERO node_lag alerts
      mockState.auditLogs.unshift({
        id: 'log-healthy-failover-warn',
        timestamp: new Date(fakeNowMs).toISOString(),
        blockHeight: 754_674,
        category: 'watchdog',
        severity: 'warning',
        summary: 'Indexer API failover activated -> local shared node-daemon RPC',
        detail:
          'Public API v2 timed out after 8s — verified local shared node-daemon RPC (http://127.0.0.1:3030, chainstate_info OK · #754,674).',
      });
      runDiff();
      assert.equal(
        events().filter((e) => e.event_type === 'node_lag').length,
        0,
        'Healthy external-indexer failover to synced local node-daemon must NOT emit [HIGH] node_lag Companion alert'
      );

      // 6. Genuine local node offline watchdog warning MUST still emit HIGH node_lag alert
      mockState.auditLogs.unshift({
        id: 'log-local-offline-warn',
        timestamp: new Date(fakeNowMs).toISOString(),
        blockHeight: 754_674,
        category: 'watchdog',
        severity: 'warning',
        summary: 'Indexer API unreachable and local node-daemon RPC offline',
        detail:
          'Public API v2 timed out after 8s AND local node-daemon RPC (http://127.0.0.1:3030) did not respond to chainstate_info.',
      });
      runDiff();
      const nodeLagAlerts = events().filter((e) => e.event_type === 'node_lag');
      assert.equal(
        nodeLagAlerts.length,
        1,
        'Genuine local node-daemon RPC offline warning MUST still emit node_lag Companion alert'
      );
      assert.equal(nodeLagAlerts[0].severity, 'HIGH');

      return 'Verified Companion suppresses false CRITICAL staking_stopped on transient unknown and false HIGH node_lag on healthy external indexer failover while preserving real alerts.';
    } finally {
      Date.now = origDateNow;
      companion.dispose();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  console.log('\n==================================================================');
  console.log('  ML-PoolOps Daemon Isolation & Indexer Failover Suite: ALL PASSED');
  console.log('==================================================================');
  for (const r of results) {
    console.log(`  [PASS] ${r.name}`);
    console.log(`         ${r.detail}`);
  }
}

main().catch((err) => {
  console.error('\n[FAIL] Daemon Isolation & Indexer Failover Verification Failed:');
  console.error(err);
  process.exit(1);
});
