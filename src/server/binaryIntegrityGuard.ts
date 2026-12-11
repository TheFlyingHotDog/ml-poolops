import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  AuditLogEntry,
  BinaryIntegrityArtifactKind,
  BinaryIntegrityConfig,
  BinaryIntegrityEntry,
  BinaryIntegrityStatus,
  BinaryIntegrityStatusLevel,
} from '../shared/types.ts';
import {
  type ManagedDaemonBinaryName,
  resolveSafeManagedBinaryCandidates,
  verifyConfinedManagedBinaryPath,
} from './configUpdateEngine.ts';
import {
  isPathInside,
  resolveSystem32Binary,
  writeJsonAtomically,
} from './userDataStore.ts';
import {
  dpapiProtectUtf8,
  dpapiUnprotectUtf8WithMeta,
} from './vaultCrypto.ts';

/**
 * Tier 2 #12 — Continuous Runtime Binary Integrity Verification
 *
 * Security & operational invariants:
 * - Monitors all 3 critical Mintlayer PoolOps runtime artifacts:
 *   1. `node_daemon` (`node-daemon.exe` strictly confined inside `binRoot`)
 *   2. `wallet_rpc_daemon` (`wallet-rpc-daemon.exe` strictly confined inside `binRoot`)
 *   3. `watchdog_script` (`ml-poolops-watchdog.ps1` strictly confined inside `managedRoot`)
 * - Stores SHA-256 baseline manifest at `<userDataDir>/binary-integrity-manifest.json`, sealed
 *   via Windows DPAPI (CurrentUser) on `win32` (never silently downgraded to plaintext/HMAC on
 *   Windows) and HMAC-SHA256 authenticated on non-Windows test hosts.
 * - Fails CLOSED (`status: 'mismatch'`, `mismatchedFiles` populated, pre-op gate blocks) ONLY
 *   when a manifest exists and is tampered/corrupted, a baselined file fails SHA-256 verification
 *   or is removed/escaped via symlink, or a running daemon executes outside `binRoot` or with a
 *   mismatched binary hash.
 * - Never bricks fresh or unbaselined operators (`'unbaselined'` / `'not_installed'` allow
 *   operation with an honest warning) and NEVER reports `'verified'` without a real matching
 *   authenticated baseline on disk.
 */

export const BINARY_MANIFEST_FILE_NAME = 'binary-integrity-manifest.json';
export const WATCHDOG_SCRIPT_FILE_NAME = 'ml-poolops-watchdog.ps1';

export const DEFAULT_BINARY_INTEGRITY_CONFIG: BinaryIntegrityConfig = {
  enabled: true,
  enforcePreOpGate: true,
};

const ARTIFACT_ORDER: readonly BinaryIntegrityArtifactKind[] = [
  'node_daemon',
  'wallet_rpc_daemon',
  'watchdog_script',
] as const;

const VALID_ARTIFACT_KINDS = new Set<string>(ARTIFACT_ORDER);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const HEX_16_BYTES_RE = /^[0-9a-f]{32}$/i;
const MAX_MANIFEST_FILE_BYTES = 512 * 1024;
const RUNNING_PROCESS_PROBE_TIMEOUT_MS = 5000;

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

export interface BinaryIntegrityManifestArtifactRecord {
  fileName: string;
  sha256: string;
  version?: string | null;
  recordedAt: string;
}

export interface BinaryIntegrityManifestPayload {
  version: 1;
  recordedAt: string;
  entries: Partial<Record<BinaryIntegrityArtifactKind, BinaryIntegrityManifestArtifactRecord>>;
}

interface NonWindowsManifestHmacEnvelope {
  algorithm: 'HMAC-SHA256';
  saltHex: string;
  payloadBase64: string;
  macHex: string;
}

interface PersistedBinaryIntegrityManifestFile {
  schemaVersion: 1;
  updatedAt: string;
  dpapiSealed: boolean;
  dpapiPayloadBase64: string | null;
  nonWindowsHmacEnvelope?: NonWindowsManifestHmacEnvelope | null;
}

type ManifestLoadResult =
  | { state: 'missing' }
  | {
      state: 'valid';
      payload: BinaryIntegrityManifestPayload;
      dpapiSealed: boolean;
      rawFileSha256: string;
      usedLegacyNullEntropy: boolean;
    }
  | {
      state: 'tampered';
      reason: string;
    };

export interface EvaluateBinaryIntegrityEntryInput {
  kind: BinaryIntegrityArtifactKind;
  fileName: string;
  expectedSha256: string | null;
  observedSha256: string | null;
  diskPath: string | null;
  runningExePath?: string | null;
  runningExeSha256?: string | null;
  runningPathMatchesDisk?: boolean | null;
  runningPathConfinedToBinRoot?: boolean | null;
  confinementViolation?: boolean;
  manifestTampered?: boolean;
  version?: string | null;
}

export interface PreOpIntegrityResult {
  allowed: boolean;
  reason?: string;
  status: BinaryIntegrityStatus;
}

export interface BinaryIntegrityGuardOptions {
  userDataDir: string;
  managedRoot?: string;
  binRoot?: string;
  initialConfig?: Partial<BinaryIntegrityConfig>;
  log?: LogCallback;
  onMismatchAlert?: (status: BinaryIntegrityStatus) => void | Promise<void>;
  resolveRunningProcessesImpl?: () => Promise<Record<string, string | null>>;
}

function normalizeSha256Hex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const normA = normalizeSha256Hex(a);
  const normB = normalizeSha256Hex(b);
  if (!normA || !normB) return false;
  const bufA = Buffer.from(normA, 'hex');
  const bufB = Buffer.from(normB, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function defaultFileNameForKind(kind: BinaryIntegrityArtifactKind): string {
  if (kind === 'node_daemon') return 'node-daemon.exe';
  if (kind === 'wallet_rpc_daemon') return 'wallet-rpc-daemon.exe';
  return WATCHDOG_SCRIPT_FILE_NAME;
}

function normalizePathForCompare(rawPath: string): string {
  const trimmed = rawPath.trim();
  const isWinStyle = process.platform === 'win32' || /^[A-Za-z]:\\/.test(trimmed);
  if (isWinStyle) {
    return path.win32.normalize(trimmed).toLowerCase();
  }
  return path.posix.normalize(trimmed);
}

function pathsMatchNormalized(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function normalizeConfig(
  base: BinaryIntegrityConfig,
  partial?: Partial<BinaryIntegrityConfig> | null
): BinaryIntegrityConfig {
  if (!partial || typeof partial !== 'object') {
    return { ...base };
  }
  return {
    enabled: typeof partial.enabled === 'boolean' ? partial.enabled : base.enabled,
    enforcePreOpGate:
      typeof partial.enforcePreOpGate === 'boolean'
        ? partial.enforcePreOpGate
        : base.enforcePreOpGate,
  };
}

/**
 * Validates an incoming partial `BinaryIntegrityConfig` payload (e.g. from HTTP API).
 */
export function validateBinaryIntegrityConfigPartial(
  raw: unknown
): { ok: boolean; value?: Partial<BinaryIntegrityConfig>; error?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Binary integrity config payload must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<BinaryIntegrityConfig> = {};

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== 'boolean') {
      return { ok: false, error: 'enabled must be a boolean.' };
    }
    out.enabled = obj.enabled;
  }

  if (obj.enforcePreOpGate !== undefined) {
    if (typeof obj.enforcePreOpGate !== 'boolean') {
      return { ok: false, error: 'enforcePreOpGate must be a boolean.' };
    }
    out.enforcePreOpGate = obj.enforcePreOpGate;
  }

  return { ok: true, value: out };
}

/**
 * Computes streaming SHA-256 hex digest of a file on disk without buffering the whole file in RAM.
 */
export function computeFileSha256Hex(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!filePath || typeof filePath !== 'string') {
      reject(new Error('File path must be a non-empty string.'));
      return;
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('error', (err) => {
      reject(err);
    });
    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

/**
 * Verifies that `candidatePath` resolves via `fs.realpathSync` strictly inside canonical
 * `managedRoot` (blocking symlinks/junctions escaping `managedRoot`) and has the exact expected
 * basename `ml-poolops-watchdog.ps1`.
 */
export function verifyConfinedWatchdogScriptPath(
  candidatePath: string,
  managedRoot: string
): string | null {
  if (!candidatePath || !managedRoot) return null;
  try {
    const resolvedRoot = path.resolve(managedRoot);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      return null;
    }
    const canonicalRoot = fs.realpathSync(resolvedRoot);
    const resolvedCandidate = path.resolve(candidatePath);
    const baseName = path.basename(resolvedCandidate);
    const nameMatches =
      process.platform === 'win32'
        ? baseName.toLowerCase() === WATCHDOG_SCRIPT_FILE_NAME.toLowerCase()
        : baseName === WATCHDOG_SCRIPT_FILE_NAME;

    if (
      !path.isAbsolute(resolvedCandidate) ||
      !isPathInside(resolvedCandidate, resolvedRoot) ||
      !nameMatches ||
      !fs.existsSync(resolvedCandidate)
    ) {
      return null;
    }

    const canonicalFile = fs.realpathSync(resolvedCandidate);
    const canonicalBase = path.basename(canonicalFile);
    const canonicalNameMatches =
      process.platform === 'win32'
        ? canonicalBase.toLowerCase() === WATCHDOG_SCRIPT_FILE_NAME.toLowerCase()
        : canonicalBase === WATCHDOG_SCRIPT_FILE_NAME;

    if (
      !path.isAbsolute(canonicalFile) ||
      !isPathInside(canonicalFile, canonicalRoot) ||
      !canonicalNameMatches ||
      !fs.statSync(canonicalFile).isFile()
    ) {
      return null;
    }
    return canonicalFile;
  } catch {
    return null;
  }
}

function mapProcessNameToArtifactKind(rawName: unknown): 'node_daemon' | 'wallet_rpc_daemon' | null {
  if (typeof rawName !== 'string') return null;
  const norm = rawName.trim().toLowerCase().replace(/\.exe$/, '');
  if (norm === 'node-daemon' || norm === 'node_daemon') return 'node_daemon';
  if (norm === 'wallet-rpc-daemon' || norm === 'wallet_rpc_daemon') return 'wallet_rpc_daemon';
  return null;
}

/**
 * Pure parser for PowerShell `Get-Process -Name node-daemon,wallet-rpc-daemon ... | Select-Object ProcessName,Path | ConvertTo-Json -Compress`.
 * Handles empty output, PowerShell single-object JSON, arrays, null/empty paths, and UTF-8 BOM.
 */
export function parseRunningDaemonPathsJson(rawJson: string): Record<string, string | null> {
  const result: Record<string, string | null> = {
    node_daemon: null,
    wallet_rpc_daemon: null,
  };
  if (typeof rawJson !== 'string') return result;
  const cleaned = rawJson.replace(/^\uFEFF/, '').trim();
  if (!cleaned || cleaned === 'null' || cleaned === '[]') return result;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return result;
  }

  const records: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? [parsed]
      : [];

  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = mapProcessNameToArtifactKind(rec.ProcessName ?? rec.processName ?? rec.name);
    if (!kind) continue;

    const rawPath = rec.Path ?? rec.path;
    const trimmedPath = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (trimmedPath.length > 0 && result[kind] === null) {
      result[kind] = trimmedPath;
    }
  }

  return result;
}

/**
 * Pure per-artifact binary integrity evaluator for disk hash, running process path/hash,
 * path confinement, and manifest authenticity.
 */
export function evaluateBinaryIntegrityEntry(
  input: EvaluateBinaryIntegrityEntryInput
): BinaryIntegrityEntry {
  const expectedSha256 = normalizeSha256Hex(input.expectedSha256);
  const observedSha256 = normalizeSha256Hex(input.observedSha256);
  const diskPath =
    typeof input.diskPath === 'string' && input.diskPath.trim().length > 0
      ? input.diskPath.trim()
      : null;
  const runningExePath =
    input.kind !== 'watchdog_script' &&
    typeof input.runningExePath === 'string' &&
    input.runningExePath.trim().length > 0
      ? input.runningExePath.trim()
      : null;
  const runningExeSha256 = normalizeSha256Hex(input.runningExeSha256);
  const version = input.version ?? null;
  const fileName = input.fileName || defaultFileNameForKind(input.kind);

  const runningPathMatchesDisk: boolean | null =
    runningExePath === null
      ? null
      : input.runningPathMatchesDisk !== undefined
        ? input.runningPathMatchesDisk
        : pathsMatchNormalized(runningExePath, diskPath);

  const runningPathConfined: boolean | null =
    runningExePath === null
      ? null
      : input.runningPathConfinedToBinRoot !== undefined
        ? input.runningPathConfinedToBinRoot
        : true;

  const baseEntry = {
    kind: input.kind,
    fileName,
    expectedSha256: input.manifestTampered ? null : expectedSha256,
    observedSha256,
    diskPath,
    runningExePath,
    version,
  };

  // 1. Confinement violation (symlink/junction escape on disk) -> always CRITICAL mismatch
  if (input.confinementViolation === true) {
    return {
      ...baseEntry,
      runningProcessMatches: runningExePath ? false : null,
      status: 'mismatch',
      detail: `CRITICAL: ${fileName} failed path confinement (symlink or junction escape outside managed directory).`,
    };
  }

  // 2. Running daemon executing outside binRoot -> always CRITICAL mismatch (even if unbaselined or manifest tampered)
  if (runningExePath !== null && runningPathConfined === false) {
    return {
      ...baseEntry,
      runningProcessMatches: false,
      status: 'mismatch',
      detail: `CRITICAL: Running ${fileName} process is executing from an unconfined path outside managed bin root (${runningExePath}).`,
    };
  }

  // 3. Manifest file itself is corrupted or failed DPAPI/HMAC authentication
  if (input.manifestTampered === true) {
    return {
      ...baseEntry,
      runningProcessMatches: runningExePath ? runningPathMatchesDisk : null,
      status: 'unverified',
      detail: `Cannot verify ${fileName}: integrity manifest (${BINARY_MANIFEST_FILE_NAME}) is corrupted or failed authentication.`,
    };
  }

  // 4. Running daemon path coherence check against confined on-disk binary
  if (runningExePath !== null && runningPathMatchesDisk === false) {
    return {
      ...baseEntry,
      runningProcessMatches: false,
      status: 'mismatch',
      detail: `CRITICAL: Running ${fileName} executable (${runningExePath}) does not match the active confined on-disk binary${diskPath ? ` (${diskPath})` : ''}.`,
    };
  }

  // 5. Running daemon SHA-256 verification against expected baseline
  if (runningExePath !== null && expectedSha256 !== null) {
    const effectiveRunningSha =
      runningExeSha256 ?? (runningPathMatchesDisk === true ? observedSha256 : null);
    if (!effectiveRunningSha || !timingSafeHexEqual(effectiveRunningSha, expectedSha256)) {
      return {
        ...baseEntry,
        runningProcessMatches: false,
        status: 'mismatch',
        detail: `CRITICAL: Running ${fileName} binary SHA-256 does not match sealed baseline (${expectedSha256.slice(0, 12)}...).`,
      };
    }
  }

  // 6. On-disk binary evaluation against expected baseline
  if (expectedSha256 === null) {
    if (observedSha256 === null) {
      return {
        ...baseEntry,
        runningProcessMatches: null,
        status: 'not_installed',
        detail: `${fileName} is not installed in the managed directory.`,
      };
    }
    return {
      ...baseEntry,
      runningProcessMatches: runningExePath ? true : null,
      status: 'unbaselined',
      detail: `${fileName} is installed on disk (SHA-256 ${observedSha256.slice(0, 12)}...) but no baseline has been recorded yet.`,
    };
  }

  // Expected baseline exists
  if (observedSha256 === null) {
    return {
      ...baseEntry,
      runningProcessMatches: runningExePath ? false : null,
      status: 'mismatch',
      detail: `CRITICAL: Baselined ${fileName} is missing from the managed directory (expected SHA-256 ${expectedSha256.slice(0, 12)}...).`,
    };
  }

  if (!timingSafeHexEqual(observedSha256, expectedSha256)) {
    return {
      ...baseEntry,
      runningProcessMatches: runningExePath ? false : null,
      status: 'mismatch',
      detail: `CRITICAL: On-disk ${fileName} SHA-256 (${observedSha256.slice(0, 12)}...) does NOT match sealed baseline (${expectedSha256.slice(0, 12)}...). Possible binary tampering.`,
    };
  }

  // Hash matches sealed baseline (and running process, if present, also verified above)
  if (runningExePath !== null) {
    return {
      ...baseEntry,
      runningProcessMatches: true,
      status: 'verified',
      detail: `On-disk ${fileName} and running process match sealed SHA-256 baseline (${expectedSha256.slice(0, 12)}...).`,
    };
  }

  return {
    ...baseEntry,
    runningProcessMatches: null,
    status: 'verified',
    detail: `On-disk ${fileName} matches sealed SHA-256 baseline (${expectedSha256.slice(0, 12)}...).`,
  };
}

function deriveNonWindowsManifestHmacKey(saltHex: string, userDataDir: string): Buffer {
  if (process.platform === 'win32') {
    throw new Error('Non-DPAPI binary manifest authentication is forbidden on Windows.');
  }
  let username = 'local-user';
  try {
    username = os.userInfo().username || 'local-user';
  } catch {
    username = process.env.USER || process.env.USERNAME || 'local-user';
  }
  const seed = `ml-poolops-binary-manifest-v1:${os.hostname()}:${username}:${path.resolve(userDataDir)}`;
  return crypto.scryptSync(seed, Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
}

function sealManifestNonWindows(
  payloadJson: string,
  userDataDir: string
): NonWindowsManifestHmacEnvelope {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const payloadBase64 = Buffer.from(payloadJson, 'utf8').toString('base64');
  const key = deriveNonWindowsManifestHmacKey(saltHex, userDataDir);
  try {
    const macHex = crypto
      .createHmac('sha256', key)
      .update(`v1|${saltHex}|${payloadBase64}`, 'utf8')
      .digest('hex');
    return {
      algorithm: 'HMAC-SHA256',
      saltHex,
      payloadBase64,
      macHex,
    };
  } finally {
    key.fill(0);
  }
}

function unsealManifestNonWindows(
  env: NonWindowsManifestHmacEnvelope,
  userDataDir: string
): string | null {
  if (process.platform === 'win32') return null;
  if (
    !env ||
    env.algorithm !== 'HMAC-SHA256' ||
    typeof env.saltHex !== 'string' ||
    !HEX_16_BYTES_RE.test(env.saltHex) ||
    typeof env.payloadBase64 !== 'string' ||
    env.payloadBase64.length === 0 ||
    typeof env.macHex !== 'string' ||
    !SHA256_HEX_RE.test(env.macHex)
  ) {
    return null;
  }
  const key = deriveNonWindowsManifestHmacKey(env.saltHex, userDataDir);
  try {
    const expectedMac = crypto
      .createHmac('sha256', key)
      .update(`v1|${env.saltHex}|${env.payloadBase64}`, 'utf8')
      .digest();
    const actualMac = Buffer.from(env.macHex, 'hex');
    if (expectedMac.length !== actualMac.length || !crypto.timingSafeEqual(expectedMac, actualMac)) {
      return null;
    }
    return Buffer.from(env.payloadBase64, 'base64').toString('utf8');
  } catch {
    return null;
  } finally {
    key.fill(0);
  }
}

function validateManifestPayload(raw: unknown): BinaryIntegrityManifestPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.recordedAt !== 'string' || obj.recordedAt.trim().length === 0) return null;
  if (!obj.entries || typeof obj.entries !== 'object' || Array.isArray(obj.entries)) return null;

  const rawEntries = obj.entries as Record<string, unknown>;
  const entries: BinaryIntegrityManifestPayload['entries'] = {};

  for (const [key, val] of Object.entries(rawEntries)) {
    if (!VALID_ARTIFACT_KINDS.has(key)) return null;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    const item = val as Record<string, unknown>;
    const sha256 = normalizeSha256Hex(item.sha256);
    if (!sha256) return null;
    if (typeof item.fileName !== 'string' || item.fileName.trim().length === 0) return null;
    if (typeof item.recordedAt !== 'string' || item.recordedAt.trim().length === 0) return null;
    const version =
      item.version === undefined
        ? null
        : item.version === null || typeof item.version === 'string'
          ? item.version
          : null;

    entries[key as BinaryIntegrityArtifactKind] = {
      fileName: path.basename(item.fileName.trim()),
      sha256,
      version,
      recordedAt: item.recordedAt,
    };
  }

  return {
    version: 1,
    recordedAt: obj.recordedAt,
    entries,
  };
}

function defaultResolveRunningProcesses(): Promise<Record<string, string | null>> {
  if (process.platform !== 'win32') {
    return Promise.resolve({
      node_daemon: null,
      wallet_rpc_daemon: null,
    });
  }

  return new Promise((resolve) => {
    try {
      const psExe = resolveSystem32Binary(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
      const psCmd =
        'Get-Process -Name node-daemon,wallet-rpc-daemon -ErrorAction SilentlyContinue | Select-Object ProcessName,Path | ConvertTo-Json -Compress';
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        {
          encoding: 'utf8',
          timeout: RUNNING_PROCESS_PROBE_TIMEOUT_MS,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            resolve({ node_daemon: null, wallet_rpc_daemon: null });
            return;
          }
          resolve(parseRunningDaemonPathsJson(stdout || ''));
        }
      );
    } catch {
      resolve({ node_daemon: null, wallet_rpc_daemon: null });
    }
  });
}

function lookupRunningPathForKind(
  runningMap: Record<string, string | null> | null | undefined,
  kind: 'node_daemon' | 'wallet_rpc_daemon'
): string | null {
  if (!runningMap || typeof runningMap !== 'object') return null;
  const accepted =
    kind === 'node_daemon'
      ? new Set(['node_daemon', 'node-daemon', 'node-daemon.exe'])
      : new Set(['wallet_rpc_daemon', 'wallet-rpc-daemon', 'wallet-rpc-daemon.exe']);

  for (const [k, v] of Object.entries(runningMap)) {
    if (accepted.has(k.trim().toLowerCase()) && typeof v === 'string' && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

function cloneStatus(status: BinaryIntegrityStatus): BinaryIntegrityStatus {
  return {
    ...status,
    config: { ...status.config },
    entries: status.entries.map((entry) => ({ ...entry })),
    mismatchedFiles: [...status.mismatchedFiles],
  };
}

export class BinaryIntegrityGuard {
  private readonly userDataDir: string;
  private readonly manifestFilePath: string;
  private managedRoot: string;
  private binRoot: string;
  private readonly log?: LogCallback;
  private readonly onMismatchAlert?: (status: BinaryIntegrityStatus) => void | Promise<void>;
  private readonly resolveRunningProcessesImpl: () => Promise<Record<string, string | null>>;

  private config: BinaryIntegrityConfig;
  private lastStatus: BinaryIntegrityStatus;
  private lastBlockedOperation: string | null = null;
  private lastBlockedAt: string | null = null;
  private mismatchAlertNotified = false;
  private cachedVerifiedManifest: {
    rawFileSha256: string;
    payload: BinaryIntegrityManifestPayload;
    dpapiSealed: boolean;
  } | null = null;

  constructor(options: BinaryIntegrityGuardOptions) {
    this.userDataDir = path.resolve(options.userDataDir);
    const candidateManifestPath = path.resolve(this.userDataDir, BINARY_MANIFEST_FILE_NAME);
    if (!isPathInside(candidateManifestPath, this.userDataDir)) {
      throw new Error('Refused binary integrity manifest path outside userDataDir.');
    }
    this.manifestFilePath = candidateManifestPath;

    this.managedRoot = options.managedRoot
      ? path.resolve(options.managedRoot)
      : path.resolve(this.userDataDir, '..');
    this.binRoot = options.binRoot
      ? path.resolve(options.binRoot)
      : path.resolve(this.managedRoot, 'bin');

    this.log = options.log;
    this.onMismatchAlert = options.onMismatchAlert;
    this.resolveRunningProcessesImpl =
      options.resolveRunningProcessesImpl ?? defaultResolveRunningProcesses;
    this.config = normalizeConfig(DEFAULT_BINARY_INTEGRITY_CONFIG, options.initialConfig);

    // Inspect any existing manifest synchronously on startup so corrupted/tampered manifests fail closed immediately
    const initialLoad = this.loadManifestFromDisk(false);
    this.lastStatus = this.buildInitialStatus(initialLoad);
  }

  public setManagedRoots(managedRoot: string, binRoot: string): void {
    if (typeof managedRoot === 'string' && managedRoot.trim().length > 0) {
      this.managedRoot = path.resolve(managedRoot);
    }
    if (typeof binRoot === 'string' && binRoot.trim().length > 0) {
      this.binRoot = path.resolve(binRoot);
    }
  }

  public getStatus(): BinaryIntegrityStatus {
    return cloneStatus(this.lastStatus);
  }

  public exportPersistedConfig(): BinaryIntegrityConfig {
    return { ...this.config };
  }

  public hydratePersistedConfig(partial?: Partial<BinaryIntegrityConfig> | null): void {
    if (!partial || typeof partial !== 'object') return;
    this.config = normalizeConfig(this.config, partial);
    this.lastStatus = {
      ...this.lastStatus,
      config: { ...this.config },
    };
  }

  public updateConfig(partial: Partial<BinaryIntegrityConfig>): BinaryIntegrityStatus {
    this.config = normalizeConfig(this.config, partial);
    this.lastStatus = {
      ...this.lastStatus,
      config: { ...this.config },
      summary: this.buildSummary(
        this.lastStatus.status,
        this.lastStatus.entries,
        this.lastStatus.mismatchedFiles,
        this.lastStatus.manifestSealedWithDpapi
      ),
    };
    return this.getStatus();
  }

  private buildInitialStatus(load: ManifestLoadResult): BinaryIntegrityStatus {
    if (load.state === 'tampered') {
      const entries: BinaryIntegrityEntry[] = ARTIFACT_ORDER.map((kind) => ({
        kind,
        fileName: defaultFileNameForKind(kind),
        expectedSha256: null,
        observedSha256: null,
        diskPath: null,
        runningExePath: null,
        runningProcessMatches: null,
        status: 'unverified',
        version: null,
        detail: `Cannot verify ${defaultFileNameForKind(kind)}: ${load.reason}`,
      }));
      return {
        config: { ...this.config },
        status: 'mismatch',
        manifestSealedWithDpapi: false,
        baselineRecordedAt: null,
        entries,
        mismatchedFiles: [BINARY_MANIFEST_FILE_NAME],
        lastVerifiedAt: null,
        lastBlockedOperation: this.lastBlockedOperation,
        lastBlockedAt: this.lastBlockedAt,
        summary: `CRITICAL: Binary integrity manifest (${BINARY_MANIFEST_FILE_NAME}) failed authentication (${load.reason}). Sensitive operations are gated until resolved.`,
      };
    }

    if (load.state === 'valid') {
      const entries: BinaryIntegrityEntry[] = ARTIFACT_ORDER.map((kind) => {
        const rec = load.payload.entries[kind];
        return {
          kind,
          fileName: rec?.fileName ?? defaultFileNameForKind(kind),
          expectedSha256: rec?.sha256 ?? null,
          observedSha256: null,
          diskPath: null,
          runningExePath: null,
          runningProcessMatches: null,
          status: 'unverified',
          version: rec?.version ?? null,
          detail: rec
            ? `Sealed SHA-256 baseline loaded (${rec.sha256.slice(0, 12)}...); awaiting on-disk verification.`
            : `No baseline recorded for ${defaultFileNameForKind(kind)}; awaiting on-disk scan.`,
        };
      });
      return {
        config: { ...this.config },
        status: 'unverified',
        manifestSealedWithDpapi: load.dpapiSealed,
        baselineRecordedAt: load.payload.recordedAt,
        entries,
        mismatchedFiles: [],
        lastVerifiedAt: null,
        lastBlockedOperation: this.lastBlockedOperation,
        lastBlockedAt: this.lastBlockedAt,
        summary: `Sealed binary integrity baseline loaded (${load.dpapiSealed ? 'DPAPI-authenticated' : 'HMAC-authenticated'}); run verification to confirm on-disk binaries.`,
      };
    }

    const entries: BinaryIntegrityEntry[] = ARTIFACT_ORDER.map((kind) => ({
      kind,
      fileName: defaultFileNameForKind(kind),
      expectedSha256: null,
      observedSha256: null,
      diskPath: null,
      runningExePath: null,
      runningProcessMatches: null,
      status: 'unverified',
      version: null,
      detail: 'No binary integrity baseline recorded yet; run scan or baseline installed binaries.',
    }));
    return {
      config: { ...this.config },
      status: 'unbaselined',
      manifestSealedWithDpapi: false,
      baselineRecordedAt: null,
      entries,
      mismatchedFiles: [],
      lastVerifiedAt: null,
      lastBlockedOperation: this.lastBlockedOperation,
      lastBlockedAt: this.lastBlockedAt,
      summary:
        'No binary integrity baseline recorded yet. Operations remain allowed until a baseline is recorded.',
    };
  }

  private loadManifestFromDisk(useCache: boolean): ManifestLoadResult {
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(this.manifestFilePath);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') {
        this.cachedVerifiedManifest = null;
        return { state: 'missing' };
      }
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `Unable to inspect ${BINARY_MANIFEST_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `${BINARY_MANIFEST_FILE_NAME} is a symlink or non-regular file (blocked).`,
      };
    }

    if (lstat.size <= 0 || lstat.size > MAX_MANIFEST_FILE_BYTES) {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `${BINARY_MANIFEST_FILE_NAME} size (${lstat.size} bytes) is invalid or truncated.`,
      };
    }

    try {
      const canonicalDir = fs.realpathSync(this.userDataDir);
      const canonicalManifest = fs.realpathSync(this.manifestFilePath);
      if (!isPathInside(canonicalManifest, canonicalDir)) {
        this.cachedVerifiedManifest = null;
        return {
          state: 'tampered',
          reason: `${BINARY_MANIFEST_FILE_NAME} resolved outside isolated user-data directory.`,
        };
      }
    } catch {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `Failed to verify canonical path of ${BINARY_MANIFEST_FILE_NAME}.`,
      };
    }

    let rawBuffer: Buffer;
    try {
      rawBuffer = fs.readFileSync(this.manifestFilePath);
    } catch (err) {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `Failed to read ${BINARY_MANIFEST_FILE_NAME}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const rawFileSha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex');
    if (
      useCache &&
      this.cachedVerifiedManifest &&
      timingSafeHexEqual(this.cachedVerifiedManifest.rawFileSha256, rawFileSha256)
    ) {
      return {
        state: 'valid',
        payload: this.cachedVerifiedManifest.payload,
        dpapiSealed: this.cachedVerifiedManifest.dpapiSealed,
        rawFileSha256,
        usedLegacyNullEntropy: false,
      };
    }

    let parsed: Partial<PersistedBinaryIntegrityManifestFile>;
    try {
      const decoded = JSON.parse(rawBuffer.toString('utf8')) as unknown;
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error('Manifest root is not a JSON object.');
      }
      parsed = decoded as Partial<PersistedBinaryIntegrityManifestFile>;
    } catch {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `${BINARY_MANIFEST_FILE_NAME} contains malformed JSON.`,
      };
    }

    if (parsed.schemaVersion !== 1) {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `${BINARY_MANIFEST_FILE_NAME} has unsupported or altered schemaVersion.`,
      };
    }

    let innerJson: string | null = null;
    let dpapiSealed = false;
    let usedLegacyNullEntropy = false;

    if (process.platform === 'win32') {
      // Fail closed on Windows: ALWAYS require Windows DPAPI authentication (no plaintext/HMAC downgrade)
      if (
        parsed.dpapiSealed !== true ||
        typeof parsed.dpapiPayloadBase64 !== 'string' ||
        parsed.dpapiPayloadBase64.trim().length === 0
      ) {
        this.cachedVerifiedManifest = null;
        return {
          state: 'tampered',
          reason: `${BINARY_MANIFEST_FILE_NAME} is missing required Windows DPAPI seal (downgrade rejected).`,
        };
      }
      const unsealed = dpapiUnprotectUtf8WithMeta(parsed.dpapiPayloadBase64.trim());
      if (!unsealed || !unsealed.value) {
        this.cachedVerifiedManifest = null;
        return {
          state: 'tampered',
          reason: `${BINARY_MANIFEST_FILE_NAME} failed Windows DPAPI (CurrentUser) authentication.`,
        };
      }
      innerJson = unsealed.value;
      dpapiSealed = true;
      usedLegacyNullEntropy = unsealed.usedLegacyNullEntropy;
    } else {
      if (parsed.dpapiSealed === true) {
        this.cachedVerifiedManifest = null;
        return {
          state: 'tampered',
          reason: `${BINARY_MANIFEST_FILE_NAME} is Windows DPAPI-sealed and cannot be authenticated on this OS.`,
        };
      }
      if (!parsed.nonWindowsHmacEnvelope) {
        this.cachedVerifiedManifest = null;
        return {
          state: 'tampered',
          reason: `${BINARY_MANIFEST_FILE_NAME} is missing HMAC-SHA256 authentication envelope.`,
        };
      }
      innerJson = unsealManifestNonWindows(parsed.nonWindowsHmacEnvelope, this.userDataDir);
      if (!innerJson) {
        this.cachedVerifiedManifest = null;
        return {
          state: 'tampered',
          reason: `${BINARY_MANIFEST_FILE_NAME} failed HMAC-SHA256 integrity authentication.`,
        };
      }
      dpapiSealed = false;
    }

    let innerParsed: unknown;
    try {
      innerParsed = JSON.parse(innerJson);
    } catch {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `Unsealed ${BINARY_MANIFEST_FILE_NAME} payload is not valid JSON.`,
      };
    }

    const validated = validateManifestPayload(innerParsed);
    if (!validated) {
      this.cachedVerifiedManifest = null;
      return {
        state: 'tampered',
        reason: `Unsealed ${BINARY_MANIFEST_FILE_NAME} payload failed strict schema validation.`,
      };
    }

    this.cachedVerifiedManifest = {
      rawFileSha256,
      payload: validated,
      dpapiSealed,
    };

    return {
      state: 'valid',
      payload: validated,
      dpapiSealed,
      rawFileSha256,
      usedLegacyNullEntropy,
    };
  }

  private persistManifestToDisk(payload: BinaryIntegrityManifestPayload): {
    ok: boolean;
    dpapiSealed: boolean;
    error?: string;
  } {
    const payloadJson = JSON.stringify(payload);
    const updatedAt = new Date().toISOString();

    if (process.platform === 'win32') {
      const dpapiBlob = dpapiProtectUtf8(payloadJson);
      if (!dpapiBlob) {
        // Fail closed on Windows: never persist an unauthenticated or downgraded manifest
        return {
          ok: false,
          dpapiSealed: false,
          error:
            'Windows DPAPI (CurrentUser) protection failed while sealing binary-integrity-manifest.json.',
        };
      }
      const filePayload: PersistedBinaryIntegrityManifestFile = {
        schemaVersion: 1,
        updatedAt,
        dpapiSealed: true,
        dpapiPayloadBase64: dpapiBlob,
        nonWindowsHmacEnvelope: null,
      };
      const wrote = writeJsonAtomically(
        this.manifestFilePath,
        filePayload,
        BINARY_MANIFEST_FILE_NAME
      );
      if (!wrote) {
        return {
          ok: false,
          dpapiSealed: false,
          error: `Atomic write failed for ${BINARY_MANIFEST_FILE_NAME}.`,
        };
      }
      // Force full read+DPAPI unprotect verification on the next verify pass
      this.cachedVerifiedManifest = null;
      return { ok: true, dpapiSealed: true };
    }

    const filePayload: PersistedBinaryIntegrityManifestFile = {
      schemaVersion: 1,
      updatedAt,
      dpapiSealed: false,
      dpapiPayloadBase64: null,
      nonWindowsHmacEnvelope: sealManifestNonWindows(payloadJson, this.userDataDir),
    };
    const wrote = writeJsonAtomically(
      this.manifestFilePath,
      filePayload,
      BINARY_MANIFEST_FILE_NAME
    );
    if (!wrote) {
      return {
        ok: false,
        dpapiSealed: false,
        error: `Atomic write failed for ${BINARY_MANIFEST_FILE_NAME}.`,
      };
    }
    this.cachedVerifiedManifest = null;
    return { ok: true, dpapiSealed: false };
  }

  private resolveArtifactOnDisk(kind: BinaryIntegrityArtifactKind): {
    fileName: string;
    diskPath: string | null;
    confinementViolation: boolean;
  } {
    if (kind === 'watchdog_script') {
      const directPath = path.resolve(this.managedRoot, WATCHDOG_SCRIPT_FILE_NAME);
      const confined = verifyConfinedWatchdogScriptPath(directPath, this.managedRoot);
      if (confined) {
        return {
          fileName: WATCHDOG_SCRIPT_FILE_NAME,
          diskPath: confined,
          confinementViolation: false,
        };
      }
      // Distinguish genuine absence from a symlink/junction escape at the expected script path
      try {
        fs.lstatSync(directPath);
        return {
          fileName: WATCHDOG_SCRIPT_FILE_NAME,
          diskPath: null,
          confinementViolation: true,
        };
      } catch {
        return {
          fileName: WATCHDOG_SCRIPT_FILE_NAME,
          diskPath: null,
          confinementViolation: false,
        };
      }
    }

    const candidateNames: ManagedDaemonBinaryName[] =
      kind === 'node_daemon'
        ? process.platform === 'win32'
          ? ['node-daemon.exe']
          : ['node-daemon.exe', 'node-daemon']
        : process.platform === 'win32'
          ? ['wallet-rpc-daemon.exe']
          : ['wallet-rpc-daemon.exe', 'wallet-rpc-daemon'];

    for (const binName of candidateNames) {
      const candidates = resolveSafeManagedBinaryCandidates(this.binRoot, binName);
      for (const candidate of candidates) {
        const canonical = verifyConfinedManagedBinaryPath(candidate, this.binRoot, binName);
        if (canonical) {
          return {
            fileName: binName,
            diskPath: canonical,
            confinementViolation: false,
          };
        }
      }
    }

    // Check if an unconfined symlink/junction or non-file sits at the expected direct path in binRoot
    for (const binName of candidateNames) {
      const directPath = path.resolve(this.binRoot, binName);
      try {
        fs.lstatSync(directPath);
        return {
          fileName: binName,
          diskPath: null,
          confinementViolation: true,
        };
      } catch {
        // ENOENT: try next candidate name
      }
    }

    return {
      fileName: candidateNames[0],
      diskPath: null,
      confinementViolation: false,
    };
  }

  private async inspectRunningDaemon(
    kind: 'node_daemon' | 'wallet_rpc_daemon',
    rawRunningExePath: string | null,
    diskPath: string | null,
    diskSha256: string | null
  ): Promise<{
    runningExePath: string | null;
    runningExeSha256: string | null;
    runningPathMatchesDisk: boolean | null;
    runningPathConfinedToBinRoot: boolean | null;
  }> {
    if (!rawRunningExePath) {
      return {
        runningExePath: null,
        runningExeSha256: null,
        runningPathMatchesDisk: null,
        runningPathConfinedToBinRoot: null,
      };
    }

    const expectedNames: ManagedDaemonBinaryName[] =
      kind === 'node_daemon'
        ? process.platform === 'win32'
          ? ['node-daemon.exe']
          : ['node-daemon.exe', 'node-daemon']
        : process.platform === 'win32'
          ? ['wallet-rpc-daemon.exe']
          : ['wallet-rpc-daemon.exe', 'wallet-rpc-daemon'];

    let canonicalRunningPath: string | null = null;
    for (const expectedName of expectedNames) {
      const verified = verifyConfinedManagedBinaryPath(rawRunningExePath, this.binRoot, expectedName);
      if (verified) {
        canonicalRunningPath = verified;
        break;
      }
    }

    if (!canonicalRunningPath) {
      // Running daemon executes outside binRoot, behind a symlink escape, or with an unexpected basename
      return {
        runningExePath: rawRunningExePath,
        runningExeSha256: null,
        runningPathMatchesDisk: false,
        runningPathConfinedToBinRoot: false,
      };
    }

    const matchesDisk = diskPath !== null && pathsMatchNormalized(canonicalRunningPath, diskPath);
    let runningExeSha256: string | null = null;
    if (matchesDisk && diskSha256) {
      runningExeSha256 = diskSha256;
    } else {
      try {
        runningExeSha256 = await computeFileSha256Hex(canonicalRunningPath);
      } catch {
        runningExeSha256 = null;
      }
    }

    return {
      runningExePath: canonicalRunningPath,
      runningExeSha256,
      runningPathMatchesDisk: matchesDisk,
      runningPathConfinedToBinRoot: true,
    };
  }

  private buildSummary(
    overallStatus: BinaryIntegrityStatusLevel,
    entries: BinaryIntegrityEntry[],
    mismatchedFiles: string[],
    manifestSealedWithDpapi: boolean
  ): string {
    if (overallStatus === 'mismatch') {
      const list = mismatchedFiles.join(', ') || 'managed binary';
      const gateNote =
        this.config.enabled && this.config.enforcePreOpGate
          ? 'Sensitive operations are blocked (fail-closed) until verified.'
          : 'Pre-op enforcement gate is currently disabled.';
      return `CRITICAL: Runtime binary integrity mismatch detected (${list}). ${gateNote}`;
    }

    if (overallStatus === 'verified') {
      const verifiedCount = entries.filter((e) => e.status === 'verified').length;
      const sealLabel = manifestSealedWithDpapi ? 'DPAPI-sealed' : 'HMAC-authenticated';
      return `Verified ${verifiedCount} managed runtime artifact${verifiedCount === 1 ? '' : 's'} against ${sealLabel} SHA-256 baseline.`;
    }

    if (overallStatus === 'unbaselined') {
      const unbaselinedFiles = entries
        .filter((e) => e.status === 'unbaselined')
        .map((e) => e.fileName)
        .join(', ');
      return `Unbaselined runtime artifact(s) detected (${unbaselinedFiles || 'managed binaries'}). Record a baseline to enforce tamper detection.`;
    }

    if (overallStatus === 'not_installed') {
      return 'No managed Mintlayer binaries or watchdog script installed yet.';
    }

    return 'Runtime binary integrity verification pending.';
  }

  private async maybeEmitMismatchAlert(statusSnapshot: BinaryIntegrityStatus): Promise<void> {
    if (statusSnapshot.status !== 'mismatch') return;
    if (this.mismatchAlertNotified) return;
    this.mismatchAlertNotified = true;
    if (!this.onMismatchAlert) return;
    try {
      await Promise.resolve(this.onMismatchAlert(cloneStatus(statusSnapshot)));
    } catch (err) {
      this.log?.(
        'security',
        'Binary Integrity Mismatch Alert Callback Error',
        err instanceof Error ? err.message : String(err),
        'warning'
      );
    }
  }

  private async runVerifyAllBinaries(opts?: {
    suppressAlert?: boolean;
    bypassManifestCache?: boolean;
  }): Promise<BinaryIntegrityStatus> {
    const nowIso = new Date().toISOString();
    const manifestLoad = this.loadManifestFromDisk(!(opts?.bypassManifestCache === true));
    const manifestTampered = manifestLoad.state === 'tampered';
    const manifestPayload = manifestLoad.state === 'valid' ? manifestLoad.payload : null;
    const manifestSealedWithDpapi =
      manifestLoad.state === 'valid' ? manifestLoad.dpapiSealed : false;

    // Upgrade legacy null-entropy DPAPI manifest transparently if present on win32
    if (manifestLoad.state === 'valid' && manifestLoad.usedLegacyNullEntropy) {
      this.persistManifestToDisk(manifestLoad.payload);
    }

    let runningMap: Record<string, string | null> = {
      node_daemon: null,
      wallet_rpc_daemon: null,
    };
    try {
      const probed = await this.resolveRunningProcessesImpl();
      if (probed && typeof probed === 'object') {
        runningMap = probed;
      }
    } catch {
      // Non-fatal: continue with on-disk SHA-256 verification
    }

    const entries: BinaryIntegrityEntry[] = [];
    for (const kind of ARTIFACT_ORDER) {
      const manifestRec = manifestPayload?.entries[kind] ?? null;
      const onDisk = this.resolveArtifactOnDisk(kind);
      let observedSha256: string | null = null;
      if (onDisk.diskPath) {
        try {
          observedSha256 = await computeFileSha256Hex(onDisk.diskPath);
        } catch {
          observedSha256 = null;
        }
      }

      const runningInfo =
        kind === 'watchdog_script'
          ? {
              runningExePath: null,
              runningExeSha256: null,
              runningPathMatchesDisk: null,
              runningPathConfinedToBinRoot: null,
            }
          : await this.inspectRunningDaemon(
              kind,
              lookupRunningPathForKind(runningMap, kind),
              onDisk.diskPath,
              observedSha256
            );

      const entry = evaluateBinaryIntegrityEntry({
        kind,
        fileName: onDisk.diskPath ? onDisk.fileName : (manifestRec?.fileName ?? onDisk.fileName),
        expectedSha256: manifestRec?.sha256 ?? null,
        observedSha256,
        diskPath: onDisk.diskPath,
        runningExePath: runningInfo.runningExePath,
        runningExeSha256: runningInfo.runningExeSha256,
        runningPathMatchesDisk: runningInfo.runningPathMatchesDisk,
        runningPathConfinedToBinRoot: runningInfo.runningPathConfinedToBinRoot,
        confinementViolation: onDisk.confinementViolation,
        manifestTampered,
        version: manifestRec?.version ?? null,
      });
      entries.push(entry);
    }

    const mismatchedFiles: string[] = [];
    if (manifestTampered) {
      mismatchedFiles.push(BINARY_MANIFEST_FILE_NAME);
    }
    for (const entry of entries) {
      if (entry.status === 'mismatch' && !mismatchedFiles.includes(entry.fileName)) {
        mismatchedFiles.push(entry.fileName);
      }
    }

    let overallStatus: BinaryIntegrityStatusLevel;
    if (manifestTampered || mismatchedFiles.length > 0) {
      overallStatus = 'mismatch';
    } else if (entries.some((e) => e.status === 'unbaselined')) {
      overallStatus = 'unbaselined';
    } else if (entries.some((e) => e.status === 'verified')) {
      overallStatus = 'verified';
    } else if (entries.every((e) => e.status === 'not_installed')) {
      overallStatus = 'not_installed';
    } else {
      overallStatus = 'unverified';
    }

    const summary =
      manifestTampered && manifestLoad.state === 'tampered'
        ? `CRITICAL: Binary integrity manifest (${BINARY_MANIFEST_FILE_NAME}) failed authentication (${manifestLoad.reason}). ${this.config.enabled && this.config.enforcePreOpGate ? 'Sensitive operations are blocked (fail-closed) until verified.' : ''}`
        : this.buildSummary(overallStatus, entries, mismatchedFiles, manifestSealedWithDpapi);

    this.lastStatus = {
      config: { ...this.config },
      status: overallStatus,
      manifestSealedWithDpapi,
      baselineRecordedAt: manifestPayload?.recordedAt ?? null,
      entries,
      mismatchedFiles,
      lastVerifiedAt: nowIso,
      lastBlockedOperation: this.lastBlockedOperation,
      lastBlockedAt: this.lastBlockedAt,
      summary: summary.trim(),
    };

    if (overallStatus === 'mismatch') {
      if (!opts?.suppressAlert && !this.mismatchAlertNotified) {
        this.log?.(
          'security',
          `CRITICAL: Binary Integrity Mismatch (${mismatchedFiles.join(', ')})`,
          this.lastStatus.summary,
          'critical'
        );
        await this.maybeEmitMismatchAlert(this.lastStatus);
      }
    } else {
      // Reset notification latch cleanly whenever verification is no longer in mismatch
      this.mismatchAlertNotified = false;
    }

    return this.getStatus();
  }

  /**
   * Re-hashes all monitored on-disk binaries/scripts and verifies running daemon paths against
   * the authenticated manifest. Deduplicates `onMismatchAlert` on transition into `'mismatch'`
   * and resets the alert latch once verified cleanly.
   */
  public async verifyAllBinaries(): Promise<BinaryIntegrityStatus> {
    return this.runVerifyAllBinaries({ suppressAlert: false });
  }

  /**
   * Hashes all currently present confined binaries/scripts, writes the DPAPI-sealed manifest
   * (or HMAC-authenticated manifest on non-Windows), resets the mismatch notification latch,
   * runs `verifyAllBinaries()`, and returns the fresh verified status.
   */
  public async baselineCurrentBinaries(opts?: {
    version?: string | null;
    confirmOverwrite?: boolean;
  }): Promise<BinaryIntegrityStatus> {
    const existingLoad = this.loadManifestFromDisk(false);
    if (opts?.confirmOverwrite === false && existingLoad.state !== 'missing') {
      this.log?.(
        'security',
        'Skipped binary integrity baseline overwrite (confirmOverwrite=false)',
        'Existing binary-integrity-manifest.json was preserved because confirmOverwrite was explicitly set to false.',
        'warning'
      );
      return this.verifyAllBinaries();
    }

    const nowIso = new Date().toISOString();
    const newEntries: BinaryIntegrityManifestPayload['entries'] = {};
    let hashedCount = 0;

    for (const kind of ARTIFACT_ORDER) {
      const onDisk = this.resolveArtifactOnDisk(kind);
      if (onDisk.confinementViolation || !onDisk.diskPath) continue;
      try {
        const sha256 = await computeFileSha256Hex(onDisk.diskPath);
        newEntries[kind] = {
          fileName: onDisk.fileName,
          sha256,
          version: kind === 'watchdog_script' ? null : (opts?.version ?? null),
          recordedAt: nowIso,
        };
        hashedCount += 1;
      } catch (err) {
        this.log?.(
          'security',
          `Failed hashing ${onDisk.fileName} during binary baseline`,
          err instanceof Error ? err.message : String(err),
          'warning'
        );
      }
    }

    if (hashedCount === 0) {
      this.log?.(
        'security',
        'Binary integrity baseline skipped — no managed binaries installed yet',
        'Install Mintlayer Core binaries in the managed bin directory or export ml-poolops-watchdog.ps1 before recording a SHA-256 baseline.',
        'info'
      );
      return this.verifyAllBinaries();
    }

    const payload: BinaryIntegrityManifestPayload = {
      version: 1,
      recordedAt: nowIso,
      entries: newEntries,
    };

    const persisted = this.persistManifestToDisk(payload);
    if (!persisted.ok) {
      this.log?.(
        'security',
        'Failed to seal binary integrity manifest',
        persisted.error || 'Could not persist binary-integrity-manifest.json.',
        'critical'
      );
      return this.verifyAllBinaries();
    }

    // Reset notification latch before verifying freshly recorded baseline
    this.mismatchAlertNotified = false;
    const verifiedStatus = await this.runVerifyAllBinaries({
      suppressAlert: false,
      bypassManifestCache: true,
    });

    this.log?.(
      'security',
      `Recorded ${persisted.dpapiSealed ? 'DPAPI-sealed' : 'HMAC-authenticated'} binary integrity baseline (${hashedCount} artifact${hashedCount === 1 ? '' : 's'})`,
      Object.values(newEntries)
        .map((e) => `${e.fileName}=${e.sha256.slice(0, 12)}...`)
        .join(', '),
      'success'
    );

    return verifiedStatus;
  }

  /**
   * Records a cryptographically verified SHA-256 hash for a single managed artifact (for example,
   * invoked automatically when `ConfigUpdateEngine` verifies a downloaded Core binary).
   * Refuses to silently overwrite a corrupted/tampered manifest on disk.
   */
  public recordVerifiedBinaryHash(
    kind: BinaryIntegrityArtifactKind,
    sha256: string,
    fileName?: string,
    version?: string | null
  ): BinaryIntegrityStatus {
    if (!VALID_ARTIFACT_KINDS.has(kind)) {
      this.log?.(
        'security',
        'Rejected invalid binary integrity artifact kind',
        `Unsupported artifact kind: ${String(kind)}`,
        'warning'
      );
      return this.getStatus();
    }

    const normalizedHash = normalizeSha256Hex(sha256);
    if (!normalizedHash) {
      this.log?.(
        'security',
        `Rejected invalid SHA-256 hash for ${kind}`,
        'Expected a 64-character hexadecimal SHA-256 digest.',
        'warning'
      );
      return this.getStatus();
    }

    const existingLoad = this.loadManifestFromDisk(false);
    if (existingLoad.state === 'tampered') {
      // Fail closed: never allow an automatic hook to silently overwrite a tampered manifest
      this.lastStatus = this.buildInitialStatus(existingLoad);
      this.log?.(
        'security',
        'Refused automatic manifest update over corrupted/tampered manifest',
        `Cannot record hash for ${kind} because ${BINARY_MANIFEST_FILE_NAME} failed authentication (${existingLoad.reason}). Explicitly re-baseline after investigating.`,
        'critical'
      );
      return this.getStatus();
    }

    const nowIso = new Date().toISOString();
    const safeFileName =
      typeof fileName === 'string' && fileName.trim().length > 0
        ? path.basename(fileName.trim())
        : defaultFileNameForKind(kind);

    const existingEntries = existingLoad.state === 'valid' ? { ...existingLoad.payload.entries } : {};
    const prevRec = existingEntries[kind];
    existingEntries[kind] = {
      fileName: safeFileName,
      sha256: normalizedHash,
      version: version !== undefined ? version : (prevRec?.version ?? null),
      recordedAt: nowIso,
    };

    const nextPayload: BinaryIntegrityManifestPayload = {
      version: 1,
      recordedAt: nowIso,
      entries: existingEntries,
    };

    const persisted = this.persistManifestToDisk(nextPayload);
    if (!persisted.ok) {
      this.log?.(
        'security',
        `Failed to seal verified SHA-256 for ${safeFileName}`,
        persisted.error || 'Manifest persistence failed.',
        'critical'
      );
      return this.getStatus();
    }

    // Update in-memory entry view without falsely reporting 'verified' unless observedSha256 already matches
    const updatedEntries = this.lastStatus.entries.map((entry) => {
      if (entry.kind !== kind) return { ...entry };
      const matchesObserved =
        entry.observedSha256 !== null && timingSafeHexEqual(entry.observedSha256, normalizedHash);
      const runningConflict = entry.runningProcessMatches === false;
      const nextEntryStatus: BinaryIntegrityStatusLevel = runningConflict
        ? 'mismatch'
        : matchesObserved
          ? 'verified'
          : 'unverified';
      return {
        ...entry,
        fileName: safeFileName,
        expectedSha256: normalizedHash,
        version: existingEntries[kind]?.version ?? null,
        status: nextEntryStatus,
        detail: matchesObserved && !runningConflict
          ? `Recorded verified SHA-256 baseline (${normalizedHash.slice(0, 12)}...) matching on-disk ${safeFileName}.`
          : `Recorded verified SHA-256 baseline (${normalizedHash.slice(0, 12)}...) for ${safeFileName}; awaiting on-disk verification pass.`,
      };
    });

    const mismatchedFiles = updatedEntries
      .filter((e) => e.status === 'mismatch')
      .map((e) => e.fileName);

    let overallStatus: BinaryIntegrityStatusLevel;
    if (mismatchedFiles.length > 0) {
      overallStatus = 'mismatch';
    } else if (updatedEntries.some((e) => e.status === 'unbaselined')) {
      overallStatus = 'unbaselined';
    } else if (
      updatedEntries.some((e) => e.status === 'verified') &&
      !updatedEntries.some((e) => e.status === 'unverified')
    ) {
      overallStatus = 'verified';
    } else {
      overallStatus = 'unverified';
    }

    if (overallStatus !== 'mismatch') {
      this.mismatchAlertNotified = false;
    }

    this.lastStatus = {
      ...this.lastStatus,
      config: { ...this.config },
      status: overallStatus,
      manifestSealedWithDpapi: persisted.dpapiSealed,
      baselineRecordedAt: nowIso,
      entries: updatedEntries,
      mismatchedFiles,
      summary: this.buildSummary(
        overallStatus,
        updatedEntries,
        mismatchedFiles,
        persisted.dpapiSealed
      ),
    };

    this.log?.(
      'security',
      `Recorded verified SHA-256 baseline for ${safeFileName}`,
      `SHA-256 ${normalizedHash.slice(0, 16)}... sealed in ${BINARY_MANIFEST_FILE_NAME} (${persisted.dpapiSealed ? 'DPAPI' : 'HMAC'}).`,
      'success'
    );

    return this.getStatus();
  }

  /**
   * Pre-operation security gate (called before staking start, pool creation/decommission,
   * reward sweeps, or wallet unlocks).
   *
   * Fail-closed ONLY when `config.enabled && config.enforcePreOpGate && status.status === 'mismatch'`.
   * Allows `'unbaselined'` and `'not_installed'` states without bricking the operator while
   * surfacing an honest advisory reason.
   */
  public async assertPreOpIntegrity(operationName: string): Promise<PreOpIntegrityResult> {
    const cleanOp = String(operationName || 'sensitive_operation').trim() || 'sensitive_operation';
    const verified = await this.runVerifyAllBinaries({ suppressAlert: true });

    if (verified.status === 'mismatch') {
      if (this.config.enabled && this.config.enforcePreOpGate) {
        const blockedAt = new Date().toISOString();
        this.lastBlockedOperation = cleanOp;
        this.lastBlockedAt = blockedAt;
        this.lastStatus = {
          ...this.lastStatus,
          lastBlockedOperation: cleanOp,
          lastBlockedAt: blockedAt,
        };
        const snapshot = this.getStatus();
        const reason = `Blocked ${cleanOp}: runtime binary integrity mismatch detected (${snapshot.mismatchedFiles.join(', ') || 'binary-integrity-manifest.json'}). Verify or reinstall official Mintlayer binaries and re-baseline before retrying.`;

        this.log?.('security', `Blocked ${cleanOp} (Binary Integrity Gate)`, reason, 'critical');
        await this.maybeEmitMismatchAlert(snapshot);
        return {
          allowed: false,
          reason,
          status: snapshot,
        };
      }

      if (this.config.enabled) {
        this.log?.(
          'security',
          `Binary integrity mismatch observed during ${cleanOp} (Pre-Op Gate OFF)`,
          `Mismatched artifacts: ${verified.mismatchedFiles.join(', ')}. Operation allowed only because enforcePreOpGate is disabled.`,
          'warning'
        );
        await this.maybeEmitMismatchAlert(verified);
      }

      return {
        allowed: true,
        reason: `Binary integrity mismatch detected (${verified.mismatchedFiles.join(', ')}), but pre-op gate enforcement is disabled.`,
        status: verified,
      };
    }

    if (verified.status === 'unbaselined') {
      return {
        allowed: true,
        reason:
          'No binary integrity baseline recorded yet — operation allowed; record a baseline in Security & Protection to enforce tamper detection.',
        status: verified,
      };
    }

    return {
      allowed: true,
      status: verified,
    };
  }
}
