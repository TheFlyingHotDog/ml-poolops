export interface DesktopPreferencesPayload {
  minimizeToTrayOnClose?: boolean;
  keepPcAwakeWhileStaking?: boolean;
  autoResumeAfterReboot?: boolean;
}

export interface DesktopAutoUpdateStatus {
  enabled: boolean;
  autoInstallPermitted: boolean;
  verifiedSignature: boolean;
  feedUrl: string | null;
  reason: string;
}

export interface DesktopRuntimeStatus {
  isElectron: true;
  platform: string;
  appVersion: string;
  trayActive: boolean;
  powerBlockerActive: boolean;
  openAtLogin: boolean;
  minimizeToTrayOnClose: boolean;
  localServerUrl: string;
  userDataDir?: string;
  installerTarget: string;
  autoUpdateStatus?: DesktopAutoUpdateStatus;
}

export interface MlDesktopBridge {
  isElectron: true;
  platform: string;
  getDesktopStatus: () => Promise<DesktopRuntimeStatus>;
  minimizeToTray: () => Promise<{ ok: boolean }>;
  syncDesktopPreferences: (
    prefs: DesktopPreferencesPayload
  ) => Promise<DesktopRuntimeStatus>;
  notify?: (payload: { title: string; body: string }) => Promise<{ ok: boolean }>;
  openUserDataFolder?: () => Promise<{ ok: boolean; dir: string }>;
  readClipboardSafe?: (
    kind: 'address' | 'tx_hex'
  ) => Promise<{ ok: boolean; value: string; blockedSecret?: boolean; reason?: string }>;
  writeClipboardText?: (
    payload: string | { text: string; sensitive?: boolean; ttlMs?: number }
  ) => Promise<{ ok: boolean; readBackSha256?: string }>;
  clearClipboard?: () => Promise<{ ok: boolean }>;
  quitSafely: () => Promise<void>;
}

declare global {
  interface Window {
    mlDesktop?: MlDesktopBridge;
  }
}
