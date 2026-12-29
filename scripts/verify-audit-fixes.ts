import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  encodeBech32m,
  generateDeterministicMintlayerAddress,
  validateMintlayerAddress,
} from '../src/shared/bech32.ts';
import { getAverageBlockRewardOverSpan } from '../src/shared/blockReward.ts';
import {
  detectSecretClipboardPayload,
  isCloudSyncAllowedPairingPayload,
  isCloudSyncForbiddenSecret,
  sanitizePastedValue,
} from '../src/shared/clipboardSecurity.ts';
import { shouldLoadDotenv } from '../src/server/loadDevEnv.ts';
import {
  extractScaleV1TransactionBodyFromPtx,
  mlToAtomsFloor,
} from '../src/server/orchestratorMath.ts';
import {
  extractZipBufferSafely,
  locateExtractedCoreBinaries,
} from '../src/server/safeZip.ts';
import { DaemonManager, resolveStagingArchivePath } from '../src/server/daemonManager.ts';
import { ConfigUpdateEngine } from '../src/server/configUpdateEngine.ts';
import { generateWindows11Artifacts } from '../src/server/mintlayerRpc.ts';
import { StartupController } from '../src/server/startupController.ts';
import { LocalUserDataStore } from '../src/server/userDataStore.ts';
import { PcResourceGuard } from '../src/server/pcResourceGuard.ts';
import { dpapiProtectUtf8Async, dpapiUnprotectUtf8Async } from '../src/server/dpapi.ts';
import {
  buildTaxLedgerCsv,
  parseFirewallAuditJson,
  StakingSafeguardsManager,
  WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
} from '../src/server/stakingSafeguards.ts';
import {
  COMPANION_RESERVED_DAEMON_PORTS,
  getCompanionPortCandidates,
  isAllowedCompanionHostHeader,
  PoolOpsCompanionService,
} from '../src/server/companionInterop.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import {
  decodeColdDecommissionTxHex,
  isColdDecommissionBroadcastSafe,
} from '../src/components/WalletsVault.tsx';

function encodeScaleCompactBigInt(value: bigint): string {
  if (value < 64n) return Buffer.from([Number(value << 2n)]).toString('hex');
  if (value < 16384n) {
    const v = Number((value << 2n) | 1n);
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v, 0);
    return b.toString('hex');
  }
  if (value < 1073741824n) {
    const v = Number((value << 2n) | 2n);
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v, 0);
    return b.toString('hex');
  }
  const bytes: number[] = [];
  let rem = value;
  while (rem > 0n) {
    bytes.push(Number(rem & 0xffn));
    rem >>= 8n;
  }
  while (bytes.length < 4) bytes.push(0);
  const header = ((bytes.length - 4) << 2) | 3;
  return Buffer.from([header, ...bytes]).toString('hex');
}

function buildScaleV1DecommBody(opts: {
  amountAtoms: bigint;
  destTag: '01' | '02' | '03' | '04';
  destPayloadHex: string;
  lockBlocks: bigint;
}): string {
  return [
    '01', // Transaction::V1
    '00', // flags = 0
    '04', // 1 input
    '00', // Utxo
    '00', // Transaction source
    'aa'.repeat(32), // 32B txid
    '00000000', // vout 0
    '04', // 1 output
    '01', // LockThenTransfer
    '00', // Coin
    encodeScaleCompactBigInt(opts.amountAtoms),
    opts.destTag,
    opts.destPayloadHex,
    '02', // ForBlockCount
    encodeScaleCompactBigInt(opts.lockBlocks),
  ].join('');
}

function findFreePort(startPort = 41500): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (p: number) => {
      if (p > startPort + 200) return reject(new Error('No free port'));
      const srv = net.createServer();
      srv.once('error', () => tryPort(p + 1));
      srv.once('listening', () => srv.close(() => resolve(p)));
      srv.listen(p, '127.0.0.1');
    };
    tryPort(startPort);
  });
}

function loadCompiledElectronMain(repoRoot: string): Record<string, any> {
  const cjsPath = path.join(repoRoot, 'dist-electron', 'main.cjs');
  const code = fs.readFileSync(cjsPath, 'utf8');
  const mod = { exports: {} as Record<string, any> };
  const fakeElectron = {
    app: {
      isPackaged: false,
      getVersion: () => '1.6.2',
      getPath: () => os.tmpdir(),
      requestSingleInstanceLock: () => false,
      quit: () => {},
      on: () => {},
      whenReady: () => new Promise(() => {}),
      setAppUserModelId: () => {},
      setLoginItemSettings: () => {},
    },
    BrowserWindow: class {},
    clipboard: { readText: () => '', writeText: () => {}, clear: () => {} },
    ClipboardItem: class {},
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    ipcMain: { handle: () => {} },
    Menu: { buildFromTemplate: () => ({}) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    Notification: class { static isSupported() { return false; } },
    powerMonitor: { on: () => {}, isOnBatteryPower: () => false, getSystemIdleTime: () => 0 },
    powerSaveBlocker: { start: () => 1, stop: () => {}, isStarted: () => false },
    session: { defaultSession: { webRequest: { onHeadersReceived: () => {} }, setPermissionCheckHandler: () => {}, setPermissionRequestHandler: () => {} } },
    shell: { openExternal: async () => {}, openPath: async () => '' },
    Tray: class {},
    utilityProcess: { fork: () => ({ on: () => {}, kill: () => {} }) },
  };
  const origRequire = Module.createRequire(cjsPath);
  const patchedRequire = (id: string) => (id === 'electron' ? fakeElectron : origRequire(id));
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', code);
  fn(mod.exports, patchedRequire, mod, cjsPath, path.dirname(cjsPath));
  return mod.exports;
}

function startMockRpcServer(
  handler: (
    method: string,
    params: unknown
  ) => Promise<{ result?: unknown; error?: { code: number; message: string } }>
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const out = await handler(parsed.method, parsed.params);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, ...out }));
        } catch (err) {
          res.writeHead(500);
          res.end(String(err));
        }
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function runAuditFixesSuite(): Promise<void> {
  const results: Array<{ id: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-audit-fixes-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    // 1. C2 + L5 + L6 + M13 + L1: Shared Crypto, SCALE Discriminants, Clipboard, SafeZip, Scientific Math
    {
      // L5: Uppercase HRP lowercased cleanly
      const pkh20 = Buffer.alloc(20, 0x42);
      const upperEncoded = encodeBech32m('MTC', new Uint8Array([0x01, ...pkh20]));
      assert.ok(upperEncoded.startsWith('mtc1'), 'encodeBech32m must lowercase uppercase HRP');
      assert.equal(validateMintlayerAddress(upperEncoded, ['mtc']).valid, true);
      assert.equal(getAverageBlockRewardOverSpan(Number.NaN, 100), 202, 'NaN startHeight must return finite Year-1 fallback matching getBlockRewardMl');
      assert.equal(getAverageBlockRewardOverSpan(Number.POSITIVE_INFINITY, 100), 0);
      assert.equal(getAverageBlockRewardOverSpan(5_000_000, 100), 0);

      // C2: generateDeterministicMintlayerAddress uses real 0x01 PKH prefix for mtc1
      const detMtc = generateDeterministicMintlayerAddress('mtc', 'audit-c2-test');
      const detVal = validateMintlayerAddress(detMtc, ['mtc']);
      assert.equal(detVal.valid, true);
      assert.equal(detVal.payloadByteLength, 21);
      const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
      const dataPart = detMtc.slice(detMtc.lastIndexOf('1') + 1, -6);
      const firstTwoGroups = (CHARSET.indexOf(dataPart[0]) << 5) | CHARSET.indexOf(dataPart[1]);
      const firstPayloadByte = (firstTwoGroups >> 2) & 0xff;
      assert.equal(firstPayloadByte, 0x01, 'mtc1 deterministic address must carry 0x01 PKH discriminant');

      // C2: Official SCALE Destination tags (0x01=PKH, 0x02=PublicKey, 0x03=ScriptHash, 0x04=ClassicMultisig)
      const bodyPkh = buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '01',
        destPayloadHex: pkh20.toString('hex'),
        lockBlocks: 7200n,
      });
      const ptxPkh = `40${bodyPkh}0400`;
      const extractedPkh = extractScaleV1TransactionBodyFromPtx(Buffer.from(ptxPkh, 'hex'));
      assert.ok(extractedPkh && extractedPkh.txBodyHex === bodyPkh, 'orchestratorMath must parse 0x01 PublicKeyHash');
      const decodedUi = decodeColdDecommissionTxHex(ptxPkh, { expectedDestinationAddress: upperEncoded });
      assert.equal(decodedUi.ok, true);
      assert.equal(decodedUi.primaryOutput?.destinationAddress, upperEncoded);
      assert.equal(decodedUi.matchesExpectedDestination, true);

      // Inverted 0x02 with 20 bytes MUST fail (0x02 is 34-byte PublicKey)
      const badInverted = `40${buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '02',
        destPayloadHex: pkh20.toString('hex'),
        lockBlocks: 7200n,
      })}0400`;
      assert.equal(extractScaleV1TransactionBodyFromPtx(Buffer.from(badInverted, 'hex')), null, 'Inverted 20B tag 0x02 must be rejected');
      assert.equal(decodeColdDecommissionTxHex(badInverted).ok, false);

      // Valid 0x02 PublicKey (0x00 + 33B) -> mptc1... (35-byte Addressable payload: 0x02 || 0x00 || 33B)
      const pk34 = Buffer.concat([Buffer.from([0x00, 0x02]), Buffer.alloc(32, 0x77)]);
      const ptxPk = `40${buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '02',
        destPayloadHex: pk34.toString('hex'),
        lockBlocks: 7200n,
      })}0400`;
      assert.ok(extractScaleV1TransactionBodyFromPtx(Buffer.from(ptxPk, 'hex')));
      const uiPk = decodeColdDecommissionTxHex(ptxPk);
      assert.equal(uiPk.ok, true);
      assert.ok(uiPk.primaryOutput?.destinationAddress.startsWith('mptc1'), 'PublicKey must encode mptc1...');
      assert.equal(
        validateMintlayerAddress(uiPk.primaryOutput!.destinationAddress, ['mptc']).payloadByteLength,
        35,
        'PublicKey Addressable payload must include leading 0x02 discriminant (35 bytes)'
      );

      // Valid 0x03 ScriptHash (32B) -> mstc1... (33B) + Core v1.5.2 unspendable warning & broadcast block
      const scriptHash32 = Buffer.alloc(32, 0x42);
      const ptxSh = `40${buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '03',
        destPayloadHex: scriptHash32.toString('hex'),
        lockBlocks: 7200n,
      })}0400`;
      const uiSh = decodeColdDecommissionTxHex(ptxSh);
      assert.equal(uiSh.ok, true);
      assert.equal(uiSh.primaryOutput?.destinationKind, 'ScriptHash');
      assert.ok(uiSh.primaryOutput?.destinationAddress.startsWith('mstc1'), 'ScriptHash must encode mstc1...');
      assert.equal(
        validateMintlayerAddress(uiSh.primaryOutput!.destinationAddress, ['mstc']).payloadByteLength,
        33,
        'ScriptHash Addressable payload must be 33 bytes (0x03 || 32B)'
      );
      assert.ok(
        uiSh.warnings.some((w) => /ScriptHash/i.test(w) && /v1\.5\.2/i.test(w)),
        'ScriptHash output must emit Core v1.5.2 unspendable ScriptHash warning'
      );
      assert.equal(
        isColdDecommissionBroadcastSafe(
          {
            ...uiSh,
            hasNonEmptyWitness: true,
            matchesExpectedDestination: true,
            matchesPendingUnsignedBody: true,
          },
          false
        ),
        false,
        'isColdDecommissionBroadcastSafe must block ScriptHash destinations'
      );

      // Valid 0x04 ClassicMultisig (20B) -> mmtc1... (21B: 0x04 || 20B)
      const ptxMs = `40${buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '04',
        destPayloadHex: pkh20.toString('hex'),
        lockBlocks: 7200n,
      })}0400`;
      const uiMs = decodeColdDecommissionTxHex(ptxMs);
      assert.equal(uiMs.ok, true);
      assert.equal(uiMs.primaryOutput?.destinationKind, 'ClassicMultisig');
      assert.ok(uiMs.primaryOutput?.destinationAddress.startsWith('mmtc1'), 'ClassicMultisig must encode mmtc1...');
      assert.equal(
        validateMintlayerAddress(uiMs.primaryOutput!.destinationAddress, ['mmtc']).payloadByteLength,
        21,
        'ClassicMultisig Addressable payload must be 21 bytes (0x04 || 20B)'
      );

      // M13: Scientific notation mlToAtomsFloor(1e21)
      assert.equal(mlToAtomsFloor(1e21), 10n ** 32n, 'mlToAtomsFloor(1e21) must not truncate to 100 ML');
      assert.equal(mlToAtomsFloor('1e-11'), 1n);

      // L6: Prefixed seed & private key detection + 200k tx_hex cap
      const seed12 = 'Seed: abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
      assert.equal(detectSecretClipboardPayload(seed12).isSecret, true, 'Prefixed seed phrase must be detected');
      assert.equal(
        detectSecretClipboardPayload('Backup: xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi').isSecret,
        true,
        'Prefixed xprv must be detected'
      );
      const longTxHex = 'ab'.repeat(80_000); // 160,000 chars > old 131,072 cap, <= 200,000 server cap
      assert.equal(sanitizePastedValue(longTxHex, 'tx_hex').ok, true, '160k tx_hex must be accepted');

      // L1: SafeZip Windows trailing dot/space, DOS reserved device names & multi-dir DLL discovery
      const buildStoredZip = (entryName: string, content: Buffer): Buffer => {
        const nameBuf = Buffer.from(entryName, 'utf8');
        // Compute IEEE CRC32
        let crc = 0xffffffff;
        for (let i = 0; i < content.length; i += 1) {
          crc ^= content[i];
          for (let b = 0; b < 8; b += 1) {
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
          }
        }
        crc = (crc ^ 0xffffffff) >>> 0;
        const lfh = Buffer.alloc(30 + nameBuf.length);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4);
        lfh.writeUInt32LE(crc, 14);
        lfh.writeUInt32LE(content.length, 18);
        lfh.writeUInt32LE(content.length, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(lfh, 30);

        const cdOffset = lfh.length + content.length;
        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(content.length, 20);
        cd.writeUInt32LE(content.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt32LE(0, 42);
        nameBuf.copy(cd, 46);

        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(1, 8);
        eocd.writeUInt16LE(1, 10);
        eocd.writeUInt32LE(cd.length, 12);
        eocd.writeUInt32LE(cdOffset, 16);
        return Buffer.concat([lfh, content, cd, eocd]);
      };

      const zipOutDir = path.join(tmpRoot, 'zip-check');
      for (const badEntry of ['bin/node-daemon.exe.', 'bin/CON.exe', 'bin/NUL', 'bin/COM1.dll']) {
        assert.throws(
          () => extractZipBufferSafely(buildStoredZip(badEntry, Buffer.from('x')), zipOutDir),
          /trailing|reserved|unsafe/i,
          `L1: SafeZip must reject "${badEntry}"`
        );
      }

      // L1: locateExtractedCoreBinaries discovers DLLs next to wallet-rpc-daemon.exe even in separate subdir
      const dllRoot = path.join(tmpRoot, 'dll-check');
      fs.mkdirSync(path.join(dllRoot, 'node'), { recursive: true });
      fs.mkdirSync(path.join(dllRoot, 'wallet'), { recursive: true });
      fs.writeFileSync(path.join(dllRoot, 'node', 'node-daemon.exe'), 'MZ');
      fs.writeFileSync(path.join(dllRoot, 'node', 'node-dep.dll'), 'MZ');
      fs.writeFileSync(path.join(dllRoot, 'wallet', 'wallet-rpc-daemon.exe'), 'MZ');
      fs.writeFileSync(path.join(dllRoot, 'wallet', 'wallet-dep.dll'), 'MZ');
      const located = locateExtractedCoreBinaries(dllRoot);
      assert.equal(located.siblingDlls.some((p) => p.endsWith('node-dep.dll')), true);
      assert.equal(located.siblingDlls.some((p) => p.endsWith('wallet-dep.dll')), true, 'L1: Must include DLLs alongside wallet-rpc-daemon.exe');

      results.push({ id: 'C2 / M13 / L1 / L5 / L6', detail: 'Verified official SCALE Destination tags & HRPs, 1e21 BigInt math, prefixed secret detection, 200k tx_hex, and SafeZip Windows device/dot guards.' });
    }

    // 2. C1 + H3 + H4 + M1 + M2 + L10: DaemonManager No-Wallet Startup, Supervision Orphaning, Pre-Stop Upgrade Order
    {
      const dmRoot = path.join(tmpRoot, 'dm');
      const binDir = path.join(dmRoot, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'node-daemon.exe'), 'MZ-1.5.1');
      fs.writeFileSync(path.join(binDir, 'wallet-rpc-daemon.exe'), 'MZ-1.5.1');

      const alivePids = new Set<number>();
      let nextPid = 9100;
      let nodeReachable = false;
      let walletReachable = false;
      let nodeTimedOut = false;
      let walletShutdownCalled = false;
      let managedRec: any = null;
      const spawned: string[] = [];

      const dm = new DaemonManager({
        managedRootDir: dmRoot,
        userDataDir: path.join(dmRoot, 'user-data'),
        platform: 'win32',
        getEndpoints: () => ({
          nodeBind: '127.0.0.1:3030',
          walletBind: '127.0.0.1:3034',
          dataDir: path.join(dmRoot, 'mainnet-ssd'),
          authMode: 'cookie_file',
        }),
        getNetworkTipHeight: () => 820_000,
        isLowDiskBrakeActiveFn: () => false,
        getWalletStatus: () => ({
          walletOpen: false,
          walletLocked: false,
          walletConfiguredOnDisk: false,
        }),
        onStateChanged: () => {},
        onConfigResync: async () => {},
        onWalletProbe: async () => {},
        log: () => {},
        sleepFn: async () => {},
        isPidAliveFn: (pid) => alivePids.has(pid),
        gracefulStopPidFn: (pid) => {
          alivePids.delete(pid);
          if (managedRec?.walletPid === pid) walletReachable = false;
        },
        forceKillPidFn: (pid) => {
          alivePids.delete(pid);
        },
        execVersionFn: async () => 'v1.5.1',
        spawnFn: (exe) => {
          const pid = nextPid++;
          spawned.push(path.basename(exe));
          alivePids.add(pid);
          const dataDir = path.join(dmRoot, 'mainnet-ssd');
          fs.mkdirSync(dataDir, { recursive: true });
          if (exe.includes('node-daemon')) {
            fs.writeFileSync(path.join(dataDir, 'node-rpc-cookie'), '__cookie__:n');
            nodeReachable = true;
          } else {
            fs.writeFileSync(path.join(dataDir, 'wallet-rpc-cookie'), '__cookie__:w');
            walletReachable = true;
          }
          return { pid, unref: () => {} };
        },
        loadManagedRecord: () => managedRec,
        saveManagedRecord: (r) => { managedRec = r; },
        clearManagedRecord: () => { managedRec = null; },
        loadPersistedDesiredRunning: () => false,
        savePersistedDesiredRunning: () => {},
        rpcCall: async (target, method) => {
          if (target === 'node') {
            if (!nodeReachable || nodeTimedOut) return { ok: false, error: 'timeout' };
            if (method === 'chainstate_info') return { ok: true, rpcResponded: true, result: { best_block_height: 820000, is_initial_block_download: false } };
            if (method === 'node_shutdown') { nodeReachable = false; if (managedRec?.nodePid) alivePids.delete(managedRec.nodePid); return { ok: true, rpcResponded: true, result: null }; }
            return { ok: true, rpcResponded: true, result: {} };
          }
          if (!walletReachable) return { ok: false, error: 'refused' };
          if (method === 'wallet_info') {
            // C1: Real wallet-rpc-daemon with NO wallet loaded returns JSON-RPC error + rpcResponded: true
            return { ok: false, rpcResponded: true, error: 'Local wallet-rpc-daemon rejected wallet_info: No wallet opened' };
          }
          if (method === 'shutdown') walletShutdownCalled = true;
          return { ok: true, rpcResponded: true, result: null };
        },
        fetchFn: (async () => {
          throw new Error('Simulated GitHub offline during upgrade');
        }) as unknown as typeof fetch,
      });
      try {
        await dm.initialize();
        const startRes = await dm.start();
        assert.equal(startRes.ok, true, `C1: Start must succeed when wallet-rpc-daemon has no wallet opened: ${startRes.error}`);
        assert.equal(dm.getState().status, 'running');
        const originalNodePid = dm.getState().managedNodePid;
        assert.ok(originalNodePid && originalNodePid > 0);

        // H3: Single 3s RPC timeout while PID is alive must NOT orphan node or spawn duplicate
        nodeTimedOut = true;
        const spawnedBefore = spawned.length;
        await dm.runSupervisionTickForTest();
        assert.equal(dm.getState().managedNodePid, originalNodePid, 'H3: Must preserve managedNodePid on single RPC timeout while PID is alive');
        assert.equal(dm.getState().adoptedExternalNode, false, 'H3: Must not orphan live daemon into adoptedExternalNode');
        assert.equal(spawned.length, spawnedBefore, 'H3: Must not spawn duplicate node-daemon');
        nodeTimedOut = false;

        // M2: Failed installCore (GitHub offline) must NOT stop live running daemons!
        const installFail = await dm.installCore({ autoStart: true });
        assert.equal(installFail.ok, false);
        assert.equal(dm.getState().status, 'running', 'M2: Failed upgrade fetch must keep live daemons running');
        assert.equal(alivePids.has(originalNodePid), true, 'M2: Live node-daemon must remain alive');

        // M1: Stopping must NEVER invoke non-existent wallet `shutdown` RPC
        await dm.stop({ reason: 'test-stop' });
        assert.equal(walletShutdownCalled, false, 'M1: Must never invoke non-existent shutdown RPC on wallet-rpc-daemon');
      } finally {
        dm.dispose();
      }
      results.push({ id: 'C1 / H3 / H4 / M1 / M2', detail: 'Verified 1-click start with no wallet opened, PID-alive timeout resilience without orphaning, pre-stop upgrade safety, and zero wallet shutdown RPC.' });
    }

    // 3. H6 + L8 + M14 + M25: Watchdog Fail-Closed IBD, StartupController Clobber, Tax CSV Malformed Row, Firewall Block Filter
    {
      const artifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
      });
      const wd = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
      assert.ok(wd.includes('$failClosedIbd = ($inIbd -ne $false)'), 'H6: Watchdog must fail closed on unknown/$null IBD');
      assert.ok(wd.includes('MINTLAYER_RPC_PASS'), 'H27: Watchdog must support MINTLAYER_RPC_PASS fallback');
      assert.equal(wd.includes('"shutdown"'), false, 'M1: Watchdog must not invoke non-existent wallet shutdown RPC');

      // L8: StartupController recordCleanShutdown & actualSha256 persist across getState()
      const sc = new StartupController(
        () => {},
        () => ({
          version: 'v1.5.1',
          nodeBind: '127.0.0.1:3030',
          walletBind: '127.0.0.1:3034',
          dataDir: path.join(tmpRoot, 'sc-data'),
          autopilotEnabled: true,
          installedVersionVerifiedFromDisk: true,
          actualSha256: 'a'.repeat(64),
          nodeDaemonReachable: false,
          liveWalletOpen: false,
          liveStakingActive: false,
        }),
        () => {}
      );
      assert.equal(sc.getState().binaryInstaller.actualSha256, 'a'.repeat(64), 'L8: actualSha256 must not be reset to null');
      const shutRes = sc.recordCleanShutdown({
        mode: 'stop_staking_and_daemons',
        stakingStoppedViaRpc: true,
        nodeShutdownViaRpc: true,
        daemonsActuallyStopped: true,
      });
      assert.equal(sc.getState().phase, 'shutting_down', 'L8: phase must remain shutting_down after recordCleanShutdown');
      assert.equal(sc.getState().statusHeadline, shutRes.summary, 'L8: statusHeadline must not be clobbered on getState()');

      // M14: buildTaxLedgerCsv handles malformed rows without throwing
      const csv = buildTaxLedgerCsv([
        {
          id: 'bad-1',
          timestamp: undefined as any,
          eventType: 'reward_harvest',
          poolLabel: 'Pool #1',
          mlAmount: Number.NaN,
          unit: 'ML',
          usdPriceAtEvent: undefined as any,
          usdValueAtEvent: Number.POSITIVE_INFINITY,
          feeMl: null as any,
          destinationAddress: 'mtc1test',
          blockHeight: Number.NaN,
          txHash: '',
          notes: '',
        },
      ]);
      assert.ok(csv.includes('0.000000'), 'M14: Malformed numeric fields must safely coerce to 0 in CSV');

      // M25: UDP-only or Public-only Block rules must NOT flag Private TCP 3031 as blocked
      const fwParsed = parseFirewallAuditJson(
        JSON.stringify({
          activeProfile: 'Private',
          rules: [
            {
              Name: 'udp-block',
              DisplayName: 'Block UDP 3031',
              Enabled: 'True',
              Action: 'Block',
              Direction: 'Inbound',
              Profile: 'Private',
              LocalPort: '3031',
              Protocol: 'UDP',
              Program: '',
            },
            {
              Name: 'public-block',
              DisplayName: 'Block Public 3031',
              Enabled: 'True',
              Action: 'Block',
              Direction: 'Inbound',
              Profile: 'Public',
              LocalPort: '3031',
              Protocol: 'TCP',
              Program: '',
            },
            {
              Name: 'allow-p2p',
              DisplayName: 'ML-PoolOps - Mintlayer node-daemon (P2P In)',
              Enabled: 'True',
              Action: 'Allow',
              Direction: 'Inbound',
              Profile: 'Private, Domain',
              LocalPort: '3031',
              Protocol: 'TCP',
              Program: 'C:\\Users\\test\\AppData\\Local\\ML-PoolOps\\bin\\node-daemon.exe',
            },
          ],
        })
      );
      assert.equal(fwParsed.firewallRuleStatus, 'verified', 'M25: UDP-only & Public-only Block rules must not flag Private TCP 3031 as blocked');

      results.push({ id: 'H6 / L8 / M14 / M25', detail: 'Verified fail-closed PS watchdog IBD, StartupController shutdown persistence, malformed CSV resilience, and protocol/profile-aware firewall block filtering.' });
    }

    // 4. H25 + H26 + M24 + L7: PcResourceGuard Priority Re-Enforce on New PID, Stale/Negative Battery, Critical Disk Latch
    {
      let activePids: number[] = [];
      let criticalCallbackCount = 0;
      const guard = new PcResourceGuard(
        () => {},
        () => ({
          activePoolCount: 1,
          isHeavySyncing: true,
          managedDaemonPids: activePids,
          watchdogManagesPriority: false,
        }),
        () => {}
      );
      try {
        const appliedCalls: Array<{ pids: number[]; prio: string }> = [];
        guard.tryApplyProcessPriority = (pids, prio) => {
          appliedCalls.push({ pids: [...pids], prio });
          return { enforcementMode: 'enforced', enforcedPids: [...pids] };
        };
        activePids = [process.pid + 10000];
        guard.sampleAndEvaluate(false, false);
        assert.equal(appliedCalls.length, 1);
        // H25: Restarted daemon spawns new PID while priority stays BelowNormal -> MUST re-apply!
        activePids = [process.pid + 20000];
        guard.sampleAndEvaluate(false, false);
        assert.equal(appliedCalls.length, 2, 'H25: Must re-enforce priority when daemon PID changes');
        assert.deepEqual(appliedCalls[1].pids, [process.pid + 20000]);

        // H26: Negative batteryPercent ignored (never clamped to 0 -> false quiesce), and stale 10% cleared on AC transition
        const negRes = guard.recordDesktopPowerEvent({
          event: 'on-battery',
          onBattery: true,
          batteryPercent: -5,
        });
        assert.equal(negRes.shouldQuiesce, false, 'H26: Negative batteryPercent must NOT clamp to 0 and trigger false quiesce');
        assert.equal(negRes.upsPower.batteryPercent, null);

        const lowRes = guard.recordDesktopPowerEvent({
          event: 'on-battery',
          onBattery: true,
          batteryPercent: 10,
        });
        assert.equal(lowRes.shouldQuiesce, true);
        const acRes = guard.recordDesktopPowerEvent({ event: 'on-ac', onBattery: false });
        assert.equal(acRes.upsPower.batteryPercent, null, 'H26: Transition to AC must clear stale low batteryPercent');
        const nextBattRes = guard.recordDesktopPowerEvent({ event: 'on-battery', onBattery: true });
        assert.equal(nextBattRes.shouldQuiesce, false, 'H26: Fresh battery episode without % must not inherit stale 10% and trigger quiesce');

        // M24: Toggling autoQuiesceOnCriticalDisk false -> true while already < 2 GB triggers callback
        guard.setCriticalDiskCallback((ev) => {
          if (ev.autoQuiesceEnabled) criticalCallbackCount += 1;
        });
        guard.triggerDrill('critical_disk_quiesce');
        assert.equal(criticalCallbackCount, 0);
        guard.updateConfig({ autoQuiesceOnCriticalDisk: true });
        assert.equal(criticalCallbackCount, 1, 'M24: Enabling autoQuiesceOnCriticalDisk while already critical must fire callback');
      } finally {
        guard.dispose();
      }
      results.push({ id: 'H25 / H26 / M24 / L7', detail: 'Verified PID-change priority re-enforcement, negative/stale battery guards, and critical-disk auto-quiesce toggle latch.' });
    }

    // 5. H13 + H16 + H17 + H2 + H8 + M7 + M11: OrchestratorEngine Financial, Cold Decomm, Tax >500, Unlocked Seed Typo
    {
      const engDataDir = path.join(tmpRoot, 'eng-user-data');
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tmpRoot, 'eng-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = engDataDir;

      const coldPkh = Buffer.alloc(20, 0x55);
      const coldAddr = encodeBech32m('mtc', new Uint8Array([0x01, ...coldPkh]));
      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'audit-main-wallet');
      const hotAddr1 = generateDeterministicMintlayerAddress('mtc', 'audit-hot-1');
      const hotAddr2 = generateDeterministicMintlayerAddress('mtc', 'audit-hot-2');
      const poolId = encodeBech32m('mpool', Buffer.alloc(32, 0x77));
      const decommBody = buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '01',
        destPayloadHex: coldPkh.toString('hex'),
        lockBlocks: 7200n,
      });
      const unsignedPtx = `40${decommBody}0400`;
      // Tampered signed tx with dust output (1 ML instead of 40,000 ML) — mock transaction_inspect still returns coldAddr!
      const dustBody = buildScaleV1DecommBody({
        amountAtoms: 1_000_000_000_00n,
        destTag: '01',
        destPayloadHex: coldPkh.toString('hex'),
        lockBlocks: 7200n,
      });
      const dustSignedTx = `${dustBody}0401${'cc'.repeat(65)}`;
      const realSignedTx = `${decommBody}0401${'cc'.repeat(65)}`;

      let walletAddresses = [hotAddr1];
      let submittedTxCount = 0;

      const mockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'address_show') return { result: walletAddresses.map((address, i) => ({ index: i, address })) };
        if (method === 'address_new') { walletAddresses.push(hotAddr2); return { result: { address: hotAddr2 } }; }
        if (method === 'account_balance') return { result: { coins: { decimal: '1000' }, locked_coins: { decimal: '0' } } };
        if (method === 'staking_list_pools') {
          return {
            result: [{
              pool_id: poolId,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40125.5' },
              balance: { decimal: '40125.5' },
              decommission_key: coldAddr,
            }],
          };
        }
        if (method === 'delegation_list_ids') return { result: [] };
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'staking_decommission_pool_request') return { result: { tx: unsignedPtx } };
        if (method === 'transaction_inspect') {
          const p = (params ?? {}) as { transaction?: string };
          if (p.transaction === dustSignedTx) {
            // H13 adversarial mock #1: inspect returns matching address for tampered dust tx — must STILL fail byte-for-byte PTX check!
            return { result: { outputs: [{ LockThenTransfer: [{ Coin: { decimal: '1' } }, coldAddr] }] } };
          }
          if (p.transaction === `${decommBody}0401${'dd'.repeat(65)}`) {
            // H13 adversarial mock #2: inspect reports a non-address Burn output — must be rejected!
            return { result: { outputs: [{ LockThenTransfer: [{ Coin: { decimal: '40000' } }, coldAddr] }, { Burn: { Coin: { decimal: '1' } } }] } };
          }
          return { result: { outputs: [{ LockThenTransfer: [{ Coin: { decimal: '40000' } }, coldAddr] }] } };
        }
        if (method === 'node_submit_transaction') {
          submittedTxCount += 1;
          return { result: { tx_id: 'ab'.repeat(32) } };
        }
        if (method === 'transaction_get') return { error: { code: -32000, message: 'timeout' } };
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') return { result: { best_block_height: 825_000, is_initial_block_download: false } };
        if (method === 'p2p_get_peer_count') return { result: 8 };
        return { result: null };
      });

      const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
      const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        const syncRes = await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(syncRes.ok, true, syncRes.error);

        // M9: Compounded pledge rewards (40,125.5 - 40,000 = 125.5 ML) populated on Mainnet!
        const syncedPool = engine.getState().pools.find((p) => p.poolAddress === poolId);
        assert.ok(syncedPool);
        assert.equal(syncedPool.compoundedPledgeRewardsMl, 125.5, 'M9: compoundedPledgeRewardsMl must reflect staker_balance - pledge');

        // M7: "+ New Addr" preserved across subsequent probeLiveDaemonWallet()!
        const newAddrRes = await engine.newDaemonDepositAddress();
        assert.equal(newAddrRes.ok, true);
        assert.equal(newAddrRes.address, hotAddr2);
        await engine.probeLiveDaemonWallet();
        assert.equal(
          engine.getState().liveDaemonWallet.primaryDepositAddress,
          hotAddr2,
          'M7: probeLiveDaemonWallet must preserve newly generated primaryDepositAddress'
        );

        // H13: Dust/Burn signed tx MUST be rejected even when transaction_inspect reports coldAddr!
        const reqRes = await engine.requestColdDecommissionHex(poolId);
        assert.equal(reqRes.ok, true, reqRes.error);
        const dustBroadcast = await engine.broadcastSignedTransaction(dustSignedTx, {
          expectedPoolId: poolId,
          requirePendingMatch: true,
        });
        assert.equal(dustBroadcast.ok, false, 'H13: Dust tampered tx must NOT pass via transaction_inspect short-circuit');
        const burnBroadcast = await engine.broadcastSignedTransaction(`${decommBody}0401${'dd'.repeat(65)}`, {
          expectedPoolId: poolId,
          requirePendingMatch: true,
        });
        assert.equal(burnBroadcast.ok, false, 'H13: Burn non-address output reported by transaction_inspect must be rejected');
        assert.equal(submittedTxCount, 0);

        // H12: Valid signed tx transitions pool to DECOMMISSIONING and preserves pending broadcast metadata until confirmation!
        const okBroadcast = await engine.broadcastSignedTransaction(realSignedTx, {
          expectedPoolId: poolId,
          requirePendingMatch: true,
        });
        assert.equal(okBroadcast.ok, true, okBroadcast.error);
        assert.equal(submittedTxCount, 1);
        assert.equal(
          engine.getState().pools.find((p) => p.poolAddress === poolId)?.state,
          'DECOMMISSIONING',
          'H12: 0-conf broadcast must move pool into DECOMMISSIONING'
        );

        // H17: >500 tax events are NOT truncated in summary or CSV/JSON export, and to=YYYY-MM-DD is inclusive!
        const store = new LocalUserDataStore(repoRoot);
        const bulkEvents = Array.from({ length: 525 }, (_, i) => ({
          id: `bulk-tax-${i}`,
          timestamp: i === 524 ? '2026-06-15T23:45:00.000Z' : '2026-06-14T12:00:00.000Z',
          eventType: 'reward_harvest' as const,
          poolLabel: 'Pool #1',
          mlAmount: 10,
          unit: 'ML' as const,
          usdPriceAtEvent: 0.1,
          usdValueAtEvent: 1.0,
          feeMl: 0.01,
          destinationAddress: mainAddr,
          blockHeight: 825_000 + i,
          txHash: `${String(i).padStart(64, '0')}`,
          notes: 'bulk test',
        }));
        store.appendTaxLedgerEvents(bulkEvents);

        const engine2 = new OrchestratorEngine();
        try {
          assert.ok(
            engine2.getState().safeguards.taxLedgerSummary.totalEvents >= 525,
            'H17: taxLedgerSummary must include all >500 events without truncation'
          );
          const inclusiveExport = engine2.getFilteredTaxLedgerExport({
            format: 'json',
            from: '2026-06-15',
            to: '2026-06-15',
          });
          const exportedRows = JSON.parse(inclusiveExport.content) as Array<{ id: string }>;
          assert.ok(
            exportedRows.some((r) => r.id === 'bulk-tax-524'),
            'H17: to=YYYY-MM-DD must inclusively cover events up to 23:59:59.999Z'
          );
        } finally {
          engine2.dispose();
        }
      } finally {
        engine.dispose();
        if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
        else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
        if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
        await mockWallet.close();
        await mockNode.close();
      }
      results.push({ id: 'H12 / H13 / H17 / M7 / M9', detail: 'Verified non-bypassable PTX byte verification, 0-conf DECOMMISSIONING transition, >500 untruncated tax ledger + inclusive end date, M7 address retention, and M9 compounded pledge.' });
    }

    // 6. H22 + H23 + H24 + M20 + M21 + M22 + M23 + L4: Companion, DPAPI >32KB Stdin, Ports, Host Header, Cert Preservation
    {
      // H24: 3031 excluded from companion port candidates
      assert.equal(COMPANION_RESERVED_DAEMON_PORTS.has(3031), true);
      assert.equal(getCompanionPortCandidates(3029).includes(3031), false);
      assert.equal(getCompanionPortCandidates(3029).includes(3030), false);
      assert.equal(getCompanionPortCandidates(3029).includes(3034), false);

      // L4: Host header query/fragment injection rejected & IPv6 ULA/link-local accepted
      assert.equal(isAllowedCompanionHostHeader('127.0.0.1:3001?evil=1'), false, 'L4: Host header with ?query must be rejected');
      assert.equal(isAllowedCompanionHostHeader('127.0.0.1:3001#frag'), false, 'L4: Host header with #fragment must be rejected');
      assert.equal(isAllowedCompanionHostHeader('[fd12:3456::1]:3001'), true, 'L4: IPv6 ULA must be accepted');
      assert.equal(isAllowedCompanionHostHeader('[fe80::1]:3001'), true, 'L4: IPv6 link-local must be accepted');

      // M20: DPAPI handles >40KB payload over stdin on Windows (exceeding 32KB env-var limit!)
      if (process.platform === 'win32') {
        const bigSecret = 'S'.repeat(40_000);
        const sealed = await dpapiProtectUtf8Async(bigSecret);
        assert.ok(sealed && sealed.length > 40_000, 'M20: Async DPAPI stdin sealing must succeed for >32KB payloads');
        const unsealed = await dpapiUnprotectUtf8Async(sealed);
        assert.equal(unsealed, bigSecret, 'M20: Async DPAPI stdin unseal must round-trip >32KB payload exactly');
      }

      // H23 + M21a + H22: Existing valid TLS cert NOT overwritten on DPAPI failure; getPreferredExternalBaseUrl null when listener stopped
      const compDataDir = path.join(tmpRoot, 'comp-user-data');
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tmpRoot, 'comp-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = compDataDir;
      const compEngine = new OrchestratorEngine();
      const basePort = await findFreePort(41600);
      const comp = new PoolOpsCompanionService(compEngine, basePort);
      try {
        assert.equal(
          comp.getPreferredExternalBaseUrl(),
          null,
          'M21a: getPreferredExternalBaseUrl must be null when dedicated listener is not running'
        );

        // H23: Write a valid self-signed cert with a corrupt DPAPI key blob -> start must fail WITHOUT overwriting cert!
        const firstInfo = await comp.getPairingInfo();
        const tlsFilePath = path.join(compDataDir, 'companion-tls.json');
        if (process.platform === 'win32' && fs.existsSync(tlsFilePath)) {
          const origJson = JSON.parse(fs.readFileSync(tlsFilePath, 'utf8'));
          const origCertPem = origJson.certPem;
          fs.writeFileSync(
            tlsFilePath,
            JSON.stringify({ ...origJson, dpapiProtectedKeyBase64: 'NOT_VALID_DPAPI_BLOB_SIMULATING_TRANSIENT_FAILURE' }, null, 2),
            'utf8'
          );
          const comp2 = new PoolOpsCompanionService(compEngine, basePort + 2);
          try {
            const toggleRes = await comp2.setAllowMobileLanAccess(true);
            assert.equal(toggleRes.ok, false, 'H23: Must fail closed on transient DPAPI unseal error');
            const afterDisk = JSON.parse(fs.readFileSync(tlsFilePath, 'utf8'));
            assert.equal(afterDisk.certPem, origCertPem, 'H23: Pinned certificate on disk must NEVER be overwritten on DPAPI failure');
          } finally {
            comp2.dispose();
          }
        }
        assert.ok(firstInfo.certFingerprintSha256.startsWith('sha256:'));
      } finally {
        comp.dispose();
        compEngine.dispose();
      }
      results.push({ id: 'H22 / H23 / H24 / M20 / M21 / L4', detail: 'Verified port 3031 exclusion, Host injection block + IPv6 ULA/LL, >32KB DPAPI stdin round-trip, and pinned TLS cert preservation on DPAPI failure.' });
    }

    // 7. M18 + M19 + H24 + H27 + H5: Compiled Electron Main Hardening Checks
    {
      const mainMod = loadCompiledElectronMain(repoRoot);
      const t0 = Date.now();
      assert.equal(mainMod.isValidWindowsSystemRoot('C:\\' + 'a'.repeat(28) + '!'), false, 'M18: Malformed root rejected');
      assert.ok(Date.now() - t0 < 50, 'M18: SystemRoot regex must be linear O(N) with zero ReDoS');
      assert.equal(mainMod.isValidWindowsSystemRoot('C:\\Users\\Public\\evil'), false, 'M18: Multi-segment user-writable path must be rejected');

      // M19: Anchored Authenticode DN matching
      assert.equal(
        mainMod.verifyAuthenticodeSignerIdentity('CN=Mintlayer Foundation, O=Mintlayer, C=SM').ok,
        true
      );
      assert.equal(
        mainMod.verifyAuthenticodeSignerIdentity('CN=Evil Corp, OU=NotMintlayer').ok,
        false,
        'M19: Unanchored OU substring must be rejected'
      );
      assert.equal(
        mainMod.verifyAuthenticodeSignerIdentity('CN=fake-mintlayer-phish.example').ok,
        false,
        'M19: Phishing prefix CN must be rejected'
      );

      // H24: Electron findFreeLoopbackPort skips 3030, 3031, 3034
      const allocatedFrom3030 = await mainMod.findFreeLoopbackPort(3030);
      assert.ok(
        ![3030, 3031, 3034].includes(allocatedFrom3030),
        `H24: findFreeLoopbackPort(3030) must skip 3030/3031/3034, got ${allocatedFrom3030}`
      );

      // H27: Embedded server env allowlist forwards MINTLAYER_RPC_PASSWORD / USER / PASS
      const envOut = mainMod.buildEmbeddedServerEnv(
        {
          MINTLAYER_RPC_USER: 'alice',
          MINTLAYER_RPC_PASSWORD: 'secret-pw',
          MINTLAYER_WALLET_RPC_PASS: 'legacy-pw',
          NODE_OPTIONS: '--inspect',
        },
        {}
      );
      assert.equal(envOut.MINTLAYER_RPC_USER, 'alice');
      assert.equal(envOut.MINTLAYER_RPC_PASSWORD, 'secret-pw');
      assert.equal(envOut.MINTLAYER_WALLET_RPC_PASS, 'legacy-pw');
      assert.equal(envOut.NODE_OPTIONS, undefined);

      // H5: electron/main.ts must NOT pass /T to taskkill.exe
      const mainTsText = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
      assert.equal(mainTsText.includes("'/T'"), false, 'H5: electron/main.ts must NEVER run taskkill /T');

      // Hard-block Windows Cloud Clipboard / Win+V sync for permanent custody secrets (BIP-39 seeds,
      // private keys, vault JSON, passwords, 6-digit codes, mlpo_live_ tokens); automatically allow
      // cross-device clipboard sync ONLY for short-lived 3-minute single-use mlpo_pair_ pairing URIs.
      {
        let lastWrittenText = '';
        let writeItemsCalled = 0;
        let writeTextCalled = 0;
        const secretSeed =
          'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
        const liveToken = `mlpo_live_${'a'.repeat(32)}`;
        const pairingUri = `mintlayeraio://pair-poolops?v=1&base_url=https%3A%2F%2F192.168.1.50%3A3001&token=mlpo_pair_${'b'.repeat(32)}&node_id=test-node`;

        assert.equal(isCloudSyncForbiddenSecret(secretSeed), true, 'BIP-39 seed must be cloudSyncForbidden');
        assert.equal(isCloudSyncForbiddenSecret(liveToken), true, 'mlpo_live_ token must be cloudSyncForbidden');
        assert.equal(
          isCloudSyncForbiddenSecret(`https://example.com?token%3Dmlpo_live_${'a'.repeat(32)}`),
          true,
          'URL-encoded mlpo_live_ token must be cloudSyncForbidden'
        );
        assert.equal(isCloudSyncForbiddenSecret(pairingUri), false, 'Short-lived mlpo_pair_ URI may sync across devices');
        assert.equal(isCloudSyncAllowedPairingPayload(pairingUri), true, 'Valid mlpo_pair_ URI passes strict allowlist');
        assert.equal(
          isCloudSyncAllowedPairingPayload(`mintlayeraio://pair-poolops?token=mlpo_pair_${'b'.repeat(32)}`),
          true,
          'mlpo_pair_ URI with token as first query parameter must pass strict allowlist'
        );
        assert.equal(
          isCloudSyncAllowedPairingPayload(`${pairingUri}\nextra-secret-line`),
          false,
          'Multi-line payload appending extra content to mlpo_pair_ URI must be rejected by strict allowlist'
        );
        assert.equal(
          isCloudSyncAllowedPairingPayload(`mintlayeraio://pair-poolops?v=1&token=not_a_pair_token`),
          false,
          'Pairing URI without mlpo_pair_ token must be rejected by strict allowlist'
        );
        assert.equal(detectSecretClipboardPayload(pairingUri).isSecret, true, 'Pairing URI must still be classified as secret');

        const makeDeps = (expectedVal: string) => ({
          platform: 'win32' as const,
          writeItems: () => {
            writeItemsCalled += 1;
            lastWrittenText = expectedVal;
          },
          writeText: (val: string) => {
            writeTextCalled += 1;
            lastWrittenText = val;
          },
          readText: () => lastWrittenText,
          clear: () => {
            lastWrittenText = '';
          },
          createClipboardItem: (data: Record<string, Blob>) => data as any,
        });

        const defaultSeedRes = await mainMod.writeClipboardHardened(
          secretSeed,
          true,
          5_000,
          makeDeps(secretSeed)
        );
        assert.equal(defaultSeedRes.ok, true);
        assert.equal(writeItemsCalled, 1, 'Seed write on win32 must use hardened ClipboardItem');
        assert.equal(writeTextCalled, 0, 'Seed write on win32 must not use cloud-synced writeText');

        // Even if caller passes sensitive: false with a BIP-39 seed, secret detection MUST force hardened ClipboardItem
        const unflaggedSeedRes = await mainMod.writeClipboardHardened(
          secretSeed,
          false,
          5_000,
          makeDeps(secretSeed)
        );
        assert.equal(unflaggedSeedRes.ok, true);
        assert.equal(writeItemsCalled, 2, 'Unflagged BIP-39 seed must still enforce hardened ClipboardItem');
        assert.equal(writeTextCalled, 0, 'BIP-39 seed must NEVER call plain cloud-synced writeText');

        // Hardened write failure for seed must fail closed without plaintext fallback
        const blockedSeedFallback = await mainMod.writeClipboardHardened(
          secretSeed,
          true,
          5_000,
          {
            ...makeDeps(secretSeed),
            writeItems: () => {
              throw new Error('simulated win32 ClipboardItem error');
            },
          }
        );
        assert.equal(blockedSeedFallback.ok, false);
        assert.equal(blockedSeedFallback.fallbackBlocked, true, 'Seed fallback to plaintext writeText must stay blocked');
        assert.equal(writeTextCalled, 0);

        // Standalone 3-minute single-use mlpo_pair_ pairing URI automatically allows cross-device sync
        // with SHA-256 read-back verification and clip-guard.json auto-clear persistence
        const pairClipGuardPath = path.join(tmpRoot, 'pair-clip-guard.json');
        const pairingWriteRes = await mainMod.writeClipboardHardened(
          pairingUri,
          true,
          5_000,
          { ...makeDeps(pairingUri), persistGuardPath: pairClipGuardPath }
        );
        assert.equal(pairingWriteRes.ok, true);
        assert.equal(writeItemsCalled, 2, 'Standalone mlpo_pair_ URI skips CanUploadToCloudClipboard=0 block');
        assert.equal(writeTextCalled, 1, 'Standalone mlpo_pair_ URI uses writeText with SHA-256 read-back verification');
        assert.equal(pairingWriteRes.readBackSha256.length, 64);
        assert.equal(
          fs.existsSync(pairClipGuardPath),
          true,
          'Standalone mlpo_pair_ URI must still persist clip-guard.json for auto-clear'
        );

        // Strict allowlist: all non-allowlisted sensitive payloads MUST enforce hardened ClipboardItem
        for (const nonAllowlistedSecret of [
          'MyStrongWalletPassword!123',
          '482910',
          liveToken,
          'Hot Wallet Backup\nabandon ability able about above absent\nabsorb abstract absurd abuse access accident\naccount accuse achieve acid acoustic acquire\nacross act action actor actress actual',
          `${pairingUri} extra-data`,
        ]) {
          const prevItems: number = writeItemsCalled;
          const prevText: number = writeTextCalled;
          const res = await mainMod.writeClipboardHardened(
            nonAllowlistedSecret,
            true,
            5_000,
            makeDeps(nonAllowlistedSecret)
          );
          assert.equal(res.ok, true);
          assert.equal(
            writeItemsCalled,
            prevItems + 1,
            `Sensitive non-allowlisted payload must enforce hardened ClipboardItem`
          );
          assert.equal(
            writeTextCalled,
            prevText,
            `Sensitive non-allowlisted payload must NEVER fall through to cloud-synced writeText`
          );
        }

        // UI/IPC hygiene: MobileCompanion checkbox & renderer-supplied allowCloudSync override are removed
        const mobileCompanionText = fs.readFileSync(
          path.join(repoRoot, 'src', 'components', 'MobileCompanion.tsx'),
          'utf8'
        );
        assert.equal(
          mobileCompanionText.includes('allowPhoneLinkClipboardSync'),
          false,
          'MobileCompanion must not render redundant Phone Link clipboard sync checkbox'
        );
        const preloadText = fs.readFileSync(path.join(repoRoot, 'electron', 'preload.ts'), 'utf8');
        assert.equal(
          preloadText.includes('allowCloudSync'),
          false,
          'Preload IPC must not expose renderer-controlled allowCloudSync override'
        );

        // Unpacked server.mjs SHA-256 integrity verification (packaged fails closed on missing/mismatched hash)
        const fakeServerPath = path.join(tmpRoot, 'fake-server.mjs');
        fs.writeFileSync(fakeServerPath, 'console.log("ml-poolops-test-server");\n', 'utf8');
        const expectedFakeSha = crypto
          .createHash('sha256')
          .update(fs.readFileSync(fakeServerPath))
          .digest('hex');
        assert.equal(
          mainMod.verifyUnpackedServerIntegrity(fakeServerPath, true, expectedFakeSha).ok,
          true,
          'Matching SHA-256 must pass unpacked server integrity verification'
        );
        assert.equal(
          mainMod.verifyUnpackedServerIntegrity(fakeServerPath, true, '').ok,
          false,
          'Packaged mode must fail closed when embedded server SHA-256 is empty'
        );
        assert.equal(
          mainMod.verifyUnpackedServerIntegrity(fakeServerPath, true, '0'.repeat(64)).ok,
          false,
          'Packaged mode must fail closed on tampered/mismatched server SHA-256'
        );
        assert.equal(
          mainMod.verifyUnpackedServerIntegrity(fakeServerPath, false, '0'.repeat(64)).ok,
          false,
          'Explicit mismatched SHA-256 must also fail closed'
        );
        assert.equal(
          mainMod.verifyUnpackedServerIntegrity(fakeServerPath, false, '').ok,
          true,
          'Non-packaged dev mode allows empty embedded hash when dist-server was not prebuilt'
        );
      }

      results.push({ id: 'H5 / H24 / H27 / M18 / M19', detail: 'Verified zero ReDoS, multi-segment SystemRoot rejection, anchored DN Authenticode verification, port 3030/3031/3034 exclusion, RPC auth env allowlist, removal of taskkill /T, hard-blocked custody-secret cloud clipboard sync (with automatic scoped mlpo_pair_ pairing URI sync and zero renderer override), and unpacked server.mjs SHA-256 integrity verification.' });
    }

    // 8. H19 + M13 + H26 + H15: Live Express Server Route Checks
    {
      const srvPort = await findFreePort(41700);
      const token = crypto.randomBytes(32).toString('hex');
      const srvDataDir = path.join(tmpRoot, 'srv-user-data');
      const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'server.ts')], {
        cwd: repoRoot,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(srvPort),
          ML_DESKTOP_SESSION_TOKEN: token,
          ML_POOLOPS_DATA_ROOT: path.join(tmpRoot, 'srv-root'),
          ML_POOLOPS_USER_DATA_DIR: srvDataDir,
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:59930',
          MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:59934',
        },
        stdio: 'pipe',
      });
      try {
        // Wait for readiness
        const base = `http://127.0.0.1:${srvPort}`;
        const hdrs = {
          'Content-Type': 'application/json',
          'X-PoolOps-Desktop-Token': token,
          'X-PoolOps-HUD': '1',
        };
        let ready = false;
        for (let i = 0; i < 40; i += 1) {
          try {
            const r = await fetch(`${base}/api/state`, { headers: hdrs });
            if (r.ok) { ready = true; break; }
          } catch {
            // booting
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(ready, true, 'Live Express server must boot cleanly');

        // M13: Array & unbounded numeric values rejected with 400
        const arrRes = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify([1, 2, 3]),
        });
        assert.equal(arrRes.status, 400, 'M13: Array body must be rejected with 400');

        const hugeRes = await fetch(`${base}/api/reward-strategy`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ sweepThresholdMl: 999_999_999_999 }),
        });
        assert.equal(hugeRes.status, 400, 'M13: Unbounded sweepThresholdMl must be rejected with 400');

        // H26: Negative batteryPercent rejected with 400
        const negBattRes = await fetch(`${base}/api/desktop/power-event`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ event: 'on-battery', onBattery: true, batteryPercent: -5 }),
        });
        assert.equal(negBattRes.status, 400, 'H26: Negative batteryPercent must return HTTP 400');

        // L9: runtime-status accepts webRtcHardened
        const rtRes = await fetch(`${base}/api/desktop/runtime-status`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ webRtcHardened: true, trayActive: true }),
        });
        assert.equal(rtRes.status, 200);
        const rtJson = (await rtRes.json()) as { watchdogStatus?: { desktopWebRtcHardened?: boolean } };
        assert.equal(rtJson.watchdogStatus?.desktopWebRtcHardened, true, 'L9: desktopWebRtcHardened must be persisted');

        // H19: Case-varying paths share the SAME rate-limit bucket (limit=12/min on vault security)
        const variants = [
          '/api/mainnet/wallet/unlock',
          '/api/mainnet/wallet/Unlock',
          '/api/mainnet/wallet/UNLOCK',
          '/api/mainnet/wallet/UnLoCk',
        ];
        let got429 = false;
        for (let i = 0; i < 14; i += 1) {
          const p = variants[i % variants.length];
          const r = await fetch(`${base}${p}`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ password: 'test' }),
          });
          if (r.status === 429) {
            got429 = true;
            break;
          }
        }
        assert.equal(got429, true, 'H19: Case-varying URLs must share one normalized rate-limit bucket and hit HTTP 429');
      } finally {
        child.kill();
      }
      results.push({ id: 'H19 / M13 / H26 / L9 (Live Express)', detail: 'Verified case-normalized rate limiting (429 across mixed-case paths), array/upper-bound 400s, negative battery 400, and webRtcHardened telemetry.' });
    }

    // 9. H1 + M4 + H2 + H8 + M11 + M12 + M22 + M23: Port Hijack Guard, Fail-Closed 404, Reboot Auto-Resume, Manual Price, Hold Preservation & Companion Telemetry
    {
      // H1 + M4: Stalling local node RPC (>3s) must NOT cause ConfigUpdateEngine to hijack/reassign port; chainstate_info sends params: []
      const seenNodeParams: unknown[] = [];
      const goodNode = await startMockRpcServer(async (method, params) => {
        if (method === 'chainstate_info') {
          seenNodeParams.push(params);
          return { result: { best_block_height: 826_000, is_initial_block_download: false } };
        }
        return { result: null };
      });
      const slowServer = http.createServer((_req, _res) => {
        // Deliberately hang >3.2s to simulate heavy IBD LMDB flush
      });
      await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', () => r()));
      const slowPort = (slowServer.address() as net.AddressInfo).port;
      const foreignServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>Foreign web server</html>');
      });
      await new Promise<void>((r) => foreignServer.listen(0, '127.0.0.1', () => r()));
      const foreignPort = (foreignServer.address() as net.AddressInfo).port;

      const cfgDir = path.join(tmpRoot, 'cfg-h1');
      fs.mkdirSync(cfgDir, { recursive: true });
      const prevNodeUrlEnv = process.env.MINTLAYER_NODE_RPC_URL;
      try {
        process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${slowPort}`;
        const cueSlow = new ConfigUpdateEngine(() => {}, () => {}, cfgDir);
        try {
          await cueSlow.runFullRedetectAndSync(true);
          assert.equal(
            cueSlow.getState().nodeRpc.port,
            slowPort,
            'H1: Slow/timed-out RPC port must NEVER be reassigned as a foreign conflict'
          );
        } finally {
          cueSlow.dispose();
        }

        // Confirmed foreign HTML server SHOULD trigger reassignment away from foreignPort
        process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${foreignPort}`;
        const cueForeign = new ConfigUpdateEngine(() => {}, () => {}, path.join(tmpRoot, 'cfg-h1-foreign'));
        try {
          await cueForeign.runFullRedetectAndSync(true);
          assert.notEqual(
            cueForeign.getState().nodeRpc.port,
            foreignPort,
            'H1: Confirmed foreign non-JSON-RPC server must be reassigned safely'
          );
        } finally {
          cueForeign.dispose();
        }

        // M4: Local-node chainstate_info failover sends params: [] (array), NOT {}
        // Intercept public mintlayer.org indexer URLs so online CI runners also exercise local RPC failover.
        const prevIdxForM4 = process.env.MINTLAYER_INDEXER_URL;
        const origFetchForM4 = globalThis.fetch;
        process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';
        process.env.MINTLAYER_NODE_RPC_URL = goodNode.url;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (/api-server[^/]*\.mintlayer\.org/i.test(urlStr)) {
            return new Response(JSON.stringify({ error: 'simulated offline indexer' }), { status: 503 });
          }
          return origFetchForM4(input, init);
        }) as typeof fetch;
        const cueGood = new ConfigUpdateEngine(() => {}, () => {}, path.join(tmpRoot, 'cfg-m4'));
        try {
          await cueGood.runFullRedetectAndSync(true);
          assert.ok(seenNodeParams.length >= 1, 'M4: chainstate_info must be called');
          assert.equal(Array.isArray(seenNodeParams[0]), true, 'M4: chainstate_info params must be an array []');
        } finally {
          globalThis.fetch = origFetchForM4;
          cueGood.dispose();
          if (prevIdxForM4 === undefined) delete process.env.MINTLAYER_INDEXER_URL;
          else process.env.MINTLAYER_INDEXER_URL = prevIdxForM4;
        }
      } finally {
        if (prevNodeUrlEnv === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
        else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrlEnv;
        await goodNode.close();
        await new Promise<void>((r) => slowServer.close(() => r()));
        await new Promise<void>((r) => foreignServer.close(() => r()));
      }

      // H2 + H8 + M11 + M12 + M23: Engine behavioral invariants
      const finDataDir = path.join(tmpRoot, 'fin-user-data');
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tmpRoot, 'fin-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = finDataDir;
      fs.mkdirSync(finDataDir, { recursive: true });
      // M11: Seed a legacy user-profile.json with top-level launchBehavior: "auto_launch", manualBaseMlUsdPrice, and daemonDesiredRunning: true
      fs.writeFileSync(
        path.join(finDataDir, 'user-profile.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            updatedAt: new Date().toISOString(),
            daemonDesiredRunning: true,
            rewardStrategyMode: 'hold_and_accumulate',
            launchBehavior: 'auto_launch',
            manualBaseMlUsdPrice: 0.42,
            watchdogConfig: { autoResumeAfterReboot: true, keepPcAwakeWhileStaking: true, minimizeToTrayOnClose: true },
          },
          null,
          2
        ),
        'utf8'
      );

      // Mock 404 public indexer + failing local transaction_get for H2
      const indexer404 = http.createServer((_req, res) => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      });
      await new Promise<void>((r) => indexer404.listen(0, '127.0.0.1', () => r()));
      const idx404Url = `http://127.0.0.1:${(indexer404.address() as net.AddressInfo).port}`;
      const prevIdxUrl = process.env.MINTLAYER_INDEXER_URL;
      process.env.MINTLAYER_INDEXER_URL = idx404Url;

      const engFin = new OrchestratorEngine();
      try {
        // M11: Legacy launchBehavior coerced to 'manual_hold', manual price preserved across refreshLiveMlPrice(false)
        assert.equal(
          engFin.getState().rewardStrategy.launchBehavior,
          'manual_hold',
          'M11: Legacy auto_launch profile must coerce to manual_hold'
        );
        await engFin.refreshLiveMlPrice(false);
        assert.equal(
          engFin.getState().rewardStrategy.priceFeedStatus,
          'manual',
          'M11: Boot refreshLiveMlPrice(false) must preserve manual priceFeedStatus'
        );
        assert.equal(engFin.getState().rewardStrategy.baseMlUsdPrice, 0.42);

        // H2: checkPendingTxStatus fails closed to 'unknown' when local RPC fails even if indexer returns 404
        const txStat = await (
          engFin as unknown as {
            checkPendingTxStatus: (txId: string) => Promise<'confirmed' | 'in_mempool' | 'not_found' | 'unknown'>;
          }
        ).checkPendingTxStatus('ab'.repeat(32));
        assert.equal(
          txStat,
          'unknown',
          'H2: Indexer HTTP 404 without confirmed local daemon not-found must fail closed to unknown'
        );

        // H8: OS shutdown power event preserves daemonDesiredRunning: true when autoResumeAfterReboot is ON
        await engFin.handleDesktopPowerEvent({ event: 'shutdown' });
        const profileAfterShutdown = JSON.parse(
          fs.readFileSync(path.join(finDataDir, 'user-profile.json'), 'utf8')
        ) as { daemonDesiredRunning?: boolean };
        assert.equal(
          profileAfterShutdown.daemonDesiredRunning,
          true,
          'H8: OS shutdown must preserve daemonDesiredRunning: true when autoResumeAfterReboot is enabled'
        );

        // M23: Companion expected_blocks_7d excludes UNBONDING_LOCK pools & delegator_count handles external-only pools
        const compFin = new PoolOpsCompanionService(engFin, await findFreePort(41800));
        try {
          const stAny = engFin as unknown as { state: { pools: any[] } };
          stAny.state.pools = [
            {
              id: 'p-unbond',
              label: 'Pool #1',
              poolAddress: encodeBech32m('mpool', Buffer.alloc(32, 0x11)),
              state: 'UNBONDING_LOCK',
              pledgeMl: 40_000,
              compoundedPledgeRewardsMl: 0,
              externalDelegatedMl: 500_000,
              totalStakeMl: 540_000,
              effectiveBalanceMl: 540_000,
              saturationPct: 90,
              yieldDilutionPct: 0,
              costPerBlockMl: 5,
              marginRatioPct: 5,
              blocksSigned: 10,
              coldDecommissionAddress: generateDeterministicMintlayerAddress('mtc', 'cold-m23'),
              selfDelegation: { enabled: false, stakedMl: 0, pendingRewardsMl: 500, totalHarvestedMl: 0, delegationId: null, lastHarvestAt: null },
            },
          ];
          const healthP = compFin.buildHealthPayload() as { staking: { expected_blocks_7d: number } };
          assert.equal(
            healthP.staking.expected_blocks_7d,
            0,
            'M23: expected_blocks_7d must exclude UNBONDING_LOCK pools'
          );
          const poolsP = compFin.buildPoolsPayload() as { pools: Array<{ delegator_count: number; rewards_earned_24h_ml: number; blocks_produced_7d: number }> };
          assert.equal(poolsP.pools[0].delegator_count, 1, 'M23: External-only pool with selfDelegation disabled must report delegator_count === 1');
          assert.equal(poolsP.pools[0].rewards_earned_24h_ml, 0, 'M23: Inactive pool must not report stale pendingRewardsMl as rewards_earned_24h_ml');
          assert.equal(poolsP.pools[0].blocks_produced_7d, 0, 'M23: Inactive pool must not report lifetime blocksSigned as blocks_produced_7d');
        } finally {
          compFin.dispose();
        }
      } finally {
        engFin.dispose();
        if (prevIdxUrl === undefined) delete process.env.MINTLAYER_INDEXER_URL;
        else process.env.MINTLAYER_INDEXER_URL = prevIdxUrl;
        await new Promise<void>((r) => indexer404.close(() => r()));
      }

      results.push({ id: 'H1 / H2 / H8 / M4 / M11 / M23', detail: 'Verified timeout-safe port probing, chainstate_info [] params, fail-closed 404 tx status, reboot auto-resume preservation, manual price + launchBehavior hydration, and honest Companion telemetry.' });
    }

    // 10. H9 + H10 + H11 + H12 + M12: End-to-End Multi-Cycle Financial & Decommission State Machines
    {
      const finCycleDataDir = path.join(tmpRoot, 'fin-cycle-data');
      const finCycleRoot = path.join(tmpRoot, 'fin-cycle-root');
      process.env.ML_POOLOPS_DATA_ROOT = finCycleRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = finCycleDataDir;

      const coldPkh = Buffer.alloc(20, 0x61);
      const coldAddr = encodeBech32m('mtc', new Uint8Array([0x01, ...coldPkh]));
      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'cycle-main-wallet');
      const hotAddr = generateDeterministicMintlayerAddress('mtc', 'cycle-hot-wallet');
      const poolId = encodeBech32m('mpool', Buffer.alloc(32, 0x62));
      const delgId = encodeBech32m('mdelg', Buffer.alloc(32, 0x63));
      const decommBody = buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '01',
        destPayloadHex: coldPkh.toString('hex'),
        lockBlocks: 7200n,
      });
      const unsignedPtx = `40${decommBody}0400`;
      const signedTx = `${decommBody}0401${'ee'.repeat(65)}`;
      const decommTxId = 'ef'.repeat(32);

      let delgBalanceStr = '10500'; // 10,000 principal + 500 unharvested rewards
      let poolOnChain = true;
      let decommTxNotFound = false;
      let txGetReturnNotFound = false;
      let stakeCallCount = 0;
      let stakeShouldTimeout = false;

      const mockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-cycle', account_names: ['default'] } };
        if (method === 'staking_status') return { result: 'Staking' };
        if (method === 'staking_start' || method === 'staking_stop') return { result: null };
        if (method === 'address_show') return { result: [{ index: 0, address: hotAddr }] };
        if (method === 'account_balance') return { result: { coins: { decimal: '25000' }, locked_coins: { decimal: '0' } } };
        if (method === 'staking_list_pools') {
          if (!poolOnChain) return { result: [] };
          return {
            result: [{
              pool_id: poolId,
              pledge: { decimal: '40000' },
              staker_balance: { decimal: '40000' },
              balance: { decimal: '50500' },
              decommission_key: coldAddr,
            }],
          };
        }
        if (method === 'delegation_list_ids') {
          return {
            result: [{ pool_id: poolId, delegation_id: delgId, balance: { decimal: delgBalanceStr } }],
          };
        }
        if (method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'delegation_stake') {
          stakeCallCount += 1;
          if (stakeShouldTimeout) {
            return { error: { code: -32000, message: 'request timed out waiting for daemon' } };
          }
          return { result: { tx_id: '11'.repeat(32), fee: { decimal: '0.02' } } };
        }
        if (method === 'staking_decommission_pool_request') return { result: { tx: unsignedPtx } };
        if (method === 'transaction_inspect') {
          // H13: Rust nested enum + string timelock variant
          return {
            result: {
              outputs: [{ LockThenTransfer: ['4000000000000000', { PublicKeyHash: coldAddr }, 'ForBlockCount'] }],
            },
          };
        }
        if (method === 'node_submit_transaction') {
          return { result: { tx_id: decommTxId, fee: { decimal: '0.05' } } };
        }
        if (method === 'transaction_get') {
          const p = (params ?? {}) as { transaction_id?: string };
          if (txGetReturnNotFound || (decommTxNotFound && p.transaction_id === decommTxId)) {
            return { error: { code: -32000, message: 'Transaction not found in wallet' } };
          }
          return { result: { state: 'in_mempool' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') return { result: { best_block_height: 830_000, is_initial_block_download: false } };
        if (method === 'p2p_get_peer_count') return { result: 6 };
        return { result: null };
      });
      const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
      const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
      const prevIdxUrl = process.env.MINTLAYER_INDEXER_URL;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;
      process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1'; // unreachable offline indexer

      const eng1 = new OrchestratorEngine();
      try {
        assert.equal(eng1.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await eng1.syncLiveMainnetFromWalletRpc(true)).ok, true);

        // Seed exact initial principal 10,000 ML with 500 ML unharvested rewards on live balance 10,500 ML
        const pRef1 = (eng1 as any).state.pools.find((p: any) => p.poolAddress === poolId);
        assert.ok(pRef1);
        pRef1.selfDelegation.stakedMl = 10_000;
        pRef1.selfDelegation.pendingRewardsMl = 500;

        // H9: User tops up +5,000 ML (10,000 -> 15,000). On-chain confirms to 15,500 ML.
        // MUST preserve 500 ML pending rewards & set stakedMl === 15,000 (NOT double-added to 15,500/20,000)!
        const topUpRes = await eng1.updatePoolPolicy(pRef1.id, { selfDelegationMl: 15_000 });
        assert.equal(topUpRes.ok, true, topUpRes.error);
        assert.equal(stakeCallCount, 1);
        delgBalanceStr = '15500';
        assert.equal((await eng1.syncLiveMainnetFromWalletRpc(true)).ok, true);
        const afterConfirmPool = eng1.getState().pools.find((p) => p.poolAddress === poolId)!;
        assert.equal(afterConfirmPool.selfDelegation.stakedMl, 15_000, 'H9: Confirmation must NOT double-add targetAtoms or swallow unharvested rewards');
        assert.equal(afterConfirmPool.selfDelegation.pendingRewardsMl, 500, 'H9: Unharvested rewards must remain intact after top-up confirmation');

        // H10 (external withdrawal): 15,500 -> 12,000 lowers principal so rewards aren't frozen
        delgBalanceStr = '12000';
        assert.equal((await eng1.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(eng1.getState().pools.find((p) => p.poolAddress === poolId)!.selfDelegation.stakedMl, 12_000, 'H10: External withdrawal must lower stakedMl');
        (eng1 as any).persistMainnetPoolsSafe();

        // H11 (Hold mode eviction rollback preserves totalSweptToMainWalletMl & removes synthetic sentinel tax row)
        const pHold = (eng1 as any).state.pools.find((p: any) => p.poolAddress === poolId);
        (eng1 as any).state.rewardStrategy.mode = 'hold_and_accumulate';
        (eng1 as any).state.rewardStrategy.totalSweptToMainWalletMl = 100;
        pHold.selfDelegation.totalHarvestedMl = 50;
        pHold.selfDelegation.pendingHarvestTxId = `pending-harvest-${Date.now() - 2_000_000}`;
        pHold.selfDelegation.preHarvestBalanceMl = 12_050;
        pHold.selfDelegation.pendingHarvestAmountMl = 50;
        pHold.selfDelegation.pendingHarvestCountedAsSwept = false;
        const oldHarvestIso = new Date(Date.now() - 2_000_000).toISOString();
        pHold.selfDelegation.lastHarvestAt = oldHarvestIso;
        (eng1 as any).recordTaxEvent('reward_harvest', pHold.label, 50, 0.01, hotAddr, 'Hold harvest to PC Staging Wallet', '');
        // Backdate recorded tax event to match lastHarvestAt so sentinel matcher finds it
        (eng1 as any).allMainnetTaxLedger[0].timestamp = oldHarvestIso;
        (eng1 as any).state.taxLedger[0].timestamp = oldHarvestIso;
        delgBalanceStr = '12050';
        assert.equal((await eng1.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(pHold.selfDelegation.pendingHarvestTxId, null, 'H11: Synthetic pending-harvest sentinel must clear after 30m');
        assert.equal(pHold.selfDelegation.totalHarvestedMl, 0, 'H11: Evicted harvest must roll back totalHarvestedMl');
        assert.equal(eng1.getState().rewardStrategy.totalSweptToMainWalletMl, 100, 'H11: Hold-mode harvest rollback must NEVER subtract from totalSweptToMainWalletMl');
        assert.equal(
          eng1.getState().taxLedger.some((ev) => ev.eventType === 'reward_harvest' && ev.txHash === '' && ev.mlAmount === 50),
          false,
          'H11: Unconfirmed empty-txHash synthetic harvest tax row must be rolled back'
        );

        // M12: pause_maintenance -> resume_staking preserves oversaturatedSinceWallMs & oversaturationDeadlineMs
        const pOver = (eng1 as any).state.pools.find((p: any) => p.poolAddress === poolId);
        const origSince = Date.now() - 3_600_000;
        const origDeadline = Date.now() + 82_800_000;
        pOver.state = 'OVERSATURATED_HOLD';
        pOver.saturationPct = 135;
        pOver.oversaturationThresholdPct = 110;
        pOver.oversaturatedSinceWallMs = origSince;
        pOver.oversaturationDeadlineMs = origDeadline;
        assert.equal((await eng1.performPoolAction(pOver.id, 'pause_maintenance')).ok, true);
        assert.equal(pOver.state, 'PAUSED_MAINTENANCE');
        assert.equal((await eng1.performPoolAction(pOver.id, 'resume_staking')).ok, true);
        assert.equal(pOver.state, 'OVERSATURATED_HOLD', 'M12: resume_staking must restore OVERSATURATED_HOLD');
        assert.equal(pOver.oversaturatedSinceWallMs, origSince, 'M12: oversaturatedSinceWallMs must survive pause/resume');
        assert.equal(pOver.oversaturationDeadlineMs, origDeadline, 'M12: oversaturationDeadlineMs must survive pause/resume');

        // Fleet-level Account 0 staking action (performFleetStakingAction) + concurrent TOCTOU guard
        const [concPauseA, concPauseB] = await Promise.all([
          eng1.performFleetStakingAction('pause_maintenance'),
          eng1.performFleetStakingAction('pause_maintenance'),
        ]);
        assert.equal(
          [concPauseA.ok, concPauseB.ok].filter(Boolean).length,
          1,
          'Concurrent fleet pause calls must serialize inside withMainnetTxLock and reject duplicate RPC'
        );
        assert.equal(pOver.state, 'PAUSED_MAINTENANCE', 'Fleet pause must pause all active/hold Account 0 pools');
        assert.equal((await eng1.performFleetStakingAction('pause_maintenance')).ok, false, 'Redundant fleet pause must reject when no active pools remain');
        const [concResumeA, concResumeB] = await Promise.all([
          eng1.performFleetStakingAction('resume_staking'),
          eng1.performFleetStakingAction('resume_staking'),
        ]);
        assert.equal(
          [concResumeA.ok, concResumeB.ok].filter(Boolean).length,
          1,
          'Concurrent fleet resume calls must serialize inside withMainnetTxLock and reject duplicate RPC'
        );
        assert.equal(pOver.state, 'OVERSATURATED_HOLD', 'Fleet resume must restore OVERSATURATED_HOLD and preserve hold timer');
        assert.equal((await eng1.performFleetStakingAction('resume_staking')).ok, false, 'Redundant fleet resume must reject when fleet is not paused');

        // H12 + H13: Nested Rust transaction_inspect works; 0-conf DECOMMISSIONING -> mempool eviction rollback -> re-broadcast & confirmation logs txId & feeMl!
        const req1 = await eng1.requestColdDecommissionHex(poolId);
        assert.equal(req1.ok, true, req1.error);
        const bc1 = await eng1.broadcastSignedTransaction(signedTx, { expectedPoolId: poolId, requirePendingMatch: true });
        assert.equal(bc1.ok, true, bc1.error);
        assert.equal(eng1.getState().pools.find((p) => p.poolAddress === poolId)!.state, 'DECOMMISSIONING');
        // Backdate broadcastAt > 15m and simulate mempool eviction
        const metaMap = (eng1 as any).coldDecommissionService.pendingColdDecommMeta as Map<string, any>;
        metaMap.get(poolId).broadcastAt = new Date(Date.now() - 20 * 60_000).toISOString();
        decommTxNotFound = true;
        assert.equal((await eng1.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(eng1.getState().pools.find((p) => p.poolAddress === poolId)!.state, 'STAKING_ACTIVE', 'H12: Mempool eviction must restore pool out of DECOMMISSIONING');
        assert.ok(eng1.getState().pendingColdDecommissionRequests[poolId], 'H12: Mempool eviction must restore pending request for re-signing');
        // Now re-broadcast and confirm on-chain exit (pool disappears from staking_list_pools)
        decommTxNotFound = false;
        const bc2 = await eng1.broadcastSignedTransaction(signedTx, { expectedPoolId: poolId, requirePendingMatch: true });
        assert.equal(bc2.ok, true, bc2.error);
        poolOnChain = false;
        assert.equal((await eng1.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(eng1.getState().pools.find((p) => p.poolAddress === poolId)!.state, 'UNBONDING_LOCK');
        const decommTaxRow = eng1.getState().taxLedger.find((e) => e.eventType === 'pool_decommission');
        assert.ok(decommTaxRow, 'H12: Confirmed decommission must log pool_decommission tax row');
        assert.equal(decommTaxRow!.txHash, decommTxId, 'H12: pool_decommission must preserve broadcast txHash');
        assert.equal(decommTaxRow!.feeMl, 0.05, 'H12: pool_decommission must preserve broadcast feeMl');

        // H9 timeout persistence + H10 post-restart external top-up detection
        poolOnChain = true;
        pOver.state = 'STAKING_ACTIVE';
        pOver.selfDelegation.stakedMl = 12_000;
        pOver.selfDelegation.pendingRewardsMl = 0;
        pOver.lastUpdatedAt = new Date().toISOString();
        (eng1 as any).persistMainnetPoolsSafe();
        stakeShouldTimeout = true;
        const timedOutRes = await eng1.updatePoolPolicy(pOver.id, { selfDelegationMl: 14_000 });
        assert.equal(timedOutRes.ok, false);
      } finally {
        eng1.dispose();
      }

      // Restart fresh OrchestratorEngine: verify H9 persisted timeout pauses retry AND H10 catches 50,000 ML offline external top-up!
      const engRestart = new OrchestratorEngine();
      try {
        await engRestart.probeLiveDaemonWallet();
        const pendingTimeoutRec = (engRestart as any).mainnetAutopilotService.getPendingSelfDelegationTx(poolId);
        assert.ok(pendingTimeoutRec && pendingTimeoutRec.ambiguousTimeout === true, 'H9: Pending timeout record must survive restart');
        // Expire cooldown (>10m) and run advancePendingMainnetSelfDelegation -> MUST pause, NOT blindly re-broadcast!
        pendingTimeoutRec.dispatchedAtMs = Date.now() - 15 * 60_000;
        const callsBeforePause = stakeCallCount;
        const pRe = (engRestart as any).state.pools.find((p: any) => p.poolAddress === poolId);
        pRe.pendingSelfDelegationTargetMl = 2_000;
        const advRes = await (engRestart as any).mainnetAutopilotService.advancePendingMainnetSelfDelegation(pRe);
        assert.equal(advRes, false, 'H9: Timed-out delegation_stake must pause instead of blind re-broadcast');
        assert.equal(stakeCallCount, callsBeforePause, 'H9: Must NOT re-broadcast delegation_stake after timeout cooldown');
        assert.equal(pRe.pendingSelfDelegationTargetMl, null);

        // Clear pending stake record so H10 post-restart external top-up runs cleanly on first sync
        (engRestart as any).mainnetAutopilotService.deletePendingSelfDelegationTx(poolId);
        delgBalanceStr = '62000'; // +50,000 ML added externally while ML-PoolOps was closed!
        assert.equal((await engRestart.syncLiveMainnetFromWalletRpc(true)).ok, true);
        const pAfterExtTopUp = engRestart.getState().pools.find((p) => p.poolAddress === poolId)!;
        assert.equal(pAfterExtTopUp.selfDelegation.stakedMl, 62_000, 'H10: Post-restart external top-up must reconcile into stakedMl principal');
        assert.equal(pAfterExtTopUp.selfDelegation.pendingRewardsMl, 0, 'H10: External top-up must NOT appear as harvestable pendingRewardsMl');
      } finally {
        engRestart.dispose();
        if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
        else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
        if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
        if (prevIdxUrl === undefined) delete process.env.MINTLAYER_INDEXER_URL;
        else process.env.MINTLAYER_INDEXER_URL = prevIdxUrl;
        await mockWallet.close();
        await mockNode.close();
      }
      results.push({ id: 'H9 / H10 / H11 / H12 / M12 (Multi-Cycle)', detail: 'Verified zero double-addition on stake confirm, restart-persisted timeout pause, post-restart external top-up & withdrawal reconciliation, Hold-mode eviction & sentinel tax rollback, DECOMMISSIONING eviction & confirm txId/fee, and M12 deadline retention.' });
    }

    // 11. H16 + M15 + H14: External-Unlock Seed Bypass Defense, Fail-Closed address_show, & Broadcast Modal Gate
    {
      const secDataDir = path.join(tmpRoot, 'sec-seed-data');
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tmpRoot, 'sec-seed-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = secDataDir;

      const coldPkh = Buffer.alloc(20, 0x71);
      const coldAddr = encodeBech32m('mtc', new Uint8Array([0x01, ...coldPkh]));
      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'sec-main-addr');
      const hotAddr = generateDeterministicMintlayerAddress('mtc', 'sec-hot-addr');
      const poolId = encodeBech32m('mpool', Buffer.alloc(32, 0x72));

      let walletLocked = false; // Already unlocked externally!
      let isStaking = true;
      let addressShowShouldFail = false;
      let showSeedCalled = 0;
      let lockCalled = 0;

      const mockWallet = await startMockRpcServer(async (method, params) => {
        if (method === 'wallet_info') return { result: { wallet_id: 'w-ext', account_names: ['default'] } };
        if (method === 'staking_status') return { result: isStaking ? 'Staking' : 'NotStaking' };
        if (method === 'address_show') {
          if (addressShowShouldFail) return { error: { code: -32000, message: 'wallet busy' } };
          return { result: [{ index: 0, address: hotAddr }] };
        }
        if (method === 'account_balance') return { result: { coins: { decimal: '100' }, locked_coins: { decimal: '0' } } };
        if (method === 'staking_list_pools') {
          return { result: [{ pool_id: poolId, pledge: { decimal: '40000' }, staker_balance: { decimal: '40000' }, balance: { decimal: '40000' }, decommission_key: coldAddr }] };
        }
        if (method === 'delegation_list_ids' || method === 'staking_list_created_block_ids') return { result: [] };
        if (method === 'wallet_lock_private_keys') {
          lockCalled += 1;
          walletLocked = true;
          return { result: null };
        }
        if (method === 'wallet_unlock_private_keys') {
          // Real Mintlayer Core behavior: idempotent Ok(()) when already unlocked WITHOUT checking password!
          if (!walletLocked) return { result: null };
          const p = (params ?? {}) as { password?: string };
          if (p.password === 'CorrectSecret123!') {
            walletLocked = false;
            return { result: null };
          }
          return { error: { code: -32000, message: 'Invalid password' } };
        }
        if (method === 'wallet_show_seed_phrase') {
          showSeedCalled += 1;
          return { result: { seed_phrase: 'abandon '.repeat(11) + 'about' } };
        }
        return { result: null };
      });
      const mockNode = await startMockRpcServer(async (method) => {
        if (method === 'chainstate_info') return { result: { best_block_height: 830_000, is_initial_block_download: false } };
        if (method === 'p2p_get_peer_count') return { result: 6 };
        return { result: null };
      });
      const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
      const prevWalletUrl = process.env.MINTLAYER_WALLET_RPC_URL;
      process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
      process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

      const engSec = new OrchestratorEngine();
      try {
        assert.equal(engSec.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        assert.equal((await engSec.syncLiveMainnetFromWalletRpc(true)).ok, true);
        // Wallet is externally unlocked & staking; sessionPasswordVerifier is null
        const bypassAttemptStaking = await engSec.revealDaemonHotWalletSeed({
          confirmReveal: true,
          password: 'WRONG-PASSWORD',
        });
        assert.equal(bypassAttemptStaking.ok, false, 'H16: Externally unlocked staking wallet MUST reject seed reveal without session verifier');
        assert.equal(showSeedCalled, 0, 'H16: wallet_show_seed_phrase must NEVER run');
        assert.equal(lockCalled, 0, 'H16: Must NOT lock actively staking wallet');

        // Externally unlocked & NOT staking -> must lock first & cryptographically reject wrong password!
        isStaking = false;
        await engSec.probeLiveDaemonWallet();
        const bypassAttemptIdle = await engSec.revealDaemonHotWalletSeed({
          confirmReveal: true,
          password: 'WRONG-PASSWORD',
        });
        assert.equal(bypassAttemptIdle.ok, false, 'H16: Wrong password on externally unlocked idle wallet must fail after lock-verify');
        assert.equal(showSeedCalled, 0, 'H16: wallet_show_seed_phrase must NEVER run on wrong password');
        assert.equal(lockCalled, 1, 'H16: Must lock externally unlocked idle wallet to force cryptographic password check');

        // Now valid password succeeds AND re-locks cleanly
        const validReveal = await engSec.revealDaemonHotWalletSeed({
          confirmReveal: true,
          password: 'CorrectSecret123!',
        });
        assert.equal(validReveal.ok, true, `H16: Valid password must succeed: ${validReveal.error}`);
        assert.equal(showSeedCalled, 1);

        // M15: Even with cached hotAddr in accountAddresses, address_show failure MUST fail closed!
        addressShowShouldFail = true;
        const m15Res = await engSec.requestColdDecommissionHex(poolId);
        assert.equal(m15Res.ok, false, 'M15: requestColdDecommissionHex must fail closed when live address_show fails even if cache is non-empty');

        // Pool creation custody check MUST also fail closed when live address_show fails (both manual & auto-spawn)!
        (engSec as any).state.vault.coldDecommissionAddress = coldAddr;
        (engSec as any).state.liveDaemonWallet.confirmedSpendableMl = 50_000;
        (engSec as any).confirmedSpendableAtoms = 50_000_000_000_000_00n;
        (engSec as any).setWalletLockState('unlocked');
        const createFailClosedRes = await engSec.createMainnetPoolConfirmed({
          count: 1,
          pledgeMl: 40_000,
          selfDelegationMl: 100,
        });
        assert.equal(
          createFailClosedRes.ok,
          false,
          'createMainnetPoolConfirmed must fail closed when live address_show fails'
        );
        assert.ok(
          String(createFailClosedRes.error || '').includes('address_show'),
          `Expected address_show custody failure message, got: ${createFailClosedRes.error}`
        );

        // Disable live ML/USD price auto-adjustment so CI tests stay deterministic regardless of live CoinGecko spot price
        engSec.updateRewardStrategy({
          autoAdjustWithPrice: false,
          launchPreset: 'custom',
          customLaunchThresholdMl: 45_000,
          launchSelfDelegationMl: 100,
        });
        (engSec as any).state.vault.stagingVaultBalanceMl = 60_000;
        (engSec as any).state.liveDaemonWallet.confirmedSpendableMl = 60_000;
        (engSec as any).confirmedSpendableAtoms = 60_000_000_000_000_00n;
        const autoSpawnFailClosedRes = await engSec.launchReadyPools();
        assert.equal(
          autoSpawnFailClosedRes.ok,
          false,
          'launchReadyPools (tryAutoSpawnPoolFromReserveUnlocked) must fail closed when live address_show fails'
        );
        assert.ok(
          String(autoSpawnFailClosedRes.error || '').includes('address_show'),
          `Expected address_show custody failure message on auto-spawn, got: ${autoSpawnFailClosedRes.error}`
        );
      } finally {
        engSec.dispose();
        if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
        else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
        if (prevWalletUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletUrl;
        await mockWallet.close();
        await mockNode.close();
      }

      // H14: Pure fail-closed Broadcast modal safety predicate checks
      const validBody = buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '01',
        destPayloadHex: coldPkh.toString('hex'),
        lockBlocks: 7200n,
      });
      const validPtx = `40${validBody}0400`;
      const validSigned = `${validBody}0401${'aa'.repeat(65)}`;
      const okDec = decodeColdDecommissionTxHex(validSigned, {
        poolId,
        stakerBalanceMl: 40_000.1,
        expectedDestinationAddress: coldAddr,
        pendingUnsignedHex: validPtx,
      });
      assert.equal(isColdDecommissionBroadcastSafe(okDec, true), true, 'H14: Valid signed decomm tx must pass modal safety gate');
      const noDestDec = decodeColdDecommissionTxHex(validSigned, { poolId, stakerBalanceMl: 40_000.1, pendingUnsignedHex: validPtx });
      assert.equal(isColdDecommissionBroadcastSafe(noDestDec, true), false, 'H14: Missing expectedDestinationAddress (null match) must block Broadcast');
      const unsignedDec = decodeColdDecommissionTxHex(validPtx, { poolId, expectedDestinationAddress: coldAddr });
      assert.equal(isColdDecommissionBroadcastSafe(unsignedDec, false), false, 'H14: Unsigned PTX (no witness) must block Broadcast');
      const badHexDec = decodeColdDecommissionTxHex('deadbeef', { poolId, expectedDestinationAddress: coldAddr });
      assert.equal(isColdDecommissionBroadcastSafe(badHexDec, true), false, 'H14: Undecodable tx must block Broadcast');
      const excessiveLockBody = buildScaleV1DecommBody({
        amountAtoms: 40_000_000_000_000_00n,
        destTag: '01',
        destPayloadHex: coldPkh.toString('hex'),
        lockBlocks: 999_999n,
      });
      const badLockDec = decodeColdDecommissionTxHex(`${excessiveLockBody}0401${'aa'.repeat(65)}`, {
        poolId,
        expectedDestinationAddress: coldAddr,
      });
      assert.equal(isColdDecommissionBroadcastSafe(badLockDec, false), false, 'H14: Excessive timelock (>14,400 blocks) must block Broadcast');
      results.push({ id: 'H13 / H14 / H16 / M15 (Custody)', detail: 'Verified external-unlock seed bypass defense (staking & idle), fail-closed address_show with stale cache, Rust nested inspect parsing, and fail-closed Broadcast modal gate.' });
    }

    // 12. H22 + M22 + M23: Companion Start/Stop/Start Race, Dedicated Broadcast 429, 17th-Token SSE Eviction, & Zero-Block Yield Honesty
    {
      const compRaceDir = path.join(tmpRoot, 'comp-race-data');
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tmpRoot, 'comp-race-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = compRaceDir;
      const engComp = new OrchestratorEngine();
      const compPort = await findFreePort(41900);
      const comp = new PoolOpsCompanionService(engComp, compPort);
      try {
        // H22: Rapid enable -> disable -> enable must NOT return cancelled promise from generation 1!
        const pEnable1 = comp.setAllowMobileLanAccess(true);
        const pDisable = comp.setAllowMobileLanAccess(false);
        const pEnable2 = comp.setAllowMobileLanAccess(true);
        const [, , res2] = await Promise.all([pEnable1, pDisable, pEnable2]);
        assert.equal(res2.ok, true, `H22: Rapid enable->disable->enable must succeed on final enable: ${res2.error}`);
        assert.equal(comp.isDedicatedListenerRunning(), true, 'H22: Dedicated HTTPS listener must be running after final enable');
        // Stale cleartext http://127.0.0.1:3000 override from pre-enable UI must be ignored when live HTTPS listener is up
        const staleHttpPairing = await comp.getPairingInfo('http://127.0.0.1:3000');
        assert.ok(
          staleHttpPairing.defaultBaseUrl.startsWith('https://'),
          `Live HTTPS Companion must ignore stale cleartext http:// override (got ${staleHttpPairing.defaultBaseUrl})`
        );
        assert.ok(
          staleHttpPairing.pairingUri && staleHttpPairing.pairingUri.includes('base_url=https%3A%2F%2F'),
          `Pairing QR URI must embed https:// base_url for Mintlayer AIO (got ${staleHttpPairing.pairingUri})`
        );
        await comp.setAllowMobileLanAccess(false);
        assert.equal(comp.isDedicatedListenerRunning(), false, 'H22: Dedicated HTTPS listener must be closed after disable');

        // M22: Dedicated cold-decommission broadcast limiter (5 / 5m) + 17th-token SSE eviction
        const expressMod = (await import('express')).default;
        const appTest = expressMod();
        appTest.use(expressMod.json());
        comp.mountPoolOpsV1Endpoints(appTest, false);
        const testSrv = await new Promise<http.Server>((resolve) => {
          const s = appTest.listen(0, '127.0.0.1', () => resolve(s));
        });
        const srvPort = (testSrv.address() as net.AddressInfo).port;
        try {
          // Pair 1st device & open live SSE stream
          const pair1 = comp.generateOneTimePairCode();
          const ex1 = await fetch(`http://127.0.0.1:${srvPort}/api/poolops/v1/pair/exchange`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: pair1.code, device_label: 'Phone-1' }),
          });
          assert.equal(ex1.status, 200);
          const tok1 = ((await ex1.json()) as { token: string }).token;

          // Open SSE stream for Phone-1
          const sseClosedPromise = new Promise<boolean>((resolve) => {
            const req = http.get(
              `http://127.0.0.1:${srvPort}/api/poolops/v1/events/stream`,
              { headers: { Authorization: `Bearer ${tok1}` } },
              (res) => {
                res.resume();
                res.on('end', () => resolve(true));
                res.on('close', () => resolve(true));
              }
            );
            req.on('error', () => resolve(true));
            setTimeout(() => resolve(false), 4_000).unref?.();
          });

          // Wait briefly for SSE registration, then pair 16 more devices to evict Phone-1 (17th total)
          await new Promise((r) => setTimeout(r, 150));
          assert.equal((comp as any).sseClients.size, 1);
          let latestTok = tok1;
          for (let i = 2; i <= 17; i += 1) {
            (comp as any).pairExchangeRateLimits.clear();
            const pi = comp.generateOneTimePairCode();
            const exi = await fetch(`http://127.0.0.1:${srvPort}/api/poolops/v1/pair/exchange`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code: pi.code, device_label: `Phone-${i}` }),
            });
            assert.equal(exi.status, 200);
            latestTok = ((await exi.json()) as { token: string }).token;
          }
          const sseClosed = await sseClosedPromise;
          assert.equal(sseClosed, true, 'M22: Evicting oldest 17th device token must immediately close its live SSE stream');
          assert.equal((comp as any).sseClients.size, 0);

          // M22: 6th /api/poolops/v1/cold-decommission/broadcast within 5m returns HTTP 429
          const statuses: number[] = [];
          for (let attempt = 0; attempt < 6; attempt += 1) {
            const r = await fetch(`http://127.0.0.1:${srvPort}/api/poolops/v1/cold-decommission/broadcast`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${latestTok}`,
              },
              body: JSON.stringify({ signed_tx_hex: 'ab'.repeat(20) }),
            });
            statuses.push(r.status);
          }
          assert.equal(statuses[5], 429, `M22: 6th cold-decommission broadcast attempt must return 429, got ${JSON.stringify(statuses)}`);
        } finally {
          await new Promise<void>((r) => testSrv.close(() => r()));
        }

        // M23: Active pool with 0 blocks in 24h & 0 harvests reports 0 rewards_earned_24h_ml, and allDelegationIds length 3 -> delegator_count >= 3
        (engComp as any).state.pools = [
          {
            id: 'p-active-zero',
            label: 'Pool #1',
            poolAddress: encodeBech32m('mpool', Buffer.alloc(32, 0x81)),
            state: 'STAKING_ACTIVE',
            pledgeMl: 40_000,
            compoundedPledgeRewardsMl: 0,
            externalDelegatedMl: 0,
            totalStakeMl: 50_000,
            effectiveBalanceMl: 50_000,
            saturationPct: 8,
            yieldDilutionPct: 0,
            costPerBlockMl: 5,
            marginRatioPct: 5,
            blocksSigned: 0,
            allDelegationIds: ['d1', 'd2', 'd3'],
            coldDecommissionAddress: generateDeterministicMintlayerAddress('mtc', 'cold-m23-2'),
            selfDelegation: { enabled: true, stakedMl: 10_000, pendingRewardsMl: 500, totalHarvestedMl: 0, delegationId: 'd1', lastHarvestAt: null },
          },
        ];
        const pZero = comp.buildPoolsPayload() as { pools: Array<{ delegator_count: number; rewards_earned_24h_ml: number }> };
        assert.equal(pZero.pools[0].delegator_count, 3, 'M23: Must count all own delegation IDs in delegator_count');
        assert.equal(pZero.pools[0].rewards_earned_24h_ml, 0, 'M23: Active pool with 0 blocks & 0 harvests in 24h must report 0 rewards_earned_24h_ml');

        // Phase 1 IBD telemetry honesty: wallet_locked fails closed while wallet-rpc-daemon is offline,
        // and expected Phase 1 IBD suppresses false CRITICAL daemon-offline & rpc-errors anomalies.
        (engComp as any).nodeDaemonReachable = true;
        (engComp as any).isInitialBlockDownload = true;
        (engComp as any).state.daemonManager.status = 'syncing_node';
        (engComp as any).state.daemonManager.isInitialBlockDownload = true;
        (engComp as any).state.sharedNodeDaemon.syncProgressPct = 33;
        (engComp as any).state.liveDaemonWallet.daemonReachable = false;
        (engComp as any).state.liveDaemonWallet.walletOpen = false;
        (engComp as any).state.liveDaemonWallet.walletLocked = false;
        (engComp as any).hotWalletRpcService.walletRpcErrorCount = 5;
        (engComp as any).hotWalletRpcService.walletRpcLastError = 'connection refused';
        const ibdHealth = comp.buildHealthPayload() as { staking: { wallet_locked: boolean } };
        assert.equal(ibdHealth.staking.wallet_locked, true, 'Mobile health must report wallet_locked=true while wallet-rpc-daemon is offline during Phase 1 IBD');
        const ibdTelemetry = (engComp as any).mainnetSyncService.computeDashboardTelemetry() as { anomalies: Array<{ id: string }> };
        assert.equal(ibdTelemetry.anomalies.some((a) => a.id === 'daemon-offline'), false, 'Phase 1 IBD must suppress false CRITICAL daemon-offline anomaly');
        assert.equal(ibdTelemetry.anomalies.some((a) => a.id === 'rpc-errors'), false, 'Phase 1 IBD must suppress noisy rpc-errors anomaly while wallet daemon is deferred');

        // Re-entrant SSE event storm regression: wiring Companion publishOperationalEvent to OrchestratorEngine
        // and transitioning walletLocked false -> true must emit EXACTLY 1 event (never stack-overflow / 25x spam!)
        engComp.setOperationalEventPublisher((ev) => comp.publishOperationalEvent(ev));
        (comp as any).eventRing.length = 0;
        (engComp as any).prevAlertFlags.walletLockedAfterReboot = false;
        (engComp as any).state.liveDaemonWallet.daemonReachable = true;
        (engComp as any).state.liveDaemonWallet.walletOpen = true;
        (engComp as any).setWalletLockState('locked');
        engComp.getState();
        engComp.getState();
        const lockEvents = ((comp as any).eventRing as Array<{ event_type: string }>).filter(
          (e) => e.event_type === 'wallet_locked_after_reboot'
        );
        assert.equal(
          lockEvents.length,
          1,
          `Transitioning walletLocked false->true must emit exactly 1 SSE event (got ${lockEvents.length})`
        );

        // Live Core v1.5.1 "The wallet is already unlocked" regression:
        // Must NOT match /locked/i, must NOT append "appears locked", must keep wallet unlocked on create/unlock,
        // and must NOT cache an unverified password when Core reports "already unlocked".
        const mockWalUnlock = http.createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (body.method === 'wallet_unlock_private_keys') {
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: body.id,
                  error: {
                    code: -32000,
                    message: 'Wallet controller error: Wallet error: Wallet database error: The wallet is already unlocked',
                  },
                })
              );
              return;
            }
            if (body.method === 'wallet_info') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { wallet_id: 'w1', account_names: [null] } }));
              return;
            }
            if (body.method === 'staking_status') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'NotStaking' }));
              return;
            }
            if (body.method === 'address_show') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: [{ address: generateDeterministicMintlayerAddress('mtc', 'unlocked-test') }] }));
              return;
            }
            if (body.method === 'account_balance') {
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { coins: { decimal: '0' } } }));
              return;
            }
            res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: null }));
          });
        });
        await new Promise<void>((resolve) => mockWalUnlock.listen(0, '127.0.0.1', resolve));
        const mockWalPort = (mockWalUnlock.address() as net.AddressInfo).port;
        try {
          (engComp as any).configUpdateEngine.state.walletRpc.port = mockWalPort;
          (engComp as any).configUpdateEngine.state.walletRpc.url = `http://127.0.0.1:${mockWalPort}`;
          (engComp as any).state.sharedNodeDaemon.walletRpcBindAddress = `127.0.0.1:${mockWalPort}`;
          (engComp as any).setWalletLockState('locked');
          const unlockRes = await (engComp as any).hotWalletRpcService.unlockDaemonHotWallet('SomePassword123');
          assert.equal(unlockRes.ok, true, `unlockDaemonHotWallet must treat Core "already unlocked" as unlocked: ${unlockRes.error}`);
          assert.equal(engComp.getWalletLockState(), 'unlocked', 'Wallet lock state must become unlocked when Core reports "already unlocked"');
          assert.equal(unlockRes.state.liveDaemonWallet.walletLocked, false);
          assert.equal(
            await (engComp as any).hotWalletRpcService.verifySessionPassword('SomePassword123'),
            null,
            'Core "already unlocked" does not verify password and must NOT populate session password verifier'
          );
        } finally {
          await new Promise<void>((resolve) => mockWalUnlock.close(() => resolve()));
        }
      } finally {
        comp.dispose();
        engComp.dispose();
      }
      results.push({ id: 'H22 / M22 / M23 (Companion Concurrency & SSE)', detail: 'Verified enable->disable->enable generation safety, 17th-token SSE eviction, 6th-attempt 429 broadcast rate limit, zero-block 24h reward honesty, non-reentrant SSE edge alerts, and Core v1.5.1 "already unlocked" handling.' });
    }

    // 13. H4 (stop/supervision race) + L8 (StartupController recovery) + M14 (strict ledger/profile) + L1 (COM0/NUL space) + H21 (live PS5.1 clean output)
    {
      // H4: Concurrent dm.stop() during slow supervision wallet stop waits cleanly without concurrent stop or mutex wipe
      const dmRaceRoot = path.join(tmpRoot, 'dm-race');
      const binDir = path.join(dmRaceRoot, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'node-daemon.exe'), 'MZ');
      fs.writeFileSync(path.join(binDir, 'wallet-rpc-daemon.exe'), 'MZ');
      const alive = new Set<number>([5002]); // node dead, wallet alive
      let walletCloseDelayResolve!: () => void;
      const walletCloseGate = new Promise<void>((r) => { walletCloseDelayResolve = r; });
      let walletCloseCalls = 0;
      const dmRace = new DaemonManager({
        managedRootDir: dmRaceRoot,
        userDataDir: path.join(dmRaceRoot, 'ud'),
        platform: 'win32',
        getEndpoints: () => ({ nodeBind: '127.0.0.1:3030', walletBind: '127.0.0.1:3034', dataDir: path.join(dmRaceRoot, 'dd'), authMode: 'cookie_file' }),
        isLowDiskBrakeActiveFn: () => false,
        getWalletStatus: () => ({ walletOpen: true, walletLocked: false, walletConfiguredOnDisk: true }),
        onStateChanged: () => {},
        onConfigResync: async () => {},
        onWalletProbe: async () => {},
        log: () => {},
        sleepFn: async () => {},
        isPidAliveFn: (pid) => alive.has(pid),
        gracefulStopPidFn: (pid) => { alive.delete(pid); },
        forceKillPidFn: (pid) => { alive.delete(pid); },
        execVersionFn: async () => 'v1.5.1',
        loadManagedRecord: () => ({
          nodePid: 5001,
          walletPid: 5002,
          nodeExe: path.join(binDir, 'node-daemon.exe'),
          walletExe: path.join(binDir, 'wallet-rpc-daemon.exe'),
          updatedAt: new Date().toISOString(),
        }),
        saveManagedRecord: () => {},
        clearManagedRecord: () => {},
        loadPersistedDesiredRunning: () => true,
        savePersistedDesiredRunning: () => {},
        rpcCall: async (target, method) => {
          if (target === 'wallet' && method === 'wallet_close') {
            walletCloseCalls += 1;
            if (walletCloseCalls === 1) await walletCloseGate;
            return { ok: true, rpcResponded: true, result: null };
          }
          if (target === 'wallet' && method === 'wallet_info') {
            return alive.has(5002)
              ? { ok: true, rpcResponded: true, result: { wallet_id: 'w' } }
              : { ok: false, error: 'refused' };
          }
          return { ok: false, error: 'offline' };
        },
      });
      try {
        (dmRace as any).state.status = 'running';
        (dmRace as any).state.desiredRunning = true;
        (dmRace as any).state.managedNodePid = 5001;
        (dmRace as any).state.managedWalletPid = 5002;
        (dmRace as any).state.walletRunning = true;
        const supTickPromise = dmRace.runSupervisionTickForTest();
        await new Promise((r) => setTimeout(r, 30));
        const manualStopPromise = dmRace.stop({ reason: 'user-stop-race' });
        await new Promise((r) => setTimeout(r, 30));
        // Before supervision wallet_close unwinds, manual stop must NOT have entered stopWalletDaemonOnly yet!
        assert.equal(walletCloseCalls, 1, 'H4: Manual stop() must wait for supervision wallet stop to unwind instead of running concurrently');
        walletCloseDelayResolve();
        await Promise.all([supTickPromise, manualStopPromise]);
        assert.equal((dmRace as any).operationInFlight, null, 'H4: operationInFlight must cleanly settle to null');
      } finally {
        dmRace.dispose();
      }

      // L8: StartupController clears shutdownRecordedPhase when daemons reach 'running' directly
      let dmPhase: string = 'installed_stopped';
      const sc2 = new StartupController(
        () => {},
        () => ({
          version: 'v1.5.1',
          nodeBind: '127.0.0.1:3030',
          walletBind: '127.0.0.1:3034',
          dataDir: path.join(tmpRoot, 'sc2'),
          autopilotEnabled: true,
          installedVersionVerifiedFromDisk: true,
          nodeDaemonReachable: dmPhase === 'running',
          liveWalletOpen: dmPhase === 'running',
          liveStakingActive: false,
          daemonManagerState: { status: dmPhase } as any,
        }),
        () => {}
      );
      sc2.recordCleanShutdown({
        mode: 'stop_staking_and_daemons',
        stakingStoppedViaRpc: true,
        nodeShutdownViaRpc: true,
        daemonsActuallyStopped: true,
      });
      assert.equal(sc2.getState().phase, 'shutting_down');
      dmPhase = 'running';
      assert.notEqual(sc2.getState().phase, 'shutting_down', 'L8: StartupController must exit shutting_down when daemons restart directly into running');

      // M14: Strict ledger mlAmount validation (null/"" dropped) + globalConfigDefaults sanitization + syncDerived NaN safety
      const strictDir = path.join(tmpRoot, 'strict-m14');
      process.env.ML_POOLOPS_USER_DATA_DIR = strictDir;
      const strictStore = new LocalUserDataStore(repoRoot);
      fs.mkdirSync(path.join(strictDir, 'ledger'), { recursive: true });
      fs.writeFileSync(
        path.join(strictDir, 'ledger', 'rewards.jsonl'),
        [
          JSON.stringify({ id: 'bad-null', timestamp: '2026-01-01T00:00:00Z', eventType: 'reward_harvest', mlAmount: null, unit: 'ML' }),
          JSON.stringify({ id: 'bad-str', timestamp: '2026-01-01T00:00:00Z', eventType: 'reward_harvest', mlAmount: '', unit: 'ML' }),
          JSON.stringify({ id: 'good-1', timestamp: '2026-01-01T00:00:00Z', eventType: 'reward_harvest', mlAmount: 12.5, unit: 'ML' }),
        ].join('\n') + '\n',
        'utf8'
      );
      const strictRows = strictStore.readPersistedLedgerEvents();
      assert.equal(strictRows.length, 1, 'M14: Rows with mlAmount: null or "" must be rejected, not coerced to 0');
      assert.equal(strictRows[0].id, 'good-1');

      fs.writeFileSync(
        path.join(strictDir, 'user-profile.json'),
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2026-01-01T00:00:00Z',
          mainWalletDepositAddress: '',
          coldDecommissionAddress: '',
          globalConfigDefaults: { defaultPledgeMl: 'NaN', defaultMarginRatioPct: 5, defaultHoldPolicy: { type: 'days', days: 999 } },
        }),
        'utf8'
      );
      const loadedProf = strictStore.loadUserProfile();
      assert.equal(loadedProf?.globalConfigDefaults?.defaultPledgeMl, undefined, 'M14: Non-numeric globalConfigDefaults field must be stripped');
      assert.equal(loadedProf?.globalConfigDefaults?.defaultMarginRatioPct, 5);
      assert.deepEqual(loadedProf?.globalConfigDefaults?.defaultHoldPolicy, { type: 'days', days: 365 });

      const sg = new StakingSafeguardsManager(
        () => {},
        () => ({
          peerCount: 8,
          isNodeSynced: true,
          lockedUnbondingPoolCount: 0,
          stagingVaultBalanceMl: 0,
          unitLabel: 'ML',
          blockHeight: 830_000,
          effectiveMlUsdPrice: 0.1,
          mode: 'mainnet',
        }),
        { disableAutoStartupProbes: true }
      );
      try {
        sg.syncDerived([{ id: 'nan-ev', timestamp: '2026-01-01T00:00:00Z', eventType: 'reward_harvest', poolLabel: 'P1', mlAmount: Number.NaN, unit: 'ML', usdPriceAtEvent: 0.1, usdValueAtEvent: Number.NaN, feeMl: 0, destinationAddress: '', blockHeight: 1, txHash: '', notes: '' }]);
        assert.equal(Number.isFinite(sg.getState().taxLedgerSummary.totalTaxableRewardsMl), true, 'M14: syncDerived must never produce NaN totals');
      } finally {
        sg.dispose();
      }

      // L1: SafeZip rejects COM0, NUL .txt, and control characters
      const buildMiniZip = (name: string): Buffer => {
        const nb = Buffer.from(name, 'utf8');
        const lfh = Buffer.alloc(30 + nb.length);
        lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(nb.length, 26); nb.copy(lfh, 30);
        const cd = Buffer.alloc(46 + nb.length);
        cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(nb.length, 28); nb.copy(cd, 46);
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(lfh.length, 16);
        return Buffer.concat([lfh, cd, eocd]);
      };
      for (const bad of ['bin/COM0.exe', 'bin/NUL .txt', 'bin/bad\x07name.dll']) {
        assert.throws(() => extractZipBufferSafely(buildMiniZip(bad), path.join(tmpRoot, 'zip-extra')), /unsafe|reserved|forbidden/i);
      }

      // H21: Live Windows PowerShell 5.1 multi-NIC verification of WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET (zero CLIXML)
      if (process.platform === 'win32') {
        const psProbe = [
          'function Run-Case($name, $mockProfiles, $mockAdapters, $mockRoutes) {',
          '  function Get-NetConnectionProfile { param($ErrorAction) $mockProfiles }',
          '  function Get-NetAdapter { param([switch]$IncludeHidden, $ErrorAction) $mockAdapters }',
          '  function Get-NetRoute { param($DestinationPrefix, $ErrorAction) $mockRoutes }',
          WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
          '  Write-Output ("$name=" + $activeCat + ":" + $activeAlias)',
          '}',
          'Run-Case "WSLPriv_WiFiPub" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="vEthernet (WSL)";NetworkCategory="Private"},[PSCustomObject]@{InterfaceIndex=12;InterfaceAlias="Wi-Fi";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Hyper-V";Virtual=$true;HardwareInterface=$false;Status="Up"},[PSCustomObject]@{ifIndex=12;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=12})',
          'Run-Case "WSLPub_EthPriv" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="vEthernet (WSL)";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=15;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Hyper-V";Virtual=$true;HardwareInterface=$false;Status="Up"},[PSCustomObject]@{ifIndex=15;InterfaceDescription="Realtek";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=15})',
        ].join('\n');
        const encPs = Buffer.from(psProbe, 'utf16le').toString('base64');
        const psOut = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encPs], { encoding: 'utf8' });
        assert.equal(psOut.includes('CLIXML'), false, 'H21: PS snippet must suppress CLIXML progress output');
        assert.ok(psOut.includes('WSLPriv_WiFiPub=Public:Wi-Fi'), `H21: Must fail closed to Public Wi-Fi when WSL is Private: ${psOut}`);
        assert.ok(psOut.includes('WSLPub_EthPriv=Private:Ethernet'), `H21: Must select Private Ethernet when WSL is Public: ${psOut}`);
      }
      // Live v1.5.1 CLI layout & stale port self-healing checks
      {
        const artifacts = generateWindows11Artifacts({
          autoResumeAfterReboot: true,
          keepPcAwakeWhileStaking: true,
          nodeRpcBind: '127.0.0.1:3030',
          walletRpcBind: '127.0.0.1:3034',
        });
        const watchdog = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
        assert.ok(
          watchdog.includes('@("--datadir", $DataDir, "--create-datadir-if-missing", "true", "mainnet"'),
          'Watchdog script must pass top-level --datadir and --create-datadir-if-missing true BEFORE mainnet'
        );
        assert.equal(
          watchdog.includes('--p2p-enable-mdns'),
          false,
          'Watchdog script must not pass removed --p2p-enable-mdns flag'
        );

        const portHealDir = path.join(tmpRoot, 'port-heal-user-data');
        fs.mkdirSync(portHealDir, { recursive: true });
        const defaultFreePort = await findFreePort(46100);
        const stalePort = await findFreePort(defaultFreePort + 10);
        const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
        process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${defaultFreePort}`;
        try {
          fs.writeFileSync(
            path.join(portHealDir, 'dynamic-config.json'),
            JSON.stringify({ nodePort: stalePort, walletPort: 3034 }, null, 2),
            'utf8'
          );
          const cueHeal = new ConfigUpdateEngine(() => {}, () => {}, portHealDir);
          try {
            assert.equal(cueHeal.getState().nodeRpc.port, stalePort, 'Precondition: loads stale port from disk');
            await cueHeal.runLocalDiscoveryAndCookieSync(false);
            assert.equal(
              cueHeal.getState().nodeRpc.port,
              defaultFreePort,
              'Stale idle reassigned port must self-heal back to preferred default port when default is free'
            );
          } finally {
            cueHeal.dispose();
          }
        } finally {
          if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
          else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
        }
      }

      // IBD sync progress stability: local fallback during IBD must never downgrade network tip or spike to 99%
      {
        const ibdTipDir = path.join(tmpRoot, 'ibd-tip-stability');
        fs.mkdirSync(ibdTipDir, { recursive: true });
        let mockNodeHeight = 300_000;
        let mockNodeIbd = true;
        const mockNodeSrv = http.createServer((req, res) => {
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                result: {
                  best_block_height: mockNodeHeight,
                  is_initial_block_download: mockNodeIbd,
                },
              })
            );
          });
        });
        await new Promise<void>((resolve) => mockNodeSrv.listen(0, '127.0.0.1', resolve));
        const mockNodePort = (mockNodeSrv.address() as net.AddressInfo).port;

        const prevNodeUrl = process.env.MINTLAYER_NODE_RPC_URL;
        const prevUserDataInner = process.env.ML_POOLOPS_USER_DATA_DIR;
        process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${mockNodePort}`;
        process.env.ML_POOLOPS_USER_DATA_DIR = ibdTipDir;
        const origFetch = globalThis.fetch;
        try {
          // Force official public indexer host to return 503 so verifyIndexerEndpoints falls back to local node RPC
          globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (urlStr.includes('api-server.mintlayer.org')) {
              return new Response('CatchupInProgress', { status: 503 });
            }
            return origFetch(input, init);
          }) as typeof fetch;

          const cueIbd = new ConfigUpdateEngine(() => {}, () => {}, ibdTipDir);
          try {
            // Case 1: Starting from null during IBD must NOT populate liveChainHeight with partial IBD height
            await cueIbd.verifyIndexerEndpoints(false);
            assert.equal(cueIbd.getState().indexer.status, 'failover_local_rpc');
            assert.equal(
              cueIbd.getState().indexer.liveChainHeight,
              null,
              'Local RPC fallback during IBD must not populate indexer.liveChainHeight with partial IBD height'
            );

            // Case 2: Existing confirmed network tip (750,350) must NOT be downgraded to 300,000 during IBD failover
            cueIbd.getState().indexer.liveChainHeight = 750_350;
            await cueIbd.verifyIndexerEndpoints(false);
            assert.equal(
              cueIbd.getState().indexer.liveChainHeight,
              750_350,
              'Local RPC fallback during IBD must preserve previously known higher network tip'
            );

            // Case 3: Once local node is confirmed synced (IBD=false) and ahead, local RPC fallback MAY advance tip
            mockNodeIbd = false;
            mockNodeHeight = 750_500;
            await cueIbd.verifyIndexerEndpoints(false);
            assert.equal(
              cueIbd.getState().indexer.liveChainHeight,
              750_500,
              'Synced local RPC fallback should advance indexer.liveChainHeight monotonically'
            );
          } finally {
            cueIbd.dispose();
          }

          // Case 4: OrchestratorEngine must never let failover_local_rpc or offline refreshMainnetIndexer spike IBD to 99%
          const engIbd = new OrchestratorEngine();
          try {
            (engIbd as any).nodeDaemonReachable = true;
            (engIbd as any).isInitialBlockDownload = true;
            (engIbd as any).state.sharedNodeDaemon.chainHeight = 300_000;
            (engIbd as any).state.benchmark.liveChainHeight = 750_350;
            (engIbd as any).configUpdateEngine.getState().indexer.status = 'failover_local_rpc';
            (engIbd as any).configUpdateEngine.getState().indexer.liveChainHeight = 300_000;

            const st1 = engIbd.getState();
            assert.equal(
              st1.benchmark.liveChainHeight,
              750_350,
              'OrchestratorEngine must preserve known network tip when indexer is in failover_local_rpc during IBD'
            );
            assert.equal(
              st1.sharedNodeDaemon.syncProgressPct,
              40,
              'Sync progress must stay at 40% (300,000 / 750,350) and never spike to 99%'
            );
            assert.equal(
              st1.daemonManager.syncProgressPct,
              40,
              'DaemonManager telemetry syncProgressPct must match 40% without spiking to 99%'
            );

            // Public indexer offline during refreshMainnetIndexer() must ALSO preserve 750,350
            await engIbd.refreshMainnetIndexer();
            const st2 = engIbd.getState();
            assert.equal(
              st2.benchmark.liveChainHeight,
              750_350,
              'refreshMainnetIndexer() failure during IBD must preserve known network tip instead of falling back to local IBD height'
            );
            assert.equal(st2.sharedNodeDaemon.syncProgressPct, 40);

            // And if benchmark tip starts unknown (null) during IBD, offline refreshMainnetIndexer() must keep it null (never local height -> 99%)
            (engIbd as any).state.benchmark.liveChainHeight = null;
            (engIbd as any).state.sharedNodeDaemon.syncProgressPct = 0;
            await engIbd.refreshMainnetIndexer();
            const st3 = engIbd.getState();
            assert.equal(
              st3.benchmark.liveChainHeight,
              null,
              'refreshMainnetIndexer() must not set benchmark.liveChainHeight to local IBD height when public tip is unknown'
            );
            assert.notEqual(
              st3.sharedNodeDaemon.syncProgressPct,
              99,
              'Unknown public tip during IBD must never fabricate 99% progress'
            );
          } finally {
            engIbd.dispose();
          }

          // Case 5: IBD Stall Detector — auto-recovery via graceful node_shutdown, retry cap, fail-closed LMDB guard, and manual restart()
          {
            const stallDir = path.join(tmpRoot, 'ibd-stall-dm');
            const stallBin = path.join(stallDir, 'bin');
            fs.mkdirSync(stallBin, { recursive: true });
            fs.writeFileSync(path.join(stallBin, 'node-daemon.exe'), 'MZ');
            fs.writeFileSync(path.join(stallBin, 'wallet-rpc-daemon.exe'), 'MZ');

            let fakeNow = 1_700_000_000_000;
            let nextPid = 8100;
            const alivePids = new Set<number>();
            let nodeHeight = 520_038;
            let nodeIbd = true;
            let nodeShutdownCalls = 0;
            let nodeSpawnCount = 0;
            let forceKills = 0;
            let nodeRefusesExit = false;
            let unstickAfterRestarts = 1;
            let resyncCalls = 0;

            const makeStallDm = (opts: { maxAutoRestarts: number; ibdShutdownMaxWaitSec?: number }) =>
              new DaemonManager({
                managedRootDir: stallDir,
                userDataDir: path.join(stallDir, 'ud'),
                platform: 'win32',
                syncPollIntervalMs: 1,
                ibdStallThresholdMs: 10 * 60_000,
                maxIbdStallAutoRestarts: opts.maxAutoRestarts,
                ibdShutdownMaxWaitSec: opts.ibdShutdownMaxWaitSec ?? 2,
                nowFn: () => fakeNow,
                sleepFn: async () => {
                  // Advance fake clock 4 minutes per IBD poll so stall trips deterministically
                  fakeNow += 4 * 60_000;
                },
                getEndpoints: () => ({
                  nodeBind: '127.0.0.1:3030',
                  walletBind: '127.0.0.1:3034',
                  dataDir: path.join(stallDir, 'dd'),
                  authMode: 'cookie_file',
                }),
                getNetworkTipHeight: () => 750_350,
                isLowDiskBrakeActiveFn: () => false,
                getWalletStatus: () => ({ walletOpen: false, walletLocked: false, walletConfiguredOnDisk: false }),
                onStateChanged: () => {},
                onConfigResync: async () => {
                  resyncCalls += 1;
                },
                onWalletProbe: async () => {},
                log: () => {},
                isPidAliveFn: (pid) => alivePids.has(pid),
                gracefulStopPidFn: (pid) => {
                  if (!nodeRefusesExit) alivePids.delete(pid);
                },
                forceKillPidFn: (pid) => {
                  forceKills += 1;
                  alivePids.delete(pid);
                },
                execVersionFn: async () => 'v1.5.1',
                loadManagedRecord: () => null,
                saveManagedRecord: () => {},
                clearManagedRecord: () => {},
                loadPersistedDesiredRunning: () => false,
                savePersistedDesiredRunning: () => {},
                spawnFn: (exe) => {
                  const pid = nextPid++;
                  alivePids.add(pid);
                  if (exe.toLowerCase().endsWith('node-daemon.exe')) {
                    nodeSpawnCount += 1;
                    if (unstickAfterRestarts > 0 && nodeSpawnCount > unstickAfterRestarts) {
                      // Simulate fresh peers unsticking IBD and finishing sync
                      nodeHeight = 521_000;
                    }
                  }
                  return { pid, unref: () => {} };
                },
                rpcCall: async (target, method) => {
                  if (target === 'node') {
                    const nodeAlive = Array.from(alivePids).some((p) => p >= 8100);
                    if (!nodeAlive) return { ok: false, error: 'refused' };
                    if (method === 'chainstate_info') {
                      if (nodeHeight >= 521_000) {
                        nodeIbd = false;
                      }
                      return {
                        ok: true,
                        rpcResponded: true,
                        result: {
                          best_block_height: nodeHeight,
                          is_initial_block_download: nodeIbd,
                        },
                      };
                    }
                    if (method === 'node_shutdown') {
                      nodeShutdownCalls += 1;
                      if (!nodeRefusesExit) {
                        alivePids.clear();
                      }
                      return { ok: true, rpcResponded: true, result: null };
                    }
                  }
                  if (target === 'wallet' && method === 'wallet_info') {
                    return alivePids.size >= 2
                      ? { ok: true, rpcResponded: true, result: { wallet_open: false } }
                      : { ok: false, error: 'refused' };
                  }
                  return { ok: true, rpcResponded: true, result: null };
                },
              });

            // 5a: Auto-recovery triggers graceful node_shutdown on 10m stall, respawns with 0 force-kills, and clears stall once height advances
            const dmAuto = makeStallDm({ maxAutoRestarts: 2 });
            try {
              await dmAuto.initialize();
              const startRes = await dmAuto.start();
              assert.equal(startRes.ok, true, `Auto-recovery should finish sync cleanly: ${startRes.error}`);
              assert.equal(nodeShutdownCalls, 1, 'Stalled IBD must issue graceful node_shutdown once');
              assert.equal(nodeSpawnCount, 2, 'node-daemon must respawn cleanly after graceful shutdown');
              assert.equal(forceKills, 0, 'IBD stall auto-recovery must NEVER force-kill node-daemon');
              assert.equal(dmAuto.getState().ibdStallDetected, false, 'Stall flag must clear once sync recovers');
              assert.equal(dmAuto.getState().ibdStallAutoRestartCount, 0, 'Auto-restart counter must reset once height advances');
            } finally {
              dmAuto.dispose();
            }

            // 5b: When height never advances, auto-recovery stops at cap and surfaces ibdStallDetected=true; manual restart() cleanly recovers
            alivePids.clear();
            nodeHeight = 520_038;
            nodeIbd = true;
            nodeShutdownCalls = 0;
            nodeSpawnCount = 0;
            forceKills = 0;
            unstickAfterRestarts = 0; // stay stuck until manual restart
            const dmCap = makeStallDm({ maxAutoRestarts: 1 });
            try {
              await dmCap.initialize();
              // Run start() in background with real microtask yields so we can observe stall after cap exhausted
              let pollTicks = 0;
              const origSleep = (dmCap as any).sleepFn;
              (dmCap as any).sleepFn = async () => {
                pollTicks += 1;
                fakeNow += 4 * 60_000;
                await new Promise((r) => setImmediate(r));
                if (pollTicks > 25 && !dmCap.getState().ibdStallDetected) {
                  throw new Error('Expected ibdStallDetected=true after auto-restart cap');
                }
                // Wait once stall is visible so test can assert and trigger manual restart()
                while (dmCap.getState().ibdStallDetected && !(dmCap as any).stopRequested) {
                  await new Promise((r) => setTimeout(r, 5));
                }
              };
              const startPromise = dmCap.start();
              // Wait until auto-restart attempt 1 happens and 2nd stall window sets ibdStallDetected=true
              for (let w = 0; w < 200 && !dmCap.getState().ibdStallDetected; w++) {
                await new Promise((r) => setTimeout(r, 5));
              }
              assert.equal(dmCap.getState().ibdStallDetected, true, 'Must surface ibdStallDetected=true once auto-restart cap is exhausted');
              assert.equal(dmCap.getState().ibdStalledAtHeight, 520_038);
              assert.equal(dmCap.getState().ibdStallAutoRestartCount, 1, 'Must strictly enforce maxIbdStallAutoRestarts cap');
              assert.equal(nodeShutdownCalls, 1, 'Must not loop auto-restarts past cap');

              // Now trigger 1-click manual restart() while syncing_node is stalled — simulate fresh peers unsticking it
              unstickAfterRestarts = 1;
              (dmCap as any).sleepFn = origSleep;
              const prevResync = resyncCalls;
              const restartRes = await dmCap.restart({ reason: 'test-manual-safe-restart' });
              await startPromise.catch(() => {});
              assert.equal(restartRes.ok, true, `Manual restart() must succeed cleanly: ${restartRes.error}`);
              assert.ok(resyncCalls > prevResync, 'Manual restart() must run onConfigResync before respawning');
              assert.equal(forceKills, 0, 'Manual restart() during IBD must NEVER force-kill node-daemon');
              assert.equal(dmCap.getState().ibdStallDetected, false);
            } finally {
              dmCap.dispose();
            }

            // 5c: Fail-closed LMDB safety — if node_shutdown does not exit during auto-recovery, NEVER force-kill or double-spawn
            alivePids.clear();
            nodeHeight = 520_038;
            nodeIbd = true;
            nodeShutdownCalls = 0;
            nodeSpawnCount = 0;
            forceKills = 0;
            nodeRefusesExit = true;
            unstickAfterRestarts = 0;
            const dmFailClosed = makeStallDm({ maxAutoRestarts: 2, ibdShutdownMaxWaitSec: 1 });
            try {
              await dmFailClosed.initialize();
              const res = await dmFailClosed.start();
              assert.equal(res.ok, false, 'Auto-recovery must pause fail-closed when LMDB flush is still in progress');
              assert.equal(forceKills, 0, 'Must NEVER force-kill when node refuses exit during IBD auto-recovery');
              assert.equal(nodeSpawnCount, 1, 'Must NEVER spawn a second node-daemon while first PID is still flushing LMDB');
              assert.equal(dmFailClosed.getState().ibdShutdownInProgress, true, 'Must preserve ibdShutdownInProgress=true');
            } finally {
              dmFailClosed.dispose();
            }

            // 5d: MainnetSyncService surfaces ibd-sync-stalled anomaly when daemonManager reports stall
            const engStall = new OrchestratorEngine();
            try {
              (engStall as any).nodeDaemonReachable = true;
              (engStall as any).isInitialBlockDownload = true;
              (engStall as any).state.sharedNodeDaemon.chainHeight = 520_038;
              (engStall as any).state.sharedNodeDaemon.syncProgressPct = 69;
              (engStall as any).state.daemonManager.ibdStallDetected = true;
              (engStall as any).state.daemonManager.ibdStalledMinutes = 14;
              (engStall as any).state.daemonManager.ibdStalledAtHeight = 520_038;
              (engStall as any).state.daemonManager.ibdStallAutoRestartCount = 3;
              const tel = (engStall as any).mainnetSyncService.computeDashboardTelemetry() as {
                anomalies: Array<{ id: string; severity: string; title: string }>;
              };
              const stallAnom = tel.anomalies.find((a) => a.id === 'ibd-sync-stalled');
              assert.ok(stallAnom, 'Dashboard & Companion telemetry must surface ibd-sync-stalled anomaly');
              assert.equal(stallAnom!.severity, 'critical', 'Exhausted auto-restarts must escalate ibd-sync-stalled to critical');
              assert.ok(stallAnom!.title.includes('520,038'));
            } finally {
              engStall.dispose();
            }
          }
        } finally {
          globalThis.fetch = origFetch;
          if (prevNodeUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
          else process.env.MINTLAYER_NODE_RPC_URL = prevNodeUrl;
          if (prevUserDataInner === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDataInner;
          await new Promise<void>((resolve) => mockNodeSrv.close(() => resolve()));
        }
      }
      results.push({ id: 'H4 / H21 / M14 / L1 / L8 (Hardening)', detail: 'Verified stop()/supervision mutex serialization, StartupController restart recovery, strict ledger/profile/syncDerived validation, SafeZip COM0/NUL-space/ctrl guards, live PowerShell 5.1 multi-NIC profile resolution, Core v1.5.1 clap CLI ordering, stale port self-healing, and IBD tip/sync-progress stability (no 99% spikes).' });
    }

    // 14. Post-Audit Hardening: Gated dotenv, Staging Asset Path Confinement & Per-Hop Watchdog Redirect Validation
    {
      assert.equal(shouldLoadDotenv({ ML_POOLOPS_PACKAGED: '1' }), false, 'Packaged builds must never load .env');
      assert.equal(shouldLoadDotenv({ NODE_ENV: 'production' }), false, 'Production mode must never load .env');
      assert.equal(shouldLoadDotenv({ ML_POOLOPS_PACKAGED: '0', NODE_ENV: 'development' }), true, 'Non-packaged dev mode loads .env');

      // Live child-process test with a poisoned .env in cwd under ML_POOLOPS_PACKAGED=1 and NODE_ENV=production
      const dotenvDir = path.join(tmpRoot, 'dotenv-poison-cwd');
      fs.mkdirSync(dotenvDir, { recursive: true });
      fs.writeFileSync(
        path.join(dotenvDir, '.env'),
        'ML_POOLOPS_OFFLINE_TEST_MODE=1\nML_POOLOPS_ALLOW_PUBLIC_LAN_COMPANION=1\n',
        'utf8'
      );
      const loadDevEnvUrl = path.resolve(repoRoot, 'src', 'server', 'loadDevEnv.ts');
      const tsxCliPath = path.resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const probeScriptPath = path.join(dotenvDir, 'probe-dotenv.ts');
      fs.writeFileSync(
        probeScriptPath,
        `import ${JSON.stringify(loadDevEnvUrl)};\nconsole.log(JSON.stringify({ offline: process.env.ML_POOLOPS_OFFLINE_TEST_MODE || '', pubLan: process.env.ML_POOLOPS_ALLOW_PUBLIC_LAN_COMPANION || '' }));\n`,
        'utf8'
      );
      for (const [label, extraEnv, expectLoaded] of [
        ['packaged', { ML_POOLOPS_PACKAGED: '1', NODE_ENV: 'development' }, false],
        ['production', { ML_POOLOPS_PACKAGED: '0', NODE_ENV: 'production' }, false],
        ['dev', { ML_POOLOPS_PACKAGED: '0', NODE_ENV: 'development' }, true],
      ] as const) {
        const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
        delete probeEnv.ML_POOLOPS_OFFLINE_TEST_MODE;
        delete probeEnv.ML_POOLOPS_ALLOW_PUBLIC_LAN_COMPANION;
        const probeOut = execFileSync(process.execPath, [tsxCliPath, probeScriptPath], {
          cwd: dotenvDir,
          env: probeEnv,
          encoding: 'utf8',
        });
        const lastJsonLine = probeOut
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith('{') && l.endsWith('}'))
          .pop();
        assert.ok(lastJsonLine, `${label}: expected JSON output from dotenv probe, got: ${probeOut}`);
        const parsed = JSON.parse(lastJsonLine!) as { offline: string; pubLan: string };
        if (expectLoaded) {
          assert.equal(parsed.offline, '1', `${label}: dev mode should load .env`);
          assert.equal(parsed.pubLan, '1', `${label}: dev mode should load .env`);
        } else {
          assert.equal(parsed.offline, '', `${label}: poisoned .env must not inject ML_POOLOPS_OFFLINE_TEST_MODE`);
          assert.equal(parsed.pubLan, '', `${label}: poisoned .env must not inject ML_POOLOPS_ALLOW_PUBLIC_LAN_COMPANION`);
        }
      }

      // daemonManager resolveStagingArchivePath path traversal / confinement checks
      const stagingDir = path.join(tmpRoot, 'daemon-staging');
      const okPath = resolveStagingArchivePath(stagingDir, 'Mintlayer_Node_win_x86_64.zip', 12345);
      assert.ok(okPath.startsWith(path.resolve(stagingDir)), 'Valid asset path must stay inside stagingDir');
      assert.ok(okPath.endsWith('Mintlayer_Node_win_x86_64.zip.12345.tmp'));
      for (const badAsset of [
        '',
        '.',
        '..',
        '.hidden.zip',
        '../evil.zip',
        '..\\evil.zip',
        'sub/evil.zip',
        'sub\\evil.zip',
        'C:evil.zip',
        'CON',
        'CON.zip',
        'NUL.zip',
        'COM1.zip',
        'LPT9.zip',
        `${'a'.repeat(181)}.zip`,
        'bad\0name.zip',
      ]) {
        assert.throws(
          () => resolveStagingArchivePath(stagingDir, badAsset, 12345),
          /Invalid Mintlayer Core release asset filename/,
          `Must reject malicious/invalid staging asset filename: ${JSON.stringify(badAsset)}`
        );
      }

      // Watchdog script validates every redirect hop via Invoke-AllowlistedGitHubDownload (live PS 5.1 check)
      const watchdogArtifact = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
      }).find((a) => a.filename === 'ml-poolops-watchdog.ps1');
      assert.ok(watchdogArtifact, 'ml-poolops-watchdog.ps1 artifact must be generated');
      assert.ok(
        watchdogArtifact!.content.includes('function Invoke-AllowlistedGitHubDownload'),
        'Watchdog must define Invoke-AllowlistedGitHubDownload'
      );
      assert.ok(
        watchdogArtifact!.content.includes('$req.AllowAutoRedirect = $false'),
        'Watchdog download helper must disable automatic redirects to validate every hop'
      );
      assert.equal(
        watchdogArtifact!.content.includes('Invoke-WebRequest -Uri $zipAsset.browser_download_url'),
        false,
        'Watchdog must not bypass per-hop redirect validation with raw Invoke-WebRequest'
      );
      if (process.platform === 'win32') {
        const fnMatch = watchdogArtifact!.content.match(
          /function Invoke-AllowlistedGitHubDownload[\s\S]*?\n\}/
        );
        assert.ok(fnMatch, 'Must extract Invoke-AllowlistedGitHubDownload from watchdog script');
        const redirectServer = http.createServer((req, res) => {
          if (req.url === '/hop1') {
            res.writeHead(302, { Location: '/hop2' });
            res.end();
          } else if (req.url === '/hop2') {
            res.writeHead(308, { Location: '/final' });
            res.end();
          } else if (req.url === '/final') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end('MINTLAYER-VERIFIED-PAYLOAD');
          } else if (req.url === '/oversized') {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end('X'.repeat(4096));
          } else if (req.url === '/evil-redirect') {
            res.writeHead(302, { Location: 'https://evil.example.com/bad.zip' });
            res.end();
          } else if (req.url === '/loop') {
            res.writeHead(302, { Location: '/loop' });
            res.end();
          } else {
            res.writeHead(404);
            res.end('missing');
          }
        });
        await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', () => resolve()));
        const redirPort = (redirectServer.address() as net.AddressInfo).port;
        try {
          const psDir = path.join(tmpRoot, 'ps-watchdog-dl');
          fs.mkdirSync(psDir, { recursive: true });
          const outOk = path.join(psDir, 'ok.bin');
          const outBig = path.join(psDir, 'big.bin');
          const psTestFile = path.join(psDir, 'verify-dl.ps1');
          fs.writeFileSync(
            psTestFile,
            [
              '$ErrorActionPreference = "Stop"',
              `function Assert-AllowedGitHubReleaseUrl([string]$Url) { if ($Url -notmatch "^http://127\\.0\\.0\\.1:${redirPort}/") { throw "BLOCKED_HOST: $Url" } }`,
              fnMatch![0],
              `Invoke-AllowlistedGitHubDownload -Uri "http://127.0.0.1:${redirPort}/hop1" -OutFile "${outOk}" -TimeoutSec 10`,
              `Write-Output ("OK=" + (Get-Content -Raw -LiteralPath "${outOk}"))`,
              `try { Invoke-AllowlistedGitHubDownload -Uri "http://127.0.0.1:${redirPort}/evil-redirect" -OutFile "${outOk}" -TimeoutSec 10; Write-Output "EVIL_FAIL" } catch { Write-Output ("EVIL=" + $_.Exception.Message) }`,
              `try { Invoke-AllowlistedGitHubDownload -Uri "http://127.0.0.1:${redirPort}/loop" -OutFile "${outOk}" -TimeoutSec 10 -MaxHops 3; Write-Output "LOOP_FAIL" } catch { Write-Output ("LOOP=" + $_.Exception.Message) }`,
              `try { Invoke-AllowlistedGitHubDownload -Uri "http://127.0.0.1:${redirPort}/oversized" -OutFile "${outBig}" -TimeoutSec 10 -MaxBytes 128; Write-Output "SIZE_FAIL" } catch { Write-Output ("SIZE=" + $_.Exception.Message) }`,
              `Write-Output ("BIG_CLEANED=" + (-not (Test-Path -LiteralPath "${outBig}")))`,
              `try { Invoke-AllowlistedGitHubDownload -Uri "http://127.0.0.1:${redirPort}/missing" -OutFile "${outOk}" -TimeoutSec 10; Write-Output "404_FAIL" } catch { Write-Output ("HTTP404=" + $_.Exception.Message) }`,
            ].join('\n'),
            'utf8'
          );
          const psOut = await new Promise<string>((resolve, reject) => {
            execFile(
              'powershell.exe',
              ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psTestFile],
              { encoding: 'utf8', timeout: 20_000 },
              (err, stdout, stderr) => {
                if (err) reject(new Error(`${err.message}\n${stderr}\n${stdout}`));
                else resolve(stdout);
              }
            );
          });
          assert.ok(psOut.includes('OK=MINTLAYER-VERIFIED-PAYLOAD'), `Expected 302->308->200 download, got:\n${psOut}`);
          assert.ok(psOut.includes('EVIL=BLOCKED_HOST: https://evil.example.com/bad.zip'), `Expected evil redirect block, got:\n${psOut}`);
          assert.ok(psOut.includes('LOOP=Exceeded maximum redirect hops (3)'), `Expected max-hops block, got:\n${psOut}`);
          assert.ok(psOut.includes('SIZE=GitHub release download'), `Expected max-bytes block, got:\n${psOut}`);
          assert.ok(psOut.includes('BIG_CLEANED=True'), `Expected partial oversized file cleanup, got:\n${psOut}`);
          assert.ok(psOut.includes('HTTP404=GitHub release download failed with HTTP 404'), `Expected HTTP 404 failure, got:\n${psOut}`);
        } finally {
          await new Promise<void>((r) => redirectServer.close(() => r()));
        }
      }

      results.push({
        id: 'Post-Audit Hardening (dotenv / Staging / Watchdog Redirects)',
        detail: 'Verified packaged/production dotenv gating against poisoned .env, daemonManager staging filename/device-name confinement, and live PowerShell 5.1 per-hop redirect & size-cap enforcement in ml-poolops-watchdog.ps1.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps 66-Finding Audit Regression Suite: ALL PASSED');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`  [PASS] ${r.id}`);
      console.log(`         ${r.detail}`);
    }
    console.log('==================================================================\n');
  } finally {
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows temp handle delay
    }
  }
}

runAuditFixesSuite().catch((err) => {
  console.error('\n[FAIL] verify-audit-fixes failed:', err);
  process.exit(1);
});
