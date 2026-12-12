import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { BLOCKS_PER_EMISSION_YEAR, getBlockRewardMl } from '../src/shared/blockReward.ts';
import {
  PoolOpsCompanionService,
  computePoolEffectiveApyPercent,
} from '../src/server/companionInterop.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import { runShareabilityScan } from '../src/server/shareabilityScanner.ts';
import { LocalUserDataStore } from '../src/server/userDataStore.ts';

interface CompiledElectronMainExports {
  ALLOWED_AUTO_UPDATE_HOSTS: Set<string>;
  ALLOWED_CHILD_ENV_KEYS: readonly string[];
  resolveDesktopBindHost: (isPackaged: boolean, envBindHost?: string) => string;
  buildEmbeddedServerEnv: (
    sourceEnv: NodeJS.ProcessEnv,
    overrides: Record<string, string | undefined>
  ) => Record<string, string>;
  validateAppUpdateFeedConfig: (yamlContent: string) => {
    ok: boolean;
    provider?: string;
    feedUrl?: string;
    reason?: string;
  };
  verifyRunningBinaryAuthenticodeSignature: (
    exePath?: string,
    isPackagedRuntime?: boolean
  ) => {
    verified: boolean;
    subject?: string;
    reason: string;
  };
  WINDOWS_APP_USER_MODEL_ID: string;
  resolveDesktopIconCandidates: (
    kind: 'window' | 'tray' | 'notification',
    platform?: NodeJS.Platform
  ) => string[];
  resolveDesktopIconPath: (
    kind: 'window' | 'tray' | 'notification',
    platform?: NodeJS.Platform
  ) => string;
}

function loadCompiledElectronMainWithMock(
  repoRoot: string,
  appPathOverride?: string
): CompiledElectronMainExports {
  const compiledPath = path.join(repoRoot, 'dist-electron', 'main.cjs');
  assert.ok(
    fs.existsSync(compiledPath),
    `Compiled Electron main bundle missing at ${compiledPath}. Run "npm run build:electron" first.`
  );

  const req = Module.createRequire(import.meta.url);
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const mockElectron = {
    app: {
      isPackaged: true,
      requestSingleInstanceLock: () => false, // Skip startup hooks cleanly in unit test
      quit: () => {},
      on: () => {},
      whenReady: () => Promise.resolve(),
      getVersion: () => '1.5.2',
      getPath: () => os.tmpdir(),
      getAppPath: () => appPathOverride || repoRoot,
    },
    BrowserWindow: class {},
    clipboard: {},
    ClipboardItem: class {},
    Menu: {},
    nativeImage: {},
    ipcMain: { handle: () => {} },
    powerSaveBlocker: {},
    session: {},
    shell: {},
    Tray: class {},
  };

  delete req.cache[compiledPath];
  modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'electron') {
      return mockElectron;
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return req(compiledPath) as CompiledElectronMainExports;
  } finally {
    modAny._load = origLoad;
  }
}

async function runWave2ElectronHardeningSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-wave2-electron-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;

  try {
    const mainMod = loadCompiledElectronMainWithMock(repoRoot);
    const mainTsSource = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
    const installerNsh = fs.readFileSync(path.join(repoRoot, 'build', 'installer.nsh'), 'utf8');
    const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8');
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
    ) as {
      scripts?: Record<string, string>;
      build?: {
        files?: string[];
        win?: { verifyUpdateCodeSignature?: boolean };
      };
    };
    const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');

    // -------------------------------------------------------------------------
    // SUITE 1: P1-8 Safe Auto-Updater (HTTPS Feed Allowlist, Unsigned Fail-Closed & Packaging Exclusions)
    // -------------------------------------------------------------------------
    {
      // Valid allowlisted feeds
      const validGithub = mainMod.validateAppUpdateFeedConfig(
        'provider: github\nowner: mintlayer\nrepo: ml-poolops\n'
      );
      assert.equal(validGithub.ok, true, validGithub.reason);
      assert.equal(validGithub.feedUrl, 'https://github.com/mintlayer/ml-poolops/releases');

      const validGenericGithub = mainMod.validateAppUpdateFeedConfig(
        'provider: generic\nurl: https://github.com/mintlayer/ml-poolops/releases/latest/download\n'
      );
      assert.equal(validGenericGithub.ok, true, validGenericGithub.reason);

      const validOfficialHost = mainMod.validateAppUpdateFeedConfig(
        'provider: generic\nurl: https://releases.mintlayer.org/ml-poolops/win-x64\n'
      );
      assert.equal(validOfficialHost.ok, true, validOfficialHost.reason);

      // Invalid / hostile feeds MUST be rejected
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: generic\nurl: http://github.com/mintlayer/ml-poolops\n'
        ).ok,
        false,
        'Cleartext http:// auto-update feed must be blocked'
      );
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: generic\nurl: https://attacker.example.com/updates\n'
        ).ok,
        false,
        'Arbitrary third-party host auto-update feed must be blocked'
      );
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: generic\nurl: file:///C:/Users/Public/evil-update\n'
        ).ok,
        false,
        'file:// auto-update feed must be blocked'
      );
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: generic\nurl: https://user:pass@github.com/mintlayer/ml-poolops\n'
        ).ok,
        false,
        'Credentialed auto-update feed URL must be blocked'
      );
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: github\nowner: mintlayer\nrepo: ml-poolops\nhost: evil.github.attacker.com\n'
        ).ok,
        false,
        'Custom GitHub Enterprise host redirection in app-update.yml must be blocked'
      );
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: github\nowner: mintlayer\nrepo: ml-poolops\nprotocol: http\n'
        ).ok,
        false,
        'Non-HTTPS GitHub protocol in app-update.yml must be blocked'
      );
      assert.equal(
        mainMod.validateAppUpdateFeedConfig(
          'provider: generic\nurl: https://github.com/mintlayer/../evil\n'
        ).ok,
        false,
        'Path traversal in auto-update feed URL must be blocked'
      );

      // Authenticode verification must fail closed on unpackaged builds and on unsigned files
      assert.equal(
        mainMod.verifyRunningBinaryAuthenticodeSignature(process.execPath, false).verified,
        false,
        'Unpackaged dev build must fail closed on Authenticode signature check'
      );
      const unsignedDummyExe = path.join(tempRoot, 'unsigned-dummy.exe');
      fs.writeFileSync(unsignedDummyExe, 'MZ-unsigned-test-binary', 'utf8');
      assert.equal(
        mainMod.verifyRunningBinaryAuthenticodeSignature(unsignedDummyExe, true).verified,
        false,
        'Unsigned binary must fail closed on Authenticode signature check'
      );

      // Assert fail-closed defaults inside electron/main.ts
      assert.ok(
        mainTsSource.includes('autoUpdater.autoDownload = false;') &&
          mainTsSource.includes('autoUpdater.autoInstallOnAppQuit = false;'),
        'electron/main.ts must default autoDownload & autoInstallOnAppQuit to false'
      );
      assert.ok(
        mainTsSource.includes('if (!sigCheck.verified)'),
        'electron/main.ts must gate auto-download/install behind Authenticode verification'
      );

      // Packaging config: electron-builder.yml is the single authoritative config (package.json "build" deduplicated)
      assert.ok(
        /verifyUpdateCodeSignature:\s*true/.test(builderYml),
        'electron-builder.yml must enable win.verifyUpdateCodeSignature: true'
      );
      assert.equal(
        pkgJson.build,
        undefined,
        'package.json must not carry a duplicate "build" block (electron-builder.yml is authoritative)'
      );
      assert.ok(
        String(pkgJson.scripts?.['dist:win'] || '').includes('--config electron-builder.yml'),
        'package.json dist:win script must explicitly pass --config electron-builder.yml'
      );
      const requiredExclusions = [
        '!**/*.pem',
        '!**/*.crt',
        '!**/*.p12',
        '!**/*.jks',
        '!**/companion-tls.json',
        '!**/*.key',
        '!**/*.mlvault',
      ];
      for (const pattern of requiredExclusions) {
        assert.ok(
          builderYml.includes(`"${pattern}"`),
          `electron-builder.yml missing packaging exclusion ${pattern}`
        );
      }

      results.push({
        suite: 'P1-8 Safe Auto-Updater (HTTPS Feed Allowlist, Unsigned Fail-Closed & Packaging Exclusions)',
        detail:
          'Verified app-update.yml HTTPS allowlist, unsigned binary fail-closed guard, verifyUpdateCodeSignature=true, and PEM/CRT/P12/JKS/TLS packaging exclusions.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: P1-9 Hardcoded Loopback Bind & Scoped NSIS Firewall Rules
    // -------------------------------------------------------------------------
    {
      assert.equal(mainMod.resolveDesktopBindHost(true, '0.0.0.0'), '127.0.0.1');
      assert.equal(mainMod.resolveDesktopBindHost(true, '192.168.1.50'), '127.0.0.1');
      assert.equal(mainMod.resolveDesktopBindHost(true, '::'), '127.0.0.1');
      assert.equal(mainMod.resolveDesktopBindHost(false, '0.0.0.0'), '127.0.0.1');

      assert.ok(
        /perMachine:\s*true\b/.test(builderYml),
        'electron-builder.yml must set nsis.perMachine: true so NSIS elevates automatically and applies firewall rules without silent non-elevated failure'
      );
      assert.ok(
        /requestedExecutionLevel:\s*asInvoker\b/.test(builderYml),
        'electron-builder.yml must keep win.requestedExecutionLevel: asInvoker so ML-PoolOps.exe runs unprivileged as normal user'
      );
      assert.ok(
        /SetShellVarContext\s+current\b/.test(installerNsh) &&
          /SetShellVarContext\s+all\b/.test(installerNsh) &&
          /StrCpy\s+\$R1\s+"\$LOCALAPPDATA\\ML-PoolOps\\bin\\node-daemon\.exe"/i.test(installerNsh),
        'installer.nsh must resolve $LOCALAPPDATA\\ML-PoolOps\\bin\\node-daemon.exe under SetShellVarContext current before restoring SetShellVarContext all'
      );

      const addRuleLines = installerNsh
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /netsh(?:\.exe)?"?\s+advfirewall\s+firewall\s+add\s+rule/i.test(l));
      assert.ok(addRuleLines.length >= 3, 'installer.nsh must define all 3 scoped inbound firewall rules (TCP 3031, TCP 3001, UDP 41235)');
      for (const line of addRuleLines) {
        assert.ok(
          /"\$SYSDIR\\netsh\.exe"/i.test(line),
          `Elevated installer.nsh must invoke absolute "$SYSDIR\\netsh.exe": ${line}`
        );
        assert.ok(
          !/name="ML-PoolOps"\s/i.test(line),
          `Blanket all-ports "ML-PoolOps" firewall rule must be removed: ${line}`
        );
        const isAllowedTcp = /protocol=TCP/i.test(line) && /localport=(3031|3001)\b/i.test(line);
        const isAllowedUdp = /protocol=UDP/i.test(line) && /localport=41235\b/i.test(line);
        assert.ok(
          isAllowedTcp || isAllowedUdp,
          `Firewall rule must restrict strictly to TCP 3031/3001 or UDP 41235: ${line}`
        );
        assert.ok(
          /program="[^"]+"/i.test(line),
          `Firewall rule must scope program= path: ${line}`
        );
        assert.ok(
          !/program="\$LOCALAPPDATA\\/i.test(line),
          `Elevated perMachine installer must use $R1 (resolved under SetShellVarContext current), not raw $LOCALAPPDATA: ${line}`
        );
        assert.ok(
          /profile=private,domain\b/i.test(line) && !/profile=[^\s]*public/i.test(line),
          `Firewall rule must scope profile=private,domain (never public): ${line}`
        );
      }
      assert.ok(
        addRuleLines.some((l) => /protocol=UDP/i.test(l) && /localport=41235\b/i.test(l)),
        'installer.nsh must include scoped UDP 41235 LAN discovery firewall rule'
      );
      assert.ok(
        installerNsh.includes('delete rule name="ML-PoolOps"'),
        'installer.nsh must clean up legacy blanket "ML-PoolOps" rule on install/uninstall'
      );
      assert.ok(
        installerNsh.includes('delete rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)"'),
        'installer.nsh must clean up UDP 41235 LAN discovery rule on install/uninstall'
      );

      results.push({
        suite: 'P1-9 Hardcoded 127.0.0.1 Bind & Scoped Elevated NSIS Firewall Rules',
        detail:
          'Confirmed packaged HUD unconditionally binds 127.0.0.1, perMachine:true elevates NSIS while app stays asInvoker, and installer.nsh uses "$SYSDIR\\netsh.exe" + SetShellVarContext current for TCP 3031/3001 and UDP 41235 on private,domain.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: P1-10 Scrubbed Embedded Server Child Environment
    // -------------------------------------------------------------------------
    {
      assert.equal(
        mainTsSource.includes('...process.env'),
        false,
        'electron/main.ts must NEVER spread raw ...process.env into child spawn environment'
      );
      assert.ok(
        mainTsSource.includes('utilityProcess.fork('),
        'electron/main.ts must launch the embedded server via utilityProcess.fork() (RunAsNode=false fuse compatibility)'
      );
      assert.equal(
        mainTsSource.includes("ELECTRON_RUN_AS_NODE: '1'"),
        false,
        'electron/main.ts must not set ELECTRON_RUN_AS_NODE: 1 when launching embedded server'
      );
      assert.ok(
        fs.existsSync(path.join(repoRoot, 'scripts', 'apply-electron-fuses.mjs')) &&
          builderYml.includes('afterPack: scripts/apply-electron-fuses.mjs'),
        'electron-builder.yml must wire scripts/apply-electron-fuses.mjs afterPack hook'
      );

      const hostileParentEnv: NodeJS.ProcessEnv = {
        SystemRoot: 'C:\\Windows',
        LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
        TEMP: 'C:\\Temp',
        PATH: 'C:\\Windows\\System32',
        NODE_OPTIONS: '--require C:\\evil\\preload.cjs',
        NODE_EXTRA_CA_CERTS: 'C:\\evil\\rogue-ca.pem',
        SSL_CERT_FILE: 'C:\\evil\\rogue-ca.crt',
        SSL_CERT_DIR: 'C:\\evil\\certs',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        V8_FLAGS: '--expose-gc',
        ELECTRON_ENABLE_INSPECTOR: '1',
        HTTP_PROXY: 'http://attacker:8080',
        HTTPS_PROXY: 'http://attacker:8080',
        ML_DESKTOP_BIND_HOST: '0.0.0.0',
        ARBITRARY_SECRET: 'do-not-forward',
      };

      const childEnv = mainMod.buildEmbeddedServerEnv(hostileParentEnv, {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_ENV: 'production',
        PORT: '3000',
        ML_DESKTOP_BIND_HOST: '127.0.0.1',
        ML_DESKTOP_SESSION_TOKEN: 'a'.repeat(64),
      });

      // Safe OS variables preserved
      assert.equal(childEnv.SystemRoot, 'C:\\Windows');
      assert.equal(childEnv.LOCALAPPDATA, 'C:\\Users\\Test\\AppData\\Local');
      assert.equal(childEnv.TEMP, 'C:\\Temp');
      assert.equal(childEnv.PATH, 'C:\\Windows\\System32');
      // Explicit overrides enforced
      assert.equal(childEnv.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(childEnv.ML_DESKTOP_BIND_HOST, '127.0.0.1');
      assert.equal(childEnv.ML_DESKTOP_SESSION_TOKEN, 'a'.repeat(64));
      // Hostile variables stripped 100%
      for (const forbidden of [
        'NODE_OPTIONS',
        'NODE_EXTRA_CA_CERTS',
        'SSL_CERT_FILE',
        'SSL_CERT_DIR',
        'NODE_TLS_REJECT_UNAUTHORIZED',
        'V8_FLAGS',
        'ELECTRON_ENABLE_INSPECTOR',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ARBITRARY_SECRET',
      ]) {
        assert.equal(
          childEnv[forbidden],
          undefined,
          `Hostile env var ${forbidden} must be stripped from embedded server environment`
        );
      }

      results.push({
        suite: 'P1-10 Scrubbed Embedded Server Child Environment',
        detail:
          'Eliminated ...process.env spread; stripped NODE_OPTIONS, NODE_EXTRA_CA_CERTS, SSL_CERT_FILE, NODE_TLS_REJECT_UNAUTHORIZED, V8_FLAGS, and proxies while preserving allowlisted Windows vars.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: P2-6 Dynamic Companion `/api/poolops/v1/pools` APY & `operator_address`
    // -------------------------------------------------------------------------
    {
      // Unit formula checks across emission eras & predatory pools
      const y1Subsidy = getBlockRewardMl(100_000); // 202 ML
      const y3Subsidy = getBlockRewardMl(700_000); // 113 ML
      assert.equal(y1Subsidy, 202);
      assert.equal(y3Subsidy, 113);

      const expectedY1Healthy = Number(
        (
          ((y1Subsidy * BLOCKS_PER_EMISSION_YEAR) / 200_000_000) *
          100 *
          ((y1Subsidy - 2) / y1Subsidy) *
          (1 - 35 / 1000)
        ).toFixed(2)
      );
      const actualY1Healthy = computePoolEffectiveApyPercent({
        blockSubsidyMl: y1Subsidy,
        costPerBlockMl: 2,
        marginRatioPct: 3.5,
        liveNetworkStakeMl: 200_000_000,
      });
      assert.equal(actualY1Healthy, expectedY1Healthy);

      const actualY3Healthy = computePoolEffectiveApyPercent({
        blockSubsidyMl: y3Subsidy,
        costPerBlockMl: 2,
        marginRatioPct: 3.5,
        liveNetworkStakeMl: 200_000_000,
      });
      assert.ok(
        actualY3Healthy > 0 && actualY3Healthy < actualY1Healthy,
        `Year 3 APY (${actualY3Healthy}%) must dynamically track lower 113 ML/block subsidy vs Year 1 (${actualY1Healthy}%)`
      );

      // Predatory pools (cost >= block subsidy) MUST return 0% APY
      assert.equal(
        computePoolEffectiveApyPercent({
          blockSubsidyMl: 202,
          costPerBlockMl: 202,
          marginRatioPct: 0,
          liveNetworkStakeMl: 200_000_000,
        }),
        0,
        'Predatory pool with cost_per_block == 202 ML must return 0% APY'
      );
      assert.equal(
        computePoolEffectiveApyPercent({
          blockSubsidyMl: 113,
          costPerBlockMl: 200,
          marginRatioPct: 0,
          liveNetworkStakeMl: 200_000_000,
        }),
        0,
        'Predatory pool with cost_per_block > block subsidy must return 0% APY'
      );
      assert.equal(
        computePoolEffectiveApyPercent({
          blockSubsidyMl: 202,
          costPerBlockMl: 2,
          marginRatioPct: 100,
          liveNetworkStakeMl: 200_000_000,
        }),
        0,
        '100% margin pool must return 0% APY'
      );
      assert.equal(
        computePoolEffectiveApyPercent({
          blockSubsidyMl: 202,
          costPerBlockMl: 2,
          marginRatioPct: 3.5,
          liveNetworkStakeMl: 200_000_000,
          isDecommissioned: true,
        }),
        0,
        'Decommissioned pool must return 0% APY'
      );

      // End-to-end CompanionInteropService.buildPoolsPayload() test
      const userDataDir = path.join(tempRoot, 'companion-apy-user-data');
      process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
      process.env.ML_POOLOPS_USER_DATA_DIR = userDataDir;
      const engine = new OrchestratorEngine();
      const companion = new PoolOpsCompanionService(engine, 3000);
      try {
        const mainAddr = generateDeterministicMintlayerAddress('mtc', 'wave2-main-harvest');
        const coldAddr = generateDeterministicMintlayerAddress('mtc', 'wave2-cold-vault');
        assert.equal(engine.updateWalletAddresses(mainAddr, coldAddr).ok, true);

        const st = engine.getState();
        st.simBlockHeight = 700_000; // Year 3 -> 113 ML/block
        st.benchmark.liveNetworkStakeMl = 200_000_000;
        st.pools[0].costPerBlockMl = 2;
        st.pools[0].marginRatioPct = 3.5;
        st.pools[0].yieldDilutionPct = 0;
        // Make Pool #02 predatory (cost 150 ML/block > 113 ML subsidy, 0% margin)
        st.pools[1].costPerBlockMl = 150;
        st.pools[1].marginRatioPct = 0;
        st.pools[1].yieldDilutionPct = 0;

        const payload = companion.buildPoolsPayload() as {
          pools: Array<{
            pool_id: string;
            operator_address: string;
            effective_apy_percent: number;
            health_flags: string[];
          }>;
        };
        assert.ok(payload.pools.length >= 2);
        const healthy = payload.pools[0];
        const predatory = payload.pools[1];

        assert.equal(
          healthy.effective_apy_percent,
          actualY3Healthy,
          `Healthy pool APY should equal dynamic Year-3 formula (${actualY3Healthy}%), got ${healthy.effective_apy_percent}%`
        );
        assert.equal(
          predatory.effective_apy_percent,
          0,
          'Predatory pool in /api/poolops/v1/pools must report 0% APY'
        );
        assert.ok(
          predatory.health_flags.includes('ZERO_YIELD'),
          'Predatory pool must include ZERO_YIELD health flag'
        );
        assert.notEqual(
          healthy.operator_address,
          mainAddr,
          'operator_address must NOT mislabel mainWalletDepositAddress (harvest destination)'
        );
      } finally {
        companion.dispose();
        engine.dispose();
      }

      results.push({
        suite: 'P2-6 Dynamic Companion /api/poolops/v1/pools APY & operator_address',
        detail:
          'Derived APY dynamically from blockReward.ts & live network stake, returned 0% + ZERO_YIELD for predatory cost>=subsidy pools, and separated operator_address from mainWalletDepositAddress.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: .gitignore `build/*` Tracking & Zero-Leak Shareability Verification
    // -------------------------------------------------------------------------
    {
      const gitignoreLines = gitignore.split(/\r?\n/).map((l) => l.trim());
      assert.equal(
        gitignoreLines.includes('build/*'),
        true,
        '.gitignore must use build/* (not build/) so !build/installer.nsh and icons are tracked'
      );
      assert.equal(
        gitignoreLines.includes('build/'),
        false,
        '.gitignore must not contain parent-blocking build/ rule'
      );

      // Verify git check-ignore does NOT ignore build/installer.nsh or build/icon.ico
      let ignoredInstaller = false;
      try {
        execFileSync('git', ['check-ignore', '-q', 'build/installer.nsh'], {
          cwd: repoRoot,
          windowsHide: true,
        });
        ignoredInstaller = true;
      } catch {
        ignoredInstaller = false;
      }
      assert.equal(
        ignoredInstaller,
        false,
        'git check-ignore must NOT ignore build/installer.nsh'
      );

      const scan = runShareabilityScan(new LocalUserDataStore(repoRoot));
      assert.equal(scan.clean, true, `Shareability scan failed: ${scan.summaryBanner}`);

      results.push({
        suite: '.gitignore build/* Tracking & Zero-Leak Repo Shareability',
        detail: `Confirmed build/installer.nsh is tracked by Git and shareability scan clean (${scan.scannedFileCount} files).`,
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: v1.4.6 Packaged Electron `icudtl.dat` Exemption & WalletsVault UI Cleanup
    // -------------------------------------------------------------------------
    {
      const prevPackaged = process.env.ML_POOLOPS_PACKAGED;
      const prevInstallRoot = process.env.ML_POOLOPS_INSTALL_ROOT;
      const prevSuiteUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
      const isolatedUserData = path.join(tempRoot, 'v146-isolated-user-data');

      const createPackagedDir = (name: string): string => {
        const dir = path.join(tempRoot, name);
        fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'asar-placeholder', 'utf8');
        fs.writeFileSync(path.join(dir, 'icudtl.dat'), 'chromium-icu-data-placeholder', 'utf8');
        return dir;
      };

      const createNonPackagedRepoDir = (name: string): string => {
        const dir = path.join(tempRoot, name);
        fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '.gitignore'),
          '*.mlvault\nuser-data/\n.env\n*-rpc-cookie\n*.dat\nbuild/*\n!build/installer.nsh\n',
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'electron-builder.yml'),
          'files:\n  - "!**/*.mlvault"\n  - "!**/.env"\n  - "!**/user-data/**"\n',
          'utf8'
        );
        fs.writeFileSync(path.join(dir, 'build', 'installer.nsh'), '; clean installer nsh\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'icudtl.dat'), 'unexpected-repo-dat-file', 'utf8');
        return dir;
      };

      try {
        // 6a. Packaged Electron dir with top-level icudtl.dat -> clean: true
        const packagedCleanDir = createPackagedDir('v146-packaged-clean');
        process.env.ML_POOLOPS_USER_DATA_DIR = isolatedUserData;
        process.env.ML_POOLOPS_INSTALL_ROOT = packagedCleanDir;
        process.env.ML_POOLOPS_PACKAGED = '1';
        const packagedCleanScan = runShareabilityScan(new LocalUserDataStore(packagedCleanDir));
        assert.equal(
          packagedCleanScan.clean,
          true,
          `Packaged Electron directory with top-level icudtl.dat must return clean: true (got: ${packagedCleanScan.summaryBanner})`
        );

        // 6b. Packaged Electron dir with wallet.dat -> MUST still return clean: false
        const packagedWalletDatDir = createPackagedDir('v146-packaged-wallet-dat');
        fs.writeFileSync(path.join(packagedWalletDatDir, 'wallet.dat'), 'secret-wallet-db', 'utf8');
        process.env.ML_POOLOPS_INSTALL_ROOT = packagedWalletDatDir;
        process.env.ML_POOLOPS_PACKAGED = '1';
        const walletDatScan = runShareabilityScan(new LocalUserDataStore(packagedWalletDatDir));
        assert.equal(walletDatScan.clean, false, 'Packaged directory with wallet.dat must return clean: false');
        const walletDbChk = walletDatScan.checks.find((c) => c.id === 'zero-user-data-and-dbs');
        assert.equal(walletDbChk?.passed, false, 'wallet.dat must fail zero-user-data-and-dbs check');
        assert.ok(
          (walletDbChk?.offendingPaths || []).includes('wallet.dat'),
          `Expected wallet.dat in offendingPaths, got: ${JSON.stringify(walletDbChk?.offendingPaths)}`
        );

        // 6c. Packaged Electron dir with nested sub/icudtl.dat -> MUST still return clean: false
        const packagedNestedIcuDir = createPackagedDir('v146-packaged-nested-icu');
        fs.mkdirSync(path.join(packagedNestedIcuDir, 'sub'), { recursive: true });
        fs.writeFileSync(path.join(packagedNestedIcuDir, 'sub', 'icudtl.dat'), 'nested-dat', 'utf8');
        process.env.ML_POOLOPS_INSTALL_ROOT = packagedNestedIcuDir;
        process.env.ML_POOLOPS_PACKAGED = '1';
        const nestedIcuScan = runShareabilityScan(new LocalUserDataStore(packagedNestedIcuDir));
        assert.equal(
          nestedIcuScan.clean,
          false,
          'Packaged directory with nested sub/icudtl.dat must return clean: false'
        );
        const nestedChk = nestedIcuScan.checks.find((c) => c.id === 'zero-user-data-and-dbs');
        assert.equal(nestedChk?.passed, false, 'nested sub/icudtl.dat must fail zero-user-data-and-dbs check');
        assert.ok(
          (nestedChk?.offendingPaths || []).includes('sub/icudtl.dat'),
          `Expected sub/icudtl.dat in offendingPaths, got: ${JSON.stringify(nestedChk?.offendingPaths)}`
        );

        // 6d. Non-packaged repo dir with top-level icudtl.dat -> MUST still return clean: false
        const nonPackagedIcuDir = createNonPackagedRepoDir('v146-repo-icudtl');
        delete process.env.ML_POOLOPS_PACKAGED;
        process.env.ML_POOLOPS_INSTALL_ROOT = nonPackagedIcuDir;
        const repoIcuScan = runShareabilityScan(new LocalUserDataStore(nonPackagedIcuDir));
        assert.equal(
          repoIcuScan.clean,
          false,
          'Non-packaged repository directory containing icudtl.dat must return clean: false'
        );
        const repoIcuChk = repoIcuScan.checks.find((c) => c.id === 'zero-user-data-and-dbs');
        assert.equal(repoIcuChk?.passed, false, 'Non-packaged repo icudtl.dat must fail zero-user-data-and-dbs check');
        assert.ok(
          (repoIcuChk?.offendingPaths || []).includes('icudtl.dat'),
          `Expected icudtl.dat in offendingPaths, got: ${JSON.stringify(repoIcuChk?.offendingPaths)}`
        );
      } finally {
        if (prevPackaged === undefined) delete process.env.ML_POOLOPS_PACKAGED;
        else process.env.ML_POOLOPS_PACKAGED = prevPackaged;
        if (prevInstallRoot === undefined) delete process.env.ML_POOLOPS_INSTALL_ROOT;
        else process.env.ML_POOLOPS_INSTALL_ROOT = prevInstallRoot;
        if (prevSuiteUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
        else process.env.ML_POOLOPS_USER_DATA_DIR = prevSuiteUserData;
      }

      // 6e. Zero developer shareability warning/button UI strings & Tier 1-3 cleanup regressions
      const walletsVaultSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'WalletsVault.tsx'),
        'utf8'
      );
      assert.equal(
        walletsVaultSrc.includes('Verify Clean Shareable Package'),
        false,
        'WalletsVault.tsx must not contain "Verify Clean Shareable Package" UI string'
      );
      assert.equal(
        walletsVaultSrc.includes('Action Needed Before Sharing'),
        false,
        'WalletsVault.tsx must not contain "Action Needed Before Sharing" UI string'
      );
      assert.equal(
        walletsVaultSrc.includes('privacy_shareability_check'),
        false,
        'WalletsVault.tsx must not reference removed privacy_shareability_check help key'
      );
      assert.ok(
        walletsVaultSrc.includes('openUserDataFolder'),
        'WalletsVault.tsx must wire window.mlDesktop?.openUserDataFolder to the Open Folder button'
      );

      // 6f. Removed dev UI components, dead scripts, bun.lock, and unused npm deps
      const removedPaths = [
        'src/components/StageAndVerifyPanel.tsx',
        'src/components/SmokeTestRunnerCard.tsx',
        'bun.lock',
        'scripts/add-component-cards.mjs',
        'scripts/build-server.mjs',
        'scripts/expose-update-components.mjs',
        'scripts/fix-engine-category.mjs',
        'scripts/fix-main-notice.mjs',
        'scripts/wire-electron-updater.mjs',
        'scripts/wire-registry-engine.mjs',
        'scripts/write-registry.mjs',
      ];
      for (const rel of removedPaths) {
        assert.equal(
          fs.existsSync(path.join(repoRoot, rel)),
          false,
          `Removed v1.4.6 bloat file must not exist: ${rel}`
        );
      }
      const pkgDepsCheck = JSON.parse(
        fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
      ) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const unusedDep of ['motion', 'autoprefixer']) {
        assert.equal(
          pkgDepsCheck.dependencies?.[unusedDep],
          undefined,
          `Unused dependency "${unusedDep}" must be removed from package.json dependencies`
        );
        assert.equal(
          pkgDepsCheck.devDependencies?.[unusedDep],
          undefined,
          `Unused dependency "${unusedDep}" must be removed from package.json devDependencies`
        );
      }

      results.push({
        suite: 'v1.4.6 Packaged Electron icudtl.dat Exemption & Tier 1-3 Cleanup Regressions',
        detail:
          'Verified packaged top-level icudtl.dat clean=true, wallet.dat/sub/icudtl.dat/non-packaged icudtl.dat clean=false, WalletsVault openUserDataFolder wiring + zero dev shareability UI, removed dev cards/scripts/bun.lock, and absent motion/autoprefixer deps.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 7: Windows 11 Taskbar / PE Icon Integrity, Unpacked Runtime Paths,
    //          AUMID Alignment & Legacy Per-User Shortcut Cleanup
    // -------------------------------------------------------------------------
    {
      // 7a. Validate build/icon.ico multi-resolution BMP DIB (<256) + PNG (256) structure
      const icoPath = path.join(repoRoot, 'build', 'icon.ico');
      assert.ok(fs.existsSync(icoPath), 'build/icon.ico must exist');
      const icoBuf = fs.readFileSync(icoPath);
      assert.ok(icoBuf.length > 6 + 8 * 16, 'build/icon.ico must be a non-trivial multi-size ICO');
      assert.equal(icoBuf.readUInt16LE(0), 0, 'ICO reserved header must be 0');
      assert.equal(icoBuf.readUInt16LE(2), 1, 'ICO type header must be 1 (icon)');
      const frameCount = icoBuf.readUInt16LE(4);
      assert.ok(frameCount >= 8, `Expected at least 8 ICO resolutions, got ${frameCount}`);

      const seenSizes = new Set<number>();
      const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      for (let i = 0; i < frameCount; i += 1) {
        const entryOff = 6 + i * 16;
        const w = icoBuf[entryOff] === 0 ? 256 : icoBuf[entryOff];
        const h = icoBuf[entryOff + 1] === 0 ? 256 : icoBuf[entryOff + 1];
        const bpp = icoBuf.readUInt16LE(entryOff + 6);
        const bytesInRes = icoBuf.readUInt32LE(entryOff + 8);
        const imgOff = icoBuf.readUInt32LE(entryOff + 12);
        assert.equal(w, h, `ICO frame ${i} must be square (${w}x${h})`);
        assert.equal(bpp, 32, `ICO frame ${w}x${h} must be 32-bit RGBA/BGRA`);
        assert.ok(
          imgOff >= 6 + frameCount * 16 && imgOff + bytesInRes <= icoBuf.length,
          `ICO frame ${w}x${h} payload offset/size out of bounds`
        );
        seenSizes.add(w);
        if (w >= 256) {
          assert.ok(
            icoBuf.subarray(imgOff, imgOff + 8).equals(pngMagic),
            '256x256 ICO frame must carry a valid PNG signature'
          );
        } else {
          assert.equal(
            icoBuf.readUInt32LE(imgOff),
            40,
            `ICO frame ${w}x${h} (<256) must use 40-byte BMP BITMAPINFOHEADER for universal Windows compatibility`
          );
          assert.equal(icoBuf.readInt32LE(imgOff + 4), w, `BMP DIB width mismatch on ${w}x${h}`);
          assert.equal(
            icoBuf.readInt32LE(imgOff + 8),
            w * 2,
            `BMP DIB biHeight must equal 2*size (XOR+AND masks) on ${w}x${h}`
          );
          assert.equal(icoBuf.readUInt16LE(imgOff + 12), 1, `BMP DIB planes must be 1 on ${w}x${h}`);
          assert.equal(icoBuf.readUInt16LE(imgOff + 14), 32, `BMP DIB bpp must be 32 on ${w}x${h}`);
          assert.equal(icoBuf.readUInt32LE(imgOff + 16), 0, `BMP DIB must be BI_RGB on ${w}x${h}`);
        }
      }
      for (const reqSize of [16, 24, 32, 48, 64, 96, 128, 256]) {
        assert.ok(
          seenSizes.has(reqSize),
          `build/icon.ico missing required Windows 11 DPI resolution ${reqSize}x${reqSize}`
        );
      }

      // 7b. AUMID 1:1 alignment between electron-builder.yml appId and electron/main.ts
      const appIdMatch = /^appId:\s*([^\s#]+)/m.exec(builderYml);
      assert.ok(appIdMatch, 'electron-builder.yml must declare appId');
      assert.equal(
        mainMod.WINDOWS_APP_USER_MODEL_ID,
        appIdMatch[1],
        'electron/main.ts WINDOWS_APP_USER_MODEL_ID must match electron-builder.yml appId exactly'
      );
      assert.ok(
        mainTsSource.includes('app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)'),
        'electron/main.ts must call app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)'
      );
      for (const requiredUnpack of ['"build/icon.ico"', '"build/icon.png"', '"build/tray-icon.png"']) {
        assert.ok(
          builderYml.includes(requiredUnpack),
          `electron-builder.yml must unpack ${requiredUnpack} via asarUnpack for Win32/Shell/Toast icon access`
        );
      }
      assert.ok(
        /icon:\s*build\/icon\.ico/.test(builderYml) &&
          /installerIcon:\s*build\/icon\.ico/.test(builderYml) &&
          /uninstallerIcon:\s*build\/icon\.ico/.test(builderYml),
        'electron-builder.yml must wire build/icon.ico to win.icon, nsis.installerIcon, and nsis.uninstallerIcon'
      );

      // 7c. Runtime packaged icon resolution prefers unpacked on-disk icons outside app.asar
      assert.equal(mainMod.resolveDesktopIconCandidates('window', 'win32')[0], 'build/icon.ico');
      assert.equal(mainMod.resolveDesktopIconCandidates('tray', 'win32')[0], 'build/icon.ico');
      assert.equal(mainMod.resolveDesktopIconCandidates('notification', 'win32')[0], 'build/icon.png');

      const fakeResourcesDir = path.join(tempRoot, 'packaged-icon-check', 'resources');
      const fakeAsarPath = path.join(fakeResourcesDir, 'app.asar');
      const fakeUnpackedBuildDir = path.join(fakeResourcesDir, 'app.asar.unpacked', 'build');
      fs.mkdirSync(fakeUnpackedBuildDir, { recursive: true });
      fs.writeFileSync(fakeAsarPath, 'stub-asar', 'utf8');
      fs.copyFileSync(icoPath, path.join(fakeUnpackedBuildDir, 'icon.ico'));
      fs.copyFileSync(path.join(repoRoot, 'build', 'icon.png'), path.join(fakeUnpackedBuildDir, 'icon.png'));
      fs.copyFileSync(
        path.join(repoRoot, 'build', 'tray-icon.png'),
        path.join(fakeUnpackedBuildDir, 'tray-icon.png')
      );

      const prevResourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
      Object.defineProperty(process, 'resourcesPath', {
        value: fakeResourcesDir,
        configurable: true,
        writable: true,
      });
      try {
        const packagedMainMod = loadCompiledElectronMainWithMock(repoRoot, fakeAsarPath);
        const resolvedWinIcon = packagedMainMod.resolveDesktopIconPath('window', 'win32');
        const resolvedTrayIcon = packagedMainMod.resolveDesktopIconPath('tray', 'win32');
        const resolvedNoticeIcon = packagedMainMod.resolveDesktopIconPath('notification', 'win32');
        assert.equal(
          resolvedWinIcon,
          path.join(fakeUnpackedBuildDir, 'icon.ico'),
          'Packaged Windows BrowserWindow icon must resolve to unpacked app.asar.unpacked\\build\\icon.ico'
        );
        assert.equal(
          resolvedTrayIcon,
          path.join(fakeUnpackedBuildDir, 'icon.ico'),
          'Packaged Windows Tray icon must resolve to unpacked app.asar.unpacked\\build\\icon.ico'
        );
        assert.equal(
          resolvedNoticeIcon,
          path.join(fakeUnpackedBuildDir, 'icon.png'),
          'Packaged Windows Notification icon must resolve to unpacked app.asar.unpacked\\build\\icon.png'
        );
        assert.equal(
          resolvedWinIcon.includes(`app.asar${path.sep}`),
          false,
          'Packaged Windows BrowserWindow icon must NOT point inside app.asar'
        );
      } finally {
        Object.defineProperty(process, 'resourcesPath', {
          value: prevResourcesPath,
          configurable: true,
          writable: true,
        });
      }

      // 7d. build/installer.nsh must remove orphaned pre-v1.4.8 per-user shortcuts and flush shell icon cache
      assert.ok(
        installerNsh.includes('WinShell::UninstShortcut "$SMPROGRAMS\\ML-PoolOps.lnk"') &&
          installerNsh.includes('Delete "$SMPROGRAMS\\ML-PoolOps.lnk"') &&
          installerNsh.includes('Delete "$SMPROGRAMS\\Mintlayer\\ML-PoolOps.lnk"') &&
          installerNsh.includes('Delete "$DESKTOP\\ML-PoolOps.lnk"') &&
          installerNsh.includes("Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)"),
        'build/installer.nsh must clean up orphaned pre-v1.4.8 per-user shortcuts and refresh Windows Shell icon cache'
      );

      results.push({
        suite: 'Windows 11 Taskbar & PE Icon Integrity, Unpacked Runtime Paths, AUMID & Legacy Shortcut Cleanup',
        detail:
          'Verified 8-resolution BMP DIB (16-128) + PNG (256) icon.ico, appId/AUMID alignment, asarUnpack + unpacked runtime icon resolution outside app.asar, and NSIS legacy per-user shortcut cleanup + SHChangeNotify.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Wave 2 Electron & Companion Hardening: ALL PASSED');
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
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runWave2ElectronHardeningSuite().catch((err) => {
  console.error('\n[FAIL] Wave 2 Electron & Companion hardening suite failed:', err);
  process.exit(1);
});
