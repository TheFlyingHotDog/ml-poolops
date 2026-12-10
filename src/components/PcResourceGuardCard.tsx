import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  Gauge,
  HardDrive,
  Leaf,
  Lock,
  MemoryStick,
  Play,
  ShieldAlert,
  Sliders,
} from 'lucide-react';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type PcResourceGuardState,
  type ResourceGuardBottleneck,
  type ResourceGuardScalingTier,
  type ResourceHealthLevel,
} from '../shared/types';

export type ResourceGuardDrillType =
  | 'normal'
  | 'high_ram_warning'
  | 'low_disk_warning'
  | 'low_disk_emergency_brake'
  | 'heavy_initial_sync'
  | 'simulate_8gb_pc';

interface PcResourceGuardCardProps {
  guard: PcResourceGuardState;
  isMainnet?: boolean;
  onUpdateConfig: (partial: Partial<PcResourceGuardState['config']>) => Promise<void>;
  onTriggerDrill: (drill: ResourceGuardDrillType) => Promise<void>;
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
  onTriggerDrill,
}: PcResourceGuardCardProps) {
  const { metrics, hardwareLimit, cpuThrottling, lowDiskBrake, config, warnings } = guard;
  const [confirmUnrestrictedOpen, setConfirmUnrestrictedOpen] = useState(false);
  const [confirmDisableDiskBrakeOpen, setConfirmDisableDiskBrakeOpen] = useState(false);
  const [guardBusy, setGuardBusy] = useState(false);
  const [customCapDraft, setCustomCapDraft] = useState<number>(
    config.customPoolCap || MAX_GLOBAL_FLEET_POOLS
  );
  const [draggingCustomCap, setDraggingCustomCap] = useState(false);

  useEffect(() => {
    if (!draggingCustomCap) {
      setCustomCapDraft(config.customPoolCap || MAX_GLOBAL_FLEET_POOLS);
    }
  }, [config.customPoolCap, draggingCustomCap]);

  const runGuardUpdate = async (partial: Partial<PcResourceGuardState['config']>) => {
    if (guardBusy) return;
    setGuardBusy(true);
    try {
      await onUpdateConfig(partial);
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
  const overallCritical =
    lowDiskBrake.emergencyBrakeActive ||
    metrics.ramStatus === 'red' ||
    hardwareLimit.liveRamPressureBlocked ||
    (!hardwareLimit.meetsMinimumRam && activeTier !== 'unrestricted');
  const overallWarn =
    !overallCritical &&
    (lowDiskBrake.warningActive ||
      metrics.ramStatus === 'amber' ||
      metrics.cpuStatus === 'amber' ||
      cpuThrottling.daemonPriority === 'BelowNormal' ||
      activeTier === 'unrestricted');

  return (
    <section className="space-y-5 rounded-xl border border-slate-800 bg-[#111827] p-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Gauge className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-base font-semibold text-white">
              PC Resource Guard — Windows 11 Hardware Health &amp; Safe Throttling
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
                  ? 'Throttling / Attention'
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
                New pool creation is automatically paused before Windows 11 runs out of storage. Existing pools remain safely tracked while you free up disk space.
              </p>
            </div>
          </div>
          {metrics.telemetrySource === 'drill_override' && (
            <button
              type="button"
              onClick={() => void onTriggerDrill('normal')}
              className="rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
            >
              Reset to Live OS
            </button>
          )}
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
                  cpuThrottling.daemonPriority === 'BelowNormal'
                    ? 'font-semibold text-amber-300'
                    : 'text-emerald-400'
                }
              >
                {cpuThrottling.daemonPriority === 'BelowNormal' ? 'Below Normal' : 'Normal'}
              </span>
            </span>
          </div>

          <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all duration-300 ${cpuTone.bar}`}
              style={{ width: `${Math.min(100, Math.max(2, metrics.cpuLoadPct))}%` }}
            />
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[11px]">
            <span className="text-slate-300">{metrics.cpuLabel}</span>
            <span className="font-mono text-slate-500">Auto-Throttle</span>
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
            <span className="font-mono text-slate-500">Warn &lt;15G · Brake &lt;5G</span>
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

          <div className="rounded border border-slate-800/90 bg-[#111827] px-3 py-2 text-[11px] text-slate-300">
            <span className="font-semibold text-white">Windows CPU Priority:</span>{' '}
            {cpuThrottling.windowsPriorityNote}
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
              onClick={() => void onUpdateConfig({ ecoModeEnabled: !config.ecoModeEnabled })}
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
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
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-sky-400" />
                <span className="text-xs font-semibold text-white">
                  Below-Normal CPU Priority During Heavy Blockchain Sync
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Automatically runs <span className="font-mono text-slate-300">node-daemon</span> &amp;{' '}
                <span className="font-mono text-slate-300">wallet-rpc-daemon</span> at Windows{' '}
                <span className="text-slate-200">Below Normal</span> priority during initial sync so Windows 11 never stutters.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.belowNormalDuringSync}
              onClick={() =>
                void onUpdateConfig({ belowNormalDuringSync: !config.belowNormalDuringSync })
              }
              className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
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
                  Low-Disk Emergency Brake (Pause New Pools Under 5 GB Free SSD)
                </span>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Automatically pauses new pool creation and raises a high-priority HUD alert if free SSD storage drops below 5 GB.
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
        </div>
      </div>

      {/* Interactive PC Resource Guard Verification Drills */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] px-4 py-3">
        <div className="text-[11px] text-slate-400">
          <span className="font-semibold text-slate-200">Test PC Resource Guard Safeguards:</span>{' '}
          Safely preview how alerts, Below-Normal CPU priority, RAM caps, and the 5 GB brake respond.
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ['normal', 'Live OS Telemetry', 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'],
              ['high_ram_warning', 'RAM > 85% Warn', 'border-amber-500/40 bg-amber-500/10 text-amber-200'],
              ['low_disk_warning', 'SSD < 15 GB Warn', 'border-amber-500/40 bg-amber-500/10 text-amber-200'],
              ['low_disk_emergency_brake', 'SSD < 5 GB Brake', 'border-rose-500/45 bg-rose-500/15 text-rose-300'],
              ['heavy_initial_sync', 'Heavy Sync Throttle', 'border-sky-500/40 bg-sky-500/10 text-sky-200'],
              ['simulate_8gb_pc', '8 GB / 4T PC Drill', 'border-slate-700 bg-slate-800 text-slate-200'],
            ] as Array<[ResourceGuardDrillType, string, string]>
          ).map(([id, label, tone]) => (
            <button
              key={id}
              type="button"
              disabled={isMainnet && id !== 'normal'}
              title={
                isMainnet && id !== 'normal'
                  ? 'Simulation drills are locked while Live Mainnet is active'
                  : undefined
              }
              onClick={() => void onTriggerDrill(id)}
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 ${tone}`}
            >
              <Play className="h-2.5 w-2.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>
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
