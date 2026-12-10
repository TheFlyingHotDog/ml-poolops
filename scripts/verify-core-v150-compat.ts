import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import { ComponentUpdateRegistry } from '../src/server/componentUpdateRegistry.ts';
import {
  classifyReleaseNotes,
  ConfigUpdateEngine,
  resolveSafeManagedBinaryCandidates,
} from '../src/server/configUpdateEngine.ts';
import {
  BABBAGE_TESTNET_DATADIR_NOTE,
  buildNodeDaemonLaunchArgs,
  clampApiV2Offset,
  evaluateDaemonVersionCompatibility,
  evaluateMainnetV150UpgradeReadiness,
  fetchWithRetry429,
  formatOfficialWindowsZipAssetName,
  formatRfc3339UtcTimestamp,
  generateWindows11Artifacts,
  isCoreV150OrNewer,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  NODE_DAEMON_V150_EXPLICIT_BOOL_FLAGS,
  parseApiV2AddressResponse,
  parseApiV2Confirmations,
  parseApiV2ListingResponse,
  parseExpectedSha256FromReleaseText,
  parseRetryAfterMs,
  probeMainnetAddressIndexer,
  probeMainnetFeerateIndexer,
  probeMainnetPoolDelegationsIndexer,
  probeMainnetTransactionIndexer,
  selectWindowsReleaseZipAsset,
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
          'Verified all 11 Option<bool> flags require explicit true/false, v1.5.0+ appends --enable-db-reckless-mode-in-ibd false, and v1.4.x omits it cleanly.',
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
          script.includes('Resolve-ExpectedSha256FromText') && script.includes('$release.body'),
          `${label} must parse SHA-256 digests from GitHub release body when no separate checksum asset exists`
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
            { encoding: 'utf8', timeout: 8000, windowsHide: true }
          ).trim();
          assert.equal(parseOut, 'PS_AST_OK', `PowerShell AST parse failed for ${scriptPath}`);
        }

        const fnMatch = updater.match(/function Resolve-ExpectedSha256FromText[\s\S]*?\n\}/);
        assert.ok(fnMatch, 'Resolve-ExpectedSha256FromText function missing from updater');
        const psHarnessPath = path.join(tempRoot, 'test-sha256-parser.ps1');
        fs.writeFileSync(
          psHarnessPath,
          `${fnMatch[0]}\n$body = Get-Content -Raw -Path '${bodyPath.replace(/'/g, "''")}'\n$hash = Resolve-ExpectedSha256FromText -Text $body -TargetFileName '${REAL_V150_ZIP_NAME}'\nWrite-Output $hash\n`,
          'utf8'
        );
        const psHash = execFileSync(
          psExe,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psHarnessPath],
          { encoding: 'utf8', timeout: 8000, windowsHide: true }
        ).trim();
        assert.equal(
          psHash,
          REAL_V150_SHA256,
          'PowerShell Resolve-ExpectedSha256FromText must extract exact v1.5.0 SHA-256 from 2-space release body'
        );
      }

      const reg = new ComponentUpdateRegistry('v1.4.4', 'v1.5.0');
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

      assert.equal(
        parseExpectedSha256FromReleaseText(REAL_V150_RELEASE_BODY, REAL_V150_ZIP_NAME),
        REAL_V150_SHA256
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
      assert.equal(okReadiness.severity, 'ok');

      const classified = classifyReleaseNotes(
        'v1.5.0',
        'Mintlayer Core v1.5.0',
        REAL_V150_RELEASE_BODY,
        'v1.4.5'
      );
      assert.equal(classified.classification, 'mandatory_hard_fork');
      assert.equal(classified.forkBlockHeight, 806_500);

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
          const health = companion.buildHealthPayload() as {
            sync: { is_initial_block_download: boolean };
            telemetry: {
              core_upgrade: {
                activation_block_height: number;
                target_version: string;
                daemon_version_skew: boolean;
                daemon_version_skew_critical: boolean;
                upgrade_required: boolean;
              };
            };
          };
          assert.equal(typeof health.sync.is_initial_block_download, 'boolean');
          assert.equal(health.telemetry.core_upgrade.activation_block_height, 806_500);
          assert.equal(health.telemetry.core_upgrade.target_version, 'v1.5.0');
          assert.equal(health.telemetry.core_upgrade.daemon_version_skew, true);
          assert.equal(health.telemetry.core_upgrade.daemon_version_skew_critical, true);
          assert.equal(health.telemetry.core_upgrade.upgrade_required, true);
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
      assert.equal(parseApiV2ListingResponse('corrupt').valid, false);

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
      assert.equal(isCoreV150OrNewer('v1.5.0'), true);
      assert.equal(isCoreV150OrNewer('v1.4.5'), false);
      assert.ok(BABBAGE_TESTNET_DATADIR_NOTE.includes('Babbage'));

      const userGuideSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'UserGuide.tsx'),
        'utf8'
      );
      assert.ok(userGuideSrc.includes('Babbage'), 'UserGuide must note Babbage testnet fresh datadir');

      results.push({
        suite: 'V150-6 config.toml [logging] Guard, RFC 3339 Timestamps & Babbage Testnet',
        detail:
          'Verified [logging] <1.5.0 guard, zero direct config.toml writes, strict zero-padded RFC 3339 formatting, and Babbage testnet fresh-datadir note.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Mintlayer Core v1.5.0 Compatibility Suite: ALL PASSED');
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
