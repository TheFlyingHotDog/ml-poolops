import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DesktopPowerEventPayload,
  HostPowerSource,
  HudSecurityConfig,
  HudSecurityRuntimeStatus,
  SafeShutdownResult,
  ShutdownMode,
} from '../src/shared/types';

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
  userDataDir: string;
  installerTarget: string;
  autoUpdateStatus?: DesktopAutoUpdateStatus;
  webRtcHardened?: boolean;
  powerSource?: HostPowerSource;
  onBattery?: boolean;
  hudSecurity?: HudSecurityRuntimeStatus;
}

const desktopBridge = {
  isElectron: true as const,
  platform: process.platform,
  getDesktopStatus: (): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('ml-desktop:get-status'),
  minimizeToTray: (): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('ml-desktop:minimize-to-tray'),
  syncDesktopPreferences: (
    prefs: DesktopPreferencesPayload
  ): Promise<DesktopRuntimeStatus> =>
    ipcRenderer.invoke('ml-desktop:sync-preferences', prefs),
  notify: (payload: { title: string; body: string }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('ml-desktop:notify', payload),
  sendTestNotification: (
    payload?: { title?: string; body?: string }
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('ml-desktop:send-test-notification', payload),
  openUserDataFolder: (): Promise<{ ok: boolean; dir: string }> =>
    ipcRenderer.invoke('ml-desktop:open-user-data-folder'),
  readClipboardSafe: (
    kind: 'address' | 'tx_hex'
  ): Promise<{ ok: boolean; value: string; blockedSecret?: boolean; reason?: string }> =>
    ipcRenderer.invoke('ml-desktop:read-clipboard-safe', kind),
  writeClipboardText: (
    payload: string | { text: string; sensitive?: boolean; ttlMs?: number }
  ): Promise<{
    ok: boolean;
    readBackSha256?: string;
    fallbackBlocked?: boolean;
    error?: string;
  }> => ipcRenderer.invoke('ml-desktop:write-clipboard-text', payload),
  clearClipboard: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('ml-desktop:clear-clipboard'),
  quitSafely: (mode?: ShutdownMode): Promise<SafeShutdownResult | void> =>
    ipcRenderer.invoke('ml-desktop:quit-safely', mode),
  setContentProtection: (
    payload: { enabled: boolean } | boolean
  ): Promise<{ ok: boolean; enabled: boolean; supported: boolean }> =>
    ipcRenderer.invoke(
      'ml-desktop:set-content-protection',
      typeof payload === 'boolean' ? { enabled: payload } : { enabled: Boolean(payload?.enabled) }
    ),
  getHudSecurity: (): Promise<HudSecurityRuntimeStatus> =>
    ipcRenderer.invoke('ml-desktop:get-hud-security'),
  syncHudSecurity: (config: Partial<HudSecurityConfig>): Promise<HudSecurityRuntimeStatus> =>
    ipcRenderer.invoke('ml-desktop:sync-hud-security', config),
  getPowerStatus: (): Promise<DesktopPowerStatus> =>
    ipcRenderer.invoke('ml-desktop:get-power-status'),
  onHudLockRequested: (listener: (payload: HudLockRequestedPayload) => void): (() => void) => {
    const wrapped = (_event: IpcRendererEvent, payload: HudLockRequestedPayload) => {
      listener(payload);
    };
    ipcRenderer.on('ml-desktop:hud-lock-requested', wrapped);
    return () => {
      ipcRenderer.removeListener('ml-desktop:hud-lock-requested', wrapped);
    };
  },
  onPowerEvent: (listener: (payload: DesktopPowerEventPayload) => void): (() => void) => {
    const wrapped = (_event: IpcRendererEvent, payload: DesktopPowerEventPayload) => {
      listener(payload);
    };
    ipcRenderer.on('ml-desktop:power-event', wrapped);
    return () => {
      ipcRenderer.removeListener('ml-desktop:power-event', wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('mlDesktop', desktopBridge);
