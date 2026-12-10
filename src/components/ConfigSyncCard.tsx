import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Globe,
  RefreshCw,
  Server,
  Wallet,
} from 'lucide-react';
import { useState } from 'react';
import type { ConfigSyncState } from '../shared/types';

interface ConfigSyncCardProps {
  configSync: ConfigSyncState;
  compact?: boolean;
  isMainnet?: boolean;
  onRedetectAndSync: () => Promise<void>;
  onApplyCoreUpdate: () => Promise<void>;
  onOpenProtectionTab?: () => void;
}

export function ConfigSyncCard({
  configSync,
  compact = false,
  isMainnet = false,
  onRedetectAndSync,
  onApplyCoreUpdate,
  onOpenProtectionTab,
}: ConfigSyncCardProps) {
  const [syncing, setSyncing] = useState(false);
  const [applyingCore, setApplyingCore] = useState(false);

  const handleRedetect = async () => {
    setSyncing(true);
    try {
      await onRedetectAndSync();
    } finally {
      setSyncing(false);
    }
  };

  const nodeOk = configSync.nodeRpc.status !== 'recovering';
  const walletOk = configSync.walletRpc.status !== 'recovering';
  const indexerOk = configSync.indexer.status === 'healthy';
  const coreOk = configSync.coreUpdater.status === 'up_to_date';
  const overallOk = configSync.overallState === 'synced';

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3.5">
        <div className="space-y-0.5">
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
              {configSync.overallState === 'synced'
                ? 'All Endpoints & Core Synced'
                : configSync.overallState === 'updating'
                  ? 'Updating & Verifying'
                  : 'Attention / Failover Active'}
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Automatically discovers local RPC ports &amp; cookies every {configSync.discoveryIntervalSeconds}s, validates Mintlayer APIs, and monitors official RBB Lab releases — no manual .env editing required.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {compact && onOpenProtectionTab && (
            <button
              type="button"
              onClick={onOpenProtectionTab}
              className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-300 whitespace-nowrap hover:border-slate-500 hover:text-white"
            >
              Manage Auto-Updater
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

      {/* 4-Column Plain-English Verification Grid */}
      <div className="mt-4 grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-4">
        {/* 1. Node RPC */}
        <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Server className="h-3.5 w-3.5 text-emerald-400" />
              <span>Node RPC</span>
            </span>
            {nodeOk ? (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{configSync.nodeRpc.status === 'reassigned' ? 'Auto-Rebound' : 'Synced'}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>Recovering</span>
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-slate-200">{configSync.nodeRpc.url}</div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.nodeRpc.plainEnglishNote}
          </p>
          <div className="mt-2 font-mono text-[10px] text-slate-500">
            Auth: {configSync.nodeRpc.cookieFileName} · ID:{configSync.nodeRpc.cookieFingerprint}
          </div>
        </div>

        {/* 2. Wallet RPC */}
        <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Wallet className="h-3.5 w-3.5 text-sky-400" />
              <span>Wallet RPC</span>
            </span>
            {walletOk ? (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{configSync.walletRpc.status === 'reassigned' ? 'Auto-Rebound' : 'Synced'}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>Recovering</span>
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-slate-200">{configSync.walletRpc.url}</div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.walletRpc.plainEnglishNote}
          </p>
          <div className="mt-2 font-mono text-[10px] text-slate-500">
            Auth: {configSync.walletRpc.cookieFileName} · ID:{configSync.walletRpc.cookieFingerprint}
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
        <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-white">
              <Cpu className="h-3.5 w-3.5 text-emerald-400" />
              <span>Mintlayer Core</span>
            </span>
            {coreOk ? (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>Up to Date</span>
              </span>
            ) : configSync.coreUpdater.status === 'mandatory_hard_fork' ? (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-rose-400">
                <AlertTriangle className="h-3.5 w-3.5" />
                <span>Hard-Fork Update</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-amber-300">
                <RefreshCw className="h-3 w-3" />
                <span>{configSync.coreUpdater.status === 'downloading_verifying' ? 'Installing…' : 'Update Ready'}</span>
              </span>
            )}
          </div>
          <div className="mt-1.5 font-mono text-slate-200">
            Installed {configSync.coreUpdater.installedVersion} · Latest {configSync.coreUpdater.latestVersion}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
            {configSync.coreUpdater.releaseSummary}
          </p>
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
                  Upgrade node-daemon.exe &amp; wallet-rpc-daemon.exe together to v1.5.0+.
                </div>
              </div>
            )}
          {(configSync.coreUpdater.status === 'routine_available' ||
            configSync.coreUpdater.status === 'mandatory_hard_fork') && (
            <button
              type="button"
              disabled={applyingCore || isMainnet}
              title={
                isMainnet
                  ? 'Simulated core binary swap is locked while Live Mainnet is active'
                  : undefined
              }
              onClick={async () => {
                if (applyingCore || isMainnet) return;
                setApplyingCore(true);
                try {
                  await onApplyCoreUpdate();
                } finally {
                  setApplyingCore(false);
                }
              }}
              className={`mt-2 w-full rounded px-2.5 py-1 text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45 ${
                configSync.coreUpdater.status === 'mandatory_hard_fork'
                  ? 'bg-rose-600 hover:bg-rose-500'
                  : 'bg-emerald-600 hover:bg-emerald-500'
              }`}
            >
              {applyingCore
                ? 'Installing…'
                : isMainnet
                  ? `Update ${configSync.coreUpdater.latestVersion} (Install Officially)`
                  : `Install ${configSync.coreUpdater.latestVersion} Now`}
            </button>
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
