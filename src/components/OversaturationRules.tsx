import { Clock, Infinity as InfinityIcon, ShieldAlert, TrendingDown, TrendingUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatBlocksToEta, formatCountdownSeconds, formatMl } from '../lib/api';
import type { HoldDurationOption, OrchestratorState } from '../shared/types';
import { NoviceTerm } from './NoviceTerm';

interface OversaturationRulesProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onUpdateGlobalConfig: (partial: Partial<OrchestratorState['globalConfig']>) => Promise<boolean | void>;
  onUpdatePoolPolicy: (
    poolId: string,
    updates: {
      oversaturationThresholdPct?: number;
      holdPolicy?: HoldDurationOption;
      selfDelegationMl?: number;
    }
  ) => Promise<boolean | void>;
  onPoolAction: (
    poolId: string,
    action:
      | 'pause_maintenance'
      | 'resume_staking'
      | 'decommission_permanent'
      | 'harvest_now'
      | 'extend_hold_3d'
      | 'cancel_hold_indefinite'
      | 'simulate_surge'
      | 'simulate_outflow'
  ) => Promise<boolean | void>;
}

const PRESET_THRESHOLDS = [100, 105, 115, 125];
const PRESET_HOLD_DAYS = [1, 3, 7, 14, 30];

export function OversaturationRules({
  state,
  noviceMode,
  onUpdateGlobalConfig,
  onUpdatePoolPolicy,
  onPoolAction,
}: OversaturationRulesProps) {
  const [globalThreshold, setGlobalThreshold] = useState(
    state.globalConfig.defaultOversaturationThresholdPct
  );
  const [globalHoldMode, setGlobalHoldMode] = useState<'days' | 'indefinite'>(
    state.globalConfig.defaultHoldPolicy.type
  );
  const [globalHoldDays, setGlobalHoldDays] = useState(
    state.globalConfig.defaultHoldPolicy.type === 'days'
      ? state.globalConfig.defaultHoldPolicy.days
      : 7
  );
  const [savedBanner, setSavedBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [applyingAll, setApplyingAll] = useState(false);
  const [confirmDecommissionId, setConfirmDecommissionId] = useState<string | null>(null);
  const [busyPoolIds, setBusyPoolIds] = useState<Record<string, boolean>>({});
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unit = state.mode === 'simulation' ? 'simML' : 'ML';

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
    };
  }, []);

  const showSavedBanner = (type: 'ok' | 'err', text: string) => {
    if (savedTimerRef.current !== null) {
      clearTimeout(savedTimerRef.current);
    }
    setSavedBanner({ type, text });
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null;
      setSavedBanner(null);
    }, 4000);
  };

  const runPoolActionLocked = async (
    poolId: string,
    action: Parameters<OversaturationRulesProps['onPoolAction']>[1]
  ) => {
    if (busyPoolIds[poolId]) return;
    setBusyPoolIds((prev) => ({ ...prev, [poolId]: true }));
    try {
      await onPoolAction(poolId, action);
    } finally {
      setBusyPoolIds((prev) => ({ ...prev, [poolId]: false }));
    }
  };

  const applyGlobalToAll = async () => {
    if (applyingAll) return;
    setApplyingAll(true);
    try {
      const policy: HoldDurationOption =
        globalHoldMode === 'indefinite'
          ? { type: 'indefinite' }
          : { type: 'days', days: Math.max(1, Math.min(365, globalHoldDays)) };

      const globalOk = await onUpdateGlobalConfig({
        defaultOversaturationThresholdPct: globalThreshold,
        defaultHoldPolicy: policy,
      });

      let failedCount = globalOk === false ? 1 : 0;
      for (const pool of state.pools) {
        if (pool.state !== 'UNBONDING_LOCK' && pool.state !== 'SWEPT_COMPLETE') {
          const ok = await onUpdatePoolPolicy(pool.id, {
            oversaturationThresholdPct: globalThreshold,
            holdPolicy: policy,
          });
          if (ok === false) failedCount += 1;
        }
      }
      if (failedCount === 0) {
        showSavedBanner(
          'ok',
          'Updated oversaturation threshold and hold timer across all active pools.'
        );
      } else {
        showSavedBanner(
          'err',
          `Policy update completed with ${failedCount} rejected change(s). Check the error banner above.`
        );
      }
    } finally {
      setApplyingAll(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold text-white">
          Oversaturation &amp; Autonomous Lifecycle Rules
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Configure automated oversaturation triggers and grace hold timers (1 Day to Indefinite) before decommissioning and sweeping pools back to your Cold Decommission Address.
        </p>
      </div>

      {/* Autonomous Lifecycle Stage Bar */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <h2 className="font-display text-sm font-semibold text-white">
          Hands-Off Autonomous Lifecycle Pipeline
        </h2>
        <div className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4 lg:grid-cols-7">
          {[
            '1. Provisioning',
            '2. Key Backup Gate',
            '3. Staging Funding',
            '4. Create & Sign',
            '5. Self-Delg Harvest',
            '6. Oversat Hold Timer',
            '7. 7,200-Blk Unbond & Sweep',
          ].map((stage, idx) => (
            <div
              key={stage}
              className={`rounded-lg border px-3 py-2.5 ${
                idx === 5
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                  : idx === 6
                    ? 'border-rose-500/35 bg-rose-500/10 text-rose-200'
                    : 'border-slate-800 bg-[#0b1120] text-slate-300'
              }`}
            >
              <span className="font-medium">{stage}</span>
            </div>
          ))}
        </div>
      </section>

      {/* Global Oversaturation Trigger & Hold Timer Policy */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Global Oversaturation Policy (Applies to New &amp; Active Pools)
            </h2>
            <p className="text-xs text-slate-400">
              If saturation drops back below your threshold before the timer expires, Autopilot automatically resets the timer and stays active.
            </p>
          </div>
          <button
            type="button"
            disabled={applyingAll}
            onClick={() => void applyGlobalToAll()}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {applyingAll ? 'Applying Policy…' : 'Apply Policy to All Pools'}
          </button>
        </div>

        {savedBanner && (
          <div
            className={`mt-3 rounded-lg border px-3.5 py-2 text-xs ${
              savedBanner.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
            }`}
          >
            {savedBanner.text}
          </div>
        )}

        <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Threshold Selector */}
          <div className="space-y-3" data-help="oversaturation_threshold">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-200">
                <NoviceTerm
                  termKey="oversaturation"
                  label="Oversaturation Trigger Threshold (% of 600,000 ML)"
                  noviceMode={noviceMode}
                />
              </span>
              <span className="font-mono font-semibold text-amber-300">
                {globalThreshold}% ({Math.round((globalThreshold / 100) * 600_000).toLocaleString()} {unit})
              </span>
            </div>

            <div className="flex flex-wrap gap-2">
              {PRESET_THRESHOLDS.map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => setGlobalThreshold(pct)}
                  className={`rounded-md border px-3 py-1.5 font-mono text-xs font-medium whitespace-nowrap transition-colors ${
                    globalThreshold === pct
                      ? 'border-amber-500 bg-amber-500/20 text-amber-200'
                      : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:border-slate-500'
                  }`}
                >
                  {pct}%
                </button>
              ))}
              <div className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0b1120] px-2.5 py-1">
                <span className="text-[11px] text-slate-400">Custom:</span>
                <input
                  type="number"
                  min={80}
                  max={200}
                  value={globalThreshold}
                  onChange={(e) =>
                    setGlobalThreshold(Math.max(80, Math.min(200, Number(e.target.value) || 100)))
                  }
                  className="w-14 bg-transparent font-mono text-xs text-white focus:outline-none"
                />
                <span className="font-mono text-xs text-slate-400">%</span>
              </div>
            </div>
          </div>

          {/* Hold / Grace Period Selector (1 Day to Indefinite) */}
          <div className="space-y-3" data-help="oversaturation_hold_timer">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-200">
                Hold / Grace Period Before Auto-Decommission
              </span>
              <span className="font-mono font-semibold text-sky-300">
                {globalHoldMode === 'indefinite'
                  ? 'Indefinite (Monitor Only)'
                  : `${globalHoldDays} Day${globalHoldDays === 1 ? '' : 's'}`}
              </span>
            </div>

            <div className="flex flex-wrap gap-2">
              {PRESET_HOLD_DAYS.map((days) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => {
                    setGlobalHoldMode('days');
                    setGlobalHoldDays(days);
                  }}
                  className={`rounded-md border px-2.5 py-1.5 font-mono text-xs font-medium whitespace-nowrap transition-colors ${
                    globalHoldMode === 'days' && globalHoldDays === days
                      ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                      : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:border-slate-500'
                  }`}
                >
                  {days} {days === 1 ? 'Day' : 'Days'}
                </button>
              ))}

              <button
                type="button"
                onClick={() => setGlobalHoldMode('indefinite')}
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                  globalHoldMode === 'indefinite'
                    ? 'border-sky-500 bg-sky-500/20 text-sky-200'
                    : 'border-slate-700 bg-[#0b1120] text-slate-300 hover:border-slate-500'
                }`}
              >
                <InfinityIcon className="h-3.5 w-3.5" />
                <span>Indefinite</span>
              </button>

              <div className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0b1120] px-2.5 py-1">
                <span className="text-[11px] text-slate-400">Custom Days:</span>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={globalHoldDays}
                  onChange={(e) => {
                    setGlobalHoldMode('days');
                    setGlobalHoldDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)));
                  }}
                  className="w-12 bg-transparent font-mono text-xs text-white focus:outline-none"
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Per-Pool Oversaturation & Live Hold Timer Controls */}
      <section className="rounded-xl border border-slate-800 bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              Per-Pool Saturation Telemetry &amp; Manual Overrides
            </h2>
            <p className="text-xs text-slate-400">
              Use <strong className="text-amber-300">+110k Surge</strong> and{' '}
              <strong className="text-slate-200">-125k Outflow</strong> in Simulation Mode (try 1,000x speed) to watch live hold timers count down, auto-reset, or trigger 7,200-block decommissioning.
            </p>
          </div>
        </div>

        <div className="divide-y divide-slate-800">
          {state.pools.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              No staking pools are active yet. Global oversaturation defaults above will automatically apply to any newly deployed pools.
            </div>
          ) : (
            state.pools.map((pool) => {
              const isOver = pool.saturationPct >= pool.oversaturationThresholdPct;
              const poolBusy = Boolean(busyPoolIds[pool.id]);
              const confirmingThis = confirmDecommissionId === pool.id;
              const thresholdOptions = [100, 105, 110, 115, 125, 150];
              if (!thresholdOptions.includes(pool.oversaturationThresholdPct)) {
                thresholdOptions.push(pool.oversaturationThresholdPct);
                thresholdOptions.sort((a, b) => a - b);
              }
              const holdDayOptions = [1, 3, 7, 14, 30];
              if (
                pool.holdPolicy.type === 'days' &&
                !holdDayOptions.includes(pool.holdPolicy.days)
              ) {
                holdDayOptions.push(pool.holdPolicy.days);
                holdDayOptions.sort((a, b) => a - b);
              }
              return (
              <div
                key={pool.id}
                className="flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between"
              >
                {/* Pool identity & stake telemetry */}
                <div className="min-w-0 space-y-1.5 lg:w-1/3">
                  <div className="flex items-center gap-2">
                    <span className="font-display text-sm font-semibold text-white">
                      {pool.label}
                    </span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span
                      className={`text-xs font-medium ${
                        pool.state === 'OVERSATURATED_HOLD'
                          ? 'text-amber-400'
                          : pool.state === 'UNBONDING_LOCK'
                            ? 'text-rose-400'
                            : 'text-emerald-400'
                      }`}
                    >
                      {pool.state.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <div className="font-mono text-xs text-slate-300">
                    Stake: {formatMl(pool.totalStakeMl, state.mode)} · Effective:{' '}
                    {formatMl(pool.effectiveBalanceMl, state.mode)}
                  </div>
                  <div className="flex items-center gap-3 text-xs">
                    <span
                      className={`font-mono font-semibold ${
                        isOver ? 'text-amber-400' : 'text-emerald-400'
                      }`}
                    >
                      {pool.saturationPct.toFixed(1)}% saturated
                    </span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span className="font-mono text-slate-400">
                      Dilution: {pool.yieldDilutionPct > 0 ? `-${pool.yieldDilutionPct.toFixed(1)}%` : '0.0%'}
                    </span>
                  </div>
                </div>

                {/* Per-pool policy inline controls */}
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <label
                    data-help="oversaturation_threshold"
                    className="flex items-center gap-1.5 text-slate-400"
                  >
                    <span>Trigger</span>
                    <select
                      value={pool.oversaturationThresholdPct}
                      disabled={
                        applyingAll ||
                        poolBusy ||
                        pool.state === 'UNBONDING_LOCK' ||
                        pool.state === 'SWEPT_COMPLETE'
                      }
                      onChange={(e) =>
                        void onUpdatePoolPolicy(pool.id, {
                          oversaturationThresholdPct: Number(e.target.value),
                        })
                      }
                      className="rounded border border-slate-700 bg-[#0b1120] px-2 py-1 font-mono text-xs text-white"
                    >
                      {thresholdOptions.map((t) => (
                        <option key={t} value={t}>
                          {t}%
                        </option>
                      ))}
                    </select>
                  </label>

                  <label
                    data-help="oversaturation_hold_timer"
                    className="flex items-center gap-1.5 text-slate-400"
                  >
                    <span>Hold</span>
                    <select
                      value={
                        pool.holdPolicy.type === 'indefinite'
                          ? 'indefinite'
                          : String(pool.holdPolicy.days)
                      }
                      disabled={
                        applyingAll ||
                        poolBusy ||
                        pool.state === 'UNBONDING_LOCK' ||
                        pool.state === 'SWEPT_COMPLETE'
                      }
                      onChange={(e) => {
                        const val = e.target.value;
                        void onUpdatePoolPolicy(pool.id, {
                          holdPolicy:
                            val === 'indefinite'
                              ? { type: 'indefinite' }
                              : { type: 'days', days: Number(val) },
                        });
                      }}
                      className="rounded border border-slate-700 bg-[#0b1120] px-2 py-1 font-mono text-xs text-white"
                    >
                      {holdDayOptions.map((d) => (
                        <option key={d} value={String(d)}>
                          {d} {d === 1 ? 'Day' : 'Days'}
                        </option>
                      ))}
                      <option value="indefinite">Indefinite</option>
                    </select>
                  </label>

                  {/* Live Hold / Unbonding Readout */}
                  <div className="inline-flex items-center gap-1.5 font-mono text-xs text-slate-200">
                    <Clock className="h-3.5 w-3.5 text-slate-400" />
                    {pool.state === 'UNBONDING_LOCK' ? (
                      <span className="text-rose-300">
                        {pool.unbondingBlocksRemaining.toLocaleString()} blk ({formatBlocksToEta(pool.unbondingBlocksRemaining)})
                      </span>
                    ) : pool.state === 'OVERSATURATED_HOLD' ? (
                      <span className="font-semibold text-amber-300">
                        {formatCountdownSeconds(pool.holdRemainingSeconds)} remaining
                      </span>
                    ) : (
                      <span className="text-slate-400">Standing by</span>
                    )}
                  </div>
                </div>

                {/* Override & Test Action Buttons */}
                <div className="flex flex-wrap items-center gap-2">
                  {state.mode === 'simulation' &&
                    pool.state !== 'UNBONDING_LOCK' &&
                    pool.state !== 'SWEPT_COMPLETE' && (
                      <>
                        <button
                          type="button"
                          disabled={poolBusy}
                          onClick={() => void runPoolActionLocked(pool.id, 'simulate_surge')}
                          className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-300 whitespace-nowrap hover:bg-amber-500/20 disabled:opacity-45"
                        >
                          <TrendingUp className="h-3.5 w-3.5" />
                          <span>+110k Surge</span>
                        </button>
                        <button
                          type="button"
                          disabled={poolBusy}
                          onClick={() => void runPoolActionLocked(pool.id, 'simulate_outflow')}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:opacity-45"
                        >
                          <TrendingDown className="h-3.5 w-3.5" />
                          <span>-125k Outflow</span>
                        </button>
                      </>
                    )}
                  {pool.state === 'OVERSATURATED_HOLD' && (
                    <>
                      <button
                        type="button"
                        disabled={poolBusy}
                        onClick={() => void runPoolActionLocked(pool.id, 'extend_hold_3d')}
                        className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:opacity-45"
                      >
                        +3d Hold
                      </button>
                      {!confirmingThis ? (
                        <button
                          type="button"
                          data-help="decommission_permanent"
                          disabled={poolBusy}
                          onClick={() => setConfirmDecommissionId(pool.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:opacity-45"
                        >
                          <ShieldAlert className="h-3.5 w-3.5" />
                          <span>{poolBusy ? 'Working…' : 'Decommission Now'}</span>
                        </button>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2 rounded-md border border-rose-500/45 bg-rose-950/35 px-2.5 py-1.5">
                          <span className="text-[11px] text-rose-200">
                            Permanent 7,200-block (~10d) lock →{' '}
                            <span className="font-mono text-amber-300">
                              {pool.coldDecommissionAddress.slice(0, 10)}…{pool.coldDecommissionAddress.slice(-6)}
                            </span>
                          </span>
                          <button
                            type="button"
                            disabled={poolBusy}
                            onClick={() => {
                              setConfirmDecommissionId(null);
                              void runPoolActionLocked(pool.id, 'decommission_permanent');
                            }}
                            className="rounded bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-45"
                          >
                            Confirm Permanent Decommission
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDecommissionId(null)}
                            className="rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:text-white"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
