import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  Menu,
  nativeImage,
  ipcMain,
  powerSaveBlocker,
  session,
  shell,
  Tray,
  type ContextMenuParams,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import {
  detectSecretClipboardPayload,
  sanitizePastedValue,
  type SafePasteKind,
} from '../src/shared/clipboardSecurity';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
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

export const ELECTRON_STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob:",
  "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

export const WINDOWS_USER_SID_REGEX = /\b(S-1-(?:5|12)-\d+(?:-\d+)+)\b/;
export const MIN_CLIPBOARD_TTL_MS = 5_000;
export const MAX_CLIPBOARD_TTL_MS = 30_000;
export const DEFAULT_CLIPBOARD_TTL_MS = 30_000;
export const MAX_CLIPBOARD_TEXT_LEN = 262_144;
export const MAX_NOTIFY_TITLE_LEN = 120;
export const MAX_NOTIFY_BODY_LEN = 500;

export function resolveWindowsSystem32Exe(
  exeRelativePath: string,
  systemRoot: string = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
): string {
  const cleanRoot = (systemRoot || 'C:\\Windows').trim() || 'C:\\Windows';
  return path.win32.join(cleanRoot, 'System32', exeRelativePath);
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
  responseHeaders?: Record<string, string[]>
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  if (responseHeaders) {
    for (const [key, val] of Object.entries(responseHeaders)) {
      if (key.toLowerCase() === 'content-security-policy') continue;
      next[key] = val;
    }
  }
  next['Content-Security-Policy'] = [ELECTRON_STRICT_CSP];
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
  now: Date = new Date()
): { allowed: boolean; reason: string } {
  if (!win.enabled || isWithinMaintenanceWindowConfig(win, now)) {
    return { allowed: true, reason: 'Maintenance window open for auto-update check.' };
  }
  return {
    allowed: false,
    reason: `Deferred background update check outside scheduled maintenance window (${win.startHour}:00-${win.endHour}:00 local time).`,
  };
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
 * and proxy overrides.
 *
 * Electron Fuses readiness roadmap (for signed production releases):
 *  - EnableNodeOptionsEnvironmentVariable: false
 *  - EnableNodeCliInspectArguments: false
 *  - OnlyLoadAppFromAsar: true
 *  - Embedded server uses unpacked ESM (`dist-server/server.mjs`) via `ELECTRON_RUN_AS_NODE=1`
 *    with this strict allowlisted environment until `utilityProcess.fork()` ESM packaging &
 *    graceful shutdown parity are verified under `RunAsNode: false`.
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
  reason: string;
}

export function verifyRunningBinaryAuthenticodeSignature(
  exePath: string = process.execPath,
  isPackagedRuntime: boolean = app?.isPackaged ?? false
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
      'Write-Output ("VALID:" + $sig.SignerCertificate.Subject) } ' +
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
      return {
        verified: true,
        subject: out.slice(6).trim(),
        reason: 'Running binary has a valid Windows Authenticode signature.',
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
let serverProcess: ChildProcess | null = null;
let powerBlockerId: number | null = null;
let localPort = 3000;
let localServerUrl = 'http://127.0.0.1:3000';
let activeServerOrigin: string | null = null;
let allowedStaticFallbackPath: string | null = null;
const desktopSessionToken = crypto.randomBytes(32).toString('hex');
let isQuitting = false;
let teardownCompleted = false;
let teardownPromise: Promise<void> | null = null;
let shownTrayBalloon = false;
let serverRestartAttempts = 0;
let serverRestartWindowStart = 0;
let serverRestartInProgress = false;
let currentOperatingMode: 'simulation' | 'mainnet' = 'simulation';
let cspInterceptorAttached = false;
let trayModeSyncInterval: ReturnType<typeof setInterval> | null = null;
const MAX_SERVER_RESTARTS = 3;
const SERVER_RESTART_WINDOW_MS = 5 * 60 * 1000;

const desktopPrefs = {
  minimizeToTrayOnClose: true,
  keepPcAwakeWhileStaking: true,
  autoResumeAfterReboot: true,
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

let cachedWinUserSid: string | null | undefined;
const aclSecuredDirs = new Set<string>();

function hardenWindowsUserDirAcl(dirPath: string): void {
  if (process.platform !== 'win32' || !dirPath) return;
  try {
    const resolved = path.resolve(dirPath);
    const key = resolved.toLowerCase();
    if (aclSecuredDirs.has(key) || !fs.existsSync(resolved)) return;
    if (cachedWinUserSid === undefined) {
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
      cachedWinUserSid = parseWindowsUserSid(out);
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

function resolveUnpackedServerPath(): string | null {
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
    path.join(process.cwd(), 'dist-server'),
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
      // Embedded Node (ELECTRON_RUN_AS_NODE=1) requires an unpacked file on the real filesystem (not inside app.asar)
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

async function findFreeLoopbackPort(preferred: number): Promise<number> {
  for (let p = preferred; p < preferred + 40; p += 1) {
    if (await probePortOpen(p)) return p;
  }
  return preferred;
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

  const execPath = process.execPath;
  if (!execPath || !fs.existsSync(execPath)) {
    console.error(
      `[ML-PoolOps] Cannot spawn embedded server: Electron executable not found at "${execPath || '(empty)'}". Falling back to static UI.`
    );
    return null;
  }

  const serverEntry = resolveUnpackedServerPath();
  if (!serverEntry || !fs.existsSync(serverEntry)) {
    console.error(
      `[ML-PoolOps] Cannot spawn embedded server: server entry not found on disk ("${serverEntry ?? 'null'}"). Falling back to static UI.`
    );
    return null;
  }

  localPort = await findFreeLoopbackPort(3000);
  localServerUrl = `http://127.0.0.1:${localPort}`;
  const distDir = resolveAssetPath('dist');
  const spawnCwd = resolveSafeSpawnCwd(serverEntry, distDir);

  // Main desktop HUD always binds strictly to 127.0.0.1 (ignoring ML_DESKTOP_BIND_HOST in packaged builds);
  // the zero-restart Mobile Companion listener dynamically binds its own dedicated /api/poolops/v1-only HTTPS port when enabled.
  const bindHost = resolveDesktopBindHost(app.isPackaged, process.env.ML_DESKTOP_BIND_HOST);

  let spawnFailed = false;
  let bootComplete = false;
  let child: ChildProcess;

  try {
    // Spawn embedded Express + Mintlayer RPC orchestration server using Electron's bundled Node runtime
    // with a strictly allowlisted child environment (never spreading raw process.env).
    const childEnv = buildEmbeddedServerEnv(process.env, {
      ELECTRON_RUN_AS_NODE: '1',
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
    child = spawn(execPath, [serverEntry], {
      cwd: spawnCwd,
      stdio: 'pipe',
      windowsHide: true,
      env: childEnv,
    });
  } catch (err) {
    console.error('[ML-PoolOps] Synchronous error spawning embedded server:', err, {
      execPath,
      serverEntry,
      spawnCwd,
    });
    serverProcess = null;
    return null;
  }

  serverProcess = child;

  // Drain stdout continuously so the child pipe buffer can never stall the embedded Node event loop
  child.stdout?.resume();

  child.on('error', (err) => {
    spawnFailed = true;
    console.error('[ML-PoolOps] Embedded server spawn error (falling back safely):', err, {
      execPath,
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

  child.on('exit', (code, signal) => {
    const unexpectedExit = !isQuitting && !teardownCompleted && (code !== 0 || signal !== null);
    if (unexpectedExit) {
      spawnFailed = true;
      console.error(
        `[ML-PoolOps] Embedded server exited unexpectedly (code=${code}, signal=${signal ?? 'none'}).`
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
    showFriendlyWindowsNotice(
      'ML-PoolOps Backend Stopped',
      'The local orchestrator server stopped unexpectedly and could not auto-recover. Your wallet data is safe — please restart ML-PoolOps.'
    );
    return;
  }

  serverRestartInProgress = true;
  serverRestartAttempts += 1;
  const delayMs = 1_000 * serverRestartAttempts;
  console.warn(
    `[ML-PoolOps] Attempting automatic embedded server recovery (${serverRestartAttempts}/${MAX_SERVER_RESTARTS}) in ${delayMs}ms…`
  );
  try {
    await new Promise((r) => setTimeout(r, delayMs));
    if (isQuitting || teardownCompleted) return;
    const restartedUrl = await startEmbeddedBackendServer();
    if (restartedUrl && mainWindow && !mainWindow.isDestroyed()) {
      attachServerTokenInterceptor(restartedUrl);
      void mainWindow.loadURL(restartedUrl).catch((err) => {
        console.error('[ML-PoolOps] Failed reloading mainWindow after backend recovery:', err);
      });
    }
  } finally {
    serverRestartInProgress = false;
  }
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
      const data = (await res.json()) as { mode?: unknown };
      if (data?.mode === 'mainnet' || data?.mode === 'simulation') {
        const changed = currentOperatingMode !== data.mode;
        currentOperatingMode = data.mode;
        if (changed) {
          rebuildTrayMenu();
        }
      }
    }
  } catch {
    // Keep last known operating mode
  } finally {
    clearTimeout(timer);
  }
  return currentOperatingMode;
}

async function postLocalApi(
  endpoint: string,
  body?: Record<string, unknown>,
  timeoutMs = 2_500
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(`${localServerUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-PoolOps-HUD': '1',
        'X-PoolOps-Desktop-Token': desktopSessionToken,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch {
    // Non-fatal if backend is already stopping or timed out
  } finally {
    clearTimeout(timer);
  }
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
    };
    const wc = raw?.watchdogConfig;
    if (!wc || typeof wc !== 'object') return;
    if (typeof wc.minimizeToTrayOnClose === 'boolean') {
      desktopPrefs.minimizeToTrayOnClose = wc.minimizeToTrayOnClose;
    }
    if (typeof wc.keepPcAwakeWhileStaking === 'boolean') {
      desktopPrefs.keepPcAwakeWhileStaking = wc.keepPcAwakeWhileStaking;
    }
    if (typeof wc.autoResumeAfterReboot === 'boolean') {
      desktopPrefs.autoResumeAfterReboot = wc.autoResumeAfterReboot;
    }
  } catch {
    // Non-fatal: keep safe defaults
  }
}

function applyWindowsLoginItem(enabled: boolean): void {
  if (!app.isPackaged) return;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      app.setLoginItemSettings({
        openAtLogin: enabled,
        args: ['--minimized'],
      });
    } catch {
      // Non-fatal in unsigned unpackaged dev shells
    }
  }
}

function getDesktopStatusSnapshot() {
  let openAtLogin = desktopPrefs.autoResumeAfterReboot;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      openAtLogin = app.getLoginItemSettings().openAtLogin;
    } catch {
      openAtLogin = desktopPrefs.autoResumeAfterReboot;
    }
  }

  return {
    isElectron: true as const,
    platform: process.platform,
    appVersion: app.getVersion(),
    trayActive: tray !== null && !tray.isDestroyed(),
    powerBlockerActive: powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId),
    openAtLogin,
    minimizeToTrayOnClose: desktopPrefs.minimizeToTrayOnClose,
    localServerUrl,
    userDataDir: resolveIsolatedUserDataDir(),
    installerTarget: 'Windows 11 x64 NSIS (.exe) + Start Menu, Desktop & System Tray',
    autoUpdateStatus: { ...autoUpdaterGuardStatus },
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

  const menu = Menu.buildFromTemplate([
    {
      label: `ML-PoolOps v${app.getVersion()} — Staking Protected`,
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
      },
    },
    {
      label: 'Keep Windows 11 Awake While Staking',
      type: 'checkbox',
      checked: desktopPrefs.keepPcAwakeWhileStaking,
      click: (item) => {
        desktopPrefs.keepPcAwakeWhileStaking = item.checked;
        applyNativePowerGuard(item.checked);
        rebuildTrayMenu();
        void postLocalApi('/api/watchdog/config', {
          keepPcAwakeWhileStaking: item.checked,
        });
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
      label: 'Quit ML-PoolOps (Safe Shutdown)',
      click: () => {
        void performSafeQuit();
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function createSystemTray(): void {
  const trayIconPath = resolveAssetPath('build/tray-icon.png');
  const rawIcon = fs.existsSync(trayIconPath)
    ? nativeImage.createFromPath(trayIconPath)
    : nativeImage.createEmpty();
  const icon = rawIcon.isEmpty() ? rawIcon : rawIcon.resize({ width: 16, height: 16 });

  try {
    tray = new Tray(icon);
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

async function writeClipboardHardened(
  text: string,
  sensitive: boolean,
  ttlMs = 30_000
): Promise<{ ok: boolean; readBackSha256: string }> {
  const expectedSha = sha256HexDigest(text);
  try {
    if (sensitive && process.platform === 'win32') {
      try {
        const zeroDword = new Blob([new Uint8Array([0, 0, 0, 0])]);
        await clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([text], { type: 'text/plain' }),
            'electron application/osclipboard;format="ExcludeClipboardContentFromMonitorProcessing"':
              zeroDword,
            'electron application/osclipboard;format="CanIncludeInClipboardHistory"': zeroDword,
            'electron application/osclipboard;format="CanUploadToCloudClipboard"': zeroDword,
          }),
        ]);
      } catch {
        await clipboard.writeText(text);
      }
    } else {
      await clipboard.writeText(text);
    }

    // Anti-clipper read-back verification: ensure clipboard malware did not swap the written text
    const readBack = await clipboard.readText();
    const actualSha = sha256HexDigest(typeof readBack === 'string' ? readBack : '');
    if (actualSha !== expectedSha) {
      clipboard.clear();
      activeSensitiveClipSha256 = null;
      return { ok: false, readBackSha256: '' };
    }

    if (sensitive) {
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
  } catch {
    return { ok: false, readBackSha256: '' };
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
      responseHeaders: applyStrictCspToResponseHeaders(details.responseHeaders),
    });
  });
}

function createMainWindow(serverUrl: string | null): void {
  const windowIconPath = resolveAssetPath('build/icon.png');
  const preloadPath = resolvePreloadPath();
  allowedStaticFallbackPath = path.resolve(resolveAssetPath(path.join('dist', 'index.html')));

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    title: 'ML-PoolOps — Mintlayer Autonomous Pool & Delegator Orchestrator',
    backgroundColor: '#090d16',
    icon: windowIconPath,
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

  mainWindow.setMenuBarVisibility(false);

  // Enforce strict zero-external-origin CSP across both http://127.0.0.1:* and file:// fallback
  attachStrictCspHeaders();

  // Deny unexpected browser hardware/device/origin permissions in Electron renderer
  // Keep browser 'clipboard-read' strictly denied so renderer scripts cannot silently read the OS clipboard.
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
    const startMinimized = process.argv.includes('--minimized');
    if (!startMinimized) {
      mainWindow?.show();
    }
  });

  // Close button minimizes to Windows 11 System Tray so staking pools keep running safely in background
  mainWindow.on('close', (event) => {
    if (!isQuitting && desktopPrefs.minimizeToTrayOnClose) {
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

function forceTerminateProcessTree(proc: ChildProcess): void {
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
      // Fall back to direct SIGKILL below
    }
  }
  try {
    if (!proc.killed && proc.exitCode === null) {
      proc.kill('SIGKILL');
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
  if (!proc || proc.killed || proc.exitCode !== null) {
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
      if (!proc.killed && proc.exitCode === null) {
        forceTerminateProcessTree(proc);
      }
      finish();
    }, timeoutMs);

    proc.once('exit', finish);
    proc.once('error', finish);

    // On Windows, child.kill('SIGTERM') invokes TerminateProcess immediately.
    // Wait for the HTTP /api/desktop/graceful-shutdown exit on Windows, and send SIGTERM on POSIX.
    if (!waitGracefullyBeforeKill) {
      forceTerminateProcessTree(proc);
    } else if (process.platform !== 'win32') {
      try {
        proc.kill('SIGTERM');
      } catch {
        finish();
      }
    }
  });
}

async function runGracefulTeardown(): Promise<void> {
  if (teardownCompleted) return;
  if (teardownPromise) {
    await teardownPromise;
    return;
  }

  teardownPromise = (async () => {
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
      // Ask embedded backend to dispose companion SSE/listeners, flush state, close HTTP server, and exit cleanly
      await postLocalApi('/api/desktop/graceful-shutdown', undefined, 2_500);
      applyNativePowerGuard(false);
      await stopEmbeddedServerProcess(2_500, true);

      if (trayModeSyncInterval !== null) {
        clearInterval(trayModeSyncInterval);
        trayModeSyncInterval = null;
      }
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
      }
      tray = null;
    } finally {
      teardownCompleted = true;
      teardownPromise = null;
    }
  })();

  await teardownPromise;
}

async function performSafeQuit(): Promise<void> {
  isQuitting = true;
  await runGracefulTeardown();
  app.quit();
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

function showFriendlyWindowsNotice(title: string, body: string): void {
  try {
    const clean = sanitizeNotificationPayload({ title, body });
    if (!clean) return;
    const req = typeof require === 'function' ? require : null;
    const ElectronNotification = req ? req('electron')?.Notification : null;
    if (!ElectronNotification || typeof ElectronNotification.isSupported !== 'function') return;
    if (!ElectronNotification.isSupported()) return;
    const iconCandidate = [
      path.resolve(app.getAppPath(), 'build', 'icon.png'),
      path.resolve(__dirname, '..', 'build', 'icon.png'),
    ].find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    const notice = new ElectronNotification({
      title: clean.title,
      body: clean.body,
      ...(iconCandidate ? { icon: iconCandidate } : {}),
      silent: false,
    });
    notice.on('click', () => showMainWindow());
    notice.show();
  } catch {
    // Non-fatal if notifications are disabled by Windows Focus Assist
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

    autoUpdater.on('update-downloaded', (info: { version?: string }) => {
      const verLabel = info?.version ? `v${String(info.version).replace(/^v/i, '')}` : 'a newer version';
      const maintWin = readMaintenanceWindowConfig();
      const winOpen = isWithinMaintenanceWindowConfig(maintWin);
      if (!winOpen) {
        console.info(
          `[ML-PoolOps] Signed update ${verLabel} downloaded during quiet hours; suppressing toast notification until maintenance window (${maintWin.startHour}:00-${maintWin.endHour}:00).`
        );
        return;
      }
      showFriendlyWindowsNotice(
        'ML-PoolOps Update Ready',
        `Official signed update ${verLabel} is downloaded and ready. It will apply safely when you restart or close ML-PoolOps — your wallet keys, staking pools, and settings stay untouched.`
      );
    });

    autoUpdater.on('error', (err: unknown) => {
      // Log silently without interrupting the user with repetitive Windows toast notifications
      console.warn('[ML-PoolOps] Background update check skipped:', err instanceof Error ? err.message : String(err));
    });

    const runScheduledUpdateCheck = () => {
      const maintWin = readMaintenanceWindowConfig();
      const gate = shouldRunAutoUpdateCheck(maintWin);
      if (!gate.allowed) {
        console.info(`[ML-PoolOps] ${gate.reason}`);
        return;
      }
      void autoUpdater.checkForUpdates().catch(() => {
        // Non-fatal in offline or dev shells
      });
    };

    setTimeout(runScheduledUpdateCheck, 12_000).unref();

    setInterval(runScheduledUpdateCheck, 4 * 60 * 60 * 1000).unref();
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
      }
    ) => {
      assertAuthorized(event);
      if (typeof prefs?.minimizeToTrayOnClose === 'boolean') {
        desktopPrefs.minimizeToTrayOnClose = prefs.minimizeToTrayOnClose;
      }
      if (typeof prefs?.keepPcAwakeWhileStaking === 'boolean') {
        desktopPrefs.keepPcAwakeWhileStaking = prefs.keepPcAwakeWhileStaking;
        applyNativePowerGuard(prefs.keepPcAwakeWhileStaking);
      }
      if (typeof prefs?.autoResumeAfterReboot === 'boolean') {
        desktopPrefs.autoResumeAfterReboot = prefs.autoResumeAfterReboot;
        applyWindowsLoginItem(prefs.autoResumeAfterReboot);
      }
      rebuildTrayMenu();
      return getDesktopStatusSnapshot();
    }
  );

  ipcMain.handle(
    'ml-desktop:notify',
    (event, payload: { title?: string; body?: string }) => {
      assertAuthorized(event);
      const clean = sanitizeNotificationPayload(payload);
      if (!clean) {
        return { ok: false };
      }
      showFriendlyWindowsNotice(clean.title, clean.body);
      return { ok: true };
    }
  );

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

  ipcMain.handle('ml-desktop:quit-safely', async (event) => {
    assertAuthorized(event);
    await performSafeQuit();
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
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId('org.mintlayer.poolops');
    hydrateDesktopPrefsFromUserProfile();
    registerIpcHandlers();
    armBootCrashLoopGuard();
    initializeAutoUpdater();
    applyNativePowerGuard(desktopPrefs.keepPcAwakeWhileStaking);
    applyWindowsLoginItem(desktopPrefs.autoResumeAfterReboot);

    try {
      const serverUrl = await startEmbeddedBackendServer();
      createSystemTray();
      createMainWindow(serverUrl);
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
    void runGracefulTeardown().finally(() => {
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (!desktopPrefs.minimizeToTrayOnClose || isQuitting) {
      void performSafeQuit();
    }
  });
}
