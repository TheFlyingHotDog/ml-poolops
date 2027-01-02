import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateMintlayerAddress } from '../shared/bech32.ts';
import type {
  CoreCompatibilityInfo,
  CoreV150UpgradeReadiness,
  NetworkBenchmark,
  WalletRpcAuthMode,
  Windows11Artifacts,
  WindowsDeploymentArtifact,
  WindowsDeploymentArtifactId,
} from '../shared/types.ts';

export type {
  Windows11Artifacts,
  WindowsDeploymentArtifact,
  WindowsDeploymentArtifactId,
};

/**
 * Official Mintlayer / RBB Lab RPC methods and Mainnet Indexer integration.
 * Strictly allows outbound indexer queries ONLY to api-server.mintlayer.org (SSRF allowlist)
 * and local daemon RPC ONLY on 127.0.0.1.
 */

const ALLOWED_INDEXER_HOST = 'api-server.mintlayer.org';
const BLOCK_HEIGHT_CACHE_MAX_ENTRIES = 512;
const blockHeightByIdCache = new Map<string, number>();

function normalizeIndexerBaseOrigin(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v2$/i, '');
}

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isAllowedIndexerBaseUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === ALLOWED_INDEXER_HOST) {
      return true;
    }
    return isLoopbackHttpUrl(raw);
  } catch {
    return false;
  }
}

export function resolveIndexerBaseUrl(
  explicitBaseUrl?: string,
  hasFetchImpl = false
): string | null {
  if (explicitBaseUrl && explicitBaseUrl.trim()) {
    const clean = normalizeIndexerBaseOrigin(explicitBaseUrl);
    return isAllowedIndexerBaseUrl(clean) ? clean : null;
  }
  const envRaw = (process.env.MINTLAYER_INDEXER_URL || '').trim();
  if (envRaw) {
    const clean = normalizeIndexerBaseOrigin(envRaw);
    if (!isAllowedIndexerBaseUrl(clean)) return null;
    if (process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1' && !isLoopbackHttpUrl(clean) && !hasFetchImpl) {
      return null;
    }
    return clean;
  }
  if (process.env.ML_POOLOPS_OFFLINE_TEST_MODE === '1' && !hasFetchImpl) {
    return null;
  }
  return `https://${ALLOWED_INDEXER_HOST}`;
}

export function clearMainnetBlockHeightCache(): void {
  blockHeightByIdCache.clear();
}

function setCachedBlockHeight(cacheKey: string, height: number): void {
  if (blockHeightByIdCache.size >= BLOCK_HEIGHT_CACHE_MAX_ENTRIES && !blockHeightByIdCache.has(cacheKey)) {
    const oldest = blockHeightByIdCache.keys().next().value;
    if (oldest !== undefined) {
      blockHeightByIdCache.delete(oldest);
    }
  }
  blockHeightByIdCache.set(cacheKey, height);
}

function parsePositiveIntegerField(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
  }
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (!/^\d+$/.test(clean)) return null;
    const parsed = Number.parseInt(clean, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export async function probeMainnetBlockHeightById(
  blockId: string,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<{
  ok: boolean;
  blockHeight: number | null;
  cached?: boolean;
  http503?: boolean;
  http429?: boolean;
}> {
  const cleanBlockId = (blockId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanBlockId)) {
    return { ok: false, blockHeight: null };
  }
  const baseUrl = resolveIndexerBaseUrl(opts.baseUrl, Boolean(opts.fetchImpl));
  if (!baseUrl) {
    return { ok: false, blockHeight: null };
  }
  const cacheKey = `${baseUrl}|${cleanBlockId}`;
  const cached = blockHeightByIdCache.get(cacheKey);
  if (cached !== undefined) {
    return { ok: true, blockHeight: cached, cached: true };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const { response: res } = await fetchWithRetry429(
      `${baseUrl}/api/v2/block/${encodeURIComponent(cleanBlockId)}`,
      {
        signal: controller.signal,
        redirect: 'error',
        headers: { Accept: 'application/json' },
      },
      {
        maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
        baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
        maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
        jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
        fetchImpl: opts.fetchImpl,
      }
    );
    if (res.status === 503) {
      return { ok: false, blockHeight: null, http503: true };
    }
    if (res.status === 429) {
      return { ok: false, blockHeight: null, http429: true };
    }
    if (!res.ok) {
      return { ok: false, blockHeight: null };
    }
    const json = (await res.json()) as {
      height?: number | string | null;
      block_height?: number | string | null;
      header?: { height?: number | string | null } | null;
    };
    const height =
      parsePositiveIntegerField(json?.height) ??
      parsePositiveIntegerField(json?.block_height) ??
      parsePositiveIntegerField(json?.header?.height);
    if (height !== null) {
      setCachedBlockHeight(cacheKey, height);
      return { ok: true, blockHeight: height, cached: false };
    }
    return { ok: false, blockHeight: null };
  } catch {
    return { ok: false, blockHeight: null };
  } finally {
    clearTimeout(timeout);
  }
}
const ML_ATOM_DECIMALS = 11;
const ATOMS_PER_ML = 100_000_000_000n;
const OPTIMAL_POOL_SATURATION_CAP_ML = 599_990.8;

export const MINTLAYER_CORE_V150_VERSION = 'v1.5.0';
export const MINTLAYER_CORE_V151_VERSION = 'v1.5.1';
export const MINTLAYER_CORE_V152_VERSION = 'v1.5.2';
export const MINTLAYER_CORE_V153_VERSION = 'v1.5.3';
export const RECOMMENDED_CORE_VERSION = MINTLAYER_CORE_V153_VERSION;
export const MIN_SUPPORTED_CORE_VERSION = 'v1.5.0';
export const MAX_AUDITED_CORE_VERSION = RECOMMENDED_CORE_VERSION;
export const MAX_TESTED_CORE_VERSION_EXCLUSIVE = 'v1.5.4';
export const SUPPORTED_CORE_RANGE_LABEL = 'v1.5.0-v1.5.3 (>=1.5.0 <=1.5.3)';
export const CORE_GITHUB_RELEASES_URL = 'https://github.com/mintlayer/mintlayer-core/releases';
export const APP_GITHUB_REPO_SLUG = 'TheFlyingHotDog/ml-poolops';
export const APP_GITHUB_RELEASES_URL = 'https://github.com/TheFlyingHotDog/ml-poolops/releases';
export const APP_GITHUB_LATEST_API_URL =
  'https://api.github.com/repos/TheFlyingHotDog/ml-poolops/releases/latest';
export const MAINNET_V150_UPGRADE_BLOCK_HEIGHT = 806_500;
export const MAX_API_V2_OFFSET = 1_000_000;
export const BLOCKS_PER_DAY_MAINNET = 720;
export const BABBAGE_TESTNET_DATADIR_NOTE =
  'Mintlayer Core v1.5.0 replaced the legacy Lovelace testnet with the Babbage testnet, and Core v1.5.1 refreshed Babbage with a new genesis timestamp (1796939400 / 2026-12-10T21:50:00Z) and genesis ID (ACF37A3F1745238C45DB2E4A6E0F087989E4BFCC1C431DBE31028299F485CD97) while keeping network magic 0xBABB1871 unchanged; testnet operators moving from Lovelace or v1.5.0 Babbage to v1.5.1 must use a fresh testnet datadir and wallet (Mainnet datadir and mtc1... addresses are unaffected).';

/**
 * Safely reads the current ML-PoolOps package version, checking `ML_POOLOPS_APP_VERSION`
 * (forwarded by Electron main for packaged builds) before reading `package.json` or fallback.
 */
export function readPoolOpsPackageVersion(): string {
  const fallback = '1.7.14';
  const envVer = (process.env.ML_POOLOPS_APP_VERSION || '').trim().replace(/^v/i, '');
  if (/^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z.-]+)?$/.test(envVer)) {
    return envVer;
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, '..', '..', 'package.json'),
      path.resolve(here, '..', 'package.json'),
      path.resolve(process.cwd(), 'package.json'),
    ];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
        name?: string;
        version?: string;
      };
      const ver = typeof raw?.version === 'string' ? raw.version.trim().replace(/^v/i, '') : '';
      if (
        (!raw?.name || raw.name === 'ml-poolops') &&
        /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z.-]+)?$/.test(ver)
      ) {
        return ver;
      }
    }
  } catch {
    // Non-fatal in packaged ASAR runtimes where package.json is not unpacked
  }
  return fallback;
}

/**
 * Mintlayer Core v1.5.0 / v1.5.1 (`node-lib/src/options.rs`) changed `Option<bool>` CLI flags
 * on `node-daemon` to `clap::ArgAction::Set`, requiring an explicit `true` or `false` value.
 * Bare value-less flags will cause `node-daemon.exe` v1.5.x to fail on startup.
 * Note: `--rpc-local-scanner-catch-up` was added in Core v1.5.1 (requires loopback + RPC auth).
 */
export const NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS = [
  '--create-datadir-if-missing',
  '--log-to-file',
  '--log-source-location',
  '--log-thread-info',
  '--blockprod-skip-ibd-check',
  '--blockprod-use-current-time-if-non-pos',
  '--enable-db-reckless-mode-in-ibd',
  '--p2p-networking-enabled',
  '--p2p-enable-mdns',
  '--p2p-disable-noise',
  '--p2p-force-dns-query-if-no-global-addresses-known',
  '--rpc-enabled',
  '--rpc-local-scanner-catch-up',
  '--enable-chainstate-heavy-checks',
  '--allow-checkpoints-mismatch',
] as const;

const EXPLICIT_BOOL_FLAG_SET = new Set<string>(NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS);

export function compareCoreSemver(a: string, b: string): number {
  const parse = (raw: string): [number, number, number] => {
    const clean = (raw || '')
      .trim()
      .replace(/^mintlayer-core\s+/i, '')
      .replace(/^v/i, '')
      .split(/[-\s+]/)[0];
    const parts = clean.split('.').map((n) => parseInt(n, 10) || 0);
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  };
  const [aMaj, aMin, aPat] = parse(a);
  const [bMaj, bMin, bPat] = parse(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

export function isCoreV150OrNewer(version: string | null | undefined): boolean {
  if (!version || !/\d+\.\d+\.\d+/.test(version)) return false;
  return compareCoreSemver(version, MINTLAYER_CORE_V150_VERSION) >= 0;
}

export function isCoreV151OrNewer(version: string | null | undefined): boolean {
  if (!version || !/\d+\.\d+\.\d+/.test(version)) return false;
  return compareCoreSemver(version, MINTLAYER_CORE_V151_VERSION) >= 0;
}

export function isCoreV152OrNewer(version: string | null | undefined): boolean {
  if (!version || !/\d+\.\d+\.\d+/.test(version)) return false;
  return compareCoreSemver(version, MINTLAYER_CORE_V152_VERSION) >= 0;
}

export function isCoreV153OrNewer(version: string | null | undefined): boolean {
  if (!version || !/\d+\.\d+\.\d+/.test(version)) return false;
  return compareCoreSemver(version, MINTLAYER_CORE_V153_VERSION) >= 0;
}

export function isCorePrereleaseVersion(version: string | null | undefined): boolean {
  if (!version) return false;
  const clean = version
    .trim()
    .replace(/^mintlayer-core\s+/i, '')
    .replace(/^v/i, '');
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(clean);
}

/**
 * Evaluates whether a Mintlayer Core version lies inside ML-PoolOps's audited compatibility range
 * (>= v1.5.0 and <= RECOMMENDED_CORE_VERSION [v1.5.3], stable releases only). Blocks any unaudited
 * newer Core release (including v1.5.4+, v1.6.0+, v2.0.0+) and pre-releases until a new ML-PoolOps
 * release audits and approves it.
 */
export function evaluateCoreVersionCompatibility(
  version: string | null | undefined
): CoreCompatibilityInfo {
  const clean = (version || '')
    .trim()
    .replace(/^mintlayer-core\s+/i, '')
    .trim();
  const displayVer = clean
    ? clean.startsWith('v') || clean.startsWith('V')
      ? `v${clean.slice(1)}`
      : `v${clean}`
    : 'unknown';

  if (isCorePrereleaseVersion(clean)) {
    return {
      status: 'prerelease_blocked',
      minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
      maxAuditedVersion: MAX_AUDITED_CORE_VERSION,
      maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
      rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      headline: `Pre-release Mintlayer Core ${displayVer} Blocked`,
      detail: `Mintlayer Core ${displayVer} is a pre-release build and is blocked from 1-click Core updates. ML-PoolOps supports audited stable releases in ${SUPPORTED_CORE_RANGE_LABEL}. Check ${APP_GITHUB_RELEASES_URL} before testing pre-release Core builds.`,
      requiresPoolOpsUpdate: true,
    };
  }

  if (!/\d+\.\d+\.\d+/.test(clean) || compareCoreSemver(clean, MIN_SUPPORTED_CORE_VERSION) < 0) {
    return {
      status: 'upgrade_required_below_min',
      minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
      maxAuditedVersion: MAX_AUDITED_CORE_VERSION,
      maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
      rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      headline: `Mintlayer Core ${displayVer} Below Minimum Supported (${MIN_SUPPORTED_CORE_VERSION})`,
      detail: `ML-PoolOps requires Mintlayer Core ${SUPPORTED_CORE_RANGE_LABEL} for Mainnet Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} readiness and v1.5.x CLI/RPC compatibility. Upgrade node-daemon.exe and wallet-rpc-daemon.exe together to audited ${RECOMMENDED_CORE_VERSION}.`,
      requiresPoolOpsUpdate: false,
    };
  }

  if (compareCoreSemver(clean, MAX_AUDITED_CORE_VERSION) > 0) {
    return {
      status: 'unsupported_newer_core',
      minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
      maxAuditedVersion: MAX_AUDITED_CORE_VERSION,
      maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
      rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      headline: `Mintlayer Core ${displayVer} Exceeds Audited Ceiling (${MAX_AUDITED_CORE_VERSION}) — Update ML-PoolOps First`,
      detail: `Mintlayer Core ${displayVer} is newer than ML-PoolOps's audited compatibility ceiling (${SUPPORTED_CORE_RANGE_LABEL}; pinned to <= ${MAX_AUDITED_CORE_VERSION}). The Release Monitor & 1-Click Core Updater blocks unaudited Core releases until a new ML-PoolOps release audits CLI flags, JSON-RPC schemas, and consensus rules. Check ${APP_GITHUB_RELEASES_URL} first.`,
      requiresPoolOpsUpdate: true,
    };
  }

  return {
    status: 'compatible',
    minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
    maxAuditedVersion: MAX_AUDITED_CORE_VERSION,
    maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
    rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
    headline: `Mintlayer Core ${displayVer} Audited & Compatible (${SUPPORTED_CORE_RANGE_LABEL})`,
    detail: `Mintlayer Core ${displayVer} is within ML-PoolOps's audited compatibility range (${SUPPORTED_CORE_RANGE_LABEL}).`,
    requiresPoolOpsUpdate: false,
  };
}

/**
 * Strictly validates a GitHub Releases page URL against an exact owner/repo allowlist.
 * Returns the canonical releases page fallback on any mismatch or malformed URL.
 */
export function sanitizeAllowedGitHubReleaseUrl(
  rawUrl: string | null | undefined,
  repoSlug: 'mintlayer/mintlayer-core' | 'TheFlyingHotDog/ml-poolops'
): string {
  const fallback = `https://github.com/${repoSlug}/releases`;
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const trimmed = rawUrl.trim();
    const rawBeforeQuery = trimmed.split(/[?#]/, 1)[0];
    if (
      !trimmed ||
      /[\s\u0000-\u001F\u007F\\]/.test(trimmed) ||
      rawBeforeQuery.includes('..') ||
      /%2e|%5c|%25/i.test(rawBeforeQuery)
    ) {
      return fallback;
    }
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return fallback;
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') {
      return fallback;
    }
    let decodedPath = parsed.pathname;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return fallback;
    }
    if (
      trimmed.includes('..') ||
      parsed.pathname.includes('..') ||
      decodedPath.includes('..')
    ) {
      return fallback;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const expectedPrefix = `/${repoSlug.toLowerCase()}/releases`;
    const lowerPath = cleanPath.toLowerCase();
    if (lowerPath === expectedPrefix) {
      return fallback;
    }
    if (lowerPath === `${expectedPrefix}/latest`) {
      return `https://github.com${cleanPath}`;
    }
    const tagPrefix = `${expectedPrefix}/tag/`;
    if (lowerPath.startsWith(tagPrefix)) {
      const tagSegment = cleanPath.slice(tagPrefix.length);
      if (
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tagSegment) &&
        !tagSegment.includes('..') &&
        !tagSegment.includes('/')
      ) {
        return `https://github.com${cleanPath}`;
      }
    }
  } catch {
    // Reject malformed URL cleanly
  }
  return fallback;
}

/**
 * Validates that a GitHub release asset download URL (or CDN redirect target) is strictly HTTPS
 * and pinned to the expected repo's /releases/download/ path or GitHub's official asset CDN hosts.
 */
export function isAllowedGitHubAssetDownloadUrl(
  rawUrl: string | null | undefined,
  repoSlug: 'mintlayer/mintlayer-core' | 'TheFlyingHotDog/ml-poolops'
): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const trimmed = rawUrl.trim();
    const rawBeforeQuery = trimmed.split(/[?#]/, 1)[0];
    if (
      !trimmed ||
      /[\s\u0000-\u001F\u007F\\]/.test(trimmed) ||
      rawBeforeQuery.includes('..') ||
      /%2e|%5c|%25/i.test(rawBeforeQuery)
    ) {
      return false;
    }
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port !== ''
    ) {
      return false;
    }
    let decodedPath = parsed.pathname;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return false;
    }
    if (parsed.pathname.includes('..') || decodedPath.includes('..')) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'github.com') {
      return parsed.pathname
        .toLowerCase()
        .startsWith(`/${repoSlug.toLowerCase()}/releases/download/`);
    }
    return (
      host === 'objects.githubusercontent.com' ||
      host === 'release-assets.githubusercontent.com'
    );
  } catch {
    return false;
  }
}

/**
 * Selects the Windows NSIS Setup installer and SHA256SUMS.txt assets from a
 * TheFlyingHotDog/ml-poolops GitHub Release asset list.
 */
export function selectPoolOpsReleaseAssets<
  T extends { name?: string; browser_download_url?: string },
>(assets: readonly T[] | null | undefined): {
  installerAsset: T | null;
  checksumAsset: T | null;
} {
  if (!Array.isArray(assets) || assets.length === 0) {
    return { installerAsset: null, checksumAsset: null };
  }
  const installerAsset =
    assets.find((a) => /^ML-PoolOps-Setup-.*-x64\.exe$/i.test((a?.name || '').trim())) ??
    assets.find((a) => /^ML-PoolOps.*Setup.*\.exe$/i.test((a?.name || '').trim())) ??
    null;
  const checksumAsset =
    assets.find((a) => /^SHA256SUMS(?:\.txt)?$/i.test((a?.name || '').trim())) ??
    assets.find((a) => /sha256|checksum/i.test((a?.name || '').trim()) && /\.txt$/i.test((a?.name || '').trim())) ??
    null;
  return { installerAsset, checksumAsset };
}

/**
 * Formats a safe PowerShell Get-FileHash verification command for a release installer filename.
 */
export function buildPowerShellGetFileHashCommand(
  assetFileName: string | null | undefined
): string | null {
  if (!assetFileName || typeof assetFileName !== 'string') return null;
  const trimmed = assetFileName.trim();
  if (!trimmed || /[\\/]/.test(trimmed) || trimmed.includes('..')) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/.test(trimmed)) return null;
  return `Get-FileHash .\\${trimmed} -Algorithm SHA256`;
}

/**
 * Formats the official Windows portable ZIP filename published by `mintlayer/mintlayer-core`
 * GitHub Releases (e.g. `Mintlayer_Node_win_1.5.3.zip`).
 */
export function formatOfficialWindowsZipAssetName(versionTag: string): string {
  const clean = (versionTag || RECOMMENDED_CORE_VERSION.replace(/^v/i, ''))
    .trim()
    .replace(/^v/i, '');
  return `Mintlayer_Node_win_${clean}.zip`;
}

/**
 * Selects the official Windows portable ZIP asset from GitHub Release assets,
 * preferring `Mintlayer_Node_win_*.zip` and never selecting installers or removed `node-gui` archives.
 */
export function selectWindowsReleaseZipAsset<T extends { name?: string }>(
  assets: readonly T[] | null | undefined
): T | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const nonGuiZips = assets.filter((a) => {
    const name = (a?.name || '').trim();
    return /\.zip$/i.test(name) && !/node[-_]?gui/i.test(name);
  });
  const preferred = nonGuiZips.find((a) => /^Mintlayer_Node_win_.*\.zip$/i.test((a.name || '').trim()));
  if (preferred) return preferred;
  const fallbackWin = nonGuiZips.find((a) => /win|windows/i.test(a.name || ''));
  return fallbackWin ?? null;
}

/**
 * Extracts all unique lowercase 64-hex SHA-256 digests associated with `targetFileName`
 * from EITHER a `SHA256SUMS` file OR a GitHub Release body.
 */
export function parseExpectedSha256MatchesFromReleaseText(
  text: string | null | undefined,
  targetFileName: string
): string[] {
  if (!text || !targetFileName) return [];
  const targetBase = targetFileName.trim().split(/[\\/]/).pop()?.toLowerCase() || '';
  if (!targetBase) return [];
  const matches = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^[-*•>\s`]+/, '')
      .replace(/[`]+$/g, '')
      .trim();
    const gnuMatch = /^([a-f0-9]{64})\s+\*?([^\s`|]+)$/i.exec(cleaned);
    if (gnuMatch) {
      const hash = gnuMatch[1].toLowerCase();
      const candidateBase = gnuMatch[2].trim().split(/[\\/]/).pop()?.toLowerCase() || '';
      if (candidateBase === targetBase) {
        matches.add(hash);
      }
      continue;
    }
    const bsdMatch = /^SHA256\s*\(([^)\s`|]+)\)\s*=\s*([a-f0-9]{64})$/i.exec(cleaned);
    if (bsdMatch) {
      const candidateBase = bsdMatch[1].trim().split(/[\\/]/).pop()?.toLowerCase() || '';
      if (candidateBase === targetBase) {
        matches.add(bsdMatch[2].toLowerCase());
      }
    }
  }
  return Array.from(matches);
}

/**
 * Parses an expected 64-hex SHA-256 digest for `targetFileName` from EITHER a `SHA256SUMS`
 * file OR a GitHub Release body (including Mintlayer Core v1.5.0's two-space format:
 * `<64-hex>  Mintlayer_Node_win_1.5.0.zip`, `*filename`, or backtick-wrapped lines).
 * Fails closed (`null`) if conflicting hashes appear for the same target filename.
 */
export function parseExpectedSha256FromReleaseText(
  text: string | null | undefined,
  targetFileName: string
): string | null {
  const matches = parseExpectedSha256MatchesFromReleaseText(text, targetFileName);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Parses a GitHub Release API `assets[].digest` string (`sha256:<64-hex>`) into a normalized
 * lowercase 64-character SHA-256 hex string.
 */
export function parseGitHubAssetSha256Digest(digest: string | null | undefined): string | null {
  if (!digest || typeof digest !== 'string') return null;
  const match = /^sha256:([a-f0-9]{64})$/i.exec(digest.trim());
  return match ? match[1].toLowerCase() : null;
}

/**
 * Resolves the expected SHA-256 digest for a release asset from release body text and/or
 * GitHub API `assets[].digest`. Fails closed (`mismatch: true`, `sha256: null`) if both
 * sources provide valid hashes that disagree.
 */
export function resolveExpectedAssetSha256(opts: {
  releaseBody?: string | null;
  assetName: string;
  assetDigest?: string | null;
}): { sha256: string | null; mismatch: boolean; source: 'body_and_digest' | 'body' | 'digest' | 'none' } {
  const bodyMatches = parseExpectedSha256MatchesFromReleaseText(opts.releaseBody, opts.assetName);
  if (bodyMatches.length > 1) {
    return { sha256: null, mismatch: true, source: 'none' };
  }
  const bodySha = bodyMatches.length === 1 ? bodyMatches[0] : null;
  const digestSha = parseGitHubAssetSha256Digest(opts.assetDigest);
  if (bodySha && digestSha) {
    if (bodySha !== digestSha) {
      return { sha256: null, mismatch: true, source: 'none' };
    }
    return { sha256: bodySha, mismatch: false, source: 'body_and_digest' };
  }
  if (bodySha) return { sha256: bodySha, mismatch: false, source: 'body' };
  if (digestSha) return { sha256: digestSha, mismatch: false, source: 'digest' };
  return { sha256: null, mismatch: false, source: 'none' };
}

/**
 * Validates a `node-daemon` CLI argument vector against Mintlayer Core v1.5.0's strict
 * `ArgAction::Set` requirement on all `Option<bool>` flags.
 */
export function validateNodeDaemonCliArgs(args: readonly string[]): {
  ok: boolean;
  bareBooleanFlags: string[];
} {
  const bareBooleanFlags: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = (args[i] || '').trim();
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx >= 0) {
      const flagName = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1).toLowerCase();
      if (EXPLICIT_BOOL_FLAG_SET.has(flagName) && val !== 'true' && val !== 'false') {
        bareBooleanFlags.push(flagName);
      }
      continue;
    }
    if (EXPLICIT_BOOL_FLAG_SET.has(token)) {
      const next = (args[i + 1] || '').trim().toLowerCase();
      if (next !== 'true' && next !== 'false') {
        bareBooleanFlags.push(token);
      }
    }
  }
  return { ok: bareBooleanFlags.length === 0, bareBooleanFlags };
}

/**
 * Builds deterministic `node-daemon.exe` launch arguments matching Mintlayer Core's clap CLI:
 *  - Places top-level options (`--datadir`, and `--create-datadir-if-missing true` on v1.5.0+)
 *    strictly BEFORE the `mainnet` subcommand (`Usage: node-daemon.exe [OPTIONS] [COMMAND]`).
 *  - Omits removed legacy flags such as `--p2p-enable-mdns` (rejected by Core v1.5.x).
 *  - Conditionally passes `--enable-db-reckless-mode-in-ibd false` ONLY when detected
 *    `node-daemon` version is `>= v1.5.0` (or `--help` probe confirmed support), protecting
 *    the LMDB chainstate DB from power-loss/crash corruption during IBD without breaking v1.4.x.
 */
export function buildNodeDaemonLaunchArgs(opts: {
  dataDir: string;
  nodeBind: string;
  cookiePath?: string | null;
  nodeVersion?: string | null;
  supportsSafeIbdFlag?: boolean;
}): string[] {
  const isV150Plus = opts.supportsSafeIbdFlag === true || isCoreV150OrNewer(opts.nodeVersion);
  const args: string[] = ['--datadir', opts.dataDir];
  if (isV150Plus) {
    args.push('--create-datadir-if-missing', 'true');
  }
  args.push('mainnet', '--rpc-bind-address', opts.nodeBind);
  if (opts.cookiePath && opts.cookiePath.trim()) {
    args.push('--rpc-cookie-file', opts.cookiePath.trim());
  }
  if (isV150Plus) {
    args.push('--enable-db-reckless-mode-in-ibd', 'false');
  }
  return args;
}

/**
 * Evaluates version compatibility between `node-daemon` and `wallet-rpc-daemon`.
 * Mintlayer Core v1.5.0 changed `TimestampSearchData` wire encoding in
 * `node_find_timestamps_for_staking` / `blockprod_collect_timestamp_search_data_e2e`,
 * so both daemons MUST be upgraded together across `<1.5.0` <-> `>=1.5.0`.
 */
export function evaluateDaemonVersionCompatibility(
  nodeVersion: string | null | undefined,
  walletVersion: string | null | undefined
): {
  skewDetected: boolean;
  criticalCrossV150Skew: boolean;
  effectiveLowestVersion: string | null;
  warning: string | null;
} {
  const cleanNode = nodeVersion?.trim() || null;
  const cleanWallet = walletVersion?.trim() || null;
  if (!cleanNode || !cleanWallet) {
    return {
      skewDetected: false,
      criticalCrossV150Skew: false,
      effectiveLowestVersion: cleanNode || cleanWallet,
      warning: null,
    };
  }
  const cmp = compareCoreSemver(cleanNode, cleanWallet);
  const effectiveLowestVersion = cmp <= 0 ? cleanNode : cleanWallet;
  if (cmp === 0) {
    return {
      skewDetected: false,
      criticalCrossV150Skew: false,
      effectiveLowestVersion: cleanNode,
      warning: null,
    };
  }
  const nodeIsV150 = isCoreV150OrNewer(cleanNode);
  const walletIsV150 = isCoreV150OrNewer(cleanWallet);
  const criticalCrossV150Skew = nodeIsV150 !== walletIsV150;
  return {
    skewDetected: true,
    criticalCrossV150Skew,
    effectiveLowestVersion,
    warning: criticalCrossV150Skew
      ? `CRITICAL daemon version mismatch: node-daemon (${cleanNode}) and wallet-rpc-daemon (${cleanWallet}) straddle Mintlayer Core v1.5.0. Because TimestampSearchData wire encoding changed in v1.5.0, both daemons MUST be upgraded together or staking will fail.`
      : `Daemon version skew detected: node-daemon (${cleanNode}) differs from wallet-rpc-daemon (${cleanWallet}). Upgrade both binaries together from the same official Mintlayer Core release.`,
  };
}

/**
 * Evaluates Mintlayer Core v1.5.x (v1.5.3 recommended) & Mainnet Block `806,500` consensus upgrade readiness.
 * Note: `targetVersion` preserves the installed v1.5.x patch floor (`'v1.5.0'`, `'v1.5.1'`, or `'v1.5.2'`) when
 * an already-compatible node is below `'v1.5.3'` so backwards-compatible clients never mislabel an
 * older patch node as `"CORE v1.5.3 READY"`, while `recommendedVersion` always exposes `'v1.5.3'`.
 */
export function evaluateMainnetV150UpgradeReadiness(opts: {
  installedVersion?: string | null;
  nodeDaemonVersion?: string | null;
  walletDaemonVersion?: string | null;
  currentBlockHeight?: number | null;
}): CoreV150UpgradeReadiness {
  const skew = evaluateDaemonVersionCompatibility(opts.nodeDaemonVersion, opts.walletDaemonVersion);
  const effectiveVersion =
    skew.effectiveLowestVersion || opts.installedVersion?.trim() || RECOMMENDED_CORE_VERSION;
  const isV150 = isCoreV150OrNewer(effectiveVersion) && !skew.criticalCrossV150Skew;
  const isV151 = isCoreV151OrNewer(effectiveVersion) && !skew.criticalCrossV150Skew;
  const isV152 = isCoreV152OrNewer(effectiveVersion) && !skew.criticalCrossV150Skew;
  const isV153 = isCoreV153OrNewer(effectiveVersion) && !skew.criticalCrossV150Skew;
  const height =
    typeof opts.currentBlockHeight === 'number' &&
    Number.isFinite(opts.currentBlockHeight) &&
    opts.currentBlockHeight > 0
      ? Math.round(opts.currentBlockHeight)
      : null;
  const blocksRemaining =
    height !== null ? Math.max(0, MAINNET_V150_UPGRADE_BLOCK_HEIGHT - height) : null;
  const estimatedDaysRemaining =
    blocksRemaining !== null ? Number((blocksRemaining / BLOCKS_PER_DAY_MAINNET).toFixed(1)) : null;

  if (isV150) {
    const targetVersion = isV153
      ? RECOMMENDED_CORE_VERSION
      : isV152
        ? MINTLAYER_CORE_V152_VERSION
        : isV151
          ? MINTLAYER_CORE_V151_VERSION
          : MINTLAYER_CORE_V150_VERSION;
    const patchNote = isV153
      ? ''
      : ` Recommended maintenance release ${RECOMMENDED_CORE_VERSION} is available on GitHub Releases.`;
    return {
      targetVersion,
      recommendedVersion: RECOMMENDED_CORE_VERSION,
      activationBlockHeight: MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
      blocksRemaining,
      estimatedDaysRemaining,
      isCoreV150OrNewer: true,
      upgradeRequired: false,
      severity: 'ok',
      headline: isV153
        ? `Mintlayer Core ${effectiveVersion} ready for Mainnet Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} consensus rules`
        : `Mintlayer Core ${effectiveVersion} ready for Mainnet Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} consensus rules (${RECOMMENDED_CORE_VERSION} available)`,
      detail:
        blocksRemaining !== null
          ? `Both daemons meet Core v1.5.0+ Mainnet consensus requirements (${blocksRemaining.toLocaleString()} blocks / ~${estimatedDaysRemaining} days until Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}).${patchNote}`
          : `Running Core ${effectiveVersion} (>= v1.5.0), compatible with Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} consensus activation.${patchNote}`,
    };
  }

  const urgentThresholdBlocks = 21_600; // ~30 days
  const isCritical =
    skew.criticalCrossV150Skew ||
    (blocksRemaining !== null && blocksRemaining <= urgentThresholdBlocks);
  const remainingLabel =
    blocksRemaining !== null
      ? blocksRemaining === 0
        ? `Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} reached`
        : `${blocksRemaining.toLocaleString()} blocks (~${estimatedDaysRemaining} days) remaining until Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}`
      : `activates at Mainnet Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}`;

  return {
    targetVersion: RECOMMENDED_CORE_VERSION,
    recommendedVersion: RECOMMENDED_CORE_VERSION,
    activationBlockHeight: MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
    blocksRemaining,
    estimatedDaysRemaining,
    isCoreV150OrNewer: false,
    upgradeRequired: true,
    severity: isCritical ? 'critical' : 'warning',
    headline: skew.criticalCrossV150Skew
      ? `Action Needed: Mixed Core <1.5.0 / >=1.5.0 Daemons Detected`
      : `Core v1.5.x (${RECOMMENDED_CORE_VERSION}) Upgrade Required Before Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}`,
    detail: skew.criticalCrossV150Skew
      ? skew.warning ||
        `Upgrade node-daemon.exe and wallet-rpc-daemon.exe together to ${RECOMMENDED_CORE_VERSION}.`
      : `Running Mintlayer Core ${effectiveVersion} (${remainingLabel}). Upgrade node-daemon.exe and wallet-rpc-daemon.exe TOGETHER to v1.5.x (${RECOMMENDED_CORE_VERSION} recommended; coupled TimestampSearchData encoding & Block #806,500 consensus enforcement: kernel/PoS pool ID match, zero-amount token transfer rejection, metadata URI rules).`,
  };
}

const CORE_RPC_DEFAULT_RATE_LIMIT_BURST = 512;
const CORE_RPC_DEFAULT_RATE_LIMIT_REFILL = 128;
const CORE_RPC_MAX_BATCH_SIZE = 16;
const MAX_U32_VALUE = 4_294_967_295;

function stripTomlInlineComments(tomlContent: string): string {
  return (tomlContent || '')
    .split(/\r?\n/)
    .map((line) => {
      let inDouble = false;
      let inSingle = false;
      let escaped = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (inDouble) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inDouble = false;
          }
        } else if (inSingle) {
          if (ch === "'") inSingle = false;
        } else if (ch === '"') {
          inDouble = true;
        } else if (ch === "'") {
          inSingle = true;
        } else if (ch === '#') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function isExpandedIpv6Loopback(rawHost: string): boolean {
  if (!rawHost.includes(':')) return false;
  const clean = rawHost.toLowerCase().split('%')[0];
  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return false;
  const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
  const totalProvided = left.length + right.length;
  if (doubleColonParts.length === 1 && totalProvided !== 8) return false;
  if (doubleColonParts.length === 2 && totalProvided >= 8) return false;
  const missing = 8 - totalProvided;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(full[i])) return false;
    const val = Number.parseInt(full[i], 16);
    if (i < 7 && val !== 0) return false;
    if (i === 7 && val !== 1) return false;
  }
  return true;
}

function isLoopbackRpcBindAddress(rawBind: string): boolean {
  const bindVal = rawBind.trim();
  const bracketMatch = /^\[([^\]]+)\](?::\d+)?$/.exec(bindVal);
  let rawHost: string;
  if (bracketMatch) {
    rawHost = bracketMatch[1].trim().toLowerCase();
  } else {
    const colonCount = (bindVal.match(/:/g) || []).length;
    rawHost = colonCount > 1 ? bindVal.toLowerCase() : bindVal.split(':')[0].trim().toLowerCase();
  }
  const isIpv4Loopback =
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(rawHost) &&
    rawHost.split('.').every((octet) => Number.parseInt(octet, 10) <= 255);
  return isIpv4Loopback || rawHost === 'localhost' || isExpandedIpv6Loopback(rawHost);
}

function parsePositiveU32TomlInt(rawVal: string): number | null {
  const trimmed = rawVal.trim();
  // Strict TOML decimal positive integer (no leading zeroes like 0512, no leading/trailing/double underscores)
  if (!/^\+?[1-9](?:_?\d)*$/.test(trimmed)) return null;
  const cleaned = trimmed.replace(/^\+/, '').replace(/_/g, '');
  const parsed = Number(cleaned);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_U32_VALUE) return null;
  return parsed;
}

function parseTomlDottedPath(rawPath: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = rawPath.length;
  while (i < len) {
    while (i < len && /\s/.test(rawPath[i])) i += 1;
    if (i >= len) return null;
    const ch = rawPath[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let seg = '';
      let closed = false;
      while (i < len) {
        if (quote === '"' && rawPath[i] === '\\' && i + 1 < len) {
          seg += rawPath[i + 1];
          i += 2;
          continue;
        }
        if (rawPath[i] === quote) {
          closed = true;
          i += 1;
          break;
        }
        seg += rawPath[i];
        i += 1;
      }
      if (!closed) return null;
      segments.push(seg);
    } else {
      const start = i;
      while (i < len && rawPath[i] !== '.' && !/\s/.test(rawPath[i])) i += 1;
      const seg = rawPath.slice(start, i);
      if (!/^[A-Za-z0-9_-]+$/.test(seg)) return null;
      segments.push(seg);
    }
    while (i < len && /\s/.test(rawPath[i])) i += 1;
    if (i < len) {
      if (rawPath[i] !== '.') return null;
      i += 1;
      if (i >= len) return null;
    }
  }
  return segments.length > 0 ? segments : null;
}

function splitTopLevelTomlKeyValue(line: string): { keyPath: string[]; rawVal: string } | null {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let eqIdx = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '=') {
      eqIdx = i;
      break;
    }
  }
  if (eqIdx <= 0) return null;
  const keyPath = parseTomlDottedPath(line.slice(0, eqIdx).trim());
  if (!keyPath) return null;
  return { keyPath, rawVal: line.slice(eqIdx + 1).trim() };
}

function splitInlineTomlItems(inner: string): string[] {
  const parts: string[] = [];
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

interface ParsedTomlConfig {
  tableCounts: Map<string, number>;
  tableHeaders: string[][];
  entriesByTable: Map<string, Array<{ keyPath: string[]; rawVal: string }>>;
  syntaxErrors: string[];
}

function parseTomlDocument(content: string): ParsedTomlConfig {
  const tableCounts = new Map<string, number>();
  const tableHeaders: string[][] = [];
  const entriesByTable = new Map<string, Array<{ keyPath: string[]; rawVal: string }>>();
  const syntaxErrors: string[] = [];
  let currentKey = '';
  entriesByTable.set(currentKey, []);

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']') && !line.startsWith('[[')) {
      const inner = line.slice(1, -1).trim();
      const segs = parseTomlDottedPath(inner);
      if (!segs) {
        syntaxErrors.push(`config.toml contains malformed table header "${line}".`);
        continue;
      }
      const canonicalKey = segs.join('.');
      tableCounts.set(canonicalKey, (tableCounts.get(canonicalKey) ?? 0) + 1);
      tableHeaders.push(segs);
      currentKey = canonicalKey;
      if (!entriesByTable.has(currentKey)) {
        entriesByTable.set(currentKey, []);
      }
      continue;
    }
    const kv = splitTopLevelTomlKeyValue(line);
    if (kv) {
      const list = entriesByTable.get(currentKey) ?? [];
      list.push(kv);
      entriesByTable.set(currentKey, list);
    }
  }
  return { tableCounts, tableHeaders, entriesByTable, syntaxErrors };
}

/**
 * Validates `config.toml` version-specific keys against Mintlayer Core's strict
 * `#[serde(deny_unknown_fields)]` parsing:
 *  - `[logging]` and `[chainstate] pos_seal_activation_gate` require `>= v1.5.0`.
 *  - `[rpc] local_scanner_catch_up` requires `>= v1.5.1` (must be removed before downgrading
 *    to `v1.5.0` or `< v1.5.0`) and refuses startup unless bound to loopback with RPC auth.
 *  - `[rpc.http_rate_limit]` and `[rpc.method_rate_limit]` require `>= v1.5.2` (must be removed
 *    before downgrading below `v1.5.2`), require positive `burst` and `refill_per_second` values
 *    with strict `deny_unknown_fields`, and refuse startup when raised above defaults (`512`/`128`)
 *    unless bound to an authenticated loopback RPC listener.
 */
export function validateNodeConfigTomlForVersion(
  tomlContent: string,
  coreVersion: string | null | undefined
): { ok: boolean; warnings: string[]; advisories: string[] } {
  const warnings: string[] = [];
  const advisories: string[] = [];
  const content = stripTomlInlineComments(tomlContent || '');
  const doc = parseTomlDocument(content);
  for (const err of doc.syntaxErrors) {
    warnings.push(err);
  }

  // Case-sensitive table checks matching Rust serde/toml
  for (const [tableName, count] of doc.tableCounts.entries()) {
    if (count > 1) {
      warnings.push(
        `config.toml defines duplicate table header [${tableName}] (${count} times), which is invalid TOML.`
      );
    }
  }
  for (const segs of doc.tableHeaders) {
    const joined = segs.join('.');
    if (joined.toLowerCase() === 'rpc' && joined !== 'rpc') {
      warnings.push(
        `config.toml table header [${joined}] has invalid casing (expected lowercase [rpc]; NodeConfigFile uses deny_unknown_fields).`
      );
    }
    if (
      (joined.toLowerCase() === 'rpc.http_rate_limit' && joined !== 'rpc.http_rate_limit') ||
      (joined.toLowerCase() === 'rpc.method_rate_limit' && joined !== 'rpc.method_rate_limit')
    ) {
      warnings.push(
        `config.toml table header [${joined}] has invalid casing (expected lowercase [rpc.http_rate_limit] / [rpc.method_rate_limit]).`
      );
    }
  }

  const rootEntries = doc.entriesByTable.get('') ?? [];
  const hasLoggingSection =
    doc.tableHeaders.some((s) => s[0] === 'logging') ||
    rootEntries.some((e) => e.keyPath[0] === 'logging');
  if (hasLoggingSection && !isCoreV150OrNewer(coreVersion)) {
    warnings.push(
      `config.toml contains a Mintlayer Core v1.5.0+ [logging] section, which is rejected by older node-daemon versions (${coreVersion || '< v1.5.0'}).`
    );
  }

  const chainstateEntries = doc.entriesByTable.get('chainstate') ?? [];
  const hasPosSealGate =
    chainstateEntries.some((e) => e.keyPath.length === 1 && e.keyPath[0] === 'pos_seal_activation_gate') ||
    rootEntries.some(
      (e) =>
        (e.keyPath.length === 1 && e.keyPath[0] === 'pos_seal_activation_gate') ||
        (e.keyPath.length === 2 && e.keyPath[0] === 'chainstate' && e.keyPath[1] === 'pos_seal_activation_gate')
    );
  if (hasPosSealGate && !isCoreV150OrNewer(coreVersion)) {
    warnings.push(
      `config.toml sets pos_seal_activation_gate (introduced in Core v1.5.0; ChainstateConfigFile uses deny_unknown_fields), which is rejected by older node-daemon versions (${coreVersion || '< v1.5.0'}).`
    );
  }

  // Gather [rpc] entries (including top-level dotted `rpc.*` entries)
  const rpcDirectEntries = doc.entriesByTable.get('rpc') ?? [];
  const rpcRootDottedEntries = rootEntries
    .filter((e) => e.keyPath[0] === 'rpc' && e.keyPath.length >= 2)
    .map((e) => ({ keyPath: e.keyPath.slice(1), rawVal: e.rawVal }));
  const rpcEntries = [...rpcDirectEntries, ...rpcRootDottedEntries];
  // Fallback when snippet omits [rpc] header completely
  const effectiveRpcEntries =
    rpcEntries.length > 0 || doc.tableCounts.has('rpc') ? rpcEntries : rootEntries;

  let rpcBindValue: string | null = null;
  let noAuthEnabled = false;
  let rpcDisabled = false;
  let hasScannerCatchUp = false;
  let scannerCatchUpEnabled = false;

  for (const entry of effectiveRpcEntries) {
    if (entry.keyPath.length !== 1) continue;
    const key = entry.keyPath[0];
    const val = entry.rawVal.trim();
    if (key === 'http_bind_address' || key === 'bind_address') {
      const m = /^["']([^"']+)["']$/.exec(val);
      if (m) rpcBindValue = m[1];
    } else if (key === 'no_authentication') {
      if (val === 'true') noAuthEnabled = true;
    } else if (key === 'rpc_enabled' || key === 'http_enabled') {
      if (val === 'false') rpcDisabled = true;
    } else if (key === 'local_scanner_catch_up') {
      hasScannerCatchUp = true;
      if (val === 'true') {
        scannerCatchUpEnabled = true;
      } else if (val !== 'false') {
        warnings.push(
          `config.toml [rpc] local_scanner_catch_up="${val}" must be a lowercase TOML boolean (true or false).`
        );
      }
    }
  }

  const isNonLoopbackBind = Boolean(rpcBindValue && !isLoopbackRpcBindAddress(rpcBindValue));

  if (hasScannerCatchUp && !isCoreV151OrNewer(coreVersion)) {
    warnings.push(
      `config.toml sets [rpc] local_scanner_catch_up (introduced in Core v1.5.1 with strict deny_unknown_fields); remove local_scanner_catch_up before running or downgrading to ${coreVersion || '< v1.5.1'}.`
    );
  }
  if (scannerCatchUpEnabled) {
    if (isNonLoopbackBind && rpcBindValue) {
      warnings.push(
        `config.toml enables local_scanner_catch_up = true with non-loopback RPC bind "${rpcBindValue}"; Core v1.5.1+ refuses startup ("Local scanner catch-up requires an authenticated loopback RPC listener").`
      );
    }
    if (noAuthEnabled) {
      warnings.push(
        'config.toml enables local_scanner_catch_up = true while RPC authentication is disabled; Core v1.5.1+ refuses startup ("Local scanner catch-up requires an authenticated loopback RPC listener").'
      );
    }
    if (rpcDisabled) {
      advisories.push(
        'config.toml enables local_scanner_catch_up = true while rpc_enabled/http_enabled is false (RPC listener is disabled).'
      );
    }
    advisories.push(
      'Core v1.5.1+ local_scanner_catch_up = true requires an authenticated loopback RPC listener (cookie or user/pass on 127.0.0.1/::1), should be disabled after catch-up, and must be removed before downgrading below v1.5.1.'
    );
  }

  for (const bucketName of ['http_rate_limit', 'method_rate_limit'] as const) {
    const tableKey = `rpc.${bucketName}`;
    const hasTable = doc.tableCounts.has(tableKey);
    const subTables = doc.tableHeaders.filter(
      (s) => s.length > 2 && s[0] === 'rpc' && s[1] === bucketName
    );
    const tableEntries = doc.entriesByTable.get(tableKey) ?? [];
    const inlineOrDirectEntries = rpcEntries.filter(
      (e) => e.keyPath.length === 1 && e.keyPath[0] === bucketName
    );
    const dottedEntries = rpcEntries.filter(
      (e) => e.keyPath.length >= 2 && e.keyPath[0] === bucketName
    );

    const present =
      hasTable ||
      subTables.length > 0 ||
      inlineOrDirectEntries.length > 0 ||
      dottedEntries.length > 0;
    if (!present) continue;

    if (!isCoreV152OrNewer(coreVersion)) {
      warnings.push(
        `config.toml configures [rpc.${bucketName}] (introduced in Core v1.5.2 with strict deny_unknown_fields); remove [rpc.${bucketName}] before running or downgrading to ${coreVersion || '< v1.5.2'}.`
      );
    }

    const stylesUsed =
      (hasTable ? 1 : 0) + (inlineOrDirectEntries.length > 0 ? 1 : 0) + (dottedEntries.length > 0 ? 1 : 0);
    if (stylesUsed > 1 || inlineOrDirectEntries.length > 1) {
      warnings.push(
        `config.toml redefines [rpc.${bucketName}] across multiple table/inline/dotted forms, which is invalid TOML.`
      );
    }

    for (const sub of subTables) {
      warnings.push(
        `config.toml contains unsupported sub-table [${sub.join('.')}] inside [rpc.${bucketName}] (RateLimitConfig uses #[serde(deny_unknown_fields)]).`
      );
    }

    const bucketFields: Array<{ key: string; rawVal: string }> = [];
    for (const entry of tableEntries) {
      bucketFields.push({ key: entry.keyPath.join('.'), rawVal: entry.rawVal });
    }
    for (const entry of dottedEntries) {
      bucketFields.push({ key: entry.keyPath.slice(1).join('.'), rawVal: entry.rawVal });
    }
    for (const entry of inlineOrDirectEntries) {
      const val = entry.rawVal.trim();
      if (!val.startsWith('{') || !val.endsWith('}')) {
        warnings.push(
          `config.toml [rpc] ${bucketName}="${val}" must be a table with burst and refill_per_second fields.`
        );
        continue;
      }
      const inner = val.slice(1, -1).trim();
      if (inner) {
        for (const item of splitInlineTomlItems(inner)) {
          const kv = splitTopLevelTomlKeyValue(item);
          if (!kv) {
            warnings.push(
              `config.toml inline [rpc.${bucketName}] contains malformed entry "${item}".`
            );
          } else {
            bucketFields.push({ key: kv.keyPath.join('.'), rawVal: kv.rawVal });
          }
        }
      }
    }

    const seenKeys = new Set<string>();
    let burstVal: number | null = null;
    let refillVal: number | null = null;
    let anyRaisedBudget = false;
    let seenBurst = false;
    let seenRefill = false;

    for (const { key, rawVal } of bucketFields) {
      if (seenKeys.has(key)) {
        warnings.push(
          `config.toml [rpc.${bucketName}] defines duplicate key "${key}", which is invalid TOML.`
        );
      }
      seenKeys.add(key);

      if (key === 'burst') {
        seenBurst = true;
        const parsed = parsePositiveU32TomlInt(rawVal);
        if (parsed === null) {
          warnings.push(
            `config.toml [rpc.${bucketName}] burst="${rawVal}" must be a positive integer (>= 1, NonZeroU32).`
          );
        } else {
          burstVal = parsed;
          if (parsed > CORE_RPC_DEFAULT_RATE_LIMIT_BURST) anyRaisedBudget = true;
        }
      } else if (key === 'refill_per_second') {
        seenRefill = true;
        const parsed = parsePositiveU32TomlInt(rawVal);
        if (parsed === null) {
          warnings.push(
            `config.toml [rpc.${bucketName}] refill_per_second="${rawVal}" must be a positive integer (>= 1, NonZeroU32).`
          );
        } else {
          refillVal = parsed;
          if (parsed > CORE_RPC_DEFAULT_RATE_LIMIT_REFILL) anyRaisedBudget = true;
        }
      } else {
        warnings.push(
          `config.toml [rpc.${bucketName}] contains unknown field "${key}" (RateLimitConfig uses #[serde(deny_unknown_fields)]; only burst and refill_per_second are allowed).`
        );
      }
    }

    if (!seenBurst || !seenRefill) {
      warnings.push(
        `config.toml [rpc.${bucketName}] must specify both burst and refill_per_second (positive integers).`
      );
    }

    if (anyRaisedBudget) {
      if (isNonLoopbackBind && rpcBindValue) {
        warnings.push(
          `config.toml raises [rpc.${bucketName}] above default (${CORE_RPC_DEFAULT_RATE_LIMIT_BURST}/${CORE_RPC_DEFAULT_RATE_LIMIT_REFILL}) with non-loopback RPC bind "${rpcBindValue}"; Core v1.5.2 refuses startup ("Raised rate limits require an authenticated loopback RPC listener").`
        );
      }
      if (noAuthEnabled) {
        warnings.push(
          `config.toml raises [rpc.${bucketName}] above default (${CORE_RPC_DEFAULT_RATE_LIMIT_BURST}/${CORE_RPC_DEFAULT_RATE_LIMIT_REFILL}) while RPC authentication is disabled; Core v1.5.2 refuses startup ("Raised rate limits require an authenticated loopback RPC listener").`
        );
      }
      if (rpcDisabled) {
        advisories.push(
          `config.toml raises [rpc.${bucketName}] while rpc_enabled/http_enabled is false (RPC listener is disabled).`
        );
      }
      advisories.push(
        `Core v1.5.2 raised [rpc.${bucketName}] requires an authenticated loopback RPC listener (do not proxy to other hosts) and must be removed before downgrading below v1.5.2.`
      );
    }

    if (bucketName === 'method_rate_limit') {
      if (burstVal !== null && burstVal < CORE_RPC_MAX_BATCH_SIZE) {
        advisories.push(
          `[rpc.method_rate_limit] burst=${burstVal} is below Mintlayer Core's max JSON-RPC batch size (${CORE_RPC_MAX_BATCH_SIZE}); batches are charged all at once, so set burst >= ${CORE_RPC_MAX_BATCH_SIZE} if clients use full batches.`
        );
      }
      if (scannerCatchUpEnabled) {
        advisories.push(
          'Core v1.5.2 explicit [rpc.method_rate_limit] overrides the local_scanner_catch_up preset (1024 burst / 512 req/s).'
        );
      }
    }
  }

  return { ok: warnings.length === 0, warnings, advisories };
}

/**
 * Formats a strict zero-padded RFC 3339 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`)
 * required by Mintlayer Core v1.5.0 Wallet CLI `until_time(...)` parsing.
 */
export function formatRfc3339UtcTimestamp(dateOrMs: Date | number): string {
  const d = dateOrMs instanceof Date ? dateOrMs : new Date(dateOrMs);
  if (!Number.isFinite(d.getTime())) {
    throw new Error('Invalid timestamp provided to formatRfc3339UtcTimestamp.');
  }
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Clamps legacy Explorer API v2 `offset` pagination to Mintlayer Core v1.5.0's strict
 * `1,000,000` maximum (values above 1,000,000 return HTTP `400 offset too large`).
 */
export function clampApiV2Offset(offset: number): number {
  if (!Number.isFinite(offset) || offset <= 0) return 0;
  return Math.min(MAX_API_V2_OFFSET, Math.floor(offset));
}

/**
 * Unwraps Explorer API v2 v1.5.x listing responses that return EITHER:
 *  - a plain JSON array `[...]` when <= 1,000 rows exist, OR
 *  - an object carrying `truncated: true` wrapping the rows array (e.g. `{ "items": [...], "truncated": true }`
 *    or an endpoint-specific array field such as `utxos` / `delegations` / `results` / `data`).
 */
export function parseApiV2ListingResponse<T = unknown>(raw: unknown): {
  items: T[];
  truncated: boolean;
  valid: boolean;
} {
  if (Array.isArray(raw)) {
    return { items: raw as T[], truncated: false, valid: true };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      return {
        items: obj.items as T[],
        truncated: obj.truncated === true,
        valid: true,
      };
    }
    if (typeof obj.truncated === 'boolean') {
      for (const key of ['utxos', 'delegations', 'results', 'data', 'entries', 'rows']) {
        if (Array.isArray(obj[key])) {
          return {
            items: obj[key] as T[],
            truncated: obj.truncated === true,
            valid: true,
          };
        }
      }
      const arrayValues = Object.values(obj).filter((v) => Array.isArray(v));
      if (arrayValues.length === 1) {
        return {
          items: arrayValues[0] as T[],
          truncated: obj.truncated === true,
          valid: true,
        };
      }
    }
  }
  return { items: [], truncated: false, valid: false };
}

/**
 * Safely parses `/api/v2/address/{address}` responses, preserving Core v1.5.0's
 * `truncated: true` marker when `transaction_history` is capped at 1,000 rows.
 */
export function parseApiV2AddressResponse(raw: unknown): {
  valid: boolean;
  truncated: boolean;
  transactionHistory: unknown[];
  raw: Record<string, unknown> | null;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, truncated: false, transactionHistory: [], raw: null };
  }
  const obj = raw as Record<string, unknown>;
  const txHist = Array.isArray(obj.transaction_history) ? obj.transaction_history : [];
  return {
    valid: true,
    truncated: obj.truncated === true,
    transactionHistory: txHist,
    raw: obj,
  };
}

/**
 * Safely parses `confirmations` from Explorer API v2 `/api/v2/transaction/{tx_id}`
 * or local RPC responses, supporting integer (`0`, `12`), string (`"0"`, `"12"`), and `null`.
 */
export function parseApiV2Confirmations(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  }
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (!/^\d+$/.test(clean)) return null;
    const parsed = Number.parseInt(clean, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Parses an HTTP `Retry-After` header (integer seconds or HTTP-date) into bounded milliseconds.
 */
export function parseRetryAfterMs(
  headerVal: string | null | undefined,
  fallbackMs: number,
  maxMs = 4_000
): number {
  const clampedFallback = Math.max(50, Math.min(maxMs, Math.round(fallbackMs)));
  if (!headerVal || !headerVal.trim()) return clampedFallback;
  const trimmed = headerVal.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number.parseFloat(trimmed);
    if (Number.isFinite(sec) && sec >= 0) {
      return Math.max(50, Math.min(maxMs, Math.round(sec * 1000)));
    }
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const delta = targetMs - Date.now();
    return Math.max(50, Math.min(maxMs, Math.round(delta)));
  }
  return clampedFallback;
}

/**
 * Canonical retry/backoff policy used by external Mintlayer Mainnet Indexer queries.
 */
export const INDEXER_RETRY_BACKOFF_POLICY = {
  maxRetries: 2,
  initialDelayMs: 250,
  maxDelayMs: 2_000,
  jitter: true,
  retryAfterHonored: true,
  redirectPolicy: 'error' as const,
} as const;

export type ExternalFetchCategory = 'indexer' | 'release';

export async function performExternalFetch(
  url: string,
  init: RequestInit = {},
  _category: ExternalFetchCategory = 'indexer',
  opts: {
    fetchImpl?: typeof fetch;
    allowPlainHttpForTest?: boolean;
    timeoutMs?: number;
  } = {}
): Promise<Response> {
  const safeInit: RequestInit = {
    ...init,
    redirect: init.redirect ?? 'error',
  };
  const directFetch = opts.fetchImpl ?? fetch;
  return directFetch(url, safeInit);
}

/**
 * Performs an HTTP request with bounded retry/backoff on HTTP `429 Too Many Requests`
 * (honoring `Retry-After` and applying bounded jitter on exponential backoff), supporting
 * Mintlayer Core v1.5.x's local RPC rate limiter (default 512 burst / 128 req/s; v1.5.1 adds
 * opt-in `--rpc-local-scanner-catch-up true` raising the method bucket to 1024 burst / 512 req/s;
 * v1.5.2 adds configurable `[rpc.http_rate_limit]` and `[rpc.method_rate_limit]` TOML budgets)
 * and Explorer API v2's per-IP rate limiter (600 burst / 100 req/s).
 * Defaults to `redirect: 'error'` so captive portals cannot redirect API calls, and never
 * injects a browser `Origin` header (which API v2 v1.5.x rejects with HTTP `403`).
 */
export async function fetchWithRetry429(
  url: string,
  init: RequestInit = {},
  opts: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitter?: boolean;
    fetchImpl?: typeof fetch;
    category?: ExternalFetchCategory;
    allowPlainHttpForTest?: boolean;
    timeoutMs?: number;
    sleepImpl?: (ms: number) => Promise<void>;
  } = {}
): Promise<{ response: Response; retryCount: number; http429Count: number }> {
  const maxRetries = Math.max(0, Math.min(5, opts.maxRetries ?? 2));
  const baseDelayMs = Math.max(50, opts.baseDelayMs ?? 200);
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 3_000);
  const applyJitter = opts.jitter !== false;
  const resolvedCategory: ExternalFetchCategory =
    opts.category ?? (/api\.github\.com|github\.com/i.test(url) ? 'release' : 'indexer');
  const sleepFn =
    opts.sleepImpl ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
      }));
  const safeInit: RequestInit = {
    ...init,
    redirect: init.redirect ?? 'error',
  };

  let retryCount = 0;
  let http429Count = 0;
  while (true) {
    const res = await performExternalFetch(url, safeInit, resolvedCategory, {
      fetchImpl: opts.fetchImpl,
      allowPlainHttpForTest: opts.allowPlainHttpForTest,
      timeoutMs: opts.timeoutMs,
    });
    if (res.status !== 429) {
      return { response: res, retryCount, http429Count };
    }
    http429Count += 1;
    if (retryCount >= maxRetries || safeInit.signal?.aborted) {
      return { response: res, retryCount, http429Count };
    }
    const retryAfterHeader = res.headers.get('retry-after');
    await res.body?.cancel().catch(() => undefined);
    const expDelayMs = baseDelayMs * 2 ** retryCount;
    let backoffMs = parseRetryAfterMs(retryAfterHeader, expDelayMs, maxDelayMs);
    if (applyJitter && (!retryAfterHeader || !retryAfterHeader.trim())) {
      const jitterSpan = Math.max(10, Math.round(backoffMs * 0.25));
      const jitterOffset = Math.floor(Math.random() * jitterSpan);
      backoffMs = Math.max(50, Math.min(maxDelayMs, backoffMs + jitterOffset));
    }
    retryCount += 1;
    await sleepFn(backoffMs);
    if (safeInit.signal?.aborted) {
      return { response: res, retryCount, http429Count };
    }
  }
}

export interface MintlayerRpcPayload {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: Record<string, unknown> | unknown[];
}

export type MintlayerRpcMethod =
  | 'staking_create_pool'
  | 'staking_start'
  | 'staking_stop'
  | 'delegation_create'
  | 'delegation_stake'
  | 'delegation_withdraw'
  | 'staking_sweep_delegation'
  | 'staking_decommission_pool'
  | 'staking_decommission_pool_request'
  | 'staking_status'
  | 'staking_list_pools'
  | 'staking_pool_balance'
  | 'staking_list_created_block_ids'
  | 'staking_list_created_block_ids_paginated'
  | 'delegation_list_ids'
  | 'node_submit_transaction'
  | 'node_shutdown'
  | 'chainstate_info'
  | 'chainstate_is_initial_block_download'
  | 'p2p_get_peer_count'
  | 'transaction_get'
  | 'transaction_inspect'
  | 'wallet_info'
  | 'wallet_create'
  | 'wallet_recover'
  | 'wallet_open'
  | 'wallet_close'
  | 'shutdown'
  | 'wallet_encrypt_private_keys'
  | 'wallet_unlock_private_keys'
  | 'wallet_lock_private_keys'
  | 'wallet_show_seed_phrase'
  | 'wallet_purge_seed_phrase'
  | 'wallet_sync'
  | 'address_show'
  | 'address_new'
  | 'address_send'
  | 'address_sweep_spendable'
  | 'account_balance';

export function buildMintlayerRpcPayload(
  method: MintlayerRpcMethod,
  params: Record<string, unknown> | unknown[]
): MintlayerRpcPayload {
  return {
    jsonrpc: '2.0',
    id: Date.now(),
    method,
    params,
  };
}

function expandPositiveScientificDecimalForAtoms(raw: string): string | null {
  const m = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(raw);
  if (!m) return null;
  const intPart = m[1];
  const fracPart = m[2] || '';
  const exp = Number.parseInt(m[3], 10);
  if (!Number.isInteger(exp) || exp > 100) return null;
  if (exp < -100) return '0';
  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Exact BigInt atoms (10^11) parser for Mintlayer RPC / Indexer decimal or atom values.
 * Avoids Float64 rounding drift on Mainnet balances and rejects negative/malformed inputs.
 */
export function parseDecimalToAtoms(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'bigint') {
    return raw >= 0n ? raw : null;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if ('atoms' in obj && (typeof obj.atoms === 'string' || typeof obj.atoms === 'number' || typeof obj.atoms === 'bigint')) {
      const atomStr = String(obj.atoms).trim();
      if (/^\d+$/.test(atomStr)) {
        return BigInt(atomStr);
      }
    }
    if ('decimal' in obj) {
      return parseDecimalToAtoms(obj.decimal);
    }
    return null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    if (raw === 0) return 0n;
    const str = String(raw);
    const normalized = /[eE]/.test(str) ? expandPositiveScientificDecimalForAtoms(str) : str;
    return normalized ? parseDecimalToAtoms(normalized) : null;
  }
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return null;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(clean);
  if (!m) return null;
  const whole = BigInt(m[1]);
  const frac = (m[2] || '').slice(0, ML_ATOM_DECIMALS).padEnd(ML_ATOM_DECIMALS, '0');
  return whole * ATOMS_PER_ML + BigInt(frac);
}

export function atomsToMlNumberExact(atoms: bigint, maxDecimals = 6): number {
  if (atoms <= 0n) return 0;
  const clampedDec = Math.max(0, Math.min(ML_ATOM_DECIMALS, maxDecimals));
  const dropFactor = 10n ** BigInt(ML_ATOM_DECIMALS - clampedDec);
  const floored = atoms / dropFactor;
  if (floored <= 0n) return 0;
  if (clampedDec === 0) return Number(floored.toString());
  const scale = 10n ** BigInt(clampedDec);
  const whole = floored / scale;
  const frac = (floored % scale).toString().padStart(clampedDec, '0').replace(/0+$/, '');
  return Number(frac ? `${whole.toString()}.${frac}` : whole.toString());
}

export function parseOptionalDecimal(raw: unknown): number | null {
  const atoms = parseDecimalToAtoms(raw);
  if (atoms === null) return null;
  return atomsToMlNumberExact(atoms, 6);
}

/**
 * Parses Mintlayer margin_ratio_per_thousand from either:
 *  - percentage strings like "5.0%" or "3.5%" -> 5.0 / 3.5
 *  - integer/numeric per-thousand values like 50 or "50" -> 5.0% (50 / 10)
 *  - structured objects like { per_thousand: 50 } or { decimal: "0.05" }
 */
export function parseMarginRatioPct(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if ('per_thousand' in obj) return parseMarginRatioPct(obj.per_thousand);
    if ('value' in obj) return parseMarginRatioPct(obj.value);
    if ('decimal' in obj) {
      const dec = parseOptionalDecimal(obj.decimal);
      if (dec === null) return null;
      const pct = dec <= 1 ? dec * 100 : dec;
      return pct >= 0 && pct <= 100 ? Math.round(pct * 10) / 10 : null;
    }
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.endsWith('%')) {
      const num = Number(trimmed.slice(0, -1).trim());
      if (!Number.isFinite(num) || num < 0 || num > 100) return null;
      return Math.round(num * 10) / 10;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return null;
    // Mintlayer per-thousand integer range is 0..1000 -> 0..100%
    if (num <= 1000) {
      return Math.round((num / 10) * 10) / 10;
    }
    return null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > 1000) return null;
    return Math.round((raw / 10) * 10) / 10;
  }
  return null;
}

export async function probeMainnetPoolAndDelegationIndexer(
  poolId: string,
  delegationId?: string | null,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<{
  totalStakeMl: number | null;
  pledgeMl: number | null;
  delegationBalanceMl: number | null;
  totalStakeAtoms?: bigint | null;
  pledgeAtoms?: bigint | null;
  delegationBalanceAtoms?: bigint | null;
  costPerBlockMl: number | null;
  marginRatioPct: number | null;
  decommissionDestination: string | null;
  decommissioned: boolean | null;
  initialPledgeMl?: number | null;
  initialPledgeAtoms?: bigint | null;
  http429Count: number;
  http503Count?: number;
  errorCount: number;
}> {
  const cleanPool = (poolId || '').trim();
  const baseUrl = resolveIndexerBaseUrl(opts.baseUrl, Boolean(opts.fetchImpl));
  if (!validateMintlayerAddress(cleanPool, ['mpool']).valid || !baseUrl) {
    return {
      totalStakeMl: null,
      pledgeMl: null,
      delegationBalanceMl: null,
      totalStakeAtoms: null,
      pledgeAtoms: null,
      delegationBalanceAtoms: null,
      costPerBlockMl: null,
      marginRatioPct: null,
      decommissionDestination: null,
      decommissioned: null,
      http429Count: 0,
      http503Count: 0,
      errorCount: 0,
    };
  }
  const cleanDelg = (delegationId || '').trim();
  const hasDelg = Boolean(cleanDelg) && validateMintlayerAddress(cleanDelg, ['mdelg']).valid;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let http429Count = 0;
  let http503Count = 0;
  let errorCount = 0;
  try {
    const [poolOutcome, delgOutcome] = await Promise.all([
      fetchWithRetry429(
        `${baseUrl}/api/v2/pool/${encodeURIComponent(cleanPool)}`,
        {
          signal: controller.signal,
          redirect: 'error',
          headers: { Accept: 'application/json' },
        },
        {
          maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
          baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
          maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
          jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
          fetchImpl: opts.fetchImpl,
        }
      ).catch(() => {
        errorCount += 1;
        return null;
      }),
      hasDelg
        ? fetchWithRetry429(
            `${baseUrl}/api/v2/delegation/${encodeURIComponent(cleanDelg)}`,
            {
              signal: controller.signal,
              redirect: 'error',
              headers: { Accept: 'application/json' },
            },
            {
              maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
              baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
              maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
              jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
              fetchImpl: opts.fetchImpl,
            }
          ).catch(() => {
            errorCount += 1;
            return null;
          })
        : Promise.resolve(null),
    ]);
    const poolRes = poolOutcome?.response ?? null;
    const delgRes = delgOutcome?.response ?? null;
    http429Count += (poolOutcome?.http429Count ?? 0) + (delgOutcome?.http429Count ?? 0);

    let totalStakeMl: number | null = null;
    let pledgeMl: number | null = null;
    let totalStakeAtoms: bigint | null = null;
    let pledgeAtoms: bigint | null = null;
    let initialPledgeMl: number | null = null;
    let initialPledgeAtoms: bigint | null = null;
    let costPerBlockMl: number | null = null;
    let marginRatioPct: number | null = null;
    let decommissionDestination: string | null = null;
    let decommissioned: boolean | null = null;
    if (poolRes) {
      if (poolRes.status === 429) {
        errorCount += 1;
      } else if (poolRes.status === 503) {
        http503Count += 1;
        errorCount += 1;
      } else if (!poolRes.ok) {
        errorCount += 1;
      } else {
        const pj = (await poolRes.json()) as {
          staker_balance?: { decimal?: string; atoms?: string } | string | number;
          delegations_balance?: { decimal?: string; atoms?: string } | string | number;
          balance?: { decimal?: string; atoms?: string } | string | number;
          pledge?: { decimal?: string; atoms?: string } | string | number;
          initial_pledge?: { decimal?: string; atoms?: string } | string | number;
          initialPledge?: { decimal?: string; atoms?: string } | string | number;
          cost_per_block?: { decimal?: string; atoms?: string } | string | number;
          margin_ratio_per_thousand?: unknown;
          margin_ratio?: unknown;
          decommission_destination?: string;
          decommission_key?: string;
          decommission_address?: string;
          decommissioned?: boolean;
        };
        const MIN_POOL_PLEDGE_ATOMS = 40_000n * ATOMS_PER_ML;
        const rawStakerBalanceAtoms = parseDecimalToAtoms(pj?.staker_balance);
        const rawPledgeFieldAtoms = parseDecimalToAtoms(pj?.pledge);
        const rawExplicitInitialPledgeAtoms = parseDecimalToAtoms(
          pj?.initial_pledge ?? pj?.initialPledge
        );
        const stakerAtoms = rawStakerBalanceAtoms ?? rawPledgeFieldAtoms;
        // Only treat `pledge` as immutable initial pledge when `staker_balance` is ALSO present
        // AND `pledge` is proven distinct (`< staker_balance`) or at the exact 40,000 ML protocol floor
        // (or when a valid `initial_pledge` field is explicitly returned). Never promote an ambiguous
        // duplicate alias (`staker_balance === pledge > 40,000 ML`) into `initialPledgeAtoms`, because
        // a 120s-stale indexer response could otherwise compare `<` against a fresher live RPC staker balance.
        if (
          rawExplicitInitialPledgeAtoms !== null &&
          rawExplicitInitialPledgeAtoms >= MIN_POOL_PLEDGE_ATOMS &&
          (stakerAtoms === null || rawExplicitInitialPledgeAtoms <= stakerAtoms)
        ) {
          initialPledgeAtoms = rawExplicitInitialPledgeAtoms;
          initialPledgeMl = atomsToMlNumberExact(rawExplicitInitialPledgeAtoms, 6);
        } else if (
          rawStakerBalanceAtoms !== null &&
          rawPledgeFieldAtoms !== null &&
          rawPledgeFieldAtoms >= MIN_POOL_PLEDGE_ATOMS &&
          (rawPledgeFieldAtoms < rawStakerBalanceAtoms ||
            (rawPledgeFieldAtoms === rawStakerBalanceAtoms &&
              rawPledgeFieldAtoms === MIN_POOL_PLEDGE_ATOMS))
        ) {
          initialPledgeAtoms = rawPledgeFieldAtoms;
          initialPledgeMl = atomsToMlNumberExact(rawPledgeFieldAtoms, 6);
        }
        const delgsAtoms = parseDecimalToAtoms(pj?.delegations_balance) ?? 0n;
        const totalBalAtoms = parseDecimalToAtoms(pj?.balance);
        if (stakerAtoms !== null) {
          pledgeAtoms = stakerAtoms;
          pledgeMl = atomsToMlNumberExact(stakerAtoms, 6);
        }
        if (totalBalAtoms !== null && totalBalAtoms > 0n) {
          totalStakeAtoms = totalBalAtoms;
          totalStakeMl = atomsToMlNumberExact(totalBalAtoms, 6);
        } else if (stakerAtoms !== null) {
          totalStakeAtoms = stakerAtoms + delgsAtoms;
          totalStakeMl = atomsToMlNumberExact(totalStakeAtoms, 6);
        }
        costPerBlockMl = parseOptionalDecimal(pj?.cost_per_block);
        marginRatioPct = parseMarginRatioPct(
          pj?.margin_ratio_per_thousand ?? pj?.margin_ratio
        );
        const rawDecommDest = String(
          pj?.decommission_destination ||
            pj?.decommission_key ||
            pj?.decommission_address ||
            ''
        ).trim();
        if (rawDecommDest && validateMintlayerAddress(rawDecommDest, ['mtc']).valid) {
          decommissionDestination = rawDecommDest;
        }
        if (typeof pj?.decommissioned === 'boolean') {
          decommissioned = pj.decommissioned;
        }
      }
    }

    let delegationBalanceMl: number | null = null;
    let delegationBalanceAtoms: bigint | null = null;
    if (delgRes) {
      if (delgRes.status === 429) {
        errorCount += 1;
      } else if (delgRes.status === 503) {
        http503Count += 1;
        errorCount += 1;
      } else if (!delgRes.ok) {
        errorCount += 1;
      } else {
        const dj = (await delgRes.json()) as {
          balance?: { decimal?: string; atoms?: string } | string | number;
        };
        const dAtoms = parseDecimalToAtoms(dj?.balance);
        if (dAtoms !== null) {
          delegationBalanceAtoms = dAtoms;
          delegationBalanceMl = atomsToMlNumberExact(dAtoms, 6);
        }
      }
    }

    return {
      totalStakeMl,
      pledgeMl,
      delegationBalanceMl,
      totalStakeAtoms,
      pledgeAtoms,
      delegationBalanceAtoms,
      costPerBlockMl,
      marginRatioPct,
      decommissionDestination,
      decommissioned,
      initialPledgeMl,
      initialPledgeAtoms,
      http429Count,
      http503Count,
      errorCount,
    };
  } catch {
    return {
      totalStakeMl: null,
      pledgeMl: null,
      delegationBalanceMl: null,
      totalStakeAtoms: null,
      pledgeAtoms: null,
      delegationBalanceAtoms: null,
      costPerBlockMl: null,
      marginRatioPct: null,
      decommissionDestination: null,
      decommissioned: null,
      initialPledgeMl: null,
      initialPledgeAtoms: null,
      http429Count,
      http503Count,
      errorCount: Math.max(1, errorCount),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function probeMainnetPoolDelegationsIndexer(
  poolId: string,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<{
  ok: boolean;
  items: unknown[];
  truncated: boolean;
  http429Count: number;
  http503: boolean;
}> {
  const cleanPool = (poolId || '').trim();
  if (!validateMintlayerAddress(cleanPool, ['mpool']).valid) {
    return { ok: false, items: [], truncated: false, http429Count: 0, http503: false };
  }
  const baseUrl = (opts.baseUrl || `https://${ALLOWED_INDEXER_HOST}`).replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const { response, http429Count } = await fetchWithRetry429(
      `${baseUrl}/api/v2/pool/${encodeURIComponent(cleanPool)}/delegations`,
      { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json' } },
      {
        maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
        baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
        maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
        jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
        fetchImpl: opts.fetchImpl,
      }
    );
    if (response.status === 503) {
      return { ok: false, items: [], truncated: false, http429Count, http503: true };
    }
    if (!response.ok) {
      return { ok: false, items: [], truncated: false, http429Count, http503: false };
    }
    const parsed = parseApiV2ListingResponse(await response.json());
    return {
      ok: parsed.valid,
      items: parsed.items,
      truncated: parsed.truncated,
      http429Count,
      http503: false,
    };
  } catch {
    return { ok: false, items: [], truncated: false, http429Count: 0, http503: false };
  } finally {
    clearTimeout(timeout);
  }
}

export async function probeMainnetAddressIndexer(
  address: string,
  opts: {
    endpoint?: 'summary' | 'spendable-utxos' | 'all-utxos' | 'delegations';
    fetchImpl?: typeof fetch;
    baseUrl?: string;
  } = {}
): Promise<{
  status: 'ok' | 'catchup_in_progress' | 'rate_limited' | 'error';
  truncated: boolean;
  items: unknown[];
  raw: Record<string, unknown> | null;
  http429Count: number;
}> {
  const cleanAddr = (address || '').trim();
  if (!validateMintlayerAddress(cleanAddr, ['mtc']).valid) {
    return { status: 'error', truncated: false, items: [], raw: null, http429Count: 0 };
  }
  const baseUrl = resolveIndexerBaseUrl(opts.baseUrl, Boolean(opts.fetchImpl));
  if (!baseUrl) {
    return { status: 'error', truncated: false, items: [], raw: null, http429Count: 0 };
  }
  const endpoint = opts.endpoint ?? 'summary';
  const suffix = endpoint === 'summary' ? '' : `/${endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const { response, http429Count } = await fetchWithRetry429(
      `${baseUrl}/api/v2/address/${encodeURIComponent(cleanAddr)}${suffix}`,
      { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json' } },
      {
        maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
        baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
        maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
        jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
        fetchImpl: opts.fetchImpl,
      }
    );
    if (response.status === 503) {
      return { status: 'catchup_in_progress', truncated: false, items: [], raw: null, http429Count };
    }
    if (response.status === 429) {
      return { status: 'rate_limited', truncated: false, items: [], raw: null, http429Count };
    }
    if (!response.ok) {
      return { status: 'error', truncated: false, items: [], raw: null, http429Count };
    }
    const json = await response.json();
    if (endpoint === 'summary') {
      const parsed = parseApiV2AddressResponse(json);
      return {
        status: parsed.valid ? 'ok' : 'error',
        truncated: parsed.truncated,
        items: parsed.transactionHistory,
        raw: parsed.raw,
        http429Count,
      };
    }
    const listing = parseApiV2ListingResponse(json);
    return {
      status: listing.valid ? 'ok' : 'error',
      truncated: listing.truncated,
      items: listing.items,
      raw: null,
      http429Count,
    };
  } catch {
    return { status: 'error', truncated: false, items: [], raw: null, http429Count: 0 };
  } finally {
    clearTimeout(timeout);
  }
}

export async function probeMainnetFeerateIndexer(
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<{
  ok: boolean;
  feerate: string | number | null;
  unavailable503: boolean;
  http429Count: number;
}> {
  const baseUrl = (opts.baseUrl || `https://${ALLOWED_INDEXER_HOST}`).replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const { response, http429Count } = await fetchWithRetry429(
      `${baseUrl}/api/v2/feerate`,
      { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json' } },
      {
        maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
        baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
        maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
        jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
        fetchImpl: opts.fetchImpl,
      }
    );
    if (response.status === 503) {
      return { ok: false, feerate: null, unavailable503: true, http429Count };
    }
    if (!response.ok) {
      return { ok: false, feerate: null, unavailable503: false, http429Count };
    }
    const raw = (await response.json()) as unknown;
    const val =
      typeof raw === 'string' || typeof raw === 'number'
        ? raw
        : raw && typeof raw === 'object' && 'amount_per_kb' in raw
          ? String((raw as { amount_per_kb?: unknown }).amount_per_kb ?? '')
          : null;
    return { ok: val !== null && val !== '', feerate: val, unavailable503: false, http429Count };
  } catch {
    return { ok: false, feerate: null, unavailable503: false, http429Count: 0 };
  } finally {
    clearTimeout(timeout);
  }
}

export interface MainnetTransactionIndexerResult {
  status: 'confirmed' | 'mempool' | 'not_found' | 'error';
  blockHeight?: number | null;
  blockId?: string | null;
  confirmations?: number | null;
  timestamp?: number | null;
  inputs?: unknown[];
  outputs?: unknown[];
  http503?: boolean;
  http429?: boolean;
}

export async function probeMainnetTransactionIndexer(
  txId: string,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<MainnetTransactionIndexerResult> {
  const cleanTx = (txId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanTx)) {
    return { status: 'error' };
  }
  const baseUrl = resolveIndexerBaseUrl(opts.baseUrl, Boolean(opts.fetchImpl));
  if (!baseUrl) {
    return { status: 'error' };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const { response: res } = await fetchWithRetry429(
      `${baseUrl}/api/v2/transaction/${encodeURIComponent(cleanTx)}`,
      {
        signal: controller.signal,
        redirect: 'error',
        headers: { Accept: 'application/json' },
      },
      {
        maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
        baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
        maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
        jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
        fetchImpl: opts.fetchImpl,
      }
    );
    if (res.status === 404) {
      return { status: 'not_found' };
    }
    if (res.status === 503) {
      return { status: 'error', http503: true };
    }
    if (res.status === 429) {
      return { status: 'error', http429: true };
    }
    if (!res.ok) {
      return { status: 'error' };
    }
    const json = (await res.json()) as {
      block_id?: string | null;
      block_height?: number | string | null;
      confirmations?: number | string | null;
      timestamp?: number | string | { timestamp?: number | string } | null;
      inputs?: unknown[];
      outputs?: unknown[];
    };
    const blockId =
      typeof json?.block_id === 'string' && json.block_id.trim().length > 0
        ? json.block_id.trim().toLowerCase()
        : null;
    let height = parsePositiveIntegerField(json?.block_height);
    if (height === null && blockId && /^[0-9a-f]{64}$/.test(blockId)) {
      const blkRes = await probeMainnetBlockHeightById(blockId, {
        fetchImpl: opts.fetchImpl,
        baseUrl,
      });
      if (blkRes.ok && blkRes.blockHeight !== null) {
        height = blkRes.blockHeight;
      }
    }
    const confirmations = parseApiV2Confirmations(json?.confirmations);
    const rawTs = json?.timestamp;
    const timestamp =
      parsePositiveIntegerField(rawTs) ??
      (rawTs && typeof rawTs === 'object'
        ? parsePositiveIntegerField((rawTs as { timestamp?: unknown }).timestamp)
        : null);
    const inputs = Array.isArray(json?.inputs) ? json.inputs : [];
    const outputs = Array.isArray(json?.outputs) ? json.outputs : [];
    const isConfirmed =
      Boolean(blockId) ||
      (height !== null && height > 0) ||
      (confirmations !== null && confirmations > 0);
    return {
      status: isConfirmed ? 'confirmed' : 'mempool',
      blockHeight: height,
      blockId,
      confirmations,
      timestamp,
      inputs,
      outputs,
    };
  } catch {
    return { status: 'error' };
  } finally {
    clearTimeout(timeout);
  }
}

export interface DiscoveredOnChainLock {
  kind: 'pool_decommission' | 'delegation_unstake';
  txHash: string;
  outputIndex: number;
  amountMl: number;
  destinationAddress: string;
  poolId: string;
  delegationId: string | null;
  lockType: 'ForBlockCount' | 'UntilHeight';
  lockValue: number;
  startHeight: number | null;
  unlockHeight: number | null;
  totalBlocks: number;
  blocksRemaining: number;
  pendingMempool: boolean;
  startedAt: string;
}

function parseApiV2OutputTimeLock(
  rawLock: unknown
): { lockType: 'ForBlockCount' | 'UntilHeight'; lockValue: number } | null {
  if (!rawLock || typeof rawLock !== 'object' || Array.isArray(rawLock)) return null;
  const obj = rawLock as Record<string, unknown>;
  const extractLockNumber = (
    val: unknown,
    keys: string[]
  ): number | null => {
    const direct = parsePositiveIntegerField(val);
    if (direct !== null) return direct;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      for (const k of keys) {
        const parsed = parsePositiveIntegerField(rec[k]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  };
  if (typeof obj.type === 'string') {
    if (obj.type === 'ForBlockCount') {
      const val = extractLockNumber(obj.content ?? obj.value ?? obj.count ?? obj.block_count, [
        'count',
        'block_count',
        'blocks',
        'value',
      ]);
      return val !== null ? { lockType: 'ForBlockCount', lockValue: val } : null;
    }
    if (obj.type === 'UntilHeight') {
      const val = extractLockNumber(obj.content ?? obj.value ?? obj.height ?? obj.block_height, [
        'height',
        'block_height',
        'value',
      ]);
      return val !== null ? { lockType: 'UntilHeight', lockValue: val } : null;
    }
  }
  if ('ForBlockCount' in obj) {
    const val = extractLockNumber(obj.ForBlockCount, ['count', 'block_count', 'blocks', 'value']);
    return val !== null ? { lockType: 'ForBlockCount', lockValue: val } : null;
  }
  if ('UntilHeight' in obj) {
    const val = extractLockNumber(obj.UntilHeight, ['height', 'block_height', 'value']);
    return val !== null ? { lockType: 'UntilHeight', lockValue: val } : null;
  }
  return null;
}

function extractCoinAmountMlFromApiV2Value(rawValue: unknown): number | null {
  if (rawValue === null || rawValue === undefined) return null;
  if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    const obj = rawValue as Record<string, unknown>;
    const valueType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
    if (
      (valueType && valueType !== 'coin') ||
      'token_id' in obj ||
      'TokenV1' in obj ||
      'Token' in obj
    ) {
      return null;
    }
    const candidate = obj.amount ?? obj.Coin ?? obj.coin ?? obj;
    const atoms = parseDecimalToAtoms(candidate);
    if (atoms === null || atoms <= 0n) return null;
    return atomsToMlNumberExact(atoms, 6);
  }
  const atoms = parseDecimalToAtoms(rawValue);
  if (atoms === null || atoms <= 0n) return null;
  return atomsToMlNumberExact(atoms, 6);
}

function classifyTxOriginFromInputs(inputs: unknown[] | undefined): {
  kind: 'pool_decommission' | 'delegation_unstake';
  poolId: string;
  delegationId: string | null;
} {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    return { kind: 'delegation_unstake', poolId: '', delegationId: null };
  }
  let foundDelegationId: string | null = null;
  let foundPoolId = '';
  let isPoolDecomm = false;

  for (const rawItem of inputs) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    const inp =
      item.input && typeof item.input === 'object' && !Array.isArray(item.input)
        ? (item.input as Record<string, unknown>)
        : item;
    const spentUtxo =
      item.utxo && typeof item.utxo === 'object' && !Array.isArray(item.utxo)
        ? (item.utxo as Record<string, unknown>)
        : null;

    const spentType = typeof spentUtxo?.type === 'string' ? spentUtxo.type : '';
    if (
      spentType === 'CreateStakePool' ||
      spentType === 'ProduceBlockFromStake' ||
      (spentUtxo && ('CreateStakePool' in spentUtxo || 'ProduceBlockFromStake' in spentUtxo))
    ) {
      isPoolDecomm = true;
      const nested =
        (spentUtxo?.CreateStakePool as Record<string, unknown> | undefined) ??
        (spentUtxo?.ProduceBlockFromStake as Record<string, unknown> | undefined) ??
        spentUtxo;
      const candPool = String(
        nested?.pool_id ?? nested?.poolId ?? inp.pool_id ?? inp.poolId ?? ''
      ).trim();
      if (candPool && validateMintlayerAddress(candPool, ['mpool']).valid) {
        foundPoolId = candPool;
      }
    }

    const acctType = typeof inp.account_type === 'string' ? inp.account_type : '';
    const nestedDelg =
      inp.DelegationBalance && typeof inp.DelegationBalance === 'object'
        ? (inp.DelegationBalance as Record<string, unknown>)
        : null;
    if (acctType === 'DelegationBalance' || nestedDelg !== null || typeof inp.delegation_id === 'string') {
      const candDelg = String(
        inp.delegation_id ?? inp.delegationId ?? nestedDelg?.delegation_id ?? nestedDelg?.delegationId ?? ''
      ).trim();
      if (candDelg && validateMintlayerAddress(candDelg, ['mdelg']).valid) {
        foundDelegationId = candDelg;
      }
    }
  }

  if (isPoolDecomm) {
    return { kind: 'pool_decommission', poolId: foundPoolId, delegationId: foundDelegationId };
  }
  return { kind: 'delegation_unstake', poolId: foundPoolId, delegationId: foundDelegationId };
}

export async function discoverOnChainUnbondingLocks(
  addresses: string[],
  currentTipHeight: number,
  opts: {
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    maxAddresses?: number;
    maxTransactions?: number;
    pacingMs?: number;
  } = {}
): Promise<{
  ok: boolean;
  locks: DiscoveredOnChainLock[];
  queriedAddresses: number;
  queriedTransactions: number;
  skippedOffline?: boolean;
  rateLimited?: boolean;
}> {
  const baseUrl = resolveIndexerBaseUrl(opts.baseUrl, Boolean(opts.fetchImpl));
  if (!baseUrl) {
    return {
      ok: false,
      locks: [],
      queriedAddresses: 0,
      queriedTransactions: 0,
      skippedOffline: true,
    };
  }

  const maxAddresses = Math.max(1, Math.min(32, opts.maxAddresses ?? 16));
  const maxTransactions = Math.max(1, Math.min(64, opts.maxTransactions ?? 64));
  const pacingMs =
    typeof opts.pacingMs === 'number' && Number.isFinite(opts.pacingMs) && opts.pacingMs >= 0
      ? opts.pacingMs
      : isLoopbackHttpUrl(baseUrl)
        ? 0
        : 100;

  const uniqueAddresses: string[] = [];
  const seenAddr = new Set<string>();
  for (const rawAddr of addresses || []) {
    const clean = (rawAddr || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seenAddr.has(key)) continue;
    if (!validateMintlayerAddress(clean, ['mtc']).valid) continue;
    seenAddr.add(key);
    uniqueAddresses.push(clean);
    if (uniqueAddresses.length >= maxAddresses) break;
  }

  if (uniqueAddresses.length === 0) {
    return { ok: true, locks: [], queriedAddresses: 0, queriedTransactions: 0 };
  }

  const sleep = (ms: number) =>
    ms <= 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          t.unref?.();
        });

  interface RawLockedUtxo {
    txId: string;
    outputIndex: number;
    amountMl: number;
    destinationAddress: string;
    lockType: 'ForBlockCount' | 'UntilHeight';
    lockValue: number;
  }

  const candidateUtxos: RawLockedUtxo[] = [];
  const seenOutpoints = new Set<string>();
  let rateLimited = false;
  let anyAddressOk = false;

  const addrConcurrency = 3;
  for (let i = 0; i < uniqueAddresses.length; i += addrConcurrency) {
    if (i > 0 && pacingMs > 0) await sleep(pacingMs);
    const batch = uniqueAddresses.slice(i, i + addrConcurrency);
    const batchRes = await Promise.all(
      batch.map(async (addr) => ({
        addr,
        res: await probeMainnetAddressIndexer(addr, {
          endpoint: 'all-utxos',
          baseUrl,
          fetchImpl: opts.fetchImpl,
        }),
      }))
    );
    for (const { addr, res } of batchRes) {
      if (res.status === 'rate_limited') {
        rateLimited = true;
        continue;
      }
      if (res.status !== 'ok') continue;
      anyAddressOk = true;
      for (const rawEntry of res.items) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
        const entry = rawEntry as Record<string, unknown>;
        const outpoint =
          entry.outpoint && typeof entry.outpoint === 'object' && !Array.isArray(entry.outpoint)
            ? (entry.outpoint as Record<string, unknown>)
            : null;
        const rawUtxo =
          entry.utxo && typeof entry.utxo === 'object' && !Array.isArray(entry.utxo)
            ? (entry.utxo as Record<string, unknown>)
            : entry;
        const lockedBody =
          rawUtxo.type === 'LockThenTransfer'
            ? rawUtxo
            : rawUtxo.LockThenTransfer &&
                typeof rawUtxo.LockThenTransfer === 'object' &&
                !Array.isArray(rawUtxo.LockThenTransfer)
              ? (rawUtxo.LockThenTransfer as Record<string, unknown>)
              : null;
        if (!lockedBody) continue;

        const sourceType = String(outpoint?.source_type ?? 'Transaction').trim().toLowerCase();
        if (sourceType && sourceType !== 'transaction') continue;

        const txId = String(
          outpoint?.source_id ?? outpoint?.tx_id ?? entry.tx_id ?? entry.transaction_id ?? ''
        )
          .trim()
          .toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(txId)) continue;

        const rawIdx = Number(outpoint?.index ?? outpoint?.vout ?? entry.output_index ?? 0);
        const outputIndex = Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : 0;

        const outpointKey = `${txId}:${outputIndex}`;
        if (seenOutpoints.has(outpointKey)) continue;

        const parsedLock = parseApiV2OutputTimeLock(lockedBody.lock ?? lockedBody.timelock);
        if (!parsedLock) continue;

        const amountMl = extractCoinAmountMlFromApiV2Value(lockedBody.value ?? lockedBody.amount);
        if (amountMl === null || amountMl <= 0) continue;

        const rawDest = String(lockedBody.destination ?? '').trim();
        const destinationAddress =
          rawDest && validateMintlayerAddress(rawDest, ['mtc']).valid ? rawDest : addr;

        seenOutpoints.add(outpointKey);
        candidateUtxos.push({
          txId,
          outputIndex,
          amountMl,
          destinationAddress,
          lockType: parsedLock.lockType,
          lockValue: parsedLock.lockValue,
        });
      }
    }
    if (rateLimited) break;
  }

  // Deduplicate unique txIds across all discovered LockThenTransfer UTXOs (max 64 unique txs per pass)
  const uniqueTxIds: string[] = [];
  const seenTx = new Set<string>();
  for (const u of candidateUtxos) {
    if (!seenTx.has(u.txId)) {
      seenTx.add(u.txId);
      uniqueTxIds.push(u.txId);
      if (uniqueTxIds.length >= maxTransactions) break;
    }
  }

  const txDetailsById = new Map<string, MainnetTransactionIndexerResult>();
  const txConcurrency = 3;
  for (let i = 0; i < uniqueTxIds.length; i += txConcurrency) {
    if (i > 0 && pacingMs > 0) await sleep(pacingMs);
    const batch = uniqueTxIds.slice(i, i + txConcurrency);
    const batchRes = await Promise.all(
      batch.map(async (txId) => ({
        txId,
        info: await probeMainnetTransactionIndexer(txId, {
          baseUrl,
          fetchImpl: opts.fetchImpl,
        }),
      }))
    );
    for (const { txId, info } of batchRes) {
      if (info.http429) {
        rateLimited = true;
      }
      txDetailsById.set(txId, info);
    }
    if (rateLimited) break;
  }

  const tip =
    typeof currentTipHeight === 'number' && Number.isFinite(currentTipHeight) && currentTipHeight > 0
      ? Math.round(currentTipHeight)
      : 0;
  const locks: DiscoveredOnChainLock[] = [];

  for (const u of candidateUtxos) {
    const txInfo = txDetailsById.get(u.txId);
    const txBlockHeight =
      typeof txInfo?.blockHeight === 'number' &&
      Number.isFinite(txInfo.blockHeight) &&
      txInfo.blockHeight > 0
        ? Math.round(txInfo.blockHeight)
        : null;
    const txBlockId = txInfo?.blockId ?? null;
    const txConfirmations = txInfo?.confirmations ?? null;
    const pendingMempool =
      txBlockHeight === null && !txBlockId && txConfirmations === 0;
    const origin = classifyTxOriginFromInputs(txInfo?.inputs);

    let startHeight: number | null = null;
    let unlockHeight: number | null = null;
    let totalBlocks = 7200;
    let blocksRemaining = 7200;

    if (u.lockType === 'ForBlockCount') {
      totalBlocks = Math.max(1, u.lockValue);
      startHeight = !pendingMempool && txBlockHeight !== null ? txBlockHeight : null;
      unlockHeight = startHeight !== null ? startHeight + totalBlocks : null;
      blocksRemaining = pendingMempool
        ? totalBlocks
        : unlockHeight !== null && tip > 0
          ? Math.max(0, unlockHeight - tip)
          : totalBlocks;
    } else {
      unlockHeight = Math.max(1, u.lockValue);
      startHeight = !pendingMempool && txBlockHeight !== null ? txBlockHeight : null;
      totalBlocks =
        startHeight !== null && unlockHeight > startHeight
          ? unlockHeight - startHeight
          : 7200;
      blocksRemaining = pendingMempool
        ? totalBlocks
        : tip > 0
          ? Math.max(0, unlockHeight - tip)
          : totalBlocks;
    }

    const startedAt =
      typeof txInfo?.timestamp === 'number' &&
      Number.isFinite(txInfo.timestamp) &&
      txInfo.timestamp > 1_600_000_000
        ? new Date(txInfo.timestamp * 1000).toISOString()
        : new Date().toISOString();

    locks.push({
      kind: origin.kind,
      txHash: u.txId,
      outputIndex: u.outputIndex,
      amountMl: u.amountMl,
      destinationAddress: u.destinationAddress,
      poolId: origin.poolId,
      delegationId: origin.delegationId,
      lockType: u.lockType,
      lockValue: u.lockValue,
      startHeight,
      unlockHeight,
      totalBlocks,
      blocksRemaining,
      pendingMempool,
      startedAt,
    });
  }

  return {
    ok: anyAddressOk || !rateLimited,
    locks,
    queriedAddresses: uniqueAddresses.length,
    queriedTransactions: txDetailsById.size,
    ...(rateLimited ? { rateLimited: true } : {}),
  };
}

export async function probeMintlayerMainnetIndexer(): Promise<{
  connected: boolean;
  chainHeight: number | null;
  tipTimestamp: string | null;
  poolCount: number | null;
  networkStakeMl: number | null;
  sourceLabel: string;
}> {
  const configuredUrl = process.env.MINTLAYER_INDEXER_URL || 'https://api-server.mintlayer.org';
  try {
    const parsed = new URL(configuredUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname !== ALLOWED_INDEXER_HOST) {
      return {
        connected: false,
        chainHeight: null,
        tipTimestamp: null,
        poolCount: null,
        networkStakeMl: null,
        sourceLabel: 'Mintlayer Protocol Reference Parameters (Indexer host restricted)',
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let tipRes: Response;
    let statsRes: Response | null;
    try {
      const [tipOutcome, statsOutcome] = await Promise.all([
        fetchWithRetry429(
          `https://${ALLOWED_INDEXER_HOST}/api/v2/chain/tip`,
          {
            signal: controller.signal,
            redirect: 'error',
            headers: { Accept: 'application/json' },
          },
          {
            maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
            baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
            maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
            jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
          }
        ),
        fetchWithRetry429(
          `https://${ALLOWED_INDEXER_HOST}/api/v2/statistics/coin`,
          {
            signal: controller.signal,
            redirect: 'error',
            headers: { Accept: 'application/json' },
          },
          {
            maxRetries: INDEXER_RETRY_BACKOFF_POLICY.maxRetries,
            baseDelayMs: INDEXER_RETRY_BACKOFF_POLICY.initialDelayMs,
            maxDelayMs: INDEXER_RETRY_BACKOFF_POLICY.maxDelayMs,
            jitter: INDEXER_RETRY_BACKOFF_POLICY.jitter,
          }
        ).catch(() => null),
      ]);
      tipRes = tipOutcome.response;
      statsRes = statsOutcome?.response ?? null;
    } finally {
      clearTimeout(timeout);
    }

    if (!tipRes.ok) {
      const statusDetail =
        tipRes.status === 503
          ? 'Indexer catching up — HTTP 503'
          : tipRes.status === 429
            ? 'Indexer rate-limited — HTTP 429'
            : 'Indexer temporarily unavailable';
      return {
        connected: false,
        chainHeight: null,
        tipTimestamp: null,
        poolCount: null,
        networkStakeMl: null,
        sourceLabel: `Mintlayer Protocol Reference Parameters (${statusDetail})`,
      };
    }

    const tipJson = (await tipRes.json()) as {
      block_height?: number;
      block_timestamp?: number | { timestamp?: number };
      timestamp?: number | { timestamp?: number };
    };
    const chainHeight = typeof tipJson.block_height === 'number' ? tipJson.block_height : null;
    const rawTs = tipJson.block_timestamp ?? tipJson.timestamp;
    const tsSec =
      typeof rawTs === 'number'
        ? rawTs
        : rawTs && typeof rawTs === 'object' && typeof rawTs.timestamp === 'number'
          ? rawTs.timestamp
          : null;
    const tipTimestamp =
      tsSec && Number.isFinite(tsSec) && tsSec > 1_600_000_000
        ? new Date(tsSec * 1000).toISOString()
        : null;

    let networkStakeMl: number | null = null;
    if (statsRes && statsRes.ok) {
      const statsJson = (await statsRes.json()) as { staked?: { decimal?: string } };
      const parsedStake = Number(statsJson?.staked?.decimal);
      if (Number.isFinite(parsedStake) && parsedStake > 0) {
        networkStakeMl = Math.round(parsedStake);
      }
    }

    return {
      connected: chainHeight !== null,
      chainHeight,
      tipTimestamp,
      poolCount: null,
      networkStakeMl,
      sourceLabel:
        chainHeight !== null
          ? `Live Mintlayer Mainnet Indexer (${ALLOWED_INDEXER_HOST})`
          : 'Mintlayer Protocol Reference Parameters',
    };
  } catch {
    return {
      connected: false,
      chainHeight: null,
      tipTimestamp: null,
      poolCount: null,
      networkStakeMl: null,
      sourceLabel: 'Mintlayer Protocol Reference Parameters (Offline / Local Simulation)',
    };
  }
}

const ALLOWED_PRICE_HOST = 'api.coingecko.com';

export async function probeLiveMlUsdPrice(): Promise<{
  connected: boolean;
  priceUsd: number | null;
  sourceLabel: string;
}> {
  try {
    const url = new URL(
      'https://api.coingecko.com/api/v3/simple/price?ids=mintlayer&vs_currencies=usd'
    );
    if (url.protocol !== 'https:' || url.hostname !== ALLOWED_PRICE_HOST) {
      return {
        connected: false,
        priceUsd: null,
        sourceLabel: 'Cached ML price (host restricted)',
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    let res: Response;
    try {
      res = await performExternalFetch(
        url.toString(),
        {
          signal: controller.signal,
          redirect: 'error',
          headers: { Accept: 'application/json' },
        },
        'indexer'
      );
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      return {
        connected: false,
        priceUsd: null,
        sourceLabel: 'Cached ML reference price (live feed temporarily unavailable)',
      };
    }

    const json = (await res.json()) as { mintlayer?: { usd?: number } };
    const price = json?.mintlayer?.usd;
    if (typeof price === 'number' && Number.isFinite(price) && price > 0) {
      return {
        connected: true,
        priceUsd: Number(price.toFixed(6)),
        sourceLabel: 'Live ML Market Price (CoinGecko)',
      };
    }

    return {
      connected: false,
      priceUsd: null,
      sourceLabel: 'Cached ML reference price (live feed returned empty)',
    };
  } catch {
    return {
      connected: false,
      priceUsd: null,
      sourceLabel: 'Cached ML reference price (offline fallback — manual entry available)',
    };
  }
}

export function buildDefaultBenchmark(
  indexerProbe?: {
    connected: boolean;
    chainHeight: number | null;
    poolCount: number | null;
  networkStakeMl: number | null;
    sourceLabel: string;
  }
): NetworkBenchmark {
  return {
    sourceLabel:
      indexerProbe?.sourceLabel ||
      'Mintlayer Protocol Reference Parameters (No Fabricated Live Price)',
    liveIndexerConnected: indexerProbe?.connected ?? false,
    liveChainHeight: indexerProbe?.chainHeight ?? null,
    livePoolCount: indexerProbe?.poolCount ?? null,
    liveNetworkStakeMl: indexerProbe?.networkStakeMl ?? null,
    protocolEffectiveBalanceCapMl: OPTIMAL_POOL_SATURATION_CAP_ML,
    protocolMinPledgeMl: 40_000,
    protocolUnbondingBlocks: 7_200,
    protocolBlockTimeSeconds: 120,
    fairMarket: {
      medianCostPerBlockMl: 5,
      medianMarginRatioPct: 5.0,
      typicalSaturationHeadroomPct: 68,
      // Transparent modeled range based on protocol emission schedule & active stake ratio
      estimatedAnnualYieldRangePct: [14.5, 19.2],
    },
    recommendedOptimal: {
      costPerBlockMl: 2,
      marginRatioPct: 3.5,
      targetSaturationPct: 82,
      selfDelegationMl: 100,
      oversaturationThresholdPct: 105,
      holdDays: 7,
      rationale:
        'Lower Cost per Block (2 ML) and competitive 3.5% Margin Ratio attract external delegators up to ~82% of Mintlayer Core’s 599,990.8 ML saturation threshold (z = final_supply / 1000) while leaving headroom before pledge-weighted yield dilution. A 100 ML self-delegation slot enables continuous reward harvesting to your Main Wallet without decommissioning.',
    },
  };
}

export interface Windows11ArtifactsConfig {
  autoResumeAfterReboot: boolean;
  keepPcAwakeWhileStaking: boolean;
  nodeRpcBind: string;
  walletRpcBind: string;
  hudBindAddress?: string;
  hudPort?: number;
  authMode?: WalletRpcAuthMode;
  belowNormalDuringSync?: boolean;
  installedCoreVersion?: string;
  minSupportedCoreVersion?: string;
  maxAuditedCoreVersion?: string;
  maxTestedCoreVersionExclusive?: string;
  supportedCoreRangeLabel?: string;
}

/**
 * Defensively extracts and validates a loopback TCP port (`1024..65535`) from a `host:port`
 * bind string or numeric string, returning `fallbackPort` on any malformed or out-of-range value.
 */
export function extractValidatedLoopbackPort(
  bindAddress: string | number | null | undefined,
  fallbackPort: number
): number {
  const raw = typeof bindAddress === 'number' ? String(bindAddress) : (bindAddress || '').trim();
  const match = /:(\d+)$/.exec(raw);
  const candidateStr = match ? match[1] : /^\d+$/.test(raw) ? raw : '';
  if (/^\d+$/.test(candidateStr)) {
    const parsed = Number.parseInt(candidateStr, 10);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
      return parsed;
    }
  }
  return fallbackPort;
}

/**
 * Converts the flat `WindowsDeploymentArtifact[]` array into the structured `Windows11Artifacts`
 * object defined in `src/shared/types.ts`.
 */
export function toStructuredWindows11Artifacts(
  items: readonly WindowsDeploymentArtifact[]
): Windows11Artifacts {
  const byId = new Map<string, string>();
  for (const item of items) {
    byId.set(item.id, item.content);
  }
  return {
    watchdogPs1: byId.get('ps-watchdog') || '',
    taskSchedulerXml: byId.get('task-xml') || '',
    items: [...items],
  };
}

/**
 * Generates both the structured `Windows11Artifacts` map and its `items` array.
 */
export function generateWindows11ArtifactsStructured(
  config: Windows11ArtifactsConfig
): Windows11Artifacts {
  return toStructuredWindows11Artifacts(generateWindows11Artifacts(config));
}

export function generateWindows11Artifacts(
  config: Windows11ArtifactsConfig
): WindowsDeploymentArtifact[] {
  const belowNormalDuringSync = config.belowNormalDuringSync ?? true;
  const authMode: WalletRpcAuthMode = config.authMode === 'user_pass' ? 'user_pass' : 'cookie_file';
  const nodePort = extractValidatedLoopbackPort(config.nodeRpcBind, 3030);
  const walletPort = extractValidatedLoopbackPort(config.walletRpcBind, 3034);
  const hudPort = extractValidatedLoopbackPort(
    config.hudBindAddress ?? config.hudPort ?? process.env.PORT,
    3000
  );
  const avoidPortsList = Array.from(new Set([3000, 3001, hudPort])).sort((a, b) => a - b);
  const avoidPortsPs = avoidPortsList.join(', ');

  const sanitizeBound = (v: string | undefined, fallback: string): string => {
    const clean = (v || '').trim();
    return /^v\d+\.\d+\.\d+$/.test(clean) ? clean : fallback;
  };
  const minSupportedVer = sanitizeBound(config.minSupportedCoreVersion, MIN_SUPPORTED_CORE_VERSION);
  const maxAuditedVer = sanitizeBound(config.maxAuditedCoreVersion, MAX_AUDITED_CORE_VERSION);
  const maxTestedExclusiveVer = sanitizeBound(
    config.maxTestedCoreVersionExclusive,
    MAX_TESTED_CORE_VERSION_EXCLUSIVE
  );
  const supportedRangeLabel = (config.supportedCoreRangeLabel || SUPPORTED_CORE_RANGE_LABEL)
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[`"$]/g, '')
    .trim();

  const psWatchdog = `# ML-PoolOps - Windows 11 Zero-CLI Binary Verifier, Sync-Order Controller & Watchdog
# Strictly enforces:
#   1) Local-first offline-safe boot using verified binaries confined inside %LOCALAPPDATA%\\ML-PoolOps\\bin\\
#   2) Compatible Mintlayer Core range gating (${supportedRangeLabel}) & SHA-256 verification on first-time bootstrap
#   3) Phase 1: node-daemon.exe mainnet -> 100% synced
#   4) Phase 2: wallet-rpc-daemon.exe mainnet (mutually exclusive ${authMode} auth flags, NO premature --start-staking-for-account)
#   5) Phase 3: Bounded wallet readiness poll + RPC staking_start + verify staking_status == "Staking"
#   6) Graceful Shutdown: staking_stop -> wallet_close -> wallet-rpc-daemon BEFORE IBD-safe node-daemon (180s IBD wait)

param(
  [string]$BinDir,
  [int]$TimeoutSec = 90
)

$ErrorActionPreference = "Stop"
try {
  $tlsProtocols = [Net.SecurityProtocolType]::Tls12
  try { $tlsProtocols = $tlsProtocols -bor [Net.SecurityProtocolType]12288 } catch { }
  [Net.ServicePointManager]::SecurityProtocol = $tlsProtocols
} catch { }
$ManagedRoot = "$env:LOCALAPPDATA\\ML-PoolOps"
$DataDir = "$ManagedRoot\\mainnet-ssd"
$BinRoot = "$ManagedRoot\\bin"
$UserDataRoot = "$ManagedRoot\\user-data"
$ActiveVersionPath = "$BinRoot\\active-version.json"
$IntegrityManifestPath = "$BinRoot\\binary-integrity-manifest.json"
$SwapLockPath = "$ManagedRoot\\updates\\swap.lock"
$FailedVersionsPath = "$ManagedRoot\\updates\\failed-versions.json"
$WatchdogPidPath = "$UserDataRoot\\watchdog.pid"
$MinSupportedCoreVersion = "${minSupportedVer}"
$MaxAuditedCoreVersion = "${maxAuditedVer}"
$MaxTestedCoreVersionExclusive = "${maxTestedExclusiveVer}"
$PoolOpsReleasesUrl = "${APP_GITHUB_RELEASES_URL}"
$WalletAuthMode = "${authMode}"
New-Item -ItemType Directory -Force -Path $ManagedRoot, $DataDir, $BinRoot, $UserDataRoot | Out-Null
try {
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $icaclsExe = Join-Path $env:SystemRoot "System32\\icacls.exe"
  if ($currentSid -and (Test-Path -LiteralPath $icaclsExe)) {
    foreach ($aclTarget in @($ManagedRoot, $BinRoot, $DataDir, $UserDataRoot)) {
      if (Test-Path -LiteralPath $aclTarget) {
        & $icaclsExe $aclTarget /inheritance:r /grant:r "*$($currentSid):(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" 2>$null | Out-Null
      }
    }
  }
} catch { }

$script:LifecycleState = [hashtable]::Synchronized(@{
  GracefulStopCompleted = $false
  HandOffHealthyDaemons = $false
  StopRequested         = $false
})
$script:ControlCAsInputEnabled = $false

# --- PowerShell 5.1 Safe Argument Quoting (supports space-bearing user profile paths) ---
function Format-PsArg([string]$Value) {
  if ($null -eq $Value -or $Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\\s"]') { return $Value }
  $escaped = $Value -replace '(\\\\*)"', '$1$1\\"'
  $escaped = $escaped -replace '(\\\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Format-PsArgumentList([string[]]$ArgsList) {
  return (($ArgsList | ForEach-Object { Format-PsArg $_ }) -join ' ')
}

function Test-CtrlCRequested {
  if ($script:LifecycleState["StopRequested"]) { return $true }
  if (-not $script:ControlCAsInputEnabled) { return $false }
  try {
    while ([Console]::KeyAvailable) {
      $key = [Console]::ReadKey($true)
      if ($key.Key -eq [ConsoleKey]::C -and (($key.Modifiers -band [ConsoleModifiers]::Control) -ne 0)) {
        Write-Output "[Watchdog] Ctrl+C interrupt received - initiating graceful Wallet -> Node shutdown..."
        $script:LifecycleState["HandOffHealthyDaemons"] = $false
        $script:LifecycleState["StopRequested"] = $true
        return $true
      }
    }
  } catch { }
  return $false
}

function Start-InterruptibleSleep([int]$Seconds) {
  $remaining = [math]::Max(0, $Seconds)
  for ($i = 0; $i -lt $remaining; $i++) {
    if (Test-CtrlCRequested) { return $false }
    Start-Sleep -Seconds 1
  }
  return (-not (Test-CtrlCRequested))
}

# --- Step 1: Confinement, Compatibility Range, Official Binary Verification & Active Binary Sync ---
function Test-PathWithinRoot([string]$CandidatePath, [string]$AllowedRoot) {
  if ([string]::IsNullOrWhiteSpace($CandidatePath) -or [string]::IsNullOrWhiteSpace($AllowedRoot)) { return $false }
  if (-not (Test-Path -LiteralPath $CandidatePath)) { return $false }
  try {
    $rootFull = [System.IO.Path]::GetFullPath($AllowedRoot).TrimEnd('\\', '/')
    $candFull = [System.IO.Path]::GetFullPath($CandidatePath).TrimEnd('\\', '/')
    $within = ($candFull -ieq $rootFull) -or $candFull.StartsWith($rootFull + '\\', [System.StringComparison]::OrdinalIgnoreCase)
    if (-not $within) { return $false }
    $probe = $candFull
    while ($probe -and ($probe.Length -gt $rootFull.Length)) {
      if (Test-Path -LiteralPath $probe) {
        $item = Get-Item -LiteralPath $probe -Force -ErrorAction Stop
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
          return $false
        }
      }
      $parent = Split-Path -Path $probe -Parent
      if (-not $parent -or ($parent -ieq $probe)) { break }
      $probe = $parent
    }
    return $true
  } catch {
    return $false
  }
}

function Test-OptionalBinaryManifestHash([string]$ExePath, [string]$ExpectedFileName) {
  $candFull = [System.IO.Path]::GetFullPath($ExePath)
  $activePath = [System.IO.Path]::GetFullPath((Join-Path $BinRoot $ExpectedFileName))
  $manifestPaths = @($IntegrityManifestPath, (Join-Path $UserDataRoot "binary-integrity-manifest.json"))
  foreach ($mPath in $manifestPaths) {
    if (-not (Test-Path -LiteralPath $mPath -PathType Leaf)) { continue }
    try {
      $manifest = Get-Content -Raw -LiteralPath $mPath -ErrorAction Stop | ConvertFrom-Json
      if (-not $manifest) { continue }
      $expectedSha = ""
      if ($manifest.entries) {
        foreach ($prop in $manifest.entries.PSObject.Properties) {
          if ($prop.Name -ieq $candFull) {
            $expectedSha = ([string]$prop.Value).Trim().ToLowerInvariant()
            break
          }
        }
      }
      if (-not $expectedSha -and ($candFull -ieq $activePath)) {
        if ($manifest.files) {
          foreach ($prop in $manifest.files.PSObject.Properties) {
            if ($prop.Name -ieq $ExpectedFileName) {
              $expectedSha = ([string]$prop.Value).Trim().ToLowerInvariant()
              break
            }
          }
        } elseif ($manifest.PSObject.Properties[$ExpectedFileName]) {
          $expectedSha = ([string]$manifest.PSObject.Properties[$ExpectedFileName].Value).Trim().ToLowerInvariant()
        }
      }
      if ($expectedSha -match '^[a-f0-9]{64}$') {
        $actualSha = (Get-FileHash -LiteralPath $candFull -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
        if ($actualSha -ne $expectedSha) {
          throw "Binary SHA-256 manifest mismatch for $candFull (expected $expectedSha, got $actualSha) from $mPath."
        }
      }
    } catch {
      if ($_.Exception.Message -like 'Binary SHA-256 manifest mismatch*') { throw }
    }
  }
  return $true
}

function Assert-ConfinedMintlayerBinary([string]$ExePath, [string]$ExpectedFileName) {
  if ([string]::IsNullOrWhiteSpace($ExePath) -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
    throw "Required Mintlayer binary not found: $ExePath"
  }
  $leaf = [System.IO.Path]::GetFileName($ExePath)
  if ($leaf -ine $ExpectedFileName) {
    throw "Rejected unexpected binary filename '$leaf' (expected '$ExpectedFileName')."
  }
  if (-not (Test-PathWithinRoot -CandidatePath $ExePath -AllowedRoot $BinRoot)) {
    throw "Blocked binary outside confined BinRoot ($BinRoot) or behind a symlink/junction: $ExePath"
  }
  [void](Test-OptionalBinaryManifestHash -ExePath $ExePath -ExpectedFileName $ExpectedFileName)
  return ([System.IO.Path]::GetFullPath($ExePath))
}

function Write-BinaryIntegrityManifest([string]$Version, [string]$NodeExe, [string]$WalletExe) {
  try {
    $nodeFull = [System.IO.Path]::GetFullPath($NodeExe)
    $walletFull = [System.IO.Path]::GetFullPath($WalletExe)
    $nodeHash = (Get-FileHash -LiteralPath $nodeFull -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
    $walletHash = (Get-FileHash -LiteralPath $walletFull -Algorithm SHA256).Hash.Trim().ToLowerInvariant()
    $entries = @{}
    $entries[$nodeFull] = $nodeHash
    $entries[$walletFull] = $walletHash
    $payload = @{
      version   = $Version
      updatedAt = (Get-Date).ToUniversalTime().ToString("o")
      files     = @{
        "node-daemon.exe"       = $nodeHash
        "wallet-rpc-daemon.exe" = $walletHash
      }
      entries   = $entries
    } | ConvertTo-Json -Depth 4
    Set-Content -LiteralPath $IntegrityManifestPath -Value $payload -Encoding UTF8
  } catch { }
}

function Assert-AllowedGitHubReleaseUrl([string]$Url) {
  [System.Uri]$uri = $null
  if (-not [System.Uri]::TryCreate($Url, [System.UriKind]::Absolute, [ref]$uri)) {
    throw "Blocked invalid release download URL: $Url"
  }
  if ($uri.Scheme -ne "https") {
    throw "Blocked non-HTTPS release download URL: $Url"
  }
  $allowed =
    ($uri.AbsoluteUri -match '^https://github\\.com/mintlayer/mintlayer-core/releases/download/') -or
    ($uri.AbsoluteUri -match '^https://objects\\.githubusercontent\\.com/') -or
    ($uri.AbsoluteUri -match '^https://release-assets\\.githubusercontent\\.com/')
  if (-not $allowed) {
    throw "Blocked unapproved release download host/path: $($uri.AbsoluteUri)"
  }
}

function Invoke-AllowlistedGitHubDownload([string]$Uri, [string]$OutFile, [int]$TimeoutSec = 60, [int]$MaxHops = 5, [long]$MaxBytes = 536870912) {
  $currentUri = $Uri
  for ($hop = 0; $hop -le $MaxHops; $hop++) {
    Assert-AllowedGitHubReleaseUrl $currentUri
    $req = [System.Net.HttpWebRequest]::Create($currentUri)
    $req.Method = "GET"
    $req.AllowAutoRedirect = $false
    $req.Timeout = $TimeoutSec * 1000
    $req.ReadWriteTimeout = $TimeoutSec * 1000
    $req.UserAgent = "ML-PoolOps-Watchdog"
    $resp = $null
    try {
      $resp = [System.Net.HttpWebResponse]$req.GetResponse()
    } catch [System.Net.WebException] {
      if ($_.Exception.Response -is [System.Net.HttpWebResponse]) {
        $resp = [System.Net.HttpWebResponse]$_.Exception.Response
      } else {
        throw
      }
    }
    try {
      $code = [int]$resp.StatusCode
      if ($code -in @(301, 302, 303, 307, 308)) {
        $loc = $resp.Headers["Location"]
        if ([string]::IsNullOrWhiteSpace($loc)) {
          throw "Redirect response ($code) missing Location header for $currentUri"
        }
        $nextUri = [System.Uri]::new([System.Uri]$currentUri, $loc).AbsoluteUri
        Assert-AllowedGitHubReleaseUrl $nextUri
        $currentUri = $nextUri
        continue
      }
      if ($code -lt 200 -or $code -ge 300) {
        throw "GitHub release download failed with HTTP $code for $currentUri"
      }
      if (($resp.ContentLength -gt 0) -and ($resp.ContentLength -gt $MaxBytes)) {
        throw "GitHub release download exceeded maximum allowed size ($MaxBytes bytes) for $currentUri"
      }
      $inStream = $null
      $outStream = $null
      $writeSucceeded = $false
      try {
        $inStream = $resp.GetResponseStream()
        $outStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $buffer = New-Object byte[] 65536
        [long]$totalRead = 0
        while (($bytesRead = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
          $totalRead += $bytesRead
          if ($totalRead -gt $MaxBytes) {
            throw "GitHub release download stream exceeded maximum allowed size ($MaxBytes bytes) for $currentUri"
          }
          $outStream.Write($buffer, 0, $bytesRead)
        }
        $writeSucceeded = $true
      } finally {
        if ($outStream) { $outStream.Dispose() }
        if ($inStream) { $inStream.Dispose() }
        if (-not $writeSucceeded) {
          Remove-Item -Force -LiteralPath $OutFile -ErrorAction SilentlyContinue
        }
      }
      return
    } finally {
      if ($resp) { $resp.Dispose() }
    }
  }
  throw "Exceeded maximum redirect hops ($MaxHops) downloading release asset from $Uri"
}

function Assert-SafeZipArchive([string]$ZipPath, [string]$DestDir) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $destFull = [System.IO.Path]::GetFullPath($DestDir)
  if (-not $destFull.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
    $destFull += [System.IO.Path]::DirectorySeparatorChar
  }
  $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    foreach ($entry in $archive.Entries) {
      $targetFull = [System.IO.Path]::GetFullPath((Join-Path $destFull $entry.FullName))
      if (-not $targetFull.StartsWith($destFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Zip-Slip path traversal detected in archive entry: $($entry.FullName)"
      }
    }
  } finally {
    $archive.Dispose()
  }
}

function Resolve-ExpectedSha256FromText([string]$Text, [string]$TargetFileName) {
  if ([string]::IsNullOrWhiteSpace($Text) -or [string]::IsNullOrWhiteSpace($TargetFileName)) { return "" }
  foreach ($line in ($Text -split '\\r?\\n')) {
    $trimmed = ([string]$line).Trim() -replace '^[-*\\s>\`]+', '' -replace '[\`]+$', ''
    if ($trimmed -match '^(?i)([a-f0-9]{64})\\s+\\*?([^\\s\`|]+)$') {
      $hashCandidate = $Matches[1].ToLower()
      $fileCandidate = [System.IO.Path]::GetFileName($Matches[2])
      if ($fileCandidate -ieq $TargetFileName) {
        return $hashCandidate
      }
    }
  }
  return ""
}

function Resolve-ExpectedSha256([string]$ChecksumPath, [string]$TargetFileName) {
  if (-not $ChecksumPath -or -not (Test-Path -LiteralPath $ChecksumPath)) { return "" }
  $rawText = Get-Content -Raw -LiteralPath $ChecksumPath -ErrorAction SilentlyContinue
  return Resolve-ExpectedSha256FromText -Text ([string]$rawText) -TargetFileName $TargetFileName
}

function Resolve-GitHubAssetSha256Digest([string]$Digest) {
  if ([string]::IsNullOrWhiteSpace($Digest)) { return "" }
  if ($Digest.Trim() -match '^(?i)sha256:([a-f0-9]{64})$') {
    return $Matches[1].ToLower()
  }
  return ""
}

function Compare-CoreSemver([string]$A, [string]$B) {
  $aMatch = [regex]::Match(([string]$A).Trim(), '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)')
  $bMatch = [regex]::Match(([string]$B).Trim(), '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)')
  if (-not $aMatch.Success -or -not $bMatch.Success) { return 0 }
  for ($i = 1; $i -le 3; $i++) {
    $ai = [int]$aMatch.Groups[$i].Value
    $bi = [int]$bMatch.Groups[$i].Value
    if ($ai -ne $bi) {
      if ($ai -gt $bi) { return 1 } else { return -1 }
    }
  }
  return 0
}

function Test-CoreVersionSupportedRange([string]$VersionStr, [string]$MinSupported = "${minSupportedVer}", [string]$MaxAudited = "${maxAuditedVer}") {
  if ([string]::IsNullOrWhiteSpace($VersionStr)) { return $false }
  $clean = $VersionStr.Trim()
  if ($clean -match '-') { return $false }
  if ($clean -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $vMaj = [int]$Matches[1]; $vMin = [int]$Matches[2]; $vPat = [int]$Matches[3]
  if ($MinSupported -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $minMaj = [int]$Matches[1]; $minMin = [int]$Matches[2]; $minPat = [int]$Matches[3]
  if ($MaxAudited -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $maxMaj = [int]$Matches[1]; $maxMin = [int]$Matches[2]; $maxPat = [int]$Matches[3]
  $geMin = ($vMaj -gt $minMaj) -or ($vMaj -eq $minMaj -and ($vMin -gt $minMin -or ($vMin -eq $minMin -and $vPat -ge $minPat)))
  $leMax = ($vMaj -lt $maxMaj) -or ($vMaj -eq $maxMaj -and ($vMin -lt $maxMin -or ($vMin -eq $maxMin -and $vPat -le $maxPat)))
  return ($geMin -and $leMax)
}

function Get-MintlayerBinarySemver([string]$ExePath) {
  if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) { return "" }
  try {
    $out = (& $ExePath --version 2>&1 | Out-String)
    if ($out -match '(?i)\\bv?(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)\\b') {
      return "v$($Matches[1])"
    }
  } catch { }
  return ""
}

function Test-CoreVersionAtLeast150([string]$VersionStr) {
  if ($VersionStr -match '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)') {
    $maj = [int]$Matches[1]
    $min = [int]$Matches[2]
    return ($maj -gt 1) -or ($maj -eq 1 -and $min -ge 5)
  }
  return $false
}

function Test-NodeDaemonSupportsSafeIbdFlag([string]$NodeExe) {
  $ver = Get-MintlayerBinarySemver $NodeExe
  if ($ver -and (Test-CoreVersionAtLeast150 $ver)) { return $true }
  try {
    $helpOut = (& $NodeExe mainnet --help 2>&1 | Out-String)
    if ($helpOut -match '--enable-db-reckless-mode-in-ibd') { return $true }
  } catch { }
  return $false
}

function Assert-MatchedCoreDaemonVersions([string]$NodeExe, [string]$WalletExe) {
  $nodeVer = Get-MintlayerBinarySemver $NodeExe
  $walletVer = Get-MintlayerBinarySemver $WalletExe
  if ($nodeVer -and $walletVer -and ($nodeVer -ne $walletVer)) {
    $node150 = Test-CoreVersionAtLeast150 $nodeVer
    $wallet150 = Test-CoreVersionAtLeast150 $walletVer
    if ($node150 -ne $wallet150) {
      throw "Blocked mixed Mintlayer Core versions across v1.5.0 (node-daemon $nodeVer vs wallet-rpc-daemon $walletVer). Both daemons MUST be upgraded together due to TimestampSearchData wire-encoding changes."
    }
    Write-Warning "[Binaries] Version skew detected: node-daemon ($nodeVer) vs wallet-rpc-daemon ($walletVer). Upgrade both binaries from the same official release."
  }
}

function Get-FailedCoreVersions {
  $failed = @()
  if (Test-Path -LiteralPath $FailedVersionsPath) {
    try {
      $parsed = Get-Content -Raw -LiteralPath $FailedVersionsPath | ConvertFrom-Json
      if ($parsed -and $parsed.versions) {
        $failed = @($parsed.versions | ForEach-Object { [string]$_ })
      }
    } catch { }
  }
  return $failed
}

function Sync-ActiveCoreBinaries([string]$Version, [string]$VersionBinDir, [string]$SourceNodeExe, [string]$SourceWalletExe) {
  $safeSourceNode = Assert-ConfinedMintlayerBinary -ExePath $SourceNodeExe -ExpectedFileName "node-daemon.exe"
  $safeSourceWallet = Assert-ConfinedMintlayerBinary -ExePath $SourceWalletExe -ExpectedFileName "wallet-rpc-daemon.exe"
  $activeNode = Join-Path $BinRoot "node-daemon.exe"
  $activeWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
  $nodeRunning = [bool](Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
  $walletRunning = [bool](Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)

  if ((-not $nodeRunning) -and ($safeSourceNode -ine $activeNode)) {
    $sameNode = $false
    if (Test-Path -LiteralPath $activeNode) {
      try {
        $sameNode = ((Get-FileHash -LiteralPath $safeSourceNode -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $activeNode -Algorithm SHA256).Hash)
      } catch { }
    }
    if (-not $sameNode) {
      $tmpNode = "$activeNode.tmp"
      Copy-Item -Force -LiteralPath $safeSourceNode -Destination $tmpNode
      Move-Item -Force -LiteralPath $tmpNode -Destination $activeNode
    }
  }
  if ((-not $walletRunning) -and ($safeSourceWallet -ine $activeWallet)) {
    $sameWallet = $false
    if (Test-Path -LiteralPath $activeWallet) {
      try {
        $sameWallet = ((Get-FileHash -LiteralPath $safeSourceWallet -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $activeWallet -Algorithm SHA256).Hash)
      } catch { }
    }
    if (-not $sameWallet) {
      $tmpWallet = "$activeWallet.tmp"
      Copy-Item -Force -LiteralPath $safeSourceWallet -Destination $tmpWallet
      Move-Item -Force -LiteralPath $tmpWallet -Destination $activeWallet
    }
  }

  $finalNode = if (Test-Path -LiteralPath $activeNode) { $activeNode } else { $safeSourceNode }
  $finalWallet = if (Test-Path -LiteralPath $activeWallet) { $activeWallet } else { $safeSourceWallet }
  Write-BinaryIntegrityManifest -Version $Version -NodeExe $finalNode -WalletExe $finalWallet
  try {
    $meta = @{
      version       = $Version
      versionBinDir = $VersionBinDir
      nodeExe       = $finalNode
      walletExe     = $finalWallet
      activatedAt   = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Depth 4
    Set-Content -LiteralPath $ActiveVersionPath -Value $meta -Encoding UTF8
  } catch { }
  return @{ Version = $Version; BinDir = $VersionBinDir; NodeExe = $finalNode; WalletExe = $finalWallet }
}

function Resolve-InstalledCoreBinaries {
  # 1. Active running node-daemon process path (STRICTLY confined within $BinRoot)
  try {
    $runningNode = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($runningNode -and $runningNode.Path -and (Test-Path -LiteralPath $runningNode.Path)) {
      if (Test-PathWithinRoot -CandidatePath $runningNode.Path -AllowedRoot $BinRoot) {
        $runDir = Split-Path -Path $runningNode.Path -Parent
        $runWallet = Join-Path $runDir "wallet-rpc-daemon.exe"
        if (-not (Test-Path -LiteralPath $runWallet)) {
          $runWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
        }
        if ((Test-Path -LiteralPath $runWallet) -and (Test-PathWithinRoot -CandidatePath $runWallet -AllowedRoot $BinRoot)) {
          $safeNode = Assert-ConfinedMintlayerBinary -ExePath $runningNode.Path -ExpectedFileName "node-daemon.exe"
          $safeWallet = Assert-ConfinedMintlayerBinary -ExePath $runWallet -ExpectedFileName "wallet-rpc-daemon.exe"
          $runVer = Get-MintlayerBinarySemver $safeNode
          if ($runVer) {
            Assert-MatchedCoreDaemonVersions -NodeExe $safeNode -WalletExe $safeWallet
            return @{ Version = $runVer; BinDir = $runDir; NodeExe = $safeNode; WalletExe = $safeWallet }
          }
        }
      } else {
        Write-Warning "[Binaries] Ignoring running node-daemon outside confined BinRoot ($BinRoot): $($runningNode.Path)"
      }
    }
  } catch {
    if ($_.Exception.Message -like 'Binary SHA-256 manifest mismatch*') { throw }
  }

  # 2. Explicit active-version.json pointer maintained by watchdog / patch updater (confined within $BinRoot)
  if (Test-Path -LiteralPath $ActiveVersionPath) {
    try {
      $meta = Get-Content -Raw -LiteralPath $ActiveVersionPath | ConvertFrom-Json
      $mNode = [string]$meta.nodeExe
      $mWallet = [string]$meta.walletExe
      $mDir = [string]$meta.versionBinDir
      if ($mNode -and $mWallet -and (Test-PathWithinRoot -CandidatePath $mNode -AllowedRoot $BinRoot) -and (Test-PathWithinRoot -CandidatePath $mWallet -AllowedRoot $BinRoot)) {
        $safeNode = Assert-ConfinedMintlayerBinary -ExePath $mNode -ExpectedFileName "node-daemon.exe"
        $safeWallet = Assert-ConfinedMintlayerBinary -ExePath $mWallet -ExpectedFileName "wallet-rpc-daemon.exe"
        $detectedVer = Get-MintlayerBinarySemver $safeNode
        if (-not $detectedVer) { $detectedVer = [string]$meta.version }
        if ($detectedVer -and (Test-CoreVersionSupportedRange $detectedVer)) {
          Assert-MatchedCoreDaemonVersions -NodeExe $safeNode -WalletExe $safeWallet
          $safeDir = if ($mDir -and (Test-PathWithinRoot -CandidatePath $mDir -AllowedRoot $BinRoot)) { $mDir } else { $BinRoot }
          return @{ Version = $detectedVer; BinDir = $safeDir; NodeExe = $safeNode; WalletExe = $safeWallet }
        }
      }
    } catch {
      if ($_.Exception.Message -like 'Binary SHA-256 manifest mismatch*') { throw }
    }
  }

  # 3. Direct active binaries in %LOCALAPPDATA%\\ML-PoolOps\\bin\\ (matches installer.nsh firewall rule)
  $directNode = Join-Path $BinRoot "node-daemon.exe"
  $directWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
  if ((Test-Path -LiteralPath $directNode) -and (Test-Path -LiteralPath $directWallet)) {
    $safeNode = Assert-ConfinedMintlayerBinary -ExePath $directNode -ExpectedFileName "node-daemon.exe"
    $safeWallet = Assert-ConfinedMintlayerBinary -ExePath $directWallet -ExpectedFileName "wallet-rpc-daemon.exe"
    $dVer = Get-MintlayerBinarySemver $safeNode
    if ($dVer -and (Test-CoreVersionSupportedRange $dVer)) {
      Assert-MatchedCoreDaemonVersions -NodeExe $safeNode -WalletExe $safeWallet
      return @{ Version = $dVer; BinDir = $BinRoot; NodeExe = $safeNode; WalletExe = $safeWallet }
    }
  }

  # 4. Highest already-installed compatible versioned folder inside %LOCALAPPDATA%\\ML-PoolOps\\bin\\v*
  $failedVersions = Get-FailedCoreVersions
  $versionDirs = Get-ChildItem -LiteralPath $BinRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^v\\d+\\.\\d+\\.\\d+$' -and (Test-CoreVersionSupportedRange $_.Name) -and ($failedVersions -notcontains $_.Name) }
  $bestCandidate = $null
  foreach ($dir in $versionDirs) {
    $candNode = Get-ChildItem -LiteralPath $dir.FullName -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    $candWallet = Get-ChildItem -LiteralPath $dir.FullName -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $candNode -or -not $candWallet) { continue }
    if (-not (Test-PathWithinRoot -CandidatePath $candNode.FullName -AllowedRoot $BinRoot) -or -not (Test-PathWithinRoot -CandidatePath $candWallet.FullName -AllowedRoot $BinRoot)) { continue }
    $candVer = Get-MintlayerBinarySemver $candNode.FullName
    if (-not $candVer) { $candVer = $dir.Name }
    if (-not (Test-CoreVersionSupportedRange $candVer)) { continue }
    if (($null -eq $bestCandidate) -or ((Compare-CoreSemver $candVer $bestCandidate.Version) -gt 0)) {
      $bestCandidate = @{ Version = $candVer; BinDir = $dir.FullName; NodeExe = $candNode.FullName; WalletExe = $candWallet.FullName }
    }
  }
  if ($null -ne $bestCandidate) {
    Assert-MatchedCoreDaemonVersions -NodeExe $bestCandidate.NodeExe -WalletExe $bestCandidate.WalletExe
    return Sync-ActiveCoreBinaries -Version $bestCandidate.Version -VersionBinDir $bestCandidate.BinDir -SourceNodeExe $bestCandidate.NodeExe -SourceWalletExe $bestCandidate.WalletExe
  }
  return $null
}

function Install-VerifiedMintlayerBinaries {
  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/mintlayer/mintlayer-core/releases/latest" -Headers @{ "User-Agent" = "ML-PoolOps" } -TimeoutSec 10
  $ver = ([string]$release.tag_name).Trim()
  if ($ver -notmatch '^v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$') {
    throw "Invalid release version tag returned by GitHub API: $ver"
  }
  if (-not (Test-CoreVersionSupportedRange $ver)) {
    Write-Warning "[Binaries] Latest GitHub release ($ver) exceeds ML-PoolOps's audited ceiling (${supportedRangeLabel}). Searching recent releases for an audited build (<= $MaxAuditedCoreVersion)..."
    $allReleases = Invoke-RestMethod -Uri "https://api.github.com/repos/mintlayer/mintlayer-core/releases?per_page=15" -Headers @{ "User-Agent" = "ML-PoolOps" } -TimeoutSec 10
    $compatible = $allReleases | Where-Object {
      (-not $_.prerelease) -and (-not $_.draft) -and (Test-CoreVersionSupportedRange ([string]$_.tag_name).Trim())
    } | Select-Object -First 1
    if (-not $compatible) {
      throw "No Mintlayer Core release inside ML-PoolOps's audited compatibility range (${supportedRangeLabel}) was found. Latest Core is $ver - check $PoolOpsReleasesUrl for an updated ML-PoolOps release that audits and approves it first."
    }
    $release = $compatible
    $ver = ([string]$release.tag_name).Trim()
  }
  $binDir = Join-Path "$ManagedRoot\\bin" $ver
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null

  $nodeExe = Join-Path $binDir "node-daemon.exe"
  $walletExe = Join-Path $binDir "wallet-rpc-daemon.exe"
  if (-not (Test-Path -LiteralPath $nodeExe)) {
    $foundExistingNode = Get-ChildItem -LiteralPath $binDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundExistingNode) { $nodeExe = $foundExistingNode.FullName }
  }
  if (-not (Test-Path -LiteralPath $walletExe)) {
    $foundExistingWallet = Get-ChildItem -LiteralPath $binDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundExistingWallet) { $walletExe = $foundExistingWallet.FullName }
  }
  if ((Test-Path -LiteralPath $nodeExe) -and (Test-Path -LiteralPath $walletExe)) {
    Assert-MatchedCoreDaemonVersions -NodeExe $nodeExe -WalletExe $walletExe
    return Sync-ActiveCoreBinaries -Version $ver -VersionBinDir $binDir -SourceNodeExe $nodeExe -SourceWalletExe $walletExe
  }

  $zipAsset = $release.assets | Where-Object { $_.name -match "^Mintlayer_Node_win_.*\\.zip$" } | Select-Object -First 1
  if (-not $zipAsset) {
    $zipAsset = $release.assets | Where-Object { $_.name -match "win.*\\.zip$" -and $_.name -notmatch "node[-_]?gui" } | Select-Object -First 1
  }
  $sumAsset = $release.assets | Where-Object { $_.name -match "SHA256|checksum" } | Select-Object -First 1
  if (-not $zipAsset) {
    throw "Official Windows release archive (.zip) missing from GitHub release."
  }

  Assert-AllowedGitHubReleaseUrl ([string]$zipAsset.browser_download_url)
  $zipName = [System.IO.Path]::GetFileName([string]$zipAsset.name)
  if (-not $zipName) {
    throw "Invalid release asset filename returned by GitHub API."
  }
  $zipPath = Join-Path $binDir $zipName
  Invoke-AllowlistedGitHubDownload -Uri ([string]$zipAsset.browser_download_url) -OutFile $zipPath -TimeoutSec 60

  $expectedHash = ""
  if ($sumAsset) {
    Assert-AllowedGitHubReleaseUrl ([string]$sumAsset.browser_download_url)
    $sumName = [System.IO.Path]::GetFileName([string]$sumAsset.name)
    if ($sumName) {
      $sumPath = Join-Path $binDir $sumName
      Invoke-AllowlistedGitHubDownload -Uri ([string]$sumAsset.browser_download_url) -OutFile $sumPath -TimeoutSec 60
      $expectedHash = Resolve-ExpectedSha256 -ChecksumPath $sumPath -TargetFileName $zipName
    }
  }
  if (-not $expectedHash) {
    # Mintlayer Core v1.5.0+ publishes SHA-256 digests directly in the GitHub release body (2 spaces between hash & filename)
    $expectedHash = Resolve-ExpectedSha256FromText -Text ([string]$release.body) -TargetFileName $zipName
  }
  $assetDigestHash = Resolve-GitHubAssetSha256Digest ([string]$zipAsset.digest)
  if ($expectedHash -and $assetDigestHash -and ($expectedHash -ne $assetDigestHash)) {
    Remove-Item -Force -LiteralPath $zipPath -ErrorAction SilentlyContinue
    throw "SHA-256 metadata mismatch between release checksum text ($expectedHash) and GitHub asset digest ($assetDigestHash)! Aborted execution."
  }
  if (-not $expectedHash -and $assetDigestHash) {
    $expectedHash = $assetDigestHash
  }
  $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.Trim().ToLower()

  if (($expectedHash -notmatch '^[a-f0-9]{64}$') -or ($actualHash -notmatch '^[a-f0-9]{64}$') -or ($actualHash -ne $expectedHash)) {
    Remove-Item -Force -LiteralPath $zipPath -ErrorAction SilentlyContinue
    throw "SHA-256 verification failed! Deleted corrupted archive $zipPath and aborted execution."
  }

  try {
    Assert-SafeZipArchive -ZipPath $zipPath -DestDir $binDir
  } catch {
    Remove-Item -Force -LiteralPath $zipPath -ErrorAction SilentlyContinue
    throw
  }

  Expand-Archive -LiteralPath $zipPath -DestinationPath $binDir -Force
  Remove-Item -Force -LiteralPath $zipPath -ErrorAction SilentlyContinue
  if (-not (Test-Path -LiteralPath $nodeExe)) {
    $foundNode = Get-ChildItem -LiteralPath $binDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundNode) { $nodeExe = $foundNode.FullName }
  }
  if (-not (Test-Path -LiteralPath $walletExe)) {
    $foundWallet = Get-ChildItem -LiteralPath $binDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundWallet) { $walletExe = $foundWallet.FullName }
  }
  if (-not (Test-Path -LiteralPath $nodeExe) -or -not (Test-Path -LiteralPath $walletExe)) {
    throw "Extracted archive in $binDir is missing node-daemon.exe or wallet-rpc-daemon.exe."
  }
  Assert-MatchedCoreDaemonVersions -NodeExe $nodeExe -WalletExe $walletExe
  return Sync-ActiveCoreBinaries -Version $ver -VersionBinDir $binDir -SourceNodeExe $nodeExe -SourceWalletExe $walletExe
}

function Find-OpenLoopbackPort([int]$PreferredPort, [int[]]$Avoid = @(3000, 3001), [string]$ExistingProcessName = "") {
  $avoidSet = @($Avoid + @(3000, 3001) | Select-Object -Unique)
  if (-not [string]::IsNullOrWhiteSpace($ExistingProcessName)) {
    $existingProcs = Get-Process -Name $ExistingProcessName -ErrorAction SilentlyContinue
    if ($existingProcs) {
      $existingPids = @($existingProcs | ForEach-Object { $_.Id })
      $existingConn = Get-NetTCPConnection -LocalAddress "127.0.0.1" -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $existingPids -contains $_.OwningProcess -and ($avoidSet -notcontains $_.LocalPort) } |
        Select-Object -First 1
      if ($existingConn) {
        return [int]$existingConn.LocalPort
      }
    }
  }
  for ($p = $PreferredPort; $p -lt ($PreferredPort + 40); $p++) {
    if ($avoidSet -contains $p) { continue }
    $busy = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $p -ErrorAction SilentlyContinue
    if (-not $busy) { return $p }
    if (-not [string]::IsNullOrWhiteSpace($ExistingProcessName)) {
      $ownedBySelf = $busy | Where-Object {
        $proc = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
        $proc -and ($proc.ProcessName -eq $ExistingProcessName)
      } | Select-Object -First 1
      if ($ownedBySelf) { return $p }
    }
  }
  return $PreferredPort
}

function Get-CookieAuthHeaders([string]$CookiePath) {
  $headers = @{}
  if ($CookiePath -and (Test-Path -LiteralPath $CookiePath)) {
    try {
      $raw = (Get-Content -Raw -LiteralPath $CookiePath).Trim()
      if ($raw) {
        $headers["Authorization"] = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw))
      }
    } catch { }
  }
  return $headers
}

function Resolve-WalletCookieFile([string]$PrimaryPath) {
  foreach ($cand in @($PrimaryPath, "$DataDir\\.cookie", "$UserDataRoot\\rpc\\wallet-rpc-cookie")) {
    if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) {
      return $cand
    }
  }
  return $null
}

function Get-WalletRpcAuthHeaders([string]$PrimaryCookiePath) {
  if ($WalletAuthMode -eq "user_pass") {
    $u = if (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_WALLET_RPC_USER)) { $env:MINTLAYER_WALLET_RPC_USER } else { $env:MINTLAYER_RPC_USER }
    $p = if (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_WALLET_RPC_PASSWORD)) { $env:MINTLAYER_WALLET_RPC_PASSWORD } elseif (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_WALLET_RPC_PASS)) { $env:MINTLAYER_WALLET_RPC_PASS } elseif (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_RPC_PASSWORD)) { $env:MINTLAYER_RPC_PASSWORD } else { $env:MINTLAYER_RPC_PASS }
    if (-not [string]::IsNullOrWhiteSpace($u) -and -not [string]::IsNullOrWhiteSpace($p)) {
      return @{ "Authorization" = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$($u):$($p)")) }
    }
    return @{}
  }
  $resolvedCookie = Resolve-WalletCookieFile $PrimaryCookiePath
  if ($resolvedCookie) {
    return Get-CookieAuthHeaders $resolvedCookie
  }
  return @{}
}

function Invoke-MintlayerJsonRpc([string]$Uri, [hashtable]$Headers, [string]$Body, [int]$TimeoutSec = 5, [int]$MaxRetries = 3) {
  $attempt = 0
  while ($true) {
    try {
      return Invoke-RestMethod -Uri $Uri -Method Post -Headers $Headers -ContentType "application/json" -Body $Body -TimeoutSec $TimeoutSec
    } catch {
      $statusCode = 0
      $retryAfterSec = 0
      try {
        if ($_.Exception.Response) {
          $statusCode = [int]$_.Exception.Response.StatusCode
          $ra = $_.Exception.Response.Headers["Retry-After"]
          if ($ra -and ($ra -match '^\\d+$')) { $retryAfterSec = [int]$ra }
        }
      } catch { }
      if ($statusCode -eq 429 -and $attempt -lt $MaxRetries) {
        $attempt += 1
        $waitMs = if ($retryAfterSec -gt 0) { [math]::Min(4000, $retryAfterSec * 1000) } else { [math]::Min(3000, 250 * [math]::Pow(2, $attempt - 1)) }
        Start-Sleep -Milliseconds $waitMs
        continue
      }
      throw
    }
  }
}

function Test-NodeIsInInitialBlockDownload([string]$RpcUrl, [hashtable]$Headers) {
  try {
    $ibdRes = Invoke-MintlayerJsonRpc -Uri $RpcUrl -Headers $Headers -Body '{"jsonrpc":"2.0","id":101,"method":"chainstate_is_initial_block_download","params":[]}' -TimeoutSec 4 -MaxRetries 2
    if ($null -ne $ibdRes -and $ibdRes.result -is [bool]) {
      return [bool]$ibdRes.result
    }
  } catch { }
  try {
    $infoRes = Invoke-MintlayerJsonRpc -Uri $RpcUrl -Headers $Headers -Body '{"jsonrpc":"2.0","id":102,"method":"chainstate_info","params":[]}' -TimeoutSec 4 -MaxRetries 2
    if ($null -ne $infoRes -and $null -ne $infoRes.result -and $infoRes.result.is_initial_block_download -is [bool]) {
      return [bool]$infoRes.result.is_initial_block_download
    }
  } catch { }
  return $null
}

function Send-ProcessCtrlCSignal([int]$TargetPid) {
  if ($TargetPid -le 0) { return $false }
  try {
    $psExe = Join-Path $env:SystemRoot "System32\\WindowsPowerShell\\v1.0\\powershell.exe"
    if (-not (Test-Path -LiteralPath $psExe)) { return $false }
    $helperCode = 'param([int]$P); $sig = "[DllImport(""kernel32.dll"", SetLastError=true)] public static extern bool FreeConsole(); [DllImport(""kernel32.dll"", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId); [DllImport(""kernel32.dll"", SetLastError=true)] public static extern bool SetConsoleCtrlHandler(IntPtr HandlerRoutine, bool Add); [DllImport(""kernel32.dll"", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);"; $k32 = Add-Type -MemberDefinition $sig -Name Win32CtrlC -Namespace ML -PassThru; [void]$k32::FreeConsole(); if ($k32::AttachConsole([uint32]$P)) { [void]$k32::SetConsoleCtrlHandler([IntPtr]::Zero, $true); [void]$k32::GenerateConsoleCtrlEvent(0, 0); Start-Sleep -Milliseconds 250; [void]$k32::FreeConsole(); exit 0 }; exit 1'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("& { $helperCode } -P $TargetPid"))
    $argLine = Format-PsArgumentList @("-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", $encoded)
    $proc = Start-Process -FilePath $psExe -ArgumentList $argLine -WindowStyle Hidden -PassThru -ErrorAction Stop
    if ($proc) {
      $null = $proc.WaitForExit(5000)
      return ($proc.HasExited -and $proc.ExitCode -eq 0)
    }
  } catch { }
  return $false
}

function Stop-WalletDaemonGracefully([string]$WalletRpcEndpoint, [int]$WaitTimeoutSec = 15, [string]$LogPrefix = "[Shutdown 1/2]") {
  $walletProc = @(Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)
  if ($walletProc.Count -eq 0) { return }
  Write-Output "$LogPrefix Quiescing staking (staking_stop -> wallet_close) and stopping wallet-rpc-daemon cleanly..."
  $wRpcUrl = if ($WalletRpcEndpoint) { $WalletRpcEndpoint } else { "http://127.0.0.1:${walletPort}" }
  $wHeaders = Get-WalletRpcAuthHeaders "$DataDir\\wallet-rpc-cookie"
  try {
    Invoke-MintlayerJsonRpc -Uri $wRpcUrl -Headers $wHeaders -Body '{"jsonrpc":"2.0","id":99,"method":"staking_stop","params":{"account":0}}' -TimeoutSec 4 -MaxRetries 1 | Out-Null
  } catch { }
  try {
    Invoke-MintlayerJsonRpc -Uri $wRpcUrl -Headers $wHeaders -Body '{"jsonrpc":"2.0","id":9901,"method":"wallet_close","params":[]}' -TimeoutSec 4 -MaxRetries 1 | Out-Null
  } catch { }
  # Note: wallet-rpc-daemon does not expose a shutdown RPC method; proceed directly to graceful process signal after wallet_close.

  $stillAfterRpc = @(Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)
  if ($stillAfterRpc.Count -gt 0) {
    $ctrlCSent = $false
    # Resolve System32 taskkill.exe explicitly (never bare PATH lookup for taskkill.exe /PID)
    $taskkillExe = Join-Path $env:SystemRoot "System32\\taskkill.exe"
    foreach ($p in $stillAfterRpc) {
      if (Send-ProcessCtrlCSignal -TargetPid $p.Id) {
        $ctrlCSent = $true
      } elseif (Test-Path -LiteralPath $taskkillExe) {
        try { & $taskkillExe /PID $p.Id 2>$null | Out-Null } catch { }
      }
    }
    $effectiveWait = if ($ctrlCSent) { $WaitTimeoutSec } else { [math]::Min(6, $WaitTimeoutSec) }
    $stillAfterRpc | Wait-Process -Timeout $effectiveWait -ErrorAction SilentlyContinue
  }

  $stillWallet = @(Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)
  if ($stillWallet.Count -gt 0) {
    Write-Warning "$LogPrefix wallet-rpc-daemon did not exit cleanly after staking_stop + wallet_close + Ctrl-C signal; escalating to Stop-Process -Force as last resort."
    $stillWallet | Stop-Process -Force -ErrorAction SilentlyContinue
  }
}

# --- Graceful Shutdown Order: RPC quiesce -> wallet-rpc-daemon FIRST, then IBD-safe node-daemon ---
function Stop-MintlayerGracefully {
  if ($script:LifecycleState["GracefulStopCompleted"]) { return }
  $script:LifecycleState["GracefulStopCompleted"] = $true

  $wRpcUrl = if ($WalletRpc) { $WalletRpc } else { "http://127.0.0.1:${walletPort}" }
  Stop-WalletDaemonGracefully -WalletRpcEndpoint $wRpcUrl -WaitTimeoutSec 15 -LogPrefix "[Shutdown 1/2]"

  $nodeProc = @(Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
  if ($nodeProc.Count -gt 0) {
    Write-Output "[Shutdown 2/2] Stopping node-daemon cleanly to flush chainstate..."
    $nRpcUrl = if ($NodeRpc) { $NodeRpc } else { "http://127.0.0.1:${nodePort}" }
    $nCookie = if (Test-Path -LiteralPath "$DataDir\\node-rpc-cookie") { "$DataDir\\node-rpc-cookie" } else { "$DataDir\\.cookie" }
    $nHeaders = Get-CookieAuthHeaders $nCookie
    $inIbd = Test-NodeIsInInitialBlockDownload -RpcUrl $nRpcUrl -Headers $nHeaders
    try {
      Invoke-MintlayerJsonRpc -Uri $nRpcUrl -Headers $nHeaders -Body '{"jsonrpc":"2.0","id":100,"method":"node_shutdown","params":[]}' -TimeoutSec 4 | Out-Null
    } catch { }
    Start-Sleep -Seconds 1
    $stillNodeAfterRpc = @(Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
    if ($stillNodeAfterRpc.Count -gt 0) {
      # Resolve System32 taskkill.exe explicitly (never bare PATH lookup for taskkill.exe /PID)
      $taskkillExe = Join-Path $env:SystemRoot "System32\\taskkill.exe"
      foreach ($p in $stillNodeAfterRpc) {
        if (-not (Send-ProcessCtrlCSignal -TargetPid $p.Id)) {
          if (Test-Path -LiteralPath $taskkillExe) {
            try { & $taskkillExe /PID $p.Id 2>$null | Out-Null } catch { }
          }
        }
      }
    }
    $failClosedIbd = ($inIbd -ne $false)
    $nodeWaitSec = if ($failClosedIbd) { 180 } else { 30 }
    if ($failClosedIbd) {
      $ibdReason = if ($inIbd -eq $true) { "active" } else { "unknown/RPC timed out (fail-closed)" }
      Write-Warning "[Shutdown 2/2] node-daemon Initial Block Download (IBD) is $ibdReason - waiting up to 180s for clean LMDB flush and refusing force-kill to prevent chainstate corruption."
    }
    $nodeProc | Wait-Process -Timeout $nodeWaitSec -ErrorAction SilentlyContinue
    $stillNode = @(Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
    if ($stillNode.Count -gt 0) {
      if ($failClosedIbd) {
        Write-Warning "[Shutdown 2/2] node-daemon is still flushing LMDB (IBD=$inIbd) after 180s - REFUSING Stop-Process -Force to prevent chainstate database corruption! Wait for node-daemon.exe to exit cleanly."
      } else {
        Write-Warning "[Shutdown 2/2] node-daemon did not exit within 30s (IBD confirmed false); escalating to Stop-Process -Force."
        $stillNode | Stop-Process -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

# Wire PS 5.1-safe exit & Ctrl+C handling: pass synchronized state via -MessageData so dynamic module scope never tears down handed-off daemons
$exitEventSub = Register-EngineEvent -SourceIdentifier PowerShell.Exiting -MessageData $script:LifecycleState -Action {
  $st = $Event.MessageData
  if ($st -and (-not $st["HandOffHealthyDaemons"]) -and (-not $st["GracefulStopCompleted"])) {
    if (Get-Command -Name Stop-MintlayerGracefully -ErrorAction SilentlyContinue) {
      Stop-MintlayerGracefully
    }
  }
}
try {
  if (-not [Console]::IsInputRedirected) {
    [Console]::TreatControlCAsInput = $true
    $script:ControlCAsInputEnabled = $true
  }
} catch { }

# Windows Sleep Guard (SetThreadExecutionState)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class PowerGuard {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint SetThreadExecutionState(uint esFlags);
  public const uint ES_CONTINUOUS = 0x80000000;
  public const uint ES_SYSTEM_REQUIRED = 0x00000001;
}
"@
if ($${config.keepPcAwakeWhileStaking ? 'true' : 'false'}) {
  [PowerGuard]::SetThreadExecutionState([PowerGuard]::ES_CONTINUOUS -bor [PowerGuard]::ES_SYSTEM_REQUIRED) | Out-Null
}

function Resolve-RequestedMintlayerBinDir([string]$RequestedBinDir) {
  $resolvedDir = (Resolve-Path -LiteralPath $RequestedBinDir -ErrorAction Stop).Path
  if (-not (Test-PathWithinRoot -CandidatePath $resolvedDir -AllowedRoot $BinRoot)) {
    throw "Blocked -BinDir outside confined BinRoot ($BinRoot): $resolvedDir"
  }
  $nodeExe = Join-Path $resolvedDir "node-daemon.exe"
  $walletExe = Join-Path $resolvedDir "wallet-rpc-daemon.exe"
  if (-not (Test-Path -LiteralPath $nodeExe)) {
    $foundNode = Get-ChildItem -Path $resolvedDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundNode) { $nodeExe = $foundNode.FullName }
  }
  if (-not (Test-Path -LiteralPath $walletExe)) {
    $foundWallet = Get-ChildItem -Path $resolvedDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundWallet) { $walletExe = $foundWallet.FullName }
  }
  $nodeExe = Assert-ConfinedMintlayerBinary -ExePath $nodeExe -ExpectedFileName "node-daemon.exe"
  $walletExe = Assert-ConfinedMintlayerBinary -ExePath $walletExe -ExpectedFileName "wallet-rpc-daemon.exe"
  Assert-MatchedCoreDaemonVersions -NodeExe $nodeExe -WalletExe $walletExe
  $detectedVer = Get-MintlayerBinarySemver $nodeExe
  if (-not $detectedVer) { $detectedVer = (Split-Path $resolvedDir -Leaf) }
  Write-Output "[Binaries] Using specified -BinDir: $resolvedDir ($detectedVer)"
  return Sync-ActiveCoreBinaries -Version $detectedVer -VersionBinDir $resolvedDir -SourceNodeExe $nodeExe -SourceWalletExe $walletExe
}

function Resolve-MintlayerBinaries {
  param([string]$RequestedBinDir)
  if (-not [string]::IsNullOrWhiteSpace($RequestedBinDir)) {
    return Resolve-RequestedMintlayerBinDir -RequestedBinDir $RequestedBinDir
  }

  # Local-first offline-safe boot: prefer already-installed compatible binaries before contacting GitHub
  $localBins = Resolve-InstalledCoreBinaries
  if ($null -ne $localBins) {
    Write-Output "[Binaries] Using verified local Mintlayer Core $($localBins.Version) ($($localBins.NodeExe))."
    return $localBins
  }

  # First-time bootstrap only (strictly gated to ML-PoolOps's tested compatibility range)
  return Install-VerifiedMintlayerBinaries
}

$Bins = Resolve-MintlayerBinaries -RequestedBinDir $BinDir
# Strictly bind local RPC to 127.0.0.1 loopback (avoiding HUD 3000 & Companion 3001)
$NodePort = Find-OpenLoopbackPort ${nodePort} @(${avoidPortsPs}) "node-daemon"
$WalletPort = Find-OpenLoopbackPort ${walletPort} @(${avoidPortsPs}, $NodePort) "wallet-rpc-daemon"
$NodeBind = "127.0.0.1:$NodePort"
$WalletBind = "127.0.0.1:$WalletPort"
$NodeRpc = "http://$NodeBind"
$WalletRpc = "http://$WalletBind"

# --- PC Resource Guard: BelowNormal CPU Priority during heavy sync + Enforced Low-Disk Brake ---
function Set-MintlayerPriority([string]$PriorityClass) {
  foreach ($procName in @("node-daemon", "wallet-rpc-daemon")) {
    Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {
      try { $_.PriorityClass = $PriorityClass } catch { }
    }
  }
}

function Test-SsdFreeSpaceGuard {
  $driveRoot = ""
  $freeGb = $null
  try {
    $fullData = [System.IO.Path]::GetFullPath($DataDir)
    $driveRoot = [System.IO.Path]::GetPathRoot($fullData)
    if ($driveRoot) {
      $di = New-Object System.IO.DriveInfo($driveRoot)
      if ($di -and $di.IsReady) {
        $freeGb = [math]::Round($di.AvailableFreeSpace / 1GB, 2)
      }
    }
  } catch { }
  if ($null -eq $freeGb -and $DataDir.Length -ge 1) {
    $driveLetter = $DataDir.Substring(0, 1)
    $drive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
    if ($drive -and $null -ne $drive.Free) {
      $driveRoot = "$($driveLetter):\\"
      $freeGb = [math]::Round($drive.Free / 1GB, 2)
    }
  }
  if ($null -eq $freeGb) {
    Write-Warning "[PC Resource Guard] Unable to read free disk space for $DataDir."
    return [PSCustomObject]@{ Drive = $driveRoot; FreeGb = -1; Level = "unknown" }
  }
  if ($freeGb -lt 2) {
    Write-Warning "[PC Resource Guard] CRITICAL SSD SPACE: Only $freeGb GB free on $driveRoot (< 2 GB). Stopping node-daemon gracefully to prevent LMDB chainstate corruption!"
    return [PSCustomObject]@{ Drive = $driveRoot; FreeGb = $freeGb; Level = "critical" }
  } elseif ($freeGb -lt 5) {
    Write-Warning "[PC Resource Guard] LOW-DISK EMERGENCY BRAKE: Only $freeGb GB free on $driveRoot (< 5 GB). Blocking daemon start/restart and new pool creation!"
    return [PSCustomObject]@{ Drive = $driveRoot; FreeGb = $freeGb; Level = "brake" }
  } elseif ($freeGb -lt 15) {
    Write-Warning "[PC Resource Guard] Low SSD Space Warning: $freeGb GB free on $driveRoot (< 15 GB recommended)."
    return [PSCustomObject]@{ Drive = $driveRoot; FreeGb = $freeGb; Level = "warning" }
  }
  return [PSCustomObject]@{ Drive = $driveRoot; FreeGb = $freeGb; Level = "ok" }
}

function Wait-WalletDaemonReady([string]$WalletRpcUrl, [string]$PrimaryCookiePath, [string]$ActiveNodeCookie, [int]$MaxWaitSec = 30) {
  $rpcCookieDir = "$ManagedRoot\\user-data\\rpc"
  $deadline = (Get-Date).AddSeconds([math]::Max(5, $MaxWaitSec))
  while ((Get-Date) -lt $deadline) {
    if (Test-CtrlCRequested) {
      return [PSCustomObject]@{ Ready = $false; ProcessAlive = $true; WalletLoaded = $false; Headers = @{} }
    }
    if (-not (Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)) {
      return [PSCustomObject]@{ Ready = $false; ProcessAlive = $false; WalletLoaded = $false; Headers = @{} }
    }
    $resolvedCookie = Resolve-WalletCookieFile $PrimaryCookiePath
    if ($WalletAuthMode -eq "cookie_file") {
      try {
        New-Item -ItemType Directory -Force -Path $rpcCookieDir | Out-Null
        if ($ActiveNodeCookie -and (Test-Path -LiteralPath $ActiveNodeCookie)) {
          Copy-Item -Force -LiteralPath $ActiveNodeCookie -Destination (Join-Path $rpcCookieDir "node-rpc-cookie") -ErrorAction SilentlyContinue
        }
        if ($resolvedCookie) {
          Copy-Item -Force -LiteralPath $resolvedCookie -Destination (Join-Path $rpcCookieDir "wallet-rpc-cookie") -ErrorAction SilentlyContinue
        }
      } catch { }
    }
    $headers = Get-WalletRpcAuthHeaders $PrimaryCookiePath
    if ($headers.Count -gt 0) {
      try {
        $wInfo = Invoke-MintlayerJsonRpc -Uri $WalletRpcUrl -Headers $headers -Body '{"jsonrpc":"2.0","id":9,"method":"wallet_info","params":[]}' -TimeoutSec 3 -MaxRetries 1
        $loaded = ($null -ne $wInfo -and $null -ne $wInfo.result -and $null -eq $wInfo.error)
        return [PSCustomObject]@{ Ready = $true; ProcessAlive = $true; WalletLoaded = $loaded; Headers = $headers }
      } catch {
        # JSON-RPC 200 with error object or transient startup bind failure; retry until ready
      }
    }
    Start-Sleep -Seconds 1
  }
  return [PSCustomObject]@{
    Ready        = $false
    ProcessAlive = [bool](Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)
    WalletLoaded = $false
    Headers      = (Get-WalletRpcAuthHeaders $PrimaryCookiePath)
  }
}

$BelowNormalDuringSync = $${belowNormalDuringSync ? 'true' : 'false'}
$initialDiskGuard = Test-SsdFreeSpaceGuard
if ($initialDiskGuard.Level -eq "critical" -or $initialDiskGuard.Level -eq "brake") {
  throw "[PC Resource Guard] Refusing to start Mintlayer daemons with only $($initialDiskGuard.FreeGb) GB free on $($initialDiskGuard.Drive) (< 5 GB Low-Disk Emergency Brake). Free disk space and retry."
}

# --- Windows Firewall Readiness & System Clock Drift Guard (24/7 Staking) ---
try {
  $fwName = "ML-PoolOps - Mintlayer node-daemon (P2P In)"
  $existingFw = Get-NetFirewallRule -DisplayName $fwName -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $existingFw) {
    New-NetFirewallRule -DisplayName $fwName -Direction Inbound -Protocol TCP -LocalPort 3031 -Program $Bins.NodeExe -Action Allow -Profile Private,Domain | Out-Null
    Write-Output "[Firewall] Registered Windows Firewall allow rule for $($Bins.NodeExe) (TCP 3031)."
  } else {
    $appFilter = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $existingFw -ErrorAction SilentlyContinue | Select-Object -First 1
    $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $existingFw -ErrorAction SilentlyContinue | Select-Object -First 1
    $fwIssues = @()
    if ([string]$existingFw.Action -ine "Allow") { $fwIssues += "Action=$($existingFw.Action)" }
    if ([string]$existingFw.Enabled -ine "True") { $fwIssues += "Enabled=$($existingFw.Enabled)" }
    $localPorts = if ($portFilter) { (@($portFilter.LocalPort) -join ",") } else { "" }
    if ($localPorts -ne "3031") { $fwIssues += "LocalPort=$localPorts" }
    if ($fwIssues.Count -gt 0) {
      Write-Warning "[Firewall] Existing rule '$fwName' needs attention ($($fwIssues -join ', ')). Expected Allow/Enabled/TCP 3031."
    }
    if ($appFilter -and ($appFilter.Program -ine $Bins.NodeExe)) {
      # Preserve any operator-configured Profile (including Public if enabled for VPN adapters)
      Set-NetFirewallRule -DisplayName $fwName -Program $Bins.NodeExe | Out-Null
      Write-Output "[Firewall] Updated Windows Firewall rule path to $($Bins.NodeExe) (preserved Profile: $($existingFw.Profile))."
    }
  }
} catch {
  Write-Output "[Firewall] Note: Run installer or elevated PowerShell once to register/update firewall rule."
}

try {
  & "$env:SystemRoot\\System32\\w32tm.exe" /resync /nowait 2>$null | Out-Null
} catch { }

try {
  # --- Phase 1: Launch & Wait for 100% Sync on node-daemon.exe mainnet ---
  $nodeCookiePath = "$DataDir\\node-rpc-cookie"
  $walletCookiePath = "$DataDir\\wallet-rpc-cookie"
  # Core v1.5.x clap layout: top-level --datadir (and --create-datadir-if-missing true) BEFORE 'mainnet',
  # subcommand options AFTER 'mainnet', and explicit true/false on all Option<bool> flags.
  if (Test-NodeDaemonSupportsSafeIbdFlag $Bins.NodeExe) {
    $nodeArgs = @("--datadir", $DataDir, "--create-datadir-if-missing", "true", "mainnet", "--rpc-bind-address", $NodeBind, "--rpc-cookie-file", $nodeCookiePath, "--enable-db-reckless-mode-in-ibd", "false")
    Write-Output "[Phase 1] Core v1.5.0+ detected - enabled safe disk-synced IBD (--enable-db-reckless-mode-in-ibd false)."
  } else {
    $nodeArgs = @("--datadir", $DataDir, "mainnet", "--rpc-bind-address", $NodeBind, "--rpc-cookie-file", $nodeCookiePath)
  }
  $nodeArgLine = Format-PsArgumentList $nodeArgs
  if (-not (Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $Bins.NodeExe -ArgumentList $nodeArgLine -WindowStyle Hidden
  }
  if ($BelowNormalDuringSync) {
    Set-MintlayerPriority "BelowNormal"
  }

  $enforceDeadline = (-not [string]::IsNullOrWhiteSpace($BinDir)) -and ($TimeoutSec -gt 0)
  $syncDeadline = (Get-Date).AddSeconds([math]::Max(15, $TimeoutSec))
  Write-Output "[Phase 1] Waiting for node-daemon mainnet to reach 100% chain sync (CPU Priority: BelowNormal while syncing)..."
  while ($true) {
    if (Test-CtrlCRequested) { throw "Interrupted by operator Ctrl+C during Phase 1 sync." }
    if ($enforceDeadline -and (Get-Date) -gt $syncDeadline) {
      throw "Timed out after $TimeoutSec seconds waiting for node-daemon health/sync in $BinDir."
    }
    if (-not (Start-InterruptibleSleep -Seconds 3)) { throw "Interrupted by operator Ctrl+C during Phase 1 sync." }
    if (-not (Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)) {
      throw "node-daemon.exe exited prematurely during Phase 1 startup/sync."
    }
    try {
      $nodeRpcHeaders = @{}
      $activeNodeCookie = if (Test-Path -LiteralPath $nodeCookiePath) { $nodeCookiePath } elseif (Test-Path -LiteralPath "$DataDir\\.cookie") { "$DataDir\\.cookie" } else { $null }
      if ($activeNodeCookie) {
        $nodeCookieRaw = (Get-Content -Raw -LiteralPath $activeNodeCookie).Trim()
        if ($nodeCookieRaw) {
          $nodeRpcHeaders["Authorization"] = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($nodeCookieRaw))
        }
      }
      $ibd = Invoke-MintlayerJsonRpc -Uri $NodeRpc -Headers $nodeRpcHeaders -Body '{"jsonrpc":"2.0","id":1,"method":"chainstate_is_initial_block_download","params":[]}' -TimeoutSec 4
      $peers = Invoke-MintlayerJsonRpc -Uri $NodeRpc -Headers $nodeRpcHeaders -Body '{"jsonrpc":"2.0","id":2,"method":"p2p_get_peer_count","params":[]}' -TimeoutSec 4
      if ($ibd.result -eq $true -and $BelowNormalDuringSync) {
        Set-MintlayerPriority "BelowNormal"
      }
      if ($ibd.result -eq $false -and $peers.result -ge 1) {
        Set-MintlayerPriority "Normal"
        Write-Output "[Phase 1 Complete] node-daemon mainnet 100% synced ($($peers.result) peers) - restored Normal CPU priority."
        break
      }
    } catch { }
  }

  # --- Phase 2: Launch wallet-rpc-daemon.exe mainnet (mutually exclusive auth mode; SocketAddr host:port without http://) ---
  $activeNodeCookieForWallet = if (Test-Path -LiteralPath $nodeCookiePath) { $nodeCookiePath } elseif (Test-Path -LiteralPath "$DataDir\\.cookie") { "$DataDir\\.cookie" } else { $nodeCookiePath }
  $walletArgs = @(
    "mainnet",
    "--node-rpc-address", $NodeBind,
    "--rpc-bind-address", $WalletBind,
    "--node-rpc-cookie-file", $activeNodeCookieForWallet
  )
  if ($WalletAuthMode -eq "user_pass") {
    Write-Warning "[Phase 2 SECURITY WARNING] authMode=user_pass passes --rpc-password on the command line (visible in Win32_Process.CommandLine / Task Manager / Event 4688). Strongly prefer cookie_file authentication instead."
    $rpcUser = if (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_WALLET_RPC_USER)) { $env:MINTLAYER_WALLET_RPC_USER } else { $env:MINTLAYER_RPC_USER }
    $rpcPass = if (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_WALLET_RPC_PASSWORD)) { $env:MINTLAYER_WALLET_RPC_PASSWORD } elseif (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_WALLET_RPC_PASS)) { $env:MINTLAYER_WALLET_RPC_PASS } elseif (-not [string]::IsNullOrWhiteSpace($env:MINTLAYER_RPC_PASSWORD)) { $env:MINTLAYER_RPC_PASSWORD } else { $env:MINTLAYER_RPC_PASS }
    if ([string]::IsNullOrWhiteSpace($rpcUser) -or [string]::IsNullOrWhiteSpace($rpcPass)) {
      throw "[Phase 2] authMode=user_pass requires MINTLAYER_WALLET_RPC_USER and MINTLAYER_WALLET_RPC_PASSWORD (or MINTLAYER_RPC_USER / MINTLAYER_RPC_PASSWORD / MINTLAYER_RPC_PASS) environment variables."
    }
    $walletArgs += @("--rpc-username", $rpcUser, "--rpc-password", $rpcPass)
  } else {
    $walletArgs += @("--rpc-cookie-file", $walletCookiePath)
  }
  $walletArgLine = Format-PsArgumentList $walletArgs
  if (-not (Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $Bins.WalletExe -ArgumentList $walletArgLine -WindowStyle Hidden
    if ($BelowNormalDuringSync) { Set-MintlayerPriority "BelowNormal" }
  }

  # --- Phase 3: Bounded wallet readiness poll (RPC + .cookie fallback), mirror cookies, restore Normal priority, start staking if wallet loaded ---
  $walletReady = Wait-WalletDaemonReady -WalletRpcUrl $WalletRpc -PrimaryCookiePath $walletCookiePath -ActiveNodeCookie $activeNodeCookieForWallet -MaxWaitSec 30
  Set-MintlayerPriority "Normal"
  if ($walletReady.Ready -and $walletReady.WalletLoaded) {
    try {
      Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $walletReady.Headers -Body '{"jsonrpc":"2.0","id":10,"method":"staking_start","params":{"account":0}}' -TimeoutSec 5 | Out-Null
      $status = Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $walletReady.Headers -Body '{"jsonrpc":"2.0","id":11,"method":"staking_status","params":{"account":0}}' -TimeoutSec 5
      Write-Output "[Phase 3 Complete] Verified staking_status: $($status.result)"
    } catch {
      Write-Output "[Phase 3 Notice] wallet-rpc-daemon is online; unlock your wallet in ML-PoolOps HUD to activate staking."
    }
  } elseif ($walletReady.ProcessAlive) {
    Write-Output "[Phase 3 Complete] wallet-rpc-daemon is online and ready (open & unlock your Mainnet hot wallet in ML-PoolOps HUD)."
  } else {
    throw "[Phase 3] wallet-rpc-daemon.exe exited unexpectedly during startup readiness check."
  }

  if (-not [string]::IsNullOrWhiteSpace($BinDir)) {
    # Invoked by 1-click Core updater for swap/rollback health verification: hand off healthy daemons on clean exit
    $script:LifecycleState["HandOffHealthyDaemons"] = $true
  } else {
    # Stay resident: actively monitor node-daemon and wallet-rpc-daemon liveness, disk safety, and bounded crash backoff
    try { Set-Content -LiteralPath $WatchdogPidPath -Value "$PID" -Encoding UTF8 } catch { }
    Write-Output "[Watchdog] Monitoring active daemons (Ctrl+C or service stop triggers graceful Wallet -> Node shutdown)..."
    $watchdogTick = 0
    $nodeCrashStreak = 0
    $walletCrashStreak = 0
    $healthySince = Get-Date
    $diskBrakeHalted = $false
    $maxCrashBackoffSec = 300

    while (-not (Test-CtrlCRequested)) {
      if (-not (Start-InterruptibleSleep -Seconds 15)) { break }
      $watchdogTick += 1
      if (Test-Path -LiteralPath $SwapLockPath) {
        Write-Output "[Watchdog] Update swap lock active ($SwapLockPath) - pausing relaunch supervision until swap finishes."
        continue
      }

      if (($watchdogTick % 4) -eq 0 -or $diskBrakeHalted) {
        $diskStatus = Test-SsdFreeSpaceGuard
        if ($diskStatus.Level -eq "critical") {
          if (-not $diskBrakeHalted) {
            $script:LifecycleState["GracefulStopCompleted"] = $false
            Stop-MintlayerGracefully
          }
          $diskBrakeHalted = $true
          continue
        } elseif ($diskStatus.Level -eq "brake") {
          $diskBrakeHalted = $true
        } elseif ($diskBrakeHalted -and ($diskStatus.Level -eq "ok" -or $diskStatus.Level -eq "warning")) {
          Write-Output "[PC Resource Guard] SSD free space recovered ($($diskStatus.FreeGb) GB free). Resuming daemon supervision."
          $diskBrakeHalted = $false
          $script:LifecycleState["GracefulStopCompleted"] = $false
        }
      }

      $nodeAlive = [bool](Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
      $walletAlive = [bool](Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)

      if ($nodeAlive -and $walletAlive) {
        if (((Get-Date) - $healthySince).TotalSeconds -ge 120) {
          $nodeCrashStreak = 0
          $walletCrashStreak = 0
        }
        continue
      }

      $healthySince = Get-Date
      if ($diskBrakeHalted) {
        Write-Warning "[Watchdog] Low-Disk Emergency Brake active (< 5 GB free) - skipping daemon relaunch until SSD space recovers."
        continue
      }

      if (-not $nodeAlive) {
        $preRestartDisk = Test-SsdFreeSpaceGuard
        if ($preRestartDisk.Level -eq "critical" -or $preRestartDisk.Level -eq "brake") {
          $diskBrakeHalted = $true
          continue
        }
        $nodeCrashStreak += 1
        $backoffSec = [math]::Min($maxCrashBackoffSec, [int](5 * [math]::Pow(2, [math]::Min(6, $nodeCrashStreak - 1))))
        Write-Warning "[Watchdog] node-daemon exited unexpectedly (crash streak #$nodeCrashStreak) - stopping wallet-rpc-daemon cleanly before restarting node-daemon after $($backoffSec)s backoff..."
        if ($walletAlive) {
          Stop-WalletDaemonGracefully -WalletRpcEndpoint $WalletRpc -WaitTimeoutSec 15 -LogPrefix "[Watchdog Recovery]"
        }
        if (-not (Start-InterruptibleSleep -Seconds $backoffSec)) { break }
        if (Test-Path -LiteralPath $SwapLockPath) { continue }

        $launchedNode = Start-Process -FilePath $Bins.NodeExe -ArgumentList $nodeArgLine -WindowStyle Hidden -PassThru
        if (-not (Start-InterruptibleSleep -Seconds 2)) { break }
        if (-not $launchedNode -or $launchedNode.HasExited -or -not (Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)) {
          Write-Warning "[Watchdog] Restarted node-daemon exited immediately (exit code $(if ($launchedNode -and $launchedNode.HasExited) { $launchedNode.ExitCode } else { 'unknown' })). Will retry after bounded backoff."
          continue
        }
        if ($BelowNormalDuringSync) { Set-MintlayerPriority "BelowNormal" }
        Write-Output "[Watchdog] Waiting for restarted node-daemon to finish IBD before relaunching wallet-rpc-daemon..."
        $recoveredNodeSynced = $false
        while (-not $recoveredNodeSynced -and -not (Test-CtrlCRequested)) {
          if (Test-Path -LiteralPath $SwapLockPath) { break }
          if (-not (Start-InterruptibleSleep -Seconds 5)) { break }
          if (-not (Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)) {
            Write-Warning "[Watchdog] Restarted node-daemon exited during IBD wait; returning to bounded backoff loop."
            break
          }
          try {
            $recCookie = if (Test-Path -LiteralPath $nodeCookiePath) { $nodeCookiePath } elseif (Test-Path -LiteralPath "$DataDir\\.cookie") { "$DataDir\\.cookie" } else { $null }
            $recHeaders = Get-CookieAuthHeaders $recCookie
            $recIbd = Test-NodeIsInInitialBlockDownload -RpcUrl $NodeRpc -Headers $recHeaders
            $recPeers = Invoke-MintlayerJsonRpc -Uri $NodeRpc -Headers $recHeaders -Body '{"jsonrpc":"2.0","id":22,"method":"p2p_get_peer_count","params":[]}' -TimeoutSec 4
            if ($recIbd -eq $false -and $recPeers.result -ge 1) {
              $recoveredNodeSynced = $true
              Set-MintlayerPriority "Normal"
            }
          } catch { }
        }
        if ($recoveredNodeSynced -and -not (Test-Path -LiteralPath $SwapLockPath) -and -not (Test-CtrlCRequested)) {
          $launchedWallet = Start-Process -FilePath $Bins.WalletExe -ArgumentList $walletArgLine -WindowStyle Hidden -PassThru
          $recWalletReady = Wait-WalletDaemonReady -WalletRpcUrl $WalletRpc -PrimaryCookiePath $walletCookiePath -ActiveNodeCookie $activeNodeCookieForWallet -MaxWaitSec 30
          if ($recWalletReady.Ready -and $recWalletReady.WalletLoaded) {
            try {
              Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $recWalletReady.Headers -Body '{"jsonrpc":"2.0","id":24,"method":"staking_start","params":{"account":0}}' -TimeoutSec 5 | Out-Null
            } catch { }
          } elseif (-not $recWalletReady.ProcessAlive) {
            Write-Warning "[Watchdog] Relaunched wallet-rpc-daemon exited during recovery readiness poll."
          }
        }
      } elseif (-not $walletAlive) {
        $preRestartDisk = Test-SsdFreeSpaceGuard
        if ($preRestartDisk.Level -eq "critical" -or $preRestartDisk.Level -eq "brake") {
          $diskBrakeHalted = $true
          continue
        }
        $walletCrashStreak += 1
        $backoffSec = [math]::Min($maxCrashBackoffSec, [int](5 * [math]::Pow(2, [math]::Min(6, $walletCrashStreak - 1))))
        Write-Warning "[Watchdog] wallet-rpc-daemon exited unexpectedly (crash streak #$walletCrashStreak) - relaunching after $($backoffSec)s bounded backoff..."
        if (-not (Start-InterruptibleSleep -Seconds $backoffSec)) { break }
        if (Test-Path -LiteralPath $SwapLockPath) { continue }

        $launchedWallet = Start-Process -FilePath $Bins.WalletExe -ArgumentList $walletArgLine -WindowStyle Hidden -PassThru
        $recWalletReady = Wait-WalletDaemonReady -WalletRpcUrl $WalletRpc -PrimaryCookiePath $walletCookiePath -ActiveNodeCookie $activeNodeCookieForWallet -MaxWaitSec 30
        if ($recWalletReady.Ready -and $recWalletReady.WalletLoaded) {
          try {
            Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $recWalletReady.Headers -Body '{"jsonrpc":"2.0","id":26,"method":"staking_start","params":{"account":0}}' -TimeoutSec 5 | Out-Null
          } catch { }
        } elseif (-not $recWalletReady.ProcessAlive) {
          Write-Warning "[Watchdog] Relaunched wallet-rpc-daemon exited immediately (exit code $(if ($launchedWallet -and $launchedWallet.HasExited) { $launchedWallet.ExitCode } else { 'unknown' }))."
        }
      }
    }
  }
} catch {
  $script:LifecycleState["HandOffHealthyDaemons"] = $false
  Stop-MintlayerGracefully
  throw
} finally {
  if ($script:ControlCAsInputEnabled) {
    try { [Console]::TreatControlCAsInput = $false } catch { }
  }
  try {
    if ((Test-Path -LiteralPath $WatchdogPidPath) -and ((Get-Content -Raw -LiteralPath $WatchdogPidPath -ErrorAction SilentlyContinue).Trim() -eq "$PID")) {
      Remove-Item -Force -LiteralPath $WatchdogPidPath -ErrorAction SilentlyContinue
    }
  } catch { }
  if (-not $script:LifecycleState["HandOffHealthyDaemons"]) {
    Stop-MintlayerGracefully
  }
  if ($exitEventSub) {
    Unregister-Event -SubscriptionId $exitEventSub.Id -ErrorAction SilentlyContinue
  }
}
`;

  const taskSchedulerXml = `<?xml version="1.0" encoding="UTF-8"?>
<!--
  ML-PoolOps Windows 11 Auto-Resume Watchdog Task Definition
  Notes:
    1) Uses PowerShell -Command "& (Join-Path $env:LOCALAPPDATA 'ML-PoolOps\\ml-poolops-watchdog.ps1')"
       so $env:LOCALAPPDATA expands reliably at runtime (including user profile paths with spaces).
    2) <LogonTrigger> requires an interactive Windows sign-in; it will NOT run while Windows is parked
       at the sign-in screen after an unattended Windows Update reboot.
    3) After any reboot, an encrypted Mainnet hot wallet remains locked until unlocked in the ML-PoolOps
       HUD before PoS block signing resumes.
-->
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>ML-PoolOps Auto-Resume Watchdog on interactive Windows 11 Sign-In (Offline-Safe Local Binaries). Requires interactive user logon; encrypted Mainnet hot wallets must be unlocked in ML-PoolOps HUD after reboot to resume PoS signing.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>${config.autoResumeAfterReboot ? 'true' : 'false'}</Enabled>
      <Delay>PT25S</Delay>
    </LogonTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe</Command>
      <Arguments>-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command "&amp; (Join-Path $env:LOCALAPPDATA 'ML-PoolOps\\ml-poolops-watchdog.ps1')"</Arguments>
    </Exec>
  </Actions>
</Task>`;

  return [
    {
      id: 'ps-watchdog',
      filename: 'ml-poolops-watchdog.ps1',
      title: 'Windows 11 Watchdog & Sleep Guard Script',
      description:
        'Offline-safe local-first PowerShell launcher using SetThreadExecutionState, BinRoot confinement + ACLs, space-safe PS 5.1 quoting, enforced low-disk brake, bounded crash backoff, 127.0.0.1 loopback binding, and IBD-safe graceful shutdown.',
      content: psWatchdog,
      requiresElevation: false,
    },
    {
      id: 'task-xml',
      filename: 'ml-poolops-task.xml',
      title: 'Windows Task Scheduler Auto-Resume Definition',
      description:
        'UTF-8 interactive LogonTrigger task using PowerShell Join-Path $env:LOCALAPPDATA expansion (safe for space-bearing profiles) to resume shared Mintlayer node-daemon & staking pools 25s after Windows 11 sign-in.',
      content: taskSchedulerXml,
      requiresElevation: false,
    },
  ];
}
