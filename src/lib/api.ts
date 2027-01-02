import type {
  DaemonManagerState,
  HoldDurationOption,
  HostExposureAudit,
  OperatingMode,
  OrchestratorState,
  SafeShutdownResult,
  ShutdownMode,
  UnstakeSelfDelegationDestination,
  UnstakeSelfDelegationMode,
  UpsPowerGuardConfig,
  UpsPowerStatus,
  WalletRpcAuthMode,
  WatchdogConfig,
  Windows11Artifacts,
  WindowsDeploymentArtifact,
} from '../shared/types';

export type WatchdogConfigUpdatePayload = Partial<WatchdogConfig>;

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
  customTunnelUrl?: string | null;
  usesCaSignedTls?: boolean;
  listenPort: number;
  mainListenPort?: number;
  bindHost: string;
  allowMobileLanAccess: boolean;
  listenerRunning: boolean;
  lanDiscoveryActive: boolean;
  listenerError: string | null;
  pairCode: string | null;
  pairCodeExpiresAtMs: number | null;
  detectedBaseUrls: Array<{ label: string; url: string; kind: 'tunnel' | 'tailscale' | 'lan' | 'localhost' }>;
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

export function triggerGracefulShutdown(
  mode: ShutdownMode = 'hud_only'
): Promise<SafeShutdownResult> {
  return requestJson<SafeShutdownResult>('/api/desktop/graceful-shutdown', {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
}

export const api = {
  getState: () => requestJson<OrchestratorState>('/api/state'),
  refreshIndexer: () => requestJson<OrchestratorState>('/api/indexer/refresh', { method: 'POST' }),
  setAutopilot: (enabled: boolean) =>
    requestJson<OrchestratorState>('/api/autopilot', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  getDaemonStatus: () =>
    requestJson<{ ok: boolean; daemonManager: DaemonManagerState }>('/api/daemons/status'),
  installCoreDaemons: (autoStart = true) =>
    requestJson<OrchestratorState>('/api/daemons/install', {
      method: 'POST',
      body: JSON.stringify({ autoStart }),
    }),
  startCoreDaemons: () =>
    requestJson<OrchestratorState>('/api/daemons/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  stopCoreDaemons: () =>
    requestJson<OrchestratorState>('/api/daemons/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  restartCoreDaemons: () =>
    requestJson<OrchestratorState>('/api/daemons/restart', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  dismissWalletUnlockNotice: () =>
    requestJson<OrchestratorState>('/api/daemons/dismiss-unlock-notice', {
      method: 'POST',
      body: JSON.stringify({}),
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
    mode?: 'sweep_to_wallet' | 'hold_and_accumulate' | 'auto_fill_pools';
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
    confirmAutoLaunch?: boolean;
    autoAdjustWithPrice?: boolean;
    baseMlUsdPrice?: number;
    autoFillTargetSaturationPct?: number;
    autoFillPoolSelection?: 'lowest_saturation' | 'selected_pool';
    autoFillTargetPoolId?: string | null;
    autoFillMinBatchMl?: number;
    autoTrimExcessSelfDelegationEnabled?: boolean;
    autoTrimThresholdMl?: number;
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
  fleetStakingAction: (action: 'pause_maintenance' | 'resume_staking') =>
    requestJson<OrchestratorState>('/api/fleet/staking', {
      method: 'POST',
      body: JSON.stringify({ action }),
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
  ) =>
    requestJson<OrchestratorState>(`/api/pools/${encodeURIComponent(poolId)}/action`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  topUpPoolSelfDelegation: (poolId: string, amountMl: number) =>
    requestJson<{
      ok: boolean;
      txId?: string | null;
      deferred?: boolean;
      message?: string | null;
      error?: string;
      state: OrchestratorState;
    }>(`/api/pools/${encodeURIComponent(poolId)}/top-up-self-delegation`, {
      method: 'POST',
      body: JSON.stringify({ amountMl, confirmTopUp: true }),
    }),
  unstakePoolSelfDelegation: (
    poolId: string,
    opts: {
      mode: UnstakeSelfDelegationMode;
      amountMl?: number;
      destination?: UnstakeSelfDelegationDestination;
    }
  ) =>
    requestJson<{
      ok: boolean;
      txId?: string | null;
      mode?: UnstakeSelfDelegationMode;
      rpcMethod?: 'delegation_withdraw' | 'staking_sweep_delegation' | null;
      unstakedMl?: number;
      withdrawnPrincipalMl?: number;
      withdrawnRewardsMl?: number;
      destinationAddress?: string | null;
      error?: string;
      state: OrchestratorState;
    }>(`/api/pools/${encodeURIComponent(poolId)}/unstake-self-delegation`, {
      method: 'POST',
      body: JSON.stringify({
        mode: opts.mode,
        ...(opts.mode === 'partial' && typeof opts.amountMl === 'number'
          ? { amountMl: opts.amountMl }
          : {}),
        destination: opts.destination ?? 'main_wallet',
        confirmUnstake: true,
      }),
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

  createLiveDaemonWallet: (encryptionPassword: string, passphrase?: string) =>
    requestJson<{
      ok: boolean;
      generatedMnemonic?: string;
      words?: string[];
      checksumSha256?: string;
      primaryDepositAddress?: string | null;
      coldSeedCollision?: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/create', {
      method: 'POST',
      body: JSON.stringify({
        encryptionPassword,
        ...(passphrase ? { passphrase } : {}),
      }),
    }),

  recoverLiveDaemonWallet: (
    mnemonic: string,
    encryptionPassword: string,
    passphrase?: string
  ) =>
    requestJson<{
      ok: boolean;
      primaryDepositAddress?: string | null;
      coldSeedCollision?: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/recover', {
      method: 'POST',
      body: JSON.stringify({
        mnemonic,
        encryptionPassword,
        ...(passphrase ? { passphrase } : {}),
      }),
    }),

  encryptLiveDaemonWallet: (encryptionPassword: string) =>
    requestJson<{
      ok: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/encrypt', {
      method: 'POST',
      body: JSON.stringify({ encryptionPassword }),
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

  purgeLiveDaemonSeed: (password: string) =>
    requestJson<{
      ok: boolean;
      error?: string;
      state: OrchestratorState;
    }>('/api/mainnet/wallet/purge-seed', {
      method: 'POST',
      body: JSON.stringify({ confirmPurge: true, password }),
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

  regenerateCompanionTls: (baseUrl?: string) =>
    requestJson<CompanionPairingInfo>('/api/companion/tls/regenerate', {
      method: 'POST',
      body: JSON.stringify({ baseUrl }),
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

  setCompanionTunnelUrl: (customTunnelUrl: string | null) =>
    requestJson<CompanionPairingInfo>('/api/companion/tunnel-url', {
      method: 'POST',
      body: JSON.stringify({ customTunnelUrl: customTunnelUrl ?? '' }),
    }),

  updateAddresses: (mainWalletDepositAddress: string, coldDecommissionAddress: string) =>
    requestJson<OrchestratorState>('/api/vault/addresses', {
      method: 'POST',
      body: JSON.stringify({ mainWalletDepositAddress, coldDecommissionAddress }),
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

  fetchHostExposureAudit,
  runHostExposureAudit,
  fetchUpsPowerStatus,
  updateUpsPowerConfig,
  triggerGracefulShutdown,

  redetectConfigSync: () =>
    requestJson<OrchestratorState>('/api/config-sync/redetect', { method: 'POST' }),

  checkAppUpdates: (clearDismissed = true) =>
    requestJson<OrchestratorState>('/api/app-update/check', {
      method: 'POST',
      body: JSON.stringify({ clearDismissed }),
    }),

  dismissAppUpdateNotice: (version?: string) =>
    requestJson<OrchestratorState>('/api/app-update/dismiss', {
      method: 'POST',
      body: JSON.stringify(version ? { version } : {}),
    }),

  setWalletAuthMode: (authMode: WalletRpcAuthMode) =>
    requestJson<OrchestratorState>('/api/startup/auth-mode', {
      method: 'POST',
      body: JSON.stringify({ authMode }),
    }),

  updateResourceGuardConfig: (
    partial: Partial<OrchestratorState['resourceGuard']['config']>
  ) =>
    requestJson<OrchestratorState>('/api/resource-guard/config', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),

  updateSafeguardsConfig: (partial: { clockAutoSyncEnabled?: boolean }) =>
    requestJson<OrchestratorState>('/api/safeguards/config', {
      method: 'POST',
      body: JSON.stringify(partial),
    }),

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

export function formatMl(value: number, _mode?: OperatingMode, decimals = 0): string {
  return `${value.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })} ML`;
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
  if (!Number.isFinite(blocks) || blocks <= 0) return 'Matured';
  const totalMinutes = Math.max(1, Math.round(blocks * 2)); // 120s average Mintlayer block time
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return `~${days}d ${hours}h`;
  if (hours > 0) return `~${hours}h ${mins}m`;
  return `~${mins}m`;
}

export interface UnbondingCountdownView {
  isMatured: boolean;
  remainingBlocks: number;
  totalBlocks: number;
  remainingSeconds: number;
  progressPct: number;
  etaShort: string;
  unlockHeight: number | null;
  unlockDateLabel: string | null;
}

export function formatUnbondingCountdown(params: {
  blocksRemaining: number;
  totalBlocks?: number | null;
  startHeight?: number | null;
  unlockHeight?: number | null;
  currentHeight?: number | null;
  blockTimeSeconds?: number | null;
  elapsedSinceAnchorSec?: number;
  anchorMs?: number;
  nowMs?: number;
  isMaturedOverride?: boolean;
  pendingMempool?: boolean;
}): UnbondingCountdownView {
  const safeTotal = Math.max(1, Math.round(Number(params.totalBlocks) || 7200));
  const isPending = params.pendingMempool === true && !params.isMaturedOverride;
  const startH =
    !isPending &&
    typeof params.startHeight === 'number' &&
    Number.isFinite(params.startHeight) &&
    params.startHeight > 0
      ? Math.round(params.startHeight)
      : null;
  const explicitUnlockH =
    !isPending &&
    typeof params.unlockHeight === 'number' &&
    Number.isFinite(params.unlockHeight) &&
    params.unlockHeight > 0
      ? Math.round(params.unlockHeight)
      : null;
  const curH =
    typeof params.currentHeight === 'number' &&
    Number.isFinite(params.currentHeight) &&
    params.currentHeight > 0
      ? Math.round(params.currentHeight)
      : null;
  const rawStoredBlocks = params.isMaturedOverride
    ? 0
    : isPending
      ? Math.max(1, Math.round(Number(params.blocksRemaining) || safeTotal))
      : Math.max(0, Math.round(Number(params.blocksRemaining) || 0));
  const unlockHeight = isPending
    ? null
    : explicitUnlockH !== null
      ? explicitUnlockH
      : startH !== null
        ? startH + safeTotal
        : curH !== null && rawStoredBlocks > 0
          ? curH + rawStoredBlocks
          : null;
  // BUG 11: When both unlockHeight and currentHeight are known (and confirmed), derive remainingBlocks
  // directly from unlockHeight - currentHeight so Unlock Block # and remaining blocks never contradict.
  const remBlocks = params.isMaturedOverride
    ? 0
    : isPending
      ? rawStoredBlocks
      : unlockHeight !== null && curH !== null
        ? Math.max(0, unlockHeight - curH)
        : rawStoredBlocks;

  if (!isPending && (params.isMaturedOverride || remBlocks <= 0)) {
    return {
      isMatured: true,
      remainingBlocks: 0,
      totalBlocks: safeTotal,
      remainingSeconds: 0,
      progressPct: 100,
      etaShort: 'Matured',
      unlockHeight,
      unlockDateLabel: null,
    };
  }

  const safeBlockSec =
    typeof params.blockTimeSeconds === 'number' &&
    Number.isFinite(params.blockTimeSeconds) &&
    params.blockTimeSeconds >= 30 &&
    params.blockTimeSeconds <= 600
      ? params.blockTimeSeconds
      : 120;
  const rawSeconds = Math.max(1, Math.round(remBlocks * safeBlockSec));
  // Tick down smoothly within a single block interval without falsely hitting 0 before confirmation
  const clampedElapsed = isPending
    ? 0
    : Math.max(
        0,
        Math.min(
          Math.max(0, Math.floor(safeBlockSec) - 1),
          Math.floor(params.elapsedSinceAnchorSec || 0)
        )
      );
  const remainingSeconds = Math.max(1, rawSeconds - clampedElapsed);
  const days = Math.floor(remainingSeconds / 86_400);
  const hours = Math.floor((remainingSeconds % 86_400) / 3_600);
  const mins = Math.floor((remainingSeconds % 3_600) / 60);
  const secs = remainingSeconds % 60;
  const etaShort =
    days > 0
      ? `${days}d ${hours}h ${mins}m`
      : hours > 0
        ? `${hours}h ${mins}m`
        : `${mins}m ${secs}s`;
  const progressPct = isPending
    ? 0
    : Number(
        Math.min(100, Math.max(0, ((safeTotal - remBlocks) / safeTotal) * 100)).toFixed(1)
      );
  const baseNowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  // BUG 9: Anchor Est. unlock date to (anchorMs ?? baseNowMs) + rawSeconds * 1000 so slow blocks (>120s)
  // never cause the estimated unlock timestamp to drift forward into the future.
  const baseAnchorMs =
    typeof params.anchorMs === 'number' && Number.isFinite(params.anchorMs)
      ? params.anchorMs
      : baseNowMs;
  const unlockDateLabel = isPending
    ? null
    : new Date(baseAnchorMs + rawSeconds * 1000).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });

  return {
    isMatured: false,
    remainingBlocks: remBlocks,
    totalBlocks: safeTotal,
    remainingSeconds,
    progressPct,
    etaShort,
    unlockHeight,
    unlockDateLabel,
  };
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
  // L10: Defer Blob URL revocation so browser/Electron download streams never race synchronous revoke
  window.setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 10_000);
}

/**
 * P-6: Saves a Hot Wallet recovery .txt backup via Electron's native Save As… dialog
 * (`dontAddToRecent`, atomic 0o600 write) when running in desktop mode, or falls back to
 * a short-lived Blob download in standalone browser mode (revoked quickly and on tab hide).
 */
export async function saveRecoveryTextFile(
  filename: string,
  content: string
): Promise<{
  ok: boolean;
  cancelled?: boolean;
  savedPath?: string;
  usedNativeDialog: boolean;
  error?: string;
}> {
  if (typeof window !== 'undefined' && typeof window.mlDesktop?.saveRecoveryTxt === 'function') {
    const res = await window.mlDesktop.saveRecoveryTxt({ filename, content });
    return {
      ok: Boolean(res?.ok),
      cancelled: Boolean(res?.cancelled),
      savedPath: res?.savedPath,
      usedNativeDialog: true,
      error: res?.error,
    };
  }
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    document.removeEventListener('visibilitychange', onHide);
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  };
  const onHide = () => {
    if (document.visibilityState === 'hidden') revoke();
  };
  document.addEventListener('visibilitychange', onHide);
  window.setTimeout(revoke, 3_000);
  return { ok: true, usedNativeDialog: false };
}

export async function computeBrowserSha256(text: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}
