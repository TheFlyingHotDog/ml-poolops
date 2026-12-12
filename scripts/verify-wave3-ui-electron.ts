import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeCsvSafe } from '../src/components/AuditLogs.tsx';
import { decodeColdDecommissionTxHex } from '../src/components/WalletsVault.tsx';
import { encodeBech32m } from '../src/shared/bech32.ts';

interface CompiledElectronMainWave3Exports {
  ELECTRON_STRICT_CSP: string;
  buildStrictCspHeader: (allowedOrigin?: string | null) => string;
  WINDOWS_USER_SID_REGEX: RegExp;
  resolveWindowsSystem32Exe: (exeRelativePath: string, systemRoot?: string) => string;
  parseWindowsUserSid: (whoamiOutput: string) => string | null;
  sanitizeClipboardTtlMs: (raw: unknown) => number;
  sanitizeNotificationPayload: (payload: unknown) => { title: string; body: string } | null;
  applyStrictCspToResponseHeaders: (
    headers?: Record<string, string[]>,
    allowedOrigin?: string | null
  ) => Record<string, string[]>;
  isAllowedExternalUrl: (rawUrl: string) => boolean;
  validateIpcSenderIdentity: (opts: {
    hasMainWindow: boolean;
    isMainWindowDestroyed: boolean;
    senderMatchesMainWebContents: boolean;
    hasSenderFrame: boolean;
    senderFrameMatchesMainFrame: boolean;
    frameUrl: string;
    isAllowedUrl: (url: string) => boolean;
  }) => boolean;
  buildTrayRestartMenuConfig: (mode: 'simulation' | 'mainnet') => {
    label: string;
    enabled: boolean;
  };
  readMaintenanceWindowConfig: (userDataDir?: string) => {
    enabled: boolean;
    startHour: number;
    endHour: number;
    allowUrgentOverride: boolean;
  };
  isWithinMaintenanceWindowConfig: (
    win: { enabled: boolean; startHour: number; endHour: number; allowUrgentOverride: boolean },
    now?: Date
  ) => boolean;
  shouldRunAutoUpdateCheck: (
    win: { enabled: boolean; startHour: number; endHour: number; allowUrgentOverride: boolean },
    now?: Date
  ) => { allowed: boolean; reason: string };
}

function loadCompiledElectronMainWithMock(repoRoot: string): CompiledElectronMainWave3Exports {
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
      requestSingleInstanceLock: () => false,
      quit: () => {},
      on: () => {},
      whenReady: () => Promise.resolve(),
      getVersion: () => '1.5.3',
      getPath: () => os.tmpdir(),
      getAppPath: () => repoRoot,
    },
    BrowserWindow: class {},
    clipboard: {},
    ClipboardItem: class {},
    Menu: {},
    nativeImage: {},
    ipcMain: { handle: () => {} },
    powerSaveBlocker: {},
    session: {
      defaultSession: {
        webRequest: { onHeadersReceived: () => {} },
      },
    },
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
    return req(compiledPath) as CompiledElectronMainWave3Exports;
  } finally {
    modAny._load = origLoad;
  }
}

function encodeScaleCompactBigInt(value: bigint): string {
  if (value < 64n) {
    return Buffer.from([Number(value << 2n)]).toString('hex');
  }
  if (value < 16384n) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(Number((value << 2n) | 1n), 0);
    return b.toString('hex');
  }
  if (value < 1073741824n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(Number((value << 2n) | 2n), 0);
    return b.toString('hex');
  }
  const bytes: number[] = [];
  let tmp = value;
  while (tmp > 0n) {
    bytes.push(Number(tmp & 0xffn));
    tmp >>= 8n;
  }
  while (bytes.length < 4) bytes.push(0);
  const header = ((bytes.length - 4) << 2) | 3;
  return Buffer.from([header, ...bytes]).toString('hex');
}

function buildScaleV1DecommTxBodyHex(opts: {
  utxoTxIdHex: string;
  voutIndex: number;
  amountAtoms: bigint;
  destPkh20Hex: string;
  lockBlocks: bigint;
}): string {
  const voutBuf = Buffer.alloc(4);
  voutBuf.writeUInt32LE(opts.voutIndex, 0);
  return [
    '01', // Transaction::V1
    '00', // flags = 0 (compact)
    '04', // inputs.len = 1 (compact)
    '00', // TxInput::Utxo
    '00', // OutPointSourceId::Transaction
    opts.utxoTxIdHex,
    voutBuf.toString('hex'),
    '04', // outputs.len = 1 (compact)
    '01', // TxOutput::LockThenTransfer
    '00', // OutputValue::Coin
    encodeScaleCompactBigInt(opts.amountAtoms),
    '02', // Destination::PublicKeyHash
    opts.destPkh20Hex,
    '02', // OutputTimeLock::ForBlockCount
    encodeScaleCompactBigInt(opts.lockBlocks),
  ].join('');
}

async function runWave3UiElectronSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-wave3-ui-electron-'));

  try {
    const mainMod = loadCompiledElectronMainWithMock(repoRoot);
    const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    const indexCss = fs.readFileSync(path.join(repoRoot, 'src', 'index.css'), 'utf8');
    const mainTs = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
    const preloadTs = fs.readFileSync(path.join(repoRoot, 'electron', 'preload.ts'), 'utf8');
    const commandCenterTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'CommandCenter.tsx'),
      'utf8'
    );
    const topologyTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'FleetTopology3D.tsx'),
      'utf8'
    );
    const safeguardsTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'StakingSafeguardsCard.tsx'),
      'utf8'
    );
    const walletsVaultTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'WalletsVault.tsx'),
      'utf8'
    );
    const startupCardTsx = fs.readFileSync(
      path.join(repoRoot, 'src', 'components', 'StartupControllerCard.tsx'),
      'utf8'
    );
    const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8');
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')
    ) as {
      build?: unknown;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const tsconfigJson = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'tsconfig.json'), 'utf8')
    ) as { compilerOptions?: { strict?: boolean } };

    // -------------------------------------------------------------------------
    // SUITE 1: P2-4 Strict CSP & Self-Hosted Fonts (Zero External Font Leaks)
    // -------------------------------------------------------------------------
    {
      for (const [name, content] of [
        ['index.html', indexHtml],
        ['src/index.css', indexCss],
        ['electron/main.ts', mainTs],
      ] as const) {
        assert.ok(
          !/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(content),
          `${name} must not reference external Google Fonts origins`
        );
      }
      assert.ok(
        !/https?:\/\//i.test(indexCss),
        'src/index.css must not load external font URLs over HTTP/HTTPS'
      );
      assert.ok(
        indexCss.includes('@font-face') && indexCss.includes('local('),
        'src/index.css must declare local self-hosted @font-face rules'
      );

      assert.ok(
        /http-equiv="Content-Security-Policy"/i.test(indexHtml),
        'index.html must include a strict Content-Security-Policy meta tag for file:// fallback'
      );
      for (const directive of [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src 'self' data: blob:",
        "object-src 'none'",
        "base-uri 'self'",
      ]) {
        assert.ok(indexHtml.includes(directive), `index.html CSP missing directive: ${directive}`);
        assert.ok(
          mainMod.ELECTRON_STRICT_CSP.includes(directive),
          `ELECTRON_STRICT_CSP missing directive: ${directive}`
        );
      }
      assert.ok(
        indexHtml.includes("connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*"),
        'index.html file:// fallback CSP must scope connect-src strictly to loopback'
      );
      assert.ok(
        mainMod.ELECTRON_STRICT_CSP.includes("connect-src 'self';") &&
          !mainMod.ELECTRON_STRICT_CSP.includes('127.0.0.1:*') &&
          !mainMod.ELECTRON_STRICT_CSP.includes('*'),
        "ELECTRON_STRICT_CSP must enforce connect-src 'self' without wildcards"
      );
      const scopedCsp = mainMod.buildStrictCspHeader('http://127.0.0.1:3000');
      assert.ok(
        scopedCsp.includes("connect-src 'self' http://127.0.0.1:3000 ws://127.0.0.1:3000;") &&
          !scopedCsp.includes('127.0.0.1:*'),
        'buildStrictCspHeader(origin) must scope connect-src strictly to the active loopback port'
      );
      assert.ok(
        mainMod.ELECTRON_STRICT_CSP.includes("frame-ancestors 'none'"),
        "ELECTRON_STRICT_CSP must include frame-ancestors 'none'"
      );

      const rewrittenHeaders = mainMod.applyStrictCspToResponseHeaders({
        'content-security-policy': ["style-src 'self' https://fonts.googleapis.com"],
        'X-Custom': ['ok'],
      });
      assert.equal(rewrittenHeaders['content-security-policy'], undefined);
      assert.deepEqual(rewrittenHeaders['Content-Security-Policy'], [mainMod.ELECTRON_STRICT_CSP]);
      assert.deepEqual(rewrittenHeaders['X-Custom'], ['ok']);

      const rewrittenScopedHeaders = mainMod.applyStrictCspToResponseHeaders(
        { 'X-Custom': ['scoped'] },
        'http://127.0.0.1:3000'
      );
      assert.deepEqual(rewrittenScopedHeaders['Content-Security-Policy'], [scopedCsp]);
      assert.deepEqual(rewrittenScopedHeaders['X-Custom'], ['scoped']);

      const distIndexPath = path.join(repoRoot, 'dist', 'index.html');
      if (fs.existsSync(distIndexPath)) {
        const distHtml = fs.readFileSync(distIndexPath, 'utf8');
        assert.ok(
          !/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(distHtml),
          'Built dist/index.html must contain zero external Google Fonts tags'
        );
        assert.ok(
          /http-equiv="Content-Security-Policy"/i.test(distHtml),
          'Built dist/index.html must retain CSP meta tag'
        );
      }

      results.push({
        suite: 'P2-4 Strict CSP & Self-Hosted Fonts',
        detail:
          'Verified zero Google Fonts external links, local-only @font-face declarations, index.html CSP meta tag, and Electron onHeadersReceived strict CSP header enforcement.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 2: Cross-App #6 / P2-9 CSV Formula Escaping (AuditLogs.tsx)
    // -------------------------------------------------------------------------
    {
      // Plain signed finite numbers remain unprefixed
      assert.equal(escapeCsvSafe('-12.34'), '-12.34');
      assert.equal(escapeCsvSafe('+0.5'), '+0.5');
      assert.equal(escapeCsvSafe(42), '42');
      assert.equal(escapeCsvSafe(-0.0001), '-0.0001');

      // Direct and leading-whitespace formula payloads are neutralized with leading '
      assert.equal(escapeCsvSafe('=SUM(A1:A2)'), "'=SUM(A1:A2)");
      assert.equal(
        escapeCsvSafe(' =HYPERLINK("http://evil.com","click")'),
        '"\' =HYPERLINK(""http://evil.com"",""click"")"'
      );
      assert.equal(
        escapeCsvSafe('+1+HYPERLINK("http://evil.com","x")'),
        '"\'+1+HYPERLINK(""http://evil.com"",""x"")"'
      );
      assert.equal(escapeCsvSafe('-cmd|"/C calc"!A0'), '"\'-cmd|""/C calc""!A0"');
      assert.equal(escapeCsvSafe('\t=cmd'), "'\t=cmd");
      assert.equal(escapeCsvSafe('\n=1+1'), '"\'\n=1+1"');
      assert.equal(escapeCsvSafe('\r=1+1'), '"\'\r=1+1"');
      assert.equal(escapeCsvSafe('  @SUM(1+1)'), "'  @SUM(1+1)");
      assert.equal(escapeCsvSafe(' -12.34'), "' -12.34");
      assert.equal(escapeCsvSafe('normal, "quoted"'), '"normal, ""quoted"""');

      results.push({
        suite: 'Cross-App #6 / P2-9 CSV Formula Escaping',
        detail:
          'Verified AuditLogs.tsx:escapeCsvSafe preserves plain signed numbers while neutralizing leading-whitespace, control-char, and expression formulas.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: P2-5 & P2-9 Live RPC Confirmation Modals, Cold Decomm WYSIWYS,
    //          Anti-Clipper Copy, In-Flight Locks & Graceful Restart Guard
    // -------------------------------------------------------------------------
    {
      // CommandCenter anti-clipper + confirmation modals
      assert.ok(
        !commandCenterTsx.includes('navigator.clipboard'),
        'CommandCenter.tsx must not use raw navigator.clipboard (use writeClipboardTextSafe)'
      );
      assert.ok(
        commandCenterTsx.includes('writeClipboardTextSafe'),
        'CommandCenter.tsx must route clipboard copy through writeClipboardTextSafe'
      );
      assert.ok(
        commandCenterTsx.includes('confirmLivePoolAction') &&
          commandCenterTsx.includes('Confirm Live Mainnet Harvest') &&
          commandCenterTsx.includes('Confirm Live Mainnet Pause Fleet'),
        'CommandCenter.tsx must require confirmation modals for live Mainnet Harvest & Pause Fleet'
      );

      // FleetTopology3D passes all reviewed pool params & confirms live mutations
      assert.ok(
        topologyTsx.includes('pledgeMl: reviewed.pledgeMl') &&
          topologyTsx.includes('selfDelegationMl: reviewed.selfDelegationMl') &&
          topologyTsx.includes('costPerBlockMl: reviewed.costPerBlockMl') &&
          topologyTsx.includes('marginRatioPct: reviewed.marginRatioPct') &&
          topologyTsx.includes('coldDecommissionAddress: reviewed.coldDecommissionAddress') &&
          topologyTsx.includes('label: reviewed.label'),
        'FleetTopology3D.tsx must pass all reviewed pool params into POST /api/mainnet/create-pool'
      );
      assert.ok(
        topologyTsx.includes('confirmLivePoolAction') &&
          topologyTsx.includes('Confirm Live Mainnet Harvest') &&
          topologyTsx.includes('Confirm Live Mainnet Pause Fleet'),
        'FleetTopology3D.tsx must require confirmation modals before live Mainnet RPC mutations'
      );

      // StakingSafeguardsCard live Mainnet confirmation modal
      assert.ok(
        safeguardsTsx.includes('confirmMainnetAction') &&
          safeguardsTsx.includes('Confirm Live Mainnet UTXO Consolidation'),
        'StakingSafeguardsCard.tsx must require explicit confirmation before live Mainnet UTXO consolidation'
      );

      // StartupControllerCard removes simulated Graceful Restart & fault-injection drill buttons in v1.4.6
      assert.equal(
        startupCardTsx.includes('Graceful Restart'),
        false,
        'StartupControllerCard.tsx must not render any simulated Graceful Restart button'
      );
      assert.equal(
        startupCardTsx.includes('Simulate Node Crash') ||
          startupCardTsx.includes('Simulate SHA-256 Hash Abort'),
        false,
        'StartupControllerCard.tsx must not render simulation fault-injection drill buttons'
      );

      // WalletsVault in-flight action locks
      assert.ok(
        walletsVaultTsx.includes('runVaultMutation') &&
          walletsVaultTsx.includes('busyActionRef') &&
          walletsVaultTsx.includes('anyVaultMutationBusy'),
        'WalletsVault.tsx must enforce synchronous + state in-flight locks across vault mutation buttons'
      );

      // WalletsVault Cold Decommission SCALE WYSIWYS Decoder unit tests
      const pkh20 = Buffer.alloc(20, 0xab);
      const expectedColdAddr = encodeBech32m('mtc', new Uint8Array([0x00, ...pkh20]));
      const poolId = encodeBech32m('mpool', new Uint8Array(32).fill(0x33));
      const returnAtoms = 40_000_500_000_000_00n; // 40,000.5 ML
      const txBodyHex = buildScaleV1DecommTxBodyHex({
        utxoTxIdHex: '11'.repeat(32),
        voutIndex: 0,
        amountAtoms: returnAtoms,
        destPkh20Hex: pkh20.toString('hex'),
        lockBlocks: 7200n,
      });
      const unsignedPtxHex = `40${txBodyHex}0400`;
      const signedTxHex = `${txBodyHex}0401${'cc'.repeat(65)}`;

      const decodedUnsigned = decodeColdDecommissionTxHex(unsignedPtxHex, {
        poolId,
        stakerBalanceMl: 40_000.6,
        expectedDestinationAddress: expectedColdAddr,
      });
      assert.equal(decodedUnsigned.ok, true);
      assert.equal(decodedUnsigned.kind, 'unsigned_ptx');
      assert.equal(decodedUnsigned.primaryOutput?.destinationAddress, expectedColdAddr);
      assert.equal(decodedUnsigned.primaryOutput?.amountMl, '40000.5');
      assert.equal(decodedUnsigned.primaryOutput?.timelockKind, 'ForBlockCount');
      assert.equal(decodedUnsigned.primaryOutput?.timelockValue, 7200n);
      assert.equal(decodedUnsigned.impliedFeeMl, '0.1');
      assert.equal(decodedUnsigned.matchesExpectedDestination, true);
      assert.equal(decodedUnsigned.warnings.length, 0);

      const decodedSigned = decodeColdDecommissionTxHex(signedTxHex, {
        poolId,
        stakerBalanceMl: 40_000.6,
        expectedDestinationAddress: expectedColdAddr,
        pendingUnsignedHex: unsignedPtxHex,
      });
      assert.equal(decodedSigned.ok, true);
      assert.equal(decodedSigned.kind, 'signed_tx');
      assert.equal(decodedSigned.hasNonEmptyWitness, true);
      assert.equal(decodedSigned.matchesExpectedDestination, true);
      assert.equal(decodedSigned.matchesPendingUnsignedBody, true);
      assert.equal(decodedSigned.impliedFeeMl, '0.1');
      assert.equal(decodedSigned.warnings.length, 0);

      // Destination hijack detection
      const attackerAddr = encodeBech32m('mtc', new Uint8Array([0x00, ...Buffer.alloc(20, 0xef)]));
      const hijacked = decodeColdDecommissionTxHex(signedTxHex, {
        poolId,
        stakerBalanceMl: 40_000.6,
        expectedDestinationAddress: attackerAddr,
        pendingUnsignedHex: unsignedPtxHex,
      });
      assert.equal(hijacked.matchesExpectedDestination, false);
      assert.ok(hijacked.warnings.some((w) => w.includes('does NOT match')));

      results.push({
        suite: 'P2-5 & P2-9 Live RPC Confirmation Modals, WYSIWYS, Locks & Anti-Clipper',
        detail:
          'Verified live Mainnet confirmation modals across CommandCenter/FleetTopology3D/StakingSafeguardsCard, writeClipboardTextSafe routing, reviewed pool deploy payload, Cold Decommission SCALE WYSIWYS decoder, vault locks, and removal of simulated StartupControllerCard drill buttons.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: P2-1, P2-9, P3-3, P3-5 Electron Main & Preload Hardening
    // -------------------------------------------------------------------------
    {
      // P2-1: Absolute System32 paths + Entra ID SID regex
      assert.equal(
        mainMod.resolveWindowsSystem32Exe('icacls.exe', 'C:\\Windows'),
        'C:\\Windows\\System32\\icacls.exe'
      );
      assert.equal(
        mainMod.resolveWindowsSystem32Exe('whoami.exe', 'D:\\WinOS'),
        'D:\\WinOS\\System32\\whoami.exe'
      );
      assert.ok(
        !/execFileSync\(\s*'(?:powershell|whoami|icacls|taskkill)\.exe'/.test(mainTs),
        'electron/main.ts must not invoke bare Windows executables without absolute System32 paths'
      );
      assert.equal(
        mainMod.parseWindowsUserSid('"DESKTOP\\user","S-1-5-21-3623811015-3361044348-30300820-1013"'),
        'S-1-5-21-3623811015-3361044348-30300820-1013'
      );
      assert.equal(
        mainMod.parseWindowsUserSid('"AzureAD\\Alice","S-1-12-1-2462853462-1234567890-987654321-1234567890"'),
        'S-1-12-1-2462853462-1234567890-987654321-1234567890'
      );
      assert.equal(mainMod.parseWindowsUserSid('S-1-5-invalid'), null);

      // P3-5: Clipboard ttlMs finite/bounds validation
      assert.equal(mainMod.sanitizeClipboardTtlMs(NaN), 30_000);
      assert.equal(mainMod.sanitizeClipboardTtlMs(Infinity), 30_000);
      assert.equal(mainMod.sanitizeClipboardTtlMs(-Infinity), 30_000);
      assert.equal(mainMod.sanitizeClipboardTtlMs('15000'), 30_000);
      assert.equal(mainMod.sanitizeClipboardTtlMs(100), 5_000);
      assert.equal(mainMod.sanitizeClipboardTtlMs(999_999), 30_000);
      assert.equal(mainMod.sanitizeClipboardTtlMs(15_000), 15_000);

      // P3-5: Notify payload length bounds & control char stripping
      const longNotify = mainMod.sanitizeNotificationPayload({
        title: 'A'.repeat(300),
        body: 'B'.repeat(900),
      });
      assert.ok(longNotify);
      assert.equal(longNotify.title.length, 120);
      assert.equal(longNotify.body.length, 500);
      assert.equal(mainMod.sanitizeNotificationPayload({ title: '', body: 'ok' }), null);
      assert.equal(mainMod.sanitizeNotificationPayload(null), null);

      // P3-5: Dead check-updates-now handler removed
      assert.ok(
        !mainTs.includes('ml-desktop:check-updates-now'),
        'Dead ml-desktop:check-updates-now IPC handler must be removed from electron/main.ts'
      );
      assert.ok(
        !preloadTs.includes('check-updates-now'),
        'electron/preload.ts must not expose dead check-updates-now IPC'
      );

      // P3-5: Strict senderFrame === mainWindow.webContents.mainFrame check
      assert.ok(
        mainTs.includes('event.senderFrame === mainWebContents.mainFrame'),
        'electron/main.ts must verify event.senderFrame === mainWindow.webContents.mainFrame'
      );
      assert.equal(
        mainMod.validateIpcSenderIdentity({
          hasMainWindow: true,
          isMainWindowDestroyed: false,
          senderMatchesMainWebContents: true,
          hasSenderFrame: true,
          senderFrameMatchesMainFrame: true,
          frameUrl: 'http://127.0.0.1:3000/',
          isAllowedUrl: (u) => u.startsWith('http://127.0.0.1:3000'),
        }),
        true
      );
      assert.equal(
        mainMod.validateIpcSenderIdentity({
          hasMainWindow: true,
          isMainWindowDestroyed: false,
          senderMatchesMainWebContents: true,
          hasSenderFrame: true,
          senderFrameMatchesMainFrame: false, // subframe rejected!
          frameUrl: 'http://127.0.0.1:3000/',
          isAllowedUrl: () => true,
        }),
        false
      );

      // P3-5: openExternal rejects embedded credentials
      assert.equal(mainMod.isAllowedExternalUrl('https://github.com/mintlayer/mintlayer-core'), true);
      assert.equal(mainMod.isAllowedExternalUrl('https://user:pass@github.com/mintlayer'), false);
      assert.equal(mainMod.isAllowedExternalUrl('https://token@mintlayer.org/'), false);
      assert.equal(mainMod.isAllowedExternalUrl('http://github.com/mintlayer'), false);
      assert.equal(mainMod.isAllowedExternalUrl('https://evil.example.com/'), false);

      // P2-9: Tray Graceful Restart disabled on Mainnet
      assert.equal(mainMod.buildTrayRestartMenuConfig('mainnet').enabled, false);
      assert.equal(mainMod.buildTrayRestartMenuConfig('simulation').enabled, true);

      // P3-3: Auto-updater honors maintenance-window.json
      const maintDir = path.join(tempRoot, 'maint-test');
      fs.mkdirSync(maintDir, { recursive: true });
      fs.writeFileSync(
        path.join(maintDir, 'maintenance-window.json'),
        JSON.stringify({ enabled: true, startHour: 2, endHour: 5, allowUrgentOverride: true }),
        'utf8'
      );
      const parsedMaint = mainMod.readMaintenanceWindowConfig(maintDir);
      assert.equal(parsedMaint.enabled, true);
      assert.equal(parsedMaint.startHour, 2);
      assert.equal(parsedMaint.endHour, 5);
      assert.equal(
        mainMod.shouldRunAutoUpdateCheck(parsedMaint, new Date(2026, 0, 1, 3, 30)).allowed,
        true
      );
      assert.equal(
        mainMod.shouldRunAutoUpdateCheck(parsedMaint, new Date(2026, 0, 1, 14, 0)).allowed,
        false
      );
      // Overnight wrap-around window (23:00 -> 03:00)
      const overnightWin = { enabled: true, startHour: 23, endHour: 3, allowUrgentOverride: true };
      assert.equal(
        mainMod.isWithinMaintenanceWindowConfig(overnightWin, new Date(2026, 0, 1, 0, 30)),
        true
      );
      assert.equal(
        mainMod.isWithinMaintenanceWindowConfig(overnightWin, new Date(2026, 0, 1, 12, 0)),
        false
      );

      results.push({
        suite: 'P2-1, P2-9, P3-3, P3-5 Electron Main & Preload Hardening',
        detail:
          'Verified absolute System32 paths, Entra ID SID regex, finite/bounded ttlMs, bounded notify strings, dead IPC removal, mainFrame check, credentialed URL rejection, Mainnet tray guard, and maintenance-window.json updater gating.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: P2-10, P3-1, P3-5 Packaging Deduplication, Bundle Slimming & LF/BOM
    // -------------------------------------------------------------------------
    {
      assert.equal(
        pkgJson.build,
        undefined,
        'package.json must NOT contain duplicate "build" block (electron-builder.yml is authoritative)'
      );
      assert.ok(
        (pkgJson.scripts?.['dist:win'] || '').includes('--config electron-builder.yml'),
        'package.json dist:win script must explicitly reference --config electron-builder.yml'
      );
      assert.equal(
        pkgJson.dependencies?.['@google/genai'],
        undefined,
        'Unused @google/genai must be removed from package.json dependencies'
      );
      assert.equal(
        pkgJson.devDependencies?.['@google/genai'],
        undefined,
        'Unused @google/genai must not exist in package.json devDependencies'
      );
      for (const unusedPkg of ['motion', 'autoprefixer']) {
        assert.equal(
          pkgJson.dependencies?.[unusedPkg],
          undefined,
          `Unused package "${unusedPkg}" must not exist in package.json dependencies`
        );
        assert.equal(
          pkgJson.devDependencies?.[unusedPkg],
          undefined,
          `Unused package "${unusedPkg}" must not exist in package.json devDependencies`
        );
      }

      const buildOnlyPkgs = [
        'vite',
        '@tailwindcss/vite',
        '@vitejs/plugin-react',
        '@types/qrcode',
        '@types/three',
      ];
      for (const pkg of buildOnlyPkgs) {
        assert.equal(
          pkgJson.dependencies?.[pkg],
          undefined,
          `Build-only package "${pkg}" must be moved out of dependencies`
        );
        assert.ok(
          pkgJson.devDependencies?.[pkg],
          `Build-only package "${pkg}" must be present in devDependencies`
        );
      }

      const requiredBuilderExclusions = [
        '!**/*.mlvault',
        '!**/.env*',
        '!**/user-data/**',
        '!**/*.dat',
        '!**/*.db',
        '!**/*.sqlite*',
        '!**/*-rpc-cookie',
        '!**/companion-interop.json',
        '!**/companion-tls.json',
        '!**/*.key',
        '!**/*.pem',
        '!**/*.crt',
        '!**/*.p12',
        '!**/*.jks',
        '!**/RECOVERY_INSTRUCTIONS.txt',
      ];
      for (const exc of requiredBuilderExclusions) {
        assert.ok(
          builderYml.includes(`"${exc}"`),
          `electron-builder.yml missing required exclusion: ${exc}`
        );
      }
      assert.ok(
        /verifyUpdateCodeSignature:\s*true/.test(builderYml),
        'electron-builder.yml must set verifyUpdateCodeSignature: true'
      );
      assert.ok(
        /include:\s*build\/installer\.nsh/.test(builderYml),
        'electron-builder.yml must include build/installer.nsh'
      );

      assert.equal(
        tsconfigJson.compilerOptions?.strict,
        true,
        'tsconfig.json must enable "strict": true'
      );

      // Verify frontend code-splitting keeps initial entry bundle lean (<500 KB) by lazy-loading FleetTopology3D
      const appTsx = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      assert.equal(
        /^\s*import\s+\{\s*FleetTopology3D\s*\}\s+from\s+['"]\.\/components\/FleetTopology3D['"]/m.test(appTsx),
        false,
        'App.tsx must not eagerly import FleetTopology3D (Three.js must be lazy-loaded)'
      );
      assert.ok(
        /lazy\(\s*\(\)\s*=>\s*import\(\s*['"]\.\/components\/FleetTopology3D['"]\s*\)/.test(appTsx),
        'App.tsx must lazy-load FleetTopology3D via React.lazy'
      );
      assert.ok(appTsx.includes('<Suspense'), 'App.tsx must wrap lazy tabs in <Suspense>');

      const distAssetsDir = path.join(repoRoot, 'dist', 'assets');
      if (fs.existsSync(distAssetsDir)) {
        const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith('.js'));
        const entryJs = jsFiles.find((f) => /^index-.*\.js$/.test(f));
        assert.ok(entryJs, 'dist/assets must contain Vite entry index-*.js chunk');
        const entrySizeBytes = fs.statSync(path.join(distAssetsDir, entryJs)).size;
        assert.ok(
          entrySizeBytes < 500 * 1024,
          `Initial entry bundle ${entryJs} must stay under 500 KB after code-splitting (got ${(entrySizeBytes / 1024).toFixed(1)} KB)`
        );
        const hasThreeOrTopologySplit = jsFiles.some(
          (f) => f !== entryJs && /FleetTopology3D|three/i.test(f)
        );
        assert.ok(
          hasThreeOrTopologySplit,
          `dist/assets must emit a separate async chunk for FleetTopology3D/three (found: ${jsFiles.join(', ')})`
        );
      }

      // Verify one-command release:prep script wiring
      assert.equal(
        pkgJson.scripts?.['release:prep'],
        'node scripts/release-prep.mjs',
        'package.json must expose "release:prep": "node scripts/release-prep.mjs"'
      );
      assert.ok(
        fs.existsSync(path.join(repoRoot, 'scripts', 'release-prep.mjs')),
        'scripts/release-prep.mjs must exist'
      );

      // Verify LF line endings & UTF-8 without BOM on all Wave 3 UI/Electron files
      const ownedFiles = [
        'index.html',
        'src/index.css',
        'electron/main.ts',
        'electron/preload.ts',
        'src/App.tsx',
        'src/components/FleetTopology3D.tsx',
        'src/components/CommandCenter.tsx',
        'src/components/StakingSafeguardsCard.tsx',
        'src/components/StartupControllerCard.tsx',
        'src/components/WalletsVault.tsx',
        'src/components/ProfitOptimizer.tsx',
        'src/components/AuditLogs.tsx',
        'src/components/MaintenanceWindowPanel.tsx',
        'package.json',
        'electron-builder.yml',
        'tsconfig.json',
        'scripts/release-prep.mjs',
        'scripts/verify-wave3-ui-electron.ts',
      ];
      for (const rel of ownedFiles) {
        const buf = fs.readFileSync(path.join(repoRoot, rel));
        assert.ok(
          !(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
          `${rel} must be UTF-8 WITHOUT BOM`
        );
        assert.equal(
          buf.includes(0x0d),
          false,
          `${rel} must use LF (\\n) line endings only (found CR byte)`
        );
      }

      results.push({
        suite: 'P2-10, P3-1, P3-5 Packaging Deduplication, Bundle Slimming, Strict TS & LF/BOM',
        detail:
          `Verified single electron-builder.yml config, removed @google/genai, moved 5 build-only packages to devDependencies, enabled strict TypeScript, verified frontend code-splitting + release:prep, and confirmed pure LF/no-BOM across all ${ownedFiles.length} files.`,
      });
    }

    console.log('\n=== ML-PoolOps Wave 3 UI & Electron Hardening Verification ===');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}\n         ${r.detail}`);
    }
    console.log(`\nALL ${results.length}/${results.length} WAVE 3 UI/ELECTRON SUITES PASSED.\n`);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runWave3UiElectronSuite().catch((err) => {
  console.error('\n[FAIL] Wave 3 UI/Electron verification failed:', err);
  process.exit(1);
});
