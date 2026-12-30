import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SystemSettings } from '../src/components/SystemSettings.tsx';
import { TopSummaryRibbon } from '../src/components/TopSummaryRibbon.tsx';
import { resolveWindowsPowerShellPath } from '../src/server/dpapi.ts';
import {
  ALLOWED_IPV4_TIME_CHECK_ENDPOINTS,
  ALLOWED_TIME_CHECK_URLS,
  MAX_HTTPS_DATE_PROBE_RTT_MS,
  NTP_EPOCH_OFFSET_SECONDS,
  SNTP_IPV4_FALLBACK_HOSTS,
  SNTP_POOL_HOSTS,
  StakingSafeguardsManager,
  W32TM_STRIPCHART_HOST,
  W32TM_STRIPCHART_IPV4_FALLBACK,
  W32TM_STRIPCHART_PERIOD_SECONDS,
  W32TM_STRIPCHART_SAMPLES,
  W32TM_STRIPCHART_TIMEOUT_MS,
  WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
  WINDOWS_TIME_RESYNC_REMEDIATION,
  buildW32tmStripchartArgs,
  filterIndependentHttpsTimeEndpoints,
  normalizeHostNetworkProfile,
  parseFirewallAuditJson,
  parseHttpsDateProbeResponse,
  parseW32tmStripchartOutput,
  querySingleSntpHost,
  querySntpPools,
  queryW32tmStripchartAsync,
  queryW32tmStripchartTargetAsync,
  shouldFallbackW32tmToIpLiteral,
  type ClockProbeMeasurement,
} from '../src/server/stakingSafeguards.ts';
import type { AuditLogEntry, ClockDriftGuardState, OrchestratorState } from '../src/shared/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

interface LoggedEvent {
  category: AuditLogEntry['category'];
  summary: string;
  detail: string;
  severity: AuditLogEntry['severity'];
}

function makeDefaultContext() {
  return {
    peerCount: 11,
    isNodeSynced: true,
    lockedUnbondingPoolCount: 0,
    stagingVaultBalanceMl: 0,
    unitLabel: 'ML',
    blockHeight: 753_131,
    effectiveMlUsdPrice: 0.1,
    mode: 'mainnet' as const,
    liveWalletRpcConnected: true,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  let passed = 0;

  // 1. Allowlist, RTT ceiling, immutability, dead-field removal & CI/release/docs wiring
  {
    assert.ok(Array.isArray(ALLOWED_TIME_CHECK_URLS) && ALLOWED_TIME_CHECK_URLS.length >= 2);
    assert.equal(
      Object.isFrozen(ALLOWED_TIME_CHECK_URLS),
      true,
      'ALLOWED_TIME_CHECK_URLS must be frozen with Object.freeze'
    );
    assert.equal(
      (ALLOWED_TIME_CHECK_URLS as readonly string[]).some((u) => u.includes('api.github.com')),
      false,
      'ALLOWED_TIME_CHECK_URLS must not include https://api.github.com/ (60s CDN-cached Date header)'
    );
    for (const url of ALLOWED_TIME_CHECK_URLS) {
      assert.ok(url.startsWith('https://'), `Time check URL must be HTTPS: ${url}`);
    }
    assert.ok(
      MAX_HTTPS_DATE_PROBE_RTT_MS <= 1_500,
      `MAX_HTTPS_DATE_PROBE_RTT_MS must be <= 1500ms so ±(500 + rtt/2) fits inside 1500ms PoS limit, got ${MAX_HTTPS_DATE_PROBE_RTT_MS}`
    );
    assert.ok(
      500 + MAX_HTTPS_DATE_PROBE_RTT_MS / 2 <= 1_500,
      'Worst-case HTTPS Date uncertainty ±(500 + rtt/2) must remain <= 1500ms'
    );

    const safeguardsSrc = fs.readFileSync(
      path.join(repoRoot, 'src', 'server', 'stakingSafeguards.ts'),
      'utf8'
    );
    assert.equal(
      safeguardsSrc.includes('lastRealClockMeasurement'),
      false,
      'Unused lastRealClockMeasurement field must be removed from stakingSafeguards.ts'
    );

    const ciYml = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.ok(
      ciYml.includes('scripts/verify-clock-drift-guard.ts'),
      '.github/workflows/ci.yml must run scripts/verify-clock-drift-guard.ts'
    );
    const releasePrep = fs.readFileSync(path.join(repoRoot, 'scripts', 'release-prep.mjs'), 'utf8');
    assert.ok(
      releasePrep.includes('scripts/verify-clock-drift-guard.ts'),
      'scripts/release-prep.mjs must include scripts/verify-clock-drift-guard.ts'
    );
    const securityMd = fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8');
    const securityCountMatch = /\ball (\d+) isolated verification scripts\b/.exec(securityMd);
    assert.ok(
      securityMd.includes('scripts/verify-clock-drift-guard.ts') &&
        securityCountMatch !== null &&
        Number(securityCountMatch[1]) >= 13,
      'SECURITY.md must list scripts/verify-clock-drift-guard.ts and verification script count (>= 13)'
    );
    const readmeMd = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    const readmeCountMatch = /\ball (\d+) verification scripts\b/.exec(readmeMd);
    assert.ok(
      readmeCountMatch !== null &&
        Number(readmeCountMatch[1]) >= 13 &&
        readmeMd.includes('verify-clock-drift-guard.ts'),
      'README.md must reference all verification scripts (>= 13) and verify-clock-drift-guard.ts'
    );
    passed += 1;
  }

  // 2. parseHttpsDateProbeResponse rejects 3xx/304, all CDN/proxy cache headers, bogus Date, high RTT, and enforces URL hostname
  {
    const baseNow = Date.parse('2026-12-17T21:26:05.500Z');
    const staleDate = 'Thu, 17 Dec 2026 21:26:00 GMT'; // 5.5s behind (reproduces +5.52s false alert)
    const freshDate = 'Thu, 17 Dec 2026 21:26:05 GMT';
    const mintlayerUrl = 'https://api-server.mintlayer.org/api/v2/chain/tip';
    const googleUrl = 'https://www.google.com/generate_204';

    // Rejects 3xx (including 304 Not Modified), 1xx, 4xx, 5xx, non-integer statuses
    for (const badStatus of [199, 301, 302, 304, 307, 308, 400, 404, 500, 503, Number.NaN, 200.5]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: badStatus, headers: new Headers({ date: freshDate }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject HTTP status ${badStatus}`
      );
    }

    // Rejects Cache-Control bypass variants (RFC 9111 §5.2.2.1, quoted/zero-padded s-maxage, stale-*, malformed/unclosed quotes, non-digit zeros)
    for (const badCc of [
      'public, max-age=60, s-maxage=60',
      'public max-age=60',
      'public, private, max-age=60',
      's-maxage="60"',
      's-maxage=060',
      's-maxage="0001"',
      's-maxage=-0',
      's-maxage=0x0',
      's-maxage=1e-400',
      'max-age=+0',
      'private, max-age=60, s-maxage=30',
      'max-age=60',
      'max-age="060"',
      'max-age=60, private="Set-Cookie"',
      'max-age=60, no-cache="Authorization"',
      'max-age=60, no-store="foo"',
      'ext="unclosed, max-age=60',
      'stale-while-revalidate=30',
      'stale-while-revalidate="030"',
      'stale-if-error=60',
      'stale-if-error="060"',
      'max-age=abc',
      's-maxage=-1',
    ]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: staleDate, 'cache-control': badCc }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject Cache-Control: ${badCc}`
      );
    }

    // Accepts safe Cache-Control directives
    for (const safeCc of [
      'private, no-store, max-age=0',
      'private, max-age=60',
      'no-cache, max-age=60',
      'no-store, max-age=60',
      'max-age=0, s-maxage=0, stale-while-revalidate=0, stale-if-error=0',
    ]) {
      assert.ok(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: freshDate, 'cache-control': safeCc }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ) !== null,
        `Must accept safe Cache-Control: ${safeCc}`
      );
    }

    // Rejects CDN-Cache-Control, Cloudflare-CDN-Cache-Control, Surrogate-Control (including W3C space-delimited syntax)
    for (const hdrName of ['cdn-cache-control', 'cloudflare-cdn-cache-control', 'surrogate-control']) {
      for (const badVal of [
        'max-age=60',
        's-maxage=30',
        'max-age="060"',
        'stale-while-revalidate=15',
        'content="ESI/1.0" max-age=3600',
        'no-store-remote max-age=60',
        'max-age=0 stale-while-revalidate=30',
        'content="unclosed max-age=60',
      ]) {
        assert.equal(
          parseHttpsDateProbeResponse(
            { status: 200, headers: new Headers({ date: staleDate, [hdrName]: badVal }) },
            baseNow - 100,
            baseNow,
            mintlayerUrl
          ),
          null,
          `Must reject ${hdrName}: ${badVal}`
        );
      }
      for (const safeVal of ['max-age=0, no-store', 'content="max-age=3600" max-age=0']) {
        assert.ok(
          parseHttpsDateProbeResponse(
            { status: 200, headers: new Headers({ date: freshDate, [hdrName]: safeVal }) },
            baseNow - 100,
            baseNow,
            mintlayerUrl
          ) !== null,
          `Must accept ${hdrName}: ${safeVal}`
        );
      }
    }

    // Hardened Age parsing (multi-proxy comma-separated, negative, non-numeric, empty, IEEE-754 underflow)
    for (const badAge of [
      '5',
      '0.5',
      `0.${'0'.repeat(325)}1`,
      '0, 5',
      '5, 0',
      '-1',
      '-0',
      '+0',
      '0, -1',
      'abc',
      '0, abc',
      '',
      '0,',
    ]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: staleDate, age: badAge }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject Age: "${badAge}"`
      );
    }
    for (const okAge of ['0', '0, 0', '0.0']) {
      assert.ok(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: freshDate, age: okAge }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ) !== null,
        `Must accept Age: "${okAge}"`
      );
    }

    // Hardened CF-Cache-Status (single & multi-hop comma-separated tokens including EXPIRED)
    for (const badCf of ['HIT', 'STALE', 'UPDATING', 'REVALIDATED', 'EXPIRED', 'MISS, HIT', 'DYNAMIC, EXPIRED', 'BYPASS, STALE']) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: staleDate, 'cf-cache-status': badCf }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject CF-Cache-Status: ${badCf}`
      );
    }

    // Hardened X-Cache & X-Proxy-Cache (TCP_HIT, TCP_MEM_HIT, TCP_RefreshHit, RefreshHit, delimiters, STALE, etc.)
    for (const hdr of ['x-cache', 'x-proxy-cache']) {
      for (const badXCache of [
        'Hit from cloudfront',
        'HIT',
        'MISS, HIT',
        'TCP_HIT',
        'TCP_MEM_HIT',
        'TCP_IMS_HIT/200',
        'TCP_RefreshHit',
        'TCP_REFRESH_UNMODIFIED',
        'proxy1:HIT',
        'HIT:1',
        '(HIT)',
        'status=HIT',
        'MemHit/200',
        'RefreshHit',
        'RefreshHit from cloudfront',
        'STALE',
        'UPDATING',
        'REVALIDATED',
        'EXPIRED',
      ]) {
        assert.equal(
          parseHttpsDateProbeResponse(
            { status: 200, headers: new Headers({ date: staleDate, [hdr]: badXCache }) },
            baseNow - 100,
            baseNow,
            googleUrl
          ),
          null,
          `Must reject ${hdr}: ${badXCache}`
        );
      }
      // Negative false-positive checks: hostnames containing substring "hit" inside letters
      for (const safeXCache of [
        'MISS from white.example.com',
        'MISS from architecture.cdn.net',
      ]) {
        assert.ok(
          parseHttpsDateProbeResponse(
            { status: 200, headers: new Headers({ date: freshDate, [hdr]: safeXCache }) },
            baseNow - 100,
            baseNow,
            googleUrl
          ) !== null,
          `Must accept ${hdr}: ${safeXCache}`
        );
      }
    }

    // RFC 9211 Cache-Status (including escaped quotes, unclosed quotes, and even-quote parity spoofing)
    for (const badCacheStatus of [
      'ExampleCache; hit; ttl=376',
      'ExampleCache; hit=?1',
      'OriginCache; fwd=miss, EdgeCache; hit',
      'EdgeCache; fwd=stale',
      '"Cache \\"1"; hit',
      'ExampleCache; detail="foo\\"bar"; hit',
      'ExampleCache; detail="a\\\\"; hit',
      '"Unclosed; hit',
      '"unclosed; detail="foo"; hit; detail2="bar',
    ]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: staleDate, 'cache-status': badCacheStatus }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject Cache-Status: ${badCacheStatus}`
      );
    }
    for (const okCacheStatus of [
      'ExampleCache; hit=?0; fwd=miss',
      'ExampleCache; fwd=bypass',
      'ExampleCache; fwd=miss; stored',
      'ExampleCache; detail="foo; hit"; fwd=miss',
    ]) {
      assert.ok(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: freshDate, 'cache-status': okCacheStatus }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ) !== null,
        `Must accept Cache-Status: ${okCacheStatus}`
      );
    }

    // X-Cache-Hits
    for (const badHits of ['1', '0, 2', '-1', '-0', `0.${'0'.repeat(325)}1`, 'abc', '']) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: staleDate, 'x-cache-hits': badHits }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject X-Cache-Hits: "${badHits}"`
      );
    }
    assert.ok(
      parseHttpsDateProbeResponse(
        { status: 200, headers: new Headers({ date: freshDate, 'x-cache-hits': '0, 0' }) },
        baseNow - 100,
        baseNow,
        mintlayerUrl
      ) !== null,
      'Must accept X-Cache-Hits: 0, 0'
    );

    // RFC 7234 Warning (110..113, escaped quotes, unclosed quotes, 2-quote parity spoofing)
    for (const badWarning of [
      '110 - "Response is Stale"',
      '110',
      '111 proxy.example:80 "Revalidation Failed"',
      '112 - "Disconnected Operation"',
      '113 - "Heuristic Expiration"',
      '299 - "misc", 110 - "Response is Stale"',
      '299 - "foo\\"bar", 110 - "Response is Stale"',
      '299 - "unclosed, 110 - "Response is Stale',
      '299 - "unclosed, 110 - "Response is Stale"',
    ]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: staleDate, warning: badWarning }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject Warning: ${badWarning}`
      );
    }
    for (const okWarning of [
      '299 - "latency 110 ms"',
      '299 - "misc, 110 inside quote" "Thu, 17 Dec 2026 21:26:05 GMT"',
    ]) {
      assert.ok(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: freshDate, warning: okWarning }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ) !== null,
        `Must accept valid non-stale Warning: ${okWarning}`
      );
    }

    // Strict RFC 9110 IMF-fixdate Date header (rejects Date: 0, ISO-8601, UTC, invalid day/weekday)
    for (const badDate of [
      '0',
      '2026-12-17T21:26:05Z',
      'Thu, 17 Dec 2026 21:26:05 UTC',
      'Thu, 31 Feb 2026 21:26:05 GMT',
      'Thu, 17 Dec 2026 25:00:00 GMT',
      'Fri, 17 Dec 2026 21:26:05 GMT', // 2026-12-17 is Thu, not Fri
      'not-a-date',
    ]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: badDate }) },
          baseNow - 100,
          baseNow,
          mintlayerUrl
        ),
        null,
        `Must reject non-IMF-fixdate Date header: "${badDate}"`
      );
    }

    // Tightened RTT ceiling (1500ms accepted, 1501ms rejected, negative rejected)
    assert.ok(
      parseHttpsDateProbeResponse(
        { status: 200, headers: new Headers({ date: freshDate, 'cf-cache-status': 'DYNAMIC' }) },
        baseNow - 1500,
        baseNow,
        mintlayerUrl
      ) !== null,
      'Must accept RTT exactly at MAX_HTTPS_DATE_PROBE_RTT_MS (1500ms)'
    );
    for (const badRtt of [1501, 2000, -1, Number.NaN]) {
      assert.equal(
        parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: freshDate, 'cf-cache-status': 'DYNAMIC' }) },
          baseNow - (Number.isFinite(badRtt) ? badRtt : 100),
          baseNow,
          mintlayerUrl,
          badRtt
        ),
        null,
        `Must reject out-of-range RTT (${badRtt}ms)`
      );
    }
    assert.equal(
      parseHttpsDateProbeResponse(
        { status: 200, headers: new Headers({ date: freshDate }) },
        baseNow - 100,
        Number.NaN,
        mintlayerUrl,
        100
      ),
      null,
      'Must reject non-finite t1Ms even when rttMsOverride is finite'
    );

    // Accepts live uncached Mintlayer / Google responses & uses strict URL.hostname (not url.includes)
    const mintlayerRes = parseHttpsDateProbeResponse(
      { status: 200, headers: new Headers({ date: freshDate, 'cf-cache-status': 'DYNAMIC' }) },
      baseNow - 200,
      baseNow,
      mintlayerUrl
    );
    assert.ok(mintlayerRes !== null);
    assert.equal(mintlayerRes.measurementMethod, 'https_date');
    assert.equal(mintlayerRes.driftMs, -100);
    assert.equal(mintlayerRes.sourceLabel, 'Mintlayer HTTPS Date Fallback (1s resolution)');
    assert.equal(mintlayerRes.probeUrl, mintlayerUrl);

    const googleRes = parseHttpsDateProbeResponse(
      {
        status: 204,
        headers: new Headers({ date: freshDate, age: '0', 'cache-control': 'private, no-store, max-age=0' }),
      },
      baseNow - 100,
      baseNow,
      googleUrl
    );
    assert.ok(googleRes !== null);
    assert.equal(googleRes.driftMs, -50);
    assert.equal(googleRes.sourceLabel, 'Google HTTPS Date Fallback (1s resolution)');
    assert.equal(googleRes.probeUrl, googleUrl);

    for (const spoofUrl of [
      'https://evil.example/mintlayer.org',
      'https://mintlayer.org.evil.com/api',
      'https://evil.example/google.com',
      'https://notgoogle.com/generate_204',
    ]) {
      const spoofRes = parseHttpsDateProbeResponse(
        { status: 200, headers: new Headers({ date: freshDate }) },
        baseNow - 100,
        baseNow,
        spoofUrl
      );
      assert.ok(spoofRes !== null);
      assert.equal(
        spoofRes.sourceLabel,
        'HTTPS Date Fallback (1s resolution)',
        `Spoofed URL ${spoofUrl} must NOT receive Mintlayer/Google sourceLabel`
      );
    }
    passed += 1;
  }

  // 3. HIGH-1: Coarse https_date CANNOT downgrade millisecond sntp or w32tm_stripchart critical readings,
  //    while millisecond w32tm_stripchart CAN contradict a transient sntp spike
  {
    // 3a. Multi-sample SNTP critical + healthy https_date -> MUST stay CRITICAL (SNTP preserved)
    {
      const logs: LoggedEvent[] = [];
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        { driftMs: 90, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1 },
      ];
      const sg = new StakingSafeguardsManager(
        (category, summary, detail, severity) => logs.push({ category, summary, detail, severity }),
        makeDefaultContext,
        {
          disableAutoStartupProbes: true,
          clockProbeOverride: async () => seq[probeCalls++] ?? null,
          w32TimeStatusOverride: async () => 'running',
        }
      );
      let syncTriggered = false;
      sg.triggerWindowsTimeSync = async () => {
        syncTriggered = true;
        return { ok: true, message: 'synced' };
      };
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2);
        assert.equal(cd.status, 'warning_drift_exceeded', 'https_date must NOT downgrade 3-sample SNTP critical reading');
        assert.equal(cd.alertActive, true);
        assert.equal(cd.driftMs, 4200);
        assert.equal(cd.measurementMethod, 'sntp');
        assert.equal(logs.some((l) => l.severity === 'critical'), true);
        if (process.platform === 'win32') {
          assert.equal(syncTriggered, true);
        }
      } finally {
        sg.dispose();
      }
    }

    // 3b. Multi-sample w32tm_stripchart critical + healthy https_date -> MUST stay CRITICAL
    {
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: -3800, sourceLabel: 'Windows Time Stripchart (3 samples)', measurementMethod: 'w32tm_stripchart', measuredSampleCount: 3 },
        { driftMs: -100, sourceLabel: 'Google HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1 },
      ];
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq[probeCalls++] ?? null,
        w32TimeStatusOverride: async () => 'running',
      });
      sg.triggerWindowsTimeSync = async () => ({ ok: true, message: 'synced' });
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(cd.status, 'warning_drift_exceeded', 'https_date must NOT downgrade 3-sample w32tm_stripchart critical reading');
        assert.equal(cd.alertActive, true);
        assert.equal(cd.driftMs, -3800);
        assert.equal(cd.measurementMethod, 'w32tm_stripchart');
      } finally {
        sg.dispose();
      }
    }

    // 3c. Single-sample SNTP critical + healthy https_date -> fail closed to unknown (neither healthy nor unconfirmed critical)
    {
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (1/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 1 },
        { driftMs: 90, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1 },
      ];
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq[probeCalls++] ?? null,
        w32TimeStatusOverride: async () => 'running',
      });
      let syncTriggered = false;
      sg.triggerWindowsTimeSync = async () => {
        syncTriggered = true;
        return { ok: false, message: 'should not be called' };
      };
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(cd.status, 'unknown', '1-sample SNTP contradicted only by coarse https_date must fail closed to unknown');
        assert.equal(cd.alertActive, false);
        assert.equal(syncTriggered, false);
      } finally {
        sg.dispose();
      }
    }

    // 3d. Millisecond w32tm_stripchart CAN contradict a transient SNTP spike -> healthy
    {
      const logs: LoggedEvent[] = [];
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        { driftMs: 14, sourceLabel: 'Windows Time Stripchart (3 samples)', measurementMethod: 'w32tm_stripchart', measuredSampleCount: 3 },
      ];
      const sg = new StakingSafeguardsManager(
        (category, summary, detail, severity) => logs.push({ category, summary, detail, severity }),
        makeDefaultContext,
        {
          disableAutoStartupProbes: true,
          clockProbeOverride: async () => seq[probeCalls++] ?? null,
          w32TimeStatusOverride: async () => 'running',
        }
      );
      let syncTriggered = false;
      sg.triggerWindowsTimeSync = async () => {
        syncTriggered = true;
        return { ok: false, message: 'should not be called' };
      };
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2);
        assert.equal(cd.status, 'healthy', 'Millisecond w32tm_stripchart must be allowed to contradict transient SNTP spike');
        assert.equal(cd.alertActive, false);
        assert.equal(cd.driftMs, 14);
        assert.equal(syncTriggered, false);
        assert.equal(logs.some((l) => l.severity === 'critical'), false);
      } finally {
        sg.dispose();
      }
    }

    // 3e. Multi-sample SNTP critical (+4200ms) + OPPOSITE-SIGN coarse https_date (-4100ms) MUST stay CRITICAL
    //     and must pass allowHttpsFallback: false on confirm
    {
      let probeCalls = 0;
      const seenAllowHttps: Array<boolean | undefined> = [];
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        { driftMs: -4100, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1 },
      ];
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async (opts) => {
          seenAllowHttps.push(opts?.allowHttpsFallback);
          return seq[probeCalls++] ?? null;
        },
        w32TimeStatusOverride: async () => 'running',
      });
      sg.triggerWindowsTimeSync = async () => ({ ok: true, message: 'synced' });
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2);
        assert.equal(seenAllowHttps[1], false, 'Multi-sample NTP critical confirm must set allowHttpsFallback: false');
        assert.equal(cd.status, 'warning_drift_exceeded', 'Opposite-sign coarse https_date must NOT suppress 3-sample SNTP critical reading');
        assert.equal(cd.alertActive, true);
        assert.equal(cd.driftMs, 4200);
        assert.equal(cd.measurementMethod, 'sntp');
      } finally {
        sg.dispose();
      }
    }

    // 3f. Single-sample SNTP critical (+4200ms): opposite-sign https_date fails closed to unknown,
    //     while same-sign critical https_date confirms critical (retaining SNTP rank)
    {
      let callsOpp = 0;
      const sgOpp = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () =>
          callsOpp++ === 0
            ? { driftMs: 4200, sourceLabel: 'SNTP (1/3)', measurementMethod: 'sntp', measuredSampleCount: 1 }
            : { driftMs: -4100, sourceLabel: 'HTTPS', measurementMethod: 'https_date', measuredSampleCount: 1 },
        w32TimeStatusOverride: async () => 'running',
      });
      try {
        await sgOpp.checkClockDrift(false);
        assert.equal(sgOpp.getState().clockDrift.status, 'unknown');
        assert.equal(sgOpp.getState().clockDrift.alertActive, false);
      } finally {
        sgOpp.dispose();
      }

      let callsSame = 0;
      const sgSame = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () =>
          callsSame++ === 0
            ? { driftMs: 4200, sourceLabel: 'SNTP (1/3)', measurementMethod: 'sntp', measuredSampleCount: 1 }
            : { driftMs: 4000, sourceLabel: 'HTTPS', measurementMethod: 'https_date', measuredSampleCount: 1 },
        w32TimeStatusOverride: async () => 'running',
      });
      sgSame.triggerWindowsTimeSync = async () => ({ ok: true, message: 'synced' });
      try {
        await sgSame.checkClockDrift(false);
        assert.equal(sgSame.getState().clockDrift.status, 'warning_drift_exceeded');
        assert.equal(sgSame.getState().clockDrift.measurementMethod, 'sntp');
        assert.equal(sgSame.getState().clockDrift.driftMs, 4200);
      } finally {
        sgSame.dispose();
      }
    }
    passed += 1;
  }

  // 4. MEDIUM-3: Opposite-sign critical contradictions & confirmProbe === null sample-count gating
  {
    // 4a. Opposite-sign critical (+4200ms then -4100ms) -> fail closed to unknown
    {
      const logs: LoggedEvent[] = [];
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        { driftMs: -4100, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
      ];
      const sg = new StakingSafeguardsManager(
        (category, summary, detail, severity) => logs.push({ category, summary, detail, severity }),
        makeDefaultContext,
        {
          disableAutoStartupProbes: true,
          clockProbeOverride: async () => seq[probeCalls++] ?? null,
          w32TimeStatusOverride: async () => 'running',
        }
      );
      let syncTriggered = false;
      sg.triggerWindowsTimeSync = async () => {
        syncTriggered = true;
        return { ok: false, message: 'should not be called' };
      };
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2);
        assert.equal(cd.status, 'unknown', 'Opposite-sign critical readings must fail closed to unknown');
        assert.equal(cd.alertActive, false);
        assert.equal(syncTriggered, false);
        assert.equal(logs.some((l) => l.severity === 'critical'), false);
      } finally {
        sg.dispose();
      }
    }

    // 4b. confirmProbe === null: fail closed for https_date, 1-sample sntp, 1-sample w32tm_stripchart;
    //     retain critical ONLY for >=2 samples on sntp or w32tm_stripchart
    const nullConfirmCases: Array<{
      label: string;
      initial: ClockProbeMeasurement;
      expectedStatus: 'unknown' | 'warning_drift_exceeded';
      expectedAlert: boolean;
    }> = [
      {
        label: 'https_date (1 sample) + null confirm -> unknown',
        initial: { driftMs: 5520, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[0] },
        expectedStatus: 'unknown',
        expectedAlert: false,
      },
      {
        label: 'sntp (1 sample) + null confirm -> unknown',
        initial: { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (1/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 1 },
        expectedStatus: 'unknown',
        expectedAlert: false,
      },
      {
        label: 'w32tm_stripchart (1 sample) + null confirm -> unknown',
        initial: { driftMs: 4200, sourceLabel: 'Windows Time Stripchart (1 sample)', measurementMethod: 'w32tm_stripchart', measuredSampleCount: 1 },
        expectedStatus: 'unknown',
        expectedAlert: false,
      },
      {
        label: 'sntp (2 samples) + null confirm -> retains critical',
        initial: { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (2/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 2 },
        expectedStatus: 'warning_drift_exceeded',
        expectedAlert: true,
      },
      {
        label: 'w32tm_stripchart (3 samples) + null confirm -> retains critical',
        initial: { driftMs: -3900, sourceLabel: 'Windows Time Stripchart (3 samples)', measurementMethod: 'w32tm_stripchart', measuredSampleCount: 3 },
        expectedStatus: 'warning_drift_exceeded',
        expectedAlert: true,
      },
    ];

    for (const tc of nullConfirmCases) {
      let probeCalls = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => (probeCalls++ === 0 ? tc.initial : null),
        w32TimeStatusOverride: async () => 'running',
      });
      let syncTriggered = false;
      sg.triggerWindowsTimeSync = async () => {
        syncTriggered = true;
        return { ok: true, message: 'synced' };
      };
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2, tc.label);
        assert.equal(cd.status, tc.expectedStatus, tc.label);
        assert.equal(cd.alertActive, tc.expectedAlert, tc.label);
        if (!tc.expectedAlert) {
          assert.equal(syncTriggered, false, `${tc.label}: must not auto-sync`);
        } else if (process.platform === 'win32') {
          assert.equal(syncTriggered, true, `${tc.label}: must auto-sync on Windows`);
        }
      } finally {
        sg.dispose();
      }
    }
    passed += 1;
  }

  // 5. MEDIUM-2: https_date amber (>500ms) requires confirmation re-probe & rotates excludeHttpsUrl
  {
    // 5a. Cold-handshake https_date amber (+750ms) cleared by healthy confirmation -> healthy, no warning log
    {
      const logs: LoggedEvent[] = [];
      const seenExcludeUrls: Array<string | undefined> = [];
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        {
          driftMs: 750,
          sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)',
          measurementMethod: 'https_date',
          measuredSampleCount: 1,
          probeUrl: ALLOWED_TIME_CHECK_URLS[0],
        },
        {
          driftMs: 60,
          sourceLabel: 'Google HTTPS Date Fallback (1s resolution)',
          measurementMethod: 'https_date',
          measuredSampleCount: 1,
          probeUrl: ALLOWED_TIME_CHECK_URLS[1],
        },
      ];
      const sg = new StakingSafeguardsManager(
        (category, summary, detail, severity) => logs.push({ category, summary, detail, severity }),
        makeDefaultContext,
        {
          disableAutoStartupProbes: true,
          clockProbeOverride: async (opts) => {
            seenExcludeUrls.push(opts?.excludeHttpsUrl);
            return seq[probeCalls++] ?? null;
          },
          w32TimeStatusOverride: async () => 'running',
        }
      );
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2, 'https_date amber (>500ms) must trigger confirmation re-probe');
        assert.equal(seenExcludeUrls[0], undefined);
        assert.equal(
          seenExcludeUrls[1],
          ALLOWED_TIME_CHECK_URLS[0],
          'Confirmation re-probe after https_date must exclude initial probeUrl'
        );
        assert.equal(cd.status, 'healthy', 'Healthy confirmation must avert false HTTPS amber warning');
        assert.equal(cd.driftMs, 60);
        assert.equal(logs.length, 0, 'Must emit zero warning logs when false amber is averted');
      } finally {
        sg.dispose();
      }
    }

    // 5b. Unconfirmed https_date amber (+750ms) + null -> fails closed to unknown
    {
      let probeCalls = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () =>
          probeCalls++ === 0
            ? {
                driftMs: 750,
                sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)',
                measurementMethod: 'https_date',
                measuredSampleCount: 1,
                probeUrl: ALLOWED_TIME_CHECK_URLS[0],
              }
            : null,
        w32TimeStatusOverride: async () => 'running',
      });
      try {
        await sg.checkClockDrift(false);
        assert.equal(probeCalls, 2);
        assert.equal(sg.getState().clockDrift.status, 'unknown');
      } finally {
        sg.dispose();
      }
    }

    // 5c. Opposite-sign https_date amber (+750ms then -720ms) and critical->opposite-sign-amber (+4200ms then -750ms) -> fail closed to unknown
    {
      let probeCalls = 0;
      const seq: ClockProbeMeasurement[] = [
        { driftMs: 750, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[0] },
        { driftMs: -720, sourceLabel: 'Google HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[1] },
      ];
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq[probeCalls++] ?? null,
        w32TimeStatusOverride: async () => 'running',
      });
      try {
        await sg.checkClockDrift(false);
        assert.equal(sg.getState().clockDrift.status, 'unknown');
      } finally {
        sg.dispose();
      }

      let probeCalls2 = 0;
      const seq2: ClockProbeMeasurement[] = [
        { driftMs: 4200, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[0] },
        { driftMs: -750, sourceLabel: 'Google HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[1] },
      ];
      const sg2 = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq2[probeCalls2++] ?? null,
        w32TimeStatusOverride: async () => 'running',
      });
      try {
        await sg2.checkClockDrift(false);
        assert.equal(
          sg2.getState().clockDrift.status,
          'unknown',
          'Initial https_date critical followed by opposite-sign https_date amber must fail closed to unknown'
        );
      } finally {
        sg2.dispose();
      }
    }

    // 5d. Healthy first probe does NOT make an unnecessary second probe
    {
      let probeCalls = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => {
          probeCalls += 1;
          return {
            driftMs: 12,
            sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)',
            measurementMethod: 'sntp',
            measuredSampleCount: 3,
          };
        },
        w32TimeStatusOverride: async () => 'running',
      });
      try {
        await sg.checkClockDrift(false);
        assert.equal(probeCalls, 1, 'Healthy initial check should not re-probe');
        assert.equal(sg.getState().clockDrift.status, 'healthy');
      } finally {
        sg.dispose();
      }
    }
    passed += 1;
  }

  // 6. MEDIUM-4: triggerWindowsTimeSync() shares confirmation guard, clears stale error fields on healthy check,
  //    preserves error fields on failed sync, and serializes concurrent checkClockDrift/triggerWindowsTimeSync
  {
    // 6a. triggerWindowsTimeSync() confirms transient critical post-sync spike -> healthy (no false CRITICAL!)
    {
      let probeCalls = 0;
      const seq: Array<ClockProbeMeasurement | null> = [
        { driftMs: 5520, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[0] },
        { driftMs: 11, sourceLabel: 'Windows Time Stripchart (3 samples)', measurementMethod: 'w32tm_stripchart', measuredSampleCount: 3 },
      ];
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq[probeCalls++] ?? null,
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => ({ ok: true, accessDenied: false, errorText: null }),
      });
      try {
        const res = await sg.triggerWindowsTimeSync();
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2, 'triggerWindowsTimeSync must use shared confirmation guard');
        assert.equal(res.ok, true);
        assert.equal(cd.status, 'healthy');
        assert.equal(cd.alertActive, false);
        assert.equal(cd.driftMs, 11);
      } finally {
        sg.dispose();
      }
    }

    // 6b. triggerWindowsTimeSync() fails closed to unknown on unconfirmed https_date critical spike
    {
      let probeCalls = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () =>
          probeCalls++ === 0
            ? { driftMs: 5520, sourceLabel: 'Mintlayer HTTPS Date Fallback (1s resolution)', measurementMethod: 'https_date', measuredSampleCount: 1, probeUrl: ALLOWED_TIME_CHECK_URLS[0] }
            : null,
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => ({ ok: true, accessDenied: false, errorText: null }),
      });
      try {
        const res = await sg.triggerWindowsTimeSync();
        const cd = sg.getState().clockDrift;
        assert.equal(probeCalls, 2);
        assert.equal(res.ok, false);
        assert.equal(cd.status, 'unknown');
        assert.equal(cd.alertActive, false);
      } finally {
        sg.dispose();
      }
    }

    // 6c. Failed triggerWindowsTimeSync() preserves elevation/remediation/error fields,
    //     amber check keeps them, subsequent healthy checkClockDrift() clears all three!
    {
      const seq: ClockProbeMeasurement[] = [
        // 1st probe (inside failed triggerWindowsTimeSync): healthy clock, but w32tm /resync returned Access Denied
        { driftMs: 15, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        // 2nd probe (checkClockDrift): amber drift (still elevated -> keep remediation fields)
        { driftMs: 650, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        // 3rd probe (checkClockDrift): healthy -> MUST clear stale elevation/remediation/error fields
        { driftMs: 9, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
      ];
      let idx = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq[idx++] ?? null,
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => ({
          ok: false,
          accessDenied: true,
          errorText: 'The following error occurred: Access is denied. (0x80070005)',
        }),
      });
      try {
        const syncRes = await sg.triggerWindowsTimeSync();
        let cd = sg.getState().clockDrift;
        assert.equal(syncRes.ok, false);
        assert.equal(syncRes.requiresElevation, true);
        assert.equal(syncRes.remediationCommand, WINDOWS_TIME_RESYNC_REMEDIATION);
        assert.equal(cd.requiresElevationForResync, true, 'Failed sync must preserve requiresElevationForResync');
        assert.equal(cd.remediationCommand, WINDOWS_TIME_RESYNC_REMEDIATION, 'Failed sync must preserve remediationCommand');
        assert.ok(cd.lastResyncError && cd.lastResyncError.includes('0x80070005'), 'Failed sync must preserve lastResyncError');

        // Amber check must NOT clear error fields yet
        await sg.checkClockDrift(false);
        cd = sg.getState().clockDrift;
        assert.equal(cd.status, 'amber_drift_warning');
        assert.equal(cd.requiresElevationForResync, true);
        assert.equal(cd.remediationCommand, WINDOWS_TIME_RESYNC_REMEDIATION);

        // Subsequent healthy checkClockDrift MUST clear all stale resync error fields
        await sg.checkClockDrift(false);
        cd = sg.getState().clockDrift;
        assert.equal(cd.status, 'healthy');
        assert.equal(cd.requiresElevationForResync, false, 'Healthy check must clear stale requiresElevationForResync');
        assert.equal(cd.remediationCommand, null, 'Healthy check must clear stale remediationCommand');
        assert.equal(cd.lastResyncError, null, 'Healthy check must clear stale lastResyncError');
      } finally {
        sg.dispose();
      }
    }

    // 6d. Concurrency serialization: slow checkClockDrift() cannot overwrite a subsequent checkClockDrift() or triggerWindowsTimeSync()
    {
      let inFlight = 0;
      let maxInFlight = 0;
      let probeIdx = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const myIdx = probeIdx++;
          try {
            if (myIdx === 0) {
              await delay(80); // Slow first checkClockDrift
              return { driftMs: 320, sourceLabel: 'SNTP slow', measurementMethod: 'sntp', measuredSampleCount: 3 };
            }
            if (myIdx === 1) {
              await delay(10); // Fast second checkClockDrift
              return { driftMs: 42, sourceLabel: 'SNTP fast', measurementMethod: 'sntp', measuredSampleCount: 3 };
            }
            await delay(10); // Final triggerWindowsTimeSync post-sync probe
            return { driftMs: 7, sourceLabel: 'SNTP post-sync', measurementMethod: 'sntp', measuredSampleCount: 3 };
          } finally {
            inFlight -= 1;
          }
        },
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => {
          await delay(20);
          return { ok: true, accessDenied: false, errorText: null };
        },
      });
      try {
        await Promise.all([
          sg.checkClockDrift(false),
          sg.checkClockDrift(false),
          sg.triggerWindowsTimeSync(),
        ]);
        assert.equal(maxInFlight, 1, 'Clock probe operations must be strictly serialized (maxInFlight === 1)');
        assert.equal(sg.getState().clockDrift.driftMs, 7, 'Final state must reflect latest queued operation, not slow stale call');
        assert.equal(sg.getState().clockDrift.status, 'healthy');
      } finally {
        sg.dispose();
      }
    }

    // 6e. Real auto-sync inside checkClockDrift() does NOT deadlock with enqueueClockOp lock
    {
      let resyncCalls = 0;
      let probeIdx = 0;
      const seq: ClockProbeMeasurement[] = [
        { driftMs: 4200, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        { driftMs: 4180, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
        { driftMs: 8, sourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)', measurementMethod: 'sntp', measuredSampleCount: 3 },
      ];
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => seq[probeIdx++] ?? null,
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => {
          resyncCalls += 1;
          return { ok: true, accessDenied: false, errorText: null };
        },
      });
      try {
        await sg.checkClockDrift(false);
        const cd = sg.getState().clockDrift;
        if (process.platform === 'win32') {
          assert.equal(resyncCalls, 1, 'Confirmed critical drift must invoke real triggerWindowsTimeSync without deadlock');
          assert.equal(cd.status, 'healthy');
          assert.equal(cd.driftMs, 8);
          assert.equal(cd.lastSyncSucceeded, true);
        } else {
          assert.equal(cd.status, 'warning_drift_exceeded');
        }
      } finally {
        sg.dispose();
      }
    }

    // 6f. Stale auto-sync from concurrent critical check #1 is skipped if queued check #2 already measured healthy!
    {
      let probeIdx = 0;
      let resyncCalls = 0;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => {
          const i = probeIdx++;
          if (i === 0) return { driftMs: 4200, sourceLabel: 'SNTP', measurementMethod: 'sntp', measuredSampleCount: 3 };
          if (i === 1) return { driftMs: 4180, sourceLabel: 'SNTP', measurementMethod: 'sntp', measuredSampleCount: 3 };
          return { driftMs: 10, sourceLabel: 'SNTP', measurementMethod: 'sntp', measuredSampleCount: 3 };
        },
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => {
          resyncCalls += 1;
          return { ok: false, accessDenied: true, errorText: 'Access is denied (0x80070005)' };
        },
      });
      try {
        await Promise.all([sg.checkClockDrift(false), sg.checkClockDrift(false)]);
        const cd = sg.getState().clockDrift;
        assert.equal(resyncCalls, 0, 'Deferred auto-sync must be skipped once a newer queued check already verified healthy');
        assert.equal(cd.status, 'healthy');
        assert.equal(cd.requiresElevationForResync, false);
        assert.equal(cd.lastResyncError, null);
      } finally {
        sg.dispose();
      }
    }

    // 6g. Unexpected throw inside triggerWindowsTimeSync() never leaves status stuck at 'syncing' or deadlocks queue
    {
      let shouldThrow = true;
      const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
        disableAutoStartupProbes: true,
        clockProbeOverride: async () => ({
          driftMs: 12,
          sourceLabel: 'SNTP',
          measurementMethod: 'sntp',
          measuredSampleCount: 3,
        }),
        w32TimeStatusOverride: async () => 'running',
        w32tmResyncOverride: async () => {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error('simulated override failure');
          }
          return { ok: true, accessDenied: false, errorText: null };
        },
      });
      try {
        await assert.rejects(() => sg.triggerWindowsTimeSync(), /simulated override failure/);
        assert.equal(sg.getState().clockDrift.status, 'unknown', 'Status must recover from syncing to unknown on throw');
        await sg.checkClockDrift(false);
        assert.equal(sg.getState().clockDrift.status, 'healthy', 'Queue must remain operational after a thrown op');
      } finally {
        sg.dispose();
      }
    }
    passed += 1;
  }

  // 7. End-to-end measureHttpsDateFallback: full fetch request assertions, cross-URL HTTPS confirmation,
  //    monotonic performance.now() RTT, disposal cancellation, and AbortController timeout alignment
  {
    const origFetch = globalThis.fetch;
    const origPerfNow = performance.now.bind(performance);
    const origDateNow = Date.now;

    try {
      // 7a. Full fetch request assertions + skipping cached URL #1 to accept uncached URL #2
      {
        const seenRequests: Array<{
          url: string;
          method?: string;
          cache?: RequestCache;
          redirect?: RequestRedirect;
          hasAbortSignal: boolean;
          userAgent: string | null;
          cacheControl: string | null;
          pragma: string | null;
        }> = [];
        const nowMs = Date.now();
        const staleUtc = new Date(nowMs - 6000).toUTCString();
        const freshUtc = new Date(nowMs).toUTCString();

        let callIdx = 0;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const hdrs = new Headers(init?.headers);
          seenRequests.push({
            url,
            method: init?.method,
            cache: init?.cache,
            redirect: init?.redirect,
            hasAbortSignal: init?.signal instanceof AbortSignal,
            userAgent: hdrs.get('user-agent'),
            cacheControl: hdrs.get('cache-control'),
            pragma: hdrs.get('pragma'),
          });
          callIdx += 1;
          if (callIdx === 1) {
            return new Response(null, {
              status: 200,
              headers: { date: staleUtc, 'cache-control': 'public, max-age=60, s-maxage=60' },
            });
          }
          return new Response(null, { status: 204, headers: { date: freshUtc } });
        }) as typeof fetch;

        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
        });
        try {
          const fallback = await (
            sg as unknown as {
              measureHttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
            }
          ).measureHttpsDateFallback();
          assert.ok(fallback !== null, 'Must skip cached first URL and accept uncached second URL');
          assert.equal(fallback.measurementMethod, 'https_date');
          assert.equal(fallback.probeUrl, ALLOWED_TIME_CHECK_URLS[1]);
          assert.ok(Math.abs(fallback.driftMs) < 1500);
          assert.equal(seenRequests.length, 2);
          for (const req of seenRequests) {
            assert.equal(req.method, 'HEAD', `Must send HEAD to ${req.url}`);
            assert.equal(req.cache, 'no-store', `Must pass cache: 'no-store' to ${req.url}`);
            assert.equal(req.redirect, 'error', `Must pass redirect: 'error' to ${req.url}`);
            assert.equal(req.hasAbortSignal, true, `Must attach AbortSignal to ${req.url}`);
            assert.equal(req.userAgent, 'ML-PoolOps-ClockGuard');
            assert.ok(
              req.cacheControl && /no-cache/i.test(req.cacheControl) && /no-store/i.test(req.cacheControl),
              `Must pass Cache-Control: no-cache, no-store to ${req.url}`
            );
            assert.equal(req.pragma, 'no-cache', `Must pass Pragma: no-cache to ${req.url}`);
          }
        } finally {
          sg.dispose();
        }
      }

      // 7b. Cross-URL HTTPS confirmation: single skewed URL #0 CANNOT self-confirm when URL #1 is unreachable
      {
        const requestedUrls: string[] = [];
        const nowMs = Date.now();
        const skewedUtc = new Date(nowMs - 6000).toUTCString(); // +5.5s drift

        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          requestedUrls.push(url);
          if (url === ALLOWED_TIME_CHECK_URLS[0]) {
            return new Response(null, { status: 200, headers: { date: skewedUtc, 'cf-cache-status': 'DYNAMIC' } });
          }
          return new Response(null, { status: 503, headers: { date: skewedUtc } });
        }) as typeof fetch;

        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
          clockProbeOverride: async (opts) =>
            (
              sg as unknown as {
                measureHttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
              }
            ).measureHttpsDateFallback(opts?.excludeHttpsUrl),
          w32TimeStatusOverride: async () => 'running',
        });
        try {
          await sg.checkClockDrift(false);
          const cd = sg.getState().clockDrift;
          assert.deepEqual(
            requestedUrls,
            [ALLOWED_TIME_CHECK_URLS[0], ALLOWED_TIME_CHECK_URLS[1]],
            'Confirmation re-probe must exclude URL #0 and query only URL #1'
          );
          assert.equal(cd.status, 'unknown', 'Single skewed HTTPS origin must NOT self-confirm when second URL fails');
          assert.equal(cd.alertActive, false);
        } finally {
          sg.dispose();
        }
      }

      // 7c. Cross-URL HTTPS confirmation: healthy URL #1 overrides skewed URL #0;
      //     both independent URLs returning same-sign critical DOES confirm critical!
      {
        const requestedUrls: string[] = [];
        const nowMs = Date.now();
        const skewedUtc = new Date(nowMs - 6000).toUTCString();
        const freshUtc = new Date(nowMs).toUTCString();

        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          requestedUrls.push(url);
          if (url === ALLOWED_TIME_CHECK_URLS[0]) {
            return new Response(null, { status: 200, headers: { date: skewedUtc, 'cf-cache-status': 'DYNAMIC' } });
          }
          return new Response(null, { status: 204, headers: { date: freshUtc } });
        }) as typeof fetch;

        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
          clockProbeOverride: async (opts) =>
            (
              sg as unknown as {
                measureHttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
              }
            ).measureHttpsDateFallback(opts?.excludeHttpsUrl),
          w32TimeStatusOverride: async () => 'running',
        });
        try {
          await sg.checkClockDrift(false);
          const cd = sg.getState().clockDrift;
          assert.deepEqual(requestedUrls, [ALLOWED_TIME_CHECK_URLS[0], ALLOWED_TIME_CHECK_URLS[1]]);
          assert.equal(cd.status, 'healthy', 'Healthy independent URL #1 must override skewed URL #0');
          assert.equal(cd.alertActive, false);
        } finally {
          sg.dispose();
        }

        // Now BOTH independent URLs confirm same-sign critical drift (+5.5s) -> MUST escalate to critical
        const bothCriticalUrls: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          bothCriticalUrls.push(url);
          return new Response(null, { status: 200, headers: { date: skewedUtc, 'cf-cache-status': 'DYNAMIC' } });
        }) as typeof fetch;

        const sg2 = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
          clockProbeOverride: async (opts) =>
            (
              sg2 as unknown as {
                measureHttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
              }
            ).measureHttpsDateFallback(opts?.excludeHttpsUrl),
          w32TimeStatusOverride: async () => 'running',
        });
        sg2.triggerWindowsTimeSync = async () => ({ ok: false, message: 'mocked' });
        try {
          await sg2.checkClockDrift(false);
          const cd = sg2.getState().clockDrift;
          assert.deepEqual(bothCriticalUrls, [ALLOWED_TIME_CHECK_URLS[0], ALLOWED_TIME_CHECK_URLS[1]]);
          assert.equal(cd.status, 'warning_drift_exceeded', 'Cross-URL confirmed same-sign critical drift must escalate');
          assert.equal(cd.alertActive, true);
        } finally {
          sg2.dispose();
        }
      }

      // 7d. Monotonic performance.now() RTT: survives wall-clock backward step AND rejects >1500ms monotonic RTT
      {
        const baseWall = Date.parse('2026-12-17T21:26:05.500Z');
        const freshUtc = 'Thu, 17 Dec 2026 21:26:05 GMT';
        let perfCounter = 1000;
        let perfStep = 120; // 120ms monotonic RTT
        let wallClock = baseWall + 10_000;

        performance.now = () => {
          const val = perfCounter;
          perfCounter += perfStep;
          return val;
        };
        Date.now = () => wallClock;

        globalThis.fetch = (async () => {
          // Simulate wall clock stepping backward by -10,000ms mid-request (Date.now RTT would be -10,000ms!)
          wallClock = baseWall;
          return new Response(null, { status: 200, headers: { date: freshUtc, 'cf-cache-status': 'DYNAMIC' } });
        }) as typeof fetch;

        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
        });
        try {
          const okRes = await (
            sg as unknown as { measureHttpsDateFallback: () => Promise<ClockProbeMeasurement | null> }
          ).measureHttpsDateFallback();
          assert.ok(okRes !== null, 'Monotonic 120ms RTT must succeed even when wall clock steps backwards -10s');
          assert.equal(okRes.driftMs, -60); // t1(.500) - (.000 + 500 + 120/2) = -60ms

          // Now simulate monotonic RTT > 1500ms even though Date.now() stays constant
          perfStep = 1600;
          const slowRes = await (
            sg as unknown as { measureHttpsDateFallback: () => Promise<ClockProbeMeasurement | null> }
          ).measureHttpsDateFallback();
          assert.equal(slowRes, null, 'Monotonic RTT > 1500ms must be rejected even if Date.now() did not advance');
        } finally {
          performance.now = origPerfNow;
          Date.now = origDateNow;
          sg.dispose();
        }
      }

      // 7e. Disposal inside measureHttpsDateFallback aborts active fetch and stops loop
      {
        let fetchCount = 0;
        let aborted = false;
        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
        });
        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
          fetchCount += 1;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('Aborted'));
            });
            // Dispose while first request is in flight
            setImmediate(() => sg.dispose());
          });
        }) as typeof fetch;
        const res = await (
          sg as unknown as { measureHttpsDateFallback: () => Promise<ClockProbeMeasurement | null> }
        ).measureHttpsDateFallback();
        assert.equal(res, null);
        assert.equal(aborted, true, 'dispose() must abort active HTTPS fallback AbortController');
        assert.equal(fetchCount, 1, 'measureHttpsDateFallback must check this.disposed and not start URL #2');
      }

      // 7f. AbortController timeout aligns to MAX_HTTPS_DATE_PROBE_RTT_MS (1500ms, not old 3500ms)
      {
        let timedOut = false;
        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
        });
        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              timedOut = true;
              reject(new Error('Timeout'));
            });
          });
        }) as typeof fetch;
        const started = origPerfNow();
        try {
          const res = await (
            sg as unknown as {
              measureHttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
            }
          ).measureHttpsDateFallback(ALLOWED_TIME_CHECK_URLS[0]);
          const elapsed = origPerfNow() - started;
          assert.equal(res, null);
          assert.equal(timedOut, true, 'Stalled HTTPS fallback fetch must be aborted by timeout');
          assert.ok(
            elapsed >= MAX_HTTPS_DATE_PROBE_RTT_MS - 150 && elapsed < 2_800,
            `AbortController timeout must align to ${MAX_HTTPS_DATE_PROBE_RTT_MS}ms (elapsed ${Math.round(elapsed)}ms)`
          );
        } finally {
          sg.dispose();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      performance.now = origPerfNow;
      Date.now = origDateNow;
    }
    passed += 1;
  }

  // 8. LOW-1: Windows PowerShell multi-NIC / VPN / -IncludeHidden / transient disconnect & NLA Identifying... / physical Public negative controls / zero CLIXML
  {
    assert.ok(
      WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET.includes('Get-NetAdapter -IncludeHidden'),
      'WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET must pass -IncludeHidden to Get-NetAdapter'
    );
    assert.equal(
      WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET.includes('else { $profiles }'),
      false,
      'WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET must never fall back to unfiltered $profiles (VPN/virtual/disconnected adapters)'
    );
    for (const vpnToken of [
      'ExpressVPN',
      'CloudflareWARP',
      'Private Internet Access',
      'IVPN',
      'NordLynx',
      'ProtonVPN',
      'Mullvad',
      'Surfshark',
      'CyberGhost',
      'Windscribe',
      'Tailscale',
      'WireGuard',
    ]) {
      assert.ok(
        WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET.includes(vpnToken),
        `$virtualPattern must include ${vpnToken}`
      );
    }

    // Pure TS boundary checks: numeric & string profile normalization and Unknown/Public firewall parsing
    assert.equal(normalizeHostNetworkProfile(0), 'Public');
    assert.equal(normalizeHostNetworkProfile('0'), 'Public');
    assert.equal(normalizeHostNetworkProfile('Public'), 'Public');
    assert.equal(normalizeHostNetworkProfile(1), 'Private');
    assert.equal(normalizeHostNetworkProfile('1'), 'Private');
    assert.equal(normalizeHostNetworkProfile('Private'), 'Private');
    assert.equal(normalizeHostNetworkProfile(2), 'DomainAuthenticated');
    assert.equal(normalizeHostNetworkProfile('2'), 'DomainAuthenticated');
    assert.equal(normalizeHostNetworkProfile('DomainAuthenticated'), 'DomainAuthenticated');
    assert.equal(normalizeHostNetworkProfile('domain'), 'DomainAuthenticated');
    assert.equal(normalizeHostNetworkProfile('Unknown'), 'Unknown');
    assert.equal(normalizeHostNetworkProfile(''), 'Unknown');
    assert.equal(normalizeHostNetworkProfile(null), 'Unknown');

    const privateOnlyRule = {
      Name: 'ml-p2p-in',
      DisplayName: 'ML-PoolOps - Mintlayer node-daemon (P2P In)',
      Enabled: 'True',
      Action: 'Allow',
      Direction: 'Inbound',
      Profile: 'Private',
      LocalPort: '3031',
      Protocol: 'TCP',
      Program: 'C:\\Program Files\\Mintlayer\\node-daemon.exe',
    };
    const fwUnknown = parseFirewallAuditJson(
      JSON.stringify({ rules: [privateOnlyRule], activeProfile: 'Unknown' })
    );
    assert.equal(fwUnknown.activeNetworkProfile, 'Unknown');
    assert.equal(fwUnknown.publicProfileWarning, false);
    assert.equal(fwUnknown.firewallRuleStatus, 'verified');

    const fwPublicNumeric = parseFirewallAuditJson(
      JSON.stringify({ rules: [privateOnlyRule], activeProfile: '0' })
    );
    assert.equal(fwPublicNumeric.activeNetworkProfile, 'Public');
    assert.equal(fwPublicNumeric.publicProfileWarning, true);

    if (process.platform === 'win32') {
      const runPsEncoded = (script: string, label: string): string => {
        const enc = Buffer.from(script, 'utf16le').toString('base64');
        const res = spawnSync(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
          { encoding: 'utf8', windowsHide: true }
        );
        assert.equal(res.error, undefined, `${label}: PowerShell spawn failed: ${res.error?.message}`);
        assert.equal(res.status, 0, `${label}: PowerShell exited ${res.status}; stderr=${res.stderr}`);
        const stdout = res.stdout ?? '';
        const stderr = res.stderr ?? '';
        assert.equal(stdout.includes('CLIXML'), false, `${label}: PowerShell stdout must contain zero CLIXML`);
        assert.equal(stderr.includes('CLIXML'), false, `${label}: PowerShell stderr must contain zero CLIXML: ${stderr}`);
        assert.equal(stderr.trim(), '', `${label}: PowerShell stderr must be empty, got: ${stderr}`);
        return stdout;
      };

      const runPsBatch = (caseLines: string[], label: string): string => {
        const psProbe = [
          'function Run-Case($name, $mockProfiles, $mockAdapters, $mockRoutes) {',
          '  $script:sawIncludeHidden = $false',
          '  function Get-NetConnectionProfile { param($ErrorAction) $mockProfiles }',
          '  function Get-NetAdapter { param([switch]$IncludeHidden, $ErrorAction) if ($IncludeHidden) { $script:sawIncludeHidden = $true }; if ($IncludeHidden) { $mockAdapters } else { @($mockAdapters | Where-Object { -not $_.IsHidden }) } }',
          '  function Get-NetRoute { param($DestinationPrefix, $ErrorAction) $mockRoutes }',
          WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
          '  $aliasNull = ($null -eq $activeAlias)',
          '  Write-Output ("$name=" + $activeCat + ":" + $activeAlias + ":aliasNull=" + $aliasNull + ":hidden=" + $script:sawIncludeHidden)',
          '}',
          ...caseLines,
        ].join('\n');
        return runPsEncoded(psProbe, label);
      };

      const outVpn = runPsBatch([
        // VPN recreate races (missing from Get-NetAdapter) alongside Private physical NIC
        'Run-Case "ExpressVpnRace_WiFiPriv" @([PSCustomObject]@{InterfaceIndex=60;InterfaceAlias="ExpressVPN 255";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=10})',
        'Run-Case "CloudflareWarp_EthPriv" @([PSCustomObject]@{InterfaceIndex=61;InterfaceAlias="CloudflareWARP";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        'Run-Case "CloudflareWarpSpacedDesc_EthPriv" @([PSCustomObject]@{InterfaceIndex=71;InterfaceAlias="Local Area Connection* 99";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=71;InterfaceDescription="Cloudflare WARP";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        'Run-Case "PiaVpn_EthPriv" @([PSCustomObject]@{InterfaceIndex=62;InterfaceAlias="Private Internet Access";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        'Run-Case "Ivpn_EthPriv" @([PSCustomObject]@{InterfaceIndex=63;InterfaceAlias="IVPN";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        'Run-Case "NordProtonMullvad_EthPriv" @([PSCustomObject]@{InterfaceIndex=64;InterfaceAlias="NordLynx";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=65;InterfaceAlias="ProtonVPN";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=66;InterfaceAlias="Mullvad";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=67;InterfaceAlias="Surfshark";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=68;InterfaceAlias="CyberGhost";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=69;InterfaceAlias="Windscribe";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        // Hidden virtual adapter with generic alias & generic description (NO $virtualPattern match!) ONLY visible when -IncludeHidden is passed
        'Run-Case "HiddenVirtual_EthPriv" @([PSCustomObject]@{InterfaceIndex=70;InterfaceAlias="Local Area Connection* 12";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=70;InterfaceDescription="Microsoft Generic Adapter";Virtual=$true;HardwareInterface=$false;Status="Up";IsHidden=$true},[PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up";IsHidden=$false}) @([PSCustomObject]@{InterfaceIndex=11})',
        // Negative control: genuine physical Public Wi-Fi MUST fail closed to Public even when Ethernet is Private
        'Run-Case "PhysicalPubWiFi_EthPriv" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";NetworkCategory="Private"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
      ], 'batch-vpn');

      const outTransient = runPsBatch([
        // Transient Wi-Fi disconnect: ExpressVPN (Public) + Tailscale (Private) remain briefly after Wi-Fi drops -> MUST report Unknown, never fall back to ExpressVPN
        'Run-Case "VpnOnly_WiFiDisconnected" @([PSCustomObject]@{InterfaceIndex=60;InterfaceAlias="ExpressVPN";Name="ExpressVPN";NetworkCategory="Public";IPv4Connectivity="Internet"},[PSCustomObject]@{InterfaceIndex=61;InterfaceAlias="Tailscale";Name="Tailscale";NetworkCategory="Private";IPv4Connectivity="LocalNetwork"}) @([PSCustomObject]@{ifIndex=60;InterfaceDescription="ExpressVPN Wintun Driver";Virtual=$true;HardwareInterface=$false;Status="Up"},[PSCustomObject]@{ifIndex=61;InterfaceDescription="Tailscale Tunnel";Virtual=$true;HardwareInterface=$false;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=60})',
        // Transient Wi-Fi disconnect where stale Wi-Fi profile remains while Get-NetAdapter Status is Disconnected
        'Run-Case "VpnOnly_WiFiStatusDisconnected" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Deco mesh network";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=60;InterfaceAlias="ExpressVPN";Name="ExpressVPN";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Disconnected"},[PSCustomObject]@{ifIndex=60;InterfaceDescription="ExpressVPN Lightway";Virtual=$true;HardwareInterface=$false;Status="Up"}) @()',
        // Hidden virtual adapter only (no active physical NIC) -> MUST report Unknown
        'Run-Case "HiddenVirtualOnly_NoPhysical" @([PSCustomObject]@{InterfaceIndex=70;InterfaceAlias="Local Area Connection* 12";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=70;InterfaceDescription="Microsoft Generic Adapter";Virtual=$true;HardwareInterface=$false;Status="Up";IsHidden=$true}) @()',
        // WSL virtual adapter only (no active physical NIC) -> MUST report Unknown
        'Run-Case "WslOnly_NoPhysical" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="vEthernet (WSL)";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Hyper-V Virtual Ethernet Adapter";Virtual=$true;HardwareInterface=$false;Status="Up"}) @()',
        // Transient NLA Identifying... handshake on Wi-Fi reconnect alongside ExpressVPN & Tailscale -> MUST report Unknown
        'Run-Case "WiFiIdentifying_WithExpressVPN" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory="Public";IPv4Connectivity="NoTraffic";IPv6Connectivity="NoTraffic"},[PSCustomObject]@{InterfaceIndex=60;InterfaceAlias="ExpressVPN";Name="ExpressVPN";NetworkCategory="Public";IPv4Connectivity="Internet"},[PSCustomObject]@{InterfaceIndex=61;InterfaceAlias="Tailscale";Name="Tailscale";NetworkCategory="Private";IPv4Connectivity="LocalNetwork"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=60;InterfaceDescription="ExpressVPN Wintun Driver";Virtual=$true;HardwareInterface=$false;Status="Up"},[PSCustomObject]@{ifIndex=61;InterfaceDescription="Tailscale Tunnel";Virtual=$true;HardwareInterface=$false;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=60})',
        // Transient NLA Identifying... handshake (LocalNetwork before resolution) while Ethernet is Private -> MUST pick Private Ethernet
        'Run-Case "WiFiIdentifying_LocalNetwork_EthPriv" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory="Public";IPv4Connectivity="LocalNetwork";IPv6Connectivity="Disconnected"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";Name="Deco mesh network";NetworkCategory="Private";IPv4Connectivity="Internet"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        // Transient NLA Identifying... on Wi-Fi while Ethernet is genuinely Public -> MUST still fail closed to Public Ethernet
        'Run-Case "WiFiIdentifying_EthPub_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory="Public";IPv4Connectivity="NoTraffic"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";Name="Hotel LAN";NetworkCategory="Public";IPv4Connectivity="Internet"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
      ], 'batch-transient');

      const outControls = runPsBatch([
        // Adversarial negative controls: rogue Public Wi-Fi AP literally named "Identifying..." with Internet connectivity MUST fail closed to Public
        'Run-Case "RogueSsidIdentifyingV4Internet_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory="Public";IPv4Connectivity="Internet";IPv6Connectivity="NoTraffic"},[PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";Name="Home LAN";NetworkCategory="Private";IPv4Connectivity="Internet"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=11})',
        'Run-Case "RogueSsidIdentifyingV6Internet_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory="Public";IPv4Connectivity="NoTraffic";IPv6Connectivity="Internet"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=10})',
        'Run-Case "RogueSsidIdentifyingNumeric4_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory=0;IPv4Connectivity=4}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=10})',
        // Adversarial negative controls: case/whitespace variants of "Identifying..." MUST fail closed to Public even without Internet
        'Run-Case "IdentifyingAllCaps_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="IDENTIFYING...";NetworkCategory="Public";IPv4Connectivity="LocalNetwork"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
        'Run-Case "IdentifyingPaddedSpaces_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name=" Identifying... ";NetworkCategory="Public";IPv4Connectivity="NoTraffic"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
        // Negative controls: persistent Unidentified network and captive-portal Public Wi-Fi (NoTraffic) MUST fail closed to Public
        'Run-Case "UnidentifiedNetwork_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Unidentified network";NetworkCategory="Public";IPv4Connectivity="NoTraffic"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
        'Run-Case "CaptivePortalPublicWiFi_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Airport_Free_WiFi";NetworkCategory="Public";IPv4Connectivity="NoTraffic"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
        // Boundary cases: empty profiles, numeric category, default-route preference, and Private profile named Identifying...
        'Run-Case "NoProfilesAtAll" @() @() @()',
        'Run-Case "NumericCategoryPublic_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Cafe";NetworkCategory=0}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=10})',
        'Run-Case "DefaultRoutePreference_MultiPhysical" @([PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";Name="LAN";NetworkCategory="Private"},[PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Corp";NetworkCategory="DomainAuthenticated"}) @([PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek PCIe GbE";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=10})',
        'Run-Case "IdentifyingPrivate_Preserved" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Identifying...";NetworkCategory="Private";IPv4Connectivity="NoTraffic"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wireless-AC 9560";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
      ], 'batch-controls');

      const outHardening = runPsBatch([
        // CIM property InterfaceIndex fallback (when ETS AliasProperty ifIndex is absent)
        'Run-Case "CimInterfaceIndexOnly_Disconnected" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Deco";NetworkCategory="Public"}) @([PSCustomObject]@{InterfaceIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Disconnected"}) @()',
        'Run-Case "CimInterfaceIndexOnly_Virtual" @([PSCustomObject]@{InterfaceIndex=70;InterfaceAlias="Local Area Connection* 12";Name="VPN";NetworkCategory="Public"}) @([PSCustomObject]@{InterfaceIndex=70;InterfaceDescription="Generic Driver";Virtual=$true;HardwareInterface=$false;Status="Up"}) @()',
        // Windows NetAdapter.Types.ps1xml gap: InterfaceOperationalStatus=2 (Down) with Status=$null
        'Run-Case "OpStatusDown_NullStatus" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Deco";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;InterfaceOperationalStatus=2;Status=$null}) @()',
        // Whitespace-padded Status=" Up " must remain active and fail closed
        'Run-Case "StatusWithWhitespace_FailClosed" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Cafe";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status=" Up "}) @()',
        // Malformed / empty InterfaceIndex must emit zero stderr/CLIXML and never collide with ifIndex=0
        'Run-Case "NonNumericIdx_ZeroStderr" @([PSCustomObject]@{InterfaceIndex="bad";InterfaceAlias="Wi-Fi";Name="Cafe";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex="bad";InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex="bad"})',
        'Run-Case "EmptyStrIdxNoCollision_FailClosed" @([PSCustomObject]@{InterfaceIndex="";InterfaceAlias="Wi-Fi";Name="Cafe";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=0;InterfaceDescription="Virtual0";Virtual=$true;HardwareInterface=$false;Status="Up"}) @()',
        // Canonical $activeCat casing, blank alias -> $null, multi-Public default route preference, $null & scalar cmdlet returns
        'Run-Case "LowercasePublicCanonical" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Cafe";NetworkCategory="public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
        'Run-Case "EmptyAliasReturnsNull" @([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="   ";Name="Cafe";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Up"}) @()',
        'Run-Case "MultiPublicPrefersDefaultRoute" @([PSCustomObject]@{InterfaceIndex=11;InterfaceAlias="Ethernet";Name="CafeLAN";NetworkCategory="Public"},[PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="CafeWiFi";NetworkCategory="Public"}) @([PSCustomObject]@{ifIndex=11;InterfaceDescription="Realtek GbE";Virtual=$false;HardwareInterface=$true;Status="Up"},[PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Up"}) @([PSCustomObject]@{InterfaceIndex=10})',
        'Run-Case "NullCmdletReturns" $null $null $null',
        'Run-Case "SingleObjectReturns" ([PSCustomObject]@{InterfaceIndex=10;InterfaceAlias="Wi-Fi";Name="Deco";NetworkCategory="Private"}) ([PSCustomObject]@{ifIndex=10;InterfaceDescription="Intel Wi-Fi";Virtual=$false;HardwareInterface=$true;Status="Up"}) ([PSCustomObject]@{InterfaceIndex=10})',
      ], 'batch-hardening');

      const out = `${outVpn}\n${outTransient}\n${outControls}\n${outHardening}`;
      assert.ok(out.includes('ExpressVpnRace_WiFiPriv=Private:Wi-Fi:aliasNull=False:hidden=True'), `Unexpected ExpressVPN result: ${out}`);
      assert.ok(out.includes('CloudflareWarp_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Unexpected CloudflareWARP result: ${out}`);
      assert.ok(out.includes('CloudflareWarpSpacedDesc_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Unexpected Cloudflare WARP description result: ${out}`);
      assert.ok(out.includes('PiaVpn_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Unexpected PIA result: ${out}`);
      assert.ok(out.includes('Ivpn_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Unexpected IVPN result: ${out}`);
      assert.ok(out.includes('NordProtonMullvad_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Unexpected VPN bundle result: ${out}`);
      assert.ok(out.includes('HiddenVirtual_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Hidden virtual adapter must be filtered via -IncludeHidden: ${out}`);
      assert.ok(out.includes('PhysicalPubWiFi_EthPriv=Public:Wi-Fi:aliasNull=False:hidden=True'), `Physical Public Wi-Fi negative control MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('VpnOnly_WiFiDisconnected=Unknown::aliasNull=True:hidden=True'), `VPN-only transient disconnect MUST report Unknown with null alias (never ExpressVPN Public): ${out}`);
      assert.ok(out.includes('VpnOnly_WiFiStatusDisconnected=Unknown::aliasNull=True:hidden=True'), `Disconnected physical NIC + VPN MUST report Unknown with null alias: ${out}`);
      assert.ok(out.includes('HiddenVirtualOnly_NoPhysical=Unknown::aliasNull=True:hidden=True'), `Hidden virtual-only MUST report Unknown with null alias: ${out}`);
      assert.ok(out.includes('WslOnly_NoPhysical=Unknown::aliasNull=True:hidden=True'), `WSL-only MUST report Unknown with null alias: ${out}`);
      assert.ok(out.includes('WiFiIdentifying_WithExpressVPN=Unknown::aliasNull=True:hidden=True'), `Transient NLA Identifying... + ExpressVPN MUST report Unknown: ${out}`);
      assert.ok(out.includes('WiFiIdentifying_LocalNetwork_EthPriv=Private:Ethernet:aliasNull=False:hidden=True'), `Transient NLA Identifying... with Private Ethernet MUST select Private Ethernet: ${out}`);
      assert.ok(out.includes('WiFiIdentifying_EthPub_FailClosed=Public:Ethernet:aliasNull=False:hidden=True'), `Transient NLA Identifying... with Public Ethernet MUST fail closed to Public Ethernet: ${out}`);
      assert.ok(out.includes('RogueSsidIdentifyingV4Internet_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Rogue SSID "Identifying..." with IPv4 Internet MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('RogueSsidIdentifyingV6Internet_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Rogue SSID "Identifying..." with IPv6 Internet MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('RogueSsidIdentifyingNumeric4_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Rogue SSID "Identifying..." with numeric category/connectivity MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('IdentifyingAllCaps_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Case variant "IDENTIFYING..." MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('IdentifyingPaddedSpaces_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Whitespace-padded " Identifying... " MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('UnidentifiedNetwork_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Unidentified network MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('CaptivePortalPublicWiFi_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Captive-portal Public Wi-Fi MUST fail closed to Public: ${out}`);
      assert.ok(out.includes('NoProfilesAtAll=Unknown::aliasNull=True:hidden=True'), `Empty profiles MUST report Unknown with null alias: ${out}`);
      assert.ok(out.includes('NumericCategoryPublic_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Numeric NetworkCategory 0 MUST normalize to Public: ${out}`);
      assert.ok(out.includes('DefaultRoutePreference_MultiPhysical=DomainAuthenticated:Wi-Fi:aliasNull=False:hidden=True'), `Must prefer default-routed physical adapter when none are Public: ${out}`);
      assert.ok(out.includes('IdentifyingPrivate_Preserved=Private:Wi-Fi:aliasNull=False:hidden=True'), `Private profile named Identifying... must remain Private: ${out}`);
      assert.ok(out.includes('CimInterfaceIndexOnly_Disconnected=Unknown::aliasNull=True:hidden=True'), `CIM InterfaceIndex-only Disconnected adapter must be excluded: ${out}`);
      assert.ok(out.includes('CimInterfaceIndexOnly_Virtual=Unknown::aliasNull=True:hidden=True'), `CIM InterfaceIndex-only Virtual adapter must be excluded: ${out}`);
      assert.ok(out.includes('OpStatusDown_NullStatus=Unknown::aliasNull=True:hidden=True'), `InterfaceOperationalStatus=2 with null Status must be excluded: ${out}`);
      assert.ok(out.includes('StatusWithWhitespace_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Status=" Up " must remain active and fail closed to Public: ${out}`);
      assert.ok(out.includes('NonNumericIdx_ZeroStderr=Public:Wi-Fi:aliasNull=False:hidden=True'), `Non-numeric InterfaceIndex must fail closed cleanly with zero stderr: ${out}`);
      assert.ok(out.includes('EmptyStrIdxNoCollision_FailClosed=Public:Wi-Fi:aliasNull=False:hidden=True'), `Empty InterfaceIndex must not collide with ifIndex=0 virtual adapter: ${out}`);
      assert.ok(out.includes('LowercasePublicCanonical=Public:Wi-Fi:aliasNull=False:hidden=True'), `Lowercase "public" must canonicalize to "Public": ${out}`);
      assert.ok(out.includes('EmptyAliasReturnsNull=Public::aliasNull=True:hidden=True'), `Blank InterfaceAlias must yield $null activeAlias: ${out}`);
      assert.ok(out.includes('MultiPublicPrefersDefaultRoute=Public:Wi-Fi:aliasNull=False:hidden=True'), `Multiple Public physical adapters should prefer default-routed Public adapter: ${out}`);
      assert.ok(out.includes('NullCmdletReturns=Unknown::aliasNull=True:hidden=True'), `Null cmdlet returns must cleanly report Unknown with null alias: ${out}`);
      assert.ok(out.includes('SingleObjectReturns=Private:Wi-Fi:aliasNull=False:hidden=True'), `Scalar non-array cmdlet returns must work cleanly: ${out}`);

      // Verify JSON serialization shape used by runHostExposureAudit when no active physical adapter exists
      const jsonProbe = [
        'function Get-NetConnectionProfile { param($ErrorAction) @([PSCustomObject]@{InterfaceIndex=60;InterfaceAlias="ExpressVPN";Name="ExpressVPN";NetworkCategory="Public"}) }',
        'function Get-NetAdapter { param([switch]$IncludeHidden, $ErrorAction) @([PSCustomObject]@{ifIndex=60;InterfaceDescription="ExpressVPN Wintun Driver";Virtual=$true;HardwareInterface=$false;Status="Up"}) }',
        'function Get-NetRoute { param($DestinationPrefix, $ErrorAction) @([PSCustomObject]@{InterfaceIndex=60}) }',
        WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
        '[PSCustomObject]@{ sockets = @(); activeProfile = $activeCat; activeAdapter = $activeAlias } | ConvertTo-Json -Depth 4 -Compress',
      ].join('\n');
      const jsonOut = runPsEncoded(jsonProbe, 'exposure-json-probe').trim();
      const parsedExposure = JSON.parse(jsonOut) as {
        sockets: unknown[];
        activeProfile: string;
        activeAdapter: string | null;
      };
      assert.equal(normalizeHostNetworkProfile(parsedExposure.activeProfile), 'Unknown');
      assert.equal(parsedExposure.activeAdapter, null);

      // Verify single-line stdout cleanliness (used by companionInterop.ts detectActiveWindowsNetworkProfile)
      // and ensure EncodedCommand stays comfortably below Windows 32,767-char CreateProcess limit
      const snippetB64Len = Buffer.from(WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET, 'utf16le').toString('base64').length;
      assert.ok(snippetB64Len < 16_000, `PS snippet EncodedCommand base64 too long: ${snippetB64Len}`);
      const companionProbe = [
        '$ProgressPreference = "SilentlyContinue"',
        '$ErrorActionPreference = "SilentlyContinue"',
        'function Get-NetConnectionProfile { param($ErrorAction) @([PSCustomObject]@{InterfaceIndex=60;InterfaceAlias="ExpressVPN";Name="ExpressVPN";NetworkCategory="Public"}) }',
        'function Get-NetAdapter { param([switch]$IncludeHidden, $ErrorAction) @([PSCustomObject]@{ifIndex=60;InterfaceDescription="ExpressVPN Wintun Driver";Virtual=$true;HardwareInterface=$false;Status="Up"}) }',
        'function Get-NetRoute { param($DestinationPrefix, $ErrorAction) @([PSCustomObject]@{InterfaceIndex=60}) }',
        WINDOWS_ACTIVE_PHYSICAL_PROFILE_PS_SNIPPET,
        '$activeCat',
      ].join('\n');
      const companionOut = runPsEncoded(companionProbe, 'companion-stdout-probe').trim();
      assert.equal(companionOut, 'Unknown', `Expected clean single-line "Unknown" stdout, got: ${JSON.stringify(companionOut)}`);
    }
    passed += 1;
  }

  // 9. DNS-independent IPv4 SNTP/HTTPS fallbacks, w32tm /period:1 + IPv4 fallback, & Sync Clock (Admin) UX
  {
    // 9a. Frozen allowlists & w32tm stripchart timing/arg configuration
    assert.equal(Object.isFrozen(SNTP_POOL_HOSTS), true, 'SNTP_POOL_HOSTS must be frozen');
    assert.ok(SNTP_POOL_HOSTS.length >= 3, 'SNTP_POOL_HOSTS must include >= 3 pools');
    assert.equal(Object.isFrozen(SNTP_IPV4_FALLBACK_HOSTS), true, 'SNTP_IPV4_FALLBACK_HOSTS must be frozen');
    assert.ok(SNTP_IPV4_FALLBACK_HOSTS.length >= 3, 'SNTP_IPV4_FALLBACK_HOSTS must include >= 3 IPv4 literals');
    for (const ip of SNTP_IPV4_FALLBACK_HOSTS) {
      assert.equal(net.isIPv4(ip), true, `SNTP IPv4 fallback must be a valid IPv4 literal: ${ip}`);
    }
    assert.ok(
      SNTP_IPV4_FALLBACK_HOSTS.includes('162.159.200.1') &&
        SNTP_IPV4_FALLBACK_HOSTS.includes('216.239.35.0') &&
        SNTP_IPV4_FALLBACK_HOSTS.includes('132.163.96.1'),
      'SNTP_IPV4_FALLBACK_HOSTS must span 3 independent operators (Cloudflare + Google + NIST) so no single operator controls the median'
    );
    assert.equal(
      new Set(SNTP_IPV4_FALLBACK_HOSTS.map((ip) => ip.split('.').slice(0, 2).join('.'))).size,
      SNTP_IPV4_FALLBACK_HOSTS.length,
      'SNTP_IPV4_FALLBACK_HOSTS must not give a single network/operator multiple votes in the median'
    );

    assert.equal(
      Object.isFrozen(ALLOWED_IPV4_TIME_CHECK_ENDPOINTS),
      true,
      'ALLOWED_IPV4_TIME_CHECK_ENDPOINTS must be frozen'
    );
    assert.ok(
      ALLOWED_IPV4_TIME_CHECK_ENDPOINTS.length >= 2,
      'ALLOWED_IPV4_TIME_CHECK_ENDPOINTS must include >= 2 independent IPv4 HTTPS endpoints'
    );
    for (const ep of ALLOWED_IPV4_TIME_CHECK_ENDPOINTS) {
      assert.equal(Object.isFrozen(ep), true, `IPv4 HTTPS endpoint entry must be frozen: ${ep.url}`);
      assert.ok(ep.url.startsWith('https://'), `IPv4 time check URL must be HTTPS: ${ep.url}`);
      assert.equal(
        net.isIPv4(new URL(ep.url).hostname),
        true,
        `IPv4 time check endpoint hostname must be an IPv4 literal: ${ep.url}`
      );
      assert.ok(ep.method === 'HEAD' || ep.method === 'GET', `Unexpected HTTP method: ${ep.method}`);
    }

    assert.equal(W32TM_STRIPCHART_PERIOD_SECONDS, 1, 'w32tm stripchart must use /period:1');
    assert.equal(W32TM_STRIPCHART_SAMPLES, 3, 'w32tm stripchart must collect 3 samples');
    assert.ok(
      W32TM_STRIPCHART_TIMEOUT_MS >= 8_000,
      `w32tm stripchart timeout must be >= 8000ms (got ${W32TM_STRIPCHART_TIMEOUT_MS})`
    );
    assert.equal(net.isIPv4(W32TM_STRIPCHART_IPV4_FALLBACK), true);
    assert.deepEqual(buildW32tmStripchartArgs(W32TM_STRIPCHART_HOST), [
      '/stripchart',
      `/computer:${W32TM_STRIPCHART_HOST}`,
      '/samples:3',
      '/period:1',
      '/dataonly',
    ]);
    assert.deepEqual(buildW32tmStripchartArgs(W32TM_STRIPCHART_IPV4_FALLBACK), [
      '/stripchart',
      `/computer:${W32TM_STRIPCHART_IPV4_FALLBACK}`,
      '/samples:3',
      '/period:1',
      '/dataonly',
    ]);

    // 9b. querySntpPools: hostname-first, DNS-outage IPv4 fallback, disposal short-circuit, fail-closed offline
    {
      const queriedWhenHealthy: string[] = [];
      const primaryOk = await querySntpPools(async (host) => {
        queriedWhenHealthy.push(host);
        return { driftMs: -8, roundTripDelayMs: 22, host };
      });
      assert.ok(primaryOk !== null);
      assert.equal(primaryOk.driftMs, -8);
      assert.equal(primaryOk.measuredSampleCount, SNTP_POOL_HOSTS.length);
      assert.deepEqual(
        queriedWhenHealthy,
        [...SNTP_POOL_HOSTS],
        'Healthy hostname SNTP pools must NOT trigger unnecessary IPv4 fallback queries'
      );

      const queriedOnDnsFailure: string[] = [];
      const dnsOutageFallback = await querySntpPools(async (host) => {
        queriedOnDnsFailure.push(host);
        if (!net.isIPv4(host)) return null; // Simulate total DNS failure
        if (host === SNTP_IPV4_FALLBACK_HOSTS[0]) return { driftMs: -12, roundTripDelayMs: 25, host };
        if (host === SNTP_IPV4_FALLBACK_HOSTS[1]) return { driftMs: -6, roundTripDelayMs: 24, host };
        return { driftMs: -9, roundTripDelayMs: 30, host };
      });
      assert.ok(dnsOutageFallback !== null, 'IPv4 SNTP fallback must succeed when hostname DNS fails');
      assert.equal(dnsOutageFallback.measurementMethod, 'sntp');
      assert.equal(dnsOutageFallback.driftMs, -9, 'Must compute median across IPv4 SNTP responses');
      assert.equal(dnsOutageFallback.measuredSampleCount, 3);
      assert.ok(
        dnsOutageFallback.sourceLabel.includes('IPv4 fallback'),
        `Expected IPv4 fallback sourceLabel, got: ${dnsOutageFallback.sourceLabel}`
      );
      assert.deepEqual(queriedOnDnsFailure, [...SNTP_POOL_HOSTS, ...SNTP_IPV4_FALLBACK_HOSTS]);

      // Disposal between primary & IPv4 fallback must stop before issuing IPv4 probes
      let disposedFlag = false;
      const queriedWhenDisposed: string[] = [];
      const disposedRes = await querySntpPools(
        async (host) => {
          queriedWhenDisposed.push(host);
          disposedFlag = true;
          return null;
        },
        () => disposedFlag
      );
      assert.equal(disposedRes, null);
      assert.deepEqual(queriedWhenDisposed, [...SNTP_POOL_HOSTS]);

      // Truly offline (both hostname & IPv4 fail) -> fails closed to null
      const offlineRes = await querySntpPools(async () => null);
      assert.equal(offlineRes, null, 'Must fail closed to null when both hostname and IPv4 SNTP fail');
    }

    // 9c. Direct IPv4-literal RFC 4330 SNTP UDP round-trip against local loopback mock server (bypasses DNS)
    {
      const writeNtpTs = (buf: Buffer, offset: number, unixMs: number) => {
        const sec = Math.floor(unixMs / 1000) + NTP_EPOCH_OFFSET_SECONDS;
        const frac = Math.floor(((unixMs % 1000) / 1000) * 0x100000000) >>> 0;
        buf.writeUInt32BE(sec >>> 0, offset);
        buf.writeUInt32BE(frac, offset + 4);
      };

      const startMockSntpServer = (opts: { offsetMs: number; corruptOriginate?: boolean; stratum?: number }) =>
        new Promise<{ server: dgram.Socket; port: number }>((resolve, reject) => {
          const server = dgram.createSocket('udp4');
          server.once('error', reject);
          server.on('message', (req, rinfo) => {
            if (req.length < 48) return;
            const resp = Buffer.alloc(48, 0);
            // LI=0, VN=4, Mode=4 (server) => 0x24
            resp[0] = 0x24;
            resp[1] = opts.stratum ?? 2;
            // Echo client transmit timestamp (40..47) into originate timestamp (24..31)
            req.copy(resp, 24, 40, 48);
            if (opts.corruptOriginate) {
              resp[24] ^= 0xff;
            }
            const serverNowMs = Date.now() + opts.offsetMs;
            writeNtpTs(resp, 32, serverNowMs);
            writeNtpTs(resp, 40, serverNowMs);
            server.send(resp, rinfo.port, rinfo.address);
          });
          server.bind(0, '127.0.0.1', () => {
            const addr = server.address();
            if (typeof addr === 'string') {
              reject(new Error('Unexpected socket address'));
              return;
            }
            resolve({ server, port: addr.port });
          });
        });

      const goodMock = await startMockSntpServer({ offsetMs: 250 });
      try {
        const sntpRes = await querySingleSntpHost('127.0.0.1', 2000, goodMock.port);
        assert.ok(sntpRes !== null, 'Direct IPv4-literal SNTP loopback round-trip must succeed');
        assert.equal(sntpRes.host, '127.0.0.1');
        // Server clock is +250ms ahead => local - server ≈ -250ms
        assert.ok(
          Math.abs(sntpRes.driftMs - -250) < 150,
          `Expected driftMs near -250ms, got ${sntpRes.driftMs}ms`
        );
      } finally {
        goodMock.server.close();
      }

      // Spoofed/corrupted originate echo must be rejected (fails closed to null)
      const badMock = await startMockSntpServer({ offsetMs: 0, corruptOriginate: true });
      try {
        const badRes = await querySingleSntpHost('127.0.0.1', 250, badMock.port);
        assert.equal(badRes, null, 'SNTP packet with mismatched originate timestamp must be rejected');
      } finally {
        badMock.server.close();
      }

      // Stray UDP reply from an unexpected source port must be ignored (rinfo validation)
      {
        const targetSink = dgram.createSocket('udp4');
        const straySender = dgram.createSocket('udp4');
        await new Promise<void>((resolve) => targetSink.bind(0, '127.0.0.1', () => resolve()));
        await new Promise<void>((resolve) => straySender.bind(0, '127.0.0.1', () => resolve()));
        try {
          const targetPort = (targetSink.address() as net.AddressInfo).port;
          targetSink.on('message', (req, rinfo) => {
            if (req.length < 48) return;
            const resp = Buffer.alloc(48, 0);
            resp[0] = 0x24;
            resp[1] = 2;
            req.copy(resp, 24, 40, 48);
            const nowMs = Date.now();
            writeNtpTs(resp, 32, nowMs);
            writeNtpTs(resp, 40, nowMs);
            // Send valid-looking SNTP reply from a DIFFERENT port (straySender)
            straySender.send(resp, rinfo.port, rinfo.address);
          });
          const strayRes = await querySingleSntpHost('127.0.0.1', 250, targetPort);
          assert.equal(strayRes, null, 'SNTP response from unexpected UDP source port must be ignored');
        } finally {
          targetSink.close();
          straySender.close();
        }
      }

      // AbortSignal cancels in-flight SNTP probe immediately instead of waiting for full timeout
      {
        const silentSink = dgram.createSocket('udp4');
        await new Promise<void>((resolve) => silentSink.bind(0, '127.0.0.1', () => resolve()));
        try {
          const silentPort = (silentSink.address() as net.AddressInfo).port;
          const ac = new AbortController();
          const t0 = performance.now();
          setTimeout(() => ac.abort(), 40);
          const abortedRes = await querySingleSntpHost('127.0.0.1', 3000, silentPort, ac.signal);
          const elapsed = performance.now() - t0;
          assert.equal(abortedRes, null, 'Aborted SNTP query must resolve null');
          assert.ok(elapsed < 800, `Aborted SNTP query must finish promptly (took ${Math.round(elapsed)}ms)`);

          const preAborted = await querySingleSntpHost('127.0.0.1', 3000, silentPort, ac.signal);
          assert.equal(preAborted, null, 'Pre-aborted SNTP query must immediately return null');
        } finally {
          silentSink.close();
        }
      }
    }

    // 9d. shouldFallbackW32tmToIpLiteral heuristics & end-to-end queryW32tmStripchartAsync orchestration
    {
      assert.equal(
        shouldFallbackW32tmToIpLiteral(
          'The following error occurred: No such host is known. (0x80072AF9)',
          ''
        ),
        true,
        'Must fall back to IPv4 literal on WSAHOST_NOT_FOUND (0x80072AF9)'
      );
      assert.equal(
        shouldFallbackW32tmToIpLiteral('Error: 0x80072AFC', ''),
        true,
        'Must fall back to IPv4 literal on WSATRY_AGAIN (0x80072AFC)'
      );
      assert.equal(
        shouldFallbackW32tmToIpLiteral('', '', 'Command timed out'),
        true,
        'Must fall back to IPv4 literal when hanging DNS produces empty stdout'
      );
      assert.equal(
        shouldFallbackW32tmToIpLiteral(
          'Der folgende Fehler ist aufgetreten: Der Host ist unbekannt.',
          ''
        ),
        true,
        'Must fall back to IPv4 literal on localized DNS error with no resolved IPv4 [a.b.c.d:123]'
      );
      assert.equal(
        shouldFallbackW32tmToIpLiteral(
          'Tracking time.cloudflare.com [162.159.200.123:123].\nCollecting 3 samples.\n18:48:53, error: 0x800705B4',
          ''
        ),
        false,
        'Must NOT waste time retrying IPv4 literal when DNS already resolved IPv4 [a.b.c.d:123] and UDP/123 timed out'
      );
      assert.equal(
        shouldFallbackW32tmToIpLiteral(
          'Tracking time.cloudflare.com [2606:4700:f1::1:123].\n18:48:53, error: 0x800705B4',
          ''
        ),
        true,
        'Must fall back to IPv4 literal when hostname only resolved unreachable IPv6 (e.g. VPN IPv6 leak blocking)'
      );
      assert.equal(
        shouldFallbackW32tmToIpLiteral(
          'Tracking time.cloudflare.com [999.999.999.999:123].\n18:48:53, error: 0x800705B4',
          ''
        ),
        true,
        'Must fall back to IPv4 literal when bracket contains invalid IPv4 octets'
      );

      // parseW32tmStripchartOutput must normalize tiny positive offsets to +0 (never -0)
      {
        const zeroRes = parseW32tmStripchartOutput('19:15:22, +00.0002000s');
        assert.ok(zeroRes !== null && Object.is(zeroRes.driftMs, 0), 'Must normalize -0 to +0');
      }

      // Pre-aborted AbortSignal skips spawning w32tm.exe entirely
      {
        const ac = new AbortController();
        ac.abort();
        const abortedTarget = await queryW32tmStripchartTargetAsync(W32TM_STRIPCHART_HOST, ac.signal);
        assert.equal(abortedTarget.measurement, null);
        assert.equal(abortedTarget.errMessage, 'Aborted');
      }

      // End-to-end queryW32tmStripchartAsync orchestration tests (platform-conditional only on win32)
      if (process.platform === 'win32') {
        // Primary succeeds -> no fallback invoked
        const calledOk: string[] = [];
        const okRes = await queryW32tmStripchartAsync(undefined, async (target) => {
          calledOk.push(target);
          return {
            measurement: {
              driftMs: -5,
              sourceLabel: `Windows Time Stripchart (${target}, 3 samples)`,
              measurementMethod: 'w32tm_stripchart',
              measuredSampleCount: 3,
            },
            stdout: `Tracking ${target} [162.159.200.123:123].`,
            stderr: '',
            errMessage: undefined,
          };
        });
        assert.ok(okRes !== null && okRes.driftMs === -5);
        assert.deepEqual(calledOk, [W32TM_STRIPCHART_HOST]);

        // DNS failure (0x80072AF9) -> automatically falls back to 162.159.200.1
        const calledDns: string[] = [];
        const dnsFallbackRes = await queryW32tmStripchartAsync(undefined, async (target) => {
          calledDns.push(target);
          if (target === W32TM_STRIPCHART_HOST) {
            return {
              measurement: null,
              stdout: 'The following error occurred: No such host is known. (0x80072AF9)',
              stderr: '',
              errMessage: 'Command failed',
            };
          }
          return {
            measurement: {
              driftMs: -4,
              sourceLabel: `Windows Time Stripchart (${target}, 3 samples)`,
              measurementMethod: 'w32tm_stripchart',
              measuredSampleCount: 3,
            },
            stdout: `Tracking ${target} [${target}:123].`,
            stderr: '',
            errMessage: undefined,
          };
        });
        assert.ok(dnsFallbackRes !== null && dnsFallbackRes.driftMs === -4);
        assert.deepEqual(calledDns, [W32TM_STRIPCHART_HOST, W32TM_STRIPCHART_IPV4_FALLBACK]);

        // IPv6 timeout -> automatically falls back to 162.159.200.1
        const calledIpv6: string[] = [];
        const ipv6FallbackRes = await queryW32tmStripchartAsync(undefined, async (target) => {
          calledIpv6.push(target);
          if (target === W32TM_STRIPCHART_HOST) {
            return {
              measurement: null,
              stdout: 'Tracking time.cloudflare.com [2606:4700:f1::1:123].\n18:48:53, error: 0x800705B4',
              stderr: '',
              errMessage: undefined,
            };
          }
          return {
            measurement: {
              driftMs: -3,
              sourceLabel: `Windows Time Stripchart (${target}, 3 samples)`,
              measurementMethod: 'w32tm_stripchart',
              measuredSampleCount: 3,
            },
            stdout: `Tracking ${target} [${target}:123].`,
            stderr: '',
            errMessage: undefined,
          };
        });
        assert.ok(ipv6FallbackRes !== null && ipv6FallbackRes.driftMs === -3);
        assert.deepEqual(calledIpv6, [W32TM_STRIPCHART_HOST, W32TM_STRIPCHART_IPV4_FALLBACK]);

        // IPv4 resolved + UDP/123 timeout -> skips redundant IPv4 fallback
        const calledUdpBlocked: string[] = [];
        const udpBlockedRes = await queryW32tmStripchartAsync(undefined, async (target) => {
          calledUdpBlocked.push(target);
          return {
            measurement: null,
            stdout: 'Tracking time.cloudflare.com [162.159.200.123:123].\n18:48:53, error: 0x800705B4',
            stderr: '',
            errMessage: undefined,
          };
        });
        assert.equal(udpBlockedRes, null);
        assert.deepEqual(calledUdpBlocked, [W32TM_STRIPCHART_HOST]);

        // Disposal after primary DNS failure stops before launching IPv4 fallback
        let disposedMidFlight = false;
        const calledDisposed: string[] = [];
        const disposedStripRes = await queryW32tmStripchartAsync(
          () => disposedMidFlight,
          async (target) => {
            calledDisposed.push(target);
            disposedMidFlight = true;
            return {
              measurement: null,
              stdout: 'The following error occurred: No such host is known. (0x80072AF9)',
              stderr: '',
              errMessage: 'Command failed',
            };
          }
        );
        assert.equal(disposedStripRes, null);
        assert.deepEqual(calledDisposed, [W32TM_STRIPCHART_HOST]);
      }
    }

    // 9e. parseHttpsDateProbeResponse IPv4 sourceLabel accuracy & spoof resistance
    {
      const baseNow = Date.parse('2026-12-29T18:55:00.500Z');
      const freshDate = 'Tue, 29 Dec 2026 18:55:00 GMT';
      const cfIpRes = parseHttpsDateProbeResponse(
        { status: 200, headers: new Headers({ date: freshDate }) },
        baseNow - 60,
        baseNow,
        'https://1.1.1.1/cdn-cgi/trace'
      );
      assert.ok(cfIpRes !== null);
      assert.equal(cfIpRes.sourceLabel, 'Cloudflare IPv4 HTTPS Date Fallback (1s resolution)');

      const googleIpRes = parseHttpsDateProbeResponse(
        { status: 204, headers: new Headers({ date: freshDate }) },
        baseNow - 40,
        baseNow,
        'https://8.8.8.8/generate_204'
      );
      assert.ok(googleIpRes !== null);
      assert.equal(googleIpRes.sourceLabel, 'Google IPv4 HTTPS Date Fallback (1s resolution)');

      for (const spoofIpUrl of [
        'https://evil.example/1.1.1.1',
        'https://1.1.1.1.evil.com/cdn-cgi/trace',
        'https://evil.example/8.8.8.8',
        'https://8.8.8.8.evil.com/generate_204',
      ]) {
        const spoofRes = parseHttpsDateProbeResponse(
          { status: 200, headers: new Headers({ date: freshDate }) },
          baseNow - 40,
          baseNow,
          spoofIpUrl
        );
        assert.ok(spoofRes !== null);
        assert.equal(
          spoofRes.sourceLabel,
          'HTTPS Date Fallback (1s resolution)',
          `Spoofed IPv4 URL ${spoofIpUrl} must NOT receive Cloudflare/Google IPv4 sourceLabel`
        );
      }
    }

    // 9f. End-to-end measureIpv4HttpsDateFallback: method HEAD/GET, body cancel, cross-origin exclusion
    {
      const origFetch = globalThis.fetch;
      try {
        const seen: Array<{ url: string; method?: string; redirect?: RequestRedirect; cache?: RequestCache }> = [];
        let bodyCancelled = false;
        const nowMs = Date.now();
        const freshUtc = new Date(nowMs).toUTCString();

        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          seen.push({ url, method: init?.method, redirect: init?.redirect, cache: init?.cache });
          if (url === ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[0].url) {
            return new Response(null, { status: 503, headers: { date: freshUtc } });
          }
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('ts=1798599000.000\n'));
              controller.close();
            },
            cancel() {
              bodyCancelled = true;
            },
          });
          return new Response(stream, { status: 200, headers: { date: freshUtc } });
        }) as typeof fetch;

        const sg = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
        });
        try {
          const res = await (
            sg as unknown as {
              measureIpv4HttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
            }
          ).measureIpv4HttpsDateFallback();
          assert.ok(res !== null, 'Must fall through from failing IPv4 endpoint #0 to endpoint #1');
          assert.equal(res.probeUrl, ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[1].url);
          assert.equal(res.measurementMethod, 'https_date');
          assert.equal(seen.length, 2);
          assert.equal(seen[0].method, ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[0].method);
          assert.equal(seen[1].method, ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[1].method);
          assert.equal(seen[0].redirect, 'error');
          assert.equal(seen[1].redirect, 'error');
          assert.equal(seen[1].cache, 'no-store');
          await delay(10);
          assert.equal(bodyCancelled, true, 'GET IPv4 fallback must cancel response body stream promptly');
        } finally {
          sg.dispose();
        }

        // Cross-origin confirmation on IPv4 HTTPS endpoints: single skewed 8.8.8.8 cannot self-confirm
        const requestedIpv4: string[] = [];
        const skewedUtc = new Date(Date.now() - 6000).toUTCString();
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          requestedIpv4.push(url);
          if (url === ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[0].url) {
            return new Response(null, { status: 204, headers: { date: skewedUtc } });
          }
          return new Response(null, { status: 503, headers: { date: skewedUtc } });
        }) as typeof fetch;

        const sg2 = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
          clockProbeOverride: async (opts) =>
            (
              sg2 as unknown as {
                measureIpv4HttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
              }
            ).measureIpv4HttpsDateFallback(opts?.excludeHttpsUrl),
          w32TimeStatusOverride: async () => 'running',
        });
        try {
          await sg2.checkClockDrift(false);
          assert.deepEqual(requestedIpv4, [
            ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[0].url,
            ALLOWED_IPV4_TIME_CHECK_ENDPOINTS[1].url,
          ]);
          assert.equal(
            sg2.getState().clockDrift.status,
            'unknown',
            'Single skewed IPv4 HTTPS origin must NOT self-confirm when independent IPv4 origin fails'
          );
          assert.equal(sg2.getState().clockDrift.alertActive, false);
        } finally {
          sg2.dispose();
        }

        // Symmetric cross-provider exclusion:
        // 1) Excluding www.google.com excludes 8.8.8.8 in measureIpv4HttpsDateFallback
        // 2) Excluding 8.8.8.8 ALSO excludes www.google.com in measureHttpsDateFallback (no Google self-confirmation!)
        // 3) Single-element list whose only endpoint matches excludeUrl returns [] (fail closed, never self-confirms)
        assert.deepEqual(
          filterIndependentHttpsTimeEndpoints(
            [{ url: 'https://8.8.8.8/generate_204', method: 'HEAD' }],
            'https://www.google.com/generate_204'
          ),
          [],
          'Single-endpoint list matching excluded provider must return empty (fail closed)'
        );
        assert.deepEqual(
          filterIndependentHttpsTimeEndpoints(
            ALLOWED_TIME_CHECK_URLS.map((url) => ({ url, method: 'HEAD' as const })),
            'https://8.8.8.8/generate_204'
          ).map((e) => e.url),
          ['https://api-server.mintlayer.org/api/v2/chain/tip'],
          'Excluding 8.8.8.8 must symmetrically exclude www.google.com from hostname endpoints'
        );

        const requestedOnGoogleExclude: string[] = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          requestedOnGoogleExclude.push(url);
          return new Response(null, { status: 200, headers: { date: freshUtc } });
        }) as typeof fetch;

        const sg3 = new StakingSafeguardsManager(() => {}, makeDefaultContext, {
          disableAutoStartupProbes: true,
        });
        try {
          const cfOnly = await (
            sg3 as unknown as {
              measureIpv4HttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
            }
          ).measureIpv4HttpsDateFallback('https://www.google.com/generate_204');
          assert.ok(cfOnly !== null);
          assert.deepEqual(requestedOnGoogleExclude, ['https://1.1.1.1/cdn-cgi/trace']);
          assert.equal(cfOnly.sourceLabel, 'Cloudflare IPv4 HTTPS Date Fallback (1s resolution)');

          // Reverse direction: excluding 8.8.8.8 must skip www.google.com inside measureHttpsDateFallback
          const requestedOn8888Exclude: string[] = [];
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            requestedOn8888Exclude.push(url);
            return new Response(null, { status: 503, headers: { date: freshUtc } });
          }) as typeof fetch;
          const reverseRes = await (
            sg3 as unknown as {
              measureHttpsDateFallback: (excludeUrl?: string) => Promise<ClockProbeMeasurement | null>;
            }
          ).measureHttpsDateFallback('https://8.8.8.8/generate_204');
          assert.equal(reverseRes, null);
          assert.deepEqual(
            requestedOn8888Exclude,
            ['https://api-server.mintlayer.org/api/v2/chain/tip'],
            'measureHttpsDateFallback must NOT query www.google.com when 8.8.8.8 is excluded'
          );
        } finally {
          sg3.dispose();
        }
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    // 9g. SystemSettings.tsx & TopSummaryRibbon.tsx SSR verification across all clockDrift states
    {
      const makeUiState = (clockOverride: Partial<ClockDriftGuardState>): OrchestratorState => {
        const nowIso = new Date().toISOString();
        const baseClock: ClockDriftGuardState = {
          autoSyncEnabled: true,
          driftMs: -7,
          absDriftMs: 7,
          maxAllowedDriftMs: 1500,
          amberWarningThresholdMs: 500,
          status: 'healthy',
          alertActive: false,
          timeSourceLabel: 'RFC 4330 SNTP UDP/123 (3/3 pools)',
          lastCheckedAt: nowIso,
          nextScheduledCheckAt: nowIso,
          lastSyncedAt: null,
          plainEnglishSummary: 'System clock is accurate (-7 ms via sntp).',
          windowsSyncCommand: 'w32tm /resync /force',
          measurementMethod: 'sntp',
          w32TimeServiceStatus: 'running',
          lastResyncError: null,
          requiresElevationForResync: false,
          measuredSampleCount: 3,
          lastSyncSucceeded: null,
          remediationCommand: null,
          ...clockOverride,
        };
        return {
          mode: 'mainnet',
          pools: [],
          globalConfig: { referenceMlUsdPrice: 0.1 },
          rewardStrategy: {
            mode: 'hold_and_accumulate',
            maxPoolCap: 10,
            nextPoolProgressPct: 0,
            nextPoolReserveMl: 0,
            totalSweptToMainWalletMl: 0,
            sweepThresholdMl: 100,
            autoFillTargetSaturationPct: 100,
            autoFillTargetCapMl: 599_990,
          },
          watchdogConfig: {
            autoResumeAfterReboot: true,
            keepPcAwakeWhileStaking: true,
            minimizeToTrayOnClose: true,
          },
          daemonManager: {
            status: 'running',
            installed: true,
            installedVersion: 'v1.5.2',
            nodeRunning: true,
            walletRunning: true,
            headline: 'Running',
            downloadProgressPct: 100,
            downloadedBytes: 0,
            totalBytes: 0,
          },
          dashboardTelemetry: {
            nodeHealth: {
              nodeDaemonReachable: true,
              walletDaemonReachable: true,
              isInitialBlockDownload: false,
            },
          },
          sharedNodeDaemon: {
            chainHeight: 761_845,
            syncProgressPct: 100,
            rpcBindAddress: '127.0.0.1:3030',
            walletRpcBindAddress: '127.0.0.1:3034',
          },
          liveDaemonWallet: {
            daemonReachable: true,
            walletOpen: true,
            walletLocked: false,
            stakingStatus: 'staking',
          },
          startupController: {
            walletPhase: { authMode: 'cookie_file' },
          },
          benchmark: { liveChainHeight: 761_845 },
          configSync: {
            nodeRpc: { url: 'http://127.0.0.1:3030', authSource: 'cookie_file', cookieFileName: '.cookie', cookieFingerprint: 'abc', plainEnglishNote: 'ok' },
            walletRpc: { url: 'http://127.0.0.1:3034', authSource: 'cookie_file', cookieFileName: '.cookie', cookieFingerprint: 'def', plainEnglishNote: 'ok' },
            indexer: { activeUrl: 'https://api-server.mintlayer.org/api/v2', liveChainHeight: 761_845 },
            coreUpdater: {
              status: 'up_to_date',
              installedVersion: 'v1.5.2',
              latestVersion: 'v1.5.2',
              supportedCoreRangeLabel: 'v1.5.0-v1.5.2',
              releaseMonitorEnabled: true,
              daemonVersionSkewCritical: false,
            },
            appUpdater: {
              installedVersion: 'v1.7.13',
              latestVersion: 'v1.7.13',
              updateAvailable: false,
              releaseUrl: 'https://github.com/Mintlayer/ml-poolops/releases',
              source: 'github_live',
            },
          },
          resourceGuard: {
            config: {
              scalingTier: 'balanced',
              lowDiskBrakeEnabled: true,
              autoQuiesceOnCriticalDisk: true,
              belowNormalDuringSync: true,
            },
            metrics: {
              ramUsedGb: 8,
              ramTotalGb: 32,
              ramUsedPct: 25,
              cpuLoadPct: 12,
              cpuCores: 16,
              cpuStatus: 'green',
              ssdFreeGb: 250,
            },
            hardwareLimit: { maxSafePools: 50, meetsMinimumRam: true },
            lowDiskBrake: { warningActive: false, emergencyBrakeActive: false },
          },
          upsPower: { powerSource: 'ac', criticalPowerThresholdPct: 15, quiesceTriggered: false },
          hostExposureAudit: {
            exposedRpcSockets: [],
            activeNetworkProfile: 'Private',
            activeNetworkAdapterName: 'Wi-Fi',
            lastCheckedAt: nowIso,
            probeError: null,
          },
          safeguards: {
            peerFirewall: {
              activePeerCount: 12,
              minHealthyPeers: 4,
              peerHealth: 'healthy',
              peerWarningActive: false,
              warningMessage: null,
              p2pListenPort: 3031,
              firewallRuleName: 'ML-PoolOps - Mintlayer node-daemon (P2P In)',
              firewallRuleStatus: 'verified',
              installerFirewallIncluded: true,
              lastCheckedAt: nowIso,
            },
            clockDrift: baseClock,
            hostExposure: {
              exposedRpcSockets: [],
              activeNetworkProfile: 'Private',
              activeNetworkAdapterName: 'Wi-Fi',
              lastCheckedAt: nowIso,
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
          },
        } as unknown as OrchestratorState;
      };

      const renderSettings = (clockOverride: Partial<ClockDriftGuardState>) =>
        renderToStaticMarkup(
          React.createElement(SystemSettings, {
            state: makeUiState(clockOverride),
            advancedMode: true,
            onStateChange: () => {},
            onUpdateWatchdog: async () => {},
            onRedetectConfigSync: async () => {},
            onSetAuthMode: async () => {},
            onUpdateResourceGuard: async () => {},
            onInstallCore: async () => {},
            onStartCore: async () => {},
            onStopCore: async () => {},
            onRestartCore: async () => {},
          })
        );

      const assertNoConflictingButtonFontWeights = (html: string, label: string) => {
        const buttonTags = html.match(/<button\b[^>]*>/g) ?? [];
        for (const tag of buttonTags) {
          const hasMedium = /\bfont-medium\b/.test(tag);
          const hasSemibold = /\bfont-semibold\b/.test(tag);
          assert.equal(
            hasMedium && hasSemibold,
            false,
            `${label}: button has conflicting Tailwind font-medium and font-semibold classes: ${tag}`
          );
        }
      };

      // Healthy state: Check Clock highlighted emerald, Sync Clock (Admin) muted with healthy guidance & tooltip
      const healthyHtml = renderSettings({ status: 'healthy', driftMs: -7, absDriftMs: 7, alertActive: false });
      assertNoConflictingButtonFontWeights(healthyHtml, 'healthy');
      assert.ok(healthyHtml.includes('Sync Clock (Admin)'), 'Must render "Sync Clock (Admin)" button');
      assert.ok(
        healthyHtml.includes('Clock drift is already healthy — Windows Time sync is not needed. Sync Clock (Admin) requires Administrator elevation.'),
        'Healthy state must clarify sync is not needed and requires Admin elevation'
      );
      assert.ok(
        healthyHtml.includes('flex flex-wrap gap-2') && healthyHtml.includes('whitespace-nowrap'),
        'Clock Drift action row must use flex-wrap + whitespace-nowrap so buttons never split mid-label on narrow viewports'
      );
      assert.match(
        healthyHtml,
        /<button[^>]*border-emerald-500\/40[^>]*>Check Clock<\/button>/,
        'Check Clock must be the emerald primary action when clock is healthy'
      );
      assert.match(
        healthyHtml,
        /<button[^>]*border-slate-700[^>]*>Sync Clock \(Admin\)<\/button>/,
        'Sync Clock (Admin) must be secondary/muted when clock is healthy'
      );

      // Unknown state: Check Clock highlighted emerald, guidance explains no Admin required to check
      const unknownHtml = renderSettings({ status: 'unknown', driftMs: 0, absDriftMs: 0, alertActive: false });
      assertNoConflictingButtonFontWeights(unknownHtml, 'unknown');
      assert.ok(unknownHtml.includes('Not Checked Yet'));
      assert.ok(
        unknownHtml.includes('Use Check Clock to re-verify drift (no Admin required). Sync Clock (Admin) requires Administrator elevation and is only needed if drift exceeds tolerance.')
      );

      // Amber / Critical states: Sync Clock (Admin) highlighted amber with ZERO font-weight class conflict
      const criticalHtml = renderSettings({
        status: 'warning_drift_exceeded',
        driftMs: 2100,
        absDriftMs: 2100,
        alertActive: true,
      });
      assertNoConflictingButtonFontWeights(criticalHtml, 'critical');
      assert.match(
        criticalHtml,
        /<button[^>]*border-amber-500\/50[^>]*font-semibold[^>]*>Sync Clock \(Admin\)<\/button>/,
        'Sync Clock (Admin) must be highlighted amber when drift exceeds tolerance'
      );

      // Syncing state: honest status label in both SystemSettings & TopSummaryRibbon (never falsely green)
      const syncingHtml = renderSettings({ status: 'syncing', driftMs: 0, absDriftMs: 0, alertActive: false });
      assertNoConflictingButtonFontWeights(syncingHtml, 'syncing');
      assert.ok(syncingHtml.includes('Syncing…'), 'SystemSettings must render Syncing… label');
      assert.ok(syncingHtml.includes('Running Windows Time resync and post-sync clock verification…'));

      const ribbonSyncingHtml = renderToStaticMarkup(
        React.createElement(TopSummaryRibbon, {
          state: makeUiState({ status: 'syncing', driftMs: 0, absDriftMs: 0, alertActive: false }),
          onNavigateTab: () => {},
        })
      );
      assert.ok(
        ribbonSyncingHtml.includes('Syncing Clock · 12 Peers'),
        'TopSummaryRibbon must display Syncing Clock (amber) instead of falsely showing Healthy while syncing'
      );
      assert.equal(
        ribbonSyncingHtml.includes('Healthy: Node Synced'),
        false,
        'TopSummaryRibbon must not flash Healthy: Node Synced during clock syncing'
      );
    }

    passed += 1;
  }

  // 10. LF / UTF-8 without BOM hygiene across all modified files
  {
    const touchedFiles = [
      'src/server/stakingSafeguards.ts',
      'src/components/SystemSettings.tsx',
      'src/components/TopSummaryRibbon.tsx',
      'scripts/verify-clock-drift-guard.ts',
      'scripts/verify-audit-fixes.ts',
      '.github/workflows/ci.yml',
      'scripts/release-prep.mjs',
      'SECURITY.md',
      'README.md',
      'package.json',
    ];
    for (const rel of touchedFiles) {
      const buf = fs.readFileSync(path.join(repoRoot, rel));
      assert.ok(
        !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
        `${rel} must be UTF-8 without BOM`
      );
      assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings only (found CR byte)`);
    }
    passed += 1;
  }

  console.log(`PASS: verify-clock-drift-guard (${passed} suites verified)`);
}

main().catch((err) => {
  console.error('FAIL: verify-clock-drift-guard:', err);
  process.exit(1);
});
