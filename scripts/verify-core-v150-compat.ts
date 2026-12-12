import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { HOVER_HELP_CATALOG } from '../src/lib/hoverHelpData.ts';
import { NOVICE_GLOSSARY } from '../src/components/NoviceTerm.tsx';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import { ComponentUpdateRegistry } from '../src/server/componentUpdateRegistry.ts';
import {
  classifyReleaseNotes,
  ConfigUpdateEngine,
  resolveSafeManagedBinaryCandidates,
} from '../src/server/configUpdateEngine.ts';
import {
  APP_GITHUB_RELEASES_URL,
  BABBAGE_TESTNET_DATADIR_NOTE,
  buildNodeDaemonLaunchArgs,
  buildPowerShellGetFileHashCommand,
  clampApiV2Offset,
  evaluateCoreVersionCompatibility,
  evaluateDaemonVersionCompatibility,
  evaluateMainnetV150UpgradeReadiness,
  fetchWithRetry429,
  formatOfficialWindowsZipAssetName,
  formatRfc3339UtcTimestamp,
  generateWindows11Artifacts,
  isAllowedGitHubAssetDownloadUrl,
  isCoreV150OrNewer,
  isCoreV151OrNewer,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  MAX_TESTED_CORE_VERSION_EXCLUSIVE,
  MIN_SUPPORTED_CORE_VERSION,
  NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS,
  parseApiV2AddressResponse,
  parseApiV2Confirmations,
  parseApiV2ListingResponse,
  parseExpectedSha256FromReleaseText,
  parseGitHubAssetSha256Digest,
  parseRetryAfterMs,
  probeMainnetAddressIndexer,
  probeMainnetFeerateIndexer,
  probeMainnetPoolDelegationsIndexer,
  probeMainnetTransactionIndexer,
  readPoolOpsPackageVersion,
  RECOMMENDED_CORE_VERSION,
  resolveExpectedAssetSha256,
  sanitizeAllowedGitHubReleaseUrl,
  selectPoolOpsReleaseAssets,
  selectWindowsReleaseZipAsset,
  SUPPORTED_CORE_RANGE_LABEL,
  validateNodeConfigTomlForVersion,
  validateNodeDaemonCliArgs,
} from '../src/server/mintlayerRpc.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { StartupController } from '../src/server/startupController.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const REAL_V150_SHA256 = '0c47a5d5c1c8b6a8698bb8f9cafb5f35d5fc2b759c6a0c5b322c84f8138ec507';
const REAL_V150_ZIP_NAME = 'Mintlayer_Node_win_1.5.0.zip';
const REAL_V150_RELEASE_BODY = `## Mintlayer Core v1.5.0

Mainnet consensus upgrade activates at block 806,500 (~March 2, 2027).
Upgrade node-daemon and wallet-rpc-daemon together.

### SHA-256 Checksums
\`\`\`
${REAL_V150_SHA256}  ${REAL_V150_ZIP_NAME}
1111111111111111111111111111111111111111111111111111111111111111  Mintlayer_Node_win_1.5.0_Setup.exe
\`\`\`
`;

const REAL_V151_SHA256 = '33b934cf90a66b23b62894d688d3243fa1f241c8489c6d006e5db50f21a9c356';
const REAL_V151_ZIP_NAME = 'Mintlayer_Node_win_1.5.1.zip';
const REAL_V151_BOILERPLATE_RELEASE_BODY = `Release version 1.5.1

Please download the appropriate package for your system.

Docker Images
Find docker images in the docker hub:
https://hub.docker.com/u/mintlayer

File Hashes (SHA256):
${REAL_V151_SHA256}  ${REAL_V151_ZIP_NAME}
2222222222222222222222222222222222222222222222222222222222222222  Mintlayer_Node_linux_1.5.1.tar.gz
`;

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local mock server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: () => new Promise<void>((resClose) => server.close(() => resClose())),
      });
    });
  });
}

async function runCoreV150CompatAudit(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-v150-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevNodeRpc = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletRpc = process.env.MINTLAYER_WALLET_RPC_URL;

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: Breaking node-daemon v1.5.0 Boolean CLI Options & Safe IBD Flag
    // -------------------------------------------------------------------------
    {
      assert.equal(
        NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS.length,
        15,
        'NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS must track all 15 v1.5.0/v1.5.1 Option<bool> flags'
      );
      for (const requiredFlag of [
        '--rpc-local-scanner-catch-up',
        '--blockprod-use-current-time-if-non-pos',
        '--p2p-disable-noise',
        '--p2p-force-dns-query-if-no-global-addresses-known',
      ]) {
        assert.ok(
          (NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS as readonly string[]).includes(requiredFlag),
          `NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS must include ${requiredFlag}`
        );
      }

      for (const flag of NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS) {
        const bareCheck = validateNodeDaemonCliArgs(['mainnet', flag, '--datadir', 'C:\\data']);
        assert.equal(
          bareCheck.ok,
          false,
          `Bare value-less node-daemon boolean flag ${flag} must be rejected`
        );
        assert.ok(bareCheck.bareBooleanFlags.includes(flag));

        const explicitSpace = validateNodeDaemonCliArgs(['mainnet', flag, 'false']);
        assert.equal(explicitSpace.ok, true, `${flag} false must be accepted`);

        const explicitEq = validateNodeDaemonCliArgs(['mainnet', `${flag}=true`]);
        assert.equal(explicitEq.ok, true, `${flag}=true must be accepted`);
      }

      const argsV150 = buildNodeDaemonLaunchArgs({
        dataDir: 'C:\\Users\\test\\AppData\\Local\\ML-PoolOps\\mainnet-ssd',
        nodeBind: '127.0.0.1:3030',
        cookiePath: 'C:\\Users\\test\\AppData\\Local\\ML-PoolOps\\mainnet-ssd\\node-rpc-cookie',
        nodeVersion: 'v1.5.0',
      });
      assert.equal(validateNodeDaemonCliArgs(argsV150).ok, true);
      const ibdFlagIdx = argsV150.indexOf('--enable-db-reckless-mode-in-ibd');
      assert.ok(
        ibdFlagIdx > 0 && argsV150[ibdFlagIdx + 1] === 'false',
        'v1.5.0+ node-daemon args must pass --enable-db-reckless-mode-in-ibd false after mainnet'
      );
      assert.equal(argsV150[0], 'mainnet');

      const argsV145 = buildNodeDaemonLaunchArgs({
        dataDir: 'C:\\Users\\test\\AppData\\Local\\ML-PoolOps\\mainnet-ssd',
        nodeBind: '127.0.0.1:3030',
        nodeVersion: 'v1.4.5',
      });
      assert.equal(validateNodeDaemonCliArgs(argsV145).ok, true);
      assert.equal(
        argsV145.includes('--enable-db-reckless-mode-in-ibd'),
        false,
        'v1.4.x node-daemon args must OMIT --enable-db-reckless-mode-in-ibd (unknown on <1.5.0)'
      );

      // Verify StartupController CLI previews for both v1.5.0 and v1.4.5
      let currentVer = 'v1.5.0';
      const sc = new StartupController(
        () => {},
        () => ({
          version: currentVer,
          nodeBind: '127.0.0.1:3030',
          walletBind: '127.0.0.1:3034',
          dataDir: '%LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd',
          autopilotEnabled: true,
        }),
        () => {}
      );
      try {
        const st150 = sc.getState();
        assert.ok(
          st150.nodePhase.cliPreview.includes('--enable-db-reckless-mode-in-ibd false'),
          'StartupController v1.5.0 preview must include --enable-db-reckless-mode-in-ibd false'
        );
        assert.equal(st150.nodePhase.safeIbdModeFlagApplied, true);
        assert.equal(
          st150.walletPhase.cliPreview.includes('--node-rpc-address 127.0.0.1:3030'),
          true,
          'wallet-rpc-daemon preview must pass SocketAddr host:port without http://'
        );
        assert.equal(
          validateNodeDaemonCliArgs(st150.nodePhase.cliPreview.split(/\s+/).slice(1)).ok,
          true
        );

        currentVer = 'v1.4.5';
        const st145 = sc.getState();
        assert.equal(
          st145.nodePhase.cliPreview.includes('--enable-db-reckless-mode-in-ibd'),
          false,
          'StartupController v1.4.5 preview must omit v1.5.0-only IBD flag'
        );
        assert.equal(st145.nodePhase.safeIbdModeFlagApplied, false);
      } finally {
        sc.dispose();
      }

      results.push({
        suite: 'V150-1 node-daemon Boolean CLI Options & Safe IBD Flag Gating',
        detail:
          'Verified all 15 v1.5.0/v1.5.1 Option<bool> flags (including --rpc-local-scanner-catch-up) require explicit true/false, v1.5.0+ appends --enable-db-reckless-mode-in-ibd false, and v1.4.x omits it cleanly.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: IBD-Safe Shutdown, Update Deferral & Windows PowerShell AST Check
    // -------------------------------------------------------------------------
    {
      const artifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        expressVpnDropGuard: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
      });
      const watchdog = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
      const updater =
        artifacts.find((a) => a.filename === 'ml-poolops-autoupdater.ps1')?.content || '';
      assert.ok(watchdog.length > 1000 && updater.length > 1000);

      for (const [label, script] of [
        ['watchdog', watchdog],
        ['autoupdater', updater],
      ] as const) {
        assert.ok(
          script.includes('Test-NodeIsInInitialBlockDownload'),
          `${label} must probe node IBD status before shutdown`
        );
        assert.ok(
          script.includes('REFUSING Stop-Process -Force') && script.includes('$nodeWaitSec = if ($inIbd -eq $true) { 180 } else { 30 }'),
          `${label} must extend wait to 180s and refuse Stop-Process -Force on node-daemon during IBD`
        );
        assert.ok(
          script.includes('Resolve-ExpectedSha256FromText') &&
            script.includes('$release.body') &&
            script.includes('Resolve-GitHubAssetSha256Digest') &&
            script.includes('$zipAsset.digest'),
          `${label} must parse SHA-256 digests from GitHub release body and cross-check/fallback to assets[].digest`
        );
        assert.ok(
          script.includes('Invoke-MintlayerJsonRpc') && script.includes('$statusCode -eq 429'),
          `${label} must implement HTTP 429 retry/backoff for local RPC calls`
        );
        assert.equal(
          /node-gui\.exe/i.test(script),
          false,
          `${label} must NEVER require or check for removed node-gui.exe`
        );
      }

      assert.ok(
        watchdog.includes('Test-NodeDaemonSupportsSafeIbdFlag') &&
          watchdog.includes('"--enable-db-reckless-mode-in-ibd", "false"'),
        'watchdog must probe v1.5.0 support before passing --enable-db-reckless-mode-in-ibd false'
      );
      assert.ok(
        watchdog.includes('Assert-MatchedCoreDaemonVersions'),
        'watchdog must verify node-daemon and wallet-rpc-daemon do not straddle <1.5.0 / >=1.5.0'
      );
      assert.ok(
        updater.includes('Deferring Mintlayer Core update') &&
          updater.includes('Coupled Upgrade Verification'),
        'autoupdater must defer swaps during IBD and verify both daemons before stopping running processes'
      );

      // On Windows, verify both generated PowerShell scripts parse with 0 AST syntax errors
      // AND run Resolve-ExpectedSha256FromText directly against the real v1.5.0 GitHub release body!
      if (process.platform === 'win32') {
        const psExe = path.win32.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        );
        const watchdogPath = path.join(tempRoot, 'ml-poolops-watchdog.ps1');
        const updaterPath = path.join(tempRoot, 'ml-poolops-autoupdater.ps1');
        const bodyPath = path.join(tempRoot, 'v150-release-body.txt');
        fs.writeFileSync(watchdogPath, watchdog, 'utf8');
        fs.writeFileSync(updaterPath, updater, 'utf8');
        fs.writeFileSync(bodyPath, REAL_V150_RELEASE_BODY, 'utf8');

        for (const scriptPath of [watchdogPath, updaterPath]) {
          const parseOut = execFileSync(
            psExe,
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `$tokens=$null; $errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'PS_AST_OK' }`,
            ],
            { encoding: 'utf8', timeout: 30_000, windowsHide: true }
          ).trim();
          assert.equal(parseOut, 'PS_AST_OK', `PowerShell AST parse failed for ${scriptPath}`);
        }

        const fnMatch = updater.match(/function Resolve-ExpectedSha256FromText[\s\S]*?\n\}/);
        assert.ok(fnMatch, 'Resolve-ExpectedSha256FromText function missing from updater');
        const digestFnMatch = updater.match(/function Resolve-GitHubAssetSha256Digest[\s\S]*?\n\}/);
        assert.ok(digestFnMatch, 'Resolve-GitHubAssetSha256Digest function missing from updater');
        const bodyV151Path = path.join(tempRoot, 'v151-release-body.txt');
        fs.writeFileSync(bodyV151Path, REAL_V151_BOILERPLATE_RELEASE_BODY, 'utf8');
        const psHarnessPath = path.join(tempRoot, 'test-sha256-parser.ps1');
        fs.writeFileSync(
          psHarnessPath,
          `${fnMatch[0]}\n${digestFnMatch[0]}\n$body = Get-Content -Raw -Path '${bodyPath.replace(/'/g, "''")}'\n$hash150 = Resolve-ExpectedSha256FromText -Text $body -TargetFileName '${REAL_V150_ZIP_NAME}'\n$body151 = Get-Content -Raw -Path '${bodyV151Path.replace(/'/g, "''")}'\n$hash151 = Resolve-ExpectedSha256FromText -Text $body151 -TargetFileName '${REAL_V151_ZIP_NAME}'\n$dig151 = Resolve-GitHubAssetSha256Digest -Digest 'sha256:${REAL_V151_SHA256.toUpperCase()}'\n$digBad = Resolve-GitHubAssetSha256Digest -Digest 'md5:deadbeef'\nWrite-Output "$hash150|$hash151|$dig151|$([string]::IsNullOrEmpty($digBad))"\n`,
          'utf8'
        );
        const psHash = execFileSync(
          psExe,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psHarnessPath],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true }
        ).trim();
        assert.equal(
          psHash,
          `${REAL_V150_SHA256}|${REAL_V151_SHA256}|${REAL_V151_SHA256}|True`,
          'PowerShell SHA-256 parsers must extract exact v1.5.0/v1.5.1 body hashes and parse assets[].digest'
        );
      }

      const reg = new ComponentUpdateRegistry('v1.4.5', 'v1.5.0');
      const ibdDecision = reg.evaluateSafeWindow(0, true);
      assert.equal(ibdDecision.safeToProceed, false);
      assert.equal(ibdDecision.reason, 'node_ibd_active');
      assert.equal(reg.evaluateSafeWindow(0, false).safeToProceed, true);

      results.push({
        suite: 'V150-2 IBD-Safe Shutdown, Update Deferral & PowerShell AST Verification',
        detail:
          'Verified 0 PowerShell AST errors, 180s IBD wait with no Stop-Process -Force during IBD, IBD update deferral, and live PS SHA-256 extraction.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: GitHub v1.5.0 Asset Selector, SHA-256 Parser & Zero node-gui.exe
    // -------------------------------------------------------------------------
    {
      const selected = selectWindowsReleaseZipAsset([
        { name: 'Mintlayer_Node_win_1.5.0_Setup.exe' },
        { name: 'Mintlayer_Node_linux_1.5.0.tar.gz' },
        { name: 'Mintlayer_Node_win_node-gui_1.4.5.zip' },
        { name: REAL_V150_ZIP_NAME },
      ]);
      assert.equal(selected?.name, REAL_V150_ZIP_NAME);
      assert.equal(formatOfficialWindowsZipAssetName('v1.5.0'), REAL_V150_ZIP_NAME);
      assert.equal(formatOfficialWindowsZipAssetName('v1.5.1'), REAL_V151_ZIP_NAME);
      assert.equal(formatOfficialWindowsZipAssetName(''), REAL_V151_ZIP_NAME);

      assert.equal(
        parseExpectedSha256FromReleaseText(REAL_V150_RELEASE_BODY, REAL_V150_ZIP_NAME),
        REAL_V150_SHA256
      );
      assert.equal(
        parseExpectedSha256FromReleaseText(REAL_V151_BOILERPLATE_RELEASE_BODY, REAL_V151_ZIP_NAME),
        REAL_V151_SHA256
      );
      assert.equal(
        parseGitHubAssetSha256Digest(`sha256:${REAL_V151_SHA256.toUpperCase()}`),
        REAL_V151_SHA256
      );
      assert.equal(parseGitHubAssetSha256Digest('sha256:nothex'), null);
      assert.equal(parseGitHubAssetSha256Digest(null), null);

      assert.deepEqual(
        resolveExpectedAssetSha256({
          releaseBody: REAL_V151_BOILERPLATE_RELEASE_BODY,
          assetName: REAL_V151_ZIP_NAME,
          assetDigest: `sha256:${REAL_V151_SHA256}`,
        }),
        { sha256: REAL_V151_SHA256, mismatch: false, source: 'body_and_digest' }
      );
      assert.deepEqual(
        resolveExpectedAssetSha256({
          releaseBody: '',
          assetName: REAL_V151_ZIP_NAME,
          assetDigest: `sha256:${REAL_V151_SHA256}`,
        }),
        { sha256: REAL_V151_SHA256, mismatch: false, source: 'digest' }
      );
      assert.deepEqual(
        resolveExpectedAssetSha256({
          releaseBody: REAL_V151_BOILERPLATE_RELEASE_BODY,
          assetName: REAL_V151_ZIP_NAME,
          assetDigest: `sha256:${'f'.repeat(64)}`,
        }),
        { sha256: null, mismatch: true, source: 'none' }
      );
      assert.equal(
        parseExpectedSha256FromReleaseText(
          `${REAL_V150_SHA256} *${REAL_V150_ZIP_NAME}`,
          REAL_V150_ZIP_NAME
        ),
        REAL_V150_SHA256
      );
      assert.equal(
        parseExpectedSha256FromReleaseText(REAL_V150_RELEASE_BODY, 'other-file.zip'),
        null
      );

      // Verify nested ZIP extraction discovery in resolveSafeManagedBinaryCandidates
      const nestedBinRoot = path.join(tempRoot, 'bin-nested-test');
      const nestedExe = path.join(
        nestedBinRoot,
        'v1.5.0',
        'Mintlayer_Node_win_1.5.0',
        'node-daemon.exe'
      );
      fs.mkdirSync(path.dirname(nestedExe), { recursive: true });
      fs.writeFileSync(nestedExe, 'stub', 'utf8');
      const found = resolveSafeManagedBinaryCandidates(nestedBinRoot, 'node-daemon.exe');
      assert.deepEqual(found, [nestedExe]);

      // Verify ZERO references to removed node-gui.exe anywhere in src/
      const srcFiles = walkSourceFiles(path.join(repoRoot, 'src'));
      for (const file of srcFiles) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(
          /node-gui\.exe/i.test(text),
          false,
          `Removed Core binary node-gui.exe must not be referenced in ${file}`
        );
      }

      results.push({
        suite: 'V150-3 GitHub Release Asset Selection, Release-Body SHA-256 & Zero node-gui.exe',
        detail:
          'Verified Mintlayer_Node_win_1.5.0.zip selection, 2-space SHA-256 body parsing, nested ZIP binary discovery, and zero node-gui.exe references.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: Coupled Upgrade, Daemon Version Skew & Block 806,500 Readiness
    // -------------------------------------------------------------------------
    {
      const crossSkew = evaluateDaemonVersionCompatibility('v1.4.5', 'v1.5.0');
      assert.equal(crossSkew.skewDetected, true);
      assert.equal(crossSkew.criticalCrossV150Skew, true);
      assert.equal(crossSkew.effectiveLowestVersion, 'v1.4.5');
      assert.ok(crossSkew.warning?.includes('TimestampSearchData'));

      const minorSkew = evaluateDaemonVersionCompatibility('v1.5.0', 'v1.5.1');
      assert.equal(minorSkew.skewDetected, true);
      assert.equal(minorSkew.criticalCrossV150Skew, false);

      const matched = evaluateDaemonVersionCompatibility('v1.5.0', 'v1.5.0');
      assert.equal(matched.skewDetected, false);
      assert.equal(matched.criticalCrossV150Skew, false);

      const warnReadiness = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.4.5',
        currentBlockHeight: 742_000,
      });
      assert.equal(warnReadiness.upgradeRequired, true);
      assert.equal(warnReadiness.targetVersion, 'v1.5.1');
      assert.equal(warnReadiness.recommendedVersion, 'v1.5.1');
      assert.equal(warnReadiness.activationBlockHeight, MAINNET_V150_UPGRADE_BLOCK_HEIGHT);
      assert.equal(warnReadiness.blocksRemaining, 64_500);
      assert.equal(warnReadiness.severity, 'warning');

      const urgentReadiness = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.4.5',
        currentBlockHeight: 795_000,
      });
      assert.equal(urgentReadiness.upgradeRequired, true);
      assert.equal(urgentReadiness.blocksRemaining, 11_500);
      assert.equal(urgentReadiness.severity, 'critical');

      const okReadiness = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.5.0',
        currentBlockHeight: 742_000,
      });
      assert.equal(okReadiness.upgradeRequired, false);
      assert.equal(okReadiness.isCoreV150OrNewer, true);
      assert.equal(okReadiness.targetVersion, 'v1.5.0');
      assert.equal(okReadiness.recommendedVersion, 'v1.5.1');
      assert.equal(okReadiness.severity, 'ok');

      const okReadinessV151 = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.5.1',
        currentBlockHeight: 742_000,
      });
      assert.equal(okReadinessV151.upgradeRequired, false);
      assert.equal(okReadinessV151.isCoreV150OrNewer, true);
      assert.equal(okReadinessV151.targetVersion, 'v1.5.1');
      assert.equal(okReadinessV151.recommendedVersion, 'v1.5.1');
      assert.equal(okReadinessV151.severity, 'ok');

      const classified = classifyReleaseNotes(
        'v1.5.0',
        'Mintlayer Core v1.5.0',
        REAL_V150_RELEASE_BODY,
        'v1.4.5'
      );
      assert.equal(classified.classification, 'mandatory_hard_fork');
      assert.equal(classified.forkBlockHeight, 806_500);

      // Boilerplate GitHub v1.5.1 release body must never emit "Release version 1.5.1" or "Please download..." as summary
      const classifiedV151From145 = classifyReleaseNotes(
        'v1.5.1',
        'Release v1.5.1',
        REAL_V151_BOILERPLATE_RELEASE_BODY,
        'v1.4.5'
      );
      assert.equal(classifiedV151From145.classification, 'mandatory_hard_fork');
      assert.equal(classifiedV151From145.forkBlockHeight, 806_500);
      assert.ok(
        classifiedV151From145.summary.includes('806,500'),
        'v1.4.5 -> v1.5.1 summary must highlight Block #806,500 consensus boundary'
      );
      assert.equal(
        /Release version|Please download|Docker Images|File Hashes/i.test(classifiedV151From145.summary),
        false,
        `v1.4.5 -> v1.5.1 summary must filter GitHub boilerplate (got: ${classifiedV151From145.summary})`
      );

      const classifiedV151From150 = classifyReleaseNotes(
        'v1.5.1',
        'Release v1.5.1',
        REAL_V151_BOILERPLATE_RELEASE_BODY,
        'v1.5.0'
      );
      assert.equal(classifiedV151From150.classification, 'routine_non_consensus');
      assert.equal(
        /Release version|Please download|Docker Images|File Hashes/i.test(classifiedV151From150.summary),
        false,
        `v1.5.0 -> v1.5.1 summary must filter GitHub boilerplate (got: ${classifiedV151From150.summary})`
      );

      // Verify OrchestratorEngine surfaces critical pre-flight + anomaly on cross-1.5.0 daemon skew
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'orch-skew-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'orch-skew-root', 'user-data');
      const engine = new OrchestratorEngine();
      try {
        engine.configUpdateEngine.setDetectedDaemonVersions('v1.4.5', 'v1.5.0');
        const stSkew = engine.getState();
        const binCheck = stSkew.preFlightChecks.find((c) => c.id === 'bin-sha256');
        assert.equal(binCheck?.status, 'fail', 'Cross-v1.5.0 daemon skew must fail bin-sha256 pre-flight');
        assert.ok(
          stSkew.dashboardTelemetry.anomalies.some(
            (a) => a.id === 'daemon-version-skew' && a.severity === 'critical'
          ),
          'Cross-v1.5.0 daemon skew must emit critical dashboard anomaly'
        );
        assert.equal(stSkew.fullStackUpdater.hudBadgeState, 'action_needed_hard_fork');

        // Verify companion /api/poolops/v1/health exposes core_upgrade & is_initial_block_download cleanly
        const companion = new PoolOpsCompanionService(engine, 39991);
        try {
          type HealthShape = {
            sync: { is_initial_block_download: boolean };
            telemetry: {
              core_upgrade: {
                installed_version: string;
                activation_block_height: number;
                target_version: string;
                recommended_version: string;
                status: string;
                daemon_version_skew: boolean;
                daemon_version_skew_critical: boolean;
                upgrade_required: boolean;
                headline: string;
                detail: string;
                warning: string;
              };
            };
          };
          const healthSkew = companion.buildHealthPayload() as HealthShape;
          assert.equal(typeof healthSkew.sync.is_initial_block_download, 'boolean');
          assert.equal(healthSkew.telemetry.core_upgrade.activation_block_height, 806_500);
          assert.equal(healthSkew.telemetry.core_upgrade.target_version, 'v1.5.1');
          assert.equal(healthSkew.telemetry.core_upgrade.recommended_version, 'v1.5.1');
          assert.ok(healthSkew.telemetry.core_upgrade.status.length > 0);
          assert.ok(healthSkew.telemetry.core_upgrade.detail.length > 0);
          assert.ok(healthSkew.telemetry.core_upgrade.warning.length > 0);
          assert.equal(healthSkew.telemetry.core_upgrade.daemon_version_skew, true);
          assert.equal(healthSkew.telemetry.core_upgrade.daemon_version_skew_critical, true);
          assert.equal(healthSkew.telemetry.core_upgrade.upgrade_required, true);

          // Backwards-compat interop check for installed v1.5.0 (shipped AIO v2.1.6 contract)
          engine.configUpdateEngine.setDetectedDaemonVersions('v1.5.0', 'v1.5.0');
          const health150 = companion.buildHealthPayload() as HealthShape;
          assert.equal(health150.telemetry.core_upgrade.installed_version, 'v1.5.0');
          assert.equal(health150.telemetry.core_upgrade.target_version, 'v1.5.0');
          assert.equal(health150.telemetry.core_upgrade.recommended_version, 'v1.5.1');
          assert.equal(
            health150.telemetry.core_upgrade.status,
            'CORE v1.5.0 COMPATIBLE (v1.5.1 AVAILABLE)'
          );
          assert.equal(health150.telemetry.core_upgrade.upgrade_required, false);
          assert.ok(health150.telemetry.core_upgrade.detail.length > 0);
          assert.notEqual(
            health150.telemetry.core_upgrade.detail,
            health150.telemetry.core_upgrade.headline
          );
          assert.equal(health150.telemetry.core_upgrade.warning, '');

          // Check installed v1.5.1 ready contract
          engine.configUpdateEngine.setDetectedDaemonVersions('v1.5.1', 'v1.5.1');
          const health151 = companion.buildHealthPayload() as HealthShape;
          assert.equal(health151.telemetry.core_upgrade.installed_version, 'v1.5.1');
          assert.equal(health151.telemetry.core_upgrade.target_version, 'v1.5.1');
          assert.equal(health151.telemetry.core_upgrade.recommended_version, 'v1.5.1');
          assert.equal(health151.telemetry.core_upgrade.status, 'CORE v1.5.1 READY');
          assert.equal(health151.telemetry.core_upgrade.upgrade_required, false);
          assert.ok(health151.telemetry.core_upgrade.detail.length > 0);
          assert.notEqual(
            health151.telemetry.core_upgrade.detail,
            health151.telemetry.core_upgrade.headline
          );
          assert.equal(health151.telemetry.core_upgrade.warning, '');
        } finally {
          companion.dispose();
        }
      } finally {
        engine.dispose();
      }

      results.push({
        suite: 'V150-4 Coupled Upgrade Skew Detection & Block 806,500 Readiness',
        detail:
          'Verified cross-1.5.0 TimestampSearchData skew blocking, Block 806,500 countdown (64,500 & 11,500 blocks), release note comma-height parsing, and HUD/pre-flight escalation.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: RPC HTTP 429 Retry, Argon2id Auth Cache & API v2 v1.5.0 Shapes
    // -------------------------------------------------------------------------
    {
      // 5a. Retry-After parser & HTTP 429 retry/backoff on local RPC
      assert.equal(parseRetryAfterMs('2', 200, 4000), 2000);
      assert.equal(parseRetryAfterMs('10', 200, 3000), 3000);
      assert.equal(parseRetryAfterMs(null, 250, 3000), 250);

      let rpcAttempts = 0;
      let seenOrigins = 0;
      const mockRpc = await startLocalServer((req, res) => {
        if (req.headers.origin) seenOrigins += 1;
        rpcAttempts += 1;
        if (rpcAttempts <= 2) {
          res.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Too Many Requests' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { best_block_height: 750_000 } }));
      });
      try {
        const out = await fetchWithRetry429(
          mockRpc.url,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
          { maxRetries: 3, baseDelayMs: 50, maxDelayMs: 200 }
        );
        assert.equal(out.response.status, 200);
        assert.equal(out.retryCount, 2);
        assert.equal(out.http429Count, 2);
        assert.equal(seenOrigins, 0, 'Outbound RPC/API calls must never inject Origin header');
      } finally {
        await mockRpc.close();
      }

      // 5b. ConfigUpdateEngine must treat HTTP 429 as active Mintlayer daemon (no false port conflict)
      const rateLimitedDaemon = await startLocalServer((_req, res) => {
        res.writeHead(429, { 'Retry-After': '1', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate limit' }));
      });
      try {
        process.env.MINTLAYER_NODE_RPC_URL = rateLimitedDaemon.url;
        const cfg = new ConfigUpdateEngine(
          () => {},
          () => {},
          path.join(tempRoot, 'cfg-429-user-data')
        );
        try {
          await cfg.runLocalDiscoveryAndCookieSync(false);
          assert.equal(
            cfg.getState().nodeRpc.port,
            rateLimitedDaemon.port,
            'HTTP 429 from local node-daemon must NOT trigger false port reassignment'
          );
          assert.equal(cfg.getState().nodeRpc.status, 'synced');
        } finally {
          cfg.dispose();
        }
      } finally {
        await rateLimitedDaemon.close();
        if (prevNodeRpc === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
        else process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpc;
      }

      // 5c. Argon2id auth header caching in OrchestratorEngine (stale cookie skipped after first success)
      const authRoot = path.join(tempRoot, 'argon-cache-root');
      const authUserData = path.join(authRoot, 'user-data');
      const authMainnetSsd = path.join(authRoot, 'mainnet-ssd');
      const authRpcDir = path.join(authUserData, 'rpc');
      fs.mkdirSync(authMainnetSsd, { recursive: true });
      fs.mkdirSync(authRpcDir, { recursive: true });
      // Put a stale cookie in mainnet-ssd and the valid cookie in user-data/rpc
      fs.writeFileSync(path.join(authMainnetSsd, 'wallet-rpc-cookie'), 'stale:wrong', 'utf8');
      fs.writeFileSync(path.join(authRpcDir, 'wallet-rpc-cookie'), '__cookie__:goodsecret', 'utf8');
      const expectedGoodAuth = `Basic ${Buffer.from('__cookie__:goodsecret', 'utf8').toString('base64')}`;

      let staleAuthAttempts = 0;
      let goodAuthAttempts = 0;
      const mockWalletAuth = await startLocalServer((req, res) => {
        if (req.headers.authorization !== expectedGoodAuth) {
          staleAuthAttempts += 1;
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        goodAuthAttempts += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { wallet_id: 'w1', accounts: [] } }));
      });
      try {
        process.env.ML_POOLOPS_DATA_ROOT = authRoot;
        process.env.ML_POOLOPS_USER_DATA_DIR = authUserData;
        process.env.MINTLAYER_WALLET_RPC_URL = mockWalletAuth.url;
        const authEngine = new OrchestratorEngine();
        try {
          await authEngine.probeLiveDaemonWallet();
          const staleAfterFirst = staleAuthAttempts;
          assert.ok(goodAuthAttempts >= 1, 'First probe must succeed with valid cookie');
          await authEngine.probeLiveDaemonWallet();
          assert.equal(
            staleAuthAttempts,
            staleAfterFirst,
            'Cached working Authorization header must avoid re-trying stale cookie (40x Argon2id cost)'
          );
        } finally {
          authEngine.dispose();
        }
      } finally {
        await mockWalletAuth.close();
        if (prevWalletRpc === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpc;
      }

      // 5d. Explorer API v2 v1.5.0 response shapes (truncated wrappers, 503, confirmations, offset cap)
      assert.deepEqual(parseApiV2ListingResponse([{ id: 1 }]), {
        items: [{ id: 1 }],
        truncated: false,
        valid: true,
      });
      assert.deepEqual(parseApiV2ListingResponse({ items: [{ id: 1 }, { id: 2 }], truncated: true }), {
        items: [{ id: 1 }, { id: 2 }],
        truncated: true,
        valid: true,
      });
      assert.deepEqual(parseApiV2ListingResponse({ utxos: [{ id: 'u1' }], truncated: true }), {
        items: [{ id: 'u1' }],
        truncated: true,
        valid: true,
      });
      assert.deepEqual(parseApiV2ListingResponse({ custom_rows: [{ id: 'r1' }], truncated: true }), {
        items: [{ id: 'r1' }],
        truncated: true,
        valid: true,
      });
      assert.equal(parseApiV2ListingResponse('corrupt').valid, false);

      // Verify retired /api/v1 fallback endpoint is removed from indexer registry (direct v2 -> local-node-rpc)
      const cfgIdxCheck = new ConfigUpdateEngine(
        () => {},
        () => {},
        path.join(tempRoot, 'cfg-idx-registry-check')
      );
      try {
        const regIds = cfgIdxCheck.getState().indexer.registry.map((e) => e.id);
        assert.deepEqual(regIds, ['official-v2', 'local-node-rpc']);
        assert.equal(
          cfgIdxCheck.getState().indexer.registry.some((e) => e.url.includes('/api/v1')),
          false,
          'Retired /api/v1 endpoint must not appear in indexer registry'
        );
      } finally {
        cfgIdxCheck.dispose();
      }

      assert.equal(parseApiV2AddressResponse({ transaction_history: ['tx1'], truncated: true }).truncated, true);
      assert.equal(parseApiV2Confirmations('0'), 0);
      assert.equal(parseApiV2Confirmations('14'), 14);
      assert.equal(parseApiV2Confirmations(null), null);
      assert.equal(parseApiV2Confirmations(7), 7);
      assert.equal(parseApiV2Confirmations('bad'), null);
      assert.equal(clampApiV2Offset(2_500_000), 1_000_000);
      assert.equal(clampApiV2Offset(-10), 0);

      const samplePool = generateDeterministicMintlayerAddress('mpool', 'v150-pool-test');
      const sampleAddr = generateDeterministicMintlayerAddress('mtc', 'v150-addr-test');
      const sampleTx = 'a'.repeat(64);
      let apiV2Mode: 'truncated' | '503' | 'confirmations_str_zero' | 'confirmations_str_five' =
        'truncated';
      const mockApiV2 = await startLocalServer((req, res) => {
        assert.equal(req.headers.origin, undefined, 'API v2 requests must never send Origin header');
        const url = req.url || '';
        if (apiV2Mode === '503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'CatchupInProgress' }));
          return;
        }
        if (url.includes('/delegations') || url.includes('/spendable-utxos') || url.includes('/all-utxos')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [{ id: 'row-1' }], truncated: true }));
          return;
        }
        if (url.includes('/api/v2/address/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ coin_balance: { decimal: '100' }, transaction_history: ['tx1'], truncated: true }));
          return;
        }
        if (url.includes('/api/v2/transaction/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (apiV2Mode === 'confirmations_str_zero') {
            res.end(JSON.stringify({ confirmations: '0', block_id: null, block_height: null }));
          } else {
            res.end(JSON.stringify({ confirmations: '5', block_id: null, block_height: null }));
          }
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ amount_per_kb: '1000000000' }));
      });
      try {
        const poolDelgs = await probeMainnetPoolDelegationsIndexer(samplePool, {
          baseUrl: mockApiV2.url,
        });
        assert.equal(poolDelgs.ok, true);
        assert.equal(poolDelgs.truncated, true);
        assert.equal(poolDelgs.items.length, 1);

        const addrSummary = await probeMainnetAddressIndexer(sampleAddr, {
          endpoint: 'summary',
          baseUrl: mockApiV2.url,
        });
        assert.equal(addrSummary.status, 'ok');
        assert.equal(addrSummary.truncated, true);

        const addrUtxos = await probeMainnetAddressIndexer(sampleAddr, {
          endpoint: 'spendable-utxos',
          baseUrl: mockApiV2.url,
        });
        assert.equal(addrUtxos.status, 'ok');
        assert.equal(addrUtxos.truncated, true);
        assert.equal(addrUtxos.items.length, 1);

        apiV2Mode = 'confirmations_str_zero';
        const txZero = await probeMainnetTransactionIndexer(sampleTx, { baseUrl: mockApiV2.url });
        assert.equal(txZero.status, 'mempool');
        assert.equal(txZero.confirmations, 0);

        apiV2Mode = 'confirmations_str_five';
        const txFive = await probeMainnetTransactionIndexer(sampleTx, { baseUrl: mockApiV2.url });
        assert.equal(txFive.status, 'confirmed');
        assert.equal(txFive.confirmations, 5);

        apiV2Mode = '503';
        const addr503 = await probeMainnetAddressIndexer(sampleAddr, {
          endpoint: 'summary',
          baseUrl: mockApiV2.url,
        });
        assert.equal(
          addr503.status,
          'catchup_in_progress',
          'HTTP 503 on /address/{addr} must map to catchup_in_progress (never empty/zero)'
        );
        const fee503 = await probeMainnetFeerateIndexer({ baseUrl: mockApiV2.url });
        assert.equal(fee503.ok, false);
        assert.equal(fee503.unavailable503, true);
        const tx503 = await probeMainnetTransactionIndexer(sampleTx, { baseUrl: mockApiV2.url });
        assert.equal(tx503.status, 'error');
        assert.equal(tx503.http503, true);
      } finally {
        await mockApiV2.close();
      }

      results.push({
        suite: 'V150-5 RPC HTTP 429 Retry, Argon2id Auth Cache & API v2 Truncated/503/Confirmations',
        detail:
          'Verified HTTP 429 Retry-After backoff, 429 port-probe handling, cached RPC auth header, API v2 {items,truncated} unwrapping, 503 CatchupInProgress handling, string confirmations, and offset cap.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: config.toml [logging] Guard, RFC 3339 Timestamps & Babbage Testnet
    // -------------------------------------------------------------------------
    {
      const badToml = validateNodeConfigTomlForVersion('[logging]\nlevel = "info"\n', 'v1.4.5');
      assert.equal(badToml.ok, false);
      assert.ok(badToml.warnings[0]?.includes('[logging]'));

      const okToml = validateNodeConfigTomlForVersion('[logging]\nlevel = "info"\n', 'v1.5.0');
      assert.equal(okToml.ok, true);

      const badPosSeal = validateNodeConfigTomlForVersion(
        '[chainstate]\npos_seal_activation_gate = "test"\n',
        'v1.4.5'
      );
      assert.equal(badPosSeal.ok, false);
      assert.ok(badPosSeal.warnings[0]?.includes('pos_seal_activation_gate'));
      assert.equal(
        validateNodeConfigTomlForVersion('[chainstate]\npos_seal_activation_gate = "test"\n', 'v1.5.0').ok,
        true
      );

      const badCatchUp150 = validateNodeConfigTomlForVersion(
        '[rpc]\nlocal_scanner_catch_up = true\n',
        'v1.5.0'
      );
      assert.equal(badCatchUp150.ok, false);
      assert.ok(badCatchUp150.warnings[0]?.includes('local_scanner_catch_up'));

      const okCatchUp151 = validateNodeConfigTomlForVersion(
        '[rpc]\nhttp_bind_address = "127.0.0.1:3030"\nlocal_scanner_catch_up = true\n',
        'v1.5.1'
      );
      assert.equal(okCatchUp151.ok, true);
      assert.ok(
        okCatchUp151.advisories.some((a) => a.includes('loopback')),
        'v1.5.1 local_scanner_catch_up = true must emit authenticated loopback advisory'
      );

      const okCatchUpIpv6Loopback = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "[::1]:3030"\nlocal_scanner_catch_up = true\n',
        'v1.5.1'
      );
      assert.equal(
        okCatchUpIpv6Loopback.ok,
        true,
        'v1.5.1 local_scanner_catch_up = true must accept IPv6 loopback [::1]:3030'
      );

      const okCatchUp127Subnet = validateNodeConfigTomlForVersion(
        '[rpc]\nhttp_bind_address = "127.0.0.2:3030"\nlocal_scanner_catch_up = true\n',
        'v1.5.1'
      );
      assert.equal(
        okCatchUp127Subnet.ok,
        true,
        'v1.5.1 local_scanner_catch_up = true must accept 127.0.0.0/8 loopback binds'
      );

      const badCatchUpIpv6Any = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "[::]:3030"\nlocal_scanner_catch_up = true\n',
        'v1.5.1'
      );
      assert.equal(badCatchUpIpv6Any.ok, false);
      assert.ok(badCatchUpIpv6Any.warnings.some((w) => w.includes('non-loopback')));

      const badCatchUpBind = validateNodeConfigTomlForVersion(
        '[rpc]\nhttp_bind_address = "0.0.0.0:3030"\nlocal_scanner_catch_up = true\n',
        'v1.5.1'
      );
      assert.equal(badCatchUpBind.ok, false);
      assert.ok(badCatchUpBind.warnings.some((w) => w.includes('non-loopback')));

      const badCatchUpNoAuth = validateNodeConfigTomlForVersion(
        '[rpc]\nno_authentication = true\nlocal_scanner_catch_up = true\n',
        'v1.5.1'
      );
      assert.equal(badCatchUpNoAuth.ok, false);
      assert.ok(badCatchUpNoAuth.warnings.some((w) => w.includes('authentication is disabled')));

      // Confirm ML-PoolOps never writes config.toml directly
      const srcFiles = walkSourceFiles(path.join(repoRoot, 'src'));
      for (const file of srcFiles) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(
          /writeFile(?:Sync)?\([^)]*config\.toml/i.test(text),
          false,
          `ML-PoolOps must not write config.toml directly (${file})`
        );
      }

      assert.equal(
        formatRfc3339UtcTimestamp(Date.UTC(2027, 2, 2, 5, 4, 3)),
        '2027-03-02T05:04:03Z',
        'RFC 3339 timestamp must be zero-padded YYYY-MM-DDTHH:MM:SSZ'
      );
      assert.equal(RECOMMENDED_CORE_VERSION, 'v1.5.1');
      assert.equal(isCoreV150OrNewer('v1.5.0'), true);
      assert.equal(isCoreV150OrNewer('v1.4.5'), false);
      assert.equal(isCoreV151OrNewer('v1.5.1'), true);
      assert.equal(isCoreV151OrNewer('v1.5.0'), false);
      assert.ok(BABBAGE_TESTNET_DATADIR_NOTE.includes('Babbage'));
      assert.ok(
        BABBAGE_TESTNET_DATADIR_NOTE.includes('v1.5.1') &&
          BABBAGE_TESTNET_DATADIR_NOTE.includes('ACF37A3F'),
        'BABBAGE_TESTNET_DATADIR_NOTE must document v1.5.1 Babbage genesis refresh'
      );

      const userGuideSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'UserGuide.tsx'),
        'utf8'
      );
      assert.ok(
        userGuideSrc.includes('Babbage') && userGuideSrc.includes('v1.5.1'),
        'UserGuide must note v1.5.1 Babbage testnet fresh datadir'
      );

      // Recovery CLI sheet must use positional `wallet-cli mainnet` (never `--network mainnet`)
      const vaultCryptoSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'server', 'vaultCrypto.ts'),
        'utf8'
      );
      assert.equal(
        /wallet-cli\s+--network\s+mainnet/i.test(vaultCryptoSrc),
        false,
        'vaultCrypto.ts must not use invalid wallet-cli --network mainnet flag'
      );
      assert.ok(
        vaultCryptoSrc.includes('wallet-cli mainnet --wallet-file recovered.dat'),
        'vaultCrypto.ts must use valid positional wallet-cli mainnet --wallet-file recovered.dat syntax'
      );

      results.push({
        suite: 'V150-6 config.toml [logging] Guard, RFC 3339 Timestamps & Babbage Testnet',
        detail:
          'Verified [logging] <1.5.0 guard, zero direct config.toml writes, strict zero-padded RFC 3339 formatting, and Babbage testnet fresh-datadir note.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 7: Option A v1.4.5 — Core Compatibility Range (>=1.5.0 <1.6.0) & Escalation
    // -------------------------------------------------------------------------
    {
      assert.equal(MIN_SUPPORTED_CORE_VERSION, 'v1.5.0');
      assert.equal(MAX_TESTED_CORE_VERSION_EXCLUSIVE, 'v1.6.0');
      assert.ok(SUPPORTED_CORE_RANGE_LABEL.includes('>=1.5.0 <1.6.0'));

      // Range verdicts
      assert.equal(evaluateCoreVersionCompatibility('v1.5.0').status, 'compatible');
      assert.equal(evaluateCoreVersionCompatibility('v1.5.0').requiresPoolOpsUpdate, false);
      assert.equal(evaluateCoreVersionCompatibility('v1.5.9').status, 'compatible');
      assert.equal(evaluateCoreVersionCompatibility('v1.4.5').status, 'upgrade_required_below_min');

      for (const blockedVer of ['v1.6.0', 'v2.0.0']) {
        const verdict = evaluateCoreVersionCompatibility(blockedVer);
        assert.equal(
          verdict.status,
          'unsupported_newer_core',
          `${blockedVer} must be blocked as unsupported_newer_core`
        );
        assert.equal(verdict.requiresPoolOpsUpdate, true);
        assert.ok(verdict.detail.includes(APP_GITHUB_RELEASES_URL));

        const notesVerdict = classifyReleaseNotes(
          blockedVer,
          `Mintlayer Core ${blockedVer}`,
          'Routine performance improvements (no fork keywords in notes).',
          'v1.5.0'
        );
        assert.equal(
          notesVerdict.classification,
          'unsupported_minor_or_major',
          `${blockedVer} must classify as unsupported_minor_or_major even without hard-fork keywords`
        );
      }

      const prereleaseVerdict = evaluateCoreVersionCompatibility('v1.5.1-rc1');
      assert.equal(
        prereleaseVerdict.status,
        'prerelease_blocked',
        'v1.5.1-rc1 must be blocked as prerelease_blocked'
      );
      assert.equal(prereleaseVerdict.requiresPoolOpsUpdate, true);
      assert.equal(
        classifyReleaseNotes('v1.5.1-rc1', 'RC1', 'Release candidate', 'v1.5.0').classification,
        'unsupported_minor_or_major'
      );

      // End-to-end OrchestratorEngine escalation for v1.6.0 & v1.5.1-rc1
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'orch-compat-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'orch-compat-root', 'user-data');
      const compatEngine = new OrchestratorEngine();
      try {
        // 1. Test unsupported minor release v1.6.0
        compatEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.6.0',
          name: 'Mintlayer Core v1.6.0',
          body: `Minor release with RPC changes.\n0c47a5d5c1c8b6a8698bb8f9cafb5f35d5fc2b759c6a0c5b322c84f8138ec507  Mintlayer_Node_win_1.6.0.zip`,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.6.0',
          assets: [{ name: 'Mintlayer_Node_win_1.6.0.zip' }],
        });
        const st160 = compatEngine.getState();
        assert.equal(st160.configSync.coreUpdater.status, 'unsupported_newer_core');
        assert.equal(
          st160.configSync.coreUpdater.updateClassification,
          'unsupported_minor_or_major'
        );
        assert.equal(
          st160.configSync.coreUpdater.sha256Verified,
          false,
          'Reading a release body hash must never set sha256Verified=true before disk verification'
        );
        assert.equal(
          st160.configSync.coreUpdater.expectedSha256FromRelease,
          REAL_V150_SHA256
        );
        assert.equal(st160.fullStackUpdater.coreBinaryUpdate.phase, 'unsupported_newer_core');
        assert.equal(st160.fullStackUpdater.coreBinaryUpdate.hardForkPausedAutoSwap, true);
        assert.equal(st160.fullStackUpdater.hudBadgeState, 'action_needed_hard_fork');
        assert.ok(st160.fullStackUpdater.hudBadgeLabel.includes('Update ML-PoolOps First'));

        const binPreFlight160 = st160.preFlightChecks.find((c) => c.id === 'bin-sha256');
        assert.equal(
          binPreFlight160?.status,
          'fail',
          'v1.6.0 unsupported_newer_core must fail bin-sha256 pre-flight check'
        );
        assert.ok(
          st160.dashboardTelemetry.anomalies.some((a) => a.id === 'core-compatibility-blocked'),
          'v1.6.0 unsupported_newer_core must emit core-compatibility-blocked dashboard anomaly'
        );

        const companion160 = new PoolOpsCompanionService(compatEngine, 39992);
        try {
          const health160 = companion160.buildHealthPayload() as {
            poolops_version?: string;
            telemetry: {
              core_upgrade: {
                supported_core_range?: string;
                compatibility_status?: string;
                requires_poolops_update?: boolean;
              };
            };
          };
          assert.ok(
            String(health160.poolops_version || '').includes('1.5.3'),
            `Companion poolops_version must dynamically report 1.5.3 (got ${health160.poolops_version})`
          );
          assert.equal(health160.telemetry.core_upgrade.supported_core_range, SUPPORTED_CORE_RANGE_LABEL);
          assert.equal(health160.telemetry.core_upgrade.compatibility_status, 'unsupported_newer_core');
          assert.equal(health160.telemetry.core_upgrade.requires_poolops_update, true);
        } finally {
          companion160.dispose();
        }

        // 2. Test pre-release v1.5.1-rc1 escalation
        compatEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.1-rc1',
          name: 'Mintlayer Core v1.5.1-rc1',
          body: 'Release candidate',
          prerelease: true,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.1-rc1',
          assets: [{ name: 'Mintlayer_Node_win_1.5.1-rc1.zip' }],
        });
        const stRc = compatEngine.getState();
        assert.equal(stRc.configSync.coreUpdater.status, 'unsupported_newer_core');
        assert.equal(stRc.configSync.coreUpdater.coreCompatibility.status, 'prerelease_blocked');
        assert.equal(
          stRc.preFlightChecks.find((c) => c.id === 'bin-sha256')?.status,
          'fail',
          'v1.5.1-rc1 prerelease_blocked must fail bin-sha256 pre-flight check'
        );
        assert.ok(
          stRc.dashboardTelemetry.anomalies.some((a) => a.id === 'core-compatibility-blocked'),
          'v1.5.1-rc1 prerelease_blocked must emit core-compatibility-blocked anomaly'
        );
      } finally {
        compatEngine.dispose();
      }

      results.push({
        suite: 'V150-7 Core Compatibility Range (>=1.5.0 <1.6.0) & Pre-Flight / Anomaly Escalation',
        detail:
          'Verified v1.5.x compatibility, v1.6.0/v2.0.0/v1.5.1-rc1 blocking as unsupported_newer_core / prerelease_blocked, pre-flight + anomaly escalation, and companion core_upgrade telemetry.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 8: Live TheFlyingHotDog/ml-poolops GitHub Release Checker & SHA256SUMS
    // -------------------------------------------------------------------------
    {
      assert.equal(readPoolOpsPackageVersion(), '1.5.3');

      // URL allowlist & SSRF hardening
      assert.equal(
        sanitizeAllowedGitHubReleaseUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.5.4',
          'TheFlyingHotDog/ml-poolops'
        ),
        'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.5.4'
      );
      assert.equal(
        sanitizeAllowedGitHubReleaseUrl(
          'https://evil.example.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.5.4',
          'TheFlyingHotDog/ml-poolops'
        ),
        APP_GITHUB_RELEASES_URL
      );
      assert.equal(
        sanitizeAllowedGitHubReleaseUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/../evil',
          'TheFlyingHotDog/ml-poolops'
        ),
        APP_GITHUB_RELEASES_URL
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        true
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        true
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'https://attacker.example.com/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        false
      );
      assert.equal(
        isAllowedGitHubAssetDownloadUrl(
          'http://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/SHA256SUMS.txt',
          'TheFlyingHotDog/ml-poolops'
        ),
        false
      );

      const assetsSel = selectPoolOpsReleaseAssets([
        { name: 'ML-PoolOps-Setup-1.5.4-x64.exe', browser_download_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/ML-PoolOps-Setup-1.5.4-x64.exe' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/SHA256SUMS.txt' },
      ]);
      assert.equal(assetsSel.installerAsset?.name, 'ML-PoolOps-Setup-1.5.4-x64.exe');
      assert.equal(assetsSel.checksumAsset?.name, 'SHA256SUMS.txt');
      assert.equal(
        buildPowerShellGetFileHashCommand('ML-PoolOps-Setup-1.5.4-x64.exe'),
        'Get-FileHash .\\ML-PoolOps-Setup-1.5.4-x64.exe -Algorithm SHA256'
      );
      assert.equal(buildPowerShellGetFileHashCommand('bad;calc.exe'), null);

      // Mocked live GitHub release + 302 redirect to objects.githubusercontent.com SHA256SUMS.txt
      const MOCK_APP_SHA256 = 'a'.repeat(64);
      const mockFetchCalls: string[] = [];
      let redirectToAttacker = false;
      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        mockFetchCalls.push(url);
        if (url === 'https://api.github.com/repos/TheFlyingHotDog/ml-poolops/releases/latest') {
          return new Response(
            JSON.stringify({
              tag_name: 'v1.5.4',
              name: 'ML-PoolOps v1.5.4',
              body: 'Adds support for Mintlayer Core v1.6.x and improved compatibility checks.',
              html_url: 'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.5.4',
              published_at: '2026-12-12T00:00:00Z',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: 'ML-PoolOps-Setup-1.5.4-x64.exe',
                  browser_download_url:
                    'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/ML-PoolOps-Setup-1.5.4-x64.exe',
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url:
                    'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/SHA256SUMS.txt',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://github.com/TheFlyingHotDog/ml-poolops/releases/download/v1.5.4/SHA256SUMS.txt') {
          return new Response(null, {
            status: 302,
            headers: {
              Location: redirectToAttacker
                ? 'https://attacker.example.com/SHA256SUMS.txt'
                : 'https://objects.githubusercontent.com/ml-poolops/v1.5.4/SHA256SUMS.txt',
            },
          });
        }
        if (url === 'https://objects.githubusercontent.com/ml-poolops/v1.5.4/SHA256SUMS.txt') {
          return new Response(`${MOCK_APP_SHA256}  ML-PoolOps-Setup-1.5.4-x64.exe\n`, {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return new Response('Not Found', { status: 404 });
      };

      process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'orch-app-rel-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'orch-app-rel-root', 'user-data');
      const origFetchS8 = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        throw new TypeError(`Offline guard in verify-core-v150-compat Suite 8 blocked external fetch: ${rawUrl}`);
      }) as typeof fetch;
      let appRelEngine: OrchestratorEngine | null = null;
      try {
        appRelEngine = new OrchestratorEngine();
        await appRelEngine.fullStackUpdateEngine.checkAppGitHubReleases(true, {
          fetchImpl: mockFetch,
        });
        const appSt = appRelEngine.fullStackUpdateEngine.getState();
        assert.equal(appSt.appSelfUpdate.currentAppVersion, 'v1.5.3');
        assert.equal(appSt.appSelfUpdate.latestAppVersion, 'v1.5.4');
        assert.equal(appSt.appSelfUpdate.updateAvailable, true);
        assert.equal(appSt.appSelfUpdate.status, 'update_available');
        assert.equal(appSt.appSelfUpdate.releaseApiSource, 'github_live');
        assert.equal(appSt.appSelfUpdate.deliveryMode, 'manual_github_verified');
        assert.equal(appSt.appSelfUpdate.signatureVerified, false);
        assert.equal(appSt.appSelfUpdate.sha256Verified, false);
        assert.equal(appSt.appSelfUpdate.installerAssetName, 'ML-PoolOps-Setup-1.5.4-x64.exe');
        assert.equal(appSt.appSelfUpdate.checksumAssetName, 'SHA256SUMS.txt');
        assert.equal(appSt.appSelfUpdate.expectedInstallerSha256, MOCK_APP_SHA256);
        assert.equal(appSt.appSelfUpdate.packageSha256, MOCK_APP_SHA256);
        assert.equal(
          appSt.appSelfUpdate.verifyHashCommand,
          'Get-FileHash .\\ML-PoolOps-Setup-1.5.4-x64.exe -Algorithm SHA256'
        );
        assert.equal(
          appSt.appSelfUpdate.releasePageUrl,
          'https://github.com/TheFlyingHotDog/ml-poolops/releases/tag/v1.5.4'
        );
        assert.equal(appSt.hudBadgeState, 'app_update_available');
        assert.ok(
          !mockFetchCalls.some((u) => u.endsWith('.exe')),
          'App release checker must NEVER download unsigned .exe binaries'
        );

        // Verify unapproved redirect target on SHA256SUMS.txt is blocked
        redirectToAttacker = true;
        await appRelEngine.fullStackUpdateEngine.checkAppGitHubReleases(true, {
          fetchImpl: mockFetch,
        });
        assert.equal(
          appRelEngine.fullStackUpdateEngine.getState().appSelfUpdate.expectedInstallerSha256,
          null,
          'Redirect to non-allowlisted host for SHA256SUMS.txt must be blocked'
        );
      } finally {
        appRelEngine?.dispose();
        globalThis.fetch = origFetchS8;
      }

      // Verify ZERO references to placeholder releases.mintlayer-poolops.org anywhere in src/, server.ts, or electron/
      const checkedFiles = [
        ...walkSourceFiles(path.join(repoRoot, 'src')),
        ...walkSourceFiles(path.join(repoRoot, 'electron')),
        path.join(repoRoot, 'server.ts'),
      ];
      for (const file of checkedFiles) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(
          /releases\.mintlayer-poolops\.org/i.test(text),
          false,
          `Placeholder releases.mintlayer-poolops.org must not exist in ${file}`
        );
      }

      results.push({
        suite: 'V150-8 Live TheFlyingHotDog/ml-poolops GitHub Checker, SHA256SUMS & Zero Placeholder URLs',
        detail:
          'Verified v1.5.3 package version, allowlisted GitHub release + SHA256SUMS redirect fetch, Get-FileHash command, signatureVerified=false, hostile-redirect block, and zero releases.mintlayer-poolops.org references.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 9: Mainnet Zero Fabricated SHA-256 / Authenticode & Live Drill Guards
    // -------------------------------------------------------------------------
    {
      const mainnetRoot = path.join(tempRoot, 'orch-mainnet-honest');
      process.env.ML_POOLOPS_DATA_ROOT = mainnetRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(mainnetRoot, 'user-data');
      const liveEngine = new OrchestratorEngine();
      try {
        const mainAddr = generateDeterministicMintlayerAddress('mtc', 'v145-honest-main');
        const coldAddr = generateDeterministicMintlayerAddress('mtc', 'v145-honest-cold');
        assert.equal(liveEngine.updateWalletAddresses(mainAddr, coldAddr).ok, true);
        const pkg = liveEngine.vaultCrypto.revealBackupPayloadForUser();
        liveEngine.markBackupExported();
        const [idxA, idxB] = liveEngine.getState().vault.spotCheckIndices;
        assert.equal(
          liveEngine.verifyBackupSpotCheck(
            pkg.words[idxA - 1],
            pkg.words[idxB - 1],
            pkg.checksumSha256.slice(0, 6)
          ).verified,
          true
        );
        assert.equal(liveEngine.setMode('mainnet').ok, true);

        const st = liveEngine.getState();
        assert.equal(
          st.fullStackUpdater.appSelfUpdate.signatureVerified,
          false,
          'Mainnet unsigned build must never claim signatureVerified=true'
        );
        assert.equal(
          st.fullStackUpdater.appSelfUpdate.sha256Verified,
          false,
          'Mainnet appSelfUpdate must never fabricate sha256Verified=true'
        );
        assert.equal(
          st.fullStackUpdater.appSelfUpdate.packageSha256,
          null,
          'Mainnet appSelfUpdate must not fabricate a synthetic packageSha256'
        );
        assert.equal(
          /Authenticode OK/i.test(st.fullStackUpdater.appSelfUpdate.statusMessage),
          false,
          'Mainnet appSelfUpdate statusMessage must never claim Authenticode OK'
        );
        assert.equal(
          st.fullStackUpdater.coreBinaryUpdate.installedVersionVerifiedFromDisk,
          false,
          'Mainnet with empty bin dir must report installedVersionVerifiedFromDisk=false'
        );
        assert.equal(
          st.fullStackUpdater.coreBinaryUpdate.sha256Verified,
          false,
          'Mainnet without disk SHA-256 verification must report coreBinaryUpdate.sha256Verified=false'
        );
        assert.equal(
          st.fullStackUpdater.coreBinaryUpdate.stagedArchiveSha256,
          null,
          'Mainnet must not fabricate stagedArchiveSha256'
        );
        assert.equal(
          st.sharedNodeDaemon.binarySha256,
          '',
          'Mainnet sharedNodeDaemon.binarySha256 must never copy a synthetic StartupController hash'
        );

        // Internal live-mode drill guards (even if called directly without server.ts middleware)
        liveEngine.startupController.simulateHashMismatchAbort();
        assert.notEqual(
          liveEngine.startupController.getState().phase,
          'aborted_hash_mismatch',
          'StartupController.simulateHashMismatchAbort must be blocked in Live Mainnet'
        );
        liveEngine.fullStackUpdateEngine.triggerDrill('hard_fork_pause');
        assert.notEqual(
          liveEngine.fullStackUpdateEngine.getState().coreBinaryUpdate.phase,
          'paused_hard_fork',
          'FullStackUpdateEngine.triggerDrill(hard_fork_pause) must be blocked in Live Mainnet'
        );
        liveEngine.fullStackUpdateEngine.triggerDrill('staged_sha_mismatch');
        assert.notEqual(
          liveEngine.fullStackUpdateEngine.getState().coreBinaryUpdate.phase,
          'rejected_sha256_mismatch',
          'FullStackUpdateEngine.triggerDrill(staged_sha_mismatch) must be blocked in Live Mainnet'
        );
        liveEngine.configUpdateEngine.applyPendingCoreUpdate();
        assert.notEqual(
          liveEngine.configUpdateEngine.getState().coreUpdater.status,
          'downloading_verifying',
          'ConfigUpdateEngine.applyPendingCoreUpdate must be blocked in Live Mainnet'
        );
      } finally {
        liveEngine.dispose();
      }

      results.push({
        suite: 'V150-9 Mainnet Zero Fabricated SHA-256 / Authenticode & Internal Drill Guards',
        detail:
          'Confirmed Mainnet never fabricates synthetic SHA-256 hashes or Authenticode OK, and blocks direct drill methods in StartupController, FullStackUpdateEngine, and ConfigUpdateEngine.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 10: PowerShell Range Gate Execution, Offline Boot, swap.lock, UTF-8 Task XML & Honest Copy
    // -------------------------------------------------------------------------
    {
      const artifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        expressVpnDropGuard: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
        minSupportedCoreVersion: 'v1.5.0',
        maxTestedCoreVersionExclusive: 'v1.6.0',
        supportedCoreRangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      });
      const watchdog = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
      const updater = artifacts.find((a) => a.filename === 'ml-poolops-autoupdater.ps1')?.content || '';
      const taskXml = artifacts.find((a) => a.filename === 'ml-poolops-task.xml')?.content || '';

      // Offline local-first watchdog boot check (Resolve-InstalledCoreBinaries before Install-VerifiedMintlayerBinaries)
      const resolveBinFnIdx = watchdog.indexOf('function Resolve-MintlayerBinaries');
      assert.ok(resolveBinFnIdx > 0, 'Resolve-MintlayerBinaries missing from watchdog');
      const resolveBinSlice = watchdog.slice(resolveBinFnIdx, resolveBinFnIdx + 2000);
      const localIdx = resolveBinSlice.indexOf('Resolve-InstalledCoreBinaries');
      const remoteIdx = resolveBinSlice.indexOf('Install-VerifiedMintlayerBinaries');
      assert.ok(
        localIdx > 0 && remoteIdx > localIdx,
        'Watchdog Resolve-MintlayerBinaries must boot local verified binaries BEFORE calling Install-VerifiedMintlayerBinaries'
      );

      // Autoupdater auto-detects version (no hardcoded "v1.5.0"), gates range before download, coordinates swap.lock
      assert.equal(
        /\[string\]\$CurrentVersion\s*=\s*"v1\.5\.0"/i.test(updater),
        false,
        'ml-poolops-autoupdater.ps1 must NOT hardcode [string]$CurrentVersion = "v1.5.0"'
      );
      assert.ok(
        updater.includes('[string]$CurrentVersion = ""') &&
          updater.includes('Resolve-InstalledCoreBinaries'),
        'ml-poolops-autoupdater.ps1 must auto-detect installed Core version'
      );
      const rangeGateIdx = updater.indexOf('Test-CoreVersionSupportedRange $nextVer');
      const downloadIdx = updater.indexOf('Invoke-WebRequest -Uri $zipAsset.browser_download_url');
      assert.ok(
        rangeGateIdx > 0 && downloadIdx > rangeGateIdx,
        'ml-poolops-autoupdater.ps1 must enforce Test-CoreVersionSupportedRange BEFORE downloading'
      );
      assert.ok(
        watchdog.includes('updates\\swap.lock') && updater.includes('updates\\swap.lock'),
        'Both watchdog and autoupdater must coordinate via updates\\swap.lock'
      );
      assert.ok(
        updater.includes('maintenance-window.json') && updater.includes('Test-WithinMaintenanceWindow'),
        'ml-poolops-autoupdater.ps1 must honor maintenance-window.json'
      );
      assert.ok(
        watchdog.includes('Sync-ActiveCoreBinaries') && updater.includes('Sync-ActiveCoreBinaries'),
        'Both scripts must activate bin\\node-daemon.exe + bin\\wallet-rpc-daemon.exe matching installer.nsh firewall rule'
      );

      // ml-poolops-task.xml must be valid UTF-8 XML with LogonTrigger + StartWhenAvailable
      assert.ok(
        taskXml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'),
        'ml-poolops-task.xml must declare UTF-8 encoding (not UTF-16)'
      );
      assert.ok(
        taskXml.includes('<LogonTrigger>') && !taskXml.includes('<BootTrigger>'),
        'ml-poolops-task.xml must use LogonTrigger so %LOCALAPPDATA% resolves reliably'
      );
      assert.ok(
        taskXml.includes('<StartWhenAvailable>true</StartWhenAvailable>'),
        'ml-poolops-task.xml must set <StartWhenAvailable>true</StartWhenAvailable>'
      );

      // Execute Test-CoreVersionSupportedRange & validate task XML directly in PowerShell on Windows
      if (process.platform === 'win32') {
        const psExe = path.win32.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        );
        for (const [label, script] of [
          ['watchdog', watchdog],
          ['autoupdater', updater],
        ] as const) {
          const rangeFnMatch = script.match(/function Test-CoreVersionSupportedRange[\s\S]*?\n\}/);
          assert.ok(rangeFnMatch, `Test-CoreVersionSupportedRange missing in ${label}`);
          const harnessPath = path.join(tempRoot, `test-range-${label}.ps1`);
          fs.writeFileSync(
            harnessPath,
            `${rangeFnMatch[0]}
$cases = @("v1.5.0", "v1.5.1", "v1.5.99", "v1.4.5", "v1.6.0", "v2.0.0", "v1.5.1-rc1", "1.5.1-beta.1")
foreach ($c in $cases) {
  $res = Test-CoreVersionSupportedRange $c
  Write-Output "$c=$res"
}
`,
            'utf8'
          );
          const outLines = execFileSync(
            psExe,
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harnessPath],
            { encoding: 'utf8', timeout: 30_000, windowsHide: true }
          )
            .trim()
            .split(/\r?\n/)
            .map((l) => l.trim());
          assert.deepEqual(
            outLines,
            [
              'v1.5.0=True',
              'v1.5.1=True',
              'v1.5.99=True',
              'v1.4.5=False',
              'v1.6.0=False',
              'v2.0.0=False',
              'v1.5.1-rc1=False',
              '1.5.1-beta.1=False',
            ],
            `PowerShell Test-CoreVersionSupportedRange failed in ${label}`
          );
        }

        const xmlPath = path.join(tempRoot, 'ml-poolops-task.xml');
        fs.writeFileSync(xmlPath, taskXml, 'utf8');
        const xmlCheck = execFileSync(
          psExe,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `[xml]$doc = Get-Content -Raw -Encoding UTF8 -Path '${xmlPath.replace(/'/g, "''")}'; if ($doc.Task.Triggers.LogonTrigger.Enabled -eq 'true' -and $doc.Task.Settings.StartWhenAvailable -eq 'true') { Write-Output 'XML_OK' } else { exit 1 }`,
          ],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true }
        ).trim();
        assert.equal(xmlCheck, 'XML_OK', 'ml-poolops-task.xml failed strict UTF-8 XML parse');
      }

      // Honest UI copy, Electron tray label, package.json & README.md assertions
      const hoverHelpSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'lib', 'hoverHelpData.ts'),
        'utf8'
      );
      assert.equal(
        /hard-fork updates apply immediately/i.test(hoverHelpSrc),
        false,
        'hoverHelpData.ts must NOT claim hard-fork updates apply immediately'
      );
      assert.ok(
        hoverHelpSrc.includes('TheFlyingHotDog/ml-poolops'),
        'hoverHelpData.ts must reference TheFlyingHotDog/ml-poolops releases'
      );

      const readmeSrc = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
      assert.ok(readmeSrc.includes('ML-PoolOps-Setup-1.5.3-x64.exe'), 'README.md must reference v1.5.3 installer');
      assert.ok(
        readmeSrc.includes('Updates & Mintlayer Core Compatibility'),
        'README.md must include Updates & Mintlayer Core Compatibility section'
      );
      assert.ok(readmeSrc.includes('>=1.5.0 <1.6.0'), 'README.md must document tested Core compatibility range');
      assert.ok(
        readmeSrc.includes('https://github.com/TheFlyingHotDog/ml-poolops/releases'),
        'README.md must link to TheFlyingHotDog/ml-poolops/releases'
      );

      const electronMainSrc = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
      assert.equal(
        electronMainSrc.includes('Check & Apply Official Updates Now'),
        false,
        'electron/main.ts tray menu must not say Check & Apply Official Updates Now'
      );
      assert.ok(
        electronMainSrc.includes('Check Official Releases Now'),
        'electron/main.ts tray menu must say Check Official Releases Now'
      );

      const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
        version?: string;
      };
      assert.equal(pkgJson.version, '1.5.3', 'package.json version must be 1.5.3');

      // Verify every data-help="..." and <NoviceTerm termKey="..."> across src/ resolves cleanly
      const helpKeys = new Set(Object.keys(HOVER_HELP_CATALOG));
      const glossaryKeys = new Set(Object.keys(NOVICE_GLOSSARY));
      const uiSrcFiles = [
        path.join(repoRoot, 'src', 'App.tsx'),
        ...walkSourceFiles(path.join(repoRoot, 'src', 'components')),
      ];
      for (const file of uiSrcFiles) {
        const text = fs.readFileSync(file, 'utf8');
        for (const m of text.matchAll(/data-help="([a-z0-9_]+)"/g)) {
          assert.ok(
            helpKeys.has(m[1]),
            `Missing HOVER_HELP_CATALOG key "${m[1]}" referenced in ${path.relative(repoRoot, file)}`
          );
        }
        for (const m of text.matchAll(/<NoviceTerm\b[^>]*\btermKey="([a-z0-9_]+)"/g)) {
          assert.ok(
            glossaryKeys.has(m[1]),
            `Missing NOVICE_GLOSSARY key "${m[1]}" referenced in ${path.relative(repoRoot, file)}`
          );
        }
        assert.equal(
          /HTTP 409/i.test(text),
          false,
          `User-facing UI file ${path.relative(repoRoot, file)} must not expose raw HTTP 409 dev jargon`
        );
      }

      const userGuideCheckSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'UserGuide.tsx'),
        'utf8'
      );
      for (const stale of ['Full-Stack Update Engine', 'Check & Apply Updates Now', 'Re-Detect Local Daemons']) {
        assert.equal(
          userGuideCheckSrc.includes(stale),
          false,
          `UserGuide.tsx must not contain stale pre-1.4.5 label "${stale}"`
        );
      }

      results.push({
        suite: 'V150-10 PowerShell Range Execution, Offline Boot, swap.lock, UTF-8 Task XML & Honest Copy',
        detail:
          'Verified live PowerShell Test-CoreVersionSupportedRange (8 cases), local-first watchdog boot, autoupdater auto-detection & swap.lock, valid UTF-8 LogonTrigger XML, 100% valid data-help/NoviceTerm keys, and honest v1.5.3 UI/README copy.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 11: Final-Audit (#24) Regressions — Banner Precedence, Mainnet Startup Honesty,
    //           Stale Hard-Fork Clear, PS PID/Finally/Flat-Bin Safety & App Version Forwarding
    // -------------------------------------------------------------------------
    {
      // 11a. #24 item #1: App.tsx banner precedence & FullStackUpdateCard.tsx no duplicate Hard-Fork box
      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      const unsupIdx = appSrc.indexOf('const showUnsupportedCoreBanner');
      const hfIdx = appSrc.indexOf('const showHardForkBanner');
      assert.ok(
        unsupIdx > 0 && hfIdx > unsupIdx,
        'App.tsx must evaluate showUnsupportedCoreBanner BEFORE showHardForkBanner'
      );
      assert.ok(
        /const showHardForkBanner\s*=\s*!showUnsupportedCoreBanner\s*&&/.test(appSrc),
        'App.tsx must gate showHardForkBanner with !showUnsupportedCoreBanner'
      );

      const fullCardSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'FullStackUpdateCard.tsx'),
        'utf8'
      );
      assert.ok(
        /\{!isUnsupportedCore\s*&&\s*core\.hardForkPausedAutoSwap/.test(fullCardSrc),
        'FullStackUpdateCard.tsx must gate Hard-Fork notice block with !isUnsupportedCore'
      );

      // 11b. #24 item #5: Fresh Simulation launch never shows red Rejected or green idle pipeline
      assert.ok(
        fullCardSrc.includes("core.phase === 'rejected_sha256_mismatch'") &&
          fullCardSrc.includes("core.phase !== 'idle_up_to_date' || core.lastSwapAt !== null"),
        'FullStackUpdateCard.tsx must gate red Rejected to rejected_sha256_mismatch and idle green pipeline to lastSwapAt !== null'
      );

      // 11c. #24 item #2: Live Mainnet StartupController offline daemons must NOT show Staking
      const startupOfflineRoot = path.join(tempRoot, 'orch-mainnet-startup-offline');
      process.env.ML_POOLOPS_DATA_ROOT = startupOfflineRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(startupOfflineRoot, 'user-data');
      const offlineEngine = new OrchestratorEngine();
      try {
        const mAddr = generateDeterministicMintlayerAddress('mtc', 'v145-offline-main');
        const cAddr = generateDeterministicMintlayerAddress('mtc', 'v145-offline-cold');
        assert.equal(offlineEngine.updateWalletAddresses(mAddr, cAddr).ok, true);
        const pkg = offlineEngine.vaultCrypto.revealBackupPayloadForUser();
        offlineEngine.markBackupExported();
        const [iA, iB] = offlineEngine.getState().vault.spotCheckIndices;
        assert.equal(
          offlineEngine.verifyBackupSpotCheck(
            pkg.words[iA - 1],
            pkg.words[iB - 1],
            pkg.checksumSha256.slice(0, 6)
          ).verified,
          true
        );
        assert.equal(offlineEngine.setMode('mainnet').ok, true);
        const stOff = offlineEngine.getState().startupController;
        assert.equal(
          stOff.nodePhase.running,
          false,
          'Offline Mainnet startupController.nodePhase.running must be false'
        );
        assert.equal(
          stOff.walletPhase.running,
          false,
          'Offline Mainnet startupController.walletPhase.running must be false'
        );
        assert.equal(
          stOff.stakingPhase.verifiedActive,
          false,
          'Offline Mainnet startupController.stakingPhase.verifiedActive must be false'
        );
        assert.notEqual(
          stOff.stakingPhase.stakingStatusResult,
          'Staking',
          'Offline Mainnet startupController must not report stakingStatusResult === "Staking"'
        );
      } finally {
        offlineEngine.dispose();
      }
      const startupCardSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'StartupControllerCard.tsx'),
        'utf8'
      );
      assert.ok(
        startupCardSrc.includes('Daemons Offline'),
        'StartupControllerCard.tsx must render truthful Daemons Offline status on Mainnet'
      );

      // 11d. #24 item #3: Stale hardForkPausedAutoSwap & hardForkInstructions clear when returning to up_to_date / routine_available
      const clearRoot = path.join(tempRoot, 'orch-hf-clear');
      process.env.ML_POOLOPS_DATA_ROOT = clearRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(clearRoot, 'user-data');
      const clearEngine = new OrchestratorEngine();
      try {
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.6.0',
          name: 'Mintlayer Core v1.6.0',
          body: 'Breaking minor release',
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.6.0',
          assets: [{ name: 'Mintlayer_Node_win_1.6.0.zip' }],
        });
        assert.equal(clearEngine.getState().fullStackUpdater.coreBinaryUpdate.hardForkPausedAutoSwap, true);
        assert.ok(clearEngine.getState().fullStackUpdater.coreBinaryUpdate.hardForkInstructions.length > 0);

        // Return to up_to_date (v1.5.1 default baseline) with real GitHub boilerplate body + matching digest
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.1',
          name: 'Release v1.5.1',
          body: REAL_V151_BOILERPLATE_RELEASE_BODY,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.1',
          assets: [
            {
              name: REAL_V151_ZIP_NAME,
              digest: `sha256:${REAL_V151_SHA256}`,
            },
          ],
        });
        const clearedUpToDate = clearEngine.getState().fullStackUpdater;
        assert.equal(clearedUpToDate.coreBinaryUpdate.phase, 'idle_up_to_date');
        assert.equal(clearedUpToDate.coreBinaryUpdate.hardForkPausedAutoSwap, false);
        assert.equal(clearedUpToDate.coreBinaryUpdate.hardForkInstructions.length, 0);
        assert.equal(clearedUpToDate.hudBadgeState, 'up_to_date');
        assert.equal(
          clearEngine.getState().configSync.coreUpdater.expectedSha256FromRelease,
          REAL_V151_SHA256
        );

        // Fail-closed check when release body SHA-256 disagrees with assets[].digest
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.1',
          name: 'Release v1.5.1',
          body: REAL_V151_BOILERPLATE_RELEASE_BODY,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.1',
          assets: [
            {
              name: REAL_V151_ZIP_NAME,
              digest: `sha256:${'e'.repeat(64)}`,
            },
          ],
        });
        assert.equal(
          clearEngine.getState().configSync.coreUpdater.expectedSha256FromRelease,
          null,
          'Body vs assets[].digest SHA-256 mismatch must fail closed to null'
        );
        assert.equal(clearEngine.getState().configSync.coreUpdater.sha256Verified, false);

        // Trigger v1.6.0 again, then return to routine_available (v1.5.2) with digest-only fallback
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.6.0',
          name: 'Mintlayer Core v1.6.0',
          body: 'Breaking minor release',
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.6.0',
          assets: [{ name: 'Mintlayer_Node_win_1.6.0.zip' }],
        });
        assert.equal(clearEngine.getState().fullStackUpdater.coreBinaryUpdate.hardForkPausedAutoSwap, true);
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.2',
          name: 'Mintlayer Core v1.5.2',
          body: 'Release version 1.5.2\n\nPlease download the appropriate package for your system.\n',
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.2',
          assets: [{ name: 'Mintlayer_Node_win_1.5.2.zip', digest: `sha256:${'a'.repeat(64)}` }],
        });
        const clearedRoutine = clearEngine.getState().fullStackUpdater;
        assert.equal(clearEngine.getState().configSync.coreUpdater.status, 'routine_available');
        assert.equal(
          clearEngine.getState().configSync.coreUpdater.expectedSha256FromRelease,
          'a'.repeat(64),
          'assets[].digest must act as SHA-256 fallback when release body lacks File Hashes'
        );
        assert.equal(clearedRoutine.coreBinaryUpdate.phase, 'idle_up_to_date');
        assert.equal(clearedRoutine.coreBinaryUpdate.hardForkPausedAutoSwap, false);
        assert.equal(clearedRoutine.coreBinaryUpdate.hardForkInstructions.length, 0);

        // Verify v1.5.0 installed -> v1.5.1 available resolves as routine_available with non-boilerplate summary
        clearEngine.configUpdateEngine.setDetectedDaemonVersions('v1.5.0', 'v1.5.0');
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.1',
          name: 'Release v1.5.1',
          body: REAL_V151_BOILERPLATE_RELEASE_BODY,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.1',
          assets: [{ name: REAL_V151_ZIP_NAME, digest: `sha256:${REAL_V151_SHA256}` }],
        });
        assert.equal(clearEngine.getState().configSync.coreUpdater.status, 'routine_available');
        assert.equal(
          /Please download|Release version/i.test(
            clearEngine.getState().configSync.coreUpdater.releaseSummary
          ),
          false,
          'releaseSummary for v1.5.1 must filter GitHub boilerplate'
        );
      } finally {
        clearEngine.dispose();
      }

      // 11e. #24 item #4: PowerShell autoupdater PID CommandLine verify, finally respawn, and flat-bin backup
      const psArtifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        expressVpnDropGuard: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
      });
      const psUpdater =
        psArtifacts.find((a) => a.filename === 'ml-poolops-autoupdater.ps1')?.content || '';
      assert.ok(
        psUpdater.includes('$wdPid -gt 0 -and $wdPid -ne $PID') &&
          psUpdater.includes("'^(powershell|pwsh)$'") &&
          psUpdater.includes('Win32_Process') &&
          psUpdater.includes("'*ml-poolops-watchdog.ps1*'"),
        'autoupdater must verify watchdog PID != $PID, grouped ^(powershell|pwsh)$, and Win32_Process CommandLine'
      );
      const finallyIdx = psUpdater.indexOf('} finally {');
      assert.ok(finallyIdx > 0, 'autoupdater swap try/finally block missing');
      const finallyBlock = psUpdater.slice(finallyIdx);
      const unlockIdx = finallyBlock.indexOf('Remove-Item -Force $SwapLockPath');
      const respawnIdx = finallyBlock.indexOf('if ($hadResidentWatchdog');
      assert.ok(
        unlockIdx > 0 && respawnIdx > unlockIdx,
        'autoupdater must respawn killed resident watchdog inside finally AFTER removing $SwapLockPath'
      );
      const flatBackupIdx = psUpdater.indexOf("$prevBinDir.TrimEnd('\\') -ieq $BinRoot.TrimEnd('\\')");
      const syncActiveIdx = psUpdater.indexOf('Sync-ActiveCoreBinaries -Version $nextVer');
      assert.ok(
        flatBackupIdx > 0 && syncActiveIdx > flatBackupIdx,
        'autoupdater must back up flat bin\\*.exe into bin\\$activeCurrentVer\\ BEFORE Sync-ActiveCoreBinaries'
      );

      // 11f. #24 item #6: ML_POOLOPS_APP_VERSION forwarding & PcVpnProtection.tsx logon trigger wording
      const prevAppVerEnv = process.env.ML_POOLOPS_APP_VERSION;
      try {
        process.env.ML_POOLOPS_APP_VERSION = '1.9.9';
        assert.equal(
          readPoolOpsPackageVersion(),
          '1.9.9',
          'readPoolOpsPackageVersion must honor sanitized ML_POOLOPS_APP_VERSION env override'
        );
      } finally {
        if (prevAppVerEnv === undefined) delete process.env.ML_POOLOPS_APP_VERSION;
        else process.env.ML_POOLOPS_APP_VERSION = prevAppVerEnv;
      }
      const mainTsSrc = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
      assert.ok(
        mainTsSrc.includes('ML_POOLOPS_APP_VERSION: app.getVersion()'),
        'electron/main.ts must forward ML_POOLOPS_APP_VERSION: app.getVersion() into embedded server env'
      );
      const pcVpnSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'PcVpnProtection.tsx'),
        'utf8'
      );
      assert.equal(
        /Task Scheduler boot trigger/i.test(pcVpnSrc),
        false,
        'PcVpnProtection.tsx must not say Task Scheduler boot trigger (uses LogonTrigger)'
      );
      assert.ok(
        /logon trigger/i.test(pcVpnSrc) && /sign-in/i.test(pcVpnSrc),
        'PcVpnProtection.tsx must describe Windows 11 sign-in / logon trigger accurately'
      );

      results.push({
        suite: 'V150-11 Final-Audit (#24) Regressions (Banner Precedence, Offline Mainnet Honesty, HF Clear, PS Safety & App Version)',
        detail:
          'Verified banner precedence, Mainnet offline StartupController honesty, stale hard-fork flag clearing, PS PID/finally/flat-bin backup safety, neutral Simulation SHA-256 idle state, and ML_POOLOPS_APP_VERSION forwarding.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Mintlayer Core v1.5.x (v1.5.1) Compat Suite: ALL PASSED');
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
    if (prevNodeRpc === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpc;
    if (prevWalletRpc === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpc;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runCoreV150CompatAudit().catch((err) => {
  console.error('\n[FAIL] Core v1.5.0 compatibility audit suite failed:', err);
  process.exit(1);
});
