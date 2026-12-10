import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateMintlayerAddress } from '../shared/bech32.ts';
import type {
  CoreCompatibilityInfo,
  CoreV150UpgradeReadiness,
  NetworkBenchmark,
} from '../shared/types.ts';

/**
 * Official Mintlayer / RBB Lab RPC methods and Mainnet Indexer integration.
 * Strictly allows outbound indexer queries ONLY to api-server.mintlayer.org (SSRF allowlist)
 * and local daemon RPC ONLY on 127.0.0.1 (safe with any Windows 11 VPN kill switch).
 */

const ALLOWED_INDEXER_HOST = 'api-server.mintlayer.org';
const ML_ATOM_DECIMALS = 11;
const ATOMS_PER_ML = 100_000_000_000n;
const OPTIMAL_POOL_SATURATION_CAP_ML = 599_990.8;

export const MINTLAYER_CORE_V150_VERSION = 'v1.5.0';
export const MIN_SUPPORTED_CORE_VERSION = 'v1.5.0';
export const MAX_TESTED_CORE_VERSION_EXCLUSIVE = 'v1.6.0';
export const SUPPORTED_CORE_RANGE_LABEL = 'v1.5.x (>=1.5.0 <1.6.0)';
export const CORE_GITHUB_RELEASES_URL = 'https://github.com/mintlayer/mintlayer-core/releases';
export const APP_GITHUB_REPO_SLUG = 'TheFlyingHotDog/ml-poolops';
export const APP_GITHUB_RELEASES_URL = 'https://github.com/TheFlyingHotDog/ml-poolops/releases';
export const APP_GITHUB_LATEST_API_URL =
  'https://api.github.com/repos/TheFlyingHotDog/ml-poolops/releases/latest';
export const MAINNET_V150_UPGRADE_BLOCK_HEIGHT = 806_500;
export const MAX_API_V2_OFFSET = 1_000_000;
export const BLOCKS_PER_DAY_MAINNET = 720;
export const BABBAGE_TESTNET_DATADIR_NOTE =
  'Mintlayer Core v1.5.0 replaced the legacy Lovelace testnet with the Babbage testnet; testnet operators must use a fresh datadir separate from legacy Lovelace data (Mainnet datadir and mtc1... addresses are unaffected).';

/**
 * Safely reads the current ML-PoolOps package version, checking `ML_POOLOPS_APP_VERSION`
 * (forwarded by Electron main for packaged builds) before reading `package.json` or fallback.
 */
export function readPoolOpsPackageVersion(): string {
  const fallback = '1.4.5';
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
 * Mintlayer Core v1.5.0 (`node-lib/src/options.rs`) changed all `Option<bool>` CLI flags
 * on `node-daemon` to `clap::ArgAction::Set`, requiring an explicit `true` or `false` value.
 * Bare value-less flags will cause `node-daemon.exe` v1.5.0 to fail on startup.
 */
export const NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS = [
  '--create-datadir-if-missing',
  '--log-to-file',
  '--log-source-location',
  '--log-thread-info',
  '--blockprod-skip-ibd-check',
  '--enable-db-reckless-mode-in-ibd',
  '--p2p-networking-enabled',
  '--p2p-enable-mdns',
  '--rpc-enabled',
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

export function isCorePrereleaseVersion(version: string | null | undefined): boolean {
  if (!version) return false;
  const clean = version
    .trim()
    .replace(/^mintlayer-core\s+/i, '')
    .replace(/^v/i, '');
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(clean);
}

/**
 * Evaluates whether a Mintlayer Core version lies inside ML-PoolOps's tested compatibility range
 * (>= v1.5.0 and < v1.6.0, stable releases only). Blocks unsupported minor/major/prerelease versions
 * so operators check ML-PoolOps GitHub Releases before upgrading Core across breaking boundaries.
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
      maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
      rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      headline: `Pre-release Mintlayer Core ${displayVer} Blocked`,
      detail: `Mintlayer Core ${displayVer} is a pre-release build and is blocked from automatic updates. ML-PoolOps supports stable releases in ${SUPPORTED_CORE_RANGE_LABEL}. Check ${APP_GITHUB_RELEASES_URL} before testing pre-release Core builds.`,
      requiresPoolOpsUpdate: true,
    };
  }

  if (!/\d+\.\d+\.\d+/.test(clean) || compareCoreSemver(clean, MIN_SUPPORTED_CORE_VERSION) < 0) {
    return {
      status: 'upgrade_required_below_min',
      minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
      maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
      rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      headline: `Mintlayer Core ${displayVer} Below Minimum Supported (${MIN_SUPPORTED_CORE_VERSION})`,
      detail: `ML-PoolOps requires Mintlayer Core ${SUPPORTED_CORE_RANGE_LABEL} for Mainnet Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} readiness and v1.5.x CLI/RPC compatibility. Upgrade node-daemon.exe and wallet-rpc-daemon.exe together to a stable v1.5.x release.`,
      requiresPoolOpsUpdate: false,
    };
  }

  if (compareCoreSemver(clean, MAX_TESTED_CORE_VERSION_EXCLUSIVE) >= 0) {
    return {
      status: 'unsupported_newer_core',
      minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
      maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
      rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      headline: `Mintlayer Core ${displayVer} Exceeds Tested Range — Check ML-PoolOps Releases First`,
      detail: `Mintlayer Core ${displayVer} is newer than ML-PoolOps's tested compatibility range (${SUPPORTED_CORE_RANGE_LABEL}). Minor/major Core releases can change CLI flags, JSON-RPC schemas, or consensus rules. Check ${APP_GITHUB_RELEASES_URL} for a compatible ML-PoolOps release BEFORE upgrading Mintlayer Core.`,
      requiresPoolOpsUpdate: true,
    };
  }

  return {
    status: 'compatible',
    minSupportedVersion: MIN_SUPPORTED_CORE_VERSION,
    maxTestedVersionExclusive: MAX_TESTED_CORE_VERSION_EXCLUSIVE,
    rangeLabel: SUPPORTED_CORE_RANGE_LABEL,
    headline: `Mintlayer Core ${displayVer} Compatible (${SUPPORTED_CORE_RANGE_LABEL})`,
    detail: `Mintlayer Core ${displayVer} is within ML-PoolOps's tested compatibility range (${SUPPORTED_CORE_RANGE_LABEL}).`,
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
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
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
    const expectedPrefix = `/${repoSlug.toLowerCase()}/releases`;
    const lowerPath = parsed.pathname.toLowerCase();
    if (lowerPath === expectedPrefix || lowerPath.startsWith(`${expectedPrefix}/`)) {
      return `https://github.com${parsed.pathname}`;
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
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      return false;
    }
    let decodedPath = parsed.pathname;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return false;
    }
    if (
      trimmed.includes('..') ||
      parsed.pathname.includes('..') ||
      decodedPath.includes('..')
    ) {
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
  const base = assetFileName.trim().split(/[\\/]/).pop() || '';
  if (!/^[A-Za-z0-9._-]{3,128}$/.test(base)) return null;
  return `Get-FileHash .\\${base} -Algorithm SHA256`;
}

/**
 * Formats the official Windows portable ZIP filename published by `mintlayer/mintlayer-core`
 * GitHub Releases (e.g. `Mintlayer_Node_win_1.5.0.zip`).
 */
export function formatOfficialWindowsZipAssetName(versionTag: string): string {
  const clean = (versionTag || '1.5.0').trim().replace(/^v/i, '');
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
 * Parses an expected 64-hex SHA-256 digest for `targetFileName` from EITHER a `SHA256SUMS`
 * file OR a GitHub Release body (including Mintlayer Core v1.5.0's two-space format:
 * `<64-hex>  Mintlayer_Node_win_1.5.0.zip`, `*filename`, or backtick-wrapped lines).
 */
export function parseExpectedSha256FromReleaseText(
  text: string | null | undefined,
  targetFileName: string
): string | null {
  if (!text || !targetFileName) return null;
  const targetBase = targetFileName.trim().split(/[\\/]/).pop()?.toLowerCase() || '';
  if (!targetBase) return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^[-*•>\s`]+/, '')
      .replace(/[`]+$/g, '')
      .trim();
    const match = /^([a-f0-9]{64})\s+\*?([^\s`|]+)$/i.exec(cleaned);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const candidateBase = match[2].trim().split(/[\\/]/).pop()?.toLowerCase() || '';
    if (candidateBase === targetBase) {
      return hash;
    }
  }
  return null;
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
 * Builds deterministic `node-daemon.exe` launch arguments:
 *  - Passes explicit boolean values (`--p2p-enable-mdns=false`) required by Core v1.5.0.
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
  const args: string[] = [
    'mainnet',
    '--datadir',
    opts.dataDir,
    '--rpc-bind-address',
    opts.nodeBind,
  ];
  if (opts.cookiePath && opts.cookiePath.trim()) {
    args.push('--rpc-cookie-file', opts.cookiePath.trim());
  }
  args.push('--p2p-enable-mdns=false');
  if (opts.supportsSafeIbdFlag === true || isCoreV150OrNewer(opts.nodeVersion)) {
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
 * Evaluates Mintlayer Core v1.5.0 & Mainnet Block `806,500` consensus upgrade readiness.
 */
export function evaluateMainnetV150UpgradeReadiness(opts: {
  installedVersion?: string | null;
  nodeDaemonVersion?: string | null;
  walletDaemonVersion?: string | null;
  currentBlockHeight?: number | null;
}): CoreV150UpgradeReadiness {
  const skew = evaluateDaemonVersionCompatibility(opts.nodeDaemonVersion, opts.walletDaemonVersion);
  const effectiveVersion =
    skew.effectiveLowestVersion || opts.installedVersion?.trim() || MINTLAYER_CORE_V150_VERSION;
  const isV150 = isCoreV150OrNewer(effectiveVersion) && !skew.criticalCrossV150Skew;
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
    return {
      targetVersion: MINTLAYER_CORE_V150_VERSION,
      activationBlockHeight: MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
      blocksRemaining,
      estimatedDaysRemaining,
      isCoreV150OrNewer: true,
      upgradeRequired: false,
      severity: 'ok',
      headline: `Mintlayer Core ${effectiveVersion} ready for Mainnet Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} consensus rules`,
      detail:
        blocksRemaining !== null
          ? `Both daemons meet Core v1.5.0+ requirements (${blocksRemaining.toLocaleString()} blocks / ~${estimatedDaysRemaining} days until Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}).`
          : `Running Core ${effectiveVersion} (>= v1.5.0), compatible with Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()} consensus activation.`,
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
    targetVersion: MINTLAYER_CORE_V150_VERSION,
    activationBlockHeight: MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
    blocksRemaining,
    estimatedDaysRemaining,
    isCoreV150OrNewer: false,
    upgradeRequired: true,
    severity: isCritical ? 'critical' : 'warning',
    headline: skew.criticalCrossV150Skew
      ? `Action Needed: Mixed Core <1.5.0 / >=1.5.0 Daemons Detected`
      : `Core v1.5.0 Upgrade Required Before Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}`,
    detail: skew.criticalCrossV150Skew
      ? skew.warning || 'Upgrade node-daemon.exe and wallet-rpc-daemon.exe together to v1.5.0.'
      : `Running Mintlayer Core ${effectiveVersion} (${remainingLabel}). Upgrade node-daemon.exe and wallet-rpc-daemon.exe TOGETHER to v1.5.0+ (coupled TimestampSearchData encoding & Block #806,500 consensus enforcement: kernel/PoS pool ID match, zero-amount token transfer rejection, metadata URI rules).`,
  };
}

/**
 * Validates that a `config.toml` payload does not inject v1.5.0-only `[logging]` settings
 * when targeting `< 1.5.0` nodes (which reject unknown `[logging]` config sections).
 */
export function validateNodeConfigTomlForVersion(
  tomlContent: string,
  coreVersion: string | null | undefined
): { ok: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const hasLoggingSection = /^\s*\[logging(?:\.[^\]]+)?\]/m.test(tomlContent || '');
  if (hasLoggingSection && !isCoreV150OrNewer(coreVersion)) {
    warnings.push(
      `config.toml contains a Mintlayer Core v1.5.0+ [logging] section, which is rejected by older node-daemon versions (${coreVersion || '< v1.5.0'}).`
    );
  }
  return { ok: warnings.length === 0, warnings };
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
 * Unwraps Explorer API v2 v1.5.0 listing responses that return EITHER:
 *  - a plain JSON array `[...]` when <= 1,000 rows exist, OR
 *  - `{ "items": [...], "truncated": true }` when capped at 1,000 rows.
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
    const obj = raw as { items?: unknown; truncated?: unknown };
    if (Array.isArray(obj.items)) {
      return {
        items: obj.items as T[],
        truncated: obj.truncated === true,
        valid: true,
      };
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
 * Performs an HTTP request with bounded retry/backoff on HTTP `429 Too Many Requests`
 * (honoring `Retry-After`), supporting Mintlayer Core v1.5.0's local RPC rate limiter
 * (512 burst / 128 req/s) and Explorer API v2's per-IP rate limiter (600 burst / 100 req/s).
 * Never injects a browser `Origin` header (which API v2 v1.5.0 rejects with HTTP `403`).
 */
export async function fetchWithRetry429(
  url: string,
  init: RequestInit = {},
  opts: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
  } = {}
): Promise<{ response: Response; retryCount: number; http429Count: number }> {
  const maxRetries = Math.max(0, Math.min(5, opts.maxRetries ?? 2));
  const baseDelayMs = Math.max(50, opts.baseDelayMs ?? 200);
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 3_000);
  const fetchFn = opts.fetchImpl ?? fetch;
  const sleepFn =
    opts.sleepImpl ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref?.();
      }));

  let retryCount = 0;
  let http429Count = 0;
  while (true) {
    const res = await fetchFn(url, init);
    if (res.status !== 429) {
      return { response: res, retryCount, http429Count };
    }
    http429Count += 1;
    if (retryCount >= maxRetries || init.signal?.aborted) {
      return { response: res, retryCount, http429Count };
    }
    const backoffMs = parseRetryAfterMs(
      res.headers.get('retry-after'),
      baseDelayMs * 2 ** retryCount,
      maxDelayMs
    );
    retryCount += 1;
    await sleepFn(backoffMs);
    if (init.signal?.aborted) {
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
  | 'delegation_list_ids'
  | 'node_submit_transaction'
  | 'node_shutdown'
  | 'chainstate_info'
  | 'p2p_get_peer_count'
  | 'transaction_get'
  | 'transaction_inspect'
  | 'wallet_info'
  | 'wallet_create'
  | 'wallet_recover'
  | 'wallet_open'
  | 'wallet_close'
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
    const fixed12 = raw.toFixed(12);
    return parseDecimalToAtoms(fixed12.slice(0, -1));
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
  delegationId?: string | null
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
  http429Count: number;
  http503Count?: number;
  errorCount: number;
}> {
  const cleanPool = (poolId || '').trim();
  if (!validateMintlayerAddress(cleanPool, ['mpool']).valid) {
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
  const timeout = setTimeout(() => controller.abort(), 3500);
  let http429Count = 0;
  let http503Count = 0;
  let errorCount = 0;
  try {
    const [poolOutcome, delgOutcome] = await Promise.all([
      fetchWithRetry429(
        `https://${ALLOWED_INDEXER_HOST}/api/v2/pool/${encodeURIComponent(cleanPool)}`,
        {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        },
        { maxRetries: 1, baseDelayMs: 250, maxDelayMs: 1200 }
      ).catch(() => {
        errorCount += 1;
        return null;
      }),
      hasDelg
        ? fetchWithRetry429(
            `https://${ALLOWED_INDEXER_HOST}/api/v2/delegation/${encodeURIComponent(cleanDelg)}`,
            {
              signal: controller.signal,
              headers: { Accept: 'application/json' },
            },
            { maxRetries: 1, baseDelayMs: 250, maxDelayMs: 1200 }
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
          cost_per_block?: { decimal?: string; atoms?: string } | string | number;
          margin_ratio_per_thousand?: unknown;
          margin_ratio?: unknown;
          decommission_destination?: string;
          decommission_key?: string;
          decommission_address?: string;
          decommissioned?: boolean;
        };
        const stakerAtoms =
          parseDecimalToAtoms(pj?.staker_balance) ??
          parseDecimalToAtoms(pj?.pledge);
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
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const { response, http429Count } = await fetchWithRetry429(
      `${baseUrl}/api/v2/pool/${encodeURIComponent(cleanPool)}/delegations`,
      { signal: controller.signal, headers: { Accept: 'application/json' } },
      { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 1200, fetchImpl: opts.fetchImpl }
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
  const baseUrl = (opts.baseUrl || `https://${ALLOWED_INDEXER_HOST}`).replace(/\/+$/, '');
  const endpoint = opts.endpoint ?? 'summary';
  const suffix = endpoint === 'summary' ? '' : `/${endpoint}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const { response, http429Count } = await fetchWithRetry429(
      `${baseUrl}/api/v2/address/${encodeURIComponent(cleanAddr)}${suffix}`,
      { signal: controller.signal, headers: { Accept: 'application/json' } },
      { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 1200, fetchImpl: opts.fetchImpl }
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
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const { response, http429Count } = await fetchWithRetry429(
      `${baseUrl}/api/v2/feerate`,
      { signal: controller.signal, headers: { Accept: 'application/json' } },
      { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 1200, fetchImpl: opts.fetchImpl }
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

export async function probeMainnetTransactionIndexer(
  txId: string,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<{
  status: 'confirmed' | 'mempool' | 'not_found' | 'error';
  blockHeight?: number | null;
  confirmations?: number | null;
  http503?: boolean;
  http429?: boolean;
}> {
  const cleanTx = (txId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanTx)) {
    return { status: 'error' };
  }
  const baseUrl = (opts.baseUrl || `https://${ALLOWED_INDEXER_HOST}`).replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const { response: res } = await fetchWithRetry429(
      `${baseUrl}/api/v2/transaction/${encodeURIComponent(cleanTx)}`,
      {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      },
      { maxRetries: 1, baseDelayMs: 200, maxDelayMs: 1200, fetchImpl: opts.fetchImpl }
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
      block_height?: number | null;
      confirmations?: number | string | null;
    };
    const height =
      typeof json?.block_height === 'number' && Number.isFinite(json.block_height)
        ? json.block_height
        : null;
    const confirmations = parseApiV2Confirmations(json?.confirmations);
    const isConfirmed =
      Boolean(json?.block_id) ||
      (height !== null && height > 0) ||
      (confirmations !== null && confirmations > 0);
    return { status: isConfirmed ? 'confirmed' : 'mempool', blockHeight: height, confirmations };
  } catch {
    return { status: 'error' };
  } finally {
    clearTimeout(timeout);
  }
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
    const timeout = setTimeout(() => controller.abort(), 3500);
    let tipRes: Response;
    let statsRes: Response | null;
    try {
      const [tipOutcome, statsOutcome] = await Promise.all([
        fetchWithRetry429(
          `https://${ALLOWED_INDEXER_HOST}/api/v2/chain/tip`,
          {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          },
          { maxRetries: 1, baseDelayMs: 250, maxDelayMs: 1200 }
        ),
        fetchWithRetry429(
          `https://${ALLOWED_INDEXER_HOST}/api/v2/statistics/coin`,
          {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          },
          { maxRetries: 1, baseDelayMs: 250, maxDelayMs: 1200 }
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
      res = await fetch(url.toString(), {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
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

export interface WindowsDeploymentArtifact {
  id: string;
  filename: string;
  title: string;
  description: string;
  content: string;
}

export function generateWindows11Artifacts(config: {
  autoResumeAfterReboot: boolean;
  keepPcAwakeWhileStaking: boolean;
  expressVpnDropGuard: boolean;
  vpnDropGuard?: boolean;
  nodeRpcBind: string;
  walletRpcBind: string;
  authMode?: 'cookie_file' | 'user_pass';
  autoInstallUpdates?: boolean;
  autoRollbackOnFailure?: boolean;
  belowNormalDuringSync?: boolean;
  installedCoreVersion?: string;
  minSupportedCoreVersion?: string;
  maxTestedCoreVersionExclusive?: string;
  supportedCoreRangeLabel?: string;
}): WindowsDeploymentArtifact[] {
  const vpnDropGuardEnabled = config.vpnDropGuard ?? config.expressVpnDropGuard;
  const autoInstallUpdates = config.autoInstallUpdates ?? true;
  const autoRollbackOnFailure = config.autoRollbackOnFailure ?? true;
  const belowNormalDuringSync = config.belowNormalDuringSync ?? true;
  const sanitizeBound = (v: string | undefined, fallback: string): string => {
    const clean = (v || '').trim();
    return /^v\d+\.\d+\.\d+$/.test(clean) ? clean : fallback;
  };
  const minSupportedVer = sanitizeBound(config.minSupportedCoreVersion, MIN_SUPPORTED_CORE_VERSION);
  const maxTestedExclusiveVer = sanitizeBound(
    config.maxTestedCoreVersionExclusive,
    MAX_TESTED_CORE_VERSION_EXCLUSIVE
  );
  const supportedRangeLabel = (config.supportedCoreRangeLabel || SUPPORTED_CORE_RANGE_LABEL)
    .replace(/[`"$]/g, '')
    .trim();
  const psWatchdog = `# ML-PoolOps - Windows 11 Zero-CLI Binary Verifier, Sync-Order Controller & Watchdog
# Strictly enforces:
#   1) Local-first offline-safe boot using verified binaries inside %LOCALAPPDATA%\\ML-PoolOps\\bin\\
#   2) Compatible Mintlayer Core range gating (${supportedRangeLabel}) & SHA-256 verification on first-time bootstrap
#   3) Phase 1: node-daemon.exe mainnet -> 100% synced
#   4) Phase 2: wallet-rpc-daemon.exe mainnet (mutually exclusive auth flags, NO premature --start-staking-for-account)
#   5) Phase 3: RPC staking_start + verify staking_status == "Staking"
#   6) Graceful Shutdown: wallet-rpc-daemon stops cleanly BEFORE node-daemon (IBD-safe 180s wait)

param(
  [string]$BinDir,
  [int]$TimeoutSec = 90
)

$ErrorActionPreference = "Stop"
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }
$ManagedRoot = "$env:LOCALAPPDATA\\ML-PoolOps"
$DataDir = "$ManagedRoot\\mainnet-ssd"
$BinRoot = "$ManagedRoot\\bin"
$UserDataRoot = "$ManagedRoot\\user-data"
$ActiveVersionPath = "$BinRoot\\active-version.json"
$SwapLockPath = "$ManagedRoot\\updates\\swap.lock"
$FailedVersionsPath = "$ManagedRoot\\updates\\failed-versions.json"
$WatchdogPidPath = "$UserDataRoot\\watchdog.pid"
$MinSupportedCoreVersion = "${minSupportedVer}"
$MaxTestedCoreVersionExclusive = "${maxTestedExclusiveVer}"
$PoolOpsReleasesUrl = "${APP_GITHUB_RELEASES_URL}"
New-Item -ItemType Directory -Force -Path $DataDir, $BinRoot, $UserDataRoot | Out-Null
try {
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($currentSid) {
    & "$env:SystemRoot\\System32\\icacls.exe" $DataDir /inheritance:r /grant:r "*$($currentSid):(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
  }
} catch { }
$script:GracefulStopCompleted = $false
$script:HandOffHealthyDaemons = $false

# --- Step 1: Compatibility Range, Official Binary Verification & Active Binary Sync ---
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
  if (-not $ChecksumPath -or -not (Test-Path $ChecksumPath)) { return "" }
  $rawText = Get-Content -Raw -Path $ChecksumPath -ErrorAction SilentlyContinue
  return Resolve-ExpectedSha256FromText -Text ([string]$rawText) -TargetFileName $TargetFileName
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

function Test-CoreVersionSupportedRange([string]$VersionStr, [string]$MinSupported = "${minSupportedVer}", [string]$MaxExclusive = "${maxTestedExclusiveVer}") {
  if ([string]::IsNullOrWhiteSpace($VersionStr)) { return $false }
  $clean = $VersionStr.Trim()
  if ($clean -match '-') { return $false }
  if ($clean -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $vMaj = [int]$Matches[1]; $vMin = [int]$Matches[2]; $vPat = [int]$Matches[3]
  if ($MinSupported -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $minMaj = [int]$Matches[1]; $minMin = [int]$Matches[2]; $minPat = [int]$Matches[3]
  if ($MaxExclusive -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $maxMaj = [int]$Matches[1]; $maxMin = [int]$Matches[2]; $maxPat = [int]$Matches[3]
  $geMin = ($vMaj -gt $minMaj) -or ($vMaj -eq $minMaj -and ($vMin -gt $minMin -or ($vMin -eq $minMin -and $vPat -ge $minPat)))
  $ltMax = ($vMaj -lt $maxMaj) -or ($vMaj -eq $maxMaj -and ($vMin -lt $maxMin -or ($vMin -eq $maxMin -and $vPat -lt $maxPat)))
  return ($geMin -and $ltMax)
}

function Get-MintlayerBinarySemver([string]$ExePath) {
  if (-not $ExePath -or -not (Test-Path $ExePath)) { return "" }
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
  if (Test-Path $FailedVersionsPath) {
    try {
      $parsed = Get-Content -Raw -Path $FailedVersionsPath | ConvertFrom-Json
      if ($parsed -and $parsed.versions) {
        $failed = @($parsed.versions | ForEach-Object { [string]$_ })
      }
    } catch { }
  }
  return $failed
}

function Sync-ActiveCoreBinaries([string]$Version, [string]$VersionBinDir, [string]$SourceNodeExe, [string]$SourceWalletExe) {
  $activeNode = Join-Path $BinRoot "node-daemon.exe"
  $activeWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
  $nodeRunning = [bool](Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
  $walletRunning = [bool](Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)

  if ((-not $nodeRunning) -and ($SourceNodeExe -ine $activeNode)) {
    $sameNode = $false
    if (Test-Path $activeNode) {
      try {
        $sameNode = ((Get-FileHash -Path $SourceNodeExe -Algorithm SHA256).Hash -eq (Get-FileHash -Path $activeNode -Algorithm SHA256).Hash)
      } catch { }
    }
    if (-not $sameNode) {
      $tmpNode = "$activeNode.tmp"
      Copy-Item -Force -Path $SourceNodeExe -Destination $tmpNode
      Move-Item -Force -Path $tmpNode -Destination $activeNode
    }
  }
  if ((-not $walletRunning) -and ($SourceWalletExe -ine $activeWallet)) {
    $sameWallet = $false
    if (Test-Path $activeWallet) {
      try {
        $sameWallet = ((Get-FileHash -Path $SourceWalletExe -Algorithm SHA256).Hash -eq (Get-FileHash -Path $activeWallet -Algorithm SHA256).Hash)
      } catch { }
    }
    if (-not $sameWallet) {
      $tmpWallet = "$activeWallet.tmp"
      Copy-Item -Force -Path $SourceWalletExe -Destination $tmpWallet
      Move-Item -Force -Path $tmpWallet -Destination $activeWallet
    }
  }

  $finalNode = if (Test-Path $activeNode) { $activeNode } else { $SourceNodeExe }
  $finalWallet = if (Test-Path $activeWallet) { $activeWallet } else { $SourceWalletExe }
  try {
    $meta = @{
      version = $Version
      versionBinDir = $VersionBinDir
      nodeExe = $finalNode
      walletExe = $finalWallet
      activatedAt = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Depth 4
    Set-Content -Path $ActiveVersionPath -Value $meta -Encoding UTF8
  } catch { }
  return @{ Version = $Version; BinDir = $VersionBinDir; NodeExe = $finalNode; WalletExe = $finalWallet }
}

function Resolve-InstalledCoreBinaries {
  # 1. Active running node-daemon process path (highest accuracy)
  try {
    $runningNode = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($runningNode -and $runningNode.Path -and (Test-Path $runningNode.Path)) {
      $runDir = Split-Path -Path $runningNode.Path -Parent
      $runWallet = Join-Path $runDir "wallet-rpc-daemon.exe"
      if (-not (Test-Path $runWallet)) {
        $runWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
      }
      if (Test-Path $runWallet) {
        $runVer = Get-MintlayerBinarySemver $runningNode.Path
        if ($runVer) {
          Assert-MatchedCoreDaemonVersions -NodeExe $runningNode.Path -WalletExe $runWallet
          return @{ Version = $runVer; BinDir = $runDir; NodeExe = $runningNode.Path; WalletExe = $runWallet }
        }
      }
    }
  } catch { }

  # 2. Explicit active-version.json pointer maintained by watchdog / patch updater
  if (Test-Path $ActiveVersionPath) {
    try {
      $meta = Get-Content -Raw -Path $ActiveVersionPath | ConvertFrom-Json
      $mNode = [string]$meta.nodeExe
      $mWallet = [string]$meta.walletExe
      $mDir = [string]$meta.versionBinDir
      if ($mNode -and $mWallet -and (Test-Path $mNode) -and (Test-Path $mWallet)) {
        $detectedVer = Get-MintlayerBinarySemver $mNode
        if (-not $detectedVer) { $detectedVer = [string]$meta.version }
        if ($detectedVer -and (Test-CoreVersionSupportedRange $detectedVer)) {
          Assert-MatchedCoreDaemonVersions -NodeExe $mNode -WalletExe $mWallet
          return @{ Version = $detectedVer; BinDir = $(if ($mDir -and (Test-Path $mDir)) { $mDir } else { $BinRoot }); NodeExe = $mNode; WalletExe = $mWallet }
        }
      }
    } catch { }
  }

  # 3. Direct active binaries in %LOCALAPPDATA%\\ML-PoolOps\\bin\\ (matches installer.nsh firewall rule)
  $directNode = Join-Path $BinRoot "node-daemon.exe"
  $directWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
  if ((Test-Path $directNode) -and (Test-Path $directWallet)) {
    $dVer = Get-MintlayerBinarySemver $directNode
    if ($dVer -and (Test-CoreVersionSupportedRange $dVer)) {
      Assert-MatchedCoreDaemonVersions -NodeExe $directNode -WalletExe $directWallet
      return @{ Version = $dVer; BinDir = $BinRoot; NodeExe = $directNode; WalletExe = $directWallet }
    }
  }

  # 4. Highest already-installed compatible versioned folder inside %LOCALAPPDATA%\\ML-PoolOps\\bin\\v*
  $failedVersions = Get-FailedCoreVersions
  $versionDirs = Get-ChildItem -Path $BinRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^v\\d+\\.\\d+\\.\\d+$' -and (Test-CoreVersionSupportedRange $_.Name) -and ($failedVersions -notcontains $_.Name) }
  $bestCandidate = $null
  foreach ($dir in $versionDirs) {
    $candNode = Get-ChildItem -Path $dir.FullName -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    $candWallet = Get-ChildItem -Path $dir.FullName -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $candNode -or -not $candWallet) { continue }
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
    Write-Warning "[Binaries] Latest GitHub release ($ver) is outside ML-PoolOps's tested range (${supportedRangeLabel}). Searching recent releases for a compatible v1.5.x build..."
    $allReleases = Invoke-RestMethod -Uri "https://api.github.com/repos/mintlayer/mintlayer-core/releases?per_page=15" -Headers @{ "User-Agent" = "ML-PoolOps" } -TimeoutSec 10
    $compatible = $allReleases | Where-Object {
      (-not $_.prerelease) -and (-not $_.draft) -and (Test-CoreVersionSupportedRange ([string]$_.tag_name).Trim())
    } | Select-Object -First 1
    if (-not $compatible) {
      throw "No Mintlayer Core release inside ML-PoolOps's tested compatibility range (${supportedRangeLabel}) was found. Latest Core is $ver - check $PoolOpsReleasesUrl for an updated ML-PoolOps release first."
    }
    $release = $compatible
    $ver = ([string]$release.tag_name).Trim()
  }
  $binDir = Join-Path "$ManagedRoot\\bin" $ver
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null

  $nodeExe = Join-Path $binDir "node-daemon.exe"
  $walletExe = Join-Path $binDir "wallet-rpc-daemon.exe"
  if (-not (Test-Path $nodeExe)) {
    $foundExistingNode = Get-ChildItem -Path $binDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundExistingNode) { $nodeExe = $foundExistingNode.FullName }
  }
  if (-not (Test-Path $walletExe)) {
    $foundExistingWallet = Get-ChildItem -Path $binDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundExistingWallet) { $walletExe = $foundExistingWallet.FullName }
  }
  if ((Test-Path $nodeExe) -and (Test-Path $walletExe)) {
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
  Invoke-WebRequest -Uri $zipAsset.browser_download_url -OutFile $zipPath -UseBasicParsing -TimeoutSec 60

  $expectedHash = ""
  if ($sumAsset) {
    Assert-AllowedGitHubReleaseUrl ([string]$sumAsset.browser_download_url)
    $sumName = [System.IO.Path]::GetFileName([string]$sumAsset.name)
    if ($sumName) {
      $sumPath = Join-Path $binDir $sumName
      Invoke-WebRequest -Uri $sumAsset.browser_download_url -OutFile $sumPath -UseBasicParsing -TimeoutSec 60
      $expectedHash = Resolve-ExpectedSha256 -ChecksumPath $sumPath -TargetFileName $zipName
    }
  }
  if (-not $expectedHash) {
    # Mintlayer Core v1.5.0+ publishes SHA-256 digests directly in the GitHub release body (2 spaces between hash & filename)
    $expectedHash = Resolve-ExpectedSha256FromText -Text ([string]$release.body) -TargetFileName $zipName
  }
  $actualHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.Trim().ToLower()

  if (($expectedHash -notmatch '^[a-f0-9]{64}$') -or ($actualHash -notmatch '^[a-f0-9]{64}$') -or ($actualHash -ne $expectedHash)) {
    Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
    throw "SHA-256 verification failed! Deleted corrupted archive $zipPath and aborted execution."
  }

  try {
    Assert-SafeZipArchive -ZipPath $zipPath -DestDir $binDir
  } catch {
    Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
    throw
  }

  Expand-Archive -Path $zipPath -DestinationPath $binDir -Force
  Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
  if (-not (Test-Path $nodeExe)) {
    $foundNode = Get-ChildItem -Path $binDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundNode) { $nodeExe = $foundNode.FullName }
  }
  if (-not (Test-Path $walletExe)) {
    $foundWallet = Get-ChildItem -Path $binDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundWallet) { $walletExe = $foundWallet.FullName }
  }
  if (-not (Test-Path $nodeExe) -or -not (Test-Path $walletExe)) {
    throw "Extracted archive in $binDir is missing node-daemon.exe or wallet-rpc-daemon.exe."
  }
  Assert-MatchedCoreDaemonVersions -NodeExe $nodeExe -WalletExe $walletExe
  return Sync-ActiveCoreBinaries -Version $ver -VersionBinDir $binDir -SourceNodeExe $nodeExe -SourceWalletExe $walletExe
}

function Find-OpenLoopbackPort([int]$PreferredPort, [int[]]$Avoid = @(), [string]$ExistingProcessName = "") {
  if (-not [string]::IsNullOrWhiteSpace($ExistingProcessName)) {
    $existingProcs = Get-Process -Name $ExistingProcessName -ErrorAction SilentlyContinue
    if ($existingProcs) {
      $existingPids = @($existingProcs | ForEach-Object { $_.Id })
      $existingConn = Get-NetTCPConnection -LocalAddress "127.0.0.1" -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $existingPids -contains $_.OwningProcess -and ($Avoid -notcontains $_.LocalPort) } |
        Select-Object -First 1
      if ($existingConn) {
        return [int]$existingConn.LocalPort
      }
    }
  }
  for ($p = $PreferredPort; $p -lt ($PreferredPort + 40); $p++) {
    if ($Avoid -contains $p) { continue }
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
  if ($CookiePath -and (Test-Path $CookiePath)) {
    try {
      $raw = (Get-Content -Raw $CookiePath).Trim()
      if ($raw) {
        $headers["Authorization"] = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw))
      }
    } catch { }
  }
  return $headers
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

# --- Graceful Shutdown Order: RPC quiesce -> wallet-rpc-daemon FIRST, then IBD-safe node-daemon ---
function Stop-MintlayerGracefully {
  if ($script:GracefulStopCompleted) { return }
  $script:GracefulStopCompleted = $true

  $walletProc = Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue
  if ($walletProc) {
    Write-Output "[Shutdown 1/2] Quiescing staking and stopping wallet-rpc-daemon cleanly to flush wallet state..."
    try {
      $wRpcUrl = if ($WalletRpc) { $WalletRpc } else { "http://127.0.0.1:${config.walletRpcBind.split(':')[1] || '3034'}" }
      $wCookie = "$DataDir\\wallet-rpc-cookie"
      $wHeaders = Get-CookieAuthHeaders $wCookie
      Invoke-MintlayerJsonRpc -Uri $wRpcUrl -Headers $wHeaders -Body '{"jsonrpc":"2.0","id":99,"method":"staking_stop","params":{"account":0}}' -TimeoutSec 4 | Out-Null
    } catch { }
    foreach ($p in $walletProc) {
      try { & taskkill.exe /PID $p.Id 2>$null | Out-Null } catch { }
    }
    $walletProc | Wait-Process -Timeout 20 -ErrorAction SilentlyContinue
    $stillWallet = Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue
    if ($stillWallet) {
      Write-Warning "[Shutdown 1/2] wallet-rpc-daemon did not exit within 20s; escalating to Stop-Process -Force."
      $stillWallet | Stop-Process -Force -ErrorAction SilentlyContinue
    }
  }

  $nodeProc = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue
  if ($nodeProc) {
    Write-Output "[Shutdown 2/2] Stopping node-daemon cleanly to flush chainstate..."
    $nRpcUrl = if ($NodeRpc) { $NodeRpc } else { "http://127.0.0.1:${config.nodeRpcBind.split(':')[1] || '3030'}" }
    $nCookie = if (Test-Path "$DataDir\\node-rpc-cookie") { "$DataDir\\node-rpc-cookie" } else { "$DataDir\\.cookie" }
    $nHeaders = Get-CookieAuthHeaders $nCookie
    $inIbd = Test-NodeIsInInitialBlockDownload -RpcUrl $nRpcUrl -Headers $nHeaders
    try {
      Invoke-MintlayerJsonRpc -Uri $nRpcUrl -Headers $nHeaders -Body '{"jsonrpc":"2.0","id":100,"method":"node_shutdown","params":[]}' -TimeoutSec 4 | Out-Null
    } catch { }
    foreach ($p in $nodeProc) {
      try { & taskkill.exe /PID $p.Id 2>$null | Out-Null } catch { }
    }
    $nodeWaitSec = if ($inIbd -eq $true) { 180 } else { 30 }
    if ($inIbd -eq $true) {
      Write-Warning "[Shutdown 2/2] node-daemon Initial Block Download (IBD) is active - waiting up to 180s for clean LMDB flush and refusing force-kill to prevent chainstate corruption."
    }
    $nodeProc | Wait-Process -Timeout $nodeWaitSec -ErrorAction SilentlyContinue
    $stillNode = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue
    if ($stillNode) {
      if ($inIbd -eq $true) {
        Write-Warning "[Shutdown 2/2] node-daemon is still flushing LMDB during IBD after 180s - REFUSING Stop-Process -Force to prevent chainstate database corruption! Wait for node-daemon.exe to exit cleanly."
      } else {
        Write-Warning "[Shutdown 2/2] node-daemon did not exit within 30s (IBD inactive); escalating to Stop-Process -Force."
        $stillNode | Stop-Process -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

# Wire cleanup/exit & Ctrl+C interrupt handlers so wallet-rpc-daemon always stops BEFORE node-daemon
$exitEventSub = Register-EngineEvent -SourceIdentifier PowerShell.Exiting -Action {
  if (-not $script:HandOffHealthyDaemons) {
    Stop-MintlayerGracefully
  }
}
$cancelHandler = [ConsoleCancelEventHandler]{
  param($sender, $eventArgs)
  $eventArgs.Cancel = $true
  $script:HandOffHealthyDaemons = $false
  Stop-MintlayerGracefully
  exit 0
}
try { [Console]::add_CancelKeyPress($cancelHandler) } catch { }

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

function Resolve-MintlayerBinaries {
  param([string]$RequestedBinDir)
  if (-not [string]::IsNullOrWhiteSpace($RequestedBinDir)) {
    $resolvedDir = (Resolve-Path -Path $RequestedBinDir -ErrorAction Stop).Path
    $nodeExe = Join-Path $resolvedDir "node-daemon.exe"
    $walletExe = Join-Path $resolvedDir "wallet-rpc-daemon.exe"
    if (-not (Test-Path $nodeExe)) {
      $foundNode = Get-ChildItem -Path $resolvedDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($foundNode) { $nodeExe = $foundNode.FullName }
    }
    if (-not (Test-Path $walletExe)) {
      $foundWallet = Get-ChildItem -Path $resolvedDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($foundWallet) { $walletExe = $foundWallet.FullName }
    }
    if (-not (Test-Path $nodeExe) -or -not (Test-Path $walletExe)) {
      throw "Specified -BinDir ($resolvedDir) is missing node-daemon.exe or wallet-rpc-daemon.exe."
    }
    Assert-MatchedCoreDaemonVersions -NodeExe $nodeExe -WalletExe $walletExe
    $detectedVer = Get-MintlayerBinarySemver $nodeExe
    if (-not $detectedVer) { $detectedVer = (Split-Path $resolvedDir -Leaf) }
    Write-Output "[Binaries] Using specified -BinDir: $resolvedDir ($detectedVer)"
    return Sync-ActiveCoreBinaries -Version $detectedVer -VersionBinDir $resolvedDir -SourceNodeExe $nodeExe -SourceWalletExe $walletExe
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
# Vendor-neutral VPN Drop Guard: strictly bind local RPC to 127.0.0.1 loopback (reusing active Mintlayer daemon ports if already running)
$NodePort = Find-OpenLoopbackPort ${config.nodeRpcBind.split(':')[1] || '3030'} @(3000) "node-daemon"
$WalletPort = Find-OpenLoopbackPort ${config.walletRpcBind.split(':')[1] || '3034'} @(3000, $NodePort) "wallet-rpc-daemon"
$NodeBind = "127.0.0.1:$NodePort"
$WalletBind = "127.0.0.1:$WalletPort"
$NodeRpc = "http://$NodeBind"
$WalletRpc = "http://$WalletBind"

# --- PC Resource Guard: BelowNormal CPU Priority during heavy sync + Low-Disk Check ---
function Set-MintlayerPriority([string]$PriorityClass) {
  foreach ($procName in @("node-daemon", "wallet-rpc-daemon")) {
    Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {
      try { $_.PriorityClass = $PriorityClass } catch { }
    }
  }
}

function Test-SsdFreeSpaceGuard {
  $driveLetter = ($DataDir.Substring(0, 1))
  $drive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
  if ($drive) {
    $freeGb = [math]::Round($drive.Free / 1GB, 1)
    if ($freeGb -lt 5) {
      Write-Warning "[PC Resource Guard] LOW-DISK EMERGENCY BRAKE: Only $freeGb GB free (< 5 GB). Pausing new pool creation!"
      return $false
    } elseif ($freeGb -lt 15) {
      Write-Warning "[PC Resource Guard] Low SSD Space Warning: $freeGb GB free (< 15 GB recommended)."
    }
  }
  return $true
}

$BelowNormalDuringSync = $${belowNormalDuringSync ? 'true' : 'false'}
Test-SsdFreeSpaceGuard | Out-Null

# --- Windows Firewall Readiness & System Clock Drift Guard (24/7 Staking) ---
try {
  $fwName = "ML-PoolOps - Mintlayer node-daemon (P2P In)"
  $existingFw = Get-NetFirewallRule -DisplayName $fwName -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $existingFw) {
    New-NetFirewallRule -DisplayName $fwName -Direction Inbound -Protocol TCP -LocalPort 3031 -Program $Bins.NodeExe -Action Allow -Profile Private,Domain | Out-Null
    Write-Output "[Firewall] Registered Windows Firewall allow rule for $($Bins.NodeExe) (TCP 3031)."
  } else {
    $appFilter = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $existingFw -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($appFilter -and ($appFilter.Program -ine $Bins.NodeExe)) {
      Set-NetFirewallRule -DisplayName $fwName -Program $Bins.NodeExe -Profile Private,Domain | Out-Null
      Write-Output "[Firewall] Updated Windows Firewall rule path to $($Bins.NodeExe) (TCP 3031)."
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
  # Core v1.5.0 requires explicit true/false values on all Option<bool> flags and defaults to reckless DB mode in IBD.
  # Only pass --enable-db-reckless-mode-in-ibd false when detected node-daemon is >= v1.5.0 (older v1.4.x rejects unknown flags).
  $nodeArgs = @("mainnet", "--datadir", $DataDir, "--rpc-bind-address", $NodeBind, "--rpc-cookie-file", $nodeCookiePath, "--p2p-enable-mdns=false")
  if (Test-NodeDaemonSupportsSafeIbdFlag $Bins.NodeExe) {
    $nodeArgs += @("--enable-db-reckless-mode-in-ibd", "false")
    Write-Output "[Phase 1] Core v1.5.0+ detected - enabled safe disk-synced IBD (--enable-db-reckless-mode-in-ibd false)."
  }
  if (-not (Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $Bins.NodeExe -ArgumentList $nodeArgs -WindowStyle Hidden
  }
  if ($BelowNormalDuringSync) {
    Set-MintlayerPriority "BelowNormal"
  }

  $enforceDeadline = (-not [string]::IsNullOrWhiteSpace($BinDir)) -and ($TimeoutSec -gt 0)
  $syncDeadline = (Get-Date).AddSeconds([math]::Max(15, $TimeoutSec))
  Write-Output "[Phase 1] Waiting for node-daemon mainnet to reach 100% chain sync (CPU Priority: BelowNormal while syncing)..."
  while ($true) {
    if ($enforceDeadline -and (Get-Date) -gt $syncDeadline) {
      throw "Timed out after $TimeoutSec seconds waiting for node-daemon health/sync in $BinDir."
    }
    Start-Sleep -Seconds 3
    try {
      $nodeRpcHeaders = @{}
      $activeNodeCookie = if (Test-Path $nodeCookiePath) { $nodeCookiePath } elseif (Test-Path "$DataDir\\.cookie") { "$DataDir\\.cookie" } else { $null }
      if ($activeNodeCookie) {
        $nodeCookieRaw = (Get-Content -Raw $activeNodeCookie).Trim()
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

  # --- Phase 2: Launch wallet-rpc-daemon.exe mainnet (cookie-file auth ONLY; pass SocketAddr host:port without http://) ---
  $activeNodeCookieForWallet = if (Test-Path $nodeCookiePath) { $nodeCookiePath } elseif (Test-Path "$DataDir\\.cookie") { "$DataDir\\.cookie" } else { $nodeCookiePath }
  $walletArgs = @(
    "mainnet",
    "--node-rpc-address", $NodeBind,
    "--rpc-bind-address", $WalletBind,
    "--node-rpc-cookie-file", $activeNodeCookieForWallet,
    "--rpc-cookie-file", $walletCookiePath
  )
  if (-not (Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)) {
    Start-Process -FilePath $Bins.WalletExe -ArgumentList $walletArgs -WindowStyle Hidden
    if ($BelowNormalDuringSync) { Set-MintlayerPriority "BelowNormal" }
  }

  # --- Phase 3: Confirm wallet daemon reachable, mirror cookies into user-data\\rpc, restore Normal priority, start staking if wallet loaded ---
  Start-Sleep -Seconds 3
  try {
    $rpcCookieDir = "$ManagedRoot\\user-data\\rpc"
    New-Item -ItemType Directory -Force -Path $rpcCookieDir | Out-Null
    if (Test-Path $activeNodeCookieForWallet) { Copy-Item -Force $activeNodeCookieForWallet (Join-Path $rpcCookieDir "node-rpc-cookie") -ErrorAction SilentlyContinue }
    if (Test-Path $walletCookiePath) { Copy-Item -Force $walletCookiePath (Join-Path $rpcCookieDir "wallet-rpc-cookie") -ErrorAction SilentlyContinue }
  } catch { }
  Set-MintlayerPriority "Normal"
  $walletRpcHeaders = @{}
  if (Test-Path $walletCookiePath) {
    $cookieRaw = (Get-Content -Raw $walletCookiePath).Trim()
    if ($cookieRaw) {
      $walletRpcHeaders["Authorization"] = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cookieRaw))
    }
  }
  $walletLoaded = $false
  try {
    $wInfo = Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $walletRpcHeaders -Body '{"jsonrpc":"2.0","id":9,"method":"wallet_info","params":[]}' -TimeoutSec 5
    if ($null -ne $wInfo.result -and $null -eq $wInfo.error) { $walletLoaded = $true }
  } catch { $walletLoaded = $false }
  if ($walletLoaded) {
    try {
      Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $walletRpcHeaders -Body '{"jsonrpc":"2.0","id":10,"method":"staking_start","params":{"account":0}}' -TimeoutSec 5 | Out-Null
      $status = Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $walletRpcHeaders -Body '{"jsonrpc":"2.0","id":11,"method":"staking_status","params":{"account":0}}' -TimeoutSec 5
      Write-Output "[Phase 3 Complete] Verified staking_status: $($status.result)"
    } catch {
      Write-Output "[Phase 3 Notice] wallet-rpc-daemon is online; unlock your wallet in ML-PoolOps HUD to activate staking."
    }
  } else {
    Write-Output "[Phase 3 Complete] wallet-rpc-daemon is online and ready (open & unlock your Mainnet hot wallet in ML-PoolOps HUD)."
  }

  if (-not [string]::IsNullOrWhiteSpace($BinDir)) {
    # Invoked by autoupdater for swap/rollback health verification: hand off healthy daemons on clean exit
    $script:HandOffHealthyDaemons = $true
  } else {
    # Stay resident: actively monitor node-daemon and wallet-rpc-daemon liveness and recover cleanly on crashes
    try { Set-Content -Path $WatchdogPidPath -Value "$PID" -Encoding UTF8 } catch { }
    Write-Output "[Watchdog] Monitoring active daemons (Ctrl+C or service stop triggers graceful Wallet -> Node shutdown)..."
    $watchdogTick = 0
    while ($true) {
      Start-Sleep -Seconds 15
      $watchdogTick += 1
      if (Test-Path $SwapLockPath) {
        Write-Output "[Watchdog] Update swap lock active ($SwapLockPath) - pausing relaunch supervision until swap finishes."
        continue
      }
      $nodeAlive = [bool](Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue)
      $walletAlive = [bool](Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)
      if (-not $nodeAlive) {
        Write-Warning "[Watchdog] node-daemon exited unexpectedly - stopping wallet-rpc-daemon cleanly before restarting node-daemon..."
        if ($walletAlive) {
          foreach ($wp in (Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue)) {
            try { & taskkill.exe /PID $wp.Id 2>$null | Out-Null } catch { }
          }
          Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue
          Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        }
        Start-Process -FilePath $Bins.NodeExe -ArgumentList $nodeArgs -WindowStyle Hidden
        if ($BelowNormalDuringSync) { Set-MintlayerPriority "BelowNormal" }
        Write-Output "[Watchdog] Waiting for restarted node-daemon to finish IBD before relaunching wallet-rpc-daemon..."
        $recoveredNodeSynced = $false
        while (-not $recoveredNodeSynced) {
          if (Test-Path $SwapLockPath) { break }
          Start-Sleep -Seconds 5
          try {
            $recCookie = if (Test-Path $nodeCookiePath) { $nodeCookiePath } elseif (Test-Path "$DataDir\\.cookie") { "$DataDir\\.cookie" } else { $null }
            $recHeaders = Get-CookieAuthHeaders $recCookie
            $recIbd = Test-NodeIsInInitialBlockDownload -RpcUrl $NodeRpc -Headers $recHeaders
            $recPeers = Invoke-MintlayerJsonRpc -Uri $NodeRpc -Headers $recHeaders -Body '{"jsonrpc":"2.0","id":22,"method":"p2p_get_peer_count","params":[]}' -TimeoutSec 4
            if ($recIbd -eq $false -and $recPeers.result -ge 1) {
              $recoveredNodeSynced = $true
              Set-MintlayerPriority "Normal"
            }
          } catch { }
        }
        if (-not (Test-Path $SwapLockPath)) {
          Start-Process -FilePath $Bins.WalletExe -ArgumentList $walletArgs -WindowStyle Hidden
          Start-Sleep -Seconds 3
          try {
            $rpcCookieDir = "$ManagedRoot\\user-data\\rpc"
            New-Item -ItemType Directory -Force -Path $rpcCookieDir | Out-Null
            if (Test-Path $nodeCookiePath) { Copy-Item -Force $nodeCookiePath (Join-Path $rpcCookieDir "node-rpc-cookie") -ErrorAction SilentlyContinue }
            if (Test-Path $walletCookiePath) { Copy-Item -Force $walletCookiePath (Join-Path $rpcCookieDir "wallet-rpc-cookie") -ErrorAction SilentlyContinue }
          } catch { }
          try {
            $recWalletHeaders = Get-CookieAuthHeaders $walletCookiePath
            $recWInfo = Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $recWalletHeaders -Body '{"jsonrpc":"2.0","id":23,"method":"wallet_info","params":[]}' -TimeoutSec 5
            if ($null -ne $recWInfo.result -and $null -eq $recWInfo.error) {
              Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $recWalletHeaders -Body '{"jsonrpc":"2.0","id":24,"method":"staking_start","params":{"account":0}}' -TimeoutSec 5 | Out-Null
            }
          } catch { }
        }
      } elseif (-not $walletAlive) {
        Write-Warning "[Watchdog] wallet-rpc-daemon exited unexpectedly - relaunching wallet-rpc-daemon..."
        Start-Process -FilePath $Bins.WalletExe -ArgumentList $walletArgs -WindowStyle Hidden
        Start-Sleep -Seconds 3
        try {
          $rpcCookieDir = "$ManagedRoot\\user-data\\rpc"
          New-Item -ItemType Directory -Force -Path $rpcCookieDir | Out-Null
          if (Test-Path $walletCookiePath) { Copy-Item -Force $walletCookiePath (Join-Path $rpcCookieDir "wallet-rpc-cookie") -ErrorAction SilentlyContinue }
        } catch { }
        try {
          $recWalletHeaders = Get-CookieAuthHeaders $walletCookiePath
          $recWInfo = Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $recWalletHeaders -Body '{"jsonrpc":"2.0","id":25,"method":"wallet_info","params":[]}' -TimeoutSec 5
          if ($null -ne $recWInfo.result -and $null -eq $recWInfo.error) {
            Invoke-MintlayerJsonRpc -Uri $WalletRpc -Headers $recWalletHeaders -Body '{"jsonrpc":"2.0","id":26,"method":"staking_start","params":{"account":0}}' -TimeoutSec 5 | Out-Null
          }
        } catch { }
      }
      if (($watchdogTick % 20) -eq 0) {
        Test-SsdFreeSpaceGuard | Out-Null
      }
    }
  }
} catch {
  $script:HandOffHealthyDaemons = $false
  Stop-MintlayerGracefully
  throw
} finally {
  try {
    if ((Test-Path $WatchdogPidPath) -and ((Get-Content -Raw -Path $WatchdogPidPath -ErrorAction SilentlyContinue).Trim() -eq "$PID")) {
      Remove-Item -Force $WatchdogPidPath -ErrorAction SilentlyContinue
    }
  } catch { }
  if (-not $script:HandOffHealthyDaemons) {
    Stop-MintlayerGracefully
  }
  try { [Console]::remove_CancelKeyPress($cancelHandler) } catch { }
  if ($exitEventSub) {
    Unregister-Event -SubscriptionId $exitEventSub.Id -ErrorAction SilentlyContinue
  }
}
`;

  const psAutoUpdater = `# ML-PoolOps - Mintlayer Core Patch Updater & Auto-Rollback Script (Windows 11)
# Single-run script (invoke manually or via optional Windows Task Scheduler schedule).
# Auto-detects the active installed Mintlayer Core version, checks mintlayer/mintlayer-core GitHub Releases,
# ONLY applies stable SHA-256-verified patch updates inside ML-PoolOps's tested range (${supportedRangeLabel}),
# blocks minor/major/prerelease/hard-fork upgrades until you check ${APP_GITHUB_RELEASES_URL},
# honors maintenance-window.json & IBD safety, coordinates with ml-poolops-watchdog.ps1 via updates\\swap.lock,
# activates binaries in bin\\node-daemon.exe + bin\\wallet-rpc-daemon.exe (matching installer.nsh firewall rule),
# and preserves previous versioned bin\\<ver> folders for automatic rollback on health failure.

param(
  [string]$CurrentVersion = ""
)

$ErrorActionPreference = "Stop"
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }
$ManagedRoot = "$env:LOCALAPPDATA\\ML-PoolOps"
$DataDir = "$ManagedRoot\\mainnet-ssd"
$StagingRoot = "$ManagedRoot\\updates\\staging"
$BinRoot = "$ManagedRoot\\bin"
$UserDataRoot = "$ManagedRoot\\user-data" # Strict local profile isolation (.mlvault, addresses, cookies, logs)
$ActiveVersionPath = "$BinRoot\\active-version.json"
$SwapLockPath = "$ManagedRoot\\updates\\swap.lock"
$FailedVersionsPath = "$ManagedRoot\\updates\\failed-versions.json"
$WatchdogPidPath = "$UserDataRoot\\watchdog.pid"
$MaintenanceWindowPath = "$UserDataRoot\\maintenance-window.json"
$MinSupportedCoreVersion = "${minSupportedVer}"
$MaxTestedCoreVersionExclusive = "${maxTestedExclusiveVer}"
$PoolOpsReleasesUrl = "${APP_GITHUB_RELEASES_URL}"
$AutoInstallEnabled = $${autoInstallUpdates ? 'true' : 'false'}
$AutoRollbackOnFailure = $${autoRollbackOnFailure ? 'true' : 'false'}
$HealthTimeoutSec = 90

New-Item -ItemType Directory -Force -Path $StagingRoot, $BinRoot, $UserDataRoot | Out-Null
try {
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($currentSid) {
    & "$env:SystemRoot\\System32\\icacls.exe" $UserDataRoot /inheritance:r /grant:r "*$($currentSid):(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" | Out-Null
  }
} catch { }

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
  if (-not $ChecksumPath -or -not (Test-Path $ChecksumPath)) { return "" }
  $rawText = Get-Content -Raw -Path $ChecksumPath -ErrorAction SilentlyContinue
  return Resolve-ExpectedSha256FromText -Text ([string]$rawText) -TargetFileName $TargetFileName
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

function Test-CoreVersionSupportedRange([string]$VersionStr, [string]$MinSupported = "${minSupportedVer}", [string]$MaxExclusive = "${maxTestedExclusiveVer}") {
  if ([string]::IsNullOrWhiteSpace($VersionStr)) { return $false }
  $clean = $VersionStr.Trim()
  if ($clean -match '-') { return $false }
  if ($clean -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $vMaj = [int]$Matches[1]; $vMin = [int]$Matches[2]; $vPat = [int]$Matches[3]
  if ($MinSupported -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $minMaj = [int]$Matches[1]; $minMin = [int]$Matches[2]; $minPat = [int]$Matches[3]
  if ($MaxExclusive -notmatch '(?i)^v?(\\d+)\\.(\\d+)\\.(\\d+)$') { return $false }
  $maxMaj = [int]$Matches[1]; $maxMin = [int]$Matches[2]; $maxPat = [int]$Matches[3]
  $geMin = ($vMaj -gt $minMaj) -or ($vMaj -eq $minMaj -and ($vMin -gt $minMin -or ($vMin -eq $minMin -and $vPat -ge $minPat)))
  $ltMax = ($vMaj -lt $maxMaj) -or ($vMaj -eq $maxMaj -and ($vMin -lt $maxMin -or ($vMin -eq $maxMin -and $vPat -lt $maxPat)))
  return ($geMin -and $ltMax)
}

function Get-MintlayerBinarySemver([string]$ExePath) {
  if (-not $ExePath -or -not (Test-Path $ExePath)) { return "" }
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

function Find-OpenLoopbackPort([int]$PreferredPort, [int[]]$Avoid = @(), [string]$ExistingProcessName = "") {
  if (-not [string]::IsNullOrWhiteSpace($ExistingProcessName)) {
    $existingProcs = Get-Process -Name $ExistingProcessName -ErrorAction SilentlyContinue
    if ($existingProcs) {
      $existingPids = @($existingProcs | ForEach-Object { $_.Id })
      $existingConn = Get-NetTCPConnection -LocalAddress "127.0.0.1" -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $existingPids -contains $_.OwningProcess -and ($Avoid -notcontains $_.LocalPort) } |
        Select-Object -First 1
      if ($existingConn) {
        return [int]$existingConn.LocalPort
      }
    }
  }
  return $PreferredPort
}

$NodePort = Find-OpenLoopbackPort ${config.nodeRpcBind.split(':')[1] || '3030'} @(3000) "node-daemon"
$WalletPort = Find-OpenLoopbackPort ${config.walletRpcBind.split(':')[1] || '3034'} @(3000, $NodePort) "wallet-rpc-daemon"
$NodeRpcUrl = "http://127.0.0.1:$NodePort"
$WalletRpcUrl = "http://127.0.0.1:$WalletPort"

function Get-CookieAuthHeaders([string]$CookiePath) {
  $headers = @{}
  if ($CookiePath -and (Test-Path $CookiePath)) {
    try {
      $raw = (Get-Content -Raw $CookiePath).Trim()
      if ($raw) {
        $headers["Authorization"] = "Basic " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw))
      }
    } catch { }
  }
  return $headers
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

function Test-WithinMaintenanceWindow {
  if (-not (Test-Path $MaintenanceWindowPath)) { return $true }
  try {
    $mw = Get-Content -Raw -Path $MaintenanceWindowPath | ConvertFrom-Json
    if (-not $mw -or ($mw.enabled -ne $true)) { return $true }
    $startHour = [int]$mw.startHour
    $endHour = [int]$mw.endHour
    if ($startHour -eq $endHour) { return $true }
    $h = (Get-Date).Hour
    if ($startHour -lt $endHour) {
      return ($h -ge $startHour -and $h -lt $endHour)
    }
    return ($h -ge $startHour -or $h -lt $endHour)
  } catch {
    return $true
  }
}

function Get-FailedCoreVersions {
  $failed = @()
  if (Test-Path $FailedVersionsPath) {
    try {
      $parsed = Get-Content -Raw -Path $FailedVersionsPath | ConvertFrom-Json
      if ($parsed -and $parsed.versions) {
        $failed = @($parsed.versions | ForEach-Object { [string]$_ })
      }
    } catch { }
  }
  return $failed
}

function Add-FailedCoreVersion([string]$Version) {
  try {
    $existing = @(Get-FailedCoreVersions)
    if ($existing -notcontains $Version) {
      $existing += $Version
    }
    $payload = @{ updatedAt = (Get-Date).ToUniversalTime().ToString("o"); versions = $existing } | ConvertTo-Json -Depth 4
    Set-Content -Path $FailedVersionsPath -Value $payload -Encoding UTF8
  } catch { }
}

function Resolve-InstalledCoreBinaries {
  # 1. Running node-daemon process path
  try {
    $runningNode = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($runningNode -and $runningNode.Path -and (Test-Path $runningNode.Path)) {
      $runVer = Get-MintlayerBinarySemver $runningNode.Path
      if ($runVer) {
        $runBinDir = Join-Path $BinRoot $runVer
        if (-not (Test-Path $runBinDir)) { $runBinDir = Split-Path -Path $runningNode.Path -Parent }
        return @{ Version = $runVer; BinDir = $runBinDir; NodeExe = $runningNode.Path }
      }
    }
  } catch { }

  # 2. active-version.json pointer
  if (Test-Path $ActiveVersionPath) {
    try {
      $meta = Get-Content -Raw -Path $ActiveVersionPath | ConvertFrom-Json
      if ($meta -and $meta.nodeExe -and (Test-Path ([string]$meta.nodeExe))) {
        $mVer = Get-MintlayerBinarySemver ([string]$meta.nodeExe)
        if (-not $mVer) { $mVer = [string]$meta.version }
        if ($mVer) {
          return @{ Version = $mVer; BinDir = $(if ($meta.versionBinDir -and (Test-Path ([string]$meta.versionBinDir))) { [string]$meta.versionBinDir } else { $BinRoot }); NodeExe = [string]$meta.nodeExe }
        }
      }
    } catch { }
  }

  # 3. Direct active binaries in bin\\
  $directNode = Join-Path $BinRoot "node-daemon.exe"
  if (Test-Path $directNode) {
    $dVer = Get-MintlayerBinarySemver $directNode
    if ($dVer) {
      $dBinDir = Join-Path $BinRoot $dVer
      if (-not (Test-Path $dBinDir)) { $dBinDir = $BinRoot }
      return @{ Version = $dVer; BinDir = $dBinDir; NodeExe = $directNode }
    }
  }

  # 4. Highest versioned bin\\v* directory
  $versionDirs = Get-ChildItem -Path $BinRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^v\\d+\\.\\d+\\.\\d+$' }
  $best = $null
  foreach ($dir in $versionDirs) {
    $candNode = Get-ChildItem -Path $dir.FullName -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $candNode) { continue }
    $candVer = Get-MintlayerBinarySemver $candNode.FullName
    if (-not $candVer) { $candVer = $dir.Name }
    if (($null -eq $best) -or ((Compare-CoreSemver $candVer $best.Version) -gt 0)) {
      $best = @{ Version = $candVer; BinDir = $dir.FullName; NodeExe = $candNode.FullName }
    }
  }
  return $best
}

function Sync-ActiveCoreBinaries([string]$Version, [string]$VersionBinDir, [string]$SourceNodeExe, [string]$SourceWalletExe) {
  $activeNode = Join-Path $BinRoot "node-daemon.exe"
  $activeWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
  if ($SourceNodeExe -ine $activeNode) {
    $tmpNode = "$activeNode.tmp"
    Copy-Item -Force -Path $SourceNodeExe -Destination $tmpNode
    Move-Item -Force -Path $tmpNode -Destination $activeNode
  }
  if ($SourceWalletExe -ine $activeWallet) {
    $tmpWallet = "$activeWallet.tmp"
    Copy-Item -Force -Path $SourceWalletExe -Destination $tmpWallet
    Move-Item -Force -Path $tmpWallet -Destination $activeWallet
  }
  try {
    $meta = @{
      version = $Version
      versionBinDir = $VersionBinDir
      nodeExe = $activeNode
      walletExe = $activeWallet
      activatedAt = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Depth 4
    Set-Content -Path $ActiveVersionPath -Value $meta -Encoding UTF8
  } catch { }
  try {
    $fwName = "ML-PoolOps - Mintlayer node-daemon (P2P In)"
    $existingFw = Get-NetFirewallRule -DisplayName $fwName -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($existingFw) {
      $appFilter = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $existingFw -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($appFilter -and ($appFilter.Program -ine $activeNode)) {
        Set-NetFirewallRule -DisplayName $fwName -Program $activeNode -Profile Private,Domain | Out-Null
      }
    }
  } catch { }
}

function Stop-MintlayerDaemonsGracefully {
  $walletProc = Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue
  if ($walletProc) {
    Write-Output "[Updater Shutdown 1/2] Quiescing staking and stopping wallet-rpc-daemon cleanly to flush wallet DB..."
    try {
      $wHeaders = Get-CookieAuthHeaders "$DataDir\\wallet-rpc-cookie"
      Invoke-MintlayerJsonRpc -Uri $WalletRpcUrl -Headers $wHeaders -Body '{"jsonrpc":"2.0","id":99,"method":"staking_stop","params":{"account":0}}' -TimeoutSec 4 | Out-Null
    } catch { }
    foreach ($p in $walletProc) {
      try { & taskkill.exe /PID $p.Id 2>$null | Out-Null } catch { }
    }
    $walletProc | Wait-Process -Timeout 20 -ErrorAction SilentlyContinue
    $stillWallet = Get-Process -Name "wallet-rpc-daemon" -ErrorAction SilentlyContinue
    if ($stillWallet) {
      Write-Warning "[Updater Shutdown 1/2] wallet-rpc-daemon did not exit within 20s; escalating to Stop-Process -Force."
      $stillWallet | Stop-Process -Force -ErrorAction SilentlyContinue
    }
  }
  $nodeProc = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue
  if ($nodeProc) {
    Write-Output "[Updater Shutdown 2/2] Stopping node-daemon cleanly to flush chainstate..."
    $nCookie = if (Test-Path "$DataDir\\node-rpc-cookie") { "$DataDir\\node-rpc-cookie" } else { "$DataDir\\.cookie" }
    $nHeaders = Get-CookieAuthHeaders $nCookie
    $inIbd = Test-NodeIsInInitialBlockDownload -RpcUrl $NodeRpcUrl -Headers $nHeaders
    try {
      Invoke-MintlayerJsonRpc -Uri $NodeRpcUrl -Headers $nHeaders -Body '{"jsonrpc":"2.0","id":100,"method":"node_shutdown","params":[]}' -TimeoutSec 4 | Out-Null
    } catch { }
    foreach ($p in $nodeProc) {
      try { & taskkill.exe /PID $p.Id 2>$null | Out-Null } catch { }
    }
    $nodeWaitSec = if ($inIbd -eq $true) { 180 } else { 30 }
    if ($inIbd -eq $true) {
      Write-Warning "[Updater Shutdown 2/2] node-daemon Initial Block Download (IBD) is active - waiting up to 180s for clean LMDB flush and refusing force-kill to prevent chainstate corruption."
    }
    $nodeProc | Wait-Process -Timeout $nodeWaitSec -ErrorAction SilentlyContinue
    $stillNode = Get-Process -Name "node-daemon" -ErrorAction SilentlyContinue
    if ($stillNode) {
      if ($inIbd -eq $true) {
        Write-Warning "[Updater Shutdown 2/2] node-daemon is still flushing LMDB during IBD after 180s - REFUSING Stop-Process -Force to prevent chainstate database corruption!"
        throw "Aborted binary swap because node-daemon is still flushing LMDB during Initial Block Download."
      } else {
        Write-Warning "[Updater Shutdown 2/2] node-daemon did not exit within 30s (IBD inactive); escalating to Stop-Process -Force."
        $stillNode | Stop-Process -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

function Invoke-SafeMintlayerCoreUpdate {
  param([string]$RequestedCurrentVersion = "")

  $installed = Resolve-InstalledCoreBinaries
  $activeCurrentVer = ""
  $prevBinDir = ""
  if (-not [string]::IsNullOrWhiteSpace($RequestedCurrentVersion)) {
    $activeCurrentVer = $RequestedCurrentVersion.Trim()
    if ($activeCurrentVer -notmatch '^v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$') {
      throw "Invalid -CurrentVersion semver format: $activeCurrentVer"
    }
    $prevBinDir = Join-Path $BinRoot $activeCurrentVer
  } elseif ($null -ne $installed) {
    $activeCurrentVer = [string]$installed.Version
    $prevBinDir = [string]$installed.BinDir
    Write-Output "[Updater] Auto-detected installed Mintlayer Core $activeCurrentVer ($prevBinDir)."
  } else {
    Write-Warning "[Updater] No installed Mintlayer Core binaries detected in $BinRoot. Run ml-poolops-watchdog.ps1 first to perform initial verified bootstrap."
    return
  }

  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/mintlayer/mintlayer-core/releases/latest" -Headers @{ "User-Agent" = "ML-PoolOps-Updater" } -TimeoutSec 10
  $nextVer = ([string]$release.tag_name).Trim()
  if ($nextVer -notmatch '^v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$') { throw "Invalid release version format: $nextVer" }
  if ((Compare-CoreSemver $nextVer $activeCurrentVer) -le 0) {
    Write-Output "Mintlayer Core $activeCurrentVer is up to date (latest official release: $nextVer)."
    return
  }

  $failedVersions = Get-FailedCoreVersions
  if ($failedVersions -contains $nextVer) {
    Write-Warning "Skipping Mintlayer Core $nextVer because a prior swap failed health checks and rolled back. Inspect logs or delete $FailedVersionsPath to retry manually."
    return
  }

  # 0a. Compatibility Range Gate BEFORE downloading (blocks unsupported minor/major/prerelease Core releases)
  if (-not (Test-CoreVersionSupportedRange $nextVer)) {
    Write-Warning "Action Needed - Mintlayer Core $nextVer is outside ML-PoolOps's tested compatibility range (${supportedRangeLabel}). Automatic download/swap is BLOCKED. Check $PoolOpsReleasesUrl for a compatible ML-PoolOps release BEFORE upgrading Mintlayer Core."
    return
  }

  # 0b. Detect hard-fork / mandatory consensus flags BEFORE downloading or swapping
  $notes = "$($release.name)\`n$($release.body)"
  $crossesV150 = (-not (Test-CoreVersionAtLeast150 $activeCurrentVer)) -and (Test-CoreVersionAtLeast150 $nextVer)
  if ($crossesV150 -or ($notes -match "(?i)hard[\\s-]?fork|mandatory|consensus[\\s-]?(change|upgrade|breaking)|manual[\\s-]?migration|806,?500")) {
    Write-Warning "Action Needed - Hard Fork / Consensus Upgrade Notice ($nextVer). Automatic swap is paused pending operator review and compatibility check at $PoolOpsReleasesUrl."
    return
  }

  if (-not $AutoInstallEnabled) {
    Write-Output "Auto-Install OFF - compatible Mintlayer Core patch $nextVer is available on GitHub Releases (no binaries downloaded or swapped)."
    return
  }

  # 0c. Maintenance Window Gate (honors %LOCALAPPDATA%\\ML-PoolOps\\user-data\\maintenance-window.json)
  if (-not (Test-WithinMaintenanceWindow)) {
    Write-Output "Deferring Mintlayer Core patch update ($activeCurrentVer -> $nextVer) until the configured local Maintenance Window opens."
    return
  }

  # 0d. IBD Safety Gate: never interrupt an active Initial Block Download (Core v1.5.0 defaults to reckless LMDB mode in IBD)
  $nCookiePre = if (Test-Path "$DataDir\\node-rpc-cookie") { "$DataDir\\node-rpc-cookie" } else { "$DataDir\\.cookie" }
  $nHeadersPre = Get-CookieAuthHeaders $nCookiePre
  if ((Test-NodeIsInInitialBlockDownload -RpcUrl $NodeRpcUrl -Headers $nHeadersPre) -eq $true) {
    Write-Warning "Deferring Mintlayer Core update ($activeCurrentVer -> $nextVer) while Initial Block Download (IBD) is active to prevent LMDB chainstate corruption."
    return
  }

  # 1. Stage download into updates\\staging\\<version> and verify SHA-256 BEFORE extracting
  $stageDir = Join-Path $StagingRoot $nextVer
  New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
  $zipAsset = $release.assets | Where-Object { $_.name -match "^Mintlayer_Node_win_.*\\.zip$" } | Select-Object -First 1
  if (-not $zipAsset) {
    $zipAsset = $release.assets | Where-Object { $_.name -match "win.*\\.zip$" -and $_.name -notmatch "node[-_]?gui" } | Select-Object -First 1
  }
  $sumAsset = $release.assets | Where-Object { $_.name -match "SHA256|checksum" } | Select-Object -First 1
  if (-not $zipAsset) {
    Remove-Item -Force -Recurse $stageDir -ErrorAction SilentlyContinue
    throw "Official Windows release archive (.zip) missing from GitHub release."
  }
  try {
    Assert-AllowedGitHubReleaseUrl ([string]$zipAsset.browser_download_url)
    if ($sumAsset) {
      Assert-AllowedGitHubReleaseUrl ([string]$sumAsset.browser_download_url)
    }
  } catch {
    Remove-Item -Force -Recurse $stageDir -ErrorAction SilentlyContinue
    throw
  }
  $zipName = [System.IO.Path]::GetFileName([string]$zipAsset.name)
  if (-not $zipName) {
    Remove-Item -Force -Recurse $stageDir -ErrorAction SilentlyContinue
    throw "Invalid release asset filename returned by GitHub API."
  }
  $zipPath = Join-Path $stageDir $zipName
  Invoke-WebRequest -Uri $zipAsset.browser_download_url -OutFile $zipPath -UseBasicParsing -TimeoutSec 60

  $expectedHash = ""
  if ($sumAsset) {
    $sumName = [System.IO.Path]::GetFileName([string]$sumAsset.name)
    if ($sumName) {
      $sumPath = Join-Path $stageDir $sumName
      Invoke-WebRequest -Uri $sumAsset.browser_download_url -OutFile $sumPath -UseBasicParsing -TimeoutSec 60
      $expectedHash = Resolve-ExpectedSha256 -ChecksumPath $sumPath -TargetFileName $zipName
    }
  }
  if (-not $expectedHash) {
    # Mintlayer Core v1.5.0+ publishes SHA-256 checksums directly in the GitHub release body
    $expectedHash = Resolve-ExpectedSha256FromText -Text ([string]$release.body) -TargetFileName $zipName
  }
  $actualHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.Trim().ToLower()
  if (($expectedHash -notmatch '^[a-f0-9]{64}$') -or ($actualHash -notmatch '^[a-f0-9]{64}$') -or ($actualHash -ne $expectedHash)) {
    Remove-Item -Force -Recurse $stageDir -ErrorAction SilentlyContinue
    throw "SHA-256 mismatch on staged $nextVer archive. Deleted staged download; active daemons untouched."
  }

  # 2. Extract into new versioned folder (after Zip-Slip verification) while keeping previous version folder intact for instant rollback
  $nextBinDir = Join-Path $BinRoot $nextVer
  try {
    Assert-SafeZipArchive -ZipPath $zipPath -DestDir $nextBinDir
  } catch {
    Remove-Item -Force -Recurse $stageDir -ErrorAction SilentlyContinue
    throw
  }
  Expand-Archive -Path $zipPath -DestinationPath $nextBinDir -Force
  Remove-Item -Force -Recurse $stageDir -ErrorAction SilentlyContinue

  # Coupled Upgrade Verification: confirm BOTH node-daemon.exe AND wallet-rpc-daemon.exe exist, match EXACTLY, and stay within tested range BEFORE stopping active daemons
  $extractedNode = Get-ChildItem -Path $nextBinDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  $extractedWallet = Get-ChildItem -Path $nextBinDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $extractedNode -or -not $extractedWallet) {
    Remove-Item -Force -Recurse $nextBinDir -ErrorAction SilentlyContinue
    throw "Extracted $nextVer archive is missing node-daemon.exe or wallet-rpc-daemon.exe - aborted before stopping active daemons."
  }
  $nextNodeVer = Get-MintlayerBinarySemver $extractedNode.FullName
  $nextWalletVer = Get-MintlayerBinarySemver $extractedWallet.FullName
  if ($nextNodeVer -and $nextWalletVer -and ($nextNodeVer -ne $nextWalletVer)) {
    Remove-Item -Force -Recurse $nextBinDir -ErrorAction SilentlyContinue
    throw "Extracted $nextVer binaries have mismatched versions ($nextNodeVer vs $nextWalletVer) - aborted before stopping active daemons."
  }
  if ($nextNodeVer -and (-not (Test-CoreVersionSupportedRange $nextNodeVer))) {
    Remove-Item -Force -Recurse $nextBinDir -ErrorAction SilentlyContinue
    throw "Extracted binary reported unsupported Core version $nextNodeVer (outside ${supportedRangeLabel}) - aborted."
  }

  # 3. Acquire swap.lock so resident ml-poolops-watchdog.ps1 does not race during shutdown/swap
  Set-Content -Path $SwapLockPath -Value "$PID" -Encoding UTF8
  $hadResidentWatchdog = $false
  try {
    if (Test-Path $WatchdogPidPath) {
      try {
        $wdPid = [int]((Get-Content -Raw -Path $WatchdogPidPath).Trim())
        if ($wdPid -gt 0 -and $wdPid -ne $PID) {
          $wdProc = Get-Process -Id $wdPid -ErrorAction SilentlyContinue
          if ($wdProc -and ($wdProc.ProcessName -match '^(powershell|pwsh)$')) {
            $wdCim = Get-CimInstance Win32_Process -Filter "ProcessId = $wdPid" -ErrorAction SilentlyContinue
            if (-not $wdCim) {
              $wdCim = Get-WmiObject Win32_Process -Filter "ProcessId = $wdPid" -ErrorAction SilentlyContinue
            }
            if ($wdCim -and ([string]$wdCim.CommandLine -like '*ml-poolops-watchdog.ps1*')) {
              $hadResidentWatchdog = $true
              Stop-Process -Id $wdPid -Force -ErrorAction SilentlyContinue
            }
          }
        }
      } catch { }
    }

    # 4. Graceful stop (wallet-rpc-daemon FIRST, then node-daemon), back up flat bin\\*.exe if needed, activate bin\\*.exe, relaunch & verify health
    Stop-MintlayerDaemonsGracefully
    if ($prevBinDir -and ($prevBinDir.TrimEnd('\\') -ieq $BinRoot.TrimEnd('\\'))) {
      $backupPrevDir = Join-Path $BinRoot $activeCurrentVer
      New-Item -ItemType Directory -Force -Path $backupPrevDir | Out-Null
      $flatNode = Join-Path $BinRoot "node-daemon.exe"
      $flatWallet = Join-Path $BinRoot "wallet-rpc-daemon.exe"
      if (Test-Path $flatNode) { Copy-Item -Force -Path $flatNode -Destination (Join-Path $backupPrevDir "node-daemon.exe") }
      if (Test-Path $flatWallet) { Copy-Item -Force -Path $flatWallet -Destination (Join-Path $backupPrevDir "wallet-rpc-daemon.exe") }
      $prevBinDir = $backupPrevDir
    }
    Sync-ActiveCoreBinaries -Version $nextVer -VersionBinDir $nextBinDir -SourceNodeExe $extractedNode.FullName -SourceWalletExe $extractedWallet.FullName

    $healthy = $false
    try {
      & "$ManagedRoot\\ml-poolops-watchdog.ps1" -BinDir $nextBinDir -TimeoutSec $HealthTimeoutSec
      $healthy = $true
    } catch {
      $healthy = $false
    }

    # 5. Auto-Rollback on Failure safety lock
    if (-not $healthy -and $AutoRollbackOnFailure -and $prevBinDir -and (Test-Path $prevBinDir)) {
      Write-Warning "Health/sync check failed within $HealthTimeoutSec s - rolling back to verified $activeCurrentVer ($prevBinDir)!"
      Add-FailedCoreVersion -Version $nextVer
      Stop-MintlayerDaemonsGracefully
      $prevNode = Get-ChildItem -Path $prevBinDir -Recurse -Filter "node-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
      $prevWallet = Get-ChildItem -Path $prevBinDir -Recurse -Filter "wallet-rpc-daemon.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($prevNode -and $prevWallet) {
        Sync-ActiveCoreBinaries -Version $activeCurrentVer -VersionBinDir $prevBinDir -SourceNodeExe $prevNode.FullName -SourceWalletExe $prevWallet.FullName
      }
      & "$ManagedRoot\\ml-poolops-watchdog.ps1" -BinDir $prevBinDir
    }
  } finally {
    Remove-Item -Force $SwapLockPath -ErrorAction SilentlyContinue
    if ($hadResidentWatchdog -and (Test-Path "$ManagedRoot\\ml-poolops-watchdog.ps1")) {
      try {
        Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", "$ManagedRoot\\ml-poolops-watchdog.ps1") -WindowStyle Hidden
      } catch { }
    }
  }
}

Invoke-SafeMintlayerCoreUpdate -RequestedCurrentVersion $CurrentVersion
`;

  const taskSchedulerXml = `<?xml version="1.0" encoding="UTF-8"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>ML-PoolOps Auto-Resume Watchdog on Windows 11 Sign-In (Offline-Safe Local Binaries)</Description>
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
      <Arguments>-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%LOCALAPPDATA%\\ML-PoolOps\\ml-poolops-watchdog.ps1"</Arguments>
    </Exec>
  </Actions>
</Task>`;

  const vpnLoopbackGuard = JSON.stringify(
    {
      product: 'ML-PoolOps — Vendor-Neutral VPN & Windows 11 Loopback Guard (Any VPN)',
      vpnDropGuardEnabled,
      compatibleVpnClients: [
        'ExpressVPN',
        'NordVPN',
        'Proton VPN',
        'Surfshark',
        'Mullvad',
        'WireGuard',
        'OpenVPN',
        'Any Windows 11 VPN or Direct Connection',
      ],
      rpcBindingPolicy: {
        nodeDaemonRpc: config.nodeRpcBind,
        walletRpcDaemon: config.walletRpcBind,
        localHudServer: '127.0.0.1:3000',
        vendorAdapterDependency: 'none (strict OS loopback 127.0.0.1 only)',
        whyLoopback:
          'Binding strictly to 127.0.0.1 ensures any Windows 11 VPN kill switch (ExpressVPN Network Lock, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, etc.) never severs local HUD <-> wallet-rpc-daemon <-> node-daemon IPC.',
      },
      vpnRecommendedSettings: {
        launchOnWindowsStartup: true,
        connectOnLaunch: true,
        serverSelection: 'Pinned single nearby city (avoid automatic server hopping)',
        splitTunnelingRule:
          'If your VPN uses Split Tunneling, keep node-daemon.exe and wallet-rpc-daemon.exe in the exact same group (both inside VPN or both outside VPN).',
      },
      indexerRetryBackoff: {
        initialDelayMs: 2000,
        maxDelayMs: 60000,
        jitter: true,
        reason: 'Prevents rate-limit errors when sharing a public VPN exit IP.',
      },
    },
    null,
    2
  );

  return [
    {
      id: 'ps-watchdog',
      filename: 'ml-poolops-watchdog.ps1',
      title: 'Windows 11 Watchdog & Sleep Guard Script',
      description:
        'Offline-safe local-first PowerShell launcher using SetThreadExecutionState, tested-range bootstrap gating, 127.0.0.1 loopback binding, and IBD-safe crash recovery.',
      content: psWatchdog,
    },
    {
      id: 'ps-autoupdater',
      filename: 'ml-poolops-autoupdater.ps1',
      title: 'Mintlayer Core Patch Updater & Rollback Script (Compatible Range Only)',
      description:
        `Optional single-run Windows PowerShell script that auto-detects your installed Mintlayer Core version, SHA-256 verifies compatible ${supportedRangeLabel} patch updates during maintenance windows, blocks minor/major/hard-fork releases, and auto-rolls back on health failure.`,
      content: psAutoUpdater,
    },
    {
      id: 'task-xml',
      filename: 'ml-poolops-task.xml',
      title: 'Windows Task Scheduler Auto-Resume Definition',
      description:
        'UTF-8 LogonTrigger task that resumes shared Mintlayer node-daemon & staking pools 25 seconds after Windows 11 sign-in using verified local binaries.',
      content: taskSchedulerXml,
    },
    {
      id: 'vpn-config',
      filename: 'vpn-loopback-guard.json',
      title: 'VPN Kill-Switch Safe Loopback Config (Any VPN)',
      description:
        'Vendor-neutral 127.0.0.1 IPC binding and exponential indexer backoff policy compatible with any Windows 11 VPN client or split-tunnel setup.',
      content: vpnLoopbackGuard,
    },
    {
      id: 'electron-win-installer',
      filename: 'electron-builder.yml',
      title: 'Windows 11 NSIS Installer & Start Menu Build Config',
      description:
        'Electron desktop packaging config for ML-PoolOps (x64 NSIS installer, Start menu shortcut under Mintlayer, custom build/icon.ico, system tray, and local 127.0.0.1 daemon bridge). Build via: npm run dist:win',
      content: `appId: org.mintlayer.poolops
productName: ML-PoolOps
copyright: Copyright © 2026 ML-PoolOps

directories:
  buildResources: build
  output: release

asar: true
asarUnpack:
  - "dist-server/**/*"

files:
  - "dist/**/*"
  - "dist-server/**/*"
  - "dist-electron/**/*"
  - "build/icon.ico"
  - "build/icon.png"
  - "build/tray-icon.png"
  - "package.json"
  - "!node_modules/electron/**/*"
  - "!node_modules/electron-builder/**/*"
  - "!node_modules/sharp/**/*"
  - "!**/*.mlvault"
  - "!**/.env"
  - "!**/.env.*"
  - "!**/.env*"
  - "!**/user-data/**"
  - "!**/*.dat"
  - "!**/*.db"
  - "!**/*.sqlite"
  - "!**/*.sqlite3"
  - "!**/*.sqlite*"
  - "!**/*-rpc-cookie"
  - "!**/companion-interop.json"
  - "!**/companion-tls.json"
  - "!**/*.key"
  - "!**/*.pem"
  - "!**/*.crt"
  - "!**/*.p12"
  - "!**/*.jks"
  - "!**/RECOVERY_INSTRUCTIONS.txt"

extraMetadata:
  main: dist-electron/main.cjs

win:
  icon: build/icon.ico
  target:
    - target: nsis
      arch:
        - x64
  artifactName: "\${productName}-Setup-\${version}-\${arch}.\${ext}"
  requestedExecutionLevel: asInvoker
  verifyUpdateCodeSignature: true

nsis:
  oneClick: false
  perMachine: false
  allowElevation: true
  allowToChangeInstallationDirectory: true
  createDesktopShortcut: true
  createStartMenuShortcut: true
  shortcutName: ML-PoolOps
  menuCategory: Mintlayer
  installerIcon: build/icon.ico
  uninstallerIcon: build/icon.ico
  installerHeaderIcon: build/icon.ico
  runAfterFinish: true
  deleteAppDataOnUninstall: false
  # Registers scoped Windows Firewall allow rules for node-daemon.exe (TCP 3031) & Companion HTTPS (TCP 3001)
  include: build/installer.nsh

portable:
  artifactName: "\${productName}-Portable-\${version}-\${arch}.\${ext}"

# Personal user-data always stays isolated in %LOCALAPPDATA%\\ML-PoolOps\\user-data\\
# Build on Windows 11: npm install && npm run dist:win`,
    },
  ];
}
