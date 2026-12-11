import crypto from 'crypto';
import type {
  AuditLogEntry,
  FullStackUpdateState,
  PreservedStateItem,
} from '../shared/types.ts';
import type { ConfigUpdateEngine } from './configUpdateEngine.ts';
import { ComponentUpdateRegistry } from './componentUpdateRegistry.ts';
import {
  APP_GITHUB_LATEST_API_URL,
  APP_GITHUB_RELEASES_URL,
  buildPowerShellGetFileHashCommand,
  compareCoreSemver,
  formatOfficialWindowsZipAssetName,
  isAllowedGitHubAssetDownloadUrl,
  isCorePrereleaseVersion,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  MIN_SUPPORTED_CORE_VERSION,
  parseExpectedSha256FromReleaseText,
  performExternalFetch,
  readPoolOpsPackageVersion,
  RECOMMENDED_CORE_VERSION,
  sanitizeAllowedGitHubReleaseUrl,
  selectPoolOpsReleaseAssets,
  SUPPORTED_CORE_RANGE_LABEL,
} from './mintlayerRpc.ts';
import type { StartupController } from './startupController.ts';

/**
 * Mintlayer Core & ML-PoolOps Update Monitor (Windows 11)
 *
 * Coordinates:
 *  1. Mintlayer Core Release Monitoring & Compatibility Gating (tested range >=v1.5.0 <v1.6.0)
 *     - Tracks official `mintlayer/mintlayer-core` releases via ConfigUpdateEngine.
 *     - Blocks minor/major/prerelease/hard-fork releases from scripted auto-swaps and directs
 *       operators to check `TheFlyingHotDog/ml-poolops` GitHub Releases BEFORE upgrading Core.
 *     - Live Core binary patch swaps & health-check rollbacks execute ONLY via optional Windows
 *       PowerShell script (`ml-poolops-autoupdater.ps1`), never simulated via setTimeout on Mainnet.
 *  2. Live ML-PoolOps GitHub Release Checker (`TheFlyingHotDog/ml-poolops`)
 *     - Polls `https://api.github.com/repos/TheFlyingHotDog/ml-poolops/releases/latest` every 6h
 *       (and on-demand / when an incompatible Core release is detected).
 *     - Fetches or parses `SHA256SUMS.txt` guidance and generates exact `Get-FileHash` commands.
 *     - Unsigned community builds NEVER silently auto-download or auto-install executables.
 */

const SAFE_SEMVER_RE = /^v\d+\.\d+\.\d+(?:[.-][a-zA-Z0-9]+)?$/;
const APP_RELEASE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MAX_SHA256SUMS_BYTES = 64 * 1024; // 64 KB cap for SHA256SUMS.txt text fetch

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
  vaultIntegrityVerified?: boolean;
  addressesConfigured?: boolean;
  userProfilePersisted?: boolean;
};

export interface PersistedFullStackUpdaterPrefs {
  autoInstallEnabled: boolean;
  autoRollbackOnFailure: boolean;
}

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
  private appReleaseStartupTimer: ReturnType<typeof setTimeout> | null = null;
  private appReleaseInterval: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private sequenceToken = 0;
  private lastCoreTriggeredAppCheckTag: string | null = null;
  private lastNotifiedAppReleaseTag: string | null = null;
  private preservedAssetsVerification = {
    vault: false,
    pools: false,
    addresses: false,
    auditLogs: false,
    settings: false,
  };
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
    const installedVer = sanitizeVersionTag(cs.coreUpdater.installedVersion, RECOMMENDED_CORE_VERSION);
    const appVersion = `v${readPoolOpsPackageVersion()}`;
    this.componentRegistry = new ComponentUpdateRegistry(appVersion, installedVer);
    const nowIso = new Date().toISOString();
    const diskVerified = cs.coreUpdater.installedVersionVerifiedFromDisk === true;

    this.state = {
      autoInstallEnabled: cs.coreUpdater.autoUpdateEnabled,
      autoRollbackOnFailure: true,
      hudBadgeState: 'up_to_date',
      hudBadgeLabel: `Core ${installedVer} — Up to Date`,
      coreBinaryUpdate: {
        installedVersion: installedVer,
        installedVersionVerifiedFromDisk: diskVerified,
        previousVersion: null,
        latestVersion: sanitizeVersionTag(cs.coreUpdater.latestVersion, installedVer),
        stagedVersion: null,
        stagingDir: `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${installedVer}`,
        activeBinDir: `%LOCALAPPDATA%\\ML-PoolOps\\bin`,
        previousBinDir: null,
        phase: 'idle_up_to_date',
        phaseSummary: diskVerified
          ? `Detected Mintlayer Core ${installedVer} on disk (${SUPPORTED_CORE_RANGE_LABEL}). Compatible patch updates run via ml-poolops-autoupdater.ps1.`
          : `Tracking Mintlayer Core ${installedVer} compatibility baseline (${SUPPORTED_CORE_RANGE_LABEL}). Live disk binary swaps execute only via the optional Windows PowerShell updater.`,
        inFlightTxCount: 0,
        sha256Verified: false,
        expectedSha256FromRelease: cs.coreUpdater.expectedSha256FromRelease ?? null,
        stagedArchiveSha256: null,
        supportedCoreRangeLabel: cs.coreUpdater.supportedCoreRangeLabel || SUPPORTED_CORE_RANGE_LABEL,
        coreCompatibility: cs.coreUpdater.coreCompatibility,
        healthCheckTimeoutSeconds: 90,
        lastSwapAt: null,
        lastSwapResult:
          'No binary swap executed in this session (compatible Core patch swaps run via ml-poolops-autoupdater.ps1).',
        lastRollbackAt: null,
        lastRollbackReason: null,
        hardForkPausedAutoSwap: false,
        hardForkInstructions: [],
        ibdSafeDeferralActive: false,
        daemonVersionSkewWarning: cs.coreUpdater.daemonVersionSkewWarning ?? null,
      },
      appSelfUpdate: {
        currentAppVersion: appVersion,
        latestAppVersion: appVersion,
        previousAppVersion: null,
        releaseFeedUrl: APP_GITHUB_RELEASES_URL,
        releasePageUrl: APP_GITHUB_RELEASES_URL,
        releaseApiSource: 'cached_fallback',
        updateAvailable: false,
        releasePublishedAt: null,
        releaseNotesSummary: null,
        installerAssetName: null,
        checksumAssetName: null,
        expectedInstallerSha256: null,
        verifyHashCommand: null,
        deliveryMode: 'manual_github_verified',
        status: 'up_to_date',
        statusMessage: `ML-PoolOps ${appVersion} (unsigned community build). Monitors TheFlyingHotDog/ml-poolops GitHub Releases every 6 hours; automatic self-install is disabled — verify SHA256SUMS.txt manually before installing updates.`,
        signatureVerified: false,
        sha256Verified: false,
        packageSha256: null,
        lastCheckedAt: nowIso,
        lastAppliedAt: null,
        postUpdateEndpointResynced: true,
        preservedAssets: [],
      },
    };

    this.refreshDerivedState();
    this.startAppReleasePolling();
  }

  private startAppReleasePolling(): void {
    if (this.disposed) return;
    this.appReleaseStartupTimer = setTimeout(() => {
      this.appReleaseStartupTimer = null;
      if (this.disposed) return;
      void this.checkAppGitHubReleases(false).catch(() => {});
    }, 3_500);
    this.appReleaseStartupTimer.unref?.();

    this.appReleaseInterval = setInterval(() => {
      if (this.disposed) return;
      void this.checkAppGitHubReleases(false).catch(() => {});
    }, APP_RELEASE_CHECK_INTERVAL_MS);
    this.appReleaseInterval.unref?.();
  }

  private isLiveDiskInstallerVerified(): boolean {
    try {
      return (
        Boolean(this.getPreservedSnapshot().liveDiskInstallerVerified) ||
        this.configUpdateEngine.isInstalledVersionVerifiedFromDisk()
      );
    } catch {
      return false;
    }
  }

  private isLiveExecutionMode(): boolean {
    try {
      const snap = this.getPreservedSnapshot();
      return snap.mode === 'mainnet';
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
    this.disposed = true;
    this.sequenceToken += 1;
    this.clearTimers();
    if (this.appReleaseStartupTimer !== null) {
      clearTimeout(this.appReleaseStartupTimer);
      this.appReleaseStartupTimer = null;
    }
    if (this.appReleaseInterval !== null) {
      clearInterval(this.appReleaseInterval);
      this.appReleaseInterval = null;
    }
  }

  private schedule(token: number, delayMs: number, fn: () => void): void {
    const handle = setTimeout(() => {
      this.activeTimers = this.activeTimers.filter((t) => t !== handle);
      if (token !== this.sequenceToken) return;
      fn();
    }, delayMs);
    this.activeTimers.push(handle);
  }

  public markPreservedAssetsVerified(
    verified: boolean,
    overrides?: Partial<{
      vault: boolean;
      pools: boolean;
      addresses: boolean;
      auditLogs: boolean;
      settings: boolean;
    }>
  ): void {
    this.preservedAssetsVerification = {
      vault: overrides?.vault ?? verified,
      pools: overrides?.pools ?? verified,
      addresses: overrides?.addresses ?? verified,
      auditLogs: overrides?.auditLogs ?? verified,
      settings: overrides?.settings ?? verified,
    };
    this.refreshDerivedState();
    this.onChanged();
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

    // L6: Never fabricate verifiedIntact=true before actual integrity/persistence verification has occurred
    const vaultVerified = snap.vaultIntegrityVerified === true || this.preservedAssetsVerification.vault;
    const poolsVerified = snap.userProfilePersisted === true || this.preservedAssetsVerification.pools;
    const addressesVerified =
      snap.addressesConfigured === true || this.preservedAssetsVerification.addresses;
    const auditLogsVerified =
      snap.userProfilePersisted === true || this.preservedAssetsVerification.auditLogs;
    const settingsVerified =
      snap.userProfilePersisted === true || this.preservedAssetsVerification.settings;

    return [
      {
        id: 'vault-mlvault',
        label: 'Encrypted Key Vault (.mlvault / DPAPI + AES-256-GCM)',
        detail: vaultVerified
          ? `Checksum ${snap.vaultChecksumShort} verified intact outside app binary folder`
          : `Checksum ${snap.vaultChecksumShort} stored outside app binary folder (not verified in this session)`,
        verifiedIntact: vaultVerified,
      },
      {
        id: 'pools-timers',
        label: 'Active Pools, Self-Delegations & Oversaturation Hold Timers',
        detail: poolsVerified
          ? `${snap.activePoolCount} pools · ${snap.activeHoldCount} active hold timer(s) verified persisted`
          : `${snap.activePoolCount} pools · ${snap.activeHoldCount} active hold timer(s) (verification pending)`,
        verifiedIntact: poolsVerified,
      },
      {
        id: 'wallet-addresses',
        label: 'Main Wallet & Cold Decommission Addresses (mtc1…)',
        detail: addressesVerified
          ? `Harvest ${shortMain} · Cold ${shortCold} (verified)`
          : `Harvest ${shortMain} · Cold ${shortCold} (unverified)`,
        verifiedIntact: addressesVerified,
      },
      {
        id: 'audit-logs',
        label: 'Audit & Unbonding Logs',
        detail: auditLogsVerified
          ? `${snap.auditLogCount} immutable log records verified persisted`
          : `${snap.auditLogCount} log records in session (persistence not yet verified)`,
        verifiedIntact: auditLogsVerified,
      },
      {
        id: 'pc-vpn-settings',
        label: 'PC & VPN Protection Settings',
        detail: settingsVerified
          ? `${snap.watchdogSummary} (verified persisted)`
          : `${snap.watchdogSummary} (not yet verified on disk)`,
        verifiedIntact: settingsVerified,
      },
    ];
  }

  private refreshDerivedState(): void {
    const cs = this.configUpdateEngine.getState();
    const core = this.state.coreBinaryUpdate;
    const app = this.state.appSelfUpdate;

    // Keep version, compatibility, and skew status synchronized with ConfigUpdateEngine
    core.daemonVersionSkewWarning = cs.coreUpdater.daemonVersionSkewWarning ?? null;
    core.installedVersionVerifiedFromDisk = cs.coreUpdater.installedVersionVerifiedFromDisk === true;
    core.expectedSha256FromRelease = cs.coreUpdater.expectedSha256FromRelease ?? null;
    core.supportedCoreRangeLabel =
      cs.coreUpdater.supportedCoreRangeLabel || SUPPORTED_CORE_RANGE_LABEL;
    core.coreCompatibility = cs.coreUpdater.coreCompatibility;
    const ibdActive = this.getPreservedSnapshot().isInitialBlockDownload === true;
    core.ibdSafeDeferralActive = ibdActive;
    if (core.phase === 'idle_up_to_date') {
      core.installedVersion = sanitizeVersionTag(cs.coreUpdater.installedVersion, core.installedVersion);
      core.latestVersion = sanitizeVersionTag(cs.coreUpdater.latestVersion, core.latestVersion);
      core.activeBinDir = `%LOCALAPPDATA%\\ML-PoolOps\\bin`;
    }

    const activeSwapDrillPhases = new Set([
      'checking_releases',
      'staging_download',
      'verifying_sha256',
      'waiting_tx_quiesce',
      'health_timeout_rollback',
      'rejected_sha256_mismatch',
      'stopping_wallet_first',
      'stopping_node_second',
      'swapping_versioned_bin',
      'relaunching_sync_order',
    ]);

    // Mirror unsupported newer / pre-release Core detection from ConfigUpdateEngine
    if (
      cs.coreUpdater.status === 'unsupported_newer_core' &&
      core.phase !== 'unsupported_newer_core' &&
      !activeSwapDrillPhases.has(core.phase)
    ) {
      const targetVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, 'v1.6.0');
      core.latestVersion = targetVer;
      core.stagedVersion = null;
      core.phase = 'unsupported_newer_core';
      core.hardForkPausedAutoSwap = true;
      core.phaseSummary = cs.coreUpdater.coreCompatibility.detail;
      core.hardForkInstructions = this.buildUnsupportedCoreInstructions(
        targetVer,
        cs.coreUpdater.forkBlockHeight
      );
      if (!this.disposed && this.lastCoreTriggeredAppCheckTag !== targetVer) {
        this.lastCoreTriggeredAppCheckTag = targetVer;
        void this.checkAppGitHubReleases(false).catch(() => {});
      }
    }

    // Mirror mandatory hard fork from ConfigUpdateEngine if triggered there
    if (
      cs.coreUpdater.status === 'mandatory_hard_fork' &&
      core.phase !== 'paused_hard_fork' &&
      !activeSwapDrillPhases.has(core.phase)
    ) {
      const forkVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, RECOMMENDED_CORE_VERSION);
      core.latestVersion = forkVer;
      core.stagedVersion = forkVer;
      core.stagingDir = `%LOCALAPPDATA%\\ML-PoolOps\\updates\\staging\\${forkVer}`;
      core.phase = 'paused_hard_fork';
      core.hardForkPausedAutoSwap = true;
      core.phaseSummary = `Mandatory hard-fork release ${forkVer} detected. Automatic binary swap is paused until you review compatibility and instructions below.`;
      core.hardForkInstructions = this.buildHardForkInstructions(forkVer, cs.coreUpdater.forkBlockHeight);
      if (!this.disposed && this.lastCoreTriggeredAppCheckTag !== `fork:${forkVer}`) {
        this.lastCoreTriggeredAppCheckTag = `fork:${forkVer}`;
        void this.checkAppGitHubReleases(false).catch(() => {});
      }
    }

    // Clear stale hard-fork / unsupported-core pause state when Core returns to up_to_date or routine_available
    if (
      (cs.coreUpdater.status === 'up_to_date' || cs.coreUpdater.status === 'routine_available') &&
      cs.coreUpdater.coreCompatibility.status !== 'unsupported_newer_core' &&
      cs.coreUpdater.coreCompatibility.status !== 'prerelease_blocked' &&
      !activeSwapDrillPhases.has(core.phase)
    ) {
      if (core.phase === 'paused_hard_fork' || core.phase === 'unsupported_newer_core') {
        core.phase = 'idle_up_to_date';
        core.installedVersion = sanitizeVersionTag(
          cs.coreUpdater.installedVersion,
          core.installedVersion
        );
        core.latestVersion = sanitizeVersionTag(cs.coreUpdater.latestVersion, core.latestVersion);
        core.activeBinDir = `%LOCALAPPDATA%\\ML-PoolOps\\bin`;
      }
      if (core.hardForkPausedAutoSwap || core.hardForkInstructions.length > 0) {
        core.hardForkPausedAutoSwap = false;
        core.hardForkInstructions = [];
      }
    }

    // Compute exact honest HUD badge label (never mislabeling release checking as 'Update Staged — Applying Safely')
    const isChecking = core.phase === 'checking_releases' || app.status === 'checking';
    const isSwappingDrill =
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
    } else if (
      core.phase === 'unsupported_newer_core' ||
      cs.coreUpdater.status === 'unsupported_newer_core' ||
      cs.coreUpdater.coreCompatibility.status === 'unsupported_newer_core' ||
      cs.coreUpdater.coreCompatibility.status === 'prerelease_blocked'
    ) {
      this.state.hudBadgeState = 'action_needed_hard_fork';
      this.state.hudBadgeLabel = 'Action Needed — Update ML-PoolOps First';
    } else if (core.phase === 'paused_hard_fork' || cs.coreUpdater.status === 'mandatory_hard_fork') {
      this.state.hudBadgeState = 'action_needed_hard_fork';
      this.state.hudBadgeLabel = 'Action Needed — Hard Fork Notice';
    } else if (core.phase === 'rejected_sha256_mismatch') {
      this.state.hudBadgeState = 'action_needed_hard_fork';
      this.state.hudBadgeLabel = 'Action Needed — Staged SHA-256 Rejected';
    } else if (core.phase === 'health_timeout_rollback') {
      this.state.hudBadgeState = 'rolled_back';
      this.state.hudBadgeLabel = `Rolling Back to ${core.previousVersion || core.installedVersion}`;
    } else if (isChecking) {
      this.state.hudBadgeState = 'staged_applying';
      this.state.hudBadgeLabel = 'Checking Releases…';
    } else if (isSwappingDrill) {
      this.state.hudBadgeState = 'staged_applying';
      this.state.hudBadgeLabel = 'Simulated Update Drill Active';
    } else if (app.updateAvailable && app.status === 'update_available') {
      this.state.hudBadgeState = 'app_update_available';
      this.state.hudBadgeLabel = `ML-PoolOps ${app.latestAppVersion} Available on GitHub`;
    } else if (core.lastRollbackReason) {
      this.state.hudBadgeState = 'rolled_back';
      this.state.hudBadgeLabel = `Rolled Back to ${core.installedVersion} — Protected`;
    } else {
      this.state.hudBadgeState = 'up_to_date';
      this.state.hudBadgeLabel = `Core ${core.installedVersion} — Up to Date`;
    }

    app.preservedAssets = this.buildPreservedAssetsList();
  }

  private buildUnsupportedCoreInstructions(version: string, forkBlockHeight: number | null): string[] {
    const heightNote = forkBlockHeight
      ? ` (release notes reference Block #${forkBlockHeight.toLocaleString()})`
      : '';
    return [
      `1. Do NOT upgrade Mintlayer Core to ${version}${heightNote} until you verify compatibility with ML-PoolOps. This release is outside the tested ${SUPPORTED_CORE_RANGE_LABEL} range.`,
      `2. Open ML-PoolOps GitHub Releases (${APP_GITHUB_RELEASES_URL}) to check whether a newer ML-PoolOps release adds support for Mintlayer Core ${version}.`,
      `3. Download the new ML-PoolOps Windows installer + SHA256SUMS.txt, verify the hash with Get-FileHash, and install it (your %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ vault and pools stay untouched).`,
      `4. Once running a compatible ML-PoolOps version, upgrade node-daemon.exe and wallet-rpc-daemon.exe TOGETHER from official SHA-256 verified Mintlayer Core binaries.`,
    ];
  }

  private buildHardForkInstructions(version: string, forkBlockHeight: number | null): string[] {
    const heightText = forkBlockHeight
      ? `before Mainnet Block #${forkBlockHeight.toLocaleString()}`
      : 'before consensus activation';
    const isLive = this.isLiveExecutionMode();
    return [
      `1. Confirm your encrypted .mlvault backup is safely exported (Wallets & Keys Vault tab) and wait until node-daemon Initial Block Download (IBD) is 100% finished.`,
      `2. Check ${APP_GITHUB_RELEASES_URL} to confirm your ML-PoolOps version supports Mintlayer Core ${version}, and review the official Mintlayer ${version} consensus release notes.`,
      isLive
        ? `3. Upgrade node-daemon.exe and wallet-rpc-daemon.exe TOGETHER ${heightText} using official SHA-256 verified binaries (never mix <v1.5.0 and >=v1.5.0 due to TimestampSearchData wire encoding). Stop wallet-rpc-daemon first, then node-daemon, then relaunch via ml-poolops-watchdog.ps1.`
        : `3. In Live Mainnet, upgrade node-daemon.exe and wallet-rpc-daemon.exe TOGETHER ${heightText} from official SHA-256 verified binaries (or click the Simulation drill button below to test the shutdown/relaunch workflow safely).`,
      `4. Keep your previous ${this.state.coreBinaryUpdate.installedVersion} binary folder intact in %LOCALAPPDATA%\\ML-PoolOps\\bin\\ for rollback if needed (note: if you manually added v1.5.0/v1.5.1 config.toml keys such as [logging], pos_seal_activation_gate, or [rpc] local_scanner_catch_up, remove them before downgrading node-daemon).`,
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

  public exportPersistedPrefs(): PersistedFullStackUpdaterPrefs {
    return {
      autoInstallEnabled: this.state.autoInstallEnabled,
      autoRollbackOnFailure: this.state.autoRollbackOnFailure,
    };
  }

  public hydratePersistedPrefs(prefs: Partial<PersistedFullStackUpdaterPrefs>): void {
    if (typeof prefs.autoInstallEnabled === 'boolean') {
      this.state.autoInstallEnabled = prefs.autoInstallEnabled;
      this.configUpdateEngine.hydrateAutoUpdateEnabled(prefs.autoInstallEnabled);
    }
    if (typeof prefs.autoRollbackOnFailure === 'boolean') {
      this.state.autoRollbackOnFailure = prefs.autoRollbackOnFailure;
    }
    this.refreshDerivedState();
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
   * Evaluates and applies GitHub Release metadata for `TheFlyingHotDog/ml-poolops`.
   * Exposed cleanly so unit tests can verify release detection + SHA256SUMS parsing without live HTTP.
   */
  public applyEvaluatedAppRelease(
    release: {
      tag_name?: string;
      name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      draft?: boolean;
      prerelease?: boolean;
      assets?: Array<{ name?: string; browser_download_url?: string }>;
    },
    opts: {
      userTriggered?: boolean;
      checksumText?: string | null;
      source?: 'github_live' | 'cached_fallback';
    } = {}
  ): void {
    const nowIso = new Date().toISOString();
    const app = this.state.appSelfUpdate;
    app.lastCheckedAt = nowIso;
    app.releaseApiSource = opts.source ?? 'github_live';
    app.deliveryMode = 'manual_github_verified';
    app.signatureVerified = false;
    app.sha256Verified = false;

    const rawTag = (release.tag_name || '').trim();
    if (
      release.draft === true ||
      release.prerelease === true ||
      isCorePrereleaseVersion(rawTag)
    ) {
      app.status = app.updateAvailable ? 'update_available' : 'up_to_date';
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    const normalizedTag = rawTag
      ? rawTag.startsWith('v') || rawTag.startsWith('V')
        ? `v${rawTag.slice(1)}`
        : `v${rawTag}`
      : app.currentAppVersion;
    const latestTag = sanitizeVersionTag(normalizedTag, app.currentAppVersion);
    const safeReleaseUrl = sanitizeAllowedGitHubReleaseUrl(
      release.html_url,
      'TheFlyingHotDog/ml-poolops'
    );
    const { installerAsset, checksumAsset } = selectPoolOpsReleaseAssets(release.assets);
    const installerName =
      installerAsset?.name?.trim() ||
      `ML-PoolOps-Setup-${latestTag.replace(/^v/i, '')}-x64.exe`;
    const checksumName = checksumAsset?.name?.trim() || 'SHA256SUMS.txt';

    const parsedSha =
      (opts.checksumText
        ? parseExpectedSha256FromReleaseText(opts.checksumText, installerName)
        : null) || parseExpectedSha256FromReleaseText(release.body, installerName);
    const verifyCmd = buildPowerShellGetFileHashCommand(installerName);
    const firstSummaryLine = (release.body || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#*\->\s]+/, '').trim())
      .find((line) => line.length > 15);

    app.latestAppVersion = latestTag;
    app.releasePageUrl = safeReleaseUrl;
    app.releaseFeedUrl = safeReleaseUrl;
    app.releasePublishedAt = release.published_at || null;
    app.releaseNotesSummary = firstSummaryLine?.slice(0, 220) || release.name?.trim() || null;
    app.installerAssetName = installerName;
    app.checksumAssetName = checksumName;
    app.expectedInstallerSha256 = parsedSha;
    app.packageSha256 = parsedSha;
    app.verifyHashCommand = verifyCmd;

    const isNewer = compareCoreSemver(latestTag, app.currentAppVersion) > 0;
    app.updateAvailable = isNewer;

    if (isNewer) {
      app.status = 'update_available';
      app.statusMessage = `ML-PoolOps ${latestTag} is available on GitHub Releases (installed: ${app.currentAppVersion}). Because community builds are unsigned, automatic self-install is disabled — download ${installerName} & ${checksumName} from GitHub and verify SHA-256 before installing.`;
      this.componentRegistry.recordCheck('app_bundle', latestTag);
      if (opts.userTriggered || this.lastNotifiedAppReleaseTag !== latestTag) {
        this.lastNotifiedAppReleaseTag = latestTag;
        this.log(
          'lifecycle',
          `New ML-PoolOps Release Available on GitHub: ${latestTag}`,
          `Installed ${app.currentAppVersion} · Download ${installerName} and ${checksumName} from ${safeReleaseUrl} and run "${verifyCmd || 'Get-FileHash'}" before installing. Your %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ folder is preserved.`,
          'info'
        );
      }
    } else {
      app.status = 'up_to_date';
      app.statusMessage = `ML-PoolOps ${app.currentAppVersion} is up to date with GitHub Releases (latest published: ${latestTag}). Unsigned community builds never auto-install; always verify SHA256SUMS.txt on new releases.`;
      if (opts.userTriggered) {
        this.log(
          'lifecycle',
          `ML-PoolOps is up to date (${app.currentAppVersion})`,
          `Checked TheFlyingHotDog/ml-poolops GitHub Releases (latest published: ${latestTag}).`,
          'success'
        );
      }
    }

    this.refreshDerivedState();
    this.onChanged();
  }

  /**
   * Live server-side GitHub Release check for `TheFlyingHotDog/ml-poolops` + optional
   * allowlisted `SHA256SUMS.txt` fetch (<= 64 KB, strictly pinned hosts, never downloads `.exe`).
   */
  public async checkAppGitHubReleases(
    userTriggered: boolean,
    opts: { fetchImpl?: typeof fetch } = {}
  ): Promise<void> {
    if (this.disposed) return;
    const nowIso = new Date().toISOString();
    const app = this.state.appSelfUpdate;
    const runReleaseFetch = (url: string, init: RequestInit): Promise<Response> =>
      performExternalFetch(
        url,
        init,
        'release',
        opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : undefined
      );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await runReleaseFetch(APP_GITHUB_LATEST_API_URL, {
        signal: controller.signal,
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ML-PoolOps-Orchestrator',
        },
      });
      if (!res.ok) {
        throw new Error(`ML-PoolOps GitHub Releases HTTP ${res.status}`);
      }
      const release = (await res.json()) as {
        tag_name?: string;
        name?: string;
        body?: string;
        html_url?: string;
        published_at?: string;
        draft?: boolean;
        prerelease?: boolean;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      };

      let checksumText: string | null = null;
      const { installerAsset, checksumAsset } = selectPoolOpsReleaseAssets(release.assets);
      const installerName =
        installerAsset?.name?.trim() ||
        `ML-PoolOps-Setup-${(release.tag_name || '').trim().replace(/^v/i, '')}-x64.exe`;
      const bodyHash = parseExpectedSha256FromReleaseText(release.body, installerName);

      if (
        !bodyHash &&
        checksumAsset?.browser_download_url &&
        isAllowedGitHubAssetDownloadUrl(
          checksumAsset.browser_download_url,
          'TheFlyingHotDog/ml-poolops'
        )
      ) {
        checksumText = await this.fetchAllowlistedChecksumText(
          checksumAsset.browser_download_url,
          controller.signal,
          runReleaseFetch
        );
      }

      this.applyEvaluatedAppRelease(release, {
        userTriggered,
        checksumText,
        source: 'github_live',
      });
    } catch {
      app.releaseApiSource = 'cached_fallback';
      app.lastCheckedAt = nowIso;
      app.status = app.updateAvailable ? 'update_available' : 'up_to_date';
      if (userTriggered) {
        this.log(
          'lifecycle',
          `ML-PoolOps GitHub release check skipped (${app.currentAppVersion} installed)`,
          'GitHub Releases API temporarily unreachable or rate-limited; retaining last known ML-PoolOps release status.',
          'info'
        );
      }
      this.refreshDerivedState();
      this.onChanged();
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchAllowlistedChecksumText(
    rawUrl: string,
    signal: AbortSignal,
    fetchFn: (url: string, init: RequestInit) => Promise<Response>
  ): Promise<string | null> {
    let targetUrl = rawUrl;
    for (let hops = 0; hops < 2; hops += 1) {
      if (!isAllowedGitHubAssetDownloadUrl(targetUrl, 'TheFlyingHotDog/ml-poolops')) {
        return null;
      }
      try {
        const res = await fetchFn(targetUrl, {
          signal,
          redirect: 'manual',
          headers: {
            Accept: 'text/plain',
            'User-Agent': 'ML-PoolOps-Orchestrator',
          },
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) return null;
          const resolved = new URL(location, targetUrl).toString();
          if (!isAllowedGitHubAssetDownloadUrl(resolved, 'TheFlyingHotDog/ml-poolops')) {
            return null;
          }
          targetUrl = resolved;
          continue;
        }
        if (!res.ok) return null;
        const contentLen = Number(res.headers.get('content-length'));
        if (Number.isFinite(contentLen) && contentLen > MAX_SHA256SUMS_BYTES) {
          return null;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0 || buf.length > MAX_SHA256SUMS_BYTES) {
          return null;
        }
        return buf.toString('utf8');
      } catch {
        return null;
      }
    }
    return null;
  }

  /**
   * "Check Releases & Sync Now" — checks BOTH official Mintlayer Core GitHub Releases
   * (with tested compatibility range gating) and `TheFlyingHotDog/ml-poolops` GitHub Releases,
   * plus refreshes local 127.0.0.1 RPC discovery & indexer health. Never simulates binary/app installs on Mainnet.
   */
  public async checkAndApplyUpdatesNow(): Promise<void> {
    const nowIso = new Date().toISOString();
    this.state.coreBinaryUpdate.phase = 'checking_releases';
    this.state.coreBinaryUpdate.phaseSummary =
      'Checking official Mintlayer Core GitHub Releases and TheFlyingHotDog/ml-poolops Releases…';
    this.state.appSelfUpdate.status = 'checking';
    this.state.appSelfUpdate.lastCheckedAt = nowIso;
    this.refreshDerivedState();
    this.onChanged();

    await Promise.all([
      this.configUpdateEngine.checkOfficialCoreReleases(true),
      this.checkAppGitHubReleases(true),
    ]);
    const cs = this.configUpdateEngine.getState();

    // Unsupported newer or pre-release Mintlayer Core detected -> block auto-swap & guide to ML-PoolOps GitHub Releases
    if (cs.coreUpdater.status === 'unsupported_newer_core') {
      const targetVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, 'v1.6.0');
      this.state.coreBinaryUpdate.latestVersion = targetVer;
      this.state.coreBinaryUpdate.stagedVersion = null;
      this.state.coreBinaryUpdate.phase = 'unsupported_newer_core';
      this.state.coreBinaryUpdate.hardForkPausedAutoSwap = true;
      this.state.coreBinaryUpdate.phaseSummary = cs.coreUpdater.coreCompatibility.detail;
      this.state.coreBinaryUpdate.hardForkInstructions = this.buildUnsupportedCoreInstructions(
        targetVer,
        cs.coreUpdater.forkBlockHeight
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    // If a mandatory hard fork was detected, pause automatic swap cleanly
    if (cs.coreUpdater.status === 'mandatory_hard_fork') {
      const forkVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, RECOMMENDED_CORE_VERSION);
      this.state.coreBinaryUpdate.latestVersion = forkVer;
      this.state.coreBinaryUpdate.stagedVersion = forkVer;
      this.state.coreBinaryUpdate.phase = 'paused_hard_fork';
      this.state.coreBinaryUpdate.hardForkPausedAutoSwap = true;
      this.state.coreBinaryUpdate.hardForkInstructions = this.buildHardForkInstructions(
        forkVer,
        cs.coreUpdater.forkBlockHeight
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    // If a compatible Core patch update is available, honor IBD safety gate and maintenance window and NEVER fake-install on live systems
    if (
      cs.coreUpdater.status === 'routine_available' ||
      cs.coreUpdater.status === 'downloading_verifying'
    ) {
      const targetVer = sanitizeVersionTag(cs.coreUpdater.latestVersion, RECOMMENDED_CORE_VERSION);
      this.state.coreBinaryUpdate.hardForkPausedAutoSwap = false;
      this.state.coreBinaryUpdate.hardForkInstructions = [];
      this.componentRegistry.recordCheck('mintlayer_core_binaries', targetVer);

      if (this.getPreservedSnapshot().isInitialBlockDownload === true) {
        this.state.coreBinaryUpdate.phase = 'idle_up_to_date';
        this.state.coreBinaryUpdate.latestVersion = targetVer;
        this.state.coreBinaryUpdate.stagedVersion = targetVer;
        this.state.coreBinaryUpdate.ibdSafeDeferralActive = true;
        this.state.coreBinaryUpdate.phaseSummary = `Compatible Mintlayer Core patch ${targetVer} is available, deferred while node-daemon Initial Block Download (IBD) is active to protect the LMDB chainstate DB.`;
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
        this.state.coreBinaryUpdate.phaseSummary = `Compatible Mintlayer Core patch ${targetVer} is available, deferred until your configured Maintenance Window (${String(mw.startHour).padStart(2, '0')}:00–${String(mw.endHour).padStart(2, '0')}:00).`;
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
      this.state.coreBinaryUpdate.phaseSummary = `Compatible Mintlayer Core patch ${targetVer} (${SUPPORTED_CORE_RANGE_LABEL}) is available on GitHub Releases. Apply it via ml-poolops-autoupdater.ps1 or the verified Windows release archive (never simulated in memory).`;
      this.refreshDerivedState();
      this.onChanged();
      return;
    }

    // Core is up to date — also refresh RPC ports & indexer endpoints
    const diskVerified = cs.coreUpdater.installedVersionVerifiedFromDisk === true;
    this.state.coreBinaryUpdate.phase = 'idle_up_to_date';
    this.state.coreBinaryUpdate.hardForkPausedAutoSwap = false;
    this.state.coreBinaryUpdate.hardForkInstructions = [];
    this.state.coreBinaryUpdate.lastRollbackReason = null;
    this.state.coreBinaryUpdate.phaseSummary = diskVerified
      ? `Checked Mintlayer Core GitHub Releases (on-disk ${cs.coreUpdater.installedVersion}, compatible ${SUPPORTED_CORE_RANGE_LABEL}) and TheFlyingHotDog/ml-poolops Releases (${this.state.appSelfUpdate.currentAppVersion}).`
      : `Checked Mintlayer Core GitHub Releases (baseline ${cs.coreUpdater.installedVersion}, compatible ${SUPPORTED_CORE_RANGE_LABEL}) and TheFlyingHotDog/ml-poolops Releases (${this.state.appSelfUpdate.currentAppVersion}). Local on-disk Core binaries not detected yet.`;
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
    const targetVer = sanitizeVersionTag(rawTargetVersion, RECOMMENDED_CORE_VERSION);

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
    const rollbackTarget = sanitizeVersionTag(
      core.previousVersion || MIN_SUPPORTED_CORE_VERSION,
      MIN_SUPPORTED_CORE_VERSION
    );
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
      app.status = app.updateAvailable ? 'update_available' : 'up_to_date';
      app.statusMessage = `Automatic app self-install is disabled on unsigned community builds. Download ML-PoolOps releases manually from ${APP_GITHUB_RELEASES_URL} and verify SHA256SUMS.txt with Get-FileHash before installing.`;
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
      this.preservedAssetsVerification = {
        vault: true,
        pools: true,
        addresses: true,
        auditLogs: true,
        settings: true,
      };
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
    if (this.isLiveExecutionMode()) {
      this.log(
        'security',
        `Blocked simulated update drill (${drill}) in Live Mainnet mode`,
        'Simulation update drills are strictly disabled while Live Mainnet mode is active.',
        'warning'
      );
      this.refreshDerivedState();
      this.onChanged();
      return;
    }
    const core = this.state.coreBinaryUpdate;

    if (drill === 'routine_core_swap') {
      const nextVer = core.installedVersion === RECOMMENDED_CORE_VERSION ? 'v1.5.2' : RECOMMENDED_CORE_VERSION;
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
      const forkVer = RECOMMENDED_CORE_VERSION;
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

  public resetSimulationDrillState(restoreVersion = RECOMMENDED_CORE_VERSION): void {
    this.clearTimers();
    ++this.sequenceToken;
    const safeVer = sanitizeVersionTag(restoreVersion, RECOMMENDED_CORE_VERSION);
    const cs = this.configUpdateEngine.getState();
    const core = this.state.coreBinaryUpdate;
    const diskVerified = cs.coreUpdater.installedVersionVerifiedFromDisk === true;
    core.installedVersion = safeVer;
    core.installedVersionVerifiedFromDisk = diskVerified;
    core.latestVersion = safeVer;
    core.stagedVersion = null;
    core.previousVersion = null;
    core.previousBinDir = null;
    core.activeBinDir = '%LOCALAPPDATA%\\ML-PoolOps\\bin';
    core.phase = 'idle_up_to_date';
    core.hardForkPausedAutoSwap = false;
    core.hardForkInstructions = [];
    core.sha256Verified = false;
    core.expectedSha256FromRelease = cs.coreUpdater.expectedSha256FromRelease ?? null;
    core.stagedArchiveSha256 = null;
    core.supportedCoreRangeLabel = cs.coreUpdater.supportedCoreRangeLabel || SUPPORTED_CORE_RANGE_LABEL;
    core.coreCompatibility = cs.coreUpdater.coreCompatibility;
    core.lastRollbackReason = null;
    core.lastRollbackAt = null;
    core.phaseSummary = diskVerified
      ? `Detected Mintlayer Core ${safeVer} on disk (${SUPPORTED_CORE_RANGE_LABEL}).`
      : `Tracked compatibility baseline active for Mintlayer Core ${safeVer} (${SUPPORTED_CORE_RANGE_LABEL}; simulation drills cleared).`;

    const appVersion = `v${readPoolOpsPackageVersion()}`;
    const app = this.state.appSelfUpdate;
    app.currentAppVersion = appVersion;
    app.latestAppVersion = appVersion;
    app.previousAppVersion = null;
    app.releaseFeedUrl = APP_GITHUB_RELEASES_URL;
    app.releasePageUrl = APP_GITHUB_RELEASES_URL;
    app.updateAvailable = false;
    app.status = 'up_to_date';
    app.sha256Verified = false;
    app.signatureVerified = false;
    app.packageSha256 = null;
    app.expectedInstallerSha256 = null;
    app.verifyHashCommand = null;
    app.deliveryMode = 'manual_github_verified';
    app.postUpdateEndpointResynced = true;
    this.preservedAssetsVerification = {
      vault: false,
      pools: false,
      addresses: false,
      auditLogs: false,
      settings: false,
    };
    app.statusMessage = `ML-PoolOps ${appVersion} (unsigned community build; simulation drills cleared). Check ${APP_GITHUB_RELEASES_URL} and verify SHA256SUMS.txt for manual updates.`;

    this.refreshDerivedState();
    this.onChanged();
  }
}
