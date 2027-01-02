import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  hasAsciiControlChars,
  sanitizeSecretErrorText,
} from '../shared/clipboardSecurity.ts';
import type {
  AuditLogEntry,
  LiveDaemonWalletState,
  OrchestratorState,
} from '../shared/types.ts';
import {
  buildMintlayerRpcPayload,
  fetchWithRetry429,
  type MintlayerRpcMethod,
  parseApiV2Confirmations,
  parseOptionalDecimal,
  probeMainnetTransactionIndexer,
} from './mintlayerRpc.ts';
import {
  atomsToMlNumberFloor,
  extractRpcTransactionFeeMl,
  isStrictLoopbackRpcEnvUrl,
  mlToAtomsFloor,
  validateLocalLoopbackBindAddress,
} from './orchestratorMath.ts';

export interface LocalRpcTelemetrySnapshot {
  walletRpcLastLatencyMs: number | null;
  walletRpcAvgLatencyMs: number | null;
  walletRpcTotalCalls: number;
  walletRpcErrorCount: number;
  walletRpcLastError: string | null;
  walletRpcLastSuccessAt: string | null;
  nodeRpcLastLatencyMs: number | null;
}

export interface HotWalletRpcHost {
  getState: () => OrchestratorState;
  getPublicState: () => OrchestratorState;
  getUserDataDir: () => string;
  getRpcDataDir: () => string;
  getModeEpoch: () => number;
  getWalletLockState: () => 'unlocked' | 'locked' | 'unknown';
  setWalletLockState: (next: 'unlocked' | 'locked' | 'unknown') => void;
  setNodeDaemonReachable: (reachable: boolean) => void;
  setLiveWalletRpcConnected: (connected: boolean) => void;
  setConfirmedSpendableAtoms: (atoms: bigint) => void;
  isOperatorPausedMainnetStaking: () => boolean;
  ensureMainnetStakingStarted: () => Promise<boolean>;
  recomputeDerivedState: () => void;
  withMainnetTxLock: <T>(fn: () => Promise<T>) => Promise<T>;
  appendLog: (
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity?: AuditLogEntry['severity'],
    rpcMethod?: string,
    poolId?: string
  ) => void;
}

const ALREADY_UNLOCKED_ERR_RE = /\balready\s+unlocked\b/i;
const ALREADY_LOCKED_ERR_RE = /\balready\s+locked\b/i;
const WALLET_LOCKED_ERR_RE = /(?:\b(?:is\s+|wallet\s+|keys?\s+)?locked\b|decrypt|passphrase)/i;
const CORE_V153_SUBMISSION_UNKNOWN_TX_RE =
  /submission\s+outcome\s+unknown\s+for\s+transaction\s+([0-9a-f]{64})\b/i;
const UPSTREAM_NODE_RPC_AMBIGUOUS_RE =
  /(?:submission\s+outcome\s+unknown|restart\s+required|\brestartneeded\b|background\s+task\s+(?:closed|failed)|connection\s+(?:was\s+)?closed|connection\s+reset|broken\s+pipe|request\s+timeout|timed\s+out|\btimeout\b|networking\s+or\s+low-level\s+protocol\s+error|node\s+rpc\s+disconnected|node\s+rpc\s+cookie\s+unavailable|client\s+creation\s+error)/i;
const DETERMINISTIC_WALLET_OR_MEMPOOL_RE =
  /(?:mempool\s+error:|orphan\s+transaction\s+error:|insufficient|not\s+enough|script\s*hash|invalid\s+address|method\s+not\s+found|unknown\s+method|no\s+wallet|not\s+loaded)/i;
const LEGACY_AMBIGUOUS_TRANSPORT_ERR_RE =
  /timed out|timeout|abort|socket|econnreset|epipe|und_err_socket/i;

/**
 * Extracts the 64-hex transaction ID from Mintlayer Core v1.5.3's `NodeRpcError::SubmissionOutcomeUnknown`
 * error message (`"Submission outcome unknown for transaction <tx_id>; check its status before retrying"`).
 */
export function extractCoreV153SubmissionUnknownTxId(
  rawMessage: string | null | undefined
): string | null {
  if (!rawMessage) return null;
  const match = CORE_V153_SUBMISSION_UNKNOWN_TX_RE.exec(rawMessage);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Detects Mintlayer Core v1.5.3+ upstream wallet-to-node RPC disconnect/timeout errors returned
 * inside a JSON-RPC error payload while `wallet-rpc-daemon` stays alive and auto-reconnects
 * without replaying interrupted requests (Core PR #2201).
 */
export function isUpstreamNodeRpcAmbiguousError(
  rawMessage: string | null | undefined,
  rpcErrorCode?: number
): boolean {
  if (!rawMessage) return false;
  if (CORE_V153_SUBMISSION_UNKNOWN_TX_RE.test(rawMessage)) {
    return true;
  }
  if (
    rpcErrorCode === -32700 ||
    rpcErrorCode === -32600 ||
    rpcErrorCode === -32601 ||
    rpcErrorCode === -32602
  ) {
    return false;
  }
  if (WALLET_LOCKED_ERR_RE.test(rawMessage) || DETERMINISTIC_WALLET_OR_MEMPOOL_RE.test(rawMessage)) {
    return false;
  }
  return UPSTREAM_NODE_RPC_AMBIGUOUS_RE.test(rawMessage);
}

/**
 * Unified non-replay safety classifier covering HTTP/socket transport drops AND Core v1.5.3
 * `wallet-rpc-daemon` upstream node-RPC disconnect / `SubmissionOutcomeUnknown` JSON-RPC errors.
 */
export function isAmbiguousMintlayerRpcResult(
  rpcRes:
    | {
        ok?: boolean;
        error?: string;
        rpcResponded?: boolean;
        rpcErrorCode?: number;
        ambiguousTransport?: boolean;
      }
    | null
    | undefined
): boolean {
  if (!rpcRes || rpcRes.ok === true) return false;
  if (rpcRes.ambiguousTransport === true) return true;
  const errText = rpcRes.error || '';
  if (isUpstreamNodeRpcAmbiguousError(errText, rpcRes.rpcErrorCode)) return true;
  if (rpcRes.ambiguousTransport === false) return false;
  return LEGACY_AMBIGUOUS_TRANSPORT_ERR_RE.test(errText);
}
const SESSION_PASSWORD_VERIFIER_TTL_MS = 20 * 60 * 1000; // 20 minutes
const MAX_CONSECUTIVE_PASSWORD_FAILURES = 5;
const BASE_PASSWORD_COOLDOWN_MS = 60_000;
const MAX_PASSWORD_COOLDOWN_MS = 300_000;

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) {
        reject(err);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

export class HotWalletRpcService {
  private readonly host: HotWalletRpcHost;
  private readonly lastWorkingRpcAuthHeader: Partial<
    Record<'node' | 'wallet', { port: number; header: string }>
  > = {};
  private readonly walletRpcLatenciesMs: number[] = [];
  private walletRpcLastLatencyMs: number | null = null;
  private walletRpcTotalCalls = 0;
  private walletRpcErrorCount = 0;
  private walletRpcLastError: string | null = null;
  private walletRpcLastSuccessAt: string | null = null;
  private nodeRpcLastLatencyMs: number | null = null;
  // In-memory salted async scrypt verifier for the session unlock password (NEVER persisted to disk,
  // auto-expires after 20 minutes or on lock-screen/suspend) so reveal/purge can re-verify identity
  // without locking a live staking wallet.
  private sessionPasswordVerifier: { salt: Buffer; hash: Buffer; verifiedAtMs: number } | null = null;
  private consecutivePasswordFailures = 0;
  private passwordCooldownUntilMs = 0;
  private consecutiveStakingStatusProbeMisses = 0;

  constructor(host: HotWalletRpcHost) {
    this.host = host;
  }

  private checkPasswordCooldown(): string | null {
    const now = Date.now();
    if (this.passwordCooldownUntilMs > now) {
      const waitSec = Math.max(1, Math.ceil((this.passwordCooldownUntilMs - now) / 1000));
      return `Too many failed wallet password attempts. Wait ${waitSec}s before trying again.`;
    }
    return null;
  }

  private recordPasswordFailure(): void {
    this.consecutivePasswordFailures += 1;
    if (this.consecutivePasswordFailures >= MAX_CONSECUTIVE_PASSWORD_FAILURES) {
      const exponent = Math.min(4, this.consecutivePasswordFailures - MAX_CONSECUTIVE_PASSWORD_FAILURES);
      const cooldownMs = Math.min(
        MAX_PASSWORD_COOLDOWN_MS,
        BASE_PASSWORD_COOLDOWN_MS * Math.pow(2, exponent)
      );
      this.passwordCooldownUntilMs = Date.now() + cooldownMs;
    }
  }

  private resetPasswordFailures(): void {
    this.consecutivePasswordFailures = 0;
    this.passwordCooldownUntilMs = 0;
  }

  private async setSessionPasswordVerifier(password: string): Promise<void> {
    this.clearSessionPasswordVerifier();
    try {
      const salt = crypto.randomBytes(16);
      const hash = await scryptAsync(password, salt);
      this.sessionPasswordVerifier = { salt, hash, verifiedAtMs: Date.now() };
    } catch {
      this.sessionPasswordVerifier = null;
    }
  }

  private async verifySessionPassword(password: string): Promise<boolean | null> {
    if (!this.sessionPasswordVerifier) return null;
    if (Date.now() - this.sessionPasswordVerifier.verifiedAtMs > SESSION_PASSWORD_VERIFIER_TTL_MS) {
      this.clearSessionPasswordVerifier();
      return null;
    }
    const currentSalt = Buffer.from(this.sessionPasswordVerifier.salt);
    const expectedHash = Buffer.from(this.sessionPasswordVerifier.hash);
    let candidate: Buffer | null = null;
    try {
      candidate = await scryptAsync(password, currentSalt);
      return (
        candidate.length === expectedHash.length &&
        crypto.timingSafeEqual(candidate, expectedHash)
      );
    } catch {
      return false;
    } finally {
      currentSalt.fill(0);
      expectedHash.fill(0);
      if (candidate) candidate.fill(0);
    }
  }

  public clearSessionPasswordVerifier(): void {
    if (this.sessionPasswordVerifier) {
      this.sessionPasswordVerifier.salt.fill(0);
      this.sessionPasswordVerifier.hash.fill(0);
      this.sessionPasswordVerifier = null;
    }
  }

  public getRpcTelemetry(): LocalRpcTelemetrySnapshot {
    const walletRpcAvgLatencyMs =
      this.walletRpcLatenciesMs.length > 0
        ? Math.round(
            this.walletRpcLatenciesMs.reduce((a, b) => a + b, 0) /
              this.walletRpcLatenciesMs.length
          )
        : null;
    return {
      walletRpcLastLatencyMs: this.walletRpcLastLatencyMs,
      walletRpcAvgLatencyMs,
      walletRpcTotalCalls: this.walletRpcTotalCalls,
      walletRpcErrorCount: this.walletRpcErrorCount,
      walletRpcLastError: this.walletRpcLastError,
      walletRpcLastSuccessAt: this.walletRpcLastSuccessAt,
      nodeRpcLastLatencyMs: this.nodeRpcLastLatencyMs,
    };
  }

  public readLocalRpcAuthCandidates(target: 'wallet' | 'node'): string[] {
    const cookieNames =
      target === 'wallet'
        ? ['wallet-rpc-cookie', 'wallet.cookie', '.wallet-cookie']
        : ['.cookie', 'node-rpc-cookie'];
    const userDataDirResolved = path.resolve(this.host.getUserDataDir());
    const defaultProdUserDataDir =
      process.platform === 'win32'
        ? path.resolve(
            process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
            'ML-PoolOps',
            'user-data'
          )
        : path.resolve(os.homedir(), '.local', 'share', 'ML-PoolOps', 'user-data');
    const normalizePathForCompare = (p: string): string =>
      process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    const isIsolatedUserData =
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1' ||
      normalizePathForCompare(userDataDirResolved) !==
        normalizePathForCompare(defaultProdUserDataDir);

    const candidateDirs: string[] = [
      path.resolve(path.dirname(userDataDirResolved), 'mainnet-ssd'),
    ];
    const cfgDataDir = this.host.getState()?.configSync?.dataDirPath?.trim() || '';
    if (cfgDataDir && !cfgDataDir.includes('%')) {
      candidateDirs.push(path.resolve(cfgDataDir));
    }
    if (!isIsolatedUserData) {
      if (process.platform === 'win32') {
        if (process.env.APPDATA) {
          candidateDirs.push(path.resolve(process.env.APPDATA, 'Mintlayer', 'mainnet'));
        }
        const localAppData =
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        candidateDirs.push(path.resolve(localAppData, 'Mintlayer', 'mainnet'));
      }
      candidateDirs.push(path.resolve(os.homedir(), '.mintlayer', 'mainnet'));
    }
    // Mirrored rpcDataDir checked LAST so fresh rotated daemon cookies always take precedence
    candidateDirs.push(this.host.getRpcDataDir());

    const seenHeaders = new Set<string>();
    const headersOut: string[] = [];
    const seenDirs = new Set<string>();
    for (const dir of candidateDirs) {
      const dirKey = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (seenDirs.has(dirKey)) continue;
      seenDirs.add(dirKey);
      for (const cookieName of cookieNames) {
        const cookiePath = path.resolve(dir, cookieName);
        try {
          if (fs.existsSync(cookiePath) && fs.statSync(cookiePath).isFile()) {
            const cookieContent = fs.readFileSync(cookiePath, 'utf8').trim();
            if (cookieContent.length > 0) {
              const hdr = `Basic ${Buffer.from(cookieContent, 'utf8').toString('base64')}`;
              if (!seenHeaders.has(hdr)) {
                seenHeaders.add(hdr);
                headersOut.push(hdr);
              }
            }
          }
        } catch {
          // Try next candidate cookie path
        }
      }
    }

    const user = (
      (target === 'wallet'
        ? process.env.MINTLAYER_WALLET_RPC_USER
        : process.env.MINTLAYER_NODE_RPC_USER) ||
      process.env.MINTLAYER_RPC_USER ||
      ''
    ).trim();
    const pass = (
      (target === 'wallet'
        ? process.env.MINTLAYER_WALLET_RPC_PASSWORD || process.env.MINTLAYER_WALLET_RPC_PASS
        : process.env.MINTLAYER_NODE_RPC_PASSWORD || process.env.MINTLAYER_NODE_RPC_PASS) ||
      process.env.MINTLAYER_RPC_PASSWORD ||
      process.env.MINTLAYER_RPC_PASS ||
      ''
    ).trim();
    if (user && pass) {
      const hdr = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
      if (!seenHeaders.has(hdr)) {
        seenHeaders.add(hdr);
        headersOut.push(hdr);
      }
    }
    return headersOut;
  }

  /**
   * Dedicated loopback-only (127.0.0.1) JSON-RPC helper for Live Mainnet actions against
   * local wallet-rpc-daemon / node-daemon using isolated cookie/auth credentials.
   */
  public async callLocalMintlayerRpc(
    target: 'wallet' | 'node',
    method: MintlayerRpcMethod,
    params: Record<string, unknown> | unknown[],
    timeoutOverrideMs?: number
  ): Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    rpcResponded?: boolean;
    rpcErrorCode?: number;
    ambiguousTransport?: boolean;
    ambiguousTxId?: string | null;
  }> {
    const state = this.host.getState();
    const bindRaw =
      target === 'wallet'
        ? state.sharedNodeDaemon.walletRpcBindAddress
        : state.sharedNodeDaemon.rpcBindAddress;
    const daemonName = target === 'wallet' ? 'wallet-rpc-daemon' : 'node-daemon';
    const rawEnvUrl =
      target === 'wallet'
        ? process.env.MINTLAYER_WALLET_RPC_URL
        : process.env.MINTLAYER_NODE_RPC_URL;
    if (rawEnvUrl && !isStrictLoopbackRpcEnvUrl(rawEnvUrl)) {
      return {
        ok: false,
        rpcResponded: false,
        ambiguousTransport: false,
        error: `Refused Live Mainnet RPC (${method}): ${daemonName} environment RPC URL must be strictly local loopback (127.0.0.1 / localhost).`,
      };
    }

    // Strict 127.0.0.1 loopback-only validation — fail closed (NEVER silently fall back to defaultPort)
    const bindCheck = validateLocalLoopbackBindAddress(bindRaw);
    if (!bindCheck.ok) {
      return {
        ok: false,
        rpcResponded: false,
        ambiguousTransport: false,
        error: `Refused Live Mainnet RPC (${method}): ${daemonName} ${bindCheck.error}`,
      };
    }
    const port = bindCheck.port;

    const endpoint = `http://127.0.0.1:${port}`;
    const payload = buildMintlayerRpcPayload(method, params);
    const rawAuthCandidates = this.readLocalRpcAuthCandidates(target);
    // Core v1.5.0 raised Argon2id auth memory cost 40x (200 KiB -> 8192 KiB).
    // Prioritize the last known working cookie header for (target, port) first so we never burn extra Argon2id verifications.
    const cachedAuth = this.lastWorkingRpcAuthHeader[target];
    const authCandidates =
      cachedAuth && cachedAuth.port === port && rawAuthCandidates.includes(cachedAuth.header)
        ? [cachedAuth.header, ...rawAuthCandidates.filter((h) => h !== cachedAuth.header)]
        : rawAuthCandidates;
    const authAttempts: Array<string | null> =
      authCandidates.length > 0 ? authCandidates : [null];

    const isLongScanMethod =
      method === 'wallet_recover' ||
      method === 'wallet_open' ||
      method === 'wallet_create' ||
      method === 'wallet_sync';
    const isReadOnlyMethod =
      method === 'staking_status' ||
      method === 'staking_list_pools' ||
      method === 'staking_pool_balance' ||
      method === 'staking_list_created_block_ids' ||
      method === 'staking_list_created_block_ids_paginated' ||
      method === 'delegation_list_ids' ||
      method === 'wallet_info' ||
      method === 'address_show' ||
      method === 'account_balance' ||
      method === 'chainstate_info' ||
      method === 'p2p_get_peer_count';
    const timeoutMs =
      typeof timeoutOverrideMs === 'number' && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
        ? Math.round(timeoutOverrideMs)
        : isLongScanMethod
          ? 120_000
          : isReadOnlyMethod
            ? 10_000
            : 25_000;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const callStartedMs = Date.now();
    const recordRpcLatency = (
      outcome: boolean | 'neutral',
      errorMsg?: string,
      nodeReachableOverride?: boolean
    ) => {
      const elapsedMs = Math.max(0, Date.now() - callStartedMs);
      if (target === 'wallet') {
        this.walletRpcTotalCalls += 1;
        this.walletRpcLastLatencyMs = elapsedMs;
        this.walletRpcLatenciesMs.push(elapsedMs);
        if (this.walletRpcLatenciesMs.length > 20) {
          this.walletRpcLatenciesMs.shift();
        }
        if (outcome === true) {
          this.walletRpcLastSuccessAt = new Date().toISOString();
          this.walletRpcLastError = null;
        } else if (outcome === false) {
          // Do not accumulate noisy RPC error counts while Phase 1 IBD intentionally defers wallet-rpc-daemon
          const deferringWalletForPhase1Ibd =
            !state.liveDaemonWallet.daemonReachable &&
            (state.daemonManager?.status === 'syncing_node' ||
              state.daemonManager?.status === 'starting_node' ||
              state.daemonManager?.isInitialBlockDownload === true ||
              state.dashboardTelemetry?.nodeHealth?.isInitialBlockDownload === true);
          if (!deferringWalletForPhase1Ibd) {
            this.walletRpcErrorCount += 1;
            this.walletRpcLastError = errorMsg || 'Local wallet-rpc-daemon error';
          }
        }
      } else {
        this.nodeRpcLastLatencyMs = elapsedMs;
        this.host.setNodeDaemonReachable(
          nodeReachableOverride !== undefined ? nodeReachableOverride : outcome === true
        );
      }
    };
    try {
      let res: Response | null = null;
      let winningAuthHeader: string | null = null;
      for (let idx = 0; idx < authAttempts.length; idx++) {
        const authHeader = authAttempts[idx];
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (authHeader) {
          headers.Authorization = authHeader;
        }
        const outcome = await fetchWithRetry429(
          endpoint,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          },
          {
            maxRetries: 3,
            baseDelayMs: 150,
            maxDelayMs: Math.min(2_500, Math.max(500, Math.floor(timeoutMs / 4))),
          }
        );
        res = outcome.response;
        if ((res.status === 401 || res.status === 403) && idx < authAttempts.length - 1) {
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        if (res.ok && authHeader) {
          winningAuthHeader = authHeader;
        }
        break;
      }

      if (!res || !res.ok) {
        const status = res ? res.status : 0;
        await res?.body?.cancel().catch(() => undefined);
        if (target === 'wallet' && status !== 429) {
          this.host.setLiveWalletRpcConnected(false);
        }
        if ((status === 401 || status === 403) && this.lastWorkingRpcAuthHeader[target]?.port === port) {
          delete this.lastWorkingRpcAuthHeader[target];
        }
        const authHint =
          status === 401 || status === 403
            ? ' RPC authentication failed — verify your wallet-rpc-cookie in %LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd\\ or check RPC credentials.'
            : status === 429
              ? ' Local daemon RPC rate limit reached (Core v1.5.x default: 512 burst / 128 req/s; v1.5.1 adds --rpc-local-scanner-catch-up true, v1.5.2 adds [rpc.http_rate_limit] / [rpc.method_rate_limit] in config.toml) — automatic retry backoff exhausted.'
              : '';
        const errMsg = `Local ${daemonName} at ${endpoint} returned HTTP ${status} for ${method}.${authHint}`;
        recordRpcLatency(false, errMsg, status === 429 ? true : false);
        const isDefinitiveHttpRejection =
          status >= 400 && status < 500 && status !== 408 && status !== 499;
        return {
          ok: false,
          error: errMsg,
          rpcResponded: isDefinitiveHttpRejection,
          ambiguousTransport: !isDefinitiveHttpRejection,
        };
      }
      if (winningAuthHeader) {
        this.lastWorkingRpcAuthHeader[target] = { port, header: winningAuthHeader };
      }

      const json = (await res.json()) as {
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (json?.error) {
        if (target === 'wallet') this.host.setLiveWalletRpcConnected(true);
        const rpcErrorCode = typeof json.error.code === 'number' ? json.error.code : undefined;
        const rawErr = sanitizeSecretErrorText(json.error.message || 'Unknown RPC error', 320) || 'Unknown RPC error';
        const isAlreadyUnlockedErr = ALREADY_UNLOCKED_ERR_RE.test(rawErr);
        const isLockedErr = !isAlreadyUnlockedErr && WALLET_LOCKED_ERR_RE.test(rawErr);
        if (target === 'wallet' && isAlreadyUnlockedErr) {
          this.host.setWalletLockState('unlocked');
        } else if (target === 'wallet' && isLockedErr) {
          this.host.setWalletLockState('locked');
          state.liveDaemonWallet.encryptionEnabled = true;
        }
        const lowerErr = rawErr.toLowerCase();
        const ambiguousTxId =
          target === 'wallet' ? extractCoreV153SubmissionUnknownTxId(rawErr) : null;
        const isUpstreamAmbiguous =
          target === 'wallet' && isUpstreamNodeRpcAmbiguousError(rawErr, rpcErrorCode);
        const plainHint = isLockedErr
          ? ' Your Mintlayer wallet appears locked — unlock it in wallet-rpc-daemon before retrying.'
          : lowerErr.includes('no wallet') || lowerErr.includes('not loaded')
            ? ' No wallet file is currently loaded in wallet-rpc-daemon.'
            : isUpstreamAmbiguous
              ? ' Wallet-to-node RPC connection was interrupted while reconnecting (Core v1.5.3); check transaction status before retrying.'
              : '';
        const errMsg = `Local ${daemonName} rejected ${method}: ${rawErr}.${plainHint}`;
        const isBenignPaginatedCapabilityMiss =
          target === 'wallet' &&
          method === 'staking_list_created_block_ids_paginated' &&
          (rpcErrorCode === -32601 ||
            (rpcErrorCode === undefined &&
              (lowerErr.includes('method not found') ||
                lowerErr.includes('unknown method') ||
                lowerErr.includes('unknown wallet rpc'))));
        const isRecoverablePaginatedCursorReorg =
          target === 'wallet' &&
          method === 'staking_list_created_block_ids_paginated' &&
          rpcErrorCode === -32602 &&
          lowerErr.includes('cursor') &&
          lowerErr.includes('restart');
        if (isBenignPaginatedCapabilityMiss || isRecoverablePaginatedCursorReorg) {
          // Neutral telemetry: record latency without clearing a real concurrent error or forging lastSuccessAt
          recordRpcLatency('neutral');
        } else {
          recordRpcLatency(false, errMsg, true);
        }
        return {
          ok: false,
          error: errMsg,
          rpcResponded: true,
          rpcErrorCode,
          ambiguousTransport: isUpstreamAmbiguous,
          ...(ambiguousTxId ? { ambiguousTxId } : {}),
        };
      }

      if (target === 'wallet') this.host.setLiveWalletRpcConnected(true);
      recordRpcLatency(true);
      return { ok: true, result: json?.result };
    } catch (err) {
      if (target === 'wallet') this.host.setLiveWalletRpcConnected(false);
      const errObj = err as { name?: string; code?: string; cause?: { code?: string }; message?: string };
      const errCode = errObj?.cause?.code || errObj?.code || '';
      const isTimeout = errObj?.name === 'AbortError';
      const isPreConnectRefusal = !isTimeout && errCode === 'ECONNREFUSED';
      const detail = isTimeout
        ? `Timed out after ${timeoutMs / 1000}s waiting for local ${daemonName} at ${endpoint} (${method}). The daemon may be busy syncing or selecting UTXOs.`
        : isPreConnectRefusal
          ? `Local ${daemonName} is not listening on ${endpoint} (connection refused). Start node-daemon and wallet-rpc-daemon first.`
          : authCandidates.length === 0
            ? `Cannot reach local ${daemonName} at ${endpoint} and no RPC cookie was detected in %LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd\\ or user-data\\rpc\\.`
            : `Cannot reach local Mintlayer ${daemonName} at ${endpoint} for ${method}. Verify node-daemon and wallet-rpc-daemon are running.`;
      recordRpcLatency(false, detail);
      return {
        ok: false,
        error: detail,
        rpcResponded: false,
        ambiguousTransport: !isPreConnectRefusal,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  public getKnownDaemonHotAddresses(): Set<string> {
    const out = new Set<string>();
    const lw = this.host.getState().liveDaemonWallet;
    for (const addr of lw.accountAddresses || []) {
      const clean = (addr || '').trim().toLowerCase();
      if (clean) out.add(clean);
    }
    if (lw.primaryDepositAddress?.trim()) {
      out.add(lw.primaryDepositAddress.trim().toLowerCase());
    }
    if (lw.delegationOwnerAddress?.trim()) {
      out.add(lw.delegationOwnerAddress.trim().toLowerCase());
    }
    return out;
  }

  public async fetchLiveDaemonHotAddressesWithStatus(): Promise<{
    ok: boolean;
    addresses: Set<string>;
    error?: string;
  }> {
    const out = this.getKnownDaemonHotAddresses();
    const showRpc = await this.callLocalMintlayerRpc('wallet', 'address_show', {
      account: 0,
      include_change_addresses: true,
    });
    if (showRpc.ok) {
      const liveAddrs = this.extractAddressList(showRpc.result);
      for (const a of liveAddrs) {
        const clean = a.trim().toLowerCase();
        if (clean) out.add(clean);
      }
      if (liveAddrs.length > 0) {
        const lw = this.host.getState().liveDaemonWallet;
        const merged = new Set(lw.accountAddresses || []);
        for (const a of liveAddrs) merged.add(a);
        lw.accountAddresses = Array.from(merged);
      }
      return { ok: true, addresses: out };
    }
    return {
      ok: false,
      addresses: out,
      error: showRpc.error || 'Local wallet-rpc-daemon address_show failed.',
    };
  }

  public async fetchLiveDaemonHotAddresses(): Promise<Set<string>> {
    const res = await this.fetchLiveDaemonHotAddressesWithStatus();
    return res.addresses;
  }

  public async resolveActualMainnetTxFeeMl(
    rpcResult: unknown,
    txId?: string | null
  ): Promise<number> {
    const directFee = extractRpcTransactionFeeMl(rpcResult);
    if (directFee !== null) {
      return directFee;
    }
    const cleanTx = (txId || '').trim();
    if (/^[0-9a-f]{64}$/i.test(cleanTx)) {
      const txRpc = await this.callLocalMintlayerRpc('wallet', 'transaction_get', {
        account: 0,
        transaction_id: cleanTx,
      });
      if (txRpc.ok) {
        const receiptFee = extractRpcTransactionFeeMl(txRpc.result);
        if (receiptFee !== null) {
          return receiptFee;
        }
      }
    }
    // Never fabricate a hardcoded fee constant on Mainnet when daemon/receipt did not report a fee
    return 0;
  }

  public async checkPendingTxDetails(txId: string): Promise<{
    status: 'confirmed' | 'mempool' | 'not_found' | 'unknown';
    blockHeight: number | null;
  }> {
    const cleanTx = (txId || '').trim();
    if (
      !cleanTx ||
      cleanTx.startsWith('pending-harvest-') ||
      cleanTx.startsWith('pending-unstake-') ||
      cleanTx.startsWith('ambiguous-unstake-')
    ) {
      return { status: 'unknown', blockHeight: null };
    }
    const parsePositiveHeight = (raw: unknown): number | null => {
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return Math.round(raw);
      }
      if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
        const parsed = Number.parseInt(raw.trim(), 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      }
      return null;
    };
    const extractBlockHeightFromRpcRec = (rec: Record<string, unknown>): number | null => {
      const direct =
        parsePositiveHeight(rec.block_height) ??
        parsePositiveHeight(rec.blockHeight);
      if (direct !== null) return direct;
      const stateVal = rec.state ?? rec.status;
      if (stateVal && typeof stateVal === 'object' && !Array.isArray(stateVal)) {
        const stateObj = stateVal as Record<string, unknown>;
        const confirmed = stateObj.Confirmed ?? stateObj.confirmed;
        if (Array.isArray(confirmed) && confirmed.length > 0) {
          const fromTuple = parsePositiveHeight(confirmed[0]);
          if (fromTuple !== null) return fromTuple;
        } else if (confirmed && typeof confirmed === 'object' && !Array.isArray(confirmed)) {
          const cObj = confirmed as Record<string, unknown>;
          const fromObj =
            parsePositiveHeight(cObj.block_height) ??
            parsePositiveHeight(cObj.blockHeight) ??
            parsePositiveHeight(cObj.height);
          if (fromObj !== null) return fromObj;
        } else {
          const fromScalar = parsePositiveHeight(confirmed);
          if (fromScalar !== null) return fromScalar;
        }
      }
      return null;
    };

    const txRpc = await this.callLocalMintlayerRpc('wallet', 'transaction_get', {
      account: 0,
      transaction_id: cleanTx,
    });
    if (txRpc.ok && txRpc.result && typeof txRpc.result === 'object') {
      const rec = txRpc.result as Record<string, unknown>;
      const rawState = rec.state ?? rec.status;
      const stateStr =
        typeof rawState === 'string'
          ? rawState.toLowerCase()
          : rawState && typeof rawState === 'object' && !Array.isArray(rawState)
            ? Object.keys(rawState as Record<string, unknown>).join(' ').toLowerCase()
            : '';
      const confirmations = parseApiV2Confirmations(rec.confirmations) ?? 0;
      let blockHeight = extractBlockHeightFromRpcRec(rec);
      if (
        stateStr.includes('confirmed') ||
        (Number.isFinite(confirmations) && confirmations > 0) ||
        (blockHeight !== null && blockHeight > 0)
      ) {
        if (blockHeight === null) {
          const idxRes = await probeMainnetTransactionIndexer(cleanTx);
          if (
            idxRes.status === 'confirmed' &&
            typeof idxRes.blockHeight === 'number' &&
            Number.isFinite(idxRes.blockHeight) &&
            idxRes.blockHeight > 0
          ) {
            blockHeight = Math.round(idxRes.blockHeight);
          }
        }
        return { status: 'confirmed', blockHeight };
      }
      if (
        stateStr.includes('mempool') ||
        stateStr.includes('unconfirmed') ||
        stateStr.includes('in_mempool') ||
        stateStr.includes('pending')
      ) {
        return { status: 'mempool', blockHeight: null };
      }
      if (
        stateStr.includes('abandoned') ||
        stateStr.includes('conflicted') ||
        stateStr.includes('inactive') ||
        stateStr.includes('evicted')
      ) {
        return { status: 'not_found', blockHeight: null };
      }
      return { status: 'mempool', blockHeight: null };
    }

    const errLower = (txRpc.error || '').toLowerCase();
    const daemonExplicitlyNotFound =
      !txRpc.ok &&
      (errLower.includes('not found') ||
        errLower.includes('does not exist') ||
        errLower.includes('unknown transaction') ||
        errLower.includes('no such transaction')) &&
      !errLower.includes('method not found');

    // Cross-check Mainnet indexer before concluding a transaction was evicted.
    // CRITICAL (H2): Mintlayer public API v2 returns HTTP 404 for unconfirmed local mempool txs!
    // NEVER treat public indexer 404 as 'not_found' unless local wallet-rpc-daemon ALSO explicitly
    // confirmed the transaction does not exist (prevents double-staking on transient RPC timeouts).
    const idxRes = await probeMainnetTransactionIndexer(cleanTx);
    if (idxRes.status === 'confirmed') {
      const idxHeight =
        typeof idxRes.blockHeight === 'number' &&
        Number.isFinite(idxRes.blockHeight) &&
        idxRes.blockHeight > 0
          ? Math.round(idxRes.blockHeight)
          : null;
      return { status: 'confirmed', blockHeight: idxHeight };
    }
    if (idxRes.status === 'mempool') return { status: 'mempool', blockHeight: null };
    if (idxRes.status === 'not_found') {
      return { status: daemonExplicitlyNotFound ? 'not_found' : 'unknown', blockHeight: null };
    }
    return { status: daemonExplicitlyNotFound ? 'not_found' : 'unknown', blockHeight: null };
  }

  public async checkPendingTxStatus(
    txId: string
  ): Promise<'confirmed' | 'mempool' | 'not_found' | 'unknown'> {
    const details = await this.checkPendingTxDetails(txId);
    return details.status;
  }

  public extractAddressList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const addr = String(rec.address || '').trim();
        if (addr) out.push(addr);
      }
    }
    return out;
  }

  public extractPoolIdSet(raw: unknown): Set<string> {
    const out = new Set<string>();
    if (!Array.isArray(raw)) return out;
    for (const item of raw) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const id = String(rec.pool_id || rec.poolId || '').trim();
        if (id) out.add(id);
      }
    }
    return out;
  }

  public async resolveNewPoolIdAfterCreate(
    createResult: unknown,
    existingPoolIds: Set<string>
  ): Promise<string | null> {
    const resObj = (createResult ?? {}) as Record<string, unknown>;
    const direct = String(resObj.pool_id || resObj.poolId || '').trim();
    if (direct) return direct;

    // Official wallet-rpc-daemon staking_create_pool returns RpcNewTransaction (tx_id, tx, fees, broadcasted)
    // without pool_id directly — sync and diff staking_list_pools to resolve the newly created mpool1... ID.
    await this.callLocalMintlayerRpc('wallet', 'wallet_sync', []);
    const afterRpc = await this.callLocalMintlayerRpc('wallet', 'staking_list_pools', { account: 0 });
    if (afterRpc.ok && Array.isArray(afterRpc.result)) {
      for (const item of afterRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const id = String(rec.pool_id || rec.poolId || '').trim();
        if (id && !existingPoolIds.has(id)) {
          return id;
        }
      }
    }
    return null;
  }

  public async ensureDaemonDelegationOwnerAddress(): Promise<{
    ok: boolean;
    address?: string;
    error?: string;
  }> {
    const lw = this.host.getState().liveDaemonWallet;
    const showRpc = await this.callLocalMintlayerRpc('wallet', 'address_show', {
      account: 0,
      include_change_addresses: false,
    });
    if (showRpc.ok) {
      const existing = this.extractAddressList(showRpc.result);
      if (existing.length > 0) {
        lw.delegationOwnerAddress = existing[0];
        if (!lw.primaryDepositAddress) {
          lw.primaryDepositAddress = existing[0];
        }
        return { ok: true, address: existing[0] };
      }
    }
    const newRpc = await this.callLocalMintlayerRpc('wallet', 'address_new', { account: 0 });
    if (!newRpc.ok) {
      return { ok: false, error: newRpc.error || 'Failed to generate account 0 address in wallet-rpc-daemon.' };
    }
    const rec = (newRpc.result ?? {}) as Record<string, unknown>;
    const addr = String(rec.address || '').trim();
    if (!addr) {
      return { ok: false, error: 'wallet-rpc-daemon address_new returned an empty address.' };
    }
    lw.delegationOwnerAddress = addr;
    if (!lw.primaryDepositAddress) {
      lw.primaryDepositAddress = addr;
    }
    return { ok: true, address: addr };
  }

  public async probeLiveDaemonWallet(): Promise<{
    ok: boolean;
    liveDaemonWallet: LiveDaemonWalletState;
    error?: string;
    state: OrchestratorState;
  }> {
    const state = this.host.getState();
    const probeEpoch = this.host.getModeEpoch();
    const now = new Date().toISOString();
    const lw = state.liveDaemonWallet;
    const infoRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_info', []);

    if (!infoRpc.ok) {
      const errText = infoRpc.error || 'Local wallet-rpc-daemon unreachable.';
      const lower = errText.toLowerCase();
      const daemonReachable =
        lower.includes('no wallet') ||
        lower.includes('not loaded') ||
        lower.includes('rejected wallet_info');
      lw.daemonReachable = daemonReachable;
      lw.walletOpen = false;
      this.clearSessionPasswordVerifier();
      this.host.setWalletLockState('unknown');
      this.host.setConfirmedSpendableAtoms(0n);
      lw.walletId = null;
      lw.accountAddresses = [];
      this.consecutiveStakingStatusProbeMisses = 0;
      lw.stakingStatus = 'unknown';
      lw.lastSyncedAt = now;
      lw.lastError = errText;
      this.host.recomputeDerivedState();
      return { ok: daemonReachable, liveDaemonWallet: lw, error: errText, state: this.host.getPublicState() };
    }

    const infoObj = (infoRpc.result ?? {}) as Record<string, unknown>;
    lw.daemonReachable = true;
    lw.walletOpen = true;
    lw.walletId = String(infoObj.wallet_id || infoObj.walletId || 'loaded').trim() || 'loaded';
    lw.lastError = null;
    if (infoObj.locked === true || infoObj.is_locked === true) {
      this.clearSessionPasswordVerifier();
      this.host.setWalletLockState('locked');
      lw.encryptionEnabled = true;
    }

    // Pace wallet RPC calls (2 parallel + isolated staking_status) to avoid 3-way Core v1.5 Argon2id contention
    const [addrRpc, balRpc] = await Promise.all([
      this.callLocalMintlayerRpc('wallet', 'address_show', {
        account: 0,
        include_change_addresses: false,
      }),
      this.callLocalMintlayerRpc('wallet', 'account_balance', {
        account: 0,
        utxo_states: ['Confirmed'],
        with_locked: null,
      }),
    ]);

    const isDefinitiveStakingStatusError = (errStr?: string): boolean => {
      if (!errStr) return false;
      const lower = errStr.toLowerCase();
      return (
        (!ALREADY_UNLOCKED_ERR_RE.test(errStr) && WALLET_LOCKED_ERR_RE.test(errStr)) ||
        lower.includes('no wallet') ||
        lower.includes('not loaded')
      );
    };

    let statusRpc = await this.callLocalMintlayerRpc('wallet', 'staking_status', { account: 0 });
    if (!statusRpc.ok && !isDefinitiveStakingStatusError(statusRpc.error)) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 200);
        t.unref?.();
      });
      statusRpc = await this.callLocalMintlayerRpc('wallet', 'staking_status', { account: 0 });
    }
    // wallet_info already succeeded in this probe, so keep wallet RPC marked connected even if staking_status blipped
    this.host.setLiveWalletRpcConnected(true);

    let addrs = this.extractAddressList(addrRpc.ok ? addrRpc.result : []);
    if (addrs.length === 0) {
      const createdAddr = await this.callLocalMintlayerRpc('wallet', 'address_new', { account: 0 });
      if (createdAddr.ok && createdAddr.result && typeof createdAddr.result === 'object') {
        const a = String((createdAddr.result as Record<string, unknown>).address || '').trim();
        if (a) addrs = [a];
      }
    }
    lw.accountAddresses = addrs;
    if (addrs.length > 0) {
      // Preserve an operator-selected newly generated deposit address if it is still part of Account 0
      if (!lw.primaryDepositAddress || !addrs.includes(lw.primaryDepositAddress)) {
        lw.primaryDepositAddress = addrs[0];
      }
      if (!lw.delegationOwnerAddress || !addrs.includes(lw.delegationOwnerAddress)) {
        lw.delegationOwnerAddress = addrs[0];
      }
    }

    if (balRpc.ok && balRpc.result && typeof balRpc.result === 'object') {
      const bRec = balRpc.result as { coins?: { decimal?: string }; decimal?: string };
      const rawBal = bRec.coins?.decimal ?? bRec.decimal;
      const parsedBal = parseOptionalDecimal(rawBal);
      if (parsedBal !== null) {
        const spendableAtoms = mlToAtomsFloor(
          typeof rawBal === 'string' ? rawBal : parsedBal
        );
        this.host.setConfirmedSpendableAtoms(spendableAtoms);
        lw.confirmedSpendableMl = atomsToMlNumberFloor(spendableAtoms, 6);
        if (this.host.getModeEpoch() === probeEpoch) {
          state.vault.stagingVaultBalanceMl = Number(lw.confirmedSpendableMl.toFixed(2));
        }
      }
    }

    if (statusRpc.ok) {
      const isStaking =
        typeof statusRpc.result === 'boolean'
          ? statusRpc.result
          : String(statusRpc.result || '').toLowerCase() === 'staking';
      this.consecutiveStakingStatusProbeMisses = 0;
      lw.stakingStatus = isStaking ? 'staking' : 'paused';
      // staking_status is read-only and returns "NotStaking" even when keys are locked;
      // only mark walletLockState = 'unlocked' when active staking is confirmed (unlocking is required to stake).
      // Otherwise preserve 'locked', 'unlocked' (from explicit session unlock), or 'unknown'.
      if (isStaking) {
        this.host.setWalletLockState('unlocked');
      }
    } else if (statusRpc.error) {
      const isLockedErr =
        !ALREADY_UNLOCKED_ERR_RE.test(statusRpc.error) && WALLET_LOCKED_ERR_RE.test(statusRpc.error);
      if (isLockedErr) {
        this.consecutiveStakingStatusProbeMisses = 0;
        this.host.setWalletLockState('locked');
        lw.encryptionEnabled = true;
        lw.stakingStatus = 'unknown';
      } else if (
        lw.stakingStatus === 'staking' &&
        lw.daemonReachable &&
        lw.walletOpen &&
        !lw.walletLocked &&
        this.consecutiveStakingStatusProbeMisses < 1
      ) {
        // Hold confirmed 'staking' across a single transient non-lock probe failure so brief
        // Argon2id/CPU spikes do not flap UI pool state or trigger false Companion alerts.
        this.consecutiveStakingStatusProbeMisses += 1;
      } else {
        this.consecutiveStakingStatusProbeMisses += 1;
        lw.stakingStatus = 'unknown';
      }
    }

    lw.lastSyncedAt = now;
    this.host.recomputeDerivedState();
    return { ok: true, liveDaemonWallet: lw, state: this.host.getPublicState() };
  }

  public async createOrRecoverDaemonHotWallet(opts: {
    action: 'create' | 'recover';
    mnemonic?: string;
    encryptionPassword?: string;
    passphrase?: string | null;
  }): Promise<{
    ok: boolean;
    generatedMnemonic?: string;
    words?: string[];
    checksumSha256?: string;
    primaryDepositAddress?: string | null;
    coldSeedCollision?: boolean;
    error?: string;
    state: OrchestratorState;
  }> {
    const state = this.host.getState();
    const targetPath = state.liveDaemonWallet.managedWalletPath;
    // Never .trim() passwords — preserve exact characters and require >= 8 chars whenever storing seed phrase on disk
    const encPass = typeof opts.encryptionPassword === 'string' ? opts.encryptionPassword : '';
    if (encPass.length < 8) {
      return {
        ok: false,
        error:
          'A wallet encryption password of at least 8 characters is mandatory when creating or recovering a Mainnet hot wallet with stored seed phrase.',
        state: this.host.getPublicState(),
      };
    }
    if (hasAsciiControlChars(encPass)) {
      return {
        ok: false,
        error: 'Wallet encryption password cannot contain line breaks or ASCII control characters.',
        state: this.host.getPublicState(),
      };
    }

    const rawPassphrase = typeof opts.passphrase === 'string' ? opts.passphrase : '';
    if (rawPassphrase.length > 0 && hasAsciiControlChars(rawPassphrase)) {
      return {
        ok: false,
        error: 'Optional BIP-39 passphrase cannot contain line breaks or ASCII control characters.',
        state: this.host.getPublicState(),
      };
    }
    const cleanPassphrase = rawPassphrase.length > 0 ? rawPassphrase : null;

    let rpcRes: { ok: boolean; result?: unknown; error?: string };

    if (opts.action === 'recover') {
      const cleanMnemonic = (opts.mnemonic || '').trim().replace(/\s+/g, ' ');
      const wordCount = cleanMnemonic.split(' ').filter(Boolean).length;
      if (wordCount !== 12 && wordCount !== 15 && wordCount !== 18 && wordCount !== 21 && wordCount !== 24) {
        return {
          ok: false,
          error: 'Recovery phrase must be 12, 15, 18, 21, or 24 valid BIP-39 words.',
          state: this.host.getPublicState(),
        };
      }
      rpcRes = await this.callLocalMintlayerRpc('wallet', 'wallet_recover', {
        path: targetPath,
        store_seed_phrase: true,
        mnemonic: cleanMnemonic,
        passphrase: cleanPassphrase,
        hardware_wallet: null,
      });
    } else {
      rpcRes = await this.callLocalMintlayerRpc('wallet', 'wallet_create', {
        path: targetPath,
        store_seed_phrase: true,
        mnemonic: null,
        passphrase: cleanPassphrase,
        hardware_wallet: null,
      });
    }

    if (!rpcRes.ok) {
      this.host.appendLog(
        'rpc',
        `wallet-rpc-daemon ${opts.action === 'create' ? 'wallet_create' : 'wallet_recover'} failed`,
        sanitizeSecretErrorText(rpcRes.error || 'RPC error', 300),
        'warning',
        opts.action === 'create' ? 'wallet_create' : 'wallet_recover'
      );
      return { ok: false, error: rpcRes.error, state: this.host.getPublicState() };
    }

    // P-2: Immediately verify recovered hot wallet addresses never collide with the Cold Decommission Vault!
    if (opts.action === 'recover') {
      const configuredCold = (state.vault.coldDecommissionAddress || '').trim().toLowerCase();
      const configuredMain = (state.vault.mainWalletDepositAddress || '').trim().toLowerCase();
      const showRpc = await this.callLocalMintlayerRpc('wallet', 'address_show', {
        account: 0,
        include_change_addresses: true,
      });
      const recoveredAddrs = showRpc.ok
        ? this.extractAddressList(showRpc.result).map((a) => a.trim().toLowerCase())
        : [];
      if (configuredCold && recoveredAddrs.includes(configuredCold)) {
        await this.callLocalMintlayerRpc('wallet', 'wallet_purge_seed_phrase', []);
        await this.callLocalMintlayerRpc('wallet', 'wallet_close', []);
        this.clearSessionPasswordVerifier();
        state.liveDaemonWallet.walletOpen = false;
        state.liveDaemonWallet.seedStoredInDaemon = false;
        state.liveDaemonWallet.encryptionEnabled = false;
        state.liveDaemonWallet.primaryDepositAddress = null;
        state.liveDaemonWallet.delegationOwnerAddress = null;
        state.liveDaemonWallet.accountAddresses = [];
        this.host.setWalletLockState('unknown');
        this.host.recomputeDerivedState();
        this.host.appendLog(
          'security',
          'CRITICAL: Blocked Cold Decommission seed import into PC hot wallet-rpc-daemon',
          'Recovered hot wallet derived the configured Cold Decommission Vault address. Immediately purged seed phrase and closed wallet. Rotate your Cold Decommission Vault key if it touched a hot host.',
          'critical',
          'wallet_recover'
        );
        return {
          ok: false,
          coldSeedCollision: true,
          error:
            'CUSTODY BREACH BLOCKED: This recovery phrase matches your Cold Decommission Vault address! ML-PoolOps immediately purged the stored seed and closed the wallet. Never import your Cold Decommission seed onto the hot staking PC — consider rotating your Cold Vault key.',
          state: this.host.getPublicState(),
        };
      }
      if (configuredMain && recoveredAddrs.includes(configuredMain)) {
        this.host.appendLog(
          'security',
          'Warning: Recovered PC hot wallet matches configured Main Payout address',
          'For best custody separation, keep your PC hot staking seed distinct from your external Main Payout wallet.',
          'warning',
          'wallet_recover'
        );
      }
    }

    state.liveDaemonWallet.seedStoredInDaemon = true;

    let generatedMnemonic: string | undefined;
    if (opts.action === 'create' && rpcRes.result && typeof rpcRes.result === 'object') {
      const resObj = rpcRes.result as {
        mnemonic?: { content?: { mnemonic?: string }; mnemonic?: string } | string;
      };
      if (typeof resObj.mnemonic === 'string') {
        generatedMnemonic = resObj.mnemonic.trim();
      } else if (resObj.mnemonic && typeof resObj.mnemonic === 'object') {
        const inner = resObj.mnemonic.content?.mnemonic || resObj.mnemonic.mnemonic;
        if (typeof inner === 'string' && inner.trim()) {
          generatedMnemonic = inner.trim();
        }
      }
    }

    const words = generatedMnemonic ? generatedMnemonic.split(/\s+/).filter(Boolean) : undefined;
    const checksumSha256 = generatedMnemonic
      ? crypto.createHash('sha256').update(generatedMnemonic, 'utf8').digest('hex')
      : undefined;

    const encRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_encrypt_private_keys', {
      password: encPass,
    });
    if (!encRpc.ok) {
      state.liveDaemonWallet.encryptionEnabled = false;
      this.host.setWalletLockState('unknown');
      // Immediately attempt to purge plaintext seed from SQLite if encryption failed
      const purgeRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_purge_seed_phrase', []);
      if (purgeRpc.ok) {
        state.liveDaemonWallet.seedStoredInDaemon = false;
      }
      await this.probeLiveDaemonWallet();
      this.host.appendLog(
        'security',
        'CRITICAL: wallet_encrypt_private_keys failed — hot wallet is UNENCRYPTED on disk',
        `${sanitizeSecretErrorText(encRpc.error || 'Local wallet-rpc-daemon rejected encryption request.', 250)} ${purgeRpc.ok ? 'Stored seed phrase was automatically purged from SQLite.' : 'WARNING: failed to purge stored seed phrase.'}`,
        'critical',
        'wallet_encrypt_private_keys'
      );
      return {
        ok: false,
        generatedMnemonic,
        words,
        checksumSha256,
        primaryDepositAddress: state.liveDaemonWallet.primaryDepositAddress,
        error: `Wallet file was created, but wallet_encrypt_private_keys failed: ${encRpc.error || 'unknown RPC error'}. Your hot wallet DB on disk is currently UNENCRYPTED — encrypt or remove it before funding.`,
        state: this.host.getPublicState(),
      };
    }
    state.liveDaemonWallet.encryptionEnabled = true;
    const unlockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
      password: encPass,
    });
    // Mintlayer Core v1.5.x leaves a newly created/encrypted wallet already unlocked in memory
    // and rejects wallet_unlock_private_keys with "The wallet is already unlocked".
    if (unlockRpc.ok || ALREADY_UNLOCKED_ERR_RE.test(unlockRpc.error || '')) {
      await this.setSessionPasswordVerifier(encPass);
      this.resetPasswordFailures();
      this.host.setWalletLockState('unlocked');
    } else {
      this.clearSessionPasswordVerifier();
      this.host.setWalletLockState('locked');
    }

    await this.probeLiveDaemonWallet();
    this.host.appendLog(
      'security',
      opts.action === 'create'
        ? 'Created live Mainnet hot wallet inside local wallet-rpc-daemon'
        : 'Recovered live Mainnet hot wallet inside local wallet-rpc-daemon',
      `Stored in ${targetPath}${cleanPassphrase ? ' (with optional BIP-39 passphrase)' : ''}. Primary deposit address: ${state.liveDaemonWallet.primaryDepositAddress || 'pending'}. Recovery seed is stored encrypted inside the local daemon SQLite DB and NEVER written to ML-PoolOps logs or JSON.`,
      'success',
      opts.action === 'create' ? 'wallet_create' : 'wallet_recover'
    );

    return {
      ok: true,
      generatedMnemonic,
      words,
      checksumSha256,
      primaryDepositAddress: state.liveDaemonWallet.primaryDepositAddress,
      state: this.host.getPublicState(),
    };
  }

  /**
   * P-1: Encrypts an already-open unencrypted hot wallet in wallet-rpc-daemon with a mandatory
   * >= 8-char password (remediation path if initial wallet_encrypt_private_keys failed or an
   * external unencrypted wallet was opened).
   */
  public async encryptDaemonHotWallet(
    encryptionPassword: string
  ): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const encPass = typeof encryptionPassword === 'string' ? encryptionPassword : '';
    if (encPass.length < 8) {
      return {
        ok: false,
        error: 'Wallet encryption password must be at least 8 characters.',
        state: this.host.getPublicState(),
      };
    }
    if (hasAsciiControlChars(encPass)) {
      return {
        ok: false,
        error: 'Wallet encryption password cannot contain line breaks or ASCII control characters.',
        state: this.host.getPublicState(),
      };
    }
    const state = this.host.getState();
    const encRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_encrypt_private_keys', {
      password: encPass,
    });
    if (!encRpc.ok) {
      return {
        ok: false,
        error: encRpc.error || 'Failed to encrypt hot wallet private keys.',
        state: this.host.getPublicState(),
      };
    }
    state.liveDaemonWallet.encryptionEnabled = true;
    const unlockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
      password: encPass,
    });
    if (unlockRpc.ok || ALREADY_UNLOCKED_ERR_RE.test(unlockRpc.error || '')) {
      await this.setSessionPasswordVerifier(encPass);
      this.resetPasswordFailures();
      this.host.setWalletLockState('unlocked');
    } else {
      this.clearSessionPasswordVerifier();
      this.host.setWalletLockState('locked');
    }
    await this.probeLiveDaemonWallet();
    this.host.appendLog(
      'security',
      'Encrypted local wallet-rpc-daemon hot wallet private keys',
      'Private keys and stored seed phrase inside mainnet-hot-wallet.sqlite are now password-encrypted.',
      'success',
      'wallet_encrypt_private_keys'
    );
    return { ok: true, state: this.host.getPublicState() };
  }

  public async openDaemonHotWallet(opts: {
    password?: string;
  }): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const state = this.host.getState();
    const targetPath = state.liveDaemonWallet.managedWalletPath;
    const pass = typeof opts.password === 'string' && opts.password.length > 0 ? opts.password : null;
    if (pass) {
      const cooldownErr = this.checkPasswordCooldown();
      if (cooldownErr) {
        return { ok: false, error: cooldownErr, state: this.host.getPublicState() };
      }
    }
    const openRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_open', {
      path: targetPath,
      password: pass,
      force_migrate_wallet_type: null,
      hardware_wallet: null,
    });
    if (!openRpc.ok) {
      if (pass && openRpc.rpcResponded) {
        this.recordPasswordFailure();
      }
      return { ok: false, error: openRpc.error, state: this.host.getPublicState() };
    }
    if (pass) {
      state.liveDaemonWallet.encryptionEnabled = true;
      const unlockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
        password: pass,
      });
      // Core v1.5.x wallet_open(password) opens already unlocked; treat "already unlocked" as unlocked.
      if (unlockRpc.ok || ALREADY_UNLOCKED_ERR_RE.test(unlockRpc.error || '')) {
        await this.setSessionPasswordVerifier(pass);
        this.resetPasswordFailures();
        this.host.setWalletLockState('unlocked');
      } else {
        this.clearSessionPasswordVerifier();
        this.host.setWalletLockState('locked');
      }
    } else {
      // Wallet opened without password: lock status remains 'unknown' until staking_status confirms active staking or user unlocks
      this.clearSessionPasswordVerifier();
      this.host.setWalletLockState('unknown');
    }
    await this.probeLiveDaemonWallet();
    this.host.appendLog(
      'security',
      'Opened local wallet-rpc-daemon hot staking wallet',
      `Wallet path: ${targetPath}`,
      'success',
      'wallet_open'
    );
    return { ok: true, state: this.host.getPublicState() };
  }

  public async unlockDaemonHotWallet(
    password: string
  ): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const rawPass = typeof password === 'string' ? password : '';
    if (!rawPass) {
      return { ok: false, error: 'Wallet password is required to unlock private keys.', state: this.host.getPublicState() };
    }
    const cooldownErr = this.checkPasswordCooldown();
    if (cooldownErr) {
      return { ok: false, error: cooldownErr, state: this.host.getPublicState() };
    }
    const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
      password: rawPass,
    });
    const alreadyUnlocked = !rpc.ok && ALREADY_UNLOCKED_ERR_RE.test(rpc.error || '');
    if (!rpc.ok && !alreadyUnlocked) {
      if (rpc.rpcResponded) {
        this.recordPasswordFailure();
      }
      return { ok: false, error: rpc.error, state: this.host.getPublicState() };
    }
    if (rpc.ok) {
      await this.setSessionPasswordVerifier(rawPass);
      this.resetPasswordFailures();
    }
    // Note: when Core replies "already unlocked", it did not verify rawPass — do NOT cache rawPass
    // as the session verifier (Reveal/Purge Seed will still cryptographically verify via lock/unlock).
    this.host.setWalletLockState('unlocked');
    this.host.getState().liveDaemonWallet.encryptionEnabled = true;
    await this.probeLiveDaemonWallet();
    this.host.appendLog(
      'security',
      alreadyUnlocked
        ? 'Confirmed wallet-rpc-daemon private keys are already unlocked'
        : 'Unlocked wallet-rpc-daemon private keys for live staking',
      'Hot staking and self-delegation harvesting are now authorized.',
      'success',
      'wallet_unlock_private_keys'
    );
    return { ok: true, state: this.host.getPublicState() };
  }

  public async lockDaemonHotWallet(): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_lock_private_keys', []);
    const alreadyLocked = !rpc.ok && ALREADY_LOCKED_ERR_RE.test(rpc.error || '');
    if (!rpc.ok && !alreadyLocked) {
      return { ok: false, error: rpc.error, state: this.host.getPublicState() };
    }
    this.clearSessionPasswordVerifier();
    this.host.setWalletLockState('locked');
    this.host.getState().liveDaemonWallet.encryptionEnabled = true;
    await this.probeLiveDaemonWallet();
    this.host.appendLog('security', 'Locked wallet-rpc-daemon private keys', 'Spending and block signing paused until unlocked.', 'warning', 'wallet_lock_private_keys');
    return { ok: true, state: this.host.getPublicState() };
  }

  public async newDaemonDepositAddress(): Promise<{
    ok: boolean;
    address?: string;
    error?: string;
    state: OrchestratorState;
  }> {
    const rpc = await this.callLocalMintlayerRpc('wallet', 'address_new', { account: 0 });
    if (!rpc.ok) {
      return { ok: false, error: rpc.error, state: this.host.getPublicState() };
    }
    const addr = String((rpc.result as Record<string, unknown> | undefined)?.address || '').trim();
    if (!addr) {
      return { ok: false, error: 'wallet-rpc-daemon address_new returned an empty address.', state: this.host.getPublicState() };
    }
    const lw = this.host.getState().liveDaemonWallet;
    lw.primaryDepositAddress = addr;
    if (!lw.delegationOwnerAddress) {
      lw.delegationOwnerAddress = addr;
    }
    const existingAddrs = lw.accountAddresses || [];
    if (!existingAddrs.includes(addr)) {
      lw.accountAddresses = [...existingAddrs, addr];
    }
    this.host.recomputeDerivedState();
    return { ok: true, address: addr, state: this.host.getPublicState() };
  }

  /**
   * Shared H16 + P-4 + P-7 password-reverification guard for high-privilege hot wallet operations
   * (`wallet_show_seed_phrase` and `wallet_purge_seed_phrase`).
   *  - Enforces failed-password progressive cooldown.
   *  - Never locks an actively staking wallet on a typo when a valid session verifier exists.
   *  - Fails closed if the wallet was unlocked externally while staking.
   *  - Always re-locks in `finally` if the wallet was originally locked or in an unknown lock state.
   */
  private async withVerifiedHotWalletPassword<T extends { ok: boolean; error?: string; state: OrchestratorState }>(
    actionLabel: string,
    rawPassword: string | undefined,
    action: () => Promise<T>
  ): Promise<T> {
    const pass = typeof rawPassword === 'string' ? rawPassword : '';
    if (pass.length === 0) {
      return {
        ok: false,
        error: `Wallet encryption password is required to re-verify your identity before ${actionLabel}.`,
        state: this.host.getPublicState(),
      } as T;
    }

    const cooldownErr = this.checkPasswordCooldown();
    if (cooldownErr) {
      return {
        ok: false,
        error: cooldownErr,
        state: this.host.getPublicState(),
      } as T;
    }

    return this.host.withMainnetTxLock(async () => {
      const state = this.host.getState();
      const initialLockState = this.host.getWalletLockState();
      const wasLocked = initialLockState === 'locked' || state.liveDaemonWallet.walletLocked;
      const wasUnknownLockState = !wasLocked && initialLockState === 'unknown';
      const wasStaking = state.liveDaemonWallet.stakingStatus === 'staking';
      let unlockedForAction = false;
      let lockedDuringVerification = false;

      try {
        if (!wasLocked && !wasUnknownLockState) {
          // Wallet is already unlocked (possibly actively staking): NEVER call wallet_lock_private_keys
          // BEFORE validating the password, or a single typo halts live block signing!
          const sessionMatch = await this.verifySessionPassword(pass);
          if (sessionMatch === false) {
            this.recordPasswordFailure();
            return {
              ok: false,
              error: `Wallet password did not match — ${actionLabel} blocked without interrupting live staking.`,
              state: this.host.getPublicState(),
            } as T;
          }
          if (sessionMatch === true) {
            this.resetPasswordFailures();
          } else {
            // H16 security invariant: wallet was unlocked externally or verifier expired,
            // so we have no local session password verifier. Mintlayer Core's wallet_unlock_private_keys
            // can succeed as an idempotent no-op when already unlocked WITHOUT checking the password!
            if (wasStaking) {
              return {
                ok: false,
                error: `Hot wallet session verifier is not active while live staking is running. Pause staking (or lock & re-unlock via ML-PoolOps) before ${actionLabel} so password verification never interrupts block signing.`,
                state: this.host.getPublicState(),
              } as T;
            }
            const preLockRpc = await this.callLocalMintlayerRpc(
              'wallet',
              'wallet_lock_private_keys',
              []
            );
            if (!preLockRpc.ok && !ALREADY_LOCKED_ERR_RE.test(preLockRpc.error || '')) {
              const lockErr = preLockRpc.error || 'Failed to verify hot wallet encryption state.';
              return {
                ok: false,
                error: `Password re-verification failed (${lockErr}). Ensure your hot wallet is encrypted before ${actionLabel}.`,
                state: this.host.getPublicState(),
              } as T;
            }
            lockedDuringVerification = true;
            this.host.setWalletLockState('locked');
            state.liveDaemonWallet.encryptionEnabled = true;
            const reUnlockRpc = await this.callLocalMintlayerRpc(
              'wallet',
              'wallet_unlock_private_keys',
              { password: pass }
            );
            if (!reUnlockRpc.ok) {
              if (reUnlockRpc.rpcResponded) {
                this.recordPasswordFailure();
              }
              this.host.recomputeDerivedState();
              return {
                ok: false,
                error:
                  reUnlockRpc.error || 'Wallet password rejected by local wallet-rpc-daemon.',
                state: this.host.getPublicState(),
              } as T;
            }
            unlockedForAction = true;
            await this.setSessionPasswordVerifier(pass);
            this.resetPasswordFailures();
            this.host.setWalletLockState('unlocked');
          }
        } else {
          // Wallet is locked or lock state is unknown:
          if (wasUnknownLockState) {
            if (wasStaking) {
              return {
                ok: false,
                error: `Hot wallet lock state is unverified while live staking is active. Pause staking or re-unlock via ML-PoolOps before ${actionLabel}.`,
                state: this.host.getPublicState(),
              } as T;
            }
            const preLockRpc = await this.callLocalMintlayerRpc(
              'wallet',
              'wallet_lock_private_keys',
              []
            );
            if (!preLockRpc.ok && !ALREADY_LOCKED_ERR_RE.test(preLockRpc.error || '')) {
              const lockErr = preLockRpc.error || 'Failed to verify hot wallet encryption state.';
              return {
                ok: false,
                error: `Password re-verification failed (${lockErr}). Ensure your hot wallet is encrypted before ${actionLabel}.`,
                state: this.host.getPublicState(),
              } as T;
            }
            lockedDuringVerification = true;
          }
          let unlockRpc = await this.callLocalMintlayerRpc(
            'wallet',
            'wallet_unlock_private_keys',
            { password: pass }
          );
          if (!unlockRpc.ok && ALREADY_UNLOCKED_ERR_RE.test(unlockRpc.error || '')) {
            if (wasStaking) {
              return {
                ok: false,
                error: `Hot wallet is already unlocked while live staking is active. Pause staking or re-unlock via ML-PoolOps before ${actionLabel}.`,
                state: this.host.getPublicState(),
              } as T;
            }
            const forceLockRpc = await this.callLocalMintlayerRpc(
              'wallet',
              'wallet_lock_private_keys',
              []
            );
            if (!forceLockRpc.ok && !ALREADY_LOCKED_ERR_RE.test(forceLockRpc.error || '')) {
              return {
                ok: false,
                error: `Password re-verification failed (${forceLockRpc.error || 'lock error'}).`,
                state: this.host.getPublicState(),
              } as T;
            }
            lockedDuringVerification = true;
            unlockRpc = await this.callLocalMintlayerRpc(
              'wallet',
              'wallet_unlock_private_keys',
              { password: pass }
            );
          }
          if (!unlockRpc.ok) {
            if (unlockRpc.rpcResponded) {
              this.recordPasswordFailure();
            }
            if (wasLocked || lockedDuringVerification) {
              this.host.setWalletLockState('locked');
              state.liveDaemonWallet.encryptionEnabled = true;
              this.host.recomputeDerivedState();
            }
            return {
              ok: false,
              error: unlockRpc.error || 'Wallet password rejected by local wallet-rpc-daemon.',
              state: this.host.getPublicState(),
            } as T;
          }
          unlockedForAction = true;
          await this.setSessionPasswordVerifier(pass);
          this.resetPasswordFailures();
          this.host.setWalletLockState('unlocked');
          state.liveDaemonWallet.encryptionEnabled = true;
        }

        return await action();
      } finally {
        if ((wasLocked || wasUnknownLockState) && unlockedForAction) {
          // Fail-closed: restore locked state immediately whenever wallet was previously locked OR lock state was unknown
          await this.callLocalMintlayerRpc('wallet', 'wallet_lock_private_keys', []);
          this.clearSessionPasswordVerifier();
          this.host.setWalletLockState('locked');
          this.host.recomputeDerivedState();
        } else if (
          lockedDuringVerification &&
          unlockedForAction &&
          wasStaking &&
          !this.host.isOperatorPausedMainnetStaking()
        ) {
          const resumed = await this.host.ensureMainnetStakingStarted();
          if (!resumed) {
            this.host.appendLog(
              'security',
              `CRITICAL: Failed to resume live staking after ${actionLabel} verification`,
              'wallet_unlock_private_keys succeeded, but staking_start did not confirm. Click Resume Staking in Overview immediately.',
              'critical',
              'staking_start'
            );
          }
          this.host.recomputeDerivedState();
        }
      }
    });
  }

  public async revealDaemonHotWalletSeed(opts: {
    confirmReveal: boolean;
    password?: string;
  }): Promise<{
    ok: boolean;
    mnemonic?: string;
    words?: string[];
    checksumSha256?: string;
    shortChecksum?: string;
    error?: string;
    state: OrchestratorState;
  }> {
    if (!opts.confirmReveal) {
      return {
        ok: false,
        error: 'Explicit reveal confirmation is required before displaying the hot wallet recovery seed.',
        state: this.host.getPublicState(),
      };
    }

    return this.withVerifiedHotWalletPassword('revealing the hot wallet recovery seed', opts.password, async () => {
      const state = this.host.getState();
      const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_show_seed_phrase', []);
      if (!rpc.ok) {
        const errMsg = rpc.error || 'Failed to read recovery seed from local wallet-rpc-daemon.';
        if (!ALREADY_UNLOCKED_ERR_RE.test(errMsg) && WALLET_LOCKED_ERR_RE.test(errMsg)) {
          this.host.setWalletLockState('locked');
          state.liveDaemonWallet.encryptionEnabled = true;
          return {
            ok: false,
            error: 'Hot wallet is locked. Enter your wallet encryption password and click Reveal Seed again.',
            state: this.host.getPublicState(),
          };
        }
        return { ok: false, error: errMsg, state: this.host.getPublicState() };
      }

      if (rpc.result === null || rpc.result === undefined) {
        state.liveDaemonWallet.seedStoredInDaemon = false;
        this.host.recomputeDerivedState();
        return {
          ok: false,
          error:
            'No recovery seed phrase is stored inside this wallet-rpc-daemon SQLite database. It was either created with seed storage disabled or previously purged.',
          state: this.host.getPublicState(),
        };
      }

      let words: string[] = [];
      if (typeof rpc.result === 'string') {
        words = rpc.result.trim().split(/\s+/).filter(Boolean);
      } else if (Array.isArray(rpc.result)) {
        words = rpc.result.map((w) => String(w || '').trim()).filter(Boolean);
      } else if (typeof rpc.result === 'object') {
        const rec = rpc.result as { seed_phrase?: string[] | string; mnemonic?: string[] | string };
        const rawSeed = rec.seed_phrase ?? rec.mnemonic;
        if (Array.isArray(rawSeed)) {
          words = rawSeed.map((w) => String(w || '').trim()).filter(Boolean);
        } else if (typeof rawSeed === 'string') {
          words = rawSeed.trim().split(/\s+/).filter(Boolean);
        }
      }

      if (words.length < 12) {
        return {
          ok: false,
          error: 'wallet-rpc-daemon returned an unexpected seed phrase payload.',
          state: this.host.getPublicState(),
        };
      }

      const mnemonic = words.join(' ');
      const checksumSha256 = crypto.createHash('sha256').update(mnemonic, 'utf8').digest('hex');
      const shortChecksum = checksumSha256.slice(0, 16).toUpperCase();
      state.liveDaemonWallet.seedStoredInDaemon = true;
      this.host.appendLog(
        'security',
        'Hot wallet recovery seed revealed on local 127.0.0.1 HUD (password re-verified)',
        `Verified SHA-256 fingerprint: ${shortChecksum}… (auto-hides in 60s; mnemonic is never written to logs).`,
        'warning',
        'wallet_show_seed_phrase'
      );

      return {
        ok: true,
        mnemonic,
        words,
        checksumSha256,
        shortChecksum,
        state: this.host.getPublicState(),
      };
    });
  }

  public async purgeDaemonHotWalletSeed(opts: {
    confirmPurge: boolean;
    password?: string;
  }): Promise<{
    ok: boolean;
    error?: string;
    state: OrchestratorState;
  }> {
    if (!opts?.confirmPurge) {
      return {
        ok: false,
        error: 'Explicit purge confirmation is required before permanently deleting the stored recovery seed.',
        state: this.host.getPublicState(),
      };
    }

    return this.withVerifiedHotWalletPassword('purging the stored recovery seed phrase', opts.password, async () => {
      const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_purge_seed_phrase', []);
      if (!rpc.ok) {
        return {
          ok: false,
          error: rpc.error || 'Failed to purge stored recovery seed from local wallet-rpc-daemon.',
          state: this.host.getPublicState(),
        };
      }
      this.host.getState().liveDaemonWallet.seedStoredInDaemon = false;
      this.host.recomputeDerivedState();
      this.host.appendLog(
        'security',
        'Purged stored recovery seed phrase from local wallet-rpc-daemon SQLite DB (password re-verified)',
        'Staking keys remain active in mainnet-hot-wallet.sqlite; the stored mnemonic copy has been permanently removed from the PC DB.',
        'warning',
        'wallet_purge_seed_phrase'
      );
      return { ok: true, state: this.host.getPublicState() };
    });
  }
}
