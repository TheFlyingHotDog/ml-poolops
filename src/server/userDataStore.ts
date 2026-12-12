import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AlertNotifierConfig,
  type AlertNotifierProvider,
  type BackupGuardConfig,
  type BinaryIntegrityConfig,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type HudSecurityConfig,
  type LastVaultBackupMetadata,
  type LaunchThresholdPreset,
  type OutboundProxyConfig,
  type OutboundProxyMode,
  type PcResourceGuardState,
  type PersistedSafeguardsPreferences,
  type PoolWalletRegistryState,
  type ResourceGuardScalingTier,
  type SsdSmartGuardConfig,
  type StakingPool,
  type StorageIsolationInfo,
  type ThermalGuardConfig,
  type UpsPowerGuardConfig,
  type VpnNetworkGuardConfig,
  type WalletRpcAuthMode,
  type WalletSpendCanaryConfig,
  type WatchdogConfig,
} from '../shared/types.ts';
import type { PersistedEncryptedVaultFile } from './vaultCrypto.ts';

let cachedCurrentUserSid: string | null = null;
let lastWhoamiFailureAtMs = 0;
const WHOAMI_RETRY_BACKOFF_MS = 5_000;
const securedWindowsDirs = new Set<string>();

export const WINDOWS_USER_SID_REGEX = /\b(S-1-(?:5|12)-\d+(?:-\d+)+)\b/;
const STRICT_WINDOWS_ROOT_REGEX = /^[A-Za-z]:\\Windows$/i;
const SINGLE_SEGMENT_DRIVE_DIR_REGEX = /^[A-Za-z]:\\[^\\<>:"/|?*]+$/;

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

export type PersistedAlertNotifierConfig = Omit<AlertNotifierConfig, 'configuredSecretSaved'>;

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
  safeguards?: PersistedSafeguardsPreferences;
  authMode?: WalletRpcAuthMode;
  autoRollbackOnFailure?: boolean;
  autoInstallEnabled?: boolean;
  vpnGuard?: VpnNetworkGuardConfig;
  alertNotifier?: PersistedAlertNotifierConfig;
  hudSecurity?: HudSecurityConfig;
  upsPower?: UpsPowerGuardConfig;
  thermalGuard?: ThermalGuardConfig;
  outboundProxy?: OutboundProxyConfig;
  walletSpendCanary?: WalletSpendCanaryConfig;
  ssdSmartGuard?: SsdSmartGuardConfig;
  binaryIntegrity?: BinaryIntegrityConfig;
  backupGuard?: BackupGuardConfig;
  lastVaultBackupMeta?: LastVaultBackupMetadata | null;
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
  if (typeof obj.autoConsolidateEnabled === 'boolean') {
    out.autoConsolidateEnabled = obj.autoConsolidateEnabled;
  }
  if (typeof obj.fragmentThresholdCount === 'number' && Number.isFinite(obj.fragmentThresholdCount)) {
    out.fragmentThresholdCount = Math.max(4, Math.min(50, Math.round(obj.fragmentThresholdCount)));
  }
  if (typeof obj.clockAutoSyncEnabled === 'boolean') {
    out.clockAutoSyncEnabled = obj.clockAutoSyncEnabled;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePersistedVpnGuardConfig(raw: unknown): VpnNetworkGuardConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasAny =
    typeof obj.requireVpnForStaking === 'boolean' ||
    typeof obj.autoPauseStakingOnVpnDrop === 'boolean' ||
    typeof obj.egressIpAlertEnabled === 'boolean' ||
    typeof obj.egressIpProbeEnabled === 'boolean' ||
    typeof obj.killSwitchPolicyInstalled === 'boolean' ||
    typeof obj.manualResumeRequired === 'boolean' ||
    typeof obj.pinnedAdapterName === 'string' ||
    obj.pinnedAdapterName === null ||
    typeof obj.dropHysteresisSamples === 'number' ||
    typeof obj.routerVpnMode === 'boolean' ||
    typeof obj.expectedRouterVpnEgressIp === 'string' ||
    obj.expectedRouterVpnEgressIp === null;
  if (!hasAny) return undefined;

  const out: VpnNetworkGuardConfig = {
    requireVpnForStaking:
      typeof obj.requireVpnForStaking === 'boolean' ? obj.requireVpnForStaking : false,
    autoPauseStakingOnVpnDrop:
      typeof obj.autoPauseStakingOnVpnDrop === 'boolean' ? obj.autoPauseStakingOnVpnDrop : false,
    egressIpAlertEnabled:
      typeof obj.egressIpAlertEnabled === 'boolean' ? obj.egressIpAlertEnabled : false,
  };
  if (typeof obj.egressIpProbeEnabled === 'boolean') {
    out.egressIpProbeEnabled = obj.egressIpProbeEnabled;
  }
  if (typeof obj.killSwitchPolicyInstalled === 'boolean') {
    out.killSwitchPolicyInstalled = obj.killSwitchPolicyInstalled;
  }
  if (typeof obj.manualResumeRequired === 'boolean') {
    out.manualResumeRequired = obj.manualResumeRequired;
  }
  if (obj.pinnedAdapterName === null) {
    out.pinnedAdapterName = null;
  } else if (typeof obj.pinnedAdapterName === 'string') {
    const clean = obj.pinnedAdapterName.trim().slice(0, 128);
    out.pinnedAdapterName = clean.length > 0 ? clean : null;
  }
  if (typeof obj.dropHysteresisSamples === 'number' && Number.isFinite(obj.dropHysteresisSamples)) {
    out.dropHysteresisSamples = Math.max(1, Math.min(10, Math.round(obj.dropHysteresisSamples)));
  }
  if (typeof obj.routerVpnMode === 'boolean') {
    out.routerVpnMode = obj.routerVpnMode;
  }
  if (obj.expectedRouterVpnEgressIp === null) {
    out.expectedRouterVpnEgressIp = null;
  } else if (typeof obj.expectedRouterVpnEgressIp === 'string') {
    const cleanIp = obj.expectedRouterVpnEgressIp.trim().slice(0, 64);
    out.expectedRouterVpnEgressIp = cleanIp && net.isIP(cleanIp) !== 0 ? cleanIp : null;
  }
  return out;
}

export function parsePersistedAlertNotifierConfig(
  raw: unknown
): PersistedAlertNotifierConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const validProviders: AlertNotifierProvider[] = ['none', 'webhook', 'telegram', 'discord'];
  const provider: AlertNotifierProvider =
    typeof obj.provider === 'string' && validProviders.includes(obj.provider as AlertNotifierProvider)
      ? (obj.provider as AlertNotifierProvider)
      : 'none';
  const hasAny =
    typeof obj.enabled === 'boolean' ||
    typeof obj.provider === 'string' ||
    typeof obj.cooldownSeconds === 'number' ||
    typeof obj.respectQuietHours === 'boolean' ||
    typeof obj.urgentOverrideQuietHours === 'boolean' ||
    typeof obj.redactAddressesAndBalances === 'boolean' ||
    Array.isArray(obj.subscribedEvents);
  if (!hasAny) return undefined;

  // Strictly persist non-secret alert fields only (webhook URLs / bot tokens remain DPAPI-sealed in separate file)
  const out: PersistedAlertNotifierConfig = {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : false,
    provider,
    cooldownSeconds:
      typeof obj.cooldownSeconds === 'number' && Number.isFinite(obj.cooldownSeconds)
        ? Math.max(30, Math.min(86_400, Math.round(obj.cooldownSeconds)))
        : 300,
    respectQuietHours: typeof obj.respectQuietHours === 'boolean' ? obj.respectQuietHours : true,
    urgentOverrideQuietHours:
      typeof obj.urgentOverrideQuietHours === 'boolean' ? obj.urgentOverrideQuietHours : true,
    redactAddressesAndBalances:
      typeof obj.redactAddressesAndBalances === 'boolean'
        ? obj.redactAddressesAndBalances
        : true,
    subscribedEvents: Array.isArray(obj.subscribedEvents)
      ? obj.subscribedEvents
          .filter((ev): ev is string => typeof ev === 'string' && ev.trim().length > 0)
          .map((ev) => ev.trim().slice(0, 64))
          .slice(0, 32)
      : [],
  };
  if (typeof obj.telegramChatId === 'string' && obj.telegramChatId.trim().length > 0) {
    out.telegramChatId = obj.telegramChatId.trim().slice(0, 64);
  }
  return out;
}

export function parsePersistedHudSecurityConfig(raw: unknown): HudSecurityConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasAny =
    typeof obj.contentProtectionEnabled === 'boolean' ||
    typeof obj.idleLockMinutes === 'number' ||
    typeof obj.lockOnWindowsLockScreen === 'boolean' ||
    typeof obj.closeToTrayOnClose === 'boolean';
  if (!hasAny) return undefined;

  return {
    contentProtectionEnabled:
      typeof obj.contentProtectionEnabled === 'boolean' ? obj.contentProtectionEnabled : true,
    idleLockMinutes:
      typeof obj.idleLockMinutes === 'number' && Number.isFinite(obj.idleLockMinutes)
        ? Math.max(0, Math.min(1440, Math.round(obj.idleLockMinutes)))
        : 0,
    lockOnWindowsLockScreen:
      typeof obj.lockOnWindowsLockScreen === 'boolean' ? obj.lockOnWindowsLockScreen : true,
    closeToTrayOnClose:
      typeof obj.closeToTrayOnClose === 'boolean' ? obj.closeToTrayOnClose : true,
  };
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

export function parsePersistedThermalGuardConfig(
  raw: unknown
): ThermalGuardConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasWarn = typeof obj.warnTempC === 'number' && Number.isFinite(obj.warnTempC);
  const hasCritical = typeof obj.criticalTempC === 'number' && Number.isFinite(obj.criticalTempC);
  const hasAny =
    typeof obj.enabled === 'boolean' ||
    hasWarn ||
    hasCritical ||
    typeof obj.autoEcoModeOnThermalWarn === 'boolean';
  if (!hasAny) return undefined;

  const warnTempC = hasWarn
    ? Math.max(50, Math.min(105, Math.round(obj.warnTempC as number)))
    : 80;
  let criticalTempC = hasCritical
    ? Math.max(60, Math.min(115, Math.round(obj.criticalTempC as number)))
    : 90;
  if (criticalTempC <= warnTempC) {
    criticalTempC = Math.min(115, warnTempC + 1);
  }

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : false,
    warnTempC,
    criticalTempC,
    autoEcoModeOnThermalWarn:
      typeof obj.autoEcoModeOnThermalWarn === 'boolean' ? obj.autoEcoModeOnThermalWarn : true,
  };
}

export function parsePersistedOutboundProxyConfig(
  raw: unknown
): OutboundProxyConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const trimmedHost = typeof obj.host === 'string' ? obj.host.trim() : '';
  const validHost = trimmedHost === '127.0.0.1' || trimmedHost === '::1';
  const validMode = obj.mode === 'direct' || obj.mode === 'socks5h';
  const validPort =
    typeof obj.port === 'number' &&
    Number.isInteger(obj.port) &&
    obj.port >= 1 &&
    obj.port <= 65535;
  const hasAny =
    typeof obj.enabled === 'boolean' ||
    validMode ||
    validHost ||
    validPort ||
    typeof obj.applyToIndexer === 'boolean' ||
    typeof obj.applyToReleaseChecks === 'boolean' ||
    typeof obj.failClosedWhenProxyDown === 'boolean';
  if (!hasAny) return undefined;

  const mode: OutboundProxyMode = validMode ? (obj.mode as OutboundProxyMode) : 'direct';
  const host: '127.0.0.1' | '::1' = validHost ? (trimmedHost as '127.0.0.1' | '::1') : '127.0.0.1';
  const port = validPort ? (obj.port as number) : 9050;

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : false,
    mode,
    host,
    port,
    applyToIndexer: typeof obj.applyToIndexer === 'boolean' ? obj.applyToIndexer : true,
    applyToReleaseChecks:
      typeof obj.applyToReleaseChecks === 'boolean' ? obj.applyToReleaseChecks : true,
    failClosedWhenProxyDown:
      typeof obj.failClosedWhenProxyDown === 'boolean' ? obj.failClosedWhenProxyDown : true,
  };
}

export function parsePersistedWalletSpendCanaryConfig(
  raw: unknown
): WalletSpendCanaryConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const validMinDrop =
    typeof obj.minUnexpectedDropMlt === 'number' &&
    Number.isFinite(obj.minUnexpectedDropMlt) &&
    obj.minUnexpectedDropMlt > 0;
  const validLagPolls =
    typeof obj.confirmationLagPolls === 'number' &&
    Number.isFinite(obj.confirmationLagPolls);
  const hasAny =
    typeof obj.spendGuardEnabled === 'boolean' ||
    validMinDrop ||
    validLagPolls ||
    typeof obj.autoLockOnUnexpectedSpend === 'boolean' ||
    typeof obj.canaryEnabled === 'boolean' ||
    typeof obj.autoLockOnCanaryTrip === 'boolean';
  if (!hasAny) return undefined;

  return {
    spendGuardEnabled:
      typeof obj.spendGuardEnabled === 'boolean' ? obj.spendGuardEnabled : true,
    minUnexpectedDropMlt: validMinDrop
      ? Math.min(100_000_000, obj.minUnexpectedDropMlt as number)
      : 50,
    confirmationLagPolls: validLagPolls
      ? Math.max(1, Math.min(10, Math.round(obj.confirmationLagPolls as number)))
      : 2,
    autoLockOnUnexpectedSpend:
      typeof obj.autoLockOnUnexpectedSpend === 'boolean' ? obj.autoLockOnUnexpectedSpend : false,
    canaryEnabled: typeof obj.canaryEnabled === 'boolean' ? obj.canaryEnabled : true,
    autoLockOnCanaryTrip:
      typeof obj.autoLockOnCanaryTrip === 'boolean' ? obj.autoLockOnCanaryTrip : false,
  };
}

export function parsePersistedSsdSmartGuardConfig(
  raw: unknown
): SsdSmartGuardConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasWear = typeof obj.wearWarnPct === 'number' && Number.isFinite(obj.wearWarnPct);
  const hasForecast =
    typeof obj.forecastWarnDays === 'number' && Number.isFinite(obj.forecastWarnDays);
  const hasLogBloat =
    typeof obj.logBloatThresholdMb === 'number' && Number.isFinite(obj.logBloatThresholdMb);
  const hasAny =
    typeof obj.enabled === 'boolean' || hasWear || hasForecast || hasLogBloat;
  if (!hasAny) return undefined;

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    wearWarnPct: hasWear ? Math.max(50, Math.min(99, Math.round(obj.wearWarnPct as number))) : 85,
    forecastWarnDays: hasForecast
      ? Math.max(7, Math.min(365, Math.round(obj.forecastWarnDays as number)))
      : 30,
    logBloatThresholdMb: hasLogBloat
      ? Math.max(50, Math.min(10_240, Math.round(obj.logBloatThresholdMb as number)))
      : 250,
  };
}

export function parsePersistedBinaryIntegrityConfig(
  raw: unknown
): BinaryIntegrityConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasAny =
    typeof obj.enabled === 'boolean' || typeof obj.enforcePreOpGate === 'boolean';
  if (!hasAny) return undefined;

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    enforcePreOpGate: typeof obj.enforcePreOpGate === 'boolean' ? obj.enforcePreOpGate : true,
  };
}

export function parsePersistedBackupGuardConfig(
  raw: unknown
): BackupGuardConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasInterval =
    typeof obj.integrityCheckIntervalDays === 'number' &&
    Number.isFinite(obj.integrityCheckIntervalDays);
  const hasMaxSnapshots =
    typeof obj.maxConfigSnapshots === 'number' && Number.isFinite(obj.maxConfigSnapshots);
  const hasAny =
    typeof obj.scheduledIntegrityCheckEnabled === 'boolean' ||
    hasInterval ||
    typeof obj.configSnapshotsEnabled === 'boolean' ||
    hasMaxSnapshots ||
    typeof obj.cloudSyncScanEnabled === 'boolean';
  if (!hasAny) return undefined;

  return {
    scheduledIntegrityCheckEnabled:
      typeof obj.scheduledIntegrityCheckEnabled === 'boolean'
        ? obj.scheduledIntegrityCheckEnabled
        : true,
    integrityCheckIntervalDays: hasInterval
      ? Math.max(1, Math.min(90, Math.round(obj.integrityCheckIntervalDays as number)))
      : 7,
    configSnapshotsEnabled:
      typeof obj.configSnapshotsEnabled === 'boolean' ? obj.configSnapshotsEnabled : true,
    maxConfigSnapshots: hasMaxSnapshots
      ? Math.max(1, Math.min(20, Math.round(obj.maxConfigSnapshots as number)))
      : 5,
    cloudSyncScanEnabled:
      typeof obj.cloudSyncScanEnabled === 'boolean' ? obj.cloudSyncScanEnabled : true,
  };
}

const PERSISTED_SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

export function parsePersistedLastVaultBackupMeta(
  raw: unknown
): LastVaultBackupMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const exportedAt = typeof obj.exportedAt === 'string' ? obj.exportedAt.trim() : '';
  if (!exportedAt || !Number.isFinite(Date.parse(exportedAt))) return null;
  if (
    typeof obj.poolCountAtExport !== 'number' ||
    !Number.isFinite(obj.poolCountAtExport) ||
    obj.poolCountAtExport < 0
  ) {
    return null;
  }
  const coldAddressHash =
    typeof obj.coldAddressHash === 'string' ? obj.coldAddressHash.trim() : '';
  if (!PERSISTED_SHA256_HEX_REGEX.test(coldAddressHash)) return null;

  const out: LastVaultBackupMetadata = {
    exportedAt,
    poolCountAtExport: Math.min(100_000, Math.floor(obj.poolCountAtExport)),
    coldAddressHash: coldAddressHash.toLowerCase(),
  };
  if (
    typeof obj.formatVersion === 'number' &&
    Number.isInteger(obj.formatVersion) &&
    obj.formatVersion >= 1 &&
    obj.formatVersion <= 100
  ) {
    out.formatVersion = obj.formatVersion;
  }
  return out;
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
          : false,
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
      `Degraded temporary user-data fallback (${degradedDir}) active because all persistent profile directories overlap appDir (${this.appDir}). Move ML-PoolOps outside your user profile root or set ML_POOLOPS_USER_DATA_DIR to prevent Windows Storage Sense from purging vault.mlvault.`;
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
        safeguards: parsePersistedSafeguardsPreferences(parsed.safeguards),
        authMode:
          parsed.authMode === 'cookie_file' || parsed.authMode === 'user_pass'
            ? parsed.authMode
            : undefined,
        autoRollbackOnFailure:
          typeof parsed.autoRollbackOnFailure === 'boolean'
            ? parsed.autoRollbackOnFailure
            : undefined,
        autoInstallEnabled:
          typeof parsed.autoInstallEnabled === 'boolean' ? parsed.autoInstallEnabled : undefined,
        vpnGuard: parsePersistedVpnGuardConfig(parsed.vpnGuard),
        alertNotifier: parsePersistedAlertNotifierConfig(parsed.alertNotifier),
        hudSecurity: parsePersistedHudSecurityConfig(parsed.hudSecurity),
        upsPower: parsePersistedUpsPowerConfig(
          parsed.upsPower ?? (parsed as Record<string, unknown>).upsGuard
        ),
        thermalGuard: parsePersistedThermalGuardConfig(parsed.thermalGuard),
        outboundProxy: parsePersistedOutboundProxyConfig(parsed.outboundProxy),
        walletSpendCanary: parsePersistedWalletSpendCanaryConfig(parsed.walletSpendCanary),
        ssdSmartGuard: parsePersistedSsdSmartGuardConfig(parsed.ssdSmartGuard),
        binaryIntegrity: parsePersistedBinaryIntegrityConfig(parsed.binaryIntegrity),
        backupGuard: parsePersistedBackupGuardConfig(parsed.backupGuard),
        lastVaultBackupMeta:
          parsed.lastVaultBackupMeta === undefined
            ? undefined
            : parsePersistedLastVaultBackupMeta(parsed.lastVaultBackupMeta),
      };
    } catch {
      return null;
    }
  }

  public saveUserProfile(profile: PersistedUserProfile): void {
    if (!this.isOutsideAppDir) return;
    // Strip any accidental secret fields from alertNotifier before persisting non-secret profile JSON
    const sanitizedProfile: PersistedUserProfile = {
      ...profile,
      alertNotifier: profile.alertNotifier
        ? parsePersistedAlertNotifierConfig(profile.alertNotifier)
        : undefined,
      safeguards: profile.safeguards
        ? parsePersistedSafeguardsPreferences(profile.safeguards)
        : undefined,
      vpnGuard: profile.vpnGuard ? parsePersistedVpnGuardConfig(profile.vpnGuard) : undefined,
      hudSecurity: profile.hudSecurity
        ? parsePersistedHudSecurityConfig(profile.hudSecurity)
        : undefined,
      upsPower: profile.upsPower ? parsePersistedUpsPowerConfig(profile.upsPower) : undefined,
      thermalGuard: profile.thermalGuard
        ? parsePersistedThermalGuardConfig(profile.thermalGuard)
        : undefined,
      outboundProxy: profile.outboundProxy
        ? parsePersistedOutboundProxyConfig(profile.outboundProxy)
        : undefined,
      walletSpendCanary: profile.walletSpendCanary
        ? parsePersistedWalletSpendCanaryConfig(profile.walletSpendCanary)
        : undefined,
      ssdSmartGuard: profile.ssdSmartGuard
        ? parsePersistedSsdSmartGuardConfig(profile.ssdSmartGuard)
        : undefined,
      binaryIntegrity: profile.binaryIntegrity
        ? parsePersistedBinaryIntegrityConfig(profile.binaryIntegrity)
        : undefined,
      backupGuard: profile.backupGuard
        ? parsePersistedBackupGuardConfig(profile.backupGuard)
        : undefined,
      lastVaultBackupMeta:
        profile.lastVaultBackupMeta === undefined
          ? undefined
          : parsePersistedLastVaultBackupMeta(profile.lastVaultBackupMeta),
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
}
