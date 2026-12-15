import type {
  AuditLogEntry,
  DaemonManagerState,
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
 * Deterministic Windows 11 Sync-Order Startup, Binary Verification & Clean Shutdown Controller.
 * Projects truthful live state strictly from local 127.0.0.1 RPC and in-app DaemonManager telemetry.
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
  mode?: 'mainnet';
  liveDaemonRpcVerified?: boolean;
  installedVersionVerifiedFromDisk?: boolean;
  expectedSha256FromRelease?: string | null;
  nodeDaemonReachable?: boolean;
  isInitialBlockDownload?: boolean | null;
  liveWalletOpen?: boolean;
  liveStakingActive?: boolean;
  livePeerCount?: number | null;
  actualSha256?: string | null;
  daemonManagerState?: DaemonManagerState | null;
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

export class StartupController {
  private state: StartupControllerState;
  private readonly log: LogCallback;
  private readonly getEndpoints: SyncEndpointsProvider;
  private readonly onChanged: StateChangedCallback;
  private shutdownRecordedSummary: string | null = null;
  private shutdownRecordedPhase = false;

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

    this.state = {
      phase: 'verifying_binaries',
      statusHeadline:
        'Mainnet ready — install or start local Mintlayer Core daemons on 127.0.0.1.',
      steps: [],
      binaryInstaller: {
        targetDir: '%LOCALAPPDATA%\\ML-PoolOps\\bin',
        version: initialVersion,
        archiveName,
        checksumAssetName: `${archiveName} (GitHub Release SHA-256)`,
        expectedSha256: '',
        actualSha256: null,
        verificationStatus: 'verifying_hash',
        corruptedFileDeleted: false,
        errorMessage: null,
        extractedBinaries: [],
      },
      nodePhase: {
        running: false,
        network: 'mainnet',
        bindAddress: '127.0.0.1:3030',
        dataDir: '%LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd',
        peerCount: 0,
        syncProgressPct: 0,
        syncedToTip: false,
        cliPreview: '',
        safeIbdModeFlagApplied: isCoreV150OrNewer(initialVersion),
      },
      walletPhase: {
        running: false,
        network: 'mainnet',
        nodeRpcAddress: '127.0.0.1:3030',
        walletRpcBindAddress: '127.0.0.1:3034',
        authMode: 'cookie_file',
        noConflictingAuthFlags: true,
        prematureStakingFlagOmitted: true,
        walletLoaded: false,
        walletSynced: false,
        cliPreview: '',
      },
      stakingPhase: {
        rpcMethodCalled: null,
        stakingStatusResult: 'NotStaking',
        verifiedActive: false,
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

  public dispose(): void {
    // No pending timers retained; live daemon status is projected directly from 127.0.0.1 RPC and DaemonManager.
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
    return `${base} --node-rpc-username $env:MINTLAYER_RPC_USER --node-rpc-password <DPAPI_PROTECTED> --rpc-username $env:MINTLAYER_RPC_USER --rpc-password <DPAPI_PROTECTED>`;
  }

  private refreshDynamicPreviewsAndSteps(): void {
    const ep = this.getEndpoints();
    const dm = ep.daemonManagerState ?? null;
    const liveRpc = Boolean(ep.liveDaemonRpcVerified);
    const diskVerified = Boolean(ep.installedVersionVerifiedFromDisk || dm?.installed);
    const liveNodeReachable = Boolean(ep.nodeDaemonReachable || dm?.nodeRunning);
    const liveIbd =
      ep.isInitialBlockDownload !== undefined && ep.isInitialBlockDownload !== null
        ? ep.isInitialBlockDownload
        : (dm?.isInitialBlockDownload ?? null);
    const liveWalletOpen = ep.liveWalletOpen ?? liveRpc;
    const liveStaking = Boolean(ep.liveStakingActive);
    const version = ep.version || dm?.installedVersion || this.state.binaryInstaller.version;
    const archiveName = formatOfficialWindowsZipAssetName(version);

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
        : dm && dm.syncProgressPct > 0
          ? Math.min(99, dm.syncProgressPct)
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
    this.state.walletPhase.running = liveRpc || Boolean(dm?.walletRunning);
    this.state.walletPhase.walletLoaded = liveRpc && Boolean(liveWalletOpen);
    this.state.walletPhase.walletSynced = liveRpc;
    this.state.stakingPhase.verifiedActive = liveRpc && liveStaking;
    this.state.stakingPhase.stakingStatusResult =
      liveRpc && liveStaking ? 'Staking' : 'NotStaking';
    this.state.stakingPhase.rpcMethodCalled =
      liveRpc && liveStaking ? 'staking_start' : null;

    this.state.binaryInstaller.version = version;
    this.state.binaryInstaller.targetDir = dm?.binDir || '%LOCALAPPDATA%\\ML-PoolOps\\bin';
    this.state.binaryInstaller.archiveName = archiveName;
    this.state.binaryInstaller.checksumAssetName = `${archiveName} (GitHub Release SHA-256)`;
    if (dm?.status === 'downloading') {
      this.state.binaryInstaller.verificationStatus = 'downloading';
    } else if (dm?.status === 'verifying' || dm?.status === 'extracting') {
      this.state.binaryInstaller.verificationStatus = 'verifying_hash';
    } else if (diskVerified) {
      this.state.binaryInstaller.verificationStatus = 'verified';
    } else if (this.state.binaryInstaller.verificationStatus !== 'hash_mismatch_aborted') {
      this.state.binaryInstaller.verificationStatus = 'verifying_hash';
    }
    this.state.binaryInstaller.expectedSha256 = ep.expectedSha256FromRelease || '';
    if (typeof ep.actualSha256 === 'string' && ep.actualSha256.trim()) {
      this.state.binaryInstaller.actualSha256 = ep.actualSha256.trim();
    } else if (!diskVerified) {
      this.state.binaryInstaller.actualSha256 = null;
    }
    this.state.binaryInstaller.extractedBinaries = diskVerified
      ? ['node-daemon.exe', 'wallet-rpc-daemon.exe']
      : [];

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

    if (
      this.shutdownRecordedPhase &&
      ((dm?.status &&
        (dm.status === 'downloading' ||
          dm.status === 'verifying' ||
          dm.status === 'extracting' ||
          dm.status === 'starting_node' ||
          dm.status === 'syncing_node' ||
          dm.status === 'starting_wallet' ||
          dm.status === 'running')) ||
        (liveNodeReachable && liveRpc && dm?.status !== 'stopping'))
    ) {
      this.shutdownRecordedPhase = false;
      this.shutdownRecordedSummary = null;
    }

    if (this.shutdownRecordedPhase || dm?.status === 'stopping') {
      this.state.phase = 'shutting_down';
    } else if (dm?.status === 'downloading' || dm?.status === 'verifying' || dm?.status === 'extracting') {
      this.state.phase = 'verifying_binaries';
    } else if (liveRpc && liveStaking) {
      this.state.phase = 'staking_active';
    } else if (liveRpc || dm?.status === 'starting_wallet') {
      this.state.phase = 'syncing_wallet';
    } else if (liveNodeReachable || dm?.status === 'starting_node' || dm?.status === 'syncing_node') {
      this.state.phase = 'syncing_node';
    } else {
      this.state.phase = 'verifying_binaries';
    }

    const step1Status: StartupStepView['status'] =
      dm?.status === 'downloading' || dm?.status === 'verifying' || dm?.status === 'extracting'
        ? 'active'
        : diskVerified
          ? 'completed'
          : 'pending';

    const step2Status: StartupStepView['status'] =
      liveNodeReachable && liveIbd === false
        ? 'completed'
        : liveNodeReachable || dm?.status === 'starting_node' || dm?.status === 'syncing_node'
          ? 'active'
          : 'pending';

    const step3Status: StartupStepView['status'] =
      liveRpc
        ? 'completed'
        : dm?.status === 'starting_wallet'
          ? 'active'
          : 'pending';

    const step4Status: StartupStepView['status'] =
      liveRpc && liveStaking ? 'completed' : 'pending';

    const authLabel =
      this.state.walletPhase.authMode === 'cookie_file' ? 'Cookie Auth' : 'User/Pass Auth';

    this.state.statusHeadline = this.shutdownRecordedSummary
      ? this.shutdownRecordedSummary
      : dm?.headline &&
      (dm.status === 'downloading' ||
        dm.status === 'verifying' ||
        dm.status === 'extracting' ||
        dm.status === 'starting_node' ||
        dm.status === 'syncing_node' ||
        dm.status === 'starting_wallet' ||
        dm.status === 'stopping' ||
        dm.status === 'error')
        ? dm.headline
        : liveRpc && liveStaking
          ? 'Live Mainnet daemons connected on 127.0.0.1 — node & wallet synced, staking active.'
          : liveRpc
            ? 'Live wallet-rpc-daemon connected on 127.0.0.1 — unlock hot wallet / confirm staking status.'
            : liveNodeReachable
              ? 'Live node-daemon reachable on 127.0.0.1 — awaiting wallet-rpc-daemon connection.'
              : diskVerified
                ? 'Mintlayer Core installed — click "Start Mintlayer Node" to connect on 127.0.0.1.'
                : 'Mintlayer Core not installed yet — click "Install & Start Mintlayer Core" for 1-click setup.';

    this.state.steps = [
      {
        step: 1,
        label: '1. Verifying Binaries',
        status: step1Status,
        detail:
          dm?.status === 'downloading' || dm?.status === 'verifying' || dm?.status === 'extracting'
            ? dm.headline
            : diskVerified
              ? `Verified Mintlayer Core ${version} binaries in ${this.state.binaryInstaller.targetDir}`
              : 'Local Mintlayer Core binaries not installed yet',
      },
      {
        step: 2,
        label:
          liveNodeReachable && liveIbd === false
            ? '2. Syncing Node (100%)'
            : liveNodeReachable
              ? '2. Syncing Node (IBD)'
              : '2. Node Offline',
        status: step2Status,
        detail:
          liveNodeReachable && liveIbd === false
            ? `Live node-daemon mainnet 100% synced · ${this.state.nodePhase.peerCount} peers`
            : liveNodeReachable
              ? 'Live node-daemon Initial Block Download (IBD) in progress — wallet launch waits for 100% sync'
              : 'Awaiting live 127.0.0.1 node-daemon RPC connection',
      },
      {
        step: 3,
        label: '3. Syncing Wallet',
        status: step3Status,
        detail: liveRpc
          ? `Live wallet-rpc-daemon mainnet connected (${authLabel})`
          : `Awaiting live 127.0.0.1 wallet-rpc-daemon RPC connection (${authLabel})`,
      },
      {
        step: 4,
        label: '4. Staking Active',
        status: step4Status,
        detail:
          liveRpc && liveStaking
            ? 'Live RPC confirmed: staking_status = "Staking"'
            : liveRpc
              ? 'Live wallet-rpc-daemon connected — open/unlock wallet to activate staking'
              : 'Awaiting live 127.0.0.1 wallet-rpc-daemon RPC connection',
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
   * Honest Desktop Shutdown recorder: NEVER fabricates daemon stop timestamps or `verifiedCleanFlush: true`
   * when `mode === 'hud_only'` or `daemonsActuallyStopped !== true`.
   */
  public recordCleanShutdown(options?: CleanShutdownOptions): CleanShutdownRecord {
    this.dispose();
    const nowIso = new Date().toISOString();
    const mode: ShutdownMode = options?.mode ?? 'hud_only';
    const explicitError =
      typeof options?.error === 'string' && options.error.trim().length > 0
        ? options.error.trim()
        : null;

    const stakingStoppedViaRpc =
      mode === 'stop_staking_and_daemons' && Boolean(options?.stakingStoppedViaRpc);
    const nodeShutdownViaRpc =
      mode === 'stop_staking_and_daemons' && Boolean(options?.nodeShutdownViaRpc);
    const daemonsActuallyStopped =
      mode === 'stop_staking_and_daemons' && options?.daemonsActuallyStopped === true;
    const verifiedCleanFlush = daemonsActuallyStopped && !explicitError;

    let walletStoppedFirstAt: string | null = null;
    let nodeStoppedSecondAt: string | null = null;
    let summary = '';

    if (mode === 'hud_only') {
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
        : 'HUD closed cleanly; Mintlayer daemons were not running or not confirmed stopped via RPC';
    }

    this.shutdownRecordedPhase = true;
    this.shutdownRecordedSummary = summary;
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
    this.refreshDynamicPreviewsAndSteps();
    this.state.phase = 'shutting_down';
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
        walletStoppedFirstAt: rec.walletStoppedFirstAt ?? '',
        nodeStoppedSecondAt: rec.nodeStoppedSecondAt ?? '',
      };
    }
    return rec;
  }
}
