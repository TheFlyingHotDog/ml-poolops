import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Loader2,
  Play,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type {
  OrchestratorState,
  SmokeTestCheckResult,
  SmokeTestReport,
} from '../shared/types';

interface SmokeTestRunnerCardProps {
  state: OrchestratorState;
  onStateChange: (next: OrchestratorState) => void;
}

const DEFAULT_SMOKE_CHECKLIST: Array<{
  id: string;
  title: string;
  description: string;
}> = [
  {
    id: 'loopback-isolated-storage',
    title: 'Loopback (127.0.0.1) & Isolated Storage Check',
    description:
      'Verifies %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ is strictly outside the app directory and local RPC stays bound to 127.0.0.1.',
  },
  {
    id: 'zero-personal-data-scan',
    title: 'Zero-Personal-Data Shareability Scan',
    description:
      'Confirms zero .mlvault files, wallet DBs, .env secrets, RPC cookies, or personal addresses exist inside the project tree.',
  },
  {
    id: 'vault-crypto-integrity',
    title: 'Local Vault Cryptographic Integrity Check',
    description:
      'Validates AES-256-GCM authTag, SHA-256 checksum, Windows DPAPI protection, and zero plaintext seed files on disk.',
  },
  {
    id: 'watchdog-resilience-drills',
    title: 'Watchdog Resilience Drills (Windows Reboot & Any-VPN Drop)',
    description:
      'Exercises Windows reboot recovery and vendor-neutral VPN drop loopback preservation, then restores healthy watchdog state.',
  },
  {
    id: 'config-sync-hard-fork-drills',
    title: 'Config-Sync & Hard-Fork Drills (Port Conflict, Indexer Failover, Hard Fork)',
    description:
      'Verifies automatic 127.0.0.1 port conflict rebinding, local RPC indexer failover, and mandatory hard-fork alerting.',
  },
  {
    id: 'core-update-rollback-drills',
    title: 'Core Update & Auto-Rollback Drills (Swap, Health Rollback, SHA-256 Mismatch)',
    description:
      'Verifies staged binary swap, instant auto-rollback on failed health check, and SHA-256 mismatch rejection.',
  },
  {
    id: 'safeguards-and-resource-guard',
    title: 'Safeguard Drills (UTXO, Low Peers, Clock Drift) & Low-Disk Brake',
    description:
      'Tests fragmented UTXO consolidation, <4 low-peer alert/recovery, >2s clock-drift detection, and <5 GB SSD emergency brake.',
  },
  {
    id: 'mainnet-gate-readiness',
    title: 'Mainnet Gate Readiness Check (Addresses, .mlvault Backup & Spot-Check)',
    description:
      'Reports whether Main Wallet & Cold Decommission mtc1... addresses, .mlvault export, and 2-word + SHA-256 spot-check are complete.',
  },
];

const WINDOWS_VERIFIER_CMD =
  'powershell -ExecutionPolicy Bypass -File scripts\\verify-poolops.ps1';

export function SmokeTestRunnerCard({
  state,
  onStateChange,
}: SmokeTestRunnerCardProps) {
  const [running, setRunning] = useState(false);
  const [activeStepIndex, setActiveStepIndex] = useState<number>(-1);
  const [revealedCount, setRevealedCount] = useState<number>(
    state.lastSmokeTestReport ? state.lastSmokeTestReport.checks.length : 0
  );
  const [localReport, setLocalReport] = useState<SmokeTestReport | null>(
    state.lastSmokeTestReport
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const progressTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const revealTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const isSimulation = state.mode === 'simulation';

  // Keep synced if external state receives a newer smoke-test report
  useEffect(() => {
    if (!running && state.lastSmokeTestReport) {
      setLocalReport(state.lastSmokeTestReport);
      setRevealedCount(state.lastSmokeTestReport.checks.length);
    }
  }, [running, state.lastSmokeTestReport]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (progressTimerRef.current !== null) {
        clearInterval(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      if (revealTimerRef.current !== null) {
        clearInterval(revealTimerRef.current);
        revealTimerRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const clearTimers = () => {
    if (progressTimerRef.current !== null) {
      clearInterval(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    if (revealTimerRef.current !== null) {
      clearInterval(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  };

  const handleRunSmokeTest = async () => {
    if (!isSimulation || running) return;
    clearTimers();
    setErrorMsg(null);
    setLocalReport(null);
    setRevealedCount(0);
    setActiveStepIndex(0);
    setRunning(true);

    // Animate step-by-step progress while backend executes all 8 checks
    progressTimerRef.current = setInterval(() => {
      setActiveStepIndex((prev) =>
        prev < DEFAULT_SMOKE_CHECKLIST.length - 1 ? prev + 1 : prev
      );
    }, 110);

    try {
      const res = await api.runAutomatedSmokeTest();
      if (!mountedRef.current) return;

      if (progressTimerRef.current !== null) {
        clearInterval(progressTimerRef.current);
        progressTimerRef.current = null;
      }

      setLocalReport(res.report);
      onStateChange(res.state);

      // Tick each returned check off smoothly in real time (~70ms per check)
      const total = res.report.checks.length;
      let cursor = 0;
      setRevealedCount(0);
      setActiveStepIndex(0);

      revealTimerRef.current = setInterval(() => {
        if (!mountedRef.current) {
          clearTimers();
          return;
        }
        cursor += 1;
        setRevealedCount(cursor);
        if (cursor >= total) {
          if (revealTimerRef.current !== null) {
            clearInterval(revealTimerRef.current);
            revealTimerRef.current = null;
          }
          setActiveStepIndex(-1);
          setRunning(false);
        } else {
          setActiveStepIndex(cursor);
        }
      }, 70);
    } catch (err) {
      clearTimers();
      if (!mountedRef.current) return;
      setActiveStepIndex(-1);
      setRunning(false);
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Automated smoke-test suite failed to execute.'
      );
    }
  };

  const handleCopyCommand = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(WINDOWS_VERIFIER_CMD);
      }
      setCopiedCmd(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopiedCmd(false);
        }
        copyTimerRef.current = null;
      }, 2200);
    } catch {
      // Clipboard may be blocked in restricted iframe contexts; keep command selectable in UI.
    }
  };

  const report = localReport;
  const totalChecks = report ? report.checks.length : DEFAULT_SMOKE_CHECKLIST.length;
  const completedInProgress = report
    ? Math.min(revealedCount, totalChecks)
    : Math.max(0, activeStepIndex);
  const progressPct = running
    ? Math.min(100, Math.round((completedInProgress / totalChecks) * 100))
    : report
      ? 100
      : 0;

  return (
    <section
      data-help="smoke_test_runner"
      className="rounded-xl border border-emerald-500/30 bg-[#111827] p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-emerald-400" />
            <h2 className="font-display text-base font-semibold text-white">
              1-Click Pre-Flight &amp; Automated Smoke-Test Runner
            </h2>
            <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-slate-300">
              8 Checks · Simulation-Only
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Automatically verifies storage isolation, zero-personal-data shareability, vault cryptography, Windows reboot &amp; any-VPN drop drills, config-sync/hard-fork recovery, core update rollback, staking safeguards, and Mainnet readiness in one click—then restores clean Simulation defaults.
          </p>
        </div>

        <button
          type="button"
          disabled={!isSimulation || running}
          onClick={handleRunSmokeTest}
          className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shadow-sm transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {running ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Running Smoke Tests ({completedInProgress}/{totalChecks})…</span>
            </>
          ) : (
            <>
              <Play className="h-3.5 w-3.5" />
              <span>Run Automated Smoke-Test Checklist</span>
            </>
          )}
        </button>
      </div>

      {/* Mainnet Safety Lock Notice */}
      {!isSimulation && (
        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <span className="font-semibold text-amber-100">
              Live Mainnet Safety Lock Active:
            </span>{' '}
            The automated smoke-test runner only executes in{' '}
            <span className="font-semibold">Simulation Mode</span> (blocked with HTTP 409 in Mainnet) so live staking pools and funds are never touched.
          </div>
        </div>
      )}

      {/* Error Banner */}
      {errorMsg && (
        <div
          role="alert"
          className="mt-4 flex items-start gap-2.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200"
        >
          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Live Progress Bar & Summary Strip */}
      {(running || report) && (
        <div className="mt-4 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {running ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-sky-300">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Executing pre-flight &amp; resilience suite…
                </span>
              ) : report?.ok ? (
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  {report.mainnetReady
                    ? 'All 8/8 Checks Passed — Ready for Mainnet'
                    : `Automated Checks Passed (${report.passedCount}/${report.totalCount}) · ${report.awaitingUserCount} Mainnet Gate Awaiting User`}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 font-semibold text-rose-300">
                  <XCircle className="h-4 w-4 text-rose-400" />
                  {report?.failedCount} Check(s) Failed
                </span>
              )}
            </div>

            {report && !running && (
              <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-slate-400">
                <span className="text-emerald-400">{report.passedCount} pass</span>
                {report.awaitingUserCount > 0 && (
                  <span className="text-amber-400">
                    {report.awaitingUserCount} awaiting user
                  </span>
                )}
                {report.failedCount > 0 && (
                  <span className="text-rose-400">{report.failedCount} fail</span>
                )}
                <span>· {report.totalDurationMs} ms</span>
                <span>· {new Date(report.ranAt).toLocaleTimeString()}</span>
              </div>
            )}
          </div>

          <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full transition-all duration-150 ${
                !running && report && !report.ok
                  ? 'bg-rose-500'
                  : 'bg-emerald-500'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {report && !running && (
            <p className="mt-2 text-[11px] text-slate-400">{report.summary}</p>
          )}
        </div>
      )}

      {/* 8-Point Checklist Grid */}
      <div className="mt-4 space-y-2">
        {DEFAULT_SMOKE_CHECKLIST.map((item, idx) => {
          const result: SmokeTestCheckResult | undefined =
            report && idx < revealedCount
              ? report.checks.find((c) => c.id === item.id) ?? report.checks[idx]
              : undefined;
          const isCurrentlyRunning = running && activeStepIndex === idx && !result;

          let rowBorder = 'border-slate-800/90';
          let badgeText = 'READY';
          let badgeClasses = 'bg-slate-800 text-slate-400';

          if (isCurrentlyRunning) {
            rowBorder = 'border-sky-500/40';
            badgeText = 'RUNNING';
            badgeClasses = 'bg-sky-500/15 text-sky-300';
          } else if (result) {
            if (result.status === 'pass') {
              rowBorder = 'border-emerald-500/30';
              badgeText = 'PASS';
              badgeClasses = 'bg-emerald-500/15 text-emerald-300';
            } else if (result.status === 'awaiting_user') {
              rowBorder = 'border-amber-500/35';
              badgeText = 'AWAITING USER';
              badgeClasses = 'bg-amber-500/15 text-amber-300';
            } else {
              rowBorder = 'border-rose-500/40';
              badgeText = 'FAIL';
              badgeClasses = 'bg-rose-500/15 text-rose-300';
            }
          }

          return (
            <div
              key={item.id}
              className={`flex items-start justify-between gap-3 rounded-lg border ${rowBorder} bg-[#0b1120] px-3.5 py-2.5 transition-colors`}
            >
              <div className="flex min-w-0 items-start gap-2.5">
                <div className="mt-0.5 shrink-0">
                  {isCurrentlyRunning ? (
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                  ) : result?.status === 'pass' ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : result?.status === 'awaiting_user' ? (
                    <Clock className="h-4 w-4 text-amber-400" />
                  ) : result?.status === 'fail' ? (
                    <XCircle className="h-4 w-4 text-rose-400" />
                  ) : (
                    <span className="flex h-4 w-4 items-center justify-center rounded-full border border-slate-700 font-mono text-[10px] text-slate-500">
                      {idx + 1}
                    </span>
                  )}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-medium text-slate-100">
                    {result?.title ?? item.title}
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">
                    {result ? result.detail : item.description}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {result && (
                  <span className="font-mono text-[10px] tabular-nums text-slate-500">
                    {result.durationMs} ms
                  </span>
                )}
                <span
                  className={`rounded px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wide whitespace-nowrap ${badgeClasses}`}
                >
                  {badgeText}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Windows 11 OS-Level PowerShell Verifier Bar */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#0b1120] px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Terminal className="h-4 w-4 shrink-0 text-sky-400" />
          <div className="min-w-0">
            <div className="text-[11px] font-semibold text-slate-200">
              Windows 11 OS-Level Installer, Firewall &amp; Isolation Verifier
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400 select-all">
              {WINDOWS_VERIFIER_CMD}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={handleCopyCommand}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-[11px] font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700"
        >
          {copiedCmd ? (
            <>
              <Check className="h-3.5 w-3.5 text-emerald-400" />
              <span className="text-emerald-300">Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>Copy PowerShell Command</span>
            </>
          )}
        </button>
      </div>
    </section>
  );
}
