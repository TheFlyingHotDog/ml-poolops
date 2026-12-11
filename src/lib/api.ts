import type {
  AlertNotifierConfigUpdatePayload,
  AlertNotifierStatus,
  AlertTestResult,
  BackupGuardConfig,
  BackupGuardStatus,
  BinaryIntegrityConfig,
  BinaryIntegrityStatus,
  ConfigSnapshotSummary,
  HoldDurationOption,
  HostExposureAudit,
  HudSecurityConfig,
  OperatingMode,
  OrchestratorState,
  OutboundProxyConfig,
  OutboundProxyStatus,
  SafeShutdownResult,
  ShutdownMode,
  SimSpeed,
  SsdSmartForecastStatus,
  SsdSmartGuardConfig,
  ThermalGuardConfig,
  ThermalGuardStatus,
  UpsPowerGuardConfig,
  UpsPowerStatus,
  VpnLeakDiagnostics,
  VpnNetworkGuardConfig,
  VpnNetworkGuardStatus,
  WalletSpendCanaryConfig,
  WalletSpendCanaryState,
  WatchdogConfig,
  Windows11Artifacts,
  WindowsDeploymentArtifact,
  WindowsUpdateGuardStatus,
} from '../shared/types';

export type WatchdogConfigUpdatePayload = Partial<Omit<WatchdogConfig, 'vpnCheckupCompleted'>> & {
  vpnCheckupCompleted?: Partial<WatchdogConfig['vpnCheckupCompleted']>;
};

export class ApiError extends Error {
  public readonly status: number;
  public readonly statusText: string;
  public readonly data: unknown;

  constructor(message: string, status: number, statusText = '', data: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.statusText = statusText;
    this.data = data;
  }
}

export interface CompanionPairingInfo {
  ok: boolean;
  nodeId: string;
  label: string;
  active: boolean;
  pairedDeviceCount?: number;
  createdAt: string;
  revokedAt: string | null;
  maskedToken: string;
  token: string | null;
  certFingerprintSha256?: string;
  defaultBaseUrl: string;
  listenPort: number;
  bindHost: string;
  allowMobileLanAccess: boolean;
  listenerRunning: boolean;
  lanDiscoveryActive: boolean;
  listenerError: string | null;
  pairCode: string | null;
  pairCodeExpiresAtMs: number | null;
  detectedBaseUrls: Array<{ label: string; url: string; kind: 'tailscale' | 'lan' | 'localhost' }>;
  pairingUri: string | null;
  legacyPairingUri: string | null;
  pairingQrDataUrl: string | null;
}

export async function hudFetch(url: string, options?: RequestInit): Promise<Response> {
  const mergedHeaders = new Headers(options?.headers || undefined);
  mergedHeaders.set('X-PoolOps-HUD', '1');
  if (options?.body !== undefined && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  return fetch(url, {
    ...options,
    headers: mergedHeaders,
  });
}

export const apiFetch = hudFetch;

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await hudFetch(url, options);
  const rawText = await res.text();
  let data: unknown = null;
  if (rawText.trim().length > 0) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const errObj =
      data && typeof data === 'object' ? (data as { error?: unknown; message?: unknown }) : null;
    const messageFromJson =
      (typeof errObj?.error === 'string' && errObj.error.trim()) ||
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      null;
    const statusLabel = res.statusText ? `${res.status} ${res.statusText}` : `${res.status}`;
    throw new ApiError(
      messageFromJson || `Request failed (${statusLabel})`,
      res.status,
      res.statusText,
      data
    );
  }
  if (data === null && rawText.trim().length > 0) {
    throw new ApiError(
      `Invalid JSON response from server (${res.status})`,
      res.status,
      res.statusText,
      rawText
    );
  }
  return data as T;
}

export function fetchVpnGuardStatus(): Promise<{
  ok: boolean;
  config: VpnNetworkGuardConfig;
  status: VpnNetworkGuardStatus;
}> {
  return requestJson('/api/vpn-guard/status');
}

export function updateVpnGuardConfig(
  payload: Partial<VpnNetworkGuardConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/vpn-guard/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function probeVpnGuardNow(payload?: {
  checkEgressIp?: boolean;
}): Promise<{ ok: boolean; status: VpnNetworkGuardStatus; state: OrchestratorState }> {
  return requestJson('/api/vpn-guard/probe', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export function runVpnLeakDiagnostics(): Promise<{
  ok: boolean;
  diagnostics: VpnLeakDiagnostics;
  state: OrchestratorState;
}> {
  return requestJson('/api/vpn-guard/leak-check', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function resumeVpnGuardStaking(): Promise<{
  ok: boolean;
  message: string;
  state: OrchestratorState;
}> {
  return requestJson('/api/vpn-guard/resume-staking', {
    method: 'POST',
    body: JSON.stringify({ confirmResume: true }),
  });
}

export function fetchHostExposureAudit(): Promise<{ ok: boolean; audit: HostExposureAudit }> {
  return requestJson('/api/safeguards/exposure-audit');
}

export function runHostExposureAudit(): Promise<{
  ok: boolean;
  audit: HostExposureAudit;
  state: OrchestratorState;
}> {
  return requestJson('/api/safeguards/exposure-audit', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function fetchWindowsUpdateGuard(): Promise<{
  ok: boolean;
  status: WindowsUpdateGuardStatus;
}> {
  return requestJson('/api/pc-guard/windows-update');
}

export function checkWindowsUpdateGuard(): Promise<{
  ok: boolean;
  status: WindowsUpdateGuardStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/pc-guard/windows-update/check', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function fetchUpsPowerStatus(): Promise<{ ok: boolean; status: UpsPowerStatus }> {
  return requestJson('/api/pc-guard/ups-power');
}

export function updateUpsPowerConfig(
  payload: Partial<UpsPowerGuardConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/pc-guard/ups-power/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchAlertNotifierConfig(): Promise<{
  ok: boolean;
  status: AlertNotifierStatus;
}> {
  return requestJson('/api/alerts/config');
}

export function updateAlertNotifierConfig(
  payload: AlertNotifierConfigUpdatePayload
): Promise<{ ok: boolean; status: AlertNotifierStatus; state: OrchestratorState }> {
  return requestJson('/api/alerts/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function sendTestAlert(): Promise<AlertTestResult> {
  return requestJson<AlertTestResult>('/api/alerts/test', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function updateHudSecurityConfig(
  payload: Partial<HudSecurityConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/hud-security/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function triggerGracefulShutdown(
  mode: ShutdownMode = 'hud_only'
): Promise<SafeShutdownResult> {
  return requestJson<SafeShutdownResult>('/api/desktop/graceful-shutdown', {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
}

export function fetchThermalGuardStatus(): Promise<{
  ok: boolean;
  status: ThermalGuardStatus;
}> {
  return requestJson('/api/pc-guard/thermal');
}

export function updateThermalGuardConfig(
  payload: Partial<ThermalGuardConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/pc-guard/thermal/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function checkThermalGuardNow(): Promise<{
  ok: boolean;
  status: ThermalGuardStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/pc-guard/thermal/check', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function fetchOutboundProxyConfig(): Promise<{
  ok: boolean;
  config: OutboundProxyConfig;
  status: OutboundProxyStatus;
}> {
  return requestJson('/api/vpn-guard/proxy');
}

export function updateOutboundProxyConfig(
  payload: Partial<OutboundProxyConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/vpn-guard/proxy/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function testOutboundProxyNow(payload?: {
  host?: '127.0.0.1' | '::1';
  port?: number;
}): Promise<{
  ok: boolean;
  reachable: boolean;
  latencyMs: number | null;
  error: string | null;
  status: OutboundProxyStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/vpn-guard/proxy/test', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export function fetchWalletSpendCanaryStatus(): Promise<{
  ok: boolean;
  status: WalletSpendCanaryState;
}> {
  return requestJson('/api/security/spend-canary');
}

export function updateWalletSpendCanaryConfig(
  payload: Partial<WalletSpendCanaryConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/security/spend-canary/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function checkWalletSpendCanaryNow(): Promise<{
  ok: boolean;
  status: WalletSpendCanaryState;
  state: OrchestratorState;
}> {
  return requestJson('/api/security/spend-canary/check', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function acknowledgeWalletSpendCanary(payload?: {
  clearSpendAlert?: boolean;
  reinitializeCanary?: boolean;
}): Promise<{
  ok: boolean;
  message: string;
  status: WalletSpendCanaryState;
  state: OrchestratorState;
}> {
  return requestJson('/api/security/spend-canary/acknowledge', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export function fetchSsdSmartStatus(): Promise<{
  ok: boolean;
  status: SsdSmartForecastStatus;
}> {
  return requestJson('/api/pc-guard/ssd-smart');
}

export function updateSsdSmartConfig(
  payload: Partial<SsdSmartGuardConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/pc-guard/ssd-smart/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function checkSsdSmartNow(): Promise<{
  ok: boolean;
  status: SsdSmartForecastStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/pc-guard/ssd-smart/check', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function fetchBinaryIntegrityStatus(): Promise<{
  ok: boolean;
  status: BinaryIntegrityStatus;
}> {
  return requestJson('/api/security/binary-integrity');
}

export function updateBinaryIntegrityConfig(
  payload: Partial<BinaryIntegrityConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/security/binary-integrity/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function verifyBinaryIntegrityNow(): Promise<{
  ok: boolean;
  status: BinaryIntegrityStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/security/binary-integrity/verify', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function baselineBinaryIntegrityNow(payload?: {
  confirmOverwrite?: boolean;
}): Promise<{
  ok: boolean;
  status: BinaryIntegrityStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/security/binary-integrity/baseline', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

export function fetchBackupGuardStatus(): Promise<{
  ok: boolean;
  status: BackupGuardStatus;
}> {
  return requestJson('/api/security/backup-guard');
}

export function updateBackupGuardConfig(
  payload: Partial<BackupGuardConfig>
): Promise<OrchestratorState> {
  return requestJson<OrchestratorState>('/api/security/backup-guard/config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function checkBackupGuardNow(): Promise<{
  ok: boolean;
  status: BackupGuardStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/security/backup-guard/check', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function createBackupConfigSnapshotNow(): Promise<{
  ok: boolean;
  snapshot: ConfigSnapshotSummary | null;
  status: BackupGuardStatus;
  state: OrchestratorState;
}> {
  return requestJson('/api/security/backup-guard/snapshot', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export const api = {
  getState: () => requestJson<OrchestratorState>('/api/state'),
  refreshIndexer: () => requestJson<OrchestratorState>('/api/indexer/refresh', { method: 'POST' }),
  setMode: (mode: OperatingMode) =>
    requestJson<OrchestratorState>('/api/mode', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  setAutopilot: (enabled: boolean) =>
    requestJson<OrchestratorState>('/api/autopilot', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  setSimSpeed: (speed: SimSpeed) =>
    requestJson<OrchestratorState>('/api/sim-speed', {
      method: 'POST',
      body: JSON.stringify({ speed }),
    }),
  updateConfig: (partial: Partial<OrchestratorState['globalConfig']>) =>
    requestJson<OrchestratorState>('/api/config', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),
  applyOptimalPreset: () =>
    requestJson<OrchestratorState>('/api/config/apply-optimal', { method: 'POST' }),
  applyFairMarketPreset: () =>
    requestJson<OrchestratorState>('/api/config/apply-fair-market', { method: 'POST' }),
  updateRewardStrategy: (partial: {
    mode?: 'sweep_to_wallet' | 'hold_and_accumulate';
    maxPoolCap?: number;
    sweepThresholdMl?: number;
    harvestThresholdMl?: number;
    harvestThresholdUsd?: number;
    harvestPreset?: 'frequent_25_usd' | 'balanced_100_usd' | 'batch_500_usd' | 'custom';
    customLaunchThresholdMl?: number;
    customLaunchThresholdUsd?: number;
    launchSelfDelegationMl?: number;
    launchPreset?: 'fastest_25_usd' | 'balanced_1000_usd' | 'peak_match_40k' | 'custom';
    launchBehavior?: 'auto_launch' | 'manual_hold';
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    simPriceMultiplier?: number;
  }) =>
    requestJson<OrchestratorState>('/api/reward-strategy', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),
  launchReadyPool: () =>
    requestJson<OrchestratorState>('/api/reward-strategy/launch-ready', {
      method: 'POST',
    }),
  refreshLiveMlPrice: () =>
    requestJson<OrchestratorState>('/api/reward-strategy/refresh-price', {
      method: 'POST',
    }),
  updatePoolPolicy: (
    poolId: string,
    updates: {
      oversaturationThresholdPct?: number;
      holdPolicy?: HoldDurationOption;
      selfDelegationMl?: number;
    }
  ) =>
    requestJson<OrchestratorState>(`/api/pools/${encodeURIComponent(poolId)}/policy`, {
      method: 'POST',
      body: JSON.stringify(updates),
    }),
  poolAction: (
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
  ) =>
    requestJson<OrchestratorState>(`/api/pools/${encodeURIComponent(poolId)}/action`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  syncMainnetWalletRpc: () =>
    requestJson<{
      ok: boolean;
      stakingEnabled?: boolean;
      syncedPools?: number;
      syncedDelegations?: number;
      message?: string;
      error?: string;
      state?: OrchestratorState;
    }>('/api/mainnet/sync', { method: 'POST' }),

  probeLiveDaemonWallet: () =>
    requestJson<{
      ok: boolean;
      liveDaemonWallet: OrchestratorState['liveDaemonWallet'];
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/status'),

  createLiveDaemonWallet: (encryptionPassword?: string) =>
    requestJson<{
      ok: boolean;
      generatedMnemonic?: string;
      words?: string[];
      checksumSha256?: string;
      primaryDepositAddress?: string | null;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/create', {
      method: 'POST',
      body: JSON.stringify({ encryptionPassword }),
    }),

  recoverLiveDaemonWallet: (mnemonic: string, encryptionPassword?: string) =>
    requestJson<{
      ok: boolean;
      primaryDepositAddress?: string | null;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/recover', {
      method: 'POST',
      body: JSON.stringify({ mnemonic, encryptionPassword }),
    }),

  openLiveDaemonWallet: (password?: string) =>
    requestJson<{
      ok: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/open', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),

  unlockLiveDaemonWallet: (password: string) =>
    requestJson<{
      ok: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/unlock', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),

  lockLiveDaemonWallet: () =>
    requestJson<{
      ok: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/lock', {
      method: 'POST',
    }),

  newLiveDaemonDepositAddress: () =>
    requestJson<{
      ok: boolean;
      address?: string;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/new-address', {
      method: 'POST',
    }),

  revealLiveDaemonSeed: (password?: string) =>
    requestJson<{
      ok: boolean;
      mnemonic?: string;
      words?: string[];
      checksumSha256?: string;
      shortChecksum?: string;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/reveal-seed', {
      method: 'POST',
      body: JSON.stringify({ confirmReveal: true, password }),
    }),

  purgeLiveDaemonSeed: () =>
    requestJson<{
      ok: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/purge-seed', {
      method: 'POST',
      body: JSON.stringify({ confirmPurge: true }),
    }),

  requestColdDecommissionHex: (poolId: string, outputAddress?: string, callbackBaseUrl?: string) =>
    requestJson<{
      ok: boolean;
      unsignedHex?: string;
      poolId?: string;
      outputAddress?: string;
      callbackUrl?: string;
      deepLinkUri?: string;
      legacyDeepLinkUri?: string;
      deepLinkQrDataUrl?: string | null;
      error?: string;
    }>('/api/mainnet/cold-decommission-request', {
      method: 'POST',
      body: JSON.stringify({ poolId, outputAddress, callbackBaseUrl }),
    }),

  broadcastSignedTx: (signedTxHex: string, expectedPoolId?: string) =>
    requestJson<{ ok: boolean; txId?: string; result?: unknown; error?: string }>('/api/mainnet/broadcast-tx', {
      method: 'POST',
      body: JSON.stringify({
        signedTxHex,
        ...(expectedPoolId ? { expectedPoolId } : {}),
      }),
    }),

  createMainnetPoolConfirmed: (opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
  }) =>
    requestJson<OrchestratorState>('/api/mainnet/create-pool', {
      method: 'POST',
      body: JSON.stringify({
        confirmMainnetCreate: true,
        ...(opts || {}),
      }),
    }),

  getCompanionPairing: (baseUrl?: string) =>
    requestJson<CompanionPairingInfo>(
      baseUrl && baseUrl.trim()
        ? `/api/companion/pairing?base_url=${encodeURIComponent(baseUrl.trim())}`
        : '/api/companion/pairing'
    ),

  rotateCompanionToken: (baseUrl?: string, label?: string) =>
    requestJson<CompanionPairingInfo>('/api/companion/token/rotate', {
      method: 'POST',
      body: JSON.stringify({ baseUrl, label }),
    }),

  revokeCompanionToken: (baseUrl?: string) =>
    requestJson<CompanionPairingInfo>('/api/companion/token/revoke', {
      method: 'POST',
      body: JSON.stringify({ baseUrl }),
    }),

  generateCompanionPairCode: (baseUrl?: string) =>
    requestJson<CompanionPairingInfo>('/api/companion/pair-code', {
      method: 'POST',
      body: JSON.stringify({ baseUrl }),
    }),

  setCompanionNetworkAccess: (allowMobileLanAccess: boolean, baseUrl?: string) =>
    requestJson<CompanionPairingInfo & { restartRequired?: boolean }>('/api/companion/network-access', {
      method: 'POST',
      body: JSON.stringify({ allowMobileLanAccess, baseUrl }),
    }),

  updateAddresses: (mainWalletDepositAddress: string, coldDecommissionAddress: string) =>
    requestJson<OrchestratorState>('/api/vault/addresses', {
      method: 'POST',
      body: JSON.stringify({ mainWalletDepositAddress, coldDecommissionAddress }),
    }),
  depositStaging: (amountMl: number) =>
    requestJson<OrchestratorState>('/api/vault/deposit', {
      method: 'POST',
      body: JSON.stringify({ amountMl }),
    }),
  revealBackupPayload: () =>
    requestJson<{
      mnemonic: string;
      words: string[];
      checksumSha256: string;
      shortChecksum: string;
      keyOrigin: 'local_simulation_vault' | 'wallet_rpc_daemon_mainnet';
    }>('/api/vault/reveal-for-backup', {
      method: 'POST',
      body: JSON.stringify({ confirmReveal: true }),
    }),
  exportEncryptedBundle: (passphrase: string, includeRecoverySheet: boolean) =>
    requestJson<{
      bundle: {
        bundleFilename: string;
        bundleJson: string;
        bundleSha256: string;
        keyOrigin: 'local_simulation_vault' | 'wallet_rpc_daemon_mainnet';
        recoverySheetFilename?: string;
        recoverySheetText?: string;
      };
      state: OrchestratorState;
    }>('/api/vault/export-bundle', {
      method: 'POST',
      body: JSON.stringify({ passphrase, includeRecoverySheet }),
    }),
  verifyVaultIntegrity: () =>
    requestJson<{
      report: NonNullable<OrchestratorState['vault']['lastIntegrityReport']>;
      state: OrchestratorState;
    }>('/api/vault/verify-integrity', {
      method: 'POST',
    }),
  verifyEncryptedBundle: (bundleJson: string, passphrase: string) =>
    requestJson<{
      verified: boolean;
      matchesActiveVault: boolean;
      keyOrigin: 'local_simulation_vault' | 'wallet_rpc_daemon_mainnet' | null;
      bundleSchema: string;
      cipher: string;
      kdfUsed: string | null;
      vaultChecksumShort: string | null;
      exportedAt: string | null;
      hotStakingPublicAddress: string | null;
      coldDecommissionAddress: string | null;
      message: string;
      state: OrchestratorState;
    }>('/api/vault/verify-bundle', {
      method: 'POST',
      body: JSON.stringify({ bundleJson, passphrase }),
    }),
  verifySpotCheck: (wordA: string, wordB: string, checksumPrefix: string) =>
    requestJson<{ verified: boolean; message: string; state: OrchestratorState }>(
      '/api/vault/spot-check',
      {
        method: 'POST',
        body: JSON.stringify({ wordA, wordB, checksumPrefix }),
      }
    ),
  generateFreshLocalVault: () =>
    requestJson<OrchestratorState>('/api/vault/generate-fresh', {
      method: 'POST',
    }),
  updateWatchdog: (partial: WatchdogConfigUpdatePayload) =>
    requestJson<OrchestratorState>('/api/watchdog/config', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),
  getWindowsArtifacts: () =>
    requestJson<{
      artifacts: WindowsDeploymentArtifact[];
      structured?: Windows11Artifacts;
    }>('/api/windows-artifacts'),
  fetchVpnGuardStatus,
  updateVpnGuardConfig,
  probeVpnGuardNow,
  runVpnLeakDiagnostics,
  resumeVpnGuardStaking,
  fetchHostExposureAudit,
  runHostExposureAudit,
  fetchWindowsUpdateGuard,
  checkWindowsUpdateGuard,
  fetchUpsPowerStatus,
  updateUpsPowerConfig,
  fetchAlertNotifierConfig,
  updateAlertNotifierConfig,
  sendTestAlert,
  updateHudSecurityConfig,
  triggerGracefulShutdown,
  fetchThermalGuardStatus,
  updateThermalGuardConfig,
  checkThermalGuardNow,
  fetchOutboundProxyConfig,
  updateOutboundProxyConfig,
  testOutboundProxyNow,
  fetchWalletSpendCanaryStatus,
  updateWalletSpendCanaryConfig,
  checkWalletSpendCanaryNow,
  acknowledgeWalletSpendCanary,
  fetchSsdSmartStatus,
  updateSsdSmartConfig,
  checkSsdSmartNow,
  fetchBinaryIntegrityStatus,
  updateBinaryIntegrityConfig,
  verifyBinaryIntegrityNow,
  baselineBinaryIntegrityNow,
  fetchBackupGuardStatus,
  updateBackupGuardConfig,
  checkBackupGuardNow,
  createBackupConfigSnapshotNow,
  redetectConfigSync: () =>
    requestJson<OrchestratorState>('/api/config-sync/redetect', { method: 'POST' }),
  setWalletAuthMode: (authMode: 'cookie_file' | 'user_pass') =>
    requestJson<OrchestratorState>('/api/startup/auth-mode', {
      method: 'POST',
      body: JSON.stringify({ authMode }),
    }),
  setFullStackUpdateSettings: (partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }) =>
    requestJson<OrchestratorState>('/api/updates/settings', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),
  checkAndApplyUpdatesNow: () =>
    requestJson<OrchestratorState>('/api/updates/check-and-apply', { method: 'POST' }),
  updateResourceGuardConfig: (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) =>
    requestJson<OrchestratorState>('/api/resource-guard/config', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),
  updateSafeguardsConfig: (partial: {
    autoConsolidateEnabled?: boolean;
    fragmentThresholdCount?: number;
    clockAutoSyncEnabled?: boolean;
  }) =>
    requestJson<OrchestratorState>('/api/safeguards/config', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),
  triggerUtxoConsolidation: () =>
    requestJson<{
      ok: boolean;
      message: string;
      managedByWalletDaemon?: boolean;
      state: OrchestratorState;
    }>('/api/safeguards/utxo-consolidate', { method: 'POST' }),
  checkClockDriftNow: () =>
    requestJson<OrchestratorState>('/api/safeguards/clock-check', {
      method: 'POST',
    }),
  syncWindowsClockNow: () =>
    requestJson<{
      ok: boolean;
      message: string;
      requiresElevation?: boolean;
      remediationCommand?: string | null;
      state: OrchestratorState;
    }>('/api/safeguards/clock-sync', {
      method: 'POST',
    }),
  verifyPeerFirewallNow: () =>
    requestJson<OrchestratorState>('/api/safeguards/firewall-check', {
      method: 'POST',
    }),
  downloadTaxCsv: async () => {
    const res = await hudFetch('/api/tax-export/csv');
    if (!res.ok) throw new ApiError(`Tax CSV export failed (${res.status})`, res.status, res.statusText);
    const csv = await res.text();
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(`ml-poolops-tax-rewards-${stamp}.csv`, csv, 'text/csv;charset=utf-8');
  },
  downloadTaxJson: async (from?: string, to?: string) => {
    const params = new URLSearchParams({ format: 'json' });
    if (from && from.trim()) params.set('from', from.trim());
    if (to && to.trim()) params.set('to', to.trim());
    const res = await hudFetch(`/api/ledger/export?${params.toString()}`);
    if (!res.ok) throw new ApiError(`Tax JSON export failed (${res.status})`, res.status, res.statusText);
    const jsonText = await res.text();
    const stamp = new Date().toISOString().slice(0, 10);
    downloadTextFile(`ml-poolops-reward-ledger-${stamp}.json`, jsonText, 'application/json;charset=utf-8');
  },
};

export function formatMl(value: number, mode: OperatingMode, decimals = 0): string {
  const unit = mode === 'simulation' ? 'simML' : 'ML';
  return `${value.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })} ${unit}`;
}

export function formatUsd(value: number): string {
  return `$${value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatCountdownSeconds(seconds: number | null): string {
  if (seconds === null) return 'Indefinite';
  if (seconds <= 0) return '0d 0h 0m';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const mins = Math.floor((seconds % 3_600) / 60);
  return `${days}d ${hours}h ${mins}m`;
}

export function formatBlocksToEta(blocks: number): string {
  const totalMinutes = blocks * 2; // 120s average Mintlayer block time
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  return `~${days}d ${hours}h`;
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export async function computeBrowserSha256(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}
