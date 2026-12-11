import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AuditLogEntry,
  KnownOutboundSpendRecord,
  OperatingMode,
  RansomwareCanaryStatus,
  WalletSpendCanaryConfig,
  WalletSpendCanaryState,
  WalletSpendGuardStatus,
} from '../shared/types.ts';
import { isPathInside, writeJsonAtomically } from './userDataStore.ts';

/**
 * Tier 3 #16 — Out-of-Band Unauthorized Wallet Spend & Ransomware Canary Guard.
 *
 * Security & operational invariants:
 * - Out-of-band spend guard monitors mainnet spendable ML balance only (ignores simulation resets),
 *   tracks ML-PoolOps-initiated outbound spends (`recordKnownOutboundSpend`) with bounded TTL,
 *   and accounts for legitimate upward shifts in locked stake / active pool count so staking,
 *   self-delegation, reward sweeps, and unbonding transitions never false-trigger.
 * - Requires `confirmationLagPolls` (default 2) consecutive unexpected drop polls before alerting
 *   to absorb transient UTXO change confirmation-lag dips.
 * - Ransomware canary lives strictly inside isolated `<userDataDir>/.ml-poolops-canary.json`
 *   (with companion `.ml-poolops-canary.sig`) — NEVER inside the application/repository folder —
 *   and checks existence, JSON + magic + SHA-256 integrity, and top-level ransomware extensions.
 * - Both `autoLockOnUnexpectedSpend` and `autoLockOnCanaryTrip` default to `false` (alert-only
 *   by default, strictly opt-in) so operators never experience surprise staking halts.
 */

export const DEFAULT_WALLET_SPEND_CANARY_CONFIG: WalletSpendCanaryConfig = {
  spendGuardEnabled: true,
  minUnexpectedDropMlt: 50,
  confirmationLagPolls: 2,
  autoLockOnUnexpectedSpend: false,
  canaryEnabled: true,
  autoLockOnCanaryTrip: false,
};

export const DEFAULT_KNOWN_OUTBOUND_TTL_MS = 10 * 60_000;
export const CANARY_MAGIC = 'ML_POOLOPS_RANSOMWARE_CANARY_V1';
export const CANARY_FILE_NAME = '.ml-poolops-canary.json';
export const CANARY_SIG_FILE_NAME = '.ml-poolops-canary.sig';

export const SUSPICIOUS_RANSOMWARE_EXTENSIONS: readonly string[] = [
  '.locked',
  '.encrypted',
  '.crypt',
  '.enc',
  '.ransom',
  '.lockbit',
  '.blackcat',
  '.akira',
  '.play',
  '.ryuk',
  '.wannacry',
  '.crypted',
] as const;

const MIN_POOL_PLEDGE_ML_FALLBACK = 40_000;
const MAX_KNOWN_OUTBOUND_RECORDS = 500;
const MAX_SUSPICIOUS_FILES_REPORTED = 64;
const MAX_CANARY_FILE_BYTES = 64 * 1024;
const MAX_DROP_THRESHOLD_MLT = 100_000_000;

export type AutoLockTriggerReason = 'unexpected_wallet_spend' | 'ransomware_canary_tripped';

type LogCallback = (
  category: AuditLogEntry['category'],
  summary: string,
  detail: string,
  severity: AuditLogEntry['severity'],
  rpcMethod?: string
) => void;

export interface CanaryHashInput {
  magic: string;
  schemaVersion?: number;
  nonceHex: string;
  createdAt: string;
}

export interface CanaryFilePayload {
  magic: typeof CANARY_MAGIC;
  schemaVersion: 1;
  nonceHex: string;
  createdAt: string;
  integritySha256: string;
}

interface CanarySignatureFilePayload {
  schemaVersion: 1;
  magic: typeof CANARY_MAGIC;
  integritySha256: string;
  fileSha256: string;
  updatedAt: string;
}

export interface EvaluateSpendableDeltaInput {
  baselineSpendableMlt: number | null;
  currentSpendableMlt: number;
  knownPendingOutboundMlt?: number;
  lockedDeltaMlt?: number;
  minUnexpectedDropMlt: number;
  confirmationLagPolls: number;
  previousConsecutiveUnexpectedPolls: number;
}

export interface EvaluateSpendableDeltaResult {
  initializedBaseline: boolean;
  nextBaselineSpendableMlt: number;
  rawDropMlt: number;
  accountedDropMlt: number;
  unexpectedDropMlt: number;
  exceedsThreshold: boolean;
  consecutiveUnexpectedPolls: number;
  alertTripped: boolean;
  balanceRecoveredOrIncreased: boolean;
}

export interface EvaluateSpendableBalanceInput {
  spendableMlt: number;
  mode: OperatingMode;
  activePoolCount?: number;
  lockedStakedMlt?: number;
  nowMs?: number;
}

export interface EvaluateSpendableBalanceResult {
  alertTripped: boolean;
  autoLockTriggered: boolean;
  unexpectedDropMlt: number | null;
  state: WalletSpendCanaryState;
}

export interface VerifyCanaryResult {
  tripped: boolean;
  autoLockTriggered: boolean;
  status: RansomwareCanaryStatus;
}

export interface WalletSpendCanaryAcknowledgeOptions {
  clearSpendAlert?: boolean;
  reinitializeCanary?: boolean;
}

export interface WalletSpendCanaryGuardOptions {
  userDataDir: string;
  appDir?: string;
  initialConfig?: Partial<WalletSpendCanaryConfig>;
  log?: LogCallback;
  onUnexpectedSpendAlert?: (
    dropMlt: number,
    state: WalletSpendCanaryState
  ) => void | Promise<void>;
  onCanaryTripped?: (
    status: RansomwareCanaryStatus,
    state: WalletSpendCanaryState
  ) => void | Promise<void>;
  onAutoLockRequested?: (
    trigger: AutoLockTriggerReason,
    reason: string
  ) => void | Promise<void>;
}

function roundMl(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sha256BufferHex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeConfig(
  base: WalletSpendCanaryConfig,
  partial?: Partial<WalletSpendCanaryConfig> | null
): WalletSpendCanaryConfig {
  if (!partial || typeof partial !== 'object') {
    return { ...base };
  }
  const minDrop =
    typeof partial.minUnexpectedDropMlt === 'number' &&
    Number.isFinite(partial.minUnexpectedDropMlt) &&
    partial.minUnexpectedDropMlt > 0
      ? Math.min(MAX_DROP_THRESHOLD_MLT, partial.minUnexpectedDropMlt)
      : base.minUnexpectedDropMlt;

  const lagPolls =
    typeof partial.confirmationLagPolls === 'number' &&
    Number.isFinite(partial.confirmationLagPolls)
      ? Math.max(1, Math.min(10, Math.round(partial.confirmationLagPolls)))
      : base.confirmationLagPolls;

  return {
    spendGuardEnabled:
      typeof partial.spendGuardEnabled === 'boolean'
        ? partial.spendGuardEnabled
        : base.spendGuardEnabled,
    minUnexpectedDropMlt: minDrop,
    confirmationLagPolls: lagPolls,
    autoLockOnUnexpectedSpend:
      typeof partial.autoLockOnUnexpectedSpend === 'boolean'
        ? partial.autoLockOnUnexpectedSpend
        : base.autoLockOnUnexpectedSpend,
    canaryEnabled:
      typeof partial.canaryEnabled === 'boolean' ? partial.canaryEnabled : base.canaryEnabled,
    autoLockOnCanaryTrip:
      typeof partial.autoLockOnCanaryTrip === 'boolean'
        ? partial.autoLockOnCanaryTrip
        : base.autoLockOnCanaryTrip,
  };
}

/**
 * Validates an incoming partial `WalletSpendCanaryConfig` payload (e.g. from HTTP API).
 */
export function validateWalletSpendCanaryConfigPartial(
  raw: unknown
): { ok: boolean; value?: Partial<WalletSpendCanaryConfig>; error?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Wallet spend & canary config payload must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  const out: Partial<WalletSpendCanaryConfig> = {};

  if (obj.spendGuardEnabled !== undefined) {
    if (typeof obj.spendGuardEnabled !== 'boolean') {
      return { ok: false, error: 'spendGuardEnabled must be a boolean.' };
    }
    out.spendGuardEnabled = obj.spendGuardEnabled;
  }

  if (obj.minUnexpectedDropMlt !== undefined) {
    if (
      typeof obj.minUnexpectedDropMlt !== 'number' ||
      !Number.isFinite(obj.minUnexpectedDropMlt) ||
      obj.minUnexpectedDropMlt <= 0 ||
      obj.minUnexpectedDropMlt > MAX_DROP_THRESHOLD_MLT
    ) {
      return {
        ok: false,
        error: `minUnexpectedDropMlt must be a finite number > 0 (max ${MAX_DROP_THRESHOLD_MLT}).`,
      };
    }
    out.minUnexpectedDropMlt = obj.minUnexpectedDropMlt;
  }

  if (obj.confirmationLagPolls !== undefined) {
    if (
      typeof obj.confirmationLagPolls !== 'number' ||
      !Number.isInteger(obj.confirmationLagPolls) ||
      obj.confirmationLagPolls < 1 ||
      obj.confirmationLagPolls > 10
    ) {
      return { ok: false, error: 'confirmationLagPolls must be an integer between 1 and 10.' };
    }
    out.confirmationLagPolls = obj.confirmationLagPolls;
  }

  if (obj.autoLockOnUnexpectedSpend !== undefined) {
    if (typeof obj.autoLockOnUnexpectedSpend !== 'boolean') {
      return { ok: false, error: 'autoLockOnUnexpectedSpend must be a boolean.' };
    }
    out.autoLockOnUnexpectedSpend = obj.autoLockOnUnexpectedSpend;
  }

  if (obj.canaryEnabled !== undefined) {
    if (typeof obj.canaryEnabled !== 'boolean') {
      return { ok: false, error: 'canaryEnabled must be a boolean.' };
    }
    out.canaryEnabled = obj.canaryEnabled;
  }

  if (obj.autoLockOnCanaryTrip !== undefined) {
    if (typeof obj.autoLockOnCanaryTrip !== 'boolean') {
      return { ok: false, error: 'autoLockOnCanaryTrip must be a boolean.' };
    }
    out.autoLockOnCanaryTrip = obj.autoLockOnCanaryTrip;
  }

  return { ok: true, value: out };
}

/**
 * Computes deterministic SHA-256 integrity hash over canonical ransomware canary payload fields.
 */
export function computeCanaryIntegrityHash(payload: CanaryHashInput): string {
  const schemaVersion = payload.schemaVersion ?? 1;
  const canonical = `${payload.magic}|${schemaVersion}|${payload.nonceHex}|${payload.createdAt}`;
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Pure (or single-directory top-level) detector for sudden ransomware-associated file extensions.
 * Accepts either a list of filenames (pure mode for unit tests) or a directory path to scan
 * strictly at top level (non-recursive).
 */
export function findSuspiciousRansomwareFiles(
  entriesOrDir: readonly string[] | string,
  extensions: readonly string[] = SUSPICIOUS_RANSOMWARE_EXTENSIONS
): string[] {
  const normalizedExts = extensions
    .map((ext) => String(ext || '').trim().toLowerCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1);
  if (normalizedExts.length === 0) return [];

  let candidateNames: string[] = [];
  if (typeof entriesOrDir === 'string') {
    try {
      if (!fs.existsSync(entriesOrDir)) return [];
      const dirents = fs.readdirSync(entriesOrDir, { withFileTypes: true });
      candidateNames = dirents
        .filter((d) => d.isFile() || d.isSymbolicLink())
        .map((d) => d.name);
    } catch {
      return [];
    }
  } else if (Array.isArray(entriesOrDir)) {
    candidateNames = entriesOrDir.filter((n): n is string => typeof n === 'string');
  } else {
    return [];
  }

  const matched = new Set<string>();
  for (const rawName of candidateNames) {
    const baseName = path.basename(rawName).trim();
    if (!baseName) continue;
    const lower = baseName.toLowerCase();
    if (normalizedExts.some((ext) => lower.endsWith(ext))) {
      matched.add(baseName);
    }
  }

  return Array.from(matched).sort().slice(0, MAX_SUSPICIOUS_FILES_REPORTED);
}

/**
 * Pure spendable balance delta and confirmation-lag evaluator for out-of-band spend detection.
 */
export function evaluateSpendableDelta(
  input: EvaluateSpendableDeltaInput
): EvaluateSpendableDeltaResult {
  const current = Math.max(0, Number.isFinite(input.currentSpendableMlt) ? input.currentSpendableMlt : 0);
  const safeMinDrop =
    Number.isFinite(input.minUnexpectedDropMlt) && input.minUnexpectedDropMlt > 0
      ? input.minUnexpectedDropMlt
      : DEFAULT_WALLET_SPEND_CANARY_CONFIG.minUnexpectedDropMlt;
  const safeLagPolls = Math.max(
    1,
    Math.min(
      10,
      Number.isFinite(input.confirmationLagPolls)
        ? Math.round(input.confirmationLagPolls)
        : DEFAULT_WALLET_SPEND_CANARY_CONFIG.confirmationLagPolls
    )
  );
  const prevConsecutive = Math.max(
    0,
    Number.isFinite(input.previousConsecutiveUnexpectedPolls)
      ? Math.round(input.previousConsecutiveUnexpectedPolls)
      : 0
  );

  if (input.baselineSpendableMlt === null || !Number.isFinite(input.baselineSpendableMlt)) {
    return {
      initializedBaseline: true,
      nextBaselineSpendableMlt: roundMl(current),
      rawDropMlt: 0,
      accountedDropMlt: 0,
      unexpectedDropMlt: 0,
      exceedsThreshold: false,
      consecutiveUnexpectedPolls: 0,
      alertTripped: false,
      balanceRecoveredOrIncreased: false,
    };
  }

  const baseline = Math.max(0, input.baselineSpendableMlt);

  if (current >= baseline) {
    return {
      initializedBaseline: false,
      nextBaselineSpendableMlt: roundMl(current),
      rawDropMlt: 0,
      accountedDropMlt: 0,
      unexpectedDropMlt: 0,
      exceedsThreshold: false,
      consecutiveUnexpectedPolls: 0,
      alertTripped: false,
      balanceRecoveredOrIncreased: true,
    };
  }

  const rawDropMlt = roundMl(baseline - current);
  const knownOutbound = Math.max(
    0,
    Number.isFinite(input.knownPendingOutboundMlt ?? 0) ? (input.knownPendingOutboundMlt ?? 0) : 0
  );
  const lockedDelta = Math.max(
    0,
    Number.isFinite(input.lockedDeltaMlt ?? 0) ? (input.lockedDeltaMlt ?? 0) : 0
  );
  const accountedDropMlt = roundMl(knownOutbound + lockedDelta);
  const unexpectedDropMlt = roundMl(Math.max(0, rawDropMlt - accountedDropMlt));
  const exceedsThreshold = unexpectedDropMlt >= safeMinDrop;

  if (exceedsThreshold) {
    const consecutiveUnexpectedPolls = prevConsecutive + 1;
    return {
      initializedBaseline: false,
      nextBaselineSpendableMlt: roundMl(baseline),
      rawDropMlt,
      accountedDropMlt,
      unexpectedDropMlt,
      exceedsThreshold: true,
      consecutiveUnexpectedPolls,
      alertTripped: consecutiveUnexpectedPolls >= safeLagPolls,
      balanceRecoveredOrIncreased: false,
    };
  }

  // Drop did not exceed threshold: only lower baseline by legitimately accounted spend/lock
  // so small repeated unexplained ("salami") drops still accumulate against the baseline.
  const nextBaselineSpendableMlt =
    accountedDropMlt > 0
      ? roundMl(Math.max(current, baseline - accountedDropMlt))
      : roundMl(baseline);

  return {
    initializedBaseline: false,
    nextBaselineSpendableMlt,
    rawDropMlt,
    accountedDropMlt,
    unexpectedDropMlt,
    exceedsThreshold: false,
    consecutiveUnexpectedPolls: 0,
    alertTripped: false,
    balanceRecoveredOrIncreased: prevConsecutive > 0,
  };
}

function parseCanaryPayload(rawText: string): CanaryFilePayload | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<CanaryFilePayload>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.magic !== CANARY_MAGIC) return null;
    if (parsed.schemaVersion !== 1) return null;
    if (typeof parsed.nonceHex !== 'string' || !/^[0-9a-f]{16,128}$/i.test(parsed.nonceHex)) {
      return null;
    }
    if (typeof parsed.createdAt !== 'string' || parsed.createdAt.trim().length === 0) {
      return null;
    }
    if (
      typeof parsed.integritySha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(parsed.integritySha256)
    ) {
      return null;
    }
    return {
      magic: CANARY_MAGIC,
      schemaVersion: 1,
      nonceHex: parsed.nonceHex,
      createdAt: parsed.createdAt,
      integritySha256: parsed.integritySha256.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function parseCanarySigPayload(rawText: string): CanarySignatureFilePayload | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<CanarySignatureFilePayload>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.schemaVersion !== 1 || parsed.magic !== CANARY_MAGIC) return null;
    if (
      typeof parsed.integritySha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(parsed.integritySha256)
    ) {
      return null;
    }
    if (typeof parsed.fileSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(parsed.fileSha256)) {
      return null;
    }
    if (typeof parsed.updatedAt !== 'string' || parsed.updatedAt.trim().length === 0) {
      return null;
    }
    return {
      schemaVersion: 1,
      magic: CANARY_MAGIC,
      integritySha256: parsed.integritySha256.toLowerCase(),
      fileSha256: parsed.fileSha256.toLowerCase(),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

export class WalletSpendCanaryGuard {
  private readonly userDataDir: string;
  private readonly appDir: string | null;
  private readonly isUserDataIsolated: boolean;
  private readonly canaryFilePath: string;
  private readonly canarySigPath: string;
  private readonly log?: LogCallback;
  private readonly onUnexpectedSpendAlert?: WalletSpendCanaryGuardOptions['onUnexpectedSpendAlert'];
  private readonly onCanaryTripped?: WalletSpendCanaryGuardOptions['onCanaryTripped'];
  private readonly onAutoLockRequested?: WalletSpendCanaryGuardOptions['onAutoLockRequested'];

  private config: WalletSpendCanaryConfig;
  private spendGuard: WalletSpendGuardStatus;
  private ransomwareCanary: RansomwareCanaryStatus;

  private knownOutboundSpends: KnownOutboundSpendRecord[] = [];
  private baselineLockedStakedMlt: number | null = null;
  private lastObservedLockedStakedMlt: number | null = null;
  private baselineActivePoolCount: number | null = null;
  private lastObservedActivePoolCount: number | null = null;
  private spendAlertNotified = false;

  private expectedIntegritySha256: string | null = null;
  private expectedFileSha256: string | null = null;
  private canaryTripNotified = false;

  constructor(options: WalletSpendCanaryGuardOptions) {
    this.userDataDir = path.resolve(options.userDataDir);
    this.appDir = options.appDir ? path.resolve(options.appDir) : null;
    this.isUserDataIsolated = this.appDir ? !isPathInside(this.userDataDir, this.appDir) : true;
    this.canaryFilePath = path.resolve(this.userDataDir, CANARY_FILE_NAME);
    this.canarySigPath = path.resolve(this.userDataDir, CANARY_SIG_FILE_NAME);

    if (
      !isPathInside(this.canaryFilePath, this.userDataDir) ||
      !isPathInside(this.canarySigPath, this.userDataDir)
    ) {
      throw new Error('Canary paths must stay strictly confined within userDataDir.');
    }

    this.log = options.log;
    this.onUnexpectedSpendAlert = options.onUnexpectedSpendAlert;
    this.onCanaryTripped = options.onCanaryTripped;
    this.onAutoLockRequested = options.onAutoLockRequested;

    this.config = normalizeConfig(DEFAULT_WALLET_SPEND_CANARY_CONFIG, options.initialConfig);

    this.spendGuard = {
      enabled: this.config.spendGuardEnabled,
      status: this.config.spendGuardEnabled ? 'uninitialized' : 'disabled',
      lastObservedSpendableMlt: null,
      baselineSpendableMlt: null,
      lastUnexpectedDropMlt: null,
      consecutiveUnexpectedPolls: 0,
      knownPendingOutboundMlt: 0,
      autoLockTriggered: false,
      lastAlertAt: null,
      lastCheckedAt: null,
      summary: this.config.spendGuardEnabled
        ? 'Waiting for first mainnet spendable balance sample to establish baseline.'
        : 'Unauthorized wallet spend guard is disabled.',
    };

    this.ransomwareCanary = {
      enabled: this.config.canaryEnabled,
      status: this.config.canaryEnabled ? 'uninitialized' : 'disabled',
      canaryFilePath: this.isUserDataIsolated ? this.canaryFilePath : null,
      expectedSha256Prefix: null,
      suspiciousFiles: [],
      autoLockTriggered: false,
      lastVerifiedAt: null,
      lastTripAt: null,
      detail: this.config.canaryEnabled
        ? 'Ransomware canary not yet initialized.'
        : 'Ransomware canary guard is disabled.',
    };
  }

  private buildStateSnapshot(): WalletSpendCanaryState {
    return {
      config: { ...this.config },
      spendGuard: { ...this.spendGuard },
      ransomwareCanary: {
        ...this.ransomwareCanary,
        suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
      },
    };
  }

  private pruneExpiredOutboundSpends(nowMs: number): number {
    this.knownOutboundSpends = this.knownOutboundSpends.filter(
      (rec) => rec.amountMlt > 0 && rec.expiresAtMs > nowMs
    );
    const total = roundMl(
      this.knownOutboundSpends.reduce((acc, rec) => acc + rec.amountMlt, 0)
    );
    this.spendGuard.knownPendingOutboundMlt = total;
    return total;
  }

  private consumeKnownOutboundSpendsFifo(amountToConsume: number): number {
    let remaining = Math.max(0, amountToConsume);
    let consumedTotal = 0;
    const nextList: KnownOutboundSpendRecord[] = [];

    for (const rec of this.knownOutboundSpends) {
      if (remaining <= 0.0001) {
        nextList.push(rec);
        continue;
      }
      if (rec.amountMlt <= remaining + 0.0001) {
        consumedTotal += rec.amountMlt;
        remaining = Math.max(0, remaining - rec.amountMlt);
      } else {
        consumedTotal += remaining;
        nextList.push({
          ...rec,
          amountMlt: roundMl(rec.amountMlt - remaining),
        });
        remaining = 0;
      }
    }

    this.knownOutboundSpends = nextList;
    this.spendGuard.knownPendingOutboundMlt = roundMl(
      this.knownOutboundSpends.reduce((acc, rec) => acc + rec.amountMlt, 0)
    );
    return roundMl(consumedTotal);
  }

  /**
   * Records a legitimate ML-PoolOps-initiated outbound spend (pool creation, self-delegation,
   * reward sweep, etc.) so subsequent wallet balance polls never false-trigger an alert.
   */
  public recordKnownOutboundSpend(
    amountMlt: number,
    reason: string,
    txId?: string | null,
    ttlMs: number = DEFAULT_KNOWN_OUTBOUND_TTL_MS,
    nowMs: number = Date.now()
  ): KnownOutboundSpendRecord {
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    this.pruneExpiredOutboundSpends(safeNowMs);

    const safeAmount =
      typeof amountMlt === 'number' && Number.isFinite(amountMlt) && amountMlt > 0
        ? roundMl(amountMlt)
        : 0;
    const safeReason =
      typeof reason === 'string' && reason.trim().length > 0
        ? reason.trim().slice(0, 160)
        : 'authorized_outbound_spend';
    const safeTxId =
      typeof txId === 'string' && txId.trim().length > 0 ? txId.trim().slice(0, 128) : null;
    const safeTtlMs =
      typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
        ? Math.max(1, Math.min(24 * 60 * 60_000, Math.round(ttlMs)))
        : DEFAULT_KNOWN_OUTBOUND_TTL_MS;

    const record: KnownOutboundSpendRecord = {
      id: `spend-${crypto.randomBytes(6).toString('hex')}`,
      amountMlt: safeAmount,
      reason: safeReason,
      txId: safeTxId,
      recordedAtMs: safeNowMs,
      expiresAtMs: safeNowMs + safeTtlMs,
    };

    if (safeAmount > 0) {
      this.knownOutboundSpends.push(record);
      if (this.knownOutboundSpends.length > MAX_KNOWN_OUTBOUND_RECORDS) {
        this.knownOutboundSpends = this.knownOutboundSpends.slice(-MAX_KNOWN_OUTBOUND_RECORDS);
      }
      this.spendGuard.knownPendingOutboundMlt = roundMl(
        this.knownOutboundSpends.reduce((acc, rec) => acc + rec.amountMlt, 0)
      );
    }

    return { ...record };
  }

  public getKnownOutboundSpends(nowMs: number = Date.now()): KnownOutboundSpendRecord[] {
    this.pruneExpiredOutboundSpends(nowMs);
    return this.knownOutboundSpends.map((rec) => ({ ...rec }));
  }

  /**
   * Evaluates an observed spendable wallet balance sample against the mainnet baseline,
   * accounting for active known outbound spends, legitimate stake lock increases, and
   * `confirmationLagPolls` hysteresis.
   */
  public async evaluateSpendableBalance(
    input: EvaluateSpendableBalanceInput
  ): Promise<EvaluateSpendableBalanceResult> {
    const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (!this.config.spendGuardEnabled) {
      this.spendGuard.enabled = false;
      this.spendGuard.status = 'disabled';
      this.spendGuard.lastCheckedAt = nowIso;
      this.spendGuard.summary = 'Unauthorized wallet spend guard is disabled.';
      return {
        alertTripped: false,
        autoLockTriggered: false,
        unexpectedDropMlt: null,
        state: this.buildStateSnapshot(),
      };
    }

    // Strictly enforce on live mainnet only (ignore Simulation resets and sandbox balance changes)
    if (input.mode !== 'mainnet') {
      return {
        alertTripped: false,
        autoLockTriggered: false,
        unexpectedDropMlt: null,
        state: this.buildStateSnapshot(),
      };
    }

    if (
      typeof input.spendableMlt !== 'number' ||
      !Number.isFinite(input.spendableMlt) ||
      input.spendableMlt < 0
    ) {
      return {
        alertTripped: false,
        autoLockTriggered: false,
        unexpectedDropMlt: null,
        state: this.buildStateSnapshot(),
      };
    }

    const spendableMlt = roundMl(input.spendableMlt);
    const knownPendingOutboundMlt = this.pruneExpiredOutboundSpends(nowMs);
    this.spendGuard.enabled = true;
    this.spendGuard.lastObservedSpendableMlt = spendableMlt;
    this.spendGuard.lastCheckedAt = nowIso;

    const hasLockedInput =
      typeof input.lockedStakedMlt === 'number' &&
      Number.isFinite(input.lockedStakedMlt) &&
      input.lockedStakedMlt >= 0;
    const hasPoolCountInput =
      typeof input.activePoolCount === 'number' &&
      Number.isFinite(input.activePoolCount) &&
      input.activePoolCount >= 0;

    if (hasLockedInput) {
      this.lastObservedLockedStakedMlt = roundMl(input.lockedStakedMlt as number);
    }
    if (hasPoolCountInput) {
      this.lastObservedActivePoolCount = Math.floor(input.activePoolCount as number);
    }

    // Compute legitimate upward stake lock shift to avoid false positives on pool creation / stake lock
    let lockedDeltaMlt = 0;
    if (hasLockedInput && this.baselineLockedStakedMlt !== null) {
      lockedDeltaMlt = Math.max(0, roundMl((input.lockedStakedMlt as number) - this.baselineLockedStakedMlt));
    } else if (
      !hasLockedInput &&
      hasPoolCountInput &&
      this.baselineActivePoolCount !== null &&
      Math.floor(input.activePoolCount as number) > this.baselineActivePoolCount
    ) {
      const poolDelta = Math.floor(input.activePoolCount as number) - this.baselineActivePoolCount;
      lockedDeltaMlt = poolDelta * MIN_POOL_PLEDGE_ML_FALLBACK;
    }

    // If an unacknowledged alert is already active, keep it latched until operator acknowledges
    if (this.spendGuard.status === 'alert_unexpected_spend') {
      const currentEval = evaluateSpendableDelta({
        baselineSpendableMlt: this.spendGuard.baselineSpendableMlt,
        currentSpendableMlt: spendableMlt,
        knownPendingOutboundMlt,
        lockedDeltaMlt,
        minUnexpectedDropMlt: this.config.minUnexpectedDropMlt,
        confirmationLagPolls: this.config.confirmationLagPolls,
        previousConsecutiveUnexpectedPolls: this.spendGuard.consecutiveUnexpectedPolls,
      });
      if (currentEval.exceedsThreshold) {
        this.spendGuard.consecutiveUnexpectedPolls = currentEval.consecutiveUnexpectedPolls;
        this.spendGuard.lastUnexpectedDropMlt = currentEval.unexpectedDropMlt;
      }
      return {
        alertTripped: true,
        autoLockTriggered: this.spendGuard.autoLockTriggered,
        unexpectedDropMlt: currentEval.exceedsThreshold
          ? currentEval.unexpectedDropMlt
          : this.spendGuard.lastUnexpectedDropMlt,
        state: this.buildStateSnapshot(),
      };
    }

    const evaluation = evaluateSpendableDelta({
      baselineSpendableMlt: this.spendGuard.baselineSpendableMlt,
      currentSpendableMlt: spendableMlt,
      knownPendingOutboundMlt,
      lockedDeltaMlt,
      minUnexpectedDropMlt: this.config.minUnexpectedDropMlt,
      confirmationLagPolls: this.config.confirmationLagPolls,
      previousConsecutiveUnexpectedPolls: this.spendGuard.consecutiveUnexpectedPolls,
    });

    if (evaluation.initializedBaseline) {
      this.spendGuard.baselineSpendableMlt = evaluation.nextBaselineSpendableMlt;
      this.spendGuard.status = 'monitoring';
      this.spendGuard.consecutiveUnexpectedPolls = 0;
      this.spendGuard.lastUnexpectedDropMlt = null;
      if (hasLockedInput) this.baselineLockedStakedMlt = roundMl(input.lockedStakedMlt as number);
      if (hasPoolCountInput) this.baselineActivePoolCount = Math.floor(input.activePoolCount as number);
      this.spendGuard.summary = `Baseline established at ${spendableMlt.toFixed(2)} ML; monitoring mainnet spendable balance.`;
      return {
        alertTripped: false,
        autoLockTriggered: false,
        unexpectedDropMlt: null,
        state: this.buildStateSnapshot(),
      };
    }

    if (evaluation.exceedsThreshold) {
      this.spendGuard.consecutiveUnexpectedPolls = evaluation.consecutiveUnexpectedPolls;
      this.spendGuard.lastUnexpectedDropMlt = evaluation.unexpectedDropMlt;

      if (evaluation.alertTripped) {
        this.spendGuard.status = 'alert_unexpected_spend';
        this.spendGuard.lastAlertAt = nowIso;
        const reason = `Unexpected mainnet spendable balance drop of ${evaluation.unexpectedDropMlt.toFixed(2)} ML persisted across ${evaluation.consecutiveUnexpectedPolls} consecutive polls (baseline ${this.spendGuard.baselineSpendableMlt?.toFixed(2) ?? '0.00'} ML -> ${spendableMlt.toFixed(2)} ML).`;
        this.spendGuard.summary = reason;

        if (!this.spendAlertNotified) {
          this.spendAlertNotified = true;
          this.log?.('security', 'Unexpected Mainnet Wallet Spend Alert', reason, 'critical');

          if (this.config.autoLockOnUnexpectedSpend === true) {
            this.spendGuard.autoLockTriggered = true;
            if (this.onAutoLockRequested) {
              try {
                await this.onAutoLockRequested('unexpected_wallet_spend', reason);
              } catch (err) {
                this.log?.(
                  'security',
                  'Auto-Lock Callback Error (Unexpected Spend)',
                  err instanceof Error ? err.message : String(err),
                  'warning'
                );
              }
            }
          }

          if (this.onUnexpectedSpendAlert) {
            try {
              await this.onUnexpectedSpendAlert(
                evaluation.unexpectedDropMlt,
                this.buildStateSnapshot()
              );
            } catch (err) {
              this.log?.(
                'security',
                'Unexpected Spend Alert Callback Error',
                err instanceof Error ? err.message : String(err),
                'warning'
              );
            }
          }
        }

        return {
          alertTripped: true,
          autoLockTriggered: this.spendGuard.autoLockTriggered,
          unexpectedDropMlt: evaluation.unexpectedDropMlt,
          state: this.buildStateSnapshot(),
        };
      }

      // Confirmation-lag window active: warn in summary, do not alert or auto-lock yet
      this.spendGuard.status = 'monitoring';
      this.spendGuard.summary = `Pending drop verification (${evaluation.unexpectedDropMlt.toFixed(2)} ML, poll ${evaluation.consecutiveUnexpectedPolls}/${this.config.confirmationLagPolls}) — waiting for confirmation lag.`;
      return {
        alertTripped: false,
        autoLockTriggered: false,
        unexpectedDropMlt: evaluation.unexpectedDropMlt,
        state: this.buildStateSnapshot(),
      };
    }

    // Balance recovered, increased, or drop was fully explained by known outbound spend / locked stake
    this.spendGuard.status = 'monitoring';
    this.spendGuard.consecutiveUnexpectedPolls = 0;
    this.spendGuard.lastUnexpectedDropMlt = null;
    this.spendGuard.baselineSpendableMlt = evaluation.nextBaselineSpendableMlt;

    // Consume matched known outbound records once an accounted drop actually settles on-chain
    if (evaluation.rawDropMlt > 0 && knownPendingOutboundMlt > 0) {
      this.consumeKnownOutboundSpendsFifo(Math.min(evaluation.rawDropMlt, knownPendingOutboundMlt));
    }

    if (hasLockedInput) {
      this.baselineLockedStakedMlt = roundMl(input.lockedStakedMlt as number);
    }
    if (hasPoolCountInput) {
      this.baselineActivePoolCount = Math.floor(input.activePoolCount as number);
    }

    this.spendGuard.summary = `Monitoring mainnet spendable balance (baseline ${this.spendGuard.baselineSpendableMlt.toFixed(2)} ML, current ${spendableMlt.toFixed(2)} ML).`;

    return {
      alertTripped: false,
      autoLockTriggered: false,
      unexpectedDropMlt: null,
      state: this.buildStateSnapshot(),
    };
  }

  /**
   * Resets an unexpected spend alert back to monitoring and optionally re-baselines
   * to the most recently observed mainnet spendable balance.
   */
  public acknowledgeSpendAlert(resetBaselineToCurrent = true): WalletSpendGuardStatus {
    this.spendAlertNotified = false;
    this.spendGuard.consecutiveUnexpectedPolls = 0;
    this.spendGuard.lastUnexpectedDropMlt = null;
    this.spendGuard.autoLockTriggered = false;

    if (resetBaselineToCurrent && this.spendGuard.lastObservedSpendableMlt !== null) {
      this.spendGuard.baselineSpendableMlt = this.spendGuard.lastObservedSpendableMlt;
      if (this.lastObservedLockedStakedMlt !== null) {
        this.baselineLockedStakedMlt = this.lastObservedLockedStakedMlt;
      }
      if (this.lastObservedActivePoolCount !== null) {
        this.baselineActivePoolCount = this.lastObservedActivePoolCount;
      }
    }

    if (!this.config.spendGuardEnabled) {
      this.spendGuard.status = 'disabled';
      this.spendGuard.summary = 'Unauthorized wallet spend guard is disabled.';
    } else if (this.spendGuard.baselineSpendableMlt !== null) {
      this.spendGuard.status = 'monitoring';
      this.spendGuard.summary = `Spend alert acknowledged; baseline set to ${this.spendGuard.baselineSpendableMlt.toFixed(2)} ML.`;
    } else {
      this.spendGuard.status = 'uninitialized';
      this.spendGuard.summary = 'Spend alert acknowledged; awaiting next mainnet balance sample.';
    }

    return { ...this.spendGuard };
  }

  /**
   * Creates `<userDataDir>/.ml-poolops-canary.json` (and companion `.ml-poolops-canary.sig`)
   * atomically if missing or when `forceRecreate === true`. If an existing canary file is
   * already present and `forceRecreate` is false, verifies its integrity without overwriting
   * tampered evidence.
   */
  public initializeCanary(forceRecreate = false): RansomwareCanaryStatus {
    const nowIso = new Date().toISOString();

    if (!this.config.canaryEnabled) {
      this.ransomwareCanary.enabled = false;
      this.ransomwareCanary.status = 'disabled';
      this.ransomwareCanary.detail = 'Ransomware canary guard is disabled.';
      return {
        ...this.ransomwareCanary,
        suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
      };
    }

    if (!this.isUserDataIsolated) {
      this.ransomwareCanary.enabled = true;
      this.ransomwareCanary.status = 'uninitialized';
      this.ransomwareCanary.canaryFilePath = null;
      this.ransomwareCanary.detail =
        'Refused to initialize ransomware canary inside the application/repository directory.';
      return {
        ...this.ransomwareCanary,
        suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
      };
    }

    this.ransomwareCanary.enabled = true;
    this.ransomwareCanary.canaryFilePath = this.canaryFilePath;

    if (!forceRecreate && fs.existsSync(this.canaryFilePath)) {
      const check = this.inspectExistingCanaryFile();
      if (check.ok && check.payload && check.fileSha256) {
        this.expectedIntegritySha256 = check.payload.integritySha256;
        this.expectedFileSha256 = check.fileSha256;
        if (!fs.existsSync(this.canarySigPath)) {
          const sigPayload: CanarySignatureFilePayload = {
            schemaVersion: 1,
            magic: CANARY_MAGIC,
            integritySha256: check.payload.integritySha256,
            fileSha256: check.fileSha256,
            updatedAt: nowIso,
          };
          writeJsonAtomically(this.canarySigPath, sigPayload, 'ransomware-canary-sig');
        }
        this.ransomwareCanary.status = 'intact';
        this.ransomwareCanary.expectedSha256Prefix = check.payload.integritySha256.slice(0, 16);
        this.ransomwareCanary.lastVerifiedAt = nowIso;
        this.ransomwareCanary.suspiciousFiles = [];
        this.ransomwareCanary.detail = `Ransomware canary intact (SHA-256 ${this.ransomwareCanary.expectedSha256Prefix}...).`;
        return {
          ...this.ransomwareCanary,
          suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
        };
      }

      // Existing canary file is already corrupt/tampered — preserve evidence instead of silently overwriting
      this.ransomwareCanary.status = 'tampered';
      this.ransomwareCanary.lastVerifiedAt = nowIso;
      this.ransomwareCanary.lastTripAt = this.ransomwareCanary.lastTripAt ?? nowIso;
      this.ransomwareCanary.detail =
        check.reason || 'Existing ransomware canary file failed integrity verification.';
      return {
        ...this.ransomwareCanary,
        suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
      };
    }

    const nonceHex = crypto.randomBytes(32).toString('hex');
    const integritySha256 = computeCanaryIntegrityHash({
      magic: CANARY_MAGIC,
      schemaVersion: 1,
      nonceHex,
      createdAt: nowIso,
    });
    const payload: CanaryFilePayload = {
      magic: CANARY_MAGIC,
      schemaVersion: 1,
      nonceHex,
      createdAt: nowIso,
      integritySha256,
    };

    const wroteCanary = writeJsonAtomically(this.canaryFilePath, payload, 'ransomware-canary');
    if (!wroteCanary) {
      this.ransomwareCanary.status = 'uninitialized';
      this.ransomwareCanary.detail = 'Failed to write ransomware canary file atomically.';
      return {
        ...this.ransomwareCanary,
        suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
      };
    }

    let fileSha256: string;
    try {
      fileSha256 = sha256BufferHex(fs.readFileSync(this.canaryFilePath));
    } catch {
      fileSha256 = sha256BufferHex(Buffer.from(JSON.stringify(payload, null, 2), 'utf8'));
    }

    const sigPayload: CanarySignatureFilePayload = {
      schemaVersion: 1,
      magic: CANARY_MAGIC,
      integritySha256,
      fileSha256,
      updatedAt: nowIso,
    };
    writeJsonAtomically(this.canarySigPath, sigPayload, 'ransomware-canary-sig');

    this.expectedIntegritySha256 = integritySha256;
    this.expectedFileSha256 = fileSha256;
    this.canaryTripNotified = false;
    this.ransomwareCanary.status = 'intact';
    this.ransomwareCanary.expectedSha256Prefix = integritySha256.slice(0, 16);
    this.ransomwareCanary.suspiciousFiles = [];
    this.ransomwareCanary.autoLockTriggered = false;
    this.ransomwareCanary.lastVerifiedAt = nowIso;
    this.ransomwareCanary.detail = `Ransomware canary initialized (SHA-256 ${this.ransomwareCanary.expectedSha256Prefix}...).`;

    return {
      ...this.ransomwareCanary,
      suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
    };
  }

  private inspectExistingCanaryFile(): {
    ok: boolean;
    payload?: CanaryFilePayload;
    fileSha256?: string;
    reason?: string;
  } {
    try {
      const stat = fs.statSync(this.canaryFilePath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CANARY_FILE_BYTES) {
        return { ok: false, reason: 'Canary file size is invalid or truncated.' };
      }
      const rawBuf = fs.readFileSync(this.canaryFilePath);
      const fileSha256 = sha256BufferHex(rawBuf);
      const rawText = rawBuf.toString('utf8');
      const payload = parseCanaryPayload(rawText);
      if (!payload) {
        return {
          ok: false,
          reason: 'Canary file failed JSON parse or magic marker verification (possible encryption/tampering).',
        };
      }

      const recomputed = computeCanaryIntegrityHash({
        magic: payload.magic,
        schemaVersion: payload.schemaVersion,
        nonceHex: payload.nonceHex,
        createdAt: payload.createdAt,
      });
      if (recomputed !== payload.integritySha256) {
        return {
          ok: false,
          reason: 'Canary file SHA-256 payload integrity mismatch (content was modified).',
        };
      }

      if (
        this.expectedIntegritySha256 !== null &&
        payload.integritySha256 !== this.expectedIntegritySha256
      ) {
        return {
          ok: false,
          reason: 'Canary integrity hash differs from expected in-memory sentinel hash.',
        };
      }

      if (this.expectedFileSha256 !== null && fileSha256 !== this.expectedFileSha256) {
        return {
          ok: false,
          reason: 'Canary raw file SHA-256 digest differs from expected sentinel digest.',
        };
      }

      if (fs.existsSync(this.canarySigPath)) {
        const sigRaw = fs.readFileSync(this.canarySigPath, 'utf8');
        const sig = parseCanarySigPayload(sigRaw);
        if (!sig) {
          return {
            ok: false,
            reason: 'Canary companion signature file is corrupt or tampered.',
          };
        }
        if (sig.integritySha256 !== payload.integritySha256 || sig.fileSha256 !== fileSha256) {
          return {
            ok: false,
            reason: 'Canary file does not match companion signature digest (tampering detected).',
          };
        }
      }

      return { ok: true, payload, fileSha256 };
    } catch (err) {
      return {
        ok: false,
        reason: `Unable to read or verify canary file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Verifies ransomware canary existence, JSON/magic/SHA-256 integrity, and scans top-level
   * `<userDataDir>` for suspicious ransomware file extensions.
   */
  public async verifyCanary(): Promise<VerifyCanaryResult> {
    const nowIso = new Date().toISOString();

    if (!this.config.canaryEnabled) {
      this.ransomwareCanary.enabled = false;
      this.ransomwareCanary.status = 'disabled';
      this.ransomwareCanary.lastVerifiedAt = nowIso;
      this.ransomwareCanary.detail = 'Ransomware canary guard is disabled.';
      return {
        tripped: false,
        autoLockTriggered: false,
        status: {
          ...this.ransomwareCanary,
          suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
        },
      };
    }

    if (!this.isUserDataIsolated) {
      this.ransomwareCanary.enabled = true;
      this.ransomwareCanary.status = 'uninitialized';
      this.ransomwareCanary.lastVerifiedAt = nowIso;
      this.ransomwareCanary.detail =
        'Ransomware canary verification skipped because userDataDir is not isolated outside appDir.';
      return {
        tripped: false,
        autoLockTriggered: false,
        status: {
          ...this.ransomwareCanary,
          suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
        },
      };
    }

    this.ransomwareCanary.enabled = true;
    this.ransomwareCanary.canaryFilePath = this.canaryFilePath;
    this.ransomwareCanary.lastVerifiedAt = nowIso;

    const suspiciousFiles = findSuspiciousRansomwareFiles(this.userDataDir);
    this.ransomwareCanary.suspiciousFiles = suspiciousFiles;

    let tripStatus: 'missing' | 'tampered' | 'suspicious_extension' | null = null;
    let detail = '';

    // (a) Check canary file existence
    if (!fs.existsSync(this.canaryFilePath)) {
      tripStatus = 'missing';
      detail =
        suspiciousFiles.length > 0
          ? `Ransomware canary file is missing and ${suspiciousFiles.length} suspicious file(s) detected in user-data (${suspiciousFiles.slice(0, 3).join(', ')}).`
          : 'Ransomware canary file (.ml-poolops-canary.json) is missing from user-data directory.';
    } else {
      // (b) Check JSON parse, magic marker, SHA-256 payload & raw file digest
      const inspection = this.inspectExistingCanaryFile();
      if (!inspection.ok || !inspection.payload || !inspection.fileSha256) {
        tripStatus = 'tampered';
        detail =
          inspection.reason ||
          'Ransomware canary file failed integrity verification (possible modification or encryption).';
      } else {
        if (this.expectedIntegritySha256 === null) {
          this.expectedIntegritySha256 = inspection.payload.integritySha256;
          this.expectedFileSha256 = inspection.fileSha256;
          this.ransomwareCanary.expectedSha256Prefix =
            inspection.payload.integritySha256.slice(0, 16);
        }
        // (c) Check suspicious ransomware extensions in top-level userDataDir
        if (suspiciousFiles.length > 0) {
          tripStatus = 'suspicious_extension';
          detail = `Suspicious ransomware file extension(s) detected in user-data: ${suspiciousFiles.slice(0, 5).join(', ')}.`;
        }
      }
    }

    if (tripStatus !== null) {
      this.ransomwareCanary.status = tripStatus;
      this.ransomwareCanary.detail = detail;
      if (!this.canaryTripNotified) {
        this.canaryTripNotified = true;
        this.ransomwareCanary.lastTripAt = nowIso;
        this.log?.('security', `Ransomware Canary Tripped (${tripStatus})`, detail, 'critical');

        if (this.config.autoLockOnCanaryTrip === true) {
          this.ransomwareCanary.autoLockTriggered = true;
          if (this.onAutoLockRequested) {
            try {
              await this.onAutoLockRequested('ransomware_canary_tripped', detail);
            } catch (err) {
              this.log?.(
                'security',
                'Auto-Lock Callback Error (Ransomware Canary)',
                err instanceof Error ? err.message : String(err),
                'warning'
              );
            }
          }
        }

        if (this.onCanaryTripped) {
          const snapshot = this.buildStateSnapshot();
          try {
            await this.onCanaryTripped(snapshot.ransomwareCanary, snapshot);
          } catch (err) {
            this.log?.(
              'security',
              'Ransomware Canary Alert Callback Error',
              err instanceof Error ? err.message : String(err),
              'warning'
            );
          }
        }
      }

      return {
        tripped: true,
        autoLockTriggered: this.ransomwareCanary.autoLockTriggered,
        status: {
          ...this.ransomwareCanary,
          suspiciousFiles: [...this.ransomwareCanary.suspiciousFiles],
        },
      };
    }

    // Intact and clean
    this.canaryTripNotified = false;
    this.ransomwareCanary.status = 'intact';
    this.ransomwareCanary.autoLockTriggered = false;
    this.ransomwareCanary.detail = `Ransomware canary verified intact (SHA-256 ${this.ransomwareCanary.expectedSha256Prefix ?? ''}...); no suspicious extensions detected.`;

    return {
      tripped: false,
      autoLockTriggered: false,
      status: {
        ...this.ransomwareCanary,
        suspiciousFiles: [],
      },
    };
  }

  /**
   * Clears spend alerts and/or reinitializes the ransomware canary sentinel.
   * Empty or omitted options default both `clearSpendAlert` and `reinitializeCanary` to `true`.
   */
  public acknowledge(options?: WalletSpendCanaryAcknowledgeOptions): WalletSpendCanaryState {
    const clearSpendAlert = options?.clearSpendAlert !== false;
    const reinitializeCanary = options?.reinitializeCanary !== false;

    if (clearSpendAlert) {
      this.acknowledgeSpendAlert(true);
    }

    if (reinitializeCanary) {
      this.canaryTripNotified = false;
      this.ransomwareCanary.autoLockTriggered = false;
      if (this.config.canaryEnabled) {
        this.initializeCanary(true);
      } else {
        this.ransomwareCanary.status = 'disabled';
        this.ransomwareCanary.suspiciousFiles = [];
        this.ransomwareCanary.detail = 'Ransomware canary guard is disabled.';
      }
    }

    return this.buildStateSnapshot();
  }

  public getState(nowMs?: number): WalletSpendCanaryState {
    if (typeof nowMs === 'number' && Number.isFinite(nowMs)) {
      this.pruneExpiredOutboundSpends(nowMs);
    }
    return this.buildStateSnapshot();
  }

  private resetSpendGuardOnDisable(): void {
    this.spendAlertNotified = false;
    this.spendGuard.status = 'disabled';
    this.spendGuard.consecutiveUnexpectedPolls = 0;
    this.spendGuard.lastUnexpectedDropMlt = null;
    this.spendGuard.autoLockTriggered = false;
    this.spendGuard.baselineSpendableMlt = null;
    this.baselineLockedStakedMlt = null;
    this.baselineActivePoolCount = null;
    this.spendGuard.summary = 'Unauthorized wallet spend guard is disabled.';
  }

  private resetCanaryOnDisable(): void {
    this.canaryTripNotified = false;
    this.ransomwareCanary.status = 'disabled';
    this.ransomwareCanary.autoLockTriggered = false;
    this.ransomwareCanary.suspiciousFiles = [];
    this.ransomwareCanary.detail = 'Ransomware canary guard is disabled.';
  }

  public updateConfig(partial: Partial<WalletSpendCanaryConfig>): WalletSpendCanaryState {
    const prevSpendEnabled = this.config.spendGuardEnabled;
    const prevCanaryEnabled = this.config.canaryEnabled;
    this.config = normalizeConfig(this.config, partial);

    this.spendGuard.enabled = this.config.spendGuardEnabled;
    if (!this.config.spendGuardEnabled) {
      this.resetSpendGuardOnDisable();
    } else if (!prevSpendEnabled) {
      this.spendGuard.status =
        this.spendGuard.baselineSpendableMlt !== null ? 'monitoring' : 'uninitialized';
      this.spendGuard.summary =
        this.spendGuard.baselineSpendableMlt !== null
          ? `Monitoring mainnet spendable balance (baseline ${this.spendGuard.baselineSpendableMlt.toFixed(2)} ML).`
          : 'Waiting for first mainnet spendable balance sample to establish baseline.';
    }

    this.ransomwareCanary.enabled = this.config.canaryEnabled;
    if (!this.config.canaryEnabled) {
      this.resetCanaryOnDisable();
    } else if (!prevCanaryEnabled) {
      this.initializeCanary(false);
    }

    return this.buildStateSnapshot();
  }

  public exportPersistedConfig(): WalletSpendCanaryConfig {
    return { ...this.config };
  }

  public hydratePersistedConfig(partial?: Partial<WalletSpendCanaryConfig> | null): void {
    if (!partial || typeof partial !== 'object') return;
    this.config = normalizeConfig(this.config, partial);
    this.spendGuard.enabled = this.config.spendGuardEnabled;
    if (!this.config.spendGuardEnabled) {
      this.resetSpendGuardOnDisable();
    } else if (this.spendGuard.status === 'disabled') {
      this.spendGuard.status =
        this.spendGuard.baselineSpendableMlt !== null ? 'monitoring' : 'uninitialized';
    }

    this.ransomwareCanary.enabled = this.config.canaryEnabled;
    if (!this.config.canaryEnabled) {
      this.resetCanaryOnDisable();
    } else if (this.ransomwareCanary.status === 'disabled') {
      this.ransomwareCanary.status =
        this.expectedIntegritySha256 !== null ? 'intact' : 'uninitialized';
    }
  }
}
