import { Clock, Download, FileSpreadsheet, FileText, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  api,
  downloadTextFile,
  formatMl,
  formatUnbondingCountdown,
  formatUsd,
} from '../lib/api';
import type { AuditLogEntry, OrchestratorState } from '../shared/types';

interface AuditLogsProps {
  state: OrchestratorState;
}

type CategoryFilter = 'all' | AuditLogEntry['category'];

/**
 * RFC-4180 CSV cell escaping with spreadsheet formula-injection neutralization.
 * Checks str.trimStart() for formula triggers (=, +, -, @, |, tab, CR, LF),
 * allowing ONLY plain signed finite numbers (e.g. -12.34, +0.5) unprefixed,
 * and neutralizes everything else (including leading-whitespace formulas) with "'".
 */
export function escapeCsvSafe(raw: string | number | null | undefined): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const trimmedStart = str.trimStart();
  const isCleanSignedNumber = /^[+-]?\d+(?:\.\d+)?$/.test(str);
  const startsWithControl = /^[\t\r\n]/.test(str);
  const trimmedStartsWithFormula = /^[=+\-@|\t\r\n]/.test(trimmedStart);
  const isFormulaTrigger =
    !isCleanSignedNumber && (startsWithControl || trimmedStartsWithFormula);
  const neutralized = isFormulaTrigger ? `'${str}` : str;
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

export function AuditLogs({ state }: AuditLogsProps) {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');
  const [exportingTaxCsv, setExportingTaxCsv] = useState(false);
  const [exportingTaxJson, setExportingTaxJson] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const activeBlockHeight =
    state.benchmark.liveChainHeight ??
    state.configSync.indexer.liveChainHeight ??
    state.sharedNodeDaemon.chainHeight;

  const handleExportTaxCsv = async () => {
    setExportingTaxCsv(true);
    setExportError(null);
    try {
      await api.downloadTaxCsv();
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Unable to export Tax CSV.');
    } finally {
      setExportingTaxCsv(false);
    }
  };

  const handleExportTaxJson = async () => {
    setExportingTaxJson(true);
    setExportError(null);
    try {
      await api.downloadTaxJson();
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Unable to export Tax JSON.');
    } finally {
      setExportingTaxJson(false);
    }
  };

  const unbondingPools = state.pools
    .filter((p) => p.state === 'UNBONDING_LOCK' || p.state === 'SWEPT_COMPLETE')
    .sort((a, b) => {
      if (a.state !== b.state) return a.state === 'UNBONDING_LOCK' ? -1 : 1;
      return a.unbondingBlocksRemaining - b.unbondingBlocksRemaining;
    });
  const representedPoolKeys = new Set<string>();
  for (const p of unbondingPools) {
    if (p.id) representedPoolKeys.add(p.id.trim().toLowerCase());
    if (p.poolAddress) representedPoolKeys.add(p.poolAddress.trim().toLowerCase());
  }
  const unbondingDelegations = (state.unbondingLocks ?? [])
    .filter((lk) => {
      if (lk.kind !== 'pool_decommission') return true;
      const lkPoolId = (lk.poolId || '').trim().toLowerCase();
      return !lkPoolId || !representedPoolKeys.has(lkPoolId);
    })
    .slice()
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'UNBONDING_LOCK' ? -1 : 1;
      const aPending = a.pendingMempool === true ? 1 : 0;
      const bPending = b.pendingMempool === true ? 1 : 0;
      if (aPending !== bPending) return aPending - bPending;
      return a.blocksRemaining - b.blocksRemaining;
    });
  const totalTrackedUnbonding = unbondingPools.length + unbondingDelegations.length;
  const hasLiveUnbonding =
    unbondingPools.some((p) => p.state === 'UNBONDING_LOCK') ||
    unbondingDelegations.some((lk) => lk.status === 'UNBONDING_LOCK');
  const hasImminentUnbonding =
    unbondingPools.some(
      (p) =>
        p.state === 'UNBONDING_LOCK' &&
        p.unbondingBlocksRemaining > 0 &&
        p.unbondingBlocksRemaining <= 30
    ) ||
    unbondingDelegations.some(
      (lk) =>
        lk.status === 'UNBONDING_LOCK' &&
        !lk.pendingMempool &&
        lk.blocksRemaining > 0 &&
        lk.blocksRemaining <= 30
    );
  // Anchor multi-day unbonding countdowns to Mintlayer's protocol target (120s/block) so
  // short-term PoS block-time streaks never skew 7,200-block maturity ETAs by days.
  const observedBlockTimeSec =
    state.dashboardTelemetry.networkPulse.targetBlockTimeSeconds ?? 120;
  const countdownAnchorKey = `${unbondingPools
    .map((p) => `${p.id}=${p.unbondingBlocksRemaining}`)
    .join(',')}:${unbondingDelegations
    .map((l) => `${l.id}=${l.blocksRemaining}:${l.pendingMempool ? 1 : 0}`)
    .join(',')}`;
  const [countdownAnchorMs, setCountdownAnchorMs] = useState<number>(() => Date.now());
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const now = Date.now();
    setCountdownAnchorMs(now);
    setCountdownNowMs(now);
  }, [countdownAnchorKey]);

  useEffect(() => {
    if (!hasLiveUnbonding) return;
    const timer = window.setInterval(() => {
      setCountdownNowMs(Date.now());
    }, hasImminentUnbonding ? 1_000 : 15_000);
    return () => window.clearInterval(timer);
  }, [hasLiveUnbonding, hasImminentUnbonding]);

  const elapsedSinceAnchorSec = Math.max(0, (countdownNowMs - countdownAnchorMs) / 1000);

  const filteredLogs = state.auditLogs.filter((entry) => {
    if (filter !== 'all' && entry.category !== filter) return false;
    if (query.trim()) {
      const q = query.trim().toLowerCase();
      return (
        entry.summary.toLowerCase().includes(q) ||
        entry.detail.toLowerCase().includes(q) ||
        (entry.rpcMethod || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const handleExportJson = () => {
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(
      `ml-poolops-audit-${stamp}.json`,
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          mode: state.mode,
          blockHeight: activeBlockHeight,
          unbondingPools,
          unbondingDelegations,
          auditLogs: state.auditLogs,
        },
        null,
        2
      ),
      'application/json'
    );
  };

  const handleExportCsv = () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const header = 'timestamp,blockHeight,category,rpcMethod,severity,summary,detail';
    const rows = state.auditLogs.map((l) =>
      [
        escapeCsvSafe(l.timestamp),
        escapeCsvSafe(l.blockHeight),
        escapeCsvSafe(l.category),
        escapeCsvSafe(l.rpcMethod || ''),
        escapeCsvSafe(l.severity),
        escapeCsvSafe(l.summary),
        escapeCsvSafe(l.detail),
      ].join(',')
    );
    downloadTextFile(`ml-poolops-audit-${stamp}.csv`, `${[header, ...rows].join('\r\n')}\r\n`, 'text/csv');
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-semibold text-white">
            Activity &amp; Tax Ledger
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Complete record of Mintlayer RPC broadcasts, reward harvests, oversaturation transitions, and 7,200-block unbonding locks. Zero private keys are ever logged.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={exportingTaxCsv || exportingTaxJson}
            onClick={() => void handleExportTaxCsv()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>
              {exportingTaxCsv
                ? 'Exporting Tax CSV…'
                : `Export Tax & Reward CSV (${state.taxLedger.length})`}
            </span>
          </button>
          <button
            type="button"
            disabled={exportingTaxJson || exportingTaxCsv}
            onClick={() => void handleExportTaxJson()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
          >
            <FileText className="h-3.5 w-3.5" />
            <span>{exportingTaxJson ? 'Exporting Tax JSON…' : 'Export Tax JSON'}</span>
          </button>
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111827] px-3.5 py-2 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Audit CSV</span>
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111827] px-3.5 py-2 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-800"
          >
            <FileText className="h-3.5 w-3.5" />
            <span>Audit JSON</span>
          </button>
        </div>
      </div>

      {/* 1-Click Tax & Accounting Reward Ledger */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <FileSpreadsheet className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Tax &amp; Accounting Event Ledger (Historical USD &amp; Tx Hashes)
              </h2>
              <p className="text-xs text-slate-400">
                Captures every harvested reward, Main Wallet sweep, pool creation, and decommission with ML amount, historical USD price at event time, and tx hash.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3 font-mono text-xs">
            <span className="text-emerald-300">
              Rewards: {state.safeguards.taxLedgerSummary.totalTaxableRewardsMl.toLocaleString()} ML (
              {formatUsd(state.safeguards.taxLedgerSummary.totalTaxableRewardsUsd)})
            </span>
            <span className="text-slate-400">{state.taxLedger.length} events</span>
          </div>
        </div>

        <div
          id="tax-accounting-ledger-window"
          tabIndex={0}
          role="region"
          aria-label="Tax and Accounting Event Ledger"
          className="ml-scroll-window mt-3 max-h-60 overflow-auto rounded-lg border border-slate-800 bg-[#0b1120] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          <table className="w-full border-separate border-spacing-0 text-left text-[11px]">
            <caption className="sr-only">
              Tax and Accounting Event Ledger with historical USD values and transaction hashes
            </caption>
            <thead className="sticky top-0 z-10 bg-[#111827] text-slate-400">
              <tr>
                <th scope="col" className="border-b border-slate-800 px-3 py-2 font-medium">Timestamp (UTC)</th>
                <th scope="col" className="border-b border-slate-800 px-3 py-2 font-medium">Event</th>
                <th scope="col" className="border-b border-slate-800 px-3 py-2 font-medium">Pool / Source</th>
                <th scope="col" className="border-b border-slate-800 px-3 py-2 font-medium text-right">Amount</th>
                <th scope="col" className="border-b border-slate-800 px-3 py-2 font-medium text-right">Hist. USD</th>
                <th scope="col" className="border-b border-slate-800 px-3 py-2 font-medium">Tx Hash</th>
              </tr>
            </thead>
            <tbody className="font-mono [&>tr:not(:last-child)>td]:border-b [&>tr:not(:last-child)>td]:border-slate-800/70">
              {state.taxLedger.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center font-sans text-xs text-slate-400">
                    No tax or reward events recorded yet. Harvests, sweeps, pool deployments, and decommissions will appear here automatically.
                  </td>
                </tr>
              ) : (
                state.taxLedger.map((ev) => {
                  const safeMlAmount =
                    typeof ev.mlAmount === 'number' && Number.isFinite(ev.mlAmount)
                      ? ev.mlAmount
                      : 0;
                  const safeUsdValue =
                    typeof ev.usdValueAtEvent === 'number' && Number.isFinite(ev.usdValueAtEvent)
                      ? ev.usdValueAtEvent
                      : 0;
                  const safeTimestamp = typeof ev.timestamp === 'string' ? ev.timestamp : '';
                  const safeTxHash = typeof ev.txHash === 'string' ? ev.txHash : '';
                  return (
                  <tr key={ev.id} className="hover:bg-slate-800/30">
                    <td className="px-3 py-2 text-slate-400 whitespace-nowrap">
                      {safeTimestamp ? safeTimestamp.replace('T', ' ').slice(0, 19) : '—'}
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span
                        className={
                          ev.eventType === 'reward_harvest' || ev.eventType === 'reward_sweep'
                            ? 'text-emerald-300'
                            : ev.eventType === 'pool_creation'
                              ? 'text-sky-300'
                              : ev.eventType === 'delegation_stake'
                                ? 'text-violet-300'
                                : ev.eventType === 'delegation_unstake'
                                  ? 'text-amber-300'
                                  : ev.eventType === 'pool_decommission'
                                    ? 'text-rose-300'
                                    : 'text-slate-300'
                        }
                      >
                        {ev.eventType || 'event'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-slate-200 whitespace-nowrap">{ev.poolLabel || '—'}</td>
                    <td className="px-3 py-2 text-right text-white whitespace-nowrap">
                      {safeMlAmount.toLocaleString(undefined, { maximumFractionDigits: 2 })} {ev.unit || 'ML'}
                    </td>
                    <td className="px-3 py-2 text-right text-emerald-300 whitespace-nowrap">
                      {formatUsd(safeUsdValue)}
                    </td>
                    <td className="px-3 py-2 text-slate-400 whitespace-nowrap">
                      {safeTxHash ? `${safeTxHash.slice(0, 14)}…` : '—'}
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 7,200-Block (~10-Day) Unbonding Lock Tracker (Pools & Delegations) */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-rose-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Unbonding &amp; Unstaking Maturity Queue (Pools &amp; Delegations)
              </h2>
              <p className="text-xs text-slate-400">
                Live 7,200-block (~10-day) protocol maturity countdowns before decommissioned pool funds and withdrawn delegations become spendable.
              </p>
            </div>
          </div>
          <span className="font-mono text-xs text-slate-400">
            {totalTrackedUnbonding} Tracked
          </span>
        </div>

        <div
          id="unbonding-maturity-queue-window"
          tabIndex={0}
          role="region"
          aria-label="Unbonding and Unstaking Maturity Queue"
          className="ml-scroll-window ml-scroll-window--hints mt-3 max-h-80 overflow-y-auto rounded-lg border border-slate-800 bg-[#0b1120] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          {totalTrackedUnbonding === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-400">
              No pools or delegations are currently in the 7,200-block unbonding lock.
            </div>
          ) : (
            <div className="space-y-2.5 p-3">
              {unbondingPools.map((pool) => {
                const isSwept = pool.state === 'SWEPT_COMPLETE';
                const cd = formatUnbondingCountdown({
                  blocksRemaining: pool.unbondingBlocksRemaining,
                  totalBlocks: pool.unbondingTotalBlocks,
                  startHeight: pool.unbondingStartHeight,
                  currentHeight: activeBlockHeight,
                  blockTimeSeconds: observedBlockTimeSec,
                  elapsedSinceAnchorSec,
                  anchorMs: countdownAnchorMs,
                  nowMs: countdownNowMs,
                  isMaturedOverride: isSwept,
                });
                return (
                  <div
                    key={pool.id}
                    className="rounded-lg border border-slate-800/90 bg-[#111827] p-3.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                            isSwept
                              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                              : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                          }`}
                        >
                          POOL UNBONDING
                        </span>
                        <span className="font-semibold text-white">{pool.label}</span>
                        <span className="text-slate-600" aria-hidden="true">·</span>
                        <span className="font-mono text-slate-300 tabular-nums">
                          {formatMl(pool.pledgeMl + pool.compoundedPledgeRewardsMl, state.mode, 2)}
                        </span>
                        <span className="text-slate-600" aria-hidden="true">·</span>
                        <span className="font-mono text-amber-300">
                          Destination: {pool.coldDecommissionAddress}
                        </span>
                      </div>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          isSwept ? 'text-emerald-400' : 'text-rose-300'
                        }`}
                      >
                        {isSwept
                          ? 'Unlocked & Swept to Cold'
                          : cd.isMatured
                            ? 'Matured · Ready to Spend (0 blocks)'
                            : `${cd.etaShort} left · ${cd.remainingBlocks.toLocaleString()} of ${cd.totalBlocks.toLocaleString()} blocks left`}
                      </span>
                    </div>
                    <div
                      className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                      role="progressbar"
                      aria-label={`${pool.label} unbonding progress`}
                      aria-valuenow={Math.round(cd.progressPct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className={`h-full transition-all ${
                          isSwept ? 'bg-emerald-500' : 'bg-rose-500'
                        }`}
                        style={{ width: `${cd.progressPct}%` }}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-400 tabular-nums">
                      <span>
                        Pool: {pool.poolAddress.slice(0, 12)}…{pool.poolAddress.slice(-6)} · {cd.progressPct.toFixed(1)}% matured
                      </span>
                      <span>
                        {isSwept
                          ? 'Spendable in Cold Vault'
                          : `${cd.unlockHeight !== null ? `Unlock Block #${cd.unlockHeight.toLocaleString()}` : '7,200-block lock'}${cd.unlockDateLabel ? ` · Est. ${cd.unlockDateLabel}` : ''}`}
                      </span>
                    </div>
                  </div>
                );
              })}

              {unbondingDelegations.map((lk) => {
                const isMatured = lk.status === 'MATURED';
                const cd = formatUnbondingCountdown({
                  blocksRemaining: lk.blocksRemaining,
                  totalBlocks: lk.totalBlocks,
                  startHeight: lk.startHeight,
                  unlockHeight: lk.unlockHeight,
                  currentHeight: activeBlockHeight,
                  blockTimeSeconds: observedBlockTimeSec,
                  elapsedSinceAnchorSec: lk.pendingMempool ? 0 : elapsedSinceAnchorSec,
                  anchorMs: countdownAnchorMs,
                  nowMs: countdownNowMs,
                  isMaturedOverride: isMatured,
                  pendingMempool: lk.pendingMempool === true,
                });
                const kindBadgeLabel =
                  lk.kind === 'delegation_unstake'
                    ? 'DELEGATION UNSTAKING'
                    : lk.kind === 'pool_decommission'
                      ? 'POOL UNBONDING'
                      : 'DELEGATION HARVEST LOCK';
                return (
                  <div
                    key={lk.id}
                    className="rounded-lg border border-slate-800/90 bg-[#111827] p-3.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                            isMatured
                              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                              : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          {kindBadgeLabel}
                        </span>
                        <span className="font-semibold text-white">{lk.poolLabel}</span>
                        <span className="text-slate-600" aria-hidden="true">·</span>
                        <span className="font-mono text-slate-300 tabular-nums">
                          {formatMl(lk.amountMl, state.mode, 2)}
                        </span>
                        {lk.destinationAddress && (
                          <>
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <span className="font-mono text-sky-300">
                              Dest: {lk.destinationAddress.slice(0, 10)}…{lk.destinationAddress.slice(-6)}
                            </span>
                          </>
                        )}
                      </div>
                      <span
                        className={`font-mono font-semibold tabular-nums ${
                          isMatured ? 'text-emerald-400' : 'text-amber-300'
                        }`}
                      >
                        {isMatured || cd.isMatured
                          ? 'Matured · Spendable'
                          : lk.pendingMempool
                            ? `Mempool · ~${cd.etaShort} (${cd.totalBlocks.toLocaleString()} blocks)`
                            : `${cd.etaShort} left · ${cd.remainingBlocks.toLocaleString()} of ${cd.totalBlocks.toLocaleString()} blocks left`}
                      </span>
                    </div>
                    <div
                      className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
                      role="progressbar"
                      aria-label={`${lk.poolLabel} delegation unbonding progress`}
                      aria-valuenow={Math.round(cd.progressPct)}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className={`h-full transition-all ${
                          isMatured ? 'bg-emerald-500' : 'bg-amber-400'
                        }`}
                        style={{ width: `${cd.progressPct}%` }}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-400 tabular-nums">
                      <span>
                        {lk.delegationId
                          ? `Delegation: ${lk.delegationId.slice(0, 12)}…${lk.delegationId.slice(-6)}`
                          : `Pool: ${lk.poolId.slice(0, 12)}…`}
                        {lk.pendingMempool ? ' · Awaiting block confirmation' : ` · ${cd.progressPct.toFixed(1)}% matured`}
                      </span>
                      <span>
                        {isMatured
                          ? 'Unlocked at destination wallet'
                          : lk.pendingMempool
                            ? '7,200-block lock begins once confirmed'
                            : `${cd.unlockHeight !== null ? `Unlock Block #${cd.unlockHeight.toLocaleString()}` : '7,200-block lock'}${cd.unlockDateLabel ? ` · Est. ${cd.unlockDateLabel}` : ''}`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {exportError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-200"
        >
          {exportError}
        </div>
      )}

      {/* Filterable Autonomous RPC & Security Ledger */}
      <section className="rounded-xl border border-slate-800 bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-[#0b1120] p-1">
            {(
              [
                ['all', 'All Events'],
                ['lifecycle', 'Lifecycle'],
                ['rpc', 'Mintlayer RPC'],
                ['harvest', 'Harvests'],
                ['oversaturation', 'Oversaturation'],
                ['watchdog', 'System & Watchdog'],
                ['security', 'Security'],
              ] as [CategoryFilter, string][]
            ).map(([cat, label]) => (
              <button
                key={cat}
                type="button"
                onClick={() => setFilter(cat)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                  filter === cat
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter RPC method or pool..."
              className="w-full rounded-lg border border-slate-700 bg-[#0b1120] py-1.5 pr-3 pl-8 text-xs text-white focus:border-sky-500 focus:outline-none"
            />
          </div>
        </div>

        <div
          id="audit-rpc-log-window"
          tabIndex={0}
          role="region"
          aria-label="Autonomous RPC and Security Audit Log"
          className="ml-scroll-window ml-scroll-window--hints max-h-[460px] overflow-y-auto rounded-b-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          {filteredLogs.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              No audit events match the selected filter.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/70">
              {filteredLogs.map((log) => (
                <div key={log.id} className="px-5 py-3.5 text-xs hover:bg-slate-800/30">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`font-semibold ${
                          log.severity === 'success'
                            ? 'text-emerald-400'
                            : log.severity === 'warning'
                              ? 'text-amber-400'
                              : log.severity === 'critical'
                                ? 'text-rose-400'
                                : 'text-sky-300'
                        }`}
                      >
                        {log.summary}
                      </span>
                      {log.rpcMethod && (
                        <>
                          <span className="text-slate-600" aria-hidden="true">·</span>
                          <span className="font-mono text-[11px] text-slate-300">
                            {log.rpcMethod}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500">
                      Block #{log.blockHeight.toLocaleString()} ·{' '}
                      {new Date(log.timestamp).toLocaleTimeString()}
                    </div>
                  </div>
                  <p className="mt-1 break-all font-mono text-[11px] leading-relaxed text-slate-400">
                    {log.detail}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
