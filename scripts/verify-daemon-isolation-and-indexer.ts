import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ConfigUpdateEngine } from '../src/server/configUpdateEngine.ts';
import { HotWalletRpcService } from '../src/server/hotWalletRpcService.ts';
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

  // 4. Indexer transient blip hysteresis & honest failover/recovery audit copy
  await runTest('Indexer Transient Blip Hysteresis & Honest Recovery Copy', async () => {
    const tempRoot = makeTempDir('ml-poolops-idx-hyst-');
    const userDataDir = path.join(tempRoot, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const mockNode = await startMockNodeRpc(754_500);

    const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
    const prevOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    const origFetch = globalThis.fetch;
    const logs: Array<{
      category: AuditLogEntry['category'];
      summary: string;
      detail: string;
      severity: AuditLogEntry['severity'];
    }> = [];

    let officialOutcome: 'ok' | 'fail' = 'ok';
    try {
      process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${mockNode.port}`;
      delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.includes('api-server.mintlayer.org')) {
          if (officialOutcome === 'ok') {
            return new Response(
              JSON.stringify({
                block_height: 754_500,
                block_timestamp: Math.floor(Date.now() / 1000) - 30,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response('Service Unavailable', { status: 503 });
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

        // Step 2: Single transient background blip must NOT flap to local RPC or emit switch spam
        officialOutcome = 'fail';
        await cue.verifyIndexerEndpoints(false);
        assert.equal(
          cue.getState().indexer.activeUrl,
          'https://api-server.mintlayer.org/api/v2',
          'Single transient official API miss must not flap activeUrl to 127.0.0.1'
        );
        assert.notEqual(
          cue.getState().indexer.status,
          'failover_local_rpc',
          'Single transient official API miss must not immediately enter failover_local_rpc'
        );

        // Step 3: Official recovers on next tick -> ZERO switch or API path update logs
        officialOutcome = 'ok';
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'healthy');
        assert.equal(
          logs.length,
          0,
          `Single-tick blip recovery must not spam audit logs (got: ${logs.map((l) => l.summary).join(' | ')})`
        );

        // Step 4: Two consecutive background failures -> genuine failover with 1 honest warning log
        officialOutcome = 'fail';
        await cue.verifyIndexerEndpoints(false);
        assert.notEqual(cue.getState().indexer.status, 'failover_local_rpc');
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'failover_local_rpc');
        assert.equal(cue.getState().indexer.activeUrl, `http://127.0.0.1:${mockNode.port}`);
        const failoverLogsAfter2 = logs.filter((l) => l.summary.includes('failover'));
        assert.equal(failoverLogsAfter2.length, 1, 'Entering sustained local RPC failover should log once');

        // 3rd consecutive failure should not spam duplicate failover logs
        await cue.verifyIndexerEndpoints(false);
        assert.equal(
          logs.filter((l) => l.summary.includes('failover')).length,
          1,
          'Repeated checks while already in local RPC failover must not spam logs'
        );

        // Step 5: Official recovers after real failover -> logs honest recovery, NEVER "Detected API path update"
        officialOutcome = 'ok';
        await cue.verifyIndexerEndpoints(false);
        assert.equal(cue.getState().indexer.status, 'healthy');
        assert.equal(cue.getState().indexer.activeUrl, 'https://api-server.mintlayer.org/api/v2');
        const badPathUpdateLogs = logs.filter(
          (l) =>
            l.summary.includes('Automatically switched Indexer API endpoint') ||
            l.detail.includes('Detected API path update')
        );
        assert.deepEqual(
          badPathUpdateLogs,
          [],
          `Recovery from local RPC failover must NEVER log misleading "Detected API path update": ${JSON.stringify(badPathUpdateLogs)}`
        );
        const recoveryLogs = logs.filter((l) => l.summary.includes('recovered'));
        assert.equal(recoveryLogs.length, 1, 'Recovery from local RPC failover should emit 1 clear recovery log');
      } finally {
        cue.dispose();
      }

      return 'Verified single-blip hysteresis, sustained failover transition without log spam, and honest recovery message without bogus API path update copy.';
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
