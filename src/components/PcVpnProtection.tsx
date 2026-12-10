import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Download,
  Laptop,
  Play,
  Power,
  RefreshCw,
  Shield,
  Wifi,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, downloadTextFile } from '../lib/api';
import type { OrchestratorState, WalletRpcAuthMode } from '../shared/types';
import { ConfigSyncCard } from './ConfigSyncCard';
import { FullStackUpdateCard, type UpdateDrillType } from './FullStackUpdateCard';
import { NoviceTerm } from './NoviceTerm';
import {
  PcResourceGuardCard,
  type ResourceGuardDrillType,
} from './PcResourceGuardCard';
import { SmokeTestRunnerCard } from './SmokeTestRunnerCard';
import { StartupControllerCard } from './StartupControllerCard';
import { StakingSafeguardsCard } from './StakingSafeguardsCard';
import { WindowsDesktopCard } from './WindowsDesktopCard';

interface PcVpnProtectionProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onStateChange: (next: OrchestratorState) => void;
  onUpdateWatchdog: (partial: Partial<OrchestratorState['watchdogConfig']>) => Promise<void>;
  onTriggerDrill: (drill: 'windows_reboot' | 'vpn_drop' | 'expressvpn_drop') => Promise<void>;
  onRedetectConfigSync: () => Promise<void>;
  onCheckCoreUpdates: () => Promise<void>;
  onSetCoreAutoUpdate: (enabled: boolean) => Promise<void>;
  onApplyCoreUpdate: () => Promise<void>;
  onSimulateConfigSync: (
    scenario: 'port_conflict' | 'indexer_failover' | 'routine_update' | 'mandatory_hard_fork'
  ) => Promise<void>;
  onRetryBinaryDownload: () => Promise<void>;
  onGracefulRestart: () => Promise<void>;
  onSetAuthMode: (mode: WalletRpcAuthMode) => Promise<void>;
  onSimulateHashMismatch: () => Promise<void>;
  onSimulateNodeCrash: () => Promise<void>;
  onUpdateFullStackSettings: (partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }) => Promise<void>;
  onCheckAndApplyUpdatesNow: () => Promise<void>;
  onApplyCoreSwap: () => Promise<void>;
  onApplyAppSelfUpdate: () => Promise<void>;
  onRollbackCoreNow: () => Promise<void>;
  onTriggerUpdateDrill: (drill: UpdateDrillType) => Promise<void>;
  onUpdateResourceGuard: (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) => Promise<void>;
  onTriggerResourceGuardDrill: (drill: ResourceGuardDrillType) => Promise<void>;
}

interface ArtifactItem {
  id: string;
  filename: string;
  title: string;
  description: string;
  content: string;
}

export function PcVpnProtection({
  state,
  noviceMode,
  onStateChange,
  onUpdateWatchdog,
  onTriggerDrill,
  onRedetectConfigSync,
  onCheckCoreUpdates,
  onSetCoreAutoUpdate,
  onApplyCoreUpdate,
  onSimulateConfigSync,
  onRetryBinaryDownload,
  onGracefulRestart,
  onSetAuthMode,
  onSimulateHashMismatch,
  onSimulateNodeCrash,
  onUpdateFullStackSettings,
  onCheckAndApplyUpdatesNow,
  onApplyCoreSwap,
  onApplyAppSelfUpdate,
  onRollbackCoreNow,
  onTriggerUpdateDrill,
  onUpdateResourceGuard,
  onTriggerResourceGuardDrill,
}: PcVpnProtectionProps) {
  const cfg = state.watchdogConfig;
  const status = state.watchdogStatus;
  const core = state.configSync.coreUpdater;
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  useEffect(() => {
    let active = true;
    void api
      .getWindowsArtifacts()
      .then((res) => {
        if (active) setArtifacts(res.artifacts);
      })
      .catch(() => {
        // Transient restart or startup error — keep existing artifact list
      });
    return () => {
      active = false;
    };
  }, [
    cfg.autoResumeAfterReboot,
    cfg.keepPcAwakeWhileStaking,
    cfg.expressVpnDropGuard,
    state.sharedNodeDaemon.rpcBindAddress,
    state.sharedNodeDaemon.walletRpcBindAddress,
    state.startupController.walletPhase.authMode,
    state.fullStackUpdater.autoInstallEnabled,
    state.fullStackUpdater.autoRollbackOnFailure,
    state.resourceGuard.config.belowNormalDuringSync,
  ]);

  const toggleSwitch = (
    key:
      | 'autoResumeAfterReboot'
      | 'keepPcAwakeWhileStaking'
      | 'expressVpnDropGuard'
      | 'minimizeToTrayOnClose'
  ) => {
    void onUpdateWatchdog({ [key]: !cfg[key] });
  };

  const toggleCheckup = (
    key: keyof OrchestratorState['watchdogConfig']['vpnCheckupCompleted']
  ) => {
    void onUpdateWatchdog({
      vpnCheckupCompleted: {
        ...cfg.vpnCheckupCompleted,
        [key]: !cfg.vpnCheckupCompleted[key],
      },
    });
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true);
    try {
      await onCheckAndApplyUpdatesNow();
    } finally {
      setCheckingUpdates(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-semibold text-white">
            PC, VPN &amp; Release Compatibility Protection
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Windows 11 uptime guards, vendor-neutral VPN loopback resilience, and GitHub release compatibility monitoring for Mintlayer Core and ML-PoolOps.
          </p>
        </div>

        {/* Live Check Releases Button */}
        <button
          type="button"
          data-help="check_releases_now"
          disabled={checkingUpdates || core.status === 'downloading_verifying'}
          onClick={handleCheckUpdates}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
          <span>{checkingUpdates ? 'Checking Releases…' : 'Check Releases Now'}</span>
        </button>
      </div>

      {/* 1-Click Pre-Flight & Automated Smoke-Test Runner */}
      <SmokeTestRunnerCard state={state} onStateChange={onStateChange} />

      {/* PC Resource Guard — Live RAM/CPU/SSD Gauges, Safe Throttling, 3D Eco Mode & 5 GB Low-Disk Emergency Brake */}
      <PcResourceGuardCard
        guard={state.resourceGuard}
        isMainnet={state.mode === 'mainnet'}
        onUpdateConfig={onUpdateResourceGuard}
        onTriggerDrill={onTriggerResourceGuardDrill}
      />

      {/* 24/7 Production Staking Safeguards — UTXO Consolidation, Peer & Firewall Check, 6h Clock Drift Guard & Tax CSV */}
      <StakingSafeguardsCard state={state} onStateChange={onStateChange} />

      {/* Windows 11 Native Desktop App, Custom Icon, System Tray & Installer */}
      <WindowsDesktopCard
        minimizeToTrayOnClose={cfg.minimizeToTrayOnClose}
        keepPcAwakeWhileStaking={cfg.keepPcAwakeWhileStaking}
        autoResumeAfterReboot={cfg.autoResumeAfterReboot}
        nodeRpcBind={state.sharedNodeDaemon.rpcBindAddress}
        walletRpcBind={state.sharedNodeDaemon.walletRpcBindAddress}
      />

      {/* Mintlayer Core & ML-PoolOps Update Monitor (GitHub Releases, Compatibility Gate & Script Preferences) */}
      <FullStackUpdateCard
        updater={state.fullStackUpdater}
        isMainnet={state.mode === 'mainnet'}
        onUpdateSettings={onUpdateFullStackSettings}
        onCheckAndApplyNow={onCheckAndApplyUpdatesNow}
        onApplyCoreSwap={onApplyCoreSwap}
        onApplyAppSelfUpdate={onApplyAppSelfUpdate}
        onRollbackNow={onRollbackCoreNow}
        onTriggerDrill={onTriggerUpdateDrill}
      />

      {/* Sync-Order Startup Monitor & Watchdog Script Config */}
      <StartupControllerCard
        controller={state.startupController}
        isMainnet={state.mode === 'mainnet'}
        onRetryDownload={onRetryBinaryDownload}
        onGracefulRestart={onGracefulRestart}
        onSetAuthMode={onSetAuthMode}
        onSimulateHashMismatch={onSimulateHashMismatch}
        onSimulateNodeCrash={onSimulateNodeCrash}
      />

      {/* Plain-English "Connection & Config Sync" Status Card (Full View) */}
      <ConfigSyncCard
        configSync={state.configSync}
        isMainnet={state.mode === 'mainnet'}
        onRedetectAndSync={onRedetectConfigSync}
        onApplyCoreUpdate={onApplyCoreUpdate}
      />

      {/* Interactive Resilience & Update Safety Drills (Simulation Mode Only) */}
      <section className="rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-xs font-semibold text-white">
              Interactive Failover &amp; Update Safety Drills (Simulation Mode Only)
            </h2>
            <p className="text-[11px] text-slate-400">
              Safely model recovery and update safety gates in Simulation Mode without modifying live config files or disk binaries.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => onTriggerDrill('windows_reboot')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 whitespace-nowrap hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>Windows Reboot</span>
            </button>
            <button
              type="button"
              disabled={state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => onTriggerDrill('vpn_drop')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-200 whitespace-nowrap hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>VPN Drop (Any VPN)</span>
            </button>
            <button
              type="button"
              disabled={state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => onSimulateConfigSync('port_conflict')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>Port Conflict Rebind</span>
            </button>
            <button
              type="button"
              disabled={state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => onSimulateConfigSync('indexer_failover')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>Indexer Failover</span>
            </button>
            <button
              type="button"
              disabled={state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => onSimulateConfigSync('routine_update')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 whitespace-nowrap hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>Simulate Patch Update</span>
            </button>
            <button
              type="button"
              disabled={state.mode === 'mainnet'}
              title={state.mode === 'mainnet' ? 'Simulation drills are locked while Live Mainnet is active' : undefined}
              onClick={() => onSimulateConfigSync('mandatory_hard_fork')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 whitespace-nowrap hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Play className="h-3 w-3" />
              <span>Hard-Fork Alert</span>
            </button>
          </div>
        </div>
      </section>

      {/* Live Protection Status Readout */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div
          className={`rounded-xl border p-4 ${
            status.pcWatchdogState === 'protected'
              ? 'border-emerald-500/30 bg-emerald-950/15'
              : status.pcWatchdogState === 'recovering'
                ? 'border-amber-500/40 bg-amber-950/20'
                : 'border-rose-500/35 bg-rose-950/15'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Laptop className="h-4 w-4 text-emerald-400" />
              <span>PC Watchdog Status</span>
            </div>
            <span
              className={`font-mono text-xs font-semibold ${
                status.pcWatchdogState === 'protected'
                  ? 'text-emerald-400'
                  : status.pcWatchdogState === 'recovering'
                    ? 'text-amber-300'
                    : 'text-rose-400'
              }`}
            >
              {status.pcWatchdogState === 'protected'
                ? 'Protected'
                : status.pcWatchdogState === 'recovering'
                  ? 'Reboot Recovery in Progress'
                  : 'Action Needed'}
            </span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-slate-300">{status.pcWatchdogTip}</p>
        </div>

        <div
          className={`rounded-xl border p-4 ${
            status.vpnLinkState === 'stable'
              ? 'border-emerald-500/30 bg-emerald-950/15'
              : status.vpnLinkState === 'reconnecting'
                ? 'border-amber-500/40 bg-amber-950/20'
                : 'border-rose-500/35 bg-rose-950/15'
          }`}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Wifi className="h-4 w-4 text-sky-400" />
              <span>VPN &amp; Local Loopback Link (Any VPN)</span>
            </div>
            <span
              className={`font-mono text-xs font-semibold ${
                status.vpnLinkState === 'stable'
                  ? 'text-emerald-400'
                  : status.vpnLinkState === 'reconnecting'
                    ? 'text-amber-300'
                    : 'text-rose-400'
              }`}
            >
              {status.vpnLinkState === 'stable'
                ? `Stable · ${status.peerCount} Peers`
                : status.vpnLinkState === 'reconnecting'
                  ? `Reconnecting (${status.peerCount} Peers)`
                  : 'Guard Disabled'}
            </span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-slate-300">{status.vpnLinkTip}</p>
        </div>
      </section>

      {/* Main 2-Column Layout: Novice Toggles + 1-Minute VPN Checkup Card (Any VPN) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: 4 Core Plain-English Toggles (including Auto-Update Mintlayer Node Software) */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              Windows 11, VPN &amp; Scripted Core Patch Safeguards
            </h2>
            <p className="text-xs text-slate-400">
              Windows sleep, tray, and VPN protections run automatically; Core binary swaps run only via the exported PowerShell updater script or manual installation.
            </p>
          </div>

          <div className="divide-y divide-slate-800/80">
            {/* Toggle 1: Scripted Core Patch Updates (Compatible v1.5.x Range Only) */}
            <div
              data-help="auto_install_updates"
              className="flex items-start justify-between gap-4 py-4 first:pt-1"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Cpu className="h-4 w-4 shrink-0 text-emerald-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Scripted Core Patch Updates (v1.5.x Range Only)
                  </h3>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  In-app checks poll Mintlayer Core and ML-PoolOps GitHub Releases every 6 hours for notifications only. Enabling this configures the optional <span className="font-mono text-slate-200">ml-poolops-autoupdater.ps1</span> script to SHA-256 verify and swap compatible v1.5.x patches — breaking Core minor, major, and hard-fork releases and community ML-PoolOps builds are never auto-installed.
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Installed: {core.installedVersion} · Latest: {core.latestVersion} · Source:{' '}
                  {core.source === 'github_live' ? 'GitHub Releases API (Live)' : 'Cached Release Metadata'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={core.autoUpdateEnabled}
                onClick={() => void onSetCoreAutoUpdate(!core.autoUpdateEnabled)}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                  core.autoUpdateEnabled ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    core.autoUpdateEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* Toggle 2: Auto-Resume After Windows Update / Reboot */}
            <div
              data-help="auto_resume_reboot"
              className="flex items-start justify-between gap-4 py-4"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Power className="h-4 w-4 text-emerald-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Auto-Resume After Windows Update / Reboot
                  </h3>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  Launches ML-PoolOps in the system tray and reconnects your local node on Windows 11 sign-in after updates or reboots (on Live Mainnet, unlock your hot wallet once after reboot to resume block signing). Also minimizes to the system tray when you click the window X button so pools stay uninterrupted.
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Registers Windows Task Scheduler logon trigger + background watchdog + close-to-tray guard
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.autoResumeAfterReboot}
                onClick={() => toggleSwitch('autoResumeAfterReboot')}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                  cfg.autoResumeAfterReboot ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    cfg.autoResumeAfterReboot ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* Toggle 3: Keep PC Awake While Staking */}
            <div
              data-help="keep_pc_awake"
              className="flex items-start justify-between gap-4 py-4"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Laptop className="h-4 w-4 text-emerald-400" />
                  <h3 className="text-sm font-semibold text-white">
                    Keep PC Awake While Staking
                  </h3>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  Prevents Windows 11 from going to sleep while your pools are online so you don’t miss block rewards. Automatically lets your PC sleep normally whenever staking is paused.
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Uses native Windows kernel32 SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.keepPcAwakeWhileStaking}
                onClick={() => toggleSwitch('keepPcAwakeWhileStaking')}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                  cfg.keepPcAwakeWhileStaking ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    cfg.keepPcAwakeWhileStaking ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            {/* Toggle 4: VPN Drop Guard (Any VPN) */}
            <div
              data-help="vpn_drop_guard"
              className="flex items-start justify-between gap-4 py-4 last:pb-1"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Shield className="h-4 w-4 text-sky-400" />
                  <h3 className="text-sm font-semibold text-white">
                    <NoviceTerm
                      termKey="loopback_127"
                      label="VPN Drop Guard (Any VPN)"
                      noviceMode={noviceMode}
                    />
                  </h3>
                </div>
                <p className="text-xs leading-relaxed text-slate-300">
                  Works with any Windows 11 VPN (ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, etc.) or direct connection. Keeps your local app talking to your node on 127.0.0.1 during VPN reconnects and automatically re-seeds peers if your VPN switches servers.
                </p>
                <p className="font-mono text-[11px] text-slate-500">
                  Strict 127.0.0.1 loopback binding (any VPN kill-switch safe) · Auto peer re-seed · Smart indexer retry backoff
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={cfg.expressVpnDropGuard}
                onClick={() => toggleSwitch('expressVpnDropGuard')}
                className={`relative mt-1 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                  cfg.expressVpnDropGuard ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    cfg.expressVpnDropGuard ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </section>

        {/* Right: 1-Minute VPN Checkup Card (Any VPN) */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          <div className="border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              1-Minute VPN Checkup Card (Any VPN)
            </h2>
            <p className="text-xs text-slate-400">
              Using ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, or another VPN on Windows 11? Confirm these three simple settings for rock-solid staking uptime:
            </p>
          </div>

          <div className="space-y-3">
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 transition-colors hover:border-slate-700">
              <input
                type="checkbox"
                checked={cfg.vpnCheckupCompleted.launchAndConnectOnStartup}
                onChange={() => toggleCheckup('launchAndConnectOnStartup')}
                className="mt-0.5 rounded border-slate-600 bg-slate-900"
              />
              <div className="text-xs">
                <div className="font-semibold text-white">
                  1. Turn on “Launch on startup &amp; Connect on launch”
                </div>
                <p className="mt-0.5 text-slate-400">
                  Ensures your VPN tunnel reconnects automatically right after a Windows 11 Update reboot.
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 transition-colors hover:border-slate-700">
              <input
                type="checkbox"
                checked={cfg.vpnCheckupCompleted.pinnedSingleNearbyCity}
                onChange={() => toggleCheckup('pinnedSingleNearbyCity')}
                className="mt-0.5 rounded border-slate-600 bg-slate-900"
              />
              <div className="text-xs">
                <div className="font-semibold text-white">
                  2. Pick one nearby VPN city (avoid auto-hopping)
                </div>
                <p className="mt-0.5 text-slate-400">
                  Pinning one nearby VPN server city keeps Mintlayer P2P latency low and prevents unnecessary peer drops across any VPN client.
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 transition-colors hover:border-slate-700">
              <input
                type="checkbox"
                checked={cfg.vpnCheckupCompleted.matchedSplitTunneling}
                onChange={() => toggleCheckup('matchedSplitTunneling')}
                className="mt-0.5 rounded border-slate-600 bg-slate-900"
              />
              <div className="text-xs">
                <div className="font-semibold text-white">
                  3. Keep node-daemon &amp; wallet-rpc-daemon on the same Split Tunneling setting
                </div>
                <p className="mt-0.5 text-slate-400">
                  If your VPN uses split tunneling, put both Mintlayer executables either both inside VPN or both outside VPN so they always share the same network path.
                </p>
              </div>
            </label>
          </div>
        </section>
      </div>

      {/* Zero-CLI Pre-Flight Check & Windows 11 Installer Artifacts */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-6">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Zero-CLI Pre-Flight Diagnostics
              </h2>
              <p className="text-xs text-slate-400">
                Mainnet pool creation stays safely locked until every check below is green.
              </p>
            </div>
            <span
              className={`font-mono text-xs font-semibold ${
                state.preFlightPassed ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {state.preFlightChecks.filter((c) => c.status === 'pass').length}/
              {state.preFlightChecks.length} Passed
            </span>
          </div>

          <div className="mt-3 divide-y divide-slate-800/70">
            {state.preFlightChecks.map((chk) => (
              <div key={chk.id} className="flex items-start justify-between gap-3 py-3 text-xs">
                <div className="flex items-start gap-2.5">
                  {chk.status === 'pass' ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                  ) : (
                    <AlertCircle
                      className={`mt-0.5 h-4 w-4 shrink-0 ${
                        chk.status === 'warn' ? 'text-amber-400' : 'text-rose-400'
                      }`}
                    />
                  )}
                  <div>
                    <div className="font-medium text-white">{chk.label}</div>
                    <div className="mt-0.5 text-slate-400">{chk.detail}</div>
                  </div>
                </div>
                <span
                  className={`shrink-0 font-mono text-[11px] uppercase ${
                    chk.status === 'pass'
                      ? 'text-emerald-400'
                      : chk.status === 'warn'
                        ? 'text-amber-400'
                        : 'text-rose-400'
                  }`}
                >
                  {chk.status}
                </span>
              </div>
            ))}
          </div>
        </section>

        {/* Downloadable Windows 11 Native Orchestrator Scripts */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-6">
          <div className="border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              Windows 11 Native Deployment Bundle
            </h2>
            <p className="text-xs text-slate-400">
              Generated directly from your live dynamic ports, cookie discovery rules, and toggles.
            </p>
          </div>

          <div className="space-y-3">
            {artifacts.map((art) => (
              <div
                key={art.id}
                className="rounded-lg border border-slate-800 bg-[#0b1120] p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-white">{art.title}</div>
                    <div className="font-mono text-[11px] text-slate-400">{art.filename}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setActivePreviewId(activePreviewId === art.id ? null : art.id)
                      }
                      className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
                    >
                      {activePreviewId === art.id ? 'Hide Code' : 'Inspect'}
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadTextFile(art.filename, art.content)}
                      className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
                    >
                      <Download className="h-3 w-3" />
                      <span>Download</span>
                    </button>
                  </div>
                </div>
                <p className="mt-1.5 text-xs text-slate-400">{art.description}</p>
                {activePreviewId === art.id && (
                  <pre className="mt-3 max-h-52 overflow-auto rounded border border-slate-800 bg-[#070b12] p-3 font-mono text-[11px] leading-relaxed text-slate-300">
                    {art.content}
                  </pre>
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
