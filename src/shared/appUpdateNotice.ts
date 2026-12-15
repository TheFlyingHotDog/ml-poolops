import type { AppReleaseStatus } from './types.ts';

export const APP_UPDATE_GITHUB_REPO_SLUG = 'TheFlyingHotDog/ml-poolops';
export const APP_UPDATE_RELEASES_FALLBACK_URL =
  'https://github.com/TheFlyingHotDog/ml-poolops/releases';
export const APP_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

const STRICT_STABLE_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i;
const INSTALLED_SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;
const SAFE_ASSET_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
const SAFE_RELEASE_TAG_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STRICT_SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const STRICT_VERIFY_HASH_CMD_RE =
  /^Get-FileHash \.\\([A-Za-z0-9][A-Za-z0-9._-]{2,127}) -Algorithm SHA256$/;
const MAX_SEMVER_COMPONENT = 999_999;

export function normalizeAppVersionTag(raw: string | null | undefined): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('v') || trimmed.startsWith('V')) {
    return `v${trimmed.slice(1)}`;
  }
  return `v${trimmed}`;
}

/**
 * Parses ONLY strict stable semver tags (`v?X.Y.Z`, with no pre-release `-...` or `+...` suffix).
 */
export function parseStrictStableAppSemver(
  raw: string | null | undefined
): [number, number, number] | null {
  const clean = String(raw || '').trim();
  if (!clean || clean.includes('-') || clean.includes('+')) return null;
  const match = STRICT_STABLE_SEMVER_RE.exec(clean);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    major < 0 ||
    minor < 0 ||
    patch < 0 ||
    major > MAX_SEMVER_COMPONENT ||
    minor > MAX_SEMVER_COMPONENT ||
    patch > MAX_SEMVER_COMPONENT
  ) {
    return null;
  }
  return [major, minor, patch];
}

export function parseInstalledAppSemver(
  raw: string | null | undefined
): { triple: [number, number, number]; hasPrerelease: boolean } | null {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  const match = INSTALLED_SEMVER_RE.exec(clean);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    major < 0 ||
    minor < 0 ||
    patch < 0 ||
    major > MAX_SEMVER_COMPONENT ||
    minor > MAX_SEMVER_COMPONENT ||
    patch > MAX_SEMVER_COMPONENT
  ) {
    return null;
  }
  return {
    triple: [major, minor, patch],
    hasPrerelease: Boolean(match[4]),
  };
}

/**
 * Returns true iff `remoteTag` is a valid STRICT stable semver (`v?X.Y.Z`, no pre-release suffix)
 * strictly newer than `installedVersion`.
 */
export function isRemoteAppVersionNewer(
  remoteTag: string | null | undefined,
  installedVersion: string | null | undefined
): boolean {
  const remote = parseStrictStableAppSemver(remoteTag);
  const installed = parseInstalledAppSemver(installedVersion);
  if (!remote || !installed) return false;
  if (remote[0] !== installed.triple[0]) return remote[0] > installed.triple[0];
  if (remote[1] !== installed.triple[1]) return remote[1] > installed.triple[1];
  if (remote[2] !== installed.triple[2]) return remote[2] > installed.triple[2];
  return installed.hasPrerelease;
}

function hasSuspiciousUrlTokens(rawBeforeQuery: string): boolean {
  return (
    !rawBeforeQuery ||
    /[\s\u0000-\u001F\u007F\\]/.test(rawBeforeQuery) ||
    rawBeforeQuery.includes('..') ||
    /%2e|%5c|%25/i.test(rawBeforeQuery)
  );
}

function matchesExpectedReleaseTag(
  tagSegment: string,
  expectedTag: string | null | undefined
): boolean {
  const cleanExpected = typeof expectedTag === 'string' ? expectedTag.trim() : '';
  if (!cleanExpected) return true;
  if (tagSegment.toLowerCase() === cleanExpected.toLowerCase()) return true;
  const parsedExpected = parseStrictStableAppSemver(cleanExpected);
  const parsedSegment = parseStrictStableAppSemver(tagSegment);
  if (
    parsedExpected &&
    parsedSegment &&
    parsedExpected[0] === parsedSegment[0] &&
    parsedExpected[1] === parsedSegment[1] &&
    parsedExpected[2] === parsedSegment[2]
  ) {
    return true;
  }
  return false;
}

/**
 * Strictly constrains ML-PoolOps release page URLs to:
 *  - `https://github.com/TheFlyingHotDog/ml-poolops/releases`
 *  - `https://github.com/TheFlyingHotDog/ml-poolops/releases/latest`
 *  - `https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/<safe-tag>`
 * When `expectedTag` is supplied, pins `<safe-tag>` to that release tag.
 * Never permits `/releases/download/...` executable links, non-443 ports, credentials, or traversal.
 */
export function sanitizeAppReleaseUrl(
  rawUrl: string | null | undefined,
  expectedTag?: string | null
): string {
  const candidate = String(rawUrl || '').trim();
  if (!candidate || /[\s\u0000-\u001F\u007F\\]/.test(candidate) || hasSuspiciousUrlTokens(candidate)) {
    return APP_UPDATE_RELEASES_FALLBACK_URL;
  }
  let decodedCandidate: string;
  try {
    decodedCandidate = decodeURIComponent(candidate);
  } catch {
    return APP_UPDATE_RELEASES_FALLBACK_URL;
  }
  if (decodedCandidate.includes('..') || decodedCandidate.includes('\\')) {
    return APP_UPDATE_RELEASES_FALLBACK_URL;
  }
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return APP_UPDATE_RELEASES_FALLBACK_URL;
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') {
      return APP_UPDATE_RELEASES_FALLBACK_URL;
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return APP_UPDATE_RELEASES_FALLBACK_URL;
    }
    if (parsed.pathname.includes('..') || decodedPath.includes('..')) {
      return APP_UPDATE_RELEASES_FALLBACK_URL;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const expectedPrefix = `/${APP_UPDATE_GITHUB_REPO_SLUG.toLowerCase()}/releases`;
    const lowerPath = cleanPath.toLowerCase();
    if (lowerPath === expectedPrefix) {
      return APP_UPDATE_RELEASES_FALLBACK_URL;
    }
    if (lowerPath === `${expectedPrefix}/latest`) {
      return `https://github.com${cleanPath}`;
    }
    const tagPrefix = `${expectedPrefix}/tag/`;
    if (lowerPath.startsWith(tagPrefix)) {
      const tagSegment = cleanPath.slice(tagPrefix.length);
      if (
        SAFE_RELEASE_TAG_SEGMENT_RE.test(tagSegment) &&
        !tagSegment.includes('..') &&
        !tagSegment.includes('/') &&
        matchesExpectedReleaseTag(tagSegment, expectedTag)
      ) {
        return `https://github.com${cleanPath}`;
      }
    }
  } catch {
    // Reject malformed URL cleanly
  }
  return APP_UPDATE_RELEASES_FALLBACK_URL;
}

export function isAllowedChecksumAssetFilename(raw: string | null | undefined): boolean {
  const baseName = sanitizeReleaseAssetBasename(raw);
  if (!baseName) return false;
  return (
    /^SHA256SUMS(?:\.txt)?$/i.test(baseName) ||
    (/sha256|checksum/i.test(baseName) && /\.txt$/i.test(baseName))
  );
}

/**
 * Strictly constrains checksum text asset links to `https://github.com/TheFlyingHotDog/ml-poolops/releases/download/<tag>/<file>`
 * pointing to a `SHA256SUMS(.txt)` or `*sha256*.txt` / `*checksum*.txt` file (never an executable).
 * When `expectedTag` is supplied, pins `<tag>` to that release tag.
 */
export function sanitizeAppChecksumAssetUrl(
  rawUrl: string | null | undefined,
  expectedTag?: string | null
): string | null {
  const candidate = String(rawUrl || '').trim();
  if (!candidate || /[\s\u0000-\u001F\u007F\\]/.test(candidate) || hasSuspiciousUrlTokens(candidate)) {
    return null;
  }
  let decodedCandidate: string;
  try {
    decodedCandidate = decodeURIComponent(candidate);
  } catch {
    return null;
  }
  if (decodedCandidate.includes('..') || decodedCandidate.includes('\\')) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port !== '' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return null;
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') {
      return null;
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    if (parsed.pathname.includes('..') || decodedPath.includes('..')) {
      return null;
    }
    const lowerPath = parsed.pathname.toLowerCase();
    const expectedDownloadPrefix = `/${APP_UPDATE_GITHUB_REPO_SLUG.toLowerCase()}/releases/download/`;
    if (!lowerPath.startsWith(expectedDownloadPrefix)) {
      return null;
    }
    const remainder = parsed.pathname.slice(expectedDownloadPrefix.length);
    const segments = remainder.split('/');
    if (segments.length !== 2) {
      return null;
    }
    const [tagSegment, baseName] = segments;
    if (
      !SAFE_RELEASE_TAG_SEGMENT_RE.test(tagSegment) ||
      tagSegment.includes('..') ||
      !matchesExpectedReleaseTag(tagSegment, expectedTag) ||
      !isAllowedChecksumAssetFilename(baseName)
    ) {
      return null;
    }
    return `https://github.com${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function sanitizeReleaseAssetBasename(raw: string | null | undefined): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\\/]/.test(trimmed) || trimmed.includes('..')) return null;
  return SAFE_ASSET_BASENAME_RE.test(trimmed) ? trimmed : null;
}

export function sanitizeAppExpectedSha256(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return STRICT_SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function sanitizeAppVerifyHashCommand(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = STRICT_VERIFY_HASH_CMD_RE.exec(trimmed);
  if (!match) return null;
  const assetName = match[1];
  if (!sanitizeReleaseAssetBasename(assetName)) return null;
  return `Get-FileHash .\\${assetName} -Algorithm SHA256`;
}

export function extractAppReleaseSummary(
  body: string | null | undefined,
  releaseName: string | null | undefined,
  tag: string
): string {
  const stripCtrl = (s: string) => s.replace(/[\u0000-\u001F\u007F]/g, ' ');
  const fromBody = String(body || '')
    .split(/\r?\n/)
    .map((rawLine) => {
      const cleanedRaw = stripCtrl(rawLine).trim();
      // Skip Markdown section headings (e.g. "## What's Changed") and badge/image lines (including bulleted/quoted badges)
      if (/^#{1,6}\s/.test(cleanedRaw)) return '';
      if (/^!?\[!\[/.test(cleanedRaw) || /^!\[/.test(cleanedRaw)) return '';
      const strippedLead = cleanedRaw.replace(/^[*•\->`\s]+/, '').trim();
      if (/^!?\[!\[/.test(strippedLead) || /^!\[/.test(strippedLead)) return '';
      return strippedLead
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/\*\*|__|`+/g, '')
        .trim();
    })
    .find((line) => {
      if (line.length < 12) return false;
      if (/^https?:\/\//i.test(line)) return false;
      if (line.startsWith('|') || line.startsWith('<!--')) return false;
      if (/^[-_=]{3,}$/.test(line)) return false;
      if (/^[a-f0-9]{64}\b/i.test(line)) return false;
      if (/^sha256\s*\(/i.test(line)) return false;
      if (/^get-filehash\b/i.test(line)) return false;
      return true;
    });

  const cleanName = stripCtrl(String(releaseName || '')).replace(/\s+/g, ' ').trim();
  const normalizedTag = normalizeAppVersionTag(tag);
  const strippedTag = normalizedTag.replace(/^v/i, '');
  const fallbackName =
    cleanName &&
    cleanName.toLowerCase() !== normalizedTag.toLowerCase() &&
    cleanName.toLowerCase() !== strippedTag.toLowerCase()
      ? cleanName
      : '';

  const chosen = fromBody || fallbackName || '';
  return chosen.replace(/\s+/g, ' ').trim().slice(0, 180);
}

/**
 * Returns true iff an undismissed newer stable ML-PoolOps release is available and should be
 * displayed in the in-app update notification banner.
 */
export function shouldShowAppUpdateBanner(
  appUpdater: AppReleaseStatus | null | undefined
): boolean {
  if (!appUpdater || appUpdater.updateAvailable !== true) return false;
  if (!isRemoteAppVersionNewer(appUpdater.latestVersion, appUpdater.installedVersion)) {
    return false;
  }
  const latestNorm = normalizeAppVersionTag(appUpdater.latestVersion).toLowerCase();
  const dismissedNorm = normalizeAppVersionTag(appUpdater.dismissedVersion).toLowerCase();
  if (dismissedNorm && dismissedNorm === latestNorm) {
    return false;
  }
  return true;
}
