import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AutoFillPoolSelection,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type LaunchThresholdPreset,
  type PcResourceGuardState,
  type PersistedSafeguardsPreferences,
  type PoolWalletRegistryState,
  type ResourceGuardScalingTier,
  type RewardStrategyMode,
  type StakingPool,
  type StorageIsolationInfo,
  type UnbondingMaturityLock,
  type UpsPowerGuardConfig,
  type WalletRpcAuthMode,
  type WatchdogConfig,
} from '../shared/types.ts';

let cachedCurrentUserSid: string | null = null;
let lastWhoamiFailureAtMs = 0;
const WHOAMI_RETRY_BACKOFF_MS = 5_000;
const securedWindowsDirs = new Set<string>();

export const WINDOWS_USER_SID_REGEX = /\b(S-1-(?:5|12)-\d+(?:-\d+)+)\b/;
const STRICT_WINDOWS_ROOT_REGEX = /^[A-Za-z]:\\Windows$/i;
const SINGLE_SEGMENT_DRIVE_DIR_REGEX = /^[A-Za-z]:\\[^\\<>:"/|?*]+$/;

const SENSITIVE_CHILD_ENV_KEY_RE =
  /^(?:ML_DESKTOP_SESSION_TOKEN|MINTLAYER_(?:(?:NODE|WALLET)_)?RPC_(?:USER|PASS|PASSWORD))$/i;

/**
 * P-8: Builds a scrubbed child-process environment that strips ML_DESKTOP_SESSION_TOKEN and
 * all MINTLAYER_*_RPC_USER/PASS/PASSWORD secrets so spawned OS helpers (powershell.exe,
 * icacls.exe, whoami.exe) and detached Mintlayer daemons never inherit ambient RPC passwords.
 */
export function buildSanitizedChildEnv(
  extraEnv?: Record<string, string | undefined>,
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (typeof val !== 'string') continue;
    if (SENSITIVE_CHILD_ENV_KEY_RE.test(key)) continue;
    clean[key] = val;
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (typeof val === 'string') {
        clean[key] = val;
      }
    }
  }
  return clean;
}

export function resolveSafeWindowsSystemRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const candidates = [env.SystemRoot, env.WINDIR];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('..') || trimmed.startsWith('\\\\')) continue;
    const normalized = path.win32.normalize(trimmed).replace(/[\\/]+$/, '');
    if (STRICT_WINDOWS_ROOT_REGEX.test(normalized)) {
      if (platform !== 'win32') return normalized;
      try {
        const icacls = path.win32.join(normalized, 'System32', 'icacls.exe');
        if (fs.existsSync(icacls) && fs.statSync(icacls).isFile()) {
          return normalized;
        }
      } catch {
        // Fall through to next candidate or safe default
      }
      continue;
    }
    if (platform === 'win32' && SINGLE_SEGMENT_DRIVE_DIR_REGEX.test(normalized)) {
      try {
        const icacls = path.win32.join(normalized, 'System32', 'icacls.exe');
        const kernel = path.win32.join(normalized, 'System32', 'kernel32.dll');
        if (
          fs.existsSync(icacls) &&
          fs.statSync(icacls).isFile() &&
          fs.existsSync(kernel) &&
          fs.statSync(kernel).isFile()
        ) {
          return normalized;
        }
      } catch {
        // Reject unverified directory
      }
    }
  }
  return 'C:\\Windows';
}

export function resolveSystem32Binary(relativePath: string): string {
  const sysRoot = resolveSafeWindowsSystemRoot();
  const system32Root = path.win32.join(sysRoot, 'System32');
  const cleanRel = String(relativePath || '').trim().replace(/^[/\\]+/, '');
  const resolved = path.win32.resolve(system32Root, cleanRel);
  if (!isPathInside(resolved, system32Root, 'win32')) {
    throw new Error(`Refused System32 binary path outside System32: ${relativePath}`);
  }
  return resolved;
}

export function parseWindowsUserSid(rawOutput: string): string | null {
  const match = WINDOWS_USER_SID_REGEX.exec(rawOutput || '');
  return match ? match[1] : null;
}

export function resetWindowsUserSidCache(): void {
  cachedCurrentUserSid = null;
  lastWhoamiFailureAtMs = 0;
}

function resolveCurrentWindowsUserSid(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedCurrentUserSid) return cachedCurrentUserSid;
  if (lastWhoamiFailureAtMs > 0 && Date.now() - lastWhoamiFailureAtMs < WHOAMI_RETRY_BACKOFF_MS) {
    return null;
  }
  try {
    const whoamiExe = resolveSystem32Binary('whoami.exe');
    const out = execFileSync(whoamiExe, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: buildSanitizedChildEnv(),
    });
    const parsedSid = parseWindowsUserSid(out);
    if (parsedSid) {
      cachedCurrentUserSid = parsedSid;
      lastWhoamiFailureAtMs = 0;
      return parsedSid;
    }
    lastWhoamiFailureAtMs = Date.now();
    console.warn(
      '[LocalUserDataStore] whoami.exe returned unparseable SID output; NTFS ACL hardening will retry shortly.'
    );
    return null;
  } catch (err) {
    lastWhoamiFailureAtMs = Date.now();
    console.warn(
      '[LocalUserDataStore] Transient whoami.exe failure while resolving Windows SID; NTFS ACL hardening will retry:',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/**
 * Applies current-user-only NTFS inheritance ACLs on Windows 11 using language-neutral SIDs
 * (*S-1-5-18 SYSTEM, *S-1-5-32-544 Administrators, and *<CurrentUserSID>, including both
 * local/domain S-1-5-* and Microsoft Entra ID / Azure AD S-1-12-* accounts) so other local
 * OS accounts on a shared PC cannot read user-profile.json, companion-interop.json, or RPC cookies.
 */
export function hardenWindowsDirectoryAcl(dirPath: string): void {
  if (process.platform !== 'win32' || !dirPath) return;
  try {
    const resolved = path.resolve(dirPath);
    const normKey = resolved.toLowerCase();
    if (securedWindowsDirs.has(normKey)) return;
    if (!fs.existsSync(resolved)) return;
    const sid = resolveCurrentWindowsUserSid();
    if (!sid) return;
    const icaclsExe = resolveSystem32Binary('icacls.exe');
    execFileSync(
      icaclsExe,
      [
        resolved,
        '/inheritance:r',
        '/grant:r',
        `*${sid}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
      ],
      {
        timeout: 4000,
        windowsHide: true,
        stdio: 'ignore',
        env: buildSanitizedChildEnv(),
      }
    );
    securedWindowsDirs.add(normKey);
  } catch {
    // Non-fatal in restricted or sandboxed environments
  }
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback brief wait when SharedArrayBuffer is unavailable
    }
  }
}

/**
 * Shared atomic JSON writer with 0o600 permissions, fsync durability, NTFS directory ACL
 * hardening, and Windows AV/lock rename retry. Used across vault, companion, config, and
 * maintenance-window persistence.
 */
export function writeJsonAtomically(
  filePath: string,
  payload: unknown,
  label = 'json-file'
): boolean {
  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${uniqueSuffix}.tmp`;
  let fd: number | null = null;
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    hardenWindowsDirectoryAcl(dir);
    const jsonStr = JSON.stringify(payload, null, 2);
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, jsonStr, { encoding: 'utf8' });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return true;
      } catch (err) {
        lastErr = err;
        const code = (err as { code?: string })?.code || '';
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 5) {
          sleepSyncMs(25 * attempt);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    console.error(
      `[LocalUserDataStore] Atomic write failed for ${label} (${path.basename(filePath)}):`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/**
 * Strict Local User-Data Storage Separation (`%LOCALAPPDATA%\ML-PoolOps\user-data\`)
 *
 * Ensures all personal wallet addresses, Pool & Wallet Registry records, RPC cookie references,
 * user thresholds, and pool activity logs live strictly inside the signed-in user's OS profile
 * folder — NEVER inside the application installation or source repository directory.
 */

export interface PersistedUserProfile {
  schemaVersion: 1;
  updatedAt: string;
  mainWalletDepositAddress: string;
  coldDecommissionAddress: string;
  rewardStrategyMode?: RewardStrategyMode;
  maxPoolCap?: number;
  sweepThresholdMl?: number;
  harvestThresholdMl?: number;
  harvestPreset?: HarvestThresholdPreset;
  harvestCustomUsdAnchor?: number | null;
  customLaunchThresholdMl?: number;
  launchSelfDelegationMl?: number;
  launchPreset?: LaunchThresholdPreset;
  launchSelfCustomUsdAnchor?: number | null;
  launchBehavior?: 'auto_launch' | 'manual_hold';
  autoLaunchConfirmedAt?: string | null;
  autoLaunchPausedReason?: string | null;
  autoAdjustWithPrice?: boolean;
  manualBaseMlUsdPrice?: number | null;
  autoFillTargetSaturationPct?: number;
  autoFillPoolSelection?: AutoFillPoolSelection;
  autoFillTargetPoolId?: string | null;
  autoFillMinBatchMl?: number;
  autoFillTotalStakedMl?: number;
  autoTrimExcessSelfDelegationEnabled?: boolean;
  autoTrimThresholdMl?: number;
  autoTrimTotalTrimmedMl?: number;
  autoTrimLastTrimmedAt?: string | null;
  globalConfigDefaults?: {
    defaultPledgeMl?: number;
    defaultSelfDelegationMl?: number;
    defaultCostPerBlockMl?: number;
    defaultMarginRatioPct?: number;
    defaultOversaturationThresholdPct?: number;
    defaultHoldPolicy?: HoldDurationOption;
    targetMonthlyProfitMl?: number;
  };
  watchdogConfig?: WatchdogConfig;
  resourceGuardConfig?: Partial<PcResourceGuardState['config']>;
  safeguards?: PersistedSafeguardsPreferences;
  authMode?: WalletRpcAuthMode;
  upsPower?: UpsPowerGuardConfig;
  daemonDesiredRunning?: boolean;
}

export interface ManagedDaemonsRecord {
  nodePid: number | null;
  walletPid: number | null;
  nodeExe: string | null;
  walletExe: string | null;
  updatedAt: string;
}

export interface PersistedActivityRecord {
  updatedAt: string;
  totalAuditEvents: number;
  recentSummaries: Array<{
    id: string;
    timestamp: string;
    category: string;
    summary: string;
    severity: string;
  }>;
}

export function isPathInside(
  candidatePath: string,
  parentDir: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolvedCandidate =
    platform === process.platform
      ? path.resolve(candidatePath)
      : pathApi.resolve(candidatePath);
  const resolvedParent =
    platform === process.platform
      ? path.resolve(parentDir)
      : pathApi.resolve(parentDir);

  const normalizedCandidate =
    platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const normalizedParent =
    platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent;

  if (normalizedCandidate === normalizedParent) return true;
  const sep = platform === 'win32' ? '\\' : path.sep;
  const prefix = normalizedParent.endsWith(sep)
    ? normalizedParent
    : `${normalizedParent}${sep}`;
  return normalizedCandidate.startsWith(prefix);
}

function parsePersistedResourceGuardConfig(
  raw: unknown
): Partial<PcResourceGuardState['config']> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<PcResourceGuardState['config']> = {};
  if (typeof obj.belowNormalDuringSync === 'boolean') {
    out.belowNormalDuringSync = obj.belowNormalDuringSync;
  }
  if (typeof obj.lowDiskBrakeEnabled === 'boolean') {
    out.lowDiskBrakeEnabled = obj.lowDiskBrakeEnabled;
  }
  if (typeof obj.autoQuiesceOnCriticalDisk === 'boolean') {
    out.autoQuiesceOnCriticalDisk = obj.autoQuiesceOnCriticalDisk;
  }
  const validTiers: ResourceGuardScalingTier[] = [
    'conservative',
    'balanced',
    'high_capacity',
    'unrestricted',
  ];
  if (typeof obj.scalingTier === 'string' && validTiers.includes(obj.scalingTier as ResourceGuardScalingTier)) {
    out.scalingTier = obj.scalingTier as ResourceGuardScalingTier;
    out.autoEnforceHardwareLimit = out.scalingTier !== 'unrestricted';
  } else if (typeof obj.autoEnforceHardwareLimit === 'boolean') {
    out.autoEnforceHardwareLimit = obj.autoEnforceHardwareLimit;
    out.scalingTier = obj.autoEnforceHardwareLimit ? 'conservative' : 'unrestricted';
  }
  if (out.scalingTier === 'unrestricted') {
    out.lowDiskBrakeEnabled = true;
  }
  if (typeof obj.customPoolCap === 'number' && Number.isFinite(obj.customPoolCap)) {
    out.customPoolCap = Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(obj.customPoolCap)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePersistedSafeguardsPreferences(
  raw: unknown
): PersistedSafeguardsPreferences | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: PersistedSafeguardsPreferences = {};
  if (typeof obj.clockAutoSyncEnabled === 'boolean') {
    out.clockAutoSyncEnabled = obj.clockAutoSyncEnabled;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePersistedUpsPowerConfig(raw: unknown): UpsPowerGuardConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasAny =
    typeof obj.criticalPowerThresholdPct === 'number' ||
    typeof obj.criticalRuntimeMinutes === 'number' ||
    typeof obj.autoQuiesceOnCriticalPower === 'boolean';
  if (!hasAny) return undefined;

  const out: UpsPowerGuardConfig = {
    criticalPowerThresholdPct:
      typeof obj.criticalPowerThresholdPct === 'number' &&
      Number.isFinite(obj.criticalPowerThresholdPct)
        ? Math.max(5, Math.min(50, Math.round(obj.criticalPowerThresholdPct)))
        : 15,
    autoQuiesceOnCriticalPower:
      typeof obj.autoQuiesceOnCriticalPower === 'boolean' ? obj.autoQuiesceOnCriticalPower : true,
  };
  if (
    typeof obj.criticalRuntimeMinutes === 'number' &&
    Number.isFinite(obj.criticalRuntimeMinutes)
  ) {
    out.criticalRuntimeMinutes = Math.max(1, Math.min(60, Math.round(obj.criticalRuntimeMinutes)));
  }
  return out;
}

function parsePersistedWatchdogConfig(raw: unknown): WatchdogConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.autoResumeAfterReboot !== 'boolean' &&
    typeof obj.keepPcAwakeWhileStaking !== 'boolean' &&
    typeof obj.minimizeToTrayOnClose !== 'boolean'
  ) {
    return undefined;
  }

  return {
    autoResumeAfterReboot:
      typeof obj.autoResumeAfterReboot === 'boolean' ? obj.autoResumeAfterReboot : true,
    keepPcAwakeWhileStaking:
      typeof obj.keepPcAwakeWhileStaking === 'boolean' ? obj.keepPcAwakeWhileStaking : true,
    minimizeToTrayOnClose:
      typeof obj.minimizeToTrayOnClose === 'boolean' ? obj.minimizeToTrayOnClose : true,
  };
}

export class LocalUserDataStore {
  public readonly appDir: string;
  public readonly userDataDir: string;
  public readonly rpcDataDir: string;
  public readonly isOutsideAppDir: boolean;
  public readonly storageDegraded: boolean;
  public readonly storageDegradedWarning: string | null;
  private persistedLedgerIds: Set<string> | null = null;
  private persistedLedgerPath: string | null = null;

  constructor(appDir = process.cwd()) {
    this.appDir = path.resolve(appDir);
    const resolvedDir = this.resolveIsolatedUserDataDir();
    this.userDataDir = resolvedDir.dir;
    this.storageDegraded = resolvedDir.degraded;
    this.storageDegradedWarning = resolvedDir.warning;
    this.rpcDataDir = this.resolveConfinedPath('rpc');
    this.isOutsideAppDir = !isPathInside(this.userDataDir, this.appDir);

    // Prepare isolated local profile directories on startup (never inside appDir)
    if (this.isOutsideAppDir) {
      try {
        fs.mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(this.rpcDataDir, { recursive: true, mode: 0o700 });
        hardenWindowsDirectoryAcl(this.userDataDir);
        hardenWindowsDirectoryAcl(this.rpcDataDir);
      } catch {
        // Non-fatal in read-only sandbox environments; isolation metadata remains valid
      }
    }
  }

  private resolveIsolatedUserDataDir(): { dir: string; degraded: boolean; warning: string | null } {
    const envOverride = process.env.ML_POOLOPS_USER_DATA_DIR?.trim();
    if (envOverride) {
      const candidate = path.resolve(envOverride);
      if (!isPathInside(candidate, this.appDir)) {
        return { dir: candidate, degraded: false, warning: null };
      }
      console.warn(
        `[LocalUserDataStore] Ignored ML_POOLOPS_USER_DATA_DIR inside application directory (${candidate}); falling back to persistent user profile storage.`
      );
    }

    const persistentCandidates: string[] = [];
    if (process.platform === 'win32') {
      const localAppData =
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      persistentCandidates.push(path.resolve(localAppData, 'ML-PoolOps', 'user-data'));
      persistentCandidates.push(path.resolve(localAppData, 'ML-PoolOps-UserData', 'user-data'));
      if (process.env.APPDATA?.trim()) {
        persistentCandidates.push(path.resolve(process.env.APPDATA.trim(), 'ML-PoolOps', 'user-data'));
      }
      persistentCandidates.push(path.resolve(os.homedir(), '.ml-poolops-user-data'));
    } else if (process.platform === 'darwin') {
      persistentCandidates.push(
        path.resolve(os.homedir(), 'Library', 'Application Support', 'ML-PoolOps', 'user-data')
      );
      persistentCandidates.push(path.resolve(os.homedir(), '.ml-poolops-user-data'));
    } else {
      const xdgData =
        process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
      persistentCandidates.push(path.resolve(xdgData, 'ML-PoolOps', 'user-data'));
      persistentCandidates.push(path.resolve(os.homedir(), '.ml-poolops-user-data'));
    }

    for (let i = 0; i < persistentCandidates.length; i += 1) {
      const candidate = persistentCandidates[i];
      if (!isPathInside(candidate, this.appDir)) {
        if (i > 0) {
          console.warn(
            `[LocalUserDataStore] Primary user-data path overlapped appDir (${this.appDir}); using deterministic persistent fallback (${candidate}) instead of temp storage.`
          );
        }
        return { dir: candidate, degraded: false, warning: null };
      }
    }

    // Last-resort safeguard if the entire user home directory overlaps appDir: never fail silently
    const degradedDir = path.resolve(os.tmpdir(), 'ML-PoolOps', 'user-data');
    const warning =
      `Degraded temporary user-data fallback (${degradedDir}) active because all persistent profile directories overlap appDir (${this.appDir}). Move ML-PoolOps outside your user profile root or set ML_POOLOPS_USER_DATA_DIR to prevent Windows Storage Sense from purging user-profile.json or mainnet-pools.json.`;
    console.error(`[LocalUserDataStore] CRITICAL: ${warning}`);
    return { dir: degradedDir, degraded: true, warning };
  }

  private resolveConfinedPath(filename: string): string {
    const cleanName = path.basename(filename);
    const target = path.resolve(this.userDataDir, cleanName);
    if (!isPathInside(target, this.userDataDir)) {
      throw new Error(`Refused path outside isolated user-data directory: ${filename}`);
    }
    return target;
  }

  private writeJsonAtomically(filePath: string, payload: unknown, label: string): boolean {
    if (!this.isOutsideAppDir) return false;
    return writeJsonAtomically(filePath, payload, label);
  }

  public getLedgerFilePath(): string {
    const ledgerDir = this.resolveConfinedPath('ledger');
    if (this.isOutsideAppDir) {
      fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
      hardenWindowsDirectoryAcl(ledgerDir);
    }
    const target = path.resolve(ledgerDir, 'rewards.jsonl');
    if (!isPathInside(target, ledgerDir)) {
      throw new Error('Refused ledger path outside confined ledger directory.');
    }
    return target;
  }

  public appendTaxLedgerEvents(events: Array<Record<string, unknown>>): void {
    if (!this.isOutsideAppDir || !Array.isArray(events) || events.length === 0) return;
    try {
      const filePath = this.getLedgerFilePath();
      if (this.persistedLedgerIds === null || this.persistedLedgerPath !== filePath) {
        const ids = new Set<string>();
        if (fs.existsSync(filePath)) {
          const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
          for (const line of lines) {
            try {
              const parsed = JSON.parse(line) as { id?: unknown };
              if (typeof parsed.id === 'string') ids.add(parsed.id);
            } catch {}
          }
        }
        this.persistedLedgerIds = ids;
        this.persistedLedgerPath = filePath;
      }

      const newLines: string[] = [];
      const pendingIds: string[] = [];
      for (const ev of events) {
        // Strictly persist Mainnet ML events only — never pollute rewards.jsonl with synthetic simML rows
        if (ev.unit === 'simML') continue;
        const id = typeof ev.id === 'string' ? ev.id : '';
        if (id && this.persistedLedgerIds.has(id)) continue;
        if (id) pendingIds.push(id);
        newLines.push(JSON.stringify(ev));
      }
      if (newLines.length > 0) {
        fs.appendFileSync(filePath, newLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
        for (const id of pendingIds) {
          this.persistedLedgerIds.add(id);
        }
      }
    } catch (err) {
      console.error(
        '[LocalUserDataStore] Failed to append tax ledger events:',
        err instanceof Error ? err.message : err
      );
    }
  }

  public removeTaxLedgerEventByTxHash(txHash: string): boolean {
    return this.removeEvictedHarvestTaxEvent({ txHash });
  }

  public removeEvictedStakeTaxEvent(txHash: string | null | undefined): boolean {
    if (!this.isOutsideAppDir) return false;
    const cleanHash = (txHash || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanHash)) return false;
    let tmpPath: string | null = null;
    try {
      const filePath = this.getLedgerFilePath();
      if (!fs.existsSync(filePath)) return false;
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      const kept: string[] = [];
      const nextIds = new Set<string>();
      let removed = false;
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const rowHash = typeof parsed?.txHash === 'string' ? parsed.txHash.trim().toLowerCase() : '';
          if (rowHash === cleanHash && parsed?.eventType === 'delegation_stake') {
            removed = true;
            continue;
          }
          if (typeof parsed?.id === 'string') nextIds.add(parsed.id);
          kept.push(line);
        } catch {
          // Drop unparseable corrupt lines during compaction
        }
      }
      if (!removed) return false;
      tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, filePath);
      tmpPath = null;
      this.persistedLedgerIds = nextIds;
      this.persistedLedgerPath = filePath;
      return true;
    } catch {
      if (tmpPath) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      return false;
    }
  }

  public removeEvictedUnstakeTaxEvent(opts: {
    txHash?: string | null;
    poolLabel?: string;
    amountMl?: number;
    startedAt?: string | null;
  }): boolean {
    if (!this.isOutsideAppDir) return false;
    const cleanHash = (opts.txHash || '').trim().toLowerCase();
    const hasValidHash = /^[0-9a-f]{64}$/.test(cleanHash);
    const hasSentinelMatcher =
      !hasValidHash &&
      typeof opts.poolLabel === 'string' &&
      opts.poolLabel.trim().length > 0 &&
      typeof opts.amountMl === 'number' &&
      Number.isFinite(opts.amountMl) &&
      opts.amountMl > 0;
    if (!hasValidHash && !hasSentinelMatcher) return false;
    const targetMs = opts.startedAt ? Date.parse(opts.startedAt) : NaN;
    let tmpPath: string | null = null;
    try {
      const filePath = this.getLedgerFilePath();
      if (!fs.existsSync(filePath)) return false;
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      const kept: string[] = [];
      const nextIds = new Set<string>();
      let removed = false;
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const rowHash = typeof parsed?.txHash === 'string' ? parsed.txHash.trim().toLowerCase() : '';
          if (hasValidHash && rowHash === cleanHash && parsed?.eventType === 'delegation_unstake') {
            removed = true;
            continue;
          }
          if (
            !removed &&
            hasSentinelMatcher &&
            parsed?.eventType === 'delegation_unstake' &&
            rowHash === '' &&
            typeof parsed?.poolLabel === 'string' &&
            parsed.poolLabel.trim() === opts.poolLabel!.trim() &&
            typeof parsed?.mlAmount === 'number' &&
            Number.isFinite(parsed.mlAmount) &&
            Math.abs(parsed.mlAmount - opts.amountMl!) < 1e-5
          ) {
            const rowTsMs = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : NaN;
            if (
              !Number.isFinite(targetMs) ||
              (Number.isFinite(rowTsMs) && Math.abs(rowTsMs - targetMs) <= 120_000)
            ) {
              removed = true;
              continue;
            }
          }
          if (typeof parsed?.id === 'string') nextIds.add(parsed.id);
          kept.push(line);
        } catch {
          // Drop unparseable corrupt lines during compaction
        }
      }
      if (!removed) return false;
      tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, filePath);
      tmpPath = null;
      this.persistedLedgerIds = nextIds;
      this.persistedLedgerPath = filePath;
      return true;
    } catch {
      if (tmpPath) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      return false;
    }
  }

  public removeEvictedHarvestTaxEvent(opts: {
    txHash?: string | null;
    poolLabel?: string;
    amountMl?: number;
    lastHarvestAt?: string | null;
  }): boolean {
    if (!this.isOutsideAppDir) return false;
    const cleanHash = (opts.txHash || '').trim().toLowerCase();
    const hasValidHash = /^[0-9a-f]{64}$/.test(cleanHash);
    const hasSentinelMatcher =
      !hasValidHash &&
      typeof opts.poolLabel === 'string' &&
      opts.poolLabel.trim().length > 0 &&
      typeof opts.amountMl === 'number' &&
      Number.isFinite(opts.amountMl) &&
      opts.amountMl > 0;
    if (!hasValidHash && !hasSentinelMatcher) return false;
    const targetHarvestMs = opts.lastHarvestAt ? Date.parse(opts.lastHarvestAt) : NaN;
    let tmpPath: string | null = null;
    try {
      const filePath = this.getLedgerFilePath();
      if (!fs.existsSync(filePath)) return false;
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      const kept: string[] = [];
      const nextIds = new Set<string>();
      let removed = false;
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const rowHash = typeof parsed?.txHash === 'string' ? parsed.txHash.trim().toLowerCase() : '';
          if (hasValidHash && rowHash === cleanHash && parsed?.eventType === 'reward_harvest') {
            removed = true;
            continue;
          }
          if (
            !removed &&
            hasSentinelMatcher &&
            parsed?.eventType === 'reward_harvest' &&
            rowHash === '' &&
            typeof parsed?.poolLabel === 'string' &&
            parsed.poolLabel.trim() === opts.poolLabel!.trim() &&
            typeof parsed?.mlAmount === 'number' &&
            Number.isFinite(parsed.mlAmount) &&
            Math.abs(parsed.mlAmount - opts.amountMl!) < 1e-5
          ) {
            const rowTsMs = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : NaN;
            if (
              !Number.isFinite(targetHarvestMs) ||
              (Number.isFinite(rowTsMs) && Math.abs(rowTsMs - targetHarvestMs) <= 120_000)
            ) {
              removed = true;
              continue;
            }
          }
          if (typeof parsed?.id === 'string') nextIds.add(parsed.id);
          kept.push(line);
        } catch {
          // Drop unparseable corrupt lines during compaction
        }
      }
      if (!removed) return false;
      tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, kept.length > 0 ? `${kept.join('\n')}\n` : '', {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, filePath);
      tmpPath = null;
      this.persistedLedgerIds = nextIds;
      this.persistedLedgerPath = filePath;
      return true;
    } catch {
      if (tmpPath) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      return false;
    }
  }

  public readPersistedLedgerEvents(): Array<Record<string, unknown>> {
    if (!this.isOutsideAppDir) return [];
    try {
      const filePath = this.getLedgerFilePath();
      if (!fs.existsSync(filePath)) return [];
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
      const out: Array<Record<string, unknown>> = [];
      const ids = new Set<string>();
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          if (typeof parsed.id === 'string') ids.add(parsed.id);
          // Filter out any legacy synthetic simML rows written by <= v1.4.3
          if (parsed.unit === 'simML') continue;
          const timestamp = typeof parsed.timestamp === 'string' && parsed.timestamp.trim() ? parsed.timestamp.trim() : null;
          const eventType = typeof parsed.eventType === 'string' && parsed.eventType.trim() ? parsed.eventType.trim() : null;
          // M14: Strictly require real finite numbers (reject null/""/[] which Number() would silently coerce to 0)
          if (typeof parsed.mlAmount !== 'number' || !Number.isFinite(parsed.mlAmount)) {
            continue;
          }
          const mlAmount = parsed.mlAmount;
          const usdPriceAtEvent =
            parsed.usdPriceAtEvent === undefined
              ? 0
              : typeof parsed.usdPriceAtEvent === 'number' && Number.isFinite(parsed.usdPriceAtEvent)
                ? parsed.usdPriceAtEvent
                : NaN;
          const usdValueAtEvent =
            parsed.usdValueAtEvent === undefined
              ? 0
              : typeof parsed.usdValueAtEvent === 'number' && Number.isFinite(parsed.usdValueAtEvent)
                ? parsed.usdValueAtEvent
                : NaN;
          const feeMl =
            parsed.feeMl === undefined
              ? 0
              : typeof parsed.feeMl === 'number' && Number.isFinite(parsed.feeMl)
                ? parsed.feeMl
                : NaN;
          const blockHeight =
            parsed.blockHeight === undefined
              ? 0
              : typeof parsed.blockHeight === 'number' && Number.isFinite(parsed.blockHeight)
                ? parsed.blockHeight
                : NaN;
          if (
            !timestamp ||
            !eventType ||
            !Number.isFinite(usdPriceAtEvent) ||
            !Number.isFinite(usdValueAtEvent) ||
            !Number.isFinite(feeMl) ||
            !Number.isFinite(blockHeight)
          ) {
            continue;
          }
          out.push({
            ...parsed,
            id: typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : `ledger-row-${out.length}`,
            timestamp,
            eventType,
            poolLabel: typeof parsed.poolLabel === 'string' ? parsed.poolLabel : '',
            mlAmount,
            unit: 'ML',
            usdPriceAtEvent,
            usdValueAtEvent,
            feeMl,
            destinationAddress: typeof parsed.destinationAddress === 'string' ? parsed.destinationAddress : '',
            txHash: typeof parsed.txHash === 'string' ? parsed.txHash : '',
            blockHeight: Math.max(0, Math.round(blockHeight)),
            notes: typeof parsed.notes === 'string' ? parsed.notes : '',
          });
        } catch {}
      }
      this.persistedLedgerIds = ids;
      this.persistedLedgerPath = filePath;
      return out;
    } catch (err) {
      console.error(
        '[LocalUserDataStore] Failed to read persisted tax ledger events:',
        err instanceof Error ? err.message : err
      );
      return [];
    }
  }

  public getRegistryFilePath(): string {
    return this.resolveConfinedPath('pool-wallet-registry.json');
  }

  public getMainnetPoolsFilePath(): string {
    return this.resolveConfinedPath('mainnet-pools.json');
  }

  public loadMainnetPools(): StakingPool[] {
    if (!this.isOutsideAppDir) return [];
    try {
      const filePath = this.getMainnetPoolsFilePath();
      if (!fs.existsSync(filePath)) return [];
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { schemaVersion?: number; pools?: unknown };
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.pools)) return [];
      return parsed.pools.filter((p): p is StakingPool => {
        if (!p || typeof p !== 'object') return false;
        const pool = p as StakingPool;
        if (typeof pool.id !== 'string' || typeof pool.poolAddress !== 'string') return false;
        if (!pool.selfDelegation || typeof pool.selfDelegation !== 'object') return false;
        return (
          pool.poolAddress.startsWith('mpool1') ||
          (pool.state === 'CREATING_POOL' && pool.poolAddress.startsWith('pending-tx:'))
        );
      });
    } catch {
      return [];
    }
  }

  public saveMainnetPools(pools: StakingPool[]): void {
    if (!this.isOutsideAppDir) return;
    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      pools,
    };
    this.writeJsonAtomically(this.getMainnetPoolsFilePath(), payload, 'mainnet-pools');
  }

  public getUnbondingLocksFilePath(): string {
    return this.resolveConfinedPath('unbonding-locks.json');
  }

  public loadUnbondingLocks(): UnbondingMaturityLock[] {
    if (!this.isOutsideAppDir) return [];
    try {
      const filePath = this.getUnbondingLocksFilePath();
      if (!fs.existsSync(filePath)) return [];
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { schemaVersion?: number; locks?: unknown };
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.locks)) return [];
      const validKinds = new Set(['pool_decommission', 'delegation_unstake', 'delegation_harvest']);
      const validStatuses = new Set(['UNBONDING_LOCK', 'MATURED']);
      const validSources = new Set(['local_action', 'onchain_utxo', 'ledger_backfill']);
      const sanitized: UnbondingMaturityLock[] = [];
      for (const item of parsed.locks) {
        if (sanitized.length >= 200) break;
        if (!item || typeof item !== 'object') continue;
        const lock = item as Partial<UnbondingMaturityLock>;
        if (typeof lock.id !== 'string' || !lock.id.trim()) continue;
        if (!lock.kind || !validKinds.has(lock.kind)) continue;
        if (!lock.status || !validStatuses.has(lock.status)) continue;
        if (typeof lock.amountMl !== 'number' || !Number.isFinite(lock.amountMl) || lock.amountMl < 0) {
          continue;
        }
        if (typeof lock.totalBlocks !== 'number' || !Number.isFinite(lock.totalBlocks) || lock.totalBlocks <= 0) {
          continue;
        }
        if (typeof lock.blocksRemaining !== 'number' || !Number.isFinite(lock.blocksRemaining) || lock.blocksRemaining < 0) {
          continue;
        }
        const totalBlocks = Math.max(1, Math.round(lock.totalBlocks));
        const rawPending = lock.status === 'MATURED' ? false : lock.pendingMempool === true;
        const rawRemaining =
          lock.status === 'MATURED' ? 0 : Math.max(0, Math.round(lock.blocksRemaining));
        const normalizedStatus =
          lock.status === 'UNBONDING_LOCK' && !rawPending && rawRemaining === 0
            ? ('MATURED' as const)
            : lock.status;
        const pendingMempool = normalizedStatus === 'MATURED' ? false : rawPending;
        const blocksRemaining = normalizedStatus === 'MATURED' ? 0 : rawRemaining;
        const startHeight =
          !pendingMempool &&
          typeof lock.startHeight === 'number' &&
          Number.isFinite(lock.startHeight) &&
          lock.startHeight > 0
            ? Math.round(lock.startHeight)
            : null;
        const unlockHeight =
          !pendingMempool &&
          typeof lock.unlockHeight === 'number' &&
          Number.isFinite(lock.unlockHeight) &&
          lock.unlockHeight > 0
            ? Math.round(lock.unlockHeight)
            : startHeight !== null
              ? startHeight + totalBlocks
              : null;
        const outputIndex =
          typeof lock.outputIndex === 'number' &&
          Number.isInteger(lock.outputIndex) &&
          lock.outputIndex >= 0
            ? lock.outputIndex
            : undefined;
        const source =
          typeof lock.source === 'string' && validSources.has(lock.source)
            ? (lock.source as UnbondingMaturityLock['source'])
            : undefined;
        const maturedAt =
          normalizedStatus === 'MATURED'
            ? typeof lock.maturedAt === 'string' && lock.maturedAt.trim()
              ? lock.maturedAt
              : new Date().toISOString()
            : typeof lock.maturedAt === 'string'
              ? lock.maturedAt
              : null;
        sanitized.push({
          id: lock.id.trim(),
          kind: lock.kind,
          status: normalizedStatus,
          poolId: typeof lock.poolId === 'string' ? lock.poolId.trim() : '',
          poolLabel:
            typeof lock.poolLabel === 'string' && lock.poolLabel.trim()
              ? lock.poolLabel.trim()
              : 'Staking Pool',
          delegationId:
            typeof lock.delegationId === 'string' && lock.delegationId.trim()
              ? lock.delegationId.trim()
              : null,
          amountMl: Number(lock.amountMl.toFixed(6)),
          destinationAddress:
            typeof lock.destinationAddress === 'string' ? lock.destinationAddress.trim() : '',
          txHash: typeof lock.txHash === 'string' ? lock.txHash.trim() : '',
          ...(outputIndex !== undefined ? { outputIndex } : {}),
          ...(source !== undefined ? { source } : {}),
          startHeight,
          totalBlocks,
          blocksRemaining,
          unlockHeight,
          startedAt: typeof lock.startedAt === 'string' ? lock.startedAt : '',
          maturedAt,
          pendingMempool,
        });
      }
      return sanitized;
    } catch {
      return [];
    }
  }

  public saveUnbondingLocks(locks: UnbondingMaturityLock[]): void {
    if (!this.isOutsideAppDir) return;
    const bounded = Array.isArray(locks) ? locks.slice(0, 200) : [];
    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      locks: bounded,
    };
    this.writeJsonAtomically(this.getUnbondingLocksFilePath(), payload, 'unbonding-locks');
  }

  public getStorageIsolationInfo(): StorageIsolationInfo {
    const windowsDisplay = '%LOCALAPPDATA%\\ML-PoolOps\\user-data\\';
    const runtimeDisplay =
      process.platform === 'win32'
        ? this.userDataDir
        : `${windowsDisplay} (active local profile: ${this.userDataDir})`;

    return {
      windowsDisplayPath: windowsDisplay,
      resolvedUserDataDir: this.userDataDir,
      runtimeDisplayPath: runtimeDisplay,
      appInstallDir: this.appDir,
      isStrictlyOutsideAppDir: this.isOutsideAppDir,
      isolatedArtifacts: [
        {
          label: 'Pool & Wallet Registry',
          fileName: 'pool-wallet-registry.json',
          purpose:
            'Orderly registry of pool status, pledge, self-delegation, delegation totals, Cold Decommission addresses & masked key refs.',
        },
        {
          label: 'Personal Wallet Addresses & Thresholds',
          fileName: 'user-profile.json',
          purpose:
            'Your Main Wallet, Cold Decommission address, and custom ML/USD threshold preferences.',
        },
        {
          label: 'Local Daemon RPC Cookies & Auth',
          fileName: 'rpc/node-rpc-cookie & wallet-rpc-cookie',
          purpose:
            'Auto-rotated local 127.0.0.1 daemon credentials isolated per Windows user account.',
        },
        {
          label: 'Unbonding & Unstaking Maturity Locks',
          fileName: 'unbonding-locks.json',
          purpose:
            'Persisted 7,200-block maturity lock timers across decommissioned pools, withdrawn delegations, and on-chain LockThenTransfer UTXOs.',
        },
      ],
    };
  }

  public savePoolWalletRegistry(registry: PoolWalletRegistryState): void {
    if (!this.isOutsideAppDir) return;
    // Double-safety: registry NEVER contains raw private keys or mnemonic words
    this.writeJsonAtomically(this.getRegistryFilePath(), registry, 'pool-wallet-registry');
  }

  public loadUserProfile(): PersistedUserProfile | null {
    if (!this.isOutsideAppDir) return null;
    try {
      const filePath = this.resolveConfinedPath('user-profile.json');
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedUserProfile>;
      if (parsed.schemaVersion !== 1) return null;
      const finiteNum = (v: unknown): number | undefined =>
        typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      const rewardStrategyMode: RewardStrategyMode | undefined =
        parsed.rewardStrategyMode === 'sweep_to_wallet' ||
        parsed.rewardStrategyMode === 'hold_and_accumulate' ||
        parsed.rewardStrategyMode === 'auto_fill_pools'
          ? parsed.rewardStrategyMode
          : undefined;
      const rawConfirmedAt =
        typeof parsed.autoLaunchConfirmedAt === 'string'
          ? parsed.autoLaunchConfirmedAt.trim()
          : '';
      const validConfirmedAt =
        rawConfirmedAt.length > 0 &&
        rawConfirmedAt.length <= 64 &&
        !/[\x00-\x1f\x7f]/.test(rawConfirmedAt) &&
        Number.isFinite(Date.parse(rawConfirmedAt))
          ? rawConfirmedAt
          : null;
      const rawPausedReason =
        typeof parsed.autoLaunchPausedReason === 'string'
          ? parsed.autoLaunchPausedReason.trim()
          : '';
      const validPausedReason =
        rawPausedReason.length > 0 &&
        rawPausedReason.length <= 400 &&
        !/[\x00-\x1f\x7f]/.test(rawPausedReason)
          ? rawPausedReason
          : null;
      const canHydrateAutoLaunch =
        parsed.launchBehavior === 'auto_launch' &&
        validConfirmedAt !== null &&
        rewardStrategyMode !== 'sweep_to_wallet';
      return {
        schemaVersion: 1,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        mainWalletDepositAddress:
          typeof parsed.mainWalletDepositAddress === 'string'
            ? parsed.mainWalletDepositAddress.trim()
            : '',
        coldDecommissionAddress:
          typeof parsed.coldDecommissionAddress === 'string'
            ? parsed.coldDecommissionAddress.trim()
            : '',
        rewardStrategyMode,
        maxPoolCap: finiteNum(parsed.maxPoolCap),
        sweepThresholdMl: finiteNum(parsed.sweepThresholdMl),
        harvestThresholdMl: finiteNum(parsed.harvestThresholdMl),
        harvestPreset:
          parsed.harvestPreset === 'frequent_25_usd' ||
          parsed.harvestPreset === 'balanced_100_usd' ||
          parsed.harvestPreset === 'batch_500_usd' ||
          parsed.harvestPreset === 'custom'
            ? parsed.harvestPreset
            : undefined,
        harvestCustomUsdAnchor:
          parsed.harvestCustomUsdAnchor === null ? null : finiteNum(parsed.harvestCustomUsdAnchor),
        customLaunchThresholdMl: finiteNum(parsed.customLaunchThresholdMl),
        launchSelfDelegationMl: finiteNum(parsed.launchSelfDelegationMl),
        launchPreset:
          parsed.launchPreset === 'fastest_25_usd' ||
          parsed.launchPreset === 'balanced_1000_usd' ||
          parsed.launchPreset === 'peak_match_40k' ||
          parsed.launchPreset === 'custom'
            ? parsed.launchPreset
            : undefined,
        launchSelfCustomUsdAnchor:
          parsed.launchSelfCustomUsdAnchor === null
            ? null
            : finiteNum(parsed.launchSelfCustomUsdAnchor),
        launchBehavior: canHydrateAutoLaunch
          ? 'auto_launch'
          : parsed.launchBehavior === 'auto_launch' || parsed.launchBehavior === 'manual_hold'
            ? 'manual_hold'
            : undefined,
        autoLaunchConfirmedAt: canHydrateAutoLaunch ? validConfirmedAt : null,
        autoLaunchPausedReason: validPausedReason,
        autoAdjustWithPrice:
          typeof parsed.autoAdjustWithPrice === 'boolean'
            ? parsed.autoAdjustWithPrice
            : undefined,
        manualBaseMlUsdPrice:
          parsed.manualBaseMlUsdPrice === null ? null : finiteNum(parsed.manualBaseMlUsdPrice),
        autoFillTargetSaturationPct: finiteNum(parsed.autoFillTargetSaturationPct),
        autoFillPoolSelection:
          parsed.autoFillPoolSelection === 'lowest_saturation' ||
          parsed.autoFillPoolSelection === 'selected_pool'
            ? parsed.autoFillPoolSelection
            : undefined,
        autoFillTargetPoolId:
          parsed.autoFillTargetPoolId === null
            ? null
            : typeof parsed.autoFillTargetPoolId === 'string' &&
                parsed.autoFillTargetPoolId.trim().length > 0 &&
                parsed.autoFillTargetPoolId.trim().length <= 128 &&
                !/[\x00-\x1f\x7f]/.test(parsed.autoFillTargetPoolId)
              ? parsed.autoFillTargetPoolId.trim()
              : undefined,
        autoFillMinBatchMl: finiteNum(parsed.autoFillMinBatchMl),
        autoFillTotalStakedMl: finiteNum(parsed.autoFillTotalStakedMl),
        autoTrimExcessSelfDelegationEnabled:
          typeof parsed.autoTrimExcessSelfDelegationEnabled === 'boolean'
            ? parsed.autoTrimExcessSelfDelegationEnabled
            : undefined,
        autoTrimThresholdMl: finiteNum(parsed.autoTrimThresholdMl),
        autoTrimTotalTrimmedMl: finiteNum(parsed.autoTrimTotalTrimmedMl),
        autoTrimLastTrimmedAt:
          parsed.autoTrimLastTrimmedAt === null
            ? null
            : typeof parsed.autoTrimLastTrimmedAt === 'string' &&
                parsed.autoTrimLastTrimmedAt.trim().length > 0 &&
                parsed.autoTrimLastTrimmedAt.trim().length <= 64 &&
                !/[\x00-\x1f\x7f]/.test(parsed.autoTrimLastTrimmedAt) &&
                Number.isFinite(Date.parse(parsed.autoTrimLastTrimmedAt.trim()))
              ? parsed.autoTrimLastTrimmedAt.trim()
              : undefined,
        globalConfigDefaults: (() => {
          const rawCfg = parsed.globalConfigDefaults;
          if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) return undefined;
          const rec = rawCfg as Record<string, unknown>;
          const cleanCfg: NonNullable<PersistedUserProfile['globalConfigDefaults']> = {};
          const setNum = (
            k:
              | 'defaultPledgeMl'
              | 'defaultSelfDelegationMl'
              | 'defaultCostPerBlockMl'
              | 'defaultMarginRatioPct'
              | 'defaultOversaturationThresholdPct'
              | 'targetMonthlyProfitMl'
          ) => {
            const v = finiteNum(rec[k]);
            if (v !== undefined) cleanCfg[k] = v;
          };
          setNum('defaultPledgeMl');
          setNum('defaultSelfDelegationMl');
          setNum('defaultCostPerBlockMl');
          setNum('defaultMarginRatioPct');
          setNum('defaultOversaturationThresholdPct');
          setNum('targetMonthlyProfitMl');
          const rawHold = rec.defaultHoldPolicy;
          if (rawHold && typeof rawHold === 'object' && !Array.isArray(rawHold)) {
            const h = rawHold as { type?: unknown; days?: unknown };
            if (h.type === 'indefinite') {
              cleanCfg.defaultHoldPolicy = { type: 'indefinite' };
            } else if (h.type === 'days' && typeof h.days === 'number' && Number.isFinite(h.days)) {
              cleanCfg.defaultHoldPolicy = {
                type: 'days',
                days: Math.max(1, Math.min(365, Math.round(h.days))),
              };
            }
          }
          return Object.keys(cleanCfg).length > 0 ? cleanCfg : undefined;
        })(),
        watchdogConfig: parsePersistedWatchdogConfig(parsed.watchdogConfig),
        resourceGuardConfig: parsePersistedResourceGuardConfig(parsed.resourceGuardConfig),
        safeguards: parsePersistedSafeguardsPreferences(parsed.safeguards),
        authMode:
          parsed.authMode === 'cookie_file' || parsed.authMode === 'user_pass'
            ? parsed.authMode
            : undefined,
        upsPower: parsePersistedUpsPowerConfig(
          parsed.upsPower ?? (parsed as Record<string, unknown>).upsGuard
        ),
        daemonDesiredRunning:
          typeof parsed.daemonDesiredRunning === 'boolean'
            ? parsed.daemonDesiredRunning
            : undefined,
      };
    } catch {
      return null;
    }
  }

  public saveUserProfile(profile: PersistedUserProfile): void {
    if (!this.isOutsideAppDir) return;
    const sanitizedProfile: PersistedUserProfile = {
      ...profile,
      safeguards: profile.safeguards
        ? parsePersistedSafeguardsPreferences(profile.safeguards)
        : undefined,
      upsPower: profile.upsPower ? parsePersistedUpsPowerConfig(profile.upsPower) : undefined,
      resourceGuardConfig: profile.resourceGuardConfig
        ? parsePersistedResourceGuardConfig(profile.resourceGuardConfig)
        : undefined,
    };
    this.writeJsonAtomically(
      this.resolveConfinedPath('user-profile.json'),
      sanitizedProfile,
      'user-profile'
    );
  }

  public loadActivitySnapshot(): PersistedActivityRecord | null {
    if (!this.isOutsideAppDir) return null;
    try {
      const filePath = this.resolveConfinedPath('activity-history.json');
      if (isPathInside(filePath, this.appDir)) return null;
      if (!fs.existsSync(filePath)) return null;

      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return null;

      const raw = fs.readFileSync(filePath, 'utf8');
      const decoded: unknown = JSON.parse(raw);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;

      const parsed = decoded as Partial<PersistedActivityRecord>;
      if (typeof parsed.updatedAt !== 'string' || parsed.updatedAt.trim().length === 0) {
        return null;
      }
      if (
        typeof parsed.totalAuditEvents !== 'number' ||
        !Number.isFinite(parsed.totalAuditEvents) ||
        parsed.totalAuditEvents < 0
      ) {
        return null;
      }
      if (!Array.isArray(parsed.recentSummaries)) return null;

      const recentSummaries: PersistedActivityRecord['recentSummaries'] = [];
      for (const entry of parsed.recentSummaries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        const item = entry as Record<string, unknown>;
        if (
          typeof item.id !== 'string' ||
          typeof item.timestamp !== 'string' ||
          typeof item.category !== 'string' ||
          typeof item.summary !== 'string' ||
          typeof item.severity !== 'string'
        ) {
          return null;
        }
        recentSummaries.push({
          id: item.id,
          timestamp: item.timestamp,
          category: item.category,
          summary: item.summary,
          severity: item.severity,
        });
      }

      return {
        updatedAt: parsed.updatedAt,
        totalAuditEvents: Math.floor(parsed.totalAuditEvents),
        recentSummaries,
      };
    } catch {
      return null;
    }
  }

  public saveActivitySnapshot(snapshot: PersistedActivityRecord): void {
    if (!this.isOutsideAppDir) return;
    this.writeJsonAtomically(
      this.resolveConfinedPath('activity-history.json'),
      snapshot,
      'activity-history'
    );
  }

  public getManagedRootDir(): string {
    const base = path.basename(this.userDataDir).toLowerCase();
    if (base === 'user-data') {
      return path.dirname(this.userDataDir);
    }
    return this.userDataDir;
  }

  public loadManagedDaemonsRecord(): ManagedDaemonsRecord | null {
    if (!this.isOutsideAppDir) return null;
    try {
      const filePath = this.resolveConfinedPath('managed-daemons.json');
      if (isPathInside(filePath, this.appDir)) return null;
      if (!fs.existsSync(filePath)) return null;
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 64 * 1024) return null;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ManagedDaemonsRecord>;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const parsePid = (v: unknown): number | null =>
        typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
      const parseExe = (v: unknown): string | null =>
        typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
      return {
        nodePid: parsePid(raw.nodePid),
        walletPid: parsePid(raw.walletPid),
        nodeExe: parseExe(raw.nodeExe),
        walletExe: parseExe(raw.walletExe),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  public saveManagedDaemonsRecord(record: ManagedDaemonsRecord): void {
    if (!this.isOutsideAppDir) return;
    this.writeJsonAtomically(
      this.resolveConfinedPath('managed-daemons.json'),
      record,
      'managed-daemons'
    );
  }

  public clearManagedDaemonsRecord(): void {
    if (!this.isOutsideAppDir) return;
    try {
      const filePath = this.resolveConfinedPath('managed-daemons.json');
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Non-fatal
    }
  }
}
