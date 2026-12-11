import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Cpu,
  Gauge,
  HardDrive,
  Leaf,
  Lock,
  MemoryStick,
  RefreshCw,
  ShieldAlert,
  Sliders,
  Thermometer,
} from 'lucide-react';
import {
  checkSsdSmartNow,
  checkThermalGuardNow,
  updateSsdSmartConfig,
  updateThermalGuardConfig,
} from '../lib/api';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type OrchestratorState,
  type PcResourceGuardState,
  type ResourceGuardBottleneck,
  type ResourceGuardEnforcementMode,
  type ResourceGuardScalingTier,
  type ResourceHealthLevel,
  type SsdSmartForecastStatus,
  type SsdSmartGuardConfig,
  type ThermalGuardStatus,
} from '../shared/types';

function getPriorityEnforcementBadge(mode?: ResourceGuardEnforcementMode): {
  label: string;
  badgeClass: string;
  shortLabel: string;
} {
  if (mode === 'enforced') {
    return {
      label: 'Enforced',
      shortLabel: 'Enforced',
      badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (mode === 'ps_script_only') {
    return {
      label: 'Watchdog Script Only',
      shortLabel: 'Watchdog Script Only',
      badgeClass: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
    };
  }
  return {
    label: 'Report-Only',
    shortLabel: 'Report-Only',
    badgeClass: 'border-slate-600/70 bg-slate-800/80 text-slate-300',
  };
}

interface PcResourceGuardCardProps {
  guard: PcResourceGuardState;
  isMainnet?: boolean;
  onUpdateConfig: (partial: Partial<PcResourceGuardState['config']>) => Promise<void>;
  thermalGuard?: ThermalGuardStatus | null;
  ssdSmartForecast?: SsdSmartForecastStatus | null;
  onStateChange?: (next: OrchestratorState) => void;
}

const DEFAULT_SSD_SMART_FORECAST: SsdSmartForecastStatus = {
  config: {
    enabled: true,
    wearWarnPct: 85,
    forecastWarnDays: 30,
    logBloatThresholdMb: 250,
  },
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
  summary:
    'Click Check SMART & Growth Now to inspect physical SSD/NVMe wear counters, daily chain-data growth rate, and oversized log files.',
};

function getSsdSmartStatusMeta(smart: SsdSmartForecastStatus): {
  label: string;
  badgeClass: string;
  accentTextClass: string;
} {
  if (!smart.config.enabled) {
    return {
      label: 'Disabled',
      badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
      accentTextClass: 'text-slate-300',
    };
  }
  if (smart.status === 'critical') {
    return {
      label: 'SMART / Disk Critical',
      badgeClass: 'border-rose-500/50 bg-rose-500/15 text-rose-300',
      accentTextClass: 'text-rose-400',
    };
  }
  if (smart.status === 'warn') {
    return {
      label: 'SMART / Growth Warning',
      badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
      accentTextClass: 'text-amber-300',
    };
  }
  if (smart.status === 'unverified' || Boolean(smart.probeError) || smart.requiresElevation) {
    return {
      label: 'Requires Elevation / Unverified',
      badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
      accentTextClass: 'text-amber-300',
    };
  }
  if (smart.status === 'unsupported' || !smart.supported || smart.drives.length === 0) {
    return {
      label: 'Unsupported / No SMART',
      badgeClass: 'border-slate-600/70 bg-slate-800/80 text-slate-300',
      accentTextClass: 'text-slate-300',
    };
  }
  return {
    label: 'Healthy',
    badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    accentTextClass: 'text-emerald-400',
  };
}

function formatForecastDays(days: number | null | undefined, thresholdLabel: string): string {
  if (typeof days !== 'number' || !Number.isFinite(days)) return 'Collecting data';
  if (days <= 0) return `Reached (${thresholdLabel})`;
  return `~${days.toLocaleString()} ${days === 1 ? 'day' : 'days'}`;
}

const DEFAULT_THERMAL_GUARD: ThermalGuardStatus = {
  config: {
    enabled: false,
    warnTempC: 80,
    criticalTempC: 90,
    autoEcoModeOnThermalWarn: true,
  },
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
    'Thermal Guard is disabled by default (opt-in). Enable to monitor CPU/NVMe temperatures on mini-PCs and laptops.',
};

function getThermalStatusMeta(thermal: ThermalGuardStatus): {
  label: string;
  badgeClass: string;
  tempTextClass: string;
} {
  if (thermal.status === 'critical') {
    return {
      label: 'Thermal Critical',
      badgeClass: 'border-rose-500/50 bg-rose-500/15 text-rose-300',
      tempTextClass: 'text-rose-400',
    };
  }
  if (thermal.status === 'warn') {
    return {
      label: 'Thermal Warning',
      badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
      tempTextClass: 'text-amber-300',
    };
  }
  if (thermal.status === 'disabled') {
    return {
      label: 'Disabled (Opt-In)',
      badgeClass: 'border-slate-700 bg-slate-800 text-slate-300',
      tempTextClass: 'text-slate-300',
    };
  }
  if (thermal.status === 'unsupported') {
    return {
      label: 'No Readable Sensors',
      badgeClass: 'border-slate-600/70 bg-slate-800/80 text-slate-300',
      tempTextClass: 'text-slate-300',
    };
  }
  if (thermal.status === 'unverified' || Boolean(thermal.probeError)) {
    return {
      label: 'Requires Elevation / Unverified',
      badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
      tempTextClass: 'text-amber-300',
    };
  }
  return {
    label: 'Healthy',
    badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    tempTextClass: 'text-emerald-400',
  };
}

function formatTempC(tempC: number | null | undefined): string {
  return typeof tempC === 'number' && Number.isFinite(tempC) ? `${tempC.toFixed(1)} °C` : 'N/A';
}

function getBarTone(level: ResourceHealthLevel): {
  bar: string;
  text: string;
  badge: string;
  label: string;
} {
  if (level === 'red') {
    return {
      bar: 'bg-rose-500',
      text: 'text-rose-400',
      badge: 'border-rose-500/45 bg-rose-500/15 text-rose-300',
      label: 'CRITICAL',
    };
  }
  if (level === 'amber') {
    return {
      bar: 'bg-amber-400',
      text: 'text-amber-300',
      badge: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
      label: 'WARNING',
    };
  }
  return {
    bar: 'bg-emerald-500',
    text: 'text-emerald-400',
    badge: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300',
    label: 'HEALTHY',
  };
}

const TIER_META: Record<
  ResourceGuardScalingTier,
  {
    title: string;
    subtitle: string;
    detail: string;
    activeClass: string;
    badgeClass: string;
  }
> = {
  conservative: {
    title: 'Conservative',
    subtitle: 'Daily-Driver PC (Default)',
    detail: '25% Win buffer · 0.75 GB/pool · 3/thread · max 50',
    activeClass: 'border-emerald-500/70 bg-emerald-500/15 text-emerald-100',
    badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
  },
  balanced: {
    title: 'Balanced',
    subtitle: 'Mixed-Use Staking PC',
    detail: '20% Win buffer · 0.30 GB/pool · 6/thread · max 120',
    activeClass: 'border-sky-500/70 bg-sky-500/15 text-sky-100',
    badgeClass: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
  },
  high_capacity: {
    title: 'High Capacity',
    subtitle: 'Dedicated Shared-Daemon PC',
    detail: '15% Win buffer · 0.12 GB/pool · 12/thread · max 250',
    activeClass: 'border-violet-500/70 bg-violet-500/15 text-violet-100',
    badgeClass: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
  },
  unrestricted: {
    title: 'Unrestricted',
    subtitle: 'Custom Override (Advanced)',
    detail: 'Bypass RAM/CPU cap up to 250 · keeps SSD & 95% RAM brake',
    activeClass: 'border-amber-500/75 bg-amber-500/15 text-amber-100',
    badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-300',
  },
};

function formatLimitingFactor(factor: ResourceGuardBottleneck): string {
  switch (factor) {
    case 'ram':
      return 'RAM Headroom';
    case 'cpu':
      return 'CPU Threads (1s PoS Scan)';
    case 'tier_ceiling':
      return 'Tier Ceiling';
    case 'global_ceiling':
      return '250 Shared-Daemon Ceiling';
    case 'unrestricted':
      return 'Custom Override';
    case 'below_min_ram':
      return 'Below 8 GB Min RAM';
  }
}

export function PcResourceGuardCard({
  guard,
  isMainnet = false,
  onUpdateConfig,
  thermalGuard,
  ssdSmartForecast,
  onStateChange,
}: PcResourceGuardCardProps) {
  const { metrics, hardwareLimit, cpuThrottling, lowDiskBrake, config, warnings } = guard;
  const [confirmUnrestrictedOpen, setConfirmUnrestrictedOpen] = useState(false);
  const [confirmDisableDiskBrakeOpen, setConfirmDisableDiskBrakeOpen] = useState(false);
  const [guardBusy, setGuardBusy] = useState(false);
  const [guardError, setGuardError] = useState<string | null>(null);
  const [customCapDraft, setCustomCapDraft] = useState<number>(
    config.customPoolCap || MAX_GLOBAL_FLEET_POOLS
  );
  const [draggingCustomCap, setDraggingCustomCap] = useState(false);

  const [localThermalStatus, setLocalThermalStatus] = useState<ThermalGuardStatus | null>(null);
  useEffect(() => {
    if (thermalGuard) {
      setLocalThermalStatus(null);
    }
  }, [thermalGuard]);
  const effectiveThermal: ThermalGuardStatus =
    localThermalStatus ?? thermalGuard ?? DEFAULT_THERMAL_GUARD;

  const [thermalExpanded, setThermalExpanded] = useState<boolean>(
    Boolean(
      effectiveThermal.config.enabled ||
        effectiveThermal.status === 'warn' ||
        effectiveThermal.status === 'critical'
    )
  );
  const [thermalBusy, setThermalBusy] = useState(false);
  const [thermalError, setThermalError] = useState<string | null>(null);
  const [thermalNotice, setThermalNotice] = useState<{
    text: string;
    tone: 'ok' | 'info' | 'warn' | 'err';
  } | null>(null);
  const [warnTempDraft, setWarnTempDraft] = useState<number>(effectiveThermal.config.warnTempC);
  const [criticalTempDraft, setCriticalTempDraft] = useState<number>(
    effectiveThermal.config.criticalTempC
  );
  const [thermalThresholdsDirty, setThermalThresholdsDirty] = useState(false);

  useEffect(() => {
    if (!thermalThresholdsDirty) {
      setWarnTempDraft(effectiveThermal.config.warnTempC);
      setCriticalTempDraft(effectiveThermal.config.criticalTempC);
    }
  }, [
    effectiveThermal.config.warnTempC,
    effectiveThermal.config.criticalTempC,
    thermalThresholdsDirty,
  ]);

  useEffect(() => {
    if (effectiveThermal.status === 'warn' || effectiveThermal.status === 'critical') {
      setThermalExpanded(true);
    }
  }, [effectiveThermal.status]);

  const runThermalUpdate = async (
    patch: Partial<ThermalGuardStatus['config']>,
    successMsg?: string
  ) => {
    if (thermalBusy) return;
    setThermalBusy(true);
    setThermalError(null);
    setThermalNotice(null);
    try {
      const next = await updateThermalGuardConfig(patch);
      if (next.thermalGuard) {
        setLocalThermalStatus(next.thermalGuard);
      }
      onStateChange?.(next);
      if (successMsg) setThermalNotice({ text: successMsg, tone: 'ok' });
    } catch (err) {
      setThermalError(
        err instanceof Error ? err.message : 'Failed to update Thermal Guard setting.'
      );
    } finally {
      setThermalBusy(false);
    }
  };

  const handleSaveThermalThresholds = async () => {
    const warn = Math.round(Number(warnTempDraft));
    const crit = Math.round(Number(criticalTempDraft));
    if (!Number.isFinite(warn) || warn < 50 || warn > 105) {
      setThermalError('Warn °C must be between 50 and 105 °C.');
      return;
    }
    if (!Number.isFinite(crit) || crit < 60 || crit > 115) {
      setThermalError('Critical °C must be between 60 and 115 °C.');
      return;
    }
    if (crit <= warn) {
      setThermalError('Critical °C must be strictly greater than Warn °C.');
      return;
    }
    setThermalThresholdsDirty(false);
    await runThermalUpdate(
      { warnTempC: warn, criticalTempC: crit },
      `Saved thermal thresholds (Warn ${warn} °C / Critical ${crit} °C).`
    );
  };

  const handleCheckThermalNow = async () => {
    if (thermalBusy) return;
    setThermalBusy(true);
    setThermalError(null);
    setThermalNotice(null);
    try {
      const res = await checkThermalGuardNow();
      setLocalThermalStatus(res.status);
      onStateChange?.(res.state);
      if (res.status.probeError) {
        setThermalError(`Sensor probe warning: ${res.status.probeError}`);
      } else {
        const probeTone: 'ok' | 'info' | 'warn' | 'err' =
          res.status.status === 'critical'
            ? 'err'
            : res.status.status === 'warn' || res.status.status === 'unverified'
              ? 'warn'
              : res.status.status === 'healthy'
                ? 'ok'
                : 'info';
        setThermalNotice({
          text: res.status.summary || 'Thermal sensor probe completed.',
          tone: probeTone,
        });
      }
    } catch (err) {
      setThermalError(
        err instanceof Error ? err.message : 'Failed to probe thermal sensors.'
      );
    } finally {
      setThermalBusy(false);
    }
  };

  // Tier 2 #11: SSD / NVMe SMART Health & Chain-Data Growth Forecast state
  const [localSmartStatus, setLocalSmartStatus] = useState<SsdSmartForecastStatus | null>(null);
  useEffect(() => {
    if (ssdSmartForecast) {
      setLocalSmartStatus(null);
    }
  }, [ssdSmartForecast]);
  const effectiveSmart: SsdSmartForecastStatus =
    localSmartStatus ?? ssdSmartForecast ?? DEFAULT_SSD_SMART_FORECAST;

  const [smartExpanded, setSmartExpanded] = useState<boolean>(
    Boolean(
      effectiveSmart.status === 'warn' ||
        effectiveSmart.status === 'critical' ||
        effectiveSmart.bloatedLogs.length > 0 ||
        effectiveSmart.drives.length > 0
    )
  );
  const [smartBusy, setSmartBusy] = useState(false);
  const [smartError, setSmartError] = useState<string | null>(null);
  const [smartNotice, setSmartNotice] = useState<{
    text: string;
    tone: 'ok' | 'info' | 'warn' | 'err';
  } | null>(null);
  const [wearWarnDraft, setWearWarnDraft] = useState<number>(effectiveSmart.config.wearWarnPct);
  const [forecastDaysDraft, setForecastDaysDraft] = useState<number>(
    effectiveSmart.config.forecastWarnDays
  );
  const [logBloatMbDraft, setLogBloatMbDraft] = useState<number>(
    effectiveSmart.config.logBloatThresholdMb
  );
  const [smartFormDirty, setSmartFormDirty] = useState(false);

  useEffect(() => {
    if (!smartFormDirty) {
      setWearWarnDraft(effectiveSmart.config.wearWarnPct);
      setForecastDaysDraft(effectiveSmart.config.forecastWarnDays);
      setLogBloatMbDraft(effectiveSmart.config.logBloatThresholdMb);
    }
  }, [
    effectiveSmart.config.wearWarnPct,
    effectiveSmart.config.forecastWarnDays,
    effectiveSmart.config.logBloatThresholdMb,
    smartFormDirty,
  ]);

  useEffect(() => {
    if (
      effectiveSmart.status === 'warn' ||
      effectiveSmart.status === 'critical' ||
      effectiveSmart.bloatedLogs.length > 0
    ) {
      setSmartExpanded(true);
    }
  }, [effectiveSmart.status, effectiveSmart.bloatedLogs.length]);

  const runSmartUpdate = async (
    patch: Partial<SsdSmartGuardConfig>,
    successMsg?: string,
    successTone: 'ok' | 'info' = 'ok'
  ) => {
    if (smartBusy) return;
    setSmartBusy(true);
    setSmartError(null);
    setSmartNotice(null);
    try {
      const next = await updateSsdSmartConfig(patch);
      if (next.ssdSmartForecast) {
        setLocalSmartStatus(next.ssdSmartForecast);
      }
      onStateChange?.(next);
      if (successMsg) setSmartNotice({ text: successMsg, tone: successTone });
    } catch (err) {
      setSmartError(
        err instanceof Error
          ? err.message
          : 'Failed to update SSD SMART & Growth Forecast settings.'
      );
    } finally {
      setSmartBusy(false);
    }
  };

  const handleSaveSmartThresholds = async () => {
    const wear = Math.round(Number(wearWarnDraft));
    const days = Math.round(Number(forecastDaysDraft));
    const logMb = Math.round(Number(logBloatMbDraft));
    if (!Number.isFinite(wear) || wear < 50 || wear > 99) {
      setSmartError('Wear Warn % must be between 50 and 99%.');
      return;
    }
    if (!Number.isInteger(days) || days < 7 || days > 365) {
      setSmartError('Forecast Warn Days must be an integer between 7 and 365 days.');
      return;
    }
    if (!Number.isFinite(logMb) || logMb < 50 || logMb > 10240) {
      setSmartError('Log Bloat threshold must be between 50 and 10,240 MB.');
      return;
    }
    setSmartFormDirty(false);
    await runSmartUpdate(
      {
        wearWarnPct: wear,
        forecastWarnDays: days,
        logBloatThresholdMb: logMb,
      },
      `Saved SSD SMART thresholds (Wear ${wear}% · Forecast ${days}d · Log Bloat ${logMb} MB).`
    );
  };

  const handleCheckSmartNow = async () => {
    if (smartBusy) return;
    setSmartBusy(true);
    setSmartError(null);
    setSmartNotice(null);
    try {
      const res = await checkSsdSmartNow();
      setLocalSmartStatus(res.status);
      onStateChange?.(res.state);
      const st = res.status;
      if (st.probeError) {
        setSmartNotice({
          text: st.summary || `SMART probe warning: ${st.probeError}`,
          tone: st.status === 'critical' ? 'err' : 'warn',
        });
      } else {
        const probeTone: 'ok' | 'info' | 'warn' | 'err' =
          st.status === 'critical'
            ? 'err'
            : st.status === 'warn' || st.status === 'unverified' || st.requiresElevation
              ? 'warn'
              : st.status === 'healthy' && st.supported && st.drives.length > 0
                ? 'ok'
                : 'info';
        setSmartNotice({
          text: st.summary || 'SSD SMART & chain-data growth check completed.',
          tone: probeTone,
        });
      }
    } catch (err) {
      setSmartError(
        err instanceof Error ? err.message : 'Failed to run SSD SMART & growth check.'
      );
    } finally {
      setSmartBusy(false);
    }
  };

  useEffect(() => {
    if (!draggingCustomCap) {
      setCustomCapDraft(config.customPoolCap || MAX_GLOBAL_FLEET_POOLS);
    }
  }, [config.customPoolCap, draggingCustomCap]);

  const runGuardUpdate = async (partial: Partial<PcResourceGuardState['config']>) => {
    if (guardBusy) return;
    setGuardBusy(true);
    setGuardError(null);
    try {
      await onUpdateConfig(partial);
    } catch (err) {
      setGuardError(
        err instanceof Error ? err.message : 'Failed to update PC Resource Guard setting.'
      );
    } finally {
      setGuardBusy(false);
    }
  };

  const commitCustomCap = (val: number) => {
    setDraggingCustomCap(false);
    const clamped = Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(val)));
    setCustomCapDraft(clamped);
    if (clamped !== config.customPoolCap) {
      void runGuardUpdate({ customPoolCap: clamped });
    }
  };

  const ramTone = getBarTone(metrics.ramStatus);
  const cpuTone = getBarTone(metrics.cpuStatus);
  const ssdTone = getBarTone(metrics.ssdStatus);

  const activeTier = config.scalingTier || 'conservative';
  const activeTierMeta = TIER_META[activeTier];
  const priorityEnforcement = getPriorityEnforcementBadge(cpuThrottling.enforcementMode);
  const isPriorityEnforced = cpuThrottling.enforcementMode === 'enforced';
  const honestCpuLabel =
    !isPriorityEnforced && /throttl/i.test(metrics.cpuLabel)
      ? metrics.cpuLoadPct >= 90
        ? `High CPU Load (${priorityEnforcement.shortLabel})`
        : `Elevated CPU Load (${priorityEnforcement.shortLabel})`
      : metrics.cpuLabel;
  const thermalMeta = getThermalStatusMeta(effectiveThermal);
  const smartMeta = getSsdSmartStatusMeta(effectiveSmart);
  const overallCritical =
    lowDiskBrake.emergencyBrakeActive ||
    Boolean(lowDiskBrake.criticalDiskActionPending) ||
    metrics.ramStatus === 'red' ||
    metrics.cpuStatus === 'red' ||
    hardwareLimit.liveRamPressureBlocked ||
    (!hardwareLimit.meetsMinimumRam && activeTier !== 'unrestricted') ||
    (effectiveThermal.config.enabled && effectiveThermal.status === 'critical') ||
    (effectiveSmart.config.enabled && effectiveSmart.status === 'critical');
  const overallWarn =
    !overallCritical &&
    (lowDiskBrake.warningActive ||
      metrics.ramStatus === 'amber' ||
      metrics.cpuStatus === 'amber' ||
      (isPriorityEnforced && cpuThrottling.daemonPriority === 'BelowNormal') ||
      activeTier === 'unrestricted' ||
      (effectiveThermal.config.enabled && effectiveThermal.status === 'warn') ||
      (effectiveSmart.config.enabled && effectiveSmart.status === 'warn'));

  return (
    <section className="space-y-5 rounded-xl border border-slate-800 bg-[#111827] p-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Gauge className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-base font-semibold text-white">
              PC Resource Guard — Windows 11 Hardware Health &amp; Safe Scaling
            </h2>
            <span
              className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                overallCritical
                  ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                  : overallWarn
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                    : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              {overallCritical
                ? 'Emergency Protection Active'
                : overallWarn
                  ? isPriorityEnforced && cpuThrottling.daemonPriority === 'BelowNormal'
                    ? 'Below-Normal Priority / Attention'
                    : 'Resource Attention'
                  : 'PC Healthy & Protected'}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Watches your PC’s RAM, CPU load, and free SSD storage in plain English so Mintlayer staking never freezes, slows down, or fills up Windows 11.
          </p>
        </div>

        <div className="text-right font-mono text-[11px] text-slate-400">
          <div>
            Source:{' '}
            <span className="text-slate-200">
              {metrics.telemetrySource === 'live_os'
                ? 'Live OS Telemetry'
                : 'Interactive Safety Drill'}
            </span>
          </div>
          <div className="mt-0.5 text-slate-500">
            Sampled {new Date(metrics.sampledAt).toLocaleTimeString()}
          </div>
        </div>
      </div>

      {guardError && (
        <div className="rounded-lg border border-rose-500/45 bg-rose-950/30 px-3.5 py-2 text-xs text-rose-200">
          {guardError}
        </div>
      )}

      {/* Critical < 2 GB Disk Quiesce Alert */}
      {lowDiskBrake.criticalDiskActionPending && (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-rose-500/70 bg-rose-950/50 p-3.5 text-xs text-rose-100">
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <div className="font-semibold text-white">
                CRITICAL Disk Floor Reached (&lt; 2 GB Free — {metrics.ssdFreeGb.toFixed(2)} GB)
              </div>
              <p className="mt-0.5 text-rose-200/95">
                {lowDiskBrake.criticalDiskActionReason ||
                  'Free disk space fell below 2 GB. Free SSD space immediately to prevent LMDB / SQLite database corruption.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Low-Disk Emergency Brake or Active Warnings */}
      {lowDiskBrake.emergencyBrakeActive && (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-rose-500/50 bg-rose-950/35 p-3.5 text-xs text-rose-100">
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <div className="font-semibold text-white">
                Low-Disk Emergency Brake Engaged ({metrics.ssdFreeGb.toFixed(1)} GB Free &lt; 5 GB)
              </div>
              <p className="mt-0.5 text-rose-200/90">
                New pool creation is automatically blocked before Windows 11 runs out of storage. Existing pools remain safely tracked and the brake clears automatically once free disk space recovers above 5 GB.
              </p>
            </div>
          </div>
        </div>
      )}

      {!lowDiskBrake.emergencyBrakeActive && warnings.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/25 p-3.5 text-xs text-amber-100">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="space-y-1">
              <div className="font-semibold text-white">PC Health Attention Needed</div>
              {warnings.map((w) => (
                <p key={w} className="text-amber-200/90">
                  {w}
                </p>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 1. Live PC Health Gauges (RAM Memory, CPU Load, Free SSD Storage) */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* RAM Memory Gauge */}
        <div
          data-help="pc_resource_guard_ram"
          className="rounded-lg border border-slate-800 bg-[#0b1120] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <MemoryStick className="h-4 w-4 text-sky-400" />
              <span>RAM Memory</span>
            </div>
            <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${ramTone.badge}`}>
              {ramTone.label}
            </span>
          </div>

          <div className="mt-3 flex items-baseline justify-between font-mono tabular-nums">
            <span className={`text-xl font-bold ${ramTone.text}`}>{metrics.ramUsedPct}%</span>
            <span className="text-xs text-slate-400">
              {metrics.ramUsedGb.toFixed(1)} / {metrics.ramTotalGb.toFixed(1)} GB
            </span>
          </div>

          <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${ramTone.bar}`}
              style={{ width: `${Math.min(100, Math.max(2, metrics.ramUsedPct))}%` }}
            />
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[11px]">
            <span className="text-slate-300">{metrics.ramLabel}</span>
            <span className="font-mono text-slate-500">Warn &gt; 85%</span>
          </div>
        </div>

        {/* CPU Load Gauge */}
        <div
          data-help="pc_resource_guard_cpu"
          className="rounded-lg border border-slate-800 bg-[#0b1120] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Cpu className="h-4 w-4 text-emerald-400" />
              <span>CPU Load</span>
            </div>
            <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${cpuTone.badge}`}>
              {cpuTone.label}
            </span>
          </div>

          <div className="mt-3 flex items-baseline justify-between font-mono tabular-nums">
            <span className={`text-xl font-bold ${cpuTone.text}`}>{metrics.cpuLoadPct}%</span>
            <span className="text-xs text-slate-400">
              {metrics.cpuCores} Threads ·{' '}
              <span
                className={
                  isPriorityEnforced && cpuThrottling.daemonPriority === 'BelowNormal'
                    ? 'font-semibold text-amber-300'
                    : 'text-slate-300'
                }
              >
                {cpuThrottling.daemonPriority === 'BelowNormal'
                  ? isPriorityEnforced
                    ? 'Below Normal'
                    : 'Below Normal (Target)'
                  : 'Normal'}
              </span>
            </span>
          </div>

          <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${cpuTone.bar}`}
              style={{ width: `${Math.min(100, Math.max(2, metrics.cpuLoadPct))}%` }}
            />
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
            <span className="text-slate-300">{honestCpuLabel}</span>
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${priorityEnforcement.badgeClass}`}
            >
              {priorityEnforcement.label}
            </span>
          </div>
        </div>

        {/* Free SSD Storage Gauge */}
        <div
          data-help="pc_resource_guard_ssd"
          className="rounded-lg border border-slate-800 bg-[#0b1120] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <HardDrive className="h-4 w-4 text-amber-400" />
              <span>Free SSD Storage</span>
            </div>
            <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${ssdTone.badge}`}>
              {ssdTone.label}
            </span>
          </div>

          <div className="mt-3 flex items-baseline justify-between font-mono tabular-nums">
            <span className={`text-xl font-bold ${ssdTone.text}`}>
              {metrics.ssdFreeGb.toFixed(1)} GB
            </span>
            <span className="text-xs text-slate-400">
              free of {metrics.ssdTotalGb.toFixed(0)} GB ({metrics.ssdUsedPct}% used)
            </span>
          </div>

          <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${ssdTone.bar}`}
              style={{ width: `${Math.min(100, Math.max(3, metrics.ssdUsedPct))}%` }}
            />
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[11px]">
            <span className="text-slate-300">{metrics.ssdLabel}</span>
            <span className="font-mono text-slate-500">Warn &lt;15G · Brake &lt;5G · Crit &lt;2G</span>
          </div>
          <div className="mt-2 space-y-0.5 border-t border-slate-800/80 pt-2 font-mono text-[10px] text-slate-400">
            <div className="truncate" title={metrics.dataDirProbePath || 'Default data volume'}>
              Probe Path: <span className="text-slate-300">{metrics.dataDirProbePath || '%LOCALAPPDATA%'}</span>
            </div>
            <div>
              Measured Chain Dir:{' '}
              <span className="text-slate-200">
                {typeof metrics.measuredChainDirGb === 'number'
                  ? `${metrics.measuredChainDirGb.toFixed(2)} GB`
                  : 'Not detected yet'}
              </span>
              {typeof lowDiskBrake.hysteresisSampleCount === 'number' &&
                lowDiskBrake.hysteresisSampleCount > 0 && (
                  <span className="ml-2 text-amber-300">
                    · Hysteresis {lowDiskBrake.hysteresisSampleCount}/
                    {lowDiskBrake.hysteresisThresholdSamples || 3}
                  </span>
                )}
            </div>
          </div>
        </div>
      </div>

      {/* 2. Tiered Hardware Pool Scaling Switch + 3. Safe Throttling / Eco Mode / Low-Disk Brake Controls */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Hardware Safe Pool Limit Summary */}
        <div
          data-help="pc_hardware_pool_cap"
          className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 lg:col-span-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Lock className="h-4 w-4 text-emerald-400" />
              <span>Shared-Daemon Pool Capacity</span>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${activeTierMeta.badgeClass}`}
              >
                {activeTierMeta.title}
              </span>
              <span
                className={`font-mono text-xs font-semibold tabular-nums ${
                  hardwareLimit.atHardwareCap ? 'text-amber-300' : 'text-emerald-400'
                }`}
              >
                {hardwareLimit.currentActivePools} / {hardwareLimit.maxSafePools}
              </span>
            </div>
          </div>

          <p className="text-xs leading-relaxed text-slate-300">
            {hardwareLimit.plainEnglishExplanation}
          </p>

          <div className="grid grid-cols-2 gap-2 pt-1 font-mono text-[11px] tabular-nums sm:grid-cols-4 lg:grid-cols-2">
            <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
              <div className="text-slate-500">Active Tier Cap</div>
              <div className="mt-0.5 font-semibold text-emerald-400">
                {hardwareLimit.maxSafePools} / {hardwareLimit.globalHardCapPools || MAX_GLOBAL_FLEET_POOLS} Pools
              </div>
            </div>
            <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
              <div className="text-slate-500">Binding Factor</div>
              <div className="mt-0.5 font-semibold text-sky-300">
                {formatLimitingFactor(hardwareLimit.limitingFactor)}
              </div>
            </div>
            <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
              <div className="text-slate-500">RAM / CPU Caps</div>
              <div className="mt-0.5 font-semibold text-white">
                {hardwareLimit.ramCapPools}R · {hardwareLimit.cpuCapPools}C
              </div>
            </div>
            <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
              <div className="text-slate-500">Win Buffer · Brake</div>
              <div className="mt-0.5 font-semibold text-slate-200">
                {hardwareLimit.windowsReservedBufferPct}% · &ge;{hardwareLimit.liveRamPressureBrakePct}% RAM
              </div>
            </div>
          </div>

          <div className="space-y-1.5 rounded border border-slate-800/90 bg-[#111827] px-3 py-2 text-[11px] text-slate-300">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-white">Windows CPU Priority Mode</span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${priorityEnforcement.badgeClass}`}
              >
                {priorityEnforcement.label}
                {isPriorityEnforced &&
                cpuThrottling.enforcedPids &&
                cpuThrottling.enforcedPids.length > 0
                  ? ` (${cpuThrottling.enforcedPids.length} PID${cpuThrottling.enforcedPids.length === 1 ? '' : 's'})`
                  : ''}
              </span>
            </div>
            <p className="leading-relaxed text-slate-400">{cpuThrottling.windowsPriorityNote}</p>
          </div>
        </div>

        {/* Tiered Scaling Switch + 3 Plain-English Protection Toggles */}
        <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#0b1120] px-4 py-1 lg:col-span-7">
          {/* Tiered Scaling Profile Selector (replaces binary ON/OFF hardware cap) */}
          <div data-help="pc_hardware_pool_cap" className="space-y-3 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Sliders className="h-4 w-4 text-emerald-400" />
                <span className="text-xs font-semibold text-white">
                  PC Safety Scaling Tier (Shared node-daemon + wallet-rpc-daemon)
                </span>
              </div>
              <span className="font-mono text-[10px] text-slate-400">
                Detected: {metrics.ramTotalGb} GB RAM · {metrics.cpuCores} Threads
              </span>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-400">
              All pools share one local <span className="font-mono text-slate-300">node-daemon</span> and{' '}
              <span className="font-mono text-slate-300">wallet-rpc-daemon</span> (Account 0). Choose how aggressively to scale based on whether this PC is a daily driver or a dedicated staking machine.
            </p>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(
                ['conservative', 'balanced', 'high_capacity', 'unrestricted'] as ResourceGuardScalingTier[]
              ).map((tierId) => {
                const meta = TIER_META[tierId];
                const preview = hardwareLimit.tierPreviews?.find((p) => p.tier === tierId);
                const selected = activeTier === tierId;
                const capText =
                  tierId === 'unrestricted'
                    ? `Up to ${config.customPoolCap || MAX_GLOBAL_FLEET_POOLS}`
                    : `${preview?.maxPools ?? '—'} pools`;

                return (
                  <button
                    key={tierId}
                    type="button"
                    aria-pressed={selected}
                    disabled={guardBusy}
                    onClick={() => {
                      if (tierId === 'unrestricted' && activeTier !== 'unrestricted') {
                        setConfirmUnrestrictedOpen(true);
                        return;
                      }
                      void runGuardUpdate({ scalingTier: tierId });
                    }}
                    className={`rounded-lg border p-2.5 text-left transition-colors disabled:opacity-50 ${
                      selected
                        ? meta.activeClass
                        : 'border-slate-800 bg-[#111827] text-slate-300 hover:border-slate-700 hover:bg-slate-900/80'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white">{meta.title}</span>
                      <span className="font-mono text-[11px] font-semibold tabular-nums text-emerald-300">
                        {capText}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[10px] text-slate-400">{meta.subtitle}</div>
                    <div className="mt-1 font-mono text-[10px] text-slate-500">{meta.detail}</div>
                  </button>
                );
              })}
            </div>

            {activeTier === 'unrestricted' && (
              <div className="space-y-2.5 rounded-lg border border-amber-500/45 bg-amber-950/25 p-3 text-[11px] text-amber-100">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div>
                    <div className="font-semibold text-amber-200">
                      Unrestricted Custom Override Active — Monitor CPU &amp; Slot Timing
                    </div>
                    <p className="mt-0.5 leading-relaxed text-amber-200/85">
                      Static RAM and CPU thread caps are bypassed. Keep 3D Eco Mode ON at high counts so Mintlayer’s 1-second sequential PoS scan stays responsive. The 5 GB SSD Emergency Brake and 95% live RAM pressure brake remain active.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <label className="flex flex-1 items-center gap-2 text-amber-200">
                    <span className="whitespace-nowrap font-medium">Custom Pool Ceiling:</span>
                    <input
                      type="range"
                      min={1}
                      max={MAX_GLOBAL_FLEET_POOLS}
                      value={customCapDraft}
                      disabled={guardBusy}
                      onPointerDown={() => setDraggingCustomCap(true)}
                      onChange={(e) => setCustomCapDraft(Number(e.target.value))}
                      onPointerUp={(e) =>
                        commitCustomCap(Number((e.currentTarget as HTMLInputElement).value))
                      }
                      onMouseUp={(e) =>
                        commitCustomCap(Number((e.currentTarget as HTMLInputElement).value))
                      }
                      onTouchEnd={(e) =>
                        commitCustomCap(Number((e.currentTarget as HTMLInputElement).value))
                      }
                      onKeyUp={(e) =>
                        commitCustomCap(Number((e.currentTarget as HTMLInputElement).value))
                      }
                      className="w-full"
                    />
                  </label>
                  <span className="min-w-[5.25rem] text-right font-mono font-semibold text-white tabular-nums">
                    {customCapDraft} / {MAX_GLOBAL_FLEET_POOLS}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Toggle A: 3D HUD Eco / Low-Power Mode */}
          <div data-help="eco_3d_mode" className="flex items-start justify-between gap-4 py-3">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <Leaf className="h-4 w-4 text-emerald-400" />
                <span className="text-xs font-semibold text-white">
                  3D HUD Eco / Low-Power Mode (Near-Zero GPU/CPU in Tray)
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Pauses background 3D animations and drops rendering to 0 FPS whenever minimized to the Windows 11 system tray, while staking continues uninterrupted.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.ecoModeEnabled}
              disabled={guardBusy}
              onClick={() => void runGuardUpdate({ ecoModeEnabled: !config.ecoModeEnabled })}
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                config.ecoModeEnabled ? 'bg-emerald-600' : 'bg-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  config.ecoModeEnabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Toggle B: Below Normal CPU Priority during Heavy Sync */}
          <div
            data-help="pc_below_normal_priority"
            className="flex items-start justify-between gap-4 py-3"
          >
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <Cpu className="h-4 w-4 text-sky-400" />
                <span className="text-xs font-semibold text-white">
                  Below-Normal CPU Priority During Heavy Blockchain Sync
                </span>
                <span
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${priorityEnforcement.badgeClass}`}
                >
                  {priorityEnforcement.shortLabel}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Targets Windows <span className="text-slate-200">Below Normal</span> priority for{' '}
                <span className="font-mono text-slate-300">node-daemon</span> &amp;{' '}
                <span className="font-mono text-slate-300">wallet-rpc-daemon</span> during initial block download (IBD). Live priority is enforced directly when daemon PIDs are managed or via the exported{' '}
                <span className="font-mono text-slate-300">ml-poolops-watchdog.ps1</span> script; external daemons show <span className="text-slate-200">Report-Only</span>.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.belowNormalDuringSync}
              disabled={guardBusy}
              onClick={() =>
                void runGuardUpdate({ belowNormalDuringSync: !config.belowNormalDuringSync })
              }
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                config.belowNormalDuringSync ? 'bg-emerald-600' : 'bg-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  config.belowNormalDuringSync ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Toggle C: Low-Disk Emergency Brake (< 5 GB) */}
          <div
            data-help="pc_low_disk_brake"
            className="flex items-start justify-between gap-4 py-3"
          >
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-rose-400" />
                <span className="text-xs font-semibold text-white">
                  Low-Disk Emergency Brake (Block New Pools Under 5 GB Free SSD)
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Blocks new pool creation and raises a high-priority HUD alert if free SSD storage drops below 5 GB, clearing automatically once space recovers above 5 GB.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.lowDiskBrakeEnabled}
              disabled={guardBusy || (activeTier === 'unrestricted' && config.lowDiskBrakeEnabled)}
              title={
                activeTier === 'unrestricted' && config.lowDiskBrakeEnabled
                  ? 'Locked ON while Unrestricted Custom Override is active to prevent SSD exhaustion.'
                  : undefined
              }
              onClick={() => {
                if (config.lowDiskBrakeEnabled) {
                  if (activeTier === 'unrestricted') return;
                  setConfirmDisableDiskBrakeOpen(true);
                  return;
                }
                void runGuardUpdate({ lowDiskBrakeEnabled: true });
              }}
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                config.lowDiskBrakeEnabled ? 'bg-emerald-600' : 'bg-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  config.lowDiskBrakeEnabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Toggle D: Critical Disk Auto-Quiesce (< 2 GB) */}
          <div
            data-help="pc_critical_disk_quiesce"
            className="flex items-start justify-between gap-4 py-3"
          >
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-rose-400" />
                <span className="text-xs font-semibold text-white">
                  Auto-Quiesce Staking &amp; Node Under 2 GB Critical Disk Space
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Opt-in last-resort guard: if free SSD storage stays under 2 GB across consecutive samples, gracefully calls{' '}
                <span className="font-mono text-slate-300">staking_stop</span> and{' '}
                <span className="font-mono text-slate-300">node_shutdown</span> so blockchain writes cannot hit 0 bytes and corrupt LMDB/SQLite.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(config.autoQuiesceOnCriticalDisk)}
              disabled={guardBusy}
              onClick={() =>
                void runGuardUpdate({
                  autoQuiesceOnCriticalDisk: !Boolean(config.autoQuiesceOnCriticalDisk),
                })
              }
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                config.autoQuiesceOnCriticalDisk ? 'bg-rose-600' : 'bg-slate-700'
              }`}
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  config.autoQuiesceOnCriticalDisk ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible Tier 2 #11: SSD / NVMe SMART Health & Chain-Data Growth Forecast */}
      <div
        data-help="pc_ssd_smart_forecast"
        className={`rounded-lg border ${
          effectiveSmart.config.enabled && effectiveSmart.status === 'critical'
            ? 'border-rose-500/55 bg-rose-950/20'
            : effectiveSmart.config.enabled &&
                (effectiveSmart.status === 'warn' || effectiveSmart.bloatedLogs.length > 0)
              ? 'border-amber-500/45 bg-amber-950/15'
              : 'border-slate-800 bg-[#0b1120]'
        }`}
      >
        <button
          type="button"
          aria-expanded={smartExpanded}
          onClick={() => setSmartExpanded((prev) => !prev)}
          className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-slate-900/50"
        >
          <div className="flex flex-wrap items-center gap-2">
            {smartExpanded ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronRight className="h-4 w-4 text-slate-400" />
            )}
            <HardDrive className="h-4 w-4 text-sky-400" />
            <span className="text-xs font-semibold text-white">
              SSD / NVMe SMART Health &amp; Chain-Data Growth Forecast
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${smartMeta.badgeClass}`}
            >
              {smartMeta.label}
            </span>
            {effectiveSmart.bloatedLogs.length > 0 && (
              <span className="rounded border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
                {effectiveSmart.bloatedLogs.length} Bloated Log
                {effectiveSmart.bloatedLogs.length === 1 ? '' : 's'}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 font-mono text-[11px] text-slate-400">
            {typeof effectiveSmart.maxWearPct === 'number' && (
              <span className={`font-semibold ${smartMeta.accentTextClass}`}>
                Wear {effectiveSmart.maxWearPct}%
              </span>
            )}
            {typeof effectiveSmart.daysUntil5GbBrake === 'number' && (
              <span
                className={
                  effectiveSmart.daysUntil5GbBrake <= 7
                    ? 'font-semibold text-rose-400'
                    : effectiveSmart.daysUntil5GbBrake <= effectiveSmart.config.forecastWarnDays
                      ? 'font-semibold text-amber-300'
                      : 'text-slate-300'
                }
              >
                5 GB Brake: {effectiveSmart.daysUntil5GbBrake <= 0 ? 'Now' : `~${effectiveSmart.daysUntil5GbBrake}d`}
              </span>
            )}
            <span className="text-[10px] text-slate-500">
              {smartExpanded ? 'Hide Forecast' : 'Expand SMART & Growth'}
            </span>
          </div>
        </button>

        {smartExpanded && (
          <div className="space-y-3.5 border-t border-slate-800/90 px-4 py-3.5">
            <p className="text-[11px] leading-relaxed text-slate-300">{effectiveSmart.summary}</p>

            {smartError && (
              <div className="rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
                {smartError}
              </div>
            )}

            {smartNotice && !smartError && (
              <div
                className={`rounded-lg border px-3 py-2 text-[11px] ${
                  smartNotice.tone === 'err'
                    ? 'border-rose-500/45 bg-rose-950/30 text-rose-200'
                    : smartNotice.tone === 'warn'
                      ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                      : smartNotice.tone === 'ok'
                        ? 'border-emerald-500/35 bg-emerald-950/25 text-emerald-200'
                        : 'border-slate-700 bg-slate-900/70 text-slate-200'
                }`}
              >
                {smartNotice.text}
              </div>
            )}

            {effectiveSmart.probeError && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/45 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-100">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <div>
                  <div className="font-semibold text-amber-200">
                    {effectiveSmart.requiresElevation
                      ? 'Windows SMART Counters Require Elevation / Unverified'
                      : 'SSD SMART Probe Detail'}
                  </div>
                  <p className="mt-0.5 text-amber-200/90">{effectiveSmart.probeError}</p>
                </div>
              </div>
            )}

            {/* Chain-Data Growth & SSD Wear Readout Grid */}
            <div className="grid grid-cols-2 gap-2.5 font-mono text-xs sm:grid-cols-4">
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">Max SSD Wear</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    typeof effectiveSmart.maxWearPct === 'number'
                      ? effectiveSmart.maxWearPct >= 95
                        ? 'text-rose-400'
                        : effectiveSmart.maxWearPct >= effectiveSmart.config.wearWarnPct
                          ? 'text-amber-300'
                          : 'text-emerald-400'
                      : 'text-slate-300'
                  }`}
                >
                  {typeof effectiveSmart.maxWearPct === 'number'
                    ? `${effectiveSmart.maxWearPct}%`
                    : 'N/A'}
                </div>
                <div className="mt-0.5 text-[10px] text-slate-500">
                  Uncorrected Err: {effectiveSmart.totalUncorrectedErrors}
                </div>
              </div>

              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">Daily Chain Growth</div>
                <div className="mt-0.5 font-semibold text-sky-300">
                  {typeof effectiveSmart.dailyGrowthGbPerDay === 'number'
                    ? `${effectiveSmart.dailyGrowthGbPerDay.toFixed(2)} GB/day`
                    : 'Collecting…'}
                </div>
                <div className="mt-0.5 text-[10px] text-slate-500">
                  {effectiveSmart.growthSamples.length} day sample
                  {effectiveSmart.growthSamples.length === 1 ? '' : 's'}
                </div>
              </div>

              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">Days Until 15 GB Warning</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    typeof effectiveSmart.daysUntil15GbWarning === 'number'
                      ? effectiveSmart.daysUntil15GbWarning <= 7
                        ? 'text-rose-400'
                        : effectiveSmart.daysUntil15GbWarning <= effectiveSmart.config.forecastWarnDays
                          ? 'text-amber-300'
                          : 'text-emerald-400'
                      : 'text-slate-300'
                  }`}
                >
                  {formatForecastDays(effectiveSmart.daysUntil15GbWarning, '≤15 GB')}
                </div>
                <div className="mt-0.5 text-[10px] text-slate-500">Amber threshold</div>
              </div>

              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">Days Until 5 GB Brake</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    typeof effectiveSmart.daysUntil5GbBrake === 'number'
                      ? effectiveSmart.daysUntil5GbBrake <= 7
                        ? 'text-rose-400'
                        : effectiveSmart.daysUntil5GbBrake <= effectiveSmart.config.forecastWarnDays
                          ? 'text-amber-300'
                          : 'text-emerald-400'
                      : 'text-slate-300'
                  }`}
                >
                  {formatForecastDays(effectiveSmart.daysUntil5GbBrake, '≤5 GB')}
                </div>
                <div className="mt-0.5 text-[10px] text-slate-500">
                  Warn ≤ {effectiveSmart.config.forecastWarnDays}d
                </div>
              </div>
            </div>

            {/* Physical Drive SMART Summary */}
            {effectiveSmart.drives.length > 0 ? (
              <div className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Physical Drive SMART Summary ({effectiveSmart.drives.length})
                </div>
                <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                  {effectiveSmart.drives.map((drive, idx) => {
                    const driveBad =
                      (drive.readErrorsUncorrected ?? 0) > 0 ||
                      (drive.writeErrorsUncorrected ?? 0) > 0 ||
                      (Boolean(drive.healthStatus) &&
                        !/^(healthy|unknown)$/i.test(drive.healthStatus.trim())) ||
                      (typeof drive.wearPct === 'number' && drive.wearPct >= 95);
                    const driveWarn =
                      !driveBad &&
                      typeof drive.wearPct === 'number' &&
                      drive.wearPct >= effectiveSmart.config.wearWarnPct;
                    return (
                      <div
                        key={`${drive.friendlyName}-${idx}`}
                        className={`rounded border px-3 py-2 font-mono text-[11px] ${
                          driveBad
                            ? 'border-rose-500/45 bg-rose-950/25'
                            : driveWarn
                              ? 'border-amber-500/45 bg-amber-950/20'
                              : 'border-slate-800 bg-[#111827]'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="truncate font-semibold text-white" title={drive.friendlyName}>
                            {drive.friendlyName || 'Physical Disk'}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] uppercase text-slate-300">
                              {drive.mediaType || 'Disk'}
                            </span>
                            <span
                              className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase ${
                                driveBad
                                  ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                                  : driveWarn
                                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                                    : /^healthy$/i.test((drive.healthStatus || '').trim())
                                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                      : 'border-slate-700 bg-slate-800 text-slate-300'
                              }`}
                            >
                              {drive.healthStatus || 'Unknown'}
                            </span>
                          </div>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-slate-400">
                          <span>
                            Wear:{' '}
                            <strong
                              className={
                                typeof drive.wearPct === 'number'
                                  ? drive.wearPct >= 95
                                    ? 'text-rose-300'
                                    : drive.wearPct >= effectiveSmart.config.wearWarnPct
                                      ? 'text-amber-300'
                                      : 'text-emerald-300'
                                  : 'text-slate-300'
                              }
                            >
                              {typeof drive.wearPct === 'number' ? `${drive.wearPct}%` : 'N/A'}
                            </strong>
                          </span>
                          <span>
                            Temp:{' '}
                            <strong className="text-slate-200">
                              {formatTempC(drive.temperatureC)}
                            </strong>
                          </span>
                          <span>
                            Uncorrected Read Err:{' '}
                            <strong
                              className={
                                (drive.readErrorsUncorrected ?? 0) > 0
                                  ? 'text-rose-300'
                                  : 'text-slate-200'
                              }
                            >
                              {typeof drive.readErrorsUncorrected === 'number'
                                ? drive.readErrorsUncorrected
                                : 'N/A'}
                            </strong>
                          </span>
                          {typeof drive.writeErrorsUncorrected === 'number' &&
                            drive.writeErrorsUncorrected > 0 && (
                              <span>
                                Write Err:{' '}
                                <strong className="text-rose-300">
                                  {drive.writeErrorsUncorrected}
                                </strong>
                              </span>
                            )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2 text-[11px] text-slate-400">
                No physical SSD/NVMe SMART counters returned yet. On some Windows hosts,{' '}
                <span className="font-mono text-slate-300">Get-StorageReliabilityCounter</span>{' '}
                requires Administrator elevation or direct NVMe driver support; daily chain-data growth forecasting and bloated log checks still run unprivileged.
              </div>
            )}

            {/* Bloated Logs Warning List */}
            {effectiveSmart.bloatedLogs.length > 0 && (
              <div className="space-y-1.5 rounded-lg border border-amber-500/45 bg-amber-950/25 p-3 text-[11px] text-amber-100">
                <div className="flex items-center gap-2 font-semibold text-amber-200">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span>
                    Bloated Log Files Exceeding {effectiveSmart.config.logBloatThresholdMb} MB (
                    {effectiveSmart.bloatedLogs.length})
                  </span>
                </div>
                <div className="space-y-1">
                  {effectiveSmart.bloatedLogs.map((log, idx) => (
                    <div
                      key={`${log.locationLabel}-${log.fileName}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/30 bg-[#0b1120] px-2.5 py-1.5 font-mono text-[10px]"
                    >
                      <span className="truncate text-white" title={log.fileName}>
                        {log.fileName}{' '}
                        <span className="text-slate-400">({log.locationLabel})</span>
                      </span>
                      <span className="shrink-0 font-semibold text-amber-300">
                        {log.sizeMb.toFixed(1)} MB
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* SSD SMART & Growth Controls */}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="flex items-start justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-3 lg:col-span-5">
                <div className="space-y-0.5 text-xs">
                  <div className="font-semibold text-white">
                    Enable SSD SMART &amp; Growth Monitor
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Tracks daily <span className="font-mono text-slate-300">mainnet-ssd</span> growth, forecasts 15 GB / 5 GB runway, scans bloated <span className="font-mono text-slate-300">*.log</span> files, and probes Windows SMART counters.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label="Enable SSD SMART and Growth Monitor"
                  aria-checked={effectiveSmart.config.enabled}
                  disabled={smartBusy}
                  onClick={() => {
                    const nextEnabled = !effectiveSmart.config.enabled;
                    void runSmartUpdate(
                      { enabled: nextEnabled },
                      `SSD SMART & Growth Monitor ${nextEnabled ? 'enabled' : 'disabled'}.`,
                      nextEnabled ? 'ok' : 'info'
                    );
                  }}
                  className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                    effectiveSmart.config.enabled ? 'bg-emerald-600' : 'bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      effectiveSmart.config.enabled ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              <div className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#111827] p-3.5 text-xs lg:col-span-7">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-300">
                      Wear Warn % (50–99)
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={99}
                      value={wearWarnDraft}
                      disabled={smartBusy}
                      onChange={(e) => {
                        setSmartFormDirty(true);
                        setWearWarnDraft(Number(e.target.value));
                      }}
                      className="w-full rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-300">
                      Forecast Warn Days (7–365)
                    </span>
                    <input
                      type="number"
                      min={7}
                      max={365}
                      value={forecastDaysDraft}
                      disabled={smartBusy}
                      onChange={(e) => {
                        setSmartFormDirty(true);
                        setForecastDaysDraft(Number(e.target.value));
                      }}
                      className="w-full rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-300">
                      Log Bloat MB (50–10240)
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={10240}
                      value={logBloatMbDraft}
                      disabled={smartBusy}
                      onChange={(e) => {
                        setSmartFormDirty(true);
                        setLogBloatMbDraft(Number(e.target.value));
                      }}
                      className="w-full rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[10px] text-slate-500">
                    {effectiveSmart.lastCheckedAt
                      ? `Last check ${new Date(effectiveSmart.lastCheckedAt).toLocaleTimeString()}`
                      : 'No SMART / growth check run yet'}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={smartBusy}
                      onClick={() => void handleSaveSmartThresholds()}
                      className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                    >
                      {smartBusy ? 'Saving…' : 'Save'}
                    </button>
                    <button
                      type="button"
                      disabled={smartBusy}
                      onClick={() => void handleCheckSmartNow()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${smartBusy ? 'animate-spin' : ''}`}
                      />
                      <span>{smartBusy ? 'Checking…' : 'Check SMART & Growth Now'}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible / Advanced Tier 3 #14: Thermal & CPU Throttling Guard (Mini-PC / Laptop) */}
      <div
        data-help="pc_thermal_guard"
        className={`rounded-lg border ${
          effectiveThermal.status === 'critical'
            ? 'border-rose-500/55 bg-rose-950/20'
            : effectiveThermal.status === 'warn'
              ? 'border-amber-500/45 bg-amber-950/15'
              : 'border-slate-800 bg-[#0b1120]'
        }`}
      >
        <button
          type="button"
          aria-expanded={thermalExpanded}
          onClick={() => setThermalExpanded((prev) => !prev)}
          className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-slate-900/50"
        >
          <div className="flex flex-wrap items-center gap-2">
            {thermalExpanded ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronRight className="h-4 w-4 text-slate-400" />
            )}
            <Thermometer className="h-4 w-4 text-amber-400" />
            <span className="text-xs font-semibold text-white">
              Thermal &amp; CPU Throttling Guard (Mini-PC / Laptop)
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${thermalMeta.badgeClass}`}
            >
              {thermalMeta.label}
            </span>
            {effectiveThermal.ecoModeAutoEngaged && (
              <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                3D Eco Auto-Engaged
              </span>
            )}
          </div>
          <div className="flex items-center gap-3 font-mono text-[11px] text-slate-400">
            {typeof effectiveThermal.maxTempC === 'number' && (
              <span className={`font-semibold ${thermalMeta.tempTextClass}`}>
                Peak {effectiveThermal.maxTempC.toFixed(1)} °C
              </span>
            )}
            <span className="text-[10px] text-slate-500">
              {thermalExpanded ? 'Hide Advanced' : 'Configure (Opt-In)'}
            </span>
          </div>
        </button>

        {thermalExpanded && (
          <div className="space-y-3.5 border-t border-slate-800/90 px-4 py-3.5">
            <p className="text-[11px] leading-relaxed text-slate-300">
              {effectiveThermal.summary}
            </p>

            {thermalError && (
              <div className="rounded-lg border border-rose-500/45 bg-rose-950/30 px-3 py-2 text-[11px] text-rose-200">
                {thermalError}
              </div>
            )}

            {thermalNotice && !thermalError && (
              <div
                className={`rounded-lg border px-3 py-2 text-[11px] ${
                  thermalNotice.tone === 'err'
                    ? 'border-rose-500/45 bg-rose-950/30 text-rose-200'
                    : thermalNotice.tone === 'warn'
                      ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                      : thermalNotice.tone === 'ok'
                        ? 'border-emerald-500/35 bg-emerald-950/25 text-emerald-200'
                        : 'border-slate-700 bg-slate-900/70 text-slate-200'
                }`}
              >
                {thermalNotice.text}
              </div>
            )}

            {effectiveThermal.probeError && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/45 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-100">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <div>
                  <div className="font-semibold text-amber-200">
                    {effectiveThermal.requiresElevation
                      ? 'Windows Thermal Sensor Requires Elevation / Unverified'
                      : 'Thermal Sensor Probe Detail'}
                  </div>
                  <p className="mt-0.5 text-amber-200/90">{effectiveThermal.probeError}</p>
                </div>
              </div>
            )}

            {/* Live Temperature Telemetry Grid */}
            <div className="grid grid-cols-2 gap-2.5 font-mono text-xs sm:grid-cols-4">
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">CPU Temp</div>
                <div className={`mt-0.5 font-semibold ${thermalMeta.tempTextClass}`}>
                  {formatTempC(effectiveThermal.cpuTempC)}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">NVMe / Disk Temp</div>
                <div className={`mt-0.5 font-semibold ${thermalMeta.tempTextClass}`}>
                  {formatTempC(effectiveThermal.nvmeTempC)}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">Max Reading</div>
                <div className={`mt-0.5 font-semibold ${thermalMeta.tempTextClass}`}>
                  {formatTempC(effectiveThermal.maxTempC)}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2">
                <div className="text-[10px] text-slate-400">3D Eco Response</div>
                <div
                  className={`mt-0.5 font-semibold ${
                    effectiveThermal.ecoModeAutoEngaged
                      ? 'text-emerald-400'
                      : effectiveThermal.config.autoEcoModeOnThermalWarn
                        ? 'text-sky-300'
                        : 'text-slate-400'
                  }`}
                >
                  {effectiveThermal.ecoModeAutoEngaged
                    ? 'Auto-Engaged'
                    : effectiveThermal.config.autoEcoModeOnThermalWarn
                      ? 'Armed on Warn'
                      : 'Manual'}
                </div>
              </div>
            </div>

            {/* Individual Sensor Readings (when available) */}
            {effectiveThermal.readings.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Detected Thermal Sensors ({effectiveThermal.readings.length})
                </div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                  {effectiveThermal.readings.map((reading, idx) => (
                    <div
                      key={`${reading.source}-${reading.label}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5 font-mono text-[11px]"
                    >
                      <span className="truncate text-slate-300" title={reading.label}>
                        {reading.label}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="rounded bg-slate-800 px-1 py-0.5 text-[9px] uppercase text-slate-400">
                          {reading.source}
                        </span>
                        <span className="font-semibold text-white">
                          {reading.tempC.toFixed(1)} °C
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Thermal Guard Controls */}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-1">
                <div
                  data-help="pc_thermal_guard"
                  className="flex items-start justify-between gap-3 py-2.5"
                >
                  <div className="space-y-0.5 text-xs">
                    <div className="font-semibold text-white">
                      Enable Thermal Guard (Opt-In)
                    </div>
                    <p className="text-[11px] text-slate-400">
                      Periodically reads CPU &amp; NVMe temperatures via read-only Windows WMI/ACPI &amp; storage counters.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={effectiveThermal.config.enabled}
                    disabled={thermalBusy}
                    onClick={() =>
                      void runThermalUpdate(
                        { enabled: !effectiveThermal.config.enabled },
                        `Thermal Guard ${!effectiveThermal.config.enabled ? 'enabled' : 'disabled'}.`
                      )
                    }
                    className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                      effectiveThermal.config.enabled ? 'bg-emerald-600' : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                        effectiveThermal.config.enabled ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>

                <div
                  data-help="pc_thermal_auto_eco"
                  className="flex items-start justify-between gap-3 py-2.5"
                >
                  <div className="space-y-0.5 text-xs">
                    <div className="font-semibold text-white">
                      Auto-Engage 3D Eco Mode on Warning
                    </div>
                    <p className="text-[11px] text-slate-400">
                      Automatically switches on 3D HUD Eco Mode when sustained temperatures exceed Warn °C to cut GPU/CPU heat without stopping staking.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={effectiveThermal.config.autoEcoModeOnThermalWarn}
                    disabled={thermalBusy}
                    onClick={() =>
                      void runThermalUpdate(
                        {
                          autoEcoModeOnThermalWarn:
                            !effectiveThermal.config.autoEcoModeOnThermalWarn,
                        },
                        `Auto-Engage 3D Eco Mode ${!effectiveThermal.config.autoEcoModeOnThermalWarn ? 'enabled' : 'disabled'}.`
                      )
                    }
                    className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                      effectiveThermal.config.autoEcoModeOnThermalWarn
                        ? 'bg-emerald-600'
                        : 'bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                        effectiveThermal.config.autoEcoModeOnThermalWarn
                          ? 'translate-x-6'
                          : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              </div>

              <div className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#111827] p-3.5 text-xs">
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-300">
                      Warn °C (50–105)
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={105}
                      value={warnTempDraft}
                      disabled={thermalBusy}
                      onChange={(e) => {
                        setThermalThresholdsDirty(true);
                        setWarnTempDraft(Number(e.target.value));
                      }}
                      className="w-full rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-[11px] font-medium text-slate-300">
                      Critical °C (60–115)
                    </span>
                    <input
                      type="number"
                      min={60}
                      max={115}
                      value={criticalTempDraft}
                      disabled={thermalBusy}
                      onChange={(e) => {
                        setThermalThresholdsDirty(true);
                        setCriticalTempDraft(Number(e.target.value));
                      }}
                      className="w-full rounded border border-slate-700 bg-[#0b1120] px-2.5 py-1.5 font-mono text-xs text-white"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[10px] text-slate-500">
                    {effectiveThermal.lastCheckedAt
                      ? `Last probe ${new Date(effectiveThermal.lastCheckedAt).toLocaleTimeString()}`
                      : 'No probe run yet'}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={thermalBusy}
                      onClick={() => void handleSaveThermalThresholds()}
                      className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
                    >
                      {thermalBusy ? 'Saving…' : 'Save'}
                    </button>
                    <button
                      type="button"
                      disabled={thermalBusy}
                      onClick={() => void handleCheckThermalNow()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${thermalBusy ? 'animate-spin' : ''}`}
                      />
                      <span>{thermalBusy ? 'Checking…' : 'Check Sensors Now'}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Confirmation Modal: Unrestricted PC Safety Tier */}
      {confirmUnrestrictedOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/50 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2">
                <h3 className="font-display text-base font-semibold text-white">
                  Confirm Unrestricted PC Safety Override
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  Switching to <strong className="text-amber-300">Unrestricted</strong> bypasses static
                  RAM and CPU thread pool limits (up to {MAX_GLOBAL_FLEET_POOLS} shared-daemon pools).
                  {isMainnet
                    ? ' On Live Mainnet, overloading CPU threads can cause missed 1-second PoS staking slots.'
                    : ''}
                </p>
                <ul className="space-y-1 rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-[11px] text-slate-300">
                  <li>
                    • Detected hardware: <strong className="font-mono text-white">{metrics.ramTotalGb} GB RAM · {metrics.cpuCores} Threads</strong>
                  </li>
                  <li>
                    • The <strong className="text-emerald-300">&lt;5 GB SSD Emergency Brake</strong> will remain locked ON and the <strong className="text-emerald-300">95% live RAM pressure brake</strong> remains active.
                  </li>
                  <li>• Keep 3D HUD Eco Mode ON above 50 pools.</li>
                </ul>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={guardBusy}
                onClick={() => setConfirmUnrestrictedOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={guardBusy}
                onClick={() => {
                  setConfirmUnrestrictedOpen(false);
                  void runGuardUpdate({
                    scalingTier: 'unrestricted',
                    lowDiskBrakeEnabled: true,
                  });
                }}
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
              >
                {guardBusy ? 'Applying…' : 'Enable Unrestricted Override'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal: Disable Low-Disk Emergency Brake */}
      {confirmDisableDiskBrakeOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-rose-500/50 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="space-y-2">
                <h3 className="font-display text-base font-semibold text-white">
                  Disable &lt;5 GB Low-Disk Emergency Brake?
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  Allowing the SSD to fill to 0 bytes can corrupt local blockchain and wallet SQLite
                  databases and crash Windows 11. Leaving this safeguard ON is strongly recommended.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={guardBusy}
                onClick={() => setConfirmDisableDiskBrakeOpen(false)}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                Keep Brake ON (Recommended)
              </button>
              <button
                type="button"
                disabled={guardBusy}
                onClick={() => {
                  setConfirmDisableDiskBrakeOpen(false);
                  void runGuardUpdate({ lowDiskBrakeEnabled: false });
                }}
                className="rounded-lg border border-rose-500/45 bg-rose-600/20 px-3.5 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-600/35 disabled:opacity-40"
              >
                Disable Brake
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
