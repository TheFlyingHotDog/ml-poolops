import { execFile } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import type {
  AuditLogEntry,
  CloudflareWarpTelemetryStatus,
  ExpressVpnTelemetryStatus,
  MullvadTelemetryStatus,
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
  DriverDescription?: string;
  ifIndex?: number;
  InterfaceIndex?: number;
  InterfaceType?: number | string;
  HardwareInterface?: boolean;
  Virtual?: boolean;
  Status?: string;
  Ipv4Addresses?: string[] | string;
  Ipv6Addresses?: string[] | string;
}

export interface RawIpInterfaceInput {
  InterfaceAlias?: string;
  InterfaceIndex?: number;
  ifIndex?: number;
  AddressFamily?: number | string;
  ConnectionState?: string;
  NlMtu?: number;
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
  /\bdefault\s+switch\b/i,
  /\bvirtual\s+switch\b/i,
  /\bwsl\d*\b/i,
  /\bdocker/i,
  /\bvmware\b/i,
  /\bvmnet\d*\b/i,
  /\bvirtualbox\b/i,
  /\bvbox(?:net\d*)?\b/i,
  /\bhost-only\b/i,
  /\b(?:qemu|kvm|virtio|parallels)\b/i,
  /\bwindows\s+sandbox\b/i,
  /\bloopback\b/i,
  /\bbluetooth\b/i,
  /\bteredo\b/i,
  /\bisatap\b/i,
  /\b6to4\b/i,
  /\bip-?https\b/i,
  /\bkm-test\b/i,
  /\bnpcap\b/i,
  /\bmicrosoft kernel debug\b/i,
  /\bmicrosoft wi-?fi direct\b/i,
  /\bwi-?fi\s+direct\b/i,
  /\bras\s+async\s+adapter\b/i,
  /\bwan miniport\s*\((?:ip|ipv6|network monitor|pppoe)\)/i,
];

// Known VPN tunnel drivers, vendors, protocols, and Windows RAS VPN miniports
const VPN_MATCH_RULES: Array<{
  pattern: RegExp;
  vendorHint: string;
  tunnelType: NonNullable<VpnAdapterInfo['tunnelType']>;
}> = [
  // Consumer & Privacy VPNs
  { pattern: /\bnordlynx\b/i, vendorHint: 'NordVPN (NordLynx)', tunnelType: 'wireguard' },
  { pattern: /\bnordvpn\b/i, vendorHint: 'NordVPN', tunnelType: 'openvpn' },
  { pattern: /\bmullvad\b/i, vendorHint: 'Mullvad VPN', tunnelType: 'wireguard' },
  { pattern: /\bproton(?:\s*vpn)?\b/i, vendorHint: 'Proton VPN', tunnelType: 'wireguard' },
  { pattern: /\blightway\b/i, vendorHint: 'ExpressVPN (Lightway)', tunnelType: 'wintun' },
  { pattern: /\bexpressvpn\b/i, vendorHint: 'ExpressVPN', tunnelType: 'wintun' },
  { pattern: /\bsurfshark\b/i, vendorHint: 'Surfshark', tunnelType: 'wireguard' },
  {
    pattern: /\bprivate\s+internet\s+access\b|\bwgpia\d*\b|\bpia(?:\s+vpn|\s+network|\s+wintun|\s+wireguard)\b/i,
    vendorHint: 'Private Internet Access',
    tunnelType: 'wireguard',
  },
  { pattern: /\bcyberghost\b/i, vendorHint: 'CyberGhost VPN', tunnelType: 'wireguard' },
  { pattern: /\bwindscribe\b/i, vendorHint: 'Windscribe', tunnelType: 'wireguard' },
  { pattern: /\bivpn\b/i, vendorHint: 'IVPN', tunnelType: 'wireguard' },
  { pattern: /\bipvanish\b/i, vendorHint: 'IPVanish', tunnelType: 'wireguard' },
  { pattern: /\bvyprvpn\b|\bchameleon\s+vpn\b/i, vendorHint: 'VyprVPN', tunnelType: 'openvpn' },
  { pattern: /\btunnelbear\b/i, vendorHint: 'TunnelBear', tunnelType: 'wireguard' },
  { pattern: /\bhide\.me\b|\bhideme\b/i, vendorHint: 'Hide.me VPN', tunnelType: 'wireguard' },
  { pattern: /\bmozilla\s*vpn\b/i, vendorHint: 'Mozilla VPN', tunnelType: 'wireguard' },
  { pattern: /\bairvpn\b|\beddie\s*vpn\b/i, vendorHint: 'AirVPN', tunnelType: 'wireguard' },
  { pattern: /\bastrill\b/i, vendorHint: 'Astrill VPN', tunnelType: 'openvpn' },
  { pattern: /\badguard\s*vpn\b/i, vendorHint: 'AdGuard VPN', tunnelType: 'wintun' },
  { pattern: /\bcloudflare\s*warp\b|\bcloudflarewarp\b/i, vendorHint: 'Cloudflare WARP', tunnelType: 'wireguard' },
  { pattern: /\bhotspot\s*shield\b|\bhydra\s*vpn\b|\bpango\s*vpn\b/i, vendorHint: 'Hotspot Shield', tunnelType: 'wintun' },
  { pattern: /\bprivatevpn\b/i, vendorHint: 'PrivateVPN', tunnelType: 'openvpn' },
  { pattern: /\bpurevpn\b/i, vendorHint: 'PureVPN', tunnelType: 'wireguard' },
  { pattern: /\batlas\s*vpn\b/i, vendorHint: 'Atlas VPN', tunnelType: 'wireguard' },
  { pattern: /\btorguard\b/i, vendorHint: 'TorGuard VPN', tunnelType: 'wireguard' },
  { pattern: /\bperfect\s*privacy\b/i, vendorHint: 'Perfect Privacy', tunnelType: 'openvpn' },
  { pattern: /\bovpn\b/i, vendorHint: 'OVPN', tunnelType: 'wireguard' },
  { pattern: /\bcactusvpn\b/i, vendorHint: 'CactusVPN', tunnelType: 'openvpn' },
  { pattern: /\bstrongvpn\b/i, vendorHint: 'StrongVPN', tunnelType: 'wireguard' },
  { pattern: /\bprivadovpn\b/i, vendorHint: 'PrivadoVPN', tunnelType: 'wireguard' },
  { pattern: /\bhma(?:\s+vpn|\s+pro\s+vpn)\b|\bhidemyass\b/i, vendorHint: 'HMA VPN', tunnelType: 'openvpn' },
  // Antivirus / Security-Suite VPNs
  { pattern: /\bbitdefender\s*vpn\b/i, vendorHint: 'Bitdefender VPN', tunnelType: 'wintun' },
  { pattern: /\bnorton\s*(?:secure\s*)?vpn\b/i, vendorHint: 'Norton VPN', tunnelType: 'wireguard' },
  { pattern: /\bavast\s*(?:secureline\s*)?vpn\b|\bsecureline\b/i, vendorHint: 'Avast SecureLine VPN', tunnelType: 'wireguard' },
  { pattern: /\bavg\s*(?:secure\s*)?vpn\b/i, vendorHint: 'AVG Secure VPN', tunnelType: 'wireguard' },
  { pattern: /\bmcafee\s*(?:safe\s*connect|vpn)\b/i, vendorHint: 'McAfee VPN', tunnelType: 'wintun' },
  { pattern: /\bkaspersky\s*(?:secure\s*connection|vpn)\b/i, vendorHint: 'Kaspersky VPN', tunnelType: 'wintun' },
  { pattern: /\bmalwarebytes\s*(?:privacy\s*)?vpn\b|\bmbam\s*vpn\b/i, vendorHint: 'Malwarebytes Privacy VPN', tunnelType: 'wireguard' },
  { pattern: /\btotalvpn\b/i, vendorHint: 'TotalVPN', tunnelType: 'openvpn' },
  // Mesh / Self-Hosted / Zero-Trust VPNs
  { pattern: /\btailscale\b/i, vendorHint: 'Tailscale', tunnelType: 'tailscale' },
  { pattern: /\bzerotier\b/i, vendorHint: 'ZeroTier', tunnelType: 'tap' },
  { pattern: /\bnetbird\b|\bwt0\b/i, vendorHint: 'NetBird', tunnelType: 'wireguard' },
  { pattern: /\btwingate\b/i, vendorHint: 'Twingate', tunnelType: 'wintun' },
  { pattern: /\bnebula\d+\b|\bnebula\s+(?:vpn|tunnel|overlay)\b/i, vendorHint: 'Nebula Overlay VPN', tunnelType: 'wintun' },
  { pattern: /\bamnezia(?:wg|vpn)?\b/i, vendorHint: 'AmneziaWG / AmneziaVPN', tunnelType: 'wireguard' },
  { pattern: /\bsoftether\b|\bvpn\s+client\s+adapter\b/i, vendorHint: 'SoftEther VPN', tunnelType: 'tap' },
  { pattern: /\bopenconnect\b/i, vendorHint: 'OpenConnect VPN', tunnelType: 'wintun' },
  { pattern: /\boutline\s*(?:vpn|tap)\b/i, vendorHint: 'Outline VPN', tunnelType: 'tap' },
  // Enterprise / Corporate VPNs
  {
    pattern: /\bcisco\s+(?:anyconnect|secure\s+client)\b|\banyconnect\b|\bcsc_vpn\b/i,
    vendorHint: 'Cisco AnyConnect / Secure Client',
    tunnelType: 'ras_vpn',
  },
  { pattern: /\bglobalprotect\b|\bpangp\b/i, vendorHint: 'Palo Alto GlobalProtect', tunnelType: 'ras_vpn' },
  { pattern: /\bfortinet\b|\bfortissl\b|\bforticlient\b|\bfortivpn\b/i, vendorHint: 'Fortinet FortiClient', tunnelType: 'ras_vpn' },
  {
    pattern: /\bivanti\b|\bpulse\s*secure\b|\bjuniper\s*(?:network|vpn)\b/i,
    vendorHint: 'Ivanti / Pulse Secure VPN',
    tunnelType: 'ras_vpn',
  },
  { pattern: /\bcheck\s*point\b|\bcheckpoint\s*vpn\b/i, vendorHint: 'Check Point VPN', tunnelType: 'ras_vpn' },
  { pattern: /\bsophos\s*(?:connect|ssl|vpn)\b/i, vendorHint: 'Sophos Connect VPN', tunnelType: 'openvpn' },
  { pattern: /\bsonicwall\b|\bnetextender\b/i, vendorHint: 'SonicWall NetExtender', tunnelType: 'ras_vpn' },
  { pattern: /\bzscaler\b/i, vendorHint: 'Zscaler Client Connector', tunnelType: 'wintun' },
  { pattern: /\baws\s+(?:client\s+)?vpn\b/i, vendorHint: 'AWS Client VPN', tunnelType: 'openvpn' },
  { pattern: /\bazure\s+vpn\b/i, vendorHint: 'Azure VPN Client', tunnelType: 'ras_vpn' },
  { pattern: /\bf5\s+(?:networks\s+)?vpn\b|\bbig-?ip\s+edge\b/i, vendorHint: 'F5 BIG-IP Edge VPN', tunnelType: 'ras_vpn' },
  { pattern: /\bwatchguard\b/i, vendorHint: 'WatchGuard Mobile VPN', tunnelType: 'openvpn' },
  { pattern: /\bbarracuda\b/i, vendorHint: 'Barracuda VPN', tunnelType: 'ras_vpn' },
  { pattern: /\bcitrix\s+(?:gateway|vpn)\b|\bnetscaler\b/i, vendorHint: 'Citrix / NetScaler Gateway', tunnelType: 'ras_vpn' },
  // Generic Protocol & Tunnel Drivers
  { pattern: /\bwireguard\b|\bwg-quick\b|\bwg\d+\b/i, vendorHint: 'WireGuard', tunnelType: 'wireguard' },
  { pattern: /\bopenvpn\s+data\s+channel\s+offload\b|\bovpn-dco\b/i, vendorHint: 'OpenVPN (DCO)', tunnelType: 'openvpn' },
  { pattern: /\bopenvpn\b/i, vendorHint: 'OpenVPN', tunnelType: 'openvpn' },
  { pattern: /\bwintun\b/i, vendorHint: 'Wintun Tunnel', tunnelType: 'wintun' },
  { pattern: /\btap-win(?:dows|32)\b|\btap\s+adapter\b|\btap-?vpn\b/i, vendorHint: 'TAP-Windows VPN', tunnelType: 'tap' },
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

export function isExcludedVirtualAdapter(
  name: string,
  description = '',
  driverDescription = ''
): boolean {
  const combined = `${name || ''} ${description || ''} ${driverDescription || ''}`.trim();
  if (!combined) return false;
  return EXCLUDED_VIRTUAL_ADAPTER_PATTERNS.some((rx) => rx.test(combined));
}

export function matchVpnVendor(
  name: string,
  description = '',
  driverDescription = ''
): { vendorHint: string; tunnelType: NonNullable<VpnAdapterInfo['tunnelType']> } | null {
  if (isExcludedVirtualAdapter(name, description, driverDescription)) {
    return null;
  }
  const combined = `${name || ''} ${description || ''} ${driverDescription || ''}`.trim();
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
 * Returns true when an IPv4/IPv6 address is a real routable tunnel IP (excluding loopback,
 * unspecified, IPv4 APIPA 169.254.0.0/16, IPv6 link-local fe80::/10, and IPv6 multicast ff00::/8).
 */
export function isNonApipaRoutableIp(rawIp: string): boolean {
  const ip = normalizeIpAddress(rawIp);
  if (!ip) return false;
  if (net.isIPv4(ip)) {
    if (ip === '0.0.0.0') return false;
    if (ip.startsWith('127.')) return false;
    if (ip.startsWith('169.254.')) return false;
    return true;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return false;
    if (ip.startsWith('::ffff:')) return false;
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return false;
    if (/^ff[0-9a-f]{2}:/i.test(ip)) return false;
    return true;
  }
  return false;
}

function parseInterfaceTypeNumber(rawType: number | string | undefined): number | null {
  if (typeof rawType === 'number' && Number.isFinite(rawType)) {
    return Math.trunc(rawType);
  }
  if (typeof rawType === 'string') {
    const clean = rawType.trim().toLowerCase();
    if (!clean) return null;
    if (/^\d+$/.test(clean)) {
      const parsed = Number.parseInt(clean, 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (clean === 'ppp' || clean === 'if_type_ppp') return 23;
    if (clean === 'propvirtual' || clean === 'if_type_prop_virtual') return 53;
    if (clean === 'tunnel' || clean === 'if_type_tunnel') return 131;
  }
  return null;
}

/**
 * Vendor-agnostic fallback matcher for unknown/custom Windows virtual VPN tunnel adapters
 * (`IF_TYPE_PPP` = 23, `IF_TYPE_PROP_VIRTUAL` = 53, `IF_TYPE_TUNNEL` = 131).
 * Strictly rejects hardware NICs (`HardwareInterface === true`), excluded virtual adapters,
 * and adapters lacking a real non-APIPA/non-link-local IP address.
 */
export function matchGenericVirtualTunnelAdapter(
  raw: RawNetAdapterInput,
  ipv4Addresses: string[],
  ipv6Addresses: string[]
): { vendorHint: string; tunnelType: NonNullable<VpnAdapterInfo['tunnelType']> } | null {
  if (raw.HardwareInterface === true) return null;
  const name = String(raw.Name || '').trim();
  const description = String(raw.InterfaceDescription || '').trim();
  const driverDescription = String(raw.DriverDescription || '').trim();
  if (isExcludedVirtualAdapter(name, description, driverDescription)) return null;

  const ifType = parseInterfaceTypeNumber(raw.InterfaceType);
  if (ifType !== 23 && ifType !== 53 && ifType !== 131) return null;

  const hasRoutableIp =
    ipv4Addresses.some(isNonApipaRoutableIp) || ipv6Addresses.some(isNonApipaRoutableIp);
  if (!hasRoutableIp) return null;

  if (ifType === 23) {
    return { vendorHint: 'Generic PPP/RAS VPN Tunnel', tunnelType: 'ras_vpn' };
  }
  if (ifType === 131) {
    return { vendorHint: 'IP Tunnel VPN (Generic)', tunnelType: 'wintun' };
  }
  return { vendorHint: 'Virtual Tunnel VPN (Generic)', tunnelType: 'wintun' };
}

function resolveFamilyDefaultRoute(
  rawRoutes: RawDefaultRouteInput[],
  zeroPrefix: string,
  lowHalfPrefix: string,
  highHalfPrefix: string
): number | null {
  const halfLowMetricByIf = new Map<number, number>();
  const halfHighMetricByIf = new Map<number, number>();
  let defaultZeroIfIndex: number | null = null;
  let lowestZeroMetric = Number.POSITIVE_INFINITY;

  for (const r of rawRoutes || []) {
    const rawPrefix = String(r.DestinationPrefix || '0.0.0.0/0').trim().toLowerCase();
    if (rawPrefix !== zeroPrefix && rawPrefix !== lowHalfPrefix && rawPrefix !== highHalfPrefix) {
      continue;
    }
    const idx =
      typeof r.InterfaceIndex === 'number'
        ? r.InterfaceIndex
        : typeof r.ifIndex === 'number'
          ? r.ifIndex
          : null;
    if (idx === null || !Number.isFinite(idx)) continue;
    const routeMetric =
      typeof r.RouteMetric === 'number' && Number.isFinite(r.RouteMetric) ? r.RouteMetric : 0;
    const ifaceMetric =
      typeof r.InterfaceMetric === 'number' && Number.isFinite(r.InterfaceMetric)
        ? r.InterfaceMetric
        : 0;
    const total = routeMetric + ifaceMetric;

    if (rawPrefix === lowHalfPrefix) {
      const prev = halfLowMetricByIf.get(idx);
      if (prev === undefined || total < prev) halfLowMetricByIf.set(idx, total);
    } else if (rawPrefix === highHalfPrefix) {
      const prev = halfHighMetricByIf.get(idx);
      if (prev === undefined || total < prev) halfHighMetricByIf.set(idx, total);
    } else if (total < lowestZeroMetric) {
      lowestZeroMetric = total;
      defaultZeroIfIndex = idx;
    }
  }

  let splitHalfIfIndex: number | null = null;
  let lowestSplitHalfMetric = Number.POSITIVE_INFINITY;
  for (const [idx, lowMetric] of halfLowMetricByIf.entries()) {
    const highMetric = halfHighMetricByIf.get(idx);
    if (highMetric === undefined) continue;
    const combinedMetric = Math.max(lowMetric, highMetric);
    if (combinedMetric < lowestSplitHalfMetric) {
      lowestSplitHalfMetric = combinedMetric;
      splitHalfIfIndex = idx;
    }
  }

  return splitHalfIfIndex ?? defaultZeroIfIndex;
}

function lookupOsInterfaceIps(
  fallbackOsInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> | null | undefined,
  alias: string
): { ipv4: string[]; ipv6: string[] } {
  const ipv4: string[] = [];
  const ipv6: string[] = [];
  if (!fallbackOsInterfaces || !alias) return { ipv4, ipv6 };
  const target = alias.trim().toLowerCase();
  for (const [key, entries] of Object.entries(fallbackOsInterfaces)) {
    if (key.trim().toLowerCase() !== target || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      const ip = normalizeIpAddress(entry.address || '');
      if (!ip) continue;
      if (net.isIPv4(ip) && !ipv4.includes(ip)) ipv4.push(ip);
      else if (net.isIPv6(ip) && !ipv6.includes(ip)) ipv6.push(ip);
    }
  }
  return { ipv4, ipv6 };
}

function mergeUniqueStrings(primary: string[], extra: string[]): string[] {
  const out = [...primary];
  for (const item of extra) {
    if (item && !out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * Pure deterministic classifier for Windows network adapters, default routes
 * (IPv4 `0.0.0.0/0` + `/1` split-halves and IPv6 `::/0` + `::/1`/`8000::/1` split-halves),
 * `Get-VpnConnection` entries, `Get-NetIPInterface` RAS/PPP tunnels omitted by `Get-NetAdapter`,
 * and optional `os.networkInterfaces()` fallback.
 * Explicitly excludes Hyper-V/WSL/Docker/VMware/VirtualBox/Loopback/Bluetooth/Teredo/ISATAP/
 * IP-HTTPS/RAS Async adapters before any VPN vendor or generic tunnel check.
 */
export function classifyNetworkAdapters(
  rawAdapters: RawNetAdapterInput[],
  rawDefaultRoutes: RawDefaultRouteInput[] = [],
  rawVpnConnections: RawVpnConnectionInput[] = [],
  pinnedAdapterName?: string | null,
  rawIpInterfaces: RawIpInterfaceInput[] = [],
  fallbackOsInterfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]> | null
): AdapterClassificationResult {
  const connectedRasNames = new Set<string>();
  const connectedRasEntries = new Map<string, { name: string; tunnelType: string | null }>();
  const rasTunnelHints = new Map<string, string>();
  for (const conn of rawVpnConnections || []) {
    const connName = String(conn?.Name || '').trim();
    const status = String(conn?.ConnectionStatus || '').trim().toLowerCase();
    if (connName && status === 'connected') {
      const lower = connName.toLowerCase();
      const tunnelType = conn.TunnelType ? String(conn.TunnelType).trim() : null;
      connectedRasNames.add(lower);
      if (!connectedRasEntries.has(lower)) {
        connectedRasEntries.set(lower, { name: connName, tunnelType });
      }
      if (tunnelType) {
        rasTunnelHints.set(lower, tunnelType);
      }
    }
  }

  // Pick effective default route:
  // 1) IPv4 split-half override (`0.0.0.0/1` + `128.0.0.0/1`) beats `0.0.0.0/0`.
  // 2) IPv6 split-half override (`::/1` + `8000::/1`) beats `::/0`.
  // 3) IPv4 default route remains authoritative when present on dual-stack hosts so an IPv6-only
  //    route never masks an untunneled IPv4 default route; IPv6 applies when no IPv4 default exists.
  const ipv4DefaultIfIndex = resolveFamilyDefaultRoute(
    rawDefaultRoutes,
    '0.0.0.0/0',
    '0.0.0.0/1',
    '128.0.0.0/1'
  );
  const ipv6DefaultIfIndex = resolveFamilyDefaultRoute(
    rawDefaultRoutes,
    '::/0',
    '::/1',
    '8000::/1'
  );
  const defaultRouteIfIndex: number | null = ipv4DefaultIfIndex ?? ipv6DefaultIfIndex;

  const vpnAdapters: VpnAdapterInfo[] = [];
  const nonVpnPhysicalAdapters: VpnAdapterInfo[] = [];
  const excludedVirtualAdapters: string[] = [];
  const seenIfIndices = new Set<number>();
  const seenNamesLower = new Set<string>();

  for (const raw of rawAdapters || []) {
    const name = String(raw?.Name || '').trim();
    const description = String(raw?.InterfaceDescription || '').trim();
    const driverDescription = String(raw?.DriverDescription || '').trim();
    const ifIndex =
      typeof raw?.InterfaceIndex === 'number'
        ? raw.InterfaceIndex
        : typeof raw?.ifIndex === 'number'
          ? raw.ifIndex
          : -1;
    const status = String(raw?.Status || 'Unknown').trim() || 'Unknown';
    if (!name && !description) continue;

    if (isExcludedVirtualAdapter(name, description, driverDescription)) {
      excludedVirtualAdapters.push(name || description);
      if (ifIndex >= 0) seenIfIndices.add(ifIndex);
      if (name) seenNamesLower.add(name.toLowerCase());
      continue;
    }

    if (!isAdapterUpStatus(status)) {
      continue;
    }

    if (ifIndex >= 0) seenIfIndices.add(ifIndex);
    if (name) seenNamesLower.add(name.toLowerCase());

    const osIps = lookupOsInterfaceIps(fallbackOsInterfaces, name);
    const ipv4Addresses = mergeUniqueStrings(
      toStringArray(raw.Ipv4Addresses).map(normalizeIpAddress).filter((ip) => net.isIPv4(ip)),
      osIps.ipv4
    );
    const ipv6Addresses = mergeUniqueStrings(
      toStringArray(raw.Ipv6Addresses).map(normalizeIpAddress).filter((ip) => net.isIPv6(ip)),
      osIps.ipv6
    );
    const isDefaultRoute = defaultRouteIfIndex !== null && ifIndex === defaultRouteIfIndex;

    const vendorMatch = matchVpnVendor(name, description, driverDescription);
    const isConnectedRas = connectedRasNames.has(name.toLowerCase());
    const genericTunnelMatch =
      !vendorMatch && !isConnectedRas
        ? matchGenericVirtualTunnelAdapter(raw, ipv4Addresses, ipv6Addresses)
        : null;

    if (vendorMatch || isConnectedRas || genericTunnelMatch) {
      const rasType = rasTunnelHints.get(name.toLowerCase());
      const resolvedMatch = vendorMatch ?? genericTunnelMatch;
      const info: VpnAdapterInfo = {
        name: name || description,
        description: description || driverDescription,
        interfaceIndex: ifIndex,
        status: 'Up',
        vendorHint:
          resolvedMatch?.vendorHint ??
          (rasType ? `Windows VPN (${rasType})` : 'Windows VPN Connection'),
        ipv4Addresses,
        ipv6Addresses,
        isDefaultRoute,
        tunnelType: resolvedMatch?.tunnelType ?? 'ras_vpn',
      };
      vpnAdapters.push(info);
    } else {
      nonVpnPhysicalAdapters.push({
        name: name || description,
        description: description || driverDescription,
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

  // Merge Connected IP interfaces omitted by Get-NetAdapter (common for Windows built-in
  // RAS / PPP / IKEv2 / SSTP / L2TP VPN connections and some UWP VPN plugins).
  const coalescedIpIfaces = new Map<
    string,
    { alias: string; ifIndex: number; ipv4: string[]; ipv6: string[] }
  >();
  for (const rawIf of rawIpInterfaces || []) {
    const alias = String(rawIf?.InterfaceAlias || '').trim();
    if (!alias) continue;
    if (rawIf?.ConnectionState !== undefined && !isAdapterUpStatus(String(rawIf.ConnectionState))) {
      continue;
    }
    const ifIndex =
      typeof rawIf?.InterfaceIndex === 'number'
        ? rawIf.InterfaceIndex
        : typeof rawIf?.ifIndex === 'number'
          ? rawIf.ifIndex
          : -1;
    if (ifIndex >= 0 && seenIfIndices.has(ifIndex)) continue;
    if (seenNamesLower.has(alias.toLowerCase())) continue;
    if (isExcludedVirtualAdapter(alias)) continue;

    const key = ifIndex >= 0 ? `idx:${ifIndex}` : `alias:${alias.toLowerCase()}`;
    const existing = coalescedIpIfaces.get(key) ?? {
      alias,
      ifIndex,
      ipv4: [],
      ipv6: [],
    };
    const v4 = toStringArray(rawIf.Ipv4Addresses)
      .map(normalizeIpAddress)
      .filter((ip) => net.isIPv4(ip));
    const v6 = toStringArray(rawIf.Ipv6Addresses)
      .map(normalizeIpAddress)
      .filter((ip) => net.isIPv6(ip));
    existing.ipv4 = mergeUniqueStrings(existing.ipv4, v4);
    existing.ipv6 = mergeUniqueStrings(existing.ipv6, v6);
    coalescedIpIfaces.set(key, existing);
  }

  for (const iface of coalescedIpIfaces.values()) {
    const lowerAlias = iface.alias.toLowerCase();
    const isConnectedRas = connectedRasNames.has(lowerAlias);
    const vendorMatch = matchVpnVendor(iface.alias);
    if (!isConnectedRas && !vendorMatch) continue;

    const osIps = lookupOsInterfaceIps(fallbackOsInterfaces, iface.alias);
    const ipv4Addresses = mergeUniqueStrings(iface.ipv4, osIps.ipv4);
    const ipv6Addresses = mergeUniqueStrings(iface.ipv6, osIps.ipv6);
    const isDefaultRoute =
      defaultRouteIfIndex !== null && iface.ifIndex >= 0 && iface.ifIndex === defaultRouteIfIndex;
    const rasType = rasTunnelHints.get(lowerAlias);

    vpnAdapters.push({
      name: iface.alias,
      description: isConnectedRas
        ? `Windows Built-In VPN${rasType ? ` (${rasType})` : ' (RAS/PPP)'}`
        : `${vendorMatch?.vendorHint ?? 'VPN'} IP Interface`,
      interfaceIndex: iface.ifIndex,
      status: 'Up',
      vendorHint:
        vendorMatch?.vendorHint ??
        (rasType ? `Windows VPN (${rasType})` : 'Windows VPN Connection'),
      ipv4Addresses,
      ipv6Addresses,
      isDefaultRoute,
      tunnelType: vendorMatch?.tunnelType ?? 'ras_vpn',
    });
    if (iface.ifIndex >= 0) seenIfIndices.add(iface.ifIndex);
    seenNamesLower.add(lowerAlias);
  }

  // Synthesize any remaining Connected Get-VpnConnection profiles that were omitted from both
  // Get-NetAdapter and Get-NetIPInterface, enriching IPs from os.networkInterfaces() when available.
  for (const [lowerName, entry] of connectedRasEntries.entries()) {
    if (seenNamesLower.has(lowerName)) continue;
    if (isExcludedVirtualAdapter(entry.name)) continue;
    const vendorMatch = matchVpnVendor(entry.name);
    const osIps = lookupOsInterfaceIps(fallbackOsInterfaces, entry.name);
    vpnAdapters.push({
      name: entry.name,
      description: `Windows Built-In VPN${entry.tunnelType ? ` (${entry.tunnelType})` : ' (RAS)'}`,
      interfaceIndex: -1,
      status: 'Up',
      vendorHint:
        vendorMatch?.vendorHint ??
        (entry.tunnelType ? `Windows VPN (${entry.tunnelType})` : 'Windows VPN Connection'),
      ipv4Addresses: osIps.ipv4,
      ipv6Addresses: osIps.ipv6,
      isDefaultRoute: false,
      tunnelType: vendorMatch?.tunnelType ?? 'ras_vpn',
    });
    seenNamesLower.add(lowerName);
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

  const hasUnboundedPacketFilter = vpnAdapters.some(
    (a) => a.tunnelType === 'packet_filter' && a.ipv4Addresses.length === 0
  );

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
  // If an unbounded kernel packet-filter VPN (e.g. ExpressVPN Lightway with Split Tunnel enabled,
  // alone or coexisting with Tailscale) is present, per-process WFP routing cannot be proven from
  // socket local IPs alone — report unverified (null) instead of falsely flagging split_tunnel_leak.
  if (leakingLocalAddresses.length > 0 && hasUnboundedPacketFilter) {
    return {
      outboundSocketCount: outboundSockets.length,
      nodeDaemonSocketsOnVpn: null,
      splitTunnelCoherent: null,
      leakingLocalAddresses: [],
    };
  }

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
 * Pure helper determining whether a physical-NIC `dnsLeakRisk` is currently mitigated in-kernel
 * by a full-tunnel kernel packet-filter VPN (ExpressVPN Lightway with Network Lock ON and
 * Split Tunnel strictly OFF). Fails closed (`false`) whenever Split Tunnel is enabled/unknown,
 * Network Lock is disabled/unknown, VPN is disconnected, no `packet_filter` adapter is active,
 * or `dnsLeakRisk` is false.
 */
export function evaluateKernelVpnDnsInterception(
  dnsLeakRisk: boolean,
  activeAdapters: VpnAdapterInfo[] | undefined,
  expressVpnTelemetry: ExpressVpnTelemetryStatus | null | undefined
): boolean {
  if (!dnsLeakRisk) return false;
  const hasPacketFilterAdapter = Boolean(
    activeAdapters?.some((a) => a.tunnelType === 'packet_filter')
  );
  if (!hasPacketFilterAdapter) return false;
  return Boolean(
    expressVpnTelemetry?.connected === true &&
      expressVpnTelemetry.networkLockActive === true &&
      expressVpnTelemetry.splitTunnelEnabled === false
  );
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

/**
 * Resolves official ExpressVPN CLI (`expressvpnctl.exe` or legacy `services\ExpressVPN.CLI.exe`)
 * strictly from absolute Program Files directories. Never resolves bare commands from untrusted PATH.
 */
export function resolveExpressVpnExecutablePath(): string | null {
  return (
    resolveProgramFilesExecutable(['ExpressVPN', 'expressvpnctl.exe']) ??
    resolveProgramFilesExecutable(['ExpressVPN', 'services', 'ExpressVPN.CLI.exe'])
  );
}

/**
 * Resolves official Cloudflare WARP CLI (`warp-cli.exe`) strictly from absolute Program Files
 * directories. Never resolves bare commands from untrusted PATH.
 */
export function resolveCloudflareWarpExecutablePath(): string | null {
  return resolveProgramFilesExecutable(['Cloudflare', 'Cloudflare WARP', 'warp-cli.exe']);
}

/**
 * Resolves official Mullvad VPN CLI (`mullvad.exe`) strictly from absolute Program Files
 * directories. Never resolves bare commands from untrusted PATH.
 */
export function resolveMullvadExecutablePath(): string | null {
  return (
    resolveProgramFilesExecutable(['Mullvad VPN', 'resources', 'mullvad.exe']) ??
    resolveProgramFilesExecutable(['Mullvad VPN', 'mullvad.exe'])
  );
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

const ANSI_CSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Pure parser for official `expressvpnctl.exe status` (and legacy `ExpressVPN.CLI.exe status`) output.
 * Strips ANSI CSI escapes, recognizes ExpressVPN Lightway (NDIS Packet Filter / WFP Callout),
 * OpenVPN, WireGuard, and Dedicated IP (`dip-*`) sessions while never exposing raw Dedicated IP
 * tokens or public IPs.
 */
export function parseExpressVpnStatusOutput(
  rawStatus: string,
  nowIso?: string
): ExpressVpnTelemetryStatus {
  const checkedAt = nowIso || new Date().toISOString();
  const trimmed = String(rawStatus || '')
    .replace(ANSI_CSI_ESCAPE_RE, '')
    .trim();
  if (!trimmed) {
    return {
      connected: false,
      state: 'unavailable',
      dedicatedIp: false,
      protocol: null,
      networkLockActive: null,
      splitTunnelEnabled: null,
      lastCheckedAt: checkedAt,
      detail: 'Empty output returned by ExpressVPN CLI status probe.',
    };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0] || '';

  let connected = false;
  let state: ExpressVpnTelemetryStatus['state'] = 'unavailable';
  let dedicatedIp = false;

  const connectedMatch = /^connected(?:\s+to\s+(.+))?$/i.exec(firstLine);
  if (connectedMatch) {
    connected = true;
    state = 'connected';
    const target = String(connectedMatch[1] || '').trim();
    if (/^dip-/i.test(target) || /\bdedicated\s*ip\b/i.test(target)) {
      dedicatedIp = true;
    }
  } else if (/^(?:connecting|reconnecting)\b/i.test(firstLine)) {
    connected = false;
    state = 'connecting';
  } else if (/^(?:not\s+connected|disconnected|interrupted|disconnecting)\b/i.test(firstLine)) {
    connected = false;
    state = 'disconnected';
  } else if (lines.some((l) => /^connected\s+to\s+/i.test(l))) {
    const matchLine = lines.find((l) => /^connected\s+to\s+/i.test(l)) || '';
    connected = true;
    state = 'connected';
    const target = matchLine.replace(/^connected\s+to\s+/i, '').trim();
    if (/^dip-/i.test(target) || /\bdedicated\s*ip\b/i.test(target)) {
      dedicatedIp = true;
    }
  } else if (lines.some((l) => /^(?:not\s+connected|disconnected|interrupted|disconnecting)\b/i.test(l))) {
    connected = false;
    state = 'disconnected';
  } else if (lines.some((l) => /^(?:connecting|reconnecting)\b/i.test(l))) {
    connected = false;
    state = 'connecting';
  }

  let protocol: string | null = null;
  let networkLockActive: boolean | null = null;
  let splitTunnelEnabled: boolean | null = null;

  for (const line of lines) {
    const protoMatch = /^protocol(?:\s+in\s+use)?\s*:\s*(.+)$/i.exec(line);
    if (protoMatch) {
      const cleanProto = protoMatch[1].trim().replace(/[^A-Za-z0-9 ._/-]/g, '').slice(0, 48);
      if (cleanProto) protocol = cleanProto;
      continue;
    }
    const lockMatch = /^network\s+lock\s*:\s*(.+)$/i.exec(line);
    if (lockMatch) {
      const val = lockMatch[1].trim();
      if (/disabled|off|false|none/i.test(val)) {
        networkLockActive = false;
      } else if (/enabled|on|true|active|always/i.test(val)) {
        networkLockActive = true;
      }
      continue;
    }
    const splitMatch = /^split\s+tunnel(?:ing)?\s*:\s*(.+)$/i.exec(line);
    if (splitMatch) {
      const val = splitMatch[1].trim();
      if (/disabled|off|false|none/i.test(val)) {
        splitTunnelEnabled = false;
      } else if (/enabled|on|true|active|bypass|exclude|only|allow|app/i.test(val)) {
        splitTunnelEnabled = true;
      }
      continue;
    }
    if (/\bdedicated\s*ip\b/i.test(line) && !/not\s+using|disabled|none/i.test(line)) {
      dedicatedIp = true;
    }
  }

  let detail: string;
  if (connected) {
    const parts: string[] = [];
    if (dedicatedIp) parts.push('Dedicated IP');
    if (networkLockActive === true) parts.push('Network Lock on');
    else if (networkLockActive === false) parts.push('Network Lock off');
    if (splitTunnelEnabled === false) parts.push('Split Tunnel off');
    else if (splitTunnelEnabled === true) parts.push('Split Tunnel enabled');
    const protoSuffix = protocol ? ` via ${protocol}` : '';
    detail = `ExpressVPN connected${protoSuffix}${parts.length > 0 ? ` (${parts.join(' · ')})` : ''}.`;
  } else if (state === 'connecting') {
    detail = 'ExpressVPN is currently connecting/reconnecting.';
  } else if (state === 'disconnected') {
    detail = 'ExpressVPN CLI reports tunnel is disconnected.';
  } else {
    detail = 'ExpressVPN CLI status output was unrecognized.';
  }

  return {
    connected,
    state,
    dedicatedIp,
    protocol,
    networkLockActive,
    splitTunnelEnabled,
    lastCheckedAt: checkedAt,
    detail,
  };
}

/**
 * Probes official ExpressVPN CLI (`expressvpnctl.exe --timeout 3 status`, read-only) when installed
 * in Program Files. Gracefully degrades on non-Windows hosts or when ExpressVPN is not installed.
 */
export function probeExpressVpnStatus(timeoutMs = 3_000): Promise<ExpressVpnTelemetryStatus> {
  const nowIso = new Date().toISOString();
  const exePath = resolveExpressVpnExecutablePath();
  if (!exePath) {
    return Promise.resolve({
      connected: false,
      state: 'unavailable',
      dedicatedIp: false,
      protocol: null,
      networkLockActive: null,
      splitTunnelEnabled: null,
      lastCheckedAt: nowIso,
      detail:
        process.platform === 'win32'
          ? 'ExpressVPN CLI (expressvpnctl.exe) not found in Program Files.'
          : 'Native Windows ExpressVPN CLI probe is unavailable on non-Windows hosts.',
    });
  }

  const args = exePath.toLowerCase().endsWith('expressvpnctl.exe')
    ? ['--timeout', '3', 'status']
    : ['status'];

  return new Promise<ExpressVpnTelemetryStatus>((resolve) => {
    try {
      execFile(
        exePath,
        args,
        {
          encoding: 'utf8',
          timeout: Math.max(500, Math.min(10_000, Math.round(timeoutMs))),
          maxBuffer: 256 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const checkedAt = new Date().toISOString();
          const combinedStdout = String(stdout || '').trim();
          if (combinedStdout) {
            const parsed = parseExpressVpnStatusOutput(combinedStdout, checkedAt);
            if (!err || parsed.state !== 'unavailable') {
              resolve(parsed);
              return;
            }
          }
          const msg = String(stderr || combinedStdout || err?.message || 'ExpressVPN status probe failed')
            .replace(ANSI_CSI_ESCAPE_RE, '')
            .trim()
            .slice(0, 160);
          resolve({
            connected: false,
            state: 'unavailable',
            dedicatedIp: false,
            protocol: null,
            networkLockActive: null,
            splitTunnelEnabled: null,
            lastCheckedAt: checkedAt,
            detail: `ExpressVPN CLI probe unavailable (${msg}).`,
          });
        }
      );
    } catch (err) {
      resolve({
        connected: false,
        state: 'unavailable',
        dedicatedIp: false,
        protocol: null,
        networkLockActive: null,
        splitTunnelEnabled: null,
        lastCheckedAt: new Date().toISOString(),
        detail: `Unable to execute ExpressVPN CLI (${err instanceof Error ? err.message : 'launch failed'}).`,
      });
    }
  });
}

const OTHER_VPN_VENDOR_RE =
  /\b(?:mullvad|nordlynx|nordvpn|proton|surfshark|ivpn|windscribe|tailscale|anyconnect|globalprotect|pangp|fortinet|fortissl|forticlient|cloudflare\s*warp|cloudflarewarp|cyberghost|private\s+internet\s+access|wgpia\d*|ipvanish|vyprvpn|tunnelbear|hide\.me|hideme|mozilla\s*vpn|airvpn|astrill|adguard\s*vpn|hotspot\s*shield|privatevpn|purevpn|torguard|bitdefender\s*vpn|norton\s*(?:secure\s*)?vpn|avast\s*(?:secureline\s*)?vpn|zerotier|netbird|twingate|nebula|amnezia|softether|openconnect|ivanti|pulse\s*secure|check\s*point|sophos|sonicwall|netextender|zscaler|watchguard|barracuda|netscaler)\b/i;

function isExpressVpnVirtualAdapter(adapter: VpnAdapterInfo): boolean {
  const hay = `${adapter.name} ${adapter.description} ${adapter.vendorHint || ''}`;
  if (/\b(?:expressvpn|lightway)\b/i.test(hay)) {
    return true;
  }
  if (OTHER_VPN_VENDOR_RE.test(hay)) {
    return false;
  }
  return (
    adapter.isDefaultRoute &&
    (adapter.tunnelType === 'wintun' ||
      adapter.tunnelType === 'openvpn' ||
      adapter.tunnelType === 'wireguard' ||
      adapter.tunnelType === 'tap')
  );
}

/**
 * Merges live `expressvpnctl status` telemetry into `classifyNetworkAdapters` results.
 * Handles modern ExpressVPN Lightway (including Dedicated IP) on Windows 11, where ExpressVPN
 * tunnels traffic through its kernel NDIS Packet Filter (`expressvpn-pkf.sys`) + WFP Callout
 * (`expressvpnwfpcallout.sys`) on the physical NIC while leaving Wintun/OpenVPN adapters Disconnected,
 * including coexistence with non-default-route mesh VPNs like Tailscale.
 * Never produces false positives when ExpressVPN is disconnected or unavailable.
 */
export function mergeExpressVpnClassification(
  classified: AdapterClassificationResult,
  expressVpn: ExpressVpnTelemetryStatus | null | undefined,
  pinnedAdapterName?: string | null
): AdapterClassificationResult {
  if (!expressVpn || !expressVpn.connected) {
    return classified;
  }

  const protoLabel = expressVpn.protocol || 'Lightway';
  const vendorHint = `ExpressVPN (${protoLabel}${expressVpn.dedicatedIp ? ' · Dedicated IP' : ''})`;
  const normalizedPinned = (pinnedAdapterName || '').trim().toLowerCase();

  // Case A: An ExpressVPN virtual tunnel adapter (or default-route generic Wintun/OpenVPN/WireGuard
  // adapter without another vendor's name) is already Up. Enrich ONLY matching adapter(s) in place
  // so coexisting adapters like Mullvad or Tailscale are never mislabeled.
  const hasMatchingExpressVirtualAdapter = classified.vpnAdapters.some(isExpressVpnVirtualAdapter);
  if (hasMatchingExpressVirtualAdapter) {
    const updatedAdapters = classified.vpnAdapters.map((adapter) =>
      isExpressVpnVirtualAdapter(adapter) ? { ...adapter, vendorHint } : adapter
    );
    const updatedPrimary = classified.primaryVpnAdapter
      ? updatedAdapters.find(
          (a) =>
            a.interfaceIndex === classified.primaryVpnAdapter?.interfaceIndex &&
            a.name === classified.primaryVpnAdapter?.name
        ) ?? updatedAdapters[0] ?? null
      : updatedAdapters[0] ?? null;

    return {
      ...classified,
      vpnAdapters: updatedAdapters,
      primaryVpnAdapter: updatedPrimary,
    };
  }

  // Case B: ExpressVPN is Connected via kernel NDIS Packet Filter / WFP Callout (no Up ExpressVPN NIC).
  // Preserve any coexisting non-ExpressVPN adapters (e.g., Tailscale Companion mesh) alongside the
  // synthesized packet-filter tunnel on the default-route physical carrier NIC.
  const carrier =
    classified.nonVpnPhysicalAdapters.find((a) => a.isDefaultRoute) ??
    classified.nonVpnPhysicalAdapters[0] ??
    null;
  const fullTunnelActive = expressVpn.splitTunnelEnabled === false;
  const syntheticName = carrier
    ? `${carrier.name} (ExpressVPN Packet Filter)`
    : 'ExpressVPN Lightway Tunnel';
  const syntheticAdapter: VpnAdapterInfo = {
    name: syntheticName,
    description: `ExpressVPN ${protoLabel} Kernel Packet Filter (expressvpn-pkf / WFP${expressVpn.dedicatedIp ? ' · Dedicated IP' : ''})`,
    interfaceIndex: carrier ? carrier.interfaceIndex : -1,
    status: 'Up',
    vendorHint,
    // Only bind carrier NIC IPv4s as tunneled when ExpressVPN explicitly reports Split Tunnel disabled.
    // Keep ipv6Addresses empty so raw ISP global IPv6 sockets are never falsely blessed as tunneled.
    ipv4Addresses: fullTunnelActive && carrier ? [...carrier.ipv4Addresses] : [],
    ipv6Addresses: [],
    isDefaultRoute: fullTunnelActive,
    tunnelType: 'packet_filter',
  };

  const mergedAdapters = [syntheticAdapter, ...classified.vpnAdapters];
  let primaryVpnAdapter: VpnAdapterInfo | null = null;
  if (normalizedPinned) {
    primaryVpnAdapter =
      mergedAdapters.find(
        (a) =>
          a.name.toLowerCase() === normalizedPinned ||
          a.description.toLowerCase() === normalizedPinned
      ) ?? null;
  }
  if (!primaryVpnAdapter) {
    primaryVpnAdapter =
      mergedAdapters.find((a) => a.isDefaultRoute) ?? syntheticAdapter;
  }

  const existingDefaultVpn = classified.defaultRouteUsesVpn === true;
  const defaultRouteUsesVpn =
    existingDefaultVpn || fullTunnelActive
      ? true
      : expressVpn.splitTunnelEnabled === true
        ? false
        : classified.defaultRouteUsesVpn;

  return {
    ...classified,
    vpnAdapters: mergedAdapters,
    primaryVpnAdapter,
    defaultRouteUsesVpn,
  };
}

/**
 * Pure parser for official `warp-cli.exe status` output.
 * Distinguishes full-tunnel WARP mode from local SOCKS5 Proxy-only mode so proxy-only mode
 * NEVER falsely claims host-wide VPN tunneling.
 */
export function parseCloudflareWarpStatusOutput(
  rawStatus: string,
  nowIso?: string
): CloudflareWarpTelemetryStatus {
  const checkedAt = nowIso || new Date().toISOString();
  const trimmed = String(rawStatus || '')
    .replace(ANSI_CSI_ESCAPE_RE, '')
    .trim();
  if (!trimmed) {
    return {
      connected: false,
      state: 'unavailable',
      proxyOnlyMode: false,
      lastCheckedAt: checkedAt,
      detail: 'Empty output returned by Cloudflare WARP CLI status probe.',
    };
  }

  const proxyOnlyMode =
    /\bmode\s*:\s*proxy\b/i.test(trimmed) ||
    /\bwarp\+?\s*\(\s*proxy\s*\)/i.test(trimmed) ||
    /\blocal\s+proxy\s+mode\b/i.test(trimmed) ||
    /\bsocks5?\s+proxy\s+only\b/i.test(trimmed);
  const dnsOnlyMode =
    /\bmode\s*:\s*(?:doh|dot|dns(?:\s+only)?)\b/i.test(trimmed) ||
    /\b1\.1\.1\.1\s*\(\s*dns\s*only\s*\)/i.test(trimmed);

  let state: CloudflareWarpTelemetryStatus['state'] = 'unavailable';
  if (/\b(?:unable\s+to\s+connect|disconnected|registration\s+missing|paused|stopped)\b/i.test(trimmed)) {
    state = 'disconnected';
  } else if (/\b(?:connecting|reconnecting)\b/i.test(trimmed)) {
    state = 'connecting';
  } else if (/\bconnected\b/i.test(trimmed)) {
    state = 'connected';
  }

  const connected = state === 'connected' && !proxyOnlyMode && !dnsOnlyMode;
  let detail: string;
  if (state === 'connected' && proxyOnlyMode) {
    detail =
      'Cloudflare WARP is running in local Proxy-only mode (not a host-wide kernel VPN tunnel).';
  } else if (state === 'connected' && dnsOnlyMode) {
    detail =
      'Cloudflare WARP is running in DNS-only (DoH/DoT) mode (not a host-wide kernel VPN tunnel).';
  } else if (connected) {
    detail = 'Cloudflare WARP tunnel connected.';
  } else if (state === 'connecting') {
    detail = 'Cloudflare WARP is currently connecting.';
  } else if (state === 'disconnected') {
    detail = 'Cloudflare WARP CLI reports tunnel is disconnected.';
  } else {
    detail = 'Cloudflare WARP CLI status output was unrecognized.';
  }

  return {
    connected,
    state,
    proxyOnlyMode,
    lastCheckedAt: checkedAt,
    detail,
  };
}

/**
 * Probes official Cloudflare WARP CLI (`warp-cli.exe status`, read-only) strictly from Program Files.
 */
export function probeCloudflareWarpStatus(timeoutMs = 3_000): Promise<CloudflareWarpTelemetryStatus> {
  const nowIso = new Date().toISOString();
  const exePath = resolveCloudflareWarpExecutablePath();
  if (!exePath) {
    return Promise.resolve({
      connected: false,
      state: 'unavailable',
      proxyOnlyMode: false,
      lastCheckedAt: nowIso,
      detail:
        process.platform === 'win32'
          ? 'Cloudflare WARP CLI (warp-cli.exe) not found in Program Files.'
          : 'Native Windows Cloudflare WARP CLI probe is unavailable on non-Windows hosts.',
    });
  }

  return new Promise<CloudflareWarpTelemetryStatus>((resolve) => {
    try {
      execFile(
        exePath,
        ['status'],
        {
          encoding: 'utf8',
          timeout: Math.max(500, Math.min(10_000, Math.round(timeoutMs))),
          maxBuffer: 256 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const checkedAt = new Date().toISOString();
          const combinedStdout = String(stdout || '').trim();
          if (combinedStdout) {
            const parsed = parseCloudflareWarpStatusOutput(combinedStdout, checkedAt);
            if (!err || parsed.state !== 'unavailable') {
              resolve(parsed);
              return;
            }
          }
          const msg = String(stderr || combinedStdout || err?.message || 'WARP status probe failed')
            .replace(ANSI_CSI_ESCAPE_RE, '')
            .trim()
            .slice(0, 160);
          resolve({
            connected: false,
            state: 'unavailable',
            proxyOnlyMode: false,
            lastCheckedAt: checkedAt,
            detail: `Cloudflare WARP CLI probe unavailable (${msg}).`,
          });
        }
      );
    } catch (err) {
      resolve({
        connected: false,
        state: 'unavailable',
        proxyOnlyMode: false,
        lastCheckedAt: new Date().toISOString(),
        detail: `Unable to execute Cloudflare WARP CLI (${err instanceof Error ? err.message : 'launch failed'}).`,
      });
    }
  });
}

/**
 * Enriches an active CloudflareWARP tunnel adapter with verified `warp-cli.exe status` telemetry.
 * Never synthesizes a tunnel in Proxy-only mode or when WARP is disconnected/unavailable.
 */
export function mergeCloudflareWarpClassification(
  classified: AdapterClassificationResult,
  warpTelemetry: CloudflareWarpTelemetryStatus | null | undefined
): AdapterClassificationResult {
  if (!warpTelemetry || !warpTelemetry.connected || warpTelemetry.proxyOnlyMode) {
    return classified;
  }
  const hasWarpAdapter = classified.vpnAdapters.some((a) =>
    /\bcloudflare\s*warp\b|\bcloudflarewarp\b/i.test(`${a.name} ${a.description} ${a.vendorHint || ''}`)
  );
  if (!hasWarpAdapter) {
    return classified;
  }
  const updatedAdapters = classified.vpnAdapters.map((a) =>
    /\bcloudflare\s*warp\b|\bcloudflarewarp\b/i.test(`${a.name} ${a.description} ${a.vendorHint || ''}`)
      ? { ...a, vendorHint: 'Cloudflare WARP (Verified)' }
      : a
  );
  const updatedPrimary = classified.primaryVpnAdapter
    ? updatedAdapters.find(
        (a) =>
          a.interfaceIndex === classified.primaryVpnAdapter?.interfaceIndex &&
          a.name === classified.primaryVpnAdapter?.name
      ) ?? updatedAdapters[0] ?? null
    : updatedAdapters[0] ?? null;

  return {
    ...classified,
    vpnAdapters: updatedAdapters,
    primaryVpnAdapter: updatedPrimary,
  };
}

/**
 * Pure parser for official `mullvad.exe status` output (never exposes relay IPs or account IDs).
 */
export function parseMullvadStatusOutput(
  rawStatus: string,
  nowIso?: string
): MullvadTelemetryStatus {
  const checkedAt = nowIso || new Date().toISOString();
  const trimmed = String(rawStatus || '')
    .replace(ANSI_CSI_ESCAPE_RE, '')
    .trim();
  if (!trimmed) {
    return {
      connected: false,
      state: 'unavailable',
      protocol: null,
      lastCheckedAt: checkedAt,
      detail: 'Empty output returned by Mullvad CLI status probe.',
    };
  }

  const firstLine =
    trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)[0] || '';

  let state: MullvadTelemetryStatus['state'] = 'unavailable';
  if (/^connected\b/i.test(firstLine) || /\bstatus\s*:\s*connected\b/i.test(trimmed)) {
    state = 'connected';
  } else if (/^(?:connecting|reconnecting)\b/i.test(firstLine)) {
    state = 'connecting';
  } else if (/^blocked\b/i.test(firstLine)) {
    state = 'blocked';
  } else if (/^(?:disconnected|not\s+connected)\b/i.test(firstLine)) {
    state = 'disconnected';
  }

  let protocol: string | null = null;
  if (/\bwireguard\b/i.test(trimmed)) {
    protocol = 'WireGuard';
  } else if (/\bopenvpn\b/i.test(trimmed)) {
    protocol = 'OpenVPN';
  }

  const connected = state === 'connected';
  let detail: string;
  if (connected) {
    detail = `Mullvad VPN connected${protocol ? ` via ${protocol}` : ''}.`;
  } else if (state === 'connecting') {
    detail = 'Mullvad VPN is currently connecting.';
  } else if (state === 'blocked') {
    detail = 'Mullvad VPN is in Blocked / lockdown state (no active tunnel).';
  } else if (state === 'disconnected') {
    detail = 'Mullvad CLI reports tunnel is disconnected.';
  } else {
    detail = 'Mullvad CLI status output was unrecognized.';
  }

  return {
    connected,
    state,
    protocol,
    lastCheckedAt: checkedAt,
    detail,
  };
}

/**
 * Probes official Mullvad CLI (`mullvad.exe status`, read-only) strictly from Program Files.
 */
export function probeMullvadStatus(timeoutMs = 3_000): Promise<MullvadTelemetryStatus> {
  const nowIso = new Date().toISOString();
  const exePath = resolveMullvadExecutablePath();
  if (!exePath) {
    return Promise.resolve({
      connected: false,
      state: 'unavailable',
      protocol: null,
      lastCheckedAt: nowIso,
      detail:
        process.platform === 'win32'
          ? 'Mullvad CLI (mullvad.exe) not found in Program Files.'
          : 'Native Windows Mullvad CLI probe is unavailable on non-Windows hosts.',
    });
  }

  return new Promise<MullvadTelemetryStatus>((resolve) => {
    try {
      execFile(
        exePath,
        ['status'],
        {
          encoding: 'utf8',
          timeout: Math.max(500, Math.min(10_000, Math.round(timeoutMs))),
          maxBuffer: 256 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const checkedAt = new Date().toISOString();
          const combinedStdout = String(stdout || '').trim();
          if (combinedStdout) {
            const parsed = parseMullvadStatusOutput(combinedStdout, checkedAt);
            if (!err || parsed.state !== 'unavailable') {
              resolve(parsed);
              return;
            }
          }
          const msg = String(stderr || combinedStdout || err?.message || 'Mullvad status probe failed')
            .replace(ANSI_CSI_ESCAPE_RE, '')
            .trim()
            .slice(0, 160);
          resolve({
            connected: false,
            state: 'unavailable',
            protocol: null,
            lastCheckedAt: checkedAt,
            detail: `Mullvad CLI probe unavailable (${msg}).`,
          });
        }
      );
    } catch (err) {
      resolve({
        connected: false,
        state: 'unavailable',
        protocol: null,
        lastCheckedAt: new Date().toISOString(),
        detail: `Unable to execute Mullvad CLI (${err instanceof Error ? err.message : 'launch failed'}).`,
      });
    }
  });
}

/**
 * Enriches an active Mullvad tunnel adapter with verified `mullvad.exe status` protocol telemetry.
 * Never synthesizes a tunnel when Mullvad is disconnected, blocked, or unavailable.
 */
export function mergeMullvadClassification(
  classified: AdapterClassificationResult,
  mullvadTelemetry: MullvadTelemetryStatus | null | undefined
): AdapterClassificationResult {
  if (!mullvadTelemetry || !mullvadTelemetry.connected) {
    return classified;
  }
  const hasMullvadAdapter = classified.vpnAdapters.some((a) =>
    /\bmullvad\b/i.test(`${a.name} ${a.description} ${a.vendorHint || ''}`)
  );
  if (!hasMullvadAdapter) {
    return classified;
  }
  const vendorHint = mullvadTelemetry.protocol
    ? `Mullvad VPN (${mullvadTelemetry.protocol})`
    : 'Mullvad VPN (Verified)';
  const updatedAdapters = classified.vpnAdapters.map((a) =>
    /\bmullvad\b/i.test(`${a.name} ${a.description} ${a.vendorHint || ''}`)
      ? { ...a, vendorHint }
      : a
  );
  const updatedPrimary = classified.primaryVpnAdapter
    ? updatedAdapters.find(
        (a) =>
          a.interfaceIndex === classified.primaryVpnAdapter?.interfaceIndex &&
          a.name === classified.primaryVpnAdapter?.name
      ) ?? updatedAdapters[0] ?? null
    : updatedAdapters[0] ?? null;

  return {
    ...classified,
    vpnAdapters: updatedAdapters,
    primaryVpnAdapter: updatedPrimary,
  };
}

/**
 * Pure fail-closed verifier for opt-in Router-Level VPN Mode (GL.iNet / pfSense / ExpressVPN Aircove).
 * Returns `verified: true` ONLY when `routerVpnMode === true`, `expectedRouterVpnEgressIp` is a valid IP,
 * AND the live measured egress IP matches it exactly.
 */
export function evaluateRouterVpnMatch(
  config: Pick<VpnNetworkGuardConfig, 'routerVpnMode' | 'expectedRouterVpnEgressIp'>,
  liveMeasuredEgressIp: string | null | undefined
): { enabled: boolean; verified: boolean; reason: string | null } {
  if (config.routerVpnMode !== true) {
    return { enabled: false, verified: false, reason: null };
  }
  const expected = normalizeIpAddress(config.expectedRouterVpnEgressIp || '');
  if (!expected || net.isIP(expected) === 0) {
    return {
      enabled: true,
      verified: false,
      reason:
        'Router-Level VPN mode is enabled, but no valid expected static egress IP is configured (fail-closed).',
    };
  }
  const observed = normalizeIpAddress(liveMeasuredEgressIp || '');
  if (!observed || net.isIP(observed) === 0) {
    return {
      enabled: true,
      verified: false,
      reason:
        'Router-Level VPN verification failed: unable to confirm live public egress IP (fail-closed).',
    };
  }
  if (observed !== expected) {
    return {
      enabled: true,
      verified: false,
      reason:
        'Router-Level VPN verification failed: live public egress IP does not match configured expected router VPN IP.',
    };
  }
  return { enabled: true, verified: true, reason: null };
}

/**
 * Merges verified opt-in Router-Level VPN Mode into adapter classification.
 * Never activates unless `routerVpnMode === true` AND live egress IP matches `expectedRouterVpnEgressIp`.
 */
export function mergeRouterVpnClassification(
  classified: AdapterClassificationResult,
  config: Pick<VpnNetworkGuardConfig, 'routerVpnMode' | 'expectedRouterVpnEgressIp' | 'pinnedAdapterName'>,
  liveMeasuredEgressIp: string | null | undefined
): AdapterClassificationResult {
  const evalRes = evaluateRouterVpnMatch(config, liveMeasuredEgressIp);
  if (!evalRes.verified) {
    return classified;
  }
  if (classified.vpnAdapters.length > 0 && classified.defaultRouteUsesVpn === true) {
    return classified;
  }

  const carrier =
    classified.nonVpnPhysicalAdapters.find((a) => a.isDefaultRoute) ??
    classified.nonVpnPhysicalAdapters[0] ??
    null;
  const syntheticAdapter: VpnAdapterInfo = {
    name: carrier ? `${carrier.name} (Router-Level VPN)` : 'Router-Level VPN',
    description: 'Router-Level VPN (Verified Pinned Egress IP)',
    interfaceIndex: carrier ? carrier.interfaceIndex : -1,
    status: 'Up',
    vendorHint: 'Router-Level VPN (Verified Egress IP)',
    ipv4Addresses: carrier ? [...carrier.ipv4Addresses] : [],
    ipv6Addresses: [],
    isDefaultRoute: true,
    tunnelType: 'router_vpn',
  };

  const mergedAdapters = [syntheticAdapter, ...classified.vpnAdapters];
  const normalizedPinned = (config.pinnedAdapterName || '').trim().toLowerCase();
  let primaryVpnAdapter: VpnAdapterInfo | null = null;
  if (normalizedPinned) {
    primaryVpnAdapter =
      mergedAdapters.find(
        (a) =>
          a.name.toLowerCase() === normalizedPinned ||
          a.description.toLowerCase() === normalizedPinned
      ) ?? null;
  }
  if (!primaryVpnAdapter) {
    primaryVpnAdapter = syntheticAdapter;
  }

  return {
    ...classified,
    vpnAdapters: mergedAdapters,
    primaryVpnAdapter,
    defaultRouteUsesVpn: true,
  };
}

function buildDefaultConfig(initial?: Partial<VpnNetworkGuardConfig>): VpnNetworkGuardConfig {
  const hysteresisRaw = initial?.dropHysteresisSamples;
  const dropHysteresisSamples =
    typeof hysteresisRaw === 'number' && Number.isFinite(hysteresisRaw)
      ? Math.max(1, Math.min(20, Math.round(hysteresisRaw)))
      : DEFAULT_DROP_HYSTERESIS_SAMPLES;
  const rawExpectedRouterIp =
    typeof initial?.expectedRouterVpnEgressIp === 'string'
      ? initial.expectedRouterVpnEgressIp.trim()
      : '';
  const expectedRouterVpnEgressIp =
    rawExpectedRouterIp && net.isIP(rawExpectedRouterIp) !== 0 ? rawExpectedRouterIp : null;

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
    routerVpnMode: initial?.routerVpnMode === true,
    expectedRouterVpnEgressIp,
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
      expressVpnTelemetry: this.status.expressVpnTelemetry
        ? { ...this.status.expressVpnTelemetry }
        : undefined,
      cloudflareWarpTelemetry: this.status.cloudflareWarpTelemetry
        ? { ...this.status.cloudflareWarpTelemetry }
        : undefined,
      mullvadTelemetry: this.status.mullvadTelemetry
        ? { ...this.status.mullvadTelemetry }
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
      expectedRouterVpnEgressIp:
        partial.expectedRouterVpnEgressIp === undefined
          ? this.config.expectedRouterVpnEgressIp
          : partial.expectedRouterVpnEgressIp,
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
      `Require VPN for staking: ${next.requireVpnForStaking ? 'ON' : 'OFF'} · Auto-pause on drop: ${next.autoPauseStakingOnVpnDrop ? 'ON' : 'OFF'} (hysteresis ${next.dropHysteresisSamples} samples) · Egress IP probe: ${next.egressIpProbeEnabled ? 'ON' : 'OFF'} · Router VPN mode: ${next.routerVpnMode ? 'ON' : 'OFF'}.`,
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
      routerVpnMode: this.config.routerVpnMode === true,
      expectedRouterVpnEgressIp: this.config.expectedRouterVpnEgressIp ?? null,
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
      const [
        wireGuardTelemetry,
        tailscaleExitNode,
        expressVpnTelemetry,
        cloudflareWarpTelemetry,
        mullvadTelemetry,
      ] = await Promise.all([
        probeWireGuardTelemetry(3_000),
        probeTailscaleExitNode(3_000),
        probeExpressVpnStatus(3_000),
        probeCloudflareWarpStatus(3_000),
        probeMullvadStatus(3_000),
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
        expressVpnTelemetry,
        cloudflareWarpTelemetry,
        mullvadTelemetry,
        summary: 'VPN detection unavailable on non-Windows host (status unknown).',
      };
      return this.getStatus();
    }

    // Single read-only batch PowerShell probe gathering Up adapters + interface types + IPs,
    // Connected IP interfaces (catching RAS/PPP/IKEv2/SSTP/L2TP tunnels omitted by Get-NetAdapter),
    // IPv4 & IPv6 default/split-half routes, per-user & all-user RAS VPN connections,
    // node-daemon sockets, and kill-switch firewall rule presence.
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
      '    DriverDescription = [string]$_.DriverDescription',
      '    InterfaceIndex = $idx',
      '    InterfaceType = if ($null -ne $_.InterfaceType) { [int]$_.InterfaceType } elseif ($null -ne $_.ifType) { [int]$_.ifType } else { 0 }',
      '    HardwareInterface = [bool]$_.HardwareInterface',
      '    Virtual = if ($null -ne $_.Virtual) { [bool]$_.Virtual } else { -not [bool]$_.HardwareInterface }',
      '    Status = [string]$_.Status',
      '    Ipv4Addresses = if ($allV4.ContainsKey($idx)) { $allV4[$idx] } else { @() }',
      '    Ipv6Addresses = if ($allV6.ContainsKey($idx)) { $allV6[$idx] } else { @() }',
      '  }',
      '})',
      '$ipIfaces = @(Get-NetIPInterface -ErrorAction SilentlyContinue | Where-Object { $_.ConnectionState -eq "Connected" } | ForEach-Object {',
      '  $idx = [int]$_.InterfaceIndex',
      '  [PSCustomObject]@{',
      '    InterfaceAlias = [string]$_.InterfaceAlias',
      '    InterfaceIndex = $idx',
      '    AddressFamily = [string]$_.AddressFamily',
      '    ConnectionState = [string]$_.ConnectionState',
      '    NlMtu = [int]$_.NlMtu',
      '    Ipv4Addresses = if ($allV4.ContainsKey($idx)) { $allV4[$idx] } else { @() }',
      '    Ipv6Addresses = if ($allV6.ContainsKey($idx)) { $allV6[$idx] } else { @() }',
      '  }',
      '})',
      '$routes = @(Get-NetRoute -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -in @("0.0.0.0/0","0.0.0.0/1","128.0.0.0/1","::/0","::/1","8000::/1") } | Select-Object InterfaceIndex,RouteMetric,InterfaceMetric,NextHop,DestinationPrefix)',
      '$vpnConns = @(@(Get-VpnConnection -ErrorAction SilentlyContinue) + @(Get-VpnConnection -AllUserConnection -ErrorAction SilentlyContinue) | Select-Object Name,ConnectionStatus,TunnelType)',
      '$nodePids = @(Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)',
      '$sockets = @()',
      'if ($nodePids.Count -gt 0) {',
      '  $sockets = @(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $nodePids -contains $_.OwningProcess } | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,State,OwningProcess)',
      '}',
      `$ksRules = @(Get-NetFirewallRule -Group '${VPN_KILLSWITCH_FIREWALL_GROUP}' -ErrorAction SilentlyContinue | Select-Object Name,DisplayName,Enabled,Direction,Action)`,
      '[PSCustomObject]@{ adapters = $adapters; ipInterfaces = $ipIfaces; routes = $routes; vpnConnections = $vpnConns; nodeSockets = $sockets; killSwitchRules = $ksRules } | ConvertTo-Json -Depth 5 -Compress',
    ].join('\n');

    const [
      probeRes,
      wireGuardTelemetry,
      tailscaleExitNode,
      expressVpnTelemetry,
      cloudflareWarpTelemetry,
      mullvadTelemetry,
    ] = await Promise.all([
      runReadOnlyPowerShell(psScript, 10_000),
      probeWireGuardTelemetry(3_000),
      probeTailscaleExitNode(3_000),
      probeExpressVpnStatus(3_000),
      probeCloudflareWarpStatus(3_000),
      probeMullvadStatus(3_000),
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
        expressVpnTelemetry,
        cloudflareWarpTelemetry,
        mullvadTelemetry,
        summary: 'Unable to verify VPN tunnel state (Windows network probe failed).',
      };
      return this.getStatus();
    }

    let payload: {
      adapters?: unknown;
      ipInterfaces?: unknown;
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
        expressVpnTelemetry,
        cloudflareWarpTelemetry,
        mullvadTelemetry,
        summary: 'Unable to parse Windows network adapter telemetry.',
      };
      return this.getStatus();
    }

    const rawAdapters = normalizeArrayJson<RawNetAdapterInput>(payload.adapters);
    const rawIpInterfaces = normalizeArrayJson<RawIpInterfaceInput>(payload.ipInterfaces);
    const rawRoutes = normalizeArrayJson<RawDefaultRouteInput>(payload.routes);
    const rawVpnConns = normalizeArrayJson<RawVpnConnectionInput>(payload.vpnConnections);
    const rawSockets = normalizeArrayJson<RawNodeSocketInput>(payload.nodeSockets);
    const killSwitchParsed = parseKillSwitchFirewallRules(
      payload.killSwitchRules ? JSON.stringify(payload.killSwitchRules) : ''
    );

    const adapterClassified = classifyNetworkAdapters(
      rawAdapters,
      rawRoutes,
      rawVpnConns,
      this.config.pinnedAdapterName,
      rawIpInterfaces,
      os.networkInterfaces()
    );
    const withExpress = mergeExpressVpnClassification(
      adapterClassified,
      expressVpnTelemetry,
      this.config.pinnedAdapterName
    );
    const withWarp = mergeCloudflareWarpClassification(withExpress, cloudflareWarpTelemetry);
    let classified = mergeMullvadClassification(withWarp, mullvadTelemetry);

    // Strictly opt-in egress IP check (zero unrequested external pings when both egressIpProbeEnabled
    // and routerVpnMode are false). When routerVpnMode is enabled with expectedRouterVpnEgressIp,
    // verify against the live measured IP from THIS probe cycle (never a stale cached IP).
    let baselineEgressIp = this.status.baselineEgressIp;
    let currentEgressIp = this.status.currentEgressIp;
    let egressIpChanged = this.status.egressIpChanged;
    let freshMeasuredIp: string | null = null;
    let egressChangeAlertArgs: { baseline: string; measured: string } | null = null;
    const shouldCheckEgress =
      this.config.egressIpProbeEnabled === true ||
      opts?.checkEgressIp === true ||
      (this.config.routerVpnMode === true && Boolean(this.config.expectedRouterVpnEgressIp));
    if (shouldCheckEgress) {
      const measuredIp = await this.probeOptionalEgressIp();
      freshMeasuredIp = measuredIp;
      if (measuredIp) {
        const previousIp = currentEgressIp;
        currentEgressIp = measuredIp;
        if (!baselineEgressIp) {
          baselineEgressIp = measuredIp;
          egressIpChanged = false;
        } else {
          egressIpChanged = measuredIp !== baselineEgressIp;
          if (egressIpChanged && previousIp && previousIp !== measuredIp && this.config.egressIpAlertEnabled) {
            egressChangeAlertArgs = { baseline: baselineEgressIp, measured: measuredIp };
          }
        }
      }
    }

    const routerVpnEval = evaluateRouterVpnMatch(this.config, freshMeasuredIp);
    classified = mergeRouterVpnClassification(classified, this.config, freshMeasuredIp);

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

    const primary = classified.primaryVpnAdapter;
    let summary: string;
    if (vpnLinkState === 'split_tunnel_leak') {
      summary = `Split-tunnel leak detected: VPN adapter "${primary?.name}" is Up, but node-daemon.exe outbound sockets are bound to non-VPN IP(s): ${splitCheck.leakingLocalAddresses.join(', ')}.`;
    } else if (vpnLinkState === 'detected' && primary) {
      const lockNote =
        primary.tunnelType === 'packet_filter' && expressVpnTelemetry.networkLockActive === true
          ? ' · Network Lock on'
          : '';
      summary = `VPN tunnel detected (${primary.vendorHint || primary.name} · ${primary.name}${classified.defaultRouteUsesVpn ? ' · default route via VPN' : ' · split-tunnel route'}${lockNote}).`;
    } else if (routerVpnEval.enabled && !routerVpnEval.verified && routerVpnEval.reason) {
      summary = routerVpnEval.reason;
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
      expressVpnTelemetry,
      cloudflareWarpTelemetry,
      mullvadTelemetry,
      summary,
    };
    this.config.killSwitchPolicyInstalled = killSwitchParsed.installed;

    if (egressChangeAlertArgs) {
      this.log?.(
        'watchdog',
        'Egress IP change detected',
        `Observed egress IP changed from baseline ${egressChangeAlertArgs.baseline} to ${egressChangeAlertArgs.measured}. Verify your pinned VPN server/city did not drop or hop.`,
        'warning'
      );
      this.onEgressIpChanged?.(
        egressChangeAlertArgs.baseline,
        egressChangeAlertArgs.measured,
        this.getStatus()
      );
    }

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

      // Exclude only dedicated virtual VPN tunnel interfaces from physical-NIC IPv6/DNS leak checks
      // (preserve IPv6/DNS leak scanning on carrier NICs wrapped by kernel packet-filter or router VPNs).
      const dedicatedVpnAdapters = (this.status.activeAdapters || []).filter(
        (a) => a.tunnelType !== 'packet_filter' && a.tunnelType !== 'router_vpn'
      );
      const vpnIndices = new Set<number>(dedicatedVpnAdapters.map((a) => a.interfaceIndex));
      const vpnNames = new Set<string>(dedicatedVpnAdapters.map((a) => a.name));

      const ipv6Check = detectIpv6LeakAddresses(rawAdapters, vpnIndices, vpnNames);
      const dnsCheck = evaluateDnsLeakRisk(
        normalizeArrayJson<RawDnsClientEntry>(parsed.dns),
        normalizeArrayJson<RawDohServerEntry>(parsed.doh),
        vpnIndices,
        this.status.vpnDetected
      );
      const kernelVpnDnsIntercepted = evaluateKernelVpnDnsInterception(
        dnsCheck.dnsLeakRisk,
        this.status.activeAdapters,
        this.status.expressVpnTelemetry
      );

      const findings: string[] = [];
      if (ipv6Check.ipv6LeakRisk) {
        findings.push(
          `Global IPv6 address(es) on non-VPN NIC (${ipv6Check.ipv6GlobalNonVpnAddresses.length})`
        );
      }
      if (dnsCheck.dnsLeakRisk) {
        findings.push(
          kernelVpnDnsIntercepted
            ? 'Kernel VPN DNS active (Network Lock on) — physical NIC still lists plaintext fallback DNS without Windows DoH'
            : 'Plaintext non-VPN DNS detected without DoH'
        );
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
        kernelVpnDnsIntercepted,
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
