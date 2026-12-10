import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const targetDir = path.join(process.cwd(), 'src', 'server');
fs.mkdirSync(targetDir, { recursive: true });

const content = `import fs from 'fs';
import os from 'os';
import path from 'path';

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

function resolveDataRoot(): string {
  if (process.env.ML_POOLOPS_DATA_ROOT) {
    return path.resolve(process.env.ML_POOLOPS_DATA_ROOT);
  }
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.resolve(localAppData, 'ML-PoolOps');
}

export class ComponentUpdateRegistry {
  private readonly configDir: string;
  private readonly activeConfigPath: string;
  private readonly backupConfigPath: string;
  private components: Map<string, ComponentDescriptor>;

  constructor(initialAppVersion = 'v1.2.0', initialCoreVersion = 'v1.4.5') {
    const dataRoot = resolveDataRoot();
    this.configDir = path.join(dataRoot, 'config');
    this.activeConfigPath = path.join(this.configDir, 'manifest.active.json');
    this.backupConfigPath = path.join(this.configDir, 'manifest.prev.json');
    const now = new Date().toISOString();
    const normApp = initialAppVersion.startsWith('v') ? initialAppVersion : \`v\${initialAppVersion}\`;
    const normCore = initialCoreVersion.startsWith('v') ? initialCoreVersion : \`v\${initialCoreVersion}\`;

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
            'Your network and staking settings are up to date and apply automatically without interrupting anything.',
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
          plainEnglishNotice: 'Your Mintlayer Core node and wallet software are up to date.',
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
          plainEnglishNotice: 'Your ML-PoolOps dashboard and helper tools are up to date.',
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
          currentVersion: 'v45.4.1',
          latestVersion: 'v45.4.1',
          status: 'up_to_date',
          requiresRestart: true,
          plainEnglishNotice: 'Your Windows 11 desktop runtime is up to date.',
          lastCheckedAt: now,
          lastUpdatedAt: null,
        },
      ],
    ]);
  }

  public evaluateSafeWindow(inFlightTxCount: number): QuiesceDecision {
    if (inFlightTxCount > 0) {
      return {
        safeToProceed: false,
        reason: \`in_flight_tx:\${inFlightTxCount}\`,
        plainEnglishMessage: \`Waiting for \${inFlightTxCount} active wallet/staking transaction(s) to finish before applying the update so nothing is interrupted.\`,
      };
    }
    return {
      safeToProceed: true,
      reason: 'idle_safe_window',
      plainEnglishMessage: 'No active transactions in progress - safe to apply the update now.',
    };
  }

  public recordCheck(id: string, latestVersion?: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    comp.lastCheckedAt = new Date().toISOString();
    if (latestVersion) comp.latestVersion = latestVersion;
    if (comp.latestVersion !== comp.currentVersion && comp.status === 'up_to_date') {
      comp.status = 'ready_to_apply';
      comp.plainEnglishNotice = \`An update (\${comp.latestVersion}) for \${comp.friendlyName} is ready and will apply as soon as it is safe.\`;
    }
    return { ...comp };
  }

  public markWaitingForSafeWindow(id: string, inFlightTxCount: number): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    const decision = this.evaluateSafeWindow(inFlightTxCount);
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
    comp.plainEnglishNotice = \`\${comp.friendlyName} updated to \${appliedVersion} safely. Your wallet keys, pools, and settings were kept untouched.\`;
    return { ...comp };
  }

  public markSafetyRejected(id: string, friendlyReason: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    comp.status = 'blocked_safety_check';
    comp.plainEnglishNotice = \`A safety check stopped the update for \${comp.friendlyName} (\${friendlyReason}). Your current version stayed active so nothing could be harmed.\`;
    return { ...comp };
  }

  public markRolledBack(id: string, restoredVersion: string): ComponentDescriptor | null {
    const comp = this.components.get(id);
    if (!comp) return null;
    comp.currentVersion = restoredVersion;
    comp.status = 'rolled_back';
    comp.plainEnglishNotice = \`\${comp.friendlyName} was automatically restored to \${restoredVersion} to keep your node running smoothly.\`;
    return { ...comp };
  }

  public saveHotConfig(payload: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.configDir, { recursive: true });
      if (fs.existsSync(this.activeConfigPath)) {
        fs.copyFileSync(this.activeConfigPath, this.backupConfigPath);
      }
      fs.writeFileSync(
        this.activeConfigPath,
        JSON.stringify({ savedAt: new Date().toISOString(), config: payload }, null, 2),
        'utf8'
      );
    } catch {}
  }

  public listComponents(): ComponentDescriptor[] {
    return Array.from(this.components.values()).map((c) => ({ ...c }));
  }
}
`;

fs.writeFileSync(path.join(targetDir, 'componentUpdateRegistry.ts'), content, 'utf8');
console.log('Successfully wrote src/server/componentUpdateRegistry.ts');
