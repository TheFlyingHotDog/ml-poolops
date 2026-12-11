import {
  Activity,
  AlertTriangle,
  BatteryCharging,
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
  Lock,
  Pause,
  Play,
  RefreshCw,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Unlock,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { CommandCenter } from './components/CommandCenter';
import { useHoverHelp } from './components/HoverHelpProvider';
import type { HudTabId } from './components/OnboardingModal';
import { TopSummaryRibbon } from './components/TopSummaryRibbon';
import { api } from './lib/api';

const FleetTopology3D = lazy(() =>
  import('./components/FleetTopology3D').then((m) => ({ default: m.FleetTopology3D }))
);
const ProfitOptimizer = lazy(() =>
  import('./components/ProfitOptimizer').then((m) => ({ default: m.ProfitOptimizer }))
);
const OversaturationRules = lazy(() =>
  import('./components/OversaturationRules').then((m) => ({ default: m.OversaturationRules }))
);
const WalletsVault = lazy(() =>
  import('./components/WalletsVault').then((m) => ({ default: m.WalletsVault }))
);
const PcVpnProtection = lazy(() =>
  import('./components/PcVpnProtection').then((m) => ({ default: m.PcVpnProtection }))
);
const AuditLogs = lazy(() =>
  import('./components/AuditLogs').then((m) => ({ default: m.AuditLogs }))
);
const UserGuide = lazy(() =>
  import('./components/UserGuide').then((m) => ({ default: m.UserGuide }))
);
const OnboardingModal = lazy(() =>
  import('./components/OnboardingModal').then((m) => ({ default: m.OnboardingModal }))
);
import { detectSecretClipboardPayload, formatAddressPreviewEnds } from './shared/clipboardSecurity';
import type {
  DesktopPowerEventPayload,
  DesktopPowerEventType,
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
import type { DesktopPreferencesPayload, HudLockRequestedPayload } from './types/electron';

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
  const [hudLockState, setHudLockState] = useState<{
    locked: boolean;
    reason: HudLockRequestedPayload['reason'];
    lockedAt: string;
    idleSeconds?: number;
  } | null>(null);
  const [powerNotice, setPowerNotice] = useState<{
    event: DesktopPowerEventType;
    severity: 'info' | 'warning' | 'critical';
    title: string;
    detail: string;
    at: string;
  } | null>(null);
  const [modeSwitchBusy, setModeSwitchBusy] = useState(false);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [confirmMainnetModalOpen, setConfirmMainnetModalOpen] = useState(false);
  const [confirmMainnetAutopilotOpen, setConfirmMainnetAutopilotOpen] = useState(false);
  const [bannerBusyKey, setBannerBusyKey] = useState<string | null>(null);
  const [dismissedAppUpdateTag, setDismissedAppUpdateTag] = useState<string>(() => {
    try {
      return window.localStorage.getItem('ml_poolops_dismissed_app_update_tag') || '';
    } catch {
      return '';
    }
  });
  const [dismissedCanaryAlertKey, setDismissedCanaryAlertKey] = useState<string | null>(null);
  const [dismissedSpendAlertKey, setDismissedSpendAlertKey] = useState<string | null>(null);
  const [dismissedThermalCritical, setDismissedThermalCritical] = useState(false);
  const [dismissedBinaryIntegrityKey, setDismissedBinaryIntegrityKey] = useState<string | null>(
    null
  );
  const [dismissedSsdSmartCriticalKey, setDismissedSsdSmartCriticalKey] = useState<string | null>(
    null
  );
  const [dismissedBackupExposureKey, setDismissedBackupExposureKey] = useState<string | null>(
    null
  );
  const errorTimerRef = useRef<number | null>(null);
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const pollEpochRef = useRef<number>(0);
  const connectFailCountRef = useRef<number>(0);
  const hasLoadedStateRef = useRef<boolean>(false);
  const lastSyncedDesktopPrefsRef = useRef<DesktopPreferencesPayload | null>(null);
  const { hoverHelpEnabled, toggleHoverHelp } = useHoverHelp();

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
        /\b401\b|unauthorized|session token|vpn|firewall|clock|disk|brake|vault|seed|key|clipboard|secret|paste blocked|security|exposure|shutdown|quiesce|electron|ipc|mainnet|guard/i.test(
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
      } else if (!hasLoadedStateRef.current && connectFailCountRef.current >= 2) {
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

  const lockHudNow = useCallback(
    (
      reason: HudLockRequestedPayload['reason'],
      idleSeconds?: number,
      notifyMain = true
    ) => {
      const lockedAt = new Date().toISOString();
      setHudLockState({ locked: true, reason, lockedAt, idleSeconds });
      setConfirmMainnetModalOpen(false);
      setConfirmMainnetAutopilotOpen(false);
      setOnboardingOpen(false);
      window.dispatchEvent(
        new CustomEvent('ml-poolops:hud-lock', {
          detail: { reason, idleSeconds, lockedAt },
        })
      );
      void window.mlDesktop?.clearClipboard?.().catch(() => {});
      if (notifyMain) {
        void window.mlDesktop?.syncHudSecurity?.({ hudLocked: true }).catch(() => {});
      }
    },
    []
  );

  const handleUnlockHud = useCallback(() => {
    setHudLockState(null);
    void window.mlDesktop?.syncHudSecurity?.({ hudLocked: false }).catch(() => {});
  }, []);

  useEffect(() => {
    const desktop = window.mlDesktop;
    const unsubHudLock = desktop?.onHudLockRequested?.((payload) => {
      lockHudNow(payload?.reason || 'manual', payload?.idleSeconds, false);
    });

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
              'Running on Battery/UPS — monitoring critical power threshold to gracefully quiesce staking if power drops low.',
            at,
          });
          void fetchState();
          break;
        case 'on-ac':
          setPowerNotice({
            event: 'on-ac',
            severity: 'info',
            title: 'AC Mains Power Restored',
            detail: 'Host switched back to AC power. Normal staking power monitoring resumed.',
            at,
          });
          void fetchState();
          break;
        case 'suspend':
          setPowerNotice({
            event: 'suspend',
            severity: 'warning',
            title: 'Host Entering Sleep / Suspend',
            detail:
              'Windows sleep/suspend event received — Mintlayer PoS block signing pauses while the host is asleep.',
            at,
          });
          break;
        case 'resume':
          setPowerNotice({
            event: 'resume',
            severity: 'info',
            title: 'Resumed from Sleep — Verifying Node Health',
            detail:
              'Resumed from sleep — re-checking system clock drift, peer count, and hot wallet lock status.',
            at,
          });
          void fetchState();
          break;
        case 'shutdown':
          setPowerNotice({
            event: 'shutdown',
            severity: 'critical',
            title: 'Windows Shutdown / Restart Signaled',
            detail:
              'OS shutdown detected — coordinating graceful staking quiesce and state flush.',
            at,
          });
          break;
        default:
          break;
      }
    });

    const handleManualLockRequest = () => {
      lockHudNow('manual', undefined, true);
    };
    window.addEventListener('ml-poolops:request-hud-lock', handleManualLockRequest);

    return () => {
      unsubHudLock?.();
      unsubPower?.();
      window.removeEventListener('ml-poolops:request-hud-lock', handleManualLockRequest);
    };
  }, [fetchState, lockHudNow]);

  const liveStakingActive = state
    ? state.mode === 'mainnet'
      ? state.liveDaemonWallet.stakingStatus === 'staking' ||
        (state.liveDaemonWallet.stakingStatus === 'unknown' &&
          state.startupController.stakingPhase.verifiedActive &&
          !state.liveDaemonWallet.walletLocked &&
          state.pools.some(
            (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
          ))
      : state.pools.some(
          (p) => p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD'
        )
    : false;

  const desiredMinimizeToTray =
    state?.hudSecurity?.closeToTrayOnClose ?? state?.watchdogConfig.minimizeToTrayOnClose;
  const desiredKeepAwake = state?.watchdogConfig.keepPcAwakeWhileStaking;
  const desiredAutoResume = state?.watchdogConfig.autoResumeAfterReboot;
  const desiredContentProtection = state?.hudSecurity?.contentProtectionEnabled;
  const desiredIdleLockMinutes = state?.hudSecurity?.idleLockMinutes;
  const desiredLockOnWindowsLockScreen = state?.hudSecurity?.lockOnWindowsLockScreen;
  const hasState = Boolean(state);

  const ransomwareCanary = state?.walletSpendCanary?.ransomwareCanary;
  const ransomwareCanaryTripped =
    ransomwareCanary?.status === 'tampered' ||
    ransomwareCanary?.status === 'missing' ||
    ransomwareCanary?.status === 'suspicious_extension';
  const canaryAlertKey =
    ransomwareCanaryTripped && ransomwareCanary
      ? `${ransomwareCanary.status}:${ransomwareCanary.lastTripAt ?? 'active'}`
      : null;

  const walletSpendGuard = state?.walletSpendCanary?.spendGuard;
  const unexpectedSpendActive = walletSpendGuard?.status === 'alert_unexpected_spend';
  const spendAlertKey =
    unexpectedSpendActive && walletSpendGuard
      ? `${walletSpendGuard.lastAlertAt ?? 'active'}:${walletSpendGuard.lastUnexpectedDropMlt ?? 'unknown'}`
      : null;

  const thermalGuard = state?.thermalGuard;
  const thermalCriticalActive =
    thermalGuard?.config?.enabled !== false && thermalGuard?.status === 'critical';

  const binaryIntegrity = state?.binaryIntegrity;
  const binaryIntegrityMismatch = binaryIntegrity?.status === 'mismatch';
  const binaryIntegrityAlertKey =
    binaryIntegrityMismatch && binaryIntegrity
      ? `${binaryIntegrity.mismatchedFiles.join(',')}:${binaryIntegrity.lastBlockedAt ?? binaryIntegrity.lastVerifiedAt ?? 'active'}`
      : null;

  const ssdSmartForecast = state?.ssdSmartForecast;
  const ssdSmartCriticalActive = ssdSmartForecast?.status === 'critical';
  const ssdSmartCriticalKey =
    ssdSmartCriticalActive && ssdSmartForecast
      ? `${ssdSmartForecast.lastCheckedAt ?? 'active'}:${ssdSmartForecast.maxWearPct ?? 'na'}:${ssdSmartForecast.totalUncorrectedErrors}:${ssdSmartForecast.daysUntil5GbBrake ?? 'na'}`
      : null;

  const backupGuard = state?.backupGuard;
  const exposedBackupFiles = backupGuard?.exposedBackupFiles ?? [];
  const backupExposureActive = exposedBackupFiles.length > 0;
  const backupExposureAlertKey = backupExposureActive
    ? `${exposedBackupFiles.length}:${exposedBackupFiles
        .map((f) => `${f.folderCategory}/${f.fileName}`)
        .sort()
        .join(',')}`
    : null;

  useEffect(() => {
    if (!ransomwareCanaryTripped) {
      setDismissedCanaryAlertKey(null);
    }
  }, [ransomwareCanaryTripped]);

  useEffect(() => {
    if (!unexpectedSpendActive) {
      setDismissedSpendAlertKey(null);
    }
  }, [unexpectedSpendActive]);

  useEffect(() => {
    if (!thermalCriticalActive) {
      setDismissedThermalCritical(false);
    }
  }, [thermalCriticalActive]);

  useEffect(() => {
    if (!binaryIntegrityMismatch) {
      setDismissedBinaryIntegrityKey(null);
    }
  }, [binaryIntegrityMismatch]);

  useEffect(() => {
    if (!ssdSmartCriticalActive) {
      setDismissedSsdSmartCriticalKey(null);
    }
  }, [ssdSmartCriticalActive]);

  useEffect(() => {
    if (!backupExposureActive) {
      setDismissedBackupExposureKey(null);
    }
  }, [backupExposureActive]);

  // Single source of truth for Electron desktop preference sync (delta-only to avoid tray <-> UI races)
  useEffect(() => {
    if (!hasState || !window.mlDesktop?.isElectron) return;
    const nextSnapshot: DesktopPreferencesPayload = {
      minimizeToTrayOnClose: desiredMinimizeToTray,
      keepPcAwakeWhileStaking: desiredKeepAwake,
      autoResumeAfterReboot: desiredAutoResume,
      stakingActive: liveStakingActive,
      ...(desiredContentProtection !== undefined
        ? { contentProtectionEnabled: desiredContentProtection }
        : {}),
      ...(desiredIdleLockMinutes !== undefined
        ? { idleLockMinutes: desiredIdleLockMinutes }
        : {}),
      ...(desiredLockOnWindowsLockScreen !== undefined
        ? { lockOnWindowsLockScreen: desiredLockOnWindowsLockScreen }
        : {}),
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
      if (
        nextSnapshot.contentProtectionEnabled !== undefined &&
        prev.contentProtectionEnabled !== nextSnapshot.contentProtectionEnabled
      ) {
        delta.contentProtectionEnabled = nextSnapshot.contentProtectionEnabled;
      }
      if (
        nextSnapshot.idleLockMinutes !== undefined &&
        prev.idleLockMinutes !== nextSnapshot.idleLockMinutes
      ) {
        delta.idleLockMinutes = nextSnapshot.idleLockMinutes;
      }
      if (
        nextSnapshot.lockOnWindowsLockScreen !== undefined &&
        prev.lockOnWindowsLockScreen !== nextSnapshot.lockOnWindowsLockScreen
      ) {
        delta.lockOnWindowsLockScreen = nextSnapshot.lockOnWindowsLockScreen;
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
    desiredContentProtection,
    desiredIdleLockMinutes,
    desiredLockOnWindowsLockScreen,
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
                  API access to the authenticated desktop window using an ephemeral 256-bit session token (
                  <span className="font-mono text-amber-200">X-PoolOps-Desktop-Token</span>). Direct
                  browser tabs without the active session token are blocked by design.
                </p>
              </div>
            </div>

            <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs text-slate-300">
              <div>
                <strong className="text-white">Windows Desktop Users:</strong> Launch the native{' '}
                <span className="font-mono text-emerald-300">ML-PoolOps.exe</span> desktop app instead
                of opening <span className="font-mono">http://127.0.0.1</span> directly in a browser.
              </div>
              <div>
                <strong className="text-white">Local Dev / Vite Mode:</strong> Start via the Electron
                desktop shell or provide the matching{' '}
                <span className="font-mono text-sky-300">DESKTOP_SESSION_TOKEN</span> env/header in
                your dev proxy.
              </div>
              <div className="border-t border-slate-800 pt-2 font-mono text-[11px] text-amber-300/90">
                Server response: {connectError.message}
              </div>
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
                  Retrying automatically every 2 seconds. Ensure the ML-PoolOps backend service is
                  running ({connectError.message}).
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
              onClick={() => lockHudNow('manual', undefined, true)}
              title="Lock HUD screen (background staking continues uninterrupted)"
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#090d16] px-2.5 py-1 text-xs font-medium text-slate-300 whitespace-nowrap transition-colors hover:border-amber-500/45 hover:text-amber-200"
            >
              <Lock className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>Lock HUD</span>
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
                    CRITICAL: Non-Loopback Mintlayer RPC Socket Detected (
                    {(
                      state.hostExposureAudit?.exposedRpcSockets ??
                      state.safeguards.hostExposure?.exposedRpcSockets ??
                      []
                    )
                      .map((s) => `${s.processName} ${s.localAddress}:${s.localPort}`)
                      .join(', ')}
                    )
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    RPC ports must remain strictly bound to 127.0.0.1 loopback. Re-bind your daemons to 127.0.0.1 immediately.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('protection')}
                className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
              >
                Inspect Exposure Audit
              </button>
            </div>
          </div>
        )}

        {/* CRITICAL Tier 3 Alert: Ransomware Canary Tripped */}
        {ransomwareCanaryTripped &&
          ransomwareCanary &&
          dismissedCanaryAlertKey !== canaryAlertKey && (
            <div
              role="alert"
              data-help="security_ransomware_canary"
              className="border-b border-rose-500/60 bg-rose-950/65 px-6 py-3 text-xs text-rose-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <div className="min-w-0">
                    <span className="font-semibold text-white">
                      CRITICAL: Ransomware Canary Tripped (
                      {ransomwareCanary.status === 'tampered'
                        ? 'Canary File Tampered'
                        : ransomwareCanary.status === 'missing'
                          ? 'Canary File Missing'
                          : 'Suspicious Encrypted Files Detected'}
                      )
                    </span>
                    <p className="mt-0.5 text-rose-200/90">
                      {ransomwareCanary.detail ||
                        'Isolated user-data ransomware sentinel integrity check failed. Inspect host integrity immediately.'}
                      {ransomwareCanary.suspiciousFiles.length > 0 && (
                        <>
                          {' '}
                          Flagged:{' '}
                          <span className="font-mono text-rose-100">
                            {ransomwareCanary.suspiciousFiles.slice(0, 3).join(', ')}
                            {ransomwareCanary.suspiciousFiles.length > 3
                              ? ` (+${ransomwareCanary.suspiciousFiles.length - 3} more)`
                              : ''}
                          </span>
                          .
                        </>
                      )}{' '}
                      <strong className="text-white">
                        {ransomwareCanary.autoLockTriggered
                          ? 'Auto-lock triggered: hot wallet locked & staking paused.'
                          : 'Alert-only mode: auto-lock was not triggered.'}
                      </strong>
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('protection')}
                    className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                  >
                    Open PC &amp; VPN Protection
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss ransomware canary alert"
                    title="Dismiss alert banner"
                    onClick={() => setDismissedCanaryAlertKey(canaryAlertKey)}
                    className="inline-flex items-center justify-center rounded-lg border border-rose-400/35 bg-rose-950/60 p-1.5 text-rose-200 hover:bg-rose-900/70 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

        {/* CRITICAL Tier 3 Alert: Unexpected Out-of-Band Wallet Spend Detected */}
        {unexpectedSpendActive &&
          walletSpendGuard &&
          dismissedSpendAlertKey !== spendAlertKey && (
            <div
              role="alert"
              data-help="security_wallet_spend_guard"
              className="border-b border-rose-500/60 bg-rose-950/65 px-6 py-3 text-xs text-rose-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <div className="min-w-0">
                    <span className="font-semibold text-white">
                      CRITICAL: Unexpected Out-of-Band Wallet Spend Detected
                      {typeof walletSpendGuard.lastUnexpectedDropMlt === 'number'
                        ? ` (-${walletSpendGuard.lastUnexpectedDropMlt.toLocaleString(undefined, {
                            maximumFractionDigits: 4,
                          })} MLT)`
                        : ''}
                    </span>
                    <p className="mt-0.5 text-rose-200/90">
                      {walletSpendGuard.summary ||
                        'Spendable Mainnet wallet balance dropped outside known ML-PoolOps actions.'}{' '}
                      <strong className="text-white">
                        {walletSpendGuard.autoLockTriggered
                          ? 'Auto-lock triggered: hot wallet locked & staking stopped.'
                          : 'Auto-lock not triggered (alert-only mode) — inspect wallet activity immediately.'}
                      </strong>
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('protection')}
                    className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                  >
                    Open PC &amp; VPN Protection
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss unexpected wallet spend alert"
                    title="Dismiss alert banner"
                    onClick={() => setDismissedSpendAlertKey(spendAlertKey)}
                    className="inline-flex items-center justify-center rounded-lg border border-rose-400/35 bg-rose-950/60 p-1.5 text-rose-200 hover:bg-rose-900/70 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

        {/* CRITICAL Tier 3 Alert: Critical Node Temperature Detected */}
        {thermalCriticalActive && thermalGuard && !dismissedThermalCritical && (
          <div
            role="alert"
            data-help="pc_thermal_guard"
            className="border-b border-rose-500/55 bg-rose-950/55 px-6 py-3 text-xs text-rose-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div className="min-w-0">
                  <span className="font-semibold text-white">
                    Critical Node Temperature Detected
                    {typeof thermalGuard.maxTempC === 'number'
                      ? ` (${thermalGuard.maxTempC.toFixed(1)} °C)`
                      : ''}
                  </span>
                  <p className="mt-0.5 text-rose-200/90">
                    {thermalGuard.summary ||
                      `Host thermal sensors reached critical temperature (>= ${thermalGuard.config.criticalTempC} °C).`}{' '}
                    <strong className="text-white">
                      {thermalGuard.ecoModeAutoEngaged
                        ? '3D Eco Mode auto-engaged to reduce heat.'
                        : '3D Eco Mode not auto-engaged.'}
                    </strong>
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('protection')}
                  className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                >
                  Open PC &amp; VPN Protection
                </button>
                <button
                  type="button"
                  aria-label="Dismiss critical node temperature alert"
                  title="Dismiss alert banner"
                  onClick={() => setDismissedThermalCritical(true)}
                  className="inline-flex items-center justify-center rounded-lg border border-rose-400/35 bg-rose-950/60 p-1.5 text-rose-200 hover:bg-rose-900/70 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* CRITICAL Tier 2 Alert: Continuous Runtime Binary Integrity Mismatch */}
        {binaryIntegrityMismatch &&
          binaryIntegrity &&
          dismissedBinaryIntegrityKey !== binaryIntegrityAlertKey && (
            <div
              role="alert"
              data-help="security_binary_integrity"
              className="border-b border-rose-500/60 bg-rose-950/65 px-6 py-3 text-xs text-rose-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <div className="min-w-0">
                    <span className="font-semibold text-white">
                      CRITICAL: Binary Integrity Mismatch Detected — Sensitive Mainnet Operations
                      Blocked
                    </span>
                    <p className="mt-0.5 text-rose-200/90">
                      {binaryIntegrity.summary ||
                        'Runtime SHA-256 verification detected modified or unexpected Mintlayer binaries.'}
                      {binaryIntegrity.mismatchedFiles.length > 0 && (
                        <>
                          {' '}
                          Mismatched files:{' '}
                          <span className="font-mono text-rose-100">
                            {binaryIntegrity.mismatchedFiles.slice(0, 4).join(', ')}
                            {binaryIntegrity.mismatchedFiles.length > 4
                              ? ` (+${binaryIntegrity.mismatchedFiles.length - 4} more)`
                              : ''}
                          </span>
                          .
                        </>
                      )}
                      {binaryIntegrity.lastBlockedOperation && (
                        <>
                          {' '}
                          <strong className="text-white">
                            Last blocked: {binaryIntegrity.lastBlockedOperation}.
                          </strong>
                        </>
                      )}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('protection')}
                    className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                  >
                    Open PC &amp; VPN Protection
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss binary integrity mismatch alert"
                    title="Dismiss alert banner"
                    onClick={() => setDismissedBinaryIntegrityKey(binaryIntegrityAlertKey)}
                    className="inline-flex items-center justify-center rounded-lg border border-rose-400/35 bg-rose-950/60 p-1.5 text-rose-200 hover:bg-rose-900/70 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

        {/* CRITICAL Tier 2 Alert: SSD / NVMe SMART Critical Warning */}
        {ssdSmartCriticalActive &&
          ssdSmartForecast &&
          dismissedSsdSmartCriticalKey !== ssdSmartCriticalKey && (
            <div
              role="alert"
              data-help="pc_ssd_smart_forecast"
              className="border-b border-rose-500/55 bg-rose-950/55 px-6 py-3 text-xs text-rose-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <div className="min-w-0">
                    <span className="font-semibold text-white">
                      CRITICAL: SSD / NVMe SMART Critical Warning
                    </span>
                    <p className="mt-0.5 text-rose-200/90">
                      {ssdSmartForecast.summary ||
                        'SSD / NVMe SMART telemetry or disk-growth forecasting detected a critical storage fault. Export an encrypted backup and inspect drive health immediately.'}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('protection')}
                    className="shrink-0 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-500"
                  >
                    Open PC &amp; VPN Protection
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss SSD SMART critical warning"
                    title="Dismiss alert banner"
                    onClick={() => setDismissedSsdSmartCriticalKey(ssdSmartCriticalKey)}
                    className="inline-flex items-center justify-center rounded-lg border border-rose-400/35 bg-rose-950/60 p-1.5 text-rose-200 hover:bg-rose-900/70 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          )}

        {/* WARNING Tier 2 Alert: Sensitive Backup Files Found in Cloud-Sync / Public Folder */}
        {backupExposureActive &&
          backupGuard &&
          dismissedBackupExposureKey !== backupExposureAlertKey && (
            <div
              role="alert"
              data-help="vault_cloud_sync_warning"
              className="border-b border-amber-500/55 bg-amber-950/45 px-6 py-3 text-xs text-amber-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div className="min-w-0">
                    <span className="font-semibold text-white">
                      Sensitive Backup Files Found in Cloud-Sync / Public Folder (
                      {exposedBackupFiles.length}{' '}
                      {exposedBackupFiles.length === 1 ? 'File' : 'Files'})
                    </span>
                    <p className="mt-0.5 text-amber-200/90">
                      Detected{' '}
                      <span className="font-mono text-amber-100">
                        {exposedBackupFiles
                          .slice(0, 3)
                          .map((f) => `${f.fileName} (${f.folderCategory})`)
                          .join(', ')}
                        {exposedBackupFiles.length > 3
                          ? ` (+${exposedBackupFiles.length - 3} more)`
                          : ''}
                      </span>
                      . Move vault backups and recovery sheets to offline storage and delete copies
                      from cloud-synced or public folders.
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('vault')}
                    className="shrink-0 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-amber-500"
                  >
                    Open Wallets &amp; Keys Vault
                  </button>
                  <button
                    type="button"
                    aria-label="Dismiss cloud-sync backup exposure warning"
                    title="Dismiss alert banner"
                    onClick={() => setDismissedBackupExposureKey(backupExposureAlertKey)}
                    className="inline-flex items-center justify-center rounded-lg border border-amber-400/35 bg-amber-950/60 p-1.5 text-amber-200 hover:bg-amber-900/70 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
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
        {fullUpdater.appSelfUpdate?.updateAvailable &&
          dismissedAppUpdateTag !== fullUpdater.appSelfUpdate.latestAppVersion && (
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
                <button
                  type="button"
                  aria-label={`Dismiss ML-PoolOps ${fullUpdater.appSelfUpdate.latestAppVersion} update notice`}
                  title="Dismiss until next release"
                  onClick={() => {
                    const tag = fullUpdater.appSelfUpdate.latestAppVersion;
                    setDismissedAppUpdateTag(tag);
                    try {
                      window.localStorage.setItem('ml_poolops_dismissed_app_update_tag', tag);
                    } catch {
                      // Non-fatal if storage is unavailable
                    }
                  }}
                  className="inline-flex items-center justify-center rounded-lg border border-sky-400/30 bg-sky-950/50 p-1 text-sky-300 hover:bg-sky-900/60 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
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

        {/* High-Priority System Clock Drift PoS Slot Guard Banner */}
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
                    showError(err, { persistent: true });
                  } finally {
                    inFlightKeysRef.current.delete(lockKey);
                    setBannerBusyKey(null);
                  }
                }}
                className="rounded-lg border border-amber-400/45 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-200 whitespace-nowrap hover:bg-amber-500/25 disabled:opacity-50"
              >
                {bannerBusyKey === 'firewall_check'
                  ? 'Refreshing…'
                  : 'Refresh Peers & Firewall'}
              </button>
            </div>
          </div>
        )}

        {/* Desktop Power Event Banner (UPS / Battery / Sleep / Resume / Shutdown) */}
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
                <BatteryCharging
                  className={`mt-0.5 h-4 w-4 shrink-0 ${
                    powerNotice.severity === 'critical'
                      ? 'text-rose-400'
                      : powerNotice.severity === 'warning'
                        ? 'text-amber-400'
                        : 'text-sky-400'
                  }`}
                />
                <div>
                  <strong className="text-white">{powerNotice.title}:</strong> {powerNotice.detail}{' '}
                  <span className="font-mono text-[10px] opacity-75">
                    ({new Date(powerNotice.at).toLocaleTimeString()})
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('protection')}
                  className="rounded border border-slate-600/60 bg-slate-900/60 px-2.5 py-1 text-[11px] font-medium text-slate-100 whitespace-nowrap hover:bg-slate-800"
                >
                  Inspect Power Guard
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

        {/* Electron IPC / Desktop Preference Sync Warning (Never Swallowed Silently) */}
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
                  Configure Wallets
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Persistent / Dismissible Protection & Action Error Banner */}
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

        {/* Watchdog / VPN Recovery or Split-Tunnel Leak Alert Strip */}
        {(state.watchdogStatus.pcWatchdogState === 'recovering' ||
          state.watchdogStatus.vpnLinkState === 'reconnecting' ||
          state.watchdogStatus.vpnLinkState === 'split_tunnel_leak') && (
          <div
            className={`border-b px-6 py-2.5 text-xs ${
              state.watchdogStatus.vpnLinkState === 'split_tunnel_leak'
                ? 'border-rose-500/50 bg-rose-950/45 text-rose-100'
                : 'border-amber-500/30 bg-amber-950/30 text-amber-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle
                  className={`h-4 w-4 shrink-0 ${
                    state.watchdogStatus.vpnLinkState === 'split_tunnel_leak'
                      ? 'text-rose-400'
                      : 'text-amber-400'
                  }`}
                />
                <span>
                  {state.watchdogStatus.vpnLinkState === 'split_tunnel_leak'
                    ? state.vpnGuardStatus?.summary ||
                      'VPN Split-Tunnel Leak detected: node-daemon outbound sockets appear outside the VPN tunnel.'
                    : state.watchdogStatus.pcWatchdogState === 'recovering'
                      ? state.watchdogStatus.pcWatchdogTip
                      : state.watchdogStatus.vpnLinkTip}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('protection')}
                className="rounded border border-slate-600/60 bg-slate-900/60 px-2.5 py-1 text-[11px] font-medium text-slate-100 whitespace-nowrap hover:bg-slate-800"
              >
                Open PC &amp; VPN Protection
              </button>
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

          <Suspense
            fallback={
              <div className="flex min-h-[320px] items-center justify-center rounded-xl border border-slate-800/80 bg-[#0d1424]/70 text-xs text-slate-400">
                Loading view…
              </div>
            }
          >
            {activeTab === 'topology' && (
              <FleetTopology3D
                state={state}
                noviceMode={noviceMode}
                onSetSimSpeed={handleSimSpeed}
                onSetPoolCount={(count) => handleUpdateConfig({ targetPoolCount: count })}
                onCreateMainnetPoolConfirmed={handleCreateMainnetPoolConfirmed}
                onPoolAction={handlePoolAction}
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
                onRedetectConfigSync={handleRedetectConfigSync}
                onSetAuthMode={handleSetAuthMode}
                onUpdateFullStackSettings={handleUpdateFullStackSettings}
                onCheckAndApplyUpdatesNow={handleCheckAndApplyUpdatesNow}
                onUpdateResourceGuard={handleUpdateResourceGuard}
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
          </Suspense>
        </main>
      </div>

      {/* Step-by-Step First-Time User Setup Wizard */}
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
      {/* Full-Screen HUD Privacy Lock Overlay (Background Staking Continues Uninterrupted) */}
      {hudLockState?.locked && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="HUD Privacy Lock"
          className="fixed inset-0 z-[100] flex items-center justify-center bg-[#060a12]/98 p-6 backdrop-blur-md"
        >
          <div className="w-full max-w-md space-y-5 rounded-2xl border border-slate-700/80 bg-[#0d1424] p-7 text-center shadow-2xl">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-amber-500/40 bg-amber-500/15 text-amber-300">
              <Lock className="h-6 w-6" />
            </div>

            <div className="space-y-1.5">
              <h2 className="font-display text-xl font-semibold text-white">
                HUD Privacy Lock Active
              </h2>
              <p className="font-mono text-[11px] text-slate-400">
                {hudLockState.reason === 'windows_lock_screen'
                  ? 'Locked automatically on Windows Lock Screen'
                  : hudLockState.reason === 'idle_timeout'
                    ? `Locked automatically after inactivity${
                        typeof hudLockState.idleSeconds === 'number'
                          ? ` (${Math.max(1, Math.round(hudLockState.idleSeconds / 60))} min idle)`
                          : ''
                      }`
                    : 'Locked manually by operator'}{' '}
                · {new Date(hudLockState.lockedAt).toLocaleTimeString()}
              </p>
            </div>

            <div className="space-y-2 rounded-xl border border-emerald-500/35 bg-emerald-950/25 p-4 text-left text-xs text-emerald-100">
              <div className="flex items-start gap-2.5">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                <div className="space-y-1">
                  <div className="font-semibold text-white">
                    Background Mintlayer staking continues uninterrupted — wallet-rpc-daemon remains active.
                  </div>
                  <p className="text-[11px] leading-relaxed text-emerald-200/85">
                    Sensitive balances, seed phrase views, QR codes, passphrase inputs, and clipboard secrets have been hidden or cleared from the HUD.
                  </p>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={handleUnlockHud}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500"
            >
              <Unlock className="h-4 w-4" />
              <span>Unlock HUD</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
