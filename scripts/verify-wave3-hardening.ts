import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MINTLAYER_HRP_BYTE_LENGTHS,
  generateDeterministicMintlayerAddress,
  generateLegacyDeterministicMintlayerAddress,
  validateMintlayerAddress,
} from '../src/shared/bech32.ts';
import {
  PoolOpsCompanionService,
  sanitizeCompanionErrorMessage,
  sanitizeSseEventId,
} from '../src/server/companionInterop.ts';
import {
  ConfigUpdateEngine,
  parseLoopbackUrl,
  resolveSafeManagedBinaryCandidates,
} from '../src/server/configUpdateEngine.ts';
import { parseDecimalToAtoms } from '../src/server/mintlayerRpc.ts';
import {
  ATOMS_PER_ML,
  MAINNET_FINAL_SUPPLY_ML,
  OPTIMAL_POOL_SATURATION_CAP_ML,
  OrchestratorEngine,
  computeEffectivePoolBalanceAtoms,
  computeEffectivePoolBalanceMl,
  computeEffectiveYieldEfficiencyRatio,
  computePoolSaturationPercent,
  validateLocalLoopbackBindAddress,
} from '../src/server/orchestratorEngine.ts';
import { runShareabilityScan } from '../src/server/shareabilityScanner.ts';
import { escapeSafeCsvCell } from '../src/server/stakingSafeguards.ts';
import {
  LocalUserDataStore,
  parseWindowsUserSid,
  resolveSystem32Binary,
  writeJsonAtomically,
} from '../src/server/userDataStore.ts';
import {
  MAINNET_CORE_SEED_SEPARATION_NOTICE,
  MAINNET_REGISTRY_BUNDLE_SCHEMA,
  VaultCryptoManager,
  dpapiProtectUtf8,
  dpapiProtectUtf8Async,
  dpapiUnprotectUtf8Async,
  dpapiUnprotectUtf8WithMeta,
  resolveWindowsPowerShellPath,
} from '../src/server/vaultCrypto.ts';

// Minimal Bech32m encoder to synthesize exact-length test vectors for arbitrary HRPs
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32M_CONST = 0x2bc830a3;

function polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((b >>> i) & 1) chk ^= GEN[i];
    }
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) out.push(hrp.charCodeAt(i) >>> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i += 1) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function encodeBech32mBytes(hrp: string, payload: Uint8Array): string {
  const data5: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of payload) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data5.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) {
    data5.push((acc << (5 - bits)) & 31);
  }
  const values = hrpExpand(hrp).concat(data5).concat([0, 0, 0, 0, 0, 0]);
  const mod = polymod(values) ^ BECH32M_CONST;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    checksum.push((mod >>> (5 * (5 - i))) & 31);
  }
  return `${hrp}1${data5
    .concat(checksum)
    .map((d) => BECH32_CHARSET[d])
    .join('')}`;
}

function unlockMainnetGates(engine: OrchestratorEngine, mainAddr: string, coldAddr: string): void {
  const res = engine.updateWalletAddresses(mainAddr, coldAddr);
  assert.equal(res.ok, true, `updateWalletAddresses failed: ${res.error}`);
  const pkg = engine.vaultCrypto.revealBackupPayloadForUser();
  engine.markBackupExported();
  const [idxA, idxB] = engine.getState().vault.spotCheckIndices;
  const spot = engine.verifyBackupSpotCheck(
    pkg.words[idxA - 1],
    pkg.words[idxB - 1],
    pkg.checksumSha256.slice(0, 6)
  );
  assert.equal(spot.verified, true, 'Spot-check verification must pass');
}

async function waitForHttpServer(port: number, token: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: {
          'X-PoolOps-Desktop-Token': token,
        },
      });
      if (res.status === 200) return;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Embedded server on 127.0.0.1:${port} did not become ready within ${timeoutMs}ms`);
}

async function runWave3HardeningSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-wave3-server-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevNodeRpc = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletRpc = process.env.MINTLAYER_WALLET_RPC_URL;

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: Cross-App #4 / P2-6 — Exact Mintlayer Core Saturation Math & Companion Export
    // -------------------------------------------------------------------------
    {
      const referenceFinalSupplyAtoms = 600_000_000n * ATOMS_PER_ML;
      const vectors: Array<{ pledgeMl: bigint; poolMl: bigint; expectedAtoms: bigint }> = [
        { pledgeMl: 40_000n, poolMl: 200_000n, expectedAtoms: 18_679_146_570_104_142n },
        { pledgeMl: 80_000n, poolMl: 200_000n, expectedAtoms: 18_735_220_536_467_646n },
        { pledgeMl: 150_000n, poolMl: 200_000n, expectedAtoms: 18_773_381_985_798_363n },
        { pledgeMl: 200_000n, poolMl: 200_000n, expectedAtoms: 18_753_911_858_588_813n },
      ];
      for (const vec of vectors) {
        const actual = computeEffectivePoolBalanceAtoms(
          vec.pledgeMl * ATOMS_PER_ML,
          vec.poolMl * ATOMS_PER_ML,
          referenceFinalSupplyAtoms
        );
        assert.equal(
          actual,
          vec.expectedAtoms,
          `Core saturation vector mismatch for ${vec.pledgeMl}/${vec.poolMl}: expected ${vec.expectedAtoms}, got ${actual}`
        );
      }

      assert.equal(MAINNET_FINAL_SUPPLY_ML, 599_990_800);
      assert.equal(OPTIMAL_POOL_SATURATION_CAP_ML, 599_990.8);
      assert.equal(computePoolSaturationPercent(599_990.8), 100);
      const oversatPct = computePoolSaturationPercent(660_000);
      assert.ok(
        oversatPct > 105 && oversatPct < 111,
        `Oversaturation percent must remain unclamped above 100% (got ${oversatPct})`
      );
      const effMlSample = computeEffectivePoolBalanceMl(40_000, 200_000);
      assert.ok(
        effMlSample > 186_700 && effMlSample < 186_900,
        `computeEffectivePoolBalanceMl(40k, 200k) should be ~186,791 ML (got ${effMlSample})`
      );
      const effLowPledge = computeEffectiveYieldEfficiencyRatio(40_000, 200_000);
      const effHighPledge = computeEffectiveYieldEfficiencyRatio(150_000, 200_000);
      assert.ok(
        effLowPledge > 0.9 && effLowPledge < effHighPledge && effHighPledge < 1,
        `Pledge-weighted efficiency ratio must increase with operator pledge (${effLowPledge} vs ${effHighPledge})`
      );

      // Verify Companion /api/poolops/v1/pools exports real pledge-weighted fields & distinct operator_address
      const s1DataDir = path.join(tempRoot, 'suite1-user-data');
      process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = s1DataDir;
      const engine = new OrchestratorEngine();
      const companion = new PoolOpsCompanionService(engine, 3000);
      try {
        const mainAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-s1-main');
        const coldAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-s1-cold');
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);

        const payload = companion.buildPoolsPayload() as {
          pools: Array<{
            operator_address: string;
            total_staked_ml: number;
            effective_balance_ml: number;
            saturation_pct: number;
            saturation_percent: number;
            effective_yield_efficiency_ratio: number;
            effective_apy_percent: number;
          }>;
        };
        assert.ok(payload.pools.length >= 1);
        const p0 = payload.pools[0];
        assert.notEqual(
          p0.operator_address.toLowerCase(),
          mainAddr.toLowerCase(),
          'operator_address must never export mainWalletDepositAddress'
        );
        assert.ok(
          p0.effective_balance_ml > 0 && p0.effective_balance_ml < p0.total_staked_ml,
          `Pledge-weighted effective_balance_ml (${p0.effective_balance_ml}) must be strictly less than total_staked_ml (${p0.total_staked_ml})`
        );
        assert.equal(p0.saturation_pct, p0.saturation_percent);
        assert.ok(
          p0.effective_yield_efficiency_ratio > 0 && p0.effective_yield_efficiency_ratio <= 1,
          'effective_yield_efficiency_ratio must be in (0, 1]'
        );
        assert.ok(p0.effective_apy_percent > 0, 'Active pool APY must be > 0');
      } finally {
        companion.dispose();
        engine.dispose();
      }

      results.push({
        suite: 'Cross-App #4 / P2-6 Pledge-Weighted Effective Pool Balance & Companion Export',
        detail:
          'Matched all 4 Mintlayer Core effective_pool_balance.rs BigInt test vectors to the exact atom, preserved unclamped saturationPct above 599,990.8 ML, and verified Companion pools export.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Cross-App #5 / P2-7 — Strict Per-HRP Bech32m Byte Lengths
    // -------------------------------------------------------------------------
    {
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mtc, [21]);
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mpool, [32]);
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mdelg, [32]);
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mmltk, [32]);
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mordr, [32]);
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mvrfpk, [33]);
      assert.deepEqual(MINTLAYER_HRP_BYTE_LENGTHS.mptc, [34, 35]);

      const validMtc = generateDeterministicMintlayerAddress('mtc', 'wave3-bech32-mtc');
      const validMpool = generateDeterministicMintlayerAddress('mpool', 'wave3-bech32-pool');
      const validMdelg = generateDeterministicMintlayerAddress('mdelg', 'wave3-bech32-delg');
      const validMmltk = generateDeterministicMintlayerAddress('mmltk', 'wave3-bech32-token');
      const validMordr = generateDeterministicMintlayerAddress('mordr', 'wave3-bech32-order');
      const legacyPool = generateLegacyDeterministicMintlayerAddress('mpool', 'wave3-legacy-pool');

      assert.equal(validateMintlayerAddress(validMtc, ['mtc']).payloadByteLength, 21);
      assert.equal(validateMintlayerAddress(validMpool, ['mpool']).payloadByteLength, 32);
      assert.equal(validateMintlayerAddress(validMdelg, ['mdelg']).payloadByteLength, 32);
      assert.equal(validateMintlayerAddress(validMmltk, ['mmltk']).payloadByteLength, 32);
      assert.equal(validateMintlayerAddress(validMordr, ['mordr']).payloadByteLength, 32);

      // Legacy 21-byte mpool must fail strict 32-byte Mintlayer Core validation
      const legacyCheck = validateMintlayerAddress(legacyPool, ['mpool']);
      assert.equal(
        legacyCheck.valid,
        false,
        '21-byte legacy mpool1 address must be rejected by strict 32-byte per-HRP validation'
      );

      // Synthesize checksum-valid wrong-length & exact-length addresses
      const wrongLenMtc32 = encodeBech32mBytes('mtc', crypto.randomBytes(32));
      const wrongLenPool31 = encodeBech32mBytes('mpool', crypto.randomBytes(31));
      const validVrf33 = encodeBech32mBytes('mvrfpk', crypto.randomBytes(33));
      const validPtc34 = encodeBech32mBytes('mptc', crypto.randomBytes(34));
      const validPtc35 = encodeBech32mBytes('mptc', crypto.randomBytes(35));
      const wrongPtc32 = encodeBech32mBytes('mptc', crypto.randomBytes(32));

      assert.equal(validateMintlayerAddress(wrongLenMtc32, ['mtc']).valid, false);
      assert.equal(validateMintlayerAddress(wrongLenPool31, ['mpool']).valid, false);
      assert.equal(validateMintlayerAddress(validVrf33, ['mvrfpk']).valid, true);
      assert.equal(validateMintlayerAddress(validPtc34, ['mptc']).valid, true);
      assert.equal(validateMintlayerAddress(validPtc35, ['mptc']).valid, true);
      assert.equal(validateMintlayerAddress(wrongPtc32, ['mptc']).valid, false);

      results.push({
        suite: 'Cross-App #5 / P2-7 Strict Per-HRP Bech32m Byte-Length Validation',
        detail:
          'Enforced exact Mintlayer Core payload lengths (21B mtc/tmt, 32B mpool/mdelg/mmltk/mordr, 33B mvrfpk, 34-35B mptc/mpkc) while preserving legacy deterministic generator.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: P2-1 & P2-2 — DPAPI v2 Entropy, Legacy Re-Seal, Win32 Fail-Closed, SID Regex & Mainnet .mlvault Schema
    // -------------------------------------------------------------------------
    {
      if (process.platform === 'win32') {
        const psPath = resolveWindowsPowerShellPath();
        const whoamiPath = resolveSystem32Binary('whoami.exe');
        const icaclsPath = resolveSystem32Binary('icacls.exe');
        const netshPath = resolveSystem32Binary('netsh.exe');
        const w32tmPath = resolveSystem32Binary('w32tm.exe');
        for (const p of [psPath, whoamiPath, icaclsPath, netshPath, w32tmPath]) {
          assert.ok(path.isAbsolute(p), `Expected absolute System32 path, got ${p}`);
          assert.ok(/system32/i.test(p), `Expected path under System32, got ${p}`);
        }
      }

      // Local/AD SID and Microsoft Entra ID (Azure AD) S-1-12-* SID parsing
      assert.equal(
        parseWindowsUserSid('DESKTOP\\alice S-1-5-21-1234567890-2345678901-3456789012-1001'),
        'S-1-5-21-1234567890-2345678901-3456789012-1001'
      );
      assert.equal(
        parseWindowsUserSid('AzureAD\\Alice S-1-12-1-3456789012-1234567890-987654321-1234567890'),
        'S-1-12-1-3456789012-1234567890-987654321-1234567890'
      );
      assert.equal(parseWindowsUserSid('invalid-output-without-sid'), null);

      if (process.platform === 'win32') {
        // Sync & async DPAPI v2 entropy round-trip
        const secret = `wave3-dpapi-v2-secret-${crypto.randomBytes(12).toString('hex')}`;
        const v2Blob = dpapiProtectUtf8(secret);
        assert.ok(v2Blob, 'dpapiProtectUtf8 must succeed on win32');
        const unsealedV2 = dpapiUnprotectUtf8WithMeta(v2Blob);
        assert.ok(unsealedV2);
        assert.equal(unsealedV2.value, secret);
        assert.equal(unsealedV2.usedLegacyNullEntropy, false);

        const v2AsyncBlob = await dpapiProtectUtf8Async(secret);
        assert.ok(v2AsyncBlob, 'dpapiProtectUtf8Async must succeed on win32');
        const unsealedAsync = await dpapiUnprotectUtf8Async(v2AsyncBlob);
        assert.equal(unsealedAsync, secret);

        // Legacy pre-Wave-3 $null-entropy DPAPI blob fallback + automatic v2 re-seal
        const legacyScript = [
          'Add-Type -AssemblyName System.Security',
          '$bytes = [System.Text.Encoding]::UTF8.GetBytes($env:ML_TEST_SECRET)',
          '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
          '[Console]::Out.Write([Convert]::ToBase64String($enc))',
        ].join('; ');
        const legacyNullBlob = execFileSync(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-Command', legacyScript],
          {
            encoding: 'utf8',
            windowsHide: true,
            env: { ...process.env, ML_TEST_SECRET: secret },
          }
        ).trim();
        const unsealedLegacy = dpapiUnprotectUtf8WithMeta(legacyNullBlob);
        assert.ok(unsealedLegacy, 'Pre-Wave-3 null-entropy DPAPI blob must still unseal gracefully');
        assert.equal(unsealedLegacy.value, secret);
        assert.equal(unsealedLegacy.usedLegacyNullEntropy, true);

        // Verify VaultCryptoManager fails closed on win32 if persisted vault claims non-DPAPI keyProtection
        const failClosedDir = path.join(tempRoot, 'dpapi-fail-closed');
        const vcmInit = new VaultCryptoManager(failClosedDir, null);
        const persisted = vcmInit.exportPersistedVaultFile(false, false);
        assert.equal(
          persisted.encryptedAtRestEnvelope.dpapiEntropyVersion,
          2,
          'Fresh Windows vault must be sealed with DPAPI v2 application entropy'
        );
        const downgradedRecord = {
          ...persisted,
          encryptedAtRestEnvelope: {
            ...persisted.encryptedAtRestEnvelope,
            keyProtection: 'OS-User-Isolated AES-256-GCM (Windows DPAPI on Win11)' as const,
            dpapiProtectedKeyBase64: undefined,
          },
        };
        const vcmDowngraded = new VaultCryptoManager(failClosedDir, downgradedRecord);
        assert.equal(
          vcmDowngraded.hasPersistedVaultRecoveryError(),
          true,
          'Win32 must fail closed when persisted vault attempts non-DPAPI downgrade'
        );
      }

      // Mainnet .mlvault schema clarity (P2-2): omit 128-word simulation practice phrase in Mainnet mode
      const mainVaultDir = path.join(tempRoot, 'mainnet-mlvault-schema');
      const vcm = new VaultCryptoManager(mainVaultDir, null);
      const simWords = vcm.revealBackupPayloadForUser().words;
      assert.equal(simWords.length, 24);
      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-mlvault-main');
      const coldAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-mlvault-cold');
      const hotAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-mlvault-hot');
      const delgOwner = generateDeterministicMintlayerAddress('mtc', 'wave3-mlvault-delg-owner');
      const pass = 'Wave3-Strong-Passphrase!2026';

      // First export Simulation v1 bundle to verify backward compatibility
      const simBundle = await vcm.createEncryptedBundleAsync(pass, coldAddr, mainAddr, true, []);
      const simVerify = await vcm.verifyEncryptedBundleAsync(simBundle.bundleJson, pass);
      assert.equal(simVerify.verified, true, `Simulation v1 bundle failed verify: ${simVerify.message}`);

      // Switch context to Live Mainnet and export clean v2 registry-only bundle
      vcm.setLiveMainnetContext(true, hotAddr, delgOwner);
      const mainnetBundle = await vcm.createEncryptedBundleAsync(pass, coldAddr, mainAddr, true, [
        {
          label: 'Pool #01',
          poolAddress: generateDeterministicMintlayerAddress('mpool', 'wave3-mlvault-pool-1'),
          status: 'STAKING_ACTIVE',
          pledgeMl: 40_000,
          selfDelegationMl: 100,
          coldDecommissionAddress: coldAddr,
        },
      ]);
      const parsedEnv = JSON.parse(mainnetBundle.bundleJson) as {
        schema?: string;
        format?: string;
        containsMnemonic?: boolean;
        coreSeedNotice?: string;
      };
      assert.equal(parsedEnv.schema, MAINNET_REGISTRY_BUNDLE_SCHEMA);
      assert.equal(parsedEnv.containsMnemonic, false);
      assert.equal(parsedEnv.coreSeedNotice, MAINNET_CORE_SEED_SEPARATION_NOTICE);
      const recoveryText = mainnetBundle.recoverySheetText || '';
      assert.ok(
        recoveryText.includes('MAINNET HOT WALLET SEED SEPARATION NOTICE') &&
          recoveryText.includes('24-word BIP-39'),
        'Mainnet RECOVERY_INSTRUCTIONS.txt must include Core BIP-39 seed separation notice'
      );
      assert.equal(
        recoveryText.includes(simWords.join(' ')),
        false,
        'Mainnet RECOVERY_INSTRUCTIONS.txt must NOT contain simulation practice mnemonic words'
      );
      const mainnetVerify = await vcm.verifyEncryptedBundleAsync(
        mainnetBundle.bundleJson,
        pass
      );
      assert.equal(
        mainnetVerify.verified,
        true,
        `Mainnet v2 registry bundle verification failed: ${mainnetVerify.message}`
      );
      const wrongPassVerify = await vcm.verifyEncryptedBundleAsync(
        mainnetBundle.bundleJson,
        'Wrong-Passphrase-9999'
      );
      assert.equal(wrongPassVerify.verified, false, 'Wrong passphrase must fail verification');

      results.push({
        suite: 'P2-1 & P2-2 DPAPI v2 Entropy, Entra ID SIDs, Async Crypto & Mainnet .mlvault Schema',
        detail:
          'Verified absolute System32 paths, Entra ID S-1-12-* SIDs, DPAPI v2 entropy + legacy $null fallback, win32 non-DPAPI fail-closed, and Mainnet registry-only .mlvault omitting practice phrase.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: P2-8 & P3-4 — Tax Ledger Real tx_id/Fees, Deferred delegation_stake, Fail-Closed RPC & Persistent unbondingStartHeight
    // -------------------------------------------------------------------------
    {
      // BigInt 11-decimal atom parser precision
      assert.equal(parseDecimalToAtoms('599990.80000000001'), 59_999_080_000_000_001n);
      assert.equal(parseDecimalToAtoms({ decimal: '40000.12345678901' }), 4_000_012_345_678_901n);
      assert.equal(validateLocalLoopbackBindAddress('127.0.0.1:3034').ok, true);
      assert.equal(validateLocalLoopbackBindAddress('0.0.0.0:3034').ok, false);
      assert.equal(validateLocalLoopbackBindAddress('192.168.1.50:3034').ok, false);
      assert.equal(validateLocalLoopbackBindAddress('attacker.example.com:3034').ok, false);

      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-s4-main');
      const coldAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-s4-cold');
      const hotAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-s4-hot');
      const poolId = generateDeterministicMintlayerAddress('mpool', 'wave3-s4-pool');
      const delgId = generateDeterministicMintlayerAddress('mdelg', 'wave3-s4-delg');
      const createTxId = 'a1'.repeat(32);
      const stakeTxId = 'b2'.repeat(32);
      const harvestTxId = 'c3'.repeat(32);

      let mockTipHeight = 500_000;
      let poolCreated = false;
      let poolDecommissioned = false;
      let delgStakedAtoms = 0n;
      let omitNextWithdrawTxId = true;
      let delgBalanceDecimal = '0';

      const handleMockRpc = (req: http.IncomingMessage, res: http.ServerResponse) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          const rpc = JSON.parse(body || '{}') as { id?: number; method?: string; params?: Record<string, unknown> };
          const reply = (result: unknown) => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
          };
          switch (rpc.method) {
            case 'chainstate_info':
              reply({
                best_block_height: mockTipHeight,
                best_block_timestamp: { timestamp: Math.floor(Date.now() / 1000) },
                is_initial_block_download: false,
              });
              return;
            case 'chainstate_best_block_id':
              reply('00'.repeat(32));
              return;
            case 'p2p_get_peer_count':
              reply(12);
              return;
            case 'wallet_info':
              reply({ wallet_id: 'wave3-mock', locked: false });
              return;
            case 'wallet_sync':
              reply(null);
              return;
            case 'address_show':
              reply([{ address: hotAddr }]);
              return;
            case 'account_balance':
              reply({ coins: { decimal: '120000' } });
              return;
            case 'staking_status':
              reply('Staking');
              return;
            case 'staking_start':
              reply(null);
              return;
            case 'staking_list_created_block_ids':
              reply([]);
              return;
            case 'staking_create_pool':
              poolCreated = true;
              reply({
                tx_id: createTxId,
                fees: { decimal: '0.175' },
                broadcasted: true,
              });
              return;
            case 'staking_list_pools':
              reply(
                poolCreated
                  ? [
                      {
                        pool_id: poolId,
                        staker_balance: { decimal: '40000' },
                        balance: { decimal: '140000' },
                        cost_per_block: { decimal: '2' },
                        margin_ratio_per_thousand: '3.5%',
                        decommission_destination: coldAddr,
                        decommissioned: poolDecommissioned,
                        creation_tx_id: createTxId,
                      },
                    ]
                  : []
              );
              return;
            case 'delegation_create':
              reply({ delegation_id: delgId, tx_id: 'd4'.repeat(32) });
              return;
            case 'delegation_stake':
              delgStakedAtoms = 250n * ATOMS_PER_ML;
              delgBalanceDecimal = '250';
              // Omit fee directly to exercise transaction_get receipt lookup!
              reply({ tx_id: stakeTxId });
              return;
            case 'transaction_get': {
              const txReq = String((rpc.params as Record<string, unknown> | undefined)?.transaction_id || '');
              if (txReq === stakeTxId) {
                reply({ tx_id: stakeTxId, fee: { decimal: '0.0425' } });
                return;
              }
              reply({ tx_id: txReq });
              return;
            }
            case 'delegation_list_ids':
              reply(
                delgStakedAtoms > 0n
                  ? [{ pool_id: poolId, delegation_id: delgId, balance: { decimal: delgBalanceDecimal } }]
                  : []
              );
              return;
            case 'delegation_withdraw':
              if (omitNextWithdrawTxId) {
                omitNextWithdrawTxId = false;
                // Intentionally omit tx_id and fee to prove Mainnet NEVER fabricates fake hashes/fees
                reply({});
              } else {
                reply({ tx_id: harvestTxId, fees: { decimal: '0.018' } });
              }
              return;
            default:
              reply(null);
          }
        });
      };

      const mockNodeRpcServer = http.createServer(handleMockRpc);
      const mockWalletRpcServer = http.createServer(handleMockRpc);
      await new Promise<void>((resolve) => mockNodeRpcServer.listen(0, '127.0.0.1', resolve));
      await new Promise<void>((resolve) => mockWalletRpcServer.listen(0, '127.0.0.1', resolve));
      const nodeRpcPort = (mockNodeRpcServer.address() as { port: number }).port;
      const walletRpcPort = (mockWalletRpcServer.address() as { port: number }).port;

      const s4DataDir = path.join(tempRoot, 'suite4-user-data');
      process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = s4DataDir;
      process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${nodeRpcPort}`;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${walletRpcPort}`;

      // Keep Suite 4 strictly isolated from live public indexer/GitHub calls when running online (e.g. GitHub Actions)
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(rawUrl)) {
          return origFetch(input, init);
        }
        throw new TypeError(`Offline mock in verify-wave3-hardening Suite 4 blocked external fetch: ${rawUrl}`);
      }) as typeof fetch;

      let engine: OrchestratorEngine | null = null;
      try {
        engine = new OrchestratorEngine();
        unlockMainnetGates(engine, mainAddr, coldAddr);
        const modeRes = engine.setMode('mainnet');
        assert.equal(modeRes.ok, true, `setMode mainnet failed: ${modeRes.error}`);
        await engine.syncLiveMainnetFromWalletRpc(true);

        // 1. Create Mainnet pool with deferred 250 ML self-delegation
        const createRes = await engine.createMainnetPoolConfirmed({
          count: 1,
          pledgeMl: 40_000,
          selfDelegationMl: 250,
          costPerBlockMl: 2,
          marginRatioPct: 3.5,
        });
        assert.equal(createRes.ok, true, `createMainnetPoolConfirmed failed: ${createRes.error}`);
        await engine.syncLiveMainnetFromWalletRpc(true);

        // 2. Harvest once WITHOUT tx_id from daemon (verify NO fabricated txHash)
        const pool = engine.getState().pools.find((p) => p.poolAddress === poolId);
        assert.ok(pool, 'Created Mainnet pool must be present');
        pool.selfDelegation.pendingRewardsMl = 12.5;
        pool.selfDelegation.lastHarvestAt = null;
        pool.selfDelegation.pendingHarvestTxId = null;
        const harvestNoTx = await engine.performPoolAction(pool.id, 'harvest_now');
        assert.equal(harvestNoTx.ok, true, `harvest_now #1 failed: ${harvestNoTx.error}`);

        // Harvest again WITH real tx_id and actual fee
        pool.selfDelegation.pendingRewardsMl = 8.25;
        pool.selfDelegation.lastHarvestAt = null;
        pool.selfDelegation.pendingHarvestTxId = null;
        const harvestWithTx = await engine.performPoolAction(pool.id, 'harvest_now');
        assert.equal(harvestWithTx.ok, true, `harvest_now #2 failed: ${harvestWithTx.error}`);

        // Inspect persisted rewards.jsonl ledger
        const ledger = engine.userDataStore
          .readPersistedLedgerEvents()
          .filter((ev) => ev.unit === 'ML');
        const creationEv = ledger.find((e) => e.eventType === 'pool_creation');
        assert.ok(creationEv, 'pool_creation event must be persisted to rewards.jsonl');
        assert.equal(creationEv.txHash, createTxId, 'pool_creation must record real RPC tx_id');
        assert.equal(creationEv.feeMl, 0.175, 'pool_creation must record actual RPC fee, not 25 ML');

        const stakeEv = ledger.find((e) => e.eventType === 'delegation_stake');
        assert.ok(stakeEv, 'Deferred delegation_stake event must be logged to rewards.jsonl');
        assert.equal(stakeEv.txHash, stakeTxId, 'delegation_stake must record real RPC tx_id');
        assert.equal(
          stakeEv.feeMl,
          0.0425,
          'delegation_stake must resolve actual fee via transaction_get receipt'
        );

        const harvestEvents = ledger.filter((e) => e.eventType === 'reward_harvest');
        assert.equal(harvestEvents.length, 2, 'Both Mainnet reward harvests must be recorded');
        const harvestMissingTxEv = harvestEvents.find((e) => e.mlAmount === 12.5);
        assert.ok(harvestMissingTxEv);
        assert.equal(
          harvestMissingTxEv.txHash,
          '',
          'Mainnet tax ledger must NEVER fabricate a fake txHash or pending-harvest-* string'
        );
        assert.equal(harvestMissingTxEv.feeMl, 0, 'Unreported Mainnet fee must record 0, not hardcoded 0.01');

        const harvestRealTxEv = harvestEvents.find((e) => e.mlAmount === 8.25);
        assert.ok(harvestRealTxEv);
        assert.equal(harvestRealTxEv.txHash, harvestTxId);
        assert.equal(harvestRealTxEv.feeMl, 0.018);

        // 3. Persistent unbondingStartHeight across advancing tip syncs
        poolDecommissioned = true;
        mockTipHeight = 500_000;
        await engine.syncLiveMainnetFromWalletRpc(true);
        const afterDecomm1 = engine.getState().pools.find((p) => p.poolAddress === poolId);
        assert.ok(afterDecomm1);
        assert.equal(afterDecomm1.state, 'UNBONDING_LOCK');
        assert.equal(afterDecomm1.unbondingStartHeight, 500_000);
        assert.equal(afterDecomm1.unbondingBlocksRemaining, 7_200);

        mockTipHeight = 500_250;
        await engine.syncLiveMainnetFromWalletRpc(true);
        const afterDecomm2 = engine.getState().pools.find((p) => p.poolAddress === poolId);
        assert.ok(afterDecomm2);
        assert.equal(
          afterDecomm2.unbondingStartHeight,
          500_000,
          'unbondingStartHeight must persist across syncs and NEVER reset to latest tip'
        );
        assert.equal(
          afterDecomm2.unbondingBlocksRemaining,
          6_950,
          'unbondingBlocksRemaining must count down cleanly from persisted unbondingStartHeight'
        );

        // 4. Fail-closed non-loopback local RPC URL check
        process.env.MINTLAYER_WALLET_RPC_URL = 'http://192.168.1.99:3034';
        const failClosedProbe = await engine.probeLiveDaemonWallet();
        assert.equal(
          failClosedProbe.ok,
          false,
          'Non-loopback MINTLAYER_WALLET_RPC_URL must fail closed'
        );
        assert.ok(
          /non-loopback|refused/i.test(failClosedProbe.error || ''),
          `Expected non-loopback refusal error, got: ${failClosedProbe.error}`
        );

        // 5. Verify P2-9 live updater & startup block simulated setTimeout transitions in Mainnet mode
        engine.fullStackUpdateEngine.executeSafeCoreBinarySwap('v1.9.0', {
          reason: 'Should be blocked in Mainnet',
        });
        assert.equal(
          engine.fullStackUpdateEngine.getState().coreBinaryUpdate.phase,
          'idle_up_to_date',
          'FullStackUpdateEngine must refuse simulated swap timers in Live Mainnet mode'
        );
        engine.fullStackUpdateEngine.performRollbackToPrevious('Should be blocked in Mainnet');
        assert.equal(
          engine.fullStackUpdateEngine.getState().coreBinaryUpdate.phase,
          'idle_up_to_date',
          'FullStackUpdateEngine must refuse simulated rollback timers in Live Mainnet mode'
        );
        engine.fullStackUpdateEngine.applyAppSelfUpdate('v1.9.9');
        assert.equal(
          engine.fullStackUpdateEngine.getState().appSelfUpdate.status,
          'up_to_date',
          'FullStackUpdateEngine must refuse simulated app self-update timers in Live Mainnet mode'
        );
        engine.startupController.runFullStartupSequence('Should be blocked in Mainnet');
        assert.notEqual(
          engine.startupController.getState().phase,
          'verifying_binaries',
          'StartupController must refuse simulated startup timers in Live Mainnet mode'
        );
        engine.startupController.triggerGracefulRestart();
        assert.notEqual(
          engine.startupController.getState().phase,
          'shutting_down',
          'StartupController must refuse simulated restart timers in Live Mainnet mode'
        );
        engine.startupController.simulateNodeCrashRecovery();
        assert.notEqual(
          engine.startupController.getState().phase,
          'recovering_node_crash',
          'StartupController must refuse simulated crash recovery timers in Live Mainnet mode'
        );
      } finally {
        engine?.dispose();
        globalThis.fetch = origFetch;
        await new Promise<void>((resolve) => mockNodeRpcServer.close(() => resolve()));
        await new Promise<void>((resolve) => mockWalletRpcServer.close(() => resolve()));
      }

      results.push({
        suite: 'P2-8, P2-9 & P3-4 Tax Ledger Real tx_id/Fees, Deferred Stake, Persistent Unbonding & Fail-Closed RPC',
        detail:
          'Verified real tx_id + RPC/receipt fees, deferred delegation_stake logging, zero fabricated Mainnet hashes, persistent unbondingStartHeight (500,000 -> 6,950 rem), non-loopback RPC refusal, and live Mainnet setTimeout blocking.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: P2-9, P2-10, P3-2, P3-3 & Board #8 — Config Cookie/Bin Hygiene, Safeguards, 2.5 MB Bundle Scan, Atomic Writes, Companion Sanitization & Server CSP/Rate Limits
    // -------------------------------------------------------------------------
    {
      // 5a. ConfigUpdateEngine honest cookie detection + no bare PATH fallback + loopback URL guard
      const s5DataDir = path.join(tempRoot, 'suite5-config-user-data');
      const s5FakeBinDir = path.join(tempRoot, 'suite5-bin-test');
      fs.mkdirSync(path.join(s5FakeBinDir, 'v1.4.5'), { recursive: true });
      const fakeNodeExe = path.join(s5FakeBinDir, 'v1.4.5', 'node-daemon.exe');
      fs.writeFileSync(fakeNodeExe, 'stub', 'utf8');

      const candidates = resolveSafeManagedBinaryCandidates(s5FakeBinDir, 'node-daemon.exe');
      assert.deepEqual(candidates, [fakeNodeExe]);
      assert.equal(
        candidates.some((c) => !path.isAbsolute(c)),
        false,
        'Binary candidates must NEVER contain unqualified PATH binary names'
      );
      const emptyCandidates = resolveSafeManagedBinaryCandidates(
        path.join(tempRoot, 'nonexistent-bin-dir'),
        'node-daemon.exe'
      );
      assert.deepEqual(emptyCandidates, [], 'Missing bin dir must return empty list (zero PATH fallback)');

      assert.equal(parseLoopbackUrl('http://10.0.0.5:3030', 3030).rejectedNonLoopback, true);
      assert.equal(parseLoopbackUrl('http://user:pass@127.0.0.1:3030', 3030).rejectedNonLoopback, true);
      assert.equal(parseLoopbackUrl('http://127.0.0.1:3099', 3030).port, 3099);

      const cfgEngine = new ConfigUpdateEngine(
        () => {},
        () => {},
        s5DataDir
      );
      try {
        // When no cookie files exist on disk (in temp isolated dir; only assert if host has no Mintlayer cookie)
        const cfgSource = fs.readFileSync(
          path.join(repoRoot, 'src', 'server', 'configUpdateEngine.ts'),
          'utf8'
        );
        assert.equal(
          cfgSource.includes('nodeCookie.found || !envHasUserPass'),
          false,
          'configUpdateEngine.ts must NOT fabricate cookieDetected = true'
        );
        assert.equal(
          cfgSource.includes('candidates.push(binName)'),
          false,
          'configUpdateEngine.ts must NOT push unqualified binName PATH fallback'
        );
        const stBefore = cfgEngine.getState();
        if (!stBefore.nodeRpc.cookieDetected) {
          assert.equal(
            stBefore.nodeRpc.cookieFingerprint,
            '',
            'Missing node cookie must leave cookieFingerprint empty (no synthetic hash)'
          );
        }
      } finally {
        cfgEngine.dispose();
      }

      // 5b. StakingSafeguards OS hygiene + Cross-App #6 CSV whitespace formula escaping
      const safeguardsSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'server', 'stakingSafeguards.ts'),
        'utf8'
      );
      assert.equal(
        safeguardsSrc.includes("build', 'installer.nsh'"),
        false,
        'stakingSafeguards.ts must NOT short-circuit firewall detection via build/installer.nsh'
      );
      assert.ok(
        safeguardsSrc.includes("resolveSystem32Binary('netsh.exe')"),
        'stakingSafeguards.ts must use absolute System32 netsh.exe'
      );
      assert.ok(
        safeguardsSrc.includes("resolveSystem32Binary('w32tm.exe')") &&
          safeguardsSrc.includes('windowsHide: true'),
        'stakingSafeguards.ts must invoke absolute System32 w32tm.exe with windowsHide: true'
      );
      assert.equal(escapeSafeCsvCell('-42.50'), '-42.50');
      assert.equal(escapeSafeCsvCell('=CMD|"/C calc"!A0'), `"'=CMD|""/C calc""!A0"`);
      assert.equal(escapeSafeCsvCell('   =1+1'), `'   =1+1`);
      assert.equal(escapeSafeCsvCell('\uFEFF+1+1'), `'\uFEFF+1+1`);
      assert.equal(escapeSafeCsvCell('\u00A0@SUM(A1:A2)'), `'\u00A0@SUM(A1:A2)`);
      assert.equal(escapeSafeCsvCell('\t-2+3'), `'\t-2+3`);

      // 5c. P2-10 shareabilityScanner.ts scanning a 2.5 MB dist-server/server.mjs bundle
      const syntheticAppRoot = path.join(tempRoot, 'synthetic-app-root');
      const syntheticUserData = path.join(tempRoot, 'synthetic-user-data');
      fs.mkdirSync(path.join(syntheticAppRoot, 'dist-server'), { recursive: true });
      fs.writeFileSync(
        path.join(syntheticAppRoot, '.gitignore'),
        '*.mlvault\nuser-data/\n.env\n*-rpc-cookie\n*.dat\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(syntheticAppRoot, 'electron-builder.yml'),
        'files:\n  - "!**/*.mlvault"\n  - "!**/.env"\n  - "!**/user-data/**"\n',
        'utf8'
      );
      const leakedAddr = generateDeterministicMintlayerAddress('mtc', 'wave3-leaked-in-2mb-bundle');
      // Place address across a chunk boundary (~512KB) AND past 2.1MB in a 2.5MB bundle
      const prefixChunk = '/* pad */'.repeat(260_000); // ~2.34 MB -> total ~2.69 MB (> 2.5 MiB)
      const bigBundleContent = `${prefixChunk}\nconst secretAddr = "${leakedAddr}";\n${'a'.repeat(350_000)}`;
      assert.ok(
        Buffer.byteLength(bigBundleContent, 'utf8') > 2.4 * 1024 * 1024,
        'Synthetic dist-server/server.mjs must exceed 2.4 MB'
      );
      fs.writeFileSync(
        path.join(syntheticAppRoot, 'dist-server', 'server.mjs'),
        bigBundleContent,
        'utf8'
      );
      fs.writeFileSync(path.join(syntheticAppRoot, 'leaked-cert.pem'), 'CERT', 'utf8');
      fs.writeFileSync(path.join(syntheticAppRoot, 'companion-tls.json'), '{}', 'utf8');

      process.env.ML_POOLOPS_INSTALL_ROOT = syntheticAppRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = syntheticUserData;
      try {
        const store = new LocalUserDataStore();
        const scanReport = runShareabilityScan(store);
        assert.equal(scanReport.clean, false, 'Shareability scan must flag 2.5 MB bundle leak & TLS files');
        const addrCheck = scanReport.checks.find((c) => c.id === 'zero-hardcoded-addresses');
        assert.equal(addrCheck?.passed, false, '2.5 MB dist-server/server.mjs address must be detected');
        assert.ok(
          (addrCheck?.offendingPaths || []).some((p) => p.includes('dist-server/server.mjs')),
          `Expected dist-server/server.mjs in offendingPaths, got: ${JSON.stringify(addrCheck?.offendingPaths)}`
        );
        const dbCheck = scanReport.checks.find((c) => c.id === 'zero-user-data-and-dbs');
        assert.equal(dbCheck?.passed, false, 'TLS cert/key/companion-tls.json files must be flagged');
        assert.ok((dbCheck?.offendingPaths || []).includes('leaked-cert.pem'));
        assert.ok((dbCheck?.offendingPaths || []).includes('companion-tls.json'));

        // Verify atomic maintenance-window.json persistence
        assert.equal(
          store.saveMaintenanceWindow({
            enabled: true,
            startHour: 3,
            endHour: 6,
            allowUrgentOverride: false,
          }),
          true
        );
        const loadedMw = store.loadMaintenanceWindow();
        assert.ok(loadedMw, 'loadMaintenanceWindow must return persisted config');
        assert.equal(loadedMw.enabled, true);
        assert.equal(loadedMw.startHour, 3);
        assert.equal(loadedMw.endHour, 6);
        assert.equal(loadedMw.allowUrgentOverride, false);
        assert.ok(typeof loadedMw.updatedAt === 'string' && loadedMw.updatedAt.length > 0);
        const strayTmps = fs
          .readdirSync(store.userDataDir)
          .filter((name) => name.endsWith('.tmp'));
        assert.equal(strayTmps.length, 0, 'Atomic writes must leave zero stray .tmp files');

        const atomicTestFile = path.join(store.userDataDir, 'atomic-test.json');
        assert.equal(writeJsonAtomically(atomicTestFile, { ok: true }, 'atomic-test.json'), true);
        assert.equal(JSON.parse(fs.readFileSync(atomicTestFile, 'utf8')).ok, true);
      } finally {
        delete process.env.ML_POOLOPS_INSTALL_ROOT;
      }

      // 5d. Companion error sanitization & SSE ID hardening
      const sanitizedErr = sanitizeCompanionErrorMessage(
        'Failed reading C:\\Users\\alice\\AppData\\Local\\ML-PoolOps\\secret.json with token mlpo_live_0123456789abcdef\r\nInjected: header',
        'Fallback'
      );
      assert.equal(sanitizedErr.includes('C:\\Users'), false);
      assert.equal(sanitizedErr.includes('mlpo_live_'), false);
      assert.equal(/[\r\n]/.test(sanitizedErr), false);
      assert.equal(sanitizeSseEventId('evt_100_0001'), 'evt_100_0001');
      assert.equal(sanitizeSseEventId('evt_1\r\nevent: spoofed'), '');
      assert.equal(sanitizeSseEventId('a'.repeat(120)), '');

      // 5e. Server PRODUCTION_CSP (no Google Fonts — Board #8) & live targeted route rate limiting
      const serverTsSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
      assert.equal(
        serverTsSrc.includes('fonts.googleapis.com') || serverTsSrc.includes('fonts.gstatic.com'),
        false,
        'server.ts PRODUCTION_CSP must NOT allow fonts.googleapis.com or fonts.gstatic.com'
      );

      // Boot live server on ephemeral port to verify targeted rate limit on /api/vault/generate-fresh & async export/verify
      const serverTestPort = 43_000 + crypto.randomInt(0, 15_000);
      const desktopToken = crypto.randomBytes(32).toString('hex');
      const liveUserData = path.join(tempRoot, 'live-server-user-data');
      const distServerMjs = path.join(repoRoot, 'dist-server', 'server.mjs');
      assert.ok(fs.existsSync(distServerMjs), 'dist-server/server.mjs must exist (run npm run build:server)');

      const child: ChildProcess = spawn(process.execPath, [distServerMjs], {
        cwd: repoRoot,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(serverTestPort),
          ML_DESKTOP_SESSION_TOKEN: desktopToken,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: liveUserData,
        },
        stdio: 'ignore',
        windowsHide: true,
      });

      try {
        await waitForHttpServer(serverTestPort, desktopToken);

        // Verify CSP header on root has zero Google Fonts
        const rootRes = await fetch(`http://127.0.0.1:${serverTestPort}/`);
        const csp = rootRes.headers.get('content-security-policy') || '';
        assert.ok(csp.includes("default-src 'self'"), 'Production CSP header must be present');
        assert.equal(
          csp.includes('fonts.googleapis.com') || csp.includes('fonts.gstatic.com'),
          false,
          `Production CSP header must exclude Google Fonts (got: ${csp})`
        );

        // Verify async /api/vault/export-bundle & /api/vault/verify-bundle
        const authHeaders = {
          'Content-Type': 'application/json',
          'X-PoolOps-Desktop-Token': desktopToken,
          'X-PoolOps-HUD': '1',
        };
        const expRes = await fetch(`http://127.0.0.1:${serverTestPort}/api/vault/export-bundle`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            passphrase: 'Wave3-Async-Export-Pass!2026',
            includeRecoverySheet: false,
          }),
        });
        assert.equal(expRes.status, 200, 'Async /api/vault/export-bundle must return 200');
        const expJson = (await expRes.json()) as {
          bundle?: { bundleJson?: string };
        };
        assert.ok(expJson.bundle?.bundleJson);

        const verRes = await fetch(`http://127.0.0.1:${serverTestPort}/api/vault/verify-bundle`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            bundleJson: expJson.bundle.bundleJson,
            passphrase: 'Wave3-Async-Export-Pass!2026',
          }),
        });
        assert.equal(verRes.status, 200, 'Async /api/vault/verify-bundle must return 200');
        const verJson = (await verRes.json()) as { verified?: boolean };
        assert.equal(verJson.verified, true);

        // Verify strict targeted rate limit (3/min) on /api/vault/generate-fresh -> 4th returns 429
        for (let i = 1; i <= 3; i += 1) {
          const r = await fetch(`http://127.0.0.1:${serverTestPort}/api/vault/generate-fresh`, {
            method: 'POST',
            headers: authHeaders,
          });
          assert.equal(r.status, 200, `Fresh vault reset #${i} should succeed (got ${r.status})`);
        }
        const rateLimitedRes = await fetch(
          `http://127.0.0.1:${serverTestPort}/api/vault/generate-fresh`,
          {
            method: 'POST',
            headers: authHeaders,
          }
        );
        assert.equal(
          rateLimitedRes.status,
          429,
          '4th /api/vault/generate-fresh within 60s must be rate-limited (HTTP 429)'
        );
        assert.ok(
          Number(rateLimitedRes.headers.get('retry-after')) >= 1,
          '429 response must include Retry-After header'
        );
      } finally {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }

      results.push({
        suite: 'P2-9, P2-10, P3-2, P3-3 & Strict CSP — Bundle Scan, Hygiene, Atomic Writes & Rate Limits',
        detail:
          'Verified honest cookie detection, absolute bin probing, System32 netsh/w32tm + CSV escaping, 2.5 MB dist-server/server.mjs leak detection, atomic writes, sanitized companion errors/SSE IDs, font-free CSP, async scrypt routes, and 429 fresh-vault rate limit.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Wave 3 Server Hardening Suite: ALL PASSED');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}`);
      console.log(`         ${r.detail}`);
    }
    console.log('==================================================================\n');
  } finally {
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    if (prevNodeRpc === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpc;
    if (prevWalletRpc === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpc;

    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure on Windows
    }
  }
}

runWave3HardeningSuite()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[FAIL] Wave 3 Server Hardening Suite failed:', err);
    process.exit(1);
  });
