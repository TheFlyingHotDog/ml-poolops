import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Layers,
  Network,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { useState } from 'react';
import { api } from '../lib/api';
import { writeClipboardTextSafe } from '../lib/clipboard';
import type {
  ClockMeasurementMethod,
  DefenderExclusionStatus,
  FirewallRuleStatus,
  FirewallVerificationMethod,
  OrchestratorState,
} from '../shared/types';

interface StakingSafeguardsCardProps {
  state: OrchestratorState;
  onStateChange: (next: OrchestratorState) => void;
}

function getFirewallRuleBadge(status: FirewallRuleStatus): {
  label: string;
  toneClass: string;
  isVerified: boolean;
  isCritical: boolean;
} {
  switch (status) {
    case 'verified':
      return {
        label: 'Verified Allow Rule',
        toneClass: 'text-emerald-300',
        isVerified: true,
        isCritical: false,
      };
    case 'block_rule_detected':
      return {
        label: 'BLOCK Rule Detected',
        toneClass: 'text-rose-400',
        isVerified: false,
        isCritical: true,
      };
    case 'configured_by_installer':
      return {
        label: 'Installer Rule (Unverified)',
        toneClass: 'text-amber-300',
        isVerified: false,
        isCritical: false,
      };
    case 'needs_check':
      return {
        label: 'Needs Check',
        toneClass: 'text-amber-300',
        isVerified: false,
        isCritical: false,
      };
    case 'unverified':
    default:
      return {
        label: 'Unverified',
        toneClass: 'text-amber-300',
        isVerified: false,
        isCritical: false,
      };
  }
}

function formatFirewallMethod(method?: FirewallVerificationMethod): string {
  if (method === 'powershell_netfirewall') return 'PowerShell NetFirewall';
  if (method === 'netsh') return 'netsh';
  return 'Unverified';
}

function formatClockMethod(method?: ClockMeasurementMethod): string {
  switch (method) {
    case 'sntp':
      return 'SNTP (UDP 123)';
    case 'w32tm_stripchart':
      return 'w32tm /stripchart';
    case 'https_date':
      return 'HTTPS Date';
    case 'unmeasured':
    default:
      return 'Unmeasured';
  }
}

function getDefenderBadge(status?: DefenderExclusionStatus): {
  label: string;
  badgeClass: string;
} {
  if (status === 'verified') {
    return {
      label: 'Verified',
      badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (status === 'not_excluded') {
    return {
      label: 'Not Excluded',
      badgeClass: 'border-amber-500/45 bg-amber-500/15 text-amber-200',
    };
  }
  return {
    label: 'Unverified — run elevated helper',
    badgeClass: 'border-slate-600/70 bg-slate-800/80 text-slate-300',
  };
}

export function StakingSafeguardsCard({ state, onStateChange }: StakingSafeguardsCardProps) {
  const sg = state.safeguards;
  const uc = sg.utxoConsolidation;
  const pf = sg.peerFirewall;
  const cd = sg.clockDrift;
  const exposure = state.hostExposureAudit ?? sg.hostExposure ?? null;

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'ok' | 'info' | 'warn' | 'err';
    text: string;
  } | null>(null);
  const [confirmMainnetAction, setConfirmMainnetAction] = useState<
    null | 'utxo_now' | 'utxo_auto_enable'
  >(null);
  const [clockSyncRemediation, setClockSyncRemediation] = useState<{
    message: string;
    command: string;
  } | null>(null);
  const [copiedRemediation, setCopiedRemediation] = useState(false);

  const isMainnet = state.mode === 'mainnet';
  const isManagedByWalletDaemon =
    Boolean(uc.managedByWalletDaemon || uc.status === 'managed_by_wallet_daemon') || isMainnet;

  const fwBadge = getFirewallRuleBadge(pf.firewallRuleStatus);
  const defenderBadge = getDefenderBadge(exposure?.defenderExclusionStatus);
  const exposedSockets = exposure?.exposedRpcSockets ?? [];
  const hasExposedRpc = exposedSockets.length > 0;
  const exposureProbeFailed = Boolean(exposure?.probeError);
  const isPublicProfile = exposure?.activeNetworkProfile === 'Public';

  const clockIsUnknown = cd.status === 'unknown';
  const clockIsCritical = cd.alertActive || cd.status === 'warning_drift_exceeded';
  const clockIsAmber = !clockIsCritical && cd.status === 'amber_drift_warning';
  const activeRemediationCommand =
    clockSyncRemediation?.command ||
    (cd.requiresElevationForResync || cd.lastResyncError
      ? cd.remediationCommand || cd.windowsSyncCommand || 'w32tm /resync /force'
      : null);
  const activeRemediationMessage =
    clockSyncRemediation?.message ||
    (cd.requiresElevationForResync || cd.lastResyncError ? cd.lastResyncError || null : null);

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
      if (isManagedByWalletDaemon || res.managedByWalletDaemon) {
        setFeedback({
          type: 'info',
          text:
            res.message ||
            'Mainnet UTXO management is handled natively by wallet-rpc-daemon; no separate consolidation transaction was broadcast.',
        });
        return;
      }
      setFeedback({ type: res.ok ? 'ok' : 'err', text: res.message });
    });

  const executeToggleAutoConsolidate = (nextEnabled: boolean) =>
    runAction('utxo_toggle', async () => {
      const next = await api.updateSafeguardsConfig({
        autoConsolidateEnabled: nextEnabled,
      });
      onStateChange(next);
    });

  const handleCopyRemediation = async (command: string) => {
    const res = await writeClipboardTextSafe(command, { sensitive: false });
    if (res.ok) {
      setCopiedRemediation(true);
      window.setTimeout(() => setCopiedRemediation(false), 2000);
    }
  };

  const lockedUnbondingPools =
    uc.lockedUnbondingPoolCount ?? uc.poolCount ?? uc.lockedUnbondingUtxoCount;

  return (
    <section className="space-y-5 rounded-xl border border-slate-800 bg-[#111827] p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-5 w-5 text-emerald-400" />
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              24/7 Production Staking Safeguards &amp; Host Exposure Audit
            </h2>
            <p className="text-xs text-slate-400">
              Honest UTXO management status, async Windows Firewall &amp; peer refresh, SNTP millisecond clock drift protection, and local RPC/Defender exposure audit.
            </p>
          </div>
        </div>
      </div>

      {feedback && (
        <div
          className={`rounded-lg border px-3.5 py-2 text-xs ${
            feedback.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : feedback.type === 'info'
                ? 'border-slate-600/70 bg-slate-800/70 text-slate-200'
                : feedback.type === 'warn'
                  ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* 3-Column Safeguards Grid */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* Safeguard 1: UTXO Consolidation (Honest Mainnet vs Simulation Sandbox) */}
        <div
          data-help="utxo_consolidation"
          className="flex flex-col justify-between space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4"
        >
          {isManagedByWalletDaemon ? (
            <>
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-sky-400" />
                    <h3 className="text-xs font-semibold text-white">
                      UTXO &amp; Coin Selection (Mainnet)
                    </h3>
                  </div>
                  <span className="rounded-md border border-slate-700 bg-slate-800/90 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-200">
                    Managed by wallet-rpc-daemon
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-center font-mono text-[11px]">
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                    <div className="text-slate-400">Spendable UTXOs</div>
                    <div className="mt-0.5 text-xs font-semibold text-slate-200">
                      {uc.utxoCount !== null && uc.utxoCount !== undefined
                        ? uc.utxoCount
                        : 'Daemon-Managed'}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                    <div className="text-slate-400">Unbonding Pools (7.2k)</div>
                    <div className="mt-0.5 text-sm font-bold text-sky-300">
                      {lockedUnbondingPools}
                    </div>
                  </div>
                </div>

                <p className="text-[11px] leading-relaxed text-slate-300">
                  On Live Mainnet, <span className="font-mono text-sky-300">wallet-rpc-daemon</span>{' '}
                  natively manages UTXO coin selection and change outputs. Automated UTXO consolidation controls apply only to Simulation Mode and never broadcast separate Mainnet merge transactions.
                </p>
                {typeof uc.poolCount === 'number' && (
                  <div className="font-mono text-[10px] text-slate-500">
                    Tracked Mainnet Pools: {uc.poolCount} · 7,200-block unbonding locks are protocol-protected.
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void executeUtxoConsolidateNow()}
                  className="flex-1 rounded-md border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700/80 disabled:opacity-50"
                >
                  {busyAction === 'utxo_now'
                    ? 'Checking…'
                    : 'Check Mainnet UTXO Status (Daemon-Managed)'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Layers className="h-4 w-4 text-sky-400" />
                    <h3 className="text-xs font-semibold text-white">
                      Background UTXO Consolidation (Sim)
                    </h3>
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
                    <div className="text-slate-400">Unbonding</div>
                    <div className="text-sm font-bold text-sky-300">
                      {lockedUnbondingPools}
                    </div>
                  </div>
                </div>

                <p className="text-[11px] leading-relaxed text-slate-400">{uc.statusSummary}</p>
                <div className="font-mono text-[10px] text-slate-500">
                  Simulated merged: {uc.totalUtxosMerged} UTXOs ({uc.totalConsolidationsRun} runs) ·
                  Low-fee est. {uc.estimatedFeeRateMlPerTx} simML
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
                  {busyAction === 'utxo_now' ? 'Consolidating…' : 'Consolidate Now (Sim)'}
                </button>
              </div>
            </>
          )}
        </div>

        {/* Safeguard 2: Peer Count & Windows Firewall Readiness */}
        <div
          data-help="peer_firewall_readiness"
          className={`flex flex-col justify-between space-y-3 rounded-lg border p-4 ${
            fwBadge.isCritical
              ? 'border-rose-500/55 bg-rose-950/25'
              : pf.peerWarningActive || pf.publicProfileWarning || !fwBadge.isVerified
                ? 'border-amber-500/45 bg-amber-950/15'
                : 'border-slate-800 bg-[#0b1120]'
          }`}
        >
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Network
                  className={`h-4 w-4 ${
                    fwBadge.isCritical
                      ? 'text-rose-400'
                      : pf.peerWarningActive
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                  }`}
                />
                <h3 className="text-xs font-semibold text-white">Peer Count &amp; Firewall Check</h3>
              </div>
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  pf.peerCountStale
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                    : pf.peerWarningActive
                      ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                      : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                }`}
              >
                {pf.activePeerCount} Peers (min {pf.minHealthyPeers})
                {pf.peerCountStale ? ' · Stale' : ''}
              </span>
            </div>

            <div className="space-y-1.5 rounded border border-slate-800 bg-[#111827] px-3 py-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Windows Firewall Rule</span>
                <span className={`inline-flex items-center gap-1 font-mono font-semibold ${fwBadge.toneClass}`}>
                  {fwBadge.isVerified ? (
                    <CheckCircle2 className="h-3 w-3 shrink-0" />
                  ) : (
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                  )}
                  <span>{fwBadge.label}</span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Target Binary &amp; Port</span>
                <span className="font-mono text-slate-200">
                  node-daemon.exe · TCP {pf.p2pListenPort}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[10px]">
                <span className="text-slate-500">Verification Method</span>
                <span className="font-mono text-slate-300">
                  {formatFirewallMethod(pf.verificationMethod)}
                  {pf.profiles && pf.profiles.length > 0 ? ` · ${pf.profiles.join(', ')}` : ''}
                </span>
              </div>
            </div>

            {pf.publicProfileWarning && (
              <div className="flex items-start gap-2 rounded border border-amber-500/45 bg-amber-950/35 px-2.5 py-2 text-[11px] text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>
                  Active network interface is marked <strong className="text-white">Public</strong>.
                  Windows Firewall rules scoped to Private/Domain will not apply until you switch to Private or allow the Public profile.
                </span>
              </div>
            )}

            {pf.peerCountError && (
              <div className="rounded border border-amber-500/35 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-200">
                Peer RPC probe warning: {pf.peerCountError}
              </div>
            )}

            <p className="text-[11px] leading-relaxed text-slate-400">
              {pf.warningMessage ||
                (fwBadge.isVerified
                  ? `Healthy P2P mesh (${pf.activePeerCount} active peers) with verified Windows Defender Firewall allow rule for node-daemon.exe.`
                  : `P2P mesh reports ${pf.activePeerCount} active peers; click Refresh Peer & Firewall Check to verify the live Windows Firewall allow rule.`)}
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
                  if (pfNext.firewallRuleStatus === 'block_rule_detected') {
                    setFeedback({
                      type: 'err',
                      text:
                        pfNext.warningMessage ||
                        'Windows Firewall BLOCK rule detected for node-daemon.exe. Remove or disable the conflicting block rule.',
                    });
                  } else if (pfNext.peerWarningActive) {
                    setFeedback({
                      type: 'warn',
                      text:
                        pfNext.warningMessage ||
                        `Peer count is low (${pfNext.activePeerCount} / ${pfNext.minHealthyPeers} min). Check Windows Firewall or VPN split tunneling.`,
                    });
                  } else if (pfNext.firewallRuleStatus !== 'verified') {
                    setFeedback({
                      type: 'warn',
                      text: `Refreshed live peers (${pfNext.activePeerCount} active), but Windows Firewall allow rule is currently "${getFirewallRuleBadge(pfNext.firewallRuleStatus).label}"${pfNext.publicProfileWarning ? ' (Public network profile active)' : ''}.`,
                    });
                  } else {
                    setFeedback({
                      type: 'ok',
                      text: `Verified Windows Firewall allow rule (${formatFirewallMethod(pfNext.verificationMethod)}) and confirmed ${pfNext.activePeerCount} active peers.`,
                    });
                  }
                })
              }
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${busyAction === 'fw_check' ? 'animate-spin' : ''}`} />
              <span>
                {busyAction === 'fw_check' ? 'Refreshing…' : 'Refresh Peer & Firewall Check'}
              </span>
            </button>
          </div>
        </div>

        {/* Safeguard 3: System Clock Drift Guard (SNTP / w32tm Millisecond Check) */}
        <div
          data-help="clock_drift_guard"
          className={`flex flex-col justify-between space-y-3 rounded-lg border p-4 ${
            clockIsCritical
              ? 'border-rose-500/55 bg-rose-950/25'
              : clockIsAmber || clockIsUnknown
                ? 'border-amber-500/45 bg-amber-950/15'
                : 'border-slate-800 bg-[#0b1120]'
          }`}
        >
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {clockIsCritical ? (
                  <AlertTriangle className="h-4 w-4 text-rose-400" />
                ) : clockIsAmber || clockIsUnknown ? (
                  <AlertTriangle className="h-4 w-4 text-amber-400" />
                ) : (
                  <Clock className="h-4 w-4 text-emerald-400" />
                )}
                <h3 className="text-xs font-semibold text-white">System Clock Drift Guard</h3>
              </div>
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  clockIsCritical
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                    : clockIsAmber || clockIsUnknown
                      ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                      : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                }`}
              >
                {clockIsUnknown
                  ? 'Unmeasured / Offline'
                  : cd.status === 'syncing'
                    ? 'Syncing…'
                    : `${cd.driftMs >= 0 ? '+' : ''}${
                        cd.absDriftMs >= 1000
                          ? `${(cd.driftMs / 1000).toFixed(2)}s`
                          : `${cd.driftMs} ms`
                      }`}
              </span>
            </div>

            <div className="space-y-1.5 rounded border border-slate-800 bg-[#111827] px-3 py-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Thresholds</span>
                <span className="font-mono text-slate-200">
                  Warn &gt;{cd.amberWarningThresholdMs ?? 500} ms · Crit &gt;
                  {cd.maxAllowedDriftMs.toLocaleString()} ms
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Method · W32Time</span>
                <span className="font-mono text-slate-200">
                  {formatClockMethod(cd.measurementMethod)} ·{' '}
                  <span
                    className={
                      cd.w32TimeServiceStatus === 'running'
                        ? 'text-emerald-300'
                        : cd.w32TimeServiceStatus === 'stopped'
                          ? 'text-rose-300'
                          : 'text-amber-300'
                    }
                  >
                    {cd.w32TimeServiceStatus === 'running'
                      ? 'Running'
                      : cd.w32TimeServiceStatus === 'stopped'
                        ? 'Stopped'
                        : 'Unknown'}
                  </span>
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Auto-Sync Policy</span>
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
                  {cd.autoSyncEnabled ? 'Auto-Sync ON' : 'Alert Only'}
                </button>
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-400">{cd.plainEnglishSummary}</p>

            {activeRemediationCommand && (
              <div className="space-y-1.5 rounded border border-amber-500/45 bg-amber-950/30 p-2.5 text-[11px] text-amber-100">
                <div className="font-semibold text-amber-200">
                  Elevated Windows Time Sync Required
                </div>
                {activeRemediationMessage && (
                  <p className="text-amber-200/90">{activeRemediationMessage}</p>
                )}
                <div className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#070b12] px-2 py-1.5 font-mono text-[10px] text-slate-200">
                  <span className="break-all">{activeRemediationCommand}</span>
                  <button
                    type="button"
                    onClick={() => void handleCopyRemediation(activeRemediationCommand)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200 hover:bg-amber-500/25"
                  >
                    {copiedRemediation ? (
                      <>
                        <Check className="h-3 w-3" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('clock_sync', async () => {
                  const res = await api.syncWindowsClockNow();
                  onStateChange(res.state);
                  if (!res.ok || res.requiresElevation) {
                    const cmd =
                      res.remediationCommand ||
                      res.state.safeguards.clockDrift.remediationCommand ||
                      res.state.safeguards.clockDrift.windowsSyncCommand ||
                      'w32tm /resync /force';
                    setClockSyncRemediation({
                      message:
                        res.message ||
                        'Windows Time resync requires an elevated (Administrator) prompt or Windows Date & Time Settings.',
                      command: cmd,
                    });
                    setFeedback({
                      type: res.requiresElevation ? 'warn' : 'err',
                      text: res.message,
                    });
                  } else {
                    setClockSyncRemediation(null);
                    setFeedback({ type: 'ok', text: res.message });
                  }
                })
              }
              className={`flex-1 inline-flex items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-semibold whitespace-nowrap disabled:opacity-50 ${
                clockIsCritical
                  ? 'bg-rose-600 text-white hover:bg-rose-500'
                  : 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
              }`}
            >
              <RefreshCw
                className={`h-3 w-3 ${busyAction === 'clock_sync' ? 'animate-spin' : ''}`}
              />
              <span>{busyAction === 'clock_sync' ? 'Syncing…' : 'Sync Clock Now'}</span>
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                void runAction('clock_check', async () => {
                  const next = await api.checkClockDriftNow();
                  onStateChange(next);
                  const nextCd = next.safeguards.clockDrift;
                  setFeedback(
                    nextCd.status === 'unknown'
                      ? {
                          type: 'warn',
                          text: 'Clock drift could not be measured (offline or NTP blocked).',
                        }
                      : nextCd.alertActive
                        ? {
                            type: 'err',
                            text: `Clock drift exceeded limit (${nextCd.driftMs >= 0 ? '+' : ''}${nextCd.driftMs} ms via ${formatClockMethod(nextCd.measurementMethod)}).`,
                          }
                        : nextCd.status === 'amber_drift_warning'
                          ? {
                              type: 'warn',
                              text: `Clock drift warning (${nextCd.driftMs >= 0 ? '+' : ''}${nextCd.driftMs} ms via ${formatClockMethod(nextCd.measurementMethod)}).`,
                            }
                          : {
                              type: 'ok',
                              text: `Clock drift healthy (${nextCd.driftMs >= 0 ? '+' : ''}${nextCd.driftMs} ms via ${formatClockMethod(nextCd.measurementMethod)}).`,
                            }
                  );
                })
              }
              className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:opacity-50"
            >
              {busyAction === 'clock_check' ? 'Checking…' : 'Check Now'}
            </button>
          </div>
        </div>
      </div>

      {/* Host Exposure Audit Section (Tier 1 #7: RPC Listeners, Network Profile, Defender Exclusion) */}
      <div
        data-help="host_exposure_audit"
        className={`space-y-3 rounded-lg border p-4 ${
          hasExposedRpc
            ? 'border-rose-500/60 bg-rose-950/30'
            : exposureProbeFailed || isPublicProfile
              ? 'border-amber-500/45 bg-amber-950/15'
              : 'border-slate-800 bg-[#0b1120]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {hasExposedRpc ? (
              <ShieldAlert className="h-4 w-4 text-rose-400" />
            ) : (
              <ShieldCheck className="h-4 w-4 text-sky-400" />
            )}
            <div>
              <h3 className="text-xs font-semibold text-white">
                Host Exposure Audit — Non-Loopback RPC, Network Profile &amp; Windows Defender
              </h3>
              <p className="text-[11px] text-slate-400">
                Read-only host check verifying Mintlayer RPC sockets stay strictly on 127.0.0.1, checking active Windows network profile, and honestly verifying Defender exclusions.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() =>
              void runAction('exposure_audit', async () => {
                const res = await api.runHostExposureAudit();
                onStateChange(res.state);
                if (res.audit.exposedRpcSockets.length > 0) {
                  setFeedback({
                    type: 'err',
                    text: `CRITICAL: Detected ${res.audit.exposedRpcSockets.length} non-loopback Mintlayer RPC listener(s). Rebind RPC strictly to 127.0.0.1 immediately.`,
                  });
                } else if (res.audit.probeError) {
                  setFeedback({
                    type: 'warn',
                    text: `Probe Failed — Unverified: ${res.audit.probeError}`,
                  });
                } else if (res.audit.activeNetworkProfile === 'Public') {
                  setFeedback({
                    type: 'warn',
                    text: 'No exposed RPC sockets detected, but the active Windows network profile is Public.',
                  });
                } else if (res.audit.defenderExclusionStatus !== 'verified') {
                  setFeedback({
                    type: 'info',
                    text: `Host exposure audit complete: 0 non-loopback RPC sockets · Network profile: ${res.audit.activeNetworkProfile} · Defender exclusion: ${getDefenderBadge(res.audit.defenderExclusionStatus).label}.`,
                  });
                } else {
                  setFeedback({
                    type: 'ok',
                    text: 'Host exposure audit clean: RPC sockets strictly loopback, network profile verified, and Defender chain exclusion confirmed.',
                  });
                }
              })
            }
            className="inline-flex items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-[11px] font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${busyAction === 'exposure_audit' ? 'animate-spin' : ''}`}
            />
            <span>{busyAction === 'exposure_audit' ? 'Auditing…' : 'Run Exposure Audit'}</span>
          </button>
        </div>

        {hasExposedRpc && (
          <div className="rounded-lg border border-rose-500/60 bg-rose-950/50 p-3 text-xs text-rose-100">
            <div className="flex items-center gap-2 font-semibold text-white">
              <ShieldAlert className="h-4 w-4 text-rose-400" />
              <span>
                CRITICAL: Non-Loopback Mintlayer RPC Socket Detected ({exposedSockets.length})
              </span>
            </div>
            <p className="mt-1 text-[11px] text-rose-200">
              Your Mintlayer node or wallet RPC is listening on a non-loopback interface. Reconfigure launch flags to bind strictly to{' '}
              <span className="font-mono text-white">127.0.0.1</span> immediately.
            </p>
            <ul className="mt-2 space-y-1 font-mono text-[11px] text-rose-200">
              {exposedSockets.map((sock) => (
                <li key={`${sock.processName}-${sock.pid}-${sock.localAddress}-${sock.localPort}`}>
                  • {sock.processName} (PID {sock.pid}) listening on {sock.localAddress}:
                  {sock.localPort}
                </li>
              ))}
            </ul>
          </div>
        )}

        {exposureProbeFailed && exposure?.probeError && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/45 bg-amber-950/30 p-3 text-xs text-amber-100">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div className="font-semibold text-white">
                Host Exposure Probe Failed — Unverified
              </div>
              <p className="mt-0.5 text-[11px] text-amber-200/90">{exposure.probeError}</p>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {/* Exposed RPC Socket Tile */}
          <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">RPC Socket Binding</span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  hasExposedRpc
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                    : exposureProbeFailed
                      ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                      : exposure?.lastCheckedAt
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800 text-slate-300'
                }`}
              >
                {hasExposedRpc
                  ? `CRITICAL (${exposedSockets.length} Exposed)`
                  : exposureProbeFailed
                    ? 'Probe Failed — Unverified'
                    : exposure?.lastCheckedAt
                      ? 'Loopback Only'
                      : 'Not Yet Checked'}
              </span>
            </div>
            <p className="mt-1 text-[10px] text-slate-400">
              {hasExposedRpc
                ? 'Non-loopback RPC listener detected on host.'
                : exposureProbeFailed
                  ? exposure?.probeError || 'Host socket audit probe failed; RPC binding is unverified.'
                  : exposure?.lastCheckedAt
                    ? 'Zero non-loopback node-daemon / wallet-rpc-daemon RPC sockets detected.'
                    : 'Run Exposure Audit to scan active listening sockets.'}
            </p>
          </div>

          {/* Active Network Profile Tile */}
          <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Active Network Profile</span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  isPublicProfile
                    ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                    : exposure?.activeNetworkProfile === 'Private' ||
                        exposure?.activeNetworkProfile === 'DomainAuthenticated'
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                }`}
              >
                {exposure?.activeNetworkProfile || 'Unknown'}
              </span>
            </div>
            <p className="mt-1 text-[10px] text-slate-400">
              {isPublicProfile
                ? 'Warning: Public profile disables Private/Domain firewall rules (common on VPN adapters).'
                : exposure?.activeNetworkAdapterName
                  ? `Adapter: ${exposure.activeNetworkAdapterName}`
                  : 'Inspects Windows Get-NetConnectionProfile NetworkCategory.'}
            </p>
          </div>

          {/* Windows Defender Exclusion Tile */}
          <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2.5 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-slate-400">Defender Exclusion</span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${defenderBadge.badgeClass}`}
              >
                {defenderBadge.label}
              </span>
            </div>
            <p className="mt-1 text-[10px] leading-relaxed text-slate-400">
              {exposure?.defenderExclusionDetail ||
                'Reading Windows Defender ExclusionPath requires elevation or audited read access; never assumed green.'}
            </p>
          </div>
        </div>

        {(exposure?.lastCheckedAt || exposure?.probeError) && (
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
            <span>
              {exposure.lastCheckedAt
                ? `Last exposure audit: ${new Date(exposure.lastCheckedAt).toLocaleTimeString()}`
                : 'Not yet audited'}
              {exposure.defenderCheckedPath ? ` · Path: ${exposure.defenderCheckedPath}` : ''}
            </span>
          </div>
        )}
      </div>

      {/* Guarded Confirmation Modal (Only reachable if live non-daemon-managed UTXO RPC is ever enabled) */}
      {!isManagedByWalletDaemon && isMainnet && confirmMainnetAction && (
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
                  {confirmMainnetAction === 'utxo_now'
                    ? 'Confirms a UTXO consolidation request via wallet-rpc-daemon.'
                    : 'Confirms enabling automatic UTXO consolidation.'}
                </p>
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
                {busyAction !== null ? 'Executing…' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
