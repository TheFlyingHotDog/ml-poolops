import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { validateMintlayerAddress } from '../shared/bech32.ts';
import type {
  AuditLogEntry,
  OrchestratorState,
  PendingColdDecommissionRequest,
  StakingPool,
  TaxEventType,
} from '../shared/types.ts';
import {
  buildColdDecommissionDeepLink,
  renderQrDataUrlSafe,
} from './companionInterop.ts';
import {
  buildMintlayerRpcPayload,
  type MintlayerRpcMethod,
} from './mintlayerRpc.ts';
import { isAmbiguousMintlayerRpcResult } from './hotWalletRpcService.ts';
import {
  atomsToMlNumberFloor,
  decodeBech32mPayloadHex,
  encodeScaleCompactSmall,
  extractScaleV1TransactionBodyFromPtx,
  mlToAtomsFloor,
  UNBONDING_BLOCKS,
} from './orchestratorMath.ts';
import { writeJsonAtomically } from './userDataStore.ts';

const PENDING_COLD_DECOMM_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours for unbroadcast pending requests/nonces
const DEFERRED_SWEEP_BASE_BACKOFF_MS = 60_000; // 1 min base exponential backoff on transient RPC failure
const DEFERRED_SWEEP_MAX_BACKOFF_MS = 10 * 60_000; // 10 min max backoff cap

export interface PersistedColdDecommMeta {
  poolId: string;
  poolLabel: string;
  outputAddress: string;
  unsignedHex: string;
  unsignedHexSha256: string;
  broadcastNonce: string;
  nonceConsumed?: boolean;
  broadcastTxId?: string | null;
  broadcastFeeMl?: number;
  broadcastAt?: string | null;
  deferredSelfDelegationSweep?: boolean;
  callbackUrl?: string;
  deepLinkUri: string;
  createdAt: string;
}

export interface ColdDecommissionHost {
  getState: () => OrchestratorState;
  getUserDataDir: () => string;
  isOutsideAppDir: () => boolean;
  getModeEpoch: () => number;
  getWalletLockState?: () => 'unlocked' | 'locked' | 'unknown';
  setWalletLockState?: (next: 'unlocked' | 'locked' | 'unknown') => void;
  hasConfirmedMainnetTipHeight: () => boolean;
  getActiveBlockHeight: () => number;
  getEffectiveMainWalletForDisplay: () => string;
  resolveCompanionBroadcastCallbackUrl: (explicitCallbackUrl?: string) => string | undefined;
  callLocalMintlayerRpc: (
    target: 'wallet' | 'node',
    method: MintlayerRpcMethod,
    params: Record<string, unknown> | unknown[],
    timeoutOverrideMs?: number
  ) => Promise<{
    ok: boolean;
    result?: unknown;
    error?: string;
    rpcResponded?: boolean;
    rpcErrorCode?: number;
    ambiguousTransport?: boolean;
    ambiguousTxId?: string | null;
  }>;
  extractAddressList: (raw: unknown) => string[];
  extractPoolIdSet: (raw: unknown) => Set<string>;
  fetchLiveDaemonHotAddresses: () => Promise<Set<string>>;
  fetchLiveDaemonHotAddressesWithStatus?: () => Promise<{
    ok: boolean;
    addresses: Set<string>;
    error?: string;
  }>;
  resolveActualMainnetTxFeeMl: (rpcResult: unknown, txId?: string | null) => Promise<number>;
  deleteIndexerCacheEntry: (poolAddress: string) => void;
  recalcPoolMetrics: (pool: StakingPool) => void;
  persistMainnetPoolsSafe: (expectedEpoch?: number) => void;
  saveMainnetPools: (pools: StakingPool[]) => void;
  recomputeDerivedState: () => void;
  withMainnetTxLock: <T>(fn: () => Promise<T>) => Promise<T>;
  recordTaxEvent: (
    eventType: TaxEventType | 'delegation_stake',
    poolLabel: string,
    mlAmount: number,
    feeMl: number,
    destinationAddress: string,
    notes: string,
    txHash?: string
  ) => void;
  recordDelegationUnbondingLock?: (opts: {
    kind: 'delegation_unstake' | 'delegation_harvest';
    poolId: string;
    poolLabel: string;
    delegationId: string | null;
    amountMl: number;
    destinationAddress: string;
    txHash?: string | null;
    pendingMempool?: boolean;
  }) => void;
  getAmbiguousHarvestHoldoffRemainingSec?: (poolAddress: string) => number | null;
  getAmbiguousDecommissionHoldoffRemainingSec?: (poolAddress: string) => number | null;
  recordAmbiguousDecommissionHoldoff?: (poolAddress: string) => void;
  appendLog: (
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity?: AuditLogEntry['severity'],
    rpcMethod?: string,
    poolId?: string
  ) => void;
}

export class ColdDecommissionService {
  private readonly host: ColdDecommissionHost;
  private readonly pendingColdDecommMeta = new Map<string, PersistedColdDecommMeta>();
  private readonly deferredSelfDelegationSweepPoolIds = new Set<string>();
  private readonly deferredSweepRetryStateByPool = new Map<
    string,
    { failCount: number; nextRetryAtMs: number }
  >();

  constructor(host: ColdDecommissionHost) {
    this.host = host;
  }

  public resetDeferredSweepRetryBackoff(poolId?: string): void {
    if (poolId) {
      this.deferredSweepRetryStateByPool.delete(poolId);
    } else {
      this.deferredSweepRetryStateByPool.clear();
    }
  }

  public clearDeferredSweepTracking(poolId: string): void {
    this.deferredSelfDelegationSweepPoolIds.delete(poolId);
    this.deferredSweepRetryStateByPool.delete(poolId);
  }

  public canRetryDeferredSweepNow(poolId: string, nowMs = Date.now()): boolean {
    const rec = this.deferredSweepRetryStateByPool.get(poolId);
    if (!rec) return true;
    return nowMs >= rec.nextRetryAtMs;
  }

  private recordDeferredSweepRetryFailure(poolId: string, nowMs = Date.now()): number {
    const prev = this.deferredSweepRetryStateByPool.get(poolId);
    const failCount = (prev?.failCount ?? 0) + 1;
    const delayMs = Math.min(
      DEFERRED_SWEEP_MAX_BACKOFF_MS,
      DEFERRED_SWEEP_BASE_BACKOFF_MS * Math.pow(2, Math.min(4, failCount - 1))
    );
    this.deferredSweepRetryStateByPool.set(poolId, {
      failCount,
      nextRetryAtMs: nowMs + delayMs,
    });
    return delayMs;
  }

  private getPendingColdDecommFilePath(): string {
    return path.join(this.host.getUserDataDir(), 'pending-cold-decommission.json');
  }

  public persistPendingColdDecommStore(): void {
    if (!this.host.isOutsideAppDir()) return;
    const filePath = this.getPendingColdDecommFilePath();
    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      items: Array.from(this.pendingColdDecommMeta.values()),
    };
    writeJsonAtomically(filePath, payload, 'pending-cold-decommission');
  }

  public syncLegacyPendingColdDecommissionPointer(): void {
    const state = this.host.getState();
    const entries = Object.values(state.pendingColdDecommissionRequests);
    if (entries.length === 0) {
      state.pendingColdDecommissionRequest = null;
      return;
    }
    entries.sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
    state.pendingColdDecommissionRequest = entries[0];
  }

  public clearPendingRequest(
    poolId: string,
    opts: { preserveDeferredSweep?: boolean } = {}
  ): void {
    const state = this.host.getState();
    const preserveDeferred = opts.preserveDeferredSweep === true;
    const hadAny =
      Boolean(state.pendingColdDecommissionRequests[poolId]) ||
      this.pendingColdDecommMeta.has(poolId) ||
      (!preserveDeferred && this.deferredSelfDelegationSweepPoolIds.has(poolId));
    if (hadAny) {
      delete state.pendingColdDecommissionRequests[poolId];
      this.pendingColdDecommMeta.delete(poolId);
      if (!preserveDeferred) {
        this.deferredSelfDelegationSweepPoolIds.delete(poolId);
        this.deferredSweepRetryStateByPool.delete(poolId);
      }
      this.syncLegacyPendingColdDecommissionPointer();
      this.persistPendingColdDecommStore();
    }
  }

  public getBroadcastDecommMeta(poolId: string): {
    txId: string | null;
    feeMl: number;
    outputAddress: string;
    broadcastAt: string | null;
  } | null {
    const meta = this.pendingColdDecommMeta.get(poolId);
    if (!meta || (!meta.broadcastTxId && !meta.broadcastAt)) return null;
    return {
      txId: meta.broadcastTxId ?? null,
      feeMl: typeof meta.broadcastFeeMl === 'number' && Number.isFinite(meta.broadcastFeeMl) ? meta.broadcastFeeMl : 0,
      outputAddress: meta.outputAddress,
      broadcastAt: meta.broadcastAt ?? null,
    };
  }

  public clearBroadcastAttemptOnEviction(poolId: string): void {
    const meta = this.pendingColdDecommMeta.get(poolId);
    if (!meta) return;
    meta.broadcastTxId = null;
    meta.broadcastFeeMl = 0;
    meta.broadcastAt = null;
    meta.nonceConsumed = false;
    meta.broadcastNonce = crypto.randomBytes(32).toString('hex');
    meta.createdAt = new Date().toISOString();
    meta.deepLinkUri = buildColdDecommissionDeepLink({
      scheme: 'mintlayeraio',
      poolId: meta.poolId,
      outputAddress: meta.outputAddress,
      unsignedHex: meta.unsignedHex,
      callbackUrl: meta.callbackUrl,
      broadcastNonce: meta.broadcastNonce,
    });
    const state = this.host.getState();
    state.pendingColdDecommissionRequests[poolId] = {
      poolId: meta.poolId,
      poolLabel: meta.poolLabel,
      outputAddress: meta.outputAddress,
      unsignedHex: meta.unsignedHex,
      deepLinkUri: meta.deepLinkUri,
      deepLinkQrDataUrl: null,
      createdAt: meta.createdAt,
    };
    this.syncLegacyPendingColdDecommissionPointer();
    this.persistPendingColdDecommStore();
    // Lazily re-render QR data URL so the refreshed pending request immediately shows a scannable QR
    const refreshedUri = meta.deepLinkUri;
    void renderQrDataUrlSafe(refreshedUri).then((qr) => {
      const cur = this.host.getState().pendingColdDecommissionRequests[poolId];
      if (cur && cur.deepLinkUri === refreshedUri && !cur.deepLinkQrDataUrl && qr) {
        cur.deepLinkQrDataUrl = qr;
        this.syncLegacyPendingColdDecommissionPointer();
      }
    });
  }

  public hasDeferredSweep(poolId: string): boolean {
    return (
      this.deferredSelfDelegationSweepPoolIds.has(poolId) ||
      this.pendingColdDecommMeta.get(poolId)?.deferredSelfDelegationSweep === true
    );
  }

  public hydratePendingColdDecommStore(): void {
    const state = this.host.getState();
    this.pendingColdDecommMeta.clear();
    this.deferredSelfDelegationSweepPoolIds.clear();
    state.pendingColdDecommissionRequests = {};
    state.pendingColdDecommissionRequest = null;
    if (!this.host.isOutsideAppDir()) return;
    try {
      const filePath = this.getPendingColdDecommFilePath();
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { items?: unknown };
      if (!Array.isArray(parsed?.items)) return;
      const nowMs = Date.now();
      let prunedExpired = false;
      for (const item of parsed.items) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<PersistedColdDecommMeta>;
        const poolId = String(rec.poolId || '').trim();
        const outputAddress = String(rec.outputAddress || '').trim();
        const unsignedHex = String(rec.unsignedHex || '').trim();
        const broadcastNonce = String(rec.broadcastNonce || '').trim();
        const createdAt = String(rec.createdAt || '').trim() || new Date().toISOString();
        const broadcastTxId =
          typeof rec.broadcastTxId === 'string' && /^[0-9a-fA-F]{64}$/.test(rec.broadcastTxId.trim())
            ? rec.broadcastTxId.trim()
            : null;
        if (
          !validateMintlayerAddress(poolId, ['mpool']).valid ||
          !validateMintlayerAddress(outputAddress, ['mtc']).valid ||
          !/^[0-9a-fA-F]{20,}$/.test(unsignedHex) ||
          !/^[0-9a-f]{64}$/.test(broadcastNonce)
        ) {
          continue;
        }
        const createdMs = Date.parse(createdAt);
        if (!broadcastTxId && Number.isFinite(createdMs) && nowMs - createdMs > PENDING_COLD_DECOMM_TTL_MS) {
          prunedExpired = true;
          continue;
        }
        const unsignedHexSha256 = crypto
          .createHash('sha256')
          .update(unsignedHex.toLowerCase(), 'utf8')
          .digest('hex');
        if (rec.unsignedHexSha256 && rec.unsignedHexSha256 !== unsignedHexSha256) {
          continue;
        }
        const callbackUrl =
          typeof rec.callbackUrl === 'string' && rec.callbackUrl.trim()
            ? rec.callbackUrl.trim()
            : undefined;
        const deepLinkUri =
          typeof rec.deepLinkUri === 'string' && rec.deepLinkUri.trim()
            ? rec.deepLinkUri.trim()
            : buildColdDecommissionDeepLink({
                scheme: 'mintlayeraio',
                poolId,
                outputAddress,
                unsignedHex,
                callbackUrl,
                broadcastNonce,
              });
        const poolLabel = String(rec.poolLabel || '').trim() || poolId;
        const deferredSweep = rec.deferredSelfDelegationSweep === true;
        const meta: PersistedColdDecommMeta = {
          poolId,
          poolLabel,
          outputAddress,
          unsignedHex,
          unsignedHexSha256,
          broadcastNonce,
          nonceConsumed: rec.nonceConsumed === true || Boolean(broadcastTxId),
          broadcastTxId,
          broadcastFeeMl:
            typeof rec.broadcastFeeMl === 'number' && Number.isFinite(rec.broadcastFeeMl)
              ? rec.broadcastFeeMl
              : 0,
          broadcastAt: typeof rec.broadcastAt === 'string' ? rec.broadcastAt : null,
          deferredSelfDelegationSweep: deferredSweep,
          callbackUrl,
          deepLinkUri,
          createdAt,
        };
        this.pendingColdDecommMeta.set(poolId, meta);
        if (deferredSweep) {
          this.deferredSelfDelegationSweepPoolIds.add(poolId);
        }
        if (!meta.nonceConsumed) {
          state.pendingColdDecommissionRequests[poolId] = {
            poolId,
            poolLabel,
            outputAddress,
            unsignedHex,
            deepLinkUri,
            deepLinkQrDataUrl: null,
            createdAt,
          };
        }
      }
      if (prunedExpired) {
        this.persistPendingColdDecommStore();
      }
      this.syncLegacyPendingColdDecommissionPointer();
      // Lazily populate QR data URLs in background for restored requests
      for (const meta of this.pendingColdDecommMeta.values()) {
        if (meta.nonceConsumed) continue;
        void renderQrDataUrlSafe(meta.deepLinkUri).then((qr) => {
          const cur = this.host.getState().pendingColdDecommissionRequests[meta.poolId];
          if (cur && !cur.deepLinkQrDataUrl) {
            cur.deepLinkQrDataUrl = qr;
            this.syncLegacyPendingColdDecommissionPointer();
          }
        });
      }
    } catch {
      // Preserve clean fallback on corrupt file
    }
  }

  public async setPendingColdDecommissionCallback(
    poolId: string,
    callbackUrl: string
  ): Promise<{
    ok: boolean;
    deepLinkUri?: string;
    deepLinkQrDataUrl?: string | null;
    error?: string;
  }> {
    return this.host.withMainnetTxLock(async () => {
      const cleanPoolId = (poolId || '').trim();
      const poolCheck = validateMintlayerAddress(cleanPoolId, ['mpool']);
      if (!poolCheck.valid) {
        return {
          ok: false,
          error: `Invalid Pool ID (mpool1...): ${poolCheck.error}`,
        };
      }
      const meta = this.pendingColdDecommMeta.get(cleanPoolId);
      const pendingReq = this.host.getState().pendingColdDecommissionRequests[cleanPoolId];
      if (!meta || !pendingReq || meta.nonceConsumed) {
        return {
          ok: false,
          error: `No active pending cold-decommission request exists for pool ${cleanPoolId}.`,
        };
      }
      const resolvedCb = this.host.resolveCompanionBroadcastCallbackUrl(callbackUrl);
      meta.callbackUrl = resolvedCb;
      const deepLinkUri = buildColdDecommissionDeepLink({
        scheme: 'mintlayeraio',
        poolId: meta.poolId,
        outputAddress: meta.outputAddress,
        unsignedHex: meta.unsignedHex,
        callbackUrl: resolvedCb,
        broadcastNonce: meta.broadcastNonce,
      });
      const deepLinkQrDataUrl = await renderQrDataUrlSafe(deepLinkUri);
      meta.deepLinkUri = deepLinkUri;
      pendingReq.deepLinkUri = deepLinkUri;
      pendingReq.deepLinkQrDataUrl = deepLinkQrDataUrl;
      this.syncLegacyPendingColdDecommissionPointer();
      this.persistPendingColdDecommStore();
      return { ok: true, deepLinkUri, deepLinkQrDataUrl };
    });
  }

  private async verifySignedDecommissionTxMatchesPending(
    cleanHex: string,
    pending: PendingColdDecommissionRequest
  ): Promise<{ ok: boolean; error?: string }> {
    const signedLower = cleanHex.toLowerCase();
    const unsignedLower = (pending.unsignedHex || '').trim().toLowerCase();
    if (!unsignedLower) {
      return {
        ok: false,
        error: `Pending cold-decommission request for ${pending.poolId} is missing its unsigned PTX reference.`,
      };
    }
    if (signedLower === unsignedLower) {
      return {
        ok: false,
        error:
          'Refused to broadcast raw unsigned PTX — transaction must be signed by your Cold Decommission Vault first.',
      };
    }

    // Defense-in-depth daemon-assisted inspection: can REJECT anomalies (wrong pool, Burn/extra
    // non-address outputs, wrong destination), but NEVER short-circuits byte-for-byte PTX verification (H13).
    const inspectRpc = await this.host.callLocalMintlayerRpc('wallet', 'transaction_inspect', {
      transaction: cleanHex,
    });
    if (inspectRpc.ok && inspectRpc.result && typeof inspectRpc.result === 'object') {
      const rec = inspectRpc.result as Record<string, unknown>;
      const inspectedPoolId = String(rec.pool_id ?? rec.poolId ?? '').trim();
      if (inspectedPoolId && inspectedPoolId !== pending.poolId) {
        return {
          ok: false,
          error: `Signed transaction references pool ${inspectedPoolId}, which does not match pending pool ${pending.poolId}.`,
        };
      }
      const inspectedOutputs: string[] = [];
      const singleDest = String(
        rec.output_address ?? rec.outputAddress ?? rec.destination ?? ''
      ).trim();
      const extractInspectedDestAddr = (rawVal: unknown, depth = 0): string => {
        if (depth > 3 || rawVal === null || rawVal === undefined) return '';
        if (typeof rawVal === 'string') {
          const s = rawVal.trim();
          // Recognize Mintlayer Bech32m addresses without mistaking numeric strings or enum names like "ForBlockCount"
          if (/^(?:mtc|tmt|rmt|smt|mptc|mpkc|mstc|mshc|mmtc)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{12,}$/i.test(s)) {
            return s;
          }
          return '';
        }
        if (Array.isArray(rawVal)) {
          for (const elem of rawVal) {
            const found = extractInspectedDestAddr(elem, depth + 1);
            if (found) return found;
          }
          return '';
        }
        if (typeof rawVal === 'object') {
          const obj = rawVal as Record<string, unknown>;
          for (const key of [
            'destination',
            'address',
            'output_address',
            'PublicKeyHash',
            'public_key_hash',
            'PublicKey',
            'public_key',
            'ScriptHash',
            'script_hash',
            'ClassicMultisig',
            'classic_multisig',
          ]) {
            if (obj[key] !== undefined) {
              const found = extractInspectedDestAddr(obj[key], depth + 1);
              if (found) return found;
              if (typeof obj[key] === 'string' && obj[key].trim()) {
                return obj[key].trim();
              }
            }
          }
        }
        return '';
      };

      if (singleDest) inspectedOutputs.push(singleDest);
      if (Array.isArray(rec.outputs)) {
        for (const out of rec.outputs) {
          if (typeof out === 'string' && out.trim()) {
            inspectedOutputs.push(out.trim());
          } else if (out && typeof out === 'object') {
            const oRec = out as Record<string, unknown>;
            const recKeysLower = Object.keys(oRec).map((k) => k.toLowerCase());
            const outType = String(oRec.type ?? oRec.kind ?? '').toLowerCase();
            if (outType.includes('burn') || recKeysLower.some((k) => k.includes('burn'))) {
              return {
                ok: false,
                error:
                  'Signed transaction contains a Burn output, which is forbidden in Cold Decommission transactions.',
              };
            }
            let addr = extractInspectedDestAddr(oRec, 0);
            if (!addr) {
              // Support Rust externally-tagged serde enum JSON (e.g. { LockThenTransfer: [value, "mtc1...", timelock] })
              const variantVal =
                oRec.LockThenTransfer ??
                oRec.lock_then_transfer ??
                oRec.Transfer ??
                oRec.transfer;
              if (variantVal !== undefined) {
                addr = extractInspectedDestAddr(variantVal, 0);
              }
            }
            if (!addr) {
              return {
                ok: false,
                error:
                  'Signed transaction contains a non-address output that cannot be verified against the anchored Cold Decommission address.',
              };
            }
            inspectedOutputs.push(addr);
          } else {
            return {
              ok: false,
              error: 'Signed transaction contains an unrecognized output entry.',
            };
          }
        }
      }
      if (inspectedOutputs.length > 0) {
        const expectedLower = pending.outputAddress.trim().toLowerCase();
        const hasExpectedDest = inspectedOutputs.some((a) => a.toLowerCase() === expectedLower);
        const hasUnexpectedDest = inspectedOutputs.some((a) => a.toLowerCase() !== expectedLower);
        if (!hasExpectedDest || hasUnexpectedDest) {
          return {
            ok: false,
            error: `Signed transaction destination does not strictly match anchored Cold Decommission address ${pending.outputAddress}.`,
          };
        }
      }
    }

    // Structural cryptographic check against Mintlayer SCALE PartiallySignedTransaction::V1 & anchored Cold destination.
    // NOTE: Mintlayer SignedTransaction encodes ONLY (txBytes || witnesses), stripping PTX input_utxos & pool_info;
    // TxInput::Utxo contains (source_id, vout), NOT pool_id, so we bind byte-for-byte on txBodyHex rather than pool_id.
    const destBytesHex = decodeBech32mPayloadHex(pending.outputAddress);
    const destCoreHex =
      destBytesHex && destBytesHex.length >= 42 ? destBytesHex.slice(2) : destBytesHex;

    if (unsignedLower.startsWith('4001')) {
      const ptxBuf = Buffer.from(unsignedLower, 'hex');
      const parsedPtx =
        extractScaleV1TransactionBodyFromPtx(ptxBuf, destCoreHex) ??
        extractScaleV1TransactionBodyFromPtx(ptxBuf);
      if (!parsedPtx) {
        return {
          ok: false,
          error: `Pending unsigned PartiallySignedTransaction::V1 for ${pending.poolId} failed strict SCALE Transaction::V1 boundary verification. Broadcast aborted and pending request preserved.`,
        };
      }

      const { txBodyHex, numInputs } = parsedPtx;
      if (destCoreHex && !txBodyHex.includes(destCoreHex)) {
        return {
          ok: false,
          error: `Pending cold-decommission transaction body does not pay to anchored Cold Decommission address ${pending.outputAddress}. Broadcast aborted.`,
        };
      }

      // SignedTransaction starts verbatim with txBodyHex at byte 0 (or byte 1 if wrapped with non-PTX outer version tag)
      const matchesAt0 = signedLower.startsWith(txBodyHex);
      const matchesAt1 =
        !matchesAt0 &&
        signedLower.slice(0, 2) !== '40' &&
        signedLower.length > txBodyHex.length + 2 &&
        signedLower.slice(2).startsWith(txBodyHex);
      if (!matchesAt0 && !matchesAt1) {
        return {
          ok: false,
          error: `Signed transaction body does not match pending unsigned Cold Decommission transaction for ${pending.poolId} (inputs, outputs, return amount, destination, or timelock altered). Broadcast aborted and pending request preserved.`,
        };
      }

      const bodyEndChars = matchesAt0 ? txBodyHex.length : txBodyHex.length + 2;
      const witnessTailHex = signedLower.slice(bodyEndChars);
      const emptyUnsignedWitnessHex = `${encodeScaleCompactSmall(numInputs)}${'00'.repeat(numInputs)}`;
      if (
        witnessTailHex.length <= 4 ||
        witnessTailHex === emptyUnsignedWitnessHex ||
        witnessTailHex.startsWith(emptyUnsignedWitnessHex)
      ) {
        return {
          ok: false,
          error: `Signed transaction for ${pending.poolId} is missing a non-empty signature witness. Broadcast aborted and pending request preserved.`,
        };
      }
      return { ok: true };
    }

    // Strict fallback for non-0x4001 payloads (M15):
    // Require anchored destination PKH match AND full core unsigned body match (never only first 40 bytes!)
    // plus a non-empty trailing witness.
    const signedHasDest = Boolean(destCoreHex && signedLower.includes(destCoreHex));
    if (destCoreHex && !signedHasDest) {
      return {
        ok: false,
        error: `Signed transaction output does not match anchored Cold Decommission address ${pending.outputAddress}. Broadcast aborted and pending request preserved.`,
      };
    }

    const strippedUnsignedBody = unsignedLower.startsWith('0001')
      ? unsignedLower.slice(2)
      : unsignedLower.startsWith('01')
        ? unsignedLower
        : '';
    if (!strippedUnsignedBody || strippedUnsignedBody.length < 32) {
      return {
        ok: false,
        error: `Unsupported non-PTX Cold Decommission payload framing for ${pending.poolId}. Regenerate the unsigned PTX from wallet-rpc-daemon and retry.`,
      };
    }
    const matchesFullBodyAt0 = signedLower.startsWith(strippedUnsignedBody);
    const matchesFullBodyAt1 =
      !matchesFullBodyAt0 &&
      signedLower.slice(0, 2) !== '40' &&
      signedLower.slice(2).startsWith(strippedUnsignedBody);
    const bodyEnd = matchesFullBodyAt0
      ? strippedUnsignedBody.length
      : strippedUnsignedBody.length + 2;
    const witnessTail = signedLower.slice(bodyEnd);

    if ((!matchesFullBodyAt0 && !matchesFullBodyAt1) || witnessTail.length <= 4 || /^0+$/.test(witnessTail)) {
      return {
        ok: false,
        error: `Signed transaction payload does not match full unsigned Cold Decommission body or lacks a non-empty witness for ${pending.poolId}. Broadcast aborted and pending request preserved.`,
      };
    }
    return { ok: true };
  }

  public async executeDeferredSelfDelegationSweepForPool(
    pool: StakingPool,
    reasonPrefix = 'Post-decommission',
    opts: {
      respectBackoff?: boolean;
      liveDelegationBalanceAtoms?: bigint | null;
    } = {}
  ): Promise<boolean> {
    const state = this.host.getState();
    if (
      pool.selfDelegation.pendingUnstakeTxId ||
      pool.selfDelegation.pendingHarvestTxId ||
      (this.host.getAmbiguousHarvestHoldoffRemainingSec?.(pool.poolAddress) ?? null) !== null ||
      (this.host.getAmbiguousDecommissionHoldoffRemainingSec?.(pool.poolAddress) ?? null) !== null
    ) {
      return false;
    }
    const localStakedAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    const localRewardsAtoms = mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
    const totalBalanceAtoms =
      typeof opts.liveDelegationBalanceAtoms === 'bigint' && opts.liveDelegationBalanceAtoms >= 0n
        ? opts.liveDelegationBalanceAtoms
        : localStakedAtoms + localRewardsAtoms;
    const hasSelfDelegation = Boolean(pool.selfDelegation.delegationId) && totalBalanceAtoms > 0n;
    if (!hasSelfDelegation || !pool.selfDelegation.delegationId) {
      this.clearDeferredSweepTracking(pool.poolAddress);
      return false;
    }

    const nowMs = Date.now();
    if (opts.respectBackoff && !this.canRetryDeferredSweepNow(pool.poolAddress, nowMs)) {
      return false;
    }

    const lw = state.liveDaemonWallet;
    const walletLockState = this.host.getWalletLockState ? this.host.getWalletLockState() : 'unlocked';
    if (walletLockState === 'locked' || lw.walletLocked) {
      this.deferredSelfDelegationSweepPoolIds.add(pool.poolAddress);
      if (!opts.respectBackoff) {
        this.host.appendLog(
          'rpc',
          `Post-decommission self-delegation sweep paused for ${pool.label} — hot wallet is locked`,
          `Remaining self-delegation (${atomsToMlNumberFloor(totalBalanceAtoms, 6).toLocaleString()} ML) will auto-retry once you unlock wallet-rpc-daemon, or you can click "Sweep Self-Delegation" on the pool card.`,
          'warning',
          'staking_sweep_delegation',
          pool.id
        );
      }
      return false;
    }

    const delgCheck = validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']);
    if (!delgCheck.valid) {
      this.host.appendLog(
        'rpc',
        `Deferred self-delegation sweep skipped for ${pool.label} — invalid delegation ID`,
        delgCheck.error || 'Delegation ID failed strict mdelg1... Bech32m validation.',
        'warning',
        'staking_sweep_delegation',
        pool.id
      );
      return false;
    }

    const mainDest = state.vault.mainWalletDepositAddress.trim();
    const mainCheck = validateMintlayerAddress(mainDest, ['mtc']);
    if (!mainCheck.valid) {
      this.deferredSelfDelegationSweepPoolIds.add(pool.poolAddress);
      if (!opts.respectBackoff) {
        this.host.appendLog(
          'rpc',
          `Deferred self-delegation sweep skipped for ${pool.label} — invalid Main Wallet address`,
          mainCheck.error || 'Main Wallet destination is invalid.',
          'warning',
          'staking_sweep_delegation',
          pool.id
        );
      }
      this.recordDeferredSweepRetryFailure(pool.poolAddress, nowMs);
      return false;
    }

    const epoch = this.host.getModeEpoch();
    const preStakedAtoms =
      localStakedAtoms > 0n && localStakedAtoms <= totalBalanceAtoms
        ? localStakedAtoms
        : localStakedAtoms === 0n && localRewardsAtoms > 0n
          ? 0n
          : totalBalanceAtoms;
    const pendingRewardsAtoms =
      totalBalanceAtoms > preStakedAtoms ? totalBalanceAtoms - preStakedAtoms : 0n;
    const preStakedMl = atomsToMlNumberFloor(preStakedAtoms, 6);
    const pendingRewards = atomsToMlNumberFloor(pendingRewardsAtoms, 6);
    const sweptSelf = atomsToMlNumberFloor(totalBalanceAtoms, 6);
    const sweptDelegationId = pool.selfDelegation.delegationId;

    const sweepRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_sweep_delegation', {
      account: 0,
      destination_address: mainDest,
      delegation_id: sweptDelegationId,
      options: {},
    });
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
      return false;
    }
    if (!sweepRpc.ok) {
      const errText = sweepRpc.error || 'Local daemon error.';
      this.deferredSelfDelegationSweepPoolIds.add(pool.poolAddress);
      if (/locked|decrypt|passphrase/i.test(errText)) {
        this.host.setWalletLockState?.('locked');
        lw.encryptionEnabled = true;
        this.host.appendLog(
          'rpc',
          `Post-decommission self-delegation sweep deferred for ${pool.label} — hot wallet locked`,
          `${errText} Unlock wallet-rpc-daemon for automatic retry, or sweep manually from Overview.`,
          'warning',
          'staking_sweep_delegation',
          pool.id
        );
        return false;
      }
      if (isAmbiguousMintlayerRpcResult(sweepRpc)) {
        const timeoutNowIso = new Date().toISOString();
        pool.selfDelegation.pendingUnstakeTxId = `ambiguous-unstake-${Date.now()}`;
        pool.selfDelegation.pendingUnstakeKind = 'post_decommission_sweep';
        pool.selfDelegation.pendingUnstakeAmountMl = sweptSelf;
        pool.selfDelegation.pendingUnstakePreBalanceMl = sweptSelf;
        pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
        pool.selfDelegation.pendingUnstakePreRewardsMl = pendingRewards;
        pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = 0;
        pool.selfDelegation.pendingUnstakeCountedAsSwept = false;
        pool.selfDelegation.pendingUnstakeDestination = mainDest;
        pool.selfDelegation.pendingUnstakeStartedAt = timeoutNowIso;
        pool.selfDelegation.pendingUnstakeDelegationId = sweptDelegationId;
        pool.selfDelegation.pendingUnstakeAmbiguousTimeout = true;
        pool.selfDelegation.pendingUnstakeIsAutoTrim = false;
        this.host.persistMainnetPoolsSafe(epoch);
        const sweepTxNote = sweepRpc.ambiguousTxId
          ? ` Check tx ${sweepRpc.ambiguousTxId} before retrying.`
          : '';
        this.host.appendLog(
          'rpc',
          `Post-decommission staking_sweep_delegation timed out for ${pool.label} — paused auto-retry`,
          `${errText}${sweepTxNote} Holding retry until delegation_list_ids reconciles to prevent duplicate sweeps.`,
          'warning',
          'staking_sweep_delegation',
          pool.id
        );
        return false;
      }
      const nextBackoffSec = Math.round(
        this.recordDeferredSweepRetryFailure(pool.poolAddress, Date.now()) / 1000
      );
      this.host.appendLog(
        'rpc',
        `Deferred Live Mainnet staking_sweep_delegation failed for ${pool.label}`,
        `${errText} Will auto-retry in ~${nextBackoffSec}s (or click "Sweep Self-Delegation" on the pool card).`,
        'warning',
        'staking_sweep_delegation',
        pool.id
      );
      return false;
    }

    const now = new Date().toISOString();
    const sweepTxId = String(
      (sweepRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
    ).trim();
    const pendingUnstakeLockId = sweepTxId || `pending-unstake-${Date.now()}`;
    const actualSweepFeeMl = await this.host.resolveActualMainnetTxFeeMl(sweepRpc.result, sweepTxId);
    if (state.mode !== 'mainnet' || this.host.getModeEpoch() !== epoch) {
      return false;
    }

    pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
      mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + pendingRewardsAtoms,
      6
    );
    if (sweptSelf > 0) {
      this.host.recordDelegationUnbondingLock?.({
        kind: 'delegation_unstake',
        poolId: pool.poolAddress || pool.id,
        poolLabel: pool.label,
        delegationId: sweptDelegationId,
        amountMl: sweptSelf,
        destinationAddress: mainDest,
        txHash: sweepTxId || pendingUnstakeLockId,
        pendingMempool: true,
      });
    }
    if (pendingRewards > 0) {
      state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
        mlToAtomsFloor(state.rewardStrategy.totalSweptToMainWalletMl) + pendingRewardsAtoms,
        6
      );
      this.host.recordTaxEvent(
        'reward_harvest',
        pool.label,
        pendingRewards,
        actualSweepFeeMl,
        mainDest,
        `${reasonPrefix} self-delegation reward sweep for ${pool.label}`,
        sweepTxId || ''
      );
    }
    if (preStakedMl > 0) {
      this.host.recordTaxEvent(
        'delegation_unstake',
        pool.label,
        preStakedMl,
        pendingRewards > 0 ? 0 : actualSweepFeeMl,
        mainDest,
        `${reasonPrefix} self-delegation principal sweep for ${pool.label} (${sweptDelegationId})`,
        sweepTxId || ''
      );
    }
    pool.selfDelegation.pendingRewardsMl = 0;
    pool.selfDelegation.stakedMl = 0;
    pool.selfDelegation.enabled = false;
    pool.selfDelegation.lastHarvestAt = now;
    pool.selfDelegation.pendingHarvestTxId = null;
    pool.selfDelegation.preHarvestBalanceMl = null;
    pool.selfDelegation.pendingHarvestAmountMl = null;
    pool.selfDelegation.pendingHarvestCountedAsSwept = null;
    pool.selfDelegation.pendingUnstakeTxId = pendingUnstakeLockId;
    pool.selfDelegation.pendingUnstakeKind = 'post_decommission_sweep';
    pool.selfDelegation.pendingUnstakeAmountMl = sweptSelf;
    pool.selfDelegation.pendingUnstakePreBalanceMl = sweptSelf;
    pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
    pool.selfDelegation.pendingUnstakePreRewardsMl = pendingRewards;
    pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = pendingRewards;
    pool.selfDelegation.pendingUnstakeCountedAsSwept = pendingRewards > 0;
    pool.selfDelegation.pendingUnstakeDestination = mainDest;
    pool.selfDelegation.pendingUnstakeStartedAt = now;
    pool.selfDelegation.pendingUnstakeDelegationId = sweptDelegationId;
    pool.selfDelegation.pendingUnstakeAmbiguousTimeout = false;
    pool.selfDelegation.pendingUnstakeIsAutoTrim = false;
    this.clearDeferredSweepTracking(pool.poolAddress);
    this.host.deleteIndexerCacheEntry(pool.poolAddress);
    this.host.recalcPoolMetrics(pool);
    this.host.persistMainnetPoolsSafe(epoch);
    this.host.appendLog(
      'rpc',
      `${reasonPrefix} swept self-delegation (${sweptSelf} ML) for ${pool.label}`,
      `Executed staking_sweep_delegation (${sweptDelegationId}) -> ${mainDest}${sweepTxId ? ` (tx ${sweepTxId})` : ''}.`,
      'success',
      'staking_sweep_delegation',
      pool.id
    );
    return true;
  }

  public async initiateDecommissionUnlocked(
    pool: StakingPool,
    reason: string
  ): Promise<{
    ok: boolean;
    error?: string;
    requiresColdSignature?: boolean;
    pendingColdDecommission?: PendingColdDecommissionRequest;
  }> {
    const state = this.host.getState();
    if (
      pool.selfDelegation.pendingUnstakeTxId &&
      pool.selfDelegation.pendingUnstakeKind !== 'post_decommission_sweep'
    ) {
      return {
        ok: false,
        error: `A self-delegation unstake/sweep for ${pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before decommissioning the pool.`,
      };
    }
    if (pool.selfDelegation.pendingHarvestTxId) {
      return {
        ok: false,
        error: `A reward harvest withdrawal for ${pool.label} is currently confirming in the mempool. Wait for block confirmation (~2 min) before decommissioning the pool.`,
      };
    }
    const ambiguousHarvestHoldoffSec =
      this.host.getAmbiguousHarvestHoldoffRemainingSec?.(pool.poolAddress) ?? null;
    if (ambiguousHarvestHoldoffSec !== null) {
      return {
        ok: false,
        error: `Previous delegation_withdraw outcome for ${pool.label} was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousHarvestHoldoffSec}s remaining). Sync your wallet and verify transaction status before decommissioning the pool.`,
      };
    }
    const ambiguousDecommHoldoffSec =
      this.host.getAmbiguousDecommissionHoldoffRemainingSec?.(pool.poolAddress) ?? null;
    if (ambiguousDecommHoldoffSec !== null) {
      return {
        ok: false,
        error: `Previous staking_decommission_pool outcome for ${pool.label} was unknown (Core v1.5.3 non-replay hold-off active: ${ambiguousDecommHoldoffSec}s remaining). Sync your wallet and verify pool status before retrying decommission.`,
      };
    }
    const now = new Date().toISOString();
    const hasSelfDelegation =
      pool.selfDelegation.enabled &&
      (pool.selfDelegation.stakedMl > 0 || pool.selfDelegation.pendingRewardsMl > 0);
    const mainDest = this.host.getEffectiveMainWalletForDisplay();
    let selfDelegationAlreadyRecorded = false;
    let decommTxId = '';
    let actualDecommFeeMl = 0;

    const recordCompletedSelfDelegationSweep = (txId?: string, actualFeeMl?: number) => {
      if (selfDelegationAlreadyRecorded || !hasSelfDelegation) return;
      selfDelegationAlreadyRecorded = true;
      const sweptDelegationId = pool.selfDelegation.delegationId;
      const preStakedAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
      const preStakedMl = atomsToMlNumberFloor(preStakedAtoms, 6);
      const pendingRewardsAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
      const pendingRewards = atomsToMlNumberFloor(pendingRewardsAtoms, 6);
      const sweptSelf = atomsToMlNumberFloor(preStakedAtoms + pendingRewardsAtoms, 6);
      const cleanSweepTx = (txId || '').trim();
      const pendingUnstakeLockId = cleanSweepTx || `pending-unstake-${Date.now()}`;
      pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
        mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + pendingRewardsAtoms,
        6
      );
      if (sweptSelf > 0) {
        this.host.recordDelegationUnbondingLock?.({
          kind: 'delegation_unstake',
          poolId: pool.poolAddress || pool.id,
          poolLabel: pool.label,
          delegationId: sweptDelegationId,
          amountMl: sweptSelf,
          destinationAddress: mainDest,
          txHash: cleanSweepTx || pendingUnstakeLockId,
          pendingMempool: true,
        });
      }
      if (pendingRewards > 0) {
        state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
          mlToAtomsFloor(state.rewardStrategy.totalSweptToMainWalletMl) + pendingRewardsAtoms,
          6
        );
        this.host.recordTaxEvent(
          'reward_harvest',
          pool.label,
          pendingRewards,
          actualFeeMl ?? 0,
          mainDest,
          `Pre-decommission self-delegation reward sweep for ${pool.label}`,
          cleanSweepTx
        );
      }
      if (preStakedMl > 0) {
        this.host.recordTaxEvent(
          'delegation_unstake',
          pool.label,
          preStakedMl,
          pendingRewards > 0 ? 0 : (actualFeeMl ?? 0),
          mainDest,
          `Pre-decommission self-delegation principal sweep for ${pool.label}`,
          cleanSweepTx
        );
      }
      pool.selfDelegation.pendingRewardsMl = 0;
      pool.selfDelegation.stakedMl = 0;
      pool.selfDelegation.enabled = false;
      pool.selfDelegation.lastHarvestAt = now;
      pool.selfDelegation.pendingHarvestTxId = null;
      pool.selfDelegation.preHarvestBalanceMl = null;
      pool.selfDelegation.pendingHarvestAmountMl = null;
      pool.selfDelegation.pendingHarvestCountedAsSwept = null;
      pool.selfDelegation.pendingUnstakeTxId = pendingUnstakeLockId;
      pool.selfDelegation.pendingUnstakeKind = 'active_unstake';
      pool.selfDelegation.pendingUnstakeAmountMl = sweptSelf;
      pool.selfDelegation.pendingUnstakePreBalanceMl = sweptSelf;
      pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
      pool.selfDelegation.pendingUnstakePreRewardsMl = pendingRewards;
      pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = pendingRewards;
      pool.selfDelegation.pendingUnstakeCountedAsSwept = pendingRewards > 0;
      pool.selfDelegation.pendingUnstakeDestination = mainDest;
      pool.selfDelegation.pendingUnstakeStartedAt = now;
      pool.selfDelegation.pendingUnstakeDelegationId = sweptDelegationId;
      pool.selfDelegation.pendingUnstakeAmbiguousTimeout = false;
      pool.selfDelegation.pendingUnstakeIsAutoTrim = false;
      this.host.deleteIndexerCacheEntry(pool.poolAddress);
      this.host.appendLog(
        'rpc',
        `Swept self-delegation (${sweptSelf} ML) prior to decommissioning ${pool.label}`,
        JSON.stringify(
          buildMintlayerRpcPayload('staking_sweep_delegation', {
            account: 0,
            destination_address: mainDest,
            delegation_id: pool.selfDelegation.delegationId,
            options: {},
          })
        ),
        'info',
        'staking_sweep_delegation',
        pool.id
      );
    };

    // Verify RPC calls against local wallet-rpc-daemon before mutating state
    const poolIdCheck = validateMintlayerAddress(pool.poolAddress, ['mpool']);
    if (!poolIdCheck.valid) {
      return {
        ok: false,
        error: `Invalid Pool ID (mpool1...) for decommissioning: ${poolIdCheck.error}`,
      };
    }
    // Check whether coldDecommissionAddress is owned by local wallet-rpc-daemon FIRST so we can build
    // the unsigned cold-decommission hex BEFORE sweeping self-delegation (prevents orphaned sweep on hex error).
    const addrShowRpc = await this.host.callLocalMintlayerRpc('wallet', 'address_show', {
      account: 0,
      include_change_addresses: true,
    });
    if (!addrShowRpc.ok) {
      return {
        ok: false,
        error:
          addrShowRpc.error ||
          'Unable to query local wallet-rpc-daemon address_show to verify Cold Decommission custody separation.',
      };
    }
    const daemonAddresses = this.host.extractAddressList(addrShowRpc.result);
    const isColdKeyOwnedByDaemon = daemonAddresses.some(
      (a) => a.toLowerCase() === pool.coldDecommissionAddress.trim().toLowerCase()
    );

    if (!isColdKeyOwnedByDaemon) {
      // 1. Build & persist anchored unsigned Cold Decommission PTX with single-use broadcastNonce & callbackUrl.
      //    DO NOT sweep self-delegation here: defer staking_sweep_delegation until AFTER cold signing & broadcast
      //    confirm on-chain so an aborted cold signing never prematurely locks self-delegated ML for 7,200 blocks.
      const reqRes = await this.requestColdDecommissionHexUnlocked(pool.poolAddress);
      if (!reqRes.ok || !reqRes.unsignedHex || !reqRes.pendingColdDecommission) {
        return {
          ok: false,
          error: reqRes.error || 'Unable to build unsigned cold-decommission request.',
        };
      }

      if (hasSelfDelegation && pool.selfDelegation.delegationId) {
        this.deferredSelfDelegationSweepPoolIds.add(pool.poolAddress);
        const meta = this.pendingColdDecommMeta.get(pool.poolAddress);
        if (meta) {
          meta.deferredSelfDelegationSweep = true;
          this.persistPendingColdDecommStore();
        }
        this.host.appendLog(
          'lifecycle',
          `Deferred self-delegation sweep on ${pool.label} until Cold Decommission broadcasts`,
          `Self-delegation (${pool.selfDelegation.delegationId}) remains untouched while awaiting Cold Vault signature so aborting never triggers a premature 7,200-block lockup.`,
          'info',
          undefined,
          pool.id
        );
      }

      const pendingReq = reqRes.pendingColdDecommission;
      pool.state = 'DECOMMISSIONING';
      pool.lastUpdatedAt = now;
      this.host.recalcPoolMetrics(pool);
      this.host.persistMainnetPoolsSafe();
      this.host.appendLog(
        'rpc',
        `Action Required in Mintlayer AIO: Sign Cold Decommission for ${pool.label}`,
        `Cold Decommission key (${pool.coldDecommissionAddress}) is protected externally outside this PC. Open Wallets & Keys Vault to scan the generated QR code with Mintlayer AIO Cold Decommission Vault and broadcast.`,
        'critical',
        'staking_decommission_pool_request',
        pool.id
      );
      this.host.recomputeDerivedState();
      return {
        ok: true,
        requiresColdSignature: true,
        pendingColdDecommission: pendingReq,
      };
    }

    // Daemon owns decommission key: sweep self-delegation first, then decommission directly
    if (hasSelfDelegation && pool.selfDelegation.delegationId) {
      const delgCheck = validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']);
      if (!delgCheck.valid) {
        return {
          ok: false,
          error: `Invalid Self-Delegation ID (mdelg1...): ${delgCheck.error}`,
        };
      }
      const mainCheck = validateMintlayerAddress(mainDest, ['mtc']);
      if (!mainCheck.valid) {
        return {
          ok: false,
          error: `Invalid Main Wallet destination for self-delegation sweep: ${mainCheck.error}`,
        };
      }
      const sweepRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_sweep_delegation', {
        account: 0,
        destination_address: mainDest,
        delegation_id: pool.selfDelegation.delegationId,
        options: {},
      });
      if (!sweepRpc.ok) {
        const errText = sweepRpc.error || 'Local daemon unreachable.';
        if (isAmbiguousMintlayerRpcResult(sweepRpc)) {
          const timeoutNowIso = new Date().toISOString();
          const preStakedMl = Math.max(0, pool.selfDelegation.stakedMl || 0);
          const preRewardsMl = Math.max(0, pool.selfDelegation.pendingRewardsMl || 0);
          const totalSweepMl = Number((preStakedMl + preRewardsMl).toFixed(6));
          pool.selfDelegation.pendingUnstakeTxId = `ambiguous-unstake-${Date.now()}`;
          pool.selfDelegation.pendingUnstakeKind = 'active_unstake';
          pool.selfDelegation.pendingUnstakeAmountMl = totalSweepMl;
          pool.selfDelegation.pendingUnstakePreBalanceMl = totalSweepMl;
          pool.selfDelegation.pendingUnstakePreStakedMl = preStakedMl;
          pool.selfDelegation.pendingUnstakePreRewardsMl = preRewardsMl;
          pool.selfDelegation.pendingUnstakeWithdrawnRewardsMl = 0;
          pool.selfDelegation.pendingUnstakeCountedAsSwept = false;
          pool.selfDelegation.pendingUnstakeDestination = mainDest;
          pool.selfDelegation.pendingUnstakeStartedAt = timeoutNowIso;
          pool.selfDelegation.pendingUnstakeDelegationId = pool.selfDelegation.delegationId;
          pool.selfDelegation.pendingUnstakeAmbiguousTimeout = true;
          pool.selfDelegation.pendingUnstakeIsAutoTrim = false;
          this.host.persistMainnetPoolsSafe();
          const txNote = sweepRpc.ambiguousTxId
            ? ` Check tx ${sweepRpc.ambiguousTxId} before retrying.`
            : '';
          this.host.appendLog(
            'rpc',
            `Live Mainnet staking_sweep_delegation outcome unknown for ${pool.label} — hold-off enabled`,
            `${errText}${txNote} Sync your wallet and verify delegation balance before retrying.`,
            'warning',
            'staking_sweep_delegation',
            pool.id
          );
        } else {
          this.host.appendLog(
            'rpc',
            `Live Mainnet staking_sweep_delegation failed for ${pool.label}`,
            errText,
            'warning',
            'staking_sweep_delegation',
            pool.id
          );
        }
        return { ok: false, error: sweepRpc.error };
      }
      const sweepTxId = String(
        (sweepRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
      ).trim();
      const actualSweepFeeMl = await this.host.resolveActualMainnetTxFeeMl(sweepRpc.result, sweepTxId);
      recordCompletedSelfDelegationSweep(sweepTxId, actualSweepFeeMl);
      this.host.saveMainnetPools(state.pools);
    }

    const decommRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_decommission_pool', {
      account: 0,
      pool_id: pool.poolAddress,
      output_address: pool.coldDecommissionAddress,
      options: {},
    });
    if (!decommRpc.ok) {
      if (selfDelegationAlreadyRecorded) {
        this.host.recalcPoolMetrics(pool);
        this.host.persistMainnetPoolsSafe();
        this.host.recomputeDerivedState();
      }
      const errText = decommRpc.error || 'Local daemon unreachable.';
      if (isAmbiguousMintlayerRpcResult(decommRpc)) {
        this.host.recordAmbiguousDecommissionHoldoff?.(pool.poolAddress);
        const txNote = decommRpc.ambiguousTxId
          ? ` Check tx ${decommRpc.ambiguousTxId} before retrying.`
          : '';
        this.host.appendLog(
          'rpc',
          `Live Mainnet staking_decommission_pool outcome unknown for ${pool.label} — 10m hold-off enabled`,
          `${errText}${txNote} Holding retries for 10 minutes to prevent duplicate decommission submissions.`,
          'warning',
          'staking_decommission_pool',
          pool.id
        );
      } else {
        this.host.appendLog(
          'rpc',
          `Live Mainnet staking_decommission_pool failed for ${pool.label}`,
          errText,
          'warning',
          'staking_decommission_pool',
          pool.id
        );
      }
      return { ok: false, error: decommRpc.error };
    }
    decommTxId = String(
      (decommRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
    ).trim();
    actualDecommFeeMl = await this.host.resolveActualMainnetTxFeeMl(decommRpc.result, decommTxId);

    // Step 1: Record self-delegation withdrawal if not already recorded above
    recordCompletedSelfDelegationSweep();

    // Step 2: Broadcast staking_decommission_pool and begin 7,200-block unbonding lock
    const existingUnbondStart =
      typeof pool.unbondingStartHeight === 'number' &&
      Number.isFinite(pool.unbondingStartHeight) &&
      pool.unbondingStartHeight > 0
        ? pool.unbondingStartHeight
        : null;
    pool.state = 'UNBONDING_LOCK';
    pool.unbondingStartHeight =
      existingUnbondStart ??
      (this.host.hasConfirmedMainnetTipHeight() ? this.host.getActiveBlockHeight() : null);
    pool.unbondingBlocksRemaining = UNBONDING_BLOCKS;
    pool.unbondingTotalBlocks = UNBONDING_BLOCKS;
    pool.holdRemainingSeconds = null;
    pool.oversaturationDeadlineMs = null;
    pool.externalDelegatedMl = 0;
    this.host.recalcPoolMetrics(pool);
    delete state.pendingColdDecommissionRequests[pool.poolAddress];
    this.pendingColdDecommMeta.delete(pool.poolAddress);
    this.deferredSelfDelegationSweepPoolIds.delete(pool.poolAddress);
    this.syncLegacyPendingColdDecommissionPointer();
    this.persistPendingColdDecommStore();
    this.host.persistMainnetPoolsSafe();

    const decommAmountMl = atomsToMlNumberFloor(
      mlToAtomsFloor(pool.pledgeMl) + mlToAtomsFloor(pool.compoundedPledgeRewardsMl),
      6
    );
    this.host.recordTaxEvent(
      'pool_decommission',
      pool.label,
      decommAmountMl,
      actualDecommFeeMl,
      pool.coldDecommissionAddress,
      `${reason} Entered 7,200-block (~10-day) unbonding lock.`,
      decommTxId || undefined
    );

    this.host.appendLog(
      'rpc',
      `Decommissioned ${pool.label} — 7,200-block (~10-day) lockup started`,
      `${reason} Broadcasted staking_decommission_pool (${pool.poolAddress}) -> Cold Decommission Address ${pool.coldDecommissionAddress}.`,
      'critical',
      'staking_decommission_pool',
      pool.id
    );
    return { ok: true };
  }

  public async requestColdDecommissionHex(
    poolId: string,
    outputAddressOrOpts?:
      | string
      | {
          outputAddress?: string;
          callbackUrl?: string;
        }
  ): Promise<{
    ok: boolean;
    unsignedHex?: string;
    unsignedHexSha256?: string;
    poolId?: string;
    outputAddress?: string;
    broadcastNonce?: string;
    callbackUrl?: string;
    deepLinkUri?: string;
    deepLinkQrDataUrl?: string | null;
    pendingColdDecommission?: PendingColdDecommissionRequest;
    error?: string;
  }> {
    return this.host.withMainnetTxLock(() =>
      this.requestColdDecommissionHexUnlocked(poolId, outputAddressOrOpts)
    );
  }

  private async requestColdDecommissionHexUnlocked(
    poolId: string,
    outputAddressOrOpts?:
      | string
      | {
          outputAddress?: string;
          callbackUrl?: string;
        }
  ): Promise<{
    ok: boolean;
    unsignedHex?: string;
    unsignedHexSha256?: string;
    poolId?: string;
    outputAddress?: string;
    broadcastNonce?: string;
    callbackUrl?: string;
    deepLinkUri?: string;
    deepLinkQrDataUrl?: string | null;
    pendingColdDecommission?: PendingColdDecommissionRequest;
    error?: string;
  }> {
    const state = this.host.getState();
    const cleanPoolId = (poolId || '').trim();
    const poolCheck = validateMintlayerAddress(cleanPoolId, ['mpool']);
    if (!poolCheck.valid) {
      return {
        ok: false,
        error: `Invalid Pool ID (mpool1...): ${poolCheck.error}`,
      };
    }

    const operatedPool = state.pools.find(
      (p) =>
        p.poolAddress === cleanPoolId &&
        p.state !== 'SWEPT_COMPLETE' &&
        p.state !== 'CREATING_POOL' &&
        p.state !== 'UNBONDING_LOCK'
    );
    if (!operatedPool) {
      return {
        ok: false,
        error: `Pool ${cleanPoolId} is not an active operated Mainnet pool eligible for decommissioning.`,
      };
    }

    // Anchor output_address strictly to this pool's verified on-chain decommission_destination
    const anchoredDest = (
      operatedPool.coldDecommissionAddress ||
      state.vault.coldDecommissionAddress ||
      ''
    ).trim();
    const addrCheck = validateMintlayerAddress(anchoredDest, ['mtc']);
    if (!addrCheck.valid) {
      return {
        ok: false,
        error: `Invalid anchored Cold Decommission output address: ${addrCheck.error}`,
      };
    }

    const requestedOutputAddress =
      typeof outputAddressOrOpts === 'string'
        ? outputAddressOrOpts.trim()
        : (outputAddressOrOpts?.outputAddress || '').trim();
    if (
      requestedOutputAddress &&
      requestedOutputAddress.toLowerCase() !== anchoredDest.toLowerCase()
    ) {
      return {
        ok: false,
        error: `Cold decommission destination is strictly anchored to pool's verified Cold Decommission Address (${anchoredDest}); arbitrary destination overrides are blocked.`,
      };
    }

    const mainClean = state.vault.mainWalletDepositAddress.trim();
    if (mainClean && anchoredDest.toLowerCase() === mainClean.toLowerCase()) {
      return {
        ok: false,
        error:
          'Cold Decommission destination cannot match Main Wallet Deposit Address — custody separation required.',
      };
    }
    const hotAddrCheck = this.host.fetchLiveDaemonHotAddressesWithStatus
      ? await this.host.fetchLiveDaemonHotAddressesWithStatus()
      : { ok: true, addresses: await this.host.fetchLiveDaemonHotAddresses() };
    // M15: Strictly fail closed whenever live address_show fails (do NOT fall back to stale cached addresses)
    if (!hotAddrCheck.ok) {
      return {
        ok: false,
        error:
          hotAddrCheck.error ||
          'Unable to verify hot-wallet custody separation via local wallet-rpc-daemon address_show.',
      };
    }
    if (hotAddrCheck.addresses.has(anchoredDest.toLowerCase())) {
      return {
        ok: false,
        error:
          'Cold Decommission destination belongs to local PC wallet-rpc-daemon hot wallet — external Cold Vault destination required.',
      };
    }

    const rpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_decommission_pool_request', {
      account: 0,
      pool_id: cleanPoolId,
      output_address: anchoredDest,
      options: {},
    });
    if (!rpc.ok) {
      this.host.appendLog(
        'rpc',
        `Cold decommission request failed for ${cleanPoolId}`,
        rpc.error || 'RPC error',
        'warning',
        'staking_decommission_pool_request'
      );
      return { ok: false, error: rpc.error };
    }

    const resObj = rpc.result as Record<string, unknown> | string | undefined;
    const unsignedHex = (
      typeof resObj === 'string'
        ? resObj
        : String(resObj?.tx || resObj?.hex || resObj?.partially_signed_transaction || '')
    )
      .trim()
      .replace(/^0x/i, '');

    if (
      unsignedHex.length < 20 ||
      unsignedHex.length % 2 !== 0 ||
      !/^[0-9a-fA-F]+$/.test(unsignedHex)
    ) {
      return {
        ok: false,
        error: 'wallet-rpc-daemon returned an empty or malformed unsigned decommission PTX.',
      };
    }

    const unsignedHexSha256 = crypto
      .createHash('sha256')
      .update(unsignedHex.toLowerCase(), 'utf8')
      .digest('hex');
    const broadcastNonce = crypto.randomBytes(32).toString('hex');
    const explicitCallbackUrl =
      typeof outputAddressOrOpts === 'object' ? outputAddressOrOpts?.callbackUrl : undefined;
    const callbackUrl = this.host.resolveCompanionBroadcastCallbackUrl(explicitCallbackUrl);
    const createdAt = new Date().toISOString();
    const deepLinkUri = buildColdDecommissionDeepLink({
      scheme: 'mintlayeraio',
      poolId: cleanPoolId,
      outputAddress: anchoredDest,
      unsignedHex,
      callbackUrl,
      broadcastNonce,
    });
    const deepLinkQrDataUrl = await renderQrDataUrlSafe(deepLinkUri);

    const pendingReq: PendingColdDecommissionRequest = {
      poolId: cleanPoolId,
      poolLabel: operatedPool.label,
      outputAddress: anchoredDest,
      unsignedHex,
      deepLinkUri,
      deepLinkQrDataUrl,
      createdAt,
    };
    const meta: PersistedColdDecommMeta = {
      poolId: cleanPoolId,
      poolLabel: operatedPool.label,
      outputAddress: anchoredDest,
      unsignedHex,
      unsignedHexSha256,
      broadcastNonce,
      callbackUrl,
      deepLinkUri,
      createdAt,
    };

    this.pendingColdDecommMeta.set(cleanPoolId, meta);
    state.pendingColdDecommissionRequests[cleanPoolId] = pendingReq;
    this.syncLegacyPendingColdDecommissionPointer();
    this.persistPendingColdDecommStore();
    this.host.recomputeDerivedState();

    this.host.appendLog(
      'rpc',
      `Generated anchored unsigned Cold Decommission request for ${cleanPoolId}`,
      `Output destination: ${anchoredDest} · PTX SHA-256: ${unsignedHexSha256.slice(0, 16)}… · Single-use broadcast nonce issued.`,
      'success',
      'staking_decommission_pool_request',
      operatedPool.id
    );
    return {
      ok: true,
      unsignedHex,
      unsignedHexSha256,
      poolId: cleanPoolId,
      outputAddress: anchoredDest,
      broadcastNonce,
      callbackUrl,
      deepLinkUri,
      deepLinkQrDataUrl,
      pendingColdDecommission: pendingReq,
    };
  }

  public async broadcastSignedTransaction(
    signedTxHex: string,
    opts: {
      expectedPoolId?: string;
      requirePendingMatch?: boolean;
      broadcastNonce?: string;
      requireBroadcastNonce?: boolean;
    } = {}
  ): Promise<{ ok: boolean; txId?: string; result?: unknown; error?: string }> {
    return this.host.withMainnetTxLock(async () => {
      const state = this.host.getState();
      const epoch = this.host.getModeEpoch();

      const cleanHex = (signedTxHex || '').trim().replace(/^0x/i, '');
      if (
        cleanHex.length < 20 ||
        cleanHex.length > 200_000 ||
        cleanHex.length % 2 !== 0 ||
        !/^[0-9a-fA-F]+$/.test(cleanHex)
      ) {
        return {
          ok: false,
          error: 'Signed transaction must be a valid even-length hex string (20–200,000 chars).',
        };
      }

      const expectedPoolId = opts.expectedPoolId?.trim() || '';
      if (expectedPoolId) {
        const expectedPoolCheck = validateMintlayerAddress(expectedPoolId, ['mpool']);
        if (!expectedPoolCheck.valid) {
          return {
            ok: false,
            error: `Invalid expectedPoolId (mpool1...): ${expectedPoolCheck.error}`,
          };
        }
      }
      // Default to strict pending cold-decommission matching (never blindly submit unrelated txs)
      const requirePendingMatch = opts.requirePendingMatch !== false;
      const requireBroadcastNonce = Boolean(opts.requireBroadcastNonce);

      let matchedPending: PendingColdDecommissionRequest | null = null;
      if (expectedPoolId) {
        matchedPending = state.pendingColdDecommissionRequests[expectedPoolId] ?? null;
        if (!matchedPending && state.pendingColdDecommissionRequest?.poolId === expectedPoolId) {
          matchedPending = state.pendingColdDecommissionRequest;
        }
      } else {
        const allPending = Object.values(state.pendingColdDecommissionRequests);
        if (allPending.length === 1) {
          matchedPending = allPending[0];
        } else if (allPending.length > 1) {
          return {
            ok: false,
            error:
              'Multiple cold-decommission requests are pending — specify expectedPoolId to prevent ambiguous state transitions.',
          };
        }
      }

      if ((requirePendingMatch || requireBroadcastNonce || expectedPoolId) && !matchedPending) {
        return {
          ok: false,
          error: expectedPoolId
            ? `No active pending cold-decommission request matches pool ${expectedPoolId}.`
            : 'No active pending cold-decommission request exists to broadcast.',
        };
      }

      const matchedMeta = matchedPending
        ? this.pendingColdDecommMeta.get(matchedPending.poolId) ?? null
        : null;

      // Reject expired pending cold-decommission requests (> 24h) before verifying nonce/broadcasting
      if (matchedMeta && !matchedMeta.broadcastTxId) {
        const createdMs = Date.parse(matchedMeta.createdAt || '');
        if (Number.isFinite(createdMs) && Date.now() - createdMs > PENDING_COLD_DECOMM_TTL_MS) {
          this.clearPendingRequest(matchedMeta.poolId);
          return {
            ok: false,
            error: `Pending cold-decommission request for ${matchedMeta.poolId} expired after 24 hours. Generate a fresh request before signing.`,
          };
        }
      }

      // Single-use 256-bit broadcast nonce check (timing-safe); NEVER clear pending request on failure
      const providedNonce = typeof opts.broadcastNonce === 'string' ? opts.broadcastNonce.trim() : '';
      if (requireBroadcastNonce || providedNonce.length > 0) {
        const expectedNonce = matchedMeta && !matchedMeta.nonceConsumed ? matchedMeta.broadcastNonce : '';
        const providedBuf = Buffer.from(providedNonce, 'utf8');
        const expectedBuf = Buffer.from(expectedNonce, 'utf8');
        const nonceValid =
          expectedBuf.length === 64 &&
          providedBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(providedBuf, expectedBuf);
        if (!nonceValid) {
          this.host.appendLog(
            'security',
            'Blocked cold-decommission broadcast with missing or invalid single-use nonce',
            `Rejected broadcast attempt for ${matchedPending?.poolId || expectedPoolId || 'unknown pool'} without altering pending request state.`,
            'warning',
            'node_submit_transaction'
          );
          return {
            ok: false,
            error:
              'Invalid, missing, or already-used cold-decommission broadcast nonce. Pending request preserved.',
          };
        }
      }

      // Cryptographically/structurally verify signedTxHex matches matchedPending BEFORE calling node_submit_transaction
      if (matchedPending) {
        const matchCheck = await this.verifySignedDecommissionTxMatchesPending(
          cleanHex,
          matchedPending
        );
        if (this.host.getModeEpoch() !== epoch) {
          return { ok: false, error: 'Operating mode changed during broadcast verification.' };
        }
        if (!matchCheck.ok) {
          this.host.appendLog(
            'security',
            `Blocked mismatched signed transaction for ${matchedPending.poolId}`,
            matchCheck.error || 'Signed transaction failed verification against pending cold-decommission PTX.',
            'warning',
            'node_submit_transaction'
          );
          return { ok: false, error: matchCheck.error };
        }
      }

      const rpc = await this.host.callLocalMintlayerRpc('wallet', 'node_submit_transaction', {
        tx: cleanHex,
        do_not_store: false,
        options: {},
      });
      if (!rpc.ok) {
        const errText = rpc.error || 'RPC error';
        if (isAmbiguousMintlayerRpcResult(rpc)) {
          const txNote = rpc.ambiguousTxId
            ? ` Check tx ${rpc.ambiguousTxId} before retrying.`
            : '';
          this.host.appendLog(
            'rpc',
            'Signed cold-decommission broadcast outcome unknown (Core v1.5.3 non-replay)',
            `${errText}${txNote} Pending cold-decommission request preserved — verify transaction status before re-broadcasting.`,
            'warning',
            'node_submit_transaction',
            matchedPending?.poolId
          );
        } else {
          this.host.appendLog(
            'rpc',
            'Broadcast of signed cold-decommission transaction failed',
            errText,
            'warning',
            'node_submit_transaction',
            matchedPending?.poolId
          );
        }
        // Never clear pendingColdDecommissionRequests on failed broadcast
        return { ok: false, error: rpc.error };
      }

      const txId =
        String((rpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || undefined;
      const actualBroadcastFeeMl = await this.host.resolveActualMainnetTxFeeMl(rpc.result, txId);

      // Verify on-chain pool exit via staking_list_pools BEFORE moving pool to UNBONDING_LOCK or logging a tax event.
      // Only operate on the verified matchedPending pool — NEVER clear unrelated pending pools.
      if (matchedPending) {
        const candidatePoolId = matchedPending.poolId;
        await this.host.callLocalMintlayerRpc('wallet', 'wallet_sync', []);
        const poolsAfterRpc = await this.host.callLocalMintlayerRpc('wallet', 'staking_list_pools', {
          account: 0,
        });
        if (this.host.getModeEpoch() !== epoch) {
          return { ok: true, txId, result: rpc.result };
        }
        const remainingIds = poolsAfterRpc.ok
          ? this.host.extractPoolIdSet(poolsAfterRpc.result)
          : null;

        const pendingReq = state.pendingColdDecommissionRequests[candidatePoolId];
        const matchedPool = state.pools.find((p) => p.poolAddress === candidatePoolId);
        const alreadyConfirmedExit = Boolean(remainingIds && !remainingIds.has(candidatePoolId));
        if (alreadyConfirmedExit) {
          if (matchedPool && matchedPool.state !== 'UNBONDING_LOCK' && matchedPool.state !== 'SWEPT_COMPLETE') {
            const preservedStartH =
              typeof matchedPool.unbondingStartHeight === 'number' &&
              Number.isFinite(matchedPool.unbondingStartHeight) &&
              matchedPool.unbondingStartHeight > 0
                ? matchedPool.unbondingStartHeight
                : null;
            matchedPool.state = 'UNBONDING_LOCK';
            matchedPool.unbondingStartHeight =
              preservedStartH ??
              (this.host.hasConfirmedMainnetTipHeight() ? this.host.getActiveBlockHeight() : null);
            matchedPool.unbondingBlocksRemaining = UNBONDING_BLOCKS;
            matchedPool.unbondingTotalBlocks = UNBONDING_BLOCKS;
            matchedPool.holdRemainingSeconds = null;
            matchedPool.oversaturationDeadlineMs = null;
            matchedPool.externalDelegatedMl = 0;
            this.host.recalcPoolMetrics(matchedPool);
            const decommAmtMl = atomsToMlNumberFloor(
              mlToAtomsFloor(matchedPool.pledgeMl) +
                mlToAtomsFloor(matchedPool.compoundedPledgeRewardsMl),
              6
            );
            this.host.recordTaxEvent(
              'pool_decommission',
              matchedPool.label,
              decommAmtMl,
              actualBroadcastFeeMl,
              pendingReq?.outputAddress || matchedPool.coldDecommissionAddress,
              'Signed cold-decommission confirmed on-chain — entered 7,200-block (~10-day) unbonding lock.',
              txId || ''
            );
          }
          // Confirmed exit: consume pending metadata & run deferred self-delegation sweep immediately
          delete state.pendingColdDecommissionRequests[candidatePoolId];
          this.pendingColdDecommMeta.delete(candidatePoolId);
          this.syncLegacyPendingColdDecommissionPointer();
          this.persistPendingColdDecommStore();
          this.host.persistMainnetPoolsSafe(epoch);

          if (
            matchedPool &&
            (this.deferredSelfDelegationSweepPoolIds.has(candidatePoolId) ||
              (matchedPool.selfDelegation.delegationId &&
                (matchedPool.selfDelegation.stakedMl > 0 ||
                  matchedPool.selfDelegation.pendingRewardsMl > 0)))
          ) {
            await this.executeDeferredSelfDelegationSweepForPool(matchedPool, 'Post-decommission');
          }
        } else {
          // 0-confirmation mempool state (H12):
          // Transition pool to DECOMMISSIONING, consume the single-use broadcastNonce so replay is blocked,
          // and persist txId/fee/deferredSweep metadata until on-chain confirmation (NEVER sweep self-delegation
          // prematurely at 0-conf before the decommission confirms, and NEVER lose txHash/feeMl on confirmation).
          if (matchedPool && matchedPool.state !== 'UNBONDING_LOCK' && matchedPool.state !== 'SWEPT_COMPLETE') {
            matchedPool.state = 'DECOMMISSIONING';
            matchedPool.lastUpdatedAt = new Date().toISOString();
            this.host.recalcPoolMetrics(matchedPool);
          }
          const shouldDeferSweep = Boolean(
            matchedPool &&
              (this.deferredSelfDelegationSweepPoolIds.has(candidatePoolId) ||
                (matchedPool.selfDelegation.delegationId &&
                  (matchedPool.selfDelegation.stakedMl > 0 ||
                    matchedPool.selfDelegation.pendingRewardsMl > 0)))
          );
          if (shouldDeferSweep) {
            this.deferredSelfDelegationSweepPoolIds.add(candidatePoolId);
          }
          const existingMeta = this.pendingColdDecommMeta.get(candidatePoolId);
          if (existingMeta) {
            existingMeta.nonceConsumed = true;
            existingMeta.broadcastTxId = txId || null;
            existingMeta.broadcastFeeMl = actualBroadcastFeeMl;
            existingMeta.broadcastAt = new Date().toISOString();
            existingMeta.deferredSelfDelegationSweep = shouldDeferSweep;
          }
          delete state.pendingColdDecommissionRequests[candidatePoolId];
          this.syncLegacyPendingColdDecommissionPointer();
          this.persistPendingColdDecommStore();
          this.host.persistMainnetPoolsSafe(epoch);
        }
      }

      this.host.recomputeDerivedState();
      this.host.appendLog(
        'rpc',
        'Broadcasted signed transaction via local wallet-rpc-daemon',
        txId ? `Transaction ${txId} accepted by local node.` : 'Transaction accepted by local node.',
        'success',
        'node_submit_transaction'
      );
      return { ok: true, txId, result: rpc.result };
    });
  }
}
