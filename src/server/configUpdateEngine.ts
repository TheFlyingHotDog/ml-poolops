import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  extractAppReleaseSummary,
  isAllowedChecksumAssetFilename,
  isRemoteAppVersionNewer,
  normalizeAppVersionTag,
  parseStrictStableAppSemver,
  sanitizeAppChecksumAssetUrl,
  sanitizeAppExpectedSha256,
  sanitizeAppReleaseUrl,
  sanitizeReleaseAssetBasename,
} from '../shared/appUpdateNotice.ts';
import type {
  AppReleaseChecksumSource,
  AuditLogEntry,
  ConfigSyncState,
  IndexerEndpointCandidate,
} from '../shared/types.ts';
import {
  APP_GITHUB_LATEST_API_URL,
  APP_GITHUB_RELEASES_URL,
  buildPowerShellGetFileHashCommand,
  compareCoreSemver,
  CORE_GITHUB_RELEASES_URL,
  evaluateCoreVersionCompatibility,
  evaluateDaemonVersionCompatibility,
  evaluateMainnetV150UpgradeReadiness,
  fetchWithRetry429,
  formatOfficialWindowsZipAssetName,
  isAllowedGitHubAssetDownloadUrl,
  isCoreV150OrNewer,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  MAX_AUDITED_CORE_VERSION,
  parseExpectedSha256MatchesFromReleaseText,
  parseGitHubAssetSha256Digest,
  performExternalFetch,
  readPoolOpsPackageVersion,
  RECOMMENDED_CORE_VERSION,
  resolveExpectedAssetSha256,
  sanitizeAllowedGitHubReleaseUrl,
  selectPoolOpsReleaseAssets,
  selectWindowsReleaseZipAsset,
  SUPPORTED_CORE_RANGE_LABEL,
} from './mintlayerRpc.ts';
import { buildSanitizedChildEnv, isPathInside, writeJsonAtomically } from './userDataStore.ts';

/**
 * Autonomous Config, Endpoint, Mintlayer Core & ML-PoolOps Release Monitor
 *
 * 1. Dynamic Local Config & Cookie Auto-Discovery (startup + every 60s)
 *    - Treats .env variables as initial fallback defaults only.
 *    - Checks local Mintlayer Mainnet data directory for native node-rpc-cookie & wallet-rpc-cookie.
 *    - Detects busy loopback ports on 127.0.0.1 and reassigns open ports automatically.
 * 2. Live Indexer & API Endpoint Health + Version Verification
 *    - Periodically validates official Mintlayer Mainnet API endpoints (/chain/tip), HTTP status,
 *      response schema compatibility, and tip freshness with resilient failover to local node-daemon RPC.
 * 3. Official Mintlayer Core Release Monitor & 1-Click Core Updater
 *    - Polls https://api.github.com/repos/mintlayer/mintlayer-core/releases/latest on startup & every 6h.
 *    - Classifies Routine (non-consensus) vs. Mandatory Hard-Fork updates, pins 1-click updates to
 *      <= MAX_AUDITED_CORE_VERSION (blocking unaudited newer Core releases until ML-PoolOps updates),
 *      and verifies SHA-256 checksums.
 * 4. Read-Only ML-PoolOps Desktop App Update Notice Watcher
 *    - Polls https://api.github.com/repos/TheFlyingHotDog/ml-poolops/releases/latest every 6h.
 *    - Fetches allowlisted SHA256SUMS.txt (<= 64 KB) & cross-verifies against release body / asset digest.
 *    - Never auto-downloads or auto-executes unsigned installers; only surfaces a dismissible notice.
 */

const ALLOWED_INDEXER_HOSTS = new Set(['api-server.mintlayer.org']);
const OFFICIAL_GITHUB_RELEASE_URL =
  'https://api.github.com/repos/mintlayer/mintlayer-core/releases/latest';

const DISCOVERY_INTERVAL_MS = 60_000; // 60 seconds
const INDEXER_PROBE_TIMEOUT_MS = 8_000;
const INDEXER_IN_TICK_RETRY_DELAY_MS = 250;
const INDEXER_FAILOVER_HYSTERESIS_THRESHOLD = 3;
const RELEASE_CHECK_INTERVAL_MS = APP_UPDATE_CHECK_INTERVAL_MS; // 6 hours
const MAX_APP_RELEASE_JSON_BYTES = 256 * 1024; // 256 KB cap for GitHub Releases JSON
const MAX_APP_SHA256SUMS_BYTES = 64 * 1024; // 64 KB cap for SHA256SUMS.txt
const MAX_APP_CHECKSUM_REDIRECT_HOPS = 3;
const APP_RELEASE_FETCH_TIMEOUT_MS = 10_000;
const APP_RELEASE_TIMER_SKEW_TOLERANCE_MS = 60_000;

const VALID_APP_VERIFIED_CHECKSUM_SOURCES = new Set<AppReleaseChecksumSource>([
  'sha256sums_and_digest',
  'sha256sums',
  'body_and_digest',
  'body',
  'digest',
]);

async function readBoundedResponseUtf8(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string | null> {
  const clHeader = res.headers.get('content-length');
  if (clHeader !== null) {
    const parsedLen = Number.parseInt(clHeader, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return null;
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    if (total === 0) return '';
    return Buffer.concat(chunks, total).toString('utf8');
  }

  try {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

type StateSyncCallback = () => void;

export function parseLoopbackUrl(
  rawUrl: string | undefined,
  fallbackPort: number
): { host: '127.0.0.1'; port: number; rejectedNonLoopback?: boolean } {
  if (!rawUrl || !rawUrl.trim()) return { host: '127.0.0.1', port: fallbackPort };
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password || !isLoopback) {
      return { host: '127.0.0.1', port: fallbackPort, rejectedNonLoopback: true };
    }
    const p = Number(parsed.port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) {
      return { host: '127.0.0.1', port: p };
    }
  } catch {
    // Reject malformed URL cleanly
  }
  return { host: '127.0.0.1', port: fallbackPort, rejectedNonLoopback: true };
}

export type ManagedDaemonBinaryName =
  | 'node-daemon.exe'
  | 'node-daemon'
  | 'wallet-rpc-daemon.exe'
  | 'wallet-rpc-daemon';

const ALLOWED_MANAGED_BINARY_NAMES = new Set<string>([
  'node-daemon.exe',
  'node-daemon',
  'wallet-rpc-daemon.exe',
  'wallet-rpc-daemon',
]);

function matchesExpectedBinaryBasename(candidatePath: string, expectedBinName: string): boolean {
  const actual = path.basename(candidatePath);
  return process.platform === 'win32'
    ? actual.toLowerCase() === expectedBinName.toLowerCase()
    : actual === expectedBinName;
}

/**
 * Verifies that `candidatePath` resolves via `fs.realpathSync` strictly inside the canonical
 * `binRoot` directory (blocking NTFS symlink / directory junction escapes) and matches the exact
 * expected Mintlayer daemon executable basename.
 */
export function verifyConfinedManagedBinaryPath(
  candidatePath: string,
  binRoot: string,
  expectedBinName: ManagedDaemonBinaryName
): string | null {
  if (!candidatePath || !binRoot || !ALLOWED_MANAGED_BINARY_NAMES.has(expectedBinName)) {
    return null;
  }
  try {
    const resolvedRoot = path.resolve(binRoot);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      return null;
    }
    const canonicalRoot = fs.realpathSync(resolvedRoot);
    const resolvedCandidate = path.resolve(candidatePath);
    if (
      !path.isAbsolute(resolvedCandidate) ||
      !isPathInside(resolvedCandidate, resolvedRoot) ||
      !matchesExpectedBinaryBasename(resolvedCandidate, expectedBinName) ||
      !fs.existsSync(resolvedCandidate)
    ) {
      return null;
    }

    const canonicalExe = fs.realpathSync(resolvedCandidate);
    if (
      !path.isAbsolute(canonicalExe) ||
      !isPathInside(canonicalExe, canonicalRoot) ||
      !matchesExpectedBinaryBasename(canonicalExe, expectedBinName) ||
      !fs.statSync(canonicalExe).isFile()
    ) {
      return null;
    }
    return canonicalExe;
  } catch {
    return null;
  }
}

/**
 * Returns ONLY absolute executable paths strictly inside `%LOCALAPPDATA%\ML-PoolOps\bin\`
 * (versioned subdirectories newest-first, then direct binRoot), verified via `fs.realpathSync`
 * and exact expected basename. Never falls back to unqualified PATH lookup.
 */
export function resolveSafeManagedBinaryCandidates(
  binRoot: string,
  binName: ManagedDaemonBinaryName
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addIfSafeFile = (candidatePath: string, resolvedRoot: string): void => {
    if (!candidatePath) return;
    const resolved = path.resolve(candidatePath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    const verifiedCanonical = verifyConfinedManagedBinaryPath(resolved, resolvedRoot, binName);
    if (verifiedCanonical) {
      seen.add(key);
      candidates.push(resolved);
    }
  };
  try {
    const resolvedRoot = path.resolve(binRoot);
    if (fs.existsSync(resolvedRoot) && fs.statSync(resolvedRoot).isDirectory()) {
      const canonicalRoot = fs.realpathSync(resolvedRoot);
      // 1. Prioritize active-version.json pointer maintained by watchdog / patch updater
      try {
        const activeMetaPath = path.resolve(resolvedRoot, 'active-version.json');
        if (
          isPathInside(activeMetaPath, resolvedRoot) &&
          fs.existsSync(activeMetaPath) &&
          fs.statSync(activeMetaPath).isFile() &&
          isPathInside(fs.realpathSync(activeMetaPath), canonicalRoot)
        ) {
          const meta = JSON.parse(fs.readFileSync(activeMetaPath, 'utf8')) as {
            nodeExe?: string;
            walletExe?: string;
            versionBinDir?: string;
          };
          const targetMetaExe = binName.startsWith('node-daemon') ? meta?.nodeExe : meta?.walletExe;
          if (typeof targetMetaExe === 'string' && targetMetaExe.trim()) {
            addIfSafeFile(targetMetaExe.trim(), resolvedRoot);
          }
          if (typeof meta?.versionBinDir === 'string' && meta.versionBinDir.trim()) {
            addIfSafeFile(path.resolve(meta.versionBinDir.trim(), binName), resolvedRoot);
          }
        }
      } catch {
        // Non-fatal if active-version.json is missing or corrupt
      }

      // 2. Active direct binary inside binRoot (matches installer.nsh scoped firewall rule)
      addIfSafeFile(path.resolve(resolvedRoot, binName), resolvedRoot);

      // 3. Versioned subdirectories newest-first ONLY when no active pointer/direct binary exists
      // (prevents an AV/probe timeout on a newly promoted active binary from silently falling back
      // to an archived older bin\vX.Y.Z\ executable and reverting installedVersion or creating fake skew).
      if (candidates.length === 0) {
        const subdirs = fs
          .readdirSync(resolvedRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^v?\d+\.\d+\.\d+/.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => compareSemver(b, a));
        for (const dir of subdirs) {
          const versionDir = path.resolve(resolvedRoot, dir);
          const exe = path.resolve(versionDir, binName);
          if (verifyConfinedManagedBinaryPath(exe, resolvedRoot, binName)) {
            addIfSafeFile(exe, resolvedRoot);
            continue;
          }
          // Also inspect 1-level nested folder created by official Mintlayer_Node_win_*.zip archives
          try {
            if (!isPathInside(fs.realpathSync(versionDir), canonicalRoot)) continue;
            const nestedDirs = fs
              .readdirSync(versionDir, { withFileTypes: true })
              .filter((d) => d.isDirectory());
            for (const nested of nestedDirs) {
              const nestedExe = path.resolve(versionDir, nested.name, binName);
              if (verifyConfinedManagedBinaryPath(nestedExe, resolvedRoot, binName)) {
                addIfSafeFile(nestedExe, resolvedRoot);
                break;
              }
            }
          } catch {
            // Non-fatal
          }
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return candidates;
}

function describeIndexerProbeFailure(
  err: unknown,
  httpStatus: number | null,
  schemaInvalid: boolean,
  timeoutMs: number
): string {
  if (httpStatus === 503) {
    return 'Public API v2 returned HTTP 503 (CatchupInProgress)';
  }
  if (httpStatus === 429) {
    return 'Public API v2 rate-limited (HTTP 429)';
  }
  if (httpStatus !== null && (httpStatus < 200 || httpStatus >= 300)) {
    return `Public API v2 returned HTTP ${httpStatus}`;
  }
  if (schemaInvalid) {
    return 'Public API v2 returned invalid /chain/tip schema';
  }
  const errObj = err as {
    name?: string;
    message?: string;
    code?: string;
    cause?: { code?: string; name?: string; message?: string };
  } | null;
  const errName = String(errObj?.name || errObj?.cause?.name || '').trim();
  const errCode = String(errObj?.cause?.code || errObj?.code || '').trim();
  const errMessage = String(errObj?.message || errObj?.cause?.message || '').trim();
  if (
    errName === 'AbortError' ||
    errName === 'TimeoutError' ||
    /abort|timeout/i.test(errCode) ||
    /aborted|timed out/i.test(errMessage)
  ) {
    return `Public API v2 timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`;
  }
  if (/redirect/i.test(errMessage)) {
    return 'Public indexer rejected unexpected HTTP redirect';
  }
  if (errCode && /^[A-Z0-9_-]{2,40}$/i.test(errCode)) {
    return `Public indexer unreachable (${errCode})`;
  }
  return 'Public indexer unreachable';
}

function sha256Short(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 12).toUpperCase();
}

function compareSemver(a: string, b: string): number {
  return compareCoreSemver(a, b);
}

function probePortAvailable(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => {
      resolve(false);
    });
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    try {
      server.listen(port, '127.0.0.1');
    } catch {
      resolve(false);
    }
  });
}

/**
 * Probes whether a busy 127.0.0.1 port is already owned by a local Mintlayer JSON-RPC daemon
 * (`node-daemon` or `wallet-rpc-daemon`) rather than an unrelated conflicting application.
 * Returns a tri-state so a busy Mintlayer daemon timing out under IBD/Argon2id load NEVER
 * gets mistaken for a foreign port conflict and hijacked onto another port.
 */
async function probeMintlayerJsonRpcPortStatus(
  port: number
): Promise<'mintlayer' | 'foreign' | 'timeout_or_transient'> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'chainstate_best_block_id',
        params: [],
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });

    if (res.status === 401 || res.status === 403 || res.status === 429) {
      return 'mintlayer';
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const text = await res.text();
    if (text.includes('"jsonrpc"') && (contentType.includes('json') || text.trim().startsWith('{'))) {
      return 'mintlayer';
    }
    return 'foreign';
  } catch {
    return 'timeout_or_transient';
  }
}

function resolveEnvRpcUserPass(target: 'node' | 'wallet'): { user: string; pass: string } | null {
  const user = (
    (target === 'node'
      ? process.env.MINTLAYER_NODE_RPC_USER
      : process.env.MINTLAYER_WALLET_RPC_USER) ||
    process.env.MINTLAYER_RPC_USER ||
    ''
  ).trim();
  const pass = (
    (target === 'node'
      ? process.env.MINTLAYER_NODE_RPC_PASSWORD || process.env.MINTLAYER_NODE_RPC_PASS
      : process.env.MINTLAYER_WALLET_RPC_PASSWORD || process.env.MINTLAYER_WALLET_RPC_PASS) ||
    process.env.MINTLAYER_RPC_PASSWORD ||
    process.env.MINTLAYER_RPC_PASS ||
    ''
  ).trim();
  return user && pass ? { user, pass } : null;
}

async function probeLocalNodeChainstateInfo(
  port: number,
  authHeader: string | null
): Promise<{
  reachable: boolean;
  httpStatus: number | null;
  height: number | null;
  isInitialBlockDownload: boolean | null;
  latencyMs: number | null;
}> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      reachable: false,
      httpStatus: null,
      height: null,
      isInitialBlockDownload: null,
      latencyMs: null,
    };
  }
  const startMs = Date.now();
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (authHeader) {
      headers.Authorization = authHeader;
    }
    const { response: res } = await fetchWithRetry429(
      `http://127.0.0.1:${port}/`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'chainstate_info',
          params: [],
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(2200),
      },
      { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 1000 }
    );
    const latencyMs = Math.max(1, Date.now() - startMs);
    if (!res.ok) {
      return {
        reachable: false,
        httpStatus: res.status,
        height: null,
        isInitialBlockDownload: null,
        latencyMs,
      };
    }
    const json = (await res.json()) as {
      result?: {
        best_block_height?: number;
        bestBlockHeight?: number;
        is_initial_block_download?: unknown;
        isInitialBlockDownload?: unknown;
      };
      error?: unknown;
    };
    if (json?.error || !json?.result || typeof json.result !== 'object') {
      return {
        reachable: false,
        httpStatus: res.status,
        height: null,
        isInitialBlockDownload: null,
        latencyMs,
      };
    }
    const rawHeight = Number(json.result.best_block_height ?? json.result.bestBlockHeight);
    const height = Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : null;
    const rawIbd =
      json.result.is_initial_block_download ?? json.result.isInitialBlockDownload;
    const isInitialBlockDownload = typeof rawIbd === 'boolean' ? rawIbd : null;
    return { reachable: true, httpStatus: res.status, height, isInitialBlockDownload, latencyMs };
  } catch {
    return {
      reachable: false,
      httpStatus: null,
      height: null,
      isInitialBlockDownload: null,
      latencyMs: null,
    };
  }
}

async function execVersionProbe(
  binaryPath: string,
  expectedBinRoot: string,
  expectedBinName: ManagedDaemonBinaryName
): Promise<string | null> {
  const canonicalExe = verifyConfinedManagedBinaryPath(binaryPath, expectedBinRoot, expectedBinName);
  if (!canonicalExe) {
    return null;
  }
  return new Promise((resolve) => {
    try {
      execFile(
        canonicalExe,
        ['--version'],
        { timeout: 5000, windowsHide: true, env: buildSanitizedChildEnv() },
        (err, stdout, stderr) => {
          if (err) {
            resolve(null);
            return;
          }
          const combined = `${stdout || ''}\n${stderr || ''}`;
          const m = /\bv?(\d+\.\d+\.\d+(?:[.-][a-zA-Z0-9]+)?)\b/.exec(combined);
          resolve(m ? `v${m[1]}` : null);
        }
      );
    } catch {
      resolve(null);
    }
  });
}

const RESERVED_POOLOPS_PORTS = new Set<number>([3000, 3001, 3031]);

async function findOpenLoopbackPort(startPort: number, avoidPorts: Set<number>): Promise<number> {
  const base = Math.max(1024, Math.min(65535, Math.floor(startPort)));
  const upper = Math.min(65535, base + 40);
  for (let candidate = base; candidate <= upper; candidate++) {
    if (avoidPorts.has(candidate) || RESERVED_POOLOPS_PORTS.has(candidate)) continue;
    const ok = await probePortAvailable(candidate);
    if (ok) return candidate;
  }
  for (let candidate = 3040; candidate <= 3120; candidate++) {
    if (avoidPorts.has(candidate) || RESERVED_POOLOPS_PORTS.has(candidate)) continue;
    const ok = await probePortAvailable(candidate);
    if (ok) return candidate;
  }
  return Math.min(65535, base);
}

export function classifyReleaseNotes(
  tagName: string,
  title: string,
  body: string,
  installedVersion?: string | null
): {
  classification: 'routine_non_consensus' | 'mandatory_hard_fork' | 'unsupported_minor_or_major';
  forkBlockHeight: number | null;
  summary: string;
} {
  const combined = `${title}\n${body}`.toLowerCase();
  const compat = evaluateCoreVersionCompatibility(tagName);
  const crossesV150Boundary =
    Boolean(installedVersion) &&
    !isCoreV150OrNewer(installedVersion) &&
    isCoreV150OrNewer(tagName);
  // Only treat v1.5.0 itself (not v1.5.1+) as an implicit hard-fork tag when installedVersion is omitted,
  // so v1.5.0 -> v1.5.1 stays routine_non_consensus while <1.5.0 -> v1.5.1 triggers crossesV150Boundary.
  const isV150Release = compareCoreSemver(tagName, 'v1.5.0') === 0;
  const mentionsV150ActivationHeight =
    (crossesV150Boundary || isV150Release) &&
    /(?:activates?|activation|upgrade|fork)\b[^.\n]{0,40}\b806[,_]?500\b/.test(combined);
  const isHardFork =
    crossesV150Boundary ||
    /\bhard[\s-]?fork\b/.test(combined) ||
    /\bmandatory\b/.test(combined) ||
    /\bconsensus[\s-]?(change|upgrade|rule|breaking)\b/.test(combined) ||
    /\bfork\s+height\b/.test(combined) ||
    mentionsV150ActivationHeight;

  let forkBlockHeight: number | null = null;
  const heightMatch =
    combined.match(
      /(?:fork|activation|upgrade|activates?(?:\s+at)?)\s*(?:mainnet\s+)?(?:block)?\s*(?:height|#)?\s*[:=]?\s*(\d{1,3}(?:[,_]\d{3})+|\d{5,8})/i
    ) ||
    (crossesV150Boundary || isV150Release
      ? combined.match(/\bblock\s*(?:height|#)?\s*(806[,_]?500)\b/i)
      : null);
  if (heightMatch) {
    forkBlockHeight = parseInt(heightMatch[1].replace(/[,_]/g, ''), 10);
  } else if (crossesV150Boundary || isV150Release) {
    forkBlockHeight = MAINNET_V150_UPGRADE_BLOCK_HEIGHT;
  }

  if (compat.status === 'unsupported_newer_core' || compat.status === 'prerelease_blocked') {
    const forkNote =
      forkBlockHeight !== null
        ? ` Mentions activation block #${forkBlockHeight.toLocaleString()}.`
        : '';
    return {
      classification: 'unsupported_minor_or_major',
      forkBlockHeight,
      summary: `${compat.detail}${forkNote}`,
    };
  }

  const isBoilerplateLine = (line: string): boolean =>
    /^release(?:\s+version)?\s+v?\d+\.\d+\.\d+\b/i.test(line) ||
    /^please download the appropriate package/i.test(line) ||
    /^docker images\b/i.test(line) ||
    /^find docker images\b/i.test(line) ||
    /^https?:\/\//i.test(line) ||
    /^file hashes\b/i.test(line) ||
    /^[a-f0-9]{64}\s+/i.test(line);

  const firstParagraph = (body || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#*\->\s`]+/, '').replace(/[`]+$/, '').trim())
    .find((line) => line.length > 20 && !isBoilerplateLine(line));

  const crossingSummary = `Mintlayer Core ${tagName} includes mandatory Mainnet consensus activation at Block #${(forkBlockHeight ?? MAINNET_V150_UPGRADE_BLOCK_HEIGHT).toLocaleString()} and coupled node-daemon + wallet-rpc-daemon wire encoding changes — upgrade both daemons together.`;

  return {
    classification: isHardFork ? 'mandatory_hard_fork' : 'routine_non_consensus',
    forkBlockHeight,
    summary: crossesV150Boundary
      ? crossingSummary
      : firstParagraph?.slice(0, 200) ||
        (isHardFork
          ? `Official Mintlayer ${tagName} includes mandatory consensus protocol updates.`
          : `Official Mintlayer ${tagName} compatible patch release (${SUPPORTED_CORE_RANGE_LABEL}; no resync required).`),
  };
}

export class ConfigUpdateEngine {
  private state: ConfigSyncState;
  private readonly log: LogCallback;
  private readonly onSync: StateSyncCallback;
  private readonly managedBaseDir: string;
  private readonly configStorePath: string;
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private releaseTimer: ReturnType<typeof setInterval> | null = null;
  private appReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private installedVersionVerifiedFromDisk = false;
  private readonly defaultNodePort: number;
  private readonly defaultWalletPort: number;
  private baselineNodePort: number;
  private baselineWalletPort: number;
  private externalBlockHeightHint: number | null = null;
  private liveModeChecker: (() => boolean) | null = null;
  private lastNotifiedAppReleaseTag: string | null = null;
  private appReleaseCheckInFlight: Promise<void> | null = null;
  private appReleaseCheckInFlightHasCustomFetch = false;
  private appReleaseCheckAbort: AbortController | null = null;
  private appReleaseCheckSeq = 0;
  private readonly isIsolatedDataRoot: boolean;
  private hasVerifiedOfficialIndexerOnce = false;
  private consecutiveOfficialIndexerFailures = 0;
  private lastHealthyOfficialIndexerUrl: string | null = null;
  private verifyIndexerInFlight: Promise<void> | null = null;
  private lastOfficialIndexerFailureReason: string | null = null;
  private coreReleaseCheckInFlight: Promise<void> | null = null;
  private lastEvaluatedRemoteRelease: {
    tagName: string;
    name: string;
    body: string;
    prerelease: boolean;
    expectedAssetName: string;
    isBlockedOutOfRange: boolean;
    compat: ReturnType<typeof evaluateCoreVersionCompatibility>;
  } | null = null;

  constructor(log: LogCallback, onSync: StateSyncCallback, userDataDir?: string) {
    this.log = log;
    this.onSync = onSync;

    const defaultProdUserDataDir =
      process.platform === 'win32'
        ? path.resolve(
            process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
            'ML-PoolOps',
            'user-data'
          )
        : path.resolve(os.homedir(), '.local', 'share', 'ML-PoolOps', 'user-data');

    // Confined local user-data directory (%LOCALAPPDATA%\ML-PoolOps\user-data on Windows 11)
    if (userDataDir && userDataDir.trim().length > 0) {
      this.managedBaseDir = path.resolve(userDataDir);
    } else {
      this.managedBaseDir = defaultProdUserDataDir;
    }
    const normalizePathForCompare = (p: string): string =>
      process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    this.isIsolatedDataRoot =
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1' ||
      normalizePathForCompare(this.managedBaseDir) !==
        normalizePathForCompare(defaultProdUserDataDir);
    this.configStorePath = path.resolve(this.managedBaseDir, 'dynamic-config.json');

    const initialNode = parseLoopbackUrl(process.env.MINTLAYER_NODE_RPC_URL, 3030);
    const initialWallet = parseLoopbackUrl(process.env.MINTLAYER_WALLET_RPC_URL, 3034);
    this.defaultNodePort = initialNode.port;
    this.defaultWalletPort = initialWallet.port;
    this.baselineNodePort = initialNode.port;
    this.baselineWalletPort = initialWallet.port;
    const initialIndexerBase = this.normalizeOfficialIndexerUrl(
      process.env.MINTLAYER_INDEXER_URL || 'https://api-server.mintlayer.org/api/v2'
    );
    const nowIso = new Date().toISOString();
    const nextCheckIso = new Date(Date.now() + RELEASE_CHECK_INTERVAL_MS).toISOString();

    const winDisplayDir = this.isIsolatedDataRoot
      ? path.resolve(this.managedBaseDir, '..', 'mainnet-ssd')
      : process.platform === 'win32'
        ? path.join(process.env.LOCALAPPDATA || '%LOCALAPPDATA%', 'ML-PoolOps', 'mainnet-ssd')
        : '%LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd';

    const registry: IndexerEndpointCandidate[] = [
      {
        id: 'official-v2',
        label: 'Mintlayer Official Mainnet API (v2)',
        url: initialIndexerBase,
        apiVersion: 'v2',
        kind: 'official_api',
        status: 'active',
        httpStatus: null,
        latencyMs: null,
        schemaCompatible: true,
        lastCheckedAt: null,
      },
      {
        id: 'local-node-rpc',
        label: 'Local Shared node-daemon RPC (Direct Fallback)',
        url: `http://127.0.0.1:${initialNode.port}`,
        apiVersion: 'json-rpc-2.0',
        kind: 'local_node_rpc',
        status: 'standby',
        httpStatus: null,
        latencyMs: null,
        schemaCompatible: false,
        lastCheckedAt: null,
      },
    ];

    const initialNodeCookie = this.inspectNativeCookieFile('node-rpc-cookie');
    const initialWalletCookie = this.inspectNativeCookieFile('wallet-rpc-cookie');
    const initialNodeEnvUserPass = Boolean(resolveEnvRpcUserPass('node'));
    const initialWalletEnvUserPass = Boolean(resolveEnvRpcUserPass('wallet'));

    this.state = {
      overallState: 'offline',
      lastAutoDiscoveryAt: nowIso,
      discoveryIntervalSeconds: 60,
      dataDirPath: winDisplayDir,
      configStoreSynced: true,
      nodeRpc: {
        url: `http://127.0.0.1:${initialNode.port}`,
        host: '127.0.0.1',
        port: initialNode.port,
        authSource: initialNodeCookie.found
          ? 'cookie_file'
          : initialNodeEnvUserPass
            ? 'env_fallback'
            : 'none',
        cookieDetected: initialNodeCookie.found,
        cookieFileName: 'node-rpc-cookie',
        cookieFingerprint: initialNodeCookie.found ? initialNodeCookie.fingerprint : '',
        status: 'offline_port_free',
        daemonReachable: false,
        plainEnglishNote: initialNodeCookie.found
          ? `Node RPC port 127.0.0.1:${initialNode.port} not probed yet (node-rpc-cookie found on disk).`
          : `Waiting for local node-daemon RPC on 127.0.0.1:${initialNode.port} (not running / no cookie detected yet).`,
      },
      walletRpc: {
        url: `http://127.0.0.1:${initialWallet.port}`,
        host: '127.0.0.1',
        port: initialWallet.port,
        authSource: initialWalletCookie.found
          ? 'cookie_file'
          : initialWalletEnvUserPass
            ? 'env_fallback'
            : 'none',
        cookieDetected: initialWalletCookie.found,
        cookieFileName: 'wallet-rpc-cookie',
        cookieFingerprint: initialWalletCookie.found ? initialWalletCookie.fingerprint : '',
        status: 'offline_port_free',
        daemonReachable: false,
        plainEnglishNote: initialWalletCookie.found
          ? `Wallet RPC port 127.0.0.1:${initialWallet.port} not probed yet (wallet-rpc-cookie found on disk).`
          : `Waiting for local wallet-rpc-daemon RPC on 127.0.0.1:${initialWallet.port} (not running / no cookie detected yet).`,
      },
      indexer: {
        activeUrl: initialIndexerBase,
        activeApiVersion: 'v2',
        status: 'healthy',
        httpStatus: null,
        schemaCompatible: true,
        tipFreshnessNote: 'Initial health verification scheduled…',
        liveChainHeight: null,
        lastCheckedAt: nowIso,
        registry,
      },
      coreUpdater: {
        releaseMonitorEnabled: true,
        installedVersion: RECOMMENDED_CORE_VERSION,
        installedVersionVerifiedFromDisk: false,
        latestVersion: RECOMMENDED_CORE_VERSION,
        status: 'up_to_date',
        updateClassification: 'none',
        forkBlockHeight: null,
        releaseUrl: `${CORE_GITHUB_RELEASES_URL}/latest`,
        releasePublishedAt: null,
        releaseSummary: `Release Monitor & 1-Click Core Updater pinned to audited Mintlayer Core ${SUPPORTED_CORE_RANGE_LABEL} (${RECOMMENDED_CORE_VERSION} recommended). Local on-disk daemon binaries have not been verified yet; release monitor checks GitHub every 6 hours.`,
        expectedAssetName: formatOfficialWindowsZipAssetName(RECOMMENDED_CORE_VERSION),
        expectedSha256FromRelease: null,
        sha256Verified: false,
        supportedCoreRangeLabel: SUPPORTED_CORE_RANGE_LABEL,
        coreCompatibility: evaluateCoreVersionCompatibility(RECOMMENDED_CORE_VERSION),
        lastCheckedAt: nowIso,
        nextScheduledCheckAt: nextCheckIso,
        source: 'official_cache',
        windowsNotificationSent: false,
        nodeDaemonVersion: null,
        walletDaemonVersion: null,
        daemonVersionSkewDetected: false,
        daemonVersionSkewCritical: false,
        daemonVersionSkewWarning: null,
        v150UpgradeReadiness: evaluateMainnetV150UpgradeReadiness({
          installedVersion: RECOMMENDED_CORE_VERSION,
          currentBlockHeight: null,
        }),
      },
      appUpdater: (() => {
        const installedAppVersion = normalizeAppVersionTag(readPoolOpsPackageVersion()) || 'v1.7.14';
        return {
          installedVersion: installedAppVersion,
          latestVersion: installedAppVersion,
          updateAvailable: false,
          dismissedVersion: null,
          status: 'up_to_date' as const,
          releaseName: null,
          releaseUrl: APP_GITHUB_RELEASES_URL,
          releasePublishedAt: null,
          releaseSummary: `ML-PoolOps ${installedAppVersion} (unsigned community build). Checks TheFlyingHotDog/ml-poolops GitHub Releases every 6 hours; never auto-downloads or executes unsigned installers.`,
          installerAssetName: null,
          checksumAssetName: null,
          checksumAssetUrl: null,
          expectedInstallerSha256: null,
          checksumSource: 'none' as const,
          checksumMismatchDetected: false,
          verifyHashCommand: null,
          lastCheckedAt: null,
          nextScheduledCheckAt: nextCheckIso,
          source: 'official_cache' as const,
        };
      })(),
    };

    this.loadPersistedNonSecretConfig();
    this.startBackgroundLoops();
  }

  private normalizeOfficialIndexerUrl(raw: string): string {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && ALLOWED_INDEXER_HOSTS.has(parsed.hostname)) {
        const cleanPath = parsed.pathname.replace(/\/+$/, '');
        if (!cleanPath || cleanPath === '' || cleanPath.toLowerCase() === '/api/v1') {
          return `https://${parsed.hostname}/api/v2`;
        }
        return `https://${parsed.hostname}${cleanPath}`;
      }
    } catch {
      // Fallback to official v2
    }
    return 'https://api-server.mintlayer.org/api/v2';
  }

  private loadPersistedNonSecretConfig(): void {
    try {
      const resolved = path.resolve(this.configStorePath);
      if (!isPathInside(resolved, this.managedBaseDir)) return;
      if (!fs.existsSync(resolved)) return;
      const raw = JSON.parse(fs.readFileSync(resolved, 'utf8')) as {
        nodePort?: number;
        walletPort?: number;
        activeIndexerUrl?: string;
        releaseMonitorEnabled?: boolean;
        /** Legacy key migrated cleanly into `releaseMonitorEnabled`. */
        autoUpdateEnabled?: boolean;
        installedVersion?: string;
        installedVersionVerifiedFromDisk?: boolean;
        appUpdater?: {
          dismissedVersion?: string | null;
          lastCheckedAt?: string | null;
          cachedLatestVersion?: string | null;
          cachedReleaseName?: string | null;
          cachedReleaseUrl?: string | null;
          cachedReleasePublishedAt?: string | null;
          cachedReleaseSummary?: string | null;
          cachedInstallerAssetName?: string | null;
          cachedChecksumAssetName?: string | null;
          cachedChecksumAssetUrl?: string | null;
          cachedExpectedInstallerSha256?: string | null;
          cachedChecksumSource?: string | null;
          cachedChecksumMismatchDetected?: boolean;
          cachedVerifyHashCommand?: string | null;
        };
      };
      if (typeof raw.nodePort === 'number' && raw.nodePort >= 1024 && raw.nodePort <= 65535) {
        this.state.nodeRpc.port = raw.nodePort;
        this.state.nodeRpc.url = `http://127.0.0.1:${raw.nodePort}`;
        this.baselineNodePort = raw.nodePort;
      }
      if (typeof raw.walletPort === 'number' && raw.walletPort >= 1024 && raw.walletPort <= 65535) {
        this.state.walletRpc.port = raw.walletPort;
        this.state.walletRpc.url = `http://127.0.0.1:${raw.walletPort}`;
        this.baselineWalletPort = raw.walletPort;
      }
      if (typeof raw.activeIndexerUrl === 'string') {
        this.state.indexer.activeUrl = this.normalizeOfficialIndexerUrl(raw.activeIndexerUrl);
      }
      if (typeof raw.releaseMonitorEnabled === 'boolean') {
        this.state.coreUpdater.releaseMonitorEnabled = raw.releaseMonitorEnabled;
      } else if (typeof raw.autoUpdateEnabled === 'boolean') {
        this.state.coreUpdater.releaseMonitorEnabled = raw.autoUpdateEnabled;
      }
      if (
        raw.installedVersionVerifiedFromDisk === true &&
        typeof raw.installedVersion === 'string' &&
        /^v\d+\.\d+\.\d+/.test(raw.installedVersion)
      ) {
        this.state.coreUpdater.installedVersion = raw.installedVersion;
        this.installedVersionVerifiedFromDisk = true;
        this.state.coreUpdater.installedVersionVerifiedFromDisk = true;
      }

      if (raw.appUpdater && typeof raw.appUpdater === 'object' && !Array.isArray(raw.appUpdater)) {
        const persistedApp = raw.appUpdater;
        const au = this.state.appUpdater;
        if (
          typeof persistedApp.dismissedVersion === 'string' &&
          parseStrictStableAppSemver(persistedApp.dismissedVersion)
        ) {
          const normDismissed = normalizeAppVersionTag(persistedApp.dismissedVersion);
          if (isRemoteAppVersionNewer(normDismissed, au.installedVersion)) {
            au.dismissedVersion = normDismissed;
          }
        }
        if (
          typeof persistedApp.lastCheckedAt === 'string' &&
          !Number.isNaN(Date.parse(persistedApp.lastCheckedAt))
        ) {
          au.lastCheckedAt = persistedApp.lastCheckedAt;
          const nextMs = Date.parse(persistedApp.lastCheckedAt) + RELEASE_CHECK_INTERVAL_MS;
          if (Number.isFinite(nextMs)) {
            au.nextScheduledCheckAt = new Date(nextMs).toISOString();
          }
        }
        if (
          typeof persistedApp.cachedLatestVersion === 'string' &&
          isRemoteAppVersionNewer(persistedApp.cachedLatestVersion, au.installedVersion)
        ) {
          const normLatest = normalizeAppVersionTag(persistedApp.cachedLatestVersion);
          const cleanInstaller = sanitizeReleaseAssetBasename(persistedApp.cachedInstallerAssetName);
          const cleanChecksumName = isAllowedChecksumAssetFilename(
            persistedApp.cachedChecksumAssetName
          )
            ? sanitizeReleaseAssetBasename(persistedApp.cachedChecksumAssetName)
            : null;
          const mismatch =
            persistedApp.cachedChecksumMismatchDetected === true ||
            persistedApp.cachedChecksumSource === 'mismatch_rejected';
          const cleanSha =
            mismatch || cleanInstaller === null
              ? null
              : sanitizeAppExpectedSha256(persistedApp.cachedExpectedInstallerSha256);
          const cleanSource: AppReleaseChecksumSource = mismatch
            ? 'mismatch_rejected'
            : cleanInstaller === null || !cleanSha
              ? 'none'
              : typeof persistedApp.cachedChecksumSource === 'string' &&
                  VALID_APP_VERIFIED_CHECKSUM_SOURCES.has(
                    persistedApp.cachedChecksumSource as AppReleaseChecksumSource
                  )
                ? (persistedApp.cachedChecksumSource as AppReleaseChecksumSource)
                : 'sha256sums';

          au.latestVersion = normLatest;
          au.updateAvailable = true;
          au.status = 'update_available';
          au.releaseName =
            typeof persistedApp.cachedReleaseName === 'string' && persistedApp.cachedReleaseName.trim()
              ? persistedApp.cachedReleaseName.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 120)
              : `ML-PoolOps ${normLatest}`;
          au.releaseUrl = sanitizeAppReleaseUrl(persistedApp.cachedReleaseUrl, normLatest);
          au.releasePublishedAt =
            typeof persistedApp.cachedReleasePublishedAt === 'string' &&
            !Number.isNaN(Date.parse(persistedApp.cachedReleasePublishedAt))
              ? persistedApp.cachedReleasePublishedAt
              : null;
          au.releaseSummary =
            typeof persistedApp.cachedReleaseSummary === 'string'
              ? persistedApp.cachedReleaseSummary.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 180)
              : '';
          au.installerAssetName = cleanInstaller;
          au.checksumAssetName = cleanChecksumName;
          au.checksumAssetUrl = sanitizeAppChecksumAssetUrl(
            persistedApp.cachedChecksumAssetUrl,
            normLatest
          );
          au.expectedInstallerSha256 = mismatch || cleanInstaller === null ? null : cleanSha;
          au.checksumMismatchDetected = mismatch;
          au.checksumSource = mismatch ? 'mismatch_rejected' : cleanSource;
          au.verifyHashCommand = cleanInstaller
            ? buildPowerShellGetFileHashCommand(cleanInstaller)
            : null;
          au.source = 'official_cache';
        }
      }
    } catch {
      // Ignore corrupt local cache and keep clean defaults
    }
  }

  private persistNonSecretConfig(): void {
    try {
      fs.mkdirSync(this.managedBaseDir, { recursive: true, mode: 0o700 });
      const resolved = path.resolve(this.configStorePath);
      if (!isPathInside(resolved, this.managedBaseDir)) return;

      const au = this.state.appUpdater;
      const appUpdaterPayload: Record<string, unknown> = {
        dismissedVersion: au.dismissedVersion,
        lastCheckedAt: au.lastCheckedAt,
      };
      if (au.updateAvailable && isRemoteAppVersionNewer(au.latestVersion, au.installedVersion)) {
        appUpdaterPayload.cachedLatestVersion = au.latestVersion;
        appUpdaterPayload.cachedReleaseName = au.releaseName;
        appUpdaterPayload.cachedReleaseUrl = sanitizeAppReleaseUrl(au.releaseUrl, au.latestVersion);
        appUpdaterPayload.cachedReleasePublishedAt = au.releasePublishedAt;
        appUpdaterPayload.cachedReleaseSummary = au.releaseSummary;
        appUpdaterPayload.cachedInstallerAssetName = au.installerAssetName;
        appUpdaterPayload.cachedChecksumAssetName = au.checksumAssetName;
        appUpdaterPayload.cachedChecksumAssetUrl = sanitizeAppChecksumAssetUrl(
          au.checksumAssetUrl,
          au.latestVersion
        );
        appUpdaterPayload.cachedExpectedInstallerSha256 = au.checksumMismatchDetected
          ? null
          : au.expectedInstallerSha256;
        appUpdaterPayload.cachedChecksumSource = au.checksumSource;
        appUpdaterPayload.cachedChecksumMismatchDetected = au.checksumMismatchDetected;
        appUpdaterPayload.cachedVerifyHashCommand = au.verifyHashCommand;
      }

      // Never write passwords or raw RPC cookies to disk
      const payload: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
        nodePort: this.state.nodeRpc.port,
        walletPort: this.state.walletRpc.port,
        activeIndexerUrl: this.normalizeOfficialIndexerUrl(this.state.indexer.activeUrl),
        releaseMonitorEnabled: this.state.coreUpdater.releaseMonitorEnabled,
        appUpdater: appUpdaterPayload,
      };
      if (this.installedVersionVerifiedFromDisk) {
        payload.installedVersion = this.state.coreUpdater.installedVersion;
        payload.installedVersionVerifiedFromDisk = true;
      }
      const ok = writeJsonAtomically(resolved, payload, 'dynamic-config.json');
      if (ok) {
        this.state.configStoreSynced = true;
      }
    } catch {
      // Non-fatal in read-only environments
    }
  }

  private getCookieSearchDirs(): string[] {
    // Live daemon data directories ALWAYS outrank mirrored user-data/rpc copies so
    // rotated external daemon cookies are never shadowed by stale managed-daemon mirrors.
    const dirs: string[] = [
      path.resolve(this.managedBaseDir, '..', 'mainnet-ssd'),
    ];

    // Never reach outside an isolated/test userDataDir into host production %LOCALAPPDATA% cookies
    if (!this.isIsolatedDataRoot) {
      if (process.platform === 'win32') {
        const localAppData =
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        dirs.push(path.resolve(localAppData, 'ML-PoolOps', 'mainnet-ssd'));
        if (process.env.APPDATA) {
          dirs.push(path.resolve(process.env.APPDATA, 'Mintlayer', 'mainnet'));
        }
        dirs.push(path.resolve(localAppData, 'Mintlayer', 'mainnet'));
      }

      dirs.push(path.resolve(os.homedir(), '.mintlayer', 'mainnet'));
    }
    dirs.push(path.resolve(this.managedBaseDir, 'mainnet'));
    dirs.push(path.resolve(this.managedBaseDir, 'rpc'));

    // Deduplicate while preserving lookup priority
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const dir of dirs) {
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(dir);
      }
    }
    return unique;
  }

  public findActiveCookiePath(fileName: 'node-rpc-cookie' | 'wallet-rpc-cookie'): string | null {
    const candidateDirs = this.getCookieSearchDirs();
    const candidateNames =
      fileName === 'node-rpc-cookie'
        ? ['node-rpc-cookie', '.cookie']
        : ['wallet-rpc-cookie', 'wallet.cookie', '.wallet-cookie'];
    for (const dir of candidateDirs) {
      for (const candidateFile of candidateNames) {
        try {
          const target = path.resolve(dir, candidateFile);
          if (!isPathInside(target, dir)) continue;
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            const content = fs.readFileSync(target, 'utf8').trim();
            if (content.length > 0) return target;
          }
        } catch {
          // Continue checking fallback dirs
        }
      }
    }
    return null;
  }

  private inspectNativeCookieFile(fileName: 'node-rpc-cookie' | 'wallet-rpc-cookie'): {
    found: boolean;
    fingerprint: string;
  } {
    // Check <userDataDir>\rpc, %LOCALAPPDATA%\ML-PoolOps\mainnet-ssd, and official Mintlayer Core default dirs
    const candidateDirs = this.getCookieSearchDirs();
    const candidateNames =
      fileName === 'node-rpc-cookie'
        ? ['node-rpc-cookie', '.cookie']
        : ['wallet-rpc-cookie', 'wallet.cookie', '.wallet-cookie'];

    for (const dir of candidateDirs) {
      for (const candidateFile of candidateNames) {
        try {
          const target = path.resolve(dir, candidateFile);
          if (!isPathInside(target, dir)) continue;
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            // Hash cookie content so raw credentials are never stored in memory snapshots, logs, or dynamic-config.json
            const content = fs.readFileSync(target, 'utf8').trim();
            if (content.length > 0) {
              return { found: true, fingerprint: sha256Short(content) };
            }
          }
        } catch {
          // Continue checking fallback dirs
        }
      }
    }
    return { found: false, fingerprint: '' };
  }

  public setLiveModeChecker(checker: () => boolean): void {
    this.liveModeChecker = checker;
  }

  public getManagedRoot(): string {
    return path.resolve(this.managedBaseDir, '..');
  }

  public getManagedBinRoot(): string {
    return path.resolve(this.getManagedRoot(), 'bin');
  }

  public isInstalledVersionVerifiedFromDisk(): boolean {
    return this.installedVersionVerifiedFromDisk;
  }

  public updateUpgradeReadinessContext(blockHeight: number | null): void {
    if (typeof blockHeight === 'number' && Number.isFinite(blockHeight) && blockHeight > 0) {
      this.externalBlockHeightHint = Math.round(blockHeight);
    }
    this.refreshV150ReadinessAndSkew();
  }

  public setDetectedDaemonVersions(
    nodeVersion: string | null,
    walletVersion: string | null,
    opts?: { verifiedFromDisk?: boolean }
  ): void {
    const cu = this.state.coreUpdater;
    cu.nodeDaemonVersion = nodeVersion;
    cu.walletDaemonVersion = walletVersion;
    const skew = evaluateDaemonVersionCompatibility(nodeVersion, walletVersion);
    cu.daemonVersionSkewDetected = skew.skewDetected;
    cu.daemonVersionSkewCritical = skew.criticalCrossV150Skew;
    cu.daemonVersionSkewWarning = skew.warning;
    if (skew.effectiveLowestVersion) {
      cu.installedVersion = skew.effectiveLowestVersion;
      if (compareSemver(cu.latestVersion, cu.installedVersion) <= 0) {
        cu.expectedAssetName = formatOfficialWindowsZipAssetName(skew.effectiveLowestVersion);
      }
      if (opts?.verifiedFromDisk) {
        this.installedVersionVerifiedFromDisk = true;
        cu.installedVersionVerifiedFromDisk = true;
      }
    }
    this.reconcileCoreUpdaterAfterInstalledVersionChange();
    this.refreshV150ReadinessAndSkew();
    this.recomputeOverallState();
  }

  private reconcileCoreUpdaterAfterInstalledVersionChange(): void {
    const cu = this.state.coreUpdater;
    if (cu.status === 'checking' || cu.status === 'downloading_verifying') {
      return;
    }

    const installedCompat = evaluateCoreVersionCompatibility(cu.installedVersion);
    if (
      installedCompat.status === 'unsupported_newer_core' ||
      installedCompat.status === 'prerelease_blocked'
    ) {
      cu.status = 'unsupported_newer_core';
      cu.updateClassification = 'unsupported_minor_or_major';
      cu.coreCompatibility = installedCompat;
      cu.releaseSummary = installedCompat.detail;
      return;
    }

    const cachedRemote =
      this.lastEvaluatedRemoteRelease &&
      this.lastEvaluatedRemoteRelease.tagName === cu.latestVersion
        ? this.lastEvaluatedRemoteRelease
        : null;
    const latestCompat = cachedRemote?.compat ?? evaluateCoreVersionCompatibility(cu.latestVersion);
    const remoteReleaseBlocked = Boolean(
      cachedRemote?.isBlockedOutOfRange ||
        latestCompat.status === 'unsupported_newer_core' ||
        latestCompat.status === 'prerelease_blocked'
    );

    if (remoteReleaseBlocked) {
      if (
        cachedRemote ||
        cu.status === 'unsupported_newer_core' ||
        compareSemver(cu.latestVersion, cu.installedVersion) > 0 ||
        latestCompat.status === 'prerelease_blocked'
      ) {
        cu.status = 'unsupported_newer_core';
        cu.updateClassification = 'unsupported_minor_or_major';
        cu.coreCompatibility = latestCompat;
        if (!cu.releaseSummary || cu.releaseSummary === installedCompat.detail) {
          cu.releaseSummary = latestCompat.detail;
        }
      }
      return;
    }

    const cmp = compareSemver(cu.latestVersion, cu.installedVersion);
    if (cmp <= 0) {
      if (
        cu.status === 'routine_available' ||
        cu.status === 'mandatory_hard_fork' ||
        cu.status === 'unsupported_newer_core'
      ) {
        cu.status = 'up_to_date';
        cu.updateClassification = 'none';
        cu.forkBlockHeight = null;
        cu.windowsNotificationSent = false;
        cu.coreCompatibility = installedCompat;
        cu.expectedAssetName = formatOfficialWindowsZipAssetName(cu.installedVersion);
        cu.releaseSummary = this.installedVersionVerifiedFromDisk
          ? `Detected on-disk Mintlayer Core ${cu.installedVersion} matches latest official release (${cu.latestVersion}) within tested range ${SUPPORTED_CORE_RANGE_LABEL}.`
          : `Tracked Mintlayer Core baseline ${cu.installedVersion} matches latest official release (${cu.latestVersion}) within ${SUPPORTED_CORE_RANGE_LABEL} (local on-disk binaries not detected yet).`;
      }
      return;
    }

    // cmp > 0 and both installedVersion and latestVersion are compatible:
    // Re-evaluate classification when an update/block status is already active or a remote release was fetched
    // (e.g. upgrading v1.4.5 -> v1.5.0 while latestVersion is v1.5.2 downgrades mandatory_hard_fork -> routine_available).
    if (
      cachedRemote ||
      cu.status === 'routine_available' ||
      cu.status === 'mandatory_hard_fork' ||
      cu.status === 'unsupported_newer_core'
    ) {
      const parsed = classifyReleaseNotes(
        cu.latestVersion,
        cachedRemote?.name || '',
        cachedRemote?.body || '',
        cu.installedVersion
      );
      cu.updateClassification = parsed.classification;
      cu.forkBlockHeight = parsed.forkBlockHeight;
      cu.coreCompatibility = latestCompat;
      cu.releaseSummary = parsed.summary;
      if (cachedRemote?.expectedAssetName) {
        cu.expectedAssetName = cachedRemote.expectedAssetName;
      }
      if (parsed.classification === 'mandatory_hard_fork') {
        cu.status = 'mandatory_hard_fork';
        cu.windowsNotificationSent = true;
      } else {
        cu.status = 'routine_available';
        cu.windowsNotificationSent = false;
      }
    }
  }

  private refreshV150ReadinessAndSkew(): void {
    const cu = this.state.coreUpdater;
    cu.installedVersionVerifiedFromDisk = this.installedVersionVerifiedFromDisk;
    cu.supportedCoreRangeLabel = SUPPORTED_CORE_RANGE_LABEL;
    const skew = evaluateDaemonVersionCompatibility(
      cu.nodeDaemonVersion ?? null,
      cu.walletDaemonVersion ?? null
    );
    cu.daemonVersionSkewDetected = skew.skewDetected;
    cu.daemonVersionSkewCritical = skew.criticalCrossV150Skew;
    cu.daemonVersionSkewWarning = skew.warning;
    const effectiveHeight = this.externalBlockHeightHint ?? this.state.indexer.liveChainHeight;
    cu.v150UpgradeReadiness = evaluateMainnetV150UpgradeReadiness({
      installedVersion: cu.installedVersion,
      nodeDaemonVersion: cu.nodeDaemonVersion ?? null,
      walletDaemonVersion: cu.walletDaemonVersion ?? null,
      currentBlockHeight: effectiveHeight,
    });
    const installedCompat = evaluateCoreVersionCompatibility(
      skew.effectiveLowestVersion || cu.installedVersion
    );
    const latestCompat = evaluateCoreVersionCompatibility(cu.latestVersion);
    if (
      installedCompat.status === 'unsupported_newer_core' ||
      installedCompat.status === 'prerelease_blocked'
    ) {
      cu.coreCompatibility = installedCompat;
    } else if (
      cu.status === 'unsupported_newer_core' &&
      (cu.coreCompatibility?.status === 'unsupported_newer_core' ||
        cu.coreCompatibility?.status === 'prerelease_blocked')
    ) {
      // Preserve explicit prerelease_blocked or unsupported_newer_core verdict from GitHub check
    } else if (
      (compareSemver(cu.latestVersion, cu.installedVersion) > 0 ||
        latestCompat.status === 'prerelease_blocked') &&
      (latestCompat.status === 'unsupported_newer_core' ||
        latestCompat.status === 'prerelease_blocked')
    ) {
      cu.coreCompatibility = latestCompat;
    } else {
      cu.coreCompatibility = installedCompat;
    }
  }

  private recomputeOverallState(): void {
    this.refreshV150ReadinessAndSkew();
    const cu = this.state.coreUpdater;
    const nodeOffline =
      this.state.nodeRpc.status === 'offline_port_free' ||
      this.state.nodeRpc.status === 'not_running' ||
      this.state.nodeRpc.daemonReachable === false;
    const walletOffline =
      this.state.walletRpc.status === 'offline_port_free' ||
      this.state.walletRpc.status === 'not_running' ||
      this.state.walletRpc.daemonReachable === false;

    if (cu.status === 'downloading_verifying' || cu.status === 'checking') {
      this.state.overallState = 'updating';
    } else if (
      cu.status === 'mandatory_hard_fork' ||
      cu.status === 'unsupported_newer_core' ||
      cu.coreCompatibility.status === 'unsupported_newer_core' ||
      cu.coreCompatibility.status === 'prerelease_blocked' ||
      cu.daemonVersionSkewDetected === true ||
      this.state.indexer.status === 'failover_local_rpc' ||
      this.state.nodeRpc.status === 'recovering' ||
      this.state.walletRpc.status === 'recovering'
    ) {
      this.state.overallState = 'attention';
    } else if (nodeOffline || walletOffline) {
      this.state.overallState = 'offline';
    } else {
      this.state.overallState = 'synced';
    }
  }

  private readCandidateAuthHeaders(fileName: 'node-rpc-cookie' | 'wallet-rpc-cookie'): string[] {
    const headers: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (hdr: string) => {
      if (!seen.has(hdr)) {
        seen.add(hdr);
        headers.push(hdr);
      }
    };
    const candidateDirs = this.getCookieSearchDirs();
    const candidateNames =
      fileName === 'node-rpc-cookie'
        ? ['node-rpc-cookie', '.cookie']
        : ['wallet-rpc-cookie', 'wallet.cookie', '.wallet-cookie'];
    for (const dir of candidateDirs) {
      for (const candidateFile of candidateNames) {
        try {
          const target = path.resolve(dir, candidateFile);
          if (!isPathInside(target, dir)) continue;
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            const content = fs.readFileSync(target, 'utf8').trim();
            if (content.length > 0) {
              pushUnique(`Basic ${Buffer.from(content, 'utf8').toString('base64')}`);
            }
          }
        } catch {
          // continue
        }
      }
    }
    const envCreds = resolveEnvRpcUserPass(fileName === 'node-rpc-cookie' ? 'node' : 'wallet');
    if (envCreds) {
      pushUnique(
        `Basic ${Buffer.from(`${envCreds.user}:${envCreds.pass}`, 'utf8').toString('base64')}`
      );
    }
    return headers;
  }

  public async detectAndSyncDiskCoreVersion(): Promise<string | null> {
    if (this.disposed) return null;
    const nodeBinName = process.platform === 'win32' ? 'node-daemon.exe' : 'node-daemon';
    const walletBinName =
      process.platform === 'win32' ? 'wallet-rpc-daemon.exe' : 'wallet-rpc-daemon';
    const dataRoot = path.resolve(this.managedBaseDir, '..');
    const binRoot = path.resolve(dataRoot, 'bin');

    // Strictly probe ONLY absolute binaries inside %LOCALAPPDATA%\ML-PoolOps\bin\ (no unqualified PATH fallback)
    const nodeCandidates = resolveSafeManagedBinaryCandidates(binRoot, nodeBinName);
    const walletCandidates = resolveSafeManagedBinaryCandidates(binRoot, walletBinName);

    let detectedNodeVer: string | null = null;
    for (const exePath of nodeCandidates) {
      if (!verifyConfinedManagedBinaryPath(exePath, binRoot, nodeBinName)) continue;
      const ver = await execVersionProbe(exePath, binRoot, nodeBinName);
      if (ver) {
        detectedNodeVer = ver;
        break;
      }
    }

    let detectedWalletVer: string | null = null;
    for (const exePath of walletCandidates) {
      if (!verifyConfinedManagedBinaryPath(exePath, binRoot, walletBinName)) continue;
      const ver = await execVersionProbe(exePath, binRoot, walletBinName);
      if (ver) {
        detectedWalletVer = ver;
        break;
      }
    }

    if (detectedNodeVer || detectedWalletVer) {
      this.setDetectedDaemonVersions(detectedNodeVer, detectedWalletVer, {
        verifiedFromDisk: true,
      });
      const cu = this.state.coreUpdater;
      if (cu.daemonVersionSkewDetected && cu.daemonVersionSkewWarning) {
        this.log(
          'security',
          cu.daemonVersionSkewCritical
            ? 'CRITICAL: Mixed Mintlayer Core <1.5.0 / >=1.5.0 Daemons Detected'
            : 'Mintlayer Core Daemon Version Skew Detected',
          cu.daemonVersionSkewWarning,
          cu.daemonVersionSkewCritical ? 'critical' : 'warning'
        );
      }
      this.persistNonSecretConfig();
      return cu.installedVersion;
    }
    return null;
  }

  private startBackgroundLoops(): void {
    if (this.disposed) return;

    // Detect real on-disk node-daemon binary version first, then run discovery/indexer/release checks
    void this.detectAndSyncDiskCoreVersion()
      .catch(() => null)
      .finally(() => {
        if (!this.disposed) {
          void this.runFullRedetectAndSync(false).catch(() => {});
        }
      });

    // 1. Auto-discover local RPC ports/cookies + verify indexer health every 60 seconds
    this.discoveryTimer = setInterval(() => {
      if (this.disposed) return;
      void this.runLocalDiscoveryAndCookieSync(false).catch(() => {});
      void this.verifyIndexerEndpoints(false).catch(() => {});
    }, DISCOVERY_INTERVAL_MS);
    this.discoveryTimer.unref?.();

    // 2. Poll official Mintlayer Core GitHub Releases API every 6 hours when Release Monitor is enabled
    this.releaseTimer = setInterval(() => {
      if (this.disposed || !this.state.coreUpdater.releaseMonitorEnabled) return;
      void this.checkOfficialCoreReleases(false).catch(() => {});
    }, RELEASE_CHECK_INTERVAL_MS);
    this.releaseTimer.unref?.();

    // 3. Schedule ML-PoolOps GitHub Releases poll aligned to nextScheduledCheckAt (6h cadence without boot-skew collision)
    this.scheduleNextAppReleasePoll();
  }

  private scheduleNextAppReleasePoll(nowMs = Date.now()): void {
    if (this.appReleaseTimer !== null) {
      clearTimeout(this.appReleaseTimer);
      this.appReleaseTimer = null;
    }
    if (this.disposed) return;
    const nextIso = this.state.appUpdater.nextScheduledCheckAt;
    const targetMs = nextIso ? Date.parse(nextIso) : NaN;
    const rawDelay = Number.isFinite(targetMs)
      ? targetMs - nowMs + 250
      : RELEASE_CHECK_INTERVAL_MS;
    const delayMs = Math.max(1_000, Math.min(RELEASE_CHECK_INTERVAL_MS + 1_000, rawDelay));
    this.appReleaseTimer = setTimeout(() => {
      this.appReleaseTimer = null;
      if (this.disposed) return;
      void this.checkAppGitHubReleases(false, { scheduledTick: true })
        .catch(() => {})
        .finally(() => {
          this.scheduleNextAppReleasePoll();
        });
    }, delayMs);
    this.appReleaseTimer.unref?.();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.appReleaseCheckAbort !== null) {
      this.appReleaseCheckAbort.abort();
      this.appReleaseCheckAbort = null;
    }
    if (this.discoveryTimer !== null) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = null;
    }
    if (this.releaseTimer !== null) {
      clearInterval(this.releaseTimer);
      this.releaseTimer = null;
    }
    if (this.appReleaseTimer !== null) {
      clearTimeout(this.appReleaseTimer);
      this.appReleaseTimer = null;
    }
  }

  public getState(): ConfigSyncState {
    this.recomputeOverallState();
    return this.state;
  }

  /**
   * Mechanism 1: Dynamic Local Config & Cookie Auto-Discovery
   */
  public async runLocalDiscoveryAndCookieSync(userTriggered: boolean): Promise<void> {
    const nowIso = new Date().toISOString();
    const nodeEnvHasUserPass = Boolean(resolveEnvRpcUserPass('node'));
    const walletEnvHasUserPass = Boolean(resolveEnvRpcUserPass('wallet'));

    // Inspect real cookie files if present on disk
    const nodeCookie = this.inspectNativeCookieFile('node-rpc-cookie');
    const walletCookie = this.inspectNativeCookieFile('wallet-rpc-cookie');

    // Check loopback port conflicts (distinguishing active/busy Mintlayer daemons from verified foreign port conflicts)
    let nodePort = this.state.nodeRpc.port;
    let walletPort = this.state.walletRpc.port;

    let nodeDaemonActive = false;
    let nodeBusyTimeout = false;
    let nodePortConflict = false;
    let nodePortFree = await probePortAvailable(nodePort);
    if (!nodePortFree) {
      const probeState = await probeMintlayerJsonRpcPortStatus(nodePort);
      nodeDaemonActive = probeState === 'mintlayer';
      nodeBusyTimeout = probeState === 'timeout_or_transient';
      // Only reassign when a confirmed non-Mintlayer HTTP service responded on the port
      nodePortConflict = probeState === 'foreign';
    } else if (nodePort !== this.defaultNodePort) {
      // Self-heal stale reassigned ports (e.g. 3047 from an older conflict) back to default 3030
      // whenever the reassigned port is unused and the preferred default port is free or running Mintlayer.
      const defaultFree = await probePortAvailable(this.defaultNodePort);
      const defaultProbe = defaultFree
        ? 'free'
        : await probeMintlayerJsonRpcPortStatus(this.defaultNodePort);
      if (defaultFree || defaultProbe === 'mintlayer') {
        const oldPort = nodePort;
        nodePort = this.defaultNodePort;
        this.baselineNodePort = nodePort;
        this.state.nodeRpc.port = nodePort;
        this.state.nodeRpc.url = `http://127.0.0.1:${nodePort}`;
        nodePortFree = defaultFree;
        nodeDaemonActive = defaultProbe === 'mintlayer';
        this.log(
          'watchdog',
          `Restored Node RPC port ${oldPort} -> default 127.0.0.1:${nodePort}`,
          `Previous reassigned port ${oldPort} was idle and default port ${nodePort} is available.`,
          'info'
        );
      }
    }

    if (nodePortConflict) {
      const oldPort = nodePort;
      nodePort = await findOpenLoopbackPort(oldPort + 2, new Set([walletPort, 3000, 3001, 3031]));
      this.baselineNodePort = nodePort;
      this.state.nodeRpc.port = nodePort;
      this.state.nodeRpc.url = `http://127.0.0.1:${nodePort}`;
      this.state.nodeRpc.status = 'reassigned';
      this.state.nodeRpc.daemonReachable = false;
      this.state.nodeRpc.plainEnglishNote = `Port ${oldPort} was occupied by another service — automatically reassigned node-daemon to open local port 127.0.0.1:${nodePort} (launch node-daemon on the new port to connect).`;
      this.log(
        'watchdog',
        `Auto-reassigned busy Node RPC port ${oldPort} -> 127.0.0.1:${nodePort}`,
        'Detected non-Mintlayer port conflict during 60-second local config scan. Updated managed config store and avoided reserved HUD/Companion/P2P ports 3000, 3001, 3031.',
        'warning'
      );
    } else if (nodeDaemonActive) {
      this.state.nodeRpc.status = 'synced';
      this.state.nodeRpc.daemonReachable = true;
      this.state.nodeRpc.plainEnglishNote = nodeCookie.found
        ? `Connected to live Mintlayer node-daemon JSON-RPC on 127.0.0.1:${nodePort} (verified node-rpc-cookie).`
        : nodeEnvHasUserPass
          ? `Connected to live Mintlayer node-daemon JSON-RPC on 127.0.0.1:${nodePort} (.env credentials).`
          : `Connected to live Mintlayer node-daemon JSON-RPC on 127.0.0.1:${nodePort}.`;
    } else if (nodeBusyTimeout) {
      // Preserve existing port & avoid hijacking during heavy IBD or LMDB compaction
      this.state.nodeRpc.status = 'recovering';
      this.state.nodeRpc.plainEnglishNote = `Node RPC port 127.0.0.1:${nodePort} is busy (likely under IBD/LMDB load) — keeping configured port unchanged.`;
    } else {
      this.state.nodeRpc.status = 'offline_port_free';
      this.state.nodeRpc.daemonReachable = false;
      this.state.nodeRpc.plainEnglishNote = nodeCookie.found
        ? `Node RPC port 127.0.0.1:${nodePort} is free — node-daemon is currently offline (existing node-rpc-cookie file detected on disk).`
        : `Node RPC port 127.0.0.1:${nodePort} is free — node-daemon is not running yet (no daemon listening and no cookie file detected).`;
    }

    let walletDaemonActive = false;
    let walletBusyTimeout = false;
    let walletPortConflict = walletPort === nodePort;
    let walletPortFree = false;
    if (!walletPortConflict) {
      walletPortFree = await probePortAvailable(walletPort);
      if (!walletPortFree) {
        const probeState = await probeMintlayerJsonRpcPortStatus(walletPort);
        walletDaemonActive = probeState === 'mintlayer';
        walletBusyTimeout = probeState === 'timeout_or_transient';
        walletPortConflict = probeState === 'foreign';
      } else if (walletPort !== this.defaultWalletPort && this.defaultWalletPort !== nodePort) {
        const defaultWFree = await probePortAvailable(this.defaultWalletPort);
        const defaultWProbe = defaultWFree
          ? 'free'
          : await probeMintlayerJsonRpcPortStatus(this.defaultWalletPort);
        if (defaultWFree || defaultWProbe === 'mintlayer') {
          const oldWPort = walletPort;
          walletPort = this.defaultWalletPort;
          this.baselineWalletPort = walletPort;
          this.state.walletRpc.port = walletPort;
          this.state.walletRpc.url = `http://127.0.0.1:${walletPort}`;
          walletPortFree = defaultWFree;
          walletDaemonActive = defaultWProbe === 'mintlayer';
          this.log(
            'watchdog',
            `Restored Wallet RPC port ${oldWPort} -> default 127.0.0.1:${walletPort}`,
            `Previous reassigned port ${oldWPort} was idle and default port ${walletPort} is available.`,
            'info'
          );
        }
      }
    }

    if (walletPortConflict) {
      const oldWPort = walletPort;
      walletPort = await findOpenLoopbackPort(oldWPort + 2, new Set([nodePort, 3000, 3001, 3031]));
      this.baselineWalletPort = walletPort;
      this.state.walletRpc.port = walletPort;
      this.state.walletRpc.url = `http://127.0.0.1:${walletPort}`;
      this.state.walletRpc.status = 'reassigned';
      this.state.walletRpc.daemonReachable = false;
      this.state.walletRpc.plainEnglishNote = `Port ${oldWPort} was occupied by another service — automatically reassigned wallet-rpc-daemon to open local port 127.0.0.1:${walletPort} (launch wallet-rpc-daemon on the new port to connect).`;
      this.log(
        'watchdog',
        `Auto-reassigned busy Wallet RPC port ${oldWPort} -> 127.0.0.1:${walletPort}`,
        'Wallet RPC automatically rebound to an open local loopback port (excluding ports 3000, 3001 & 3031).',
        'warning'
      );
    } else if (walletDaemonActive) {
      this.state.walletRpc.status = 'synced';
      this.state.walletRpc.daemonReachable = true;
      this.state.walletRpc.plainEnglishNote = walletCookie.found
        ? `Connected to live Mintlayer wallet-rpc-daemon JSON-RPC on 127.0.0.1:${walletPort} (verified wallet-rpc-cookie).`
        : walletEnvHasUserPass
          ? `Connected to live Mintlayer wallet-rpc-daemon JSON-RPC on 127.0.0.1:${walletPort} (.env credentials).`
          : `Connected to live Mintlayer wallet-rpc-daemon JSON-RPC on 127.0.0.1:${walletPort}.`;
    } else if (walletBusyTimeout) {
      this.state.walletRpc.status = 'recovering';
      this.state.walletRpc.plainEnglishNote = `Wallet RPC port 127.0.0.1:${walletPort} is busy (likely syncing or unlocking) — keeping configured port unchanged.`;
    } else {
      this.state.walletRpc.status = 'offline_port_free';
      this.state.walletRpc.daemonReachable = false;
      this.state.walletRpc.plainEnglishNote = walletCookie.found
        ? `Wallet RPC port 127.0.0.1:${walletPort} is free — wallet-rpc-daemon is currently offline (existing wallet-rpc-cookie file detected on disk).`
        : `Wallet RPC port 127.0.0.1:${walletPort} is free — wallet-rpc-daemon is not running yet (no daemon listening and no cookie file detected).`;
    }

    this.state.nodeRpc.authSource = nodeCookie.found
      ? 'cookie_file'
      : nodeEnvHasUserPass
        ? 'env_fallback'
        : 'none';
    // Never fabricate cookieDetected=true when no real RPC cookie file exists on disk
    this.state.nodeRpc.cookieDetected = nodeCookie.found;
    this.state.nodeRpc.cookieFingerprint = nodeCookie.found ? nodeCookie.fingerprint : '';

    this.state.walletRpc.authSource = walletCookie.found
      ? 'cookie_file'
      : walletEnvHasUserPass
        ? 'env_fallback'
        : 'none';
    this.state.walletRpc.cookieDetected = walletCookie.found;
    this.state.walletRpc.cookieFingerprint = walletCookie.found ? walletCookie.fingerprint : '';

    // Keep local node fallback URL in sync inside the indexer failover registry
    const localCandidate = this.state.indexer.registry.find((r) => r.kind === 'local_node_rpc');
    if (localCandidate) {
      localCandidate.url = this.state.nodeRpc.url;
      localCandidate.lastCheckedAt = nowIso;
    }

    this.state.lastAutoDiscoveryAt = nowIso;
    this.persistNonSecretConfig();
    this.recomputeOverallState();
    this.onSync();

    if (userTriggered) {
      this.log(
        'watchdog',
        'Completed manual Re-Detect & Sync for local Mintlayer RPC ports and cookies',
        `Node RPC: ${this.state.nodeRpc.url} (${this.state.nodeRpc.authSource}) · Wallet RPC: ${this.state.walletRpc.url} (${this.state.walletRpc.authSource}).`,
        'success'
      );
    }
  }

  /**
   * Mechanism 2: Live Indexer & API Endpoint Health + Version Verification
   */
  public async verifyIndexerEndpoints(userTriggered: boolean): Promise<void> {
    if (this.disposed) return;
    if (process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1') {
      return;
    }
    if (this.verifyIndexerInFlight !== null) {
      if (!userTriggered) {
        return this.verifyIndexerInFlight;
      }
      await this.verifyIndexerInFlight.catch(() => undefined);
      if (this.disposed) return;
    }
    const run = this.verifyIndexerEndpointsInternal(userTriggered);
    this.verifyIndexerInFlight = run;
    try {
      await run;
    } finally {
      if (this.verifyIndexerInFlight === run) {
        this.verifyIndexerInFlight = null;
      }
    }
  }

  private async verifyIndexerEndpointsInternal(userTriggered: boolean): Promise<void> {
    if (this.disposed) return;
    const nowIso = new Date().toISOString();
    const previousUrl = this.state.indexer.activeUrl;
    const previousApiVersion = this.state.indexer.activeApiVersion;
    const previousStatus = this.state.indexer.status;
    const localCandidate = this.state.indexer.registry.find((r) => r.kind === 'local_node_rpc');
    const previousWasLocalFallback =
      previousStatus === 'failover_local_rpc' ||
      previousApiVersion === 'local-rpc-fallback' ||
      (localCandidate !== undefined && previousUrl === localCandidate.url);

    this.state.indexer.status = 'probing';

    let foundHealthyOfficial = false;
    let latestOfficialFailureReason: string | null = null;

    for (const candidate of this.state.indexer.registry) {
      if (candidate.kind === 'local_node_rpc') continue;

      // Strict SSRF host allowlist verification
      let parsed: URL;
      try {
        parsed = new URL(candidate.url);
      } catch {
        candidate.status = 'unreachable';
        latestOfficialFailureReason = 'Public indexer URL invalid';
        continue;
      }
      if (parsed.protocol !== 'https:' || !ALLOWED_INDEXER_HOSTS.has(parsed.hostname)) {
        candidate.status = 'unreachable';
        latestOfficialFailureReason = 'Public indexer host blocked by SSRF allowlist';
        continue;
      }

      const maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (this.disposed) return;
        const startMs = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), INDEXER_PROBE_TIMEOUT_MS);
        timer.unref?.();
        let shouldRetry = false;
        try {
          const { response: res } = await fetchWithRetry429(
            `${candidate.url}/chain/tip`,
            {
              signal: controller.signal,
              headers: { Accept: 'application/json' },
              redirect: 'error',
            },
            { maxRetries: 1, baseDelayMs: 250, maxDelayMs: 1200 }
          );

          candidate.httpStatus = res.status;
          candidate.latencyMs = Date.now() - startMs;
          candidate.lastCheckedAt = nowIso;

          if (res.ok) {
            const json = (await res.json()) as {
              block_height?: number;
              block_timestamp?: number | { timestamp?: number };
              timestamp?: number | { timestamp?: number };
            };
            const schemaOk = typeof json.block_height === 'number' && json.block_height > 0;
            candidate.schemaCompatible = schemaOk;

            if (schemaOk && !foundHealthyOfficial) {
              foundHealthyOfficial = true;
              this.hasVerifiedOfficialIndexerOnce = true;
              this.consecutiveOfficialIndexerFailures = 0;
              this.lastOfficialIndexerFailureReason = null;
              candidate.status = 'active';
              this.state.indexer.activeUrl = candidate.url;
              this.state.indexer.activeApiVersion = candidate.apiVersion;
              this.state.indexer.status = 'healthy';
              this.state.indexer.httpStatus = res.status;
              this.state.indexer.schemaCompatible = true;
              if (typeof json.block_height === 'number' && json.block_height > 0) {
                const prevTip = this.state.indexer.liveChainHeight ?? 0;
                this.state.indexer.liveChainHeight = Math.max(prevTip, Math.round(json.block_height));
              }

              const rawTs = json.block_timestamp ?? json.timestamp;
              const tsSec =
                typeof rawTs === 'number'
                  ? rawTs
                  : rawTs && typeof rawTs === 'object' && typeof rawTs.timestamp === 'number'
                    ? rawTs.timestamp
                    : null;
              const ageSeconds =
                tsSec !== null && Number.isFinite(tsSec)
                  ? Math.max(0, Math.round(Date.now() / 1000 - tsSec))
                  : null;
              this.state.indexer.tipFreshnessNote =
                ageSeconds !== null
                  ? `Live chain tip #${json.block_height?.toLocaleString()} verified (${Math.round(ageSeconds / 60)}m ago · ${candidate.latencyMs}ms).`
                  : `Live chain tip #${json.block_height?.toLocaleString()} verified (HTTP 200 · schema compatible · ${candidate.latencyMs}ms).`;

              if (previousUrl !== candidate.url) {
                if (previousWasLocalFallback) {
                  if (
                    this.lastHealthyOfficialIndexerUrl &&
                    this.lastHealthyOfficialIndexerUrl !== candidate.url
                  ) {
                    this.log(
                      'watchdog',
                      `Automatically switched Indexer API endpoint to ${candidate.apiVersion}`,
                      `Detected API path update and switched active indexer from ${this.lastHealthyOfficialIndexerUrl} to ${candidate.url} without manual .env edits.`,
                      'info'
                    );
                  } else {
                    this.log(
                      'watchdog',
                      `Public Indexer API (${candidate.apiVersion}) recovered`,
                      `Official indexer ${candidate.url} is reachable again; switched back from local node-daemon RPC failover (${previousUrl}).`,
                      'info'
                    );
                  }
                } else {
                  this.log(
                    'watchdog',
                    `Automatically switched Indexer API endpoint to ${candidate.apiVersion}`,
                    `Detected API path update and switched active indexer from ${previousUrl} to ${candidate.url} without manual .env edits.`,
                    'info'
                  );
                }
              }
              this.lastHealthyOfficialIndexerUrl = candidate.url;
              break;
            } else {
              candidate.status = schemaOk ? 'standby' : 'degraded';
              if (!schemaOk) {
                latestOfficialFailureReason = describeIndexerProbeFailure(
                  null,
                  res.status,
                  true,
                  INDEXER_PROBE_TIMEOUT_MS
                );
                shouldRetry = attempt < maxAttempts;
              } else {
                break;
              }
            }
          } else {
            await res.body?.cancel().catch(() => undefined);
            candidate.status = 'degraded';
            candidate.schemaCompatible = false;
            latestOfficialFailureReason = describeIndexerProbeFailure(
              null,
              res.status,
              false,
              INDEXER_PROBE_TIMEOUT_MS
            );
            shouldRetry = attempt < maxAttempts && res.status >= 500 && res.status <= 599;
          }
        } catch (err) {
          candidate.status = 'unreachable';
          candidate.httpStatus = null;
          candidate.latencyMs = null;
          candidate.schemaCompatible = false;
          candidate.lastCheckedAt = nowIso;
          latestOfficialFailureReason = describeIndexerProbeFailure(
            err,
            null,
            false,
            INDEXER_PROBE_TIMEOUT_MS
          );
          shouldRetry = attempt < maxAttempts;
        } finally {
          clearTimeout(timer);
        }

        if (shouldRetry && !this.disposed) {
          await new Promise<void>((resolve) => {
            const retryTimer = setTimeout(resolve, INDEXER_IN_TICK_RETRY_DELAY_MS);
            retryTimer.unref?.();
          });
        } else {
          break;
        }
      }
    }

    if (!foundHealthyOfficial && localCandidate) {
      this.consecutiveOfficialIndexerFailures += 1;
      const officialV2Status = this.state.indexer.registry.find(
        (r) => r.id === 'official-v2'
      )?.httpStatus ?? null;
      const publicReason =
        latestOfficialFailureReason ||
        describeIndexerProbeFailure(null, officialV2Status, false, INDEXER_PROBE_TIMEOUT_MS);
      this.lastOfficialIndexerFailureReason = publicReason;

      const absorbTransientBlip =
        !userTriggered &&
        this.hasVerifiedOfficialIndexerOnce &&
        !previousWasLocalFallback &&
        this.consecutiveOfficialIndexerFailures < INDEXER_FAILOVER_HYSTERESIS_THRESHOLD;

      if (absorbTransientBlip) {
        // Hold the active official endpoint through brief background blips (prevents local-RPC flapping & log spam)
        this.state.indexer.activeUrl = previousUrl;
        this.state.indexer.activeApiVersion = previousApiVersion;
        this.state.indexer.status = 'healthy';
        this.state.indexer.tipFreshnessNote =
          `Transient public API v2 probe miss (${this.consecutiveOfficialIndexerFailures}/${INDEXER_FAILOVER_HYSTERESIS_THRESHOLD}: ${publicReason}) — retrying next cycle before failing over to local node-daemon RPC.`;
        localCandidate.status = 'standby';
      } else {
        localCandidate.lastCheckedAt = nowIso;
        this.state.indexer.activeUrl = localCandidate.url;
        this.state.indexer.activeApiVersion = 'local-rpc-fallback';
        this.state.indexer.status = 'failover_local_rpc';

        const candidateAuthHeaders = this.readCandidateAuthHeaders('node-rpc-cookie');
        const authAttempts: Array<string | null> =
          candidateAuthHeaders.length > 0 ? candidateAuthHeaders : [null];
        let localProbe = await probeLocalNodeChainstateInfo(
          this.state.nodeRpc.port,
          authAttempts[0]
        );
        for (let i = 1; i < authAttempts.length && !localProbe.reachable; i += 1) {
          if (localProbe.httpStatus !== 401 && localProbe.httpStatus !== 403) break;
          localProbe = await probeLocalNodeChainstateInfo(this.state.nodeRpc.port, authAttempts[i]);
        }
        localCandidate.status = localProbe.reachable ? 'active' : 'unreachable';
        localCandidate.httpStatus = localProbe.httpStatus;
        localCandidate.latencyMs = localProbe.latencyMs;
        localCandidate.schemaCompatible = localProbe.reachable;
        this.state.indexer.httpStatus = localProbe.httpStatus;
        this.state.indexer.schemaCompatible = localProbe.reachable;
        // Never overwrite the Mainnet network tip with a local node still in IBD (or unknown IBD),
        // and never regress below a previously confirmed higher network tip.
        if (localProbe.height !== null && localProbe.isInitialBlockDownload === false) {
          const prevTip = this.state.indexer.liveChainHeight ?? 0;
          if (localProbe.height > prevTip) {
            this.state.indexer.liveChainHeight = localProbe.height;
          }
        }
        const localIbdSuffix = localProbe.isInitialBlockDownload === true ? ', IBD syncing' : '';
        this.state.indexer.tipFreshnessNote = localProbe.reachable
          ? `${publicReason} — verified local shared node-daemon RPC (${localCandidate.url}, chainstate_info OK${localProbe.height ? ` · #${localProbe.height.toLocaleString()}${localIbdSuffix}` : ''}).`
          : `${publicReason} AND local node-daemon RPC (${localCandidate.url}) did not respond to chainstate_info (HTTP ${localProbe.httpStatus ?? 'offline'}). Start node-daemon to restore live chain telemetry.`;

        if (userTriggered || (this.hasVerifiedOfficialIndexerOnce && !previousWasLocalFallback)) {
          const localHealthy = localCandidate.status === 'active';
          this.log(
            'watchdog',
            localHealthy
              ? 'Indexer API failover activated -> local shared node-daemon RPC'
              : 'Indexer API unreachable and local node-daemon RPC offline',
            this.state.indexer.tipFreshnessNote,
            localHealthy ? 'info' : 'warning'
          );
        }
      }
    } else if (localCandidate) {
      localCandidate.status = 'standby';
    }

    this.state.indexer.lastCheckedAt = nowIso;
    this.persistNonSecretConfig();
    this.recomputeOverallState();
    this.onSync();
  }

  /**
   * Applies evaluated GitHub Release metadata for `mintlayer/mintlayer-core` against
   * ML-PoolOps's audited compatibility range (>=v1.5.0 <=v1.5.2). Exposed for unit verification.
   */
  public applyEvaluatedCoreRelease(
    release: {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      prerelease?: boolean;
      assets?: Array<{ name?: string; digest?: string }>;
    },
    opts: { userTriggered?: boolean; source?: 'github_live' | 'official_cache' } = {}
  ): void {
    const nowIso = new Date().toISOString();
    const nextCheckIso = new Date(Date.now() + RELEASE_CHECK_INTERVAL_MS).toISOString();
    const latestTag = (release.tag_name || this.state.coreUpdater.installedVersion).trim();
    const matchedZip = selectWindowsReleaseZipAsset(release.assets);
    const winAsset = matchedZip?.name || formatOfficialWindowsZipAssetName(latestTag);
    const shaResolution = resolveExpectedAssetSha256({
      releaseBody: release.body,
      assetName: winAsset,
      assetDigest: matchedZip?.digest,
    });
    if (shaResolution.mismatch) {
      this.log(
        'security',
        `SHA-256 metadata mismatch on GitHub release ${latestTag}`,
        `Release body checksum and GitHub API assets[].digest disagreed for ${winAsset}; rejected expected hash (fail-closed).`,
        'critical'
      );
    }

    this.state.coreUpdater.latestVersion = latestTag;
    this.state.coreUpdater.releaseUrl = sanitizeAllowedGitHubReleaseUrl(
      release.html_url,
      'mintlayer/mintlayer-core'
    );
    this.state.coreUpdater.releasePublishedAt = release.published_at || null;
    this.state.coreUpdater.expectedAssetName = winAsset;
    this.state.coreUpdater.expectedSha256FromRelease = shaResolution.sha256;
    // Never mark sha256Verified=true solely from reading a release body; real verification hashes downloaded disk files
    this.state.coreUpdater.sha256Verified = false;
    this.state.coreUpdater.source = opts.source ?? 'github_live';
    this.state.coreUpdater.lastCheckedAt = nowIso;
    this.state.coreUpdater.nextScheduledCheckAt = nextCheckIso;

    let latestCompat = evaluateCoreVersionCompatibility(latestTag);
    if (release.prerelease === true && latestCompat.status !== 'prerelease_blocked') {
      latestCompat = {
        ...latestCompat,
        status: 'prerelease_blocked',
        headline: `Pre-release Mintlayer Core ${latestTag} Blocked`,
        detail: `Mintlayer Core ${latestTag} is flagged as a GitHub pre-release and is blocked from 1-click Core updates. Check ${APP_GITHUB_RELEASES_URL} before testing pre-release Core builds.`,
        requiresPoolOpsUpdate: true,
      };
    }

    const cmp = compareSemver(latestTag, this.state.coreUpdater.installedVersion);
    const isBlockedOutOfRange =
      latestCompat.status === 'unsupported_newer_core' ||
      latestCompat.status === 'prerelease_blocked';

    this.lastEvaluatedRemoteRelease = {
      tagName: latestTag,
      name: release.name || '',
      body: release.body || '',
      prerelease: release.prerelease === true,
      expectedAssetName: winAsset,
      isBlockedOutOfRange,
      compat: latestCompat,
    };

    if (isBlockedOutOfRange) {
      const parsed = classifyReleaseNotes(
        latestTag,
        release.name || '',
        release.body || '',
        this.state.coreUpdater.installedVersion
      );
      this.state.coreUpdater.status = 'unsupported_newer_core';
      this.state.coreUpdater.updateClassification = 'unsupported_minor_or_major';
      this.state.coreUpdater.coreCompatibility = latestCompat;
      this.state.coreUpdater.forkBlockHeight = parsed.forkBlockHeight;
      this.state.coreUpdater.windowsNotificationSent = true;
      this.state.coreUpdater.releaseSummary =
        parsed.forkBlockHeight !== null
          ? `${latestCompat.detail} (Release notes reference block #${parsed.forkBlockHeight.toLocaleString()}.)`
          : latestCompat.detail;
      this.log(
        'security',
        `Unaudited Mintlayer Core Release Blocked (${latestTag}) — Update ML-PoolOps First`,
        `${this.state.coreUpdater.releaseSummary} 1-click Core updates are pinned to <= ${MAX_AUDITED_CORE_VERSION} until an updated ML-PoolOps release audits and approves ${latestTag}.`,
        'warning'
      );
    } else if (cmp > 0) {
      const parsed = classifyReleaseNotes(
        latestTag,
        release.name || '',
        release.body || '',
        this.state.coreUpdater.installedVersion
      );
      this.state.coreUpdater.updateClassification = parsed.classification;
      this.state.coreUpdater.forkBlockHeight = parsed.forkBlockHeight;
      this.state.coreUpdater.releaseSummary = parsed.summary;
      this.state.coreUpdater.coreCompatibility = latestCompat;

      if (parsed.classification === 'mandatory_hard_fork') {
        this.state.coreUpdater.status = 'mandatory_hard_fork';
        this.state.coreUpdater.windowsNotificationSent = true;
        this.log(
          'security',
          `Mandatory Hard-Fork Update Detected: Mintlayer Core ${latestTag}`,
          `${parsed.summary} Check ${APP_GITHUB_RELEASES_URL} for compatibility guidance, then upgrade node-daemon.exe and wallet-rpc-daemon.exe together using verified binaries.`,
          'critical'
        );
      } else {
        // Never auto-run a simulated in-memory upgrade on live release detection
        this.state.coreUpdater.status = 'routine_available';
        this.log(
          'lifecycle',
          `Compatible Mintlayer Core patch available (${this.state.coreUpdater.installedVersion} -> ${latestTag})`,
          `${parsed.summary} Within tested range ${SUPPORTED_CORE_RANGE_LABEL}; apply via in-app 1-click Core update or the official SHA-256 verified Windows release archive.`,
          'info'
        );
      }
    } else {
      const installedCompat = evaluateCoreVersionCompatibility(
        this.state.coreUpdater.installedVersion
      );
      if (
        installedCompat.status === 'unsupported_newer_core' ||
        installedCompat.status === 'prerelease_blocked'
      ) {
        this.state.coreUpdater.status = 'unsupported_newer_core';
        this.state.coreUpdater.updateClassification = 'unsupported_minor_or_major';
        this.state.coreUpdater.coreCompatibility = installedCompat;
        this.state.coreUpdater.releaseSummary = installedCompat.detail;
      } else {
        this.state.coreUpdater.status = 'up_to_date';
        this.state.coreUpdater.updateClassification = 'none';
        this.state.coreUpdater.forkBlockHeight = null;
        this.state.coreUpdater.coreCompatibility = installedCompat;
        this.state.coreUpdater.releaseSummary = this.installedVersionVerifiedFromDisk
          ? `Detected on-disk Mintlayer Core ${this.state.coreUpdater.installedVersion} matches latest official release (${latestTag}) within tested range ${SUPPORTED_CORE_RANGE_LABEL}.`
          : `Tracked Mintlayer Core baseline ${this.state.coreUpdater.installedVersion} matches latest official release (${latestTag}) within ${SUPPORTED_CORE_RANGE_LABEL} (local on-disk binaries not detected yet).`;
        if (opts.userTriggered) {
          this.log(
            'lifecycle',
            `Mintlayer Core is up to date (${this.state.coreUpdater.installedVersion})`,
            `Verified against official GitHub Releases API (${latestTag}; tested range ${SUPPORTED_CORE_RANGE_LABEL}).`,
            'success'
          );
        }
      }
    }

    this.persistNonSecretConfig();
    this.recomputeOverallState();
    this.onSync();
  }

  /**
   * Mechanism 3: Official Mintlayer Core Release Monitor & 1-Click Core Updater Compatibility Gate
   */
  public async checkOfficialCoreReleases(
    userTriggered: boolean,
    opts: { fetchImpl?: typeof fetch } = {}
  ): Promise<void> {
    if (this.disposed) return;
    if (!opts.fetchImpl && process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1') {
      return;
    }
    if (!opts.fetchImpl && this.coreReleaseCheckInFlight) {
      return this.coreReleaseCheckInFlight;
    }

    const runCheck = async (): Promise<void> => {
      const nowIso = new Date().toISOString();
      const nextCheckIso = new Date(Date.now() + RELEASE_CHECK_INTERVAL_MS).toISOString();
      const previousStatus = this.state.coreUpdater.status;
      this.state.coreUpdater.status = 'checking';
      this.recomputeOverallState();
      this.onSync();

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await performExternalFetch(
          OFFICIAL_GITHUB_RELEASE_URL,
          {
            signal: controller.signal,
            redirect: 'error',
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': 'ML-PoolOps-Orchestrator',
            },
          },
          'release',
          opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : undefined
        );

        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`GitHub Releases HTTP ${res.status}`);
        }

        const release = (await res.json()) as {
          tag_name?: string;
          name?: string;
          body?: string;
          html_url?: string;
          published_at?: string;
          prerelease?: boolean;
          assets?: Array<{ name?: string; digest?: string }>;
        };

        this.applyEvaluatedCoreRelease(release, {
          userTriggered,
          source: 'github_live',
        });
        return;
      } catch {
        // Restore prior status conservatively, then reconcile against current installedVersion so an
        // unreachable/rate-limited GitHub poll can never resurrect stale update flags after an upgrade.
        this.state.coreUpdater.status =
          this.state.coreUpdater.updateClassification === 'unsupported_minor_or_major' ||
          previousStatus === 'unsupported_newer_core'
            ? 'unsupported_newer_core'
            : this.state.coreUpdater.updateClassification === 'mandatory_hard_fork'
              ? 'mandatory_hard_fork'
              : previousStatus === 'routine_available'
                ? 'routine_available'
                : 'up_to_date';
        this.reconcileCoreUpdaterAfterInstalledVersionChange();
        this.state.coreUpdater.source = 'official_cache';
        this.state.coreUpdater.lastCheckedAt = nowIso;
        this.state.coreUpdater.nextScheduledCheckAt = nextCheckIso;
        if (userTriggered) {
          this.log(
            'lifecycle',
            `Release check completed (${this.state.coreUpdater.installedVersion} tracked)`,
            'GitHub Releases API temporarily unreachable or rate-limited; retaining last verified release metadata.',
            'info'
          );
        }
      } finally {
        clearTimeout(timer);
      }

      this.persistNonSecretConfig();
      this.recomputeOverallState();
      this.onSync();
    };

    if (opts.fetchImpl) {
      await runCheck();
      return;
    }

    const promise = runCheck().finally(() => {
      if (this.coreReleaseCheckInFlight === promise) {
        this.coreReleaseCheckInFlight = null;
      }
    });
    this.coreReleaseCheckInFlight = promise;
    return promise;
  }

  public hydrateReleaseMonitorEnabled(enabled: boolean): void {
    this.state.coreUpdater.releaseMonitorEnabled = enabled;
    this.recomputeOverallState();
  }

  public setReleaseMonitorEnabled(enabled: boolean): void {
    this.state.coreUpdater.releaseMonitorEnabled = enabled;
    this.persistNonSecretConfig();
    this.log(
      'lifecycle',
      `Release Monitor & 1-Click Core Updater alerting turned ${enabled ? 'ON' : 'OFF'}`,
      enabled
        ? `Audited ${SUPPORTED_CORE_RANGE_LABEL} Core releases will be monitored and highlighted for SHA-256 verified 1-click Core updates. Any Core release newer than ${MAX_AUDITED_CORE_VERSION} remains blocked until a new ML-PoolOps release audits and approves it.`
        : 'Background Mintlayer Core release monitor polling paused. Manual release checks and audited-ceiling safety gates remain active.',
      'info'
    );
    this.recomputeOverallState();
    this.onSync();
  }

  public syncExternalInstalledVersion(
    version: string,
    opts?: { verifiedFromDisk?: boolean }
  ): void {
    if (!/^v\d+\.\d+\.\d+/.test(version)) return;
    const verifiedFromDisk = opts?.verifiedFromDisk === true;
    this.state.coreUpdater.installedVersion = version;
    this.state.coreUpdater.latestVersion = version;
    this.state.coreUpdater.status = 'up_to_date';
    this.state.coreUpdater.updateClassification = 'none';
    this.state.coreUpdater.forkBlockHeight = null;
    this.state.coreUpdater.sha256Verified = verifiedFromDisk;
    this.state.coreUpdater.windowsNotificationSent = false;
    this.state.coreUpdater.expectedAssetName = formatOfficialWindowsZipAssetName(version);
    this.state.coreUpdater.nodeDaemonVersion = version;
    this.state.coreUpdater.walletDaemonVersion = version;
    this.state.coreUpdater.releaseSummary = verifiedFromDisk
      ? `Active Mintlayer Core ${version} detected in managed Windows bin folder.`
      : `Mintlayer Core ${version} reported via RPC (binary not verified from managed Windows bin folder).`;
    if (verifiedFromDisk) {
      this.installedVersionVerifiedFromDisk = true;
      this.state.coreUpdater.installedVersionVerifiedFromDisk = true;
      this.persistNonSecretConfig();
    }
    this.recomputeOverallState();
    this.onSync();
  }

  /**
   * Evaluates a GitHub Release payload from `TheFlyingHotDog/ml-poolops/releases/latest`
   * (read-only notification only; never auto-downloads or executes unsigned installers).
   * Cross-verifies SHA-256 across SHA256SUMS.txt, release body, and GitHub API assets[].digest,
   * failing closed if any sources disagree. Exposed publicly for deterministic unit verification.
   */
  public applyEvaluatedAppRelease(
    release: {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      draft?: boolean;
      prerelease?: boolean;
      assets?: Array<{ name?: string; browser_download_url?: string; digest?: string | null }>;
    },
    opts: {
      userTriggered?: boolean;
      checksumText?: string | null;
      source?: 'github_live' | 'official_cache';
      nowMs?: number;
      internalSeq?: number;
    } = {}
  ): void {
    if (opts.internalSeq === undefined) {
      this.appReleaseCheckSeq += 1;
    } else if (opts.internalSeq !== this.appReleaseCheckSeq) {
      return;
    }
    const nowMs = opts.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextCheckIso = new Date(nowMs + RELEASE_CHECK_INTERVAL_MS).toISOString();
    const au = this.state.appUpdater;

    au.lastCheckedAt = nowIso;
    au.nextScheduledCheckAt = nextCheckIso;

    const rawTag = String(release?.tag_name || '').trim();
    if (
      release?.draft === true ||
      release?.prerelease === true ||
      !parseStrictStableAppSemver(rawTag)
    ) {
      au.status = au.updateAvailable ? 'update_available' : 'up_to_date';
      this.persistNonSecretConfig();
      this.scheduleNextAppReleasePoll(nowMs);
      this.onSync();
      return;
    }

    au.source = opts.source ?? 'github_live';

    const latestTag = normalizeAppVersionTag(rawTag);
    const safeReleaseUrl = sanitizeAppReleaseUrl(release.html_url, rawTag);
    const { installerAsset, checksumAsset } = selectPoolOpsReleaseAssets(release.assets);
    const fallbackInstallerName = `ML-PoolOps-Setup-${latestTag.replace(/^v/i, '')}-x64.exe`;
    const cleanInstallerAssetName = sanitizeReleaseAssetBasename(installerAsset?.name);
    const installerName = cleanInstallerAssetName || fallbackInstallerName;
    const checksumName = isAllowedChecksumAssetFilename(checksumAsset?.name)
      ? sanitizeReleaseAssetBasename(checksumAsset?.name)
      : null;
    const checksumAssetUrl = sanitizeAppChecksumAssetUrl(
      checksumAsset?.browser_download_url,
      rawTag
    );
    const verifyCmd = buildPowerShellGetFileHashCommand(installerName);

    const isNewer = isRemoteAppVersionNewer(latestTag, au.installedVersion);

    if (isNewer) {
      const sumsMatches = opts.checksumText
        ? parseExpectedSha256MatchesFromReleaseText(opts.checksumText, installerName)
        : [];
      const bodyMatches = parseExpectedSha256MatchesFromReleaseText(release.body, installerName);
      const digestSha =
        cleanInstallerAssetName !== null && cleanInstallerAssetName === installerName
          ? parseGitHubAssetSha256Digest(installerAsset?.digest)
          : null;

      const allDistinctHashes = new Set<string>([
        ...sumsMatches,
        ...bodyMatches,
        ...(digestSha ? [digestSha] : []),
      ]);
      const hasConflict =
        sumsMatches.length > 1 || bodyMatches.length > 1 || allDistinctHashes.size > 1;

      const sumsSha = sumsMatches.length === 1 ? sumsMatches[0] : null;
      const bodySha = bodyMatches.length === 1 ? bodyMatches[0] : null;

      let expectedSha: string | null = null;
      let checksumSource: AppReleaseChecksumSource = 'none';
      if (hasConflict) {
        expectedSha = null;
        checksumSource = 'mismatch_rejected';
        this.log(
          'security',
          `SHA-256 checksum mismatch on ML-PoolOps release ${latestTag}`,
          `SHA256SUMS.txt, release notes, and/or GitHub API assets[].digest disagreed for ${installerName}; rejected expected SHA-256 fail-closed. Verify ${safeReleaseUrl} manually before installing.`,
          'critical'
        );
      } else if (sumsSha && digestSha) {
        expectedSha = sumsSha;
        checksumSource = 'sha256sums_and_digest';
      } else if (sumsSha) {
        expectedSha = sumsSha;
        checksumSource = 'sha256sums';
      } else if (bodySha && digestSha) {
        expectedSha = bodySha;
        checksumSource = 'body_and_digest';
      } else if (bodySha) {
        expectedSha = bodySha;
        checksumSource = 'body';
      } else if (digestSha) {
        expectedSha = digestSha;
        checksumSource = 'digest';
      }

      const cleanReleaseName = String(release.name || '')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);

      au.latestVersion = latestTag;
      au.updateAvailable = true;
      au.status = 'update_available';
      au.releaseName = cleanReleaseName || `ML-PoolOps ${latestTag}`;
      au.releaseUrl = safeReleaseUrl;
      au.releasePublishedAt =
        typeof release.published_at === 'string' && !Number.isNaN(Date.parse(release.published_at))
          ? release.published_at
          : null;
      au.releaseSummary = extractAppReleaseSummary(release.body, release.name, latestTag);
      au.installerAssetName = installerName;
      au.checksumAssetName = checksumName;
      au.checksumAssetUrl = checksumAssetUrl;
      au.expectedInstallerSha256 = expectedSha;
      au.checksumSource = checksumSource;
      au.checksumMismatchDetected = hasConflict;
      au.verifyHashCommand = verifyCmd;

      if (opts.userTriggered || this.lastNotifiedAppReleaseTag !== latestTag) {
        this.lastNotifiedAppReleaseTag = latestTag;
        this.log(
          'lifecycle',
          `ML-PoolOps Update Available on GitHub Releases: ${latestTag}`,
          `Installed ${au.installedVersion}. Read-only notice: download ${installerName} and ${checksumName || 'SHA256SUMS.txt'} from ${safeReleaseUrl} and verify with "${verifyCmd || 'Get-FileHash'}" before installing.`,
          'info'
        );
      }
    } else {
      au.latestVersion = latestTag;
      au.updateAvailable = false;
      au.status = 'up_to_date';
      au.releaseName =
        String(release.name || '')
          .replace(/[\u0000-\u001F\u007F]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120) || null;
      au.releaseUrl = safeReleaseUrl;
      au.releasePublishedAt =
        typeof release.published_at === 'string' && !Number.isNaN(Date.parse(release.published_at))
          ? release.published_at
          : null;
      au.releaseSummary = `ML-PoolOps ${au.installedVersion} is up to date with GitHub Releases (latest published: ${latestTag}).`;
      au.installerAssetName = null;
      au.checksumAssetName = null;
      au.checksumAssetUrl = null;
      au.expectedInstallerSha256 = null;
      au.checksumSource = 'none';
      au.checksumMismatchDetected = false;
      au.verifyHashCommand = null;

      if (opts.userTriggered) {
        this.log(
          'lifecycle',
          `ML-PoolOps is up to date (${au.installedVersion})`,
          `Verified against TheFlyingHotDog/ml-poolops GitHub Releases (latest published: ${latestTag}).`,
          'success'
        );
      }
    }

    this.persistNonSecretConfig();
    this.scheduleNextAppReleasePoll(nowMs);
    this.onSync();
  }

  private async fetchAllowlistedAppChecksumText(
    rawUrl: string,
    signal: AbortSignal,
    fetchFn: (url: string, init: RequestInit) => Promise<Response>,
    expectedTag?: string | null
  ): Promise<string | null> {
    const initialSafeUrl = sanitizeAppChecksumAssetUrl(rawUrl, expectedTag);
    if (!initialSafeUrl) {
      return null;
    }
    let targetUrl = initialSafeUrl;
    for (let hop = 0; hop <= MAX_APP_CHECKSUM_REDIRECT_HOPS; hop += 1) {
      if (hop === 0) {
        if (!sanitizeAppChecksumAssetUrl(targetUrl, expectedTag)) return null;
      } else {
        try {
          const parsedHop = new URL(targetUrl);
          if (parsedHop.hostname.toLowerCase() === 'github.com') {
            if (!sanitizeAppChecksumAssetUrl(targetUrl, expectedTag)) return null;
          } else if (!isAllowedGitHubAssetDownloadUrl(targetUrl, 'TheFlyingHotDog/ml-poolops')) {
            return null;
          }
        } catch {
          return null;
        }
      }
      try {
        const res = await fetchFn(targetUrl, {
          signal,
          redirect: 'manual',
          headers: {
            Accept: 'text/plain',
            'User-Agent': `ML-PoolOps/${this.state.appUpdater.installedVersion.replace(/^v/i, '')}`,
          },
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => undefined);
          if (hop >= MAX_APP_CHECKSUM_REDIRECT_HOPS) return null;
          const location = res.headers.get('location');
          if (!location) return null;
          const resolved = new URL(location, targetUrl).toString();
          const parsedResolved = new URL(resolved);
          if (parsedResolved.hostname.toLowerCase() === 'github.com') {
            const safeGithubRedirect = sanitizeAppChecksumAssetUrl(resolved, expectedTag);
            if (!safeGithubRedirect) return null;
            targetUrl = safeGithubRedirect;
          } else {
            if (!isAllowedGitHubAssetDownloadUrl(resolved, 'TheFlyingHotDog/ml-poolops')) {
              return null;
            }
            targetUrl = resolved;
          }
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return null;
        }
        const text = await readBoundedResponseUtf8(res, MAX_APP_SHA256SUMS_BYTES, signal);
        if (!text || text.includes('\u0000') || text.trim().length === 0) return null;
        return text;
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * Lightweight, read-only GitHub Releases update checker for `TheFlyingHotDog/ml-poolops`.
   * Throttled to once per 6 hours unless `userTriggered` or `opts.force` is true.
   * Never downloads or executes installers — only reads release JSON (<= 256 KB) and
   * allowlisted `SHA256SUMS.txt` (<= 64 KB) when a newer stable release is found.
   */
  public async checkAppGitHubReleases(
    userTriggered: boolean,
    opts: {
      fetchImpl?: typeof fetch;
      force?: boolean;
      clearDismissed?: boolean;
      scheduledTick?: boolean;
      nowMs?: number;
    } = {}
  ): Promise<void> {
    if (this.disposed) return;

    const au = this.state.appUpdater;
    if (opts.clearDismissed === true && au.dismissedVersion !== null) {
      au.dismissedVersion = null;
      this.persistNonSecretConfig();
      this.onSync();
    }

    const nowMs = opts.nowMs ?? Date.now();
    if (!opts.fetchImpl && process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1') {
      au.status = au.updateAvailable ? 'update_available' : 'up_to_date';
      au.source = 'official_cache';
      au.nextScheduledCheckAt = new Date(nowMs + RELEASE_CHECK_INTERVAL_MS).toISOString();
      this.persistNonSecretConfig();
      this.scheduleNextAppReleasePoll(nowMs);
      this.onSync();
      return;
    }

    const force = Boolean(userTriggered || opts.force);
    const effectiveIntervalMs = opts.scheduledTick
      ? Math.max(0, RELEASE_CHECK_INTERVAL_MS - APP_RELEASE_TIMER_SKEW_TOLERANCE_MS)
      : RELEASE_CHECK_INTERVAL_MS;
    if (!force && au.lastCheckedAt) {
      const lastMs = Date.parse(au.lastCheckedAt);
      if (!Number.isNaN(lastMs) && nowMs - lastMs >= 0 && nowMs - lastMs < effectiveIntervalMs) {
        return;
      }
    }

    if (
      this.appReleaseCheckInFlight !== null &&
      (!force || (!opts.fetchImpl && !this.appReleaseCheckInFlightHasCustomFetch))
    ) {
      let current: Promise<void> | null = this.appReleaseCheckInFlight;
      while (current !== null && !this.disposed) {
        await current;
        const next: Promise<void> | null = this.appReleaseCheckInFlight;
        if (next === null || next === current) break;
        current = next;
      }
      return;
    }

    const runCheck = async (): Promise<void> => {
      if (this.disposed) return;
      const mySeq = ++this.appReleaseCheckSeq;
      const nowIso = new Date(nowMs).toISOString();
      const nextCheckIso = new Date(nowMs + RELEASE_CHECK_INTERVAL_MS).toISOString();
      au.status = 'checking';
      this.onSync();

      const runReleaseFetch = (url: string, init: RequestInit): Promise<Response> =>
        performExternalFetch(
          url,
          init,
          'release',
          opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : undefined
        );

      if (this.appReleaseCheckAbort !== null) {
        this.appReleaseCheckAbort.abort();
      }
      const controller = new AbortController();
      this.appReleaseCheckAbort = controller;
      const timer = setTimeout(() => controller.abort(), APP_RELEASE_FETCH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const res = await runReleaseFetch(APP_GITHUB_LATEST_API_URL, {
          signal: controller.signal,
          redirect: 'error',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `ML-PoolOps/${au.installedVersion.replace(/^v/i, '')}`,
          },
        });
        if (this.disposed || mySeq !== this.appReleaseCheckSeq) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          if (res.status === 403 || res.status === 429) {
            au.lastCheckedAt = nowIso;
            au.nextScheduledCheckAt = nextCheckIso;
          }
          throw new Error(`ML-PoolOps GitHub Releases HTTP ${res.status}`);
        }

        const rawJson = await readBoundedResponseUtf8(
          res,
          MAX_APP_RELEASE_JSON_BYTES,
          controller.signal
        );
        if (!rawJson) {
          throw new Error('ML-PoolOps GitHub Releases response empty or exceeded size limit');
        }
        const parsed: unknown = JSON.parse(rawJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('ML-PoolOps GitHub Releases payload was not a JSON object');
        }
        const release = parsed as {
          tag_name?: string;
          name?: string;
          body?: string;
          html_url?: string;
          published_at?: string;
          draft?: boolean;
          prerelease?: boolean;
          assets?: Array<{ name?: string; browser_download_url?: string; digest?: string | null }>;
        };

        if (this.disposed || mySeq !== this.appReleaseCheckSeq) return;

        let checksumText: string | null = null;
        const isCandidateNewerStable =
          release.draft !== true &&
          release.prerelease !== true &&
          isRemoteAppVersionNewer(release.tag_name, au.installedVersion);

        if (isCandidateNewerStable) {
          const { checksumAsset } = selectPoolOpsReleaseAssets(release.assets);
          const safeChecksumUrl = sanitizeAppChecksumAssetUrl(
            checksumAsset?.browser_download_url,
            release.tag_name
          );
          if (safeChecksumUrl) {
            checksumText = await this.fetchAllowlistedAppChecksumText(
              safeChecksumUrl,
              controller.signal,
              runReleaseFetch,
              release.tag_name
            );
          }
        }

        if (this.disposed || mySeq !== this.appReleaseCheckSeq) return;

        this.applyEvaluatedAppRelease(release, {
          userTriggered,
          checksumText,
          source: 'github_live',
          nowMs,
          internalSeq: mySeq,
        });
        return;
      } catch {
        if (this.disposed || mySeq !== this.appReleaseCheckSeq) return;
        au.status = au.updateAvailable ? 'update_available' : 'up_to_date';
        au.source = 'official_cache';
        au.nextScheduledCheckAt = nextCheckIso;
        if (userTriggered) {
          this.log(
            'lifecycle',
            `ML-PoolOps GitHub release check skipped (${au.installedVersion} installed)`,
            'GitHub Releases API temporarily unreachable or rate-limited; retaining last verified ML-PoolOps release status.',
            'info'
          );
        }
        this.persistNonSecretConfig();
        this.scheduleNextAppReleasePoll(nowMs);
        this.onSync();
      } finally {
        clearTimeout(timer);
        if (this.appReleaseCheckAbort === controller) {
          this.appReleaseCheckAbort = null;
        }
      }
    };

    const promise = runCheck();
    this.appReleaseCheckInFlight = promise;
    this.appReleaseCheckInFlightHasCustomFetch = Boolean(opts.fetchImpl);
    try {
      await promise;
    } finally {
      if (this.appReleaseCheckInFlight === promise) {
        this.appReleaseCheckInFlight = null;
        this.appReleaseCheckInFlightHasCustomFetch = false;
      }
    }
    // If this check was superseded by a newer in-flight check, await the superseding check
    // so neither caller returns prematurely while status is still 'checking'.
    let superseding: Promise<void> | null = this.appReleaseCheckInFlight;
    while (superseding !== null && !this.disposed) {
      await superseding;
      const next: Promise<void> | null = this.appReleaseCheckInFlight;
      if (next === null || next === superseding) break;
      superseding = next;
    }
  }

  public dismissAppUpdateNotice(versionTag?: string | null): boolean {
    const au = this.state.appUpdater;
    if (!au.updateAvailable) {
      return false;
    }
    const activeLatest = normalizeAppVersionTag(au.latestVersion);
    if (
      !activeLatest ||
      !parseStrictStableAppSemver(activeLatest) ||
      !isRemoteAppVersionNewer(activeLatest, au.installedVersion)
    ) {
      return false;
    }
    const candidate = versionTag ? normalizeAppVersionTag(versionTag) : activeLatest;
    if (
      !candidate ||
      !parseStrictStableAppSemver(candidate) ||
      !isRemoteAppVersionNewer(candidate, au.installedVersion)
    ) {
      return false;
    }
    if (candidate.toLowerCase() !== activeLatest.toLowerCase()) {
      return false;
    }
    au.dismissedVersion = activeLatest;
    this.persistNonSecretConfig();
    this.onSync();
    return true;
  }

  public async runFullRedetectAndSync(userTriggered: boolean): Promise<void> {
    await this.detectAndSyncDiskCoreVersion();
    await this.runLocalDiscoveryAndCookieSync(userTriggered);
    await this.verifyIndexerEndpoints(userTriggered);
    const releaseChecks: Array<Promise<void>> = [
      this.checkAppGitHubReleases(
        userTriggered,
        userTriggered ? { force: true, clearDismissed: true } : undefined
      ),
    ];
    if (userTriggered || this.state.coreUpdater.releaseMonitorEnabled) {
      releaseChecks.unshift(this.checkOfficialCoreReleases(userTriggered));
    }
    await Promise.all(releaseChecks);
  }
}
