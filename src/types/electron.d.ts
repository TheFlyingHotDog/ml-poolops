import type {
  DesktopPowerEventPayload,
  HostPowerSource,
  HudSecurityConfig,
  HudSecurityRuntimeStatus,
  SafeShutdownResult,
  ShutdownMode,
} from '../shared/types';

export interface DesktopPreferencesPayload {
  minimizeToTrayOnClose?: boolean;
  keepPcAwakeWhileStaking?: boolean;
  autoResumeAfterReboot?: boolean;
  stakingActive?: boolean;
  contentProtectionEnabled?: boolean;
  idleLockMinutes?: number;
  lockOnWindowsLockScreen?: boolean;
}

export interface DesktopAutoUpdateStatus {
  enabled: boolean;
  autoInstallPermitted: boolean;
  verifiedSignature: boolean;
  feedUrl: string | null;
  reason: string;
}

export interface DesktopPowerStatus {
  onBattery: boolean;
  systemIdleSeconds: number;
}

export interface HudLockRequestedPayload {
  reason: 'idle_timeout' | 'windows_lock_screen' | 'manual';
  idleSeconds?: number;
}

export interface DesktopRuntimeStatus {
  isElectron: true;
  platform: string;
  appVersion: string;
  trayActive: boolean;
  powerBlockerActive: boolean;
  openAtLogin: boolean;
  loginItemError?: string | null;
  minimizeToTrayOnClose: boolean;
  localServerUrl: string;
  userDataDir?: string;
  installerTarget: string;
  autoUpdateStatus?: DesktopAutoUpdateStatus;
  webRtcHardened?: boolean;
  powerSource?: HostPowerSource;
  onBattery?: boolean;
  hudSecurity?: HudSecurityRuntimeStatus;
}

export interface MlDesktopBridge {
  isElectron: true;
  platform: string;
  getDesktopStatus: () => Promise<DesktopRuntimeStatus>;
  minimizeToTray: () => Promise<{ ok: boolean; reason?: string }>;
  syncDesktopPreferences: (
    prefs: DesktopPreferencesPayload
  ) => Promise<DesktopRuntimeStatus>;
  notify?: (payload: { title: string; body: string }) => Promise<{ ok: boolean; error?: string }>;
  sendTestNotification?: (
    payload?: { title?: string; body?: string }
  ) => Promise<{ ok: boolean; error?: string }>;
  openUserDataFolder?: () => Promise<{ ok: boolean; dir: string }>;
  readClipboardSafe?: (
    kind: 'address' | 'tx_hex'
  ) => Promise<{ ok: boolean; value: string; blockedSecret?: boolean; reason?: string }>;
  writeClipboardText?: (
    payload: string | { text: string; sensitive?: boolean; ttlMs?: number }
  ) => Promise<{
    ok: boolean;
    readBackSha256?: string;
    fallbackBlocked?: boolean;
    error?: string;
  }>;
  clearClipboard?: () => Promise<{ ok: boolean }>;
  quitSafely: (mode?: ShutdownMode) => Promise<SafeShutdownResult | void>;
  setContentProtection?: (
    payload: { enabled: boolean } | boolean
  ) => Promise<{ ok: boolean; enabled: boolean; supported: boolean }>;
  getHudSecurity?: () => Promise<HudSecurityRuntimeStatus>;
  syncHudSecurity?: (config: Partial<HudSecurityConfig>) => Promise<HudSecurityRuntimeStatus>;
  getPowerStatus?: () => Promise<DesktopPowerStatus>;
  onHudLockRequested?: (listener: (payload: HudLockRequestedPayload) => void) => () => void;
  onPowerEvent?: (listener: (payload: DesktopPowerEventPayload) => void) => () => void;
}

declare global {
  interface Window {
    mlDesktop?: MlDesktopBridge;
  }
}
