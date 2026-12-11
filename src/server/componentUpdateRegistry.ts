import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  readPoolOpsPackageVersion,
  RECOMMENDED_CORE_VERSION,
  SUPPORTED_CORE_RANGE_LABEL,
} from './mintlayerRpc.ts';
import { hardenWindowsDirectoryAcl, isPathInside } from './userDataStore.ts';

export type UpdateTier = 'hot_config' | 'versioned_binary' | 'asar_bundle' | 'full_installer';

export type ComponentUpdateStatus =
  | 'up_to_date'
  | 'waiting_for_safe_window'
  | 'ready_to_apply'
  | 'applied'
  | 'blocked_safety_check'
  | 'rolled_back';

export interface ComponentDescriptor {
  id: string;
  friendlyName: string;
  tier: UpdateTier;
  currentVersion: string;
  latestVersion: string;
  status: ComponentUpdateStatus;
  requiresRestart: boolean;
  plainEnglishNotice: string;
  lastCheckedAt: string;
  lastUpdatedAt: string | null;
}

export interface QuiesceDecision {
  safeToProceed: boolean;
  reason: string;
  plainEnglishMessage: string;
}

const SAFE_COMPONENT_VER_RE = /^v?\d+\.\d+\.\d+(?:[.-][a-zA-Z0-9]+)?$/;
const MAX_STAGE_ARTIFACT_BYTES = 256 * 1024;

function resolveDataRoot(): string {
  if (process.env.ML_POOLOPS_DATA_ROOT?.trim()) {
    return path.resolve(process.env.ML_POOLOPS_DATA_ROOT.trim());
  }
  if (process.env.ML_POOLOPS_USER_DATA_DIR?.trim()) {
    return path.dirname(path.resolve(process.env.ML_POOLOPS_USER_DATA_DIR.trim()));
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.resolve(localAppData, 'ML-PoolOps');
  }
  if (process.platform === 'darwin') {
    return path.resolve(os.homedir(), 'Library', 'Application Support', 'ML-PoolOps');
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.resolve(xdgData, 'ML-PoolOps');
}

export class ComponentUpdateRegistry {
  private readonly configDir: string;
  private readonly activeConfigPath: string;
  private readonly backupConfigPath: string;
  private components: Map<string, ComponentDescriptor>;

  constructor(
    initialAppVersion = `v${readPoolOpsPackageVersion()}`,
    initialCoreVersion = RECOMMENDED_CORE_VERSION
  ) {
    const dataRoot = resolveDataRoot();
    this.configDir = path.join(dataRoot, 'config');
    this.activeConfigPath = path.join(this.configDir, 'manifest.active.json');
    this.backupConfigPath = path.join(this.configDir, 'manifest.prev.json');
    const now = new Date().toISOString();
    const normApp = initialAppVersion.startsWith('v') ? initialAppVersion : `v${initialAppVersion}`;
    const normCore = initialCoreVersion.startsWith('v') ? initialCoreVersion : `v${initialCoreVersion}`;

    this.components = new Map<string, ComponentDescriptor>([
      [
        'protocol_config',
        {
          id: 'protocol_config',
          friendlyName: 'Network & Staking Settings',
          tier: 'hot_config',
          currentVersion: 'v1.0.0',
          latestVersion: 'v1.0.0',
          status: 'up_to_date',
          requiresRestart: false,
          plainEnglishNotice:
            'Local 127.0.0.1 RPC discovery, cookie sync, and official indexer failover settings are synchronized automatically.',
          lastCheckedAt: now,
          lastUpdatedAt: null,
        },
      ],
      [
        'mintlayer_core_binaries',
        {
          id: 'mintlayer_core_binaries',
          friendlyName: 'Mintlayer Core Node & Wallet',
          tier: 'versioned_binary',
          currentVersion: normCore,
          latestVersion: normCore,
          status: 'up_to_date',
          requiresRestart: true,
          plainEnglishNotice: `Monitored against Mintlayer Core GitHub Releases (tested compatible range ${SUPPORTED_CORE_RANGE_LABEL}). Live swaps run via ml-poolops-autoupdater.ps1 or manual verified extraction.`,
          lastCheckedAt: now,
          lastUpdatedAt: null,
        },
      ],
      [
        'app_bundle',
        {
          id: 'app_bundle',
          friendlyName: 'ML-PoolOps App & Dashboard',
          tier: 'asar_bundle',
          currentVersion: normApp,
          latestVersion: normApp,
          status: 'up_to_date',
          requiresRestart: true,
          plainEnglishNotice:
            'Monitored against TheFlyingHotDog/ml-poolops GitHub Releases. Unsigned community builds do not auto-install; download new releases and verify SHA256SUMS.txt manually.',
          lastCheckedAt: now,
          lastUpdatedAt: null,
        },
      ],
      [
        'electron_shell',
        {
          id: 'electron_shell',
          friendlyName: 'Windows 11 Desktop Runtime',
          tier: 'full_installer',
          currentVersion: process.versions.electron ? `v${process.versions.electron}` : 'v45.4.1',
          latestVersion: process.versions.electron ? `v${process.versions.electron}` : 'v45.4.1',
          status: 'up_to_date',
          requiresRestart: true,
          plainEnglishNotice:
            'Bundled inside ML-PoolOps GitHub Release Windows installers (updates manually when you install a verified new ML-PoolOps release).',
          lastCheckedAt: now,
          lastUpdatedAt: null,
        },
      ],
    ]);
  }

  public stageAndVerifyArtifact(params: {
    componentId: string;
    version: string;
    artifactContent: string | Buffer;
    expectedSha256: string;
  }): {
    ok: boolean;
    stagedDir: string;
    computedSha256: string;
    expectedSha256: string;
    message: string;
  } {
    const requestedId = String(params.componentId || '').trim();
    const requestedVer = String(params.version || '').trim();
    const expectedSha256 = String(params.expectedSha256 || '').trim().toLowerCase();
    const stagingRoot = path.resolve(resolveDataRoot(), 'updates', 'staging');

    if (!this.components.has(requestedId)) {
      return {
        ok: false,
        stagedDir: stagingRoot,
        computedSha256: '',
        expectedSha256,
        message: 'Unsupported componentId.',
      };
    }
    if (!SAFE_COMPONENT_VER_RE.test(requestedVer)) {
      return {
        ok: false,
        stagedDir: stagingRoot,
        computedSha256: '',
        expectedSha256,
        message: 'Invalid version format (expected semantic version such as v1.5.1).',
      };
    }

    const cleanId = requestedId;
    const cleanVer = requestedVer;
    const stagedDir = path.resolve(stagingRoot, cleanId, cleanVer);
    if (!isPathInside(stagedDir, stagingRoot) || stagedDir === stagingRoot) {
      return {
        ok: false,
        stagedDir: stagingRoot,
        computedSha256: '',
        expectedSha256,
        message: 'Refused staging directory outside updates/staging confinement.',
      };
    }

    const buf = Buffer.isBuffer(params.artifactContent)
      ? params.artifactContent
      : Buffer.from(params.artifactContent, 'utf8');
    if (buf.length === 0) {
      return {
        ok: false,
        stagedDir,
        computedSha256: '',
        expectedSha256,
        message: 'Staged artifact content must not be empty.',
      };
    }
    if (buf.length > MAX_STAGE_ARTIFACT_BYTES) {
      return {
        ok: false,
        stagedDir,
        computedSha256: '',
        expectedSha256,
        message: 'Staged artifact exceeds 256 KB verification limit.',
      };
    }

    let verifiedBuf: Buffer;
    let diskSha256: string;
    const artifactPath = path.join(stagedDir, 'payload.bin');
    try {
      fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
      hardenWindowsDirectoryAcl(stagingRoot);
      fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(artifactPath, buf, { mode: 0o600 });
      verifiedBuf = fs.readFileSync(artifactPath);
      diskSha256 = crypto.createHash('sha256').update(verifiedBuf).digest('hex').toLowerCase();
    } catch (err) {
      return {
        ok: false,
        stagedDir,
        computedSha256: '',
        expectedSha256,
        message:
          err instanceof Error
            ? `Unable to write staged artifact: ${err.message}`
            : 'Unable to write staged artifact to disk.',
      };
    }

    const matches =
      /^[a-f0-9]{64}$/.test(expectedSha256) &&
      crypto.timingSafeEqual(
        Buffer.from(diskSha256, 'hex'),
        Buffer.from(expectedSha256, 'hex')
      );
    const receipt = {
      componentId: cleanId,
      version: cleanVer,
      stagedAt: new Date().toISOString(),
      bytes: verifiedBuf.length,
      computedSha256: diskSha256,
      expectedSha256,
      verified: matches,
    };
    try {
      fs.writeFileSync(path.join(stagedDir, 'manifest.json'), JSON.stringify(receipt, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Non-fatal if manifest receipt cannot be written
    }

    const comp = this.components.get(cleanId);
    if (!matches) {
      try {
        fs.unlinkSync(artifactPath);
      } catch {
        // Ignore cleanup failure
      }
      if (comp) {
        comp.status = 'blocked_safety_check';
        comp.lastCheckedAt = new Date().toISOString();
        comp.plainEnglishNotice =
          'Blocked staged update for ' +
          comp.friendlyName +
          ' (' +
          cleanVer +
          ') because SHA-256 checksum verification failed.';
      }
      return {
        ok: false,
        stagedDir,
        computedSha256: diskSha256,
        expectedSha256,
        message:
          'SHA-256 mismatch for ' +
          cleanId +
          '@' +
          cleanVer +
          ': expected ' +
          expectedSha256 +
          ', got ' +
          diskSha256 +
          '.',
      };
    }

    if (comp) {
      comp.latestVersion = cleanVer.startsWith('v') ? cleanVer : 'v' + cleanVer;
      comp.status = 'ready_to_apply';
      comp.lastCheckedAt = new Date().toISOString();
      comp.plainEnglishNotice =
        'Staged and SHA-256 verified ' +
        comp.friendlyName +
        ' (' +
        comp.latestVersion +
        ') ready to apply.';
    }
    return {
      ok: true,
      stagedDir,
      computedSha256: diskSha256,
      expectedSha256,
      message: 'Staged and SHA-256 verified ' + cleanId + '@' + cleanVer + ' in ' + stagedDir + '.',
    };
  }

  public evaluateSafeWindow(
    inFlightTxCount: number,
    isInitialBlockDownload = false
  ): QuiesceDecision {
    if (isInitialBlockDownload) {
      return {
        safeToProceed: false,
        reason: 'node_ibd_active',
        plainEnglishMessage:
          'Waiting for node-daemon Initial Block Download (IBD) to finish before applying the update to protect the LMDB chainstate database.',
      };
    }
    if (inFlightTxCount > 0) {
      return {
        safeToProceed: false,
        reason: `in_flight_tx:${inFlightTxCount}`,
        plainEnglishMessage: `Waiting for ${inFlightTxCount} active wallet/staking transaction(s) to finish before applying the update so nothing is interrupted.`,
      };
    }
    return {
      safeToProceed: true,
      reason: 'idle_safe_window',
      plainEnglishMessage: 'No active transactions or IBD in progress - safe to apply the update now.',
    };
  }

  public recordCheck(id: string, latestVersion?: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    comp.lastCheckedAt = new Date().toISOString();
    if (latestVersion) comp.latestVersion = latestVersion;
    if (comp.latestVersion !== comp.currentVersion && comp.status === 'up_to_date') {
      comp.status = 'ready_to_apply';
      comp.plainEnglishNotice =
        id === 'app_bundle' || id === 'electron_shell'
          ? `A newer release (${comp.latestVersion}) for ${comp.friendlyName} is available on GitHub Releases (TheFlyingHotDog/ml-poolops). Download the installer and verify SHA256SUMS.txt manually.`
          : `A newer version (${comp.latestVersion}) for ${comp.friendlyName} is available on GitHub Releases. Review compatibility and apply via ml-poolops-autoupdater.ps1 or verified manual update.`;
    }
    return { ...comp };
  }

  public markWaitingForSafeWindow(
    id: string,
    inFlightTxCount: number,
    isInitialBlockDownload = false
  ): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    const decision = this.evaluateSafeWindow(inFlightTxCount, isInitialBlockDownload);
    comp.status = 'waiting_for_safe_window';
    comp.plainEnglishNotice = decision.plainEnglishMessage;
    return { ...comp };
  }

  public markApplied(id: string, appliedVersion: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    const now = new Date().toISOString();
    comp.currentVersion = appliedVersion;
    comp.latestVersion = appliedVersion;
    comp.status = 'applied';
    comp.lastUpdatedAt = now;
    comp.plainEnglishNotice = `${comp.friendlyName} updated to ${appliedVersion} safely. Your wallet keys, pools, and settings were kept untouched.`;
    return { ...comp };
  }

  public markSafetyRejected(id: string, friendlyReason: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    comp.status = 'blocked_safety_check';
    comp.plainEnglishNotice = `A safety check stopped the update for ${comp.friendlyName} (${friendlyReason}). Your current version stayed active so nothing could be harmed.`;
    return { ...comp };
  }

  public markRolledBack(id: string, restoredVersion: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    comp.currentVersion = restoredVersion;
    comp.status = 'rolled_back';
    comp.plainEnglishNotice = `${comp.friendlyName} was automatically restored to ${restoredVersion} to keep your node running smoothly.`;
    return { ...comp };
  }

  public saveHotConfig(payload: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
      hardenWindowsDirectoryAcl(this.configDir);
      if (fs.existsSync(this.activeConfigPath)) {
        fs.copyFileSync(this.activeConfigPath, this.backupConfigPath);
      }
      fs.writeFileSync(
        this.activeConfigPath,
        JSON.stringify({ savedAt: new Date().toISOString(), config: payload }, null, 2),
        { encoding: 'utf8', mode: 0o600 }
      );
    } catch {}
  }

  public listComponents(): ComponentDescriptor[] {
    return Array.from(this.components.values()).map((c) => ({ ...c }));
  }
}
