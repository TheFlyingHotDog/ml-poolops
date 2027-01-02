import { execFile } from 'child_process';
import crypto from 'crypto';
import dgram from 'dgram';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import QRCode from 'qrcode';
import { computeAutoFillRedistributionFlow } from '../shared/autoFillFlow.ts';
import { BLOCKS_PER_EMISSION_YEAR, getBlockRewardMl } from '../shared/blockReward.ts';
import {
  isCoreV151OrNewer,
  isCoreV152OrNewer,
  isCoreV153OrNewer,
  MINTLAYER_CORE_V150_VERSION,
  MINTLAYER_CORE_V151_VERSION,
  MINTLAYER_CORE_V152_VERSION,
  readPoolOpsPackageVersion,
  RECOMMENDED_CORE_VERSION,
  SUPPORTED_CORE_RANGE_LABEL,
} from './mintlayerRpc.ts';
import {
  computeEffectivePoolBalanceMl,
  computeEffectiveYieldEfficiencyRatio,
  computePoolSaturationPercent,
  type OrchestratorEngine,
} from './orchestratorEngine.ts';
import { atomsToMlNumberFloor, mlToAtomsFloor } from './orchestratorMath.ts';
import {
  POOLOPS_SSE_EVENT_TYPES,
  type AuditLogEntry,
  type HostNetworkProfile,
  type OperatingMode,
  type OrchestratorState,
  type PoolOpsSseEventType,
  type StakingPool,
} from '../shared/types.ts';
import { buildSanitizedChildEnv, writeJsonAtomically } from './userDataStore.ts';
import {
  dpapiProtectUtf8,
  dpapiProtectUtf8Async,
  dpapiUnprotectUtf8Async,
  dpapiUnprotectUtf8WithMeta,
  dpapiUnprotectUtf8WithMetaAsync,
  resolveWindowsPowerShellPath,
  sha256Hex,
} from './dpapi.ts';
import { WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET } from './stakingSafeguards.ts';

/**
 * Mintlayer AIO <-> ML-PoolOps Interoperability Server (`v1`)
 *
 * Implements the versioned `/api/poolops/v1/*` contract defined in `POOLOPS_INTEROP.md`:
 *  - `POST /api/poolops/v1/pair/exchange` (1-time 6-digit pairing code -> scoped Bearer token)
 *  - `GET  /api/poolops/v1/health`
 *  - `GET  /api/poolops/v1/pools`
 *  - `GET  /api/poolops/v1/events/stream` (SSE with `Last-Event-ID`, `since_id`, `types`)
 *  - `GET  /api/poolops/v1/watchlist`
 *  - `POST /api/poolops/v1/watchlist/import` (403 read-only lock)
 *  - `POST /api/poolops/v1/cold-decommission/broadcast`
 *
 * Features zero-restart live Mobile Companion Listener on a dedicated port (serving ONLY
 * `/api/poolops/v1/*` — never exposing the desktop HUD or vault over LAN/mesh),
 * UDP Wi-Fi Auto-Discovery (port 41235), and QR code rendering.
 */

export const LAN_DISCOVERY_UDP_PORT = 41235;
export const LAN_DISCOVERY_PROBE_MAGIC = 'ML_POOLOPS_DISCOVER_V1';
export const FALLBACK_NETWORK_STAKE_ML = 200_000_000;
const SUSTAINED_UNKNOWN_STAKING_GRACE_MS = 65_000;

function isHealthyExternalIndexerFailoverAudit(log: AuditLogEntry): boolean {
  const summary = (log.summary || '').toLowerCase();
  const detail = (log.detail || '').toLowerCase();
  return (
    summary.includes('indexer api failover activated') &&
    summary.includes('local shared node-daemon rpc') &&
    !summary.includes('offline') &&
    !detail.includes('did not respond')
  );
}

/**
 * Dynamically computes a Mintlayer staking pool's effective net delegator APY (%)
 * from the live era block subsidy (`blockReward.ts`), pool `cost_per_block_ml`,
 * `margin_ratio_per_thousand`, oversaturation dilution, and live network stake.
 * Deducts `cost_per_block_ml` BEFORE applying pool margin and returns 0 whenever
 * the pool is decommissioned or `cost_per_block_ml >= blockSubsidyMl`.
 */
export function computePoolEffectiveApyPercent(params: {
  blockSubsidyMl: number;
  costPerBlockMl: number;
  marginRatioPct: number;
  yieldDilutionPct?: number;
  liveNetworkStakeMl?: number | null;
  isDecommissioned?: boolean;
}): number {
  if (params.isDecommissioned) return 0;
  const subsidy = Number.isFinite(params.blockSubsidyMl) ? params.blockSubsidyMl : 0;
  if (subsidy <= 0) return 0;

  const cost = Math.max(0, Number.isFinite(params.costPerBlockMl) ? params.costPerBlockMl : 0);
  if (cost >= subsidy) return 0;

  const clampedMarginPct = Math.max(
    0,
    Math.min(100, Number.isFinite(params.marginRatioPct) ? params.marginRatioPct : 0)
  );
  const marginPerThousand = Math.round(clampedMarginPct * 10);
  const netBlockShare = ((subsidy - cost) / subsidy) * (1 - marginPerThousand / 1000);
  if (netBlockShare <= 0) return 0;

  const effectiveNetworkStakeMl =
    typeof params.liveNetworkStakeMl === 'number' &&
    Number.isFinite(params.liveNetworkStakeMl) &&
    params.liveNetworkStakeMl > 0
      ? params.liveNetworkStakeMl
      : FALLBACK_NETWORK_STAKE_ML;

  const grossNetworkApyPct =
    ((subsidy * BLOCKS_PER_EMISSION_YEAR) / effectiveNetworkStakeMl) * 100;
  const dilutionPct = Math.max(
    0,
    Math.min(100, Number.isFinite(params.yieldDilutionPct ?? 0) ? (params.yieldDilutionPct ?? 0) : 0)
  );
  const dilutionFactor = 1 - dilutionPct / 100;
  const effectiveApy = grossNetworkApyPct * netBlockShare * dilutionFactor;
  return Number(Math.max(0, Math.min(100, effectiveApy)).toFixed(2));
}

export interface PoolOpsWatchlistEntryV1 {
  identifier: string;
  kind: 'STAKING_POOL' | 'WALLET_ADDRESS' | 'DELEGATION';
  nickname: string;
  category: string;
  notes: string;
  alerts_enabled: boolean;
  min_alert_amount_ml: number;
}

export interface PoolOpsWatchlistBundleV1 {
  schema_version: 1;
  exported_at_ms: number;
  source: string;
  network: string;
  entries: PoolOpsWatchlistEntryV1[];
  watchdog_thresholds?: {
    margin_delta_percent: number;
    cost_per_block_delta_ml: number;
    delegation_surge_ml: number;
    saturation_warn_percent: number;
    tip_lag_warn_seconds: number;
  };
}

export interface PoolOpsSseEventV1 {
  schema_version: 1;
  event_id: string;
  event_type: PoolOpsSseEventType;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';
  timestamp_ms: number;
  pool_id: string;
  wallet_address: string;
  delegation_id: string;
  tx_hash: string;
  direction: string;
  amount_ml: number;
  previous_value: number | null;
  new_value: number | null;
  title: string;
  message: string;
}

export type CompanionTokenScope = 'read:telemetry';

export interface PersistedHashedCompanionDeviceToken {
  id: string;
  tokenHashSha256: string;
  maskedToken: string;
  scope: CompanionTokenScope;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface PersistedCompanionConfig {
  schemaVersion: 1;
  nodeId: string;
  label: string;
  token: string | null;
  dpapiProtectedTokenBase64?: string | null;
  hashedTokens: PersistedHashedCompanionDeviceToken[];
  createdAt: string;
  revokedAt: string | null;
  allowMobileLanAccess: boolean;
  customTunnelUrl?: string | null;
  customWatchlist: PoolOpsWatchlistEntryV1[];
}

interface CompanionTlsIdentity {
  certPem: string;
  privateKeyPem: string;
  fingerprintSha256: string;
  notAfterMs: number;
}

interface PersistedCompanionTlsFile {
  schemaVersion: 1;
  certPem: string;
  dpapiProtectedKeyBase64: string | null;
  privateKeyPem: string | null;
  fingerprintSha256: string;
  createdAt: string;
  notAfter: string;
}

export interface DetectedCompanionUrl {
  label: string;
  url: string;
  kind: 'tunnel' | 'tailscale' | 'lan' | 'localhost';
}

interface RateBucket {
  count: number;
  resetAtMs: number;
}

interface ActivePairCode {
  code: string;
  bootstrapToken: string;
  expiresAtMs: number;
  createdAtMs: number;
}

export function buildPairingUri(params: {
  scheme: 'mintlayeraio' | 'mlsurveillance';
  baseUrl: string;
  token: string;
  nodeId: string;
  label: string;
  certFingerprintSha256?: string;
}): string {
  const qs = new URLSearchParams();
  qs.set('v', '1');
  qs.set('base_url', params.baseUrl.trim().replace(/\/+$/, ''));
  qs.set('token', params.token.trim());
  qs.set('node_id', params.nodeId.trim());
  if (params.label.trim()) {
    qs.set('label', params.label.trim());
  }
  if (params.certFingerprintSha256?.trim()) {
    qs.set('fp', params.certFingerprintSha256.trim());
  }
  return `${params.scheme}://pair-poolops?${qs.toString()}`;
}

export function buildColdDecommissionDeepLink(params: {
  scheme: 'mintlayeraio' | 'mlsurveillance';
  poolId: string;
  outputAddress: string;
  unsignedHex: string;
  callbackUrl?: string;
  broadcastNonce?: string;
}): string {
  const qs = new URLSearchParams();
  qs.set('v', '1');
  qs.set('pool_id', params.poolId.trim());
  qs.set('output_address', params.outputAddress.trim());
  qs.set('unsigned_hex', params.unsignedHex.trim());
  if (params.callbackUrl?.trim()) {
    qs.set('callback_url', params.callbackUrl.trim());
  }
  if (params.broadcastNonce?.trim()) {
    qs.set('nonce', params.broadcastNonce.trim());
  }
  return `${params.scheme}://sign-cold-decommission?${qs.toString()}`;
}

export async function renderQrDataUrlSafe(text: string): Promise<string | null> {
  if (!text || text.length > 2900) return null;
  try {
    return await QRCode.toDataURL(text, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 224,
      color: {
        dark: '#050b17',
        light: '#ffffff',
      },
    });
  } catch {
    return null;
  }
}

async function detectActiveWindowsNetworkProfile(): Promise<HostNetworkProfile> {
  if (process.platform !== 'win32') return 'Unknown';
  return new Promise((resolve) => {
    try {
      // H21: Inspect active physical adapters (excluding WSL/Hyper-V/Docker/VPN virtual adapters)
      // and fail closed to 'Public' if ANY active physical adapter is on the Public profile.
      const psScript = [
        '$ProgressPreference = "SilentlyContinue"',
        '$ErrorActionPreference = "SilentlyContinue"',
        WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
        '$activeCat',
      ].join('\n');
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      execFile(
        resolveWindowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', timeout: 5000, windowsHide: true, env: buildSanitizedChildEnv() },
        (err, stdout) => {
          if (err || !stdout) {
            resolve('Unknown');
            return;
          }
          const cat = stdout.trim().toLowerCase();
          if (cat === 'public' || cat === '0') resolve('Public');
          else if (cat === 'private' || cat === '1') resolve('Private');
          else if (cat === 'domainauthenticated' || cat === 'domain' || cat === '2') {
            resolve('DomainAuthenticated');
          } else {
            resolve('Unknown');
          }
        }
      );
    } catch {
      resolve('Unknown');
    }
  });
}

function collectLocalCompanionSanEntries(tailscaleMagicDns: string | null = null): {
  dnsNames: string[];
  ipv4Addrs: string[];
  ipv6Addrs: string[];
} {
  const dnsSet = new Set<string>(['localhost']);
  const ipv4Set = new Set<string>(['127.0.0.1']);
  const ipv6Set = new Set<string>(['::1']);

  const cleanTs = (tailscaleMagicDns || '').trim().toLowerCase().replace(/\.+$/, '');
  if (cleanTs && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/.test(cleanTs)) {
    dnsSet.add(cleanTs);
  }

  const nets = os.networkInterfaces();
  for (const addrs of Object.values(nets)) {
    if (!addrs) continue;
    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (isPrivateOrTailscaleIpv4(info.address)) {
        ipv4Set.add(info.address);
      }
    }
  }

  return {
    dnsNames: Array.from(dnsSet),
    ipv4Addrs: Array.from(ipv4Set),
    ipv6Addrs: Array.from(ipv6Set),
  };
}

function derEncodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derEncodeLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derWrap(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derWrap(0x31, Buffer.concat(items));
}

function derExplicit(tagNum: number, content: Buffer): Buffer {
  return derWrap(0xa0 | tagNum, content);
}

function derInteger(raw: Buffer): Buffer {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) start += 1;
  const trimmed = raw.subarray(start);
  const needsZeroPad = trimmed.length === 0 || (trimmed[0] & 0x80) !== 0;
  return derWrap(0x02, needsZeroPad ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed);
}

function derBitString(raw: Buffer, unusedBits = 0): Buffer {
  return derWrap(0x03, Buffer.concat([Buffer.from([unusedBits]), raw]));
}

function derOctetString(raw: Buffer): Buffer {
  return derWrap(0x04, raw);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  const out: number[] = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j += 1) {
      enc[j] |= 0x80;
    }
    out.push(...enc);
  }
  return derWrap(0x06, Buffer.from(out));
}

function derUtf8String(value: string): Buffer {
  return derWrap(0x0c, Buffer.from(value, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derWrap(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derExtension(oid: string, critical: boolean, valueDer: Buffer): Buffer {
  const parts = [derOid(oid)];
  if (critical) {
    parts.push(derWrap(0x01, Buffer.from([0xff])));
  }
  parts.push(derOctetString(valueDer));
  return derSequence(...parts);
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [b64];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export function computeCertLeafFingerprintSha256(certPem: string): string {
  const x509 = new crypto.X509Certificate(certPem);
  const hex = crypto.createHash('sha256').update(x509.raw).digest('hex');
  return `sha256:${hex}`;
}

export function generateSelfSignedCompanionTlsIdentity(
  nodeId: string,
  tailscaleMagicDns: string | null = null
): CompanionTlsIdentity {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2) — per RFC 5758 Sec 3.2 parameters MUST be omitted
  const sigAlg = derSequence(derOid('1.2.840.10045.4.3.2'));

  const safeCn = sanitizeNodeId(nodeId).slice(0, 48);
  const rdnName = derSequence(
    derSet(derSequence(derOid('2.5.4.10'), derUtf8String('ML-PoolOps'))),
    derSet(derSequence(derOid('2.5.4.3'), derUtf8String(safeCn)))
  );

  const nowMs = Date.now();
  const notBefore = new Date(nowMs - 5 * 60 * 1000);
  const notAfter = new Date(nowMs + 365 * 24 * 60 * 60 * 1000);
  const validity = derSequence(derUtcTime(notBefore), derUtcTime(notAfter));

  const sans = collectLocalCompanionSanEntries(tailscaleMagicDns);
  const sanGeneralNames: Buffer[] = [];
  for (const dns of sans.dnsNames) {
    sanGeneralNames.push(derWrap(0x82, Buffer.from(dns, 'ascii')));
  }
  for (const ip of sans.ipv4Addrs) {
    const octets = ip.split('.').map((n) => Number.parseInt(n, 10));
    if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
      sanGeneralNames.push(derWrap(0x87, Buffer.from(octets)));
    }
  }
  for (const ip6 of sans.ipv6Addrs) {
    if (ip6 === '::1') {
      const buf = Buffer.alloc(16, 0);
      buf[15] = 1;
      sanGeneralNames.push(derWrap(0x87, buf));
    }
  }

  const extensions = derSequence(
    // BasicConstraints (critical, cA=FALSE)
    derExtension('2.5.29.19', true, derSequence()),
    // KeyUsage (critical, digitalSignature = bit 0 -> 0x80 with 7 unused bits)
    derExtension('2.5.29.15', true, derBitString(Buffer.from([0x80]), 7)),
    // ExtendedKeyUsage (id-kp-serverAuth)
    derExtension('2.5.29.37', false, derSequence(derOid('1.3.6.1.5.5.7.3.1'))),
    // SubjectAltName
    derExtension('2.5.29.17', false, derSequence(...sanGeneralNames))
  );

  const tbsCertificate = derSequence(
    derExplicit(0, derInteger(Buffer.from([2]))), // X.509 v3
    derInteger(serial),
    sigAlg,
    rdnName,
    validity,
    rdnName,
    spkiDer,
    derExplicit(3, extensions)
  );

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certDer = derSequence(tbsCertificate, sigAlg, derBitString(signature));
  const certPem = derToPem('CERTIFICATE', certDer);
  const fingerprintSha256 = computeCertLeafFingerprintSha256(certPem);

  return {
    certPem,
    privateKeyPem,
    fingerprintSha256,
    notAfterMs: notAfter.getTime(),
  };
}

function isPrivateOrTailscaleIpv4(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '').trim();
  const parts = clean.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return false;
  const [a, b, c, d] = parts.map(Number);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  const isRfc1918 = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  const isTailscaleCgnat = a === 100 && b >= 64 && b <= 127;
  const isLoopback = a === 127;
  return isRfc1918 || isTailscaleCgnat || isLoopback;
}

/**
 * Strictly validates client `socket.remoteAddress` on the Companion HTTPS listener.
 * Allows ONLY loopback (`127.0.0.0/8`, `::1`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`),
 * Tailscale CGNAT (`100.64/10`), IPv6 ULA (`fc00::/7`), and IPv6 link-local (`fe80::/10`),
 * handling IPv4-mapped `::ffff:` cleanly and rejecting all public internet IPs.
 */
export function isAllowedCompanionRemoteAddress(remoteAddress: string | undefined): boolean {
  const raw = String(remoteAddress || '').trim().toLowerCase().split('%')[0] || '';
  if (!raw) return false;

  if (raw.startsWith('::ffff:')) {
    return isPrivateOrTailscaleIpv4(raw.slice(7));
  }
  if (net.isIPv4(raw)) {
    return isPrivateOrTailscaleIpv4(raw);
  }
  if (net.isIPv6(raw)) {
    if (raw === '::1') return true;
    const firstSeg = raw.split(':')[0] || '';
    if (!firstSeg) return false;
    const firstGroup = Number.parseInt(firstSeg, 16);
    if (!Number.isFinite(firstGroup)) return false;
    if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false;
  }
  return false;
}

const EXCLUDED_COMPANION_ADAPTER_PATTERNS: RegExp[] = [
  /\bvethernet\b/i,
  /\bhyper-v\b/i,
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
  /\bwireguard\b/i,
  /\bwintun\b/i,
  /\bopenvpn\b/i,
  /\bnordlynx\b/i,
  /\bnordvpn\b/i,
  /\bmullvad\b/i,
  /\bproton(?:\s*vpn)?\b/i,
  /\bexpressvpn\b/i,
  /\blightway\b/i,
  /\bsurfshark\b/i,
  /\bivpn\b/i,
  /\bwindscribe\b/i,
  /\btap-win(?:dows|32)?\b|\btap\s+adapter\b/i,
  /\banyconnect\b/i,
  /\bglobalprotect\b|\bpangp\b/i,
  /\bfortinet\b|\bfortissl\b/i,
  /\bwan miniport\b/i,
];

export function isExcludedCompanionAdapter(ifaceName: string): boolean {
  const clean = String(ifaceName || '').trim();
  if (!clean) return false;
  return EXCLUDED_COMPANION_ADAPTER_PATTERNS.some((rx) => rx.test(clean));
}

function ipv4ToUint32(ip: string): number | null {
  const clean = ip.replace(/^::ffff:/i, '').trim();
  const parts = clean.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return (((nums[0] << 24) >>> 0) + ((nums[1] << 16) >>> 0) + ((nums[2] << 8) >>> 0) + nums[3]) >>> 0;
}

export interface LocalPhysicalLanSubnet {
  interfaceName: string;
  address: string;
  netmask: string;
  networkInt: number;
  maskInt: number;
}

/**
 * Collects IPv4 subnets belonging strictly to the host's own physical LAN adapters
 * (excluding Hyper-V, WSL, Docker, VMware, VirtualBox, Tailscale, and VPN tunnels).
 */
export function collectPhysicalLanSubnets(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): LocalPhysicalLanSubnet[] {
  const subnets: LocalPhysicalLanSubnet[] = [];
  for (const [ifaceName, addrs] of Object.entries(interfaces || {})) {
    if (!addrs) continue;
    if (isExcludedCompanionAdapter(ifaceName)) continue;
    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const addrInt = ipv4ToUint32(info.address);
      const maskInt = ipv4ToUint32(info.netmask);
      if (addrInt === null || maskInt === null || maskInt === 0) continue;
      const [a, b] = info.address.split('.').map(Number);
      const isRfc1918 = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
      if (!isRfc1918) continue;
      subnets.push({
        interfaceName: ifaceName,
        address: info.address,
        netmask: info.netmask,
        networkInt: (addrInt & maskInt) >>> 0,
        maskInt,
      });
    }
  }
  return subnets;
}

/**
 * Restricts unauthenticated UDP 41235 discovery responses strictly to loopback (`127.0.0.0/8`)
 * and peers inside the host's own physical LAN interface subnets (never commercial VPN shared ranges).
 */
export function isAllowedUdpDiscoverySource(
  remoteIp: string,
  localSubnets: LocalPhysicalLanSubnet[] = collectPhysicalLanSubnets()
): boolean {
  const clean = String(remoteIp || '').replace(/^::ffff:/i, '').trim();
  const ipInt = ipv4ToUint32(clean);
  if (ipInt === null) return false;
  // Always permit loopback (127.0.0.0/8) for local diagnostics & test harness
  if ((ipInt >>> 24) === 127) return true;
  for (const sub of localSubnets) {
    if (((ipInt & sub.maskInt) >>> 0) === sub.networkInt) {
      return true;
    }
  }
  return false;
}

/**
 * Hashes the host's node_id for unauthenticated UDP discovery replies so raw Windows
 * `os.hostname()` is never broadcast in plaintext across LAN interfaces.
 */
export function computeUdpDiscoveryNodeId(nodeId: string): string {
  return `ml-node-${sha256Hex(String(nodeId || 'ml-poolops')).slice(0, 12)}`;
}

function sanitizeNodeId(raw: unknown): string {
  if (typeof raw !== 'string') return defaultNodeId();
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return cleaned || defaultNodeId();
}

export const ALLOWED_SSE_EVENT_TYPES = new Set<PoolOpsSseEventType>(POOLOPS_SSE_EVENT_TYPES);

const SAFE_SSE_EVENT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function sanitizeSseEventId(raw: unknown): string {
  const clean = String(raw ?? '').trim();
  return SAFE_SSE_EVENT_ID_RE.test(clean) ? clean : '';
}

export function sanitizeCompanionErrorMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '[redacted-path]')
    .replace(/\/(?:Users|home|var|etc|tmp|opt|mnt)\/[^\s"'<>|]+/gi, '[redacted-path]')
    .replace(/\bmlpo_(?:live|pair)_[0-9a-f]+\b/gi, '[redacted-token]')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 220);
}

export function detectCompanionBaseUrls(
  companionPort: number,
  optionalMeshDns: string | null = null,
  useHttpsForLocalhost = false,
  opts?: {
    interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
    customTunnelUrl?: string | null;
  }
): DetectedCompanionUrl[] {
  const results: DetectedCompanionUrl[] = [];
  const seen = new Set<string>();

  if (opts?.customTunnelUrl) {
    const normalizedTunnel = normalizeCustomTunnelUrl(opts.customTunnelUrl);
    if (normalizedTunnel.ok && !seen.has(normalizedTunnel.normalizedUrl)) {
      seen.add(normalizedTunnel.normalizedUrl);
      results.push({
        label: `HTTPS Tunnel (${normalizedTunnel.host})`,
        url: normalizedTunnel.normalizedUrl,
        kind: 'tunnel',
      });
    }
  }

  if (optionalMeshDns) {
    const directPortUrl = `https://${optionalMeshDns}:${companionPort}`;
    if (!seen.has(directPortUrl)) {
      seen.add(directPortUrl);
      results.push({
        label: `Mesh TLS (${optionalMeshDns}:${companionPort})`,
        url: directPortUrl,
        kind: 'tailscale',
      });
    }
  }

  const nets = opts?.interfaces ?? os.networkInterfaces();
  for (const [ifaceName, addrs] of Object.entries(nets || {})) {
    if (!addrs) continue;
    const isExcludedVirtual = isExcludedCompanionAdapter(ifaceName);

    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      const parts = ip.split('.').map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) continue;
      const [a, b] = parts;
      let kind: 'tailscale' | 'lan' | null = null;
      if (a === 100 && b >= 64 && b <= 127) {
        // Discover CGNAT 100.64.0.0/10 mesh IPs directly from os.networkInterfaces() (no VPN CLI probing)
        kind = 'tailscale';
      } else if (
        !isExcludedVirtual &&
        (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31))
      ) {
        kind = 'lan';
      }
      if (!kind) continue;
      const url = `https://${ip}:${companionPort}`;
      if (seen.has(url)) continue;
      seen.add(url);
      results.push({
        label:
          kind === 'tailscale'
            ? `Mesh / CGNAT HTTPS (${ip}:${companionPort})`
            : `Home Wi-Fi HTTPS / ${ifaceName} (${ip})`,
        url,
        kind,
      });
    }
  }

  results.sort((x, y) => {
    const rank = (u: DetectedCompanionUrl) => {
      if (u.kind === 'tunnel') return 0;
      if (u.kind === 'tailscale') {
        const isNumericIp = /^https:\/\/\d+\./.test(u.url);
        return isNumericIp ? 2 : 1;
      }
      if (u.kind === 'lan') return 3;
      return 4;
    };
    return rank(x) - rank(y);
  });

  const localScheme = useHttpsForLocalhost ? 'https' : 'http';
  results.push({
    label: `Localhost (127.0.0.1:${companionPort})`,
    url: `${localScheme}://127.0.0.1:${companionPort}`,
    kind: 'localhost',
  });
  return results;
}

// H24: Exclude all Mintlayer Core daemon ports (3030 node RPC, 3031 P2P listen, 3034 wallet RPC)
export const COMPANION_RESERVED_DAEMON_PORTS = new Set<number>([3030, 3031, 3034]);

/**
 * Generates fallback Companion listener port candidates while strictly avoiding
 * Mintlayer Core daemon ports (3030 node RPC, 3031 P2P listen, 3034 wallet RPC).
 * Default preferred port 3001 scans strictly 3001..3029.
 */
export function getCompanionPortCandidates(preferred: number): number[] {
  const candidates: number[] = [];
  const maxSpan = 29;
  for (let offset = 0; offset < maxSpan; offset += 1) {
    const port = preferred + offset;
    if (port > 65535) break;
    if (COMPANION_RESERVED_DAEMON_PORTS.has(port)) continue;
    candidates.push(port);
  }
  return candidates;
}

function probePortAvailableOnAllInterfaces(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '0.0.0.0');
  });
}

async function findFreeCompanionPort(preferred: number): Promise<number | null> {
  const candidates = getCompanionPortCandidates(preferred);
  for (const p of candidates) {
    if (await probePortAvailableOnAllInterfaces(p)) return p;
  }
  // H24: Fail explicitly instead of colliding with a busy/reserved port on exhaustion
  return null;
}

function generateCompanionToken(): string {
  return `mlpo_live_${crypto.randomBytes(24).toString('hex')}`;
}

function generateBootstrapPairingToken(): string {
  return `mlpo_pair_${crypto.randomBytes(24).toString('hex')}`;
}

function generateSixDigitPairCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function defaultNodeId(): string {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return host ? `ml-poolops-${host.slice(0, 24)}` : 'ml-poolops-desktop-01';
}

function maskTokenFingerprint(tokenHashSha256: string): string {
  const clean = tokenHashSha256.trim().toLowerCase();
  if (clean.length < 12) return '••••••••';
  return `sha256:${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const MAX_SSE_CLIENTS = 16;
const MAX_SSE_BUFFER_BYTES = 512 * 1024;
const MAX_CUSTOM_WATCHLIST_ENTRIES = 500;
const MAX_RATE_LIMIT_BUCKETS = 512;
const MAX_PAIR_CODE_GLOBAL_FAILURES = 5;
const MAX_PAIRED_DEVICE_TOKENS = 16;
const MAX_SIGNED_TX_HEX_LEN = 200_000;
const NETWORK_STAKE_FALLBACK_ML = FALLBACK_NETWORK_STAKE_ML;
const TAILSCALE_DNS_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/;
const CUSTOM_TUNNEL_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CUSTOM_TUNNEL_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const RESERVED_LOCAL_TUNNEL_SUFFIXES = [
  '.localhost',
  '.local',
  '.lan',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.arpa',
  '.invalid',
  '.onion',
];
const INVISIBLE_UNICODE_FORMAT_RE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\p{Cf}/u;
const REVERSE_PROXY_HEADER_NAMES = new Set([
  'cf-ray',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
]);
const CLEARTEXT_FORWARDED_PROTO_RE = /(?:^|[;,\s])proto\s*=\s*"?http"?(?=$|[;,\s])/i;

function splitAndValidateHostAuthority(
  rawAuthority: string
): { ok: true; rawHostOnly: string; rawPort: string | null } | { ok: false } {
  const raw = rawAuthority.trim();
  if (!raw || /[/?#@\\\s\x00-\x1f\x7f]/.test(raw) || INVISIBLE_UNICODE_FORMAT_RE.test(raw)) {
    return { ok: false };
  }
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return { ok: false };
    const rawHostOnly = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (!rest) {
      return { ok: true, rawHostOnly, rawPort: null };
    }
    if (!rest.startsWith(':')) return { ok: false };
    const rawPort = rest.slice(1);
    if (!/^[1-9]\d{0,4}$/.test(rawPort)) return { ok: false };
    const portNum = Number.parseInt(rawPort, 10);
    if (portNum < 1 || portNum > 65535) return { ok: false };
    return { ok: true, rawHostOnly, rawPort };
  }
  if (raw.includes('[') || raw.includes(']')) {
    return { ok: false };
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx === -1) {
    return { ok: true, rawHostOnly: raw, rawPort: null };
  }
  const rawHostOnly = raw.slice(0, colonIdx);
  const rawPort = raw.slice(colonIdx + 1);
  if (!rawHostOnly || !rawPort || rawPort.includes(':') || !/^[1-9]\d{0,4}$/.test(rawPort)) {
    return { ok: false };
  }
  const portNum = Number.parseInt(rawPort, 10);
  if (portNum < 1 || portNum > 65535) return { ok: false };
  return { ok: true, rawHostOnly, rawPort };
}

function isLoopbackHostHeader(rawHostHeader: string | undefined): boolean {
  const host = String(rawHostHeader || '').trim();
  if (!host) return false;
  if (LOOPBACK_HOST_HEADER_RE.test(host)) return true;
  if (/[/?#@\\\s]/.test(host)) return false;
  try {
    const parsed = new URL(`https://${host}`);
    const hostname = parsed.hostname.toLowerCase();
    return (
      hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '[::1]' ||
      (net.isIPv4(hostname) && hostname.startsWith('127.'))
    );
  } catch {
    return false;
  }
}

function readNormalizedHeaderValue(
  headers: Record<string, unknown> | undefined,
  targetLower: string
): string {
  if (!headers || typeof headers !== 'object') return '';
  const values: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== targetLower) continue;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed) values.push(trimmed);
    } else if (Array.isArray(v)) {
      const joined = v
        .map((item) => String(item ?? '').trim())
        .filter(Boolean)
        .join(', ');
      if (joined) values.push(joined);
    }
  }
  return values.join(', ');
}

/**
 * Returns true if the request carries any reverse-proxy forwarding header
 * (`CF-Ray`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, or `Forwarded`).
 */
export function hasReverseProxyForwardingHeaders(
  headers: Record<string, unknown> | undefined
): boolean {
  if (!headers || typeof headers !== 'object') return false;
  for (const [k, v] of Object.entries(headers)) {
    if (!REVERSE_PROXY_HEADER_NAMES.has(k.toLowerCase())) continue;
    if (typeof v === 'string' && v.trim().length > 0) return true;
    if (Array.isArray(v) && v.some((item) => String(item ?? '').trim().length > 0)) return true;
  }
  return false;
}

/**
 * Returns true when a reverse proxy explicitly signals cleartext `http` transport via
 * `X-Forwarded-Proto: http` or RFC 7239 `Forwarded: ...;proto=http`.
 */
export function hasExplicitCleartextForwardedProto(
  headers: Record<string, unknown> | undefined
): boolean {
  const xfp = readNormalizedHeaderValue(headers, 'x-forwarded-proto');
  if (xfp) {
    const tokens = xfp
      .split(',')
      .map((part) => part.trim().replace(/^"+|"+$/g, '').trim().toLowerCase())
      .filter(Boolean);
    if (tokens.some((tok) => tok === 'http')) {
      return true;
    }
  }
  const forwarded = readNormalizedHeaderValue(headers, 'forwarded');
  if (forwarded && CLEARTEXT_FORWARDED_PROTO_RE.test(forwarded)) {
    return true;
  }
  return false;
}

/**
 * Validates reverse-proxy forwarding headers on `/api/poolops/v1/*` routes:
 * - Rejects loopback-Host requests carrying forwarding headers when no Custom HTTPS Tunnel URL is configured.
 * - Rejects explicit cleartext `X-Forwarded-Proto: http` or `Forwarded: ...proto=http`.
 * Note: Tailscale Serve sends `Host: <node>.ts.net` (non-loopback) with `https` and remains unaffected.
 */
export function validateCompanionReverseProxyHeaders(
  rawHostHeader: string | undefined,
  headers: Record<string, unknown> | undefined,
  customTunnelUrl: string | null | undefined
): { ok: true } | { ok: false; error: string } {
  const isLoopbackHost = isLoopbackHostHeader(rawHostHeader);
  if (isLoopbackHost && hasReverseProxyForwardingHeaders(headers) && !customTunnelUrl) {
    return {
      ok: false,
      error:
        'Reverse-proxied companion requests are disabled because no Custom HTTPS Tunnel URL is configured.',
    };
  }
  if (hasExplicitCleartextForwardedProto(headers)) {
    return {
      ok: false,
      error:
        'Cleartext reverse-proxied companion requests (http) are forbidden; HTTPS is required.',
    };
  }
  return { ok: true };
}
const BROADCAST_NONCE_RE = /^[0-9a-fA-F]{32,128}$/;
const COLD_DECOMM_BROADCAST_WINDOW_MS = 5 * 60 * 1000;
const COLD_DECOMM_BROADCAST_MAX_PER_WINDOW = 5;

export type NormalizedCustomTunnelResult =
  | { ok: true; normalizedUrl: string; hostname: string; host: string }
  | { ok: false; error: string };

/**
 * Validates and canonicalizes an opt-in remote HTTPS tunnel / reverse-proxy origin
 * (e.g. Cloudflare Tunnel, Caddy, Nginx, Tailscale Serve).
 * Strictly requires `https://` + public multi-label DNS FQDN with zero path, query,
 * fragment, userinfo, backslashes, or IP literals.
 */
export function normalizeCustomTunnelUrl(raw: unknown): NormalizedCustomTunnelResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Tunnel URL must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Tunnel URL cannot be empty.' };
  }
  if (trimmed.length > 268) {
    return { ok: false, error: 'Tunnel URL is too long (maximum 268 characters).' };
  }
  if (/[\s\x00-\x1f\x7f\\]/.test(trimmed)) {
    return {
      ok: false,
      error: 'Tunnel URL must not contain spaces, control characters, or backslashes.',
    };
  }
  if (INVISIBLE_UNICODE_FORMAT_RE.test(trimmed)) {
    return {
      ok: false,
      error: 'Tunnel URL must not contain invisible Unicode format characters.',
    };
  }
  if (!/^https:\/\//i.test(trimmed)) {
    return {
      ok: false,
      error: 'Tunnel URL must start with https:// (cleartext http:// is strictly blocked).',
    };
  }
  if (trimmed.includes('@') || trimmed.includes('?') || trimmed.includes('#')) {
    return {
      ok: false,
      error: 'Tunnel URL must be an origin only (no credentials, query parameters, or fragments).',
    };
  }
  const withoutTrailingSlashes = trimmed.replace(/\/+$/, '');
  const rawAuthority = withoutTrailingSlashes.slice('https://'.length);
  if (!rawAuthority || rawAuthority.includes('/')) {
    return {
      ok: false,
      error: 'Tunnel URL must be an origin only (e.g. https://poolops.yourdomain.com) with no path.',
    };
  }
  if (rawAuthority.includes('[') || rawAuthority.includes(']')) {
    return {
      ok: false,
      error: 'Custom HTTPS Tunnel URL must use a CA-signed DNS hostname, not an IPv6 literal.',
    };
  }
  const colonIdx = rawAuthority.indexOf(':');
  if (colonIdx !== -1) {
    const rawPort = rawAuthority.slice(colonIdx + 1);
    if (!rawPort || rawPort.includes(':') || !/^[1-9]\d{0,4}$/.test(rawPort)) {
      return {
        ok: false,
        error:
          'Tunnel URL port must be a valid port number (1–65535) without leading zeros or a trailing empty colon.',
      };
    }
    const rawPortNum = Number.parseInt(rawPort, 10);
    if (rawPortNum < 1 || rawPortNum > 65535) {
      return { ok: false, error: 'Tunnel URL port must be between 1 and 65535.' };
    }
  }
  const rawHostOnly = colonIdx !== -1 ? rawAuthority.slice(0, colonIdx) : rawAuthority;
  if (rawHostOnly.startsWith('.') || rawHostOnly.endsWith('.') || rawHostOnly.includes('..')) {
    return {
      ok: false,
      error: 'Tunnel URL hostname must not start/end with a dot or contain empty labels.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(withoutTrailingSlashes);
  } catch {
    return { ok: false, error: 'Invalid HTTPS Tunnel URL syntax.' };
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return {
      ok: false,
      error: 'Tunnel URL must be a plain https:// origin with no path, credentials, query, or fragment.',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname.length > 253 ||
    hostname.includes(':') ||
    net.isIPv4(hostname) ||
    net.isIPv6(hostname)
  ) {
    return {
      ok: false,
      error: 'Custom HTTPS Tunnel URL must be a public DNS hostname (not an IP address).',
    };
  }
  if (
    hostname === 'localhost' ||
    RESERVED_LOCAL_TUNNEL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return {
      ok: false,
      error:
        'Localhost, .onion, and private suffixes (.local, .lan, .internal, .home.arpa) are not valid CA-signed remote HTTPS tunnel hostnames.',
    };
  }
  if (!CUSTOM_TUNNEL_HOSTNAME_RE.test(hostname)) {
    return {
      ok: false,
      error: 'Tunnel URL must use a valid multi-label DNS hostname (e.g. https://poolops.yourdomain.com).',
    };
  }
  const labels = hostname.split('.');
  const tld = labels[labels.length - 1] || '';
  if (!CUSTOM_TUNNEL_TLD_RE.test(tld)) {
    return {
      ok: false,
      error: 'Tunnel URL hostname must end with a valid top-level domain.',
    };
  }
  if (parsed.port) {
    const portNum = Number.parseInt(parsed.port, 10);
    if (!/^\d{1,5}$/.test(parsed.port) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'Tunnel URL port must be between 1 and 65535.' };
    }
    if (TAILSCALE_DNS_RE.test(hostname) && portNum !== 443) {
      return {
        ok: false,
        error:
          'Tailscale .ts.net HTTPS tunnel URLs must use default port 443 (https://<host>.ts.net). For direct self-signed port 3001, select the Mesh chip instead.',
      };
    }
  }

  return {
    ok: true,
    normalizedUrl: parsed.origin,
    hostname,
    host: parsed.host.toLowerCase(),
  };
}

/**
 * Returns true when `baseUrl` uses a CA-signed public HTTPS certificate verified by the mobile OS
 * trust store (Tailscale Serve `https://*.ts.net` on port 443, or the user's explicitly saved
 * Custom HTTPS Tunnel origin), meaning self-signed LAN `fp` pinning must be omitted.
 */
export function isCaSignedCompanionOrigin(
  baseUrl: string,
  allowedCustomTunnelUrl?: string | null
): boolean {
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (
      TAILSCALE_DNS_RE.test(parsed.hostname.toLowerCase()) &&
      (!parsed.port || parsed.port === '443')
    ) {
      return true;
    }
    if (allowedCustomTunnelUrl) {
      const normalized = normalizeCustomTunnelUrl(allowedCustomTunnelUrl);
      if (normalized.ok && parsed.origin === normalized.normalizedUrl) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  const raw = String(remoteAddress || '').trim().toLowerCase().split('%')[0] || '';
  if (!raw) return false;
  if (raw === '::1') return true;
  const v4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (net.isIPv4(v4)) {
    return v4.startsWith('127.');
  }
  return false;
}

function pruneRateLimitMap(map: Map<string, RateBucket>, nowMs: number): void {
  if (map.size < MAX_RATE_LIMIT_BUCKETS) return;
  for (const [k, v] of map) {
    if (nowMs >= v.resetAtMs) {
      map.delete(k);
    }
  }
  if (map.size >= MAX_RATE_LIMIT_BUCKETS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
}

function isAllowedCompanionHost(
  hostname: string,
  protocol: string,
  requireHttpsNonLoopback = false
): boolean {
  const lower = hostname.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]') {
    return protocol === 'http:' || protocol === 'https:';
  }
  if (TAILSCALE_DNS_RE.test(lower)) {
    // Strictly require HTTPS for *.ts.net (never allow cleartext http://*.ts.net)
    return protocol === 'https:';
  }
  // L4: Permit bracketed IPv6 ULA (fc00::/7) and link-local (fe80::/10) matching isAllowedCompanionRemoteAddress
  if (lower.startsWith('[') && lower.endsWith(']')) {
    const innerIpv6 = lower.slice(1, -1).split('%')[0] || '';
    if (net.isIPv6(innerIpv6)) {
      const firstSeg = innerIpv6.split(':')[0] || '';
      const firstGroup = firstSeg ? Number.parseInt(firstSeg, 16) : NaN;
      if (
        Number.isFinite(firstGroup) &&
        ((firstGroup & 0xfe00) === 0xfc00 || (firstGroup & 0xffc0) === 0xfe80)
      ) {
        return requireHttpsNonLoopback
          ? protocol === 'https:'
          : protocol === 'https:' || protocol === 'http:';
      }
    }
    return false;
  }
  const ipv4Parts = lower.split('.');
  if (ipv4Parts.length === 4 && ipv4Parts.every((p) => /^\d{1,3}$/.test(p))) {
    const [a, b, c, d] = ipv4Parts.map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    const isRfc1918 =
      a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31);
    const isTailscaleCgnat = a === 100 && b >= 64 && b <= 127;
    if (isRfc1918 || isTailscaleCgnat) {
      return requireHttpsNonLoopback
        ? protocol === 'https:'
        : protocol === 'https:' || protocol === 'http:';
    }
  }
  return false;
}

/**
 * Sanitizes a user-supplied companion base URL so pairing URIs and Cold Decommission
 * callback deep links can NEVER be poisoned to point a phone's Bearer token or signed tx
 * at an external attacker server. Production callers pass `requireHttpsNonLoopback: true`
 * to guarantee TLS-only transport for all non-loopback LAN/Tailscale hosts.
 */
export function sanitizeCompanionBaseUrl(
  rawUrl: string | undefined,
  fallbackUrl: string,
  opts?: {
    requireHttpsNonLoopback?: boolean;
    allowedCustomTunnelUrl?: string | null;
  }
): string {
  if (!rawUrl || !rawUrl.trim()) return fallbackUrl;
  const trimmed = rawUrl.trim();
  const schemeMatch = /^(https?):\/\/([^/?#]+)/i.exec(trimmed);
  if (!schemeMatch) return fallbackUrl;
  const authorityCheck = splitAndValidateHostAuthority(schemeMatch[2]);
  if (!authorityCheck.ok) return fallbackUrl;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return fallbackUrl;
    if (net.isIPv4(parsed.hostname) && authorityCheck.rawHostOnly.toLowerCase() !== parsed.hostname) {
      return fallbackUrl;
    }
    if (parsed.hostname === '[::1]' && authorityCheck.rawHostOnly.toLowerCase() !== '[::1]') {
      return fallbackUrl;
    }
    if (opts?.allowedCustomTunnelUrl) {
      const allowedTunnel = normalizeCustomTunnelUrl(opts.allowedCustomTunnelUrl);
      if (
        allowedTunnel.ok &&
        parsed.protocol === 'https:' &&
        parsed.origin === allowedTunnel.normalizedUrl
      ) {
        return allowedTunnel.normalizedUrl;
      }
    }
    if (!isAllowedCompanionHost(parsed.hostname, parsed.protocol, Boolean(opts?.requireHttpsNonLoopback))) {
      return fallbackUrl;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return fallbackUrl;
  }
}

export function isAllowedCompanionHostHeader(
  rawHostHeader: string | undefined,
  allowedCustomTunnelUrl?: string | null
): boolean {
  const host = String(rawHostHeader || '').trim();
  // L4 + H2: Reject query/fragment/path/userinfo/whitespace injection, trailing empty colons,
  // leading-zero ports, invisible format chars, and non-canonical IP literals before URL parsing.
  const authorityCheck = splitAndValidateHostAuthority(host);
  if (!authorityCheck.ok) return false;
  try {
    const parsed = new URL(`https://${host}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return false;
    }
    if (net.isIPv4(parsed.hostname) && authorityCheck.rawHostOnly.toLowerCase() !== parsed.hostname) {
      return false;
    }
    if (parsed.hostname === '[::1]' && authorityCheck.rawHostOnly.toLowerCase() !== '[::1]') {
      return false;
    }
    if (isAllowedCompanionHost(parsed.hostname, 'https:', false)) {
      return true;
    }
    if (allowedCustomTunnelUrl) {
      const normalized = normalizeCustomTunnelUrl(allowedCustomTunnelUrl);
      if (normalized.ok && parsed.host.toLowerCase() === normalized.host) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isSameOriginOrLoopback(req: Request, expectedPort?: number): boolean {
  const hostHeader = String(req.headers.host || '').trim();
  if (!hostHeader || !LOOPBACK_HOST_HEADER_RE.test(hostHeader)) {
    return false;
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return false;
  }
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    if (parsedOrigin.protocol !== 'http:') return false;
    if (expectedPort && Number.isInteger(expectedPort)) {
      const allowedOrigins = new Set([
        `http://127.0.0.1:${expectedPort}`,
        `http://localhost:${expectedPort}`,
        `http://[::1]:${expectedPort}`,
      ]);
      return allowedOrigins.has(parsedOrigin.origin);
    }
    return LOOPBACK_HOST_HEADER_RE.test(parsedOrigin.host);
  } catch {
    return false;
  }
}

export class PoolOpsCompanionService {
  private readonly engine: OrchestratorEngine;
  private readonly mainListenPort: number;
  private readonly configPath: string;
  private readonly tlsConfigPath: string;
  private readonly startedAtMs = Date.now();
  private config: PersistedCompanionConfig;
  private companionTlsIdentity: CompanionTlsIdentity | null = null;
  private readonly rateLimits = new Map<string, RateBucket>();
  private readonly unauthRateLimits = new Map<string, RateBucket>();
  private readonly pairExchangeRateLimits = new Map<string, RateBucket>();
  private readonly coldDecommBroadcastRateLimits = new Map<string, RateBucket>();
  private readonly udpDiscoveryRateLimits = new Map<string, RateBucket>();
  private udpGlobalRateBucket: RateBucket = { count: 0, resetAtMs: 0 };
  private activePairCode: ActivePairCode | null = null;
  private pairCodeFailedAttempts = 0;
  private readonly eventRing: PoolOpsSseEventV1[] = [];
  private readonly sseClients = new Set<{
    clientId: string;
    res: Response;
    types: Set<PoolOpsSseEventV1['event_type']> | null;
    isDedicatedListener: boolean;
    tokenHashSha256: string;
    viaCustomTunnel: boolean;
  }>();
  private seenAuditLogIds = new Set<string>();
  private prevPoolSnapshot = new Map<
    string,
    {
      state: string;
      marginPct: number;
      costPerBlockMl: number;
      delegatedMl: number;
      blocksSigned: number;
    }
  >();
  private prevStakingActive = false;
  private unknownStakingSinceMs: number | null = null;
  private prevLastSyncedAt: string | null = null;
  private prevOperationalFlags = {
    clockDrift: false,
    lowDiskBrake: false,
    walletLocked: false,
    powerOnBattery: false,
    exposedRpcSocket: false,
  };
  private lastBlockProducedHeight = 0;
  private lastBlockProducedAtMs = 0;
  private readonly eventBootEpoch = crypto.randomBytes(3).toString('hex');
  private eventSeq = 0;
  private lastTokenUsagePersistMs = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  // Dedicated zero-restart Mobile Companion HTTPS (TLS 1.3) server + hardened UDP Discovery responder
  private companionHttpsServer: https.Server | null = null;
  private companionListenPort: number | null = null;
  private listenerGeneration = 0;
  private lanAccessToggleGeneration = 0;
  private listenerStartGeneration: number | null = null;
  private listenerStartPromise: Promise<{ ok: boolean; port: number | null; error?: string }> | null = null;
  private lanDiscoverySocket: dgram.Socket | null = null;
  private companionListenerError: string | null = null;

  constructor(engine: OrchestratorEngine, mainListenPort: number) {
    this.engine = engine;
    this.mainListenPort = mainListenPort;
    const userDataDir = engine.getState().storageIsolation.resolvedUserDataDir;
    this.configPath = path.join(userDataDir, 'companion-interop.json');
    this.tlsConfigPath = path.join(userDataDir, 'companion-tls.json');
    this.config = this.loadOrInitConfig();
    this.seedBaselineFromState(engine.getState());
    this.startWatchers();

    if (this.config.dpapiProtectedTokenBase64) {
      // M20 / H23: Retry pending legacy DPAPI token migration asynchronously without blocking boot
      void this.tryMigrateLegacyDpapiTokenAsync();
    }

    if (this.config.allowMobileLanAccess) {
      void this.autoStartDedicatedCompanionListenerAtBoot();
    }
  }

  private async tryMigrateLegacyDpapiTokenAsync(): Promise<void> {
    const pendingBlob = this.config.dpapiProtectedTokenBase64;
    if (!pendingBlob || this.disposed) return;
    try {
      const legacyToken = await dpapiUnprotectUtf8Async(pendingBlob);
      if (this.disposed || !legacyToken) return;
      const hash = sha256Hex(legacyToken);
      const nextTokens = this.config.hashedTokens.some((t) => t.tokenHashSha256 === hash)
        ? this.config.hashedTokens
        : [
            ...this.config.hashedTokens,
            {
              id: 'migrated-legacy-device',
              tokenHashSha256: hash,
              maskedToken: maskTokenFingerprint(hash),
              scope: 'read:telemetry' as const,
              label: 'Migrated Companion Device',
              createdAt: this.config.createdAt,
              lastUsedAt: null,
            },
          ].slice(-MAX_PAIRED_DEVICE_TOKENS);
      this.config = {
        ...this.config,
        token: null,
        dpapiProtectedTokenBase64: null,
        hashedTokens: nextTokens,
      };
      this.saveConfig(this.config);
    } catch {
      // Preserve pendingBlob on disk for next attempt
    }
  }

  private async autoStartDedicatedCompanionListenerAtBoot(): Promise<void> {
    if (this.disposed) return;
    const allowPublicOverride = process.env.ML_POOLOPS_ALLOW_PUBLIC_LAN_COMPANION === '1';
    if (!allowPublicOverride && process.platform === 'win32') {
      const profile = await detectActiveWindowsNetworkProfile();
      if (this.disposed) return;
      if (profile === 'Public') {
        const warning =
          'Refused to auto-start Companion LAN listener at boot because the active Windows network profile is Public. Switch network to Private or re-enable Mobile LAN Access explicitly.';
        this.companionListenerError = warning;
        console.warn(`[ML-PoolOps] ${warning}`);
        return;
      }
    }
    await this.startDedicatedCompanionListener();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.stopDedicatedCompanionListener();
    this.terminateAllSseClients();
  }

  private terminateAllSseClients(): void {
    for (const client of Array.from(this.sseClients)) {
      this.sseClients.delete(client);
      try {
        client.res.end();
      } catch {
        // ignore closed sockets
      }
      try {
        client.res.destroy();
      } catch {
        // ignore closed sockets
      }
    }
    this.sseClients.clear();
  }

  private terminateSseClientsForTokenHashes(revokedHashes: Set<string>): void {
    if (revokedHashes.size === 0) return;
    for (const client of Array.from(this.sseClients)) {
      if (client.tokenHashSha256 && revokedHashes.has(client.tokenHashSha256)) {
        this.sseClients.delete(client);
        try {
          client.res.end();
        } catch {
          // ignore
        }
        try {
          client.res.destroy();
        } catch {
          // ignore
        }
      }
    }
  }

  private terminateCustomTunnelSseClients(): void {
    for (const client of Array.from(this.sseClients)) {
      if (client.viaCustomTunnel) {
        this.sseClients.delete(client);
        try {
          client.res.end();
        } catch {
          // ignore
        }
        try {
          client.res.destroy();
        } catch {
          // ignore
        }
      }
    }
  }

  private isRequestViaCustomTunnel(req: Request): boolean {
    const customTunnelUrl = this.config.customTunnelUrl;
    if (!customTunnelUrl) return false;
    const normalized = normalizeCustomTunnelUrl(customTunnelUrl);
    if (!normalized.ok) return false;
    const hostHeader = String(req.headers.host || '').trim();
    if (!hostHeader) return false;
    try {
      const parsed = new URL(`https://${hostHeader}`);
      if (parsed.host.toLowerCase() === normalized.host) {
        return true;
      }
    } catch {
      // fall through
    }
    if (
      isLoopbackHostHeader(hostHeader) &&
      isLoopbackRemoteAddress(req.socket?.remoteAddress) &&
      hasReverseProxyForwardingHeaders(req.headers)
    ) {
      return true;
    }
    return false;
  }

  private recordTunnelAuditLog(
    summary: string,
    detail: string,
    severity: AuditLogEntry['severity'] = 'info'
  ): void {
    const recordAudit = (
      this.engine as {
        recordSecurityAuditLog?: (
          summary: string,
          detail: string,
          severity?: AuditLogEntry['severity']
        ) => void;
      }
    ).recordSecurityAuditLog;
    if (typeof recordAudit === 'function') {
      recordAudit.call(this.engine, summary, detail, severity);
    }
  }

  private readPersistedCertFingerprintOnly(): string | null {
    try {
      if (!fs.existsSync(this.tlsConfigPath)) return null;
      const parsed = JSON.parse(
        fs.readFileSync(this.tlsConfigPath, 'utf8')
      ) as Partial<PersistedCompanionTlsFile>;
      if (parsed && parsed.schemaVersion === 1 && typeof parsed.certPem === 'string' && parsed.certPem.trim()) {
        return computeCertLeafFingerprintSha256(parsed.certPem);
      }
    } catch {
      // ignore
    }
    return null;
  }

  /**
   * M20 + H23 + M21b: Non-blocking async Companion TLS identity loader/rotator.
   * - Uses async DPAPI (`dpapiUnprotectUtf8WithMetaAsync` / `dpapiProtectUtf8Async`) so Node never blocks up to 12s.
   * - NEVER overwrites an existing valid non-expired `companion-tls.json` on transient Windows DPAPI failure
   *   (protects paired phones' leaf cert pins).
   * - Hot-updates live `https.Server` via `setSecureContext()` when rotating an expiring or refreshed certificate.
   */
  private async ensureCompanionTlsIdentityAsync(opts?: {
    forceRegenerate?: boolean;
  }): Promise<CompanionTlsIdentity> {
    const forceRegenerate = Boolean(opts?.forceRegenerate);
    const now = Date.now();
    const minRemainingMs = 30 * 24 * 60 * 60 * 1000;
    if (
      !forceRegenerate &&
      this.companionTlsIdentity &&
      this.companionTlsIdentity.notAfterMs - now > minRemainingMs
    ) {
      return this.companionTlsIdentity;
    }

    if (!forceRegenerate) {
      let existingValidCertWaitingForDpapi = false;
      try {
        if (fs.existsSync(this.tlsConfigPath)) {
          const parsed = JSON.parse(
            fs.readFileSync(this.tlsConfigPath, 'utf8')
          ) as Partial<PersistedCompanionTlsFile>;
          if (parsed && parsed.schemaVersion === 1 && typeof parsed.certPem === 'string') {
            const x509 = new crypto.X509Certificate(parsed.certPem);
            const notAfterMs = Date.parse(x509.validTo);
            const certStillFresh = Number.isFinite(notAfterMs) && notAfterMs - now > minRemainingMs;

            let recoveredKeyPem: string | null = null;
            let shouldResealWithV2Entropy = false;
            if (
              typeof parsed.dpapiProtectedKeyBase64 === 'string' &&
              parsed.dpapiProtectedKeyBase64.trim().length > 0
            ) {
              const unsealed = await dpapiUnprotectUtf8WithMetaAsync(parsed.dpapiProtectedKeyBase64);
              if (unsealed) {
                recoveredKeyPem = unsealed.value;
                shouldResealWithV2Entropy = unsealed.usedLegacyNullEntropy;
              } else if (certStillFresh && process.platform === 'win32') {
                // H23: Transient DPAPI failure on an existing valid pinned certificate — NEVER overwrite!
                existingValidCertWaitingForDpapi = true;
              }
            } else if (
              process.platform !== 'win32' &&
              typeof parsed.privateKeyPem === 'string' &&
              parsed.privateKeyPem.trim().length > 0
            ) {
              recoveredKeyPem = parsed.privateKeyPem;
            }

            if (recoveredKeyPem && certStillFresh) {
              const fingerprintSha256 = computeCertLeafFingerprintSha256(parsed.certPem);
              this.companionTlsIdentity = {
                certPem: parsed.certPem,
                privateKeyPem: recoveredKeyPem,
                fingerprintSha256,
                notAfterMs,
              };
              if (shouldResealWithV2Entropy && process.platform === 'win32') {
                const resealedBlob = await dpapiProtectUtf8Async(recoveredKeyPem);
                if (resealedBlob) {
                  const resealedPayload: PersistedCompanionTlsFile = {
                    schemaVersion: 1,
                    certPem: parsed.certPem,
                    dpapiProtectedKeyBase64: resealedBlob,
                    privateKeyPem: null,
                    fingerprintSha256,
                    createdAt:
                      typeof parsed.createdAt === 'string'
                        ? parsed.createdAt
                        : new Date().toISOString(),
                    notAfter: new Date(notAfterMs).toISOString(),
                  };
                  writeJsonAtomically(this.tlsConfigPath, resealedPayload, 'companion-tls.json');
                }
              }
              return this.companionTlsIdentity;
            }
          }
        }
      } catch {
        // Corrupt or unreadable companion-tls.json — regenerate fresh below unless DPAPI failed on valid cert
      }

      if (existingValidCertWaitingForDpapi) {
        throw new Error(
          'Windows DPAPI temporarily failed to unseal the existing Companion TLS private key; preserving pinned certificate on disk.'
        );
      }
    }

    const generated = generateSelfSignedCompanionTlsIdentity(this.config.nodeId);
    this.companionTlsIdentity = generated;

    // Seal private key with Windows DPAPI on win32; refuse writing plaintext private key to disk on win32
    let dpapiBlob: string | null = null;
    let diskPrivateKey: string | null = null;
    if (process.platform === 'win32') {
      dpapiBlob = await dpapiProtectUtf8Async(generated.privateKeyPem);
      if (!dpapiBlob) {
        console.error(
          '[ML-PoolOps] Windows DPAPI sealing unavailable for companion TLS private key; keeping TLS identity ephemeral in memory.'
        );
      }
    } else {
      diskPrivateKey = generated.privateKeyPem;
    }

    if (dpapiBlob || diskPrivateKey) {
      const payload: PersistedCompanionTlsFile = {
        schemaVersion: 1,
        certPem: generated.certPem,
        dpapiProtectedKeyBase64: dpapiBlob,
        privateKeyPem: dpapiBlob ? null : diskPrivateKey,
        fingerprintSha256: generated.fingerprintSha256,
        createdAt: new Date().toISOString(),
        notAfter: new Date(generated.notAfterMs).toISOString(),
      };
      writeJsonAtomically(this.tlsConfigPath, payload, 'companion-tls.json');
    }

    // M21b: Hot-swap live TLS context when rotating an expiring or manually regenerated certificate
    if (this.companionHttpsServer) {
      try {
        this.companionHttpsServer.setSecureContext({
          key: generated.privateKeyPem,
          cert: generated.certPem,
        });
      } catch {
        // Non-fatal if server is closing
      }
    }

    return generated;
  }

  /**
   * M21b: Allows operators to regenerate the Companion self-signed TLS certificate (refreshing LAN SANs
   * after an IP change) and immediately hot-apply it to the running HTTPS listener.
   */
  public async regenerateCompanionTlsCertificate(): Promise<{
    ok: boolean;
    certFingerprintSha256: string;
    error?: string;
  }> {
    try {
      const nextId = await this.ensureCompanionTlsIdentityAsync({ forceRegenerate: true });
      this.companionListenerError = null;
      return { ok: true, certFingerprintSha256: nextId.fingerprintSha256 };
    } catch (err) {
      const msg = sanitizeCompanionErrorMessage(
        err instanceof Error ? err.message : '',
        'Unable to regenerate Companion TLS certificate.'
      );
      return { ok: false, certFingerprintSha256: this.readPersistedCertFingerprintOnly() || '', error: msg };
    }
  }

  private ensureCompanionTlsIdentity(): CompanionTlsIdentity {
    const now = Date.now();
    const minRemainingMs = 30 * 24 * 60 * 60 * 1000;
    if (
      this.companionTlsIdentity &&
      this.companionTlsIdentity.notAfterMs - now > minRemainingMs
    ) {
      return this.companionTlsIdentity;
    }

    // Attempt to hydrate persisted TLS cert + DPAPI-protected private key
    let existingValidCertWaitingForDpapi = false;
    try {
      if (fs.existsSync(this.tlsConfigPath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.tlsConfigPath, 'utf8')
        ) as Partial<PersistedCompanionTlsFile>;
        if (parsed && parsed.schemaVersion === 1 && typeof parsed.certPem === 'string') {
          const x509 = new crypto.X509Certificate(parsed.certPem);
          const notAfterMs = Date.parse(x509.validTo);
          const certStillFresh = Number.isFinite(notAfterMs) && notAfterMs - now > minRemainingMs;

          let recoveredKeyPem: string | null = null;
          let shouldResealWithV2Entropy = false;
          if (
            typeof parsed.dpapiProtectedKeyBase64 === 'string' &&
            parsed.dpapiProtectedKeyBase64.trim().length > 0
          ) {
            const unsealed = dpapiUnprotectUtf8WithMeta(parsed.dpapiProtectedKeyBase64);
            if (unsealed) {
              recoveredKeyPem = unsealed.value;
              shouldResealWithV2Entropy = unsealed.usedLegacyNullEntropy;
            } else if (certStillFresh && process.platform === 'win32') {
              existingValidCertWaitingForDpapi = true;
            }
          } else if (
            process.platform !== 'win32' &&
            typeof parsed.privateKeyPem === 'string' &&
            parsed.privateKeyPem.trim().length > 0
          ) {
            recoveredKeyPem = parsed.privateKeyPem;
          }

          if (recoveredKeyPem && certStillFresh) {
            const fingerprintSha256 = computeCertLeafFingerprintSha256(parsed.certPem);
            this.companionTlsIdentity = {
              certPem: parsed.certPem,
              privateKeyPem: recoveredKeyPem,
              fingerprintSha256,
              notAfterMs,
            };
            if (shouldResealWithV2Entropy && process.platform === 'win32') {
              const resealedBlob = dpapiProtectUtf8(recoveredKeyPem);
              if (resealedBlob) {
                const resealedPayload: PersistedCompanionTlsFile = {
                  schemaVersion: 1,
                  certPem: parsed.certPem,
                  dpapiProtectedKeyBase64: resealedBlob,
                  privateKeyPem: null,
                  fingerprintSha256,
                  createdAt:
                    typeof parsed.createdAt === 'string'
                      ? parsed.createdAt
                      : new Date().toISOString(),
                  notAfter: new Date(notAfterMs).toISOString(),
                };
                writeJsonAtomically(this.tlsConfigPath, resealedPayload, 'companion-tls.json');
              }
            }
            return this.companionTlsIdentity;
          }
        }
      }
    } catch {
      // Regenerate fresh self-signed TLS identity below unless DPAPI failed on valid cert
    }

    if (existingValidCertWaitingForDpapi) {
      throw new Error(
        'Windows DPAPI temporarily failed to unseal the existing Companion TLS private key; preserving pinned certificate on disk.'
      );
    }

    const generated = generateSelfSignedCompanionTlsIdentity(this.config.nodeId);
    this.companionTlsIdentity = generated;

    // Seal private key with Windows DPAPI on win32; refuse writing plaintext private key to disk on win32
    let dpapiBlob: string | null = null;
    let diskPrivateKey: string | null = null;
    if (process.platform === 'win32') {
      dpapiBlob = dpapiProtectUtf8(generated.privateKeyPem);
      if (!dpapiBlob) {
        console.error(
          '[ML-PoolOps] Windows DPAPI sealing unavailable for companion TLS private key; keeping TLS identity ephemeral in memory.'
        );
      }
    } else {
      diskPrivateKey = generated.privateKeyPem;
    }

    if (dpapiBlob || diskPrivateKey) {
      const payload: PersistedCompanionTlsFile = {
        schemaVersion: 1,
        certPem: generated.certPem,
        dpapiProtectedKeyBase64: dpapiBlob,
        privateKeyPem: dpapiBlob ? null : diskPrivateKey,
        fingerprintSha256: generated.fingerprintSha256,
        createdAt: new Date().toISOString(),
        notAfter: new Date(generated.notAfterMs).toISOString(),
      };
      writeJsonAtomically(this.tlsConfigPath, payload, 'companion-tls.json');
    }

    if (this.companionHttpsServer) {
      try {
        this.companionHttpsServer.setSecureContext({
          key: generated.privateKeyPem,
          cert: generated.certPem,
        });
      } catch {
        // non-fatal
      }
    }

    return generated;
  }

  public getPairedDeviceCount(): number {
    return this.config.hashedTokens.length;
  }

  public getCertFingerprintSha256(): string {
    if (this.companionTlsIdentity) {
      return this.companionTlsIdentity.fingerprintSha256;
    }
    const diskFp = this.readPersistedCertFingerprintOnly();
    if (diskFp) return diskFp;
    return this.ensureCompanionTlsIdentity().fingerprintSha256;
  }

  private createCompanionOnlyApp(): Express {
    const companionApp = express();
    companionApp.disable('x-powered-by');
    companionApp.use(express.json({ limit: '256kb' }));
    companionApp.use((req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      // Defense-in-depth source IP allowlist (rejects public internet IPs regardless of Host header)
      if (!isAllowedCompanionRemoteAddress(req.socket?.remoteAddress)) {
        res.status(403).json({
          schema_version: 1,
          error: 'Forbidden client IP address on companion listener.',
        });
        return;
      }
      if (!this.isAllowedHostHeader(req.headers.host)) {
        res.status(403).json({
          schema_version: 1,
          error: 'Forbidden Host header on companion listener.',
        });
        return;
      }
      const proxyCheck = validateCompanionReverseProxyHeaders(
        req.headers.host,
        req.headers,
        this.config.customTunnelUrl ?? null
      );
      if (!proxyCheck.ok) {
        res.status(403).json({
          schema_version: 1,
          ok: false,
          error: proxyCheck.error,
        });
        return;
      }
      next();
    });
    this.mountPoolOpsV1Endpoints(companionApp, true);
    // Reject every non-/api/poolops/v1 route explicitly so desktop HUD & vault are NEVER exposed
    companionApp.use((_req, res) => {
      res.status(404).json({
        schema_version: 1,
        error: 'Only /api/poolops/v1/* companion endpoints are served on this listener.',
      });
    });
    companionApp.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      const errObj = err as { type?: string; status?: number } | null;
      if (errObj?.type === 'entity.parse.failed') {
        res.status(400).json({ schema_version: 1, error: 'Malformed JSON request body.' });
        return;
      }
      if (errObj?.type === 'entity.too.large' || errObj?.status === 413) {
        res.status(413).json({ schema_version: 1, error: 'Request payload exceeds 256 KB limit.' });
        return;
      }
      res.status(500).json({ schema_version: 1, error: 'Internal companion server error.' });
    });
    return companionApp;
  }

  public async startDedicatedCompanionListener(): Promise<{ ok: boolean; port: number | null; error?: string }> {
    if (this.disposed || !this.config.allowMobileLanAccess) {
      return { ok: false, port: null, error: 'Mobile Companion LAN access is disabled.' };
    }
    if (this.companionHttpsServer && this.companionListenPort !== null) {
      return { ok: true, port: this.companionListenPort };
    }
    if (this.listenerStartPromise) {
      // H22: If an older start attempt was invalidated by stopDedicatedCompanionListener(),
      // await its unwind instead of returning its cancelled result to a fresh enable() call!
      if (this.listenerStartGeneration === this.listenerGeneration) {
        return this.listenerStartPromise;
      }
      await this.listenerStartPromise.catch(() => {});
      if (this.disposed || !this.config.allowMobileLanAccess) {
        return { ok: false, port: null, error: 'Mobile Companion LAN access is disabled.' };
      }
      if (this.companionHttpsServer && this.companionListenPort !== null) {
        return { ok: true, port: this.companionListenPort };
      }
    }

    // H22: Monotonic generation token prevents start/stop/dispose races from leaking an orphaned 0.0.0.0 listener
    const startGen = ++this.listenerGeneration;
    this.listenerStartGeneration = startGen;
    const isStartCancelled = (): boolean =>
      this.disposed || !this.config.allowMobileLanAccess || startGen !== this.listenerGeneration;

    let ownStartPromise: Promise<{ ok: boolean; port: number | null; error?: string }> | null = null;
    ownStartPromise = (async () => {
      try {
        this.companionListenerError = null;
        const preferredPort = this.mainListenPort === 3000 ? 3001 : this.mainListenPort + 1;
        const targetPort = await findFreeCompanionPort(preferredPort);
        if (isStartCancelled()) {
          return { ok: false, port: null, error: 'Companion listener startup cancelled.' };
        }
        if (targetPort === null) {
          this.companionListenerError =
            'All Mobile Companion HTTPS ports (3001–3029) are busy or unavailable.';
          return { ok: false, port: null, error: this.companionListenerError };
        }

        let tlsIdentity: CompanionTlsIdentity;
        try {
          tlsIdentity = await this.ensureCompanionTlsIdentityAsync();
        } catch (err) {
          this.companionListenerError = sanitizeCompanionErrorMessage(
            err instanceof Error ? err.message : '',
            'Unable to load Companion TLS identity.'
          );
          return { ok: false, port: null, error: this.companionListenerError };
        }

        if (isStartCancelled()) {
          return { ok: false, port: null, error: 'Companion listener startup cancelled.' };
        }

        const app = this.createCompanionOnlyApp();

        return await new Promise<{ ok: boolean; port: number | null; error?: string }>((resolve) => {
          let settled = false;
          const finish = (res: { ok: boolean; port: number | null; error?: string }) => {
            if (settled) return;
            settled = true;
            resolve(res);
          };

          const server = https.createServer(
            {
              key: tlsIdentity.privateKeyPem,
              cert: tlsIdentity.certPem,
              minVersion: 'TLSv1.3',
            },
            app
          );

          // M21c: Persistent error listener closes both HTTPS server & UDP socket cleanly on any post-listen fault
          server.on('error', (err) => {
            const msg = sanitizeCompanionErrorMessage(
              err instanceof Error ? err.message : '',
              'Unable to start mobile companion HTTPS listener.'
            );
            this.companionListenerError = msg;
            if (!settled) {
              try {
                server.closeAllConnections?.();
                server.close();
              } catch {
                // ignore
              }
              finish({ ok: false, port: null, error: msg });
            } else if (this.companionHttpsServer === server) {
              this.stopDedicatedCompanionListener();
            }
          });

          server.listen(targetPort, '0.0.0.0', () => {
            if (isStartCancelled()) {
              try {
                server.closeAllConnections?.();
                server.close();
              } catch {
                // ignore
              }
              finish({ ok: false, port: null, error: 'Companion listener startup cancelled.' });
              return;
            }
            this.companionHttpsServer = server;
            this.companionListenPort = targetPort;
            void this.startLanDiscoveryResponder(targetPort, startGen).finally(() => {
              if (isStartCancelled()) {
                this.stopDedicatedCompanionListener();
                finish({ ok: false, port: null, error: 'Companion listener startup cancelled.' });
                return;
              }
              finish({ ok: true, port: targetPort });
            });
          });
        });
      } finally {
        if (this.listenerStartPromise === ownStartPromise) {
          this.listenerStartPromise = null;
          this.listenerStartGeneration = null;
        }
      }
    })();

    this.listenerStartPromise = ownStartPromise;
    return ownStartPromise;
  }

  public stopDedicatedCompanionListener(): void {
    // H22: Invalidate any in-flight startDedicatedCompanionListener() call immediately
    this.listenerGeneration += 1;
    if (this.lanDiscoverySocket) {
      try {
        this.lanDiscoverySocket.close();
      } catch {
        // ignore
      }
      this.lanDiscoverySocket = null;
    }
    // Immediately close all active SSE streams attached to the dedicated listener
    for (const client of Array.from(this.sseClients)) {
      if (client.isDedicatedListener) {
        this.sseClients.delete(client);
        try {
          client.res.end();
        } catch {
          // ignore
        }
        try {
          client.res.destroy();
        } catch {
          // ignore
        }
      }
    }
    if (this.companionHttpsServer) {
      const srv = this.companionHttpsServer;
      this.companionHttpsServer = null;
      try {
        srv.closeAllConnections?.();
      } catch {
        // ignore
      }
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
    this.companionListenPort = null;
  }

  private startLanDiscoveryResponder(companionPort: number, expectedGen?: number): Promise<boolean> {
    if (this.lanDiscoverySocket) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let sock: dgram.Socket | null = null;
      const finish = (bound: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(bindTimer);
        resolve(bound);
      };
      const bindTimer = setTimeout(() => {
        // M22: Close socket on bind timeout so UDP handle is never leaked
        if (sock && this.lanDiscoverySocket !== sock) {
          try {
            sock.close();
          } catch {
            // ignore
          }
        }
        finish(false);
      }, 1500);
      bindTimer.unref?.();

      try {
        // M22: Do NOT set reuseAddr: true on UDP 41235 (prevents local socket hijacking on Windows)
        sock = dgram.createSocket('udp4');
        const activeSock = sock;
        activeSock.on('error', () => {
          // Non-fatal if UDP port 41235 is busy or restricted by firewall/sandbox
          try {
            activeSock.close();
          } catch {
            // ignore
          }
          if (this.lanDiscoverySocket === activeSock) {
            this.lanDiscoverySocket = null;
          }
          finish(false);
        });
        activeSock.on('close', () => {
          if (this.lanDiscoverySocket === activeSock) {
            this.lanDiscoverySocket = null;
          }
        });
        activeSock.once('listening', () => {
          const genMismatch = expectedGen !== undefined && expectedGen !== this.listenerGeneration;
          if (this.disposed || !this.companionHttpsServer || genMismatch || settled) {
            try {
              activeSock.close();
            } catch {
              // ignore
            }
            finish(false);
            return;
          }
          // Only mark UDP discovery active once socket has actually bound & is listening (fixes M4 bind race)
          this.lanDiscoverySocket = activeSock;
          finish(true);
        });
        activeSock.on('message', (msg, rinfo) => {
          // Restrict replies strictly to loopback and the host's own physical LAN interface subnets
          const physicalSubnets = collectPhysicalLanSubnets();
          if (!isAllowedUdpDiscoverySource(rinfo.address, physicalSubnets)) return;
          if (msg.length > 128) return;
          const text = msg.toString('utf8').trim();
          if (!text.startsWith(LAN_DISCOVERY_PROBE_MAGIC)) return;

          // Global & per-IP rate limiting to defeat UDP amplification/flooding
          const now = Date.now();
          if (now >= this.udpGlobalRateBucket.resetAtMs) {
            this.udpGlobalRateBucket = { count: 1, resetAtMs: now + 10_000 };
          } else {
            this.udpGlobalRateBucket.count += 1;
            if (this.udpGlobalRateBucket.count > 20) return;
          }
          pruneRateLimitMap(this.udpDiscoveryRateLimits, now);
          const ipBucket = this.udpDiscoveryRateLimits.get(rinfo.address);
          if (!ipBucket || now >= ipBucket.resetAtMs) {
            this.udpDiscoveryRateLimits.set(rinfo.address, { count: 1, resetAtMs: now + 10_000 });
          } else {
            ipBucket.count += 1;
            if (ipBucket.count > 4) return;
          }

          // M22: Match base_url IP to the requester's LAN subnet (or 127.0.0.1 for loopback probes)
          let replyBaseUrl = '';
          const requesterInt = ipv4ToUint32(rinfo.address);
          if (requesterInt !== null) {
            if ((requesterInt >>> 24) === 127) {
              replyBaseUrl = `https://127.0.0.1:${companionPort}`;
            } else {
              const matchedSubnet = physicalSubnets.find(
                (sub) => ((requesterInt & sub.maskInt) >>> 0) === sub.networkInt
              );
              if (matchedSubnet) {
                replyBaseUrl = `https://${matchedSubnet.address}:${companionPort}`;
              }
            }
          }
          if (!replyBaseUrl) {
            const urls = detectCompanionBaseUrls(companionPort, null, true);
            const preferredLan =
              urls.find((u) => u.kind === 'lan') || urls.find((u) => u.kind === 'tailscale');
            replyBaseUrl = preferredLan?.url || '';
          }
          // Hash node_id in unauthenticated UDP replies (never broadcast raw Windows os.hostname())
          const reply = JSON.stringify({
            proto: 'ML_POOLOPS_V1',
            node_id: computeUdpDiscoveryNodeId(this.config.nodeId),
            label: this.config.label,
            port: companionPort,
            base_url: replyBaseUrl,
          });
          const buf = Buffer.from(reply, 'utf8');
          activeSock.send(buf, 0, buf.length, rinfo.port, rinfo.address, () => {});
        });
        activeSock.bind(LAN_DISCOVERY_UDP_PORT, '0.0.0.0');
      } catch {
        this.lanDiscoverySocket = null;
        finish(false);
      }
    });
  }

  public getEffectiveCompanionPort(): number {
    return this.companionListenPort ?? this.mainListenPort;
  }

  public isDedicatedListenerRunning(): boolean {
    return this.companionHttpsServer !== null && this.companionListenPort !== null;
  }

  public getCustomTunnelUrl(): string | null {
    return this.config.customTunnelUrl ?? null;
  }

  public isAllowedHostHeader(rawHostHeader: string | undefined): boolean {
    return isAllowedCompanionHostHeader(rawHostHeader, this.config.customTunnelUrl ?? null);
  }

  public setCustomTunnelUrl(
    rawUrl: string | null | undefined
  ): { ok: true; customTunnelUrl: string | null } | { ok: false; error: string } {
    const previousTunnelUrl = this.config.customTunnelUrl ?? null;
    const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!trimmed) {
      this.config = {
        ...this.config,
        customTunnelUrl: null,
      };
      this.saveConfig(this.config);
      this.terminateCustomTunnelSseClients();
      this.activePairCode = null;
      this.pairCodeFailedAttempts = 0;
      if (previousTunnelUrl !== null) {
        this.recordTunnelAuditLog(
          'Disabled Custom HTTPS Companion Tunnel',
          `Disabled Custom HTTPS Tunnel (${previousTunnelUrl}), terminated active tunnel SSE streams, and invalidated any pending pairing code.`,
          'warning'
        );
      }
      return { ok: true, customTunnelUrl: null };
    }
    const normalized = normalizeCustomTunnelUrl(trimmed);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error };
    }
    const nextUrl = normalized.normalizedUrl;
    const changed = previousTunnelUrl !== nextUrl;
    this.config = {
      ...this.config,
      customTunnelUrl: nextUrl,
    };
    this.saveConfig(this.config);
    if (previousTunnelUrl && changed) {
      this.terminateCustomTunnelSseClients();
      this.generateOneTimePairCode();
      this.recordTunnelAuditLog(
        'Updated Custom HTTPS Companion Tunnel',
        `Changed Custom HTTPS Tunnel origin from ${previousTunnelUrl} to ${nextUrl}, terminated prior tunnel SSE streams, and rotated the one-time pairing code.`,
        'info'
      );
    } else if (!previousTunnelUrl) {
      this.generateOneTimePairCode();
      this.recordTunnelAuditLog(
        'Enabled Custom HTTPS Companion Tunnel',
        `Configured opt-in CA-signed Custom HTTPS Tunnel origin (${nextUrl}) for /api/poolops/v1/* companion access.`,
        'info'
      );
    } else if (!this.getActivePairCode()) {
      this.generateOneTimePairCode();
    }
    return { ok: true, customTunnelUrl: nextUrl };
  }

  public getPreferredExternalBaseUrl(): string | null {
    if (this.config.customTunnelUrl) {
      return this.config.customTunnelUrl;
    }
    // M21a: Never emit a broken https://<LAN_IP>:3000 URL when the dedicated HTTPS listener is not running
    if (!this.config.allowMobileLanAccess || !this.isDedicatedListenerRunning()) return null;
    const candidates = detectCompanionBaseUrls(
      this.getEffectiveCompanionPort(),
      null,
      true
    );
    const nonLoopback = candidates.find(
      (c) => (c.kind === 'tailscale' || c.kind === 'lan') && c.url.startsWith('https://')
    );
    return nonLoopback?.url || null;
  }

  public async getPreferredExternalBaseUrlAsync(): Promise<string | null> {
    return this.getPreferredExternalBaseUrl();
  }

  public generateOneTimePairCode(): ActivePairCode {
    const now = Date.now();
    this.pairCodeFailedAttempts = 0;
    // H1: Clear loopback rate-limit buckets when an authenticated desktop operator explicitly
    // generates a fresh 6-digit code, so prior unauthenticated tunnel floods cannot lock out the operator.
    for (const key of Array.from(this.pairExchangeRateLimits.keys())) {
      if (
        key === '127.0.0.1' ||
        key === '::1' ||
        key === '::ffff:127.0.0.1' ||
        isLoopbackRemoteAddress(key)
      ) {
        this.pairExchangeRateLimits.delete(key);
      }
    }
    this.activePairCode = {
      code: generateSixDigitPairCode(),
      bootstrapToken: generateBootstrapPairingToken(),
      createdAtMs: now,
      expiresAtMs: now + 180_000, // 3 minutes
    };
    return this.activePairCode;
  }

  public getActivePairCode(): ActivePairCode | null {
    if (!this.activePairCode) return null;
    if (Date.now() >= this.activePairCode.expiresAtMs) {
      this.activePairCode = null;
      return null;
    }
    return this.activePairCode;
  }

  private loadOrInitConfig(): PersistedCompanionConfig {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.configPath, 'utf8')
        ) as Partial<PersistedCompanionConfig>;
        if (parsed && parsed.schemaVersion === 1 && typeof parsed.nodeId === 'string') {
          const hashedTokens: PersistedHashedCompanionDeviceToken[] = [];
          let needsMigrationSave = false;

          if (Array.isArray(parsed.hashedTokens)) {
            for (const item of parsed.hashedTokens.slice(0, MAX_PAIRED_DEVICE_TOKENS)) {
              if (
                item &&
                typeof item === 'object' &&
                typeof item.tokenHashSha256 === 'string' &&
                /^[0-9a-f]{64}$/i.test(item.tokenHashSha256)
              ) {
                hashedTokens.push({
                  id: typeof item.id === 'string' && item.id ? item.id.slice(0, 64) : crypto.randomUUID(),
                  tokenHashSha256: item.tokenHashSha256.toLowerCase(),
                  maskedToken:
                    typeof item.maskedToken === 'string' &&
                    item.maskedToken &&
                    !item.maskedToken.includes('mlpo_live_')
                      ? item.maskedToken.slice(0, 32)
                      : maskTokenFingerprint(item.tokenHashSha256),
                  scope: 'read:telemetry',
                  label:
                    typeof item.label === 'string' && item.label.trim()
                      ? item.label.trim().slice(0, 64)
                      : 'Paired Companion',
                  createdAt:
                    typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString(),
                  lastUsedAt: typeof item.lastUsedAt === 'string' ? item.lastUsedAt : null,
                });
              }
            }
          }

          // Migrate legacy single plaintext token immediately; defer DPAPI-protected legacy token
          // migration strictly to tryMigrateLegacyDpapiTokenAsync() so boot never blocks synchronously (M20 / H23).
          let legacyToken: string | null = null;
          let preservedPendingDpapiBlob: string | null = null;
          if (
            typeof parsed.dpapiProtectedTokenBase64 === 'string' &&
            parsed.dpapiProtectedTokenBase64.trim().length > 0
          ) {
            preservedPendingDpapiBlob = parsed.dpapiProtectedTokenBase64.trim();
          } else if (typeof parsed.token === 'string' && parsed.token.trim().length > 0) {
            legacyToken = parsed.token.trim();
            needsMigrationSave = true;
          }
          if (legacyToken) {
            const hash = sha256Hex(legacyToken);
            if (!hashedTokens.some((t) => t.tokenHashSha256 === hash)) {
              hashedTokens.push({
                id: 'migrated-legacy-device',
                tokenHashSha256: hash,
                maskedToken: maskTokenFingerprint(hash),
                scope: 'read:telemetry',
                label: 'Migrated Companion Device',
                createdAt:
                  typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
                lastUsedAt: null,
              });
            }
          }

          let hydratedCustomTunnelUrl: string | null = null;
          if (typeof parsed.customTunnelUrl === 'string' && parsed.customTunnelUrl.trim().length > 0) {
            const normTunnel = normalizeCustomTunnelUrl(parsed.customTunnelUrl);
            if (normTunnel.ok) {
              hydratedCustomTunnelUrl = normTunnel.normalizedUrl;
              if (normTunnel.normalizedUrl !== parsed.customTunnelUrl) {
                needsMigrationSave = true;
              }
            } else {
              // Fail closed on tampered or invalid persisted tunnel URL
              needsMigrationSave = true;
            }
          }

          const hydrated: PersistedCompanionConfig = {
            schemaVersion: 1,
            nodeId: sanitizeNodeId(parsed.nodeId),
            label:
              typeof parsed.label === 'string' && parsed.label.trim()
                ? parsed.label.trim().slice(0, 64)
                : 'ML-PoolOps Desktop',
            token: null,
            dpapiProtectedTokenBase64: preservedPendingDpapiBlob,
            hashedTokens: hashedTokens.slice(-MAX_PAIRED_DEVICE_TOKENS),
            createdAt:
              typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
            revokedAt: typeof parsed.revokedAt === 'string' ? parsed.revokedAt : null,
            allowMobileLanAccess: parsed.allowMobileLanAccess === true,
            customTunnelUrl: hydratedCustomTunnelUrl,
            customWatchlist: Array.isArray(parsed.customWatchlist)
              ? parsed.customWatchlist.slice(0, MAX_CUSTOM_WATCHLIST_ENTRIES)
              : [],
          };

          if (needsMigrationSave) {
            this.saveConfig(hydrated);
          }
          return hydrated;
        }
      }
    } catch {
      // Back up corrupt companion-interop.json before initializing fresh config
      try {
        if (fs.existsSync(this.configPath)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.copyFileSync(this.configPath, `${this.configPath}.bak.${stamp}`);
        }
      } catch {
        // non-fatal
      }
    }

    const fresh: PersistedCompanionConfig = {
      schemaVersion: 1,
      nodeId: defaultNodeId(),
      label: 'ML-PoolOps Desktop',
      token: null,
      dpapiProtectedTokenBase64: null,
      hashedTokens: [],
      createdAt: new Date().toISOString(),
      revokedAt: null,
      allowMobileLanAccess: false,
      customTunnelUrl: null,
      customWatchlist: [],
    };
    this.saveConfig(fresh);
    return fresh;
  }

  private saveConfig(cfg: PersistedCompanionConfig): void {
    const diskPayload: PersistedCompanionConfig = {
      schemaVersion: 1,
      nodeId: sanitizeNodeId(cfg.nodeId),
      label: cfg.label,
      // Zero plaintext Bearer tokens on disk; preserve unmigrated DPAPI blob only until migration succeeds
      token: null,
      dpapiProtectedTokenBase64: cfg.dpapiProtectedTokenBase64 ?? null,
      hashedTokens: cfg.hashedTokens.slice(-MAX_PAIRED_DEVICE_TOKENS),
      createdAt: cfg.createdAt,
      revokedAt: cfg.revokedAt,
      allowMobileLanAccess: cfg.allowMobileLanAccess,
      customTunnelUrl: cfg.customTunnelUrl ?? null,
      customWatchlist: cfg.customWatchlist.slice(0, MAX_CUSTOM_WATCHLIST_ENTRIES),
    };
    writeJsonAtomically(this.configPath, diskPayload, 'companion-interop.json');
  }

  public async getPairingInfo(baseUrlOverride?: string): Promise<{
    ok: true;
    nodeId: string;
    label: string;
    active: boolean;
    pairedDeviceCount: number;
    createdAt: string;
    revokedAt: string | null;
    maskedToken: string;
    token: string | null;
    certFingerprintSha256: string;
    defaultBaseUrl: string;
    customTunnelUrl: string | null;
    usesCaSignedTls: boolean;
    listenPort: number;
    mainListenPort: number;
    bindHost: string;
    allowMobileLanAccess: boolean;
    listenerRunning: boolean;
    lanDiscoveryActive: boolean;
    listenerError: string | null;
    pairCode: string | null;
    pairCodeExpiresAtMs: number | null;
    detectedBaseUrls: DetectedCompanionUrl[];
    pairingUri: string | null;
    legacyPairingUri: string | null;
    pairingQrDataUrl: string | null;
  }> {
    const effectivePort = this.getEffectiveCompanionPort();
    const dedicatedRunning = this.isDedicatedListenerRunning();
    const customTunnelUrl = this.config.customTunnelUrl ?? null;
    // M21a: Only advertise LAN/mesh HTTPS URLs when the dedicated HTTPS listener is actually running.
    // L8: Omit the dead cleartext Localhost chip when a Custom HTTPS Tunnel is active and listener is OFF.
    const detectedBaseUrls: DetectedCompanionUrl[] = dedicatedRunning
      ? detectCompanionBaseUrls(effectivePort, null, true, { customTunnelUrl })
      : customTunnelUrl
        ? (() => {
            const norm = normalizeCustomTunnelUrl(customTunnelUrl);
            return norm.ok
              ? [
                  {
                    label: `HTTPS Tunnel (${norm.host})`,
                    url: norm.normalizedUrl,
                    kind: 'tunnel' as const,
                  },
                ]
              : [
                  {
                    label: `Localhost (127.0.0.1:${this.mainListenPort})`,
                    url: `http://127.0.0.1:${this.mainListenPort}`,
                    kind: 'localhost' as const,
                  },
                ];
          })()
        : [
            {
              label: `Localhost (127.0.0.1:${this.mainListenPort})`,
              url: `http://127.0.0.1:${this.mainListenPort}`,
              kind: 'localhost' as const,
            },
          ];
    const preferredUrl =
      detectedBaseUrls[0]?.url || `${dedicatedRunning ? 'https' : 'http'}://127.0.0.1:${effectivePort}`;
    // Reject stale cleartext http:// overrides (e.g. http://127.0.0.1:3000 cached while listener was OFF)
    // whenever the dedicated HTTPS listener or a Custom HTTPS Tunnel is active — Mintlayer AIO unconditionally blocks cleartext http://.
    const effectiveBaseOverride =
      (dedicatedRunning || Boolean(customTunnelUrl)) &&
      typeof baseUrlOverride === 'string' &&
      /^http:\/\//i.test(baseUrlOverride.trim())
        ? undefined
        : baseUrlOverride;
    const cleanBase = sanitizeCompanionBaseUrl(effectiveBaseOverride, preferredUrl, {
      requireHttpsNonLoopback: true,
      allowedCustomTunnelUrl: customTunnelUrl,
    });
    let certFingerprintSha256 = this.readPersistedCertFingerprintOnly() || '';
    if (!certFingerprintSha256) {
      try {
        certFingerprintSha256 = (await this.ensureCompanionTlsIdentityAsync()).fingerprintSha256;
      } catch {
        certFingerprintSha256 = this.readPersistedCertFingerprintOnly() || '';
      }
    }
    const usesCaSignedTls = isCaSignedCompanionOrigin(cleanBase, customTunnelUrl);
    const uriCertPin = usesCaSignedTls ? undefined : certFingerprintSha256;

    const pairCodeObj = this.getActivePairCode();
    // Never embed or re-expose any live mlpo_live_ Bearer token!
    // Pairing URIs carry only a short-lived 3-min single-use bootstrap token (mlpo_pair_...) + TLS leaf cert pin.
    const pairingUri = pairCodeObj
      ? buildPairingUri({
          scheme: 'mintlayeraio',
          baseUrl: cleanBase,
          token: pairCodeObj.bootstrapToken,
          nodeId: this.config.nodeId,
          label: this.config.label,
          certFingerprintSha256: uriCertPin,
        })
      : null;
    const legacyPairingUri = pairCodeObj
      ? buildPairingUri({
          scheme: 'mlsurveillance',
          baseUrl: cleanBase,
          token: pairCodeObj.bootstrapToken,
          nodeId: this.config.nodeId,
          label: this.config.label,
          certFingerprintSha256: uriCertPin,
        })
      : null;
    const pairingQrDataUrl = pairingUri ? await renderQrDataUrlSafe(pairingUri) : null;

    const pairedCount = this.config.hashedTokens.length;
    const active = pairedCount > 0;
    const latestMasked =
      pairedCount > 0
        ? pairedCount === 1
          ? this.config.hashedTokens[0].maskedToken
          : `${this.config.hashedTokens[pairedCount - 1].maskedToken} (+${pairedCount - 1})`
        : this.config.revokedAt
          ? 'Revoked'
          : 'Not Paired';

    return {
      ok: true,
      nodeId: this.config.nodeId,
      label: this.config.label,
      active,
      pairedDeviceCount: pairedCount,
      createdAt: this.config.createdAt,
      revokedAt: this.config.revokedAt,
      maskedToken: latestMasked,
      // Never return any standalone cleartext Bearer token in status snapshots
      token: null,
      certFingerprintSha256,
      defaultBaseUrl: cleanBase,
      customTunnelUrl,
      usesCaSignedTls,
      listenPort: effectivePort,
      mainListenPort: this.mainListenPort,
      bindHost: dedicatedRunning ? '0.0.0.0' : '127.0.0.1',
      allowMobileLanAccess: this.config.allowMobileLanAccess,
      listenerRunning: dedicatedRunning,
      lanDiscoveryActive: this.lanDiscoverySocket !== null,
      listenerError: this.companionListenerError,
      pairCode: pairCodeObj?.code ?? null,
      pairCodeExpiresAtMs: pairCodeObj?.expiresAtMs ?? null,
      detectedBaseUrls,
      pairingUri,
      legacyPairingUri,
      pairingQrDataUrl,
    };
  }

  public async setAllowMobileLanAccess(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    const callGen = ++this.lanAccessToggleGeneration;
    if (enabled) {
      const prevEnabled = this.config.allowMobileLanAccess;
      this.config = {
        ...this.config,
        allowMobileLanAccess: true,
      };
      // M21c: Persist allowMobileLanAccess: true ONLY after the HTTPS listener binds successfully
      const started = await this.startDedicatedCompanionListener();
      if (!started.ok) {
        // H22: Never clobber a newer concurrent toggle call's allowMobileLanAccess state
        if (callGen === this.lanAccessToggleGeneration) {
          this.config = {
            ...this.config,
            allowMobileLanAccess: prevEnabled && this.isDedicatedListenerRunning(),
          };
        }
        return { ok: false, error: started.error };
      }
      if (callGen !== this.lanAccessToggleGeneration) {
        return { ok: false, error: 'Companion listener toggle superseded.' };
      }
      this.saveConfig(this.config);
      if (!this.getActivePairCode()) {
        this.generateOneTimePairCode();
      }
      return { ok: true };
    } else {
      this.config = {
        ...this.config,
        allowMobileLanAccess: false,
      };
      this.stopDedicatedCompanionListener();
      this.activePairCode = null;
      this.pairCodeFailedAttempts = 0;
      this.companionListenerError = null;
      this.saveConfig(this.config);
      return { ok: true };
    }
  }

  public rotateToken(label?: string): void {
    this.config = {
      ...this.config,
      label: label?.trim() ? label.trim().slice(0, 64) : this.config.label,
      token: null,
      dpapiProtectedTokenBase64: null,
      hashedTokens: [],
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    this.activePairCode = null;
    this.pairCodeFailedAttempts = 0;
    this.saveConfig(this.config);
    // Immediately disconnect all live SSE streams so rotated/old tokens cannot remain connected
    this.terminateAllSseClients();
    // Issue a fresh 3-minute one-time pairing bootstrap session so the operator can re-pair immediately
    this.generateOneTimePairCode();
  }

  public revokeToken(): void {
    this.config = {
      ...this.config,
      token: null,
      dpapiProtectedTokenBase64: null,
      hashedTokens: [],
      revokedAt: new Date().toISOString(),
    };
    this.activePairCode = null;
    this.pairCodeFailedAttempts = 0;
    this.saveConfig(this.config);
    this.terminateAllSseClients();
  }

  public handlePairCodeExchange = (
    req: Request,
    res: Response,
    isDedicatedListener = false
  ): void => {
    const proxyCheck = validateCompanionReverseProxyHeaders(
      req.headers.host,
      req.headers,
      this.config.customTunnelUrl ?? null
    );
    if (!proxyCheck.ok) {
      res.status(403).json({
        schema_version: 1,
        ok: false,
        error: proxyCheck.error,
      });
      return;
    }

    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      res.status(415).json({
        schema_version: 1,
        ok: false,
        error: 'Content-Type must be application/json.',
      });
      return;
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    pruneRateLimitMap(this.pairExchangeRateLimits, now);
    const bucket = this.pairExchangeRateLimits.get(ip);
    if (!bucket || now >= bucket.resetAtMs) {
      this.pairExchangeRateLimits.set(ip, { count: 1, resetAtMs: now + 120_000 });
    } else {
      bucket.count += 1;
      if (bucket.count > 5) {
        const retrySec = Math.max(1, Math.ceil((bucket.resetAtMs - now) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        res.status(429).json({
          schema_version: 1,
          ok: false,
          error: 'Too many pairing code attempts. Wait 2 minutes and generate a new code on PC.',
        });
        return;
      }
    }

    const activeCode = this.getActivePairCode();
    const reqBody = (req.body ?? {}) as {
      code?: unknown;
      bootstrap_token?: unknown;
      bootstrapToken?: unknown;
      token?: unknown;
      device_label?: unknown;
      label?: unknown;
    };
    const suppliedCode = String(reqBody.code ?? '')
      .replace(/\D+/g, '')
      .trim();
    const suppliedBootstrap = String(
      reqBody.bootstrap_token ?? reqBody.bootstrapToken ?? reqBody.token ?? ''
    ).trim();

    if (!activeCode) {
      res.status(401).json({
        schema_version: 1,
        ok: false,
        error: 'No active pairing code on ML-PoolOps. Click "New 6-Digit Code" on your PC.',
      });
      return;
    }

    const timingSafeMatch = (expected: string, supplied: string): boolean => {
      if (!expected || !supplied) return false;
      const expectedBuf = Buffer.from(expected, 'utf8');
      const suppliedBuf = Buffer.from(supplied, 'utf8');
      if (expectedBuf.length !== suppliedBuf.length) return false;
      return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
    };

    const matchedCode = suppliedCode.length > 0 && timingSafeMatch(activeCode.code, suppliedCode);
    const matchedBootstrap =
      suppliedBootstrap.length > 0 && timingSafeMatch(activeCode.bootstrapToken, suppliedBootstrap);

    if (!matchedCode && !matchedBootstrap) {
      this.pairCodeFailedAttempts += 1;
      if (this.pairCodeFailedAttempts >= MAX_PAIR_CODE_GLOBAL_FAILURES) {
        this.activePairCode = null;
        this.pairCodeFailedAttempts = 0;
        res.status(401).json({
          schema_version: 1,
          ok: false,
          error: 'Pairing code invalidated after too many failed attempts. Generate a new 6-digit code on ML-PoolOps.',
        });
        return;
      }
      res.status(401).json({
        schema_version: 1,
        ok: false,
        error: 'Incorrect pairing code or bootstrap token.',
      });
      return;
    }

    // Consume single-use bootstrap credential immediately and mint a per-device read:telemetry token
    this.activePairCode = null;
    this.pairCodeFailedAttempts = 0;

    const issuedToken = generateCompanionToken();
    const deviceLabelRaw =
      typeof reqBody.device_label === 'string'
        ? reqBody.device_label
        : typeof reqBody.label === 'string'
          ? reqBody.label
          : String(req.headers['x-poolops-client'] || 'Mintlayer AIO');
    const sanitizedDeviceLabel =
      deviceLabelRaw
        .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
        .trim()
        .slice(0, 64) || 'Mintlayer AIO';
    const deviceRecord: PersistedHashedCompanionDeviceToken = {
      id: crypto.randomUUID(),
      tokenHashSha256: sha256Hex(issuedToken),
      maskedToken: maskTokenFingerprint(sha256Hex(issuedToken)),
      scope: 'read:telemetry',
      label: sanitizedDeviceLabel,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };

    const combinedTokens = [...this.config.hashedTokens, deviceRecord];
    const evictedCount = Math.max(0, combinedTokens.length - MAX_PAIRED_DEVICE_TOKENS);
    const evictedHashes = new Set<string>(
      combinedTokens.slice(0, evictedCount).map((t) => t.tokenHashSha256)
    );
    const retainedTokens = combinedTokens.slice(-MAX_PAIRED_DEVICE_TOKENS);

    this.config = {
      ...this.config,
      token: null,
      dpapiProtectedTokenBase64: this.config.dpapiProtectedTokenBase64 ?? null,
      hashedTokens: retainedTokens,
      revokedAt: null,
    };
    this.saveConfig(this.config);
    // M22: Immediately close active SSE streams owned by any evicted oldest device token
    this.terminateSseClientsForTokenHashes(evictedHashes);

    const customTunnelUrl = this.config.customTunnelUrl ?? null;
    const hostHeader = String(req.headers.host || '').trim();
    const isEncryptedSocket =
      isDedicatedListener ||
      req.secure ||
      Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    const isTsHost = (() => {
      try {
        return hostHeader ? TAILSCALE_DNS_RE.test(new URL(`https://${hostHeader}`).hostname.toLowerCase()) : false;
      } catch {
        return false;
      }
    })();
    const isLoopbackHost = isLoopbackHostHeader(hostHeader);
    // Never downgrade *.ts.net (behind tailscale serve TLS), custom HTTPS tunnels, or non-loopback hosts to cleartext http://
    const proto = isEncryptedSocket || isTsHost || !isLoopbackHost ? 'https' : 'http';
    const fallbackBase =
      this.getPreferredExternalBaseUrl() ||
      `${this.isDedicatedListenerRunning() ? 'https' : 'http'}://127.0.0.1:${this.getEffectiveCompanionPort()}`;
    const hasLoopbackProxyHeaders =
      Boolean(customTunnelUrl) &&
      isLoopbackHost &&
      isLoopbackRemoteAddress(req.socket?.remoteAddress) &&
      hasReverseProxyForwardingHeaders(req.headers) &&
      !hasExplicitCleartextForwardedProto(req.headers);
    const resolvedBase =
      hasLoopbackProxyHeaders && customTunnelUrl
        ? customTunnelUrl
        : sanitizeCompanionBaseUrl(hostHeader ? `${proto}://${hostHeader}` : undefined, fallbackBase, {
            requireHttpsNonLoopback: true,
            allowedCustomTunnelUrl: customTunnelUrl,
          });

    const isCaSignedOrigin = isCaSignedCompanionOrigin(resolvedBase, customTunnelUrl);
    const includeSelfSignedPin = !isCaSignedOrigin;
    const certFp = includeSelfSignedPin ? this.getCertFingerprintSha256() : '';

    res.json({
      schema_version: 1,
      ok: true,
      node_id: this.config.nodeId,
      label: this.config.label,
      token: issuedToken,
      scope: 'read:telemetry',
      base_url: resolvedBase,
      ...(certFp ? { cert_fingerprint_sha256: certFp, fp: certFp } : {}),
    });
  };

  public verifyBearerAuth = (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const authHeader = String(req.headers.authorization || '').trim();
    const supplied = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';

    // H1: Authenticate Bearer token hash FIRST before checking rate limits so unauthenticated
    // loopback tunnel floods can NEVER exhaust paired phones' rate-limit buckets or block broadcasts.
    let matchedRecord: PersistedHashedCompanionDeviceToken | null = null;
    if (this.config.hashedTokens.length > 0 && supplied) {
      const suppliedHashBuf = crypto.createHash('sha256').update(supplied, 'utf8').digest();
      for (const entry of this.config.hashedTokens) {
        const expectedBuf = Buffer.from(entry.tokenHashSha256, 'hex');
        if (expectedBuf.length === 32 && crypto.timingSafeEqual(expectedBuf, suppliedHashBuf)) {
          matchedRecord = entry;
        }
      }
    }

    if (!matchedRecord) {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      pruneRateLimitMap(this.unauthRateLimits, now);
      const unauthBucket = this.unauthRateLimits.get(ip);
      if (!unauthBucket || now >= unauthBucket.resetAtMs) {
        this.unauthRateLimits.set(ip, { count: 1, resetAtMs: now + 60_000 });
      } else {
        unauthBucket.count += 1;
        if (unauthBucket.count > 120) {
          const retrySec = Math.max(1, Math.ceil((unauthBucket.resetAtMs - now) / 1000));
          res.setHeader('Retry-After', String(retrySec));
          res.status(429).json({
            schema_version: 1,
            error: 'Rate limit exceeded for unauthenticated requests on /api/poolops/v1.',
            retry_after_seconds: retrySec,
          });
          return;
        }
      }
      if (this.config.hashedTokens.length === 0 || !supplied) {
        res.status(401).json({
          schema_version: 1,
          error: 'Unauthorized. Provide a valid ML-PoolOps Bearer token.',
        });
        return;
      }
      res.status(401).json({
        schema_version: 1,
        error: 'Bearer token is invalid or has been revoked.',
      });
      return;
    }

    // Per-device rate limit keyed by paired tokenHashSha256 (120 req / 60s)
    pruneRateLimitMap(this.rateLimits, now);
    const tokenBucket = this.rateLimits.get(matchedRecord.tokenHashSha256);
    if (!tokenBucket || now >= tokenBucket.resetAtMs) {
      this.rateLimits.set(matchedRecord.tokenHashSha256, { count: 1, resetAtMs: now + 60_000 });
    } else {
      tokenBucket.count += 1;
      if (tokenBucket.count > 120) {
        const retrySec = Math.max(1, Math.ceil((tokenBucket.resetAtMs - now) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        res.status(429).json({
          schema_version: 1,
          error: 'Rate limit exceeded for /api/poolops/v1.',
          retry_after_seconds: retrySec,
        });
        return;
      }
    }

    // L4: Record lastUsedAt on verified paired device token (disk persistence throttled to 60s)
    matchedRecord.lastUsedAt = new Date(now).toISOString();
    if (now - this.lastTokenUsagePersistMs >= 60_000) {
      this.lastTokenUsagePersistMs = now;
      try {
        this.saveConfig(this.config);
      } catch {
        // non-fatal
      }
    }

    res.locals.companionToken = matchedRecord;
    next();
  };

  public mountPoolOpsV1Endpoints(targetApp: Express, isDedicatedListener = false): void {
    // Reject browser cross-origin / fetch-metadata requests on all /api/poolops/v1/* endpoints
    // (native mobile clients like Mintlayer AIO OkHttp do not send Origin or Sec-Fetch-Site headers)
    targetApp.use('/api/poolops/v1', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        res.status(403).json({
          schema_version: 1,
          ok: false,
          error: 'Browser Origin / Sec-Fetch-Site requests are forbidden on /api/poolops/v1.',
        });
        return;
      }
      next();
    });

    // 1-time 6-digit code / QR bootstrap exchange (unauthenticated, strictly rate-limited 5 tries / 2 min)
    targetApp.post('/api/poolops/v1/pair/exchange', (req, res) => {
      this.handlePairCodeExchange(req, res, isDedicatedListener);
    });

    // All telemetry, watchlist, and cold-decommission routes require scoped Bearer auth
    targetApp.use('/api/poolops/v1', (req, res, next) => {
      if (req.path === '/pair/exchange') {
        next();
        return;
      }
      this.verifyBearerAuth(req, res, next);
    });

    targetApp.get('/api/poolops/v1/health', (_req, res) => {
      res.json(this.buildHealthPayload());
    });

    targetApp.get('/api/poolops/v1/pools', (_req, res) => {
      res.json(this.buildPoolsPayload());
    });

    targetApp.get('/api/poolops/v1/events/stream', (req, res) => {
      this.handleSseStream(req, res, isDedicatedListener);
    });

    targetApp.get('/api/poolops/v1/watchlist', (_req, res) => {
      res.json(this.buildWatchlistBundle());
    });

    // Enforce strictly read-only read:telemetry scope on paired mobile tokens
    targetApp.post('/api/poolops/v1/watchlist/import', (_req, res) => {
      res.status(403).json({
        schema_version: 1,
        ok: false,
        error:
          'Companion Bearer token scope is strictly read:telemetry (read-only). Mutating watchlist imports are disabled.',
      });
    });

    targetApp.post('/api/poolops/v1/cold-decommission/broadcast', async (req, res) => {
      try {
        // M22: Strict dedicated rate limiter (5 attempts / 5 min) separate from general 120 req/min telemetry bucket
        const tokenRecord = res.locals.companionToken as
          | PersistedHashedCompanionDeviceToken
          | undefined;
        const rateKey =
          tokenRecord?.tokenHashSha256 || req.ip || req.socket.remoteAddress || 'unknown';
        const now = Date.now();
        pruneRateLimitMap(this.coldDecommBroadcastRateLimits, now);
        const bcBucket = this.coldDecommBroadcastRateLimits.get(rateKey);
        if (!bcBucket || now >= bcBucket.resetAtMs) {
          this.coldDecommBroadcastRateLimits.set(rateKey, {
            count: 1,
            resetAtMs: now + COLD_DECOMM_BROADCAST_WINDOW_MS,
          });
        } else {
          bcBucket.count += 1;
          if (bcBucket.count > COLD_DECOMM_BROADCAST_MAX_PER_WINDOW) {
            const retrySec = Math.max(1, Math.ceil((bcBucket.resetAtMs - now) / 1000));
            res.setHeader('Retry-After', String(retrySec));
            res.status(429).json({
              schema_version: 1,
              ok: false,
              error:
                'Too many cold-decommission broadcast attempts. Wait 5 minutes before retrying.',
              retry_after_seconds: retrySec,
            });
            return;
          }
        }

        const body = (req.body ?? {}) as {
          signed_tx_hex?: unknown;
          signedTxHex?: unknown;
          expectedPoolId?: unknown;
          expected_pool_id?: unknown;
          pool_id?: unknown;
          poolId?: unknown;
          broadcast_nonce?: unknown;
          broadcastNonce?: unknown;
          nonce?: unknown;
        };
        const headerNonce = String(req.headers['x-poolops-decommission-nonce'] || '').trim();
        const bodyNonce = String(
          body.broadcast_nonce ?? body.broadcastNonce ?? body.nonce ?? ''
        ).trim();
        const broadcastNonce = headerNonce || bodyNonce;
        if (!broadcastNonce || !BROADCAST_NONCE_RE.test(broadcastNonce)) {
          res.status(403).json({
            schema_version: 1,
            ok: false,
            error:
              'Missing or invalid single-use cold-decommission broadcast nonce (X-PoolOps-Decommission-Nonce / broadcast_nonce). Read-only telemetry tokens cannot broadcast transactions alone.',
          });
          return;
        }
        const rawHex = String(body.signed_tx_hex ?? body.signedTxHex ?? '')
          .trim()
          .replace(/^0x/i, '');
        if (
          rawHex.length < 20 ||
          rawHex.length > MAX_SIGNED_TX_HEX_LEN ||
          rawHex.length % 2 !== 0 ||
          !/^[0-9a-fA-F]+$/.test(rawHex)
        ) {
          res.status(400).json({
            schema_version: 1,
            ok: false,
            error:
              'Signed transaction must be an even-length hexadecimal string (20 to 200,000 chars).',
          });
          return;
        }
        const expectedPoolIdRaw =
          body.expectedPoolId ?? body.expected_pool_id ?? body.poolId ?? body.pool_id;
        const expectedPoolId =
          typeof expectedPoolIdRaw === 'string' && expectedPoolIdRaw.trim()
            ? expectedPoolIdRaw.trim()
            : undefined;
        const result = await this.engine.broadcastSignedTransaction(rawHex, {
          expectedPoolId,
          requirePendingMatch: true,
          broadcastNonce,
          requireBroadcastNonce: true,
        });
        if (!result.ok) {
          const errStr = sanitizeCompanionErrorMessage(
            result.error,
            'Cold-decommission broadcast rejected.'
          );
          const status = /nonce/i.test(errStr) ? 403 : 400;
          res.status(status).json({ schema_version: 1, ok: false, error: errStr });
          return;
        }
        res.json({ schema_version: 1, ...result });
      } catch {
        res.status(500).json({
          schema_version: 1,
          ok: false,
          error: 'Cold-decommission broadcast failed unexpectedly.',
        });
      }
    });
  }

  public buildHealthPayload(): Record<string, unknown> {
    const st: OrchestratorState = this.engine.getState();
    const nowMs = Date.now();
    const dt = st.dashboardTelemetry;
    const rg = st.resourceGuard;

    const nodeDaemonReachable = Boolean(dt.nodeHealth.nodeDaemonReachable);
    const walletDaemonReachable = Boolean(
      dt.nodeHealth.walletDaemonReachable || st.liveDaemonWallet.daemonReachable
    );
    const nodeRunning = nodeDaemonReachable || walletDaemonReachable;

    const rawSyncPct = st.sharedNodeDaemon.syncProgressPct;
    const syncPct = nodeDaemonReachable ? rawSyncPct : 0;
    const isIbd =
      dt.nodeHealth.isInitialBlockDownload !== null
        ? dt.nodeHealth.isInitialBlockDownload
        : !nodeDaemonReachable;
    const isSynced = nodeDaemonReachable && isIbd === false && syncPct >= 99.5;

    const peerCount = nodeDaemonReachable
      ? (st.watchdogStatus.peerCount ?? st.safeguards.peerFirewall.activePeerCount ?? 0)
      : 0;
    const bestHeight =
      dt.networkPulse.currentHeight || st.benchmark.liveChainHeight || st.sharedNodeDaemon.chainHeight || 0;
    const activePoolsOperated = st.pools.filter(
      (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
    ).length;
    const livePoolsNeedingSigning = st.pools.filter(
      (p) =>
        p.state !== 'CREATING_POOL' &&
        p.state !== 'SWEPT_COMPLETE' &&
        p.state !== 'UNBONDING_LOCK' &&
        p.state !== 'DECOMMISSIONING'
    ).length;
    // Fail closed: never report "Wallet Unlocked" to mobile Companion when wallet-rpc-daemon is offline or has no wallet loaded
    const walletLocked =
      Boolean(st.liveDaemonWallet.walletLocked) ||
      !walletDaemonReachable ||
      st.liveDaemonWallet.walletOpen === false;
    const stakingEnabled =
      walletDaemonReachable &&
      st.liveDaemonWallet.stakingStatus === 'staking' &&
      !walletLocked &&
      activePoolsOperated > 0;
    // M23: Sum expected 7d blocks ONLY across active staking pools (never inactive/unbonding/decommissioned pools)
    const totalStakeMl = st.pools
      .filter((p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD')
      .reduce((acc, p) => acc + (p.effectiveBalanceMl || 0), 0);
    const networkStakeMl = st.benchmark.liveNetworkStakeMl || NETWORK_STAKE_FALLBACK_ML;
    const expectedBlocks7d =
      networkStakeMl > 0
        ? Number(((totalStakeMl / networkStakeMl) * (7 * 720)).toFixed(2))
        : 0;
    const tipLagSeconds = isSynced ? 0 : Math.max(30, Math.round((100 - syncPct) * 6));
    const lowPeers = peerCount < st.safeguards.peerFirewall.minHealthyPeers;
    const clockDriftWarn = st.safeguards.clockDrift.alertActive;
    const diskBrake = st.resourceGuard.lowDiskBrake.emergencyBrakeActive;

    let status: 'HEALTHY' | 'SYNCING' | 'DEGRADED' | 'STAKING_PAUSED' | 'OFFLINE' = 'HEALTHY';
    if (!nodeRunning) {
      status = 'OFFLINE';
    } else if (!isSynced) {
      status = 'SYNCING';
    } else if ((walletLocked || !stakingEnabled) && livePoolsNeedingSigning > 0) {
      status = 'STAKING_PAUSED';
    } else if (walletLocked || lowPeers || clockDriftWarn || diskBrake) {
      status = 'DEGRADED';
    }

    const walletLiquidMl = st.liveDaemonWallet.confirmedSpendableMl || 0;
    const walletPendingRewardsMl = st.pools.reduce(
      (acc, p) => acc + (p.selfDelegation?.pendingRewardsMl || 0),
      0
    );
    const parsedLastBlockMs = dt.networkPulse.lastBlockTimestamp
      ? Date.parse(dt.networkPulse.lastBlockTimestamp)
      : NaN;
    const bestBlockTimestampSec = Number.isFinite(parsedLastBlockMs)
      ? Math.floor(parsedLastBlockMs / 1000)
      : Math.floor(nowMs / 1000) - tipLagSeconds;

    const rawNodeVer = (st.sharedNodeDaemon.version || '').trim();
    const nodeVersion = /^mintlayer-core\b/i.test(rawNodeVer)
      ? rawNodeVer
      : `mintlayer-core ${rawNodeVer || 'unknown'}`;
    const indexerTotalPools = Math.max(
      dt.rpcIndexer.indexerTotalTrackedPools,
      dt.rpcIndexer.indexerFreshPoolCount + dt.rpcIndexer.indexerStalePoolCount
    );

    const onChainLastBlock = this.engine.getLastCreatedBlockInfo?.() ?? {
      height: null,
      estimatedAtMs: null,
    };
    const onChainLastH = onChainLastBlock.height ?? 0;
    const effectiveLastBlockHeight = Math.max(this.lastBlockProducedHeight, onChainLastH);
    const effectiveLastBlockAtMs =
      onChainLastH > this.lastBlockProducedHeight
        ? (onChainLastBlock.estimatedAtMs ?? this.lastBlockProducedAtMs)
        : this.lastBlockProducedAtMs > 0
          ? this.lastBlockProducedAtMs
          : (onChainLastBlock.estimatedAtMs ?? 0);

    return {
      schema_version: 1,
      timestamp_ms: nowMs,
      node_id: this.config.nodeId,
      network: 'mainnet',
      node_version: nodeVersion,
      poolops_version: `v${readPoolOpsPackageVersion()}`,
      sync: {
        is_synced: isSynced,
        sync_progress_pct: Number(syncPct.toFixed(2)),
        is_initial_block_download: isIbd,
        best_block_height: bestHeight,
        best_block_id: '',
        best_block_timestamp_sec: bestBlockTimestampSec,
        tip_lag_seconds: tipLagSeconds,
        peer_count: peerCount,
      },
      staking: {
        staking_enabled: stakingEnabled,
        active_pools_operated: activePoolsOperated,
        wallet_locked: walletLocked,
        last_block_produced_height: effectiveLastBlockHeight,
        last_block_produced_at_ms: effectiveLastBlockAtMs,
        blocks_produced_24h: dt.fleetYield.blocks24h,
        blocks_produced_7d: dt.fleetYield.blocks7d,
        blocks_produced_30d: dt.fleetYield.blocks30d,
        expected_blocks_7d: expectedBlocks7d,
        uptime_seconds: dt.nodeHealth.uptimeSeconds || Math.floor((nowMs - this.startedAtMs) / 1000),
      },
      telemetry: {
        node_daemon_reachable: nodeDaemonReachable,
        wallet_daemon_reachable: walletDaemonReachable,
        wallet_liquid_ml: Number(walletLiquidMl.toFixed(4)),
        wallet_pending_rewards_ml: Number(walletPendingRewardsMl.toFixed(4)),
        network_pulse: {
          current_height: dt.networkPulse.currentHeight || bestHeight,
          target_block_time_sec: dt.networkPulse.targetBlockTimeSeconds,
          observed_avg_block_time_sec: dt.networkPulse.observedAvgBlockTimeSeconds,
          last_block_timestamp: dt.networkPulse.lastBlockTimestamp,
          sample_count: dt.networkPulse.sampleCount,
        },
        fleet_yield: {
          active_pool_count: dt.fleetYield.activePoolCount,
          total_pledge_ml: dt.fleetYield.totalPledgeMl,
          total_delegated_ml: Number(
            (dt.fleetYield.totalSelfDelegatedMl + dt.fleetYield.totalExternalDelegatedMl).toFixed(4)
          ),
          total_fleet_stake_ml: dt.fleetYield.totalFleetStakeMl,
          blocks_24h: dt.fleetYield.blocks24h,
          blocks_7d: dt.fleetYield.blocks7d,
          blocks_30d: dt.fleetYield.blocks30d,
          est_daily_yield_ml: dt.fleetYield.estDailyYieldMl,
          est_monthly_yield_ml: dt.fleetYield.estMonthlyYieldMl,
        },
        harvest_queue: {
          eligible_pool_count: dt.harvestQueue.eligiblePoolCount,
          next_batch_count: dt.harvestQueue.nextBatchCount,
          remaining_after_next_batch: dt.harvestQueue.remainingAfterNextBatch,
          in_mempool_cooldown_count: dt.harvestQueue.inMempoolCooldownCount,
          max_per_tick: dt.harvestQueue.maxPerTick,
          last_harvest_at: dt.harvestQueue.lastHarvestAt,
          total_auto_harvested_ml: dt.harvestQueue.totalAutoHarvestedMl,
          next_autopilot_sync_in_sec: dt.harvestQueue.nextAutopilotSyncInSeconds,
        },
        reward_strategy: (() => {
          const rs = st.rewardStrategy;
          const flow =
            rs.autoFillFlow ??
            computeAutoFillRedistributionFlow({
              pools: st.pools,
              taxLedger: st.taxLedger,
              unbondingLocks: st.unbondingLocks,
              mainWalletDepositAddress: st.vault.mainWalletDepositAddress,
              confirmedSpendableMl: walletLiquidMl,
              persistedAutoFillTotalStakedMl: rs.autoFillTotalStakedMl,
              persistedAutoFillLastStakedAt: rs.autoFillLastStakedAt,
              activeTargetPoolId: rs.autoFillActivePoolId,
            });
          return {
            mode: rs.mode,
            launch_behavior: rs.launchBehavior,
            auto_fill_phase: rs.autoFillPhase,
            auto_fill_pool_selection: rs.autoFillPoolSelection,
            auto_fill_target_saturation_pct: Number((rs.autoFillTargetSaturationPct || 100).toFixed(2)),
            auto_fill_target_cap_ml: Number((rs.autoFillTargetCapMl || 0).toFixed(4)),
            auto_fill_active_pool_id: rs.autoFillActivePoolId || '',
            auto_fill_active_pool_label: rs.autoFillActivePoolLabel || '',
            auto_fill_active_pool_saturation_pct:
              typeof rs.autoFillActivePoolSaturationPct === 'number' &&
              Number.isFinite(rs.autoFillActivePoolSaturationPct)
                ? Number(rs.autoFillActivePoolSaturationPct.toFixed(2))
                : null,
            auto_fill_remaining_to_target_ml: Number((rs.autoFillRemainingToTargetMl || 0).toFixed(4)),
            auto_fill_total_fleet_remaining_ml: Number((rs.autoFillTotalFleetRemainingMl || 0).toFixed(4)),
            auto_fill_min_batch_ml: Number((rs.autoFillMinBatchMl || 0).toFixed(4)),
            harvest_threshold_ml: Number((rs.harvestThresholdMl || 0).toFixed(4)),
            auto_fill_total_staked_ml: flow.totalAutoFilledMl,
            auto_fill_last_staked_at: flow.lastAutoFillAt,
            auto_fill_status_summary: rs.autoFillStatusSummary || '',
            auto_trim_enabled: Boolean(rs.autoTrimExcessSelfDelegationEnabled),
            auto_trim_threshold_ml: Number((rs.autoTrimThresholdMl || 0).toFixed(4)),
            auto_trim_total_trimmed_ml: Number((rs.autoTrimTotalTrimmedMl || 0).toFixed(4)),
            auto_trim_last_trimmed_at: rs.autoTrimLastTrimmedAt || null,
            next_pool_number: rs.nextPoolNumber,
            next_pool_reserve_ml: Number((rs.nextPoolReserveMl || 0).toFixed(4)),
            next_pool_required_ml: Number((rs.nextPoolRequiredMl || 0).toFixed(4)),
            next_pool_progress_pct: Number((rs.nextPoolProgressPct || 0).toFixed(2)),
            ready_to_launch_pool: Boolean(rs.readyToLaunchPool),
            staging_spendable_ml: flow.spendableStagingMl,
            flow_harvested_out_ml: flow.totalHarvestedToStagingMl,
            flow_harvested_out_count: flow.harvestedToStagingCount,
            flow_last_harvest_out_at: flow.lastHarvestToStagingAt,
            flow_maturing_harvest_ml: flow.maturingHarvestMl,
            flow_maturing_harvest_count: flow.maturingHarvestCount,
            flow_next_maturing_blocks: flow.nextMaturingHarvestBlocks,
            flow_auto_filled_in_ml: flow.totalAutoFilledMl,
            flow_auto_filled_in_count: flow.autoFillStakeCount,
            flow_recent_transfers: flow.recentTransfers.slice(0, 10).map((tx) => ({
              id: tx.id,
              timestamp: tx.timestamp,
              direction: tx.direction,
              pool_label: tx.poolLabel,
              amount_ml: tx.mlAmount,
              tx_hash: tx.txHash,
            })),
          };
        })(),
        rpc_indexer: {
          wallet_rpc_last_latency_ms: dt.rpcIndexer.walletRpcLastLatencyMs,
          wallet_rpc_avg_latency_ms: dt.rpcIndexer.walletRpcAvgLatencyMs,
          wallet_rpc_error_count: dt.rpcIndexer.walletRpcErrorCount,
          node_rpc_last_latency_ms: dt.rpcIndexer.nodeRpcLastLatencyMs,
          indexer_fresh_pools: dt.rpcIndexer.indexerFreshPoolCount,
          indexer_stale_pools: dt.rpcIndexer.indexerStalePoolCount,
          indexer_total_pools: indexerTotalPools,
          indexer_429_count: dt.rpcIndexer.indexer429Count,
          indexer_error_count: dt.rpcIndexer.indexerErrorCount,
        },
        pc_safety: {
          active_tier: rg.hardwareLimit.activeTier,
          active_pools: rg.hardwareLimit.currentActivePools,
          max_safe_pools: rg.hardwareLimit.maxSafePools,
          global_hard_cap: rg.hardwareLimit.globalHardCapPools,
          ram_used_pct: rg.metrics.ramUsedPct,
          ram_used_gb: rg.metrics.ramUsedGb,
          ram_total_gb: rg.metrics.ramTotalGb,
          ram_pressure_gate_pct: rg.hardwareLimit.liveRamPressureBrakePct,
          ram_pressure_blocked: rg.hardwareLimit.liveRamPressureBlocked,
          ssd_free_gb: rg.metrics.ssdFreeGb,
          low_disk_brake_active: rg.lowDiskBrake.emergencyBrakeActive,
          low_disk_threshold_gb: rg.lowDiskBrake.emergencyThresholdGb,
        },
        anomalies: dt.anomalies.slice(0, 8).map((a) => ({
          id: a.id,
          severity: a.severity,
          title: a.title,
          detail: a.detail,
          pool_id: a.poolId || '',
        })),
        core_upgrade: (() => {
          const cu = st.configSync?.coreUpdater;
          const readiness = cu?.v150UpgradeReadiness;
          const compat = cu?.coreCompatibility;
          const installedVer = cu?.installedVersion ?? rawNodeVer;
          const upgradeRequired = readiness?.upgradeRequired ?? false;
          const isV150Compat = readiness?.isCoreV150OrNewer ?? true;
          const isV151OrNewer = isCoreV151OrNewer(installedVer) && !cu?.daemonVersionSkewCritical;
          const isV152OrNewer = isCoreV152OrNewer(installedVer) && !cu?.daemonVersionSkewCritical;
          const isV153OrNewer = isCoreV153OrNewer(installedVer) && !cu?.daemonVersionSkewCritical;
          const skewDetected = cu?.daemonVersionSkewDetected ?? false;
          const skewCritical = cu?.daemonVersionSkewCritical ?? false;
          const recommendedVer = readiness?.recommendedVersion ?? RECOMMENDED_CORE_VERSION;
          // Backwards-compatible target_version for shipped Mintlayer AIO builds:
          // preserve the installed compatible patch floor ('v1.5.0', 'v1.5.1', or 'v1.5.2') when below
          // 'v1.5.3' so older AIO clients never mislabel an older patch node as "CORE v1.5.3 READY".
          const targetVer =
            readiness?.targetVersion ??
            (!upgradeRequired && isV150Compat && !isV153OrNewer
              ? isV152OrNewer
                ? MINTLAYER_CORE_V152_VERSION
                : isV151OrNewer
                  ? MINTLAYER_CORE_V151_VERSION
                  : MINTLAYER_CORE_V150_VERSION
              : recommendedVer);
          const headline = readiness?.headline ?? '';
          const detail = readiness?.detail ?? '';
          const warning =
            cu?.daemonVersionSkewWarning ||
            (compat?.requiresPoolOpsUpdate ? compat.detail : '') ||
            (upgradeRequired ? detail : '');
          const explicitStatus = skewCritical
            ? 'ACTION NEEDED — DAEMON VERSION MISMATCH'
            : compat?.status === 'prerelease_blocked'
              ? 'ACTION NEEDED — PRE-RELEASE CORE BLOCKED'
              : compat?.status === 'unsupported_newer_core'
                ? 'ACTION NEEDED — UPDATE ML-POOLOPS FIRST'
                : upgradeRequired
                  ? `UPGRADE REQUIRED (${recommendedVer})`
                  : isV153OrNewer
                    ? `CORE ${installedVer} READY`
                    : `CORE ${installedVer} COMPATIBLE (${recommendedVer} AVAILABLE)`;
          return {
            installed_version: installedVer,
            node_daemon_version: cu?.nodeDaemonVersion ?? null,
            wallet_daemon_version: cu?.walletDaemonVersion ?? null,
            target_version: targetVer,
            recommended_version: recommendedVer,
            status: explicitStatus,
            activation_block_height: readiness?.activationBlockHeight ?? 806_500,
            blocks_remaining: readiness?.blocksRemaining ?? null,
            upgrade_required: upgradeRequired,
            is_core_v150_compatible: isV150Compat,
            supported_core_range: cu?.supportedCoreRangeLabel ?? SUPPORTED_CORE_RANGE_LABEL,
            compatibility_status: compat?.status ?? 'compatible',
            requires_poolops_update: compat?.requiresPoolOpsUpdate ?? false,
            daemon_version_skew: skewDetected,
            daemon_version_skew_critical: skewCritical,
            headline,
            detail,
            warning,
          };
        })(),
      },
      status,
    };
  }

  public buildPoolsPayload(): Record<string, unknown> {
    const st = this.engine.getState();
    const nowMs = Date.now();
    const dt = st.dashboardTelemetry;
    const nodeDaemonReachable = Boolean(dt.nodeHealth.nodeDaemonReachable);
    const rawSyncPct = st.sharedNodeDaemon.syncProgressPct;
    const syncPct = nodeDaemonReachable ? rawSyncPct : 0;
    const isIbd =
      dt.nodeHealth.isInitialBlockDownload !== null
        ? dt.nodeHealth.isInitialBlockDownload
        : !nodeDaemonReachable;
    const isSynced = nodeDaemonReachable && isIbd === false && syncPct >= 99.5;
    const peerCount = nodeDaemonReachable
      ? (st.watchdogStatus.peerCount ?? st.safeguards.peerFirewall.activePeerCount ?? 0)
      : 0;
    const lowPeers = peerCount < st.safeguards.peerFirewall.minHealthyPeers;
    const benchHeight =
      typeof st.benchmark.liveChainHeight === 'number' &&
      Number.isFinite(st.benchmark.liveChainHeight) &&
      st.benchmark.liveChainHeight > 0
        ? Math.round(st.benchmark.liveChainHeight)
        : 0;
    const indexerHeight =
      typeof st.configSync?.indexer?.liveChainHeight === 'number' &&
      Number.isFinite(st.configSync.indexer.liveChainHeight) &&
      st.configSync.indexer.liveChainHeight > 0
        ? Math.round(st.configSync.indexer.liveChainHeight)
        : 0;
    const nodeHeight =
      typeof st.sharedNodeDaemon.chainHeight === 'number' &&
      Number.isFinite(st.sharedNodeDaemon.chainHeight) &&
      st.sharedNodeDaemon.chainHeight > 0
        ? Math.round(st.sharedNodeDaemon.chainHeight)
        : 0;
    const activeHeight = Math.max(benchHeight, indexerHeight, nodeHeight);
    // Anchor multi-day unbonding maturity ETAs (and Companion /pools block-time multiplier) to Mintlayer's
    // protocol target (120s/block): difficulty retargeting pulls long-horizon block production back to 120s,
    // whereas extrapolating a short-term observed streak across thousands of blocks skews ETAs by days.
    const rawTargetBlockSec = dt.networkPulse.targetBlockTimeSeconds;
    const effectiveBlockTimeSec =
      typeof rawTargetBlockSec === 'number' &&
      Number.isFinite(rawTargetBlockSec) &&
      rawTargetBlockSec >= 30 &&
      rawTargetBlockSec <= 600
        ? rawTargetBlockSec
        : 120;
    const blockSubsidyMl = getBlockRewardMl(activeHeight);
    // Report the actual staking operator address (hot staking key), NEVER mainWalletDepositAddress (harvest payout destination)
    const harvestDestLower = (st.vault.mainWalletDepositAddress || '').trim().toLowerCase();
    const rawOperatorAddress = st.liveDaemonWallet.primaryDepositAddress || '';
    const operatorAddress =
      rawOperatorAddress && rawOperatorAddress.trim().toLowerCase() !== harvestDestLower
        ? rawOperatorAddress.trim()
        : '';

    // M23: Read actual per-pool windowed created-block counts from staking_list_created_block_ids[_paginated]
    // plus 24h harvest ledger totals so Companion reflects real per-pool block production without stake-share rounding.
    const perPoolBlockWindows = this.engine.getPerPoolBlockWindows?.() ?? null;
    const cut24hMs = nowMs - 86_400_000;
    const harvest24hByPoolLabel = new Map<string, number>();
    for (const ev of st.taxLedger || []) {
      if (ev.eventType !== 'reward_harvest' || ev.unit !== 'ML') continue;
      const ts = Date.parse(ev.timestamp);
      if (!Number.isFinite(ts) || ts < cut24hMs) continue;
      const key = (ev.poolLabel || '').trim().toLowerCase();
      if (!key) continue;
      harvest24hByPoolLabel.set(key, (harvest24hByPoolLabel.get(key) ?? 0) + (ev.mlAmount || 0));
    }

    const rsForPools = st.rewardStrategy;
    const poolFlowSummary =
      rsForPools.autoFillFlow ??
      computeAutoFillRedistributionFlow({
        pools: st.pools,
        taxLedger: st.taxLedger,
        unbondingLocks: st.unbondingLocks,
        mainWalletDepositAddress: st.vault.mainWalletDepositAddress,
        confirmedSpendableMl: st.liveDaemonWallet.confirmedSpendableMl || 0,
        persistedAutoFillTotalStakedMl: rsForPools.autoFillTotalStakedMl,
        persistedAutoFillLastStakedAt: rsForPools.autoFillLastStakedAt,
        activeTargetPoolId: rsForPools.autoFillActivePoolId,
      });
    const poolFlowById = new Map<string, (typeof poolFlowSummary.perPool)[number]>();
    for (const item of poolFlowSummary.perPool) {
      if (item.poolAddress) poolFlowById.set(item.poolAddress.trim().toLowerCase(), item);
      if (item.poolId) poolFlowById.set(item.poolId.trim().toLowerCase(), item);
    }

    const pools = st.pools.map((p: StakingPool) => {
      const isDecomm =
        p.state === 'DECOMMISSIONING' ||
        p.state === 'UNBONDING_LOCK' ||
        p.state === 'SWEPT_COMPLETE';
      const costPerBlockMl = p.costPerBlockMl || 0;
      const totalStakedMl = Number((p.totalStakeMl || 0).toFixed(4));
      const operatorPledgeMl = Number((p.pledgeMl + (p.compoundedPledgeRewardsMl || 0)).toFixed(4));
      const effectiveBalanceMl = computeEffectivePoolBalanceMl(operatorPledgeMl, totalStakedMl);
      const computedSatPct =
        totalStakedMl > 0
          ? computePoolSaturationPercent(totalStakedMl)
          : Number((p.saturationPct || 0).toFixed(2));
      const effectiveYieldEfficiencyRatio = computeEffectiveYieldEfficiencyRatio(
        operatorPledgeMl,
        totalStakedMl
      );
      const effectiveApy = computePoolEffectiveApyPercent({
        blockSubsidyMl,
        costPerBlockMl,
        marginRatioPct: p.marginRatioPct || 0,
        yieldDilutionPct: p.yieldDilutionPct || 0,
        liveNetworkStakeMl: st.benchmark.liveNetworkStakeMl,
        isDecommissioned: isDecomm,
      });

      const healthFlags: string[] = [];
      if (p.state === 'PAUSED_MAINTENANCE') healthFlags.push('STAKING_DISABLED');
      if (p.state === 'UNBONDING_LOCK') healthFlags.push('UNBONDING');
      if (isDecomm) healthFlags.push('DECOMMISSIONED');
      if (!isDecomm && (costPerBlockMl >= blockSubsidyMl || effectiveApy === 0)) {
        healthFlags.push('ZERO_YIELD');
      } else if (!isDecomm && blockSubsidyMl > 0 && costPerBlockMl >= blockSubsidyMl * 0.5) {
        healthFlags.push('HIGH_COST');
      }
      if (!isDecomm) {
        if (computedSatPct >= 100) {
          healthFlags.push('OVERSATURATED');
        } else if (computedSatPct >= 85) {
          healthFlags.push('NEAR_SATURATION');
        }
      }
      if (lowPeers) healthFlags.push('LOW_PEERS');
      if (!isSynced) healthFlags.push('TIP_LAGGING');

      const delegatedBalance = Number(
        ((p.selfDelegation?.stakedMl || 0) + (p.externalDelegatedMl || 0)).toFixed(4)
      );
      const ownDelegatorCount = Math.max(
        p.selfDelegation?.enabled ? 1 : 0,
        Array.isArray(p.allDelegationIds) ? p.allDelegationIds.length : 0
      );
      const delegatorCount = ownDelegatorCount + (p.externalDelegatedMl > 0 ? 1 : 0);
      const poolLookupKey = p.poolAddress || p.id;
      const poolWindow = perPoolBlockWindows?.get(poolLookupKey) ?? null;
      const poolBlocks24h = poolWindow ? poolWindow.blocks24h : 0;
      const poolBlocks7d = poolWindow ? poolWindow.blocks7d : 0;
      const poolBlocks30d = poolWindow ? poolWindow.blocks30d : 0;
      const poolBlocksTotal =
        typeof p.blocksSigned === 'number' && Number.isFinite(p.blocksSigned) && p.blocksSigned > 0
          ? Math.floor(p.blocksSigned)
          : poolWindow
            ? poolWindow.totalBlocks
            : 0;
      // M23: Compute realized 24h operator rewards from actual per-pool blocks produced in the last 24h
      // (falling back to 24h harvested ledger total when 0 attributed blocks were produced in 24h);
      // never misreport multi-week unharvested pendingRewardsMl or fabricate 24h earnings on 0 blocks.
      const harvested24hMl = harvest24hByPoolLabel.get((p.label || '').trim().toLowerCase()) ?? 0;
      const costFeePerBlockMl = Math.min(blockSubsidyMl, costPerBlockMl);
      const remAfterCostMl = Math.max(0, blockSubsidyMl - costFeePerBlockMl);
      const marginFeePerBlockMl = remAfterCostMl * ((p.marginRatioPct || 0) / 100);
      const delgSharePerBlockMl = remAfterCostMl - marginFeePerBlockMl;
      const operatorOwnRatio =
        totalStakedMl > 0
          ? Math.max(
              0,
              Math.min(
                1,
                (operatorPledgeMl +
                  (p.selfDelegation?.stakedMl || 0) +
                  Math.max(0, p.selfDelegation?.pendingRewardsMl || 0)) /
                  totalStakedMl
              )
            )
          : 1;
      const operatorRewardPerBlockMl =
        costFeePerBlockMl + marginFeePerBlockMl + delgSharePerBlockMl * operatorOwnRatio;
      const realized24hFromBlocksMl =
        poolBlocks24h > 0 ? Number((poolBlocks24h * operatorRewardPerBlockMl).toFixed(4)) : 0;
      const rewards24hMl =
        realized24hFromBlocksMl > 0
          ? realized24hFromBlocksMl
          : harvested24hMl > 0
            ? Number(harvested24hMl.toFixed(4))
            : 0;

      const unbondingTotalBlocks = Math.max(1, Math.round(Number(p.unbondingTotalBlocks) || 7200));
      const storedPoolRemaining =
        p.state === 'UNBONDING_LOCK'
          ? Math.max(0, Math.round(Number(p.unbondingBlocksRemaining) || 0))
          : 0;
      const unbondingStartHeight =
        typeof p.unbondingStartHeight === 'number' &&
        Number.isFinite(p.unbondingStartHeight) &&
        p.unbondingStartHeight > 0
          ? Math.round(p.unbondingStartHeight)
          : null;
      const unbondingUnlockHeight =
        p.state === 'UNBONDING_LOCK'
          ? unbondingStartHeight !== null
            ? unbondingStartHeight + unbondingTotalBlocks
            : activeHeight > 0
              ? activeHeight + storedPoolRemaining
              : null
          : null;
      const unbondingBlocksRemaining =
        p.state === 'UNBONDING_LOCK'
          ? activeHeight > 0 && unbondingUnlockHeight !== null
            ? Math.max(0, unbondingUnlockHeight - activeHeight)
            : storedPoolRemaining
          : 0;
      const unbondingEtaSeconds =
        p.state === 'UNBONDING_LOCK'
          ? Math.max(0, Math.round(unbondingBlocksRemaining * effectiveBlockTimeSec))
          : 0;

      const poolFlow =
        poolFlowById.get((p.poolAddress || '').trim().toLowerCase()) ??
        poolFlowById.get((p.id || '').trim().toLowerCase()) ??
        null;

      return {
        pool_id: p.poolAddress || p.id,
        pool_name: p.label,
        role: 'OPERATED',
        operator_address: operatorAddress,
        decommission_destination: p.coldDecommissionAddress || st.vault.coldDecommissionAddress || '',
        vrf_public_key: '',
        is_decommissioned: isDecomm,
        status_label: p.state,
        total_staked_ml: totalStakedMl,
        effective_balance_ml: effectiveBalanceMl,
        operator_pledge_ml: operatorPledgeMl,
        delegated_balance_ml: delegatedBalance,
        margin_percent: Number((p.marginRatioPct || 0).toFixed(2)),
        cost_per_block_ml: Number((p.costPerBlockMl || 0).toFixed(4)),
        effective_apy_percent: effectiveApy,
        effective_yield_efficiency_ratio: effectiveYieldEfficiencyRatio,
        saturation_pct: computedSatPct,
        saturation_percent: computedSatPct,
        delegator_count: delegatorCount,
        blocks_produced_24h: poolBlocks24h,
        blocks_produced_7d: poolBlocks7d,
        blocks_produced_30d: poolBlocks30d,
        blocks_signed_total: poolBlocksTotal,
        rewards_earned_24h_ml: rewards24hMl,
        last_parameter_change_height: 0,
        unbonding_start_height: unbondingStartHeight,
        unbonding_blocks_remaining: unbondingBlocksRemaining,
        unbonding_total_blocks: unbondingTotalBlocks,
        unbonding_unlock_height: unbondingUnlockHeight,
        unbonding_eta_seconds: unbondingEtaSeconds,
        is_auto_fill_target: Boolean(poolFlow?.isAutoFillTarget),
        harvested_out_ml: poolFlow?.harvestedOutMl ?? 0,
        last_harvest_out_at: poolFlow?.lastHarvestOutAt ?? null,
        maturing_out_ml: poolFlow?.maturingOutMl ?? 0,
        auto_filled_in_ml: poolFlow?.autoFilledInMl ?? 0,
        last_auto_fill_in_at: poolFlow?.lastAutoFillInAt ?? null,
        net_auto_fill_flow_ml: poolFlow?.netFlowMl ?? 0,
        health_flags: healthFlags,
      };
    });

    const representedUnbondingPoolIds = new Set<string>();
    for (const p of st.pools) {
      if (p.state !== 'UNBONDING_LOCK') continue;
      if (p.poolAddress) representedUnbondingPoolIds.add(p.poolAddress.trim().toLowerCase());
      if (p.id) representedUnbondingPoolIds.add(p.id.trim().toLowerCase());
    }

    const unbondingDelegations = (st.unbondingLocks || [])
      .filter((lk) => {
        if (lk.kind !== 'pool_decommission') return true;
        const lkPoolId = (lk.poolId || '').trim().toLowerCase();
        return !lkPoolId || !representedUnbondingPoolIds.has(lkPoolId);
      })
      .map((lk) => {
        const isPending = lk.status === 'UNBONDING_LOCK' && lk.pendingMempool === true;
        const total = Math.max(1, Math.round(Number(lk.totalBlocks) || 7200));
        const storedRem =
          lk.status === 'MATURED'
            ? 0
            : Math.max(0, Math.round(Number(lk.blocksRemaining) || 0));
        const startH =
          !isPending &&
          typeof lk.startHeight === 'number' &&
          Number.isFinite(lk.startHeight) &&
          lk.startHeight > 0
            ? Math.round(lk.startHeight)
            : null;
        const unlockH = isPending
          ? null
          : typeof lk.unlockHeight === 'number' &&
              Number.isFinite(lk.unlockHeight) &&
              lk.unlockHeight > 0
            ? Math.round(lk.unlockHeight)
            : startH !== null
              ? startH + total
              : activeHeight > 0 && lk.status === 'UNBONDING_LOCK'
                ? activeHeight + storedRem
                : null;
        const rem =
          lk.status === 'MATURED'
            ? 0
            : !isPending && activeHeight > 0 && unlockH !== null
              ? Math.max(0, unlockH - activeHeight)
              : storedRem;
        const effectiveStatus =
          lk.status === 'MATURED' || (!isPending && rem === 0) ? 'MATURED' : lk.status;
        return {
          id: lk.id,
          kind: lk.kind,
          status: effectiveStatus,
          pool_id: lk.poolId,
          pool_label: lk.poolLabel,
          delegation_id: lk.delegationId || '',
          amount_ml: Number((lk.amountMl || 0).toFixed(6)),
          destination_address: lk.destinationAddress || '',
          tx_hash: lk.txHash || '',
          start_height: startH,
          total_blocks: total,
          blocks_remaining: rem,
          unlock_height: unlockH,
          eta_seconds: effectiveStatus === 'MATURED' ? 0 : Math.max(0, Math.round(rem * effectiveBlockTimeSec)),
          started_at: lk.startedAt || '',
          matured_at: lk.maturedAt || '',
          pending_mempool: isPending,
        };
      })
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'UNBONDING_LOCK' ? -1 : 1;
        const aPending = a.pending_mempool ? 1 : 0;
        const bPending = b.pending_mempool ? 1 : 0;
        if (aPending !== bPending) return aPending - bPending;
        return a.blocks_remaining - b.blocks_remaining;
      })
      .slice(0, 50);

    return {
      schema_version: 1,
      timestamp_ms: nowMs,
      observed_avg_block_time_sec: effectiveBlockTimeSec,
      pools,
      unbonding_delegations: unbondingDelegations,
    };
  }

  public buildWatchlistBundle(): PoolOpsWatchlistBundleV1 {
    const st = this.engine.getState();
    const seen = new Set<string>();
    const entries: PoolOpsWatchlistEntryV1[] = [];

    const pushUnique = (entry: PoolOpsWatchlistEntryV1) => {
      const key = entry.identifier.trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      entries.push({ ...entry, identifier: key });
    };

    for (const p of st.pools) {
      if (p.poolAddress) {
        pushUnique({
          identifier: p.poolAddress,
          kind: 'STAKING_POOL',
          nickname: p.label,
          category: 'Staking Pool',
          notes: `Operated pool (${Math.round(p.pledgeMl).toLocaleString()} ML pledge)`,
          alerts_enabled: true,
          min_alert_amount_ml: 25_000,
        });
      }
      if (p.selfDelegation?.delegationId) {
        pushUnique({
          identifier: p.selfDelegation.delegationId,
          kind: 'DELEGATION',
          nickname: `${p.label} Self-Delegation`,
          category: 'Staking Pool',
          notes: `Self-delegation slot on ${p.label}`,
          alerts_enabled: true,
          min_alert_amount_ml: 5_000,
        });
      }
    }

    if (st.vault.mainWalletDepositAddress) {
      pushUnique({
        identifier: st.vault.mainWalletDepositAddress,
        kind: 'WALLET_ADDRESS',
        nickname: 'PoolOps Main Harvest Wallet',
        category: 'Staking Pool',
        notes: 'Destination for swept staking rewards',
        alerts_enabled: true,
        min_alert_amount_ml: 5_000,
      });
    }

    if (st.vault.coldDecommissionAddress) {
      pushUnique({
        identifier: st.vault.coldDecommissionAddress,
        kind: 'WALLET_ADDRESS',
        nickname: 'PoolOps Cold Decommission Dest',
        category: 'Staking Pool',
        notes: 'Cold storage destination for decommissioned pool pledges',
        alerts_enabled: true,
        min_alert_amount_ml: 5_000,
      });
    }

    for (const custom of this.config.customWatchlist) {
      pushUnique(custom);
    }

    return {
      schema_version: 1,
      exported_at_ms: Date.now(),
      source: 'ml-poolops',
      network: 'mainnet',
      entries,
      watchdog_thresholds: {
        margin_delta_percent: 0.25,
        cost_per_block_delta_ml: 1.0,
        delegation_surge_ml: 25_000,
        saturation_warn_percent: 85.0,
        tip_lag_warn_seconds: 180,
      },
    };
  }

  public handleSseStream = (req: Request, res: Response, isDedicatedListener = false): void => {
    // Evict any stale/destroyed SSE handles before checking capacity
    for (const existing of Array.from(this.sseClients)) {
      if (existing.res.writableEnded || existing.res.destroyed) {
        this.sseClients.delete(existing);
      }
    }
    if (this.sseClients.size >= MAX_SSE_CLIENTS) {
      res.status(429).json({
        schema_version: 1,
        error: 'Maximum concurrent SSE companion streams reached.',
      });
      return;
    }

    req.socket?.setKeepAlive(true, 15_000);
    req.socket?.setTimeout(0);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const typesQuery = typeof req.query.types === 'string' ? req.query.types.trim().slice(0, 512) : '';
    const parsedTypes = typesQuery
      ? typesQuery
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter((t): t is PoolOpsSseEventType =>
            ALLOWED_SSE_EVENT_TYPES.has(t as PoolOpsSseEventType)
          )
      : [];
    const allowedTypes = parsedTypes.length > 0 ? new Set(parsedTypes) : null;

    const lastEventId = sanitizeSseEventId(
      req.headers['last-event-id'] || (typeof req.query.since_id === 'string' ? req.query.since_id : '')
    );

    let startIdx = 0;
    if (lastEventId) {
      const found = this.eventRing.findIndex((e) => e.event_id === lastEventId);
      // M22: When Last-Event-ID is missing from the ring (e.g. after desktop restart or >200 event gap),
      // replay the latest 10 events instead of replaying 0 events and silently dropping recent alerts.
      startIdx = found >= 0 ? found + 1 : Math.max(0, this.eventRing.length - 10);
    } else {
      startIdx = Math.max(0, this.eventRing.length - 10);
    }

    for (let i = startIdx; i < this.eventRing.length; i += 1) {
      const ev = this.eventRing[i];
      if (!allowedTypes || allowedTypes.has(ev.event_type)) {
        if (!this.writeSseFrame(res, ev)) {
          try {
            res.destroy();
          } catch {
            // ignore
          }
          return;
        }
      }
    }

    if (res.writableEnded || res.destroyed) return;
    const clientId = crypto.randomUUID();
    try {
      res.write(`: connected node_id=${sanitizeNodeId(this.config.nodeId)} client_id=${clientId}\n\n`);
    } catch {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return;
    }

    const tokenRecord = res.locals.companionToken as PersistedHashedCompanionDeviceToken | undefined;
    const client = {
      clientId,
      res,
      types: allowedTypes,
      isDedicatedListener,
      tokenHashSha256: tokenRecord?.tokenHashSha256 || '',
      viaCustomTunnel: this.isRequestViaCustomTunnel(req),
    };
    this.sseClients.add(client);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.sseClients.delete(client);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', () => {
      cleanup();
      try {
        res.destroy();
      } catch {
        // ignore
      }
    });
  };

  private writeSseFrame(res: Response, ev: PoolOpsSseEventV1): boolean {
    if (res.writableEnded || res.destroyed || res.writableLength > MAX_SSE_BUFFER_BYTES) {
      return false;
    }
    try {
      const safeId = sanitizeSseEventId(ev.event_id) || 'evt_0';
      const safeType = String(ev.event_type || 'event').replace(/[\r\n\x00-\x1f\x7f]+/g, '');
      res.write(`id: ${safeId}\n`);
      res.write(`event: ${safeType}\n`);
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
      return res.writableLength <= MAX_SSE_BUFFER_BYTES;
    } catch {
      return false;
    }
  }

  public publishOperationalEvent(
    partial: Omit<PoolOpsSseEventV1, 'schema_version' | 'event_id' | 'timestamp_ms'>
  ): void {
    if (!ALLOWED_SSE_EVENT_TYPES.has(partial.event_type)) return;
    const sanitizedTitle = sanitizeCompanionErrorMessage(
      partial.title,
      String(partial.event_type)
    );
    const sanitizedMessage = sanitizeCompanionErrorMessage(
      partial.message,
      sanitizedTitle
    );

    switch (partial.event_type) {
      case 'clock_drift':
        this.prevOperationalFlags.clockDrift = true;
        break;
      case 'low_disk_brake':
        this.prevOperationalFlags.lowDiskBrake = true;
        break;
      case 'wallet_locked_after_reboot':
        this.prevOperationalFlags.walletLocked = true;
        break;
      case 'power_on_battery':
        this.prevOperationalFlags.powerOnBattery = true;
        break;
      case 'exposed_rpc_socket':
        this.prevOperationalFlags.exposedRpcSocket = true;
        break;
      default:
        break;
    }

    this.emitEvent({
      ...partial,
      title: sanitizedTitle,
      message: sanitizedMessage,
    });
  }

  private emitEvent(partial: Omit<PoolOpsSseEventV1, 'schema_version' | 'event_id' | 'timestamp_ms'>): void {
    // Use side-effect-free height snapshot instead of engine.getState() so publishOperationalEvent()
    // called from syncDynamicConfigIntoState() can NEVER trigger re-entrant recursion / duplicate event storms.
    const height =
      typeof (this.engine as { getActiveBlockHeightSnapshot?: () => number }).getActiveBlockHeightSnapshot === 'function'
        ? (this.engine as { getActiveBlockHeightSnapshot: () => number }).getActiveBlockHeightSnapshot()
        : 0;
    this.eventSeq += 1;
    const ev: PoolOpsSseEventV1 = {
      schema_version: 1,
      // M22: Include boot-unique epoch prefix so event_id never collides across desktop restarts
      event_id: `evt_${this.eventBootEpoch}_${height}_${String(this.eventSeq).padStart(4, '0')}`,
      timestamp_ms: Date.now(),
      ...partial,
    };
    this.eventRing.push(ev);
    if (this.eventRing.length > 200) {
      this.eventRing.splice(0, this.eventRing.length - 200);
    }
    for (const client of Array.from(this.sseClients)) {
      if (!client.types || client.types.has(ev.event_type)) {
        const ok = this.writeSseFrame(client.res, ev);
        if (!ok) {
          this.sseClients.delete(client);
          try {
            client.res.destroy();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private seedBaselineFromState(st: OrchestratorState): void {
    this.prevPoolSnapshot.clear();
    this.seenAuditLogIds.clear();
    for (const log of st.auditLogs) {
      this.seenAuditLogIds.add(log.id);
    }
    for (const p of st.pools) {
      this.prevPoolSnapshot.set(p.poolAddress || p.id, {
        state: p.state,
        marginPct: p.marginRatioPct,
        costPerBlockMl: p.costPerBlockMl,
        delegatedMl: p.externalDelegatedMl + (p.selfDelegation?.stakedMl || 0),
        blocksSigned: p.blocksSigned,
      });
    }
    this.prevStakingActive =
      st.liveDaemonWallet.stakingStatus === 'staking' && !st.liveDaemonWallet.walletLocked;
    this.unknownStakingSinceMs = null;
    this.prevLastSyncedAt = st.liveDaemonWallet.lastSyncedAt ?? null;
    this.prevOperationalFlags = {
      clockDrift: Boolean(st.safeguards?.clockDrift?.alertActive),
      lowDiskBrake: Boolean(st.resourceGuard?.lowDiskBrake?.emergencyBrakeActive),
      walletLocked: Boolean(st.liveDaemonWallet?.walletLocked),
      powerOnBattery: st.upsPower?.powerSource === 'battery' || st.upsPower?.powerSource === 'ups',
      exposedRpcSocket: Boolean((st.hostExposureAudit?.exposedRpcSockets?.length ?? 0) > 0),
    };
  }

  private startWatchers(): void {
    this.pollTimer = setInterval(() => {
      this.diffOrchestratorState();
    }, 3000);
    this.pollTimer.unref?.();

    this.keepaliveTimer = setInterval(() => {
      for (const client of Array.from(this.sseClients)) {
        if (
          client.res.writableEnded ||
          client.res.destroyed ||
          client.res.writableLength > MAX_SSE_BUFFER_BYTES
        ) {
          this.sseClients.delete(client);
          try {
            client.res.destroy();
          } catch {
            // ignore
          }
          continue;
        }
        try {
          client.res.write(`: keepalive ${Date.now()}\n\n`);
        } catch {
          this.sseClients.delete(client);
          try {
            client.res.destroy();
          } catch {
            // ignore
          }
        }
      }
    }, 20_000);
    this.keepaliveTimer.unref?.();
  }

  private diffOrchestratorState(): void {
    const st = this.engine.getState();

    const stakingNow =
      st.liveDaemonWallet.daemonReachable &&
      st.liveDaemonWallet.stakingStatus === 'staking' &&
      !st.liveDaemonWallet.walletLocked;
    const isTransientUnknownStaking =
      !stakingNow &&
      st.liveDaemonWallet.daemonReachable &&
      !st.liveDaemonWallet.walletLocked &&
      st.liveDaemonWallet.stakingStatus === 'unknown';

    if (stakingNow) {
      this.unknownStakingSinceMs = null;
      this.prevStakingActive = true;
    } else if (this.prevStakingActive && st.pools.length > 0) {
      if (isTransientUnknownStaking) {
        const nowMs = Date.now();
        if (this.unknownStakingSinceMs === null) {
          this.unknownStakingSinceMs = nowMs;
        }
        if (nowMs - this.unknownStakingSinceMs >= SUSTAINED_UNKNOWN_STAKING_GRACE_MS) {
          const unverifiedSeconds = Math.max(
            1,
            Math.round((nowMs - this.unknownStakingSinceMs) / 1000)
          );
          this.emitEvent({
            event_type: 'staking_stopped',
            severity: 'CRITICAL',
            pool_id: '',
            wallet_address: st.vault.mainWalletDepositAddress || '',
            delegation_id: '',
            tx_hash: '',
            direction: '',
            amount_ml: 0,
            previous_value: 1,
            new_value: 0,
            title: 'Staking Paused on ML-PoolOps Node',
            message: `Node ${this.config.nodeId} stopped live Mainnet staking (status unverified for ${unverifiedSeconds}s).`,
          });
          this.prevStakingActive = false;
          this.unknownStakingSinceMs = null;
        }
      } else {
        this.unknownStakingSinceMs = null;
        const stopReason = st.liveDaemonWallet.walletLocked
          ? 'wallet locked'
          : !st.liveDaemonWallet.daemonReachable
            ? 'wallet-rpc-daemon unreachable'
            : st.liveDaemonWallet.stakingStatus || 'paused';
        this.emitEvent({
          event_type: 'staking_stopped',
          severity: 'CRITICAL',
          pool_id: '',
          wallet_address: st.vault.mainWalletDepositAddress || '',
          delegation_id: '',
          tx_hash: '',
          direction: '',
          amount_ml: 0,
          previous_value: 1,
          new_value: 0,
          title: 'Staking Paused on ML-PoolOps Node',
          message: `Node ${this.config.nodeId} stopped live Mainnet staking (${stopReason}).`,
        });
        this.prevStakingActive = false;
      }
    } else {
      this.unknownStakingSinceMs = null;
      this.prevStakingActive = false;
    }

    const currentPoolKeys = new Set<string>();
    const liveTipHeight =
      st.dashboardTelemetry.networkPulse.currentHeight ||
      st.benchmark.liveChainHeight ||
      st.sharedNodeDaemon.chainHeight ||
      0;
    const perPoolBlockWindows = this.engine.getPerPoolBlockWindows?.() ?? null;
    const onChainLastBlock = this.engine.getLastCreatedBlockInfo?.() ?? {
      height: null,
      estimatedAtMs: null,
    };

    for (const p of st.pools) {
      const poolKey = p.poolAddress || p.id;
      currentPoolKeys.add(poolKey);
      const delegatedNow = p.externalDelegatedMl + (p.selfDelegation?.stakedMl || 0);
      const prev = this.prevPoolSnapshot.get(poolKey);
      if (prev) {
        if (
          prev.state !== p.state &&
          (p.state === 'DECOMMISSIONING' || p.state === 'UNBONDING_LOCK')
        ) {
          const awaitingColdSig = p.state === 'DECOMMISSIONING';
          const decommStakerMl = atomsToMlNumberFloor(
            mlToAtomsFloor(p.pledgeMl) + mlToAtomsFloor(p.compoundedPledgeRewardsMl),
            6
          );
          this.emitEvent({
            event_type: 'pool_decommissioned',
            severity: 'CRITICAL',
            pool_id: poolKey,
            wallet_address: p.coldDecommissionAddress || st.vault.coldDecommissionAddress || '',
            delegation_id: p.selfDelegation?.delegationId || '',
            tx_hash: '',
            direction: 'UNBONDING',
            amount_ml: decommStakerMl,
            previous_value: decommStakerMl,
            new_value: 0,
            title: awaitingColdSig
              ? `Action Required: Sign Cold Decommission (${p.label})`
              : `Pool Decommissioned: ${p.label}`,
            message: awaitingColdSig
              ? `${poolKey} is ready to decommission -> ${p.coldDecommissionAddress}. Open Wallets & Keys Vault on ML-PoolOps and scan the QR code with Mintlayer AIO Cold Decommission Vault to sign & broadcast.`
              : `${poolKey} entered ${p.state}. Pledge returns to ${p.coldDecommissionAddress}.`,
          });
        }

        if (Math.abs(p.marginRatioPct - prev.marginPct) >= 0.25) {
          this.emitEvent({
            event_type: 'pool_margin_changed',
            severity: 'HIGH',
            pool_id: poolKey,
            wallet_address: '',
            delegation_id: '',
            tx_hash: '',
            direction: p.marginRatioPct > prev.marginPct ? 'INCREASE' : 'DECREASE',
            amount_ml: 0,
            previous_value: prev.marginPct,
            new_value: p.marginRatioPct,
            title: `Pool Margin Updated (${p.label})`,
            message: `Margin moved from ${prev.marginPct}% to ${p.marginRatioPct}%.`,
          });
        }

        if (Math.abs(p.costPerBlockMl - prev.costPerBlockMl) >= 1.0) {
          this.emitEvent({
            event_type: 'pool_cost_changed',
            severity: 'MEDIUM',
            pool_id: poolKey,
            wallet_address: '',
            delegation_id: '',
            tx_hash: '',
            direction: p.costPerBlockMl > prev.costPerBlockMl ? 'INCREASE' : 'DECREASE',
            amount_ml: 0,
            previous_value: prev.costPerBlockMl,
            new_value: p.costPerBlockMl,
            title: `Pool Cost/Block Updated (${p.label})`,
            message: `Cost per block moved from ${prev.costPerBlockMl} ML to ${p.costPerBlockMl} ML.`,
          });
        }

        const dlgDelta = delegatedNow - prev.delegatedMl;
        if (Math.abs(dlgDelta) >= 25_000) {
          const isInflow = dlgDelta > 0;
          this.emitEvent({
            event_type: 'delegation_surge',
            severity: 'HIGH',
            pool_id: poolKey,
            wallet_address: '',
            delegation_id: p.selfDelegation?.delegationId || '',
            tx_hash: '',
            direction: isInflow ? 'INFLOW' : 'UNBONDING',
            amount_ml: Math.abs(dlgDelta),
            previous_value: prev.delegatedMl,
            new_value: delegatedNow,
            title: `${isInflow ? 'Delegation Inflow' : 'Large Pool Unbonding'} (${p.label})`,
            message: `Delegated stake ${isInflow ? 'increased' : 'dropped'} by ${Math.round(Math.abs(dlgDelta)).toLocaleString()} ML.`,
          });
        }

        const isFirstLiveSyncAfterBoot =
          this.prevLastSyncedAt === null && Boolean(st.liveDaemonWallet.lastSyncedAt);
        const isInitialLiveSyncHydration = isFirstLiveSyncAfterBoot && prev.blocksSigned === 0;
        if (p.blocksSigned > prev.blocksSigned && !isInitialLiveSyncHydration) {
          const deltaBlocks = p.blocksSigned - prev.blocksSigned;
          const actualBlockHeight =
            perPoolBlockWindows?.get(poolKey)?.lastBlockHeight ??
            onChainLastBlock.height ??
            liveTipHeight;
          if (actualBlockHeight > 0 && actualBlockHeight >= this.lastBlockProducedHeight) {
            this.lastBlockProducedHeight = actualBlockHeight;
          } else if (this.lastBlockProducedHeight === 0 && actualBlockHeight > 0) {
            this.lastBlockProducedHeight = actualBlockHeight;
          }
          this.lastBlockProducedAtMs =
            isFirstLiveSyncAfterBoot &&
            onChainLastBlock.estimatedAtMs !== null &&
            onChainLastBlock.estimatedAtMs > 0
              ? onChainLastBlock.estimatedAtMs
              : Date.now();
          this.emitEvent({
            event_type: 'block_produced',
            severity: 'INFO',
            pool_id: poolKey,
            wallet_address: st.vault.mainWalletDepositAddress || '',
            delegation_id: '',
            tx_hash: '',
            direction: 'REWARD',
            amount_ml: 0,
            previous_value: prev.blocksSigned,
            new_value: p.blocksSigned,
            title: `Block Produced by ${p.label}`,
            message: `Signed ${deltaBlocks} new block(s) (total ${p.blocksSigned}).`,
          });
        }
      }

      this.prevPoolSnapshot.set(poolKey, {
        state: p.state,
        marginPct: p.marginRatioPct,
        costPerBlockMl: p.costPerBlockMl,
        delegatedMl: delegatedNow,
        blocksSigned: p.blocksSigned,
      });
    }
    this.prevLastSyncedAt = st.liveDaemonWallet.lastSyncedAt ?? this.prevLastSyncedAt;

    // Prune pool keys no longer present
    for (const key of Array.from(this.prevPoolSnapshot.keys())) {
      if (!currentPoolKeys.has(key)) {
        this.prevPoolSnapshot.delete(key);
      }
    }

    for (const log of st.auditLogs.slice(0, 10)) {
      if (this.seenAuditLogIds.has(log.id)) continue;
      this.seenAuditLogIds.add(log.id);
      if (
        log.category === 'watchdog' &&
        (log.severity === 'warning' || log.severity === 'critical') &&
        !isHealthyExternalIndexerFailoverAudit(log)
      ) {
        this.emitNodeLagFromAudit(log);
      }
    }
    if (this.seenAuditLogIds.size > 500) {
      this.seenAuditLogIds = new Set(st.auditLogs.map((l) => l.id));
    }

    // Emit edge-triggered PC / PoS operational SSE events
    const clockDriftNow = Boolean(st.safeguards?.clockDrift?.alertActive);
    if (clockDriftNow && !this.prevOperationalFlags.clockDrift) {
      this.emitEvent({
        event_type: 'clock_drift',
        severity: 'CRITICAL',
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: null,
        new_value: st.safeguards?.clockDrift?.driftMs ?? null,
        title: 'System Clock Drift Exceeded PoS Limit',
        message: st.safeguards?.clockDrift?.plainEnglishSummary || 'System clock drift exceeded safe PoS tolerance.',
      });
    }
    this.prevOperationalFlags.clockDrift = clockDriftNow;

    const lowDiskNow = Boolean(st.resourceGuard?.lowDiskBrake?.emergencyBrakeActive);
    if (lowDiskNow && !this.prevOperationalFlags.lowDiskBrake) {
      this.emitEvent({
        event_type: 'low_disk_brake',
        severity: 'CRITICAL',
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: null,
        new_value: st.resourceGuard?.metrics?.ssdFreeGb ?? null,
        title: 'Low-Disk Emergency Brake Engaged',
        message:
          st.resourceGuard?.lowDiskBrake?.bannerMessage ||
          'Free SSD space dropped below emergency brake threshold.',
      });
    }
    this.prevOperationalFlags.lowDiskBrake = lowDiskNow;

    const walletLockedNow = Boolean(
      st.liveDaemonWallet?.daemonReachable && st.liveDaemonWallet?.walletLocked
    );
    if (walletLockedNow && !this.prevOperationalFlags.walletLocked) {
      this.emitEvent({
        event_type: 'wallet_locked_after_reboot',
        severity: 'CRITICAL',
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: 0,
        new_value: 1,
        title: 'Hot Wallet Locked — Staking Cannot Sign Blocks',
        message: 'Local wallet-rpc-daemon is locked and requires operator unlock to sign PoS blocks.',
      });
    }
    this.prevOperationalFlags.walletLocked = walletLockedNow;

    const powerOnBatteryNow =
      st.upsPower?.powerSource === 'battery' || st.upsPower?.powerSource === 'ups';
    if (powerOnBatteryNow && !this.prevOperationalFlags.powerOnBattery) {
      this.emitEvent({
        event_type: 'power_on_battery',
        severity: 'HIGH',
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: null,
        new_value: st.upsPower?.batteryPercent ?? null,
        title: 'Staking Host Running on Battery / UPS Power',
        message: `Host transitioned to ${st.upsPower?.powerSource || 'battery'} power (${st.upsPower?.batteryPercent !== null && st.upsPower?.batteryPercent !== undefined ? `${st.upsPower.batteryPercent}%` : 'charge unknown'}).`,
      });
    }
    this.prevOperationalFlags.powerOnBattery = powerOnBatteryNow;

    const exposedRpcNow = Boolean((st.hostExposureAudit?.exposedRpcSockets?.length ?? 0) > 0);
    if (exposedRpcNow && !this.prevOperationalFlags.exposedRpcSocket) {
      this.emitEvent({
        event_type: 'exposed_rpc_socket',
        severity: 'CRITICAL',
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: 0,
        new_value: st.hostExposureAudit?.exposedRpcSockets?.length ?? 1,
        title: 'Non-Loopback Mintlayer RPC Socket Detected',
        message: 'A local Mintlayer daemon RPC socket is listening on a non-loopback address.',
      });
    }
    this.prevOperationalFlags.exposedRpcSocket = exposedRpcNow;
  }

  private emitNodeLagFromAudit(log: AuditLogEntry): void {
    this.emitEvent({
      event_type: 'node_lag',
      severity: log.severity === 'critical' ? 'CRITICAL' : 'HIGH',
      pool_id: log.poolId || '',
      wallet_address: '',
      delegation_id: '',
      tx_hash: '',
      direction: '',
      amount_ml: 0,
      previous_value: null,
      new_value: null,
      title: log.summary,
      message: log.detail,
    });
  }
}

export function registerPoolOpsCompanionRoutes(
  app: Express,
  engine: OrchestratorEngine,
  listenPort: number
): PoolOpsCompanionService {
  const companion = new PoolOpsCompanionService(engine, listenPort);

  // Mount /api/poolops/v1/* on main localhost app (so `tailscale serve --bg 3000` works too)
  companion.mountPoolOpsV1Endpoints(app, false);

  // Local Desktop HUD Pairing Management Routes (same-origin / loopback protected)
  app.use('/api/companion', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    if (!isSameOriginOrLoopback(req, listenPort)) {
      res.status(403).json({ error: 'Cross-origin companion management request rejected.' });
      return;
    }
    next();
  });

  app.get('/api/companion/pairing', async (req, res, next) => {
    try {
      const baseUrl = typeof req.query.base_url === 'string' ? req.query.base_url : undefined;
      res.json(await companion.getPairingInfo(baseUrl));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/companion/token/rotate', async (req, res, next) => {
    try {
      const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
      const label = typeof req.body?.label === 'string' ? req.body.label : undefined;
      companion.rotateToken(label);
      res.json(await companion.getPairingInfo(baseUrl));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/companion/token/revoke', async (req, res, next) => {
    try {
      const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
      companion.revokeToken();
      res.json(await companion.getPairingInfo(baseUrl));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/companion/pair-code', async (req, res, next) => {
    try {
      const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
      companion.generateOneTimePairCode();
      res.json(await companion.getPairingInfo(baseUrl));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/companion/tls/regenerate', async (req, res, next) => {
    try {
      const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
      const regenRes = await companion.regenerateCompanionTlsCertificate();
      const info = await companion.getPairingInfo(baseUrl);
      if (!regenRes.ok) {
        res.status(500).json({
          ...info,
          ok: false,
          error: regenRes.error || 'Unable to regenerate Companion TLS certificate.',
        });
        return;
      }
      res.json({ ...info, regenerated: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/companion/tunnel-url', async (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        res.status(400).json({
          ok: false,
          error: 'Request body must be a JSON object with a customTunnelUrl field.',
        });
        return;
      }
      const rawBodyVal = (req.body as { customTunnelUrl?: unknown }).customTunnelUrl;
      const rawTunnelUrl =
        typeof rawBodyVal === 'string'
          ? rawBodyVal
          : rawBodyVal === null || rawBodyVal === undefined
            ? ''
            : null;
      if (rawTunnelUrl === null) {
        res.status(400).json({
          ok: false,
          error: 'customTunnelUrl must be an https:// origin string or empty to disable.',
        });
        return;
      }
      const updateRes = companion.setCustomTunnelUrl(rawTunnelUrl);
      if (!updateRes.ok) {
        res.status(400).json({ ok: false, error: updateRes.error });
        return;
      }
      const info = await companion.getPairingInfo(updateRes.customTunnelUrl || undefined);
      res.json(info);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/companion/network-access', async (req, res, next) => {
    try {
      const enabled = Boolean(req.body?.allowMobileLanAccess);
      const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
      const toggleRes = await companion.setAllowMobileLanAccess(enabled);
      const info = await companion.getPairingInfo(baseUrl);
      if (!toggleRes.ok) {
        res.status(500).json({
          ...info,
          ok: false,
          error: sanitizeCompanionErrorMessage(
            toggleRes.error,
            'Unable to update mobile companion network access.'
          ),
        });
        return;
      }
      res.json({ ...info, restartRequired: false });
    } catch (err) {
      next(err);
    }
  });

  return companion;
}
