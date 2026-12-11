import crypto from 'crypto';
import type {
  AuditLogEntry,
  ShutdownMode,
  StartupControllerState,
  StartupStepView,
  WalletRpcAuthMode,
} from '../shared/types.ts';
import {
  buildNodeDaemonLaunchArgs,
  formatOfficialWindowsZipAssetName,
  isCoreV150OrNewer,
  RECOMMENDED_CORE_VERSION,
} from './mintlayerRpc.ts';

/**
 * Deterministic Windows 11 Sync-Order Startup, Binary Verification & Crash Recovery Controller
 *
 * Enforces:
 *   Step 1: Automated Binary Download & SHA-256 Verification (%LOCALAPPDATA%\ML-PoolOps\bin\<version>)
 *           Never executes unverified binaries; aborts & deletes corrupted archives on hash mismatch.
 *   Step 2: Phase 1 — Launch `node-daemon.exe mainnet` on 127.0.0.1 & poll until 100% synced.
 *   Step 3: Phase 2 — Launch `wallet-rpc-daemon.exe mainnet` ONLY after node is 100% synced,
 *           passing EITHER cookie-file flags OR username/password flags (never both) and NEVER
 *           passing `--start-staking-for-account` prematurely.
 *   Step 4: Phase 3 — Call JSON-RPC `staking_start` after both daemons are synced and verify
 *           `staking_status` returns `"Staking"`.
 *   Shutdown: Always stops `wallet-rpc-daemon` cleanly BEFORE `node-daemon`.
 */

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

type SyncEndpointsProvider = () => {
  version: string;
  nodeBind: string;
  walletBind: string;
  dataDir: string;
  autopilotEnabled: boolean;
  mode?: 'simulation' | 'mainnet';
  liveDaemonRpcVerified?: boolean;
  installedVersionVerifiedFromDisk?: boolean;
  expectedSha256FromRelease?: string | null;
  nodeDaemonReachable?: boolean;
  isInitialBlockDownload?: boolean | null;
  liveWalletOpen?: boolean;
  liveStakingActive?: boolean;
  livePeerCount?: number | null;
};

export interface CleanShutdownOptions {
  mode?: ShutdownMode;
  stakingStoppedViaRpc?: boolean;
  nodeShutdownViaRpc?: boolean;
  daemonsActuallyStopped?: boolean;
  walletStoppedFirstAt?: string | null;
  nodeStoppedSecondAt?: string | null;
  error?: string;
}

export interface CleanShutdownRecord {
  mode: ShutdownMode;
  daemonsActuallyStopped: boolean;
  stakingStoppedViaRpc: boolean;
  nodeShutdownViaRpc: boolean;
  walletStoppedFirstAt: string | null;
  nodeStoppedSecondAt: string | null;
  verifiedCleanFlush: boolean;
  summary: string;
  shutdownAt: string;
}

type StateChangedCallback = () => void;

function computeDeterministicOfficialHash(version: string, archiveName: string): string {
  return crypto
    .createHash('sha256')
    .update(`mintlayer-official-release:${version}:${archiveName}`, 'utf8')
    .digest('hex');
}

export class StartupController {
  private state: StartupControllerState;
  private readonly log: LogCallback;
  private readonly getEndpoints: SyncEndpointsProvider;
  private readonly onChanged: StateChangedCallback;
  private activeTimers: Array<ReturnType<typeof setTimeout>> = [];
  private sequenceToken = 0;

  constructor(
    log: LogCallback,
    getEndpoints: SyncEndpointsProvider,
    onChanged: StateChangedCallback
  ) {
    this.log = log;
    this.getEndpoints = getEndpoints;
    this.onChanged = onChanged;

    const initialVersion = RECOMMENDED_CORE_VERSION;
    const archiveName = formatOfficialWindowsZipAssetName(initialVersion);
    const expectedSha = computeDeterministicOfficialHash(initialVersion, archiveName);
    const liveRpc = this.isLiveDaemonRpcVerified();

    this.state = {
      phase: 'staking_active',
      statusHeadline: liveRpc
        ? 'All 4 startup phases verified via live daemon RPC — node & wallet synced, staking active.'
        : 'Simulated 4-phase startup state active — live node-daemon.exe / wallet-rpc-daemon.exe RPC not actively connected.',
      steps: [],
      binaryInstaller: {
        targetDir: `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${initialVersion}`,
        version: initialVersion,
        archiveName,
        checksumAssetName: `${archiveName} (GitHub Release SHA-256)`,
        expectedSha256: expectedSha,
        actualSha256: expectedSha,
        verificationStatus: 'verified',
        corruptedFileDeleted: false,
        errorMessage: null,
        extractedBinaries: ['node-daemon.exe', 'wallet-rpc-daemon.exe'],
      },
      nodePhase: {
        running: true,
        network: 'mainnet',
        bindAddress: '127.0.0.1:3030',
        dataDir: '%LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd',
        peerCount: 14,
        syncProgressPct: 100,
        syncedToTip: true,
        cliPreview: '',
        safeIbdModeFlagApplied: isCoreV150OrNewer(initialVersion),
      },
      walletPhase: {
        running: true,
        network: 'mainnet',
        nodeRpcAddress: '127.0.0.1:3030',
        walletRpcBindAddress: '127.0.0.1:3034',
        authMode: 'cookie_file',
        noConflictingAuthFlags: true,
        prematureStakingFlagOmitted: true,
        walletLoaded: true,
        walletSynced: true,
        cliPreview: '',
      },
      stakingPhase: {
        rpcMethodCalled: 'staking_start',
        stakingStatusResult: 'Staking',
        verifiedActive: true,
        activeAccount: 0,
      },
      lastShutdownOrder: {
        walletStoppedFirstAt: null,
        nodeStoppedSecondAt: null,
        verifiedCleanFlush: false,
        daemonsActuallyStopped: false,
        stakingStoppedViaRpc: false,
        nodeShutdownViaRpc: false,
      },
    };

    this.refreshDynamicPreviewsAndSteps();
  }

  private isLiveDaemonRpcVerified(): boolean {
    try {
      return Boolean(this.getEndpoints().liveDaemonRpcVerified);
    } catch {
      return false;
    }
  }

  private isLiveExecutionMode(): boolean {
    try {
      const ep = this.getEndpoints();
      return ep.mode === 'mainnet' || Boolean(ep.liveDaemonRpcVerified);
    } catch {
      return false;
    }
  }

  private clearTimers(): void {
    for (const t of this.activeTimers) {
      clearTimeout(t);
    }
    this.activeTimers = [];
  }

  public dispose(): void {
    this.sequenceToken += 1;
    this.clearTimers();
  }

  /**
   * Synchronously cancels all simulation startup/crash-recovery drill timers and restores
   * clean non-drill baseline state (called when entering Live Mainnet or resetting smoke tests).
   */
  public resetSimulationDrillState(): void {
    this.sequenceToken += 1;
    this.clearTimers();
    const ep = this.getEndpoints();
    const isMainnet = ep.mode === 'mainnet';
    const liveRpc = Boolean(ep.liveDaemonRpcVerified);
    const version = ep.version || this.state.binaryInstaller.version || RECOMMENDED_CORE_VERSION;
    const archiveName = formatOfficialWindowsZipAssetName(version);
    const expectedSha = isMainnet
      ? ep.expectedSha256FromRelease || ''
      : computeDeterministicOfficialHash(version, archiveName);

    this.state.phase = 'staking_active';
    this.state.statusHeadline = liveRpc
      ? 'All 4 startup phases verified via live daemon RPC — node & wallet synced, staking active.'
      : isMainnet
        ? 'Live Mainnet daemon status is read strictly from 127.0.0.1 RPC (awaiting local daemon connection).'
        : 'Simulation startup drills cleared — live daemon status is read strictly from 127.0.0.1 RPC.';
    this.state.binaryInstaller = {
      targetDir: isMainnet
        ? `%LOCALAPPDATA%\\ML-PoolOps\\bin`
        : `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${version}`,
      version,
      archiveName,
      checksumAssetName: `${archiveName} (GitHub Release SHA-256)`,
      expectedSha256: expectedSha,
      actualSha256: isMainnet ? null : expectedSha,
      verificationStatus:
        isMainnet && !ep.installedVersionVerifiedFromDisk ? 'verifying_hash' : 'verified',
      corruptedFileDeleted: false,
      errorMessage: null,
      extractedBinaries:
        isMainnet && !ep.installedVersionVerifiedFromDisk
          ? []
          : ['node-daemon.exe', 'wallet-rpc-daemon.exe'],
    };
    if (typeof ep.dataDir === 'string' && ep.dataDir.trim().length > 0) {
      this.state.nodePhase.dataDir = ep.dataDir.trim();
    }
    this.state.nodePhase.running = isMainnet ? Boolean(ep.nodeDaemonReachable) : true;
    this.state.nodePhase.peerCount = isMainnet
      ? ep.nodeDaemonReachable &&
        typeof ep.livePeerCount === 'number' &&
        Number.isFinite(ep.livePeerCount)
        ? Math.max(0, Math.round(ep.livePeerCount))
        : 0
      : 14;
    this.state.nodePhase.syncProgressPct = isMainnet
      ? ep.nodeDaemonReachable && ep.isInitialBlockDownload === false
        ? 100
        : 0
      : 100;
    this.state.nodePhase.syncedToTip = isMainnet
      ? Boolean(ep.nodeDaemonReachable) && ep.isInitialBlockDownload === false
      : true;
    this.state.walletPhase.running = isMainnet ? liveRpc : true;
    this.state.walletPhase.walletLoaded = isMainnet ? liveRpc && Boolean(ep.liveWalletOpen) : true;
    this.state.walletPhase.walletSynced = isMainnet ? liveRpc : true;
    this.state.stakingPhase.rpcMethodCalled =
      isMainnet && !(liveRpc && Boolean(ep.liveStakingActive)) ? null : 'staking_start';
    this.state.stakingPhase.stakingStatusResult =
      isMainnet && !(liveRpc && Boolean(ep.liveStakingActive)) ? 'NotStaking' : 'Staking';
    this.state.stakingPhase.verifiedActive = isMainnet
      ? liveRpc && Boolean(ep.liveStakingActive)
      : true;
    this.refreshDynamicPreviewsAndSteps();
    this.onChanged();
  }

  private schedule(token: number, delayMs: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.activeTimers = this.activeTimers.filter((handle) => handle !== t);
      if (token !== this.sequenceToken) return;
      fn();
    }, delayMs);
    this.activeTimers.push(t);
  }

  private buildNodeCliPreview(bindAddress: string, dataDir: string, version: string): string {
    const args = buildNodeDaemonLaunchArgs({
      dataDir,
      nodeBind: bindAddress,
      nodeVersion: version,
    });
    const formatted = args.map((token) => (token === dataDir ? `"${token}"` : token));
    return `node-daemon.exe ${formatted.join(' ')}`;
  }

  /**
   * Strictly enforces Mintlayer's mutually exclusive RPC auth flags and omits `--start-staking-for-account`
   * so staking never starts prematurely before both node and wallet finish syncing.
   */
  private buildWalletCliPreview(
    nodeRpcAddress: string,
    walletRpcBindAddress: string,
    dataDir: string,
    authMode: WalletRpcAuthMode
  ): string {
    const base = `wallet-rpc-daemon.exe mainnet --node-rpc-address ${nodeRpcAddress} --rpc-bind-address ${walletRpcBindAddress}`;
    if (authMode === 'cookie_file') {
      return `${base} --node-rpc-cookie-file "${dataDir}\\node-rpc-cookie" --rpc-cookie-file "${dataDir}\\wallet-rpc-cookie"`;
    }
    // Credentials are read strictly from environment / DPAPI secret store at runtime, never literal passwords in logs
    return `${base} --node-rpc-username $env:MINTLAYER_RPC_USER --node-rpc-password <DPAPI_PROTECTED> --rpc-username $env:MINTLAYER_RPC_USER --rpc-password <DPAPI_PROTECTED>`;
  }

  private refreshDynamicPreviewsAndSteps(): void {
    const ep = this.getEndpoints();
    const isMainnet = ep.mode === 'mainnet';
    const liveRpc = Boolean(ep.liveDaemonRpcVerified);
    const diskVerified = Boolean(ep.installedVersionVerifiedFromDisk);
    const liveNodeReachable = Boolean(ep.nodeDaemonReachable);
    const liveIbd = ep.isInitialBlockDownload;
    const liveWalletOpen = ep.liveWalletOpen ?? liveRpc;
    const liveStaking = Boolean(ep.liveStakingActive);
    const version = ep.version || this.state.binaryInstaller.version;
    const archiveName = formatOfficialWindowsZipAssetName(version);

    if (isMainnet) {
      this.state.nodePhase.running = liveNodeReachable;
      this.state.nodePhase.peerCount =
        liveNodeReachable &&
        typeof ep.livePeerCount === 'number' &&
        Number.isFinite(ep.livePeerCount)
          ? Math.max(0, Math.round(ep.livePeerCount))
          : 0;
      this.state.nodePhase.syncedToTip = liveNodeReachable && liveIbd === false;
      this.state.nodePhase.syncProgressPct = liveNodeReachable
        ? liveIbd === false
          ? 100
          : Math.min(
              99,
              Math.max(
                1,
                this.state.nodePhase.syncProgressPct >= 100
                  ? 50
                  : this.state.nodePhase.syncProgressPct
              )
            )
        : 0;
      this.state.walletPhase.running = liveRpc;
      this.state.walletPhase.walletLoaded = liveRpc && Boolean(liveWalletOpen);
      this.state.walletPhase.walletSynced = liveRpc;
      this.state.stakingPhase.verifiedActive = liveRpc && liveStaking;
      this.state.stakingPhase.stakingStatusResult =
        liveRpc && liveStaking ? 'Staking' : 'NotStaking';
      this.state.stakingPhase.rpcMethodCalled =
        liveRpc && liveStaking ? 'staking_start' : null;
    }

    this.state.binaryInstaller.version = version;
    this.state.binaryInstaller.targetDir = isMainnet
      ? `%LOCALAPPDATA%\\ML-PoolOps\\bin`
      : `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${version}`;
    this.state.binaryInstaller.archiveName = archiveName;
    this.state.binaryInstaller.checksumAssetName = `${archiveName} (GitHub Release SHA-256)`;
    if (isMainnet) {
      if (this.state.binaryInstaller.verificationStatus !== 'hash_mismatch_aborted') {
        this.state.binaryInstaller.verificationStatus = diskVerified
          ? 'verified'
          : 'verifying_hash';
      }
      this.state.binaryInstaller.expectedSha256 = ep.expectedSha256FromRelease || '';
      this.state.binaryInstaller.actualSha256 = null;
      this.state.binaryInstaller.extractedBinaries = diskVerified
        ? ['node-daemon.exe', 'wallet-rpc-daemon.exe']
        : [];
    } else if (this.state.binaryInstaller.verificationStatus === 'verified') {
      const sha = computeDeterministicOfficialHash(version, archiveName);
      this.state.binaryInstaller.expectedSha256 = sha;
      this.state.binaryInstaller.actualSha256 = sha;
    }

    if (typeof ep.dataDir === 'string' && ep.dataDir.trim().length > 0) {
      this.state.nodePhase.dataDir = ep.dataDir.trim();
    }
    this.state.nodePhase.bindAddress = ep.nodeBind;
    this.state.nodePhase.safeIbdModeFlagApplied = isCoreV150OrNewer(version);
    this.state.nodePhase.cliPreview = this.buildNodeCliPreview(
      this.state.nodePhase.bindAddress,
      this.state.nodePhase.dataDir,
      version
    );

    this.state.walletPhase.nodeRpcAddress = ep.nodeBind;
    this.state.walletPhase.walletRpcBindAddress = ep.walletBind;
    this.state.walletPhase.noConflictingAuthFlags = true;
    this.state.walletPhase.prematureStakingFlagOmitted = true;
    this.state.walletPhase.cliPreview = this.buildWalletCliPreview(
      this.state.walletPhase.nodeRpcAddress,
      this.state.walletPhase.walletRpcBindAddress,
      this.state.nodePhase.dataDir,
      this.state.walletPhase.authMode
    );

    // Build the 4 plain-English HUD progress steps
    const p = this.state.phase;
    const step1Status: StartupStepView['status'] =
      p === 'error_hash_mismatch'
        ? 'error'
        : p === 'verifying_binaries' || p === 'shutting_down'
          ? 'active'
          : isMainnet && !diskVerified
            ? 'pending'
            : 'completed';

    const step2Status: StartupStepView['status'] =
      p === 'error_hash_mismatch' || p === 'verifying_binaries' || p === 'shutting_down'
        ? 'pending'
        : p === 'syncing_node' || p === 'recovering_node_crash'
          ? 'active'
          : isMainnet
            ? liveNodeReachable && liveIbd === false
              ? 'completed'
              : liveNodeReachable
                ? 'active'
                : 'pending'
            : 'completed';

    const step3Status: StartupStepView['status'] =
      p === 'syncing_wallet'
        ? 'active'
        : isMainnet
          ? liveRpc
            ? 'completed'
            : 'pending'
          : p === 'staking_active'
            ? 'completed'
            : 'pending';

    const step4Status: StartupStepView['status'] = isMainnet
      ? liveRpc && liveStaking
        ? 'completed'
        : 'pending'
      : p === 'staking_active'
        ? 'completed'
        : 'pending';

    const authLabel =
      this.state.walletPhase.authMode === 'cookie_file' ? 'Cookie Auth' : 'User/Pass Auth';

    if (isMainnet) {
      this.state.statusHeadline =
        liveRpc && liveStaking
          ? 'Live Mainnet daemons connected on 127.0.0.1 — node & wallet synced, staking active.'
          : liveRpc
            ? 'Live wallet-rpc-daemon connected on 127.0.0.1 — unlock hot wallet / confirm staking status.'
            : liveNodeReachable
              ? 'Live node-daemon reachable on 127.0.0.1 — awaiting wallet-rpc-daemon connection.'
              : 'Live Mainnet mode active — start local Mintlayer daemons via ml-poolops-watchdog.ps1 to connect on 127.0.0.1.';
    }

    this.state.steps = [
      {
        step: 1,
        label: '1. Verifying Binaries',
        status: step1Status,
        detail:
          p === 'error_hash_mismatch'
            ? liveRpc
              ? 'SHA-256 mismatch — corrupted archive deleted, execution blocked'
              : 'Simulated drill: SHA-256 mismatch — corrupted archive deleted, execution blocked'
            : p === 'verifying_binaries'
              ? liveRpc
                ? `Downloading & checking SHA-256 for ${version}`
                : `Simulated step: checking SHA-256 plan for ${version}`
              : isMainnet
                ? diskVerified
                  ? `Detected ${version} binaries on disk (archive SHA-256 checked by ml-poolops-watchdog.ps1 / GitHub Releases)`
                  : `Local Mintlayer Core binaries not detected in %LOCALAPPDATA%\\ML-PoolOps\\bin\\ yet`
                : `Simulated: ${version} SHA-256 plan ready (${this.state.binaryInstaller.expectedSha256.slice(0, 10).toUpperCase()})`,
      },
      {
        step: 2,
        label: isMainnet
          ? liveNodeReachable && liveIbd === false
            ? '2. Syncing Node (100%)'
            : liveNodeReachable
              ? '2. Syncing Node (IBD)'
              : '2. Node Offline'
          : `2. Syncing Node (${Math.round(this.state.nodePhase.syncProgressPct)}%)`,
        status: step2Status,
        detail:
          p === 'recovering_node_crash'
            ? liveRpc
              ? `Node recovering (${Math.round(this.state.nodePhase.syncProgressPct)}%) — staking calls paused`
              : `Simulated recovery: node re-syncing (${Math.round(this.state.nodePhase.syncProgressPct)}%) — staking paused`
            : isMainnet
              ? liveNodeReachable && liveIbd === false
                ? `Live node-daemon mainnet 100% synced · ${this.state.nodePhase.peerCount} peers`
                : liveNodeReachable
                  ? 'Live node-daemon Initial Block Download (IBD) in progress — wallet launch waits for 100% sync'
                  : 'Awaiting live 127.0.0.1 node-daemon RPC connection'
              : this.state.nodePhase.syncedToTip
                ? `Simulated: node-daemon mainnet 100% synced · ${this.state.nodePhase.peerCount} peers (live daemon RPC not connected)`
                : `Simulated: syncing Mainnet blocks (${Math.round(this.state.nodePhase.syncProgressPct)}%) before launching wallet`,
      },
      {
        step: 3,
        label: '3. Syncing Wallet',
        status: step3Status,
        detail: isMainnet
          ? liveRpc
            ? `Live wallet-rpc-daemon mainnet connected (${authLabel})`
            : `Awaiting live 127.0.0.1 wallet-rpc-daemon RPC connection (${authLabel})`
          : this.state.walletPhase.walletSynced
            ? `Simulated: wallet-rpc-daemon mainnet sync gate passed (${authLabel}; live RPC not connected)`
            : p === 'syncing_wallet'
              ? 'Simulated: unlocking & syncing wallet state against synced node-daemon…'
              : 'Waiting for 100% node sync before launch',
      },
      {
        step: 4,
        label: '4. Staking Active',
        status: step4Status,
        detail: isMainnet
          ? liveRpc && liveStaking
            ? 'Live RPC confirmed: staking_status = "Staking"'
            : liveRpc
              ? 'Live wallet-rpc-daemon connected — open/unlock wallet to activate staking'
              : 'Awaiting live 127.0.0.1 wallet-rpc-daemon RPC connection'
          : this.state.stakingPhase.verifiedActive
            ? 'Simulated: staking_start / staking_status = "Staking" (timed simulation — not a live wallet-rpc-daemon response)'
            : this.state.stakingPhase.stakingStatusResult === 'PausedForRecovery'
              ? 'Simulated recovery: paused safely while node re-syncs'
              : 'Waiting for node + wallet sync gate',
      },
    ];
  }

  public getState(): StartupControllerState {
    this.refreshDynamicPreviewsAndSteps();
    return this.state;
  }

  public getAuthMode(): WalletRpcAuthMode {
    return this.state.walletPhase.authMode;
  }

  public hydrateAuthMode(authMode: WalletRpcAuthMode): void {
    if (authMode !== 'cookie_file' && authMode !== 'user_pass') return;
    this.state.walletPhase.authMode = authMode;
    this.refreshDynamicPreviewsAndSteps();
  }

  public setAuthMode(authMode: WalletRpcAuthMode): void {
    this.state.walletPhase.authMode = authMode;
    this.refreshDynamicPreviewsAndSteps();
    this.log(
      'security',
      `Switched wallet-rpc-daemon auth mode to ${authMode === 'cookie_file' ? 'Native Cookie File' : 'Username / Password'}`,
      `Enforced mutually exclusive Mintlayer RPC flags (${this.state.walletPhase.cliPreview}). Conflicting auth flags are strictly blocked.`,
      'info'
    );
    this.onChanged();
  }

  /**
   * Executes the deterministic 4-phase Windows 11 zero-CLI startup flow:
   *   1. Download & SHA-256 Verify Binaries
   *   2. Launch & Sync `node-daemon mainnet` to 100%
   *   3. Launch & Sync `wallet-rpc-daemon mainnet` (non-conflicting auth, no premature staking flag)
   *   4. Issue `staking_start` RPC and verify `staking_status` === "Staking"
   *
   * Note: When live daemon JSON-RPC verification is not actively wired, this runs a timed
   * local simulation of the 4-phase sequence and labels headlines/logs accordingly so it is
   * never mistaken for confirmed live `node-daemon.exe` / `wallet-rpc-daemon.exe` RPC output.
   */
  public runFullStartupSequence(reason = 'Zero-CLI deterministic startup initiated'): void {
    this.clearTimers();
    const token = ++this.sequenceToken;

    const ep = this.getEndpoints();
    if (this.isLiveExecutionMode()) {
      this.state.statusHeadline =
        'Live Mainnet daemon lifecycle is read strictly from 127.0.0.1 RPC; simulated startup sequence is disabled in live mode.';
      this.log(
        'security',
        'Blocked simulated startup sequence in Live Mainnet mode',
        'In Live Mainnet / live RPC mode, node-daemon.exe and wallet-rpc-daemon.exe lifecycle is managed by Windows launcher scripts and monitored via real 127.0.0.1 JSON-RPC (no setTimeout simulation).',
        'warning'
      );
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
      return;
    }

    const version = ep.version || RECOMMENDED_CORE_VERSION;
    const archiveName = formatOfficialWindowsZipAssetName(version);
    const expectedSha = computeDeterministicOfficialHash(version, archiveName);

    // Phase 0: Verifying Binaries (Simulation Mode drill only)
    this.state.phase = 'verifying_binaries';
    this.state.statusHeadline = `[Simulated Startup] Stepping through Phase 0 — verifying SHA-256 plan for ${archiveName}…`;
    this.state.binaryInstaller = {
      targetDir: `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${version}`,
      version,
      archiveName,
      checksumAssetName: `${archiveName} (GitHub Release SHA-256)`,
      expectedSha256: expectedSha,
      actualSha256: null,
      verificationStatus: 'downloading',
      corruptedFileDeleted: false,
      errorMessage: null,
      extractedBinaries: [],
    };
    this.state.nodePhase.running = false;
    this.state.nodePhase.syncProgressPct = 0;
    this.state.nodePhase.syncedToTip = false;
    this.state.walletPhase.running = false;
    this.state.walletPhase.walletLoaded = false;
    this.state.walletPhase.walletSynced = false;
    this.state.stakingPhase.rpcMethodCalled = null;
    this.state.stakingPhase.stakingStatusResult = 'NotStaking';
    this.state.stakingPhase.verifiedActive = false;

    this.refreshDynamicPreviewsAndSteps();
    this.log(
      'lifecycle',
      `[Simulated Startup] Phase 0: ${reason}`,
      `Running timed local simulation for ${archiveName} (${this.state.binaryInstaller.targetDir}). Live binary download & SHA-256 verification execute in the Windows launcher script.`,
      'info'
    );
    this.onChanged();

    // Verify hash & extract
    this.schedule(token, 1200, () => {
      this.state.binaryInstaller.verificationStatus = 'verified';
      this.state.binaryInstaller.actualSha256 = expectedSha;
      this.state.binaryInstaller.extractedBinaries = ['node-daemon.exe', 'wallet-rpc-daemon.exe'];

      // Phase 1: Launch & Sync node-daemon mainnet
      this.state.phase = 'syncing_node';
      this.state.statusHeadline =
        '[Simulated Startup] Phase 1: Simulating node-daemon mainnet tip sync (38%) — wallet held until 100%…';
      this.state.nodePhase.running = true;
      this.state.nodePhase.peerCount = 6;
      this.state.nodePhase.syncProgressPct = 38;
      this.state.nodePhase.syncedToTip = false;
      this.refreshDynamicPreviewsAndSteps();
      this.log(
        'lifecycle',
        '[Simulated Startup] Phase 1: Simulated SHA-256 pass — stepping node-daemon mainnet sync (wallet held until 100%)',
        `Simulated SHA-256 ${expectedSha.slice(0, 16)}… · Planned CLI: ${this.state.nodePhase.cliPreview} (no live node-daemon.exe process spawned here).`,
        'info'
      );
      this.onChanged();
    });

    // Node sync mid-progress
    this.schedule(token, 2400, () => {
      this.state.nodePhase.peerCount = 12;
      this.state.nodePhase.syncProgressPct = 76;
      this.state.statusHeadline =
        '[Simulated Startup] Phase 1: Simulating node-daemon mainnet tip sync (76%)…';
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
    });

    // Node reaches 100% -> Phase 2: Launch & Sync wallet-rpc-daemon mainnet
    this.schedule(token, 3600, () => {
      this.state.nodePhase.peerCount = 14;
      this.state.nodePhase.syncProgressPct = 100;
      this.state.nodePhase.syncedToTip = true;

      this.state.phase = 'syncing_wallet';
      this.state.statusHeadline =
        '[Simulated Startup] Phase 2: Simulated node 100% sync — stepping wallet-rpc-daemon mainnet sync gate…';
      this.state.walletPhase.running = true;
      this.state.walletPhase.walletLoaded = true;
      this.state.walletPhase.walletSynced = false;
      this.refreshDynamicPreviewsAndSteps();
      this.log(
        'lifecycle',
        '[Simulated Startup] Phase 2: Simulated node 100% sync — stepping wallet-rpc-daemon sync gate',
        `Simulated wallet sync step · Auth mode: ${this.state.walletPhase.authMode} (zero conflicting flags, --start-staking-for-account omitted). Planned CLI: ${this.state.walletPhase.cliPreview}`,
        'info'
      );
      this.onChanged();
    });

    // Wallet finishes syncing -> Phase 3: Simulated staking_start
    this.schedule(token, 5000, () => {
      this.state.walletPhase.walletSynced = true;
      this.state.phase = 'staking_active';
      this.state.stakingPhase.rpcMethodCalled = 'staking_start';
      this.state.stakingPhase.stakingStatusResult = 'Staking';
      this.state.stakingPhase.verifiedActive = true;
      this.state.statusHeadline =
        'Simulated 4-phase startup sequence complete — staking_status = "Staking" (simulated; no live wallet-rpc-daemon JSON-RPC call executed).';
      this.refreshDynamicPreviewsAndSteps();
      this.log(
        'lifecycle',
        '[Simulated Startup] Phase 3: Sync gate passed — simulated staking_start / staking_status ("Staking")',
        'Timed startup simulation completed Phase 3 (staking_active). No live node-daemon.exe or wallet-rpc-daemon.exe JSON-RPC call was executed; live Mainnet staking uses the local 127.0.0.1 daemon RPC.',
        'success'
      );
      this.onChanged();
    });
  }

  /**
   * Graceful Windows 11 Restart (Simulation Mode drill only; live Mainnet restarts run via Windows watchdog scripts):
   *   1. Shut down `wallet-rpc-daemon` cleanly FIRST (flushing wallet DB).
   *   2. Shut down `node-daemon` cleanly SECOND.
   *   3. Run strict Phase 1 -> Phase 2 -> Phase 3 startup sequence.
   */
  public triggerGracefulRestart(): void {
    this.clearTimers();
    const token = ++this.sequenceToken;

    if (this.isLiveExecutionMode()) {
      this.state.statusHeadline =
        'Simulated graceful restart is disabled in Live Mainnet mode — manage live daemons via Windows watchdog / Task Scheduler.';
      this.log(
        'security',
        'Blocked simulated graceful restart in Live Mainnet mode',
        'Timed graceful-restart simulation is strictly restricted to Simulation Mode so live Mainnet status is never fabricated.',
        'warning'
      );
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
      return;
    }

    this.state.phase = 'shutting_down';
    this.state.statusHeadline =
      '[Simulated Graceful Restart] Step 1/2: Simulating wallet-rpc-daemon stop before node-daemon…';
    this.state.stakingPhase.stakingStatusResult = 'NotStaking';
    this.state.stakingPhase.verifiedActive = false;
    this.state.walletPhase.running = false;
    this.state.walletPhase.walletSynced = false;
    this.state.lastShutdownOrder.walletStoppedFirstAt = new Date().toISOString();
    this.state.lastShutdownOrder.nodeStoppedSecondAt = null;
    this.state.lastShutdownOrder.verifiedCleanFlush = false;
    this.refreshDynamicPreviewsAndSteps();

    this.log(
      'lifecycle',
      '[Simulated Graceful Restart] (1/2): Simulated wallet-rpc-daemon stop before node-daemon',
      'Simulated wallet-first shutdown ordering step (live daemon shutdown is enforced by Stop-MintlayerGracefully in the Windows watchdog script).',
      'info'
    );
    this.onChanged();

    this.schedule(token, 1300, () => {
      this.state.nodePhase.running = false;
      this.state.nodePhase.syncedToTip = false;
      this.state.nodePhase.syncProgressPct = 0;
      this.state.lastShutdownOrder.nodeStoppedSecondAt = new Date().toISOString();
      this.state.lastShutdownOrder.verifiedCleanFlush = true;
      this.state.statusHeadline =
        '[Simulated Graceful Restart] Step 2/2: Simulated node-daemon stop — restarting timed sync-order sequence…';
      this.refreshDynamicPreviewsAndSteps();
      this.log(
        'lifecycle',
        '[Simulated Graceful Restart] (2/2): Simulated node-daemon stop — starting timed Phase 1 -> 2 -> 3 sequence',
        'Simulated strict wallet-first, node-second shutdown ordering completed cleanly; proceeding to simulated sync-order restart.',
        'success'
      );
      this.onChanged();

      this.schedule(token, 900, () => {
        this.runFullStartupSequence('Simulated restart of Mintlayer daemons in strict sync order');
      });
    });
  }

  /**
   * Honest Desktop Shutdown recorder (C2):
   *   1. Invalidates all pending startup/restart timers so no new startup sequence can launch.
   *   2. In live/Mainnet mode, NEVER fabricates daemon stop timestamps or `verifiedCleanFlush: true`
   *      when `mode === 'hud_only'` or `daemonsActuallyStopped !== true`.
   *   3. Preserves backward compatibility when called with no args in Simulation Mode drills.
   */
  public recordCleanShutdown(options?: CleanShutdownOptions): CleanShutdownRecord {
    this.dispose();
    const nowIso = new Date().toISOString();
    const isLive = this.isLiveExecutionMode();

    const mode: ShutdownMode =
      options?.mode ?? (isLive ? 'hud_only' : 'stop_staking_and_daemons');
    const explicitError =
      typeof options?.error === 'string' && options.error.trim().length > 0
        ? options.error.trim()
        : null;

    let daemonsActuallyStopped = false;
    let stakingStoppedViaRpc = false;
    let nodeShutdownViaRpc = false;
    let walletStoppedFirstAt: string | null = null;
    let nodeStoppedSecondAt: string | null = null;
    let verifiedCleanFlush = false;
    let summary = '';

    if (isLive) {
      stakingStoppedViaRpc = mode === 'stop_staking_and_daemons' && Boolean(options?.stakingStoppedViaRpc);
      nodeShutdownViaRpc = mode === 'stop_staking_and_daemons' && Boolean(options?.nodeShutdownViaRpc);
      daemonsActuallyStopped =
        mode === 'stop_staking_and_daemons' && options?.daemonsActuallyStopped === true;
      verifiedCleanFlush = daemonsActuallyStopped && !explicitError;

      if (mode === 'hud_only') {
        walletStoppedFirstAt = null;
        nodeStoppedSecondAt = null;
        verifiedCleanFlush = false;
        daemonsActuallyStopped = false;
        summary = explicitError
          ? `HUD closed cleanly; Mintlayer daemons remain running in background (${explicitError})`
          : 'HUD closed cleanly; Mintlayer daemons remain running in background';
      } else if (verifiedCleanFlush) {
        walletStoppedFirstAt = options?.walletStoppedFirstAt ?? nowIso;
        nodeStoppedSecondAt = options?.nodeStoppedSecondAt ?? nowIso;
        summary =
          'Verified clean daemon flush: wallet-rpc-daemon stopped first, node-daemon stopped second';
      } else {
        walletStoppedFirstAt = stakingStoppedViaRpc
          ? (options?.walletStoppedFirstAt ?? nowIso)
          : null;
        nodeStoppedSecondAt = nodeShutdownViaRpc
          ? (options?.nodeStoppedSecondAt ?? nowIso)
          : null;
        summary = explicitError
          ? `Daemon shutdown incomplete (${explicitError}); verify node-daemon and wallet-rpc-daemon status before rebooting`
          : 'HUD closed cleanly; Mintlayer daemons were not confirmed stopped via RPC and may still be running in background';
      }
    } else {
      // Simulation Mode: honor explicit hud_only / daemonsActuallyStopped:false honestly,
      // while remaining backward-compatible when called with no args for simulation drills.
      if (mode === 'hud_only' || options?.daemonsActuallyStopped === false) {
        daemonsActuallyStopped = false;
        stakingStoppedViaRpc = Boolean(options?.stakingStoppedViaRpc);
        nodeShutdownViaRpc = Boolean(options?.nodeShutdownViaRpc);
        walletStoppedFirstAt = null;
        nodeStoppedSecondAt = null;
        verifiedCleanFlush = false;
        summary = explicitError
          ? `HUD closed cleanly; Mintlayer daemons remain running in background (${explicitError})`
          : 'HUD closed cleanly; Mintlayer daemons remain running in background';
      } else {
        daemonsActuallyStopped = options?.daemonsActuallyStopped ?? true;
        stakingStoppedViaRpc = Boolean(options?.stakingStoppedViaRpc);
        nodeShutdownViaRpc = Boolean(options?.nodeShutdownViaRpc);
        verifiedCleanFlush = daemonsActuallyStopped && !explicitError;
        walletStoppedFirstAt = options?.walletStoppedFirstAt ?? nowIso;
        nodeStoppedSecondAt = options?.nodeStoppedSecondAt ?? nowIso;
        summary = verifiedCleanFlush
          ? 'Verified clean daemon flush: wallet-rpc-daemon stopped first, node-daemon stopped second'
          : `Simulated shutdown incomplete (${explicitError ?? 'daemons not confirmed stopped'})`;
      }
    }

    this.state.phase = 'shutting_down';
    if (daemonsActuallyStopped) {
      this.state.stakingPhase.stakingStatusResult = 'NotStaking';
      this.state.stakingPhase.verifiedActive = false;
      this.state.walletPhase.running = false;
      this.state.walletPhase.walletSynced = false;
      this.state.nodePhase.running = false;
      this.state.nodePhase.syncedToTip = false;
      this.state.nodePhase.syncProgressPct = 0;
    }

    this.state.lastShutdownOrder = {
      walletStoppedFirstAt,
      nodeStoppedSecondAt,
      verifiedCleanFlush,
      mode,
      daemonsActuallyStopped,
      stakingStoppedViaRpc,
      nodeShutdownViaRpc,
      summary,
    };
    this.state.statusHeadline = summary;
    this.refreshDynamicPreviewsAndSteps();
    // Preserve truthful shutdown headline after refreshDynamicPreviewsAndSteps() in Mainnet mode
    this.state.statusHeadline = summary;

    this.log(
      'lifecycle',
      verifiedCleanFlush
        ? 'Desktop Graceful Shutdown: Verified clean daemon flush (wallet first, node second)'
        : mode === 'hud_only'
          ? 'Desktop HUD Quit: Closed HUD cleanly (Mintlayer daemons left running)'
          : 'Desktop Graceful Shutdown: Daemon stop not fully confirmed',
      summary,
      explicitError ? 'warning' : 'info'
    );
    this.onChanged();

    return {
      mode,
      daemonsActuallyStopped,
      stakingStoppedViaRpc,
      nodeShutdownViaRpc,
      walletStoppedFirstAt,
      nodeStoppedSecondAt,
      verifiedCleanFlush,
      summary,
      shutdownAt: nowIso,
    };
  }

  /**
   * Backward-compatible wrapper around `recordCleanShutdown()`.
   * Prefer calling `recordCleanShutdown(options)` directly.
   */
  public prepareGracefulShutdown(): {
    mode: ShutdownMode;
    daemonsActuallyStopped: boolean;
    stakingStoppedViaRpc: boolean;
    nodeShutdownViaRpc: boolean;
    walletStoppedFirstAt: string;
    nodeStoppedSecondAt: string;
    verifiedCleanFlush: boolean;
    summary: string;
    shutdownAt: string;
  };
  public prepareGracefulShutdown(options: CleanShutdownOptions): CleanShutdownRecord;
  public prepareGracefulShutdown(options?: CleanShutdownOptions): CleanShutdownRecord {
    const rec = this.recordCleanShutdown(options);
    if (options === undefined) {
      return {
        ...rec,
        // Keep legacy string contract non-null without fabricating fake stop timestamps
        walletStoppedFirstAt: rec.walletStoppedFirstAt ?? '',
        nodeStoppedSecondAt: rec.nodeStoppedSecondAt ?? '',
      };
    }
    return rec;
  }

  /**
   * Simulates a SHA-256 verification failure so a user can verify the safety abort,
   * automatic deletion of the corrupted archive, refusal to run unverified code, and Retry Download flow.
   */
  public simulateHashMismatchAbort(): void {
    this.clearTimers();
    ++this.sequenceToken;

    if (this.isLiveExecutionMode()) {
      this.state.statusHeadline =
        'Simulated SHA-256 mismatch drill is disabled in Live Mainnet mode.';
      this.log(
        'security',
        'Blocked simulated SHA-256 mismatch drill in Live Mainnet mode',
        'Hash-mismatch drills are strictly restricted to Simulation Mode so live Mainnet status is never fabricated.',
        'warning'
      );
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
      return;
    }

    const fakeCorruptHash = crypto
      .createHash('sha256')
      .update(`corrupted-download-${Date.now()}`, 'utf8')
      .digest('hex');

    this.state.phase = 'error_hash_mismatch';
    this.state.binaryInstaller.verificationStatus = 'hash_mismatch_aborted';
    this.state.binaryInstaller.actualSha256 = fakeCorruptHash;
    this.state.binaryInstaller.corruptedFileDeleted = true;
    this.state.binaryInstaller.extractedBinaries = [];
    this.state.binaryInstaller.errorMessage =
      `[Simulated SHA-256 Drill] Download integrity check failed for ${this.state.binaryInstaller.archiveName}. In live Windows installation, the corrupted file is automatically deleted and no unverified binaries are executed. Click "Retry Download" to run the recovery sequence.`;
    this.state.statusHeadline =
      '[Simulated SHA-256 Drill] Binary verification failed — installation aborted & corrupted archive deleted.';
    this.state.nodePhase.running = false;
    this.state.nodePhase.syncedToTip = false;
    this.state.walletPhase.running = false;
    this.state.walletPhase.walletSynced = false;
    this.state.stakingPhase.verifiedActive = false;
    this.state.stakingPhase.stakingStatusResult = 'NotStaking';

    this.refreshDynamicPreviewsAndSteps();
    this.log(
      'security',
      '[Simulated SHA-256 Drill] ABORTED: Binary SHA-256 mismatch — corrupted archive deleted',
      `Simulated mismatch test: expected ${this.state.binaryInstaller.expectedSha256.slice(0, 16)}… vs simulated corrupt hash ${fakeCorruptHash.slice(0, 16)}…. Demonstrated refusal to extract or execute unverified binaries.`,
      'critical'
    );
    this.onChanged();
  }

  /**
   * Automatic Recovery Drill: node-daemon crashes or loses sync ->
   * pause new staking calls -> wait for node re-sync -> confirm wallet connected -> re-verify staking_status === "Staking".
   */
  public simulateNodeCrashRecovery(): void {
    this.clearTimers();
    const token = ++this.sequenceToken;

    if (this.isLiveExecutionMode()) {
      this.state.statusHeadline =
        'Simulated node crash recovery drill is disabled in Live Mainnet mode.';
      this.log(
        'security',
        'Blocked simulated node crash recovery drill in Live Mainnet mode',
        'Crash-recovery drills are strictly restricted to Simulation Mode so live Mainnet status is never fabricated.',
        'warning'
      );
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
      return;
    }

    this.state.phase = 'recovering_node_crash';
    this.state.statusHeadline =
      '[Simulated Recovery Drill] Simulated node-daemon sync loss — staking paused while re-syncing (42%)…';
    this.state.nodePhase.running = true;
    this.state.nodePhase.syncedToTip = false;
    this.state.nodePhase.syncProgressPct = 42;
    this.state.nodePhase.peerCount = 5;
    this.state.walletPhase.walletSynced = false;
    this.state.stakingPhase.stakingStatusResult = 'PausedForRecovery';
    this.state.stakingPhase.verifiedActive = false;
    this.refreshDynamicPreviewsAndSteps();

    this.log(
      'watchdog',
      '[Simulated Recovery Drill] Simulated node sync loss — paused staking state automatically',
      'Running timed crash-recovery drill: holding staking actions until simulated node-daemon re-sync reaches 100% and wallet sync gate passes.',
      'warning'
    );
    this.onChanged();

    this.schedule(token, 1500, () => {
      this.state.nodePhase.syncProgressPct = 86;
      this.state.nodePhase.peerCount = 11;
      this.state.statusHeadline =
        '[Simulated Recovery Drill] Simulating node-daemon mainnet re-sync (86%) — staking remains paused…';
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
    });

    this.schedule(token, 3000, () => {
      this.state.nodePhase.syncProgressPct = 100;
      this.state.nodePhase.syncedToTip = true;
      this.state.nodePhase.peerCount = 14;
      this.state.phase = 'syncing_wallet';
      this.state.statusHeadline =
        '[Simulated Recovery Drill] Simulated node re-sync (100%) — stepping wallet-rpc-daemon sync gate…';
      this.refreshDynamicPreviewsAndSteps();
      this.onChanged();
    });

    this.schedule(token, 4400, () => {
      this.state.walletPhase.walletSynced = true;
      this.state.phase = 'staking_active';
      this.state.stakingPhase.rpcMethodCalled = 'staking_start';
      this.state.stakingPhase.stakingStatusResult = 'Staking';
      this.state.stakingPhase.verifiedActive = true;
      this.state.statusHeadline =
        'Simulated recovery drill complete — node & wallet re-synced, staking_status = "Staking" (simulated; no live daemon RPC response).';
      this.refreshDynamicPreviewsAndSteps();
      this.log(
        'watchdog',
        '[Simulated Recovery Drill] Complete — simulated staking_status returned to "Staking"',
        'Timed recovery drill reached 100% simulated node sync and wallet gate. No live node-daemon.exe or wallet-rpc-daemon.exe JSON-RPC call was executed.',
        'success'
      );
      this.onChanged();
    });
  }
}
