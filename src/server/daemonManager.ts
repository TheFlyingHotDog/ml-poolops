import { execFile, execFileSync, spawn, type SpawnOptions } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { sanitizeSecretErrorText } from '../shared/clipboardSecurity.ts';
import type {
  AuditLogEntry,
  DaemonManagerState,
  DaemonManagerStatus,
  WalletRpcAuthMode,
} from '../shared/types.ts';
import {
  resolveSafeManagedBinaryCandidates,
  verifyConfinedManagedBinaryPath,
} from './configUpdateEngine.ts';
import {
  APP_GITHUB_RELEASES_URL,
  buildNodeDaemonLaunchArgs,
  compareCoreSemver,
  evaluateCoreVersionCompatibility,
  isAllowedGitHubAssetDownloadUrl,
  MAX_AUDITED_CORE_VERSION,
  RECOMMENDED_CORE_VERSION,
  resolveExpectedAssetSha256,
  selectWindowsReleaseZipAsset,
  SUPPORTED_CORE_RANGE_LABEL,
} from './mintlayerRpc.ts';
import { extractZipFileSafely, locateExtractedCoreBinaries } from './safeZip.ts';
import {
  buildSanitizedChildEnv,
  hardenWindowsDirectoryAcl,
  isPathInside,
  resolveSystem32Binary,
  writeJsonAtomically,
  type ManagedDaemonsRecord,
} from './userDataStore.ts';

const GITHUB_LATEST_RELEASE_URL =
  'https://api.github.com/repos/mintlayer/mintlayer-core/releases/latest';
const GITHUB_RELEASES_LIST_URL =
  'https://api.github.com/repos/mintlayer/mintlayer-core/releases?per_page=30';
const GITHUB_API_TIMEOUT_MS = 15_000;
const MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024; // 250 MiB cap
const MAX_REDIRECT_HOPS = 5;
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB per daemon log
const DEFAULT_IBD_SHUTDOWN_WAIT_SEC = 180;
const DEFAULT_SYNCED_SHUTDOWN_WAIT_SEC = 30;
const DEFAULT_WALLET_SHUTDOWN_WAIT_SEC = 15;
const DEFAULT_SYNC_POLL_INTERVAL_MS = 3_000;
const DEFAULT_IBD_STALL_THRESHOLD_MS = 10 * 60_000;
const DEFAULT_MAX_IBD_STALL_AUTO_RESTARTS = 3;
const DEFAULT_SUPERVISION_INTERVAL_MS = 15_000;
const DEFAULT_CRASH_BACKOFF_SCHEDULE_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const HEALTHY_UPTIME_RESET_MS = 5 * 60 * 1000;

export interface SpawnedDaemonHandle {
  pid?: number;
  unref(): void;
}

export interface DaemonRpcResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
  rpcResponded?: boolean;
}

export interface DaemonStopResult {
  ok: boolean;
  stakingStoppedViaRpc: boolean;
  walletClosedViaRpc: boolean;
  walletShutdownViaRpc: boolean;
  nodeShutdownViaRpc: boolean;
  daemonsActuallyStopped: boolean;
  ibdFlushStillInProgress: boolean;
  walletStoppedFirstAt: string | null;
  nodeStoppedSecondAt: string | null;
  warnings: string[];
}

export interface DaemonEndpointsSnapshot {
  nodeBind: string;
  walletBind: string;
  dataDir: string;
  authMode: WalletRpcAuthMode;
  detectedNodeCookiePath?: string | null;
}

export interface DaemonWalletSnapshot {
  walletOpen: boolean;
  walletLocked: boolean;
  walletConfiguredOnDisk?: boolean;
}

export interface DaemonManagerDeps {
  managedRootDir: string;
  userDataDir: string;
  platform?: NodeJS.Platform;
  ibdShutdownMaxWaitSec?: number;
  syncedShutdownMaxWaitSec?: number;
  walletShutdownMaxWaitSec?: number;
  syncPollIntervalMs?: number;
  ibdStallThresholdMs?: number;
  maxIbdStallAutoRestarts?: number;
  nowFn?: () => number;
  supervisionIntervalMs?: number;
  crashBackoffScheduleMs?: number[];
  fetchFn?: typeof fetch;
  spawnFn?: (exe: string, args: string[], options: SpawnOptions) => SpawnedDaemonHandle;
  execVersionFn?: (exePath: string) => Promise<string | null>;
  rpcCall: (
    target: 'node' | 'wallet',
    method: string,
    params?: unknown,
    timeoutMs?: number
  ) => Promise<DaemonRpcResponse>;
  isPidAliveFn?: (pid: number) => boolean;
  gracefulStopPidFn?: (pid: number) => void;
  forceKillPidFn?: (pid: number) => void;
  sleepFn?: (ms: number) => Promise<void>;
  getNetworkTipHeight?: () => number | null;
  onNodeProbeTelemetry?: (info: {
    bestBlockHeight: number | null;
    isInitialBlockDownload: boolean | null;
  }) => void;
  isLowDiskBrakeActiveFn: () => boolean;
  getEndpoints: () => DaemonEndpointsSnapshot;
  getWalletStatus: () => DaemonWalletSnapshot;
  loadPersistedDesiredRunning: () => boolean;
  savePersistedDesiredRunning: (desired: boolean) => void;
  loadManagedRecord: () => ManagedDaemonsRecord | null;
  saveManagedRecord: (record: ManagedDaemonsRecord) => void;
  clearManagedRecord: () => void;
  onStateChanged: () => void;
  onConfigResync: () => Promise<void>;
  onWalletProbe: () => Promise<void>;
  log: (
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity: AuditLogEntry['severity'],
    rpcMethod?: string
  ) => void;
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string | null;
}

interface GitHubReleasePayload {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string | null;
  assets?: GitHubReleaseAsset[];
}

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function resolveStagingArchivePath(
  stagingDir: string,
  rawAssetName: string,
  nowMs: number = Date.now()
): string {
  const raw = String(rawAssetName || '').trim();
  if (
    !raw ||
    raw.length > 180 ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes(':') ||
    raw.includes('..') ||
    raw.includes('\0')
  ) {
    throw new Error(`Invalid Mintlayer Core release asset filename: "${rawAssetName}".`);
  }
  const baseName = path.basename(raw);
  const safeBaseName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (
    !safeBaseName ||
    safeBaseName === '.' ||
    safeBaseName === '..' ||
    safeBaseName.startsWith('.') ||
    WINDOWS_RESERVED_DEVICE_RE.test(safeBaseName)
  ) {
    throw new Error(`Invalid Mintlayer Core release asset filename: "${rawAssetName}".`);
  }
  const stamp = Math.trunc(Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : Date.now());
  const resolvedStaging = path.resolve(stagingDir);
  const candidate = path.resolve(resolvedStaging, `${safeBaseName}.${stamp}.tmp`);
  if (!isPathInside(candidate, resolvedStaging)) {
    throw new Error('Refused staging download path outside managed staging directory.');
  }
  return candidate;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function defaultGracefulStopPid(pid: number, platform: NodeJS.Platform): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (platform === 'win32') {
      const taskkillExe = resolveSystem32Binary('taskkill.exe');
      execFileSync(taskkillExe, ['/PID', String(pid)], {
        timeout: 3_000,
        windowsHide: true,
        stdio: 'ignore',
        env: buildSanitizedChildEnv(),
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // Process may ignore graceful signal or have already exited
  }
}

function defaultForceKillPid(pid: number, platform: NodeJS.Platform): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (platform === 'win32') {
      const taskkillExe = resolveSystem32Binary('taskkill.exe');
      execFileSync(taskkillExe, ['/F', '/PID', String(pid)], {
        timeout: 5_000,
        windowsHide: true,
        stdio: 'ignore',
        env: buildSanitizedChildEnv(),
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Process may have already exited
  }
}

function defaultExecVersionProbe(exePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        exePath,
        ['--version'],
        { timeout: 5_000, windowsHide: true, maxBuffer: 256 * 1024, env: buildSanitizedChildEnv() },
        (err, stdout, stderr) => {
          if (err) {
            resolve(null);
            return;
          }
          const combined = `${stdout || ''}\n${stderr || ''}`;
          const m = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(combined);
          resolve(m ? `v${m[1]}` : null);
        }
      );
    } catch {
      resolve(null);
    }
  });
}

function extractMajorMinor(version: string): string | null {
  const m = /(\d+)\.(\d+)\.\d+/.exec(version);
  return m ? `${m[1]}.${m[2]}` : null;
}

function normalizeTagVersion(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return RECOMMENDED_CORE_VERSION;
  const cleaned = trimmed.replace(/^v+/i, '');
  return cleaned ? `v${cleaned}` : RECOMMENDED_CORE_VERSION;
}

function sha256FileHex(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest('hex');
}

function openRotatingLogFd(logsDir: string, filename: string): number | 'ignore' {
  try {
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    hardenWindowsDirectoryAcl(logsDir);
    const logPath = path.resolve(logsDir, filename);
    if (!isPathInside(logPath, logsDir)) return 'ignore';
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size >= MAX_LOG_FILE_BYTES) {
        const prevPath = path.resolve(logsDir, `${filename}.prev`);
        try {
          if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath);
        } catch {
          // Ignore rotation cleanup error
        }
        fs.renameSync(logPath, prevPath);
      }
    } catch {
      // Non-fatal
    }
    return fs.openSync(logPath, 'a');
  } catch {
    return 'ignore';
  }
}

function sanitizeSocketAddr(raw: string, fallback: string): string {
  const clean = (raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return /^127\.0\.0\.1:\d{1,5}$/.test(clean) ? clean : fallback;
}

export class DaemonManager {
  private readonly deps: DaemonManagerDeps;
  private readonly platform: NodeJS.Platform;
  private readonly binRoot: string;
  private readonly logsDir: string;
  private readonly rpcCookieMirrorDir: string;
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: (exe: string, args: string[], options: SpawnOptions) => SpawnedDaemonHandle;
  private readonly execVersionFn: (exePath: string) => Promise<string | null>;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private readonly gracefulStopPidFn: (pid: number) => void;
  private readonly forceKillPidFn: (pid: number) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly hasCustomSleepFn: boolean;
  private readonly nowFn: () => number;

  private state: DaemonManagerState;
  private operationInFlight: 'install' | 'start' | 'stop' | null = null;
  private activeOperationPromise: Promise<unknown> | null = null;
  private activeAbortController: AbortController | null = null;
  private supervisionInFlight = false;
  private supervisionAbortController: AbortController | null = null;
  private supervisionWalletStopPromise: Promise<unknown> | null = null;
  private consecutiveNodeRpcTimeouts = 0;
  private consecutiveWalletRpcTimeouts = 0;
  private stopRequested = false;
  private restartInFlight = false;
  private disposed = false;
  private supervisionTimer: ReturnType<typeof setInterval> | null = null;
  private runningHealthySinceMs: number | null = null;
  private walletUnlockNoticeDismissed = false;
  private recoverableCrashRetryActive = false;
  private ibdLastHeight: number | null = null;
  private ibdLastAdvanceMs: number | null = null;
  private ibdStallAlertLoggedForHeight: number | null = null;
  private ibdLastAutoRestartHeight: number | null = null;

  constructor(deps: DaemonManagerDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.binRoot = path.resolve(deps.managedRootDir, 'bin');
    this.logsDir = path.resolve(deps.managedRootDir, 'logs');
    this.rpcCookieMirrorDir = path.resolve(deps.userDataDir, 'rpc');
    this.fetchFn = deps.fetchFn ?? fetch;
    this.spawnFn =
      deps.spawnFn ??
      ((exe, args, options) => {
        const child = spawn(exe, args, options);
        return {
          pid: child.pid,
          unref: () => child.unref(),
        };
      });
    this.execVersionFn = deps.execVersionFn ?? defaultExecVersionProbe;
    this.isPidAliveFn = deps.isPidAliveFn ?? defaultIsPidAlive;
    this.gracefulStopPidFn =
      deps.gracefulStopPidFn ?? ((pid) => defaultGracefulStopPid(pid, this.platform));
    this.forceKillPidFn = deps.forceKillPidFn ?? ((pid) => defaultForceKillPid(pid, this.platform));
    this.hasCustomSleepFn = Boolean(deps.sleepFn);
    this.sleepFn = deps.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.nowFn = deps.nowFn ?? (() => Date.now());

    this.state = {
      status: 'not_installed',
      desiredRunning: false,
      installed: false,
      installedVersion: null,
      availableVersion: null,
      updateAvailable: false,
      installSupported: this.platform === 'win32',
      binDir: this.binRoot,
      nodeExePath: null,
      walletExePath: null,
      managedNodePid: null,
      managedWalletPid: null,
      adoptedExternalNode: false,
      adoptedExternalWallet: false,
      externalWatchdogDetected: false,
      downloadProgressPct: null,
      downloadedBytes: 0,
      totalBytes: null,
      syncProgressPct: 0,
      isInitialBlockDownload: null,
      nodeRunning: false,
      walletRunning: false,
      walletNeedsUnlockNotice: false,
      ibdShutdownInProgress: false,
      ibdShutdownElapsedSec: 0,
      ibdStallDetected: false,
      ibdStalledMinutes: 0,
      ibdStalledAtHeight: null,
      ibdStallAutoRestartCount: 0,
      crashRetryCount: 0,
      nextRetryAt: null,
      headline: 'Checking local Mintlayer Core installation…',
      lastError: null,
      lastActionAt: null,
    };
  }

  public getState(): DaemonManagerState {
    return { ...this.state };
  }

  public isBusy(): boolean {
    return this.operationInFlight !== null || this.restartInFlight;
  }

  private resetIbdStallTracking(resetAutoRestartCounter = true): void {
    this.ibdLastHeight = null;
    this.ibdLastAdvanceMs = null;
    this.ibdStallAlertLoggedForHeight = null;
    this.state.ibdStallDetected = false;
    this.state.ibdStalledMinutes = 0;
    this.state.ibdStalledAtHeight = null;
    if (resetAutoRestartCounter) {
      this.ibdLastAutoRestartHeight = null;
      this.state.ibdStallAutoRestartCount = 0;
    }
  }

  private observeIbdHeightProgress(
    height: number | null,
    isInitialBlockDownload: boolean | null
  ): { stalled: boolean; stalledMinutes: number } {
    if (isInitialBlockDownload === false) {
      this.resetIbdStallTracking(true);
      return { stalled: false, stalledMinutes: 0 };
    }
    if (
      isInitialBlockDownload !== true ||
      height === null ||
      !Number.isFinite(height) ||
      height < 0
    ) {
      return {
        stalled: this.state.ibdStallDetected,
        stalledMinutes: this.state.ibdStalledMinutes,
      };
    }

    const rounded = Math.round(height);
    const now = this.nowFn();
    if (this.ibdLastHeight === null || rounded > this.ibdLastHeight) {
      if (this.ibdLastAutoRestartHeight !== null && rounded > this.ibdLastAutoRestartHeight) {
        this.state.ibdStallAutoRestartCount = 0;
        this.ibdLastAutoRestartHeight = null;
      }
      this.ibdLastHeight = rounded;
      this.ibdLastAdvanceMs = now;
      this.ibdStallAlertLoggedForHeight = null;
      this.state.ibdStallDetected = false;
      this.state.ibdStalledMinutes = 0;
      this.state.ibdStalledAtHeight = null;
      return { stalled: false, stalledMinutes: 0 };
    }

    const baselineMs = this.ibdLastAdvanceMs ?? now;
    if (this.ibdLastAdvanceMs === null) {
      this.ibdLastAdvanceMs = baselineMs;
    }
    const elapsedMs = Math.max(0, now - baselineMs);
    const thresholdMs = this.deps.ibdStallThresholdMs ?? DEFAULT_IBD_STALL_THRESHOLD_MS;
    if (elapsedMs >= thresholdMs) {
      const stalledMinutes = Math.max(1, Math.floor(elapsedMs / 60_000));
      this.state.ibdStallDetected = true;
      this.state.ibdStalledMinutes = stalledMinutes;
      this.state.ibdStalledAtHeight = this.ibdLastHeight;
      if (this.ibdStallAlertLoggedForHeight !== this.ibdLastHeight) {
        this.ibdStallAlertLoggedForHeight = this.ibdLastHeight;
        this.deps.log(
          'watchdog',
          'IBD sync stall detected',
          `Mintlayer node-daemon has not advanced past Block #${this.ibdLastHeight.toLocaleString()} for ${stalledMinutes}m during Initial Block Download (typical of wedged P2P peers).`,
          'warning',
          'chainstate_info'
        );
      }
      return { stalled: true, stalledMinutes };
    }

    return { stalled: false, stalledMinutes: 0 };
  }

  public dispose(): void {
    this.disposed = true;
    this.stopRequested = true;
    try {
      this.activeAbortController?.abort();
    } catch {
      // Non-fatal
    }
    try {
      this.supervisionAbortController?.abort();
    } catch {
      // Non-fatal
    }
    if (this.supervisionTimer !== null) {
      clearInterval(this.supervisionTimer);
      this.supervisionTimer = null;
    }
  }

  private async sleepCancelable(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || this.disposed || this.stopRequested) return false;
    if (this.hasCustomSleepFn) {
      await this.sleepFn(ms);
      return !signal?.aborted && !this.disposed && !this.stopRequested;
    }
    return await new Promise<boolean>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve(!signal?.aborted && !this.disposed && !this.stopRequested);
      }, ms);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private emitChanged(): void {
    this.deps.onStateChanged();
  }

  private setStatus(status: DaemonManagerStatus, headline: string, lastError: string | null = null): void {
    this.state.status = status;
    this.state.headline = headline;
    this.state.lastError = lastError;
    this.state.lastActionAt = new Date().toISOString();
    this.emitChanged();
  }

  private detectExternalWatchdog(): boolean {
    // ml-poolops-watchdog.ps1 writes $UserDataRoot\watchdog.pid; also check managedRootDir for compatibility.
    const candidates = [
      path.resolve(this.deps.userDataDir, 'watchdog.pid'),
      path.resolve(this.deps.managedRootDir, 'watchdog.pid'),
    ];
    for (const pidPath of candidates) {
      try {
        if (!fs.existsSync(pidPath)) continue;
        const raw = fs.readFileSync(pidPath, 'utf8').trim();
        const pid = Number.parseInt(raw, 10);
        if (Number.isInteger(pid) && pid > 0 && this.isPidAliveFn(pid)) {
          return true;
        }
      } catch {
        // Ignore unreadable candidate
      }
    }
    return false;
  }

  private removeMirroredCookies(): void {
    for (const name of ['node-rpc-cookie', 'wallet-rpc-cookie']) {
      try {
        const p = path.resolve(this.rpcCookieMirrorDir, name);
        if (isPathInside(p, this.rpcCookieMirrorDir) && fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      } catch {
        // Non-fatal
      }
    }
  }

  private pruneStaleStagingArtifacts(): void {
    try {
      if (!fs.existsSync(this.binRoot)) return;
      for (const entry of fs.readdirSync(this.binRoot)) {
        if (entry === '.staging' || entry.includes('.tmp.')) {
          const full = path.resolve(this.binRoot, entry);
          if (isPathInside(full, this.binRoot)) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        }
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  private atomicPromoteFile(srcPath: string, destPath: string): void {
    if (!isPathInside(destPath, this.binRoot)) {
      throw new Error(`Unsafe binary promotion destination outside binRoot: ${destPath}`);
    }
    const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.copyFileSync(srcPath, tmpPath);
      fs.renameSync(tmpPath, destPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Non-fatal
      }
      throw err;
    }
  }

  private readSanitizedDaemonLogTail(fileName: 'node-daemon.log' | 'wallet-rpc-daemon.log'): string | null {
    try {
      const logPath = path.resolve(this.logsDir, fileName);
      if (!isPathInside(logPath, this.logsDir) || !fs.existsSync(logPath)) return null;
      const stat = fs.statSync(logPath);
      const readLen = Math.min(stat.size, 1024);
      if (readLen <= 0) return null;
      const fd = fs.openSync(logPath, 'r');
      try {
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
        const lines = buf
          .toString('utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const lastLine = lines[lines.length - 1];
        if (!lastLine) return null;
        return sanitizeSecretErrorText(lastLine, 220);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }

  private async scanInstalledBinaries(): Promise<void> {
    const nodeCandidates = resolveSafeManagedBinaryCandidates(this.binRoot, 'node-daemon.exe');
    const walletCandidates = resolveSafeManagedBinaryCandidates(this.binRoot, 'wallet-rpc-daemon.exe');
    const nodeExe = nodeCandidates[0] ?? null;
    const walletExe = walletCandidates[0] ?? null;

    this.state.nodeExePath = nodeExe;
    this.state.walletExePath = walletExe;
    this.state.installed = Boolean(nodeExe && walletExe);

    if (!this.state.installed) {
      this.state.installedVersion = null;
      return;
    }

    // Prefer version recorded in active-version.json if confined, else probe --version
    let detectedVer: string | null = null;
    try {
      const metaPath = path.resolve(this.binRoot, 'active-version.json');
      if (fs.existsSync(metaPath) && isPathInside(metaPath, this.binRoot)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { version?: string };
        if (typeof meta?.version === 'string' && /\d+\.\d+\.\d+/.test(meta.version)) {
          detectedVer = normalizeTagVersion(meta.version);
        }
      }
    } catch {
      // Fallback to --version probe
    }
    if (!detectedVer && nodeExe) {
      detectedVer = await this.execVersionFn(nodeExe);
    }
    this.state.installedVersion = detectedVer ? normalizeTagVersion(detectedVer) : null;
  }

  private refreshWalletUnlockNotice(): void {
    if (!this.state.walletRunning) {
      this.state.walletNeedsUnlockNotice = false;
      return;
    }
    const w = this.deps.getWalletStatus();
    const needsUnlock =
      w.walletLocked || (!w.walletOpen && Boolean(w.walletConfiguredOnDisk));
    if (!needsUnlock) {
      this.walletUnlockNoticeDismissed = false;
      this.state.walletNeedsUnlockNotice = false;
    } else if (!this.walletUnlockNoticeDismissed) {
      this.state.walletNeedsUnlockNotice = true;
    }
  }

  public dismissWalletUnlockNotice(): void {
    this.walletUnlockNoticeDismissed = true;
    this.state.walletNeedsUnlockNotice = false;
    this.emitChanged();
  }

  private mirrorCookieIfPresent(srcPath: string, targetFileName: 'node-rpc-cookie' | 'wallet-rpc-cookie'): void {
    try {
      if (!srcPath || !fs.existsSync(srcPath)) return;
      fs.mkdirSync(this.rpcCookieMirrorDir, { recursive: true });
      hardenWindowsDirectoryAcl(this.rpcCookieMirrorDir);
      const dest = path.resolve(this.rpcCookieMirrorDir, targetFileName);
      if (!isPathInside(dest, this.rpcCookieMirrorDir)) return;
      fs.copyFileSync(srcPath, dest);
    } catch {
      // Non-fatal mirror failure
    }
  }

  private resolveActiveNodeCookiePath(): string {
    const ep = this.deps.getEndpoints();
    if (this.state.adoptedExternalNode && ep.detectedNodeCookiePath && fs.existsSync(ep.detectedNodeCookiePath)) {
      return ep.detectedNodeCookiePath;
    }
    const primary = path.resolve(ep.dataDir, 'node-rpc-cookie');
    if (fs.existsSync(primary)) return primary;
    const legacy = path.resolve(ep.dataDir, '.cookie');
    if (fs.existsSync(legacy)) return legacy;
    if (ep.detectedNodeCookiePath && fs.existsSync(ep.detectedNodeCookiePath)) {
      return ep.detectedNodeCookiePath;
    }
    return primary;
  }

  private async probeNodeRpc(timeoutMs = 3_000): Promise<{
    reachable: boolean;
    isInitialBlockDownload: boolean | null;
    bestBlockHeight: number | null;
  }> {
    const res = await this.deps.rpcCall('node', 'chainstate_info', [], timeoutMs);
    if (!res.ok) {
      return { reachable: false, isInitialBlockDownload: null, bestBlockHeight: null };
    }
    const r = (res.result && typeof res.result === 'object' ? res.result : {}) as {
      is_initial_block_download?: unknown;
      best_block_height?: unknown;
    };
    let ibd: boolean | null =
      typeof r.is_initial_block_download === 'boolean' ? r.is_initial_block_download : null;
    if (ibd === null) {
      const ibdRes = await this.deps.rpcCall(
        'node',
        'chainstate_is_initial_block_download',
        [],
        Math.min(timeoutMs, 3_000)
      );
      if (ibdRes.ok && typeof ibdRes.result === 'boolean') {
        ibd = ibdRes.result;
      }
    }
    const height =
      typeof r.best_block_height === 'number' && Number.isFinite(r.best_block_height)
        ? r.best_block_height
        : null;
    return { reachable: true, isInitialBlockDownload: ibd, bestBlockHeight: height };
  }

  private async probeWalletRpc(): Promise<{ reachable: boolean; walletOpen: boolean }> {
    const res = await this.deps.rpcCall('wallet', 'wallet_info', [], 3_000);
    if (res.ok) {
      const r = (res.result && typeof res.result === 'object' ? res.result : {}) as {
        wallet_open?: unknown;
        wallet_id?: unknown;
        account_names?: unknown;
      };
      const walletOpen =
        typeof r.wallet_open === 'boolean'
          ? r.wallet_open
          : Boolean(r.wallet_id || Array.isArray(r.account_names) || Object.keys(r).length > 0);
      return { reachable: true, walletOpen };
    }
    // Mintlayer Core wallet-rpc-daemon answers `wallet_info` with a JSON-RPC error ("No wallet opened")
    // when the daemon IS healthy & reachable on 127.0.0.1 but no wallet file has been loaded yet.
    const errText = (res.error || '').toLowerCase();
    const daemonAnsweredJsonRpc =
      res.rpcResponded === true ||
      /rejected\s+wallet_info|no wallet|wallet.*not\s+(open|loaded)|not\s+opened/i.test(errText);
    if (daemonAnsweredJsonRpc) {
      return { reachable: true, walletOpen: false };
    }
    return { reachable: false, walletOpen: false };
  }

  private startSupervisionLoop(): void {
    if (this.supervisionTimer !== null || this.disposed) return;
    const intervalMs = this.deps.supervisionIntervalMs ?? DEFAULT_SUPERVISION_INTERVAL_MS;
    this.supervisionTimer = setInterval(() => {
      void this.runSupervisionTick();
    }, intervalMs);
    this.supervisionTimer.unref?.();
  }

  public async initialize(): Promise<void> {
    await this.scanInstalledBinaries();
    this.state.desiredRunning = Boolean(this.deps.loadPersistedDesiredRunning());
    this.state.externalWatchdogDetected = this.detectExternalWatchdog();

    const savedRec = this.deps.loadManagedRecord();
    const nodeProbe = await this.probeNodeRpc();
    const walletProbe = await this.probeWalletRpc();

    const savedNodeAlive =
      Boolean(savedRec?.nodePid) && this.isPidAliveFn(savedRec!.nodePid!) && nodeProbe.reachable;
    const savedWalletAlive =
      Boolean(savedRec?.walletPid) &&
      this.isPidAliveFn(savedRec!.walletPid!) &&
      walletProbe.reachable;

    if (savedRec && !savedNodeAlive && !savedWalletAlive) {
      // Guard against stale PID / Windows PID reuse when local RPC is offline
      this.deps.clearManagedRecord();
    }

    if (nodeProbe.reachable) {
      this.state.nodeRunning = true;
      this.state.isInitialBlockDownload = nodeProbe.isInitialBlockDownload;
      this.state.syncProgressPct = nodeProbe.isInitialBlockDownload === false ? 100 : 0;
      if (savedNodeAlive) {
        this.state.managedNodePid = savedRec!.nodePid;
        this.state.adoptedExternalNode = false;
      } else {
        this.state.managedNodePid = null;
        this.state.adoptedExternalNode = true;
      }
    } else {
      this.state.nodeRunning = false;
      this.state.managedNodePid = null;
      this.state.adoptedExternalNode = false;
    }

    if (walletProbe.reachable) {
      this.state.walletRunning = true;
      if (savedWalletAlive) {
        this.state.managedWalletPid = savedRec!.walletPid;
        this.state.adoptedExternalWallet = false;
      } else {
        this.state.managedWalletPid = null;
        this.state.adoptedExternalWallet = true;
      }
    } else {
      this.state.walletRunning = false;
      this.state.managedWalletPid = null;
      this.state.adoptedExternalWallet = false;
    }

    if (this.state.nodeRunning && this.state.walletRunning) {
      this.runningHealthySinceMs = Date.now();
      this.refreshWalletUnlockNotice();
      const suffix =
        this.state.adoptedExternalNode || this.state.adoptedExternalWallet
          ? ' (Connected to external daemon)'
          : '';
      this.setStatus(
        'running',
        `Mintlayer Node & Wallet are running on 127.0.0.1.${suffix}`,
        null
      );
    } else if (this.state.nodeRunning) {
      this.setStatus(
        nodeProbe.isInitialBlockDownload === false ? 'starting_wallet' : 'syncing_node',
        nodeProbe.isInitialBlockDownload === false
          ? 'Mintlayer Node is synced — wallet daemon not yet running.'
          : 'Mintlayer Node is syncing blockchain data…',
        null
      );
    } else if (this.state.installed) {
      this.setStatus(
        'installed_stopped',
        `Mintlayer Core ${this.state.installedVersion || ''} installed and ready to start.`.trim(),
        null
      );
    } else {
      this.setStatus(
        'not_installed',
        'Mintlayer Core is not installed yet. Click "Install & Start Mintlayer Core" for 1-click setup.',
        null
      );
    }

    this.startSupervisionLoop();

    // Auto-resume detached daemons on boot when operator previously started them
    if (
      !this.disposed &&
      this.state.desiredRunning &&
      this.state.installed &&
      (!this.state.nodeRunning || !this.state.walletRunning)
    ) {
      void this.start().catch(() => {
        // Error surfaced in state.lastError
      });
    }
  }

  public syncFromRuntimeTelemetry(info: {
    nodeReachable: boolean;
    walletReachable: boolean;
    isInitialBlockDownload: boolean | null;
    syncProgressPct: number;
    bestBlockHeight?: number | null;
    availableVersion?: string | null;
    updateAvailable?: boolean;
    walletOpen?: boolean;
    walletLocked?: boolean;
    walletConfiguredOnDisk?: boolean;
  }): void {
    if (this.operationInFlight !== 'install') {
      if (typeof info.availableVersion === 'string' && info.availableVersion.trim()) {
        this.state.availableVersion = normalizeTagVersion(info.availableVersion);
      }
      const hasVerifiedNewerCompatible =
        this.state.installed &&
        Boolean(this.state.installedVersion) &&
        Boolean(this.state.availableVersion) &&
        evaluateCoreVersionCompatibility(this.state.availableVersion!).status === 'compatible' &&
        compareCoreSemver(this.state.availableVersion!, this.state.installedVersion!) > 0;
      if (typeof info.updateAvailable === 'boolean') {
        this.state.updateAvailable = info.updateAvailable && hasVerifiedNewerCompatible;
      } else {
        this.state.updateAvailable = hasVerifiedNewerCompatible;
      }
    }

    this.state.externalWatchdogDetected = this.detectExternalWatchdog();

    // Don't clobber active transitional operations
    if (this.operationInFlight !== null) {
      if (this.operationInFlight === 'start' && info.nodeReachable) {
        this.state.nodeRunning = true;
        if (this.state.status !== 'syncing_node' || info.isInitialBlockDownload === false) {
          this.state.isInitialBlockDownload = info.isInitialBlockDownload;
          this.state.syncProgressPct = info.syncProgressPct;
        }
      }
      return;
    }

    // CRITICAL LMDB SAFETY: If fail-closed IBD shutdown is still waiting for node-daemon to finish
    // flushing its database, NEVER let RPC closure clobber the warning into "stopped" while PID is alive!
    const managedNodePidAlive =
      this.state.managedNodePid !== null && this.isPidAliveFn(this.state.managedNodePid);
    if (this.state.ibdShutdownInProgress) {
      if (managedNodePidAlive || info.nodeReachable) {
        this.state.nodeRunning = true;
        this.state.walletRunning = info.walletReachable;
        this.state.ibdShutdownInProgress = true;
        return;
      }
      // Both RPC and PID are now gone — LMDB flush finished cleanly!
      this.state.ibdShutdownInProgress = false;
      this.state.ibdShutdownElapsedSec = 0;
      this.state.nodeRunning = false;
      this.state.walletRunning = false;
      this.state.managedNodePid = null;
      this.state.managedWalletPid = null;
      this.state.adoptedExternalNode = false;
      this.state.adoptedExternalWallet = false;
      this.state.walletNeedsUnlockNotice = false;
      this.deps.clearManagedRecord();
      this.removeMirroredCookies();
      this.setStatus(
        this.state.installed ? 'installed_stopped' : 'not_installed',
        this.state.installed
          ? 'Mintlayer Node finished flushing LMDB and stopped safely.'
          : 'Mintlayer Core is not installed.',
        null
      );
      return;
    }

    this.state.nodeRunning = info.nodeReachable;
    this.state.walletRunning = info.walletReachable;
    this.state.isInitialBlockDownload = info.isInitialBlockDownload;
    if (info.nodeReachable) {
      this.state.syncProgressPct = info.syncProgressPct;
      if (info.bestBlockHeight !== undefined) {
        this.observeIbdHeightProgress(info.bestBlockHeight, info.isInitialBlockDownload);
      }
    } else {
      this.resetIbdStallTracking(false);
    }

    if (info.nodeReachable && !this.state.managedNodePid) {
      this.state.adoptedExternalNode = true;
    } else if (!info.nodeReachable && this.state.adoptedExternalNode) {
      this.state.adoptedExternalNode = false;
    }

    if (info.walletReachable && !this.state.managedWalletPid) {
      this.state.adoptedExternalWallet = true;
    } else if (!info.walletReachable && this.state.adoptedExternalWallet) {
      this.state.adoptedExternalWallet = false;
    }

    if (info.nodeReachable && info.walletReachable) {
      if (this.state.status !== 'running') {
        this.state.status = 'running';
        this.state.ibdShutdownInProgress = false;
        this.state.ibdShutdownElapsedSec = 0;
        this.recoverableCrashRetryActive = false;
        this.state.headline =
          this.state.adoptedExternalNode || this.state.adoptedExternalWallet
            ? 'Connected to local Mintlayer Core daemons (External).'
            : 'Mintlayer Node & Wallet are running and synced.';
        this.state.lastError = null;
        this.runningHealthySinceMs = Date.now();
      }
      this.refreshWalletUnlockNotice();
    } else if (!info.nodeReachable && !info.walletReachable && this.state.status === 'running') {
      if (!this.state.desiredRunning && !managedNodePidAlive) {
        this.state.status = this.state.installed ? 'installed_stopped' : 'not_installed';
        this.state.ibdShutdownInProgress = false;
        this.state.headline = this.state.installed
          ? 'Mintlayer Core is stopped.'
          : 'Mintlayer Core is not installed.';
        this.state.walletNeedsUnlockNotice = false;
      }
    }
  }

  private async fetchCompatibleRelease(signal: AbortSignal): Promise<{
    version: string;
    assetName: string;
    downloadUrl: string;
    expectedSha256: string;
    latestBlockedTag: string | null;
  }> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ML-PoolOps',
    };

    const trySelect = (rel: GitHubReleasePayload | null | undefined) => {
      if (!rel || rel.draft || rel.prerelease || !rel.tag_name) return null;
      const compat = evaluateCoreVersionCompatibility(rel.tag_name);
      if (compat.status !== 'compatible') return null;
      if (compareCoreSemver(rel.tag_name, MAX_AUDITED_CORE_VERSION) > 0) return null;
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const zipAsset = selectWindowsReleaseZipAsset(assets);
      if (!zipAsset?.name || !zipAsset.browser_download_url) return null;
      return {
        version: normalizeTagVersion(rel.tag_name),
        assetName: zipAsset.name,
        downloadUrl: zipAsset.browser_download_url,
        assetDigest: zipAsset.digest ?? null,
        body: rel.body ?? '',
      };
    };

    const makeMetaSignal = () =>
      typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.any([signal, AbortSignal.timeout(GITHUB_API_TIMEOUT_MS)])
        : signal;

    let selected: ReturnType<typeof trySelect> = null;
    let latestBlockedTag: string | null = null;
    const latestRes = await this.fetchFn(GITHUB_LATEST_RELEASE_URL, {
      headers,
      signal: makeMetaSignal(),
    });
    if (latestRes.ok) {
      const latestJson = (await latestRes.json()) as GitHubReleasePayload;
      if (latestJson?.tag_name && !latestJson.draft) {
        const latestCompat = evaluateCoreVersionCompatibility(latestJson.tag_name);
        if (latestCompat.requiresPoolOpsUpdate) {
          latestBlockedTag = normalizeTagVersion(latestJson.tag_name);
        }
      }
      selected = trySelect(latestJson);
    }

    if (!selected) {
      const listRes = await this.fetchFn(GITHUB_RELEASES_LIST_URL, {
        headers,
        signal: makeMetaSignal(),
      });
      if (!listRes.ok) {
        throw new Error(`Failed to fetch Mintlayer Core releases from GitHub (HTTP ${listRes.status}).`);
      }
      const listJson = (await listRes.json()) as GitHubReleasePayload[];
      if (Array.isArray(listJson)) {
        const compatible = listJson
          .map((r) => trySelect(r))
          .filter((x): x is NonNullable<ReturnType<typeof trySelect>> => x !== null)
          .sort((a, b) => compareCoreSemver(b.version, a.version));
        selected = compatible[0] ?? null;
      }
    }

    if (!selected) {
      if (latestBlockedTag) {
        throw new Error(
          `Mintlayer Core ${latestBlockedTag} exceeds ML-PoolOps's audited ceiling (${SUPPORTED_CORE_RANGE_LABEL}; pinned to <= ${MAX_AUDITED_CORE_VERSION}). Update ML-PoolOps (${APP_GITHUB_RELEASES_URL}) before upgrading Core.`
        );
      }
      throw new Error(
        `No audited stable Mintlayer Core (${SUPPORTED_CORE_RANGE_LABEL}) Windows ZIP release was found on GitHub.`
      );
    }

    const shaCheck = resolveExpectedAssetSha256({
      releaseBody: selected.body,
      assetName: selected.assetName,
      assetDigest: selected.assetDigest,
    });
    if (shaCheck.mismatch) {
      throw new Error(
        `Refused install: SHA-256 digest mismatch between GitHub release body and asset metadata for ${selected.assetName}.`
      );
    }
    if (!shaCheck.sha256) {
      throw new Error(
        `Refused install: no verified SHA-256 checksum digest was published for ${selected.assetName}.`
      );
    }

    return {
      version: selected.version,
      assetName: selected.assetName,
      downloadUrl: selected.downloadUrl,
      expectedSha256: shaCheck.sha256,
      latestBlockedTag,
    };
  }

  private async downloadAllowlistedArchive(
    initialUrl: string,
    destTmpPath: string,
    signal: AbortSignal
  ): Promise<string> {
    let currentUrl = initialUrl;
    let response: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      if (!isAllowedGitHubAssetDownloadUrl(currentUrl, 'mintlayer/mintlayer-core')) {
        throw new Error(`Blocked untrusted download/redirect URL outside GitHub allowlist: ${currentUrl}`);
      }
      const res = await this.fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'ML-PoolOps' },
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) {
          throw new Error(`Download redirect (HTTP ${res.status}) missing Location header.`);
        }
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (!res.ok) {
        throw new Error(`Mintlayer Core download failed (HTTP ${res.status}).`);
      }
      response = res;
      break;
    }

    if (!response) {
      throw new Error(`Download exceeded maximum ${MAX_REDIRECT_HOPS} redirects.`);
    }

    const clHeader = response.headers.get('content-length');
    const totalBytes = clHeader ? Number.parseInt(clHeader, 10) : NaN;
    if (Number.isFinite(totalBytes) && totalBytes > MAX_DOWNLOAD_BYTES) {
      throw new Error(`Download size (${totalBytes} bytes) exceeds 250 MiB safety cap.`);
    }

    this.state.totalBytes = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null;
    this.state.downloadedBytes = 0;
    this.state.downloadProgressPct = 0;
    this.emitChanged();

    const hash = crypto.createHash('sha256');
    const outStream = fs.createWriteStream(destTmpPath);
    let received = 0;
    let lastEmitAt = 0;

    try {
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (signal.aborted) {
            throw new Error('Download cancelled.');
          }
          if (!value || value.length === 0) continue;
          received += value.length;
          if (received > MAX_DOWNLOAD_BYTES) {
            throw new Error('Downloaded archive exceeded 250 MiB safety cap.');
          }
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(chunk);
          if (!outStream.write(chunk)) {
            await new Promise<void>((resolve, reject) => {
              outStream.once('drain', resolve);
              outStream.once('error', reject);
            });
          }
          const now = Date.now();
          if (now - lastEmitAt >= 200) {
            lastEmitAt = now;
            this.state.downloadedBytes = received;
            this.state.downloadProgressPct =
              this.state.totalBytes && this.state.totalBytes > 0
                ? Math.min(100, Math.round((received / this.state.totalBytes) * 100))
                : null;
            this.emitChanged();
          }
        }
      } else {
        const arr = Buffer.from(await response.arrayBuffer());
        if (arr.length > MAX_DOWNLOAD_BYTES) {
          throw new Error('Downloaded archive exceeded 250 MiB safety cap.');
        }
        received = arr.length;
        hash.update(arr);
        outStream.write(arr);
      }

      await new Promise<void>((resolve, reject) => {
        outStream.end(() => resolve());
        outStream.on('error', reject);
      });
    } catch (err) {
      outStream.destroy();
      try {
        if (fs.existsSync(destTmpPath)) fs.unlinkSync(destTmpPath);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }

    this.state.downloadedBytes = received;
    this.state.downloadProgressPct = 100;
    this.emitChanged();
    return hash.digest('hex');
  }

  public async installCore(
    opts: { autoStart?: boolean; forceReinstall?: boolean } = {}
  ): Promise<{
    ok: boolean;
    error?: string;
    started?: boolean;
  }> {
    if (this.platform !== 'win32') {
      return {
        ok: false,
        error: '1-click Mintlayer Core installation is supported on Windows 11 hosts.',
      };
    }
    if (this.operationInFlight !== null) {
      return {
        ok: false,
        error: `Cannot install while another daemon operation (${this.operationInFlight}) is in progress.`,
      };
    }

    this.state.externalWatchdogDetected = this.detectExternalWatchdog();
    if (
      this.state.adoptedExternalNode ||
      this.state.adoptedExternalWallet ||
      this.state.externalWatchdogDetected
    ) {
      const msg =
        'Stop your external Mintlayer daemon or PowerShell watchdog before installing or updating binaries in-app.';
      this.setStatus(this.state.nodeRunning ? 'running' : 'error', msg, msg);
      return { ok: false, error: msg };
    }

    this.operationInFlight = 'install';
    this.stopRequested = false;
    this.recoverableCrashRetryActive = false;
    try {
      this.supervisionAbortController?.abort();
    } catch {
      // Non-fatal
    }
    const controller = new AbortController();
    this.activeAbortController = controller;

    // Immediately reflect transitional status synchronously for responsive HTTP replies
    // (Keep live staking daemons running until download, SHA-256 verification, and version checks succeed!)
    this.setStatus(
      'downloading',
      `Preparing audited Mintlayer Core (<= ${MAX_AUDITED_CORE_VERSION}) download…`,
      null
    );

    const stagingDir = path.resolve(this.binRoot, '.staging');
    let tmpZipPath: string | null = null;
    let extractTmpDir: string | null = null;
    let ownPromise: Promise<{ ok: boolean; error?: string; started?: boolean }> | null = null;

    const runInstall = async (): Promise<{ ok: boolean; error?: string; started?: boolean }> => {
      try {
        fs.mkdirSync(this.deps.managedRootDir, { recursive: true });
        fs.mkdirSync(this.binRoot, { recursive: true });
        this.pruneStaleStagingArtifacts();
        fs.mkdirSync(stagingDir, { recursive: true });
        hardenWindowsDirectoryAcl(this.deps.managedRootDir);
        hardenWindowsDirectoryAcl(this.binRoot);

        this.setStatus(
          'downloading',
          `Checking latest audited Mintlayer Core (<= ${MAX_AUDITED_CORE_VERSION}) release…`,
          null
        );
        const rel = await this.fetchCompatibleRelease(controller.signal);

        if (
          this.state.installed &&
          this.state.installedVersion &&
          compareCoreSemver(rel.version, this.state.installedVersion) <= 0
        ) {
          if (rel.latestBlockedTag) {
            const msg = `Mintlayer Core ${rel.latestBlockedTag} exceeds ML-PoolOps's audited ceiling (${SUPPORTED_CORE_RANGE_LABEL}; pinned to <= ${MAX_AUDITED_CORE_VERSION}). Already running audited ${this.state.installedVersion}; update ML-PoolOps (${APP_GITHUB_RELEASES_URL}) before upgrading Core.`;
            this.deps.log('security', 'Blocked unaudited Core upgrade', msg, 'warning');
            this.setStatus(
              this.state.nodeRunning && this.state.walletRunning ? 'running' : 'installed_stopped',
              msg,
              msg
            );
            return { ok: false, error: msg };
          }
          if (!opts.forceReinstall) {
            this.state.availableVersion = rel.version;
            this.state.updateAvailable = false;
            const alreadyRunning = this.state.nodeRunning && this.state.walletRunning;
            const nextStatus = alreadyRunning
              ? 'running'
              : this.state.nodeRunning
                ? 'syncing_node'
                : 'installed_stopped';
            const msg = `Mintlayer Core ${this.state.installedVersion} is already up to date.`;
            this.deps.log('lifecycle', 'Mintlayer Core already up to date', msg, 'info');
            this.setStatus(
              nextStatus,
              alreadyRunning
                ? 'Mintlayer Node & Wallet are running and synced.'
                : this.state.nodeRunning
                  ? 'Mintlayer Node is running and syncing…'
                  : msg,
              null
            );
            await this.deps.onConfigResync().catch(() => {});
            return { ok: true, started: alreadyRunning };
          }
        }

        this.setStatus(
          'downloading',
          `Downloading Mintlayer Core ${rel.version} (${rel.assetName})…`,
          null
        );
        tmpZipPath = resolveStagingArchivePath(stagingDir, rel.assetName);
        const actualSha256 = await this.downloadAllowlistedArchive(
          rel.downloadUrl,
          tmpZipPath,
          controller.signal
        );

        this.setStatus('verifying', `Verifying SHA-256 integrity for ${rel.assetName}…`, null);
        if (actualSha256.toLowerCase() !== rel.expectedSha256.toLowerCase()) {
          try {
            if (fs.existsSync(tmpZipPath)) fs.unlinkSync(tmpZipPath);
          } catch {
            // Ignore cleanup failure
          }
          const msg = `SHA-256 verification mismatch for ${rel.assetName} (corrupted download deleted).`;
          this.deps.log('security', 'Mintlayer Core SHA-256 mismatch', msg, 'critical');
          this.setStatus(
            this.state.nodeRunning && this.state.walletRunning ? 'running' : 'error',
            this.state.nodeRunning && this.state.walletRunning
              ? 'Update aborted (SHA-256 mismatch); existing Mintlayer daemons kept running.'
              : msg,
            msg
          );
          return { ok: false, error: msg };
        }

        this.setStatus('extracting', `Extracting verified Mintlayer Core ${rel.version}…`, null);
        extractTmpDir = path.resolve(stagingDir, `extract-${Date.now()}`);
        extractZipFileSafely(tmpZipPath, extractTmpDir);

        try {
          if (fs.existsSync(tmpZipPath)) fs.unlinkSync(tmpZipPath);
        } catch {
          // Non-fatal
        }

        const located = locateExtractedCoreBinaries(extractTmpDir);
        const nodeVer = await this.execVersionFn(located.nodeExe);
        const walletVer = await this.execVersionFn(located.walletExe);

        const nodeCompat = evaluateCoreVersionCompatibility(nodeVer);
        const walletCompat = evaluateCoreVersionCompatibility(walletVer);
        if (nodeCompat.status !== 'compatible' || walletCompat.status !== 'compatible') {
          throw new Error(
            `Extracted binary version incompatible (node=${nodeVer || 'unknown'}, wallet=${walletVer || 'unknown'}).`
          );
        }
        if (extractMajorMinor(nodeVer || '') !== extractMajorMinor(walletVer || '')) {
          throw new Error(
            `Extracted binary version mismatch between node-daemon (${nodeVer}) and wallet-rpc-daemon (${walletVer}).`
          );
        }

        // Only stop live managed daemons AFTER release lookup, download, SHA-256, extraction & version checks succeed
        if (this.state.nodeRunning || this.state.walletRunning) {
          this.setStatus('stopping', 'Stopping running daemons safely before swapping verified binaries…', null);
          const stopRes = await this.performStopInternal({
            clearDesiredRunning: false,
            reason: 'Pre-upgrade graceful daemon stop',
          });
          if (!stopRes.ok) {
            const msg = stopRes.ibdFlushStillInProgress
              ? 'Update aborted safely: node-daemon is still flushing chainstate during IBD.'
              : stopRes.warnings[0] || 'Could not stop running daemons before updating.';
            this.setStatus(this.state.nodeRunning ? 'running' : 'error', msg, msg);
            return { ok: false, error: msg };
          }
        }

        // Promote versioned copy + active direct binRoot copies atomically (.tmp + rename)
        const versionDir = path.resolve(this.binRoot, rel.version);
        if (!isPathInside(versionDir, this.binRoot)) {
          throw new Error('Unsafe version directory outside binRoot.');
        }
        fs.mkdirSync(versionDir, { recursive: true });
        const versionedNodeExe = path.resolve(versionDir, 'node-daemon.exe');
        const versionedWalletExe = path.resolve(versionDir, 'wallet-rpc-daemon.exe');
        this.atomicPromoteFile(located.nodeExe, versionedNodeExe);
        this.atomicPromoteFile(located.walletExe, versionedWalletExe);
        for (const dll of located.siblingDlls) {
          const dllName = path.basename(dll);
          this.atomicPromoteFile(dll, path.resolve(versionDir, dllName));
          this.atomicPromoteFile(dll, path.resolve(this.binRoot, dllName));
        }

        const activeNodeExe = path.resolve(this.binRoot, 'node-daemon.exe');
        const activeWalletExe = path.resolve(this.binRoot, 'wallet-rpc-daemon.exe');
        this.atomicPromoteFile(versionedNodeExe, activeNodeExe);
        this.atomicPromoteFile(versionedWalletExe, activeWalletExe);

        // Remove any stale external watchdog binary-integrity-manifest.json so switching back
        // to the Advanced PowerShell watchdog never rejects valid newly promoted binaries.
        for (const staleManifest of [
          path.resolve(this.binRoot, 'binary-integrity-manifest.json'),
          path.resolve(this.deps.userDataDir, 'binary-integrity-manifest.json'),
        ]) {
          try {
            if (fs.existsSync(staleManifest)) fs.unlinkSync(staleManifest);
          } catch {
            // Non-fatal
          }
        }

        const nodeSha = sha256FileHex(activeNodeExe);
        const walletSha = sha256FileHex(activeWalletExe);
        writeJsonAtomically(
          path.resolve(this.binRoot, 'active-version.json'),
          {
            version: rel.version,
            versionBinDir: versionDir,
            nodeExe: activeNodeExe,
            walletExe: activeWalletExe,
            archiveName: rel.assetName,
            archiveSha256: actualSha256,
            nodeSha256: nodeSha,
            walletSha256: walletSha,
            installedAt: new Date().toISOString(),
          },
          'active-version'
        );

        try {
          fs.rmSync(extractTmpDir, { recursive: true, force: true });
        } catch {
          // Non-fatal
        }

        this.state.installed = true;
        this.state.installedVersion = rel.version;
        this.state.availableVersion = rel.version;
        this.state.updateAvailable = false;
        this.state.nodeExePath = activeNodeExe;
        this.state.walletExePath = activeWalletExe;
        this.state.downloadProgressPct = null;
        this.state.downloadedBytes = 0;
        this.state.totalBytes = null;

        this.deps.log(
          'lifecycle',
          `Installed Mintlayer Core ${rel.version}`,
          `Verified SHA-256 (${actualSha256.slice(0, 12)}…) and promoted binaries into ${this.binRoot}.`,
          'success'
        );

        await this.deps.onConfigResync().catch(() => {});

        if (this.stopRequested || controller.signal.aborted) {
          this.setStatus(
            'installed_stopped',
            `Mintlayer Core ${rel.version} installed; auto-start cancelled.`,
            null
          );
          return { ok: false, error: 'Mintlayer Core auto-start cancelled.', started: false };
        }

        if (opts.autoStart) {
          this.operationInFlight = null;
          this.activeAbortController = null;
          if (this.activeOperationPromise === ownPromise) {
            this.activeOperationPromise = null;
          }
          const startRes = await this.start();
          return { ok: startRes.ok, error: startRes.error, started: startRes.ok };
        }

        this.setStatus(
          'installed_stopped',
          `Mintlayer Core ${rel.version} installed and verified. Ready to start.`,
          null
        );
        return { ok: true, started: false };
      } catch (err) {
        try {
          if (tmpZipPath && fs.existsSync(tmpZipPath)) fs.unlinkSync(tmpZipPath);
          if (extractTmpDir && fs.existsSync(extractTmpDir)) {
            fs.rmSync(extractTmpDir, { recursive: true, force: true });
          }
        } catch {
          // Non-fatal cleanup
        }
        const msg = err instanceof Error ? err.message : 'Mintlayer Core installation failed.';
        const cancelled = this.stopRequested || controller.signal.aborted;
        this.state.downloadProgressPct = null;
        const daemonsStillRunning = this.state.nodeRunning && this.state.walletRunning;
        this.setStatus(
          daemonsStillRunning
            ? 'running'
            : cancelled
              ? this.state.installed
                ? 'installed_stopped'
                : 'not_installed'
              : 'error',
          daemonsStillRunning
            ? cancelled
              ? 'Update cancelled; Mintlayer Core daemons remain running.'
              : `Update failed (${msg}); existing Mintlayer Core daemons remain running.`
            : cancelled
              ? 'Mintlayer Core download cancelled.'
              : msg,
          cancelled ? null : msg
        );
        return { ok: false, error: msg };
      } finally {
        if (this.operationInFlight === 'install') {
          this.operationInFlight = null;
        }
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
        if (this.activeOperationPromise === ownPromise) {
          this.activeOperationPromise = null;
        }
      }
    };

    ownPromise = runInstall();
    this.activeOperationPromise = ownPromise;
    return await ownPromise;
  }

  public async start(opts: { isSupervisionRetry?: boolean } = {}): Promise<{ ok: boolean; error?: string; started?: boolean }> {
    if (this.operationInFlight !== null) {
      return {
        ok: false,
        error: `Cannot start while another daemon operation (${this.operationInFlight}) is in progress.`,
      };
    }

    if (this.deps.isLowDiskBrakeActiveFn()) {
      const msg =
        'Cannot start Mintlayer Node: less than 5 GB SSD free space (Low-Disk Emergency Brake active). Free disk space and retry.';
      this.recoverableCrashRetryActive = false;
      this.setStatus('error', msg, msg);
      return { ok: false, error: msg };
    }

    const ep = this.deps.getEndpoints();
    if (ep.authMode === 'user_pass') {
      const msg =
        'In-app managed daemons use cookie_file RPC auth for Windows desktop security. Switch Wallet RPC Auth to cookie_file in Advanced settings (or use the Advanced external watchdog script).';
      this.recoverableCrashRetryActive = false;
      this.setStatus('error', msg, msg);
      return { ok: false, error: msg };
    }

    // Acquire mutex and surface immediate transitional state BEFORE any async await
    this.operationInFlight = 'start';
    this.stopRequested = false;
    if (!opts.isSupervisionRetry) {
      this.recoverableCrashRetryActive = false;
      try {
        this.supervisionAbortController?.abort();
      } catch {
        // Non-fatal
      }
    }
    const controller = new AbortController();
    this.activeAbortController = controller;
    this.setStatus('starting_node', 'Starting Mintlayer Node (Phase 1 of 2)…', null);

    let ownPromise: Promise<{ ok: boolean; error?: string; started?: boolean }> | null = null;

    const runStart = async (): Promise<{ ok: boolean; error?: string; started?: boolean }> => {
      try {
        await this.scanInstalledBinaries();
        if (this.stopRequested || controller.signal.aborted) {
          throw new Error('Daemon startup cancelled.');
        }
        this.state.desiredRunning = true;
        this.deps.savePersistedDesiredRunning(true);
        this.state.ibdShutdownInProgress = false;
        this.state.ibdShutdownElapsedSec = 0;

        let nodeBind = sanitizeSocketAddr(ep.nodeBind, '127.0.0.1:3030');
        let walletBind = sanitizeSocketAddr(ep.walletBind, '127.0.0.1:3034');
        let dataDir = ep.dataDir || path.resolve(this.deps.managedRootDir, 'mainnet-ssd');
        fs.mkdirSync(dataDir, { recursive: true });
        hardenWindowsDirectoryAcl(dataDir);

        // --- PHASE 1: node-daemon ---
        const ensureNodeStartedAndProbed = async (): Promise<{
          reachable: boolean;
          isInitialBlockDownload: boolean | null;
          bestBlockHeight: number | null;
        }> => {
          let probe = await this.probeNodeRpc();
          if (probe.reachable) {
            this.state.nodeRunning = true;
            if (!this.state.managedNodePid) {
              this.state.adoptedExternalNode = true;
            }
            return probe;
          }

          if (
            !this.state.nodeExePath ||
            !verifyConfinedManagedBinaryPath(this.state.nodeExePath, this.binRoot, 'node-daemon.exe')
          ) {
            throw new Error(
              'Mintlayer Core binaries are not installed in the confined bin folder. Click "Install & Start Mintlayer Core" first.'
            );
          }

          // Re-sync config right before spawning so any idle stale reassigned port heals to default 3030
          await this.deps.onConfigResync().catch(() => {});
          const freshEp = this.deps.getEndpoints();
          nodeBind = sanitizeSocketAddr(freshEp.nodeBind, '127.0.0.1:3030');
          walletBind = sanitizeSocketAddr(freshEp.walletBind, '127.0.0.1:3034');
          dataDir = freshEp.dataDir || path.resolve(this.deps.managedRootDir, 'mainnet-ssd');
          fs.mkdirSync(dataDir, { recursive: true });
          hardenWindowsDirectoryAcl(dataDir);

          this.setStatus('starting_node', 'Starting Mintlayer Node (Phase 1 of 2)…', null);
          const nodeCookiePath = path.resolve(dataDir, 'node-rpc-cookie');
          const nodeArgs = buildNodeDaemonLaunchArgs({
            dataDir,
            nodeBind,
            cookiePath: nodeCookiePath,
            nodeVersion: this.state.installedVersion || RECOMMENDED_CORE_VERSION,
          });
          const logFd = openRotatingLogFd(this.logsDir, 'node-daemon.log');
          try {
            const child = this.spawnFn(this.state.nodeExePath, nodeArgs, {
              cwd: path.dirname(this.state.nodeExePath),
              detached: true,
              windowsHide: true,
              stdio: logFd === 'ignore' ? 'ignore' : ['ignore', logFd, logFd],
              env: buildSanitizedChildEnv(),
            });
            child.unref();
            this.state.managedNodePid = child.pid ?? null;
            this.state.adoptedExternalNode = false;
          } finally {
            if (typeof logFd === 'number') {
              try {
                fs.closeSync(logFd);
              } catch {
                // Ignore
              }
            }
          }

          this.deps.saveManagedRecord({
            nodePid: this.state.managedNodePid,
            walletPid: this.state.managedWalletPid,
            nodeExe: this.state.nodeExePath,
            walletExe: this.state.walletExePath,
            updatedAt: new Date().toISOString(),
          });

          // Wait up to 30s for node RPC cookie & initial response
          const pollMs = Math.min(this.deps.syncPollIntervalMs ?? DEFAULT_SYNC_POLL_INTERVAL_MS, 1_000);
          const readyAttempts = 30;
          for (let i = 0; i < readyAttempts; i++) {
            if (this.stopRequested || controller.signal.aborted) {
              throw new Error('Node startup cancelled.');
            }
            this.mirrorCookieIfPresent(this.resolveActiveNodeCookiePath(), 'node-rpc-cookie');
            probe = await this.probeNodeRpc();
            if (probe.reachable) break;
            if (this.state.managedNodePid && !this.isPidAliveFn(this.state.managedNodePid)) {
              throw new Error('node-daemon.exe exited immediately during startup. Check logs/node-daemon.log.');
            }
            await this.sleepFn(pollMs);
          }
          if (!probe.reachable) {
            throw new Error('Timed out waiting for local node-daemon RPC on 127.0.0.1.');
          }
          this.state.nodeRunning = true;
          return probe;
        };

        let nodeProbe = await ensureNodeStartedAndProbed();

        // Wait for Phase 1 sync (IBD complete) before spawning Phase 2 wallet-rpc-daemon
        this.mirrorCookieIfPresent(this.resolveActiveNodeCookiePath(), 'node-rpc-cookie');
        await this.deps.onConfigResync().catch(() => {});

        const syncPollMs = this.deps.syncPollIntervalMs ?? DEFAULT_SYNC_POLL_INTERVAL_MS;
        const maxAutoRestarts =
          this.deps.maxIbdStallAutoRestarts ?? DEFAULT_MAX_IBD_STALL_AUTO_RESTARTS;
        let consecutiveIbdTimeouts = 0;
        let consecutiveNullIbdPolls = 0;
        const maxIbdTimeouts = 10;
        const maxNullIbdPolls = 10;
        while (nodeProbe.isInitialBlockDownload !== false) {
          if (this.stopRequested || controller.signal.aborted) {
            throw new Error('Node sync wait cancelled.');
          }
          if (nodeProbe.isInitialBlockDownload === null) {
            consecutiveNullIbdPolls += 1;
            const tipHeight = this.deps.getNetworkTipHeight?.() ?? null;
            if (
              tipHeight !== null &&
              tipHeight > 0 &&
              nodeProbe.bestBlockHeight !== null &&
              nodeProbe.bestBlockHeight >= tipHeight - 5
            ) {
              break;
            }
            if (consecutiveNullIbdPolls >= maxNullIbdPolls) {
              throw new Error(
                'node-daemon did not report is_initial_block_download status after repeated checks.'
              );
            }
          } else {
            consecutiveNullIbdPolls = 0;
          }

          this.state.isInitialBlockDownload = nodeProbe.isInitialBlockDownload;
          this.deps.onNodeProbeTelemetry?.({
            bestBlockHeight: nodeProbe.bestBlockHeight,
            isInitialBlockDownload: nodeProbe.isInitialBlockDownload,
          });
          const stallCheck = this.observeIbdHeightProgress(
            nodeProbe.bestBlockHeight,
            nodeProbe.isInitialBlockDownload
          );
          const tipHeight = this.deps.getNetworkTipHeight?.() ?? null;
          if (
            nodeProbe.bestBlockHeight !== null &&
            nodeProbe.bestBlockHeight > 0 &&
            tipHeight !== null &&
            tipHeight > 0
          ) {
            const pct = Math.max(
              1,
              Math.min(99, Math.round((nodeProbe.bestBlockHeight / tipHeight) * 100))
            );
            this.state.syncProgressPct = pct;
          } else if (nodeProbe.bestBlockHeight !== null && nodeProbe.bestBlockHeight > 0) {
            this.state.syncProgressPct = Math.max(1, Math.min(99, this.state.syncProgressPct || 1));
          }

          if (stallCheck.stalled) {
            const canAutoRecover =
              !this.state.adoptedExternalNode &&
              !this.state.externalWatchdogDetected &&
              this.state.desiredRunning &&
              this.state.ibdStallAutoRestartCount < maxAutoRestarts;
            if (canAutoRecover) {
              const attempt = this.state.ibdStallAutoRestartCount + 1;
              this.state.ibdStallAutoRestartCount = attempt;
              this.ibdLastAutoRestartHeight = this.ibdLastHeight;
              const stalledBlockText =
                this.ibdLastHeight !== null
                  ? `Block #${this.ibdLastHeight.toLocaleString()}`
                  : 'current block';
              this.deps.log(
                'watchdog',
                `Auto-recovering stalled IBD via graceful restart (${attempt}/${maxAutoRestarts})`,
                `No block progress at ${stalledBlockText} for ${stallCheck.stalledMinutes}m during IBD. Issuing graceful node_shutdown + clean restart to clear wedged P2P peers.`,
                'warning',
                'node_shutdown'
              );
              const stopRes = await this.performStopInternal({
                clearDesiredRunning: false,
                reason: `ibd-stall-auto-recovery-${attempt}`,
              });
              if (this.stopRequested || controller.signal.aborted) {
                throw new Error('Node sync wait cancelled.');
              }
              if (stopRes.ibdFlushStillInProgress) {
                return {
                  ok: false,
                  error:
                    'IBD stall auto-recovery paused: Mintlayer Node is still flushing LMDB safely.',
                };
              }
              if (!stopRes.ok) {
                throw new Error(
                  stopRes.warnings[0] ||
                    'IBD stall auto-recovery could not confirm clean node shutdown.'
                );
              }
              // Reset timer window after clean restart while retaining auto-restart counter & height cap
              this.ibdLastAdvanceMs = this.nowFn();
              this.state.ibdStallDetected = false;
              this.state.ibdStalledMinutes = 0;
              this.state.ibdStalledAtHeight = null;
              nodeProbe = await ensureNodeStartedAndProbed();
              this.mirrorCookieIfPresent(this.resolveActiveNodeCookiePath(), 'node-rpc-cookie');
              await this.deps.onConfigResync().catch(() => {});
              consecutiveIbdTimeouts = 0;
              consecutiveNullIbdPolls = 0;
              continue;
            }
          }

          const pctLabel =
            this.state.syncProgressPct > 0 ? ` (${this.state.syncProgressPct}%)` : '';
          this.setStatus(
            'syncing_node',
            stallCheck.stalled && nodeProbe.bestBlockHeight !== null
              ? `Sync stalled at Block #${nodeProbe.bestBlockHeight.toLocaleString()}${pctLabel} (${stallCheck.stalledMinutes}m without progress — click Restart Node Safely)`
              : nodeProbe.bestBlockHeight
                ? `Syncing Mintlayer blockchain (Block #${nodeProbe.bestBlockHeight.toLocaleString()}${pctLabel})…`
                : 'Syncing Mintlayer blockchain (Initial Block Download)…',
            null
          );
          const slept = await this.sleepCancelable(syncPollMs, controller.signal);
          if (!slept) {
            throw new Error('Node sync wait cancelled.');
          }
          const nextProbe = await this.probeNodeRpc(5_000);
          if (!nextProbe.reachable) {
            const managedPid = this.state.managedNodePid;
            if (managedPid !== null && !this.isPidAliveFn(managedPid)) {
              throw new Error('node-daemon.exe exited while syncing.');
            }
            consecutiveIbdTimeouts += 1;
            const limit = managedPid !== null ? maxIbdTimeouts : 5;
            if (consecutiveIbdTimeouts >= limit) {
              throw new Error('Lost connection to node-daemon while syncing.');
            }
            continue;
          }
          consecutiveIbdTimeouts = 0;
          nodeProbe = nextProbe;
        }

        this.resetIbdStallTracking(true);
        this.state.isInitialBlockDownload = false;
        this.state.syncProgressPct = 100;
        this.deps.onNodeProbeTelemetry?.({
          bestBlockHeight: nodeProbe.bestBlockHeight,
          isInitialBlockDownload: false,
        });

        // --- PHASE 2: wallet-rpc-daemon (strictly AFTER node 100% synced, cookie_file only, NO premature staking flag) ---
        let walletProbe = await this.probeWalletRpc();
        if (walletProbe.reachable) {
          this.state.walletRunning = true;
          if (!this.state.managedWalletPid) {
            this.state.adoptedExternalWallet = true;
          }
        } else {
          if (!this.state.walletExePath || !verifyConfinedManagedBinaryPath(this.state.walletExePath, this.binRoot, 'wallet-rpc-daemon.exe')) {
            throw new Error(
              'wallet-rpc-daemon.exe not found in confined bin folder. Re-run Mintlayer Core installation.'
            );
          }

          this.setStatus('starting_wallet', 'Node synced! Starting Wallet Daemon (Phase 2 of 2)…', null);
          const activeNodeCookie = this.resolveActiveNodeCookiePath();
          const walletCookiePath = path.resolve(dataDir, 'wallet-rpc-cookie');
          const walletArgs = [
            'mainnet',
            '--node-rpc-address',
            nodeBind,
            '--rpc-bind-address',
            walletBind,
            '--node-rpc-cookie-file',
            activeNodeCookie,
            '--rpc-cookie-file',
            walletCookiePath,
          ];

          const logFd = openRotatingLogFd(this.logsDir, 'wallet-rpc-daemon.log');
          try {
            const child = this.spawnFn(this.state.walletExePath, walletArgs, {
              cwd: path.dirname(this.state.walletExePath),
              detached: true,
              windowsHide: true,
              stdio: logFd === 'ignore' ? 'ignore' : ['ignore', logFd, logFd],
              env: buildSanitizedChildEnv(),
            });
            child.unref();
            this.state.managedWalletPid = child.pid ?? null;
            this.state.adoptedExternalWallet = false;
          } finally {
            if (typeof logFd === 'number') {
              try {
                fs.closeSync(logFd);
              } catch {
                // Ignore
              }
            }
          }

          this.deps.saveManagedRecord({
            nodePid: this.state.managedNodePid,
            walletPid: this.state.managedWalletPid,
            nodeExe: this.state.nodeExePath,
            walletExe: this.state.walletExePath,
            updatedAt: new Date().toISOString(),
          });

          const pollMs = Math.min(syncPollMs, 1_000);
          for (let i = 0; i < 30; i++) {
            if (this.stopRequested || controller.signal.aborted) {
              throw new Error('Wallet startup cancelled.');
            }
            this.mirrorCookieIfPresent(activeNodeCookie, 'node-rpc-cookie');
            this.mirrorCookieIfPresent(walletCookiePath, 'wallet-rpc-cookie');
            walletProbe = await this.probeWalletRpc();
            if (walletProbe.reachable) break;
            if (this.state.managedWalletPid && !this.isPidAliveFn(this.state.managedWalletPid)) {
              throw new Error('wallet-rpc-daemon.exe exited immediately during startup. Check logs/wallet-rpc-daemon.log.');
            }
            await this.sleepFn(pollMs);
          }
          if (!walletProbe.reachable) {
            throw new Error('Timed out waiting for local wallet-rpc-daemon RPC on 127.0.0.1.');
          }
          this.state.walletRunning = true;
        }

        await this.deps.onConfigResync().catch(() => {});
        await this.deps.onWalletProbe().catch(() => {});
        this.runningHealthySinceMs = Date.now();
        this.recoverableCrashRetryActive = false;
        if (!opts.isSupervisionRetry) {
          this.state.crashRetryCount = 0;
          this.state.nextRetryAt = null;
        }
        this.walletUnlockNoticeDismissed = false;
        this.refreshWalletUnlockNotice();

        const suffix =
          this.state.adoptedExternalNode || this.state.adoptedExternalWallet
            ? ' (Adopted local daemon)'
            : '';
        this.setStatus(
          'running',
          `Mintlayer Node & Wallet are running and synced.${suffix}`,
          null
        );
        this.deps.log(
          'lifecycle',
          'Mintlayer Core daemons running',
          `Phase 1 (node-daemon) & Phase 2 (wallet-rpc-daemon) verified on ${nodeBind} / ${walletBind}.`,
          'success'
        );
        return { ok: true, started: true };
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : 'Failed to start Mintlayer Core daemons.';
        const cancelled = this.stopRequested || controller.signal.aborted;
        const schedule = this.deps.crashBackoffScheduleMs ?? DEFAULT_CRASH_BACKOFF_SCHEDULE_MS;
        const isHardPreflight = /not installed|cookie_file|5 GB|external/i.test(rawMsg);
        const logTail =
          !cancelled && !isHardPreflight
            ? this.readSanitizedDaemonLogTail('node-daemon.log') ||
              this.readSanitizedDaemonLogTail('wallet-rpc-daemon.log')
            : null;
        const msg = logTail ? `${rawMsg} (log: ${logTail})` : rawMsg;

        if (!cancelled && opts.isSupervisionRetry && !isHardPreflight && this.state.crashRetryCount < schedule.length) {
          this.recoverableCrashRetryActive = true;
        } else {
          this.recoverableCrashRetryActive = false;
        }

        this.setStatus(
          cancelled ? (this.state.installed ? 'installed_stopped' : 'not_installed') : 'error',
          cancelled
            ? 'Daemon startup cancelled.'
            : this.recoverableCrashRetryActive
              ? `Restart attempt ${this.state.crashRetryCount}/${schedule.length} failed — retrying automatically…`
              : msg,
          cancelled ? null : msg
        );
        return { ok: false, error: msg };
      } finally {
        if (this.operationInFlight === 'start') {
          this.operationInFlight = null;
        }
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
        if (this.activeOperationPromise === ownPromise) {
          this.activeOperationPromise = null;
        }
      }
    };

    ownPromise = runStart();
    this.activeOperationPromise = ownPromise;
    return await ownPromise;
  }

  private async stopWalletDaemonOnly(warnings: string[]): Promise<{
    stakingStoppedViaRpc: boolean;
    walletClosedViaRpc: boolean;
    walletShutdownViaRpc: boolean;
    walletStoppedAt: string | null;
  }> {
    let stakingStoppedViaRpc = false;
    let walletClosedViaRpc = false;
    let walletShutdownViaRpc = false;
    let walletStoppedAt: string | null = null;

    const initialWalletProbe = await this.probeWalletRpc();
    const hadManagedWalletPid =
      this.state.managedWalletPid !== null && this.isPidAliveFn(this.state.managedWalletPid);

    if (!initialWalletProbe.reachable && !hadManagedWalletPid) {
      this.state.walletRunning = false;
      this.state.managedWalletPid = null;
      this.state.adoptedExternalWallet = false;
      return { stakingStoppedViaRpc, walletClosedViaRpc, walletShutdownViaRpc, walletStoppedAt };
    }

    if (initialWalletProbe.reachable) {
      const stopStaking = await this.deps.rpcCall('wallet', 'staking_stop', { account: 0 }, 3_000);
      if (stopStaking.ok) {
        stakingStoppedViaRpc = true;
      } else if (initialWalletProbe.walletOpen) {
        warnings.push(`wallet-rpc-daemon staking_stop did not confirm: ${stopStaking.error || 'unreachable'}`);
      }

      const closeWallet = await this.deps.rpcCall('wallet', 'wallet_close', [], 3_000);
      if (closeWallet.ok) {
        walletClosedViaRpc = true;
      } else if (initialWalletProbe.walletOpen) {
        warnings.push(`wallet-rpc-daemon wallet_close did not confirm: ${closeWallet.error || 'unreachable'}`);
      }
      // Note: Real Mintlayer Core wallet-rpc-daemon does NOT implement a `shutdown` JSON-RPC method.
      // After staking_stop + wallet_close safely close the wallet DB, terminate managed process gracefully.
    }

    if (this.state.managedWalletPid !== null && this.isPidAliveFn(this.state.managedWalletPid)) {
      this.gracefulStopPidFn(this.state.managedWalletPid);
    }

    const maxWaitSec = Math.min(
      this.deps.walletShutdownMaxWaitSec ?? DEFAULT_WALLET_SHUTDOWN_WAIT_SEC,
      hadManagedWalletPid ? 5 : 2
    );
    let exited = false;
    for (let sec = 0; sec <= maxWaitSec; sec++) {
      const pidAlive =
        this.state.managedWalletPid !== null && this.isPidAliveFn(this.state.managedWalletPid);
      if (hadManagedWalletPid && !pidAlive) {
        exited = true;
        break;
      }
      if (!hadManagedWalletPid) {
        const rpcAlive = (await this.probeWalletRpc()).reachable;
        if (!rpcAlive) {
          exited = true;
          break;
        }
        break;
      }
      if (sec < maxWaitSec) {
        await this.sleepFn(1_000);
      }
    }

    if (!exited && this.state.managedWalletPid !== null && this.isPidAliveFn(this.state.managedWalletPid)) {
      warnings.push(
        `wallet-rpc-daemon (PID ${this.state.managedWalletPid}) did not exit within ${maxWaitSec}s after wallet_close; terminating cleanly.`
      );
      this.forceKillPidFn(this.state.managedWalletPid);
      exited = true;
    }

    const externalWalletStillAlive =
      !hadManagedWalletPid && !exited && (await this.probeWalletRpc()).reachable;
    if (externalWalletStillAlive) {
      warnings.push(
        'Adopted external wallet-rpc-daemon had staking stopped and wallet closed via RPC, but its external process is still running on 127.0.0.1.'
      );
    }

    this.state.walletRunning = externalWalletStillAlive;
    this.state.managedWalletPid = null;
    this.state.adoptedExternalWallet = externalWalletStillAlive;
    this.state.walletNeedsUnlockNotice = false;
    if (stakingStoppedViaRpc || walletClosedViaRpc || walletShutdownViaRpc || hadManagedWalletPid) {
      walletStoppedAt = new Date().toISOString();
    }
    return { stakingStoppedViaRpc, walletClosedViaRpc, walletShutdownViaRpc, walletStoppedAt };
  }

  private async performStopInternal(opts: {
    clearDesiredRunning: boolean;
    reason: string;
  }): Promise<DaemonStopResult> {
    const warnings: string[] = [];
    if (opts.clearDesiredRunning) {
      this.state.desiredRunning = false;
      this.recoverableCrashRetryActive = false;
      this.deps.savePersistedDesiredRunning(false);
      this.resetIbdStallTracking(true);
    } else {
      this.state.ibdStallDetected = false;
      this.state.ibdStalledMinutes = 0;
      this.state.ibdStalledAtHeight = null;
    }

    this.setStatus('stopping', 'Stopping Wallet Daemon cleanly (Step 1 of 2)…', null);

    // Step 1: Always stop wallet-rpc-daemon FIRST
    const walletRes = await this.stopWalletDaemonOnly(warnings);

    // Step 2: Stop node-daemon SECOND with fail-closed IBD protection
    let nodeShutdownViaRpc = false;
    let nodeStoppedSecondAt: string | null = null;
    let ibdFlushStillInProgress = false;

    const preStopNodeProbe = await this.probeNodeRpc();
    const hadManagedNodePid =
      this.state.managedNodePid !== null && this.isPidAliveFn(this.state.managedNodePid);

    if (!preStopNodeProbe.reachable && !hadManagedNodePid) {
      this.state.nodeRunning = false;
      this.state.managedNodePid = null;
      this.state.adoptedExternalNode = false;
      this.deps.clearManagedRecord();
      this.removeMirroredCookies();
      this.state.ibdShutdownInProgress = false;
      this.state.ibdShutdownElapsedSec = 0;
      const anyStopped =
        walletRes.stakingStoppedViaRpc ||
        walletRes.walletClosedViaRpc ||
        walletRes.walletShutdownViaRpc;
      this.setStatus(
        this.state.installed ? 'installed_stopped' : 'not_installed',
        this.state.installed ? 'Mintlayer Core stopped cleanly.' : 'No Mintlayer Core daemons running.',
        null
      );
      return {
        ok: true,
        stakingStoppedViaRpc: walletRes.stakingStoppedViaRpc,
        walletClosedViaRpc: walletRes.walletClosedViaRpc,
        walletShutdownViaRpc: walletRes.walletShutdownViaRpc,
        nodeShutdownViaRpc: false,
        daemonsActuallyStopped: anyStopped,
        ibdFlushStillInProgress: false,
        walletStoppedFirstAt: walletRes.walletStoppedAt,
        nodeStoppedSecondAt: null,
        warnings,
      };
    }

    // Classify IBD strictly fail-closed: only 'synced' if live chainstate_info explicitly returned false
    const ibdState: 'ibd' | 'synced' | 'unknown' = !preStopNodeProbe.reachable
      ? 'unknown'
      : preStopNodeProbe.isInitialBlockDownload === false
        ? 'synced'
        : preStopNodeProbe.isInitialBlockDownload === true
          ? 'ibd'
          : 'unknown';

    const nodeStopRpc = await this.deps.rpcCall('node', 'node_shutdown', [], 4_000);
    if (nodeStopRpc.ok) {
      nodeShutdownViaRpc = true;
    } else {
      warnings.push(`node-daemon node_shutdown did not confirm: ${nodeStopRpc.error || 'unreachable'}`);
    }

    const failClosedIbd = ibdState === 'ibd' || ibdState === 'unknown';
    const maxWaitSec = failClosedIbd
      ? (this.deps.ibdShutdownMaxWaitSec ?? DEFAULT_IBD_SHUTDOWN_WAIT_SEC)
      : (this.deps.syncedShutdownMaxWaitSec ?? DEFAULT_SYNCED_SHUTDOWN_WAIT_SEC);

    this.state.ibdShutdownInProgress = failClosedIbd;
    this.state.ibdShutdownElapsedSec = 0;
    this.setStatus(
      'stopping',
      failClosedIbd
        ? `Flushing node chainstate safely (IBD protection active — up to ${maxWaitSec}s)…`
        : 'Stopping Mintlayer Node cleanly (Step 2 of 2)…',
      null
    );

    let nodeExited = false;
    for (let sec = 0; sec < maxWaitSec; sec++) {
      const pidAlive =
        this.state.managedNodePid !== null && this.isPidAliveFn(this.state.managedNodePid);
      const rpcAlive = (await this.probeNodeRpc()).reachable;
      if (!pidAlive && !rpcAlive) {
        nodeExited = true;
        break;
      }
      this.state.ibdShutdownElapsedSec = sec + 1;
      if (failClosedIbd) {
        this.state.headline = `Flushing node chainstate safely (${sec + 1}s / ${maxWaitSec}s — do not shut down Windows)…`;
        this.emitChanged();
      }
      await this.sleepFn(1_000);
    }

    if (!nodeExited) {
      if (failClosedIbd) {
        // CRITICAL LMDB SAFETY: NEVER force-kill node-daemon during IBD or unknown IBD state
        ibdFlushStillInProgress = true;
        const msg = `Mintlayer Node is still flushing LMDB chainstate after ${maxWaitSec}s (IBD=${ibdState}). Refused force-kill to protect blockchain data — keep Windows powered on until node-daemon.exe finishes exiting.`;
        warnings.push(msg);
        this.deps.log('security', 'Refused force-kill during IBD LMDB flush', msg, 'critical', 'node_shutdown');
        this.state.nodeRunning = true;
        this.state.ibdShutdownInProgress = true;
        this.setStatus('running', msg, msg);
        return {
          ok: false,
          stakingStoppedViaRpc: walletRes.stakingStoppedViaRpc,
          walletClosedViaRpc: walletRes.walletClosedViaRpc,
          walletShutdownViaRpc: walletRes.walletShutdownViaRpc,
          nodeShutdownViaRpc,
          daemonsActuallyStopped: false,
          ibdFlushStillInProgress: true,
          walletStoppedFirstAt: walletRes.walletStoppedAt,
          nodeStoppedSecondAt: null,
          warnings,
        };
      }

      // Explicitly confirmed synced (IBD === false): safe to escalate after synced timeout
      if (this.state.managedNodePid !== null && this.isPidAliveFn(this.state.managedNodePid)) {
        warnings.push(
          `Synced node-daemon (PID ${this.state.managedNodePid}) did not exit within ${maxWaitSec}s; terminating cleanly.`
        );
        this.forceKillPidFn(this.state.managedNodePid);
        nodeExited = true;
      }
    }

    this.state.nodeRunning = false;
    this.state.managedNodePid = null;
    this.state.adoptedExternalNode = false;
    this.state.ibdShutdownInProgress = false;
    this.state.ibdShutdownElapsedSec = 0;
    this.deps.clearManagedRecord();
    this.removeMirroredCookies();
    if (nodeExited || nodeShutdownViaRpc) {
      nodeStoppedSecondAt = new Date().toISOString();
    }

    const daemonsActuallyStopped = nodeExited || nodeShutdownViaRpc;
    this.setStatus(
      this.state.installed ? 'installed_stopped' : 'not_installed',
      'Mintlayer Node & Wallet stopped cleanly.',
      null
    );
    this.deps.log(
      'lifecycle',
      `Mintlayer Core stopped (${opts.reason})`,
      `walletStopped=${Boolean(walletRes.walletStoppedAt)} · nodeShutdownViaRpc=${nodeShutdownViaRpc} · cleanFlush=${daemonsActuallyStopped}`,
      daemonsActuallyStopped ? 'success' : 'warning',
      nodeShutdownViaRpc ? 'node_shutdown' : 'staking_stop'
    );

    return {
      ok: daemonsActuallyStopped,
      stakingStoppedViaRpc: walletRes.stakingStoppedViaRpc,
      walletClosedViaRpc: walletRes.walletClosedViaRpc,
      walletShutdownViaRpc: walletRes.walletShutdownViaRpc,
      nodeShutdownViaRpc,
      daemonsActuallyStopped,
      ibdFlushStillInProgress: false,
      walletStoppedFirstAt: walletRes.walletStoppedAt,
      nodeStoppedSecondAt,
      warnings,
    };
  }

  public async stop(opts: { clearDesiredRunning?: boolean; reason?: string } = {}): Promise<DaemonStopResult> {
    try {
      this.supervisionAbortController?.abort();
    } catch {
      // Non-fatal
    }
    // Cancel any active install/start first and await its unwind cleanly (no racing mutex overwrite)
    if (this.operationInFlight === 'install' || this.operationInFlight === 'start') {
      this.stopRequested = true;
      this.recoverableCrashRetryActive = false;
      try {
        this.activeAbortController?.abort();
      } catch {
        // Non-fatal
      }
      const pending = this.activeOperationPromise;
      if (pending) {
        await pending.catch(() => {});
      }
    } else if (this.operationInFlight === 'stop' && this.activeOperationPromise) {
      if (opts.clearDesiredRunning !== false) {
        this.state.desiredRunning = false;
        this.recoverableCrashRetryActive = false;
        this.deps.savePersistedDesiredRunning(false);
      }
      return (await this.activeOperationPromise) as DaemonStopResult;
    }

    // H4: If crash supervision is mid-wallet-stop, await its unwind before acquiring the stop mutex
    if (this.supervisionWalletStopPromise) {
      await this.supervisionWalletStopPromise.catch(() => {});
    }

    this.operationInFlight = 'stop';
    let ownPromise: Promise<DaemonStopResult> | null = null;
    ownPromise = this.performStopInternal({
      clearDesiredRunning: opts.clearDesiredRunning !== false,
      reason: opts.reason || 'Operator requested stop',
    }).finally(() => {
      if (this.operationInFlight === 'stop') {
        this.operationInFlight = null;
      }
      if (this.activeOperationPromise === ownPromise) {
        this.activeOperationPromise = null;
      }
    });
    this.activeOperationPromise = ownPromise;
    return await ownPromise;
  }

  public async restart(
    opts: { reason?: string } = {}
  ): Promise<{ ok: boolean; error?: string; started?: boolean }> {
    if (this.restartInFlight) {
      return { ok: false, error: 'A safe daemon restart is already in progress.' };
    }
    if (this.operationInFlight === 'install') {
      return {
        ok: false,
        error: 'Cannot restart while Mintlayer Core installation is in progress.',
      };
    }
    if (this.state.externalWatchdogDetected) {
      return {
        ok: false,
        error:
          'External PowerShell watchdog is active. Stop the external watchdog before restarting daemons in-app.',
      };
    }
    if (!this.state.installed) {
      return { ok: false, error: 'Mintlayer Core is not installed yet.' };
    }
    if (this.deps.isLowDiskBrakeActiveFn()) {
      return {
        ok: false,
        error:
          'Cannot restart Mintlayer Node: less than 5 GB SSD free space (Low-Disk Emergency Brake active).',
      };
    }
    if (this.deps.getEndpoints().authMode === 'user_pass') {
      return {
        ok: false,
        error: 'In-app managed daemons require cookie_file RPC auth.',
      };
    }

    this.restartInFlight = true;
    try {
      this.state.desiredRunning = true;
      this.deps.savePersistedDesiredRunning(true);
      const stopRes = await this.stop({
        clearDesiredRunning: false,
        reason: opts.reason || 'Operator requested safe restart',
      });
      if (!this.state.desiredRunning || this.disposed) {
        return { ok: false, error: 'Restart cancelled by operator stop.' };
      }
      if (stopRes.ibdFlushStillInProgress || !stopRes.ok) {
        return {
          ok: false,
          error: stopRes.ibdFlushStillInProgress
            ? 'Mintlayer Node is still flushing LMDB safely — wait for flush to complete before restarting.'
            : stopRes.warnings[0] || 'Could not confirm clean daemon shutdown before restarting.',
        };
      }
      this.resetIbdStallTracking(true);
      await this.deps.onConfigResync().catch(() => {});
      return await this.start();
    } finally {
      this.restartInFlight = false;
    }
  }

  private async runSupervisionTick(): Promise<void> {
    const canSuperviseNow =
      this.state.status === 'running' ||
      (this.state.status === 'error' && this.recoverableCrashRetryActive);
    if (
      this.disposed ||
      this.supervisionInFlight ||
      this.operationInFlight !== null ||
      !this.state.desiredRunning ||
      !canSuperviseNow
    ) {
      return;
    }
    // Never fight external daemons/watchdogs
    if (this.state.adoptedExternalNode && this.state.adoptedExternalWallet) {
      return;
    }

    this.supervisionInFlight = true;
    const controller = new AbortController();
    this.supervisionAbortController = controller;
    try {
      const nodePidAlive =
        this.state.managedNodePid !== null && this.isPidAliveFn(this.state.managedNodePid);
      const walletPidAlive =
        this.state.managedWalletPid !== null && this.isPidAliveFn(this.state.managedWalletPid);

      let nodeNeedsRestart = false;
      if (!this.state.adoptedExternalNode) {
        if (!nodePidAlive) {
          nodeNeedsRestart = true;
          this.consecutiveNodeRpcTimeouts = 0;
        } else {
          const probe = await this.probeNodeRpc();
          if (probe.reachable) {
            this.consecutiveNodeRpcTimeouts = 0;
          } else {
            // PID is still alive (e.g., busy LMDB compaction/IBD). NEVER clear managedNodePid
            // or spawn a duplicate daemon while the live process still owns the datadir!
            this.consecutiveNodeRpcTimeouts += 1;
            if (this.consecutiveNodeRpcTimeouts === 3) {
              this.deps.log(
                'watchdog',
                `node-daemon (PID ${this.state.managedNodePid}) RPC slow/unresponsive`,
                'Managed node-daemon process is still alive; continuing to monitor without restarting to avoid LMDB lock conflict or external adoption.',
                'warning'
              );
            }
          }
        }
      }

      let walletNeedsRestart = false;
      let walletLiveButHung = false;
      if (!this.state.adoptedExternalWallet) {
        if (!walletPidAlive) {
          walletNeedsRestart = true;
          this.consecutiveWalletRpcTimeouts = 0;
        } else {
          const probe = await this.probeWalletRpc();
          if (probe.reachable) {
            this.consecutiveWalletRpcTimeouts = 0;
          } else {
            this.consecutiveWalletRpcTimeouts += 1;
            if (this.consecutiveWalletRpcTimeouts >= 3) {
              walletLiveButHung = true;
              walletNeedsRestart = true;
              this.consecutiveWalletRpcTimeouts = 0;
            }
          }
        }
      }

      if (!nodeNeedsRestart && !walletNeedsRestart) {
        if (this.consecutiveNodeRpcTimeouts === 0 && this.consecutiveWalletRpcTimeouts === 0) {
          this.recoverableCrashRetryActive = false;
          if (
            this.runningHealthySinceMs &&
            Date.now() - this.runningHealthySinceMs >= HEALTHY_UPTIME_RESET_MS
          ) {
            this.state.crashRetryCount = 0;
            this.state.nextRetryAt = null;
          }
        }
        return;
      }

      if (
        this.disposed ||
        controller.signal.aborted ||
        !this.state.desiredRunning ||
        this.operationInFlight !== null
      ) {
        return;
      }

      const schedule = this.deps.crashBackoffScheduleMs ?? DEFAULT_CRASH_BACKOFF_SCHEDULE_MS;
      if (this.state.crashRetryCount >= schedule.length) {
        this.recoverableCrashRetryActive = false;
        const msg =
          'Mintlayer Core stopped repeatedly (5 crash recovery attempts reached). Inspect logs and click Retry.';
        this.setStatus('error', msg, msg);
        return;
      }

      const backoffMs = schedule[this.state.crashRetryCount] ?? schedule[schedule.length - 1];
      this.state.crashRetryCount += 1;
      this.state.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
      this.emitChanged();

      if (nodeNeedsRestart && !this.state.adoptedExternalNode) {
        const logTail = this.readSanitizedDaemonLogTail('node-daemon.log');
        // Stop managed wallet FIRST before restarting node-daemon
        this.deps.log(
          'watchdog',
          `node-daemon exited unexpectedly (retry #${this.state.crashRetryCount})`,
          `Stopping wallet-rpc-daemon cleanly before restarting node-daemon after ${Math.round(backoffMs / 1000)}s backoff.${logTail ? ` Last log: ${logTail}` : ''}`,
          'warning'
        );
        if (!this.state.adoptedExternalWallet) {
          this.operationInFlight = 'stop';
          const ownWalletStop = this.stopWalletDaemonOnly([]).finally(() => {
            if (this.supervisionWalletStopPromise === ownWalletStop) {
              this.supervisionWalletStopPromise = null;
            }
            if (this.operationInFlight === 'stop' && this.activeOperationPromise === null) {
              this.operationInFlight = null;
            }
          });
          this.supervisionWalletStopPromise = ownWalletStop;
          await ownWalletStop;
        }
        this.state.nodeRunning = false;
        this.state.managedNodePid = null;
        const slept = await this.sleepCancelable(backoffMs, controller.signal);
        if (
          slept &&
          !this.disposed &&
          !this.stopRequested &&
          this.state.desiredRunning &&
          this.operationInFlight === null
        ) {
          await this.start({ isSupervisionRetry: true });
        }
        return;
      }

      if (walletNeedsRestart && !this.state.adoptedExternalWallet) {
        const logTail = this.readSanitizedDaemonLogTail('wallet-rpc-daemon.log');
        this.deps.log(
          'watchdog',
          walletLiveButHung
            ? `wallet-rpc-daemon unresponsive across 3 checks (retry #${this.state.crashRetryCount})`
            : `wallet-rpc-daemon exited unexpectedly (retry #${this.state.crashRetryCount})`,
          `Restarting wallet-rpc-daemon after ${Math.round(backoffMs / 1000)}s backoff.${logTail ? ` Last log: ${logTail}` : ''}`,
          'warning'
        );
        if (walletLiveButHung) {
          this.operationInFlight = 'stop';
          const ownWalletStop = this.stopWalletDaemonOnly([]).finally(() => {
            if (this.supervisionWalletStopPromise === ownWalletStop) {
              this.supervisionWalletStopPromise = null;
            }
            if (this.operationInFlight === 'stop' && this.activeOperationPromise === null) {
              this.operationInFlight = null;
            }
          });
          this.supervisionWalletStopPromise = ownWalletStop;
          await ownWalletStop;
        } else {
          this.state.walletRunning = false;
          this.state.managedWalletPid = null;
        }
        const slept = await this.sleepCancelable(backoffMs, controller.signal);
        if (
          slept &&
          !this.disposed &&
          !this.stopRequested &&
          this.state.desiredRunning &&
          this.operationInFlight === null
        ) {
          await this.start({ isSupervisionRetry: true });
        }
      }
    } finally {
      this.supervisionInFlight = false;
      if (this.supervisionAbortController === controller) {
        this.supervisionAbortController = null;
      }
    }
  }

  /** Exposed strictly for deterministic unit testing of crash supervision. */
  public async runSupervisionTickForTest(): Promise<void> {
    await this.runSupervisionTick();
  }
}
