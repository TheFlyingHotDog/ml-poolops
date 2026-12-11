import { execFile } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import type {
  AuditLogEntry,
  TailscaleExitNodeStatus,
  VpnAdapterInfo,
  VpnLeakDiagnostics,
  VpnLinkState,
  VpnNetworkGuardConfig,
  VpnNetworkGuardStatus,
  WireGuardPeerTelemetry,
  WireGuardTelemetryStatus,
} from '../shared/types.ts';
import { resolveWindowsPowerShellPath } from './vaultCrypto.ts';

/**
 * Real Windows VPN Tunnel, Split-Tunnel Coherence, IPv6/DNS Leak,
 * Kill-Switch Policy Audit, and Opt-In Staking Policy Guard.
 *
 * Strictly read-only OS probes using absolute System32 PowerShell with
 * zero command injection, short timeouts, and explicit virtual-adapter exclusion
 * (Hyper-V, vEthernet, WSL, Docker, VMware, VirtualBox, Loopback, Bluetooth, Teredo, ISATAP).
 */

export const VPN_KILLSWITCH_FIREWALL_GROUP = 'ML-PoolOps-VPN-KillSwitch';
export const DEFAULT_VPN_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_DROP_HYSTERESIS_SAMPLES = 3;
export const WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC = 180;

const ALLOWED_EGRESS_IP_URLS = [
  'https://api.ipify.org?format=json',
  'https://ifconfig.me/ip',
] as const;

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

export interface RawNetAdapterInput {
  Name?: string;
  InterfaceDescription?: string;
  ifIndex?: number;
  InterfaceIndex?: number;
  Status?: string;
  Ipv4Addresses?: string[] | string;
  Ipv6Addresses?: string[] | string;
}

export interface RawDefaultRouteInput {
  InterfaceIndex?: number;
  ifIndex?: number;
  RouteMetric?: number;
  InterfaceMetric?: number;
  NextHop?: string;
  DestinationPrefix?: string;
}

export interface RawVpnConnectionInput {
  Name?: string;
  ConnectionStatus?: string;
  TunnelType?: string;
  ServerAddress?: string;
}

export interface RawNodeSocketInput {
  LocalAddress?: string;
  LocalPort?: number;
  RemoteAddress?: string;
  RemotePort?: number;
  State?: string | number;
  OwningProcess?: number;
}

export interface RawDnsClientEntry {
  InterfaceAlias?: string;
  InterfaceIndex?: number;
  ServerAddresses?: string[] | string;
  AddressFamily?: number | string;
}

export interface RawDohServerEntry {
  ServerAddress?: string;
  DohTemplate?: string;
  AllowFallbackToUdp?: boolean;
  AutoUpgrade?: boolean;
}

export interface RawFirewallRuleSummary {
  Name?: string;
  DisplayName?: string;
  Enabled?: boolean | number | string;
  Direction?: string | number;
  Action?: string | number;
}

export interface AdapterClassificationResult {
  vpnAdapters: VpnAdapterInfo[];
  nonVpnPhysicalAdapters: VpnAdapterInfo[];
  excludedVirtualAdapters: string[];
  primaryVpnAdapter: VpnAdapterInfo | null;
  defaultRouteIfIndex: number | null;
  defaultRouteUsesVpn: boolean | null;
}

export interface SplitTunnelCoherenceResult {
  outboundSocketCount: number;
  nodeDaemonSocketsOnVpn: boolean | null;
  splitTunnelCoherent: boolean | null;
  leakingLocalAddresses: string[];
}

export interface VpnHysteresisInput {
  vpnDetected: boolean;
  vpnLinkState: VpnLinkState;
  splitTunnelCoherent: boolean | null;
  probeFailed: boolean;
  previousConsecutiveDropSamples: number;
  previousStakingPausedByVpnGuard: boolean;
  config: VpnNetworkGuardConfig;
}

export interface VpnHysteresisResult {
  consecutiveDropSamples: number;
  dropDetected: boolean;
  shouldTriggerStakingPause: boolean;
  stakingPausedByVpnGuard: boolean;
  manualResumeRequired: boolean;
  reason: string | null;
}

export interface VpnNetworkGuardOptions {
  log?: LogCallback;
  initialConfig?: Partial<VpnNetworkGuardConfig>;
  onVpnDropTriggerStakingPause?: (
    reason: string,
    status: VpnNetworkGuardStatus
  ) => void | Promise<void>;
  onVpnStateChange?: (
    prev: VpnLinkState,
    next: VpnLinkState,
    status: VpnNetworkGuardStatus
  ) => void;
  onEgressIpChanged?: (
    previousIp: string,
    currentIp: string,
    status: VpnNetworkGuardStatus
  ) => void;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
}

// Virtual / non-VPN host adapters that MUST NEVER trigger false-positive VPN detection
const EXCLUDED_VIRTUAL_ADAPTER_PATTERNS: RegExp[] = [
  /\bhyper-v\b/i,
  /\bvethernet\b/i,
  /\bwsl\d*\b/i,
  /\bdocker/i,
  /\bvmware\b/i,
  /\bvmnet\d*\b/i,
  /\bvirtualbox\b/i,
  /\bvbox(?:net\d*)?\b/i,
  /\bloopback\b/i,
  /\bbluetooth\b/i,
  /\bteredo\b/i,
  /\bisatap\b/i,
  /\b6to4\b/i,
  /\bkm-test\b/i,
  /\bnpcap\b/i,
  /\bmicrosoft kernel debug\b/i,
  /\bmicrosoft wi-fi direct\b/i,
  /\bwan miniport\s*\((?:ip|ipv6|network monitor|pppoe)\)/i,
];

// Known VPN tunnel drivers, vendors, and Windows RAS VPN miniports
const VPN_MATCH_RULES: Array<{
  pattern: RegExp;
  vendorHint: string;
  tunnelType: NonNullable<VpnAdapterInfo['tunnelType']>;
}> = [
  { pattern: /\bnordlynx\b/i, vendorHint: 'NordVPN (NordLynx)', tunnelType: 'wireguard' },
  { pattern: /\bnordvpn\b/i, vendorHint: 'NordVPN', tunnelType: 'openvpn' },
  { pattern: /\bmullvad\b/i, vendorHint: 'Mullvad VPN', tunnelType: 'wireguard' },
  { pattern: /\bproton(?:\s*vpn)?\b/i, vendorHint: 'Proton VPN', tunnelType: 'wireguard' },
  { pattern: /\blightway\b/i, vendorHint: 'ExpressVPN (Lightway)', tunnelType: 'wintun' },
  { pattern: /\bexpressvpn\b/i, vendorHint: 'ExpressVPN', tunnelType: 'wintun' },
  { pattern: /\bsurfshark\b/i, vendorHint: 'Surfshark', tunnelType: 'wireguard' },
  { pattern: /\bivpn\b/i, vendorHint: 'IVPN', tunnelType: 'wireguard' },
  { pattern: /\bwindscribe\b/i, vendorHint: 'Windscribe', tunnelType: 'wireguard' },
  { pattern: /\btailscale\b/i, vendorHint: 'Tailscale', tunnelType: 'tailscale' },
  { pattern: /\bwireguard\b/i, vendorHint: 'WireGuard', tunnelType: 'wireguard' },
  { pattern: /\bwintun\b/i, vendorHint: 'Wintun Tunnel', tunnelType: 'wintun' },
  { pattern: /\bopenvpn\b/i, vendorHint: 'OpenVPN', tunnelType: 'openvpn' },
  { pattern: /\btap-win(?:dows|32)\b|\btap\s+adapter\b/i, vendorHint: 'TAP-Windows VPN', tunnelType: 'tap' },
  { pattern: /\bcisco\s+anyconnect\b|\banyconnect\b/i, vendorHint: 'Cisco AnyConnect', tunnelType: 'ras_vpn' },
  { pattern: /\bglobalprotect\b|\bpangp\b/i, vendorHint: 'GlobalProtect', tunnelType: 'ras_vpn' },
  { pattern: /\bfortinet\b|\bfortissl\b/i, vendorHint: 'Fortinet VPN', tunnelType: 'ras_vpn' },
  {
    pattern: /\bwan miniport\s*\((?:ikev2|l2tp|sstp|pptp)\)/i,
    vendorHint: 'Windows VPN (WAN Miniport)',
    tunnelType: 'ras_vpn',
  },
];

function toStringArray(raw: string[] | string | undefined | null): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  const single = String(raw).trim();
  return single ? [single] : [];
}

function normalizeArrayJson<T>(parsed: unknown): T[] {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed as T[];
  if (typeof parsed === 'object') return [parsed as T];
  return [];
}

export function normalizeIpAddress(addr: string): string {
  const trimmed = String(addr || '').trim().toLowerCase();
  const withoutZone = trimmed.split('%')[0] || '';
  if (withoutZone.startsWith('::ffff:')) {
    const v4 = withoutZone.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return withoutZone;
}

export function isExcludedVirtualAdapter(name: string, description = ''): boolean {
  const combined = `${name || ''} ${description || ''}`.trim();
  if (!combined) return false;
  return EXCLUDED_VIRTUAL_ADAPTER_PATTERNS.some((rx) => rx.test(combined));
}

export function matchVpnVendor(
  name: string,
  description = ''
): { vendorHint: string; tunnelType: NonNullable<VpnAdapterInfo['tunnelType']> } | null {
  if (isExcludedVirtualAdapter(name, description)) {
    return null;
  }
  const combined = `${name || ''} ${description || ''}`.trim();
  if (!combined) return null;
  for (const rule of VPN_MATCH_RULES) {
    if (rule.pattern.test(combined)) {
      return { vendorHint: rule.vendorHint, tunnelType: rule.tunnelType };
    }
  }
  return null;
}

function isAdapterUpStatus(status: string | undefined): boolean {
  const norm = String(status || '').trim().toLowerCase();
  return norm === 'up' || norm === 'connected' || norm === '2';
}

/**
 * Pure deterministic classifier for Windows network adapters, default routes (`0.0.0.0/0`),
 * and `Get-VpnConnection` entries. Explicitly excludes Hyper-V/WSL/Docker/VMware/VirtualBox/
 * Loopback/Bluetooth/Teredo/ISATAP adapters before any VPN vendor check.
 */
export function classifyNetworkAdapters(
  rawAdapters: RawNetAdapterInput[],
  rawDefaultRoutes: RawDefaultRouteInput[] = [],
  rawVpnConnections: RawVpnConnectionInput[] = [],
  pinnedAdapterName?: string | null
): AdapterClassificationResult {
  const connectedRasNames = new Set<string>();
  const rasTunnelHints = new Map<string, string>();
  for (const conn of rawVpnConnections || []) {
    const connName = String(conn?.Name || '').trim();
    const status = String(conn?.ConnectionStatus || '').trim().toLowerCase();
    if (connName && status === 'connected') {
      connectedRasNames.add(connName.toLowerCase());
      if (conn.TunnelType) {
        rasTunnelHints.set(connName.toLowerCase(), String(conn.TunnelType).trim());
      }
    }
  }

  // Pick lowest total metric default route (0.0.0.0/0)
  let defaultRouteIfIndex: number | null = null;
  let lowestMetric = Number.POSITIVE_INFINITY;
  for (const r of rawDefaultRoutes || []) {
    if (r.DestinationPrefix && r.DestinationPrefix !== '0.0.0.0/0') continue;
    const idx =
      typeof r.InterfaceIndex === 'number'
        ? r.InterfaceIndex
        : typeof r.ifIndex === 'number'
          ? r.ifIndex
          : null;
    if (idx === null || !Number.isFinite(idx)) continue;
    const routeMetric = typeof r.RouteMetric === 'number' && Number.isFinite(r.RouteMetric) ? r.RouteMetric : 0;
    const ifaceMetric =
      typeof r.InterfaceMetric === 'number' && Number.isFinite(r.InterfaceMetric)
        ? r.InterfaceMetric
        : 0;
    const total = routeMetric + ifaceMetric;
    if (total < lowestMetric) {
      lowestMetric = total;
      defaultRouteIfIndex = idx;
    }
  }

  const vpnAdapters: VpnAdapterInfo[] = [];
  const nonVpnPhysicalAdapters: VpnAdapterInfo[] = [];
  const excludedVirtualAdapters: string[] = [];

  for (const raw of rawAdapters || []) {
    const name = String(raw?.Name || '').trim();
    const description = String(raw?.InterfaceDescription || '').trim();
    const ifIndex =
      typeof raw?.InterfaceIndex === 'number'
        ? raw.InterfaceIndex
        : typeof raw?.ifIndex === 'number'
          ? raw.ifIndex
          : -1;
    const status = String(raw?.Status || 'Unknown').trim() || 'Unknown';
    if (!name && !description) continue;

    if (isExcludedVirtualAdapter(name, description)) {
      excludedVirtualAdapters.push(name || description);
      continue;
    }

    if (!isAdapterUpStatus(status)) {
      continue;
    }

    const ipv4Addresses = toStringArray(raw.Ipv4Addresses).map(normalizeIpAddress).filter((ip) => net.isIPv4(ip));
    const ipv6Addresses = toStringArray(raw.Ipv6Addresses).map(normalizeIpAddress).filter((ip) => net.isIPv6(ip));
    const isDefaultRoute = defaultRouteIfIndex !== null && ifIndex === defaultRouteIfIndex;

    const vendorMatch = matchVpnVendor(name, description);
    const isConnectedRas = connectedRasNames.has(name.toLowerCase());

    if (vendorMatch || isConnectedRas) {
      const rasType = rasTunnelHints.get(name.toLowerCase());
      const info: VpnAdapterInfo = {
        name: name || description,
        description,
        interfaceIndex: ifIndex,
        status: 'Up',
        vendorHint:
          vendorMatch?.vendorHint ??
          (rasType ? `Windows VPN (${rasType})` : 'Windows VPN Connection'),
        ipv4Addresses,
        ipv6Addresses,
        isDefaultRoute,
        tunnelType: vendorMatch?.tunnelType ?? 'ras_vpn',
      };
      vpnAdapters.push(info);
    } else {
      nonVpnPhysicalAdapters.push({
        name: name || description,
        description,
        interfaceIndex: ifIndex,
        status: 'Up',
        vendorHint: null,
        ipv4Addresses,
        ipv6Addresses,
        isDefaultRoute,
        tunnelType: 'unknown',
      });
    }
  }

  const normalizedPinned = (pinnedAdapterName || '').trim().toLowerCase();
  let primaryVpnAdapter: VpnAdapterInfo | null = null;
  if (normalizedPinned) {
    primaryVpnAdapter =
      vpnAdapters.find(
        (a) =>
          a.name.toLowerCase() === normalizedPinned ||
          a.description.toLowerCase() === normalizedPinned
      ) ?? null;
  }
  if (!primaryVpnAdapter) {
    primaryVpnAdapter =
      vpnAdapters.find((a) => a.isDefaultRoute) ?? vpnAdapters[0] ?? null;
  }

  const defaultRouteUsesVpn =
    defaultRouteIfIndex === null
      ? null
      : vpnAdapters.some((a) => a.interfaceIndex === defaultRouteIfIndex);

  return {
    vpnAdapters,
    nonVpnPhysicalAdapters,
    excludedVirtualAdapters,
    primaryVpnAdapter,
    defaultRouteIfIndex,
    defaultRouteUsesVpn,
  };
}

function isLoopbackOrUnspecifiedIp(ip: string): boolean {
  const norm = normalizeIpAddress(ip);
  if (!norm) return true;
  if (norm === '0.0.0.0' || norm === '::' || norm === '::1') return true;
  if (norm.startsWith('127.')) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(norm)) return true;
  return false;
}

/**
 * Checks whether active outbound `node-daemon.exe` TCP sockets bind to a VPN adapter IP
 * rather than leaking onto a physical non-VPN NIC.
 */
export function evaluateSplitTunnelCoherence(
  vpnAdapters: VpnAdapterInfo[],
  nodeDaemonSockets: RawNodeSocketInput[],
  defaultRouteUsesVpn: boolean | null
): SplitTunnelCoherenceResult {
  const outboundSockets = (nodeDaemonSockets || []).filter((sock) => {
    const state = String(sock?.State ?? '').trim().toLowerCase();
    // Ignore Listen (2) / Bound (12) sockets — we care about outbound/established P2P traffic
    if (state === 'listen' || state === '2' || state === 'bound' || state === '12' || state === 'closed') {
      return false;
    }
    const localIp = normalizeIpAddress(sock?.LocalAddress || '');
    const remoteIp = normalizeIpAddress(sock?.RemoteAddress || '');
    if (isLoopbackOrUnspecifiedIp(localIp) || isLoopbackOrUnspecifiedIp(remoteIp)) {
      return false;
    }
    return true;
  });

  if (vpnAdapters.length === 0) {
    return {
      outboundSocketCount: outboundSockets.length,
      nodeDaemonSocketsOnVpn: outboundSockets.length > 0 ? false : null,
      splitTunnelCoherent: null,
      leakingLocalAddresses: Array.from(
        new Set(outboundSockets.map((s) => normalizeIpAddress(s.LocalAddress || '')).filter(Boolean))
      ),
    };
  }

  const vpnIps = new Set<string>();
  for (const adapter of vpnAdapters) {
    for (const ip of adapter.ipv4Addresses) vpnIps.add(normalizeIpAddress(ip));
    for (const ip of adapter.ipv6Addresses) vpnIps.add(normalizeIpAddress(ip));
  }

  if (outboundSockets.length === 0) {
    return {
      outboundSocketCount: 0,
      nodeDaemonSocketsOnVpn: null,
      splitTunnelCoherent: defaultRouteUsesVpn === true ? true : null,
      leakingLocalAddresses: [],
    };
  }

  const leakingSet = new Set<string>();
  let onVpnCount = 0;
  for (const sock of outboundSockets) {
    const localIp = normalizeIpAddress(sock.LocalAddress || '');
    if (vpnIps.has(localIp)) {
      onVpnCount += 1;
    } else if (localIp) {
      leakingSet.add(localIp);
    }
  }

  const leakingLocalAddresses = Array.from(leakingSet);
  const allOnVpn = leakingLocalAddresses.length === 0 && onVpnCount > 0;
  return {
    outboundSocketCount: outboundSockets.length,
    nodeDaemonSocketsOnVpn: allOnVpn,
    splitTunnelCoherent: allOnVpn,
    leakingLocalAddresses,
  };
}

/**
 * Pure deterministic VPN drop hysteresis & staking auto-pause evaluator.
 * Requires `dropHysteresisSamples` consecutive drop/split-tunnel-leak samples before
 * latching `stakingPausedByVpnGuard = true` (when `requireVpnForStaking && autoPauseStakingOnVpnDrop`).
 */
export function evaluateVpnHysteresis(input: VpnHysteresisInput): VpnHysteresisResult {
  const threshold = Math.max(
    1,
    Math.min(20, Math.round(input.config.dropHysteresisSamples ?? DEFAULT_DROP_HYSTERESIS_SAMPLES))
  );
  const manualResumePolicy = input.config.manualResumeRequired !== false;

  // Never falsely trigger staking stop on transient OS probe errors
  if (input.probeFailed) {
    return {
      consecutiveDropSamples: input.previousConsecutiveDropSamples,
      dropDetected: false,
      shouldTriggerStakingPause: false,
      stakingPausedByVpnGuard: input.previousStakingPausedByVpnGuard,
      manualResumeRequired: input.previousStakingPausedByVpnGuard && manualResumePolicy,
      reason: null,
    };
  }

  const isSplitTunnelLeak =
    input.vpnLinkState === 'split_tunnel_leak' ||
    (input.vpnDetected && input.splitTunnelCoherent === false);
  const isVpnMissing = !input.vpnDetected || input.vpnLinkState === 'not_detected';
  const dropDetected = isSplitTunnelLeak || isVpnMissing;

  if (!dropDetected) {
    const stillLatched = input.previousStakingPausedByVpnGuard && manualResumePolicy;
    return {
      consecutiveDropSamples: 0,
      dropDetected: false,
      shouldTriggerStakingPause: false,
      stakingPausedByVpnGuard: stillLatched,
      manualResumeRequired: stillLatched,
      reason: null,
    };
  }

  const consecutiveDropSamples = input.previousConsecutiveDropSamples + 1;
  const policyActive =
    input.config.requireVpnForStaking === true &&
    input.config.autoPauseStakingOnVpnDrop === true;

  const reason = isSplitTunnelLeak
    ? `node-daemon.exe outbound sockets leaked onto a non-VPN interface for ${consecutiveDropSamples} consecutive probe(s).`
    : `No active VPN tunnel detected for ${consecutiveDropSamples} consecutive probe(s).`;

  const thresholdReached = consecutiveDropSamples >= threshold;
  const shouldTriggerStakingPause =
    policyActive && thresholdReached && !input.previousStakingPausedByVpnGuard;
  const stakingPausedByVpnGuard =
    input.previousStakingPausedByVpnGuard || shouldTriggerStakingPause;

  return {
    consecutiveDropSamples,
    dropDetected: true,
    shouldTriggerStakingPause,
    stakingPausedByVpnGuard,
    manualResumeRequired: stakingPausedByVpnGuard && manualResumePolicy,
    reason,
  };
}

/**
 * Returns true strictly for global unicast IPv6 addresses (`2000::/3`),
 * excluding link-local (`fe80::/10`), ULA (`fc00::/7`, `fd00::/8`), loopback (`::1`),
 * unspecified (`::`), multicast (`ff00::/8`), and IPv4-mapped (`::ffff:...`).
 */
export function isGlobalUnicastIpv6(rawAddress: string): boolean {
  const cleaned = String(rawAddress || '').trim().toLowerCase().split('%')[0] || '';
  if (!cleaned || !cleaned.includes(':')) return false;
  if (cleaned === '::' || cleaned === '::1') return false;
  if (cleaned.startsWith('::ffff:')) return false;
  if (!net.isIPv6(cleaned)) return false;

  const firstSegment = cleaned.split(':')[0] || '';
  if (!firstSegment) return false; // leading "::" is never in 2000::/3
  const firstGroup = Number.parseInt(firstSegment, 16);
  if (!Number.isFinite(firstGroup)) return false;
  return firstGroup >= 0x2000 && firstGroup <= 0x3fff;
}

/**
 * Pure helper detecting global unicast IPv6 (`2000::/3`) addresses configured on
 * non-VPN active adapters (which can leak traffic outside IPv4-only VPN tunnels).
 */
export function detectIpv6LeakAddresses(
  adapters: Array<{
    name: string;
    description?: string;
    interfaceIndex?: number;
    status?: string;
    ipv6Addresses: string[];
  }>,
  vpnInterfaceIndices: Set<number> = new Set(),
  vpnAdapterNames: Set<string> = new Set()
): { ipv6GlobalNonVpnAddresses: string[]; ipv6LeakRisk: boolean } {
  const leaking = new Set<string>();
  const lowerVpnNames = new Set(Array.from(vpnAdapterNames).map((n) => n.toLowerCase()));

  for (const adapter of adapters || []) {
    if (adapter.status && !isAdapterUpStatus(adapter.status)) continue;
    if (isExcludedVirtualAdapter(adapter.name, adapter.description || '')) continue;
    if (typeof adapter.interfaceIndex === 'number' && vpnInterfaceIndices.has(adapter.interfaceIndex)) {
      continue;
    }
    if (lowerVpnNames.has(String(adapter.name || '').toLowerCase())) continue;
    if (matchVpnVendor(adapter.name, adapter.description || '')) continue;

    for (const addr of adapter.ipv6Addresses || []) {
      const cleaned = String(addr || '').trim().split('%')[0] || '';
      if (isGlobalUnicastIpv6(cleaned)) {
        leaking.add(cleaned.toLowerCase());
      }
    }
  }

  const ipv6GlobalNonVpnAddresses = Array.from(leaking);
  return {
    ipv6GlobalNonVpnAddresses,
    ipv6LeakRisk: ipv6GlobalNonVpnAddresses.length > 0,
  };
}

/**
 * Pure helper evaluating DNS / DoH leak posture across active interfaces.
 */
export function evaluateDnsLeakRisk(
  dnsEntries: RawDnsClientEntry[],
  dohServers: RawDohServerEntry[],
  vpnInterfaceIndices: Set<number>,
  vpnDetected: boolean
): { dnsServers: string[]; dohEnabled: boolean; dnsLeakRisk: boolean } {
  const allDnsSet = new Set<string>();
  const nonVpnExternalDns: string[] = [];
  const dohAddressSet = new Set<string>(
    (dohServers || [])
      .map((entry) => normalizeIpAddress(entry?.ServerAddress || ''))
      .filter(Boolean)
  );

  for (const entry of dnsEntries || []) {
    const alias = String(entry?.InterfaceAlias || '');
    if (isExcludedVirtualAdapter(alias)) continue;
    const isVpnIface =
      (typeof entry?.InterfaceIndex === 'number' && vpnInterfaceIndices.has(entry.InterfaceIndex)) ||
      matchVpnVendor(alias) !== null;

    for (const rawIp of toStringArray(entry?.ServerAddresses)) {
      const ip = normalizeIpAddress(rawIp);
      if (!ip) continue;
      // Ignore IPv6 FEC0:: Windows default site-local placeholder DNS servers
      if (ip.startsWith('fec0:0:0:ffff::')) continue;
      allDnsSet.add(ip);
      if (!isVpnIface && !isLoopbackOrUnspecifiedIp(ip)) {
        nonVpnExternalDns.push(ip);
      }
    }
  }

  const dnsServers = Array.from(allDnsSet);
  const dohMatched = dnsServers.some((ip) => dohAddressSet.has(ip));
  const dohEnabled = dohMatched || (dohServers || []).some((d) => d?.AutoUpgrade === true && Boolean(d?.ServerAddress));

  // If VPN is active and non-VPN interfaces still carry unencrypted DNS servers (not protected by DoH), flag leak risk.
  const hasUnprotectedNonVpnDns = nonVpnExternalDns.some((ip) => !dohAddressSet.has(ip));
  const dnsLeakRisk = vpnDetected
    ? hasUnprotectedNonVpnDns && !dohEnabled
    : nonVpnExternalDns.length > 0 && !dohEnabled;

  return {
    dnsServers,
    dohEnabled,
    dnsLeakRisk,
  };
}

/**
 * Pure parser for `Get-NetFirewallRule -Group 'ML-PoolOps-VPN-KillSwitch'` JSON output.
 */
export function parseKillSwitchFirewallRules(rawJson: string): {
  installed: boolean;
  enabledRuleCount: number;
  detail: string;
} {
  const trimmed = (rawJson || '').trim();
  if (!trimmed) {
    return {
      installed: false,
      enabledRuleCount: 0,
      detail: `No Windows Firewall kill-switch rules found in group '${VPN_KILLSWITCH_FIREWALL_GROUP}'.`,
    };
  }
  try {
    const parsed = JSON.parse(trimmed);
    const rules = normalizeArrayJson<RawFirewallRuleSummary>(parsed);
    const enabledRules = rules.filter((r) => {
      const e = r?.Enabled;
      return e === true || e === 1 || String(e).trim().toLowerCase() === 'true';
    });
    const hasBlock = enabledRules.some((r) => {
      const a = r?.Action;
      return a === 4 || String(a).trim().toLowerCase() === 'block';
    });
    const hasAllow = enabledRules.some((r) => {
      const a = r?.Action;
      return a === 2 || String(a).trim().toLowerCase() === 'allow';
    });
    if (enabledRules.length > 0 && hasBlock) {
      return {
        installed: true,
        enabledRuleCount: enabledRules.length,
        detail: `OS kill-switch policy active (${enabledRules.length} enabled rule(s) in '${VPN_KILLSWITCH_FIREWALL_GROUP}'${hasAllow ? ', VPN/loopback allow + non-VPN block' : ''}).`,
      };
    }
    if (rules.length > 0) {
      return {
        installed: false,
        enabledRuleCount: enabledRules.length,
        detail: `Kill-switch rules in '${VPN_KILLSWITCH_FIREWALL_GROUP}' exist (${rules.length}) but active outbound block policy is disabled or incomplete.`,
      };
    }
    return {
      installed: false,
      enabledRuleCount: 0,
      detail: `No Windows Firewall kill-switch rules found in group '${VPN_KILLSWITCH_FIREWALL_GROUP}'.`,
    };
  } catch {
    return {
      installed: false,
      enabledRuleCount: 0,
      detail: `Unable to parse Windows Firewall kill-switch rules for '${VPN_KILLSWITCH_FIREWALL_GROUP}'.`,
    };
  }
}

const PROGRAM_FILES_ROOT_RE = /^[A-Za-z]:\\Program Files(?: \(x86\))?$/i;

function resolveProgramFilesExecutable(relativeSegments: readonly string[]): string | null {
  if (process.platform !== 'win32') return null;
  const roots = new Set<string>(['C:\\Program Files', 'C:\\Program Files (x86)']);
  for (const envRoot of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    const trimmed = String(envRoot || '').trim().replace(/[\\/]+$/, '');
    if (trimmed && PROGRAM_FILES_ROOT_RE.test(trimmed)) {
      roots.add(trimmed);
    }
  }
  for (const root of roots) {
    const candidate = path.join(root, ...relativeSegments);
    try {
      if (path.isAbsolute(candidate) && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // try next absolute Program Files candidate
    }
  }
  return null;
}

/**
 * Resolves native WireGuard CLI (`wg.exe`) strictly from absolute Program Files directories
 * (`C:\Program Files\WireGuard\wg.exe`, `C:\Program Files (x86)\WireGuard\wg.exe`).
 * Never resolves bare `wg` from untrusted PATH.
 */
export function resolveWireGuardExecutablePath(): string | null {
  return resolveProgramFilesExecutable(['WireGuard', 'wg.exe']);
}

/**
 * Resolves Tailscale CLI (`tailscale.exe`) strictly from absolute Program Files directories
 * (`C:\Program Files\Tailscale\tailscale.exe`, `C:\Program Files (x86)\Tailscale\tailscale.exe`).
 * Never resolves bare `tailscale` from untrusted PATH.
 */
export function resolveTailscaleExecutablePathForVpnGuard(): string | null {
  return resolveProgramFilesExecutable(['Tailscale', 'tailscale.exe']);
}

function truncateWireGuardPublicKey(rawKey: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return 'unknown...';
  return `${clean.slice(0, 8)}...`;
}

function parseNonNegativeInt(raw: string | undefined): number {
  const clean = String(raw || '').trim();
  if (!/^\d+$/.test(clean)) return 0;
  const parsed = Number.parseInt(clean, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * Pure parser for `wg.exe show all dump` (and single-interface `wg show <iface> dump`) output.
 * Truncates peer public keys to a safe 8-character prefix (`pubKey.slice(0, 8) + '...'`)
 * and NEVER reads, stores, or exposes private keys or preshared keys.
 * Marks tunnels as `'stale_handshake'` when the freshest peer handshake exceeds 180 seconds
 * (or when no peer has completed a handshake).
 */
export function parseWireGuardDumpOutput(
  rawDump: string,
  nowEpochSec?: number
): WireGuardTelemetryStatus {
  const effectiveNowSec =
    typeof nowEpochSec === 'number' && Number.isFinite(nowEpochSec) && nowEpochSec >= 0
      ? Math.floor(nowEpochSec)
      : Math.floor(Date.now() / 1000);
  const checkedAt =
    typeof nowEpochSec === 'number' && Number.isFinite(nowEpochSec) && nowEpochSec >= 0
      ? new Date(effectiveNowSec * 1000).toISOString()
      : new Date().toISOString();

  const trimmed = String(rawDump || '').trim();
  if (!trimmed) {
    return {
      status: 'no_tunnels',
      interfaceName: null,
      latestHandshakeAgeSec: null,
      staleHandshakeWarning: false,
      totalRxBytes: 0,
      totalTxBytes: 0,
      peers: [],
      lastCheckedAt: checkedAt,
      detail: 'No active WireGuard tunnels reported by wg.exe.',
    };
  }

  let primaryInterface: string | null = null;
  const peers: WireGuardPeerTelemetry[] = [];
  let totalRxBytes = 0;
  let totalTxBytes = 0;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const cols = rawLine.split('\t');

    if (cols.length >= 9) {
      // `wg show all dump` peer row:
      // [0]=interface [1]=public-key [2]=preshared-key(ignored) [3]=endpoint [4]=allowed-ips
      // [5]=latest-handshake [6]=transfer-rx [7]=transfer-tx [8]=persistent-keepalive
      const iface = cols[0].trim();
      if (iface && !primaryInterface) {
        primaryInterface = iface;
      }
      const pubKeyPrefix = truncateWireGuardPublicKey(cols[1]);
      const rawEndpoint = cols[3].trim();
      const endpoint = rawEndpoint && rawEndpoint !== '(none)' ? rawEndpoint : null;
      const handshakeEpoch = parseNonNegativeInt(cols[5]);
      const latestHandshakeEpochSec = handshakeEpoch > 0 ? handshakeEpoch : null;
      const latestHandshakeAgeSec =
        latestHandshakeEpochSec !== null
          ? Math.max(0, effectiveNowSec - latestHandshakeEpochSec)
          : null;
      const stale =
        latestHandshakeAgeSec === null ||
        latestHandshakeAgeSec > WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC;
      const rxBytes = parseNonNegativeInt(cols[6]);
      const txBytes = parseNonNegativeInt(cols[7]);
      totalRxBytes += rxBytes;
      totalTxBytes += txBytes;

      peers.push({
        publicKeyPrefix: pubKeyPrefix,
        endpoint,
        latestHandshakeEpochSec,
        latestHandshakeAgeSec,
        stale,
        rxBytes,
        txBytes,
      });
    } else if (cols.length === 8) {
      // Single-interface `wg show <iface> dump` peer row:
      // [0]=public-key [1]=preshared-key(ignored) [2]=endpoint [3]=allowed-ips
      // [4]=latest-handshake [5]=transfer-rx [6]=transfer-tx [7]=persistent-keepalive
      const pubKeyPrefix = truncateWireGuardPublicKey(cols[0]);
      const rawEndpoint = cols[2].trim();
      const endpoint = rawEndpoint && rawEndpoint !== '(none)' ? rawEndpoint : null;
      const handshakeEpoch = parseNonNegativeInt(cols[4]);
      const latestHandshakeEpochSec = handshakeEpoch > 0 ? handshakeEpoch : null;
      const latestHandshakeAgeSec =
        latestHandshakeEpochSec !== null
          ? Math.max(0, effectiveNowSec - latestHandshakeEpochSec)
          : null;
      const stale =
        latestHandshakeAgeSec === null ||
        latestHandshakeAgeSec > WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC;
      const rxBytes = parseNonNegativeInt(cols[5]);
      const txBytes = parseNonNegativeInt(cols[6]);
      totalRxBytes += rxBytes;
      totalTxBytes += txBytes;

      peers.push({
        publicKeyPrefix: pubKeyPrefix,
        endpoint,
        latestHandshakeEpochSec,
        latestHandshakeAgeSec,
        stale,
        rxBytes,
        txBytes,
      });
    } else if (cols.length === 5) {
      // `wg show all dump` interface row:
      // [0]=interface [1]=private-key(NEVER read or exposed) [2]=public-key [3]=listen-port [4]=fwmark
      const iface = cols[0].trim();
      if (iface && !primaryInterface) {
        primaryInterface = iface;
      }
    }
    // 4-column single-interface header row has private key in cols[0] — intentionally ignored
  }

  if (peers.length === 0) {
    return {
      status: 'no_tunnels',
      interfaceName: primaryInterface,
      latestHandshakeAgeSec: null,
      staleHandshakeWarning: false,
      totalRxBytes: 0,
      totalTxBytes: 0,
      peers: [],
      lastCheckedAt: checkedAt,
      detail: primaryInterface
        ? `WireGuard interface '${primaryInterface}' detected with no active peers.`
        : 'No active WireGuard tunnels reported by wg.exe.',
    };
  }

  const completedHandshakeAges = peers
    .map((p) => p.latestHandshakeAgeSec)
    .filter((age): age is number => age !== null);
  const latestHandshakeAgeSec =
    completedHandshakeAges.length > 0 ? Math.min(...completedHandshakeAges) : null;
  const staleHandshakeWarning =
    latestHandshakeAgeSec === null ||
    latestHandshakeAgeSec > WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC;
  const status: WireGuardTelemetryStatus['status'] = staleHandshakeWarning
    ? 'stale_handshake'
    : 'active';
  const ifaceLabel = primaryInterface || 'wg';
  const detail =
    status === 'active'
      ? `WireGuard tunnel '${ifaceLabel}' active (${peers.length} peer(s); latest handshake ${latestHandshakeAgeSec}s ago).`
      : latestHandshakeAgeSec === null
        ? `WireGuard tunnel '${ifaceLabel}' has no completed peer handshake yet (${peers.length} peer(s)).`
        : `WireGuard tunnel '${ifaceLabel}' handshake is stale (${latestHandshakeAgeSec}s ago > ${WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC}s threshold).`;

  return {
    status,
    interfaceName: primaryInterface,
    latestHandshakeAgeSec,
    staleHandshakeWarning,
    totalRxBytes,
    totalTxBytes,
    peers,
    lastCheckedAt: checkedAt,
    detail,
  };
}

/**
 * Probes native WireGuard handshake telemetry via `wg.exe show all dump` (read-only, 3s timeout).
 * Gracefully degrades on non-Windows hosts, missing binaries, and non-elevated sessions.
 */
export function probeWireGuardTelemetry(timeoutMs = 3_000): Promise<WireGuardTelemetryStatus> {
  const nowIso = new Date().toISOString();
  const wgExe = resolveWireGuardExecutablePath();
  if (!wgExe) {
    return Promise.resolve({
      status: 'unavailable',
      interfaceName: null,
      latestHandshakeAgeSec: null,
      staleHandshakeWarning: false,
      totalRxBytes: 0,
      totalTxBytes: 0,
      peers: [],
      lastCheckedAt: nowIso,
      detail:
        process.platform === 'win32'
          ? 'WireGuard CLI (wg.exe) not found in Program Files.'
          : 'Native Windows WireGuard CLI probe is unavailable on non-Windows hosts.',
    });
  }

  return new Promise<WireGuardTelemetryStatus>((resolve) => {
    try {
      execFile(
        wgExe,
        ['show', 'all', 'dump'],
        {
          encoding: 'utf8',
          timeout: Math.max(500, Math.min(10_000, Math.round(timeoutMs))),
          maxBuffer: 512 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const checkedAt = new Date().toISOString();
          if (err) {
            const errCode = (err as NodeJS.ErrnoException).code || '';
            const combined = `${stderr || ''} ${err.message || ''}`.trim();
            const isAccessDenied =
              errCode === 'EACCES' ||
              errCode === 'EPERM' ||
              /access is denied|permission denied|operation not permitted|requires elevation|not authorized|unauthorized|privilege/i.test(
                combined
              );
            if (isAccessDenied) {
              resolve({
                status: 'requires_elevation',
                interfaceName: null,
                latestHandshakeAgeSec: null,
                staleHandshakeWarning: false,
                totalRxBytes: 0,
                totalTxBytes: 0,
                peers: [],
                lastCheckedAt: checkedAt,
                detail:
                  'WireGuard handshake telemetry requires elevated (Administrator) permissions to query wg.exe.',
              });
              return;
            }
            resolve({
              status: 'unavailable',
              interfaceName: null,
              latestHandshakeAgeSec: null,
              staleHandshakeWarning: false,
              totalRxBytes: 0,
              totalTxBytes: 0,
              peers: [],
              lastCheckedAt: checkedAt,
              detail: `WireGuard CLI probe unavailable (${(combined || 'probe error').slice(0, 160)}).`,
            });
            return;
          }
          resolve(parseWireGuardDumpOutput(String(stdout || '')));
        }
      );
    } catch (err) {
      resolve({
        status: 'unavailable',
        interfaceName: null,
        latestHandshakeAgeSec: null,
        staleHandshakeWarning: false,
        totalRxBytes: 0,
        totalTxBytes: 0,
        peers: [],
        lastCheckedAt: new Date().toISOString(),
        detail: `Unable to execute WireGuard CLI (${err instanceof Error ? err.message : 'launch failed'}).`,
      });
    }
  });
}

function extractTailscaleIps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const rawStr = String(item || '').trim();
    if (!rawStr) continue;
    const withoutCidr = rawStr.split('/')[0] || '';
    const normalized = normalizeIpAddress(withoutCidr);
    if (normalized && net.isIP(normalized) !== 0 && !out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Pure parser for `tailscale.exe status --json` extracting active ExitNodeStatus
 * and matching peer hostname, online state, and Tailscale IPs cleanly.
 */
export function parseTailscaleExitNodeStatus(
  rawJson: string,
  nowIso?: string
): TailscaleExitNodeStatus {
  const checkedAt = nowIso || new Date().toISOString();
  const trimmed = String(rawJson || '').trim();
  if (!trimmed) {
    return {
      active: false,
      exitNodeId: null,
      exitNodeHostName: null,
      online: null,
      tailscaleIps: [],
      lastCheckedAt: checkedAt,
      detail: 'Empty output returned by Tailscale status probe.',
    };
  }

  let parsed: {
    BackendState?: unknown;
    ExitNodeStatus?: {
      ID?: unknown;
      Online?: unknown;
      TailscaleIPs?: unknown;
    } | null;
    Peer?: Record<
      string,
      {
        ID?: unknown;
        HostName?: unknown;
        DNSName?: unknown;
        Online?: unknown;
        ExitNode?: unknown;
        TailscaleIPs?: unknown;
      }
    > | null;
  };
  try {
    parsed = JSON.parse(trimmed) as typeof parsed;
  } catch {
    return {
      active: false,
      exitNodeId: null,
      exitNodeHostName: null,
      online: null,
      tailscaleIps: [],
      lastCheckedAt: checkedAt,
      detail: 'Unable to parse Tailscale status JSON.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      active: false,
      exitNodeId: null,
      exitNodeHostName: null,
      online: null,
      tailscaleIps: [],
      lastCheckedAt: checkedAt,
      detail: 'Unexpected non-object payload from Tailscale status JSON.',
    };
  }

  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState.trim() : '';
  if (backendState && backendState !== 'Running') {
    return {
      active: false,
      exitNodeId: null,
      exitNodeHostName: null,
      online: false,
      tailscaleIps: [],
      lastCheckedAt: checkedAt,
      detail: `Tailscale backend is not running (state: ${backendState}).`,
    };
  }

  const exitStatus =
    parsed.ExitNodeStatus && typeof parsed.ExitNodeStatus === 'object'
      ? parsed.ExitNodeStatus
      : null;
  const exitStatusId =
    typeof exitStatus?.ID === 'string' && exitStatus.ID.trim() ? exitStatus.ID.trim() : null;

  const peerList =
    parsed.Peer && typeof parsed.Peer === 'object' && !Array.isArray(parsed.Peer)
      ? Object.values(parsed.Peer)
      : [];

  let matchedPeer = exitStatusId
    ? peerList.find((p) => typeof p?.ID === 'string' && p.ID.trim() === exitStatusId) ?? null
    : null;
  if (!matchedPeer) {
    matchedPeer = peerList.find((p) => p?.ExitNode === true) ?? null;
  }

  const exitNodeId =
    exitStatusId ||
    (typeof matchedPeer?.ID === 'string' && matchedPeer.ID.trim() ? matchedPeer.ID.trim() : null);

  const rawHostName =
    typeof matchedPeer?.HostName === 'string' && matchedPeer.HostName.trim()
      ? matchedPeer.HostName.trim()
      : typeof matchedPeer?.DNSName === 'string' && matchedPeer.DNSName.trim()
        ? matchedPeer.DNSName.trim().replace(/\.+$/, '')
        : null;

  const ipSet = new Set<string>([
    ...extractTailscaleIps(exitStatus?.TailscaleIPs),
    ...extractTailscaleIps(matchedPeer?.TailscaleIPs),
  ]);
  const tailscaleIps = Array.from(ipSet);

  const online =
    typeof exitStatus?.Online === 'boolean'
      ? exitStatus.Online
      : typeof matchedPeer?.Online === 'boolean'
        ? matchedPeer.Online
        : null;

  const active = Boolean(
    (exitStatus && (exitNodeId || tailscaleIps.length > 0 || online !== null)) ||
      matchedPeer?.ExitNode === true
  );

  if (!active) {
    return {
      active: false,
      exitNodeId: null,
      exitNodeHostName: null,
      online: null,
      tailscaleIps: [],
      lastCheckedAt: checkedAt,
      detail: 'Tailscale is running without an active exit node.',
    };
  }

  const label = rawHostName || exitNodeId || 'exit-node';
  const onlineLabel = online === true ? 'online' : online === false ? 'offline' : 'status unknown';
  const ipSuffix = tailscaleIps.length > 0 ? `, ${tailscaleIps[0]}` : '';

  return {
    active: true,
    exitNodeId,
    exitNodeHostName: rawHostName,
    online,
    tailscaleIps,
    lastCheckedAt: checkedAt,
    detail: `Tailscale exit node '${label}' active (${onlineLabel}${ipSuffix}).`,
  };
}

/**
 * Probes Tailscale exit-node health via `tailscale.exe status --json` (read-only, 3s timeout).
 * Gracefully degrades on non-Windows hosts or when Tailscale is not installed/running.
 */
export function probeTailscaleExitNode(timeoutMs = 3_000): Promise<TailscaleExitNodeStatus> {
  const nowIso = new Date().toISOString();
  const tsExe = resolveTailscaleExecutablePathForVpnGuard();
  if (!tsExe) {
    return Promise.resolve({
      active: false,
      exitNodeId: null,
      exitNodeHostName: null,
      online: null,
      tailscaleIps: [],
      lastCheckedAt: nowIso,
      detail:
        process.platform === 'win32'
          ? 'Tailscale CLI (tailscale.exe) not found in Program Files.'
          : 'Native Windows Tailscale exit-node probe is unavailable on non-Windows hosts.',
    });
  }

  return new Promise<TailscaleExitNodeStatus>((resolve) => {
    try {
      execFile(
        tsExe,
        ['status', '--json'],
        {
          encoding: 'utf8',
          timeout: Math.max(500, Math.min(10_000, Math.round(timeoutMs))),
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const checkedAt = new Date().toISOString();
          if (err || !stdout) {
            const msg = String(stderr || err?.message || 'Tailscale status probe failed')
              .trim()
              .slice(0, 160);
            resolve({
              active: false,
              exitNodeId: null,
              exitNodeHostName: null,
              online: null,
              tailscaleIps: [],
              lastCheckedAt: checkedAt,
              detail: `Tailscale exit-node telemetry unavailable (${msg}).`,
            });
            return;
          }
          resolve(parseTailscaleExitNodeStatus(String(stdout), checkedAt));
        }
      );
    } catch (err) {
      resolve({
        active: false,
        exitNodeId: null,
        exitNodeHostName: null,
        online: null,
        tailscaleIps: [],
        lastCheckedAt: new Date().toISOString(),
        detail: `Unable to execute Tailscale CLI (${err instanceof Error ? err.message : 'launch failed'}).`,
      });
    }
  });
}

function buildDefaultConfig(initial?: Partial<VpnNetworkGuardConfig>): VpnNetworkGuardConfig {
  const hysteresisRaw = initial?.dropHysteresisSamples;
  const dropHysteresisSamples =
    typeof hysteresisRaw === 'number' && Number.isFinite(hysteresisRaw)
      ? Math.max(1, Math.min(20, Math.round(hysteresisRaw)))
      : DEFAULT_DROP_HYSTERESIS_SAMPLES;

  return {
    requireVpnForStaking: initial?.requireVpnForStaking === true,
    autoPauseStakingOnVpnDrop: initial?.autoPauseStakingOnVpnDrop === true,
    egressIpAlertEnabled: initial?.egressIpAlertEnabled === true,
    egressIpProbeEnabled: initial?.egressIpProbeEnabled === true,
    killSwitchPolicyInstalled: initial?.killSwitchPolicyInstalled === true,
    manualResumeRequired: initial?.manualResumeRequired !== false,
    pinnedAdapterName:
      typeof initial?.pinnedAdapterName === 'string' && initial.pinnedAdapterName.trim()
        ? initial.pinnedAdapterName.trim().slice(0, 128)
        : null,
    dropHysteresisSamples,
  };
}

function runReadOnlyPowerShell(script: string, timeoutMs = 10_000): Promise<{ ok: boolean; stdout: string; error: string | null }> {
  if (process.platform !== 'win32') {
    return Promise.resolve({
      ok: false,
      stdout: '',
      error: 'Windows PowerShell network probes are only available on Windows hosts.',
    });
  }
  return new Promise((resolve) => {
    try {
      const psExe = resolveWindowsPowerShellPath();
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (err) {
            resolve({
              ok: false,
              stdout: String(stdout || ''),
              error: String(stderr || err.message || 'PowerShell probe failed').trim().slice(0, 240),
            });
            return;
          }
          resolve({ ok: true, stdout: String(stdout || ''), error: null });
        }
      );
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        error: err instanceof Error ? err.message : 'Unable to launch PowerShell probe',
      });
    }
  });
}

export class VpnNetworkGuard {
  private config: VpnNetworkGuardConfig;
  private status: VpnNetworkGuardStatus;
  private readonly log?: LogCallback;
  private readonly onVpnDropTriggerStakingPause?: VpnNetworkGuardOptions['onVpnDropTriggerStakingPause'];
  private readonly onVpnStateChange?: VpnNetworkGuardOptions['onVpnStateChange'];
  private readonly onEgressIpChanged?: VpnNetworkGuardOptions['onEgressIpChanged'];
  private readonly fetchImpl: typeof fetch;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private probeInFlight: Promise<VpnNetworkGuardStatus> | null = null;
  private webRtcHardened = false;

  constructor(options: VpnNetworkGuardOptions = {}) {
    this.log = options.log;
    this.onVpnDropTriggerStakingPause = options.onVpnDropTriggerStakingPause;
    this.onVpnStateChange = options.onVpnStateChange;
    this.onEgressIpChanged = options.onEgressIpChanged;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.config = buildDefaultConfig(options.initialConfig);

    this.status = {
      vpnDetected: false,
      vpnLinkState: 'unknown',
      adapterName: null,
      adapterDescription: null,
      vendorHint: null,
      activeAdapters: [],
      defaultRouteUsesVpn: null,
      nodeDaemonSocketsOnVpn: null,
      splitTunnelCoherent: null,
      baselineEgressIp: null,
      currentEgressIp: null,
      egressIpChanged: false,
      stakingPausedByVpnGuard: false,
      manualResumeRequired: false,
      consecutiveDropSamples: 0,
      killSwitchPolicyInstalled: false,
      killSwitchPolicyDetail: null,
      lastCheckedAt: null,
      probeError: null,
      summary: 'VPN network posture has not been probed yet.',
    };
  }

  public startPolling(intervalMs = DEFAULT_VPN_POLL_INTERVAL_MS): void {
    if (this.disposed) return;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    void this.probeNow();
    if (intervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.probeNow();
      }, Math.max(5_000, intervalMs));
      this.pollTimer.unref?.();
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public getConfig(): VpnNetworkGuardConfig {
    return { ...this.config };
  }

  public getStatus(): VpnNetworkGuardStatus {
    return {
      ...this.status,
      activeAdapters: this.status.activeAdapters ? [...this.status.activeAdapters] : [],
      leakDiagnostics: this.status.leakDiagnostics
        ? {
            ...this.status.leakDiagnostics,
            ipv6GlobalNonVpnAddresses: [...this.status.leakDiagnostics.ipv6GlobalNonVpnAddresses],
            dnsServers: [...this.status.leakDiagnostics.dnsServers],
          }
        : undefined,
      wireGuardTelemetry: this.status.wireGuardTelemetry
        ? {
            ...this.status.wireGuardTelemetry,
            peers: this.status.wireGuardTelemetry.peers.map((p) => ({ ...p })),
          }
        : undefined,
      tailscaleExitNode: this.status.tailscaleExitNode
        ? {
            ...this.status.tailscaleExitNode,
            tailscaleIps: [...this.status.tailscaleExitNode.tailscaleIps],
          }
        : undefined,
    };
  }

  public setWebRtcHardened(hardened: boolean): void {
    this.webRtcHardened = Boolean(hardened);
    if (this.status.leakDiagnostics) {
      this.status.leakDiagnostics = {
        ...this.status.leakDiagnostics,
        webRtcHardened: this.webRtcHardened,
      };
    }
  }

  public updateConfig(partial: Partial<VpnNetworkGuardConfig>): VpnNetworkGuardConfig {
    const next = buildDefaultConfig({
      ...this.config,
      ...partial,
      pinnedAdapterName:
        partial.pinnedAdapterName === undefined
          ? this.config.pinnedAdapterName
          : partial.pinnedAdapterName,
    });
    this.config = next;
    // If operator explicitly disabled Require VPN or Auto-Pause, clear latched pause lock cleanly
    if (!next.requireVpnForStaking || !next.autoPauseStakingOnVpnDrop) {
      if (this.status.stakingPausedByVpnGuard) {
        this.status.stakingPausedByVpnGuard = false;
        this.status.manualResumeRequired = false;
      }
    }
    this.log?.(
      'watchdog',
      'Updated VPN & Network Guard policy',
      `Require VPN for staking: ${next.requireVpnForStaking ? 'ON' : 'OFF'} · Auto-pause on drop: ${next.autoPauseStakingOnVpnDrop ? 'ON' : 'OFF'} (hysteresis ${next.dropHysteresisSamples} samples) · Egress IP probe: ${next.egressIpProbeEnabled ? 'ON' : 'OFF'}.`,
      'info'
    );
    return this.getConfig();
  }

  public exportPersistedConfig(): VpnNetworkGuardConfig {
    return {
      requireVpnForStaking: this.config.requireVpnForStaking,
      autoPauseStakingOnVpnDrop: this.config.autoPauseStakingOnVpnDrop,
      egressIpAlertEnabled: this.config.egressIpAlertEnabled,
      egressIpProbeEnabled: this.config.egressIpProbeEnabled === true,
      killSwitchPolicyInstalled: this.status.killSwitchPolicyInstalled === true,
      manualResumeRequired: this.config.manualResumeRequired !== false,
      pinnedAdapterName: this.config.pinnedAdapterName ?? null,
      dropHysteresisSamples: this.config.dropHysteresisSamples ?? DEFAULT_DROP_HYSTERESIS_SAMPLES,
    };
  }

  public hydratePersistedConfig(prefs?: Partial<VpnNetworkGuardConfig> | null): void {
    if (!prefs || typeof prefs !== 'object') return;
    this.config = buildDefaultConfig({ ...this.config, ...prefs });
  }

  public resetEgressBaseline(): void {
    this.status.baselineEgressIp = this.status.currentEgressIp;
    this.status.egressIpChanged = false;
  }

  public isStakingBlockedByVpnPolicy(): { blocked: boolean; reason: string | null } {
    if (this.status.stakingPausedByVpnGuard && this.status.manualResumeRequired) {
      return {
        blocked: true,
        reason:
          'Staking was automatically paused by VPN Guard after tunnel loss/leak. Confirm VPN tunnel health and click Manual Resume to resume staking.',
      };
    }
    if (this.config.requireVpnForStaking) {
      if (this.status.vpnLinkState === 'split_tunnel_leak') {
        return {
          blocked: true,
          reason:
            'Require VPN for Staking is active, but node-daemon.exe sockets are leaking onto a non-VPN interface.',
        };
      }
      if (!this.status.vpnDetected) {
        return {
          blocked: true,
          reason:
            'Require VPN for Staking is active, and no active VPN tunnel adapter is currently detected.',
        };
      }
    }
    return { blocked: false, reason: null };
  }

  public acknowledgeManualResume(): {
    ok: boolean;
    message: string;
    status: VpnNetworkGuardStatus;
  } {
    if (this.config.requireVpnForStaking && (!this.status.vpnDetected || this.status.vpnLinkState === 'split_tunnel_leak')) {
      return {
        ok: false,
        message:
          'Cannot clear VPN Guard manual resume lock while Require VPN for Staking is enabled and the VPN tunnel is missing or leaking.',
        status: this.getStatus(),
      };
    }
    this.status.stakingPausedByVpnGuard = false;
    this.status.manualResumeRequired = false;
    this.status.consecutiveDropSamples = 0;
    this.log?.(
      'watchdog',
      'Operator acknowledged VPN Guard manual resume',
      'VPN Guard staking pause lock cleared after verifying tunnel health.',
      'success'
    );
    return {
      ok: true,
      message: 'VPN Guard manual resume lock cleared. Staking may resume.',
      status: this.getStatus(),
    };
  }

  public async auditKillSwitchPolicy(): Promise<{ installed: boolean; detail: string }> {
    if (process.platform !== 'win32') {
      const detail = 'Windows Firewall kill-switch audit is only available on Windows hosts.';
      this.status.killSwitchPolicyInstalled = false;
      this.status.killSwitchPolicyDetail = detail;
      return { installed: false, detail };
    }

    const script = [
      `$rules = @(Get-NetFirewallRule -Group '${VPN_KILLSWITCH_FIREWALL_GROUP}' -ErrorAction SilentlyContinue | Select-Object Name,DisplayName,Enabled,Direction,Action)`,
      'if ($rules.Count -gt 0) { $rules | ConvertTo-Json -Depth 3 -Compress }',
    ].join('; ');

    const res = await runReadOnlyPowerShell(script, 5000);
    if (!res.ok) {
      const detail = `Kill-switch firewall audit unavailable (${res.error || 'probe error'}).`;
      this.status.killSwitchPolicyInstalled = false;
      this.status.killSwitchPolicyDetail = detail;
      return { installed: false, detail };
    }

    const parsed = parseKillSwitchFirewallRules(res.stdout);
    this.status.killSwitchPolicyInstalled = parsed.installed;
    this.status.killSwitchPolicyDetail = parsed.detail;
    this.config.killSwitchPolicyInstalled = parsed.installed;
    return { installed: parsed.installed, detail: parsed.detail };
  }

  private async probeOptionalEgressIp(): Promise<string | null> {
    for (const url of ALLOWED_EGRESS_IP_URLS) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: { 'User-Agent': 'ML-PoolOps-VpnGuard' },
        });
        if (!res.ok) continue;
        const body = (await res.text()).trim();
        let candidate = body;
        if (body.startsWith('{')) {
          try {
            const parsed = JSON.parse(body) as { ip?: unknown };
            candidate = typeof parsed?.ip === 'string' ? parsed.ip.trim() : '';
          } catch {
            candidate = '';
          }
        }
        if (candidate && net.isIP(candidate) !== 0) {
          return candidate;
        }
      } catch {
        // Try next allowlisted endpoint
      } finally {
        clearTimeout(timeout);
      }
    }
    return null;
  }

  public async probeNow(opts?: { checkEgressIp?: boolean }): Promise<VpnNetworkGuardStatus> {
    if (this.probeInFlight) {
      return this.probeInFlight;
    }
    this.probeInFlight = this.executeProbeInternal(opts).finally(() => {
      this.probeInFlight = null;
    });
    return this.probeInFlight;
  }

  private async executeProbeInternal(opts?: { checkEgressIp?: boolean }): Promise<VpnNetworkGuardStatus> {
    const prevLinkState = this.status.vpnLinkState;
    const nowIso = new Date().toISOString();

    if (process.platform !== 'win32') {
      const [wireGuardTelemetry, tailscaleExitNode] = await Promise.all([
        probeWireGuardTelemetry(3_000),
        probeTailscaleExitNode(3_000),
      ]);
      this.status = {
        ...this.status,
        vpnDetected: false,
        vpnLinkState: 'unknown',
        adapterName: null,
        adapterDescription: null,
        vendorHint: null,
        activeAdapters: [],
        defaultRouteUsesVpn: null,
        nodeDaemonSocketsOnVpn: null,
        splitTunnelCoherent: null,
        lastCheckedAt: nowIso,
        probeError: 'Live Windows VPN adapter probe is unavailable on non-Windows OS.',
        wireGuardTelemetry,
        tailscaleExitNode,
        summary: 'VPN detection unavailable on non-Windows host (status unknown).',
      };
      return this.getStatus();
    }

    // Single read-only batch PowerShell probe gathering Up adapters + IPs, default routes,
    // RAS VPN connections, node-daemon sockets, and kill-switch firewall rule presence.
    const psScript = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$allV4 = @{}',
      'foreach ($ip in @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue)) {',
      '  $k = [int]$ip.InterfaceIndex',
      '  if (-not $allV4.ContainsKey($k)) { $allV4[$k] = @() }',
      '  $allV4[$k] += [string]$ip.IPAddress',
      '}',
      '$allV6 = @{}',
      'foreach ($ip in @(Get-NetIPAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue)) {',
      '  $k = [int]$ip.InterfaceIndex',
      '  if (-not $allV6.ContainsKey($k)) { $allV6[$k] = @() }',
      '  $allV6[$k] += [string]$ip.IPAddress',
      '}',
      '$adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq "Up" } | ForEach-Object {',
      '  $idx = [int]$_.ifIndex',
      '  [PSCustomObject]@{',
      '    Name = [string]$_.Name',
      '    InterfaceDescription = [string]$_.InterfaceDescription',
      '    InterfaceIndex = $idx',
      '    Status = [string]$_.Status',
      '    Ipv4Addresses = if ($allV4.ContainsKey($idx)) { $allV4[$idx] } else { @() }',
      '    Ipv6Addresses = if ($allV6.ContainsKey($idx)) { $allV6[$idx] } else { @() }',
      '  }',
      '})',
      '$routes = @(Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue | Select-Object InterfaceIndex,RouteMetric,InterfaceMetric,NextHop,DestinationPrefix)',
      '$vpnConns = @(Get-VpnConnection -ErrorAction SilentlyContinue | Select-Object Name,ConnectionStatus,TunnelType)',
      '$nodePids = @(Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)',
      '$sockets = @()',
      'if ($nodePids.Count -gt 0) {',
      '  $sockets = @(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $nodePids -contains $_.OwningProcess } | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State,OwningProcess)',
      '}',
      `$ksRules = @(Get-NetFirewallRule -Group '${VPN_KILLSWITCH_FIREWALL_GROUP}' -ErrorAction SilentlyContinue | Select-Object Name,DisplayName,Enabled,Direction,Action)`,
      '[PSCustomObject]@{ adapters = $adapters; routes = $routes; vpnConnections = $vpnConns; nodeSockets = $sockets; killSwitchRules = $ksRules } | ConvertTo-Json -Depth 5 -Compress',
    ].join('\n');

    const [probeRes, wireGuardTelemetry, tailscaleExitNode] = await Promise.all([
      runReadOnlyPowerShell(psScript, 10_000),
      probeWireGuardTelemetry(3_000),
      probeTailscaleExitNode(3_000),
    ]);
    if (this.disposed) return this.getStatus();

    if (!probeRes.ok || !probeRes.stdout.trim()) {
      const hyst = evaluateVpnHysteresis({
        vpnDetected: false,
        vpnLinkState: 'unknown',
        splitTunnelCoherent: null,
        probeFailed: true,
        previousConsecutiveDropSamples: this.status.consecutiveDropSamples ?? 0,
        previousStakingPausedByVpnGuard: this.status.stakingPausedByVpnGuard === true,
        config: this.config,
      });
      this.status = {
        ...this.status,
        vpnDetected: false,
        vpnLinkState: 'unknown',
        lastCheckedAt: nowIso,
        probeError: probeRes.error || 'Empty output from Windows VPN adapter probe.',
        consecutiveDropSamples: hyst.consecutiveDropSamples,
        stakingPausedByVpnGuard: hyst.stakingPausedByVpnGuard,
        manualResumeRequired: hyst.manualResumeRequired,
        wireGuardTelemetry,
        tailscaleExitNode,
        summary: 'Unable to verify VPN tunnel state (Windows network probe failed).',
      };
      return this.getStatus();
    }

    let payload: {
      adapters?: unknown;
      routes?: unknown;
      vpnConnections?: unknown;
      nodeSockets?: unknown;
      killSwitchRules?: unknown;
    };
    try {
      payload = JSON.parse(probeRes.stdout.trim()) as typeof payload;
    } catch {
      this.status = {
        ...this.status,
        vpnLinkState: 'unknown',
        lastCheckedAt: nowIso,
        probeError: 'Malformed JSON returned by Windows network adapter probe.',
        wireGuardTelemetry,
        tailscaleExitNode,
        summary: 'Unable to parse Windows network adapter telemetry.',
      };
      return this.getStatus();
    }

    const rawAdapters = normalizeArrayJson<RawNetAdapterInput>(payload.adapters);
    const rawRoutes = normalizeArrayJson<RawDefaultRouteInput>(payload.routes);
    const rawVpnConns = normalizeArrayJson<RawVpnConnectionInput>(payload.vpnConnections);
    const rawSockets = normalizeArrayJson<RawNodeSocketInput>(payload.nodeSockets);
    const killSwitchParsed = parseKillSwitchFirewallRules(
      payload.killSwitchRules ? JSON.stringify(payload.killSwitchRules) : ''
    );

    const classified = classifyNetworkAdapters(
      rawAdapters,
      rawRoutes,
      rawVpnConns,
      this.config.pinnedAdapterName
    );
    const splitCheck = evaluateSplitTunnelCoherence(
      classified.vpnAdapters,
      rawSockets,
      classified.defaultRouteUsesVpn
    );

    const vpnDetected = classified.vpnAdapters.length > 0;
    let vpnLinkState: VpnLinkState;
    if (!vpnDetected) {
      vpnLinkState = 'not_detected';
    } else if (splitCheck.splitTunnelCoherent === false) {
      vpnLinkState = 'split_tunnel_leak';
    } else {
      vpnLinkState = 'detected';
    }

    const hyst = evaluateVpnHysteresis({
      vpnDetected,
      vpnLinkState,
      splitTunnelCoherent: splitCheck.splitTunnelCoherent,
      probeFailed: false,
      previousConsecutiveDropSamples: this.status.consecutiveDropSamples ?? 0,
      previousStakingPausedByVpnGuard: this.status.stakingPausedByVpnGuard === true,
      config: this.config,
    });

    // Strictly opt-in egress IP check (zero unrequested external pings when egressIpProbeEnabled is false)
    let baselineEgressIp = this.status.baselineEgressIp;
    let currentEgressIp = this.status.currentEgressIp;
    let egressIpChanged = this.status.egressIpChanged;
    const shouldCheckEgress =
      this.config.egressIpProbeEnabled === true || opts?.checkEgressIp === true;
    if (shouldCheckEgress) {
      const measuredIp = await this.probeOptionalEgressIp();
      if (measuredIp) {
        const previousIp = currentEgressIp;
        currentEgressIp = measuredIp;
        if (!baselineEgressIp) {
          baselineEgressIp = measuredIp;
          egressIpChanged = false;
        } else {
          egressIpChanged = measuredIp !== baselineEgressIp;
          if (egressIpChanged && previousIp && previousIp !== measuredIp && this.config.egressIpAlertEnabled) {
            this.log?.(
              'watchdog',
              'Egress IP change detected',
              `Observed egress IP changed from baseline ${baselineEgressIp} to ${measuredIp}. Verify your pinned VPN server/city did not drop or hop.`,
              'warning'
            );
            this.onEgressIpChanged?.(baselineEgressIp, measuredIp, this.getStatus());
          }
        }
      }
    }

    const primary = classified.primaryVpnAdapter;
    let summary: string;
    if (vpnLinkState === 'split_tunnel_leak') {
      summary = `Split-tunnel leak detected: VPN adapter "${primary?.name}" is Up, but node-daemon.exe outbound sockets are bound to non-VPN IP(s): ${splitCheck.leakingLocalAddresses.join(', ')}.`;
    } else if (vpnLinkState === 'detected' && primary) {
      summary = `VPN tunnel detected (${primary.vendorHint || primary.name} · ${primary.name}${classified.defaultRouteUsesVpn ? ' · default route via VPN' : ' · split-tunnel route'}).`;
    } else {
      summary =
        'No active VPN tunnel adapter detected (excluded virtual adapters such as Hyper-V/WSL/Docker are ignored).';
    }

    this.status = {
      ...this.status,
      vpnDetected,
      vpnLinkState,
      adapterName: primary?.name ?? null,
      adapterDescription: primary?.description ?? null,
      vendorHint: primary?.vendorHint ?? null,
      activeAdapters: classified.vpnAdapters,
      defaultRouteUsesVpn: classified.defaultRouteUsesVpn,
      nodeDaemonSocketsOnVpn: splitCheck.nodeDaemonSocketsOnVpn,
      splitTunnelCoherent: splitCheck.splitTunnelCoherent,
      baselineEgressIp,
      currentEgressIp,
      egressIpChanged,
      stakingPausedByVpnGuard: hyst.stakingPausedByVpnGuard,
      manualResumeRequired: hyst.manualResumeRequired,
      consecutiveDropSamples: hyst.consecutiveDropSamples,
      killSwitchPolicyInstalled: killSwitchParsed.installed,
      killSwitchPolicyDetail: killSwitchParsed.detail,
      lastCheckedAt: nowIso,
      probeError: null,
      wireGuardTelemetry,
      tailscaleExitNode,
      summary,
    };
    this.config.killSwitchPolicyInstalled = killSwitchParsed.installed;

    if (prevLinkState !== vpnLinkState) {
      this.onVpnStateChange?.(prevLinkState, vpnLinkState, this.getStatus());
    }

    if (hyst.shouldTriggerStakingPause && hyst.reason) {
      this.log?.(
        'watchdog',
        'VPN Guard auto-paused staking after tunnel drop/leak',
        `${hyst.reason} Manual resume is ${hyst.manualResumeRequired ? 'required' : 'not required'} before staking restarts.`,
        'critical'
      );
      try {
        await this.onVpnDropTriggerStakingPause?.(hyst.reason, this.getStatus());
      } catch (err) {
        this.log?.(
          'watchdog',
          'VPN Guard staking pause callback reported an error',
          err instanceof Error ? err.message : String(err),
          'warning'
        );
      }
    }

    return this.getStatus();
  }

  public async runLeakDiagnostics(): Promise<VpnLeakDiagnostics> {
    const nowIso = new Date().toISOString();
    if (process.platform !== 'win32') {
      const diag: VpnLeakDiagnostics = {
        ipv6GlobalNonVpnAddresses: [],
        ipv6LeakRisk: false,
        dnsServers: [],
        dohEnabled: false,
        dnsLeakRisk: false,
        webRtcHardened: this.webRtcHardened,
        lastLeakCheckAt: nowIso,
        probeError: 'IPv6/DNS/DoH leak diagnostics require Windows PowerShell networking cmdlets.',
        summary: 'Leak diagnostics unavailable on non-Windows host.',
      };
      this.status.leakDiagnostics = diag;
      return diag;
    }

    const psScript = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$allV6 = @{}',
      'foreach ($ip in @(Get-NetIPAddress -AddressFamily IPv6 -ErrorAction SilentlyContinue)) {',
      '  $k = [int]$ip.InterfaceIndex',
      '  if (-not $allV6.ContainsKey($k)) { $allV6[$k] = @() }',
      '  $allV6[$k] += [string]$ip.IPAddress',
      '}',
      '$adapters = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq "Up" } | ForEach-Object {',
      '  $idx = [int]$_.ifIndex',
      '  [PSCustomObject]@{',
      '    name = [string]$_.Name',
      '    description = [string]$_.InterfaceDescription',
      '    interfaceIndex = $idx',
      '    status = [string]$_.Status',
      '    ipv6Addresses = if ($allV6.ContainsKey($idx)) { $allV6[$idx] } else { @() }',
      '  }',
      '})',
      '$dns = @(Get-DnsClientServerAddress -ErrorAction SilentlyContinue | Select-Object InterfaceAlias,InterfaceIndex,ServerAddresses,AddressFamily)',
      '$doh = @(Get-DnsClientDohServerAddress -ErrorAction SilentlyContinue | Select-Object ServerAddress,DohTemplate,AllowFallbackToUdp,AutoUpgrade)',
      '[PSCustomObject]@{ adapters = $adapters; dns = $dns; doh = $doh } | ConvertTo-Json -Depth 5 -Compress',
    ].join('\n');

    const res = await runReadOnlyPowerShell(psScript, 10_000);
    if (!res.ok || !res.stdout.trim()) {
      const diag: VpnLeakDiagnostics = {
        ipv6GlobalNonVpnAddresses: [],
        ipv6LeakRisk: false,
        dnsServers: [],
        dohEnabled: false,
        dnsLeakRisk: false,
        webRtcHardened: this.webRtcHardened,
        lastLeakCheckAt: nowIso,
        probeError: res.error || 'Leak diagnostic PowerShell probe returned no data.',
        summary: 'Unable to run Windows IPv6/DNS leak diagnostics.',
      };
      this.status.leakDiagnostics = diag;
      return diag;
    }

    try {
      const parsed = JSON.parse(res.stdout.trim()) as {
        adapters?: unknown;
        dns?: unknown;
        doh?: unknown;
      };
      const rawAdapters = normalizeArrayJson<{
        name?: string;
        description?: string;
        interfaceIndex?: number;
        status?: string;
        ipv6Addresses?: string[] | string;
      }>(parsed.adapters).map((a) => ({
        name: String(a.name || ''),
        description: String(a.description || ''),
        interfaceIndex: typeof a.interfaceIndex === 'number' ? a.interfaceIndex : -1,
        status: String(a.status || 'Up'),
        ipv6Addresses: toStringArray(a.ipv6Addresses),
      }));

      const vpnIndices = new Set<number>(
        (this.status.activeAdapters || []).map((a) => a.interfaceIndex)
      );
      const vpnNames = new Set<string>(
        (this.status.activeAdapters || []).map((a) => a.name)
      );

      const ipv6Check = detectIpv6LeakAddresses(rawAdapters, vpnIndices, vpnNames);
      const dnsCheck = evaluateDnsLeakRisk(
        normalizeArrayJson<RawDnsClientEntry>(parsed.dns),
        normalizeArrayJson<RawDohServerEntry>(parsed.doh),
        vpnIndices,
        this.status.vpnDetected
      );

      const findings: string[] = [];
      if (ipv6Check.ipv6LeakRisk) {
        findings.push(
          `Global IPv6 address(es) on non-VPN NIC (${ipv6Check.ipv6GlobalNonVpnAddresses.length})`
        );
      }
      if (dnsCheck.dnsLeakRisk) {
        findings.push('Plaintext non-VPN DNS detected without DoH');
      }
      if (!this.webRtcHardened) {
        findings.push('WebRTC non-proxied UDP hardening not reported active');
      }

      const diag: VpnLeakDiagnostics = {
        ipv6GlobalNonVpnAddresses: ipv6Check.ipv6GlobalNonVpnAddresses,
        ipv6LeakRisk: ipv6Check.ipv6LeakRisk,
        dnsServers: dnsCheck.dnsServers,
        dohEnabled: dnsCheck.dohEnabled,
        dnsLeakRisk: dnsCheck.dnsLeakRisk,
        webRtcHardened: this.webRtcHardened,
        lastLeakCheckAt: nowIso,
        probeError: null,
        summary:
          findings.length === 0
            ? 'No IPv6 or plaintext DNS leak risks detected; DoH/VPN DNS posture looks clean.'
            : findings.join(' · '),
      };
      this.status.leakDiagnostics = diag;
      return diag;
    } catch {
      const diag: VpnLeakDiagnostics = {
        ipv6GlobalNonVpnAddresses: [],
        ipv6LeakRisk: false,
        dnsServers: [],
        dohEnabled: false,
        dnsLeakRisk: false,
        webRtcHardened: this.webRtcHardened,
        lastLeakCheckAt: nowIso,
        probeError: 'Failed to parse IPv6/DNS diagnostic telemetry.',
        summary: 'Leak diagnostic output could not be parsed.',
      };
      this.status.leakDiagnostics = diag;
      return diag;
    }
  }
}
