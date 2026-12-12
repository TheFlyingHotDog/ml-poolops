import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  Menu,
  nativeImage,
  Notification,
  ipcMain,
  powerMonitor,
  powerSaveBlocker,
  session,
  shell,
  Tray,
  utilityProcess,
  type ContextMenuParams,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type UtilityProcess,
  type WebContents,
} from 'electron';
import {
  detectSecretClipboardPayload,
  sanitizePastedValue,
  type SafePasteKind,
} from '../src/shared/clipboardSecurity';
import type {
  DesktopPowerEventPayload,
  DesktopPowerEventType,
  HostPowerSource,
  HudSecurityConfig,
  HudSecurityRuntimeStatus,
  SafeShutdownResult,
  ShutdownMode,
} from '../src/shared/types';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * ML-PoolOps — Windows 11 Native Electron Desktop Shell (electron/main.ts -> dist-electron/main.cjs)
 *
 * Responsibilities:
 *  - Single-instance lock so Start menu / Desktop / tray launches focus the active orchestrator window
 *  - Isolates all personal wallet data, DPAPI/AES-256-GCM .mlvault storage, Pool & Wallet Registry,
 *    RPC cookies, and logs strictly inside %LOCALAPPDATA%\ML-PoolOps\user-data\ (never in app dir)
 *  - Launches embedded Express + Mintlayer RPC orchestration server strictly on 127.0.0.1
 *  - Hardened BrowserWindow (contextIsolation, sandbox, no nodeIntegration, strict URL allowlist)
 *  - Windows 11 System Tray integration (close-to-tray guard, live actions, safe shutdown)
 *  - Native Windows sleep guard (`powerSaveBlocker`) and boot auto-resume (`setLoginItemSettings`)
 */

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'github.com',
  'api-server.mintlayer.org',
  'mintlayer.org',
  'www.mintlayer.org',
]);

export function buildStrictCspHeader(allowedOrigin?: string | null): string {
  let connectSrc = "connect-src 'self'";
  if (typeof allowedOrigin === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(allowedOrigin)) {
    const portNum = Number(allowedOrigin.slice('http://127.0.0.1:'.length));
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65_535) {
      const wsOrigin = allowedOrigin.replace(/^http:\/\//, 'ws://');
      connectSrc = `connect-src 'self' ${allowedOrigin} ${wsOrigin}`;
    }
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    connectSrc,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}

export const ELECTRON_STRICT_CSP = buildStrictCspHeader(null);

export const WINDOWS_USER_SID_REGEX = /\b(S-1-(?:5|12)-\d+(?:-\d+)+)\b/;
export const MIN_CLIPBOARD_TTL_MS = 5_000;
export const MAX_CLIPBOARD_TTL_MS = 30_000;
export const DEFAULT_CLIPBOARD_TTL_MS = 30_000;
export const MAX_CLIPBOARD_TEXT_LEN = 262_144;
export const MAX_NOTIFY_TITLE_LEN = 120;
export const MAX_NOTIFY_BODY_LEN = 500;
export const AUTO_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour so a 3h maintenance window (02:00-05:00) is never skipped
export const EXPECTED_AUTHENTICODE_PUBLISHER_PATTERNS = ['Mintlayer', 'ML-PoolOps'] as const;

const WINDOWS_SYSTEM_ROOT_REGEX = /^[A-Za-z]:\\(?:[A-Za-z0-9._ -]+\\?)*$/;

export function isValidWindowsSystemRoot(candidate: string): boolean {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed.startsWith('\\\\') || trimmed.includes('..')) return false;
  return WINDOWS_SYSTEM_ROOT_REGEX.test(trimmed);
}

export function resolveWindowsSystem32Exe(
  exeRelativePath: string,
  systemRoot: string = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
): string {
  const cleanRel = String(exeRelativePath || '').trim();
  if (
    !cleanRel ||
    cleanRel.includes('..') ||
    cleanRel.includes(':') ||
    /^[\\/]/.test(cleanRel)
  ) {
    throw new Error(`Invalid System32 executable relative path: "${exeRelativePath}"`);
  }
  const safeRoot = isValidWindowsSystemRoot(systemRoot) ? systemRoot.trim() : 'C:\\Windows';
  return path.win32.join(safeRoot, 'System32', cleanRel);
}

export function parseWindowsUserSid(whoamiOutput: string): string | null {
  const match = WINDOWS_USER_SID_REGEX.exec(String(whoamiOutput || ''));
  return match ? match[1] : null;
}

export function sanitizeClipboardTtlMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_CLIPBOARD_TTL_MS;
  }
  return Math.min(Math.max(Math.floor(raw), MIN_CLIPBOARD_TTL_MS), MAX_CLIPBOARD_TTL_MS);
}

export function sanitizeNotificationPayload(
  payload: unknown
): { title: string; body: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const obj = payload as { title?: unknown; body?: unknown };
  if (typeof obj.title !== 'string' || typeof obj.body !== 'string') {
    return null;
  }
  const stripCtrl = (s: string) => s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
  const title = stripCtrl(obj.title).slice(0, MAX_NOTIFY_TITLE_LEN);
  const body = stripCtrl(obj.body).slice(0, MAX_NOTIFY_BODY_LEN);
  if (!title || !body) {
    return null;
  }
  return { title, body };
}

export function applyStrictCspToResponseHeaders(
  responseHeaders?: Record<string, string[]>,
  allowedOrigin?: string | null
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  if (responseHeaders) {
    for (const [key, val] of Object.entries(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') continue;
      next[key] = val;
    }
  }
  next['Content-Security-Policy'] = [buildStrictCspHeader(allowedOrigin ?? null)];
  return next;
}

export interface MaintenanceWindowConfig {
  enabled: boolean;
  startHour: number;
  endHour: number;
  allowUrgentOverride: boolean;
}

export function readMaintenanceWindowConfig(
  userDataDir: string = resolveIsolatedUserDataDir()
): MaintenanceWindowConfig {
  const defaults: MaintenanceWindowConfig = {
    enabled: false,
    startHour: 2,
    endHour: 5,
    allowUrgentOverride: true,
  };
  try {
    const filePath = path.join(userDataDir, 'maintenance-window.json');
    if (!fs.existsSync(filePath)) return defaults;
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const enabled = typeof saved?.enabled === 'boolean' ? saved.enabled : defaults.enabled;
    const startHour =
      typeof saved?.startHour === 'number' &&
      Number.isInteger(saved.startHour) &&
      saved.startHour >= 0 &&
      saved.startHour <= 23
        ? saved.startHour
        : defaults.startHour;
    const endHour =
      typeof saved?.endHour === 'number' &&
      Number.isInteger(saved.endHour) &&
      saved.endHour >= 0 &&
      saved.endHour <= 23
        ? saved.endHour
        : defaults.endHour;
    const allowUrgentOverride =
      typeof saved?.allowUrgentOverride === 'boolean'
        ? saved.allowUrgentOverride
        : defaults.allowUrgentOverride;
    return { enabled, startHour, endHour, allowUrgentOverride };
  } catch {
    return defaults;
  }
}

export function isWithinMaintenanceWindowConfig(
  win: MaintenanceWindowConfig,
  now: Date = new Date()
): boolean {
  if (!win.enabled) return true;
  const h = now.getHours();
  const { startHour, endHour } = win;
  if (startHour === endHour) return true;
  if (startHour < endHour) return h >= startHour && h < endHour;
  return h >= startHour || h < endHour;
}

export function shouldRunAutoUpdateCheck(
  win: MaintenanceWindowConfig,
  now: Date = new Date(),
  opts?: { urgent?: boolean }
): { allowed: boolean; reason: string } {
  if (!win.enabled || isWithinMaintenanceWindowConfig(win, now)) {
    return { allowed: true, reason: 'Maintenance window open for auto-update check.' };
  }
  if (opts?.urgent && win.allowUrgentOverride) {
    return {
      allowed: true,
      reason: 'Urgent security/hard-fork override permitted outside scheduled maintenance window.',
    };
  }
  return {
    allowed: false,
    reason: `Deferred background update check outside scheduled maintenance window (${win.startHour}:00-${win.endHour}:00 local time).`,
  };
}

export function evaluateShouldBlockSleep(
  keepPcAwakeWhileStaking: boolean,
  stakingActive: boolean
): boolean {
  return Boolean(keepPcAwakeWhileStaking) && Boolean(stakingActive);
}

export function sanitizeIdleLockMinutes(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 15;
  const floored = Math.floor(raw);
  if (floored <= 0) return 0;
  return Math.min(floored, 240);
}

export function shouldTriggerIdleHudLock(
  idleSeconds: number,
  idleLockMinutes: number,
  alreadyTriggered: boolean
): boolean {
  if (alreadyTriggered) return false;
  if (!Number.isFinite(idleSeconds) || !Number.isFinite(idleLockMinutes) || idleLockMinutes <= 0) {
    return false;
  }
  return idleSeconds >= idleLockMinutes * 60;
}

export function buildTrayStatusHeaderLabel(opts: {
  appVersion: string;
  mode: 'simulation' | 'mainnet';
  backendOnline: boolean;
  stakingActive: boolean;
  powerBlockerActive: boolean;
  onBattery: boolean;
}): string {
  const modeLabel = opts.mode === 'mainnet' ? 'Mainnet' : 'Simulation';
  if (!opts.backendOnline) {
    return `ML-PoolOps v${opts.appVersion} — Backend Offline`;
  }
  const parts: string[] = [modeLabel];
  if (opts.stakingActive) {
    parts.push(opts.powerBlockerActive ? 'Staking · Awake Guard ON' : 'Staking');
  } else {
    parts.push('Staking Paused');
  }
  if (opts.onBattery) {
    parts.push('On Battery');
  }
  return `ML-PoolOps v${opts.appVersion} — ${parts.join(' · ')}`;
}

export function buildTrayRestartMenuConfig(mode: 'simulation' | 'mainnet'): {
  label: string;
  enabled: boolean;
} {
  if (mode === 'mainnet') {
    return {
      label: 'Graceful Daemon Restart (Disabled in Live Mainnet)',
      enabled: false,
    };
  }
  return {
    label: 'Graceful Daemon Restart (Wallet -> Node)',
    enabled: true,
  };
}

export function validateIpcSenderIdentity(opts: {
  hasMainWindow: boolean;
  isMainWindowDestroyed: boolean;
  senderMatchesMainWebContents: boolean;
  hasSenderFrame: boolean;
  senderFrameMatchesMainFrame: boolean;
  frameUrl: string;
  isAllowedUrl: (url: string) => boolean;
}): boolean {
  if (
    !opts.hasMainWindow ||
    opts.isMainWindowDestroyed ||
    !opts.senderMatchesMainWebContents ||
    !opts.hasSenderFrame ||
    !opts.senderFrameMatchesMainFrame
  ) {
    return false;
  }
  return opts.isAllowedUrl(opts.frameUrl);
}

export const ALLOWED_AUTO_UPDATE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'releases.mintlayer.org',
]);

/**
 * Strict OS environment variable allowlist forwarded to the embedded Node backend process.
 * Explicitly excludes injection/TLS-downgrade variables such as NODE_OPTIONS, NODE_EXTRA_CA_CERTS,
 * SSL_CERT_FILE, SSL_CERT_DIR, NODE_TLS_REJECT_UNAUTHORIZED, V8_FLAGS, ELECTRON_ENABLE_INSPECTOR,
 * ELECTRON_RUN_AS_NODE, and proxy overrides.
 *
 * Electron Fuses enforced in scripts/apply-electron-fuses.mjs (afterPack):
 *  - RunAsNode: false
 *  - EnableNodeOptionsEnvironmentVariable: false
 *  - EnableNodeCliInspectArguments: false
 *  - OnlyLoadAppFromAsar: true
 *  - EnableEmbeddedAsarIntegrityValidation: true
 *  - EnableCookieEncryption: true
 * Embedded server is launched via Electron's `utilityProcess.fork()` with this strict allowlisted env.
 */
export const ALLOWED_CHILD_ENV_KEYS = [
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'COMSPEC',
  'PATH',
  'Path',
  'PATHEXT',
  'TEMP',
  'TMP',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'COMPUTERNAME',
  'USERNAME',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'WINDIR',
  'HOME',
  'XDG_DATA_HOME',
  'LANG',
  'TZ',
  'MINTLAYER_NODE_RPC_URL',
  'MINTLAYER_WALLET_RPC_URL',
  'MINTLAYER_NODE_RPC_COOKIE_FILE',
  'MINTLAYER_WALLET_RPC_COOKIE_FILE',
  'MINTLAYER_INDEXER_URL',
] as const;

const ALLOWED_CHILD_ENV_LOWER = new Set(ALLOWED_CHILD_ENV_KEYS.map((k) => k.toLowerCase()));

export function resolveDesktopBindHost(isPackaged: boolean, envBindHost?: string): string {
  // Packaged builds unconditionally hardcode 127.0.0.1 and ignore ML_DESKTOP_BIND_HOST.
  if (isPackaged) {
    return '127.0.0.1';
  }
  const clean = (envBindHost || '').trim();
  return clean === '127.0.0.1' ? '127.0.0.1' : '127.0.0.1';
}

export function buildEmbeddedServerEnv(
  sourceEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>
): Record<string, string> {
  const scrubbed: Record<string, string> = {};
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (typeof val !== 'string') continue;
    if (ALLOWED_CHILD_ENV_LOWER.has(key.toLowerCase())) {
      scrubbed[key] = val;
    }
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (typeof val === 'string') {
      scrubbed[key] = val;
    }
  }
  return scrubbed;
}

export interface AutoUpdateFeedValidationResult {
  ok: boolean;
  provider?: string;
  feedUrl?: string;
  reason?: string;
}

export function validateAppUpdateFeedConfig(yamlContent: string): AutoUpdateFeedValidationResult {
  if (!yamlContent || typeof yamlContent !== 'string' || !yamlContent.trim()) {
    return { ok: false, reason: 'app-update.yml is empty.' };
  }

  const fields: Record<string, string> = {};
  for (const rawLine of yamlContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    let value = line.slice(colonIdx + 1).trim();
    // Strip inline comments not inside quotes
    if (!value.startsWith('"') && !value.startsWith("'")) {
      const hashIdx = value.indexOf(' #');
      if (hashIdx >= 0) value = value.slice(0, hashIdx).trim();
    }
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim();
    }
    if (key && value) {
      fields[key] = value;
    }
  }

  const provider = (fields.provider || '').toLowerCase();
  const rawUrl = fields.url || '';

  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: `Invalid app-update.yml feed URL: ${rawUrl}` };
    }
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        reason: `Blocked non-HTTPS auto-update feed protocol (${parsed.protocol}) in app-update.yml.`,
      };
    }
    if (parsed.username || parsed.password) {
      return {
        ok: false,
        reason: 'Blocked credentialed URL in app-update.yml.',
      };
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_AUTO_UPDATE_HOSTS.has(host)) {
      return {
        ok: false,
        reason: `Blocked unapproved auto-update host "${host}" in app-update.yml.`,
      };
    }
    let decodedRaw = rawUrl;
    try {
      decodedRaw = decodeURIComponent(rawUrl);
    } catch {
      return {
        ok: false,
        reason: 'Blocked malformed percent-encoding in app-update.yml feed URL.',
      };
    }
    if (rawUrl.includes('..') || decodedRaw.includes('..') || parsed.pathname.includes('..')) {
      return {
        ok: false,
        reason: 'Blocked path traversal in app-update.yml feed URL.',
      };
    }
    if (provider && provider !== 'generic' && provider !== 'github') {
      return {
        ok: false,
        reason: `Unsupported auto-update provider "${provider}" in app-update.yml.`,
      };
    }
    return {
      ok: true,
      provider: provider || 'generic',
      feedUrl: parsed.toString(),
    };
  }

  if (provider === 'github') {
    const owner = fields.owner || '';
    const repo = fields.repo || '';
    const host = (fields.host || 'github.com').toLowerCase();
    const protocol = (fields.protocol || 'https').toLowerCase();
    if (protocol !== 'https') {
      return {
        ok: false,
        reason: `Blocked non-HTTPS GitHub auto-update protocol "${protocol}" in app-update.yml.`,
      };
    }
    if (host !== 'github.com') {
      return {
        ok: false,
        reason: `Blocked custom GitHub update host "${host}" in app-update.yml.`,
      };
    }
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(owner) || !/^[a-zA-Z0-9._-]{1,100}$/.test(repo)) {
      return {
        ok: false,
        reason: 'Invalid or missing GitHub owner/repo in app-update.yml.',
      };
    }
    return {
      ok: true,
      provider: 'github',
      feedUrl: `https://github.com/${owner}/${repo}/releases`,
    };
  }

  return {
    ok: false,
    reason: 'app-update.yml must define an allowlisted HTTPS feed URL or official GitHub provider.',
  };
}

export interface AuthenticodeVerificationResult {
  verified: boolean;
  subject?: string;
  thumbprint?: string;
  publisherMatched?: boolean;
  reason: string;
}

export function verifyAuthenticodeSignerIdentity(
  subject: string,
  thumbprint?: string,
  expectedPublisher: string = process.env.ML_POOLOPS_EXPECTED_PUBLISHER || '',
  expectedThumbprint: string = process.env.ML_POOLOPS_EXPECTED_THUMBPRINT || ''
): { ok: boolean; reason: string } {
  const cleanSubject = String(subject || '').trim();
  const cleanThumb = String(thumbprint || '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toUpperCase();
  const pinnedThumb = String(expectedThumbprint || '')
    .replace(/[^a-fA-F0-9]/g, '')
    .toUpperCase();
  const pinnedPublisher = String(expectedPublisher || '').trim();

  if (!cleanSubject) {
    return { ok: false, reason: 'Authenticode certificate subject is empty.' };
  }

  if (pinnedThumb) {
    if (!cleanThumb || cleanThumb !== pinnedThumb) {
      return {
        ok: false,
        reason: `Authenticode signer thumbprint mismatch (got "${cleanThumb || 'missing'}").`,
      };
    }
  }

  if (pinnedPublisher) {
    if (!cleanSubject.toLowerCase().includes(pinnedPublisher.toLowerCase())) {
      return {
        ok: false,
        reason: `Authenticode signer subject "${cleanSubject}" does not match expected publisher "${pinnedPublisher}".`,
      };
    }
    return {
      ok: true,
      reason: `Authenticode signer verified against expected publisher "${pinnedPublisher}".`,
    };
  }

  const lowerSubj = cleanSubject.toLowerCase();
  const matchesDefault = EXPECTED_AUTHENTICODE_PUBLISHER_PATTERNS.some((pattern) =>
    lowerSubj.includes(pattern.toLowerCase())
  );
  if (!matchesDefault) {
    return {
      ok: false,
      reason: `Authenticode signer "${cleanSubject}" does not match approved ML-PoolOps/Mintlayer publisher identity.`,
    };
  }

  return {
    ok: true,
    reason: 'Running binary has a valid publisher-verified Windows Authenticode signature.',
  };
}

export function verifyRunningBinaryAuthenticodeSignature(
  exePath: string = process.execPath,
  isPackagedRuntime: boolean = app?.isPackaged ?? false,
  expectedIdentity?: { publisher?: string; thumbprint?: string }
): AuthenticodeVerificationResult {
  if (!isPackagedRuntime) {
    return {
      verified: false,
      reason: 'Running unpackaged development build — Authenticode auto-update disabled.',
    };
  }
  if (process.platform !== 'win32') {
    return {
      verified: false,
      reason: 'Windows Authenticode verification unavailable on non-Windows platform.',
    };
  }
  if (!exePath || !fs.existsSync(exePath)) {
    return {
      verified: false,
      reason: 'Running executable path not found for Authenticode verification.',
    };
  }
  try {
    const psScript =
      '$sig = Get-AuthenticodeSignature -LiteralPath $env:ML_SIG_TARGET; ' +
      'if ($sig -and $sig.Status -eq "Valid" -and $sig.SignerCertificate -and $sig.SignerCertificate.Subject) { ' +
      'Write-Output ("VALID:" + $sig.SignerCertificate.Thumbprint + "|" + $sig.SignerCertificate.Subject) } ' +
      'else { Write-Output ("INVALID:" + $(if ($sig) { $sig.Status } else { "Missing" })) }';
    const out = execFileSync(
      resolveWindowsSystem32Exe(path.win32.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        encoding: 'utf8',
        timeout: 4_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: buildEmbeddedServerEnv(process.env, { ML_SIG_TARGET: path.resolve(exePath) }),
      }
    ).trim();
    if (out.startsWith('VALID:') && out.length > 6) {
      const payload = out.slice(6).trim();
      const pipeIdx = payload.indexOf('|');
      const thumbprint = pipeIdx >= 0 ? payload.slice(0, pipeIdx).trim() : '';
      const subject = pipeIdx >= 0 ? payload.slice(pipeIdx + 1).trim() : payload;
      const identityCheck = verifyAuthenticodeSignerIdentity(
        subject,
        thumbprint,
        expectedIdentity?.publisher,
        expectedIdentity?.thumbprint
      );
      if (!identityCheck.ok) {
        return {
          verified: false,
          subject,
          thumbprint: thumbprint || undefined,
          publisherMatched: false,
          reason: identityCheck.reason,
        };
      }
      return {
        verified: true,
        subject,
        thumbprint: thumbprint || undefined,
        publisherMatched: true,
        reason: identityCheck.reason,
      };
    }
    return {
      verified: false,
      reason: `Running binary is not Authenticode-signed (${out || 'NotSigned'}).`,
    };
  } catch {
    return {
      verified: false,
      reason: 'Unable to verify Windows Authenticode signature (failing closed).',
    };
  }
}

let autoUpdaterGuardStatus = {
  enabled: false,
  autoInstallPermitted: false,
  verifiedSignature: false,
  feedUrl: null as string | null,
  reason: 'Auto-updater not initialized.',
};

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverProcess: UtilityProcess | null = null;
const exitedServerProcesses = new WeakSet<UtilityProcess>();
let powerBlockerId: number | null = null;
let localPort = 3000;
let localServerUrl = 'http://127.0.0.1:3000';
let activeServerOrigin: string | null = null;
let allowedStaticFallbackPath: string | null = null;
const desktopSessionToken = crypto.randomBytes(32).toString('hex');
let isQuitting = false;
let teardownCompleted = false;
let teardownPromise: Promise<SafeShutdownResult> | null = null;
let lastShutdownResult: SafeShutdownResult | null = null;
let shownTrayBalloon = false;
let serverRestartAttempts = 0;
let serverRestartWindowStart = 0;
let serverRestartInProgress = false;
let currentOperatingMode: 'simulation' | 'mainnet' = 'simulation';
let stakingActiveForPowerGuard = true;
let stakingActiveExplicitlySynced = false;
let lastLoginItemError: string | null = null;
let webRtcHardened = false;
let cspInterceptorAttached = false;
let powerMonitorHooksAttached = false;
let trayModeSyncInterval: ReturnType<typeof setInterval> | null = null;
let hudIdleCheckInterval: ReturnType<typeof setInterval> | null = null;
let idleLockTriggeredForCurrentIdle = false;
const MAX_SERVER_RESTARTS = 3;
const SERVER_RESTART_WINDOW_MS = 5 * 60 * 1000;

const desktopPrefs = {
  minimizeToTrayOnClose: true,
  keepPcAwakeWhileStaking: true,
  autoResumeAfterReboot: true,
};

const hudSecurityState = {
  contentProtectionEnabled: true,
  contentProtectionSupported: process.platform === 'win32' || process.platform === 'darwin',
  idleLockMinutes: 15,
  lockOnWindowsLockScreen: true,
  hudLocked: false,
};

function resolveIsolatedDataRoot(): string {
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.resolve(localAppData, 'ML-PoolOps');
  }
  if (process.platform === 'darwin') {
    return path.resolve(os.homedir(), 'Library', 'Application Support', 'ML-PoolOps');
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.resolve(xdgData, 'ML-PoolOps');
}

function resolveIsolatedUserDataDir(): string {
  return path.resolve(resolveIsolatedDataRoot(), 'user-data');
}

let cachedWinUserSid: string | null = null;
const aclSecuredDirs = new Set<string>();

function hardenWindowsUserDirAcl(dirPath: string): void {
  if (process.platform !== 'win32' || !dirPath) return;
  try {
    const resolved = path.resolve(dirPath);
    const key = resolved.toLowerCase();
    if (aclSecuredDirs.has(key) || !fs.existsSync(resolved)) return;
    if (!cachedWinUserSid) {
      const out = execFileSync(
        resolveWindowsSystem32Exe('whoami.exe'),
        ['/user', '/fo', 'csv', '/nh'],
        {
          encoding: 'utf8',
          timeout: 3000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      const parsedSid = parseWindowsUserSid(out);
      if (parsedSid) {
        cachedWinUserSid = parsedSid;
      }
    }
    if (!cachedWinUserSid) return;
    execFileSync(
      resolveWindowsSystem32Exe('icacls.exe'),
      [
        resolved,
        '/inheritance:r',
        '/grant:r',
        `*${cachedWinUserSid}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
      ],
      { timeout: 4000, windowsHide: true, stdio: 'ignore' }
    );
    aclSecuredDirs.add(key);
  } catch {
    // Non-fatal in restricted environments
  }
}

function ensureIsolatedProfileDirs(): { dataRoot: string; userDataDir: string } {
  const dataRoot = resolveIsolatedDataRoot();
  const userDataDir = resolveIsolatedUserDataDir();
  const rpcDir = path.resolve(userDataDir, 'rpc');
  const binDir = path.resolve(dataRoot, 'bin');
  const updatesDir = path.resolve(dataRoot, 'updates', 'staging');

  for (const dir of [dataRoot, userDataDir, rpcDir, binDir, updatesDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // Non-fatal in restricted environments
    }
  }
  hardenWindowsUserDirAcl(dataRoot);
  hardenWindowsUserDirAcl(userDataDir);
  hardenWindowsUserDirAcl(rpcDir);
  return { dataRoot, userDataDir };
}

function isAsarPath(targetPath: string): boolean {
  if (!targetPath) return false;
  const normalized = path.resolve(targetPath);
  // Match ".../app.asar" or ".../app.asar/..." while allowing ".../app.asar.unpacked/..."
  return /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(normalized);
}

function isExistingRealDirectory(dirPath: string): boolean {
  if (!dirPath || isAsarPath(dirPath)) return false;
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isExistingRealFile(filePath: string): boolean {
  if (!filePath || isAsarPath(filePath)) return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getUnpackedAppDir(appPath: string): string | null {
  if (/(?:^|[\\/])app\.asar$/i.test(appPath)) {
    return appPath.replace(/app\.asar$/i, 'app.asar.unpacked');
  }
  return null;
}

function getSafeTempDir(): string {
  try {
    const electronTemp = app.getPath('temp');
    if (isExistingRealDirectory(electronTemp)) {
      return electronTemp;
    }
  } catch {
    // Fallback to os.tmpdir() below
  }
  return os.tmpdir();
}

function resolveSafeSpawnCwd(
  serverEntry: string,
  distDir: string
): string {
  const execDir = process.execPath ? path.dirname(process.execPath) : '';
  const serverDir = path.dirname(serverEntry);
  const serverParentDir = path.dirname(serverDir);
  const candidates = [
    path.dirname(distDir),
    serverParentDir,
    serverDir,
    process.resourcesPath || '',
    execDir,
    getSafeTempDir(),
    os.tmpdir(),
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (isExistingRealDirectory(resolved)) {
      return resolved;
    }
  }

  return os.tmpdir();
}

export const WINDOWS_APP_USER_MODEL_ID = 'org.mintlayer.poolops';

export function resolveDesktopIconCandidates(
  kind: 'window' | 'tray' | 'notification',
  platform: NodeJS.Platform = process.platform
): string[] {
  if (kind === 'window') {
    return platform === 'win32'
      ? ['build/icon.ico', 'build/icon.png']
      : ['build/icon.png', 'build/icon.ico'];
  }
  if (kind === 'tray') {
    return platform === 'win32'
      ? ['build/icon.ico', 'build/tray-icon.png', 'build/icon.png']
      : ['build/tray-icon.png', 'build/icon.png'];
  }
  return ['build/icon.png', 'build/icon.ico'];
}

export function resolveDesktopIconPath(
  kind: 'window' | 'tray' | 'notification',
  platform: NodeJS.Platform = process.platform
): string {
  const relCandidates = resolveDesktopIconCandidates(kind, platform);
  for (const rel of relCandidates) {
    const resolved = resolveAssetPath(rel);
    try {
      if (fs.existsSync(resolved)) {
        return resolved;
      }
    } catch {
      // Try next icon candidate
    }
  }
  return resolveAssetPath(relCandidates[0]);
}

function loadDesktopNativeIcon(
  kind: 'window' | 'tray' | 'notification'
): { path: string; image: Electron.NativeImage } {
  const relCandidates = resolveDesktopIconCandidates(kind);
  let fallbackPath = resolveAssetPath(relCandidates[0]);
  for (const rel of relCandidates) {
    const resolved = resolveAssetPath(rel);
    try {
      if (!fs.existsSync(resolved)) continue;
      fallbackPath = resolved;
      const fromPath = nativeImage.createFromPath(resolved);
      if (fromPath && !fromPath.isEmpty()) {
        return { path: resolved, image: fromPath };
      }
      if (resolved.toLowerCase().endsWith('.png')) {
        const fromBuf = nativeImage.createFromBuffer(fs.readFileSync(resolved));
        if (fromBuf && !fromBuf.isEmpty()) {
          return { path: resolved, image: fromBuf };
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return { path: fallbackPath, image: nativeImage.createEmpty() };
}

function resolveAssetPath(relativePath: string): string {
  const appPath = app.getAppPath();
  const unpacked = getUnpackedAppDir(appPath);
  const resourcesPath = process.resourcesPath || '';
  const execDir = process.execPath ? path.dirname(process.execPath) : '';
  const parentOfMain = path.resolve(__dirname, '..');

  const candidates = [
    ...(unpacked ? [path.join(unpacked, relativePath)] : []),
    ...(resourcesPath
      ? [
          path.join(resourcesPath, 'app.asar.unpacked', relativePath),
          path.join(resourcesPath, relativePath),
        ]
      : []),
    path.join(appPath, relativePath),
    path.join(parentOfMain, relativePath),
    ...(execDir
      ? [
          path.join(execDir, 'resources', 'app.asar.unpacked', relativePath),
          path.join(execDir, 'resources', relativePath),
          path.join(execDir, relativePath),
        ]
      : []),
  ];

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Continue checking remaining candidate paths
    }
  }
  return path.join(appPath, relativePath);
}

function resolvePreloadPath(): string {
  const appPath = app.getAppPath();
  const unpacked = getUnpackedAppDir(appPath);
  const resourcesPath = process.resourcesPath || '';
  const execDir = process.execPath ? path.dirname(process.execPath) : '';
  const candidateDirs = [
    __dirname,
    ...(unpacked ? [path.join(unpacked, 'dist-electron'), path.join(unpacked, 'electron')] : []),
    ...(resourcesPath
      ? [
          path.join(resourcesPath, 'app.asar.unpacked', 'dist-electron'),
          path.join(resourcesPath, 'dist-electron'),
          path.join(resourcesPath, 'electron'),
        ]
      : []),
    path.join(appPath, 'dist-electron'),
    path.join(__dirname, '..', 'dist-electron'),
    path.join(appPath, 'electron'),
    path.join(__dirname, '..', 'electron'),
    ...(execDir ? [path.join(execDir, 'resources', 'app.asar.unpacked', 'dist-electron')] : []),
  ];
  const fileNames = ['preload.cjs', 'preload.js', 'preload.mjs'];

  const seen = new Set<string>();
  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const fileName of fileNames) {
      const candidate = path.join(dir, fileName);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Continue checking remaining candidate paths
      }
    }
  }
  return path.join(__dirname, 'preload.cjs');
}

export function resolveUnpackedServerPath(
  isPackagedRuntime: boolean = app?.isPackaged ?? false
): string | null {
  const appPath = app.getAppPath();
  const unpacked = getUnpackedAppDir(appPath);
  const resourcesPath = process.resourcesPath || '';
  const execDir = process.execPath ? path.dirname(process.execPath) : '';
  const parentOfMain = path.resolve(__dirname, '..');

  const candidateDirs = [
    ...(unpacked ? [path.join(unpacked, 'dist-server')] : []),
    ...(resourcesPath
      ? [
          path.join(resourcesPath, 'app.asar.unpacked', 'dist-server'),
          path.join(resourcesPath, 'dist-server'),
        ]
      : []),
    ...(execDir
      ? [
          path.join(execDir, 'resources', 'app.asar.unpacked', 'dist-server'),
          path.join(execDir, 'resources', 'dist-server'),
        ]
      : []),
    path.join(appPath, 'dist-server'),
    path.join(parentOfMain, 'dist-server'),
    // Defense-in-depth (L4): NEVER search process.cwd() in packaged builds
    ...(!isPackagedRuntime ? [path.join(process.cwd(), 'dist-server')] : []),
  ];
  const fileNames = ['server.mjs', 'server.js'];

  const seen = new Set<string>();
  const checkedPaths: string[] = [];
  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const fileName of fileNames) {
      const candidate = path.resolve(dir, fileName);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      checkedPaths.push(candidate);
      // Embedded backend launched via utilityProcess.fork() requires an unpacked file on disk (outside app.asar)
      if (isExistingRealFile(candidate)) {
        return candidate;
      }
    }
  }

  console.error(
    '[ML-PoolOps] Unable to locate unpacked embedded server entry on disk. Checked:',
    checkedPaths.join(' | ')
  );
  return null;
}

function probePortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

function bindEphemeralLoopbackPort(): Promise<number | null> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(null));
    srv.once('listening', () => {
      const addr = srv.address();
      const assignedPort =
        addr && typeof addr === 'object' && typeof addr.port === 'number' ? addr.port : null;
      srv.close(() => resolve(assignedPort));
    });
    srv.listen(0, '127.0.0.1');
  });
}

export async function findFreeLoopbackPort(preferred: number): Promise<number> {
  for (let p = preferred; p < preferred + 40; p += 1) {
    if (await probePortOpen(p)) return p;
  }
  const ephemeralPort = await bindEphemeralLoopbackPort();
  if (ephemeralPort !== null && ephemeralPort > 0) {
    return ephemeralPort;
  }
  throw new Error(`Unable to bind any free loopback port starting at ${preferred} or ephemeral port 0.`);
}

async function waitForServerReady(
  url: string,
  timeoutMs = 20_000,
  shouldAbort?: () => boolean
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldAbort?.()) {
      return false;
    }
    try {
      const res = await fetch(`${url}/api/state`, {
        method: 'GET',
        headers: {
          'X-PoolOps-HUD': '1',
          'X-PoolOps-Desktop-Token': desktopSessionToken,
        },
      });
      if (res.ok) {
        try {
          const data = (await res.json()) as { mode?: unknown };
          if (data?.mode === 'mainnet' || data?.mode === 'simulation') {
            currentOperatingMode = data.mode;
          }
        } catch {
          // Non-fatal if body cannot be parsed
        }
        return true;
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function startEmbeddedBackendServer(): Promise<string | null> {
  const { dataRoot, userDataDir } = ensureIsolatedProfileDirs();

  const devUrl = process.env.ELECTRON_DEV_URL;
  if (!app.isPackaged && devUrl && /^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(devUrl)) {
    localServerUrl = devUrl;
    const ready = await waitForServerReady(localServerUrl, 15_000);
    if (ready) {
      activeServerOrigin = new URL(localServerUrl).origin;
      return localServerUrl;
    }
    return null;
  }

  const serverEntry = resolveUnpackedServerPath(app.isPackaged);
  if (!serverEntry || !fs.existsSync(serverEntry)) {
    console.error(
      `[ML-PoolOps] Cannot launch embedded server: server entry not found on disk ("${serverEntry ?? 'null'}"). Falling back to static UI.`
    );
    return null;
  }

  try {
    localPort = await findFreeLoopbackPort(3000);
  } catch (err) {
    console.error('[ML-PoolOps] Unable to allocate free loopback port for embedded server:', err);
    return null;
  }
  localServerUrl = `http://127.0.0.1:${localPort}`;
  const distDir = resolveAssetPath('dist');
  const spawnCwd = resolveSafeSpawnCwd(serverEntry, distDir);
  const execPath = process.execPath;

  // Main desktop HUD always binds strictly to 127.0.0.1 (ignoring ML_DESKTOP_BIND_HOST in packaged builds);
  // the zero-restart Mobile Companion listener dynamically binds its own dedicated /api/poolops/v1-only HTTPS port when enabled.
  const bindHost = resolveDesktopBindHost(app.isPackaged, process.env.ML_DESKTOP_BIND_HOST);

  let spawnFailed = false;
  let bootComplete = false;
  let child: UtilityProcess;

  try {
    // Launch embedded Express + Mintlayer RPC orchestration server via Electron's built-in
    // utilityProcess.fork() (compatible with RunAsNode=false Electron security fuse) using a
    // strictly allowlisted environment (never spreading raw process.env).
    const childEnv = buildEmbeddedServerEnv(process.env, {
      NODE_ENV: 'production',
      PORT: String(localPort),
      ML_DESKTOP_BIND_HOST: bindHost,
      ML_DESKTOP_DIST_DIR: distDir,
      ML_DESKTOP_RUNTIME: 'electron',
      ML_POOLOPS_APP_VERSION: app.getVersion(),
      ML_POOLOPS_PACKAGED: app.isPackaged ? '1' : '0',
      ...(app.isPackaged && execPath ? { ML_POOLOPS_INSTALL_ROOT: path.dirname(execPath) } : {}),
      ML_DESKTOP_SESSION_TOKEN: desktopSessionToken,
      ML_POOLOPS_DATA_ROOT: dataRoot,
      ML_POOLOPS_USER_DATA_DIR: userDataDir,
    });
    child = utilityProcess.fork(serverEntry, [], {
      cwd: spawnCwd,
      env: childEnv,
      stdio: 'pipe',
      serviceName: 'ml-poolops-backend',
    });
  } catch (err) {
    console.error('[ML-PoolOps] Synchronous error forking embedded utilityProcess server:', err, {
      serverEntry,
      spawnCwd,
    });
    serverProcess = null;
    return null;
  }

  serverProcess = child;

  // Drain stdout continuously so the child pipe buffer can never stall the embedded Node event loop
  child.stdout?.resume();

  child.on('error', (type, location, report) => {
    spawnFailed = true;
    console.error('[ML-PoolOps] Embedded utilityProcess fatal error:', {
      type,
      location,
      report: typeof report === 'string' ? report.slice(0, 500) : '',
      serverEntry,
      spawnCwd,
    });
    if (serverProcess === child) {
      serverProcess = null;
    }
  });

  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = String(chunk).trim();
    if (text) {
      console.error('[ML-PoolOps server stderr]', text);
    }
  });

  child.on('exit', (code) => {
    exitedServerProcesses.add(child);
    const unexpectedExit = !isQuitting && !teardownCompleted && code !== 0;
    if (unexpectedExit) {
      spawnFailed = true;
      console.error(
        `[ML-PoolOps] Embedded utilityProcess server exited unexpectedly (code=${code}).`
      );
    }
    if (serverProcess === child) {
      serverProcess = null;
    }
    if (unexpectedExit && bootComplete && !serverRestartInProgress) {
      void scheduleBoundedBackendRestart();
    }
  });

  const ready = await waitForServerReady(
    localServerUrl,
    20_000,
    () => spawnFailed || serverProcess === null
  );
  if (!ready) {
    console.error(
      `[ML-PoolOps] Embedded server did not become ready at ${localServerUrl}. Falling back to static UI.`
    );
    await stopEmbeddedServerProcess(1_000, false);
    return null;
  }
  bootComplete = true;
  activeServerOrigin = new URL(localServerUrl).origin;
  return localServerUrl;
}

function notifyBackendRecoveryFailure(detail?: string): void {
  const message =
    detail ||
    'The local orchestrator server stopped unexpectedly and could not auto-recover. Your wallet data is safe — please restart ML-PoolOps.';
  showFriendlyWindowsNotice('ML-PoolOps Backend Stopped', message);
  try {
    if (typeof dialog?.showMessageBox === 'function') {
      const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const dialogOpts = {
        type: 'error' as const,
        title: 'ML-PoolOps Local Backend Stopped',
        message: 'Local Orchestrator Server Could Not Restart',
        detail: message,
        buttons: ['OK'],
      };
      void (targetWin
        ? dialog.showMessageBox(targetWin, dialogOpts)
        : dialog.showMessageBox(dialogOpts)
      ).catch(() => {});
    }
  } catch {
    // Non-fatal in headless/test contexts
  }
}

async function scheduleBoundedBackendRestart(): Promise<void> {
  if (isQuitting || teardownCompleted || serverRestartInProgress) return;
  const now = Date.now();
  if (now - serverRestartWindowStart > SERVER_RESTART_WINDOW_MS) {
    serverRestartWindowStart = now;
    serverRestartAttempts = 0;
  }
  if (serverRestartAttempts >= MAX_SERVER_RESTARTS) {
    console.error(
      `[ML-PoolOps] Embedded server exceeded max restarts (${MAX_SERVER_RESTARTS} in 5m). Manual restart required.`
    );
    notifyBackendRecoveryFailure();
    return;
  }

  serverRestartInProgress = true;
  serverRestartAttempts += 1;
  const delayMs = 1_000 * serverRestartAttempts;
  console.warn(
    `[ML-PoolOps] Attempting automatic embedded server recovery (${serverRestartAttempts}/${MAX_SERVER_RESTARTS}) in ${delayMs}ms…`
  );
  let shouldRetryAgain = false;
  try {
    await new Promise((r) => setTimeout(r, delayMs));
    if (isQuitting || teardownCompleted) return;
    const restartedUrl = await startEmbeddedBackendServer();
    if (restartedUrl && mainWindow && !mainWindow.isDestroyed()) {
      attachServerTokenInterceptor(restartedUrl);
      void syncDesktopRuntimeStatusToBackend();
      void mainWindow.loadURL(restartedUrl).catch((err) => {
        console.error('[ML-PoolOps] Failed reloading mainWindow after backend recovery:', err);
      });
    } else if (!restartedUrl) {
      console.error(
        `[ML-PoolOps] Embedded server recovery attempt ${serverRestartAttempts}/${MAX_SERVER_RESTARTS} failed to start backend.`
      );
      if (serverRestartAttempts < MAX_SERVER_RESTARTS) {
        shouldRetryAgain = true;
      } else {
        notifyBackendRecoveryFailure(
          `Automatic recovery failed after ${MAX_SERVER_RESTARTS} attempts because the embedded backend could not start. Your wallet data is safe — please restart ML-PoolOps.`
        );
      }
    }
  } finally {
    serverRestartInProgress = false;
  }
  if (shouldRetryAgain && !isQuitting && !teardownCompleted) {
    void scheduleBoundedBackendRestart();
  }
}

function isTrayAvailable(): boolean {
  return tray !== null && !tray.isDestroyed();
}

function readIsOnBatteryPower(): boolean {
  try {
    if (typeof powerMonitor?.isOnBatteryPower === 'function') {
      return Boolean(powerMonitor.isOnBatteryPower());
    }
  } catch {
    // Non-fatal in mock/headless test environments
  }
  return false;
}

function readSystemIdleSeconds(): number {
  try {
    if (typeof powerMonitor?.getSystemIdleTime === 'function') {
      const val = powerMonitor.getSystemIdleTime();
      return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.floor(val) : 0;
    }
  } catch {
    // Non-fatal in mock/headless test environments
  }
  return 0;
}

function resolveHostPowerSource(): HostPowerSource {
  try {
    if (typeof powerMonitor?.isOnBatteryPower === 'function') {
      return powerMonitor.isOnBatteryPower() ? 'battery' : 'ac';
    }
  } catch {
    // Fall through
  }
  return 'unknown';
}

function applyWindowContentProtection(enabled: boolean): {
  ok: boolean;
  enabled: boolean;
  supported: boolean;
} {
  hudSecurityState.contentProtectionEnabled = Boolean(enabled);
  const platformSupported = process.platform === 'win32' || process.platform === 'darwin';
  hudSecurityState.contentProtectionSupported = platformSupported;

  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    typeof mainWindow.setContentProtection === 'function'
  ) {
    try {
      mainWindow.setContentProtection(hudSecurityState.contentProtectionEnabled);
      return {
        ok: true,
        enabled: hudSecurityState.contentProtectionEnabled,
        supported: platformSupported,
      };
    } catch (err) {
      console.warn('[ML-PoolOps] Failed to update window content protection:', err);
      return {
        ok: false,
        enabled: hudSecurityState.contentProtectionEnabled,
        supported: platformSupported,
      };
    }
  }

  return {
    ok: true,
    enabled: hudSecurityState.contentProtectionEnabled,
    supported: platformSupported,
  };
}

function getHudSecuritySnapshot(): HudSecurityRuntimeStatus {
  return {
    contentProtectionEnabled: hudSecurityState.contentProtectionEnabled,
    contentProtectionSupported: hudSecurityState.contentProtectionSupported,
    idleLockMinutes: hudSecurityState.idleLockMinutes,
    lockOnWindowsLockScreen: hudSecurityState.lockOnWindowsLockScreen,
    closeToTrayOnClose: desktopPrefs.minimizeToTrayOnClose,
    hudLocked: hudSecurityState.hudLocked,
    systemIdleSeconds: readSystemIdleSeconds(),
    webRtcPolicyApplied: webRtcHardened,
  };
}

function pushHudLockRequested(
  reason: 'idle_timeout' | 'windows_lock_screen' | 'manual',
  idleSeconds?: number
): void {
  hudSecurityState.hudLocked = true;
  void wipeSensitiveClipboardNow(true);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('ml-desktop:hud-lock-requested', {
        reason,
        ...(typeof idleSeconds === 'number' ? { idleSeconds } : {}),
      });
    } catch {
      // Non-fatal if renderer is not ready
    }
  }
}

function applyWebRtcHardening(contents: WebContents): boolean {
  try {
    if (typeof contents.setWebRTCIPHandlingPolicy === 'function') {
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      const applied =
        typeof contents.getWebRTCIPHandlingPolicy === 'function'
          ? contents.getWebRTCIPHandlingPolicy()
          : 'disable_non_proxied_udp';
      webRtcHardened = applied === 'disable_non_proxied_udp';
      return webRtcHardened;
    }
  } catch (err) {
    console.warn('[ML-PoolOps] Unable to apply WebRTC IP handling policy:', err);
  }
  webRtcHardened = false;
  return false;
}

async function emitDesktopPowerEvent(
  eventType: DesktopPowerEventType,
  timeoutMs = 3_000
): Promise<void> {
  const onBattery =
    eventType === 'on-battery'
      ? true
      : eventType === 'on-ac'
        ? false
        : readIsOnBatteryPower();
  const payload: DesktopPowerEventPayload = {
    event: eventType,
    timestampIso: new Date().toISOString(),
    onBattery,
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('ml-desktop:power-event', payload);
    } catch {
      // Non-fatal if renderer is tearing down
    }
  }

  if (activeServerOrigin) {
    await postLocalApi(
      '/api/desktop/power-event',
      payload as unknown as Record<string, unknown>,
      timeoutMs
    );
  }
}

function initializePowerMonitorHooks(): void {
  if (powerMonitorHooksAttached || !powerMonitor || typeof powerMonitor.on !== 'function') {
    return;
  }
  powerMonitorHooksAttached = true;

  powerMonitor.on('on-battery', () => {
    rebuildTrayMenu();
    void emitDesktopPowerEvent('on-battery', 3_000);
  });

  powerMonitor.on('on-ac', () => {
    rebuildTrayMenu();
    void emitDesktopPowerEvent('on-ac', 3_000);
  });

  powerMonitor.on('suspend', () => {
    void wipeSensitiveClipboardNow(false);
    void emitDesktopPowerEvent('suspend', 3_000);
  });

  powerMonitor.on('resume', () => {
    void emitDesktopPowerEvent('resume', 3_000);
  });

  powerMonitor.on('lock-screen', () => {
    if (hudSecurityState.lockOnWindowsLockScreen) {
      pushHudLockRequested('windows_lock_screen', readSystemIdleSeconds());
    } else {
      void wipeSensitiveClipboardNow(false);
    }
    void emitDesktopPowerEvent('lock-screen', 2_500);
  });

  powerMonitor.on('unlock-screen', () => {
    void emitDesktopPowerEvent('unlock-screen', 2_500);
  });

  powerMonitor.on(
    'shutdown',
    ((ev?: { preventDefault?: () => void }) => {
      const canDelayShutdown = typeof ev?.preventDefault === 'function';
      if (canDelayShutdown) {
        ev.preventDefault!();
      }
      void (async () => {
        try {
          await wipeSensitiveClipboardNow(true);
          await emitDesktopPowerEvent('shutdown', 12_000);
        } finally {
          if (canDelayShutdown) {
            isQuitting = true;
            await runGracefulTeardown('hud_only');
            app.quit();
          }
        }
      })();
    }) as () => void
  );
}

function startHudIdleGuard(): void {
  if (hudIdleCheckInterval !== null) return;
  hudIdleCheckInterval = setInterval(() => {
    const minutes = hudSecurityState.idleLockMinutes;
    if (minutes <= 0) {
      idleLockTriggeredForCurrentIdle = false;
      return;
    }
    const idleSeconds = readSystemIdleSeconds();
    if (shouldTriggerIdleHudLock(idleSeconds, minutes, idleLockTriggeredForCurrentIdle)) {
      idleLockTriggeredForCurrentIdle = true;
      pushHudLockRequested('idle_timeout', idleSeconds);
    } else if (idleSeconds < Math.min(30, minutes * 60)) {
      idleLockTriggeredForCurrentIdle = false;
    }
  }, 15_000);
  hudIdleCheckInterval.unref();
}

async function syncOperatingModeFromBackend(timeoutMs = 1_500): Promise<'simulation' | 'mainnet'> {
  if (!activeServerOrigin) return currentOperatingMode;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${localServerUrl}/api/state`, {
      method: 'GET',
      headers: {
        'X-PoolOps-HUD': '1',
        'X-PoolOps-Desktop-Token': desktopSessionToken,
      },
      signal: controller.signal,
    });
    if (res.ok) {
      const data = (await res.json()) as {
        mode?: unknown;
        liveDaemonWallet?: { stakingStatus?: unknown };
        pools?: Array<{ state?: unknown }>;
      };
      let needsTrayRebuild = false;
      if (data?.mode === 'mainnet' || data?.mode === 'simulation') {
        if (currentOperatingMode !== data.mode) {
          currentOperatingMode = data.mode;
          needsTrayRebuild = true;
        }
      }
      if (!stakingActiveExplicitlySynced) {
        const derivedStaking =
          currentOperatingMode === 'mainnet'
            ? data?.liveDaemonWallet?.stakingStatus === 'staking'
            : Array.isArray(data?.pools)
              ? data.pools.some((p) => p?.state === 'STAKING_ACTIVE')
              : stakingActiveForPowerGuard;
        if (derivedStaking !== stakingActiveForPowerGuard) {
          stakingActiveForPowerGuard = derivedStaking;
          applyNativePowerGuard(
            evaluateShouldBlockSleep(
              desktopPrefs.keepPcAwakeWhileStaking,
              stakingActiveForPowerGuard
            )
          );
          void syncDesktopRuntimeStatusToBackend();
          needsTrayRebuild = true;
        }
      }
      if (needsTrayRebuild) {
        rebuildTrayMenu();
      }
    }
  } catch {
    // Keep last known operating mode
  } finally {
    clearTimeout(timer);
  }
  return currentOperatingMode;
}

async function postLocalApiJson<T>(
  endpoint: string,
  body?: Record<string, unknown>,
  timeoutMs = 2_500
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${localServerUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-PoolOps-HUD': '1',
        'X-PoolOps-Desktop-Token': desktopSessionToken,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    let data: T | null = null;
    try {
      data = (await res.json()) as T;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

async function postLocalApi(
  endpoint: string,
  body?: Record<string, unknown>,
  timeoutMs = 2_500
): Promise<void> {
  await postLocalApiJson<unknown>(endpoint, body, timeoutMs);
}

async function syncDesktopRuntimeStatusToBackend(timeoutMs = 2_500): Promise<void> {
  if (!activeServerOrigin) return;
  const snap = getDesktopStatusSnapshot();
  await postLocalApi(
    '/api/desktop/runtime-status',
    {
      powerBlockerActive: snap.powerBlockerActive,
      openAtLogin: snap.openAtLogin,
      trayActive: snap.trayActive,
      webRtcHardened: snap.webRtcHardened,
    },
    timeoutMs
  );
}

function applyNativePowerGuard(enabled: boolean): void {
  if (enabled) {
    if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    }
  } else if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId);
    powerBlockerId = null;
  }
}

function hydrateDesktopPrefsFromUserProfile(): void {
  try {
    const profilePath = path.join(resolveIsolatedUserDataDir(), 'user-profile.json');
    if (!fs.existsSync(profilePath)) return;
    const raw = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as {
      watchdogConfig?: {
        minimizeToTrayOnClose?: unknown;
        keepPcAwakeWhileStaking?: unknown;
        autoResumeAfterReboot?: unknown;
      };
      hudSecurity?: {
        contentProtectionEnabled?: unknown;
        idleLockMinutes?: unknown;
        lockOnWindowsLockScreen?: unknown;
        closeToTrayOnClose?: unknown;
      };
    };
    const wc = raw?.watchdogConfig;
    if (wc && typeof wc === 'object') {
      if (typeof wc.minimizeToTrayOnClose === 'boolean') {
        desktopPrefs.minimizeToTrayOnClose = wc.minimizeToTrayOnClose;
      }
      if (typeof wc.keepPcAwakeWhileStaking === 'boolean') {
        desktopPrefs.keepPcAwakeWhileStaking = wc.keepPcAwakeWhileStaking;
      }
      if (typeof wc.autoResumeAfterReboot === 'boolean') {
        desktopPrefs.autoResumeAfterReboot = wc.autoResumeAfterReboot;
      }
    }
    const hs = raw?.hudSecurity;
    if (hs && typeof hs === 'object') {
      if (typeof hs.contentProtectionEnabled === 'boolean') {
        hudSecurityState.contentProtectionEnabled = hs.contentProtectionEnabled;
      }
      if (typeof hs.idleLockMinutes === 'number') {
        hudSecurityState.idleLockMinutes = sanitizeIdleLockMinutes(hs.idleLockMinutes);
      }
      if (typeof hs.lockOnWindowsLockScreen === 'boolean') {
        hudSecurityState.lockOnWindowsLockScreen = hs.lockOnWindowsLockScreen;
      }
      if (typeof hs.closeToTrayOnClose === 'boolean') {
        desktopPrefs.minimizeToTrayOnClose = hs.closeToTrayOnClose;
      }
    }
  } catch {
    // Non-fatal: keep safe defaults
  }
}

function applyWindowsLoginItem(enabled: boolean): void {
  if (!app.isPackaged) {
    lastLoginItemError = null;
    return;
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        args: ['--minimized'],
      });
      lastLoginItemError = null;
    } catch (err) {
      lastLoginItemError = err instanceof Error ? err.message : String(err);
      console.error('[ML-PoolOps] Failed to update Windows login item settings:', lastLoginItemError);
    }
  }
}

function getDesktopStatusSnapshot() {
  let openAtLogin = false;
  let loginItemError: string | null = lastLoginItemError;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      // M7: Windows requires passing the exact same `args` used in setLoginItemSettings
      // so `openAtLogin` accurately reflects the HKCU Run registry entry.
      const settings = app.getLoginItemSettings({ args: ['--minimized'] });
      openAtLogin = Boolean(settings?.openAtLogin);
    } catch (err) {
      openAtLogin = false;
      loginItemError = loginItemError || (err instanceof Error ? err.message : String(err));
    }
  }

  const onBattery = readIsOnBatteryPower();
  const powerBlockerActive =
    powerBlockerId !== null &&
    typeof powerSaveBlocker?.isStarted === 'function' &&
    powerSaveBlocker.isStarted(powerBlockerId);

  return {
    isElectron: true as const,
    platform: process.platform,
    appVersion: app.getVersion(),
    trayActive: isTrayAvailable(),
    powerBlockerActive,
    openAtLogin,
    loginItemError,
    minimizeToTrayOnClose: desktopPrefs.minimizeToTrayOnClose,
    localServerUrl,
    userDataDir: resolveIsolatedUserDataDir(),
    installerTarget: 'Windows 11 x64 NSIS (.exe) + Start Menu, Desktop & System Tray',
    autoUpdateStatus: { ...autoUpdaterGuardStatus },
    webRtcHardened,
    powerSource: resolveHostPowerSource(),
    onBattery,
    hudSecurity: getHudSecuritySnapshot(),
  };
}

function showMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function rebuildTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;

  const powerBlockerActive =
    powerBlockerId !== null &&
    typeof powerSaveBlocker?.isStarted === 'function' &&
    powerSaveBlocker.isStarted(powerBlockerId);
  const headerLabel = buildTrayStatusHeaderLabel({
    appVersion: app.getVersion(),
    mode: currentOperatingMode,
    backendOnline: activeServerOrigin !== null,
    stakingActive: stakingActiveForPowerGuard,
    powerBlockerActive,
    onBattery: readIsOnBatteryPower(),
  });

  const menu = Menu.buildFromTemplate([
    {
      label: headerLabel,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Open ML-PoolOps HUD',
      click: () => showMainWindow(),
    },
    {
      label: 'Minimize to System Tray',
      click: () => mainWindow?.hide(),
    },
    { type: 'separator' },
    {
      label: 'Minimize to Tray When Closing Window (X)',
      type: 'checkbox',
      checked: desktopPrefs.minimizeToTrayOnClose,
      click: (item) => {
        desktopPrefs.minimizeToTrayOnClose = item.checked;
        rebuildTrayMenu();
        void postLocalApi('/api/watchdog/config', {
          minimizeToTrayOnClose: item.checked,
        });
        void syncDesktopRuntimeStatusToBackend();
      },
    },
    {
      label: 'Keep Windows 11 Awake While Staking',
      type: 'checkbox',
      checked: desktopPrefs.keepPcAwakeWhileStaking,
      click: (item) => {
        desktopPrefs.keepPcAwakeWhileStaking = item.checked;
        applyNativePowerGuard(
          evaluateShouldBlockSleep(item.checked, stakingActiveForPowerGuard)
        );
        rebuildTrayMenu();
        void postLocalApi('/api/watchdog/config', {
          keepPcAwakeWhileStaking: item.checked,
        });
        void syncDesktopRuntimeStatusToBackend();
      },
    },
    { type: 'separator' },
    {
      label: 'Check Official Releases Now',
      click: () => {
        void postLocalApi('/api/updates/check-and-apply');
        showMainWindow();
      },
    },
    (() => {
      const restartMeta = buildTrayRestartMenuConfig(currentOperatingMode);
      return {
        label: restartMeta.label,
        enabled: restartMeta.enabled,
        click: () => {
          void (async () => {
            const liveMode = await syncOperatingModeFromBackend();
            if (liveMode === 'mainnet') {
              showFriendlyWindowsNotice(
                'Graceful Restart Disabled in Live Mainnet',
                'Simulated graceful restart is disabled while Live Mainnet mode is active. Use Safe Shutdown or manage live Mintlayer daemons directly.'
              );
              return;
            }
            await postLocalApi('/api/startup/graceful-restart');
            showMainWindow();
          })();
        },
      };
    })(),
    {
      label: 'Open Isolated User Data Folder (%LOCALAPPDATA%)',
      click: () => {
        const dir = resolveIsolatedUserDataDir();
        void shell.openPath(dir);
      },
    },
    { type: 'separator' },
    {
      label: 'Quit HUD (Daemons Keep Staking)',
      click: () => {
        void performSafeQuit('hud_only');
      },
    },
    {
      label: 'Stop Staking & Daemons + Quit',
      click: () => {
        void performSafeQuit('stop_staking_and_daemons');
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function createSystemTray(): void {
  const loaded = loadDesktopNativeIcon('tray');
  const trayIconArg: string | Electron.NativeImage =
    process.platform === 'win32' &&
    loaded.path.toLowerCase().endsWith('.ico') &&
    !loaded.path.toLowerCase().includes('.asar' + path.sep) &&
    !loaded.image.isEmpty()
      ? loaded.path
      : !loaded.image.isEmpty()
        ? process.platform === 'win32'
          ? loaded.image
          : loaded.image.resize({ width: 16, height: 16 })
        : nativeImage.createEmpty();

  try {
    tray = new Tray(trayIconArg);
    tray.setToolTip('ML-PoolOps — Mintlayer Autonomous Pool Orchestrator');
    tray.on('double-click', () => showMainWindow());
    tray.on('click', () => showMainWindow());
    tray.on('right-click', () => {
      void syncOperatingModeFromBackend();
    });
    rebuildTrayMenu();
    if (trayModeSyncInterval === null) {
      trayModeSyncInterval = setInterval(() => {
        void syncOperatingModeFromBackend();
      }, 15_000);
      trayModeSyncInterval.unref();
    }
  } catch (err) {
    console.error('[ML-PoolOps] Unable to initialize Windows system tray icon:', err);
    tray = null;
  }
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    return ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

let activeSensitiveClipSha256: string | null = null;
let sensitiveClipTimer: ReturnType<typeof setTimeout> | null = null;

function sha256HexDigest(val: string): string {
  return crypto.createHash('sha256').update(val, 'utf8').digest('hex');
}

async function wipeSensitiveClipboardNow(unconditional = false): Promise<void> {
  if (sensitiveClipTimer !== null) {
    clearTimeout(sensitiveClipTimer);
    sensitiveClipTimer = null;
  }
  try {
    if (unconditional) {
      clipboard.clear();
      activeSensitiveClipSha256 = null;
      return;
    }
    if (!activeSensitiveClipSha256) return;
    const current = await clipboard.readText();
    if (typeof current === 'string' && sha256HexDigest(current) === activeSensitiveClipSha256) {
      clipboard.clear();
    }
  } catch {
    if (unconditional) {
      try {
        clipboard.clear();
      } catch {
        // Non-fatal
      }
    }
  } finally {
    activeSensitiveClipSha256 = null;
  }
}

export interface HardenedClipboardWriteResult {
  ok: boolean;
  readBackSha256: string;
  fallbackBlocked?: boolean;
  error?: string;
}

export interface ClipboardWriteDependencies {
  platform?: NodeJS.Platform;
  writeItems?: (items: ClipboardItem[]) => Promise<void> | void;
  writeText?: (text: string) => Promise<void> | void;
  readText?: () => Promise<string> | string;
  clear?: () => void;
  createClipboardItem?: (data: Record<string, Blob>) => ClipboardItem;
}

export async function writeClipboardHardened(
  text: string,
  sensitive: boolean,
  ttlMs = 30_000,
  deps?: ClipboardWriteDependencies
): Promise<HardenedClipboardWriteResult> {
  const expectedSha = sha256HexDigest(text);
  const effectivePlatform = deps?.platform ?? process.platform;
  const writeItems = deps?.writeItems ?? ((items: ClipboardItem[]) => clipboard.write(items));
  const writeText = deps?.writeText ?? ((val: string) => clipboard.writeText(val));
  const readText = deps?.readText ?? (() => clipboard.readText());
  const clearClip = deps?.clear ?? (() => clipboard.clear());
  const createItem =
    deps?.createClipboardItem ?? ((data: Record<string, Blob>) => new ClipboardItem(data));
  const isSensitivePayload = sensitive || detectSecretClipboardPayload(text).isSecret;

  try {
    if (isSensitivePayload && effectivePlatform === 'win32') {
      try {
        const zeroDword = new Blob([new Uint8Array([0, 0, 0, 0])]);
        await writeItems([
          createItem({
            'text/plain': new Blob([text], { type: 'text/plain' }),
            'electron application/osclipboard;format="ExcludeClipboardContentFromMonitorProcessing"':
              zeroDword,
            'electron application/osclipboard;format="CanIncludeInClipboardHistory"': zeroDword,
            'electron application/osclipboard;format="CanUploadToCloudClipboard"': zeroDword,
          }),
        ]);
      } catch (err) {
        // M17: NEVER fall back to plain clipboard.writeText() for sensitive payloads on Windows
        // because plain writes leak into Windows Clipboard History (Win+V) and Cloud Sync.
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(
          '[ML-PoolOps] Blocked plaintext clipboard fallback for sensitive payload to prevent Windows Clipboard History / Cloud Sync leak:',
          detail
        );
        return {
          ok: false,
          readBackSha256: '',
          fallbackBlocked: true,
          error:
            'Hardened Windows clipboard write failed; plaintext fallback was blocked to protect secrets from Windows Clipboard History and Cloud Sync.',
        };
      }
    } else {
      await writeText(text);
    }

    // Anti-clipper read-back verification: ensure clipboard malware did not swap the written text
    const readBack = await readText();
    const actualSha = sha256HexDigest(typeof readBack === 'string' ? readBack : '');
    if (actualSha !== expectedSha) {
      clearClip();
      activeSensitiveClipSha256 = null;
      return {
        ok: false,
        readBackSha256: '',
        error: 'Clipboard read-back verification failed (possible clipboard tampering detected).',
      };
    }

    if (isSensitivePayload) {
      activeSensitiveClipSha256 = actualSha;
      if (sensitiveClipTimer !== null) {
        clearTimeout(sensitiveClipTimer);
      }
      const boundedTtl = sanitizeClipboardTtlMs(ttlMs);
      sensitiveClipTimer = setTimeout(() => {
        void wipeSensitiveClipboardNow(false);
      }, boundedTtl);
      sensitiveClipTimer.unref();
    }

    return { ok: true, readBackSha256: actualSha };
  } catch (err) {
    return {
      ok: false,
      readBackSha256: '',
      error: err instanceof Error ? err.message : 'Failed to write clipboard.',
    };
  }
}

function attachNativeContextMenu(contents: WebContents): void {
  contents.on('context-menu', async (_event, params: ContextMenuParams) => {
    if (contents.isDestroyed()) return;
    let clipText = '';
    try {
      const raw = await clipboard.readText();
      clipText = typeof raw === 'string' ? raw : '';
    } catch {
      clipText = '';
    }
    if (contents.isDestroyed()) return;

    const hasClipboardText = clipText.length > 0;
    const isPasswordField = params.formControlType === 'input-password';
    const secretCheck = hasClipboardText
      ? detectSecretClipboardPayload(clipText)
      : { isSecret: false };

    const pasteItem: MenuItemConstructorOptions =
      !isPasswordField && secretCheck.isSecret
        ? {
            label: 'Paste Blocked (Recovery Phrase / Private Key)',
            enabled: false,
          }
        : {
            label: 'Paste',
            accelerator: 'CmdOrCtrl+V',
            enabled: params.editFlags.canPaste || hasClipboardText,
            click: () => {
              void (async () => {
                if (contents.isDestroyed()) return;
                if (!isPasswordField) {
                  try {
                    const latest = await clipboard.readText();
                    if (detectSecretClipboardPayload(typeof latest === 'string' ? latest : '').isSecret) {
                      return;
                    }
                  } catch {
                    return;
                  }
                }
                if (!contents.isDestroyed()) {
                  contents.paste();
                }
              })();
            },
          };

    const template: MenuItemConstructorOptions[] = params.isEditable
      ? [
          {
            label: 'Undo',
            accelerator: 'CmdOrCtrl+Z',
            enabled: params.editFlags.canUndo,
            click: () => contents.undo(),
          },
          {
            label: 'Redo',
            accelerator: 'CmdOrCtrl+Y',
            enabled: params.editFlags.canRedo,
            click: () => contents.redo(),
          },
          { type: 'separator' },
          {
            label: 'Cut',
            accelerator: 'CmdOrCtrl+X',
            enabled: !isPasswordField && params.editFlags.canCut,
            click: () => contents.cut(),
          },
          {
            label: 'Copy',
            accelerator: 'CmdOrCtrl+C',
            enabled: !isPasswordField && params.editFlags.canCopy,
            click: () => contents.copy(),
          },
          pasteItem,
          { type: 'separator' },
          {
            label: 'Select All',
            accelerator: 'CmdOrCtrl+A',
            enabled: params.editFlags.canSelectAll,
            click: () => contents.selectAll(),
          },
        ]
      : [
          {
            label: 'Copy',
            accelerator: 'CmdOrCtrl+C',
            enabled:
              Boolean(params.selectionText && params.selectionText.length > 0) ||
              params.editFlags.canCopy,
            click: () => {
              if (params.editFlags.canCopy) {
                contents.copy();
              } else if (params.selectionText) {
                void writeClipboardHardened(params.selectionText, false).catch(() => {});
              }
            },
          },
          ...(params.linkURL
            ? [
                {
                  label: 'Copy Link Address',
                  click: () => {
                    void writeClipboardHardened(params.linkURL, false).catch(() => {});
                  },
                } as MenuItemConstructorOptions,
              ]
            : []),
          { type: 'separator' },
          {
            label: 'Select All',
            accelerator: 'CmdOrCtrl+A',
            enabled: params.editFlags.canSelectAll,
            click: () => contents.selectAll(),
          },
        ];

    const win = BrowserWindow.fromWebContents(contents);
    const menu = Menu.buildFromTemplate(template);
    menu.popup(win ? { window: win } : undefined);
  });
}

function attachServerTokenInterceptor(serverUrl: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(serverUrl)) return;
  const allowedOrigin = new URL(serverUrl).origin;
  activeServerOrigin = allowedOrigin;

  mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: [`${allowedOrigin}/*`] },
    (details, callback) => {
      try {
        const targetOrigin = new URL(details.url).origin;
        const fromMainWindow =
          mainWindow !== null &&
          !mainWindow.isDestroyed() &&
          details.webContentsId === mainWindow.webContents.id;

        const rawInitiator =
          typeof details.initiatorOrigin === 'string'
            ? details.initiatorOrigin.trim()
            : '';
        const initiatorAllowed =
          rawInitiator !== ''
            ? rawInitiator === allowedOrigin
            : details.resourceType === 'mainFrame' &&
              (() => {
                const currentUrl = mainWindow?.webContents.getURL() || '';
                if (!currentUrl) return true;
                try {
                  return new URL(currentUrl).origin === allowedOrigin;
                } catch {
                  return false;
                }
              })();

        if (fromMainWindow && targetOrigin === allowedOrigin && initiatorAllowed) {
          details.requestHeaders['X-PoolOps-Desktop-Token'] = desktopSessionToken;
          details.requestHeaders['X-PoolOps-HUD'] = '1';
        }
      } catch {
        // Do not attach auth headers if URL parsing fails
      }
      callback({ requestHeaders: details.requestHeaders });
    }
  );
}

function isAllowedStaticFallbackUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'file:' || !allowedStaticFallbackPath) return false;
  try {
    const requestedFile = path.resolve(fileURLToPath(parsed));
    const expectedFile = path.resolve(allowedStaticFallbackPath);
    return process.platform === 'win32'
      ? requestedFile.toLowerCase() === expectedFile.toLowerCase()
      : requestedFile === expectedFile;
  } catch {
    return false;
  }
}

function isAllowedAppUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (activeServerOrigin !== null) {
      return parsed.origin === activeServerOrigin;
    }
    return isAllowedStaticFallbackUrl(parsed);
  } catch {
    return false;
  }
}

function isAuthorizedIpcSender(event: IpcMainInvokeEvent): boolean {
  const mainWebContents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  return validateIpcSenderIdentity({
    hasMainWindow: mainWindow !== null,
    isMainWindowDestroyed: mainWindow ? mainWindow.isDestroyed() : true,
    senderMatchesMainWebContents: Boolean(mainWebContents && event.sender === mainWebContents),
    hasSenderFrame: Boolean(event.senderFrame),
    senderFrameMatchesMainFrame: Boolean(
      mainWebContents && event.senderFrame && event.senderFrame === mainWebContents.mainFrame
    ),
    frameUrl: event.senderFrame?.url || '',
    isAllowedUrl: isAllowedAppUrl,
  });
}

function attachStrictCspHeaders(): void {
  if (cspInterceptorAttached) return;
  cspInterceptorAttached = true;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: applyStrictCspToResponseHeaders(
        details.responseHeaders,
        activeServerOrigin
      ),
    });
  });
}

function createMainWindow(serverUrl: string | null): void {
  const loadedWindowIcon = loadDesktopNativeIcon('window');
  const windowIconOpt: string | Electron.NativeImage =
    process.platform === 'win32' &&
    loadedWindowIcon.path.toLowerCase().endsWith('.ico') &&
    !loadedWindowIcon.path.toLowerCase().includes('.asar' + path.sep) &&
    !loadedWindowIcon.image.isEmpty()
      ? loadedWindowIcon.path
      : !loadedWindowIcon.image.isEmpty()
        ? loadedWindowIcon.image
        : loadedWindowIcon.path;
  const preloadPath = resolvePreloadPath();
  allowedStaticFallbackPath = path.resolve(resolveAssetPath(path.join('dist', 'index.html')));

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    title: 'ML-PoolOps — Mintlayer Autonomous Pool & Delegator Orchestrator',
    backgroundColor: '#090d16',
    icon: windowIconOpt,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  if (!loadedWindowIcon.image.isEmpty()) {
    try {
      mainWindow.setIcon(windowIconOpt);
    } catch {
      // Initial BrowserWindow icon option remains active
    }
  }

  mainWindow.setMenuBarVisibility(false);

  // Anti-screen-capture protection (default ON; toggleable via HUD Security IPC)
  applyWindowContentProtection(hudSecurityState.contentProtectionEnabled);

  // WebRTC IP leak hardening: disable non-proxied UDP candidates
  applyWebRtcHardening(mainWindow.webContents);

  // Enforce strict origin-scoped CSP across exact activeServerOrigin or static file:// fallback
  attachStrictCspHeaders();

  // Deny unexpected browser hardware/device/origin permissions in Electron renderer
  // Keep browser 'clipboard-read', 'media', 'display-capture', and 'geolocation' strictly denied.
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return permission === 'clipboard-sanitized-write';
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'clipboard-sanitized-write');
  });

  // Disallow arbitrary <webview> tags inside the HUD
  mainWindow.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  // Transparently attach per-boot ephemeral desktop auth token ONLY to our verified 127.0.0.1 origin
  if (serverUrl && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(serverUrl)) {
    attachServerTokenInterceptor(serverUrl);
  } else {
    activeServerOrigin = null;
  }

  // Strict navigation lockdown: exact origin comparison (no string-prefix or arbitrary file:// bypass)
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedAppUrl(targetUrl)) {
      event.preventDefault();
      if (isAllowedExternalUrl(targetUrl)) {
        void shell.openExternal(targetUrl);
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    // M11: Only honor --minimized when the system tray actually initialized so the single-instance app can never be stranded invisible
    const startMinimized = process.argv.includes('--minimized') && isTrayAvailable();
    if (!startMinimized) {
      mainWindow?.show();
    }
  });

  // Close button minimizes to Windows 11 System Tray only when tray is active (M11)
  mainWindow.on('close', (event) => {
    if (!isQuitting && desktopPrefs.minimizeToTrayOnClose && isTrayAvailable()) {
      event.preventDefault();
      mainWindow?.hide();
      if (!shownTrayBalloon && tray && process.platform === 'win32') {
        shownTrayBalloon = true;
        tray.displayBalloon({
          iconType: 'info',
          title: 'ML-PoolOps is Running in the System Tray',
          content:
            'Your Mintlayer node and staking pools remain active in the background. Right-click the tray icon to Quit safely.',
        });
      }
    }
  });

  mainWindow.on('minimize', () => {
    void wipeSensitiveClipboardNow(false);
  });

  mainWindow.on('hide', () => {
    void wipeSensitiveClipboardNow(false);
  });

  // Windows shutdown / restart / log-off notification (win32 equivalent of powerMonitor 'shutdown')
  if (process.platform === 'win32') {
    mainWindow.on('session-end', () => {
      void (async () => {
        await wipeSensitiveClipboardNow(true);
        await emitDesktopPowerEvent('shutdown', 12_000);
      })();
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const loadFallbackStaticIndex = () => {
    activeServerOrigin = null;
    const distIndex = allowedStaticFallbackPath || path.resolve(resolveAssetPath(path.join('dist', 'index.html')));
    allowedStaticFallbackPath = distIndex;
    if (fs.existsSync(distIndex)) {
      void mainWindow?.loadFile(distIndex).catch((err) => {
        console.error('[ML-PoolOps] Failed to load fallback dist/index.html:', err);
      });
    } else {
      console.error(`[ML-PoolOps] Fallback UI entry not found at "${distIndex}".`);
    }
  };

  if (serverUrl) {
    void mainWindow.loadURL(serverUrl).catch((err) => {
      console.error(`[ML-PoolOps] Failed to load embedded server URL "${serverUrl}":`, err);
      loadFallbackStaticIndex();
    });
  } else {
    loadFallbackStaticIndex();
  }
}

function forceTerminateProcessTree(proc: UtilityProcess): void {
  const pid = proc.pid;
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      execFileSync(resolveWindowsSystem32Exe('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
        timeout: 2_500,
        windowsHide: true,
        stdio: 'ignore',
      });
      return;
    } catch {
      // Fall back to UtilityProcess.kill() below
    }
  }
  try {
    if (!exitedServerProcesses.has(proc)) {
      proc.kill();
    }
  } catch {
    // Ignore if process already exited
  }
}

async function stopEmbeddedServerProcess(
  timeoutMs = 2_500,
  waitGracefullyBeforeKill = true
): Promise<void> {
  const proc = serverProcess;
  serverProcess = null;
  if (!proc || exitedServerProcesses.has(proc)) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceKillTimer);
      resolve();
    };

    const forceKillTimer = setTimeout(() => {
      if (!exitedServerProcesses.has(proc)) {
        forceTerminateProcessTree(proc);
      }
      finish();
    }, timeoutMs);

    proc.once('exit', finish);
    proc.once('error', finish);

    if (!waitGracefullyBeforeKill) {
      forceTerminateProcessTree(proc);
    } else if (process.platform !== 'win32') {
      try {
        proc.kill();
      } catch {
        finish();
      }
    }
  });
}

function normalizeShutdownMode(raw: unknown): ShutdownMode {
  if (raw === 'stop_staking_and_daemons') return 'stop_staking_and_daemons';
  if (
    raw &&
    typeof raw === 'object' &&
    (raw as { mode?: unknown }).mode === 'stop_staking_and_daemons'
  ) {
    return 'stop_staking_and_daemons';
  }
  return 'hud_only';
}

function buildFallbackShutdownResult(mode: ShutdownMode, reason: string): SafeShutdownResult {
  const nowIso = new Date().toISOString();
  return {
    ok: mode === 'hud_only',
    mode,
    daemonsActuallyStopped: false,
    stakingStoppedViaRpc: false,
    nodeShutdownViaRpc: false,
    walletStoppedFirstAt: null,
    nodeStoppedSecondAt: null,
    verifiedCleanFlush: false,
    shutdownAt: nowIso,
    timersDisposed: true,
    summary: reason,
    warnings: [reason],
  };
}

async function runGracefulTeardown(mode: ShutdownMode = 'hud_only'): Promise<SafeShutdownResult> {
  if (teardownCompleted) {
    return (
      lastShutdownResult ||
      buildFallbackShutdownResult(mode, 'Teardown already completed.')
    );
  }
  if (teardownPromise) {
    return await teardownPromise;
  }

  teardownPromise = (async (): Promise<SafeShutdownResult> => {
    let shutdownResult: SafeShutdownResult = buildFallbackShutdownResult(
      mode,
      mode === 'stop_staking_and_daemons'
        ? 'Embedded backend did not confirm daemon shutdown.'
        : 'HUD closed; Mintlayer daemons were left running.'
    );
    try {
      await wipeSensitiveClipboardNow(false);
      // Clear pending boot-guard flag on intentional clean quit so quick restarts don't trigger false crash-loop notices
      const bootState = readBootGuardState();
      writeBootGuardState({
        ...bootState,
        consecutiveFailedBoots: 0,
        pendingHealthCheck: false,
        lastUpdatedAt: new Date().toISOString(),
      });
      // Ask embedded backend to execute explicit shutdown mode ('hud_only' vs 'stop_staking_and_daemons'),
      // await in-flight transactions, flush state, close HTTP server, and return truthful SafeShutdownResult.
      const httpTimeoutMs = mode === 'stop_staking_and_daemons' ? 12_000 : 3_500;
      const resp = await postLocalApiJson<Partial<SafeShutdownResult>>(
        '/api/desktop/graceful-shutdown',
        { mode },
        httpTimeoutMs
      );
      if (resp.ok && resp.data && typeof resp.data === 'object') {
        const d = resp.data;
        shutdownResult = {
          ok: typeof d.ok === 'boolean' ? d.ok : true,
          mode: d.mode === 'stop_staking_and_daemons' || d.mode === 'hud_only' ? d.mode : mode,
          daemonsActuallyStopped: Boolean(d.daemonsActuallyStopped),
          stakingStoppedViaRpc: Boolean(d.stakingStoppedViaRpc),
          nodeShutdownViaRpc: Boolean(d.nodeShutdownViaRpc),
          walletStoppedFirstAt:
            typeof d.walletStoppedFirstAt === 'string' ? d.walletStoppedFirstAt : null,
          nodeStoppedSecondAt:
            typeof d.nodeStoppedSecondAt === 'string' ? d.nodeStoppedSecondAt : null,
          verifiedCleanFlush: Boolean(d.verifiedCleanFlush),
          shutdownAt: typeof d.shutdownAt === 'string' ? d.shutdownAt : new Date().toISOString(),
          timersDisposed: typeof d.timersDisposed === 'boolean' ? d.timersDisposed : true,
          summary:
            typeof d.summary === 'string' && d.summary.trim()
              ? d.summary
              : mode === 'stop_staking_and_daemons'
                ? 'Stopped staking and Mintlayer daemons cleanly.'
                : 'HUD exited cleanly; Mintlayer daemons continue staking in the background.',
          ...(Array.isArray(d.warnings) ? { warnings: d.warnings } : {}),
        };
      }
      applyNativePowerGuard(false);
      await stopEmbeddedServerProcess(2_500, true);

      if (trayModeSyncInterval !== null) {
        clearInterval(trayModeSyncInterval);
        trayModeSyncInterval = null;
      }
      if (hudIdleCheckInterval !== null) {
        clearInterval(hudIdleCheckInterval);
        hudIdleCheckInterval = null;
      }
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
      }
      tray = null;
    } finally {
      lastShutdownResult = shutdownResult;
      teardownCompleted = true;
      teardownPromise = null;
    }
    return shutdownResult;
  })();

  return await teardownPromise;
}

async function performSafeQuit(mode: ShutdownMode = 'hud_only'): Promise<SafeShutdownResult> {
  isQuitting = true;
  const result = await runGracefulTeardown(mode);
  setTimeout(() => {
    app.quit();
  }, 80);
  return result;
}


interface BootGuardState {
  version: string;
  consecutiveFailedBoots: number;
  pendingHealthCheck: boolean;
  lastUpdatedAt: string;
}

function getBootGuardPath(): string {
  return path.join(resolveIsolatedUserDataDir(), 'boot-guard.json');
}

function readBootGuardState(): BootGuardState {
  const filePath = getBootGuardPath();
  const fallback: BootGuardState = {
    version: app.getVersion(),
    consecutiveFailedBoots: 0,
    pendingHealthCheck: false,
    lastUpdatedAt: new Date().toISOString(),
  };
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      version: typeof raw?.version === 'string' ? raw.version : fallback.version,
      consecutiveFailedBoots:
        typeof raw?.consecutiveFailedBoots === 'number' ? raw.consecutiveFailedBoots : 0,
      pendingHealthCheck: Boolean(raw?.pendingHealthCheck),
      lastUpdatedAt:
        typeof raw?.lastUpdatedAt === 'string' ? raw.lastUpdatedAt : fallback.lastUpdatedAt,
    };
  } catch {
    return fallback;
  }
}

function writeBootGuardState(state: BootGuardState): void {
  try {
    ensureIsolatedProfileDirs();
    fs.writeFileSync(getBootGuardPath(), JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // Non-fatal
  }
}

export function showFriendlyWindowsNotice(
  title: string,
  body: string
): { ok: boolean; error?: string } {
  try {
    const clean = sanitizeNotificationPayload({ title, body });
    if (!clean) {
      return { ok: false, error: 'Notification title and body must be non-empty strings.' };
    }
    const ElectronNotification =
      Notification || (typeof require === 'function' ? require('electron')?.Notification : null);
    if (!ElectronNotification || typeof ElectronNotification.isSupported !== 'function') {
      return { ok: false, error: 'Electron Notification API is unavailable in this runtime.' };
    }
    if (!ElectronNotification.isSupported()) {
      return { ok: false, error: 'Native desktop notifications are not supported on this host.' };
    }
    const resolvedNoticeIcon = resolveDesktopIconPath('notification');
    const iconCandidate = (() => {
      try {
        return resolvedNoticeIcon && fs.existsSync(resolvedNoticeIcon)
          ? resolvedNoticeIcon
          : undefined;
      } catch {
        return undefined;
      }
    })();
    const notice = new ElectronNotification({
      title: clean.title,
      body: clean.body,
      ...(iconCandidate ? { icon: iconCandidate } : {}),
      silent: false,
    });
    notice.on('click', () => showMainWindow());
    notice.show();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to display native desktop notification.',
    };
  }
}

function armBootCrashLoopGuard(): void {
  const currentVer = app.getVersion();
  const prev = readBootGuardState();
  const sameVersion = prev.version === currentVer;
  const failedCount =
    sameVersion && prev.pendingHealthCheck ? prev.consecutiveFailedBoots + 1 : 0;

  writeBootGuardState({
    version: currentVer,
    consecutiveFailedBoots: failedCount,
    pendingHealthCheck: true,
    lastUpdatedAt: new Date().toISOString(),
  });

  if (failedCount >= 2) {
    showFriendlyWindowsNotice(
      'ML-PoolOps Noticed Startup Trouble',
      `Version ${currentVer} restarted unexpectedly ${failedCount} times. Your wallet data is safe — check Updates & Rollback in the app if you want to revert to a previous version.`
    );
  }

  // Mark boot healthy after 25 seconds of stable operation
  setTimeout(() => {
    const latest = readBootGuardState();
    if (latest.version === currentVer) {
      writeBootGuardState({
        version: currentVer,
        consecutiveFailedBoots: 0,
        pendingHealthCheck: false,
        lastUpdatedAt: new Date().toISOString(),
      });
    }
  }, 25_000).unref();
}

function initializeAutoUpdater(): void {
  try {
    // Only consider electron-updater when a published app-update.yml feed is bundled in packaged mode
    const updateConfigPath = path.join(process.resourcesPath || '', 'app-update.yml');
    if (!app.isPackaged || !fs.existsSync(updateConfigPath)) {
      autoUpdaterGuardStatus = {
        enabled: false,
        autoInstallPermitted: false,
        verifiedSignature: false,
        feedUrl: null,
        reason: 'Auto-updater inactive (no bundled app-update.yml or unpackaged runtime).',
      };
      return;
    }

    const rawFeedYaml = fs.readFileSync(updateConfigPath, 'utf8');
    const feedCheck = validateAppUpdateFeedConfig(rawFeedYaml);
    if (!feedCheck.ok) {
      autoUpdaterGuardStatus = {
        enabled: false,
        autoInstallPermitted: false,
        verifiedSignature: false,
        feedUrl: null,
        reason: feedCheck.reason || 'Blocked unverified app-update.yml feed configuration.',
      };
      console.warn('[ML-PoolOps] Auto-updater disabled:', autoUpdaterGuardStatus.reason);
      return;
    }

    const req = typeof require === 'function' ? require : null;
    const updaterPkg = req ? req('electron-updater') : null;
    const autoUpdater = updaterPkg?.autoUpdater;
    if (!autoUpdater || typeof autoUpdater.checkForUpdates !== 'function') {
      autoUpdaterGuardStatus = {
        enabled: false,
        autoInstallPermitted: false,
        verifiedSignature: false,
        feedUrl: feedCheck.feedUrl ?? null,
        reason: 'electron-updater module unavailable in current runtime.',
      };
      return;
    }

    // Fail-closed defaults: NEVER auto-download or auto-install unless running binary is Authenticode-verified
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;

    const sigCheck = verifyRunningBinaryAuthenticodeSignature(process.execPath, app.isPackaged);
    if (!sigCheck.verified) {
      autoUpdaterGuardStatus = {
        enabled: false,
        autoInstallPermitted: false,
        verifiedSignature: false,
        feedUrl: feedCheck.feedUrl ?? null,
        reason: `${sigCheck.reason} Automatic update download/install is disabled; verify and install official releases manually.`,
      };
      console.warn('[ML-PoolOps] Auto-updater fail-closed (unsigned binary):', autoUpdaterGuardStatus.reason);
      return;
    }

    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdaterGuardStatus = {
      enabled: true,
      autoInstallPermitted: true,
      verifiedSignature: true,
      feedUrl: feedCheck.feedUrl ?? null,
      reason: `Verified Authenticode signature (${sigCheck.subject || 'Valid'}) and allowlisted HTTPS feed.`,
    };

    autoUpdater.on(
      'update-downloaded',
      (info: { version?: string; releaseName?: string; releaseNotes?: unknown }) => {
        const verLabel = info?.version
          ? `v${String(info.version).replace(/^v/i, '')}`
          : 'a newer version';
        const releaseText = [
          typeof info?.releaseName === 'string' ? info.releaseName : '',
          typeof info?.releaseNotes === 'string' ? info.releaseNotes : '',
        ].join(' ');
        const isUrgentRelease = /\b(urgent|security|critical|hard[\s-]?fork|mandatory)\b/i.test(
          releaseText
        );
        const maintWin = readMaintenanceWindowConfig();
        const winOpen = isWithinMaintenanceWindowConfig(maintWin);
        if (!winOpen && !(isUrgentRelease && maintWin.allowUrgentOverride)) {
          console.info(
            `[ML-PoolOps] Signed update ${verLabel} downloaded during quiet hours; suppressing toast notification until maintenance window (${maintWin.startHour}:00-${maintWin.endHour}:00).`
          );
          return;
        }
        const urgentPrefix = !winOpen && isUrgentRelease ? '[Urgent Override] ' : '';
        showFriendlyWindowsNotice(
          `${urgentPrefix}ML-PoolOps Update Ready`,
          `Official signed update ${verLabel} is downloaded and ready. It will apply safely when you restart or close ML-PoolOps — your wallet keys, staking pools, and settings stay untouched.`
        );
      }
    );

    autoUpdater.on('error', (err: unknown) => {
      // Log silently without interrupting the user with repetitive Windows toast notifications
      console.warn('[ML-PoolOps] Background update check skipped:', err instanceof Error ? err.message : String(err));
    });

    const runScheduledUpdateCheck = (urgent = false) => {
      const maintWin = readMaintenanceWindowConfig();
      const gate = shouldRunAutoUpdateCheck(maintWin, new Date(), { urgent });
      if (!gate.allowed) {
        console.info(`[ML-PoolOps] ${gate.reason}`);
        return;
      }
      void autoUpdater.checkForUpdates().catch(() => {
        // Non-fatal in offline or dev shells
      });
    };

    setTimeout(() => runScheduledUpdateCheck(false), 12_000).unref();

    setInterval(() => runScheduledUpdateCheck(false), AUTO_UPDATE_CHECK_INTERVAL_MS).unref();
  } catch {
    autoUpdaterGuardStatus = {
      enabled: false,
      autoInstallPermitted: false,
      verifiedSignature: false,
      feedUrl: null,
      reason: 'Auto-updater initialization skipped safely.',
    };
  }
}

function registerIpcHandlers(): void {
  const assertAuthorized = (event: IpcMainInvokeEvent): void => {
    if (!isAuthorizedIpcSender(event)) {
      throw new Error('Unauthorized IPC sender origin.');
    }
  };

  ipcMain.handle('ml-desktop:get-status', (event) => {
    assertAuthorized(event);
    return getDesktopStatusSnapshot();
  });

  ipcMain.handle('ml-desktop:minimize-to-tray', (event) => {
    assertAuthorized(event);
    if (!isTrayAvailable()) {
      return { ok: false, reason: 'Windows system tray is unavailable.' };
    }
    mainWindow?.hide();
    return { ok: true };
  });

  ipcMain.handle('ml-desktop:open-user-data-folder', async (event) => {
    assertAuthorized(event);
    const dir = resolveIsolatedUserDataDir();
    await shell.openPath(dir);
    return { ok: true, dir };
  });

  ipcMain.handle(
    'ml-desktop:sync-preferences',
    (
      event,
      prefs: {
        minimizeToTrayOnClose?: boolean;
        keepPcAwakeWhileStaking?: boolean;
        autoResumeAfterReboot?: boolean;
        stakingActive?: boolean;
        contentProtectionEnabled?: boolean;
        idleLockMinutes?: number;
        lockOnWindowsLockScreen?: boolean;
      }
    ) => {
      assertAuthorized(event);
      if (typeof prefs?.minimizeToTrayOnClose === 'boolean') {
        desktopPrefs.minimizeToTrayOnClose = prefs.minimizeToTrayOnClose;
      }
      if (typeof prefs?.stakingActive === 'boolean') {
        stakingActiveForPowerGuard = prefs.stakingActive;
        stakingActiveExplicitlySynced = true;
      }
      if (typeof prefs?.keepPcAwakeWhileStaking === 'boolean') {
        desktopPrefs.keepPcAwakeWhileStaking = prefs.keepPcAwakeWhileStaking;
      }
      if (
        typeof prefs?.keepPcAwakeWhileStaking === 'boolean' ||
        typeof prefs?.stakingActive === 'boolean'
      ) {
        applyNativePowerGuard(
          evaluateShouldBlockSleep(
            desktopPrefs.keepPcAwakeWhileStaking,
            stakingActiveForPowerGuard
          )
        );
      }
      if (typeof prefs?.autoResumeAfterReboot === 'boolean') {
        desktopPrefs.autoResumeAfterReboot = prefs.autoResumeAfterReboot;
        applyWindowsLoginItem(prefs.autoResumeAfterReboot);
      }
      if (typeof prefs?.contentProtectionEnabled === 'boolean') {
        applyWindowContentProtection(prefs.contentProtectionEnabled);
      }
      if (typeof prefs?.idleLockMinutes === 'number') {
        hudSecurityState.idleLockMinutes = sanitizeIdleLockMinutes(prefs.idleLockMinutes);
        idleLockTriggeredForCurrentIdle = false;
      }
      if (typeof prefs?.lockOnWindowsLockScreen === 'boolean') {
        hudSecurityState.lockOnWindowsLockScreen = prefs.lockOnWindowsLockScreen;
      }
      rebuildTrayMenu();
      const snapshot = getDesktopStatusSnapshot();
      void syncDesktopRuntimeStatusToBackend();
      return snapshot;
    }
  );

  ipcMain.handle(
    'ml-desktop:notify',
    (event, payload: { title?: string; body?: string }) => {
      assertAuthorized(event);
      const clean = sanitizeNotificationPayload(payload);
      if (!clean) {
        return { ok: false, error: 'Invalid notification payload.' };
      }
      return showFriendlyWindowsNotice(clean.title, clean.body);
    }
  );

  ipcMain.handle(
    'ml-desktop:send-test-notification',
    (event, payload?: { title?: string; body?: string }) => {
      assertAuthorized(event);
      const title =
        typeof payload?.title === 'string' && payload.title.trim()
          ? payload.title
          : 'ML-PoolOps';
      const body =
        typeof payload?.body === 'string' && payload.body.trim()
          ? payload.body
          : 'Windows 11 native notifications are active.';
      return showFriendlyWindowsNotice(title, body);
    }
  );

  ipcMain.handle(
    'ml-desktop:set-content-protection',
    (event, payload: { enabled?: boolean } | boolean) => {
      assertAuthorized(event);
      const enabled =
        typeof payload === 'boolean'
          ? payload
          : Boolean((payload as { enabled?: unknown } | null)?.enabled);
      return applyWindowContentProtection(enabled);
    }
  );

  ipcMain.handle('ml-desktop:get-hud-security', (event) => {
    assertAuthorized(event);
    return getHudSecuritySnapshot();
  });

  ipcMain.handle(
    'ml-desktop:sync-hud-security',
    (event, config: Partial<HudSecurityConfig> | null | undefined) => {
      assertAuthorized(event);
      if (config && typeof config === 'object') {
        if (typeof config.contentProtectionEnabled === 'boolean') {
          applyWindowContentProtection(config.contentProtectionEnabled);
        }
        if (typeof config.idleLockMinutes === 'number') {
          hudSecurityState.idleLockMinutes = sanitizeIdleLockMinutes(config.idleLockMinutes);
          idleLockTriggeredForCurrentIdle = false;
        }
        if (typeof config.lockOnWindowsLockScreen === 'boolean') {
          hudSecurityState.lockOnWindowsLockScreen = config.lockOnWindowsLockScreen;
        }
        if (typeof config.closeToTrayOnClose === 'boolean') {
          desktopPrefs.minimizeToTrayOnClose = config.closeToTrayOnClose;
          rebuildTrayMenu();
        }
        if (typeof config.hudLocked === 'boolean') {
          if (config.hudLocked) {
            hudSecurityState.hudLocked = true;
            void wipeSensitiveClipboardNow(true);
          } else {
            hudSecurityState.hudLocked = false;
            idleLockTriggeredForCurrentIdle = false;
          }
        }
      }
      return getHudSecuritySnapshot();
    }
  );

  ipcMain.handle('ml-desktop:get-power-status', (event) => {
    assertAuthorized(event);
    return {
      onBattery: readIsOnBatteryPower(),
      systemIdleSeconds: readSystemIdleSeconds(),
    };
  });

  ipcMain.handle('ml-desktop:read-clipboard-safe', async (event, rawKind: unknown) => {
    if (!isAuthorizedIpcSender(event) || !mainWindow?.isFocused()) {
      return { ok: false, value: '', reason: 'Window must be focused to read clipboard.' };
    }
    const kind: SafePasteKind = rawKind === 'tx_hex' ? 'tx_hex' : 'address';
    try {
      const raw = await clipboard.readText();
      return sanitizePastedValue(typeof raw === 'string' ? raw : '', kind);
    } catch {
      return { ok: false, value: '' };
    }
  });

  ipcMain.handle('ml-desktop:write-clipboard-text', async (event, payload: unknown) => {
    assertAuthorized(event);
    const obj =
      typeof payload === 'string'
        ? { text: payload, sensitive: false, ttlMs: DEFAULT_CLIPBOARD_TTL_MS }
        : (payload as { text?: unknown; sensitive?: unknown; ttlMs?: unknown } | null) || {};
    const text = typeof obj.text === 'string' ? obj.text : '';
    if (text.length > MAX_CLIPBOARD_TEXT_LEN) {
      return { ok: false, readBackSha256: '' };
    }
    const sensitive = Boolean(obj.sensitive);
    const ttlMs = sanitizeClipboardTtlMs(obj.ttlMs);
    if (text === '') {
      await wipeSensitiveClipboardNow(true);
      return { ok: true, readBackSha256: '' };
    }
    return await writeClipboardHardened(text, sensitive, ttlMs);
  });

  ipcMain.handle('ml-desktop:clear-clipboard', async (event) => {
    assertAuthorized(event);
    await wipeSensitiveClipboardNow(true);
    return { ok: true };
  });

  ipcMain.handle('ml-desktop:quit-safely', async (event, rawMode?: unknown) => {
    assertAuthorized(event);
    const mode = normalizeShutdownMode(rawMode);
    return await performSafeQuit(mode);
  });
}

// Enforce single instance on Windows 11 so Start menu & Desktop shortcuts focus the active window
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('web-contents-created', (_event, contents) => {
    attachNativeContextMenu(contents);
    applyWebRtcHardening(contents);
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    hydrateDesktopPrefsFromUserProfile();
    registerIpcHandlers();
    armBootCrashLoopGuard();
    initializeAutoUpdater();
    initializePowerMonitorHooks();
    startHudIdleGuard();
    applyNativePowerGuard(
      evaluateShouldBlockSleep(desktopPrefs.keepPcAwakeWhileStaking, stakingActiveForPowerGuard)
    );
    applyWindowsLoginItem(desktopPrefs.autoResumeAfterReboot);

    try {
      const serverUrl = await startEmbeddedBackendServer();
      createSystemTray();
      createMainWindow(serverUrl);
      if (serverUrl) {
        void syncDesktopRuntimeStatusToBackend();
      } else {
        showFriendlyWindowsNotice(
          'ML-PoolOps Started in Offline Static Fallback',
          'The embedded orchestrator backend could not start automatically. Check logs or restart ML-PoolOps.'
        );
      }
    } catch (err) {
      console.error('Failed to start ML-PoolOps Windows desktop runtime:', err);
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    if (teardownCompleted) {
      return;
    }
    event.preventDefault();
    isQuitting = true;
    void runGracefulTeardown('hud_only').finally(() => {
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (!desktopPrefs.minimizeToTrayOnClose || !isTrayAvailable() || isQuitting) {
      void performSafeQuit('hud_only');
    }
  });
}
