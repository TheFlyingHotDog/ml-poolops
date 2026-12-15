import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AuditLogEntry,
  type DesktopPowerEventPayload,
  type HostPowerSource,
  type PcResourceGuardState,
  type ResourceGuardBottleneck,
  type ResourceGuardEnforcementMode,
  type ResourceGuardScalingTier,
  type ResourceGuardTierPreview,
  type ResourceHealthLevel,
  type UpsPowerGuardConfig,
  type UpsPowerStatus,
} from '../shared/types.ts';

/**
 * PC Resource Guard — Windows 11 Hardware Health, Honest Priority Reporting,
 * Low-Disk Emergency & Critical (<2 GB) Guards & UPS/Battery Power Guard
 *
 * 1. Live PC Health Gauges:
 *    - Samples real OS RAM, CPU load, and free SSD storage natively via Node `os` and `fs.statfsSync`.
 *    - Probes the real configured chain data volume (`dataDirProbePath`) and measures actual `mainnet-ssd/`
 *      size asynchronously (never hardcoding disk size or fake initial CPU percentages).
 *    - Applies 3-sample hysteresis/debounce before flipping alert states and emitting audit logs.
 * 2. Honest CPU Priority & Hardware Pool Cap:
 *    - Requires >= 8 GB total installed RAM (except Unrestricted override) and reserves a Windows RAM buffer.
 *    - Refreshes live telemetry inside `canScalePoolsTo()` whenever the last sample is older than 1s.
 *    - Reports `cpuThrottling.enforcementMode` honestly (`'enforced'` ONLY when `os.setPriority` succeeds
 *      on verified managed daemon PIDs; otherwise `'ps_script_only'` or `'reported_only'`).
 * 3. Low-Disk Emergency Brake (< 5 GB) & Critical Quiesce Guard (< 2 GB):
 *    - Server-side enforces Low-Disk Brake ON in Unrestricted tier.
 *    - Signals `< 2 GB` critical disk state via `criticalDiskActionPending` + callback so orchestrator
 *      can warn critically or gracefully quiesce `node_shutdown` before LMDB corruption.
 * 4. UPS / Battery Power Guard (Electron powerMonitor events).
 */

export type ResourceGuardDrill =
  | 'normal'
  | 'high_ram_warning'
  | 'low_disk_warning'
  | 'low_disk_emergency_brake'
  | 'critical_disk_quiesce'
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
  managedDaemonPids?: number[];
  watchdogManagesPriority?: boolean;
};

type ChangedCallback = () => void;

export type CriticalDiskCallback = (info: {
  freeGb: number;
  probePath: string;
  autoQuiesceEnabled: boolean;
  reason: string;
}) => void;

export const DEFAULT_HYSTERESIS_SAMPLES = 3;
export const SSD_CRITICAL_GB = 2;

const MIN_REQUIRED_RAM_GB = 8;
const MIN_REQUIRED_RAM_USABLE_TOLERANCE_GB = 7.5; // Allows 8 GB Windows 11 systems with iGPU hardware-reserved RAM (7.7-7.9 GiB usable)
const RAM_WARNING_PCT = 85;
const RAM_CRITICAL_PCT = 92;
const CPU_HIGH_PCT = 90;
const SSD_WARNING_GB = 15;
const SSD_EMERGENCY_GB = 5;
const CHAIN_DIR_MEASURE_TTL_MS = 60_000;
const FRESH_TELEMETRY_MAX_AGE_MS = 1_000;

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

export interface HysteresisState {
  active: boolean;
  consecutiveMatches: number;
  thresholdSamples: number;
}

export function createHysteresisState(
  thresholdSamples = DEFAULT_HYSTERESIS_SAMPLES,
  initialActive = false
): HysteresisState {
  const safeThreshold = Math.max(1, Math.min(10, Math.round(thresholdSamples)));
  return {
    active: initialActive,
    consecutiveMatches: 0,
    thresholdSamples: safeThreshold,
  };
}

/**
 * Pure N-sample hysteresis evaluator preventing transient spikes from flapping alerts/logs.
 * Requires `thresholdSamples` consecutive matching samples to flip `active` either ON or OFF.
 */
export function evaluateHysteresisTransition(
  current: HysteresisState,
  conditionMet: boolean
): { next: HysteresisState; flipped: boolean } {
  const threshold = Math.max(1, Math.round(current.thresholdSamples || DEFAULT_HYSTERESIS_SAMPLES));
  if (conditionMet === current.active) {
    return {
      next: {
        active: current.active,
        consecutiveMatches: 0,
        thresholdSamples: threshold,
      },
      flipped: false,
    };
  }

  const nextCount = current.consecutiveMatches + 1;
  if (nextCount >= threshold) {
    return {
      next: {
        active: conditionMet,
        consecutiveMatches: 0,
        thresholdSamples: threshold,
      },
      flipped: true,
    };
  }

  return {
    next: {
      active: current.active,
      consecutiveMatches: nextCount,
      thresholdSamples: threshold,
    },
    flipped: false,
  };
}

function round1(n: number): number {
  return Number(n.toFixed(1));
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function round4(n: number): number {
  return Number(n.toFixed(4));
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

function resolveDefaultChainDataDir(): string {
  if (process.env.ML_POOLOPS_DATA_ROOT?.trim()) {
    return path.resolve(process.env.ML_POOLOPS_DATA_ROOT.trim(), 'mainnet-ssd');
  }
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.resolve(localAppData, 'ML-PoolOps', 'mainnet-ssd');
  }
  const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.resolve(xdgData, 'ML-PoolOps', 'mainnet-ssd');
}

function resolveDiskProbeTargetPath(customDataDir?: string | null): string {
  const candidates: string[] = [];
  if (typeof customDataDir === 'string' && customDataDir.trim().length > 0) {
    candidates.push(path.resolve(customDataDir.trim()));
  }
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

function sampleLiveDiskGb(customDataDir?: string | null): {
  totalGb: number;
  freeGb: number;
  probeFailed: boolean;
  probePath: string;
} {
  const targetPath = resolveDiskProbeTargetPath(customDataDir);
  try {
    const stat = fs.statfsSync(targetPath);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes) || totalBytes <= 0) {
      return { totalGb: 0, freeGb: 0, probeFailed: true, probePath: targetPath };
    }
    const totalGb = Math.max(1, totalBytes / 1024 ** 3);
    const freeGb = Math.max(0, freeBytes / 1024 ** 3);
    // Floor to 2 decimal places (never round up) so 1.96 GB cannot round to 2.0 GB
    // and escape the < 2 GB critical LMDB floor or < 5 GB emergency brake (L7).
    const flooredFreeGb = Math.floor(freeGb * 100) / 100;
    return {
      totalGb: round1(totalGb),
      freeGb: flooredFreeGb,
      probeFailed: false,
      probePath: targetPath,
    };
  } catch {
    // Fail conservatively instead of fabricating healthy free SSD capacity
    return { totalGb: 0, freeGb: 0, probeFailed: true, probePath: targetPath };
  }
}

/**
 * Asynchronously measures total file bytes inside a directory without following symlinks/junctions.
 * Returns `null` if the directory does not exist or cannot be read.
 */
export async function measureDirectorySizeBytes(
  dirPath: string,
  maxDepth = 8,
  maxEntries = 20_000
): Promise<number | null> {
  if (!dirPath || !dirPath.trim()) return null;
  const resolved = path.resolve(dirPath.trim());
  try {
    const rootStat = await fs.promises.lstat(resolved);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }

  let totalBytes = 0;
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: resolved, depth: 0 }];

  while (stack.length > 0 && visited < maxEntries) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isFile()) {
        try {
          const st = await fs.promises.lstat(fullPath);
          if (st.isFile() && !st.isSymbolicLink() && Number.isFinite(st.size) && st.size > 0) {
            totalBytes += st.size;
          }
        } catch {
          // Ignore transient file locks during live LMDB/SQLite writes
        }
      }
    }
  }

  return totalBytes;
}

// ---------------------------------------------------------------------------
// UPS / Battery Power Guard Pure Helpers (Electron powerMonitor)
// ---------------------------------------------------------------------------

export interface PowerEvaluationInput {
  powerSource: HostPowerSource;
  batteryPercent: number | null;
  estimatedRuntimeMinutes: number | null;
  config: UpsPowerGuardConfig;
}

export interface UpsPowerThresholdEvaluation {
  onBatteryOrUps: boolean;
  isCriticalPower: boolean;
  shouldAutoQuiesce: boolean;
  reason: string | null;
}

export function evaluateUpsPowerThreshold(
  input: PowerEvaluationInput
): UpsPowerThresholdEvaluation {
  const onBatteryOrUps = input.powerSource === 'battery' || input.powerSource === 'ups';
  if (!onBatteryOrUps) {
    return {
      onBatteryOrUps: false,
      isCriticalPower: false,
      shouldAutoQuiesce: false,
      reason: null,
    };
  }

  const thresholdPct = Math.max(5, Math.min(50, Math.round(input.config.criticalPowerThresholdPct)));
  const thresholdMin = Math.max(
    1,
    Math.min(60, Math.round(input.config.criticalRuntimeMinutes ?? 5))
  );

  const pctCritical =
    input.batteryPercent !== null &&
    Number.isFinite(input.batteryPercent) &&
    input.batteryPercent <= thresholdPct;
  const runtimeCritical =
    input.estimatedRuntimeMinutes !== null &&
    Number.isFinite(input.estimatedRuntimeMinutes) &&
    input.estimatedRuntimeMinutes <= thresholdMin;

  const isCriticalPower = pctCritical || runtimeCritical;
  if (!isCriticalPower) {
    return {
      onBatteryOrUps: true,
      isCriticalPower: false,
      shouldAutoQuiesce: false,
      reason: null,
    };
  }

  const details: string[] = [];
  if (pctCritical && input.batteryPercent !== null) {
    details.push(`${Math.round(input.batteryPercent)}% charge <= ${thresholdPct}% threshold`);
  }
  if (runtimeCritical && input.estimatedRuntimeMinutes !== null) {
    details.push(`${Math.round(input.estimatedRuntimeMinutes)} min runtime <= ${thresholdMin} min threshold`);
  }

  const label = input.powerSource === 'ups' ? 'UPS' : 'Battery';
  const reason = `${label} power critical (${details.join('; ')}) — graceful daemon quiesce recommended to protect wallet SQLite & LMDB chainstate.`;
  return {
    onBatteryOrUps: true,
    isCriticalPower: true,
    shouldAutoQuiesce: Boolean(input.config.autoQuiesceOnCriticalPower),
    reason,
  };
}

export class PcResourceGuard {
  private state: PcResourceGuardState;
  private readonly log: LogCallback;
  private readonly getContext: ContextProvider;
  private readonly onChanged: ChangedCallback;
  private prevCpu = captureCpuTotals();
  private cachedCpuLoadPct = 0;
  private customDataDirProbePath: string | null = null;
  private cachedDisk: {
    totalGb: number;
    freeGb: number;
    probeFailed: boolean;
    probePath: string;
  } = {
    totalGb: 0,
    freeGb: 0,
    probeFailed: true,
    probePath: resolveDiskProbeTargetPath(null),
  };
  private cachedRam: { totalGb: number; usedGb: number; usedPct: number } = {
    totalGb: 16,
    usedGb: 0,
    usedPct: 0,
  };
  private cachedCpuCores = os.cpus().length || 4;
  private cachedSampledAt = new Date().toISOString();
  private lastOsSampleMs = 0;

  // Real chain data directory size cache
  private cachedMeasuredChainDirGb: number | null = null;
  private cachedMeasuredChainDirPath: string | null = null;
  private cachedMeasuredChainDirAtMs = 0;
  private chainDirMeasureInFlight: Promise<number | null> | null = null;

  // Honest priority enforcement state
  private managedDaemonPids: number[] = [];
  private watchdogManagesPriority = false;
  private lastAppliedPriority: 'Normal' | 'BelowNormal' | null = null;
  private lastEnforcedPids: number[] = [];
  private lastEnforcedPidsKey = '';
  private lastEnforcementMode: ResourceGuardEnforcementMode = 'reported_only';

  // 3-sample hysteresis states for alert/log anti-flapping
  private lowDiskWarningHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  private lowDiskBrakeHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  private criticalDiskHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  private ramWarningHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  private ramCriticalHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  private ramPressureHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  private cpuHighHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);

  private sampleTimer: ReturnType<typeof setInterval> | null = null;
  private initialCpuTimer: ReturnType<typeof setTimeout> | null = null;
  private drillOverride: ResourceGuardDrill = 'normal';
  private lastBrakeLogged = false;
  private lastCriticalDiskLogged = false;
  private lastPriorityLogged: 'Normal' | 'BelowNormal' = 'Normal';
  private criticalDiskCallback: CriticalDiskCallback | null = null;

  // UPS / Battery Power Guard state & config (updated by Electron powerMonitor)
  private upsPowerConfig: UpsPowerGuardConfig = {
    criticalPowerThresholdPct: 15,
    criticalRuntimeMinutes: 5,
    autoQuiesceOnCriticalPower: true,
  };
  private upsPowerStatus: UpsPowerStatus = {
    powerSource: 'ac',
    batteryPercent: null,
    estimatedRuntimeMinutes: null,
    criticalPowerThresholdPct: 15,
    autoQuiesceOnCriticalPower: true,
    lastPowerEvent: null,
    lastPowerEventAt: null,
    quiesceTriggered: false,
    lastCheckedAt: null,
    probeError: null,
  };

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
        belowNormalDuringSync: true,
        autoEnforceHardwareLimit: true,
        scalingTier: 'conservative',
        customPoolCap: MAX_GLOBAL_FLEET_POOLS,
        lowDiskBrakeEnabled: true,
        autoQuiesceOnCriticalDisk: false,
      },
      metrics: {
        ramTotalGb: 16,
        ramUsedGb: 0,
        ramUsedPct: 0,
        ramStatus: 'green',
        ramLabel: 'Healthy',
        cpuLoadPct: 0,
        cpuCores: os.cpus().length || 4,
        cpuStatus: 'green',
        cpuLabel: 'Smooth & Responsive',
        ssdTotalGb: 0,
        ssdFreeGb: 0,
        ssdUsedPct: 0,
        ssdStatus: 'green',
        ssdLabel: 'Checking SSD Space',
        sampledAt: new Date().toISOString(),
        telemetrySource: 'live_os',
        dataDirProbePath: this.cachedDisk.probePath,
        measuredChainDirGb: null,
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
          'Mainnet synced — priority policy is Normal (reported only; no OS process priority change applied by Node).',
        enforcementMode: 'reported_only',
        enforcedPids: [],
      },
      lowDiskBrake: {
        warningActive: false,
        emergencyBrakeActive: false,
        warningThresholdGb: SSD_WARNING_GB,
        emergencyThresholdGb: SSD_EMERGENCY_GB,
        bannerMessage: null,
        hysteresisSampleCount: 0,
        hysteresisThresholdSamples: DEFAULT_HYSTERESIS_SAMPLES,
        criticalDiskActionPending: false,
        criticalDiskActionReason: null,
      },
      warnings: [],
    };

    this.refreshLiveOsTelemetry();
    // M24: Fail closed at boot — if the host is already below disk safety thresholds
    // when ML-PoolOps starts, activate low-disk/critical hysteresis immediately instead
    // of leaving an 8-second post-boot window where daemons can launch onto a full SSD.
    this.seedInitialDiskHysteresisFromCurrentSample();
    this.sampleAndEvaluate(false, false);

    // Compute a real short CPU delta after 250ms instead of showing a fabricated 16% initial value
    this.initialCpuTimer = setTimeout(() => {
      this.initialCpuTimer = null;
      this.sampleAndEvaluate(true, true);
    }, 250);
    this.initialCpuTimer.unref?.();

    this.sampleTimer = setInterval(() => {
      this.sampleAndEvaluate(true, true);
      if (Date.now() - this.cachedMeasuredChainDirAtMs >= CHAIN_DIR_MEASURE_TTL_MS) {
        void this.measureChainDataDirGb().catch(() => null);
      }
    }, 4000);
    this.sampleTimer.unref?.();

    // Non-blocking initial real chain directory size probe
    void this.measureChainDataDirGb().catch(() => null);
  }

  public setDataDirProbePath(dir: string | null | undefined): void {
    const trimmed = typeof dir === 'string' ? dir.trim() : '';
    const nextPath = trimmed.length > 0 ? path.resolve(trimmed) : null;
    if (nextPath === this.customDataDirProbePath) return;
    this.customDataDirProbePath = nextPath;
    this.cachedMeasuredChainDirAtMs = 0;
    this.cachedMeasuredChainDirPath = null;
    this.cachedDisk = sampleLiveDiskGb(this.customDataDirProbePath);
    this.sampleAndEvaluate(true, false);
    void this.measureChainDataDirGb(nextPath ?? undefined, true).catch(() => null);
  }

  private seedInitialDiskHysteresisFromCurrentSample(): void {
    const failed = this.cachedDisk.probeFailed;
    const freeGb = this.cachedDisk.freeGb;
    if (failed || freeGb < SSD_WARNING_GB) {
      this.lowDiskWarningHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, true);
    }
    if (failed || freeGb < SSD_EMERGENCY_GB) {
      this.lowDiskBrakeHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, true);
    }
    if (!failed && freeGb < SSD_CRITICAL_GB) {
      this.criticalDiskHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, true);
    }
  }

  /**
   * M24: Synchronous live disk check invoked immediately before daemon startup / scaling.
   * Ensures a full SSD or probe failure activates the brake immediately without waiting
   * for the 3-sample (8-second) background hysteresis window.
   */
  public refreshDiskProbeSyncIfPending(): void {
    if (this.drillOverride !== 'normal') return;
    this.cachedDisk = sampleLiveDiskGb(this.customDataDirProbePath);
    this.lastOsSampleMs = Date.now();
    this.cachedSampledAt = new Date(this.lastOsSampleMs).toISOString();
    const failed = this.cachedDisk.probeFailed;
    const freeGb = this.cachedDisk.freeGb;
    if (failed || freeGb < SSD_EMERGENCY_GB) {
      this.lowDiskBrakeHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, true);
      this.lowDiskWarningHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, true);
    }
    if (!failed && freeGb < SSD_CRITICAL_GB) {
      this.criticalDiskHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, true);
    }
    this.sampleAndEvaluate(false, false);
  }

  public setManagedDaemonPids(pids: number[]): void {
    const clean = Array.from(
      new Set(
        (pids || []).filter(
          (pid) => typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid
        )
      )
    );
    this.managedDaemonPids = clean;
    this.lastAppliedPriority = null;
    this.lastEnforcedPidsKey = '';
    this.sampleAndEvaluate(false, false);
  }

  public setWatchdogManagesPriority(managed: boolean): void {
    this.watchdogManagesPriority = Boolean(managed);
    this.sampleAndEvaluate(false, false);
  }

  public setCriticalDiskCallback(cb: CriticalDiskCallback | null): void {
    this.criticalDiskCallback = cb;
  }

  /**
   * Attempts real OS process priority enforcement via `os.setPriority` ONLY on explicitly
   * verified managed daemon PIDs. Returns `'enforced'` only when at least one PID succeeds.
   */
  public tryApplyProcessPriority(
    pids: number[],
    priority: 'Normal' | 'BelowNormal'
  ): { enforcementMode: ResourceGuardEnforcementMode; enforcedPids: number[] } {
    const validPids = Array.from(
      new Set(
        (pids || []).filter(
          (pid) => typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid
        )
      )
    );
    if (validPids.length === 0) {
      return {
        enforcementMode: this.watchdogManagesPriority ? 'ps_script_only' : 'reported_only',
        enforcedPids: [],
      };
    }

    const osPrio =
      priority === 'BelowNormal'
        ? os.constants.priority.PRIORITY_BELOW_NORMAL
        : os.constants.priority.PRIORITY_NORMAL;
    const enforced: number[] = [];
    for (const pid of validPids) {
      try {
        os.setPriority(pid, osPrio);
        enforced.push(pid);
      } catch {
        // Process exited or insufficient permissions — never fabricate enforcement
      }
    }

    if (enforced.length > 0) {
      return { enforcementMode: 'enforced', enforcedPids: enforced };
    }
    return {
      enforcementMode: this.watchdogManagesPriority ? 'ps_script_only' : 'reported_only',
      enforcedPids: [],
    };
  }

  public async measureChainDataDirGb(
    dir?: string,
    forceRefresh = false
  ): Promise<number | null> {
    const targetDir =
      typeof dir === 'string' && dir.trim().length > 0
        ? path.resolve(dir.trim())
        : this.customDataDirProbePath || resolveDefaultChainDataDir();

    const now = Date.now();
    if (
      !forceRefresh &&
      this.cachedMeasuredChainDirPath === targetDir &&
      now - this.cachedMeasuredChainDirAtMs < CHAIN_DIR_MEASURE_TTL_MS
    ) {
      return this.cachedMeasuredChainDirGb;
    }

    if (this.chainDirMeasureInFlight && !forceRefresh) {
      return this.chainDirMeasureInFlight;
    }

    const task = (async () => {
      const bytes = await measureDirectorySizeBytes(targetDir);
      const measuredGb = bytes === null ? null : round2(bytes / 1024 ** 3);
      this.cachedMeasuredChainDirGb = measuredGb;
      this.cachedMeasuredChainDirPath = targetDir;
      this.cachedMeasuredChainDirAtMs = Date.now();
      this.state.metrics.measuredChainDirGb = measuredGb;
      this.onChanged();
      return measuredGb;
    })();

    this.chainDirMeasureInFlight = task;
    try {
      return await task;
    } finally {
      if (this.chainDirMeasureInFlight === task) {
        this.chainDirMeasureInFlight = null;
      }
    }
  }

  private refreshLiveOsTelemetry(): void {
    const liveRamTotalGb = round1(os.totalmem() / 1024 ** 3);
    const liveRamFreeGb = round1(os.freemem() / 1024 ** 3);
    const liveRamUsedGb = round1(Math.max(0, liveRamTotalGb - liveRamFreeGb));
    const liveRamUsedPct = Math.min(
      100,
      Math.max(0, Math.round((liveRamUsedGb / Math.max(1, liveRamTotalGb)) * 100))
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
        Math.max(0, Math.round((1 - idleDiff / totalDiff) * 100))
      );
    }

    this.cachedCpuCores = os.cpus().length || 4;
    this.cachedDisk = sampleLiveDiskGb(this.customDataDirProbePath);
    this.lastOsSampleMs = Date.now();
    this.cachedSampledAt = new Date(this.lastOsSampleMs).toISOString();
  }

  public dispose(): void {
    if (this.sampleTimer !== null) {
      clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
    if (this.initialCpuTimer !== null) {
      clearTimeout(this.initialCpuTimer);
      this.initialCpuTimer = null;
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
        explanation: `Unrestricted Custom Override active (custom cap: ${activePreview.maxPools} / ${MAX_GLOBAL_FLEET_POOLS} shared-daemon pools). Static RAM/CPU caps are bypassed; the 5 GB SSD Emergency Brake (locked ON) and ${spec.liveRamBrakePct}% live RAM pressure brake remain active.`,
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

  private resetLiveHysteresisCounters(): void {
    this.lowDiskWarningHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
    this.lowDiskBrakeHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
    this.criticalDiskHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
    this.ramWarningHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
    this.ramCriticalHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
    this.ramPressureHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
    this.cpuHighHysteresis = createHysteresisState(DEFAULT_HYSTERESIS_SAMPLES, false);
  }

  public sampleAndEvaluate(emitChange: boolean, refreshOsSample = false): void {
    const ctx = this.getContext();
    if (refreshOsSample) {
      this.refreshLiveOsTelemetry();
    }
    const nowIso = this.cachedSampledAt;

    const isDrill = this.drillOverride !== 'normal';

    // Apply optional interactive drill overrides so novice users can test safety guards live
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
    } else if (this.drillOverride === 'critical_disk_quiesce') {
      ssdFreeGb = 1.4;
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
    const limitCalc = this.computeSafePoolLimit(ramTotalGb, cpuCores);

    // Raw alert conditions
    const rawRamCritical = ramUsedPct >= RAM_CRITICAL_PCT;
    const rawRamWarning = ramUsedPct >= RAM_WARNING_PCT;
    const rawRamPressure = ramUsedPct >= limitCalc.liveRamPressureBrakePct;
    const rawCpuHigh = cpuLoadPct >= CPU_HIGH_PCT;
    const rawDiskWarning = ssdProbeFailed || ssdFreeGb < SSD_WARNING_GB;
    const rawDiskBrake = ssdProbeFailed || ssdFreeGb < SSD_EMERGENCY_GB;
    const rawDiskCritical = !ssdProbeFailed && ssdFreeGb < SSD_CRITICAL_GB;

    // Advance 3-sample hysteresis only on real OS samples (never on passive getState() reads or drills)
    let ramCriticalActive: boolean;
    let ramWarningActive: boolean;
    let liveRamPressureBlocked: boolean;
    let cpuHighActive: boolean;
    let warningActive: boolean;
    let emergencyBrakeActive: boolean;
    let criticalDiskActionPending: boolean;
    let hysteresisSampleCount: number;

    if (isDrill) {
      ramCriticalActive = rawRamCritical;
      ramWarningActive = rawRamWarning;
      liveRamPressureBlocked = rawRamPressure;
      cpuHighActive = rawCpuHigh;
      warningActive = rawDiskWarning;
      emergencyBrakeActive = this.state.config.lowDiskBrakeEnabled && rawDiskBrake;
      criticalDiskActionPending = rawDiskCritical;
      hysteresisSampleCount = emergencyBrakeActive ? DEFAULT_HYSTERESIS_SAMPLES : 0;
    } else {
      if (refreshOsSample) {
        this.ramCriticalHysteresis = evaluateHysteresisTransition(
          this.ramCriticalHysteresis,
          rawRamCritical
        ).next;
        this.ramWarningHysteresis = evaluateHysteresisTransition(
          this.ramWarningHysteresis,
          rawRamWarning
        ).next;
        this.ramPressureHysteresis = evaluateHysteresisTransition(
          this.ramPressureHysteresis,
          rawRamPressure
        ).next;
        this.cpuHighHysteresis = evaluateHysteresisTransition(
          this.cpuHighHysteresis,
          rawCpuHigh
        ).next;
        this.lowDiskWarningHysteresis = evaluateHysteresisTransition(
          this.lowDiskWarningHysteresis,
          rawDiskWarning
        ).next;
        this.lowDiskBrakeHysteresis = evaluateHysteresisTransition(
          this.lowDiskBrakeHysteresis,
          rawDiskBrake
        ).next;
        this.criticalDiskHysteresis = evaluateHysteresisTransition(
          this.criticalDiskHysteresis,
          rawDiskCritical
        ).next;
      }

      ramCriticalActive = this.ramCriticalHysteresis.active;
      ramWarningActive = this.ramWarningHysteresis.active;
      liveRamPressureBlocked = this.ramPressureHysteresis.active;
      cpuHighActive = this.cpuHighHysteresis.active;
      warningActive = this.lowDiskWarningHysteresis.active;
      emergencyBrakeActive = this.state.config.lowDiskBrakeEnabled && this.lowDiskBrakeHysteresis.active;
      criticalDiskActionPending = this.criticalDiskHysteresis.active;
      hysteresisSampleCount = this.lowDiskBrakeHysteresis.active
        ? Math.max(
            0,
            this.lowDiskBrakeHysteresis.thresholdSamples -
              this.lowDiskBrakeHysteresis.consecutiveMatches
          )
        : this.lowDiskBrakeHysteresis.consecutiveMatches;
    }

    // Honest CPU priority policy & OS enforcement mode (H14)
    const daemonPriority: 'Normal' | 'BelowNormal' =
      syncHeavyActive && this.state.config.belowNormalDuringSync ? 'BelowNormal' : 'Normal';

    const rawPids =
      ctx.managedDaemonPids && ctx.managedDaemonPids.length > 0
        ? ctx.managedDaemonPids
        : this.managedDaemonPids;
    const effectivePids = Array.from(
      new Set(
        rawPids.filter(
          (pid) => typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid
        )
      )
    ).sort((a, b) => a - b);
    const pidsKey = effectivePids.join(',');
    const watchdogActive = Boolean(ctx.watchdogManagesPriority || this.watchdogManagesPriority);

    // H25: Re-enforce priority whenever either the target priority OR the set of managed PIDs changes
    // (e.g. after a managed node-daemon / wallet-rpc-daemon crash-restart spawns a new PID).
    if (
      effectivePids.length > 0 &&
      (daemonPriority !== this.lastAppliedPriority || pidsKey !== this.lastEnforcedPidsKey)
    ) {
      const applied = this.tryApplyProcessPriority(effectivePids, daemonPriority);
      this.lastEnforcementMode =
        applied.enforcementMode === 'enforced'
          ? 'enforced'
          : watchdogActive
            ? 'ps_script_only'
            : 'reported_only';
      this.lastEnforcedPids = applied.enforcedPids;
      this.lastAppliedPriority = daemonPriority;
      this.lastEnforcedPidsKey = pidsKey;
    } else if (effectivePids.length === 0) {
      this.lastEnforcedPids = [];
      this.lastEnforcedPidsKey = '';
      this.lastAppliedPriority = null;
      this.lastEnforcementMode = watchdogActive ? 'ps_script_only' : 'reported_only';
    }

    const enforcementMode = this.lastEnforcementMode;
    const enforcedPids = [...this.lastEnforcedPids];

    // Evaluate green / amber / red health status (never claiming fake "Throttling Active")
    const ramStatus: ResourceHealthLevel = ramCriticalActive
      ? 'red'
      : ramWarningActive
        ? 'amber'
        : 'green';
    const ramLabel =
      ramStatus === 'red'
        ? 'Critical (>=92% — Close background apps)'
        : ramStatus === 'amber'
          ? 'High (>=85% — Memory Pressure Warning)'
          : `Healthy (${activeSpec.windowsBufferPct}% Windows Buffer Protected)`;

    const cpuStatus: ResourceHealthLevel = cpuHighActive
      ? 'red'
      : cpuLoadPct >= 70
        ? 'amber'
        : 'green';
    const cpuLabel =
      cpuStatus === 'red'
        ? enforcementMode === 'enforced' && daemonPriority === 'BelowNormal'
          ? 'High CPU Load (>=90% — BelowNormal Enforced)'
          : 'High CPU Load (>=90% — Monitor Only)'
        : cpuStatus === 'amber'
          ? syncHeavyActive
            ? enforcementMode === 'enforced' && daemonPriority === 'BelowNormal'
              ? 'Syncing — BelowNormal Priority Enforced'
              : enforcementMode === 'ps_script_only' && daemonPriority === 'BelowNormal'
                ? 'Syncing — BelowNormal Policy (Watchdog Script)'
                : 'Syncing — Moderate CPU Load (Report Only)'
            : 'Moderate Load'
          : 'Smooth & Responsive';

    const ssdStatus: ResourceHealthLevel =
      emergencyBrakeActive || criticalDiskActionPending
        ? 'red'
        : warningActive
          ? 'amber'
          : 'green';
    const ssdLabel =
      ssdProbeFailed && emergencyBrakeActive
        ? 'Disk Probe Unavailable (Safety Brake)'
        : criticalDiskActionPending
          ? 'Critical Storage (< 2 GB Free — Quiesce Risk)'
          : ssdStatus === 'red'
            ? 'Emergency Brake (< 5 GB Free)'
            : ssdStatus === 'amber'
              ? 'Low Space Warning (< 15 GB Free)'
              : 'Plenty of SSD Space';

    const atHardwareCap =
      limitCalc.maxSafePools === 0 || ctx.activePoolCount >= limitCalc.maxSafePools;

    const windowsPriorityNote =
      enforcementMode === 'enforced'
        ? `OS process priority enforced directly via os.setPriority (${daemonPriority}) for verified managed PID(s): ${enforcedPids.join(', ')}.`
        : enforcementMode === 'ps_script_only'
          ? daemonPriority === 'BelowNormal'
            ? 'Heavy initial blockchain sync detected — target daemon priority is BelowNormal (managed externally by ml-poolops-watchdog.ps1; Node does not directly alter daemon priority).'
            : 'Mainnet synced — target daemon priority is Normal (managed externally by ml-poolops-watchdog.ps1).'
          : daemonPriority === 'BelowNormal'
            ? 'Heavy initial blockchain sync detected — recommended daemon priority is BelowNormal (reported only; no local OS process priority change applied by Node).'
            : 'Mainnet synced — recommended daemon priority is Normal (reported only; no local OS process priority change applied by Node).';

    if (emitChange && daemonPriority !== this.lastPriorityLogged) {
      this.lastPriorityLogged = daemonPriority;
      this.log(
        'watchdog',
        daemonPriority === 'BelowNormal'
          ? `PC Resource Guard: Daemon priority target set to BelowNormal (${enforcementMode})`
          : `PC Resource Guard: Daemon priority target restored to Normal (${enforcementMode})`,
        windowsPriorityNote,
        daemonPriority === 'BelowNormal'
          ? enforcementMode === 'enforced'
            ? 'info'
            : 'warning'
          : 'success'
      );
    }

    const criticalDiskActionReason = criticalDiskActionPending
      ? `Free SSD storage dropped to ${ssdFreeGb} GB (< ${SSD_CRITICAL_GB} GB critical LMDB corruption floor on ${this.cachedDisk.probePath}). ${
          this.state.config.autoQuiesceOnCriticalDisk
            ? 'Auto-quiesce enabled: recommending immediate graceful node_shutdown.'
            : 'Free disk space immediately or stop node-daemon cleanly before LMDB chainstate corrupts.'
        }`
      : null;

    const bannerMessage =
      criticalDiskActionPending
        ? criticalDiskActionReason
        : ssdProbeFailed && emergencyBrakeActive
          ? `Low-Disk Emergency Brake Active (disk free-space probe failed on ${this.cachedDisk.probePath}): New pool creation is conservatively paused until storage telemetry recovers.`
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
        `Automatically paused new pool creation on ${this.cachedDisk.probePath} to protect Windows 11 storage stability.`,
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

    if (emitChange && criticalDiskActionPending && !this.lastCriticalDiskLogged) {
      this.lastCriticalDiskLogged = true;
      this.log(
        'watchdog',
        `CRITICAL SSD Storage Alert (${ssdFreeGb} GB free < ${SSD_CRITICAL_GB} GB LMDB Floor)`,
        criticalDiskActionReason || 'Critical low disk threshold breached.',
        'critical'
      );
      if (this.criticalDiskCallback && criticalDiskActionReason) {
        try {
          this.criticalDiskCallback({
            freeGb: ssdFreeGb,
            probePath: this.cachedDisk.probePath,
            autoQuiesceEnabled: Boolean(this.state.config.autoQuiesceOnCriticalDisk),
            reason: criticalDiskActionReason,
          });
        } catch {
          // Non-fatal callback guard
        }
      }
    } else if (emitChange && !criticalDiskActionPending && this.lastCriticalDiskLogged) {
      this.lastCriticalDiskLogged = false;
      this.log(
        'watchdog',
        `Critical SSD Storage Alert Cleared (${ssdFreeGb} GB free)`,
        `Free storage recovered above the ${SSD_CRITICAL_GB} GB LMDB floor.`,
        'success'
      );
    }

    // Plain-English active warnings
    const warnings: string[] = [];
    if (criticalDiskActionPending && criticalDiskActionReason) {
      warnings.push(criticalDiskActionReason);
    } else if (ssdProbeFailed && emergencyBrakeActive) {
      warnings.push(
        `Unable to read free SSD storage for ${this.cachedDisk.probePath}. Low-Disk Emergency Brake conservatively paused new pool creation.`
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
    } else if (ramWarningActive) {
      warnings.push(
        `RAM memory usage is ${ramUsedPct}% (above 85%). Close unused browser tabs or background apps to preserve headroom.`
      );
    }
    if (!limitCalc.meetsMinimumRam && this.state.config.scalingTier !== 'unrestricted') {
      warnings.push(
        `Installed RAM (${ramTotalGb} GB) is below the 8 GB minimum required for safe Windows 11 staking.`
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
        dataDirProbePath: this.cachedDisk.probePath,
        measuredChainDirGb: this.cachedMeasuredChainDirGb,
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
        enforcementMode,
        enforcedPids,
      },
      lowDiskBrake: {
        warningActive,
        emergencyBrakeActive,
        warningThresholdGb: SSD_WARNING_GB,
        emergencyThresholdGb: SSD_EMERGENCY_GB,
        bannerMessage,
        hysteresisSampleCount,
        hysteresisThresholdSamples: DEFAULT_HYSTERESIS_SAMPLES,
        criticalDiskActionPending,
        criticalDiskActionReason,
      },
      warnings,
    };

    if (emitChange) {
      this.onChanged();
    }
  }

  public getState(): PcResourceGuardState {
    this.sampleAndEvaluate(false, false);
    return this.state;
  }

  public hydrateConfig(partial: Partial<PcResourceGuardState['config']>): void {
    this.applyConfigPartial(partial);
    this.sampleAndEvaluate(false, false);
  }

  private applyConfigPartial(partial: Partial<PcResourceGuardState['config']>): {
    unrestrictedBrakeLockEnforced: boolean;
  } {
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

    if (typeof partial.autoQuiesceOnCriticalDisk === 'boolean') {
      next.autoQuiesceOnCriticalDisk = partial.autoQuiesceOnCriticalDisk;
    }

    // L6: Server-side Unrestricted low-disk brake safety lock (cannot be disabled while Unrestricted)
    let unrestrictedBrakeLockEnforced = false;
    if (next.scalingTier === 'unrestricted' && next.lowDiskBrakeEnabled !== true) {
      next.lowDiskBrakeEnabled = true;
      unrestrictedBrakeLockEnforced = true;
    }

    this.state.config = next;
    return { unrestrictedBrakeLockEnforced };
  }

  public updateConfig(partial: Partial<PcResourceGuardState['config']>): void {
    const prevTier = this.state.config.scalingTier;
    const prevAutoQuiesce = Boolean(this.state.config.autoQuiesceOnCriticalDisk);
    const { unrestrictedBrakeLockEnforced } = this.applyConfigPartial(partial);
    const enabledAutoQuiesceWhileCritical = Boolean(
      !prevAutoQuiesce &&
        this.state.config.autoQuiesceOnCriticalDisk &&
        this.state.lowDiskBrake.criticalDiskActionPending
    );
    if (enabledAutoQuiesceWhileCritical) {
      // M24: Clear the latch so toggling autoQuiesceOnCriticalDisk ON while already < 2 GB
      // immediately invokes the criticalDiskCallback.
      this.lastCriticalDiskLogged = false;
    }
    this.sampleAndEvaluate(enabledAutoQuiesceWhileCritical, false);
    const tierSpec = SCALING_TIER_SPECS[this.state.config.scalingTier];
    const tierChanged = this.state.config.scalingTier !== prevTier;
    const capSummary =
      this.state.config.scalingTier === 'unrestricted'
        ? `Unrestricted Override (${this.state.config.customPoolCap}/${MAX_GLOBAL_FLEET_POOLS})`
        : `${tierSpec.label} (${this.state.hardwareLimit.maxSafePools} pools max)`;
    const lockNote = unrestrictedBrakeLockEnforced
      ? ' (5 GB Low-Disk Brake remains locked ON in Unrestricted tier.)'
      : '';
    this.log(
      'watchdog',
      tierChanged
        ? `Updated PC Resource Guard scaling tier to ${tierSpec.label}`
        : 'Updated PC Resource Guard settings',
      `Scaling Tier: ${capSummary} · Below-Normal Sync Priority: ${this.state.config.belowNormalDuringSync ? 'ON' : 'OFF'} · 5 GB Low-Disk Brake: ${this.state.config.lowDiskBrakeEnabled ? 'ON' : 'OFF'} · <2 GB Auto-Quiesce: ${this.state.config.autoQuiesceOnCriticalDisk ? 'ON' : 'OFF'}.${lockNote}`,
      tierChanged && this.state.config.scalingTier === 'unrestricted' ? 'warning' : 'info'
    );
    this.onChanged();
  }

  public triggerDrill(drill: ResourceGuardDrill): void {
    this.drillOverride = drill;
    if (drill === 'normal') {
      this.resetLiveHysteresisCounters();
      this.lastBrakeLogged = false;
      this.lastCriticalDiskLogged = false;
    }
    this.sampleAndEvaluate(true, drill === 'normal');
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
   * Refreshes live OS RAM/SSD telemetry whenever the last sample is older than 1s.
   */
  public canScalePoolsTo(
    requestedPoolCount: number,
    currentActivePools: number
  ): { allowed: boolean; reason?: string } {
    const stale =
      this.drillOverride === 'normal' &&
      Date.now() - this.lastOsSampleMs > FRESH_TELEMETRY_MAX_AGE_MS;
    this.sampleAndEvaluate(false, stale);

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

    // Fail-closed instantaneous disk check in addition to debounced emergencyBrakeActive
    const freshDiskBelowFloor =
      this.state.config.lowDiskBrakeEnabled &&
      this.drillOverride === 'normal' &&
      (this.cachedDisk.probeFailed || this.cachedDisk.freeGb < SSD_EMERGENCY_GB);

    if (this.state.lowDiskBrake.emergencyBrakeActive || freshDiskBelowFloor) {
      return {
        allowed: false,
        reason: this.cachedDisk.probeFailed && this.drillOverride === 'normal'
          ? `Low-Disk Emergency Brake active (SSD free-space probe failed on ${this.cachedDisk.probePath}). Resolve storage telemetry before creating new pools.`
          : `Low-Disk Emergency Brake active (${this.state.metrics.ssdFreeGb} GB free < 5 GB). Free up SSD space before creating new pools.`,
      };
    }

    // Live OS RAM pressure gate across ALL tiers (instantaneous fresh reading + hysteresis)
    const freshRamPressure =
      this.state.metrics.ramUsedPct >= this.state.hardwareLimit.liveRamPressureBrakePct;
    if (this.state.hardwareLimit.liveRamPressureBlocked || freshRamPressure) {
      return {
        allowed: false,
        reason: `Live RAM Pressure Brake active (${this.state.metrics.ramUsedPct}% used >= ${this.state.hardwareLimit.liveRamPressureBrakePct}% threshold). Free memory before spawning new pools.`,
      };
    }

    const activeTier = this.state.config.scalingTier;
    if (activeTier !== 'unrestricted' && !this.state.hardwareLimit.meetsMinimumRam) {
      return {
        allowed: false,
        reason: `PC has ${this.state.metrics.ramTotalGb} GB RAM (minimum 8 GB required for ${SCALING_TIER_SPECS[activeTier].label} tier). Blocked new pool creation to keep Windows 11 stable.`,
      };
    }

    if (requestedPoolCount > this.state.hardwareLimit.maxSafePools) {
      const tierLabel = SCALING_TIER_SPECS[activeTier].label;
      const upgradeHint =
        activeTier === 'conservative'
          ? ' Switch to Balanced or High Capacity in System → Resource Guard to scale higher safely.'
          : activeTier === 'balanced'
            ? ' Switch to High Capacity in System → Resource Guard to scale higher on your shared daemon.'
            : activeTier === 'high_capacity'
              ? ' Raise the tier to Unrestricted Override in System → Resource Guard if you want a custom cap up to 250.'
              : '';
      return {
        allowed: false,
        reason: `PC Resource Guard (${tierLabel} tier) blocked spinning up ${requestedPoolCount} pools: cap is ${this.state.hardwareLimit.maxSafePools} pools (${this.state.metrics.ramTotalGb} GB RAM / ${this.state.metrics.cpuCores} threads).${upgradeHint}`,
      };
    }

    return { allowed: true };
  }

  // -------------------------------------------------------------------------
  // UPS / Battery Power Guard (Electron powerMonitor events)
  // -------------------------------------------------------------------------

  public getUpsPowerStatus(): UpsPowerStatus {
    return { ...this.upsPowerStatus };
  }

  public exportUpsPowerConfig(): UpsPowerGuardConfig {
    return { ...this.upsPowerConfig };
  }

  public hydrateUpsPowerConfig(partial: Partial<UpsPowerGuardConfig>): void {
    this.applyUpsPowerConfigPartial(partial);
  }

  private applyUpsPowerConfigPartial(partial: Partial<UpsPowerGuardConfig>): void {
    if (
      typeof partial.criticalPowerThresholdPct === 'number' &&
      Number.isFinite(partial.criticalPowerThresholdPct)
    ) {
      this.upsPowerConfig.criticalPowerThresholdPct = Math.max(
        5,
        Math.min(50, Math.round(partial.criticalPowerThresholdPct))
      );
    }
    if (
      typeof partial.criticalRuntimeMinutes === 'number' &&
      Number.isFinite(partial.criticalRuntimeMinutes)
    ) {
      this.upsPowerConfig.criticalRuntimeMinutes = Math.max(
        1,
        Math.min(60, Math.round(partial.criticalRuntimeMinutes))
      );
    }
    if (typeof partial.autoQuiesceOnCriticalPower === 'boolean') {
      this.upsPowerConfig.autoQuiesceOnCriticalPower = partial.autoQuiesceOnCriticalPower;
    }

    this.upsPowerStatus.criticalPowerThresholdPct = this.upsPowerConfig.criticalPowerThresholdPct;
    this.upsPowerStatus.autoQuiesceOnCriticalPower = this.upsPowerConfig.autoQuiesceOnCriticalPower;
  }

  public updateUpsPowerConfig(partial: Partial<UpsPowerGuardConfig>): UpsPowerStatus {
    this.applyUpsPowerConfigPartial(partial);
    this.log(
      'watchdog',
      'Updated UPS / Battery Power Guard settings',
      `Critical battery threshold: ${this.upsPowerConfig.criticalPowerThresholdPct}% · Critical runtime: ${this.upsPowerConfig.criticalRuntimeMinutes ?? 5} min · Auto-Quiesce on critical power: ${this.upsPowerConfig.autoQuiesceOnCriticalPower ? 'ON' : 'OFF'}.`,
      'info'
    );
    this.onChanged();
    return this.getUpsPowerStatus();
  }

  public recordDesktopPowerEvent(payload: DesktopPowerEventPayload): {
    actionTaken: string;
    shouldQuiesce: boolean;
    upsPower: UpsPowerStatus;
  } {
    const nowIso = payload.timestampIso || new Date().toISOString();
    const prevSource = this.upsPowerStatus.powerSource;

    let nextPowerSource: HostPowerSource = prevSource;
    if (payload.event === 'on-battery' || payload.onBattery === true) {
      nextPowerSource = prevSource === 'ups' ? 'ups' : 'battery';
    } else if (payload.event === 'on-ac' || payload.onBattery === false) {
      nextPowerSource = 'ac';
    }

    // H26: Only accept strictly in-range telemetry (reject/ignore negative or >100% inputs
    // instead of clamping -5 -> 0 and triggering a false emergency quiesce).
    const hasValidBatteryPercent =
      typeof payload.batteryPercent === 'number' &&
      Number.isFinite(payload.batteryPercent) &&
      payload.batteryPercent >= 0 &&
      payload.batteryPercent <= 100;
    const hasValidRuntimeMinutes =
      typeof payload.estimatedRuntimeMinutes === 'number' &&
      Number.isFinite(payload.estimatedRuntimeMinutes) &&
      payload.estimatedRuntimeMinutes >= 0;

    // H26: Clear stale low-battery readings when returning to AC or entering a fresh battery/UPS
    // discharge episode without an accompanying telemetry sample.
    const transitioningToAc = nextPowerSource === 'ac';
    const enteringNewBatteryEpisode = prevSource === 'ac' && nextPowerSource !== 'ac';
    const shouldResetStaleTelemetry = transitioningToAc || enteringNewBatteryEpisode;

    const nextBatteryPercent = hasValidBatteryPercent
      ? Math.round(payload.batteryPercent as number)
      : shouldResetStaleTelemetry
        ? null
        : this.upsPowerStatus.batteryPercent;

    const nextRuntimeMinutes = hasValidRuntimeMinutes
      ? Math.round(payload.estimatedRuntimeMinutes as number)
      : shouldResetStaleTelemetry
        ? null
        : this.upsPowerStatus.estimatedRuntimeMinutes;

    const thresholdEval = evaluateUpsPowerThreshold({
      powerSource: nextPowerSource,
      batteryPercent: nextBatteryPercent,
      estimatedRuntimeMinutes: nextRuntimeMinutes,
      config: this.upsPowerConfig,
    });

    const shutdownQuiesce =
      payload.event === 'shutdown' && this.upsPowerConfig.autoQuiesceOnCriticalPower;
    const shouldQuiesce = thresholdEval.shouldAutoQuiesce || shutdownQuiesce;

    let actionTaken = `recorded_${payload.event}`;
    if (shouldQuiesce) {
      actionTaken = 'quiesce_recommended';
    } else if (payload.event === 'resume') {
      actionTaken = 'resume_reverify_recommended';
    } else if (payload.event === 'on-ac') {
      actionTaken = 'ac_power_restored';
    } else if (payload.event === 'on-battery') {
      actionTaken = 'battery_power_warning';
    }

    this.upsPowerStatus = {
      ...this.upsPowerStatus,
      powerSource: nextPowerSource,
      batteryPercent: nextBatteryPercent,
      estimatedRuntimeMinutes: nextRuntimeMinutes,
      criticalPowerThresholdPct: this.upsPowerConfig.criticalPowerThresholdPct,
      autoQuiesceOnCriticalPower: this.upsPowerConfig.autoQuiesceOnCriticalPower,
      lastPowerEvent: payload.event,
      lastPowerEventAt: nowIso,
      lastCheckedAt: nowIso,
      quiesceTriggered: shouldQuiesce
        ? true
        : payload.event === 'on-ac'
          ? false
          : this.upsPowerStatus.quiesceTriggered,
    };

    if (shouldQuiesce) {
      this.log(
        'watchdog',
        `Power Guard Triggered Graceful Quiesce (${payload.event})`,
        thresholdEval.reason ||
          'OS shutdown event received — recommending immediate staking_stop and IBD-safe daemon quiesce.',
        'critical'
      );
    } else if (payload.event === 'on-battery' || payload.event === 'suspend') {
      this.log(
        'watchdog',
        `Desktop Power Transition: ${payload.event}`,
        `Host power source: ${nextPowerSource}${nextBatteryPercent !== null ? ` (${nextBatteryPercent}%)` : ''}. Monitoring critical quiesce threshold (${this.upsPowerConfig.criticalPowerThresholdPct}% / ${this.upsPowerConfig.criticalRuntimeMinutes ?? 5} min).`,
        'warning'
      );
    } else if (payload.event === 'resume' || payload.event === 'on-ac') {
      this.log(
        'watchdog',
        `Desktop Power Transition: ${payload.event}`,
        payload.event === 'resume'
          ? 'Host resumed from sleep/suspend — re-verify system clock drift, peer count, and hot wallet lock status.'
          : 'AC mains power restored — UPS/battery quiesce state cleared.',
        'info'
      );
    }

    this.onChanged();
    return {
      actionTaken,
      shouldQuiesce,
      upsPower: this.getUpsPowerStatus(),
    };
  }
}
