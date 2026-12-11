import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AuditLogEntry,
  type BloatedLogFile,
  type ChainGrowthSample,
  type DesktopPowerEventPayload,
  type HostPowerSource,
  type PcResourceGuardState,
  type ResourceGuardBottleneck,
  type ResourceGuardEnforcementMode,
  type ResourceGuardScalingTier,
  type ResourceGuardTierPreview,
  type ResourceHealthLevel,
  type SsdSmartDriveHealth,
  type SsdSmartForecastStatus,
  type SsdSmartGuardConfig,
  type SsdSmartStatusLevel,
  type ThermalGuardConfig,
  type ThermalGuardStatus,
  type ThermalGuardStatusLevel,
  type ThermalSensorReading,
  type UpsPowerGuardConfig,
  type UpsPowerStatus,
  type WindowsUpdateGuardStatus,
} from '../shared/types.ts';
import { isPathInside, resolveSystem32Binary, writeJsonAtomically } from './userDataStore.ts';

/**
 * PC Resource Guard — Windows 11 Hardware Health, Honest Priority Reporting,
 * Low-Disk Emergency & Critical (<2 GB) Guards, Windows Update Guard & UPS/Battery Guard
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
 * 4. Windows Update Pending-Reboot & Active Hours Guard (unprivileged read-only registry check).
 * 5. UPS / Battery Power Guard (read-only Windows PowerStatus + Electron powerMonitor events).
 * 6. Thermal & CPU Throttling Guard (opt-in read-only Windows ACPI/NVMe probe, 2-sample hysteresis, auto-Eco Mode).
 * 7. SSD / NVMe SMART Health, Chain-Data Growth Forecasting & Bloated Log Scanner (read-only PowerShell probe,
 *    persisted 30-day chain-growth history in isolated userDataDir, linear forecast, anti-false-green degradation).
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

export type ThermalAlertCallback = (status: ThermalGuardStatus) => void;
export type SsdSmartAlertCallback = (status: SsdSmartForecastStatus) => void;

export interface CheckSsdSmartForecastOptions {
  chainDataDir?: string | null;
  extraLogDirs?: Array<{ dirPath: string; locationLabel: string }>;
  nowIso?: string;
}

export interface EvaluateSsdSmartStatusInput {
  config: SsdSmartGuardConfig;
  drives: SsdSmartDriveHealth[];
  supported?: boolean;
  requiresElevation?: boolean;
  probeError?: string | null;
  growthSamples?: ChainGrowthSample[];
  currentFreeDiskGb?: number;
  dailyGrowthGbPerDay?: number | null;
  daysUntil15GbWarning?: number | null;
  daysUntil5GbBrake?: number | null;
  bloatedLogs?: BloatedLogFile[];
  lastCheckedAt?: string | null;
}

export const DEFAULT_HYSTERESIS_SAMPLES = 3;
export const THERMAL_HYSTERESIS_SAMPLES = 2;
export const SSD_CRITICAL_GB = 2;

export const DEFAULT_THERMAL_GUARD_CONFIG: ThermalGuardConfig = {
  enabled: false,
  warnTempC: 80,
  criticalTempC: 90,
  autoEcoModeOnThermalWarn: true,
};

export const DEFAULT_SSD_SMART_GUARD_CONFIG: SsdSmartGuardConfig = {
  enabled: true,
  wearWarnPct: 85,
  forecastWarnDays: 30,
  logBloatThresholdMb: 250,
};

const SSD_SMART_WEAR_WARN_MIN_PCT = 50;
const SSD_SMART_WEAR_WARN_MAX_PCT = 99;
const SSD_SMART_WEAR_CRITICAL_PCT = 95;
const SSD_SMART_FORECAST_WARN_MIN_DAYS = 7;
const SSD_SMART_FORECAST_WARN_MAX_DAYS = 365;
const SSD_SMART_FORECAST_CRITICAL_DAYS = 7;
const SSD_SMART_LOG_BLOAT_MIN_MB = 50;
const SSD_SMART_LOG_BLOAT_MAX_MB = 10240;
const SSD_SMART_PROBE_TIMEOUT_MS = 4_000;
const CHAIN_GROWTH_HISTORY_FILENAME = 'chain-growth-history.json';
const CHAIN_GROWTH_MAX_DAYS = 30;
const BLOATED_LOG_SCAN_MAX_DEPTH = 2;
const BLOATED_LOG_SCAN_MAX_ENTRIES_PER_DIR = 5_000;
const BLOATED_LOG_MAX_RESULTS = 50;

const THERMAL_WARN_MIN_C = 50;
const THERMAL_WARN_MAX_C = 105;
const THERMAL_CRITICAL_MIN_C = 60;
const THERMAL_CRITICAL_MAX_C = 115;
const THERMAL_ACPI_MIN_C = -20;
const THERMAL_ACPI_MAX_C = 135;
const THERMAL_NVME_MIN_C = 1;
const THERMAL_NVME_MAX_C = 125;
const THERMAL_PROBE_TIMEOUT_MS = 4_000;

const THERMAL_ACCESS_DENIED_REGEX =
  /access\s*(?:is\s*)?denied|accessdenied|unauthorizedaccess|permissiondenied|securityerror|access to a cim resource|0x80041003|0x80070005|privilege/i;
const THERMAL_UNSUPPORTED_ERROR_REGEX =
  /not\s+supported|invalid\s+class|invalid\s+namespace|0x8004100c|0x80041010|not\s+found|no\s+msft_physicaldisk|not\s+recognized/i;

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
    return {
      totalGb: round1(totalGb),
      freeGb: round1(freeGb),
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
// Tier 1 #4: Windows Update Pending-Reboot & Active Hours Pure Helpers
// ---------------------------------------------------------------------------

export function parseRegQueryDword(rawOutput: string, valueName: string): number | null {
  if (!rawOutput || !valueName) return null;
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}\\s+REG_DWORD\\s+(0x[0-9a-f]+|\\d+)\\s*$`, 'im');
  const match = re.exec(rawOutput);
  if (!match) return null;
  const rawVal = match[1].trim();
  const parsed = rawVal.toLowerCase().startsWith('0x')
    ? parseInt(rawVal.slice(2), 16)
    : parseInt(rawVal, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseRegQueryString(rawOutput: string, valueName: string): string | null {
  if (!rawOutput || !valueName) return null;
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.+?)\\s*$`, 'im');
  const match = re.exec(rawOutput);
  if (!match) return null;
  const trimmed = match[1].trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseRegQueryHasMultiSzEntries(rawOutput: string, valueName: string): boolean {
  if (!rawOutput || !valueName) return false;
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}\\s+REG_MULTI_SZ\\s+(.*?)\\s*$`, 'im');
  const match = re.exec(rawOutput);
  if (!match) return false;
  const cleaned = match[1].replace(/\\0/g, '').trim();
  return cleaned.length > 0;
}

function isHourInsideWindow(hour: number, startHour: number, endHour: number): boolean {
  const h = ((hour % 24) + 24) % 24;
  const s = ((startHour % 24) + 24) % 24;
  const e = ((endHour % 24) + 24) % 24;
  if (s === e) return false;
  if (s < e) return h >= s && h < e;
  return h >= s || h < e;
}

export interface RawWindowsUpdateRegistrySnapshot {
  activeHoursStart?: number | string | null;
  activeHoursEnd?: number | string | null;
  pauseUpdatesExpiryTime?: string | null;
  cbsRebootPending?: boolean;
  wuRebootRequired?: boolean;
  pendingFileRenameOperations?: boolean;
  maintenanceWindow?: { enabled: boolean; startHour: number; endHour: number } | null;
  probeError?: string | null;
}

function normalizeRegistryHour(val: number | string | null | undefined): number | null {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 23) {
    return val;
  }
  if (typeof val === 'string' && val.trim().length > 0) {
    const trimmed = val.trim();
    const parsed = trimmed.toLowerCase().startsWith('0x')
      ? parseInt(trimmed.slice(2), 16)
      : parseInt(trimmed, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 23) {
      return parsed;
    }
  }
  return null;
}

export function parseWindowsUpdateGuardStatus(
  raw: RawWindowsUpdateRegistrySnapshot,
  nowIso = new Date().toISOString()
): WindowsUpdateGuardStatus {
  const pendingRebootSources: string[] = [];
  if (raw.cbsRebootPending) {
    pendingRebootSources.push('CBS\\RebootPending');
  }
  if (raw.wuRebootRequired) {
    pendingRebootSources.push('WindowsUpdate\\Auto Update\\RebootRequired');
  }
  if (raw.pendingFileRenameOperations) {
    pendingRebootSources.push('Session Manager\\PendingFileRenameOperations');
  }

  const activeHoursStart = normalizeRegistryHour(raw.activeHoursStart);
  const activeHoursEnd = normalizeRegistryHour(raw.activeHoursEnd);

  let updatesPausedUntil: string | null = null;
  if (typeof raw.pauseUpdatesExpiryTime === 'string' && raw.pauseUpdatesExpiryTime.trim().length > 0) {
    const parsedTime = Date.parse(raw.pauseUpdatesExpiryTime.trim());
    if (Number.isFinite(parsedTime)) {
      updatesPausedUntil = new Date(parsedTime).toISOString();
    }
  }

  let maintenanceWindowAligned: boolean | null = null;
  const mw = raw.maintenanceWindow;
  if (
    mw &&
    mw.enabled &&
    activeHoursStart !== null &&
    activeHoursEnd !== null &&
    Number.isInteger(mw.startHour) &&
    Number.isInteger(mw.endHour) &&
    mw.startHour !== mw.endHour
  ) {
    // Aligned when every hour of the configured maintenance window lies outside Windows Active Hours
    let anyOverlap = false;
    for (let h = 0; h < 24; h += 1) {
      if (
        isHourInsideWindow(h, mw.startHour, mw.endHour) &&
        isHourInsideWindow(h, activeHoursStart, activeHoursEnd)
      ) {
        anyOverlap = true;
        break;
      }
    }
    maintenanceWindowAligned = !anyOverlap;
  }

  const pendingReboot = pendingRebootSources.length > 0;
  const activeHoursText =
    activeHoursStart !== null && activeHoursEnd !== null
      ? `Active Hours ${String(activeHoursStart).padStart(2, '0')}:00–${String(activeHoursEnd).padStart(2, '0')}:00`
      : 'Active Hours not configured';

  const summary = raw.probeError
    ? `Windows Update registry check degraded (${raw.probeError}).`
    : pendingReboot
      ? `Windows Update pending reboot detected (${pendingRebootSources.join(', ')}) — an unattended restart will lock the Mainnet hot wallet until manually unlocked. ${activeHoursText}.`
      : `No pending Windows Update reboot detected (${activeHoursText}${updatesPausedUntil ? ` · Updates paused until ${updatesPausedUntil.slice(0, 10)}` : ''}).`;

  return {
    pendingReboot,
    pendingRebootSources,
    activeHoursStart,
    activeHoursEnd,
    updatesPausedUntil,
    lastCheckedAt: nowIso,
    probeError: raw.probeError ?? null,
    maintenanceWindowAligned,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Tier 1 #3: UPS / Battery Power Guard Pure Helpers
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

export function parseWindowsPowerProbeOutput(rawJson: string): {
  powerSource: HostPowerSource;
  batteryPercent: number | null;
  estimatedRuntimeMinutes: number | null;
} {
  try {
    const parsed = JSON.parse((rawJson || '').trim()) as {
      PowerLineStatus?: string;
      BatteryChargeStatus?: string;
      BatteryLifePercent?: number;
      BatteryLifeRemaining?: number;
      IsUps?: boolean;
    };
    const chargeStatus = String(parsed.BatteryChargeStatus || '');
    const lineStatus = String(parsed.PowerLineStatus || '');
    const noSystemBattery = /NoSystemBattery/i.test(chargeStatus);

    if (noSystemBattery) {
      return {
        powerSource: /Offline/i.test(lineStatus) ? 'ups' : 'ac',
        batteryPercent: null,
        estimatedRuntimeMinutes: null,
      };
    }

    const powerSource: HostPowerSource = /Offline/i.test(lineStatus)
      ? parsed.IsUps
        ? 'ups'
        : 'battery'
      : /Online/i.test(lineStatus)
        ? 'ac'
        : 'unknown';

    let batteryPercent: number | null = null;
    if (
      typeof parsed.BatteryLifePercent === 'number' &&
      Number.isFinite(parsed.BatteryLifePercent) &&
      parsed.BatteryLifePercent >= 0 &&
      parsed.BatteryLifePercent <= 1
    ) {
      batteryPercent = Math.round(parsed.BatteryLifePercent * 100);
    } else if (
      typeof parsed.BatteryLifePercent === 'number' &&
      Number.isFinite(parsed.BatteryLifePercent) &&
      parsed.BatteryLifePercent > 1 &&
      parsed.BatteryLifePercent <= 100
    ) {
      batteryPercent = Math.round(parsed.BatteryLifePercent);
    }

    const estimatedRuntimeMinutes =
      typeof parsed.BatteryLifeRemaining === 'number' &&
      Number.isFinite(parsed.BatteryLifeRemaining) &&
      parsed.BatteryLifeRemaining > 0
        ? Math.max(1, Math.round(parsed.BatteryLifeRemaining / 60))
        : null;

    return { powerSource, batteryPercent, estimatedRuntimeMinutes };
  } catch {
    return { powerSource: 'unknown', batteryPercent: null, estimatedRuntimeMinutes: null };
  }
}

// ---------------------------------------------------------------------------
// Tier 3 #14: Thermal & CPU Throttling Guard Pure Helpers
// ---------------------------------------------------------------------------

/**
 * Converts Windows WMI `MSAcpi_ThermalZoneTemperature.CurrentTemperature` (tenths of Kelvin)
 * to Celsius rounded to 1 decimal place, filtering outside sane physical bounds (-20..135 °C).
 */
export function decikelvinToCelsius(rawTenthsKelvin: number): number | null {
  if (typeof rawTenthsKelvin !== 'number' || !Number.isFinite(rawTenthsKelvin)) {
    return null;
  }
  const rawC = (rawTenthsKelvin - 2731.5) / 10;
  if (!Number.isFinite(rawC) || rawC < THERMAL_ACPI_MIN_C || rawC > THERMAL_ACPI_MAX_C) {
    return null;
  }
  const rounded = Math.round(rawTenthsKelvin - 2731.5) / 10;
  return rounded === 0 ? 0 : rounded;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function normalizeThermalJsonArray(value: unknown): Record<string, unknown>[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    );
  }
  if (typeof value === 'object') {
    return [value as Record<string, unknown>];
  }
  return [];
}

function sanitizeThermalTempForSource(
  tempC: number | null,
  source: ThermalSensorReading['source']
): number | null {
  if (tempC === null || !Number.isFinite(tempC)) return null;
  const minC = source === 'nvme' ? THERMAL_NVME_MIN_C : THERMAL_ACPI_MIN_C;
  const maxC = source === 'nvme' ? THERMAL_NVME_MAX_C : THERMAL_ACPI_MAX_C;
  if (tempC < minC || tempC > maxC) return null;
  const rounded = round1(tempC);
  return rounded === 0 ? 0 : rounded;
}

function sanitizeSensorLabel(raw: unknown, fallback: string): string {
  if (typeof raw === 'string') {
    const clean = raw.trim().replace(/\s+/g, ' ').slice(0, 120);
    if (clean.length > 0) return clean;
  }
  return fallback;
}

/**
 * Pure parser for the read-only Windows PowerShell thermal probe JSON output
 * (`MSAcpi_ThermalZoneTemperature` tenths-of-Kelvin + `Get-PhysicalDisk | Get-StorageReliabilityCounter`).
 * Distinguishes permission/elevation failures (`requiresElevation: true`) from hardware/VM lack of sensors.
 */
export function parseWindowsThermalProbeJson(rawJson: string): {
  readings: ThermalSensorReading[];
  requiresElevation: boolean;
  probeError: string | null;
} {
  const trimmed = String(rawJson || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return {
      readings: [],
      requiresElevation: false,
      probeError: 'Thermal probe returned empty output.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      readings: [],
      requiresElevation: false,
      probeError: 'Thermal probe returned invalid JSON output.',
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      readings: [],
      requiresElevation: false,
      probeError: 'Thermal probe returned an unexpected JSON structure.',
    };
  }

  const readings: ThermalSensorReading[] = [];
  let requiresElevation = false;

  const parseAcpiItems = (
    items: Record<string, unknown>[],
    source: 'acpi' | 'wmi' = 'acpi'
  ): void => {
    items.forEach((item, idx) => {
      const rawDk = toFiniteNumber(item.CurrentTemperature ?? item.currentTemperature);
      let tempC: number | null = null;
      if (rawDk !== null) {
        tempC = decikelvinToCelsius(rawDk);
      } else {
        const directC = toFiniteNumber(item.tempC ?? item.TempC ?? item.Celsius);
        tempC = sanitizeThermalTempForSource(directC, source);
      }
      if (tempC === null) return;
      const label = sanitizeSensorLabel(
        item.InstanceName ?? item.instanceName ?? item.Name ?? item.label,
        `${source === 'wmi' ? 'WMI' : 'ACPI'} Thermal Zone #${idx + 1}`
      );
      readings.push({ label, tempC, source });
    });
  };

  const parseNvmeItems = (items: Record<string, unknown>[]): void => {
    items.forEach((item, idx) => {
      const rawC = toFiniteNumber(item.Temperature ?? item.temperature ?? item.tempC);
      const tempC = sanitizeThermalTempForSource(rawC, 'nvme');
      if (tempC === null) return;
      const deviceIdStr =
        item.DeviceId !== undefined && item.DeviceId !== null && String(item.DeviceId).trim()
          ? `Storage Disk ${String(item.DeviceId).trim()}`
          : `NVMe / Storage Drive #${idx + 1}`;
      const label = sanitizeSensorLabel(
        item.FriendlyName ?? item.friendlyName ?? item.Name ?? item.label,
        deviceIdStr
      );
      readings.push({ label, tempC, source: 'nvme' });
    });
  };

  if (Array.isArray(parsed)) {
    const objs = normalizeThermalJsonArray(parsed);
    for (const item of objs) {
      if ('CurrentTemperature' in item || 'currentTemperature' in item) {
        parseAcpiItems([item], 'acpi');
      } else if ('Temperature' in item || 'temperature' in item) {
        parseNvmeItems([item]);
      } else if ('tempC' in item) {
        const srcRaw = String(item.source || 'acpi').toLowerCase();
        const src: ThermalSensorReading['source'] =
          srcRaw === 'nvme' ? 'nvme' : srcRaw === 'wmi' ? 'wmi' : 'acpi';
        const tempC = sanitizeThermalTempForSource(toFiniteNumber(item.tempC), src);
        if (tempC !== null) {
          readings.push({
            label: sanitizeSensorLabel(item.label ?? item.Name, `Thermal Sensor #${readings.length + 1}`),
            tempC,
            source: src,
          });
        }
      }
    }
    return { readings, requiresElevation: false, probeError: null };
  }

  const obj = parsed as Record<string, unknown>;

  if (obj.requiresElevation === true || obj.accessDenied === true) {
    requiresElevation = true;
  }

  // Parse ACPI / WMI sensors
  const acpiRaw = obj.acpi ?? obj.acpiZones ?? obj.thermalZones;
  parseAcpiItems(normalizeThermalJsonArray(acpiRaw), 'acpi');

  if (obj.wmi !== undefined) {
    parseAcpiItems(normalizeThermalJsonArray(obj.wmi), 'wmi');
  }

  // Parse NVMe / storage drive temperatures
  const nvmeRaw = obj.nvme ?? obj.disks ?? obj.storage ?? obj.drives;
  parseNvmeItems(normalizeThermalJsonArray(nvmeRaw));

  // Optional pre-normalized readings array
  if (obj.readings !== undefined) {
    for (const item of normalizeThermalJsonArray(obj.readings)) {
      const srcRaw = String(item.source || 'acpi').toLowerCase();
      const src: ThermalSensorReading['source'] =
        srcRaw === 'nvme' ? 'nvme' : srcRaw === 'wmi' ? 'wmi' : 'acpi';
      const tempC = sanitizeThermalTempForSource(toFiniteNumber(item.tempC), src);
      if (tempC !== null) {
        readings.push({
          label: sanitizeSensorLabel(item.label ?? item.Name, `Thermal Sensor #${readings.length + 1}`),
          tempC,
          source: src,
        });
      }
    }
  }

  const explicitTopError =
    typeof obj.probeError === 'string' && obj.probeError.trim().length > 0
      ? obj.probeError.trim()
      : typeof obj.error === 'string' && obj.error.trim().length > 0
        ? obj.error.trim()
        : null;

  const subErrors: string[] = [];
  for (const rawErr of [obj.acpiError, obj.nvmeError, obj.storageError, obj.wmiError]) {
    if (typeof rawErr === 'string' && rawErr.trim().length > 0) {
      subErrors.push(rawErr.trim());
    }
  }

  if (explicitTopError && THERMAL_ACCESS_DENIED_REGEX.test(explicitTopError)) {
    requiresElevation = true;
  }
  const accessDeniedErrors: string[] = [];
  const unexpectedErrors: string[] = [];
  for (const errMsg of subErrors) {
    if (THERMAL_ACCESS_DENIED_REGEX.test(errMsg)) {
      requiresElevation = true;
      accessDeniedErrors.push(errMsg);
    } else if (!THERMAL_UNSUPPORTED_ERROR_REGEX.test(errMsg)) {
      unexpectedErrors.push(errMsg);
    }
  }

  let probeError: string | null = explicitTopError;
  if (!probeError && readings.length === 0) {
    if (requiresElevation) {
      const detail = accessDeniedErrors[0]
        ? ` (${accessDeniedErrors[0].slice(0, 160)})`
        : '';
      probeError = `Administrator privileges required to read Windows WMI/ACPI/NVMe thermal sensors${detail}.`;
    } else if (unexpectedErrors.length > 0) {
      probeError = unexpectedErrors.join('; ').slice(0, 240);
    }
  }

  return {
    readings,
    requiresElevation,
    probeError,
  };
}

/**
 * Pure thermal reading evaluator with 2-sample hysteresis for warning thresholds,
 * immediate response on critical temperature spikes, and strict anti-false-green guarantees.
 */
export function evaluateThermalReadings(
  readings: ThermalSensorReading[],
  config: ThermalGuardConfig,
  prevConsecutiveWarn: number,
  meta: {
    requiresElevation: boolean;
    probeError: string | null;
    ecoModeAutoEngaged: boolean;
    nowIso?: string;
  }
): {
  status: ThermalGuardStatus;
  shouldEngageEcoMode: boolean;
  shouldAlert: boolean;
} {
  const normalizedConfig: ThermalGuardConfig = {
    enabled: Boolean(config.enabled),
    warnTempC: Number.isFinite(config.warnTempC)
      ? config.warnTempC
      : DEFAULT_THERMAL_GUARD_CONFIG.warnTempC,
    criticalTempC: Number.isFinite(config.criticalTempC)
      ? config.criticalTempC
      : DEFAULT_THERMAL_GUARD_CONFIG.criticalTempC,
    autoEcoModeOnThermalWarn: Boolean(config.autoEcoModeOnThermalWarn),
  };

  if (!normalizedConfig.enabled) {
    return {
      status: {
        config: normalizedConfig,
        status: 'disabled',
        cpuTempC: null,
        nvmeTempC: null,
        maxTempC: null,
        readings: [],
        supported: false,
        requiresElevation: false,
        consecutiveWarnSamples: 0,
        ecoModeAutoEngaged: false,
        lastCheckedAt: meta.nowIso ?? null,
        probeError: null,
        summary:
          'Thermal & CPU Throttling Guard is disabled (opt-in for Mini-PC / laptop staking nodes).',
      },
      shouldEngageEcoMode: false,
      shouldAlert: false,
    };
  }

  const nowIso = meta.nowIso ?? new Date().toISOString();
  const safePrevWarn =
    typeof prevConsecutiveWarn === 'number' && Number.isFinite(prevConsecutiveWarn)
      ? Math.max(0, Math.floor(prevConsecutiveWarn))
      : 0;
  const requiresElevation = Boolean(meta.requiresElevation);
  const rawProbeError =
    typeof meta.probeError === 'string' && meta.probeError.trim().length > 0
      ? meta.probeError.trim()
      : null;

  const cleanReadings: ThermalSensorReading[] = [];
  for (const r of readings || []) {
    if (!r || typeof r !== 'object') continue;
    const source: ThermalSensorReading['source'] =
      r.source === 'nvme' ? 'nvme' : r.source === 'wmi' ? 'wmi' : 'acpi';
    const cleanTemp = sanitizeThermalTempForSource(r.tempC, source);
    if (cleanTemp === null) continue;
    cleanReadings.push({
      label: sanitizeSensorLabel(r.label, `Thermal Sensor #${cleanReadings.length + 1}`),
      tempC: cleanTemp,
      source,
    });
  }

  // Graceful degradation: NEVER show 'healthy' when readings.length === 0
  if (cleanReadings.length === 0) {
    if (requiresElevation || rawProbeError !== null) {
      const effectiveError =
        rawProbeError ||
        'Administrator privileges required to read Windows WMI/ACPI/NVMe thermal sensors.';
      return {
        status: {
          config: normalizedConfig,
          status: 'unverified',
          cpuTempC: null,
          nvmeTempC: null,
          maxTempC: null,
          readings: [],
          supported: false,
          requiresElevation,
          consecutiveWarnSamples: 0,
          ecoModeAutoEngaged: Boolean(meta.ecoModeAutoEngaged),
          lastCheckedAt: nowIso,
          probeError: effectiveError,
          summary: requiresElevation
            ? /administrator/i.test(effectiveError)
              ? `Thermal sensors unverified — ${effectiveError}`
              : `Thermal sensors unverified — Administrator privileges are required to read WMI/ACPI/NVMe temperatures (${effectiveError}).`
            : `Thermal sensors unverified — probe error: ${effectiveError}`,
        },
        shouldEngageEcoMode: false,
        shouldAlert: false,
      };
    }

    return {
      status: {
        config: normalizedConfig,
        status: 'unsupported',
        cpuTempC: null,
        nvmeTempC: null,
        maxTempC: null,
        readings: [],
        supported: false,
        requiresElevation: false,
        consecutiveWarnSamples: 0,
        ecoModeAutoEngaged: Boolean(meta.ecoModeAutoEngaged),
        lastCheckedAt: nowIso,
        probeError: null,
        summary:
          'No readable ACPI/WMI CPU or NVMe thermal sensors exposed by this OS, VM, or motherboard.',
      },
      shouldEngageEcoMode: false,
      shouldAlert: false,
    };
  }

  const cpuValues = cleanReadings
    .filter((r) => r.source === 'acpi' || r.source === 'wmi')
    .map((r) => r.tempC);
  const nvmeValues = cleanReadings.filter((r) => r.source === 'nvme').map((r) => r.tempC);

  const cpuTempC = cpuValues.length > 0 ? Math.max(...cpuValues) : null;
  const nvmeTempC = nvmeValues.length > 0 ? Math.max(...nvmeValues) : null;
  const maxTempC = Math.max(...cleanReadings.map((r) => r.tempC));

  const isCriticalTemp = maxTempC >= normalizedConfig.criticalTempC;
  const isWarnTemp = maxTempC >= normalizedConfig.warnTempC;
  const consecutiveWarnSamples = isWarnTemp ? safePrevWarn + 1 : 0;

  // Trigger critical immediately on >= criticalTempC spike (or after >= 2 samples),
  // and warn strictly after 2 consecutive samples >= warnTempC (2-sample hysteresis).
  const triggeredCritical = isCriticalTemp;
  const triggeredWarn = !triggeredCritical && isWarnTemp && consecutiveWarnSamples >= THERMAL_HYSTERESIS_SAMPLES;

  let statusLevel: ThermalGuardStatusLevel;
  if (triggeredCritical) {
    statusLevel = 'critical';
  } else if (triggeredWarn) {
    statusLevel = 'warn';
  } else if (rawProbeError !== null) {
    // NEVER show 'healthy' when probeError !== null
    statusLevel = 'unverified';
  } else {
    statusLevel = 'healthy';
  }

  const shouldAlert = statusLevel === 'critical' || statusLevel === 'warn';
  const shouldEngageEcoMode =
    shouldAlert && normalizedConfig.autoEcoModeOnThermalWarn && !meta.ecoModeAutoEngaged;

  const parts: string[] = [];
  if (cpuTempC !== null) parts.push(`CPU/ACPI ${cpuTempC}°C`);
  if (nvmeTempC !== null) parts.push(`NVMe ${nvmeTempC}°C`);
  const readingSummary = parts.length > 0 ? parts.join(' · ') : `Max ${maxTempC}°C`;

  let summary: string;
  if (statusLevel === 'critical') {
    summary = `CRITICAL host temperature ${maxTempC}°C (>= ${normalizedConfig.criticalTempC}°C critical threshold; ${readingSummary}). Check Mini-PC/laptop cooling immediately to prevent CPU throttling or missed PoS blocks.`;
  } else if (statusLevel === 'warn') {
    summary = `Elevated host temperature ${maxTempC}°C (>= ${normalizedConfig.warnTempC}°C warn threshold for ${consecutiveWarnSamples} consecutive samples; ${readingSummary}).`;
  } else if (statusLevel === 'unverified') {
    summary = `Partial thermal probe (${readingSummary}) — unverified due to probe error: ${rawProbeError}`;
  } else if (isWarnTemp && consecutiveWarnSamples < THERMAL_HYSTERESIS_SAMPLES) {
    summary = `Transient elevated temperature ${maxTempC}°C (${readingSummary}; sample ${consecutiveWarnSamples}/${THERMAL_HYSTERESIS_SAMPLES} — awaiting 2-sample hysteresis confirmation before alerting).`;
  } else {
    const elevNote = requiresElevation
      ? ' (Some WMI/ACPI sensors require Administrator elevation.)'
      : '';
    summary = `Thermal sensors healthy (${readingSummary}; warn >= ${normalizedConfig.warnTempC}°C, critical >= ${normalizedConfig.criticalTempC}°C).${elevNote}`;
  }

  return {
    status: {
      config: normalizedConfig,
      status: statusLevel,
      cpuTempC,
      nvmeTempC,
      maxTempC,
      readings: cleanReadings,
      supported: true,
      requiresElevation,
      consecutiveWarnSamples,
      ecoModeAutoEngaged: Boolean(meta.ecoModeAutoEngaged),
      lastCheckedAt: nowIso,
      probeError: rawProbeError,
      summary,
    },
    shouldEngageEcoMode,
    shouldAlert,
  };
}

function buildWindowsThermalProbeScript(): string {
  return [
    "$ProgressPreference = 'SilentlyContinue';",
    "$WarningPreference = 'SilentlyContinue';",
    '$acpi = @();',
    '$nvme = @();',
    '$acpiError = $null;',
    '$nvmeError = $null;',
    '$requiresElevation = $false;',
    "$permRx = 'AccessDenied|Access is denied|Access denied|UnauthorizedAccess|PermissionDenied|SecurityError|Access to a CIM resource|0x80041003|0x80070005|privilege';",
    'try {',
    '  $zones = @(Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop);',
    '  foreach ($z in $zones) {',
    '    if ($null -ne $z -and $null -ne $z.CurrentTemperature) {',
    '      $acpi += [PSCustomObject]@{ InstanceName = [string]$z.InstanceName; CurrentTemperature = [double]$z.CurrentTemperature };',
    '    }',
    '  }',
    '} catch {',
    '  $msg = [string]$_.Exception.Message;',
    '  $cat = if ($_.CategoryInfo) { [string]$_.CategoryInfo.Category } else { "" };',
    '  if ($cat -match $permRx -or $msg -match $permRx) { $requiresElevation = $true; }',
    '  $acpiError = $msg.Trim();',
    '}',
    'try {',
    '  $disks = @(Get-PhysicalDisk -ErrorAction Stop);',
    '  $diskMap = @{};',
    '  foreach ($d in $disks) {',
    '    if ($null -ne $d -and $null -ne $d.DeviceId) {',
    '      $diskMap[[string]$d.DeviceId] = if ($d.FriendlyName) { [string]$d.FriendlyName } else { "Storage Disk $($d.DeviceId)" };',
    '    }',
    '  }',
    '  $relErr = @();',
    '  $rels = @($disks | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue -ErrorVariable relErr);',
    '  foreach ($rel in $rels) {',
    '    if ($null -ne $rel -and $null -ne $rel.Temperature) {',
    '      $did = [string]$rel.DeviceId;',
    '      $lbl = if ($diskMap.ContainsKey($did)) { $diskMap[$did] } elseif ($did) { "Storage Disk $did" } else { "NVMe Drive" };',
    '      $nvme += [PSCustomObject]@{ FriendlyName = $lbl; DeviceId = $did; Temperature = [double]$rel.Temperature };',
    '    }',
    '  }',
    '  if ($relErr.Count -gt 0) {',
    '    $firstErr = $relErr[0];',
    '    $eMsg = [string]$firstErr.Exception.Message;',
    '    $eCat = if ($firstErr.CategoryInfo) { [string]$firstErr.CategoryInfo.Category } else { "" };',
    '    if ($eCat -match $permRx -or $eMsg -match $permRx) { $requiresElevation = $true; }',
    '    $nvmeError = $eMsg.Trim();',
    '  }',
    '} catch {',
    '  $msg = [string]$_.Exception.Message;',
    '  $cat = if ($_.CategoryInfo) { [string]$_.CategoryInfo.Category } else { "" };',
    '  if ($cat -match $permRx -or $msg -match $permRx) { $requiresElevation = $true; }',
    '  $nvmeError = $msg.Trim();',
    '}',
    '[PSCustomObject]@{ acpi = $acpi; nvme = $nvme; requiresElevation = $requiresElevation; acpiError = $acpiError; nvmeError = $nvmeError } | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');
}

// ---------------------------------------------------------------------------
// Tier 2 #11: SSD / NVMe SMART Health, Chain Growth Forecast & Log Scanner
// ---------------------------------------------------------------------------

const SSD_SMART_UNSUPPORTED_ERROR_REGEX =
  /not\s+supported|not\s+implemented|invalid\s+class|invalid\s+namespace|0x8004100c|0x80041010|not\s+found|no\s+msft_physicaldisk|not\s+recognized|no\s+storage\s+reliability/i;

function normalizeSmartMediaType(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === 3) return 'HDD';
    if (raw === 4) return 'SSD';
    if (raw === 5) return 'SCM';
    if (raw === 0) return 'Unspecified';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '3') return 'HDD';
    if (trimmed === '4') return 'SSD';
    if (trimmed === '5') return 'SCM';
    if (trimmed === '0') return 'Unspecified';
    const clean = trimmed.replace(/\s+/g, ' ').slice(0, 32);
    if (clean.length > 0) return clean;
  }
  return 'Unknown';
}

function normalizeSmartHealthStatus(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw === 0) return 'Healthy';
    if (raw === 1) return 'Warning';
    if (raw === 2) return 'Unhealthy';
    if (raw === 5) return 'Unknown';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '0') return 'Healthy';
    if (trimmed === '1') return 'Warning';
    if (trimmed === '2') return 'Unhealthy';
    if (trimmed === '5') return 'Unknown';
    const clean = trimmed.replace(/\s+/g, ' ').slice(0, 32);
    if (clean.length > 0) return clean;
  }
  return 'Unknown';
}

function isSmartHealthStatusAbnormal(healthStatus: string): boolean {
  const norm = String(healthStatus || '').trim().toLowerCase();
  if (!norm || norm === 'healthy' || norm === 'unknown') {
    return false;
  }
  return true;
}

function sanitizeWearPct(raw: unknown): number | null {
  const val = toFiniteNumber(raw);
  if (val === null || val < 0 || val > 100) return null;
  const rounded = round1(val);
  return rounded === 0 ? 0 : rounded;
}

function sanitizeNonNegativeInt(raw: unknown): number | null {
  const val = toFiniteNumber(raw);
  if (val === null || val < 0) return null;
  const floored = Math.floor(val);
  return floored === 0 ? 0 : floored;
}

function parseSingleSmartDriveItem(
  item: Record<string, unknown>,
  idx: number
): SsdSmartDriveHealth {
  const deviceIdStr =
    item.DeviceId !== undefined && item.DeviceId !== null && String(item.DeviceId).trim()
      ? `Storage Disk ${String(item.DeviceId).trim()}`
      : `Storage Drive #${idx + 1}`;
  const friendlyName = sanitizeSensorLabel(
    item.FriendlyName ?? item.friendlyName ?? item.Model ?? item.model ?? item.Name ?? item.name,
    deviceIdStr
  );
  const mediaType = normalizeSmartMediaType(item.MediaType ?? item.mediaType);
  const healthStatus = normalizeSmartHealthStatus(item.HealthStatus ?? item.healthStatus);
  const wearPct = sanitizeWearPct(item.wearPct ?? item.Wear ?? item.wear);
  const temperatureC = sanitizeThermalTempForSource(
    toFiniteNumber(item.temperatureC ?? item.Temperature ?? item.temperature),
    'nvme'
  );
  const readErrorsUncorrected = sanitizeNonNegativeInt(
    item.readErrorsUncorrected ??
      item.ReadErrorsUncorrected ??
      item.uncorrectedReadErrors
  );
  const writeErrorsUncorrected = sanitizeNonNegativeInt(
    item.writeErrorsUncorrected ??
      item.WriteErrorsUncorrected ??
      item.uncorrectedWriteErrors
  );
  const powerOnHours = sanitizeNonNegativeInt(item.powerOnHours ?? item.PowerOnHours);

  return {
    friendlyName,
    mediaType,
    healthStatus,
    wearPct,
    temperatureC,
    readErrorsUncorrected,
    writeErrorsUncorrected,
    powerOnHours,
  };
}

function looksLikeSmartDriveObject(obj: Record<string, unknown>): boolean {
  const driveKeys = [
    'FriendlyName',
    'friendlyName',
    'HealthStatus',
    'healthStatus',
    'MediaType',
    'mediaType',
    'Wear',
    'wearPct',
    'Temperature',
    'temperatureC',
    'ReadErrorsUncorrected',
    'readErrorsUncorrected',
    'WriteErrorsUncorrected',
    'writeErrorsUncorrected',
    'PowerOnHours',
    'powerOnHours',
  ];
  return driveKeys.some((k) => k in obj);
}

/**
 * Pure parser for the read-only Windows PowerShell SMART reliability probe JSON output
 * (`Get-PhysicalDisk` joined with `Get-StorageReliabilityCounter`).
 * Distinguishes permission/elevation failures (`requiresElevation: true`) from VM / unsupported hardware.
 */
export function parseWindowsSmartProbeJson(rawJson: string): {
  drives: SsdSmartDriveHealth[];
  requiresElevation: boolean;
  probeError: string | null;
} {
  const trimmed = String(rawJson || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return {
      drives: [],
      requiresElevation: false,
      probeError: 'SSD SMART probe returned empty output.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      drives: [],
      requiresElevation: false,
      probeError: 'SSD SMART probe returned invalid JSON output.',
    };
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      drives: [],
      requiresElevation: false,
      probeError: 'SSD SMART probe returned an unexpected JSON structure.',
    };
  }

  if (Array.isArray(parsed)) {
    const items = normalizeThermalJsonArray(parsed);
    const drives = items.map((item, idx) => parseSingleSmartDriveItem(item, idx));
    return { drives, requiresElevation: false, probeError: null };
  }

  const obj = parsed as Record<string, unknown>;
  const hasWrapperKeys =
    'drives' in obj ||
    'disks' in obj ||
    'requiresElevation' in obj ||
    'accessDenied' in obj ||
    'probeError' in obj ||
    'error' in obj ||
    'diskError' in obj ||
    'storageError' in obj ||
    'reliabilityError' in obj;

  if (!hasWrapperKeys && looksLikeSmartDriveObject(obj)) {
    return {
      drives: [parseSingleSmartDriveItem(obj, 0)],
      requiresElevation: false,
      probeError: null,
    };
  }

  let requiresElevation = obj.requiresElevation === true || obj.accessDenied === true;
  const rawDrives = obj.drives ?? obj.disks;
  const drives = normalizeThermalJsonArray(rawDrives).map((item, idx) =>
    parseSingleSmartDriveItem(item, idx)
  );

  const explicitTopError =
    typeof obj.probeError === 'string' && obj.probeError.trim().length > 0
      ? obj.probeError.trim().slice(0, 240)
      : typeof obj.error === 'string' && obj.error.trim().length > 0
        ? obj.error.trim().slice(0, 240)
        : null;

  const subErrors: string[] = [];
  for (const rawErr of [obj.diskError, obj.reliabilityError, obj.storageError]) {
    if (typeof rawErr === 'string' && rawErr.trim().length > 0) {
      subErrors.push(rawErr.trim());
    }
  }

  if (explicitTopError && THERMAL_ACCESS_DENIED_REGEX.test(explicitTopError)) {
    requiresElevation = true;
  }

  const accessDeniedErrors: string[] = [];
  const unexpectedErrors: string[] = [];
  for (const errMsg of subErrors) {
    if (THERMAL_ACCESS_DENIED_REGEX.test(errMsg)) {
      requiresElevation = true;
      accessDeniedErrors.push(errMsg);
    } else if (!SSD_SMART_UNSUPPORTED_ERROR_REGEX.test(errMsg)) {
      unexpectedErrors.push(errMsg);
    }
  }

  let probeError: string | null = explicitTopError;
  if (!probeError && drives.length === 0) {
    if (requiresElevation) {
      const detail = accessDeniedErrors[0]
        ? ` (${accessDeniedErrors[0].slice(0, 160)})`
        : '';
      probeError = `Administrator privileges required to read Windows SSD/NVMe SMART reliability counters${detail}.`;
    } else if (unexpectedErrors.length > 0) {
      probeError = unexpectedErrors.join('; ').slice(0, 240);
    }
  }

  return {
    drives,
    requiresElevation,
    probeError,
  };
}

function parseCalendarDateIsoToUtcDay(dateIso: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateIso || '').trim());
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(utcMs)) return null;
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utcMs / 86_400_000);
}

function normalizeChainGrowthSamples(
  rawSamples: unknown,
  maxDays = CHAIN_GROWTH_MAX_DAYS
): ChainGrowthSample[] {
  if (!Array.isArray(rawSamples)) return [];
  const byDay = new Map<number, ChainGrowthSample>();
  for (const item of rawSamples) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const dateIso = typeof rec.dateIso === 'string' ? rec.dateIso.trim() : '';
    const dayNum = parseCalendarDateIsoToUtcDay(dateIso);
    if (dayNum === null) continue;
    const chainDirGb = toFiniteNumber(rec.chainDirGb);
    const freeDiskGb = toFiniteNumber(rec.freeDiskGb);
    if (chainDirGb === null || chainDirGb < 0 || freeDiskGb === null || freeDiskGb < 0) continue;
    byDay.set(dayNum, {
      dateIso,
      chainDirGb: round4(chainDirGb),
      freeDiskGb: round1(freeDiskGb),
    });
  }

  const sorted = Array.from(byDay.entries())
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1]);

  if (maxDays > 0 && sorted.length > maxDays) {
    return sorted.slice(-maxDays);
  }
  return sorted;
}

/**
 * Pure linear-trend chain-data growth forecaster.
 * Computes daily GB/day growth across >= 2 distinct calendar days (OLS slope; null when < 2 days
 * or flat/shrinking), and projects days until the 15 GB low-disk warning and 5 GB emergency brake.
 */
export function computeChainGrowthForecast(
  samples: ChainGrowthSample[],
  currentFreeDiskGb: number
): {
  dailyGrowthGbPerDay: number | null;
  daysUntil15GbWarning: number | null;
  daysUntil5GbBrake: number | null;
} {
  const validPoints: Array<{ dayNum: number; chainDirGb: number }> = [];
  const byDay = new Map<number, number>();
  for (const sample of samples || []) {
    if (!sample || typeof sample !== 'object') continue;
    const dayNum = parseCalendarDateIsoToUtcDay(sample.dateIso);
    if (dayNum === null) continue;
    if (typeof sample.chainDirGb !== 'number' || !Number.isFinite(sample.chainDirGb) || sample.chainDirGb < 0) {
      continue;
    }
    byDay.set(dayNum, sample.chainDirGb);
  }

  for (const [dayNum, chainDirGb] of Array.from(byDay.entries()).sort((a, b) => a[0] - b[0])) {
    validPoints.push({ dayNum, chainDirGb });
  }

  let dailyGrowthGbPerDay: number | null = null;
  if (validPoints.length >= 2) {
    const baseDay = validPoints[0].dayNum;
    const n = validPoints.length;
    let sumX = 0;
    let sumY = 0;
    for (const pt of validPoints) {
      sumX += pt.dayNum - baseDay;
      sumY += pt.chainDirGb;
    }
    const meanX = sumX / n;
    const meanY = sumY / n;
    let sxx = 0;
    let sxy = 0;
    for (const pt of validPoints) {
      const dx = pt.dayNum - baseDay - meanX;
      const dy = pt.chainDirGb - meanY;
      sxx += dx * dx;
      sxy += dx * dy;
    }
    if (sxx > 0) {
      const rawSlope = sxy / sxx;
      if (Number.isFinite(rawSlope) && rawSlope > 0) {
        const rounded = round4(rawSlope);
        if (rounded > 0) {
          dailyGrowthGbPerDay = rounded;
        }
      }
    }
  }

  const validFreeDisk =
    typeof currentFreeDiskGb === 'number' &&
    Number.isFinite(currentFreeDiskGb) &&
    currentFreeDiskGb >= 0;

  if (!validFreeDisk) {
    return {
      dailyGrowthGbPerDay,
      daysUntil15GbWarning: null,
      daysUntil5GbBrake: null,
    };
  }

  const daysUntil15GbWarning =
    currentFreeDiskGb <= SSD_WARNING_GB
      ? 0
      : dailyGrowthGbPerDay !== null && dailyGrowthGbPerDay > 0
        ? Math.max(0, Math.floor((currentFreeDiskGb - SSD_WARNING_GB) / dailyGrowthGbPerDay))
        : null;

  const daysUntil5GbBrake =
    currentFreeDiskGb <= SSD_EMERGENCY_GB
      ? 0
      : dailyGrowthGbPerDay !== null && dailyGrowthGbPerDay > 0
        ? Math.max(0, Math.floor((currentFreeDiskGb - SSD_EMERGENCY_GB) / dailyGrowthGbPerDay))
        : null;

  return {
    dailyGrowthGbPerDay,
    daysUntil15GbWarning,
    daysUntil5GbBrake,
  };
}

function sanitizeBloatedLogFileName(rawName: string): string {
  const base = path.basename(String(rawName || '').replace(/\\/g, '/'));
  const clean = base
    .replace(/[\r\n\x00-\x1f\x7f/\\]+/g, '')
    .trim()
    .slice(0, 128);
  return clean || 'unknown.log';
}

function sanitizeBloatedLogLocationLabel(rawLabel: string): string {
  const clean = String(rawLabel || '')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '')
    .replace(/\/(?:Users|home|var|etc|tmp|opt|mnt)\/[^\s"'<>|]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  return clean || 'Data Directory';
}

/**
 * Read-only bounded-depth (max depth 2) scanner for oversized `*.log` files exceeding `thresholdMb` MB.
 * Never follows symlinks/junctions and strictly sanitizes filenames (no full user paths).
 */
export async function scanBloatedLogFiles(
  dirs: Array<{ dirPath: string; locationLabel: string }>,
  thresholdMb: number
): Promise<BloatedLogFile[]> {
  if (
    !Array.isArray(dirs) ||
    dirs.length === 0 ||
    typeof thresholdMb !== 'number' ||
    !Number.isFinite(thresholdMb) ||
    thresholdMb <= 0
  ) {
    return [];
  }

  const thresholdBytes = thresholdMb * 1024 * 1024;
  const visitedDirs = new Set<string>();
  const visitedFiles = new Set<string>();
  const found: BloatedLogFile[] = [];

  for (const target of dirs) {
    if (!target || typeof target.dirPath !== 'string' || !target.dirPath.trim()) continue;
    const resolvedRoot = path.resolve(target.dirPath.trim());
    const safeLabel = sanitizeBloatedLogLocationLabel(target.locationLabel);

    try {
      const rootStat = await fs.promises.lstat(resolvedRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    } catch {
      continue;
    }

    const stack: Array<{ dir: string; depth: number }> = [{ dir: resolvedRoot, depth: 0 }];
    let visitedInDir = 0;

    while (stack.length > 0 && visitedInDir < BLOATED_LOG_SCAN_MAX_ENTRIES_PER_DIR) {
      const current = stack.pop()!;
      const dirKey = process.platform === 'win32' ? current.dir.toLowerCase() : current.dir;
      if (visitedDirs.has(dirKey)) continue;
      visitedDirs.add(dirKey);

      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (visitedInDir >= BLOATED_LOG_SCAN_MAX_ENTRIES_PER_DIR) break;
        visitedInDir += 1;
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(current.dir, entry.name);

        if (entry.isDirectory()) {
          if (current.depth < BLOATED_LOG_SCAN_MAX_DEPTH) {
            stack.push({ dir: fullPath, depth: current.depth + 1 });
          }
          continue;
        }

        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.log')) {
          continue;
        }

        const fileKey = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
        if (visitedFiles.has(fileKey)) continue;
        visitedFiles.add(fileKey);

        try {
          const st = await fs.promises.lstat(fullPath);
          if (st.isFile() && !st.isSymbolicLink() && Number.isFinite(st.size) && st.size > thresholdBytes) {
            found.push({
              fileName: sanitizeBloatedLogFileName(entry.name),
              sizeMb: round2(st.size / (1024 * 1024)),
              locationLabel: safeLabel,
            });
          }
        } catch {
          // Ignore transient file locks
        }
      }
    }
  }

  found.sort((a, b) => b.sizeMb - a.sizeMb || a.fileName.localeCompare(b.fileName));
  return found.slice(0, BLOATED_LOG_MAX_RESULTS);
}

/**
 * Pure status evaluator for Tier 2 #11 SSD / NVMe SMART Health, Chain-Data Growth Forecasting,
 * and Bloated Log File detection. Strictly prevents false-green `'healthy'` states when
 * `drives.length === 0`, `!supported`, or `probeError !== null`.
 */
export function evaluateSsdSmartStatus(
  input: EvaluateSsdSmartStatusInput
): SsdSmartForecastStatus {
  const cfg = input.config;
  const normalizedConfig: SsdSmartGuardConfig = {
    enabled: Boolean(cfg?.enabled),
    wearWarnPct:
      typeof cfg?.wearWarnPct === 'number' && Number.isFinite(cfg.wearWarnPct)
        ? round1(cfg.wearWarnPct)
        : DEFAULT_SSD_SMART_GUARD_CONFIG.wearWarnPct,
    forecastWarnDays:
      typeof cfg?.forecastWarnDays === 'number' && Number.isFinite(cfg.forecastWarnDays)
        ? Math.round(cfg.forecastWarnDays)
        : DEFAULT_SSD_SMART_GUARD_CONFIG.forecastWarnDays,
    logBloatThresholdMb:
      typeof cfg?.logBloatThresholdMb === 'number' && Number.isFinite(cfg.logBloatThresholdMb)
        ? round1(cfg.logBloatThresholdMb)
        : DEFAULT_SSD_SMART_GUARD_CONFIG.logBloatThresholdMb,
  };

  const cleanSamples = normalizeChainGrowthSamples(input.growthSamples || [], CHAIN_GROWTH_MAX_DAYS);
  const lastCheckedAt = input.lastCheckedAt ?? null;

  if (!normalizedConfig.enabled) {
    return {
      config: normalizedConfig,
      status: 'unverified',
      drives: [],
      maxWearPct: null,
      totalUncorrectedErrors: 0,
      supported: false,
      requiresElevation: false,
      growthSamples: cleanSamples,
      dailyGrowthGbPerDay: null,
      daysUntil15GbWarning: null,
      daysUntil5GbBrake: null,
      bloatedLogs: [],
      lastCheckedAt,
      probeError: null,
      summary: 'SSD / NVMe SMART Health & Chain Growth Guard is disabled.',
    };
  }

  const cleanDrives: SsdSmartDriveHealth[] = [];
  for (const d of input.drives || []) {
    if (!d || typeof d !== 'object') continue;
    cleanDrives.push({
      friendlyName: sanitizeSensorLabel(d.friendlyName, `Storage Drive #${cleanDrives.length + 1}`),
      mediaType: normalizeSmartMediaType(d.mediaType),
      healthStatus: normalizeSmartHealthStatus(d.healthStatus),
      wearPct: sanitizeWearPct(d.wearPct),
      temperatureC: sanitizeThermalTempForSource(d.temperatureC, 'nvme'),
      readErrorsUncorrected: sanitizeNonNegativeInt(d.readErrorsUncorrected),
      writeErrorsUncorrected: sanitizeNonNegativeInt(d.writeErrorsUncorrected),
      powerOnHours: sanitizeNonNegativeInt(d.powerOnHours),
    });
  }

  const cleanBloatedLogs: BloatedLogFile[] = [];
  for (const logFile of input.bloatedLogs || []) {
    if (!logFile || typeof logFile !== 'object') continue;
    const sizeMb = toFiniteNumber(logFile.sizeMb);
    if (sizeMb === null || sizeMb <= 0) continue;
    cleanBloatedLogs.push({
      fileName: sanitizeBloatedLogFileName(logFile.fileName),
      sizeMb: round2(sizeMb),
      locationLabel: sanitizeBloatedLogLocationLabel(logFile.locationLabel),
    });
  }

  const wearValues = cleanDrives
    .map((d) => d.wearPct)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const maxWearPct = wearValues.length > 0 ? Math.max(...wearValues) : null;

  let totalUncorrectedErrors = 0;
  for (const d of cleanDrives) {
    if (d.readErrorsUncorrected !== null && d.readErrorsUncorrected > 0) {
      totalUncorrectedErrors += d.readErrorsUncorrected;
    }
    if (d.writeErrorsUncorrected !== null && d.writeErrorsUncorrected > 0) {
      totalUncorrectedErrors += d.writeErrorsUncorrected;
    }
  }

  const autoForecast =
    input.currentFreeDiskGb !== undefined
      ? computeChainGrowthForecast(cleanSamples, input.currentFreeDiskGb)
      : null;

  const dailyGrowthGbPerDay =
    input.dailyGrowthGbPerDay !== undefined
      ? input.dailyGrowthGbPerDay !== null &&
        Number.isFinite(input.dailyGrowthGbPerDay) &&
        input.dailyGrowthGbPerDay > 0
        ? round4(input.dailyGrowthGbPerDay)
        : null
      : (autoForecast?.dailyGrowthGbPerDay ?? null);

  const daysUntil15GbWarning =
    input.daysUntil15GbWarning !== undefined
      ? input.daysUntil15GbWarning !== null &&
        Number.isFinite(input.daysUntil15GbWarning) &&
        input.daysUntil15GbWarning >= 0
        ? Math.floor(input.daysUntil15GbWarning)
        : null
      : (autoForecast?.daysUntil15GbWarning ?? null);

  const daysUntil5GbBrake =
    input.daysUntil5GbBrake !== undefined
      ? input.daysUntil5GbBrake !== null &&
        Number.isFinite(input.daysUntil5GbBrake) &&
        input.daysUntil5GbBrake >= 0
        ? Math.floor(input.daysUntil5GbBrake)
        : null
      : (autoForecast?.daysUntil5GbBrake ?? null);

  const requiresElevation = Boolean(input.requiresElevation);
  const rawProbeError =
    typeof input.probeError === 'string' && input.probeError.trim().length > 0
      ? input.probeError.trim().slice(0, 240)
      : null;

  const hasReadableSmartCounters = cleanDrives.some(
    (d) =>
      d.wearPct !== null ||
      d.temperatureC !== null ||
      d.readErrorsUncorrected !== null ||
      d.writeErrorsUncorrected !== null ||
      d.powerOnHours !== null
  );

  const supported =
    cleanDrives.length > 0 &&
    (input.supported !== undefined ? Boolean(input.supported) : hasReadableSmartCounters);

  const criticalReasons: string[] = [];
  const warnReasons: string[] = [];

  if (totalUncorrectedErrors > 0) {
    criticalReasons.push(`${totalUncorrectedErrors} uncorrected SMART read/write error(s)`);
  }
  const unhealthyDrives = cleanDrives.filter((d) => isSmartHealthStatusAbnormal(d.healthStatus));
  if (unhealthyDrives.length > 0) {
    const desc = unhealthyDrives
      .map((d) => `${d.friendlyName} (${d.healthStatus})`)
      .slice(0, 3)
      .join(', ');
    criticalReasons.push(`drive health status abnormal: ${desc}`);
  }
  if (maxWearPct !== null && maxWearPct >= SSD_SMART_WEAR_CRITICAL_PCT) {
    criticalReasons.push(
      `SSD wear reached ${maxWearPct}% (>= ${SSD_SMART_WEAR_CRITICAL_PCT}% critical endurance limit)`
    );
  }
  if (daysUntil5GbBrake !== null && daysUntil5GbBrake <= SSD_SMART_FORECAST_CRITICAL_DAYS) {
    criticalReasons.push(
      daysUntil5GbBrake === 0
        ? 'free disk space is already at or below the 5 GB emergency brake floor'
        : `projected to hit 5 GB emergency brake in ${daysUntil5GbBrake} day(s) (<= ${SSD_SMART_FORECAST_CRITICAL_DAYS}d critical)`
    );
  }

  if (
    maxWearPct !== null &&
    maxWearPct >= normalizedConfig.wearWarnPct &&
    maxWearPct < SSD_SMART_WEAR_CRITICAL_PCT
  ) {
    warnReasons.push(
      `SSD wear reached ${maxWearPct}% (>= ${normalizedConfig.wearWarnPct}% warning threshold)`
    );
  }
  if (
    daysUntil5GbBrake !== null &&
    daysUntil5GbBrake > SSD_SMART_FORECAST_CRITICAL_DAYS &&
    daysUntil5GbBrake <= normalizedConfig.forecastWarnDays
  ) {
    warnReasons.push(
      `projected to hit 5 GB emergency brake in ${daysUntil5GbBrake} day(s) (<= ${normalizedConfig.forecastWarnDays}d warning threshold)`
    );
  }
  if (cleanBloatedLogs.length > 0) {
    const topLog = cleanBloatedLogs[0];
    warnReasons.push(
      `${cleanBloatedLogs.length} bloated log file(s) > ${normalizedConfig.logBloatThresholdMb} MB (largest: ${topLog.fileName} at ${topLog.sizeMb} MB)`
    );
  }

  let status: SsdSmartStatusLevel;
  if (criticalReasons.length > 0) {
    status = 'critical';
  } else if (warnReasons.length > 0) {
    status = 'warn';
  } else if (rawProbeError !== null) {
    status = 'unverified';
  } else if (!supported || cleanDrives.length === 0) {
    status = requiresElevation ? 'unverified' : 'unsupported';
  } else {
    status = 'healthy';
  }

  let summary: string;
  if (status === 'critical') {
    const extra = warnReasons.length > 0 ? ` Also: ${warnReasons.join('; ')}.` : '';
    summary = `CRITICAL SSD / storage risk: ${criticalReasons.join('; ')}.${extra}`;
  } else if (status === 'warn') {
    const smartNote = !supported
      ? requiresElevation
        ? ' (Windows SMART counters require Administrator elevation.)'
        : ' (Hardware SMART counters unavailable on this host.)'
      : '';
    summary = `SSD / storage warning: ${warnReasons.join('; ')}.${smartNote}`;
  } else if (status === 'unverified') {
    const effectiveErr =
      rawProbeError ||
      'Administrator privileges required to read Windows SSD/NVMe SMART reliability counters.';
    summary = requiresElevation
      ? /administrator/i.test(effectiveErr)
        ? `SSD SMART health unverified — ${effectiveErr}`
        : `SSD SMART health unverified — Administrator privileges are required to read Windows storage reliability counters (${effectiveErr}).`
      : `SSD SMART health unverified — probe error: ${effectiveErr}`;
  } else if (status === 'unsupported') {
    const forecastSuffix =
      dailyGrowthGbPerDay !== null && daysUntil5GbBrake !== null
        ? ` Chain growth +${dailyGrowthGbPerDay} GB/day (~${daysUntil5GbBrake}d to 5 GB brake).`
        : cleanSamples.length > 0
          ? ` Tracking ${cleanSamples.length} day(s) of chain-data growth history.`
          : '';
    summary = `No readable SSD/NVMe SMART reliability counters exposed by this OS, VM, or storage controller.${forecastSuffix}`;
  } else {
    const wearText = maxWearPct !== null ? `max wear ${maxWearPct}%` : 'wear counter N/A';
    const forecastText =
      dailyGrowthGbPerDay !== null && daysUntil5GbBrake !== null
        ? `chain growth +${dailyGrowthGbPerDay} GB/day (~${daysUntil5GbBrake}d to 5 GB brake)`
        : `chain growth history ${cleanSamples.length}/2 days`;
    const elevNote = requiresElevation
      ? ' (Some additional disks required Administrator elevation.)'
      : '';
    summary = `SSD SMART healthy across ${cleanDrives.length} drive(s) (${wearText}, 0 uncorrected errors; ${forecastText}; 0 bloated logs).${elevNote}`;
  }

  return {
    config: normalizedConfig,
    status,
    drives: cleanDrives,
    maxWearPct,
    totalUncorrectedErrors,
    supported,
    requiresElevation,
    growthSamples: cleanSamples,
    dailyGrowthGbPerDay,
    daysUntil15GbWarning,
    daysUntil5GbBrake,
    bloatedLogs: cleanBloatedLogs,
    lastCheckedAt,
    probeError: rawProbeError,
    summary,
  };
}

function buildWindowsSsdSmartProbeScript(): string {
  return [
    "$ProgressPreference = 'SilentlyContinue';",
    "$WarningPreference = 'SilentlyContinue';",
    '$drives = @();',
    '$diskError = $null;',
    '$reliabilityError = $null;',
    '$requiresElevation = $false;',
    "$permRx = 'AccessDenied|Access is denied|Access denied|UnauthorizedAccess|PermissionDenied|SecurityError|Access to a CIM resource|0x80041003|0x80070005|privilege';",
    'try {',
    '  $disks = @(Get-PhysicalDisk -ErrorAction Stop);',
    '  foreach ($d in $disks) {',
    '    if ($null -eq $d) { continue }',
    '    $rel = $null;',
    '    try {',
    '      $rel = $d | Get-StorageReliabilityCounter -ErrorAction Stop | Select-Object -First 1;',
    '    } catch {',
    '      $eMsg = [string]$_.Exception.Message;',
    '      $eCat = if ($_.CategoryInfo) { [string]$_.CategoryInfo.Category } else { "" };',
    '      if ($eCat -match $permRx -or $eMsg -match $permRx) { $requiresElevation = $true; }',
    '      if (-not $reliabilityError) { $reliabilityError = $eMsg.Trim(); }',
    '    }',
    '    $wear = if ($null -ne $rel -and $null -ne $rel.Wear) { [double]$rel.Wear } else { $null };',
    '    $temp = if ($null -ne $rel -and $null -ne $rel.Temperature) { [double]$rel.Temperature } else { $null };',
    '    $rErr = if ($null -ne $rel -and $null -ne $rel.ReadErrorsUncorrected) { [double]$rel.ReadErrorsUncorrected } else { $null };',
    '    $wErr = if ($null -ne $rel -and $null -ne $rel.WriteErrorsUncorrected) { [double]$rel.WriteErrorsUncorrected } else { $null };',
    '    $poh = if ($null -ne $rel -and $null -ne $rel.PowerOnHours) { [double]$rel.PowerOnHours } else { $null };',
    '    $hasSmart = ($null -ne $wear) -or ($null -ne $temp -and $temp -gt 0) -or ($null -ne $rErr) -or ($null -ne $wErr) -or ($null -ne $poh);',
    '    $hs = if ($null -ne $d.HealthStatus) { [string]$d.HealthStatus } else { "Unknown" };',
    '    $isAbnormalHealth = ($hs -ne "") -and ($hs -ne "Healthy") -and ($hs -ne "Unknown");',
    '    if ($hasSmart -or $isAbnormalHealth) {',
    '      $drives += [PSCustomObject]@{',
    '        FriendlyName = if ($d.FriendlyName) { [string]$d.FriendlyName } else { "Storage Disk $($d.DeviceId)" };',
    '        MediaType = if ($null -ne $d.MediaType) { [string]$d.MediaType } else { "Unknown" };',
    '        HealthStatus = $hs;',
    '        Wear = $wear;',
    '        Temperature = $temp;',
    '        ReadErrorsUncorrected = $rErr;',
    '        WriteErrorsUncorrected = $wErr;',
    '        PowerOnHours = $poh;',
    '      };',
    '    }',
    '  }',
    '} catch {',
    '  $msg = [string]$_.Exception.Message;',
    '  $cat = if ($_.CategoryInfo) { [string]$_.CategoryInfo.Category } else { "" };',
    '  if ($cat -match $permRx -or $msg -match $permRx) { $requiresElevation = $true; }',
    '  $diskError = $msg.Trim();',
    '}',
    '[PSCustomObject]@{ drives = @($drives); requiresElevation = $requiresElevation; diskError = $diskError; reliabilityError = $reliabilityError } | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');
}

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs = 4000
): Promise<{ ok: boolean; stdout: string; stderr: string; errorMessage: string | null }> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            resolve({
              ok: false,
              stdout: String(stdout || ''),
              stderr: String(stderr || ''),
              errorMessage: err.message || 'Command failed',
            });
            return;
          }
          resolve({
            ok: true,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            errorMessage: null,
          });
        }
      );
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        errorMessage: err instanceof Error ? err.message : 'Command invocation failed',
      });
    }
  });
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

  // Tier 1 #4: Windows Update Guard state
  private windowsUpdateGuardStatus: WindowsUpdateGuardStatus = {
    pendingReboot: false,
    pendingRebootSources: [],
    activeHoursStart: null,
    activeHoursEnd: null,
    updatesPausedUntil: null,
    lastCheckedAt: null,
    probeError: null,
    maintenanceWindowAligned: null,
    summary: 'Windows Update guard check not yet executed in this session.',
  };
  private lastPendingRebootLogged = false;

  // Tier 1 #3: UPS / Battery Power Guard state & config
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

  // Tier 3 #14: Thermal & CPU Throttling Guard state & config
  private thermalGuardConfig: ThermalGuardConfig = { ...DEFAULT_THERMAL_GUARD_CONFIG };
  private thermalGuardStatus: ThermalGuardStatus = {
    config: { ...DEFAULT_THERMAL_GUARD_CONFIG },
    status: 'disabled',
    cpuTempC: null,
    nvmeTempC: null,
    maxTempC: null,
    readings: [],
    supported: false,
    requiresElevation: false,
    consecutiveWarnSamples: 0,
    ecoModeAutoEngaged: false,
    lastCheckedAt: null,
    probeError: null,
    summary:
      'Thermal & CPU Throttling Guard is disabled (opt-in for Mini-PC / laptop staking nodes).',
  };
  private thermalConsecutiveWarnSamples = 0;
  private thermalEcoModeAutoEngaged = false;
  private lastThermalAlertLevel: 'warn' | 'critical' | null = null;
  private thermalAlertCallback: ThermalAlertCallback | null = null;
  private thermalProbeInFlight: Promise<ThermalGuardStatus> | null = null;

  // Tier 2 #11: SSD / NVMe SMART Health, Chain-Data Growth Forecasting & Bloated Log Scanner
  private userDataDir: string | null = null;
  private chainGrowthSamples: ChainGrowthSample[] = [];
  private ssdSmartGuardConfig: SsdSmartGuardConfig = { ...DEFAULT_SSD_SMART_GUARD_CONFIG };
  private ssdSmartForecastStatus: SsdSmartForecastStatus = {
    config: { ...DEFAULT_SSD_SMART_GUARD_CONFIG },
    status: 'unverified',
    drives: [],
    maxWearPct: null,
    totalUncorrectedErrors: 0,
    supported: false,
    requiresElevation: false,
    growthSamples: [],
    dailyGrowthGbPerDay: null,
    daysUntil15GbWarning: null,
    daysUntil5GbBrake: null,
    bloatedLogs: [],
    lastCheckedAt: null,
    probeError: null,
    summary: 'SSD / NVMe SMART health & chain-data growth forecast awaiting first probe.',
  };
  private lastSsdSmartAlertLevel: 'warn' | 'critical' | null = null;
  private ssdSmartAlertCallback: SsdSmartAlertCallback | null = null;
  private ssdSmartProbeInFlight: Promise<SsdSmartForecastStatus> | null = null;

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
    const rawDiskBrake =
      this.state.config.lowDiskBrakeEnabled && (ssdProbeFailed || ssdFreeGb < SSD_EMERGENCY_GB);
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
      emergencyBrakeActive = rawDiskBrake;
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

    const effectivePids =
      ctx.managedDaemonPids && ctx.managedDaemonPids.length > 0
        ? ctx.managedDaemonPids
        : this.managedDaemonPids;
    const watchdogActive = Boolean(ctx.watchdogManagesPriority || this.watchdogManagesPriority);

    if (effectivePids.length > 0 && daemonPriority !== this.lastAppliedPriority) {
      const applied = this.tryApplyProcessPriority(effectivePids, daemonPriority);
      this.lastEnforcementMode =
        applied.enforcementMode === 'enforced'
          ? 'enforced'
          : watchdogActive
            ? 'ps_script_only'
            : 'reported_only';
      this.lastEnforcedPids = applied.enforcedPids;
      this.lastAppliedPriority = daemonPriority;
    } else if (effectivePids.length === 0) {
      this.lastEnforcedPids = [];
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
        daemonPriority === 'BelowNormal' ? 'warning' : 'success'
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
    if (
      this.thermalGuardStatus.status === 'critical' ||
      this.thermalGuardStatus.status === 'warn'
    ) {
      warnings.push(this.thermalGuardStatus.summary);
    }
    if (
      this.ssdSmartForecastStatus.status === 'critical' ||
      this.ssdSmartForecastStatus.status === 'warn'
    ) {
      warnings.push(this.ssdSmartForecastStatus.summary);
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

    if (partial.ecoModeEnabled === false) {
      this.thermalEcoModeAutoEngaged = false;
      if (this.thermalGuardStatus.ecoModeAutoEngaged) {
        this.thermalGuardStatus = {
          ...this.thermalGuardStatus,
          ecoModeAutoEngaged: false,
        };
      }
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
    const { unrestrictedBrakeLockEnforced } = this.applyConfigPartial(partial);
    this.sampleAndEvaluate(false, false);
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
      `Scaling Tier: ${capSummary} · 3D Eco Mode: ${this.state.config.ecoModeEnabled ? 'ON' : 'OFF'} · Below-Normal Sync Priority: ${this.state.config.belowNormalDuringSync ? 'ON' : 'OFF'} · 5 GB Low-Disk Brake: ${this.state.config.lowDiskBrakeEnabled ? 'ON' : 'OFF'} · <2 GB Auto-Quiesce: ${this.state.config.autoQuiesceOnCriticalDisk ? 'ON' : 'OFF'}.${lockNote}`,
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
    currentActivePools: number,
    isSimulationSandbox = false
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

    // In Simulation Sandbox on small non-Windows preview containers (without an active drill),
    // do not block simulated practice pools solely because the cloud container has < 8 GB RAM.
    const bypassContainerRamInSim =
      isSimulationSandbox &&
      process.platform !== 'win32' &&
      this.drillOverride === 'normal' &&
      !this.state.hardwareLimit.meetsMinimumRam;

    // Live OS RAM pressure gate across ALL tiers (instantaneous fresh reading + hysteresis)
    const freshRamPressure =
      this.state.metrics.ramUsedPct >= this.state.hardwareLimit.liveRamPressureBrakePct;
    if (!bypassContainerRamInSim && (this.state.hardwareLimit.liveRamPressureBlocked || freshRamPressure)) {
      return {
        allowed: false,
        reason: `Live RAM Pressure Brake active (${this.state.metrics.ramUsedPct}% used >= ${this.state.hardwareLimit.liveRamPressureBrakePct}% threshold). Free memory before spawning new pools.`,
      };
    }

    const activeTier = this.state.config.scalingTier;
    if (
      activeTier !== 'unrestricted' &&
      !this.state.hardwareLimit.meetsMinimumRam &&
      !bypassContainerRamInSim
    ) {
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

  // -------------------------------------------------------------------------
  // Tier 1 #4: Windows Update Pending-Reboot & Active Hours Guard
  // -------------------------------------------------------------------------

  public getWindowsUpdateGuardStatus(): WindowsUpdateGuardStatus {
    return {
      ...this.windowsUpdateGuardStatus,
      pendingRebootSources: [...this.windowsUpdateGuardStatus.pendingRebootSources],
    };
  }

  public async checkWindowsUpdateGuard(
    maintenanceWindow?: { enabled: boolean; startHour: number; endHour: number } | null
  ): Promise<WindowsUpdateGuardStatus> {
    const nowIso = new Date().toISOString();
    if (process.platform !== 'win32') {
      this.windowsUpdateGuardStatus = {
        pendingReboot: false,
        pendingRebootSources: [],
        activeHoursStart: null,
        activeHoursEnd: null,
        updatesPausedUntil: null,
        lastCheckedAt: nowIso,
        probeError: null,
        maintenanceWindowAligned: null,
        summary: 'Windows Update guard is Windows-only (non-Windows host detected).',
      };
      this.onChanged();
      return this.getWindowsUpdateGuardStatus();
    }

    let regExe: string;
    try {
      regExe = resolveSystem32Binary('reg.exe');
    } catch (err) {
      this.windowsUpdateGuardStatus = parseWindowsUpdateGuardStatus(
        {
          maintenanceWindow: maintenanceWindow ?? null,
          probeError: err instanceof Error ? err.message : 'Unable to resolve System32 reg.exe',
        },
        nowIso
      );
      this.onChanged();
      return this.getWindowsUpdateGuardStatus();
    }

    const [uxRes, cbsRes, wuRes, smRes] = await Promise.all([
      execFileAsync(regExe, ['query', 'HKLM\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings'], 4000),
      execFileAsync(
        regExe,
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending'],
        4000
      ),
      execFileAsync(
        regExe,
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired'],
        4000
      ),
      execFileAsync(
        regExe,
        [
          'query',
          'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager',
          '/v',
          'PendingFileRenameOperations',
        ],
        4000
      ),
    ]);

    const activeHoursStart = uxRes.ok
      ? parseRegQueryDword(uxRes.stdout, 'ActiveHoursStart')
      : null;
    const activeHoursEnd = uxRes.ok ? parseRegQueryDword(uxRes.stdout, 'ActiveHoursEnd') : null;
    const pauseUpdatesExpiryTime = uxRes.ok
      ? parseRegQueryString(uxRes.stdout, 'PauseUpdatesExpiryTime')
      : null;

    const cbsRebootPending = cbsRes.ok;
    const wuRebootRequired = wuRes.ok;
    const pendingFileRenameOperations =
      smRes.ok && parseRegQueryHasMultiSzEntries(smRes.stdout, 'PendingFileRenameOperations');

    // Distinguish "access denied / command error" from normal "key does not exist"
    const uxAccessDenied =
      !uxRes.ok && /access is denied/i.test(`${uxRes.stderr}\n${uxRes.errorMessage || ''}`);

    this.windowsUpdateGuardStatus = parseWindowsUpdateGuardStatus(
      {
        activeHoursStart,
        activeHoursEnd,
        pauseUpdatesExpiryTime,
        cbsRebootPending,
        wuRebootRequired,
        pendingFileRenameOperations,
        maintenanceWindow: maintenanceWindow ?? null,
        probeError: uxAccessDenied ? 'Registry read restricted by OS policy' : null,
      },
      nowIso
    );

    if (this.windowsUpdateGuardStatus.pendingReboot && !this.lastPendingRebootLogged) {
      this.lastPendingRebootLogged = true;
      this.log(
        'watchdog',
        'Windows Update Pending Reboot Detected',
        this.windowsUpdateGuardStatus.summary ||
          `Pending reboot sources: ${this.windowsUpdateGuardStatus.pendingRebootSources.join(', ')}.`,
        'warning'
      );
    } else if (!this.windowsUpdateGuardStatus.pendingReboot && this.lastPendingRebootLogged) {
      this.lastPendingRebootLogged = false;
      this.log(
        'watchdog',
        'Windows Update Pending Reboot Cleared',
        'No pending Windows Update reboot flags remain in registry.',
        'success'
      );
    }

    this.onChanged();
    return this.getWindowsUpdateGuardStatus();
  }

  // -------------------------------------------------------------------------
  // Tier 1 #3: UPS / Battery Power Guard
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

  public async pollUpsPowerStatus(): Promise<UpsPowerStatus> {
    const nowIso = new Date().toISOString();
    if (process.platform !== 'win32') {
      this.upsPowerStatus = {
        ...this.upsPowerStatus,
        powerSource: 'ac',
        batteryPercent: null,
        estimatedRuntimeMinutes: null,
        criticalPowerThresholdPct: this.upsPowerConfig.criticalPowerThresholdPct,
        autoQuiesceOnCriticalPower: this.upsPowerConfig.autoQuiesceOnCriticalPower,
        lastCheckedAt: nowIso,
        probeError: null,
      };
      this.onChanged();
      return this.getUpsPowerStatus();
    }

    let psExe: string;
    try {
      psExe = resolveSystem32Binary(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
    } catch (err) {
      this.upsPowerStatus = {
        ...this.upsPowerStatus,
        powerSource: 'ac',
        batteryPercent: null,
        estimatedRuntimeMinutes: null,
        lastCheckedAt: nowIso,
        probeError: err instanceof Error ? err.message : 'Unable to resolve System32 PowerShell',
      };
      this.onChanged();
      return this.getUpsPowerStatus();
    }

    const script = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$ps = [System.Windows.Forms.SystemInformation]::PowerStatus;',
      '[PSCustomObject]@{',
      '  PowerLineStatus = $ps.PowerLineStatus.ToString();',
      '  BatteryChargeStatus = $ps.BatteryChargeStatus.ToString();',
      '  BatteryLifePercent = $ps.BatteryLifePercent;',
      '  BatteryLifeRemaining = $ps.BatteryLifeRemaining',
      '} | ConvertTo-Json -Compress',
    ].join(' ');

    const res = await execFileAsync(
      psExe,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      4500
    );

    if (!res.ok || !res.stdout.trim()) {
      // Graceful desktop-AC fallback when power query is restricted
      this.upsPowerStatus = {
        ...this.upsPowerStatus,
        powerSource: 'ac',
        batteryPercent: null,
        estimatedRuntimeMinutes: null,
        criticalPowerThresholdPct: this.upsPowerConfig.criticalPowerThresholdPct,
        autoQuiesceOnCriticalPower: this.upsPowerConfig.autoQuiesceOnCriticalPower,
        lastCheckedAt: nowIso,
        probeError: res.errorMessage ? 'PowerStatus query unavailable (defaulting to AC)' : null,
      };
      this.onChanged();
      return this.getUpsPowerStatus();
    }

    const parsed = parseWindowsPowerProbeOutput(res.stdout);
    const evalRes = evaluateUpsPowerThreshold({
      powerSource: parsed.powerSource,
      batteryPercent: parsed.batteryPercent,
      estimatedRuntimeMinutes: parsed.estimatedRuntimeMinutes,
      config: this.upsPowerConfig,
    });

    this.upsPowerStatus = {
      ...this.upsPowerStatus,
      powerSource: parsed.powerSource,
      batteryPercent: parsed.batteryPercent,
      estimatedRuntimeMinutes: parsed.estimatedRuntimeMinutes,
      criticalPowerThresholdPct: this.upsPowerConfig.criticalPowerThresholdPct,
      autoQuiesceOnCriticalPower: this.upsPowerConfig.autoQuiesceOnCriticalPower,
      quiesceTriggered: evalRes.shouldAutoQuiesce
        ? true
        : parsed.powerSource === 'ac'
          ? false
          : this.upsPowerStatus.quiesceTriggered,
      lastCheckedAt: nowIso,
      probeError: null,
    };

    if (evalRes.isCriticalPower && evalRes.reason) {
      this.log(
        'watchdog',
        'CRITICAL Host Battery / UPS Power Level Detected',
        evalRes.reason,
        'critical'
      );
    }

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

    const nextBatteryPercent =
      typeof payload.batteryPercent === 'number' && Number.isFinite(payload.batteryPercent)
        ? Math.max(0, Math.min(100, Math.round(payload.batteryPercent)))
        : this.upsPowerStatus.batteryPercent;

    const nextRuntimeMinutes =
      typeof payload.estimatedRuntimeMinutes === 'number' &&
      Number.isFinite(payload.estimatedRuntimeMinutes)
        ? Math.max(0, Math.round(payload.estimatedRuntimeMinutes))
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

  // -------------------------------------------------------------------------
  // Tier 3 #14: Thermal & CPU Throttling Guard (Opt-In Mini-PC / Laptop Guard)
  // -------------------------------------------------------------------------

  public getThermalGuardStatus(): ThermalGuardStatus {
    return {
      ...this.thermalGuardStatus,
      config: { ...this.thermalGuardStatus.config },
      readings: this.thermalGuardStatus.readings.map((r) => ({ ...r })),
    };
  }

  public setThermalAlertCallback(cb: ((status: ThermalGuardStatus) => void) | null): void {
    this.thermalAlertCallback = cb;
  }

  public exportThermalGuardConfig(): ThermalGuardConfig {
    return { ...this.thermalGuardConfig };
  }

  public hydrateThermalGuardConfig(partial: Partial<ThermalGuardConfig>): void {
    if (!partial || typeof partial !== 'object') return;
    let nextEnabled = this.thermalGuardConfig.enabled;
    let nextWarn = this.thermalGuardConfig.warnTempC;
    let nextCritical = this.thermalGuardConfig.criticalTempC;
    let nextAutoEco = this.thermalGuardConfig.autoEcoModeOnThermalWarn;

    if (typeof partial.enabled === 'boolean') {
      nextEnabled = partial.enabled;
    }
    if (typeof partial.autoEcoModeOnThermalWarn === 'boolean') {
      nextAutoEco = partial.autoEcoModeOnThermalWarn;
    }
    if (typeof partial.warnTempC === 'number' && Number.isFinite(partial.warnTempC)) {
      nextWarn = Math.max(THERMAL_WARN_MIN_C, Math.min(THERMAL_WARN_MAX_C, round1(partial.warnTempC)));
    }
    if (typeof partial.criticalTempC === 'number' && Number.isFinite(partial.criticalTempC)) {
      nextCritical = Math.max(
        THERMAL_CRITICAL_MIN_C,
        Math.min(THERMAL_CRITICAL_MAX_C, round1(partial.criticalTempC))
      );
    }
    if (nextCritical <= nextWarn) {
      const raisedCritical = Math.min(THERMAL_CRITICAL_MAX_C, round1(nextWarn + 10));
      if (raisedCritical > nextWarn) {
        nextCritical = raisedCritical;
      } else {
        nextWarn = Math.max(THERMAL_WARN_MIN_C, round1(nextCritical - 10));
      }
    }

    this.thermalGuardConfig = {
      enabled: nextEnabled,
      warnTempC: nextWarn,
      criticalTempC: nextCritical,
      autoEcoModeOnThermalWarn: nextAutoEco,
    };

    if (!nextEnabled) {
      this.thermalConsecutiveWarnSamples = 0;
      this.thermalEcoModeAutoEngaged = false;
      this.lastThermalAlertLevel = null;
      this.thermalGuardStatus = evaluateThermalReadings([], this.thermalGuardConfig, 0, {
        requiresElevation: false,
        probeError: null,
        ecoModeAutoEngaged: false,
      }).status;
    } else if (this.thermalGuardStatus.status === 'disabled') {
      this.thermalGuardStatus = {
        ...this.thermalGuardStatus,
        config: { ...this.thermalGuardConfig },
        status: 'unverified',
        summary: 'Thermal & CPU Throttling Guard enabled — awaiting first sensor probe.',
      };
    } else {
      this.thermalGuardStatus = {
        ...this.thermalGuardStatus,
        config: { ...this.thermalGuardConfig },
      };
    }
  }

  public updateThermalGuardConfig(partial: Partial<ThermalGuardConfig>): ThermalGuardStatus {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      throw new Error('Thermal guard config payload must be an object.');
    }

    let nextEnabled = this.thermalGuardConfig.enabled;
    let nextWarn = this.thermalGuardConfig.warnTempC;
    let nextCritical = this.thermalGuardConfig.criticalTempC;
    let nextAutoEco = this.thermalGuardConfig.autoEcoModeOnThermalWarn;

    if (partial.enabled !== undefined) {
      if (typeof partial.enabled !== 'boolean') {
        throw new Error('enabled must be a boolean.');
      }
      nextEnabled = partial.enabled;
    }

    if (partial.autoEcoModeOnThermalWarn !== undefined) {
      if (typeof partial.autoEcoModeOnThermalWarn !== 'boolean') {
        throw new Error('autoEcoModeOnThermalWarn must be a boolean.');
      }
      nextAutoEco = partial.autoEcoModeOnThermalWarn;
    }

    if (partial.warnTempC !== undefined) {
      if (
        typeof partial.warnTempC !== 'number' ||
        !Number.isFinite(partial.warnTempC) ||
        partial.warnTempC < THERMAL_WARN_MIN_C ||
        partial.warnTempC > THERMAL_WARN_MAX_C
      ) {
        throw new Error(
          `warnTempC must be a finite number between ${THERMAL_WARN_MIN_C} and ${THERMAL_WARN_MAX_C} °C.`
        );
      }
      nextWarn = round1(partial.warnTempC);
    }

    if (partial.criticalTempC !== undefined) {
      if (
        typeof partial.criticalTempC !== 'number' ||
        !Number.isFinite(partial.criticalTempC) ||
        partial.criticalTempC < THERMAL_CRITICAL_MIN_C ||
        partial.criticalTempC > THERMAL_CRITICAL_MAX_C
      ) {
        throw new Error(
          `criticalTempC must be a finite number between ${THERMAL_CRITICAL_MIN_C} and ${THERMAL_CRITICAL_MAX_C} °C.`
        );
      }
      nextCritical = round1(partial.criticalTempC);
    }

    if (nextCritical <= nextWarn) {
      throw new Error(
        `criticalTempC (${nextCritical}°C) must be strictly greater than warnTempC (${nextWarn}°C).`
      );
    }

    this.thermalGuardConfig = {
      enabled: nextEnabled,
      warnTempC: nextWarn,
      criticalTempC: nextCritical,
      autoEcoModeOnThermalWarn: nextAutoEco,
    };

    if (!nextEnabled) {
      this.thermalConsecutiveWarnSamples = 0;
      this.thermalEcoModeAutoEngaged = false;
      this.lastThermalAlertLevel = null;
      this.thermalGuardStatus = evaluateThermalReadings([], this.thermalGuardConfig, 0, {
        requiresElevation: false,
        probeError: null,
        ecoModeAutoEngaged: false,
      }).status;
    } else if (this.thermalGuardStatus.status === 'disabled') {
      this.thermalGuardStatus = {
        ...this.thermalGuardStatus,
        config: { ...this.thermalGuardConfig },
        status: 'unverified',
        summary: 'Thermal & CPU Throttling Guard enabled — awaiting first sensor probe.',
      };
    } else {
      this.thermalGuardStatus = {
        ...this.thermalGuardStatus,
        config: { ...this.thermalGuardConfig },
      };
    }

    this.log(
      'watchdog',
      'Updated Thermal & CPU Throttling Guard settings',
      `Enabled: ${nextEnabled ? 'ON' : 'OFF'} · Warn threshold: ${nextWarn}°C · Critical threshold: ${nextCritical}°C · Auto-Eco Mode on thermal warn: ${nextAutoEco ? 'ON' : 'OFF'}.`,
      'info'
    );
    this.onChanged();
    return this.getThermalGuardStatus();
  }

  public async checkThermalGuard(): Promise<ThermalGuardStatus> {
    if (!this.thermalGuardConfig.enabled) {
      this.thermalConsecutiveWarnSamples = 0;
      this.thermalEcoModeAutoEngaged = false;
      this.lastThermalAlertLevel = null;
      this.thermalGuardStatus = evaluateThermalReadings([], this.thermalGuardConfig, 0, {
        requiresElevation: false,
        probeError: null,
        ecoModeAutoEngaged: false,
      }).status;
      this.onChanged();
      return this.getThermalGuardStatus();
    }

    if (this.thermalProbeInFlight) {
      return this.thermalProbeInFlight;
    }

    const task = this.executeThermalGuardProbe().finally(() => {
      if (this.thermalProbeInFlight === task) {
        this.thermalProbeInFlight = null;
      }
    });
    this.thermalProbeInFlight = task;
    return task;
  }

  private async executeThermalGuardProbe(): Promise<ThermalGuardStatus> {
    const nowIso = new Date().toISOString();

    if (!this.thermalGuardConfig.enabled) {
      this.thermalConsecutiveWarnSamples = 0;
      this.thermalEcoModeAutoEngaged = false;
      this.lastThermalAlertLevel = null;
      this.thermalGuardStatus = evaluateThermalReadings([], this.thermalGuardConfig, 0, {
        requiresElevation: false,
        probeError: null,
        ecoModeAutoEngaged: false,
      }).status;
      this.onChanged();
      return this.getThermalGuardStatus();
    }

    if (process.platform !== 'win32') {
      const evalRes = evaluateThermalReadings([], this.thermalGuardConfig, 0, {
        requiresElevation: false,
        probeError: null,
        ecoModeAutoEngaged: this.thermalEcoModeAutoEngaged,
        nowIso,
      });
      this.thermalConsecutiveWarnSamples = 0;
      this.thermalGuardStatus = {
        ...evalRes.status,
        summary: 'Thermal & CPU Throttling Guard probe is Windows-only (non-Windows host detected).',
      };
      this.onChanged();
      return this.getThermalGuardStatus();
    }

    let psExe: string;
    try {
      psExe = resolveSystem32Binary(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
    } catch (err) {
      const probeError =
        err instanceof Error ? err.message : 'Unable to resolve System32 PowerShell binary.';
      const evalRes = evaluateThermalReadings([], this.thermalGuardConfig, 0, {
        requiresElevation: false,
        probeError,
        ecoModeAutoEngaged: this.thermalEcoModeAutoEngaged,
        nowIso,
      });
      this.thermalConsecutiveWarnSamples = 0;
      this.thermalGuardStatus = evalRes.status;
      this.onChanged();
      return this.getThermalGuardStatus();
    }

    const script = buildWindowsThermalProbeScript();
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const res = await execFileAsync(
      psExe,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      THERMAL_PROBE_TIMEOUT_MS
    );

    // Guard against operator disabling Thermal Guard while the PowerShell probe was in flight
    if (!this.thermalGuardConfig.enabled) {
      return this.getThermalGuardStatus();
    }

    let parsed: {
      readings: ThermalSensorReading[];
      requiresElevation: boolean;
      probeError: string | null;
    };

    if (!res.ok && !res.stdout.trim()) {
      const combinedErr = `${res.stderr}\n${res.errorMessage || ''}`.trim();
      const requiresElevation = THERMAL_ACCESS_DENIED_REGEX.test(combinedErr);
      const cleanStderr = res.stderr.trim();
      const cleanMsg =
        !cleanStderr && /-EncodedCommand/i.test(res.errorMessage || '')
          ? `Windows thermal sensor probe timed out (${THERMAL_PROBE_TIMEOUT_MS / 1000}s limit).`
          : cleanStderr || res.errorMessage || 'Windows thermal sensor probe failed.';
      parsed = {
        readings: [],
        requiresElevation,
        probeError: requiresElevation
          ? 'Administrator privileges required to read Windows WMI/ACPI/NVMe thermal sensors.'
          : cleanMsg.slice(0, 240),
      };
    } else {
      parsed = parseWindowsThermalProbeJson(res.stdout);
      if (!res.ok && parsed.readings.length === 0 && parsed.probeError) {
        const combinedErr = `${res.stderr}\n${res.errorMessage || ''}`.trim();
        if (THERMAL_ACCESS_DENIED_REGEX.test(combinedErr)) {
          parsed = {
            readings: [],
            requiresElevation: true,
            probeError:
              'Administrator privileges required to read Windows WMI/ACPI/NVMe thermal sensors.',
          };
        }
      }
    }

    const evalRes = evaluateThermalReadings(
      parsed.readings,
      this.thermalGuardConfig,
      this.thermalConsecutiveWarnSamples,
      {
        requiresElevation: parsed.requiresElevation,
        probeError: parsed.probeError,
        ecoModeAutoEngaged: this.thermalEcoModeAutoEngaged,
        nowIso,
      }
    );

    this.thermalConsecutiveWarnSamples = evalRes.status.consecutiveWarnSamples;
    const prevThermalLevel = this.thermalGuardStatus.status;
    let finalStatus = evalRes.status;
    let ecoModeEngagedNow = false;

    if (evalRes.shouldEngageEcoMode && !this.state.config.ecoModeEnabled) {
      this.state.config = {
        ...this.state.config,
        ecoModeEnabled: true,
      };
      this.thermalEcoModeAutoEngaged = true;
      ecoModeEngagedNow = true;
      finalStatus = {
        ...finalStatus,
        ecoModeAutoEngaged: true,
        summary: `${finalStatus.summary} 3D HUD Eco Mode automatically engaged to reduce CPU/GPU heat.`,
      };
    }

    this.thermalGuardStatus = finalStatus;

    if (
      ecoModeEngagedNow ||
      prevThermalLevel === 'warn' ||
      prevThermalLevel === 'critical' ||
      finalStatus.status === 'warn' ||
      finalStatus.status === 'critical'
    ) {
      this.sampleAndEvaluate(false, false);
    }

    if (ecoModeEngagedNow) {
      this.log(
        'watchdog',
        'Thermal Guard Auto-Engaged 3D Eco Mode',
        `Host temperature reached ${finalStatus.maxTempC}°C (warn threshold ${this.thermalGuardConfig.warnTempC}°C). Automatically engaged 3D Eco Mode to reduce thermal load.`,
        finalStatus.status === 'critical' ? 'critical' : 'warning'
      );
    }

    if (
      evalRes.shouldAlert &&
      (finalStatus.status === 'warn' || finalStatus.status === 'critical')
    ) {
      if (this.lastThermalAlertLevel !== finalStatus.status) {
        this.lastThermalAlertLevel = finalStatus.status;
        this.log(
          'watchdog',
          finalStatus.status === 'critical'
            ? `CRITICAL Host Thermal Alert (${finalStatus.maxTempC}°C >= ${this.thermalGuardConfig.criticalTempC}°C)`
            : `Host Thermal Warning (${finalStatus.maxTempC}°C >= ${this.thermalGuardConfig.warnTempC}°C)`,
          finalStatus.summary,
          finalStatus.status === 'critical' ? 'critical' : 'warning'
        );
        if (this.thermalAlertCallback) {
          try {
            this.thermalAlertCallback(this.getThermalGuardStatus());
          } catch {
            // Non-fatal callback guard
          }
        }
      }
    } else if (finalStatus.status === 'healthy' && this.lastThermalAlertLevel !== null) {
      this.lastThermalAlertLevel = null;
      this.log(
        'watchdog',
        `Host Thermal Guard Recovered (${finalStatus.maxTempC}°C)`,
        finalStatus.summary,
        'success'
      );
    }

    this.onChanged();
    return this.getThermalGuardStatus();
  }

  // -------------------------------------------------------------------------
  // Tier 2 #11: SSD / NVMe SMART Health, Chain Growth Forecast & Log Scanner
  // -------------------------------------------------------------------------

  public setUserDataDir(dir: string | null): void {
    const trimmed = typeof dir === 'string' ? dir.trim() : '';
    if (!trimmed) {
      this.userDataDir = null;
      return;
    }

    const resolvedDir = path.resolve(trimmed);
    const appRoot = path.resolve(process.cwd());
    const appRootIsDriveRoot = path.parse(appRoot).root === appRoot;
    if (!appRootIsDriveRoot && isPathInside(resolvedDir, appRoot)) {
      this.userDataDir = null;
      this.log(
        'watchdog',
        'Refused Chain Growth History Persistence Inside App Directory',
        'Ignored userDataDir inside the application/repository folder to preserve strict storage isolation.',
        'warning'
      );
      return;
    }

    const historyPath = path.resolve(resolvedDir, CHAIN_GROWTH_HISTORY_FILENAME);
    if (!isPathInside(historyPath, resolvedDir)) {
      this.userDataDir = null;
      return;
    }

    this.userDataDir = resolvedDir;
    this.chainGrowthSamples = this.loadPersistedChainGrowthHistory();

    const freeGb = this.cachedDisk.probeFailed ? Number.NaN : this.cachedDisk.freeGb;
    const forecast = computeChainGrowthForecast(this.chainGrowthSamples, freeGb);
    this.ssdSmartForecastStatus = {
      ...this.ssdSmartForecastStatus,
      growthSamples: this.chainGrowthSamples.map((s) => ({ ...s })),
      dailyGrowthGbPerDay: forecast.dailyGrowthGbPerDay,
      daysUntil15GbWarning: forecast.daysUntil15GbWarning,
      daysUntil5GbBrake: forecast.daysUntil5GbBrake,
    };
  }

  private resolveChainGrowthHistoryPath(): string | null {
    if (!this.userDataDir) return null;
    const historyPath = path.resolve(this.userDataDir, CHAIN_GROWTH_HISTORY_FILENAME);
    if (!isPathInside(historyPath, this.userDataDir)) return null;
    const appRoot = path.resolve(process.cwd());
    const appRootIsDriveRoot = path.parse(appRoot).root === appRoot;
    if (!appRootIsDriveRoot && isPathInside(historyPath, appRoot)) return null;
    return historyPath;
  }

  private loadPersistedChainGrowthHistory(): ChainGrowthSample[] {
    const historyPath = this.resolveChainGrowthHistoryPath();
    if (!historyPath) return [];
    try {
      if (!fs.existsSync(historyPath)) return [];
      const raw = fs.readFileSync(historyPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return normalizeChainGrowthSamples(parsed, CHAIN_GROWTH_MAX_DAYS);
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as { samples?: unknown };
        return normalizeChainGrowthSamples(rec.samples, CHAIN_GROWTH_MAX_DAYS);
      }
      return [];
    } catch {
      return [];
    }
  }

  private savePersistedChainGrowthHistory(nowIso: string): void {
    const historyPath = this.resolveChainGrowthHistoryPath();
    if (!historyPath) return;
    writeJsonAtomically(
      historyPath,
      {
        schemaVersion: 1,
        updatedAt: nowIso,
        samples: this.chainGrowthSamples,
      },
      CHAIN_GROWTH_HISTORY_FILENAME
    );
  }

  public getSsdSmartForecastStatus(): SsdSmartForecastStatus {
    return {
      ...this.ssdSmartForecastStatus,
      config: { ...this.ssdSmartForecastStatus.config },
      drives: this.ssdSmartForecastStatus.drives.map((d) => ({ ...d })),
      growthSamples: this.ssdSmartForecastStatus.growthSamples.map((s) => ({ ...s })),
      bloatedLogs: this.ssdSmartForecastStatus.bloatedLogs.map((b) => ({ ...b })),
    };
  }

  public setSsdSmartAlertCallback(cb: SsdSmartAlertCallback | null): void {
    this.ssdSmartAlertCallback = cb;
  }

  public exportSsdSmartGuardConfig(): SsdSmartGuardConfig {
    return { ...this.ssdSmartGuardConfig };
  }

  public hydrateSsdSmartGuardConfig(partial: Partial<SsdSmartGuardConfig>): void {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) return;
    let nextEnabled = this.ssdSmartGuardConfig.enabled;
    let nextWearWarn = this.ssdSmartGuardConfig.wearWarnPct;
    let nextForecastDays = this.ssdSmartGuardConfig.forecastWarnDays;
    let nextLogBloatMb = this.ssdSmartGuardConfig.logBloatThresholdMb;

    if (typeof partial.enabled === 'boolean') {
      nextEnabled = partial.enabled;
    }
    if (typeof partial.wearWarnPct === 'number' && Number.isFinite(partial.wearWarnPct)) {
      nextWearWarn = Math.max(
        SSD_SMART_WEAR_WARN_MIN_PCT,
        Math.min(SSD_SMART_WEAR_WARN_MAX_PCT, round1(partial.wearWarnPct))
      );
    }
    if (typeof partial.forecastWarnDays === 'number' && Number.isFinite(partial.forecastWarnDays)) {
      nextForecastDays = Math.max(
        SSD_SMART_FORECAST_WARN_MIN_DAYS,
        Math.min(SSD_SMART_FORECAST_WARN_MAX_DAYS, Math.round(partial.forecastWarnDays))
      );
    }
    if (
      typeof partial.logBloatThresholdMb === 'number' &&
      Number.isFinite(partial.logBloatThresholdMb)
    ) {
      nextLogBloatMb = Math.max(
        SSD_SMART_LOG_BLOAT_MIN_MB,
        Math.min(SSD_SMART_LOG_BLOAT_MAX_MB, round1(partial.logBloatThresholdMb))
      );
    }

    const prevEnabled = this.ssdSmartGuardConfig.enabled;
    this.ssdSmartGuardConfig = {
      enabled: nextEnabled,
      wearWarnPct: nextWearWarn,
      forecastWarnDays: nextForecastDays,
      logBloatThresholdMb: nextLogBloatMb,
    };

    if (!nextEnabled) {
      this.lastSsdSmartAlertLevel = null;
      this.ssdSmartForecastStatus = evaluateSsdSmartStatus({
        config: this.ssdSmartGuardConfig,
        drives: [],
        growthSamples: this.chainGrowthSamples,
        lastCheckedAt: this.ssdSmartForecastStatus.lastCheckedAt,
      });
    } else if (prevEnabled && this.ssdSmartForecastStatus.lastCheckedAt !== null) {
      this.ssdSmartForecastStatus = evaluateSsdSmartStatus({
        config: this.ssdSmartGuardConfig,
        drives: this.ssdSmartForecastStatus.drives,
        supported: this.ssdSmartForecastStatus.supported,
        requiresElevation: this.ssdSmartForecastStatus.requiresElevation,
        probeError: this.ssdSmartForecastStatus.probeError,
        growthSamples: this.chainGrowthSamples,
        dailyGrowthGbPerDay: this.ssdSmartForecastStatus.dailyGrowthGbPerDay,
        daysUntil15GbWarning: this.ssdSmartForecastStatus.daysUntil15GbWarning,
        daysUntil5GbBrake: this.ssdSmartForecastStatus.daysUntil5GbBrake,
        bloatedLogs: this.ssdSmartForecastStatus.bloatedLogs.filter(
          (b) => b.sizeMb > this.ssdSmartGuardConfig.logBloatThresholdMb
        ),
        lastCheckedAt: this.ssdSmartForecastStatus.lastCheckedAt,
      });
    } else {
      this.ssdSmartForecastStatus = {
        ...this.ssdSmartForecastStatus,
        config: { ...this.ssdSmartGuardConfig },
        status: 'unverified',
        lastCheckedAt: null,
        summary: 'SSD / NVMe SMART health & chain-data growth forecast awaiting first probe.',
      };
    }
  }

  public updateSsdSmartGuardConfig(
    partial: Partial<SsdSmartGuardConfig>
  ): SsdSmartForecastStatus {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      throw new Error('SSD SMART guard config payload must be an object.');
    }

    let nextEnabled = this.ssdSmartGuardConfig.enabled;
    let nextWearWarn = this.ssdSmartGuardConfig.wearWarnPct;
    let nextForecastDays = this.ssdSmartGuardConfig.forecastWarnDays;
    let nextLogBloatMb = this.ssdSmartGuardConfig.logBloatThresholdMb;

    if (partial.enabled !== undefined) {
      if (typeof partial.enabled !== 'boolean') {
        throw new Error('enabled must be a boolean.');
      }
      nextEnabled = partial.enabled;
    }

    if (partial.wearWarnPct !== undefined) {
      if (
        typeof partial.wearWarnPct !== 'number' ||
        !Number.isFinite(partial.wearWarnPct) ||
        partial.wearWarnPct < SSD_SMART_WEAR_WARN_MIN_PCT ||
        partial.wearWarnPct > SSD_SMART_WEAR_WARN_MAX_PCT
      ) {
        throw new Error(
          `wearWarnPct must be a finite number between ${SSD_SMART_WEAR_WARN_MIN_PCT} and ${SSD_SMART_WEAR_WARN_MAX_PCT}%.`
        );
      }
      nextWearWarn = round1(partial.wearWarnPct);
    }

    if (partial.forecastWarnDays !== undefined) {
      if (
        typeof partial.forecastWarnDays !== 'number' ||
        !Number.isInteger(partial.forecastWarnDays) ||
        partial.forecastWarnDays < SSD_SMART_FORECAST_WARN_MIN_DAYS ||
        partial.forecastWarnDays > SSD_SMART_FORECAST_WARN_MAX_DAYS
      ) {
        throw new Error(
          `forecastWarnDays must be an integer between ${SSD_SMART_FORECAST_WARN_MIN_DAYS} and ${SSD_SMART_FORECAST_WARN_MAX_DAYS} days.`
        );
      }
      nextForecastDays = partial.forecastWarnDays;
    }

    if (partial.logBloatThresholdMb !== undefined) {
      if (
        typeof partial.logBloatThresholdMb !== 'number' ||
        !Number.isFinite(partial.logBloatThresholdMb) ||
        partial.logBloatThresholdMb < SSD_SMART_LOG_BLOAT_MIN_MB ||
        partial.logBloatThresholdMb > SSD_SMART_LOG_BLOAT_MAX_MB
      ) {
        throw new Error(
          `logBloatThresholdMb must be a finite number between ${SSD_SMART_LOG_BLOAT_MIN_MB} and ${SSD_SMART_LOG_BLOAT_MAX_MB} MB.`
        );
      }
      nextLogBloatMb = round1(partial.logBloatThresholdMb);
    }

    const prevEnabled = this.ssdSmartGuardConfig.enabled;
    this.ssdSmartGuardConfig = {
      enabled: nextEnabled,
      wearWarnPct: nextWearWarn,
      forecastWarnDays: nextForecastDays,
      logBloatThresholdMb: nextLogBloatMb,
    };

    const prevStatus = this.ssdSmartForecastStatus.status;
    if (!nextEnabled) {
      this.lastSsdSmartAlertLevel = null;
      this.ssdSmartForecastStatus = evaluateSsdSmartStatus({
        config: this.ssdSmartGuardConfig,
        drives: [],
        growthSamples: this.chainGrowthSamples,
        lastCheckedAt: this.ssdSmartForecastStatus.lastCheckedAt,
      });
    } else if (prevEnabled && this.ssdSmartForecastStatus.lastCheckedAt !== null) {
      this.ssdSmartForecastStatus = evaluateSsdSmartStatus({
        config: this.ssdSmartGuardConfig,
        drives: this.ssdSmartForecastStatus.drives,
        supported: this.ssdSmartForecastStatus.supported,
        requiresElevation: this.ssdSmartForecastStatus.requiresElevation,
        probeError: this.ssdSmartForecastStatus.probeError,
        growthSamples: this.chainGrowthSamples,
        dailyGrowthGbPerDay: this.ssdSmartForecastStatus.dailyGrowthGbPerDay,
        daysUntil15GbWarning: this.ssdSmartForecastStatus.daysUntil15GbWarning,
        daysUntil5GbBrake: this.ssdSmartForecastStatus.daysUntil5GbBrake,
        bloatedLogs: this.ssdSmartForecastStatus.bloatedLogs.filter(
          (b) => b.sizeMb > this.ssdSmartGuardConfig.logBloatThresholdMb
        ),
        lastCheckedAt: this.ssdSmartForecastStatus.lastCheckedAt,
      });
    } else {
      this.ssdSmartForecastStatus = {
        ...this.ssdSmartForecastStatus,
        config: { ...this.ssdSmartGuardConfig },
        status: 'unverified',
        lastCheckedAt: null,
        summary: 'SSD / NVMe SMART health & chain-data growth forecast awaiting first probe.',
      };
    }

    if (
      this.ssdSmartForecastStatus.status !== 'warn' &&
      this.ssdSmartForecastStatus.status !== 'critical'
    ) {
      this.lastSsdSmartAlertLevel = null;
    }

    if (
      prevStatus === 'warn' ||
      prevStatus === 'critical' ||
      this.ssdSmartForecastStatus.status === 'warn' ||
      this.ssdSmartForecastStatus.status === 'critical'
    ) {
      this.sampleAndEvaluate(false, false);
    }

    this.log(
      'watchdog',
      'Updated SSD / NVMe SMART Health & Growth Forecast settings',
      `Enabled: ${nextEnabled ? 'ON' : 'OFF'} · Wear warn: ${nextWearWarn}% · Forecast warn: ${nextForecastDays} days · Log bloat threshold: ${nextLogBloatMb} MB.`,
      'info'
    );
    this.onChanged();
    return this.getSsdSmartForecastStatus();
  }

  public async checkSsdSmartForecast(
    options?: CheckSsdSmartForecastOptions
  ): Promise<SsdSmartForecastStatus> {
    if (!this.ssdSmartGuardConfig.enabled) {
      this.lastSsdSmartAlertLevel = null;
      this.ssdSmartForecastStatus = evaluateSsdSmartStatus({
        config: this.ssdSmartGuardConfig,
        drives: [],
        growthSamples: this.chainGrowthSamples,
        lastCheckedAt: this.ssdSmartForecastStatus.lastCheckedAt,
      });
      this.onChanged();
      return this.getSsdSmartForecastStatus();
    }

    if (!options && this.ssdSmartProbeInFlight) {
      return this.ssdSmartProbeInFlight;
    }

    const task = this.executeSsdSmartForecastProbe(options).finally(() => {
      if (this.ssdSmartProbeInFlight === task) {
        this.ssdSmartProbeInFlight = null;
      }
    });
    if (!options) {
      this.ssdSmartProbeInFlight = task;
    }
    return task;
  }

  private async executeSsdSmartForecastProbe(
    options?: CheckSsdSmartForecastOptions
  ): Promise<SsdSmartForecastStatus> {
    const parsedOptMs = options?.nowIso ? Date.parse(options.nowIso) : Number.NaN;
    const nowIso = Number.isFinite(parsedOptMs)
      ? new Date(parsedOptMs).toISOString()
      : new Date().toISOString();

    if (!this.ssdSmartGuardConfig.enabled) {
      this.lastSsdSmartAlertLevel = null;
      this.ssdSmartForecastStatus = evaluateSsdSmartStatus({
        config: this.ssdSmartGuardConfig,
        drives: [],
        growthSamples: this.chainGrowthSamples,
        lastCheckedAt: this.ssdSmartForecastStatus.lastCheckedAt,
      });
      this.onChanged();
      return this.getSsdSmartForecastStatus();
    }

    const customChainDir =
      typeof options?.chainDataDir === 'string' && options.chainDataDir.trim().length > 0
        ? path.resolve(options.chainDataDir.trim())
        : null;
    const effectiveChainDir =
      customChainDir || this.customDataDirProbePath || resolveDefaultChainDataDir();

    const diskSample = sampleLiveDiskGb(effectiveChainDir);
    const chainBytes = await measureDirectorySizeBytes(effectiveChainDir);
    const chainDirGbExact = chainBytes === null ? null : round4(chainBytes / 1024 ** 3);

    if (!customChainDir && chainBytes !== null) {
      const measuredGb2 = round2(chainBytes / 1024 ** 3);
      this.cachedMeasuredChainDirGb = measuredGb2;
      this.cachedMeasuredChainDirPath = effectiveChainDir;
      this.cachedMeasuredChainDirAtMs = Date.now();
      this.state.metrics.measuredChainDirGb = measuredGb2;
    }

    if (chainDirGbExact !== null && !diskSample.probeFailed) {
      const todayIso = nowIso.slice(0, 10);
      this.chainGrowthSamples = normalizeChainGrowthSamples(
        [
          ...this.chainGrowthSamples,
          {
            dateIso: todayIso,
            chainDirGb: chainDirGbExact,
            freeDiskGb: diskSample.freeGb,
          },
        ],
        CHAIN_GROWTH_MAX_DAYS
      );
      this.savePersistedChainGrowthHistory(nowIso);
    }

    const forecast = computeChainGrowthForecast(
      this.chainGrowthSamples,
      diskSample.probeFailed ? Number.NaN : diskSample.freeGb
    );

    const logDirs: Array<{ dirPath: string; locationLabel: string }> = [
      { dirPath: effectiveChainDir, locationLabel: 'Chain Data' },
    ];
    if (this.userDataDir) {
      logDirs.push(
        { dirPath: path.join(this.userDataDir, 'logs'), locationLabel: 'PoolOps Logs' },
        { dirPath: this.userDataDir, locationLabel: 'PoolOps User Data' }
      );
    }
    if (Array.isArray(options?.extraLogDirs)) {
      for (const extra of options.extraLogDirs) {
        if (extra && typeof extra.dirPath === 'string' && extra.dirPath.trim()) {
          logDirs.push({
            dirPath: extra.dirPath.trim(),
            locationLabel: extra.locationLabel || 'Additional Logs',
          });
        }
      }
    }
    const bloatedLogs = await scanBloatedLogFiles(
      logDirs,
      this.ssdSmartGuardConfig.logBloatThresholdMb
    );

    let parsedSmart: {
      drives: SsdSmartDriveHealth[];
      requiresElevation: boolean;
      probeError: string | null;
    } = {
      drives: [],
      requiresElevation: false,
      probeError: null,
    };

    if (process.platform === 'win32') {
      let psExe: string | null = null;
      try {
        psExe = resolveSystem32Binary(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
      } catch (err) {
        parsedSmart = {
          drives: [],
          requiresElevation: false,
          probeError:
            err instanceof Error
              ? err.message
              : 'Unable to resolve System32 PowerShell binary.',
        };
      }

      if (psExe) {
        const script = buildWindowsSsdSmartProbeScript();
        const encoded = Buffer.from(script, 'utf16le').toString('base64');
        const res = await execFileAsync(
          psExe,
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          SSD_SMART_PROBE_TIMEOUT_MS
        );

        // Guard against operator disabling SSD SMART Guard while probe was in flight
        if (!this.ssdSmartGuardConfig.enabled) {
          return this.getSsdSmartForecastStatus();
        }

        if (!res.ok && !res.stdout.trim()) {
          const combinedErr = `${res.stderr}\n${res.errorMessage || ''}`.trim();
          const requiresElevation = THERMAL_ACCESS_DENIED_REGEX.test(combinedErr);
          const cleanStderr = res.stderr.trim();
          const cleanMsg =
            !cleanStderr && /-EncodedCommand/i.test(res.errorMessage || '')
              ? `Windows SSD SMART probe timed out (${SSD_SMART_PROBE_TIMEOUT_MS / 1000}s limit).`
              : cleanStderr || res.errorMessage || 'Windows SSD SMART probe failed.';
          parsedSmart = {
            drives: [],
            requiresElevation,
            probeError: requiresElevation
              ? 'Administrator privileges required to read Windows SSD/NVMe SMART reliability counters.'
              : cleanMsg.slice(0, 240),
          };
        } else {
          parsedSmart = parseWindowsSmartProbeJson(res.stdout);
          if (!res.ok && parsedSmart.drives.length === 0 && parsedSmart.probeError) {
            const combinedErr = `${res.stderr}\n${res.errorMessage || ''}`.trim();
            if (THERMAL_ACCESS_DENIED_REGEX.test(combinedErr)) {
              parsedSmart = {
                drives: [],
                requiresElevation: true,
                probeError:
                  'Administrator privileges required to read Windows SSD/NVMe SMART reliability counters.',
              };
            }
          }
        }
      }
    }

    if (!this.ssdSmartGuardConfig.enabled) {
      return this.getSsdSmartForecastStatus();
    }

    const prevStatusLevel = this.ssdSmartForecastStatus.status;
    const finalStatus = evaluateSsdSmartStatus({
      config: this.ssdSmartGuardConfig,
      drives: parsedSmart.drives,
      requiresElevation: parsedSmart.requiresElevation,
      probeError: parsedSmart.probeError,
      growthSamples: this.chainGrowthSamples,
      dailyGrowthGbPerDay: forecast.dailyGrowthGbPerDay,
      daysUntil15GbWarning: forecast.daysUntil15GbWarning,
      daysUntil5GbBrake: forecast.daysUntil5GbBrake,
      bloatedLogs,
      lastCheckedAt: nowIso,
    });

    this.ssdSmartForecastStatus = finalStatus;

    if (
      prevStatusLevel === 'warn' ||
      prevStatusLevel === 'critical' ||
      finalStatus.status === 'warn' ||
      finalStatus.status === 'critical'
    ) {
      this.sampleAndEvaluate(false, false);
    }

    if (finalStatus.status === 'warn' || finalStatus.status === 'critical') {
      if (this.lastSsdSmartAlertLevel !== finalStatus.status) {
        this.lastSsdSmartAlertLevel = finalStatus.status;
        this.log(
          'watchdog',
          finalStatus.status === 'critical'
            ? 'CRITICAL SSD / NVMe SMART or Storage Exhaustion Alert'
            : 'SSD / NVMe SMART Health or Storage Growth Warning',
          finalStatus.summary,
          finalStatus.status === 'critical' ? 'critical' : 'warning'
        );
        if (this.ssdSmartAlertCallback) {
          try {
            this.ssdSmartAlertCallback(this.getSsdSmartForecastStatus());
          } catch {
            // Non-fatal callback guard
          }
        }
      }
    } else if (this.lastSsdSmartAlertLevel !== null) {
      this.lastSsdSmartAlertLevel = null;
      this.log(
        'watchdog',
        finalStatus.status === 'healthy'
          ? 'SSD / NVMe SMART Health & Storage Forecast Recovered'
          : 'SSD / NVMe Storage Warning Cleared',
        finalStatus.summary,
        finalStatus.status === 'healthy' ? 'success' : 'info'
      );
    }

    this.onChanged();
    return this.getSsdSmartForecastStatus();
  }
}
