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
  isCloudSyncAllowedPairingPayload,
  sanitizePastedValue,
  type SafePasteKind,
} from '../src/shared/clipboardSecurity';
import type {
  DesktopPowerEventPayload,
  DesktopPowerEventType,
  HostPowerSource,
  SafeShutdownResult,
  ShutdownMode,
} from '../src/shared/types';
import { execFile, execFileSync } from 'child_process';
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
 *  - Isolates all personal wallet data, Pool & Wallet Registry,
 *    RPC cookies, and logs strictly inside %LOCALAPPDATA%\ML-PoolOps\user-data\ (never in app dir)
 *  - Launches embedded Express + Mintlayer RPC orchestration server strictly on 127.0.0.1
 *  - Hardened BrowserWindow (contextIsolation, sandbox, no nodeIntegration, strict URL allowlist)
 *  - Windows 11 System Tray integration (close-to-tray guard, live actions, safe shutdown)
 *  - Native Windows sleep guard (`powerSaveBlocker`) and boot auto-resume (`setLoginItemSettings`)
 */

declare const __ML_EXPECTED_SERVER_SHA256__: string | undefined;

export const EMBEDDED_SERVER_SHA256: string =
  typeof __ML_EXPECTED_SERVER_SHA256__ === 'string'
    ? __ML_EXPECTED_SERVER_SHA256__.trim().toLowerCase()
    : '';

export interface UnpackedServerIntegrityResult {
  ok: boolean;
  actualSha256: string;
  expectedSha256: string;
  error?: string;
}

let backendIntegrityFailed = false;

export function verifyUnpackedServerIntegrity(
  serverEntry: string,
  isPackagedRuntime: boolean,
  expectedSha256: string = EMBEDDED_SERVER_SHA256
): UnpackedServerIntegrityResult {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  let actual = '';
  try {
    const buf = fs.readFileSync(serverEntry);
    actual = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
  } catch (err) {
    return {
      ok: false,
      actualSha256: '',
      expectedSha256: expected,
      error: `Unable to read unpacked server entry "${serverEntry}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!/^[0-9a-f]{64}$/.test(expected)) {
    if (isPackagedRuntime) {
      return {
        ok: false,
        actualSha256: actual,
        expectedSha256: expected,
        error:
          'Packaged build is missing an embedded SHA-256 digest for dist-server/server.mjs. Refusing to start embedded backend.',
      };
    }
    return { ok: true, actualSha256: actual, expectedSha256: expected };
  }

  const matches =
    actual.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
  if (!matches) {
    return {
      ok: false,
      actualSha256: actual,
      expectedSha256: expected,
      error: `Integrity check failed for unpacked backend "${serverEntry}" (expected SHA-256 ${expected.slice(0, 16)}…, got ${actual.slice(0, 16)}…). Refusing to execute tampered server bundle.`,
    };
  }
  return { ok: true, actualSha256: actual, expectedSha256: expected };
}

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
export const MAX_RECOVERY_TXT_LEN = 65_536;
export const MAX_NOTIFY_TITLE_LEN = 120;
export const MAX_NOTIFY_BODY_LEN = 500;
export const AUTO_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const ELECTRON_STOP_DAEMONS_HTTP_TIMEOUT_MS = 195_000; // 180s IBD LMDB flush + 15s wallet stop
export const ELECTRON_HUD_ONLY_HTTP_TIMEOUT_MS = 3_500;
export const EXPECTED_AUTHENTICODE_PUBLISHER_PATTERNS = ['Mintlayer', 'ML-PoolOps'] as const;

// M18: Linear O(N) single-segment Windows root validation (eliminates catastrophic ReDoS
// and rejects multi-segment user-writable paths like C:\Users\Public\evil).
const SINGLE_SEGMENT_SYSTEM_ROOT_REGEX = /^[A-Za-z]:\\[A-Za-z0-9._ -]+$/;

export function isValidWindowsSystemRoot(candidate: string, verifyOnDisk = false): boolean {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed.startsWith('\\\\') || trimmed.includes('..')) return false;
  const normalized = path.win32.normalize(trimmed).replace(/[\\/]+$/, '');
  if (!SINGLE_SEGMENT_SYSTEM_ROOT_REGEX.test(normalized)) {
    return false;
  }
  if (verifyOnDisk && process.platform === 'win32') {
    try {
      const kernel = path.win32.join(normalized, 'System32', 'kernel32.dll');
      const icacls = path.win32.join(normalized, 'System32', 'icacls.exe');
      return (
        fs.existsSync(kernel) &&
        fs.statSync(kernel).isFile() &&
        fs.existsSync(icacls) &&
        fs.statSync(icacls).isFile()
      );
    } catch {
      return false;
    }
  }
  return true;
}

export function resolveWindowsSystem32Exe(
  exeRelativePath: string,
  systemRoot?: string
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
  const hasExplicitRoot = typeof systemRoot === 'string';
  const candidateRoot = hasExplicitRoot
    ? systemRoot
    : process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  // Verify kernel32.dll + icacls.exe on disk when reading ambient environment variables (M18)
  const safeRoot = isValidWindowsSystemRoot(candidateRoot, !hasExplicitRoot)
    ? path.win32.normalize(candidateRoot.trim()).replace(/[\\/]+$/, '')
    : 'C:\\Windows';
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

export function sanitizeRecoveryExportFilename(raw?: unknown): string {
  const fallback = `ml-poolops-hot-wallet-recovery-${new Date().toISOString().slice(0, 10)}.txt`;
  if (typeof raw !== 'string') return fallback;
  const base = path.basename(raw.trim());
  if (/^ml-poolops-hot-wallet-recovery-[0-9]{4}-[0-9]{2}-[0-9]{2}\.txt$/i.test(base)) {
    return base;
  }
  return fallback;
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

export function evaluateShouldBlockSleep(
  keepPcAwakeWhileStaking: boolean,
  stakingActive: boolean
): boolean {
  return Boolean(keepPcAwakeWhileStaking) && Boolean(stakingActive);
}

export function buildTrayStatusHeaderLabel(opts: {
  appVersion: string;
  mode?: 'mainnet';
  backendOnline: boolean;
  stakingActive: boolean;
  powerBlockerActive: boolean;
  onBattery: boolean;
}): string {
  const modeLabel = 'Mainnet';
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
  // H27: Allowlist user_pass RPC auth environment variables so packaged Electron preserves them
  'MINTLAYER_RPC_USER',
  'MINTLAYER_RPC_PASS',
  'MINTLAYER_RPC_PASSWORD',
  'MINTLAYER_NODE_RPC_USER',
  'MINTLAYER_NODE_RPC_PASS',
  'MINTLAYER_NODE_RPC_PASSWORD',
  'MINTLAYER_WALLET_RPC_USER',
  'MINTLAYER_WALLET_RPC_PASS',
  'MINTLAYER_WALLET_RPC_PASSWORD',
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

function parseX509DnAttributes(subject: string): Array<{ key: string; value: string }> {
  const attrs: Array<{ key: string; value: string }> = [];
  // Split RFC 4514 DN fields cleanly respecting quoted values (e.g., O="Mintlayer, Inc.")
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < subject.length; i += 1) {
    const ch = subject[i];
    if (ch === '"' && subject[i - 1] !== '\\') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ',' && !inQuotes) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim().toUpperCase();
    const rawVal = part.slice(eqIdx + 1).trim();
    const value = rawVal.replace(/^"(.*)"$/, '$1').trim();
    if (key && value) {
      attrs.push({ key, value });
    }
  }
  return attrs;
}

function dnFieldMatchesPublisher(fieldValue: string, expected: string): boolean {
  const val = fieldValue.trim().toLowerCase();
  const exp = expected.trim().toLowerCase();
  if (!val || !exp) return false;
  if (val === exp) return true;
  // Anchored prefix + word boundary (e.g. "Mintlayer", "Mintlayer Foundation", "ML-PoolOps")
  // Rejects unanchored phishing substrings such as "Fake-Mintlayer" or "NotMintlayer Inc."
  const escaped = exp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}(?:\\s|,|$)`).test(val);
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

  // M19: Match strictly against parsed CN / O Distinguished Name fields with anchored boundaries
  const dnAttrs = parseX509DnAttributes(cleanSubject);
  const identityValues = dnAttrs
    .filter((a) => a.key === 'CN' || a.key === 'O')
    .map((a) => a.value);

  if (pinnedPublisher) {
    const matchedPinned =
      identityValues.length > 0
        ? identityValues.some((v) => dnFieldMatchesPublisher(v, pinnedPublisher))
        : dnFieldMatchesPublisher(cleanSubject, pinnedPublisher);
    if (!matchedPinned) {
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

  const matchesDefault = identityValues.some((val) =>
    EXPECTED_AUTHENTICODE_PUBLISHER_PATTERNS.some((pattern) =>
      dnFieldMatchesPublisher(val, pattern)
    )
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

function parseAuthenticodePowerShellOutput(
  out: string,
  expectedIdentity?: { publisher?: string; thumbprint?: string }
): AuthenticodeVerificationResult {
  const trimmed = String(out || '').trim();
  if (trimmed.startsWith('VALID:') && trimmed.length > 6) {
    const payload = trimmed.slice(6).trim();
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
    reason: `Running binary is not Authenticode-signed (${trimmed || 'NotSigned'}).`,
  };
}

const AUTHENTICODE_PS_SCRIPT =
  '$sig = Get-AuthenticodeSignature -LiteralPath $env:ML_SIG_TARGET; ' +
  'if ($sig -and $sig.Status -eq "Valid" -and $sig.SignerCertificate -and $sig.SignerCertificate.Subject) { ' +
  'Write-Output ("VALID:" + $sig.SignerCertificate.Thumbprint + "|" + $sig.SignerCertificate.Subject) } ' +
  'else { Write-Output ("INVALID:" + $(if ($sig) { $sig.Status } else { "Missing" })) }';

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
    const out = execFileSync(
      resolveWindowsSystem32Exe(path.win32.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
      ['-NoProfile', '-NonInteractive', '-Command', AUTHENTICODE_PS_SCRIPT],
      {
        encoding: 'utf8',
        timeout: 4_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: buildEmbeddedServerEnv(process.env, { ML_SIG_TARGET: path.resolve(exePath) }),
      }
    ).trim();
    return parseAuthenticodePowerShellOutput(out, expectedIdentity);
  } catch {
    return {
      verified: false,
      reason: 'Unable to verify Windows Authenticode signature (failing closed).',
    };
  }
}

/**
 * M19: Non-blocking async Authenticode signature check used at startup so PowerShell never
 * blocks Electron's main thread for up to 4 seconds before creating the BrowserWindow.
 */
export async function verifyRunningBinaryAuthenticodeSignatureAsync(
  exePath: string = process.execPath,
  isPackagedRuntime: boolean = app?.isPackaged ?? false,
  expectedIdentity?: { publisher?: string; thumbprint?: string }
): Promise<AuthenticodeVerificationResult> {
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
  return await new Promise<AuthenticodeVerificationResult>((resolve) => {
    try {
      execFile(
        resolveWindowsSystem32Exe(path.win32.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
        ['-NoProfile', '-NonInteractive', '-Command', AUTHENTICODE_PS_SCRIPT],
        {
          encoding: 'utf8',
          timeout: 4_000,
          windowsHide: true,
          env: buildEmbeddedServerEnv(process.env, { ML_SIG_TARGET: path.resolve(exePath) }),
        },
        (err, stdout) => {
          if (err) {
            resolve({
              verified: false,
              reason: 'Unable to verify Windows Authenticode signature (failing closed).',
            });
            return;
          }
          resolve(parseAuthenticodePowerShellOutput(stdout || '', expectedIdentity));
        }
      );
    } catch {
      resolve({
        verified: false,
        reason: 'Unable to verify Windows Authenticode signature (failing closed).',
      });
    }
  });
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
let sessionEndPromise: Promise<void> | null = null;
let ibdAbortGuardActive = false;
let shownTrayBalloon = false;
let serverRestartAttempts = 0;
let serverRestartWindowStart = 0;
let serverRestartInProgress = false;
const currentOperatingMode: 'mainnet' = 'mainnet';
let stakingActiveForPowerGuard = false;
let lastStakingExplicitSyncAtMs = 0;
const STAKING_EXPLICIT_SYNC_STALE_MS = 60_000;
let lastLoginItemError: string | null = null;
let webRtcHardened = false;
let cspInterceptorAttached = false;
let powerMonitorHooksAttached = false;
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

// H24: Never allocate Mintlayer Core daemon ports (3030 node RPC, 3031 P2P, 3034 wallet RPC) to the desktop HUD
export const RESERVED_MINTLAYER_DAEMON_PORTS = new Set<number>([3030, 3031, 3034]);

export async function findFreeLoopbackPort(preferred: number): Promise<number> {
  for (let p = preferred; p < preferred + 40; p += 1) {
    if (RESERVED_MINTLAYER_DAEMON_PORTS.has(p)) continue;
    if (await probePortOpen(p)) return p;
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const ephemeralPort = await bindEphemeralLoopbackPort();
    if (
      ephemeralPort !== null &&
      ephemeralPort > 0 &&
      !RESERVED_MINTLAYER_DAEMON_PORTS.has(ephemeralPort)
    ) {
      return ephemeralPort;
    }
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

  const integrity = verifyUnpackedServerIntegrity(serverEntry, app.isPackaged);
  if (!integrity.ok) {
    backendIntegrityFailed = true;
    console.error('[ML-PoolOps] CRITICAL backend integrity check failed:', integrity.error);
    if (app.isPackaged) {
      if (app.isReady()) {
        dialog.showErrorBox(
          'ML-PoolOps Integrity Check Failed',
          `${integrity.error || 'The unpacked backend bundle failed SHA-256 verification.'}\n\nPlease reinstall ML-PoolOps from an official verified release.`
        );
      }
      isQuitting = true;
      teardownCompleted = true;
      app.exit(1);
    }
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
    // M19: Treat ANY backend exit (including code === 0) while the desktop app is NOT quitting as unexpected
    const unexpectedExit = !isQuitting && !teardownCompleted;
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
  if (isQuitting || teardownCompleted || serverRestartInProgress || backendIntegrityFailed) return;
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
      if (backendIntegrityFailed) {
        return;
      }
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
    void wipeSensitiveClipboardNow(false);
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

async function syncOperatingModeFromBackend(timeoutMs = 1_500): Promise<'mainnet'> {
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
        liveDaemonWallet?: { stakingStatus?: unknown };
        daemonManager?: { ibdShutdownInProgress?: unknown };
      };
      // H7: Clear IBD abort guard as soon as backend confirms LMDB flush completed
      if (ibdAbortGuardActive && data?.daemonManager?.ibdShutdownInProgress === false) {
        ibdAbortGuardActive = false;
      }
      let needsTrayRebuild = false;
      // M19: Resume main-process PowerGuard polling fallback if renderer hasn't synced within 60s
      const rendererSyncFresh =
        lastStakingExplicitSyncAtMs > 0 &&
        Date.now() - lastStakingExplicitSyncAtMs < STAKING_EXPLICIT_SYNC_STALE_MS;
      if (!rendererSyncFresh) {
        const derivedStaking = data?.liveDaemonWallet?.stakingStatus === 'staking';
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
    // Keep last known staking state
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
        void postLocalApi('/api/config-sync/redetect');
        showMainWindow();
      },
    },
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
    if (parsed.port !== '') return false;
    return ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

let activeSensitiveClipSha256: string | null = null;
let sensitiveClipTimer: ReturnType<typeof setTimeout> | null = null;
let downloadGuardAttached = false;

export interface PersistedClipboardGuard {
  sha256: string;
  expiresAtMs: number;
}

function getClipGuardPath(): string {
  return path.join(resolveIsolatedUserDataDir(), 'clip-guard.json');
}

function persistClipGuardState(
  sha256: string,
  expiresAtMs: number,
  filePath: string = getClipGuardPath()
): void {
  let tmpPath: string | null = null;
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    // P-10: Persist ONLY SHA-256 hash + expiry timestamp (never plaintext secret) so a crash/force-kill
    // leaves a deterministic marker that is swept on the very next launch.
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({ sha256, expiresAtMs }, null, 2),
      { encoding: 'utf8', mode: 0o600 }
    );
    fs.renameSync(tmpPath, filePath);
    tmpPath = null;
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Non-fatal
      }
    }
  }
}

function readPersistedClipGuardState(
  filePath: string = getClipGuardPath()
): PersistedClipboardGuard | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      sha256?: unknown;
      expiresAtMs?: unknown;
    };
    const sha256 = typeof raw?.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
    const expiresAtMs = typeof raw?.expiresAtMs === 'number' ? raw.expiresAtMs : NaN;
    if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
      return null;
    }
    return { sha256, expiresAtMs };
  } catch {
    return null;
  }
}

function clearPersistedClipGuardState(filePath: string = getClipGuardPath()): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Non-fatal
  }
}

export async function sweepPersistedSensitiveClipboardOnBoot(deps?: {
  guardPath?: string;
  readText?: () => Promise<string> | string;
  clear?: () => void;
  nowMs?: () => number;
  scheduleWipe?: (delayMs: number, sha256: string) => void;
}): Promise<{ action: 'none' | 'wiped' | 'rearmed' | 'cleared_stale' }> {
  const guardPath = deps?.guardPath ?? getClipGuardPath();
  const guard = readPersistedClipGuardState(guardPath);
  if (!guard) {
    return { action: 'none' };
  }
  const readText = deps?.readText ?? (() => clipboard.readText());
  const clearClip = deps?.clear ?? (() => clipboard.clear());
  const nowMs = deps?.nowMs ?? (() => Date.now());
  try {
    const current = await readText();
    const currentSha = sha256HexDigest(typeof current === 'string' ? current : '');
    if (currentSha !== guard.sha256) {
      clearPersistedClipGuardState(guardPath);
      return { action: 'cleared_stale' };
    }
    const remainingMs = guard.expiresAtMs - nowMs();
    if (remainingMs <= 0) {
      clearClip();
      clearPersistedClipGuardState(guardPath);
      return { action: 'wiped' };
    }
    const boundedDelay = Math.min(MAX_CLIPBOARD_TTL_MS, Math.max(1_000, remainingMs));
    if (deps?.scheduleWipe) {
      deps.scheduleWipe(boundedDelay, guard.sha256);
    } else {
      activeSensitiveClipSha256 = guard.sha256;
      if (sensitiveClipTimer !== null) {
        clearTimeout(sensitiveClipTimer);
      }
      sensitiveClipTimer = setTimeout(() => {
        void wipeSensitiveClipboardNow(false);
      }, boundedDelay);
      sensitiveClipTimer.unref();
    }
    return { action: 'rearmed' };
  } catch {
    // Do not delete guard file if clipboard read transiently failed on boot
    return { action: 'none' };
  }
}

function sha256HexDigest(val: string): string {
  return crypto.createHash('sha256').update(val, 'utf8').digest('hex');
}

const MAX_CLIPBOARD_WIPE_RETRIES = 5;

async function wipeSensitiveClipboardNow(
  unconditional = false,
  opts?: { expectedSha256?: string | null; retryAttempt?: number }
): Promise<void> {
  if (sensitiveClipTimer !== null) {
    clearTimeout(sensitiveClipTimer);
    sensitiveClipTimer = null;
  }
  const targetSha = opts?.expectedSha256 || activeSensitiveClipSha256;
  const retryAttempt = opts?.retryAttempt ?? 0;

  try {
    if (unconditional) {
      clipboard.clear();
      activeSensitiveClipSha256 = null;
      clearPersistedClipGuardState();
      return;
    }
    if (!targetSha) return;
    const current = await clipboard.readText();
    if (typeof current === 'string' && sha256HexDigest(current) === targetSha) {
      clipboard.clear();
    }
    if (!opts?.expectedSha256 || opts.expectedSha256 === activeSensitiveClipSha256) {
      activeSensitiveClipSha256 = null;
      clearPersistedClipGuardState();
    }
  } catch {
    if (unconditional) {
      try {
        clipboard.clear();
      } catch {
        // Non-fatal
      }
      activeSensitiveClipSha256 = null;
      clearPersistedClipGuardState();
      return;
    }
    // M17: On transient Windows OpenClipboard contention, DO NOT lose activeSensitiveClipSha256;
    // retry up to 5 times so the secret is still wiped once the lock clears.
    if (targetSha && retryAttempt < MAX_CLIPBOARD_WIPE_RETRIES) {
      sensitiveClipTimer = setTimeout(() => {
        void wipeSensitiveClipboardNow(false, {
          expectedSha256: targetSha,
          retryAttempt: retryAttempt + 1,
        });
      }, 1_000);
      sensitiveClipTimer.unref();
    } else if (!opts?.expectedSha256 || opts.expectedSha256 === activeSensitiveClipSha256) {
      activeSensitiveClipSha256 = null;
      clearPersistedClipGuardState();
    }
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
  persistGuardPath?: string;
}

export async function writeClipboardHardened(
  text: string,
  sensitive: boolean,
  ttlMs = 30_000,
  deps?: ClipboardWriteDependencies,
  opts?: { allowCloudSync?: boolean }
): Promise<HardenedClipboardWriteResult> {
  const expectedSha = sha256HexDigest(text);
  const effectivePlatform = deps?.platform ?? process.platform;
  const writeItems = deps?.writeItems ?? ((items: ClipboardItem[]) => clipboard.write(items));
  const writeText = deps?.writeText ?? ((val: string) => clipboard.writeText(val));
  const readText = deps?.readText ?? (() => clipboard.readText());
  const clearClip = deps?.clear ?? (() => clipboard.clear());
  const createItem =
    deps?.createClipboardItem ?? ((data: Record<string, Blob>) => new ClipboardItem(data));
  const secretCheck = detectSecretClipboardPayload(text);
  const isSensitivePayload = sensitive || secretCheck.isSecret;
  // Strict allowlist: whenever a payload is sensitive (either caller-flagged or secret-detected),
  // Windows Cloud Clipboard / Win+V sync is unconditionally hard-blocked UNLESS the payload is
  // strictly a standalone 3-minute single-use mlpo_pair_ pairing URI/token (never seeds, passwords,
  // private keys, vault JSON, 6-digit codes, or mlpo_live_ Bearer tokens).
  const allowCloudSync =
    Boolean(opts?.allowCloudSync) && (!isSensitivePayload || isCloudSyncAllowedPairingPayload(text));

  try {
    if (isSensitivePayload && !allowCloudSync && effectivePlatform === 'win32') {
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
      if (!deps) {
        persistClipGuardState(actualSha, Date.now() + boundedTtl);
      } else if (deps.persistGuardPath) {
        persistClipGuardState(actualSha, Date.now() + boundedTtl, deps.persistGuardPath);
      }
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
    const isNativePasswordField = params.formControlType === 'input-password';
    // M17 + P-5: Inspect hit-tested element & activeElement for BOTH explicit BIP-39 recovery textareas
    // (`data-allow-secret-paste="true"`) AND revealed password/passphrase inputs (`data-secret-input="password"`)
    // so Cut/Copy stay disabled even when the visibility eye toggle flips type="password" to type="text".
    let isExplicitSecretPasteField = false;
    let isExplicitSecretPasswordField = false;
    if (params.isEditable) {
      const clickX = Number.isFinite(params.x) ? Math.round(params.x) : -1;
      const clickY = Number.isFinite(params.y) ? Math.round(params.y) : -1;
      try {
        const probe = (await contents.executeJavaScript(
          `(() => {
            const matchesAttr = (node, selector) =>
              Boolean(node && typeof node.closest === 'function' && node.closest(selector));
            const activeEl = document.activeElement;
            const hitEl = ${clickX} >= 0 && ${clickY} >= 0 ? document.elementFromPoint(${clickX}, ${clickY}) : null;
            return {
              allowSecretPaste:
                matchesAttr(activeEl, '[data-allow-secret-paste="true"]') ||
                matchesAttr(hitEl, '[data-allow-secret-paste="true"]'),
              secretPassword:
                matchesAttr(activeEl, '[data-secret-input="password"]') ||
                matchesAttr(hitEl, '[data-secret-input="password"]'),
            };
          })()`
        )) as { allowSecretPaste?: boolean; secretPassword?: boolean } | null;
        isExplicitSecretPasteField = Boolean(probe?.allowSecretPaste);
        isExplicitSecretPasswordField = Boolean(probe?.secretPassword);
      } catch {
        isExplicitSecretPasteField = false;
        isExplicitSecretPasswordField = false;
      }
      if (contents.isDestroyed()) return;
    }
    const isPasswordField = isNativePasswordField || isExplicitSecretPasswordField;
    const secretCheck = hasClipboardText
      ? detectSecretClipboardPayload(clipText)
      : { isSecret: false, cloudSyncForbidden: false };
    const shouldBlockClipboardPaste = (check: { isSecret: boolean; cloudSyncForbidden?: boolean }): boolean => {
      if (isExplicitSecretPasteField) return false;
      if (isPasswordField) {
        // P-5: Inside password/passphrase inputs, allow normal passwords from password managers,
        // but block pasting 12-24 word recovery seeds, private keys, .mlvault JSON, or live tokens.
        return Boolean(check.isSecret && check.cloudSyncForbidden);
      }
      return Boolean(check.isSecret);
    };
    const selectionText = typeof params.selectionText === 'string' ? params.selectionText : '';
    const selectionIsSecret =
      selectionText.length > 0 &&
      (detectSecretClipboardPayload(selectionText).isSecret || isExplicitSecretPasteField);

    const pasteItem: MenuItemConstructorOptions = shouldBlockClipboardPaste(secretCheck)
      ? {
          label: isPasswordField
            ? 'Paste Blocked (Do Not Paste Seed / Private Key Into Password Field)'
            : 'Paste Blocked (Recovery Phrase / Private Key)',
          enabled: false,
        }
      : {
          label: 'Paste',
          accelerator: 'CmdOrCtrl+V',
          enabled: params.editFlags.canPaste || hasClipboardText,
          click: () => {
            void (async () => {
              if (contents.isDestroyed()) return;
              if (!isExplicitSecretPasteField) {
                try {
                  const latest = await clipboard.readText();
                  const latestCheck = detectSecretClipboardPayload(
                    typeof latest === 'string' ? latest : ''
                  );
                  if (shouldBlockClipboardPaste(latestCheck)) {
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
            click: () => {
              // M17: Route secret Cut through hardened clipboard-history exclusion + 30s auto-wipe
              if (selectionText && selectionIsSecret) {
                void writeClipboardHardened(selectionText, true).then((res) => {
                  if (res.ok && !contents.isDestroyed()) {
                    contents.delete();
                  }
                }).catch(() => {});
              } else {
                contents.cut();
              }
            },
          },
          {
            label: 'Copy',
            accelerator: 'CmdOrCtrl+C',
            enabled: !isPasswordField && params.editFlags.canCopy,
            click: () => {
              // M17: Route secret Copy through hardened clipboard-history exclusion + 30s auto-wipe
              if (selectionText && selectionIsSecret) {
                void writeClipboardHardened(selectionText, true).catch(() => {});
              } else {
                contents.copy();
              }
            },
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
              Boolean(selectionText.length > 0) ||
              params.editFlags.canCopy,
            click: () => {
              // M17: Always route selected text through writeClipboardHardened so secrets
              // copied via right-click get Win+V exclusion + 30s auto-wipe
              if (selectionText) {
                void writeClipboardHardened(selectionText, selectionIsSecret).catch(() => {});
              } else if (params.editFlags.canCopy) {
                contents.copy();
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
    title: 'ML-PoolOps — Mintlayer Pool Orchestrator',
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

  // WebRTC IP leak hardening: disable non-proxied UDP candidates
  applyWebRtcHardening(mainWindow.webContents);

  // Enforce strict origin-scoped CSP across exact activeServerOrigin or static file:// fallback
  attachStrictCspHeaders();

  // P-6 defense-in-depth: if a recovery .txt ever triggers Chromium download handling, force Save-As
  // with dontAddToRecent instead of silently writing plaintext secrets into OneDrive-synced Downloads.
  if (!downloadGuardAttached && typeof session.defaultSession?.on === 'function') {
    downloadGuardAttached = true;
    session.defaultSession.on('will-download', (_event, item) => {
      try {
        const fname = typeof item?.getFilename === 'function' ? item.getFilename() : '';
        if (/^ml-poolops-hot-wallet-recovery.*\.txt$/i.test(fname)) {
          item.setSaveDialogOptions({
            title: 'Save Hot Wallet Recovery Backup (Prefer Offline / USB Drive)',
            defaultPath: sanitizeRecoveryExportFilename(fname),
            filters: [{ name: 'Recovery Backup (.txt)', extensions: ['txt'] }],
            properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
          });
        }
      } catch {
        // Non-fatal
      }
    });
  }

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
      // H7: Store promise so before-quit coordinates with session-end instead of racing teardown
      sessionEndPromise = (async () => {
        try {
          await wipeSensitiveClipboardNow(false);
          await emitDesktopPowerEvent('shutdown', 12_000);
        } finally {
          sessionEndPromise = null;
        }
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

// H5: NEVER pass `/T` to taskkill.exe — detached Mintlayer daemons spawned by DaemonManager
// retain InheritedFromUniqueProcessId === backendPid on Windows, so `/T` would force-kill
// node-daemon.exe / wallet-rpc-daemon.exe even during "Quit HUD (Keep Daemons)" and risk LMDB corruption.
function forceTerminateBackendProcessOnly(proc: UtilityProcess): void {
  const pid = proc.pid;
  if (process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      execFileSync(resolveWindowsSystem32Exe('taskkill.exe'), ['/PID', String(pid), '/F'], {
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
  timeoutMs = 6_000,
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
        forceTerminateBackendProcessOnly(proc);
      }
      finish();
    }, timeoutMs);

    proc.once('exit', finish);
    proc.once('error', finish);

    if (!waitGracefullyBeforeKill) {
      forceTerminateBackendProcessOnly(proc);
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
    let abortedForIbdFlush = false;
    let shutdownResult: SafeShutdownResult = buildFallbackShutdownResult(
      mode,
      mode === 'stop_staking_and_daemons'
        ? 'Embedded backend did not confirm daemon shutdown.'
        : 'HUD closed; Mintlayer daemons were left running.'
    );
    try {
      await wipeSensitiveClipboardNow(false);
      // Ask embedded backend to execute explicit shutdown mode ('hud_only' vs 'stop_staking_and_daemons'),
      // await in-flight transactions, flush state, close HTTP server, and return truthful SafeShutdownResult.
      const httpTimeoutMs =
        mode === 'stop_staking_and_daemons'
          ? ELECTRON_STOP_DAEMONS_HTTP_TIMEOUT_MS
          : ELECTRON_HUD_ONLY_HTTP_TIMEOUT_MS;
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
          ibdFlushStillInProgress: Boolean(d.ibdFlushStillInProgress),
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
      if (shutdownResult.ibdFlushStillInProgress) {
        abortedForIbdFlush = true;
        ibdAbortGuardActive = true;
        showFriendlyWindowsNotice(
          'Mintlayer Node Still Flushing Chainstate',
          'node-daemon.exe is still flushing LMDB blockchain data during Initial Block Download. Quit was cancelled to prevent database corruption — keep Windows powered on until flushing finishes.'
        );
        return shutdownResult;
      }

      ibdAbortGuardActive = false;
      // Clear pending boot-guard flag ONLY after confirming quit is not aborted for IBD LMDB flushing
      const bootState = readBootGuardState();
      writeBootGuardState({
        ...bootState,
        consecutiveFailedBoots: 0,
        pendingHealthCheck: false,
        lastUpdatedAt: new Date().toISOString(),
      });

      applyNativePowerGuard(false);
      // H5: Allow >= 6s so server.ts completes its graceful HTTP close without triggering forced kill
      await stopEmbeddedServerProcess(6_000, true);

      if (trayModeSyncInterval !== null) {
        clearInterval(trayModeSyncInterval);
        trayModeSyncInterval = null;
      }
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
      }
      tray = null;
    } finally {
      lastShutdownResult = shutdownResult;
      if (!abortedForIbdFlush) {
        teardownCompleted = true;
      }
      teardownPromise = null;
    }
    return shutdownResult;
  })();

  return await teardownPromise;
}

async function performSafeQuit(mode: ShutdownMode = 'hud_only'): Promise<SafeShutdownResult> {
  isQuitting = true;
  const result = await runGracefulTeardown(mode);
  if (result.ibdFlushStillInProgress) {
    isQuitting = false;
    showMainWindow();
    return result;
  }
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
  let tmpPath: string | null = null;
  try {
    ensureIsolatedProfileDirs();
    const targetPath = getBootGuardPath();
    // L9: Atomic temp + rename write prevents partial/corrupt boot-guard.json on sudden power loss
    tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, targetPath);
    tmpPath = null;
  } catch {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Non-fatal
      }
    }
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
      `Version ${currentVer} restarted unexpectedly ${failedCount} times. Your wallet data is safe — check System & Settings in the app for diagnostics.`
    );
  }

  // Mark boot healthy after 25 seconds of stable operation — NEVER mark healthy in offline static fallback (L9)
  setTimeout(() => {
    if (activeServerOrigin === null) {
      return;
    }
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

async function initializeAutoUpdaterAsync(): Promise<void> {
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

    let updaterPkg: { autoUpdater?: {
      autoDownload: boolean;
      autoInstallOnAppQuit: boolean;
      checkForUpdates: () => Promise<unknown>;
      on: (event: string, listener: (...args: unknown[]) => void) => void;
    } } | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      updaterPkg = require('electron-updater');
    } catch {
      updaterPkg = null;
    }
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

    const sigCheck = await verifyRunningBinaryAuthenticodeSignatureAsync(
      process.execPath,
      app.isPackaged
    );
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
      (rawInfo: unknown) => {
        const info = (rawInfo && typeof rawInfo === 'object' ? rawInfo : {}) as {
          version?: string;
        };
        const verLabel = info?.version
          ? `v${String(info.version).replace(/^v/i, '')}`
          : 'a newer version';
        showFriendlyWindowsNotice(
          'ML-PoolOps Update Ready',
          `Official signed update ${verLabel} is downloaded and ready. It will apply safely when you restart or close ML-PoolOps — your wallet keys, staking pools, and settings stay untouched.`
        );
      }
    );

    autoUpdater.on('error', (err: unknown) => {
      // Log silently without interrupting the user with repetitive Windows toast notifications
      console.warn('[ML-PoolOps] Background update check skipped:', err instanceof Error ? err.message : String(err));
    });

    const runScheduledUpdateCheck = () => {
      void autoUpdater.checkForUpdates().catch(() => {
        // Non-fatal in offline or dev shells
      });
    };

    setTimeout(() => runScheduledUpdateCheck(), 12_000).unref();

    setInterval(() => runScheduledUpdateCheck(), AUTO_UPDATE_CHECK_INTERVAL_MS).unref();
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
      }
    ) => {
      assertAuthorized(event);
      if (typeof prefs?.minimizeToTrayOnClose === 'boolean') {
        desktopPrefs.minimizeToTrayOnClose = prefs.minimizeToTrayOnClose;
      }
      if (typeof prefs?.stakingActive === 'boolean') {
        stakingActiveForPowerGuard = prefs.stakingActive;
        lastStakingExplicitSyncAtMs = Date.now();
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

  ipcMain.handle('ml-desktop:get-power-status', (event) => {
    assertAuthorized(event);
    return {
      onBattery: readIsOnBatteryPower(),
      systemIdleSeconds: readSystemIdleSeconds(),
    };
  });

  ipcMain.handle('ml-desktop:read-clipboard-safe', async (event, rawKind: unknown) => {
    if (!isAuthorizedIpcSender(event) || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) {
      return { ok: false, value: '', reason: 'Window must be visible to read clipboard.' };
    }
    // Side-by-side Windows Phone Link support: if the user copied in Phone Link and immediately
    // clicked a Paste button inside our visible window before Windows finished focusing Electron,
    // bring focus cleanly rather than silently dropping the paste.
    if (!mainWindow.isFocused()) {
      try {
        mainWindow.focus();
      } catch {
        // Non-fatal
      }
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
        ? { text: payload, sensitive: false, ttlMs: DEFAULT_CLIPBOARD_TTL_MS, allowCloudSync: false }
        : (payload as {
            text?: unknown;
            sensitive?: unknown;
            ttlMs?: unknown;
            allowCloudSync?: unknown;
          } | null) || {};
    const text = typeof obj.text === 'string' ? obj.text : '';
    if (text.length > MAX_CLIPBOARD_TEXT_LEN) {
      return { ok: false, readBackSha256: '' };
    }
    const sensitive = Boolean(obj.sensitive);
    const allowCloudSync = Boolean(obj.allowCloudSync);
    const ttlMs = sanitizeClipboardTtlMs(obj.ttlMs);
    if (text === '') {
      // M17: Conditional wipe only — never wipe unrelated clipboard content copied by the user
      await wipeSensitiveClipboardNow(false);
      return { ok: true, readBackSha256: '' };
    }
    return await writeClipboardHardened(text, sensitive, ttlMs, undefined, { allowCloudSync });
  });

  ipcMain.handle('ml-desktop:clear-clipboard', async (event, opts?: unknown) => {
    assertAuthorized(event);
    const parsed =
      opts && typeof opts === 'object' && !Array.isArray(opts)
        ? (opts as { expectedSha256?: unknown; force?: unknown })
        : {};
    const expectedSha256 =
      typeof parsed.expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(parsed.expectedSha256)
        ? parsed.expectedSha256.toLowerCase()
        : null;
    // M17: Default to hash-guarded conditional clear so auto-wipe timers never erase unrelated user clipboard text
    const unconditional = parsed.force === true;
    await wipeSensitiveClipboardNow(unconditional, { expectedSha256 });
    return { ok: true };
  });

  ipcMain.handle('ml-desktop:quit-safely', async (event, rawMode?: unknown) => {
    assertAuthorized(event);
    const mode = normalizeShutdownMode(rawMode);
    return await performSafeQuit(mode);
  });

  // P-6: Save Hot Wallet Recovery .txt via native Windows "Save As…" dialog with dontAddToRecent
  // so operators explicitly choose an offline/USB location instead of silently writing to synced Downloads.
  ipcMain.handle(
    'ml-desktop:save-recovery-txt',
    async (event, payload: { filename?: unknown; content?: unknown } | null) => {
      assertAuthorized(event);
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: false, error: 'Main window is unavailable.' };
      }
      const content = typeof payload?.content === 'string' ? payload.content : '';
      if (!content || content.length > MAX_RECOVERY_TXT_LEN) {
        return { ok: false, error: 'Recovery backup payload is empty or exceeds size limit.' };
      }
      const cleanName = sanitizeRecoveryExportFilename(payload?.filename);
      const saveRes = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Hot Wallet Recovery Backup (Prefer Offline / Encrypted USB Drive)',
        defaultPath: cleanName,
        filters: [{ name: 'Recovery Backup (.txt)', extensions: ['txt'] }],
        properties: ['showOverwriteConfirmation', 'dontAddToRecent'],
      });
      if (saveRes.canceled || !saveRes.filePath) {
        return { ok: false, cancelled: true };
      }
      const targetPath = saveRes.filePath;
      const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
      let fd: number | null = null;
      try {
        fd = fs.openSync(tmpPath, 'w', 0o600);
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(tmpPath, targetPath);
        return { ok: true, savedPath: targetPath };
      } catch (err) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // Non-fatal
          }
        }
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // Non-fatal
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to write recovery backup file.',
        };
      }
    }
  );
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
    // P-10: Sweep any expired sensitive clipboard payload left behind by an earlier hard crash/kill
    void sweepPersistedSensitiveClipboardOnBoot().catch(() => {});
    registerIpcHandlers();
    armBootCrashLoopGuard();
    // M19: Run Authenticode check asynchronously so PowerShell never stalls window startup
    void initializeAutoUpdaterAsync();
    initializePowerMonitorHooks();
    applyNativePowerGuard(
      evaluateShouldBlockSleep(desktopPrefs.keepPcAwakeWhileStaking, stakingActiveForPowerGuard)
    );
    applyWindowsLoginItem(desktopPrefs.autoResumeAfterReboot);

    try {
      const serverUrl = await startEmbeddedBackendServer();
      if (backendIntegrityFailed) {
        return;
      }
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
    // H7: Honor IBD LMDB flush abort safeguard — verify fresh backend state so quit stays blocked
    // while node-daemon is still flushing, but automatically unlocks once LMDB flush completes.
    isQuitting = true;
    void (async () => {
      if (ibdAbortGuardActive && !teardownPromise) {
        await syncOperatingModeFromBackend(1_000).catch(() => undefined);
        if (ibdAbortGuardActive) {
          isQuitting = false;
          showMainWindow();
          return;
        }
      }
      if (sessionEndPromise) {
        await sessionEndPromise.catch(() => undefined);
      }
      const res = teardownPromise
        ? await teardownPromise
        : await runGracefulTeardown('hud_only');
      if (res.ibdFlushStillInProgress) {
        isQuitting = false;
        showMainWindow();
        return;
      }
      app.quit();
    })();
  });

  app.on('window-all-closed', () => {
    if (!desktopPrefs.minimizeToTrayOnClose || !isTrayAvailable() || isQuitting) {
      void performSafeQuit('hud_only');
    }
  });
}
