import { contextBridge, ipcRenderer } from 'electron';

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
  userDataDir: string;
  installerTarget: string;
  autoUpdateStatus?: DesktopAutoUpdateStatus;
}

const desktopBridge = {
  isElectron: true as const,
  platform: process.platform,
  getDesktopStatus: (): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('ml-desktop:get-status'),
  minimizeToTray: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('ml-desktop:minimize-to-tray'),
  syncDesktopPreferences: (
    prefs: DesktopPreferencesPayload
  ): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('ml-desktop:sync-preferences', prefs),
  notify: (payload: { title: string; body: string }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('ml-desktop:notify', payload),
  openUserDataFolder: (): Promise<{ ok: boolean; dir: string }> =>
    ipcRenderer.invoke('ml-desktop:open-user-data-folder'),
  readClipboardSafe: (
    kind: 'address' | 'tx_hex'
  ): Promise<{ ok: boolean; value: string; blockedSecret?: boolean; reason?: string }> =>
    ipcRenderer.invoke('ml-desktop:read-clipboard-safe', kind),
  writeClipboardText: (
    payload: string | { text: string; sensitive?: boolean; ttlMs?: number }
  ): Promise<{ ok: boolean; readBackSha256?: string }> =>
    ipcRenderer.invoke('ml-desktop:write-clipboard-text', payload),
  clearClipboard: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('ml-desktop:clear-clipboard'),
  quitSafely: (): Promise<void> => ipcRenderer.invoke('ml-desktop:quit-safely'),
};

contextBridge.exposeInMainWorld('mlDesktop', desktopBridge);
