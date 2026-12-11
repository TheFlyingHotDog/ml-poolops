import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  AuditLogEntry,
  BackupGuardConfig,
  BackupGuardStatus,
  ConfigSnapshotSummary,
  ExposedBackupFile,
  LastVaultBackupMetadata,
} from '../shared/types.ts';
import {
  hardenWindowsDirectoryAcl,
  isPathInside,
  writeJsonAtomically,
} from './userDataStore.ts';
import {
  dpapiProtectUtf8,
  dpapiUnprotectUtf8WithMeta,
} from './vaultCrypto.ts';

/**
 * Tier 2 #13 — Backup Drift Detection, Scheduled Vault Integrity Checks,
 * DPAPI-Sealed Local Config Snapshot Rotation & Cloud-Sync Exposure Scanner.
 *
 * Security & privacy invariants:
 * - Zero raw cold withdrawal/decommission addresses are ever stored or logged in
 *   drift metadata — only normalized SHA-256 digests (`computeColdAddressesHash`).
 * - Config snapshots live strictly inside `<userDataDir>/backups/` under user-only
 *   NTFS ACLs (NEVER inside the application/repository directory) and are sealed
 *   with Windows DPAPI (CurrentUser) on `win32` (fail-closed if DPAPI fails).
 * - Cloud-sync / Desktop / Downloads exposure scanning is strictly read-only,
 *   non-destructive, top-level only, bounded to 500 directory entries per root,
 *   and returns sanitized filenames + folder categories only (zero raw `C:\Users\...` paths).
 */

export const DEFAULT_BACKUP_GUARD_CONFIG: BackupGuardConfig = {
  scheduledIntegrityCheckEnabled: true,
  integrityCheckIntervalDays: 7,
  configSnapshotsEnabled: true,
  maxConfigSnapshots: 5,
  cloudSyncScanEnabled: true,
};

export const BACKUP_SNAPSHOTS_DIR_NAME = 'backups';
export const SNAPSHOT_FILE_PREFIX = 'profile-snapshot-';
export const SNAPSHOT_FILE_SUFFIX = '.json';
export const SNAPSHOT_FILE_REGEX = /^profile-snapshot-(\d{8}-\d{6}-\d{3})\.json$/;

const MS_PER_DAY = 86_400_000;
const MIN_INTEGRITY_INTERVAL_DAYS = 1;
const MAX_INTEGRITY_INTERVAL_DAYS = 90;
const MIN_MAX_CONFIG_SNAPSHOTS = 1;
const MAX_MAX_CONFIG_SNAPSHOTS = 20;
const MAX_CLOUD_SCAN_ENTRIES_PER_DIR = 500;
const MAX_EXPOSED_FILES_REPORTED = 64;
const MAX_SNAPSHOT_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_LISTED_SNAPSHOTS = 100;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

const RECOVERY_INSTRUCTIONS_REGEX = /^recovery[_ -]?instructions.*\.txt$/i;
const RECOVERY_SHEET_REGEX = /recovery.*sheet.*\.txt$/i;
const MINTLAYER_SEED_REGEX = /mintlayer.*seed.*\.txt$/i;
const MINTLAYER_MNEMONIC_REGEX = /mintlayer.*mnemonic.*\.txt$/i;
const SEED_PHRASE_REGEX = /seed.*phrase.*\.txt$/i;

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

export interface BackupGuardIntegrityResult {
  ok: boolean;
  detail: string;
}

export interface CloudSyncScanRoot {
  dirPath: string;
  folderCategory: string;
}

export interface PersistedConfigSnapshotEnvelope {
  schema: 'ml-poolops.config-snapshot.v1';
  createdAt: string;
  dpapiSealed: boolean;
  payloadSha256: string;
  dpapiProtectedPayloadBase64?: string;
  unsealedPayloadBase64?: string;
}

export interface BackupGuardOptions {
  userDataDir: string;
  appDir?: string;
  initialConfig?: Partial<BackupGuardConfig>;
  initialLastBackupMeta?: LastVaultBackupMetadata | null;
  runVaultIntegrityCheckFn?: () => Promise<BackupGuardIntegrityResult> | BackupGuardIntegrityResult;
  log?: LogCallback;
  onExposureAlert?: (
    exposedFiles: ExposedBackupFile[],
    status: BackupGuardStatus
  ) => void | Promise<void>;
  onIntegrityCheckFailed?: (
    detail: string,
    status: BackupGuardStatus
  ) => void | Promise<void>;
  dpapiProtectFn?: (plaintext: string) => string | null;
  dpapiUnprotectFn?: (
    protectedBase64: string
  ) => { value: string; usedLegacyNullEntropy: boolean } | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  defaultCloudSyncRoots?: CloudSyncScanRoot[];
}

function sha256Utf8Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function sanitizeLastBackupMeta(
  raw: LastVaultBackupMetadata | null | undefined
): LastVaultBackupMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const exportedAt = typeof raw.exportedAt === 'string' ? raw.exportedAt.trim() : '';
  if (!exportedAt || !Number.isFinite(Date.parse(exportedAt))) return null;
  if (
    typeof raw.poolCountAtExport !== 'number' ||
    !Number.isFinite(raw.poolCountAtExport) ||
    raw.poolCountAtExport < 0
  ) {
    return null;
  }
  const coldHash = typeof raw.coldAddressHash === 'string' ? raw.coldAddressHash.trim() : '';
  if (!SHA256_HEX_REGEX.test(coldHash)) return null;

  const out: LastVaultBackupMetadata = {
    exportedAt,
    poolCountAtExport: Math.min(100_000, Math.floor(raw.poolCountAtExport)),
    coldAddressHash: coldHash.toLowerCase(),
  };
  if (
    typeof raw.formatVersion === 'number' &&
    Number.isInteger(raw.formatVersion) &&
    raw.formatVersion >= 1 &&
    raw.formatVersion <= 100
  ) {
    out.formatVersion = raw.formatVersion;
  }
  return out;
}

function normalizeConfig(
  base: BackupGuardConfig,
  partial?: Partial<BackupGuardConfig> | null
): BackupGuardConfig {
  if (!partial || typeof partial !== 'object') {
    return { ...base };
  }
  const intervalDays =
    typeof partial.integrityCheckIntervalDays === 'number' &&
    Number.isFinite(partial.integrityCheckIntervalDays)
      ? Math.max(
          MIN_INTEGRITY_INTERVAL_DAYS,
          Math.min(MAX_INTEGRITY_INTERVAL_DAYS, Math.round(partial.integrityCheckIntervalDays))
        )
      : base.integrityCheckIntervalDays;

  const maxSnapshots =
    typeof partial.maxConfigSnapshots === 'number' && Number.isFinite(partial.maxConfigSnapshots)
      ? Math.max(
          MIN_MAX_CONFIG_SNAPSHOTS,
          Math.min(MAX_MAX_CONFIG_SNAPSHOTS, Math.round(partial.maxConfigSnapshots))
        )
      : base.maxConfigSnapshots;

  return {
    scheduledIntegrityCheckEnabled:
      typeof partial.scheduledIntegrityCheckEnabled === 'boolean'
        ? partial.scheduledIntegrityCheckEnabled
        : base.scheduledIntegrityCheckEnabled,
    integrityCheckIntervalDays: intervalDays,
    configSnapshotsEnabled:
      typeof partial.configSnapshotsEnabled === 'boolean'
        ? partial.configSnapshotsEnabled
        : base.configSnapshotsEnabled,
    maxConfigSnapshots: maxSnapshots,
    cloudSyncScanEnabled:
      typeof partial.cloudSyncScanEnabled === 'boolean'
        ? partial.cloudSyncScanEnabled
        : base.cloudSyncScanEnabled,
  };
}

function formatSnapshotTimestampUtc(ms: number): string {
  const d = new Date(ms);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  const mmm = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}-${mmm}`;
}

function sanitizeFolderCategory(rawCategory: string): string {
  const trimmed = String(rawCategory || '').trim();
  if (!trimmed) return 'Cloud/Public Folder';
  // Strip any accidental raw OS user-profile/drive/UNC path fragments so raw C:\Users\<name>\... never leaks
  const cleaned = trimmed
    .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+[\\/]?/i, '')
    .replace(/[A-Za-z]:[\\/][^,\r\n]*/g, '')
    .replace(/\\\\[^\s]+/g, '')
    .replace(/\/(?:Users|home)\/[^/\s]+\/?/gi, '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 64) : 'Cloud/Public Folder';
}

function extractBaseFileName(rawName: string): string {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) return '';
  return path.win32.basename(path.posix.basename(trimmed)).trim();
}

/**
 * Normalizes (trim, lowercase, dedupe, deterministic sort) a list of cold withdrawal/decommission
 * addresses and returns their SHA-256 hex digest. Zero raw addresses are ever stored or logged.
 */
export function computeColdAddressesHash(addresses: readonly string[]): string {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return sha256Utf8Hex('');
  }
  const unique = new Set<string>();
  for (const raw of addresses) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().toLowerCase();
    if (normalized.length > 0) {
      unique.add(normalized);
    }
  }
  const sorted = Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Utf8Hex(sorted.join('\n'));
}

const EMPTY_COLD_ADDRESSES_HASH = computeColdAddressesHash([]);

/**
 * Pure backup drift evaluator comparing live pool count and cold-address digest against
 * the last recorded `.mlvault` backup export metadata.
 */
export function evaluateBackupDrift(
  meta: LastVaultBackupMetadata | null,
  currentPoolCount: number,
  currentColdAddressHash: string
): { backupDrifted: boolean; driftReasons: string[] } {
  const safePoolCount =
    typeof currentPoolCount === 'number' && Number.isFinite(currentPoolCount) && currentPoolCount >= 0
      ? Math.floor(currentPoolCount)
      : 0;
  const safeColdHash =
    typeof currentColdAddressHash === 'string' && currentColdAddressHash.trim().length > 0
      ? currentColdAddressHash.trim().toLowerCase()
      : EMPTY_COLD_ADDRESSES_HASH;

  if (!meta) {
    if (safePoolCount > 0 || safeColdHash !== EMPTY_COLD_ADDRESSES_HASH) {
      return {
        backupDrifted: true,
        driftReasons: [
          'No .mlvault backup export has been recorded yet for your active pools/cold addresses.',
        ],
      };
    }
    return {
      backupDrifted: false,
      driftReasons: [],
    };
  }

  const driftReasons: string[] = [];
  if (safePoolCount !== meta.poolCountAtExport) {
    driftReasons.push(
      `Pool count changed since last .mlvault backup (was ${meta.poolCountAtExport}, now ${safePoolCount}).`
    );
  }
  if (safeColdHash !== meta.coldAddressHash.trim().toLowerCase()) {
    driftReasons.push(
      'Cold withdrawal/decommission address configuration changed since last .mlvault backup.'
    );
  }

  return {
    backupDrifted: driftReasons.length > 0,
    driftReasons,
  };
}

/**
 * Pure filename matcher detecting sensitive vault backup, recovery instruction, or plaintext
 * seed/mnemonic files placed inside cloud-synced or public folders. Returns a plain-English
 * risk reason when matched, or `null` for benign filenames.
 */
export function matchExposedBackupFilename(fileName: string): string | null {
  const base = extractBaseFileName(fileName);
  if (!base) return null;
  const lower = base.toLowerCase();

  if (lower.endsWith('.mlvault')) {
    return 'Encrypted .mlvault backup stored in cloud-synced or public folder';
  }
  if (RECOVERY_INSTRUCTIONS_REGEX.test(base) || RECOVERY_SHEET_REGEX.test(base)) {
    return 'Plaintext recovery instructions stored in cloud-synced or public folder';
  }
  if (
    MINTLAYER_SEED_REGEX.test(base) ||
    MINTLAYER_MNEMONIC_REGEX.test(base) ||
    SEED_PHRASE_REGEX.test(base)
  ) {
    return 'Possible plaintext seed/mnemonic file in cloud-synced or public folder';
  }
  return null;
}

/**
 * Validates an incoming partial `BackupGuardConfig` payload (e.g. from HTTP API or direct callers).
 */
export function validateBackupGuardConfigPartial(
  raw: unknown
): { ok: boolean; value?: Partial<BackupGuardConfig>; error?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Backup guard config payload must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<BackupGuardConfig> = {};

  if (obj.scheduledIntegrityCheckEnabled !== undefined) {
    if (typeof obj.scheduledIntegrityCheckEnabled !== 'boolean') {
      return { ok: false, error: 'scheduledIntegrityCheckEnabled must be a boolean.' };
    }
    out.scheduledIntegrityCheckEnabled = obj.scheduledIntegrityCheckEnabled;
  }

  if (obj.integrityCheckIntervalDays !== undefined) {
    if (
      typeof obj.integrityCheckIntervalDays !== 'number' ||
      !Number.isInteger(obj.integrityCheckIntervalDays) ||
      obj.integrityCheckIntervalDays < MIN_INTEGRITY_INTERVAL_DAYS ||
      obj.integrityCheckIntervalDays > MAX_INTEGRITY_INTERVAL_DAYS
    ) {
      return {
        ok: false,
        error: `integrityCheckIntervalDays must be an integer between ${MIN_INTEGRITY_INTERVAL_DAYS} and ${MAX_INTEGRITY_INTERVAL_DAYS}.`,
      };
    }
    out.integrityCheckIntervalDays = obj.integrityCheckIntervalDays;
  }

  if (obj.configSnapshotsEnabled !== undefined) {
    if (typeof obj.configSnapshotsEnabled !== 'boolean') {
      return { ok: false, error: 'configSnapshotsEnabled must be a boolean.' };
    }
    out.configSnapshotsEnabled = obj.configSnapshotsEnabled;
  }

  if (obj.maxConfigSnapshots !== undefined) {
    if (
      typeof obj.maxConfigSnapshots !== 'number' ||
      !Number.isInteger(obj.maxConfigSnapshots) ||
      obj.maxConfigSnapshots < MIN_MAX_CONFIG_SNAPSHOTS ||
      obj.maxConfigSnapshots > MAX_MAX_CONFIG_SNAPSHOTS
    ) {
      return {
        ok: false,
        error: `maxConfigSnapshots must be an integer between ${MIN_MAX_CONFIG_SNAPSHOTS} and ${MAX_MAX_CONFIG_SNAPSHOTS}.`,
      };
    }
    out.maxConfigSnapshots = obj.maxConfigSnapshots;
  }

  if (obj.cloudSyncScanEnabled !== undefined) {
    if (typeof obj.cloudSyncScanEnabled !== 'boolean') {
      return { ok: false, error: 'cloudSyncScanEnabled must be a boolean.' };
    }
    out.cloudSyncScanEnabled = obj.cloudSyncScanEnabled;
  }

  return { ok: true, value: out };
}

/**
 * Resolves the deduplicated list of default read-only cloud-synced and public folders
 * to inspect for exposed backup or plaintext recovery files.
 */
export function resolveDefaultCloudSyncRoots(
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): CloudSyncScanRoot[] {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const seen = new Set<string>();
  const roots: CloudSyncScanRoot[] = [];

  const addRoot = (rawDir: string | undefined, folderCategory: string): void => {
    if (typeof rawDir !== 'string') return;
    const trimmed = rawDir.trim();
    if (!trimmed) return;
    const resolved = pathApi.resolve(trimmed);
    const dedupeKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    roots.push({
      dirPath: resolved,
      folderCategory: sanitizeFolderCategory(folderCategory),
    });
  };

  if (platform === 'win32') {
    const oneDriveSources: Array<{ dir: string | undefined; label: string }> = [
      { dir: env.OneDrive, label: 'OneDrive' },
      { dir: env.OneDriveConsumer, label: 'OneDrive' },
      { dir: env.OneDriveCommercial, label: 'OneDrive Commercial' },
    ];
    for (const src of oneDriveSources) {
      if (typeof src.dir === 'string' && src.dir.trim().length > 0) {
        const base = src.dir.trim();
        addRoot(base, src.label);
        addRoot(pathApi.join(base, 'Desktop'), `${src.label}/Desktop`);
        addRoot(pathApi.join(base, 'Documents'), `${src.label}/Documents`);
      }
    }

    const userProfile =
      (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim()) || homedir.trim();
    if (userProfile) {
      const profileOneDrive = pathApi.join(userProfile, 'OneDrive');
      addRoot(profileOneDrive, 'OneDrive');
      addRoot(pathApi.join(profileOneDrive, 'Desktop'), 'OneDrive/Desktop');
      addRoot(pathApi.join(profileOneDrive, 'Documents'), 'OneDrive/Documents');
      addRoot(pathApi.join(userProfile, 'Desktop'), 'Desktop');
      addRoot(pathApi.join(userProfile, 'Downloads'), 'Downloads');
    }
    return roots;
  }

  const trimmedHome = homedir.trim();
  if (trimmedHome) {
    addRoot(pathApi.join(trimmedHome, 'OneDrive'), 'OneDrive');
    addRoot(pathApi.join(trimmedHome, 'OneDrive', 'Desktop'), 'OneDrive/Desktop');
    addRoot(pathApi.join(trimmedHome, 'OneDrive', 'Documents'), 'OneDrive/Documents');
    addRoot(pathApi.join(trimmedHome, 'Desktop'), 'Desktop');
    addRoot(pathApi.join(trimmedHome, 'Downloads'), 'Downloads');
  }

  return roots;
}

export class BackupGuard {
  private readonly userDataDir: string;
  private readonly appDir: string | null;
  private readonly isUserDataIsolated: boolean;
  private readonly backupsDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homedir: string;
  private readonly defaultCloudSyncRoots?: CloudSyncScanRoot[];
  private readonly dpapiProtectFn: (plaintext: string) => string | null;
  private readonly dpapiUnprotectFn: (
    protectedBase64: string
  ) => { value: string; usedLegacyNullEntropy: boolean } | null;
  private readonly log?: LogCallback;
  private runVaultIntegrityCheckFn?: BackupGuardOptions['runVaultIntegrityCheckFn'];
  private onExposureAlert?: BackupGuardOptions['onExposureAlert'];
  private onIntegrityCheckFailed?: BackupGuardOptions['onIntegrityCheckFailed'];

  private config: BackupGuardConfig;
  private lastBackupMeta: LastVaultBackupMetadata | null;
  private currentPoolCount = 0;
  private currentColdAddressHash: string = EMPTY_COLD_ADDRESSES_HASH;
  private backupDrifted = false;
  private driftReasons: string[] = [];

  private lastScheduledIntegrityCheckAt: string | null = null;
  private nextScheduledIntegrityCheckAt: string | null = null;
  private lastIntegrityOk: boolean | null = null;
  private lastIntegrityDetail: string;

  private configSnapshots: ConfigSnapshotSummary[] = [];
  private lastSnapshotAt: string | null = null;
  private lastSnapshotTimestampMs = 0;

  private exposedBackupFiles: ExposedBackupFile[] = [];
  private lastCloudScanAt: string | null = null;
  private cloudScanError: string | null = null;
  private lastAlertedExposureSignature: string | null = null;

  constructor(options: BackupGuardOptions) {
    this.userDataDir = path.resolve(options.userDataDir);
    this.appDir = options.appDir ? path.resolve(options.appDir) : null;
    this.isUserDataIsolated = this.appDir ? !isPathInside(this.userDataDir, this.appDir) : true;
    this.backupsDir = path.resolve(this.userDataDir, BACKUP_SNAPSHOTS_DIR_NAME);

    if (!isPathInside(this.backupsDir, this.userDataDir)) {
      throw new Error('Backup snapshots directory must stay strictly confined within userDataDir.');
    }

    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.homedir = options.homedir ?? os.homedir();
    this.defaultCloudSyncRoots = options.defaultCloudSyncRoots;
    this.dpapiProtectFn = options.dpapiProtectFn ?? dpapiProtectUtf8;
    this.dpapiUnprotectFn = options.dpapiUnprotectFn ?? dpapiUnprotectUtf8WithMeta;
    this.log = options.log;
    this.runVaultIntegrityCheckFn = options.runVaultIntegrityCheckFn;
    this.onExposureAlert = options.onExposureAlert;
    this.onIntegrityCheckFailed = options.onIntegrityCheckFailed;

    this.config = normalizeConfig(DEFAULT_BACKUP_GUARD_CONFIG, options.initialConfig);
    this.lastBackupMeta = sanitizeLastBackupMeta(options.initialLastBackupMeta);
    this.lastIntegrityDetail = this.config.scheduledIntegrityCheckEnabled
      ? 'Scheduled vault integrity check has not run yet.'
      : 'Scheduled vault integrity checks are disabled.';

    this.recomputeDrift();
    if (this.isUserDataIsolated && fs.existsSync(this.backupsDir)) {
      this.listConfigSnapshots();
    }
  }

  public setVaultIntegrityCheckFn(fn: BackupGuardOptions['runVaultIntegrityCheckFn']): void {
    this.runVaultIntegrityCheckFn = fn;
  }

  public setOnExposureAlertCallback(cb: BackupGuardOptions['onExposureAlert']): void {
    this.onExposureAlert = cb;
  }

  public getBackupsDir(): string {
    return this.backupsDir;
  }

  private recomputeDrift(): void {
    const evaluated = evaluateBackupDrift(
      this.lastBackupMeta,
      this.currentPoolCount,
      this.currentColdAddressHash
    );
    this.backupDrifted = evaluated.backupDrifted;
    this.driftReasons = evaluated.driftReasons;
  }

  private recomputeNextIntegrityCheckAt(): void {
    if (!this.config.scheduledIntegrityCheckEnabled || !this.lastScheduledIntegrityCheckAt) {
      this.nextScheduledIntegrityCheckAt = null;
      return;
    }
    const lastMs = Date.parse(this.lastScheduledIntegrityCheckAt);
    if (!Number.isFinite(lastMs)) {
      this.nextScheduledIntegrityCheckAt = null;
      return;
    }
    this.nextScheduledIntegrityCheckAt = new Date(
      lastMs + this.config.integrityCheckIntervalDays * MS_PER_DAY
    ).toISOString();
  }

  private buildSummary(): string {
    const findings: string[] = [];
    if (this.lastIntegrityOk === false) {
      findings.push('Vault integrity check failed');
    }
    if (this.exposedBackupFiles.length > 0) {
      findings.push(
        `${this.exposedBackupFiles.length} exposed backup/recovery file(s) detected in cloud-synced or public folder(s)`
      );
    }
    if (this.backupDrifted) {
      findings.push(
        this.driftReasons[0]
          ? `Backup drift: ${this.driftReasons[0]}`
          : 'Backup drift detected — export a fresh .mlvault backup'
      );
    }
    if (this.cloudScanError) {
      findings.push(`Cloud-sync exposure scan warning: ${this.cloudScanError}`);
    }

    if (findings.length > 0) {
      return findings.join(' · ');
    }

    const snapCount = this.configSnapshots.length;
    if (this.lastBackupMeta) {
      return `Backup posture healthy — .mlvault backup matches ${this.currentPoolCount} pool(s), ${snapCount} config snapshot(s) stored, 0 exposed files.`;
    }
    return `Backup posture clear — no active pools or cold addresses requiring backup yet; ${snapCount} config snapshot(s) stored, 0 exposed files.`;
  }

  public getStatus(): BackupGuardStatus {
    return {
      config: { ...this.config },
      backupDrifted: this.backupDrifted,
      driftReasons: [...this.driftReasons],
      lastBackupMeta: this.lastBackupMeta ? { ...this.lastBackupMeta } : null,
      currentPoolCount: this.currentPoolCount,
      currentColdAddressHash: this.currentColdAddressHash,
      lastScheduledIntegrityCheckAt: this.lastScheduledIntegrityCheckAt,
      nextScheduledIntegrityCheckAt: this.nextScheduledIntegrityCheckAt,
      lastIntegrityOk: this.lastIntegrityOk,
      lastIntegrityDetail: this.lastIntegrityDetail,
      configSnapshots: this.configSnapshots.map((s) => ({ ...s })),
      lastSnapshotAt: this.lastSnapshotAt,
      exposedBackupFiles: this.exposedBackupFiles.map((f) => ({ ...f })),
      lastCloudScanAt: this.lastCloudScanAt,
      cloudScanError: this.cloudScanError,
      summary: this.buildSummary(),
    };
  }

  /**
   * Validates and applies a partial `BackupGuardConfig` update.
   * Throws a descriptive `Error` when any supplied value is out of bounds or wrong type.
   */
  public updateConfig(partial: Partial<BackupGuardConfig>): BackupGuardStatus {
    const validation = validateBackupGuardConfigPartial(partial);
    if (!validation.ok || !validation.value) {
      throw new Error(validation.error || 'Invalid backup guard configuration.');
    }

    const prevCloudEnabled = this.config.cloudSyncScanEnabled;
    this.config = normalizeConfig(this.config, validation.value);
    this.recomputeNextIntegrityCheckAt();

    if (!this.config.scheduledIntegrityCheckEnabled && this.lastScheduledIntegrityCheckAt === null) {
      this.lastIntegrityDetail = 'Scheduled vault integrity checks are disabled.';
    } else if (
      this.config.scheduledIntegrityCheckEnabled &&
      this.lastScheduledIntegrityCheckAt === null
    ) {
      this.lastIntegrityDetail = 'Scheduled vault integrity check has not run yet.';
    }

    if (prevCloudEnabled && !this.config.cloudSyncScanEnabled) {
      this.exposedBackupFiles = [];
      this.cloudScanError = null;
      this.lastAlertedExposureSignature = null;
    }

    return this.getStatus();
  }

  /**
   * Records a freshly exported `.mlvault` backup alongside the current pool count and hashed
   * cold-address set, immediately clearing backup drift. Returns the sanitized metadata to
   * persist in `user-profile.json`.
   */
  public recordVaultBackupExport(
    poolCount: number,
    coldAddresses: readonly string[],
    formatVersion?: number,
    nowMs: number = Date.now()
  ): LastVaultBackupMetadata {
    const safePoolCount =
      typeof poolCount === 'number' && Number.isFinite(poolCount) && poolCount >= 0
        ? Math.min(100_000, Math.floor(poolCount))
        : 0;
    const coldAddressHash = computeColdAddressesHash(coldAddresses);
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();

    const meta: LastVaultBackupMetadata = {
      exportedAt: new Date(safeNowMs).toISOString(),
      poolCountAtExport: safePoolCount,
      coldAddressHash,
    };
    if (
      typeof formatVersion === 'number' &&
      Number.isInteger(formatVersion) &&
      formatVersion >= 1 &&
      formatVersion <= 100
    ) {
      meta.formatVersion = formatVersion;
    }

    this.lastBackupMeta = meta;
    this.currentPoolCount = safePoolCount;
    this.currentColdAddressHash = coldAddressHash;
    this.recomputeDrift();

    this.log?.(
      'security',
      'Recorded .mlvault backup export baseline',
      `Recorded backup metadata for ${safePoolCount} pool(s) (cold-address digest ${coldAddressHash.slice(0, 12)}...). Backup drift cleared.`,
      'success'
    );

    return { ...meta };
  }

  /**
   * Updates the live pool count and cold withdrawal/decommission address digest,
   * immediately recomputing backup drift status.
   */
  public updateLivePortfolioContext(
    poolCount: number,
    coldAddresses: readonly string[]
  ): BackupGuardStatus {
    this.currentPoolCount =
      typeof poolCount === 'number' && Number.isFinite(poolCount) && poolCount >= 0
        ? Math.min(100_000, Math.floor(poolCount))
        : 0;
    this.currentColdAddressHash = computeColdAddressesHash(coldAddresses);
    this.recomputeDrift();
    return this.getStatus();
  }

  /**
   * Executes the wired vault cryptographic integrity verification immediately and updates
   * scheduled-check timestamps and status fields.
   */
  public async runVaultIntegrityCheckNow(
    nowMs: number = Date.now()
  ): Promise<{ ok: boolean; detail: string; status: BackupGuardStatus }> {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const nowIso = new Date(safeNowMs).toISOString();

    if (!this.runVaultIntegrityCheckFn) {
      this.lastIntegrityOk = null;
      this.lastIntegrityDetail = 'No vault integrity verification callback is configured.';
      return {
        ok: false,
        detail: this.lastIntegrityDetail,
        status: this.getStatus(),
      };
    }

    try {
      const result = await this.runVaultIntegrityCheckFn();
      const ok = Boolean(result?.ok);
      const detail =
        typeof result?.detail === 'string' && result.detail.trim().length > 0
          ? result.detail.trim()
          : ok
            ? 'Vault integrity check passed.'
            : 'Vault integrity check reported a verification failure.';

      this.lastScheduledIntegrityCheckAt = nowIso;
      this.recomputeNextIntegrityCheckAt();
      this.lastIntegrityOk = ok;
      this.lastIntegrityDetail = detail;

      if (!ok) {
        this.log?.('security', 'Scheduled Vault Integrity Check Failed', detail, 'warning');
        if (this.onIntegrityCheckFailed) {
          try {
            await this.onIntegrityCheckFailed(detail, this.getStatus());
          } catch {
            // Do not break guard check if alert callback fails
          }
        }
      }

      return { ok, detail, status: this.getStatus() };
    } catch (err) {
      const detail = `Vault integrity check threw an error: ${err instanceof Error ? err.message : String(err)}`;
      this.lastScheduledIntegrityCheckAt = nowIso;
      this.recomputeNextIntegrityCheckAt();
      this.lastIntegrityOk = false;
      this.lastIntegrityDetail = detail;

      this.log?.('security', 'Scheduled Vault Integrity Check Error', detail, 'warning');
      if (this.onIntegrityCheckFailed) {
        try {
          await this.onIntegrityCheckFailed(detail, this.getStatus());
        } catch {
          // Ignore alert callback errors
        }
      }

      return { ok: false, detail, status: this.getStatus() };
    }
  }

  /**
   * Runs `runVaultIntegrityCheckNow()` when scheduled integrity checks are enabled and
   * either no check has run yet or at least `integrityCheckIntervalDays` have elapsed.
   */
  public async runScheduledIntegrityCheckIfDue(nowMs: number = Date.now()): Promise<{
    ran: boolean;
    ok: boolean | null;
    detail: string;
    status: BackupGuardStatus;
  }> {
    const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!this.config.scheduledIntegrityCheckEnabled) {
      return {
        ran: false,
        ok: this.lastIntegrityOk,
        detail: 'Scheduled vault integrity checks are disabled.',
        status: this.getStatus(),
      };
    }

    const intervalMs = this.config.integrityCheckIntervalDays * MS_PER_DAY;
    const lastMs = this.lastScheduledIntegrityCheckAt
      ? Date.parse(this.lastScheduledIntegrityCheckAt)
      : NaN;
    const isDue =
      !this.lastScheduledIntegrityCheckAt || !Number.isFinite(lastMs) || safeNowMs - lastMs >= intervalMs;

    if (!isDue) {
      return {
        ran: false,
        ok: this.lastIntegrityOk,
        detail: this.lastIntegrityDetail,
        status: this.getStatus(),
      };
    }

    const res = await this.runVaultIntegrityCheckNow(safeNowMs);
    return {
      ran: true,
      ok: res.ok,
      detail: res.detail,
      status: res.status,
    };
  }

  /**
   * Seals `profileJsonString` (using Windows DPAPI on `win32`; clean JSON envelope on
   * non-Windows test hosts), writes atomically to `<userDataDir>/backups/profile-snapshot-<YYYYMMDD-HHMMSS-mmm>.json`,
   * and rotates older snapshots to keep at most `config.maxConfigSnapshots` files.
   */
  public async createConfigSnapshot(
    profileJsonString: string,
    opts?: { force?: boolean; nowMs?: number }
  ): Promise<ConfigSnapshotSummary | null> {
    if (!this.config.configSnapshotsEnabled && opts?.force !== true) {
      return null;
    }
    if (!this.isUserDataIsolated) {
      this.log?.(
        'security',
        'Blocked config snapshot inside app directory',
        'Refused to write profile config snapshot because userDataDir is not isolated outside appDir.',
        'warning'
      );
      return null;
    }
    if (
      typeof profileJsonString !== 'string' ||
      profileJsonString.length === 0 ||
      Buffer.byteLength(profileJsonString, 'utf8') > MAX_SNAPSHOT_PAYLOAD_BYTES
    ) {
      return null;
    }

    let envelope: PersistedConfigSnapshotEnvelope;
    let tsMs =
      typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs)
        ? Math.floor(opts.nowMs)
        : Date.now();
    if (tsMs <= this.lastSnapshotTimestampMs) {
      tsMs = this.lastSnapshotTimestampMs + 1;
    }

    try {
      fs.mkdirSync(this.backupsDir, { recursive: true, mode: 0o700 });
      hardenWindowsDirectoryAcl(this.backupsDir);
    } catch (err) {
      this.log?.(
        'security',
        'Config snapshot directory error',
        `Unable to prepare isolated backups directory: ${err instanceof Error ? err.message : String(err)}`,
        'warning'
      );
      return null;
    }

    let fileName = `${SNAPSHOT_FILE_PREFIX}${formatSnapshotTimestampUtc(tsMs)}${SNAPSHOT_FILE_SUFFIX}`;
    let targetPath = path.resolve(this.backupsDir, fileName);
    while (fs.existsSync(targetPath)) {
      tsMs += 1;
      fileName = `${SNAPSHOT_FILE_PREFIX}${formatSnapshotTimestampUtc(tsMs)}${SNAPSHOT_FILE_SUFFIX}`;
      targetPath = path.resolve(this.backupsDir, fileName);
    }
    this.lastSnapshotTimestampMs = tsMs;

    if (!isPathInside(targetPath, this.backupsDir)) {
      return null;
    }

    const createdAt = new Date(tsMs).toISOString();
    const payloadSha256 = sha256Utf8Hex(profileJsonString);

    if (this.platform === 'win32') {
      const protectedBase64 = this.dpapiProtectFn(profileJsonString);
      if (!protectedBase64) {
        // Fail closed on Windows: never downgrade a DPAPI-protected snapshot to cleartext on disk
        this.log?.(
          'security',
          'Config snapshot DPAPI sealing unavailable',
          'Windows DPAPI (CurrentUser) protection failed while creating profile config snapshot; snapshot aborted (fail closed).',
          'warning'
        );
        return null;
      }
      envelope = {
        schema: 'ml-poolops.config-snapshot.v1',
        createdAt,
        dpapiSealed: true,
        payloadSha256,
        dpapiProtectedPayloadBase64: protectedBase64,
      };
    } else {
      envelope = {
        schema: 'ml-poolops.config-snapshot.v1',
        createdAt,
        dpapiSealed: false,
        payloadSha256,
        unsealedPayloadBase64: Buffer.from(profileJsonString, 'utf8').toString('base64'),
      };
    }

    const wrote = writeJsonAtomically(targetPath, envelope, 'backup-config-snapshot');
    if (!wrote) {
      return null;
    }

    this.rotateConfigSnapshots();
    const listed = this.listConfigSnapshots();
    const createdEntry = listed.find((s) => s.fileName === fileName);
    if (createdEntry) {
      return { ...createdEntry };
    }

    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(targetPath).size;
    } catch {
      sizeBytes = Buffer.byteLength(JSON.stringify(envelope, null, 2), 'utf8');
    }
    const fallbackSummary: ConfigSnapshotSummary = {
      fileName,
      createdAt,
      sizeBytes,
      dpapiSealed: envelope.dpapiSealed,
    };
    this.lastSnapshotAt = createdAt;
    return fallbackSummary;
  }

  /**
   * Reads and verifies a single rotated config snapshot by filename (strictly confined to
   * `<userDataDir>/backups/`), unsealing via Windows DPAPI when sealed.
   */
  public readConfigSnapshot(
    fileName: string
  ): { ok: boolean; profileJson?: string; dpapiSealed?: boolean; error?: string } {
    if (!this.isUserDataIsolated) {
      return { ok: false, error: 'Backup snapshot directory is not isolated outside appDir.' };
    }
    const base = extractBaseFileName(fileName);
    if (!SNAPSHOT_FILE_REGEX.test(base)) {
      return { ok: false, error: 'Invalid config snapshot filename.' };
    }
    const targetPath = path.resolve(this.backupsDir, base);
    if (!isPathInside(targetPath, this.backupsDir)) {
      return { ok: false, error: 'Refused snapshot path outside backups directory.' };
    }
    try {
      const stat = fs.statSync(targetPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SNAPSHOT_PAYLOAD_BYTES * 2) {
        return { ok: false, error: 'Snapshot file is missing or exceeds safe size bounds.' };
      }
      const parsed = JSON.parse(
        fs.readFileSync(targetPath, 'utf8')
      ) as Partial<PersistedConfigSnapshotEnvelope>;
      if (!parsed || parsed.schema !== 'ml-poolops.config-snapshot.v1') {
        return { ok: false, error: 'Unsupported config snapshot schema.' };
      }
      if (typeof parsed.payloadSha256 !== 'string' || !SHA256_HEX_REGEX.test(parsed.payloadSha256)) {
        return { ok: false, error: 'Snapshot payload checksum is missing or invalid.' };
      }

      if (parsed.dpapiSealed === true) {
        if (
          typeof parsed.dpapiProtectedPayloadBase64 !== 'string' ||
          parsed.dpapiProtectedPayloadBase64.trim().length === 0
        ) {
          return { ok: false, error: 'DPAPI-sealed snapshot is missing protected payload.' };
        }
        const unsealed = this.dpapiUnprotectFn(parsed.dpapiProtectedPayloadBase64);
        if (!unsealed) {
          return {
            ok: false,
            error: 'Unable to unseal DPAPI-protected config snapshot under current Windows user.',
          };
        }
        if (sha256Utf8Hex(unsealed.value) !== parsed.payloadSha256.toLowerCase()) {
          return { ok: false, error: 'Unsealed config snapshot failed SHA-256 integrity check.' };
        }
        return { ok: true, profileJson: unsealed.value, dpapiSealed: true };
      }

      // Fail closed on win32: refuse unsealed non-DPAPI snapshots on Windows hosts
      if (this.platform === 'win32') {
        return {
          ok: false,
          error: 'Refused unsealed config snapshot on Windows (DPAPI sealing required).',
        };
      }
      if (typeof parsed.unsealedPayloadBase64 !== 'string') {
        return { ok: false, error: 'Unsealed config snapshot is missing payload.' };
      }
      const decoded = Buffer.from(parsed.unsealedPayloadBase64, 'base64').toString('utf8');
      if (sha256Utf8Hex(decoded) !== parsed.payloadSha256.toLowerCase()) {
        return { ok: false, error: 'Config snapshot failed SHA-256 integrity check.' };
      }
      return { ok: true, profileJson: decoded, dpapiSealed: false };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to read config snapshot: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private rotateConfigSnapshots(): void {
    if (!this.isUserDataIsolated || !fs.existsSync(this.backupsDir)) return;
    try {
      const dirents = fs.readdirSync(this.backupsDir, { withFileTypes: true });
      const matching = dirents
        .filter((d) => d.isFile() && SNAPSHOT_FILE_REGEX.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)); // newest UTC timestamp first

      const keep = Math.max(MIN_MAX_CONFIG_SNAPSHOTS, this.config.maxConfigSnapshots);
      for (let i = keep; i < matching.length; i += 1) {
        const oldPath = path.resolve(this.backupsDir, matching[i]);
        if (!isPathInside(oldPath, this.backupsDir)) continue;
        try {
          fs.unlinkSync(oldPath);
        } catch {
          // Non-fatal if OS/AV transiently locks an expiring snapshot
        }
      }
    } catch {
      // Non-fatal directory read error during rotation
    }
  }

  /**
   * Lists existing rotated config snapshots inside `<userDataDir>/backups/`, newest first.
   */
  public listConfigSnapshots(): ConfigSnapshotSummary[] {
    if (!this.isUserDataIsolated || !fs.existsSync(this.backupsDir)) {
      this.configSnapshots = [];
      this.lastSnapshotAt = null;
      return [];
    }

    try {
      const dirents = fs.readdirSync(this.backupsDir, { withFileTypes: true });
      const matchingNames = dirents
        .filter((d) => d.isFile() && SNAPSHOT_FILE_REGEX.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
        .slice(0, MAX_LISTED_SNAPSHOTS);

      const snapshots: ConfigSnapshotSummary[] = [];
      for (const name of matchingNames) {
        const fullPath = path.resolve(this.backupsDir, name);
        if (!isPathInside(fullPath, this.backupsDir)) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;

          let createdAt = stat.mtime.toISOString();
          let dpapiSealed = false;

          if (stat.size > 0 && stat.size <= MAX_SNAPSHOT_PAYLOAD_BYTES * 2) {
            try {
              const parsed = JSON.parse(
                fs.readFileSync(fullPath, 'utf8')
              ) as Partial<PersistedConfigSnapshotEnvelope>;
              if (
                parsed &&
                typeof parsed === 'object' &&
                !Array.isArray(parsed) &&
                parsed.schema === 'ml-poolops.config-snapshot.v1'
              ) {
                if (typeof parsed.createdAt === 'string' && Number.isFinite(Date.parse(parsed.createdAt))) {
                  createdAt = parsed.createdAt;
                }
                dpapiSealed = parsed.dpapiSealed === true;
              }
            } catch {
              // Keep mtime fallback if snapshot JSON is unreadable
            }
          }

          snapshots.push({
            fileName: name,
            createdAt,
            sizeBytes: stat.size,
            dpapiSealed,
          });
        } catch {
          // Skip transient disappearing files cleanly
        }
      }

      this.configSnapshots = snapshots;
      this.lastSnapshotAt = snapshots.length > 0 ? snapshots[0].createdAt : null;
      return snapshots.map((s) => ({ ...s }));
    } catch {
      this.configSnapshots = [];
      this.lastSnapshotAt = null;
      return [];
    }
  }

  /**
   * Performs a strictly read-only, non-destructive, top-level bounded scan (max 500 entries per
   * folder) across cloud-synced and public directories (OneDrive, Desktop, Downloads, or
   * caller-provided `customRoots`) for exposed `.mlvault` backups, recovery sheets, or plaintext
   * seed files. Returns sanitized filenames and folder categories only (zero raw OS paths).
   */
  public async scanCloudSyncExposure(
    customRoots?: CloudSyncScanRoot[]
  ): Promise<ExposedBackupFile[]> {
    const nowIso = new Date().toISOString();

    if (!this.config.cloudSyncScanEnabled) {
      this.exposedBackupFiles = [];
      this.cloudScanError = null;
      this.lastAlertedExposureSignature = null;
      this.lastCloudScanAt = nowIso;
      return [];
    }

    const roots =
      Array.isArray(customRoots)
        ? customRoots
        : this.defaultCloudSyncRoots ??
          resolveDefaultCloudSyncRoots(this.env, this.homedir, this.platform);

    const exposed: ExposedBackupFile[] = [];
    const seenFiles = new Set<string>();
    let unexpectedErrorCount = 0;
    let scannedDirCount = 0;

    for (const root of roots) {
      if (exposed.length >= MAX_EXPOSED_FILES_REPORTED) break;
      if (!root || typeof root.dirPath !== 'string' || !root.dirPath.trim()) continue;

      const resolvedRoot = path.resolve(root.dirPath);
      const normRoot = this.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
      const normUserData =
        this.platform === 'win32' ? this.userDataDir.toLowerCase() : this.userDataDir;
      const normBackups =
        this.platform === 'win32' ? this.backupsDir.toLowerCase() : this.backupsDir;

      // Never treat our own isolated user-data or backups directory as a public/cloud folder
      if (customRoots === undefined && (normRoot === normUserData || normRoot === normBackups)) {
        continue;
      }

      const safeCategory = sanitizeFolderCategory(root.folderCategory);
      let dir: fs.Dir | null = null;
      try {
        dir = await fs.promises.opendir(resolvedRoot);
        scannedDirCount += 1;
        let entryCount = 0;
        while (
          entryCount < MAX_CLOUD_SCAN_ENTRIES_PER_DIR &&
          exposed.length < MAX_EXPOSED_FILES_REPORTED
        ) {
          const entry = await dir.read();
          if (!entry) break;
          entryCount += 1;

          if (!entry.isFile() && !entry.isSymbolicLink()) continue;

          const riskReason = matchExposedBackupFilename(entry.name);
          if (!riskReason) continue;

          const safeFileName = extractBaseFileName(entry.name);
          if (!safeFileName) continue;

          const dedupeKey = `${safeCategory.toLowerCase()}::${safeFileName.toLowerCase()}`;
          if (seenFiles.has(dedupeKey)) continue;

          let sizeBytes = 0;
          try {
            const st = await fs.promises.stat(path.join(resolvedRoot, entry.name));
            if (!st.isFile()) continue;
            sizeBytes = st.size;
          } catch {
            continue;
          }

          seenFiles.add(dedupeKey);
          exposed.push({
            fileName: safeFileName,
            folderCategory: safeCategory,
            riskReason,
            sizeBytes,
          });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') {
          unexpectedErrorCount += 1;
        }
      } finally {
        if (dir !== null) {
          try {
            await dir.close();
          } catch {
            // Ignore close errors
          }
        }
      }
    }

    exposed.sort((a, b) => {
      const catCmp = a.folderCategory.localeCompare(b.folderCategory);
      return catCmp !== 0 ? catCmp : a.fileName.localeCompare(b.fileName);
    });

    this.exposedBackupFiles = exposed;
    this.lastCloudScanAt = nowIso;
    this.cloudScanError =
      unexpectedErrorCount > 0 && scannedDirCount === 0
        ? 'Cloud-sync/public folder scan encountered an OS directory read error.'
        : null;

    if (exposed.length > 0) {
      const signature = exposed
        .map((f) => `${f.folderCategory}|${f.fileName.toLowerCase()}|${f.riskReason}`)
        .join('\n');

      if (signature !== this.lastAlertedExposureSignature) {
        this.lastAlertedExposureSignature = signature;
        const preview = exposed
          .slice(0, 3)
          .map((f) => `${f.fileName} (${f.folderCategory})`)
          .join(', ');
        this.log?.(
          'security',
          `Exposed Backup File Warning (${exposed.length} detected)`,
          `Detected sensitive backup or recovery file(s) in cloud-synced/public folder(s): ${preview}. Move backups to offline encrypted USB storage and remove copies from synced/public folders.`,
          'warning'
        );

        if (this.onExposureAlert) {
          try {
            await this.onExposureAlert(
              exposed.map((f) => ({ ...f })),
              this.getStatus()
            );
          } catch {
            // Do not break scan if alert callback throws
          }
        }
      }
    } else {
      this.lastAlertedExposureSignature = null;
    }

    return exposed.map((f) => ({ ...f }));
  }

  /**
   * Runs a full backup posture verification: recomputes drift, executes the vault integrity
   * check (when configured), scans cloud-synced/public folders for exposed backups, and
   * refreshes rotated config snapshot metadata.
   */
  public async runFullBackupCheck(opts?: {
    customCloudRoots?: CloudSyncScanRoot[];
    nowMs?: number;
  }): Promise<BackupGuardStatus> {
    this.recomputeDrift();

    if (this.runVaultIntegrityCheckFn) {
      await this.runVaultIntegrityCheckNow(opts?.nowMs);
    }

    if (this.config.cloudSyncScanEnabled) {
      await this.scanCloudSyncExposure(opts?.customCloudRoots);
    }

    this.listConfigSnapshots();
    return this.getStatus();
  }

  public exportPersistedConfig(): BackupGuardConfig {
    return { ...this.config };
  }

  public exportLastVaultBackupMeta(): LastVaultBackupMetadata | null {
    return this.lastBackupMeta ? { ...this.lastBackupMeta } : null;
  }

  public hydratePersistedConfig(
    partial?: Partial<BackupGuardConfig> | null,
    lastBackupMeta?: LastVaultBackupMetadata | null
  ): void {
    if (partial && typeof partial === 'object') {
      this.config = normalizeConfig(this.config, partial);
      this.recomputeNextIntegrityCheckAt();
      if (
        !this.config.scheduledIntegrityCheckEnabled &&
        this.lastScheduledIntegrityCheckAt === null
      ) {
        this.lastIntegrityDetail = 'Scheduled vault integrity checks are disabled.';
      } else if (
        this.config.scheduledIntegrityCheckEnabled &&
        this.lastScheduledIntegrityCheckAt === null
      ) {
        this.lastIntegrityDetail = 'Scheduled vault integrity check has not run yet.';
      }
      if (!this.config.cloudSyncScanEnabled) {
        this.exposedBackupFiles = [];
        this.cloudScanError = null;
        this.lastAlertedExposureSignature = null;
      }
    }

    if (lastBackupMeta !== undefined) {
      this.lastBackupMeta = sanitizeLastBackupMeta(lastBackupMeta);
      this.recomputeDrift();
    }
  }
}
