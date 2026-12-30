import { execFile, execFileSync } from 'child_process';
import crypto from 'crypto';
import dgram from 'dgram';
import dns from 'dns';
import net from 'net';
import path from 'path';
import type {
  AuditLogEntry,
  ClockMeasurementMethod,
  ExposedRpcSocket,
  FirewallRuleStatus,
  FirewallVerificationMethod,
  HostExposureAudit,
  HostNetworkProfile,
  PeerFirewallState,
  PersistedSafeguardsPreferences,
  StakingSafeguardsState,
  TaxLedgerEvent,
  W32TimeServiceStatus,
} from '../shared/types.ts';
import { buildSanitizedChildEnv, resolveSystem32Binary } from './userDataStore.ts';
import { resolveWindowsPowerShellPath } from './dpapi.ts';

/**
 * 24/7 Production Safeguards Module for Windows 11 Mintlayer Staking
 *
 * 1. 1-Click Tax & Accounting CSV Generator (RFC-4180 + spreadsheet formula-safe escaping)
 * 2. Live Peer Refresh (<4 warning) & Async Locale-Safe Windows Firewall Check (`Get-NetFirewallRule`)
 * 3. Real RFC 4330 SNTP Millisecond Clock-Drift Guard (startup + 20m poll, amber >500ms / critical >1,500ms, fail-closed unknown)
 * 4. Honest Local Host Exposure Audit (non-loopback RPC sockets & active Windows network profile)
 */

export const CLOCK_CHECK_INTERVAL_MS = 20 * 60 * 1000; // 20 minutes
export const AMBER_WARNING_DRIFT_MS = 500; // 500 ms early PoS drift warning
export const MAX_ALLOWED_DRIFT_MS = 1_500; // 1,500 ms critical PoS block slot limit
export const MIN_HEALTHY_PEERS = 4;
export const FIREWALL_RULE_NAME = 'ML-PoolOps - Mintlayer node-daemon (P2P In)';
export const NTP_EPOCH_OFFSET_SECONDS = 2_208_988_800; // Seconds from 1900-01-01 to 1970-01-01
export const WINDOWS_TIME_RESYNC_REMEDIATION =
  "Start-Process w32tm -Verb RunAs -ArgumentList '/resync','/force'";

/**
 * H21: Shared PowerShell snippet that determines the effective Windows host network profile
 * (`Private` / `DomainAuthenticated` / `Public` / `Unknown`) across multi-NIC hosts without
 * being fooled by WSL2, Hyper-V, Docker, Loopback, or VPN virtual adapters.
 *
 * Security invariant (fail closed):
 * - Excludes virtual/VPN/loopback adapters (`Virtual -eq $true`, `HardwareInterface -eq $false`,
 *   or matching virtual adapter names/descriptions) and non-Up adapters (both `Status -ne "Up"`
 *   and `InterfaceOperationalStatus -ne 1`, covering the Windows `NetAdapter.Types.ps1xml` case
 *   where an operationally Down adapter evaluates `Status` to `$null`), and NEVER falls back
 *   to excluded virtual/VPN/disconnected adapters when no active physical adapter exists
 *   (reports `Unknown` with `$null` alias instead of a false `Public` alert during transient
 *   Wi-Fi/Ethernet drops).
 * - Excludes transient Windows NLA exact-case `"Identifying..."` handshakes (`Public` without
 *   `Internet` connectivity) during brief reconnects, while failing closed for genuine `Public`
 *   networks (including `Unidentified network`, captive portals, case/whitespace variants like
 *   `IDENTIFYING...`, or an SSID named `Identifying...` with `Internet` connectivity).
 * - If ANY active physical adapter is on the `Public` network profile, reports `Public`
 *   (preventing Public Wi-Fi exposure bypass when another adapter is `Private`, and preferring
 *   a default-routed `Public` adapter if multiple `Public` physical adapters exist).
 * - Prefers active physical adapters carrying a default route (`0.0.0.0/0` or `::/0`).
 *
 * Sets canonical `$activeCat` (`"Public" | "Private" | "DomainAuthenticated" | "Unknown"`)
 * and `$activeAlias` (`string | $null`).
 */
export const WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET = [
  '$ProgressPreference = "SilentlyContinue"',
  '$parseIdx = { param($v) $n = 0; if ($null -ne $v -and [int]::TryParse(([string]$v).Trim(), [System.Globalization.NumberStyles]::None, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $n } else { $null } }',
  '$profiles = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue)',
  '$adaptersByIdx = @{}',
  'foreach ($a in @(Get-NetAdapter -IncludeHidden -ErrorAction SilentlyContinue)) {',
  '  if ($null -eq $a) { continue }',
  '  $aIdx = & $parseIdx $a.ifIndex',
  '  if ($null -eq $aIdx) { $aIdx = & $parseIdx $a.InterfaceIndex }',
  '  if ($null -ne $aIdx) { $adaptersByIdx[$aIdx] = $a }',
  '}',
  '$defaultRouteIdxs = @{}',
  'foreach ($rt in @(Get-NetRoute -DestinationPrefix "0.0.0.0/0","::/0" -ErrorAction SilentlyContinue)) {',
  '  if ($null -eq $rt) { continue }',
  '  $rIdx = & $parseIdx $rt.InterfaceIndex',
  '  if ($null -ne $rIdx) { $defaultRouteIdxs[$rIdx] = $true }',
  '}',
  '$virtualPattern = "(?i)(vEthernet|WSL|Hyper-V|Docker|Loopback|Tailscale|WireGuard|ZeroTier|OpenVPN|TAP-Windows|Wintun|VMware|VirtualBox|Npcap|Bluetooth|Pseudo|Tunnel|Fortinet|Cisco AnyConnect|GlobalProtect|NordLynx|ProtonVPN|ExpressVPN|Mullvad|Surfshark|CyberGhost|Windscribe|CloudflareWARP|Cloudflare WARP|Private Internet Access|IVPN)"',
  '$physicalProfiles = @()',
  'foreach ($p in $profiles) {',
  '  if ($null -eq $p) { continue }',
  '  $idx = & $parseIdx $p.InterfaceIndex',
  '  $ad = if ($null -ne $idx -and $adaptersByIdx.ContainsKey($idx)) { $adaptersByIdx[$idx] } else { $null }',
  '  $aliasStr = [string]$p.InterfaceAlias',
  '  $descStr = if ($ad) { [string]$ad.InterfaceDescription } else { "" }',
  '  $isVirtual = ($aliasStr -match $virtualPattern) -or ($descStr -match $virtualPattern)',
  '  if ($ad) {',
  '    if ($ad.Virtual -eq $true -or $ad.HardwareInterface -eq $false) { $isVirtual = $true }',
  '    $opStatus = & $parseIdx $ad.InterfaceOperationalStatus',
  '    if ($null -ne $opStatus -and $opStatus -ne 1) { continue }',
  '    $statusStr = if ($null -ne $ad.Status) { ([string]$ad.Status).Trim() } else { "" }',
  '    if ($statusStr -ne "" -and $statusStr -ne "Up") { continue }',
  '  }',
  '  if ($isVirtual) { continue }',
  '  $nameRaw = if ($null -ne $p.Name) { [string]$p.Name } else { "" }',
  '  $isPublicCat = ([string]$p.NetworkCategory).Trim() -in @("Public","0")',
  '  $hasInternet = (([string]$p.IPv4Connectivity).Trim() -in @("Internet","4")) -or (([string]$p.IPv6Connectivity).Trim() -in @("Internet","4"))',
  '  if ($nameRaw -ceq "Identifying..." -and $isPublicCat -and -not $hasInternet) { continue }',
  '  $physicalProfiles += $p',
  '}',
  '$publicCands = @($physicalProfiles | Where-Object { ([string]$_.NetworkCategory).Trim() -in @("Public","0") })',
  'if ($publicCands.Count -gt 0) {',
  '  $routedPub = $publicCands | Where-Object { $i = & $parseIdx $_.InterfaceIndex; $null -ne $i -and $defaultRouteIdxs.ContainsKey($i) } | Select-Object -First 1',
  '  $chosenProf = if ($routedPub) { $routedPub } else { $publicCands | Select-Object -First 1 }',
  '} else {',
  '  $routedCand = $physicalProfiles | Where-Object { $i = & $parseIdx $_.InterfaceIndex; $null -ne $i -and $defaultRouteIdxs.ContainsKey($i) } | Select-Object -First 1',
  '  $chosenProf = if ($routedCand) { $routedCand } else { $physicalProfiles | Select-Object -First 1 }',
  '}',
  '$rawCat = if ($chosenProf -and $null -ne $chosenProf.NetworkCategory) { ([string]$chosenProf.NetworkCategory).Trim() } else { "" }',
  '$activeCat = switch ($rawCat) { "0" { "Public"; break } "public" { "Public"; break } "1" { "Private"; break } "private" { "Private"; break } "2" { "DomainAuthenticated"; break } "domainauthenticated" { "DomainAuthenticated"; break } "domain" { "DomainAuthenticated"; break } "" { "Unknown"; break } default { $rawCat } }',
  '$activeAlias = if ($chosenProf -and $null -ne $chosenProf.InterfaceAlias -and ([string]$chosenProf.InterfaceAlias).Trim() -ne "") { ([string]$chosenProf.InterfaceAlias).Trim() } else { $null }',
].join('\n');

export const SNTP_POOL_HOSTS = Object.freeze([
  'time.cloudflare.com',
  'time.google.com',
  'pool.ntp.org',
] as const);

// DNS-independent static IPv4 NTP fallback pools across 3 independent operators
// (queried only when DNS-based SNTP pools fail; avoids single-provider quorum majority)
export const SNTP_IPV4_FALLBACK_HOSTS = Object.freeze([
  '162.159.200.1', // Cloudflare Anycast NTP
  '216.239.35.0', // Google Public NTP (time1.google.com)
  '132.163.96.1', // NIST Stratum-1 NTP (time-a-b.nist.gov)
] as const);

export const W32TM_STRIPCHART_HOST = 'time.cloudflare.com';
export const W32TM_STRIPCHART_IPV4_FALLBACK = '162.159.200.1';
export const W32TM_STRIPCHART_SAMPLES = 3;
export const W32TM_STRIPCHART_PERIOD_SECONDS = 1;
export const W32TM_STRIPCHART_TIMEOUT_MS = 8_000;

// Strict uncached HTTPS fallback allowlist for reference time check (only used if SNTP & w32tm stripchart fail).
// Never include CDN-cached endpoints such as https://api.github.com/ (Cache-Control: public, max-age=60, s-maxage=60),
// whose stale Date headers cause multi-second false-positive PoS critical clock drift alerts.
export const ALLOWED_TIME_CHECK_URLS = Object.freeze([
  'https://api-server.mintlayer.org/api/v2/chain/tip',
  'https://www.google.com/generate_204',
] as const);

export interface Ipv4TimeCheckEndpoint {
  readonly url: string;
  readonly method: 'HEAD' | 'GET';
}

// DNS-independent IPv4-literal uncached HTTPS fallback endpoints (queried only when SNTP, w32tm, and
// hostname HTTPS probes all fail — e.g. during a transient DNS outage when UDP/123 is also blocked).
// https://8.8.8.8/generate_204 returns 204 No Content directly on HEAD;
// https://1.1.1.1/cdn-cgi/trace redirects 302 on HEAD so it uses GET with immediate body cancellation.
export const ALLOWED_IPV4_TIME_CHECK_ENDPOINTS: readonly Ipv4TimeCheckEndpoint[] = Object.freeze([
  Object.freeze({ url: 'https://8.8.8.8/generate_204', method: 'HEAD' }),
  Object.freeze({ url: 'https://1.1.1.1/cdn-cgi/trace', method: 'GET' }),
]);

// Tightened so worst-case HTTP Date uncertainty ±(500 + rtt/2) = ±1,250 ms stays safely inside the 1,500 ms PoS limit.
export const MAX_HTTPS_DATE_PROBE_RTT_MS = 1_500;

const DEFAULT_RPC_PORTS = [3030, 3034] as const;

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

type ContextProvider = () => {
  peerCount: number;
  isNodeSynced: boolean;
  lockedUnbondingPoolCount: number;
  stagingVaultBalanceMl: number;
  unitLabel: string;
  blockHeight: number;
  effectiveMlUsdPrice: number;
  mode: 'mainnet';
  liveWalletRpcConnected?: boolean;
};

export type LivePeerProbeCallback = () => Promise<{
  ok: boolean;
  peerCount?: number | null;
  error?: string | null;
}>;

export interface RawFirewallRuleRecord {
  Name?: string;
  DisplayName?: string;
  Enabled?: boolean | number | string;
  Action?: string | number;
  Direction?: string | number;
  Profile?: string | number;
  LocalPort?: string | string[] | number;
  Protocol?: string | number;
  Program?: string;
}

export interface ParsedFirewallAuditResult {
  firewallRuleStatus: FirewallRuleStatus;
  installerFirewallIncluded: boolean;
  verificationMethod: FirewallVerificationMethod;
  actionVerified: boolean;
  programVerified: boolean;
  portVerified: boolean;
  profiles: string[];
  activeNetworkProfile: HostNetworkProfile;
  publicProfileWarning: boolean;
  summary: string;
}

export interface RawListeningSocketRecord {
  ProcessName?: string;
  OwningProcess?: number;
  LocalAddress?: string;
  LocalPort?: number;
}

export interface ClockProbeMeasurement {
  driftMs: number;
  sourceLabel: string;
  measurementMethod: ClockMeasurementMethod;
  measuredSampleCount: number;
  probeUrl?: string;
}

function normalizeJsonArray<T>(raw: unknown): T[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'object') return [raw as T];
  return [];
}

export function computeMedianNumber(values: number[]): number | null {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) return clean[mid];
  return (clean[mid - 1] + clean[mid]) / 2;
}

/**
 * Builds an RFC 4330 SNTPv4 client request packet (48 bytes).
 * Writes client transmit timestamp into bytes 40..47 so responses can be echo-verified.
 */
export function buildSntpRequestPacket(originateMs: number = Date.now()): Buffer {
  const buf = Buffer.alloc(48, 0);
  // LI = 0 (no warning), VN = 4 (NTPv4), Mode = 3 (client) => 0b00_100_011 = 0x23
  buf[0] = 0x23;
  const secondsSince1900 = Math.floor(originateMs / 1000) + NTP_EPOCH_OFFSET_SECONDS;
  const fracMs = originateMs % 1000;
  const ntpFraction = Math.floor((fracMs / 1000) * 0x100000000) >>> 0;
  buf.writeUInt32BE(secondsSince1900 >>> 0, 40);
  buf.writeUInt32BE(ntpFraction, 44);
  return buf;
}

function readNtpTimestampMs(buf: Buffer, offset: number): number | null {
  if (offset + 8 > buf.length) return null;
  const sec = buf.readUInt32BE(offset);
  const frac = buf.readUInt32BE(offset + 4);
  if (sec === 0 && frac === 0) return null;
  const unixSec = sec - NTP_EPOCH_OFFSET_SECONDS;
  const fracMs = (frac / 0x100000000) * 1000;
  return unixSec * 1000 + fracMs;
}

/**
 * Pure RFC 4330 SNTP response parser.
 * Returns signed `driftMs` = `localClock - referenceClock` (positive means local clock is ahead)
 * with millisecond precision, plus round-trip delay and stratum.
 */
export function parseSntpResponsePacket(
  buf: Buffer,
  t1ClientSendMs: number,
  t4ClientRecvMs: number,
  expectedOriginateBytes?: Buffer
): { driftMs: number; roundTripDelayMs: number; stratum: number } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 48) return null;
  const firstByte = buf[0];
  const leapIndicator = (firstByte >>> 6) & 0x03;
  const mode = firstByte & 0x07;
  const stratum = buf[1];

  // Reject unsynchronized / Kiss-o'-Death packets (LI=3 or stratum 0 or >15) and non-server modes
  if (leapIndicator === 3) return null;
  if (mode !== 4 && mode !== 5) return null;
  if (stratum < 1 || stratum > 15) return null;

  // Echo-verify originate timestamp (bytes 24..31) against client transmit bytes (40..47)
  if (expectedOriginateBytes && expectedOriginateBytes.length === 8) {
    const echoed = buf.subarray(24, 32);
    if (!echoed.equals(expectedOriginateBytes)) {
      return null;
    }
  }

  const t2ServerRecvMs = readNtpTimestampMs(buf, 32);
  const t3ServerTxMs = readNtpTimestampMs(buf, 40);
  if (t2ServerRecvMs === null || t3ServerTxMs === null) return null;

  const roundTripDelayMs = Math.round(t4ClientRecvMs - t1ClientSendMs - (t3ServerTxMs - t2ServerRecvMs));
  if (!Number.isFinite(roundTripDelayMs) || roundTripDelayMs < -500 || roundTripDelayMs > 5000) {
    return null;
  }

  // RFC 4330: theta = ((T2 - T1) + (T3 - T4)) / 2 is (server - client).
  // Negate to report localClock - referenceClock consistently across the app.
  const serverMinusLocal = (t2ServerRecvMs - t1ClientSendMs + (t3ServerTxMs - t4ClientRecvMs)) / 2;
  const driftMs = Math.round(-serverMinusLocal);
  if (!Number.isFinite(driftMs)) return null;

  return {
    driftMs,
    roundTripDelayMs,
    stratum,
  };
}

/**
 * Pure parser for unprivileged `w32tm /stripchart /computer:... /samples:3 /dataonly` output.
 * Handles both `.` and locale `,` decimal separators (e.g. `12:00:01, +00.0145123s` or `12:00:01, -00,0145123s`).
 */
export function parseW32tmStripchartOutput(
  stdout: string
): { driftMs: number; sampleCount: number } | null {
  const lines = String(stdout || '').split(/\r?\n/);
  const offsetsMs: number[] = [];
  for (const line of lines) {
    const match = /,\s*([+-]\d+(?:[.,]\d+)?)s\b/i.exec(line);
    if (!match) continue;
    const normalized = match[1].replace(',', '.');
    const sec = Number.parseFloat(normalized);
    if (!Number.isFinite(sec)) continue;
    // w32tm stripchart reports (target - local); negate for (local - target)
    offsetsMs.push(-sec * 1000);
  }
  const median = computeMedianNumber(offsetsMs);
  if (median === null) return null;
  return {
    driftMs: Math.round(median) || 0,
    sampleCount: offsetsMs.length,
  };
}

/**
 * Pure parser for `w32tm /query /status` output + exit code.
 */
export function parseW32TimeQueryStatus(stdout: string, exitCode: number): W32TimeServiceStatus {
  const combined = String(stdout || '');
  if (/0x80070426|service has not been started/i.test(combined)) {
    return 'stopped';
  }
  if (exitCode === 0 && /stratum|source|leap|last successful|precision/i.test(combined)) {
    return 'running';
  }
  return 'unknown';
}

const STRICT_IMF_FIXDATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;

const IMF_MONTH_INDEX: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

const IMF_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const X_CACHE_STALE_OR_HIT_RE =
  /(?:^|[^a-z])(?:hit|stale|updating|revalidated|expired|refresh[_-]?unmodified)(?:$|[^a-z])|(?:^|[^a-z])(?:refresh|mem|disk|ram|tcp|udp|cache|ims|negative|offline|cf|edge|proxy|cdn)hit(?:$|[^a-z])/i;

function splitHeaderRespectingQuotes(
  raw: string,
  delimiter: ',' | ';'
): { parts: string[]; hasUnclosedQuote: boolean } {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      // Preserve backslash-escape pairs so nested splits (e.g. RFC 9211 ',' then ';') keep quote parity intact
      current += `\\${ch}`;
      escaped = false;
      continue;
    }
    if (inQuotes && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0 || parts.length > 0) {
    parts.push(current);
  }
  return { parts, hasUnclosedQuote: inQuotes || escaped };
}

function parseCacheControlDirectives(raw: string): {
  directives: Array<{ name: string; value: string | null }>;
  malformed: boolean;
} {
  const directives: Array<{ name: string; value: string | null }> = [];
  const len = raw.length;
  let i = 0;
  const isSep = (ch: string): boolean => ch === ',' || /\s/.test(ch);

  while (i < len) {
    while (i < len && isSep(raw[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !isSep(raw[i]) && raw[i] !== '=' && raw[i] !== '"') {
      i += 1;
    }
    const name = raw.slice(nameStart, i).toLowerCase();
    if (!name) {
      return { directives, malformed: true };
    }

    while (i < len && /\s/.test(raw[i])) i += 1;
    if (i >= len || raw[i] !== '=') {
      directives.push({ name, value: null });
      continue;
    }

    i += 1;
    while (i < len && /\s/.test(raw[i])) i += 1;
    if (i >= len || raw[i] === ',') {
      directives.push({ name, value: '' });
      continue;
    }

    if (raw[i] === '"') {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const ch = raw[i];
        if (ch === '\\') {
          i += 1;
          if (i >= len) {
            return { directives, malformed: true };
          }
          val += raw[i];
          i += 1;
          continue;
        }
        if (ch === '"') {
          closed = true;
          i += 1;
          break;
        }
        val += ch;
        i += 1;
      }
      if (!closed) {
        return { directives, malformed: true };
      }
      if (i < len && !isSep(raw[i])) {
        return { directives, malformed: true };
      }
      directives.push({ name, value: val.trim() });
    } else {
      const valStart = i;
      while (i < len && !isSep(raw[i])) {
        if (raw[i] === '"') {
          return { directives, malformed: true };
        }
        i += 1;
      }
      directives.push({ name, value: raw.slice(valStart, i) });
    }
  }

  return { directives, malformed: false };
}

function isPositiveOrMalformedDeltaSeconds(rawVal: string | null): boolean {
  if (rawVal === null || !/^\d+$/.test(rawVal)) return true;
  return /[1-9]/.test(rawVal);
}

function parseZeroOnlyNumericCsvHeader(headerValue: string): boolean {
  const entries = headerValue.split(',');
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed || !/^0+(?:\.0+)?$/.test(trimmed)) {
      return false;
    }
  }
  return true;
}

const STRICT_QUOTED_STRING_RE = /^"(?:\\.|[^"\\])*"$/;
const STRICT_RFC7234_WARNING_ENTRY_RE =
  /^\s*(\d{3})\s+\S+\s+"(?:\\.|[^"\\])*"(?:\s+"(?:\\.|[^"\\])*")?\s*$/;

function hasRfc9211CacheStatusHit(headerValue: string): boolean {
  const itemSplit = splitHeaderRespectingQuotes(headerValue, ',');
  if (itemSplit.hasUnclosedQuote) return true;
  for (const rawItem of itemSplit.parts) {
    const trimmedItem = rawItem.trim();
    if (!trimmedItem) continue;
    const segSplit = splitHeaderRespectingQuotes(trimmedItem, ';');
    if (segSplit.hasUnclosedQuote) return true;
    // Segment 0 is the cache identifier (token or quoted-string); malformed quotes fail closed
    const cacheId = segSplit.parts[0].trim();
    if (!cacheId || (cacheId.includes('"') && !STRICT_QUOTED_STRING_RE.test(cacheId))) {
      return true;
    }
    // Parameters start at segment 1
    for (let i = 1; i < segSplit.parts.length; i += 1) {
      const param = segSplit.parts[i].trim();
      if (!param) continue;
      const eqIdx = param.indexOf('=');
      const key = (eqIdx === -1 ? param : param.slice(0, eqIdx)).trim().toLowerCase();
      const rawVal = eqIdx === -1 ? null : param.slice(eqIdx + 1).trim();
      if (!key || key.includes('"')) {
        return true;
      }
      if (rawVal !== null && rawVal.includes('"') && !STRICT_QUOTED_STRING_RE.test(rawVal)) {
        return true;
      }
      const val = rawVal === null ? null : rawVal.toLowerCase();
      if (key === 'hit' && val !== '?0') {
        return true;
      }
      if (key === 'fwd' && val === 'stale') {
        return true;
      }
    }
  }
  return false;
}

function hasRfc7234StaleCacheWarning(headerValue: string): boolean {
  const split = splitHeaderRespectingQuotes(headerValue, ',');
  if (split.hasUnclosedQuote) return true;
  for (const rawEntry of split.parts) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const match = STRICT_RFC7234_WARNING_ENTRY_RE.exec(trimmed);
    if (!match) {
      // Malformed Warning syntax (e.g. quote-parity spoofing or truncated entry) fails closed
      return true;
    }
    const code = Number.parseInt(match[1], 10);
    if (code >= 110 && code <= 113) {
      return true;
    }
  }
  return false;
}

function parseStrictImfFixdateMs(rawDate: string): number | null {
  const trimmed = rawDate.trim();
  const match = STRICT_IMF_FIXDATE_RE.exec(trimmed);
  if (!match) return null;
  const [, dayName, dayStr, monthStr, yearStr, hourStr, minStr, secStr] = match;
  const day = Number.parseInt(dayStr, 10);
  const monthIdx = IMF_MONTH_INDEX[monthStr];
  const year = Number.parseInt(yearStr, 10);
  const hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  const second = Number.parseInt(secStr, 10);
  if (
    monthIdx === undefined ||
    year < 1970 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const utcMs = Date.UTC(year, monthIdx, day, hour, minute, second);
  if (!Number.isFinite(utcMs)) return null;
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== monthIdx ||
    check.getUTCDate() !== day ||
    IMF_WEEKDAYS[check.getUTCDay()] !== dayName
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Pure parser & cache-staleness validator for HTTPS HEAD `Date` fallback responses.
 * Rejects non-2xx statuses (including 304 Not Modified), any CDN/proxy-cached or stale response
 * (`Age`, `CF-Cache-Status`, `X-Cache`, `X-Proxy-Cache`, RFC 9211 `Cache-Status`, `X-Cache-Hits`,
 * RFC 7234 `Warning` 110..113, RFC 9111 `Cache-Control`, `CDN-Cache-Control`,
 * `Cloudflare-CDN-Cache-Control`, `Surrogate-Control`), non-IMF-fixdate `Date` headers,
 * or high-RTT responses (> 1,500 ms) that cannot reliably verify the 1,500 ms PoS block-slot limit.
 */
export function parseHttpsDateProbeResponse(
  res: { status: number; headers: Pick<Headers, 'get'> },
  t0Ms: number,
  t1Ms: number,
  url: string,
  rttMsOverride?: number
): ClockProbeMeasurement | null {
  if (!Number.isInteger(res.status) || res.status < 200 || res.status >= 300) {
    return null;
  }
  if (!Number.isFinite(t1Ms)) {
    return null;
  }
  const rttMs = rttMsOverride !== undefined ? rttMsOverride : t1Ms - t0Ms;
  if (!Number.isFinite(rttMs) || rttMs < 0 || rttMs > MAX_HTTPS_DATE_PROBE_RTT_MS) {
    return null;
  }

  const ageHeader = res.headers.get('age');
  if (ageHeader !== null && !parseZeroOnlyNumericCsvHeader(ageHeader)) {
    return null;
  }

  const cfCacheStatus = res.headers.get('cf-cache-status');
  if (cfCacheStatus) {
    for (const token of cfCacheStatus.split(',')) {
      if (/^(?:hit|stale|updating|revalidated|expired)$/i.test(token.trim())) {
        return null;
      }
    }
  }

  for (const cacheHeaderName of ['x-cache', 'x-proxy-cache'] as const) {
    const val = (res.headers.get(cacheHeaderName) || '').trim();
    if (val && X_CACHE_STALE_OR_HIT_RE.test(val)) {
      return null;
    }
  }

  const cacheStatusHeader = res.headers.get('cache-status');
  if (cacheStatusHeader && hasRfc9211CacheStatusHit(cacheStatusHeader)) {
    return null;
  }

  const xCacheHits = res.headers.get('x-cache-hits');
  if (xCacheHits !== null && !parseZeroOnlyNumericCsvHeader(xCacheHits)) {
    return null;
  }

  const warningHeader = res.headers.get('warning');
  if (warningHeader && hasRfc7234StaleCacheWarning(warningHeader)) {
    return null;
  }

  const cacheControl = (res.headers.get('cache-control') || '').trim();
  if (cacheControl) {
    const parsedCc = parseCacheControlDirectives(cacheControl);
    if (parsedCc.malformed) {
      return null;
    }
    const { directives } = parsedCc;
    const hasPublic = directives.some((d) => d.name === 'public');
    const hasPrivateOrNoStoreOrNoCache = directives.some(
      (d) =>
        ((d.name === 'no-store' || d.name === 'no-cache') && d.value === null) ||
        (d.name === 'private' && d.value === null && !hasPublic)
    );
    for (const d of directives) {
      if (
        d.name === 's-maxage' ||
        d.name === 'stale-while-revalidate' ||
        d.name === 'stale-if-error'
      ) {
        if (isPositiveOrMalformedDeltaSeconds(d.value)) {
          return null;
        }
      } else if (d.name === 'max-age') {
        if (!hasPrivateOrNoStoreOrNoCache && isPositiveOrMalformedDeltaSeconds(d.value)) {
          return null;
        }
      }
    }
  }

  for (const cdnHeader of [
    'cdn-cache-control',
    'cloudflare-cdn-cache-control',
    'surrogate-control',
  ] as const) {
    const rawCdnCc = (res.headers.get(cdnHeader) || '').trim();
    if (!rawCdnCc) continue;
    const parsedCdnCc = parseCacheControlDirectives(rawCdnCc);
    if (parsedCdnCc.malformed) {
      return null;
    }
    for (const d of parsedCdnCc.directives) {
      if (
        d.name === 'max-age' ||
        d.name === 's-maxage' ||
        d.name === 'stale-while-revalidate' ||
        d.name === 'stale-if-error'
      ) {
        if (isPositiveOrMalformedDeltaSeconds(d.value)) {
          return null;
        }
      }
    }
  }

  const dateHeader = res.headers.get('date');
  if (!dateHeader) {
    return null;
  }
  const remoteMs = parseStrictImfFixdateMs(dateHeader);
  if (remoteMs === null) {
    return null;
  }

  const halfRtt = Math.round(rttMs / 2);
  // M25: HTTP Date headers truncate sub-second precision to whole seconds
  // (mean offset +500 ms). Compensate midpoint so synced clocks do not suffer
  // a systematic +500 ms bias triggering false amber drift warnings.
  const estimatedNow = remoteMs + 500 + halfRtt;
  // Honest unshrunk HTTP Date delta (no artificial 0.15x shrinkage)
  const driftMs = Math.round(t1Ms - estimatedNow);

  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    hostname = '';
  }
  const sourceLabel =
    hostname === 'mintlayer.org' || hostname.endsWith('.mintlayer.org')
      ? 'Mintlayer HTTPS Date Fallback (1s resolution)'
      : hostname === 'google.com' || hostname.endsWith('.google.com')
        ? 'Google HTTPS Date Fallback (1s resolution)'
        : hostname === '1.1.1.1' || hostname === '1.0.0.1'
          ? 'Cloudflare IPv4 HTTPS Date Fallback (1s resolution)'
          : hostname === '8.8.8.8' || hostname === '8.8.4.4'
            ? 'Google IPv4 HTTPS Date Fallback (1s resolution)'
            : 'HTTPS Date Fallback (1s resolution)';

  return {
    driftMs,
    sourceLabel,
    measurementMethod: 'https_date',
    measuredSampleCount: 1,
    probeUrl: url,
  };
}

export function normalizeHostNetworkProfile(rawCategory: unknown): HostNetworkProfile {
  const normalized = String(rawCategory ?? '').trim().toLowerCase();
  if (rawCategory === 0 || normalized === '0' || normalized === 'public') {
    return 'Public';
  }
  if (rawCategory === 1 || normalized === '1' || normalized === 'private') {
    return 'Private';
  }
  if (
    rawCategory === 2 ||
    normalized === '2' ||
    normalized === 'domainauthenticated' ||
    normalized === 'domain'
  ) {
    return 'DomainAuthenticated';
  }
  return 'Unknown';
}

export function isLoopbackSocketAddress(rawAddr: string): boolean {
  const clean = String(rawAddr || '').trim().toLowerCase().split('%')[0] || '';
  if (!clean) return false;
  if (clean === '::1' || clean === 'localhost') return true;
  if (clean.startsWith('127.')) return true;
  if (clean.startsWith('::ffff:127.')) return true;
  return false;
}

/**
 * Pure parser identifying non-loopback listening RPC sockets for Mintlayer daemons
 * (or any process listening on RPC ports 3030 / 3034 on non-loopback addresses).
 */
export function parseExposedRpcSockets(
  rawSockets: RawListeningSocketRecord[],
  targetPorts: readonly number[] = DEFAULT_RPC_PORTS
): ExposedRpcSocket[] {
  const portSet = new Set<number>(targetPorts);
  const exposed: ExposedRpcSocket[] = [];
  const seen = new Set<string>();

  for (const sock of rawSockets || []) {
    const localAddress = String(sock?.LocalAddress || '').trim();
    const localPort = Number(sock?.LocalPort);
    const pid = Number(sock?.OwningProcess) || 0;
    const processName = String(sock?.ProcessName || 'unknown').trim() || 'unknown';
    if (!localAddress || !Number.isInteger(localPort) || localPort <= 0) continue;

    const isMintlayerDaemon = /^(?:node-daemon|wallet-rpc-daemon)(?:\.exe)?$/i.test(processName);
    const isRpcPort = portSet.has(localPort);
    if (!isRpcPort && !(isMintlayerDaemon && localPort !== 3031)) {
      continue;
    }

    if (!isLoopbackSocketAddress(localAddress)) {
      const key = `${processName.toLowerCase()}|${pid}|${localAddress}|${localPort}`;
      if (seen.has(key)) continue;
      seen.add(key);
      exposed.push({
        processName,
        pid,
        localAddress,
        localPort,
      });
    }
  }
  return exposed;
}

function parseFirewallProfiles(rawProfile: string | number | undefined): string[] {
  if (rawProfile === undefined || rawProfile === null) return [];
  if (typeof rawProfile === 'number') {
    if (rawProfile === 0) return ['Any'];
    const out: string[] = [];
    if (rawProfile & 1) out.push('Domain');
    if (rawProfile & 2) out.push('Private');
    if (rawProfile & 4) out.push('Public');
    return out.length > 0 ? out : ['Any'];
  }
  const str = String(rawProfile).trim();
  if (!str) return [];
  if (/^any$/i.test(str) || str === '0') return ['Any'];
  return str
    .split(/[,;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function isRuleEnabled(raw: boolean | number | string | undefined): boolean {
  return raw === true || raw === 1 || String(raw ?? '').trim().toLowerCase() === 'true';
}

function normalizeFirewallAction(raw: string | number | undefined): 'allow' | 'block' | 'other' {
  if (raw === 2 || String(raw ?? '').trim().toLowerCase() === 'allow') return 'allow';
  if (raw === 4 || String(raw ?? '').trim().toLowerCase() === 'block') return 'block';
  return 'other';
}

function ruleMatchesPort(rawPort: string | string[] | number | undefined, expectedPort: number): boolean {
  const target = String(expectedPort);
  const ports = Array.isArray(rawPort)
    ? rawPort.map((p) => String(p).trim())
    : rawPort !== undefined && rawPort !== null
      ? String(rawPort)
          .split(/[,;\s]+/)
          .map((p) => p.trim())
      : [];
  for (const p of ports) {
    if (!p) continue;
    if (p.toLowerCase() === 'any' || p === target) return true;
    const rangeMatch = /^(\d+)-(\d+)$/.exec(p);
    if (rangeMatch) {
      const low = Number.parseInt(rangeMatch[1], 10);
      const high = Number.parseInt(rangeMatch[2], 10);
      if (expectedPort >= low && expectedPort <= high) return true;
    }
  }
  return false;
}

function ruleMatchesNodeProgram(rawProgram: string | undefined): boolean {
  const prog = String(rawProgram || '').trim().toLowerCase();
  if (!prog) return false;
  return prog.endsWith('node-daemon.exe') || prog.includes('\\node-daemon.exe');
}

function profilesCoverPublic(profiles: string[]): boolean {
  return profiles.some((p) => {
    const low = p.toLowerCase();
    return low === 'any' || low === 'public';
  });
}

function profilesCoverActiveProfile(
  profiles: string[],
  activeNetworkProfile: HostNetworkProfile
): boolean {
  // When active profile is Unknown or rule specifies no profile list, fail closed (assume it applies)
  if (activeNetworkProfile === 'Unknown' || profiles.length === 0) return true;
  const target =
    activeNetworkProfile === 'DomainAuthenticated'
      ? 'domain'
      : activeNetworkProfile.toLowerCase();
  return profiles.some((p) => {
    const low = p.toLowerCase();
    return low === 'any' || low === target || (target === 'domain' && low === 'domainauthenticated');
  });
}

/**
 * Pure locale-safe parser for PowerShell `Get-NetFirewallRule` + PortFilter + ApplicationFilter +
 * `Get-NetConnectionProfile` JSON output.
 * Explicitly verifies Enabled, Action (Allow vs Block!), LocalPort (3031), Program (`node-daemon.exe`),
 * and flags `publicProfileWarning` when active Windows profile is Public without Public rule coverage.
 */
export function parseFirewallAuditJson(
  rawJson: string,
  expectedRuleName: string = FIREWALL_RULE_NAME,
  expectedPort = 3031
): ParsedFirewallAuditResult {
  const emptyUnverified: ParsedFirewallAuditResult = {
    firewallRuleStatus: 'unverified',
    installerFirewallIncluded: false,
    verificationMethod: 'unverified',
    actionVerified: false,
    programVerified: false,
    portVerified: false,
    profiles: [],
    activeNetworkProfile: 'Unknown',
    publicProfileWarning: false,
    summary: 'Windows Firewall rule state could not be parsed.',
  };

  const trimmed = String(rawJson || '').trim();
  if (!trimmed) return emptyUnverified;

  let parsed: { rules?: unknown; activeProfile?: unknown };
  try {
    const obj = JSON.parse(trimmed) as unknown;
    if (Array.isArray(obj)) {
      parsed = { rules: obj, activeProfile: 'Unknown' };
    } else if (obj && typeof obj === 'object') {
      const rec = obj as Record<string, unknown>;
      if ('rules' in rec || 'activeProfile' in rec) {
        parsed = rec as { rules?: unknown; activeProfile?: unknown };
      } else {
        parsed = { rules: [obj], activeProfile: 'Unknown' };
      }
    } else {
      return emptyUnverified;
    }
  } catch {
    return emptyUnverified;
  }

  const activeNetworkProfile = normalizeHostNetworkProfile(parsed.activeProfile);
  const rules = normalizeJsonArray<RawFirewallRuleRecord>(parsed.rules);
  const expectedLower = expectedRuleName.toLowerCase();

  const relevantEnabledRules = rules.filter((r) => {
    if (!isRuleEnabled(r.Enabled)) return false;
    const dir = String(r.Direction ?? 'Inbound').trim().toLowerCase();
    if (dir && dir !== 'inbound' && dir !== '1') return false;
    const displayMatch = String(r.DisplayName || '').trim().toLowerCase() === expectedLower;
    const nameMatch = String(r.Name || '').trim().toLowerCase() === expectedLower;
    const portMatch = ruleMatchesPort(r.LocalPort, expectedPort);
    const progMatch = ruleMatchesNodeProgram(r.Program);
    return displayMatch || nameMatch || (portMatch && progMatch) || portMatch || progMatch;
  });

  // Check enabled Block rules FIRST — an enabled Block rule overrides Allow rules in Windows Firewall!
  // M25: Ignore UDP/ICMP-only rules and rules whose Profile does not apply to the active Windows profile
  // (e.g. a Public-only or UDP-only block rule does not block Private-LAN TCP 3031).
  const blockingRule = relevantEnabledRules.find((r) => {
    if (normalizeFirewallAction(r.Action) !== 'block') return false;
    const proto = String(r.Protocol ?? 'Any').trim().toLowerCase();
    if (proto && proto !== 'tcp' && proto !== '6' && proto !== 'any') return false;
    const ruleProfiles = parseFirewallProfiles(r.Profile);
    if (!profilesCoverActiveProfile(ruleProfiles, activeNetworkProfile)) return false;
    const portMatch = ruleMatchesPort(r.LocalPort, expectedPort);
    const progMatch = ruleMatchesNodeProgram(r.Program);
    const nameMatch = String(r.DisplayName || '').trim().toLowerCase() === expectedLower;
    return nameMatch || progMatch || portMatch;
  });

  if (blockingRule) {
    const profiles = parseFirewallProfiles(blockingRule.Profile);
    return {
      firewallRuleStatus: 'block_rule_detected',
      installerFirewallIncluded: false,
      verificationMethod: 'powershell_netfirewall',
      actionVerified: false,
      programVerified: ruleMatchesNodeProgram(blockingRule.Program),
      portVerified: ruleMatchesPort(blockingRule.LocalPort, expectedPort),
      profiles,
      activeNetworkProfile,
      publicProfileWarning: activeNetworkProfile === 'Public',
      summary: `Enabled Windows Firewall BLOCK rule detected ("${blockingRule.DisplayName || blockingRule.Name || 'Unknown'}") blocking Mintlayer P2P (TCP ${expectedPort} / node-daemon.exe).`,
    };
  }

  // Evaluate enabled Allow rules (prefer exact Mintlayer rule name or node-daemon.exe + TCP 3031)
  const allowRules = relevantEnabledRules.filter((r) => {
    if (normalizeFirewallAction(r.Action) !== 'allow') return false;
    const proto = String(r.Protocol ?? 'TCP').trim().toLowerCase();
    if (proto && proto !== 'tcp' && proto !== '6' && proto !== 'any') return false;
    return ruleMatchesPort(r.LocalPort, expectedPort);
  });

  const bestAllow =
    allowRules.find(
      (r) =>
        String(r.DisplayName || '').trim().toLowerCase() === expectedLower &&
        ruleMatchesNodeProgram(r.Program)
    ) ??
    allowRules.find((r) => ruleMatchesNodeProgram(r.Program)) ??
    allowRules.find((r) => String(r.DisplayName || '').trim().toLowerCase() === expectedLower) ??
    allowRules[0] ??
    null;

  if (!bestAllow) {
    return {
      firewallRuleStatus: 'needs_check',
      installerFirewallIncluded: false,
      verificationMethod: 'powershell_netfirewall',
      actionVerified: false,
      programVerified: false,
      portVerified: false,
      profiles: [],
      activeNetworkProfile,
      publicProfileWarning: activeNetworkProfile === 'Public',
      summary: `No enabled Allow Windows Firewall rule found for Mintlayer P2P TCP ${expectedPort}.`,
    };
  }

  const profiles = parseFirewallProfiles(bestAllow.Profile);
  const programVerified = ruleMatchesNodeProgram(bestAllow.Program);
  const portVerified = ruleMatchesPort(bestAllow.LocalPort, expectedPort);
  const actionVerified = normalizeFirewallAction(bestAllow.Action) === 'allow';
  const publicProfileWarning =
    activeNetworkProfile === 'Public' && !profilesCoverPublic(profiles);

  return {
    firewallRuleStatus: actionVerified && portVerified ? 'verified' : 'needs_check',
    installerFirewallIncluded:
      String(bestAllow.DisplayName || '').trim().toLowerCase() === expectedLower &&
      actionVerified &&
      portVerified,
    verificationMethod: 'powershell_netfirewall',
    actionVerified,
    programVerified,
    portVerified,
    profiles,
    activeNetworkProfile,
    publicProfileWarning,
    summary: publicProfileWarning
      ? `Allow rule "${bestAllow.DisplayName || expectedRuleName}" verified for TCP ${expectedPort} (${profiles.join(', ')}), but active network profile is Public — inbound P2P may be blocked until Public profile is included.`
      : `Windows Firewall Allow rule "${bestAllow.DisplayName || expectedRuleName}" verified (TCP ${expectedPort}${programVerified ? ', node-daemon.exe' : ''}${profiles.length ? `, profiles: ${profiles.join(', ')}` : ''}).`,
  };
}

/**
 * Legacy synchronous Windows Firewall helper retained strictly for backward-compatible callers.
 * StakingSafeguardsManager uses async PowerShell `Get-NetFirewallRule` (locale-safe, non-blocking)
 * and only falls back to async `netsh.exe` if PowerShell fails.
 */
export function detectWindowsFirewallRuleConfigured(): boolean {
  if (process.platform !== 'win32') {
    return false;
  }
  const netshExe = resolveSystem32Binary('netsh.exe');
  try {
    const out = execFileSync(
      netshExe,
      ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`],
      {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: buildSanitizedChildEnv(),
      }
    );
    const hasRuleName = out.includes(FIREWALL_RULE_NAME);
    const isEnabled = /Enabled:\s*Yes/i.test(out);
    const isAllow = /Action:\s*Allow/i.test(out);
    const isBlock = /Action:\s*Block/i.test(out);
    return hasRuleName && isEnabled && isAllow && !isBlock;
  } catch {
    return false;
  }
}

/**
 * RFC-4180 CSV cell escaping with spreadsheet formula-injection neutralization.
 * Prefixes values starting with =, +, -, @, |, tab, CR/LF (or whitespace before formula operators)
 * with a leading single quote while preserving clean numeric strings such as "-12.50".
 */
export function escapeSafeCsvCell(raw: string | number | null | undefined): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const isCleanSignedNumber = /^[+-]?\d+(?:\.\d+)?$/.test(str);
  const trimmedStart = str.replace(/^[\s\uFEFF\u00A0]+/, '');
  const isFormulaTrigger =
    !isCleanSignedNumber &&
    (/^[=+\-@|\t\r\n]/.test(str) || /^[=+\-@|]/.test(trimmedStart));
  const neutralized = isFormulaTrigger ? `'${str}` : str;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

function safeCsvFixed(value: unknown, digits: number): string {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return num.toFixed(digits);
}

export function buildTaxLedgerCsv(events: TaxLedgerEvent[]): string {
  const headers = [
    'Timestamp (UTC)',
    'Event Type',
    'Pool / Source',
    'Amount (ML)',
    'Unit',
    'Historical ML Price (USD)',
    'Historical Value (USD)',
    'Network Fee (ML)',
    'Destination Address',
    'Block Height',
    'Transaction Hash',
    'Accounting Notes',
  ];

  // M14: Defensively coerce numeric/string fields so a malformed row never crashes CSV generation
  const rows = events.map((ev) =>
    [
      typeof ev.timestamp === 'string' ? ev.timestamp : '',
      typeof ev.eventType === 'string' ? ev.eventType : '',
      typeof ev.poolLabel === 'string' ? ev.poolLabel : '',
      safeCsvFixed(ev.mlAmount, 6),
      typeof ev.unit === 'string' ? ev.unit : 'ML',
      safeCsvFixed(ev.usdPriceAtEvent, 4),
      safeCsvFixed(ev.usdValueAtEvent, 2),
      safeCsvFixed(ev.feeMl, 6),
      typeof ev.destinationAddress === 'string' ? ev.destinationAddress : '',
      typeof ev.blockHeight === 'number' && Number.isFinite(ev.blockHeight) ? ev.blockHeight : 0,
      typeof ev.txHash === 'string' ? ev.txHash : '',
      typeof ev.notes === 'string' ? ev.notes : '',
    ]
      .map(escapeSafeCsvCell)
      .join(',')
  );

  return [headers.map(escapeSafeCsvCell).join(','), ...rows].join('\r\n');
}

export function querySingleSntpHost(
  host: string,
  timeoutMs = 3000,
  port = 123,
  signal?: AbortSignal
): Promise<{ driftMs: number; roundTripDelayMs: number; host: string } | null> {
  if (signal?.aborted) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    let sock: dgram.Socket | null = null;
    const onAbort = () => finish(null);
    const finish = (val: { driftMs: number; roundTripDelayMs: number; host: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (sock) {
        try {
          sock.close();
        } catch {
          // ignore
        }
        sock = null;
      }
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    const sendSntpToIp = (ipAddress: string) => {
      if (settled) return;
      try {
        sock = dgram.createSocket('udp4');
        const t1SendMs = Date.now();
        const reqPacket = buildSntpRequestPacket(t1SendMs);
        const expectedOriginate = Buffer.from(reqPacket.subarray(40, 48));

        sock.once('error', () => finish(null));
        sock.on('message', (msg, rinfo) => {
          if (rinfo.address !== ipAddress || rinfo.port !== port) return;
          const t4RecvMs = Date.now();
          const parsed = parseSntpResponsePacket(msg, t1SendMs, t4RecvMs, expectedOriginate);
          if (parsed) {
            finish({
              driftMs: parsed.driftMs,
              roundTripDelayMs: parsed.roundTripDelayMs,
              host,
            });
          }
        });

        sock.send(reqPacket, 0, reqPacket.length, port, ipAddress, (err) => {
          if (err) finish(null);
        });
      } catch {
        finish(null);
      }
    };

    // Bypass OS DNS completely for IPv4-literal NTP fallback hosts
    if (net.isIPv4(host)) {
      sendSntpToIp(host);
      return;
    }

    // M25: Resolve DNS BEFORE capturing t1SendMs so async DNS latency does not inject -D/2 clock skew
    dns.lookup(host, { family: 4 }, (dnsErr, ipAddress) => {
      if (settled) return;
      if (dnsErr || !ipAddress) {
        finish(null);
        return;
      }
      sendSntpToIp(ipAddress);
    });
  });
}

export async function querySntpPools(
  probeHost: (
    host: string,
    timeoutMs?: number
  ) => Promise<{ driftMs: number; roundTripDelayMs: number; host: string } | null> = querySingleSntpHost,
  isDisposed?: () => boolean
): Promise<ClockProbeMeasurement | null> {
  if (isDisposed?.()) return null;
  const results = await Promise.all(SNTP_POOL_HOSTS.map((host) => probeHost(host, 3000)));
  const valid = results.filter(
    (r): r is { driftMs: number; roundTripDelayMs: number; host: string } => r !== null
  );
  if (valid.length > 0) {
    const median = computeMedianNumber(valid.map((v) => v.driftMs));
    if (median !== null) {
      return {
        driftMs: Math.round(median),
        sourceLabel: `RFC 4330 SNTP UDP/123 (${valid.length}/${SNTP_POOL_HOSTS.length} pools: ${valid.map((v) => v.host).join(', ')})`,
        measurementMethod: 'sntp',
        measuredSampleCount: valid.length,
      };
    }
  }

  if (isDisposed?.()) return null;

  // Fallback to static IPv4 anycast NTP servers so transient DNS stalls do not trigger false offline alerts
  const ipv4Results = await Promise.all(SNTP_IPV4_FALLBACK_HOSTS.map((ip) => probeHost(ip, 3000)));
  const ipv4Valid = ipv4Results.filter(
    (r): r is { driftMs: number; roundTripDelayMs: number; host: string } => r !== null
  );
  if (ipv4Valid.length === 0) return null;
  const ipv4Median = computeMedianNumber(ipv4Valid.map((v) => v.driftMs));
  if (ipv4Median === null) return null;
  return {
    driftMs: Math.round(ipv4Median),
    sourceLabel: `RFC 4330 SNTP UDP/123 IPv4 fallback (${ipv4Valid.length}/${SNTP_IPV4_FALLBACK_HOSTS.length}: ${ipv4Valid.map((v) => v.host).join(', ')})`,
    measurementMethod: 'sntp',
    measuredSampleCount: ipv4Valid.length,
  };
}

export function buildW32tmStripchartArgs(target: string): string[] {
  return [
    '/stripchart',
    `/computer:${target}`,
    `/samples:${W32TM_STRIPCHART_SAMPLES}`,
    `/period:${W32TM_STRIPCHART_PERIOD_SECONDS}`,
    '/dataonly',
  ];
}

const RESOLVED_IPV4_NTP_BRACKET_RE =
  /\[(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d):123\]/;

export interface W32tmStripchartTargetResult {
  measurement: ClockProbeMeasurement | null;
  stdout: string;
  stderr: string;
  errMessage: string | undefined;
}

export function shouldFallbackW32tmToIpLiteral(
  stdout: string,
  stderr: string,
  errMessage?: string
): boolean {
  const out = String(stdout || '');
  const combined = `${out}\n${String(stderr || '')}\n${String(errMessage || '')}`;
  if (/0x80072af9|0x80072afc|no such host|wsahost_not_found|wsatry_again/i.test(combined)) {
    return true;
  }
  // Locale-independent check: once w32tm resolves the target hostname to IPv4, it prints `[a.b.c.d:123]`.
  // Fall back to the static IPv4 literal if DNS failed/hung OR only resolved an unreachable IPv6 address
  // (e.g. VPN IPv6 leak blocking).
  return !RESOLVED_IPV4_NTP_BRACKET_RE.test(out);
}

export function queryW32tmStripchartTargetAsync(
  target: string,
  signal?: AbortSignal
): Promise<W32tmStripchartTargetResult> {
  if (signal?.aborted) {
    return Promise.resolve({ measurement: null, stdout: '', stderr: '', errMessage: 'Aborted' });
  }
  return new Promise((resolve) => {
    try {
      const w32tmExe = resolveSystem32Binary('w32tm.exe');
      execFile(
        w32tmExe,
        buildW32tmStripchartArgs(target),
        {
          encoding: 'utf8',
          timeout: W32TM_STRIPCHART_TIMEOUT_MS,
          windowsHide: true,
          env: buildSanitizedChildEnv(),
          signal,
        },
        (err, stdout, stderr) => {
          if (signal?.aborted) {
            resolve({ measurement: null, stdout: '', stderr: '', errMessage: 'Aborted' });
            return;
          }
          const outStr = String(stdout || '');
          const errStr = String(stderr || '');
          if (err && !outStr) {
            resolve({ measurement: null, stdout: outStr, stderr: errStr, errMessage: err.message });
            return;
          }
          const parsed = parseW32tmStripchartOutput(outStr);
          if (!parsed) {
            resolve({
              measurement: null,
              stdout: outStr,
              stderr: errStr,
              errMessage: err?.message,
            });
            return;
          }
          resolve({
            measurement: {
              driftMs: parsed.driftMs,
              sourceLabel: `Windows Time Stripchart (${target}, ${parsed.sampleCount} samples)`,
              measurementMethod: 'w32tm_stripchart',
              measuredSampleCount: parsed.sampleCount,
            },
            stdout: outStr,
            stderr: errStr,
            errMessage: err?.message,
          });
        }
      );
    } catch (err) {
      resolve({
        measurement: null,
        stdout: '',
        stderr: '',
        errMessage: err instanceof Error ? err.message : undefined,
      });
    }
  });
}

export async function queryW32tmStripchartAsync(
  isDisposed?: () => boolean,
  runTarget: (target: string) => Promise<W32tmStripchartTargetResult> = queryW32tmStripchartTargetAsync,
  primaryHost: string = W32TM_STRIPCHART_HOST,
  fallbackHost: string = W32TM_STRIPCHART_IPV4_FALLBACK
): Promise<ClockProbeMeasurement | null> {
  if (process.platform !== 'win32' || isDisposed?.()) return null;
  const primary = await runTarget(primaryHost);
  if (primary.measurement) return primary.measurement;
  if (isDisposed?.()) return null;
  if (!shouldFallbackW32tmToIpLiteral(primary.stdout, primary.stderr, primary.errMessage)) {
    return null;
  }
  const fallback = await runTarget(fallbackHost);
  return fallback.measurement;
}

function getHttpsTimeProviderKey(url: string): string | null {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (
    host === 'google.com' ||
    host.endsWith('.google.com') ||
    host === '8.8.8.8' ||
    host === '8.8.4.4'
  ) {
    return 'google';
  }
  if (
    host === 'cloudflare.com' ||
    host.endsWith('.cloudflare.com') ||
    host === '1.1.1.1' ||
    host === '1.0.0.1'
  ) {
    return 'cloudflare';
  }
  return host || null;
}

/**
 * Filters candidate HTTPS time-check endpoints symmetrically so a single provider
 * (e.g. www.google.com <-> 8.8.8.8, or *.cloudflare.com <-> 1.1.1.1) cannot self-confirm
 * across hostname and IPv4 endpoints during confirmation re-probes.
 */
export function filterIndependentHttpsTimeEndpoints(
  endpoints: readonly Ipv4TimeCheckEndpoint[],
  excludeUrl?: string
): Ipv4TimeCheckEndpoint[] {
  if (!excludeUrl) return [...endpoints];
  const excludedProvider = getHttpsTimeProviderKey(excludeUrl);
  return endpoints.filter((ep) => {
    if (ep.url === excludeUrl) return false;
    if (excludedProvider && getHttpsTimeProviderKey(ep.url) === excludedProvider) {
      return false;
    }
    return true;
  });
}

function queryW32TimeServiceStatusAsync(): Promise<W32TimeServiceStatus> {
  if (process.platform !== 'win32') return Promise.resolve('unknown');
  return new Promise((resolve) => {
    try {
      const w32tmExe = resolveSystem32Binary('w32tm.exe');
      execFile(
        w32tmExe,
        ['/query', '/status'],
        { encoding: 'utf8', timeout: 3000, windowsHide: true, env: buildSanitizedChildEnv() },
        (err, stdout, stderr) => {
          const exitCode = err ? (typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code?: unknown }).code) : 1) : 0;
          resolve(parseW32TimeQueryStatus(`${stdout || ''}\n${stderr || ''}`, exitCode));
        }
      );
    } catch {
      resolve('unknown');
    }
  });
}

export class StakingSafeguardsManager {
  private state: StakingSafeguardsState;
  private readonly log: LogCallback;
  private readonly getContext: ContextProvider;
  private peerProbeCallback: LivePeerProbeCallback | null = null;
  private readonly clockProbeOverride:
    | ((opts?: { excludeHttpsUrl?: string; allowHttpsFallback?: boolean }) => Promise<ClockProbeMeasurement | null>)
    | null = null;
  private readonly w32TimeStatusOverride: (() => Promise<W32TimeServiceStatus>) | null = null;
  private readonly w32tmResyncOverride:
    | (() => Promise<{ ok: boolean; accessDenied: boolean; errorText: string | null }>)
    | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private clockOpChain: Promise<void> = Promise.resolve();
  private pendingOrRunningSyncCount = 0;
  private readonly activeAbortControllers = new Set<AbortController>();
  private disposed = false;

  constructor(
    log: LogCallback,
    getContext: ContextProvider,
    opts?: {
      peerProbeCallback?: LivePeerProbeCallback;
      disableAutoStartupProbes?: boolean;
      clockProbeOverride?: (opts?: {
        excludeHttpsUrl?: string;
        allowHttpsFallback?: boolean;
      }) => Promise<ClockProbeMeasurement | null>;
      w32TimeStatusOverride?: () => Promise<W32TimeServiceStatus>;
      w32tmResyncOverride?: () => Promise<{
        ok: boolean;
        accessDenied: boolean;
        errorText: string | null;
      }>;
    }
  ) {
    this.log = log;
    this.getContext = getContext;
    this.peerProbeCallback = opts?.peerProbeCallback ?? null;
    this.clockProbeOverride = opts?.clockProbeOverride ?? null;
    this.w32TimeStatusOverride = opts?.w32TimeStatusOverride ?? null;
    this.w32tmResyncOverride = opts?.w32tmResyncOverride ?? null;

    const nowIso = new Date().toISOString();
    const nextCheckIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();

    this.state = {
      peerFirewall: {
        activePeerCount: 0,
        minHealthyPeers: MIN_HEALTHY_PEERS,
        peerHealth: 'disconnected',
        peerWarningActive: false,
        warningMessage: null,
        p2pListenPort: 3031,
        firewallRuleName: FIREWALL_RULE_NAME,
        firewallRuleStatus: 'unverified',
        installerFirewallIncluded: false,
        lastCheckedAt: nowIso,
        verificationMethod: 'unverified',
        actionVerified: false,
        programVerified: false,
        portVerified: false,
        profiles: [],
        publicProfileWarning: false,
        peerCountStale: false,
        peerCountError: null,
        lastPeerReconnectAttemptAt: null,
      },
      clockDrift: {
        autoSyncEnabled: true,
        driftMs: 0,
        absDriftMs: 0,
        maxAllowedDriftMs: MAX_ALLOWED_DRIFT_MS,
        amberWarningThresholdMs: AMBER_WARNING_DRIFT_MS,
        status: 'unknown',
        alertActive: false,
        timeSourceLabel: 'Awaiting initial SNTP / reference clock measurement',
        lastCheckedAt: nowIso,
        nextScheduledCheckAt: nextCheckIso,
        lastSyncedAt: null,
        plainEnglishSummary:
          'Clock drift has not been measured yet (status: unknown). Running SNTP UDP/123 check…',
        windowsSyncCommand: 'w32tm /resync /force',
        measurementMethod: 'unmeasured',
        w32TimeServiceStatus: 'unknown',
        lastResyncError: null,
        requiresElevationForResync: false,
        measuredSampleCount: 0,
        lastSyncSucceeded: null,
        remediationCommand: null,
      },
      hostExposure: {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        lastCheckedAt: null,
        probeError: null,
      },
      taxLedgerSummary: {
        totalEvents: 0,
        harvestCount: 0,
        sweepCount: 0,
        poolCreationCount: 0,
        decommissionCount: 0,
        totalTaxableRewardsMl: 0,
        totalTaxableRewardsUsd: 0,
        lastEventAt: null,
      },
    };

    if (!opts?.disableAutoStartupProbes) {
      // Non-blocking startup probes (SNTP clock guard + async locale-safe firewall verification)
      void this.checkClockDrift(false);
      void this.checkWindowsFirewallRuleAsync();
      this.clockTimer = setInterval(() => {
        void this.checkClockDrift(false);
      }, CLOCK_CHECK_INTERVAL_MS);
      this.clockTimer.unref?.();
    }
  }

  public setPeerProbeCallback(cb: LivePeerProbeCallback | null): void {
    this.peerProbeCallback = cb;
  }

  public dispose(): void {
    this.disposed = true;
    if (this.clockTimer !== null) {
      clearInterval(this.clockTimer);
      this.clockTimer = null;
    }
    for (const controller of this.activeAbortControllers) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    this.activeAbortControllers.clear();
  }

  public getState(): StakingSafeguardsState {
    return this.state;
  }

  public exportPersistedConfig(): PersistedSafeguardsPreferences {
    return {
      clockAutoSyncEnabled: this.state.clockDrift.autoSyncEnabled,
    };
  }

  public hydratePersistedConfig(prefs?: PersistedSafeguardsPreferences | null): void {
    if (!prefs || typeof prefs !== 'object') return;
    if (typeof prefs.clockAutoSyncEnabled === 'boolean') {
      this.state.clockDrift.autoSyncEnabled = prefs.clockAutoSyncEnabled;
    }
  }

  public getEffectivePeerCount(basePeerCount: number): number {
    return basePeerCount;
  }

  public syncDerived(taxLedger: TaxLedgerEvent[]): void {
    const ctx = this.getContext();
    const effectivePeers = this.getEffectivePeerCount(ctx.peerCount);

    // 1. Update Peer Count & Firewall Readiness
    const pf = this.state.peerFirewall;
    pf.activePeerCount = effectivePeers;
    if (pf.peerCountStale) {
      pf.peerHealth = effectivePeers === 0 ? 'disconnected' : 'low_peers_warning';
      pf.peerWarningActive = true;
      pf.warningMessage =
        pf.peerCountError ||
        'Live peer count could not be refreshed from local node-daemon RPC (peer count may be stale).';
    } else if (effectivePeers === 0) {
      pf.peerHealth = 'disconnected';
      pf.peerWarningActive = true;
      pf.warningMessage =
        '0 Mintlayer peers connected — check Windows Firewall rule for node-daemon.exe (TCP 3031) or router port forwarding.';
    } else if (effectivePeers < pf.minHealthyPeers) {
      pf.peerHealth = 'low_peers_warning';
      pf.peerWarningActive = true;
      pf.warningMessage = `Only ${effectivePeers} peers connected (< ${pf.minHealthyPeers} recommended). Verify Windows Firewall allows node-daemon.exe on TCP port ${pf.p2pListenPort}.`;
    } else {
      pf.peerHealth = 'healthy';
      pf.peerWarningActive = false;
      pf.warningMessage = null;
    }

    // 2. Recompute Mainnet Tax Ledger Summary (ML only)
    const modeScopedLedger = taxLedger.filter((ev) => ev.unit === 'ML');
    let harvestCount = 0;
    let sweepCount = 0;
    let poolCreationCount = 0;
    let decommissionCount = 0;
    let totalTaxableRewardsMl = 0;
    let totalTaxableRewardsUsd = 0;

    for (const ev of modeScopedLedger) {
      if (ev.eventType === 'reward_harvest') {
        harvestCount += 1;
        totalTaxableRewardsMl +=
          typeof ev.mlAmount === 'number' && Number.isFinite(ev.mlAmount) ? ev.mlAmount : 0;
        totalTaxableRewardsUsd +=
          typeof ev.usdValueAtEvent === 'number' && Number.isFinite(ev.usdValueAtEvent)
            ? ev.usdValueAtEvent
            : 0;
      } else if (ev.eventType === 'reward_sweep') {
        sweepCount += 1;
      } else if (ev.eventType === 'pool_creation') {
        poolCreationCount += 1;
      } else if (
        ev.eventType === 'pool_decommission' ||
        ev.eventType === 'unbonding_maturity_sweep'
      ) {
        decommissionCount += 1;
      }
    }

    this.state.taxLedgerSummary = {
      totalEvents: modeScopedLedger.length,
      harvestCount,
      sweepCount,
      poolCreationCount,
      decommissionCount,
      totalTaxableRewardsMl: Number(totalTaxableRewardsMl.toFixed(2)),
      totalTaxableRewardsUsd: Number(totalTaxableRewardsUsd.toFixed(2)),
      lastEventAt: modeScopedLedger.length > 0 ? modeScopedLedger[0].timestamp : null,
    };
  }

  public updateConfig(partial: PersistedSafeguardsPreferences): void {
    if (typeof partial.clockAutoSyncEnabled === 'boolean') {
      this.state.clockDrift.autoSyncEnabled = partial.clockAutoSyncEnabled;
    }
    this.log(
      'watchdog',
      'Updated 24/7 Production Safeguard settings',
      `Auto Clock Sync: ${this.state.clockDrift.autoSyncEnabled ? 'ON' : 'OFF'}.`,
      'info'
    );
  }

  /**
   * Async, locale-safe Windows Firewall verification via System32 PowerShell `Get-NetFirewallRule`,
   * with async `netsh.exe` fallback if PowerShell is unavailable. Never blocks the Node event loop.
   */
  public async checkWindowsFirewallRuleAsync(): Promise<ParsedFirewallAuditResult> {
    const nowIso = new Date().toISOString();
    if (process.platform !== 'win32') {
      const nonWin: ParsedFirewallAuditResult = {
        firewallRuleStatus: 'unverified',
        installerFirewallIncluded: false,
        verificationMethod: 'unverified',
        actionVerified: false,
        programVerified: false,
        portVerified: false,
        profiles: [],
        activeNetworkProfile: 'Unknown',
        publicProfileWarning: false,
        summary: 'Windows Firewall verification is only available on Windows hosts.',
      };
      this.applyFirewallAuditResult(nonWin, nowIso);
      return nonWin;
    }

    const psScript = [
      '$ErrorActionPreference = "SilentlyContinue"',
      `$expectedName = '${FIREWALL_RULE_NAME}'`,
      '$ruleMap = @{}',
      '$byName = @(Get-NetFirewallRule -DisplayName $expectedName -ErrorAction SilentlyContinue)',
      '$byApp = @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -like "*node-daemon.exe" } | Get-NetFirewallRule -ErrorAction SilentlyContinue)',
      '$byPort = @(Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Where-Object { @($_.LocalPort) -contains "3031" } | Get-NetFirewallRule -ErrorAction SilentlyContinue)',
      'foreach ($r in @($byName + $byApp + $byPort)) {',
      '  if ($null -ne $r -and [string]$r.Direction -eq "Inbound" -and $r.Name) {',
      '    $ruleMap[[string]$r.Name] = $r',
      '  }',
      '}',
      '$matching = @()',
      'foreach ($r in $ruleMap.Values) {',
      '  $pf = $r | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Select-Object -First 1',
      '  $af = $r | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Select-Object -First 1',
      '  $matching += [PSCustomObject]@{',
      '    Name = [string]$r.Name',
      '    DisplayName = [string]$r.DisplayName',
      '    Enabled = [string]$r.Enabled',
      '    Action = [string]$r.Action',
      '    Direction = [string]$r.Direction',
      '    Profile = [string]$r.Profile',
      '    LocalPort = if ($pf) { $pf.LocalPort } else { $null }',
      '    Protocol = if ($pf) { [string]$pf.Protocol } else { "" }',
      '    Program = if ($af) { [string]$af.Program } else { "" }',
      '  }',
      '}',
      WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
      '[PSCustomObject]@{ rules = $matching; activeProfile = $activeCat } | ConvertTo-Json -Depth 4 -Compress',
    ].join('\n');

    const psOutput = await new Promise<{ ok: boolean; stdout: string }>((resolve) => {
      try {
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        execFile(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: buildSanitizedChildEnv() },
          (err, stdout) => {
            if (err || !stdout?.trim()) {
              resolve({ ok: false, stdout: '' });
              return;
            }
            resolve({ ok: true, stdout: stdout.trim() });
          }
        );
      } catch {
        resolve({ ok: false, stdout: '' });
      }
    });

    if (this.disposed) {
      return parseFirewallAuditJson('');
    }

    if (psOutput.ok) {
      const parsed = parseFirewallAuditJson(
        psOutput.stdout,
        FIREWALL_RULE_NAME,
        this.state.peerFirewall.p2pListenPort
      );
      this.applyFirewallAuditResult(parsed, nowIso);
      return parsed;
    }

    // Async fallback using absolute System32 netsh.exe when PowerShell NetSecurity is unavailable
    const netshResult = await new Promise<ParsedFirewallAuditResult>((resolve) => {
      try {
        const netshExe = resolveSystem32Binary('netsh.exe');
        execFile(
          netshExe,
          ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`],
          { encoding: 'utf8', timeout: 3000, windowsHide: true, env: buildSanitizedChildEnv() },
          (err, stdout) => {
            if (err || !stdout) {
              resolve({
                firewallRuleStatus: 'unverified',
                installerFirewallIncluded: false,
                verificationMethod: 'unverified',
                actionVerified: false,
                programVerified: false,
                portVerified: false,
                profiles: [],
                activeNetworkProfile: 'Unknown',
                publicProfileWarning: false,
                summary:
                  'Windows Firewall rule check could not verify rules (PowerShell and netsh queries unavailable).',
              });
              return;
            }
            const hasName = stdout.includes(FIREWALL_RULE_NAME);
            const hasEnglishHeaders = /\b(Enabled|Action|Direction):/i.test(stdout);
            // M25: Non-English Windows locales localize netsh field labels — fail closed to 'unverified'
            // instead of falsely reporting 'needs_check'.
            if (hasName && !hasEnglishHeaders) {
              resolve({
                firewallRuleStatus: 'unverified',
                installerFirewallIncluded: false,
                verificationMethod: 'unverified',
                actionVerified: false,
                programVerified: /node-daemon\.exe/i.test(stdout),
                portVerified: /3031/.test(stdout),
                profiles: [],
                activeNetworkProfile: 'Unknown',
                publicProfileWarning: false,
                summary:
                  'Windows Firewall rule found, but localized netsh output could not be parsed reliably (PowerShell NetSecurity required for locale-safe verification).',
              });
              return;
            }
            const isEnabled = /Enabled:\s*Yes/i.test(stdout);
            const isBlock = /Action:\s*Block/i.test(stdout);
            const isAllow = /Action:\s*Allow/i.test(stdout);
            const hasPort = /LocalPort:\s*[^\r\n]*3031/i.test(stdout);
            if (hasName && isEnabled && isBlock) {
              resolve({
                firewallRuleStatus: 'block_rule_detected',
                installerFirewallIncluded: false,
                verificationMethod: 'netsh',
                actionVerified: false,
                programVerified: false,
                portVerified: hasPort,
                profiles: [],
                activeNetworkProfile: 'Unknown',
                publicProfileWarning: false,
                summary: 'Windows Firewall Block rule detected via netsh fallback.',
              });
              return;
            }
            const verified = hasName && isEnabled && isAllow && hasPort;
            resolve({
              firewallRuleStatus: verified ? 'verified' : 'needs_check',
              installerFirewallIncluded: verified,
              verificationMethod: 'netsh',
              actionVerified: isAllow,
              programVerified: /node-daemon\.exe/i.test(stdout),
              portVerified: hasPort,
              profiles: [],
              activeNetworkProfile: 'Unknown',
              publicProfileWarning: false,
              summary: verified
                ? 'Windows Firewall Allow rule verified via netsh fallback.'
                : 'Windows Firewall Allow rule not verified via netsh fallback.',
            });
          }
        );
      } catch {
        resolve({
          firewallRuleStatus: 'unverified',
          installerFirewallIncluded: false,
          verificationMethod: 'unverified',
          actionVerified: false,
          programVerified: false,
          portVerified: false,
          profiles: [],
          activeNetworkProfile: 'Unknown',
          publicProfileWarning: false,
          summary: 'Windows Firewall verification failed unexpectedly.',
        });
      }
    });

    if (this.disposed) {
      return netshResult;
    }

    this.applyFirewallAuditResult(netshResult, nowIso);
    return netshResult;
  }

  private applyFirewallAuditResult(result: ParsedFirewallAuditResult, checkedIso: string): void {
    const pf = this.state.peerFirewall;
    pf.firewallRuleStatus = result.firewallRuleStatus;
    pf.installerFirewallIncluded = result.installerFirewallIncluded;
    pf.verificationMethod = result.verificationMethod;
    pf.actionVerified = result.actionVerified;
    pf.programVerified = result.programVerified;
    pf.portVerified = result.portVerified;
    pf.profiles = result.profiles;
    pf.publicProfileWarning = result.publicProfileWarning;
    pf.lastCheckedAt = checkedIso;
  }

  /**
   * Triggers a real live RPC peer re-probe when a callback is provided or registered,
   * tracking `peerCountStale`, `peerCountError`, and `lastPeerReconnectAttemptAt`.
   */
  public async refreshPeerStatus(
    livePeerProbe?: LivePeerProbeCallback
  ): Promise<PeerFirewallState> {
    const pf = this.state.peerFirewall;
    const nowIso = new Date().toISOString();
    pf.lastPeerReconnectAttemptAt = nowIso;
    pf.lastCheckedAt = nowIso;

    const probeFn = livePeerProbe ?? this.peerProbeCallback;
    if (probeFn) {
      try {
        const res = await probeFn();
        if (this.disposed) return { ...pf };
        if (res.ok && typeof res.peerCount === 'number' && Number.isFinite(res.peerCount)) {
          pf.activePeerCount = Math.max(0, Math.round(res.peerCount));
          pf.peerCountStale = false;
          pf.peerCountError = null;
        } else {
          pf.peerCountStale = true;
          pf.peerCountError =
            res.error || 'Live p2p_get_peer_count RPC probe failed — peer count may be stale.';
        }
      } catch (err) {
        pf.peerCountStale = true;
        pf.peerCountError =
          err instanceof Error
            ? err.message
            : 'Live p2p_get_peer_count RPC probe threw an error.';
      }
    } else {
      const ctx = this.getContext();
      pf.activePeerCount = ctx.peerCount;
      pf.peerCountStale = false;
      pf.peerCountError = null;
    }

    if (pf.peerCountStale) {
      pf.peerHealth = pf.activePeerCount === 0 ? 'disconnected' : 'low_peers_warning';
      pf.peerWarningActive = true;
      pf.warningMessage = pf.peerCountError || 'Peer count could not be refreshed via local RPC.';
    } else if (pf.activePeerCount === 0) {
      pf.peerHealth = 'disconnected';
      pf.peerWarningActive = true;
      pf.warningMessage =
        '0 Mintlayer peers connected — check Windows Firewall rule for node-daemon.exe (TCP 3031) or router port forwarding.';
    } else if (pf.activePeerCount < pf.minHealthyPeers) {
      pf.peerHealth = 'low_peers_warning';
      pf.peerWarningActive = true;
      pf.warningMessage = `Only ${pf.activePeerCount} peers connected (< ${pf.minHealthyPeers} recommended).`;
    } else {
      pf.peerHealth = 'healthy';
      pf.peerWarningActive = false;
      pf.warningMessage = null;
    }

    return pf;
  }

  /**
   * Immediately clears simulated low-peer drill synchronously for legacy callers, then runs
   * the async locale-safe Windows Firewall audit and optional live RPC peer re-probe.
   */
  public verifyPeerAndFirewallReadiness(
    livePeerProbe?: LivePeerProbeCallback
  ): Promise<PeerFirewallState> {
    const pf = this.state.peerFirewall;
    const ctx = this.getContext();
    pf.activePeerCount = ctx.peerCount;
    pf.peerCountStale = false;
    pf.peerCountError = null;
    pf.peerWarningActive = ctx.peerCount < pf.minHealthyPeers;
    pf.peerHealth =
      ctx.peerCount === 0
        ? 'disconnected'
        : ctx.peerCount >= pf.minHealthyPeers
          ? 'healthy'
          : 'low_peers_warning';
    pf.warningMessage = pf.peerWarningActive
      ? `Only ${ctx.peerCount} peers connected (< ${pf.minHealthyPeers} recommended).`
      : null;
    pf.lastPeerReconnectAttemptAt = new Date().toISOString();

    return (async () => {
      const [fwRes] = await Promise.all([
        this.checkWindowsFirewallRuleAsync(),
        this.refreshPeerStatus(livePeerProbe),
      ]);
      if (this.disposed) return this.state.peerFirewall;

      const isHealthyFw = fwRes.firewallRuleStatus === 'verified' && !fwRes.publicProfileWarning;
      this.log(
        'watchdog',
        `Peer & Windows Firewall check complete (${pf.activePeerCount} active peers · Firewall: ${fwRes.firewallRuleStatus})`,
        fwRes.summary,
        fwRes.firewallRuleStatus === 'block_rule_detected'
          ? 'critical'
          : pf.peerWarningActive || !isHealthyFw
            ? 'warning'
            : 'success'
      );
      return this.state.peerFirewall;
    })();
  }

  /**
   * Honest local host exposure audit:
   * 1. Checks `Get-NetTCPConnection -State Listen` for non-loopback `node-daemon` / `wallet-rpc-daemon` RPC sockets.
   * 2. Checks `Get-NetConnectionProfile` for Public / Private / DomainAuthenticated network profile.
   */
  public async runHostExposureAudit(_chainDataDir?: string): Promise<HostExposureAudit> {
    const nowIso = new Date().toISOString();

    if (process.platform !== 'win32') {
      const audit: HostExposureAudit = {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        lastCheckedAt: nowIso,
        probeError: 'Non-Windows host',
      };
      this.state.hostExposure = audit;
      return audit;
    }

    const psScript = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$procMap = @{}',
      'Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procMap[[int]$_.Id] = $_.ProcessName }',
      '$listenSockets = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object {',
      '  $pname = if ($procMap.ContainsKey([int]$_.OwningProcess)) { $procMap[[int]$_.OwningProcess] } else { "" }',
      '  if (($_.LocalPort -in @(3030, 3034)) -or ($pname -in @("node-daemon", "wallet-rpc-daemon"))) {',
      '    [PSCustomObject]@{ ProcessName = $pname; OwningProcess = $_.OwningProcess; LocalAddress = $_.LocalAddress; LocalPort = $_.LocalPort }',
      '  }',
      '})',
      WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
      '[PSCustomObject]@{ sockets = $listenSockets; activeProfile = $activeCat; activeAdapter = $activeAlias } | ConvertTo-Json -Depth 4 -Compress',
    ].join('\n');

    const probe = await new Promise<{ ok: boolean; stdout: string; error: string | null }>((resolve) => {
      try {
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        execFile(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: buildSanitizedChildEnv() },
          (err, stdout, stderr) => {
            if (err || !stdout?.trim()) {
              resolve({
                ok: false,
                stdout: '',
                error: String(stderr || err?.message || 'Host exposure audit probe failed').trim().slice(0, 220),
              });
              return;
            }
            resolve({ ok: true, stdout: stdout.trim(), error: null });
          }
        );
      } catch (err) {
        resolve({
          ok: false,
          stdout: '',
          error: err instanceof Error ? err.message : 'Unable to execute exposure audit',
        });
      }
    });

    if (this.disposed) {
      return this.state.hostExposure
        ? { ...this.state.hostExposure }
        : {
            exposedRpcSockets: [],
            activeNetworkProfile: 'Unknown',
            activeNetworkAdapterName: null,
            lastCheckedAt: nowIso,
            probeError: 'Safeguards manager disposed.',
          };
    }

    if (!probe.ok) {
      const audit: HostExposureAudit = {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        lastCheckedAt: nowIso,
        probeError: probe.error,
      };
      this.state.hostExposure = audit;
      return audit;
    }

    try {
      const parsed = JSON.parse(probe.stdout) as {
        sockets?: unknown;
        activeProfile?: unknown;
        activeAdapter?: unknown;
      };
      const exposedRpcSockets = parseExposedRpcSockets(
        normalizeJsonArray<RawListeningSocketRecord>(parsed.sockets)
      );
      const activeNetworkProfile = normalizeHostNetworkProfile(parsed.activeProfile);
      const activeNetworkAdapterName =
        typeof parsed.activeAdapter === 'string' && parsed.activeAdapter.trim()
          ? parsed.activeAdapter.trim()
          : null;

      const audit: HostExposureAudit = {
        exposedRpcSockets,
        activeNetworkProfile,
        activeNetworkAdapterName,
        lastCheckedAt: nowIso,
        probeError: null,
      };
      this.state.hostExposure = audit;

      if (exposedRpcSockets.length > 0) {
        this.log(
          'security',
          `CRITICAL: Non-loopback Mintlayer RPC listener detected (${exposedRpcSockets.length})`,
          exposedRpcSockets
            .map((s) => `${s.processName} (PID ${s.pid}) listening on ${s.localAddress}:${s.localPort}`)
            .join('; '),
          'critical'
        );
      } else if (activeNetworkProfile === 'Public') {
        this.log(
          'watchdog',
          'Host network profile is set to Public',
          `Active adapter (${activeNetworkAdapterName || 'unknown'}) is on the Windows Public profile — Private/Domain-only firewall rules will not apply.`,
          'warning'
        );
      }
      return audit;
    } catch {
      const audit: HostExposureAudit = {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        lastCheckedAt: nowIso,
        probeError: 'Malformed host exposure audit JSON',
      };
      this.state.hostExposure = audit;
      return audit;
    }
  }

  private async measureHttpsDateEndpoints(
    endpoints: readonly Ipv4TimeCheckEndpoint[],
    excludeUrl?: string
  ): Promise<ClockProbeMeasurement | null> {
    const candidateEndpoints = filterIndependentHttpsTimeEndpoints(endpoints, excludeUrl);

    for (const endpoint of candidateEndpoints) {
      if (this.disposed) {
        return null;
      }
      const controller = new AbortController();
      this.activeAbortControllers.add(controller);
      const timeout = setTimeout(() => controller.abort(), MAX_HTTPS_DATE_PROBE_RTT_MS);
      try {
        const perfStart = performance.now();
        const res = await fetch(endpoint.url, {
          method: endpoint.method,
          cache: 'no-store',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'User-Agent': 'ML-PoolOps-ClockGuard',
            'Cache-Control': 'no-cache, no-store',
            Pragma: 'no-cache',
          },
        });
        const perfEnd = performance.now();
        try {
          void res.body?.cancel?.().catch(() => {});
        } catch {
          // ignore stream cleanup error
        }
        if (this.disposed) {
          return null;
        }
        const wallEnd = Date.now();
        const rttMs = perfEnd - perfStart;
        const parsed = parseHttpsDateProbeResponse(
          res,
          wallEnd - rttMs,
          wallEnd,
          endpoint.url,
          rttMs
        );
        if (parsed) {
          return parsed;
        }
      } catch {
        // Try next allowlisted HTTPS reference endpoint
      } finally {
        clearTimeout(timeout);
        this.activeAbortControllers.delete(controller);
      }
    }
    return null;
  }

  private async measureHttpsDateFallback(excludeUrl?: string): Promise<ClockProbeMeasurement | null> {
    return this.measureHttpsDateEndpoints(
      ALLOWED_TIME_CHECK_URLS.map((url) => ({ url, method: 'HEAD' as const })),
      excludeUrl
    );
  }

  private async measureIpv4HttpsDateFallback(
    excludeUrl?: string
  ): Promise<ClockProbeMeasurement | null> {
    return this.measureHttpsDateEndpoints(ALLOWED_IPV4_TIME_CHECK_ENDPOINTS, excludeUrl);
  }

  private async measureNetworkClockDrift(opts?: {
    excludeHttpsUrl?: string;
    allowHttpsFallback?: boolean;
  }): Promise<ClockProbeMeasurement | null> {
    if (this.disposed) return null;
    if (this.clockProbeOverride) {
      return this.clockProbeOverride(opts);
    }

    // 1. Primary: RFC 4330 SNTP UDP/123 millisecond median across 3 hostname pools
    //    (with automatic IPv4-literal 3-operator fallback if DNS resolution fails)
    const sntpController = new AbortController();
    this.activeAbortControllers.add(sntpController);
    let sntp: ClockProbeMeasurement | null = null;
    try {
      sntp = await querySntpPools(
        (host, timeoutMs) => querySingleSntpHost(host, timeoutMs, 123, sntpController.signal),
        () => this.disposed
      );
    } finally {
      this.activeAbortControllers.delete(sntpController);
    }
    if (this.disposed) return null;
    if (sntp) return sntp;

    // 2. Secondary (Windows): unprivileged w32tm /stripchart millisecond probe
    //    (/period:1, 8s timeout, with IPv4-literal fallback on DNS/IPv6 failure)
    const w32tmController = new AbortController();
    this.activeAbortControllers.add(w32tmController);
    let stripchart: ClockProbeMeasurement | null = null;
    try {
      stripchart = await queryW32tmStripchartAsync(
        () => this.disposed,
        (target) => queryW32tmStripchartTargetAsync(target, w32tmController.signal)
      );
    } finally {
      this.activeAbortControllers.delete(w32tmController);
    }
    if (this.disposed) return null;
    if (stripchart) return stripchart;

    // 3. Tertiary: allowlisted uncached HTTPS Date fallback (hostname endpoints first, then IPv4-literal endpoints)
    if (opts?.allowHttpsFallback === false) {
      return null;
    }
    const httpsHostname = await this.measureHttpsDateFallback(opts?.excludeHttpsUrl);
    if (this.disposed) return null;
    if (httpsHostname) return httpsHostname;

    return this.measureIpv4HttpsDateFallback(opts?.excludeHttpsUrl);
  }

  private queryW32TimeStatus(): Promise<W32TimeServiceStatus> {
    if (this.w32TimeStatusOverride) {
      return this.w32TimeStatusOverride();
    }
    return queryW32TimeServiceStatusAsync();
  }

  private static probePrecisionRank(method: ClockMeasurementMethod): number {
    if (method === 'sntp') return 3;
    if (method === 'w32tm_stripchart') return 2;
    if (method === 'https_date') return 1;
    return 0;
  }

  private static isMillisecondNtpMethod(method: ClockMeasurementMethod): boolean {
    return method === 'sntp' || method === 'w32tm_stripchart';
  }

  private enqueueClockOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.clockOpChain;
    let release!: () => void;
    this.clockOpChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev
      .catch(() => undefined)
      .then(async () => {
        try {
          return await fn();
        } finally {
          release();
        }
      });
  }

  /**
   * Shared clock-drift measurement + confirmation re-probe guard used by both
   * `checkClockDrift()` and `triggerWindowsTimeSync()`.
   *
   * Security & reliability invariants:
   * - Any critical drift reading (`> maxAllowedDriftMs`) or coarse `https_date` amber reading
   *   (`> amberWarningThresholdMs`) requires one confirmation re-probe.
   * - Coarse 1s `https_date` confirmation probes can NEVER downgrade/suppress a millisecond
   *   `sntp` or `w32tm_stripchart` critical reading (while millisecond `w32tm_stripchart` CAN
   *   contradict a transient `sntp` spike).
   * - Opposite-sign critical (or coarse HTTPS amber) contradictions fail closed to `unknown`.
   * - Re-probing after an `https_date` reading excludes the initial HTTPS URL so a single
   *   skewed/cached origin cannot self-confirm.
   * - When `confirmProbe === null`, fail closed to `unknown` for `https_date` and single-sample
   *   NTP (`measuredSampleCount < 2`); only multi-sample NTP (`measuredSampleCount >= 2`) retains
   *   unconfirmed critical escalation.
   */
  private async measureConfirmedClockDrift(defaultUnknownReason: string): Promise<{
    probe: ClockProbeMeasurement | null;
    unknownReason: string;
  }> {
    const cd = this.state.clockDrift;
    const amberThreshold = cd.amberWarningThresholdMs ?? AMBER_WARNING_DRIFT_MS;
    const initialProbe = await this.measureNetworkClockDrift();
    if (this.disposed || !initialProbe) {
      return { probe: null, unknownReason: defaultUnknownReason };
    }

    const initialRounded = Math.round(initialProbe.driftMs);
    const initialAbs = Math.abs(initialRounded);
    const initialIsCritical = initialAbs > cd.maxAllowedDriftMs;
    const initialIsHttpsAmber =
      !initialIsCritical &&
      initialProbe.measurementMethod === 'https_date' &&
      initialAbs > amberThreshold;

    if (!initialIsCritical && !initialIsHttpsAmber) {
      return { probe: initialProbe, unknownReason: defaultUnknownReason };
    }

    const initialIsNtp = StakingSafeguardsManager.isMillisecondNtpMethod(
      initialProbe.measurementMethod
    );
    const initialIsMultiSampleNtp = initialIsNtp && initialProbe.measuredSampleCount >= 2;

    const excludeHttpsUrl =
      initialProbe.measurementMethod === 'https_date' ? initialProbe.probeUrl : undefined;
    const confirmOpts: { excludeHttpsUrl?: string; allowHttpsFallback?: boolean } = {};
    if (excludeHttpsUrl) {
      confirmOpts.excludeHttpsUrl = excludeHttpsUrl;
    }
    if (initialIsCritical && initialIsMultiSampleNtp) {
      // HIGH-1: Coarse 1s https_date can never downgrade or suppress a multi-sample millisecond NTP critical reading
      confirmOpts.allowHttpsFallback = false;
    }
    const confirmProbe = await this.measureNetworkClockDrift(
      Object.keys(confirmOpts).length > 0 ? confirmOpts : undefined
    );
    if (this.disposed) {
      return { probe: null, unknownReason: defaultUnknownReason };
    }

    if (initialIsCritical) {
      // HIGH-1: Neither a missing probe nor a coarse 1s https_date fallback (healthy, amber, or opposite-sign)
      // may downgrade or suppress a multi-sample millisecond NTP critical reading.
      if (
        initialIsMultiSampleNtp &&
        (!confirmProbe || confirmProbe.measurementMethod === 'https_date')
      ) {
        return { probe: initialProbe, unknownReason: defaultUnknownReason };
      }

      if (!confirmProbe) {
        return {
          probe: null,
          unknownReason:
            initialProbe.measurementMethod === 'https_date'
              ? 'NTP time pools unreachable and fallback HTTPS Date reading could not be confirmed (clock drift unverified).'
              : 'Single-sample NTP drift reading could not be confirmed on re-probe (clock drift unverified).',
        };
      }

      const confirmRounded = Math.round(confirmProbe.driftMs);
      const confirmAbs = Math.abs(confirmRounded);

      if (confirmAbs > cd.maxAllowedDriftMs) {
        // Both probes exceeded critical limit — fail closed if signs contradict each other
        if (Math.sign(initialRounded) !== Math.sign(confirmRounded)) {
          return {
            probe: null,
            unknownReason:
              'Contradictory opposite-sign clock drift measurements detected across probes (clock drift unverified).',
          };
        }
        const initialRank = StakingSafeguardsManager.probePrecisionRank(
          initialProbe.measurementMethod
        );
        const confirmRank = StakingSafeguardsManager.probePrecisionRank(
          confirmProbe.measurementMethod
        );
        const chosen =
          confirmRank > initialRank ||
          (confirmRank === initialRank &&
            confirmProbe.measuredSampleCount >= initialProbe.measuredSampleCount)
            ? confirmProbe
            : initialProbe;
        return { probe: chosen, unknownReason: defaultUnknownReason };
      }

      // Confirmation probe is within critical threshold:
      // HIGH-1: Coarse 1s https_date must NEVER downgrade a single-sample millisecond NTP critical reading to healthy/amber.
      if (initialIsNtp && confirmProbe.measurementMethod === 'https_date') {
        return {
          probe: null,
          unknownReason:
            'Single-sample NTP drift reading could not be confirmed by millisecond NTP (clock drift unverified).',
        };
      }

      // MEDIUM-2 / MEDIUM-3: An opposite-sign coarse https_date amber reading after an initial https_date
      // critical reading is contradictory and unconfirmed — fail closed to unknown.
      if (
        initialProbe.measurementMethod === 'https_date' &&
        confirmProbe.measurementMethod === 'https_date' &&
        confirmAbs > amberThreshold &&
        Math.sign(initialRounded) !== Math.sign(confirmRounded)
      ) {
        return {
          probe: null,
          unknownReason:
            'Contradictory opposite-sign HTTPS Date drift measurements detected across probes (clock drift unverified).',
        };
      }

      return { probe: confirmProbe, unknownReason: defaultUnknownReason };
    }

    // initialIsHttpsAmber: require confirmation to prevent false Amber Warnings from cold DNS+TCP+TLS handshakes
    if (!confirmProbe) {
      return {
        probe: null,
        unknownReason:
          'NTP time pools unreachable and fallback HTTPS Date amber reading could not be confirmed (clock drift unverified).',
      };
    }

    const confirmRounded = Math.round(confirmProbe.driftMs);
    const confirmAbs = Math.abs(confirmRounded);

    if (confirmAbs <= amberThreshold) {
      return { probe: confirmProbe, unknownReason: defaultUnknownReason };
    }

    if (confirmAbs <= cd.maxAllowedDriftMs) {
      if (
        confirmProbe.measurementMethod === 'https_date' &&
        Math.sign(initialRounded) !== Math.sign(confirmRounded)
      ) {
        return {
          probe: null,
          unknownReason:
            'Contradictory opposite-sign HTTPS Date drift measurements detected across probes (clock drift unverified).',
        };
      }
      return { probe: confirmProbe, unknownReason: defaultUnknownReason };
    }

    // Confirmation jumped to critical while initial was only amber
    if (Math.sign(initialRounded) !== Math.sign(confirmRounded)) {
      return {
        probe: null,
        unknownReason:
          'Contradictory opposite-sign clock drift measurements detected across probes (clock drift unverified).',
      };
    }
    if (
      StakingSafeguardsManager.isMillisecondNtpMethod(confirmProbe.measurementMethod) &&
      confirmProbe.measuredSampleCount >= 2
    ) {
      return { probe: confirmProbe, unknownReason: defaultUnknownReason };
    }
    return {
      probe: null,
      unknownReason:
        'Unconfirmed critical clock drift jump on fallback re-probe (clock drift unverified).',
    };
  }

  public async checkClockDrift(userInitiated = true): Promise<void> {
    if (this.disposed) return;

    const shouldAutoSync = await this.enqueueClockOp(async () => {
      if (this.disposed) return false;
      const cd = this.state.clockDrift;

      const [measured, w32TimeStatus] = await Promise.all([
        this.measureConfirmedClockDrift(
          'Unable to reach SNTP UDP/123, w32tm stripchart, or HTTPS time references (clock drift unverified offline).'
        ),
        this.queryW32TimeStatus(),
      ]);
      if (this.disposed) return false;

      cd.w32TimeServiceStatus = w32TimeStatus;
      const nowIso = new Date().toISOString();
      const nextCheckIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();

      if (measured.probe) {
        this.applyClockDriftMeasurement(measured.probe, nowIso, nextCheckIso);
      } else {
        // Fail closed when offline/all probes fail — NEVER preserve stale fake 'healthy' +14 ms!
        this.applyUnknownClockState(nowIso, nextCheckIso, measured.unknownReason);
      }

      if (userInitiated || cd.alertActive || cd.status === 'amber_drift_warning') {
        const severity: AuditLogEntry['severity'] =
          cd.alertActive
            ? 'critical'
            : cd.status === 'amber_drift_warning' || cd.status === 'unknown'
              ? 'warning'
              : 'success';
        const title =
          cd.status === 'unknown'
            ? 'System Clock Drift Unverified (Offline / Probes Failed)'
            : cd.alertActive
              ? `System Clock Drift Critical: ${cd.driftMs >= 0 ? '+' : ''}${(cd.driftMs / 1000).toFixed(2)}s (> ${(cd.maxAllowedDriftMs / 1000).toFixed(2)}s PoS limit)`
              : cd.status === 'amber_drift_warning'
                ? `System Clock Drift Amber Warning: ${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms (> ${cd.amberWarningThresholdMs ?? AMBER_WARNING_DRIFT_MS} ms)`
                : `System Clock Accuracy Verified (${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms via ${cd.measurementMethod})`;
        this.log('watchdog', title, cd.plainEnglishSummary, severity);
      }

      return Boolean(cd.alertActive && cd.autoSyncEnabled && process.platform === 'win32');
    });

    // Auto-trigger Windows Time sync outside the clock-op lock so triggerWindowsTimeSync() never deadlocks
    if (shouldAutoSync && !this.disposed && this.pendingOrRunningSyncCount === 0) {
      await this.triggerWindowsTimeSync({ autoTriggered: true });
    }
  }

  private applyUnknownClockState(
    checkedIso: string,
    nextIso: string,
    reason: string
  ): void {
    const cd = this.state.clockDrift;
    cd.driftMs = 0;
    cd.absDriftMs = 0;
    cd.status = 'unknown';
    cd.alertActive = false;
    cd.measurementMethod = 'unmeasured';
    cd.measuredSampleCount = 0;
    cd.timeSourceLabel = 'Unmeasured (SNTP / w32tm / HTTPS probes unreachable)';
    cd.lastCheckedAt = checkedIso;
    cd.nextScheduledCheckAt = nextIso;
    cd.plainEnglishSummary = reason;
  }

  private applyClockDriftMeasurement(
    probe: ClockProbeMeasurement,
    checkedIso: string,
    nextIso: string
  ): void {
    const cd = this.state.clockDrift;
    const rounded = Math.round(probe.driftMs);
    const absMs = Math.abs(rounded);
    const amberThreshold = cd.amberWarningThresholdMs ?? AMBER_WARNING_DRIFT_MS;
    const exceededCritical = absMs > cd.maxAllowedDriftMs;
    const exceededAmber = !exceededCritical && absMs > amberThreshold;

    cd.driftMs = rounded;
    cd.absDriftMs = absMs;
    cd.timeSourceLabel = probe.sourceLabel;
    cd.measurementMethod = probe.measurementMethod;
    cd.measuredSampleCount = probe.measuredSampleCount;
    cd.lastCheckedAt = checkedIso;
    cd.nextScheduledCheckAt = nextIso;
    cd.alertActive = exceededCritical;
    cd.status = exceededCritical
      ? 'warning_drift_exceeded'
      : exceededAmber
        ? 'amber_drift_warning'
        : 'healthy';

    if (!exceededCritical && !exceededAmber) {
      cd.requiresElevationForResync = false;
      cd.remediationCommand = null;
      cd.lastResyncError = null;
    }

    const signedMs = `${rounded >= 0 ? '+' : ''}${rounded} ms`;
    const signedSec = `${rounded >= 0 ? '+' : ''}${(rounded / 1000).toFixed(2)} seconds`;
    if (exceededCritical) {
      cd.plainEnglishSummary = `Critical clock drift detected: ${signedSec} (exceeds ${cd.maxAllowedDriftMs.toLocaleString()} ms Proof-of-Stake block slot limit). Sync Windows Time immediately to prevent missed blocks.`;
    } else if (exceededAmber) {
      cd.plainEnglishSummary = `Early clock drift warning: ${signedMs} (exceeds ${amberThreshold} ms amber threshold; critical PoS limit is ${cd.maxAllowedDriftMs.toLocaleString()} ms).`;
    } else {
      cd.plainEnglishSummary = `System clock is accurate (${signedMs} via ${probe.measurementMethod} — well inside the ${cd.maxAllowedDriftMs.toLocaleString()} ms Proof-of-Stake block slot limit).`;
    }
  }

  private executeW32tmResyncAsync(): Promise<{
    ok: boolean;
    accessDenied: boolean;
    errorText: string | null;
  }> {
    const w32tmExe = resolveSystem32Binary('w32tm.exe');
    return new Promise((resolve) => {
      try {
        execFile(
          w32tmExe,
          ['/resync', '/force'],
          { encoding: 'utf8', timeout: 6000, windowsHide: true, env: buildSanitizedChildEnv() },
          (err, stdout, stderr) => {
            const combined = `${stdout || ''} ${stderr || ''} ${err?.message || ''}`.trim();
            if (!err) {
              resolve({ ok: true, accessDenied: false, errorText: null });
              return;
            }
            const accessDenied =
              /0x80070005|access is denied|requires elevation|privilege|administrator/i.test(
                combined
              );
            resolve({
              ok: false,
              accessDenied,
              errorText: combined.slice(0, 220) || 'w32tm /resync /force failed',
            });
          }
        );
      } catch (err) {
        resolve({
          ok: false,
          accessDenied: false,
          errorText: err instanceof Error ? err.message : 'Unable to execute w32tm.exe',
        });
      }
    });
  }

  public async triggerWindowsTimeSync(opts?: { autoTriggered?: boolean }): Promise<{
    ok: boolean;
    message: string;
    requiresElevation?: boolean;
    remediationCommand?: string | null;
  }> {
    if (this.disposed) {
      return {
        ok: false,
        message: 'Safeguards manager disposed.',
        requiresElevation: false,
        remediationCommand: null,
      };
    }

    this.pendingOrRunningSyncCount += 1;
    try {
      return await this.enqueueClockOp(async () => {
        if (this.disposed) {
          return {
            ok: false,
            message: 'Safeguards manager disposed.',
            requiresElevation: false,
            remediationCommand: null,
          };
        }

        const cd = this.state.clockDrift;
        if (opts?.autoTriggered && (!cd.alertActive || !cd.autoSyncEnabled)) {
          return {
            ok: true,
            message: 'Auto clock sync skipped — clock drift is no longer above critical threshold.',
            requiresElevation: false,
            remediationCommand: null,
          };
        }

        cd.status = 'syncing';
        try {
          let windowsResyncFailed = false;
          let requiresElevation = false;
          let windowsResyncError: string | null = null;

          if (process.platform === 'win32' || this.w32tmResyncOverride) {
            const resyncRes = this.w32tmResyncOverride
              ? await this.w32tmResyncOverride()
              : await this.executeW32tmResyncAsync();

            if (this.disposed) {
              return {
                ok: false,
                message: 'Safeguards manager disposed.',
                requiresElevation: false,
                remediationCommand: null,
              };
            }

            if (!resyncRes.ok) {
              windowsResyncFailed = true;
              // M25: Report elevation requirement honestly from actual access-denied detection (do not force `|| true`).
              requiresElevation = resyncRes.accessDenied;
              windowsResyncError = resyncRes.errorText;
            }
          }

          const [measured, w32TimeStatus] = await Promise.all([
            this.measureConfirmedClockDrift(
              'Post-sync clock verification unavailable offline (SNTP/w32tm/HTTPS probes failed).'
            ),
            this.queryW32TimeStatus(),
          ]);
          if (this.disposed) {
            return {
              ok: false,
              message: 'Safeguards manager disposed.',
              requiresElevation,
              remediationCommand: null,
            };
          }
          cd.w32TimeServiceStatus = w32TimeStatus;

          const nowIso = new Date().toISOString();
          const nextIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();
          const probe = measured.probe;

          if (probe) {
            this.applyClockDriftMeasurement(probe, nowIso, nextIso);
          } else {
            this.applyUnknownClockState(nowIso, nextIso, measured.unknownReason);
          }

          const remediationCommand =
            windowsResyncFailed && (process.platform === 'win32' || Boolean(this.w32tmResyncOverride))
              ? WINDOWS_TIME_RESYNC_REMEDIATION
              : null;
          cd.requiresElevationForResync = requiresElevation;
          cd.lastResyncError = windowsResyncError;
          cd.remediationCommand = remediationCommand;

          // Never return ok: true when Windows resync failed or when offline/unconfirmed re-measurement failed!
          const ok = !windowsResyncFailed && probe !== null && !cd.alertActive;
          cd.lastSyncSucceeded = ok;
          if (ok) {
            cd.lastSyncedAt = nowIso;
          }

          const signedMs = `${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms`;
          let msg: string;
          if (windowsResyncFailed) {
            msg = requiresElevation
              ? `Windows Time resync failed (Administrator elevation required under standard user session): ${windowsResyncError || 'Access Denied'}. Run elevated PowerShell: ${WINDOWS_TIME_RESYNC_REMEDIATION}${probe ? ` (current measured drift: ${signedMs})` : ' (clock drift currently unverified offline)'}.`
              : `Windows Time resync failed: ${windowsResyncError || 'w32tm /resync /force error'}. Verify Windows Time (W32Time) service and network NTP reachability, or run elevated PowerShell: ${WINDOWS_TIME_RESYNC_REMEDIATION}${probe ? ` (current measured drift: ${signedMs})` : ' (clock drift currently unverified offline)'}.`;
          } else if (!probe) {
            msg =
              process.platform === 'win32'
                ? 'Windows Time resync command ran, but live SNTP/reference re-measurement failed offline — clock accuracy remains unverified (unknown).'
                : 'Live SNTP/HTTPS clock re-measurement failed offline — clock accuracy remains unverified (unknown).';
          } else if (cd.alertActive) {
            msg = `Post-sync clock check still measures ${signedMs} (exceeds ${cd.maxAllowedDriftMs.toLocaleString()} ms PoS limit). Sync OS NTP time and re-check.`;
          } else {
            msg =
              process.platform === 'win32'
                ? `Windows Time Service synchronized (w32tm /resync /force) — post-sync drift verified at ${signedMs} via ${probe.measurementMethod}.`
                : `Clock accuracy re-verified at ${signedMs} via ${probe.measurementMethod} (within ${cd.maxAllowedDriftMs.toLocaleString()} ms PoS limit).`;
          }

          this.log(
            'watchdog',
            ok
              ? `System Clock Drift Guard synced & re-measured (${signedMs})`
              : windowsResyncFailed
                ? requiresElevation
                  ? 'Windows Time sync requires Administrator elevation'
                  : 'Windows Time sync failed'
                : !probe
                  ? 'Clock sync could not be verified offline'
                  : `Clock drift still exceeds PoS limit (${signedMs})`,
            msg,
            ok ? 'success' : 'warning'
          );

          return {
            ok,
            message: msg,
            requiresElevation,
            remediationCommand,
          };
        } catch (err) {
          if (cd.status === 'syncing') {
            const nowIso = new Date().toISOString();
            const nextIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();
            this.applyUnknownClockState(
              nowIso,
              nextIso,
              'Clock sync verification failed unexpectedly (clock drift unverified).'
            );
          }
          throw err;
        }
      });
    } finally {
      this.pendingOrRunningSyncCount = Math.max(0, this.pendingOrRunningSyncCount - 1);
    }
  }
}
