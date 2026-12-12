import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { generateDeterministicMintlayerAddress } from '../src/shared/bech32.ts';
import { HOVER_HELP_CATALOG } from '../src/lib/hoverHelpData.ts';
import {
  POOLOPS_SSE_EVENT_TYPES,
  type AlertDispatchEvent,
  type BackupGuardConfig,
  type BackupGuardStatus,
  type BinaryIntegrityConfig,
  type BinaryIntegrityStatus,
  type ChainGrowthSample,
  type ConfigSnapshotSummary,
  type LastVaultBackupMetadata,
  type OutboundProxyConfig,
  type OutboundProxyStatus,
  type SsdSmartForecastStatus,
  type SsdSmartGuardConfig,
  type ThermalGuardConfig,
  type ThermalGuardStatus,
  type VpnNetworkGuardConfig,
  type WalletSpendCanaryConfig,
  type WalletSpendCanaryState,
} from '../src/shared/types.ts';
import {
  AlertNotifier,
  evaluateAlertCooldown,
  isBlockedSsrfIp,
  isWithinQuietHours,
  redactAlertText,
  shouldSuppressAlertByQuietHours,
  validateAlertSecretInput,
  validateWebhookEndpointUrl,
} from '../src/server/alertNotifier.ts';
import {
  DEFAULT_BACKUP_GUARD_CONFIG,
  BackupGuard,
  computeColdAddressesHash,
  evaluateBackupDrift,
  matchExposedBackupFilename,
  validateBackupGuardConfigPartial,
} from '../src/server/backupGuard.ts';
import {
  BINARY_MANIFEST_FILE_NAME,
  DEFAULT_BINARY_INTEGRITY_CONFIG,
  WATCHDOG_SCRIPT_FILE_NAME,
  BinaryIntegrityGuard,
  computeFileSha256Hex,
  evaluateBinaryIntegrityEntry,
  parseRunningDaemonPathsJson,
  validateBinaryIntegrityConfigPartial,
  verifyConfinedWatchdogScriptPath,
} from '../src/server/binaryIntegrityGuard.ts';
import {
  ALLOWED_SSE_EVENT_TYPES,
  COMPANION_RESERVED_DAEMON_PORTS,
  PoolOpsCompanionService,
  type PoolOpsSseEventV1,
  collectPhysicalLanSubnets,
  computeUdpDiscoveryNodeId,
  detectCompanionBaseUrls,
  getCompanionPortCandidates,
  isAllowedCompanionRemoteAddress,
  isAllowedUdpDiscoverySource,
  isExcludedCompanionAdapter,
  isTailscaleAdapterName,
  parseTailscaleServeStatusJson,
  parseTailscaleStatusJson,
} from '../src/server/companionInterop.ts';
import {
  ConfigUpdateEngine,
  verifyConfinedManagedBinaryPath,
} from '../src/server/configUpdateEngine.ts';
import { FullStackUpdateEngine } from '../src/server/fullStackUpdateEngine.ts';
import {
  DEFAULT_OUTBOUND_PROXY_CONFIG,
  configureOutboundProxy,
  generateWindows11Artifacts,
  generateWindows11ArtifactsStructured,
  getOutboundProxyConfig,
  getOutboundProxyStatus,
  performExternalFetch,
  testOutboundProxyConnectivity,
  validateLoopbackProxyHostPort,
} from '../src/server/mintlayerRpc.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';
import {
  DEFAULT_SSD_SMART_GUARD_CONFIG,
  DEFAULT_THERMAL_GUARD_CONFIG,
  PcResourceGuard,
  THERMAL_HYSTERESIS_SAMPLES,
  computeChainGrowthForecast,
  createHysteresisState,
  decikelvinToCelsius,
  evaluateHysteresisTransition,
  evaluateSsdSmartStatus,
  evaluateThermalReadings,
  evaluateUpsPowerThreshold,
  measureDirectorySizeBytes,
  parseRegQueryDword,
  parseRegQueryHasMultiSzEntries,
  parseRegQueryString,
  parseWindowsPowerProbeOutput,
  parseWindowsSmartProbeJson,
  parseWindowsThermalProbeJson,
  parseWindowsUpdateGuardStatus,
  scanBloatedLogFiles,
} from '../src/server/pcResourceGuard.ts';
import {
  probeSocks5ProxyHandshake,
  socks5hFetch,
} from '../src/server/socks5HttpsClient.ts';
import {
  NTP_EPOCH_OFFSET_SECONDS,
  StakingSafeguardsManager,
  WINDOWS_TIME_RESYNC_REMEDIATION,
  buildSntpRequestPacket,
  clampFragmentThresholdCount,
  computeMedianNumber,
  evaluateDefenderExclusionPaths,
  normalizeHostNetworkProfile,
  parseExposedRpcSockets,
  parseFirewallAuditJson,
  parseSntpResponsePacket,
  parseW32TimeQueryStatus,
  parseW32tmStripchartOutput,
} from '../src/server/stakingSafeguards.ts';
import { StartupController } from '../src/server/startupController.ts';
import {
  LocalUserDataStore,
  parsePersistedBackupGuardConfig,
  parsePersistedBinaryIntegrityConfig,
  parsePersistedLastVaultBackupMeta,
  parsePersistedOutboundProxyConfig,
  parsePersistedSsdSmartGuardConfig,
  parsePersistedThermalGuardConfig,
  parsePersistedVpnGuardConfig,
  parsePersistedWalletSpendCanaryConfig,
} from '../src/server/userDataStore.ts';
import {
  VPN_KILLSWITCH_FIREWALL_GROUP,
  VpnNetworkGuard,
  WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC,
  classifyNetworkAdapters,
  detectIpv6LeakAddresses,
  evaluateDnsLeakRisk,
  evaluateKernelVpnDnsInterception,
  evaluateRouterVpnMatch,
  evaluateSplitTunnelCoherence,
  evaluateVpnHysteresis,
  isExcludedVirtualAdapter,
  isGlobalUnicastIpv6,
  isNonApipaRoutableIp,
  matchGenericVirtualTunnelAdapter,
  matchVpnVendor,
  mergeCloudflareWarpClassification,
  mergeExpressVpnClassification,
  mergeMullvadClassification,
  mergeRouterVpnClassification,
  parseCloudflareWarpStatusOutput,
  parseExpressVpnStatusOutput,
  parseKillSwitchFirewallRules,
  parseMullvadStatusOutput,
  parseTailscaleExitNodeStatus,
  parseWireGuardDumpOutput,
  resolveCloudflareWarpExecutablePath,
  resolveExpressVpnExecutablePath,
  resolveMullvadExecutablePath,
} from '../src/server/vpnNetworkGuard.ts';
import {
  CANARY_FILE_NAME,
  CANARY_SIG_FILE_NAME,
  DEFAULT_WALLET_SPEND_CANARY_CONFIG,
  WalletSpendCanaryGuard,
  computeCanaryIntegrityHash,
  evaluateSpendableDelta,
  findSuspiciousRansomwareFiles,
  validateWalletSpendCanaryConfigPartial,
} from '../src/server/walletSpendCanaryGuard.ts';

interface CompiledElectronMainProtectionExports {
  ELECTRON_STRICT_CSP: string;
  buildStrictCspHeader: (allowedOrigin?: string | null) => string;
  applyStrictCspToResponseHeaders: (
    headers?: Record<string, string[]>,
    allowedOrigin?: string | null
  ) => Record<string, string[]>;
  isValidWindowsSystemRoot: (candidate: string) => boolean;
  resolveWindowsSystem32Exe: (exeRelativePath: string, systemRoot?: string) => string;
  resolveUnpackedServerPath: (isPackagedRuntime?: boolean) => string | null;
  evaluateShouldBlockSleep: (keepPcAwakeWhileStaking: boolean, stakingActive: boolean) => boolean;
  shouldTriggerIdleHudLock: (
    idleSeconds: number,
    idleLockMinutes: number,
    alreadyTriggered: boolean
  ) => boolean;
  verifyAuthenticodeSignerIdentity: (
    subject: string,
    thumbprint?: string,
    expectedPublisher?: string,
    expectedThumbprint?: string
  ) => { ok: boolean; reason: string };
  writeClipboardHardened: (
    text: string,
    sensitive: boolean,
    ttlMs?: number,
    deps?: {
      platform?: NodeJS.Platform;
      writeItems?: (items: unknown[]) => Promise<void> | void;
      writeText?: (text: string) => Promise<void> | void;
      readText?: () => Promise<string> | string;
      clear?: () => void;
      createClipboardItem?: (data: Record<string, Blob>) => unknown;
    }
  ) => Promise<{
    ok: boolean;
    readBackSha256: string;
    fallbackBlocked?: boolean;
    error?: string;
  }>;
  buildTrayStatusHeaderLabel: (opts: {
    appVersion: string;
    mode: 'simulation' | 'mainnet';
    backendOnline: boolean;
    stakingActive: boolean;
    powerBlockerActive: boolean;
    onBattery: boolean;
  }) => string;
  findFreeLoopbackPort: (preferred: number) => Promise<number>;
}

function loadCompiledElectronMainFromPath(
  compiledPath: string,
  appPathOverride: string
): CompiledElectronMainProtectionExports {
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
      getAppPath: () => appPathOverride,
    },
    BrowserWindow: class {},
    clipboard: {},
    ClipboardItem: class {},
    dialog: {},
    Menu: {},
    nativeImage: {},
    Notification: { isSupported: () => false },
    ipcMain: { handle: () => {} },
    powerMonitor: { on: () => {}, isOnBatteryPower: () => false, getSystemIdleTime: () => 0 },
    powerSaveBlocker: {},
    session: {
      defaultSession: {
        webRequest: { onHeadersReceived: () => {} },
      },
    },
    shell: {},
    Tray: class {},
    utilityProcess: { fork: () => ({}) },
  };

  delete req.cache[compiledPath];
  modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'electron') {
      return mockElectron;
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return req(compiledPath) as CompiledElectronMainProtectionExports;
  } finally {
    modAny._load = origLoad;
  }
}

function findFreePort(startPort = 41200): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryPort = (port: number) => {
      if (port > startPort + 200) {
        reject(new Error('Unable to allocate free loopback port'));
        return;
      }
      const srv = net.createServer();
      srv.once('error', () => tryPort(port + 1));
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(startPort);
  });
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: opts.port }, () => {
      const payload = opts.body ?? '';
      const hdrs: Record<string, string> = {
        Host: `127.0.0.1:${opts.port}`,
        Connection: 'close',
        ...(payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
            }
          : {}),
        ...(opts.headers || {}),
      };
      const lines = [
        `${opts.method} ${opts.path} HTTP/1.1`,
        ...Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`),
        '',
        payload,
      ];
      socket.write(lines.join('\r\n'));
    });

    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('error', reject);
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const sepIdx = raw.indexOf('\r\n\r\n');
      const headPart = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
      const bodyPart = sepIdx >= 0 ? raw.slice(sepIdx + 4) : '';
      const headLines = headPart.split('\r\n');
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(headLines[0] || '');
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const parsedHeaders: Record<string, string> = {};
      for (let i = 1; i < headLines.length; i += 1) {
        const idx = headLines[i].indexOf(':');
        if (idx > 0) {
          parsedHeaders[headLines[i].slice(0, idx).trim().toLowerCase()] = headLines[i]
            .slice(idx + 1)
            .trim();
        }
      }
      resolve({ status, headers: parsedHeaders, body: bodyPart });
    });
  });
}

interface MockSocks5ConnectRecord {
  atyp: number;
  host: string;
  port: number;
}

interface MockSocks5LoopbackServer {
  port: number;
  greetings: number;
  capturedConnects: MockSocks5ConnectRecord[];
  close: () => Promise<void>;
}

async function startMockSocks5LoopbackServer(): Promise<MockSocks5LoopbackServer> {
  const activeSockets = new Set<net.Socket>();
  const capturedConnects: MockSocks5ConnectRecord[] = [];
  let greetings = 0;

  const server = net.createServer((clientSocket) => {
    activeSockets.add(clientSocket);
    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    clientSocket.on('error', () => {
      // ignore peer disconnect resets during teardown
    });

    let stage: 'greeting' | 'connect' | 'tunnel' = 'greeting';
    let buf: Buffer = Buffer.alloc(0);

    const onHandshakeData = (chunk: Buffer | string) => {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        if (buf[0] !== 0x05) {
          clientSocket.destroy();
          return;
        }
        greetings += 1;
        buf = buf.subarray(2 + nMethods);
        stage = 'connect';
        clientSocket.write(Buffer.from([0x05, 0x00]));
        if (buf.length === 0) return;
      }

      if (stage === 'connect') {
        if (buf.length < 4) return;
        const ver = buf[0];
        const cmd = buf[1];
        const atyp = buf[3];
        if (ver !== 0x05 || cmd !== 0x01) {
          clientSocket.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }

        let reqLen = 0;
        let destHost = '';
        if (atyp === 0x01) {
          reqLen = 10;
          if (buf.length < reqLen) return;
          destHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const domainLen = buf[4];
          reqLen = 5 + domainLen + 2;
          if (buf.length < reqLen) return;
          destHost = buf.subarray(5, 5 + domainLen).toString('ascii');
        } else if (atyp === 0x04) {
          reqLen = 22;
          if (buf.length < reqLen) return;
          destHost = '::1';
        } else {
          clientSocket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }

        const destPort = buf.readUInt16BE(reqLen - 2);
        const leftover = buf.subarray(reqLen);
        buf = Buffer.alloc(0);
        stage = 'tunnel';
        clientSocket.off('data', onHandshakeData);
        capturedConnects.push({ atyp, host: destHost, port: destPort });

        const upstream = net.createConnection({ host: '127.0.0.1', port: destPort }, () => {
          const reply = Buffer.from([
            0x05,
            0x00,
            0x00,
            0x01,
            127,
            0,
            0,
            1,
            (destPort >> 8) & 0xff,
            destPort & 0xff,
          ]);
          clientSocket.write(reply);
          if (leftover.length > 0) {
            upstream.write(leftover);
          }
          clientSocket.pipe(upstream);
          upstream.pipe(clientSocket);
        });
        activeSockets.add(upstream);
        upstream.on('close', () => activeSockets.delete(upstream));
        upstream.on('error', () => {
          if (!clientSocket.destroyed) {
            try {
              clientSocket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            } catch {
              clientSocket.destroy();
            }
          }
        });
      }
    };

    clientSocket.on('data', onHandshakeData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    get greetings() {
      return greetings;
    },
    capturedConnects,
    close: async () => {
      for (const s of activeSockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function writeNtpTimestamp(buf: Buffer, offset: number, unixMs: number): void {
  const sec = Math.floor(unixMs / 1000) + NTP_EPOCH_OFFSET_SECONDS;
  const fracMs = unixMs - Math.floor(unixMs / 1000) * 1000;
  const frac = Math.floor((fracMs / 1000) * 0x100000000) >>> 0;
  buf.writeUInt32BE(sec >>> 0, offset);
  buf.writeUInt32BE(frac, offset + 4);
}

function resolveWindowsPowerShellExe(): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runBatchPowerShellSuite6Checks(
  scripts: Array<{ label: string; content: string }>,
  taskXml: string
): void {
  if (process.platform !== 'win32') return;
  const psExe = resolveWindowsPowerShellExe();
  const payloadJson = JSON.stringify({ scripts, taskXml });
  const checker = [
    '$ProgressPreference = "SilentlyContinue"',
    '$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$astFailures = @()',
    'foreach ($item in $payload.scripts) {',
    '  $tokens = $null',
    '  $errors = $null',
    '  [void][System.Management.Automation.Language.Parser]::ParseInput([string]$item.content, [ref]$tokens, [ref]$errors)',
    '  if ($errors -and $errors.Count -gt 0) {',
    '    $msg = ($errors | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }) -join "; "',
    '    $astFailures += "$($item.label): $msg"',
    '  }',
    '}',
    'function Format-PsArg([string]$Value) {',
    '  if ($null -eq $Value -or $Value.Length -eq 0) { return \'""\' }',
    '  if ($Value -notmatch \'[\\s"]\') { return $Value }',
    '  $escaped = $Value -replace \'(\\\\*)"\', \'$1$1\\"\'',
    '  $escaped = $escaped -replace \'(\\\\+)$\', \'$1$1\'',
    '  return \'"\' + $escaped + \'"\'',
    '}',
    'function Format-PsArgumentList([string[]]$ArgsList) {',
    '  return (($ArgsList | ForEach-Object { Format-PsArg $_ }) -join \' \')',
    '}',
    '$quoted = Format-PsArgumentList @("mainnet", "--datadir", "C:\\Users\\John Doe\\AppData\\Local\\ML-PoolOps\\mainnet-ssd", "--rpc-bind-address", "127.0.0.1:3030")',
    '[xml]$doc = [string]$payload.taskXml',
    '$xmlArgs = [string]$doc.Task.Actions.Exec.Arguments',
    '[PSCustomObject]@{ astFailures = $astFailures; quoted = $quoted; xmlArgs = $xmlArgs; checkedCount = $payload.scripts.Count } | ConvertTo-Json -Depth 4 -Compress',
  ].join('\n');
  const encoded = Buffer.from(checker, 'utf16le').toString('base64');
  const out = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    input: payloadJson,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const res = JSON.parse(out) as {
    astFailures?: string[] | string;
    quoted: string;
    xmlArgs: string;
    checkedCount: number;
  };
  const failures = Array.isArray(res.astFailures)
    ? res.astFailures
    : res.astFailures
      ? [res.astFailures]
      : [];
  assert.equal(failures.length, 0, `PowerShell AST parse failures: ${failures.join(' | ')}`);
  assert.equal(res.checkedCount, scripts.length);
  assert.equal(
    res.quoted,
    'mainnet --datadir "C:\\Users\\John Doe\\AppData\\Local\\ML-PoolOps\\mainnet-ssd" --rpc-bind-address 127.0.0.1:3030'
  );
  assert.ok(res.xmlArgs.includes("& (Join-Path $env:LOCALAPPDATA 'ML-PoolOps\\ml-poolops-watchdog.ps1')"));
}

async function runPcVpnProtectionSuite(): Promise<void> {
  const results: Array<{ suite: string; passed: boolean; detail: string }> = [];
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-pc-vpn-verify-'));
  const prevUserDataDir = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevNodeRpcUrl = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletRpcUrl = process.env.MINTLAYER_WALLET_RPC_URL;

  const runSuite = async (suite: string, fn: () => Promise<string> | string): Promise<void> => {
    try {
      const detail = await fn();
      results.push({ suite, passed: true, detail });
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      results.push({ suite, passed: false, detail: msg });
    }
  };

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'default-user-data');

    // =========================================================================
    // SUITE 1: VpnNetworkGuard & Leak Diagnostics
    // =========================================================================
    await runSuite('Suite 1 — VpnNetworkGuard & Leak Diagnostics', async () => {
      // 1a. Adapter classification: real VPN vendors detected, virtual/non-VPN adapters excluded
      const vpnVendorSamples = [
        ['wg0', 'WireGuard Tunnel'],
        ['Mullvad', 'Wintun Userspace Tunnel'],
        ['OpenVPN Data Channel', 'OpenVPN Data Channel Offload'],
        ['Tailscale', 'Tailscale Tunnel'],
        ['Mullvad Tunnel', 'Mullvad WireGuard'],
        ['ProtonVPN', 'ProtonVPN Tunnel'],
        ['NordLynx', 'NordLynx Tunnel'],
        ['NordVPN', 'TAP-NordVPN Windows Adapter'],
      ] as const;
      for (const [name, desc] of vpnVendorSamples) {
        assert.equal(
          isExcludedVirtualAdapter(name, desc),
          false,
          `Real VPN adapter "${name}" / "${desc}" must not be excluded`
        );
        assert.notEqual(
          matchVpnVendor(name, desc),
          null,
          `Real VPN adapter "${name}" / "${desc}" must be detected`
        );
      }

      const excludedVirtualSamples = [
        ['vEthernet (WSL)', 'Hyper-V Virtual Ethernet Adapter'],
        ['vEthernet (Default Switch)', 'Hyper-V Virtual Ethernet Adapter #2'],
        ['DockerNAT', ''],
        ['docker0', ''],
        ['vboxnet0', ''],
        ['DockerNAT', 'Docker Desktop Network'],
        ['VMware Network Adapter VMnet8', 'VMware Virtual Ethernet Adapter'],
        ['VirtualBox Host-Only Network', 'VirtualBox Host-Only Ethernet Adapter'],
        ['Loopback Pseudo-Interface 1', 'Software Loopback Interface'],
        ['Bluetooth Network Connection', 'Bluetooth Device (Personal Area Network)'],
        ['Teredo Tunneling Pseudo-Interface', 'Microsoft Teredo Tunneling Adapter'],
        ['isatap.{1234}', 'Microsoft ISATAP Adapter'],
      ] as const;
      for (const [name, desc] of excludedVirtualSamples) {
        assert.equal(
          isExcludedVirtualAdapter(name, desc),
          true,
          `Virtual/non-VPN adapter "${name}" must be excluded`
        );
        assert.equal(
          matchVpnVendor(name, desc),
          null,
          `Excluded virtual adapter "${name}" must never match as VPN`
        );
      }

      const classified = classifyNetworkAdapters(
        [
          {
            Name: 'vEthernet (WSL)',
            InterfaceDescription: 'Hyper-V Virtual Ethernet Adapter',
            InterfaceIndex: 30,
            Status: 'Up',
            Ipv4Addresses: ['172.24.0.1'],
          },
          {
            Name: 'DockerNAT',
            InterfaceDescription: 'Docker Virtual Switch',
            InterfaceIndex: 31,
            Status: 'Up',
            Ipv4Addresses: ['10.0.75.1'],
          },
          {
            Name: 'VMware Network Adapter VMnet1',
            InterfaceDescription: 'VMware Virtual Ethernet Adapter',
            InterfaceIndex: 32,
            Status: 'Up',
            Ipv4Addresses: ['192.168.188.1'],
          },
          {
            Name: 'Ethernet',
            InterfaceDescription: 'Intel(R) Ethernet Controller I225-V',
            InterfaceIndex: 12,
            Status: 'Up',
            Ipv4Addresses: ['192.168.1.50'],
          },
          {
            Name: 'Mullvad',
            InterfaceDescription: 'WireGuard Tunnel',
            InterfaceIndex: 44,
            Status: 'Up',
            Ipv4Addresses: ['10.66.12.34'],
          },
          {
            Name: 'ProtonVPN',
            InterfaceDescription: 'ProtonVPN Tunnel',
            InterfaceIndex: 45,
            Status: 'Disconnected',
            Ipv4Addresses: ['10.2.0.2'],
          },
        ],
        [
          { InterfaceIndex: 12, RouteMetric: 25, InterfaceMetric: 25, DestinationPrefix: '0.0.0.0/0' },
          { InterfaceIndex: 44, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '0.0.0.0/0' },
        ],
        []
      );
      assert.equal(classified.vpnAdapters.length, 1);
      assert.equal(classified.primaryVpnAdapter?.name, 'Mullvad');
      assert.equal(classified.defaultRouteUsesVpn, true);
      assert.equal(classified.nonVpnPhysicalAdapters.length, 1);
      assert.equal(classified.excludedVirtualAdapters.length, 3);

      // 1b. Split-tunnel coherence (coherent vs split_tunnel_leak)
      const coherent = evaluateSplitTunnelCoherence(
        classified.vpnAdapters,
        [
          { LocalAddress: '127.0.0.1', LocalPort: 3030, RemoteAddress: '127.0.0.1', RemotePort: 51111, State: 'Established' },
          { LocalAddress: '0.0.0.0', LocalPort: 3031, RemoteAddress: '0.0.0.0', RemotePort: 0, State: 'Listen' },
          { LocalAddress: '10.66.12.34', LocalPort: 54321, RemoteAddress: '198.51.100.10', RemotePort: 3031, State: 'Established' },
        ],
        true
      );
      assert.equal(coherent.outboundSocketCount, 1);
      assert.equal(coherent.nodeDaemonSocketsOnVpn, true);
      assert.equal(coherent.splitTunnelCoherent, true);
      assert.deepEqual(coherent.leakingLocalAddresses, []);

      const leaked = evaluateSplitTunnelCoherence(
        classified.vpnAdapters,
        [
          { LocalAddress: '192.168.1.50', LocalPort: 54322, RemoteAddress: '198.51.100.11', RemotePort: 3031, State: 'Established' },
        ],
        true
      );
      assert.equal(leaked.nodeDaemonSocketsOnVpn, false);
      assert.equal(leaked.splitTunnelCoherent, false);
      assert.deepEqual(leaked.leakingLocalAddresses, ['192.168.1.50']);

      // 1b-2. ExpressVPN Lightway Packet Filter (WFP/NDIS) + Dedicated IP + Tailscale coexistence + /1 split-half default routes
      const wifiOnlyBase = classifyNetworkAdapters(
        [
          {
            Name: 'Wi-Fi',
            InterfaceDescription: 'Intel(R) Wireless-AC 9560 160MHz',
            InterfaceIndex: 10,
            Status: 'Up',
            Ipv4Addresses: ['192.168.10.42'],
            Ipv6Addresses: ['fe80::1', '2001:db8::1234'],
          },
          {
            Name: 'Local Area Connection 2',
            InterfaceDescription: 'ExpressVPN Wintun Userspace Tunnel',
            InterfaceIndex: 23,
            Status: 'Disconnected',
            Ipv4Addresses: ['169.254.10.1'],
          },
          {
            Name: 'Local Area Connection',
            InterfaceDescription: 'OpenVPN Data Channel Offload for ExpressVPN',
            InterfaceIndex: 18,
            Status: 'Disconnected',
            Ipv4Addresses: ['169.254.10.2'],
          },
        ],
        [{ InterfaceIndex: 10, RouteMetric: 0, InterfaceMetric: 55, DestinationPrefix: '0.0.0.0/0' }],
        []
      );
      assert.equal(wifiOnlyBase.vpnAdapters.length, 0, 'Disconnected ExpressVPN adapters must not false-positive');
      assert.equal(wifiOnlyBase.defaultRouteUsesVpn, false);

      // Disconnected ExpressVPN CLI must never trigger false-positive on regular Wi-Fi
      const evpnDisconnected = parseExpressVpnStatusOutput('Not connected\n');
      assert.equal(evpnDisconnected.connected, false);
      assert.equal(evpnDisconnected.state, 'disconnected');
      const mergedDisconn = mergeExpressVpnClassification(wifiOnlyBase, evpnDisconnected);
      assert.equal(mergedDisconn.vpnAdapters.length, 0);

      // Connected ExpressVPN Lightway + Dedicated IP (with synthetic dip-00-deadbeef + ANSI escapes; Split Tunnel disabled)
      const evpnDedicated = parseExpressVpnStatusOutput(
        '\x1b[32mConnected to dip-00-deadbeef\x1b[0m\n\nProtocol in use: LightwayUdp\nNetwork Lock: enabled when connected\nSplit Tunnel: disabled\n'
      );
      assert.equal(evpnDedicated.connected, true);
      assert.equal(evpnDedicated.state, 'connected');
      assert.equal(evpnDedicated.dedicatedIp, true);
      assert.equal(evpnDedicated.protocol, 'LightwayUdp');
      assert.equal(evpnDedicated.networkLockActive, true);
      assert.equal(evpnDedicated.splitTunnelEnabled, false);
      assert.equal(
        evpnDedicated.detail.includes('dip-00-deadbeef'),
        false,
        'ExpressVPN telemetry detail must never expose raw dip-* subscription identifier'
      );

      const mergedLightway = mergeExpressVpnClassification(wifiOnlyBase, evpnDedicated);
      assert.equal(mergedLightway.vpnAdapters.length, 1);
      assert.equal(mergedLightway.primaryVpnAdapter?.name, 'Wi-Fi (ExpressVPN Packet Filter)');
      assert.equal(mergedLightway.primaryVpnAdapter?.vendorHint, 'ExpressVPN (LightwayUdp · Dedicated IP)');
      assert.equal(mergedLightway.primaryVpnAdapter?.tunnelType, 'packet_filter');
      assert.equal(mergedLightway.defaultRouteUsesVpn, true);
      assert.deepEqual(mergedLightway.primaryVpnAdapter?.ipv4Addresses, ['192.168.10.42']);
      assert.deepEqual(
        mergedLightway.primaryVpnAdapter?.ipv6Addresses,
        [],
        'Packet-filter VPN adapter must not bless raw ISP IPv6 addresses as tunneled'
      );

      // Sockets on filtered carrier IPv4 are coherent; sockets on an unfiltered secondary NIC still flag leak
      const pfCoherent = evaluateSplitTunnelCoherence(
        mergedLightway.vpnAdapters,
        [
          { LocalAddress: '192.168.10.42', LocalPort: 55001, RemoteAddress: '198.51.100.10', RemotePort: 3031, State: 'Established' },
        ],
        mergedLightway.defaultRouteUsesVpn
      );
      assert.equal(pfCoherent.nodeDaemonSocketsOnVpn, true);
      assert.equal(pfCoherent.splitTunnelCoherent, true);
      const pfOtherNicLeak = evaluateSplitTunnelCoherence(
        mergedLightway.vpnAdapters,
        [
          { LocalAddress: '192.168.99.99', LocalPort: 55002, RemoteAddress: '198.51.100.11', RemotePort: 3031, State: 'Established' },
        ],
        mergedLightway.defaultRouteUsesVpn
      );
      assert.equal(pfOtherNicLeak.splitTunnelCoherent, false);
      assert.deepEqual(pfOtherNicLeak.leakingLocalAddresses, ['192.168.99.99']);

      // Connected ExpressVPN Lightway with Split Tunnel enabled -> unverified coherence (no false-green / no false-leak)
      const evpnSplit = parseExpressVpnStatusOutput(
        'Connected to USA - New York\nProtocol in use: LightwayTcp\nNetwork Lock: disabled\nSplit Tunnel: enabled\n'
      );
      assert.equal(evpnSplit.connected, true);
      assert.equal(evpnSplit.dedicatedIp, false);
      assert.equal(evpnSplit.splitTunnelEnabled, true);
      const mergedSplit = mergeExpressVpnClassification(wifiOnlyBase, evpnSplit);
      assert.equal(mergedSplit.vpnAdapters.length, 1);
      assert.equal(mergedSplit.defaultRouteUsesVpn, false);
      const pfSplitCheck = evaluateSplitTunnelCoherence(
        mergedSplit.vpnAdapters,
        [
          { LocalAddress: '192.168.10.42', LocalPort: 55003, RemoteAddress: '198.51.100.12', RemotePort: 3031, State: 'Established' },
        ],
        mergedSplit.defaultRouteUsesVpn
      );
      assert.equal(pfSplitCheck.nodeDaemonSocketsOnVpn, null);
      assert.equal(pfSplitCheck.splitTunnelCoherent, null);

      // Tailscale (Companion mesh, non-default route) + ExpressVPN Lightway Packet Filter coexistence
      const tailscalePlusWifiBase = classifyNetworkAdapters(
        [
          { Name: 'Wi-Fi', InterfaceDescription: 'Intel Wi-Fi', InterfaceIndex: 10, Status: 'Up', Ipv4Addresses: ['192.168.10.42'] },
          { Name: 'Tailscale', InterfaceDescription: 'Tailscale Tunnel', InterfaceIndex: 42, Status: 'Up', Ipv4Addresses: ['100.64.10.5'] },
          { Name: 'Local Area Connection 2', InterfaceDescription: 'ExpressVPN Wintun Userspace Tunnel', InterfaceIndex: 23, Status: 'Disconnected', Ipv4Addresses: ['169.254.10.1'] },
        ],
        [{ InterfaceIndex: 10, RouteMetric: 0, InterfaceMetric: 55, DestinationPrefix: '0.0.0.0/0' }],
        []
      );
      assert.equal(tailscalePlusWifiBase.vpnAdapters.length, 1);
      assert.equal(tailscalePlusWifiBase.defaultRouteUsesVpn, false);

      // Tailscale + ExpressVPN Lightway full-tunnel: both preserved, ExpressVPN promoted as default-route primary, zero false split_tunnel_leak
      const mergedTsFull = mergeExpressVpnClassification(tailscalePlusWifiBase, evpnDedicated);
      assert.equal(mergedTsFull.vpnAdapters.length, 2, 'Tailscale + ExpressVPN packet-filter must both remain in vpnAdapters');
      assert.equal(mergedTsFull.primaryVpnAdapter?.name, 'Wi-Fi (ExpressVPN Packet Filter)');
      assert.equal(mergedTsFull.defaultRouteUsesVpn, true);
      assert.equal(
        mergedTsFull.vpnAdapters.find((a) => a.name === 'Tailscale')?.vendorHint,
        'Tailscale',
        'Coexisting Tailscale adapter must never be mislabeled as ExpressVPN'
      );
      const tsFullCoherence = evaluateSplitTunnelCoherence(
        mergedTsFull.vpnAdapters,
        [
          { LocalAddress: '192.168.10.42', LocalPort: 55004, RemoteAddress: '198.51.100.13', RemotePort: 3031, State: 'Established' },
        ],
        mergedTsFull.defaultRouteUsesVpn
      );
      assert.equal(tsFullCoherence.nodeDaemonSocketsOnVpn, true);
      assert.equal(tsFullCoherence.splitTunnelCoherent, true);

      // Tailscale + ExpressVPN Lightway Split Tunnel enabled: must report honest unverified (null), never false split_tunnel_leak
      const mergedTsSplit = mergeExpressVpnClassification(tailscalePlusWifiBase, evpnSplit);
      assert.equal(mergedTsSplit.vpnAdapters.length, 2);
      assert.equal(mergedTsSplit.defaultRouteUsesVpn, false);
      const tsSplitCoherence = evaluateSplitTunnelCoherence(
        mergedTsSplit.vpnAdapters,
        [
          { LocalAddress: '192.168.10.42', LocalPort: 55005, RemoteAddress: '198.51.100.14', RemotePort: 3031, State: 'Established' },
        ],
        mergedTsSplit.defaultRouteUsesVpn
      );
      assert.equal(tsSplitCoherence.nodeDaemonSocketsOnVpn, null);
      assert.equal(tsSplitCoherence.splitTunnelCoherent, null);
      assert.deepEqual(tsSplitCoherence.leakingLocalAddresses, []);

      // Unrelated Mullvad WireGuard adapter must never be mislabeled as ExpressVPN
      const mergedWithMullvad = mergeExpressVpnClassification(classified, evpnDedicated);
      assert.equal(
        mergedWithMullvad.vpnAdapters.find((a) => a.name === 'Mullvad')?.vendorHint,
        'Mullvad VPN',
        'Mullvad adapter must never be mislabeled as ExpressVPN'
      );

      // Split-half /1 default routes (0.0.0.0/1 + 128.0.0.0/1) on Up ExpressVPN Wintun/OpenVPN adapter
      const splitHalfClassified = classifyNetworkAdapters(
        [
          { Name: 'Wi-Fi', InterfaceDescription: 'Intel Wi-Fi', InterfaceIndex: 10, Status: 'Up', Ipv4Addresses: ['192.168.10.42'] },
          { Name: 'Local Area Connection 2', InterfaceDescription: 'ExpressVPN Wintun Userspace Tunnel', InterfaceIndex: 23, Status: 'Up', Ipv4Addresses: ['10.180.0.2'] },
        ],
        [
          { InterfaceIndex: 10, RouteMetric: 0, InterfaceMetric: 55, DestinationPrefix: '0.0.0.0/0' },
          { InterfaceIndex: 23, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '0.0.0.0/1' },
          { InterfaceIndex: 23, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '128.0.0.0/1' },
        ],
        []
      );
      assert.equal(splitHalfClassified.defaultRouteIfIndex, 23, 'Split-half 0.0.0.0/1 + 128.0.0.0/1 must override 0.0.0.0/0');
      assert.equal(splitHalfClassified.defaultRouteUsesVpn, true);
      const enrichedWintun = mergeExpressVpnClassification(splitHalfClassified, evpnDedicated);
      assert.equal(enrichedWintun.primaryVpnAdapter?.interfaceIndex, 23);
      assert.equal(enrichedWintun.primaryVpnAdapter?.tunnelType, 'wintun');
      assert.equal(enrichedWintun.primaryVpnAdapter?.vendorHint, 'ExpressVPN (LightwayUdp · Dedicated IP)');

      const evpnExe = resolveExpressVpnExecutablePath();
      if (evpnExe !== null) {
        assert.ok(
          /^[A-Za-z]:\\Program Files(?: \(x86\))?\\ExpressVPN\\(?:expressvpnctl\.exe|services\\ExpressVPN\.CLI\.exe)$/i.test(
            evpnExe
          ),
          `resolveExpressVpnExecutablePath must only resolve absolute Program Files binaries (got ${evpnExe})`
        );
      }

      // 1b-3. Universal Windows VPN Coverage Matrix (40+ vendors, native RAS/PPP/IKEv2/SSTP,
      // vendor-agnostic virtual tunnels, IPv6 /1 split-half routes, Cloudflare WARP & Mullvad CLIs,
      // strict zero-false-positive exclusions, and fail-closed opt-in Router-Level VPN Mode)
      const universalVpnMatrix: Array<[string, string]> = [
        ['NordLynx', 'NordLynx Tunnel'],
        ['ProtonVPN', 'ProtonVPN WireGuard Tunnel'],
        ['Mullvad', 'Mullvad WireGuard'],
        ['SurfsharkWireGuard', 'Surfshark Tunnel'],
        ['wgpia0', 'Private Internet Access Network Adapter'],
        ['CyberGhost', 'CyberGhost WireGuard'],
        ['WindscribeWireguard', 'Windscribe Wintun'],
        ['IVPN', 'IVPN WireGuard Tunnel'],
        ['IPVanish', 'IPVanish WireGuard'],
        ['VyprVPN', 'VyprVPN Adapter'],
        ['TunnelBear', 'TunnelBear WireGuard'],
        ['Hide.me', 'Hide.me VPN Tunnel'],
        ['MozillaVPN', 'Mozilla VPN WireGuard'],
        ['AirVPN', 'AirVPN WireGuard'],
        ['Astrill', 'Astrill OpenVPN Adapter'],
        ['AdGuard VPN', 'AdGuard VPN Wintun'],
        ['CloudflareWARP', 'Cloudflare WARP Wintun'],
        ['Hotspot Shield', 'Hotspot Shield Hydra VPN'],
        ['PrivateVPN', 'PrivateVPN TAP'],
        ['PureVPN', 'PureVPN WireGuard'],
        ['TorGuard', 'TorGuard WireGuard'],
        ['Bitdefender VPN', 'Bitdefender VPN Tunnel'],
        ['Norton VPN', 'Norton Secure VPN'],
        ['Avast SecureLine', 'Avast SecureLine VPN'],
        ['AVG Secure VPN', 'AVG Secure VPN'],
        ['McAfee Safe Connect', 'McAfee VPN'],
        ['Kaspersky VPN', 'Kaspersky Secure Connection'],
        ['AmneziaWG', 'AmneziaWG Tunnel'],
        ['VPN - VPN Client', 'VPN Client Adapter - VPN'],
        ['OpenConnect', 'OpenConnect Wintun'],
        ['Tailscale', 'Tailscale Tunnel'],
        ['ZeroTier One', 'ZeroTier Virtual Port'],
        ['wt0', 'NetBird WireGuard'],
        ['Twingate', 'Twingate Wintun Adapter'],
        ['nebula1', 'Nebula Overlay Tunnel'],
        ['Cisco AnyConnect', 'Cisco AnyConnect Secure Mobility Client Virtual Miniport Adapter'],
        ['Cisco Secure Client', 'Cisco Secure Client Virtual Adapter'],
        ['Ethernet 5', 'PANGP Virtual Ethernet Adapter Secure'],
        ['fortissl', 'Fortinet SSL VPN Virtual Ethernet Adapter'],
        ['Pulse Secure', 'Ivanti Virtual Adapter'],
        ['Check Point VPN', 'Check Point Virtual Network Adapter'],
        ['Sophos Connect', 'Sophos SSL VPN Adapter'],
        ['SonicWall', 'SonicWall NetExtender Adapter'],
        ['Zscaler', 'Zscaler Client Connector Wintun'],
        ['AWS Client VPN', 'AWS Client VPN Adapter'],
        ['Azure VPN', 'Azure VPN Client'],
        ['WAN Miniport (IKEv2)', 'WAN Miniport (IKEv2)'],
      ];
      for (const [name, desc] of universalVpnMatrix) {
        assert.equal(isExcludedVirtualAdapter(name, desc), false, `Universal VPN "${name}" must not be excluded`);
        assert.notEqual(matchVpnVendor(name, desc), null, `Universal VPN "${name}" / "${desc}" must match`);
      }

      // Expanded strict anti-false-positive virtual / non-VPN exclusions
      const expandedExclusions: Array<[string, string]> = [
        ['Default Switch', 'Hyper-V Virtual Switch'],
        ['Microsoft IP-HTTPS Platform Adapter', 'IP-HTTPS Interface'],
        ['VirtualBox Host-Only Ethernet Adapter #2', 'Host-Only Network'],
        ['QEMU VirtIO', 'Red Hat VirtIO Ethernet Adapter'],
        ['Parallels Network', 'Parallels Virtual Ethernet Adapter'],
        ['Windows Sandbox', 'vEthernet (Windows Sandbox)'],
        ['RAS Async Adapter', 'RAS Async Adapter'],
        ['Local Area Connection* 10', 'Microsoft Wi-Fi Direct Virtual Adapter'],
        ['WAN Miniport (IP)', 'WAN Miniport (IP)'],
        ['WAN Miniport (PPPOE)', 'WAN Miniport (PPPOE)'],
      ];
      for (const [name, desc] of expandedExclusions) {
        assert.equal(isExcludedVirtualAdapter(name, desc), true, `Non-VPN "${name}" must be excluded`);
        assert.equal(matchVpnVendor(name, desc), null, `Non-VPN "${name}" must never match as VPN`);
      }

      // Windows built-in RAS / PPP / IKEv2 / SSTP VPN omitted from Get-NetAdapter, present via Get-NetIPInterface + Get-VpnConnection
      const rasViaIpIface = classifyNetworkAdapters(
        [
          {
            Name: 'Ethernet',
            InterfaceDescription: 'Intel(R) Ethernet Controller I225-V',
            InterfaceIndex: 12,
            InterfaceType: 6,
            HardwareInterface: true,
            Status: 'Up',
            Ipv4Addresses: ['192.168.10.20'],
          },
        ],
        [
          { InterfaceIndex: 12, RouteMetric: 25, InterfaceMetric: 25, DestinationPrefix: '0.0.0.0/0' },
          { InterfaceIndex: 55, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '0.0.0.0/0' },
        ],
        [{ Name: 'Home IKEv2 VPN', ConnectionStatus: 'Connected', TunnelType: 'Ikev2' }],
        null,
        [
          {
            InterfaceAlias: 'Home IKEv2 VPN',
            InterfaceIndex: 55,
            AddressFamily: 'IPv4',
            ConnectionState: 'Connected',
            Ipv4Addresses: ['10.200.0.4'],
          },
          {
            InterfaceAlias: 'Home IKEv2 VPN',
            InterfaceIndex: 55,
            AddressFamily: 'IPv6',
            ConnectionState: 'Connected',
            Ipv6Addresses: ['fd00:200::4'],
          },
          // Disconnected IP interface must be ignored
          {
            InterfaceAlias: 'Old SSTP VPN',
            InterfaceIndex: 56,
            AddressFamily: 'IPv4',
            ConnectionState: 'Disconnected',
            Ipv4Addresses: ['10.201.0.2'],
          },
        ]
      );
      assert.equal(rasViaIpIface.vpnAdapters.length, 1);
      assert.equal(rasViaIpIface.primaryVpnAdapter?.name, 'Home IKEv2 VPN');
      assert.equal(rasViaIpIface.primaryVpnAdapter?.tunnelType, 'ras_vpn');
      assert.equal(rasViaIpIface.defaultRouteUsesVpn, true);
      assert.deepEqual(rasViaIpIface.primaryVpnAdapter?.ipv4Addresses, ['10.200.0.4']);
      assert.deepEqual(rasViaIpIface.primaryVpnAdapter?.ipv6Addresses, ['fd00:200::4']);

      // Windows built-in RAS VPN omitted from BOTH Get-NetAdapter & Get-NetIPInterface -> synthesized via Get-VpnConnection + os.networkInterfaces() fallback
      const rasViaOsFallback = classifyNetworkAdapters(
        [
          {
            Name: 'Wi-Fi',
            InterfaceDescription: 'Intel Wi-Fi 6E',
            InterfaceIndex: 10,
            InterfaceType: 71,
            HardwareInterface: true,
            Status: 'Up',
            Ipv4Addresses: ['192.168.10.21'],
          },
        ],
        [{ InterfaceIndex: 10, RouteMetric: 0, InterfaceMetric: 45, DestinationPrefix: '0.0.0.0/0' }],
        [
          { Name: 'Office SSTP', ConnectionStatus: 'Connected', TunnelType: 'Sstp' },
          { Name: 'Idle L2TP', ConnectionStatus: 'Disconnected', TunnelType: 'L2tp' },
        ],
        null,
        [],
        {
          'Office SSTP': [
            {
              address: '10.210.1.8',
              netmask: '255.255.255.255',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: false,
              cidr: '10.210.1.8/32',
            },
          ],
        }
      );
      assert.equal(rasViaOsFallback.vpnAdapters.length, 1);
      assert.equal(rasViaOsFallback.primaryVpnAdapter?.name, 'Office SSTP');
      assert.equal(rasViaOsFallback.primaryVpnAdapter?.vendorHint, 'Windows VPN (Sstp)');
      assert.deepEqual(rasViaOsFallback.primaryVpnAdapter?.ipv4Addresses, ['10.210.1.8']);

      // Vendor-agnostic virtual tunnel detection (IF_TYPE_PPP 23, IF_TYPE_PROP_VIRTUAL 53, IF_TYPE_TUNNEL 131)
      // vs strict rejection of hardware NICs, APIPA-only virtual NICs, and excluded virtual switches
      assert.equal(isNonApipaRoutableIp('10.77.0.2'), true);
      assert.equal(isNonApipaRoutableIp('fd12:3456::2'), true);
      assert.equal(isNonApipaRoutableIp('169.254.10.1'), false);
      assert.equal(isNonApipaRoutableIp('127.0.0.1'), false);
      assert.equal(isNonApipaRoutableIp('fe80::1'), false);
      assert.equal(
        matchGenericVirtualTunnelAdapter(
          { Name: 'No-VPN Ethernet', InterfaceDescription: 'Intel I225-V', InterfaceType: 53, HardwareInterface: true },
          ['192.168.10.5'],
          []
        ),
        null,
        'HardwareInterface:true must never match generic virtual tunnel'
      );
      assert.equal(
        matchGenericVirtualTunnelAdapter(
          { Name: 'UnknownVirt0', InterfaceDescription: 'Acme Driver', InterfaceType: 53, HardwareInterface: false },
          ['169.254.42.10'],
          ['fe80::1']
        ),
        null,
        'APIPA/link-local-only virtual adapter must never match generic virtual tunnel'
      );
      assert.equal(
        matchGenericVirtualTunnelAdapter(
          { Name: 'RAS Async Adapter', InterfaceDescription: 'RAS Async Adapter', InterfaceType: 23, HardwareInterface: false },
          ['10.10.10.1'],
          []
        ),
        null,
        'RAS Async Adapter (type 23) must stay excluded'
      );

      const unknownVendorClassified = classifyNetworkAdapters(
        [
          {
            Name: 'Ethernet',
            InterfaceDescription: 'Realtek PCIe 2.5GbE Family Controller',
            InterfaceIndex: 12,
            InterfaceType: 6,
            HardwareInterface: true,
            Status: 'Up',
            Ipv4Addresses: ['192.168.10.25'],
          },
          {
            Name: 'No-VPN Wi-Fi',
            InterfaceDescription: 'Intel Wi-Fi 6E AX211',
            InterfaceIndex: 13,
            InterfaceType: 71,
            HardwareInterface: true,
            Status: 'Up',
            Ipv4Addresses: ['192.168.10.26'],
          },
          {
            Name: 'AcmeStealth0',
            InterfaceDescription: 'Acme Custom Kernel Virtual Interface',
            InterfaceIndex: 70,
            InterfaceType: 53,
            HardwareInterface: false,
            Status: 'Up',
            Ipv4Addresses: ['10.88.7.2'],
          },
          {
            Name: 'CustomPpp0',
            InterfaceDescription: 'Custom Dialer Interface',
            InterfaceIndex: 71,
            InterfaceType: 23,
            HardwareInterface: false,
            Status: 'Up',
            Ipv4Addresses: ['10.89.1.9'],
          },
          {
            Name: 'CustomIpTun0',
            InterfaceDescription: 'Custom Encap Driver',
            InterfaceIndex: 72,
            InterfaceType: 131,
            HardwareInterface: false,
            Status: 'Up',
            Ipv6Addresses: ['fd77:1234::9'],
          },
          {
            Name: 'IdleVirtualApipa',
            InterfaceDescription: 'Unused Virtual Miniport',
            InterfaceIndex: 73,
            InterfaceType: 53,
            HardwareInterface: false,
            Status: 'Up',
            Ipv4Addresses: ['169.254.22.5'],
          },
        ],
        [
          { InterfaceIndex: 12, RouteMetric: 25, InterfaceMetric: 25, DestinationPrefix: '0.0.0.0/0' },
          { InterfaceIndex: 70, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '0.0.0.0/0' },
        ],
        []
      );
      assert.equal(unknownVendorClassified.vpnAdapters.length, 3, 'Generic types 53, 23, 131 with routable IPs must match');
      assert.equal(unknownVendorClassified.primaryVpnAdapter?.name, 'AcmeStealth0');
      assert.equal(unknownVendorClassified.defaultRouteUsesVpn, true);
      assert.equal(
        unknownVendorClassified.vpnAdapters.some((a) => a.name === 'IdleVirtualApipa' || a.name === 'No-VPN Wi-Fi'),
        false,
        'APIPA virtual adapters and physical Wi-Fi renamed No-VPN must never false-positive'
      );

      // IPv6 split-half default routes (::/1 + 8000::/1) override ::/0 on IPv6-only tunnel
      const ipv6SplitHalf = classifyNetworkAdapters(
        [
          { Name: 'Ethernet', InterfaceDescription: 'Intel Ethernet', InterfaceIndex: 12, InterfaceType: 6, HardwareInterface: true, Status: 'Up', Ipv6Addresses: ['2001:db8::10'] },
          { Name: 'wg-v6', InterfaceDescription: 'WireGuard Tunnel', InterfaceIndex: 80, InterfaceType: 53, HardwareInterface: false, Status: 'Up', Ipv6Addresses: ['fd00:wg::2'] },
        ],
        [
          { InterfaceIndex: 12, RouteMetric: 25, InterfaceMetric: 25, DestinationPrefix: '::/0' },
          { InterfaceIndex: 80, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '::/1' },
          { InterfaceIndex: 80, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '8000::/1' },
        ],
        []
      );
      assert.equal(ipv6SplitHalf.defaultRouteIfIndex, 80, 'IPv6 ::/1 + 8000::/1 split-half must override ::/0');
      assert.equal(ipv6SplitHalf.defaultRouteUsesVpn, true);

      // Cloudflare WARP CLI parser & enrichment: full tunnel vs local Proxy-only mode vs disconnected
      const warpConnected = parseCloudflareWarpStatusOutput('Status update: Connected\nSuccess\n');
      assert.equal(warpConnected.connected, true);
      assert.equal(warpConnected.state, 'connected');
      assert.equal(warpConnected.proxyOnlyMode, false);

      const warpProxyOnly = parseCloudflareWarpStatusOutput('Status update: Connected\nMode: Proxy\n');
      assert.equal(warpProxyOnly.connected, false, 'WARP local Proxy-only mode must NEVER claim host-wide VPN protection');
      assert.equal(warpProxyOnly.proxyOnlyMode, true);
      assert.equal(warpProxyOnly.state, 'connected');

      const warpDnsOnlyDoh = parseCloudflareWarpStatusOutput('Status update: Connected\nMode: DoH\n');
      assert.equal(warpDnsOnlyDoh.connected, false, 'WARP DNS-only (DoH) mode must NEVER claim host-wide VPN protection');
      assert.equal(warpDnsOnlyDoh.state, 'connected');
      const warpDnsOnly1111 = parseCloudflareWarpStatusOutput('Status update: Connected\n1.1.1.1 (DNS only)\n');
      assert.equal(warpDnsOnly1111.connected, false, 'WARP 1.1.1.1 (DNS only) mode must NEVER claim host-wide VPN protection');

      // Verify Windows 11 PowerShell probe reads $_.InterfaceType (not $_.ifType alone, which is $null on Win11 Get-NetAdapter)
      const vpnGuardSource = fs.readFileSync(path.join(repoRoot, 'src/server/vpnNetworkGuard.ts'), 'utf8');
      assert.ok(
        vpnGuardSource.includes('$null -ne $_.InterfaceType') && vpnGuardSource.includes('[int]$_.InterfaceType'),
        'vpnNetworkGuard.ts PowerShell probe must read $_.InterfaceType before falling back to $_.ifType'
      );

      const warpDisconnected = parseCloudflareWarpStatusOutput('Status update: Disconnected\nReason: Manual\n');
      assert.equal(warpDisconnected.connected, false);
      assert.equal(warpDisconnected.state, 'disconnected');

      const warpBase = classifyNetworkAdapters(
        [
          { Name: 'CloudflareWARP', InterfaceDescription: 'Cloudflare WARP Wintun', InterfaceIndex: 61, InterfaceType: 53, HardwareInterface: false, Status: 'Up', Ipv4Addresses: ['172.16.0.2'] },
        ],
        [{ InterfaceIndex: 61, RouteMetric: 0, InterfaceMetric: 5, DestinationPrefix: '0.0.0.0/0' }],
        []
      );
      const warpMerged = mergeCloudflareWarpClassification(warpBase, warpConnected);
      assert.equal(warpMerged.primaryVpnAdapter?.vendorHint, 'Cloudflare WARP (Verified)');
      // Proxy-only mode must NOT synthesize a VPN tunnel on plain Wi-Fi
      const warpProxyOnWifi = mergeCloudflareWarpClassification(wifiOnlyBase, warpProxyOnly);
      assert.equal(warpProxyOnWifi.vpnAdapters.length, 0);
      const warpExe = resolveCloudflareWarpExecutablePath();
      if (warpExe !== null) {
        assert.ok(/^[A-Za-z]:\\Program Files(?: \(x86\))?\\Cloudflare\\Cloudflare WARP\\warp-cli\.exe$/i.test(warpExe));
      }

      // Mullvad CLI parser & enrichment: Connected vs Blocked vs Disconnected
      const mullvadConnected = parseMullvadStatusOutput('Connected\nRelay: synthetic-wg-001 (WireGuard)\n');
      assert.equal(mullvadConnected.connected, true);
      assert.equal(mullvadConnected.state, 'connected');
      assert.equal(mullvadConnected.protocol, 'WireGuard');
      const mullvadBlocked = parseMullvadStatusOutput('Blocked: Failure to establish tunnel\n');
      assert.equal(mullvadBlocked.connected, false);
      assert.equal(mullvadBlocked.state, 'blocked');
      const mullvadDisconn = parseMullvadStatusOutput('Disconnected\n');
      assert.equal(mullvadDisconn.connected, false);
      assert.equal(mullvadDisconn.state, 'disconnected');
      const mullvadEnriched = mergeMullvadClassification(classified, mullvadConnected);
      assert.equal(mullvadEnriched.primaryVpnAdapter?.vendorHint, 'Mullvad VPN (WireGuard)');
      const mullvadExe = resolveMullvadExecutablePath();
      if (mullvadExe !== null) {
        assert.ok(/^[A-Za-z]:\\Program Files(?: \(x86\))?\\Mullvad VPN\\(?:resources\\)?mullvad\.exe$/i.test(mullvadExe));
      }

      // Opt-in Router-Level VPN Mode (GL.iNet / pfSense / ExpressVPN Aircove): strictly fail-closed!
      assert.equal(
        evaluateRouterVpnMatch({ routerVpnMode: false, expectedRouterVpnEgressIp: '198.51.100.77' }, '198.51.100.77').verified,
        false,
        'Router-Level VPN Mode OFF must never trigger'
      );
      assert.equal(
        evaluateRouterVpnMatch({ routerVpnMode: true, expectedRouterVpnEgressIp: null }, '198.51.100.77').verified,
        false,
        'Router-Level VPN Mode without expected IP must fail-closed'
      );
      assert.equal(
        evaluateRouterVpnMatch({ routerVpnMode: true, expectedRouterVpnEgressIp: '198.51.100.77' }, null).verified,
        false,
        'Router-Level VPN Mode without live measured IP must fail-closed'
      );
      assert.equal(
        evaluateRouterVpnMatch({ routerVpnMode: true, expectedRouterVpnEgressIp: '198.51.100.77' }, '203.0.113.9').verified,
        false,
        'Router-Level VPN Mode with mismatched ISP egress IP must fail-closed'
      );
      assert.equal(
        evaluateRouterVpnMatch({ routerVpnMode: true, expectedRouterVpnEgressIp: '198.51.100.77' }, '198.51.100.77').verified,
        true,
        'Router-Level VPN Mode with exact expected egress IP match must verify'
      );

      const routerMatched = mergeRouterVpnClassification(
        wifiOnlyBase,
        { routerVpnMode: true, expectedRouterVpnEgressIp: '198.51.100.77' },
        '198.51.100.77'
      );
      assert.equal(routerMatched.vpnAdapters.length, 1);
      assert.equal(routerMatched.primaryVpnAdapter?.tunnelType, 'router_vpn');
      assert.equal(routerMatched.defaultRouteUsesVpn, true);

      const routerDropped = mergeRouterVpnClassification(
        wifiOnlyBase,
        { routerVpnMode: true, expectedRouterVpnEgressIp: '198.51.100.77' },
        '203.0.113.9'
      );
      assert.equal(routerDropped.vpnAdapters.length, 0, 'Dropped router VPN (mismatched IP) must report not_detected');

      // Persisted Router-Level VPN config round-trip & invalid IP rejection
      const persistedRouterCfg = parsePersistedVpnGuardConfig({
        requireVpnForStaking: true,
        routerVpnMode: true,
        expectedRouterVpnEgressIp: '198.51.100.77',
      });
      assert.equal(persistedRouterCfg?.routerVpnMode, true);
      assert.equal(persistedRouterCfg?.expectedRouterVpnEgressIp, '198.51.100.77');
      const persistedBadIpCfg = parsePersistedVpnGuardConfig({
        routerVpnMode: true,
        expectedRouterVpnEgressIp: 'not-a-valid-ip',
      });
      assert.equal(persistedBadIpCfg?.expectedRouterVpnEgressIp, null);

      // 1c. 3-sample hysteresis + staking pause latch + manual resume
      const strictCfg: VpnNetworkGuardConfig = {
        requireVpnForStaking: true,
        autoPauseStakingOnVpnDrop: true,
        egressIpAlertEnabled: false,
        egressIpProbeEnabled: false,
        manualResumeRequired: true,
        dropHysteresisSamples: 3,
      };
      // Transient probe error must not increment drop streak or trigger pause
      const probeErr = evaluateVpnHysteresis({
        vpnDetected: false,
        vpnLinkState: 'unknown',
        splitTunnelCoherent: null,
        probeFailed: true,
        previousConsecutiveDropSamples: 2,
        previousStakingPausedByVpnGuard: false,
        config: strictCfg,
      });
      assert.equal(probeErr.consecutiveDropSamples, 2);
      assert.equal(probeErr.shouldTriggerStakingPause, false);

      const s1 = evaluateVpnHysteresis({
        vpnDetected: true,
        vpnLinkState: 'split_tunnel_leak',
        splitTunnelCoherent: false,
        probeFailed: false,
        previousConsecutiveDropSamples: 0,
        previousStakingPausedByVpnGuard: false,
        config: strictCfg,
      });
      assert.equal(s1.consecutiveDropSamples, 1);
      assert.equal(s1.shouldTriggerStakingPause, false);
      assert.equal(s1.stakingPausedByVpnGuard, false);

      const s2 = evaluateVpnHysteresis({
        vpnDetected: true,
        vpnLinkState: 'split_tunnel_leak',
        splitTunnelCoherent: false,
        probeFailed: false,
        previousConsecutiveDropSamples: s1.consecutiveDropSamples,
        previousStakingPausedByVpnGuard: s1.stakingPausedByVpnGuard,
        config: strictCfg,
      });
      assert.equal(s2.consecutiveDropSamples, 2);
      assert.equal(s2.shouldTriggerStakingPause, false);

      const s3 = evaluateVpnHysteresis({
        vpnDetected: true,
        vpnLinkState: 'split_tunnel_leak',
        splitTunnelCoherent: false,
        probeFailed: false,
        previousConsecutiveDropSamples: s2.consecutiveDropSamples,
        previousStakingPausedByVpnGuard: s2.stakingPausedByVpnGuard,
        config: strictCfg,
      });
      assert.equal(s3.consecutiveDropSamples, 3);
      assert.equal(s3.shouldTriggerStakingPause, true);
      assert.equal(s3.stakingPausedByVpnGuard, true);
      assert.equal(s3.manualResumeRequired, true);

      // Even after VPN recovers, manualResumeRequired keeps staking latched until acknowledged
      const recovered = evaluateVpnHysteresis({
        vpnDetected: true,
        vpnLinkState: 'detected',
        splitTunnelCoherent: true,
        probeFailed: false,
        previousConsecutiveDropSamples: s3.consecutiveDropSamples,
        previousStakingPausedByVpnGuard: s3.stakingPausedByVpnGuard,
        config: strictCfg,
      });
      assert.equal(recovered.consecutiveDropSamples, 0);
      assert.equal(recovered.stakingPausedByVpnGuard, true);
      assert.equal(recovered.manualResumeRequired, true);

      // VpnNetworkGuard instance: policy block & acknowledgeManualResume()
      const guard = new VpnNetworkGuard({
        initialConfig: {
          requireVpnForStaking: true,
          autoPauseStakingOnVpnDrop: true,
          manualResumeRequired: true,
          dropHysteresisSamples: 3,
        },
      });
      try {
        assert.equal(guard.isStakingBlockedByVpnPolicy().blocked, true);
        const blockedResume = guard.acknowledgeManualResume();
        assert.equal(
          blockedResume.ok,
          false,
          'acknowledgeManualResume() must refuse to clear lock when Require VPN is ON and tunnel is missing'
        );
        guard.updateConfig({ requireVpnForStaking: false });
        assert.equal(guard.isStakingBlockedByVpnPolicy().blocked, false);
        const clearedResume = guard.acknowledgeManualResume();
        assert.equal(clearedResume.ok, true);
        assert.equal(clearedResume.status.stakingPausedByVpnGuard, false);
        assert.equal(clearedResume.status.manualResumeRequired, false);
      } finally {
        guard.dispose();
      }

      // 1d. IPv6 global-unicast leak filter (ignoring fe80:: / fc00:: / fd00:: / ::1)
      assert.equal(isGlobalUnicastIpv6('2001:db8:85a3::8a2e:370:7334'), true);
      assert.equal(isGlobalUnicastIpv6('2606:4700:4700::1111'), true);
      assert.equal(isGlobalUnicastIpv6('fe80::1%12'), false);
      assert.equal(isGlobalUnicastIpv6('fc00::1'), false);
      assert.equal(isGlobalUnicastIpv6('fd12:3456:789a::1'), false);
      assert.equal(isGlobalUnicastIpv6('::1'), false);
      assert.equal(isGlobalUnicastIpv6('::'), false);
      assert.equal(isGlobalUnicastIpv6('::ffff:192.168.1.10'), false);

      const ipv6Leak = detectIpv6LeakAddresses(
        [
          {
            name: 'Ethernet',
            interfaceIndex: 12,
            status: 'Up',
            ipv6Addresses: ['fe80::a1b2%12', 'fc00::5', 'fd00::9', '::1', '2606:4700::99'],
          },
          {
            name: 'Mullvad',
            description: 'WireGuard Tunnel',
            interfaceIndex: 44,
            status: 'Up',
            ipv6Addresses: ['2001:db8::44'],
          },
          {
            name: 'vEthernet (WSL)',
            description: 'Hyper-V Virtual Ethernet Adapter',
            interfaceIndex: 30,
            status: 'Up',
            ipv6Addresses: ['2001:db8::30'],
          },
        ],
        new Set([44]),
        new Set(['Mullvad'])
      );
      assert.equal(ipv6Leak.ipv6LeakRisk, true);
      assert.deepEqual(ipv6Leak.ipv6GlobalNonVpnAddresses, ['2606:4700::99']);

      const ipv6Clean = detectIpv6LeakAddresses([
        {
          name: 'Ethernet',
          interfaceIndex: 12,
          status: 'Up',
          ipv6Addresses: ['fe80::a1b2%12', 'fc00::1', 'fd00::1', '::1'],
        },
      ]);
      assert.equal(ipv6Clean.ipv6LeakRisk, false);
      assert.deepEqual(ipv6Clean.ipv6GlobalNonVpnAddresses, []);

      // 1e. DNS / DoH leak evaluator
      const dnsLeaky = evaluateDnsLeakRisk(
        [
          { InterfaceAlias: 'Ethernet', InterfaceIndex: 12, ServerAddresses: ['192.168.1.1', 'fec0:0:0:ffff::1'] },
          { InterfaceAlias: 'vEthernet (WSL)', InterfaceIndex: 30, ServerAddresses: ['8.8.8.8'] },
        ],
        [],
        new Set([44]),
        true
      );
      assert.equal(dnsLeaky.dohEnabled, false);
      assert.equal(dnsLeaky.dnsLeakRisk, true);
      assert.deepEqual(dnsLeaky.dnsServers, ['192.168.1.1']);

      const dnsDohProtected = evaluateDnsLeakRisk(
        [{ InterfaceAlias: 'Ethernet', InterfaceIndex: 12, ServerAddresses: ['1.1.1.1'] }],
        [{ ServerAddress: '1.1.1.1', DohTemplate: 'https://cloudflare-dns.com/dns-query', AutoUpgrade: true }],
        new Set([44]),
        true
      );
      assert.equal(dnsDohProtected.dohEnabled, true);
      assert.equal(dnsDohProtected.dnsLeakRisk, false);

      // 1e-2. Kernel packet-filter VPN DNS interception helper (strict fail-closed criteria)
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedLightway.vpnAdapters, evpnDedicated),
        true,
        'Full-tunnel packet_filter + ExpressVPN Network Lock ON + Split Tunnel OFF + dnsLeakRisk must set kernelVpnDnsIntercepted=true'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(false, mergedLightway.vpnAdapters, evpnDedicated),
        false,
        'dnsLeakRisk=false must return kernelVpnDnsIntercepted=false'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedSplit.vpnAdapters, evpnSplit),
        false,
        'Split Tunnel ON must return kernelVpnDnsIntercepted=false'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedLightway.vpnAdapters, {
          ...evpnDedicated,
          splitTunnelEnabled: null,
        }),
        false,
        'Unknown Split Tunnel state must fail closed (false)'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedLightway.vpnAdapters, {
          ...evpnDedicated,
          networkLockActive: false,
        }),
        false,
        'Network Lock OFF must return kernelVpnDnsIntercepted=false'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedLightway.vpnAdapters, {
          ...evpnDedicated,
          networkLockActive: null,
        }),
        false,
        'Unknown Network Lock state must fail closed (false)'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedLightway.vpnAdapters, evpnDisconnected),
        false,
        'Disconnected ExpressVPN must return kernelVpnDnsIntercepted=false'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, classified.vpnAdapters, evpnDedicated),
        false,
        'Non-packet_filter VPN adapter list must return kernelVpnDnsIntercepted=false'
      );
      assert.equal(
        evaluateKernelVpnDnsInterception(true, mergedLightway.vpnAdapters, null),
        false,
        'Null ExpressVPN telemetry must fail closed (false)'
      );

      // 1f. ML-PoolOps-VPN-KillSwitch firewall rule parser
      assert.equal(VPN_KILLSWITCH_FIREWALL_GROUP, 'ML-PoolOps-VPN-KillSwitch');
      assert.equal(parseKillSwitchFirewallRules('').installed, false);
      const ksActive = parseKillSwitchFirewallRules(
        JSON.stringify([
          { Name: 'ks-allow', Enabled: 'True', Direction: 'Outbound', Action: 'Allow' },
          { Name: 'ks-block', Enabled: 'True', Direction: 'Outbound', Action: 'Block' },
        ])
      );
      assert.equal(ksActive.installed, true);
      assert.equal(ksActive.enabledRuleCount, 2);

      const ksDisabled = parseKillSwitchFirewallRules(
        JSON.stringify([
          { Name: 'ks-allow', Enabled: true, Direction: 'Outbound', Action: 'Allow' },
          { Name: 'ks-block', Enabled: false, Direction: 'Outbound', Action: 'Block' },
        ])
      );
      assert.equal(ksDisabled.installed, false);

      return 'Verified VPN vendor detection vs virtual adapter exclusion, split_tunnel_leak coherence, 3-sample hysteresis + manual resume latch, IPv6 global-unicast leak filter, DNS/DoH risk evaluation, and ML-PoolOps-VPN-KillSwitch parser.';
    });

    // =========================================================================
    // SUITE 2: StakingSafeguardsManager (SNTP, Firewall, Exposure Audit, Honest Mainnet UTXO)
    // =========================================================================
    await runSuite(
      'Suite 2 — StakingSafeguardsManager (SNTP, Firewall, Exposure Audit, Honest Mainnet UTXO)',
      async () => {
      // 2a. SNTP packet build/parse + median math
      const t1 = 1_760_000_000_100;
      const reqBuf = buildSntpRequestPacket(t1);
      assert.equal(reqBuf.length, 48);
      assert.equal(reqBuf[0], 0x23);

      const respBuf = Buffer.alloc(48, 0);
      respBuf[0] = (0 << 6) | (4 << 3) | 4; // LI=0, VN=4, Mode=4 (Server)
      respBuf[1] = 2; // Stratum 2
      reqBuf.subarray(40, 48).copy(respBuf, 24); // Echo Originate Timestamp
      // Simulate local clock +120ms ahead of server with 20ms RTT
      const t2Server = t1 - 120 + 10;
      const t3Server = t2Server + 2;
      const t4Client = t1 + 22;
      writeNtpTimestamp(respBuf, 32, t2Server);
      writeNtpTimestamp(respBuf, 40, t3Server);

      const parsedSntp = parseSntpResponsePacket(respBuf, t1, t4Client, reqBuf.subarray(40, 48));
      assert.ok(parsedSntp, 'Valid RFC 4330 SNTPv4 response must parse');
      assert.ok(Math.abs(parsedSntp.driftMs - 120) <= 1, `Expected ~+120ms drift, got ${parsedSntp.driftMs}`);
      assert.equal(parsedSntp.stratum, 2);

      // Reject Kiss-o'-Death (stratum 0), unsynchronized (LI=3), and wrong originate echo
      const kodBuf = Buffer.from(respBuf);
      kodBuf[1] = 0;
      assert.equal(parseSntpResponsePacket(kodBuf, t1, t4Client, reqBuf.subarray(40, 48)), null);

      const unsyncBuf = Buffer.from(respBuf);
      unsyncBuf[0] = (3 << 6) | (4 << 3) | 4;
      assert.equal(parseSntpResponsePacket(unsyncBuf, t1, t4Client, reqBuf.subarray(40, 48)), null);

      const badEcho = Buffer.alloc(8, 0xaa);
      assert.equal(parseSntpResponsePacket(respBuf, t1, t4Client, badEcho), null);

      assert.equal(computeMedianNumber([500, 12, 10]), 12);
      assert.equal(computeMedianNumber([10, 20, 30, 40]), 25);
      assert.equal(computeMedianNumber([]), null);

      // 2b. w32tm /stripchart & W32Time parsers
      const stripDot = parseW32tmStripchartOutput(
        'Tracking time.cloudflare.com\r\n12:00:01, +00.0150000s\r\n12:00:03, +00.0250000s\r\n12:00:05, +00.0200000s\r\n'
      );
      assert.ok(stripDot);
      assert.equal(stripDot.sampleCount, 3);
      assert.equal(stripDot.driftMs, -20);

      const stripComma = parseW32tmStripchartOutput(
        '12:00:01, -00,0420000s\n12:00:03, -00,0440000s\n12:00:05, -00,0400000s\n'
      );
      assert.ok(stripComma);
      assert.equal(stripComma.driftMs, 42);

      assert.equal(parseW32TimeQueryStatus('Stratum: 3\nSource: time.windows.com', 0), 'running');
      assert.equal(
        parseW32TimeQueryStatus('The following error occurred: The service has not been started. (0x80070426)', 1),
        'stopped'
      );
      assert.equal(parseW32TimeQueryStatus('unexpected output', 1), 'unknown');

      // 2c. Honest 'unknown' startup, offline fail-closed, zero +14ms fake seed / 0.15x shrinkage
      const safeguardsSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'server', 'stakingSafeguards.ts'),
        'utf8'
      );
      assert.equal(
        /\*\s*0\.15\b/.test(safeguardsSrc),
        false,
        'stakingSafeguards.ts must not apply artificial 0.15x clock drift shrinkage'
      );

      let activeMode: 'simulation' | 'mainnet' = 'mainnet';
      const mgr = new StakingSafeguardsManager(
        () => {},
        () => ({
          peerCount: 8,
          isNodeSynced: true,
          lockedUnbondingPoolCount: 2,
          stagingVaultBalanceMl: 500,
          unitLabel: activeMode === 'mainnet' ? 'ML' : 'simML',
          blockHeight: 810_000,
          effectiveMlUsdPrice: 0.1,
          mode: activeMode,
          liveWalletRpcConnected: true,
        }),
        () => {},
        { disableAutoStartupProbes: true }
      );
      try {
        const initState = mgr.getState();
        assert.equal(initState.clockDrift.status, 'unknown', 'Startup clock status must start as unknown');
        assert.equal(initState.clockDrift.driftMs, 0, 'Startup clock drift must not be seeded with fake +14ms');
        assert.equal(initState.clockDrift.measurementMethod, 'unmeasured');

        // Offline fail-closed check (stubbing network clock probe to return null)
        const mgrInternals = mgr as unknown as {
          measureNetworkClockDrift: () => Promise<null | {
            driftMs: number;
            sourceLabel: string;
            measurementMethod: 'sntp';
            measuredSampleCount: number;
          }>;
        };
        mgrInternals.measureNetworkClockDrift = async () => null;
        await mgr.checkClockDrift(true);
        assert.equal(mgr.getState().clockDrift.status, 'unknown');
        assert.equal(mgr.getState().clockDrift.measurementMethod, 'unmeasured');

        // Honest Mainnet UTXO: managedByWalletDaemon=true, consolidateNow() non-green
        activeMode = 'mainnet';
        mgr.syncDerived([]);
        const mainnetUtxo = mgr.getState().utxoConsolidation;
        assert.equal(mainnetUtxo.managedByWalletDaemon, true);
        assert.equal(mainnetUtxo.status, 'managed_by_wallet_daemon');
        assert.equal(mainnetUtxo.utxoCount, null);
        assert.equal(mainnetUtxo.poolCount, 2);
        assert.equal(mainnetUtxo.lockedUnbondingPoolCount, 2);
        assert.equal(mainnetUtxo.lastConsolidationTxHash, null);
        const mainnetConsolidate = mgr.consolidateNow();
        assert.equal(mainnetConsolidate.ok, false, 'Mainnet consolidateNow() must return ok: false (non-green)');
        assert.equal(mainnetConsolidate.managedByWalletDaemon, true);
      } finally {
        mgr.dispose();
      }

      // 2d. Failed w32tm /resync /force returns ok: false + requiresElevation: true (100% mocked, 0 host mutation!)
      {
        const mockCjsPath = path.join(tempRoot, 'stakingSafeguards-mock-test.cjs');
        esbuild.buildSync({
          entryPoints: [path.join(repoRoot, 'src', 'server', 'stakingSafeguards.ts')],
          bundle: true,
          platform: 'node',
          target: 'node22',
          format: 'cjs',
          outfile: mockCjsPath,
        });
        const req = Module.createRequire(import.meta.url);
        const modAny = Module as unknown as {
          _load: (request: string, parent: unknown, isMain: boolean) => unknown;
        };
        const origLoad = modAny._load;
        const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
        let w32tmResyncMockHit = false;
        const mockChildProcess = {
          execFile: (
            file: string,
            args: string[],
            _opts: unknown,
            cb?: (err: Error | null, stdout: string, stderr: string) => void
          ) => {
            const callback = typeof _opts === 'function' ? (_opts as typeof cb) : cb;
            if (/w32tm\.exe$/i.test(file) && Array.isArray(args) && args.includes('/resync')) {
              w32tmResyncMockHit = true;
              callback?.(new Error('Access is denied. (0x80070005)'), '', 'Access is denied. (0x80070005)');
              return;
            }
            if (/w32tm\.exe$/i.test(file) && Array.isArray(args) && args.includes('/query')) {
              callback?.(null, 'Stratum: 3\nSource: time.cloudflare.com', '');
              return;
            }
            callback?.(new Error('Mocked child_process blocked unexpected invocation'), '', '');
          },
          execFileSync: () => {
            throw new Error('Mocked execFileSync');
          },
        };
        delete req.cache[mockCjsPath];
        modAny._load = function patchedCpLoad(request: string, parent: unknown, isMain: boolean): unknown {
          if (request === 'child_process' || request === 'node:child_process') {
            return mockChildProcess;
          }
          return origLoad.call(this, request, parent, isMain);
        };
        try {
          Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
          const mockedMod = req(mockCjsPath) as {
            StakingSafeguardsManager: typeof StakingSafeguardsManager;
          };
          const mockMgr = new mockedMod.StakingSafeguardsManager(
            () => {},
            () => ({
              peerCount: 8,
              isNodeSynced: true,
              lockedUnbondingPoolCount: 0,
              stagingVaultBalanceMl: 100,
              unitLabel: 'ML',
              blockHeight: 810_000,
              effectiveMlUsdPrice: 0.1,
              mode: 'mainnet',
            }),
            () => {},
            { disableAutoStartupProbes: true }
          );
          try {
            (
              mockMgr as unknown as {
                measureNetworkClockDrift: () => Promise<{
                  driftMs: number;
                  sourceLabel: string;
                  measurementMethod: 'sntp';
                  measuredSampleCount: number;
                }>;
              }
            ).measureNetworkClockDrift = async () => ({
              driftMs: 18,
              sourceLabel: 'mock-sntp',
              measurementMethod: 'sntp',
              measuredSampleCount: 3,
            });
            const syncRes = await mockMgr.triggerWindowsTimeSync();
            assert.equal(w32tmResyncMockHit, true, 'Mocked w32tm /resync must be exercised');
            assert.equal(syncRes.ok, false, 'Failed w32tm /resync must return ok: false');
            assert.equal(syncRes.requiresElevation, true, 'Failed w32tm /resync must set requiresElevation: true');
            assert.equal(syncRes.remediationCommand, WINDOWS_TIME_RESYNC_REMEDIATION);
            assert.equal(mockMgr.getState().clockDrift.lastSyncSucceeded, false);
            assert.equal(mockMgr.getState().clockDrift.requiresElevationForResync, true);
          } finally {
            mockMgr.dispose();
          }
        } finally {
          modAny._load = origLoad;
          if (origPlatformDesc) {
            Object.defineProperty(process, 'platform', origPlatformDesc);
          }
        }
      }

      // 2e. PowerShell firewall JSON parser
      const fwVerified = parseFirewallAuditJson(
        JSON.stringify({
          activeProfile: 'Private',
          rules: [
            {
              DisplayName: 'ML-PoolOps - Mintlayer node-daemon (P2P In)',
              Enabled: 'True',
              Action: 'Allow',
              Direction: 'Inbound',
              Profile: 'Private, Domain',
              LocalPort: '3031',
              Protocol: 'TCP',
              Program: 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\bin\\node-daemon.exe',
            },
          ],
        })
      );
      assert.equal(fwVerified.firewallRuleStatus, 'verified');
      assert.equal(fwVerified.actionVerified, true);
      assert.equal(fwVerified.programVerified, true);
      assert.equal(fwVerified.portVerified, true);
      assert.equal(fwVerified.publicProfileWarning, false);

      const fwPublicWarn = parseFirewallAuditJson(
        JSON.stringify({
          activeProfile: 'Public',
          rules: [
            {
              DisplayName: 'ML-PoolOps - Mintlayer node-daemon (P2P In)',
              Enabled: 'True',
              Action: 'Allow',
              Direction: 'Inbound',
              Profile: 'Private, Domain',
              LocalPort: '3031',
              Protocol: 'TCP',
              Program: 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\bin\\node-daemon.exe',
            },
          ],
        })
      );
      assert.equal(fwPublicWarn.firewallRuleStatus, 'verified');
      assert.equal(fwPublicWarn.publicProfileWarning, true);

      const fwBlockOverride = parseFirewallAuditJson(
        JSON.stringify({
          activeProfile: 'Private',
          rules: [
            {
              DisplayName: 'ML-PoolOps - Mintlayer node-daemon (P2P In)',
              Enabled: 'True',
              Action: 'Allow',
              Direction: 'Inbound',
              Profile: 'Private',
              LocalPort: '3031',
              Protocol: 'TCP',
              Program: 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\bin\\node-daemon.exe',
            },
            {
              DisplayName: 'Block Mintlayer P2P',
              Enabled: 'True',
              Action: 'Block',
              Direction: 'Inbound',
              Profile: 'Any',
              LocalPort: '3031',
              Protocol: 'TCP',
              Program: 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\bin\\node-daemon.exe',
            },
          ],
        })
      );
      assert.equal(fwBlockOverride.firewallRuleStatus, 'block_rule_detected');
      assert.equal(fwBlockOverride.actionVerified, false);

      // 2f. Host exposure audit helpers
      const exposed = parseExposedRpcSockets([
        { ProcessName: 'node-daemon', OwningProcess: 1001, LocalAddress: '127.0.0.1', LocalPort: 3030 },
        { ProcessName: 'wallet-rpc-daemon', OwningProcess: 1002, LocalAddress: '::1', LocalPort: 3034 },
        { ProcessName: 'node-daemon', OwningProcess: 1001, LocalAddress: '0.0.0.0', LocalPort: 3031 }, // P2P port allowed
        { ProcessName: 'node-daemon', OwningProcess: 1003, LocalAddress: '0.0.0.0', LocalPort: 3030 }, // EXPOSED!
        { ProcessName: 'wallet-rpc-daemon', OwningProcess: 1004, LocalAddress: '0.0.0.0', LocalPort: 3034 }, // EXPOSED!
      ]);
      assert.equal(exposed.length, 2);
      assert.ok(exposed.some((s) => s.localAddress === '0.0.0.0' && s.localPort === 3030));
      assert.ok(exposed.some((s) => s.localAddress === '0.0.0.0' && s.localPort === 3034));

      assert.equal(normalizeHostNetworkProfile(0), 'Public');
      assert.equal(normalizeHostNetworkProfile('Public'), 'Public');
      assert.equal(normalizeHostNetworkProfile(1), 'Private');
      assert.equal(normalizeHostNetworkProfile('DomainAuthenticated'), 'DomainAuthenticated');
      assert.equal(normalizeHostNetworkProfile('something-else'), 'Unknown');

      assert.equal(
        evaluateDefenderExclusionPaths(['C:\\Users\\Op\\AppData\\Local\\ML-PoolOps'], 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\mainnet-ssd').status,
        'verified'
      );
      assert.equal(
        evaluateDefenderExclusionPaths(['D:\\OtherDir'], 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\mainnet-ssd').status,
        'not_excluded'
      );
      assert.equal(
        evaluateDefenderExclusionPaths(null, 'C:\\Users\\Op\\AppData\\Local\\ML-PoolOps\\mainnet-ssd', true).status,
        'unverified'
      );

      // 2g. clampFragmentThresholdCount (4..50)
      assert.equal(clampFragmentThresholdCount(1), 4);
      assert.equal(clampFragmentThresholdCount(4), 4);
      assert.equal(clampFragmentThresholdCount(25), 25);
      assert.equal(clampFragmentThresholdCount(50), 50);
      assert.equal(clampFragmentThresholdCount(200), 50);
      assert.equal(clampFragmentThresholdCount(Number.NaN), 12);

      return 'Verified RFC 4330 SNTP build/parse + median, w32tm stripchart/status parsers, unknown startup + offline fail-closed + failed w32tm ok:false/requiresElevation:true, firewall JSON (verified/block_rule_detected/publicProfileWarning), exposed RPC sockets + Defender audit, honest Mainnet UTXO, and 4..50 threshold clamp.';
    });

    // =========================================================================
    // SUITE 3: PcResourceGuard, Windows Update & UPS Power Guard
    // =========================================================================
    await runSuite('Suite 3 — PcResourceGuard, Windows Update & UPS Power Guard', async () => {
      const guard = new PcResourceGuard(
        () => {},
        () => ({ activePoolCount: 3, isHeavySyncing: false }),
        () => {}
      );
      try {
        // 3a. All 4 scaling tiers + 8 GB min-RAM tolerance
        const cons16 = guard.computeTierPreview('conservative', 16, 8);
        const bal16 = guard.computeTierPreview('balanced', 16, 8);
        const hc16 = guard.computeTierPreview('high_capacity', 16, 8);
        const unr16 = guard.computeTierPreview('unrestricted', 16, 8, 250);
        assert.ok(cons16.maxPools > 0 && cons16.maxPools <= bal16.maxPools);
        assert.ok(bal16.maxPools <= hc16.maxPools);
        assert.equal(unr16.maxPools, 250);
        assert.equal(unr16.limitingFactor, 'unrestricted');

        // 8 GB usable tolerance (7.7 GB with iGPU reserved RAM passes; 6.0 GB blocked)
        const ram77 = guard.computeTierPreview('conservative', 7.7, 4);
        assert.ok(ram77.maxPools > 0 && ram77.limitingFactor !== 'below_min_ram');
        const ram60 = guard.computeTierPreview('conservative', 6.0, 4);
        assert.equal(ram60.maxPools, 0);
        assert.equal(ram60.limitingFactor, 'below_min_ram');

        // 3b. Unrestricted Low-Disk Brake server-side lock + canScalePoolsTo()
        guard.updateConfig({ scalingTier: 'unrestricted', lowDiskBrakeEnabled: false, customPoolCap: 100 });
        assert.equal(
          guard.getState().config.lowDiskBrakeEnabled,
          true,
          'Unrestricted tier must enforce lowDiskBrakeEnabled: true server-side'
        );
        guard.hydrateConfig({ scalingTier: 'unrestricted', lowDiskBrakeEnabled: false });
        assert.equal(guard.getState().config.lowDiskBrakeEnabled, true);

        guard.triggerDrill('low_disk_emergency_brake');
        assert.equal(guard.canScalePoolsTo(4, 3).allowed, false);
        assert.equal(guard.canScalePoolsTo(2, 3).allowed, true, 'Scaling down must remain allowed');

        let criticalCbFired = false;
        guard.setCriticalDiskCallback(() => {
          criticalCbFired = true;
        });
        guard.triggerDrill('critical_disk_quiesce');
        assert.equal(guard.getState().lowDiskBrake.criticalDiskActionPending, true);
        assert.equal(criticalCbFired, true);
        guard.triggerDrill('normal');

        // 3c. 3-sample hysteresis
        let h = createHysteresisState(3, false);
        let t = evaluateHysteresisTransition(h, true);
        assert.equal(t.next.active, false);
        assert.equal(t.next.consecutiveMatches, 1);
        assert.equal(t.flipped, false);
        t = evaluateHysteresisTransition(t.next, true);
        assert.equal(t.next.active, false);
        assert.equal(t.next.consecutiveMatches, 2);
        // Transient drop resets count
        t = evaluateHysteresisTransition(t.next, false);
        assert.equal(t.next.active, false);
        assert.equal(t.next.consecutiveMatches, 0);
        // 3 consecutive matches flips active -> true
        t = evaluateHysteresisTransition(t.next, true);
        t = evaluateHysteresisTransition(t.next, true);
        t = evaluateHysteresisTransition(t.next, true);
        assert.equal(t.next.active, true);
        assert.equal(t.flipped, true);
        h = t.next;
        assert.equal(evaluateHysteresisTransition(h, false).next.active, true);

        // 3d. setDataDirProbePath + real measureDirectorySizeBytes
        const chainDir = path.join(tempRoot, 'real-chain-dir');
        fs.mkdirSync(path.join(chainDir, 'blocks'), { recursive: true });
        fs.writeFileSync(path.join(chainDir, 'a.bin'), Buffer.alloc(65_536, 1));
        fs.writeFileSync(path.join(chainDir, 'blocks', 'b.bin'), Buffer.alloc(4_096, 2));
        const measuredBytes = await measureDirectorySizeBytes(chainDir);
        assert.equal(measuredBytes, 69_632);
        assert.equal(await measureDirectorySizeBytes(path.join(tempRoot, 'does-not-exist')), null);

        guard.setDataDirProbePath(chainDir);
        const measuredGb = await guard.measureChainDataDirGb(chainDir, true);
        assert.equal(measuredGb, 0);
        assert.equal(guard.getState().metrics.dataDirProbePath, path.resolve(chainDir));

        // 3e. Honest enforcementMode (never fake "Throttling Active")
        assert.equal(guard.getState().cpuThrottling.enforcementMode, 'reported_only');
        guard.setWatchdogManagesPriority(true);
        assert.equal(guard.getState().cpuThrottling.enforcementMode, 'ps_script_only');
        const badPidApply = guard.tryApplyProcessPriority([999_999_999], 'BelowNormal');
        assert.notEqual(badPidApply.enforcementMode, 'enforced');
        guard.triggerDrill('heavy_initial_sync');
        assert.equal(
          guard.getState().metrics.cpuLabel.includes('Throttling Active'),
          false,
          'cpuLabel must never claim fake "Throttling Active"'
        );
        guard.triggerDrill('normal');

        // 3f. Windows Update registry parsers (pending reboot & Active Hours)
        const regSample = [
          'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings',
          '    ActiveHoursStart    REG_DWORD    0x8',
          '    ActiveHoursEnd    REG_DWORD    0x17',
          '    PauseUpdatesExpiryTime    REG_SZ    2026-12-20T00:00:00Z',
          '    PendingFileRenameOperations    REG_MULTI_SZ    \\??\\C:\\Temp\\old.dll\\0\\0',
        ].join('\r\n');
        assert.equal(parseRegQueryDword(regSample, 'ActiveHoursStart'), 8);
        assert.equal(parseRegQueryDword(regSample, 'ActiveHoursEnd'), 23);
        assert.equal(parseRegQueryString(regSample, 'PauseUpdatesExpiryTime'), '2026-12-20T00:00:00Z');
        assert.equal(parseRegQueryHasMultiSzEntries(regSample, 'PendingFileRenameOperations'), true);
        assert.equal(
          parseRegQueryHasMultiSzEntries('    PendingFileRenameOperations    REG_MULTI_SZ    \\0\\0', 'PendingFileRenameOperations'),
          false
        );

        const wuPending = parseWindowsUpdateGuardStatus({
          activeHoursStart: 8,
          activeHoursEnd: 23,
          cbsRebootPending: true,
          wuRebootRequired: true,
          maintenanceWindow: { enabled: true, startHour: 2, endHour: 5 },
        });
        assert.equal(wuPending.pendingReboot, true);
        assert.equal(wuPending.pendingRebootSources.length, 2);
        assert.equal(wuPending.maintenanceWindowAligned, true);

        const wuMisaligned = parseWindowsUpdateGuardStatus({
          activeHoursStart: 0,
          activeHoursEnd: 18,
          cbsRebootPending: false,
          maintenanceWindow: { enabled: true, startHour: 2, endHour: 5 },
        });
        assert.equal(wuMisaligned.pendingReboot, false);
        assert.equal(wuMisaligned.maintenanceWindowAligned, false);

        // 3g. UPS battery threshold evaluation & recordDesktopPowerEvent
        const parsedPower = parseWindowsPowerProbeOutput(
          JSON.stringify({
            PowerLineStatus: 'Offline',
            BatteryChargeStatus: 'Low',
            BatteryLifePercent: 0.12,
            BatteryLifeRemaining: 240,
          })
        );
        assert.equal(parsedPower.powerSource, 'battery');
        assert.equal(parsedPower.batteryPercent, 12);
        assert.equal(parsedPower.estimatedRuntimeMinutes, 4);

        const critEval = evaluateUpsPowerThreshold({
          powerSource: 'battery',
          batteryPercent: 12,
          estimatedRuntimeMinutes: 10,
          config: { criticalPowerThresholdPct: 15, criticalRuntimeMinutes: 5, autoQuiesceOnCriticalPower: true },
        });
        assert.equal(critEval.isCriticalPower, true);
        assert.equal(critEval.shouldAutoQuiesce, true);

        const healthyBatEval = evaluateUpsPowerThreshold({
          powerSource: 'battery',
          batteryPercent: 60,
          estimatedRuntimeMinutes: 45,
          config: { criticalPowerThresholdPct: 15, criticalRuntimeMinutes: 5, autoQuiesceOnCriticalPower: true },
        });
        assert.equal(healthyBatEval.onBatteryOrUps, true);
        assert.equal(healthyBatEval.isCriticalPower, false);
        assert.equal(healthyBatEval.shouldAutoQuiesce, false);

        guard.updateUpsPowerConfig({ criticalPowerThresholdPct: 15, autoQuiesceOnCriticalPower: true });
        const batEv = guard.recordDesktopPowerEvent({
          event: 'on-battery',
          timestampIso: new Date().toISOString(),
          onBattery: true,
          batteryPercent: 10,
        });
        assert.equal(batEv.shouldQuiesce, true);
        assert.equal(batEv.actionTaken, 'quiesce_recommended');
        assert.equal(batEv.upsPower.quiesceTriggered, true);

        const acEv = guard.recordDesktopPowerEvent({
          event: 'on-ac',
          timestampIso: new Date().toISOString(),
          onBattery: false,
        });
        assert.equal(acEv.shouldQuiesce, false);
        assert.equal(acEv.actionTaken, 'ac_power_restored');
        assert.equal(acEv.upsPower.powerSource, 'ac');
        assert.equal(acEv.upsPower.quiesceTriggered, false);
      } finally {
        guard.dispose();
      }

      return 'Verified 4 scaling tiers, 7.5 GB usable RAM tolerance, Unrestricted Low-Disk Brake lock, 3-sample hysteresis, real dir measurement, honest enforcementMode, Windows Update registry parsers, and UPS power threshold + desktop power events.';
    });

    // =========================================================================
    // SUITE 4: StartupController, ConfigSync, UserDataStore & FullStackUpdateEngine
    // =========================================================================
    await runSuite(
      'Suite 4 — StartupController, ConfigSync, UserDataStore & FullStackUpdateEngine',
      async () => {
      // 4a. StartupController.recordCleanShutdown({ mode: 'hud_only' }) never fabricates daemon flush
      const startup = new StartupController(
        () => {},
        () => ({
          version: 'v1.5.0',
          nodeBind: '127.0.0.1:3030',
          walletBind: '127.0.0.1:3034',
          dataDir: path.join(tempRoot, 'mainnet-ssd'),
          autopilotEnabled: true,
          mode: 'mainnet',
        }),
        () => {}
      );
      try {
        const hudOnlyRec = startup.recordCleanShutdown({ mode: 'hud_only' });
        assert.equal(hudOnlyRec.mode, 'hud_only');
        assert.equal(hudOnlyRec.daemonsActuallyStopped, false);
        assert.equal(hudOnlyRec.verifiedCleanFlush, false);
        assert.equal(hudOnlyRec.walletStoppedFirstAt, null);
        assert.equal(hudOnlyRec.nodeStoppedSecondAt, null);

        const realStopRec = startup.recordCleanShutdown({
          mode: 'stop_staking_and_daemons',
          daemonsActuallyStopped: true,
          stakingStoppedViaRpc: true,
          nodeShutdownViaRpc: true,
          walletStoppedFirstAt: '2026-12-11T00:00:01.000Z',
          nodeStoppedSecondAt: '2026-12-11T00:00:02.000Z',
        });
        assert.equal(realStopRec.daemonsActuallyStopped, true);
        assert.equal(realStopRec.verifiedCleanFlush, true);
      } finally {
        startup.dispose();
      }

      // 4b. ConfigSync marks free offline ports as 'offline_port_free' (never 'synced')
      const freeNodePort = await findFreePort(43100);
      const freeWalletPort = await findFreePort(freeNodePort + 10);
      const cfgUserData = path.join(tempRoot, 'cfg-sync-user-data');
      process.env.MINTLAYER_NODE_RPC_URL = `http://127.0.0.1:${freeNodePort}`;
      process.env.MINTLAYER_WALLET_RPC_URL = `http://127.0.0.1:${freeWalletPort}`;
      const cfgEngine = new ConfigUpdateEngine(
        () => {},
        () => {},
        cfgUserData
      );
      let mockRpcServer: http.Server | null = null;
      try {
        await cfgEngine.runLocalDiscoveryAndCookieSync(false);
        const offlineState = cfgEngine.getState();
        assert.equal(offlineState.nodeRpc.status, 'offline_port_free');
        assert.equal(offlineState.nodeRpc.daemonReachable, false);
        assert.equal(offlineState.walletRpc.status, 'offline_port_free');
        assert.equal(offlineState.walletRpc.daemonReachable, false);
        assert.equal(offlineState.overallState, 'offline');

        // Also confirm real JSON-RPC responder transitions nodeRpc -> 'synced'
        mockRpcServer = http.createServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '00' }));
        });
        await new Promise<void>((resolve) => mockRpcServer!.listen(freeNodePort, '127.0.0.1', resolve));
        await cfgEngine.runLocalDiscoveryAndCookieSync(false);
        assert.equal(cfgEngine.getState().nodeRpc.status, 'synced');
        assert.equal(cfgEngine.getState().nodeRpc.daemonReachable, true);
        assert.equal(cfgEngine.getState().walletRpc.status, 'offline_port_free');
      } finally {
        if (mockRpcServer) {
          await new Promise<void>((resolve) => mockRpcServer!.close(() => resolve()));
        }
        cfgEngine.dispose();
      }

      // 4c. verifyConfinedManagedBinaryPath rejects outside-root, wrong-basename, and symlink/junction escapes
      const binRoot = path.join(tempRoot, 'confined-bin');
      const outsideRoot = path.join(tempRoot, 'outside-bin');
      fs.mkdirSync(path.join(binRoot, 'v1.5.0'), { recursive: true });
      fs.mkdirSync(outsideRoot, { recursive: true });
      const validNodeExe = path.join(binRoot, 'v1.5.0', 'node-daemon.exe');
      const wrongNameExe = path.join(binRoot, 'v1.5.0', 'evil-binary.exe');
      const outsideNodeExe = path.join(outsideRoot, 'node-daemon.exe');
      fs.writeFileSync(validNodeExe, 'MZ-valid', 'utf8');
      fs.writeFileSync(wrongNameExe, 'MZ-wrong', 'utf8');
      fs.writeFileSync(outsideNodeExe, 'MZ-outside', 'utf8');

      assert.ok(verifyConfinedManagedBinaryPath(validNodeExe, binRoot, 'node-daemon.exe'));
      assert.equal(verifyConfinedManagedBinaryPath(outsideNodeExe, binRoot, 'node-daemon.exe'), null);
      assert.equal(verifyConfinedManagedBinaryPath(wrongNameExe, binRoot, 'node-daemon.exe'), null);
      assert.equal(
        verifyConfinedManagedBinaryPath(path.join(binRoot, '..', 'outside-bin', 'node-daemon.exe'), binRoot, 'node-daemon.exe'),
        null
      );

      // Test real directory junction / symlink escape
      const escapeLinkDir = path.join(binRoot, 'v1.5.1-link');
      try {
        fs.symlinkSync(outsideRoot, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir');
        const escapedTarget = path.join(escapeLinkDir, 'node-daemon.exe');
        assert.equal(
          verifyConfinedManagedBinaryPath(escapedTarget, binRoot, 'node-daemon.exe'),
          null,
          'Symlink/junction escaping binRoot must be rejected by verifyConfinedManagedBinaryPath'
        );
      } catch {
        // Skip only if OS forbids even directory junctions
      }

      // 4d. LocalUserDataStore persists & round-trips all new protection preferences
      const storeUserData = path.join(tempRoot, 'store-roundtrip-user-data');
      process.env.ML_POOLOPS_USER_DATA_DIR = storeUserData;
      const store = new LocalUserDataStore(repoRoot);
      store.saveUserProfile({
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        mainWalletDepositAddress: '',
        coldDecommissionAddress: '',
        backupExported: false,
        spotCheckVerified: false,
        safeguards: {
          autoConsolidateEnabled: false,
          fragmentThresholdCount: 99, // must clamp to 50
          clockAutoSyncEnabled: false,
        },
        authMode: 'user_pass',
        autoRollbackOnFailure: false,
        autoInstallEnabled: false,
        vpnGuard: {
          requireVpnForStaking: true,
          autoPauseStakingOnVpnDrop: true,
          egressIpAlertEnabled: true,
          egressIpProbeEnabled: true,
          manualResumeRequired: true,
          pinnedAdapterName: 'Mullvad',
          dropHysteresisSamples: 4,
        },
        alertNotifier: {
          enabled: true,
          provider: 'webhook',
          cooldownSeconds: 600,
          respectQuietHours: true,
          urgentOverrideQuietHours: true,
          redactAddressesAndBalances: true,
          subscribedEvents: ['vpn_dropped', 'clock_drift'],
          ...({ secretUrlOrToken: 'https://must-be-stripped.example/secret' } as Record<string, unknown>),
        },
        hudSecurity: {
          contentProtectionEnabled: true,
          idleLockMinutes: 20,
          lockOnWindowsLockScreen: true,
          closeToTrayOnClose: false,
        },
        upsPower: {
          criticalPowerThresholdPct: 22,
          criticalRuntimeMinutes: 8,
          autoQuiesceOnCriticalPower: true,
        },
        watchdogConfig: {
          autoResumeAfterReboot: true,
          keepPcAwakeWhileStaking: true,
          expressVpnDropGuard: true,
          vpnDropGuard: true,
          minimizeToTrayOnClose: false,
          vpnCheckupCompleted: {} as unknown as {
            launchAndConnectOnStartup: boolean;
            pinnedSingleNearbyCity: boolean;
            matchedSplitTunneling: boolean;
          },
        },
      });

      const reloaded = store.loadUserProfile();
      assert.ok(reloaded);
      assert.equal(reloaded.safeguards?.autoConsolidateEnabled, false);
      assert.equal(reloaded.safeguards?.fragmentThresholdCount, 50);
      assert.equal(reloaded.safeguards?.clockAutoSyncEnabled, false);
      assert.equal(reloaded.authMode, 'user_pass');
      assert.equal(reloaded.autoRollbackOnFailure, false);
      assert.equal(reloaded.autoInstallEnabled, false);
      assert.equal(reloaded.vpnGuard?.requireVpnForStaking, true);
      assert.equal(reloaded.vpnGuard?.pinnedAdapterName, 'Mullvad');
      assert.equal(reloaded.vpnGuard?.dropHysteresisSamples, 4);
      assert.equal(reloaded.alertNotifier?.provider, 'webhook');
      assert.equal(reloaded.alertNotifier?.cooldownSeconds, 600);
      const rawProfileDisk = fs.readFileSync(path.join(storeUserData, 'user-profile.json'), 'utf8');
      assert.equal(
        rawProfileDisk.includes('must-be-stripped'),
        false,
        'user-profile.json must strip any accidental secret fields from alertNotifier'
      );
      assert.equal(reloaded.hudSecurity?.idleLockMinutes, 20);
      assert.equal(reloaded.hudSecurity?.closeToTrayOnClose, false);
      assert.equal(reloaded.upsPower?.criticalPowerThresholdPct, 22);
      assert.equal(reloaded.upsPower?.criticalRuntimeMinutes, 8);
      assert.equal(
        reloaded.watchdogConfig?.vpnCheckupCompleted.launchAndConnectOnStartup,
        false,
        'vpnCheckupCompleted.launchAndConnectOnStartup must default to false when unset'
      );

      // 4e. FullStackUpdateEngine defaults preservedAssets verifiedIntact: false
      const fuCfg = new ConfigUpdateEngine(() => {}, () => {}, path.join(tempRoot, 'fu-cfg'));
      const fuStartup = new StartupController(
        () => {},
        () => ({
          version: 'v1.5.0',
          nodeBind: '127.0.0.1:3030',
          walletBind: '127.0.0.1:3034',
          dataDir: tempRoot,
          autopilotEnabled: true,
        }),
        () => {}
      );
      const fullStack = new FullStackUpdateEngine(
        () => {},
        fuCfg,
        fuStartup,
        () => ({
          vaultChecksumShort: 'ABCD1234',
          activePoolCount: 2,
          activeHoldCount: 0,
          mainWalletAddr: generateDeterministicMintlayerAddress('mtc', 'pc-vpn-test-main'),
          coldDecommissionAddr: generateDeterministicMintlayerAddress('mtc', 'pc-vpn-test-cold'),
          auditLogCount: 5,
          watchdogSummary: 'Active',
        }),
        () => {}
      );
      try {
        const initAssets = fullStack.getState().appSelfUpdate.preservedAssets;
        assert.ok(initAssets.length > 0);
        for (const item of initAssets) {
          assert.equal(
            item.verifiedIntact,
            false,
            `FullStackUpdateEngine asset "${item.id}" must default to verifiedIntact: false`
          );
        }
        fullStack.markPreservedAssetsVerified(true);
        for (const item of fullStack.getState().appSelfUpdate.preservedAssets) {
          assert.equal(item.verifiedIntact, true);
        }
      } finally {
        fullStack.dispose();
        fuStartup.dispose();
        fuCfg.dispose();
      }

      // 4f. OrchestratorEngine adaptive unref()'d polling timers + dispose() cleanup (Bug #3)
      //     & honest executeGracefulShutdown('stop_staking_and_daemons') ok: stopRes.ok propagation (Bug #6a)
      const orchSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'server', 'orchestratorEngine.ts'),
        'utf8'
      );
      const upsScheduleIdx = orchSrc.indexOf('private scheduleNextUpsPowerPoll(): void');
      assert.ok(upsScheduleIdx > 0, 'orchestratorEngine.ts must define scheduleNextUpsPowerPoll()');
      const upsScheduleSnippet = orchSrc.slice(upsScheduleIdx, upsScheduleIdx + 900);
      assert.ok(
        upsScheduleSnippet.includes("powerSource === 'battery' || powerSource === 'ups' ? 30_000 : 5 * 60_000") &&
          upsScheduleSnippet.includes('this.upsPowerPollTimer.unref?.()'),
        'scheduleNextUpsPowerPoll() must use adaptive 30s/5m cadence and call unref()'
      );
      assert.ok(
        orchSrc.includes('this.startupProbesTimer.unref?.()') &&
          orchSrc.includes('this.windowsUpdatePollTimer.unref?.()') &&
          orchSrc.includes('this.hostExposurePollTimer.unref?.()'),
        'Startup probes, Windows Update, and Host Exposure timers must all call unref()'
      );
      const disposeIdx = orchSrc.indexOf('public dispose(): void');
      assert.ok(disposeIdx > 0, 'orchestratorEngine.ts must define dispose()');
      const disposeSnippet = orchSrc.slice(disposeIdx, disposeIdx + 1_300);
      for (const expectedCleanup of [
        'this.disposed = true;',
        'clearTimeout(this.startupProbesTimer)',
        'clearTimeout(this.upsPowerPollTimer)',
        'clearInterval(this.windowsUpdatePollTimer)',
        'clearInterval(this.hostExposurePollTimer)',
      ]) {
        assert.ok(
          disposeSnippet.includes(expectedCleanup),
          `OrchestratorEngine.dispose() must include ${expectedCleanup}`
        );
      }

      const execShutdownIdx = orchSrc.indexOf('public async executeGracefulShutdown(');
      assert.ok(execShutdownIdx > 0);
      const execShutdownSnippet = orchSrc.slice(execShutdownIdx, execShutdownIdx + 2_600);
      assert.ok(
        execShutdownSnippet.includes('ok: stopRes.ok,'),
        'executeGracefulShutdown(stop_staking_and_daemons) must propagate ok: stopRes.ok'
      );

      // Behavioral verification of executeGracefulShutdown('stop_staking_and_daemons') propagating stopRes.ok
      const origUserDataForOrch = process.env.ML_POOLOPS_USER_DATA_DIR;
      process.env.ML_POOLOPS_USER_DATA_DIR = path.join(tempRoot, 'orch-shutdown-regression');
      const orchFail = new OrchestratorEngine();
      try {
        (orchFail as unknown as { executeGracefulDaemonStop: () => Promise<unknown> }).executeGracefulDaemonStop =
          async () => ({
            ok: false,
            stakingStoppedViaRpc: false,
            walletClosedViaRpc: false,
            nodeShutdownViaRpc: false,
            daemonsActuallyStopped: false,
            walletStoppedFirstAt: null,
            nodeStoppedSecondAt: null,
            warnings: ['wallet-rpc-daemon unreachable during test'],
          });
        const failRes = await orchFail.executeGracefulShutdown('stop_staking_and_daemons');
        assert.equal(failRes.ok, false, 'executeGracefulShutdown must return ok: false when daemon stop fails');
        assert.equal(failRes.mode, 'stop_staking_and_daemons');
        assert.equal(failRes.daemonsActuallyStopped, false);
        assert.equal(failRes.verifiedCleanFlush, false);
        assert.equal(failRes.timersDisposed, true);
      } finally {
        orchFail.dispose();
      }

      const orchPass = new OrchestratorEngine();
      try {
        (orchPass as unknown as { executeGracefulDaemonStop: () => Promise<unknown> }).executeGracefulDaemonStop =
          async () => ({
            ok: true,
            stakingStoppedViaRpc: true,
            walletClosedViaRpc: true,
            nodeShutdownViaRpc: true,
            daemonsActuallyStopped: true,
            walletStoppedFirstAt: '2026-12-11T01:00:01.000Z',
            nodeStoppedSecondAt: '2026-12-11T01:00:02.000Z',
            warnings: [],
          });
        const passRes = await orchPass.executeGracefulShutdown('stop_staking_and_daemons');
        assert.equal(passRes.ok, true);
        assert.equal(passRes.daemonsActuallyStopped, true);
        assert.equal(passRes.verifiedCleanFlush, true);
        assert.equal(passRes.timersDisposed, true);
      } finally {
        orchPass.dispose();
        if (origUserDataForOrch === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
        else process.env.ML_POOLOPS_USER_DATA_DIR = origUserDataForOrch;
      }

      return 'Verified honest hud_only recordCleanShutdown, ConfigSync offline_port_free vs live synced, verifyConfinedManagedBinaryPath symlink/escape blocking, full UserDataStore preference round-trip (and launchAndConnectOnStartup=false default), FullStackUpdateEngine verifiedIntact:false default, adaptive unref() polling timers + dispose(), and stop_staking_and_daemons ok: stopRes.ok propagation.';
    });

    // =========================================================================
    // SUITE 5: AlertNotifier & CompanionInterop Hardening
    // =========================================================================
    await runSuite('Suite 5 — AlertNotifier & CompanionInterop Hardening', async () => {
      // 5a. AlertNotifier SSRF IP blocking & HTTPS-only validation
      for (const blockedIp of [
        '127.0.0.1',
        '10.0.0.1',
        '172.16.0.5',
        '192.168.1.1',
        '100.64.0.1',
        '169.254.169.254',
        '0.0.0.0',
        '::1',
        'fc00::1',
        'fd12::1',
        'fe80::1',
        '::ffff:127.0.0.1',
      ]) {
        assert.equal(isBlockedSsrfIp(blockedIp), true, `SSRF IP ${blockedIp} must be blocked`);
      }
      assert.equal(isBlockedSsrfIp('1.1.1.1'), false);
      assert.equal(isBlockedSsrfIp('93.184.216.34'), false);
      assert.equal(isBlockedSsrfIp('2606:4700:4700::1111'), false);

      assert.equal(validateWebhookEndpointUrl('http://hooks.example.com/alert').ok, false);
      assert.equal(validateWebhookEndpointUrl('https://user:pass@hooks.example.com/alert').ok, false);
      assert.equal(validateWebhookEndpointUrl('https://127.0.0.1/alert').ok, false);
      assert.equal(validateWebhookEndpointUrl('https://169.254.169.254/latest/meta-data').ok, false);
      assert.equal(validateWebhookEndpointUrl('https://localhost/alert').ok, false);
      assert.equal(validateWebhookEndpointUrl('https://internal.local/alert').ok, false);
      assert.equal(
        validateWebhookEndpointUrl('https://evil.example.com/api/webhooks/1/a', { provider: 'discord' }).ok,
        false
      );
      assert.equal(
        validateWebhookEndpointUrl('https://discord.com/api/webhooks/123456789/abcdef', { provider: 'discord' }).ok,
        true
      );
      assert.equal(validateWebhookEndpointUrl('https://hooks.example.com/alert').ok, true);
      assert.equal(validateAlertSecretInput('telegram', '123456:ABCdefGHIjklMNOpqrstUVWxyz123456').ok, true);
      assert.equal(validateAlertSecretInput('telegram', 'invalid-token').ok, false);

      // 5b. Redaction of PII, addresses, seeds, tokens, balances, and OS paths
      const testRedactWallet = generateDeterministicMintlayerAddress('mtc', 'alert-redact-wallet');
      const testRedactPool = generateDeterministicMintlayerAddress('mpool', 'alert-redact-pool');
      const rawAlertMsg =
        `Pool ${testRedactPool} wallet ${testRedactWallet} ` +
        'balance 42,500.5 ML ($4,250.00) token mlpo_live_0123456789abcdef Bearer secretToken12345 ' +
        'path C:\\Users\\Alice\\AppData\\Local\\ML-PoolOps\\vault.mlvault ' +
        'seed phrase: alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima';
      const redacted = redactAlertText(rawAlertMsg, true);
      for (const forbidden of [
        'mpool1',
        'mtc1',
        '42,500.5 ML',
        '$4,250.00',
        'mlpo_live_',
        'secretToken12345',
        'C:\\Users\\Alice',
        'alpha bravo',
      ]) {
        assert.equal(
          redacted.includes(forbidden),
          false,
          `redactAlertText must scrub "${forbidden}" (got: ${redacted})`
        );
      }

      // 5c. DPAPI secret sealing, sanitized getStatus(), quiet hours + CRITICAL override, cooldown dedup
      const alertUserData = path.join(tempRoot, 'alert-user-data');
      fs.mkdirSync(alertUserData, { recursive: true });
      const sentPayloads: Array<{ url: string; body: string; redirect?: RequestRedirect }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        sentPayloads.push({
          url: String(input),
          body: String(init?.body || ''),
          redirect: init?.redirect,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };

      const rawSecretWebhook = 'https://hooks.example.com/ml-secret-hook-987654321';
      const quietWin = { enabled: true, startHour: 2, endHour: 5, allowUrgentOverride: true };
      const notifier = new AlertNotifier({
        userDataDir: alertUserData,
        getMaintenanceWindow: () => quietWin,
        fetchImpl: mockFetch,
      });
      const saveRes = notifier.updateConfig({
        enabled: true,
        provider: 'webhook',
        secretUrlOrToken: rawSecretWebhook,
        cooldownSeconds: 300,
        respectQuietHours: true,
        urgentOverrideQuietHours: true,
        redactAddressesAndBalances: true,
        subscribedEvents: ['vpn_dropped', 'clock_drift'],
      });
      assert.equal(saveRes.ok, true, saveRes.error);
      assert.equal(saveRes.status.configuredSecretSaved, true);
      assert.equal(
        JSON.stringify(notifier.getStatus()).includes('ml-secret-hook-987654321'),
        false,
        'AlertNotifier.getStatus() must NEVER echo raw secret URL/token'
      );

      // Verify sealed file on disk contains DPAPI blob on win32 and zero raw secret
      const secretFile = path.join(alertUserData, 'alert-notifier-secret.json');
      assert.ok(fs.existsSync(secretFile));
      const secretDiskRaw = fs.readFileSync(secretFile, 'utf8');
      assert.equal(secretDiskRaw.includes('ml-secret-hook-987654321'), false);
      if (process.platform === 'win32') {
        assert.ok(secretDiskRaw.includes('"dpapiProtectedSecretBase64": "'));
      }

      // Reload from disk with a fresh instance to confirm DPAPI unseal round-trip
      const reloadedNotifier = new AlertNotifier({
        userDataDir: alertUserData,
        getMaintenanceWindow: () => quietWin,
        fetchImpl: mockFetch,
      });
      reloadedNotifier.hydratePersistedConfig(notifier.exportPersistedConfig());
      assert.equal(reloadedNotifier.hasConfiguredSecret(), true);

      // Quiet hours helper checks
      const quietDate = new Date(2026, 11, 11, 3, 15, 0); // 03:15 inside 02:00-05:00
      const activeDate = new Date(2026, 11, 11, 14, 0, 0); // 14:00 outside quiet hours
      assert.equal(isWithinQuietHours(quietWin, quietDate), true);
      assert.equal(isWithinQuietHours(quietWin, activeDate), false);

      const medEvent: AlertDispatchEvent = {
        eventType: 'clock_drift',
        severity: 'MEDIUM',
        title: 'Clock Drift Warning',
        message: `Drift exceeded 500ms on ${testRedactWallet}`,
      };
      const critEvent: AlertDispatchEvent = {
        eventType: 'vpn_dropped',
        severity: 'CRITICAL',
        title: 'VPN Tunnel Dropped',
        message: `Staking paused on ${testRedactPool} balance 40,000 ML`,
      };
      assert.equal(
        shouldSuppressAlertByQuietHours(
          medEvent,
          { respectQuietHours: true, urgentOverrideQuietHours: true },
          quietWin,
          quietDate
        ),
        true
      );
      assert.equal(
        shouldSuppressAlertByQuietHours(
          critEvent,
          { respectQuietHours: true, urgentOverrideQuietHours: true },
          quietWin,
          quietDate
        ),
        false
      );

      // Live dispatch: MEDIUM suppressed in quiet hours, CRITICAL overrides quiet hours, cooldown dedups duplicate
      const medRes = await reloadedNotifier.dispatchAlert(medEvent, quietDate);
      assert.equal(medRes.delivered, false);
      assert.equal(medRes.suppressedReason, 'quiet_hours');

      const critRes1 = await reloadedNotifier.dispatchAlert(critEvent, quietDate);
      assert.equal(critRes1.ok, true);
      assert.equal(critRes1.delivered, true);
      assert.equal(sentPayloads.length, 1);
      assert.equal(sentPayloads[0].redirect, 'error');
      assert.equal(sentPayloads[0].body.includes('mpool1'), false);
      assert.equal(sentPayloads[0].body.includes('40,000 ML'), false);

      // Duplicate within 300s cooldown suppressed
      const critRes2 = await reloadedNotifier.dispatchAlert(
        critEvent,
        new Date(quietDate.getTime() + 60_000)
      );
      assert.equal(critRes2.delivered, false);
      assert.equal(critRes2.suppressedReason, 'cooldown');

      // Pure cooldown helper after window elapses
      const cdMap = new Map<string, number>([['vpn_dropped', 10_000]]);
      assert.equal(evaluateAlertCooldown(cdMap, 'vpn_dropped', 300, 100_000).allowed, false);
      assert.equal(evaluateAlertCooldown(cdMap, 'vpn_dropped', 300, 315_000).allowed, true);

      // 5d. CompanionInterop hardening
      for (const okAddr of [
        '127.0.0.1',
        '::1',
        '10.0.0.4',
        '172.16.10.2',
        '192.168.1.25',
        '100.64.88.12',
        '::ffff:192.168.1.25',
        'fd00::1',
        'fe80::1%12',
      ]) {
        assert.equal(
          isAllowedCompanionRemoteAddress(okAddr),
          true,
          `Private/Tailscale/loopback remote address ${okAddr} must be allowed`
        );
      }
      for (const pubAddr of ['8.8.8.8', '1.1.1.1', '203.0.113.42', '::ffff:8.8.8.8', '2606:4700::1111', '']) {
        assert.equal(
          isAllowedCompanionRemoteAddress(pubAddr),
          false,
          `Public/invalid remote address ${pubAddr} must be rejected`
        );
      }

      // Virtual & VPN adapter exclusion
      for (const excl of ['vEthernet (WSL)', 'Hyper-V Virtual Ethernet', 'DockerNAT', 'docker0', 'vboxnet0', 'VMware Network Adapter', 'NordLynx', 'Mullvad', 'WireGuard', 'OpenVPN']) {
        assert.equal(isExcludedCompanionAdapter(excl), true, `Companion must exclude ${excl}`);
      }
      assert.equal(isExcludedCompanionAdapter('Wi-Fi'), false);
      assert.equal(isExcludedCompanionAdapter('Ethernet'), false);
      assert.equal(isTailscaleAdapterName('Tailscale'), true);

      // Hashed UDP node_id
      const hashedNodeId = computeUdpDiscoveryNodeId('DESKTOP-SENSITIVE-HOSTNAME');
      assert.match(hashedNodeId, /^ml-node-[0-9a-f]{12}$/);
      assert.equal(hashedNodeId.includes('DESKTOP'), false);

      // Physical LAN subnet UDP filtering
      const fakeIfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
        'Wi-Fi': [
          {
            address: '192.168.50.10',
            netmask: '255.255.255.0',
            family: 'IPv4',
            mac: '00:11:22:33:44:55',
            internal: false,
            cidr: '192.168.50.10/24',
          },
        ],
        Mullvad: [
          {
            address: '10.66.0.2',
            netmask: '255.255.0.0',
            family: 'IPv4',
            mac: '00:00:00:00:00:00',
            internal: false,
            cidr: '10.66.0.2/16',
          },
        ],
      };
      const lanSubnets = collectPhysicalLanSubnets(fakeIfaces);
      assert.equal(lanSubnets.length, 1);
      assert.equal(isAllowedUdpDiscoverySource('192.168.50.99', lanSubnets), true);
      assert.equal(isAllowedUdpDiscoverySource('127.0.0.1', lanSubnets), true);
      assert.equal(isAllowedUdpDiscoverySource('10.66.0.99', lanSubnets), false);
      assert.equal(isAllowedUdpDiscoverySource('8.8.8.8', lanSubnets), false);

      // Port candidates 3001..3029 strictly excluding 3030 & 3034
      assert.equal(COMPANION_RESERVED_DAEMON_PORTS.has(3030), true);
      assert.equal(COMPANION_RESERVED_DAEMON_PORTS.has(3034), true);
      const ports3001 = getCompanionPortCandidates(3001);
      assert.equal(ports3001[0], 3001);
      assert.equal(ports3001[ports3001.length - 1], 3029);
      assert.equal(ports3001.includes(3030), false);
      assert.equal(ports3001.includes(3034), false);
      const portsNearDaemon = getCompanionPortCandidates(3028);
      assert.equal(portsNearDaemon.includes(3030), false);
      assert.equal(portsNearDaemon.includes(3034), false);

      // Tailscale BackendState === 'Running' && Self.Online === true + :443 serve gate
      assert.equal(
        parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Stopped', Self: { Online: true, DNSName: 'rig.tail1.ts.net.' } })).running,
        false
      );
      assert.equal(
        parseTailscaleStatusJson(JSON.stringify({ BackendState: 'Running', Self: { Online: false, DNSName: 'rig.tail1.ts.net.' } })).running,
        false
      );
      const tsUp = parseTailscaleStatusJson(
        JSON.stringify({
          BackendState: 'Running',
          Self: { Online: true, DNSName: 'rig.tail1.ts.net.', TailscaleIPs: ['100.88.1.2'] },
        })
      );
      assert.equal(tsUp.running, true);
      assert.equal(tsUp.dnsName, 'rig.tail1.ts.net');
      assert.deepEqual(tsUp.tailscaleIps, ['100.88.1.2']);

      assert.equal(parseTailscaleServeStatusJson('{}'), false);
      assert.equal(
        parseTailscaleServeStatusJson(JSON.stringify({ TCP: { '443': { HTTPS: true } } })),
        true
      );

      const urlsWithoutServe = detectCompanionBaseUrls(3001, 'rig.tail1.ts.net', false, {
        tailscaleServeActive: false,
        tailscaleIpv4s: ['100.88.1.2'],
        interfaces: fakeIfaces,
      });
      assert.equal(urlsWithoutServe[0].url, 'https://rig.tail1.ts.net:3001');
      assert.equal(urlsWithoutServe.some((u) => u.url === 'https://rig.tail1.ts.net'), false);

      const urlsWithServe = detectCompanionBaseUrls(3001, 'rig.tail1.ts.net', false, {
        tailscaleServeActive: true,
        tailscaleIpv4s: ['100.88.1.2'],
        interfaces: fakeIfaces,
      });
      assert.equal(urlsWithServe[0].url, 'https://rig.tail1.ts.net');

      // All 21 POOLOPS_SSE_EVENT_TYPES registered (incl. Tier 2 #11/#12/#13 & Tier 3 #14/#16 events)
      assert.equal(POOLOPS_SSE_EVENT_TYPES.length, 21);
      assert.equal(ALLOWED_SSE_EVENT_TYPES.size, 21);
      for (const evType of [
        'vpn_dropped',
        'clock_drift',
        'low_disk_brake',
        'wallet_locked_after_reboot',
        'power_on_battery',
        'windows_reboot_pending',
        'exposed_rpc_socket',
        'thermal_throttling',
        'unexpected_wallet_spend',
        'ransomware_canary_tripped',
        'ssd_smart_warning',
        'binary_integrity_alert',
        'backup_exposure_warning',
      ] as const) {
        assert.equal(POOLOPS_SSE_EVENT_TYPES.includes(evType), true, `Missing POOLOPS_SSE_EVENT_TYPES entry: ${evType}`);
        assert.equal(ALLOWED_SSE_EVENT_TYPES.has(evType), true, `Missing SSE event type: ${evType}`);
      }

      return 'Verified SSRF blocking, HTTPS-only URLs, DPAPI secret sealing + sanitized status, PII/seed/balance redaction, quiet-hours + CRITICAL override, cooldown dedup, Companion IP/UDP/port/Tailscale gating, and all 21 SSE event types.';
    });

    // =========================================================================
    // SUITE 6: Windows PowerShell Artifacts, Task XML & installer.nsh
    // =========================================================================
    await runSuite('Suite 6 — Windows PowerShell Artifacts, Task XML & installer.nsh', async () => {
      const baseArtifactCfg = {
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        expressVpnDropGuard: true,
        vpnDropGuard: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
        hudBindAddress: '127.0.0.1:3000',
        hudPort: 3000,
        autoInstallUpdates: true,
        autoRollbackOnFailure: true,
        belowNormalDuringSync: true,
        installedCoreVersion: 'v1.5.0',
        pinnedVpnAdapterName: 'Mullvad',
        maintenanceWindow: { enabled: true, startHour: 2, endHour: 5 },
      };

      const cookieArtifacts = generateWindows11Artifacts({ ...baseArtifactCfg, authMode: 'cookie_file' });
      const userPassArtifacts = generateWindows11Artifacts({ ...baseArtifactCfg, authMode: 'user_pass' });
      const structured = generateWindows11ArtifactsStructured({ ...baseArtifactCfg, authMode: 'cookie_file' });

      assert.equal(cookieArtifacts.length, 7, 'Must generate all 7 Windows deployment artifacts');
      assert.ok(structured.vpnKillSwitchPs1 && structured.vpnKillSwitchRollbackPs1 && structured.windowsActiveHoursSyncPs1);

      const byId = (arr: typeof cookieArtifacts, id: string) => {
        const found = arr.find((a) => a.id === id);
        assert.ok(found, `Missing artifact id "${id}"`);
        return found.content;
      };

      const taskXml = byId(cookieArtifacts, 'task-xml');
      assert.ok(
        taskXml.includes('-Command') && taskXml.includes("Join-Path $env:LOCALAPPDATA 'ML-PoolOps\\ml-poolops-watchdog.ps1'"),
        'ml-poolops-task.xml must invoke PowerShell -Command with Join-Path $env:LOCALAPPDATA'
      );
      assert.equal(
        /-File\s+[^\r\n]*%LOCALAPPDATA%/i.test(taskXml),
        false,
        'ml-poolops-task.xml must never pass unexpanded %LOCALAPPDATA% to -File'
      );

      const watchdogCookie = byId(cookieArtifacts, 'ps-watchdog');
      const watchdogUserPass = byId(userPassArtifacts, 'ps-watchdog');
      const updaterCookie = byId(cookieArtifacts, 'ps-autoupdater');
      const updaterUserPass = byId(userPassArtifacts, 'ps-autoupdater');

      // Space-bearing path quoting, graceful shutdown, zero ConsoleCancelEventHandler, BinRoot confinement & ACLs
      assert.ok(watchdogCookie.includes('function Format-PsArgumentList'));
      assert.ok(watchdogCookie.includes('function Stop-WalletDaemonGracefully'));
      assert.equal(watchdogCookie.includes('ConsoleCancelEventHandler'), false);
      assert.ok(watchdogCookie.includes('Register-EngineEvent -SourceIdentifier PowerShell.Exiting -MessageData'));
      assert.ok(watchdogCookie.includes('Test-PathWithinRoot') && watchdogCookie.includes('Assert-ConfinedMintlayerBinary'));
      assert.ok(watchdogCookie.includes('ReparsePoint') && watchdogCookie.includes('icacls.exe'));
      assert.ok(updaterCookie.includes('function Format-PsArgumentList') && updaterCookie.includes('Test-PathWithinRoot'));

      // authMode respected
      assert.ok(watchdogCookie.includes('$WalletAuthMode = "cookie_file"'));
      assert.ok(watchdogUserPass.includes('$WalletAuthMode = "user_pass"'));
      assert.ok(updaterCookie.includes('$WalletAuthMode = "cookie_file"'));
      assert.ok(updaterUserPass.includes('$WalletAuthMode = "user_pass"'));

      // Test-SsdFreeSpaceGuard never piped to | Out-Null
      assert.equal(
        /Test-SsdFreeSpaceGuard\s*\|\s*Out-Null/i.test(watchdogCookie),
        false,
        'Test-SsdFreeSpaceGuard result must never be discarded via | Out-Null'
      );

      // PowerShell AST syntax check on ALL 5 generated .ps1 scripts (cookie_file + user_pass = 10 parses)
      // plus live read-only PS 5.1 Format-PsArgumentList space-path quoting & strict XML parse of task-xml
      const allPsScripts: Array<{ label: string; content: string }> = [];
      for (const [label, artifacts] of [
        ['cookie_file', cookieArtifacts],
        ['user_pass', userPassArtifacts],
      ] as const) {
        const psScripts = artifacts.filter((a) => a.filename.endsWith('.ps1'));
        assert.equal(psScripts.length, 5, `Expected 5 .ps1 scripts for ${label}`);
        for (const sc of psScripts) {
          allPsScripts.push({ label: `${label}:${sc.filename}`, content: sc.content });
        }
      }
      runBatchPowerShellSuite6Checks(allPsScripts, taskXml);

      // build/installer.nsh HKCU Run uninstall cleanup + remoteip= Companion scoping
      const installerNsh = fs.readFileSync(path.join(repoRoot, 'build', 'installer.nsh'), 'utf8');
      assert.ok(
        installerNsh.includes('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "ML-PoolOps"') &&
          installerNsh.includes('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "electron.app.ML-PoolOps"') &&
          installerNsh.includes('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "electron.app.org.mintlayer.poolops"'),
        'build/installer.nsh customUnInstall must clean HKCU Run auto-start keys'
      );
      const companionAddLines = installerNsh
        .split(/\r?\n/)
        .filter((l) => /add rule/i.test(l) && /Mobile Companion/i.test(l));
      assert.equal(companionAddLines.length, 2);
      for (const line of companionAddLines) {
        assert.ok(
          /remoteip=localsubnet,10\.0\.0\.0\/8,172\.16\.0\.0\/12,192\.168\.0\.0\/16,100\.64\.0\.0\/10/i.test(line),
          `Companion installer rule must scope remoteip= to LAN/Tailscale ranges: ${line}`
        );
      }

      return 'Verified task XML $env:LOCALAPPDATA -Command, PS 5.1 Format-PsArgumentList space quoting, Stop-WalletDaemonGracefully, zero ConsoleCancelEventHandler, BinRoot confinement/ACLs, authMode handling, 10/10 PS AST syntax parses across all 5 scripts, and installer.nsh HKCU Run + remoteip= scoping.';
    });

    // =========================================================================
    // SUITE 7: Electron Fuses, utilityProcess.fork() & Host Protections
    // =========================================================================
    await runSuite(
      'Suite 7 — Electron Fuses, utilityProcess.fork() & Host Protections',
      async () => {
      // 7a. scripts/apply-electron-fuses.mjs verifies all 6 security fuses
      const req = Module.createRequire(import.meta.url);
      const fusesPkg = req('@electron/fuses') as {
        FuseVersion: { V1: string };
        FuseV1Options: Record<string, number>;
      };
      const fusesMod = (await import(
        pathToFileURL(path.join(repoRoot, 'scripts', 'apply-electron-fuses.mjs')).href
      )) as {
        ELECTRON_SECURITY_FUSES: Record<string | number, unknown>;
        resolvePackagedElectronBinaryPath: (ctx: Record<string, unknown>) => string;
      };
      const cfg = fusesMod.ELECTRON_SECURITY_FUSES;
      assert.equal(cfg.version, fusesPkg.FuseVersion.V1);
      assert.equal(cfg[fusesPkg.FuseV1Options.RunAsNode], false);
      assert.equal(cfg[fusesPkg.FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
      assert.equal(cfg[fusesPkg.FuseV1Options.EnableNodeCliInspectArguments], false);
      assert.equal(cfg[fusesPkg.FuseV1Options.OnlyLoadAppFromAsar], true);
      assert.equal(cfg[fusesPkg.FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
      assert.equal(cfg[fusesPkg.FuseV1Options.EnableCookieEncryption], true);
      assert.equal(
        fusesMod.resolvePackagedElectronBinaryPath({
          appOutDir: 'C:\\out\\win-unpacked',
          electronPlatformName: 'win32',
          packager: { appInfo: { productFilename: 'ML-PoolOps' } },
        }),
        path.join('C:\\out\\win-unpacked', 'ML-PoolOps.exe')
      );

      const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8');
      assert.ok(builderYml.includes('afterPack: scripts/apply-electron-fuses.mjs'));

      // 7b. electron/main.ts static & runtime host protection checks
      const mainTs = fs.readFileSync(path.join(repoRoot, 'electron', 'main.ts'), 'utf8');
      assert.ok(mainTs.includes('utilityProcess.fork('));
      assert.equal(mainTs.includes("ELECTRON_RUN_AS_NODE: '1'"), false);
      assert.ok(mainTs.includes("getLoginItemSettings({ args: ['--minimized'] })"));
      assert.ok(mainTs.includes('setContentProtection'));
      assert.ok(mainTs.includes("setWebRTCIPHandlingPolicy('disable_non_proxied_udp')"));
      for (const pmEvent of ['on-battery', 'on-ac', 'suspend', 'resume', 'lock-screen', 'unlock-screen', 'shutdown']) {
        assert.ok(
          mainTs.includes(`powerMonitor.on(\n    '${pmEvent}'`) || mainTs.includes(`powerMonitor.on('${pmEvent}'`),
          `electron/main.ts must hook powerMonitor '${pmEvent}'`
        );
      }

      // 7b-reg1 (Bug #1): ml-desktop:sync-hud-security must NOT echo pushHudLockRequested when hudLocked: true,
      // and src/App.tsx onHudLockRequested must pass notifyMain = false to lockHudNow()
      const syncHudIdx = mainTs.indexOf("'ml-desktop:sync-hud-security'");
      assert.ok(syncHudIdx > 0, 'electron/main.ts must register ml-desktop:sync-hud-security IPC handler');
      const nextIpcAfterSyncHud = mainTs.indexOf('ipcMain.handle(', syncHudIdx);
      const syncHudHandlerSrc = mainTs.slice(
        syncHudIdx,
        nextIpcAfterSyncHud > syncHudIdx ? nextIpcAfterSyncHud : syncHudIdx + 1_200
      );
      assert.ok(
        syncHudHandlerSrc.includes('hudSecurityState.hudLocked = true;') &&
          syncHudHandlerSrc.includes('wipeSensitiveClipboardNow(true)'),
        'ml-desktop:sync-hud-security must update hudLocked=true and wipe clipboard'
      );
      assert.equal(
        syncHudHandlerSrc.includes('pushHudLockRequested('),
        false,
        'ml-desktop:sync-hud-security must NOT echo pushHudLockRequested back to renderer when hudLocked: true'
      );

      const appTsx = fs.readFileSync(path.join(repoRoot, 'src', 'App.tsx'), 'utf8');
      const lockHudIdx = appTsx.indexOf('const lockHudNow = useCallback(');
      assert.ok(lockHudIdx > 0, 'src/App.tsx must define lockHudNow');
      const lockHudSnippet = appTsx.slice(lockHudIdx, lockHudIdx + 900);
      assert.ok(
        lockHudSnippet.includes('notifyMain = true') &&
          /if\s*\(\s*notifyMain\s*\)\s*\{[\s\S]{0,160}syncHudSecurity\?\.\(\{\s*hudLocked:\s*true\s*\}\)/.test(
            lockHudSnippet
          ),
        'src/App.tsx lockHudNow must guard syncHudSecurity({ hudLocked: true }) with if (notifyMain)'
      );
      assert.ok(
        /onHudLockRequested\?\.\(\(payload\)\s*=>\s*\{[\s\S]{0,160}lockHudNow\([^,\n]+,[^,\n]+,\s*false\)/.test(
          appTsx
        ),
        'src/App.tsx onHudLockRequested listener must call lockHudNow(..., false) to prevent lock echo loop'
      );

      // 7b-reg2 (Bug #2): electron/main.ts wires syncDesktopRuntimeStatusToBackend() -> POST /api/desktop/runtime-status
      const syncRuntimeFnIdx = mainTs.indexOf('async function syncDesktopRuntimeStatusToBackend(');
      assert.ok(syncRuntimeFnIdx > 0, 'electron/main.ts must define syncDesktopRuntimeStatusToBackend()');
      const syncRuntimeFnSrc = mainTs.slice(syncRuntimeFnIdx, syncRuntimeFnIdx + 550);
      assert.ok(
        syncRuntimeFnSrc.includes("'/api/desktop/runtime-status'") &&
          syncRuntimeFnSrc.includes('powerBlockerActive:') &&
          syncRuntimeFnSrc.includes('openAtLogin:') &&
          syncRuntimeFnSrc.includes('trayActive:') &&
          syncRuntimeFnSrc.includes('webRtcHardened:'),
        'syncDesktopRuntimeStatusToBackend() must POST powerBlockerActive, openAtLogin, trayActive, webRtcHardened to /api/desktop/runtime-status'
      );
      const syncRuntimeCallCount = (mainTs.match(/syncDesktopRuntimeStatusToBackend\(/g) || []).length;
      assert.ok(
        syncRuntimeCallCount >= 5,
        `syncDesktopRuntimeStatusToBackend() should be defined and invoked across lifecycle/tray/prefs hooks (found ${syncRuntimeCallCount})`
      );

      // 7b-reg3 (Bug #6b): shutdown & Windows session-end power events use 12_000 ms timeout for RPC quiesce
      const shutdownEventMatches = mainTs.match(/emitDesktopPowerEvent\('shutdown',\s*12_000\)/g) || [];
      assert.ok(
        shutdownEventMatches.length >= 2,
        `Expected emitDesktopPowerEvent('shutdown', 12_000) in both powerMonitor shutdown and mainWindow session-end (found ${shutdownEventMatches.length})`
      );
      const sessionEndIdx = mainTs.indexOf("mainWindow.on('session-end'");
      assert.ok(sessionEndIdx > 0);
      assert.ok(
        mainTs.slice(sessionEndIdx, sessionEndIdx + 260).includes("emitDesktopPowerEvent('shutdown', 12_000)"),
        'mainWindow session-end handler must pass 12_000 ms timeout to emitDesktopPowerEvent'
      );

      const mainMod = loadCompiledElectronMainFromPath(
        path.join(repoRoot, 'dist-electron', 'main.cjs'),
        repoRoot
      );

      // Plaintext clipboard fallback blocked for sensitive payloads on Windows
      let plaintextWriteCalled = false;
      const blockedClip = await mainMod.writeClipboardHardened('sensitive-seed-secret-value', true, 15_000, {
        platform: 'win32',
        writeItems: () => {
          throw new Error('ClipboardItem unsupported');
        },
        writeText: () => {
          plaintextWriteCalled = true;
        },
        readText: () => '',
        clear: () => {},
        createClipboardItem: (d) => d,
      });
      assert.equal(blockedClip.ok, false);
      assert.equal(blockedClip.fallbackBlocked, true);
      assert.equal(blockedClip.readBackSha256, '');
      assert.equal(plaintextWriteCalled, false, 'Sensitive Windows clipboard write must never fall back to plaintext writeText');

      // CSP scoping via buildStrictCspHeader
      assert.ok(
        mainMod.ELECTRON_STRICT_CSP.includes("connect-src 'self';") &&
          !mainMod.ELECTRON_STRICT_CSP.includes('*')
      );
      const exactCsp = mainMod.buildStrictCspHeader('http://127.0.0.1:4321');
      assert.ok(exactCsp.includes("connect-src 'self' http://127.0.0.1:4321 ws://127.0.0.1:4321;"));
      const rejectedOriginCsp = mainMod.buildStrictCspHeader('https://evil.example.com');
      assert.ok(rejectedOriginCsp.includes("connect-src 'self';"));

      // Authenticode signer identity verification
      assert.equal(mainMod.verifyAuthenticodeSignerIdentity('CN=Mintlayer Official, O=Mintlayer').ok, true);
      assert.equal(mainMod.verifyAuthenticodeSignerIdentity('CN=Random Rogue Signer, O=Evil Corp').ok, false);
      assert.equal(
        mainMod.verifyAuthenticodeSignerIdentity('CN=Mintlayer Official', 'AABBCC1122', 'Mintlayer', 'AABBCC1122').ok,
        true
      );
      assert.equal(
        mainMod.verifyAuthenticodeSignerIdentity('CN=Mintlayer Official', 'DEAD000000', 'Mintlayer', 'AABBCC1122').ok,
        false
      );

      // Sleep blocker & idle HUD lock helpers
      assert.equal(mainMod.evaluateShouldBlockSleep(true, true), true);
      assert.equal(mainMod.evaluateShouldBlockSleep(true, false), false);
      assert.equal(mainMod.evaluateShouldBlockSleep(false, true), false);

      assert.equal(mainMod.shouldTriggerIdleHudLock(900, 15, false), true);
      assert.equal(mainMod.shouldTriggerIdleHudLock(899, 15, false), false);
      assert.equal(mainMod.shouldTriggerIdleHudLock(900, 15, true), false);
      assert.equal(mainMod.shouldTriggerIdleHudLock(900, 0, false), false);

      // SystemRoot validation
      assert.equal(mainMod.isValidWindowsSystemRoot('C:\\Windows'), true);
      assert.equal(mainMod.isValidWindowsSystemRoot('D:\\WinOS'), true);
      assert.equal(mainMod.isValidWindowsSystemRoot('\\\\attacker\\share\\Windows'), false);
      assert.equal(mainMod.isValidWindowsSystemRoot('C:\\Windows\\..\\Evil'), false);
      assert.equal(mainMod.isValidWindowsSystemRoot(''), false);

      // resolveUnpackedServerPath(true) excludes process.cwd()
      const isolatedBundleDir = path.join(tempRoot, 'isolated-electron-app', 'dist-electron');
      const rogueCwdDir = path.join(tempRoot, 'rogue-cwd');
      fs.mkdirSync(isolatedBundleDir, { recursive: true });
      fs.mkdirSync(path.join(rogueCwdDir, 'dist-server'), { recursive: true });
      fs.writeFileSync(path.join(rogueCwdDir, 'dist-server', 'server.mjs'), '// rogue cwd server', 'utf8');
      const copiedMainCjs = path.join(isolatedBundleDir, 'main.cjs');
      fs.copyFileSync(path.join(repoRoot, 'dist-electron', 'main.cjs'), copiedMainCjs);

      const isolatedMainMod = loadCompiledElectronMainFromPath(
        copiedMainCjs,
        path.join(tempRoot, 'isolated-electron-app')
      );
      const origCwd = process.cwd();
      try {
        process.chdir(rogueCwdDir);
        assert.equal(
          isolatedMainMod.resolveUnpackedServerPath(true),
          null,
          'resolveUnpackedServerPath(true) in packaged mode must NEVER load server.mjs from process.cwd()'
        );
        const unpackagedResolved = isolatedMainMod.resolveUnpackedServerPath(false);
        assert.equal(
          unpackagedResolved?.toLowerCase(),
          path.resolve(rogueCwdDir, 'dist-server', 'server.mjs').toLowerCase()
        );
      } finally {
        process.chdir(origCwd);
      }

      return 'Verified all 6 @electron/fuses settings, utilityProcess.fork() migration, --minimized login item check, blocked plaintext sensitive clipboard fallback, exact CSP scoping, Authenticode signer check, sleep/idle lock guards, SystemRoot validation, and packaged cwd exclusion.';
    });

    // =========================================================================
    // SUITE 8: Live HTTP Server Integration Tests (Isolated Ephemeral Loopback)
    // =========================================================================
    await runSuite(
      'Suite 8 — Live HTTP Server Integration Tests (Isolated Loopback)',
      async () => {
      const port = await findFreePort(44100);
      const desktopToken = crypto.randomBytes(32).toString('hex');
      const tsxCli = path.resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const distIndexDir = path.join(tempRoot, 'live-dist');
      const liveUserData = path.join(tempRoot, 'live-http-user-data');
      fs.mkdirSync(distIndexDir, { recursive: true });
      fs.writeFileSync(path.join(distIndexDir, 'index.html'), '<!doctype html><title>HUD</title>', 'utf8');

      const authHeaders = {
        'X-PoolOps-Desktop-Token': desktopToken,
        'X-PoolOps-HUD': '1',
      };

      const serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
        cwd: repoRoot,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(port),
          ML_DESKTOP_BIND_HOST: '127.0.0.1',
          ML_DESKTOP_DIST_DIR: distIndexDir,
          ML_DESKTOP_SESSION_TOKEN: desktopToken,
          ML_POOLOPS_DATA_ROOT: tempRoot,
          ML_POOLOPS_USER_DATA_DIR: liveUserData,
        },
      });

      const exitPromise = new Promise<number | null>((resolve) => {
        serverProc.once('exit', (code) => resolve(code));
      });

      try {
        // Wait for server readiness
        let ready = false;
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          try {
            const probe = await rawHttpRequest({
              port,
              method: 'GET',
              path: '/api/state',
              headers: authHeaders,
            });
            if (probe.status === 200) {
              ready = true;
              break;
            }
          } catch {
            // Booting
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        assert.equal(ready, true, 'Isolated live HTTP server must start on loopback');

        // 8a. POST /api/maintenance-window returns 400 on invalid hours, 200 on valid
        const badMaint1 = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/maintenance-window',
          headers: authHeaders,
          body: JSON.stringify({ enabled: true, startHour: 25, endHour: 5 }),
        });
        assert.equal(badMaint1.status, 400);

        const badMaint2 = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/maintenance-window',
          headers: authHeaders,
          body: JSON.stringify({ enabled: true, startHour: 2.5, endHour: 5 }),
        });
        assert.equal(badMaint2.status, 400);

        const goodMaint = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/maintenance-window',
          headers: authHeaders,
          body: JSON.stringify({ enabled: true, startHour: 2, endHour: 5, allowUrgentOverride: true }),
        });
        assert.equal(goodMaint.status, 200);
        const goodMaintJson = JSON.parse(goodMaint.body) as { ok: boolean; window: { startHour: number; endHour: number } };
        assert.equal(goodMaintJson.ok, true);
        assert.equal(goodMaintJson.window.startHour, 2);
        assert.equal(goodMaintJson.window.endHour, 5);

        // 8b. GET/POST /api/vpn-guard/*
        const vpnStatusRes = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/api/vpn-guard/status',
          headers: authHeaders,
        });
        assert.equal(vpnStatusRes.status, 200);
        const vpnStatusJson = JSON.parse(vpnStatusRes.body) as { ok: boolean; config: VpnNetworkGuardConfig };
        assert.equal(vpnStatusJson.ok, true);

        const vpnCfgRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/config',
          headers: authHeaders,
          body: JSON.stringify({ pinnedAdapterName: 'Mullvad', dropHysteresisSamples: 4 }),
        });
        assert.equal(vpnCfgRes.status, 200);

        const vpnRouterBadIpRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/config',
          headers: authHeaders,
          body: JSON.stringify({ routerVpnMode: true, expectedRouterVpnEgressIp: 'invalid-ip-string' }),
        });
        assert.equal(vpnRouterBadIpRes.status, 400);

        const vpnRouterOkRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/config',
          headers: authHeaders,
          body: JSON.stringify({ routerVpnMode: true, expectedRouterVpnEgressIp: '198.51.100.77' }),
        });
        assert.equal(vpnRouterOkRes.status, 200);

        const vpnRouterResetRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/config',
          headers: authHeaders,
          body: JSON.stringify({ routerVpnMode: false, expectedRouterVpnEgressIp: null }),
        });
        assert.equal(vpnRouterResetRes.status, 200);

        const vpnResumeNoConfirm = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/resume-staking',
          headers: authHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(vpnResumeNoConfirm.status, 400);

        const vpnResumeOk = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/resume-staking',
          headers: authHeaders,
          body: JSON.stringify({ confirmResume: true }),
        });
        assert.equal(vpnResumeOk.status, 200);

        // 8c. GET/POST /api/alerts/config (never echoes raw secret; rejects SSRF)
        const ssrfAlertRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/alerts/config',
          headers: authHeaders,
          body: JSON.stringify({
            enabled: true,
            provider: 'webhook',
            secretUrlOrToken: 'https://127.0.0.1/ssrf-target',
          }),
        });
        assert.equal(ssrfAlertRes.status, 400);

        const liveSecretHook = 'https://hooks.example.com/live-http-secret-555999';
        const saveAlertRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/alerts/config',
          headers: authHeaders,
          body: JSON.stringify({
            enabled: true,
            provider: 'webhook',
            secretUrlOrToken: liveSecretHook,
            cooldownSeconds: 180,
          }),
        });
        assert.equal(saveAlertRes.status, 200);
        assert.equal(
          saveAlertRes.body.includes('live-http-secret-555999'),
          false,
          'POST /api/alerts/config must never echo raw secret'
        );

        const getAlertRes = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/api/alerts/config',
          headers: authHeaders,
        });
        assert.equal(getAlertRes.status, 200);
        assert.equal(
          getAlertRes.body.includes('live-http-secret-555999'),
          false,
          'GET /api/alerts/config must never return raw secret'
        );
        const getAlertJson = JSON.parse(getAlertRes.body) as { ok: boolean; status: { configuredSecretSaved: boolean } };
        assert.equal(getAlertJson.ok, true);
        assert.equal(getAlertJson.status.configuredSecretSaved, true);

        // 8d. POST /api/hud-security/config
        const hudBad = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/hud-security/config',
          headers: authHeaders,
          body: JSON.stringify({ idleLockMinutes: 9999 }),
        });
        assert.equal(hudBad.status, 400);

        const hudOk = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/hud-security/config',
          headers: authHeaders,
          body: JSON.stringify({
            contentProtectionEnabled: true,
            idleLockMinutes: 10,
            lockOnWindowsLockScreen: true,
            closeToTrayOnClose: true,
          }),
        });
        assert.equal(hudOk.status, 200);
        const hudState = JSON.parse(hudOk.body) as { hudSecurity?: { idleLockMinutes?: number } };
        assert.equal(hudState.hudSecurity?.idleLockMinutes, 10);

        // 8e. POST /api/pc-guard/ups-power/config & GET /api/pc-guard/ups-power
        const upsBad = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/pc-guard/ups-power/config',
          headers: authHeaders,
          body: JSON.stringify({ criticalPowerThresholdPct: 80 }),
        });
        assert.equal(upsBad.status, 400);

        const upsOk = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/pc-guard/ups-power/config',
          headers: authHeaders,
          body: JSON.stringify({ criticalPowerThresholdPct: 20, autoQuiesceOnCriticalPower: true }),
        });
        assert.equal(upsOk.status, 200);

        const upsGet = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/api/pc-guard/ups-power',
          headers: authHeaders,
        });
        assert.equal(upsGet.status, 200);
        const upsGetJson = JSON.parse(upsGet.body) as { ok: boolean; status: { criticalPowerThresholdPct: number } };
        assert.equal(upsGetJson.status.criticalPowerThresholdPct, 20);

        // 8e2. POST /api/desktop/runtime-status updates desktopPowerBlockerActive & webRtcHardened cleanly (Bug #2)
        const runtimeBad = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/desktop/runtime-status',
          headers: authHeaders,
          body: JSON.stringify({ powerBlockerActive: 'invalid-string' }),
        });
        assert.equal(runtimeBad.status, 400);

        const runtimeOn = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/desktop/runtime-status',
          headers: authHeaders,
          body: JSON.stringify({
            powerBlockerActive: true,
            openAtLogin: true,
            trayActive: true,
            webRtcHardened: true,
          }),
        });
        assert.equal(runtimeOn.status, 200);
        const runtimeOnJson = JSON.parse(runtimeOn.body) as {
          ok: boolean;
          watchdogStatus: {
            desktopPowerBlockerActive: boolean | null;
            desktopOpenAtLogin: boolean | null;
            desktopTrayActive: boolean | null;
          };
          state: {
            watchdogStatus: { desktopPowerBlockerActive: boolean | null };
          };
        };
        assert.equal(runtimeOnJson.ok, true);
        assert.equal(runtimeOnJson.watchdogStatus.desktopPowerBlockerActive, true);
        assert.equal(runtimeOnJson.watchdogStatus.desktopOpenAtLogin, true);
        assert.equal(runtimeOnJson.watchdogStatus.desktopTrayActive, true);
        assert.equal(runtimeOnJson.state.watchdogStatus.desktopPowerBlockerActive, true);

        const leakAfterRuntimeOn = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/vpn-guard/leak-check',
          headers: authHeaders,
          body: '{}',
        });
        assert.equal(leakAfterRuntimeOn.status, 200);
        const leakOnJson = JSON.parse(leakAfterRuntimeOn.body) as {
          ok: boolean;
          diagnostics: { webRtcHardened: boolean };
        };
        assert.equal(leakOnJson.ok, true);
        assert.equal(
          leakOnJson.diagnostics.webRtcHardened,
          true,
          'POST /api/desktop/runtime-status { webRtcHardened: true } must propagate into VPN leak diagnostics'
        );

        const runtimeOff = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/desktop/runtime-status',
          headers: authHeaders,
          body: JSON.stringify({
            powerBlockerActive: false,
            webRtcHardened: false,
          }),
        });
        assert.equal(runtimeOff.status, 200);
        const runtimeOffJson = JSON.parse(runtimeOff.body) as {
          ok: boolean;
          watchdogStatus: { desktopPowerBlockerActive: boolean | null };
          state: { vpnGuardStatus?: { leakDiagnostics?: { webRtcHardened?: boolean } } };
        };
        assert.equal(runtimeOffJson.ok, true);
        assert.equal(runtimeOffJson.watchdogStatus.desktopPowerBlockerActive, false);
        assert.equal(runtimeOffJson.state.vpnGuardStatus?.leakDiagnostics?.webRtcHardened, false);

        // 8f. GET /api/windows-artifacts (7 artifacts + structured)
        const artRes = await rawHttpRequest({
          port,
          method: 'GET',
          path: '/api/windows-artifacts',
          headers: authHeaders,
        });
        assert.equal(artRes.status, 200);
        const artJson = JSON.parse(artRes.body) as {
          artifacts: Array<{ id: string }>;
          structured: {
            vpnKillSwitchPs1?: string;
            vpnKillSwitchRollbackPs1?: string;
            windowsActiveHoursSyncPs1?: string;
          };
        };
        assert.equal(artJson.artifacts.length, 7);
        assert.ok(artJson.structured.vpnKillSwitchPs1);
        assert.ok(artJson.structured.vpnKillSwitchRollbackPs1);
        assert.ok(artJson.structured.windowsActiveHoursSyncPs1);

        // 8g. 429 OS-probe rate-limiting on burst calls (reset alerts provider to 'none' so /api/alerts/test returns immediately with zero outbound network)
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/alerts/config',
          headers: authHeaders,
          body: JSON.stringify({ enabled: false, provider: 'none', clearSecret: true }),
        });
        let saw429 = false;
        for (let i = 0; i < 12; i += 1) {
          const burst = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/alerts/test',
            headers: authHeaders,
            body: '{}',
          });
          if (burst.status === 429) {
            saw429 = true;
            assert.ok(burst.headers['retry-after'], 'HTTP 429 must emit Retry-After header');
            break;
          }
        }
        assert.equal(saw429, true, 'OS/outbound probe routes must return HTTP 429 on burst >10 req/60s');

        // 8h. POST /api/desktop/graceful-shutdown ({ mode: 'hud_only' }) returns daemonsActuallyStopped: false
        const shutRes = await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/desktop/graceful-shutdown',
          headers: authHeaders,
          body: JSON.stringify({ mode: 'hud_only' }),
        });
        assert.equal(shutRes.status, 200);
        const shutJson = JSON.parse(shutRes.body) as {
          mode: string;
          daemonsActuallyStopped: boolean;
          verifiedCleanFlush: boolean;
          walletStoppedFirstAt: string | null;
          nodeStoppedSecondAt: string | null;
        };
        assert.equal(shutJson.mode, 'hud_only');
        assert.equal(shutJson.daemonsActuallyStopped, false);
        assert.equal(shutJson.verifiedCleanFlush, false);
        assert.equal(shutJson.walletStoppedFirstAt, null);
        assert.equal(shutJson.nodeStoppedSecondAt, null);

        // Wait briefly for server clean exit after graceful-shutdown
        await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
      } finally {
        if (serverProc.exitCode === null && !serverProc.killed) {
          serverProc.kill('SIGTERM');
        }
      }

      return 'Verified /api/maintenance-window 400/200 validation, /api/vpn-guard/*, /api/alerts/config secret redaction + SSRF block, /api/hud-security/config, /api/pc-guard/ups-power/config, /api/desktop/runtime-status (desktopPowerBlockerActive & webRtcHardened), /api/windows-artifacts (7 + structured), 429 burst rate-limiting, and honest hud_only /api/desktop/graceful-shutdown.';
    });

    // =========================================================================
    // SUITE 9: Tier 3 #14 Thermal & CPU Throttling Guard
    // =========================================================================
    await runSuite('Suite 9 — Tier 3 #14 Thermal & CPU Throttling Guard', async () => {
      // 9a. decikelvinToCelsius normal conversions & physical out-of-range filtering
      assert.equal(decikelvinToCelsius(2731.5), 0);
      assert.equal(decikelvinToCelsius(3481.5), 75);
      assert.equal(decikelvinToCelsius(3482), 75.1);
      assert.equal(decikelvinToCelsius(2531.5), -20);
      assert.equal(decikelvinToCelsius(4081.5), 135);
      assert.equal(decikelvinToCelsius(0), null);
      assert.equal(decikelvinToCelsius(2530), null);
      assert.equal(decikelvinToCelsius(4082), null);
      assert.equal(decikelvinToCelsius(9999), null);
      assert.equal(decikelvinToCelsius(Number.NaN), null);
      assert.equal(decikelvinToCelsius(Number.POSITIVE_INFINITY), null);

      // 9b. parseWindowsThermalProbeJson: ACPI + NVMe, AccessDenied -> requiresElevation, unsupported & malformed
      const parsedDual = parseWindowsThermalProbeJson(
        JSON.stringify({
          acpi: [
            { InstanceName: 'ACPI\\ThermalZone\\TZ00_0', CurrentTemperature: 3482 },
            { InstanceName: 'ACPI\\ThermalZone\\Invalid', CurrentTemperature: 0 },
          ],
          nvme: [
            { FriendlyName: 'Samsung 990 PRO', DeviceId: '0', Temperature: 52 },
            { FriendlyName: 'Invalid Drive', Temperature: 0 },
          ],
          requiresElevation: false,
          acpiError: null,
          nvmeError: null,
        })
      );
      assert.equal(parsedDual.readings.length, 2);
      assert.equal(parsedDual.readings[0].source, 'acpi');
      assert.equal(parsedDual.readings[0].tempC, 75.1);
      assert.equal(parsedDual.readings[1].source, 'nvme');
      assert.equal(parsedDual.readings[1].tempC, 52);
      assert.equal(parsedDual.requiresElevation, false);
      assert.equal(parsedDual.probeError, null);

      const parsedDenied = parseWindowsThermalProbeJson(
        JSON.stringify({
          acpi: [],
          nvme: [],
          requiresElevation: false,
          acpiError: 'AccessDenied: Access to a CIM resource was not available to the client.',
          nvmeError: null,
        })
      );
      assert.equal(parsedDenied.readings.length, 0);
      assert.equal(parsedDenied.requiresElevation, true);
      assert.ok(parsedDenied.probeError && /administrator|privilege/i.test(parsedDenied.probeError));

      const parsedUnsupported = parseWindowsThermalProbeJson(
        JSON.stringify({
          acpi: [],
          nvme: [],
          requiresElevation: false,
          acpiError: 'Not supported',
          nvmeError: null,
        })
      );
      assert.equal(parsedUnsupported.readings.length, 0);
      assert.equal(parsedUnsupported.requiresElevation, false);
      assert.equal(parsedUnsupported.probeError, null);

      const parsedEmpty = parseWindowsThermalProbeJson('');
      assert.equal(parsedEmpty.readings.length, 0);
      assert.notEqual(parsedEmpty.probeError, null);

      // 9c. evaluateThermalReadings: disabled zero-probe, anti-false-green, 2-sample warn hysteresis, critical spike, shouldEngageEcoMode
      assert.equal(THERMAL_HYSTERESIS_SAMPLES, 2);
      const disabledEval = evaluateThermalReadings(
        [{ label: 'CPU', tempC: 99, source: 'acpi' }],
        { ...DEFAULT_THERMAL_GUARD_CONFIG, enabled: false },
        0,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: false }
      );
      assert.equal(disabledEval.status.status, 'disabled');
      assert.equal(disabledEval.status.readings.length, 0);
      assert.equal(disabledEval.shouldAlert, false);
      assert.equal(disabledEval.shouldEngageEcoMode, false);

      const activeCfg: ThermalGuardConfig = {
        enabled: true,
        warnTempC: 80,
        criticalTempC: 90,
        autoEcoModeOnThermalWarn: true,
      };

      // Never false-green when readings.length === 0
      const noSensorsEval = evaluateThermalReadings([], activeCfg, 0, {
        requiresElevation: false,
        probeError: null,
        ecoModeAutoEngaged: false,
      });
      assert.equal(noSensorsEval.status.status, 'unsupported');
      assert.notEqual(noSensorsEval.status.status, 'healthy');
      assert.equal(noSensorsEval.status.supported, false);

      const elevRequiredEval = evaluateThermalReadings([], activeCfg, 0, {
        requiresElevation: true,
        probeError: 'AccessDenied',
        ecoModeAutoEngaged: false,
      });
      assert.equal(elevRequiredEval.status.status, 'unverified');
      assert.notEqual(elevRequiredEval.status.status, 'healthy');
      assert.equal(elevRequiredEval.status.requiresElevation, true);

      // Never false-green when probeError !== null even with healthy partial readings
      const partialErrEval = evaluateThermalReadings(
        [{ label: 'NVMe 0', tempC: 47, source: 'nvme' }],
        activeCfg,
        0,
        { requiresElevation: false, probeError: 'ACPI probe failed', ecoModeAutoEngaged: false }
      );
      assert.equal(partialErrEval.status.status, 'unverified');
      assert.notEqual(partialErrEval.status.status, 'healthy');

      // Healthy reading below warnTempC
      const healthyEval = evaluateThermalReadings(
        [
          { label: 'CPU', tempC: 64, source: 'acpi' },
          { label: 'NVMe', tempC: 48, source: 'nvme' },
        ],
        activeCfg,
        0,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: false }
      );
      assert.equal(healthyEval.status.status, 'healthy');
      assert.equal(healthyEval.status.cpuTempC, 64);
      assert.equal(healthyEval.status.nvmeTempC, 48);
      assert.equal(healthyEval.status.maxTempC, 64);
      assert.equal(healthyEval.shouldAlert, false);
      assert.equal(healthyEval.shouldEngageEcoMode, false);

      // 2-sample warn hysteresis
      const warnSample1 = evaluateThermalReadings(
        [{ label: 'CPU', tempC: 82, source: 'acpi' }],
        activeCfg,
        0,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: false }
      );
      assert.equal(warnSample1.status.status, 'healthy');
      assert.equal(warnSample1.status.consecutiveWarnSamples, 1);
      assert.equal(warnSample1.shouldAlert, false);
      assert.equal(warnSample1.shouldEngageEcoMode, false);

      const warnSample2 = evaluateThermalReadings(
        [{ label: 'CPU', tempC: 83, source: 'acpi' }],
        activeCfg,
        warnSample1.status.consecutiveWarnSamples,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: false }
      );
      assert.equal(warnSample2.status.status, 'warn');
      assert.equal(warnSample2.status.consecutiveWarnSamples, 2);
      assert.equal(warnSample2.shouldAlert, true);
      assert.equal(warnSample2.shouldEngageEcoMode, true);

      // Already auto-engaged eco mode does not re-trigger shouldEngageEcoMode
      const warnSample3 = evaluateThermalReadings(
        [{ label: 'CPU', tempC: 84, source: 'acpi' }],
        activeCfg,
        warnSample2.status.consecutiveWarnSamples,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: true }
      );
      assert.equal(warnSample3.status.status, 'warn');
      assert.equal(warnSample3.shouldAlert, true);
      assert.equal(warnSample3.shouldEngageEcoMode, false);

      // Immediate critical spike (even on first sample from 0 consecutive warns)
      const critSpike = evaluateThermalReadings(
        [{ label: 'CPU', tempC: 92, source: 'acpi' }],
        activeCfg,
        0,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: false }
      );
      assert.equal(critSpike.status.status, 'critical');
      assert.equal(critSpike.shouldAlert, true);
      assert.equal(critSpike.shouldEngageEcoMode, true);

      const critNoAutoEco = evaluateThermalReadings(
        [{ label: 'CPU', tempC: 93, source: 'acpi' }],
        { ...activeCfg, autoEcoModeOnThermalWarn: false },
        0,
        { requiresElevation: false, probeError: null, ecoModeAutoEngaged: false }
      );
      assert.equal(critNoAutoEco.status.status, 'critical');
      assert.equal(critNoAutoEco.shouldAlert, true);
      assert.equal(critNoAutoEco.shouldEngageEcoMode, false);

      // 9d. PcResourceGuard thermal config validation, disabled zero-probe, and export/hydrate
      const guard = new PcResourceGuard(
        () => {},
        () => ({ activePoolCount: 1, isHeavySyncing: false }),
        () => {}
      );
      try {
        assert.deepEqual(guard.exportThermalGuardConfig(), DEFAULT_THERMAL_GUARD_CONFIG);
        const disabledCheck = await guard.checkThermalGuard();
        assert.equal(disabledCheck.status, 'disabled');

        assert.throws(() => guard.updateThermalGuardConfig({ warnTempC: 49 }), /warnTempC/i);
        assert.throws(() => guard.updateThermalGuardConfig({ warnTempC: 106 }), /warnTempC/i);
        assert.throws(() => guard.updateThermalGuardConfig({ criticalTempC: 59 }), /criticalTempC/i);
        assert.throws(() => guard.updateThermalGuardConfig({ criticalTempC: 116 }), /criticalTempC/i);
        assert.throws(
          () => guard.updateThermalGuardConfig({ warnTempC: 85, criticalTempC: 85 }),
          /strictly greater/i
        );
        assert.throws(
          () => guard.updateThermalGuardConfig({ warnTempC: 88, criticalTempC: 82 }),
          /strictly greater/i
        );

        const updatedStatus = guard.updateThermalGuardConfig({
          enabled: true,
          warnTempC: 76,
          criticalTempC: 89,
          autoEcoModeOnThermalWarn: false,
        });
        assert.equal(updatedStatus.status, 'unverified', 'Newly enabled thermal guard must never show false green before probe');
        assert.deepEqual(guard.exportThermalGuardConfig(), {
          enabled: true,
          warnTempC: 76,
          criticalTempC: 89,
          autoEcoModeOnThermalWarn: false,
        });

        // Non-throwing startup hydration clamps out-of-bounds values and maintains criticalTempC > warnTempC
        guard.hydrateThermalGuardConfig({
          enabled: true,
          warnTempC: 10,
          criticalTempC: 200,
          autoEcoModeOnThermalWarn: true,
        });
        assert.deepEqual(guard.exportThermalGuardConfig(), {
          enabled: true,
          warnTempC: 50,
          criticalTempC: 115,
          autoEcoModeOnThermalWarn: true,
        });

        guard.hydrateThermalGuardConfig({ enabled: false, warnTempC: 95, criticalTempC: 80 });
        const hydratedSafe = guard.exportThermalGuardConfig();
        assert.equal(hydratedSafe.enabled, false);
        assert.ok(hydratedSafe.criticalTempC > hydratedSafe.warnTempC);
        assert.equal(guard.getThermalGuardStatus().status, 'disabled');
      } finally {
        guard.dispose();
      }

      // 9e. Regression (Bug #1): Thermal Guard auto-engaging ecoModeEnabled persists via persistLocalUserProfile()
      const origThermalUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
      try {
        // Path A: checkThermalGuardNow() persists auto-engaged ecoModeEnabled across restart
        const persistDirA = path.join(tempRoot, 'tier3-thermal-eco-persist-a');
        process.env.ML_POOLOPS_USER_DATA_DIR = persistDirA;
        const orchA = new OrchestratorEngine();
        try {
          orchA.updateResourceGuardConfig({ ecoModeEnabled: false });
          orchA.updateThermalGuardConfig({
            enabled: true,
            warnTempC: 80,
            criticalTempC: 90,
            autoEcoModeOnThermalWarn: true,
          });
          assert.equal(
            new LocalUserDataStore(repoRoot).loadUserProfile()?.resourceGuardConfig?.ecoModeEnabled,
            false
          );
          const rgInternalsA = orchA.pcResourceGuard as unknown as {
            state: { config: { ecoModeEnabled: boolean } };
            checkThermalGuard: () => Promise<ThermalGuardStatus>;
          };
          rgInternalsA.checkThermalGuard = async () => {
            rgInternalsA.state.config = { ...rgInternalsA.state.config, ecoModeEnabled: true };
            return {
              ...orchA.pcResourceGuard.getThermalGuardStatus(),
              status: 'critical',
              cpuTempC: 92,
              maxTempC: 92,
              supported: true,
              ecoModeAutoEngaged: true,
              probeError: null,
              summary: 'CRITICAL host temperature 92°C.',
            };
          };
          await orchA.checkThermalGuardNow();
          assert.equal(orchA.getState().resourceGuard.config.ecoModeEnabled, true);
          assert.equal(
            (orchA as unknown as { lastPersistedEcoModeEnabled: boolean | null }).lastPersistedEcoModeEnabled,
            true
          );
          assert.equal(
            new LocalUserDataStore(repoRoot).loadUserProfile()?.resourceGuardConfig?.ecoModeEnabled,
            true,
            'checkThermalGuardNow() must persist auto-engaged ecoModeEnabled to user-profile.json'
          );
        } finally {
          orchA.dispose();
        }

        // Path B: periodic thermalAlertCallback path persists ecoModeEnabled across full OrchestratorEngine restart
        const persistDirB = path.join(tempRoot, 'tier3-thermal-eco-persist-b');
        process.env.ML_POOLOPS_USER_DATA_DIR = persistDirB;
        const orchB = new OrchestratorEngine();
        try {
          orchB.updateResourceGuardConfig({ ecoModeEnabled: false });
          orchB.updateThermalGuardConfig({
            enabled: true,
            warnTempC: 80,
            criticalTempC: 90,
            autoEcoModeOnThermalWarn: true,
          });
          const rgInternalsB = orchB.pcResourceGuard as unknown as {
            state: { config: { ecoModeEnabled: boolean } };
            thermalAlertCallback: ((status: ThermalGuardStatus) => void) | null;
          };
          rgInternalsB.state.config = { ...rgInternalsB.state.config, ecoModeEnabled: true };
          assert.ok(rgInternalsB.thermalAlertCallback, 'OrchestratorEngine must register thermalAlertCallback');
          rgInternalsB.thermalAlertCallback({
            ...orchB.pcResourceGuard.getThermalGuardStatus(),
            status: 'warn',
            cpuTempC: 84,
            maxTempC: 84,
            supported: true,
            consecutiveWarnSamples: 2,
            ecoModeAutoEngaged: true,
            probeError: null,
            summary: 'Elevated host temperature 84°C.',
          });
          assert.equal(
            new LocalUserDataStore(repoRoot).loadUserProfile()?.resourceGuardConfig?.ecoModeEnabled,
            true,
            'thermalAlertCallback must persist auto-engaged ecoModeEnabled to user-profile.json'
          );
        } finally {
          orchB.dispose();
        }
        const restartedOrchB = new OrchestratorEngine();
        try {
          assert.equal(
            restartedOrchB.getState().resourceGuard.config.ecoModeEnabled,
            true,
            'Restarted OrchestratorEngine must preserve thermal auto-engaged ecoModeEnabled=true'
          );
        } finally {
          restartedOrchB.dispose();
        }
      } finally {
        if (origThermalUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
        else process.env.ML_POOLOPS_USER_DATA_DIR = origThermalUserData;
      }

      // 9f. Regression (Bug #2): PcResourceGuardCard.tsx uses 80/90 defaults & toned thermalNotice (no false emerald green)
      const resourceCardSrc = fs.readFileSync(
        path.join(repoRoot, 'src', 'components', 'PcResourceGuardCard.tsx'),
        'utf8'
      );
      const defaultThermalIdx = resourceCardSrc.indexOf('const DEFAULT_THERMAL_GUARD:');
      assert.ok(defaultThermalIdx > 0, 'PcResourceGuardCard.tsx must define DEFAULT_THERMAL_GUARD');
      const defaultThermalBlock = resourceCardSrc.slice(defaultThermalIdx, defaultThermalIdx + 420);
      assert.ok(
        /warnTempC:\s*80\b/.test(defaultThermalBlock) && /criticalTempC:\s*90\b/.test(defaultThermalBlock),
        'PcResourceGuardCard.tsx DEFAULT_THERMAL_GUARD must match backend defaults (warnTempC: 80, criticalTempC: 90)'
      );
      const handleCheckIdx = resourceCardSrc.indexOf('const handleCheckThermalNow =');
      assert.ok(handleCheckIdx > 0);
      const handleCheckBlock = resourceCardSrc.slice(handleCheckIdx, handleCheckIdx + 950);
      assert.ok(
        handleCheckBlock.includes("res.status.status === 'critical'") &&
          handleCheckBlock.includes("? 'err'") &&
          handleCheckBlock.includes("res.status.status === 'healthy'") &&
          handleCheckBlock.includes("? 'ok'") &&
          handleCheckBlock.includes(": 'info'"),
        'handleCheckThermalNow() must tone critical->err, warn/unverified->warn, healthy->ok, unsupported/disabled->info'
      );
      assert.ok(
        resourceCardSrc.includes("thermalNotice.tone === 'err'") &&
          resourceCardSrc.includes("thermalNotice.tone === 'warn'") &&
          resourceCardSrc.includes("thermalNotice.tone === 'ok'"),
        'PcResourceGuardCard.tsx thermalNotice banner must gate emerald styling strictly on tone === ok'
      );

      return 'Verified decikelvinToCelsius, parseWindowsThermalProbeJson (ACPI+NVMe/AccessDenied/unsupported), evaluateThermalReadings (disabled zero-probe, anti-false-green, 2-sample warn hysteresis, immediate critical spike, shouldEngageEcoMode), PcResourceGuard config validation + export/hydrate, Bug #1 auto-Eco persistence across restart, and Bug #2 UI 80/90 defaults + toned thermalNotice.';
    });

    // =========================================================================
    // SUITE 10: Tier 3 #15 Opt-In Tor/SOCKS5h Client + WireGuard/Tailscale Telemetry
    // =========================================================================
    await runSuite(
      'Suite 10 — Tier 3 #15 Opt-In Tor/SOCKS5h Client + WireGuard/Tailscale Telemetry',
      async () => {
        // 10a. validateLoopbackProxyHostPort strict loopback enforcement
        assert.equal(validateLoopbackProxyHostPort('127.0.0.1', 9050).ok, true);
        assert.equal(validateLoopbackProxyHostPort('::1', 9150).ok, true);
        assert.equal(validateLoopbackProxyHostPort('127.0.0.1', 1).ok, true);
        assert.equal(validateLoopbackProxyHostPort('::1', 65535).ok, true);

        for (const [badHost, badPort] of [
          ['8.8.8.8', 9050],
          ['1.1.1.1', 9050],
          ['0.0.0.0', 9050],
          ['::', 9050],
          ['localhost', 9050],
          ['tor.internal', 9050],
          ['', 9050],
          ['127.0.0.1', 0],
          ['127.0.0.1', -1],
          ['127.0.0.1', 65536],
          ['127.0.0.1', 9050.5],
          ['127.0.0.1', Number.NaN],
        ] as const) {
          assert.equal(
            validateLoopbackProxyHostPort(badHost, badPort).ok,
            false,
            `Proxy host/port (${badHost}:${badPort}) must be rejected`
          );
        }

        // 10b. Ephemeral local loopback mock RFC 1928 SOCKS5 server + local HTTP target
        const mockSocks = await startMockSocks5LoopbackServer();
        const httpTarget = http.createServer((req, res) => {
          if (req.url === '/content-length') {
            const payload = JSON.stringify({ ok: true, mode: 'content-length', height: 810_000 });
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
              Connection: 'close',
            });
            res.end(payload);
            return;
          }
          if (req.url === '/chunked') {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
              Connection: 'close',
            });
            res.write('{"ok":true,');
            res.write('"mode":"chunked","chunks":2}');
            res.end();
            return;
          }
          if (req.url === '/redirect') {
            res.writeHead(302, {
              Location: 'https://evil.example.com/captive-portal',
              Connection: 'close',
            });
            res.end();
            return;
          }
          res.writeHead(404, { 'Content-Length': '0', Connection: 'close' });
          res.end();
        });
        await new Promise<void>((resolve, reject) => {
          httpTarget.once('error', reject);
          httpTarget.listen(0, '127.0.0.1', () => resolve());
        });
        const httpPort = (httpTarget.address() as net.AddressInfo).port;

        try {
          // (1) probeSocks5ProxyHandshake succeeds with positive latency
          const probeRes = await probeSocks5ProxyHandshake('127.0.0.1', mockSocks.port, 3_000);
          assert.equal(probeRes.reachable, true, probeRes.error ?? 'Handshake must succeed');
          assert.equal(probeRes.error, null);
          assert.ok(typeof probeRes.latencyMs === 'number' && probeRes.latencyMs >= 1);

          // (2) socks5hFetch sends ATYP = 0x03 (remote hostname, NEVER local DNS) and parses Content-Length + chunked
          const syntheticHost = 'mock-indexer.mintlayer.invalid';
          const clResp = await socks5hFetch(
            `http://${syntheticHost}:${httpPort}/content-length`,
            undefined,
            { host: '127.0.0.1', port: mockSocks.port, allowPlainHttpForTest: true, timeoutMs: 5_000 }
          );
          assert.equal(clResp.status, 200);
          const clJson = (await clResp.json()) as { ok: boolean; mode: string; height: number };
          assert.equal(clJson.ok, true);
          assert.equal(clJson.mode, 'content-length');
          assert.equal(clJson.height, 810_000);

          const chunkResp = await socks5hFetch(
            `http://${syntheticHost}:${httpPort}/chunked`,
            undefined,
            { host: '127.0.0.1', port: mockSocks.port, allowPlainHttpForTest: true, timeoutMs: 5_000 }
          );
          assert.equal(chunkResp.status, 200);
          const chunkJson = (await chunkResp.json()) as { ok: boolean; mode: string; chunks: number };
          assert.equal(chunkJson.ok, true);
          assert.equal(chunkJson.mode, 'chunked');
          assert.equal(chunkJson.chunks, 2);

          assert.equal(mockSocks.capturedConnects.length, 2);
          for (const rec of mockSocks.capturedConnects) {
            assert.equal(rec.atyp, 0x03, 'SOCKS5h CONNECT must strictly use ATYP = 0x03 (remote DNS)');
            assert.equal(rec.host, syntheticHost);
            assert.equal(rec.port, httpPort);
          }

          // (3) socks5hFetch rejects 3xx redirects (redirect: 'error')
          await assert.rejects(
            () =>
              socks5hFetch(
                `http://${syntheticHost}:${httpPort}/redirect`,
                undefined,
                { host: '127.0.0.1', port: mockSocks.port, allowPlainHttpForTest: true, timeoutMs: 5_000 }
              ),
            (err: unknown) => err instanceof TypeError && /redirect/i.test(err.message)
          );

          // (4) performExternalFetch fails closed when failClosedWhenProxyDown: true & proxy port is closed,
          //     and bypasses proxy for local daemon loopback URLs (127.0.0.1:3030)
          const closedPort = await findFreePort(45100);
          configureOutboundProxy({
            enabled: true,
            mode: 'socks5h',
            host: '127.0.0.1',
            port: closedPort,
            applyToIndexer: true,
            applyToReleaseChecks: true,
            failClosedWhenProxyDown: true,
          });
          assert.equal(getOutboundProxyConfig().port, closedPort);

          let directFetchCalls = 0;
          const spyDirectFetch: typeof fetch = async () => {
            directFetchCalls += 1;
            return new Response(JSON.stringify({ direct: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          };

          await assert.rejects(
            () =>
              performExternalFetch(
                'https://api-server.mintlayer.org/api/v2/chain/tip',
                {},
                'indexer',
                { fetchImpl: spyDirectFetch, timeoutMs: 2_000 }
              ),
            /fail-closed/i
          );
          assert.equal(
            directFetchCalls,
            0,
            'performExternalFetch must NEVER fall back to direct clearnet when failClosedWhenProxyDown is true'
          );
          assert.equal(getOutboundProxyStatus().lastReachable, false);

          // Local daemon loopback URL (127.0.0.1:3030) must bypass outbound proxy completely
          const loopbackRes = await performExternalFetch(
            'http://127.0.0.1:3030/',
            { method: 'POST', body: '{}' },
            'indexer',
            { fetchImpl: spyDirectFetch }
          );
          assert.equal(loopbackRes.status, 200);
          assert.equal(directFetchCalls, 1, 'Local daemon loopback URLs must bypass outbound SOCKS5h proxy');

          // (5) Regression (Bug #3): testOutboundProxyConnectivity(override) with an unsaved draft port
          //     must NEVER overwrite the saved outboundProxyConfig's lastReachable status
          const savedDownProbe = await testOutboundProxyConnectivity();
          assert.equal(savedDownProbe.reachable, false);
          assert.equal(getOutboundProxyStatus().lastReachable, false);

          const draftReachableProbe = await testOutboundProxyConnectivity({
            host: '127.0.0.1',
            port: mockSocks.port,
          });
          assert.equal(draftReachableProbe.reachable, true);
          assert.ok(typeof draftReachableProbe.latencyMs === 'number' && draftReachableProbe.latencyMs >= 1);
          assert.equal(
            getOutboundProxyStatus().lastReachable,
            false,
            'Testing a reachable unsaved draft port must NEVER flip saved down proxy status to true (no false green)'
          );

          // Reverse case: saved reachable proxy must stay true when probing an unreachable/invalid draft port
          configureOutboundProxy({
            enabled: true,
            mode: 'socks5h',
            host: '127.0.0.1',
            port: mockSocks.port,
            failClosedWhenProxyDown: true,
          });
          const savedUpProbe = await testOutboundProxyConnectivity();
          assert.equal(savedUpProbe.reachable, true);
          assert.equal(getOutboundProxyStatus().lastReachable, true);

          const draftDownProbe = await testOutboundProxyConnectivity({
            host: '127.0.0.1',
            port: closedPort,
          });
          assert.equal(draftDownProbe.reachable, false);
          assert.equal(
            getOutboundProxyStatus().lastReachable,
            true,
            'Testing an unreachable unsaved draft port must NEVER flip saved reachable proxy status to false (no false red)'
          );

          const draftInvalidHostProbe = await testOutboundProxyConnectivity({
            host: '8.8.8.8',
            port: 9050,
          });
          assert.equal(draftInvalidHostProbe.reachable, false);
          assert.equal(
            getOutboundProxyStatus().lastReachable,
            true,
            'Testing an invalid non-loopback draft override must preserve saved reachable proxy status'
          );
        } finally {
          configureOutboundProxy(DEFAULT_OUTBOUND_PROXY_CONFIG);
          await mockSocks.close();
          httpTarget.closeAllConnections?.();
          await new Promise<void>((resolve) => httpTarget.close(() => resolve()));
        }

        // 10c. parseWireGuardDumpOutput (active, stale_handshake > 180s, no_tunnels, key truncation & zero private key leakage)
        assert.equal(WIREGUARD_STALE_HANDSHAKE_THRESHOLD_SEC, 180);
        const nowEpoch = 1_760_000_000;
        const secretPrivateKey = 'SUPER_SECRET_WG_PRIVATE_KEY_DO_NOT_LEAK_999=';
        const secretPsk = 'SUPER_SECRET_WG_PSK_DO_NOT_LEAK_888=';
        const fullPeerPubKey = 'AbCdEfGh1234567890FullPeerPublicKeyXYZ=';

        const wgActiveDump = [
          `wg0\t${secretPrivateKey}\tLocalPubKey1234567890=\t51820\toff`,
          `wg0\t${fullPeerPubKey}\t${secretPsk}\t198.51.100.20:51820\t0.0.0.0/0\t${nowEpoch - 45}\t1048576\t524288\t25`,
        ].join('\n');
        const wgActive = parseWireGuardDumpOutput(wgActiveDump, nowEpoch);
        assert.equal(wgActive.status, 'active');
        assert.equal(wgActive.interfaceName, 'wg0');
        assert.equal(wgActive.latestHandshakeAgeSec, 45);
        assert.equal(wgActive.staleHandshakeWarning, false);
        assert.equal(wgActive.totalRxBytes, 1_048_576);
        assert.equal(wgActive.totalTxBytes, 524_288);
        assert.equal(wgActive.peers.length, 1);
        assert.equal(wgActive.peers[0].publicKeyPrefix, 'AbCdEfGh...');
        assert.equal(wgActive.peers[0].stale, false);

        const wgSerialized = JSON.stringify(wgActive);
        assert.equal(wgSerialized.includes(secretPrivateKey), false, 'WireGuard parser must NEVER leak private keys');
        assert.equal(wgSerialized.includes(secretPsk), false, 'WireGuard parser must NEVER leak preshared keys');
        assert.equal(
          wgSerialized.includes('1234567890FullPeerPublicKey'),
          false,
          'WireGuard peer public keys must be strictly truncated to 8-char prefix'
        );

        const wgStaleDump = [
          `wg0\t${secretPrivateKey}\tLocalPubKey=\t51820\toff`,
          `wg0\t${fullPeerPubKey}\t(none)\t198.51.100.20:51820\t0.0.0.0/0\t${nowEpoch - 245}\t2048\t1024\t25`,
        ].join('\n');
        const wgStale = parseWireGuardDumpOutput(wgStaleDump, nowEpoch);
        assert.equal(wgStale.status, 'stale_handshake');
        assert.equal(wgStale.latestHandshakeAgeSec, 245);
        assert.equal(wgStale.staleHandshakeWarning, true);
        assert.equal(wgStale.peers[0].stale, true);

        const wgBoundaryOk = parseWireGuardDumpOutput(
          `wg0\t${fullPeerPubKey}\t(none)\t198.51.100.20:51820\t0.0.0.0/0\t${nowEpoch - 180}\t100\t100\t25`,
          nowEpoch
        );
        assert.equal(wgBoundaryOk.status, 'active');

        const wgNone = parseWireGuardDumpOutput('', nowEpoch);
        assert.equal(wgNone.status, 'no_tunnels');
        assert.equal(wgNone.staleHandshakeWarning, false);
        assert.equal(wgNone.peers.length, 0);

        // 10d. parseTailscaleExitNodeStatus (active online, active offline, no exit node, stopped)
        const tsOnline = parseTailscaleExitNodeStatus(
          JSON.stringify({
            BackendState: 'Running',
            ExitNodeStatus: {
              ID: 'node-exit-1',
              Online: true,
              TailscaleIPs: ['100.100.1.10/32'],
            },
            Peer: {
              p1: {
                ID: 'node-exit-1',
                HostName: 'vpn-exit-fra',
                Online: true,
                ExitNode: true,
                TailscaleIPs: ['100.100.1.10'],
              },
            },
          })
        );
        assert.equal(tsOnline.active, true);
        assert.equal(tsOnline.exitNodeId, 'node-exit-1');
        assert.equal(tsOnline.exitNodeHostName, 'vpn-exit-fra');
        assert.equal(tsOnline.online, true);
        assert.deepEqual(tsOnline.tailscaleIps, ['100.100.1.10']);

        const tsOffline = parseTailscaleExitNodeStatus(
          JSON.stringify({
            BackendState: 'Running',
            ExitNodeStatus: {
              ID: 'node-exit-1',
              Online: false,
              TailscaleIPs: ['100.100.1.10/32'],
            },
            Peer: {
              p1: {
                ID: 'node-exit-1',
                HostName: 'vpn-exit-fra',
                Online: false,
                ExitNode: true,
                TailscaleIPs: ['100.100.1.10'],
              },
            },
          })
        );
        assert.equal(tsOffline.active, true);
        assert.equal(tsOffline.online, false);
        assert.equal(tsOffline.exitNodeHostName, 'vpn-exit-fra');

        const tsNoExit = parseTailscaleExitNodeStatus(
          JSON.stringify({
            BackendState: 'Running',
            ExitNodeStatus: null,
            Peer: {
              p1: { ID: 'peer-2', HostName: 'phone', Online: true, ExitNode: false },
            },
          })
        );
        assert.equal(tsNoExit.active, false);
        assert.equal(tsNoExit.exitNodeId, null);
        assert.equal(tsNoExit.exitNodeHostName, null);
        assert.equal(tsNoExit.online, null);

        const tsStopped = parseTailscaleExitNodeStatus(JSON.stringify({ BackendState: 'Stopped' }));
        assert.equal(tsStopped.active, false);
        assert.equal(tsStopped.online, false);

        // 10e. ExpressVPN CLI status parsing (Connecting / Empty / Unrecognized error / ANSI stripping)
        const evpnConn = parseExpressVpnStatusOutput('Connecting...\n');
        assert.equal(evpnConn.connected, false);
        assert.equal(evpnConn.state, 'connecting');
        const evpnEmpty = parseExpressVpnStatusOutput('');
        assert.equal(evpnEmpty.connected, false);
        assert.equal(evpnEmpty.state, 'unavailable');
        const evpnErrOut = parseExpressVpnStatusOutput('Error: daemon socket unreachable\n');
        assert.equal(evpnErrOut.connected, false);
        assert.equal(evpnErrOut.state, 'unavailable');

        return 'Verified loopback-only proxy validation, live RFC 1928 SOCKS5h ATYP=0x03 handshake + Content-Length/chunked/3xx-block, fail-closed + local loopback bypass, WireGuard dump parsing (zero key leaks & >180s stale detection), Tailscale exit-node status parsing, and ExpressVPN CLI status parsing.';
      }
    );

    // =========================================================================
    // SUITE 11: Tier 3 #16 Wallet Spend Guard, Ransomware Canary & Persistence
    // =========================================================================
    await runSuite(
      'Suite 11 — Tier 3 #16 Wallet Spend Guard, Ransomware Canary & Tier 3 Persistence',
      async () => {
        // 11a. Default safety posture & pure helpers
        assert.equal(DEFAULT_WALLET_SPEND_CANARY_CONFIG.autoLockOnUnexpectedSpend, false);
        assert.equal(DEFAULT_WALLET_SPEND_CANARY_CONFIG.autoLockOnCanaryTrip, false);
        assert.equal(
          validateWalletSpendCanaryConfigPartial({ confirmationLagPolls: 0 }).ok,
          false
        );
        assert.equal(
          validateWalletSpendCanaryConfigPartial({ confirmationLagPolls: 11 }).ok,
          false
        );
        assert.equal(
          validateWalletSpendCanaryConfigPartial({ minUnexpectedDropMlt: -10 }).ok,
          false
        );
        assert.equal(
          validateWalletSpendCanaryConfigPartial({ minUnexpectedDropMlt: 75, confirmationLagPolls: 3 }).ok,
          true
        );

        const pureDelta = evaluateSpendableDelta({
          baselineSpendableMlt: 100_000,
          currentSpendableMlt: 99_000,
          knownPendingOutboundMlt: 200,
          lockedDeltaMlt: 0,
          minUnexpectedDropMlt: 50,
          confirmationLagPolls: 2,
          previousConsecutiveUnexpectedPolls: 1,
        });
        assert.equal(pureDelta.unexpectedDropMlt, 800);
        assert.equal(pureDelta.alertTripped, true);

        const pureSuspicious = findSuspiciousRansomwareFiles([
          'user-profile.json',
          'wallet.locked',
          'vault.mlvault.encrypted',
        ]);
        assert.deepEqual(pureSuspicious, ['vault.mlvault.encrypted', 'wallet.locked']);

        const testHash = computeCanaryIntegrityHash({
          magic: 'ML_POOLOPS_RANSOMWARE_CANARY_V1',
          schemaVersion: 1,
          nonceHex: '0123456789abcdef0123456789abcdef',
          createdAt: '2026-12-11T00:00:00.000Z',
        });
        assert.match(testHash, /^[0-9a-f]{64}$/);

        // 11b. WalletSpendCanaryGuard Spend Guard end-to-end behavior
        const spendDir = path.join(tempRoot, 'tier3-spend-guard-isolated');
        fs.mkdirSync(spendDir, { recursive: true });
        const spendAlerts: number[] = [];
        const autoLockEvents: Array<{ trigger: string; reason: string }> = [];
        const spendGuard = new WalletSpendCanaryGuard({
          userDataDir: spendDir,
          appDir: repoRoot,
          onUnexpectedSpendAlert: (dropMlt) => {
            spendAlerts.push(dropMlt);
          },
          onAutoLockRequested: (trigger, reason) => {
            autoLockEvents.push({ trigger, reason });
          },
        });

        const t0 = 1_760_000_000_000;

        // (1) Ignores Simulation mode balances cleanly
        const sim1 = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 500_000,
          mode: 'simulation',
          nowMs: t0,
        });
        const sim2 = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 100,
          mode: 'simulation',
          nowMs: t0 + 1_000,
        });
        assert.equal(sim1.alertTripped, false);
        assert.equal(sim2.alertTripped, false);
        assert.equal(sim2.state.spendGuard.status, 'uninitialized');
        assert.equal(sim2.state.spendGuard.baselineSpendableMlt, null);

        // (2) Mainnet baseline + known outbound spend suppression + upward lockedStakedMlt / activePoolCount suppression
        const baseRes = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 100_000,
          lockedStakedMlt: 40_000,
          activePoolCount: 1,
          mode: 'mainnet',
          nowMs: t0 + 2_000,
        });
        assert.equal(baseRes.alertTripped, false);
        assert.equal(baseRes.state.spendGuard.status, 'monitoring');
        assert.equal(baseRes.state.spendGuard.baselineSpendableMlt, 100_000);

        spendGuard.recordKnownOutboundSpend(2_500, 'delegation_stake', 'tx-known-01', 600_000, t0 + 2_500);
        const knownDropRes = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 97_500,
          lockedStakedMlt: 40_000,
          activePoolCount: 1,
          mode: 'mainnet',
          nowMs: t0 + 3_000,
        });
        assert.equal(knownDropRes.alertTripped, false);
        assert.equal(knownDropRes.state.spendGuard.status, 'monitoring');
        assert.equal(knownDropRes.state.spendGuard.baselineSpendableMlt, 97_500);

        // Pool creation / stake lock shift: spendable drops 40,000 while lockedStakedMlt rises 40,000
        const stakeShiftRes = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 57_500,
          lockedStakedMlt: 80_000,
          activePoolCount: 2,
          mode: 'mainnet',
          nowMs: t0 + 4_000,
        });
        assert.equal(stakeShiftRes.alertTripped, false);
        assert.equal(stakeShiftRes.state.spendGuard.status, 'monitoring');
        assert.equal(stakeShiftRes.state.spendGuard.baselineSpendableMlt, 57_500);

        // Upward activePoolCount shift fallback when lockedStakedMlt is omitted
        const poolCountGuard = new WalletSpendCanaryGuard({
          userDataDir: path.join(tempRoot, 'tier3-pool-count-guard'),
          appDir: repoRoot,
        });
        await poolCountGuard.evaluateSpendableBalance({
          spendableMlt: 90_000,
          activePoolCount: 1,
          mode: 'mainnet',
          nowMs: t0,
        });
        const poolCreatedRes = await poolCountGuard.evaluateSpendableBalance({
          spendableMlt: 50_000,
          activePoolCount: 2,
          mode: 'mainnet',
          nowMs: t0 + 1_000,
        });
        assert.equal(poolCreatedRes.alertTripped, false);
        assert.equal(poolCreatedRes.state.spendGuard.status, 'monitoring');
        assert.equal(poolCreatedRes.state.spendGuard.baselineSpendableMlt, 50_000);

        // (3) Confirmation lag hysteresis (2 consecutive polls required before alert_unexpected_spend)
        const lagPoll1 = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 56_500,
          lockedStakedMlt: 80_000,
          activePoolCount: 2,
          mode: 'mainnet',
          nowMs: t0 + 5_000,
        });
        assert.equal(lagPoll1.alertTripped, false);
        assert.equal(lagPoll1.state.spendGuard.status, 'monitoring');
        assert.equal(lagPoll1.state.spendGuard.consecutiveUnexpectedPolls, 1);
        assert.equal(spendAlerts.length, 0);

        // (4) Poll 2 fires alert_unexpected_spend — alert-only by default (autoLockTriggered: false)
        const lagPoll2 = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 56_500,
          lockedStakedMlt: 80_000,
          activePoolCount: 2,
          mode: 'mainnet',
          nowMs: t0 + 6_000,
        });
        assert.equal(lagPoll2.alertTripped, true);
        assert.equal(lagPoll2.state.spendGuard.status, 'alert_unexpected_spend');
        assert.equal(lagPoll2.unexpectedDropMlt, 1_000);
        assert.equal(lagPoll2.autoLockTriggered, false);
        assert.equal(spendAlerts.length, 1);
        assert.equal(autoLockEvents.length, 0, 'Auto-lock must NEVER trigger when autoLockOnUnexpectedSpend is false');

        // (5) acknowledgeSpendAlert() resets cleanly to 'monitoring' and re-baselines
        const ackedSpend = spendGuard.acknowledgeSpendAlert(true);
        assert.equal(ackedSpend.status, 'monitoring');
        assert.equal(ackedSpend.baselineSpendableMlt, 56_500);
        assert.equal(ackedSpend.consecutiveUnexpectedPolls, 0);
        assert.equal(ackedSpend.lastUnexpectedDropMlt, null);
        assert.equal(ackedSpend.autoLockTriggered, false);

        // Opt-in autoLockOnUnexpectedSpend: true triggers onAutoLockRequested on 2nd unexpected poll
        spendGuard.updateConfig({ autoLockOnUnexpectedSpend: true });
        await spendGuard.evaluateSpendableBalance({
          spendableMlt: 55_000,
          lockedStakedMlt: 80_000,
          activePoolCount: 2,
          mode: 'mainnet',
          nowMs: t0 + 7_000,
        });
        const optInLockRes = await spendGuard.evaluateSpendableBalance({
          spendableMlt: 55_000,
          lockedStakedMlt: 80_000,
          activePoolCount: 2,
          mode: 'mainnet',
          nowMs: t0 + 8_000,
        });
        assert.equal(optInLockRes.alertTripped, true);
        assert.equal(optInLockRes.autoLockTriggered, true);
        assert.equal(autoLockEvents.length, 1);
        assert.equal(autoLockEvents[0].trigger, 'unexpected_wallet_spend');

        // 11c. Ransomware Canary Guard in isolated os.tmpdir() userDataDir
        const canaryDir = path.join(tempRoot, 'tier3-canary-isolated');
        fs.mkdirSync(canaryDir, { recursive: true });
        const canaryTrips: string[] = [];
        const canaryAutoLocks: string[] = [];
        const canaryGuard = new WalletSpendCanaryGuard({
          userDataDir: canaryDir,
          appDir: repoRoot,
          onCanaryTripped: (st) => {
            canaryTrips.push(st.status);
          },
          onAutoLockRequested: (trigger) => {
            canaryAutoLocks.push(trigger);
          },
        });

        // (1) initializeCanary creates .ml-poolops-canary.json + .sig; verifyCanary returns 'intact'
        const initCanary = canaryGuard.initializeCanary();
        const canaryPath = path.join(canaryDir, CANARY_FILE_NAME);
        const canarySigPath = path.join(canaryDir, CANARY_SIG_FILE_NAME);
        assert.equal(initCanary.status, 'intact');
        assert.equal(fs.existsSync(canaryPath), true);
        assert.equal(fs.existsSync(canarySigPath), true);

        const intactCheck = await canaryGuard.verifyCanary();
        assert.equal(intactCheck.tripped, false);
        assert.equal(intactCheck.autoLockTriggered, false);
        assert.equal(intactCheck.status.status, 'intact');

        // (2) Modifying canary triggers 'tampered' + onCanaryTripped (alert-only by default -> zero auto-lock)
        fs.writeFileSync(canaryPath, '{"tampered":true}', 'utf8');
        const tamperCheck = await canaryGuard.verifyCanary();
        assert.equal(tamperCheck.tripped, true);
        assert.equal(tamperCheck.status.status, 'tampered');
        assert.equal(tamperCheck.autoLockTriggered, false);
        assert.deepEqual(canaryTrips, ['tampered']);
        assert.equal(canaryAutoLocks.length, 0);

        // Opt-in autoLockOnCanaryTrip: true triggers onAutoLockRequested on tamper
        canaryGuard.acknowledge({ clearSpendAlert: true, reinitializeCanary: true });
        canaryGuard.updateConfig({ autoLockOnCanaryTrip: true });
        fs.appendFileSync(canaryPath, '\n# ransomware-mutation', 'utf8');
        const tamperOptInLock = await canaryGuard.verifyCanary();
        assert.equal(tamperOptInLock.tripped, true);
        assert.equal(tamperOptInLock.status.status, 'tampered');
        assert.equal(tamperOptInLock.autoLockTriggered, true);
        assert.deepEqual(canaryAutoLocks, ['ransomware_canary_tripped']);

        // (3) Deleting canary triggers 'missing'
        canaryGuard.updateConfig({ autoLockOnCanaryTrip: false });
        canaryGuard.acknowledge({ clearSpendAlert: true, reinitializeCanary: true });
        fs.unlinkSync(canaryPath);
        const missingCheck = await canaryGuard.verifyCanary();
        assert.equal(missingCheck.tripped, true);
        assert.equal(missingCheck.status.status, 'missing');

        // (4) Dropping dummy.locked in userDataDir triggers 'suspicious_extension' listing dummy.locked
        canaryGuard.acknowledge({ clearSpendAlert: true, reinitializeCanary: true });
        const dummyLockedPath = path.join(canaryDir, 'dummy.locked');
        fs.writeFileSync(dummyLockedPath, 'encrypted-payload', 'utf8');
        const extCheck = await canaryGuard.verifyCanary();
        assert.equal(extCheck.tripped, true);
        assert.equal(extCheck.status.status, 'suspicious_extension');
        assert.ok(extCheck.status.suspiciousFiles.includes('dummy.locked'));

        // (5) Cleaning suspicious file + acknowledge({ clearSpendAlert: true, reinitializeCanary: true }) recovers cleanly
        fs.unlinkSync(dummyLockedPath);
        const recoveredState = canaryGuard.acknowledge({
          clearSpendAlert: true,
          reinitializeCanary: true,
        });
        assert.equal(recoveredState.ransomwareCanary.status, 'intact');
        assert.deepEqual(recoveredState.ransomwareCanary.suspiciousFiles, []);
        const postRecoverVerify = await canaryGuard.verifyCanary();
        assert.equal(postRecoverVerify.tripped, false);
        assert.equal(postRecoverVerify.status.status, 'intact');

        // 11c-2. Regression (Bug #4): Toggling spendGuardEnabled / canaryEnabled OFF -> ON resets
        //        notification latches & clears stale baselines cleanly
        const toggleDir = path.join(tempRoot, 'tier3-toggle-reset-isolated');
        fs.mkdirSync(toggleDir, { recursive: true });
        let toggleSpendAlerts = 0;
        let toggleSpendAutoLocks = 0;
        let toggleCanaryTrips = 0;
        let toggleCanaryAutoLocks = 0;
        const toggleGuard = new WalletSpendCanaryGuard({
          userDataDir: toggleDir,
          appDir: repoRoot,
          initialConfig: {
            spendGuardEnabled: true,
            minUnexpectedDropMlt: 50,
            confirmationLagPolls: 2,
            autoLockOnUnexpectedSpend: true,
            canaryEnabled: true,
            autoLockOnCanaryTrip: true,
          },
          onUnexpectedSpendAlert: () => {
            toggleSpendAlerts += 1;
          },
          onCanaryTripped: () => {
            toggleCanaryTrips += 1;
          },
          onAutoLockRequested: (trigger) => {
            if (trigger === 'unexpected_wallet_spend') toggleSpendAutoLocks += 1;
            if (trigger === 'ransomware_canary_tripped') toggleCanaryAutoLocks += 1;
          },
        });

        // Spend Guard: trip alert -> toggle OFF -> manual external spend while OFF -> toggle ON -> re-baseline cleanly & re-arm alert/auto-lock
        await toggleGuard.evaluateSpendableBalance({ spendableMlt: 100_000, mode: 'mainnet', nowMs: t0 });
        await toggleGuard.evaluateSpendableBalance({ spendableMlt: 98_000, mode: 'mainnet', nowMs: t0 + 1_000 });
        const tripBeforeOff = await toggleGuard.evaluateSpendableBalance({
          spendableMlt: 98_000,
          mode: 'mainnet',
          nowMs: t0 + 2_000,
        });
        assert.equal(tripBeforeOff.alertTripped, true);
        assert.equal(toggleSpendAlerts, 1);
        assert.equal(toggleSpendAutoLocks, 1);

        const spendOffState = toggleGuard.updateConfig({ spendGuardEnabled: false });
        assert.equal(spendOffState.spendGuard.status, 'disabled');
        assert.equal(spendOffState.spendGuard.baselineSpendableMlt, null);
        assert.equal(spendOffState.spendGuard.consecutiveUnexpectedPolls, 0);
        assert.equal(spendOffState.spendGuard.autoLockTriggered, false);

        const spendReOnState = toggleGuard.updateConfig({ spendGuardEnabled: true });
        assert.equal(spendReOnState.spendGuard.status, 'uninitialized');

        // Lower balance from manual spend during OFF must establish fresh baseline (zero false positive!)
        const postOffBaseline = await toggleGuard.evaluateSpendableBalance({
          spendableMlt: 20_000,
          mode: 'mainnet',
          nowMs: t0 + 3_000,
        });
        assert.equal(postOffBaseline.alertTripped, false);
        assert.equal(postOffBaseline.state.spendGuard.status, 'monitoring');
        assert.equal(postOffBaseline.state.spendGuard.baselineSpendableMlt, 20_000);

        // Subsequent unexpected drop after OFF -> ON must fire alert + auto-lock cleanly (not permanently suppressed!)
        await toggleGuard.evaluateSpendableBalance({ spendableMlt: 18_500, mode: 'mainnet', nowMs: t0 + 4_000 });
        const tripAfterReOn = await toggleGuard.evaluateSpendableBalance({
          spendableMlt: 18_500,
          mode: 'mainnet',
          nowMs: t0 + 5_000,
        });
        assert.equal(tripAfterReOn.alertTripped, true);
        assert.equal(tripAfterReOn.autoLockTriggered, true);
        assert.equal(toggleSpendAlerts, 2, 'Toggling spendGuardEnabled OFF -> ON must reset spendAlertNotified');
        assert.equal(toggleSpendAutoLocks, 2, 'Toggling spendGuardEnabled OFF -> ON must re-arm spend auto-lock');

        // Canary Guard: trip via tamper -> toggle OFF -> toggle ON -> verifyCanary re-fires alert & auto-lock cleanly
        toggleGuard.initializeCanary(true);
        const toggleCanaryPath = path.join(toggleDir, CANARY_FILE_NAME);
        fs.writeFileSync(toggleCanaryPath, '{"tampered":1}', 'utf8');
        const canaryTrip1 = await toggleGuard.verifyCanary();
        assert.equal(canaryTrip1.tripped, true);
        assert.equal(toggleCanaryTrips, 1);
        assert.equal(toggleCanaryAutoLocks, 1);

        const canaryOffState = toggleGuard.updateConfig({ canaryEnabled: false });
        assert.equal(canaryOffState.ransomwareCanary.status, 'disabled');
        assert.equal(canaryOffState.ransomwareCanary.autoLockTriggered, false);
        assert.deepEqual(canaryOffState.ransomwareCanary.suspiciousFiles, []);

        toggleGuard.updateConfig({ canaryEnabled: true });
        const canaryTrip2 = await toggleGuard.verifyCanary();
        assert.equal(canaryTrip2.tripped, true);
        assert.equal(canaryTrip2.autoLockTriggered, true);
        assert.equal(toggleCanaryTrips, 2, 'Toggling canaryEnabled OFF -> ON must reset canaryTripNotified');
        assert.equal(toggleCanaryAutoLocks, 2, 'Toggling canaryEnabled OFF -> ON must re-arm canary auto-lock');

        // 11d. LocalUserDataStore Tier 3 persistence round-trip + parsers + legacy backward compatibility
        const tier3StoreDir = path.join(tempRoot, 'tier3-store-roundtrip');
        const prevDir = process.env.ML_POOLOPS_USER_DATA_DIR;
        try {
          // Verify pure Tier 3 persistence parsers sanitize invalid/out-of-range inputs safely
          const sanitizedThermal = parsePersistedThermalGuardConfig({
            enabled: true,
            warnTempC: 105,
            criticalTempC: 90,
            autoEcoModeOnThermalWarn: true,
          });
          assert.ok(sanitizedThermal && sanitizedThermal.criticalTempC > sanitizedThermal.warnTempC);

          const sanitizedProxy = parsePersistedOutboundProxyConfig({
            enabled: true,
            mode: 'socks5h',
            host: '8.8.8.8',
            port: 9150,
          });
          assert.ok(sanitizedProxy);
          assert.equal(sanitizedProxy.host, '127.0.0.1', 'Non-loopback persisted proxy host must sanitize to 127.0.0.1');
          assert.equal(sanitizedProxy.port, 9150);

          const sanitizedSpend = parsePersistedWalletSpendCanaryConfig({
            spendGuardEnabled: true,
            minUnexpectedDropMlt: 125,
            confirmationLagPolls: 99,
            autoLockOnUnexpectedSpend: true,
            canaryEnabled: true,
            autoLockOnCanaryTrip: false,
          });
          assert.ok(sanitizedSpend);
          assert.equal(sanitizedSpend.confirmationLagPolls, 10);
          assert.equal(sanitizedSpend.minUnexpectedDropMlt, 125);

          process.env.ML_POOLOPS_USER_DATA_DIR = tier3StoreDir;
          const store = new LocalUserDataStore(repoRoot);
          const thermalCfg: ThermalGuardConfig = {
            enabled: true,
            warnTempC: 77,
            criticalTempC: 89,
            autoEcoModeOnThermalWarn: true,
          };
          const proxyCfg: OutboundProxyConfig = {
            enabled: true,
            mode: 'socks5h',
            host: '::1',
            port: 9150,
            applyToIndexer: true,
            applyToReleaseChecks: false,
            failClosedWhenProxyDown: true,
          };
          const spendCanaryCfg: WalletSpendCanaryConfig = {
            spendGuardEnabled: true,
            minUnexpectedDropMlt: 85,
            confirmationLagPolls: 3,
            autoLockOnUnexpectedSpend: false,
            canaryEnabled: true,
            autoLockOnCanaryTrip: true,
          };

          store.saveUserProfile({
            schemaVersion: 1,
            updatedAt: new Date().toISOString(),
            mainWalletDepositAddress: '',
            coldDecommissionAddress: '',
            backupExported: false,
            spotCheckVerified: false,
            thermalGuard: thermalCfg,
            outboundProxy: proxyCfg,
            walletSpendCanary: spendCanaryCfg,
          });

          const reloadedStore = new LocalUserDataStore(repoRoot);
          const reloadedProfile = reloadedStore.loadUserProfile();
          assert.ok(reloadedProfile);
          assert.deepEqual(reloadedProfile.thermalGuard, thermalCfg);
          assert.deepEqual(reloadedProfile.outboundProxy, proxyCfg);
          assert.deepEqual(reloadedProfile.walletSpendCanary, spendCanaryCfg);

          // Legacy backward compatibility: profile JSON without Tier 3 fields loads cleanly
          const legacyStoreDir = path.join(tempRoot, 'tier3-store-legacy');
          fs.mkdirSync(legacyStoreDir, { recursive: true });
          fs.writeFileSync(
            path.join(legacyStoreDir, 'user-profile.json'),
            JSON.stringify(
              {
                schemaVersion: 1,
                updatedAt: '2026-01-01T00:00:00.000Z',
                mainWalletDepositAddress: '',
                coldDecommissionAddress: '',
                backupExported: true,
                spotCheckVerified: false,
                maxPoolCap: 4,
              },
              null,
              2
            ),
            'utf8'
          );
          process.env.ML_POOLOPS_USER_DATA_DIR = legacyStoreDir;
          const legacyStore = new LocalUserDataStore(repoRoot);
          const legacyProfile = legacyStore.loadUserProfile();
          assert.ok(legacyProfile);
          assert.equal(legacyProfile.backupExported, true);
          assert.equal(legacyProfile.maxPoolCap, 4);
          assert.equal(legacyProfile.thermalGuard, undefined);
          assert.equal(legacyProfile.outboundProxy, undefined);
          assert.equal(legacyProfile.walletSpendCanary, undefined);
        } finally {
          if (prevDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = prevDir;
        }

        return 'Verified WalletSpendCanaryGuard (Simulation ignore, Mainnet baseline, known outbound & stake-lock suppression, 2-poll lag hysteresis, alert-only default + opt-in auto-lock, acknowledge reset), Ransomware Canary (intact/tampered/missing/suspicious_extension/acknowledge), and LocalUserDataStore Tier 3 persistence + legacy compatibility.';
      }
    );

    // =========================================================================
    // SUITE 12: Tier 3 Live HTTP Routes + Tooltip & User Guide Integrity
    // =========================================================================
    await runSuite(
      'Suite 12 — Tier 3 Live HTTP Routes + Tooltip & User Guide Integrity',
      async () => {
        // 12a. Live isolated ephemeral loopback server testing all 10 Tier 3 HTTP routes + 429 rate limiting
        const port = await findFreePort(44400);
        const desktopToken = crypto.randomBytes(32).toString('hex');
        const tsxCli = path.resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
        const distIndexDir = path.join(tempRoot, 'live-tier3-dist');
        const liveTier3UserData = path.join(tempRoot, 'live-tier3-user-data');
        fs.mkdirSync(distIndexDir, { recursive: true });
        fs.writeFileSync(path.join(distIndexDir, 'index.html'), '<!doctype html><title>HUD</title>', 'utf8');

        const authHeaders = {
          'X-PoolOps-Desktop-Token': desktopToken,
          'X-PoolOps-HUD': '1',
        };

        const mockSocks = await startMockSocks5LoopbackServer();
        const serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
          cwd: repoRoot,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: String(port),
            ML_DESKTOP_BIND_HOST: '127.0.0.1',
            ML_DESKTOP_DIST_DIR: distIndexDir,
            ML_DESKTOP_SESSION_TOKEN: desktopToken,
            ML_POOLOPS_DATA_ROOT: tempRoot,
            ML_POOLOPS_USER_DATA_DIR: liveTier3UserData,
          },
        });

        const exitPromise = new Promise<number | null>((resolve) => {
          serverProc.once('exit', (code) => resolve(code));
        });

        try {
          let ready = false;
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            try {
              const probe = await rawHttpRequest({
                port,
                method: 'GET',
                path: '/api/state',
                headers: authHeaders,
              });
              if (probe.status === 200) {
                ready = true;
                break;
              }
            } catch {
              // Booting
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          assert.equal(ready, true, 'Isolated Tier 3 live HTTP server must start on loopback');

          // Routes 1-3: GET /api/pc-guard/thermal, POST /api/pc-guard/thermal/config (400/200), POST /api/pc-guard/thermal/check
          const thermalGet = await rawHttpRequest({
            port,
            method: 'GET',
            path: '/api/pc-guard/thermal',
            headers: authHeaders,
          });
          assert.equal(thermalGet.status, 200);
          const thermalGetJson = JSON.parse(thermalGet.body) as { ok: boolean; status: ThermalGuardStatus };
          assert.equal(thermalGetJson.ok, true);
          assert.equal(thermalGetJson.status.status, 'disabled');

          const thermalBad1 = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/pc-guard/thermal/config',
            headers: authHeaders,
            body: JSON.stringify({ warnTempC: 95, criticalTempC: 85 }),
          });
          assert.equal(thermalBad1.status, 400);

          const thermalBad2 = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/pc-guard/thermal/config',
            headers: authHeaders,
            body: JSON.stringify({ warnTempC: 30, criticalTempC: 140 }),
          });
          assert.equal(thermalBad2.status, 400);

          const thermalCfgOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/pc-guard/thermal/config',
            headers: authHeaders,
            body: JSON.stringify({
              enabled: false,
              warnTempC: 76,
              criticalTempC: 88,
              autoEcoModeOnThermalWarn: true,
            }),
          });
          assert.equal(thermalCfgOk.status, 200);
          const thermalCfgJson = JSON.parse(thermalCfgOk.body) as { thermalGuard?: ThermalGuardStatus };
          assert.equal(thermalCfgJson.thermalGuard?.config.warnTempC, 76);
          assert.equal(thermalCfgJson.thermalGuard?.config.criticalTempC, 88);

          const thermalCheckRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/pc-guard/thermal/check',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(thermalCheckRes.status, 200);
          const thermalCheckJson = JSON.parse(thermalCheckRes.body) as {
            ok: boolean;
            status: ThermalGuardStatus;
          };
          assert.equal(thermalCheckJson.ok, true);
          assert.equal(thermalCheckJson.status.status, 'disabled');

          // Routes 4-6: GET /api/vpn-guard/proxy, POST /api/vpn-guard/proxy/config (400/200), POST /api/vpn-guard/proxy/test (400/200)
          const proxyGet = await rawHttpRequest({
            port,
            method: 'GET',
            path: '/api/vpn-guard/proxy',
            headers: authHeaders,
          });
          assert.equal(proxyGet.status, 200);
          const proxyGetJson = JSON.parse(proxyGet.body) as {
            ok: boolean;
            config: OutboundProxyConfig;
            status: OutboundProxyStatus;
          };
          assert.equal(proxyGetJson.ok, true);
          assert.equal(proxyGetJson.config.host, '127.0.0.1');

          const proxyBadHost = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/vpn-guard/proxy/config',
            headers: authHeaders,
            body: JSON.stringify({ enabled: true, mode: 'socks5h', host: '8.8.8.8', port: 9050 }),
          });
          assert.equal(proxyBadHost.status, 400);

          const proxyBadPort = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/vpn-guard/proxy/config',
            headers: authHeaders,
            body: JSON.stringify({ port: 70000 }),
          });
          assert.equal(proxyBadPort.status, 400);

          const proxyCfgOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/vpn-guard/proxy/config',
            headers: authHeaders,
            body: JSON.stringify({
              enabled: true,
              mode: 'socks5h',
              host: '127.0.0.1',
              port: mockSocks.port,
              applyToIndexer: true,
              applyToReleaseChecks: true,
              failClosedWhenProxyDown: true,
            }),
          });
          assert.equal(proxyCfgOk.status, 200);
          const proxyCfgJson = JSON.parse(proxyCfgOk.body) as { outboundProxy?: OutboundProxyStatus };
          assert.equal(proxyCfgJson.outboundProxy?.config.port, mockSocks.port);

          const proxyTestBadHost = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/vpn-guard/proxy/test',
            headers: authHeaders,
            body: JSON.stringify({ host: '8.8.8.8', port: 9050 }),
          });
          assert.equal(proxyTestBadHost.status, 400);

          const proxyTestOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/vpn-guard/proxy/test',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(proxyTestOk.status, 200);
          const proxyTestJson = JSON.parse(proxyTestOk.body) as {
            ok: boolean;
            reachable: boolean;
            latencyMs: number | null;
            error: string | null;
          };
          assert.equal(proxyTestJson.ok, true);
          assert.equal(proxyTestJson.reachable, true);
          assert.ok(typeof proxyTestJson.latencyMs === 'number' && proxyTestJson.latencyMs >= 1);
          assert.equal(proxyTestJson.error, null);

          // Reset proxy back to direct before finishing
          await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/vpn-guard/proxy/config',
            headers: authHeaders,
            body: JSON.stringify({ enabled: false, mode: 'direct' }),
          });

          // Routes 7-10: GET/POST /api/security/spend-canary*, config 400/200, check (tamper detection), acknowledge (400/200)
          const scGet = await rawHttpRequest({
            port,
            method: 'GET',
            path: '/api/security/spend-canary',
            headers: authHeaders,
          });
          assert.equal(scGet.status, 200);
          const scGetJson = JSON.parse(scGet.body) as { ok: boolean; status: WalletSpendCanaryState };
          assert.equal(scGetJson.ok, true);
          assert.equal(scGetJson.status.ransomwareCanary.status, 'intact');

          const scBadLag = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/spend-canary/config',
            headers: authHeaders,
            body: JSON.stringify({ confirmationLagPolls: 0 }),
          });
          assert.equal(scBadLag.status, 400);

          const scBadLagHigh = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/spend-canary/config',
            headers: authHeaders,
            body: JSON.stringify({ confirmationLagPolls: 15 }),
          });
          assert.equal(scBadLagHigh.status, 400);

          const scCfgOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/spend-canary/config',
            headers: authHeaders,
            body: JSON.stringify({
              minUnexpectedDropMlt: 75,
              confirmationLagPolls: 3,
              autoLockOnUnexpectedSpend: false,
              autoLockOnCanaryTrip: false,
            }),
          });
          assert.equal(scCfgOk.status, 200);
          const scCfgJson = JSON.parse(scCfgOk.body) as { walletSpendCanary?: WalletSpendCanaryState };
          assert.equal(scCfgJson.walletSpendCanary?.config.minUnexpectedDropMlt, 75);
          assert.equal(scCfgJson.walletSpendCanary?.config.confirmationLagPolls, 3);

          // Tamper with live server's isolated canary file, verify /check reports 'tampered'
          const liveCanaryPath = path.join(liveTier3UserData, CANARY_FILE_NAME);
          assert.equal(fs.existsSync(liveCanaryPath), true);
          fs.writeFileSync(liveCanaryPath, '{"corrupted":true}', 'utf8');

          const scCheckRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/spend-canary/check',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(scCheckRes.status, 200);
          const scCheckJson = JSON.parse(scCheckRes.body) as {
            ok: boolean;
            status: WalletSpendCanaryState;
          };
          assert.equal(scCheckJson.ok, true);
          assert.equal(scCheckJson.status.ransomwareCanary.status, 'tampered');

          // POST /api/security/spend-canary/acknowledge 400 validation + 200 clean recovery
          const scAckBad = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/spend-canary/acknowledge',
            headers: authHeaders,
            body: JSON.stringify({ clearSpendAlert: 'not-a-boolean' }),
          });
          assert.equal(scAckBad.status, 400);

          const scAckOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/spend-canary/acknowledge',
            headers: authHeaders,
            body: JSON.stringify({ clearSpendAlert: true, reinitializeCanary: true }),
          });
          assert.equal(scAckOk.status, 200);
          const scAckJson = JSON.parse(scAckOk.body) as {
            ok: boolean;
            message: string;
            status: WalletSpendCanaryState;
          };
          assert.equal(scAckJson.ok, true);
          assert.equal(scAckJson.status.ransomwareCanary.status, 'intact');

          // Rate-limit 429 verification on Tier 3 OS-probe routes
          let sawTier3RateLimit429 = false;
          for (let i = 0; i < 12; i += 1) {
            const burst = await rawHttpRequest({
              port,
              method: 'POST',
              path: '/api/security/spend-canary/check',
              headers: authHeaders,
              body: '{}',
            });
            if (burst.status === 429) {
              sawTier3RateLimit429 = true;
              assert.ok(burst.headers['retry-after'], 'Tier 3 probe HTTP 429 must include Retry-After header');
              break;
            }
          }
          assert.equal(
            sawTier3RateLimit429,
            true,
            'Tier 3 OS-probe routes must enforce 429 rate-limiting on burst >10 req/60s'
          );

          await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/desktop/graceful-shutdown',
            headers: authHeaders,
            body: JSON.stringify({ mode: 'hud_only' }),
          });
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
        } finally {
          if (serverProc.exitCode === null && !serverProc.killed) {
            serverProc.kill('SIGTERM');
          }
          await mockSocks.close();
        }

        // 12b. Programmatic scan of ALL src/components/*.tsx (+ src/App.tsx) data-help="..." attributes against hoverHelpData.ts
        const componentsDir = path.join(repoRoot, 'src', 'components');
        const tsxFiles = fs
          .readdirSync(componentsDir)
          .filter((name) => name.endsWith('.tsx'))
          .map((name) => path.join(componentsDir, name));
        tsxFiles.push(path.join(repoRoot, 'src', 'App.tsx'));

        const catalogKeys = new Set(Object.keys(HOVER_HELP_CATALOG));
        const usedHelpKeys = new Set<string>();
        const missingHelpKeys: string[] = [];

        for (const filePath of tsxFiles) {
          const src = fs.readFileSync(filePath, 'utf8');
          const matches = src.matchAll(/data-help="([^"]+)"/g);
          for (const m of matches) {
            const key = m[1];
            usedHelpKeys.add(key);
            if (!catalogKeys.has(key)) {
              missingHelpKeys.push(`${path.basename(filePath)}:${key}`);
            }
          }
        }
        assert.deepEqual(
          missingHelpKeys,
          [],
          `Found data-help attributes missing from src/lib/hoverHelpData.ts: ${missingHelpKeys.join(', ')}`
        );
        assert.ok(usedHelpKeys.size >= 40, `Expected substantial data-help coverage across UI (found ${usedHelpKeys.size})`);

        const requiredTier3HelpKeys = [
          'pc_thermal_guard',
          'pc_thermal_auto_eco',
          'vpn_wireguard_telemetry',
          'vpn_tailscale_exit_node',
          'vpn_socks5_proxy',
          'vpn_socks5_fail_closed',
          'security_wallet_spend_guard',
          'security_spend_auto_lock',
          'security_ransomware_canary',
          'security_canary_auto_lock',
        ] as const;

        for (const tier3Key of requiredTier3HelpKeys) {
          assert.equal(
            catalogKeys.has(tier3Key),
            true,
            `Required Tier 3 tooltip key missing from hoverHelpData.ts: ${tier3Key}`
          );
          const entry = HOVER_HELP_CATALOG[tier3Key];
          assert.ok(entry.title.trim().length > 0 && entry.whatItIs.trim().length > 0 && entry.whyItMatters.trim().length > 0);
          assert.equal(
            usedHelpKeys.has(tier3Key),
            true,
            `Required Tier 3 tooltip key not referenced via data-help="..." in UI: ${tier3Key}`
          );
        }

        // 12c. Assert src/components/UserGuide.tsx documents all 3 Tier 3 protections
        const userGuideSrc = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'UserGuide.tsx'), 'utf8');
        assert.ok(
          userGuideSrc.includes('Thermal & CPU Throttling Guard') &&
            userGuideSrc.includes('MSAcpi_ThermalZoneTemperature'),
          'UserGuide.tsx must document Thermal & CPU Throttling Guard and Windows ACPI elevation caveat'
        );
        assert.ok(
          userGuideSrc.includes('SOCKS5h') &&
            userGuideSrc.includes('WireGuard') &&
            userGuideSrc.includes('Tailscale') &&
            userGuideSrc.includes('wg.exe'),
          'UserGuide.tsx must document Tor/SOCKS5h proxy routing and WireGuard/Tailscale telemetry'
        );
        assert.ok(
          userGuideSrc.includes('Wallet Spend') &&
            userGuideSrc.includes('Ransomware Canary') &&
            userGuideSrc.includes('.ml-poolops-canary.json') &&
            userGuideSrc.includes('wallet_lock_private_keys'),
          'UserGuide.tsx must document Wallet Spend Guard and Ransomware Canary Guard'
        );

        // 12d. Regression (Bug #5): CompanionInterop.publishOperationalEvent() sanitizes paths/tokens
        //      and updates prevOperationalFlags so diffOrchestratorState() never emits duplicate Tier 3 SSE frames
        const origSseUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
        const sseRegDir = path.join(tempRoot, 'tier3-companion-sse-regression');
        process.env.ML_POOLOPS_USER_DATA_DIR = sseRegDir;
        const sseEngine = new OrchestratorEngine();
        const companionSvc = new PoolOpsCompanionService(sseEngine, 3000);
        try {
          const svcInternals = companionSvc as unknown as {
            eventRing: PoolOpsSseEventV1[];
            diffOrchestratorState: () => void;
          };
          const syntheticState = structuredClone(sseEngine.getState());
          syntheticState.mode = 'mainnet';
          (sseEngine as unknown as { getState: () => typeof syntheticState }).getState = () => syntheticState;
          // Seed Mainnet baseline inside CompanionInterop so diffOrchestratorState() runs active Mainnet diffing
          svcInternals.diffOrchestratorState();
          const canarySecretPath = 'C:\\Users\\Alice\\AppData\\Local\\ML-PoolOps\\user-data\\.ml-poolops-canary.json';
          const leakedToken = 'mlpo_live_deadbeef1234567890abcdef';

          const baseOperationalFields = {
            pool_id: '',
            wallet_address: '',
            delegation_id: '',
            tx_hash: '',
            direction: '',
            amount_ml: 0,
            previous_value: null as number | null,
            new_value: null as number | null,
          };

          companionSvc.publishOperationalEvent({
            ...baseOperationalFields,
            event_type: 'ransomware_canary_tripped',
            severity: 'CRITICAL',
            title: `Canary Error ${canarySecretPath}`,
            message: `Failed reading ${canarySecretPath} with token ${leakedToken}`,
          });

          const canaryEv = svcInternals.eventRing[svcInternals.eventRing.length - 1];
          assert.ok(canaryEv && canaryEv.event_type === 'ransomware_canary_tripped');
          assert.equal(canaryEv.message.includes('C:\\Users\\Alice'), false, 'publishOperationalEvent must redact Windows paths');
          assert.equal(canaryEv.message.includes(leakedToken), false, 'publishOperationalEvent must redact mlpo_live_ tokens');
          assert.equal(canaryEv.title.includes('C:\\Users\\Alice'), false, 'publishOperationalEvent must redact Windows paths in title');
          assert.ok(canaryEv.message.includes('[redacted-path]') && canaryEv.message.includes('[redacted-token]'));

          // Also publish unexpected_wallet_spend & thermal_throttling (HIGH), then align state and run diffOrchestratorState()
          companionSvc.publishOperationalEvent({
            ...baseOperationalFields,
            event_type: 'unexpected_wallet_spend',
            severity: 'CRITICAL',
            title: 'Unexpected Wallet Spend',
            message: 'Drop detected.',
          });
          companionSvc.publishOperationalEvent({
            ...baseOperationalFields,
            event_type: 'thermal_throttling',
            severity: 'HIGH',
            title: 'Thermal Warning',
            message: 'Peak 83°C.',
          });

          if (syntheticState.walletSpendCanary) {
            syntheticState.walletSpendCanary.ransomwareCanary.status = 'tampered';
            syntheticState.walletSpendCanary.spendGuard.status = 'alert_unexpected_spend';
            syntheticState.walletSpendCanary.spendGuard.lastUnexpectedDropMlt = 250;
          }
          if (syntheticState.thermalGuard) {
            syntheticState.thermalGuard.config.enabled = true;
            syntheticState.thermalGuard.status = 'warn';
            syntheticState.thermalGuard.maxTempC = 83;
          }

          const countBeforeDiff = svcInternals.eventRing.length;
          svcInternals.diffOrchestratorState();
          assert.equal(
            svcInternals.eventRing.length,
            countBeforeDiff,
            'diffOrchestratorState() must NOT emit duplicate Tier 3 SSE frames after publishOperationalEvent()'
          );

          // Escalating thermal_throttling warn -> critical MUST still emit one CRITICAL escalation frame
          if (syntheticState.thermalGuard) {
            syntheticState.thermalGuard.status = 'critical';
            syntheticState.thermalGuard.maxTempC = 92;
          }
          svcInternals.diffOrchestratorState();
          assert.equal(svcInternals.eventRing.length, countBeforeDiff + 1);
          const escalatedEv = svcInternals.eventRing[svcInternals.eventRing.length - 1];
          assert.equal(escalatedEv.event_type, 'thermal_throttling');
          assert.equal(escalatedEv.severity, 'CRITICAL');
        } finally {
          companionSvc.dispose();
          sseEngine.dispose();
          if (origSseUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = origSseUserData;
        }

        return `Verified all 10 Tier 3 HTTP routes (200/400 validation, live SOCKS5h probe, canary tamper/acknowledge, 429 burst rate-limiting), 100% data-help tooltip coverage (${usedHelpKeys.size} keys incl. all 10 Tier 3 keys), UserGuide.tsx Tier 3 documentation, and Bug #5 Companion SSE sanitization + dedup.`;
      }
    );

    // =========================================================================
    // SUITE 13: Tier 2 #11 SSD/NVMe SMART Health, Chain Growth Forecast & Bloated Logs
    // =========================================================================
    await runSuite(
      'Suite 13 — Tier 2 #11 SSD/NVMe SMART Health, Chain Growth Forecast & Bloated Logs',
      async () => {
        // 13a. parseWindowsSmartProbeJson: healthy NVMe array, single drive, AccessDenied -> requiresElevation, empty/unsupported VM
        const parsedArray = parseWindowsSmartProbeJson(
          JSON.stringify([
            {
              FriendlyName: 'Samsung SSD 990 PRO 2TB',
              MediaType: 4,
              HealthStatus: 0,
              Wear: 12,
              Temperature: 38,
              ReadErrorsUncorrected: 0,
              WriteErrorsUncorrected: 0,
              PowerOnHours: 1420,
            },
            {
              FriendlyName: 'WD Black SN850X 1TB',
              MediaType: 'SSD',
              HealthStatus: 'Healthy',
              Wear: 24.5,
              Temperature: 41,
              ReadErrorsUncorrected: 0,
              WriteErrorsUncorrected: 0,
              PowerOnHours: 2300,
            },
          ])
        );
        assert.equal(parsedArray.requiresElevation, false);
        assert.equal(parsedArray.probeError, null);
        assert.equal(parsedArray.drives.length, 2);
        assert.equal(parsedArray.drives[0].friendlyName, 'Samsung SSD 990 PRO 2TB');
        assert.equal(parsedArray.drives[0].mediaType, 'SSD');
        assert.equal(parsedArray.drives[0].healthStatus, 'Healthy');
        assert.equal(parsedArray.drives[0].wearPct, 12);
        assert.equal(parsedArray.drives[0].temperatureC, 38);
        assert.equal(parsedArray.drives[0].readErrorsUncorrected, 0);
        assert.equal(parsedArray.drives[0].writeErrorsUncorrected, 0);
        assert.equal(parsedArray.drives[0].powerOnHours, 1420);
        assert.equal(parsedArray.drives[1].wearPct, 24.5);

        const parsedSingle = parseWindowsSmartProbeJson(
          JSON.stringify({
            FriendlyName: 'Crucial T500 NVMe',
            MediaType: 4,
            HealthStatus: 0,
            Wear: 7,
            Temperature: 35,
            ReadErrorsUncorrected: 0,
            WriteErrorsUncorrected: 0,
            PowerOnHours: 510,
          })
        );
        assert.equal(parsedSingle.requiresElevation, false);
        assert.equal(parsedSingle.probeError, null);
        assert.equal(parsedSingle.drives.length, 1);
        assert.equal(parsedSingle.drives[0].friendlyName, 'Crucial T500 NVMe');
        assert.equal(parsedSingle.drives[0].wearPct, 7);

        const parsedAccessDenied = parseWindowsSmartProbeJson(
          JSON.stringify({
            drives: [],
            requiresElevation: false,
            reliabilityError: 'AccessDenied (0x80070005): Access to a CIM resource was not available',
          })
        );
        assert.equal(parsedAccessDenied.drives.length, 0);
        assert.equal(parsedAccessDenied.requiresElevation, true);
        assert.ok(parsedAccessDenied.probeError && /administrator/i.test(parsedAccessDenied.probeError));

        const parsedUnsupportedVm = parseWindowsSmartProbeJson(
          JSON.stringify({
            drives: [],
            requiresElevation: false,
            reliabilityError: 'Not supported on virtual storage controller',
          })
        );
        assert.equal(parsedUnsupportedVm.drives.length, 0);
        assert.equal(parsedUnsupportedVm.requiresElevation, false);
        assert.equal(parsedUnsupportedVm.probeError, null);

        const parsedEmptyArr = parseWindowsSmartProbeJson('[]');
        assert.equal(parsedEmptyArr.drives.length, 0);
        assert.equal(parsedEmptyArr.requiresElevation, false);
        assert.equal(parsedEmptyArr.probeError, null);

        const parsedBlank = parseWindowsSmartProbeJson('');
        assert.equal(parsedBlank.drives.length, 0);
        assert.ok(parsedBlank.probeError !== null);

        // 13b. computeChainGrowthForecast: OLS linear slope, threshold projections, 0 at/below floor, null on <2 or flat
        const linearSamples: ChainGrowthSample[] = [
          { dateIso: '2026-10-01', chainDirGb: 10.0, freeDiskGb: 50 },
          { dateIso: '2026-10-02', chainDirGb: 11.5, freeDiskGb: 48.5 },
          { dateIso: '2026-10-03', chainDirGb: 13.0, freeDiskGb: 47.0 },
          { dateIso: '2026-10-04', chainDirGb: 14.5, freeDiskGb: 45.0 },
        ];
        const linearForecast = computeChainGrowthForecast(linearSamples, 45.0);
        assert.equal(linearForecast.dailyGrowthGbPerDay, 1.5);
        assert.equal(linearForecast.daysUntil15GbWarning, 20);
        assert.equal(linearForecast.daysUntil5GbBrake, 26);

        // Already below 15 GB warning (but above 5 GB brake) -> 0 days to warning, positive days to brake
        const belowWarningForecast = computeChainGrowthForecast(linearSamples, 12.5);
        assert.equal(belowWarningForecast.daysUntil15GbWarning, 0);
        assert.equal(belowWarningForecast.daysUntil5GbBrake, 5);

        // Already at or below 5 GB brake -> 0 for both
        const belowBrakeForecast = computeChainGrowthForecast(linearSamples, 4.2);
        assert.equal(belowBrakeForecast.daysUntil15GbWarning, 0);
        assert.equal(belowBrakeForecast.daysUntil5GbBrake, 0);

        // < 2 distinct samples -> null slope & null projections (when free disk > 15 GB)
        const singleDayForecast = computeChainGrowthForecast(
          [
            { dateIso: '2026-10-01', chainDirGb: 10, freeDiskGb: 80 },
            { dateIso: '2026-10-01', chainDirGb: 12, freeDiskGb: 78 },
          ],
          80
        );
        assert.equal(singleDayForecast.dailyGrowthGbPerDay, null);
        assert.equal(singleDayForecast.daysUntil15GbWarning, null);
        assert.equal(singleDayForecast.daysUntil5GbBrake, null);

        const emptyForecast = computeChainGrowthForecast([], 80);
        assert.equal(emptyForecast.dailyGrowthGbPerDay, null);
        assert.equal(emptyForecast.daysUntil15GbWarning, null);
        assert.equal(emptyForecast.daysUntil5GbBrake, null);

        // Flat / shrinking chain dir -> null slope & null projections
        const flatForecast = computeChainGrowthForecast(
          [
            { dateIso: '2026-10-01', chainDirGb: 12.0, freeDiskGb: 80 },
            { dateIso: '2026-10-02', chainDirGb: 12.0, freeDiskGb: 80 },
            { dateIso: '2026-10-03', chainDirGb: 11.8, freeDiskGb: 80.2 },
          ],
          80.2
        );
        assert.equal(flatForecast.dailyGrowthGbPerDay, null);
        assert.equal(flatForecast.daysUntil15GbWarning, null);
        assert.equal(flatForecast.daysUntil5GbBrake, null);

        // 13c. scanBloatedLogFiles in isolated temp dir (flags > thresholdMb .log, ignores small/non-log/too-deep, sanitizes basename & locationLabel)
        const bloatedDir = path.join(tempRoot, 'tier2-bloated-logs');
        const nestedLogDir = path.join(bloatedDir, 'sub1');
        const tooDeepDir = path.join(bloatedDir, 'd1', 'd2', 'd3');
        fs.mkdirSync(nestedLogDir, { recursive: true });
        fs.mkdirSync(tooDeepDir, { recursive: true });

        const bigPayload = Buffer.alloc(128 * 1024, 0x41); // 0.125 MB (> 0.05 MB threshold)
        const smallPayload = Buffer.alloc(4 * 1024, 0x42); // ~0.004 MB (< 0.05 MB threshold)
        fs.writeFileSync(path.join(bloatedDir, 'node-daemon.log'), bigPayload);
        fs.writeFileSync(path.join(nestedLogDir, 'wallet-rpc.log'), Buffer.alloc(96 * 1024, 0x43));
        fs.writeFileSync(path.join(bloatedDir, 'small.log'), smallPayload);
        fs.writeFileSync(path.join(bloatedDir, 'not-a-log.txt'), bigPayload);
        fs.writeFileSync(path.join(tooDeepDir, 'too-deep.log'), bigPayload);

        const scannedLogs = await scanBloatedLogFiles(
          [
            {
              dirPath: bloatedDir,
              locationLabel: 'C:\\Users\\Alice\\AppData\\Local\\ML-PoolOps Chain Logs',
            },
          ],
          0.05
        );
        assert.equal(scannedLogs.length, 2, 'Must flag only >thresholdMb .log files within bounded depth <= 2');
        assert.equal(scannedLogs[0].fileName, 'node-daemon.log');
        assert.equal(scannedLogs[1].fileName, 'wallet-rpc.log');
        for (const item of scannedLogs) {
          assert.equal(item.fileName.includes('\\'), false, 'Bloated log fileName must be sanitized basename only');
          assert.equal(item.fileName.includes('/'), false, 'Bloated log fileName must not include path separators');
          assert.equal(
            item.locationLabel.includes('C:\\Users\\Alice'),
            false,
            'Bloated log locationLabel must strip raw OS paths'
          );
          assert.ok(item.sizeMb > 0.05);
        }

        // 13d. evaluateSsdSmartStatus: anti-false-green, warn, critical, strict healthy
        const cleanDrive = {
          friendlyName: 'Samsung 990 PRO',
          mediaType: 'SSD',
          healthStatus: 'Healthy',
          wearPct: 18,
          temperatureC: 39,
          readErrorsUncorrected: 0,
          writeErrorsUncorrected: 0,
          powerOnHours: 900,
        };

        // Anti-false-green: drives.length === 0 -> unsupported / unverified (NEVER healthy)
        const noDrivesUnsupported = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [],
          requiresElevation: false,
          probeError: null,
        });
        assert.equal(noDrivesUnsupported.status, 'unsupported');
        assert.equal(noDrivesUnsupported.supported, false);

        const noDrivesElev = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [],
          requiresElevation: true,
          probeError: 'Administrator privileges required.',
        });
        assert.equal(noDrivesElev.status, 'unverified');
        assert.equal(noDrivesElev.requiresElevation, true);

        // Anti-false-green: probeError !== null even with clean drive -> unverified (NEVER healthy)
        const withProbeErr = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [cleanDrive],
          probeError: 'Partial storage reliability query error',
        });
        assert.equal(withProbeErr.status, 'unverified');

        // Anti-false-green: drive with all-null SMART counters -> unsupported (NEVER healthy)
        const nullCountersDrive = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [
            {
              friendlyName: 'Virtual Disk',
              mediaType: 'Unspecified',
              healthStatus: 'Healthy',
              wearPct: null,
              temperatureC: null,
              readErrorsUncorrected: null,
              writeErrorsUncorrected: null,
              powerOnHours: null,
            },
          ],
        });
        assert.equal(nullCountersDrive.status, 'unsupported');
        assert.equal(nullCountersDrive.supported, false);

        // 'warn' triggers: wear >= wearWarnPct, daysUntil5GbBrake <= forecastWarnDays, bloatedLogs > 0
        const warnWear = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [{ ...cleanDrive, wearPct: 86 }],
        });
        assert.equal(warnWear.status, 'warn');
        assert.equal(warnWear.maxWearPct, 86);

        const warnForecast = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [cleanDrive],
          daysUntil5GbBrake: 20,
          daysUntil15GbWarning: 10,
          dailyGrowthGbPerDay: 1.0,
        });
        assert.equal(warnForecast.status, 'warn');

        const warnBloat = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [cleanDrive],
          bloatedLogs: [{ fileName: 'node-daemon.log', sizeMb: 420, locationLabel: 'Chain Data' }],
        });
        assert.equal(warnBloat.status, 'warn');

        // 'critical' triggers: uncorrected errors > 0, abnormal healthStatus, wearPct >= 95, daysUntil5GbBrake <= 7
        const critErrors = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [{ ...cleanDrive, readErrorsUncorrected: 2, writeErrorsUncorrected: 1 }],
        });
        assert.equal(critErrors.status, 'critical');
        assert.equal(critErrors.totalUncorrectedErrors, 3);

        const critAbnormalHealth = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [{ ...cleanDrive, healthStatus: 'Unhealthy' }],
        });
        assert.equal(critAbnormalHealth.status, 'critical');

        const critWear = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [{ ...cleanDrive, wearPct: 95 }],
        });
        assert.equal(critWear.status, 'critical');

        const critForecast = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [cleanDrive],
          daysUntil5GbBrake: 7,
          dailyGrowthGbPerDay: 2.0,
        });
        assert.equal(critForecast.status, 'critical');

        // 'healthy' strictly when enabled, supported, probeError === null, and zero alerts
        const strictHealthy = evaluateSsdSmartStatus({
          config: DEFAULT_SSD_SMART_GUARD_CONFIG,
          drives: [cleanDrive],
          daysUntil5GbBrake: 120,
          daysUntil15GbWarning: 90,
          dailyGrowthGbPerDay: 0.5,
          bloatedLogs: [],
          probeError: null,
        });
        assert.equal(strictHealthy.status, 'healthy');
        assert.equal(strictHealthy.supported, true);
        assert.equal(strictHealthy.maxWearPct, 18);
        assert.equal(strictHealthy.totalUncorrectedErrors, 0);

        // 13e. PcResourceGuard setUserDataDir repo-dir refusal, 30-day chain-growth-history.json cap, & config validation
        const smartLogs: string[] = [];
        const smartGuard = new PcResourceGuard(
          (_cat, summary) => {
            smartLogs.push(summary);
          },
          () => ({ activePoolCount: 1, isHeavySyncing: false }),
          () => {}
        );
        try {
          // Repo-dir refusal: must NOT accept path inside repoRoot and must NOT write chain-growth-history.json inside repo
          const repoInsideCandidate = path.join(repoRoot, 'tier2-refused-smart-dir');
          smartGuard.setUserDataDir(repoInsideCandidate);
          assert.ok(
            smartLogs.some((s) => /Refused Chain Growth History Persistence Inside App Directory/i.test(s)),
            'setUserDataDir must log refusal when given a directory inside repoRoot'
          );
          assert.equal(fs.existsSync(path.join(repoInsideCandidate, 'chain-growth-history.json')), false);

          // 30-day cap + same-day dedup on chain-growth-history.json in isolated temp dir
          const smartHistoryDir = path.join(tempRoot, 'tier2-smart-history-dir');
          const fakeChainDir = path.join(tempRoot, 'tier2-fake-chain-dir');
          fs.mkdirSync(smartHistoryDir, { recursive: true });
          fs.mkdirSync(fakeChainDir, { recursive: true });
          fs.writeFileSync(path.join(fakeChainDir, 'chain.dat'), Buffer.alloc(64 * 1024, 0x55));

          const seededSamples: ChainGrowthSample[] = [];
          const baseUtcMs = Date.UTC(2026, 9, 1); // 2026-10-01
          for (let d = 0; d < 35; d += 1) {
            const iso = new Date(baseUtcMs + d * 86_400_000).toISOString().slice(0, 10);
            seededSamples.push({
              dateIso: iso,
              chainDirGb: Number((5 + d * 0.2).toFixed(4)),
              freeDiskGb: Number((100 - d * 0.2).toFixed(1)),
            });
          }
          // Include a duplicate same-day entry to verify dedup
          seededSamples.push({
            dateIso: seededSamples[seededSamples.length - 1].dateIso,
            chainDirGb: 12.25,
            freeDiskGb: 92.8,
          });
          const historyFilePath = path.join(smartHistoryDir, 'chain-growth-history.json');
          fs.writeFileSync(
            historyFilePath,
            JSON.stringify({ schemaVersion: 1, updatedAt: '2026-11-04T00:00:00.000Z', samples: seededSamples }, null, 2),
            'utf8'
          );

          smartGuard.setUserDataDir(smartHistoryDir);
          const loadedStatus = smartGuard.getSsdSmartForecastStatus();
          assert.equal(
            loadedStatus.growthSamples.length,
            30,
            'setUserDataDir must cap chain-growth-history.json to 30 distinct calendar days'
          );
          assert.equal(loadedStatus.growthSamples[0].dateIso, '2026-10-06');
          assert.equal(loadedStatus.growthSamples[29].dateIso, '2026-11-04');
          assert.equal(loadedStatus.growthSamples[29].chainDirGb, 12.25);

          // Appending day 36 via checkSsdSmartForecast persists capped 30-day history atomically
          await smartGuard.checkSsdSmartForecast({
            chainDataDir: fakeChainDir,
            nowIso: '2026-11-05T12:00:00.000Z',
          });
          const persistedHistory = JSON.parse(fs.readFileSync(historyFilePath, 'utf8')) as {
            samples: ChainGrowthSample[];
          };
          assert.equal(persistedHistory.samples.length, 30);
          assert.equal(persistedHistory.samples[0].dateIso, '2026-10-07');
          assert.equal(persistedHistory.samples[29].dateIso, '2026-11-05');

          // Config validation bounds: wearWarnPct 50..99, forecastWarnDays int 7..365, logBloatThresholdMb 50..10240
          assert.throws(() => smartGuard.updateSsdSmartGuardConfig({ wearWarnPct: 49 }), /wearWarnPct/i);
          assert.throws(() => smartGuard.updateSsdSmartGuardConfig({ wearWarnPct: 100 }), /wearWarnPct/i);
          assert.throws(() => smartGuard.updateSsdSmartGuardConfig({ forecastWarnDays: 6 }), /forecastWarnDays/i);
          assert.throws(() => smartGuard.updateSsdSmartGuardConfig({ forecastWarnDays: 366 }), /forecastWarnDays/i);
          assert.throws(() => smartGuard.updateSsdSmartGuardConfig({ forecastWarnDays: 14.5 }), /forecastWarnDays/i);
          assert.throws(() => smartGuard.updateSsdSmartGuardConfig({ logBloatThresholdMb: 49 }), /logBloatThresholdMb/i);
          assert.throws(
            () => smartGuard.updateSsdSmartGuardConfig({ logBloatThresholdMb: 10_241 }),
            /logBloatThresholdMb/i
          );

          smartGuard.updateSsdSmartGuardConfig({
            enabled: true,
            wearWarnPct: 50,
            forecastWarnDays: 7,
            logBloatThresholdMb: 50,
          });
          assert.deepEqual(smartGuard.exportSsdSmartGuardConfig(), {
            enabled: true,
            wearWarnPct: 50,
            forecastWarnDays: 7,
            logBloatThresholdMb: 50,
          });

          smartGuard.updateSsdSmartGuardConfig({
            wearWarnPct: 99,
            forecastWarnDays: 365,
            logBloatThresholdMb: 10_240,
          });
          assert.deepEqual(smartGuard.exportSsdSmartGuardConfig(), {
            enabled: true,
            wearWarnPct: 99,
            forecastWarnDays: 365,
            logBloatThresholdMb: 10_240,
          });

          // Regression (Bug #3): disabling -> re-enabling SSD SMART Guard must reset to 'unverified' awaiting probe (never false 'unsupported')
          const disabledSmart = smartGuard.updateSsdSmartGuardConfig({ enabled: false });
          assert.equal(disabledSmart.status, 'unverified');
          assert.ok(
            disabledSmart.lastCheckedAt !== null,
            'Precondition: disabling after a probe retains prior lastCheckedAt so re-enable exercises Bug #3 path'
          );
          const reEnabledSmart = smartGuard.updateSsdSmartGuardConfig({ enabled: true });
          assert.equal(
            reEnabledSmart.status,
            'unverified',
            'Re-enabling SSD SMART Guard must transition to unverified awaiting probe instead of false unsupported'
          );
          assert.equal(reEnabledSmart.lastCheckedAt, null);
          const preProbeThresholdEdit = smartGuard.updateSsdSmartGuardConfig({ wearWarnPct: 84 });
          assert.equal(
            preProbeThresholdEdit.status,
            'unverified',
            'Pre-probe threshold edit after re-enable must remain unverified'
          );
          await smartGuard.checkSsdSmartForecast({
            chainDataDir: fakeChainDir,
            nowIso: '2026-11-05T13:00:00.000Z',
          });
          smartGuard.hydrateSsdSmartGuardConfig({ enabled: false });
          assert.ok(
            smartGuard.getSsdSmartForecastStatus().lastCheckedAt !== null,
            'Precondition: hydrate disable after a probe retains prior lastCheckedAt'
          );
          smartGuard.hydrateSsdSmartGuardConfig({ enabled: true });
          assert.equal(smartGuard.getSsdSmartForecastStatus().status, 'unverified');
          assert.equal(smartGuard.getSsdSmartForecastStatus().lastCheckedAt, null);
        } finally {
          smartGuard.dispose();
        }

        return 'Verified parseWindowsSmartProbeJson (array/single/AccessDenied/VM), computeChainGrowthForecast (OLS slope/0-floor/<2/flat), scanBloatedLogFiles (depth/filter/sanitization), evaluateSsdSmartStatus (anti-false-green/warn/critical/healthy), and PcResourceGuard repo-dir refusal + 30-day history cap + bounds validation + Bug #3 disable/re-enable unverified reset.';
      }
    );

    // =========================================================================
    // SUITE 14: Tier 2 #12 Continuous Runtime Binary Integrity & Pre-Op Fail-Closed Gate
    // =========================================================================
    await runSuite(
      'Suite 14 — Tier 2 #12 Continuous Runtime Binary Integrity & Pre-Op Fail-Closed Gate',
      async () => {
        // 14a. Pure helpers: parseRunningDaemonPathsJson, validateBinaryIntegrityConfigPartial, evaluateBinaryIntegrityEntry
        assert.deepEqual(parseRunningDaemonPathsJson(''), { node_daemon: null, wallet_rpc_daemon: null });
        const parsedSingleProc = parseRunningDaemonPathsJson(
          JSON.stringify({ ProcessName: 'node-daemon', Path: 'C:\\Temp\\bin\\node-daemon.exe' })
        );
        assert.equal(parsedSingleProc.node_daemon, 'C:\\Temp\\bin\\node-daemon.exe');
        assert.equal(parsedSingleProc.wallet_rpc_daemon, null);

        const parsedDualProcs = parseRunningDaemonPathsJson(
          '\uFEFF' +
            JSON.stringify([
              { ProcessName: 'node-daemon', Path: 'C:\\Temp\\bin\\node-daemon.exe' },
              { ProcessName: 'wallet-rpc-daemon', Path: 'C:\\Temp\\bin\\wallet-rpc-daemon.exe' },
            ])
        );
        assert.equal(parsedDualProcs.node_daemon, 'C:\\Temp\\bin\\node-daemon.exe');
        assert.equal(parsedDualProcs.wallet_rpc_daemon, 'C:\\Temp\\bin\\wallet-rpc-daemon.exe');

        assert.equal(validateBinaryIntegrityConfigPartial({ enabled: 'yes' }).ok, false);
        assert.equal(validateBinaryIntegrityConfigPartial({ enforcePreOpGate: 1 }).ok, false);
        assert.equal(validateBinaryIntegrityConfigPartial({ enabled: true, enforcePreOpGate: false }).ok, true);

        const pureConfinementErr = evaluateBinaryIntegrityEntry({
          kind: 'node_daemon',
          fileName: 'node-daemon.exe',
          expectedSha256: null,
          observedSha256: null,
          diskPath: null,
          confinementViolation: true,
        });
        assert.equal(pureConfinementErr.status, 'mismatch');

        // 14b. BinaryIntegrityGuard lifecycle in isolated os.tmpdir()
        const biRoot = path.join(tempRoot, 'tier2-binary-integrity');
        const biUserData = path.join(biRoot, 'user-data');
        const biManagedRoot = path.join(biRoot, 'managed');
        const biBinRoot = path.join(biManagedRoot, 'bin');
        const biRogueDir = path.join(biRoot, 'rogue-outside-bin');
        fs.mkdirSync(biUserData, { recursive: true });
        fs.mkdirSync(biBinRoot, { recursive: true });
        fs.mkdirSync(biRogueDir, { recursive: true });

        const mockRunning: Record<string, string | null> = {
          node_daemon: null,
          wallet_rpc_daemon: null,
        };
        const mismatchAlerts: BinaryIntegrityStatus[] = [];

        const biGuard = new BinaryIntegrityGuard({
          userDataDir: biUserData,
          managedRoot: biManagedRoot,
          binRoot: biBinRoot,
          onMismatchAlert: (st) => {
            mismatchAlerts.push(st);
          },
          resolveRunningProcessesImpl: async () => ({ ...mockRunning }),
        });

        // (1) Starts 'unbaselined' / 'not_installed' (never false green!), and assertPreOpIntegrity allows when unbaselined
        const initialStatus = biGuard.getStatus();
        assert.equal(initialStatus.status, 'unbaselined');
        assert.deepEqual(initialStatus.config, DEFAULT_BINARY_INTEGRITY_CONFIG);

        const emptyVerify = await biGuard.verifyAllBinaries();
        assert.equal(emptyVerify.status, 'not_installed');
        const preOpNotInstalled = await biGuard.assertPreOpIntegrity('unlockDaemonHotWallet');
        assert.equal(preOpNotInstalled.allowed, true);

        // (2) Create mock confined node-daemon.exe, wallet-rpc-daemon.exe, ml-poolops-watchdog.ps1
        const nodeExePath = path.join(biBinRoot, 'node-daemon.exe');
        const walletExePath = path.join(biBinRoot, 'wallet-rpc-daemon.exe');
        const watchdogPs1Path = path.join(biManagedRoot, WATCHDOG_SCRIPT_FILE_NAME);
        const origNodeBytes = Buffer.from('MOCK-MINTLAYER-NODE-DAEMON-V1.5.0-ORIGINAL-BYTES');
        const origWalletBytes = Buffer.from('MOCK-MINTLAYER-WALLET-RPC-V1.5.0-ORIGINAL-BYTES');
        const origWatchdogBytes = Buffer.from('# Mock ML-PoolOps Watchdog v1.5.0\nWrite-Output "OK"\n');
        fs.writeFileSync(nodeExePath, origNodeBytes);
        fs.writeFileSync(walletExePath, origWalletBytes);
        fs.writeFileSync(watchdogPs1Path, origWatchdogBytes);

        assert.equal(
          verifyConfinedWatchdogScriptPath(watchdogPs1Path, biManagedRoot) !== null,
          true,
          'Confined watchdog script must pass verifyConfinedWatchdogScriptPath'
        );

        // Installed but not yet baselined -> 'unbaselined' and pre-op still allows (never bricks fresh installs)
        const unbaselinedVerify = await biGuard.verifyAllBinaries();
        assert.equal(unbaselinedVerify.status, 'unbaselined');
        const preOpUnbaselined = await biGuard.assertPreOpIntegrity('unlockDaemonHotWallet');
        assert.equal(preOpUnbaselined.allowed, true);
        assert.ok(preOpUnbaselined.reason && /no binary integrity baseline/i.test(preOpUnbaselined.reason));

        // Run baselineCurrentBinaries() -> DPAPI-sealed manifest on win32 + status === 'verified'
        const baselined = await biGuard.baselineCurrentBinaries({ version: 'v1.5.0' });
        assert.equal(baselined.status, 'verified');
        assert.equal(baselined.mismatchedFiles.length, 0);
        assert.ok(baselined.baselineRecordedAt);
        assert.equal(baselined.entries.length, 3);
        assert.equal(
          baselined.entries.every((e) => e.status === 'verified'),
          true
        );
        const manifestPath = path.join(biUserData, BINARY_MANIFEST_FILE_NAME);
        assert.equal(fs.existsSync(manifestPath), true);
        const manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
          dpapiSealed?: boolean;
          dpapiPayloadBase64?: string | null;
        };
        if (process.platform === 'win32') {
          assert.equal(baselined.manifestSealedWithDpapi, true);
          assert.equal(manifestJson.dpapiSealed, true);
          assert.ok(typeof manifestJson.dpapiPayloadBase64 === 'string' && manifestJson.dpapiPayloadBase64.length > 0);
        }

        // Running legitimate confined process matches cleanly
        mockRunning.node_daemon = nodeExePath;
        const legitRunningVerify = await biGuard.verifyAllBinaries();
        assert.equal(legitRunningVerify.status, 'verified');
        const legitNodeEntry = legitRunningVerify.entries.find((e) => e.kind === 'node_daemon');
        assert.equal(legitNodeEntry?.runningProcessMatches, true);
        mockRunning.node_daemon = null;

        // (3) Tamper with node-daemon.exe bytes -> 'mismatch', fires onMismatchAlert (deduped), pre-op FAIL CLOSED setting lastBlockedOperation
        fs.writeFileSync(nodeExePath, Buffer.from('TROJANIZED-NODE-DAEMON-BYTES-TAMPERED'));
        const tamperedVerify1 = await biGuard.verifyAllBinaries();
        assert.equal(tamperedVerify1.status, 'mismatch');
        assert.ok(tamperedVerify1.mismatchedFiles.includes('node-daemon.exe'));
        assert.equal(mismatchAlerts.length, 1, 'onMismatchAlert must fire on transition to mismatch');

        // Repeated verify in same mismatch state must deduplicate alerts
        await biGuard.verifyAllBinaries();
        assert.equal(mismatchAlerts.length, 1, 'onMismatchAlert must deduplicate repeated mismatch checks');

        const blockedPreOp = await biGuard.assertPreOpIntegrity('createMainnetPoolConfirmed');
        assert.equal(blockedPreOp.allowed, false, 'assertPreOpIntegrity MUST fail closed on binary mismatch');
        assert.equal(blockedPreOp.status.lastBlockedOperation, 'createMainnetPoolConfirmed');
        assert.ok(blockedPreOp.status.lastBlockedAt);
        assert.ok(blockedPreOp.reason && /blocked createMainnetPoolConfirmed/i.test(blockedPreOp.reason));

        // Disabling enforcePreOpGate allows operation (advisory) while status stays 'mismatch'
        biGuard.updateConfig({ enforcePreOpGate: false });
        const gateOffPreOp = await biGuard.assertPreOpIntegrity('createMainnetPoolConfirmed');
        assert.equal(gateOffPreOp.allowed, true);
        assert.equal(gateOffPreOp.status.status, 'mismatch');
        biGuard.updateConfig({ enforcePreOpGate: true });

        // Restore original node-daemon.exe -> recovers cleanly to 'verified' and resets alert latch
        fs.writeFileSync(nodeExePath, origNodeBytes);
        const restoredVerify = await biGuard.verifyAllBinaries();
        assert.equal(restoredVerify.status, 'verified');
        assert.deepEqual(restoredVerify.mismatchedFiles, []);

        // (4) Mock rogue running process path outside binRoot -> returns 'mismatch' + fails closed
        const rogueNodePath = path.join(biRogueDir, 'node-daemon.exe');
        fs.writeFileSync(rogueNodePath, origNodeBytes);
        mockRunning.node_daemon = rogueNodePath;
        const rogueVerify = await biGuard.verifyAllBinaries();
        assert.equal(rogueVerify.status, 'mismatch');
        assert.ok(rogueVerify.mismatchedFiles.includes('node-daemon.exe'));
        const rogueNodeEntry = rogueVerify.entries.find((e) => e.kind === 'node_daemon');
        assert.equal(rogueNodeEntry?.runningProcessMatches, false);
        assert.equal(mismatchAlerts.length, 2, 'Alert latch reset must allow fresh mismatch alert for rogue process');
        const blockedRoguePreOp = await biGuard.assertPreOpIntegrity('broadcastSignedTransaction');
        assert.equal(blockedRoguePreOp.allowed, false);
        assert.equal(blockedRoguePreOp.status.lastBlockedOperation, 'broadcastSignedTransaction');
        mockRunning.node_daemon = null;

        // Recover before manifest tamper check
        assert.equal((await biGuard.verifyAllBinaries()).status, 'verified');

        // (5) Tamper with binary-integrity-manifest.json -> returns 'mismatch' (fail closed!)
        fs.writeFileSync(
          manifestPath,
          JSON.stringify({
            schemaVersion: 1,
            updatedAt: new Date().toISOString(),
            dpapiSealed: process.platform === 'win32',
            dpapiPayloadBase64: 'CORRUPTED_BASE64_TAMPER_PAYLOAD!!!',
            nonWindowsHmacEnvelope: null,
          }),
          'utf8'
        );
        const manifestTamperedVerify = await biGuard.verifyAllBinaries();
        assert.equal(manifestTamperedVerify.status, 'mismatch');
        assert.ok(manifestTamperedVerify.mismatchedFiles.includes(BINARY_MANIFEST_FILE_NAME));
        const blockedManifestPreOp = await biGuard.assertPreOpIntegrity('unlockDaemonHotWallet');
        assert.equal(blockedManifestPreOp.allowed, false, 'Corrupted manifest must fail closed on pre-op gate');

        // Confirm confirmOverwrite: false preserves existing manifest (does NOT silently overwrite)
        const refusedOverwrite = await biGuard.baselineCurrentBinaries({ confirmOverwrite: false });
        assert.equal(refusedOverwrite.status, 'mismatch');

        // Confirm automatic recordVerifiedBinaryHash refuses to silently overwrite a tampered manifest
        const validNodeSha = await computeFileSha256Hex(nodeExePath);
        const refusedAutoRecord = biGuard.recordVerifiedBinaryHash('node_daemon', validNodeSha, 'node-daemon.exe', 'v1.5.0');
        assert.equal(refusedAutoRecord.status, 'mismatch');

        // (6) Re-baseline with confirmOverwrite: true -> recovers cleanly to 'verified' and allows pre-op gate again
        const rebaselined = await biGuard.baselineCurrentBinaries({ version: 'v1.5.0', confirmOverwrite: true });
        assert.equal(rebaselined.status, 'verified');
        assert.deepEqual(rebaselined.mismatchedFiles, []);
        const postRecoverPreOp = await biGuard.assertPreOpIntegrity('createMainnetPoolConfirmed');
        assert.equal(postRecoverPreOp.allowed, true);

        // (7) Test ConfigUpdateEngine.verifyAndRecordInstalledBinaryHash callback wiring
        const cfgBase = path.join(tempRoot, 'tier2-cfg-binary-cb');
        const cfgUserData = path.join(cfgBase, 'user-data');
        const cfgBinDir = path.join(cfgBase, 'bin');
        fs.mkdirSync(cfgUserData, { recursive: true });
        fs.mkdirSync(cfgBinDir, { recursive: true });
        const cfgNodeExe = path.join(cfgBinDir, 'node-daemon.exe');
        fs.writeFileSync(cfgNodeExe, Buffer.from('CONFIG-UPDATE-ENGINE-VERIFIED-NODE-V1.5.0'));
        const expectedCfgNodeSha = await computeFileSha256Hex(cfgNodeExe);

        const cfgEngine = new ConfigUpdateEngine(
          () => {},
          () => {},
          cfgUserData
        );
        try {
          const recordedEvents: Array<{
            kind: string;
            sha256: string;
            fileName: string;
            version: string | null;
          }> = [];
          const wiredBiGuard = new BinaryIntegrityGuard({
            userDataDir: cfgUserData,
            managedRoot: cfgEngine.getManagedRoot(),
            binRoot: cfgEngine.getManagedBinRoot(),
            resolveRunningProcessesImpl: async () => ({ node_daemon: null, wallet_rpc_daemon: null }),
          });
          cfgEngine.setOnBinaryVerifiedCallback((kind, sha256, fileName, version) => {
            recordedEvents.push({ kind, sha256, fileName, version });
            wiredBiGuard.recordVerifiedBinaryHash(kind, sha256, fileName, version);
          });

          // Wrong SHA-256 -> verified: false, callback NOT invoked
          const badHashRes = await cfgEngine.verifyAndRecordInstalledBinaryHash(
            'node_daemon',
            '0'.repeat(64),
            'v1.5.0'
          );
          assert.equal(badHashRes.verified, false);
          assert.equal(recordedEvents.length, 0);

          // Exact SHA-256 -> verified: true, callback invoked and seals hash into BinaryIntegrityGuard
          const goodHashRes = await cfgEngine.verifyAndRecordInstalledBinaryHash(
            'node_daemon',
            expectedCfgNodeSha,
            'v1.5.0'
          );
          assert.equal(goodHashRes.verified, true);
          assert.equal(goodHashRes.observedSha256, expectedCfgNodeSha);
          assert.equal(recordedEvents.length, 1);
          assert.equal(recordedEvents[0].kind, 'node_daemon');
          assert.equal(recordedEvents[0].sha256, expectedCfgNodeSha);
          assert.equal(recordedEvents[0].version, 'v1.5.0');

          const wiredVerify = await wiredBiGuard.verifyAllBinaries();
          const wiredNodeEntry = wiredVerify.entries.find((e) => e.kind === 'node_daemon');
          assert.equal(wiredNodeEntry?.status, 'verified');
          assert.equal(wiredNodeEntry?.expectedSha256, expectedCfgNodeSha);
        } finally {
          cfgEngine.dispose();
        }

        // (8) Regression (Bug #2): OrchestratorEngine gates both launchReadyPools and openDaemonHotWallet({ password }) via assertPreOpIntegrity
        const bug2PrevDir = process.env.ML_POOLOPS_USER_DATA_DIR;
        const bug2Root = path.join(tempRoot, 'tier2-bug2-orch-gate');
        const bug2UserData = path.join(bug2Root, 'user-data');
        const bug2BinDir = path.join(bug2Root, 'bin');
        fs.mkdirSync(bug2UserData, { recursive: true });
        fs.mkdirSync(bug2BinDir, { recursive: true });
        const bug2NodeExe = path.join(bug2BinDir, 'node-daemon.exe');
        fs.writeFileSync(bug2NodeExe, Buffer.from('BUG2-ORCH-GATE-NODE-ORIGINAL-V1.5.0'));
        process.env.ML_POOLOPS_USER_DATA_DIR = bug2UserData;
        const bug2Orch = new OrchestratorEngine();
        try {
          (
            bug2Orch.binaryIntegrityGuard as unknown as {
              resolveRunningProcessesImpl: () => Promise<Record<string, string | null>>;
            }
          ).resolveRunningProcessesImpl = async () => ({
            node_daemon: null,
            wallet_rpc_daemon: null,
          });
          const baselinedOrch = await bug2Orch.baselineBinaryIntegrityNow({ confirmOverwrite: true });
          assert.equal(baselinedOrch.status, 'verified');

          // Configure valid deterministic Mainnet addresses & complete vault backup pre-flight, then enter Mainnet mode
          const bug2MainAddr = generateDeterministicMintlayerAddress('mtc', 'tier2-bug2-main');
          const bug2ColdAddr = generateDeterministicMintlayerAddress('mtc', 'tier2-bug2-cold');
          assert.equal(bug2Orch.updateWalletAddresses(bug2MainAddr, bug2ColdAddr).ok, true);
          const bug2BackupPkg = bug2Orch.vaultCrypto.revealBackupPayloadForUser();
          bug2Orch.markBackupExported();
          const [bIdxA, bIdxB] = bug2Orch.getState().vault.spotCheckIndices;
          assert.equal(
            bug2Orch.verifyBackupSpotCheck(
              bug2BackupPkg.words[bIdxA - 1],
              bug2BackupPkg.words[bIdxB - 1],
              bug2BackupPkg.checksumSha256.slice(0, 6)
            ).verified,
            true
          );
          assert.equal(bug2Orch.setMode('mainnet').ok, true, 'Engine must enter Mainnet mode for Bug #2 gate test');

          // Tamper with confined node-daemon.exe on disk and verify both parallel Mainnet paths fail closed
          fs.writeFileSync(bug2NodeExe, Buffer.from('BUG2-ORCH-GATE-NODE-TAMPERED'));

          const blockedLaunch = await bug2Orch.launchReadyPools();
          assert.equal(
            blockedLaunch.ok,
            false,
            'launchReadyPools() must fail closed when binary integrity is mismatched'
          );
          assert.equal(blockedLaunch.spawnedCount, 0);
          assert.ok(blockedLaunch.error && /binary integrity mismatch/i.test(blockedLaunch.error));
          assert.equal(bug2Orch.getState().binaryIntegrity?.status, 'mismatch');
          assert.equal(bug2Orch.getState().binaryIntegrity?.lastBlockedOperation, 'launchReadyPools');

          const blockedOpen = await bug2Orch.openDaemonHotWallet({ password: 'test-wallet-passphrase' });
          assert.equal(
            blockedOpen.ok,
            false,
            'openDaemonHotWallet({ password }) must fail closed when binary integrity is mismatched'
          );
          assert.ok(blockedOpen.error && /binary integrity mismatch/i.test(blockedOpen.error));
          assert.equal(bug2Orch.getState().binaryIntegrity?.status, 'mismatch');
          assert.equal(bug2Orch.getState().binaryIntegrity?.lastBlockedOperation, 'openDaemonHotWallet');
        } finally {
          bug2Orch.dispose();
          if (bug2PrevDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = bug2PrevDir;
        }

        // (9) Regression (Bug #1): PcVpnProtection.tsx hasExistingBaseline includes binaryIntegrity.status === 'mismatch'
        //     so tampered/corrupted manifests trigger the overwrite confirmation modal (confirmOverwrite: true) instead of deadlocking
        const pcVpnSrc = fs.readFileSync(
          path.join(repoRoot, 'src', 'components', 'PcVpnProtection.tsx'),
          'utf8'
        );
        const hasBaselineIdx = pcVpnSrc.indexOf('const hasExistingBaseline = Boolean(');
        assert.ok(hasBaselineIdx > 0, 'PcVpnProtection.tsx must define hasExistingBaseline');
        const hasBaselineSlice = pcVpnSrc.slice(hasBaselineIdx, hasBaselineIdx + 260);
        assert.ok(
          hasBaselineSlice.includes("binaryIntegrity.status === 'mismatch'"),
          'PcVpnProtection.tsx hasExistingBaseline must include binaryIntegrity.status === mismatch so tampered manifests can re-baseline with confirmOverwrite: true'
        );
        const handleBaselineIdx = pcVpnSrc.indexOf('const handleBaselineBinaries = () => {');
        assert.ok(handleBaselineIdx > 0, 'PcVpnProtection.tsx must define handleBaselineBinaries');
        const handleBaselineSlice = pcVpnSrc.slice(handleBaselineIdx, handleBaselineIdx + 700);
        assert.ok(
          handleBaselineSlice.includes('if (hasExistingBaseline)') &&
            handleBaselineSlice.includes('runBaselineCall(true)'),
          'PcVpnProtection.tsx handleBaselineBinaries must prompt overwrite confirmation and pass confirmOverwrite: true via runBaselineCall(true)'
        );
        assert.ok(
          pcVpnSrc.includes('baselineBinaryIntegrityNow({ confirmOverwrite })'),
          'PcVpnProtection.tsx runBaselineCall must forward { confirmOverwrite } to baselineBinaryIntegrityNow'
        );

        return 'Verified BinaryIntegrityGuard (unbaselined/not_installed anti-false-green, DPAPI-sealed baseline, tampered binary mismatch + deduplicated alert + fail-closed pre-op gate + lastBlockedOperation, rogue running process outside binRoot, tampered manifest fail-closed, confirmOverwrite re-baseline recovery), ConfigUpdateEngine.verifyAndRecordInstalledBinaryHash callback wiring, Bug #1 UI tampered-manifest recovery, and Bug #2 launchReadyPools + openDaemonHotWallet fail-closed gates.';
      }
    );

    // =========================================================================
    // SUITE 15: Tier 2 #13 Backup Drift, Scheduled Integrity, DPAPI Snapshots, Cloud-Sync & Persistence
    // =========================================================================
    await runSuite(
      'Suite 15 — Tier 2 #13 Backup Drift, Scheduled Integrity, DPAPI Snapshots, Cloud-Sync & Tier 2 Persistence',
      async () => {
        // 15a. Pure helpers: computeColdAddressesHash, evaluateBackupDrift, matchExposedBackupFilename, validateBackupGuardConfigPartial
        const synthColdA = generateDeterministicMintlayerAddress('mtc', 'tier2-backup-cold-a');
        const synthColdB = generateDeterministicMintlayerAddress('mtc', 'tier2-backup-cold-b');
        const synthColdC = generateDeterministicMintlayerAddress('mtc', 'tier2-backup-cold-c');

        const hashOrder1 = computeColdAddressesHash([synthColdA, synthColdB]);
        const hashOrder2 = computeColdAddressesHash([
          `  ${synthColdB.toUpperCase()}  `,
          synthColdA,
          synthColdA,
        ]);
        assert.match(hashOrder1, /^[0-9a-f]{64}$/);
        assert.equal(hashOrder1, hashOrder2, 'computeColdAddressesHash must be trimmed, case-insensitive, deduped, and order-independent');
        assert.equal(hashOrder1.includes(synthColdA.slice(0, 12)), false, 'Hash must never contain raw cold address');

        // evaluateBackupDrift: no backup yet (0 pools/empty -> clean; active pools -> drifted)
        const emptyNoBackup = evaluateBackupDrift(null, 0, computeColdAddressesHash([]));
        assert.equal(emptyNoBackup.backupDrifted, false);
        assert.deepEqual(emptyNoBackup.driftReasons, []);

        const activeNoBackup = evaluateBackupDrift(null, 1, hashOrder1);
        assert.equal(activeNoBackup.backupDrifted, true);
        assert.ok(activeNoBackup.driftReasons.length >= 1);

        const cleanMeta: LastVaultBackupMetadata = {
          exportedAt: '2026-12-01T00:00:00.000Z',
          poolCountAtExport: 2,
          coldAddressHash: hashOrder1,
          formatVersion: 2,
        };
        const upToDateDrift = evaluateBackupDrift(cleanMeta, 2, hashOrder1);
        assert.equal(upToDateDrift.backupDrifted, false);
        assert.deepEqual(upToDateDrift.driftReasons, []);

        const poolCountDrift = evaluateBackupDrift(cleanMeta, 3, hashOrder1);
        assert.equal(poolCountDrift.backupDrifted, true);
        assert.ok(poolCountDrift.driftReasons.some((r) => /pool count/i.test(r)));

        const coldAddrDrift = evaluateBackupDrift(cleanMeta, 2, computeColdAddressesHash([synthColdC]));
        assert.equal(coldAddrDrift.backupDrifted, true);
        assert.ok(coldAddrDrift.driftReasons.some((r) => /cold/i.test(r)));

        // matchExposedBackupFilename
        assert.ok(matchExposedBackupFilename('vault.mlvault') !== null);
        assert.ok(matchExposedBackupFilename('PoolOps-Backup.MLVAULT') !== null);
        assert.ok(matchExposedBackupFilename('RECOVERY_INSTRUCTIONS.txt') !== null);
        assert.ok(matchExposedBackupFilename('mintlayer-seed.txt') !== null);
        assert.ok(matchExposedBackupFilename('mintlayer_mnemonic_backup.txt') !== null);
        assert.ok(matchExposedBackupFilename('my-seed-phrase.txt') !== null);
        assert.equal(matchExposedBackupFilename('notes.txt'), null);
        assert.equal(matchExposedBackupFilename('tax-export-2026.csv'), null);

        // validateBackupGuardConfigPartial
        assert.equal(validateBackupGuardConfigPartial({ integrityCheckIntervalDays: 0 }).ok, false);
        assert.equal(validateBackupGuardConfigPartial({ integrityCheckIntervalDays: 91 }).ok, false);
        assert.equal(validateBackupGuardConfigPartial({ integrityCheckIntervalDays: 7.5 }).ok, false);
        assert.equal(validateBackupGuardConfigPartial({ maxConfigSnapshots: 0 }).ok, false);
        assert.equal(validateBackupGuardConfigPartial({ maxConfigSnapshots: 21 }).ok, false);
        assert.equal(validateBackupGuardConfigPartial({ cloudSyncScanEnabled: 'yes' }).ok, false);
        assert.equal(
          validateBackupGuardConfigPartial({
            scheduledIntegrityCheckEnabled: true,
            integrityCheckIntervalDays: 7,
            configSnapshotsEnabled: true,
            maxConfigSnapshots: 3,
            cloudSyncScanEnabled: true,
          }).ok,
          true
        );

        // 15b. BackupGuard in isolated os.tmpdir()
        const bgUserData = path.join(tempRoot, 'tier2-backup-guard-userdata');
        fs.mkdirSync(bgUserData, { recursive: true });
        let integrityCheckCalls = 0;
        const exposureAlertBatches: Array<{ count: number; categories: string[] }> = [];

        const backupGuard = new BackupGuard({
          userDataDir: bgUserData,
          appDir: repoRoot,
          runVaultIntegrityCheckFn: async () => {
            integrityCheckCalls += 1;
            return { ok: true, detail: `All 5 cryptographic vault checks passed (#${integrityCheckCalls}).` };
          },
          onExposureAlert: (files) => {
            exposureAlertBatches.push({
              count: files.length,
              categories: files.map((f) => f.folderCategory),
            });
          },
        });
        assert.deepEqual(backupGuard.exportPersistedConfig(), DEFAULT_BACKUP_GUARD_CONFIG);

        // (1) recordVaultBackupExport clears drift; changing pool count or cold addresses re-flags drift
        const preExportStatus = backupGuard.updateLivePortfolioContext(2, [synthColdA]);
        assert.equal(preExportStatus.backupDrifted, true);

        const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);
        const recordedMeta = backupGuard.recordVaultBackupExport(2, [synthColdA], 2, t0);
        assert.equal(recordedMeta.poolCountAtExport, 2);
        assert.equal(recordedMeta.coldAddressHash, computeColdAddressesHash([synthColdA]));
        assert.equal(backupGuard.getStatus().backupDrifted, false);

        assert.equal(backupGuard.updateLivePortfolioContext(3, [synthColdA]).backupDrifted, true);
        assert.equal(backupGuard.updateLivePortfolioContext(2, [synthColdA]).backupDrifted, false);
        assert.equal(backupGuard.updateLivePortfolioContext(2, [synthColdB]).backupDrifted, true);

        // (2) runScheduledIntegrityCheckIfDue runs when due, skips when not yet due, records lastIntegrityOk
        const dueRun1 = await backupGuard.runScheduledIntegrityCheckIfDue(t0);
        assert.equal(dueRun1.ran, true);
        assert.equal(dueRun1.ok, true);
        assert.equal(integrityCheckCalls, 1);
        assert.equal(dueRun1.status.lastIntegrityOk, true);
        assert.ok(dueRun1.status.lastScheduledIntegrityCheckAt);
        assert.ok(dueRun1.status.nextScheduledIntegrityCheckAt);

        // 2 days later (< 7 day interval) -> skips!
        const skipRun = await backupGuard.runScheduledIntegrityCheckIfDue(t0 + 2 * 86_400_000);
        assert.equal(skipRun.ran, false);
        assert.equal(integrityCheckCalls, 1);

        // 8 days later (>= 7 day interval) -> runs again!
        const dueRun2 = await backupGuard.runScheduledIntegrityCheckIfDue(t0 + 8 * 86_400_000);
        assert.equal(dueRun2.ran, true);
        assert.equal(dueRun2.ok, true);
        assert.equal(integrityCheckCalls, 2);

        // (3) createConfigSnapshot DPAPI sealing, readConfigSnapshot decryption + SHA-256 verification, and maxConfigSnapshots rotation
        backupGuard.updateConfig({ maxConfigSnapshots: 3, configSnapshotsEnabled: true });
        const createdSnaps: ConfigSnapshotSummary[] = [];
        for (let i = 1; i <= 5; i += 1) {
          const snapPayload = JSON.stringify(
            {
              schemaVersion: 1,
              snapshotIndex: i,
              sentinelMarker: `SECRET-SNAP-PAYLOAD-${i}`,
              updatedAt: new Date(t0 + i * 2_000).toISOString(),
            },
            null,
            2
          );
          const snap = await backupGuard.createConfigSnapshot(snapPayload, {
            nowMs: t0 + i * 2_000,
          });
          assert.ok(snap, `Snapshot #${i} must be created`);
          createdSnaps.push(snap);
        }

        const listedSnaps = backupGuard.listConfigSnapshots();
        assert.equal(listedSnaps.length, 3, 'Rotation must keep strictly at most maxConfigSnapshots (3) files');
        assert.equal(listedSnaps[0].fileName, createdSnaps[4].fileName, 'Newest snapshot (#5) must be retained first');
        assert.equal(listedSnaps[2].fileName, createdSnaps[2].fileName, 'Snapshot #3 must be oldest retained');
        assert.equal(
          fs.existsSync(path.join(backupGuard.getBackupsDir(), createdSnaps[0].fileName)),
          false,
          'Oldest rotated snapshot (#1) must be deleted from disk'
        );
        assert.equal(
          fs.existsSync(path.join(backupGuard.getBackupsDir(), createdSnaps[1].fileName)),
          false,
          'Second oldest rotated snapshot (#2) must be deleted from disk'
        );

        const newestSnapPath = path.join(backupGuard.getBackupsDir(), listedSnaps[0].fileName);
        const rawSnapDiskText = fs.readFileSync(newestSnapPath, 'utf8');
        if (process.platform === 'win32') {
          assert.equal(listedSnaps[0].dpapiSealed, true);
          assert.equal(
            rawSnapDiskText.includes('SECRET-SNAP-PAYLOAD-5'),
            false,
            'DPAPI-sealed snapshot on disk must never contain plaintext payload'
          );
        }

        const readBack = backupGuard.readConfigSnapshot(listedSnaps[0].fileName);
        assert.equal(readBack.ok, true);
        assert.equal(readBack.dpapiSealed, process.platform === 'win32');
        assert.ok(readBack.profileJson && readBack.profileJson.includes('SECRET-SNAP-PAYLOAD-5'));

        // Corrupting snapshot payloadSha256 must fail readConfigSnapshot integrity check
        const tamperedSnapObj = JSON.parse(rawSnapDiskText) as Record<string, unknown>;
        tamperedSnapObj.payloadSha256 = 'f'.repeat(64);
        fs.writeFileSync(newestSnapPath, JSON.stringify(tamperedSnapObj, null, 2), 'utf8');
        const readTampered = backupGuard.readConfigSnapshot(listedSnaps[0].fileName);
        assert.equal(readTampered.ok, false, 'Tampered config snapshot checksum must fail verification');

        // (4) scanCloudSyncExposure(customRoots) flags vault.mlvault & RECOVERY_INSTRUCTIONS.txt, sanitizes folderCategory, deduplicates onExposureAlert
        const fakeOneDriveDir = path.join(tempRoot, 'tier2-fake-onedrive');
        const fakeDownloadsDir = path.join(tempRoot, 'tier2-fake-downloads');
        fs.mkdirSync(fakeOneDriveDir, { recursive: true });
        fs.mkdirSync(fakeDownloadsDir, { recursive: true });
        fs.writeFileSync(path.join(fakeOneDriveDir, 'vault.mlvault'), '{"encrypted":true}', 'utf8');
        fs.writeFileSync(path.join(fakeOneDriveDir, 'notes.txt'), 'harmless notes', 'utf8');
        fs.writeFileSync(path.join(fakeDownloadsDir, 'RECOVERY_INSTRUCTIONS.txt'), 'recovery sheet', 'utf8');

        const customRoots = [
          { dirPath: fakeOneDriveDir, folderCategory: 'C:\\Users\\Alice\\OneDrive\\Documents' },
          { dirPath: fakeDownloadsDir, folderCategory: 'Downloads' },
        ];
        const exposed1 = await backupGuard.scanCloudSyncExposure(customRoots);
        assert.equal(exposed1.length, 2);
        assert.equal(
          exposed1.some((f) => f.fileName === 'vault.mlvault'),
          true
        );
        assert.equal(
          exposed1.some((f) => f.fileName === 'RECOVERY_INSTRUCTIONS.txt'),
          true
        );
        assert.equal(
          exposed1.some((f) => f.fileName === 'notes.txt'),
          false
        );
        for (const f of exposed1) {
          assert.equal(f.folderCategory.includes('C:\\Users\\Alice'), false, 'folderCategory must sanitize raw user paths');
          assert.equal(f.folderCategory.includes(tempRoot), false, 'folderCategory must never leak raw tempRoot path');
        }
        assert.equal(exposureAlertBatches.length, 1, 'onExposureAlert must fire on initial exposure detection');

        // Identical second scan deduplicates alert
        await backupGuard.scanCloudSyncExposure(customRoots);
        assert.equal(exposureAlertBatches.length, 1, 'onExposureAlert must deduplicate unchanged exposure set');

        // Removing exposed files clears exposure cleanly
        fs.unlinkSync(path.join(fakeOneDriveDir, 'vault.mlvault'));
        fs.unlinkSync(path.join(fakeDownloadsDir, 'RECOVERY_INSTRUCTIONS.txt'));
        const exposedCleared = await backupGuard.scanCloudSyncExposure(customRoots);
        assert.deepEqual(exposedCleared, []);

        // 15c. LocalUserDataStore Tier 2 persistence round-trip + pure parsers + legacy backward compatibility
        const parsedSsd = parsePersistedSsdSmartGuardConfig({
          enabled: true,
          wearWarnPct: 120,
          forecastWarnDays: 2,
          logBloatThresholdMb: 50_000,
        });
        assert.deepEqual(parsedSsd, {
          enabled: true,
          wearWarnPct: 99,
          forecastWarnDays: 7,
          logBloatThresholdMb: 10_240,
        });
        assert.deepEqual(
          parsePersistedBinaryIntegrityConfig({ enabled: true, enforcePreOpGate: false }),
          { enabled: true, enforcePreOpGate: false }
        );
        const parsedBg = parsePersistedBackupGuardConfig({
          scheduledIntegrityCheckEnabled: true,
          integrityCheckIntervalDays: 200,
          configSnapshotsEnabled: true,
          maxConfigSnapshots: 0,
          cloudSyncScanEnabled: false,
        });
        assert.deepEqual(parsedBg, {
          scheduledIntegrityCheckEnabled: true,
          integrityCheckIntervalDays: 90,
          configSnapshotsEnabled: true,
          maxConfigSnapshots: 1,
          cloudSyncScanEnabled: false,
        });
        assert.equal(
          parsePersistedLastVaultBackupMeta({
            exportedAt: '2026-12-01T00:00:00.000Z',
            poolCountAtExport: 1,
            coldAddressHash: 'not-a-sha256',
          }),
          null
        );

        const tier2StoreDir = path.join(tempRoot, 'tier2-store-roundtrip');
        const prevDir = process.env.ML_POOLOPS_USER_DATA_DIR;
        try {
          process.env.ML_POOLOPS_USER_DATA_DIR = tier2StoreDir;
          const store = new LocalUserDataStore(repoRoot);
          const ssdCfg: SsdSmartGuardConfig = {
            enabled: true,
            wearWarnPct: 82,
            forecastWarnDays: 45,
            logBloatThresholdMb: 400,
          };
          const biCfg: BinaryIntegrityConfig = {
            enabled: true,
            enforcePreOpGate: false,
          };
          const bgCfg: BackupGuardConfig = {
            scheduledIntegrityCheckEnabled: true,
            integrityCheckIntervalDays: 14,
            configSnapshotsEnabled: true,
            maxConfigSnapshots: 4,
            cloudSyncScanEnabled: true,
          };
          const backupMeta: LastVaultBackupMetadata = {
            exportedAt: '2026-12-05T10:30:00.000Z',
            poolCountAtExport: 3,
            coldAddressHash: hashOrder1,
            formatVersion: 2,
          };

          store.saveUserProfile({
            schemaVersion: 1,
            updatedAt: new Date().toISOString(),
            mainWalletDepositAddress: '',
            coldDecommissionAddress: '',
            backupExported: true,
            spotCheckVerified: true,
            ssdSmartGuard: ssdCfg,
            binaryIntegrity: biCfg,
            backupGuard: bgCfg,
            lastVaultBackupMeta: backupMeta,
          });

          const reloadedStore = new LocalUserDataStore(repoRoot);
          const reloadedProfile = reloadedStore.loadUserProfile();
          assert.ok(reloadedProfile);
          assert.deepEqual(reloadedProfile.ssdSmartGuard, ssdCfg);
          assert.deepEqual(reloadedProfile.binaryIntegrity, biCfg);
          assert.deepEqual(reloadedProfile.backupGuard, bgCfg);
          assert.deepEqual(reloadedProfile.lastVaultBackupMeta, backupMeta);

          // Legacy backward compatibility: profile without Tier 2 fields loads cleanly
          const legacyTier2Dir = path.join(tempRoot, 'tier2-store-legacy');
          fs.mkdirSync(legacyTier2Dir, { recursive: true });
          fs.writeFileSync(
            path.join(legacyTier2Dir, 'user-profile.json'),
            JSON.stringify(
              {
                schemaVersion: 1,
                updatedAt: '2026-01-01T00:00:00.000Z',
                mainWalletDepositAddress: '',
                coldDecommissionAddress: '',
                backupExported: false,
                spotCheckVerified: false,
              },
              null,
              2
            ),
            'utf8'
          );
          process.env.ML_POOLOPS_USER_DATA_DIR = legacyTier2Dir;
          const legacyStore = new LocalUserDataStore(repoRoot);
          const legacyProfile = legacyStore.loadUserProfile();
          assert.ok(legacyProfile);
          assert.equal(legacyProfile.ssdSmartGuard, undefined);
          assert.equal(legacyProfile.binaryIntegrity, undefined);
          assert.equal(legacyProfile.backupGuard, undefined);
          assert.equal(legacyProfile.lastVaultBackupMeta, undefined);
        } finally {
          if (prevDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = prevDir;
        }

        // 15d. Regression (Bug #4): WalletsVault.tsx DEFAULT_BACKUP_GUARD_STATUS matches backend maxConfigSnapshots === 5
        assert.equal(DEFAULT_BACKUP_GUARD_CONFIG.maxConfigSnapshots, 5);
        const walletsVaultSrc = fs.readFileSync(
          path.join(repoRoot, 'src', 'components', 'WalletsVault.tsx'),
          'utf8'
        );
        const defaultBgIdx = walletsVaultSrc.indexOf('const DEFAULT_BACKUP_GUARD_STATUS:');
        assert.ok(defaultBgIdx > 0, 'WalletsVault.tsx must define DEFAULT_BACKUP_GUARD_STATUS');
        const defaultBgBlock = walletsVaultSrc.slice(defaultBgIdx, defaultBgIdx + 360);
        assert.ok(
          /\bmaxConfigSnapshots:\s*5\b/.test(defaultBgBlock),
          'WalletsVault.tsx DEFAULT_BACKUP_GUARD_STATUS.config.maxConfigSnapshots must be 5 to match backend default'
        );

        return 'Verified computeColdAddressesHash, evaluateBackupDrift, matchExposedBackupFilename, BackupGuard (drift lifecycle, scheduled integrity cadence, DPAPI snapshot sealing/unsealing/checksum/3-file rotation, cloud-sync exposure scan + path sanitization + dedup alerts), LocalUserDataStore Tier 2 persistence + legacy compatibility, and Bug #4 WalletsVault default maxConfigSnapshots=5.';
      }
    );

    // =========================================================================
    // SUITE 16: Tier 2 Live 11-Route HTTP Integration + 21-Event SSE + 95/95 Tooltips & Docs
    // =========================================================================
    await runSuite(
      'Suite 16 — Tier 2 Live 11-Route HTTP Integration + 21-Event SSE + 95/95 Tooltips & Docs Integrity',
      async () => {
        // 16a. Isolated ephemeral loopback server testing all 11 Tier 2 HTTP routes
        const port = await findFreePort(44700);
        const desktopToken = crypto.randomBytes(32).toString('hex');
        const tsxCli = path.resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
        const liveTier2Root = path.join(tempRoot, 'live-tier2-root');
        const liveTier2Dist = path.join(liveTier2Root, 'dist');
        const liveTier2UserData = path.join(liveTier2Root, 'user-data');
        const liveTier2Bin = path.join(liveTier2Root, 'bin');
        fs.mkdirSync(liveTier2Dist, { recursive: true });
        fs.mkdirSync(liveTier2UserData, { recursive: true });
        fs.mkdirSync(liveTier2Bin, { recursive: true });
        fs.writeFileSync(path.join(liveTier2Dist, 'index.html'), '<!doctype html><title>HUD</title>', 'utf8');

        // Seed confined mock runtime artifacts inside isolated liveTier2Root for real HTTP baseline/verify
        fs.writeFileSync(path.join(liveTier2Bin, 'node-daemon.exe'), Buffer.from('HTTP-MOCK-NODE-DAEMON-V1.5.0'));
        fs.writeFileSync(path.join(liveTier2Bin, 'wallet-rpc-daemon.exe'), Buffer.from('HTTP-MOCK-WALLET-DAEMON-V1.5.0'));
        fs.writeFileSync(path.join(liveTier2Root, WATCHDOG_SCRIPT_FILE_NAME), '# Mock watchdog script\n');

        const authHeaders = {
          'X-PoolOps-Desktop-Token': desktopToken,
          'X-PoolOps-HUD': '1',
        };

        const serverProc = spawn(process.execPath, [tsxCli, 'server.ts'], {
          cwd: repoRoot,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: String(port),
            ML_DESKTOP_BIND_HOST: '127.0.0.1',
            ML_DESKTOP_DIST_DIR: liveTier2Dist,
            ML_DESKTOP_SESSION_TOKEN: desktopToken,
            ML_POOLOPS_DATA_ROOT: liveTier2Root,
            ML_POOLOPS_USER_DATA_DIR: liveTier2UserData,
          },
        });

        const exitPromise = new Promise<number | null>((resolve) => {
          serverProc.once('exit', (code) => resolve(code));
        });

        try {
          let ready = false;
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            try {
              const probe = await rawHttpRequest({
                port,
                method: 'GET',
                path: '/api/state',
                headers: authHeaders,
              });
              if (probe.status === 200) {
                ready = true;
                break;
              }
            } catch {
              // Booting
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          assert.equal(ready, true, 'Isolated Tier 2 live HTTP server must start on loopback');

          // Routes 1-3: GET /api/pc-guard/ssd-smart, POST /api/pc-guard/ssd-smart/config (400/200), POST /api/pc-guard/ssd-smart/check
          const ssdGet = await rawHttpRequest({
            port,
            method: 'GET',
            path: '/api/pc-guard/ssd-smart',
            headers: authHeaders,
          });
          assert.equal(ssdGet.status, 200);
          const ssdGetJson = JSON.parse(ssdGet.body) as { ok: boolean; status: SsdSmartForecastStatus };
          assert.equal(ssdGetJson.ok, true);
          assert.equal(ssdGetJson.status.config.wearWarnPct, DEFAULT_SSD_SMART_GUARD_CONFIG.wearWarnPct);

          for (const badBody of [
            { wearWarnPct: 45 },
            { wearWarnPct: 100 },
            { forecastWarnDays: 5 },
            { forecastWarnDays: 400 },
            { forecastWarnDays: 14.5 },
            { logBloatThresholdMb: 10 },
            { logBloatThresholdMb: 20_000 },
          ]) {
            const badRes = await rawHttpRequest({
              port,
              method: 'POST',
              path: '/api/pc-guard/ssd-smart/config',
              headers: authHeaders,
              body: JSON.stringify(badBody),
            });
            assert.equal(
              badRes.status,
              400,
              `POST /api/pc-guard/ssd-smart/config must return 400 for ${JSON.stringify(badBody)}`
            );
          }

          const ssdCfgOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/pc-guard/ssd-smart/config',
            headers: authHeaders,
            body: JSON.stringify({
              enabled: true,
              wearWarnPct: 80,
              forecastWarnDays: 45,
              logBloatThresholdMb: 300,
            }),
          });
          assert.equal(ssdCfgOk.status, 200);
          const ssdCfgJson = JSON.parse(ssdCfgOk.body) as { ssdSmartForecast?: SsdSmartForecastStatus };
          assert.equal(ssdCfgJson.ssdSmartForecast?.config.wearWarnPct, 80);
          assert.equal(ssdCfgJson.ssdSmartForecast?.config.forecastWarnDays, 45);
          assert.equal(ssdCfgJson.ssdSmartForecast?.config.logBloatThresholdMb, 300);

          const ssdCheckRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/pc-guard/ssd-smart/check',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(ssdCheckRes.status, 200);
          const ssdCheckJson = JSON.parse(ssdCheckRes.body) as {
            ok: boolean;
            status: SsdSmartForecastStatus;
            state: { ssdSmartForecast?: SsdSmartForecastStatus };
          };
          assert.equal(ssdCheckJson.ok, !ssdCheckJson.status.probeError);
          assert.ok(ssdCheckJson.status.lastCheckedAt);
          assert.ok(
            ['healthy', 'warn', 'critical', 'unsupported', 'unverified'].includes(ssdCheckJson.status.status)
          );
          assert.ok(ssdCheckJson.state.ssdSmartForecast);

          // Routes 4-7: GET/POST /api/security/binary-integrity*, config (400/200), baseline (400/200), verify (200)
          const biGet = await rawHttpRequest({
            port,
            method: 'GET',
            path: '/api/security/binary-integrity',
            headers: authHeaders,
          });
          assert.equal(biGet.status, 200);
          const biGetJson = JSON.parse(biGet.body) as { ok: boolean; status: BinaryIntegrityStatus };
          assert.equal(biGetJson.ok, true);
          assert.equal(biGetJson.status.entries.length, 3);

          const biBadEnabled = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/binary-integrity/config',
            headers: authHeaders,
            body: JSON.stringify({ enabled: 'true' }),
          });
          assert.equal(biBadEnabled.status, 400);

          const biBadGate = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/binary-integrity/config',
            headers: authHeaders,
            body: JSON.stringify({ enforcePreOpGate: 123 }),
          });
          assert.equal(biBadGate.status, 400);

          const biCfgOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/binary-integrity/config',
            headers: authHeaders,
            body: JSON.stringify({ enabled: true, enforcePreOpGate: true }),
          });
          assert.equal(biCfgOk.status, 200);
          const biCfgJson = JSON.parse(biCfgOk.body) as { binaryIntegrity?: BinaryIntegrityStatus };
          assert.equal(biCfgJson.binaryIntegrity?.config.enabled, true);
          assert.equal(biCfgJson.binaryIntegrity?.config.enforcePreOpGate, true);

          const biBaselineBad = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/binary-integrity/baseline',
            headers: authHeaders,
            body: JSON.stringify({ confirmOverwrite: 'yes' }),
          });
          assert.equal(biBaselineBad.status, 400);

          const biBaselineOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/binary-integrity/baseline',
            headers: authHeaders,
            body: JSON.stringify({ confirmOverwrite: true }),
          });
          assert.equal(biBaselineOk.status, 200);
          const biBaselineJson = JSON.parse(biBaselineOk.body) as {
            ok: boolean;
            status: BinaryIntegrityStatus;
            state: { binaryIntegrity?: BinaryIntegrityStatus };
          };
          assert.equal(biBaselineJson.ok, biBaselineJson.status.status !== 'mismatch');
          assert.ok(biBaselineJson.status.baselineRecordedAt);
          assert.equal(biBaselineJson.status.manifestSealedWithDpapi, process.platform === 'win32');
          assert.equal(fs.existsSync(path.join(liveTier2UserData, BINARY_MANIFEST_FILE_NAME)), true);
          const noHostRunningDaemon = biBaselineJson.status.entries.every((e) => e.runningExePath === null);
          if (noHostRunningDaemon) {
            assert.equal(biBaselineJson.ok, true);
            assert.equal(biBaselineJson.status.status, 'verified');
          }

          const biVerifyOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/binary-integrity/verify',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(biVerifyOk.status, 200);
          const biVerifyJson = JSON.parse(biVerifyOk.body) as {
            ok: boolean;
            status: BinaryIntegrityStatus;
          };
          assert.equal(biVerifyJson.ok, biVerifyJson.status.status !== 'mismatch');
          assert.ok(biVerifyJson.status.lastVerifiedAt);
          if (noHostRunningDaemon) {
            assert.equal(biVerifyJson.status.status, 'verified');
          }

          // Routes 8-11: GET/POST /api/security/backup-guard*, config (400/200), check (200), snapshot (200)
          const bgGet = await rawHttpRequest({
            port,
            method: 'GET',
            path: '/api/security/backup-guard',
            headers: authHeaders,
          });
          assert.equal(bgGet.status, 200);
          const bgGetJson = JSON.parse(bgGet.body) as { ok: boolean; status: BackupGuardStatus };
          assert.equal(bgGetJson.ok, true);
          assert.equal(bgGetJson.status.config.integrityCheckIntervalDays, 7);

          for (const badBgBody of [
            { integrityCheckIntervalDays: 0 },
            { integrityCheckIntervalDays: 91 },
            { integrityCheckIntervalDays: 3.5 },
            { maxConfigSnapshots: 0 },
            { maxConfigSnapshots: 21 },
            { cloudSyncScanEnabled: 'yes' },
          ]) {
            const badBgRes = await rawHttpRequest({
              port,
              method: 'POST',
              path: '/api/security/backup-guard/config',
              headers: authHeaders,
              body: JSON.stringify(badBgBody),
            });
            assert.equal(
              badBgRes.status,
              400,
              `POST /api/security/backup-guard/config must return 400 for ${JSON.stringify(badBgBody)}`
            );
          }

          const bgCfgOk = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/backup-guard/config',
            headers: authHeaders,
            body: JSON.stringify({
              scheduledIntegrityCheckEnabled: true,
              integrityCheckIntervalDays: 14,
              configSnapshotsEnabled: true,
              maxConfigSnapshots: 4,
              cloudSyncScanEnabled: true,
            }),
          });
          assert.equal(bgCfgOk.status, 200);
          const bgCfgJson = JSON.parse(bgCfgOk.body) as { backupGuard?: BackupGuardStatus };
          assert.equal(bgCfgJson.backupGuard?.config.integrityCheckIntervalDays, 14);
          assert.equal(bgCfgJson.backupGuard?.config.maxConfigSnapshots, 4);

          const bgCheckRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/backup-guard/check',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(bgCheckRes.status, 200);
          const bgCheckJson = JSON.parse(bgCheckRes.body) as {
            ok: boolean;
            status: BackupGuardStatus;
            state: { backupGuard?: BackupGuardStatus };
          };
          assert.equal(bgCheckJson.ok, bgCheckJson.status.lastIntegrityOk !== false && !bgCheckJson.status.cloudScanError);
          assert.ok(bgCheckJson.status.lastScheduledIntegrityCheckAt);
          assert.ok(bgCheckJson.status.lastCloudScanAt);

          const bgSnapRes = await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/security/backup-guard/snapshot',
            headers: authHeaders,
            body: '{}',
          });
          assert.equal(bgSnapRes.status, 200);
          const bgSnapJson = JSON.parse(bgSnapRes.body) as {
            ok: boolean;
            snapshot: ConfigSnapshotSummary | null;
            status: BackupGuardStatus;
          };
          assert.equal(bgSnapJson.ok, true);
          assert.ok(bgSnapJson.snapshot);
          assert.match(bgSnapJson.snapshot.fileName, /^profile-snapshot-\d{8}-\d{6}-\d{3}\.json$/);
          assert.equal(bgSnapJson.snapshot.dpapiSealed, process.platform === 'win32');
          assert.ok(bgSnapJson.status.configSnapshots.length >= 1);
          assert.equal(
            fs.existsSync(path.join(liveTier2UserData, 'backups', bgSnapJson.snapshot.fileName)),
            true
          );

          await rawHttpRequest({
            port,
            method: 'POST',
            path: '/api/desktop/graceful-shutdown',
            headers: authHeaders,
            body: JSON.stringify({ mode: 'hud_only' }),
          });
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2_000))]);
        } finally {
          if (serverProc.exitCode === null && !serverProc.killed) {
            serverProc.kill('SIGTERM');
          }
        }

        // 16b. Companion SSE dedup, escalation & path/token redaction for all 3 Tier 2 events
        const origTier2SseDir = process.env.ML_POOLOPS_USER_DATA_DIR;
        const tier2SseDir = path.join(tempRoot, 'tier2-companion-sse-dedup');
        process.env.ML_POOLOPS_USER_DATA_DIR = tier2SseDir;
        const tier2SseEngine = new OrchestratorEngine();
        const tier2Companion = new PoolOpsCompanionService(tier2SseEngine, 3000);
        try {
          const svcInternals = tier2Companion as unknown as {
            eventRing: PoolOpsSseEventV1[];
            diffOrchestratorState: () => void;
          };
          const syntheticState = structuredClone(tier2SseEngine.getState());
          syntheticState.mode = 'mainnet';
          (tier2SseEngine as unknown as { getState: () => typeof syntheticState }).getState = () => syntheticState;
          svcInternals.diffOrchestratorState();

          const leakedPath = 'C:\\Users\\Operator\\OneDrive\\Documents\\vault.mlvault';
          const leakedToken = 'mlpo_live_feedface1234567890abcdef';
          const baseFields = {
            pool_id: '',
            wallet_address: '',
            delegation_id: '',
            tx_hash: '',
            direction: '',
            amount_ml: 0,
            previous_value: null as number | null,
            new_value: null as number | null,
          };

          tier2Companion.publishOperationalEvent({
            ...baseFields,
            event_type: 'ssd_smart_warning',
            severity: 'HIGH',
            title: `SSD Warning ${leakedPath}`,
            message: `Wear alert at ${leakedPath} token=${leakedToken}`,
          });
          const ssdEv = svcInternals.eventRing[svcInternals.eventRing.length - 1];
          assert.equal(ssdEv.event_type, 'ssd_smart_warning');
          assert.equal(ssdEv.severity, 'HIGH');
          assert.equal(ssdEv.message.includes('C:\\Users\\Operator'), false);
          assert.equal(ssdEv.message.includes(leakedToken), false);
          assert.ok(ssdEv.message.includes('[redacted-path]') && ssdEv.message.includes('[redacted-token]'));

          tier2Companion.publishOperationalEvent({
            ...baseFields,
            event_type: 'binary_integrity_alert',
            severity: 'CRITICAL',
            title: 'Binary Integrity Mismatch',
            message: `Tampered binary at ${leakedPath} token=${leakedToken}`,
          });
          const biEv = svcInternals.eventRing[svcInternals.eventRing.length - 1];
          assert.equal(biEv.event_type, 'binary_integrity_alert');
          assert.equal(biEv.severity, 'CRITICAL');
          assert.equal(biEv.message.includes('C:\\Users\\Operator'), false);
          assert.equal(biEv.message.includes(leakedToken), false);

          tier2Companion.publishOperationalEvent({
            ...baseFields,
            event_type: 'backup_exposure_warning',
            severity: 'HIGH',
            title: 'Backup Exposed',
            message: `Found ${leakedPath} with ${leakedToken}`,
          });
          const bgEv = svcInternals.eventRing[svcInternals.eventRing.length - 1];
          assert.equal(bgEv.event_type, 'backup_exposure_warning');
          assert.equal(bgEv.severity, 'HIGH');
          assert.equal(bgEv.message.includes('C:\\Users\\Operator'), false);
          assert.equal(bgEv.message.includes(leakedToken), false);

          // Align state to active alert levels -> diffOrchestratorState() must NOT emit duplicates
          if (syntheticState.ssdSmartForecast) {
            syntheticState.ssdSmartForecast.status = 'warn';
            syntheticState.ssdSmartForecast.maxWearPct = 88;
          }
          if (syntheticState.binaryIntegrity) {
            syntheticState.binaryIntegrity.status = 'mismatch';
            syntheticState.binaryIntegrity.mismatchedFiles = ['node-daemon.exe'];
          }
          if (syntheticState.backupGuard) {
            syntheticState.backupGuard.exposedBackupFiles = [
              {
                fileName: 'vault.mlvault',
                folderCategory: 'OneDrive/Documents',
                riskReason: 'Encrypted .mlvault backup stored in cloud-synced or public folder',
                sizeBytes: 2048,
              },
            ];
          }
          const countBeforeTier2Diff = svcInternals.eventRing.length;
          svcInternals.diffOrchestratorState();
          assert.equal(
            svcInternals.eventRing.length,
            countBeforeTier2Diff,
            'diffOrchestratorState() must NOT emit duplicate Tier 2 SSE frames after publishOperationalEvent()'
          );

          // Escalating ssd_smart_warning warn -> critical MUST emit exactly 1 CRITICAL escalation frame
          if (syntheticState.ssdSmartForecast) {
            syntheticState.ssdSmartForecast.status = 'critical';
            syntheticState.ssdSmartForecast.maxWearPct = 96;
          }
          svcInternals.diffOrchestratorState();
          assert.equal(svcInternals.eventRing.length, countBeforeTier2Diff + 1);
          const ssdCritEv = svcInternals.eventRing[svcInternals.eventRing.length - 1];
          assert.equal(ssdCritEv.event_type, 'ssd_smart_warning');
          assert.equal(ssdCritEv.severity, 'CRITICAL');
        } finally {
          tier2Companion.dispose();
          tier2SseEngine.dispose();
          if (origTier2SseDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
          else process.env.ML_POOLOPS_USER_DATA_DIR = origTier2SseDir;
        }

        // 16c. Programmatic 95/95 data-help scan asserting all 6 new Tier 2 keys are present & used
        const componentsDir = path.join(repoRoot, 'src', 'components');
        const tsxFiles = fs
          .readdirSync(componentsDir)
          .filter((name) => name.endsWith('.tsx'))
          .map((name) => path.join(componentsDir, name));
        tsxFiles.push(path.join(repoRoot, 'src', 'App.tsx'));

        const catalogKeys = new Set(Object.keys(HOVER_HELP_CATALOG));
        const usedHelpKeys = new Set<string>();
        const missingHelpKeys: string[] = [];

        for (const filePath of tsxFiles) {
          const src = fs.readFileSync(filePath, 'utf8');
          for (const m of src.matchAll(/data-help="([^"]+)"/g)) {
            const key = m[1];
            usedHelpKeys.add(key);
            if (!catalogKeys.has(key)) {
              missingHelpKeys.push(`${path.basename(filePath)}:${key}`);
            }
          }
        }
        const unusedCatalogKeys = Array.from(catalogKeys).filter((k) => !usedHelpKeys.has(k));
        assert.deepEqual(missingHelpKeys, [], `Missing data-help keys in hoverHelpData.ts: ${missingHelpKeys.join(', ')}`);
        assert.deepEqual(unusedCatalogKeys, [], `Unused hoverHelpData.ts keys: ${unusedCatalogKeys.join(', ')}`);
        assert.equal(catalogKeys.size, 95, `Expected 95 hoverHelpData.ts catalog keys (found ${catalogKeys.size})`);
        assert.equal(usedHelpKeys.size, 95, `Expected 95/95 resolved data-help keys in UI (found ${usedHelpKeys.size})`);

        const requiredTier2HelpKeys = [
          'pc_ssd_smart_forecast',
          'security_binary_integrity',
          'security_binary_preop_gate',
          'vault_backup_drift',
          'vault_cloud_sync_warning',
          'vault_config_snapshots',
        ] as const;

        for (const tier2Key of requiredTier2HelpKeys) {
          assert.equal(
            catalogKeys.has(tier2Key),
            true,
            `Required Tier 2 tooltip key missing from hoverHelpData.ts: ${tier2Key}`
          );
          const entry = HOVER_HELP_CATALOG[tier2Key];
          assert.ok(entry.title.trim().length > 0 && entry.whatItIs.trim().length > 0 && entry.whyItMatters.trim().length > 0);
          assert.equal(
            usedHelpKeys.has(tier2Key),
            true,
            `Required Tier 2 tooltip key not referenced via data-help="..." in UI: ${tier2Key}`
          );
        }

        // 16d. Docs integrity: UserGuide.tsx, README.md, and SECURITY.md document #11 SMART/Growth, #12 Binary Integrity, and #13 Backup Guard
        const userGuideSrc = fs.readFileSync(path.join(repoRoot, 'src', 'components', 'UserGuide.tsx'), 'utf8');
        assert.ok(
          userGuideSrc.includes('SSD / NVMe SMART Health & Chain-Data Growth Forecast') &&
            userGuideSrc.includes('Get-StorageReliabilityCounter') &&
            userGuideSrc.includes('mainnet-ssd'),
          'UserGuide.tsx must document Tier 2 #11 SSD/NVMe SMART Health & Chain-Data Growth Forecast'
        );
        assert.ok(
          userGuideSrc.includes('Runtime Binary Integrity Verification') &&
            userGuideSrc.includes('Fail-Closed Pre-Op Gate') &&
            userGuideSrc.includes('ml-poolops-watchdog.ps1'),
          'UserGuide.tsx must document Tier 2 #12 Continuous Runtime Binary Integrity & Fail-Closed Pre-Op Gate'
        );
        assert.ok(
          userGuideSrc.includes('Backup Drift') &&
            userGuideSrc.includes('DPAPI-sealed') &&
            userGuideSrc.includes('OneDrive'),
          'UserGuide.tsx must document Tier 2 #13 Backup Drift, DPAPI Config Snapshots & Cloud-Sync Exposure Guard'
        );

        const readmeSrc = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
        assert.ok(
          readmeSrc.includes('SSD / NVMe SMART Health') &&
            readmeSrc.includes('Get-StorageReliabilityCounter') &&
            readmeSrc.includes('mainnet-ssd'),
          'README.md must document Tier 2 #11 SSD/NVMe SMART Health & Chain-Data Growth Forecasting'
        );
        assert.ok(
          readmeSrc.includes('Continuous Runtime Binary Integrity Verification') &&
            readmeSrc.includes('binary-integrity-manifest.json') &&
            /fail-closed/i.test(readmeSrc),
          'README.md must document Tier 2 #12 Continuous Runtime Binary Integrity Verification'
        );
        assert.ok(
          readmeSrc.includes('Backup Drift') &&
            readmeSrc.includes('DPAPI-sealed config snapshots') &&
            readmeSrc.includes('OneDrive') &&
            readmeSrc.includes('21-Event Companion SSE'),
          'README.md must document Tier 2 #13 Backup Guard and 21-Event Companion SSE'
        );

        const securityMdSrc = fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8');
        assert.ok(
          securityMdSrc.includes('SMART') && securityMdSrc.includes('Get-StorageReliabilityCounter'),
          'SECURITY.md must document Tier 2 #11 SSD/NVMe SMART & elevation boundary'
        );
        assert.ok(
          securityMdSrc.includes('binaryIntegrityGuard.ts') &&
            securityMdSrc.includes('binary-integrity-manifest.json') &&
            securityMdSrc.includes('assertPreOpIntegrity'),
          'SECURITY.md must document Tier 2 #12 Runtime Binary Integrity Manifest & Fail-Closed Pre-Op Gate'
        );
        assert.ok(
          securityMdSrc.includes('backupGuard.ts') &&
            securityMdSrc.includes('Backup Drift') &&
            securityMdSrc.includes('OneDrive') &&
            securityMdSrc.includes('21-Event SSE'),
          'SECURITY.md must document Tier 2 #13 Backup Guard and 21-Event SSE'
        );

        return `Verified all 11 Tier 2 HTTP routes (200/400 validation, DPAPI baseline/verify, backup check + DPAPI snapshot creation), 21-event Companion SSE Tier 2 dedup/escalation/redaction, 95/95 resolved data-help tooltips (incl. all 6 Tier 2 keys), and UserGuide.tsx / README.md / SECURITY.md Tier 2 documentation.`;
      }
    );

    const passedCount = results.filter((r) => r.passed).length;
    const failedSuites = results.filter((r) => !r.passed);

    console.log('\n==================================================================');
    console.log(
      failedSuites.length === 0
        ? '  ML-PoolOps PC & VPN Protection Overhaul Verification: ALL PASSED'
        : `  ML-PoolOps PC & VPN Protection Overhaul Verification: ${failedSuites.length} FAILED`
    );
    console.log('==================================================================');
    for (const r of results) {
      console.log(`  [${r.passed ? 'PASS' : 'FAIL'}] ${r.suite}`);
      console.log(`         ${r.detail}`);
    }
    console.log(`\nSUMMARY: ${passedCount}/${results.length} PC & VPN PROTECTION SUITES PASSED.\n`);
    if (failedSuites.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (prevUserDataDir === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserDataDir;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    if (prevNodeRpcUrl === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpcUrl;
    if (prevWalletRpcUrl === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpcUrl;

    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows file-lock races on temp cleanup
    }
  }
}

runPcVpnProtectionSuite().catch((err) => {
  console.error('\n[FAIL] ML-PoolOps PC & VPN Protection verification failed:', err);
  process.exit(1);
});
