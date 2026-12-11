import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import {
  POOLOPS_SSE_EVENT_TYPES,
  type AlertDispatchEvent,
  type AlertNotifierConfig,
  type AlertNotifierConfigUpdatePayload,
  type AlertNotifierProvider,
  type AlertNotifierStatus,
  type AlertTestResult,
  type AuditLogEntry,
} from '../shared/types.ts';
import {
  type PersistedMaintenanceWindow,
  writeJsonAtomically,
} from './userDataStore.ts';
import {
  dpapiProtectUtf8,
  dpapiUnprotectUtf8WithMeta,
} from './vaultCrypto.ts';

/**
 * Out-of-Band Critical Alerting Engine (Webhook / Telegram / Discord)
 *
 * Security & privacy invariants:
 * - Webhook URLs & Telegram bot tokens are sealed at rest with Windows DPAPI (CurrentUser)
 *   under user-only NTFS ACLs (`alert-notifier-secret.json`) and are NEVER returned to the UI.
 * - Strictly HTTPS-only endpoints with SSRF protection (blocks loopback, RFC1918, CGNAT,
 *   link-local/cloud metadata, and ULA targets), `redirect: 'error'`, and bounded timeouts.
 * - Edge-triggered per-event cooldown, maintenance quiet-hours suppression with CRITICAL urgent
 *   override, and strict PII/address/seed/token/balance redaction enabled by default.
 */

export const DEFAULT_ALERT_COOLDOWN_SECONDS = 300;
export const DEFAULT_ALERT_SUBSCRIBED_EVENTS: readonly string[] = [
  'vpn_dropped',
  'clock_drift',
  'low_disk_brake',
  'wallet_locked_after_reboot',
  'power_on_battery',
  'windows_reboot_pending',
  'exposed_rpc_socket',
  'staking_stopped',
  'pool_decommissioned',
];

const VALID_PROVIDERS: readonly AlertNotifierProvider[] = ['none', 'webhook', 'telegram', 'discord'];
const DISCORD_WEBHOOK_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
]);
const TELEGRAM_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{20,128}$/;
const TELEGRAM_CHAT_ID_RE = /^(?:-?\d{3,24}|@[A-Za-z0-9_]{4,64})$/;
const ALLOWED_EVENT_SET = new Set<string>(POOLOPS_SSE_EVENT_TYPES);

// Common non-mnemonic prose function words used to prevent false-positive redaction of normal sentences
const PROSE_FUNCTION_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'your', 'this', 'that', 'have', 'been',
  'will', 'check', 'node', 'wallet', 'staking', 'windows', 'clock', 'disk',
  'please', 'alert', 'detected', 'paused', 'active', 'running', 'service',
]);

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

interface SealedAlertSecretFile {
  schemaVersion: 1;
  updatedAt: string;
  provider: AlertNotifierProvider;
  dpapiProtectedSecretBase64: string | null;
  nonWindowsEnvelope?: {
    algorithm: 'AES-256-GCM';
    saltHex: string;
    ivHex: string;
    authTagHex: string;
    ciphertextHex: string;
  } | null;
}

export interface AlertNotifierOptions {
  userDataDir: string;
  getMaintenanceWindow?: () => PersistedMaintenanceWindow | null;
  log?: LogCallback;
  fetchImpl?: typeof fetch;
  dnsLookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  allowLoopbackForTest?: boolean;
  initialConfig?: Partial<AlertNotifierConfig>;
}

/**
 * Checks whether an IPv4 or IPv6 address belongs to loopback, private, CGNAT,
 * link-local/cloud-metadata, multicast, or unspecified ranges (SSRF targets).
 */
export function isBlockedSsrfIp(rawIp: string, allowLoopbackForTest = false): boolean {
  const clean = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] || '';
  if (!clean) return true;

  // Unwrap IPv4-mapped IPv6
  if (clean.startsWith('::ffff:')) {
    const mappedV4 = clean.slice(7);
    if (net.isIPv4(mappedV4)) {
      return isBlockedSsrfIp(mappedV4, allowLoopbackForTest);
    }
    return true;
  }

  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 127) return !allowLoopbackForTest; // 127.0.0.0/8 loopback
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 IETF
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (net.isIPv6(clean)) {
    if (clean === '::1') return !allowLoopbackForTest;
    if (clean === '::') return true;
    const firstSeg = clean.split(':')[0] || '';
    const firstVal = firstSeg ? Number.parseInt(firstSeg, 16) : 0;
    if (!Number.isFinite(firstVal)) return true;
    if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }

  return true;
}

/**
 * Validates an HTTPS webhook URL against SSRF, credential injection, and provider rules.
 */
export function validateWebhookEndpointUrl(
  rawUrl: string,
  opts?: { provider?: 'webhook' | 'discord'; allowLoopbackForTest?: boolean }
): { ok: boolean; normalizedUrl?: string; error?: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, error: 'Webhook URL must be a non-empty HTTPS URL (<= 2048 chars).' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL is malformed.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS webhook endpoints (https://) are permitted.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded URL credentials (user:pass@) are forbidden.' };
  }

  const hostLower = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostLower) {
    return { ok: false, error: 'Webhook URL must specify a valid hostname.' };
  }

  const allowLoopback = opts?.allowLoopbackForTest === true;
  if (
    hostLower === 'localhost' ||
    hostLower.endsWith('.localhost') ||
    hostLower.endsWith('.local') ||
    hostLower.endsWith('.internal') ||
    hostLower.endsWith('.home.arpa')
  ) {
    if (!(allowLoopback && (hostLower === 'localhost' || hostLower === '127.0.0.1'))) {
      return { ok: false, error: 'Local/internal webhook hostnames are blocked for SSRF protection.' };
    }
  }

  if (net.isIP(hostLower) !== 0 && isBlockedSsrfIp(hostLower, allowLoopback)) {
    return {
      ok: false,
      error: 'Private, loopback, link-local, or reserved IP webhook targets are blocked for SSRF protection.',
    };
  }

  if (opts?.provider === 'discord' && !allowLoopback) {
    if (!DISCORD_WEBHOOK_HOSTS.has(hostLower) || !parsed.pathname.startsWith('/api/webhooks/')) {
      return {
        ok: false,
        error: 'Discord provider requires an official https://discord.com/api/webhooks/... URL.',
      };
    }
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export function validateAlertSecretInput(
  provider: AlertNotifierProvider,
  rawSecret: string,
  opts?: { allowLoopbackForTest?: boolean; telegramChatId?: string }
): { ok: boolean; normalizedSecret?: string; error?: string } {
  const trimmed = String(rawSecret || '').trim();
  if (provider === 'none') {
    return { ok: true, normalizedSecret: '' };
  }
  if (!trimmed) {
    return { ok: false, error: 'A webhook URL or bot token is required for the selected alert provider.' };
  }
  if (provider === 'webhook') {
    const res = validateWebhookEndpointUrl(trimmed, {
      provider: 'webhook',
      allowLoopbackForTest: opts?.allowLoopbackForTest,
    });
    return res.ok ? { ok: true, normalizedSecret: res.normalizedUrl } : { ok: false, error: res.error };
  }
  if (provider === 'discord') {
    const res = validateWebhookEndpointUrl(trimmed, {
      provider: 'discord',
      allowLoopbackForTest: opts?.allowLoopbackForTest,
    });
    return res.ok ? { ok: true, normalizedSecret: res.normalizedUrl } : { ok: false, error: res.error };
  }
  if (provider === 'telegram') {
    if (!TELEGRAM_TOKEN_RE.test(trimmed)) {
      return {
        ok: false,
        error: 'Telegram bot token format is invalid (expected <digits>:<alphanumeric_token>).',
      };
    }
    if (opts?.telegramChatId && !TELEGRAM_CHAT_ID_RE.test(opts.telegramChatId.trim())) {
      return {
        ok: false,
        error: 'Telegram chat ID format is invalid (expected numeric chat ID or @channel).',
      };
    }
    return { ok: true, normalizedSecret: trimmed };
  }
  return { ok: false, error: 'Unsupported alert provider.' };
}

/**
 * Pure strict PII/secret/address/balance redactor for outbound out-of-band alerts.
 * Scrubs Mintlayer Bech32m addresses (`mtc1...`, `mpool1...`, `mdelg1...`, etc.),
 * Companion/Bearer/Telegram tokens, webhook URLs, numbered/12+ word seed phrases,
 * numeric ML/USD balances, and local OS file paths.
 */
export function redactAlertText(rawText: string, redactAddressesAndBalances = true): string {
  let out = String(rawText || '');
  if (!out) return '';

  // ALWAYS scrub tokens, webhook URLs, local paths, and obvious secret fields even if balance redaction is off
  out = out
    .replace(/\bmlpo_(?:live|pair)_[0-9a-f]+\b/gi, '[redacted-token]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [redacted-token]')
    .replace(/\b\d{5,15}:[A-Za-z0-9_-]{20,128}\b/g, '[redacted-bot-token]')
    .replace(/https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\S+/gi, '[redacted-webhook]')
    .replace(/(?:mnemonic|seed\s*phrase|passphrase|private\s*key|secret)\s*[:=]\s*[^\r\n;,}]+/gi, '[redacted-secret]')
    // Numbered seed lists (e.g. "1. abandon 2. anchor 3. arch 4. atlas ...")
    .replace(/(?:\b\d{1,2}\s*[.):-]\s*[a-z]{3,12}\b[\s,;\r\n]*){4,}/gi, '[redacted-seed] ')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '[redacted-path]')
    .replace(/\/(?:Users|home|var|etc|tmp|opt|mnt)\/[^\s"'<>|]+/gi, '[redacted-path]');

  // Scrub unnumbered 12+ consecutive lowercase seed-word runs (without touching normal prose sentences)
  out = out.replace(/\b(?:[a-z]{3,10}\s+){11,}[a-z]{3,10}\b/g, (match) => {
    const words = match.trim().split(/\s+/);
    const proseHits = words.filter((w) => PROSE_FUNCTION_WORDS.has(w)).length;
    if (proseHits >= 2) {
      return match;
    }
    return '[redacted-seed]';
  });

  if (redactAddressesAndBalances) {
    out = out
      .replace(/\b(?:mtc|tmt)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{10,}\b/gi, '[redacted-address]')
      .replace(/\bmpool1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{10,}\b/gi, '[redacted-pool]')
      .replace(/\bmdelg1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{10,}\b/gi, '[redacted-delegation]')
      .replace(
        /\b(?:mmltk|mordr|mvrfpk|mptc|mpkc)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{10,}\b/gi,
        '[redacted-id]'
      )
      .replace(/\b\d[\d,]*(?:\.\d+)?\s*(?:simML|ML|USD)\b/g, '[redacted-amount]')
      .replace(/\$\s*\d[\d,]*(?:\.\d+)?\b/g, '[redacted-usd]');
  }

  return out.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Pure quiet-hours check supporting both daytime ranges (e.g. 02:00..05:00)
 * and midnight-wrapping ranges (e.g. 22:00..06:00).
 */
export function isWithinQuietHours(
  window: { enabled: boolean; startHour: number; endHour: number } | null | undefined,
  nowDate: Date = new Date()
): boolean {
  if (!window || !window.enabled) return false;
  const start = window.startHour;
  const end = window.endHour;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > 23 ||
    end < 0 ||
    end > 23 ||
    start === end
  ) {
    return false;
  }
  const hour = nowDate.getHours();
  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

/**
 * Pure suppression check for maintenance-window quiet hours with CRITICAL urgent override.
 */
export function shouldSuppressAlertByQuietHours(
  event: AlertDispatchEvent,
  config: Pick<AlertNotifierConfig, 'respectQuietHours' | 'urgentOverrideQuietHours'>,
  quietWindow: { enabled: boolean; startHour: number; endHour: number } | null | undefined,
  nowDate: Date = new Date()
): boolean {
  if (!config.respectQuietHours) return false;
  if (!isWithinQuietHours(quietWindow, nowDate)) return false;
  const isCriticalOrUrgent = event.severity === 'CRITICAL' || event.urgent === true;
  if (isCriticalOrUrgent && config.urgentOverrideQuietHours) {
    return false;
  }
  return true;
}

/**
 * Pure per-event cooldown evaluator.
 */
export function evaluateAlertCooldown(
  lastSentByKey: Map<string, number>,
  eventKey: string,
  cooldownSeconds: number,
  nowMs: number = Date.now()
): { allowed: boolean; remainingSeconds: number } {
  const clampedCooldown = Math.max(0, Math.min(86_400, Math.round(cooldownSeconds)));
  if (clampedCooldown === 0) {
    return { allowed: true, remainingSeconds: 0 };
  }
  const prevMs = lastSentByKey.get(eventKey);
  if (prevMs === undefined) {
    return { allowed: true, remainingSeconds: 0 };
  }
  const elapsedMs = nowMs - prevMs;
  const windowMs = clampedCooldown * 1000;
  if (elapsedMs < windowMs) {
    return {
      allowed: false,
      remainingSeconds: Math.max(1, Math.ceil((windowMs - elapsedMs) / 1000)),
    };
  }
  return { allowed: true, remainingSeconds: 0 };
}

function sanitizeNotifierError(raw: unknown, fallback: string): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : '';
  const cleaned = redactAlertText(text, false)
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 220) : fallback;
}

function deriveNonWindowsAlertKey(saltHex: string, userDataDir: string): Buffer {
  if (process.platform === 'win32') {
    throw new Error('Non-DPAPI alert secret derivation is forbidden on Windows.');
  }
  let username = 'local-user';
  try {
    username = os.userInfo().username || 'local-user';
  } catch {
    username = process.env.USER || process.env.USERNAME || 'local-user';
  }
  const seed = `ml-poolops-alert-v1:${os.hostname()}:${username}:${path.resolve(userDataDir)}`;
  return crypto.scryptSync(seed, Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
}

function sealSecretNonWindows(
  secret: string,
  userDataDir: string
): NonNullable<SealedAlertSecretFile['nonWindowsEnvelope']> {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const iv = crypto.randomBytes(12);
  const key = deriveNonWindowsAlertKey(saltHex, userDataDir);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from('ml-poolops.alert-secret.v1', 'utf8'));
    const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return {
      algorithm: 'AES-256-GCM',
      saltHex,
      ivHex: iv.toString('hex'),
      authTagHex: cipher.getAuthTag().toString('hex'),
      ciphertextHex: encrypted.toString('hex'),
    };
  } finally {
    key.fill(0);
  }
}

function unsealSecretNonWindows(
  env: NonNullable<SealedAlertSecretFile['nonWindowsEnvelope']>,
  userDataDir: string
): string | null {
  if (process.platform === 'win32') return null;
  const key = deriveNonWindowsAlertKey(env.saltHex, userDataDir);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.ivHex, 'hex'));
    decipher.setAAD(Buffer.from('ml-poolops.alert-secret.v1', 'utf8'));
    decipher.setAuthTag(Buffer.from(env.authTagHex, 'hex'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(env.ciphertextHex, 'hex')),
      decipher.final(),
    ]);
    try {
      return dec.toString('utf8');
    } finally {
      dec.fill(0);
    }
  } catch {
    return null;
  } finally {
    key.fill(0);
  }
}

function normalizeSubscribedEvents(events: unknown): string[] {
  if (!Array.isArray(events)) return [...DEFAULT_ALERT_SUBSCRIBED_EVENTS];
  const filtered = Array.from(
    new Set(
      events
        .map((e) => String(e || '').trim().toLowerCase())
        .filter((e) => ALLOWED_EVENT_SET.has(e))
    )
  );
  return filtered;
}

export class AlertNotifier {
  private readonly userDataDir: string;
  private readonly secretFilePath: string;
  private readonly getMaintenanceWindow?: () => PersistedMaintenanceWindow | null;
  private readonly log?: LogCallback;
  private readonly fetchImpl: typeof fetch;
  private readonly dnsLookupImpl?: AlertNotifierOptions['dnsLookupImpl'];
  private readonly allowLoopbackForTest: boolean;

  private config: AlertNotifierConfig;
  private sealedSecretInMemory: string | null = null;
  private lastSentAt: string | null = null;
  private lastError: string | null = null;
  private lastEventType: string | null = null;
  private suppressedByQuietHoursCount = 0;
  private suppressedByCooldownCount = 0;
  private readonly cooldownByEvent = new Map<string, number>();

  constructor(options: AlertNotifierOptions) {
    this.userDataDir = path.resolve(options.userDataDir);
    this.secretFilePath = path.join(this.userDataDir, 'alert-notifier-secret.json');
    this.getMaintenanceWindow = options.getMaintenanceWindow;
    this.log = options.log;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.dnsLookupImpl = options.dnsLookupImpl;
    this.allowLoopbackForTest = options.allowLoopbackForTest === true;

    const init = options.initialConfig;
    this.config = {
      enabled: init?.enabled === true,
      provider:
        init?.provider && VALID_PROVIDERS.includes(init.provider) ? init.provider : 'none',
      configuredSecretSaved: false,
      telegramChatId:
        typeof init?.telegramChatId === 'string' ? init.telegramChatId.trim().slice(0, 64) : '',
      cooldownSeconds:
        typeof init?.cooldownSeconds === 'number' && Number.isFinite(init.cooldownSeconds)
          ? Math.max(0, Math.min(86_400, Math.round(init.cooldownSeconds)))
          : DEFAULT_ALERT_COOLDOWN_SECONDS,
      respectQuietHours: init?.respectQuietHours !== false,
      urgentOverrideQuietHours: init?.urgentOverrideQuietHours !== false,
      redactAddressesAndBalances: init?.redactAddressesAndBalances !== false,
      subscribedEvents:
        init?.subscribedEvents !== undefined
          ? normalizeSubscribedEvents(init.subscribedEvents)
          : [...DEFAULT_ALERT_SUBSCRIBED_EVENTS],
    };

    this.loadSealedSecretFromDisk();
  }

  private loadSealedSecretFromDisk(): void {
    try {
      if (!fs.existsSync(this.secretFilePath)) {
        this.sealedSecretInMemory = null;
        this.config.configuredSecretSaved = false;
        return;
      }
      const parsed = JSON.parse(
        fs.readFileSync(this.secretFilePath, 'utf8')
      ) as Partial<SealedAlertSecretFile>;
      if (!parsed || parsed.schemaVersion !== 1) return;

      if (process.platform === 'win32') {
        if (
          typeof parsed.dpapiProtectedSecretBase64 === 'string' &&
          parsed.dpapiProtectedSecretBase64.trim().length > 0
        ) {
          const unsealed = dpapiUnprotectUtf8WithMeta(parsed.dpapiProtectedSecretBase64);
          if (unsealed && unsealed.value) {
            this.sealedSecretInMemory = unsealed.value;
            this.config.configuredSecretSaved = true;
            if (unsealed.usedLegacyNullEntropy) {
              this.persistSealedSecretToDisk(unsealed.value, this.config.provider);
            }
            return;
          }
        }
        // Fail closed on win32 if DPAPI blob missing or unreadable
        this.sealedSecretInMemory = null;
        this.config.configuredSecretSaved = false;
      } else if (parsed.nonWindowsEnvelope) {
        const dec = unsealSecretNonWindows(parsed.nonWindowsEnvelope, this.userDataDir);
        if (dec) {
          this.sealedSecretInMemory = dec;
          this.config.configuredSecretSaved = true;
        }
      }
    } catch {
      this.sealedSecretInMemory = null;
      this.config.configuredSecretSaved = false;
    }
  }

  private persistSealedSecretToDisk(secret: string, provider: AlertNotifierProvider): boolean {
    if (process.platform === 'win32') {
      const dpapiBlob = dpapiProtectUtf8(secret);
      if (!dpapiBlob) {
        // Fail closed on Windows: never write plaintext webhook URL/token to disk
        return false;
      }
      const payload: SealedAlertSecretFile = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        provider,
        dpapiProtectedSecretBase64: dpapiBlob,
        nonWindowsEnvelope: null,
      };
      return writeJsonAtomically(this.secretFilePath, payload, 'alert-notifier-secret.json');
    }

    const payload: SealedAlertSecretFile = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      provider,
      dpapiProtectedSecretBase64: null,
      nonWindowsEnvelope: sealSecretNonWindows(secret, this.userDataDir),
    };
    return writeJsonAtomically(this.secretFilePath, payload, 'alert-notifier-secret.json');
  }

  private clearSealedSecret(): void {
    this.sealedSecretInMemory = null;
    this.config.configuredSecretSaved = false;
    try {
      if (fs.existsSync(this.secretFilePath)) {
        fs.unlinkSync(this.secretFilePath);
      }
    } catch {
      // non-fatal
    }
  }

  public hasConfiguredSecret(): boolean {
    return Boolean(this.sealedSecretInMemory && this.sealedSecretInMemory.length > 0);
  }

  /**
   * Returns strictly sanitized status for the HUD & API — NEVER exposes raw URL or bot token!
   */
  public getStatus(): AlertNotifierStatus {
    return {
      enabled: this.config.enabled,
      provider: this.config.provider,
      configuredSecretSaved: this.hasConfiguredSecret(),
      telegramChatId: this.config.telegramChatId || '',
      cooldownSeconds: this.config.cooldownSeconds,
      respectQuietHours: this.config.respectQuietHours,
      urgentOverrideQuietHours: this.config.urgentOverrideQuietHours,
      redactAddressesAndBalances: this.config.redactAddressesAndBalances,
      subscribedEvents: [...this.config.subscribedEvents],
      lastSentAt: this.lastSentAt,
      lastError: this.lastError,
      lastEventType: this.lastEventType,
      suppressedByQuietHoursCount: this.suppressedByQuietHoursCount,
      suppressedByCooldownCount: this.suppressedByCooldownCount,
    };
  }

  /**
   * Exports non-secret preferences suitable for persisting in `user-profile.json`.
   */
  public exportPersistedConfig(): Partial<AlertNotifierConfig> {
    return {
      enabled: this.config.enabled,
      provider: this.config.provider,
      configuredSecretSaved: this.hasConfiguredSecret(),
      telegramChatId: this.config.telegramChatId || '',
      cooldownSeconds: this.config.cooldownSeconds,
      respectQuietHours: this.config.respectQuietHours,
      urgentOverrideQuietHours: this.config.urgentOverrideQuietHours,
      redactAddressesAndBalances: this.config.redactAddressesAndBalances,
      subscribedEvents: [...this.config.subscribedEvents],
    };
  }

  public hydratePersistedConfig(prefs?: Partial<AlertNotifierConfig> | null): void {
    if (!prefs || typeof prefs !== 'object') return;
    if (typeof prefs.enabled === 'boolean') this.config.enabled = prefs.enabled;
    if (prefs.provider && VALID_PROVIDERS.includes(prefs.provider)) {
      this.config.provider = prefs.provider;
    }
    if (typeof prefs.telegramChatId === 'string') {
      this.config.telegramChatId = prefs.telegramChatId.trim().slice(0, 64);
    }
    if (typeof prefs.cooldownSeconds === 'number' && Number.isFinite(prefs.cooldownSeconds)) {
      this.config.cooldownSeconds = Math.max(0, Math.min(86_400, Math.round(prefs.cooldownSeconds)));
    }
    if (typeof prefs.respectQuietHours === 'boolean') {
      this.config.respectQuietHours = prefs.respectQuietHours;
    }
    if (typeof prefs.urgentOverrideQuietHours === 'boolean') {
      this.config.urgentOverrideQuietHours = prefs.urgentOverrideQuietHours;
    }
    if (typeof prefs.redactAddressesAndBalances === 'boolean') {
      this.config.redactAddressesAndBalances = prefs.redactAddressesAndBalances;
    }
    if (prefs.subscribedEvents !== undefined) {
      this.config.subscribedEvents = normalizeSubscribedEvents(prefs.subscribedEvents);
    }
    this.loadSealedSecretFromDisk();
  }

  public updateConfig(payload: AlertNotifierConfigUpdatePayload): {
    ok: boolean;
    error?: string;
    status: AlertNotifierStatus;
  } {
    const nextProvider: AlertNotifierProvider =
      payload.provider && VALID_PROVIDERS.includes(payload.provider)
        ? payload.provider
        : this.config.provider;

    const nextTelegramChatId =
      typeof payload.telegramChatId === 'string'
        ? payload.telegramChatId.trim().slice(0, 64)
        : this.config.telegramChatId || '';

    if (
      nextProvider === 'telegram' &&
      nextTelegramChatId &&
      !TELEGRAM_CHAT_ID_RE.test(nextTelegramChatId)
    ) {
      return {
        ok: false,
        error: 'Telegram chat ID format is invalid (expected numeric chat ID or @channel).',
        status: this.getStatus(),
      };
    }

    if (payload.clearSecret === true) {
      this.clearSealedSecret();
    } else if (typeof payload.secretUrlOrToken === 'string' && payload.secretUrlOrToken.trim()) {
      const validation = validateAlertSecretInput(nextProvider, payload.secretUrlOrToken, {
        allowLoopbackForTest: this.allowLoopbackForTest,
        telegramChatId: nextTelegramChatId,
      });
      if (!validation.ok || !validation.normalizedSecret) {
        return {
          ok: false,
          error: validation.error || 'Invalid webhook URL or bot token.',
          status: this.getStatus(),
        };
      }
      const saved = this.persistSealedSecretToDisk(validation.normalizedSecret, nextProvider);
      if (!saved && process.platform === 'win32') {
        return {
          ok: false,
          error:
            'Windows DPAPI sealing failed for alert secret; refused to save plaintext secret to disk.',
          status: this.getStatus(),
        };
      }
      this.sealedSecretInMemory = validation.normalizedSecret;
      this.config.configuredSecretSaved = true;
    }

    if (typeof payload.enabled === 'boolean') this.config.enabled = payload.enabled;
    this.config.provider = nextProvider;
    this.config.telegramChatId = nextTelegramChatId;
    if (typeof payload.cooldownSeconds === 'number' && Number.isFinite(payload.cooldownSeconds)) {
      this.config.cooldownSeconds = Math.max(0, Math.min(86_400, Math.round(payload.cooldownSeconds)));
    }
    if (typeof payload.respectQuietHours === 'boolean') {
      this.config.respectQuietHours = payload.respectQuietHours;
    }
    if (typeof payload.urgentOverrideQuietHours === 'boolean') {
      this.config.urgentOverrideQuietHours = payload.urgentOverrideQuietHours;
    }
    if (typeof payload.redactAddressesAndBalances === 'boolean') {
      this.config.redactAddressesAndBalances = payload.redactAddressesAndBalances;
    }
    if (payload.subscribedEvents !== undefined) {
      this.config.subscribedEvents = normalizeSubscribedEvents(payload.subscribedEvents);
    }

    if (this.config.provider === 'none') {
      this.config.enabled = false;
    }

    this.lastError = null;
    this.log?.(
      'watchdog',
      'Updated Out-of-Band Alerting configuration',
      `Enabled: ${this.config.enabled ? 'ON' : 'OFF'} · Provider: ${this.config.provider} · Secret saved: ${this.hasConfiguredSecret() ? 'Yes (DPAPI-sealed)' : 'No'} · Redaction: ${this.config.redactAddressesAndBalances ? 'ON' : 'OFF'}.`,
      'info'
    );

    return { ok: true, status: this.getStatus() };
  }

  public clearCooldownForEvent(eventType: string): void {
    this.cooldownByEvent.delete(eventType.trim().toLowerCase());
  }

  private async verifyTargetDnsNotSsrf(urlStr: string): Promise<{ ok: boolean; error?: string }> {
    const parsed = new URL(urlStr);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) !== 0) {
      if (isBlockedSsrfIp(hostname, this.allowLoopbackForTest)) {
        return { ok: false, error: 'Target IP is blocked by SSRF policy.' };
      }
      return { ok: true };
    }

    // If a custom mock fetchImpl was injected without a custom DNS lookup, skip real DNS so offline tests work
    if (this.fetchImpl !== globalThis.fetch && !this.dnsLookupImpl) {
      return { ok: true };
    }

    try {
      const records = this.dnsLookupImpl
        ? await this.dnsLookupImpl(hostname)
        : await dns.promises.lookup(hostname, { all: true });
      if (!records || records.length === 0) {
        return { ok: false, error: 'Unable to resolve webhook hostname.' };
      }
      for (const rec of records) {
        if (isBlockedSsrfIp(rec.address, this.allowLoopbackForTest)) {
          return {
            ok: false,
            error: 'Webhook hostname resolved to a private/loopback/link-local IP (SSRF blocked).',
          };
        }
      }
      return { ok: true };
    } catch {
      return { ok: false, error: 'DNS lookup failed for alert destination hostname.' };
    }
  }

  private buildProviderRequest(event: AlertDispatchEvent): {
    ok: boolean;
    url?: string;
    body?: string;
    error?: string;
  } {
    const secret = this.sealedSecretInMemory;
    if (!secret) {
      return { ok: false, error: 'No alert webhook URL or bot token is configured.' };
    }

    const safeTitle = redactAlertText(event.title, this.config.redactAddressesAndBalances).slice(0, 160);
    const safeMessage = redactAlertText(event.message, this.config.redactAddressesAndBalances).slice(0, 1500);
    const timestampIso = event.timestampIso || new Date().toISOString();

    if (this.config.provider === 'webhook') {
      const check = validateWebhookEndpointUrl(secret, {
        provider: 'webhook',
        allowLoopbackForTest: this.allowLoopbackForTest,
      });
      if (!check.ok || !check.normalizedUrl) {
        return { ok: false, error: check.error };
      }
      return {
        ok: true,
        url: check.normalizedUrl,
        body: JSON.stringify({
          source: 'ml-poolops',
          event_type: event.eventType,
          severity: event.severity,
          title: safeTitle,
          message: safeMessage,
          timestamp: timestampIso,
        }),
      };
    }

    if (this.config.provider === 'discord') {
      const check = validateWebhookEndpointUrl(secret, {
        provider: 'discord',
        allowLoopbackForTest: this.allowLoopbackForTest,
      });
      if (!check.ok || !check.normalizedUrl) {
        return { ok: false, error: check.error };
      }
      const color =
        event.severity === 'CRITICAL'
          ? 0xef4444
          : event.severity === 'HIGH'
            ? 0xf59e0b
            : event.severity === 'MEDIUM'
              ? 0x3b82f6
              : 0x10b981;
      return {
        ok: true,
        url: check.normalizedUrl,
        body: JSON.stringify({
          username: 'ML-PoolOps Guard',
          embeds: [
            {
              title: `[${event.severity}] ${safeTitle}`,
              description: safeMessage,
              color,
              timestamp: timestampIso,
              footer: { text: `ML-PoolOps · ${event.eventType}` },
            },
          ],
        }),
      };
    }

    if (this.config.provider === 'telegram') {
      const chatId = (this.config.telegramChatId || '').trim();
      if (!chatId || !TELEGRAM_CHAT_ID_RE.test(chatId)) {
        return { ok: false, error: 'Telegram chat ID is missing or invalid.' };
      }
      if (!TELEGRAM_TOKEN_RE.test(secret)) {
        return { ok: false, error: 'Stored Telegram bot token is invalid.' };
      }
      return {
        ok: true,
        url: `https://api.telegram.org/bot${secret}/sendMessage`,
        body: JSON.stringify({
          chat_id: chatId,
          text: `[ML-PoolOps ${event.severity}] ${safeTitle}\n${safeMessage}\n(${event.eventType} · ${timestampIso})`,
          disable_web_page_preview: true,
        }),
      };
    }

    return { ok: false, error: 'Alert provider is disabled (none).' };
  }

  private async deliverHttpPayload(
    url: string,
    body: string
  ): Promise<{ ok: boolean; error?: string }> {
    const dnsCheck = await this.verifyTargetDnsNotSsrf(url);
    if (!dnsCheck.ok) {
      return { ok: false, error: dnsCheck.error };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'ML-PoolOps-AlertNotifier',
        },
        body,
      });
      if (!res.ok) {
        return { ok: false, error: `Alert endpoint rejected delivery (HTTP ${res.status}).` };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: sanitizeNotifierError(err, 'Alert delivery request failed or timed out.'),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  public async dispatchAlert(
    event: AlertDispatchEvent,
    nowDate: Date = new Date()
  ): Promise<{
    ok: boolean;
    delivered: boolean;
    suppressedReason?: 'disabled' | 'unsubscribed' | 'no_secret' | 'quiet_hours' | 'cooldown';
    error?: string;
  }> {
    if (!this.config.enabled || this.config.provider === 'none') {
      return { ok: true, delivered: false, suppressedReason: 'disabled' };
    }

    const eventKey = String(event.eventType || '').trim().toLowerCase();
    if (
      this.config.subscribedEvents.length > 0 &&
      !this.config.subscribedEvents.includes(eventKey)
    ) {
      return { ok: true, delivered: false, suppressedReason: 'unsubscribed' };
    }

    if (!this.hasConfiguredSecret()) {
      return {
        ok: false,
        delivered: false,
        suppressedReason: 'no_secret',
        error: 'Alerting is enabled but no webhook URL or bot token is saved.',
      };
    }

    const maintenanceWindow = this.getMaintenanceWindow?.() ?? null;
    if (shouldSuppressAlertByQuietHours(event, this.config, maintenanceWindow, nowDate)) {
      this.suppressedByQuietHoursCount += 1;
      return { ok: true, delivered: false, suppressedReason: 'quiet_hours' };
    }

    const nowMs = nowDate.getTime();
    const cd = evaluateAlertCooldown(
      this.cooldownByEvent,
      eventKey,
      this.config.cooldownSeconds,
      nowMs
    );
    if (!cd.allowed) {
      this.suppressedByCooldownCount += 1;
      return { ok: true, delivered: false, suppressedReason: 'cooldown' };
    }

    const built = this.buildProviderRequest(event);
    if (!built.ok || !built.url || !built.body) {
      this.lastError = built.error || 'Failed to prepare alert payload.';
      return { ok: false, delivered: false, error: this.lastError };
    }

    const delivery = await this.deliverHttpPayload(built.url, built.body);
    if (!delivery.ok) {
      this.lastError = delivery.error || 'Alert delivery failed.';
      return { ok: false, delivered: false, error: this.lastError };
    }

    const sentIso = nowDate.toISOString();
    this.cooldownByEvent.set(eventKey, nowMs);
    this.lastSentAt = sentIso;
    this.lastEventType = eventKey;
    this.lastError = null;
    return { ok: true, delivered: true };
  }

  public async sendTestAlert(): Promise<AlertTestResult> {
    if (this.config.provider === 'none') {
      return {
        ok: false,
        delivered: false,
        provider: 'none',
        message: 'Select a provider (Webhook, Telegram, or Discord) and save a secret before sending a test alert.',
        sentAt: null,
        error: 'Alert provider is set to none.',
      };
    }

    const testEvent: AlertDispatchEvent = {
      eventType: 'vpn_dropped',
      severity: 'INFO',
      title: 'ML-PoolOps Alert Pipeline Test',
      message:
        'Test notification from ML-PoolOps PC & VPN Protection Guard. No wallet addresses, seeds, or balances are transmitted.',
      timestampIso: new Date().toISOString(),
    };

    const built = this.buildProviderRequest(testEvent);
    if (!built.ok || !built.url || !built.body) {
      const err = built.error || 'Unable to construct test alert request.';
      this.lastError = err;
      return {
        ok: false,
        delivered: false,
        provider: this.config.provider,
        message: err,
        sentAt: null,
        error: err,
      };
    }

    const delivery = await this.deliverHttpPayload(built.url, built.body);
    if (!delivery.ok) {
      const err = delivery.error || 'Test alert delivery failed.';
      this.lastError = err;
      return {
        ok: false,
        delivered: false,
        provider: this.config.provider,
        message: err,
        sentAt: null,
        error: err,
      };
    }

    const sentAt = new Date().toISOString();
    this.lastSentAt = sentAt;
    this.lastEventType = 'test_alert';
    this.lastError = null;
    this.log?.(
      'watchdog',
      `Out-of-Band test alert delivered (${this.config.provider})`,
      'Verified HTTPS out-of-band alert delivery cleanly.',
      'success'
    );
    return {
      ok: true,
      delivered: true,
      provider: this.config.provider,
      message: `Test alert delivered via ${this.config.provider}.`,
      sentAt,
      error: null,
    };
  }
}
