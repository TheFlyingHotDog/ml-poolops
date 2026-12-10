import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { StartupControllerState, WalletRpcAuthMode } from '../shared/types';

interface StartupControllerCardProps {
  controller: StartupControllerState;
  isMainnet?: boolean;
  compact?: boolean;
  onRetryDownload: () => Promise<void>;
  onGracefulRestart: () => Promise<void>;
  onSetAuthMode: (mode: WalletRpcAuthMode) => Promise<void>;
  onSimulateHashMismatch: () => Promise<void>;
  onSimulateNodeCrash: () => Promise<void>;
}

export function StartupControllerCard({
  controller,
  isMainnet = false,
  compact = false,
  onRetryDownload,
  onGracefulRestart,
  onSetAuthMode,
  onSimulateHashMismatch,
  onSimulateNodeCrash,
}: StartupControllerCardProps) {
  const isError = controller.phase === 'error_hash_mismatch';
  const isBusy =
    controller.phase === 'verifying_binaries' ||
    controller.phase === 'syncing_node' ||
    controller.phase === 'syncing_wallet' ||
    controller.phase === 'shutting_down' ||
    controller.phase === 'recovering_node_crash';

  const mainnetHeaderStatus = isMainnet
    ? isError
      ? { label: 'SHA-256 Verification Failed', tone: 'text-rose-400' }
      : controller.stakingPhase.verifiedActive
        ? { label: 'staking_status: "Staking"', tone: 'text-emerald-400' }
        : !controller.nodePhase.running && !controller.walletPhase.running
          ? { label: 'Daemons Offline', tone: 'text-amber-300' }
          : !controller.nodePhase.running
            ? { label: 'Node Daemon Offline', tone: 'text-amber-300' }
            : !controller.nodePhase.syncedToTip
              ? {
                  label: `Syncing Node (${Math.round(controller.nodePhase.syncProgressPct)}%)`,
                  tone: 'text-amber-300',
                }
              : !controller.walletPhase.running
                ? { label: 'Wallet Daemon Offline', tone: 'text-amber-300' }
                : !controller.walletPhase.walletLoaded
                  ? { label: 'Node Synced · Wallet Not Loaded', tone: 'text-amber-300' }
                  : !controller.walletPhase.walletSynced
                    ? { label: 'Syncing Wallet', tone: 'text-amber-300' }
                    : { label: 'Wallet Connected · Awaiting Staking', tone: 'text-amber-300' }
    : isError
      ? { label: 'Simulated: SHA-256 Verification Failed', tone: 'text-rose-400' }
      : controller.stakingPhase.verifiedActive
        ? { label: 'Simulated: Staking Active', tone: 'text-emerald-400' }
        : {
            label: `Simulated: ${controller.phase.replace(/_/g, ' ')}`,
            tone: isBusy ? 'text-amber-300' : 'text-emerald-400',
          };

  return (
    <section
      className={`rounded-xl border p-5 ${
        isError
          ? 'border-rose-500/45 bg-rose-950/20'
          : isBusy
            ? 'border-amber-500/40 bg-[#111827]'
            : 'border-slate-800 bg-[#111827]'
      }`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-base font-semibold text-white">
              Sync-Order Startup Monitor &amp; Watchdog Script Config
            </h2>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className={`font-mono text-xs font-semibold ${mainnetHeaderStatus.tone}`}>
              {mainnetHeaderStatus.label}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-slate-400">{controller.statusHeadline}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isError && !isMainnet ? (
            <button
              type="button"
              onClick={() => void onRetryDownload()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Simulate Retry Download</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={isBusy || isMainnet}
              title={
                isMainnet
                  ? 'Live daemon restarts are managed externally by ml-poolops-watchdog.ps1 or manually (wallet-rpc-daemon first, then node-daemon) so the app never interrupts live block signing unexpectedly.'
                  : 'Run a Simulation Mode drill stopping wallet-rpc-daemon first, then node-daemon, and relaunching in sync order'
              }
              onClick={() => void onGracefulRestart()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <RotateCcw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
              <span>
                {isMainnet
                  ? 'Graceful Restart (Disabled on Mainnet)'
                  : 'Simulate Graceful Restart (Wallet -> Node)'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Plain-English SHA-256 Hash Mismatch Error Banner with Retry Download */}
      {isError && controller.binaryInstaller.errorMessage && (
        <div className="mt-4 flex flex-wrap items-start justify-between gap-4 rounded-lg border border-rose-500/40 bg-rose-950/35 p-4 text-xs text-rose-100">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div className="space-y-1">
              <div className="font-semibold text-white">
                Unverified Binary Execution Blocked (Corrupted Archive Deleted)
              </div>
              <p className="leading-relaxed text-rose-200">
                {controller.binaryInstaller.errorMessage}
              </p>
              {controller.binaryInstaller.expectedSha256 && (
                <div className="font-mono text-[11px] text-rose-300">
                  Expected SHA-256: {controller.binaryInstaller.expectedSha256.slice(0, 20)}… ·
                  Actual: {controller.binaryInstaller.actualSha256?.slice(0, 20) || 'N/A'}…
                </div>
              )}
            </div>
          </div>
          {!isMainnet && (
            <button
              type="button"
              onClick={() => void onRetryDownload()}
              className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
            >
              Simulate Retry Download
            </button>
          )}
        </div>
      )}

      {/* 4-Step Plain-English Sync-Order Progress Stepper */}
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {controller.steps.map((s) => {
          const cardTone =
            s.status === 'completed'
              ? 'border-emerald-500/35 bg-emerald-950/15'
              : s.status === 'active'
                ? 'border-amber-500/45 bg-amber-950/20'
                : s.status === 'error'
                  ? 'border-rose-500/45 bg-rose-950/25'
                  : 'border-slate-800 bg-[#0b1120]';

          return (
            <div key={s.step} className={`rounded-lg border p-3.5 text-xs ${cardTone}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-white">{s.label}</span>
                {s.status === 'completed' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                ) : s.status === 'active' ? (
                  <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-amber-300" />
                ) : s.status === 'error' ? (
                  <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                ) : (
                  <span className="font-mono text-[10px] text-slate-500">Queued</span>
                )}
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-300">{s.detail}</p>
            </div>
          );
        })}
      </div>

      {/* Expanded Deterministic Sync-Order & Auth Rule Telemetry (shown in PC & VPN Protection tab) */}
      {!compact && (
        <div className="mt-5 space-y-4 border-t border-slate-800 pt-4 text-xs">
          {/* Binary Installer + Mutually Exclusive Auth Mode Selector */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="min-w-0 space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-white">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>Managed Windows Binary Layout</span>
                </span>
                <span className="shrink-0 font-mono text-[11px] text-emerald-400">
                  {controller.binaryInstaller.version}
                </span>
              </div>
              <div className="space-y-1 font-mono text-[11px] text-slate-300">
                <div className="truncate">Folder: {controller.binaryInstaller.targetDir}</div>
                <div className="truncate">Archive: {controller.binaryInstaller.archiveName}</div>
                <div className="truncate">
                  SHA-256:{' '}
                  {isMainnet
                    ? controller.binaryInstaller.verificationStatus === 'verified' &&
                      controller.binaryInstaller.actualSha256
                      ? `${controller.binaryInstaller.actualSha256.slice(0, 24)}…`
                      : 'Verify externally via updater script or Get-FileHash'
                    : controller.binaryInstaller.expectedSha256
                      ? `${controller.binaryInstaller.expectedSha256.slice(0, 24)}… (Simulated)`
                      : 'Pending (Simulated)'}
                </div>
                <div className="truncate text-slate-400">
                  Binaries:{' '}
                  {controller.binaryInstaller.extractedBinaries.length > 0
                    ? `${controller.binaryInstaller.extractedBinaries.join(', ')}${isMainnet ? '' : ' (Simulated)'}`
                    : isMainnet
                      ? 'Not detected on disk yet — install official Core ZIP'
                      : 'Blocked (awaiting simulated retry)'}
                </div>
              </div>
            </div>

            <div className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  Wallet RPC Authentication Mode (Strictly Non-Conflicting)
                </span>
                <div className="inline-flex rounded-md border border-slate-700 bg-[#111827] p-0.5">
                  <button
                    type="button"
                    onClick={() => void onSetAuthMode('cookie_file')}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap ${
                      controller.walletPhase.authMode === 'cookie_file'
                        ? 'bg-emerald-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Cookie File (Default)
                  </button>
                  <button
                    type="button"
                    onClick={() => void onSetAuthMode('user_pass')}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap ${
                      controller.walletPhase.authMode === 'user_pass'
                        ? 'bg-sky-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    User / Password
                  </button>
                </div>
              </div>
              <p className="text-[11px] leading-relaxed text-slate-400">
                Configures the generated <span className="font-mono text-slate-300">ml-poolops-watchdog.ps1</span> launcher script and CLI preview below (ML-PoolOps does not spawn live daemons directly from the UI). Uses either cookie-file flags OR username/password flags — never both simultaneously. Omits{' '}
                <span className="font-mono text-slate-300">--start-staking-for-account</span> on CLI launch and triggers{' '}
                <span className="font-mono text-emerald-300">staking_start</span> RPC only after both node and wallet reach 100% sync.
              </p>
            </div>
          </div>

          {/* Sanitized Phase 1 & Phase 2 Launch Command Previews */}
          <div className="space-y-2 rounded-lg border border-slate-800 bg-[#070b12] p-3.5 font-mono text-[11px]">
            <div className="text-slate-400">
              Phase 1 (node-daemon mainnet — must hit 100% sync before Phase 2):
            </div>
            <div className="break-all text-emerald-300">{controller.nodePhase.cliPreview}</div>
            <div className="pt-1.5 text-slate-400">
              Phase 2 (wallet-rpc-daemon mainnet — launched after node 100% sync):
            </div>
            <div className="break-all text-sky-300">{controller.walletPhase.cliPreview}</div>
          </div>

          {/* Graceful Shutdown Order & Crash/Hash-Failure Verification Drills */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="text-[11px] text-slate-400">
              Shutdown Order Rule:{' '}
              <span className="font-medium text-slate-200">
                wallet-rpc-daemon stops cleanly first -&gt; node-daemon stops second
              </span>
              {controller.lastShutdownOrder.nodeStoppedSecondAt && (
                <span className="ml-2 font-mono text-emerald-400">
                  (Verified flush at{' '}
                  {new Date(controller.lastShutdownOrder.nodeStoppedSecondAt).toLocaleTimeString()})
                </span>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isMainnet}
                title={isMainnet ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
                onClick={() => void onSimulateNodeCrash()}
                className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 whitespace-nowrap hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Simulate Node Crash Recovery
              </button>
              <button
                type="button"
                disabled={isMainnet}
                title={isMainnet ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
                onClick={() => void onSimulateHashMismatch()}
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Simulate SHA-256 Hash Abort
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
