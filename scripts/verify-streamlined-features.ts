import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PoolOpsCompanionService } from '../src/server/companionInterop.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { PcResourceGuard } from '../src/server/pcResourceGuard.ts';
import { StakingSafeguardsManager } from '../src/server/stakingSafeguards.ts';

function walkCodeFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('dist')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkCodeFiles(full));
    } else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripCommentsAndBlank(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
}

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

async function runStreamlinedAcceptanceSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-streamlined-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'default-user-data');

    // -------------------------------------------------------------------------
    // SUITE 1: R1/R2 Feature-Removal & Codebase Hygiene Verification
    // -------------------------------------------------------------------------
    {
      const deletedBackendModules = [
        'src/server/vaultCrypto.ts',
        'src/server/backupGuard.ts',
        'src/server/vpnNetworkGuard.ts',
        'src/server/socks5HttpsClient.ts',
        'src/server/alertNotifier.ts',
        'src/server/binaryIntegrityGuard.ts',
        'src/server/walletSpendCanaryGuard.ts',
        'src/server/shareabilityScanner.ts',
        'src/server/fullStackUpdateEngine.ts',
        'src/server/componentUpdateRegistry.ts',
      ];
      const deletedFrontendModules = [
        'src/components/FleetTopology3D.tsx',
        'src/components/ProfitOptimizer.tsx',
        'src/components/OversaturationRules.tsx',
        'src/components/PcVpnProtection.tsx',
        'src/components/PcResourceGuardCard.tsx',
        'src/components/StakingSafeguardsCard.tsx',
        'src/components/StartupControllerCard.tsx',
        'src/components/ConfigSyncCard.tsx',
        'src/components/FullStackUpdateCard.tsx',
        'src/components/WindowsDesktopCard.tsx',
        'src/components/MaintenanceWindowPanel.tsx',
        'src/components/HoverHelpProvider.tsx',
        'src/components/NoviceTerm.tsx',
        'src/components/UserGuide.tsx',
        'src/lib/hoverHelpData.ts',
      ];
      for (const rel of [...deletedBackendModules, ...deletedFrontendModules]) {
        assert.equal(
          fs.existsSync(path.join(repoRoot, rel)),
          false,
          `Removed module must not exist on disk: ${rel}`
        );
      }

      const activeCodeFiles = [
        ...walkCodeFiles(path.join(repoRoot, 'src')),
        ...walkCodeFiles(path.join(repoRoot, 'electron')),
        path.join(repoRoot, 'server.ts'),
      ];
      const forbiddenActivePatterns: Array<{ label: string; regex: RegExp }> = [
        { label: 'three import', regex: /['"]three['"]/ },
        { label: 'FleetTopology3D', regex: /\bFleetTopology3D\b/ },
        { label: 'vpnNetworkGuard', regex: /\bvpnNetworkGuard\b/i },
        { label: 'socks5HttpsClient', regex: /\bsocks5HttpsClient\b/i },
        { label: 'alertNotifier', regex: /\balertNotifier\b/i },
        { label: 'vaultCrypto', regex: /\bvaultCrypto\b/i },
        { label: 'SIMULATION_WORDLIST', regex: /\bSIMULATION_WORDLIST\b/ },
        { label: 'backupGuard', regex: /\bbackupGuard\b/i },
        { label: 'binaryIntegrityGuard', regex: /\bbinaryIntegrityGuard\b/i },
        { label: 'walletSpendCanaryGuard', regex: /\bwalletSpendCanaryGuard\b/i },
        { label: 'shareabilityScanner', regex: /\bshareabilityScanner\b/i },
        { label: 'fullStackUpdateEngine', regex: /\bfullStackUpdateEngine\b/i },
        { label: 'componentUpdateRegistry', regex: /\bcomponentUpdateRegistry\b/i },
        { label: 'hudSecurity', regex: /\bhudSecurity\b/ },
        { label: 'setContentProtection', regex: /\bsetContentProtection\b/ },
        { label: 'removed HUD lock IPC', regex: /ml-desktop:(?:set-content-protection|get-hud-security|sync-hud-security|hud-lock-requested)/ },
        { label: 'HoverHelpProvider', regex: /\bHoverHelpProvider\b/ },
        { label: 'NoviceTerm', regex: /\bNoviceTerm\b/ },
        { label: 'UserGuide', regex: /\bUserGuide\b/ },
        { label: 'ProfitOptimizer', regex: /\bProfitOptimizer\b/ },
        { label: 'OversaturationRules', regex: /\bOversaturationRules\b/ },
        { label: 'external VPN CLI binary', regex: /(?:tailscale|wireguard|expressvpn)\.exe/i },
      ];

      for (const file of activeCodeFiles) {
        const stripped = stripCommentsAndBlank(fs.readFileSync(file, 'utf8'));
        const rel = path.relative(repoRoot, file);
        for (const check of forbiddenActivePatterns) {
          assert.equal(
            check.regex.test(stripped),
            false,
            `Forbidden removed symbol (${check.label}) found in active code ${rel}`
          );
        }
      }

      const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      assert.equal(pkgJson.dependencies?.three, undefined, 'three must be removed from dependencies');
      assert.equal(pkgJson.devDependencies?.['@types/three'], undefined, '@types/three must be removed from devDependencies');

      const userDataStoreSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'server', 'userDataStore.ts'),
        'utf8'
      );
      assert.equal(
        userDataStoreSrc.includes('vault.mlvault'),
        false,
        'src/server/userDataStore.ts must not contain stale vault.mlvault wording'
      );

      results.push({
        suite: 'R1/R2 Feature Removal & Zero-Bloat Codebase Scan',
        detail:
          'Confirmed all 25 deleted bloat modules are absent, 0 active references to three/VPN/alerts/HUD-lock/vaultCrypto/parallel-help/redundant tabs remain, and three/@types/three removed from package.json.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: R1/R3 Live Server Black-Box HTTP Tests (Mainnet-Only, DaemonManager & Bloat Removal)
    // -------------------------------------------------------------------------
    {
      const port = await getFreeLoopbackPort();
      const desktopToken = crypto.randomBytes(32).toString('hex');
      const distDir = path.join(tempRoot, 'mock-dist');
      const liveUserData = path.join(tempRoot, 'live-http-user-data');
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>ML-PoolOps</title>', 'utf8');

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

        // 2a. Default boot state is paused Mainnet with zero seeded simulation pools/tax rows/sweeps
        const bootRes = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: authHeaders });
        assert.equal(bootRes.status, 200);
        const bootState = (await bootRes.json()) as {
          mode: string;
          autopilotEnabled: boolean;
          pools: unknown[];
          taxLedger: unknown[];
          rewardStrategy: { totalSweptToMainWalletMl: number; launchBehavior: string };
          vault: { stagingVaultBalanceMl: number };
        };
        assert.equal(bootState.mode, 'mainnet', 'Default boot mode must be mainnet');
        assert.equal(bootState.autopilotEnabled, false, 'Default boot autopilotEnabled must be false');
        assert.equal(bootState.pools.length, 0, 'Default Mainnet boot must have 0 seeded pools');
        assert.equal(bootState.taxLedger.length, 0, 'Default Mainnet boot must have 0 seeded tax rows');
        assert.equal(bootState.rewardStrategy.totalSweptToMainWalletMl, 0, 'Default totalSweptToMainWalletMl must be 0');
        assert.equal(bootState.vault.stagingVaultBalanceMl, 0, 'Default stagingVaultBalanceMl must be 0');
        assert.equal(bootState.rewardStrategy.launchBehavior, 'manual_hold');

        // 2b. Removed simulation routes must return HTTP 404; removed simulation pool actions return 400
        for (const removedSimRoute of [
          { path: '/api/mode', body: { mode: 'simulation' } },
          { path: '/api/vault/deposit', body: { amountMl: 5000 } },
          { path: '/api/sim-speed', body: { speed: 100 } },
        ]) {
          const res = await fetch(`http://127.0.0.1:${port}${removedSimRoute.path}`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(removedSimRoute.body),
          });
          assert.equal(
            res.status,
            404,
            `Removed simulation route ${removedSimRoute.path} must return 404 (got ${res.status})`
          );
        }
        for (const simAction of ['simulate_surge', 'simulate_outflow']) {
          const res = await fetch(`http://127.0.0.1:${port}/api/pools/pool-1/action`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ action: simAction }),
          });
          assert.equal(
            res.status,
            400,
            `Removed simulation action ${simAction} must return 400 (got ${res.status})`
          );
        }

        // Normal Mainnet reward-strategy update must return 200
        const normalRewardRes = await fetch(`http://127.0.0.1:${port}/api/reward-strategy`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ sweepThresholdMl: 10 }),
        });
        assert.equal(
          normalRewardRes.status,
          200,
          `Normal Mainnet POST /api/reward-strategy must return 200 (got ${normalRewardRes.status})`
        );

        // 2c. Removed bloat endpoints must return HTTP 404
        for (const removedRoute of [
          { method: 'GET', path: '/api/vpn-guard/status' },
          { method: 'GET', path: '/api/alerts/config' },
          { method: 'POST', path: '/api/hud-security/config' },
          { method: 'GET', path: '/api/security/backup-guard' },
          { method: 'POST', path: '/api/vault/spot-check' },
          { method: 'GET', path: '/api/updates/status' },
        ]) {
          const res = await fetch(`http://127.0.0.1:${port}${removedRoute.path}`, {
            method: removedRoute.method,
            headers: authHeaders,
            ...(removedRoute.method === 'POST' ? { body: JSON.stringify({}) } : {}),
          });
          assert.equal(
            res.status,
            404,
            `Removed route ${removedRoute.method} ${removedRoute.path} must return 404 (got ${res.status})`
          );
        }

        // 2d. POST /api/autopilot { enabled: true } in Mainnet returns HTTP 409 when pre-flight checks fail
        const autoRejectRes = await fetch(`http://127.0.0.1:${port}/api/autopilot`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ enabled: true }),
        });
        assert.equal(
          autoRejectRes.status,
          409,
          'POST /api/autopilot { enabled: true } must return 409 when Mainnet custody/pre-flight checks fail'
        );

        // 2e. In-App DaemonManager status & dismiss-unlock-notice routes return 200 with truthful Mainnet state
        const daemonStatusRes = await fetch(`http://127.0.0.1:${port}/api/daemons/status`, {
          headers: authHeaders,
        });
        assert.equal(daemonStatusRes.status, 200, 'GET /api/daemons/status must return 200');
        const daemonStatusBody = (await daemonStatusRes.json()) as {
          ok: boolean;
          daemonManager: {
            status: string;
            installed: boolean;
            desiredRunning: boolean;
            binDir: string;
          };
        };
        assert.equal(daemonStatusBody.ok, true);
        assert.equal(typeof daemonStatusBody.daemonManager.status, 'string');
        assert.equal(typeof daemonStatusBody.daemonManager.installed, 'boolean');
        assert.equal(typeof daemonStatusBody.daemonManager.desiredRunning, 'boolean');
        assert.ok(daemonStatusBody.daemonManager.binDir.length > 0, 'daemonManager.binDir must be populated');

        const dismissUnlockRes = await fetch(
          `http://127.0.0.1:${port}/api/daemons/dismiss-unlock-notice`,
          {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({}),
          }
        );
        assert.equal(dismissUnlockRes.status, 200, 'POST /api/daemons/dismiss-unlock-notice must return 200');
        const postDismissState = (await dismissUnlockRes.json()) as {
          mode: string;
          daemonManager?: { walletNeedsUnlockNotice: boolean };
        };
        assert.equal(postDismissState.mode, 'mainnet');
        assert.equal(postDismissState.daemonManager?.walletNeedsUnlockNotice, false);

        // Also test POST /api/daemons/start (rejects cleanly when binaries not installed) and POST /api/daemons/stop (200)
        const startMissingRes = await fetch(`http://127.0.0.1:${port}/api/daemons/start`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(
          startMissingRes.status,
          200,
          'POST /api/daemons/start must return 200 with immediate transitional state'
        );
        const startMissingState = (await startMissingRes.json()) as {
          daemonManager?: { status: string };
        };
        assert.ok(
          startMissingState.daemonManager?.status === 'starting_node' ||
            startMissingState.daemonManager?.status === 'error',
          `POST /api/daemons/start should immediately report starting_node or error (got ${startMissingState.daemonManager?.status})`
        );

        const stopDaemonsRes = await fetch(`http://127.0.0.1:${port}/api/daemons/stop`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(stopDaemonsRes.status, 200, 'POST /api/daemons/stop must return 200');

        // 2g. VPN compatibility: Companion health & loopback exposure audit succeed over 127.0.0.1 without any VPN presence detection
        const pairRes = await fetch(`http://127.0.0.1:${port}/api/companion/pair-code`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(pairRes.status, 200);
        const { pairCode } = (await pairRes.json()) as { pairCode: string };
        const exchRes = await fetch(`http://127.0.0.1:${port}/api/poolops/v1/pair/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: pairCode }),
        });
        assert.equal(exchRes.status, 200);
        const { token: companionToken } = (await exchRes.json()) as { token: string };
        const compHealthRes = await fetch(`http://127.0.0.1:${port}/api/poolops/v1/health`, {
          headers: { Authorization: `Bearer ${companionToken}` },
        });
        assert.equal(compHealthRes.status, 200, 'Companion /api/poolops/v1/health must work without VPN presence detection');

        const exposureRes = await fetch(`http://127.0.0.1:${port}/api/safeguards/exposure-audit`, {
          headers: authHeaders,
        });
        assert.equal(exposureRes.status, 200, 'Host loopback exposure audit route must return 200');
      } finally {
        try {
          serverProc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }

      results.push({
        suite: 'R1/R2/R3 Live Server Black-Box Integration (Mainnet-Only, DaemonManager, 404/409 Gates & VPN-Agnostic Health)',
        detail:
          'Verified Mainnet-only boot (0 pools/tax/swept, autopilot=false), 404 removed simulation/bloat routes, 409 autopilot custody gate, /api/daemons/* routes, and VPN-agnostic Companion + exposure-audit.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: R1/R2 Essential Silent PoS Health Checks & VPN-Agnostic Companion Discovery
    // -------------------------------------------------------------------------
    {
      process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'suite3-user-data');
      const engine = new OrchestratorEngine();
      const companion = new PoolOpsCompanionService(engine, 0);
      try {
        // Companion os.networkInterfaces() discovery works cleanly without VPN CLI tools
        const pairingInfo = await companion.getPairingInfo();
        assert.ok(Array.isArray(pairingInfo.detectedBaseUrls), 'Companion detectedBaseUrls must be an array');
        for (const item of pairingInfo.detectedBaseUrls) {
          assert.ok(
            item.url.startsWith('https://') || item.url.startsWith('http://127.0.0.1'),
            `Detected companion URL must be HTTPS or loopback (got ${item.url})`
          );
        }

        // Essential silent PoS health checks preserved
        const preFlightIds = engine.getState().preFlightChecks.map((c) => c.id);
        assert.deepEqual(preFlightIds, [
          'core-compat',
          'chain-sync',
          'ntp-clock',
          'peer-firewall',
          'ssd-space',
          'host-loopback',
          'bech32-addresses',
        ]);

        // PcResourceGuard Low-Disk Brake + hardware scaling preserved (without thermal/SMART/Windows Update bloat)
        const resourceGuard = new PcResourceGuard(
          () => {},
          () => ({ activePoolCount: 1, isHeavySyncing: false }),
          () => {}
        );
        resourceGuard.triggerDrill('low_disk_emergency_brake');
        assert.equal(resourceGuard.getState().lowDiskBrake.emergencyBrakeActive, true);
        resourceGuard.triggerDrill('normal');
        assert.equal(resourceGuard.getState().lowDiskBrake.emergencyBrakeActive, false);
        resourceGuard.dispose();

        // StakingSafeguardsManager SNTP + exposure audit preserved
        const safeguards = new StakingSafeguardsManager(
          () => {},
          () => ({
            peerCount: 8,
            isNodeSynced: true,
            lockedUnbondingPoolCount: 0,
            stagingVaultBalanceMl: 0,
            unitLabel: 'ML',
            blockHeight: 800_000,
            effectiveMlUsdPrice: 0.085,
            mode: 'mainnet',
            liveWalletRpcConnected: true,
          })
        );
        const exposure = await safeguards.runHostExposureAudit();
        assert.equal(
          Array.isArray(exposure.exposedRpcSockets),
          true,
          'hostExposureAudit must return exposedRpcSockets array'
        );
        assert.equal(
          exposure.exposedRpcSockets.length,
          0,
          'No non-loopback Mintlayer RPC sockets should be exposed on test host'
        );
      } finally {
        companion.dispose();
        engine.dispose();
      }

      results.push({
        suite: 'R1/R2 Essential Silent PoS Health Checks & VPN-Agnostic Companion Discovery',
        detail:
          'Verified 7 streamlined pre-flight checks, Low-Disk Brake, loopback hostExposureAudit, and os.networkInterfaces() Companion URL discovery without VPN CLI probing.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: R1/R3/R4 Streamlined 5-Tab UI, Simple/Advanced Toggle & Packaging Cleanup
    // -------------------------------------------------------------------------
    {
      const typesSrc = fs.readFileSync(path.join(repoRoot, 'src', 'shared', 'types.ts'), 'utf8');
      const appSrc = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      const sysSettingsSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'SystemSettings.tsx'),
        'utf8'
      );
      const mobileCompSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'MobileCompanion.tsx'),
        'utf8'
      );
      const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8');
      const fusesScript = fs.readFileSync(
        path.join(repoRoot, 'scripts', 'apply-electron-fuses.mjs'),
        'utf8'
      );

      assert.ok(
        /export type HudTabId\s*=\s*'overview'\s*\|\s*'wallets'\s*\|\s*'companion'\s*\|\s*'activity'\s*\|\s*'system'/.test(
          typesSrc
        ),
        'HudTabId must define the 5 streamlined tabs'
      );
      for (const tabId of ['overview', 'wallets', 'companion', 'activity', 'system']) {
        assert.ok(
          new RegExp(`id:\\s*'${tabId}'`).test(appSrc),
          `NAV_TABS in App.tsx missing primary tab "${tabId}"`
        );
      }
      assert.ok(
        appSrc.includes('useState(false)') &&
          appSrc.includes('advancedMode') &&
          appSrc.includes('Simple') &&
          appSrc.includes('Advanced'),
        'App.tsx must default advancedMode to false (Simple) and expose Simple | Advanced toggle'
      );
      assert.ok(
        appSrc.includes('MobileCompanion') && mobileCompSrc.includes('export function MobileCompanion'),
        'MobileCompanion must be wired directly into primary navigation'
      );
      assert.equal(
        appSrc.includes('Practice Sandbox') || sysSettingsSrc.includes('Practice Sandbox'),
        false,
        'Practice Sandbox UI must be completely removed'
      );
      assert.ok(
        /Install (&|&amp;) Start Mintlayer Core/.test(sysSettingsSrc) &&
          appSrc.includes('walletNeedsUnlockNotice'),
        '1-click Mintlayer Core install control and post-reboot wallet unlock banner must be present'
      );

      // R4 Packaging cleanup checks
      assert.ok(builderYml.includes('"!node_modules/**/*"'), 'electron-builder.yml must exclude node_modules/**/*');
      assert.ok(
        /electronLanguages:\s*\r?\n\s*-\s*"en-US"/.test(builderYml),
        'electron-builder.yml must trim Chromium locales to en-US'
      );
      for (const fuseCheck of [
        'RunAsNode]: false',
        'EnableNodeOptionsEnvironmentVariable]: false',
        'EnableNodeCliInspectArguments]: false',
        'OnlyLoadAppFromAsar]: true',
        'EnableEmbeddedAsarIntegrityValidation]: true',
        'EnableCookieEncryption]: true',
      ]) {
        assert.ok(fusesScript.includes(fuseCheck), `scripts/apply-electron-fuses.mjs missing ${fuseCheck}`);
      }

      const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
        scripts?: Record<string, string>;
      };
      assert.ok(
        String(pkgJson.scripts?.['build:server'] || '').includes('--minify'),
        'package.json build:server must pass --minify'
      );
      assert.ok(
        String(pkgJson.scripts?.['build:electron'] || '').includes('--minify'),
        'package.json build:electron must pass --minify'
      );

      // Built artifact checks (if dist / dist-server / dist-electron exist)
      assert.equal(
        fs.existsSync(path.join(repoRoot, 'dist', 'src', 'assets')),
        false,
        'dist/src/assets raw unbundled asset copy must NOT exist'
      );
      const distAssetsDir = path.join(repoRoot, 'dist', 'assets');
      if (fs.existsSync(distAssetsDir)) {
        const assetFiles = fs.readdirSync(distAssetsDir);
        assert.equal(
          assetFiles.some((f) => /three|FleetTopology3D/i.test(f)),
          false,
          `dist/assets must not contain any three/FleetTopology3D chunk: ${assetFiles.join(', ')}`
        );
      }
      const distServerPath = path.join(repoRoot, 'dist-server', 'server.mjs');
      if (fs.existsSync(distServerPath)) {
        const serverBundle = fs.readFileSync(distServerPath, 'utf8');
        const maxLineLen = Math.max(...serverBundle.split('\n').map((l) => l.length));
        assert.ok(
          maxLineLen > 50_000,
          `dist-server/server.mjs must be minified (max line length ${maxLineLen})`
        );
        assert.ok(
          Buffer.byteLength(serverBundle, 'utf8') < 2_000_000,
          `dist-server/server.mjs must stay slim (< 2 MB after bloat removal, got ${Buffer.byteLength(serverBundle, 'utf8')} bytes)`
        );
        assert.equal(serverBundle.includes('SIMULATION_WORDLIST'), false);
        assert.equal(serverBundle.includes('vpnNetworkGuard'), false);
      }
      const distElectronPath = path.join(repoRoot, 'dist-electron', 'main.cjs');
      if (fs.existsSync(distElectronPath)) {
        const electronBundle = fs.readFileSync(distElectronPath, 'utf8');
        const maxLineLen = Math.max(...electronBundle.split('\n').map((l) => l.length));
        assert.ok(
          maxLineLen > 50_000,
          `dist-electron/main.cjs must be minified (max line length ${maxLineLen})`
        );
        assert.equal(electronBundle.includes('setContentProtection'), false);
        assert.equal(electronBundle.includes('ml-desktop:set-content-protection'), false);
      }

      results.push({
        suite: 'R1/R3/R4 Streamlined 5-Tab UI, Simple/Advanced Default & Packaging Cleanup',
        detail:
          'Verified 5-tab HudTabId, Simple default (advancedMode=false), MobileCompanion primary nav, 1-click Mintlayer Core controls & removed Practice Sandbox, electron-builder.yml !node_modules + en-US, 6 fuses, absent dist/src/assets, and minified bloat-free bundles.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Streamlined Features Acceptance Suite: ALL PASSED');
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
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock cleanup
    }
  }
}

runStreamlinedAcceptanceSuite().catch((err) => {
  console.error('\n[FAIL] Streamlined features acceptance suite failed:', err);
  process.exit(1);
});
