import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileSpreadsheet,
  Layers,
  Network,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import { api, formatUsd } from '../lib/api';
import type { OrchestratorState } from '../shared/types';

interface StakingSafeguardsCardProps {
  state: OrchestratorState;
  onStateChange: (next: OrchestratorState) => void;
}

export function StakingSafeguardsCard({ state, onStateChange }: StakingSafeguardsCardProps) {
  const sg = state.safeguards;
  const uc = sg.utxoConsolidation;
  const pf = sg.peerFirewall;
  const cd = sg.clockDrift;
  const tax = sg.taxLedgerSummary;

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [confirmMainnetAction, setConfirmMainnetAction] = useState<
    null | 'utxo_now' | 'utxo_auto_enable'
  >(null);
  const isMainnet = state.mode === 'mainnet';

  const runAction = async (key: string, fn: () => Promise<void>) => {
    if (busyAction !== null) return;
    setBusyAction(key);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Action failed.',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const executeUtxoConsolidateNow = () =>
    runAction('utxo_now', async () => {
      const res = await api.triggerUtxoConsolidation();
      onStateChange(res.state);
      setFeedback({ type: res.ok ? 'ok' : 'err', text: res.message });
    });

  const executeToggleAutoConsolidate = (nextEnabled: boolean) =>
    runAction('utxo_toggle', async () => {
      const next = await api.updateSafeguardsConfig({
        autoConsolidateEnabled: nextEnabled,
      });
      onStateChange(next);
    });

  return (
    <section className="space-y-5 rounded-xl border border-slate-800 bg-[#111827] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-5 w-5 text-emerald-400" />
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              24/7 Production Staking Safeguards
            </h2>
            <p className="text-xs text-slate-400">
              Background UTXO consolidation, Windows Firewall &amp; peer monitoring, 6-hour PoS clock drift protection, and 1-click Tax CSV export.
            </p>
          </div>
        </div>

        <button
          type="button"
          data-help="tax_csv_export"
          disabled={busyAction !== null}
          onClick={() =>
            void runAction('tax_csv', async () => {
              await api.downloadTaxCsv();
              setFeedback({
                type: 'ok',
                text: `Exported ${tax.totalEvents} tax & reward records with historical USD values and tx hashes.`,
              });
            })
          }
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
        >
          <FileSpreadsheet className="h-3.5 w-3.5" />
          <span>
            {busyAction === 'tax_csv'
              ? 'Exporting CSV…'
              : `Export Tax & Reward CSV (${tax.totalEvents})`}
          </span>
        </button>
      </div>

      {feedback && (
        <div
          className={`rounded-lg border px-3.5 py-2 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* 3-Column Safeguards Grid */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* Safeguard 1: Background UTXO Consolidation */}
        <div
          data-help="utxo_consolidation"
          className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4"
        >
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-sky-400" />
                <h3 className="text-xs font-semibold text-white">Background UTXO Consolidation</h3>
              </div>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => {
                  const nextEnabled = !uc.autoConsolidateEnabled;
                  if (isMainnet && nextEnabled) {
                    setConfirmMainnetAction('utxo_auto_enable');
                    return;
                  }
                  void executeToggleAutoConsolidate(nextEnabled);
                }}
                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold disabled:opacity-50 ${
                  uc.autoConsolidateEnabled
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
                }`}
              >
                {uc.autoConsolidateEnabled ? 'AUTO: ON' : 'AUTO: OFF'}
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center font-mono text-[11px]">
              <div className="rounded border border-slate-800 bg-[#111827] px-2 py-1.5">
                <div className="text-slate-400">Small</div>
                <div
                  className={`text-sm font-bold ${
                    uc.spendableSmallUtxoCount >= uc.fragmentThresholdCount
                      ? 'text-amber-300'
                      : 'text-white'
                  }`}
                >
                  {uc.spendableSmallUtxoCount}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-2 py-1.5">
                <div className="text-slate-400">Clean</div>
                <div className="text-sm font-bold text-emerald-400">
                  {uc.spendableConsolidatedUtxoCount}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-2 py-1.5">
                <div className="text-slate-400">7.2k Locked</div>
                <div className="text-sm font-bold text-sky-300">
                  {uc.lockedUnbondingUtxoCount}
                </div>
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-400">{uc.statusSummary}</p>
            <div className="font-mono text-[10px] text-slate-500">
              Merged lifetime: {uc.totalUtxosMerged} UTXOs ({uc.totalConsolidationsRun} runs) · Low-fee
              est. {uc.estimatedFeeRateMlPerTx} {state.mode === 'simulation' ? 'simML' : 'ML'}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => {
                if (isMainnet) {
                  setConfirmMainnetAction('utxo_now');
                  return;
                }
                void executeUtxoConsolidateNow();
              }}
              className="flex-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-50"
            >
              {busyAction === 'utxo_now' ? 'Consolidating…' : 'Consolidate Now'}
            </button>
            <button
              type="button"
              disabled={busyAction !== null || state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() =>
                void runAction('utxo_drill', async () => {
                  const next = await api.triggerSafeguardDrill('fragmented_utxos');
                  onStateChange(next);
                })
              }
              className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 whitespace-nowrap hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Test Fragmentation
            </button>
          </div>
        </div>

        {/* Safeguard 2: Peer Count & Windows Firewall Readiness */}
        <div
          data-help="peer_firewall_readiness"
          className={`flex flex-col justify-between space-y-3 rounded-lg border p-4 ${
            pf.peerWarningActive
              ? 'border-amber-500/50 bg-amber-950/20'
              : 'border-slate-800 bg-[#0b1120]'
          }`}
        >
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Network
                  className={`h-4 w-4 ${pf.peerWarningActive ? 'text-amber-400' : 'text-emerald-400'}`}
                />
                <h3 className="text-xs font-semibold text-white">Peer Count &amp; Firewall Check</h3>
              </div>
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  pf.peerWarningActive
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                    : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                }`}
              >
                {pf.activePeerCount} Peers (min {pf.minHealthyPeers})
              </span>
            </div>

            <div className="space-y-1.5 rounded border border-slate-800 bg-[#111827] px-3 py-2 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Windows Installer Rule</span>
                <span className="inline-flex items-center gap-1 font-mono text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" />
                  <span>{pf.installerFirewallIncluded ? 'NSIS Included' : 'Manual'}</span>
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Target Binary &amp; Port</span>
                <span className="font-mono text-slate-200">node-daemon.exe · TCP {pf.p2pListenPort}</span>
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-400">
              {pf.warningMessage ||
                `Healthy P2P mesh (${pf.activePeerCount} active peers). Windows installer cleanly adds an allow rule for node-daemon.exe and removes it on uninstall.`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('fw_check', async () => {
                  const next = await api.verifyPeerFirewallNow();
                  onStateChange(next);
                  const pfNext = next.safeguards.peerFirewall;
                  setFeedback(
                    pfNext.peerWarningActive
                      ? {
                          type: 'err',
                          text:
                            pfNext.warningMessage ||
                            `Peer count is still low (${pfNext.activePeerCount} / ${pfNext.minHealthyPeers} min). Check Windows Firewall or VPN split tunneling.`,
                        }
                      : {
                          type: 'ok',
                          text: `Verified Windows Firewall rule and confirmed ${pfNext.activePeerCount} active peers.`,
                        }
                  );
                })
              }
              className="flex-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
            >
              Verify Firewall &amp; Peers
            </button>
            <button
              type="button"
              disabled={busyAction !== null || state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() =>
                void runAction('low_peer_drill', async () => {
                  const next = await api.triggerSafeguardDrill('low_peers');
                  onStateChange(next);
                })
              }
              className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 whitespace-nowrap hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Test &lt;4 Peers
            </button>
          </div>
        </div>

        {/* Safeguard 3: System Clock Drift Guard (Startup + Every 6h) */}
        <div
          data-help="clock_drift_guard"
          className={`flex flex-col justify-between space-y-3 rounded-lg border p-4 ${
            cd.alertActive
              ? 'border-rose-500/55 bg-rose-950/25'
              : 'border-slate-800 bg-[#0b1120]'
          }`}
        >
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {cd.alertActive ? (
                  <AlertTriangle className="h-4 w-4 text-rose-400" />
                ) : (
                  <Clock className="h-4 w-4 text-emerald-400" />
                )}
                <h3 className="text-xs font-semibold text-white">System Clock Drift Guard</h3>
              </div>
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  cd.alertActive
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                    : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                }`}
              >
                {cd.driftMs >= 0 ? '+' : ''}
                {cd.absDriftMs >= 1000
                  ? `${(cd.driftMs / 1000).toFixed(2)}s`
                  : `${cd.driftMs} ms`}
              </span>
            </div>

            <div className="space-y-1.5 rounded border border-slate-800 bg-[#111827] px-3 py-2 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">PoS Slot Tolerance</span>
                <span className="font-mono text-slate-200">&plusmn;2,000 ms (2.0s)</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Auto-Sync Schedule</span>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('clock_toggle', async () => {
                      const next = await api.updateSafeguardsConfig({
                        clockAutoSyncEnabled: !cd.autoSyncEnabled,
                      });
                      onStateChange(next);
                    })
                  }
                  className={`font-mono font-semibold disabled:opacity-50 ${
                    cd.autoSyncEnabled ? 'text-emerald-300' : 'text-slate-400'
                  }`}
                >
                  Startup + 6h ({cd.autoSyncEnabled ? 'Auto-Sync ON' : 'Alert Only'})
                </button>
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-400">{cd.plainEnglishSummary}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('clock_sync', async () => {
                  const res = await api.syncWindowsClockNow();
                  onStateChange(res.state);
                  setFeedback({ type: res.ok ? 'ok' : 'err', text: res.message });
                })
              }
              className={`flex-1 inline-flex items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-semibold whitespace-nowrap disabled:opacity-50 ${
                cd.alertActive
                  ? 'bg-rose-600 text-white hover:bg-rose-500'
                  : 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
              }`}
            >
              <RefreshCw
                className={`h-3 w-3 ${busyAction === 'clock_sync' ? 'animate-spin' : ''}`}
              />
              <span>Sync Clock Now</span>
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('clock_check', async () => {
                  const next = await api.checkClockDriftNow();
                  onStateChange(next);
                })
              }
              className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:opacity-50"
            >
              Check Now
            </button>
            <button
              type="button"
              disabled={busyAction !== null || state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() =>
                void runAction('clock_drill', async () => {
                  const next = await api.triggerSafeguardDrill('clock_drift');
                  onStateChange(next);
                })
              }
              className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 whitespace-nowrap hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Test &gt;2s Drift
            </button>
          </div>
        </div>
      </div>

      {/* Compact Tax & Accounting Readiness Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-[#0b1120] px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-300">
          <span className="font-semibold text-white">Tax &amp; Accounting Ledger:</span>
          <span className="font-mono text-[11px] text-emerald-300">
            {tax.harvestCount} harvests ({tax.totalTaxableRewardsMl.toLocaleString()}{' '}
            {state.mode === 'simulation' ? 'simML' : 'ML'} /{' '}
            {formatUsd(tax.totalTaxableRewardsUsd)} historical USD)
          </span>
          <span className="font-mono text-[11px] text-slate-400">
            {tax.sweepCount} sweeps · {tax.poolCreationCount} pool launches ·{' '}
            {tax.decommissionCount} decommissions
          </span>
        </div>
        <span className="font-mono text-[11px] text-slate-500">
          Includes UTC timestamps, historical USD &amp; tx hashes
        </span>
      </div>

      {/* Explicit Confirmation Modal: Live Mainnet UTXO Consolidation RPC */}
      {confirmMainnetAction && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  {confirmMainnetAction === 'utxo_now'
                    ? 'Confirm Live Mainnet UTXO Consolidation'
                    : 'Enable Automatic Live Mainnet UTXO Consolidation?'}
                </h3>
                <p className="leading-relaxed">
                  {confirmMainnetAction === 'utxo_now' ? (
                    <>
                      Broadcasts a live Mainnet self-send consolidation transaction from your
                      Account 0 hot wallet via <span className="font-mono text-sky-300">wallet-rpc-daemon</span>{' '}
                      to merge fragmented spendable UTXOs. Real Mainnet network fees apply;
                      7,200-block locked UTXOs are not touched.
                    </>
                  ) : (
                    <>
                      Enabling <strong className="text-emerald-300">AUTO: ON</strong> permits the
                      orchestrator to broadcast live Mainnet UTXO consolidation transactions
                      automatically whenever small spendable UTXOs reach{' '}
                      <span className="font-mono text-white">{uc.fragmentThresholdCount}</span>.
                    </>
                  )}
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px]">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Operating Mode</span>
                    <span className="font-semibold text-amber-300">LIVE MAINNET RPC</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Target Action</span>
                    <span className="text-white">
                      {confirmMainnetAction === 'utxo_now'
                        ? 'Consolidate Now (Self-Send UTXO Merge)'
                        : 'Enable Auto Background Consolidation'}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Small Spendable UTXOs</span>
                    <span className="text-sky-300">
                      {uc.spendableSmallUtxoCount} (threshold {uc.fragmentThresholdCount})
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Estimated Network Fee</span>
                    <span className="text-emerald-300">{uc.estimatedFeeRateMlPerTx} ML / tx</span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => setConfirmMainnetAction(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={async () => {
                  const target = confirmMainnetAction;
                  if (target === 'utxo_now') {
                    await executeUtxoConsolidateNow();
                  } else {
                    await executeToggleAutoConsolidate(true);
                  }
                  setConfirmMainnetAction(null);
                }}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
              >
                {busyAction !== null
                  ? 'Executing RPC…'
                  : confirmMainnetAction === 'utxo_now'
                    ? 'Confirm & Consolidate on Mainnet'
                    : 'Confirm Enable Auto-Consolidation'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
