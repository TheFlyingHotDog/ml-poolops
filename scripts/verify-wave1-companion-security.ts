import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import {
  detectSecretClipboardPayload,
  sanitizePastedValue,
} from '../src/shared/clipboardSecurity.ts';
import {
  buildColdDecommissionDeepLink,
  computeCertLeafFingerprintSha256,
  generateSelfSignedCompanionTlsIdentity,
  hasExplicitCleartextForwardedProto,
  hasReverseProxyForwardingHeaders,
  isAllowedCompanionHostHeader,
  isCaSignedCompanionOrigin,
  LAN_DISCOVERY_PROBE_MAGIC,
  LAN_DISCOVERY_UDP_PORT,
  normalizeCustomTunnelUrl,
  PoolOpsCompanionService,
  sanitizeCompanionBaseUrl,
  validateCompanionReverseProxyHeaders,
} from '../src/server/companionInterop.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';

function findFreePort(startPort = 39500): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (port: number) => {
      if (port > startPort + 100) {
        reject(new Error('Unable to find free loopback port'));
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
  omitDefaultContentType?: boolean;
}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: opts.port }, () => {
      const payload = opts.body ?? '';
      const hdrs: Record<string, string> = {
        Host: `127.0.0.1:${opts.port}`,
        Connection: 'close',
        ...(payload && !opts.omitDefaultContentType
          ? {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
            }
          : payload
            ? {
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

function httpsJsonRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  body: string;
  tlsProtocol: string | null;
  peerCertSha256: string | null;
}> {
  return new Promise((resolve, reject) => {
    const payload = opts.body ?? '';
    const req = https.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        rejectUnauthorized: false,
        headers: {
          Host: `127.0.0.1:${opts.port}`,
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
              }
            : {}),
          ...(opts.headers || {}),
        },
      },
      (res) => {
        const tlsSocket = res.socket as {
          getProtocol?: () => string | null;
          getPeerCertificate?: () => { raw?: Buffer };
        };
        const tlsProtocol = tlsSocket.getProtocol?.() ?? null;
        const peerCert = tlsSocket.getPeerCertificate?.();
        const peerCertSha256 =
          peerCert && Buffer.isBuffer(peerCert.raw)
            ? `sha256:${crypto.createHash('sha256').update(peerCert.raw).digest('hex')}`
            : null;
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
            tlsProtocol,
            peerCertSha256,
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runWave1CompanionSecuritySuite(): Promise<void> {
  const results: Array<{ name: string; detail: string }> = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-wave1-sec-'));
  const prevUserDataEnv = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRootEnv = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    const tempUserData = path.join(tempRoot, 'user-data');
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = tempUserData;

    // 1. Self-Signed X.509 v3 TLS Identity, Leaf SHA-256 Pinning & HTTPS-Only Non-Loopback Sanitizer
    {
      const id = generateSelfSignedCompanionTlsIdentity('wave1-node', 'staker.tail99.ts.net');
      const x509 = new crypto.X509Certificate(id.certPem);
      assert.equal(id.fingerprintSha256, computeCertLeafFingerprintSha256(id.certPem));
      assert.match(id.fingerprintSha256, /^sha256:[0-9a-f]{64}$/);
      assert.ok(x509.subjectAltName?.includes('IP Address:127.0.0.1'), 'SAN must include 127.0.0.1');
      assert.ok(x509.subjectAltName?.includes('DNS:localhost'), 'SAN must include localhost');
      assert.ok(
        x509.subjectAltName?.includes('DNS:staker.tail99.ts.net'),
        'SAN must include Tailscale MagicDNS when present'
      );
      assert.ok(Date.parse(x509.validTo) > Date.now() + 300 * 24 * 60 * 60 * 1000);

      // Strict HTTPS-only non-loopback check & unconditional http://*.ts.net rejection
      const fallback = 'https://127.0.0.1:3001';
      assert.equal(
        sanitizeCompanionBaseUrl('http://staker.tail99.ts.net', fallback),
        fallback,
        'Cleartext http://*.ts.net must ALWAYS be rejected'
      );
      assert.equal(
        sanitizeCompanionBaseUrl('http://192.168.1.50:3001', fallback, {
          requireHttpsNonLoopback: true,
        }),
        fallback,
        'Cleartext LAN HTTP must be rejected when requireHttpsNonLoopback is enabled'
      );
      assert.equal(
        sanitizeCompanionBaseUrl('http://100.88.12.4:3001', fallback, {
          requireHttpsNonLoopback: true,
        }),
        fallback,
        'Cleartext Tailscale CGNAT HTTP must be rejected when requireHttpsNonLoopback is enabled'
      );
      assert.equal(
        sanitizeCompanionBaseUrl('https://192.168.1.50:3001/', fallback, {
          requireHttpsNonLoopback: true,
        }),
        'https://192.168.1.50:3001'
      );
      assert.equal(
        sanitizeCompanionBaseUrl('https://staker.tail99.ts.net/extra', fallback, {
          requireHttpsNonLoopback: true,
        }),
        'https://staker.tail99.ts.net'
      );

      results.push({
        name: 'P1-1 X.509 v3 TLS Cert Generation, SANs, Leaf SHA-256 Pin & Strict HTTPS URL Guard',
        detail: `Verified ECDSA P-256 X.509 v3 cert (${id.fingerprintSha256.slice(0, 22)}…) and blocked cleartext LAN/*.ts.net URLs.`,
      });
    }

    // 2. Dedicated HTTPS TLS 1.3 Listener, Scoped Hashed Tokens, Bootstrap Exchange, SSE Kill on rotateToken & UDP Hardening
    {
      const engine = new OrchestratorEngine();
      const basePort = await findFreePort(39510);
      const companion = new PoolOpsCompanionService(engine, basePort);
      try {
        // Before pairing code is created, pairingUri must be null (never exposes live mlpo_live_ token!)
        const initialInfo = await companion.getPairingInfo();
        assert.equal(initialInfo.token, null);
        assert.equal(initialInfo.pairingUri, null);
        assert.match(initialInfo.certFingerprintSha256, /^sha256:[0-9a-f]{64}$/);

        // Start dedicated HTTPS TLS 1.3 companion listener
        const started = await companion.setAllowMobileLanAccess(true);
        assert.equal(started.ok, true, `Dedicated HTTPS companion listener must start: ${started.error}`);
        const listenPort = companion.getEffectiveCompanionPort();
        assert.ok(listenPort !== basePort);

        const infoWithCode = await companion.getPairingInfo(`https://127.0.0.1:${listenPort}`);
        assert.ok(infoWithCode.pairCode && /^\d{6}$/.test(infoWithCode.pairCode));
        assert.ok(infoWithCode.pairingUri, 'Active pairing session must expose single-use bootstrap pairingUri');
        assert.ok(
          infoWithCode.pairingUri.includes('token=mlpo_pair_'),
          'pairingUri must embed short-lived mlpo_pair_ bootstrap token, NEVER live mlpo_live_'
        );
        assert.equal(
          infoWithCode.pairingUri.includes('mlpo_live_'),
          false,
          'pairingUri must NEVER contain a live mlpo_live_ Bearer token'
        );
        assert.ok(
          infoWithCode.pairingUri.includes(encodeURIComponent(infoWithCode.certFingerprintSha256)),
          'pairingUri must embed TLS leaf cert SHA-256 pin (fp=sha256:...)'
        );

        // Plaintext HTTP must NOT succeed against the dedicated HTTPS listener
        const plainHttpAttempt = await rawHttpRequest({
          port: listenPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
        }).catch(() => ({ status: 0, headers: {}, body: '' }));
        assert.notEqual(
          plainHttpAttempt.status,
          200,
          'Dedicated companion port must reject cleartext HTTP'
        );

        // Exchange 6-digit code over HTTPS TLS 1.3 and verify cert pin match
        const exch1 = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          body: JSON.stringify({ code: infoWithCode.pairCode }),
        });
        assert.equal(exch1.status, 200);
        assert.equal(exch1.tlsProtocol, 'TLSv1.3', 'Dedicated listener must negotiate TLS 1.3');
        assert.equal(
          exch1.peerCertSha256,
          infoWithCode.certFingerprintSha256,
          'Peer certificate DER SHA-256 must match advertised fp pin bit-for-bit'
        );
        const exch1Json = JSON.parse(exch1.body) as {
          ok: boolean;
          token: string;
          scope: string;
          cert_fingerprint_sha256: string;
          fp: string;
          base_url: string;
        };
        assert.equal(exch1Json.ok, true);
        assert.ok(exch1Json.token.startsWith('mlpo_live_'));
        assert.equal(exch1Json.scope, 'read:telemetry');
        assert.equal(exch1Json.cert_fingerprint_sha256, infoWithCode.certFingerprintSha256);
        assert.equal(exch1Json.fp, infoWithCode.certFingerprintSha256);
        assert.ok(exch1Json.base_url.startsWith('https://'));

        // Replaying consumed 6-digit code must fail with 401
        const replayExch = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          body: JSON.stringify({ code: infoWithCode.pairCode }),
        });
        assert.equal(replayExch.status, 401, 'Consumed pairing code must not be reusable');

        // Also test bootstrap_token exchange (QR scan flow)
        const pairSession2 = companion.generateOneTimePairCode();
        const exch2 = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          body: JSON.stringify({ bootstrap_token: pairSession2.bootstrapToken }),
        });
        assert.equal(exch2.status, 200);
        const exch2Json = JSON.parse(exch2.body) as { token: string; scope: string };
        assert.ok(exch2Json.token.startsWith('mlpo_live_'));
        assert.notEqual(exch2Json.token, exch1Json.token, 'Each paired device must get a unique token');

        // Verify companion-interop.json on disk stores ONLY SHA-256 hashes (zero plaintext mlpo_live_)
        const companionDiskRaw = fs.readFileSync(
          path.join(tempUserData, 'companion-interop.json'),
          'utf8'
        );
        assert.equal(
          companionDiskRaw.includes('mlpo_live_'),
          false,
          'companion-interop.json must NEVER store raw mlpo_live_ tokens'
        );
        const expectedHash1 = crypto.createHash('sha256').update(exch1Json.token, 'utf8').digest('hex');
        assert.ok(
          companionDiskRaw.includes(expectedHash1),
          'companion-interop.json must persist SHA-256 hash of issued device token'
        );

        // Verify companion-tls.json on Windows seals private key with DPAPI (zero plaintext PRIVATE KEY)
        const tlsDiskPath = path.join(tempUserData, 'companion-tls.json');
        if (process.platform === 'win32' && fs.existsSync(tlsDiskPath)) {
          const tlsDiskRaw = fs.readFileSync(tlsDiskPath, 'utf8');
          assert.equal(
            tlsDiskRaw.includes('BEGIN PRIVATE KEY'),
            false,
            'companion-tls.json on Windows must NEVER store plaintext private key PEM'
          );
          assert.ok(tlsDiskRaw.includes('"dpapiProtectedKeyBase64": "'));
        }

        // Verify read:telemetry scope: GET /health works, POST /watchlist/import is strictly 403
        const healthOk = await httpsJsonRequest({
          port: listenPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: { Authorization: `Bearer ${exch1Json.token}` },
        });
        assert.equal(healthOk.status, 200);

        const watchlistMutateRes = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/watchlist/import',
          headers: { Authorization: `Bearer ${exch1Json.token}` },
          body: JSON.stringify({ entries: [{ identifier: 'mtc1test', kind: 'WALLET_ADDRESS' }] }),
        });
        assert.equal(
          watchlistMutateRes.status,
          403,
          'read:telemetry token must be rejected with 403 on mutating /watchlist/import'
        );

        // Verify Browser Origin / Sec-Fetch-Site headers are blocked with 403 on companion listener
        const browserOriginRes = await httpsJsonRequest({
          port: listenPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Authorization: `Bearer ${exch1Json.token}`,
            Origin: 'https://evil.example.com',
          },
        });
        assert.equal(browserOriginRes.status, 403, 'Origin header must be rejected on /api/poolops/v1/*');

        // Verify rotateToken() immediately terminates active SSE streams AND invalidates old pair codes
        const stalePairBeforeRotate = companion.generateOneTimePairCode();
        let sseClosed = false;
        await new Promise<void>((resolve, reject) => {
          const sseReq = https.request(
            {
              host: '127.0.0.1',
              port: listenPort,
              method: 'GET',
              path: '/api/poolops/v1/events/stream',
              rejectUnauthorized: false,
              headers: {
                Host: `127.0.0.1:${listenPort}`,
                Authorization: `Bearer ${exch1Json.token}`,
              },
            },
            (res) => {
              assert.equal(res.statusCode, 200);
              let triggered = false;
              res.on('data', (chunk) => {
                if (!triggered && chunk.toString('utf8').includes(': connected')) {
                  triggered = true;
                  companion.rotateToken();
                }
              });
              res.on('end', () => {
                sseClosed = true;
                resolve();
              });
              res.on('close', () => {
                sseClosed = true;
                resolve();
              });
            }
          );
          sseReq.on('error', () => {
            sseClosed = true;
            resolve();
          });
          sseReq.setTimeout(3000, () => reject(new Error('SSE stream was NOT terminated by rotateToken()')));
          sseReq.end();
        });
        assert.equal(sseClosed, true, 'rotateToken() must immediately terminate live SSE streams');

        const afterRotateHealth = await httpsJsonRequest({
          port: listenPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: { Authorization: `Bearer ${exch1Json.token}` },
        });
        assert.equal(afterRotateHealth.status, 401, 'Old Bearer token must fail with 401 after rotateToken()');

        const staleCodeAfterRotate = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          body: JSON.stringify({ code: stalePairBeforeRotate.code }),
        });
        assert.equal(
          staleCodeAfterRotate.status,
          401,
          'Pre-rotation 6-digit code must be invalidated by rotateToken()'
        );

        // Verify hardened UDP 41235 reply strips tailscale_url & pair_code_active and advertises HTTPS
        if ((await companion.getPairingInfo()).lanDiscoveryActive) {
          const udpReply = await new Promise<Record<string, unknown> | null>((resolve) => {
            const client = dgram.createSocket('udp4');
            const timer = setTimeout(() => {
              try {
                client.close();
              } catch {}
              resolve(null);
            }, 1200);
            client.on('message', (msg) => {
              clearTimeout(timer);
              try {
                client.close();
              } catch {}
              try {
                resolve(JSON.parse(msg.toString('utf8')) as Record<string, unknown>);
              } catch {
                resolve(null);
              }
            });
            const probe = Buffer.from(LAN_DISCOVERY_PROBE_MAGIC, 'utf8');
            client.send(probe, 0, probe.length, LAN_DISCOVERY_UDP_PORT, '127.0.0.1');
          });
          assert.ok(udpReply, 'Hardened UDP responder must reply to loopback/RFC1918 probe');
          assert.equal(udpReply.tailscale_url, undefined, 'UDP reply must strip tailscale_url');
          assert.equal(udpReply.pair_code_active, undefined, 'UDP reply must strip pair_code_active');
          if (typeof udpReply.base_url === 'string' && udpReply.base_url.length > 0) {
            assert.ok(
              udpReply.base_url.startsWith('https://'),
              `UDP base_url must use https:// (got ${udpReply.base_url})`
            );
          }
        }

        results.push({
          name: 'P1-1 / P1-2 HTTPS TLS 1.3 Listener, Hashed Scoped Tokens, SSE Kill & UDP Hardening',
          detail: 'Verified TLS 1.3 + DER pin match, SHA-256-hashed per-device read:telemetry tokens, 403 on watchlist/import & Origin, rotateToken() SSE termination, and stripped UDP replies.',
        });
      } finally {
        companion.dispose();
        engine.dispose();
      }
    }

    // 3. Cold Decommission Single-Use Broadcast Nonce Contract (P0-1 / P1-2)
    {
      const nonceHex = crypto.randomBytes(32).toString('hex');
      const poolId = generateDeterministicMintlayerAddress('mpool', 'wave1-nonce-pool');
      const coldAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-nonce-cold');
      const deepLink = buildColdDecommissionDeepLink({
        scheme: 'mintlayeraio',
        poolId,
        outputAddress: coldAddr,
        unsignedHex: 'aa'.repeat(32),
        callbackUrl: 'https://192.168.1.50:3001/api/poolops/v1/cold-decommission/broadcast',
        broadcastNonce: nonceHex,
      });
      const parsedLink = new URL(deepLink);
      assert.equal(parsedLink.searchParams.get('nonce'), nonceHex);
      assert.equal(
        parsedLink.searchParams.get('callback_url'),
        'https://192.168.1.50:3001/api/poolops/v1/cold-decommission/broadcast'
      );

      // Verify /api/poolops/v1/cold-decommission/broadcast rejects missing/malformed nonce with 403
      // and forwards valid X-PoolOps-Decommission-Nonce / broadcast_nonce with requireBroadcastNonce: true
      const receivedCalls: Array<{ hex: string; opts: Record<string, unknown> }> = [];
      let nonceConsumed = false;
      const mockEngine = {
        getState: () => ({
          mode: 'mainnet',
          pools: [],
          auditLogs: [],
          storageIsolation: { resolvedUserDataDir: path.join(tempRoot, 'mock-nonce-user-data') },
          vault: { mainWalletDepositAddress: '', coldDecommissionAddress: coldAddr },
          liveDaemonWallet: { daemonReachable: true, stakingStatus: 'staking', walletLocked: false },
          startupController: { nodePhase: { running: true, syncedToTip: true }, walletPhase: { running: true }, stakingPhase: { stakingStatusResult: 'Staking' } },
          sharedNodeDaemon: { syncProgressPct: 100, chainHeight: 100, version: '1.2.0' },
          benchmark: { liveChainHeight: 100, liveNetworkStakeMl: 189_000_000, fairMarket: { estimatedAnnualYieldRangePct: [15, 20] } },
          watchdogStatus: { peerCount: 20 },
          safeguards: { peerFirewall: { activePeerCount: 20, minHealthyPeers: 8 }, clockDrift: { alertActive: false } },
          resourceGuard: { lowDiskBrake: { emergencyBrakeActive: false, emergencyThresholdGb: 5 }, hardwareLimit: {}, metrics: {} },
          dashboardTelemetry: {
            nodeHealth: { nodeDaemonReachable: true, walletDaemonReachable: true, isInitialBlockDownload: false, uptimeSeconds: 100 },
            networkPulse: { currentHeight: 100, targetBlockTimeSeconds: 120, observedAvgBlockTimeSeconds: 120, lastBlockTimestamp: '', sampleCount: 1 },
            fleetYield: { activePoolCount: 0, totalPledgeMl: 0, totalSelfDelegatedMl: 0, totalExternalDelegatedMl: 0, totalFleetStakeMl: 0, blocks24h: 0, blocks7d: 0, blocks30d: 0, estDailyYieldMl: 0, estMonthlyYieldMl: 0 },
            harvestQueue: { eligiblePoolCount: 0, nextBatchCount: 0, remainingAfterNextBatch: 0, inMempoolCooldownCount: 0, maxPerTick: 1, lastHarvestAt: null, totalAutoHarvestedMl: 0, nextAutopilotSyncInSeconds: 60 },
            rpcIndexer: { walletRpcLastLatencyMs: 1, walletRpcAvgLatencyMs: 1, walletRpcErrorCount: 0, nodeRpcLastLatencyMs: 1, indexerFreshPoolCount: 0, indexerStalePoolCount: 0, indexerTotalTrackedPools: 0, indexer429Count: 0, indexerErrorCount: 0 },
            anomalies: [],
          },
        }),
        broadcastSignedTransaction: async (hex: string, opts: Record<string, unknown>) => {
          receivedCalls.push({ hex, opts });
          if (opts.requireBroadcastNonce && (opts.broadcastNonce !== nonceHex || nonceConsumed)) {
            return { ok: false, error: 'Invalid or already-consumed broadcast nonce.' };
          }
          nonceConsumed = true;
          return { ok: true, txId: 'deadbeef'.repeat(8) };
        },
      } as unknown as OrchestratorEngine;

      const mockPort = await findFreePort(39560);
      const mockApp = express();
      mockApp.use(express.json({ limit: '256kb' }));
      const mockCompanion = new PoolOpsCompanionService(mockEngine, mockPort);
      mockCompanion.mountPoolOpsV1Endpoints(mockApp, false);
      const mockSrv = await new Promise<net.Server>((resolve) => {
        const s = mockApp.listen(mockPort, '127.0.0.1', () => resolve(s));
      });
      try {
        const pairCode = mockCompanion.generateOneTimePairCode();
        const exch = await rawHttpRequest({
          port: mockPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          body: JSON.stringify({ code: pairCode.code }),
        });
        const { token } = JSON.parse(exch.body) as { token: string };

        // 3a. Missing nonce -> 403 Forbidden (read:telemetry token alone CANNOT broadcast)
        const noNonceRes = await rawHttpRequest({
          port: mockPort,
          method: 'POST',
          path: '/api/poolops/v1/cold-decommission/broadcast',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ signed_tx_hex: 'ab'.repeat(40), pool_id: poolId }),
        });
        assert.equal(noNonceRes.status, 403, 'Broadcast without single-use nonce must return 403');
        assert.equal(receivedCalls.length, 0);

        // 3b. Valid nonce via X-PoolOps-Decommission-Nonce header -> 200 OK
        const validHeaderNonceRes = await rawHttpRequest({
          port: mockPort,
          method: 'POST',
          path: '/api/poolops/v1/cold-decommission/broadcast',
          headers: {
            Authorization: `Bearer ${token}`,
            'X-PoolOps-Decommission-Nonce': nonceHex,
          },
          body: JSON.stringify({ signed_tx_hex: 'ab'.repeat(40), pool_id: poolId }),
        });
        assert.equal(validHeaderNonceRes.status, 200);
        assert.equal(receivedCalls.length, 1);
        assert.equal(receivedCalls[0].opts.broadcastNonce, nonceHex);
        assert.equal(receivedCalls[0].opts.requireBroadcastNonce, true);
        assert.equal(receivedCalls[0].opts.requirePendingMatch, true);

        // 3c. Replay same nonce via JSON body -> 403 Forbidden
        const replayNonceRes = await rawHttpRequest({
          port: mockPort,
          method: 'POST',
          path: '/api/poolops/v1/cold-decommission/broadcast',
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            signed_tx_hex: 'ab'.repeat(40),
            pool_id: poolId,
            broadcast_nonce: nonceHex,
          }),
        });
        assert.equal(replayNonceRes.status, 403, 'Replayed broadcast nonce must return 403');
      } finally {
        mockCompanion.dispose();
        await new Promise<void>((resolve) => mockSrv.close(() => resolve()));
      }

      results.push({
        name: 'P0-1 / P1-2 Single-Use Cold Decommission Broadcast Nonce Gate',
        detail: 'Verified nonce= URI param, 403 rejection when nonce missing/replayed, and X-PoolOps-Decommission-Nonce forwarding.',
      });
    }

    // 4. Live server.ts Hardening: Fail-Closed Auth (Short & Unset Token), Loopback Bind, Sec-Fetch-Site, Origin & Tailscale HTTPS Preservation
    {
      const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const distDir = path.join(tempRoot, 'mock-dist');
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>HUD</title>', 'utf8');

      // 4a. Short ML_DESKTOP_SESSION_TOKEN (< 32 chars) must fail closed and exit non-zero
      const shortTokenExitCode = await new Promise<number | null>((resolve) => {
        const proc = spawn(process.execPath, [tsxCli, 'server.ts'], {
          cwd: process.cwd(),
          windowsHide: true,
          stdio: 'ignore',
          env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: '39590',
            ML_DESKTOP_DIST_DIR: distDir,
            ML_DESKTOP_SESSION_TOKEN: 'too-short-token',
            ML_POOLOPS_DATA_ROOT: tempRoot,
            ML_POOLOPS_USER_DATA_DIR: path.join(tempRoot, 'short-tok-user-data'),
            ML_POOLOPS_OFFLINE_TEST_MODE: '1',
            MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:59930',
            MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:59934',
          },
        });
        const timer = setTimeout(() => {
          proc.kill('SIGTERM');
          resolve(0);
        }, 8000);
        proc.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.notEqual(shortTokenExitCode, 0, 'Short ML_DESKTOP_SESSION_TOKEN must fail closed (non-zero exit)');

      // 4b. Unset ML_DESKTOP_SESSION_TOKEN + ML_DESKTOP_BIND_HOST=0.0.0.0 -> auto-generates random token (401) & forces 127.0.0.1
      const unsetPort = await findFreePort(39600);
      const unsetEnv = { ...process.env };
      delete unsetEnv.ML_DESKTOP_SESSION_TOKEN;
      const unsetProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...unsetEnv,
          NODE_ENV: 'production',
          PORT: String(unsetPort),
          ML_DESKTOP_BIND_HOST: '0.0.0.0',
          ML_DESKTOP_DIST_DIR: distDir,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: path.join(tempRoot, 'unset-tok-user-data'),
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:59930',
          MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:59934',
        },
      });
      let unsetStdout = '';
      unsetProc.stdout?.on('data', (c) => {
        unsetStdout += c.toString('utf8');
      });
      try {
        let ready = false;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          try {
            const probe = await rawHttpRequest({
              port: unsetPort,
              method: 'GET',
              path: '/api/state',
              headers: { 'X-PoolOps-HUD': '1' },
            });
            if (probe.status === 401) {
              ready = true;
              break;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 200));
        }
        assert.equal(ready, true, 'Standalone server without ML_DESKTOP_SESSION_TOKEN must enforce auto-generated token (401)');
        assert.ok(
          unsetStdout.includes(`http://127.0.0.1:${unsetPort}`),
          `Server must force 127.0.0.1 bind ignoring ML_DESKTOP_BIND_HOST=0.0.0.0 (stdout: ${unsetStdout.trim()})`
        );

        const revealUnauth = await rawHttpRequest({
          port: unsetPort,
          method: 'POST',
          path: '/api/vault/addresses',
          headers: { 'X-PoolOps-HUD': '1' },
          body: JSON.stringify({ mainWalletDepositAddress: '', coldDecommissionAddress: '' }),
        });
        assert.equal(revealUnauth.status, 401);
      } finally {
        unsetProc.kill('SIGTERM');
      }

      // 4c. Live server with valid token: Sec-Fetch-Site: same-site blocked, Origin on /api/poolops/v1 blocked, Tailscale Host stays https://, arbitrary outputAddress rejected
      const authPort = await findFreePort(39630);
      const desktopToken = crypto.randomBytes(32).toString('hex');
      const authProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
        cwd: process.cwd(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(authPort),
          ML_DESKTOP_BIND_HOST: '127.0.0.1',
          ML_DESKTOP_DIST_DIR: distDir,
          ML_DESKTOP_SESSION_TOKEN: desktopToken,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: path.join(tempRoot, 'auth-server-user-data'),
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:59930',
          MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:59934',
        },
      });
      try {
        let ready = false;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          try {
            const probe = await rawHttpRequest({
              port: authPort,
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
          } catch {}
          await new Promise((r) => setTimeout(r, 200));
        }
        assert.equal(ready, true, 'Authenticated test server must boot');

        // Sec-Fetch-Site: same-site (another localhost port) must be rejected with 403 on GET /api/state
        const sameSiteGet = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/state',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'Sec-Fetch-Site': 'same-site',
          },
        });
        assert.equal(sameSiteGet.status, 403, 'Sec-Fetch-Site: same-site must be rejected on desktop /api/*');

        const sameOriginGet = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/state',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'Sec-Fetch-Site': 'same-origin',
          },
        });
        assert.equal(sameOriginGet.status, 200, 'Sec-Fetch-Site: same-origin must succeed');

        // Generate 6-digit pair code, then fire 6 cross-site/non-JSON browser DoS attempts — code must survive!
        const pairRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/pair-code',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({}),
        });
        assert.equal(pairRes.status, 200);
        const { pairCode } = JSON.parse(pairRes.body) as { pairCode: string };
        assert.match(pairCode, /^\d{6}$/);

        for (let i = 0; i < 6; i += 1) {
          const originDos = await rawHttpRequest({
            port: authPort,
            method: 'POST',
            path: '/api/poolops/v1/pair/exchange',
            headers: {
              Origin: 'https://evil.attacker.example',
              'Sec-Fetch-Site': 'cross-site',
              'Content-Type': 'text/plain',
            },
            body: 'spam',
            omitDefaultContentType: true,
          });
          assert.equal(originDos.status, 403, 'Browser Origin/Sec-Fetch-Site must be blocked with 403 before consuming pair-code failures');
        }

        // Legitimate exchange over Tailscale serve Host header must STILL succeed and preserve https://
        const tsExchange = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: {
            Host: 'my-staker.tail99.ts.net',
          },
          body: JSON.stringify({ code: pairCode }),
        });
        assert.equal(tsExchange.status, 200, 'Active pair code must survive blocked cross-site DoS attempts');
        const tsJson = JSON.parse(tsExchange.body) as { base_url: string; fp?: string };
        assert.equal(
          tsJson.base_url,
          'https://my-staker.tail99.ts.net',
          'tailscale serve *.ts.net exchange must preserve https:// and never downgrade to http://'
        );
        assert.equal(
          tsJson.fp,
          undefined,
          'CA-signed *.ts.net exchange must omit self-signed LAN fp so Let\'s Encrypt cert verifies'
        );

        // Arbitrary outputAddress override on /api/mainnet/cold-decommission-request must be rejected with 400
        const attackerCold = generateDeterministicMintlayerAddress('mtc', 'wave1-attacker-cold');
        const poolId = generateDeterministicMintlayerAddress('mpool', 'wave1-test-pool');
        const overrideRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/mainnet/cold-decommission-request',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ poolId, outputAddress: attackerCold }),
        });
        assert.equal(overrideRes.status, 400, 'Arbitrary outputAddress override must be rejected with 400');

        // Custom HTTPS Tunnel URL management + strict desktop route isolation on server.ts
        const unauthTunnelRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/tunnel-url',
          headers: { 'X-PoolOps-HUD': '1' },
          body: JSON.stringify({ customTunnelUrl: 'https://tunnel-test.example.com' }),
        });
        assert.equal(unauthTunnelRes.status, 401, 'POST /api/companion/tunnel-url must require desktop session token');

        const missingHudTunnelRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/tunnel-url',
          headers: { 'X-PoolOps-Desktop-Token': desktopToken },
          body: JSON.stringify({ customTunnelUrl: 'https://tunnel-test.example.com' }),
        });
        assert.equal(missingHudTunnelRes.status, 403, 'POST /api/companion/tunnel-url must require X-PoolOps-HUD header');

        const badTunnelRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/tunnel-url',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ customTunnelUrl: 'http://tunnel-test.example.com' }),
        });
        assert.equal(badTunnelRes.status, 400, 'Cleartext http:// tunnel URL must be rejected with 400');

        const saveTunnelRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/tunnel-url',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ customTunnelUrl: 'https://Tunnel-Test.Example.com/' }),
        });
        assert.equal(saveTunnelRes.status, 200);
        const savedTunnelInfo = JSON.parse(saveTunnelRes.body) as {
          customTunnelUrl: string | null;
          defaultBaseUrl: string;
          usesCaSignedTls: boolean;
          pairCode: string | null;
          pairingUri: string | null;
        };
        assert.equal(savedTunnelInfo.customTunnelUrl, 'https://tunnel-test.example.com');
        assert.equal(savedTunnelInfo.defaultBaseUrl, 'https://tunnel-test.example.com');
        assert.equal(savedTunnelInfo.usesCaSignedTls, true);
        assert.ok(savedTunnelInfo.pairCode && /^\d{6}$/.test(savedTunnelInfo.pairCode));
        assert.ok(
          savedTunnelInfo.pairingUri &&
            savedTunnelInfo.pairingUri.includes(encodeURIComponent('https://tunnel-test.example.com')) &&
            !savedTunnelInfo.pairingUri.includes('&fp='),
          'Saved CA-signed tunnel pairing URI must embed tunnel origin and omit self-signed fp='
        );

        // Exchange pairing code over custom tunnel Host header on port 3000
        const tunnelExchRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: { Host: 'tunnel-test.example.com' },
          body: JSON.stringify({ code: savedTunnelInfo.pairCode }),
        });
        assert.equal(tunnelExchRes.status, 200, 'Configured custom tunnel Host must be accepted on /api/poolops/v1/pair/exchange');
        const tunnelExchJson = JSON.parse(tunnelExchRes.body) as {
          token: string;
          base_url: string;
          fp?: string;
          cert_fingerprint_sha256?: string;
        };
        assert.equal(tunnelExchJson.base_url, 'https://tunnel-test.example.com');
        assert.equal(tunnelExchJson.fp, undefined, 'CA-signed custom tunnel exchange must omit self-signed fp');
        assert.equal(tunnelExchJson.cert_fingerprint_sha256, undefined);

        const tunnelHealthOk = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: 'tunnel-test.example.com',
            Authorization: `Bearer ${tunnelExchJson.token}`,
          },
        });
        assert.equal(tunnelHealthOk.status, 200, 'Authenticated /api/poolops/v1/health must succeed over configured custom tunnel Host');

        // Unconfigured public Host must still be blocked on /api/poolops/v1/*
        const wrongHostHealth = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: 'other-attacker.example.com',
            Authorization: `Bearer ${tunnelExchJson.token}`,
          },
        });
        assert.equal(wrongHostHealth.status, 403, 'Unconfigured public Host header must remain blocked with 403');

        // Desktop HUD & management APIs MUST remain strictly blocked with 403 even for the configured tunnel Host!
        const desktopRootViaTunnel = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/',
          headers: { Host: 'tunnel-test.example.com' },
        });
        assert.equal(desktopRootViaTunnel.status, 403, 'Desktop HUD / must stay 403 on custom tunnel Host');

        const desktopStateViaTunnel = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/state',
          headers: {
            Host: 'tunnel-test.example.com',
            'X-PoolOps-Desktop-Token': desktopToken,
          },
        });
        assert.equal(desktopStateViaTunnel.status, 403, 'Desktop /api/state must stay 403 on custom tunnel Host');

        const companionMgmtViaTunnel = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/companion/pairing',
          headers: {
            Host: 'tunnel-test.example.com',
            'X-PoolOps-Desktop-Token': desktopToken,
          },
        });
        assert.equal(companionMgmtViaTunnel.status, 403, 'Desktop /api/companion/* must stay 403 on custom tunnel Host');

        // L1: JSON array [] on POST /api/companion/tunnel-url must return 400 and NOT disable the tunnel
        const arrayBodyTunnelRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/tunnel-url',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify([]),
        });
        assert.equal(
          arrayBodyTunnelRes.status,
          400,
          'L1: JSON array body on POST /api/companion/tunnel-url must return HTTP 400'
        );

        // M6: Reverse-proxy forwarding headers on desktop HUD routes (even with rewritten loopback Host) must return 403
        const proxyHeaderCases: Array<Record<string, string>> = [
          { 'CF-Ray': '9a1b2c3d-IAD' },
          { 'X-Forwarded-For': '203.0.113.10' },
          { 'X-Forwarded-Host': 'tunnel-test.example.com' },
          { 'X-Forwarded-Proto': 'https' },
          { Forwarded: 'for=203.0.113.10;proto=https' },
        ];
        for (const proxyHeader of proxyHeaderCases) {
          const proxiedHudRoot = await rawHttpRequest({
            port: authPort,
            method: 'GET',
            path: '/',
            headers: {
              Host: `127.0.0.1:${authPort}`,
              ...proxyHeader,
            },
          });
          assert.equal(
            proxiedHudRoot.status,
            403,
            `M6: Desktop HUD / must reject forwarding header ${JSON.stringify(proxyHeader)} with 403`
          );
          const proxiedApiState = await rawHttpRequest({
            port: authPort,
            method: 'GET',
            path: '/api/state',
            headers: {
              Host: `127.0.0.1:${authPort}`,
              'X-PoolOps-Desktop-Token': desktopToken,
              ...proxyHeader,
            },
          });
          assert.equal(
            proxiedApiState.status,
            403,
            `M6: Desktop /api/state must reject forwarding header ${JSON.stringify(proxyHeader)} with 403`
          );
        }

        // H2: Cleartext X-Forwarded-Proto: http and Forwarded: proto=http must be rejected with 403 even while tunnel is active
        const cleartextProtoXfp = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: `127.0.0.1:${authPort}`,
            'X-Forwarded-Proto': 'http',
            Authorization: `Bearer ${tunnelExchJson.token}`,
          },
        });
        assert.equal(
          cleartextProtoXfp.status,
          403,
          'H2: Cleartext X-Forwarded-Proto: http on /api/poolops/v1/* must return 403'
        );

        const cleartextProtoFwd = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: `127.0.0.1:${authPort}`,
            Forwarded: 'for=203.0.113.10;proto=http',
            Authorization: `Bearer ${tunnelExchJson.token}`,
          },
        });
        assert.equal(
          cleartextProtoFwd.status,
          403,
          'H2: Cleartext Forwarded: proto=http on /api/poolops/v1/* must return 403'
        );

        // Disabling custom tunnel immediately revokes Host acceptance AND rewritten-Host proxied requests
        const clearTunnelRes = await rawHttpRequest({
          port: authPort,
          method: 'POST',
          path: '/api/companion/tunnel-url',
          headers: {
            'X-PoolOps-Desktop-Token': desktopToken,
            'X-PoolOps-HUD': '1',
          },
          body: JSON.stringify({ customTunnelUrl: '' }),
        });
        assert.equal(clearTunnelRes.status, 200);
        const clearedInfo = JSON.parse(clearTunnelRes.body) as { customTunnelUrl: string | null };
        assert.equal(clearedInfo.customTunnelUrl, null);

        const healthAfterClear = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: 'tunnel-test.example.com',
            Authorization: `Bearer ${tunnelExchJson.token}`,
          },
        });
        assert.equal(healthAfterClear.status, 403, 'Disabled custom tunnel Host must immediately return 403');

        // H2: Loopback Host (including non-canonical/parser-differential variants) + forwarding headers MUST return 403 when disabled
        for (const bypassHost of [
          `127.0.0.1:${authPort}`,
          '127.0.0.1:',
          'localhost:',
          '[::1]:',
          '127.0.0.1:0003000',
          `127.1:${authPort}`,
          `2130706433:${authPort}`,
          `0x7f000001:${authPort}`,
          `[::0:0:0:0:0:0:1]:${authPort}`,
        ]) {
          const rewrittenHostAfterClear = await rawHttpRequest({
            port: authPort,
            method: 'GET',
            path: '/api/poolops/v1/health',
            headers: {
              Host: bypassHost,
              'CF-Ray': 'disabled-tunnel-probe',
              'X-Forwarded-For': '203.0.113.10',
              Authorization: `Bearer ${tunnelExchJson.token}`,
            },
          });
          assert.equal(
            rewrittenHostAfterClear.status,
            403,
            `H2: Rewritten loopback Host (${bypassHost}) with CF-Ray/X-Forwarded-For must return 403 when Custom HTTPS Tunnel is disabled`
          );
        }

        // Tailscale Serve (Host: *.ts.net + X-Forwarded-Proto: https) stays unaffected while customTunnelUrl is disabled
        const tsServeHealthOk = await rawHttpRequest({
          port: authPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: 'my-staker.tail99.ts.net',
            'X-Forwarded-Proto': 'https',
            'X-Forwarded-For': '100.64.0.9',
            Authorization: `Bearer ${tunnelExchJson.token}`,
          },
        });
        assert.equal(
          tsServeHealthOk.status,
          200,
          'Tailscale Serve *.ts.net with X-Forwarded-Proto: https must stay allowed when customTunnelUrl is disabled'
        );
      } finally {
        authProc.kill('SIGTERM');
      }

      results.push({
        name: 'P1-3 / P1-9 / P2-3 / P0-1 Express Server Auth, Loopback Lock, Origin & Override Defense',
        detail: 'Verified fail-closed short/unset session token, hardcoded 127.0.0.1 bind, 403 same-site & /api/poolops/v1 Origin block, Tailscale https:// preservation, and arbitrary outputAddress rejection.',
      });
    }

    // 5. Clipboard Secret-Paste Firewall Regression (P1-12)
    {
      const realMlvaultJson = JSON.stringify({
        schema: 'ml-poolops.mlvault.v1',
        cipher: 'AES-256-GCM',
        ciphertextBase64: 'QUJDREVGR0hJSktMTU5PUA==',
      });
      const localVaultJson = JSON.stringify({
        schema: 'ml-poolops.local-vault.v2',
        ciphertextHex: 'deadbeef'.repeat(8),
        dpapiProtectedKeyBase64: 'AQAAANCMnd8BFdERjHoAwE',
      });
      const numberedRecoverySheet = Array.from({ length: 24 }, (_, i) =>
        `${String(i + 1).padStart(2, '0')}. abandon`
      ).join('\n');
      const liveCompanionToken = `mlpo_live_${'a1b2c3d4'.repeat(6)}`;
      const pairBootstrapToken = `mlpo_pair_${'f0e1d2c3'.repeat(6)}`;
      const pairingUri = `mintlayeraio://pair-poolops?v=1&base_url=https%3A%2F%2F192.168.1.50%3A3001&token=${pairBootstrapToken}&node_id=home`;

      for (const secret of [
        realMlvaultJson,
        localVaultJson,
        numberedRecoverySheet,
        liveCompanionToken,
        pairBootstrapToken,
        pairingUri,
      ]) {
        const det = detectSecretClipboardPayload(secret);
        assert.equal(det.isSecret, true, `Secret payload must be blocked: ${secret.slice(0, 48)}`);
        const res = sanitizePastedValue(secret, 'address');
        assert.equal(res.ok, false);
        assert.equal(res.blockedSecret, true);
      }

      const validAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-valid-addr');
      assert.equal(sanitizePastedValue(validAddr, 'address').ok, true);
      assert.equal(sanitizePastedValue('ab'.repeat(80), 'tx_hex').ok, true);

      results.push({
        name: 'P1-12 Clipboard Secret Firewall (.mlvault lowercase ciphertextBase64, Numbered Seeds & Tokens)',
        detail: 'Blocked real .mlvault JSON, local vault DPAPI/ciphertextHex JSON, 24-line numbered seed sheets, and mlpo_live_/mlpo_pair_ tokens.',
      });
    }

    // 6. Optional Remote Custom HTTPS Tunnel URL Validation, Persistence, Tamper Defense & Listener Guard
    {
      // Valid CA-signed origins
      const normDefaultPort = normalizeCustomTunnelUrl('https://PoolOps.Example.COM:443/');
      assert.equal(normDefaultPort.ok, true);
      if (normDefaultPort.ok) {
        assert.equal(normDefaultPort.normalizedUrl, 'https://poolops.example.com');
        assert.equal(normDefaultPort.host, 'poolops.example.com');
      }
      const normCustomPort = normalizeCustomTunnelUrl('https://poolops.example.com:8443/');
      assert.equal(normCustomPort.ok, true);
      if (normCustomPort.ok) {
        assert.equal(normCustomPort.normalizedUrl, 'https://poolops.example.com:8443');
        assert.equal(normCustomPort.host, 'poolops.example.com:8443');
      }
      assert.equal(normalizeCustomTunnelUrl('https://staker.tail99.ts.net').ok, true);

      // Invalid / dangerous tunnel URLs must fail closed
      const badTunnelInputs = [
        '',
        '   ',
        'http://poolops.example.com',
        'javascript:alert(1)',
        'https://192.168.1.50:3001',
        'https://8.8.8.8',
        'https://2130706433',
        'https://0x7f000001',
        'https://[::1]',
        'https://localhost',
        'https://node.local',
        'https://node.lan',
        'https://node.home.arpa',
        'https://node.internal',
        'https://singlelabel',
        'https://poolops.example.com/path',
        'https://poolops.example.com?a=1',
        'https://poolops.example.com#frag',
        'https://user:pass@poolops.example.com',
        'https://poolops.example.com\\evil',
        'https://poolops.example.com.',
        'https://staker.tail99.ts.net:3001',
        // L5: trailing empty colon, .onion, invisible Unicode format chars (incl. soft hyphen, ALM, MVS), and leading-zero ports
        'https://poolops.example.com:',
        'https://myvalidatorhiddenservice.onion',
        'https://poolops\u200b.example.com',
        'https://poolops\uFEFF.example.com',
        'https://poolops\u00AD.example.com',
        'https://poolops\u061C.example.com',
        'https://poolops\u180E.example.com',
        'https://poolops.example.com:08443',
        'https://poolops.example.com:0443',
        'https://poolops.example.com:0',
      ];
      for (const bad of badTunnelInputs) {
        assert.equal(
          normalizeCustomTunnelUrl(bad).ok,
          false,
          `normalizeCustomTunnelUrl must reject invalid tunnel URL: ${bad}`
        );
      }

      // Host header & base URL sanitizer opt-in scoping
      const fb = 'https://127.0.0.1:3001';
      assert.equal(isAllowedCompanionHostHeader('poolops.example.com'), false);
      assert.equal(isAllowedCompanionHostHeader('poolops.example.com', 'https://poolops.example.com'), true);
      assert.equal(isAllowedCompanionHostHeader('poolops.example.com:443', 'https://poolops.example.com'), true);
      assert.equal(isAllowedCompanionHostHeader('poolops.example.com:8443', 'https://poolops.example.com'), false);
      assert.equal(isAllowedCompanionHostHeader('evil.example.com', 'https://poolops.example.com'), false);
      assert.equal(isAllowedCompanionHostHeader('sub.poolops.example.com', 'https://poolops.example.com'), false);
      assert.equal(
        sanitizeCompanionBaseUrl('https://poolops.example.com/', fb, {
          requireHttpsNonLoopback: true,
          allowedCustomTunnelUrl: 'https://poolops.example.com',
        }),
        'https://poolops.example.com'
      );
      assert.equal(
        sanitizeCompanionBaseUrl('http://poolops.example.com', fb, {
          requireHttpsNonLoopback: true,
          allowedCustomTunnelUrl: 'https://poolops.example.com',
        }),
        fb
      );
      assert.equal(isCaSignedCompanionOrigin('https://poolops.example.com', 'https://poolops.example.com'), true);
      assert.equal(isCaSignedCompanionOrigin('https://192.168.1.50:3001', 'https://poolops.example.com'), false);

      // M5: Custom-port tunnel URL requires $http_host (host:port) — $host (port stripped) fails closed
      assert.equal(
        isAllowedCompanionHostHeader('poolops.example.com:8443', 'https://poolops.example.com:8443'),
        true,
        'M5: Preserved $http_host with custom port :8443 must be accepted'
      );
      assert.equal(
        isAllowedCompanionHostHeader('poolops.example.com', 'https://poolops.example.com:8443'),
        false,
        'M5: Stripped $host without :8443 must fail closed against custom-port tunnel'
      );

      // Shared reverse-proxy forwarding header & cleartext proto helpers (H2 / M1 / M6)
      assert.equal(hasReverseProxyForwardingHeaders({}), false);
      assert.equal(hasReverseProxyForwardingHeaders({ 'CF-Ray': 'abc' }), true);
      assert.equal(hasReverseProxyForwardingHeaders({ 'x-forwarded-for': '1.2.3.4' }), true);
      assert.equal(hasReverseProxyForwardingHeaders({ 'X-Forwarded-Host': 'a.b' }), true);
      assert.equal(hasReverseProxyForwardingHeaders({ 'X-Forwarded-Proto': 'https' }), true);
      assert.equal(hasReverseProxyForwardingHeaders({ Forwarded: 'for=1.2.3.4;proto=https' }), true);
      assert.equal(hasExplicitCleartextForwardedProto({ 'x-forwarded-proto': 'https' }), false);
      assert.equal(hasExplicitCleartextForwardedProto({ 'x-forwarded-proto': 'http' }), true);
      assert.equal(hasExplicitCleartextForwardedProto({ 'x-forwarded-proto': '"http"' }), true);
      assert.equal(hasExplicitCleartextForwardedProto({ 'x-forwarded-proto': 'https, http' }), true);
      assert.equal(
        hasExplicitCleartextForwardedProto({ 'X-Forwarded-Proto': 'https', 'x-forwarded-proto': 'http' }),
        true,
        'Mixed-case duplicate X-Forwarded-Proto headers must not hide cleartext http'
      );
      assert.equal(hasExplicitCleartextForwardedProto({ forwarded: 'for=1.2.3.4;proto=https' }), false);
      assert.equal(hasExplicitCleartextForwardedProto({ forwarded: 'for=1.2.3.4;proto=http' }), true);
      assert.equal(hasExplicitCleartextForwardedProto({ forwarded: 'for=1.2.3.4;proto="HTTP"' }), true);
      assert.equal(
        hasExplicitCleartextForwardedProto({
          forwarded: 'for=1.2.3.4; proto=http, for=5.6.7.8; proto=https',
        }),
        true,
        'Multi-hop Forwarded header with cleartext hop must be rejected'
      );
      for (const nonCanonicalLoopback of [
        '127.0.0.1:',
        'localhost:',
        '[::1]:',
        '127.0.0.1:0003000',
        '127.1:3000',
        '2130706433:3000',
        '0x7f000001:3000',
        '[::0:0:0:0:0:0:1]:3000',
      ]) {
        assert.equal(
          isAllowedCompanionHostHeader(nonCanonicalLoopback, null),
          false,
          `H2: Non-canonical loopback Host (${nonCanonicalLoopback}) must be rejected`
        );
        assert.equal(
          validateCompanionReverseProxyHeaders(
            nonCanonicalLoopback,
            { 'cf-ray': 'x', 'x-forwarded-for': '203.0.113.1' },
            null
          ).ok,
          false,
          `H2: validateCompanionReverseProxyHeaders must detect canonicalized loopback (${nonCanonicalLoopback})`
        );
      }
      assert.equal(isAllowedCompanionHostHeader('poolops.example.com:', 'https://poolops.example.com'), false);
      assert.equal(isAllowedCompanionHostHeader('poolops.example.com:08443', 'https://poolops.example.com:8443'), false);
      assert.equal(isAllowedCompanionHostHeader('3232235777:3001', null), false);
      assert.equal(
        sanitizeCompanionBaseUrl('https://192.168.1.50:', fb, { requireHttpsNonLoopback: true }),
        fb,
        'sanitizeCompanionBaseUrl must reject trailing empty colon'
      );
      assert.equal(
        validateCompanionReverseProxyHeaders('127.0.0.1:3001', { 'cf-ray': 'x' }, null).ok,
        false
      );
      assert.equal(
        validateCompanionReverseProxyHeaders('127.0.0.1:3001', { 'x-forwarded-proto': 'http' }, 'https://poolops.example.com').ok,
        false
      );
      assert.equal(
        validateCompanionReverseProxyHeaders('node.tail99.ts.net', { 'x-forwarded-proto': 'https' }, null).ok,
        true
      );

      // Service persistence, dedicated HTTPS listener Host check, loopback proxy fallback, H1/H2/M1/M4/L3/L8 & tamper recovery
      const tunnelSubDir = path.join(tempRoot, 'tunnel-unit-data');
      process.env.ML_POOLOPS_USER_DATA_DIR = tunnelSubDir;
      const engine = new OrchestratorEngine();
      const basePort = await findFreePort(39620);
      const comp = new PoolOpsCompanionService(engine, basePort);
      try {
        assert.equal(comp.getCustomTunnelUrl(), null);
        const setRes = comp.setCustomTunnelUrl('https://my-node.example.com/');
        assert.equal(setRes.ok, true);
        assert.equal(comp.getCustomTunnelUrl(), 'https://my-node.example.com');
        assert.equal(comp.getPreferredExternalBaseUrl(), 'https://my-node.example.com');
        // L8.6: Enabling custom tunnel records security audit log entry
        assert.ok(
          engine
            .getState()
            .auditLogs.some((l) => l.summary.includes('Enabled Custom HTTPS Companion Tunnel')),
          'L8.6: Enabling custom tunnel must record a security audit log entry'
        );

        const infoTunnel = await comp.getPairingInfo();
        assert.equal(infoTunnel.customTunnelUrl, 'https://my-node.example.com');
        assert.equal(infoTunnel.defaultBaseUrl, 'https://my-node.example.com');
        assert.equal(infoTunnel.usesCaSignedTls, true);
        assert.equal(infoTunnel.mainListenPort, basePort, 'L8: getPairingInfo must expose real mainListenPort');
        assert.equal(infoTunnel.detectedBaseUrls[0]?.kind, 'tunnel');
        assert.equal(
          infoTunnel.detectedBaseUrls.some((u) => u.kind === 'localhost'),
          false,
          'L8: Dead cleartext Localhost chip must be omitted when customTunnelUrl is active and listener is OFF'
        );
        assert.ok(infoTunnel.pairingUri && !infoTunnel.pairingUri.includes('&fp='));

        // Explicit LAN override still embeds self-signed fp=
        const infoLanOverride = await comp.getPairingInfo('https://192.168.1.50:3001');
        assert.equal(infoLanOverride.defaultBaseUrl, 'https://192.168.1.50:3001');
        assert.equal(infoLanOverride.usesCaSignedTls, false);
        assert.ok(infoLanOverride.pairingUri && infoLanOverride.pairingUri.includes('&fp='));

        // Dedicated HTTPS listener honors configured custom tunnel Host & blocks other public hosts
        const started = await comp.setAllowMobileLanAccess(true);
        assert.equal(started.ok, true, `Dedicated HTTPS companion listener must start: ${started.error}`);
        const listenPort = comp.getEffectiveCompanionPort();

        const p1 = comp.generateOneTimePairCode();
        const tunnelHttpsExch = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: { Host: 'my-node.example.com' },
          body: JSON.stringify({ code: p1.code }),
        });
        assert.equal(tunnelHttpsExch.status, 200);
        const exchPayload = JSON.parse(tunnelHttpsExch.body) as {
          token: string;
          base_url: string;
          fp?: string;
        };
        assert.equal(exchPayload.base_url, 'https://my-node.example.com');
        assert.equal(exchPayload.fp, undefined);

        // M1: Loopback LAN Host (192.168.1.50:3001) + X-Forwarded-For MUST preserve self-signed fp!
        const pLanFwd = comp.generateOneTimePairCode();
        const lanWithFwdExch = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: {
            Host: `192.168.1.50:${listenPort}`,
            'X-Forwarded-For': '192.168.1.77',
          },
          body: JSON.stringify({ code: pLanFwd.code }),
        });
        assert.equal(lanWithFwdExch.status, 200);
        const lanWithFwdPayload = JSON.parse(lanWithFwdExch.body) as {
          base_url: string;
          fp?: string;
        };
        assert.equal(lanWithFwdPayload.base_url, `https://192.168.1.50:${listenPort}`);
        assert.equal(
          lanWithFwdPayload.fp,
          comp.getCertFingerprintSha256(),
          'M1: LAN Host with X-Forwarded-For must NOT strip self-signed fp'
        );

        // M1 / H2: Dedicated listener rejects cleartext X-Forwarded-Proto: http & Forwarded: proto=http with 403
        const pCleartext = comp.generateOneTimePairCode();
        const cleartextExch = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: {
            Host: `127.0.0.1:${listenPort}`,
            'X-Forwarded-Proto': 'http',
          },
          body: JSON.stringify({ code: pCleartext.code }),
        });
        assert.equal(
          cleartextExch.status,
          403,
          'M1/H2: Dedicated listener must reject cleartext X-Forwarded-Proto: http with 403'
        );
        const cleartextFwdExch = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: {
            Host: `127.0.0.1:${listenPort}`,
            Forwarded: 'for=203.0.113.5;proto=http',
          },
          body: JSON.stringify({ code: pCleartext.code }),
        });
        assert.equal(
          cleartextFwdExch.status,
          403,
          'M1/H2: Dedicated listener must reject cleartext Forwarded: proto=http with 403'
        );

        // Loopback reverse proxy rewriting Host to 127.0.0.1 with X-Forwarded-Proto: https also omits fp
        const p2 = comp.generateOneTimePairCode();
        const proxyRewrittenExch = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: {
            Host: `127.0.0.1:${listenPort}`,
            'X-Forwarded-Proto': 'https',
          },
          body: JSON.stringify({ code: p2.code }),
        });
        assert.equal(proxyRewrittenExch.status, 200);
        const proxyPayload = JSON.parse(proxyRewrittenExch.body) as {
          base_url: string;
          fp?: string;
        };
        assert.equal(proxyPayload.base_url, 'https://my-node.example.com');
        assert.equal(proxyPayload.fp, undefined);

        // H1a: Unauthenticated tunnel flood (>120 bad requests) must NEVER rate-limit paired Bearer token or broadcast!
        let sawUnauth429 = false;
        for (let i = 0; i < 125; i += 1) {
          const spamRes = await httpsJsonRequest({
            port: listenPort,
            method: 'GET',
            path: '/api/poolops/v1/health',
            headers: {
              Host: 'my-node.example.com',
              Authorization: 'Bearer mlpo_live_invalid_attacker_token',
            },
          });
          if (spamRes.status === 429) {
            sawUnauth429 = true;
          } else {
            assert.equal(spamRes.status, 401);
          }
        }
        assert.equal(sawUnauth429, true, 'H1: Unauthenticated flood must hit its own 429 bucket');

        const pairedAfterFlood = await httpsJsonRequest({
          port: listenPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: 'my-node.example.com',
            Authorization: `Bearer ${exchPayload.token}`,
          },
        });
        assert.equal(
          pairedAfterFlood.status,
          200,
          'H1: Valid paired Bearer token must NOT be DoS-blocked (429) by unauthenticated tunnel flood'
        );

        const broadcastAfterFlood = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/cold-decommission/broadcast',
          headers: {
            Host: 'my-node.example.com',
            Authorization: `Bearer ${exchPayload.token}`,
          },
          body: JSON.stringify({ signed_tx_hex: 'ab'.repeat(40) }),
        });
        assert.equal(
          broadcastAfterFlood.status,
          403,
          'H1: Paired /cold-decommission/broadcast must bypass unauth flood (403 missing nonce, never 429)'
        );

        // H1b: 5 wrong pair guesses over loopback lock out the compromised code & trigger 429 on 6th attempt,
        //      but operator generating a fresh 6-digit code clears loopback lockout immediately!
        const doomedCode = comp.generateOneTimePairCode();
        for (let i = 0; i < 5; i += 1) {
          const wrongGuess = await httpsJsonRequest({
            port: listenPort,
            method: 'POST',
            path: '/api/poolops/v1/pair/exchange',
            headers: { Host: 'my-node.example.com' },
            body: JSON.stringify({ code: doomedCode.code === '000000' ? '999999' : '000000' }),
          });
          assert.equal(wrongGuess.status, 401);
        }
        assert.equal(comp.getActivePairCode(), null, 'H1: 5 wrong attempts must still invalidate active pair code');
        const sixthAttempt = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: { Host: 'my-node.example.com' },
          body: JSON.stringify({ code: '123456' }),
        });
        assert.equal(sixthAttempt.status, 429, 'H1: Ongoing guesses must still hit 2-minute 429 rate limit');

        // H1c: Verify IPv6 ::1 and ::ffff:127.0.0.1 lockout buckets clear on generateOneTimePairCode(),
        //      while non-loopback LAN IP lockout buckets remain intact!
        const rateMap = (
          comp as unknown as {
            pairExchangeRateLimits: Map<string, { count: number; resetAtMs: number }>;
          }
        ).pairExchangeRateLimits;
        const futureReset = Date.now() + 120_000;
        rateMap.set('::1', { count: 9, resetAtMs: futureReset });
        rateMap.set('::ffff:127.0.0.1', { count: 9, resetAtMs: futureReset });
        rateMap.set('192.168.1.99', { count: 9, resetAtMs: futureReset });
        const freshOperatorCode = comp.generateOneTimePairCode();
        assert.equal(rateMap.has('::1'), false, 'H1: ::1 loopback lockout must clear on fresh code');
        assert.equal(
          rateMap.has('::ffff:127.0.0.1'),
          false,
          'H1: ::ffff:127.0.0.1 loopback lockout must clear on fresh code'
        );
        assert.equal(
          rateMap.has('192.168.1.99'),
          true,
          'H1: Non-loopback LAN attacker rate limit must be preserved when generating a fresh code'
        );
        rateMap.delete('192.168.1.99');
        const freshExchange = await httpsJsonRequest({
          port: listenPort,
          method: 'POST',
          path: '/api/poolops/v1/pair/exchange',
          headers: { Host: 'my-node.example.com' },
          body: JSON.stringify({ code: freshOperatorCode.code }),
        });
        assert.equal(
          freshExchange.status,
          200,
          'H1: Generating a fresh 6-digit code from desktop HUD must clear loopback lockout immediately'
        );

        // M4 & L3: Active tunnel SSE stream closes on tunnel URL switch (and on disable) while direct SSE stays open,
        //          and URL switch rotates pair code while disable invalidates pair code!
        const openHttpsSse = (hostHeader: string) =>
          new Promise<{ req: ReturnType<typeof https.request>; closedPromise: Promise<void>; isClosed: () => boolean }>(
            (resolve, reject) => {
              let closed = false;
              let resolveClosed: () => void = () => {};
              const closedPromise = new Promise<void>((r) => {
                resolveClosed = r;
              });
              const markClosed = () => {
                if (!closed) {
                  closed = true;
                  resolveClosed();
                }
              };
              const req = https.request(
                {
                  host: '127.0.0.1',
                  port: listenPort,
                  method: 'GET',
                  path: '/api/poolops/v1/events/stream',
                  rejectUnauthorized: false,
                  headers: {
                    Host: hostHeader,
                    Authorization: `Bearer ${exchPayload.token}`,
                  },
                },
                (res) => {
                  assert.equal(res.statusCode, 200, `SSE stream (${hostHeader}) must connect with 200`);
                  res.once('data', () => {
                    resolve({ req, closedPromise, isClosed: () => closed });
                  });
                  res.on('end', markClosed);
                  res.on('close', markClosed);
                }
              );
              req.on('error', (err) => {
                markClosed();
                reject(err);
              });
              req.end();
            }
          );

        const tunnelSseA = await openHttpsSse('my-node.example.com');
        const directSse = await openHttpsSse(`127.0.0.1:${listenPort}`);
        const codeBeforeSwitch = comp.generateOneTimePairCode();

        // Switch tunnel URL A -> B: closes Tunnel A SSE, keeps direct SSE open, rotates pair code, logs audit entry
        const switchRes = comp.setCustomTunnelUrl('https://my-node-v2.example.com');
        assert.equal(switchRes.ok, true);
        await Promise.race([
          tunnelSseA.closedPromise,
          new Promise<void>((_r, rej) => setTimeout(() => rej(new Error('M4: Tunnel SSE A did not close on URL switch')), 3000)),
        ]);
        assert.equal(tunnelSseA.isClosed(), true, 'M4: Tunnel A SSE must close when switching tunnel URL');
        assert.equal(directSse.isClosed(), false, 'M4: Non-tunnel direct SSE must remain open on tunnel URL switch');

        const codeAfterSwitch = comp.getActivePairCode();
        assert.ok(codeAfterSwitch, 'L3: Switching tunnel URL must rotate a fresh active pair code');
        assert.notEqual(
          codeAfterSwitch?.bootstrapToken,
          codeBeforeSwitch.bootstrapToken,
          'L3: Switching tunnel URL must rotate bootstrapToken (never reuse prior code)'
        );
        assert.ok(
          engine
            .getState()
            .auditLogs.some((l) => l.summary.includes('Updated Custom HTTPS Companion Tunnel')),
          'L8.6: Updating custom tunnel must record a security audit log entry'
        );

        // Open Tunnel B SSE, then disable tunnel: Tunnel B SSE closes, activePairCode becomes null, H2 blocks rewritten Host
        const tunnelSseB = await openHttpsSse('my-node-v2.example.com');
        const disableRes = comp.setCustomTunnelUrl('');
        assert.equal(disableRes.ok, true);
        await Promise.race([
          tunnelSseB.closedPromise,
          new Promise<void>((_r, rej) => setTimeout(() => rej(new Error('M4: Tunnel SSE B did not close on disable')), 3000)),
        ]);
        assert.equal(tunnelSseB.isClosed(), true, 'M4: Active tunnel SSE must close immediately on disable');
        assert.equal(comp.getActivePairCode(), null, 'M4: Disabling custom tunnel must invalidate activePairCode');
        assert.ok(
          engine
            .getState()
            .auditLogs.some((l) => l.summary.includes('Disabled Custom HTTPS Companion Tunnel')),
          'L8.6: Disabling custom tunnel must record a security audit log entry'
        );

        // H2 on dedicated listener: loopback Host (incl. parser-differential variants) + forwarding headers rejected 403 while disabled
        for (const badDedicatedHost of [
          `127.0.0.1:${listenPort}`,
          '127.0.0.1:',
          `127.1:${listenPort}`,
          `2130706433:${listenPort}`,
        ]) {
          const dedicatedDisabledProxyRes = await httpsJsonRequest({
            port: listenPort,
            method: 'GET',
            path: '/api/poolops/v1/health',
            headers: {
              Host: badDedicatedHost,
              'CF-Ray': 'dedicated-disabled-probe',
              'X-Forwarded-For': '203.0.113.5',
              Authorization: `Bearer ${exchPayload.token}`,
            },
          });
          assert.equal(
            dedicatedDisabledProxyRes.status,
            403,
            `H2: Dedicated listener must reject Host=${badDedicatedHost} + forwarding headers with 403 when disabled`
          );
        }

        try {
          directSse.req.destroy();
        } catch {
          // ignore
        }

        // Re-enable my-node.example.com before spoofed-host & disk reload checks below
        assert.equal(comp.setCustomTunnelUrl('https://my-node.example.com').ok, true);

        const spoofedPublicHostRes = await httpsJsonRequest({
          port: listenPort,
          method: 'GET',
          path: '/api/poolops/v1/health',
          headers: {
            Host: 'evil-spoof.example.com',
            Authorization: `Bearer ${exchPayload.token}`,
          },
        });
        assert.equal(spoofedPublicHostRes.status, 403);
      } finally {
        comp.dispose();
        engine.dispose();
      }

      // H3, M2, M5 static UI/documentation contract verification
      const mobileCompanionSrc = fs.readFileSync(
        path.resolve('src', 'components', 'MobileCompanion.tsx'),
        'utf8'
      );
      const walletsVaultSrc = fs.readFileSync(
        path.resolve('src', 'components', 'WalletsVault.tsx'),
        'utf8'
      );
      const securityMdSrc = fs.readFileSync(path.resolve('SECURITY.md'), 'utf8');
      assert.ok(
        mobileCompanionSrc.includes('Re-pairing required when switching transport') &&
          mobileCompanionSrc.includes('Cold Decommission callback origins match'),
        'H3: MobileCompanion.tsx must warn paired operators to re-pair when switching between LAN and tunnel'
      );
      assert.ok(
        walletsVaultSrc.includes('cold-decomm-callback-origin') &&
          walletsVaultSrc.includes('getCompanionPairing') &&
          walletsVaultSrc.includes('selectedCallbackOrigin'),
        'H3: WalletsVault.tsx must expose Cold Decommission callback origin selector when multiple HTTPS origins exist'
      );
      assert.ok(
        mobileCompanionSrc.includes('proxy_set_header Host $http_host;') &&
          mobileCompanionSrc.includes('proxy_set_header Connection "";'),
        'M5: MobileCompanion.tsx Nginx snippet must use $http_host and Connection ""'
      );
      assert.ok(
        mobileCompanionSrc.includes('LAN router, NAS') &&
          securityMdSrc.includes('Host $http_host'),
        'M2: MobileCompanion.tsx and SECURITY.md must document Host header preservation for reverse proxies'
      );

      // Reload from disk preserves valid customTunnelUrl; tampering on disk fails closed to null
      const engineReload = new OrchestratorEngine();
      const compReload = new PoolOpsCompanionService(engineReload, basePort);
      try {
        assert.equal(compReload.getCustomTunnelUrl(), 'https://my-node.example.com');
      } finally {
        compReload.dispose();
        engineReload.dispose();
      }

      const cfgPath = path.join(tunnelSubDir, 'companion-interop.json');
      const diskCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      diskCfg.customTunnelUrl = 'http://tampered-cleartext.example.com';
      fs.writeFileSync(cfgPath, JSON.stringify(diskCfg, null, 2), 'utf8');

      const engineTampered = new OrchestratorEngine();
      const compTampered = new PoolOpsCompanionService(engineTampered, basePort);
      try {
        assert.equal(
          compTampered.getCustomTunnelUrl(),
          null,
          'Tampered non-HTTPS customTunnelUrl on disk must fail closed to null'
        );
      } finally {
        compTampered.dispose();
        engineTampered.dispose();
        process.env.ML_POOLOPS_USER_DATA_DIR = tempUserData;
      }

      results.push({
        name: 'Custom HTTPS Tunnel URL Validation, CA-Signed Pairing, Host Scoping & Tamper Defense',
        detail: 'Verified strict https:// FQDN validation, CA-signed QR/exchange fp omission, desktop route 403 isolation, dedicated listener enforcement, and fail-closed disk tamper recovery.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Wave 1 Companion & Server Security Verification');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`[PASS] ${r.name}`);
      console.log(`       ${r.detail}`);
    }
    console.log('==================================================================');
    console.log(`  ALL ${results.length}/${results.length} WAVE 1 SECURITY SUITES PASSED`);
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
      // ignore cleanup race on Windows
    }
  }
}

runWave1CompanionSecuritySuite().catch((err) => {
  console.error('\n[FAIL] Wave 1 Companion & Server Security Verification failed:', err);
  process.exit(1);
});
