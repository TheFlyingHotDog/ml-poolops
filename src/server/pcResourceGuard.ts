import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AuditLogEntry,
  type PcResourceGuardState,
  type ResourceGuardBottleneck,
  type ResourceGuardScalingTier,
  type ResourceGuardTierPreview,
  type ResourceHealthLevel,
} from '../shared/types.ts';

/**
 * PC Resource Guard — Windows 11 Hardware Health, Safe Throttling & Low-Disk Emergency Brake
 *
 * 1. Live PC Health Gauges:
 *    - Samples real OS RAM, CPU load, and free SSD storage natively via Node `os` and `fs.statfsSync` (zero shell calls).
 *    - Warns clearly when free SSD drops below 15 GB or RAM stays above 85%.
 * 2. Automatic Safe Throttling & Hardware Node Limit:
 *    - Requires >= 8 GB total installed RAM and reserves a 25% free RAM buffer for Windows 11.
 *    - Calculates the maximum safe pool count for this machine and blocks exceeding it.
 *    - Tracks and reports recommended/active Windows `BelowNormal` vs. `Normal` CPU priority mode during heavy initial sync (OS process priority is coordinated with the Windows daemon/PowerShell launcher).
 * 3. 3D HUD Eco / Low-Power Mode:
 *    - Coordinates pausing 3D HUD background rendering/animations when toggled or minimized to the system tray.
 * 4. Low-Disk Emergency Brake (< 5 GB free SSD):
 *    - Automatically blocks new pool creation and raises a high-priority HUD alert before Windows runs out of storage.
 */

export type ResourceGuardDrill =
  | 'normal'
  | 'high_ram_warning'
  | 'low_disk_warning'
  | 'low_disk_emergency_brake'
  | 'heavy_initial_sync'
  | 'simulate_8gb_pc';

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity']
) => void;

type ContextProvider = () => {
  activePoolCount: number;
  isHeavySyncing: boolean;
};

type ChangedCallback = () => void;

const MIN_REQUIRED_RAM_GB = 8;
const MIN_REQUIRED_RAM_USABLE_TOLERANCE_GB = 7.5; // Allows 8 GB Windows 11 systems with iGPU hardware-reserved RAM (7.7-7.9 GiB usable)
const RAM_WARNING_PCT = 85;
const SSD_WARNING_GB = 15;
const SSD_EMERGENCY_GB = 5;

interface ScalingTierSpec {
  tier: ResourceGuardScalingTier;
  label: string;
  windowsBufferPct: number;
  baseGb: number;
  perPoolRamGb: number;
  poolsPerThread: number;
  minPools: number;
  tierCeiling: number;
  liveRamBrakePct: number;
}

const SCALING_TIER_ORDER: ResourceGuardScalingTier[] = [
  'conservative',
  'balanced',
  'high_capacity',
  'unrestricted',
];

const SCALING_TIER_SPECS: Record<ResourceGuardScalingTier, ScalingTierSpec> = {
  conservative: {
    tier: 'conservative',
    label: 'Conservative',
    windowsBufferPct: 25,
    baseGb: 4.5,
    perPoolRamGb: 0.75,
    poolsPerThread: 3,
    minPools: 2,
    tierCeiling: 50,
    liveRamBrakePct: 90,
  },
  balanced: {
    tier: 'balanced',
    label: 'Balanced',
    windowsBufferPct: 20,
    baseGb: 3.5,
    perPoolRamGb: 0.3,
    poolsPerThread: 6,
    minPools: 2,
    tierCeiling: 120,
    liveRamBrakePct: 90,
  },
  high_capacity: {
    tier: 'high_capacity',
    label: 'High Capacity',
    windowsBufferPct: 15,
    baseGb: 3.0,
    perPoolRamGb: 0.12,
    poolsPerThread: 12,
    minPools: 2,
    tierCeiling: MAX_GLOBAL_FLEET_POOLS,
    liveRamBrakePct: 90,
  },
  unrestricted: {
    tier: 'unrestricted',
    label: 'Unrestricted',
    windowsBufferPct: 10,
    baseGb: 2.5,
    perPoolRamGb: 0.08,
    poolsPerThread: 16,
    minPools: 1,
    tierCeiling: MAX_GLOBAL_FLEET_POOLS,
    liveRamBrakePct: 95,
  },
};

function round1(n: number): number {
  return Number(n.toFixed(1));
}

function captureCpuTotals(): { idle: number; total: number } {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }
  return { idle, total };
}

function resolveDiskProbeTargetPath(): string {
  const candidates: string[] = [];
  if (process.env.ML_POOLOPS_DATA_ROOT?.trim()) {
    candidates.push(path.resolve(process.env.ML_POOLOPS_DATA_ROOT.trim()));
  }
  if (process.env.ML_POOLOPS_USER_DATA_DIR?.trim()) {
    candidates.push(path.resolve(process.env.ML_POOLOPS_USER_DATA_DIR.trim()));
  }
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.resolve(localAppData, 'ML-PoolOps'));
    candidates.push(path.resolve(localAppData));
    const sysDrive = (process.env.SystemDrive || 'C:').trim();
    candidates.push(sysDrive.endsWith('\\') ? sysDrive : `${sysDrive}\\`);
  } else {
    const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    candidates.push(path.resolve(xdgData, 'ML-PoolOps'));
    candidates.push('/');
  }

  for (const raw of candidates) {
    let cur = raw;
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        if (fs.existsSync(cur)) {
          return cur;
        }
      } catch {
        break;
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
    const root = path.parse(raw).root;
    if (root) {
      try {
        if (fs.existsSync(root)) return root;
      } catch {
        // continue
      }
    }
  }
  return process.platform === 'win32' ? 'C:\\' : '/';
}

function sampleLiveDiskGb(): { totalGb: number; freeGb: number; probeFailed: boolean } {
  try {
    const targetPath = resolveDiskProbeTargetPath();
    const stat = fs.statfsSync(targetPath);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || totalBytes <= 0) {
      return { totalGb: 0, freeGb: 0, probeFailed: true };
    }
    const totalGb = Math.max(1, totalBytes / 1024 ** 3);
    const freeGb = Math.max(0, freeBytes / 1024 ** 3);
    return { totalGb: round1(totalGb), freeGb: round1(freeGb), probeFailed: false };
  } catch {
    // Fail conservatively instead of fabricating healthy free SSD capacity
    return { totalGb: 0, freeGb: 0, probeFailed: true };
  }
}

export class PcResourceGuard {
  private state: PcResourceGuardState;
  private readonly log: LogCallback;
  private readonly getContext: ContextProvider;
  private readonly onChanged: ChangedCallback;
  private prevCpu = captureCpuTotals();
  private cachedCpuLoadPct = 16;
  private cachedDisk: { totalGb: number; freeGb: number; probeFailed: boolean } = {
    totalGb: 0,
    freeGb: 0,
    probeFailed: true,
  };
  private cachedRam: { totalGb: number; usedGb: number; usedPct: number } = {
    totalGb: 16,
    usedGb: 6.4,
    usedPct: 40,
  };
  private cachedCpuCores = os.cpus().length || 4;
  private cachedSampledAt = new Date().toISOString();
  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private drillOverride: ResourceGuardDrill = 'normal';
  private lastBrakeLogged = false;
  private lastPriorityLogged: 'Normal' | 'BelowNormal' = 'Normal';

  constructor(
    log: LogCallback,
    getContext: ContextProvider,
    onChanged: ChangedCallback
  ) {
    this.log = log;
    this.getContext = getContext;
    this.onChanged = onChanged;

    this.state = {
      config: {
        ecoModeEnabled: true,
        belowNormalDuringSync: true,
        autoEnforceHardwareLimit: true,
        scalingTier: 'conservative',
        customPoolCap: MAX_GLOBAL_FLEET_POOLS,
        lowDiskBrakeEnabled: true,
      },
      metrics: {
        ramTotalGb: 16,
        ramUsedGb: 6.4,
        ramUsedPct: 40,
        ramStatus: 'green',
        ramLabel: 'Healthy',
        cpuLoadPct: 18,
        cpuCores: os.cpus().length || 4,
        cpuStatus: 'green',
        cpuLabel: 'Smooth',
        ssdTotalGb: 512,
        ssdFreeGb: 184.2,
        ssdUsedPct: 64,
        ssdStatus: 'green',
        ssdLabel: 'Plenty of Space',
        sampledAt: new Date().toISOString(),
        telemetrySource: 'live_os',
      },
      hardwareLimit: {
        minimumRequiredRamGb: MIN_REQUIRED_RAM_GB,
        globalHardCapPools: MAX_GLOBAL_FLEET_POOLS,
        activeTier: 'conservative',
        windowsReservedBufferPct: SCALING_TIER_SPECS.conservative.windowsBufferPct,
        windowsBufferGb: 4,
        availableForOrchestratorGb: 12,
        meetsMinimumRam: true,
        maxSafePools: 11,
        ramCapPools: 11,
        cpuCapPools: 24,
        limitingFactor: 'ram',
        liveRamPressureBrakePct: SCALING_TIER_SPECS.conservative.liveRamBrakePct,
        liveRamPressureBlocked: false,
        currentActivePools: 3,
        atHardwareCap: false,
        plainEnglishExplanation: '',
        tierPreviews: [],
      },
      cpuThrottling: {
        daemonPriority: 'Normal',
        syncHeavyActive: false,
        windowsPriorityNote:
          'Mainnet 100% synced — priority mode set to Normal Windows CPU priority (OS process priority adjustment is coordinated with the Windows daemon/PowerShell launcher).',
      },
      lowDiskBrake: {
        warningActive: false,
        emergencyBrakeActive: false,
        warningThresholdGb: SSD_WARNING_GB,
        emergencyThresholdGb: SSD_EMERGENCY_GB,
        bannerMessage: null,
      },
      warnings: [],
    };

    this.refreshLiveOsTelemetry();
    this.sampleAndEvaluate(false, false);
    this.sampleTimer = setInterval(() => {
      this.sampleAndEvaluate(true, true);
    }, 4000);
    this.sampleTimer.unref?.();
  }

  private refreshLiveOsTelemetry(): void {
    const liveRamTotalGb = round1(os.totalmem() / 1024 ** 3);
    const liveRamFreeGb = round1(os.freemem() / 1024 ** 3);
    const liveRamUsedGb = round1(Math.max(0, liveRamTotalGb - liveRamFreeGb));
    const liveRamUsedPct = Math.min(
      100,
      Math.max(1, Math.round((liveRamUsedGb / Math.max(1, liveRamTotalGb)) * 100))
    );
    this.cachedRam = {
      totalGb: liveRamTotalGb,
      usedGb: liveRamUsedGb,
      usedPct: liveRamUsedPct,
    };

    const nextCpu = captureCpuTotals();
    const idleDiff = nextCpu.idle - this.prevCpu.idle;
    const totalDiff = nextCpu.total - this.prevCpu.total;
    if (totalDiff > 0) {
      this.prevCpu = nextCpu;
      this.cachedCpuLoadPct = Math.min(
        100,
        Math.max(2, Math.round((1 - idleDiff / totalDiff) * 100))
      );
    }

    this.cachedCpuCores = os.cpus().length || 4;
    this.cachedDisk = sampleLiveDiskGb();
    this.cachedSampledAt = new Date().toISOString();
  }

  public dispose(): void {
    if (this.sampleTimer !== null) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
  }

  public computeTierPreview(
    tier: ResourceGuardScalingTier,
    ramTotalGb: number,
    cpuCores: number,
    customPoolCap = MAX_GLOBAL_FLEET_POOLS
  ): ResourceGuardTierPreview {
    const spec = SCALING_TIER_SPECS[tier];
    const safeCores = Math.max(1, Math.round(Number.isFinite(cpuCores) ? cpuCores : 4));
    const safeCustom = Number.isFinite(customPoolCap) ? customPoolCap : MAX_GLOBAL_FLEET_POOLS;
    const clampedCustomCap = Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(safeCustom)));

    if (tier === 'unrestricted') {
      const advisorySpec = SCALING_TIER_SPECS.high_capacity;
      const advisoryAvail = Math.max(
        0,
        ramTotalGb * (1 - advisorySpec.windowsBufferPct / 100) - advisorySpec.baseGb
      );
      const advisoryRamCap = Math.max(
        advisorySpec.minPools,
        Math.floor(advisoryAvail / advisorySpec.perPoolRamGb) + 1
      );
      const advisoryCpuCap = Math.max(
        advisorySpec.minPools,
        Math.floor(safeCores * advisorySpec.poolsPerThread)
      );
      return {
        tier,
        label: spec.label,
        maxPools: clampedCustomCap,
        ramCap: advisoryRamCap,
        cpuCap: advisoryCpuCap,
        windowsBufferPct: spec.windowsBufferPct,
        perPoolRamGb: spec.perPoolRamGb,
        poolsPerThread: spec.poolsPerThread,
        tierCeiling: MAX_GLOBAL_FLEET_POOLS,
        limitingFactor: 'unrestricted',
      };
    }

    if (ramTotalGb < MIN_REQUIRED_RAM_USABLE_TOLERANCE_GB) {
      return {
        tier,
        label: spec.label,
        maxPools: 0,
        ramCap: 0,
        cpuCap: Math.floor(safeCores * spec.poolsPerThread),
        windowsBufferPct: spec.windowsBufferPct,
        perPoolRamGb: spec.perPoolRamGb,
        poolsPerThread: spec.poolsPerThread,
        tierCeiling: spec.tierCeiling,
        limitingFactor: 'below_min_ram',
      };
    }

    const availableAfterBufferGb = Math.max(
      0,
      ramTotalGb * (1 - spec.windowsBufferPct / 100) - spec.baseGb
    );
    const ramCap = Math.max(
      spec.minPools,
      Math.floor(availableAfterBufferGb / spec.perPoolRamGb) + 1
    );
    const cpuCap = Math.max(spec.minPools, Math.floor(safeCores * spec.poolsPerThread));
    const unclamped = Math.min(ramCap, cpuCap);
    const effectiveCeiling = Math.min(spec.tierCeiling, MAX_GLOBAL_FLEET_POOLS);
    const maxPools = Math.max(spec.minPools, Math.min(effectiveCeiling, unclamped));

    let limitingFactor: ResourceGuardBottleneck;
    if (unclamped >= MAX_GLOBAL_FLEET_POOLS && spec.tierCeiling >= MAX_GLOBAL_FLEET_POOLS) {
      limitingFactor = 'global_ceiling';
    } else if (unclamped >= spec.tierCeiling) {
      limitingFactor = 'tier_ceiling';
    } else if (cpuCap < ramCap) {
      limitingFactor = 'cpu';
    } else {
      limitingFactor = 'ram';
    }

    return {
      tier,
      label: spec.label,
      maxPools,
      ramCap,
      cpuCap,
      windowsBufferPct: spec.windowsBufferPct,
      perPoolRamGb: spec.perPoolRamGb,
      poolsPerThread: spec.poolsPerThread,
      tierCeiling: spec.tierCeiling,
      limitingFactor,
    };
  }

  private computeSafePoolLimit(ramTotalGb: number, cpuCores: number): {
    meetsMinimumRam: boolean;
    activeTier: ResourceGuardScalingTier;
    windowsReservedBufferPct: number;
    windowsBufferGb: number;
    availableForOrchestratorGb: number;
    maxSafePools: number;
    ramCapPools: number;
    cpuCapPools: number;
    limitingFactor: ResourceGuardBottleneck;
    liveRamPressureBrakePct: number;
    tierPreviews: ResourceGuardTierPreview[];
    explanation: string;
  } {
    const activeTier = this.state.config.scalingTier;
    const spec = SCALING_TIER_SPECS[activeTier];
    const meetsMinimumRam = ramTotalGb >= MIN_REQUIRED_RAM_USABLE_TOLERANCE_GB;
    const windowsBufferGb = round1(ramTotalGb * (spec.windowsBufferPct / 100));
    const availableForOrchestratorGb = round1(Math.max(0, ramTotalGb - windowsBufferGb));
    const tierPreviews = SCALING_TIER_ORDER.map((tier) =>
      this.computeTierPreview(tier, ramTotalGb, cpuCores, this.state.config.customPoolCap)
    );
    const activePreview =
      tierPreviews.find((p) => p.tier === activeTier) ??
      this.computeTierPreview(activeTier, ramTotalGb, cpuCores, this.state.config.customPoolCap);

    if (activeTier === 'unrestricted') {
      return {
        meetsMinimumRam,
        activeTier,
        windowsReservedBufferPct: spec.windowsBufferPct,
        windowsBufferGb,
        availableForOrchestratorGb,
        maxSafePools: activePreview.maxPools,
        ramCapPools: activePreview.ramCap,
        cpuCapPools: activePreview.cpuCap,
        limitingFactor: 'unrestricted',
        liveRamPressureBrakePct: spec.liveRamBrakePct,
        tierPreviews,
        explanation: `Unrestricted Custom Override active (custom cap: ${activePreview.maxPools} / ${MAX_GLOBAL_FLEET_POOLS} shared-daemon pools). Static RAM/CPU caps are bypassed; the 5 GB SSD Emergency Brake and ${spec.liveRamBrakePct}% live RAM pressure brake remain active.`,
      };
    }

    if (!meetsMinimumRam) {
      return {
        meetsMinimumRam: false,
        activeTier,
        windowsReservedBufferPct: spec.windowsBufferPct,
        windowsBufferGb,
        availableForOrchestratorGb,
        maxSafePools: 0,
        ramCapPools: 0,
        cpuCapPools: activePreview.cpuCap,
        limitingFactor: 'below_min_ram',
        liveRamPressureBrakePct: spec.liveRamBrakePct,
        tierPreviews,
        explanation: `This PC has ${ramTotalGb} GB total RAM (below the ${MIN_REQUIRED_RAM_GB} GB minimum for Windows 11 + Mintlayer Mainnet). Spinning up new pools is blocked to prevent freezes.`,
      };
    }

    const factorPhrase =
      activePreview.limitingFactor === 'cpu'
        ? `CPU-bounded (${cpuCores} threads × ${spec.poolsPerThread} for 1s PoS slot scanning)`
        : activePreview.limitingFactor === 'global_ceiling'
          ? `at the ${MAX_GLOBAL_FLEET_POOLS}-pool shared-daemon ceiling`
          : activePreview.limitingFactor === 'tier_ceiling'
            ? `at the ${spec.label} tier ceiling (${spec.tierCeiling} pools)`
            : `RAM-bounded (${spec.windowsBufferPct}% Win 11 buffer + ${spec.perPoolRamGb} GB/pool budget)`;

    return {
      meetsMinimumRam: true,
      activeTier,
      windowsReservedBufferPct: spec.windowsBufferPct,
      windowsBufferGb,
      availableForOrchestratorGb,
      maxSafePools: activePreview.maxPools,
      ramCapPools: activePreview.ramCap,
      cpuCapPools: activePreview.cpuCap,
      limitingFactor: activePreview.limitingFactor,
      liveRamPressureBrakePct: spec.liveRamBrakePct,
      tierPreviews,
      explanation: `${spec.label} tier on ${ramTotalGb} GB RAM / ${cpuCores} CPU threads supports up to ${activePreview.maxPools} pools on one shared node-daemon + wallet-rpc-daemon (${factorPhrase}).`,
    };
  }

  public sampleAndEvaluate(emitChange: boolean, refreshOsSample = false): void {
    const ctx = this.getContext();
    if (refreshOsSample) {
      this.refreshLiveOsTelemetry();
    }
    const nowIso = this.cachedSampledAt;

    // Apply optional interactive drill overrides so novice users can test every safety guard live
    let ramTotalGb = this.cachedRam.totalGb;
    let ramUsedGb = this.cachedRam.usedGb;
    let ramUsedPct = this.cachedRam.usedPct;
    let cpuLoadPct = this.cachedCpuLoadPct;
    let cpuCores = this.cachedCpuCores;
    let ssdTotalGb = this.cachedDisk.totalGb;
    let ssdFreeGb = this.cachedDisk.freeGb;
    let ssdProbeFailed = this.cachedDisk.probeFailed;
    let syncHeavyActive = ctx.isHeavySyncing;

    if (this.drillOverride === 'high_ram_warning') {
      ramUsedPct = 91;
      ramUsedGb = round1(ramTotalGb * 0.91);
    } else if (this.drillOverride === 'low_disk_warning') {
      ssdFreeGb = 11.4;
      ssdProbeFailed = false;
    } else if (this.drillOverride === 'low_disk_emergency_brake') {
      ssdFreeGb = 3.2;
      ssdProbeFailed = false;
    } else if (this.drillOverride === 'heavy_initial_sync') {
      syncHeavyActive = true;
      cpuLoadPct = 78;
    } else if (this.drillOverride === 'simulate_8gb_pc') {
      ramTotalGb = 8;
      ramUsedGb = 5.4;
      ramUsedPct = 68;
      cpuCores = 4;
    }

    const ssdUsedPct = Math.min(
      100,
      Math.max(0, Math.round(((ssdTotalGb - ssdFreeGb) / Math.max(1, ssdTotalGb)) * 100))
    );

    const activeSpec = SCALING_TIER_SPECS[this.state.config.scalingTier];

    // Evaluate green / amber / red health status
    const ramStatus: ResourceHealthLevel =
      ramUsedPct >= 92 ? 'red' : ramUsedPct >= RAM_WARNING_PCT ? 'amber' : 'green';
    const ramLabel =
      ramStatus === 'red'
        ? 'Critical (>92% — Close background apps)'
        : ramStatus === 'amber'
          ? 'High (>85% — Memory Pressure Warning)'
          : `Healthy (${activeSpec.windowsBufferPct}% Windows Buffer Protected)`;

    const cpuStatus: ResourceHealthLevel =
      cpuLoadPct >= 90 ? 'red' : cpuLoadPct >= 70 ? 'amber' : 'green';
    const cpuLabel =
      cpuStatus === 'red'
        ? 'Heavy Load — Throttling Active'
        : cpuStatus === 'amber'
          ? syncHeavyActive
            ? 'Busy Syncing — Below Normal Priority Active'
            : 'Moderate Load'
          : 'Smooth & Responsive';

    const ssdStatus: ResourceHealthLevel =
      ssdProbeFailed || ssdFreeGb < SSD_EMERGENCY_GB
        ? 'red'
        : ssdFreeGb < SSD_WARNING_GB
          ? 'amber'
          : 'green';
    const ssdLabel =
      ssdProbeFailed
        ? 'Disk Probe Unavailable (Safety Brake)'
        : ssdStatus === 'red'
          ? 'Emergency Brake (< 5 GB Free)'
          : ssdStatus === 'amber'
            ? 'Low Space Warning (< 15 GB Free)'
            : 'Plenty of SSD Space';

    // Hardware pool cap calculation (RAM + CPU threads + selected scaling tier)
    const limitCalc = this.computeSafePoolLimit(ramTotalGb, cpuCores);
    const liveRamPressureBlocked = ramUsedPct >= limitCalc.liveRamPressureBrakePct;
    const atHardwareCap =
      limitCalc.maxSafePools === 0 || ctx.activePoolCount >= limitCalc.maxSafePools;

    // CPU priority policy reporting during heavy initial sync
    // (actual OS process priority changes are coordinated with the Windows daemon/PowerShell launcher)
    const daemonPriority: 'Normal' | 'BelowNormal' =
      syncHeavyActive && this.state.config.belowNormalDuringSync ? 'BelowNormal' : 'Normal';

    const windowsPriorityNote =
      daemonPriority === 'BelowNormal'
        ? 'Heavy initial blockchain sync detected — daemon priority mode switched to Below Normal (OS process priority for node-daemon.exe & wallet-rpc-daemon.exe is coordinated with the Windows daemon/PowerShell launcher so Windows 11 stays smooth and responsive).'
        : 'Mainnet synced — priority mode set to Normal Windows CPU priority (coordinates with the Windows daemon/PowerShell launcher to switch to Below Normal during heavy initial sync).';

    if (emitChange && daemonPriority !== this.lastPriorityLogged) {
      this.lastPriorityLogged = daemonPriority;
      this.log(
        'watchdog',
        daemonPriority === 'BelowNormal'
          ? 'PC Resource Guard: Switched daemon priority mode to Below Normal for heavy sync (coordinated with Windows launcher)'
          : 'PC Resource Guard: Restored Normal daemon priority mode after sync settled (coordinated with Windows launcher)',
        windowsPriorityNote,
        daemonPriority === 'BelowNormal' ? 'warning' : 'success'
      );
    }

    // Low-Disk Emergency Brake (< 5 GB, or conservative fail-closed if disk probe failed)
    const warningActive = ssdProbeFailed || ssdFreeGb < SSD_WARNING_GB;
    const emergencyBrakeActive =
      this.state.config.lowDiskBrakeEnabled && (ssdProbeFailed || ssdFreeGb < SSD_EMERGENCY_GB);
    const bannerMessage = ssdProbeFailed && emergencyBrakeActive
      ? 'Low-Disk Emergency Brake Active (disk free-space probe failed): New pool creation is conservatively paused until storage telemetry recovers.'
      : emergencyBrakeActive
        ? `Low-Disk Emergency Brake Active (${ssdFreeGb} GB free — below 5 GB threshold): New pool creation is automatically paused so Windows 11 does not run out of SSD storage. Free up disk space to resume.`
        : warningActive
          ? `Low SSD Storage Warning (${ssdFreeGb} GB free — below 15 GB recommended): Consider freeing disk space before blockchain growth triggers the 5 GB Emergency Brake.`
          : null;

    if (emitChange && emergencyBrakeActive && !this.lastBrakeLogged) {
      this.lastBrakeLogged = true;
      this.log(
        'watchdog',
        ssdProbeFailed
          ? 'Low-Disk Emergency Brake Triggered (SSD free-space probe unavailable)'
          : `Low-Disk Emergency Brake Triggered (${ssdFreeGb} GB free < 5 GB)`,
        'Automatically paused new pool creation to protect Windows 11 storage stability.',
        'critical'
      );
    } else if (emitChange && !emergencyBrakeActive && this.lastBrakeLogged) {
      this.lastBrakeLogged = false;
      this.log(
        'watchdog',
        `Low-Disk Emergency Brake Cleared (${ssdFreeGb} GB free)`,
        'SSD storage recovered above 5 GB safety threshold. Normal pool operations unlocked.',
        'success'
      );
    }

    // Plain-English active warnings
    const warnings: string[] = [];
    if (ssdProbeFailed && emergencyBrakeActive) {
      warnings.push(
        'Unable to read free SSD storage for the ML-PoolOps data volume. Low-Disk Emergency Brake conservatively paused new pool creation.'
      );
    } else if (emergencyBrakeActive) {
      warnings.push(
        `Free SSD storage is ${ssdFreeGb} GB (under 5 GB). Low-Disk Emergency Brake has paused new pool creation.`
      );
    } else if (warningActive) {
      warnings.push(
        `Free SSD storage dropped to ${ssdFreeGb} GB (below 15 GB warning threshold).`
      );
    }
    if (liveRamPressureBlocked) {
      warnings.push(
        `Live RAM usage reached ${ramUsedPct}% (>= ${limitCalc.liveRamPressureBrakePct}% safety gate). Spawning new pools is paused until memory drops; existing pools stay online.`
      );
    } else if (ramUsedPct >= RAM_WARNING_PCT) {
      warnings.push(
        `RAM memory usage is ${ramUsedPct}% (above 85%). Close unused browser tabs or keep 3D Eco Mode enabled.`
      );
    }
    if (!limitCalc.meetsMinimumRam && this.state.config.scalingTier !== 'unrestricted') {
      warnings.push(
        `Installed RAM (${ramTotalGb} GB) is below the 8 GB minimum required for safe Windows 11 staking.`
      );
    }
    if (ctx.activePoolCount > 50 && !this.state.config.ecoModeEnabled) {
      warnings.push(
        `Running ${ctx.activePoolCount} pools with 3D Eco Mode OFF — enable 3D HUD Eco Mode or Grid Layout to minimize GPU/CPU overhead.`
      );
    }

    this.state = {
      ...this.state,
      metrics: {
        ramTotalGb,
        ramUsedGb,
        ramUsedPct,
        ramStatus,
        ramLabel,
        cpuLoadPct,
        cpuCores,
        cpuStatus,
        cpuLabel,
        ssdTotalGb,
        ssdFreeGb,
        ssdUsedPct,
        ssdStatus,
        ssdLabel,
        sampledAt: nowIso,
        telemetrySource: this.drillOverride === 'normal' ? 'live_os' : 'drill_override',
      },
      hardwareLimit: {
        minimumRequiredRamGb: MIN_REQUIRED_RAM_GB,
        globalHardCapPools: MAX_GLOBAL_FLEET_POOLS,
        activeTier: limitCalc.activeTier,
        windowsReservedBufferPct: limitCalc.windowsReservedBufferPct,
        windowsBufferGb: limitCalc.windowsBufferGb,
        availableForOrchestratorGb: limitCalc.availableForOrchestratorGb,
        meetsMinimumRam: limitCalc.meetsMinimumRam,
        maxSafePools: limitCalc.maxSafePools,
        ramCapPools: limitCalc.ramCapPools,
        cpuCapPools: limitCalc.cpuCapPools,
        limitingFactor: limitCalc.limitingFactor,
        liveRamPressureBrakePct: limitCalc.liveRamPressureBrakePct,
        liveRamPressureBlocked,
        currentActivePools: ctx.activePoolCount,
        atHardwareCap,
        plainEnglishExplanation: limitCalc.explanation,
        tierPreviews: limitCalc.tierPreviews,
      },
      cpuThrottling: {
        daemonPriority,
        syncHeavyActive,
        windowsPriorityNote,
      },
      lowDiskBrake: {
        warningActive,
        emergencyBrakeActive,
        warningThresholdGb: SSD_WARNING_GB,
        emergencyThresholdGb: SSD_EMERGENCY_GB,
        bannerMessage,
      },
      warnings,
    };

    if (emitChange) {
      this.onChanged();
    }
  }

  public getState(): PcResourceGuardState {
    this.sampleAndEvaluate(false);
    return this.state;
  }

  public hydrateConfig(
    partial: Partial<PcResourceGuardState['config']>
  ): void {
    this.applyConfigPartial(partial);
    this.sampleAndEvaluate(false);
  }

  private applyConfigPartial(
    partial: Partial<PcResourceGuardState['config']>
  ): void {
    const prevCustomPoolCap = this.state.config.customPoolCap;
    const next = {
      ...this.state.config,
      ...partial,
    };

    if (partial.scalingTier !== undefined) {
      next.scalingTier = partial.scalingTier;
      next.autoEnforceHardwareLimit = partial.scalingTier !== 'unrestricted';
    } else if (partial.autoEnforceHardwareLimit !== undefined) {
      next.autoEnforceHardwareLimit = partial.autoEnforceHardwareLimit;
      if (!partial.autoEnforceHardwareLimit) {
        next.scalingTier = 'unrestricted';
      } else if (next.scalingTier === 'unrestricted') {
        next.scalingTier = 'conservative';
      }
    }

    if (typeof partial.customPoolCap === 'number' && Number.isFinite(partial.customPoolCap)) {
      next.customPoolCap = Math.max(
        1,
        Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(partial.customPoolCap))
      );
    } else {
      next.customPoolCap = Number.isFinite(prevCustomPoolCap)
        ? Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(prevCustomPoolCap)))
        : MAX_GLOBAL_FLEET_POOLS;
    }

    this.state.config = next;
  }

  public updateConfig(
    partial: Partial<PcResourceGuardState['config']>
  ): void {
    this.applyConfigPartial(partial);
    this.sampleAndEvaluate(false);
    const tierSpec = SCALING_TIER_SPECS[this.state.config.scalingTier];
    const capSummary =
      this.state.config.scalingTier === 'unrestricted'
        ? `Unrestricted Override (${this.state.config.customPoolCap}/${MAX_GLOBAL_FLEET_POOLS})`
        : `${tierSpec.label} (${this.state.hardwareLimit.maxSafePools} pools max)`;
    this.log(
      'watchdog',
      `Updated PC Resource Guard scaling tier to ${tierSpec.label}`,
      `Scaling Tier: ${capSummary} · 3D Eco Mode: ${this.state.config.ecoModeEnabled ? 'ON' : 'OFF'} · Below-Normal Sync Priority: ${this.state.config.belowNormalDuringSync ? 'ON' : 'OFF'} · 5 GB Low-Disk Brake: ${this.state.config.lowDiskBrakeEnabled ? 'ON' : 'OFF'}.`,
      this.state.config.scalingTier === 'unrestricted' ? 'warning' : 'info'
    );
    this.onChanged();
  }

  public triggerDrill(drill: ResourceGuardDrill): void {
    this.drillOverride = drill;
    this.sampleAndEvaluate(true);
    if (drill === 'normal') {
      this.log(
        'watchdog',
        'PC Resource Guard returned to live OS telemetry',
        `Live readings: RAM ${this.state.metrics.ramUsedPct}% (${this.state.metrics.ramTotalGb} GB) · CPU ${this.state.metrics.cpuLoadPct}% · Free SSD ${this.state.metrics.ssdFreeGb} GB.`,
        'success'
      );
    }
  }

  /**
   * Server-side enforcement gate called before creating any additional pools.
   */
  public canScalePoolsTo(
    requestedPoolCount: number,
    currentActivePools: number,
    isSimulationSandbox = false
  ): { allowed: boolean; reason?: string } {
    this.sampleAndEvaluate(false);

    // Always allow scaling down or staying at the same count
    if (requestedPoolCount <= currentActivePools) {
      return { allowed: true };
    }

    if (requestedPoolCount > MAX_GLOBAL_FLEET_POOLS) {
      return {
        allowed: false,
        reason: `Requested ${requestedPoolCount} pools exceeds the ${MAX_GLOBAL_FLEET_POOLS}-pool shared-daemon ceiling (keeps wallet-rpc-daemon's 1s PoS slot scan responsive on a single node-daemon).`,
      };
    }

    if (this.state.lowDiskBrake.emergencyBrakeActive) {
      return {
        allowed: false,
        reason: `Low-Disk Emergency Brake active (${this.state.metrics.ssdFreeGb} GB free < 5 GB). Free up SSD space before creating new pools.`,
      };
    }

    // In Simulation Sandbox on small non-Windows preview containers (without an active drill),
    // do not block simulated practice pools solely because the cloud container has < 8 GB RAM.
    const bypassContainerRamInSim =
      isSimulationSandbox &&
      process.platform !== 'win32' &&
      this.drillOverride === 'normal' &&
      !this.state.hardwareLimit.meetsMinimumRam;

    // Live OS RAM pressure gate across ALL tiers (never stops running pools; only blocks spawning new ones)
    if (!bypassContainerRamInSim && this.state.hardwareLimit.liveRamPressureBlocked) {
      return {
        allowed: false,
        reason: `Live RAM Pressure Brake active (${this.state.metrics.ramUsedPct}% used >= ${this.state.hardwareLimit.liveRamPressureBrakePct}% threshold). Free memory before spawning new pools.`,
      };
    }

    const activeTier = this.state.config.scalingTier;
    if (activeTier !== 'unrestricted' && !this.state.hardwareLimit.meetsMinimumRam && !bypassContainerRamInSim) {
      return {
        allowed: false,
        reason: `PC has ${this.state.metrics.ramTotalGb} GB RAM (minimum 8 GB required for ${SCALING_TIER_SPECS[activeTier].label} tier). Blocked new pool creation to keep Windows 11 stable.`,
      };
    }

    if (!bypassContainerRamInSim && requestedPoolCount > this.state.hardwareLimit.maxSafePools) {
      const tierLabel = SCALING_TIER_SPECS[activeTier].label;
      const upgradeHint =
        activeTier === 'conservative'
          ? ' Switch to Balanced or High Capacity in PC & VPN Protection to scale higher safely.'
          : activeTier === 'balanced'
            ? ' Switch to High Capacity in PC & VPN Protection to scale higher on your shared daemon.'
            : activeTier === 'high_capacity'
              ? ' Raise the tier to Unrestricted Override in PC & VPN Protection if you want a custom cap up to 250.'
              : '';
      return {
        allowed: false,
        reason: `PC Resource Guard (${tierLabel} tier) blocked spinning up ${requestedPoolCount} pools: cap is ${this.state.hardwareLimit.maxSafePools} pools (${this.state.metrics.ramTotalGb} GB RAM / ${this.state.metrics.cpuCores} threads).${upgradeHint}`,
      };
    }

    return { allowed: true };
  }
}
