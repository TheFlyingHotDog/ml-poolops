import {
  AlertTriangle,
  BatteryCharging,
  BookOpen,
  CheckCircle2,
  Circle,
  Compass,
  FileText,
  KeyRound,
  LayoutDashboard,
  Pause,
  Play,
  RefreshCw,
  Settings,
  ShieldAlert,
  Smartphone,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AppUpdateNoticeBanner } from './components/AppUpdateNoticeBanner';
import { TopSummaryRibbon } from './components/TopSummaryRibbon';
import { ApiError, api } from './lib/api';
import { detectSecretClipboardPayload, formatAddressPreviewEnds } from './shared/clipboardSecurity';
import { computeAutoFillCapMlClient, type OperatorGuideTopic } from './shared/overviewClarity';
import type {
  AutoFillPoolSelection,
  DesktopPowerEventPayload,
  DesktopPowerEventType,
  HarvestThresholdPreset,
  HoldDurationOption,
  HudTabId,
  LaunchThresholdPreset,
  OrchestratorState,
  PoolLaunchBehavior,
  RewardStrategyMode,
  UnstakeSelfDelegationDestination,
  UnstakeSelfDelegationMode,
  WalletRpcAuthMode,
} from './shared/types';
import type { DesktopPreferencesPayload } from './types/electron';

const CommandCenter = lazy(() =>
  import('./components/CommandCenter').then((m) => ({ default: m.CommandCenter }))
);
const WalletsVault = lazy(() =>
  import('./components/WalletsVault').then((m) => ({ default: m.WalletsVault }))
);
const MobileCompanion = lazy(() =>
  import('./components/MobileCompanion').then((m) => ({ default: m.MobileCompanion }))
);
const AuditLogs = lazy(() =>
  import('./components/AuditLogs').then((m) => ({ default: m.AuditLogs }))
);
const SystemSettings = lazy(() =>
  import('./components/SystemSettings').then((m) => ({ default: m.SystemSettings }))
);
const OnboardingModal = lazy(() =>
  import('./components/OnboardingModal').then((m) => ({ default: m.OnboardingModal }))
);
const OperatorGuideModal = lazy(() =>
  import('./components/OperatorGuideModal').then((m) => ({ default: m.OperatorGuideModal }))
);

const NAV_TABS: Array<{ id: HudTabId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'wallets', label: 'Wallets & Custody', icon: KeyRound },
  { id: 'companion', label: 'Mobile Companion', icon: Smartphone },
  { id: 'activity', label: 'Activity & Tax', icon: FileText },
  { id: 'system', label: 'System & Settings', icon: Settings },
];

export default function App() {
  const [state, setState] = useState<OrchestratorState | null>(null);
  const [activeTab, setActiveTab] = useState<HudTabId>('overview');
  const [advancedMode, setAdvancedMode] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [operatorGuide, setOperatorGuide] = useState<{
    open: boolean;
    topic: OperatorGuideTopic | 'all';
  }>({ open: false, topic: 'all' });
  const [connectError, setConnectError] = useState<{
    kind: 'auth_401' | 'unreachable';
    message: string;
  } | null>(null);
  const [errorBanner, setErrorBanner] = useState<{
    message: string;
    persistent: boolean;
    severity: 'warning' | 'critical';
  } | null>(null);
  const [desktopIpcWarning, setDesktopIpcWarning] = useState<string | null>(null);
  const [powerNotice, setPowerNotice] = useState<{
    event: DesktopPowerEventType;
    severity: 'info' | 'warning' | 'critical';
    title: string;
    detail: string;
    at: string;
  } | null>(null);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [confirmMainnetAutopilotOpen, setConfirmMainnetAutopilotOpen] = useState(false);
  const [bannerBusyKey, setBannerBusyKey] = useState<string | null>(null);
  const [appUpdateDismissBusy, setAppUpdateDismissBusy] = useState(false);
  const errorTimerRef = useRef<number | null>(null);
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const pollEpochRef = useRef<number>(0);
  const connectFailCountRef = useRef<number>(0);
  const hasLoadedStateRef = useRef<boolean>(false);
  const lastSyncedDesktopPrefsRef = useRef<DesktopPreferencesPayload | null>(null);

  const applyMutationState = useCallback((next: OrchestratorState) => {
    pollEpochRef.current += 1;
    hasLoadedStateRef.current = true;
    setConnectError(null);
    setState(next);
  }, []);

  const showError = useCallback(
    (err: unknown, opts?: { persistent?: boolean; severity?: 'warning' | 'critical' }) => {
      const message = err instanceof Error ? err.message : String(err || 'Action failed.');
      const looksCritical =
        opts?.persistent === true ||
        opts?.severity === 'critical' ||
        /\b401\b|unauthorized|session token|firewall|clock|disk|brake|vault|seed|key|clipboard|secret|paste blocked|security|exposure|shutdown|quiesce|electron|ipc|mainnet|guard/i.test(
          message
        );
      const persistent = opts?.persistent ?? looksCritical;
      const severity: 'warning' | 'critical' = opts?.severity ?? (looksCritical ? 'critical' : 'warning');

      setErrorBanner({ message, persistent, severity });
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
      if (!persistent) {
        errorTimerRef.current = window.setTimeout(() => {
          setErrorBanner(null);
          errorTimerRef.current = null;
        }, 8000);
      }
    },
    []
  );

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
      connectFailCountRef.current = 0;
      hasLoadedStateRef.current = true;
      setConnectError(null);
      if (pollEpochRef.current === startEpoch) {
        setState(data);
      }
    } catch (err) {
      connectFailCountRef.current += 1;
      const status =
        err &&
        typeof err === 'object' &&
        'status' in err &&
        typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : null;
      const message = err instanceof Error ? err.message : 'Unable to reach local backend.';
      const isAuth401 =
        status === 401 ||
        /\b401\b|unauthorized desktop session|unauthorized|desktop session token/i.test(message);

      if (isAuth401) {
        setConnectError({ kind: 'auth_401', message });
        if (hasLoadedStateRef.current) {
          showError(
            new Error(
              'Desktop session authorization rejected (HTTP 401). Launch ML-PoolOps via ML-PoolOps.exe or verify DESKTOP_SESSION_TOKEN.'
            ),
            { persistent: true, severity: 'critical' }
          );
        }
      } else if (connectFailCountRef.current >= 2) {
        // M26: Surface backend disconnect/error even after initial state has loaded so stale balances are never hidden silently
        setConnectError({ kind: 'unreachable', message });
      }
    }
  }, [showError]);

  useEffect(() => {
    void fetchState();
    const poll = window.setInterval(() => {
      void fetchState();
    }, 2000);
    return () => window.clearInterval(poll);
  }, [fetchState]);

  useEffect(() => {
    const desktop = window.mlDesktop;
    const unsubPower = desktop?.onPowerEvent?.((payload: DesktopPowerEventPayload) => {
      const at = payload.timestampIso || new Date().toISOString();
      const pctSuffix =
        typeof payload.batteryPercent === 'number'
          ? ` (${Math.round(payload.batteryPercent)}% remaining${
              typeof payload.estimatedRuntimeMinutes === 'number'
                ? `, ~${Math.round(payload.estimatedRuntimeMinutes)} min`
                : ''
            })`
          : '';

      switch (payload.event) {
        case 'on-battery':
          setPowerNotice({
            event: 'on-battery',
            severity: 'warning',
            title: `Running on Battery / UPS${pctSuffix}`,
            detail:
              'Monitoring critical power threshold to gracefully quiesce staking if power drops low.',
            at,
          });
          void fetchState();
          break;
        case 'on-ac':
          setPowerNotice({
            event: 'on-ac',
            severity: 'info',
            title: 'AC Mains Power Restored',
            detail: 'Host switched back to AC power. Normal power monitoring resumed.',
            at,
          });
          void fetchState();
          break;
        case 'lock-screen':
          // P-3: Broadcast secret-scrub signal to all mounted views when Windows workstation locks
          window.dispatchEvent(
            new CustomEvent('ml-poolops:scrub-secrets', { detail: { reason: 'lock-screen' } })
          );
          break;
        case 'suspend':
          window.dispatchEvent(
            new CustomEvent('ml-poolops:scrub-secrets', { detail: { reason: 'suspend' } })
          );
          setPowerNotice({
            event: 'suspend',
            severity: 'warning',
            title: 'Host Entering Sleep / Suspend',
            detail: 'Mintlayer PoS block signing pauses while the host is asleep.',
            at,
          });
          break;
        case 'resume':
          setPowerNotice({
            event: 'resume',
            severity: 'info',
            title: 'Resumed from Sleep — Verifying Node Health',
            detail: 'Re-checking system clock drift, peer count, and hot wallet lock status.',
            at,
          });
          void fetchState();
          break;
        case 'shutdown':
          window.dispatchEvent(
            new CustomEvent('ml-poolops:scrub-secrets', { detail: { reason: 'shutdown' } })
          );
          setPowerNotice({
            event: 'shutdown',
            severity: 'critical',
            title: 'Windows Shutdown / Restart Signaled',
            detail: 'Coordinating graceful staking quiesce and state flush.',
            at,
          });
          break;
        default:
          break;
      }
    });

    return () => {
      unsubPower?.();
    };
  }, [fetchState]);

  const liveStakingActive = state
    ? state.liveDaemonWallet.stakingStatus === 'staking' ||
      (state.liveDaemonWallet.stakingStatus === 'unknown' &&
        state.startupController.stakingPhase.verifiedActive &&
        !state.liveDaemonWallet.walletLocked &&
        state.pools.some(
          (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
        ))
    : false;

  const desiredMinimizeToTray = state?.watchdogConfig.minimizeToTrayOnClose;
  const desiredKeepAwake = state?.watchdogConfig.keepPcAwakeWhileStaking;
  const desiredAutoResume = state?.watchdogConfig.autoResumeAfterReboot;
  const hasState = Boolean(state);

  // Sync essential desktop preferences via Electron IPC
  useEffect(() => {
    if (!hasState || !window.mlDesktop?.isElectron) return;
    const nextSnapshot: DesktopPreferencesPayload = {
      minimizeToTrayOnClose: desiredMinimizeToTray,
      keepPcAwakeWhileStaking: desiredKeepAwake,
      autoResumeAfterReboot: desiredAutoResume,
      stakingActive: liveStakingActive,
    };

    const prev = lastSyncedDesktopPrefsRef.current;
    const delta: DesktopPreferencesPayload = {};
    if (!prev) {
      Object.assign(delta, nextSnapshot);
    } else {
      if (prev.minimizeToTrayOnClose !== nextSnapshot.minimizeToTrayOnClose) {
        delta.minimizeToTrayOnClose = nextSnapshot.minimizeToTrayOnClose;
      }
      if (prev.keepPcAwakeWhileStaking !== nextSnapshot.keepPcAwakeWhileStaking) {
        delta.keepPcAwakeWhileStaking = nextSnapshot.keepPcAwakeWhileStaking;
      }
      if (prev.autoResumeAfterReboot !== nextSnapshot.autoResumeAfterReboot) {
        delta.autoResumeAfterReboot = nextSnapshot.autoResumeAfterReboot;
      }
      if (prev.stakingActive !== nextSnapshot.stakingActive) {
        delta.stakingActive = nextSnapshot.stakingActive;
      }
    }

    if (Object.keys(delta).length === 0) return;

    let cancelled = false;
    void window.mlDesktop
      .syncDesktopPreferences(delta)
      .then((runtimeStatus) => {
        if (cancelled) return;
        lastSyncedDesktopPrefsRef.current = nextSnapshot;
        if (runtimeStatus?.loginItemError && nextSnapshot.autoResumeAfterReboot) {
          setDesktopIpcWarning(
            `Windows Login Item sync warning: ${runtimeStatus.loginItemError}`
          );
        } else {
          setDesktopIpcWarning(null);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setDesktopIpcWarning(
          `Desktop shell preference sync failed: ${
            err instanceof Error ? err.message : 'Electron IPC error'
          }`
        );
      });

    return () => {
      cancelled = true;
    };
  }, [
    hasState,
    desiredMinimizeToTray,
    desiredKeepAwake,
    desiredAutoResume,
    liveStakingActive,
  ]);

  useEffect(() => {
    const handleGlobalPasteGuard = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      const isSecretPasswordField =
        (target instanceof HTMLInputElement && target.type.toLowerCase() === 'password') ||
        Boolean(target.closest('[data-secret-input="password"]'));
      const allowsSecretPaste = Boolean(target.closest('[data-allow-secret-paste="true"]'));
      const isEditableTarget =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target.isContentEditable;
      if (!isEditableTarget || allowsSecretPaste) return;

      const text = event.clipboardData?.getData('text/plain') || '';
      if (!text) return;
      const check = detectSecretClipboardPayload(text);
      if (isSecretPasswordField) {
        // P-5: Inside password/passphrase inputs, allow normal passwords (even when visibility toggle
        // flips type="password" to type="text"), but block pasting 12–24 word recovery seeds,
        // private keys, .mlvault JSON, or live bearer tokens into password fields.
        if (check.isSecret && check.cloudSyncForbidden) {
          event.preventDefault();
          event.stopPropagation();
          showError(
            new Error(
              'Paste blocked for your safety: do not paste a recovery seed phrase or private key into a password or passphrase field.'
            ),
            { persistent: true, severity: 'critical' }
          );
        }
        return;
      }
      if (check.isSecret) {
        event.preventDefault();
        event.stopPropagation();
        showError(
          new Error(
            check.reason ||
              'Paste blocked for your safety: recovery phrase or private key detected.'
          ),
          { persistent: true, severity: 'critical' }
        );
      }
    };

    document.addEventListener('paste', handleGlobalPasteGuard, true);
    return () => {
      document.removeEventListener('paste', handleGlobalPasteGuard, true);
    };
  }, [showError]);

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
    if (nextEnabled) {
      setConfirmMainnetAutopilotOpen(true);
      return;
    }
    void executeAutopilotToggle(nextEnabled);
  };

  const handleInstallCore = async (autoStart = true) => {
    pollEpochRef.current += 1;
    try {
      const next = await api.installCoreDaemons(autoStart);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleStartCore = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.startCoreDaemons();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleStopCore = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.stopCoreDaemons();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleRestartCore = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.restartCoreDaemons();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleDismissWalletUnlockNotice = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.dismissWalletUnlockNotice();
      applyMutationState(next);
    } catch (err) {
      showError(err);
    }
  };

  const handleDismissAppUpdateNotice = async (versionTag: string) => {
    const lockKey = 'banner_app_update_dismiss';
    if (inFlightKeysRef.current.has(lockKey)) return;
    inFlightKeysRef.current.add(lockKey);
    setAppUpdateDismissBusy(true);
    pollEpochRef.current += 1;
    try {
      const next = await api.dismissAppUpdateNotice(versionTag);
      applyMutationState(next);
    } catch (err) {
      showError(err);
    } finally {
      inFlightKeysRef.current.delete(lockKey);
      setAppUpdateDismissBusy(false);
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
  }): Promise<{ ok: boolean; error?: string }> => {
    const lockKey = 'create_mainnet_pool_confirmed';
    if (inFlightKeysRef.current.has(lockKey)) {
      return { ok: false, error: 'A Mainnet pool deployment is already in progress.' };
    }
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const next = await api.createMainnetPoolConfirmed(opts);
      applyMutationState(next);
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'Mainnet pool deployment failed.');
      showError(err);
      return { ok: false, error: message };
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
    confirmAutoLaunch?: boolean;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    autoFillTargetSaturationPct?: number;
    autoFillPoolSelection?: AutoFillPoolSelection;
    autoFillTargetPoolId?: string | null;
    autoFillMinBatchMl?: number;
    autoTrimExcessSelfDelegationEnabled?: boolean;
    autoTrimThresholdMl?: number;
  }): Promise<{ ok: boolean; error?: string }> => {
    pollEpochRef.current += 1;
    try {
      const next = await api.updateRewardStrategy(partial);
      applyMutationState(next);
      return { ok: true };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : String(err || 'Could not update reward strategy.');
      showError(err);
      return { ok: false, error: message };
    }
  };

  const handleLaunchReadyPool = async (): Promise<{ ok: boolean; error?: string }> => {
    const lockKey = 'launch_ready_pool';
    if (inFlightKeysRef.current.has(lockKey)) {
      return { ok: false, error: 'A Mainnet pool launch is already in progress.' };
    }
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const next = await api.launchReadyPool();
      applyMutationState(next);
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'Mainnet pool launch failed.');
      showError(err);
      return { ok: false, error: message };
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

  const handleFleetStakingAction = async (
    action: 'pause_maintenance' | 'resume_staking'
  ): Promise<boolean> => {
    const lockKey = 'fleet:staking';
    if (inFlightKeysRef.current.has(lockKey)) return false;
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const next = await api.fleetStakingAction(action);
      applyMutationState(next);
      return true;
    } catch (err) {
      showError(err);
      return false;
    } finally {
      inFlightKeysRef.current.delete(lockKey);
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

  const handleTopUpPoolSelfDelegation = async (
    poolId: string,
    amountMl: number
  ): Promise<{ ok: boolean; error?: string; deferred?: boolean; message?: string | null }> => {
    const lockKey = `pool:${poolId}:top_up`;
    if (inFlightKeysRef.current.has(lockKey)) {
      return { ok: false, error: 'A self-delegation top-up for this pool is already in progress.' };
    }
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const res = await api.topUpPoolSelfDelegation(poolId, amountMl);
      if (res.state) {
        applyMutationState(res.state);
      }
      return { ok: true, deferred: Boolean(res.deferred), message: res.message ?? null };
    } catch (err) {
      if (err instanceof ApiError && err.data && typeof err.data === 'object') {
        const errState = (err.data as { state?: OrchestratorState }).state;
        if (errState && typeof errState === 'object') {
          applyMutationState(errState);
        }
      }
      const message =
        err instanceof Error ? err.message : String(err || 'Self-delegation top-up failed.');
      showError(err);
      return { ok: false, error: message };
    } finally {
      inFlightKeysRef.current.delete(lockKey);
    }
  };

  const handleUnstakePoolSelfDelegation = async (
    poolId: string,
    opts: {
      mode: UnstakeSelfDelegationMode;
      amountMl?: number;
      destination?: UnstakeSelfDelegationDestination;
    }
  ): Promise<{
    ok: boolean;
    error?: string;
    txId?: string | null;
    unstakedMl?: number;
    rpcMethod?: 'delegation_withdraw' | 'staking_sweep_delegation' | null;
    destinationAddress?: string | null;
  }> => {
    const lockKey = `pool:${poolId}:unstake`;
    if (inFlightKeysRef.current.has(lockKey)) {
      return {
        ok: false,
        error: 'A self-delegation unstake or sweep for this pool is already in progress.',
      };
    }
    inFlightKeysRef.current.add(lockKey);
    pollEpochRef.current += 1;
    try {
      const res = await api.unstakePoolSelfDelegation(poolId, opts);
      if (res.state) {
        applyMutationState(res.state);
      }
      return {
        ok: true,
        txId: res.txId ?? null,
        unstakedMl: res.unstakedMl,
        rpcMethod: res.rpcMethod ?? null,
        destinationAddress: res.destinationAddress ?? null,
      };
    } catch (err) {
      if (err instanceof ApiError && err.data && typeof err.data === 'object') {
        const errState = (err.data as { state?: OrchestratorState }).state;
        if (errState && typeof errState === 'object') {
          applyMutationState(errState);
        }
      }
      const message =
        err instanceof Error ? err.message : String(err || 'Self-delegation unstake failed.');
      showError(err);
      return { ok: false, error: message };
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

  const handleRedetectConfigSync = async () => {
    pollEpochRef.current += 1;
    try {
      const next = await api.redetectConfigSync();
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

  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090d16] p-6 text-slate-300">
        {connectError?.kind === 'auth_401' ? (
          <div
            role="alert"
            className="w-full max-w-xl space-y-4 rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl"
          >
            <div className="flex items-start gap-3">
              <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-1.5">
                <h1 className="font-display text-lg font-semibold text-white">
                  Desktop Session Token Required (HTTP 401)
                </h1>
                <p className="text-xs leading-relaxed text-slate-300">
                  ML-PoolOps restricts local <span className="font-mono text-sky-300">127.0.0.1</span>{' '}
                  API access to the authenticated desktop window using an ephemeral 256-bit session token.
                </p>
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px] text-amber-300/90">
              Server response: {connectError.message}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void fetchState()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/45 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-200 hover:bg-sky-500/25"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Retry Connection</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="max-w-md space-y-3 text-center">
            <p className="font-display text-lg font-semibold text-white">ML-PoolOps</p>
            <p className="text-xs text-slate-400">
              Connecting to local Mintlayer orchestrator engine on 127.0.0.1…
            </p>
            {connectError?.kind === 'unreachable' && (
              <div className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/25 p-3 text-left text-xs text-amber-200">
                <div className="font-semibold text-amber-100">
                  Local orchestrator backend not responding yet
                </div>
                <p className="text-[11px] text-amber-200/85">
                  Retrying automatically every 2 seconds ({connectError.message}).
                </p>
                <button
                  type="button"
                  onClick={() => void fetchState()}
                  className="inline-flex items-center gap-1 rounded border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/25"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>Retry Now</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const checklist = state.onboardingChecklist;
  const completedSteps = [
    checklist.daemonConnectedDone,
    checklist.walletsConfiguredDone,
    checklist.pcWatchdogDone,
    Boolean(checklist.companionPairedDone),
  ].filter(Boolean).length;

  const activeNavMeta = NAV_TABS.find((t) => t.id === activeTab) || NAV_TABS[0];

  return (
    <div className="flex min-h-screen bg-[#090d16] text-slate-100">
      {/* Left Desktop Sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-slate-800/90 bg-[#0c1220] lg:flex">
        <div className="border-b border-slate-800/90 px-5 py-4">
          <div className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap">
            ML-PoolOps
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            Mintlayer Pool Orchestrator
          </div>
        </div>

        {/* 5 Streamlined Primary Tabs */}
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

        {/* Persistent Setup Checklist */}
        <div className="border-t border-slate-800/90 p-4">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-200">Setup Checklist</span>
            <span className="font-mono text-emerald-400">{completedSteps}/4</span>
          </div>
          <ul className="mt-2.5 space-y-2 text-[11px]">
            {[
              {
                label: '1. Local Daemons',
                done: checklist.daemonConnectedDone,
                tab: 'system' as HudTabId,
              },
              {
                label: '2. Main & Cold Wallets',
                done: checklist.walletsConfiguredDone,
                tab: 'wallets' as HudTabId,
              },
              {
                label: '3. Windows Uptime',
                done: checklist.pcWatchdogDone,
                tab: 'system' as HudTabId,
              },
              {
                label: '4. Mobile Companion',
                done: Boolean(checklist.companionPairedDone),
                tab: 'companion' as HudTabId,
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
              onClick={() => setOperatorGuide({ open: true, topic: 'all' })}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20"
            >
              <BookOpen className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
              <span>Operator Guide</span>
            </button>
            <button
              type="button"
              onClick={() => setOnboardingOpen(true)}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <Compass className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
              <span>Open Setup Guide</span>
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Streamlined Top Header: Breadcrumb + Simple/Advanced Toggle + Autopilot */}
        <header className="sticky top-0 z-30 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/90 bg-[#0b1120] px-5 py-3">
          <div className="flex items-center gap-2 text-sm">
            <span className="font-display font-semibold text-white lg:hidden">ML-PoolOps</span>
            <span className="text-slate-600 lg:hidden" aria-hidden="true">/</span>
            <span className="font-medium text-slate-200 whitespace-nowrap">
              {activeNavMeta.label}
            </span>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2.5">
            {/* In-App Operator Guide / Quick Reference */}
            <button
              type="button"
              onClick={() => setOperatorGuide({ open: true, topic: 'all' })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#090d16] px-2.5 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap transition-colors hover:border-sky-500/60 hover:text-sky-200"
            >
              <BookOpen className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
              <span>Operator Guide</span>
            </button>

            {/* Simple | Advanced Toggle */}
            <div
              role="group"
              aria-label="View complexity"
              className="inline-flex rounded-lg border border-slate-700 bg-[#090d16] p-0.5 text-xs"
            >
              <button
                type="button"
                aria-pressed={!advancedMode}
                onClick={() => setAdvancedMode(false)}
                className={`rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors ${
                  !advancedMode
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Simple
              </button>
              <button
                type="button"
                aria-pressed={advancedMode}
                onClick={() => setAdvancedMode(true)}
                className={`rounded-md px-2.5 py-1 font-medium whitespace-nowrap transition-colors ${
                  advancedMode
                    ? 'bg-sky-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                Advanced
              </button>
            </div>

            {/* Autopilot Toggle */}
            <button
              type="button"
              disabled={autopilotBusy}
              onClick={handleAutopilotToggle}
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

        {/* M26: Surface live backend disconnection clearly after initial state load */}
        {connectError?.kind === 'unreachable' && (
          <div
            role="alert"
            className="border-b border-rose-500/50 bg-rose-950/60 px-5 py-2.5 text-xs text-rose-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span>
                  <strong className="text-white">Local Orchestrator Disconnected:</strong>{' '}
                  {connectError.message} Displayed balances and staking status may be stale while reconnecting.
                </span>
              </div>
              <button
                type="button"
                onClick={() => void fetchState()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Retry Now</span>
              </button>
            </div>
          </div>
        )}

        {/* Post-Reboot / Auto-Resume Encrypted Hot Wallet Unlock Notice */}
        {state.daemonManager?.walletNeedsUnlockNotice && (
          <div
            role="status"
            className="border-b border-amber-500/45 bg-amber-950/40 px-5 py-2.5 text-xs text-amber-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <KeyRound className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  <strong className="text-white">Mintlayer Node is synced and running.</strong>{' '}
                  Unlock your encrypted hot wallet on the Wallets tab to resume PoS staking.
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('wallets')}
                  className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 whitespace-nowrap hover:bg-amber-400"
                >
                  Go to Wallets
                </button>
                <button
                  type="button"
                  aria-label="Dismiss wallet unlock notice"
                  onClick={() => void handleDismissWalletUnlockNotice()}
                  className="rounded p-1 text-amber-200 hover:bg-amber-900/50 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Read-Only ML-PoolOps Desktop Update Available Notice */}
        <AppUpdateNoticeBanner
          appUpdater={state.configSync.appUpdater}
          onDismiss={handleDismissAppUpdateNotice}
          dismissBusy={appUpdateDismissBusy}
        />

        {/* Top Summary Ribbon */}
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

        {/* Low-Disk Emergency Brake or Resource Warning */}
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
                onClick={() => setActiveTab('system')}
                className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                Open System &amp; Settings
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
                  <strong className="text-white">PC Resource Warning:</strong>{' '}
                  {state.resourceGuard.warnings[0] ||
                    'System memory or free SSD storage crossed its safety threshold.'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('system')}
                className="rounded border border-amber-400/40 bg-amber-950/50 px-2.5 py-1 text-[11px] font-medium text-amber-200 whitespace-nowrap hover:bg-amber-900/50"
              >
                Inspect System
              </button>
            </div>
          </div>
        )}

        {/* CRITICAL Host Exposure Alert: Non-Loopback RPC Socket Detected */}
        {((state.hostExposureAudit?.exposedRpcSockets?.length ??
          state.safeguards.hostExposure?.exposedRpcSockets?.length ??
          0) > 0) && (
          <div
            role="alert"
            className="border-b border-rose-500/60 bg-rose-950/65 px-6 py-3 text-xs text-rose-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <span className="font-semibold text-white">
                    CRITICAL: Non-Loopback Mintlayer RPC Socket Detected
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    RPC ports must remain strictly bound to 127.0.0.1 loopback. Re-bind your daemons to 127.0.0.1 immediately.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('system')}
                className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                Inspect in System
              </button>
            </div>
          </div>
        )}

        {/* System Clock Drift PoS Slot Guard Banner */}
        {state.safeguards.clockDrift.alertActive && (
          <div className="border-b border-rose-500/50 bg-rose-950/55 px-6 py-3 text-xs text-rose-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <span className="font-semibold text-white">
                    System Clock Drift Alert (
                    {state.safeguards.clockDrift.driftMs >= 0 ? '+' : ''}
                    {(state.safeguards.clockDrift.driftMs / 1000).toFixed(2)}s &gt;{' '}
                    {((state.safeguards.clockDrift.maxAllowedDriftMs || 1500) / 1000).toFixed(1)}s PoS Limit)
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
                      showError(new Error(res.message || 'Windows clock sync failed.'), {
                        persistent: true,
                        severity: 'critical',
                      });
                    }
                  } catch (err) {
                    showError(err, { persistent: true, severity: 'critical' });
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

        {/* Low Peer Count Warning Banner */}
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
                    showError(err, { persistent: true });
                  } finally {
                    inFlightKeysRef.current.delete(lockKey);
                    setBannerBusyKey(null);
                  }
                }}
                className="rounded-lg border border-amber-400/45 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-200 whitespace-nowrap hover:bg-amber-500/25 disabled:opacity-50"
              >
                {bannerBusyKey === 'firewall_check' ? 'Refreshing…' : 'Refresh Peers'}
              </button>
            </div>
          </div>
        )}

        {/* Desktop Power Event Banner */}
        {powerNotice && (
          <div
            role={powerNotice.severity === 'critical' ? 'alert' : 'status'}
            className={`border-b px-6 py-2.5 text-xs ${
              powerNotice.severity === 'critical'
                ? 'border-rose-500/50 bg-rose-950/50 text-rose-100'
                : powerNotice.severity === 'warning'
                  ? 'border-amber-500/45 bg-amber-950/40 text-amber-100'
                  : 'border-sky-500/35 bg-sky-950/30 text-sky-100'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2">
                <BatteryCharging className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <div>
                  <strong className="text-white">{powerNotice.title}:</strong> {powerNotice.detail}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('system')}
                  className="rounded border border-slate-600/60 bg-slate-900/60 px-2.5 py-1 text-[11px] font-medium text-slate-100 whitespace-nowrap hover:bg-slate-800"
                >
                  Open System
                </button>
                <button
                  type="button"
                  aria-label="Dismiss power event notice"
                  onClick={() => setPowerNotice(null)}
                  className="inline-flex items-center justify-center rounded border border-slate-700/60 bg-slate-900/50 p-1 text-slate-300 hover:bg-slate-800 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Electron IPC Warning */}
        {desktopIpcWarning && (
          <div
            role="status"
            className="border-b border-amber-500/40 bg-amber-950/30 px-6 py-2 text-xs text-amber-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>{desktopIpcWarning}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss desktop IPC warning"
                onClick={() => setDesktopIpcWarning(null)}
                className="inline-flex items-center justify-center rounded border border-amber-400/35 bg-amber-950/50 p-1 text-amber-200 hover:bg-amber-900/60"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Fresh Install First-Time Setup Banner */}
        {state.vault.isFreshInstallUnconfigured && (
          <div className="border-b border-sky-500/30 bg-sky-950/25 px-6 py-2.5 text-xs text-sky-100">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Compass className="h-4 w-4 shrink-0 text-sky-400" />
                <span>
                  <strong className="text-white">Fresh Install Ready:</strong>{' '}
                  Enter your own <span className="font-mono text-sky-300">mtc1…</span> Main &amp; Cold addresses in Wallets &amp; Custody
                  {state.daemonManager?.nodeRunning || state.daemonManager?.installed
                    ? ' to finish configuring custody.'
                    : ', and install/start Mintlayer Core in Overview to get started.'}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setOnboardingOpen(true)}
                  className="rounded-lg border border-sky-400/40 bg-sky-500/15 px-3 py-1 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25"
                >
                  Setup Guide
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('wallets')}
                  className="rounded-lg bg-sky-600 px-3 py-1 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500"
                >
                  Configure Wallets
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Action / Security Error Banner */}
        {errorBanner && (
          <div
            role="alert"
            className={`border-b px-6 py-2.5 text-xs ${
              errorBanner.severity === 'critical'
                ? 'border-rose-500/50 bg-rose-950/45 text-rose-100'
                : 'border-amber-500/35 bg-amber-950/35 text-amber-100'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    errorBanner.severity === 'critical' ? 'text-rose-400' : 'text-amber-400'
                  }`}
                />
                <span className="min-w-0 leading-relaxed">{errorBanner.message}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss error banner"
                onClick={() => {
                  if (errorTimerRef.current !== null) {
                    window.clearTimeout(errorTimerRef.current);
                    errorTimerRef.current = null;
                  }
                  setErrorBanner(null);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-600/60 bg-slate-900/60 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
                <span>Dismiss</span>
              </button>
            </div>
          </div>
        )}

        {/* Active Tab Content */}
        <main className="mx-auto w-full max-w-[1440px] flex-1 p-5 lg:p-6">
          <Suspense
            fallback={
              <div className="flex min-h-[320px] items-center justify-center rounded-xl border border-slate-800/80 bg-[#0d1424]/70 text-xs text-slate-400">
                Loading view…
              </div>
            }
          >
            {activeTab === 'overview' && (
              <CommandCenter
                state={state}
                advancedMode={advancedMode}
                onUpdateRewardStrategy={handleUpdateRewardStrategy}
                onLaunchReadyPool={handleLaunchReadyPool}
                onCreateMainnetPoolConfirmed={handleCreateMainnetPoolConfirmed}
                onRefreshLiveMlPrice={handleRefreshLiveMlPrice}
                onRefreshIndexer={handleRefreshIndexer}
                onUpdateGlobalConfig={handleUpdateConfig}
                onApplyOptimalPreset={handleApplyOptimal}
                onApplyFairMarketPreset={handleApplyFairMarket}
                onUpdatePoolPolicy={handleUpdatePoolPolicy}
                onFleetStakingAction={handleFleetStakingAction}
                onPoolAction={handlePoolAction}
                onTopUpPoolSelfDelegation={handleTopUpPoolSelfDelegation}
                onUnstakePoolSelfDelegation={handleUnstakePoolSelfDelegation}
                onInstallCore={handleInstallCore}
                onStartCore={handleStartCore}
                onStopCore={handleStopCore}
                onRestartCore={handleRestartCore}
                onNavigateTab={(tab) => setActiveTab(tab)}
                onOpenGuide={(topic) =>
                  setOperatorGuide({ open: true, topic: topic ?? 'all' })
                }
              />
            )}

            {activeTab === 'wallets' && (
              <WalletsVault
                state={state}
                onStateChange={(next) => applyMutationState(next)}
              />
            )}

            {activeTab === 'companion' && (
              <MobileCompanion state={state} onStateChange={setState} />
            )}

            {activeTab === 'activity' && <AuditLogs state={state} />}

            {activeTab === 'system' && (
              <SystemSettings
                state={state}
                advancedMode={advancedMode}
                onStateChange={(next) => applyMutationState(next)}
                onUpdateWatchdog={handleUpdateWatchdog}
                onRedetectConfigSync={handleRedetectConfigSync}
                onSetAuthMode={handleSetAuthMode}
                onUpdateResourceGuard={handleUpdateResourceGuard}
                onInstallCore={handleInstallCore}
                onStartCore={handleStartCore}
                onStopCore={handleStopCore}
                onRestartCore={handleRestartCore}
              />
            )}
          </Suspense>
        </main>
      </div>

      {/* First-Time Setup Wizard */}
      {onboardingOpen && (
        <Suspense fallback={null}>
          <OnboardingModal
            open={onboardingOpen}
            state={state}
            onClose={() => setOnboardingOpen(false)}
            onNavigateTab={(tab) => setActiveTab(tab)}
            onStateChange={(next) => applyMutationState(next)}
          />
        </Suspense>
      )}

      {/* Ongoing In-App Operator Guide / Quick Reference */}
      {operatorGuide.open && (
        <Suspense fallback={null}>
          <OperatorGuideModal
            open={operatorGuide.open}
            state={state}
            initialTopic={operatorGuide.topic}
            onClose={() => setOperatorGuide((prev) => ({ ...prev, open: false }))}
            onNavigateTab={(tab) => setActiveTab(tab)}
            onOpenSetupWizard={() => setOnboardingOpen(true)}
          />
        </Suspense>
      )}

      {/* Confirmation Modal: Enable Autopilot on Live Mainnet */}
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
                      : `Compound & Grow Fleet (Auto-Fill: ${
                          state.rewardStrategy.mode === 'auto_fill_pools'
                            ? `ON — stake spendable Staging ML >= ${state.rewardStrategy.autoFillMinBatchMl.toLocaleString()} ML via delegation_stake up to ${state.rewardStrategy.autoFillTargetSaturationPct}% / ~${state.rewardStrategy.autoFillTargetCapMl.toLocaleString()} ML cap`
                            : 'OFF'
                        } · Auto-Launch: ${
                          state.rewardStrategy.launchBehavior === 'auto_launch'
                            ? `ON — up to ${state.rewardStrategy.maxPoolCap} pools at ${state.rewardStrategy.customLaunchThresholdMl.toLocaleString()} ML`
                            : `Notify & Hold at ${state.rewardStrategy.customLaunchThresholdMl.toLocaleString()} ML, cap ${state.rewardStrategy.maxPoolCap} pools`
                        })`}
                  </li>
                  {state.rewardStrategy.mode === 'auto_fill_pools' && (
                    <li>
                      • <strong className="text-white">Auto-Fill Self-Delegation Stakes:</strong> Automatically calls{' '}
                      <span className="font-mono">delegation_stake</span> (and{' '}
                      <span className="font-mono">delegation_create</span> if needed) from PC Staging Wallet into your{' '}
                      {state.rewardStrategy.autoFillPoolSelection === 'selected_pool'
                        ? 'selected pool'
                        : 'lowest-saturation active pool'}{' '}
                      while preserving dynamic gas reserves.
                    </li>
                  )}
                  {state.rewardStrategy.launchBehavior === 'auto_launch' &&
                    state.rewardStrategy.mode !== 'sweep_to_wallet' && (
                      <li className="rounded border border-amber-500/35 bg-amber-950/30 px-2.5 py-1.5 text-amber-100">
                        • <strong className="text-amber-300">Auto-Launch New Pools:</strong>{' '}
                        Automatically broadcasts <span className="font-mono">staking_create_pool</span>{' '}
                        (40,000 ML pledge +{' '}
                        {state.rewardStrategy.launchSelfDelegationMl.toLocaleString()} ML self-delg
                        per pool, up to {state.rewardStrategy.maxPoolCap} pools → Cold Decommission{' '}
                        <span className="font-mono">
                          {formatAddressPreviewEnds(
                            state.vault.coldDecommissionAddress || 'Not configured'
                          )}
                        </span>
                        ) once reserve meets{' '}
                        {state.rewardStrategy.customLaunchThresholdMl.toLocaleString()} ML.
                      </li>
                    )}
                  {state.rewardStrategy.autoTrimExcessSelfDelegationEnabled &&
                    state.rewardStrategy.mode !== 'sweep_to_wallet' && (
                      <li className="rounded border border-cyan-500/35 bg-cyan-950/30 px-2.5 py-1.5 text-cyan-100">
                        • <strong className="text-cyan-300">Auto-Trim Excess Self-Delegation:</strong>{' '}
                        Automatically calls <span className="font-mono">delegation_withdraw</span>{' '}
                        (or <span className="font-mono">staking_sweep_delegation</span> for a final
                        remainder; 7,200-block maturity lock) to PC Staging Wallet whenever an
                        active pool exceeds its {state.rewardStrategy.autoFillTargetSaturationPct}%
                        cap (~{computeAutoFillCapMlClient(state.rewardStrategy.autoFillTargetSaturationPct).toLocaleString()} ML) by{' '}
                        &gt;= {state.rewardStrategy.autoTrimThresholdMl.toLocaleString()} ML.
                      </li>
                    )}
                  <li>
                    • <strong className="text-white">Self-Delegation Harvests:</strong>{' '}
                    {state.rewardStrategy.mode === 'auto_fill_pools' ? (
                      <>
                        Leaves unfilled target pool rewards compounding in-place (zero 10-day lockup); calls{' '}
                        <span className="font-mono">delegation_withdraw</span> (7,200-block maturity lock) on{' '}
                        {state.rewardStrategy.autoFillPoolSelection === 'selected_pool'
                          ? 'non-target pools (and excess rewards above cap on the selected pool once full)'
                          : 'excess rewards above cap on saturated pools (preserving cap-holding stake)'}{' '}
                        once harvestable rewards reach threshold.
                      </>
                    ) : (
                      <>
                        Automatically calls <span className="font-mono">delegation_withdraw</span>{' '}
                        (7,200-block maturity lock) once rewards reach threshold.
                      </>
                    )}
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
