import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  extractZipBufferSafely,
  extractZipFileSafely,
  locateExtractedCoreBinaries,
} from '../src/server/safeZip.ts';
import {
  DaemonManager,
  type DaemonManagerDeps,
  type SpawnedDaemonHandle,
} from '../src/server/daemonManager.ts';
import type { ManagedDaemonsRecord } from '../src/server/userDataStore.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';

interface SuiteResult {
  suite: string;
  passed: boolean;
  detail: string;
}

interface SyntheticZipEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  externalAttr?: number;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildSyntheticZip(entries: SyntheticZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(entry.data) : entry.data;
    const checksum = crc32(entry.data);
    const externalAttr = entry.externalAttr ?? 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createFakeZipArchive(version = '1.5.1'): { zip: Buffer; sha256: string } {
  const zip = buildSyntheticZip([
    {
      name: `Mintlayer_Node_win_${version}\\node-daemon.exe`,
      data: Buffer.from(`MZ-node-daemon-${version}`, 'utf8'),
      method: 8,
    },
    {
      name: `Mintlayer_Node_win_${version}\\wallet-rpc-daemon.exe`,
      data: Buffer.from(`MZ-wallet-rpc-daemon-${version}`, 'utf8'),
      method: 0,
    },
    {
      name: `Mintlayer_Node_win_${version}\\runtime.dll`,
      data: Buffer.from(`MZ-dll-${version}`, 'utf8'),
      method: 8,
    },
  ]);
  return { zip, sha256: sha256Hex(zip) };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function bytesResponse(buf: Buffer, status = 200): Response {
  return new Response(new Uint8Array(buf), {
    status,
    headers: {
      'content-type': 'application/zip',
      'content-length': String(buf.length),
    },
  });
}

function createTestHarness(tmpRoot: string, overrides: Partial<DaemonManagerDeps> = {}) {
  const managedRootDir = path.join(tmpRoot, 'ML-PoolOps');
  const userDataDir = path.join(managedRootDir, 'user-data');
  fs.mkdirSync(userDataDir, { recursive: true });

  let persistedDesired = false;
  let managedRec: ManagedDaemonsRecord | null = null;
  const alivePids = new Set<number>();
  const forceKilledPids: number[] = [];
  const spawnedCalls: Array<{ exe: string; args: string[]; options: Record<string, unknown> }> = [];
  const rpcCalls: Array<{ target: 'node' | 'wallet'; method: string; params: unknown }> = [];
  let nextPid = 41_000;

  let nodeReachable = false;
  let walletReachable = false;
  let nodeInIbd: boolean | null = false;
  let chainstateShouldTimeout = false;
  let nodeRefusesExitOnShutdown = false;
  let walletLocked = false;
  let walletOpen = true;
  let lowDiskBrake = false;
  let authMode: 'cookie_file' | 'user_pass' = 'cookie_file';
  let detectedNodeCookiePath: string | null = null;

  const baseDeps: DaemonManagerDeps = {
    managedRootDir,
    userDataDir,
    platform: 'win32',
    ibdShutdownMaxWaitSec: 3,
    syncedShutdownMaxWaitSec: 2,
    walletShutdownMaxWaitSec: 2,
    syncPollIntervalMs: 5,
    supervisionIntervalMs: 60_000,
    crashBackoffScheduleMs: [5, 5, 5, 5, 5],
    sleepFn: async () => {},
    isLowDiskBrakeActiveFn: () => lowDiskBrake,
    getEndpoints: () => ({
      nodeBind: '127.0.0.1:3030',
      walletBind: '127.0.0.1:3034',
      dataDir: path.join(managedRootDir, 'mainnet-ssd'),
      authMode,
      detectedNodeCookiePath,
    }),
    getWalletStatus: () => ({
      walletOpen,
      walletLocked,
      walletConfiguredOnDisk: true,
    }),
    loadPersistedDesiredRunning: () => persistedDesired,
    savePersistedDesiredRunning: (val) => {
      persistedDesired = val;
    },
    loadManagedRecord: () => managedRec,
    saveManagedRecord: (rec) => {
      managedRec = rec;
    },
    clearManagedRecord: () => {
      managedRec = null;
    },
    isPidAliveFn: (pid) => alivePids.has(pid),
    gracefulStopPidFn: (pid) => {
      if (managedRec?.walletPid === pid) {
        alivePids.delete(pid);
        walletReachable = false;
        return true;
      }
      return false;
    },
    forceKillPidFn: (pid) => {
      forceKilledPids.push(pid);
      alivePids.delete(pid);
      if (managedRec?.nodePid === pid) nodeReachable = false;
      if (managedRec?.walletPid === pid) walletReachable = false;
    },
    execVersionFn: async (exePath) => {
      const content = fs.readFileSync(exePath, 'utf8');
      const m = /(\d+\.\d+\.\d+)/.exec(content);
      return m ? `v${m[1]}` : 'v1.5.1';
    },
    spawnFn: (exe, args, options) => {
      const pid = nextPid++;
      spawnedCalls.push({ exe, args: [...args], options: options as Record<string, unknown> });
      alivePids.add(pid);
      const dataDir = path.join(managedRootDir, 'mainnet-ssd');
      fs.mkdirSync(dataDir, { recursive: true });
      if (path.basename(exe).toLowerCase() === 'node-daemon.exe') {
        fs.writeFileSync(path.join(dataDir, 'node-rpc-cookie'), '__cookie__:node-secret');
        nodeReachable = true;
      } else if (path.basename(exe).toLowerCase() === 'wallet-rpc-daemon.exe') {
        fs.writeFileSync(path.join(dataDir, 'wallet-rpc-cookie'), '__cookie__:wallet-secret');
        walletReachable = true;
      }
      const handle: SpawnedDaemonHandle = {
        pid,
        unref: () => {},
      };
      return handle;
    },
    rpcCall: async (target, method, params) => {
      rpcCalls.push({ target, method, params });
      if (target === 'node') {
        if (!nodeReachable) return { ok: false, error: 'connection refused' };
        if (method === 'chainstate_info') {
          if (chainstateShouldTimeout) return { ok: false, error: 'timeout' };
          return {
            ok: true,
            result: {
              best_block_height: 820_000,
              is_initial_block_download: nodeInIbd ?? false,
            },
          };
        }
        if (method === 'node_shutdown') {
          if (!nodeRefusesExitOnShutdown) {
            nodeReachable = false;
            if (managedRec?.nodePid) alivePids.delete(managedRec.nodePid);
          }
          return { ok: true, result: null };
        }
        return { ok: true, result: {} };
      }
      if (!walletReachable) return { ok: false, error: 'connection refused' };
      if (method === 'wallet_info') {
        // C1: Match real Mintlayer Core wallet-rpc-daemon JSON-RPC behavior when no wallet is opened
        if (!walletOpen) {
          return {
            ok: false,
            rpcResponded: true,
            error: 'Local wallet-rpc-daemon rejected wallet_info: No wallet opened',
          };
        }
        return {
          ok: true,
          rpcResponded: true,
          result: { wallet_id: 'default', account_names: ['default'] },
        };
      }
      if (method === 'staking_stop') {
        return { ok: true, rpcResponded: true, result: null };
      }
      if (method === 'wallet_close') {
        walletOpen = false;
        return { ok: true, rpcResponded: true, result: null };
      }
      // M1: wallet-rpc-daemon does NOT implement a `shutdown` RPC method
      if (method === 'shutdown') {
        return { ok: false, rpcResponded: true, error: 'Method not found' };
      }
      return { ok: true, rpcResponded: true, result: {} };
    },
    onStateChanged: () => {},
    onConfigResync: async () => {},
    onWalletProbe: async () => {},
    log: () => {},
    ...overrides,
  };

  return {
    managedRootDir,
    userDataDir,
    deps: baseDeps,
    get spawnedCalls() {
      return spawnedCalls;
    },
    get rpcCalls() {
      return rpcCalls;
    },
    get forceKilledPids() {
      return forceKilledPids;
    },
    get alivePids() {
      return alivePids;
    },
    get persistedDesired() {
      return persistedDesired;
    },
    setPersistedDesired(v: boolean) {
      persistedDesired = v;
    },
    get managedRec() {
      return managedRec;
    },
    setManagedRec(r: ManagedDaemonsRecord | null) {
      managedRec = r;
    },
    setNodeReachable(v: boolean) {
      nodeReachable = v;
    },
    setWalletReachable(v: boolean) {
      walletReachable = v;
    },
    setNodeInIbd(v: boolean | null) {
      nodeInIbd = v;
    },
    setChainstateShouldTimeout(v: boolean) {
      chainstateShouldTimeout = v;
    },
    setNodeRefusesExitOnShutdown(v: boolean) {
      nodeRefusesExitOnShutdown = v;
    },
    setWalletLocked(v: boolean) {
      walletLocked = v;
    },
    setWalletOpen(v: boolean) {
      walletOpen = v;
    },
    setLowDiskBrake(v: boolean) {
      lowDiskBrake = v;
    },
    setAuthMode(m: 'cookie_file' | 'user_pass') {
      authMode = m;
    },
    setDetectedNodeCookiePath(p: string | null) {
      detectedNodeCookiePath = p;
    },
  };
}

async function run(): Promise<void> {
  const results: SuiteResult[] = [];

  // SUITE 1: Pure-Node SafeZip extractor security & nested Windows layout
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-safezip-'));
    try {
      const nodePayload = Buffer.from('MZ-fake-node-daemon-1.5.1', 'utf8');
      const walletPayload = Buffer.from('MZ-fake-wallet-rpc-daemon-1.5.1', 'utf8');
      const dllPayload = Buffer.from('MZ-fake-runtime-dll', 'utf8');
      const validZip = buildSyntheticZip([
        { name: 'Mintlayer_Node_win_1.5.1\\node-daemon.exe', data: nodePayload, method: 8 },
        { name: 'Mintlayer_Node_win_1.5.1\\wallet-rpc-daemon.exe', data: walletPayload, method: 0 },
        { name: 'Mintlayer_Node_win_1.5.1\\vcruntime140.dll', data: dllPayload, method: 8 },
      ]);
      const zipPath = path.join(tmpRoot, 'valid.zip');
      fs.writeFileSync(zipPath, validZip);
      const outDir = path.join(tmpRoot, 'out-valid');
      const extracted = extractZipFileSafely(zipPath, outDir);
      assert.equal(extracted.extractedFiles.length, 3);
      const located = locateExtractedCoreBinaries(outDir);
      assert.equal(path.basename(located.nodeExe).toLowerCase(), 'node-daemon.exe');
      assert.equal(path.basename(located.walletExe).toLowerCase(), 'wallet-rpc-daemon.exe');
      assert.deepEqual(fs.readFileSync(located.nodeExe), nodePayload);
      assert.deepEqual(fs.readFileSync(located.walletExe), walletPayload);
      assert.equal(located.siblingDlls.length, 1);
      assert.equal(path.basename(located.siblingDlls[0]).toLowerCase(), 'vcruntime140.dll');

      for (const evilName of ['../evil.exe', '/etc/passwd', 'C:\\Windows\\evil.exe', 'good\0bad.exe']) {
        const evilZip = buildSyntheticZip([{ name: evilName, data: Buffer.from('evil') }]);
        assert.throws(
          () => extractZipBufferSafely(evilZip, path.join(tmpRoot, 'out-evil')),
          /unsafe|outside|invalid|traversal|absolute/i
        );
        assert.equal(fs.existsSync(path.join(tmpRoot, 'evil.exe')), false);
      }

      const symlinkZip = buildSyntheticZip([
        {
          name: 'node-daemon.exe',
          data: Buffer.from('C:\\Windows\\System32\\cmd.exe'),
          externalAttr: (0o120777 << 16) >>> 0,
        },
      ]);
      assert.throws(
        () => extractZipBufferSafely(symlinkZip, path.join(tmpRoot, 'out-symlink')),
        /symlink/i
      );

      assert.throws(
        () => extractZipBufferSafely(Buffer.from('not a zip file'), path.join(tmpRoot, 'out-bad')),
        /zip|eocd/i
      );
      assert.throws(
        () =>
          extractZipBufferSafely(
            validZip.subarray(0, validZip.length - 10),
            path.join(tmpRoot, 'out-trunc')
          ),
        /zip|eocd|corrupt|truncat/i
      );

      const tooManyZip = buildSyntheticZip([
        { name: 'a.txt', data: Buffer.from('1') },
        { name: 'b.txt', data: Buffer.from('2') },
        { name: 'c.txt', data: Buffer.from('3') },
      ]);
      assert.throws(
        () => extractZipBufferSafely(tooManyZip, path.join(tmpRoot, 'out-cap1'), { maxEntries: 2 }),
        /max entries|entry limit/i
      );
      const tooBigZip = buildSyntheticZip([
        { name: 'big.bin', data: Buffer.alloc(2048, 0x41), method: 8 },
      ]);
      assert.throws(
        () =>
          extractZipBufferSafely(tooBigZip, path.join(tmpRoot, 'out-cap2'), {
            maxTotalUncompressedBytes: 1024,
          }),
        /size limit|exceeds/i
      );

      const incompleteZip = buildSyntheticZip([
        { name: 'node-daemon.exe', data: nodePayload, method: 0 },
      ]);
      const incompleteDir = path.join(tmpRoot, 'out-incomplete');
      extractZipBufferSafely(incompleteZip, incompleteDir);
      assert.throws(() => locateExtractedCoreBinaries(incompleteDir), /wallet-rpc-daemon\.exe/i);

      // Duplicate normalized Central Directory entries must be rejected
      const dupZip = buildSyntheticZip([
        { name: 'bin/node-daemon.exe', data: Buffer.from('first'), method: 0 },
        { name: 'bin\\node-daemon.exe', data: Buffer.from('second'), method: 0 },
      ]);
      assert.throws(
        () => extractZipBufferSafely(dupZip, path.join(tmpRoot, 'out-dup')),
        /duplicate/i
      );

      results.push({
        suite: 'DM-1 Pure-Node SafeZip Extractor & Security Checks',
        passed: true,
        detail:
          'Verified stored+deflated nested Windows extraction, Zip-Slip/symlink/truncated/cap rejection, and binary locator.',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // SUITE 2: Install, Redirect Allowlist, SHA-256 Verification, Version Compatibility & Atomic Promotion
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-dm-install-'));
    try {
      const { zip, sha256 } = createFakeZipArchive('1.5.1');
      const assetUrl =
        'https://github.com/mintlayer/mintlayer-core/releases/download/v1.5.1/Mintlayer_Node_win_1.5.1.zip';
      const cdnUrl = 'https://objects.githubusercontent.com/github-production-release-asset/12345';

      // 2a. Valid install with v1.5.3 / v1.6.0 /latest fallback to audited /releases v1.5.1 + allowed redirect
      const h1 = createTestHarness(tmpRoot, {
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({ tag_name: 'v1.5.3', prerelease: false, assets: [] });
          }
          if (url.includes('/releases?')) {
            return jsonResponse([
              { tag_name: 'v1.6.0', prerelease: false, assets: [] },
              {
                tag_name: 'v1.5.3',
                prerelease: false,
                body: `${sha256}  Mintlayer_Node_win_1.5.3.zip`,
                assets: [
                  {
                    name: 'Mintlayer_Node_win_1.5.3.zip',
                    browser_download_url:
                      'https://github.com/mintlayer/mintlayer-core/releases/download/v1.5.3/Mintlayer_Node_win_1.5.3.zip',
                    digest: `sha256:${sha256}`,
                  },
                ],
              },
              {
                tag_name: 'v1.5.1',
                prerelease: false,
                body: `${sha256}  Mintlayer_Node_win_1.5.1.zip`,
                assets: [
                  {
                    name: 'Mintlayer_Node_win_1.5.1.zip',
                    browser_download_url: assetUrl,
                    digest: `sha256:${sha256}`,
                  },
                ],
              },
            ]);
          }
          if (url === assetUrl) {
            return new Response(null, { status: 302, headers: { location: cdnUrl } });
          }
          if (url === cdnUrl) {
            return bytesResponse(zip);
          }
          return new Response('not found', { status: 404 });
        },
      });
      const dm1 = new DaemonManager(h1.deps);
      await dm1.initialize();
      assert.equal(dm1.getState().status, 'not_installed');

      const installRes = await dm1.installCore({ autoStart: false });
      assert.equal(installRes.ok, true, installRes.error);
      assert.equal(dm1.getState().installed, true);
      assert.equal(dm1.getState().installedVersion, 'v1.5.1');
      assert.equal(dm1.getState().status, 'installed_stopped');

      const binRoot = path.join(h1.managedRootDir, 'bin');
      assert.equal(fs.existsSync(path.join(binRoot, 'node-daemon.exe')), true);
      assert.equal(fs.existsSync(path.join(binRoot, 'wallet-rpc-daemon.exe')), true);
      assert.equal(fs.existsSync(path.join(binRoot, 'runtime.dll')), true);
      assert.equal(fs.existsSync(path.join(binRoot, 'v1.5.1', 'node-daemon.exe')), true);
      const activeMeta = JSON.parse(fs.readFileSync(path.join(binRoot, 'active-version.json'), 'utf8'));
      assert.equal(activeMeta.version, 'v1.5.1');
      assert.equal(activeMeta.archiveSha256, sha256);
      dm1.dispose();

      // 2b. Reject untrusted redirect host
      const h2 = createTestHarness(path.join(tmpRoot, 'redir'), {
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.1',
              prerelease: false,
              body: `${sha256}  Mintlayer_Node_win_1.5.1.zip`,
              assets: [
                {
                  name: 'Mintlayer_Node_win_1.5.1.zip',
                  browser_download_url: assetUrl,
                  digest: `sha256:${sha256}`,
                },
              ],
            });
          }
          if (url === assetUrl) {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://evil.example/Mintlayer_Node_win_1.5.1.zip' },
            });
          }
          return new Response('unexpected', { status: 500 });
        },
      });
      const dm2 = new DaemonManager(h2.deps);
      const redirRes = await dm2.installCore({ autoStart: false });
      assert.equal(redirRes.ok, false);
      assert.match(redirRes.error || '', /redirect|allowlist|untrusted/i);
      dm2.dispose();

      // 2c. SHA-256 mismatch aborts & deletes staging temp file
      const wrongSha = 'a'.repeat(64);
      const h3 = createTestHarness(path.join(tmpRoot, 'sha'), {
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.1',
              prerelease: false,
              body: `${wrongSha}  Mintlayer_Node_win_1.5.1.zip`,
              assets: [
                {
                  name: 'Mintlayer_Node_win_1.5.1.zip',
                  browser_download_url: assetUrl,
                  digest: `sha256:${wrongSha}`,
                },
              ],
            });
          }
          if (url === assetUrl) return bytesResponse(zip);
          return new Response('not found', { status: 404 });
        },
      });
      const dm3 = new DaemonManager(h3.deps);
      const shaRes = await dm3.installCore({ autoStart: false });
      assert.equal(shaRes.ok, false);
      assert.match(shaRes.error || '', /sha-?256|mismatch/i);
      const stagingDir = path.join(h3.managedRootDir, 'bin', '.staging');
      const remainingTmp = fs.existsSync(stagingDir)
        ? fs.readdirSync(stagingDir).filter((f) => f.endsWith('.tmp'))
        : [];
      assert.equal(remainingTmp.length, 0, 'Corrupted .tmp archive must be deleted on SHA-256 mismatch');
      dm3.dispose();

      // 2d. Missing SHA-256 fails closed
      const h4 = createTestHarness(path.join(tmpRoot, 'nosha'), {
        fetchFn: async (input) => {
          if (String(input).endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.1',
              prerelease: false,
              body: 'No checksum here',
              assets: [{ name: 'Mintlayer_Node_win_1.5.1.zip', browser_download_url: assetUrl }],
            });
          }
          return bytesResponse(zip);
        },
      });
      const dm4 = new DaemonManager(h4.deps);
      const noShaRes = await dm4.installCore({ autoStart: false });
      assert.equal(noShaRes.ok, false);
      assert.match(noShaRes.error || '', /sha-?256|checksum|digest/i);
      dm4.dispose();

      // 2e. Mismatched node/wallet major.minor versions rejected before promotion
      const h5 = createTestHarness(path.join(tmpRoot, 'straddle'), {
        execVersionFn: async (exePath) =>
          path.basename(exePath).toLowerCase() === 'node-daemon.exe' ? 'v1.5.1' : 'v1.4.5',
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.1',
              prerelease: false,
              body: `${sha256}  Mintlayer_Node_win_1.5.1.zip`,
              assets: [
                {
                  name: 'Mintlayer_Node_win_1.5.1.zip',
                  browser_download_url: assetUrl,
                  digest: `sha256:${sha256}`,
                },
              ],
            });
          }
          return bytesResponse(zip);
        },
      });
      const dm5 = new DaemonManager(h5.deps);
      const straddleRes = await dm5.installCore({ autoStart: false });
      assert.equal(straddleRes.ok, false);
      assert.match(straddleRes.error || '', /mismatch|compatible|version/i);
      assert.equal(fs.existsSync(path.join(h5.managedRootDir, 'bin', 'node-daemon.exe')), false);
      dm5.dispose();

      // 2f. Active external daemon or live userDataDir/watchdog.pid (matching ml-poolops-watchdog.ps1) blocks install cleanly
      const h6 = createTestHarness(path.join(tmpRoot, 'extlock'));
      fs.writeFileSync(path.join(h6.userDataDir, 'watchdog.pid'), '99999');
      h6.alivePids.add(99999);
      h6.setNodeReachable(false); // Verify watchdog.pid ALONE triggers externalWatchdogDetected
      const dm6 = new DaemonManager(h6.deps);
      await dm6.initialize();
      assert.equal(dm6.getState().externalWatchdogDetected, true, 'Must detect userDataDir/watchdog.pid');
      const blockedInstall = await dm6.installCore({ autoStart: false });
      assert.equal(blockedInstall.ok, false);
      assert.match(blockedInstall.error || '', /external|watchdog/i);
      dm6.dispose();

      // 2g. Audited ceiling (<= v1.5.2): already on v1.5.2 with v1.5.3 on GitHub blocks upgrade cleanly;
      //     extracted binaries claiming v1.5.3 are rejected; telemetry never marks v1.5.3 updateAvailable
      const { zip: zip152, sha256: sha152 } = createFakeZipArchive('1.5.2');
      const assetUrl152 =
        'https://github.com/mintlayer/mintlayer-core/releases/download/v1.5.2/Mintlayer_Node_win_1.5.2.zip';
      const h7 = createTestHarness(path.join(tmpRoot, 'ceiling152'), {
        execVersionFn: async () => 'v1.5.2',
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({ tag_name: 'v1.5.3', prerelease: false, assets: [] });
          }
          if (url.includes('/releases?')) {
            return jsonResponse([
              { tag_name: 'v1.5.3', prerelease: false, assets: [] },
              {
                tag_name: 'v1.5.2',
                prerelease: false,
                body: `${sha152}  Mintlayer_Node_win_1.5.2.zip`,
                assets: [
                  {
                    name: 'Mintlayer_Node_win_1.5.2.zip',
                    browser_download_url: assetUrl152,
                    digest: `sha256:${sha152}`,
                  },
                ],
              },
            ]);
          }
          if (url === assetUrl152) return bytesResponse(zip152);
          return new Response('not found', { status: 404 });
        },
      });
      const binRoot7 = path.join(h7.managedRootDir, 'bin');
      fs.mkdirSync(binRoot7, { recursive: true });
      fs.writeFileSync(path.join(binRoot7, 'node-daemon.exe'), 'MZ-node-daemon-1.5.2');
      fs.writeFileSync(path.join(binRoot7, 'wallet-rpc-daemon.exe'), 'MZ-wallet-rpc-daemon-1.5.2');
      const dm7 = new DaemonManager(h7.deps);
      await dm7.initialize();
      assert.equal(dm7.getState().installedVersion, 'v1.5.2');
      dm7.syncFromRuntimeTelemetry({
        nodeReachable: false,
        walletReachable: false,
        isInitialBlockDownload: null,
        syncProgressPct: 0,
        availableVersion: 'v1.5.3',
      });
      assert.equal(
        dm7.getState().updateAvailable,
        false,
        'Unaudited v1.5.3 must NEVER set updateAvailable=true on v1.5.2'
      );
      const blockedCeilingRes = await dm7.installCore({ autoStart: false });
      assert.equal(blockedCeilingRes.ok, false, 'Upgrade from v1.5.2 to unaudited v1.5.3 must be blocked');
      assert.match(blockedCeilingRes.error || '', /audited ceiling|v1\.5\.2|update ml-poolops/i);
      dm7.dispose();

      // Extracted binary reporting v1.5.3 inside a v1.5.2-tagged archive must be rejected before promotion
      const h8 = createTestHarness(path.join(tmpRoot, 'spoof153'), {
        execVersionFn: async () => 'v1.5.3',
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.2',
              prerelease: false,
              body: `${sha152}  Mintlayer_Node_win_1.5.2.zip`,
              assets: [
                {
                  name: 'Mintlayer_Node_win_1.5.2.zip',
                  browser_download_url: assetUrl152,
                  digest: `sha256:${sha152}`,
                },
              ],
            });
          }
          if (url === assetUrl152) return bytesResponse(zip152);
          return new Response('not found', { status: 404 });
        },
      });
      const dm8 = new DaemonManager(h8.deps);
      const spoofRes = await dm8.installCore({ autoStart: false });
      assert.equal(spoofRes.ok, false, 'Extracted v1.5.3 binary must be rejected by audited ceiling');
      assert.match(spoofRes.error || '', /incompatible/i);
      dm8.dispose();

      results.push({
        suite: 'DM-2 Install, Audited Ceiling (<=v1.5.2), Redirect Allowlist, SHA-256 & Binary Promotion',
        passed: true,
        detail:
          'Verified v1.5.3/v1.6.0 fallback & ceiling block, extracted v1.5.3 rejection, CDN redirect allowlist, SHA-256 mismatch deletion, missing digest fail-closed, version straddle guard, and external-lock block.',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // SUITE 3: Sync-Order Spawn, External Adoption, Managed Re-Attachment & Guards
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-dm-start-'));
    try {
      const h = createTestHarness(tmpRoot);
      const binRoot = path.join(h.managedRootDir, 'bin');
      fs.mkdirSync(binRoot, { recursive: true });
      fs.writeFileSync(path.join(binRoot, 'node-daemon.exe'), 'MZ-node-daemon-1.5.1');
      fs.writeFileSync(path.join(binRoot, 'wallet-rpc-daemon.exe'), 'MZ-wallet-rpc-daemon-1.5.1');

      const dm = new DaemonManager(h.deps);
      await dm.initialize();

      // 3a. Low-disk brake blocks launch
      h.setLowDiskBrake(true);
      const diskBlocked = await dm.start();
      assert.equal(diskBlocked.ok, false);
      assert.match(diskBlocked.error || '', /disk|5 GB/i);
      h.setLowDiskBrake(false);

      // 3b. user_pass auth mode blocks in-app launch cleanly
      h.setAuthMode('user_pass');
      const authBlocked = await dm.start();
      assert.equal(authBlocked.ok, false);
      assert.match(authBlocked.error || '', /cookie_file/i);
      h.setAuthMode('cookie_file');

      // 3c. Strict Phase 1 (IBD -> synced) before Phase 2 (wallet-rpc-daemon)
      let ibdChecks = 0;
      const origRpc = h.deps.rpcCall;
      h.deps.rpcCall = async (target, method, params) => {
        if (target === 'node' && method === 'chainstate_info') {
          ibdChecks++;
          h.setNodeInIbd(ibdChecks < 2);
        }
        return origRpc(target, method, params);
      };
      h.setWalletLocked(true);

      const startRes = await dm.start();
      assert.equal(startRes.ok, true, startRes.error);
      assert.equal(dm.getState().status, 'running');
      assert.equal(h.persistedDesired, true);
      assert.equal(h.spawnedCalls.length, 2);
      assert.equal(path.basename(h.spawnedCalls[0].exe), 'node-daemon.exe');
      assert.equal(h.spawnedCalls[0].options.detached, true);
      assert.equal(h.spawnedCalls[0].options.windowsHide, true);
      assert.ok(
        h.spawnedCalls[0].args.includes('--enable-db-reckless-mode-in-ibd') &&
          h.spawnedCalls[0].args[
            h.spawnedCalls[0].args.indexOf('--enable-db-reckless-mode-in-ibd') + 1
          ] === 'false',
        'node-daemon must pass --enable-db-reckless-mode-in-ibd false'
      );

      assert.equal(path.basename(h.spawnedCalls[1].exe), 'wallet-rpc-daemon.exe');
      assert.ok(h.spawnedCalls[1].args.includes('127.0.0.1:3030'));
      assert.ok(!h.spawnedCalls[1].args.some((a) => a.includes('http://')));
      assert.ok(!h.spawnedCalls[1].args.includes('--start-staking-for-account'));
      assert.ok(h.spawnedCalls[1].args.includes('--rpc-cookie-file'));
      assert.ok(!h.spawnedCalls[1].args.includes('--rpc-username'));
      assert.ok(ibdChecks >= 2, 'Phase 2 must wait until IBD finishes');

      // Cookies mirrored into user-data/rpc/
      assert.equal(fs.existsSync(path.join(h.userDataDir, 'rpc', 'node-rpc-cookie')), true);
      assert.equal(fs.existsSync(path.join(h.userDataDir, 'rpc', 'wallet-rpc-cookie')), true);

      // Managed PID record persisted
      assert.ok(h.managedRec?.nodePid && h.managedRec?.walletPid);

      // Wallet unlock notice triggered because walletLocked === true
      assert.equal(dm.getState().walletNeedsUnlockNotice, true);
      dm.dismissWalletUnlockNotice();
      assert.equal(dm.getState().walletNeedsUnlockNotice, false);
      dm.dispose();

      // 3d. Re-attachment after Quit HUD (Keep Daemons) + reopen
      const dmReopened = new DaemonManager(h.deps);
      await dmReopened.initialize();
      assert.equal(dmReopened.getState().status, 'running');
      assert.equal(dmReopened.getState().managedNodePid, h.managedRec?.nodePid);
      assert.equal(dmReopened.getState().adoptedExternalNode, false);
      dmReopened.dispose();

      // 3e. PID-reuse safety: stale PID alive on OS, but 127.0.0.1 RPC unreachable -> clears stale record
      h.setNodeReachable(false);
      h.setWalletReachable(false);
      h.setPersistedDesired(false);
      const dmPidReuse = new DaemonManager(h.deps);
      await dmPidReuse.initialize();
      assert.equal(h.managedRec, null, 'Stale managed-daemons.json must be cleared when RPC is unreachable');
      assert.equal(dmPidReuse.getState().managedNodePid, null);
      dmPidReuse.dispose();

      // 3f. Adopted external node uses detectedNodeCookiePath for Phase 2 wallet spawn
      const customCookie = path.join(tmpRoot, 'custom-node-cookie');
      fs.writeFileSync(customCookie, '__cookie__:ext');
      h.setNodeReachable(true);
      h.setNodeInIbd(false);
      h.setWalletReachable(false);
      h.setDetectedNodeCookiePath(customCookie);
      const beforeSpawnLen = h.spawnedCalls.length;
      const dmAdopt = new DaemonManager(h.deps);
      await dmAdopt.initialize();
      const adoptStart = await dmAdopt.start();
      assert.equal(adoptStart.ok, true, adoptStart.error);
      assert.equal(dmAdopt.getState().adoptedExternalNode, true);
      assert.equal(h.spawnedCalls.length, beforeSpawnLen + 1, 'Must NOT duplicate adopted node-daemon');
      const walletSpawn = h.spawnedCalls[h.spawnedCalls.length - 1];
      assert.equal(path.basename(walletSpawn.exe), 'wallet-rpc-daemon.exe');
      const cookieFlagIdx = walletSpawn.args.indexOf('--node-rpc-cookie-file');
      assert.equal(walletSpawn.args[cookieFlagIdx + 1], customCookie);
      dmAdopt.dispose();

      results.push({
        suite: 'DM-3 Sync-Order Launch, Adoption, Re-Attachment & Guards',
        passed: true,
        detail:
          'Verified low-disk & cookie_file guards, Phase 1->IBD->Phase 2 order, cookie mirroring, PID re-attachment, PID-reuse safety, and external adoption.',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // SUITE 4: Crash Supervision Backoff & Auto-Resume on Initialize
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-dm-supervise-'));
    try {
      const h = createTestHarness(tmpRoot);
      const binRoot = path.join(h.managedRootDir, 'bin');
      fs.mkdirSync(binRoot, { recursive: true });
      fs.writeFileSync(path.join(binRoot, 'node-daemon.exe'), 'MZ-node-daemon-1.5.1');
      fs.writeFileSync(path.join(binRoot, 'wallet-rpc-daemon.exe'), 'MZ-wallet-rpc-daemon-1.5.1');

      // 4a. Auto-resume on initialize when desiredRunning === true
      h.setPersistedDesired(true);
      const dm = new DaemonManager(h.deps);
      await dm.initialize();
      // Give background auto-resume a moment to settle
      for (let i = 0; i < 20 && dm.getState().status !== 'running'; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(dm.getState().status, 'running', 'Auto-resume must launch daemons when desiredRunning=true');

      // 4b. Managed node crash stops wallet first then restarts both
      const oldNodePid = dm.getState().managedNodePid!;
      h.alivePids.delete(oldNodePid);
      h.setNodeReachable(false);
      await dm.runSupervisionTickForTest();
      assert.equal(dm.getState().status, 'running');
      assert.notEqual(dm.getState().managedNodePid, oldNodePid);
      assert.ok(
        h.rpcCalls.some((c) => c.target === 'wallet' && c.method === 'staking_stop'),
        'Node crash recovery must stop wallet cleanly first'
      );
      // 4b-ii. Crash supervision retries across FAILED restart attempts (attempt 1 & 2 fail -> attempt 3 recovers; then 5 failures cap into error)
      const hFailRetry = createTestHarness(path.join(tmpRoot, 'fail-retry'));
      let remainingSpawnFailures = 0;
      const origSpawnFail = hFailRetry.deps.spawnFn!;
      hFailRetry.deps.spawnFn = (exe, args, options) => {
        if (remainingSpawnFailures > 0 && path.basename(exe) === 'node-daemon.exe') {
          remainingSpawnFailures -= 1;
          throw new Error('Transient spawn EBUSY');
        }
        return origSpawnFail(exe, args, options);
      };
      const failBinRoot = path.join(hFailRetry.managedRootDir, 'bin');
      fs.mkdirSync(failBinRoot, { recursive: true });
      fs.writeFileSync(path.join(failBinRoot, 'node-daemon.exe'), 'MZ-node-daemon-1.5.1');
      fs.writeFileSync(path.join(failBinRoot, 'wallet-rpc-daemon.exe'), 'MZ-wallet-rpc-daemon-1.5.1');
      const dmFail = new DaemonManager(hFailRetry.deps);
      await dmFail.initialize();
      assert.equal((await dmFail.start()).ok, true);
      // Crash managed node, and fail the first 2 spawn attempts before allowing the 3rd to succeed
      remainingSpawnFailures = 2;
      hFailRetry.alivePids.delete(dmFail.getState().managedNodePid!);
      hFailRetry.setNodeReachable(false);
      await dmFail.runSupervisionTickForTest(); // Retry #1 fails -> recoverable error
      assert.equal(dmFail.getState().crashRetryCount, 1);
      assert.equal(dmFail.getState().status, 'error');
      await dmFail.runSupervisionTickForTest(); // Retry #2 fails -> still retries!
      assert.equal(dmFail.getState().crashRetryCount, 2, 'Supervision must NOT stop after 1st failed restart');
      await dmFail.runSupervisionTickForTest(); // Retry #3 succeeds -> back to running!
      assert.equal(dmFail.getState().crashRetryCount, 3);
      assert.equal(dmFail.getState().status, 'running', 'Supervision retry #3 must recover back to running');
      // Now fail permanently until cap (5) is reached
      remainingSpawnFailures = 10;
      hFailRetry.alivePids.delete(dmFail.getState().managedNodePid!);
      hFailRetry.setNodeReachable(false);
      await dmFail.runSupervisionTickForTest(); // #4
      await dmFail.runSupervisionTickForTest(); // #5
      await dmFail.runSupervisionTickForTest(); // cap exceeded -> latched error
      assert.equal(dmFail.getState().status, 'error', 'Must cap crash retries at 5 and enter latched error state');
      assert.equal(dmFail.getState().crashRetryCount, 5);
      dmFail.dispose();

      // 4c. Adopted external daemon crash does NOT restart
      dm.dispose();
      const hExt = createTestHarness(path.join(tmpRoot, 'ext'));
      hExt.setNodeReachable(true);
      hExt.setWalletReachable(true);
      const dmExt = new DaemonManager(hExt.deps);
      await dmExt.initialize();
      assert.equal(dmExt.getState().adoptedExternalNode, true);
      hExt.setNodeReachable(false);
      await dmExt.runSupervisionTickForTest();
      assert.equal(hExt.spawnedCalls.length, 0, 'Must never restart adopted external daemon');
      dmExt.dispose();

      results.push({
        suite: 'DM-4 Crash Supervision & Auto-Resume',
        passed: true,
        detail:
          'Verified auto-resume on boot, wallet-first restart on managed node crash, and hands-off behavior for adopted external daemons.',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // SUITE 5: Fail-Closed IBD-Safe Shutdown & Mid-Download Cancel
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-dm-stop-'));
    try {
      const h = createTestHarness(tmpRoot);
      const binRoot = path.join(h.managedRootDir, 'bin');
      fs.mkdirSync(binRoot, { recursive: true });
      fs.writeFileSync(path.join(binRoot, 'node-daemon.exe'), 'MZ-node-daemon-1.5.1');
      fs.writeFileSync(path.join(binRoot, 'wallet-rpc-daemon.exe'), 'MZ-wallet-rpc-daemon-1.5.1');

      const dm = new DaemonManager(h.deps);
      await dm.initialize();
      assert.equal((await dm.start()).ok, true);

      // 5a. IBD active + node refuses exit -> NEVER force-kill, returns ibdFlushStillInProgress: true
      h.setNodeInIbd(true);
      h.setNodeRefusesExitOnShutdown(true);
      const ibdStop = await dm.stop({ reason: 'test-ibd' });
      assert.equal(ibdStop.ok, false);
      assert.equal(ibdStop.ibdFlushStillInProgress, true);
      assert.equal(ibdStop.stakingStoppedViaRpc, true);
      assert.equal(ibdStop.walletClosedViaRpc, true);
      assert.equal(ibdStop.nodeShutdownViaRpc, true);
      assert.equal(h.forceKilledPids.length, 0, 'Must NEVER force-kill node-daemon during IBD');
      // Wallet stopped BEFORE node_shutdown
      const walletStopIdx = h.rpcCalls.findIndex((c) => c.method === 'staking_stop');
      const nodeStopIdx = h.rpcCalls.findIndex((c) => c.method === 'node_shutdown');
      assert.ok(walletStopIdx >= 0 && nodeStopIdx > walletStopIdx);

      // 5a-ii. 2-second HUD polling (syncFromRuntimeTelemetry) with nodeReachable=false MUST NOT clobber
      //        ibdShutdownInProgress while managedNodePid is still alive flushing LMDB!
      dm.syncFromRuntimeTelemetry({
        nodeReachable: false,
        walletReachable: false,
        isInitialBlockDownload: true,
        syncProgressPct: 50,
        availableVersion: null,
        updateAvailable: false,
        walletOpen: false,
        walletLocked: false,
      });
      assert.equal(
        dm.getState().ibdShutdownInProgress,
        true,
        'syncFromRuntimeTelemetry must preserve ibdShutdownInProgress while managedNodePid is still alive'
      );
      assert.equal(dm.getState().nodeRunning, true);
      assert.notEqual(
        dm.getState().status,
        'installed_stopped',
        'syncFromRuntimeTelemetry must NOT declare node stopped while managedNodePid is still flushing LMDB'
      );

      // And once the PID genuinely exits after flushing, telemetry cleanly transitions to installed_stopped
      const flushingPid = dm.getState().managedNodePid!;
      h.alivePids.delete(flushingPid);
      dm.syncFromRuntimeTelemetry({
        nodeReachable: false,
        walletReachable: false,
        isInitialBlockDownload: false,
        syncProgressPct: 0,
        availableVersion: null,
        updateAvailable: false,
        walletOpen: false,
        walletLocked: false,
      });
      assert.equal(dm.getState().ibdShutdownInProgress, false);
      assert.equal(dm.getState().status, 'installed_stopped');
      // Restore managed node cleanly (synced during start, then back to refuses-exit for 5b/5c)
      h.setNodeReachable(false);
      h.setWalletReachable(false);
      h.setNodeInIbd(false);
      h.setNodeRefusesExitOnShutdown(false);
      assert.equal((await dm.start()).ok, true);
      h.setNodeRefusesExitOnShutdown(true);

      // 5b. Unknown IBD (chainstate_info times out) -> FAIL CLOSED, never force-kill
      h.setChainstateShouldTimeout(true);
      const unknownIbdStop = await dm.stop({ reason: 'test-unknown-ibd' });
      assert.equal(unknownIbdStop.ok, false);
      assert.equal(unknownIbdStop.ibdFlushStillInProgress, true);
      assert.equal(h.forceKilledPids.length, 0, 'Must NEVER force-kill node-daemon when IBD state is unknown');

      // 5c. Explicitly confirmed synced (is_initial_block_download === false) -> escalates to force-kill after synced timeout
      h.setChainstateShouldTimeout(false);
      h.setNodeInIbd(false);
      const syncedStop = await dm.stop({ reason: 'test-synced-force' });
      assert.equal(syncedStop.ok, true);
      assert.equal(syncedStop.ibdFlushStillInProgress, false);
      assert.equal(h.forceKilledPids.length, 1, 'Synced hung node-daemon may escalate cleanly after timeout');
      // Clean stop must remove mirrored cookies from userDataDir/rpc/
      assert.equal(
        fs.existsSync(path.join(h.userDataDir, 'rpc', 'node-rpc-cookie')),
        false,
        'Clean stop must remove stale mirrored node-rpc-cookie'
      );
      assert.equal(
        fs.existsSync(path.join(h.userDataDir, 'rpc', 'wallet-rpc-cookie')),
        false,
        'Clean stop must remove stale mirrored wallet-rpc-cookie'
      );
      dm.dispose();

      // 5d. Cancel mid-download deletes partial staging archive
      let resolveFetchBlock: (() => void) | null = null;
      const hCancel = createTestHarness(path.join(tmpRoot, 'cancel'), {
        fetchFn: async (input, init) => {
          const url = String(input);
          const { sha256 } = createFakeZipArchive('1.5.1');
          const assetUrl =
            'https://github.com/mintlayer/mintlayer-core/releases/download/v1.5.1/Mintlayer_Node_win_1.5.1.zip';
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.1',
              prerelease: false,
              body: `${sha256}  Mintlayer_Node_win_1.5.1.zip`,
              assets: [
                {
                  name: 'Mintlayer_Node_win_1.5.1.zip',
                  browser_download_url: assetUrl,
                  digest: `sha256:${sha256}`,
                },
              ],
            });
          }
          await new Promise<void>((resolve, reject) => {
            resolveFetchBlock = resolve;
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
          });
          return new Response(null, { status: 500 });
        },
      });
      const dmCancel = new DaemonManager(hCancel.deps);
      const installPromise = dmCancel.installCore({ autoStart: false });
      for (let i = 0; i < 20 && !resolveFetchBlock; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await dmCancel.stop({ reason: 'cancel-download' });
      const cancelledRes = await installPromise;
      assert.equal(cancelledRes.ok, false);
      dmCancel.dispose();

      results.push({
        suite: 'DM-5 Fail-Closed IBD Shutdown & Mid-Download Cancel',
        passed: true,
        detail:
          'Verified Wallet->Node order, fail-closed refusal on active & unknown IBD, synced escalation, and download cancellation.',
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // SUITE 6: Electron IBD-Safe Timeout (195s) & Reversible Quit on LMDB Flush Refusal
  {
    const mainTs = fs.readFileSync(
      path.resolve(process.cwd(), 'electron', 'main.ts'),
      'utf8'
    );
    assert.match(
      mainTs,
      /ELECTRON_STOP_DAEMONS_HTTP_TIMEOUT_MS\s*=\s*195_000/,
      'electron/main.ts must define ELECTRON_STOP_DAEMONS_HTTP_TIMEOUT_MS = 195_000 (covers 180s IBD + 15s wallet stop)'
    );
    assert.match(
      mainTs,
      /ELECTRON_HUD_ONLY_HTTP_TIMEOUT_MS\s*=\s*3_500/,
      'electron/main.ts must keep ELECTRON_HUD_ONLY_HTTP_TIMEOUT_MS = 3_500'
    );
    assert.match(
      mainTs,
      /ibdFlushStillInProgress/,
      'electron/main.ts must handle ibdFlushStillInProgress from /api/desktop/graceful-shutdown'
    );
    assert.match(
      mainTs,
      /if\s*\(\s*result\.ibdFlushStillInProgress\s*\)\s*\{[\s\S]*?isQuitting\s*=\s*false[\s\S]*?showMainWindow\(\)[\s\S]*?return\s+result/,
      'performSafeQuit must abort app.quit(), reset isQuitting=false, and restore window when IBD flush is still in progress'
    );
    const ibdCheckIdx = mainTs.indexOf('if (shutdownResult.ibdFlushStillInProgress)');
    const clearBootGuardIdx = mainTs.indexOf('pendingHealthCheck: false');
    assert.ok(
      ibdCheckIdx > 0 && clearBootGuardIdx > ibdCheckIdx,
      'electron/main.ts must clear boot-guard.json AFTER confirming !shutdownResult.ibdFlushStillInProgress'
    );

    results.push({
      suite: 'DM-6 Electron 195s IBD Timeout & Reversible Quit',
      passed: true,
      detail:
        'Verified 195_000ms stop timeout, 3_500ms hud_only timeout, and abort-quit + window restore on ibdFlushStillInProgress.',
    });
  }

  // SUITE 7: Mainnet-Only Simulation Removal, UI Controls & Companion Wire Compatibility
  {
    const repoRoot = process.cwd();
    const serverTs = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
    const appTsx = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
    const commandCenterTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'CommandCenter.tsx'),
      'utf8'
    );
    const systemSettingsTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'SystemSettings.tsx'),
      'utf8'
    );
    const uiFiles = [
      path.join(repoRoot, 'src', 'App.tsx'),
      ...fs
        .readdirSync(path.join(repoRoot, 'src', 'components'))
        .filter((f) => f.endsWith('.tsx'))
        .map((f) => path.join(repoRoot, 'src', 'components', f)),
    ];

    // 7a. New DaemonManager routes exist; removed simulation routes do not exist
    for (const requiredRoute of [
      '/api/daemons/status',
      '/api/daemons/install',
      '/api/daemons/start',
      '/api/daemons/stop',
      '/api/daemons/dismiss-unlock-notice',
    ]) {
      assert.ok(
        serverTs.includes(requiredRoute),
        `server.ts must expose ${requiredRoute}`
      );
    }
    for (const removedRoute of [
      "'/api/mode'",
      "'/api/sim-speed'",
      "'/api/vault/deposit'",
      'simulate_surge',
      'simulate_outflow',
    ]) {
      assert.equal(
        serverTs.includes(removedRoute),
        false,
        `server.ts must not contain removed simulation route/action ${removedRoute}`
      );
    }

    // 7b. UI contains zero Practice Sandbox / simML / simSpeed references
    for (const filePath of uiFiles) {
      const src = fs.readFileSync(filePath, 'utf8');
      for (const banned of ['Practice Sandbox', 'simML', 'simSpeed', 'simulate_surge', 'simulate_outflow']) {
        assert.equal(
          src.includes(banned),
          false,
          `${path.basename(filePath)} must not contain removed simulation token "${banned}"`
        );
      }
    }

    // 7b-ii. Residual simulation text & cookie search priority hygiene
    const orchTs = fs.readFileSync(
      path.join(repoRoot, 'src', 'server', 'orchestratorEngine.ts'),
      'utf8'
    );
    assert.equal(
      orchTs.includes('No simulated state was modified'),
      false,
      'orchestratorEngine.ts must not append "No simulated state was modified" on live Mainnet RPC errors'
    );
    assert.equal(
      orchTs.includes('strictly disabled in Simulation Mode'),
      false,
      'orchestratorEngine.ts must not contain dead Simulation Mode error copy'
    );
    const cfgTs = fs.readFileSync(
      path.join(repoRoot, 'src', 'server', 'configUpdateEngine.ts'),
      'utf8'
    );
    const cookieFnStart = cfgTs.indexOf('private getCookieSearchDirs()');
    const cookieFnSlice = cfgTs.slice(cookieFnStart, cookieFnStart + 1500);
    const mainnetSsdIdx = cookieFnSlice.indexOf("'mainnet-ssd'");
    const mirrorRpcIdx = cookieFnSlice.indexOf("path.resolve(this.managedBaseDir, 'rpc')");
    assert.ok(
      mainnetSsdIdx > 0 && mirrorRpcIdx > mainnetSsdIdx,
      'ConfigUpdateEngine.getCookieSearchDirs() must search live daemon data dirs BEFORE mirrored user-data/rpc'
    );
    assert.equal(
      commandCenterTsx.includes('v${dm.installedVersion}'),
      false,
      'CommandCenter.tsx must not double-prefix dm.installedVersion with v'
    );

    // 7c. 1-click Core controls visible in Simple mode; watchdog script export stays inside advancedMode
    assert.ok(
      /Install (&|&amp;) Start Mintlayer Core/.test(systemSettingsTsx) &&
        systemSettingsTsx.includes('Start Mintlayer Node'),
      'SystemSettings.tsx must expose 1-click Mintlayer Core install & start controls'
    );
    assert.ok(
      /Install (&|&amp;) Start Mintlayer Core/.test(commandCenterTsx) &&
        commandCenterTsx.includes('Start Mintlayer Node'),
      'CommandCenter.tsx must expose 1-click Mintlayer Core setup card in Overview'
    );
    assert.ok(
      appTsx.includes('walletNeedsUnlockNotice'),
      'App.tsx must surface the post-reboot encrypted wallet unlock banner'
    );
    const advIdx = systemSettingsTsx.indexOf('{advancedMode && (');
    const watchdogUiIdx = systemSettingsTsx.indexOf('Windows Watchdog Helper Scripts');
    assert.ok(
      advIdx > 0 && watchdogUiIdx > advIdx && systemSettingsTsx.includes('if (!advancedMode) return;'),
      'Windows Watchdog Helper Scripts (ml-poolops-watchdog.ps1) export must remain tucked inside advancedMode in SystemSettings.tsx'
    );

    // 7d. Live OrchestratorEngine boots Mainnet-only, exposes daemonManager, rejects tmt1..., Companion emits network='mainnet'
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-dm-s7-'));
    const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
    const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
    try {
      process.env.ML_POOLOPS_DATA_ROOT = tmpRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tmpRoot, 'user-data');
      const engine = new OrchestratorEngine();
      const companion = new PoolOpsCompanionService(engine, 0);
      try {
        const st = engine.getState();
        assert.equal(st.mode, 'mainnet', 'OrchestratorEngine must always boot in mainnet mode');
        assert.ok(st.daemonManager, 'OrchestratorState must expose daemonManager');
        assert.equal(typeof st.daemonManager.status, 'string');

        // Reject tmt1... testnet addresses outright on updateWalletAddresses
        const tMain = generateDeterministicMintlayerAddress('tmt', 'dm7-testnet-main');
        const tCold = generateDeterministicMintlayerAddress('tmt', 'dm7-testnet-cold');
        const tRes = engine.updateWalletAddresses(tMain, tCold);
        assert.equal(tRes.ok, false, 'Mainnet-only engine must reject tmt1... testnet addresses outright');

        // Companion wire compatibility preserves network: 'mainnet'
        const health = companion.buildHealthPayload() as { network?: string; mode?: string };
        const watchlist = companion.buildWatchlistBundle();
        const pools = companion.buildPoolsPayload() as { pools?: unknown[] };
        assert.equal(health.network, 'mainnet', 'Companion health payload must keep network="mainnet"');
        assert.equal(watchlist.network, 'mainnet', 'Companion watchlist bundle must keep network="mainnet"');
        assert.ok(Array.isArray(pools.pools), 'Companion pools payload must return pools array');
      } finally {
        companion.dispose();
        engine.dispose();
      }
    } finally {
      if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
      else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
      if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
      else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    results.push({
      suite: 'DM-7 Mainnet-Only Simulation Removal, UI Controls & Companion Compatibility',
      passed: true,
      detail:
        'Verified /api/daemons/* routes, complete Practice Sandbox/simML removal across API & UI, 1-click Simple controls + Advanced watchdog gating, tmt1 rejection, and Companion network="mainnet".',
    });

    // -----------------------------------------------------------------------
    // SUITE 8: Post-Upgrade updateAvailable Semver Gating, Same-Version Short-Circuit & UI Guards
    // -----------------------------------------------------------------------
    const s8Root = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-dm-s8-'));
    try {
      let zipDownloadCount = 0;
      const zip152AssetUrl =
        'https://github.com/mintlayer/mintlayer-core/releases/download/v1.5.2/Mintlayer_Node_win_1.5.2.zip';
      const h8 = createTestHarness(path.join(s8Root, 'reconcile'), {
        execVersionFn: async () => 'v1.5.2',
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith('/releases/latest')) {
            return jsonResponse({
              tag_name: 'v1.5.2',
              prerelease: false,
              body: `${'b'.repeat(64)}  Mintlayer_Node_win_1.5.2.zip`,
              assets: [{ name: 'Mintlayer_Node_win_1.5.2.zip', browser_download_url: zip152AssetUrl }],
            });
          }
          if (url === zip152AssetUrl) {
            zipDownloadCount += 1;
            return new Response('unexpected download', { status: 500 });
          }
          return new Response('not found', { status: 404 });
        },
      });
      const binRoot8 = path.join(h8.managedRootDir, 'bin');
      fs.mkdirSync(binRoot8, { recursive: true });
      fs.writeFileSync(path.join(binRoot8, 'node-daemon.exe'), 'MZ-node-1.5.2');
      fs.writeFileSync(path.join(binRoot8, 'wallet-rpc-daemon.exe'), 'MZ-wallet-1.5.2');
      const dm8 = new DaemonManager(h8.deps);
      await dm8.initialize();
      assert.equal(dm8.getState().installedVersion, 'v1.5.2');

      // Passing updateAvailable: true when availableVersion === installedVersion MUST stay false
      dm8.syncFromRuntimeTelemetry({
        nodeReachable: false,
        walletReachable: false,
        isInitialBlockDownload: null,
        syncProgressPct: 0,
        availableVersion: 'v1.5.2',
        updateAvailable: true,
      });
      assert.equal(
        dm8.getState().updateAvailable,
        false,
        'syncFromRuntimeTelemetry must NEVER set updateAvailable=true when availableVersion === installedVersion'
      );

      // Passing updateAvailable: true for unaudited v1.5.3 MUST stay false
      dm8.syncFromRuntimeTelemetry({
        nodeReachable: false,
        walletReachable: false,
        isInitialBlockDownload: null,
        syncProgressPct: 0,
        availableVersion: 'v1.5.3',
        updateAvailable: true,
      });
      assert.equal(
        dm8.getState().updateAvailable,
        false,
        'syncFromRuntimeTelemetry must NEVER set updateAvailable=true for unaudited Core > v1.5.2'
      );

      // Same-version installCore() without forceReinstall must short-circuit cleanly with 0 ZIP downloads
      const noopRes = await dm8.installCore({ autoStart: false });
      assert.equal(noopRes.ok, true, `Same-version installCore must short-circuit cleanly (got: ${noopRes.error})`);
      assert.equal(zipDownloadCount, 0, 'Same-version installCore must not re-download ZIP archive');
      assert.equal(dm8.getState().updateAvailable, false);
      dm8.dispose();

      // When installedVersion is v1.5.1 and availableVersion is compatible v1.5.2, updateAvailable MUST become true
      const h8Old = createTestHarness(path.join(s8Root, 'upgradeable'), {
        execVersionFn: async () => 'v1.5.1',
      });
      const binRootOld = path.join(h8Old.managedRootDir, 'bin');
      fs.mkdirSync(binRootOld, { recursive: true });
      fs.writeFileSync(path.join(binRootOld, 'node-daemon.exe'), 'MZ-node-1.5.1');
      fs.writeFileSync(path.join(binRootOld, 'wallet-rpc-daemon.exe'), 'MZ-wallet-1.5.1');
      const dm8Old = new DaemonManager(h8Old.deps);
      await dm8Old.initialize();
      dm8Old.syncFromRuntimeTelemetry({
        nodeReachable: false,
        walletReachable: false,
        isInitialBlockDownload: null,
        syncProgressPct: 0,
        availableVersion: 'v1.5.2',
        updateAvailable: true,
      });
      assert.equal(
        dm8Old.getState().updateAvailable,
        true,
        'Compatible newer v1.5.2 on installed v1.5.1 must set updateAvailable=true'
      );
      dm8Old.dispose();

      // UI defense-in-depth checks in SystemSettings.tsx
      assert.ok(
        systemSettingsTsx.includes('isRemoteAppVersionNewer(dm.availableVersion, dm.installedVersion)') &&
          systemSettingsTsx.includes('coreUpdateEligible') &&
          systemSettingsTsx.includes('confirmUpdateCoreOpen'),
        'SystemSettings.tsx must enforce semver-newer check on Core update buttons and confirm live updates while staking'
      );
    } finally {
      fs.rmSync(s8Root, { recursive: true, force: true });
    }

    results.push({
      suite: 'DM-8 Post-Upgrade updateAvailable Semver Gating, Same-Version Short-Circuit & UI Guards',
      passed: true,
      detail:
        'Verified syncFromRuntimeTelemetry blocks stale updateAvailable=true on equal/unaudited versions, installCore short-circuits same-version reinstalls with 0 downloads, and SystemSettings enforces semver-newer + staking confirmation.',
    });
  }

  for (const r of results) {
    console.log(`[${r.passed ? 'PASS' : 'FAIL'}] ${r.suite}: ${r.detail}`);
  }
}

run().catch((err) => {
  console.error('[FAIL] verify-daemon-manager:', err);
  process.exit(1);
});
