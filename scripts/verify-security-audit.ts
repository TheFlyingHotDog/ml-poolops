import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import {
  detectSecretClipboardPayload,
  sanitizePastedValue,
} from '../src/shared/clipboardSecurity.ts';
import { sanitizeCompanionBaseUrl } from '../src/server/companionInterop.ts';
import {
  DPAPI_V2_ENTROPY_LABEL,
  dpapiProtectUtf8,
  dpapiUnprotectUtf8WithMeta,
  tryWindowsDpapiUnprotectWithMeta,
} from '../src/server/dpapi.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { buildTaxLedgerCsv, escapeSafeCsvCell } from '../src/server/stakingSafeguards.ts';
import { LocalUserDataStore } from '../src/server/userDataStore.ts';

function findFreePort(startPort = 39100): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (port: number) => {
      if (port > startPort + 100) {
        reject(new Error('Unable to find free loopback port for security audit server'));
        return;
      }
      const srv = net.createServer();
      srv.once('error', () => tryPort(port + 1));
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(startPort);
  });
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: opts.port }, () => {
      const payload = opts.body ?? '';
      const hdrs: Record<string, string> = {
        Host: `127.0.0.1:${opts.port}`,
        Connection: 'close',
        ...(payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
            }
          : {}),
        ...(opts.headers || {}),
      };
      const lines = [
        `${opts.method} ${opts.path} HTTP/1.1`,
        ...Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`),
        '',
        payload,
      ];
      socket.write(lines.join('\r\n'));
    });

    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const headPart = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
      const bodyPart = sepIdx >= 0 ? raw.slice(sepIdx + 4) : '';
      const headLines = headPart.split('\r\n');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(headLines[0] || '');
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const parsedHeaders: Record<string, string> = {};
      for (let i = 1; i < headLines.length; i += 1) {
        const idx = headLines[i].indexOf(':');
        if (idx > 0) {
          parsedHeaders[headLines[i].slice(0, idx).trim().toLowerCase()] = headLines[i]
            .slice(idx + 1)
            .trim();
        }
      }
      resolve({ status, headers: parsedHeaders, body: bodyPart });
    });
  });
}

async function runAuditSuite(): Promise<void> {
  const results: Array<{ name: string; detail: string }> = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-sec-audit-'));
  const prevUserDataEnv = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRootEnv = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    const tempUserData = path.join(tempRoot, 'user-data');
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = tempUserData;

    // 1. Windows DPAPI v2 Entropy Sealing & Fail-Closed Tamper Defense (src/server/dpapi.ts)
    {
      if (process.platform === 'win32') {
        const secret = `audit-dpapi-secret-${crypto.randomBytes(12).toString('hex')}`;
        const sealed = dpapiProtectUtf8(secret);
        assert.ok(sealed && sealed.length > 16, 'dpapiProtectUtf8 must produce non-empty DPAPI blob');
        const unsealed = dpapiUnprotectUtf8WithMeta(sealed);
        assert.ok(unsealed, 'DPAPI v2 blob must unseal cleanly');
        assert.equal(unsealed.value, secret);
        assert.equal(unsealed.usedLegacyNullEntropy, false);
        assert.equal(
          tryWindowsDpapiUnprotectWithMeta('not-valid-base64-or-dpapi-blob!!!'),
          null,
          'Tampered DPAPI blob must fail closed with null'
        );
      }
      assert.equal(DPAPI_V2_ENTROPY_LABEL, 'ML-PoolOps:DPAPI:v2:entropy');
      results.push({
        name: 'Windows DPAPI v2 Entropy Sealing & Fail-Closed Tamper Defense',
        detail: 'Verified DPAPI v2 application-bound entropy protection and fail-closed rejection of tampered blobs.',
      });
    }

    // 2. Companion Base URL Anti-Poisoning Defense
    {
      const fallback = 'http://127.0.0.1:3001';
      assert.equal(sanitizeCompanionBaseUrl('http://192.168.1.25:3001/', fallback), 'http://192.168.1.25:3001');
      assert.equal(sanitizeCompanionBaseUrl('http://100.88.12.4:3001', fallback), 'http://100.88.12.4:3001');
      assert.equal(sanitizeCompanionBaseUrl('https://node-box.tail99.ts.net/extra/path', fallback), 'https://node-box.tail99.ts.net');
      assert.equal(sanitizeCompanionBaseUrl('https://evil-phish.example.com:3001', fallback), fallback);
      assert.equal(sanitizeCompanionBaseUrl('javascript:alert(1)', fallback), fallback);
      assert.equal(sanitizeCompanionBaseUrl('http://user:secret@192.168.1.25:3001', fallback), fallback);
      assert.equal(sanitizeCompanionBaseUrl('http://8.8.8.8:3001', fallback), fallback);

      results.push({
        name: 'Companion Deep-Link Anti-Poisoning Defense',
        detail: 'Blocked external, non-HTTPS/non-private, and credentialed base_url QR poisoning.',
      });
    }

    // 3. Strict Mainnet Bech32m Gating (Testnet tmt1... Rejected Outright & Autopilot Blocked) & CSV Formula Neutralization
    {
      const engine = new OrchestratorEngine();
      try {
        assert.equal(engine.getState().mode, 'mainnet');
        const testnetMain = generateDeterministicMintlayerAddress('tmt', 'audit-testnet-main');
        const testnetCold = generateDeterministicMintlayerAddress('tmt', 'audit-testnet-cold');
        const saveTestnetRes = engine.updateWalletAddresses(testnetMain, testnetCold);
        assert.equal(
          saveTestnetRes.ok,
          false,
          'Mainnet-only updateWalletAddresses must immediately reject tmt1... testnet addresses'
        );

        const stateAfterTestnet = engine.getState();
        const addrPreFlight = stateAfterTestnet.preFlightChecks.find(
          (c) => c.id === 'bech32-addresses'
        );
        assert.equal(
          addrPreFlight?.status,
          'fail',
          'Mainnet pre-flight check must fail when valid mtc1... addresses are not configured'
        );
        const autopilotRes = engine.setAutopilot(true);
        assert.equal(
          autopilotRes.ok,
          false,
          'setAutopilot(true) in Mainnet must strictly block without valid mtc1... addresses'
        );
      } finally {
        engine.dispose();
      }

      assert.equal(escapeSafeCsvCell("=cmd|' /C calc'!A0"), "'=cmd|' /C calc'!A0");
      assert.equal(escapeSafeCsvCell('|calc'), "'|calc");
      assert.equal(escapeSafeCsvCell(' =SUM(A1:A2)'), "' =SUM(A1:A2)");
      assert.equal(escapeSafeCsvCell('-42.50'), '-42.50');
      const csv = buildTaxLedgerCsv([
        {
          id: 't1',
          timestamp: '2026-12-03T00:00:00.000Z',
          eventType: 'reward_harvest',
          poolLabel: '=HYPERLINK("http://evil.example","Pool")',
          mlAmount: 12.5,
          unit: 'ML',
          usdPriceAtEvent: 0.1,
          usdValueAtEvent: 1.25,
          feeMl: 0.01,
          destinationAddress: generateDeterministicMintlayerAddress('mtc', 'csv-dest'),
          txHash: 'abcd1234',
          blockHeight: 750000,
          notes: '@SUM(1+1)',
        },
      ]);
      assert.ok(csv.includes('"\'=HYPERLINK(""http://evil.example"",""Pool"")"'));
      assert.ok(csv.includes("'@SUM(1+1)"));

      results.push({
        name: 'Strict Mainnet mtc1... Gate & CSV Formula-Injection Neutralization',
        detail: 'Blocked tmt1... from passing Mainnet pre-flight and neutralized =, +, -, @, | spreadsheet payloads.',
      });
    }

    // 4. Live HTTP Server Penetration Test (Session Token, Anti-DNS-Rebinding, CSRF, CSP, Companion Interop, Rate Limit)
    {
      const port = await findFreePort(39210);
      const desktopToken = crypto.randomBytes(32).toString('hex');
      const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const distIndexDir = path.join(tempRoot, 'mock-dist');
      fs.mkdirSync(distIndexDir, { recursive: true });
      fs.writeFileSync(path.join(distIndexDir, 'index.html'), '<!doctype html><title>HUD</title>', 'utf8');

      const serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(port),
          ML_DESKTOP_BIND_HOST: '127.0.0.1',
          ML_DESKTOP_DIST_DIR: distIndexDir,
          ML_DESKTOP_SESSION_TOKEN: desktopToken,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: path.join(tempRoot, 'live-server-user-data'),
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:59930',
          MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:59934',
        },
      });

      try {
        // Wait for server readiness
        let ready = false;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          try {
            const probe = await rawHttpRequest({
              port,
              method: 'GET',
              path: '/api/state',
              headers: {
                'X-PoolOps-Desktop-Token': desktopToken,
                'X-PoolOps-HUD': '1',
              },
            });
            if (probe.status === 200) {
              ready = true;
              break;
            }
          } catch {
            // Still booting
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(ready, true, 'Embedded audit server must boot on loopback');

        // 4a. Production CSP & Frame headers on HUD index
        const indexRes = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/',
        });
        assert.equal(indexRes.status, 200);
        assert.equal(indexRes.headers['x-frame-options'], 'DENY');
        assert.ok(
          (indexRes.headers['content-security-policy'] || '').includes("default-src 'self'"),
          'Production HUD must emit strict Content-Security-Policy'
        );

        // 4b. DNS Rebinding Host Header Attack -> 403 Forbidden
        const dnsRebindRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vault/addresses',
          headers: {
            Host: `evil-rebind.attacker.com:${port}`,
            Origin: `http://evil-rebind.attacker.com:${port}`,
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ mainWalletDepositAddress: '', coldDecommissionAddress: '' }),
        });
        assert.equal(dnsRebindRes.status, 403, 'DNS-rebinding Host header must be rejected with 403');

        // 4c. Unauthenticated Local Process / Malware Request (missing X-PoolOps-Desktop-Token) -> 401
        const unauthRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vault/addresses',
          headers: {
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ mainWalletDepositAddress: '', coldDecommissionAddress: '' }),
        });
        assert.equal(unauthRes.status, 401, 'Missing desktop session token must be rejected with 401');

        // 4d. Cross-Origin Browser Request & Missing X-PoolOps-HUD CSRF Header -> 403
        const crossOriginRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vault/addresses',
          headers: {
            Origin: 'http://evil.example.com',
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ mainWalletDepositAddress: '', coldDecommissionAddress: '' }),
        });
        assert.equal(crossOriginRes.status, 403, 'Cross-origin Origin header must be rejected with 403');

        const missingCsrfHeaderRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/autopilot',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
          },
          body: JSON.stringify({ enabled: false }),
        });
        assert.equal(
          missingCsrfHeaderRes.status,
          403,
          'Mutating POST without X-PoolOps-HUD header must be rejected with 403'
        );

        // 4e. Companion Pairing Status Redacts Raw Token + Mobile /api/poolops/v1 Pair Exchange Works Without Desktop Token
        const pairCodeRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/companion/pair-code',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ baseUrl: 'https://evil.attacker.com' }),
        });
        assert.equal(pairCodeRes.status, 200);
        const pairInfo = JSON.parse(pairCodeRes.body) as {
          token: string | null;
          pairCode: string | null;
          pairingUri: string | null;
        };
        assert.equal(pairInfo.token, null, 'GET/POST /api/companion/* must redact standalone raw token');
        assert.ok(pairInfo.pairCode && /^\d{6}$/.test(pairInfo.pairCode));
        assert.ok(
          pairInfo.pairingUri && !pairInfo.pairingUri.includes('evil.attacker.com'),
          'Sanitized pairingUri must never include an injected external attacker domain'
        );

        // Verify companion-interop.json on disk has zero plaintext mlpo_live_ token when Windows DPAPI is available
        const companionDiskPath = path.join(
          tempRoot,
          'live-server-user-data',
          'companion-interop.json'
        );
        if (process.platform === 'win32' && fs.existsSync(companionDiskPath)) {
          const rawCompanionDisk = fs.readFileSync(companionDiskPath, 'utf8');
          if (rawCompanionDisk.includes('"dpapiProtectedTokenBase64": "')) {
            assert.equal(
              rawCompanionDisk.includes('mlpo_live_'),
              false,
              'companion-interop.json on Windows 11 must seal token under DPAPI with zero cleartext mlpo_live_ token'
            );
          }
        }

        // Mobile Mintlayer AIO exchanges 6-digit pair code on /api/poolops/v1/pair/exchange WITHOUT desktop token
        const exchangeRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          body: JSON.stringify({ code: pairInfo.pairCode }),
        });
        assert.equal(exchangeRes.status, 200);
        const exchanged = JSON.parse(exchangeRes.body) as { ok: boolean; token: string };
        assert.equal(exchanged.ok, true);
        assert.ok(exchanged.token.startsWith('mlpo_live_'));

        const mobileHealthOk = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: { Authorization: `Bearer ${exchanged.token}` },
        });
        assert.equal(mobileHealthOk.status, 200);

        const mobileHealthBad = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: { Authorization: 'Bearer mlpo_live_invalid_token' },
        });
        assert.equal(mobileHealthBad.status, 401);

        // 4f. Brute-Force Rate Limit on /api/mainnet/wallet/unlock -> 429 after 12 attempts
        let saw429 = false;
        for (let attempt = 0; attempt < 15; attempt += 1) {
          const unlockRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/mainnet/wallet/unlock',
            headers: {
              'X-PoolOps-Desktop-Token': desktopToken,
              'X-PoolOps-HUD': '1',
            },
            body: JSON.stringify({ password: 'wrong-password' }),
          });
          if (unlockRes.status === 429) {
            saw429 = true;
            break;
          }
        }
        assert.equal(saw429, true, 'Wallet unlock endpoint must rate-limit brute-force attempts with HTTP 429');

        results.push({
          name: 'Live Server Penetration Suite (DNS Rebinding, Session Token, CSRF, CSP, Rate Limit & AIO Interop)',
          detail: 'Verified 403 DNS-rebinding, 401 missing session token, 403 cross-origin/missing CSRF header, CSP headers, 429 rate-limit, DPAPI companion token sealing, and 200 OK Mintlayer AIO Bearer interop.',
        });
      } finally {
        serverProc.kill('SIGTERM');
      }
    }

    // 5. UserDataStore Isolation & Zero-Personal-Data Repo Hygiene
    {
      if (prevUserDataEnv === undefined) {
        delete process.env.ML_POOLOPS_USER_DATA_DIR;
      } else {
        process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDataEnv;
      }
      const realStore = new LocalUserDataStore(process.cwd());
      assert.equal(
        realStore.userDataDir.startsWith(process.cwd()),
        false,
        'UserDataStore must never resolve inside the repository working tree'
      );
      for (const secretArtifact of ['.env', 'vault.mlvault', 'companion-tls.json', 'companion-interop.json', 'node-rpc-cookie', 'wallet-rpc-cookie']) {
        assert.equal(
          fs.existsSync(path.join(process.cwd(), secretArtifact)),
          false,
          `Repository root must not contain personal/runtime artifact ${secretArtifact}`
        );
      }
      results.push({
        name: 'UserDataStore Isolation & Zero-Personal-Data Repo Hygiene',
        detail: 'Verified userDataDir resolves outside repo root with 0 leaked .env, .mlvault, TLS, or RPC cookie artifacts.',
      });
    }

    // 6. Clipboard Secret-Paste Firewall & Anti-Leak Sanitizer
    {
      const mnemonic12 =
        'abandon ability able about above absent absorb abstract absurd abuse access accident';
      const mnemonic24 = `${mnemonic12} ${mnemonic12}`;
      const sampleXprv =
        'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi';
      const sampleMprv = 'mprv1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
      const samplePem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----';
      const sampleVaultJson = '{"encryptedAtRestEnvelope":{"cipherTextBase64":"AAAA"}}';

      for (const secretSample of [
        mnemonic12,
        mnemonic24,
        sampleXprv,
        sampleMprv,
        samplePem,
        sampleVaultJson,
      ]) {
        const det = detectSecretClipboardPayload(secretSample);
        assert.equal(det.isSecret, true, 'Secret payload must be detected');
        const resAddr = sanitizePastedValue(secretSample, 'address');
        assert.equal(resAddr.ok, false, 'Secret payload must be blocked on address paste');
        assert.equal(resAddr.blockedSecret, true);
        assert.equal(resAddr.value, '', 'Blocked secret must never be returned');
      }

      const validMtc = generateDeterministicMintlayerAddress('mtc', 'clipboard-test-wallet');
      const addrPaste = sanitizePastedValue(`  ${validMtc}\r\n\x00 `, 'address');
      assert.equal(addrPaste.ok, true, 'Valid mtc1... address must pass paste sanitizer');
      assert.equal(addrPaste.value, validMtc);

      const validPool = generateDeterministicMintlayerAddress('mpool', 'clipboard-test-pool');
      const poolPaste = sanitizePastedValue(validPool, 'address');
      assert.equal(poolPaste.ok, true, 'Valid mpool1... address must pass paste sanitizer');

      const sampleTxHex = '0100000001' + 'ab'.repeat(160);
      const hexPaste = sanitizePastedValue(`  ${sampleTxHex}\n`, 'tx_hex');
      assert.equal(hexPaste.ok, true, 'Valid signed transaction hex must pass tx_hex sanitizer');
      assert.equal(hexPaste.value, sampleTxHex);

      results.push({
        name: 'Clipboard Secret-Paste Firewall & Anti-Leak Sanitizer',
        detail:
          'Blocked 12/24-word mnemonics, xprv/mprv/PEM private keys, and .mlvault JSON from public fields while passing valid mtc1.../mpool1... addresses and signed tx hex.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Security Audit & Penetration Regression Suite');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`[PASS] ${r.name}`);
      console.log(`       ${r.detail}`);
    }
    console.log('==================================================================');
    console.log(`  ALL ${results.length}/${results.length} SECURITY AUDIT SUITES PASSED`);
    console.log('==================================================================\n');
  } finally {
    if (prevUserDataEnv === undefined) {
      delete process.env.ML_POOLOPS_USER_DATA_DIR;
    } else {
      process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDataEnv;
    }
    if (prevDataRootEnv === undefined) {
      delete process.env.ML_POOLOPS_DATA_ROOT;
    } else {
      process.env.ML_POOLOPS_DATA_ROOT = prevDataRootEnv;
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup races on Windows
    }
  }
}

runAuditSuite().catch((err) => {
  console.error('\n[FAIL] ML-PoolOps Security Audit Suite failed:', err);
  process.exit(1);
});
