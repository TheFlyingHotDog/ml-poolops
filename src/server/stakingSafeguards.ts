import { execFile, execFileSync } from 'child_process';
import crypto from 'crypto';
import dgram from 'dgram';
import path from 'path';
import type {
  AuditLogEntry,
  ClockMeasurementMethod,
  DefenderExclusionStatus,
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
import { resolveSystem32Binary } from './userDataStore.ts';
import { resolveWindowsPowerShellPath } from './vaultCrypto.ts';

/**
 * 24/7 Production Safeguards Module for Windows 11 Mintlayer Staking
 *
 * 1. Honest UTXO Consolidation (Simulation-sandbox-only; Mainnet explicitly wallet-rpc-daemon managed)
 * 2. 1-Click Tax & Accounting CSV Generator (RFC-4180 + spreadsheet formula-safe escaping)
 * 3. Live Peer Refresh (<4 warning) & Async Locale-Safe Windows Firewall Check (`Get-NetFirewallRule`)
 * 4. Real RFC 4330 SNTP Millisecond Clock-Drift Guard (startup + 20m poll, amber >500ms / critical >1,500ms, fail-closed unknown)
 * 5. Honest Local Host Exposure Audit (non-loopback RPC sockets, active Windows network profile, real Defender exclusion check)
 */

export const CLOCK_CHECK_INTERVAL_MS = 20 * 60 * 1000; // 20 minutes
export const AMBER_WARNING_DRIFT_MS = 500; // 500 ms early PoS drift warning
export const MAX_ALLOWED_DRIFT_MS = 1_500; // 1,500 ms critical PoS block slot limit
export const MIN_HEALTHY_PEERS = 4;
export const FIREWALL_RULE_NAME = 'ML-PoolOps - Mintlayer node-daemon (P2P In)';
export const NTP_EPOCH_OFFSET_SECONDS = 2_208_988_800; // Seconds from 1900-01-01 to 1970-01-01
export const WINDOWS_TIME_RESYNC_REMEDIATION =
  "Start-Process w32tm -Verb RunAs -ArgumentList '/resync','/force'";

const SNTP_POOL_HOSTS = [
  'time.cloudflare.com',
  'time.google.com',
  'pool.ntp.org',
] as const;

// Strict HTTPS fallback allowlist for reference time check (only used if SNTP & w32tm stripchart fail)
const ALLOWED_TIME_CHECK_URLS = [
  'https://api-server.mintlayer.org/api/v2/chain/tip',
  'https://api.github.com/',
] as const;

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
  mode: 'simulation' | 'mainnet';
  liveWalletRpcConnected?: boolean;
};

type ConsolidationEventCallback = (payload: {
  mergedCount: number;
  feeMl: number;
  txHash: string;
  stagingBalanceMl: number;
}) => void;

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
}

function normalizeJsonArray<T>(raw: unknown): T[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'object') return [raw as T];
  return [];
}

export function clampFragmentThresholdCount(raw: number): number {
  if (!Number.isFinite(raw)) return 12;
  return Math.min(50, Math.max(4, Math.round(raw)));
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
    driftMs: Math.round(median),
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

export function normalizeHostNetworkProfile(rawCategory: unknown): HostNetworkProfile {
  if (rawCategory === 0 || String(rawCategory).trim().toLowerCase() === 'public') {
    return 'Public';
  }
  if (rawCategory === 1 || String(rawCategory).trim().toLowerCase() === 'private') {
    return 'Private';
  }
  if (
    rawCategory === 2 ||
    String(rawCategory).trim().toLowerCase() === 'domainauthenticated' ||
    String(rawCategory).trim().toLowerCase() === 'domain'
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

function normalizeWindowsPathForPrefixMatch(rawPath: string): string {
  const normalized = String(rawPath || '')
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
  return normalized;
}

/**
 * Pure helper evaluating Windows Defender ExclusionPath coverage against `chainDataDir`.
 * NEVER fabricates `'verified'` when exclusion list could not be read.
 */
export function evaluateDefenderExclusionPaths(
  exclusionPaths: string[] | null,
  chainDataDir: string,
  accessDenied = false
): { status: DefenderExclusionStatus; detail: string } {
  const cleanTarget = normalizeWindowsPathForPrefixMatch(chainDataDir);
  if (!cleanTarget) {
    return {
      status: 'unverified',
      detail: 'Chain data directory path is empty — Windows Defender exclusion status cannot be verified.',
    };
  }
  if (accessDenied || exclusionPaths === null) {
    return {
      status: 'unverified',
      detail:
        'Windows Defender exclusion list could not be read without elevated privileges — status is Unverified (run elevated PowerShell Get-MpPreference to verify).',
    };
  }

  for (const rawExcl of exclusionPaths) {
    const excl = normalizeWindowsPathForPrefixMatch(rawExcl);
    if (!excl) continue;
    if (cleanTarget === excl || cleanTarget.startsWith(`${excl}\\`)) {
      return {
        status: 'verified',
        detail: `Windows Defender exclusion verified covering chain data directory (${rawExcl}).`,
      };
    }
  }

  return {
    status: 'not_excluded',
    detail: `Chain data directory (${chainDataDir}) is NOT listed in Windows Defender ExclusionPath.`,
  };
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
  const blockingRule = relevantEnabledRules.find((r) => {
    if (normalizeFirewallAction(r.Action) !== 'block') return false;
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

export function generateRealisticTxHash(seed: string): string {
  return crypto
    .createHash('sha256')
    .update(`${seed}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`)
    .digest('hex');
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

  const rows = events.map((ev) =>
    [
      ev.timestamp,
      ev.eventType,
      ev.poolLabel,
      ev.mlAmount.toFixed(6),
      ev.unit,
      ev.usdPriceAtEvent.toFixed(4),
      ev.usdValueAtEvent.toFixed(2),
      ev.feeMl.toFixed(6),
      ev.destinationAddress,
      ev.blockHeight,
      ev.txHash,
      ev.notes,
    ]
      .map(escapeSafeCsvCell)
      .join(',')
  );

  return [headers.map(escapeSafeCsvCell).join(','), ...rows].join('\r\n');
}

function querySingleSntpHost(
  host: string,
  timeoutMs = 3000
): Promise<{ driftMs: number; roundTripDelayMs: number; host: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    let sock: dgram.Socket | null = null;
    const finish = (val: { driftMs: number; roundTripDelayMs: number; host: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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

    try {
      sock = dgram.createSocket('udp4');
      const t1SendMs = Date.now();
      const reqPacket = buildSntpRequestPacket(t1SendMs);
      const expectedOriginate = Buffer.from(reqPacket.subarray(40, 48));

      sock.once('error', () => finish(null));
      sock.on('message', (msg) => {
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

      sock.send(reqPacket, 0, reqPacket.length, 123, host, (err) => {
        if (err) finish(null);
      });
    } catch {
      finish(null);
    }
  });
}

async function querySntpPools(): Promise<ClockProbeMeasurement | null> {
  const results = await Promise.all(SNTP_POOL_HOSTS.map((host) => querySingleSntpHost(host, 3000)));
  const valid = results.filter(
    (r): r is { driftMs: number; roundTripDelayMs: number; host: string } => r !== null
  );
  if (valid.length === 0) return null;
  const median = computeMedianNumber(valid.map((v) => v.driftMs));
  if (median === null) return null;
  return {
    driftMs: Math.round(median),
    sourceLabel: `RFC 4330 SNTP UDP/123 (${valid.length}/${SNTP_POOL_HOSTS.length} pools: ${valid.map((v) => v.host).join(', ')})`,
    measurementMethod: 'sntp',
    measuredSampleCount: valid.length,
  };
}

function queryW32tmStripchartAsync(): Promise<ClockProbeMeasurement | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const w32tmExe = resolveSystem32Binary('w32tm.exe');
      execFile(
        w32tmExe,
        ['/stripchart', '/computer:time.cloudflare.com', '/samples:3', '/dataonly'],
        { encoding: 'utf8', timeout: 6000, windowsHide: true },
        (err, stdout) => {
          if (err && !stdout) {
            resolve(null);
            return;
          }
          const parsed = parseW32tmStripchartOutput(String(stdout || ''));
          if (!parsed) {
            resolve(null);
            return;
          }
          resolve({
            driftMs: parsed.driftMs,
            sourceLabel: `Windows Time Stripchart (time.cloudflare.com, ${parsed.sampleCount} samples)`,
            measurementMethod: 'w32tm_stripchart',
            measuredSampleCount: parsed.sampleCount,
          });
        }
      );
    } catch {
      resolve(null);
    }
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
        { encoding: 'utf8', timeout: 3000, windowsHide: true },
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
  private readonly onConsolidationRecorded: ConsolidationEventCallback;
  private peerProbeCallback: LivePeerProbeCallback | null = null;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private simulatedClockDriftMs: number | null = null;
  private simulatedLowPeerCount: number | null = null;
  private lastRealClockMeasurement: ClockProbeMeasurement | null = null;

  // Keep simulation UTXO counters isolated from Mainnet display so Mainnet never leaks fake sim stats
  private simUtxoCounters = {
    spendableSmallUtxoCount: 4,
    spendableConsolidatedUtxoCount: 1,
    totalConsolidationsRun: 1,
    totalUtxosMerged: 14,
    lastConsolidatedAt: new Date(Date.now() - 3_600_000 * 6).toISOString() as string | null,
    lastConsolidationTxHash: generateRealisticTxHash('initial-utxo-consolidation') as string | null,
  };

  constructor(
    log: LogCallback,
    getContext: ContextProvider,
    onConsolidationRecorded: ConsolidationEventCallback,
    opts?: {
      peerProbeCallback?: LivePeerProbeCallback;
      disableAutoStartupProbes?: boolean;
    }
  ) {
    this.log = log;
    this.getContext = getContext;
    this.onConsolidationRecorded = onConsolidationRecorded;
    this.peerProbeCallback = opts?.peerProbeCallback ?? null;

    const nowIso = new Date().toISOString();
    const nextCheckIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();

    this.state = {
      utxoConsolidation: {
        autoConsolidateEnabled: true,
        spendableSmallUtxoCount: this.simUtxoCounters.spendableSmallUtxoCount,
        spendableConsolidatedUtxoCount: this.simUtxoCounters.spendableConsolidatedUtxoCount,
        lockedUnbondingUtxoCount: 0,
        fragmentThresholdCount: 12,
        idleLowFeeWindowActive: true,
        estimatedFeeRateMlPerTx: 0.01,
        status: 'optimal',
        statusSummary:
          'Staging Vault UTXOs are clean (4 small + 1 consolidated · Simulation sandbox). Auto-consolidates during idle low-fee windows at >= 12 small UTXOs while skipping 7,200-block unbonding locks.',
        totalConsolidationsRun: this.simUtxoCounters.totalConsolidationsRun,
        totalUtxosMerged: this.simUtxoCounters.totalUtxosMerged,
        lastConsolidatedAt: this.simUtxoCounters.lastConsolidatedAt,
        lastConsolidationTxHash: this.simUtxoCounters.lastConsolidationTxHash,
        managedByWalletDaemon: false,
        poolCount: 0,
        utxoCount: 5,
        lockedUnbondingPoolCount: 0,
        simulationOnly: true,
      },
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
        defenderExclusionStatus: 'unverified',
        defenderExclusionDetail: 'Host exposure audit has not been run yet.',
        defenderCheckedPath: null,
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
  }

  public getState(): StakingSafeguardsState {
    return this.state;
  }

  public exportPersistedConfig(): PersistedSafeguardsPreferences {
    return {
      autoConsolidateEnabled: this.state.utxoConsolidation.autoConsolidateEnabled,
      fragmentThresholdCount: clampFragmentThresholdCount(
        this.state.utxoConsolidation.fragmentThresholdCount
      ),
      clockAutoSyncEnabled: this.state.clockDrift.autoSyncEnabled,
    };
  }

  public hydratePersistedConfig(prefs?: PersistedSafeguardsPreferences | null): void {
    if (!prefs || typeof prefs !== 'object') return;
    if (typeof prefs.autoConsolidateEnabled === 'boolean') {
      this.state.utxoConsolidation.autoConsolidateEnabled = prefs.autoConsolidateEnabled;
    }
    if (typeof prefs.fragmentThresholdCount === 'number' && Number.isFinite(prefs.fragmentThresholdCount)) {
      this.state.utxoConsolidation.fragmentThresholdCount = clampFragmentThresholdCount(
        prefs.fragmentThresholdCount
      );
    }
    if (typeof prefs.clockAutoSyncEnabled === 'boolean') {
      this.state.clockDrift.autoSyncEnabled = prefs.clockAutoSyncEnabled;
    }
  }

  public getEffectivePeerCount(basePeerCount: number): number {
    return this.simulatedLowPeerCount !== null ? this.simulatedLowPeerCount : basePeerCount;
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
        '0 Mintlayer peers connected — check Windows Firewall rule for node-daemon.exe (TCP 3031) or your VPN tunnel / split-tunnel settings.';
    } else if (effectivePeers < pf.minHealthyPeers) {
      pf.peerHealth = 'low_peers_warning';
      pf.peerWarningActive = true;
      pf.warningMessage = `Only ${effectivePeers} peers connected (< ${pf.minHealthyPeers} recommended). Verify Windows Firewall allows node-daemon.exe on TCP port ${pf.p2pListenPort}.`;
    } else {
      pf.peerHealth = 'healthy';
      pf.peerWarningActive = false;
      pf.warningMessage = null;
    }

    // 2. Update UTXO Consolidation status honestly (distinct poolCount vs utxoCount; never leak sim stats into Mainnet)
    const uc = this.state.utxoConsolidation;
    uc.poolCount = ctx.lockedUnbondingPoolCount;
    uc.lockedUnbondingPoolCount = ctx.lockedUnbondingPoolCount;
    uc.idleLowFeeWindowActive = ctx.isNodeSynced && uc.estimatedFeeRateMlPerTx <= 0.02;

    if (ctx.mode === 'mainnet') {
      uc.managedByWalletDaemon = true;
      uc.simulationOnly = false;
      uc.status = 'managed_by_wallet_daemon';
      uc.utxoCount = null;
      uc.spendableSmallUtxoCount = 0;
      uc.spendableConsolidatedUtxoCount = 0;
      uc.lockedUnbondingUtxoCount = 0;
      uc.totalConsolidationsRun = 0;
      uc.totalUtxosMerged = 0;
      uc.lastConsolidatedAt = null;
      uc.lastConsolidationTxHash = null;
      const daemonTag = ctx.liveWalletRpcConnected ? 'wallet-rpc-daemon' : 'Live Mainnet';
      uc.statusSummary = `[${daemonTag}] Coin selection and UTXO consolidation are managed directly by local wallet-rpc-daemon (${ctx.lockedUnbondingPoolCount} unbonding pool(s) tracked; ML-PoolOps does not broadcast synthetic consolidations on Mainnet).`;
    } else {
      uc.managedByWalletDaemon = false;
      uc.simulationOnly = true;
      uc.spendableSmallUtxoCount = this.simUtxoCounters.spendableSmallUtxoCount;
      uc.spendableConsolidatedUtxoCount = this.simUtxoCounters.spendableConsolidatedUtxoCount;
      uc.totalConsolidationsRun = this.simUtxoCounters.totalConsolidationsRun;
      uc.totalUtxosMerged = this.simUtxoCounters.totalUtxosMerged;
      uc.lastConsolidatedAt = this.simUtxoCounters.lastConsolidatedAt;
      uc.lastConsolidationTxHash = this.simUtxoCounters.lastConsolidationTxHash;
      uc.lockedUnbondingUtxoCount = ctx.lockedUnbondingPoolCount;
      uc.utxoCount = uc.spendableSmallUtxoCount + uc.spendableConsolidatedUtxoCount;

      if (
        uc.autoConsolidateEnabled &&
        uc.spendableSmallUtxoCount >= uc.fragmentThresholdCount &&
        uc.idleLowFeeWindowActive &&
        ctx.stagingVaultBalanceMl > 0
      ) {
        this.runUtxoConsolidationInternal('Automatic idle low-fee background consolidation');
      } else if (uc.spendableSmallUtxoCount >= uc.fragmentThresholdCount) {
        uc.status = uc.idleLowFeeWindowActive ? 'fragmented_waiting_idle' : 'skipped_busy';
        uc.statusSummary = uc.autoConsolidateEnabled
          ? `[Simulation] ${uc.spendableSmallUtxoCount} small UTXOs queued — waiting for idle low-fee window (${ctx.lockedUnbondingPoolCount} unbonding pool(s) untouched).`
          : `[Simulation] ${uc.spendableSmallUtxoCount} fragmented small UTXOs detected — enable Auto-Consolidate or click Consolidate Now in Simulation sandbox.`;
      } else {
        uc.status = 'optimal';
        uc.statusSummary = `[Simulation] Staging Vault UTXOs healthy (${uc.spendableSmallUtxoCount} small · ${uc.spendableConsolidatedUtxoCount} consolidated · ${ctx.lockedUnbondingPoolCount} unbonding pool(s) untouched).`;
      }
    }

    // 3. Recompute Tax Ledger Summary strictly isolated by operating mode (ML vs simML)
    const expectedUnit = ctx.mode === 'mainnet' ? 'ML' : 'simML';
    const modeScopedLedger = taxLedger.filter((ev) => ev.unit === expectedUnit);
    let harvestCount = 0;
    let sweepCount = 0;
    let poolCreationCount = 0;
    let decommissionCount = 0;
    let totalTaxableRewardsMl = 0;
    let totalTaxableRewardsUsd = 0;

    for (const ev of modeScopedLedger) {
      if (ev.eventType === 'reward_harvest') {
        harvestCount += 1;
        totalTaxableRewardsMl += ev.mlAmount;
        totalTaxableRewardsUsd += ev.usdValueAtEvent;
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

  public recordIncomingStagingUtxo(count = 1): void {
    const delta = Math.max(1, Math.round(count));
    this.simUtxoCounters.spendableSmallUtxoCount += delta;
    if (this.getContext().mode !== 'mainnet') {
      this.state.utxoConsolidation.spendableSmallUtxoCount =
        this.simUtxoCounters.spendableSmallUtxoCount;
    }
  }

  public resetStagingUtxosAfterPoolLaunch(): void {
    this.simUtxoCounters.spendableSmallUtxoCount = Math.min(
      2,
      this.simUtxoCounters.spendableSmallUtxoCount
    );
    this.simUtxoCounters.spendableConsolidatedUtxoCount = 1;
    if (this.getContext().mode !== 'mainnet') {
      this.state.utxoConsolidation.spendableSmallUtxoCount =
        this.simUtxoCounters.spendableSmallUtxoCount;
      this.state.utxoConsolidation.spendableConsolidatedUtxoCount = 1;
    }
  }

  public updateConfig(partial: PersistedSafeguardsPreferences): void {
    if (typeof partial.autoConsolidateEnabled === 'boolean') {
      this.state.utxoConsolidation.autoConsolidateEnabled = partial.autoConsolidateEnabled;
    }
    if (
      typeof partial.fragmentThresholdCount === 'number' &&
      Number.isFinite(partial.fragmentThresholdCount)
    ) {
      this.state.utxoConsolidation.fragmentThresholdCount = clampFragmentThresholdCount(
        partial.fragmentThresholdCount
      );
    }
    if (typeof partial.clockAutoSyncEnabled === 'boolean') {
      this.state.clockDrift.autoSyncEnabled = partial.clockAutoSyncEnabled;
    }
    this.log(
      'watchdog',
      'Updated 24/7 Production Safeguard settings',
      `Auto-UTXO Consolidation: ${this.state.utxoConsolidation.autoConsolidateEnabled ? 'ON' : 'OFF'} (threshold ${this.state.utxoConsolidation.fragmentThresholdCount} UTXOs) · Auto Clock Sync: ${this.state.clockDrift.autoSyncEnabled ? 'ON' : 'OFF'}.`,
      'info'
    );
  }

  public consolidateNow(): {
    ok: boolean;
    managedByWalletDaemon?: boolean;
    message: string;
  } {
    return this.triggerManualUtxoConsolidation();
  }

  public triggerManualUtxoConsolidation(): {
    ok: boolean;
    managedByWalletDaemon?: boolean;
    message: string;
  } {
    const ctx = this.getContext();
    if (ctx.mode === 'mainnet') {
      return {
        ok: false,
        managedByWalletDaemon: true,
        message:
          'Live Mainnet UTXO coin selection and consolidation are managed automatically by local wallet-rpc-daemon. ML-PoolOps does not broadcast manual UTXO consolidation transactions on Mainnet.',
      };
    }
    const uc = this.state.utxoConsolidation;
    if (this.simUtxoCounters.spendableSmallUtxoCount < 2) {
      return {
        ok: true,
        managedByWalletDaemon: false,
        message: 'Staging Vault UTXOs are already consolidated (fewer than 2 small UTXOs).',
      };
    }
    const merged = this.runUtxoConsolidationInternal('Manual operator UTXO consolidation');
    return {
      ok: true,
      managedByWalletDaemon: false,
      message: `[Simulation] Consolidated ${merged} small spendable UTXOs locally into 1 clean input (sandbox only — no live Mainnet RPC broadcast; 7,200-block unbonding pools untouched).`,
    };
  }

  private runUtxoConsolidationInternal(reason: string): number {
    const ctx = this.getContext();
    if (ctx.mode !== 'simulation') {
      return 0;
    }
    const uc = this.state.utxoConsolidation;
    const mergedCount = this.simUtxoCounters.spendableSmallUtxoCount;
    const txHash = generateRealisticTxHash(`sim-utxo-consolidate-${mergedCount}`);
    const nowIso = new Date().toISOString();

    this.simUtxoCounters.spendableSmallUtxoCount = 0;
    this.simUtxoCounters.spendableConsolidatedUtxoCount = Math.max(
      1,
      this.simUtxoCounters.spendableConsolidatedUtxoCount
    );
    this.simUtxoCounters.totalConsolidationsRun += 1;
    this.simUtxoCounters.totalUtxosMerged += mergedCount;
    this.simUtxoCounters.lastConsolidatedAt = nowIso;
    this.simUtxoCounters.lastConsolidationTxHash = txHash;

    uc.spendableSmallUtxoCount = 0;
    uc.spendableConsolidatedUtxoCount = this.simUtxoCounters.spendableConsolidatedUtxoCount;
    uc.utxoCount = uc.spendableConsolidatedUtxoCount;
    uc.totalConsolidationsRun = this.simUtxoCounters.totalConsolidationsRun;
    uc.totalUtxosMerged = this.simUtxoCounters.totalUtxosMerged;
    uc.lastConsolidatedAt = nowIso;
    uc.lastConsolidationTxHash = txHash;
    uc.status = 'optimal';
    uc.statusSummary = `[Simulation] Consolidated ${mergedCount} small UTXOs locally into 1 clean Staging Vault input (sandbox only — no Mainnet RPC broadcast; skipped ${ctx.lockedUnbondingPoolCount} unbonding pool(s)).`;

    this.onConsolidationRecorded({
      mergedCount,
      feeMl: uc.estimatedFeeRateMlPerTx,
      txHash,
      stagingBalanceMl: ctx.stagingVaultBalanceMl,
    });

    this.log(
      'lifecycle',
      `[Simulation] UTXO Consolidation merged ${mergedCount} small inputs locally (${uc.estimatedFeeRateMlPerTx} ${ctx.unitLabel} est. fee)`,
      `${reason} · Local preview ref ${txHash.slice(0, 16)}… (simulated/local tracking only — not a Mainnet wallet-rpc-daemon broadcast). Respecting ${ctx.lockedUnbondingPoolCount} active 7,200-block unbonding pool(s).`,
      'info'
    );

    return mergedCount;
  }

  public simulateFragmentedUtxos(): void {
    this.simUtxoCounters.spendableSmallUtxoCount += 14;
    this.state.utxoConsolidation.spendableSmallUtxoCount =
      this.simUtxoCounters.spendableSmallUtxoCount;
    this.log(
      'lifecycle',
      `Drill: Simulated +14 fragmented small UTXOs in Staging Vault (${this.simUtxoCounters.spendableSmallUtxoCount} total)`,
      'Triggers background low-fee UTXO consolidation automatically when Auto-Consolidate is ON in Simulation Mode.',
      'warning'
    );
  }

  public clearSimulationDrills(): void {
    this.simulatedLowPeerCount = null;
    if (this.simulatedClockDriftMs !== null) {
      this.simulatedClockDriftMs = null;
      const nowIso = new Date().toISOString();
      const nextIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();
      if (this.lastRealClockMeasurement) {
        this.applyClockDriftMeasurement(this.lastRealClockMeasurement, nowIso, nextIso);
      } else {
        this.applyUnknownClockState(nowIso, nextIso, 'Clock drift drill cleared — awaiting live SNTP probe.');
      }
    }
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
      '$prof = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object -First 1',
      '$activeCat = if ($prof) { [string]$prof.NetworkCategory } else { "Unknown" }',
      '[PSCustomObject]@{ rules = $matching; activeProfile = $activeCat } | ConvertTo-Json -Depth 4 -Compress',
    ].join('\n');

    const psOutput = await new Promise<{ ok: boolean; stdout: string }>((resolve) => {
      try {
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        execFile(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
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
          { encoding: 'utf8', timeout: 3000, windowsHide: true },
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
    this.simulatedLowPeerCount = null;
    const pf = this.state.peerFirewall;
    const nowIso = new Date().toISOString();
    pf.lastPeerReconnectAttemptAt = nowIso;
    pf.lastCheckedAt = nowIso;

    const probeFn = livePeerProbe ?? this.peerProbeCallback;
    if (probeFn) {
      try {
        const res = await probeFn();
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
        '0 Mintlayer peers connected — check Windows Firewall rule for node-daemon.exe (TCP 3031) or your VPN tunnel.';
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
    this.simulatedLowPeerCount = null;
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
   * Honest local host exposure audit (Tier 1 #7):
   * 1. Checks `Get-NetTCPConnection -State Listen` for non-loopback `node-daemon` / `wallet-rpc-daemon` RPC sockets.
   * 2. Checks `Get-NetConnectionProfile` for Public / Private / DomainAuthenticated network profile.
   * 3. Checks Windows Defender `(Get-MpPreference).ExclusionPath` honestly ('verified' | 'not_excluded' | 'unverified').
   */
  public async runHostExposureAudit(chainDataDir: string): Promise<HostExposureAudit> {
    const nowIso = new Date().toISOString();
    const resolvedChainDir = chainDataDir ? path.resolve(chainDataDir) : '';

    if (process.platform !== 'win32') {
      const audit: HostExposureAudit = {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        defenderExclusionStatus: 'unverified',
        defenderExclusionDetail:
          'Windows Defender & NetConnectionProfile exposure audit requires Windows PowerShell.',
        defenderCheckedPath: resolvedChainDir || null,
        lastCheckedAt: nowIso,
        probeError: 'Non-Windows host',
      };
      this.state.hostExposure = audit;
      return audit;
    }

    // Zero command injection: chainDataDir is NOT interpolated into PowerShell; comparison occurs in TypeScript!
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
      '$prof = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object -First 1',
      '$activeCat = if ($prof) { [string]$prof.NetworkCategory } else { "Unknown" }',
      '$activeAlias = if ($prof) { [string]$prof.InterfaceAlias } else { $null }',
      '$defDenied = $false',
      '$defPaths = $null',
      'try {',
      '  $mp = Get-MpPreference -ErrorAction Stop',
      '  if ($null -ne $mp) {',
      '    $defPaths = @($mp.ExclusionPath | Where-Object { $_ })',
      '  } else { $defDenied = $true }',
      '} catch {',
      '  $defDenied = $true',
      '}',
      '[PSCustomObject]@{ sockets = $listenSockets; activeProfile = $activeCat; activeAdapter = $activeAlias; defenderDenied = $defDenied; defenderPaths = $defPaths } | ConvertTo-Json -Depth 4 -Compress',
    ].join('\n');

    const probe = await new Promise<{ ok: boolean; stdout: string; error: string | null }>((resolve) => {
      try {
        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        execFile(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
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

    if (!probe.ok) {
      const audit: HostExposureAudit = {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        defenderExclusionStatus: 'unverified',
        defenderExclusionDetail:
          'Unable to inspect Windows Defender exclusion list or host sockets (probe error).',
        defenderCheckedPath: resolvedChainDir || null,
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
        defenderDenied?: unknown;
        defenderPaths?: unknown;
      };
      const exposedRpcSockets = parseExposedRpcSockets(
        normalizeJsonArray<RawListeningSocketRecord>(parsed.sockets)
      );
      const activeNetworkProfile = normalizeHostNetworkProfile(parsed.activeProfile);
      const activeNetworkAdapterName =
        typeof parsed.activeAdapter === 'string' && parsed.activeAdapter.trim()
          ? parsed.activeAdapter.trim()
          : null;
      const defenderDenied = parsed.defenderDenied === true;
      const defenderPaths: string[] | null = defenderDenied
        ? null
        : Array.isArray(parsed.defenderPaths)
          ? parsed.defenderPaths.map((p) => String(p))
          : typeof parsed.defenderPaths === 'string'
            ? [parsed.defenderPaths]
            : [];

      const defEval = evaluateDefenderExclusionPaths(
        defenderPaths,
        resolvedChainDir,
        defenderDenied
      );

      const audit: HostExposureAudit = {
        exposedRpcSockets,
        activeNetworkProfile,
        activeNetworkAdapterName,
        defenderExclusionStatus: defEval.status,
        defenderExclusionDetail: defEval.detail,
        defenderCheckedPath: resolvedChainDir || null,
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
        defenderExclusionStatus: 'unverified',
        defenderExclusionDetail: 'Host exposure audit returned unparseable JSON output.',
        defenderCheckedPath: resolvedChainDir || null,
        lastCheckedAt: nowIso,
        probeError: 'Malformed host exposure audit JSON',
      };
      this.state.hostExposure = audit;
      return audit;
    }
  }

  public simulateLowPeers(): void {
    this.simulatedLowPeerCount = 2;
    this.state.peerFirewall.activePeerCount = 2;
    this.state.peerFirewall.peerHealth = 'low_peers_warning';
    this.state.peerFirewall.peerWarningActive = true;
    this.state.peerFirewall.warningMessage =
      'Only 2 peers connected (< 4 recommended). Check Windows Firewall rule for node-daemon.exe (TCP 3031) or your VPN tunnel / split-tunnel settings.';
    this.state.peerFirewall.lastCheckedAt = new Date().toISOString();

    this.log(
      'watchdog',
      'Drill: Peer count dropped to 2 (< 4 minimum threshold)',
      'System Health Pill switched to Low Peers Warning. Click "Verify Firewall & Reconnect Peers" to restore healthy peer connectivity.',
      'warning'
    );
  }

  private async measureHttpsDateFallback(): Promise<ClockProbeMeasurement | null> {
    for (const url of ALLOWED_TIME_CHECK_URLS) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      try {
        const t0 = Date.now();
        const res = await fetch(url, {
          method: 'HEAD',
          redirect: 'error',
          signal: controller.signal,
          headers: { 'User-Agent': 'ML-PoolOps-ClockGuard' },
        });
        const t1 = Date.now();
        const dateHeader = res.headers.get('date');
        if (dateHeader) {
          const remoteMs = Date.parse(dateHeader);
          if (Number.isFinite(remoteMs)) {
            const halfRtt = Math.round((t1 - t0) / 2);
            const estimatedNow = remoteMs + halfRtt;
            // Honest unshrunk HTTP Date delta (no artificial 0.15x shrinkage)
            const driftMs = Math.round(t1 - estimatedNow);
            const sourceLabel = url.includes('mintlayer.org')
              ? 'Mintlayer HTTPS Date Fallback (1s resolution)'
              : 'GitHub HTTPS Date Fallback (1s resolution)';
            return {
              driftMs,
              sourceLabel,
              measurementMethod: 'https_date',
              measuredSampleCount: 1,
            };
          }
        }
      } catch {
        // Try next allowlisted HTTPS reference endpoint
      } finally {
        clearTimeout(timeout);
      }
    }
    return null;
  }

  private async measureNetworkClockDrift(): Promise<ClockProbeMeasurement | null> {
    // 1. Primary: RFC 4330 SNTP UDP/123 millisecond median across 3 independent pools
    const sntp = await querySntpPools();
    if (sntp) return sntp;

    // 2. Secondary (Windows): unprivileged w32tm /stripchart millisecond probe
    const stripchart = await queryW32tmStripchartAsync();
    if (stripchart) return stripchart;

    // 3. Tertiary: allowlisted HTTPS Date fallback (redirect: 'error', zero artificial shrinkage)
    return this.measureHttpsDateFallback();
  }

  public async checkClockDrift(userInitiated = true): Promise<void> {
    if (this.disposed) return;
    const cd = this.state.clockDrift;

    // Preserve active simulation drill on background ticks
    if (this.simulatedClockDriftMs !== null && !userInitiated) {
      return;
    }

    const wasDrillActive = this.simulatedClockDriftMs !== null;
    if (wasDrillActive && userInitiated) {
      this.simulatedClockDriftMs = null;
    }

    const [probe, w32TimeStatus] = await Promise.all([
      this.measureNetworkClockDrift(),
      queryW32TimeServiceStatusAsync(),
    ]);
    if (this.disposed) return;

    cd.w32TimeServiceStatus = w32TimeStatus;
    const nowIso = new Date().toISOString();
    const nextCheckIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();

    if (probe) {
      this.lastRealClockMeasurement = probe;
      this.applyClockDriftMeasurement(probe, nowIso, nextCheckIso);
    } else {
      // Fail closed when offline/all probes fail — NEVER preserve stale fake 'healthy' +14 ms!
      this.applyUnknownClockState(
        nowIso,
        nextCheckIso,
        'Unable to reach SNTP UDP/123, w32tm stripchart, or HTTPS time references (clock drift unverified offline).'
      );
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
              ? `System Clock Drift Amber Warning: ${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms (> ${AMBER_WARNING_DRIFT_MS} ms)`
              : `System Clock Accuracy Verified (${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms via ${cd.measurementMethod})`;
      this.log('watchdog', title, cd.plainEnglishSummary, severity);
    }

    // Auto-trigger Windows Time sync if critical drift exceeds 1,500 ms and auto-sync is enabled
    if (cd.alertActive && cd.autoSyncEnabled && process.platform === 'win32') {
      await this.triggerWindowsTimeSync();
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

  public simulateClockDriftExceeded(): void {
    this.simulatedClockDriftMs = 3_840; // +3.84 seconds (> 1.5s critical threshold)
    const nowIso = new Date().toISOString();
    const nextIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();
    this.applyClockDriftMeasurement(
      {
        driftMs: this.simulatedClockDriftMs,
        sourceLabel: 'Simulated Clock Drift Drill (+3.84s)',
        measurementMethod: 'sntp',
        measuredSampleCount: 3,
      },
      nowIso,
      nextIso
    );
    this.log(
      'watchdog',
      'Drill: System Clock Drift exceeded 1.5s (+3.84s detected)',
      'Proof-of-Stake block slots require tight clock accuracy. Live Mainnet pre-flight gate paused until Windows Time sync completes.',
      'critical'
    );
  }

  public async triggerWindowsTimeSync(): Promise<{
    ok: boolean;
    message: string;
    requiresElevation?: boolean;
    remediationCommand?: string | null;
  }> {
    const cd = this.state.clockDrift;
    cd.status = 'syncing';
    this.simulatedClockDriftMs = null;

    let windowsResyncFailed = false;
    let requiresElevation = false;
    let windowsResyncError: string | null = null;

    if (process.platform === 'win32') {
      const w32tmExe = resolveSystem32Binary('w32tm.exe');
      const resyncRes = await new Promise<{
        ok: boolean;
        accessDenied: boolean;
        errorText: string | null;
      }>((resolve) => {
        try {
          execFile(
            w32tmExe,
            ['/resync', '/force'],
            { encoding: 'utf8', timeout: 6000, windowsHide: true },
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

      if (!resyncRes.ok) {
        windowsResyncFailed = true;
        requiresElevation = resyncRes.accessDenied || true;
        windowsResyncError = resyncRes.errorText;
      }
    }

    const [probe, w32TimeStatus] = await Promise.all([
      this.measureNetworkClockDrift(),
      queryW32TimeServiceStatusAsync(),
    ]);
    cd.w32TimeServiceStatus = w32TimeStatus;

    const nowIso = new Date().toISOString();
    const nextIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();

    if (probe) {
      this.lastRealClockMeasurement = probe;
      this.applyClockDriftMeasurement(probe, nowIso, nextIso);
    } else {
      this.applyUnknownClockState(
        nowIso,
        nextIso,
        'Post-sync clock verification unavailable offline (SNTP/w32tm/HTTPS probes failed).'
      );
    }

    const remediationCommand =
      windowsResyncFailed && process.platform === 'win32'
        ? WINDOWS_TIME_RESYNC_REMEDIATION
        : null;
    cd.requiresElevationForResync = requiresElevation;
    cd.lastResyncError = windowsResyncError;
    cd.remediationCommand = remediationCommand;

    // Never return ok: true when Windows resync failed or when offline re-measurement failed!
    const ok = !windowsResyncFailed && probe !== null && !cd.alertActive;
    cd.lastSyncSucceeded = ok;
    if (ok) {
      cd.lastSyncedAt = nowIso;
    }

    const signedMs = `${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms`;
    let msg: string;
    if (windowsResyncFailed) {
      msg = `Windows Time resync failed (Administrator elevation required under standard user session): ${windowsResyncError || 'Access Denied'}. Run elevated PowerShell: ${WINDOWS_TIME_RESYNC_REMEDIATION}${probe ? ` (current measured drift: ${signedMs})` : ' (clock drift currently unverified offline)'}.`;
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
          ? 'Windows Time sync requires Administrator elevation'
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
  }

  public resetSimulationDrills(): void {
    const hadClockDrill = this.simulatedClockDriftMs !== null;
    this.simulatedClockDriftMs = null;
    this.simulatedLowPeerCount = null;
    const nowIso = new Date().toISOString();
    const nextIso = new Date(Date.now() + CLOCK_CHECK_INTERVAL_MS).toISOString();

    if (hadClockDrill) {
      if (this.lastRealClockMeasurement) {
        this.applyClockDriftMeasurement(this.lastRealClockMeasurement, nowIso, nextIso);
      } else {
        this.applyUnknownClockState(
          nowIso,
          nextIso,
          'Simulation clock drill cleared — awaiting next live SNTP verification.'
        );
      }
    }

    this.state.peerFirewall.peerHealth = 'healthy';
    this.state.peerFirewall.peerWarningActive = false;
    this.state.peerFirewall.warningMessage = null;
    this.state.peerFirewall.peerCountStale = false;
    this.state.peerFirewall.peerCountError = null;
    this.state.peerFirewall.lastCheckedAt = nowIso;

    this.simUtxoCounters.spendableSmallUtxoCount = 4;
    this.simUtxoCounters.spendableConsolidatedUtxoCount = 1;
    if (this.getContext().mode === 'simulation') {
      this.state.utxoConsolidation.spendableSmallUtxoCount = 4;
      this.state.utxoConsolidation.spendableConsolidatedUtxoCount = 1;
      this.state.utxoConsolidation.status = 'optimal';
    }
  }
}
