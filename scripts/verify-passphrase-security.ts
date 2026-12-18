import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import {
  detectPassphraseHazards,
  hasAsciiControlChars,
  sanitizePassphraseInput,
  sanitizeSecretErrorText,
} from '../src/shared/clipboardSecurity.ts';
import { buildSanitizedChildEnv } from '../src/server/userDataStore.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

interface MockWalletRpcState {
  walletOpen: boolean;
  walletLocked: boolean;
  encryptedPassword: string | null;
  seedStored: boolean;
  mnemonic: string;
  failNextEncrypt: boolean;
  stakingEnabled: boolean;
  accountAddresses: string[];
  lastCreateParams: Record<string, unknown> | null;
  lastRecoverParams: Record<string, unknown> | null;
  callLog: Array<{ method: string; params: unknown }>;
}

function startMockWalletRpcServer(mockState: MockWalletRpcState): Promise<{
  server: http.Server;
  port: number;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        let id: string | number = 1;
        let method = '';
        let params: unknown = [];
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: string | number;
            method?: string;
            params?: unknown;
          };
          id = parsed.id ?? 1;
          method = String(parsed.method || '');
          params = parsed.params;
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32700, message: 'Parse error' } }));
          return;
        }

        mockState.callLog.push({ method, params });
        const paramObj =
          params && typeof params === 'object' && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};

        const ok = (result: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
        };
        const err = (message: string, code = -32000) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
        };

        switch (method) {
          case 'wallet_create':
            mockState.lastCreateParams = paramObj;
            mockState.walletOpen = true;
            mockState.walletLocked = false;
            mockState.encryptedPassword = null;
            mockState.seedStored = paramObj.store_seed_phrase !== false;
            ok({ mnemonic: mockState.mnemonic });
            return;

          case 'wallet_recover':
            mockState.lastRecoverParams = paramObj;
            mockState.walletOpen = true;
            mockState.walletLocked = false;
            mockState.encryptedPassword = null;
            mockState.seedStored = paramObj.store_seed_phrase !== false;
            ok({});
            return;

          case 'wallet_encrypt_private_keys':
            if (mockState.failNextEncrypt) {
              mockState.failNextEncrypt = false;
              err('Simulated encryption failure (disk busy)');
              return;
            }
            mockState.encryptedPassword = String(paramObj.password ?? '');
            mockState.walletLocked = false;
            ok(null);
            return;

          case 'wallet_unlock_private_keys':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            if (!mockState.walletLocked) {
              err('The wallet is already unlocked');
              return;
            }
            if (String(paramObj.password ?? '') !== mockState.encryptedPassword) {
              err('Invalid encryption password');
              return;
            }
            mockState.walletLocked = false;
            ok(null);
            return;

          case 'wallet_lock_private_keys':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            if (mockState.walletLocked) {
              err('The wallet is already locked');
              return;
            }
            mockState.walletLocked = true;
            mockState.stakingEnabled = false;
            ok(null);
            return;

          case 'wallet_open':
            mockState.walletOpen = true;
            if (paramObj.password && mockState.encryptedPassword) {
              if (String(paramObj.password) !== mockState.encryptedPassword) {
                err('Invalid encryption password');
                return;
              }
              mockState.walletLocked = false;
            }
            ok(null);
            return;

          case 'wallet_close':
            mockState.walletOpen = false;
            mockState.walletLocked = false;
            mockState.stakingEnabled = false;
            ok(null);
            return;

          case 'wallet_show_seed_phrase':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            if (mockState.walletLocked) {
              err('Wallet is locked');
              return;
            }
            if (!mockState.seedStored) {
              ok(null);
              return;
            }
            ok({ seed_phrase: mockState.mnemonic.split(' ') });
            return;

          case 'wallet_purge_seed_phrase':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            mockState.seedStored = false;
            ok(null);
            return;

          case 'address_show':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            ok(mockState.accountAddresses.map((address, index) => ({ index, address })));
            return;

          case 'account_balance':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            ok({ coins: { decimal: '10000' } });
            return;

          case 'staking_status':
            if (!mockState.walletOpen) {
              err('No wallet is currently loaded');
              return;
            }
            ok(mockState.stakingEnabled ? 'Staking' : 'NotStaking');
            return;

          case 'staking_start':
            if (mockState.walletLocked) {
              err('Wallet is locked');
              return;
            }
            mockState.stakingEnabled = true;
            ok(null);
            return;

          case 'staking_list_pools':
          case 'delegation_list_ids':
            ok([]);
            return;

          default:
            ok({});
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock wallet RPC server.'));
        return;
      }
      resolve({ server, port: addr.port });
    });
  });
}

interface CompiledElectronMainPassphraseExports {
  sanitizeRecoveryExportFilename: (raw?: unknown) => string;
  writeClipboardHardened: (
    text: string,
    sensitive: boolean,
    ttlMs?: number,
    deps?: {
      platform?: NodeJS.Platform;
      writeItems?: (items: unknown[]) => Promise<void> | void;
      writeText?: (text: string) => Promise<void> | void;
      readText?: () => Promise<string> | string;
      clear?: () => void;
      createClipboardItem?: (data: Record<string, Blob>) => unknown;
      persistGuardPath?: string;
    },
    opts?: { allowCloudSync?: boolean }
  ) => Promise<{ ok: boolean; readBackSha256: string; fallbackBlocked?: boolean; error?: string }>;
  sweepPersistedSensitiveClipboardOnBoot: (deps?: {
    guardPath?: string;
    readText?: () => Promise<string> | string;
    clear?: () => void;
    nowMs?: () => number;
    scheduleWipe?: (delayMs: number, sha256: string) => void;
  }) => Promise<{ action: 'none' | 'wiped' | 'rearmed' | 'cleared_stale' }>;
}

function loadCompiledElectronMainWithMock(): CompiledElectronMainPassphraseExports {
  const compiledPath = path.join(repoRoot, 'dist-electron', 'main.cjs');
  assert.ok(
    fs.existsSync(compiledPath),
    `Compiled Electron main bundle missing at ${compiledPath}. Run "npm run build:electron" first.`
  );
  const req = Module.createRequire(import.meta.url);
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const mockElectron = {
    app: {
      isPackaged: true,
      requestSingleInstanceLock: () => false,
      quit: () => {},
      on: () => {},
      whenReady: () => Promise.resolve(),
      getVersion: () => '1.6.4',
      getPath: () => os.tmpdir(),
      getAppPath: () => repoRoot,
    },
    BrowserWindow: class {},
    clipboard: {},
    ClipboardItem: class {},
    dialog: {},
    Menu: {},
    nativeImage: {},
    Notification: class {
      static isSupported() {
        return false;
      }
    },
    ipcMain: { handle: () => {} },
    powerMonitor: { on: () => {} },
    powerSaveBlocker: {},
    session: {},
    shell: {},
    Tray: class {},
    utilityProcess: {},
  };

  delete req.cache[compiledPath];
  modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'electron') {
      return mockElectron;
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return req(compiledPath) as CompiledElectronMainPassphraseExports;
  } finally {
    modAny._load = origLoad;
  }
}

async function main() {
  const results: Array<{ suite: string; detail: string }> = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-passphrase-audit-'));
  const origEnv = { ...process.env };

  const testMnemonic =
    'abandon ability able about above absent absorb abstract absurd abuse access accident ' +
    'account accuse achieve acid acoustic acquire across act action actor actress actual';

  const mockState: MockWalletRpcState = {
    walletOpen: false,
    walletLocked: false,
    encryptedPassword: null,
    seedStored: false,
    mnemonic: testMnemonic,
    failNextEncrypt: false,
    stakingEnabled: false,
    accountAddresses: [generateDeterministicMintlayerAddress('mtc', 'passphrase-audit-hot-acct0')],
    lastCreateParams: null,
    lastRecoverParams: null,
    callLog: [],
  };

  const { server: mockServer, port: mockPort } = await startMockWalletRpcServer(mockState);

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: P-1 / P-2 / P-9 Passphrase Sanitization, Hazards & Error Redaction
    // -------------------------------------------------------------------------
    {
      const rawInput = ' cafe\u00e9  secret\r\n\x07 ';
      const sanitized = sanitizePassphraseInput(rawInput);
      assert.equal(sanitized.strippedControlChars, true, 'Must report stripped control chars');
      assert.equal(
        sanitized.value,
        ' cafe\u00e9  secret ',
        'Must preserve leading/trailing/internal spaces and UTF-8 verbatim while stripping ASCII control chars'
      );
      assert.equal(hasAsciiControlChars('ok-pass 123'), false);
      assert.equal(hasAsciiControlChars('bad\npass'), true);
      assert.equal(hasAsciiControlChars('bad\x00pass'), true);

      const hazards = detectPassphraseHazards(' pass\u200Bword ', 'passphrase');
      assert.ok(hazards.some((w) => w.includes('starts or ends with a space')));
      assert.ok(hazards.some((w) => w.includes('invisible or non-standard Unicode')));
      assert.equal(detectPassphraseHazards('Correct-Horse-Battery-99!', 'password').length, 0);

      const leakyError =
        `wallet_recover failed for ${testMnemonic} with --rpc-password=TopSecret123 ` +
        `Authorization: Bearer mlpo_live_0123456789abcdef0123456789abcdef ` +
        `{"password":"my-wallet-pass","passphrase":"my-25th-word"}`;
      const redacted = sanitizeSecretErrorText(leakyError, 400);
      assert.equal(redacted.includes('abandon ability able'), false, 'Mnemonic words must be redacted');
      assert.equal(redacted.includes('TopSecret123'), false, 'CLI --rpc-password must be redacted');
      assert.equal(redacted.includes('mlpo_live_0123456789abcdef'), false, 'Bearer token must be redacted');
      assert.equal(redacted.includes('my-wallet-pass'), false, 'JSON password must be redacted');
      assert.equal(redacted.includes('my-25th-word'), false, 'JSON passphrase must be redacted');

      results.push({
        suite: 'Suite 1: P-1 / P-2 / P-9 Passphrase Sanitization, Hazards & Error Redaction',
        detail:
          'Verified space-preserving NFC sanitization, hazard warnings, and secret redaction for mnemonics, CLI passwords, Bearer tokens, and JSON fields.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: P-8 Child-Process Environment Scrubbing & Watchdog Warning
    // -------------------------------------------------------------------------
    {
      const dirtyEnv: NodeJS.ProcessEnv = {
        PATH: 'C:\\Windows\\System32',
        SystemRoot: 'C:\\Windows',
        LOCALAPPDATA: 'C:\\Users\\Operator\\AppData\\Local',
        ML_DESKTOP_SESSION_TOKEN: 'super-secret-session-token',
        MINTLAYER_RPC_USER: 'rpcuser',
        MINTLAYER_RPC_PASS: 'rpcpass',
        MINTLAYER_RPC_PASSWORD: 'rpcpassword',
        MINTLAYER_NODE_RPC_PASSWORD: 'nodepassword',
        MINTLAYER_WALLET_RPC_PASSWORD: 'walletpassword',
        mintlayer_wallet_rpc_pass: 'lowercasepass',
      };
      const cleanEnv = buildSanitizedChildEnv({ ML_EXTRA_TEST: '1' }, dirtyEnv);
      assert.equal(cleanEnv.PATH, 'C:\\Windows\\System32');
      assert.equal(cleanEnv.ML_EXTRA_TEST, '1');
      for (const forbidden of [
        'ML_DESKTOP_SESSION_TOKEN',
        'MINTLAYER_RPC_USER',
        'MINTLAYER_RPC_PASS',
        'MINTLAYER_RPC_PASSWORD',
        'MINTLAYER_NODE_RPC_PASSWORD',
        'MINTLAYER_WALLET_RPC_PASSWORD',
        'mintlayer_wallet_rpc_pass',
      ]) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(cleanEnv, forbidden),
          false,
          `buildSanitizedChildEnv must strip ${forbidden}`
        );
      }

      const dpapiSrc = fs.readFileSync(path.join(repoRoot, 'src', 'server', 'dpapi.ts'), 'utf8');
      assert.ok(dpapiSrc.includes('buildSanitizedChildEnv'), 'dpapi.ts must use buildSanitizedChildEnv');
      assert.equal(
        dpapiSrc.includes('...process.env'),
        false,
        'dpapi.ts must never spread raw process.env into PowerShell child processes'
      );
      assert.ok(dpapiSrc.includes('buf.fill(0)'), 'dpapi.ts must zero temporary plaintext buffers');

      const daemonMgrSrc = fs.readFileSync(path.join(repoRoot, 'src', 'server', 'daemonManager.ts'), 'utf8');
      assert.ok(
        daemonMgrSrc.includes('buildSanitizedChildEnv'),
        'daemonManager.ts must scrub child env for spawned daemons & taskkill'
      );
      assert.ok(
        daemonMgrSrc.includes('hardenWindowsDirectoryAcl(logsDir)'),
        'daemonManager.ts must apply user-only ACLs to logsDir'
      );
      assert.ok(
        daemonMgrSrc.includes('sanitizeSecretErrorText'),
        'daemonManager.ts must redact daemon log tails with sanitizeSecretErrorText'
      );

      const mintlayerRpcSrc = fs.readFileSync(path.join(repoRoot, 'src', 'server', 'mintlayerRpc.ts'), 'utf8');
      assert.ok(
        mintlayerRpcSrc.includes('Win32_Process.CommandLine') &&
          mintlayerRpcSrc.includes('Write-Warning'),
        'mintlayerRpc.ts must warn operators when generated watchdog script uses user_pass CLI password'
      );

      results.push({
        suite: 'Suite 2: P-8 Child-Process Env Scrubbing, DPAPI Buffer Zeroing & Log ACLs',
        detail:
          'Verified buildSanitizedChildEnv strips session tokens & RPC creds, DPAPI scrubs env/buffers, daemonManager hardens logsDir ACLs, and watchdog warns on user_pass CLI exposure.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: P-1 & P-2 Mandatory Encryption, BIP-39 Passphrase, Encrypt Remediation & Cold Collision Guard
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite3-p1-p2');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${mockPort}`;
      process.env.MINTLAYER_WALLET_RPC_USER = 'testuser';
      process.env.MINTLAYER_WALLET_RPC_PASSWORD = 'testpassword';

      const coldAddr = generateDeterministicMintlayerAddress('mtc', 'passphrase-audit-cold-vault');
      const mainAddr = generateDeterministicMintlayerAddress('mtc', 'passphrase-audit-main-payout');
      const hotAddr = generateDeterministicMintlayerAddress('mtc', 'passphrase-audit-hot-acct0');

      const engine = new OrchestratorEngine();
      try {
        const addrRes = engine.updateWalletAddresses(mainAddr, coldAddr);
        assert.equal(addrRes.ok, true, addrRes.error);

        // Reject control characters in encryptionPassword and passphrase
        const ctrlPass = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: 'ValidPass\n123',
        });
        assert.equal(ctrlPass.ok, false, 'Encryption password with newline must be rejected');

        const ctrlBip39 = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: 'Strong-Password-2026!',
          passphrase: 'bad\rpassphrase',
        });
        assert.equal(ctrlBip39.ok, false, 'BIP-39 passphrase with control char must be rejected');

        // P-1: Simulate wallet_encrypt_private_keys failing during wallet_create -> returns mnemonic + purges DB seed
        mockState.failNextEncrypt = true;
        mockState.callLog.length = 0;
        const failedEncRes = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: 'Strong-Password-2026!',
          passphrase: 'my optional 25th word',
        });
        assert.equal(failedEncRes.ok, false, 'Failed wallet_encrypt_private_keys must return ok: false');
        assert.equal(
          failedEncRes.generatedMnemonic,
          testMnemonic,
          'Must still return generatedMnemonic so operator never loses newly created seed'
        );
        assert.equal(
          mockState.lastCreateParams?.passphrase,
          'my optional 25th word',
          'wallet_create must receive optional BIP-39 passphrase'
        );
        assert.ok(
          mockState.callLog.some((c) => c.method === 'wallet_purge_seed_phrase'),
          'Failed encryption must immediately purge plaintext seed from SQLite DB'
        );
        assert.equal(
          engine.getState().liveDaemonWallet.encryptionEnabled,
          false,
          'Unencrypted wallet state must be reflected so UI presents Encrypt Open Wallet Now'
        );

        // P-1 remediation: encryptDaemonHotWallet rejects <8 chars and encrypts open wallet cleanly
        const shortEnc = await engine.encryptDaemonHotWallet('short');
        assert.equal(shortEnc.ok, false, 'encryptDaemonHotWallet must reject <8 chars');
        const remediateEnc = await engine.encryptDaemonHotWallet('Remediated-Strong-2026!');
        assert.equal(remediateEnc.ok, true, remediateEnc.error);
        assert.equal(engine.getState().liveDaemonWallet.encryptionEnabled, true);
        assert.equal(engine.getWalletLockState(), 'unlocked');

        // P-2: Cold Decommission Vault seed collision on wallet_recover -> immediately purge + close + block!
        mockState.accountAddresses = [coldAddr];
        mockState.callLog.length = 0;
        const collisionRes = await engine.createOrRecoverDaemonHotWallet({
          action: 'recover',
          mnemonic: testMnemonic,
          encryptionPassword: 'Strong-Password-2026!',
          passphrase: 'cold-vault-passphrase',
        });
        assert.equal(collisionRes.ok, false, 'Cold Decommission seed collision must be blocked');
        assert.equal(collisionRes.coldSeedCollision, true, 'Must flag coldSeedCollision: true');
        assert.equal(
          mockState.lastRecoverParams?.passphrase,
          'cold-vault-passphrase',
          'wallet_recover must forward optional BIP-39 passphrase'
        );
        assert.ok(
          mockState.callLog.some((c) => c.method === 'wallet_purge_seed_phrase'),
          'Cold collision must immediately purge stored seed'
        );
        assert.ok(
          mockState.callLog.some((c) => c.method === 'wallet_close'),
          'Cold collision must immediately close wallet'
        );
        assert.equal(mockState.walletOpen, false, 'Mock daemon wallet must be closed after collision');

        // Clean recovery with distinct hot address + optional BIP-39 passphrase succeeds
        mockState.accountAddresses = [hotAddr];
        const okRecover = await engine.createOrRecoverDaemonHotWallet({
          action: 'recover',
          mnemonic: testMnemonic,
          encryptionPassword: 'Strong-Password-2026!',
          passphrase: 'hot-staking-25th-word',
        });
        assert.equal(okRecover.ok, true, okRecover.error);
        assert.equal(okRecover.coldSeedCollision, undefined);
        assert.equal(mockState.lastRecoverParams?.passphrase, 'hot-staking-25th-word');
        assert.equal(engine.getState().liveDaemonWallet.encryptionEnabled, true);
      } finally {
        engine.dispose();
      }

      results.push({
        suite: 'Suite 3: P-1 & P-2 Mandatory Encryption, BIP-39 Passphrase & Cold Vault Collision Guard',
        detail:
          'Verified BIP-39 passphrase forwarding, failed-encryption seed preservation + encryptDaemonHotWallet remediation, and instant purge+close on Cold Decommission seed collision.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: P-4 & P-7 Password-Gated purge-seed, 5-Failure Cooldown & lock-screen Verifier Wipe
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite4-p4-p7');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${mockPort}`;

      const hotPass = 'Purge-And-Cooldown-Pass!2026';
      mockState.walletOpen = false;
      mockState.walletLocked = false;
      mockState.seedStored = false;
      mockState.stakingEnabled = false;
      mockState.accountAddresses = [generateDeterministicMintlayerAddress('mtc', 'passphrase-audit-hot-s4')];

      const engine = new OrchestratorEngine();
      try {
        const created = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: hotPass,
        });
        assert.equal(created.ok, true, created.error);
        assert.equal(engine.getWalletLockState(), 'unlocked');

        // P-4: Missing confirmPurge and missing password must be rejected without calling wallet_purge_seed_phrase
        mockState.callLog.length = 0;
        const noConfirm = await engine.purgeDaemonHotWalletSeed({
          confirmPurge: false,
          password: hotPass,
        });
        assert.equal(noConfirm.ok, false);

        const noPass = await engine.purgeDaemonHotWalletSeed({ confirmPurge: true });
        assert.equal(noPass.ok, false);

        // Wrong password on unlocked wallet must NOT purge and must NOT lock live wallet
        const wrongPurge = await engine.purgeDaemonHotWalletSeed({
          confirmPurge: true,
          password: 'WrongPassword1!',
        });
        assert.equal(wrongPurge.ok, false);
        assert.equal(
          engine.getWalletLockState(),
          'unlocked',
          'Wrong password on purge-seed must NOT lock an unlocked staking wallet'
        );
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'wallet_purge_seed_phrase').length,
          0,
          'wallet_purge_seed_phrase must never execute on missing/wrong password'
        );

        // P-7: 4 more wrong passwords (total 5) trigger progressive cooldown
        for (let i = 0; i < 4; i += 1) {
          const failRes = await engine.revealDaemonHotWalletSeed({
            confirmReveal: true,
            password: `WrongAttempt-${i}`,
          });
          assert.equal(failRes.ok, false);
        }
        // 6th attempt — even with the RIGHT password — must be blocked by cooldown!
        const cooldownBlocked = await engine.purgeDaemonHotWalletSeed({
          confirmPurge: true,
          password: hotPass,
        });
        assert.equal(cooldownBlocked.ok, false);
        assert.ok(
          (cooldownBlocked.error || '').toLowerCase().includes('too many failed'),
          `Expected progressive cooldown error after 5 failures, got: ${cooldownBlocked.error}`
        );

        // Fast-forward cooldown timestamp in memory via a fresh unlock cycle check: test lock-screen verifier wipe on a new engine
      } finally {
        engine.dispose();
      }

      // Fresh engine instance to test lock-screen verifier invalidation + locked-wallet purge re-lock cleanly
      const dataDir2 = path.join(tempRoot, 'suite4b-lockscreen');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir2;
      const engine2 = new OrchestratorEngine();
      try {
        mockState.walletOpen = false;
        mockState.walletLocked = false;
        mockState.seedStored = false;
        mockState.stakingEnabled = false;
        const created = await engine2.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: hotPass,
        });
        assert.equal(created.ok, true, created.error);

        // Simulate active staking + Windows Win+L lock-screen event
        mockState.stakingEnabled = true;
        await engine2.probeLiveDaemonWallet();
        assert.equal(engine2.getState().liveDaemonWallet.stakingStatus, 'staking');

        await engine2.handleDesktopPowerEvent({
          event: 'lock-screen',
          timestampIso: new Date().toISOString(),
          onBattery: false,
        });

        // After lock-screen cleared the cached session verifier while staking is active,
        // reveal/purge must fail closed rather than relying on the cleared verifier!
        const postLockReveal = await engine2.revealDaemonHotWalletSeed({
          confirmReveal: true,
          password: hotPass,
        });
        assert.equal(
          postLockReveal.ok,
          false,
          'lock-screen must clear sessionPasswordVerifier so staking wallet refuses unverified reveal'
        );
        assert.ok(
          (postLockReveal.error || '').toLowerCase().includes('session verifier'),
          `Expected cleared session verifier error, got: ${postLockReveal.error}`
        );

        // Now lock wallet explicitly -> purge with valid password must verify, purge, and restore locked state!
        const locked = await engine2.lockDaemonHotWallet();
        assert.equal(locked.ok, true, locked.error);
        assert.equal(engine2.getWalletLockState(), 'locked');

        const purged = await engine2.purgeDaemonHotWalletSeed({
          confirmPurge: true,
          password: hotPass,
        });
        assert.equal(purged.ok, true, purged.error);
        assert.equal(engine2.getState().liveDaemonWallet.seedStoredInDaemon, false);
        assert.equal(
          engine2.getWalletLockState(),
          'locked',
          'purgeDaemonHotWalletSeed on originally-locked wallet must restore locked state in finally'
        );
        assert.equal(mockState.walletLocked, true, 'Mock daemon wallet must be re-locked after purge');
      } finally {
        engine2.dispose();
      }

      results.push({
        suite: 'Suite 4: P-4 & P-7 Password-Gated purge-seed, 5-Failure Cooldown & lock-screen Verifier Wipe',
        detail:
          'Verified purge-seed requires password re-verification, triggers 5-failure progressive cooldown, clears cached scrypt verifier on lock-screen, and restores locked state cleanly.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: P-6 & P-10 Electron Save-As Filename Sanitizer & Crash-Resilient clip-guard.json Boot Sweep
    // -------------------------------------------------------------------------
    {
      const mainMod = loadCompiledElectronMainWithMock();
      assert.equal(
        mainMod.sanitizeRecoveryExportFilename('ml-poolops-hot-wallet-recovery-2026-12-18.txt'),
        'ml-poolops-hot-wallet-recovery-2026-12-18.txt'
      );
      const traversal = mainMod.sanitizeRecoveryExportFilename('..\\..\\Windows\\evil.bat');
      assert.ok(
        /^ml-poolops-hot-wallet-recovery-[0-9]{4}-[0-9]{2}-[0-9]{2}\.txt$/.test(traversal),
        `sanitizeRecoveryExportFilename must neutralize traversal, got ${traversal}`
      );

      // P-10: writeClipboardHardened persists SHA-256 + expiresAtMs (zero plaintext!) and boot sweep wipes expired secret
      const guardPath = path.join(tempRoot, 'clip-guard.json');
      let mockClipboardValue = '';
      let clearCount = 0;

      const writeRes = await mainMod.writeClipboardHardened(testMnemonic, true, 10_000, {
        platform: 'win32',
        createClipboardItem: (data) => data,
        writeItems: () => {
          mockClipboardValue = testMnemonic;
        },
        readText: () => mockClipboardValue,
        clear: () => {
          mockClipboardValue = '';
          clearCount += 1;
        },
        persistGuardPath: guardPath,
      });
      assert.equal(writeRes.ok, true, writeRes.error);
      assert.ok(fs.existsSync(guardPath), 'clip-guard.json must be persisted for sensitive clipboard writes');
      const guardRaw = fs.readFileSync(guardPath, 'utf8');
      assert.equal(
        guardRaw.includes('abandon'),
        false,
        'clip-guard.json must NEVER store plaintext seed words'
      );
      const parsedGuard = JSON.parse(guardRaw) as { sha256: string; expiresAtMs: number };
      const expectedHash = crypto.createHash('sha256').update(testMnemonic, 'utf8').digest('hex');
      assert.equal(parsedGuard.sha256, expectedHash);

      // Case A: Unexpired guard + matching clipboard -> re-arms timer without wiping yet
      let rearmedDelay = 0;
      const rearmRes = await mainMod.sweepPersistedSensitiveClipboardOnBoot({
        guardPath,
        readText: () => mockClipboardValue,
        clear: () => {
          mockClipboardValue = '';
          clearCount += 1;
        },
        nowMs: () => parsedGuard.expiresAtMs - 5_000,
        scheduleWipe: (delayMs) => {
          rearmedDelay = delayMs;
        },
      });
      assert.equal(rearmRes.action, 'rearmed');
      assert.ok(rearmedDelay >= 4_000 && rearmedDelay <= 6_000);
      assert.equal(clearCount, 0);

      // Case B: Expired guard + matching clipboard -> wipes clipboard and deletes clip-guard.json
      const wipeRes = await mainMod.sweepPersistedSensitiveClipboardOnBoot({
        guardPath,
        readText: () => mockClipboardValue,
        clear: () => {
          mockClipboardValue = '';
          clearCount += 1;
        },
        nowMs: () => parsedGuard.expiresAtMs + 1_000,
      });
      assert.equal(wipeRes.action, 'wiped');
      assert.equal(clearCount, 1);
      assert.equal(mockClipboardValue, '');
      assert.equal(fs.existsSync(guardPath), false, 'clip-guard.json must be removed after boot wipe');

      // Case C: Mismatched clipboard -> deletes stale guard without erasing user's unrelated clipboard
      fs.writeFileSync(
        guardPath,
        JSON.stringify({ sha256: expectedHash, expiresAtMs: Date.now() - 1_000 }),
        'utf8'
      );
      mockClipboardValue = 'unrelated user text';
      const staleRes = await mainMod.sweepPersistedSensitiveClipboardOnBoot({
        guardPath,
        readText: () => mockClipboardValue,
        clear: () => {
          mockClipboardValue = '';
          clearCount += 1;
        },
      });
      assert.equal(staleRes.action, 'cleared_stale');
      assert.equal(mockClipboardValue, 'unrelated user text', 'Unrelated clipboard text must never be erased');
      assert.equal(fs.existsSync(guardPath), false);

      results.push({
        suite: 'Suite 5: P-6 & P-10 Save-As Filename Sanitizer & Crash-Resilient clip-guard.json Sweep',
        detail:
          'Verified recovery filename sanitization, plaintext-free clip-guard.json persistence, and deterministic boot-time wipe/rearm/stale cleanup.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: P-1..P-10 Frontend, Electron, Server, Docs Contracts & LF Hygiene
    // -------------------------------------------------------------------------
    {
      const walletsVaultSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'WalletsVault.tsx'),
        'utf8'
      );
      const mobileCompSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'MobileCompanion.tsx'),
        'utf8'
      );
      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
      const electronMainSrc = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
      const preloadSrc = fs.readFileSync(path.join(repoRoot, 'electron', 'preload.ts'), 'utf8');

      // WalletsVault checks
      assert.equal(
        walletsVaultSrc.includes('confirmUnencryptedWallet'),
        false,
        'P-1: Dead unencrypted-wallet confirmation modal must be removed from WalletsVault.tsx'
      );
      assert.ok(
        walletsVaultSrc.includes('daemon-wallet-confirm-password-input') &&
          walletsVaultSrc.includes('Encrypt Open Wallet Now'),
        'P-1: WalletsVault.tsx must enforce password confirmation and unencrypted remediation button'
      );
      assert.ok(
        walletsVaultSrc.includes('daemon-bip39-passphrase-input') &&
          walletsVaultSrc.includes('daemon-bip39-confirm-input'),
        'P-2: WalletsVault.tsx must expose optional confirmed BIP-39 passphrase inputs'
      );
      assert.ok(
        walletsVaultSrc.includes('oneTimeSeedExpiresAtMsRef') &&
          walletsVaultSrc.includes('lock-screen') &&
          walletsVaultSrc.includes('handleWindowBlur'),
        'P-3: WalletsVault.tsx must use wall-clock seed expiry and lock-screen/blur scrubbing'
      );
      assert.ok(
        walletsVaultSrc.includes('purge-seed-keyword-input') &&
          walletsVaultSrc.includes('purge-seed-password-input') &&
          walletsVaultSrc.includes('Verify Password & Purge Seed'),
        'P-4: WalletsVault.tsx must require offline-backup checkbox, PURGE keyword, and password in purge modal'
      );
      assert.ok(
        walletsVaultSrc.includes('data-secret-input="password"') &&
          walletsVaultSrc.includes('onCopy={(e) => e.preventDefault()}') &&
          walletsVaultSrc.includes('onCut={(e) => e.preventDefault()}'),
        'P-5: WalletsVault.tsx must mark password/passphrase inputs and block copy/cut'
      );
      assert.ok(
        walletsVaultSrc.includes('confirmDownloadRecoveryTxt') &&
          walletsVaultSrc.includes('saveRecoveryTextFile'),
        'P-6: WalletsVault.tsx must gate Download Recovery .txt behind warning modal + saveRecoveryTextFile'
      );

      // App.tsx + MobileCompanion.tsx checks
      assert.ok(
        appSrc.includes('data-secret-input="password"') &&
          appSrc.includes('ml-poolops:scrub-secrets'),
        'P-3/P-5: App.tsx must harden password-field paste guard and broadcast lock-screen scrub events'
      );
      assert.ok(
        mobileCompSrc.includes('lock-screen') &&
          mobileCompSrc.includes('visibilitychange') &&
          mobileCompSrc.includes('scrubPairingSecrets'),
        'P-3: MobileCompanion.tsx must scrub pairing codes/QRs on lock-screen, suspend, and hide'
      );

      // Server + Electron IPC checks
      assert.ok(
        serverSrc.includes("'/api/mainnet/wallet/encrypt'") &&
          serverSrc.includes("res.setHeader('Cache-Control', 'no-store')"),
        'P-1: server.ts must mount /api/mainnet/wallet/encrypt with Cache-Control: no-store'
      );
      assert.ok(
        electronMainSrc.includes("'ml-desktop:save-recovery-txt'") &&
          electronMainSrc.includes("'dontAddToRecent'") &&
          electronMainSrc.includes('[data-secret-input="password"]') &&
          preloadSrc.includes('ml-desktop:save-recovery-txt'),
        'P-5/P-6: Electron main + preload must expose Save-As recovery IPC with dontAddToRecent and password context-menu lock'
      );

      // LF / UTF-8 (no BOM) hygiene on all modified/created audit files
      const auditFiles = [
        'src/shared/clipboardSecurity.ts',
        'src/server/userDataStore.ts',
        'src/server/dpapi.ts',
        'src/server/daemonManager.ts',
        'src/server/mintlayerRpc.ts',
        'src/server/companionInterop.ts',
        'src/server/configUpdateEngine.ts',
        'src/server/stakingSafeguards.ts',
        'src/server/hotWalletRpcService.ts',
        'src/server/orchestratorEngine.ts',
        'server.ts',
        'electron/main.ts',
        'electron/preload.ts',
        'src/types/electron.d.ts',
        'src/lib/api.ts',
        'src/App.tsx',
        'src/components/MobileCompanion.tsx',
        'src/components/WalletsVault.tsx',
        'SECURITY.md',
        'README.md',
        'package.json',
        'scripts/release-prep.mjs',
        'scripts/verify-clock-drift-guard.ts',
        'scripts/verify-passphrase-security.ts',
        '.github/workflows/ci.yml',
      ];
      for (const rel of auditFiles) {
        const buf = fs.readFileSync(path.join(repoRoot, rel));
        assert.equal(
          buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
          false,
          `${rel} must be UTF-8 without BOM`
        );
        assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only (no CRLF)`);
      }

      results.push({
        suite: 'Suite 6: P-1..P-10 UI, Electron, Server Contracts & LF/UTF-8 Hygiene',
        detail: `Verified all frontend/Electron/server contracts and LF/UTF-8 (no BOM) across ${auditFiles.length} files.`,
      });
    }

    console.log('\n=== ML-PoolOps Passphrase & Wallet-Secret Security Audit Verification ===');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}\n         ${r.detail}`);
    }
    console.log(`\nALL ${results.length} PASSPHRASE SECURITY SUITES PASSED.\n`);
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    for (const key of Object.keys(process.env)) {
      if (!(key in origEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, origEnv);
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Non-fatal
    }
  }
}

main().catch((err) => {
  console.error('\n[FAIL] verify-passphrase-security.ts:', err);
  process.exit(1);
});
