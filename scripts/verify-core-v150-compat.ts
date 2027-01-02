import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeBech32m, generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import {
  classifyReleaseNotes,
  ConfigUpdateEngine,
  resolveSafeManagedBinaryCandidates,
} from '../src/server/configUpdateEngine.ts';
import {
  extractCoreV153SubmissionUnknownTxId,
  HotWalletRpcService,
  isAmbiguousMintlayerRpcResult,
  isUpstreamNodeRpcAmbiguousError,
} from '../src/server/hotWalletRpcService.ts';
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
  isCoreV152OrNewer,
  isCoreV153OrNewer,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  MAX_AUDITED_CORE_VERSION,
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
import type { OrchestratorState, StakingPool } from '../src/shared/types.ts';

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

const REAL_V152_SHA256 = '4edd5b56d63f1cb54fe50085d3411d8d6859ffefa2036fdcf51013d5808fd35c';
const REAL_V152_ZIP_NAME = 'Mintlayer_Node_win_1.5.2.zip';
const REAL_V152_BOILERPLATE_RELEASE_BODY = `Release version 1.5.2

Please download the appropriate package for your system.

Docker Images
Find docker images in the docker hub:
https://hub.docker.com/u/mintlayer

File Hashes (SHA256):
\`\`\`
${REAL_V152_SHA256}  ${REAL_V152_ZIP_NAME}
126b951b4dff50f3336b58cbc95615ce023fc1bef72eb2034e10f90abaada5e4  Mintlayer_Node_win_1.5.2_Setup.exe
\`\`\`
`;

const REAL_V153_SHA256 = '64d4b02251d7b658cd8eba3298fad450ba581e5f83d03c64cac088d32005679d';
const REAL_V153_ZIP_NAME = 'Mintlayer_Node_win_1.5.3.zip';
const REAL_V153_BOILERPLATE_RELEASE_BODY = `Release version 1.5.3

Please download the appropriate package for your system.

Docker Images
Find docker images in the docker hub:
https://hub.docker.com/u/mintlayer

File Hashes (SHA256):
\`\`\`
${REAL_V153_SHA256}  ${REAL_V153_ZIP_NAME}
bdad7237cf5f5698218c756d78ae6864915ba2a1412920b5a5efb18afa87defc  Mintlayer_Node_win_1.5.3_Setup.exe
\`\`\`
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
      const mainnetIdx = argsV150.indexOf('mainnet');
      const datadirIdx = argsV150.indexOf('--datadir');
      const createDirIdx = argsV150.indexOf('--create-datadir-if-missing');
      const ibdFlagIdx = argsV150.indexOf('--enable-db-reckless-mode-in-ibd');
      assert.ok(
        datadirIdx >= 0 && datadirIdx < mainnetIdx,
        'Top-level --datadir must appear BEFORE mainnet subcommand (Core v1.5.x clap layout)'
      );
      assert.ok(
        createDirIdx >= 0 &&
          createDirIdx < mainnetIdx &&
          argsV150[createDirIdx + 1] === 'true',
        'Top-level --create-datadir-if-missing true must appear BEFORE mainnet on v1.5.0+'
      );
      assert.ok(
        ibdFlagIdx > mainnetIdx && argsV150[ibdFlagIdx + 1] === 'false',
        'v1.5.0+ node-daemon args must pass --enable-db-reckless-mode-in-ibd false after mainnet'
      );
      assert.equal(
        argsV150.some((a) => a.startsWith('--p2p-enable-mdns')),
        false,
        'node-daemon v1.5.x must NOT pass removed --p2p-enable-mdns flag'
      );

      const argsV145 = buildNodeDaemonLaunchArgs({
        dataDir: 'C:\\Users\\test\\AppData\\Local\\ML-PoolOps\\mainnet-ssd',
        nodeBind: '127.0.0.1:3030',
        nodeVersion: 'v1.4.5',
      });
      assert.equal(validateNodeDaemonCliArgs(argsV145).ok, true);
      assert.ok(
        argsV145.indexOf('--datadir') >= 0 &&
          argsV145.indexOf('--datadir') < argsV145.indexOf('mainnet'),
        'v1.4.x node-daemon args must also place --datadir before mainnet'
      );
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
    // SUITE 2: IBD-Safe Shutdown & Windows PowerShell AST Check
    // -------------------------------------------------------------------------
    {
      const artifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
      });
      const watchdog = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
      assert.ok(watchdog.length > 1000);

      assert.ok(
        watchdog.includes('Test-NodeIsInInitialBlockDownload'),
        'watchdog must probe node IBD status before shutdown'
      );
      assert.ok(
        watchdog.includes('REFUSING Stop-Process -Force') &&
          watchdog.includes('$failClosedIbd = ($inIbd -ne $false)') &&
          watchdog.includes('$nodeWaitSec = if ($failClosedIbd) { 180 } else { 30 }'),
        'watchdog must fail closed on unknown/active IBD, extend wait to 180s, and refuse Stop-Process -Force on node-daemon during IBD'
      );
      assert.ok(
        watchdog.includes('Resolve-ExpectedSha256FromText') &&
          watchdog.includes('$release.body') &&
          watchdog.includes('Resolve-GitHubAssetSha256Digest') &&
          watchdog.includes('$zipAsset.digest'),
        'watchdog must parse SHA-256 digests from GitHub release body and cross-check/fallback to assets[].digest'
      );
      assert.ok(
        watchdog.includes('Invoke-MintlayerJsonRpc') && watchdog.includes('$statusCode -eq 429'),
        'watchdog must implement HTTP 429 retry/backoff for local RPC calls'
      );
      assert.equal(
        /node-gui\.exe/i.test(watchdog),
        false,
        'watchdog must NEVER require or check for removed node-gui.exe'
      );

      assert.ok(
        watchdog.includes('Test-NodeDaemonSupportsSafeIbdFlag') &&
          watchdog.includes('"--enable-db-reckless-mode-in-ibd", "false"'),
        'watchdog must probe v1.5.0 support before passing --enable-db-reckless-mode-in-ibd false'
      );
      assert.ok(
        watchdog.includes('Assert-MatchedCoreDaemonVersions'),
        'watchdog must verify node-daemon and wallet-rpc-daemon do not straddle <1.5.0 / >=1.5.0'
      );

      // On Windows, verify generated PowerShell watchdog parses with 0 AST syntax errors
      // AND run Resolve-ExpectedSha256FromText directly against the real v1.5.0/v1.5.1 GitHub release bodies!
      if (process.platform === 'win32') {
        const psExe = path.win32.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        );
        const watchdogPath = path.join(tempRoot, 'ml-poolops-watchdog.ps1');
        const bodyPath = path.join(tempRoot, 'v150-release-body.txt');
        fs.writeFileSync(watchdogPath, watchdog, 'utf8');
        fs.writeFileSync(bodyPath, REAL_V150_RELEASE_BODY, 'utf8');

        const parseOut = execFileSync(
          psExe,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$tokens=$null; $errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${watchdogPath.replace(/'/g, "''")}', [ref]$tokens, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'PS_AST_OK' }`,
          ],
          { encoding: 'utf8', timeout: 30_000, windowsHide: true }
        ).trim();
        assert.equal(parseOut, 'PS_AST_OK', `PowerShell AST parse failed for ${watchdogPath}`);

        const fnMatch = watchdog.match(/function Resolve-ExpectedSha256FromText[\s\S]*?\n\}/);
        assert.ok(fnMatch, 'Resolve-ExpectedSha256FromText function missing from watchdog');
        const digestFnMatch = watchdog.match(/function Resolve-GitHubAssetSha256Digest[\s\S]*?\n\}/);
        assert.ok(digestFnMatch, 'Resolve-GitHubAssetSha256Digest function missing from watchdog');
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

      results.push({
        suite: 'V150-2 IBD-Safe Shutdown & PowerShell AST Verification',
        detail:
          'Verified 0 PowerShell AST errors, 180s IBD wait with no Stop-Process -Force during IBD, and live PS SHA-256 extraction.',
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
      assert.equal(formatOfficialWindowsZipAssetName('v1.5.2'), REAL_V152_ZIP_NAME);
      assert.equal(formatOfficialWindowsZipAssetName('v1.5.3'), REAL_V153_ZIP_NAME);
      assert.equal(formatOfficialWindowsZipAssetName(''), REAL_V153_ZIP_NAME);
      assert.equal(
        parseExpectedSha256FromReleaseText(REAL_V153_BOILERPLATE_RELEASE_BODY, REAL_V153_ZIP_NAME),
        REAL_V153_SHA256
      );
      assert.deepEqual(
        resolveExpectedAssetSha256({
          releaseBody: REAL_V153_BOILERPLATE_RELEASE_BODY,
          assetName: REAL_V153_ZIP_NAME,
          assetDigest: `sha256:${REAL_V153_SHA256}`,
        }),
        { sha256: REAL_V153_SHA256, mismatch: false, source: 'body_and_digest' }
      );
      assert.equal(
        parseExpectedSha256FromReleaseText(REAL_V152_BOILERPLATE_RELEASE_BODY, REAL_V152_ZIP_NAME),
        REAL_V152_SHA256
      );
      assert.deepEqual(
        resolveExpectedAssetSha256({
          releaseBody: REAL_V152_BOILERPLATE_RELEASE_BODY,
          assetName: REAL_V152_ZIP_NAME,
          assetDigest: `sha256:${REAL_V152_SHA256}`,
        }),
        { sha256: REAL_V152_SHA256, mismatch: false, source: 'body_and_digest' }
      );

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
      assert.equal(warnReadiness.targetVersion, 'v1.5.3');
      assert.equal(warnReadiness.recommendedVersion, 'v1.5.3');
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
      assert.equal(okReadiness.recommendedVersion, 'v1.5.3');
      assert.equal(okReadiness.severity, 'ok');

      const okReadinessV151 = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.5.1',
        currentBlockHeight: 742_000,
      });
      assert.equal(okReadinessV151.upgradeRequired, false);
      assert.equal(okReadinessV151.isCoreV150OrNewer, true);
      assert.equal(okReadinessV151.targetVersion, 'v1.5.1');
      assert.equal(okReadinessV151.recommendedVersion, 'v1.5.3');
      assert.equal(okReadinessV151.severity, 'ok');

      const okReadinessV152 = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.5.2',
        currentBlockHeight: 742_000,
      });
      assert.equal(okReadinessV152.upgradeRequired, false);
      assert.equal(okReadinessV152.isCoreV150OrNewer, true);
      assert.equal(okReadinessV152.targetVersion, 'v1.5.2');
      assert.equal(okReadinessV152.recommendedVersion, 'v1.5.3');
      assert.equal(okReadinessV152.severity, 'ok');
      assert.equal(okReadinessV152.headline.includes('available'), true);

      const okReadinessV153 = evaluateMainnetV150UpgradeReadiness({
        installedVersion: 'v1.5.3',
        currentBlockHeight: 742_000,
      });
      assert.equal(okReadinessV153.upgradeRequired, false);
      assert.equal(okReadinessV153.isCoreV150OrNewer, true);
      assert.equal(okReadinessV153.targetVersion, 'v1.5.3');
      assert.equal(okReadinessV153.recommendedVersion, 'v1.5.3');
      assert.equal(okReadinessV153.severity, 'ok');
      assert.equal(okReadinessV153.headline.includes('available'), false);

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
        const compatCheck = stSkew.preFlightChecks.find((c) => c.id === 'core-compat');
        assert.equal(compatCheck?.status, 'fail', 'Cross-v1.5.0 daemon skew must fail core-compat pre-flight');
        assert.ok(
          stSkew.dashboardTelemetry.anomalies.some(
            (a) => a.id === 'daemon-version-skew' && a.severity === 'critical'
          ),
          'Cross-v1.5.0 daemon skew must emit critical dashboard anomaly'
        );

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
          assert.equal(healthSkew.telemetry.core_upgrade.target_version, 'v1.5.3');
          assert.equal(healthSkew.telemetry.core_upgrade.recommended_version, 'v1.5.3');
          assert.ok(healthSkew.telemetry.core_upgrade.status.length > 0);
          assert.ok(healthSkew.telemetry.core_upgrade.detail.length > 0);
          assert.ok(healthSkew.telemetry.core_upgrade.warning.length > 0);
          assert.equal(healthSkew.telemetry.core_upgrade.daemon_version_skew, true);
          assert.equal(healthSkew.telemetry.core_upgrade.daemon_version_skew_critical, true);
          assert.equal(healthSkew.telemetry.core_upgrade.upgrade_required, true);

          // Backwards-compat interop check for installed v1.5.0 (shipped AIO contract)
          engine.configUpdateEngine.setDetectedDaemonVersions('v1.5.0', 'v1.5.0');
          const health150 = companion.buildHealthPayload() as HealthShape;
          assert.equal(health150.telemetry.core_upgrade.installed_version, 'v1.5.0');
          assert.equal(health150.telemetry.core_upgrade.target_version, 'v1.5.0');
          assert.equal(health150.telemetry.core_upgrade.recommended_version, 'v1.5.3');
          assert.equal(
            health150.telemetry.core_upgrade.status,
            'CORE v1.5.0 COMPATIBLE (v1.5.3 AVAILABLE)'
          );
          assert.equal(health150.telemetry.core_upgrade.upgrade_required, false);
          assert.ok(health150.telemetry.core_upgrade.detail.length > 0);
          assert.notEqual(
            health150.telemetry.core_upgrade.detail,
            health150.telemetry.core_upgrade.headline
          );
          assert.equal(health150.telemetry.core_upgrade.warning, '');

          // Check installed v1.5.1 compatible contract (v1.5.3 available)
          engine.configUpdateEngine.setDetectedDaemonVersions('v1.5.1', 'v1.5.1');
          const health151 = companion.buildHealthPayload() as HealthShape;
          assert.equal(health151.telemetry.core_upgrade.installed_version, 'v1.5.1');
          assert.equal(health151.telemetry.core_upgrade.target_version, 'v1.5.1');
          assert.equal(health151.telemetry.core_upgrade.recommended_version, 'v1.5.3');
          assert.equal(
            health151.telemetry.core_upgrade.status,
            'CORE v1.5.1 COMPATIBLE (v1.5.3 AVAILABLE)'
          );
          assert.equal(health151.telemetry.core_upgrade.upgrade_required, false);
          assert.ok(health151.telemetry.core_upgrade.detail.length > 0);
          assert.notEqual(
            health151.telemetry.core_upgrade.detail,
            health151.telemetry.core_upgrade.headline
          );
          assert.equal(health151.telemetry.core_upgrade.warning, '');

          // Check installed v1.5.2 compatible contract (v1.5.3 available)
          engine.configUpdateEngine.setDetectedDaemonVersions('v1.5.2', 'v1.5.2');
          const health152 = companion.buildHealthPayload() as HealthShape;
          assert.equal(health152.telemetry.core_upgrade.installed_version, 'v1.5.2');
          assert.equal(health152.telemetry.core_upgrade.target_version, 'v1.5.2');
          assert.equal(health152.telemetry.core_upgrade.recommended_version, 'v1.5.3');
          assert.equal(
            health152.telemetry.core_upgrade.status,
            'CORE v1.5.2 COMPATIBLE (v1.5.3 AVAILABLE)'
          );
          assert.equal(health152.telemetry.core_upgrade.upgrade_required, false);
          assert.ok(health152.telemetry.core_upgrade.detail.length > 0);
          assert.notEqual(
            health152.telemetry.core_upgrade.detail,
            health152.telemetry.core_upgrade.headline
          );
          assert.equal(health152.telemetry.core_upgrade.warning, '');

          // Check installed v1.5.3 ready contract
          engine.configUpdateEngine.setDetectedDaemonVersions('v1.5.3', 'v1.5.3');
          const health153 = companion.buildHealthPayload() as HealthShape;
          assert.equal(health153.telemetry.core_upgrade.installed_version, 'v1.5.3');
          assert.equal(health153.telemetry.core_upgrade.target_version, 'v1.5.3');
          assert.equal(health153.telemetry.core_upgrade.recommended_version, 'v1.5.3');
          assert.equal(health153.telemetry.core_upgrade.status, 'CORE v1.5.3 READY');
          assert.equal(health153.telemetry.core_upgrade.upgrade_required, false);
          assert.ok(health153.telemetry.core_upgrade.detail.length > 0);
          assert.notEqual(
            health153.telemetry.core_upgrade.detail,
            health153.telemetry.core_upgrade.headline
          );
          assert.equal(health153.telemetry.core_upgrade.warning, '');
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
          authEngine.dispose();
          await authEngine.syncLiveMainnetFromWalletRpc(true);
          const initWaitStart = Date.now();
          while (
            !authEngine.daemonManager.getState().walletRunning &&
            Date.now() - initWaitStart < 3_000
          ) {
            await new Promise((r) => setTimeout(r, 20));
          }
          await authEngine.probeLiveDaemonWallet();
          const staleAfterFirst = staleAuthAttempts;
          const goodBeforeSecond = goodAuthAttempts;
          assert.ok(goodAuthAttempts >= 1, 'First probe must succeed with valid cookie');
          await authEngine.probeLiveDaemonWallet();
          assert.ok(goodAuthAttempts > goodBeforeSecond, 'Second probe must hit wallet RPC');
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
      assert.equal(RECOMMENDED_CORE_VERSION, 'v1.5.3');
      assert.equal(isCoreV150OrNewer('v1.5.0'), true);
      assert.equal(isCoreV150OrNewer('v1.4.5'), false);
      assert.equal(isCoreV151OrNewer('v1.5.1'), true);
      assert.equal(isCoreV151OrNewer('v1.5.0'), false);
      assert.equal(isCoreV152OrNewer('v1.5.2'), true);
      assert.equal(isCoreV152OrNewer('v1.5.1'), false);
      assert.equal(isCoreV153OrNewer('v1.5.3'), true);
      assert.equal(isCoreV153OrNewer('v1.5.2'), false);

      // Core v1.5.2 [rpc.http_rate_limit] & [rpc.method_rate_limit] config.toml validation
      const badRateLimitOn151 = validateNodeConfigTomlForVersion(
        '[rpc.method_rate_limit]\nburst = 1024\nrefill_per_second = 512\n',
        'v1.5.1'
      );
      assert.equal(badRateLimitOn151.ok, false);
      assert.ok(badRateLimitOn151.warnings.some((w) => w.includes('method_rate_limit') && w.includes('v1.5.2')));

      const badRateLimitZero = validateNodeConfigTomlForVersion(
        '[rpc.http_rate_limit]\nburst = 0\nrefill_per_second = 128\n',
        'v1.5.2'
      );
      assert.equal(badRateLimitZero.ok, false);
      assert.ok(badRateLimitZero.warnings.some((w) => w.includes('positive integer')));

      const badRateLimitUnknownField = validateNodeConfigTomlForVersion(
        '[rpc.http_rate_limit]\nburst = 512\nrefill_per_second = 128\nextra = 1\n',
        'v1.5.2'
      );
      assert.equal(badRateLimitUnknownField.ok, false);
      assert.ok(badRateLimitUnknownField.warnings.some((w) => w.includes('unknown field')));

      const badRaisedNonLoopback = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "0.0.0.0:3030"\n[rpc.http_rate_limit]\nburst = 513\nrefill_per_second = 128\n',
        'v1.5.2'
      );
      assert.equal(badRaisedNonLoopback.ok, false);
      assert.ok(
        badRaisedNonLoopback.warnings.some((w) =>
          w.includes('Raised rate limits require an authenticated loopback RPC listener')
        )
      );

      const badRaisedNoAuth = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "127.0.0.1:3030"\nno_authentication = true\n[rpc.method_rate_limit]\nburst = 512\nrefill_per_second = 129\n',
        'v1.5.2'
      );
      assert.equal(badRaisedNoAuth.ok, false);
      assert.ok(
        badRaisedNoAuth.warnings.some((w) =>
          w.includes('Raised rate limits require an authenticated loopback RPC listener')
        )
      );

      const okLoweredNonLoopback = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "0.0.0.0:3030"\n[rpc.http_rate_limit]\nburst = 256\nrefill_per_second = 64\n',
        'v1.5.2'
      );
      assert.equal(
        okLoweredNonLoopback.ok,
        true,
        'Core v1.5.2 permits lowered rate limits (<=512 / <=128) on non-loopback binds'
      );

      const okRaisedLoopbackWithBatchAdvisory = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "127.0.0.1:3030"\nlocal_scanner_catch_up = true\n[rpc.method_rate_limit]\nburst = 12\nrefill_per_second = 256\n',
        'v1.5.2'
      );
      assert.equal(okRaisedLoopbackWithBatchAdvisory.ok, true);
      assert.ok(
        okRaisedLoopbackWithBatchAdvisory.advisories.some((a) => a.includes('batch size (16)')),
        'method_rate_limit burst < 16 must emit JSON-RPC batch-size advisory'
      );
      assert.ok(
        okRaisedLoopbackWithBatchAdvisory.advisories.some((a) =>
          a.includes('overrides the local_scanner_catch_up preset')
        ),
        'Explicit method_rate_limit alongside local_scanner_catch_up must emit override advisory'
      );

      const okInlineTableRateLimit = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "[::1]:3030"\nhttp_rate_limit = { burst = 1024, refill_per_second = 256 }\n',
        'v1.5.2'
      );
      assert.equal(okInlineTableRateLimit.ok, true);
      assert.ok(okInlineTableRateLimit.advisories.some((a) => a.includes('authenticated loopback')));

      const okCommentedRateLimitOn151 = validateNodeConfigTomlForVersion(
        '[rpc]\n# [rpc.http_rate_limit]\n# burst = 1024\n',
        'v1.5.1'
      );
      assert.equal(okCommentedRateLimitOn151.ok, true, 'Commented TOML lines must not trigger false warnings');

      // Audit-hardened TOML edge cases: duplicates, mixed forms, top-level dotted, quoted unknown keys,
      // unsupported sub-tables, strict TOML integers, case sensitivity, expanded IPv6 loopback, rpc_enabled=false
      const badDupKeyRaised = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "0.0.0.0:3030"\n[rpc.http_rate_limit]\nburst = 1024\nburst = 256\nrefill_per_second = 128\n',
        'v1.5.2'
      );
      assert.equal(badDupKeyRaised.ok, false);
      assert.ok(badDupKeyRaised.warnings.some((w) => w.includes('duplicate key "burst"')));
      assert.ok(
        badDupKeyRaised.warnings.some((w) =>
          w.includes('Raised rate limits require an authenticated loopback RPC listener')
        ),
        'Duplicate raised key followed by lower key must still flag non-loopback raised budget'
      );

      const badDupTableHeader = validateNodeConfigTomlForVersion(
        '[rpc.http_rate_limit]\nburst = 512\nrefill_per_second = 128\n[rpc.http_rate_limit]\nburst = 512\nrefill_per_second = 128\n',
        'v1.5.2'
      );
      assert.equal(badDupTableHeader.ok, false);
      assert.ok(badDupTableHeader.warnings.some((w) => w.includes('duplicate table header')));

      const badMixedForms = validateNodeConfigTomlForVersion(
        '[rpc]\nhttp_rate_limit = { burst = 512, refill_per_second = 128 }\n[rpc.http_rate_limit]\nburst = 512\nrefill_per_second = 128\n',
        'v1.5.2'
      );
      assert.equal(badMixedForms.ok, false);
      assert.ok(badMixedForms.warnings.some((w) => w.includes('multiple table/inline/dotted forms')));

      const badTopLevelDottedNonLoopback = validateNodeConfigTomlForVersion(
        'rpc.bind_address = "0.0.0.0:3030"\nrpc.http_rate_limit.burst = 1024\nrpc.http_rate_limit.refill_per_second = 128\n',
        'v1.5.2'
      );
      assert.equal(badTopLevelDottedNonLoopback.ok, false);
      assert.ok(
        badTopLevelDottedNonLoopback.warnings.some((w) =>
          w.includes('Raised rate limits require an authenticated loopback RPC listener')
        )
      );

      const badQuotedUnknownAndSubtable = validateNodeConfigTomlForVersion(
        '[rpc.http_rate_limit]\nburst = 512\nrefill_per_second = 128\n"extra" = 1\n[rpc.http_rate_limit.sub]\nfoo = 1\n',
        'v1.5.2'
      );
      assert.equal(badQuotedUnknownAndSubtable.ok, false);
      assert.ok(badQuotedUnknownAndSubtable.warnings.some((w) => w.includes('unknown field "extra"')));
      assert.ok(
        badQuotedUnknownAndSubtable.warnings.some((w) =>
          w.includes('unsupported sub-table [rpc.http_rate_limit.sub]')
        )
      );

      for (const badInt of ['0512', '_512_', '5__12']) {
        const res = validateNodeConfigTomlForVersion(
          `[rpc.http_rate_limit]\nburst = ${badInt}\nrefill_per_second = 128\n`,
          'v1.5.2'
        );
        assert.equal(res.ok, false, `Invalid TOML integer ${badInt} must be rejected`);
      }
      const okSignedUnderscoreInt = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "[0::1]:3030"\n[rpc.http_rate_limit]\nburst = +1_024\nrefill_per_second = +256\n',
        'v1.5.2'
      );
      assert.equal(
        okSignedUnderscoreInt.ok,
        true,
        `Valid TOML +1_024 and expanded IPv6 [0::1]:3030 must pass (warnings: ${okSignedUnderscoreInt.warnings.join('; ')})`
      );

      const okFullIpv6Loopback = validateNodeConfigTomlForVersion(
        '[rpc]\nbind_address = "[0000:0000:0000:0000:0000:0000:0000:0001]:3030"\n[rpc.method_rate_limit]\nburst = 1024\nrefill_per_second = 256\n',
        'v1.5.2'
      );
      assert.equal(okFullIpv6Loopback.ok, true, 'Full expanded IPv6 loopback must be accepted');

      const badUpperCaseHeaderAndBool = validateNodeConfigTomlForVersion(
        '[RPC]\nlocal_scanner_catch_up = TRUE\n',
        'v1.5.2'
      );
      assert.equal(badUpperCaseHeaderAndBool.ok, false);
      assert.ok(badUpperCaseHeaderAndBool.warnings.some((w) => w.includes('invalid casing')));
      assert.equal(
        validateNodeConfigTomlForVersion('[rpc]\nlocal_scanner_catch_up = TRUE\n', 'v1.5.2').ok,
        false,
        'Uppercase TOML boolean TRUE must be rejected'
      );

      const okRpcDisabledNoFalseAuthWarn = validateNodeConfigTomlForVersion(
        '[rpc]\nrpc_enabled = false\nlocal_scanner_catch_up = true\n',
        'v1.5.2'
      );
      assert.equal(okRpcDisabledNoFalseAuthWarn.ok, true);
      assert.equal(
        okRpcDisabledNoFalseAuthWarn.warnings.some((w) => w.includes('authentication is disabled')),
        false,
        'rpc_enabled = false must not misreport authentication as disabled'
      );
      assert.ok(
        okRpcDisabledNoFalseAuthWarn.advisories.some((a) => a.includes('RPC listener is disabled'))
      );

      // Pin SCALE Destination discriminant bytes in generateDeterministicMintlayerAddress (especially mptc [0x02, 0x00])
      const decodeBech32mBytes = (addr: string): Uint8Array => {
        const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
        const sep = addr.lastIndexOf('1');
        const words = addr
          .slice(sep + 1, -6)
          .split('')
          .map((ch) => charset.indexOf(ch));
        const out: number[] = [];
        let acc = 0;
        let bits = 0;
        for (const w of words) {
          acc = (acc << 5) | w;
          bits += 5;
          while (bits >= 8) {
            bits -= 8;
            out.push((acc >> bits) & 0xff);
          }
        }
        return Uint8Array.from(out);
      };
      const mptcBytes = decodeBech32mBytes(generateDeterministicMintlayerAddress('mptc', 'v152-scale-check'));
      assert.equal(mptcBytes.length, 35, 'mptc deterministic address must be 35 bytes');
      assert.equal(mptcBytes[0], 0x02, 'mptc byte[0] must be 0x02 (Destination::PublicKey)');
      assert.equal(mptcBytes[1], 0x00, 'mptc byte[1] must preserve 0x00 (Secp256k1Schnorr key kind)');
      const mstcBytes = decodeBech32mBytes(generateDeterministicMintlayerAddress('mstc', 'v152-scale-check'));
      assert.equal(mstcBytes.length, 33, 'mstc deterministic address must be 33 bytes');
      assert.equal(mstcBytes[0], 0x03, 'mstc byte[0] must be 0x03 (Destination::ScriptHash)');
      const mmtcBytes = decodeBech32mBytes(generateDeterministicMintlayerAddress('mmtc', 'v152-scale-check'));
      assert.equal(mmtcBytes.length, 21, 'mmtc deterministic address must be 21 bytes');
      assert.equal(mmtcBytes[0], 0x04, 'mmtc byte[0] must be 0x04 (Destination::ClassicMultisig)');

      assert.ok(BABBAGE_TESTNET_DATADIR_NOTE.includes('Babbage'));
      assert.ok(
        BABBAGE_TESTNET_DATADIR_NOTE.includes('v1.5.1') &&
          BABBAGE_TESTNET_DATADIR_NOTE.includes('ACF37A3F'),
        'BABBAGE_TESTNET_DATADIR_NOTE must document v1.5.1 Babbage genesis refresh'
      );

      results.push({
        suite: 'V150-6 config.toml [logging] Guard, RFC 3339 Timestamps & Babbage Testnet',
        detail:
          'Verified [logging] <1.5.0 guard, zero direct config.toml writes, strict zero-padded RFC 3339 formatting, and Babbage testnet fresh-datadir note.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 7: Audited Core Compatibility Ceiling (>=1.5.0 <=1.5.3) & Escalation
    // -------------------------------------------------------------------------
    {
      assert.equal(MIN_SUPPORTED_CORE_VERSION, 'v1.5.0');
      assert.equal(MAX_AUDITED_CORE_VERSION, 'v1.5.3');
      assert.equal(MAX_TESTED_CORE_VERSION_EXCLUSIVE, 'v1.5.4');
      assert.ok(SUPPORTED_CORE_RANGE_LABEL.includes('>=1.5.0 <=1.5.3'));

      // Range verdicts: v1.5.0..v1.5.3 compatible; v1.5.4+ blocked with requiresPoolOpsUpdate
      for (const okVer of ['v1.5.0', 'v1.5.1', 'v1.5.2', 'v1.5.3']) {
        const v = evaluateCoreVersionCompatibility(okVer);
        assert.equal(v.status, 'compatible', `${okVer} must be compatible`);
        assert.equal(v.requiresPoolOpsUpdate, false);
        assert.equal(v.maxAuditedVersion, 'v1.5.3');
      }
      assert.equal(evaluateCoreVersionCompatibility('v1.4.5').status, 'upgrade_required_below_min');

      for (const blockedVer of ['v1.5.4', 'v1.5.9', 'v1.6.0', 'v2.0.0']) {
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
          'v1.5.3'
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

      // End-to-end OrchestratorEngine escalation for unaudited v1.5.4, v1.6.0 & v1.5.1-rc1
      process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'orch-compat-root');
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'orch-compat-root', 'user-data');
      const compatEngine = new OrchestratorEngine();
      try {
        // 0. Test unaudited next-patch release v1.5.4 (blocked until a new ML-PoolOps audits it)
        compatEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.4',
          name: 'Mintlayer Core v1.5.4',
          body: `Routine patch release.\n0c47a5d5c1c8b6a8698bb8f9cafb5f35d5fc2b759c6a0c5b322c84f8138ec507  Mintlayer_Node_win_1.5.4.zip`,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.4',
          assets: [{ name: 'Mintlayer_Node_win_1.5.4.zip' }],
        });
        const st154 = compatEngine.getState();
        assert.equal(st154.configSync.coreUpdater.status, 'unsupported_newer_core');
        assert.equal(st154.configSync.coreUpdater.coreCompatibility.requiresPoolOpsUpdate, true);
        assert.equal(
          st154.preFlightChecks.find((c) => c.id === 'core-compat')?.status,
          'fail',
          'Unaudited Core v1.5.4 must fail core-compat pre-flight check'
        );
        assert.ok(
          st154.dashboardTelemetry.anomalies.some((a) => a.id === 'core-compatibility-blocked'),
          'Unaudited Core v1.5.4 must emit core-compatibility-blocked dashboard anomaly'
        );
        const companion154 = new PoolOpsCompanionService(compatEngine, 39993);
        try {
          const health154 = companion154.buildHealthPayload() as {
            telemetry: {
              core_upgrade: {
                supported_core_range?: string;
                compatibility_status?: string;
                requires_poolops_update?: boolean;
              };
            };
          };
          assert.equal(health154.telemetry.core_upgrade.supported_core_range, SUPPORTED_CORE_RANGE_LABEL);
          assert.equal(health154.telemetry.core_upgrade.compatibility_status, 'unsupported_newer_core');
          assert.equal(health154.telemetry.core_upgrade.requires_poolops_update, true);
        } finally {
          companion154.dispose();
        }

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

        const compatPreFlight160 = st160.preFlightChecks.find((c) => c.id === 'core-compat');
        assert.equal(
          compatPreFlight160?.status,
          'fail',
          'v1.6.0 unsupported_newer_core must fail core-compat pre-flight check'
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
            String(health160.poolops_version || '').includes('1.7.15'),
            `Companion poolops_version must dynamically report 1.7.15 (got ${health160.poolops_version})`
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
          stRc.preFlightChecks.find((c) => c.id === 'core-compat')?.status,
          'fail',
          'v1.5.1-rc1 prerelease_blocked must fail core-compat pre-flight check'
        );
        assert.ok(
          stRc.dashboardTelemetry.anomalies.some((a) => a.id === 'core-compatibility-blocked'),
          'v1.5.1-rc1 prerelease_blocked must emit core-compatibility-blocked anomaly'
        );
        // 3. Verify releaseMonitorEnabled rename & backwards-compatible migration from legacy autoUpdateEnabled
        assert.equal(compatEngine.getState().configSync.coreUpdater.releaseMonitorEnabled, true);
        compatEngine.configUpdateEngine.setReleaseMonitorEnabled(false);
        assert.equal(compatEngine.getState().configSync.coreUpdater.releaseMonitorEnabled, false);
        const persistedCfg = JSON.parse(
          fs.readFileSync(
            path.join(tempRoot, 'orch-compat-root', 'user-data', 'dynamic-config.json'),
            'utf8'
          )
        ) as { releaseMonitorEnabled?: boolean; autoUpdateEnabled?: boolean };
        assert.equal(persistedCfg.releaseMonitorEnabled, false);
        assert.equal(
          'autoUpdateEnabled' in persistedCfg,
          false,
          'Persisted dynamic-config.json should write canonical releaseMonitorEnabled key'
        );

        const legacyDir = path.join(tempRoot, 'legacy-autoupdate-migration');
        fs.mkdirSync(legacyDir, { recursive: true });
        fs.writeFileSync(
          path.join(legacyDir, 'dynamic-config.json'),
          JSON.stringify({ autoUpdateEnabled: false }),
          'utf8'
        );
        const migratedCfg = new ConfigUpdateEngine(() => {}, () => {}, legacyDir);
        try {
          assert.equal(
            migratedCfg.getState().coreUpdater.releaseMonitorEnabled,
            false,
            'Legacy autoUpdateEnabled=false in dynamic-config.json must migrate cleanly to releaseMonitorEnabled'
          );
        } finally {
          migratedCfg.dispose();
        }

        const precedenceDir = path.join(tempRoot, 'release-monitor-precedence');
        fs.mkdirSync(precedenceDir, { recursive: true });
        fs.writeFileSync(
          path.join(precedenceDir, 'dynamic-config.json'),
          JSON.stringify({ releaseMonitorEnabled: true, autoUpdateEnabled: false }),
          'utf8'
        );
        const precCfg = new ConfigUpdateEngine(() => {}, () => {}, precedenceDir);
        try {
          assert.equal(
            precCfg.getState().coreUpdater.releaseMonitorEnabled,
            true,
            'Explicit releaseMonitorEnabled must take precedence over legacy autoUpdateEnabled'
          );
        } finally {
          precCfg.dispose();
        }
      } finally {
        compatEngine.dispose();
      }

      results.push({
        suite: 'V150-7 Audited Core Ceiling (>=1.5.0 <=1.5.3), Release Monitor Rename & Escalation',
        detail:
          'Verified v1.5.0-v1.5.3 compatibility, v1.5.4/v1.5.9/v1.6.0/v2.0.0/v1.5.1-rc1 blocking as unsupported_newer_core / prerelease_blocked, releaseMonitorEnabled legacy migration, and companion core_upgrade telemetry.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 8: Live TheFlyingHotDog/ml-poolops GitHub Release Checker & SHA256SUMS
    // -------------------------------------------------------------------------
    {
      assert.equal(readPoolOpsPackageVersion(), '1.7.15');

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
        suite: 'V150-8 App Release URLs, SHA256SUMS Helpers & Zero Placeholder URLs',
        detail:
          'Verified v1.7.15 package version, allowlisted GitHub release/asset URLs, Get-FileHash command, and zero releases.mintlayer-poolops.org references.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 9: Mainnet Zero Fabricated SHA-256 / Binary Status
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
        assert.equal(liveEngine.getState().mode, 'mainnet');

        const st = liveEngine.getState();
        assert.equal(
          st.configSync.coreUpdater.installedVersionVerifiedFromDisk,
          false,
          'Mainnet with empty bin dir must report installedVersionVerifiedFromDisk=false'
        );
        assert.equal(
          st.configSync.coreUpdater.sha256Verified,
          false,
          'Mainnet without disk SHA-256 verification must report coreUpdater.sha256Verified=false'
        );
        assert.equal(
          st.sharedNodeDaemon.binarySha256,
          '',
          'Mainnet sharedNodeDaemon.binarySha256 must never copy a synthetic StartupController hash'
        );
      } finally {
        liveEngine.dispose();
      }

      results.push({
        suite: 'V150-9 Mainnet Zero Fabricated SHA-256 / Unverified Disk Version',
        detail:
          'Confirmed Mainnet never fabricates synthetic SHA-256 hashes or disk-verified binary flags.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 10: PowerShell Range Gate Execution, Offline Boot, UTF-8 Task XML & Honest Copy
    // -------------------------------------------------------------------------
    {
      const artifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
        minSupportedCoreVersion: 'v1.5.0',
        maxAuditedCoreVersion: 'v1.5.3',
        maxTestedCoreVersionExclusive: 'v1.5.4',
        supportedCoreRangeLabel: SUPPORTED_CORE_RANGE_LABEL,
      });
      const watchdog = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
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

      assert.ok(
        watchdog.includes('updates\\swap.lock'),
        'Watchdog must respect updates\\swap.lock'
      );
      assert.ok(
        watchdog.includes('Sync-ActiveCoreBinaries'),
        'Watchdog must activate bin\\node-daemon.exe + bin\\wallet-rpc-daemon.exe matching installer.nsh firewall rule'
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
        const rangeFnMatch = watchdog.match(/function Test-CoreVersionSupportedRange[\s\S]*?\n\}/);
        assert.ok(rangeFnMatch, 'Test-CoreVersionSupportedRange missing in watchdog');
        const harnessPath = path.join(tempRoot, 'test-range-watchdog.ps1');
        fs.writeFileSync(
          harnessPath,
          `${rangeFnMatch[0]}
$cases = @("v1.5.0", "v1.5.1", "v1.5.2", "v1.5.3", "v1.5.4", "v1.5.99", "v1.4.5", "v1.6.0", "v2.0.0", "v1.5.1-rc1", "1.5.1-beta.1")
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
            'v1.5.2=True',
            'v1.5.3=True',
            'v1.5.4=False',
            'v1.5.99=False',
            'v1.4.5=False',
            'v1.6.0=False',
            'v2.0.0=False',
            'v1.5.1-rc1=False',
            '1.5.1-beta.1=False',
          ],
          'PowerShell Test-CoreVersionSupportedRange failed in watchdog'
        );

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

      const readmeSrc = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
      assert.ok(readmeSrc.includes('ML-PoolOps-Setup-1.7.15-x64.exe'), 'README.md must reference v1.7.15 installer');
      assert.ok(
        readmeSrc.includes('Updates & Mintlayer Core Compatibility'),
        'README.md must include Updates & Mintlayer Core Compatibility section'
      );
      assert.ok(
        readmeSrc.includes('>=1.5.0 <=1.5.3'),
        'README.md must document audited Core compatibility ceiling (>=1.5.0 <=1.5.3)'
      );
      assert.ok(
        readmeSrc.includes('Release Monitor & 1-Click Core Updater'),
        'README.md must use Release Monitor & 1-Click Core Updater terminology'
      );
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
      assert.equal(pkgJson.version, '1.7.15', 'package.json version must be 1.7.15');

      // Verify redundant parallel help attributes/components are removed and no HTTP 409 jargon appears in UI
      const uiSrcFiles = [
        path.join(repoRoot, 'src', 'App.tsx'),
        ...walkSourceFiles(path.join(repoRoot, 'src', 'components')),
      ];
      for (const file of uiSrcFiles) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(
          /data-help="/.test(text),
          false,
          `Removed parallel HoverHelp attribute data-help="..." must not remain in ${path.relative(repoRoot, file)}`
        );
        assert.equal(
          /<NoviceTerm\b/.test(text),
          false,
          `Removed parallel NoviceTerm component must not remain in ${path.relative(repoRoot, file)}`
        );
        assert.equal(
          /HTTP 409/i.test(text),
          false,
          `User-facing UI file ${path.relative(repoRoot, file)} must not expose raw HTTP 409 dev jargon`
        );
      }

      results.push({
        suite: 'V150-10 PowerShell Range Execution, Offline Boot, UTF-8 Task XML & Honest Copy',
        detail:
          'Verified live PowerShell Test-CoreVersionSupportedRange (8 cases), local-first watchdog boot, valid UTF-8 LogonTrigger XML, removed parallel help attributes, and honest v1.7.15 UI/README copy.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 11: Final-Audit (#24) Regressions — Offline Mainnet Startup Honesty,
    //           Release Evaluation, & App Version Forwarding
    // -------------------------------------------------------------------------
    {
      // 11a. Live Mainnet StartupController offline daemons must NOT show Staking
      const startupOfflineRoot = path.join(tempRoot, 'orch-mainnet-startup-offline');
      process.env.ML_POOLOPS_DATA_ROOT = startupOfflineRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(startupOfflineRoot, 'user-data');
      const offlineEngine = new OrchestratorEngine();
      try {
        const mAddr = generateDeterministicMintlayerAddress('mtc', 'v145-offline-main');
        const cAddr = generateDeterministicMintlayerAddress('mtc', 'v145-offline-cold');
        assert.equal(offlineEngine.updateWalletAddresses(mAddr, cAddr).ok, true);
        assert.equal(offlineEngine.getState().mode, 'mainnet');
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

      // 11b. Core release SHA-256 verification & boilerplate filtering in ConfigUpdateEngine
      const clearRoot = path.join(tempRoot, 'orch-hf-clear');
      process.env.ML_POOLOPS_DATA_ROOT = clearRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(clearRoot, 'user-data');
      const clearEngine = new OrchestratorEngine();
      try {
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

        clearEngine.configUpdateEngine.setDetectedDaemonVersions('v1.5.1', 'v1.5.1');
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.2',
          name: 'Mintlayer Core v1.5.2',
          body: 'Release version 1.5.2\n\nPlease download the appropriate package for your system.\n',
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.2',
          assets: [{ name: 'Mintlayer_Node_win_1.5.2.zip', digest: `sha256:${'a'.repeat(64)}` }],
        });
        assert.equal(clearEngine.getState().configSync.coreUpdater.status, 'routine_available');
        assert.equal(
          clearEngine.getState().configSync.coreUpdater.expectedSha256FromRelease,
          'a'.repeat(64),
          'assets[].digest must act as SHA-256 fallback when release body lacks File Hashes'
        );

        clearEngine.configUpdateEngine.setDetectedDaemonVersions('v1.5.2', 'v1.5.2');
        clearEngine.configUpdateEngine.applyEvaluatedCoreRelease({
          tag_name: 'v1.5.3',
          name: 'Release 1.5.3',
          body: REAL_V153_BOILERPLATE_RELEASE_BODY,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.3',
          assets: [{ name: REAL_V153_ZIP_NAME, digest: `sha256:${REAL_V153_SHA256}` }],
        });
        assert.equal(clearEngine.getState().configSync.coreUpdater.status, 'routine_available');
        assert.equal(
          clearEngine.getState().configSync.coreUpdater.expectedSha256FromRelease,
          REAL_V153_SHA256
        );
        assert.equal(
          /Please download|Release version/i.test(
            clearEngine.getState().configSync.coreUpdater.releaseSummary
          ),
          false,
          'releaseSummary for v1.5.3 must filter GitHub boilerplate'
        );
      } finally {
        clearEngine.dispose();
      }

      // 11c. ML_POOLOPS_APP_VERSION forwarding & SystemSettings sign-in wording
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
      const sysSettingsSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'SystemSettings.tsx'),
        'utf8'
      );
      assert.equal(
        /Task Scheduler boot trigger/i.test(sysSettingsSrc),
        false,
        'SystemSettings.tsx must not say Task Scheduler boot trigger (uses LogonTrigger)'
      );
      assert.ok(
        /Windows Sign-In/i.test(sysSettingsSrc),
        'SystemSettings.tsx must describe Windows Sign-In / logon trigger accurately'
      );

      results.push({
        suite: 'V150-11 Final-Audit Regressions (Offline Mainnet Honesty, Release Evaluation & App Version)',
        detail:
          'Verified Mainnet offline StartupController honesty, SHA-256 digest mismatch fail-closed + boilerplate filtering, and ML_POOLOPS_APP_VERSION forwarding.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 12: Core v1.5.2 Paginated Staking Block History RPC, Reorg Cursor
    //           Reset (-32602) & Silent Legacy Fallback (-32601)
    // -------------------------------------------------------------------------
    {
      const poolA = generateDeterministicMintlayerAddress('mpool', 'v152-paginated-pool-a');
      const poolB = generateDeterministicMintlayerAddress('mpool', 'v152-paginated-pool-b');
      const mainA = generateDeterministicMintlayerAddress('mtc', 'v152-paginated-main');
      const coldA = generateDeterministicMintlayerAddress('mtc', 'v152-paginated-cold');

      // 12a. Multi-page pagination + -32602 cursor invalidation (reorg) recovery
      let paginatedMode:
        | 'paginated_with_reorg'
        | 'legacy_32601'
        | 'malformed_page_2'
        | 'repeating_cursor'
        | 'always_32602' = 'paginated_with_reorg';
      let injectedReorgOnce = false;
      let paginatedCalls = 0;
      let legacyCalls = 0;
      let injectWalletErrorOnce = false;

      const mockNode152 = await startLocalServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as { id?: number; method?: string };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (parsed.method === 'chainstate_info') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id ?? 1,
                result: { best_block_height: 810_000, is_initial_block_download: false },
              })
            );
            return;
          }
          if (parsed.method === 'p2p_get_peer_count') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: 16 }));
            return;
          }
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result: null }));
        });
      });

      const mockWallet152 = await startLocalServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
          };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          const id = parsed.id ?? 1;
          switch (parsed.method) {
            case 'wallet_sync':
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: null }));
              return;
            case 'wallet_info':
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { wallet_id: 'w152', account_names: ['default'] } }));
              return;
            case 'account_balance':
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { coins: { decimal: '100' } } }));
              return;
            case 'address_show':
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: [{ index: 0, address: mainA }] }));
              return;
            case 'staking_pool_balance':
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { decimal: '40000' } }));
              return;
            case 'staking_list_pools':
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: [
                    { pool_id: poolA, pledge: { decimal: '40000' }, balance: { decimal: '40000' }, decommission_destination: coldA },
                    { pool_id: poolB, pledge: { decimal: '40000' }, balance: { decimal: '40000' }, decommission_destination: coldA },
                  ],
                })
              );
              return;
            case 'delegation_list_ids':
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: [] }));
              return;
            case 'staking_list_created_block_ids_paginated': {
              paginatedCalls += 1;
              if (paginatedMode === 'legacy_32601') {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32601, message: 'Method not found' },
                  })
                );
                return;
              }
              if (paginatedMode === 'always_32602') {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message: 'Cursor invalidated; restart pagination',
                    },
                  })
                );
                return;
              }
              const cursor = parsed.params?.cursor as { id?: string; height?: number } | undefined;
              if (paginatedMode === 'malformed_page_2') {
                if (!cursor) {
                  res.end(
                    JSON.stringify({
                      jsonrpc: '2.0',
                      id,
                      result: {
                        blocks: [{ id: '11'.repeat(32), height: 809_999, pool_id: poolA }],
                        next_cursor: { id: '11'.repeat(32), height: 809_999 },
                      },
                    })
                  );
                } else {
                  res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { not_blocks: 'corrupt' } }));
                }
                return;
              }
              if (paginatedMode === 'repeating_cursor') {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      blocks: [{ id: '22'.repeat(32), height: 809_998, pool_id: poolA }],
                      next_cursor: { id: '22'.repeat(32), height: 809_998 },
                    },
                  })
                );
                return;
              }
              if (!cursor) {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    result: {
                      blocks: [
                        { id: 'aa'.repeat(32), height: 809_990, pool_id: poolA },
                        { id: 'bb'.repeat(32), height: 809_980, pool_id: poolA },
                      ],
                      next_cursor: { id: 'bb'.repeat(32), height: 809_980 },
                    },
                  })
                );
                return;
              }
              if (!injectedReorgOnce) {
                injectedReorgOnce = true;
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    error: {
                      code: -32602,
                      message:
                        "Cursor does not refer to a created block in this account's current history; restart pagination",
                    },
                  })
                );
                return;
              }
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: {
                    blocks: [{ id: 'cc'.repeat(32), height: 809_970, pool_id: poolB }],
                  },
                })
              );
              return;
            }
            case 'staking_status':
              if (injectWalletErrorOnce) {
                injectWalletErrorOnce = false;
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32000, message: 'Injected real wallet error' },
                  })
                );
                return;
              }
              res.end(JSON.stringify({ jsonrpc: '2.0', id, result: 'Staking' }));
              return;
            case 'staking_list_created_block_ids':
              legacyCalls += 1;
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  result: [
                    { id: 'dd'.repeat(32), height: 809_960, pool_id: poolA },
                    { id: 'ee'.repeat(32), height: 809_950, pool_id: poolB },
                  ],
                })
              );
              return;
            default:
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id,
                  error: { code: -32601, message: `Method not found: ${parsed.method}` },
                })
              );
          }
        });
      });

      try {
        process.env.ML_POOLOPS_DATA_ROOT = path.join(tempRoot, 'orch-v152-paginated');
        process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'orch-v152-paginated', 'user-data');
        process.env.MINTLAYER_NODE_RPC_URL = mockNode152.url;
        process.env.MINTLAYER_WALLET_RPC_URL = mockWallet152.url;

        const engine152 = new OrchestratorEngine();
        try {
          // Stop background startup/poll timers immediately and drain constructor boot probes
          // so concurrent wallet_info calls never race against Suite 12 assertions in CI.
          engine152.dispose();
          const dmWaitStart = Date.now();
          while (
            !engine152.daemonManager.getState().walletRunning &&
            Date.now() - dmWaitStart < 3_000
          ) {
            await new Promise((r) => setTimeout(r, 20));
          }
          await engine152.syncLiveMainnetFromWalletRpc(true);
          paginatedCalls = 0;
          legacyCalls = 0;
          injectedReorgOnce = false;
          assert.equal(engine152.updateWalletAddresses(mainA, coldA).ok, true);
          engine152.configUpdateEngine.setDetectedDaemonVersions('v1.5.2', 'v1.5.2');
          const syncRes1 = await engine152.syncLiveMainnetFromWalletRpc(true);
          assert.equal(syncRes1.ok, true, `v1.5.2 paginated sync failed: ${syncRes1.error}`);
          assert.equal(injectedReorgOnce, true, 'Test must exercise -32602 cursor reorg restart');
          assert.equal(legacyCalls, 0, 'v1.5.2 daemon must not fall back to unpaginated RPC');
          assert.ok(paginatedCalls >= 4, `Expected >=4 paginated calls (page1 + reorg-page2 + restart page1 + page2), got ${paginatedCalls}`);
          const poolsAfter152 = engine152.getState().pools;
          assert.equal(
            poolsAfter152.find((p) => p.poolAddress === poolA)?.blocksSigned,
            2,
            'Pool A must count 2 blocks from paginated history'
          );
          assert.equal(
            poolsAfter152.find((p) => p.poolAddress === poolB)?.blocksSigned,
            1,
            'Pool B must count 1 block from page 2 after -32602 restart'
          );

          // 12b. Core v1.5.1 legacy fallback (-32601) without inflating walletRpcErrorCount
          paginatedMode = 'legacy_32601';
          paginatedCalls = 0;
          legacyCalls = 0;
          engine152.configUpdateEngine.setDetectedDaemonVersions('v1.5.1', 'v1.5.1');
          const errCountBeforeLegacy =
            engine152.getState().dashboardTelemetry.rpcIndexer.walletRpcErrorCount;
          const syncRes2 = await engine152.syncLiveMainnetFromWalletRpc(true);
          assert.equal(syncRes2.ok, true, `v1.5.1 fallback sync failed: ${syncRes2.error}`);
          assert.equal(paginatedCalls, 1, 'First sync on v1.5.1 probes paginated once then caches fallback');
          assert.equal(legacyCalls, 1, 'v1.5.1 fallback must call staking_list_created_block_ids');
          assert.equal(
            engine152.getState().dashboardTelemetry.rpcIndexer.walletRpcErrorCount,
            errCountBeforeLegacy,
            'Benign -32601 fallback on v1.5.1 must NOT inflate walletRpcErrorCount'
          );

          // Second sync on same v1.5.1 wallet must use cached legacy path directly without re-probing
          await engine152.syncLiveMainnetFromWalletRpc(true);
          assert.equal(paginatedCalls, 1, 'Cached v1.5.1 fallback must skip re-probing paginated RPC');
          assert.equal(legacyCalls, 2);

          // 12c. Fail-closed on mid-pagination malformed page 2 & repeating cursor (existing blocksSigned preserved)
          engine152.configUpdateEngine.setDetectedDaemonVersions('v1.5.2', 'v1.5.2');
          const blocksABeforeMalformed =
            engine152.getState().pools.find((p) => p.poolAddress === poolA)?.blocksSigned;
          const blocksBBeforeMalformed =
            engine152.getState().pools.find((p) => p.poolAddress === poolB)?.blocksSigned;
          assert.equal(blocksABeforeMalformed, 1);
          assert.equal(blocksBBeforeMalformed, 1);

          paginatedMode = 'malformed_page_2';
          await engine152.syncLiveMainnetFromWalletRpc(true);
          assert.equal(
            engine152.getState().pools.find((p) => p.poolAddress === poolA)?.blocksSigned,
            blocksABeforeMalformed,
            'Malformed page 2 must fail closed without overwriting Pool A blocksSigned'
          );
          assert.equal(
            engine152.getState().pools.find((p) => p.poolAddress === poolB)?.blocksSigned,
            blocksBBeforeMalformed,
            'Malformed page 2 must fail closed without zeroing Pool B blocksSigned'
          );

          paginatedMode = 'repeating_cursor';
          await engine152.syncLiveMainnetFromWalletRpc(true);
          assert.equal(
            engine152.getState().pools.find((p) => p.poolAddress === poolA)?.blocksSigned,
            blocksABeforeMalformed,
            'Repeating cursor must fail closed without overwriting Pool A blocksSigned'
          );
          assert.equal(
            engine152.getState().pools.find((p) => p.poolAddress === poolB)?.blocksSigned,
            blocksBBeforeMalformed,
            'Repeating cursor must fail closed without zeroing Pool B blocksSigned'
          );

          // 12d. Neutral telemetry on -32601 / -32602 must NOT clear walletRpcLastError or advance walletRpcLastSuccessAt
          const callRpc = (
            engine152 as unknown as {
              callLocalMintlayerRpc: (
                target: 'node' | 'wallet',
                method: string,
                params: unknown[] | Record<string, unknown>
              ) => Promise<{ ok: boolean; error?: string; rpcErrorCode?: number }>;
            }
          ).callLocalMintlayerRpc.bind(engine152);
          injectWalletErrorOnce = true;
          const errProbe = await callRpc('wallet', 'staking_status', []);
          assert.equal(errProbe.ok, false);
          const beforeNeutral = engine152.getState().dashboardTelemetry.rpcIndexer;
          assert.ok(
            beforeNeutral.walletRpcLastError?.includes('Injected real wallet error'),
            'Precondition: real walletRpcLastError must be recorded'
          );
          const errCountBeforeNeutral = beforeNeutral.walletRpcErrorCount;
          const lastSuccessBeforeNeutral = beforeNeutral.walletRpcLastSuccessAt;

          paginatedMode = 'legacy_32601';
          const neutral32601 = await callRpc(
            'wallet',
            'staking_list_created_block_ids_paginated',
            { account: 0, limit: 1000 }
          );
          assert.equal(neutral32601.ok, false);
          assert.equal(neutral32601.rpcErrorCode, -32601);

          paginatedMode = 'always_32602';
          const neutral32602 = await callRpc(
            'wallet',
            'staking_list_created_block_ids_paginated',
            { account: 0, limit: 1000, cursor: { id: 'aa'.repeat(32), height: 809_990 } }
          );
          assert.equal(neutral32602.ok, false);
          assert.equal(neutral32602.rpcErrorCode, -32602);

          const afterNeutral = engine152.getState().dashboardTelemetry.rpcIndexer;
          assert.equal(
            afterNeutral.walletRpcErrorCount,
            errCountBeforeNeutral,
            'Neutral -32601/-32602 must not inflate walletRpcErrorCount'
          );
          assert.equal(
            afterNeutral.walletRpcLastError,
            beforeNeutral.walletRpcLastError,
            'Neutral -32601/-32602 must not clear a prior real walletRpcLastError'
          );
          assert.equal(
            afterNeutral.walletRpcLastSuccessAt,
            lastSuccessBeforeNeutral,
            'Neutral -32601/-32602 must not forge or overwrite walletRpcLastSuccessAt'
          );
        } finally {
          engine152.dispose();
        }
      } finally {
        await mockNode152.close();
        await mockWallet152.close();
        if (prevNodeRpc === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
        else process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpc;
        if (prevWalletRpc === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpc;
      }

      results.push({
        suite: 'V150-12 Core v1.5.2 Paginated Staking History, -32602 Reorg Restart & Silent -32601 Fallback',
        detail:
          'Verified multi-page staking_list_created_block_ids_paginated cursor traversal, clean -32602 cursor-invalidation restart, and zero-error-count -32601 fallback on Core v1.5.1.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 13: Post-Upgrade Core Updater Reconciliation & Probe Non-Fallthrough
    // -------------------------------------------------------------------------
    {
      const reconRoot = path.join(tempRoot, 'core-reconcile-root');
      const reconUserData = path.join(reconRoot, 'user-data');
      fs.mkdirSync(reconUserData, { recursive: true });
      const reconCfg = new ConfigUpdateEngine(() => {}, () => {}, reconUserData);
      try {
        const fakeSha152 = 'a'.repeat(64);
        const rel152 = {
          tag_name: 'v1.5.2',
          name: 'Mintlayer Core v1.5.2',
          body: `${fakeSha152}  Mintlayer_Node_win_1.5.2.zip\nRoutine patch release.`,
          prerelease: false,
          html_url: 'https://github.com/mintlayer/mintlayer-core/releases/tag/v1.5.2',
          assets: [{ name: 'Mintlayer_Node_win_1.5.2.zip' }],
        };

        // 13a. v1.5.1 -> v1.5.2: preserve expectedAssetName while v1.5.1 < v1.5.2, then clear status to up_to_date on v1.5.2
        reconCfg.setDetectedDaemonVersions('v1.5.1', 'v1.5.1', { verifiedFromDisk: true });
        reconCfg.applyEvaluatedCoreRelease(rel152);
        assert.equal(reconCfg.getState().coreUpdater.status, 'routine_available');
        assert.equal(reconCfg.getState().coreUpdater.expectedAssetName, 'Mintlayer_Node_win_1.5.2.zip');

        // Re-detecting v1.5.1 must NOT overwrite latestVersion's expectedAssetName
        reconCfg.setDetectedDaemonVersions('v1.5.1', 'v1.5.1', { verifiedFromDisk: true });
        assert.equal(
          reconCfg.getState().coreUpdater.expectedAssetName,
          'Mintlayer_Node_win_1.5.2.zip',
          'Re-detecting older installedVersion must not desync expectedAssetName from expectedSha256FromRelease'
        );

        // Promoting v1.5.2 on disk must immediately reconcile status -> up_to_date without needing another GitHub poll
        reconCfg.setDetectedDaemonVersions('v1.5.2', 'v1.5.2', { verifiedFromDisk: true });
        assert.equal(reconCfg.getState().coreUpdater.installedVersion, 'v1.5.2');
        assert.equal(reconCfg.getState().coreUpdater.status, 'up_to_date');
        assert.equal(reconCfg.getState().coreUpdater.updateClassification, 'none');
        assert.equal(reconCfg.getState().coreUpdater.forkBlockHeight, null);

        // 13b. v1.4.5 -> v1.5.0 (partial upgrade across hard-fork floor while latest=v1.5.2) -> v1.5.2
        reconCfg.setDetectedDaemonVersions('v1.4.5', 'v1.4.5', { verifiedFromDisk: true });
        reconCfg.applyEvaluatedCoreRelease(rel152);
        assert.equal(reconCfg.getState().coreUpdater.status, 'mandatory_hard_fork');

        reconCfg.setDetectedDaemonVersions('v1.5.0', 'v1.5.0', { verifiedFromDisk: true });
        assert.equal(
          reconCfg.getState().coreUpdater.status,
          'routine_available',
          'Upgrading v1.4.5 -> v1.5.0 while latest is v1.5.2 must downgrade mandatory_hard_fork to routine_available'
        );
        assert.equal(reconCfg.getState().coreUpdater.updateClassification, 'routine_non_consensus');
        assert.equal(reconCfg.getState().coreUpdater.forkBlockHeight, null);

        reconCfg.setDetectedDaemonVersions('v1.5.2', 'v1.5.2', { verifiedFromDisk: true });
        assert.equal(reconCfg.getState().coreUpdater.status, 'up_to_date');
        assert.equal(reconCfg.getState().coreUpdater.updateClassification, 'none');

        // 13c. GitHub 403/rate-limit after upgrading to v1.5.2 must stay up_to_date
        await reconCfg.checkOfficialCoreReleases(true, {
          fetchImpl: (async () => new Response('rate limited', { status: 403 })) as typeof fetch,
        });
        assert.equal(reconCfg.getState().coreUpdater.status, 'up_to_date');

        // 13d. Downgrade from unsupported v1.5.4 -> compatible v1.5.3 clears unsupported_newer_core
        reconCfg.setDetectedDaemonVersions('v1.5.4', 'v1.5.4', { verifiedFromDisk: true });
        assert.equal(reconCfg.getState().coreUpdater.status, 'unsupported_newer_core');
        reconCfg.setDetectedDaemonVersions('v1.5.3', 'v1.5.3', { verifiedFromDisk: true });
        assert.equal(reconCfg.getState().coreUpdater.status, 'up_to_date');
        assert.equal(reconCfg.getState().coreUpdater.coreCompatibility.status, 'compatible');

        // 13e. Upgrading v1.5.1 -> v1.5.2 while remote GitHub release is flagged prerelease:true preserves block
        reconCfg.setDetectedDaemonVersions('v1.5.1', 'v1.5.1', { verifiedFromDisk: true });
        reconCfg.applyEvaluatedCoreRelease({
          ...rel152,
          tag_name: 'v1.5.2',
          prerelease: true,
        });
        assert.equal(reconCfg.getState().coreUpdater.status, 'unsupported_newer_core');
        assert.equal(reconCfg.getState().coreUpdater.coreCompatibility.status, 'prerelease_blocked');
        reconCfg.setDetectedDaemonVersions('v1.5.2', 'v1.5.2', { verifiedFromDisk: true });
        assert.equal(
          reconCfg.getState().coreUpdater.status,
          'unsupported_newer_core',
          'Remote prerelease block must remain active until a non-prerelease remote release is evaluated'
        );
      } finally {
        reconCfg.dispose();
      }

      // 13f. Binary-probe non-fallthrough: active root/pointer binaries must NOT fall through to archived bin\v1.5.1\*.exe
      const nonFallBin = path.join(tempRoot, 'non-fallthrough-bin');
      fs.mkdirSync(path.join(nonFallBin, 'v1.5.1'), { recursive: true });
      fs.mkdirSync(path.join(nonFallBin, 'v1.5.2'), { recursive: true });
      const activeNode = path.join(nonFallBin, 'node-daemon.exe');
      const v152Node = path.join(nonFallBin, 'v1.5.2', 'node-daemon.exe');
      const v151Node = path.join(nonFallBin, 'v1.5.1', 'node-daemon.exe');
      fs.writeFileSync(activeNode, 'MZ-active-1.5.2');
      fs.writeFileSync(v152Node, 'MZ-1.5.2');
      fs.writeFileSync(v151Node, 'MZ-1.5.1');
      fs.writeFileSync(
        path.join(nonFallBin, 'active-version.json'),
        JSON.stringify({ version: 'v1.5.2', nodeExe: activeNode, versionBinDir: path.join(nonFallBin, 'v1.5.2') }),
        'utf8'
      );
      const activeCandidates = resolveSafeManagedBinaryCandidates(nonFallBin, 'node-daemon.exe');
      assert.ok(activeCandidates.includes(activeNode), 'Active direct node-daemon.exe must be included');
      assert.equal(
        activeCandidates.some((p) => p.includes('v1.5.1')),
        false,
        'Archived bin\\v1.5.1\\node-daemon.exe must NOT be included when active v1.5.2 binaries exist'
      );

      results.push({
        suite: 'V150-13 Post-Upgrade Core Updater Reconciliation & Binary-Probe Non-Fallthrough',
        detail:
          'Verified v1.5.1->v1.5.2 up_to_date clearing, v1.4.5->v1.5.0->v1.5.2 downgrade/clear, v1.5.4->v1.5.3 recovery, prerelease preservation, GitHub 403 safety, asset-name preservation, and non-fallthrough past active binaries.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 14: Core v1.5.3 PR #2201 SubmissionOutcomeUnknown & Reconnect Safety
    // -------------------------------------------------------------------------
    {
      const sampleTxId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
      const unknownErr = `Node call error: Submission outcome unknown for transaction ${sampleTxId}; check its status before retrying`;
      assert.equal(
        extractCoreV153SubmissionUnknownTxId(unknownErr),
        sampleTxId,
        'Must extract exact 64-hex tx_id from Core v1.5.3 SubmissionOutcomeUnknown'
      );
      assert.equal(
        isUpstreamNodeRpcAmbiguousError(unknownErr, -32000),
        true,
        'Core v1.5.3 SubmissionOutcomeUnknown must classify as ambiguous upstream transport error'
      );
      assert.equal(
        isAmbiguousMintlayerRpcResult({ ok: false, rpcResponded: true, rpcErrorCode: -32000, error: unknownErr }),
        true,
        'isAmbiguousMintlayerRpcResult must treat SubmissionOutcomeUnknown as non-replayable'
      );
      for (const upstreamDisconnect of [
        'Response error: Restart required: background task failed: Connection was closed',
        'Response error: Networking or low-level protocol error: connection reset by peer',
        'Response error: Request timeout',
        'Client creation error: Node RPC cookie unavailable',
      ]) {
        assert.equal(
          isUpstreamNodeRpcAmbiguousError(upstreamDisconnect, -32000),
          true,
          `Upstream node disconnect error must classify as ambiguous: ${upstreamDisconnect}`
        );
      }
      for (const deterministicReject of [
        'Mempool error: transaction has no inputs',
        'The wallet is locked',
        'Insufficient funds to cover transaction fee',
        'Method not found: staking_list_created_block_ids_paginated',
        'Wallet payments to script hash destinations are unsupported',
      ]) {
        assert.equal(
          isUpstreamNodeRpcAmbiguousError(deterministicReject, -32000),
          false,
          `Deterministic wallet/mempool rejection must NOT classify as ambiguous: ${deterministicReject}`
        );
      }
      assert.equal(
        isUpstreamNodeRpcAmbiguousError('Invalid params: cursor restart required', -32602),
        false,
        'JSON-RPC -32602 invalid params must never classify as ambiguous transport error'
      );

      // End-to-end HotWalletRpcService HTTP loopback test with Core v1.5.3 JSON-RPC SubmissionOutcomeUnknown
      const v153RpcSrv = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: {
              code: -32000,
              message: unknownErr,
            },
          })
        );
      });
      await new Promise<void>((resolve) => v153RpcSrv.listen(0, '127.0.0.1', resolve));
      const v153RpcPort = (v153RpcSrv.address() as { port: number }).port;
      try {
        const fakeState = {
          sharedNodeDaemon: {
            rpcBindAddress: '127.0.0.1:3030',
            walletRpcBindAddress: `127.0.0.1:${v153RpcPort}`,
          },
          liveDaemonWallet: { daemonReachable: true, encryptionEnabled: true },
          configSync: { dataDirPath: tempRoot },
        };
        const rpcSvc = new HotWalletRpcService({
          getState: () => fakeState as never,
          getPublicState: () => fakeState as never,
          getUserDataDir: () => path.join(tempRoot, 'v153-rpc-user'),
          getRpcDataDir: () => path.join(tempRoot, 'v153-rpc-data'),
          getModeEpoch: () => 1,
          getWalletLockState: () => 'unlocked',
          setWalletLockState: () => {},
          setNodeDaemonReachable: () => {},
          setLiveWalletRpcConnected: () => {},
          setConfirmedSpendableAtoms: () => {},
          isOperatorPausedMainnetStaking: () => false,
          ensureMainnetStakingStarted: async () => true,
          recomputeDerivedState: () => {},
          withMainnetTxLock: async (fn) => fn(),
          appendLog: () => {},
        });
        const rpcRes = await rpcSvc.callLocalMintlayerRpc('wallet', 'delegation_stake', {
          account: 0,
          delegation_id: 'mdelg1test',
          amount: { decimal: '100' },
          options: {},
        });
        assert.equal(rpcRes.ok, false);
        assert.equal(rpcRes.rpcResponded, true);
        assert.equal(
          rpcRes.ambiguousTransport,
          true,
          'HotWalletRpcService must set ambiguousTransport=true on Core v1.5.3 SubmissionOutcomeUnknown'
        );
        assert.equal(
          rpcRes.ambiguousTxId,
          sampleTxId,
          'HotWalletRpcService must surface ambiguousTxId from Core v1.5.3 SubmissionOutcomeUnknown'
        );
        assert.ok(
          (rpcRes.error || '').includes('Core v1.5.3'),
          'Error hint should mention Core v1.5.3 reconnect / check transaction status'
        );
      } finally {
        await new Promise<void>((resolve) => v153RpcSrv.close(() => resolve()));
      }

      // End-to-end MainnetAutopilotService + OrchestratorEngine test:
      //  1) Auto-Harvest delegation_withdraw returning Core v1.5.3 SubmissionOutcomeUnknown blocks tick #2,
      //     leaves totalHarvestedMl & taxLedger uncorrupted, blocks manual harvest_now, AND survives restart!
      //  2) Sweep Mode address_send returning Core v1.5.3 SubmissionOutcomeUnknown blocks call #2,
      //     leaves totalSweptToMainWalletMl & taxLedger uncorrupted, AND survives restart!
      //  3) Manual harvest_now returning Core v1.5.3 SubmissionOutcomeUnknown on Pool B blocks both
      //     subsequent manual retry and subsequent Auto-Harvest ticks!
      {
        const e2eUserDir = path.join(tempRoot, 'v153-autopilot-e2e-user');
        const e2eDataDir = path.join(tempRoot, 'v153-autopilot-e2e-data');
        fs.mkdirSync(e2eUserDir, { recursive: true });
        fs.mkdirSync(e2eDataDir, { recursive: true });

        const makeAddr = (hrp: 'mtc' | 'mpool' | 'mdelg', b: number): string => {
          if (hrp === 'mtc') {
            const p = new Uint8Array(21);
            p[0] = 0x01;
            p.fill(b, 1);
            return encodeBech32m('mtc', p);
          }
          return encodeBech32m(hrp, new Uint8Array(32).fill(b));
        };
        const mainWalletAddr = makeAddr('mtc', 0x31);
        const coldVaultAddr = makeAddr('mtc', 0x32);
        const stagingAddr = makeAddr('mtc', 0x33);
        const poolAddrA = makeAddr('mpool', 0x41);
        const delgAddrA = makeAddr('mdelg', 0x51);
        const poolAddrB = makeAddr('mpool', 0x42);
        const delgAddrB = makeAddr('mdelg', 0x52);
        const txIdHarvestA = '11'.repeat(32);
        const txIdSweep = '22'.repeat(32);
        const txIdHarvestB = '33'.repeat(32);

        let withdrawCallsA = 0;
        let withdrawCallsB = 0;
        let addressSendCalls = 0;

        const mockWalletSrv = http.createServer((req, res) => {
          let raw = '';
          req.on('data', (c) => {
            raw += c.toString('utf8');
          });
          req.on('end', () => {
            const parsed = JSON.parse(raw || '{}') as {
              id?: unknown;
              method?: string;
              params?: Record<string, unknown>;
            };
            const id = parsed.id ?? 1;
            const method = parsed.method || '';
            const params = parsed.params || {};
            const replyJson = (payload: Record<string, unknown>) => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
            };

            if (method === 'wallet_info') {
              return replyJson({ result: { wallet_id: 'test-wallet', account_names: ['default'] } });
            }
            if (method === 'address_show') {
              return replyJson({ result: [[0, stagingAddr]] });
            }
            if (method === 'account_balance') {
              return replyJson({
                result: {
                  coins: { atoms: '250000000000000', decimal: '2500' },
                },
              });
            }
            if (method === 'staking_status') {
              return replyJson({ result: 'Staking' });
            }
            if (method === 'delegation_list_ids') {
              return replyJson({
                result: [
                  [delgAddrA, { atoms: '4050000000000000', decimal: '40500' }],
                  [delgAddrB, { atoms: '4030000000000000', decimal: '40300' }],
                ],
              });
            }
            if (method === 'staking_list_pools') {
              return replyJson({
                result: [
                  {
                    pool_id: poolAddrA,
                    pledge: { atoms: '4000000000000000', decimal: '40000' },
                    balance: { atoms: '8050000000000000', decimal: '80500' },
                    height: 820000,
                    block_timestamp: 1798800000,
                    vrf_public_key: 'mvrfpk1test',
                    decommission_key: coldVaultAddr,
                    staker: stagingAddr,
                    margin_ratio_per_thousand: '0%',
                    cost_per_block: { atoms: '0', decimal: '0' },
                  },
                  {
                    pool_id: poolAddrB,
                    pledge: { atoms: '4000000000000000', decimal: '40000' },
                    balance: { atoms: '8030000000000000', decimal: '80300' },
                    height: 820001,
                    block_timestamp: 1798800120,
                    vrf_public_key: 'mvrfpk1test2',
                    decommission_key: coldVaultAddr,
                    staker: stagingAddr,
                    margin_ratio_per_thousand: '0%',
                    cost_per_block: { atoms: '0', decimal: '0' },
                  },
                ],
              });
            }
            if (method === 'delegation_withdraw') {
              const delgId = String(params.delegation_id || '');
              if (delgId === delgAddrA) {
                withdrawCallsA += 1;
                return replyJson({
                  error: {
                    code: -1,
                    message: `RPC error: Submission outcome unknown for transaction ${txIdHarvestA}; check its status before retrying`,
                  },
                });
              }
              if (delgId === delgAddrB) {
                withdrawCallsB += 1;
                return replyJson({
                  error: {
                    code: -1,
                    message: `RPC error: Submission outcome unknown for transaction ${txIdHarvestB}; check its status before retrying`,
                  },
                });
              }
            }
            if (method === 'address_send') {
              addressSendCalls += 1;
              return replyJson({
                error: {
                  code: -1,
                  message: `RPC error: Submission outcome unknown for transaction ${txIdSweep}; check its status before retrying`,
                },
              });
            }
            return replyJson({ result: null });
          });
        });
        await new Promise<void>((resolve) => mockWalletSrv.listen(0, '127.0.0.1', resolve));
        const mockWalletPort = (mockWalletSrv.address() as { port: number }).port;

        const savedOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
        const savedUser = process.env.ML_POOLOPS_USER_DATA_DIR;
        const savedRoot = process.env.ML_POOLOPS_DATA_ROOT;
        const savedWallet = process.env.MINTLAYER_WALLET_RPC_URL;
        const savedIndexer = process.env.MINTLAYER_INDEXER_URL;
        process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
        process.env.ML_POOLOPS_USER_DATA_DIR = e2eUserDir;
        process.env.ML_POOLOPS_DATA_ROOT = e2eDataDir;
        process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${mockWalletPort}`;
        process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

        const makeActivePool = (
          id: string,
          label: string,
          poolAddress: string,
          delegationId: string,
          pendingRewardsMl: number
        ): StakingPool =>
          ({
            id,
            label,
            poolAddress,
            state: 'STAKING_ACTIVE',
            pledgeMl: 40_000,
            initialPledgeMl: 40_000,
            externalDelegatedMl: 0,
            delegatorCount: 1,
            costPerBlockMl: 0,
            marginRatioPct: 0,
            coldDecommissionAddress: coldVaultAddr,
            totalStakeMl: 80_000 + pendingRewardsMl,
            saturationPct: 13.4,
            saturationCapMl: 599_990.8,
            blocksSigned: 12,
            blocksSigned24h: 1,
            blocksSigned7d: 5,
            blocksSigned30d: 12,
            totalRewardsMl: pendingRewardsMl,
            rewardPerBlockMl: 10,
            apyPct: 6.5,
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
            holdRemainingSeconds: null,
            oversaturationDeadlineMs: null,
            unbondingStartHeight: null,
            unbondingBlocksRemaining: 0,
            unbondingTotalBlocks: 7200,
            selfDelegation: {
              enabled: true,
              delegationId,
              stakedMl: 40_000,
              pendingRewardsMl,
              totalHarvestedMl: 0,
              lastHarvestAt: null,
            },
          }) as unknown as StakingPool;

        type AutopilotTestView = {
          stepMainnetAutopilot: () => Promise<void>;
          sweepMainnetStagingReserveUnlocked: () => Promise<void>;
          getAmbiguousHarvestHoldoffRemainingSec: (poolAddress: string) => number | null;
          getAmbiguousSweepHoldoffRemainingSec: () => number | null;
        };

        const wireEngineForE2e = (eng: OrchestratorEngine, pools: StakingPool[]) => {
          const st = (eng as unknown as { state: OrchestratorState }).state;
          st.mode = 'mainnet';
          st.autopilotEnabled = true;
          st.vault.mainWalletDepositAddress = mainWalletAddr;
          st.vault.coldDecommissionAddress = coldVaultAddr;
          st.sharedNodeDaemon.walletRpcBindAddress = `127.0.0.1:${mockWalletPort}`;
          st.sharedNodeDaemon.syncProgressPct = 100;
          st.liveDaemonWallet.daemonReachable = true;
          st.liveDaemonWallet.walletOpen = true;
          st.liveDaemonWallet.walletLocked = false;
          st.liveDaemonWallet.confirmedSpendableMl = 2500;
          st.liveDaemonWallet.primaryDepositAddress = stagingAddr;
          st.rewardStrategy.mode = 'sweep_to_wallet';
          st.rewardStrategy.harvestThresholdMl = 100;
          st.rewardStrategy.sweepThresholdMl = 100;
          st.rewardStrategy.pendingUnlockedSweepMl = 500;
          st.rewardStrategy.totalSweptToMainWalletMl = 0;
          st.pools = pools;
          (eng as unknown as { setWalletLockState: (s: 'unlocked' | 'locked' | 'unknown') => void }).setWalletLockState(
            'unlocked'
          );
          (eng as unknown as { confirmedSpendableAtoms: bigint }).confirmedSpendableAtoms =
            2_500n * 100_000_000_000n;
        };

        const eng1 = new OrchestratorEngine();
        try {
          const poolA = makeActivePool('pool-a', 'Pool Alpha', poolAddrA, delgAddrA, 500);
          wireEngineForE2e(eng1, [poolA]);
          const ap1 = (eng1 as unknown as { mainnetAutopilotService: AutopilotTestView })
            .mainnetAutopilotService;

          // Tick 1: Auto-Harvest hits SubmissionOutcomeUnknown on Pool A, Sweep hits SubmissionOutcomeUnknown on address_send
          await ap1.stepMainnetAutopilot();
          assert.equal(withdrawCallsA, 1, 'Tick 1 must dispatch delegation_withdraw once for Pool A');
          assert.equal(addressSendCalls, 1, 'Tick 1 must dispatch address_send once for Sweep Mode');
          assert.equal(poolA.selfDelegation.totalHarvestedMl, 0, 'Ambiguous harvest must NOT corrupt totalHarvestedMl');
          assert.equal(
            (eng1 as unknown as { state: OrchestratorState }).state.rewardStrategy.totalSweptToMainWalletMl,
            0,
            'Ambiguous sweep must NOT corrupt totalSweptToMainWalletMl'
          );
          assert.equal(
            (eng1 as unknown as { state: OrchestratorState }).state.taxLedger.length,
            0,
            'Ambiguous SubmissionOutcomeUnknown must NOT record fake tax ledger rows'
          );
          assert.ok(
            ap1.getAmbiguousHarvestHoldoffRemainingSec(poolAddrA) !== null,
            'Auto-Harvest hold-off must be active for Pool A'
          );
          assert.ok(
            ap1.getAmbiguousSweepHoldoffRemainingSec() !== null,
            'Sweep Mode hold-off must be active'
          );
          assert.ok(
            (eng1 as unknown as { state: OrchestratorState }).state.auditLogs.some((l) =>
              l.detail.includes(txIdHarvestA)
            ),
            'Audit log must surface Core v1.5.3 ambiguous harvest tx_id'
          );
          assert.ok(
            (eng1 as unknown as { state: OrchestratorState }).state.auditLogs.some((l) =>
              l.detail.includes(txIdSweep)
            ),
            'Audit log must surface Core v1.5.3 ambiguous sweep tx_id'
          );

          // Tick 2: Both Auto-Harvest AND Sweep Mode must suppress duplicate replay!
          await ap1.stepMainnetAutopilot();
          assert.equal(
            withdrawCallsA,
            1,
            'Tick 2 must suppress duplicate delegation_withdraw during 10m Core v1.5.3 hold-off'
          );
          assert.equal(
            addressSendCalls,
            1,
            'Tick 2 must suppress duplicate address_send during 10m Core v1.5.3 hold-off'
          );

          // Manual harvest_now on Pool A must ALSO respect the shared hold-off
          const manualBlockedA = await eng1.performPoolAction('pool-a', 'harvest_now');
          assert.equal(manualBlockedA.ok, false, 'Manual harvest_now must respect active Core v1.5.3 hold-off');
          assert.ok(
            (manualBlockedA.error || '').includes('Core v1.5.3 non-replay hold-off'),
            'Manual harvest_now rejection must explain Core v1.5.3 hold-off'
          );
          assert.equal(withdrawCallsA, 1, 'Blocked manual harvest_now must NOT issue another RPC call');

          // Manual harvest_now on Pool B hits SubmissionOutcomeUnknown -> records persisted hold-off for Pool B
          const poolB = makeActivePool('pool-b', 'Pool Beta', poolAddrB, delgAddrB, 300);
          (eng1 as unknown as { state: OrchestratorState }).state.pools.push(poolB);
          const manualB1 = await eng1.performPoolAction('pool-b', 'harvest_now');
          assert.equal(manualB1.ok, false);
          assert.equal(withdrawCallsB, 1, 'First manual harvest_now on Pool B dispatches once');
          assert.ok(
            ap1.getAmbiguousHarvestHoldoffRemainingSec(poolAddrB) !== null,
            'Manual harvest_now SubmissionOutcomeUnknown must record shared hold-off for Pool B'
          );
          const manualB2 = await eng1.performPoolAction('pool-b', 'harvest_now');
          assert.equal(manualB2.ok, false);
          assert.equal(withdrawCallsB, 1, 'Immediate manual retry on Pool B must be suppressed');

          // Restart simulation: brand-new OrchestratorEngine hydrates hold-offs from pending-self-delegations.json
          eng1.dispose();
          const eng2 = new OrchestratorEngine();
          try {
            const restartedPoolA = makeActivePool('pool-a', 'Pool Alpha', poolAddrA, delgAddrA, 500);
            const restartedPoolB = makeActivePool('pool-b', 'Pool Beta', poolAddrB, delgAddrB, 300);
            wireEngineForE2e(eng2, [restartedPoolA, restartedPoolB]);
            const ap2 = (eng2 as unknown as { mainnetAutopilotService: AutopilotTestView })
              .mainnetAutopilotService;
            assert.ok(
              ap2.getAmbiguousHarvestHoldoffRemainingSec(poolAddrA) !== null,
              'Pool A harvest hold-off must persist across ML-PoolOps restart'
            );
            assert.ok(
              ap2.getAmbiguousHarvestHoldoffRemainingSec(poolAddrB) !== null,
              'Pool B manual harvest hold-off must persist across ML-PoolOps restart'
            );
            assert.ok(
              ap2.getAmbiguousSweepHoldoffRemainingSec() !== null,
              'Sweep Mode hold-off must persist across ML-PoolOps restart'
            );

            await ap2.stepMainnetAutopilot();
            assert.equal(withdrawCallsA, 1, 'Post-restart autopilot tick must NOT replay Pool A withdrawal');
            assert.equal(withdrawCallsB, 1, 'Post-restart autopilot tick must NOT replay Pool B withdrawal');
            assert.equal(addressSendCalls, 1, 'Post-restart autopilot tick must NOT replay Sweep Mode address_send');
          } finally {
            eng2.dispose();
          }
        } finally {
          eng1.dispose();
          await new Promise<void>((resolve) => mockWalletSrv.close(() => resolve()));
          if (savedOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
          else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = savedOffline;
          if (savedUser === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = savedUser;
          if (savedRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
          else process.env.ML_POOLOPS_DATA_ROOT = savedRoot;
          if (savedWallet === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
          else process.env.MINTLAYER_WALLET_RPC_URL = savedWallet;
          if (savedIndexer === undefined) delete process.env.MINTLAYER_INDEXER_URL;
          else process.env.MINTLAYER_INDEXER_URL = savedIndexer;
        }
      }

      results.push({
        suite: 'V150-14 Core v1.5.3 PR #2201 SubmissionOutcomeUnknown & Reconnect Non-Replay Safety',
        detail:
          'Verified Core v1.5.3 SubmissionOutcomeUnknown tx_id extraction, upstream WS disconnect classification, deterministic rejection exclusion, HotWalletRpcService ambiguousTransport/ambiguousTxId propagation, and E2E multi-tick + restart-persisted non-replay hold-offs across Auto-Harvest, Sweep Mode address_send, and manual harvest_now.',
      });
    }

    // =========================================================================
    // SUITE 15: Core v1.5.3 Ambiguous Harvest Hold-Off Cross-Step Isolation
    //           (Auto-Trim Step 2b, OVERSATURATED_HOLD Step 1 & Fallback,
    //            Auto-Fill Step 3b + revalidateTarget, Manual Unstake/Top-Up/Decomm)
    // =========================================================================
    {
      const isoUserDir = path.join(tempRoot, 'v153-holdoff-cross-step-user');
      const isoDataDir = path.join(tempRoot, 'v153-holdoff-cross-step-data');
      fs.mkdirSync(isoUserDir, { recursive: true });
      fs.mkdirSync(isoDataDir, { recursive: true });

      const makeAddr = (hrp: 'mtc' | 'mpool' | 'mdelg', b: number): string => {
        if (hrp === 'mtc') {
          const p = new Uint8Array(21);
          p[0] = 0x01;
          p.fill(b, 1);
          return encodeBech32m('mtc', p);
        }
        return encodeBech32m(hrp, new Uint8Array(32).fill(b));
      };
      const mainWalletAddr = makeAddr('mtc', 0x61);
      const coldVaultAddr = makeAddr('mtc', 0x62);
      const stagingAddr = makeAddr('mtc', 0x63);
      const poolAddrC = makeAddr('mpool', 0x71);
      const delgAddrC = makeAddr('mdelg', 0x81);
      const poolAddrD = makeAddr('mpool', 0x72);
      const delgAddrD = makeAddr('mdelg', 0x82);
      const poolAddrE = makeAddr('mpool', 0x73);
      const delgAddrE = makeAddr('mdelg', 0x83);

      const txIdAmbC = 'aa'.repeat(32);
      const txIdAmbD = 'bb'.repeat(32);
      const txIdAmbE = 'cc'.repeat(32);
      const txIdClearedC = 'dd'.repeat(32);

      let withdrawCallsC = 0;
      let withdrawCallsD = 0;
      let withdrawCallsE = 0;
      let sweepCallsC = 0;
      let sweepCallsD = 0;
      let stakeCallsE = 0;
      let decommRequestCalls = 0;
      let allowClearWithdrawC = false;
      let includePoolE = false;

      const mockWalletSrv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => {
          raw += c.toString('utf8');
        });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}') as {
            id?: unknown;
            method?: string;
            params?: Record<string, unknown>;
          };
          const id = parsed.id ?? 1;
          const method = parsed.method || '';
          const params = parsed.params || {};
          const replyJson = (payload: Record<string, unknown>) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
          };

          if (method === 'wallet_info') {
            return replyJson({ result: { wallet_id: 'test-wallet-s15', account_names: ['default'] } });
          }
          if (method === 'address_show') {
            return replyJson({ result: [[0, stagingAddr]] });
          }
          if (method === 'account_balance') {
            return replyJson({
              result: {
                coins: { atoms: '250000000000000', decimal: '2500' },
              },
            });
          }
          if (method === 'staking_status') {
            return replyJson({ result: 'Staking' });
          }
          if (method === 'delegation_list_ids') {
            const delgs = [
              {
                pool_id: poolAddrC,
                delegation_id: delgAddrC,
                balance: { atoms: '56050000000000000', decimal: '560500' },
              },
              {
                pool_id: poolAddrD,
                delegation_id: delgAddrD,
                balance: { atoms: '59050000000000000', decimal: '590500' },
              },
            ];
            if (includePoolE) {
              delgs.push({
                pool_id: poolAddrE,
                delegation_id: delgAddrE,
                balance: { atoms: '4050000000000000', decimal: '40500' },
              });
            }
            return replyJson({ result: delgs });
          }
          if (method === 'staking_list_pools') {
            const pools = [
              {
                pool_id: poolAddrC,
                pledge: { atoms: '4000000000000000', decimal: '40000' },
                staker_balance: { atoms: '4000000000000000', decimal: '40000' },
                balance: { atoms: '60050000000000000', decimal: '600500' },
                height: 820100,
                block_timestamp: 1798801000,
                vrf_public_key: 'mvrfpk1testc',
                decommission_key: coldVaultAddr,
                staker: stagingAddr,
                margin_ratio_per_thousand: '0%',
                cost_per_block: { atoms: '0', decimal: '0' },
              },
              {
                pool_id: poolAddrD,
                pledge: { atoms: '4000000000000000', decimal: '40000' },
                staker_balance: { atoms: '4000000000000000', decimal: '40000' },
                balance: { atoms: '63050000000000000', decimal: '630500' },
                height: 820101,
                block_timestamp: 1798801120,
                vrf_public_key: 'mvrfpk1testd',
                decommission_key: coldVaultAddr,
                staker: stagingAddr,
                margin_ratio_per_thousand: '0%',
                cost_per_block: { atoms: '0', decimal: '0' },
              },
            ];
            if (includePoolE) {
              pools.push({
                pool_id: poolAddrE,
                pledge: { atoms: '4000000000000000', decimal: '40000' },
                staker_balance: { atoms: '4000000000000000', decimal: '40000' },
                balance: { atoms: '8050000000000000', decimal: '80500' },
                height: 820102,
                block_timestamp: 1798801240,
                vrf_public_key: 'mvrfpk1teste',
                decommission_key: coldVaultAddr,
                staker: stagingAddr,
                margin_ratio_per_thousand: '0%',
                cost_per_block: { atoms: '0', decimal: '0' },
              });
            }
            return replyJson({ result: pools });
          }
          if (method === 'delegation_withdraw') {
            const delgId = String(params.delegation_id || '');
            if (delgId === delgAddrC) {
              withdrawCallsC += 1;
              if (allowClearWithdrawC) {
                return replyJson({ result: { tx_id: txIdClearedC } });
              }
              return replyJson({
                error: {
                  code: -1,
                  message: `RPC error: Submission outcome unknown for transaction ${txIdAmbC}; check its status before retrying`,
                },
              });
            }
            if (delgId === delgAddrD) {
              withdrawCallsD += 1;
              return replyJson({
                error: {
                  code: -1,
                  message: `RPC error: Submission outcome unknown for transaction ${txIdAmbD}; check its status before retrying`,
                },
              });
            }
            if (delgId === delgAddrE) {
              withdrawCallsE += 1;
              return replyJson({
                error: {
                  code: -1,
                  message: `RPC error: Submission outcome unknown for transaction ${txIdAmbE}; check its status before retrying`,
                },
              });
            }
          }
          if (method === 'staking_sweep_delegation') {
            const delgId = String(params.delegation_id || '');
            if (delgId === delgAddrC) sweepCallsC += 1;
            if (delgId === delgAddrD) sweepCallsD += 1;
            return replyJson({ result: { tx_id: 'ee'.repeat(32) } });
          }
          if (method === 'delegation_stake') {
            const delgId = String(params.delegation_id || '');
            if (delgId === delgAddrE) stakeCallsE += 1;
            return replyJson({ result: { tx_id: 'ff'.repeat(32) } });
          }
          if (method === 'staking_decommission_pool_request' || method === 'staking_decommission_pool') {
            decommRequestCalls += 1;
            return replyJson({ result: { tx_id: '99'.repeat(32) } });
          }
          return replyJson({ result: null });
        });
      });
      await new Promise<void>((resolve) => mockWalletSrv.listen(0, '127.0.0.1', resolve));
      const mockWalletPort = (mockWalletSrv.address() as { port: number }).port;

      const savedOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      const savedUser = process.env.ML_POOLOPS_USER_DATA_DIR;
      const savedRoot = process.env.ML_POOLOPS_DATA_ROOT;
      const savedWallet = process.env.MINTLAYER_WALLET_RPC_URL;
      const savedIndexer = process.env.MINTLAYER_INDEXER_URL;
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
      process.env.ML_POOLOPS_USER_DATA_DIR = isoUserDir;
      process.env.ML_POOLOPS_DATA_ROOT = isoDataDir;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${mockWalletPort}`;
      process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

      const nowIso = new Date().toISOString();
      const makePool = (opts: {
        id: string;
        label: string;
        poolAddress: string;
        delegationId: string;
        state: 'STAKING_ACTIVE' | 'OVERSATURATED_HOLD';
        stakedMl: number;
        pendingRewardsMl: number;
        totalStakeMl: number;
        saturationPct: number;
        oversaturationThresholdPct: number;
        expiredHold?: boolean;
      }): StakingPool =>
        ({
          id: opts.id,
          label: opts.label,
          poolAddress: opts.poolAddress,
          state: opts.state,
          pledgeMl: 40_000,
          initialPledgeMl: 40_000,
          externalDelegatedMl: 0,
          delegatorCount: 1,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: coldVaultAddr,
          totalStakeMl: opts.totalStakeMl,
          saturationPct: opts.saturationPct,
          saturationCapMl: 599_990.8,
          oversaturationThresholdPct: opts.oversaturationThresholdPct,
          lastSaturationConfirmedAtMs: Date.now(),
          blocksSigned: 25,
          blocksSigned24h: 2,
          blocksSigned7d: 10,
          blocksSigned30d: 25,
          totalRewardsMl: opts.pendingRewardsMl,
          rewardPerBlockMl: 10,
          apyPct: 6.5,
          createdAt: nowIso,
          holdPolicy: { type: 'days', days: 1 },
          oversaturatedSinceWallMs: opts.expiredHold ? Date.now() - 2 * 86_400_000 : null,
          oversaturationDeadlineMs: opts.expiredHold ? Date.now() - 60_000 : null,
          holdRemainingSeconds: opts.expiredHold ? 0 : null,
          unbondingStartHeight: null,
          unbondingBlocksRemaining: 0,
          unbondingTotalBlocks: 7200,
          selfDelegation: {
            enabled: true,
            delegationId: opts.delegationId,
            stakedMl: opts.stakedMl,
            pendingRewardsMl: opts.pendingRewardsMl,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
        }) as unknown as StakingPool;

      type CrossStepAutopilotView = {
        stepMainnetAutopilot: () => Promise<void>;
        autoTrimExcessSelfDelegationUnlocked: (opts?: {
          rescuePoolIds?: ReadonlySet<string>;
        }) => Promise<{
          ok: boolean;
          trimmedCount: number;
          confirmedUnrescuableRescuePoolIds: string[];
          skippedReason?: string;
        }>;
        autoFillExistingPoolsUnlocked: () => Promise<{
          ok: boolean;
          stakedMl?: number;
          skippedReason?: string;
        }>;
        getAmbiguousHarvestHoldoffRemainingSec: (poolAddress: string, nowMs?: number) => number | null;
        recordAmbiguousHarvestHoldoff: (poolAddress: string, nowMs?: number) => void;
        ambiguousHarvestHoldoffUntilByPool: Map<string, number>;
      };

      const eng = new OrchestratorEngine();
      try {
        // Pool C: STAKING_ACTIVE, above 95% Auto-Trim cap (~570k ML) with 500 ML pending rewards
        const poolC = makePool({
          id: 'pool-c',
          label: 'Pool Charlie (Auto-Trim Above Cap)',
          poolAddress: poolAddrC,
          delegationId: delgAddrC,
          state: 'STAKING_ACTIVE',
          stakedMl: 560_000,
          pendingRewardsMl: 500,
          totalStakeMl: 600_500,
          saturationPct: 100.08,
          oversaturationThresholdPct: 105,
        });
        // Pool D: Expiring OVERSATURATED_HOLD with Auto-Trim rescue enabled and 500 ML pending rewards
        const poolD = makePool({
          id: 'pool-d',
          label: 'Pool Delta (Expiring Oversat Hold)',
          poolAddress: poolAddrD,
          delegationId: delgAddrD,
          state: 'OVERSATURATED_HOLD',
          stakedMl: 590_000,
          pendingRewardsMl: 500,
          totalStakeMl: 630_500,
          saturationPct: 105.08,
          oversaturationThresholdPct: 100,
          expiredHold: true,
        });
        // Pool E: STAKING_ACTIVE under cap (Auto-Fill target)
        const poolE = makePool({
          id: 'pool-e',
          label: 'Pool Echo (Auto-Fill Target)',
          poolAddress: poolAddrE,
          delegationId: delgAddrE,
          state: 'STAKING_ACTIVE',
          stakedMl: 40_000,
          pendingRewardsMl: 500,
          totalStakeMl: 80_500,
          saturationPct: 13.4,
          oversaturationThresholdPct: 100,
        });

        const st = (eng as unknown as { state: OrchestratorState }).state;
        st.mode = 'mainnet';
        st.autopilotEnabled = true;
        st.vault.mainWalletDepositAddress = mainWalletAddr;
        st.vault.coldDecommissionAddress = coldVaultAddr;
        st.sharedNodeDaemon.walletRpcBindAddress = `127.0.0.1:${mockWalletPort}`;
        st.sharedNodeDaemon.syncProgressPct = 100;
        st.liveDaemonWallet.daemonReachable = true;
        st.liveDaemonWallet.walletOpen = true;
        st.liveDaemonWallet.walletLocked = false;
        st.liveDaemonWallet.confirmedSpendableMl = 2500;
        st.liveDaemonWallet.primaryDepositAddress = stagingAddr;
        st.rewardStrategy.mode = 'auto_fill_pools';
        st.rewardStrategy.autoFillPoolSelection = 'selected_pool';
        st.rewardStrategy.autoFillTargetPoolId = poolE.id;
        st.rewardStrategy.autoFillTargetSaturationPct = 95;
        st.rewardStrategy.autoTrimExcessSelfDelegationEnabled = true;
        st.rewardStrategy.autoTrimThresholdMl = 1_000;
        st.rewardStrategy.autoAdjustWithPrice = false;
        st.rewardStrategy.harvestThresholdMl = 100;
        st.rewardStrategy.sweepThresholdMl = 100;
        st.pools = [poolC, poolD];
        (eng as unknown as { setWalletLockState: (s: 'unlocked' | 'locked' | 'unknown') => void }).setWalletLockState(
          'unlocked'
        );
        (eng as unknown as { confirmedSpendableAtoms: bigint }).confirmedSpendableAtoms =
          2_500n * 100_000_000_000n;

        const ap = (eng as unknown as { mainnetAutopilotService: CrossStepAutopilotView })
          .mainnetAutopilotService;

        // 1) Tick 1: Step 1 queues expiring Pool D for Auto-Trim rescue; Step 2 Auto-Harvest hits
        //    Core v1.5.3 SubmissionOutcomeUnknown on BOTH Pool C and Pool D; Step 2b MUST NOT replay
        //    delegation_withdraw/staking_sweep_delegation AND MUST NOT cold-decommission Pool D!
        await ap.stepMainnetAutopilot();

        assert.equal(
          withdrawCallsC,
          1,
          'Step 2b Auto-Trim must NOT replay delegation_withdraw on the same tick after Step 2 SubmissionOutcomeUnknown (Pool C)'
        );
        assert.equal(
          withdrawCallsD,
          1,
          'Step 2b Auto-Trim rescue must NOT replay delegation_withdraw on the same tick after Step 2 SubmissionOutcomeUnknown (Pool D)'
        );
        assert.equal(sweepCallsC, 0, 'Step 2b must NOT dispatch staking_sweep_delegation on Pool C');
        assert.equal(sweepCallsD, 0, 'Step 2b must NOT dispatch staking_sweep_delegation on Pool D');
        assert.equal(
          decommRequestCalls,
          0,
          'Step 2b fallback must NOT cold-decommission expiring Pool D while ambiguous harvest hold-off is active'
        );
        assert.equal(
          poolD.state,
          'OVERSATURATED_HOLD',
          'Expiring Pool D must remain in OVERSATURATED_HOLD instead of transitioning to DECOMMISSIONING'
        );
        assert.equal(
          st.pendingColdDecommissionRequest,
          null,
          'No cold decommission request may be queued for Pool D during ambiguous harvest hold-off'
        );
        assert.equal(
          Object.keys(st.pendingColdDecommissionRequests || {}).length,
          0,
          'No cold decommission requests map entry may be queued for Pool D during ambiguous harvest hold-off'
        );
        assert.ok(
          !poolC.selfDelegation.pendingHarvestTxId && !poolD.selfDelegation.pendingHarvestTxId,
          'Ambiguous hold-off must protect Step 2b even without pendingHarvestTxId set'
        );
        assert.ok(
          !poolC.selfDelegation.pendingUnstakeTxId && !poolD.selfDelegation.pendingUnstakeTxId,
          'Step 2b Auto-Trim must NOT have fired or set pendingUnstakeTxId on Pool C or Pool D'
        );
        assert.ok(
          ap.getAmbiguousHarvestHoldoffRemainingSec(poolAddrC) !== null &&
            ap.getAmbiguousHarvestHoldoffRemainingSec(poolAddrD) !== null,
          'Ambiguous harvest hold-off must remain active for both Pool C and Pool D'
        );

        // 2) Direct Auto-Trim rescue check: must NEVER mark Pool D as confirmedUnrescuableRescuePoolIds
        const directTrimRes = await ap.autoTrimExcessSelfDelegationUnlocked({
          rescuePoolIds: new Set([poolD.id]),
        });
        assert.equal(directTrimRes.trimmedCount, 0, 'Direct Auto-Trim must trim 0 pools under hold-off');
        assert.deepEqual(
          directTrimRes.confirmedUnrescuableRescuePoolIds,
          [],
          'Auto-Trim must NEVER mark a pool with an active ambiguous harvest hold-off as confirmedUnrescuableRescuePoolIds'
        );

        // 3) Tick 2 (hold-off ALREADY active at Step 1): Step 1 hasInFlightHarvest must defer fail-closed
        await ap.stepMainnetAutopilot();
        assert.equal(withdrawCallsC, 1, 'Tick 2 must NOT replay Pool C withdrawal');
        assert.equal(withdrawCallsD, 1, 'Tick 2 must NOT replay Pool D withdrawal');
        assert.equal(decommRequestCalls, 0, 'Tick 2 Step 1 must defer expiring Pool D without cold-decommissioning');
        assert.equal(poolD.state, 'OVERSATURATED_HOLD');
        assert.ok(
          st.auditLogs.some((l) => l.summary.includes('Core v1.5.3 harvest hold-off active')),
          'Tick 2 Step 1 deferral log must reflect Core v1.5.3 harvest hold-off'
        );

        // 4) Step 3b Auto-Fill must NOT race delegation_stake onto Pool E while ambiguous harvest hold-off is active
        includePoolE = true;
        st.pools = [poolC, poolD, poolE];
        const manualHarvestE = await eng.performPoolAction(poolE.id, 'harvest_now');
        assert.equal(manualHarvestE.ok, false, 'Manual harvest_now on Pool E triggers SubmissionOutcomeUnknown');
        assert.equal(withdrawCallsE, 1);
        assert.ok(
          ap.getAmbiguousHarvestHoldoffRemainingSec(poolAddrE) !== null,
          'Pool E must now have an active ambiguous harvest hold-off'
        );

        await ap.stepMainnetAutopilot();
        assert.equal(
          stakeCallsE,
          0,
          'Step 3b Auto-Fill must NOT dispatch delegation_stake onto Pool E while ambiguous harvest hold-off is active'
        );
        const directFillRes = await ap.autoFillExistingPoolsUnlocked();
        assert.equal(
          directFillRes.skippedReason,
          'target_harvest_in_flight',
          'Direct Auto-Fill must skip with target_harvest_in_flight while ambiguous harvest hold-off is active'
        );
        assert.equal(stakeCallsE, 0);

        // 4b) Verify revalidateTarget inside autoFillExistingPoolsUnlocked also aborts if hold-off appears mid-call
        ap.ambiguousHarvestHoldoffUntilByPool.delete(poolAddrE);
        const origProbe = (eng as unknown as { probeLiveDaemonWallet: () => Promise<void> })
          .probeLiveDaemonWallet;
        (eng as unknown as { probeLiveDaemonWallet: () => Promise<void> }).probeLiveDaemonWallet = async () => {
          await origProbe.call(eng);
          ap.recordAmbiguousHarvestHoldoff(poolAddrE);
        };
        try {
          const midFlightFillRes = await ap.autoFillExistingPoolsUnlocked();
          assert.equal(
            midFlightFillRes.skippedReason,
            'state_changed',
            'Auto-Fill revalidateTarget must abort if ambiguous harvest hold-off activates mid-call'
          );
          assert.equal(stakeCallsE, 0, 'Mid-call hold-off must prevent delegation_stake');
        } finally {
          (eng as unknown as { probeLiveDaemonWallet: () => Promise<void> }).probeLiveDaemonWallet = origProbe;
        }

        // 5) Manual unstakePoolSelfDelegation (partial & full), manual topUpPoolSelfDelegation, and
        //    manual Cold Decommission must ALL reject while hold-off is active
        const manualUnstakePartialBlocked = await eng.unstakePoolSelfDelegation(poolC.id, {
          mode: 'partial',
          amountMl: 500,
          destination: 'staging_wallet',
        });
        assert.equal(
          manualUnstakePartialBlocked.ok,
          false,
          'Manual partial unstakePoolSelfDelegation must be blocked while ambiguous harvest hold-off is active'
        );
        assert.ok(
          (manualUnstakePartialBlocked.error || '').includes('Core v1.5.3 non-replay hold-off'),
          'Manual partial unstake rejection must explain Core v1.5.3 non-replay hold-off'
        );
        assert.equal(withdrawCallsC, 1, 'Blocked manual partial unstake must NOT call delegation_withdraw');

        const manualUnstakeFullBlocked = await eng.unstakePoolSelfDelegation(poolC.id, {
          mode: 'full',
          destination: 'staging_wallet',
        });
        assert.equal(
          manualUnstakeFullBlocked.ok,
          false,
          'Manual full unstakePoolSelfDelegation must be blocked while ambiguous harvest hold-off is active'
        );
        assert.ok(
          (manualUnstakeFullBlocked.error || '').includes('Core v1.5.3 non-replay hold-off'),
          'Manual full unstake rejection must explain Core v1.5.3 non-replay hold-off'
        );
        assert.equal(sweepCallsC, 0, 'Blocked manual full unstake must NOT call staking_sweep_delegation');

        const manualTopUpBlocked = await eng.topUpPoolSelfDelegation(poolE.id, 100);
        assert.equal(
          manualTopUpBlocked.ok,
          false,
          'Manual topUpPoolSelfDelegation must be blocked while ambiguous harvest hold-off is active'
        );
        assert.ok(
          (manualTopUpBlocked.error || '').includes('Core v1.5.3 non-replay hold-off'),
          'Manual top-up rejection must explain Core v1.5.3 non-replay hold-off'
        );
        assert.equal(stakeCallsE, 0);

        const manualDecommBlocked = await eng.performPoolAction(poolD.id, 'decommission_permanent');
        assert.equal(
          manualDecommBlocked.ok,
          false,
          'Manual decommission must be blocked while ambiguous harvest hold-off is active'
        );
        assert.ok(
          (manualDecommBlocked.error || '').includes('Core v1.5.3 non-replay hold-off'),
          'Manual decommission rejection must explain Core v1.5.3 non-replay hold-off'
        );
        assert.equal(decommRequestCalls, 0);

        // 6) Once the 10-minute hold-off expires, manual unstakePoolSelfDelegation proceeds cleanly!
        ap.ambiguousHarvestHoldoffUntilByPool.set(poolAddrC, Date.now() - 1_000);
        allowClearWithdrawC = true;
        assert.equal(
          ap.getAmbiguousHarvestHoldoffRemainingSec(poolAddrC),
          null,
          'Expired hold-off must clear cleanly'
        );
        const manualUnstakeAfterClear = await eng.unstakePoolSelfDelegation(poolC.id, {
          mode: 'partial',
          amountMl: 500,
          destination: 'staging_wallet',
        });
        assert.equal(
          manualUnstakeAfterClear.ok,
          true,
          `Manual unstakePoolSelfDelegation must succeed after hold-off expires: ${manualUnstakeAfterClear.error || ''}`
        );
        assert.equal(withdrawCallsC, 2, 'Manual unstake after hold-off clears must dispatch delegation_withdraw');
      } finally {
        eng.dispose();
        await new Promise<void>((resolve) => mockWalletSrv.close(() => resolve()));
        if (savedOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
        else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = savedOffline;
        if (savedUser === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
        else process.env.ML_POOLOPS_USER_DATA_DIR = savedUser;
        if (savedRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
        else process.env.ML_POOLOPS_DATA_ROOT = savedRoot;
        if (savedWallet === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = savedWallet;
        if (savedIndexer === undefined) delete process.env.MINTLAYER_INDEXER_URL;
        else process.env.MINTLAYER_INDEXER_URL = savedIndexer;
      }

      results.push({
        suite: 'V150-15 Core v1.5.3 Ambiguous Harvest Hold-Off Cross-Step Isolation',
        detail:
          'Verified same-tick Step 2 -> Step 2b Auto-Trim non-replay on above-cap active and expiring OVERSATURATED_HOLD pools, Step 1 & Step 2b Cold-Decommission fail-closed deferral (zero confirmedUnrescuableRescuePoolIds leakage), Step 3b Auto-Fill + revalidateTarget non-race, and manual unstakePoolSelfDelegation / topUpPoolSelfDelegation / decommission gating + post-expiry recovery.',
      });
    }

    // =========================================================================
    // SUITE 16: Core v1.5.3 Ambiguous Decommission Hold-Off, Deferred Sweep
    //           Guard, Sweep-to-AutoFill Isolation & Post-Restart Hold Boot
    // =========================================================================
    {
      const s16UserDir = path.join(tempRoot, 'v153-s16-user');
      const s16DataDir = path.join(tempRoot, 'v153-s16-data');
      fs.mkdirSync(s16UserDir, { recursive: true });
      fs.mkdirSync(s16DataDir, { recursive: true });

      const makeAddr = (hrp: 'mtc' | 'mpool' | 'mdelg', b: number): string => {
        if (hrp === 'mtc') {
          const p = new Uint8Array(21);
          p[0] = 0x01;
          p.fill(b, 1);
          return encodeBech32m('mtc', p);
        }
        return encodeBech32m(hrp, new Uint8Array(32).fill(b));
      };
      const mainWalletAddr = makeAddr('mtc', 0x91);
      const hotDecommAddr = makeAddr('mtc', 0x92);
      const coldVaultAddr = makeAddr('mtc', 0x93);
      const poolHotAddr = makeAddr('mpool', 0xa1);
      const delgHotAddr = makeAddr('mdelg', 0xb1);
      const poolHoldRestartAddr = makeAddr('mpool', 0xa2);
      const delgHoldRestartAddr = makeAddr('mdelg', 0xb2);
      const poolFillTargetAddr = makeAddr('mpool', 0xa3);
      const delgFillTargetAddr = makeAddr('mdelg', 0xb3);

      const txIdAmbDecomm = '12'.repeat(32);
      const txIdClearedDecomm = '34'.repeat(32);
      const txIdSweepOk = '56'.repeat(32);

      let decommHotCalls = 0;
      let allowClearDecommHot = false;
      let includeHotDelg = false;
      let withdrawCallsS16 = 0;
      let sweepCallsS16 = 0;
      let stakeCallsS16 = 0;
      let decommColdReqCallsS16 = 0;

      const mockWalletSrv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => {
          raw += c.toString('utf8');
        });
        req.on('end', () => {
          const parsed = JSON.parse(raw || '{}') as {
            id?: unknown;
            method?: string;
            params?: Record<string, unknown>;
          };
          const id = parsed.id ?? 1;
          const method = parsed.method || '';
          const params = parsed.params || {};
          const replyJson = (payload: Record<string, unknown>) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
          };

          if (method === 'wallet_info') {
            return replyJson({ result: { wallet_id: 'test-wallet-s16', account_names: ['default'] } });
          }
          if (method === 'address_show') {
            return replyJson({ result: [{ index: 0, address: hotDecommAddr }] });
          }
          if (method === 'account_balance') {
            return replyJson({
              result: { coins: { atoms: '250000000000000', decimal: '2500' } },
            });
          }
          if (method === 'staking_status') {
            return replyJson({ result: 'Staking' });
          }
          if (method === 'delegation_list_ids') {
            const delgs = [
              {
                pool_id: poolHoldRestartAddr,
                delegation_id: delgHoldRestartAddr,
                balance: { atoms: '59050000000000000', decimal: '590500' },
              },
              {
                pool_id: poolFillTargetAddr,
                delegation_id: delgFillTargetAddr,
                balance: { atoms: '4000000000000000', decimal: '40000' },
              },
            ];
            if (includeHotDelg) {
              delgs.unshift({
                pool_id: poolHotAddr,
                delegation_id: delgHotAddr,
                balance: { atoms: '50000000000000', decimal: '500' },
              });
            }
            return replyJson({ result: delgs });
          }
          if (method === 'staking_list_pools') {
            return replyJson({
              result: [
                {
                  pool_id: poolHotAddr,
                  pledge: { atoms: '4000000000000000', decimal: '40000' },
                  staker_balance: { atoms: '4000000000000000', decimal: '40000' },
                  balance: { atoms: '63000000000000000', decimal: '630000' },
                  height: 820200,
                  block_timestamp: 1798802000,
                  vrf_public_key: 'mvrfpk1s16hot',
                  decommission_key: hotDecommAddr,
                  staker: hotDecommAddr,
                  margin_ratio_per_thousand: '0%',
                  cost_per_block: { atoms: '0', decimal: '0' },
                },
                {
                  pool_id: poolHoldRestartAddr,
                  pledge: { atoms: '4000000000000000', decimal: '40000' },
                  staker_balance: { atoms: '4000000000000000', decimal: '40000' },
                  balance: { atoms: '63050000000000000', decimal: '630500' },
                  height: 820201,
                  block_timestamp: 1798802120,
                  vrf_public_key: 'mvrfpk1s16hold',
                  decommission_key: coldVaultAddr,
                  staker: hotDecommAddr,
                  margin_ratio_per_thousand: '0%',
                  cost_per_block: { atoms: '0', decimal: '0' },
                },
                {
                  pool_id: poolFillTargetAddr,
                  pledge: { atoms: '4000000000000000', decimal: '40000' },
                  staker_balance: { atoms: '4000000000000000', decimal: '40000' },
                  balance: { atoms: '8000000000000000', decimal: '80000' },
                  height: 820202,
                  block_timestamp: 1798802240,
                  vrf_public_key: 'mvrfpk1s16fill',
                  decommission_key: coldVaultAddr,
                  staker: hotDecommAddr,
                  margin_ratio_per_thousand: '0%',
                  cost_per_block: { atoms: '0', decimal: '0' },
                },
              ],
            });
          }
          if (method === 'staking_decommission_pool') {
            decommHotCalls += 1;
            if (allowClearDecommHot) {
              return replyJson({ result: { tx_id: txIdClearedDecomm } });
            }
            return replyJson({
              error: {
                code: -1,
                message: `RPC error: Submission outcome unknown for transaction ${txIdAmbDecomm}; check its status before retrying`,
              },
            });
          }
          if (method === 'staking_decommission_pool_request') {
            decommColdReqCallsS16 += 1;
            return replyJson({ result: { transaction: '00' } });
          }
          if (method === 'delegation_withdraw') {
            withdrawCallsS16 += 1;
            return replyJson({ result: { tx_id: '78'.repeat(32) } });
          }
          if (method === 'staking_sweep_delegation') {
            sweepCallsS16 += 1;
            return replyJson({ result: { tx_id: txIdSweepOk } });
          }
          if (method === 'delegation_stake') {
            stakeCallsS16 += 1;
            return replyJson({ result: { tx_id: '9a'.repeat(32) } });
          }
          return replyJson({ result: null });
        });
      });
      await new Promise<void>((resolve) => mockWalletSrv.listen(0, '127.0.0.1', resolve));
      const mockWalletPort = (mockWalletSrv.address() as { port: number }).port;

      const savedOffline = process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
      const savedUser = process.env.ML_POOLOPS_USER_DATA_DIR;
      const savedRoot = process.env.ML_POOLOPS_DATA_ROOT;
      const savedWallet = process.env.MINTLAYER_WALLET_RPC_URL;
      const savedIndexer = process.env.MINTLAYER_INDEXER_URL;
      process.env.ML_POOLOPS_OFFLINE_TEST_MODE = '1';
      process.env.ML_POOLOPS_USER_DATA_DIR = s16UserDir;
      process.env.ML_POOLOPS_DATA_ROOT = s16DataDir;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${mockWalletPort}`;
      process.env.MINTLAYER_INDEXER_URL = 'http://127.0.0.1:1';

      const nowIso = new Date().toISOString();
      const makeS16Pool = (opts: {
        id: string;
        label: string;
        poolAddress: string;
        delegationId: string;
        coldDecommissionAddress: string;
        state: 'STAKING_ACTIVE' | 'OVERSATURATED_HOLD' | 'UNBONDING_LOCK';
        selfEnabled: boolean;
        stakedMl: number;
        pendingRewardsMl: number;
        totalStakeMl: number;
        saturationPct: number;
        expiredHold?: boolean;
      }): StakingPool =>
        ({
          id: opts.id,
          label: opts.label,
          poolAddress: opts.poolAddress,
          state: opts.state,
          pledgeMl: 40_000,
          initialPledgeMl: 40_000,
          externalDelegatedMl: Math.max(0, opts.totalStakeMl - 40_000 - opts.stakedMl - opts.pendingRewardsMl),
          delegatorCount: 2,
          costPerBlockMl: 0,
          marginRatioPct: 0,
          coldDecommissionAddress: opts.coldDecommissionAddress,
          totalStakeMl: opts.totalStakeMl,
          saturationPct: opts.saturationPct,
          saturationCapMl: 599_990.8,
          oversaturationThresholdPct: 100,
          lastSaturationConfirmedAtMs: Date.now(),
          blocksSigned: 15,
          blocksSigned24h: 1,
          blocksSigned7d: 5,
          blocksSigned30d: 15,
          totalRewardsMl: opts.pendingRewardsMl,
          rewardPerBlockMl: 10,
          apyPct: 6.5,
          createdAt: nowIso,
          holdPolicy: { type: 'days', days: 1 },
          oversaturatedSinceWallMs: opts.expiredHold ? Date.now() - 2 * 86_400_000 : null,
          oversaturationDeadlineMs: opts.expiredHold ? Date.now() - 60_000 : null,
          holdRemainingSeconds: opts.expiredHold ? 0 : null,
          unbondingStartHeight: opts.state === 'UNBONDING_LOCK' ? 820200 : null,
          unbondingBlocksRemaining: opts.state === 'UNBONDING_LOCK' ? 7200 : 0,
          unbondingTotalBlocks: 7200,
          selfDelegation: {
            enabled: opts.selfEnabled,
            delegationId: opts.delegationId,
            stakedMl: opts.stakedMl,
            pendingRewardsMl: opts.pendingRewardsMl,
            totalHarvestedMl: 0,
            lastHarvestAt: null,
          },
        }) as unknown as StakingPool;

      type S16AutopilotView = {
        stepMainnetAutopilot: () => Promise<void>;
        autoFillExistingPoolsUnlocked: () => Promise<{
          ok: boolean;
          stakedMl?: number;
          skippedReason?: string;
        }>;
        getAmbiguousHarvestHoldoffRemainingSec: (poolAddress: string, nowMs?: number) => number | null;
        recordAmbiguousHarvestHoldoff: (poolAddress: string, nowMs?: number) => void;
        getAmbiguousDecommissionHoldoffRemainingSec: (poolAddress: string, nowMs?: number) => number | null;
        recordAmbiguousDecommissionHoldoff: (poolAddress: string, nowMs?: number) => void;
        getAmbiguousSweepHoldoffRemainingSec: (nowMs?: number) => number | null;
        recordAmbiguousSweepHoldoff: (nowMs?: number) => void;
        ambiguousHarvestHoldoffUntilByPool: Map<string, number>;
        ambiguousDecommissionHoldoffUntilByPool: Map<string, number>;
        ambiguousSweepHoldoffUntilMs: number | null;
      };
      type S16ColdDecommView = {
        executeDeferredSelfDelegationSweepForPool: (
          pool: StakingPool,
          reasonPrefix?: string,
          opts?: { skipProbe?: boolean }
        ) => Promise<boolean>;
      };

      const wireS16 = (eng: OrchestratorEngine, pools: StakingPool[], autoTrimEnabled: boolean) => {
        const st = (eng as unknown as { state: OrchestratorState }).state;
        st.mode = 'mainnet';
        st.autopilotEnabled = true;
        st.vault.mainWalletDepositAddress = mainWalletAddr;
        st.vault.coldDecommissionAddress = coldVaultAddr;
        st.sharedNodeDaemon.walletRpcBindAddress = `127.0.0.1:${mockWalletPort}`;
        st.sharedNodeDaemon.syncProgressPct = 100;
        st.liveDaemonWallet.daemonReachable = true;
        st.liveDaemonWallet.walletOpen = true;
        st.liveDaemonWallet.walletLocked = false;
        st.liveDaemonWallet.confirmedSpendableMl = 2500;
        st.liveDaemonWallet.primaryDepositAddress = hotDecommAddr;
        st.rewardStrategy.mode = 'auto_fill_pools';
        st.rewardStrategy.autoFillPoolSelection = 'selected_pool';
        st.rewardStrategy.autoFillTargetPoolId = 'pool-fill-s16';
        st.rewardStrategy.autoFillTargetSaturationPct = 95;
        st.rewardStrategy.autoTrimExcessSelfDelegationEnabled = autoTrimEnabled;
        st.rewardStrategy.autoTrimThresholdMl = 1_000;
        st.rewardStrategy.autoAdjustWithPrice = false;
        st.rewardStrategy.harvestThresholdMl = 100;
        st.rewardStrategy.sweepThresholdMl = 100;
        st.pools = pools;
        (eng as unknown as { setWalletLockState: (s: 'unlocked' | 'locked' | 'unknown') => void }).setWalletLockState(
          'unlocked'
        );
        (eng as unknown as { confirmedSpendableAtoms: bigint }).confirmedSpendableAtoms =
          2_500n * 100_000_000_000n;
      };

      const eng1 = new OrchestratorEngine();
      try {
        // 16a) Expiring hot-decomm pool hits SubmissionOutcomeUnknown on staking_decommission_pool
        const poolHot = makeS16Pool({
          id: 'pool-hot-s16',
          label: 'Pool Hotel (Hot Decomm)',
          poolAddress: poolHotAddr,
          delegationId: delgHotAddr,
          coldDecommissionAddress: hotDecommAddr,
          state: 'OVERSATURATED_HOLD',
          selfEnabled: false,
          stakedMl: 0,
          pendingRewardsMl: 0,
          totalStakeMl: 630_000,
          saturationPct: 105.0,
          expiredHold: true,
        });
        wireS16(eng1, [poolHot], false);
        const ap1 = (eng1 as unknown as { mainnetAutopilotService: S16AutopilotView })
          .mainnetAutopilotService;
        const cd1 = (eng1 as unknown as { coldDecommissionService: S16ColdDecommView })
          .coldDecommissionService;

        await ap1.stepMainnetAutopilot();
        assert.equal(decommHotCalls, 1, 'Tick 1 must invoke staking_decommission_pool once');
        assert.equal(poolHot.state, 'OVERSATURATED_HOLD', 'Pool must stay in OVERSATURATED_HOLD on unknown outcome');
        assert.ok(
          ap1.getAmbiguousDecommissionHoldoffRemainingSec(poolHotAddr) !== null,
          'Ambiguous decommission hold-off must be active after Core v1.5.3 SubmissionOutcomeUnknown'
        );
        assert.ok(
          (eng1 as unknown as { state: OrchestratorState }).state.auditLogs.some((l) =>
            l.detail.includes(txIdAmbDecomm)
          ),
          'Audit log must surface Core v1.5.3 ambiguous staking_decommission_pool tx_id'
        );

        // Tick 2 MUST NOT replay staking_decommission_pool!
        await ap1.stepMainnetAutopilot();
        assert.equal(
          decommHotCalls,
          1,
          'Tick 2 must NOT replay staking_decommission_pool while Core v1.5.3 decommission hold-off is active'
        );
        assert.ok(
          (eng1 as unknown as { state: OrchestratorState }).state.auditLogs.some((l) =>
            l.summary.includes('Core v1.5.3 decommission hold-off active')
          ),
          'Tick 2 deferral log must explain Core v1.5.3 decommission hold-off'
        );

        // Manual decommission, harvest, unstake, top-up, and deferred sweep must ALL reject/defer during decomm hold-off
        includeHotDelg = true;
        poolHot.selfDelegation.enabled = true;
        poolHot.selfDelegation.stakedMl = 400;
        poolHot.selfDelegation.pendingRewardsMl = 100;
        const decommRetryBlocked = await eng1.performPoolAction(poolHot.id, 'decommission_permanent');
        assert.equal(decommRetryBlocked.ok, false);
        assert.ok((decommRetryBlocked.error || '').includes('Core v1.5.3 non-replay hold-off'));
        assert.equal(decommHotCalls, 1);

        const harvestBlockedByDecomm = await eng1.performPoolAction(poolHot.id, 'harvest_now');
        assert.equal(harvestBlockedByDecomm.ok, false);
        assert.ok((harvestBlockedByDecomm.error || '').includes('Core v1.5.3 non-replay hold-off'));
        assert.equal(withdrawCallsS16, 0);

        const unstakeBlockedByDecomm = await eng1.unstakePoolSelfDelegation(poolHot.id, {
          mode: 'partial',
          amountMl: 100,
          destination: 'staging_wallet',
        });
        assert.equal(unstakeBlockedByDecomm.ok, false);
        assert.ok((unstakeBlockedByDecomm.error || '').includes('Core v1.5.3 non-replay hold-off'));

        const topUpBlockedByDecomm = await eng1.topUpPoolSelfDelegation(poolHot.id, 100);
        assert.equal(topUpBlockedByDecomm.ok, false);
        assert.ok((topUpBlockedByDecomm.error || '').includes('Core v1.5.3 non-replay hold-off'));
        assert.equal(stakeCallsS16, 0);

        // 16b) Direct test of ColdDecommissionService.executeDeferredSelfDelegationSweepForPool
        //      under active ambiguous decommission AND harvest hold-offs, then clean recovery once cleared
        const deferredDuringDecomm = await cd1.executeDeferredSelfDelegationSweepForPool(
          poolHot,
          'Post-decommission',
          { skipProbe: true }
        );
        assert.equal(
          deferredDuringDecomm,
          false,
          'executeDeferredSelfDelegationSweepForPool must return false during ambiguous decommission hold-off'
        );
        assert.equal(sweepCallsS16, 0);

        ap1.ambiguousDecommissionHoldoffUntilByPool.delete(poolHotAddr);
        ap1.recordAmbiguousHarvestHoldoff(poolHotAddr);
        const deferredDuringHarvest = await cd1.executeDeferredSelfDelegationSweepForPool(
          poolHot,
          'Post-decommission',
          { skipProbe: true }
        );
        assert.equal(
          deferredDuringHarvest,
          false,
          'executeDeferredSelfDelegationSweepForPool must return false during ambiguous harvest hold-off'
        );
        assert.equal(sweepCallsS16, 0);

        ap1.ambiguousHarvestHoldoffUntilByPool.delete(poolHotAddr);
        const executedAfterClear = await cd1.executeDeferredSelfDelegationSweepForPool(
          poolHot,
          'Post-decommission',
          { skipProbe: true }
        );
        assert.equal(
          executedAfterClear,
          true,
          'executeDeferredSelfDelegationSweepForPool must execute once hold-offs clear'
        );
        assert.equal(sweepCallsS16, 1);

        // 16c) Sweep hold-off must block Step 3b Auto-Fill when user switches to auto_fill_pools
        const poolFill = makeS16Pool({
          id: 'pool-fill-s16',
          label: 'Pool Foxtrot (Fill Target)',
          poolAddress: poolFillTargetAddr,
          delegationId: delgFillTargetAddr,
          coldDecommissionAddress: coldVaultAddr,
          state: 'STAKING_ACTIVE',
          selfEnabled: true,
          stakedMl: 40_000,
          pendingRewardsMl: 0,
          totalStakeMl: 80_000,
          saturationPct: 13.33,
        });
        (eng1 as unknown as { state: OrchestratorState }).state.pools = [poolFill];
        ap1.recordAmbiguousSweepHoldoff();
        const fillBlockedBySweep = await ap1.autoFillExistingPoolsUnlocked();
        assert.equal(
          fillBlockedBySweep.skippedReason,
          'ambiguous_sweep_holdoff',
          'Step 3b Auto-Fill must defer while an ambiguous Staging Reserve sweep hold-off is active'
        );
        assert.equal(stakeCallsS16, 0);
        ap1.ambiguousSweepHoldoffUntilMs = null;

        // 16d) Persist BOTH ambiguousDecommissionHoldoff (poolHotAddr) AND ambiguousHarvestHoldoff
        //      (poolHoldRestartAddr) across restart and verify immediate post-boot stepMainnetAutopilot()
        //      defers BOTH expiring OVERSATURATED_HOLD pools fail-closed with 0 RPC replays!
        includeHotDelg = false;
        ap1.recordAmbiguousDecommissionHoldoff(poolHotAddr);
        ap1.recordAmbiguousHarvestHoldoff(poolHoldRestartAddr);
        eng1.dispose();

        const eng2 = new OrchestratorEngine();
        try {
          const restartedHot = makeS16Pool({
            id: 'pool-hot-s16',
            label: 'Pool Hotel (Hot Decomm)',
            poolAddress: poolHotAddr,
            delegationId: delgHotAddr,
            coldDecommissionAddress: hotDecommAddr,
            state: 'OVERSATURATED_HOLD',
            selfEnabled: false,
            stakedMl: 0,
            pendingRewardsMl: 0,
            totalStakeMl: 630_000,
            saturationPct: 105.0,
            expiredHold: true,
          });
          const restartedHold = makeS16Pool({
            id: 'pool-hold-s16',
            label: 'Pool Golf (Restart Hold)',
            poolAddress: poolHoldRestartAddr,
            delegationId: delgHoldRestartAddr,
            coldDecommissionAddress: coldVaultAddr,
            state: 'OVERSATURATED_HOLD',
            selfEnabled: true,
            stakedMl: 590_000,
            pendingRewardsMl: 500,
            totalStakeMl: 630_500,
            saturationPct: 105.08,
            expiredHold: true,
          });
          wireS16(eng2, [restartedHot, restartedHold], true);
          const ap2 = (eng2 as unknown as { mainnetAutopilotService: S16AutopilotView })
            .mainnetAutopilotService;

          assert.ok(
            ap2.getAmbiguousDecommissionHoldoffRemainingSec(poolHotAddr) !== null,
            'ambiguousDecommissionHoldoff must hydrate across process restart'
          );
          assert.ok(
            ap2.getAmbiguousHarvestHoldoffRemainingSec(poolHoldRestartAddr) !== null,
            'ambiguousHarvestHoldoff must hydrate across process restart'
          );

          await ap2.stepMainnetAutopilot();
          assert.equal(decommHotCalls, 1, 'Post-restart boot tick must NOT replay staking_decommission_pool');
          assert.equal(withdrawCallsS16, 0, 'Post-restart boot tick must NOT replay delegation_withdraw');
          assert.equal(decommColdReqCallsS16, 0, 'Post-restart boot tick must NOT cold-decommission pool under harvest hold-off');
          assert.equal(restartedHot.state, 'OVERSATURATED_HOLD');
          assert.equal(restartedHold.state, 'OVERSATURATED_HOLD');

          // Once decommission hold-off expires, hot decommission proceeds cleanly!
          ap2.ambiguousDecommissionHoldoffUntilByPool.set(poolHotAddr, Date.now() - 1_000);
          allowClearDecommHot = true;
          assert.equal(ap2.getAmbiguousDecommissionHoldoffRemainingSec(poolHotAddr), null);
          const decommAfterClear = await eng2.performPoolAction(restartedHot.id, 'decommission_permanent');
          assert.equal(
            decommAfterClear.ok,
            true,
            `Hot decommission must succeed after hold-off expires: ${decommAfterClear.error || ''}`
          );
          assert.equal(decommHotCalls, 2);
          assert.equal(restartedHot.state, 'UNBONDING_LOCK');
        } finally {
          eng2.dispose();
        }
      } finally {
        eng1.dispose();
        await new Promise<void>((resolve) => mockWalletSrv.close(() => resolve()));
        if (savedOffline === undefined) delete process.env.ML_POOLOPS_OFFLINE_TEST_MODE;
        else process.env.ML_POOLOPS_OFFLINE_TEST_MODE = savedOffline;
        if (savedUser === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
        else process.env.ML_POOLOPS_USER_DATA_DIR = savedUser;
        if (savedRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
        else process.env.ML_POOLOPS_DATA_ROOT = savedRoot;
        if (savedWallet === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
        else process.env.MINTLAYER_WALLET_RPC_URL = savedWallet;
        if (savedIndexer === undefined) delete process.env.MINTLAYER_INDEXER_URL;
        else process.env.MINTLAYER_INDEXER_URL = savedIndexer;
      }

      results.push({
        suite: 'V150-16 Core v1.5.3 Ambiguous Decommission Hold-Off, Deferred Sweep Guard, Sweep-to-AutoFill & Restart Boot',
        detail:
          'Verified persisted ambiguousDecommissionHoldoff non-replay on staking_decommission_pool (Step 1/2/2b/3b + manual actions + restart persistence + post-expiry recovery), direct executeDeferredSelfDelegationSweepForPool hold-off gating, Sweep->AutoFill isolation, and post-restart expiring OVERSATURATED_HOLD harvest hold-off boot deferral.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Mintlayer Core v1.5.x (v1.5.3) Compat Suite: ALL PASSED');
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
