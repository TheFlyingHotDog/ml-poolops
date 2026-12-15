import { Clock, Download, FileSpreadsheet, FileText, Search } from 'lucide-react';
import { useState } from 'react';
import { api, downloadTextFile, formatBlocksToEta, formatMl, formatUsd } from '../lib/api';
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

  const unbondingPools = state.pools.filter(
    (p) => p.state === 'UNBONDING_LOCK' || p.state === 'SWEPT_COMPLETE'
  );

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

        <div className="mt-3 max-h-60 overflow-auto rounded-lg border border-slate-800 bg-[#0b1120]">
          <table className="w-full border-collapse text-left text-[11px]">
            <thead className="sticky top-0 bg-[#111827] text-slate-400">
              <tr className="border-b border-slate-800">
                <th className="px-3 py-2 font-medium">Timestamp (UTC)</th>
                <th className="px-3 py-2 font-medium">Event</th>
                <th className="px-3 py-2 font-medium">Pool / Source</th>
                <th className="px-3 py-2 font-medium text-right">Amount</th>
                <th className="px-3 py-2 font-medium text-right">Hist. USD</th>
                <th className="px-3 py-2 font-medium">Tx Hash</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 font-mono">
              {state.taxLedger.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center font-sans text-xs text-slate-400">
                    No tax or reward events recorded yet. Harvests, sweeps, pool deployments, and decommissions will appear here automatically.
                  </td>
                </tr>
              ) : (
                state.taxLedger.slice(0, 15).map((ev) => {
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

      {/* 7,200-Block (~10-Day) Unbonding Lock Tracker */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-rose-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Decommissioning &amp; 7,200-Block (~10-Day) Maturity Queue
              </h2>
              <p className="text-xs text-slate-400">
                Protocol maturity timelock before decommissioned pool funds become spendable at your Cold Decommission address.
              </p>
            </div>
          </div>
          <span className="font-mono text-xs text-slate-400">
            {unbondingPools.length} Tracked
          </span>
        </div>

        {unbondingPools.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-400">
            No pools are currently in the 7,200-block unbonding lock.
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            {unbondingPools.map((pool) => {
              const totalBlocks = Math.max(0, Number(pool.unbondingTotalBlocks) || 0);
              const remainingBlocks = Math.max(0, Number(pool.unbondingBlocksRemaining) || 0);
              const progressPct =
                pool.state === 'SWEPT_COMPLETE'
                  ? 100
                  : totalBlocks > 0
                    ? Math.min(100, Math.max(0, ((totalBlocks - remainingBlocks) / totalBlocks) * 100))
                    : 0;
              return (
                <div
                  key={pool.id}
                  className="rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-white">{pool.label}</span>
                      <span className="mx-2 text-slate-600" aria-hidden="true">·</span>
                      <span className="font-mono text-slate-300">
                        {formatMl(pool.pledgeMl + pool.compoundedPledgeRewardsMl, state.mode, 2)}
                      </span>
                      <span className="mx-2 text-slate-600" aria-hidden="true">·</span>
                      <span className="font-mono text-amber-300">
                        Destination: {pool.coldDecommissionAddress}
                      </span>
                    </div>
                    <span
                      className={`font-mono font-semibold ${
                        pool.state === 'SWEPT_COMPLETE' ? 'text-emerald-400' : 'text-rose-300'
                      }`}
                    >
                      {pool.state === 'SWEPT_COMPLETE'
                        ? 'Unlocked & Swept to Cold'
                        : `${remainingBlocks.toLocaleString()} / ${(totalBlocks > 0 ? totalBlocks : 7200).toLocaleString()} blocks (${formatBlocksToEta(remainingBlocks)})`}
                    </span>
                  </div>
                  <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full transition-all ${
                        pool.state === 'SWEPT_COMPLETE' ? 'bg-emerald-500' : 'bg-rose-500'
                      }`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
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

        <div className="max-h-[460px] divide-y divide-slate-800/70 overflow-y-auto">
          {filteredLogs.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              No audit events match the selected filter.
            </div>
          ) : (
            filteredLogs.map((log) => (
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
            ))
          )}
        </div>
      </section>
    </div>
  );
}
