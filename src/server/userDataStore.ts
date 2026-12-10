import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type LaunchThresholdPreset,
  type PcResourceGuardState,
  type PoolWalletRegistryState,
  type ResourceGuardScalingTier,
  type StakingPool,
  type StorageIsolationInfo,
  type WatchdogConfig,
} from '../shared/types.ts';
import type { PersistedEncryptedVaultFile } from './vaultCrypto.ts';

let cachedCurrentUserSid: string | null | undefined;
const securedWindowsDirs = new Set<string>();

export const WINDOWS_USER_SID_REGEX = /\b(S-1-(?:5|12)-\d+(?:-\d+)+)\b/;

export function resolveSystem32Binary(relativePath: string): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(sysRoot, 'System32', relativePath);
}

export function parseWindowsUserSid(rawOutput: string): string | null {
  const match = WINDOWS_USER_SID_REGEX.exec(rawOutput || '');
  return match ? match[1] : null;
}

function resolveCurrentWindowsUserSid(): string | null {
  if (process.platform !== 'win32') return null;
  if (cachedCurrentUserSid !== undefined) return cachedCurrentUserSid;
  try {
    const whoamiExe = resolveSystem32Binary('whoami.exe');
    const out = execFileSync(whoamiExe, ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    cachedCurrentUserSid = parseWindowsUserSid(out);
    return cachedCurrentUserSid;
  } catch {
    cachedCurrentUserSid = null;
    return null;
  }
}

/**
 * Applies current-user-only NTFS inheritance ACLs on Windows 11 using language-neutral SIDs
 * (*S-1-5-18 SYSTEM, *S-1-5-32-544 Administrators, and *<CurrentUserSID>, including both
 * local/domain S-1-5-* and Microsoft Entra ID / Azure AD S-1-12-* accounts) so other local
 * OS accounts on a shared PC cannot read vault.mlvault, companion-interop.json, or RPC cookies.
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

export interface PersistedMaintenanceWindow {
  updatedAt?: string;
  enabled: boolean;
  startHour: number;
  endHour: number;
  allowUrgentOverride: boolean;
}

/**
 * Strict Local User-Data Storage Separation (`%LOCALAPPDATA%\ML-PoolOps\user-data\`)
 *
 * Ensures all personal wallet addresses, encrypted .mlvault key envelopes, Pool & Wallet
 * Registry records, RPC cookie references, user thresholds, and pool activity logs live
 * strictly inside the signed-in user's OS profile folder — NEVER inside the application
 * installation or source repository directory.
 *
 * That way, anyone can zip or copy the project folder or distribute the Windows 11 installer
 * with zero risk of leaking personal addresses, balances, keys, or RPC credentials.
 */

export interface PersistedUserProfile {
  schemaVersion: 1;
  updatedAt: string;
  mainWalletDepositAddress: string;
  coldDecommissionAddress: string;
  backupExported: boolean;
  spotCheckVerified: boolean;
  spotCheckVaultChecksum?: string;
  rewardStrategyMode?: 'sweep_to_wallet' | 'hold_and_accumulate';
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
  autoAdjustWithPrice?: boolean;
  manualBaseMlUsdPrice?: number | null;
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
  if (typeof obj.ecoModeEnabled === 'boolean') out.ecoModeEnabled = obj.ecoModeEnabled;
  if (typeof obj.belowNormalDuringSync === 'boolean') {
    out.belowNormalDuringSync = obj.belowNormalDuringSync;
  }
  if (typeof obj.lowDiskBrakeEnabled === 'boolean') {
    out.lowDiskBrakeEnabled = obj.lowDiskBrakeEnabled;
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
  if (typeof obj.customPoolCap === 'number' && Number.isFinite(obj.customPoolCap)) {
    out.customPoolCap = Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(obj.customPoolCap)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parsePersistedWatchdogConfig(raw: unknown): WatchdogConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const vpnRaw =
    obj.vpnCheckupCompleted &&
    typeof obj.vpnCheckupCompleted === 'object' &&
    !Array.isArray(obj.vpnCheckupCompleted)
      ? (obj.vpnCheckupCompleted as Record<string, unknown>)
      : {};

  if (
    typeof obj.autoResumeAfterReboot !== 'boolean' &&
    typeof obj.keepPcAwakeWhileStaking !== 'boolean' &&
    typeof obj.vpnDropGuard !== 'boolean' &&
    typeof obj.expressVpnDropGuard !== 'boolean' &&
    typeof obj.minimizeToTrayOnClose !== 'boolean' &&
    Object.keys(vpnRaw).length === 0
  ) {
    return undefined;
  }

  const resolvedVpnDropGuard =
    typeof obj.vpnDropGuard === 'boolean'
      ? obj.vpnDropGuard
      : typeof obj.expressVpnDropGuard === 'boolean'
        ? obj.expressVpnDropGuard
        : true;

  return {
    autoResumeAfterReboot:
      typeof obj.autoResumeAfterReboot === 'boolean' ? obj.autoResumeAfterReboot : true,
    keepPcAwakeWhileStaking:
      typeof obj.keepPcAwakeWhileStaking === 'boolean' ? obj.keepPcAwakeWhileStaking : true,
    expressVpnDropGuard: resolvedVpnDropGuard,
    vpnDropGuard: resolvedVpnDropGuard,
    minimizeToTrayOnClose:
      typeof obj.minimizeToTrayOnClose === 'boolean' ? obj.minimizeToTrayOnClose : true,
    vpnCheckupCompleted: {
      launchAndConnectOnStartup:
        typeof vpnRaw.launchAndConnectOnStartup === 'boolean'
          ? vpnRaw.launchAndConnectOnStartup
          : true,
      pinnedSingleNearbyCity:
        typeof vpnRaw.pinnedSingleNearbyCity === 'boolean'
          ? vpnRaw.pinnedSingleNearbyCity
          : false,
      matchedSplitTunneling:
        typeof vpnRaw.matchedSplitTunneling === 'boolean'
          ? vpnRaw.matchedSplitTunneling
          : false,
    },
  };
}

export class LocalUserDataStore {
  public readonly appDir: string;
  public readonly userDataDir: string;
  public readonly rpcDataDir: string;
  public readonly isOutsideAppDir: boolean;
  private persistedLedgerIds: Set<string> | null = null;
  private persistedLedgerPath: string | null = null;

  constructor(appDir = process.cwd()) {
    this.appDir = path.resolve(appDir);
    this.userDataDir = this.resolveIsolatedUserDataDir();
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

  private resolveIsolatedUserDataDir(): string {
    const envOverride = process.env.ML_POOLOPS_USER_DATA_DIR?.trim();
    if (envOverride) {
      const candidate = path.resolve(envOverride);
      if (!isPathInside(candidate, this.appDir)) {
        return candidate;
      }
    }

    let candidate: string;
    if (process.platform === 'win32') {
      const localAppData =
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      candidate = path.resolve(localAppData, 'ML-PoolOps', 'user-data');
    } else if (process.platform === 'darwin') {
      candidate = path.resolve(
        os.homedir(),
        'Library',
        'Application Support',
        'ML-PoolOps',
        'user-data'
      );
    } else {
      const xdgData =
        process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
      candidate = path.resolve(xdgData, 'ML-PoolOps', 'user-data');
    }

    // Hard safeguard: if home/XDG somehow overlaps appDir, fall back to os.tmpdir() outside appDir
    if (isPathInside(candidate, this.appDir)) {
      candidate = path.resolve(os.tmpdir(), 'ML-PoolOps', 'user-data');
    }
    return candidate;
  }

  private resolveConfinedPath(filename: string): string {
    const cleanName = path.basename(filename);
    const target = path.resolve(this.userDataDir, cleanName);
    if (!isPathInside(target, this.userDataDir)) {
      throw new Error(`Refused path outside isolated user-data directory: ${filename}`);
    }
    return target;
  }

  public getVaultFilePath(): string {
    return this.resolveConfinedPath('vault.mlvault');
  }

  public hasVaultFileOnDisk(): boolean {
    if (!this.isOutsideAppDir) return false;
    try {
      return fs.existsSync(this.getVaultFilePath());
    } catch {
      return false;
    }
  }

  public backupCorruptVaultFile(): string | null {
    if (!this.isOutsideAppDir) return null;
    try {
      const filePath = this.getVaultFilePath();
      if (!fs.existsSync(filePath)) return null;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = this.resolveConfinedPath(`vault.mlvault.bak.${stamp}`);
      fs.copyFileSync(filePath, backupPath);
      return backupPath;
    } catch (err) {
      console.error('[LocalUserDataStore] Failed to back up unreadable vault.mlvault:', err);
      return null;
    }
  }

  private writeJsonAtomically(filePath: string, payload: unknown, label: string): boolean {
    if (!this.isOutsideAppDir) return false;
    return writeJsonAtomically(filePath, payload, label);
  }

  public getMaintenanceWindowFilePath(): string {
    return this.resolveConfinedPath('maintenance-window.json');
  }

  public loadMaintenanceWindow(): PersistedMaintenanceWindow | null {
    if (!this.isOutsideAppDir) return null;
    try {
      const filePath = this.getMaintenanceWindowFilePath();
      if (!fs.existsSync(filePath)) return null;
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        updatedAt?: unknown;
        enabled?: unknown;
        startHour?: unknown;
        endHour?: unknown;
        allowUrgentOverride?: unknown;
      };
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
      return {
        updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : undefined,
        enabled: typeof saved.enabled === 'boolean' ? saved.enabled : false,
        startHour:
          typeof saved.startHour === 'number' &&
          Number.isInteger(saved.startHour) &&
          saved.startHour >= 0 &&
          saved.startHour <= 23
            ? saved.startHour
            : 2,
        endHour:
          typeof saved.endHour === 'number' &&
          Number.isInteger(saved.endHour) &&
          saved.endHour >= 0 &&
          saved.endHour <= 23
            ? saved.endHour
            : 5,
        allowUrgentOverride:
          typeof saved.allowUrgentOverride === 'boolean' ? saved.allowUrgentOverride : true,
      };
    } catch {
      return null;
    }
  }

  public saveMaintenanceWindow(windowCfg: PersistedMaintenanceWindow): boolean {
    if (!this.isOutsideAppDir) return false;
    return this.writeJsonAtomically(
      this.getMaintenanceWindowFilePath(),
      {
        updatedAt: new Date().toISOString(),
        enabled: Boolean(windowCfg.enabled),
        startHour: windowCfg.startHour,
        endHour: windowCfg.endHour,
        allowUrgentOverride: Boolean(windowCfg.allowUrgentOverride),
      },
      'maintenance-window'
    );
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
      for (const ev of events) {
        // Strictly persist Mainnet ML events only — never pollute rewards.jsonl with synthetic simML rows
        if (ev.unit === 'simML') continue;
        const id = typeof ev.id === 'string' ? ev.id : '';
        if (id && this.persistedLedgerIds.has(id)) continue;
        if (id) this.persistedLedgerIds.add(id);
        newLines.push(JSON.stringify(ev));
      }
      if (newLines.length > 0) {
        fs.appendFileSync(filePath, newLines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
      }
    } catch (err) {
      console.error(
        '[LocalUserDataStore] Failed to append tax ledger events:',
        err instanceof Error ? err.message : err
      );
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
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (typeof parsed.id === 'string') ids.add(parsed.id);
            // Filter out any legacy synthetic simML rows written by <= v1.4.3
            if (parsed.unit === 'simML') continue;
            out.push(parsed);
          }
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
          label: 'Encrypted Staking Key Vault',
          fileName: 'vault.mlvault',
          purpose:
            'Windows DPAPI + AES-256-GCM sealed key ciphertext (zero plaintext keys; never stored in app folder).',
        },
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
      ],
    };
  }

  public loadEncryptedVault(): PersistedEncryptedVaultFile | null {
    if (!this.isOutsideAppDir) return null;
    try {
      const filePath = this.getVaultFilePath();
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedEncryptedVaultFile>;
      if (parsed.schema !== 'ml-poolops.local-vault.v2') return null;
      if (!parsed.encryptedAtRestEnvelope?.ciphertextHex) return null;
      return parsed as PersistedEncryptedVaultFile;
    } catch {
      return null;
    }
  }

  public saveEncryptedVault(vaultFile: PersistedEncryptedVaultFile): void {
    if (!this.isOutsideAppDir) return;
    this.writeJsonAtomically(this.getVaultFilePath(), vaultFile, 'encrypted-vault');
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
        backupExported: Boolean(parsed.backupExported),
        spotCheckVerified: Boolean(parsed.spotCheckVerified),
        spotCheckVaultChecksum:
          typeof parsed.spotCheckVaultChecksum === 'string' &&
          parsed.spotCheckVaultChecksum.trim().length > 0
            ? parsed.spotCheckVaultChecksum.trim()
            : undefined,
        rewardStrategyMode:
          parsed.rewardStrategyMode === 'sweep_to_wallet' ||
          parsed.rewardStrategyMode === 'hold_and_accumulate'
            ? parsed.rewardStrategyMode
            : undefined,
        maxPoolCap: typeof parsed.maxPoolCap === 'number' ? parsed.maxPoolCap : undefined,
        sweepThresholdMl:
          typeof parsed.sweepThresholdMl === 'number' ? parsed.sweepThresholdMl : undefined,
        harvestThresholdMl:
          typeof parsed.harvestThresholdMl === 'number' ? parsed.harvestThresholdMl : undefined,
        harvestPreset:
          parsed.harvestPreset === 'frequent_25_usd' ||
          parsed.harvestPreset === 'balanced_100_usd' ||
          parsed.harvestPreset === 'batch_500_usd' ||
          parsed.harvestPreset === 'custom'
            ? parsed.harvestPreset
            : undefined,
        harvestCustomUsdAnchor:
          parsed.harvestCustomUsdAnchor === null || typeof parsed.harvestCustomUsdAnchor === 'number'
            ? parsed.harvestCustomUsdAnchor
            : undefined,
        customLaunchThresholdMl:
          typeof parsed.customLaunchThresholdMl === 'number'
            ? parsed.customLaunchThresholdMl
            : undefined,
        launchSelfDelegationMl:
          typeof parsed.launchSelfDelegationMl === 'number'
            ? parsed.launchSelfDelegationMl
            : undefined,
        launchPreset:
          parsed.launchPreset === 'fastest_25_usd' ||
          parsed.launchPreset === 'balanced_1000_usd' ||
          parsed.launchPreset === 'peak_match_40k' ||
          parsed.launchPreset === 'custom'
            ? parsed.launchPreset
            : undefined,
        launchSelfCustomUsdAnchor:
          parsed.launchSelfCustomUsdAnchor === null ||
          typeof parsed.launchSelfCustomUsdAnchor === 'number'
            ? parsed.launchSelfCustomUsdAnchor
            : undefined,
        launchBehavior:
          parsed.launchBehavior === 'auto_launch' || parsed.launchBehavior === 'manual_hold'
            ? parsed.launchBehavior
            : undefined,
        autoAdjustWithPrice:
          typeof parsed.autoAdjustWithPrice === 'boolean'
            ? parsed.autoAdjustWithPrice
            : undefined,
        manualBaseMlUsdPrice:
          parsed.manualBaseMlUsdPrice === null || typeof parsed.manualBaseMlUsdPrice === 'number'
            ? parsed.manualBaseMlUsdPrice
            : undefined,
        globalConfigDefaults:
          parsed.globalConfigDefaults &&
          typeof parsed.globalConfigDefaults === 'object' &&
          !Array.isArray(parsed.globalConfigDefaults)
            ? parsed.globalConfigDefaults
            : undefined,
        watchdogConfig: parsePersistedWatchdogConfig(parsed.watchdogConfig),
        resourceGuardConfig: parsePersistedResourceGuardConfig(parsed.resourceGuardConfig),
      };
    } catch {
      return null;
    }
  }

  public saveUserProfile(profile: PersistedUserProfile): void {
    if (!this.isOutsideAppDir) return;
    this.writeJsonAtomically(
      this.resolveConfinedPath('user-profile.json'),
      profile,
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
}
