import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppUpdateNoticeBanner } from '../src/components/AppUpdateNoticeBanner.tsx';
import { ConfigUpdateEngine } from '../src/server/configUpdateEngine.ts';
import {
  APP_GITHUB_LATEST_API_URL,
  APP_GITHUB_RELEASES_URL,
  buildPowerShellGetFileHashCommand,
  isAllowedGitHubAssetDownloadUrl,
  parseExpectedSha256FromReleaseText,
  parseExpectedSha256MatchesFromReleaseText,
  resolveExpectedAssetSha256,
  sanitizeAllowedGitHubReleaseUrl,
} from '../src/server/mintlayerRpc.ts';
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  APP_UPDATE_RELEASES_FALLBACK_URL,
  extractAppReleaseSummary,
  isAllowedChecksumAssetFilename,
  isRemoteAppVersionNewer,
  normalizeAppVersionTag,
  parseStrictStableAppSemver,
  sanitizeAppChecksumAssetUrl,
  sanitizeAppExpectedSha256,
  sanitizeAppReleaseUrl,
  sanitizeAppVerifyHashCommand,
  sanitizeReleaseAssetBasename,
  shouldShowAppUpdateBanner,
} from '../src/shared/appUpdateNotice.ts';
import type { AppReleaseStatus, AuditLogEntry } from '../src/shared/types.ts';

async function getFreeLoopbackPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  if (!port) throw new Error('Unable to allocate a free loopback port on 127.0.0.1');
  return port;
}

async function waitForServerReady(port: number, token: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: {
          'X-PoolOps-Desktop-Token': token,
          'X-PoolOps-HUD': '1',
        },
      });
      if (res.status === 200) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Embedded server on 127.0.0.1:${port} did not become ready within ${timeoutMs}ms`);
}

function makeFakeAppStatus(overrides: Partial<AppReleaseStatus> = {}): AppReleaseStatus {
  return {
    installedVersion: 'v1.6.1',
    latestVersion: 'v1.6.2',
    updateAvailable: true,
    dismissedVersion: null,
    status: 'update_available',
    releaseName: 'ML-PoolOps v1.6.2',
    releaseUrl: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
    releasePublishedAt: '2026-12-16T00:00:00Z',
    releaseSummary: 'Adds lightweight read-only update notifications and stability fixes.',
    installerAssetName: 'ML-PoolOps-Setup-1.6.2-x64.exe',
    checksumAssetName: 'SHA256SUMS.txt',
    checksumAssetUrl:
      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
    expectedInstallerSha256: 'a'.repeat(64),
    checksumSource: 'sha256sums_and_digest',
    checksumMismatchDetected: false,
    verifyHashCommand: 'Get-FileHash .\\ML-PoolOps-Setup-1.6.2-x64.exe -Algorithm SHA256',
    lastCheckedAt: '2026-12-16T00:05:00Z',
    nextScheduledCheckAt: '2026-12-16T06:05:00Z',
    source: 'github_live',
    ...overrides,
  };
}

async function runAppUpdateNoticeSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-app-update-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevAppVer = process.env.ML_POOLOPS_APP_VERSION;
  const prevOfflineTestMode = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
  ) as { version?: string };
  const expectedInstalledTag = normalizeAppVersionTag(pkgJson.version || '1.6.1');

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'default-user-data');
    process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';

    // -------------------------------------------------------------------------
    // SUITE 1: Pure Semver Comparison, URL Sanitization & Banner Gating
    // -------------------------------------------------------------------------
    {
      assert.equal(normalizeAppVersionTag('1.6.2'), 'v1.6.2');
      assert.equal(normalizeAppVersionTag('V1.6.2'), 'v1.6.2');
      assert.equal(normalizeAppVersionTag('  v1.6.2  '), 'v1.6.2');
      assert.equal(normalizeAppVersionTag(''), '');

      // Strict stable semver comparisons
      assert.equal(isRemoteAppVersionNewer('v1.6.2', 'v1.6.1'), true);
      assert.equal(isRemoteAppVersionNewer('1.6.2', '1.6.1'), true);
      assert.equal(isRemoteAppVersionNewer('V1.10.0', 'v1.9.9'), true);
      assert.equal(isRemoteAppVersionNewer('v2.0.0', 'v1.6.1'), true);
      assert.equal(isRemoteAppVersionNewer('v1.6.2', 'v1.6.2-rc1'), true);

      // Equal, older, prerelease, build-metadata & malformed remote tags must return false
      assert.equal(isRemoteAppVersionNewer('v1.6.1', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v1.6.0', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v0.9.9', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v1.6.2-rc1', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v1.6.2-beta.1', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v1.6.2+build1', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v1.7', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('latest', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v9999999.0.0', 'v1.6.1'), false);
      assert.equal(parseStrictStableAppSemver('v1.6.2-alpha'), null);
      // L6: Reject leading-zero SemVer 2.0 segments
      assert.equal(parseStrictStableAppSemver('v01.6.2'), null);
      assert.equal(parseStrictStableAppSemver('v1.06.2'), null);
      assert.equal(parseStrictStableAppSemver('v1.6.02'), null);
      assert.equal(isRemoteAppVersionNewer('v01.6.2', 'v1.6.1'), false);
      assert.equal(isRemoteAppVersionNewer('v1.6.2', 'v01.6.1'), false);

      // Release URL sanitization
      assert.equal(
        sanitizeAppReleaseUrl('https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2'),
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2'
      );
      assert.equal(
        sanitizeAppReleaseUrl('https://github.com/TheFlyingHotDog/ml-poolops/releases/latest'),
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/latest'
      );
      assert.equal(
        sanitizeAppReleaseUrl('https://github.com/TheFlyingHotDog/ml-poolops/releases'),
        APP_UPDATE_RELEASES_FALLBACK_URL
      );
      // Info: Pin <tag> segment when expectedTag is supplied
      assert.equal(
        sanitizeAppReleaseUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
          'v1.6.2'
        ),
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2'
      );
      assert.equal(
        sanitizeAppReleaseUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.5.0',
          'v1.6.2'
        ),
        APP_UPDATE_RELEASES_FALLBACK_URL,
        'Info: Mismatched release tag URL must fall back to releases page when expectedTag is pinned'
      );
      for (const badUrl of [
        '',
        'http://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
        'javascript:alert(1)',
        'https://user:pass@github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
        'https://github.com:8443/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
        'https://evil.example/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
        'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.6.2',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/ML-PoolOps-Setup-1.6.2-x64.exe',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/new',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/../issues',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/%2e%2e/evil',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2/%2e%2e/v1.6.1',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2/%252e%252e/evil',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2?evil=1',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/%ZZbad',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2\nEvil',
      ]) {
        assert.equal(
          sanitizeAppReleaseUrl(badUrl),
          APP_UPDATE_RELEASES_FALLBACK_URL,
          `Bad release URL must fall back safely: ${JSON.stringify(badUrl)}`
        );
      }

      // Server-side GitHub URL helpers: reject non-443 ports & %2e%2e path traversal, allow CDN query params
      assert.equal(
        sanitizeAllowedGitHubReleaseUrl(
          'https://github.com:8443/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
          'TheFlyingHotDog/ml-poolops'
        ),
        APP_GITHUB_RELEASES_URL
      );
      assert.equal(
        sanitizeAllowedGitHubReleaseUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/ML-PoolOps-Setup-1.6.2-x64.exe',
          'TheFlyingHotDog/ml-poolops'
        ),
        APP_GITHUB_RELEASES_URL
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://github.com:8443/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        false
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://objects.githubusercontent.com:8443/github-production-release-asset/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        false
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/%2e%2e/v1.6.1/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        false
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://objects.githubusercontent.com/github-production-release-asset-1/2?response-content-disposition=attachment%3Bfilename%3DSHA256SUMS%2Etxt',
          'TheFlyingHotDog/ml-poolops'
        ),
        true,
        'Real GitHub presigned CDN query strings with %2E in filename parameter must remain allowed'
      );

      // Checksum asset URL sanitization (never allow .exe, non-443 ports, query strings, or untrusted hosts)
      assert.equal(
        sanitizeAppChecksumAssetUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt'
        ),
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt'
      );
      assert.equal(
        sanitizeAppChecksumAssetUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
          'v1.6.2'
        ),
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt'
      );
      assert.equal(
        sanitizeAppChecksumAssetUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.0/SHA256SUMS.txt',
          'v1.6.2'
        ),
        null,
        'Info: Mismatched checksum tag URL must be rejected when expectedTag is pinned'
      );
      for (const badChecksumUrl of [
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/ML-PoolOps-Setup-1.6.2-x64.exe',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
        'https://evil.example/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
        'https://github.com:8443/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
        'http://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/%2e%2e/SHA256SUMS.txt',
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt?x=1',
        'https://github.com/mintlayer/mintlayer-core/releases/download/v1.5.1/SHA256SUMS.txt',
      ]) {
        assert.equal(
          sanitizeAppChecksumAssetUrl(badChecksumUrl),
          null,
          `Bad checksum asset URL must be rejected: ${badChecksumUrl}`
        );
      }

      assert.equal(sanitizeReleaseAssetBasename('ML-PoolOps-Setup-1.6.2-x64.exe'), 'ML-PoolOps-Setup-1.6.2-x64.exe');
      assert.equal(sanitizeReleaseAssetBasename('bad;calc.exe'), null);
      assert.equal(sanitizeReleaseAssetBasename('..'), null);
      assert.equal(sanitizeReleaseAssetBasename('...'), null);
      assert.equal(sanitizeReleaseAssetBasename('../../cmd.exe'), null);
      assert.equal(sanitizeReleaseAssetBasename('-flag.exe'), null);
      assert.equal(buildPowerShellGetFileHashCommand('../../cmd.exe'), null);
      assert.equal(buildPowerShellGetFileHashCommand('...'), null);

      assert.equal(isAllowedChecksumAssetFilename('SHA256SUMS.txt'), true);
      assert.equal(isAllowedChecksumAssetFilename('ML-PoolOps-Setup-1.6.2-x64.exe'), false);
      assert.equal(sanitizeAppExpectedSha256('A'.repeat(64)), 'a'.repeat(64));
      assert.equal(sanitizeAppExpectedSha256('not-a-sha'), null);
      assert.equal(
        sanitizeAppVerifyHashCommand('Get-FileHash .\\ML-PoolOps-Setup-1.6.2-x64.exe -Algorithm SHA256'),
        'Get-FileHash .\\ML-PoolOps-Setup-1.6.2-x64.exe -Algorithm SHA256'
      );
      assert.equal(sanitizeAppVerifyHashCommand('Get-FileHash .\\x.exe; calc.exe'), null);

      // Summary extraction filters headings, badge/image lines, URLs, tables, SHA-256 lines, and control chars while keeping identifiers
      const summary = extractAppReleaseSummary(
        [
          '# v1.6.2',
          "## What's Changed in This Release",
          '[![CI Build](https://img.shields.io/badge/build-passing-green)](https://github.com/TheFlyingHotDog/ml-poolops)',
          '- [![Release](https://img.shields.io/badge/release-v1.6.2-blue)](https://github.com/TheFlyingHotDog/ml-poolops)',
          '> ![Screenshot](https://github.com/TheFlyingHotDog/ml-poolops/raw/main/shot.png)',
          '![Preview](https://github.com/TheFlyingHotDog/ml-poolops/raw/main/preview.png)',
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
          '| File | SHA256 |',
          `${'a'.repeat(64)}  ML-PoolOps-Setup-1.6.2-x64.exe`,
          'Get-FileHash .\\ML-PoolOps-Setup-1.6.2-x64.exe -Algorithm SHA256',
          '- **Added** read-only [update banner](https://github.com/TheFlyingHotDog/ml-poolops) with `node_daemon` compatibility.',
        ].join('\n'),
        'ML-PoolOps v1.6.2',
        'v1.6.2'
      );
      assert.equal(summary, 'Added read-only update banner with node_daemon compatibility.');

      // Banner visibility gating
      assert.equal(shouldShowAppUpdateBanner(makeFakeAppStatus()), true);
      assert.equal(shouldShowAppUpdateBanner(makeFakeAppStatus({ dismissedVersion: 'v1.6.2' })), false);
      assert.equal(shouldShowAppUpdateBanner(makeFakeAppStatus({ dismissedVersion: 'V1.6.2' })), false);
      assert.equal(shouldShowAppUpdateBanner(makeFakeAppStatus({ dismissedVersion: 'v1.6.1' })), true);
      assert.equal(shouldShowAppUpdateBanner(makeFakeAppStatus({ updateAvailable: false })), false);
      assert.equal(
        shouldShowAppUpdateBanner(
          makeFakeAppStatus({ installedVersion: 'v1.6.2', latestVersion: 'v1.6.2', updateAvailable: true })
        ),
        false
      );

      results.push({
        suite: 'APP-UPDATE-1 Semver Gating, URL/Asset Sanitization & Banner Visibility',
        detail:
          'Verified strict stable semver comparison, SSRF/traversal/executable URL rejection, summary filtering, and case-insensitive dismissal gating.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: ConfigUpdateEngine Live Fetch, SHA256SUMS Redirect & 3-Way Verification
    // -------------------------------------------------------------------------
    {
      const validSha = '0123456789abcdef'.repeat(4);
      const otherSha = 'fedcba9876543210'.repeat(4);
      const auditEvents: Array<Pick<AuditLogEntry, 'category' | 'summary' | 'severity'>> = [];
      const userDataDir = path.join(tempRoot, 'suite2-user-data');
      process.env.ML_POOLOPS_APP_VERSION = '1.6.1';

      const cue = new ConfigUpdateEngine(
        (category, summary, _detail, severity) => {
          auditEvents.push({ category, summary, severity });
        },
        () => {},
        userDataDir
      );

      try {
        // 2a. Newer stable release with 302 redirect on SHA256SUMS.txt -> objects.githubusercontent.com
        //     + matching assets[].digest, BOM/CRLF/uppercase/*filename formatting.
        const fetchedUrls: string[] = [];
        const fetchCallsMeta: Array<{ url: string; redirect?: RequestRedirect; hasOrigin: boolean }> = [];
        const mockFetchValid = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          fetchedUrls.push(url);
          const hdrs = new Headers(init?.headers);
          fetchCallsMeta.push({
            url,
            redirect: init?.redirect,
            hasOrigin: hdrs.has('origin'),
          });

          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.2',
                name: 'ML-PoolOps v1.6.2',
                body: '## Highlights\r\n- Lightweight GitHub Releases update notification banner.\r\n',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
                published_at: '2026-12-16T01:00:00Z',
                draft: false,
                prerelease: false,
                assets: [
                  {
                    name: 'ML-PoolOps-Setup-1.6.2-x64.exe',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/ML-PoolOps-Setup-1.6.2-x64.exe',
                    digest: `sha256:${validSha}`,
                  },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (url === 'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt') {
            return new Response(null, {
              status: 302,
              headers: {
                Location: 'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt',
              },
            });
          }

          if (url === 'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt') {
            return new Response(
              `\uFEFF${validSha.toUpperCase()}  *.\\ML-PoolOps-Setup-1.6.2-x64.exe\r\n`,
              { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
            );
          }

          throw new Error(`Unexpected URL fetched: ${url}`);
        }) as typeof fetch;

        const t0 = Date.UTC(2026, 11, 16, 10, 0, 0);
        await cue.checkAppGitHubReleases(true, { fetchImpl: mockFetchValid, force: true, nowMs: t0 });

        const stValid = cue.getState().appUpdater;
        assert.equal(stValid.installedVersion, 'v1.6.1');
        assert.equal(stValid.latestVersion, 'v1.6.2');
        assert.equal(stValid.updateAvailable, true);
        assert.equal(stValid.status, 'update_available');
        assert.equal(stValid.expectedInstallerSha256, validSha);
        assert.equal(stValid.checksumSource, 'sha256sums_and_digest');
        assert.equal(stValid.checksumMismatchDetected, false);
        assert.equal(stValid.installerAssetName, 'ML-PoolOps-Setup-1.6.2-x64.exe');
        assert.equal(stValid.checksumAssetName, 'SHA256SUMS.txt');
        assert.equal(
          stValid.checksumAssetUrl,
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt'
        );
        assert.equal(
          stValid.verifyHashCommand,
          'Get-FileHash .\\ML-PoolOps-Setup-1.6.2-x64.exe -Algorithm SHA256'
        );
        assert.equal(stValid.source, 'github_live');
        assert.equal(
          fetchedUrls.some((u) => u.endsWith('.exe')),
          false,
          'Update checker must NEVER fetch or download installer .exe binaries'
        );
        const apiCall = fetchCallsMeta.find((c) => c.url === APP_GITHUB_LATEST_API_URL);
        assert.ok(apiCall, 'Must query APP_GITHUB_LATEST_API_URL');
        assert.equal(apiCall.redirect, 'error', 'GitHub Releases API fetch must use redirect: error');
        assert.equal(apiCall.hasOrigin, false, 'GitHub Releases API fetch must NOT send Origin header');

        // 2b. Fail-closed checksum mismatch: SHA256SUMS.txt disagrees with assets[].digest
        cue.applyEvaluatedAppRelease(
          {
            tag_name: 'v1.6.2',
            name: 'ML-PoolOps v1.6.2',
            body: 'Release notes',
            html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
            assets: [
              { name: 'ML-PoolOps-Setup-1.6.2-x64.exe', digest: `sha256:${otherSha}` },
              { name: 'SHA256SUMS.txt' },
            ],
          },
          {
            checksumText: `${validSha}  ML-PoolOps-Setup-1.6.2-x64.exe\n`,
            nowMs: t0 + 1_000,
          }
        );
        const stMismatch = cue.getState().appUpdater;
        assert.equal(stMismatch.expectedInstallerSha256, null, 'Disagreeing checksum sources must fail closed to null');
        assert.equal(stMismatch.checksumMismatchDetected, true);
        assert.equal(stMismatch.checksumSource, 'mismatch_rejected');
        assert.ok(
          auditEvents.some((e) => e.category === 'security' && e.severity === 'critical'),
          'Checksum mismatch must record a critical security audit log'
        );

        // 2c. Duplicate conflicting hashes inside SHA256SUMS.txt itself (and BSD tag format) must fail closed
        const bsdLine = `SHA256 (ML-PoolOps-Setup-1.6.2-x64.exe) = ${validSha.toUpperCase()}\n`;
        assert.equal(parseExpectedSha256FromReleaseText(bsdLine, 'ML-PoolOps-Setup-1.6.2-x64.exe'), validSha);
        const dupSums = `${validSha}  ML-PoolOps-Setup-1.6.2-x64.exe\n${otherSha}  ML-PoolOps-Setup-1.6.2-x64.exe\n`;
        assert.equal(parseExpectedSha256MatchesFromReleaseText(dupSums, 'ML-PoolOps-Setup-1.6.2-x64.exe').length, 2);
        assert.equal(parseExpectedSha256FromReleaseText(dupSums, 'ML-PoolOps-Setup-1.6.2-x64.exe'), null);
        const dupCoreRes = resolveExpectedAssetSha256({
          releaseBody: dupSums,
          assetName: 'ML-PoolOps-Setup-1.6.2-x64.exe',
          assetDigest: `sha256:${validSha}`,
        });
        assert.equal(dupCoreRes.mismatch, true, 'resolveExpectedAssetSha256 must fail closed on duplicate body hashes');
        assert.equal(dupCoreRes.sha256, null);
        cue.applyEvaluatedAppRelease(
          {
            tag_name: 'v1.6.2',
            name: 'ML-PoolOps v1.6.2',
            html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
            assets: [{ name: 'ML-PoolOps-Setup-1.6.2-x64.exe' }, { name: 'SHA256SUMS.txt' }],
          },
          { checksumText: dupSums, nowMs: t0 + 2_000 }
        );
        assert.equal(cue.getState().appUpdater.expectedInstallerSha256, null);
        assert.equal(cue.getState().appUpdater.checksumMismatchDetected, true);

        // 2c-ii. Checksum asset pointing to .exe on hop 0 OR via 302 redirect back to github.com .exe
        //        must NEVER fetch the .exe; binary NUL-byte checksum response must be rejected.
        let exeFetched = false;
        const mockExeHop0 = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.3',
                name: 'ML-PoolOps v1.6.3',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.3',
                assets: [
                  { name: 'ML-PoolOps-Setup-1.6.3-x64.exe' },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.3/ML-PoolOps-Setup-1.6.3-x64.exe',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          exeFetched = true;
          return new Response('MZ', { status: 200 });
        }) as typeof fetch;
        await cue.checkAppGitHubReleases(true, { fetchImpl: mockExeHop0, force: true, nowMs: t0 + 2_200 });
        assert.equal(exeFetched, false, 'Hop-0 checksum URL pointing to .exe must NEVER be fetched');

        const mockExeRedirect = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.3',
                name: 'ML-PoolOps v1.6.3',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.3',
                assets: [
                  { name: 'ML-PoolOps-Setup-1.6.3-x64.exe' },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.3/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('SHA256SUMS.txt')) {
            return new Response(null, {
              status: 302,
              headers: {
                Location:
                  'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.3/ML-PoolOps-Setup-1.6.3-x64.exe',
              },
            });
          }
          exeFetched = true;
          return new Response('MZ', { status: 200 });
        }) as typeof fetch;
        await cue.checkAppGitHubReleases(true, { fetchImpl: mockExeRedirect, force: true, nowMs: t0 + 2_400 });
        assert.equal(exeFetched, false, '302 redirect back to github.com .exe must NEVER be fetched');

        const mockBinaryNulSums = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.3',
                name: 'ML-PoolOps v1.6.3',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.3',
                assets: [
                  { name: 'ML-PoolOps-Setup-1.6.3-x64.exe' },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.3/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          return new Response(`MZ\u0000\u0000${validSha}  ML-PoolOps-Setup-1.6.3-x64.exe\n`, { status: 200 });
        }) as typeof fetch;
        await cue.checkAppGitHubReleases(true, { fetchImpl: mockBinaryNulSums, force: true, nowMs: t0 + 2_600 });
        assert.equal(cue.getState().appUpdater.expectedInstallerSha256, null, 'Binary NUL-byte checksum payload must be rejected');

        // 2d. Untrusted redirect on SHA256SUMS.txt must be blocked (attacker host NEVER contacted)
        let attackerContacted = false;
        const mockEvilRedirect = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.3',
                name: 'ML-PoolOps v1.6.3',
                body: 'Release v1.6.3 with security improvements.',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.3',
                assets: [
                  { name: 'ML-PoolOps-Setup-1.6.3-x64.exe' },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.3/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          if (url.includes('SHA256SUMS.txt') && url.startsWith('https://github.com/')) {
            return new Response(null, {
              status: 302,
              headers: { Location: 'https://attacker.example/SHA256SUMS.txt' },
            });
          }
          if (url.includes('attacker.example')) {
            attackerContacted = true;
            return new Response(`${otherSha}  ML-PoolOps-Setup-1.6.3-x64.exe\n`, { status: 200 });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }) as typeof fetch;

        await cue.checkAppGitHubReleases(true, { fetchImpl: mockEvilRedirect, force: true, nowMs: t0 + 3_000 });
        assert.equal(attackerContacted, false, 'Untrusted redirect host must NEVER be fetched');
        assert.equal(cue.getState().appUpdater.latestVersion, 'v1.6.3');
        assert.equal(cue.getState().appUpdater.expectedInstallerSha256, null);

        // 2e. Oversized SHA256SUMS.txt (> 64 KB) and oversized JSON (> 256 KB) must fail closed
        const mockOversizedSums = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.4',
                name: 'ML-PoolOps v1.6.4',
                body: 'Release v1.6.4.',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.4',
                assets: [
                  { name: 'ML-PoolOps-Setup-1.6.4-x64.exe' },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.4/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          // Streaming response > 64 KB with NO Content-Length header
          const hugeBody = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`${validSha}  ML-PoolOps-Setup-1.6.4-x64.exe\n`));
              controller.enqueue(new Uint8Array(70 * 1024));
              controller.close();
            },
          });
          return new Response(hugeBody, { status: 200 });
        }) as typeof fetch;

        await cue.checkAppGitHubReleases(true, { fetchImpl: mockOversizedSums, force: true, nowMs: t0 + 4_000 });
        assert.equal(cue.getState().appUpdater.latestVersion, 'v1.6.4');
        assert.equal(
          cue.getState().appUpdater.expectedInstallerSha256,
          null,
          'Oversized >64KB SHA256SUMS.txt stream must be rejected'
        );

        const mockOversizedJson = (async () => {
          return new Response('x'.repeat(300 * 1024), { status: 200 });
        }) as typeof fetch;
        await cue.checkAppGitHubReleases(true, { fetchImpl: mockOversizedJson, force: true, nowMs: t0 + 5_000 });
        // Preserves previous valid v1.6.4 state safely
        assert.equal(cue.getState().appUpdater.latestVersion, 'v1.6.4');
        assert.equal(cue.getState().appUpdater.source, 'official_cache');

        // 2f. Up-to-date release (v1.6.1) must NOT fetch SHA256SUMS.txt; draft/prerelease ignored
        let sumsFetchedWhenUpToDate = false;
        const mockUpToDate = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.6.1',
                name: 'ML-PoolOps v1.6.1',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.1',
                assets: [
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.1/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          sumsFetchedWhenUpToDate = true;
          return new Response('', { status: 200 });
        }) as typeof fetch;

        await cue.checkAppGitHubReleases(true, { fetchImpl: mockUpToDate, force: true, nowMs: t0 + 6_000 });
        assert.equal(sumsFetchedWhenUpToDate, false, 'Must not fetch SHA256SUMS.txt when already up to date');
        assert.equal(cue.getState().appUpdater.updateAvailable, false);
        assert.equal(cue.getState().appUpdater.status, 'up_to_date');

        // Draft & prerelease tags must NOT trigger updateAvailable AND must preserve previous source (L2)
        // First transition to official_cache via simulated offline error
        await cue.checkAppGitHubReleases(true, {
          fetchImpl: (async () => {
            throw new Error('offline');
          }) as typeof fetch,
          force: true,
          nowMs: t0 + 6_500,
        });
        assert.equal(cue.getState().appUpdater.source, 'official_cache');
        cue.applyEvaluatedAppRelease({ tag_name: 'v1.7.0', draft: true }, { nowMs: t0 + 7_000 });
        assert.equal(cue.getState().appUpdater.updateAvailable, false);
        assert.equal(
          cue.getState().appUpdater.source,
          'official_cache',
          'L2: Draft release early-return must NOT overwrite official_cache source to github_live'
        );
        cue.applyEvaluatedAppRelease({ tag_name: 'v1.7.0', prerelease: true }, { nowMs: t0 + 8_000 });
        assert.equal(cue.getState().appUpdater.updateAvailable, false);
        assert.equal(cue.getState().appUpdater.source, 'official_cache');
        cue.applyEvaluatedAppRelease({ tag_name: 'v1.7.0-rc1' }, { nowMs: t0 + 9_000 });
        assert.equal(cue.getState().appUpdater.updateAvailable, false);
        assert.equal(cue.getState().appUpdater.source, 'official_cache');

        // M7: Rejected unsafe installer asset name (e.g. spaces) must NOT attach its digest to fallback filename
        cue.applyEvaluatedAppRelease(
          {
            tag_name: 'v1.6.8',
            name: 'ML-PoolOps v1.6.8',
            html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.8',
            assets: [
              {
                name: 'ML-PoolOps Setup 1.6.8-x64.exe',
                digest: `sha256:${validSha}`,
              },
            ],
          },
          { nowMs: t0 + 10_000 }
        );
        assert.equal(cue.getState().appUpdater.installerAssetName, 'ML-PoolOps-Setup-1.6.8-x64.exe');
        assert.equal(
          cue.getState().appUpdater.expectedInstallerSha256,
          null,
          'M7: Digest from rejected unsafe asset name must NEVER be attached to synthetic fallback filename'
        );
        assert.equal(cue.getState().appUpdater.checksumSource, 'none');

        // L4: Non-2xx GitHub API response must cancel res.body before throwing
        let non2xxBodyCancelled = false;
        const mock503Stream = (async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('service unavailable'));
            },
            cancel() {
              non2xxBodyCancelled = true;
            },
          });
          return new Response(stream, { status: 503 });
        }) as typeof fetch;
        await cue.checkAppGitHubReleases(true, {
          fetchImpl: mock503Stream,
          force: true,
          nowMs: t0 + 11_000,
        });
        assert.equal(
          non2xxBodyCancelled,
          true,
          'L4: Non-2xx GitHub API response body stream must be cancelled to avoid socket leaks'
        );

        // L4b: checkOfficialCoreReleases must ALSO cancel res.body on non-2xx GitHub responses
        let coreNon2xxBodyCancelled = false;
        const mockCore503Stream = (async () => {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('core api unavailable'));
            },
            cancel() {
              coreNon2xxBodyCancelled = true;
            },
          });
          return new Response(stream, { status: 503 });
        }) as typeof fetch;
        await cue.checkOfficialCoreReleases(false, { fetchImpl: mockCore503Stream });
        assert.equal(
          coreNon2xxBodyCancelled,
          true,
          'L4: checkOfficialCoreReleases non-2xx GitHub response body stream must also be cancelled'
        );

        // M9: Concurrent forced checks must NEVER leave either caller returning with status === 'checking'
        const slowStartedHolder: { resolve?: () => void } = {};
        const slowFetchStarted = new Promise<void>((resolve) => {
          slowStartedHolder.resolve = resolve;
        });
        const fastResponseHolder: { resolve?: (res: Response) => void } = {};
        const slowMock = (async (_input: RequestInfo | URL, init?: RequestInit) => {
          slowStartedHolder.resolve?.();
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }) as typeof fetch;
        const fastMock = (async () => {
          return await new Promise<Response>((resolve) => {
            fastResponseHolder.resolve = resolve;
          });
        }) as typeof fetch;

        const firstForced = cue
          .checkAppGitHubReleases(true, { fetchImpl: slowMock, force: true, nowMs: t0 + 12_000 })
          .then(() => cue.getState().appUpdater.status);
        await slowFetchStarted;
        const secondForced = cue
          .checkAppGitHubReleases(true, { fetchImpl: fastMock, force: true, nowMs: t0 + 12_100 })
          .then(() => cue.getState().appUpdater.status);
        await new Promise((r) => setTimeout(r, 25));
        fastResponseHolder.resolve?.(
          new Response(
            JSON.stringify({
              tag_name: 'v1.6.1',
              name: 'ML-PoolOps v1.6.1',
              html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.1',
            }),
            { status: 200 }
          )
        );
        const [firstStatus, secondStatus] = await Promise.all([firstForced, secondForced]);
        assert.notEqual(
          firstStatus,
          'checking',
          'M9: Superseded first forced check must await superseding check and never return status=checking'
        );
        assert.notEqual(
          secondStatus,
          'checking',
          'M9: Second forced check must resolve with settled status'
        );

        // M9b: Non-forced check coalesces onto in-flight forced check (1 fetch, both settle cleanly)
        let coalesceCalls = 0;
        const coalesceHolder: { resolve?: (res: Response) => void } = {};
        const coalesceMock = (async () => {
          coalesceCalls += 1;
          return await new Promise<Response>((resolve) => {
            coalesceHolder.resolve = resolve;
          });
        }) as typeof fetch;
        const c1 = cue
          .checkAppGitHubReleases(true, { fetchImpl: coalesceMock, force: true, nowMs: t0 + 13_000 })
          .then(() => cue.getState().appUpdater.status);
        const c2 = cue
          .checkAppGitHubReleases(false, {
            fetchImpl: coalesceMock,
            nowMs: t0 + 13_000 + APP_UPDATE_CHECK_INTERVAL_MS,
          })
          .then(() => cue.getState().appUpdater.status);
        await new Promise((r) => setTimeout(r, 20));
        coalesceHolder.resolve?.(
          new Response(
            JSON.stringify({
              tag_name: 'v1.6.1',
              name: 'ML-PoolOps v1.6.1',
              html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.1',
            }),
            { status: 200 }
          )
        );
        const [cs1, cs2] = await Promise.all([c1, c2]);
        assert.equal(coalesceCalls, 1, 'M9: Concurrent non-forced check must coalesce onto active in-flight check');
        assert.notEqual(cs1, 'checking');
        assert.notEqual(cs2, 'checking');

        // M9c: Concurrent forced check arriving mid-checksum-fetch must cleanly supersede without stuck 'checking' or unhandled rejection
        const midSumsStartedHolder: { resolve?: () => void } = {};
        const midSumsStarted = new Promise<void>((resolve) => {
          midSumsStartedHolder.resolve = resolve;
        });
        const midChecksumFetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === APP_GITHUB_LATEST_API_URL) {
            return new Response(
              JSON.stringify({
                tag_name: 'v1.9.9',
                name: 'ML-PoolOps v1.9.9',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.9.9',
                assets: [
                  { name: 'ML-PoolOps-Setup-1.9.9-x64.exe' },
                  {
                    name: 'SHA256SUMS.txt',
                    browser_download_url:
                      'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.9.9/SHA256SUMS.txt',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          midSumsStartedHolder.resolve?.();
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('checksum aborted')));
          });
        }) as typeof fetch;
        const midSupersedingMock = (async () => {
          return new Response(
            JSON.stringify({
              tag_name: 'v1.6.1',
              name: 'ML-PoolOps v1.6.1',
              html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.1',
            }),
            { status: 200 }
          );
        }) as typeof fetch;
        const m1 = cue
          .checkAppGitHubReleases(true, { fetchImpl: midChecksumFetchMock, force: true, nowMs: t0 + 14_000 })
          .then(() => cue.getState().appUpdater.status);
        await midSumsStarted;
        const m2 = cue
          .checkAppGitHubReleases(true, { fetchImpl: midSupersedingMock, force: true, nowMs: t0 + 14_100 })
          .then(() => cue.getState().appUpdater.status);
        const [ms1, ms2] = await Promise.all([m1, m2]);
        assert.notEqual(ms1, 'checking', 'M9: Caller aborted mid-checksum fetch must await superseding check');
        assert.notEqual(ms2, 'checking');

        // M9d: Two concurrent forced checks WITHOUT custom fetchImpl must coalesce onto a single global fetch!
        const origGlobalFetch = globalThis.fetch;
        const savedOfflineFlag = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
        let globalForcedCalls = 0;
        const globalHolder: { resolve?: (res: Response) => void } = {};
        try {
          delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
          globalThis.fetch = (async () => {
            globalForcedCalls += 1;
            return await new Promise<Response>((resolve) => {
              globalHolder.resolve = resolve;
            });
          }) as typeof fetch;
          const gf1 = cue
            .checkAppGitHubReleases(true, { force: true, nowMs: t0 + 15_000 })
            .then(() => cue.getState().appUpdater.status);
          const gf2 = cue
            .checkAppGitHubReleases(true, { force: true, nowMs: t0 + 15_010 })
            .then(() => cue.getState().appUpdater.status);
          await new Promise((r) => setTimeout(r, 20));
          globalHolder.resolve?.(
            new Response(
              JSON.stringify({
                tag_name: 'v1.6.1',
                name: 'ML-PoolOps v1.6.1',
                html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.1',
              }),
              { status: 200 }
            )
          );
          const [gfs1, gfs2] = await Promise.all([gf1, gf2]);
          assert.equal(
            globalForcedCalls,
            1,
            'M9: Concurrent forced checks without custom fetchImpl must coalesce onto 1 fetch'
          );
          assert.notEqual(gfs1, 'checking');
          assert.notEqual(gfs2, 'checking');
        } finally {
          globalThis.fetch = origGlobalFetch;
          if (savedOfflineFlag === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
          else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = savedOfflineFlag;
        }
      } finally {
        cue.dispose();
      }

      results.push({
        suite: 'APP-UPDATE-2 Read-Only Fetch, 3-Way SHA256SUMS Verification & Bounded Reads',
        detail:
          'Verified SHA256SUMS.txt 302 allowlisted redirect + digest cross-check, BOM/CRLF parsing, fail-closed mismatch/duplicate rejection, untrusted redirect blocking, >64KB/>256KB caps, and zero .exe downloads.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: 6h Throttle, 429 Backoff, Offline Cache, Dismissal Persistence & Upgrade Pruning
    // -------------------------------------------------------------------------
    {
      const sha162 = 'c'.repeat(64);
      const userDataDir = path.join(tempRoot, 'suite3-user-data');
      process.env.ML_POOLOPS_APP_VERSION = '1.6.1';
      const t0 = Date.UTC(2026, 11, 16, 12, 0, 0);

      let fetchCount = 0;
      const mockV162 = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === APP_GITHUB_LATEST_API_URL) {
          fetchCount += 1;
          return new Response(
            JSON.stringify({
              tag_name: 'v1.6.2',
              name: 'ML-PoolOps v1.6.2',
              body: 'Adds update banner.',
              html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2',
              assets: [
                { name: 'ML-PoolOps-Setup-1.6.2-x64.exe', digest: `sha256:${sha162}` },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url:
                    'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(`${sha162}  ML-PoolOps-Setup-1.6.2-x64.exe\n`, { status: 200 });
      }) as typeof fetch;

      const cue1 = new ConfigUpdateEngine(() => {}, () => {}, userDataDir);
      try {
        await cue1.checkAppGitHubReleases(true, { fetchImpl: mockV162, force: true, nowMs: t0 });
        assert.equal(fetchCount, 1);
        assert.equal(shouldShowAppUpdateBanner(cue1.getState().appUpdater), true);

        // Non-forced check 1 hour later must be throttled (0 extra fetches)
        await cue1.checkAppGitHubReleases(false, {
          fetchImpl: mockV162,
          nowMs: t0 + 60 * 60 * 1000,
        });
        assert.equal(fetchCount, 1, 'Non-forced check within 6h must be throttled');

        // Non-forced check 6h + 1ms later must fire live fetch
        await cue1.checkAppGitHubReleases(false, {
          fetchImpl: mockV162,
          nowMs: t0 + APP_UPDATE_CHECK_INTERVAL_MS + 1,
        });
        assert.equal(fetchCount, 2, 'Non-forced check after 6h must poll GitHub again');

        // M3: Delayed async boot check finishing at tBoot = tBoot0 + 5s must NOT cause the 6h scheduled tick to skip to 12h
        const tBoot0 = t0 + 4 * APP_UPDATE_CHECK_INTERVAL_MS;
        await cue1.checkAppGitHubReleases(true, {
          fetchImpl: mockV162,
          force: true,
          nowMs: tBoot0 + 5_000,
        });
        const countAfterBoot = fetchCount;
        // External non-scheduled call 5s early is still strictly throttled
        await cue1.checkAppGitHubReleases(false, {
          fetchImpl: mockV162,
          nowMs: tBoot0 + APP_UPDATE_CHECK_INTERVAL_MS,
        });
        assert.equal(fetchCount, countAfterBoot, 'M3: Non-scheduled caller 5s early must stay strictly throttled');
        // Scheduled timer tick at tBoot0 + 1h is still throttled (only 60s skew tolerance)
        await cue1.checkAppGitHubReleases(false, {
          fetchImpl: mockV162,
          scheduledTick: true,
          nowMs: tBoot0 + 60 * 60 * 1000,
        });
        assert.equal(fetchCount, countAfterBoot, 'M3: Scheduled tick at 1h must stay throttled');
        // Scheduled timer tick at tBoot0 + 6h (5s before strict lastCheckedAt + 6h) MUST fire cleanly!
        await cue1.checkAppGitHubReleases(false, {
          fetchImpl: mockV162,
          scheduledTick: true,
          nowMs: tBoot0 + APP_UPDATE_CHECK_INTERVAL_MS,
        });
        assert.equal(
          fetchCount,
          countAfterBoot + 1,
          'M3: 6-hour scheduled timer tick must fire cleanly after delayed async boot check'
        );

        // L7: Dismissing an unannounced future version mismatch must return false
        assert.equal(
          cue1.dismissAppUpdateNotice('v99.0.0'),
          false,
          'L7: Must not pre-dismiss a future version that does not match active latestVersion'
        );

        // Offline failure preserves cached v1.6.2 update notice
        const mockOffline = (async () => {
          throw new Error('ECONNREFUSED');
        }) as typeof fetch;
        await cue1.checkAppGitHubReleases(true, {
          fetchImpl: mockOffline,
          force: true,
          nowMs: tBoot0 + APP_UPDATE_CHECK_INTERVAL_MS + 5_000,
        });
        assert.equal(cue1.getState().appUpdater.updateAvailable, true);
        assert.equal(cue1.getState().appUpdater.latestVersion, 'v1.6.2');
        assert.equal(cue1.getState().appUpdater.expectedInstallerSha256, sha162);

        // HTTP 429 rate-limit preserves cached notice AND updates lastCheckedAt for 6h backoff
        const tRateLimit = tBoot0 + 2 * APP_UPDATE_CHECK_INTERVAL_MS + 10;
        let rlCount = 0;
        const mockRateLimit = (async () => {
          rlCount += 1;
          return new Response('rate limited', { status: 429 });
        }) as typeof fetch;
        await cue1.checkAppGitHubReleases(false, { fetchImpl: mockRateLimit, nowMs: tRateLimit });
        assert.equal(rlCount, 1);
        assert.equal(cue1.getState().appUpdater.updateAvailable, true);
        // Immediate non-forced retry 10 minutes later must back off
        await cue1.checkAppGitHubReleases(false, {
          fetchImpl: mockRateLimit,
          nowMs: tRateLimit + 10 * 60 * 1000,
        });
        assert.equal(rlCount, 1, 'HTTP 429 must back off non-forced checks for 6 hours');

        // Dismiss v1.6.2 and confirm persistence across restart
        assert.equal(cue1.dismissAppUpdateNotice('v1.6.2'), true);
        assert.equal(shouldShowAppUpdateBanner(cue1.getState().appUpdater), false);
      } finally {
        cue1.dispose();
      }

      // Restart ConfigUpdateEngine at same v1.6.1 -> hydrated cache + dismissal persists
      const cue2 = new ConfigUpdateEngine(() => {}, () => {}, userDataDir);
      try {
        const st2 = cue2.getState().appUpdater;
        assert.equal(st2.updateAvailable, true);
        assert.equal(st2.latestVersion, 'v1.6.2');
        assert.equal(st2.dismissedVersion, 'v1.6.2');
        assert.equal(st2.expectedInstallerSha256, sha162);
        assert.equal(shouldShowAppUpdateBanner(st2), false, 'Dismissed v1.6.2 must stay hidden after restart');

        // Newer release v1.6.3 automatically overrides v1.6.2 dismissal
        cue2.applyEvaluatedAppRelease({
          tag_name: 'v1.6.3',
          name: 'ML-PoolOps v1.6.3',
          html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.3',
        });
        assert.equal(shouldShowAppUpdateBanner(cue2.getState().appUpdater), true);

        // Re-dismiss v1.6.3, then verify clearDismissed AND runFullRedetectAndSync(true) (L9) re-surface it
        cue2.dismissAppUpdateNotice('v1.6.3');
        assert.equal(shouldShowAppUpdateBanner(cue2.getState().appUpdater), false);
        await cue2.checkAppGitHubReleases(true, {
          fetchImpl: (async () => {
            throw new Error('offline');
          }) as typeof fetch,
          force: true,
          clearDismissed: true,
        });
        assert.equal(shouldShowAppUpdateBanner(cue2.getState().appUpdater), true);

        // L9 & M10: Tray "Check Official Releases Now" (runFullRedetectAndSync(true)) must clear dismissedVersion
        //           AND make ZERO live outbound network requests under ML_POOLOPS_OFFLINE_TEST_MODE=1!
        assert.equal(cue2.dismissAppUpdateNotice('v1.6.3'), true);
        assert.equal(shouldShowAppUpdateBanner(cue2.getState().appUpdater), false);
        const origFetchForOfflineCheck = globalThis.fetch;
        const unexpectedExternalUrls: string[] = [];
        try {
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (!/^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(url)) {
              unexpectedExternalUrls.push(url);
            }
            throw new Error(`Blocked fetch in offline test mode: ${url}`);
          }) as typeof fetch;
          await cue2.runFullRedetectAndSync(true);
        } finally {
          globalThis.fetch = origFetchForOfflineCheck;
        }
        assert.deepEqual(
          unexpectedExternalUrls,
          [],
          `M10: runFullRedetectAndSync(true) must issue 0 external outbound fetches in offline test mode (saw: ${unexpectedExternalUrls.join(', ')})`
        );
        assert.equal(
          cue2.getState().appUpdater.dismissedVersion,
          null,
          'L9: runFullRedetectAndSync(true) must clear dismissedVersion consistently with System Settings'
        );
      } finally {
        cue2.dispose();
      }

      // Upgrade installed version to 1.6.3 -> stale cached v1.6.3 notice must auto-prune on boot
      // AND dismissing installed/older/future versions while up-to-date must fail closed (L7)
      process.env.ML_POOLOPS_APP_VERSION = '1.6.3';
      const cue3 = new ConfigUpdateEngine(() => {}, () => {}, userDataDir);
      try {
        const st3 = cue3.getState().appUpdater;
        assert.equal(st3.installedVersion, 'v1.6.3');
        assert.equal(st3.updateAvailable, false, 'Stale cached notice must auto-prune after app upgrade');
        assert.equal(shouldShowAppUpdateBanner(st3), false);
        assert.equal(cue3.dismissAppUpdateNotice(), false, 'Dismiss without newer release must return false');
        assert.equal(cue3.dismissAppUpdateNotice('v1.6.3'), false, 'Dismiss of installed version must return false');
        assert.equal(cue3.dismissAppUpdateNotice('v1.0.0'), false, 'Dismiss of older version must return false');
        assert.equal(
          cue3.dismissAppUpdateNotice('v99.0.0'),
          false,
          'L7: Must refuse pre-dismissing future v99.0.0 while up-to-date'
        );
        assert.equal(cue3.getState().appUpdater.dismissedVersion, null);
      } finally {
        cue3.dispose();
      }

      // Tampered dynamic-config.json must sanitize URLs/hashes/filenames & reconcile checksum invariants fail-closed on boot
      process.env.ML_POOLOPS_APP_VERSION = '1.6.1';
      const tamperDir = path.join(tempRoot, 'suite3-tamper');
      fs.mkdirSync(tamperDir, { recursive: true });
      fs.writeFileSync(
        path.join(tamperDir, 'dynamic-config.json'),
        JSON.stringify({
          appUpdater: {
            cachedLatestVersion: 'v1.6.5',
            cachedReleaseUrl: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.5/ML-PoolOps-Setup-1.6.5-x64.exe',
            cachedChecksumAssetName: 'ML-PoolOps-Setup-1.6.5-x64.exe',
            cachedChecksumAssetUrl:
              'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.5/ML-PoolOps-Setup-1.6.5-x64.exe',
            cachedInstallerAssetName: '../../Windows/System32/cmd.exe',
            cachedExpectedInstallerSha256: 'not-a-valid-sha',
            cachedChecksumSource: 'sha256sums_and_digest',
            cachedChecksumMismatchDetected: false,
          },
        }),
        'utf8'
      );
      const cueTamper = new ConfigUpdateEngine(() => {}, () => {}, tamperDir);
      try {
        const stT = cueTamper.getState().appUpdater;
        assert.equal(stT.releaseUrl, APP_GITHUB_RELEASES_URL);
        assert.equal(stT.checksumAssetName, null);
        assert.equal(stT.checksumAssetUrl, null);
        assert.equal(stT.installerAssetName, null);
        assert.equal(stT.verifyHashCommand, null);
        assert.equal(stT.expectedInstallerSha256, null);
        assert.equal(stT.checksumSource, 'none', 'Null SHA must force checksumSource to none');
      } finally {
        cueTamper.dispose();
      }

      const tamperMismatchDir = path.join(tempRoot, 'suite3-tamper-mismatch');
      fs.mkdirSync(tamperMismatchDir, { recursive: true });
      fs.writeFileSync(
        path.join(tamperMismatchDir, 'dynamic-config.json'),
        JSON.stringify({
          appUpdater: {
            cachedLatestVersion: 'v1.6.5',
            cachedExpectedInstallerSha256: 'e'.repeat(64),
            cachedChecksumSource: 'mismatch_rejected',
            cachedChecksumMismatchDetected: false,
          },
        }),
        'utf8'
      );
      const cueTamperMismatch = new ConfigUpdateEngine(() => {}, () => {}, tamperMismatchDir);
      try {
        const stTM = cueTamperMismatch.getState().appUpdater;
        assert.equal(stTM.checksumMismatchDetected, true);
        assert.equal(stTM.checksumSource, 'mismatch_rejected');
        assert.equal(stTM.expectedInstallerSha256, null);
      } finally {
        cueTamperMismatch.dispose();
      }

      // M8: Tampered dynamic-config.json with invalid cachedInstallerAssetName + valid 64-hex SHA must clear orphaned hash!
      const tamperOrphanHashDir = path.join(tempRoot, 'suite3-tamper-orphan-hash');
      fs.mkdirSync(tamperOrphanHashDir, { recursive: true });
      fs.writeFileSync(
        path.join(tamperOrphanHashDir, 'dynamic-config.json'),
        JSON.stringify({
          appUpdater: {
            cachedLatestVersion: 'v1.6.5',
            cachedInstallerAssetName: 'bad installer name with spaces.exe',
            cachedExpectedInstallerSha256: 'f'.repeat(64),
            cachedChecksumSource: 'sha256sums',
            cachedChecksumMismatchDetected: false,
          },
        }),
        'utf8'
      );
      const cueOrphanHash = new ConfigUpdateEngine(() => {}, () => {}, tamperOrphanHashDir);
      try {
        const stOH = cueOrphanHash.getState().appUpdater;
        assert.equal(stOH.installerAssetName, null);
        assert.equal(stOH.verifyHashCommand, null);
        assert.equal(
          stOH.expectedInstallerSha256,
          null,
          'M8: Invalid cachedInstallerAssetName must clear expectedInstallerSha256 (no orphaned hash)'
        );
        assert.equal(stOH.checksumSource, 'none', 'M8: Invalid cachedInstallerAssetName must set checksumSource=none');
      } finally {
        cueOrphanHash.dispose();
      }

      results.push({
        suite: 'APP-UPDATE-3 6h Throttle, 429 Backoff, Persistence, Upgrade Pruning & Tamper Defense',
        detail:
          'Verified 6-hour throttle & 429 backoff, offline cache retention, dismissal persistence + newer-version re-appearance, upgrade auto-pruning, and fail-closed dynamic-config.json sanitization.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: Live server.ts Black-Box HTTP Tests
    // -------------------------------------------------------------------------
    {
      if (prevAppVer === undefined) delete process.env.ML_POOLOPS_APP_VERSION;
      else process.env.ML_POOLOPS_APP_VERSION = prevAppVer;

      const port = await getFreeLoopbackPort();
      const desktopToken = crypto.randomBytes(32).toString('hex');
      const distDir = path.join(tempRoot, 'mock-dist');
      const liveUserData = path.join(tempRoot, 'live-http-user-data');
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>ML-PoolOps</title>', 'utf8');

      // Seed dynamic-config.json with a cached v1.9.9 update so /api/state exposes it deterministically offline
      fs.mkdirSync(liveUserData, { recursive: true });
      fs.writeFileSync(
        path.join(liveUserData, 'dynamic-config.json'),
        JSON.stringify({
          appUpdater: {
            lastCheckedAt: new Date().toISOString(),
            cachedLatestVersion: 'v1.9.9',
            cachedReleaseName: 'ML-PoolOps v1.9.9',
            cachedReleaseUrl: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.9.9',
            cachedReleaseSummary: 'Deterministic HTTP integration test release.',
            cachedInstallerAssetName: 'ML-PoolOps-Setup-1.9.9-x64.exe',
            cachedChecksumAssetName: 'SHA256SUMS.txt',
            cachedChecksumAssetUrl:
              'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.9.9/SHA256SUMS.txt',
            cachedExpectedInstallerSha256: 'd'.repeat(64),
            cachedChecksumSource: 'sha256sums_and_digest',
            cachedChecksumMismatchDetected: false,
          },
        }),
        'utf8'
      );

      const tsxCli = path.resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const serverProc: ChildProcess = spawn(process.execPath, [tsxCli, 'server.ts'], {
        cwd: repoRoot,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(port),
          ML_DESKTOP_BIND_HOST: '127.0.0.1',
          ML_DESKTOP_DIST_DIR: distDir,
          ML_DESKTOP_SESSION_TOKEN: desktopToken,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: liveUserData,
          ML_POOLOPS_OFFLINE_TEST_MODE: '1',
          MINTLAYER_NODE_RPC_URL: 'http://127.0.0.1:59930',
          MINTLAYER_WALLET_RPC_URL: 'http://127.0.0.1:59934',
        },
      });

      const authHeaders = {
        'Content-Type': 'application/json',
        'X-PoolOps-Desktop-Token': desktopToken,
        'X-PoolOps-HUD': '1',
      };

      try {
        await waitForServerReady(port, desktopToken);

        // 4a. GET /api/state exposes hydrated configSync.appUpdater (M11: dynamic package.json version)
        const stateRes = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: authHeaders });
        assert.equal(stateRes.status, 200);
        const bootState = (await stateRes.json()) as { configSync: { appUpdater: AppReleaseStatus } };
        assert.equal(bootState.configSync.appUpdater.installedVersion, expectedInstalledTag);
        assert.equal(bootState.configSync.appUpdater.latestVersion, 'v1.9.9');
        assert.equal(bootState.configSync.appUpdater.updateAvailable, true);
        assert.equal(bootState.configSync.appUpdater.expectedInstallerSha256, 'd'.repeat(64));

        // 4b. Auth & CSRF enforcement on /api/app-update/dismiss and /api/app-update/check
        const noAuthDismiss = await fetch(`http://127.0.0.1:${port}/api/app-update/dismiss`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PoolOps-HUD': '1' },
          body: JSON.stringify({ version: 'v1.9.9' }),
        });
        assert.equal(noAuthDismiss.status, 401);

        const noCsrfDismiss = await fetch(`http://127.0.0.1:${port}/api/app-update/dismiss`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PoolOps-Desktop-Token': desktopToken },
          body: JSON.stringify({ version: 'v1.9.9' }),
        });
        assert.equal(noCsrfDismiss.status, 403);

        const noAuthCheck = await fetch(`http://127.0.0.1:${port}/api/app-update/check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PoolOps-HUD': '1' },
          body: JSON.stringify({}),
        });
        assert.equal(noAuthCheck.status, 401);

        // 4c. Input validation (400 on invalid, installed, older, or mismatched future versions / payloads)
        for (const badBody of [
          { version: 'v1.9.9-rc1' },
          { version: '../evil' },
          { version: expectedInstalledTag },
          { version: 'v1.0.0' },
          { version: 'v99.0.0' },
          { version: 'v01.9.9' },
          { version: 123 },
          ['bad'],
        ]) {
          const badRes = await fetch(`http://127.0.0.1:${port}/api/app-update/dismiss`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(badBody),
          });
          assert.equal(badRes.status, 400, `Invalid dismiss body must return 400: ${JSON.stringify(badBody)}`);
        }

        const badCheckRes = await fetch(`http://127.0.0.1:${port}/api/app-update/check`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ clearDismissed: 'yes' }),
        });
        assert.equal(badCheckRes.status, 400);

        // 4d. Valid dismiss persists dismissedVersion
        const dismissRes = await fetch(`http://127.0.0.1:${port}/api/app-update/dismiss`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ version: 'v1.9.9' }),
        });
        assert.equal(dismissRes.status, 200);
        const dismissedState = (await dismissRes.json()) as {
          configSync: { appUpdater: AppReleaseStatus };
        };
        assert.equal(dismissedState.configSync.appUpdater.dismissedVersion, 'v1.9.9');

        // 4e. M10: POST /api/app-update/check clears dismissedVersion deterministically offline (zero live GitHub calls)
        const checkStartMs = Date.now();
        const checkRes = await fetch(`http://127.0.0.1:${port}/api/app-update/check`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ clearDismissed: true }),
        });
        const checkElapsedMs = Date.now() - checkStartMs;
        assert.equal(checkRes.status, 200);
        assert.ok(
          checkElapsedMs < 5_000,
          `M10: Offline Suite 4e must complete immediately without contacting api.github.com (took ${checkElapsedMs}ms)`
        );
        const checkedState = (await checkRes.json()) as {
          configSync: { appUpdater: AppReleaseStatus };
        };
        assert.equal(checkedState.configSync.appUpdater.dismissedVersion, null);
        assert.equal(checkedState.configSync.appUpdater.latestVersion, 'v1.9.9');
        assert.equal(checkedState.configSync.appUpdater.source, 'official_cache');

        // 4f. Removed bloat endpoint /api/updates/status must STILL return 404
        const oldUpdatesRes = await fetch(`http://127.0.0.1:${port}/api/updates/status`, {
          headers: authHeaders,
        });
        assert.equal(oldUpdatesRes.status, 404, 'Removed /api/updates/status must remain HTTP 404');
      } finally {
        try {
          serverProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }

      results.push({
        suite: 'APP-UPDATE-4 Live server.ts HTTP Auth, CSRF, Validation & Route Integrity',
        detail:
          'Verified /api/state configSync.appUpdater hydration, 401/403/400/200 gates on /api/app-update/dismiss and /api/app-update/check, and HTTP 404 preserved on removed /api/updates/status.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: SSR Banner Rendering, Electron Fail-Closed Invariants & LF/No-BOM
    // -------------------------------------------------------------------------
    {
      // Up-to-date -> renders nothing
      const htmlUpToDate = renderToStaticMarkup(
        React.createElement(AppUpdateNoticeBanner, {
          appUpdater: makeFakeAppStatus({ updateAvailable: false, status: 'up_to_date' }),
          onDismiss: () => {},
        })
      );
      assert.equal(htmlUpToDate, '', 'Up-to-date banner must render empty');

      // Dismissed -> renders nothing
      const htmlDismissed = renderToStaticMarkup(
        React.createElement(AppUpdateNoticeBanner, {
          appUpdater: makeFakeAppStatus({ dismissedVersion: 'v1.6.2' }),
          onDismiss: () => {},
        })
      );
      assert.equal(htmlDismissed, '', 'Dismissed banner must render empty');

      // Update available -> renders version, GitHub link, SHA256SUMS.txt link, SHA-256 & Get-FileHash command
      const htmlAvailable = renderToStaticMarkup(
        React.createElement(AppUpdateNoticeBanner, {
          appUpdater: makeFakeAppStatus(),
          onDismiss: () => {},
        })
      );
      assert.ok(htmlAvailable.includes('Update Available — ML-PoolOps v1.6.2'));
      assert.ok(htmlAvailable.includes('Installed: v1.6.1'));
      assert.ok(
        htmlAvailable.includes(
          'href="https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.6.2"'
        )
      );
      assert.ok(
        htmlAvailable.includes(
          'href="https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/SHA256SUMS.txt"'
        )
      );
      assert.ok(htmlAvailable.includes('rel="noopener noreferrer"'));
      assert.ok(htmlAvailable.includes('a'.repeat(64)));
      assert.ok(htmlAvailable.includes('Get-FileHash .\\ML-PoolOps-Setup-1.6.2-x64.exe -Algorithm SHA256'));
      assert.ok(htmlAvailable.includes('never auto-download or execute installers'));
      // L9: WCAG 2.2 region landmark (not outer role="status"), sr-only live region, external browser cue, >=24px target height
      assert.ok(
        htmlAvailable.includes('role="region"') &&
          htmlAvailable.includes('aria-label="ML-PoolOps software update notification"'),
        'L9: AppUpdateNoticeBanner root must use role="region" with aria-label'
      );
      assert.ok(
        htmlAvailable.includes('sr-only') && htmlAvailable.includes('(opens in external browser)'),
        'L9: External links must announce "(opens in external browser)" for screen readers'
      );
      assert.ok(
        htmlAvailable.includes('min-h-[26px]'),
        'L9: Copy buttons must meet WCAG 2.2 SC 2.5.8 >= 24 CSS px target height'
      );

      // Checksum mismatch -> renders alert role strictly on mismatch box, uses custom safeChecksumAssetName, and omits hash
      const htmlMismatch = renderToStaticMarkup(
        React.createElement(AppUpdateNoticeBanner, {
          appUpdater: makeFakeAppStatus({
            checksumAssetName: 'ml-poolops-sha256.txt',
            expectedInstallerSha256: null,
            checksumMismatchDetected: true,
            checksumSource: 'mismatch_rejected',
          }),
          onDismiss: () => {},
        })
      );
      assert.ok(htmlMismatch.includes('role="alert"'));
      assert.ok(htmlMismatch.includes('Checksum metadata mismatch (fail-closed)'));
      assert.ok(
        htmlMismatch.includes('ml-poolops-sha256.txt') && !htmlMismatch.includes('Inspect <span class="font-mono">SHA256SUMS.txt'),
        'L9: Mismatch notice must render safeChecksumAssetName instead of hardcoded SHA256SUMS.txt'
      );
      assert.equal(htmlMismatch.includes('a'.repeat(64)), false);

      // SystemSettings external link must also carry "(opens in external browser)" screen-reader cue (L9)
      const systemSettingsSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'SystemSettings.tsx'),
        'utf8'
      );
      assert.ok(
        systemSettingsSrc.includes('(opens in external browser)'),
        'L9: SystemSettings external release link must include sr-only "(opens in external browser)" cue'
      );

      // Adversarial releaseUrl / checksumAssetUrl / verifyHashCommand / SHA-256 / asset names sanitized at UI layer
      const htmlAdversarial = renderToStaticMarkup(
        React.createElement(AppUpdateNoticeBanner, {
          appUpdater: makeFakeAppStatus({
            releaseUrl:
              'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/ML-PoolOps-Setup-1.6.2-x64.exe',
            checksumAssetName: 'ML-PoolOps-Setup-1.6.2-x64.exe',
            checksumAssetUrl:
              'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.6.2/ML-PoolOps-Setup-1.6.2-x64.exe',
            expectedInstallerSha256: 'NOT_A_VALID_SHA256',
            verifyHashCommand: 'Get-FileHash .\\x.exe; calc.exe',
          }),
          onDismiss: () => {},
        })
      );
      assert.equal(htmlAdversarial.includes('javascript:'), false);
      assert.equal(htmlAdversarial.includes('.exe"'), false, 'Installer .exe URL must never be linked in banner');
      assert.equal(htmlAdversarial.includes('calc.exe'), false, 'Injected PowerShell verify command must be stripped');
      assert.equal(htmlAdversarial.includes('NOT_A_VALID_SHA256'), false, 'Invalid non-hex SHA-256 must be rejected at UI layer');
      assert.ok(htmlAdversarial.includes('Verify SHA256SUMS.txt on GitHub'));
      assert.ok(htmlAdversarial.includes(`href="${APP_UPDATE_RELEASES_FALLBACK_URL}"`));

      // Electron fail-closed invariant, port guard (Info) & offline test env exclusion (M10)
      const electronMainSrc = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
      assert.ok(
        electronMainSrc.includes('autoUpdater.autoDownload = false;') &&
          electronMainSrc.includes('autoUpdater.autoInstallOnAppQuit = false;') &&
          electronMainSrc.includes('verifyRunningBinaryAuthenticodeSignatureAsync'),
        'electron/main.ts must keep electron-updater fail-closed on unsigned community builds'
      );
      assert.ok(
        electronMainSrc.includes("if (parsed.port !== '') return false;"),
        'Info: electron/main.ts isAllowedExternalUrl must enforce default HTTPS port (parsed.port === "")'
      );
      assert.equal(
        electronMainSrc.includes('ML_POOLOPS_OFFLINE_TEST_MODE'),
        false,
        'M10: Packaged Electron ALLOWED_CHILD_ENV_KEYS must NEVER include ML_POOLOPS_OFFLINE_TEST_MODE'
      );

      // Pure LF & UTF-8 without BOM verification on ALL modified/untracked files (Gap 12)
      const ownedFiles = [
        'src/shared/appUpdateNotice.ts',
        'src/shared/types.ts',
        'src/server/mintlayerRpc.ts',
        'src/server/configUpdateEngine.ts',
        'src/server/companionInterop.ts',
        'src/server/orchestratorEngine.ts',
        'server.ts',
        'electron/main.ts',
        'src/lib/api.ts',
        'src/components/AppUpdateNoticeBanner.tsx',
        'src/components/MobileCompanion.tsx',
        'src/components/WalletsVault.tsx',
        'src/App.tsx',
        'src/components/SystemSettings.tsx',
        'scripts/verify-app-update-notice.ts',
        'scripts/verify-wave1-companion-security.ts',
        'scripts/verify-wave2-electron-hardening.ts',
        'SECURITY.md',
        'package.json',
        'scripts/release-prep.mjs',
        '.github/workflows/ci.yml',
      ];
      for (const rel of ownedFiles) {
        const buf = fs.readFileSync(path.join(repoRoot, rel));
        assert.ok(
          !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
          `${rel} must be UTF-8 without BOM`
        );
        assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only (found CR byte)`);
      }

      results.push({
        suite: 'APP-UPDATE-5 SSR Banner Rendering, Electron Fail-Closed Check & LF/No-BOM Hygiene',
        detail:
          `Verified React SSR rendering across all 5 banner states (up-to-date, dismissed, verified SHA-256, mismatch warning, adversarial URL sanitization), Electron fail-closed invariants, and pure LF/no-BOM across ${ownedFiles.length} files.`,
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps App Update Notice Verification Suite: ALL PASSED');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}`);
      console.log(`         ${r.detail}`);
    }
    console.log('');
  } finally {
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    if (prevAppVer === undefined) delete process.env.ML_POOLOPS_APP_VERSION;
    else process.env.ML_POOLOPS_APP_VERSION = prevAppVer;
    if (prevOfflineTestMode === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
    else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = prevOfflineTestMode;
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock cleanup
    }
  }
}

runAppUpdateNoticeSuite().catch((err) => {
  console.error('\n[FAIL] App update notice verification suite failed:', err);
  process.exit(1);
});
