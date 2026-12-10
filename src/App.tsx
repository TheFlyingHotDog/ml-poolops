import {
  Activity,
  AlertTriangle,
  BookOpen,
  Box,
  CheckCircle2,
  Circle,
  Compass,
  Cpu,
  ExternalLink,
  FileText,
  HelpCircle,
  KeyRound,
  LayoutDashboard,
  Pause,
  Play,
  Shield,
  SlidersHorizontal,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AuditLogs } from './components/AuditLogs';
import { CommandCenter } from './components/CommandCenter';
import { FleetTopology3D } from './components/FleetTopology3D';
import type { UpdateDrillType } from './components/FullStackUpdateCard';
import { useHoverHelp } from './components/HoverHelpProvider';
import { OnboardingModal, type HudTabId } from './components/OnboardingModal';
import { OversaturationRules } from './components/OversaturationRules';
import type { ResourceGuardDrillType } from './components/PcResourceGuardCard';
import { PcVpnProtection } from './components/PcVpnProtection';
import { ProfitOptimizer } from './components/ProfitOptimizer';
import { TopSummaryRibbon } from './components/TopSummaryRibbon';
import { UserGuide } from './components/UserGuide';
import { WalletsVault } from './components/WalletsVault';
import { api } from './lib/api';
import { detectSecretClipboardPayload, formatAddressPreviewEnds } from './shared/clipboardSecurity';
import type {
  HarvestThresholdPreset,
  HoldDurationOption,
  LaunchThresholdPreset,
  OperatingMode,
  OrchestratorState,
  PoolLaunchBehavior,
  RewardStrategyMode,
  SimSpeed,
  WalletRpcAuthMode,
} from './shared/types';

const NAV_TABS: Array<{ id: HudTabId; label: string; icon: typeof Box }> = [
  { id: 'command', label: 'Command Center', icon: LayoutDashboard },
  { id: 'topology', label: '3D Fleet Topology', icon: Box },
  { id: 'optimizer', label: 'Profit & Fee Optimizer', icon: SlidersHorizontal },
  { id: 'oversaturation', label: 'Oversaturation & Hold', icon: Activity },
  { id: 'vault', label: 'Wallets & Keys Vault', icon: KeyRound },
  { id: 'protection', label: 'PC & VPN Protection', icon: Shield },
  { id: 'audit', label: 'Audit & Unbonding Logs', icon: FileText },
  { id: 'guide', label: 'User Guide', icon: BookOpen },
];

export default function App() {
  const [state, setState] = useState<OrchestratorState | null>(null);
  const [activeTab, setActiveTab] = useState<HudTabId>('command');
  const [noviceMode, setNoviceMode] = useState(true);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [modeSwitchBusy, setModeSwitchBusy] = useState(false);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [confirmMainnetModalOpen, setConfirmMainnetModalOpen] = useState(false);
  const [confirmMainnetAutopilotOpen, setConfirmMainnetAutopilotOpen] = useState(false);
  const [bannerBusyKey, setBannerBusyKey] = useState<string | null>(null);
  const errorTimerRef = useRef<number | null>(null);
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const pollEpochRef = useRef<number>(0);
  const { hoverHelpEnabled, toggleHoverHelp } = useHoverHelp();

  const applyMutationState = useCallback((next: OrchestratorState) => {
    pollEpochRef.current += 1;
    setState(next);
  }, []);

  useEffect(() => {
    return () => {
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
      }
    };
  }, []);

  const fetchState = useCallback(async () => {
    const startEpoch = pollEpochRef.current;
    try {
      const data = await api.getState();
      if (pollEpochRef.current === startEpoch) {
        setState(data);
      }
    } catch {
      // Keep previous state during transient restarts
    }
  }, []);

  useEffect(() => {
    void fetchState();
    const poll = window.setInterval(() => {
      void fetchState();
    }, 2000);
    return () => window.clearInterval(poll);
  }, [fetchState]);

  useEffect(() => {
    if (!state || !window.mlDesktop?.isElectron) return;
    void window.mlDesktop
      .syncDesktopPreferences({
        minimizeToTrayOnClose: state.watchdogConfig.minimizeToTrayOnClose,
        keepPcAwakeWhileStaking: state.watchdogConfig.keepPcAwakeWhileStaking,
        autoResumeAfterReboot: state.watchdogConfig.autoResumeAfterReboot,
      })
      .catch(() => {});
  }, [
    state?.watchdogConfig.minimizeToTrayOnClose,
    state?.watchdogConfig.keepPcAwakeWhileStaking,
    state?.watchdogConfig.autoResumeAfterReboot,
  ]);

  useEffect(() => {
    const handleGlobalPasteGuard = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      const isPasswordInput =
        target instanceof HTMLInputElement && target.type.toLowerCase() === 'password';
      const allowsSecretPaste = Boolean(target.closest('[data-allow-secret-paste="true"]'));
      const isEditableTarget =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target.isContentEditable;
      if (!isEditableTarget || isPasswordInput || allowsSecretPaste) return;

      const text = event.clipboardData?.getData('text/plain') || '';
      if (!text) return;
      const check = detectSecretClipboardPayload(text);
      if (check.isSecret) {
        event.preventDefault();
        event.stopPropagation();
        showError(
          new Error(
            check.reason ||
              'Paste blocked for your safety: recovery phrase or private key detected.'
          )
        );
      }
    };

    document.addEventListener('paste', handleGlobalPasteGuard, true);
    return () => {
      document.removeEventListener('paste', handleGlobalPasteGuard, true);
    };
  }, []);

  const showError = (err: unknown) => {
    setErrorBanner(err instanceof Error ? err.message : 'Action failed.');
    if (errorTimerRef.current !== null) {
      window.clearTimeout(errorTimerRef.current);
    }
    errorTimerRef.current = window.setTimeout(() => {
      setErrorBanner(null);
      errorTimerRef.current = null;
    }, 6000);
  };

  const executeModeSwitch = async (mode: OperatingMode) => {
    if (modeSwitchBusy) return;
    setModeSwitchBusy(true);
    pollEpochRef.current += 1;
    try {
      const next = await api.setMode(mode);
      applyMutationState(next);
      setErrorBanner(null);
      setConfirmMainnetModalOpen(false);
    } catch (err) {
      showError(err);
    } finally {
      setModeSwitchBusy(false);
    }
  };

  const handleModeSwitchClick = (mode: OperatingMode) => {
    if (!state || modeSwitchBusy || state.mode === mode) return;
    if (mode === 'mainnet') {
      setConfirmMainnetModalOpen(true);
      return;
    }
    void executeModeSwitch(mode);
  };

  const executeAutopilotToggle = async (nextEnabled: boolean) => {
    if (autopilotBusy) return;
    setAutopilotBusy(true);
    pollEpochRef.current += 1;
    try {
      const next = await api.setAutopilot(nextEnabled);
      applyMutationState(next);
      setConfirmMainnetAutopilotOpen(false);
    } catch (err) {
      showError(err);
    } finally {
      setAutopilotBusy(false);
    }
  };

  const handleAutopilotToggle = () => {
    if (!state || autopilotBusy) return;
    const nextEnabled = !state.autopilotEnabled;
    if (state.mode === 'mainnet' && nextEnabled) {
      setConfirmMainnetAutopilotOpen(true);
      return;
    }
    void executeAutopilotToggle(nextEnabled);
  };

  const handleSimSpeed = async (speed: SimSpeed) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.setSimSpeed(speed);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleUpdateConfig = async (
    partial: Partial<OrchestratorState['globalConfig']>
  ): Promise<boolean> => {
    pollEpochRef.current += 1;
    try {
      const next = await api.updateConfig(partial);
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    }
  };

  const handleApplyOptimal = async (): Promise<boolean> => {
    pollEpochRef.current += 1;
    try {
      const next = await api.applyOptimalPreset();
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    }
  };

  const handleApplyFairMarket = async (): Promise<boolean> => {
    pollEpochRef.current += 1;
    try {
      const next = await api.applyFairMarketPreset();
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    }
  };

  const handleCreateMainnetPoolConfirmed = async (opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
  }): Promise<boolean> => {
    const lockKey = 'create_mainnet_pool_confirmed';
    if (inFlightKeysRef.current.has(lockKey)) return false;
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const next = await api.createMainnetPoolConfirmed(opts);
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    } finally {
      inFlightKeysRef.current.delete(lockKey);
    }
  };

  const handleUpdateRewardStrategy = async (partial: {
    mode?: RewardStrategyMode;
    maxPoolCap?: number;
    sweepThresholdMl?: number;
    harvestThresholdMl?: number;
    harvestThresholdUsd?: number;
    harvestPreset?: HarvestThresholdPreset;
    customLaunchThresholdMl?: number;
    customLaunchThresholdUsd?: number;
    launchSelfDelegationMl?: number;
    launchPreset?: LaunchThresholdPreset;
    launchBehavior?: PoolLaunchBehavior;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    simPriceMultiplier?: number;
  }): Promise<boolean> => {
    pollEpochRef.current += 1;
    try {
      const next = await api.updateRewardStrategy(partial);
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    }
  };

  const handleLaunchReadyPool = async (): Promise<boolean> => {
    const lockKey = 'launch_ready_pool';
    if (inFlightKeysRef.current.has(lockKey)) return false;
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const next = await api.launchReadyPool();
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    } finally {
      inFlightKeysRef.current.delete(lockKey);
    }
  };

  const handleRefreshLiveMlPrice = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.refreshLiveMlPrice();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleDepositReserve = async (amountMl: number) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.depositStaging(amountMl);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleRefreshIndexer = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.refreshIndexer();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleUpdatePoolPolicy = async (
    poolId: string,
    updates: {
      oversaturationThresholdPct?: number;
      holdPolicy?: HoldDurationOption;
      selfDelegationMl?: number;
    }
  ): Promise<boolean> => {
    pollEpochRef.current += 1;
    try {
      const next = await api.updatePoolPolicy(poolId, updates);
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    }
  };

  const handlePoolAction = async (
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
  ): Promise<boolean> => {
    const lockKey = `pool:${poolId}:${action}`;
    if (inFlightKeysRef.current.has(lockKey)) return false;
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const next = await api.poolAction(poolId, action);
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    } finally {
      inFlightKeysRef.current.delete(lockKey);
    }
  };

  const handleUpdateWatchdog = async (partial: Partial<OrchestratorState['watchdogConfig']>) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.updateWatchdog(partial);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleTriggerDrill = async (drill: 'windows_reboot' | 'vpn_drop' | 'expressvpn_drop') => {
    pollEpochRef.current += 1;
    try {
      const next = await api.triggerDrill(drill);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleRedetectConfigSync = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.redetectConfigSync();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleCheckCoreUpdates = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.checkCoreUpdates();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleSetCoreAutoUpdate = async (enabled: boolean) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.setFullStackUpdateSettings({ autoInstallEnabled: enabled });
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleApplyCoreUpdate = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.applyCoreBinarySwap();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleSimulateConfigSync = async (
    scenario: 'port_conflict' | 'indexer_failover' | 'routine_update' | 'mandatory_hard_fork'
  ) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.simulateConfigSync(scenario);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleRetryBinaryDownload = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.retryBinaryDownload();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleGracefulRestart = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.gracefulRestartDaemons();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleSetAuthMode = async (mode: WalletRpcAuthMode) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.setWalletAuthMode(mode);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleSimulateHashMismatch = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.simulateHashMismatch();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleSimulateNodeCrash = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.simulateNodeCrash();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleUpdateFullStackSettings = async (partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.setFullStackUpdateSettings(partial);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleCheckAndApplyUpdatesNow = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.checkAndApplyUpdatesNow();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleApplyCoreSwap = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.applyCoreBinarySwap();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleApplyAppSelfUpdate = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.applyAppSelfUpdate();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleRollbackCoreNow = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.rollbackCoreNow();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleTriggerUpdateDrill = async (drill: UpdateDrillType) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.triggerUpdateDrill(drill);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleUpdateResourceGuard = async (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.updateResourceGuardConfig(partial);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleTriggerResourceGuardDrill = async (drill: ResourceGuardDrillType) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.triggerResourceGuardDrill(drill);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090d16] text-slate-300">
        <div className="space-y-2 text-center">
          <p className="font-display text-lg font-semibold text-white">ML-PoolOps</p>
          <p className="text-xs text-slate-400">
            Connecting to local Mintlayer orchestrator engine on 127.0.0.1…
          </p>
        </div>
      </div>
    );
  }

  const checklist = state.onboardingChecklist;
  const completedSteps = [
    checklist.simulatedTestRunDone,
    checklist.keyBackupAndSpotCheckDone,
    checklist.walletsConfiguredDone,
    checklist.pcAndVpnCheckupDone,
  ].filter(Boolean).length;

  const activeNavMeta = NAV_TABS.find((t) => t.id === activeTab) || NAV_TABS[0];

  const coreUpdater = state.configSync.coreUpdater;
  const fullUpdater = state.fullStackUpdater;
  const appReleasesUrl =
    fullUpdater.appSelfUpdate?.releasePageUrl ||
    'https://github.com/TheFlyingHotDog/ml-poolops/releases';
  const showUnsupportedCoreBanner =
    coreUpdater.status === 'unsupported_newer_core' ||
    fullUpdater.coreBinaryUpdate.phase === 'unsupported_newer_core' ||
    Boolean(coreUpdater.coreCompatibility?.requiresPoolOpsUpdate);
  const showHardForkBanner =
    !showUnsupportedCoreBanner &&
    (coreUpdater.status === 'mandatory_hard_fork' ||
      fullUpdater.coreBinaryUpdate.hardForkPausedAutoSwap);
  const corePillTone =
    fullUpdater.hudBadgeState === 'up_to_date'
      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
      : fullUpdater.hudBadgeState === 'action_needed_hard_fork'
        ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
        : fullUpdater.hudBadgeState === 'app_update_available'
          ? 'border-sky-500/45 bg-sky-500/15 text-sky-300'
          : 'border-amber-500/45 bg-amber-500/15 text-amber-300';

  const corePillLabel = fullUpdater.hudBadgeLabel;

  return (
    <div className="flex min-h-screen bg-[#090d16] text-slate-100">
      {/* Left Desktop Sidebar (260px) */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-800/90 bg-[#0c1220] lg:flex">
        <div className="border-b border-slate-800/90 px-5 py-4">
          <div className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap">
            ML-PoolOps
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            Mintlayer Pool &amp; Delegator Orchestrator
          </div>
        </div>

        {/* Primary 6 Categorized HUD Tabs */}
        <nav className="flex-1 space-y-1 p-3" aria-label="Primary HUD Navigation">
          {NAV_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-xs font-medium whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-slate-800/90 text-white'
                    : 'text-slate-400 hover:bg-slate-800/40 hover:text-slate-200'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 ${active ? 'text-emerald-400' : 'text-slate-500'}`}
                />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Persistent HUD Onboarding Checklist */}
        <div className="border-t border-slate-800/90 p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-200">Setup Checklist</span>
            <span className="font-mono text-emerald-400">{completedSteps}/4</span>
          </div>
          <ul className="mt-2.5 space-y-2 text-[11px]">
            {[
              {
                label: '1. Simulated Test Run',
                done: checklist.simulatedTestRunDone,
                tab: 'topology' as HudTabId,
              },
              {
                label: '2. Key Backup & Spot-Check',
                done: checklist.keyBackupAndSpotCheckDone,
                tab: 'vault' as HudTabId,
              },
              {
                label: '3. Main & Cold Addresses',
                done: checklist.walletsConfiguredDone,
                tab: 'vault' as HudTabId,
              },
              {
                label: '4. PC & VPN Checkup',
                done: checklist.pcAndVpnCheckupDone,
                tab: 'protection' as HudTabId,
              },
            ].map((item) => (
              <li key={item.label}>
                <button
                  type="button"
                  onClick={() => setActiveTab(item.tab)}
                  className="flex w-full items-center gap-2 text-left text-slate-300 hover:text-white"
                >
                  {item.done ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  ) : (
                    <Circle className="h-3.5 w-3.5 shrink-0 text-slate-600" />
                  )}
                  <span className={item.done ? 'text-slate-400 line-through' : ''}>
                    {item.label}
                  </span>
                </button>
              </li>
            ))}
          </ul>

          <div className="mt-3.5 space-y-2 border-t border-slate-800/80 pt-3">
            <button
              type="button"
              onClick={() => setOnboardingOpen(true)}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <Compass className="h-3.5 w-3.5 text-sky-400" />
              <span>Open Setup Guide</span>
            </button>

            {/* Novice Plain-English Explainer Toggle */}
            <button
              type="button"
              onClick={() => setNoviceMode((v) => !v)}
              className={`flex w-full items-center justify-between rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                noviceMode
                  ? 'border-sky-500/40 bg-sky-500/10 text-sky-300'
                  : 'border-slate-800 bg-[#0b1120] text-slate-400 hover:text-slate-200'
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                <HelpCircle className="h-3.5 w-3.5" />
                <span>Novice Explainers</span>
              </span>
              <span className="font-mono text-[11px]">{noviceMode ? 'ON' : 'OFF'}</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Clean Top Header Bar */}
        <header className="sticky top-0 z-30 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 bg-[#0b1120] px-5 py-3">
          {/* Left: Breadcrumb */}
          <div className="flex items-center gap-2 text-sm">
            <span className="font-display font-semibold text-white lg:hidden">ML-PoolOps</span>
            <span className="text-slate-600 lg:hidden" aria-hidden="true">/</span>
            <span className="font-medium text-slate-200 whitespace-nowrap">
              {activeNavMeta.label}
            </span>
          </div>

          {/* Right: User Guide + Hover Help Toggle + Core Version Status + Simulation vs Live Mainnet Switch + Primary Autopilot Action */}
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('guide')}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                activeTab === 'guide'
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                  : 'border-slate-700 bg-[#090d16] text-slate-300 hover:border-emerald-500/45 hover:text-white'
              }`}
            >
              <BookOpen className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>User Guide</span>
            </button>

            <button
              type="button"
              onClick={toggleHoverHelp}
              data-help="hover_help_toggle"
              aria-pressed={hoverHelpEnabled}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                hoverHelpEnabled
                  ? 'border-sky-500/45 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25'
                  : 'border-slate-700 bg-[#090d16] text-slate-400 hover:border-slate-600 hover:text-slate-200'
              }`}
            >
              <HelpCircle className="h-3.5 w-3.5 shrink-0" />
              <span>Hover Help: {hoverHelpEnabled ? 'ON' : 'OFF'}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('protection')}
              data-help="core_update_status"
              className={`hidden items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors md:inline-flex ${corePillTone}`}
            >
              <Cpu className="h-3.5 w-3.5 shrink-0" />
              <span>{corePillLabel}</span>
            </button>

            <div className="inline-flex rounded-lg border border-slate-700 bg-[#090d16] p-0.5 text-xs">
              <button
                type="button"
                disabled={modeSwitchBusy}
                onClick={() => handleModeSwitchClick('simulation')}
                data-help="mode_simulation"
                className={`rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors disabled:opacity-50 ${
                  state.mode === 'simulation'
                    ? 'bg-sky-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Simulation (simML)
              </button>
              <button
                type="button"
                disabled={modeSwitchBusy}
                onClick={() => handleModeSwitchClick('mainnet')}
                data-help="mode_mainnet"
                className={`rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors disabled:opacity-50 ${
                  state.mode === 'mainnet'
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {modeSwitchBusy && state.mode !== 'mainnet' ? 'Switching…' : 'Live Mainnet'}
              </button>
            </div>

            <button
              type="button"
              disabled={autopilotBusy}
              onClick={handleAutopilotToggle}
              data-help="autopilot_toggle"
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap transition-colors disabled:opacity-50 ${
                state.autopilotEnabled
                  ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                  : 'border border-amber-500/50 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
              }`}
            >
              {state.autopilotEnabled ? (
                <>
                  <Pause className="h-3.5 w-3.5" />
                  <span>{autopilotBusy ? 'Updating…' : 'Autopilot: ON'}</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" />
                  <span>{autopilotBusy ? 'Updating…' : 'Enable Autopilot'}</span>
                </>
              )}
            </button>
          </div>
        </header>

        {/* Persistent Top Summary Ribbon (Always Visible: Mode, Strategy, 4 At-a-Glance Numbers & System Health) */}
        <TopSummaryRibbon state={state} onNavigateTab={(tab) => setActiveTab(tab)} />

        {/* Mobile / Narrow Viewport Tab Bar */}
        <div className="flex gap-1 overflow-x-auto border-b border-slate-800 bg-[#0c1220] px-4 py-2 lg:hidden">
          {NAV_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
                activeTab === tab.id
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* High-Priority Low-Disk Emergency Brake (< 5 GB) or PC Resource Warning Banner */}
        {state.resourceGuard.lowDiskBrake.emergencyBrakeActive ? (
          <div className="border-b border-rose-500/50 bg-rose-950/55 px-6 py-3 text-xs text-rose-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <span className="font-semibold text-white">
                    Low-Disk Emergency Brake Active ({state.resourceGuard.metrics.ssdFreeGb.toFixed(1)} GB Free &lt; 5 GB)
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    {state.resourceGuard.lowDiskBrake.bannerMessage}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('protection')}
                className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                Open PC Resource Guard
              </button>
            </div>
          </div>
        ) : (state.resourceGuard.lowDiskBrake.warningActive ||
            state.resourceGuard.metrics.ramUsedPct >= 85) && (
          <div className="border-b border-amber-500/40 bg-amber-950/35 px-6 py-2.5 text-xs text-amber-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  <strong className="text-white">PC Resource Guard Warning:</strong>{' '}
                  {state.resourceGuard.warnings[0] ||
                    'System memory or free SSD storage crossed its safety threshold.'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('protection')}
                className="rounded border border-amber-400/40 bg-amber-950/50 px-2.5 py-1 text-[11px] font-medium text-amber-200 whitespace-nowrap hover:bg-amber-900/50"
              >
                Inspect PC Health
              </button>
            </div>
          </div>
        )}

        {/* High-Priority Binary SHA-256 Verification Abort Banner */}
        {state.startupController.phase === 'error_hash_mismatch' && (
          <div className="border-b border-rose-500/50 bg-rose-950/55 px-6 py-3 text-xs text-rose-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <span className="font-semibold text-white">
                    Binary SHA-256 Verification Failed — Corrupted Download Deleted
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    {state.startupController.binaryInstaller.errorMessage}
                  </p>
                </div>
              </div>
              {state.mode !== 'mainnet' && (
                <button
                  type="button"
                  onClick={handleRetryBinaryDownload}
                  className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                >
                  Simulate Retry Download
                </button>
              )}
            </div>
          </div>
        )}

        {/* High-Priority Mandatory Hard-Fork / Consensus Update HUD Banner */}
        {showHardForkBanner && (
          <div className="border-b border-rose-500/40 bg-rose-950/45 px-6 py-3 text-xs text-rose-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <span className="font-semibold text-white">
                    Action Needed — Hard Fork Notice: Mintlayer Core{' '}
                    {fullUpdater.coreBinaryUpdate.latestVersion}
                  </span>
                  {coreUpdater.forkBlockHeight && (
                    <span className="ml-2 font-mono text-rose-300">
                      (Activate before Block #{coreUpdater.forkBlockHeight.toLocaleString()})
                    </span>
                  )}
                  <p className="mt-0.5 text-rose-200/90">
                    {fullUpdater.coreBinaryUpdate.phaseSummary} Check{' '}
                    <span className="font-mono text-white">TheFlyingHotDog/ml-poolops</span> GitHub Releases for a compatible ML-PoolOps release before upgrading Core.
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <a
                  href={appReleasesUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                >
                  <span>Check ML-PoolOps Releases</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
                <button
                  type="button"
                  onClick={() => setActiveTab('protection')}
                  className="rounded-lg border border-rose-400/40 bg-rose-950/60 px-3 py-1.5 text-xs font-medium text-rose-100 whitespace-nowrap hover:bg-rose-900/60"
                >
                  View Instructions
                </button>
                {state.mode !== 'mainnet' && (
                  <button
                    type="button"
                    onClick={handleApplyCoreSwap}
                    className="rounded-lg border border-rose-400/50 bg-rose-500/20 px-3.5 py-1.5 text-xs font-semibold text-rose-100 whitespace-nowrap hover:bg-rose-500/30"
                  >
                    Simulate Hard-Fork Swap
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* High-Priority Unsupported Newer Mintlayer Core Compatibility Banner */}
        {showUnsupportedCoreBanner && (
          <div
            data-help="core_compatibility_range"
            className="border-b border-rose-500/40 bg-rose-950/45 px-6 py-3 text-xs text-rose-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div className="min-w-0">
                  <span className="font-semibold text-white">
                    {coreUpdater.coreCompatibility?.headline ||
                      `Action Needed — Mintlayer Core ${coreUpdater.latestVersion} Outside Tested Range (${coreUpdater.supportedCoreRangeLabel || 'v1.5.x'})`}
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    {coreUpdater.coreCompatibility?.detail ||
                      'ML-PoolOps cannot automatically adapt to breaking Mintlayer Core minor, major, CLI, RPC, or API changes. Check TheFlyingHotDog/ml-poolops GitHub Releases for a compatible ML-PoolOps update before upgrading Core.'}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <a
                  href={appReleasesUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                >
                  <span>Open ML-PoolOps Releases</span>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                </a>
                <button
                  type="button"
                  onClick={() => setActiveTab('protection')}
                  className="rounded-lg border border-rose-400/40 bg-rose-950/60 px-3 py-1.5 text-xs font-medium text-rose-100 whitespace-nowrap hover:bg-rose-900/60"
                >
                  Inspect Update Monitor
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Non-Blocking ML-PoolOps GitHub Release Update Notice */}
        {fullUpdater.appSelfUpdate?.updateAvailable && (
          <div
            data-help="app_github_releases"
            className="border-b border-sky-500/35 bg-sky-950/30 px-6 py-2.5 text-xs text-sky-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Cpu className="h-4 w-4 shrink-0 text-sky-400" />
                <span className="min-w-0 leading-relaxed">
                  <strong className="text-white">
                    ML-PoolOps {fullUpdater.appSelfUpdate.latestAppVersion} Available on GitHub
                  </strong>{' '}
                  (installed {fullUpdater.appSelfUpdate.currentAppVersion}). Community installers do not silently self-update — download Setup and verify{' '}
                  <span className="font-mono text-sky-300">SHA256SUMS.txt</span> (your{' '}
                  <span className="font-mono text-sky-300">user-data</span> stays intact).
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <a
                  href={appReleasesUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500"
                >
                  <span>Download on GitHub Releases</span>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                </a>
                <button
                  type="button"
                  onClick={() => setActiveTab('protection')}
                  className="rounded-lg border border-sky-400/40 bg-sky-500/15 px-3 py-1 text-xs font-medium text-sky-200 whitespace-nowrap hover:bg-sky-500/25"
                >
                  SHA-256 Instructions
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Auto-Rollback Protection Notice Banner */}
        {fullUpdater.coreBinaryUpdate.lastRollbackReason &&
          fullUpdater.coreBinaryUpdate.phase !== 'rejected_sha256_mismatch' && (
            <div className="border-b border-amber-500/40 bg-amber-950/35 px-6 py-2.5 text-xs text-amber-100">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    <strong className="text-white">Auto-Rollback Safety Lock Triggered:</strong>{' '}
                    {fullUpdater.coreBinaryUpdate.lastRollbackReason}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('protection')}
                  className="rounded border border-amber-400/40 bg-amber-950/50 px-2.5 py-1 text-[11px] font-medium text-amber-200 whitespace-nowrap hover:bg-amber-900/50"
                >
                  Inspect Update Monitor
                </button>
              </div>
            </div>
          )}

        {/* High-Priority System Clock Drift (> 2.0s) PoS Slot Guard Banner */}
        {state.safeguards.clockDrift.alertActive && (
          <div className="border-b border-rose-500/50 bg-rose-950/55 px-6 py-3 text-xs text-rose-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <span className="font-semibold text-white">
                    System Clock Drift Alert (
                    {state.safeguards.clockDrift.driftMs >= 0 ? '+' : ''}
                    {(state.safeguards.clockDrift.driftMs / 1000).toFixed(2)}s &gt; 2.0s PoS Limit)
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    {state.safeguards.clockDrift.plainEnglishSummary}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={bannerBusyKey === 'clock_sync'}
                onClick={async () => {
                  const lockKey = 'banner_clock_sync';
                  if (inFlightKeysRef.current.has(lockKey)) return;
                  inFlightKeysRef.current.add(lockKey);
                  setBannerBusyKey('clock_sync');
                  pollEpochRef.current += 1;
                  try {
                    const res = await api.syncWindowsClockNow();
                    applyMutationState(res.state);
                    if (!res.ok) {
                      showError(new Error(res.message || 'Windows clock sync failed.'));
                    }
                  } catch (err) {
                    showError(err);
                  } finally {
                    inFlightKeysRef.current.delete(lockKey);
                    setBannerBusyKey(null);
                  }
                }}
                className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500 disabled:opacity-50"
              >
                {bannerBusyKey === 'clock_sync' ? 'Syncing Clock…' : 'Sync Windows Clock Now'}
              </button>
            </div>
          </div>
        )}

        {/* Low Peer Count (< 4) & Windows Firewall Warning Banner */}
        {state.safeguards.peerFirewall.peerWarningActive && (
          <div className="border-b border-amber-500/45 bg-amber-950/40 px-6 py-2.5 text-xs text-amber-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  <strong className="text-white">
                    Low Peer Count ({state.safeguards.peerFirewall.activePeerCount} / 4 min):
                  </strong>{' '}
                  {state.safeguards.peerFirewall.warningMessage}
                </span>
              </div>
              <button
                type="button"
                disabled={bannerBusyKey === 'firewall_check'}
                onClick={async () => {
                  const lockKey = 'banner_firewall_check';
                  if (inFlightKeysRef.current.has(lockKey)) return;
                  inFlightKeysRef.current.add(lockKey);
                  setBannerBusyKey('firewall_check');
                  pollEpochRef.current += 1;
                  try {
                    const next = await api.verifyPeerFirewallNow();
                    applyMutationState(next);
                  } catch (err) {
                    showError(err);
                  } finally {
                    inFlightKeysRef.current.delete(lockKey);
                    setBannerBusyKey(null);
                  }
                }}
                className="rounded-lg border border-amber-400/45 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-200 whitespace-nowrap hover:bg-amber-500/25 disabled:opacity-50"
              >
                {bannerBusyKey === 'firewall_check'
                  ? 'Verifying…'
                  : 'Verify Firewall & Reconnect Peers'}
              </button>
            </div>
          </div>
        )}

        {/* Fresh Install Zero-Personal-Data First-Time Setup Banner */}
        {state.vault.isFreshInstallUnconfigured && (
          <div className="border-b border-sky-500/30 bg-sky-950/25 px-6 py-2.5 text-xs text-sky-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Compass className="h-4 w-4 shrink-0 text-sky-400" />
                <span>
                  <strong className="text-white">Fresh Install Ready (Zero Personal Data):</strong>{' '}
                  Wallet addresses ship completely blank. Explore safely in Simulation Mode or enter your own{' '}
                  <span className="font-mono text-sky-300">mtc1…</span> addresses whenever you are ready for Mainnet.
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setOnboardingOpen(true)}
                  className="rounded-lg border border-sky-400/40 bg-sky-500/15 px-3 py-1 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25"
                >
                  Open First-Time Setup Wizard
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('vault')}
                  className="rounded-lg bg-sky-600 px-3 py-1 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500"
                >
                  Configure Wallets &amp; Privacy Check
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Recovery / Gate Error Alert Strip */}
        {(errorBanner ||
          state.watchdogStatus.pcWatchdogState === 'recovering' ||
          state.watchdogStatus.vpnLinkState === 'reconnecting') && (
          <div className="border-b border-amber-500/30 bg-amber-950/30 px-6 py-2.5 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
              <span>
                {errorBanner ||
                  (state.watchdogStatus.pcWatchdogState === 'recovering'
                    ? state.watchdogStatus.pcWatchdogTip
                    : state.watchdogStatus.vpnLinkTip)}
              </span>
            </div>
          </div>
        )}

        {/* Active HUD Tab Content */}
        <main className="mx-auto w-full max-w-[1440px] flex-1 p-5 lg:p-6">
          {activeTab === 'command' && (
            <CommandCenter
              state={state}
              noviceMode={noviceMode}
              onUpdateRewardStrategy={handleUpdateRewardStrategy}
              onLaunchReadyPool={handleLaunchReadyPool}
              onCreateMainnetPoolConfirmed={handleCreateMainnetPoolConfirmed}
              onRefreshLiveMlPrice={handleRefreshLiveMlPrice}
              onUpdateGlobalConfig={handleUpdateConfig}
              onApplyOptimalPreset={handleApplyOptimal}
              onApplyFairMarketPreset={handleApplyFairMarket}
              onPoolAction={handlePoolAction}
              onDepositReserve={handleDepositReserve}
              onSetSimSpeed={handleSimSpeed}
              onUpdateWatchdog={handleUpdateWatchdog}
              onUpdateResourceGuard={handleUpdateResourceGuard}
              onNavigateTab={(tab) => setActiveTab(tab)}
            />
          )}

          {activeTab === 'topology' && (
            <FleetTopology3D
              state={state}
              noviceMode={noviceMode}
              onSetSimSpeed={handleSimSpeed}
              onSetPoolCount={(count) => handleUpdateConfig({ targetPoolCount: count })}
              onCreateMainnetPoolConfirmed={handleCreateMainnetPoolConfirmed}
              onPoolAction={handlePoolAction}
              onRedetectConfigSync={handleRedetectConfigSync}
              onApplyCoreUpdate={handleApplyCoreUpdate}
              onOpenProtectionTab={() => setActiveTab('protection')}
              onRetryBinaryDownload={handleRetryBinaryDownload}
              onGracefulRestart={handleGracefulRestart}
              onSetAuthMode={handleSetAuthMode}
              onSimulateHashMismatch={handleSimulateHashMismatch}
              onSimulateNodeCrash={handleSimulateNodeCrash}
              onToggleEcoMode={(enabled) => handleUpdateResourceGuard({ ecoModeEnabled: enabled })}
            />
          )}

          {activeTab === 'optimizer' && (
            <ProfitOptimizer
              state={state}
              noviceMode={noviceMode}
              onUpdateConfig={handleUpdateConfig}
              onApplyOptimal={handleApplyOptimal}
              onRefreshIndexer={handleRefreshIndexer}
            />
          )}

          {activeTab === 'oversaturation' && (
            <OversaturationRules
              state={state}
              noviceMode={noviceMode}
              onUpdateGlobalConfig={handleUpdateConfig}
              onUpdatePoolPolicy={handleUpdatePoolPolicy}
              onPoolAction={handlePoolAction}
            />
          )}

          {activeTab === 'vault' && (
            <WalletsVault
              state={state}
              noviceMode={noviceMode}
              onStateChange={(next) => applyMutationState(next)}
            />
          )}

          {activeTab === 'protection' && (
            <PcVpnProtection
              state={state}
              noviceMode={noviceMode}
              onStateChange={(next) => applyMutationState(next)}
              onUpdateWatchdog={handleUpdateWatchdog}
              onTriggerDrill={handleTriggerDrill}
              onRedetectConfigSync={handleRedetectConfigSync}
              onCheckCoreUpdates={handleCheckCoreUpdates}
              onSetCoreAutoUpdate={handleSetCoreAutoUpdate}
              onApplyCoreUpdate={handleApplyCoreSwap}
              onSimulateConfigSync={handleSimulateConfigSync}
              onRetryBinaryDownload={handleRetryBinaryDownload}
              onGracefulRestart={handleGracefulRestart}
              onSetAuthMode={handleSetAuthMode}
              onSimulateHashMismatch={handleSimulateHashMismatch}
              onSimulateNodeCrash={handleSimulateNodeCrash}
              onUpdateFullStackSettings={handleUpdateFullStackSettings}
              onCheckAndApplyUpdatesNow={handleCheckAndApplyUpdatesNow}
              onApplyCoreSwap={handleApplyCoreSwap}
              onApplyAppSelfUpdate={handleApplyAppSelfUpdate}
              onRollbackCoreNow={handleRollbackCoreNow}
              onTriggerUpdateDrill={handleTriggerUpdateDrill}
              onUpdateResourceGuard={handleUpdateResourceGuard}
              onTriggerResourceGuardDrill={handleTriggerResourceGuardDrill}
            />
          )}

          {activeTab === 'audit' && <AuditLogs state={state} noviceMode={noviceMode} />}

          {activeTab === 'guide' && (
            <UserGuide
              state={state}
              noviceMode={noviceMode}
              onNavigateTab={(tab) => setActiveTab(tab)}
              onOpenWizard={() => setOnboardingOpen(true)}
            />
          )}
        </main>
      </div>

      {/* Step-by-Step First-Time User Setup Wizard */}
      <OnboardingModal
        open={onboardingOpen}
        state={state}
        onClose={() => setOnboardingOpen(false)}
        onNavigateTab={(tab) => setActiveTab(tab)}
        onStateChange={(next) => applyMutationState(next)}
      />

      {/* Explicit Confirmation Modal: Switch Simulation -> Live Mainnet */}
      {confirmMainnetModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-emerald-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div className="space-y-2">
                <h3 className="font-display text-lg font-semibold text-white">
                  Switch to Live Mintlayer Mainnet?
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  Live Mainnet mode connects to your local <span className="font-mono text-emerald-300">127.0.0.1</span>{' '}
                  node and wallet daemons and manages <strong className="text-white">real ML funds</strong>.
                  Simulation demo pools will be isolated cleanly.
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Main Wallet (Reward Sweeps)</span>
                    <span className="font-mono text-sky-300">
                      {state.vault.mainWalletDepositAddress
                        ? formatAddressPreviewEnds(state.vault.mainWalletDepositAddress)
                        : 'Not configured'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Cold Decommission Vault</span>
                    <span className="font-mono text-amber-300">
                      {state.vault.coldDecommissionAddress
                        ? formatAddressPreviewEnds(state.vault.coldDecommissionAddress)
                        : 'Not configured'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-400">Reward Strategy</span>
                    <span className="font-mono text-emerald-300">
                      {state.rewardStrategy.mode === 'sweep_to_wallet'
                        ? 'Sweep to Main Wallet'
                        : `Hold & Accumulate (Cap ${state.rewardStrategy.maxPoolCap})`}
                    </span>
                  </div>
                  <div className="border-t border-slate-800 pt-2 text-[11px] text-emerald-200/90">
                    Safety default: <strong>Autopilot starts PAUSED</strong> when entering Live Mainnet
                    so no live pool creations, harvests, or sweeps fire until you explicitly enable Autopilot.
                  </div>
                </div>
                {!state.preFlightPassed && (
                  <div className="rounded-lg border border-amber-500/45 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
                    Some Pre-Flight Checks are not green yet. Switching may be blocked until addresses and backup checks pass.
                  </div>
                )}
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={modeSwitchBusy}
                onClick={() => setConfirmMainnetModalOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Stay in Simulation
              </button>
              <button
                type="button"
                disabled={modeSwitchBusy}
                onClick={() => void executeModeSwitch('mainnet')}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {modeSwitchBusy ? 'Switching to Mainnet…' : 'Confirm Switch to Live Mainnet'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal: Enable Autopilot on Live Mainnet */}
      {confirmMainnetAutopilotOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/50 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2">
                <h3 className="font-display text-lg font-semibold text-white">
                  Enable Live Mainnet Autopilot?
                </h3>
                <p className="text-xs leading-relaxed text-slate-300">
                  While Autopilot is <strong className="text-emerald-300">ON</strong> in Live Mainnet,
                  ML-PoolOps will automatically submit real on-chain transactions through your local{' '}
                  <span className="font-mono text-slate-200">wallet-rpc-daemon</span>:
                </p>
                <ul className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs text-slate-300">
                  <li>
                    • <strong className="text-white">Active Strategy:</strong>{' '}
                    {state.rewardStrategy.mode === 'sweep_to_wallet'
                      ? `Sweep rewards >= ${state.rewardStrategy.sweepThresholdMl} ML to ${formatAddressPreviewEnds(state.vault.mainWalletDepositAddress || 'Main Wallet')}`
                      : `Hold & Accumulate (${state.rewardStrategy.launchBehavior === 'auto_launch' ? 'Auto-Launch' : 'Notify & Hold'} at ${state.rewardStrategy.customLaunchThresholdMl.toLocaleString()} ML, cap ${state.rewardStrategy.maxPoolCap} pools)`}
                  </li>
                  <li>
                    • <strong className="text-white">Self-Delegation Harvests:</strong> Automatically calls{' '}
                    <span className="font-mono">delegation_withdraw</span> (7,200-block maturity lock) once rewards reach threshold.
                  </li>
                  <li>
                    • <strong className="text-white">Oversaturation Guard:</strong> Prepares Cold Decommission requests if a pool exceeds its hold grace timer.
                  </li>
                </ul>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={autopilotBusy}
                onClick={() => setConfirmMainnetAutopilotOpen(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                Keep Autopilot Paused
              </button>
              <button
                type="button"
                disabled={autopilotBusy}
                onClick={() => void executeAutopilotToggle(true)}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                {autopilotBusy ? 'Enabling…' : 'Confirm Enable Mainnet Autopilot'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
