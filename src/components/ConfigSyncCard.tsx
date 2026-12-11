import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  ExternalLink,
  Globe,
  RefreshCw,
  Server,
  Wallet,
} from 'lucide-react';
import { useState } from 'react';
import type { ConfigSyncState, DynamicDaemonEndpoint } from '../shared/types';

function getEndpointPresentation(ep: DynamicDaemonEndpoint): {
  isSynced: boolean;
  isOffline: boolean;
  label: string;
  toneClass: string;
} {
  if (ep.status === 'offline_port_free') {
    return {
      isSynced: false,
      isOffline: true,
      label: 'Offline (Port Free)',
      toneClass: 'text-amber-300',
    };
  }
  if (ep.status === 'not_running' || ep.daemonReachable === false) {
    return {
      isSynced: false,
      isOffline: true,
      label: 'Offline (Not Running)',
      toneClass: 'text-amber-300',
    };
  }
  if (ep.status === 'recovering') {
    return {
      isSynced: false,
      isOffline: false,
      label: 'Recovering',
      toneClass: 'text-amber-300',
    };
  }
  return {
    isSynced: true,
    isOffline: false,
    label: ep.status === 'reassigned' ? 'Auto-Rebound' : 'Synced',
    toneClass: 'text-emerald-400',
  };
}

const ML_POOLOPS_RELEASES_URL = 'https://github.com/TheFlyingHotDog/ml-poolops/releases';

interface ConfigSyncCardProps {
  configSync: ConfigSyncState;
  compact?: boolean;
  isMainnet?: boolean;
  onRedetectAndSync: () => Promise<void>;
  onOpenProtectionTab?: () => void;
}

export function ConfigSyncCard({
  configSync,
  compact = false,
  isMainnet = false,
  onRedetectAndSync,
  onOpenProtectionTab,
}: ConfigSyncCardProps) {
  const [syncing, setSyncing] = useState(false);

  const handleRedetect = async () => {
    setSyncing(true);
    try {
      await onRedetectAndSync();
    } finally {
      setSyncing(false);
    }
  };

  const nodeUi = getEndpointPresentation(configSync.nodeRpc);
  const walletUi = getEndpointPresentation(configSync.walletRpc);
  const anyDaemonOffline =
    configSync.overallState === 'offline' || nodeUi.isOffline || walletUi.isOffline;
  const indexerOk = configSync.indexer.status === 'healthy';
  const coreOk = configSync.coreUpdater.status === 'up_to_date';
  const overallOk = configSync.overallState === 'synced' && !anyDaemonOffline;

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="font-display text-base font-semibold text-white">
              Connection &amp; Config Sync
            </h2>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span
              className={`text-xs font-semibold ${
                overallOk ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {overallOk
                ? 'All Endpoints & Core Synced'
                : configSync.overallState === 'updating'
                  ? 'Checking & Syncing'
                  : anyDaemonOffline
                    ? 'Offline (Port Free — Daemon Not Running)'
                    : 'Attention / Failover Active'}
            </span>
          </div>
          <p className="text-xs leading-relaxed text-slate-400">
            Discovers local RPC ports and cookies every {configSync.discoveryIntervalSeconds}s, handles indexer failover, and monitors Mintlayer Core releases. Breaking Core, CLI, RPC, or API changes require an updated ML-PoolOps release from GitHub.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {compact && onOpenProtectionTab && (
            <button
              type="button"
              onClick={onOpenProtectionTab}
              className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-300 whitespace-nowrap hover:border-slate-500 hover:text-white"
            >
              Updates &amp; Compatibility
            </button>
          )}
          <button
            type="button"
            disabled={syncing}
            onClick={handleRedetect}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-1.5 text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Scanning…' : 'Re-Detect & Sync Settings'}</span>
          </button>
        </div>
      </div>

      {anyDaemonOffline && (
        <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-950/20 px-3.5 py-2.5 text-xs text-amber-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="leading-relaxed">
            <strong className="text-white">Local Mintlayer Daemons Not Running:</strong> One or more local RPC ports are free because{' '}
            <span className="font-mono text-amber-200">node-daemon.exe</span> /{' '}
            <span className="font-mono text-amber-200">wallet-rpc-daemon.exe</span> are not started yet. Start them via the exported{' '}
            <span className="font-mono text-amber-200">ml-poolops-watchdog.ps1</span> script (or manually using the Sync-Order Startup Monitor commands above), then click{' '}
            <strong className="text-white">Re-Detect &amp; Sync Settings</strong>.
          </div>
        </div>
      )}

      {/* 4-Column Plain-English Verification Grid */}
      <div className="mt-4 grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
        {/* 1. Node RPC */}
        <div
          className={`rounded-lg border bg-[#0b1120] p-3.5 text-xs ${
            nodeUi.isOffline ? 'border-amber-500/40' : 'border-slate-800'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Server className={`h-3.5 w-3.5 ${nodeUi.isSynced ? 'text-emerald-400' : 'text-amber-400'}`} />
              <span>Node RPC</span>
            </span>
            {nodeUi.isSynced ? (
              <span className={`inline-flex items-center gap-1 font-mono text-[11px] ${nodeUi.toneClass}`}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{nodeUi.label}</span>
              </span>
            ) : (
              <span className={`inline-flex items-center gap-1 font-mono text-[11px] ${nodeUi.toneClass}`}>
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>{nodeUi.label}</span>
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-slate-200">{configSync.nodeRpc.url}</div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.nodeRpc.plainEnglishNote}
          </p>
          <div className="mt-2 font-mono text-[10px] text-slate-500">
            {configSync.nodeRpc.authSource === 'none'
              ? 'Auth: None (daemon offline — start node-daemon.exe)'
              : `Auth: ${configSync.nodeRpc.cookieFileName} · ID:${configSync.nodeRpc.cookieFingerprint}`}
          </div>
        </div>

        {/* 2. Wallet RPC */}
        <div
          className={`rounded-lg border bg-[#0b1120] p-3.5 text-xs ${
            walletUi.isOffline ? 'border-amber-500/40' : 'border-slate-800'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Wallet className={`h-3.5 w-3.5 ${walletUi.isSynced ? 'text-sky-400' : 'text-amber-400'}`} />
              <span>Wallet RPC</span>
            </span>
            {walletUi.isSynced ? (
              <span className={`inline-flex items-center gap-1 font-mono text-[11px] ${walletUi.toneClass}`}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{walletUi.label}</span>
              </span>
            ) : (
              <span className={`inline-flex items-center gap-1 font-mono text-[11px] ${walletUi.toneClass}`}>
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>{walletUi.label}</span>
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-slate-200">{configSync.walletRpc.url}</div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.walletRpc.plainEnglishNote}
          </p>
          <div className="mt-2 font-mono text-[10px] text-slate-500">
            {configSync.walletRpc.authSource === 'none'
              ? 'Auth: None (daemon offline — start wallet-rpc-daemon.exe)'
              : `Auth: ${configSync.walletRpc.cookieFileName} · ID:${configSync.walletRpc.cookieFingerprint}`}
          </div>
        </div>

        {/* 3. Indexer API */}
        <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Globe className="h-3.5 w-3.5 text-sky-400" />
              <span>Indexer API</span>
            </span>
            {indexerOk ? (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>Verified ({configSync.indexer.activeApiVersion})</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>Local RPC Fallback</span>
              </span>
            )}
          </div>
          <div className="mt-1.5 truncate font-mono text-slate-200" title={configSync.indexer.activeUrl}>
            {configSync.indexer.activeUrl}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.indexer.tipFreshnessNote}
          </p>
        </div>

        {/* 4. Mintlayer Core Version */}
        <div
          data-help="core_compatibility_range"
          className="min-w-0 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-white">
              <Cpu className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span className="truncate">Mintlayer Core</span>
            </span>
            {configSync.coreUpdater.status === 'unsupported_newer_core' ||
            configSync.coreUpdater.coreCompatibility?.requiresPoolOpsUpdate ? (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-[11px] text-rose-400">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>App Update Needed</span>
              </span>
            ) : coreOk ? (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-[11px] text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span>Up to Date</span>
              </span>
            ) : configSync.coreUpdater.status === 'mandatory_hard_fork' ? (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-[11px] text-rose-400">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>Hard-Fork Update</span>
              </span>
            ) : (
              <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-mono text-[11px] text-amber-300">
                <RefreshCw className="h-3 w-3 shrink-0" />
                <span>
                  {configSync.coreUpdater.status === 'downloading_verifying'
                    ? 'Simulating…'
                    : configSync.coreUpdater.status === 'checking'
                      ? 'Checking…'
                      : 'Patch Available'}
                </span>
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-slate-200">
            Installed {configSync.coreUpdater.installedVersion}
            {!configSync.coreUpdater.installedVersionVerifiedFromDisk ? ' (tracked)' : ''} · Latest{' '}
            {configSync.coreUpdater.latestVersion}
          </div>
          <div className="mt-0.5 font-mono text-[10px] text-slate-500">
            Tested Range: {configSync.coreUpdater.supportedCoreRangeLabel || 'v1.5.x (>=1.5.0 <1.6.0)'}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.coreUpdater.releaseSummary}
          </p>
          {(configSync.coreUpdater.status === 'unsupported_newer_core' ||
            configSync.coreUpdater.coreCompatibility?.requiresPoolOpsUpdate) && (
            <div className="mt-2 rounded border border-rose-500/45 bg-rose-950/35 px-2 py-1.5 text-[11px] leading-snug text-rose-200">
              <div className="font-semibold">
                {configSync.coreUpdater.coreCompatibility?.headline ||
                  `Core ${configSync.coreUpdater.latestVersion} exceeds tested range`}
              </div>
              <div className="mt-0.5 opacity-90">
                Check <span className="font-mono">TheFlyingHotDog/ml-poolops</span> Releases for a compatible ML-PoolOps update before upgrading Core.
              </div>
            </div>
          )}
          {configSync.coreUpdater.daemonVersionSkewDetected &&
            configSync.coreUpdater.daemonVersionSkewWarning && (
              <div
                className={`mt-2 rounded border px-2 py-1.5 text-[11px] leading-snug ${
                  configSync.coreUpdater.daemonVersionSkewCritical
                    ? 'border-rose-500/45 bg-rose-950/35 text-rose-200'
                    : 'border-amber-500/40 bg-amber-950/25 text-amber-200'
                }`}
              >
                {configSync.coreUpdater.daemonVersionSkewWarning}
              </div>
            )}
          {!configSync.coreUpdater.daemonVersionSkewDetected &&
            isMainnet &&
            configSync.coreUpdater.v150UpgradeReadiness?.upgradeRequired && (
              <div
                className={`mt-2 rounded border px-2 py-1.5 text-[11px] leading-snug ${
                  configSync.coreUpdater.v150UpgradeReadiness.severity === 'critical'
                    ? 'border-rose-500/45 bg-rose-950/35 text-rose-200'
                    : 'border-amber-500/40 bg-amber-950/25 text-amber-200'
                }`}
              >
                <div className="font-semibold">
                  {configSync.coreUpdater.v150UpgradeReadiness.headline}
                  {configSync.coreUpdater.v150UpgradeReadiness.blocksRemaining !== null
                    ? ` (${configSync.coreUpdater.v150UpgradeReadiness.blocksRemaining.toLocaleString()} blocks left)`
                    : ''}
                </div>
                <div className="mt-0.5 opacity-90">
                  Upgrade node-daemon.exe &amp; wallet-rpc-daemon.exe together to v1.5.x, and check TheFlyingHotDog/ml-poolops Releases before upgrading to newer minor/major Core series.
                </div>
              </div>
            )}
          {(configSync.coreUpdater.status === 'routine_available' ||
            configSync.coreUpdater.status === 'mandatory_hard_fork' ||
            configSync.coreUpdater.status === 'unsupported_newer_core') && (
            <a
              href={
                configSync.coreUpdater.status === 'routine_available'
                  ? configSync.coreUpdater.releaseUrl ||
                    'https://github.com/mintlayer/mintlayer-core/releases'
                  : ML_POOLOPS_RELEASES_URL
              }
              target="_blank"
              rel="noopener noreferrer"
              className={`mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded px-2.5 py-1 text-[11px] font-semibold text-white ${
                configSync.coreUpdater.status === 'routine_available'
                  ? 'bg-emerald-600 hover:bg-emerald-500'
                  : 'bg-rose-600 hover:bg-rose-500'
              }`}
            >
              <span className="truncate">
                {configSync.coreUpdater.status === 'routine_available'
                  ? `View Core ${configSync.coreUpdater.latestVersion} Release`
                  : 'Check ML-PoolOps Releases'}
              </span>
              <ExternalLink className="h-3 w-3 shrink-0" />
            </a>
          )}
        </div>
      </div>

      {/* Expanded Endpoint Registry & Failover List (shown in full mode on PC & VPN Protection tab) */}
      {!compact && (
        <div className="mt-4 border-t border-slate-800 pt-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-200">
              Official Endpoint Registry &amp; Failover Order
            </span>
            <span className="font-mono text-[11px] text-slate-500">
              Data dir: {configSync.dataDirPath} · Last scan:{' '}
              {new Date(configSync.lastAutoDiscoveryAt).toLocaleTimeString()}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Endpoint</th>
                  <th className="px-3 py-2 font-medium">URL</th>
                  <th className="px-3 py-2 font-medium">Schema</th>
                  <th className="px-3 py-2 text-right font-medium">Latency</th>
                  <th className="py-2 pl-3 text-right font-medium">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {configSync.indexer.registry.map((ep) => (
                  <tr key={ep.id}>
                    <td className="py-2.5 pr-3 text-slate-200">{ep.label}</td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-300">{ep.url}</td>
                    <td className="px-3 py-2.5 font-mono text-[11px] text-slate-400">
                      {ep.schemaCompatible ? 'Compatible' : 'Not matched'}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[11px] text-slate-400">
                      {ep.latencyMs !== null ? `${ep.latencyMs} ms` : '—'}
                    </td>
                    <td className="py-2.5 pl-3 text-right font-mono text-[11px]">
                      <span
                        className={
                          ep.status === 'active'
                            ? 'font-semibold text-emerald-400'
                            : ep.status === 'standby'
                              ? 'text-slate-400'
                              : 'text-amber-400'
                        }
                      >
                        {ep.status === 'active'
                          ? 'Active'
                          : ep.status === 'standby'
                            ? 'Standby'
                            : ep.status === 'degraded'
                              ? 'Degraded'
                              : 'Unreachable'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
