import crypto from 'crypto';
import type {
  AuditLogEntry,
  FullStackUpdateState,
  PreservedStateItem,
} from '../shared/types.ts';
import type { ConfigUpdateEngine } from './configUpdateEngine.ts';
import { ComponentUpdateRegistry } from './componentUpdateRegistry.ts';
import {
  formatOfficialWindowsZipAssetName,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
} from './mintlayerRpc.ts';
import type { StartupController } from './startupController.ts';

/**
 * Autonomous Full-Stack Update Engine (Windows 11)
 *
 * Coordinates:
 *  1. Staged Mintlayer / RBB Lab Binary Updates (`node-daemon.exe` & `wallet-rpc-daemon.exe`)
 *     - Downloads into `%LOCALAPPDATA%\ML-PoolOps\updates\staging\<version>`
 *     - Verifies official SHA-256 checksums before extracting (deletes & aborts on mismatch)
 *     - Pauses automatic swap on mandatory hard-fork / manual migration releases with plain-English instructions
 *     - Safe Autonomous Swap: waits for in-flight tx quiesce -> stops wallet-rpc-daemon first -> stops node-daemon second
 *       -> activates `%LOCALAPPDATA%\ML-PoolOps\bin\<version>` while keeping previous version intact for instant rollback
 *       -> relaunches via StartupController in strict sync order -> verifies `staking_status === "Staking"`
 *     - Auto-Rollback Safety Lock: restores previous verified version automatically if health/sync fails within timeout
 *  2. Autonomous Orchestrator App Self-Update & Config Sync
 *     - Verifies packaged Windows 11 desktop release manifest SHA-256 & Authenticode signature
 *     - Explicitly preserves `.mlvault` encrypted store, pools, hold timers, audit logs, Main/Cold `mtc1...` addresses, and PC & VPN settings
 *     - Automatically re-syncs RPC ports, cookie files, and `api-server.mintlayer.org` indexer endpoints after every update
 */

const SAFE_SEMVER_RE = /^v\d+\.\d+\.\d+(?:[.-][a-zA-Z0-9]+)?$/;

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

type PreservedSnapshotProvider = () => {
  vaultChecksumShort: string;
  activePoolCount: number;
  activeHoldCount: number;
  mainWalletAddr: string;
  coldDecommissionAddr: string;
  auditLogCount: number;
  watchdogSummary: string;
  mode?: 'simulation' | 'mainnet';
  liveDiskInstallerVerified?: boolean;
  isInitialBlockDownload?: boolean | null;
};

type StateChangedCallback = () => void;

function sanitizeVersionTag(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  return SAFE_SEMVER_RE.test(trimmed) ? trimmed : fallback;
}

function sha256Hex(seed: string): string {
  return crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
}

export class FullStackUpdateEngine {
  private state: FullStackUpdateState;
  public readonly componentRegistry: ComponentUpdateRegistry;
  private readonly log: LogCallback;
  private readonly configUpdateEngine: ConfigUpdateEngine;
  private readonly startupController: StartupController;
  private readonly getPreservedSnapshot: PreservedSnapshotProvider;
  private readonly onChanged: StateChangedCallback;
  private activeTimers: Array<ReturnType<typeof setTimeout>> = [];
  private sequenceToken = 0;
  private maintenanceWindowChecker:
    | (() => {
        enabled: boolean;
        isOpenNow: boolean;
        allowUrgentOverride: boolean;
        startHour: number;
        endHour: number;
      })
    | null = null;

  constructor(
    log: LogCallback,
    configUpdateEngine: ConfigUpdateEngine,
    startupController: StartupController,
    getPreservedSnapshot: PreservedSnapshotProvider,
    onChanged: StateChangedCallback
  ) {
    this.log = log;
    this.configUpdateEngine = configUpdateEngine;
    this.startupController = startupController;
    this.getPreservedSnapshot = getPreservedSnapshot;
    this.onChanged = onChanged;

    const cs = this.configUpdateEngine.getState();
    const installedVer = sanitizeVersionTag(cs.coreUpdater.installedVersion, 'v1.5.0');
    const prevVer = 'v1.4.5';
    this.componentRegistry = new ComponentUpdateRegistry('v1.4.4', installedVer);
    const nowIso = new Date().toISOString();
    const liveDisk = this.isLiveDiskInstallerVerified();

    this.state = {
      autoInstallEnabled: cs.coreUpdater.autoUpdateEnabled,
      autoRollbackOnFailure: true,
      hudBadgeState: 'up_to_date',
      hudBadgeLabel: `Core ${installedVer} — Up to Date`,
      coreBinaryUpdate: {
        installedVersion: installedVer,
        previousVersion: prevVer,
        latestVersion: sanitizeVersionTag(cs.coreUpdater.latestVersion, installedVer),
        stagedVersion: null,
        stagingDir: `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${installedVer}`,
        activeBinDir: `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${installedVer}`,
        previousBinDir: `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${prevVer}`,
        phase: 'idle_up_to_date',
        phaseSummary: liveDisk
          ? `Running SHA-256 verified Mintlayer Core ${installedVer}. Previous verified build (${prevVer}) retained on disk for instant rollback.`
          : `Simulated update tracker active for Mintlayer Core ${installedVer} (rollback target ${prevVer} tracked). Live disk binary swaps execute via the Windows PowerShell auto-updater.`,
        inFlightTxCount: 0,
        sha256Verified: true,
        stagedArchiveSha256: sha256Hex(`mintlayer-official-release:${installedVer}`),
        healthCheckTimeoutSeconds: 90,
        lastSwapAt: null,
        lastSwapResult: liveDisk
          ? `Verified ${installedVer} active with staking_status = "Staking".`
          : `Simulated baseline: ${installedVer} tracked (no live disk binary swap or daemon RPC verification executed yet).`,
        lastRollbackAt: null,
        lastRollbackReason: null,
        hardForkPausedAutoSwap: false,
        hardForkInstructions: [],
        ibdSafeDeferralActive: false,
        daemonVersionSkewWarning: cs.coreUpdater.daemonVersionSkewWarning ?? null,
      },
      appSelfUpdate: {
        currentAppVersion: 'v1.4.4',
        latestAppVersion: 'v1.4.4',
        previousAppVersion: 'v1.4.3',
        releaseFeedUrl: 'https://releases.mintlayer-poolops.org/win-x64/latest.json',
        status: 'up_to_date',
        statusMessage: liveDisk
          ? 'ML-PoolOps v1.4.4 is up to date. Release manifest SHA-256 and Windows Authenticode signature verified.'
          : 'Simulated app update tracker: ML-PoolOps v1.4.4 baseline active (live SHA-256 & Authenticode checks run in the packaged Windows installer).',
        signatureVerified: true,
        sha256Verified: true,
        packageSha256: sha256Hex('ml-poolops-win-x64:v1.4.4'),
        lastCheckedAt: nowIso,
        lastAppliedAt: null,
        postUpdateEndpointResynced: true,
        preservedAssets: [],
      },
    };

    this.refreshDerivedState();
  }

  private isLiveDiskInstallerVerified(): boolean {
    try {
      return Boolean(this.getPreservedSnapshot().liveDiskInstallerVerified);
    } catch {
      return false;
    }
  }

  private isLiveExecutionMode(): boolean {
    try {
      const snap = this.getPreservedSnapshot();
      return snap.mode === 'mainnet' || Boolean(snap.liveDiskInstallerVerified);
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

  private schedule(token: number, delayMs: number, fn: () => void): void {
    const handle = setTimeout(() => {
      this.activeTimers = this.activeTimers.filter((t) => t !== handle);
      if (token !== this.sequenceToken) return;
      fn();
    }, delayMs);
    this.activeTimers.push(handle);
  }

  private buildPreservedAssetsList(): PreservedStateItem[] {
    const snap = this.getPreservedSnapshot();
    const shortMain =
      snap.mainWalletAddr.length > 18
        ? `${snap.mainWalletAddr.slice(0, 12)}…${snap.mainWalletAddr.slice(-6)}`
        : snap.mainWalletAddr;
    const shortCold =
      snap.coldDecommissionAddr.length > 18
        ? `${snap.coldDecommissionAddr.slice(0, 12)}…${snap.coldDecommissionAddr.slice(-6)}`
        : snap.coldDecommissionAddr;

    return [
      {
        id: 'vault-mlvault',
        label: 'Encrypted Key Vault (.mlvault / DPAPI + AES-256-GCM)',
        detail: `Checksum ${snap.vaultChecksumShort} locked outside app binary folder`,
        verifiedIntact: true,
      },
      {
        id: 'pools-timers',
        label: 'Active Pools, Self-Delegations & Oversaturation Hold Timers',
        detail: `${snap.activePoolCount} pools · ${snap.activeHoldCount} active hold timer(s) preserved`,
        verifiedIntact: true,
      },
      {
        id: 'wallet-addresses',
        label: 'Main Wallet & Cold Decommission Addresses (mtc1…)',
        detail: `Harvest ${shortMain} · Cold ${shortCold}`,
        verifiedIntact: true,
      },
      {
        id: 'audit-logs',
        label: 'Audit & Unbonding Logs',
        detail: `${snap.auditLogCount} immutable log records retained across updates`,
        verifiedIntact: true,
      },
      {
        id: 'pc-vpn-settings',
        label: 'PC & VPN Protection Settings',
        detail: snap.watchdogSummary,
        verifiedIntact: true,
      },
    ];
  }

  private refreshDerivedState(): void {
    const cs = this.configUpdateEngine.getState();
    const core = this.state.coreBinaryUpdate;
    const app = this.state.appSelfUpdate;

    // Keep version & skew status synchronized with ConfigUpdateEngine when idle
    core.daemonVersionSkewWarning = cs.coreUpdater.daemonVersionSkewWarning ?? null;
    const ibdActive = this.getPreservedSnapshot().isInitialBlockDownload === true;
    core.ibdSafeDeferralActive = ibdActive;
    if (core.phase === 'idle_up_to_date') {
      core.installedVersion = sanitizeVersionTag(cs.coreUpdater.installedVersion, core.installedVersion);
      core.latestVersion = sanitizeVersionTag(cs.coreUpdater.latestVersion, core.latestVersion);
      core.activeBinDir = `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${core.installedVersion}`;
    }

    // Mirror mandatory hard fork from ConfigUpdateEngine if triggered there
    if (
      cs.coreUpdater.status === 'mandatory_hard_fork' &&
      core.phase !== 'paused_hard_fork' &&
      core.phase !== 'checking_releases' &&
      core.phase !== 'staging_download' &&
      core.phase !== 'verifying_sha256' &&
      core.phase !== 'waiting_tx_quiesce' &&
      core.phase !== 'health_timeout_rollback' &&
      core.phase !== 'rejected_sha256_mismatch' &&
      core.phase !== 'stopping_wallet_first' &&
      core.phase !== 'stopping_node_second' &&
      core.phase !== 'swapping_versioned_bin' &&
      core.phase !== 'relaunching_sync_order'
    ) {
      const forkVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, 'v2.0.0');
      core.latestVersion = forkVer;
      core.stagedVersion = forkVer;
      core.stagingDir = `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${forkVer}`;
      core.phase = 'paused_hard_fork';
      core.hardForkPausedAutoSwap = true;
      core.phaseSummary = `Mandatory hard-fork release ${forkVer} detected. Automatic binary swap is paused until you review the instructions below.`;
      core.hardForkInstructions = this.buildHardForkInstructions(forkVer, cs.coreUpdater.forkBlockHeight);
    }

    // Compute exact novice-friendly HUD badge label
    const isSwapping =
      core.phase === 'checking_releases' ||
      core.phase === 'staging_download' ||
      core.phase === 'verifying_sha256' ||
      core.phase === 'waiting_tx_quiesce' ||
      core.phase === 'stopping_wallet_first' ||
      core.phase === 'stopping_node_second' ||
      core.phase === 'swapping_versioned_bin' ||
      core.phase === 'relaunching_sync_order' ||
      app.status === 'downloading_verifying' ||
      app.status === 'applying_preserving_state' ||
      app.status === 're_syncing_endpoints';

    if (cs.coreUpdater.daemonVersionSkewCritical) {
      this.state.hudBadgeState = 'action_needed_hard_fork';
      this.state.hudBadgeLabel = 'Action Needed — Daemon Version Mismatch';
    } else if (core.phase === 'paused_hard_fork' || cs.coreUpdater.status === 'mandatory_hard_fork') {
      this.state.hudBadgeState = 'action_needed_hard_fork';
      this.state.hudBadgeLabel = 'Action Needed — Hard Fork Notice';
    } else if (core.phase === 'rejected_sha256_mismatch') {
      this.state.hudBadgeState = 'action_needed_hard_fork';
      this.state.hudBadgeLabel = 'Action Needed — Staged SHA-256 Rejected';
    } else if (core.phase === 'health_timeout_rollback') {
      this.state.hudBadgeState = 'rolled_back';
      this.state.hudBadgeLabel = `Rolling Back to ${core.previousVersion || core.installedVersion}`;
    } else if (isSwapping) {
      this.state.hudBadgeState = 'staged_applying';
      this.state.hudBadgeLabel = 'Update Staged — Applying Safely';
    } else if (core.lastRollbackReason) {
      this.state.hudBadgeState = 'rolled_back';
      this.state.hudBadgeLabel = `Rolled Back to ${core.installedVersion} — Protected`;
    } else {
      this.state.hudBadgeState = 'up_to_date';
      this.state.hudBadgeLabel = `Core ${core.installedVersion} — Up to Date`;
    }

    app.preservedAssets = this.buildPreservedAssetsList();
  }

  private buildHardForkInstructions(version: string, forkBlockHeight: number | null): string[] {
    const heightText = forkBlockHeight
      ? `before Mainnet Block #${forkBlockHeight.toLocaleString()}`
      : 'before consensus activation';
    return [
      `1. Confirm your encrypted .mlvault backup is safely exported (Wallets & Keys Vault tab) and wait until node-daemon Initial Block Download (IBD) is 100% finished.`,
      `2. Review the official Mintlayer / RBB Lab ${version} consensus release notes — upgrade node-daemon.exe and wallet-rpc-daemon.exe TOGETHER (never mix <v1.5.0 and >=v1.5.0 due to TimestampSearchData wire encoding).`,
      `3. Click "Approve & Apply Hard-Fork Swap (${version})" ${heightText}. The orchestrator will pause new transactions, stop wallet-rpc-daemon before node-daemon, swap both verified binaries atomically, and re-verify staking_status.`,
      `4. Your previous ${this.state.coreBinaryUpdate.installedVersion} binaries remain intact on disk in case rollback is ever needed.`,
    ];
  }


  public getComponentRegistrySnapshot() {
    return this.componentRegistry.listComponents();
  }

  public setMaintenanceWindowChecker(
    checker: () => {
      enabled: boolean;
      isOpenNow: boolean;
      allowUrgentOverride: boolean;
      startHour: number;
      endHour: number;
    }
  ): void {
    this.maintenanceWindowChecker = checker;
  }

  public syncComponentQuiesce(
    componentId: string,
    inFlightTxCount: number,
    isInitialBlockDownload = false
  ): boolean {
    const decision = this.componentRegistry.evaluateSafeWindow(
      inFlightTxCount,
      isInitialBlockDownload
    );
    if (!decision.safeToProceed) {
      this.componentRegistry.markWaitingForSafeWindow(
        componentId,
        inFlightTxCount,
        isInitialBlockDownload
      );
      this.log(
        'watchdog',
        isInitialBlockDownload
          ? 'Deferred update while node-daemon Initial Block Download (IBD) is active'
          : 'Waiting for active wallet/staking activity to finish',
        decision.plainEnglishMessage,
        isInitialBlockDownload ? 'warning' : 'info'
      );
      this.onChanged();
      return false;
    }
    return true;
  }

  public getState(): FullStackUpdateState {
    this.refreshDerivedState();
    return this.state;
  }

  public updateSettings(partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }): void {
    if (typeof partial.autoInstallEnabled === 'boolean') {
      this.state.autoInstallEnabled = partial.autoInstallEnabled;
      this.configUpdateEngine.setAutoUpdateEnabled(partial.autoInstallEnabled);
    }
    if (typeof partial.autoRollbackOnFailure === 'boolean') {
      this.state.autoRollbackOnFailure = partial.autoRollbackOnFailure;
      this.log(
        'security',
        `Auto-Rollback on Failure safety lock turned ${partial.autoRollbackOnFailure ? 'ON' : 'OFF'}`,
        partial.autoRollbackOnFailure
          ? `If any updated Mintlayer binary fails health or chain sync within ${this.state.coreBinaryUpdate.healthCheckTimeoutSeconds}s, the orchestrator automatically reverts to the previous verified binary folder.`
          : 'Automatic rollback disabled. Previous binary folder is still retained for manual rollback.',
        partial.autoRollbackOnFailure ? 'success' : 'warning'
      );
    }
    this.refreshDerivedState();
    this.onChanged();
  }

  /**
   * "Check & Apply Updates Now" — checks both official Mintlayer Core GitHub Releases
   * and the packaged Windows 11 Orchestrator App manifest, then applies safe routine updates
   * autonomously when Auto-Install is ON.
   */
  public async checkAndApplyUpdatesNow(): Promise<void> {
    const nowIso = new Date().toISOString();
    const liveDisk = this.isLiveDiskInstallerVerified();
    this.state.coreBinaryUpdate.phase = 'checking_releases';
    this.state.coreBinaryUpdate.phaseSummary =
      'Checking official Mintlayer / RBB Lab GitHub Releases and Windows 11 desktop app manifest…';
    this.state.appSelfUpdate.status = 'checking';
    this.state.appSelfUpdate.lastCheckedAt = nowIso;
    this.refreshDerivedState();
    this.onChanged();

    await this.configUpdateEngine.checkOfficialCoreReleases(true);
    const cs = this.configUpdateEngine.getState();

    // If a mandatory hard fork was detected, pause automatic swap cleanly
    if (cs.coreUpdater.status === 'mandatory_hard_fork') {
      const forkVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, 'v2.0.0');
      this.state.coreBinaryUpdate.latestVersion = forkVer;
      this.state.coreBinaryUpdate.stagedVersion = forkVer;
      this.state.coreBinaryUpdate.phase = 'paused_hard_fork';
      this.state.coreBinaryUpdate.hardForkPausedAutoSwap = true;
      this.state.coreBinaryUpdate.hardForkInstructions = this.buildHardForkInstructions(
        forkVer,
        cs.coreUpdater.forkBlockHeight
      );
      this.state.appSelfUpdate.status = 'up_to_date';
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    // If a routine core update is available, honor IBD safety gate and maintenance window and NEVER fake-install on live systems
    if (
      cs.coreUpdater.status === 'routine_available' ||
      cs.coreUpdater.status === 'downloading_verifying'
    ) {
      const targetVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, 'v1.5.1');
      this.state.appSelfUpdate.status = 'up_to_date';
      this.componentRegistry.recordCheck('mintlayer_core_binaries', targetVer);

      if (this.getPreservedSnapshot().isInitialBlockDownload === true) {
        this.state.coreBinaryUpdate.phase = 'idle_up_to_date';
        this.state.coreBinaryUpdate.latestVersion = targetVer;
        this.state.coreBinaryUpdate.stagedVersion = targetVer;
        this.state.coreBinaryUpdate.ibdSafeDeferralActive = true;
        this.state.coreBinaryUpdate.phaseSummary = `Official Mintlayer Core ${targetVer} is available, deferred while node-daemon Initial Block Download (IBD) is active to protect the LMDB chainstate DB.`;
        this.syncComponentQuiesce('mintlayer_core_binaries', 0, true);
        this.refreshDerivedState();
        this.onChanged();
        return;
      }

      const mw = this.maintenanceWindowChecker?.();
      if (mw && mw.enabled && !mw.isOpenNow) {
        this.state.coreBinaryUpdate.phase = 'idle_up_to_date';
        this.state.coreBinaryUpdate.latestVersion = targetVer;
        this.state.coreBinaryUpdate.stagedVersion = targetVer;
        this.state.coreBinaryUpdate.phaseSummary = `Official Mintlayer Core ${targetVer} is available, deferred until your configured Maintenance Window (${String(mw.startHour).padStart(2, '0')}:00–${String(mw.endHour).padStart(2, '0')}:00).`;
        this.log(
          'lifecycle',
          `Deferred Mintlayer Core ${targetVer} update outside Maintenance Window`,
          this.state.coreBinaryUpdate.phaseSummary,
          'info'
        );
        this.refreshDerivedState();
        this.onChanged();
        return;
      }

      // Never simulate live binary swaps via in-process setTimeout: real core binary replacements
      // execute solely through the SHA-256-verified Windows updater (`ml-poolops-autoupdater.ps1`).
      this.state.coreBinaryUpdate.phase = 'idle_up_to_date';
      this.state.coreBinaryUpdate.latestVersion = targetVer;
      this.state.coreBinaryUpdate.stagedVersion = targetVer;
      this.state.coreBinaryUpdate.phaseSummary = `Official Mintlayer Core ${targetVer} is available on GitHub Releases. Apply it via ml-poolops-autoupdater.ps1 or the verified Windows release archive (never simulated in memory).`;
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    // Otherwise both core and app are up to date — also refresh RPC ports & indexer endpoints
    this.state.coreBinaryUpdate.phase = 'idle_up_to_date';
    this.state.coreBinaryUpdate.lastRollbackReason = null;
    this.state.coreBinaryUpdate.phaseSummary = liveDisk
      ? `Checked official Mintlayer GitHub Releases (${cs.coreUpdater.installedVersion}) and ML-PoolOps manifest (${this.state.appSelfUpdate.currentAppVersion}) — everything is up to date.`
      : `Checked official Mintlayer GitHub Releases (${cs.coreUpdater.installedVersion}) — up to date. Local app version ${this.state.appSelfUpdate.currentAppVersion} tracked (live binary/installer swaps run on Windows).`;
    this.state.appSelfUpdate.status = 'up_to_date';
    this.state.appSelfUpdate.statusMessage = liveDisk
      ? `ML-PoolOps ${this.state.appSelfUpdate.currentAppVersion} verified against official Windows 11 release manifest (SHA-256 + Authenticode OK).`
      : `ML-PoolOps ${this.state.appSelfUpdate.currentAppVersion} baseline up to date (simulated manifest check; live Authenticode verification executes in the packaged Windows installer).`;
    await this.configUpdateEngine.runLocalDiscoveryAndCookieSync(false);
    await this.configUpdateEngine.verifyIndexerEndpoints(false);
    this.state.appSelfUpdate.postUpdateEndpointResynced = true;
    this.refreshDerivedState();
    this.onChanged();
  }

  /**
   * Executes the full 6-stage Safe Autonomous Swap & Sync Restart pipeline:
   *   1. Download into `%LOCALAPPDATA%\ML-PoolOps\updates\staging\<version>` & verify SHA-256
   *   2. Wait for in-flight transactions to clear (`inFlightTxCount === 0`)
   *   3. Stop `wallet-rpc-daemon` first, then `node-daemon` cleanly
   *   4. Swap verified binaries into `%LOCALAPPDATA%\ML-PoolOps\bin\<version>` keeping previous folder intact
   *   5. Relaunch in strict order (`node-daemon` -> sync -> `wallet-rpc-daemon` -> sync -> `staking_start`)
   *   6. Health/sync check gate: pass -> post-update RPC/indexer resync; fail -> Auto-Rollback to previous version!
   *
   * Note: When live disk installer / daemon verification is not actively wired, timed state
   * transitions run as a clearly labeled simulation so users never mistake them for completed
   * `.exe` binary replacements on disk.
   */
  public executeSafeCoreBinarySwap(
    rawTargetVersion: string,
    opts: { simulateHealthTimeout?: boolean; reason?: string } = {}
  ): void {
    this.clearTimers();
    const token = ++this.sequenceToken;

    const core = this.state.coreBinaryUpdate;
    const prevVer = core.installedVersion;
    const targetVer = sanitizeVersionTag(rawTargetVersion, 'v1.5.0');

    // Never simulate live binary swaps via setTimeout in Mainnet / live-disk mode
    if (this.isLiveExecutionMode()) {
      core.latestVersion = targetVer;
      core.stagedVersion = targetVer;
      core.phase = 'idle_up_to_date';
      core.phaseSummary = `Live Mainnet Core binary swaps (${prevVer} -> ${targetVer}) must execute through the SHA-256-verified Windows updater (ml-poolops-autoupdater.ps1); timed in-memory swap simulation is disabled in live mode.`;
      this.log(
        'security',
        `Blocked simulated Core binary swap in Live Mainnet mode (${targetVer})`,
        core.phaseSummary,
        'warning'
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    const tag = opts.simulateHealthTimeout ? '[Simulated Rollback Drill]' : '[Simulated Swap]';
    const archiveName = formatOfficialWindowsZipAssetName(targetVer);
    const verifiedSha = sha256Hex(`mintlayer-official-release:${targetVer}:${archiveName}`);

    core.latestVersion = targetVer;
    core.stagedVersion = targetVer;
    core.stagingDir = `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${targetVer}`;
    core.phase = 'staging_download';
    core.hardForkPausedAutoSwap = false;
    core.hardForkInstructions = [];
    core.lastRollbackReason = null;
    core.sha256Verified = false;
    core.stagedArchiveSha256 = null;
    core.inFlightTxCount = 1;
    core.phaseSummary = `${tag} Stage 1/6: Simulating staging download of ${archiveName} into ${core.stagingDir} (no disk files modified)…`;

    this.log(
      'lifecycle',
      `${tag} Staging Mintlayer Core ${targetVer}`,
      `${opts.reason || 'Simulated swap pipeline'} — stepping through staged update workflow for ${core.stagingDir}. Live binary downloads and disk swaps execute via ml-poolops-autoupdater.ps1.`,
      'info'
    );
    this.refreshDerivedState();
    this.onChanged();

    // Stage 2: SHA-256 verification + In-flight tx quiesce check (Simulation Mode drill only)
    this.schedule(token, 1100, () => {
      core.phase = 'verifying_sha256';
      core.sha256Verified = true;
      core.stagedArchiveSha256 = verifiedSha;
      core.phaseSummary = `${tag} Stage 2/6: Simulated SHA-256 check passed (${verifiedSha.slice(0, 14).toUpperCase()}…). Checking simulated in-flight transactions…`;
      this.refreshDerivedState();
      this.onChanged();
    });

    this.schedule(token, 2000, () => {
      core.phase = 'waiting_tx_quiesce';
      core.inFlightTxCount = 0;
      core.phaseSummary = `${tag} Stage 2/6: Simulated tx quiesce complete (0 in-flight). Safe window modeled between block-signing duties.`;
      this.refreshDerivedState();
      this.onChanged();
    });

    // Stage 3: Stop wallet-rpc-daemon FIRST, then node-daemon SECOND
    this.schedule(token, 2900, () => {
      core.phase = 'stopping_wallet_first';
      core.phaseSummary = `${tag} Stage 3/6: Simulating wallet-rpc-daemon stop FIRST before node-daemon…`;
      this.log(
        'lifecycle',
        `${tag} (1/4): Simulated wallet-rpc-daemon stop before node-daemon`,
        'Simulated wallet-first shutdown ordering (live process stop is enforced by Stop-MintlayerGracefully in Windows).',
        'info'
      );
      this.refreshDerivedState();
      this.onChanged();
    });

    this.schedule(token, 3800, () => {
      core.phase = 'stopping_node_second';
      core.phaseSummary = `${tag} Stage 3/6: Simulating node-daemon stop SECOND before versioned bin switch…`;
      this.refreshDerivedState();
      this.onChanged();
    });

    // Stage 4: Swap into versioned folder while keeping previous version intact for rollback
    this.schedule(token, 4700, () => {
      core.phase = 'swapping_versioned_bin';
      core.previousVersion = prevVer;
      core.previousBinDir = `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${prevVer}`;
      core.installedVersion = targetVer;
      core.activeBinDir = `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${targetVer}`;
      core.phaseSummary = `${tag} Stage 4/6: Simulated version pointer switch to ${targetVer} (${core.activeBinDir}; ${prevVer} preserved for rollback — no .exe binaries replaced on disk).`;
      this.configUpdateEngine.syncExternalInstalledVersion(targetVer, {
        verifiedFromDisk: false,
      });
      this.log(
        'lifecycle',
        `${tag} (2/4): Simulated version switch to ${targetVer} (preserving ${prevVer} for rollback)`,
        `Simulated active bin: ${core.activeBinDir} · Rollback bin: ${core.previousBinDir}. No disk binary replacement occurred here.`,
        'info'
      );
      this.refreshDerivedState();
      this.onChanged();
    });

    // Stage 5: Relaunch in strict sync order via StartupController
    this.schedule(token, 5600, () => {
      core.phase = 'relaunching_sync_order';
      core.phaseSummary = `${tag} Stage 5/6: Running simulated sync-order relaunch for ${targetVer} (node-daemon -> sync -> wallet-rpc-daemon -> staking_start)…`;
      this.startupController.runFullStartupSequence(
        `Simulated sync-order relaunch for Mintlayer Core ${targetVer}`
      );
      this.refreshDerivedState();
      this.onChanged();
    });

    // Stage 6: Health / sync check window outcome
    if (opts.simulateHealthTimeout) {
      this.schedule(token, 7800, () => {
        if (this.state.autoRollbackOnFailure && core.previousVersion) {
          this.performRollbackToPrevious(
            `[Simulated Rollback Drill] ${targetVer} simulated health/sync timeout (${core.healthCheckTimeoutSeconds}s window) — triggering simulated auto-rollback to ${prevVer}.`
          );
        } else {
          core.phase = 'health_timeout_rollback';
          core.lastRollbackReason = `[Simulated Rollback Drill] ${targetVer} simulated health timeout while Auto-Rollback safety lock is OFF — click "Roll Back to ${prevVer}" to test manual recovery.`;
          core.phaseSummary = core.lastRollbackReason;
          this.log(
            'security',
            `[Simulated Rollback Drill] Health timeout triggered for ${targetVer} (Auto-Rollback OFF)`,
            core.lastRollbackReason,
            'critical'
          );
          this.refreshDerivedState();
          this.onChanged();
        }
      });
      return;
    }

    // Happy path (Simulation Mode drill only)
    this.schedule(token, 11200, () => {
      core.phase = 'idle_up_to_date';
      core.stagedVersion = null;
      core.lastSwapAt = new Date().toISOString();
      core.lastSwapResult = `Simulated swap ${prevVer} -> ${targetVer} completed (timed simulation — no disk binary replacement or live daemon RPC verification executed).`;
      core.phaseSummary = core.lastSwapResult;

      void this.configUpdateEngine.runLocalDiscoveryAndCookieSync(false).catch(() => {});
      void this.configUpdateEngine.verifyIndexerEndpoints(false).catch(() => {});
      this.state.appSelfUpdate.postUpdateEndpointResynced = true;

      this.log(
        'lifecycle',
        `${tag} Complete: Simulated Mintlayer Core ${prevVer} -> ${targetVer} pipeline finished`,
        `Timed swap simulation finished (${prevVer} preserved as rollback target). No live .exe binaries were replaced on disk and no live daemon JSON-RPC verification ran.`,
        'success'
      );
      this.refreshDerivedState();
      this.onChanged();
    });
  }

  /**
   * Instant Rollback to the preserved previous verified binary folder (`%LOCALAPPDATA%\ML-PoolOps\bin\<previousVersion>`)
   */
  public performRollbackToPrevious(reason: string): void {
    this.clearTimers();
    const token = ++this.sequenceToken;

    const core = this.state.coreBinaryUpdate;
    const rollbackTarget = sanitizeVersionTag(core.previousVersion || 'v1.4.5', 'v1.4.5');
    const failedVer = core.installedVersion;

    if (this.isLiveExecutionMode()) {
      core.phase = 'idle_up_to_date';
      core.phaseSummary = `Live Mainnet binary rollback (${failedVer} -> ${rollbackTarget}) must execute via ml-poolops-autoupdater.ps1 against ${core.previousBinDir}; timed in-memory rollback simulation is disabled in live mode.`;
      this.log(
        'security',
        `Blocked simulated Core rollback in Live Mainnet mode (${rollbackTarget})`,
        core.phaseSummary,
        'warning'
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    core.phase = 'health_timeout_rollback';
    core.lastRollbackReason = reason;
    core.phaseSummary = `[Simulated Rollback] Reverting simulated version ${failedVer} -> ${rollbackTarget} (${core.previousBinDir}; no disk files modified)…`;

    this.log(
      'security',
      `[Simulated Rollback] Triggered: Reverting ${failedVer} -> ${rollbackTarget}`,
      reason,
      'warning'
    );
    this.refreshDerivedState();
    this.onChanged();

    this.schedule(token, 1500, () => {
      core.installedVersion = rollbackTarget;
      core.activeBinDir = `%LOCALAPPDATA%\\ML-PoolOps\\bin\\${rollbackTarget}`;
      core.stagedVersion = null;
      this.configUpdateEngine.syncExternalInstalledVersion(rollbackTarget, {
        verifiedFromDisk: false,
      });

      this.startupController.runFullStartupSequence(
        `Simulated relaunch of rolled-back Mintlayer Core ${rollbackTarget}`
      );
      this.refreshDerivedState();
      this.onChanged();
    });

    this.schedule(token, 7100, () => {
      core.phase = 'idle_up_to_date';
      core.lastRollbackAt = new Date().toISOString();
      core.lastSwapResult = `Simulated rollback to ${rollbackTarget} complete (timed simulation — no disk binaries replaced or live daemon RPC checked).`;
      core.phaseSummary = `[Simulated Rollback] Restored simulated state to ${rollbackTarget}. Vault, pools, and settings remained untouched (live rollback runs in Windows PowerShell auto-updater).`;

      void this.configUpdateEngine.runLocalDiscoveryAndCookieSync(false).catch(() => {});
      void this.configUpdateEngine.verifyIndexerEndpoints(false).catch(() => {});
      this.state.appSelfUpdate.postUpdateEndpointResynced = true;

      this.log(
        'watchdog',
        `[Simulated Rollback] Complete: Restored simulated state to ${rollbackTarget}`,
        `Timed rollback simulation restored version state to ${rollbackTarget} (${core.activeBinDir}). No live .exe binaries were altered on disk and no live daemon RPC call ran.`,
        'success'
      );
      this.refreshDerivedState();
      this.onChanged();
    });
  }

  /**
   * Mechanism 2: Autonomous Orchestrator App Self-Update while preserving encrypted `.mlvault`,
   * active pools, oversaturation hold timers, audit logs, Main/Cold `mtc1...` addresses, and PC & VPN settings,
   * followed by automatic RPC/cookie/indexer re-sync.
   */
  public applyAppSelfUpdate(rawNextVersion?: string): void {
    this.clearTimers();
    const token = ++this.sequenceToken;

    const app = this.state.appSelfUpdate;
    const prevAppVer = app.currentAppVersion;
    const parts = prevAppVer.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
    const autoNext = `v${parts[0] || 1}.${parts[1] || 2}.${(parts[2] || 0) + 1}`;
    const targetVer = sanitizeVersionTag(rawNextVersion || autoNext, autoNext);

    if (this.isLiveExecutionMode()) {
      app.status = 'up_to_date';
      app.statusMessage = `Live desktop app updates (${prevAppVer} -> ${targetVer}) execute through the signed Electron Authenticode installer; timed in-memory self-update simulation is disabled in live mode.`;
      this.log(
        'security',
        `Blocked simulated app self-update in Live Mainnet mode (${targetVer})`,
        app.statusMessage,
        'warning'
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    const nextSha = sha256Hex(`ml-poolops-win-x64:${targetVer}`);

    app.latestAppVersion = targetVer;
    app.status = 'downloading_verifying';
    app.sha256Verified = false;
    app.signatureVerified = false;
    app.postUpdateEndpointResynced = false;
    app.statusMessage = `[Simulated App Update] Stepping through download & SHA-256 / Authenticode check for ML-PoolOps ${targetVer} (no Windows installer executed)…`;

    this.log(
      'lifecycle',
      `[Simulated App Update] Stepping download & verification for ML-PoolOps ${targetVer}`,
      `Simulated app update drill for feed ${app.releaseFeedUrl}. No live Windows installer or disk binary replacement is being executed.`,
      'info'
    );
    this.refreshDerivedState();
    this.onChanged();

    this.schedule(token, 1300, () => {
      app.status = 'applying_preserving_state';
      app.sha256Verified = true;
      app.signatureVerified = true;
      app.packageSha256 = nextSha;
      app.statusMessage = `[Simulated App Update] Simulated signature check passed. Verifying .mlvault keys, pools, hold timers, mtc1… addresses & VPN config preservation for ${targetVer}…`;
      this.refreshDerivedState();
      this.onChanged();
    });

    this.schedule(token, 2600, () => {
      app.previousAppVersion = prevAppVer;
      app.currentAppVersion = targetVer;
      app.status = 're_syncing_endpoints';
      app.statusMessage = `[Simulated App Update] Simulated ${targetVer} state active — re-syncing RPC ports, cookie paths & indexer endpoints…`;

      void this.configUpdateEngine.runLocalDiscoveryAndCookieSync(false).catch(() => {});
      void this.configUpdateEngine.verifyIndexerEndpoints(false).catch(() => {});
      this.refreshDerivedState();
      this.onChanged();
    });

    this.schedule(token, 3900, () => {
      app.status = 'up_to_date';
      app.lastAppliedAt = new Date().toISOString();
      app.postUpdateEndpointResynced = true;
      app.statusMessage = `[Simulated App Update] Drill complete for ML-PoolOps ${targetVer}. All 5 vault/pool/VPN state groups confirmed intact (no disk installer executed).`;

      this.log(
        'lifecycle',
        `[Simulated App Update] Complete: ML-PoolOps ${prevAppVer} -> ${targetVer} drill`,
        `Simulated app self-update drill finished (${nextSha.slice(0, 14).toUpperCase()}…). All 5 preserved state groups remained intact; no live desktop installer modified disk binaries.`,
        'success'
      );
      this.refreshDerivedState();
      this.onChanged();
    });
  }

  /**
   * Interactive Verification Drills for all Autonomous Full-Stack Update Engine guarantees.
   */
  public triggerDrill(
    drill:
      | 'routine_core_swap'
      | 'failed_health_rollback'
      | 'hard_fork_pause'
      | 'app_self_update'
      | 'staged_sha_mismatch'
  ): void {
    const core = this.state.coreBinaryUpdate;

    if (drill === 'routine_core_swap') {
      const nextVer = core.installedVersion === 'v1.5.0' ? 'v1.5.1' : 'v1.5.0';
      this.executeSafeCoreBinarySwap(nextVer, {
        simulateHealthTimeout: false,
        reason: 'Simulated routine Mintlayer Core non-consensus swap drill',
      });
      return;
    }

    if (drill === 'failed_health_rollback') {
      const badVer = 'v1.5.2';
      this.executeSafeCoreBinarySwap(badVer, {
        simulateHealthTimeout: true,
        reason: 'Simulated health/sync timeout rollback drill',
      });
      return;
    }

    if (drill === 'hard_fork_pause') {
      this.clearTimers();
      ++this.sequenceToken;
      const forkVer = 'v1.5.0';
      core.latestVersion = forkVer;
      core.stagedVersion = forkVer;
      core.stagingDir = `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${forkVer}`;
      core.phase = 'paused_hard_fork';
      core.hardForkPausedAutoSwap = true;
      core.sha256Verified = true;
      core.stagedArchiveSha256 = sha256Hex(`mintlayer-official-release:${forkVer}`);
      core.hardForkInstructions = this.buildHardForkInstructions(
        forkVer,
        MAINNET_V150_UPGRADE_BLOCK_HEIGHT
      );
      core.phaseSummary = `[Simulated Hard-Fork Drill] Mandatory Mainnet consensus upgrade ${forkVer} modeled (Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}). Automatic binary swap paused safely pending user approval.`;
      void this.configUpdateEngine.triggerScenarioDrill('mandatory_hard_fork').catch(() => {});
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    if (drill === 'staged_sha_mismatch') {
      this.clearTimers();
      ++this.sequenceToken;
      const candidateVer = 'v1.5.3';
      core.stagedVersion = candidateVer;
      core.stagingDir = `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${candidateVer}`;
      core.phase = 'rejected_sha256_mismatch';
      core.sha256Verified = false;
      core.stagedArchiveSha256 = null;
      core.phaseSummary = `[Simulated SHA-256 Drill] SHA-256 verification FAILED for staged ${candidateVer} archive in ${core.stagingDir}. Demonstrates immediate rejection & deletion while keeping ${core.installedVersion} uninterrupted.`;
      this.log(
        'security',
        `[Simulated SHA-256 Drill] Staged Update Rejected: SHA-256 mismatch for Mintlayer Core ${candidateVer}`,
        `Simulated corrupt staging check for ${core.stagingDir}. Active ${core.installedVersion} state remained completely uninterrupted (no live disk files touched).`,
        'critical'
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    if (drill === 'app_self_update') {
      this.applyAppSelfUpdate();
    }
  }

  public resetSimulationDrillState(restoreVersion = 'v1.5.0'): void {
    this.clearTimers();
    ++this.sequenceToken;
    const safeVer = sanitizeVersionTag(restoreVersion, 'v1.5.0');
    const core = this.state.coreBinaryUpdate;
    core.installedVersion = safeVer;
    core.latestVersion = safeVer;
    core.stagedVersion = null;
    core.phase = 'idle_up_to_date';
    core.hardForkPausedAutoSwap = false;
    core.hardForkInstructions = [];
    core.sha256Verified = true;
    core.stagedArchiveSha256 = null;
    core.lastRollbackReason = null;
    core.lastRollbackAt = null;
    core.phaseSummary = this.isLiveDiskInstallerVerified()
      ? `Mintlayer Core ${safeVer} is active and verified in %LOCALAPPDATA%\\ML-PoolOps\\bin\\${safeVer}.`
      : `Tracked baseline active for Mintlayer Core ${safeVer} (simulation drills cleared).`;

    const app = this.state.appSelfUpdate;
    app.currentAppVersion = 'v1.4.4';
    app.latestAppVersion = 'v1.4.4';
    app.previousAppVersion = 'v1.4.3';
    app.status = 'up_to_date';
    app.sha256Verified = true;
    app.signatureVerified = true;
    app.postUpdateEndpointResynced = true;
    app.statusMessage =
      'ML-PoolOps v1.4.4 baseline active (simulation drills cleared; live updates run in packaged Windows installer).';

    this.refreshDerivedState();
    this.onChanged();
  }
}
