import type {
  DesktopPowerEventPayload,
  HostPowerSource,
  SafeShutdownResult,
  ShutdownMode,
} from '../shared/types';

export interface DesktopPreferencesPayload {
  minimizeToTrayOnClose?: boolean;
  keepPcAwakeWhileStaking?: boolean;
  autoResumeAfterReboot?: boolean;
  stakingActive?: boolean;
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
    payload: string | { text: string; sensitive?: boolean; ttlMs?: number; allowCloudSync?: boolean }
  ) => Promise<{
    ok: boolean;
    readBackSha256?: string;
    fallbackBlocked?: boolean;
    error?: string;
  }>;
  clearClipboard?: (opts?: { expectedSha256?: string; force?: boolean }) => Promise<{ ok: boolean }>;
  saveRecoveryTxt?: (payload: {
    filename: string;
    content: string;
  }) => Promise<{ ok: boolean; cancelled?: boolean; savedPath?: string; error?: string }>;
  quitSafely: (mode?: ShutdownMode) => Promise<SafeShutdownResult | void>;
  getPowerStatus?: () => Promise<DesktopPowerStatus>;
  onPowerEvent?: (listener: (payload: DesktopPowerEventPayload) => void) => () => void;
}

declare global {
  interface Window {
    mlDesktop?: MlDesktopBridge;
  }
}
