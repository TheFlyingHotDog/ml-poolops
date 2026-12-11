import { getAverageBlockRewardOverSpan } from '../shared/blockReward.ts';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  generateDeterministicMintlayerAddress,
  validateMintlayerAddress,
} from '../shared/bech32.ts';
import {
  MAX_GLOBAL_FLEET_POOLS,
  type AlertNotifierConfigUpdatePayload,
  type AlertNotifierStatus,
  type AlertTestResult,
  type AuditLogEntry,
  type BackupGuardConfig,
  type BackupGuardStatus,
  type BinaryIntegrityConfig,
  type BinaryIntegrityStatus,
  type ConfigSnapshotSummary,
  type DashboardAnomalyItem,
  type DashboardTelemetryState,
  type DesktopPowerEventPayload,
  type HarvestThresholdPreset,
  type HoldDurationOption,
  type HostExposureAudit,
  type HudSecurityConfig,
  type LaunchThresholdPreset,
  type LiveDaemonWalletState,
  type OperatingMode,
  type OrchestratorState,
  type OutboundProxyConfig,
  type OutboundProxyStatus,
  type PcResourceGuardState,
  type PendingColdDecommissionRequest,
  type PersistedSafeguardsPreferences,
  type PoolLaunchBehavior,
  type PoolOpsSseEventType,
  type PoolWalletRegistryState,
  type PreFlightCheckItem,
  type RewardStrategyMode,
  type SafeShutdownResult,
  type ShutdownMode,
  type SimSpeed,
  type SmokeTestCheckResult,
  type SmokeTestReport,
  type SsdSmartForecastStatus,
  type SsdSmartGuardConfig,
  type StakingPool,
  type TaxLedgerEvent,
  type ThermalGuardConfig,
  type ThermalGuardStatus,
  type UpsPowerGuardConfig,
  type UpsPowerStatus,
  type VaultBundleVerificationResult,
  type VaultIntegrityReport,
  type VpnLeakDiagnostics,
  type VpnNetworkGuardConfig,
  type VpnNetworkGuardStatus,
  type WalletRpcAuthMode,
  type WalletSpendCanaryConfig,
  type WalletSpendCanaryState,
  type WatchdogStatus,
  type WindowsUpdateGuardStatus,
} from '../shared/types.ts';
import { AlertNotifier } from './alertNotifier.ts';
import { BackupGuard } from './backupGuard.ts';
import { BinaryIntegrityGuard } from './binaryIntegrityGuard.ts';
import {
  buildColdDecommissionDeepLink,
  type PoolOpsSseEventV1,
  renderQrDataUrlSafe,
} from './companionInterop.ts';
import {
  buildDefaultBenchmark,
  buildMintlayerRpcPayload,
  configureOutboundProxy,
  fetchWithRetry429,
  getOutboundProxyConfig,
  getOutboundProxyStatus,
  MAINNET_V150_UPGRADE_BLOCK_HEIGHT,
  type MintlayerRpcMethod,
  parseApiV2Confirmations,
  parseDecimalToAtoms,
  parseMarginRatioPct,
  parseOptionalDecimal,
  probeLiveMlUsdPrice,
  probeMainnetPoolAndDelegationIndexer,
  probeMainnetTransactionIndexer,
  probeMintlayerMainnetIndexer,
  RECOMMENDED_CORE_VERSION,
  testOutboundProxyConnectivity,
} from './mintlayerRpc.ts';
import { ConfigUpdateEngine } from './configUpdateEngine.ts';
import { FullStackUpdateEngine } from './fullStackUpdateEngine.ts';
import { PcResourceGuard } from './pcResourceGuard.ts';
import { runShareabilityScan } from './shareabilityScanner.ts';
import {
  buildTaxLedgerCsv,
  generateRealisticTxHash,
  StakingSafeguardsManager,
} from './stakingSafeguards.ts';
import { StartupController } from './startupController.ts';
import {
  LocalUserDataStore,
  type PersistedMaintenanceWindow,
  type PersistedUserProfile,
  writeJsonAtomically,
} from './userDataStore.ts';
import { VaultCryptoManager } from './vaultCrypto.ts';
import { VpnNetworkGuard } from './vpnNetworkGuard.ts';
import {
  WalletSpendCanaryGuard,
  type WalletSpendCanaryAcknowledgeOptions,
} from './walletSpendCanaryGuard.ts';

export const ML_ATOM_DECIMALS = 11;
export const ATOMS_PER_ML = 100_000_000_000n;
export const MAINNET_FINAL_SUPPLY_ML = 599_990_800;
export const MAINNET_FINAL_SUPPLY_ATOMS = 59_999_080_000_000_000_000n;
export const POOL_SATURATION_K = 1000n;
export const OPTIMAL_POOL_SATURATION_CAP_ML = 599_990.8; // z = 599,990,800 / 1,000
export const PLEDGE_INFLUENCE_NUM = 75_375_728n;
export const PLEDGE_INFLUENCE_DEN = 1_000_000_000n;

const MIN_PLEDGE_ML = 40_000;
const FEE_BUFFER_PER_POOL_ML = 25;
const ESTIMATED_NETWORK_FEE_ML = 0.01; // ~0.01 ML tx fee => >= 1 ML keeps fee under 1%
const UNBONDING_BLOCKS = 7_200; // ~10 days at 120s/block
const BLOCK_TIME_SECONDS = 120;
const INDEXER_CACHE_TTL_MS = 120_000; // Align per-pool external indexer refresh with 120s Mintlayer block cadence
const INDEXER_MAX_POOLS_PER_TICK = 12; // Rolling batch cap per 30s tick so 100-250 pools never hammer indexer or event loop
const INDEXER_BATCH_CONCURRENCY = 3;
const INDEXER_BATCH_PACING_MS = 150;
const AUTOPILOT_MAX_HARVESTS_PER_TICK = 5;
const AUTOPILOT_HARVEST_PACING_MS = 250;
const SELF_DELEGATION_MAX_ADVANCES_PER_TICK = 4;
const SELF_DELEGATION_PACING_MS = 150;
const AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS = 10 * 60_000;

/**
 * Exact Mintlayer Core `consensus/src/pos/effective_pool_balance.rs` pledge-weighted
 * effective pool balance calculation using exact BigInt atoms (10^11 atoms = 1 ML).
 */
export function computeEffectivePoolBalanceAtoms(
  pledgeAtoms: bigint,
  poolBalanceAtoms: bigint,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): bigint {
  if (poolBalanceAtoms <= 0n || finalSupplyAtoms <= 0n) return 0n;
  const z = finalSupplyAtoms / POOL_SATURATION_K;
  if (z <= 0n) return 0n;
  const clampedPledge =
    pledgeAtoms <= 0n ? 0n : pledgeAtoms > poolBalanceAtoms ? poolBalanceAtoms : pledgeAtoms;
  const sigma = poolBalanceAtoms < z ? poolBalanceAtoms : z;
  const s = clampedPledge < z ? clampedPledge : z;
  const zSq = z * z;
  const term1 = (z - sigma) * s;
  const term2 = (z * sigma - term1) * s;
  const adjNum = (sigma * zSq - term2) * PLEDGE_INFLUENCE_NUM;
  const anAd = PLEDGE_INFLUENCE_DEN + PLEDGE_INFLUENCE_NUM;
  const adjustment = (adjNum / anAd) / zSq;
  const effective = sigma - adjustment;
  return effective > 0n ? effective : 0n;
}

export function computeEffectivePoolBalanceMl(
  operatorPledgeMl: number,
  totalPoolStakedMl: number,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  const effectiveAtoms = computeEffectivePoolBalanceAtoms(
    mlToAtomsFloor(operatorPledgeMl),
    mlToAtomsFloor(totalPoolStakedMl),
    finalSupplyAtoms
  );
  return atomsToMlNumberFloor(effectiveAtoms, 4);
}

/**
 * Computes pool saturation percentage relative to Mintlayer Core's optimal pool threshold
 * `z = final_supply / 1000` (`599,990.8 ML` on Mainnet). Intentionally UNCLAMPED above 100%
 * so oversaturation thresholds (e.g. 105%, 115%, 125%) continue operating accurately.
 */
export function computePoolSaturationPercent(
  totalPoolStakedMl: number,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  if (!Number.isFinite(totalPoolStakedMl) || totalPoolStakedMl <= 0 || finalSupplyAtoms <= 0n) {
    return 0;
  }
  const zAtoms = finalSupplyAtoms / POOL_SATURATION_K;
  if (zAtoms <= 0n) return 0;
  const totalAtoms = mlToAtomsFloor(totalPoolStakedMl);
  // Compute percentage with 2 decimal places (basis points * 100) using exact BigInt division
  const scaledPct = (totalAtoms * 10_000n) / zAtoms;
  return Number(scaledPct) / 100;
}

/**
 * Computes the effective-yield efficiency ratio (`effectivePoolBalance / totalPoolStaked`)
 * in `[0, 1]` using exact Mintlayer Core pledge-weighted BigInt atoms math.
 */
export function computeEffectiveYieldEfficiencyRatio(
  operatorPledgeMl: number,
  totalPoolStakedMl: number,
  finalSupplyAtoms: bigint = MAINNET_FINAL_SUPPLY_ATOMS
): number {
  const totalAtoms = mlToAtomsFloor(totalPoolStakedMl);
  if (totalAtoms <= 0n) return 0;
  const effectiveAtoms = computeEffectivePoolBalanceAtoms(
    mlToAtomsFloor(operatorPledgeMl),
    totalAtoms,
    finalSupplyAtoms
  );
  // Scale by 1,000,000 in BigInt for 6-decimal precision without losing safe integer range
  const ratioScaled = (effectiveAtoms * 1_000_000n) / totalAtoms;
  return Math.max(0, Math.min(1, Number(ratioScaled) / 1_000_000));
}

export function extractRpcTransactionFeeMl(rpcResult: unknown): number | null {
  if (!rpcResult || typeof rpcResult !== 'object' || Array.isArray(rpcResult)) {
    return null;
  }
  const rec = rpcResult as Record<string, unknown>;
  const candidates: unknown[] = [
    rec.fee,
    rec.tx_fee,
    rec.txFee,
    rec.network_fee,
    rec.networkFee,
    rec.fees,
    rec.fee_ml,
    rec.feeMl,
  ];
  for (const cand of candidates) {
    const atoms = parseDecimalToAtoms(cand);
    if (atoms !== null) {
      return atomsToMlNumberFloor(atoms, 6);
    }
  }
  if (rec.fee_atoms !== undefined || rec.feeAtoms !== undefined) {
    const rawAtoms = String(rec.fee_atoms ?? rec.feeAtoms ?? '').trim();
    if (/^\d+$/.test(rawAtoms)) {
      return atomsToMlNumberFloor(BigInt(rawAtoms), 6);
    }
  }
  return null;
}

/**
 * Strict loopback-only bind validator (`127.0.0.1:<port>`). Fails closed on any non-loopback,
 * wildcard (`0.0.0.0`), hostname, or malformed bind string — never silently falls back to default ports.
 */
export function validateLocalLoopbackBindAddress(
  bindRaw: string | undefined
): { ok: true; host: '127.0.0.1'; port: number } | { ok: false; error: string } {
  const trimmed = (bindRaw || '').trim();
  const match = /^127\.0\.0\.1:(\d{1,5})$/.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `Refused non-loopback or invalid local RPC bind address "${trimmed || '(empty)'}" — must be strictly 127.0.0.1:<port>.`,
    };
  }
  const port = Number.parseInt(match[1], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      error: `Refused out-of-range local RPC port in "${trimmed}".`,
    };
  }
  return { ok: true, host: '127.0.0.1', port };
}

function isStrictLoopbackRpcEnvUrl(rawEnvUrl: string | undefined): boolean {
  const trimmed = (rawEnvUrl || '').trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CHARSET_MAP: Record<string, number> = {};
for (let i = 0; i < BECH32_CHARSET.length; i += 1) {
  BECH32_CHARSET_MAP[BECH32_CHARSET[i]] = i;
}

function mlToAtomsFloor(raw: number | string | null | undefined): bigint {
  if (raw === null || raw === undefined) return 0n;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0n;
    const fixed12 = raw.toFixed(12);
    return mlToAtomsFloor(fixed12.slice(0, -1));
  }
  const clean = raw.trim();
  if (!clean || clean.startsWith('-')) return 0n;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(clean);
  if (!m) {
    const n = Number(clean);
    return Number.isFinite(n) && n > 0 ? mlToAtomsFloor(n) : 0n;
  }
  const whole = BigInt(m[1]);
  const fracRaw = (m[2] || '').slice(0, ML_ATOM_DECIMALS).padEnd(ML_ATOM_DECIMALS, '0');
  return whole * ATOMS_PER_ML + BigInt(fracRaw);
}

function atomsToFixedDecimal(atoms: bigint, maxDecimals = 6): string {
  if (atoms <= 0n) return '0';
  const clampedDec = Math.max(0, Math.min(ML_ATOM_DECIMALS, maxDecimals));
  const dropFactor = 10n ** BigInt(ML_ATOM_DECIMALS - clampedDec);
  const floored = atoms / dropFactor;
  if (floored <= 0n) return '0';
  if (clampedDec === 0) return floored.toString();
  const scale = 10n ** BigInt(clampedDec);
  const whole = floored / scale;
  const frac = (floored % scale).toString().padStart(clampedDec, '0').replace(/0+$/, '');
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

function atomsToMlNumberFloor(atoms: bigint, maxDecimals = 6): number {
  return Number(atomsToFixedDecimal(atoms, maxDecimals));
}

function decodeBech32mPayloadHex(addr: string): string | null {
  const lower = (addr || '').trim().toLowerCase();
  const sepIdx = lower.lastIndexOf('1');
  if (sepIdx < 1 || sepIdx + 7 > lower.length) return null;
  const dataPart = lower.slice(sepIdx + 1, -6);
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < dataPart.length; i += 1) {
    const val = BECH32_CHARSET_MAP[dataPart[i]];
    if (val === undefined) return null;
    acc = (acc << 5) | val;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  if (bytes.length < 20) return null;
  return Buffer.from(bytes).toString('hex');
}

function readScaleCompact(
  buf: Buffer,
  offset: number
): { value: bigint; nextOffset: number } | null {
  if (offset < 0 || offset >= buf.length) return null;
  const first = buf[offset];
  const mode = first & 0b11;
  if (mode === 0) {
    return { value: BigInt(first >>> 2), nextOffset: offset + 1 };
  }
  if (mode === 1) {
    if (offset + 2 > buf.length) return null;
    const raw = buf.readUInt16LE(offset);
    return { value: BigInt(raw >>> 2), nextOffset: offset + 2 };
  }
  if (mode === 2) {
    if (offset + 4 > buf.length) return null;
    const raw = buf.readUInt32LE(offset);
    return { value: BigInt(raw >>> 2), nextOffset: offset + 4 };
  }
  const byteLen = (first >>> 2) + 4;
  if (byteLen > 32 || offset + 1 + byteLen > buf.length) return null;
  let val = 0n;
  for (let i = 0; i < byteLen; i += 1) {
    val |= BigInt(buf[offset + 1 + i]) << BigInt(i * 8);
  }
  return { value: val, nextOffset: offset + 1 + byteLen };
}

function encodeScaleCompactSmall(value: number): string {
  if (value < 0 || value >= 16_384) {
    throw new Error(`Unsupported small SCALE compact length: ${value}`);
  }
  if (value < 64) {
    return Buffer.from([(value << 2) & 0xff]).toString('hex');
  }
  const b = Buffer.alloc(2);
  b.writeUInt16LE(((value << 2) | 0b01) & 0xffff, 0);
  return b.toString('hex');
}

/**
 * Extracts the exact SCALE-serialized `Transaction::V1` body bytes (`0x01 ...`) from a
 * Mintlayer `PartiallySignedTransaction::V1` (`0x40 || txBytes || witnesses(Option::None) || ...`).
 * Verifies the exact transaction boundary against the trailing unsigned `witnesses` vector
 * (`Compact(numInputs) + 0x00 * numInputs`) immediately following `txEnd`.
 */
function extractScaleV1TransactionBodyFromPtx(
  ptxBuf: Buffer,
  expectedDestCoreHex?: string | null
): { txBodyHex: string; numInputs: number } | null {
  if (ptxBuf.length < 10 || ptxBuf[0] !== 0x40 || ptxBuf[1] !== 0x01) {
    return null;
  }

  const parseDestination = (start: number): number | null => {
    let pos = start;
    if (pos >= ptxBuf.length) return null;
    const destTag = ptxBuf[pos++];
    if (destTag === 0x00) {
      return pos; // AnyoneCanSpend
    }
    if (destTag === 0x01) {
      // PublicKey (1-byte key kind + 33-byte compressed key)
      if (pos + 34 > ptxBuf.length || ptxBuf[pos] !== 0x00) return null;
      return pos + 34;
    }
    if (destTag === 0x02 || destTag === 0x04) {
      // PublicKeyHash or ClassicMultisig (20 bytes)
      return pos + 20 <= ptxBuf.length ? pos + 20 : null;
    }
    if (destTag === 0x03) {
      // ScriptHash (32 bytes)
      return pos + 32 <= ptxBuf.length ? pos + 32 : null;
    }
    return null;
  };

  const parseTimeLock = (start: number, timelockCompact: boolean): number | null => {
    let pos = start;
    if (pos >= ptxBuf.length) return null;
    const lockTag = ptxBuf[pos++];
    if (lockTag > 0x03) return null;
    if (timelockCompact) {
      const lockVal = readScaleCompact(ptxBuf, pos);
      if (!lockVal) return null;
      return lockVal.nextOffset;
    }
    return pos + 8 <= ptxBuf.length ? pos + 8 : null;
  };

  const tryParse = (
    flagsCompact: boolean,
    destBeforeTimelock: boolean,
    timelockCompact: boolean
  ): { txBodyHex: string; numInputs: number } | null => {
    let pos = 2; // right after 0x40 (PTX V1) and 0x01 (Transaction::V1)
    if (flagsCompact) {
      const flags = readScaleCompact(ptxBuf, pos);
      if (!flags) return null;
      pos = flags.nextOffset;
    } else {
      pos += 16; // fixed 16-byte LE u128 flags
      if (pos > ptxBuf.length) return null;
    }

    const inputsCount = readScaleCompact(ptxBuf, pos);
    if (!inputsCount || inputsCount.value < 1n || inputsCount.value > 64n) return null;
    const numInputs = Number(inputsCount.value);
    pos = inputsCount.nextOffset;

    for (let i = 0; i < numInputs; i += 1) {
      if (pos >= ptxBuf.length) return null;
      const inputTag = ptxBuf[pos++];
      if (inputTag !== 0x00) return null; // Cold decommission strictly uses TxInput::Utxo
      if (pos >= ptxBuf.length) return null;
      const sourceTag = ptxBuf[pos++];
      if (sourceTag !== 0x00 && sourceTag !== 0x01) return null; // Transaction (0) or BlockReward (1)
      pos += 32 + 4; // 32-byte H256 source_id + 4-byte LE output_index
      if (pos > ptxBuf.length) return null;
    }

    const outputsCount = readScaleCompact(ptxBuf, pos);
    if (!outputsCount || outputsCount.value < 1n || outputsCount.value > 64n) return null;
    const numOutputs = Number(outputsCount.value);
    pos = outputsCount.nextOffset;

    for (let j = 0; j < numOutputs; j += 1) {
      if (pos >= ptxBuf.length) return null;
      const outputTag = ptxBuf[pos++];
      if (outputTag !== 0x00 && outputTag !== 0x01) return null; // Transfer (0) or LockThenTransfer (1)

      // OutputValue
      if (pos >= ptxBuf.length) return null;
      const valueTag = ptxBuf[pos++];
      if (valueTag === 0x00) {
        const amt = readScaleCompact(ptxBuf, pos);
        if (!amt) return null;
        pos = amt.nextOffset;
      } else if (valueTag === 0x02) {
        pos += 32; // TokenId
        const amt = readScaleCompact(ptxBuf, pos);
        if (!amt) return null;
        pos = amt.nextOffset;
      } else {
        return null;
      }

      if (outputTag === 0x00) {
        const afterDest = parseDestination(pos);
        if (afterDest === null) return null;
        pos = afterDest;
      } else if (destBeforeTimelock) {
        const afterDest = parseDestination(pos);
        if (afterDest === null) return null;
        const afterLock = parseTimeLock(afterDest, timelockCompact);
        if (afterLock === null) return null;
        pos = afterLock;
      } else {
        const afterLock = parseTimeLock(pos, timelockCompact);
        if (afterLock === null) return null;
        const afterDest = parseDestination(afterLock);
        if (afterDest === null) return null;
        pos = afterDest;
      }
    }

    const txEnd = pos;
    // Verify unsigned witnesses vector right at txEnd: Compact(numInputs) + numInputs * 0x00 (Option::None)
    const witCount = readScaleCompact(ptxBuf, txEnd);
    if (!witCount || Number(witCount.value) !== numInputs) return null;
    const witStart = witCount.nextOffset;
    const afterWitnesses = witStart + numInputs;
    if (afterWitnesses > ptxBuf.length) return null;
    for (let k = 0; k < numInputs; k += 1) {
      if (ptxBuf[witStart + k] !== 0x00) return null;
    }
    // If trailing input_utxos metadata is present, verify its length prefix also equals numInputs
    if (afterWitnesses < ptxBuf.length) {
      const utxosCount = readScaleCompact(ptxBuf, afterWitnesses);
      if (!utxosCount || Number(utxosCount.value) !== numInputs) return null;
    }

    const txBodyHex = ptxBuf.subarray(1, txEnd).toString('hex');
    if (expectedDestCoreHex && !txBodyHex.includes(expectedDestCoreHex)) {
      return null;
    }
    return { txBodyHex, numInputs };
  };

  for (const flagsCompact of [true, false]) {
    for (const destBeforeTimelock of [true, false]) {
      for (const timelockCompact of [true, false]) {
        const parsed = tryParse(flagsCompact, destBeforeTimelock, timelockCompact);
        if (parsed) return parsed;
      }
    }
  }
  return null;
}

interface PersistedColdDecommMeta {
  poolId: string;
  poolLabel: string;
  outputAddress: string;
  unsignedHex: string;
  unsignedHexSha256: string;
  broadcastNonce: string;
  callbackUrl?: string;
  deepLinkUri: string;
  createdAt: string;
}

interface PendingSelfDelegationTxRecord {
  delegationId: string;
  txId: string | null;
  baselineBalanceAtoms: bigint;
  targetAtoms: bigint;
  dispatchedAtMs: number;
  ambiguousTimeout: boolean;
}

// Clearly labeled fictional Simulation / Sandbox placeholder addresses only (never used on Live Mainnet)
const SIM_DEMO_MAIN_WALLET = 'mtc1q_simulation_demo_wallet_0000000000';
const SIM_DEMO_COLD_ADDRESS = 'mtc1q_simulation_demo_cold_0000000000';

export class OrchestratorEngine {
  public readonly vaultCrypto: VaultCryptoManager;
  public readonly userDataStore: LocalUserDataStore;
  public readonly configUpdateEngine: ConfigUpdateEngine;
  public readonly startupController: StartupController;
  public readonly fullStackUpdateEngine: FullStackUpdateEngine;
  public readonly pcResourceGuard: PcResourceGuard;
  public readonly safeguards: StakingSafeguardsManager;
  public readonly vpnNetworkGuard: VpnNetworkGuard;
  public readonly alertNotifier: AlertNotifier;
  public readonly walletSpendCanaryGuard: WalletSpendCanaryGuard;
  public readonly binaryIntegrityGuard: BinaryIntegrityGuard;
  public readonly backupGuard: BackupGuard;
  private state: OrchestratorState;
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private mainnetLoopHandle: ReturnType<typeof setInterval> | null = null;
  private startupProbesTimer: ReturnType<typeof setTimeout> | null = null;
  private upsPowerPollTimer: ReturnType<typeof setTimeout> | null = null;
  private windowsUpdatePollTimer: ReturnType<typeof setInterval> | null = null;
  private hostExposurePollTimer: ReturnType<typeof setInterval> | null = null;
  private thermalGuardPollTimer: ReturnType<typeof setInterval> | null = null;
  private ransomwareCanaryPollTimer: ReturnType<typeof setInterval> | null = null;
  private ssdSmartPollTimer: ReturnType<typeof setInterval> | null = null;
  private binaryIntegrityPollTimer: ReturnType<typeof setInterval> | null = null;
  private backupGuardPollTimer: ReturnType<typeof setInterval> | null = null;
  private lastPersistedEcoModeEnabled: boolean | null = null;
  private disposed = false;
  private lastUpsQuiesceAtMs = 0;
  private mainnetTickInFlight = false;
  private mainnetTxChain: Promise<void> = Promise.resolve();
  private modeEpoch = 0;
  private walletLockState: 'unlocked' | 'locked' | 'unknown' = 'unknown';
  private confirmedSpendableAtoms = 0n;
  private readonly pendingColdDecommMeta = new Map<string, PersistedColdDecommMeta>();
  private companionCallbackBaseUrlResolver: (() => string | null | undefined) | null = null;
  private operationalEventPublisher:
    | ((ev: Omit<PoolOpsSseEventV1, 'schema_version' | 'event_id' | 'timestamp_ms'>) => void)
    | null = null;
  private maintenanceWindowProvider: (() => PersistedMaintenanceWindow | null) | null = null;
  private hudSecurityConfig: HudSecurityConfig = {
    contentProtectionEnabled: true,
    idleLockMinutes: 0,
    lockOnWindowsLockScreen: true,
    closeToTrayOnClose: true,
  };
  private desktopRuntimeTelemetry: {
    powerBlockerActive: boolean | null;
    openAtLogin: boolean | null;
    trayActive: boolean | null;
    webRtcHardened: boolean | null;
    updatedAt: string | null;
  } = {
    powerBlockerActive: null,
    openAtLogin: null,
    trayActive: null,
    webRtcHardened: null,
    updatedAt: null,
  };
  private peerCountStaleFromRpc = false;
  private peerCountRpcError: string | null = null;
  private activeWatchdogSimDrill: { reboot: boolean; vpn: boolean } = {
    reboot: false,
    vpn: false,
  };
  private stakingPausedByVpnGuardLocally = false;
  private lastCriticalDiskQuiesceAtMs = 0;
  private lastDiskProbeDir: string | null = null;
  private prevAlertFlags = {
    lowDiskBrake: false,
    clockDrift: false,
    walletLockedAfterReboot: false,
    windowsRebootPending: false,
    exposedRpcSocket: false,
  };
  private readonly deferredSelfDelegationSweepPoolIds = new Set<string>();
  private readonly pendingSelfDelegationTxByPool = new Map<string, PendingSelfDelegationTxRecord>();
  private simulationPoolsBackup: StakingPool[] | null = null;
  private simulationStagingBalanceBackup = 28_400;
  private simulationTaxLedgerBackup: TaxLedgerEvent[] = [];
  private simulationTotalSweptBackup = 42.6;
  private operatorPausedMainnetStaking = false;
  private hasConfirmedMainnetTipHeight = false;
  private mainnetAccountTotalBlocksProduced = 0;
  private lastMainnetAutopilotWallMs: number | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private vpnRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private manualHoldNotifiedAtReserve = false;
  private liveWalletRpcConnected = false;
  private smokeTestRunning = false;
  private readonly mainnetIndexerCache = new Map<
    string,
    {
      fetchedAtMs: number;
      totalStakeMl: number | null;
      pledgeMl: number | null;
      delegationBalanceMl: number | null;
      costPerBlockMl: number | null;
      marginRatioPct: number | null;
      decommissionDestination: string | null;
      decommissioned: boolean | null;
    }
  >();
  private mainnetIndexerCursor = 0;
  private readonly engineStartedAtMs = Date.now();
  private readonly engineStartedAtIso = new Date(this.engineStartedAtMs).toISOString();
  private nodeDaemonReachable = false;
  private isInitialBlockDownload: boolean | null = null;
  private readonly lastWorkingRpcAuthHeader: Partial<
    Record<'node' | 'wallet', { port: number; header: string }>
  > = {};
  private lastBlockTimestampIso: string | null = null;
  private readonly blockTipSamples: Array<{ height: number; timestampSec: number }> = [];
  private readonly walletRpcLatenciesMs: number[] = [];
  private walletRpcLastLatencyMs: number | null = null;
  private walletRpcTotalCalls = 0;
  private walletRpcErrorCount = 0;
  private walletRpcLastError: string | null = null;
  private walletRpcLastSuccessAt: string | null = null;
  private nodeRpcLastLatencyMs: number | null = null;
  private indexer429Count = 0;
  private indexerErrorCount = 0;
  private indexerLastBatchDurationMs: number | null = null;
  private indexerLastBatchAt: string | null = null;
  private lastHarvestBatchDispatched = 0;
  private lastHarvestBatchRunAt: string | null = null;
  private lastObservedCreatedBlockCount: number | null = null;
  private readonly blockProductionEvents: Array<{
    timestampMs: number;
    count: number;
    mode: OperatingMode;
  }> = [];

  constructor() {
    this.userDataStore = new LocalUserDataStore();
    const hadVaultFileOnDisk = this.userDataStore.hasVaultFileOnDisk();
    const persistedVault = this.userDataStore.loadEncryptedVault();
    this.vaultCrypto = new VaultCryptoManager(this.userDataStore.userDataDir, persistedVault);
    if (persistedVault === null && hadVaultFileOnDisk) {
      this.vaultCrypto.markCorruptDiskVaultDetected(
        'Existing vault.mlvault on disk could not be parsed (truncated or corrupted JSON). Original file was preserved untouched and backed up.'
      );
    }
    if (this.vaultCrypto.hasPersistedVaultRecoveryError()) {
      this.userDataStore.backupCorruptVaultFile();
    }
    this.configUpdateEngine = new ConfigUpdateEngine(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      },
      this.userDataStore.userDataDir
    );
    this.configUpdateEngine.setLiveModeChecker(() => this.state?.mode === 'mainnet');
    this.startupController = new StartupController(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      () => {
        const cs = this.configUpdateEngine.getState();
        return {
          version: cs.coreUpdater.installedVersion,
          nodeBind: `${cs.nodeRpc.host}:${cs.nodeRpc.port}`,
          walletBind: `${cs.walletRpc.host}:${cs.walletRpc.port}`,
          dataDir: cs.dataDirPath,
          autopilotEnabled: this.state ? this.state.autopilotEnabled : true,
          mode: this.state ? this.state.mode : 'simulation',
          liveDaemonRpcVerified: this.state?.mode === 'mainnet' && this.liveWalletRpcConnected,
          installedVersionVerifiedFromDisk: cs.coreUpdater.installedVersionVerifiedFromDisk,
          expectedSha256FromRelease: cs.coreUpdater.expectedSha256FromRelease,
          nodeDaemonReachable: this.nodeDaemonReachable,
          isInitialBlockDownload: this.isInitialBlockDownload,
          liveWalletOpen: this.state?.liveDaemonWallet?.walletOpen ?? false,
          liveStakingActive: this.state?.liveDaemonWallet?.stakingStatus === 'staking',
          livePeerCount: this.nodeDaemonReachable
            ? (this.state?.watchdogStatus?.peerCount ?? 0)
            : 0,
        };
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      }
    );
    this.fullStackUpdateEngine = new FullStackUpdateEngine(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      this.configUpdateEngine,
      this.startupController,
      () => {
        if (!this.state) {
          return {
            vaultChecksumShort: this.vaultCrypto.getVaultChecksum().slice(0, 12).toUpperCase(),
            activePoolCount: 3,
            activeHoldCount: 0,
            mainWalletAddr: 'mtc1…',
            coldDecommissionAddr: 'mtc1…',
            auditLogCount: 0,
            watchdogSummary: 'Auto-Resume ON · Sleep Guard ON · VPN Drop Guard ON',
          };
        }
        const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
        const activeHolds = this.state.pools.filter((p) => p.state === 'OVERSATURATED_HOLD');
        const wc = this.state.watchdogConfig;
        return {
          vaultChecksumShort: this.state.vault.vaultChecksumSha256.slice(0, 12).toUpperCase(),
          activePoolCount: activePools.length,
          activeHoldCount: activeHolds.length,
          mainWalletAddr: this.state.vault.mainWalletDepositAddress,
          coldDecommissionAddr: this.state.vault.coldDecommissionAddress,
          auditLogCount: this.state.auditLogs.length,
          watchdogSummary: `Auto-Resume ${wc.autoResumeAfterReboot ? 'ON' : 'OFF'} · Sleep Guard ${wc.keepPcAwakeWhileStaking ? 'ON' : 'OFF'} · VPN Guard ${wc.expressVpnDropGuard ? 'ON' : 'OFF'}`,
          mode: this.state.mode,
          liveDiskInstallerVerified: this.configUpdateEngine.isInstalledVersionVerifiedFromDisk(),
          isInitialBlockDownload: this.isInitialBlockDownload,
          vaultIntegrityVerified: Boolean(this.state.vault.lastIntegrityReport?.verified),
          addressesConfigured: Boolean(
            this.state.vault.mainWalletDepositAddress.trim() &&
              this.state.vault.coldDecommissionAddress.trim()
          ),
          userProfilePersisted: this.userDataStore.isOutsideAppDir,
        };
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      }
    );
    this.pcResourceGuard = new PcResourceGuard(
      (category, summary, detail, severity) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity);
        }
      },
      () => {
        const activePoolCount = this.state
          ? this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length
          : 3;
        const scPhase = this.startupController.getState().phase;
        const isHeavySyncing =
          this.state?.mode === 'mainnet'
            ? this.isInitialBlockDownload === true
            : scPhase === 'syncing_node' ||
              scPhase === 'recovering_node_crash' ||
              scPhase === 'syncing_wallet';
        return { activePoolCount, isHeavySyncing };
      },
      () => {
        if (this.state) {
          this.syncDynamicConfigIntoState();
        }
      }
    );
    this.safeguards = new StakingSafeguardsManager(
      (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      () => ({
        peerCount: this.state ? this.state.watchdogStatus.peerCount : 14,
        isNodeSynced: this.state ? this.state.sharedNodeDaemon.syncProgressPct >= 100 : true,
        lockedUnbondingPoolCount: this.state
          ? this.state.pools.filter((p) => p.state === 'UNBONDING_LOCK').length
          : 0,
        stagingVaultBalanceMl: this.state ? this.state.vault.stagingVaultBalanceMl : 0,
        unitLabel: this.state ? this.unitLabel() : 'simML',
        blockHeight: this.state ? this.getActiveBlockHeight() : 742_000,
        effectiveMlUsdPrice: this.state ? this.state.rewardStrategy.effectiveMlUsdPrice : 0.085,
        mode: this.state ? this.state.mode : 'simulation',
        liveWalletRpcConnected: this.liveWalletRpcConnected,
      }),
      ({ mergedCount, feeMl, txHash, stagingBalanceMl }) => {
        if (this.state) {
          this.recordTaxEvent(
            'utxo_consolidation',
            'Staging Vault (Internal)',
            stagingBalanceMl,
            feeMl,
            'Staging Vault Self-Consolidation',
            `Merged ${mergedCount} small spendable UTXOs (non-taxable internal self-transfer; 7,200-block unbonding locks untouched)`,
            txHash
          );
        }
      }
    );
    // Zero-Personal-Data Architecture:
    // Fresh installs ALWAYS start with completely blank Main Wallet & Cold Decommission addresses.
    // Personal user settings are loaded strictly from isolated %LOCALAPPDATA%\ML-PoolOps\user-data\
    // (never from inside the project or installation directory).
    const savedProfile = this.userDataStore.loadUserProfile();

    if (savedProfile?.outboundProxy) {
      try {
        configureOutboundProxy(savedProfile.outboundProxy);
      } catch {
        // Safely ignore invalid stored outbound proxy configuration
      }
    }

    this.alertNotifier = new AlertNotifier({
      userDataDir: this.userDataStore.userDataDir,
      getMaintenanceWindow: () =>
        this.maintenanceWindowProvider
          ? this.maintenanceWindowProvider()
          : this.userDataStore.loadMaintenanceWindow(),
      log: (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      initialConfig: savedProfile?.alertNotifier,
    });

    this.vpnNetworkGuard = new VpnNetworkGuard({
      log: (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      initialConfig: savedProfile?.vpnGuard,
      onVpnDropTriggerStakingPause: async (reason, status) => {
        this.emitOperationalAlertAndSse({
          eventType: 'vpn_dropped',
          severity: 'CRITICAL',
          title: 'VPN Guard Paused Staking After Tunnel Loss',
          message: reason || status.summary || 'VPN tunnel dropped or leaked past hysteresis threshold.',
          urgent: true,
          previousValue: 1,
          newValue: 0,
        });
        if (this.state?.mode === 'mainnet') {
          await this.withMainnetTxLock(async () => {
            const rpc = await this.callLocalMintlayerRpc('wallet', 'staking_stop', { account: 0 }, 4_000);
            if (rpc.ok) {
              this.operatorPausedMainnetStaking = true;
              this.stakingPausedByVpnGuardLocally = true;
              this.state.liveDaemonWallet.stakingStatus = 'paused';
              let pausedCount = 0;
              for (const p of this.state.pools) {
                if (p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD') {
                  p.state = 'PAUSED_MAINTENANCE';
                  pausedCount += 1;
                }
              }
              this.userDataStore.saveMainnetPools(this.state.pools);
              this.appendLog(
                'rpc',
                `VPN Guard executed staking_stop on Account 0 (${pausedCount} pool(s) paused)`,
                `${reason} Manual resume in PC & VPN Protection is required before staking restarts.`,
                'critical',
                'staking_stop'
              );
            } else {
              this.appendLog(
                'rpc',
                'VPN Guard staking_stop RPC failed after VPN tunnel loss',
                `${reason} RPC error: ${rpc.error || 'Local wallet-rpc-daemon unreachable.'}`,
                'critical',
                'staking_stop'
              );
            }
          });
        }
        if (this.state) {
          this.recomputeDerivedState();
        }
      },
      onVpnStateChange: (prev, next, status) => {
        if (this.state) {
          this.state.vpnGuardStatus = status;
          this.syncWatchdogDerivedStatus();
          if (next === 'split_tunnel_leak' || (prev === 'detected' && next === 'not_detected')) {
            const cfg = this.vpnNetworkGuard.getConfig();
            const isCritical = next === 'split_tunnel_leak' || cfg.requireVpnForStaking;
            this.appendLog(
              'watchdog',
              next === 'split_tunnel_leak'
                ? 'VPN Split-Tunnel Leak Detected (node-daemon sockets off-VPN)'
                : 'Active VPN Tunnel Dropped / Disconnected',
              status.summary || `VPN link state transitioned from ${prev} to ${next}.`,
              isCritical ? 'critical' : 'warning'
            );
            this.emitOperationalAlertAndSse({
              eventType: 'vpn_dropped',
              severity: isCritical ? 'CRITICAL' : 'HIGH',
              title:
                next === 'split_tunnel_leak'
                  ? 'VPN Split-Tunnel Leak Detected'
                  : 'VPN Tunnel Disconnected',
              message: status.summary || `VPN state transitioned from ${prev} to ${next}.`,
              urgent: isCritical,
              previousValue: prev === 'detected' ? 1 : 0,
              newValue: 0,
            });
          } else if (next === 'detected' && prev !== 'detected') {
            this.appendLog(
              'watchdog',
              `VPN Tunnel Detected (${status.vendorHint || status.adapterName || 'VPN'})`,
              status.summary || 'Active VPN tunnel interface verified.',
              'success'
            );
          }
        }
      },
      onEgressIpChanged: (prevIp, currIp, status) => {
        if (this.state) {
          this.state.vpnGuardStatus = status;
          this.emitOperationalAlertAndSse({
            eventType: 'vpn_dropped',
            severity: 'HIGH',
            title: 'VPN Egress IP Changed Unexpectedly',
            message: `Host egress IP changed from baseline ${prevIp} to ${currIp}. Verify your pinned VPN server did not drop or hop.`,
            urgent: false,
          });
        }
      },
    });

    this.safeguards.setPeerProbeCallback(() => this.probeLiveNodePeerCount());

    const activeChainDataDir = this.getActiveChainDataDir();
    this.lastDiskProbeDir = activeChainDataDir;
    this.pcResourceGuard.setUserDataDir(this.userDataStore.userDataDir);
    this.pcResourceGuard.setDataDirProbePath(activeChainDataDir);
    this.pcResourceGuard.setCriticalDiskCallback((info) => {
      if (!this.state) return;
      const isDrill = this.pcResourceGuard.getState().metrics.telemetrySource === 'drill_override';
      if (!isDrill) {
        this.emitOperationalAlertAndSse({
          eventType: 'low_disk_brake',
          severity: 'CRITICAL',
          title: `CRITICAL SSD Free Space (< 2 GB): ${info.freeGb.toFixed(1)} GB left`,
          message: info.reason,
          urgent: true,
          newValue: info.freeGb,
        });
      }
      if (
        info.autoQuiesceEnabled &&
        this.state.mode === 'mainnet' &&
        !isDrill &&
        Date.now() - this.lastCriticalDiskQuiesceAtMs > 60_000
      ) {
        this.lastCriticalDiskQuiesceAtMs = Date.now();
        void this.executeGracefulDaemonStop(
          `Critical low SSD space (${info.freeGb.toFixed(1)} GB < 2 GB on ${info.probePath})`
        );
      }
    });

    this.pcResourceGuard.setThermalAlertCallback((status) => {
      if (!this.state) return;
      const nextResourceGuard = this.pcResourceGuard.getState();
      this.state.thermalGuard = status;
      this.state.resourceGuard = nextResourceGuard;
      if (
        status.ecoModeAutoEngaged &&
        nextResourceGuard.config.ecoModeEnabled &&
        this.lastPersistedEcoModeEnabled !== true
      ) {
        this.persistLocalUserProfile();
      }
      const isCritical = status.status === 'critical';
      const maxStr = status.maxTempC !== null ? `${status.maxTempC}°C` : 'elevated';
      this.appendLog(
        'watchdog',
        isCritical
          ? `Thermal Guard CRITICAL Alert (${maxStr})`
          : `Thermal Guard Warning (${maxStr})`,
        status.summary,
        isCritical ? 'critical' : 'warning'
      );
      this.emitOperationalAlertAndSse({
        eventType: 'thermal_throttling',
        severity: isCritical ? 'CRITICAL' : 'HIGH',
        title: isCritical
          ? `CRITICAL Host Thermal Throttling (${maxStr})`
          : `Host Thermal Warning (${maxStr})`,
        message: status.summary,
        urgent: isCritical,
        newValue: status.maxTempC,
      });
    });

    this.pcResourceGuard.setSsdSmartAlertCallback((status) => {
      if (!this.state) return;
      this.state.ssdSmartForecast = status;
      this.state.resourceGuard = this.pcResourceGuard.getState();
      const isCritical = status.status === 'critical';
      this.appendLog(
        'watchdog',
        isCritical
          ? 'SSD / NVMe SMART CRITICAL Warning'
          : 'SSD / NVMe SMART & Chain Growth Warning',
        status.summary,
        isCritical ? 'critical' : 'warning'
      );
      this.emitOperationalAlertAndSse({
        eventType: 'ssd_smart_warning',
        severity: isCritical ? 'CRITICAL' : 'HIGH',
        title: isCritical
          ? 'CRITICAL SSD / NVMe SMART or Storage Forecast Alert'
          : 'SSD / NVMe SMART or Chain-Data Growth Warning',
        message: status.summary,
        urgent: isCritical,
        newValue: status.maxWearPct ?? status.daysUntil5GbBrake,
      });
    });

    this.binaryIntegrityGuard = new BinaryIntegrityGuard({
      userDataDir: this.userDataStore.userDataDir,
      managedRoot: this.configUpdateEngine.getManagedRoot(),
      binRoot: this.configUpdateEngine.getManagedBinRoot(),
      initialConfig: savedProfile?.binaryIntegrity,
      log: (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      onMismatchAlert: (status) => {
        if (!this.state) return;
        this.state.binaryIntegrity = status;
        const filesLabel = status.mismatchedFiles.join(', ') || 'managed runtime binary';
        this.appendLog(
          'security',
          `CRITICAL: Runtime Binary Integrity Mismatch (${filesLabel})`,
          status.summary,
          'critical'
        );
        this.emitOperationalAlertAndSse({
          eventType: 'binary_integrity_alert',
          severity: 'CRITICAL',
          title: `CRITICAL: Binary Integrity Mismatch (${filesLabel})`,
          message: status.summary,
          urgent: true,
          previousValue: 0,
          newValue: status.mismatchedFiles.length || 1,
        });
      },
    });
    this.configUpdateEngine.setOnBinaryVerifiedCallback((kind, sha256, fileName, version) => {
      const updated = this.binaryIntegrityGuard.recordVerifiedBinaryHash(
        kind,
        sha256,
        fileName,
        version
      );
      if (this.state) {
        this.state.binaryIntegrity = updated;
      }
    });

    this.backupGuard = new BackupGuard({
      userDataDir: this.userDataStore.userDataDir,
      appDir: this.userDataStore.appDir,
      initialConfig: savedProfile?.backupGuard,
      initialLastBackupMeta: savedProfile?.lastVaultBackupMeta ?? null,
      runVaultIntegrityCheckFn: async () => {
        if (!this.state) {
          return { ok: false, detail: 'Orchestrator state not initialized yet.' };
        }
        const report = this.runVaultIntegrityCheck();
        return {
          ok: report.verified,
          detail: report.summary,
        };
      },
      log: (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      onExposureAlert: (exposedFiles, status) => {
        if (!this.state) return;
        this.state.backupGuard = status;
        const count = exposedFiles.length;
        const sample = exposedFiles
          .slice(0, 3)
          .map((f) => `${f.fileName} (${f.folderCategory})`)
          .join(', ');
        const detail = `${count} sensitive backup or recovery file${count === 1 ? '' : 's'} detected in cloud-synced or public folder(s): ${sample}${count > 3 ? ` (+${count - 3} more)` : ''}. Move backups to offline encrypted storage.`;
        this.appendLog(
          'security',
          `Cloud-Sync / Public Folder Backup Exposure Warning (${count} file${count === 1 ? '' : 's'})`,
          detail,
          'warning'
        );
        this.emitOperationalAlertAndSse({
          eventType: 'backup_exposure_warning',
          severity: 'HIGH',
          title: `Sensitive Backup Files Exposed in Cloud-Sync / Public Folder (${count})`,
          message: detail,
          urgent: false,
          previousValue: 0,
          newValue: count,
        });
      },
    });

    this.walletSpendCanaryGuard = new WalletSpendCanaryGuard({
      userDataDir: this.userDataStore.userDataDir,
      appDir: this.userDataStore.appDir,
      initialConfig: savedProfile?.walletSpendCanary,
      log: (category, summary, detail, severity, rpcMethod) => {
        if (this.state) {
          this.appendLog(category, summary, detail, severity, rpcMethod);
        }
      },
      onUnexpectedSpendAlert: (dropMlt, canaryState) => {
        if (!this.state) return;
        this.state.walletSpendCanary = canaryState;
        this.appendLog(
          'security',
          `CRITICAL: Unexpected Out-of-Band Wallet Spend (${dropMlt.toFixed(2)} ML)`,
          canaryState.spendGuard.summary,
          'critical'
        );
        this.emitOperationalAlertAndSse({
          eventType: 'unexpected_wallet_spend',
          severity: 'CRITICAL',
          title: `CRITICAL: Unexpected Wallet Spend (${dropMlt.toFixed(2)} ML)`,
          message: canaryState.spendGuard.summary,
          urgent: true,
          previousValue: canaryState.spendGuard.baselineSpendableMlt,
          newValue: canaryState.spendGuard.lastObservedSpendableMlt,
        });
      },
      onCanaryTripped: (canaryStatus, canaryState) => {
        if (!this.state) return;
        this.state.walletSpendCanary = canaryState;
        this.appendLog(
          'security',
          `CRITICAL: Ransomware Canary Tripped (${canaryStatus.status})`,
          canaryStatus.detail,
          'critical'
        );
        this.emitOperationalAlertAndSse({
          eventType: 'ransomware_canary_tripped',
          severity: 'CRITICAL',
          title: `CRITICAL: Ransomware Canary Tripped (${canaryStatus.status})`,
          message: canaryStatus.detail,
          urgent: true,
          previousValue: 0,
          newValue: 1,
        });
      },
      onAutoLockRequested: async (trigger, reason) => {
        await this.executeSecurityGuardAutoLock(trigger, reason);
      },
    });
    if (this.walletSpendCanaryGuard.getState().config.canaryEnabled) {
      this.walletSpendCanaryGuard.initializeCanary(false);
    }
    const initialMainWallet = savedProfile?.mainWalletDepositAddress || '';
    const initialColdDecommission = savedProfile?.coldDecommissionAddress || '';
    const activeVaultChecksum = this.vaultCrypto.getVaultChecksum();
    const vaultHasRecoveryError = this.vaultCrypto.hasPersistedVaultRecoveryError();
    const savedChecksumMatches =
      !savedProfile?.spotCheckVaultChecksum ||
      savedProfile.spotCheckVaultChecksum === activeVaultChecksum;
    const initialBackupExported =
      !vaultHasRecoveryError && savedChecksumMatches ? (savedProfile?.backupExported ?? false) : false;
    const initialSpotCheckVerified =
      !vaultHasRecoveryError && savedChecksumMatches ? (savedProfile?.spotCheckVerified ?? false) : false;
    const initialBenchmark = buildDefaultBenchmark();

    this.state = {
      mode: 'simulation',
      autopilotEnabled: true,
      simSpeed: 100,
      simElapsedSeconds: 0,
      simBlockHeight: 742_000,
      sharedNodeDaemon: {
        version: `mintlayer-core ${RECOMMENDED_CORE_VERSION} (RBB Lab Official)`,
        binarySha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        syncProgressPct: 100,
        chainHeight: 742_000,
        diskUsageGb: 0,
        diskSavedBySharedNodeGb: 0,
        rpcBindAddress: '127.0.0.1:3030',
        walletRpcBindAddress: '127.0.0.1:3034',
      },
      liveDaemonWallet: {
        daemonReachable: false,
        walletOpen: false,
        walletLocked: false,
        encryptionEnabled: false,
        walletId: null,
        managedWalletPath: path.join(this.userDataStore.userDataDir, 'mainnet-hot-wallet.sqlite'),
        primaryDepositAddress: null,
        delegationOwnerAddress: null,
        accountAddresses: [],
        seedStoredInDaemon: null,
        confirmedSpendableMl: 0,
        stakingStatus: 'unknown',
        lastSyncedAt: null,
        lastError: null,
      },
      pendingColdDecommissionRequest: null,
      pendingColdDecommissionRequests: {},
      configSync: this.configUpdateEngine.getState(),
      startupController: this.startupController.getState(),
      fullStackUpdater: this.fullStackUpdateEngine.getState(),
      resourceGuard: this.pcResourceGuard.getState(),
      safeguards: this.safeguards.getState(),
      rewardStrategy: {
        mode: 'hold_and_accumulate',
        maxPoolCap: 10,
        sweepThresholdMl: 25,
        harvestThresholdMl: 1_176, // ~$100 USD at $0.085 (Balanced preset)
        harvestPreset: 'balanced_100_usd',
        harvestCustomUsdAnchor: null,
        minLaunchThresholdMl: MIN_PLEDGE_ML + FEE_BUFFER_PER_POOL_ML, // 40,025 ML protocol floor + fee buffer
        customLaunchThresholdMl: 51_790, // 40,000 + ~$1,000 USD self-delegation + 25 fee
        launchSelfDelegationMl: 11_765,
        launchPreset: 'balanced_1000_usd',
        launchSelfCustomUsdAnchor: null,
        launchBehavior: 'manual_hold',
        autoAdjustWithPrice: true,
        baseMlUsdPrice: 0.085,
        simPriceMultiplier: 1,
        effectiveMlUsdPrice: 0.085,
        priceFeedStatus: 'cached_fallback',
        priceFeedSourceLabel: 'Cached ML reference price ($0.085 — probing live feed…)',
        lastPriceUpdatedAt: null,
        estimatedNetworkFeeMl: ESTIMATED_NETWORK_FEE_ML,
        adaptivePresets: {
          harvestFrequentMl: 294,
          harvestBalancedMl: 1_176,
          harvestBatchSaverMl: 5_882,
          launchFastestTotalMl: 40_319,
          launchFastestSelfMl: 294,
          launchBalancedTotalMl: 51_790,
          launchBalancedSelfMl: 11_765,
          launchPeakMatchTotalMl: 80_025,
          launchPeakMatchSelfMl: 40_000,
        },
        readyToLaunchPool: false,
        readyPoolsCount: 0,
        launchPlanSummary:
          'Launches 1 pool (40,000 simML pledge + 11,765 simML self-delegation + 25 simML fee)',
        nextPoolReserveMl: 28_400,
        nextPoolRequiredMl: 51_790,
        nextPoolProgressPct: 54.8,
        nextPoolNumber: 4,
        totalSweptToMainWalletMl: 42.6,
        pendingUnlockedSweepMl: 0,
        autoFallbackTriggeredAt: null,
        autoFallbackReason: null,
        lastStrategySwitchAt: null,
        autoSpawnBlockedReason: null,
      },
      globalConfig: {
        targetPoolCount: 3,
        defaultPledgeMl: 40_000,
        defaultSelfDelegationMl: 100,
        defaultCostPerBlockMl: 2,
        defaultMarginRatioPct: 3.5,
        defaultOversaturationThresholdPct: 105,
        defaultHoldPolicy: { type: 'days', days: 7 },
        referenceMlUsdPrice: 0.085,
        priceSourceNote:
          'User-editable reference valuation (no fabricated live ticker; adjust to current market rate).',
        targetMonthlyProfitMl: 2_500,
        targetMonthlyProfitUsd: 212.5,
      },
      pools: [],
      vault: {
        mainWalletDepositAddress: initialMainWallet,
        coldDecommissionAddress: initialColdDecommission,
        isFreshInstallUnconfigured: !initialMainWallet && !initialColdDecommission,
        simulationDemoAddresses: {
          mainWallet: SIM_DEMO_MAIN_WALLET,
          coldDecommission: SIM_DEMO_COLD_ADDRESS,
        },
        stagingVaultBalanceMl: 28_400,
        requiredFundingMl: 0,
        feeBufferPerPoolMl: FEE_BUFFER_PER_POOL_ML,
        backupExported: initialBackupExported,
        spotCheckVerified: initialSpotCheckVerified,
        spotCheckIndices: this.vaultCrypto.getSpotCheckIndices(),
        vaultChecksumSha256: this.vaultCrypto.getVaultChecksum(),
        keyOrigin: this.vaultCrypto.getKeyOrigin(),
        keyOriginLabel: this.vaultCrypto.getKeyOriginLabel(),
        encryptionBackendLabel: this.vaultCrypto.getEncryptionBackendLabel(),
        dpapiActive: this.vaultCrypto.isDpapiActive(),
        encryptedAtRestPathDisplay: `${this.userDataStore.getStorageIsolationInfo().windowsDisplayPath}vault.mlvault`,
        vaultRecoveryError: this.vaultCrypto.getRecoveryError(),
        lastIntegrityReport: null,
        keys: this.vaultCrypto.getKeyRoleRecords(initialColdDecommission, null, null),
      },
      poolWalletRegistry: {
        executionMode: 'simulated',
        executionBadgeLabel: 'SIMULATED (Local Sandbox — No Real wallet-rpc-daemon Calls)',
        executionExplanation:
          'Sandbox simulation uses synthetic balances and fictional demo addresses. Switch to Live Mainnet after passing Pre-Flight Checks to bind local 127.0.0.1 wallet-rpc-daemon.',
        storageDisplayPath: `${this.userDataStore.getStorageIsolationInfo().windowsDisplayPath}pool-wallet-registry.json`,
        vaultFileDisplayPath: `${this.userDataStore.getStorageIsolationInfo().windowsDisplayPath}vault.mlvault`,
        vaultProtectionLabel: this.vaultCrypto.getEncryptionBackendLabel(),
        dpapiActive: this.vaultCrypto.isDpapiActive(),
        rawPrivateKeysMasked: true,
        lastSyncedAt: new Date().toISOString(),
        wallets: [],
        pools: [],
      },
      storageIsolation: this.userDataStore.getStorageIsolationInfo(),
      lastShareabilityScan: null,
      lastSmokeTestReport: null,
      watchdogConfig: {
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        expressVpnDropGuard: true,
        vpnDropGuard: true,
        minimizeToTrayOnClose: true,
        vpnCheckupCompleted: {
          launchAndConnectOnStartup: false,
          pinnedSingleNearbyCity: false,
          matchedSplitTunneling: false,
        },
      },
      watchdogStatus: {
        pcWatchdogState: 'unverified',
        pcWatchdogTip:
          'Preferences enabled — awaiting live Windows Desktop runtime confirmation for powerSaveBlocker & login auto-start.',
        vpnLinkState: this.vpnNetworkGuard.getStatus().vpnLinkState,
        vpnLinkTip:
          this.vpnNetworkGuard.getStatus().summary ||
          'VPN tunnel status unverified — probing Windows network adapters.',
        loopbackBound: '127.0.0.1',
        peerCount: 14,
        indexerBackoffSeconds: 0,
        lastRebootRecoveryAt: null,
        lastVpnRecoveryAt: null,
        vpnGuard: this.vpnNetworkGuard.getStatus(),
        desktopPowerBlockerActive: null,
        desktopOpenAtLogin: null,
        desktopTrayActive: null,
      },
      vpnGuardConfig: this.vpnNetworkGuard.getConfig(),
      vpnGuardStatus: this.vpnNetworkGuard.getStatus(),
      hostExposureAudit: this.safeguards.getState().hostExposure,
      windowsUpdateGuard: this.pcResourceGuard.getWindowsUpdateGuardStatus(),
      upsPower: this.pcResourceGuard.getUpsPowerStatus(),
      thermalGuard: this.pcResourceGuard.getThermalGuardStatus(),
      ssdSmartForecast: this.pcResourceGuard.getSsdSmartForecastStatus(),
      binaryIntegrity: this.binaryIntegrityGuard.getStatus(),
      backupGuard: this.backupGuard.getStatus(),
      outboundProxy: getOutboundProxyStatus(),
      walletSpendCanary: this.walletSpendCanaryGuard.getState(),
      alertNotifier: this.alertNotifier.getStatus(),
      hudSecurity: { ...this.hudSecurityConfig },
      preFlightChecks: [],
      preFlightPassed: false,
      benchmark: initialBenchmark,
      onboardingChecklist: {
        simulatedTestRunDone: true,
        keyBackupAndSpotCheckDone: initialSpotCheckVerified,
        walletsConfiguredDone: false,
        pcAndVpnCheckupDone: false,
      },
      dashboardTelemetry: {
        nodeHealth: {
          nodeDaemonReachable: false,
          walletDaemonReachable: false,
          isInitialBlockDownload: null,
          uptimeSeconds: 0,
          engineStartedAt: this.engineStartedAtIso,
        },
        networkPulse: {
          currentHeight: initialBenchmark.liveChainHeight ?? 742_000,
          targetBlockTimeSeconds: BLOCK_TIME_SECONDS,
          observedAvgBlockTimeSeconds: null,
          lastBlockTimestamp: null,
          sampleCount: 0,
        },
        fleetYield: {
          activePoolCount: 0,
          totalPledgeMl: 0,
          totalCompoundedMl: 0,
          totalSelfDelegatedMl: 0,
          totalExternalDelegatedMl: 0,
          totalFleetStakeMl: 0,
          blocks24h: 0,
          blocks7d: 0,
          blocks30d: 0,
          totalBlocksProduced: 0,
          windowSource: 'simulation',
          estDailyYieldMl: 0,
          estMonthlyYieldMl: 0,
        },
        harvestQueue: {
          eligiblePoolCount: 0,
          nextBatchCount: 0,
          remainingAfterNextBatch: 0,
          inMempoolCooldownCount: 0,
          maxPerTick: AUTOPILOT_MAX_HARVESTS_PER_TICK,
          pacingMs: AUTOPILOT_HARVEST_PACING_MS,
          lastHarvestAt: null,
          lastBatchDispatchedCount: 0,
          lastBatchRunAt: null,
          totalAutoHarvestedMl: 0,
          nextAutopilotSyncInSeconds: null,
        },
        rpcIndexer: {
          walletRpcLastLatencyMs: null,
          walletRpcAvgLatencyMs: null,
          walletRpcTotalCalls: 0,
          walletRpcErrorCount: 0,
          walletRpcLastError: null,
          walletRpcLastSuccessAt: null,
          nodeRpcLastLatencyMs: null,
          indexerFreshPoolCount: 0,
          indexerStalePoolCount: 0,
          indexerTotalTrackedPools: 0,
          indexerBatchSizePerTick: INDEXER_MAX_POOLS_PER_TICK,
          indexerCacheTtlSeconds: Math.round(INDEXER_CACHE_TTL_MS / 1000),
          indexerCursorIndex: 0,
          indexer429Count: 0,
          indexerErrorCount: 0,
          indexerLastBatchDurationMs: null,
          indexerLastBatchAt: null,
        },
        anomalies: [],
      },
      taxLedger: [],
      auditLogs: [],
    };

    // Hydrate user's persisted strategy thresholds & optimizer defaults from isolated local profile if present
    if (savedProfile) {
      if (savedProfile.rewardStrategyMode) {
        this.state.rewardStrategy.mode = savedProfile.rewardStrategyMode;
      }
      if (typeof savedProfile.maxPoolCap === 'number' && Number.isFinite(savedProfile.maxPoolCap)) {
        this.state.rewardStrategy.maxPoolCap = Math.min(
          MAX_GLOBAL_FLEET_POOLS,
          Math.max(1, Math.round(savedProfile.maxPoolCap))
        );
      }
      if (
        typeof savedProfile.sweepThresholdMl === 'number' &&
        Number.isFinite(savedProfile.sweepThresholdMl) &&
        savedProfile.sweepThresholdMl >= 0.5
      ) {
        this.state.rewardStrategy.sweepThresholdMl = savedProfile.sweepThresholdMl;
      }
      if (savedProfile.harvestPreset) {
        this.state.rewardStrategy.harvestPreset = savedProfile.harvestPreset;
      }
      if (
        savedProfile.harvestCustomUsdAnchor === null ||
        (typeof savedProfile.harvestCustomUsdAnchor === 'number' &&
          Number.isFinite(savedProfile.harvestCustomUsdAnchor))
      ) {
        this.state.rewardStrategy.harvestCustomUsdAnchor = savedProfile.harvestCustomUsdAnchor;
      }
      if (
        typeof savedProfile.harvestThresholdMl === 'number' &&
        Number.isFinite(savedProfile.harvestThresholdMl) &&
        savedProfile.harvestThresholdMl >= 1
      ) {
        this.state.rewardStrategy.harvestThresholdMl = savedProfile.harvestThresholdMl;
      }
      if (savedProfile.launchPreset) {
        this.state.rewardStrategy.launchPreset = savedProfile.launchPreset;
      }
      if (
        savedProfile.launchSelfCustomUsdAnchor === null ||
        (typeof savedProfile.launchSelfCustomUsdAnchor === 'number' &&
          Number.isFinite(savedProfile.launchSelfCustomUsdAnchor))
      ) {
        this.state.rewardStrategy.launchSelfCustomUsdAnchor = savedProfile.launchSelfCustomUsdAnchor;
      }
      if (
        typeof savedProfile.launchSelfDelegationMl === 'number' &&
        Number.isFinite(savedProfile.launchSelfDelegationMl) &&
        savedProfile.launchSelfDelegationMl >= 0
      ) {
        this.state.rewardStrategy.launchSelfDelegationMl = savedProfile.launchSelfDelegationMl;
      }
      if (
        typeof savedProfile.customLaunchThresholdMl === 'number' &&
        Number.isFinite(savedProfile.customLaunchThresholdMl)
      ) {
        this.state.rewardStrategy.customLaunchThresholdMl = Math.max(
          MIN_PLEDGE_ML + FEE_BUFFER_PER_POOL_ML,
          savedProfile.customLaunchThresholdMl
        );
      }
      if (savedProfile.launchBehavior) {
        this.state.rewardStrategy.launchBehavior = savedProfile.launchBehavior;
      }
      if (typeof savedProfile.autoAdjustWithPrice === 'boolean') {
        this.state.rewardStrategy.autoAdjustWithPrice = savedProfile.autoAdjustWithPrice;
      }
      if (
        typeof savedProfile.manualBaseMlUsdPrice === 'number' &&
        Number.isFinite(savedProfile.manualBaseMlUsdPrice) &&
        savedProfile.manualBaseMlUsdPrice >= 0.0001
      ) {
        this.state.rewardStrategy.baseMlUsdPrice = savedProfile.manualBaseMlUsdPrice;
        this.state.rewardStrategy.priceFeedStatus = 'manual';
        this.state.rewardStrategy.priceFeedSourceLabel = 'Manual ML/USD reference price';
      }
      if (savedProfile.globalConfigDefaults) {
        const g = savedProfile.globalConfigDefaults;
        if (
          typeof g.defaultPledgeMl === 'number' &&
          Number.isFinite(g.defaultPledgeMl) &&
          g.defaultPledgeMl >= MIN_PLEDGE_ML
        ) {
          this.state.globalConfig.defaultPledgeMl = Math.round(g.defaultPledgeMl);
        }
        if (
          typeof g.defaultSelfDelegationMl === 'number' &&
          Number.isFinite(g.defaultSelfDelegationMl) &&
          g.defaultSelfDelegationMl >= 0
        ) {
          this.state.globalConfig.defaultSelfDelegationMl =
            g.defaultSelfDelegationMl > 0 ? Math.max(1, Math.round(g.defaultSelfDelegationMl)) : 0;
        }
        if (
          typeof g.defaultCostPerBlockMl === 'number' &&
          Number.isFinite(g.defaultCostPerBlockMl) &&
          g.defaultCostPerBlockMl >= 0 &&
          g.defaultCostPerBlockMl <= 100
        ) {
          this.state.globalConfig.defaultCostPerBlockMl = g.defaultCostPerBlockMl;
        }
        if (
          typeof g.defaultMarginRatioPct === 'number' &&
          Number.isFinite(g.defaultMarginRatioPct) &&
          g.defaultMarginRatioPct >= 0 &&
          g.defaultMarginRatioPct <= 100
        ) {
          this.state.globalConfig.defaultMarginRatioPct = g.defaultMarginRatioPct;
        }
        if (
          typeof g.defaultOversaturationThresholdPct === 'number' &&
          Number.isFinite(g.defaultOversaturationThresholdPct) &&
          g.defaultOversaturationThresholdPct >= 80 &&
          g.defaultOversaturationThresholdPct <= 200
        ) {
          this.state.globalConfig.defaultOversaturationThresholdPct = g.defaultOversaturationThresholdPct;
        }
        if (g.defaultHoldPolicy && g.defaultHoldPolicy.type === 'indefinite') {
          this.state.globalConfig.defaultHoldPolicy = { type: 'indefinite' };
        } else if (
          g.defaultHoldPolicy &&
          g.defaultHoldPolicy.type === 'days' &&
          typeof g.defaultHoldPolicy.days === 'number' &&
          Number.isFinite(g.defaultHoldPolicy.days) &&
          g.defaultHoldPolicy.days >= 1
        ) {
          this.state.globalConfig.defaultHoldPolicy = {
            type: 'days',
            days: Math.min(365, Math.max(1, Math.round(g.defaultHoldPolicy.days))),
          };
        }
        if (
          typeof g.targetMonthlyProfitMl === 'number' &&
          Number.isFinite(g.targetMonthlyProfitMl) &&
          g.targetMonthlyProfitMl >= 0
        ) {
          this.state.globalConfig.targetMonthlyProfitMl = g.targetMonthlyProfitMl;
        }
      }
      if (savedProfile.watchdogConfig) {
        this.state.watchdogConfig = {
          ...this.state.watchdogConfig,
          ...savedProfile.watchdogConfig,
          vpnCheckupCompleted: {
            ...this.state.watchdogConfig.vpnCheckupCompleted,
            ...(savedProfile.watchdogConfig.vpnCheckupCompleted || {}),
          },
        };
        const wcfg = this.state.watchdogConfig;
        const vpnGuardOn =
          typeof wcfg.vpnDropGuard === 'boolean'
            ? wcfg.vpnDropGuard
            : wcfg.expressVpnDropGuard;
        wcfg.vpnDropGuard = vpnGuardOn;
        wcfg.expressVpnDropGuard = vpnGuardOn;
        this.hudSecurityConfig.closeToTrayOnClose = wcfg.minimizeToTrayOnClose;
      }
      if (savedProfile.resourceGuardConfig) {
        this.pcResourceGuard.hydrateConfig(savedProfile.resourceGuardConfig);
        this.state.resourceGuard = this.pcResourceGuard.getState();
      }
      if (savedProfile.safeguards) {
        this.safeguards.hydratePersistedConfig(savedProfile.safeguards);
        this.state.safeguards = this.safeguards.getState();
      }
      if (savedProfile.authMode) {
        this.startupController.hydrateAuthMode(savedProfile.authMode);
        this.state.startupController = this.startupController.getState();
      }
      if (
        typeof savedProfile.autoInstallEnabled === 'boolean' ||
        typeof savedProfile.autoRollbackOnFailure === 'boolean'
      ) {
        this.fullStackUpdateEngine.hydratePersistedPrefs({
          ...(typeof savedProfile.autoInstallEnabled === 'boolean'
            ? { autoInstallEnabled: savedProfile.autoInstallEnabled }
            : {}),
          ...(typeof savedProfile.autoRollbackOnFailure === 'boolean'
            ? { autoRollbackOnFailure: savedProfile.autoRollbackOnFailure }
            : {}),
        });
        this.state.fullStackUpdater = this.fullStackUpdateEngine.getState();
      }
      if (savedProfile.vpnGuard) {
        this.vpnNetworkGuard.hydratePersistedConfig(savedProfile.vpnGuard);
        this.state.vpnGuardConfig = this.vpnNetworkGuard.getConfig();
      }
      if (savedProfile.alertNotifier) {
        this.alertNotifier.hydratePersistedConfig(savedProfile.alertNotifier);
        this.state.alertNotifier = this.alertNotifier.getStatus();
      }
      if (savedProfile.hudSecurity) {
        this.hudSecurityConfig = {
          ...this.hudSecurityConfig,
          ...savedProfile.hudSecurity,
        };
        this.state.watchdogConfig.minimizeToTrayOnClose =
          this.hudSecurityConfig.closeToTrayOnClose;
        this.state.hudSecurity = { ...this.hudSecurityConfig };
      }
      if (savedProfile.upsPower) {
        this.pcResourceGuard.hydrateUpsPowerConfig(savedProfile.upsPower);
        this.state.upsPower = this.pcResourceGuard.getUpsPowerStatus();
      }
      if (savedProfile.thermalGuard) {
        this.pcResourceGuard.hydrateThermalGuardConfig(savedProfile.thermalGuard);
        this.state.thermalGuard = this.pcResourceGuard.getThermalGuardStatus();
      }
      if (savedProfile.ssdSmartGuard) {
        this.pcResourceGuard.hydrateSsdSmartGuardConfig(savedProfile.ssdSmartGuard);
        this.state.ssdSmartForecast = this.pcResourceGuard.getSsdSmartForecastStatus();
      }
      this.state.binaryIntegrity = this.binaryIntegrityGuard.getStatus();
      this.state.backupGuard = this.backupGuard.getStatus();
      this.state.outboundProxy = getOutboundProxyStatus();
      this.state.walletSpendCanary = this.walletSpendCanaryGuard.getState();
    }

    // Seed 3 initial simulated pools showing healthy active, high-headroom, and near-saturation states
    this.state.pools = [
      this.createPoolObject(1, 50_000, 150, 290_000, 2, 3.5, 105, { type: 'days', days: 7 }),
      this.createPoolObject(2, 45_000, 100, 465_000, 2, 3.5, 105, { type: 'days', days: 7 }),
      this.createPoolObject(3, 40_000, 0, 588_000, 3, 4.0, 100, { type: 'days', days: 3 }),
    ];

    // Seed initial simulation tax & accounting history matching the 3 pools (using fictional demo placeholder only)
    const demoMain = this.getEffectiveMainWalletForDisplay();
    const demoCold = this.getEffectiveColdAddressForPool();
    this.recordTaxEvent(
      'pool_creation',
      'Pool #01',
      50_150,
      FEE_BUFFER_PER_POOL_ML,
      demoCold,
      'Initial Simulation pool creation (50,000 simML pledge + 150 simML self-delegation)'
    );
    this.recordTaxEvent(
      'pool_creation',
      'Pool #02',
      45_100,
      FEE_BUFFER_PER_POOL_ML,
      demoCold,
      'Initial Simulation pool creation (45,000 simML pledge + 100 simML self-delegation)'
    );
    this.recordTaxEvent(
      'reward_harvest',
      'Pool #01',
      24.4,
      ESTIMATED_NETWORK_FEE_ML,
      demoMain,
      'Self-delegation reward harvest (historical USD captured at harvest timestamp)'
    );
    this.recordTaxEvent(
      'reward_sweep',
      'Pool #02',
      18.2,
      ESTIMATED_NETWORK_FEE_ML,
      demoMain,
      'Automated reward sweep to Main Wallet destination'
    );

    this.recomputeDerivedState();
    this.appendLog(
      'lifecycle',
      'Orchestrator booted in Simulation / Test Run Mode (virtual simML)',
      'Shared node-daemon bound to 127.0.0.1:3030. Zero real Mainnet funds at risk until Pre-Flight Checks and 2-Word Key Backup Spot-Check pass.',
      'info'
    );
    this.appendLog(
      'rpc',
      'Shared node-daemon initialized with 3 autonomous pools',
      JSON.stringify(
        buildMintlayerRpcPayload('staking_start', { account: 0 })
      ),
      'success',
      'staking_start'
    );

    if (this.vaultCrypto.hasPersistedVaultRecoveryError()) {
      this.appendLog(
        'security',
        'Vault Recovery Gate Active — Existing vault.mlvault Preserved Untouched',
        this.vaultCrypto.getRecoveryError() ||
          'Existing vault.mlvault could not be unlocked; backup saved and disk overwrite blocked.',
        'critical'
      );
    }

    // Persist initial encrypted vault + pool/wallet registry strictly inside isolated user-data dir
    this.persistLocalUserProfile();

    // Run initial shareability check + vault cryptographic self-check on startup
    this.state.lastShareabilityScan = runShareabilityScan(this.userDataStore);
    this.state.vault.lastIntegrityReport = this.vaultCrypto.verifyLocalVaultIntegrity(
      this.userDataStore.getVaultFilePath(),
      this.userDataStore.isOutsideAppDir,
      this.state.vault.encryptedAtRestPathDisplay
    );
    this.fullStackUpdateEngine.markPreservedAssetsVerified(
      Boolean(this.state.vault.lastIntegrityReport?.verified),
      {
        vault: Boolean(this.state.vault.lastIntegrityReport?.verified),
        pools: true,
        addresses: Boolean(
          this.state.vault.mainWalletDepositAddress.trim() &&
            this.state.vault.coldDecommissionAddress.trim()
        ),
        auditLogs: true,
        settings: this.userDataStore.isOutsideAppDir,
      }
    );

    // Probe real Mintlayer Mainnet indexer & live ML/USD price asynchronously without blocking boot
    void this.refreshMainnetIndexer();
    void this.refreshLiveMlPrice(false);
    this.startTicker();

    // Schedule non-blocking OS protection probes & periodic unref'd polling shortly after boot
    this.startupProbesTimer = setTimeout(() => {
      this.startupProbesTimer = null;
      if (this.disposed) return;
      this.vpnNetworkGuard.startPolling(30_000);
      void this.runHostExposureAudit().catch(() => undefined);
      void this.checkWindowsUpdateGuard().catch(() => undefined);
      void this.pollUpsPowerStatus()
        .catch(() => undefined)
        .finally(() => this.scheduleNextUpsPowerPoll());

      this.windowsUpdatePollTimer = setInterval(() => {
        if (!this.disposed) {
          void this.checkWindowsUpdateGuard().catch(() => undefined);
        }
      }, 30 * 60_000);
      this.windowsUpdatePollTimer.unref?.();

      this.hostExposurePollTimer = setInterval(() => {
        if (!this.disposed) {
          void this.runHostExposureAudit().catch(() => undefined);
        }
      }, 10 * 60_000);
      this.hostExposurePollTimer.unref?.();

      if (this.pcResourceGuard.getThermalGuardStatus().config.enabled) {
        void this.checkThermalGuardNow().catch(() => undefined);
      }
      this.thermalGuardPollTimer = setInterval(() => {
        if (!this.disposed && this.pcResourceGuard.getThermalGuardStatus().config.enabled) {
          void this.checkThermalGuardNow().catch(() => undefined);
        }
      }, 2 * 60_000);
      this.thermalGuardPollTimer.unref?.();

      if (this.walletSpendCanaryGuard.getState().config.canaryEnabled) {
        void this.walletSpendCanaryGuard
          .verifyCanary()
          .then(() => {
            if (!this.disposed && this.state) {
              this.state.walletSpendCanary = this.walletSpendCanaryGuard.getState();
            }
          })
          .catch(() => undefined);
      }
      this.ransomwareCanaryPollTimer = setInterval(() => {
        if (!this.disposed && this.walletSpendCanaryGuard.getState().config.canaryEnabled) {
          void this.walletSpendCanaryGuard
            .verifyCanary()
            .then(() => {
              if (!this.disposed && this.state) {
                this.state.walletSpendCanary = this.walletSpendCanaryGuard.getState();
              }
            })
            .catch(() => undefined);
        }
      }, 2 * 60_000);
      this.ransomwareCanaryPollTimer.unref?.();

      if (this.pcResourceGuard.getSsdSmartForecastStatus().config.enabled) {
        void this.checkSsdSmartForecastNow().catch(() => undefined);
      }
      this.ssdSmartPollTimer = setInterval(() => {
        if (!this.disposed && this.pcResourceGuard.getSsdSmartForecastStatus().config.enabled) {
          void this.checkSsdSmartForecastNow().catch(() => undefined);
        }
      }, 60 * 60_000);
      this.ssdSmartPollTimer.unref?.();

      if (this.binaryIntegrityGuard.getStatus().config.enabled) {
        void this.verifyBinaryIntegrityNow().catch(() => undefined);
      }
      this.binaryIntegrityPollTimer = setInterval(() => {
        if (!this.disposed && this.binaryIntegrityGuard.getStatus().config.enabled) {
          void this.verifyBinaryIntegrityNow().catch(() => undefined);
        }
      }, 15 * 60_000);
      this.binaryIntegrityPollTimer.unref?.();

      void this.runPeriodicBackupGuardSweep().catch(() => undefined);
      this.backupGuardPollTimer = setInterval(() => {
        if (!this.disposed) {
          void this.runPeriodicBackupGuardSweep().catch(() => undefined);
        }
      }, 60 * 60_000);
      this.backupGuardPollTimer.unref?.();
    }, 1500);
    this.startupProbesTimer.unref?.();
  }

  private async withMainnetTxLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.mainnetTxChain;
    this.mainnetTxChain = prev.then(
      () => next,
      () => next
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private formatFixedDecimalMl(val: number): string {
    return atomsToFixedDecimal(mlToAtomsFloor(val), 6);
  }

  public getWalletLockState(): 'unlocked' | 'locked' | 'unknown' {
    return this.walletLockState;
  }

  private setWalletLockState(next: 'unlocked' | 'locked' | 'unknown'): void {
    this.walletLockState = next;
    if (next === 'locked') {
      this.state.liveDaemonWallet.walletLocked = true;
    } else if (next === 'unlocked') {
      this.state.liveDaemonWallet.walletLocked = false;
    } else {
      // Unknown lock state is tracked separately via walletLockState and treated conservatively
      // in pre-flight checks & write gates (never falsely reported as unlocked).
      this.state.liveDaemonWallet.walletLocked = false;
    }
  }

  private getKnownDaemonHotAddresses(): Set<string> {
    const out = new Set<string>();
    const lw = this.state.liveDaemonWallet;
    for (const addr of lw.accountAddresses || []) {
      const clean = (addr || '').trim().toLowerCase();
      if (clean) out.add(clean);
    }
    if (lw.primaryDepositAddress?.trim()) {
      out.add(lw.primaryDepositAddress.trim().toLowerCase());
    }
    if (lw.delegationOwnerAddress?.trim()) {
      out.add(lw.delegationOwnerAddress.trim().toLowerCase());
    }
    return out;
  }

  private async fetchLiveDaemonHotAddresses(): Promise<Set<string>> {
    const out = this.getKnownDaemonHotAddresses();
    const showRpc = await this.callLocalMintlayerRpc('wallet', 'address_show', {
      account: 0,
      include_change_addresses: true,
    });
    if (showRpc.ok) {
      const liveAddrs = this.extractAddressList(showRpc.result);
      for (const a of liveAddrs) {
        const clean = a.trim().toLowerCase();
        if (clean) out.add(clean);
      }
      if (liveAddrs.length > 0) {
        const merged = new Set(this.state.liveDaemonWallet.accountAddresses || []);
        for (const a of liveAddrs) merged.add(a);
        this.state.liveDaemonWallet.accountAddresses = Array.from(merged);
      }
    }
    return out;
  }

  private persistMainnetPoolsSafe(expectedEpoch?: number): void {
    if (this.state.mode !== 'mainnet') return;
    if (expectedEpoch !== undefined && this.modeEpoch !== expectedEpoch) return;
    this.userDataStore.saveMainnetPools(this.state.pools);
  }

  private getPendingColdDecommFilePath(): string {
    return path.join(this.userDataStore.userDataDir, 'pending-cold-decommission.json');
  }

  private persistPendingColdDecommStore(): void {
    if (!this.userDataStore.isOutsideAppDir) return;
    const filePath = this.getPendingColdDecommFilePath();
    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      items: Array.from(this.pendingColdDecommMeta.values()),
    };
    writeJsonAtomically(filePath, payload, 'pending-cold-decommission');
  }

  private hydratePendingColdDecommStore(): void {
    this.pendingColdDecommMeta.clear();
    this.state.pendingColdDecommissionRequests = {};
    this.state.pendingColdDecommissionRequest = null;
    if (!this.userDataStore.isOutsideAppDir) return;
    try {
      const filePath = this.getPendingColdDecommFilePath();
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { items?: unknown };
      if (!Array.isArray(parsed?.items)) return;
      for (const item of parsed.items) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<PersistedColdDecommMeta>;
        const poolId = String(rec.poolId || '').trim();
        const outputAddress = String(rec.outputAddress || '').trim();
        const unsignedHex = String(rec.unsignedHex || '').trim();
        const broadcastNonce = String(rec.broadcastNonce || '').trim();
        const createdAt = String(rec.createdAt || '').trim() || new Date().toISOString();
        if (
          !validateMintlayerAddress(poolId, ['mpool']).valid ||
          !validateMintlayerAddress(outputAddress, ['mtc']).valid ||
          !/^[0-9a-fA-F]{20,}$/.test(unsignedHex) ||
          !/^[0-9a-f]{64}$/.test(broadcastNonce)
        ) {
          continue;
        }
        const unsignedHexSha256 = crypto
          .createHash('sha256')
          .update(unsignedHex.toLowerCase(), 'utf8')
          .digest('hex');
        if (rec.unsignedHexSha256 && rec.unsignedHexSha256 !== unsignedHexSha256) {
          continue;
        }
        const callbackUrl = typeof rec.callbackUrl === 'string' && rec.callbackUrl.trim()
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
        const meta: PersistedColdDecommMeta = {
          poolId,
          poolLabel,
          outputAddress,
          unsignedHex,
          unsignedHexSha256,
          broadcastNonce,
          callbackUrl,
          deepLinkUri,
          createdAt,
        };
        this.pendingColdDecommMeta.set(poolId, meta);
        this.state.pendingColdDecommissionRequests[poolId] = {
          poolId,
          poolLabel,
          outputAddress,
          unsignedHex,
          deepLinkUri,
          deepLinkQrDataUrl: null,
          createdAt,
        };
      }
      this.syncLegacyPendingColdDecommissionPointer();
      // Lazily populate QR data URLs in background for restored requests
      for (const meta of this.pendingColdDecommMeta.values()) {
        void renderQrDataUrlSafe(meta.deepLinkUri).then((qr) => {
          const cur = this.state.pendingColdDecommissionRequests[meta.poolId];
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

  private resolveCompanionBroadcastCallbackUrl(explicitCallbackUrl?: string): string | undefined {
    const raw =
      (explicitCallbackUrl && explicitCallbackUrl.trim()) ||
      (this.companionCallbackBaseUrlResolver?.() || '').trim();
    if (!raw) return undefined;
    const normalized = raw.replace(/\/+$/, '');
    if (normalized.endsWith('/api/poolops/v1/cold-decommission/broadcast')) {
      return normalized;
    }
    return `${normalized}/api/poolops/v1/cold-decommission/broadcast`;
  }

  public setCompanionCallbackBaseUrlResolver(
    resolver: (() => string | null | undefined) | null
  ): void {
    this.companionCallbackBaseUrlResolver = resolver;
  }

  public setOperationalEventPublisher(
    publisher:
      | ((ev: Omit<PoolOpsSseEventV1, 'schema_version' | 'event_id' | 'timestamp_ms'>) => void)
      | null
  ): void {
    this.operationalEventPublisher = publisher;
  }

  public setMaintenanceWindowProvider(
    provider: (() => PersistedMaintenanceWindow | null) | null
  ): void {
    this.maintenanceWindowProvider = provider;
  }

  private getActiveChainDataDir(): string {
    const raw = (this.configUpdateEngine?.getState()?.dataDirPath || '').trim();
    if (raw) {
      if (process.platform === 'win32' && /%LOCALAPPDATA%/i.test(raw)) {
        const localAppData =
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        return path.resolve(raw.replace(/%LOCALAPPDATA%/gi, localAppData));
      }
      if (!raw.includes('%')) {
        return path.resolve(raw);
      }
    }
    return path.resolve(path.dirname(this.userDataStore.userDataDir), 'mainnet-ssd');
  }

  private emitOperationalAlertAndSse(opts: {
    eventType: PoolOpsSseEventType;
    severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';
    title: string;
    message: string;
    urgent?: boolean;
    previousValue?: number | null;
    newValue?: number | null;
  }): void {
    try {
      this.operationalEventPublisher?.({
        event_type: opts.eventType,
        severity: opts.severity,
        pool_id: '',
        wallet_address: '',
        delegation_id: '',
        tx_hash: '',
        direction: '',
        amount_ml: 0,
        previous_value: opts.previousValue ?? null,
        new_value: opts.newValue ?? null,
        title: opts.title,
        message: opts.message,
      });
    } catch {
      // Non-fatal SSE broadcast failure
    }
    void this.alertNotifier
      .dispatchAlert({
        eventType: opts.eventType,
        severity: opts.severity,
        title: opts.title,
        message: opts.message,
        urgent: opts.urgent ?? opts.severity === 'CRITICAL',
        timestampIso: new Date().toISOString(),
      })
      .catch(() => undefined);
  }

  private async executeSecurityGuardAutoLock(
    trigger: 'unexpected_wallet_spend' | 'ransomware_canary_tripped',
    reason: string
  ): Promise<void> {
    if (!this.state) return;
    const label =
      trigger === 'unexpected_wallet_spend'
        ? 'Unexpected Wallet Spend Guard'
        : 'Ransomware Canary Guard';

    if (this.state.mode !== 'mainnet') {
      this.appendLog(
        'security',
        `${label} auto-lock requested (Simulation Mode — no live Mainnet RPC executed)`,
        reason,
        'critical'
      );
      return;
    }

    await this.withMainnetTxLock(async () => {
      if (!this.state || this.state.mode !== 'mainnet') return;
      let stakingStopped = false;
      let walletLocked = false;
      const errors: string[] = [];

      try {
        const stopRpc = await this.callLocalMintlayerRpc(
          'wallet',
          'staking_stop',
          { account: 0 },
          4_000
        );
        if (stopRpc.ok) {
          stakingStopped = true;
        } else {
          errors.push(`staking_stop: ${stopRpc.error || 'RPC failed'}`);
        }
      } catch (err) {
        errors.push(`staking_stop: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        const lockRpc = await this.callLocalMintlayerRpc(
          'wallet',
          'wallet_lock_private_keys',
          [],
          4_000
        );
        if (lockRpc.ok) {
          walletLocked = true;
        } else {
          errors.push(`wallet_lock_private_keys: ${lockRpc.error || 'RPC failed'}`);
        }
      } catch (err) {
        errors.push(
          `wallet_lock_private_keys: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      this.operatorPausedMainnetStaking = true;
      if (stakingStopped) {
        this.state.liveDaemonWallet.stakingStatus = 'paused';
      }
      if (walletLocked) {
        this.setWalletLockState('locked');
      }

      let pausedCount = 0;
      for (const p of this.state.pools) {
        if (p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD') {
          p.state = 'PAUSED_MAINTENANCE';
          pausedCount += 1;
        }
      }
      this.persistMainnetPoolsSafe();
      this.appendLog(
        'security',
        `${label} executed emergency Mainnet auto-lock (${pausedCount} pool(s) paused)`,
        `${reason} | staking_stop=${stakingStopped} · wallet_lock_private_keys=${walletLocked}${errors.length > 0 ? ` · errors: ${errors.join('; ')}` : ''}`,
        'critical',
        walletLocked ? 'wallet_lock_private_keys' : 'staking_stop'
      );
      this.recomputeDerivedState();
    });
  }

  private async awaitMainnetTxMutexWithTimeout(timeoutMs = 5_000): Promise<{ drained: boolean }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const drained = await Promise.race<boolean>([
        this.mainnetTxChain.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(100, timeoutMs));
          timer.unref?.();
        }),
      ]);
      return { drained };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private async probeLiveNodePeerCount(): Promise<{
    ok: boolean;
    peerCount?: number | null;
    error?: string | null;
  }> {
    if (!this.state || this.state.mode !== 'mainnet') {
      return {
        ok: true,
        peerCount: this.state?.watchdogStatus?.peerCount ?? 14,
      };
    }
    const rpc = await this.callLocalMintlayerRpc('node', 'p2p_get_peer_count', [], 4_000);
    if (rpc.ok && typeof rpc.result === 'number' && Number.isFinite(rpc.result)) {
      const count = Math.max(0, Math.round(rpc.result));
      this.state.watchdogStatus.peerCount = count;
      this.peerCountStaleFromRpc = false;
      this.peerCountRpcError = null;
      return { ok: true, peerCount: count };
    }
    this.peerCountStaleFromRpc = true;
    this.peerCountRpcError =
      rpc.error || 'p2p_get_peer_count RPC failed on 127.0.0.1 — peer count may be stale.';
    if (!this.nodeDaemonReachable) {
      this.state.watchdogStatus.peerCount = 0;
    }
    return {
      ok: false,
      peerCount: null,
      error: this.peerCountRpcError,
    };
  }

  private syncWatchdogDerivedStatus(): void {
    if (!this.state) return;
    const wcfg = this.state.watchdogConfig;
    const ws = this.state.watchdogStatus;
    const vpnCfg = this.vpnNetworkGuard.getConfig();
    const vpnStatus = this.vpnNetworkGuard.getStatus();

    ws.vpnGuard = vpnStatus;
    ws.desktopPowerBlockerActive = this.desktopRuntimeTelemetry.powerBlockerActive;
    ws.desktopOpenAtLogin = this.desktopRuntimeTelemetry.openAtLogin;
    ws.desktopTrayActive = this.desktopRuntimeTelemetry.trayActive;

    // 1. Honest PC Watchdog enforcement status (H12) — never hardcoded 'protected' from toggles alone
    if (!(this.state.mode === 'simulation' && this.activeWatchdogSimDrill.reboot)) {
      const wantsAutoResume = wcfg.autoResumeAfterReboot;
      const wantsKeepAwake = wcfg.keepPcAwakeWhileStaking;
      if (!wantsAutoResume && !wantsKeepAwake) {
        ws.pcWatchdogState = 'disabled';
        ws.pcWatchdogTip =
          'Auto-Resume on login and Keep PC Awake sleep guard are both turned off.';
      } else if (this.desktopRuntimeTelemetry.updatedAt !== null) {
        const autoResumeOk = !wantsAutoResume || this.desktopRuntimeTelemetry.openAtLogin === true;
        const sleepGuardOk =
          !wantsKeepAwake || this.desktopRuntimeTelemetry.powerBlockerActive === true;
        if (wantsAutoResume && wantsKeepAwake && autoResumeOk && sleepGuardOk) {
          ws.pcWatchdogState = 'protected';
          ws.pcWatchdogTip =
            'Desktop runtime confirmed: Keep-Awake powerSaveBlocker is active and Windows login auto-start is registered.';
        } else if (
          (wantsAutoResume && this.desktopRuntimeTelemetry.openAtLogin === true) ||
          (wantsKeepAwake && this.desktopRuntimeTelemetry.powerBlockerActive === true)
        ) {
          ws.pcWatchdogState = 'partial';
          const parts: string[] = [];
          parts.push(
            this.desktopRuntimeTelemetry.powerBlockerActive === true
              ? 'Keep-Awake powerSaveBlocker active'
              : wantsKeepAwake
                ? 'Keep-Awake idle (paused or awaiting active staking)'
                : 'Keep-Awake OFF'
          );
          parts.push(
            this.desktopRuntimeTelemetry.openAtLogin === true
              ? 'Windows login auto-start active'
              : wantsAutoResume
                ? 'Windows login auto-start not registered (requires packaged desktop app)'
                : 'Login auto-start OFF'
          );
          ws.pcWatchdogTip = parts.join(' · ');
        } else {
          ws.pcWatchdogState = 'unverified';
          ws.pcWatchdogTip =
            'Desktop runtime reported sleep-guard and login auto-start are not currently active (packaged Windows desktop app & active staking required for enforcement).';
        }
      } else if (wantsAutoResume && wantsKeepAwake) {
        ws.pcWatchdogState = 'unverified';
        ws.pcWatchdogTip =
          'Preferences enabled, awaiting live Windows Desktop runtime confirmation (powerSaveBlocker & login auto-start require the packaged Electron desktop app).';
      } else {
        ws.pcWatchdogState = 'partial';
        ws.pcWatchdogTip =
          'Only one of Auto-Resume / Keep PC Awake is enabled, and live desktop OS enforcement has not yet been confirmed.';
      }
    }

    // 2. Honest VPN Link State (C1, H12) — derived from real VpnNetworkGuard probes, never hardcoded 'stable'
    if (!(this.state.mode === 'simulation' && this.activeWatchdogSimDrill.vpn)) {
      const vpnMonitoringOn = Boolean(wcfg.vpnDropGuard ?? wcfg.expressVpnDropGuard);
      if (!vpnMonitoringOn && !vpnCfg.requireVpnForStaking) {
        ws.vpnLinkState = 'disabled';
        ws.vpnLinkTip =
          'VPN Drop Guard is disabled — enable VPN Guard or probe your adapter to monitor VPN tunnel coherence.';
      } else {
        ws.vpnLinkState = vpnStatus.vpnLinkState;
        if (vpnStatus.vpnLinkState === 'detected') {
          const adapterLabel = vpnStatus.vendorHint || vpnStatus.adapterName || 'Active VPN';
          const routeLabel =
            vpnStatus.defaultRouteUsesVpn === true
              ? 'default route via VPN'
              : vpnStatus.defaultRouteUsesVpn === false
                ? 'split-tunnel route'
                : 'route unverified';
          ws.vpnLinkTip = `VPN tunnel detected (${adapterLabel} · ${routeLabel}). Local RPC bound to 127.0.0.1 · ${ws.peerCount} peers.`;
        } else if (vpnStatus.vpnLinkState === 'split_tunnel_leak') {
          ws.vpnLinkTip =
            vpnStatus.summary ||
            'Split-tunnel leak detected: node-daemon.exe outbound sockets are bypassing the VPN tunnel.';
        } else if (vpnStatus.vpnLinkState === 'not_detected') {
          ws.vpnLinkTip = `${vpnStatus.summary || 'No active VPN tunnel adapter detected.'} Local RPC remains bound to 127.0.0.1.`;
        } else {
          ws.vpnLinkTip =
            vpnStatus.summary ||
            'VPN tunnel status unverified — click Probe VPN Now to inspect active Windows network adapters.';
        }
      }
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
    const cleanPoolId = (poolId || '').trim();
    const poolCheck = validateMintlayerAddress(cleanPoolId, ['mpool']);
    if (!poolCheck.valid) {
      return {
        ok: false,
        error: `Invalid Pool ID (mpool1...): ${poolCheck.error}`,
      };
    }
    const meta = this.pendingColdDecommMeta.get(cleanPoolId);
    const pendingReq = this.state.pendingColdDecommissionRequests[cleanPoolId];
    if (!meta || !pendingReq) {
      return {
        ok: false,
        error: `No active pending cold-decommission request exists for pool ${cleanPoolId}.`,
      };
    }
    const resolvedCb = this.resolveCompanionBroadcastCallbackUrl(callbackUrl);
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
  }

  private async checkPendingTxStatus(
    txId: string
  ): Promise<'confirmed' | 'mempool' | 'not_found' | 'unknown'> {
    const cleanTx = (txId || '').trim();
    if (!cleanTx || cleanTx.startsWith('pending-harvest-')) {
      return 'unknown';
    }
    const txRpc = await this.callLocalMintlayerRpc('wallet', 'transaction_get', {
      account: 0,
      transaction_id: cleanTx,
    });
    if (txRpc.ok && txRpc.result && typeof txRpc.result === 'object') {
      const rec = txRpc.result as Record<string, unknown>;
      const stateStr = String(rec.state ?? rec.status ?? '').toLowerCase();
      const confirmations = parseApiV2Confirmations(rec.confirmations) ?? 0;
      const blockHeight = Number(rec.block_height ?? rec.blockHeight ?? 0);
      if (
        stateStr.includes('confirmed') ||
        (Number.isFinite(confirmations) && confirmations > 0) ||
        (Number.isFinite(blockHeight) && blockHeight > 0)
      ) {
        return 'confirmed';
      }
      if (
        stateStr.includes('mempool') ||
        stateStr.includes('unconfirmed') ||
        stateStr.includes('in_mempool') ||
        stateStr.includes('pending')
      ) {
        return 'mempool';
      }
      if (
        stateStr.includes('abandoned') ||
        stateStr.includes('conflicted') ||
        stateStr.includes('inactive') ||
        stateStr.includes('evicted')
      ) {
        return 'not_found';
      }
      return 'mempool';
    }

    const errLower = (txRpc.error || '').toLowerCase();
    const daemonExplicitlyNotFound =
      !txRpc.ok &&
      (errLower.includes('not found') ||
        errLower.includes('does not exist') ||
        errLower.includes('unknown transaction') ||
        errLower.includes('no such transaction')) &&
      !errLower.includes('method not found');

    // Cross-check Mainnet indexer before concluding a transaction was evicted
    const idxRes = await probeMainnetTransactionIndexer(cleanTx);
    if (idxRes.status === 'confirmed') return 'confirmed';
    if (idxRes.status === 'mempool') return 'mempool';
    if (idxRes.status === 'not_found') {
      return 'not_found';
    }
    // If daemon explicitly confirmed transaction is absent from wallet/mempool AND indexer is offline,
    // fail closed ('unknown') unless daemon explicitly returned abandoned/not-found for a real tx.
    return daemonExplicitlyNotFound ? 'not_found' : 'unknown';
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

    // Optional daemon-assisted inspection if supported by local wallet-rpc-daemon
    let daemonInspectVerified = false;
    const inspectRpc = await this.callLocalMintlayerRpc('wallet', 'transaction_inspect', {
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
      if (singleDest) inspectedOutputs.push(singleDest);
      if (Array.isArray(rec.outputs)) {
        for (const out of rec.outputs) {
          if (typeof out === 'string' && out.trim()) {
            inspectedOutputs.push(out.trim());
          } else if (out && typeof out === 'object') {
            const oRec = out as Record<string, unknown>;
            const addr = String(
              oRec.destination ?? oRec.address ?? oRec.output_address ?? ''
            ).trim();
            if (addr) inspectedOutputs.push(addr);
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
      if (inspectedPoolId === pending.poolId && inspectedOutputs.length > 0) {
        daemonInspectVerified = true;
      }
    }

    if (daemonInspectVerified) {
      return { ok: true };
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

    // Fallback for non-0x4001 payloads: require BOTH anchored destination PKH match AND core transaction body match
    // (never accept a transaction solely because it mentions the destination address).
    const signedHasDest = Boolean(destCoreHex && signedLower.includes(destCoreHex));
    if (destCoreHex && !signedHasDest) {
      return {
        ok: false,
        error: `Signed transaction output does not match anchored Cold Decommission address ${pending.outputAddress}. Broadcast aborted and pending request preserved.`,
      };
    }

    const corePrefix = unsignedLower.startsWith('00')
      ? unsignedLower.slice(2, Math.min(unsignedLower.length, 82))
      : unsignedLower.slice(0, Math.min(unsignedLower.length, 80));
    const matchesBody =
      corePrefix.length >= 32 &&
      (signedLower.startsWith(corePrefix) ||
        (signedLower.slice(0, 2) !== '40' && signedLower.slice(2).startsWith(corePrefix)));

    if (!matchesBody || signedLower.length <= corePrefix.length + 4) {
      return {
        ok: false,
        error: `Signed transaction payload does not match pending unsigned Cold Decommission PTX for ${pending.poolId}. Broadcast aborted and pending request preserved.`,
      };
    }
    return { ok: true };
  }

  private async executeDeferredSelfDelegationSweepForPool(
    pool: StakingPool,
    reasonPrefix = 'Post-decommission'
  ): Promise<boolean> {
    if (this.state.mode !== 'mainnet') return false;
    const hasSelfDelegation =
      pool.selfDelegation.enabled &&
      Boolean(pool.selfDelegation.delegationId) &&
      (pool.selfDelegation.stakedMl > 0 || pool.selfDelegation.pendingRewardsMl > 0);
    if (!hasSelfDelegation || !pool.selfDelegation.delegationId) {
      this.deferredSelfDelegationSweepPoolIds.delete(pool.poolAddress);
      return false;
    }

    const delgCheck = validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']);
    if (!delgCheck.valid) {
      this.appendLog(
        'rpc',
        `Deferred self-delegation sweep skipped for ${pool.label} — invalid delegation ID`,
        delgCheck.error || 'Delegation ID failed strict mdelg1... Bech32m validation.',
        'warning',
        'staking_sweep_delegation',
        pool.id
      );
      return false;
    }

    const mainDest = this.state.vault.mainWalletDepositAddress.trim();
    const mainCheck = validateMintlayerAddress(mainDest, ['mtc']);
    if (!mainCheck.valid) {
      this.appendLog(
        'rpc',
        `Deferred self-delegation sweep skipped for ${pool.label} — invalid Main Wallet address`,
        mainCheck.error || 'Main Wallet destination is invalid.',
        'warning',
        'staking_sweep_delegation',
        pool.id
      );
      return false;
    }

    const sweepRpc = await this.callLocalMintlayerRpc('wallet', 'staking_sweep_delegation', {
      account: 0,
      destination_address: mainDest,
      delegation_id: pool.selfDelegation.delegationId,
      options: {},
    });
    if (!sweepRpc.ok) {
      this.appendLog(
        'rpc',
        `Deferred Live Mainnet staking_sweep_delegation failed for ${pool.label}`,
        sweepRpc.error || 'Local daemon error.',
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
    const actualSweepFeeMl = await this.resolveActualMainnetTxFeeMl(sweepRpc.result, sweepTxId);
    if (actualSweepFeeMl > 0) {
      this.walletSpendCanaryGuard.recordKnownOutboundSpend(
        actualSweepFeeMl,
        `staking_sweep_delegation fee (${pool.label})`,
        sweepTxId || null
      );
    }
    const pendingRewardsAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
    const pendingRewards = atomsToMlNumberFloor(pendingRewardsAtoms, 6);
    const sweptSelf = atomsToMlNumberFloor(
      mlToAtomsFloor(pool.selfDelegation.stakedMl) + pendingRewardsAtoms,
      6
    );
    pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
      mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + pendingRewardsAtoms,
      6
    );
    if (pendingRewards > 0) {
      this.state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
        mlToAtomsFloor(this.state.rewardStrategy.totalSweptToMainWalletMl) + pendingRewardsAtoms,
        6
      );
      this.recordTaxEvent(
        'reward_harvest',
        pool.label,
        pendingRewards,
        actualSweepFeeMl,
        mainDest,
        `${reasonPrefix} self-delegation reward sweep for ${pool.label}`,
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
    this.deferredSelfDelegationSweepPoolIds.delete(pool.poolAddress);
    this.mainnetIndexerCache.delete(pool.poolAddress);
    this.recalcPoolMetrics(pool);
    this.persistMainnetPoolsSafe();
    this.appendLog(
      'rpc',
      `${reasonPrefix} swept self-delegation (${sweptSelf} ML) for ${pool.label}`,
      `Executed staking_sweep_delegation (${pool.selfDelegation.delegationId}) -> ${mainDest}${sweepTxId ? ` (tx ${sweepTxId})` : ''}.`,
      'success',
      'staking_sweep_delegation',
      pool.id
    );
    return true;
  }

  private formatMarginPerThousandPct(pct: number): string {
    const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    const roundedTenth = Math.round(clamped * 10) / 10;
    return `${roundedTenth}%`;
  }

  private syncLegacyPendingColdDecommissionPointer(): void {
    const entries = Object.values(this.state.pendingColdDecommissionRequests);
    if (entries.length === 0) {
      this.state.pendingColdDecommissionRequest = null;
      return;
    }
    entries.sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
    this.state.pendingColdDecommissionRequest = entries[0];
  }

  private getEffectiveMainWalletForDisplay(): string {
    if (this.state.vault.mainWalletDepositAddress.trim()) {
      return this.state.vault.mainWalletDepositAddress.trim();
    }
    return this.state.mode === 'simulation'
      ? SIM_DEMO_MAIN_WALLET
      : '(Not configured yet)';
  }

  private getEffectiveColdAddressForPool(): string {
    if (this.state.vault.coldDecommissionAddress.trim()) {
      return this.state.vault.coldDecommissionAddress.trim();
    }
    return this.state.mode === 'simulation'
      ? SIM_DEMO_COLD_ADDRESS
      : '(Not configured yet)';
  }

  private getActiveBlockHeight(): number {
    if (this.state.mode === 'mainnet') {
      const liveHeight =
        this.state.benchmark.liveChainHeight ??
        this.state.configSync.indexer.liveChainHeight ??
        this.state.sharedNodeDaemon.chainHeight;
      if (typeof liveHeight === 'number' && Number.isFinite(liveHeight) && liveHeight > 0) {
        return Math.round(liveHeight);
      }
      return 0;
    }
    return this.state.simBlockHeight;
  }

  private formatShortAddress(addr: string): string {
    if (!addr || addr.length < 18) return addr || 'Not set';
    return `${addr.slice(0, 12)}…${addr.slice(-6)}`;
  }

  private async resolveActualMainnetTxFeeMl(
    rpcResult: unknown,
    txId?: string | null
  ): Promise<number> {
    const directFee = extractRpcTransactionFeeMl(rpcResult);
    if (directFee !== null) {
      return directFee;
    }
    const cleanTx = (txId || '').trim();
    if (/^[0-9a-f]{64}$/i.test(cleanTx)) {
      const txRpc = await this.callLocalMintlayerRpc('wallet', 'transaction_get', {
        account: 0,
        transaction_id: cleanTx,
      });
      if (txRpc.ok) {
        const receiptFee = extractRpcTransactionFeeMl(txRpc.result);
        if (receiptFee !== null) {
          return receiptFee;
        }
      }
    }
    // Never fabricate a hardcoded fee constant on Mainnet when daemon/receipt did not report a fee
    return 0;
  }

  private recordTaxEvent(
    eventType: import('../shared/types.ts').TaxEventType | 'delegation_stake',
    poolLabel: string,
    mlAmount: number,
    feeMl: number,
    destinationAddress: string,
    notes: string,
    txHash?: string
  ): void {
    const isMainnet = this.state.mode === 'mainnet';
    const price = this.state.rewardStrategy.effectiveMlUsdPrice;
    const cleanMl = atomsToMlNumberFloor(mlToAtomsFloor(mlAmount), 6);
    const cleanFeeMl = atomsToMlNumberFloor(mlToAtomsFloor(feeMl), 6);
    const rawTx = typeof txHash === 'string' ? txHash.trim() : '';
    const sanitizedMainnetTx = rawTx && !rawTx.startsWith('pending-harvest-') ? rawTx : '';
    // NEVER fabricate fake txHash values in Mainnet mode; only simulation mode synthesizes placeholder hashes
    const finalTxHash = isMainnet
      ? sanitizedMainnetTx
      : rawTx || generateRealisticTxHash(`${eventType}:${poolLabel}:${cleanMl}`);
    const entry: import('../shared/types.ts').TaxLedgerEvent = {
      id: `tax-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      eventType: eventType as unknown as import('../shared/types.ts').TaxEventType,
      poolLabel,
      mlAmount: cleanMl,
      unit: isMainnet ? 'ML' : 'simML',
      usdPriceAtEvent: Number(price.toFixed(4)),
      usdValueAtEvent: Number((cleanMl * price).toFixed(2)),
      feeMl: cleanFeeMl,
      destinationAddress,
      txHash: finalTxHash,
      blockHeight: this.getActiveBlockHeight(),
      notes,
    };
    if (isMainnet) {
      this.userDataStore.appendTaxLedgerEvents([entry as unknown as Record<string, unknown>]);
    }
    this.state.taxLedger.unshift(entry);
    if (this.state.taxLedger.length > 500) {
      this.state.taxLedger.length = 500;
    }
  }

  private buildPoolWalletRegistrySnapshot(): PoolWalletRegistryState {
    const isLive = this.state.mode === 'mainnet';
    const opSource: 'simulated' | 'live_wallet_rpc' = isLive ? 'live_wallet_rpc' : 'simulated';
    const pubs = this.vaultCrypto.getPublicAddresses();
    const isolation = this.userDataStore.getStorageIsolationInfo();
    const mainAddr = this.getEffectiveMainWalletForDisplay();
    const coldAddr = this.getEffectiveColdAddressForPool();
    const liveWallet = this.state.liveDaemonWallet;
    const hotAddressForRegistry = isLive
      ? liveWallet.primaryDepositAddress || 'Open or create hot wallet in wallet-rpc-daemon'
      : pubs.hotStaking;
    const delgOwnerForRegistry = isLive
      ? liveWallet.delegationOwnerAddress ||
        liveWallet.primaryDepositAddress ||
        'Open or create hot wallet in wallet-rpc-daemon'
      : pubs.delegationWithdrawal;
    const hotMask = isLive
      ? liveWallet.walletOpen
        ? `DAEMON-WALLET:${(liveWallet.walletId || 'OPEN').slice(0, 12)}`
        : 'WALLET-RPC-DAEMON (NOT LOADED)'
      : this.vaultCrypto.getMaskedKeyFingerprint('hot_staking');
    const delgMask = isLive
      ? liveWallet.walletOpen
        ? 'DAEMON-ACCOUNT-0 (AUTO-HARVEST SIGNER)'
        : 'WALLET-RPC-DAEMON (NOT LOADED)'
      : this.vaultCrypto.getMaskedKeyFingerprint('delegation_withdrawal');
    const coldMask = this.vaultCrypto.getMaskedKeyFingerprint('cold_decommission');
    const encLabel = this.vaultCrypto.getEncryptionBackendLabel();
    const now = new Date().toISOString();

    return {
      executionMode: opSource,
      executionBadgeLabel: isLive
        ? `LIVE wallet-rpc-daemon (${this.state.sharedNodeDaemon.walletRpcBindAddress})`
        : 'SIMULATED (Local Sandbox — No Real wallet-rpc-daemon Calls)',
      executionExplanation: isLive
        ? `Live Mainnet mode routes staking, funding, and reward harvesting strictly through your local 127.0.0.1 wallet-rpc-daemon (${liveWallet.managedWalletPath}). Never send real ML to simulated sandbox addresses.`
        : 'Simulation mode runs completely offline with synthetic simML balances and clearly labeled fictional demo addresses so zero real Mainnet funds are touched.',
      storageDisplayPath: `${isolation.windowsDisplayPath}pool-wallet-registry.json`,
      vaultFileDisplayPath: `${isolation.windowsDisplayPath}vault.mlvault`,
      vaultProtectionLabel: encLabel,
      dpapiActive: this.vaultCrypto.isDpapiActive(),
      rawPrivateKeysMasked: true,
      lastSyncedAt: now,
      wallets: [
        {
          id: 'reg-wallet-hot',
          role: 'hot_staking',
          label: isLive ? 'PC Hot Staking Wallet (wallet-rpc-daemon)' : 'Hot Staking Key (Simulated)',
          publicAddress: hotAddressForRegistry,
          maskedKeyRef: hotMask,
          storageLocation: isLive ? liveWallet.managedWalletPath : `${isolation.windowsDisplayPath}vault.mlvault`,
          encryptionStatus: isLive
            ? liveWallet.walletOpen
              ? liveWallet.walletLocked || this.walletLockState === 'locked'
                ? 'wallet-rpc-daemon Encrypted (Locked)'
                : this.walletLockState === 'unlocked'
                  ? 'wallet-rpc-daemon Active (Unlocked)'
                  : 'wallet-rpc-daemon Open (Lock Status Unverified)'
              : 'wallet-rpc-daemon Not Loaded'
            : encLabel,
          operationSource: opSource,
        },
        {
          id: 'reg-wallet-delg',
          role: 'delegation_withdrawal',
          label: isLive ? 'Self-Delegation Owner (PC Auto-Harvester)' : 'Delegation Withdrawal Key (Simulated)',
          publicAddress: delgOwnerForRegistry,
          maskedKeyRef: delgMask,
          storageLocation: isLive ? liveWallet.managedWalletPath : `${isolation.windowsDisplayPath}vault.mlvault`,
          encryptionStatus: isLive ? 'Owned by PC wallet-rpc-daemon Account 0; Payouts Sweep to Main Wallet' : encLabel,
          operationSource: opSource,
        },
        {
          id: 'reg-wallet-main',
          role: 'main_harvest',
          label: 'Main Wallet Deposit Destination',
          publicAddress: mainAddr,
          maskedKeyRef: 'EXTERNAL DESTINATION (NO LOCAL PRIVATE KEY)',
          storageLocation: `${isolation.windowsDisplayPath}user-profile.json`,
          encryptionStatus: 'Public Bech32m Address Only',
          operationSource: opSource,
        },
        {
          id: 'reg-wallet-cold',
          role: 'cold_decommission',
          label: 'Cold Decommission Wallet (Pledge Recovery)',
          publicAddress: coldAddr,
          maskedKeyRef: coldMask,
          storageLocation: `${isolation.windowsDisplayPath}user-profile.json`,
          encryptionStatus: 'External Cold Storage (Zero Local Private Key)',
          operationSource: opSource,
        },
      ],
      pools: this.state.pools.map((p) => ({
        poolId: p.id,
        label: p.label,
        poolAddress: p.poolAddress,
        status: p.state,
        pledgeMl: p.pledgeMl,
        selfDelegationMl: p.selfDelegation.stakedMl,
        externalDelegatedMl: p.externalDelegatedMl,
        totalStakeMl: p.totalStakeMl,
        coldDecommissionAddress: p.coldDecommissionAddress,
        delegationId: p.selfDelegation.delegationId,
        maskedSigningKeyRef: hotMask,
        operationSource: opSource,
        lastUpdatedAt: p.lastUpdatedAt,
      })),
    };
  }

  private getSsdSmartLogDirs(): Array<{ dirPath: string; locationLabel: string }> {
    const managedRoot = this.configUpdateEngine.getManagedRoot();
    const dirs: Array<{ dirPath: string; locationLabel: string }> = [
      { dirPath: this.userDataStore.userDataDir, locationLabel: 'User Data Directory' },
      { dirPath: managedRoot, locationLabel: 'Managed Runtime Root' },
      { dirPath: path.join(managedRoot, 'logs'), locationLabel: 'Managed Runtime Logs' },
    ];
    return dirs;
  }

  private collectBackupGuardPortfolioContext(): {
    activePoolCount: number;
    coldAddresses: string[];
  } {
    const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const addrSet = new Set<string>();
    const mainAddr = this.state.vault.mainWalletDepositAddress.trim();
    const coldAddr = this.state.vault.coldDecommissionAddress.trim();
    if (mainAddr && mainAddr !== SIM_DEMO_MAIN_WALLET) {
      addrSet.add(mainAddr);
    }
    if (coldAddr && coldAddr !== SIM_DEMO_COLD_ADDRESS) {
      addrSet.add(coldAddr);
    }
    for (const pool of activePools) {
      const poolCold = (pool.coldDecommissionAddress || '').trim();
      if (poolCold && poolCold !== SIM_DEMO_COLD_ADDRESS && poolCold !== SIM_DEMO_MAIN_WALLET) {
        addrSet.add(poolCold);
      }
    }
    return {
      activePoolCount: activePools.length,
      coldAddresses: Array.from(addrSet),
    };
  }

  private async runPeriodicBackupGuardSweep(): Promise<void> {
    if (this.disposed || !this.state) return;
    const ctx = this.collectBackupGuardPortfolioContext();
    this.backupGuard.updateLivePortfolioContext(ctx.activePoolCount, ctx.coldAddresses);
    const cfg = this.backupGuard.exportPersistedConfig();
    if (cfg.scheduledIntegrityCheckEnabled) {
      await this.backupGuard.runScheduledIntegrityCheckIfDue().catch(() => undefined);
    }
    if (cfg.cloudSyncScanEnabled) {
      await this.backupGuard.scanCloudSyncExposure().catch(() => undefined);
    }
    if (cfg.configSnapshotsEnabled && this.backupGuard.listConfigSnapshots().length === 0) {
      await this.createBackupConfigSnapshotNow({ force: false }).catch(() => undefined);
    }
    if (!this.disposed && this.state) {
      this.state.backupGuard = this.backupGuard.getStatus();
    }
  }

  private buildPersistedUserProfilePayload(): PersistedUserProfile {
    const now = new Date().toISOString();
    const rs = this.state.rewardStrategy;
    const cfg = this.state.globalConfig;
    return {
      schemaVersion: 1,
      updatedAt: now,
      mainWalletDepositAddress: this.state.vault.mainWalletDepositAddress,
      coldDecommissionAddress: this.state.vault.coldDecommissionAddress,
      backupExported: this.state.vault.backupExported,
      spotCheckVerified: this.state.vault.spotCheckVerified,
      spotCheckVaultChecksum: this.state.vault.spotCheckVerified
        ? this.vaultCrypto.getVaultChecksum()
        : undefined,
      rewardStrategyMode: rs.mode,
      maxPoolCap: rs.maxPoolCap,
      sweepThresholdMl: rs.sweepThresholdMl,
      harvestThresholdMl: rs.harvestThresholdMl,
      harvestPreset: rs.harvestPreset,
      harvestCustomUsdAnchor: rs.harvestCustomUsdAnchor,
      customLaunchThresholdMl: rs.customLaunchThresholdMl,
      launchSelfDelegationMl: rs.launchSelfDelegationMl,
      launchPreset: rs.launchPreset,
      launchSelfCustomUsdAnchor: rs.launchSelfCustomUsdAnchor,
      launchBehavior: rs.launchBehavior,
      autoAdjustWithPrice: rs.autoAdjustWithPrice,
      manualBaseMlUsdPrice: rs.priceFeedStatus === 'manual' ? rs.baseMlUsdPrice : null,
      globalConfigDefaults: {
        defaultPledgeMl: cfg.defaultPledgeMl,
        defaultSelfDelegationMl: cfg.defaultSelfDelegationMl,
        defaultCostPerBlockMl: cfg.defaultCostPerBlockMl,
        defaultMarginRatioPct: cfg.defaultMarginRatioPct,
        defaultOversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
        defaultHoldPolicy: cfg.defaultHoldPolicy,
        targetMonthlyProfitMl: cfg.targetMonthlyProfitMl,
      },
      watchdogConfig: this.state.watchdogConfig,
      resourceGuardConfig: this.pcResourceGuard.getState().config,
      safeguards: this.safeguards.exportPersistedConfig(),
      authMode: this.startupController.getAuthMode(),
      autoRollbackOnFailure: this.fullStackUpdateEngine.exportPersistedPrefs().autoRollbackOnFailure,
      autoInstallEnabled: this.fullStackUpdateEngine.exportPersistedPrefs().autoInstallEnabled,
      vpnGuard: this.vpnNetworkGuard.exportPersistedConfig(),
      alertNotifier: (() => {
        const { configuredSecretSaved: _omit, ...nonSecret } =
          this.alertNotifier.exportPersistedConfig();
        return {
          enabled: nonSecret.enabled === true,
          provider: nonSecret.provider ?? 'none',
          telegramChatId: nonSecret.telegramChatId || undefined,
          cooldownSeconds: nonSecret.cooldownSeconds ?? 300,
          respectQuietHours: nonSecret.respectQuietHours !== false,
          urgentOverrideQuietHours: nonSecret.urgentOverrideQuietHours !== false,
          redactAddressesAndBalances: nonSecret.redactAddressesAndBalances !== false,
          subscribedEvents: Array.isArray(nonSecret.subscribedEvents)
            ? [...nonSecret.subscribedEvents]
            : [],
        };
      })(),
      hudSecurity: { ...this.hudSecurityConfig },
      upsPower: this.pcResourceGuard.exportUpsPowerConfig(),
      thermalGuard: this.pcResourceGuard.exportThermalGuardConfig(),
      outboundProxy: getOutboundProxyConfig(),
      walletSpendCanary: this.walletSpendCanaryGuard.exportPersistedConfig(),
      ssdSmartGuard: this.pcResourceGuard.exportSsdSmartGuardConfig(),
      binaryIntegrity: this.binaryIntegrityGuard.exportPersistedConfig(),
      backupGuard: this.backupGuard.exportPersistedConfig(),
      lastVaultBackupMeta: this.backupGuard.exportLastVaultBackupMeta(),
    };
  }

  private persistLocalUserProfile(): void {
    const rgConfig = this.pcResourceGuard.getState().config;
    this.lastPersistedEcoModeEnabled = rgConfig.ecoModeEnabled;
    this.userDataStore.saveUserProfile(this.buildPersistedUserProfilePayload());
    if (this.vaultCrypto.shouldPersistToDisk()) {
      this.userDataStore.saveEncryptedVault(
        this.vaultCrypto.exportPersistedVaultFile(
          this.state.vault.backupExported,
          this.state.vault.spotCheckVerified
        )
      );
    }
    const registry = this.buildPoolWalletRegistrySnapshot();
    this.state.poolWalletRegistry = registry;
    this.userDataStore.savePoolWalletRegistry(registry);
  }

  private getNextPoolNumber(): number {
    let maxExistingNumber = 0;
    for (const pool of this.state.pools) {
      const labelMatch = /Pool\s*#(\d+)/i.exec(pool.label);
      if (labelMatch) {
        const parsed = Number.parseInt(labelMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > maxExistingNumber) {
          maxExistingNumber = parsed;
        }
      }
      const idMatch = /^pool-(\d+)$/i.exec(pool.id);
      if (idMatch) {
        const parsed = Number.parseInt(idMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > maxExistingNumber) {
          maxExistingNumber = parsed;
        }
      }
    }
    return maxExistingNumber + 1;
  }

  private readLocalRpcAuthCandidates(target: 'wallet' | 'node'): string[] {
    const cookieNames =
      target === 'wallet'
        ? ['wallet-rpc-cookie', 'wallet.cookie', '.wallet-cookie']
        : ['.cookie', 'node-rpc-cookie'];
    const candidateDirs: string[] = [
      path.resolve(path.dirname(this.userDataStore.userDataDir), 'mainnet-ssd'),
    ];
    const cfgDataDir = this.state?.configSync?.dataDirPath?.trim() || '';
    if (cfgDataDir && !cfgDataDir.includes('%')) {
      candidateDirs.push(path.resolve(cfgDataDir));
    }
    if (process.platform === 'win32') {
      if (process.env.APPDATA) {
        candidateDirs.push(path.resolve(process.env.APPDATA, 'Mintlayer', 'mainnet'));
      }
      const localAppData =
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      candidateDirs.push(path.resolve(localAppData, 'Mintlayer', 'mainnet'));
    }
    candidateDirs.push(path.resolve(os.homedir(), '.mintlayer', 'mainnet'));
    // Mirrored rpcDataDir checked LAST so fresh rotated daemon cookies always take precedence
    candidateDirs.push(this.userDataStore.rpcDataDir);

    const seenHeaders = new Set<string>();
    const headersOut: string[] = [];
    const seenDirs = new Set<string>();
    for (const dir of candidateDirs) {
      const dirKey = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (seenDirs.has(dirKey)) continue;
      seenDirs.add(dirKey);
      for (const cookieName of cookieNames) {
        const cookiePath = path.resolve(dir, cookieName);
        try {
          if (fs.existsSync(cookiePath) && fs.statSync(cookiePath).isFile()) {
            const cookieContent = fs.readFileSync(cookiePath, 'utf8').trim();
            if (cookieContent.length > 0) {
              const hdr = `Basic ${Buffer.from(cookieContent, 'utf8').toString('base64')}`;
              if (!seenHeaders.has(hdr)) {
                seenHeaders.add(hdr);
                headersOut.push(hdr);
              }
            }
          }
        } catch {
          // Try next candidate cookie path
        }
      }
    }

    const user =
      target === 'wallet'
        ? process.env.MINTLAYER_WALLET_RPC_USER
        : process.env.MINTLAYER_NODE_RPC_USER;
    const pass =
      target === 'wallet'
        ? process.env.MINTLAYER_WALLET_RPC_PASS
        : process.env.MINTLAYER_NODE_RPC_PASS;
    if (user && pass) {
      const hdr = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
      if (!seenHeaders.has(hdr)) {
        seenHeaders.add(hdr);
        headersOut.push(hdr);
      }
    }
    return headersOut;
  }

  /**
   * Dedicated loopback-only (127.0.0.1) JSON-RPC helper for Live Mainnet actions against
   * local wallet-rpc-daemon / node-daemon using isolated cookie/auth credentials.
   */
  private async callLocalMintlayerRpc(
    target: 'wallet' | 'node',
    method: MintlayerRpcMethod,
    params: Record<string, unknown> | unknown[],
    timeoutOverrideMs?: number
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const bindRaw =
      target === 'wallet'
        ? this.state.sharedNodeDaemon.walletRpcBindAddress
        : this.state.sharedNodeDaemon.rpcBindAddress;
    const daemonName = target === 'wallet' ? 'wallet-rpc-daemon' : 'node-daemon';
    const rawEnvUrl =
      target === 'wallet'
        ? process.env.MINTLAYER_WALLET_RPC_URL
        : process.env.MINTLAYER_NODE_RPC_URL;
    if (rawEnvUrl && !isStrictLoopbackRpcEnvUrl(rawEnvUrl)) {
      return {
        ok: false,
        error: `Refused Live Mainnet RPC (${method}): ${daemonName} environment RPC URL must be strictly local loopback (127.0.0.1 / localhost).`,
      };
    }

    // Strict 127.0.0.1 loopback-only validation — fail closed (NEVER silently fall back to defaultPort)
    const bindCheck = validateLocalLoopbackBindAddress(bindRaw);
    if (!bindCheck.ok) {
      return {
        ok: false,
        error: `Refused Live Mainnet RPC (${method}): ${daemonName} ${bindCheck.error}`,
      };
    }
    const port = bindCheck.port;

    const endpoint = `http://127.0.0.1:${port}`;
    const payload = buildMintlayerRpcPayload(method, params);
    const rawAuthCandidates = this.readLocalRpcAuthCandidates(target);
    // Core v1.5.0 raised Argon2id auth memory cost 40x (200 KiB -> 8192 KiB).
    // Prioritize the last known working cookie header for (target, port) first so we never burn extra Argon2id verifications.
    const cachedAuth = this.lastWorkingRpcAuthHeader[target];
    const authCandidates =
      cachedAuth && cachedAuth.port === port && rawAuthCandidates.includes(cachedAuth.header)
        ? [cachedAuth.header, ...rawAuthCandidates.filter((h) => h !== cachedAuth.header)]
        : rawAuthCandidates;
    const authAttempts: Array<string | null> =
      authCandidates.length > 0 ? authCandidates : [null];

    const isLongScanMethod =
      method === 'wallet_recover' ||
      method === 'wallet_open' ||
      method === 'wallet_create' ||
      method === 'wallet_sync';
    const isReadOnlyMethod =
      method === 'staking_status' ||
      method === 'staking_list_pools' ||
      method === 'staking_pool_balance' ||
      method === 'staking_list_created_block_ids' ||
      method === 'delegation_list_ids' ||
      method === 'wallet_info' ||
      method === 'address_show' ||
      method === 'account_balance' ||
      method === 'chainstate_info' ||
      method === 'p2p_get_peer_count';
    const timeoutMs =
      typeof timeoutOverrideMs === 'number' && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
        ? Math.round(timeoutOverrideMs)
        : isLongScanMethod
          ? 120_000
          : isReadOnlyMethod
            ? 5_000
            : 25_000;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const callStartedMs = Date.now();
    const recordRpcLatency = (ok: boolean, errorMsg?: string) => {
      const elapsedMs = Math.max(0, Date.now() - callStartedMs);
      if (target === 'wallet') {
        this.walletRpcTotalCalls += 1;
        this.walletRpcLastLatencyMs = elapsedMs;
        this.walletRpcLatenciesMs.push(elapsedMs);
        if (this.walletRpcLatenciesMs.length > 20) {
          this.walletRpcLatenciesMs.shift();
        }
        if (ok) {
          this.walletRpcLastSuccessAt = new Date().toISOString();
          this.walletRpcLastError = null;
        } else {
          this.walletRpcErrorCount += 1;
          this.walletRpcLastError = errorMsg || 'Local wallet-rpc-daemon error';
        }
      } else {
        this.nodeRpcLastLatencyMs = elapsedMs;
        this.nodeDaemonReachable = ok;
      }
    };
    try {
      let res: Response | null = null;
      let winningAuthHeader: string | null = null;
      for (let idx = 0; idx < authAttempts.length; idx++) {
        const authHeader = authAttempts[idx];
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (authHeader) {
          headers.Authorization = authHeader;
        }
        const outcome = await fetchWithRetry429(
          endpoint,
          {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          },
          {
            maxRetries: 3,
            baseDelayMs: 150,
            maxDelayMs: Math.min(2_500, Math.max(500, Math.floor(timeoutMs / 4))),
          }
        );
        res = outcome.response;
        if ((res.status === 401 || res.status === 403) && idx < authAttempts.length - 1) {
          continue;
        }
        if (res.ok && authHeader) {
          winningAuthHeader = authHeader;
        }
        break;
      }

      if (!res || !res.ok) {
        const status = res ? res.status : 0;
        if (target === 'wallet' && status !== 429) {
          this.liveWalletRpcConnected = false;
        }
        if ((status === 401 || status === 403) && this.lastWorkingRpcAuthHeader[target]?.port === port) {
          delete this.lastWorkingRpcAuthHeader[target];
        }
        const authHint =
          status === 401 || status === 403
            ? ' RPC authentication failed — verify your wallet-rpc-cookie in %LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd\\ or check RPC credentials.'
            : status === 429
              ? ' Local daemon RPC rate limit reached (Core v1.5.x default: 512 burst / 128 req/s; v1.5.1 adds opt-in --rpc-local-scanner-catch-up true for 1024 / 512 req/s) — automatic retry backoff exhausted.'
              : '';
        const errMsg = `Local ${daemonName} at ${endpoint} returned HTTP ${status} for ${method}.${authHint} No simulated state was modified.`;
        recordRpcLatency(false, errMsg);
        return {
          ok: false,
          error: errMsg,
        };
      }
      if (winningAuthHeader) {
        this.lastWorkingRpcAuthHeader[target] = { port, header: winningAuthHeader };
      }

      const json = (await res.json()) as {
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (json?.error) {
        if (target === 'wallet') this.liveWalletRpcConnected = true;
        const rawErr = json.error.message || 'Unknown RPC error';
        const isLockedErr = /locked|decrypt|passphrase/i.test(rawErr);
        if (target === 'wallet' && isLockedErr) {
          this.setWalletLockState('locked');
          this.state.liveDaemonWallet.encryptionEnabled = true;
        }
        const lowerErr = rawErr.toLowerCase();
        const plainHint = isLockedErr
          ? ' Your Mintlayer wallet appears locked — unlock it in wallet-rpc-daemon before retrying.'
          : lowerErr.includes('no wallet') || lowerErr.includes('not loaded')
            ? ' No wallet file is currently loaded in wallet-rpc-daemon.'
            : '';
        const errMsg = `Local ${daemonName} rejected ${method}: ${rawErr}.${plainHint} No simulated state was modified.`;
        recordRpcLatency(false, errMsg);
        return {
          ok: false,
          error: errMsg,
        };
      }

      if (target === 'wallet') this.liveWalletRpcConnected = true;
      recordRpcLatency(true);
      return { ok: true, result: json?.result };
    } catch (err) {
      if (target === 'wallet') this.liveWalletRpcConnected = false;
      const errObj = err as { name?: string; code?: string; cause?: { code?: string }; message?: string };
      const errCode = errObj?.cause?.code || errObj?.code || '';
      const isTimeout = errObj?.name === 'AbortError';
      const detail = isTimeout
        ? `Timed out after ${timeoutMs / 1000}s waiting for local ${daemonName} at ${endpoint} (${method}). The daemon may be busy syncing or selecting UTXOs.`
        : errCode === 'ECONNREFUSED'
          ? `Local ${daemonName} is not listening on ${endpoint} (connection refused). Start node-daemon and wallet-rpc-daemon first.`
          : authCandidates.length === 0
            ? `Cannot reach local ${daemonName} at ${endpoint} and no RPC cookie was detected in %LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd\\ or user-data\\rpc\\.`
            : `Cannot reach local Mintlayer ${daemonName} at ${endpoint} for ${method}. Verify node-daemon and wallet-rpc-daemon are running.`;
      const errMsg = `${detail} No simulated state was modified.`;
      recordRpcLatency(false, errMsg);
      return {
        ok: false,
        error: errMsg,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private createPoolObject(
    index: number,
    pledgeMl: number,
    selfDelegationMl: number,
    externalDelegatedMl: number,
    costPerBlockMl: number,
    marginRatioPct: number,
    oversaturationThresholdPct: number,
    holdPolicy: HoldDurationOption
  ): StakingPool {
    const safePledge = Math.max(MIN_PLEDGE_ML, Math.round(pledgeMl));
    const safeSelf = selfDelegationMl > 0 ? Math.max(1, Math.round(selfDelegationMl)) : 0;
    const poolAddress = generateDeterministicMintlayerAddress(
      'mpool',
      `pool-${index}-${Date.now()}-${crypto.randomInt(1000, 9999)}`
    );
    const delegationId =
      safeSelf >= 1
        ? generateDeterministicMintlayerAddress('mdelg', `self-delg-${poolAddress}`)
        : null;

    const now = new Date().toISOString();
    const pool: StakingPool = {
      id: `pool-${index}-${crypto.randomBytes(2).toString('hex')}`,
      poolAddress,
      label: `Pool #${String(index).padStart(2, '0')}`,
      state: 'STAKING_ACTIVE',
      pledgeMl: safePledge,
      compoundedPledgeRewardsMl: Math.round(safePledge * 0.008),
      externalDelegatedMl: Math.max(0, Math.round(externalDelegatedMl)),
      totalStakeMl: 0,
      effectiveBalanceMl: 0,
      saturationPct: 0,
      yieldDilutionPct: 0,
      costPerBlockMl,
      marginRatioPct,
      coldDecommissionAddress: this.getEffectiveColdAddressForPool(),
      selfDelegation: {
        enabled: safeSelf >= 1,
        delegationId,
        stakedMl: safeSelf,
        pendingRewardsMl: safeSelf >= 1 ? Number((safeSelf * 0.014).toFixed(4)) : 0,
        totalHarvestedMl: safeSelf >= 1 ? Number((safeSelf * 0.12).toFixed(2)) : 0,
        lastHarvestAt: safeSelf >= 1 ? now : null,
      },
      oversaturationThresholdPct,
      holdPolicy,
      oversaturatedSinceSimSeconds: null,
      holdRemainingSeconds: null,
      unbondingBlocksRemaining: 0,
      unbondingTotalBlocks: UNBONDING_BLOCKS,
      blocksSigned: crypto.randomInt(4, 24),
      createdAt: now,
      lastUpdatedAt: now,
    };

    this.recalcPoolMetrics(pool);
    return pool;
  }

  /**
   * Dedicated Mainnet pool constructor preserving exact fractional on-chain ML balances
   * and zero fabricated rewards/harvest timestamps.
   */
  private createMainnetPoolObject(opts: {
    index: number;
    poolAddress: string;
    pledgeMl: number;
    selfDelegationMl: number;
    externalDelegatedMl: number;
    costPerBlockMl: number;
    marginRatioPct: number;
    oversaturationThresholdPct: number;
    holdPolicy: HoldDurationOption;
    coldDecommissionAddress: string;
    delegationId?: string | null;
    state?: StakingPool['state'];
    pendingCreationTxId?: string | null;
    pendingSelfDelegationTargetMl?: number | null;
  }): StakingPool {
    const safePledge = Number(Math.max(0, Number.isFinite(opts.pledgeMl) ? opts.pledgeMl : 0).toFixed(6));
    const safeSelf = Number(
      Math.max(0, Number.isFinite(opts.selfDelegationMl) ? opts.selfDelegationMl : 0).toFixed(6)
    );
    const safeExt = Number(
      Math.max(0, Number.isFinite(opts.externalDelegatedMl) ? opts.externalDelegatedMl : 0).toFixed(2)
    );
    const now = new Date().toISOString();
    const pool: StakingPool = {
      id: `pool-${opts.index}-${crypto.randomBytes(2).toString('hex')}`,
      poolAddress: opts.poolAddress,
      label: `Pool #${String(opts.index).padStart(2, '0')}`,
      state: opts.state ?? 'STAKING_ACTIVE',
      pledgeMl: safePledge,
      compoundedPledgeRewardsMl: 0,
      externalDelegatedMl: safeExt,
      totalStakeMl: 0,
      effectiveBalanceMl: 0,
      saturationPct: 0,
      yieldDilutionPct: 0,
      costPerBlockMl: opts.costPerBlockMl,
      marginRatioPct: opts.marginRatioPct,
      coldDecommissionAddress: opts.coldDecommissionAddress,
      selfDelegation: {
        enabled: safeSelf > 0,
        delegationId: opts.delegationId ?? null,
        stakedMl: safeSelf,
        pendingRewardsMl: 0,
        totalHarvestedMl: 0,
        lastHarvestAt: null,
        pendingHarvestTxId: null,
        preHarvestBalanceMl: null,
        pendingHarvestAmountMl: null,
      },
      oversaturationThresholdPct: opts.oversaturationThresholdPct,
      holdPolicy: opts.holdPolicy,
      oversaturatedSinceSimSeconds: null,
      oversaturatedSinceWallMs: null,
      oversaturationDeadlineMs: null,
      lastSaturationConfirmedAtMs: null,
      holdRemainingSeconds: null,
      unbondingBlocksRemaining: 0,
      unbondingTotalBlocks: UNBONDING_BLOCKS,
      pendingCreationTxId: opts.pendingCreationTxId ?? null,
      pendingSelfDelegationTargetMl: opts.pendingSelfDelegationTargetMl ?? null,
      allDelegationIds: opts.delegationId ? [opts.delegationId] : [],
      blocksSigned: 0,
      createdAt: now,
      lastUpdatedAt: now,
    };
    this.recalcPoolMetrics(pool);
    return pool;
  }

  private recalcPoolMetrics(pool: StakingPool): void {
    const pledgeAtoms = mlToAtomsFloor(pool.pledgeMl);
    const compoundedAtoms = mlToAtomsFloor(pool.compoundedPledgeRewardsMl);
    const selfStakedAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    const selfPendingAtoms = mlToAtomsFloor(Math.max(0, pool.selfDelegation.pendingRewardsMl || 0));
    const extAtoms = mlToAtomsFloor(pool.externalDelegatedMl);
    const totalAtoms =
      pledgeAtoms + compoundedAtoms + selfStakedAtoms + selfPendingAtoms + extAtoms;
    const operatorPledgeAtoms = pledgeAtoms + compoundedAtoms;

    pool.totalStakeMl = atomsToMlNumberFloor(totalAtoms, 2);
    const effectiveAtoms = computeEffectivePoolBalanceAtoms(operatorPledgeAtoms, totalAtoms);
    pool.effectiveBalanceMl = atomsToMlNumberFloor(effectiveAtoms, 2);
    pool.saturationPct = computePoolSaturationPercent(pool.totalStakeMl);
    pool.yieldDilutionPct =
      pool.totalStakeMl > OPTIMAL_POOL_SATURATION_CAP_ML && totalAtoms > 0n
        ? Number(((1 - pool.effectiveBalanceMl / pool.totalStakeMl) * 100).toFixed(2))
        : 0;
  }

  private syncDynamicConfigIntoState(): void {
    const activeHeight = this.getActiveBlockHeight();
    if (activeHeight > 0) {
      this.configUpdateEngine.updateUpgradeReadinessContext(activeHeight);
    }
    const cs = this.configUpdateEngine.getState();
    const sc = this.startupController.getState();
    const fu = this.fullStackUpdateEngine.getState();
    const activeDataDir = this.getActiveChainDataDir();
    if (activeDataDir && activeDataDir !== this.lastDiskProbeDir) {
      this.lastDiskProbeDir = activeDataDir;
      this.pcResourceGuard.setDataDirProbePath(activeDataDir);
    }
    const rg = this.pcResourceGuard.getState();
    this.state.configSync = cs;
    this.state.startupController = sc;
    this.state.fullStackUpdater = fu;
    this.state.resourceGuard = rg;
    this.safeguards.syncDerived(this.state.taxLedger);
    this.state.safeguards = this.safeguards.getState();
    this.state.vpnGuardConfig = this.vpnNetworkGuard.getConfig();
    this.state.vpnGuardStatus = this.vpnNetworkGuard.getStatus();
    this.state.hostExposureAudit = this.state.safeguards.hostExposure;
    this.state.windowsUpdateGuard = this.pcResourceGuard.getWindowsUpdateGuardStatus();
    this.state.upsPower = this.pcResourceGuard.getUpsPowerStatus();
    this.state.thermalGuard = this.pcResourceGuard.getThermalGuardStatus();
    this.state.ssdSmartForecast = this.pcResourceGuard.getSsdSmartForecastStatus();
    this.binaryIntegrityGuard.setManagedRoots(
      this.configUpdateEngine.getManagedRoot(),
      this.configUpdateEngine.getManagedBinRoot()
    );
    this.state.binaryIntegrity = this.binaryIntegrityGuard.getStatus();
    if (this.state?.vault && Array.isArray(this.state.pools)) {
      const backupCtx = this.collectBackupGuardPortfolioContext();
      this.backupGuard.updateLivePortfolioContext(
        backupCtx.activePoolCount,
        backupCtx.coldAddresses
      );
    }
    this.state.backupGuard = this.backupGuard.getStatus();
    this.state.outboundProxy = getOutboundProxyStatus();
    this.state.walletSpendCanary = this.walletSpendCanaryGuard.getState();
    this.state.alertNotifier = this.alertNotifier.getStatus();
    this.state.hudSecurity = { ...this.hudSecurityConfig };
    this.syncWatchdogDerivedStatus();

    // Update sharedNodeDaemon.diskUsageGb strictly from measured chain directory size (never hardcoded 18.4 GB — L6)
    if (
      typeof rg.metrics.measuredChainDirGb === 'number' &&
      Number.isFinite(rg.metrics.measuredChainDirGb)
    ) {
      this.state.sharedNodeDaemon.diskUsageGb = rg.metrics.measuredChainDirGb;
    } else {
      this.state.sharedNodeDaemon.diskUsageGb = 0;
    }

    // Edge-triggered out-of-band alerting & Companion SSE for real host/runtime faults (never fires on synthetic drills)
    const isRealDiskBrake =
      rg.lowDiskBrake.emergencyBrakeActive && rg.metrics.telemetrySource !== 'drill_override';
    if (isRealDiskBrake && !this.prevAlertFlags.lowDiskBrake) {
      this.emitOperationalAlertAndSse({
        eventType: 'low_disk_brake',
        severity: 'CRITICAL',
        title: 'Low-Disk Emergency Brake Engaged (< 5 GB)',
        message:
          rg.lowDiskBrake.bannerMessage ||
          `SSD free space dropped to ${rg.metrics.ssdFreeGb.toFixed(1)} GB on ${rg.metrics.dataDirProbePath || 'chain volume'}.`,
        urgent: true,
        newValue: rg.metrics.ssdFreeGb,
      });
    }
    this.prevAlertFlags.lowDiskBrake = isRealDiskBrake;

    const cdNow = this.state.safeguards.clockDrift;
    const isRealClockDrift =
      cdNow.alertActive && !String(cdNow.timeSourceLabel || '').toLowerCase().includes('simulated');
    if (isRealClockDrift && !this.prevAlertFlags.clockDrift) {
      this.emitOperationalAlertAndSse({
        eventType: 'clock_drift',
        severity: 'CRITICAL',
        title: 'System Clock Drift Exceeded PoS Slot Limit',
        message: cdNow.plainEnglishSummary,
        urgent: true,
        newValue: cdNow.driftMs,
      });
    }
    this.prevAlertFlags.clockDrift = isRealClockDrift;

    const walletLockedNow =
      this.state.mode === 'mainnet' &&
      this.state.liveDaemonWallet.daemonReachable &&
      (this.state.liveDaemonWallet.walletLocked || this.walletLockState === 'locked');
    if (walletLockedNow && !this.prevAlertFlags.walletLockedAfterReboot) {
      this.emitOperationalAlertAndSse({
        eventType: 'wallet_locked_after_reboot',
        severity: 'CRITICAL',
        title: 'Mainnet Hot Wallet Locked — Block Signing Paused',
        message:
          'Local wallet-rpc-daemon is locked (e.g. after reboot or restart). Unlock your hot wallet in ML-PoolOps to resume PoS signing.',
        urgent: true,
        previousValue: 0,
        newValue: 1,
      });
    }
    this.prevAlertFlags.walletLockedAfterReboot = walletLockedNow;

    const rebootPendingNow = Boolean(this.state.windowsUpdateGuard?.pendingReboot);
    if (rebootPendingNow && !this.prevAlertFlags.windowsRebootPending) {
      this.emitOperationalAlertAndSse({
        eventType: 'windows_reboot_pending',
        severity: 'HIGH',
        title: 'Windows Update Reboot Pending',
        message:
          this.state.windowsUpdateGuard?.summary ||
          'Windows Update flagged a pending host reboot; Mainnet hot wallet will require manual unlock after restart.',
        urgent: false,
        previousValue: 0,
        newValue: 1,
      });
    }
    this.prevAlertFlags.windowsRebootPending = rebootPendingNow;

    const exposedCountNow = this.state.hostExposureAudit?.exposedRpcSockets?.length ?? 0;
    const exposedNow = exposedCountNow > 0;
    if (exposedNow && !this.prevAlertFlags.exposedRpcSocket) {
      this.emitOperationalAlertAndSse({
        eventType: 'exposed_rpc_socket',
        severity: 'CRITICAL',
        title: 'CRITICAL: Non-Loopback Mintlayer RPC Socket Detected',
        message:
          'node-daemon or wallet-rpc-daemon RPC is listening on a non-loopback address. Rebind strictly to 127.0.0.1 immediately.',
        urgent: true,
        previousValue: 0,
        newValue: exposedCountNow,
      });
    }
    this.prevAlertFlags.exposedRpcSocket = exposedNow;
    const cleanVer = cs.coreUpdater.installedVersion.replace(/^mintlayer-core\s+/i, '').trim();
    this.state.sharedNodeDaemon.version = `mintlayer-core ${cleanVer} (RBB Lab Official)`;
    this.state.sharedNodeDaemon.binarySha256 =
      this.state.mode === 'mainnet'
        ? cs.coreUpdater.expectedSha256FromRelease || ''
        : sc.binaryInstaller.expectedSha256;
    if (this.state.mode === 'mainnet') {
      if (this.nodeDaemonReachable && this.isInitialBlockDownload === false) {
        this.state.sharedNodeDaemon.syncProgressPct = 100;
      } else if (this.nodeDaemonReachable && this.isInitialBlockDownload === true) {
        this.state.sharedNodeDaemon.syncProgressPct = Math.min(
          99,
          Math.max(
            1,
            this.state.sharedNodeDaemon.syncProgressPct >= 100
              ? 50
              : this.state.sharedNodeDaemon.syncProgressPct
          )
        );
      } else {
        this.state.sharedNodeDaemon.syncProgressPct = 0;
      }
    } else {
      this.state.sharedNodeDaemon.syncProgressPct = sc.nodePhase.syncProgressPct;
    }
    this.state.sharedNodeDaemon.rpcBindAddress = `${cs.nodeRpc.host}:${cs.nodeRpc.port}`;
    this.state.sharedNodeDaemon.walletRpcBindAddress = `${cs.walletRpc.host}:${cs.walletRpc.port}`;
    if (cs.indexer.liveChainHeight !== null) {
      this.state.benchmark.liveIndexerConnected = true;
      const localH =
        this.state.mode === 'mainnet' && this.nodeDaemonReachable
          ? this.state.sharedNodeDaemon.chainHeight
          : 0;
      const bestH =
        localH > 0 ? Math.max(localH, cs.indexer.liveChainHeight) : cs.indexer.liveChainHeight;
      this.state.benchmark.liveChainHeight = bestH;
      this.state.benchmark.sourceLabel = `Live Mintlayer Mainnet API (${cs.indexer.activeApiVersion})`;
      if (this.state.mode === 'mainnet' && bestH > 0) {
        this.state.sharedNodeDaemon.chainHeight = bestH;
        this.hasConfirmedMainnetTipHeight = true;
      }
    }
  }

  private recomputeDerivedState(): void {
    this.syncDynamicConfigIntoState();
    const activePoolCount = this.state.pools.filter(
      (p) => p.state !== 'SWEPT_COMPLETE'
    ).length;

    // Shared node disk savings based on real measured chain directory footprint
    this.state.sharedNodeDaemon.diskSavedBySharedNodeGb = Number(
      (Math.max(0, activePoolCount - 1) * this.state.sharedNodeDaemon.diskUsageGb).toFixed(1)
    );

    // Minimum protocol floor: 40,000 ML pledge + 25 ML fee buffer (self-delegation freely adjustable 0..560,000+ ML)
    const minLaunchFloor = this.getMinLaunchThresholdMl();
    const perPoolNeeded =
      Math.max(MIN_PLEDGE_ML, this.state.globalConfig.defaultPledgeMl) +
      this.state.globalConfig.defaultSelfDelegationMl +
      FEE_BUFFER_PER_POOL_ML;
    this.state.vault.requiredFundingMl =
      perPoolNeeded * Math.max(1, this.state.globalConfig.targetPoolCount);

    const rs = this.state.rewardStrategy;
    rs.minLaunchThresholdMl = minLaunchFloor;
    this.syncPriceAndAdaptiveThresholds();

    rs.customLaunchThresholdMl = Math.max(minLaunchFloor, this.roundCleanMl(rs.customLaunchThresholdMl, minLaunchFloor));
    rs.launchSelfDelegationMl = Math.max(
      0,
      Number((rs.customLaunchThresholdMl - minLaunchFloor).toFixed(2))
    );
    rs.nextPoolReserveMl = Number(Math.max(0, this.state.vault.stagingVaultBalanceMl).toFixed(2));
    rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
    rs.nextPoolProgressPct = Number(
      Math.min(100, (rs.nextPoolReserveMl / Math.max(1, rs.customLaunchThresholdMl)) * 100).toFixed(1)
    );
    rs.nextPoolNumber = this.getNextPoolNumber();

    const plan = this.computeLaunchPlan(rs.customLaunchThresholdMl, activePoolCount);
    rs.launchPlanSummary = plan.summary;

    const remainingCap = Math.max(0, rs.maxPoolCap - activePoolCount);
    const hasEnoughForThreshold = rs.nextPoolReserveMl >= rs.customLaunchThresholdMl;
    if (rs.mode === 'hold_and_accumulate' && remainingCap > 0 && hasEnoughForThreshold) {
      const guardCheck = this.pcResourceGuard.canScalePoolsTo(
        activePoolCount + 1,
        activePoolCount,
        this.state.mode === 'simulation'
      );
      if (!guardCheck.allowed) {
        rs.autoSpawnBlockedReason = guardCheck.reason || 'Paused by PC Resource Guard safety limit.';
        rs.readyToLaunchPool = false;
        rs.readyPoolsCount = 0;
      } else {
        rs.autoSpawnBlockedReason = null;
        rs.readyToLaunchPool = true;
        rs.readyPoolsCount = plan.poolsToSpawn;
      }
    } else {
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      if (!hasEnoughForThreshold) {
        rs.autoSpawnBlockedReason = null;
        this.manualHoldNotifiedAtReserve = false;
      }
    }

    // Auto-Fallback Rule: once active pools reach user's Max Pool Cap, automatically flip back to Sweep Mode
    if (rs.mode === 'hold_and_accumulate' && activePoolCount >= rs.maxPoolCap) {
      rs.mode = 'sweep_to_wallet';
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      rs.autoFallbackTriggeredAt = new Date().toISOString();
      rs.autoFallbackReason = `Active pools reached your Max Pool Cap (${activePoolCount}/${rs.maxPoolCap}) — automatically switched to Sweep to Main Wallet so excess rewards never sit idle.`;
      // On Simulation mode, queue the virtual reserve for next-tick sweep; on Live Mainnet, never auto-sweep
      // existing hot-wallet spendable balances on a read-only state refresh (new harvests sweep directly).
      if (this.state.mode === 'simulation') {
        rs.pendingUnlockedSweepMl = rs.nextPoolReserveMl;
      }
      this.appendLog(
        'lifecycle',
        `Fleet cap reached (${activePoolCount}/${rs.maxPoolCap} pools) — switched to Sweep to Main Wallet`,
        rs.autoFallbackReason,
        'success'
      );
    }

    // Refresh key role list & Pool/Wallet Registry snapshot with latest cold address & pool balances
    const isLiveMainnet = this.state.mode === 'mainnet';
    const lwCtx = this.state.liveDaemonWallet;
    this.vaultCrypto.setLiveMainnetContext(
      isLiveMainnet,
      lwCtx.primaryDepositAddress,
      lwCtx.delegationOwnerAddress
    );
    const existingHot = this.state.vault.keys.find((k) => k.role === 'hot_staking');
    this.state.vault.keys = this.vaultCrypto.getKeyRoleRecords(
      this.state.vault.coldDecommissionAddress,
      existingHot?.exportedAt ?? null,
      existingHot?.verifiedAt ?? null,
      isLiveMainnet ? 'wallet_rpc_daemon_mainnet' : undefined,
      isLiveMainnet
        ? {
            hotStaking: lwCtx.primaryDepositAddress,
            delegationWithdrawal: lwCtx.delegationOwnerAddress,
          }
        : undefined
    );
    this.state.vault.keyOrigin = isLiveMainnet
      ? 'wallet_rpc_daemon_mainnet'
      : this.vaultCrypto.getKeyOrigin();
    this.state.vault.keyOriginLabel = isLiveMainnet
      ? 'Mainnet wallet-rpc-daemon Wallet (Official Mintlayer Core)'
      : this.vaultCrypto.getKeyOriginLabel();
    this.state.vault.encryptionBackendLabel = this.vaultCrypto.getEncryptionBackendLabel();
    this.state.vault.dpapiActive = this.vaultCrypto.isDpapiActive();
    this.state.vault.vaultRecoveryError = this.vaultCrypto.getRecoveryError();
    this.state.poolWalletRegistry = this.buildPoolWalletRegistrySnapshot();

    // Recompute Pre-Flight Checks (Mainnet readiness strictly requires distinct Mainnet 'mtc' Bech32m addresses — never 'tmt' testnet or hot-as-cold)
    const mainTrimmed = this.state.vault.mainWalletDepositAddress.trim();
    const coldTrimmed = this.state.vault.coldDecommissionAddress.trim();
    const mainAddrValid = validateMintlayerAddress(mainTrimmed, ['mtc']).valid;
    const coldAddrValid = validateMintlayerAddress(coldTrimmed, ['mtc']).valid;
    const addressesDistinct =
      mainAddrValid && coldAddrValid && mainTrimmed.toLowerCase() !== coldTrimmed.toLowerCase();
    const coldMatchesDaemonHot =
      coldAddrValid && this.getKnownDaemonHotAddresses().has(coldTrimmed.toLowerCase());
    const addressesCustodySafe = mainAddrValid && coldAddrValid && addressesDistinct && !coldMatchesDaemonHot;

    const cs = this.state.configSync;
    const sc = this.state.startupController;
    const v150Readiness = cs.coreUpdater.v150UpgradeReadiness;
    const coreCompat = cs.coreUpdater.coreCompatibility;
    const binaryInt = this.state.binaryIntegrity ?? this.binaryIntegrityGuard.getStatus();
    const binaryIntegrityMismatch = binaryInt.status === 'mismatch';
    const binaryIntegrityUnbaselined = binaryInt.status === 'unbaselined';
    const binaryIntegrityVerified = binaryInt.status === 'verified';
    const unsupportedCoreDetected =
      cs.coreUpdater.status === 'unsupported_newer_core' ||
      coreCompat?.status === 'unsupported_newer_core' ||
      coreCompat?.status === 'prerelease_blocked';
    const binCheckStatus: PreFlightCheckItem['status'] =
      binaryIntegrityMismatch ||
      cs.coreUpdater.status === 'mandatory_hard_fork' ||
      unsupportedCoreDetected ||
      sc.binaryInstaller.verificationStatus === 'hash_mismatch_aborted' ||
      cs.coreUpdater.daemonVersionSkewCritical === true ||
      (isLiveMainnet && v150Readiness?.severity === 'critical')
        ? 'fail'
        : binaryIntegrityUnbaselined ||
            cs.coreUpdater.daemonVersionSkewDetected === true ||
            (isLiveMainnet && v150Readiness?.upgradeRequired === true)
          ? 'warn'
          : 'pass';
    const integrityDetailSuffix = binaryIntegrityVerified
      ? ` · Runtime SHA-256 verified (${binaryInt.manifestSealedWithDpapi ? 'DPAPI-sealed' : 'HMAC-authenticated'} baseline)`
      : binaryIntegrityUnbaselined
        ? ' · Runtime SHA-256 baseline not recorded yet (advisory — record baseline in PC & VPN Protection)'
        : '';
    const binCheckDetail = binaryIntegrityMismatch
      ? `CRITICAL: Runtime binary integrity mismatch detected (${binaryInt.mismatchedFiles.join(', ') || 'binary-integrity-manifest.json'}) — sensitive Mainnet operations blocked until verified`
      : sc.binaryInstaller.verificationStatus === 'hash_mismatch_aborted'
        ? 'SHA-256 mismatch detected — corrupted archive deleted; click Retry Download'
        : cs.coreUpdater.daemonVersionSkewWarning
          ? cs.coreUpdater.daemonVersionSkewWarning
          : unsupportedCoreDetected
            ? coreCompat.detail
            : cs.coreUpdater.status === 'mandatory_hard_fork'
              ? `Mandatory consensus upgrade ${cs.coreUpdater.latestVersion} required before Block #${cs.coreUpdater.forkBlockHeight?.toLocaleString() ?? MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}`
              : isLiveMainnet && v150Readiness?.upgradeRequired
                ? v150Readiness.detail
                : isLiveMainnet
                  ? cs.coreUpdater.installedVersionVerifiedFromDisk
                    ? `${sc.binaryInstaller.version} detected on disk (${cs.coreUpdater.supportedCoreRangeLabel})${integrityDetailSuffix || ' · Verify archive SHA-256 via ml-poolops-watchdog.ps1 / GitHub Releases'}`
                    : `${sc.binaryInstaller.version} compatibility baseline (${cs.coreUpdater.supportedCoreRangeLabel}) · Local binaries not detected in %LOCALAPPDATA%\\ML-PoolOps\\bin\\ yet${integrityDetailSuffix}`
                  : `${sc.binaryInstaller.version} · Compatible (${cs.coreUpdater.supportedCoreRangeLabel}) · Target ${sc.binaryInstaller.targetDir}${integrityDetailSuffix}`;
    const checks: PreFlightCheckItem[] = [
      {
        id: 'bin-sha256',
        label: 'Mintlayer Core Binaries & Compatibility Range',
        plainEnglish:
          'Confirms node-daemon.exe and wallet-rpc-daemon.exe share matching versions within ML-PoolOps’s tested v1.5.x (>=1.5.0 <1.6.0) range and meet Mainnet Block #806,500 upgrade readiness.',
        status: binCheckStatus,
        detail: binCheckDetail,
      },
      {
        id: 'chain-sync',
        label: 'Shared node-daemon 100% Synced',
        plainEnglish:
          'Your PC runs one shared Mainnet chain database for all pools (disk footprint is measured directly from your chain data folder).',
        status: isLiveMainnet
          ? this.nodeDaemonReachable &&
            this.isInitialBlockDownload === false &&
            this.state.sharedNodeDaemon.syncProgressPct >= 100 &&
            (lwCtx.daemonReachable || this.liveWalletRpcConnected) &&
            lwCtx.walletOpen &&
            this.walletLockState === 'unlocked' &&
            !lwCtx.walletLocked
            ? 'pass'
            : 'fail'
          : this.state.sharedNodeDaemon.syncProgressPct >= 100
            ? 'pass'
            : 'fail',
        detail: isLiveMainnet
          ? !this.nodeDaemonReachable
            ? 'node-daemon unreachable on 127.0.0.1 — start node-daemon before staking'
            : this.isInitialBlockDownload !== false
              ? `node-daemon Initial Block Download in progress (${this.state.sharedNodeDaemon.syncProgressPct.toFixed(1)}%)`
              : !(lwCtx.daemonReachable || this.liveWalletRpcConnected)
                ? 'wallet-rpc-daemon unreachable on 127.0.0.1'
                : !lwCtx.walletOpen
                  ? 'node-daemon 100% synced · open/create hot wallet in wallet-rpc-daemon'
                  : lwCtx.walletLocked || this.walletLockState === 'locked'
                    ? 'node-daemon 100% synced · hot wallet locked (unlock to sign blocks)'
                    : this.walletLockState !== 'unlocked'
                      ? 'node-daemon 100% synced · hot wallet lock state unverified (unlock wallet or confirm active staking)'
                      : `100.0% · Block #${this.state.sharedNodeDaemon.chainHeight.toLocaleString()} · Hot wallet unlocked`
          : `${this.state.sharedNodeDaemon.syncProgressPct.toFixed(1)}% · Block #${this.state.sharedNodeDaemon.chainHeight.toLocaleString()}`,
      },
      (() => {
        const cd = this.state.safeguards.clockDrift;
        const clockStatus: PreFlightCheckItem['status'] = cd.alertActive
          ? 'fail'
          : cd.status === 'unknown' || cd.status === 'amber_drift_warning'
            ? 'warn'
            : 'pass';
        const signedMs = `${cd.driftMs >= 0 ? '+' : ''}${cd.driftMs} ms`;
        const clockDetail =
          cd.status === 'unknown'
            ? 'Unverified — awaiting live SNTP UDP/123 or w32tm measurement (fails closed offline)'
            : cd.alertActive
              ? `${signedMs} (EXCEEDS ${(cd.maxAllowedDriftMs / 1000).toFixed(1)}s PoS LIMIT — Sync Clock Now)`
              : cd.status === 'amber_drift_warning'
                ? `${signedMs} (Amber warning > ${cd.amberWarningThresholdMs ?? 500} ms · via ${cd.measurementMethod || 'sntp'})`
                : `${signedMs} (Healthy · via ${cd.measurementMethod || 'sntp'})`;
        return {
          id: 'ntp-clock',
          label: 'System Clock Drift Guard (< 1.5s PoS Tolerance)',
          plainEnglish:
            'Measures Windows system clock offset via RFC 4330 SNTP UDP/123 (with w32tm stripchart fallback) on startup and every 20 minutes so PoS block slots are never missed.',
          status: clockStatus,
          detail: clockDetail,
        };
      })(),
      (() => {
        const pf = this.state.safeguards.peerFirewall;
        const fwStatus: PreFlightCheckItem['status'] =
          pf.firewallRuleStatus === 'block_rule_detected'
            ? 'fail'
            : pf.peerWarningActive ||
                pf.peerCountStale ||
                pf.publicProfileWarning ||
                pf.firewallRuleStatus !== 'verified'
              ? 'warn'
              : 'pass';
        const fwLabel =
          pf.firewallRuleStatus === 'verified'
            ? 'verified (Allow TCP 3031)'
            : pf.firewallRuleStatus === 'block_rule_detected'
              ? 'BLOCK RULE DETECTED on TCP 3031'
              : pf.firewallRuleStatus === 'needs_check'
                ? 'not verified / needs setup'
                : 'unverified';
        const peerLabel = pf.peerCountStale
          ? `${pf.activePeerCount} peers (stale RPC)`
          : `${pf.activePeerCount} active peers`;
        const profileNote = pf.publicProfileWarning ? ' · Public network profile active' : '';
        return {
          id: 'peer-firewall',
          label: 'P2P Peer Count (>= 4 Peers) & Windows Firewall Rule',
          plainEnglish:
            'Confirms your node has at least 4 live Mintlayer peers and verifies an enabled Windows Firewall Allow rule for node-daemon.exe (TCP 3031).',
          status: fwStatus,
          detail: `${peerLabel} · Firewall rule ${fwLabel}${profileNote}`,
        };
      })(),
      {
        id: 'ssd-space',
        label: 'Free SSD Space (>= 15 GB Recommended · 5 GB Emergency Brake)',
        plainEnglish:
          'Monitors free NVMe/SSD storage on the active chain data volume in real time. Warns below 15 GB and engages the Low-Disk Emergency Brake below 5 GB.',
        status:
          this.state.resourceGuard.lowDiskBrake.emergencyBrakeActive
            ? 'fail'
            : this.state.resourceGuard.lowDiskBrake.warningActive
              ? 'warn'
              : 'pass',
        detail: `${this.state.resourceGuard.metrics.ssdFreeGb.toFixed(1)} GB free of ${this.state.resourceGuard.metrics.ssdTotalGb.toFixed(0)} GB (${this.state.resourceGuard.metrics.ssdLabel})`,
      },
      (() => {
        const exposure = this.state.hostExposureAudit ?? this.state.safeguards.hostExposure;
        const exposedSockets = exposure?.exposedRpcSockets ?? [];
        const defStatus = exposure?.defenderExclusionStatus ?? 'unverified';
        const netProfile = exposure?.activeNetworkProfile ?? 'Unknown';
        const keepAwake = this.state.watchdogConfig.keepPcAwakeWhileStaking;
        const powerBlockerActive = this.desktopRuntimeTelemetry.powerBlockerActive;

        let status: PreFlightCheckItem['status'];
        let detail: string;
        if (exposedSockets.length > 0) {
          status = 'fail';
          detail = `CRITICAL: ${exposedSockets.length} non-loopback Mintlayer RPC listener(s) detected (${exposedSockets.map((s) => `${s.processName} ${s.localAddress}:${s.localPort}`).join(', ')}) — rebind RPC strictly to 127.0.0.1`;
        } else {
          const sleepPart = !keepAwake
            ? 'Sleep guard disabled'
            : powerBlockerActive === true
              ? 'Desktop sleep guard active (powerSaveBlocker)'
              : powerBlockerActive === false
                ? 'Sleep guard enabled (idle while staking paused)'
                : 'Sleep guard preference ON (awaiting desktop runtime confirmation)';
          const defPart =
            defStatus === 'verified'
              ? 'Defender chain folder exclusion verified'
              : defStatus === 'not_excluded'
                ? 'Defender exclusion NOT configured for chain folder'
                : 'Defender exclusion unverified — run elevated helper or audit';
          const netPart =
            netProfile === 'Public'
              ? ' · Active network profile is Public (Private/Domain firewall rules skipped)'
              : '';
          status =
            defStatus === 'verified' &&
            keepAwake &&
            powerBlockerActive === true &&
            netProfile !== 'Public'
              ? 'pass'
              : 'warn';
          detail = `${sleepPart} · ${defPart}${netPart}`;
        }

        return {
          id: 'sleep-defender',
          label: 'Host Exposure, Sleep Guard & Defender Exclusion',
          plainEnglish:
            'Verifies Mintlayer RPC sockets listen strictly on 127.0.0.1, reports real desktop sleep-guard enforcement, and checks Windows Defender chain-folder exclusions honestly without fabricating status.',
          status,
          detail,
        };
      })(),
      {
        id: 'bech32-addresses',
        label: 'Bech32 Main Wallet & Cold Decommission Addresses',
        plainEnglish:
          'Checks both mtc1... addresses with strict Bech32m checksums and custody separation so rewards and decommissioned pledges never go to a typo or the PC hot wallet. Fresh installs start completely blank until you enter your own addresses.',
        status: addressesCustodySafe ? 'pass' : 'fail',
        detail: addressesCustodySafe
          ? 'Both Main Wallet and Cold Decommission checksums valid & strictly separated'
          : !mainTrimmed && !coldTrimmed
            ? 'Not configured yet — enter your own mtc1... addresses in Wallets & Keys Vault (blank by default for zero-personal-data privacy)'
            : mainAddrValid && coldAddrValid && !addressesDistinct
              ? 'Main Wallet and Cold Decommission Address must be distinct addresses (custody separation required)'
              : coldMatchesDaemonHot
                ? 'Cold Decommission Address belongs to local PC wallet-rpc-daemon — use an external offline/mobile Cold Vault address'
                : 'Enter valid Bech32m mtc1... addresses in Wallets & Keys Vault',
      },
      {
        id: 'key-backup-gate',
        label: 'Mandatory Key Backup & 2-Word Spot-Check',
        plainEnglish:
          'Blocks Mainnet funding of 40,000+ ML until you export your encrypted .mlvault backup and verify 2 spot-check words.',
        status:
          this.state.vault.spotCheckVerified && !this.vaultCrypto.hasPersistedVaultRecoveryError()
            ? 'pass'
            : 'fail',
        detail: this.vaultCrypto.hasPersistedVaultRecoveryError()
          ? 'Existing vault.mlvault could not be unlocked — resolve recovery warning before Live Mainnet'
          : this.state.vault.spotCheckVerified
            ? 'Encrypted backup exported & 2-word spot-check passed'
            : 'Required before switching to Live Mainnet',
      },
    ];

    this.state.preFlightChecks = checks;
    this.state.preFlightPassed = checks.every((c) => c.status !== 'fail');

    // Sync onboarding checklist
    const vpnDone =
      this.state.watchdogConfig.vpnCheckupCompleted.launchAndConnectOnStartup &&
      this.state.watchdogConfig.vpnCheckupCompleted.pinnedSingleNearbyCity &&
      this.state.watchdogConfig.vpnCheckupCompleted.matchedSplitTunneling;

    this.state.vault.isFreshInstallUnconfigured =
      !this.state.vault.mainWalletDepositAddress.trim() &&
      !this.state.vault.coldDecommissionAddress.trim();

    this.state.onboardingChecklist = {
      simulatedTestRunDone: this.state.onboardingChecklist.simulatedTestRunDone,
      keyBackupAndSpotCheckDone: this.state.vault.spotCheckVerified,
      walletsConfiguredDone: addressesCustodySafe,
      pcAndVpnCheckupDone:
        this.state.watchdogConfig.autoResumeAfterReboot &&
        this.state.watchdogConfig.keepPcAwakeWhileStaking &&
        this.state.watchdogConfig.expressVpnDropGuard &&
        vpnDone,
    };

    this.state.dashboardTelemetry = this.computeDashboardTelemetry();
  }

  private recordBlockTipObservation(height: number, timestampSec: number | null): void {
    if (!Number.isFinite(height) || height <= 0) return;
    const roundedHeight = Math.round(height);
    if (timestampSec !== null && Number.isFinite(timestampSec) && timestampSec > 1_600_000_000) {
      this.lastBlockTimestampIso = new Date(timestampSec * 1000).toISOString();
      const last = this.blockTipSamples[this.blockTipSamples.length - 1];
      if (!last || roundedHeight > last.height) {
        this.blockTipSamples.push({ height: roundedHeight, timestampSec });
        if (this.blockTipSamples.length > 10) {
          this.blockTipSamples.shift();
        }
      }
    }
  }

  private recordBlockProductionEvent(count: number, mode: OperatingMode): void {
    if (!Number.isFinite(count) || count <= 0) return;
    const nowMs = Date.now();
    this.blockProductionEvents.push({ timestampMs: nowMs, count: Math.round(count), mode });
    const cutoff30d = nowMs - 30 * 86_400_000;
    while (this.blockProductionEvents.length > 0 && this.blockProductionEvents[0].timestampMs < cutoff30d) {
      this.blockProductionEvents.shift();
    }
  }

  private computeDashboardTelemetry(): DashboardTelemetryState {
    const nowMs = Date.now();
    const isMainnet = this.state.mode === 'mainnet';
    const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const rs = this.state.rewardStrategy;
    const lw = this.state.liveDaemonWallet;
    const rg = this.state.resourceGuard;

    // 1. Node & Sync Health (strict live reachability in Mainnet; simulated startup state in Simulation)
    const nodeDaemonReachable = isMainnet
      ? this.nodeDaemonReachable
      : this.state.startupController.nodePhase.running;
    const walletDaemonReachable = isMainnet
      ? lw.daemonReachable || this.liveWalletRpcConnected
      : this.state.startupController.walletPhase.running;

    // 2. Network Pulse (observed average block time from passive tip ring buffer)
    let observedAvgBlockTimeSeconds: number | null = null;
    if (this.blockTipSamples.length >= 2) {
      const first = this.blockTipSamples[0];
      const last = this.blockTipSamples[this.blockTipSamples.length - 1];
      const deltaBlocks = last.height - first.height;
      const deltaSec = last.timestampSec - first.timestampSec;
      if (deltaBlocks > 0 && deltaSec > 0) {
        const avg = deltaSec / deltaBlocks;
        if (avg >= 10 && avg <= 1200) {
          observedAvgBlockTimeSeconds = Number(avg.toFixed(1));
        }
      }
    }
    const currentHeight = isMainnet
      ? this.state.benchmark.liveChainHeight ??
        this.state.configSync.indexer.liveChainHeight ??
        this.state.sharedNodeDaemon.chainHeight
      : this.state.simBlockHeight;

    // 3. Fleet Yield & Block Production
    const totalPledgeMl = Number(activePools.reduce((s, p) => s + p.pledgeMl, 0).toFixed(2));
    const totalCompoundedMl = Number(
      activePools.reduce((s, p) => s + p.compoundedPledgeRewardsMl, 0).toFixed(2)
    );
    const totalSelfDelegatedMl = Number(
      activePools.reduce((s, p) => s + p.selfDelegation.stakedMl, 0).toFixed(2)
    );
    const totalExternalDelegatedMl = Number(
      activePools.reduce((s, p) => s + p.externalDelegatedMl, 0).toFixed(2)
    );
    const totalFleetStakeMl = Number(
      activePools.reduce((s, p) => s + p.totalStakeMl, 0).toFixed(2)
    );
    const perPoolBlocksProduced = this.state.pools.reduce((s, p) => s + (p.blocksSigned || 0), 0);
    const totalBlocksProduced = isMainnet
      ? Math.max(perPoolBlocksProduced, this.mainnetAccountTotalBlocksProduced)
      : perPoolBlocksProduced;

    const cut24h = nowMs - 86_400_000;
    const cut7d = nowMs - 7 * 86_400_000;
    const cut30d = nowMs - 30 * 86_400_000;
    let blocks24h = 0;
    let blocks7d = 0;
    let blocks30d = 0;
    for (const ev of this.blockProductionEvents) {
      if (ev.mode !== this.state.mode) continue;
      if (ev.timestampMs >= cut30d) blocks30d += ev.count;
      if (ev.timestampMs >= cut7d) blocks7d += ev.count;
      if (ev.timestampMs >= cut24h) blocks24h += ev.count;
    }

    const networkTotalStakeMl = this.state.benchmark.liveNetworkStakeMl ?? 189_000_000;
    const blocksPerMonth = 21_600; // 720 blocks/day * 30 days
    const avgRewardMl = getAverageBlockRewardOverSpan(currentHeight, blocksPerMonth);
    let estMonthlyYieldMl = 0;
    for (const pool of activePools) {
      if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
      if (pool.totalStakeMl <= 0) continue;
      const expectedBlocksMonth = blocksPerMonth * (pool.effectiveBalanceMl / networkTotalStakeMl);
      const grossMonthMl = expectedBlocksMonth * avgRewardMl;
      const costFeeMl = Math.min(grossMonthMl, expectedBlocksMonth * pool.costPerBlockMl);
      const remainder = Math.max(0, grossMonthMl - costFeeMl);
      const marginFeeMl = remainder * (pool.marginRatioPct / 100);
      const delegatorPoolShare = remainder - marginFeeMl;
      const operatorOwnRatio =
        (pool.pledgeMl + pool.compoundedPledgeRewardsMl + pool.selfDelegation.stakedMl) /
        pool.totalStakeMl;
      estMonthlyYieldMl += costFeeMl + marginFeeMl + delegatorPoolShare * operatorOwnRatio;
    }
    estMonthlyYieldMl = Number(estMonthlyYieldMl.toFixed(2));
    const estDailyYieldMl = Number((estMonthlyYieldMl / 30).toFixed(2));

    // 4. Autopilot & Harvest Queue
    const activeHarvestTriggerMl =
      rs.mode === 'hold_and_accumulate' ? rs.harvestThresholdMl : rs.sweepThresholdMl;
    let eligiblePoolCount = 0;
    let inMempoolCooldownCount = 0;
    let latestHarvestMs = 0;
    let latestHarvestIso: string | null = null;
    let totalAutoHarvestedMl = 0;
    for (const pool of this.state.pools) {
      totalAutoHarvestedMl += pool.selfDelegation.totalHarvestedMl;
      if (pool.selfDelegation.lastHarvestAt) {
        const ts = Date.parse(pool.selfDelegation.lastHarvestAt);
        if (Number.isFinite(ts) && ts > latestHarvestMs) {
          latestHarvestMs = ts;
          latestHarvestIso = pool.selfDelegation.lastHarvestAt;
        }
      }
      if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
      if (!pool.selfDelegation.enabled) continue;
      if (isMainnet && !pool.selfDelegation.delegationId) continue;
      const lastMs = pool.selfDelegation.lastHarvestAt
        ? Date.parse(pool.selfDelegation.lastHarvestAt)
        : 0;
      const inCooldown =
        Boolean(pool.selfDelegation.pendingHarvestTxId) ||
        (Number.isFinite(lastMs) && lastMs > 0 && nowMs - lastMs < 300_000);
      if (inCooldown) {
        inMempoolCooldownCount += 1;
        continue;
      }
      if (pool.selfDelegation.pendingRewardsMl >= activeHarvestTriggerMl) {
        eligiblePoolCount += 1;
      }
    }
    const nextBatchCount = Math.min(eligiblePoolCount, AUTOPILOT_MAX_HARVESTS_PER_TICK);
    const remainingAfterNextBatch = Math.max(0, eligiblePoolCount - nextBatchCount);
    const nextAutopilotSyncInSeconds =
      isMainnet && this.lastMainnetAutopilotWallMs !== null
        ? Math.max(0, Math.ceil((this.lastMainnetAutopilotWallMs + 30_000 - nowMs) / 1000))
        : null;

    // 5. RPC & Indexer Telemetry (100% passive from existing calls & 120s cache)
    const walletRpcAvgLatencyMs =
      this.walletRpcLatenciesMs.length > 0
        ? Math.round(
            this.walletRpcLatenciesMs.reduce((a, b) => a + b, 0) /
              this.walletRpcLatenciesMs.length
          )
        : null;
    let indexerFreshPoolCount = 0;
    let indexerStalePoolCount = 0;
    const activeOnChainCount = activePools.filter(
      (p) => !p.poolAddress.startsWith('pending-tx:')
    ).length;
    for (const cached of this.mainnetIndexerCache.values()) {
      if (nowMs - cached.fetchedAtMs < INDEXER_CACHE_TTL_MS) {
        indexerFreshPoolCount += 1;
      } else {
        indexerStalePoolCount += 1;
      }
    }
    const uncachedActive = Math.max(0, activeOnChainCount - this.mainnetIndexerCache.size);
    if (isMainnet && uncachedActive > 0) {
      indexerStalePoolCount += uncachedActive;
    }

    // 6. Fleet Alerts & Anomalies
    const anomalies: DashboardAnomalyItem[] = [];
    if (rg.lowDiskBrake.emergencyBrakeActive) {
      anomalies.push({
        id: 'low-disk-brake',
        severity: 'critical',
        title: `Low-Disk Emergency Brake (${rg.metrics.ssdFreeGb.toFixed(1)} GB free)`,
        detail: 'Free SSD space dropped under 5 GB — new pool launches paused.',
        targetTab: 'protection',
      });
    }
    if (rg.hardwareLimit.liveRamPressureBlocked) {
      anomalies.push({
        id: 'ram-pressure-brake',
        severity: 'critical',
        title: `Live RAM Pressure Gate (${rg.metrics.ramUsedPct}% used)`,
        detail: `RAM exceeded the ${rg.hardwareLimit.liveRamPressureBrakePct}% threshold — new pool creation paused.`,
        targetTab: 'protection',
      });
    }
    if (this.state.safeguards.clockDrift.alertActive) {
      anomalies.push({
        id: 'clock-drift',
        severity: 'critical',
        title: `PoS Clock Drift Exceeded (${(this.state.safeguards.clockDrift.driftMs / 1000).toFixed(2)}s)`,
        detail: `System clock exceeds Mintlayer ±${(this.state.safeguards.clockDrift.maxAllowedDriftMs / 1000).toFixed(1)}s PoS slot tolerance — resync Windows Time.`,
        targetTab: 'protection',
      });
    }
    const exposedAnom = this.state.hostExposureAudit?.exposedRpcSockets ?? [];
    if (exposedAnom.length > 0) {
      anomalies.push({
        id: 'exposed-rpc-socket',
        severity: 'critical',
        title: `Exposed Non-Loopback RPC Socket (${exposedAnom.length})`,
        detail: exposedAnom
          .map((s) => `${s.processName} listening on ${s.localAddress}:${s.localPort}`)
          .join('; '),
        targetTab: 'protection',
      });
    }
    const vpnStatusAnom = this.state.vpnGuardStatus;
    const vpnCfgAnom = this.state.vpnGuardConfig;
    if (
      vpnStatusAnom &&
      (vpnStatusAnom.vpnLinkState === 'split_tunnel_leak' ||
        vpnStatusAnom.stakingPausedByVpnGuard ||
        (vpnCfgAnom?.requireVpnForStaking && !vpnStatusAnom.vpnDetected))
    ) {
      anomalies.push({
        id: 'vpn-guard-alert',
        severity: 'critical',
        title:
          vpnStatusAnom.vpnLinkState === 'split_tunnel_leak'
            ? 'VPN Split-Tunnel Leak Detected'
            : vpnStatusAnom.stakingPausedByVpnGuard
              ? 'Staking Paused by VPN Guard (Manual Resume Required)'
              : 'Required VPN Tunnel Not Detected',
        detail:
          vpnStatusAnom.summary ||
          'Verify your VPN tunnel adapter and split-tunneling settings in PC & VPN Protection.',
        targetTab: 'protection',
      });
    }
    if (this.state.windowsUpdateGuard?.pendingReboot) {
      anomalies.push({
        id: 'windows-reboot-pending',
        severity: 'warning',
        title: 'Windows Update Reboot Pending',
        detail:
          this.state.windowsUpdateGuard.summary ||
          'Windows Update has queued a reboot; Mainnet hot wallet will require manual unlock after restart.',
        targetTab: 'protection',
      });
    }
    if (
      this.state.upsPower &&
      (this.state.upsPower.powerSource === 'battery' || this.state.upsPower.powerSource === 'ups')
    ) {
      anomalies.push({
        id: 'power-on-battery',
        severity: this.state.upsPower.quiesceTriggered ? 'critical' : 'warning',
        title: `Host Running on ${this.state.upsPower.powerSource.toUpperCase()} Power${this.state.upsPower.batteryPercent !== null ? ` (${this.state.upsPower.batteryPercent}%)` : ''}`,
        detail: this.state.upsPower.quiesceTriggered
          ? 'Critical battery/UPS threshold reached — graceful daemon quiesce triggered.'
          : `Monitoring battery/UPS threshold (${this.state.upsPower.criticalPowerThresholdPct}%) for safe graceful quiesce.`,
        targetTab: 'protection',
      });
    }
    if (isMainnet && (lw.walletLocked || this.walletLockState === 'locked')) {
      anomalies.push({
        id: 'wallet-locked',
        severity: 'critical',
        title: 'PC Hot Staking Wallet Locked',
        detail: 'Unlock wallet-rpc-daemon in Wallets & Keys Vault to resume signing & harvesting.',
        targetTab: 'vault',
      });
    } else if (isMainnet && lw.daemonReachable && lw.walletOpen && this.walletLockState === 'unknown') {
      anomalies.push({
        id: 'wallet-lock-unverified',
        severity: 'warning',
        title: 'PC Hot Wallet Lock Status Unverified',
        detail: 'Explicitly unlock wallet-rpc-daemon or confirm active staking before creating pools or harvesting.',
        targetTab: 'vault',
      });
    } else if (isMainnet && !lw.daemonReachable) {
      anomalies.push({
        id: 'daemon-offline',
        severity: 'critical',
        title: 'Local wallet-rpc-daemon Unreachable',
        detail: lw.lastError || `No response on ${this.state.sharedNodeDaemon.walletRpcBindAddress}.`,
        targetTab: 'protection',
      });
    }
    if (this.state.configSync.coreUpdater.daemonVersionSkewDetected) {
      anomalies.push({
        id: 'daemon-version-skew',
        severity: this.state.configSync.coreUpdater.daemonVersionSkewCritical ? 'critical' : 'warning',
        title: this.state.configSync.coreUpdater.daemonVersionSkewCritical
          ? 'Mixed Core <1.5.0 / >=1.5.0 Daemons Detected'
          : 'Mintlayer Core Daemon Version Skew',
        detail:
          this.state.configSync.coreUpdater.daemonVersionSkewWarning ||
          'node-daemon.exe and wallet-rpc-daemon.exe versions do not match — upgrade both binaries together.',
        targetTab: 'protection',
      });
    }
    const coreCompatAnom = this.state.configSync.coreUpdater.coreCompatibility;
    if (
      this.state.configSync.coreUpdater.status === 'unsupported_newer_core' ||
      coreCompatAnom?.status === 'unsupported_newer_core' ||
      coreCompatAnom?.status === 'prerelease_blocked'
    ) {
      anomalies.push({
        id: 'core-compatibility-blocked',
        severity: 'critical',
        title: coreCompatAnom?.headline || 'Unsupported Mintlayer Core Version Detected',
        detail:
          coreCompatAnom?.detail ||
          'A Mintlayer Core release outside ML-PoolOps’s tested compatibility range (>=1.5.0 <1.6.0) was detected. Check TheFlyingHotDog/ml-poolops GitHub Releases before upgrading Core.',
        targetTab: 'protection',
      });
    }
    const v150Upgrade = this.state.configSync.coreUpdater.v150UpgradeReadiness;
    if (isMainnet && v150Upgrade?.upgradeRequired && !this.state.configSync.coreUpdater.daemonVersionSkewCritical) {
      anomalies.push({
        id: 'core-v150-upgrade',
        severity: v150Upgrade.severity === 'critical' ? 'critical' : 'warning',
        title:
          v150Upgrade.blocksRemaining !== null
            ? `Core v1.5.x (${RECOMMENDED_CORE_VERSION}) Upgrade Needed (${v150Upgrade.blocksRemaining.toLocaleString()} blocks to #806,500)`
            : `Core v1.5.x (${RECOMMENDED_CORE_VERSION}) Upgrade Needed Before Block #806,500`,
        detail: v150Upgrade.detail,
        targetTab: 'protection',
      });
    }
    if (this.state.sharedNodeDaemon.syncProgressPct < 100 || this.isInitialBlockDownload === true) {
      anomalies.push({
        id: 'sync-drift',
        severity: 'warning',
        title: `Node Syncing (${this.state.sharedNodeDaemon.syncProgressPct.toFixed(1)}%)`,
        detail:
          this.isInitialBlockDownload === true
            ? 'Initial Block Download (IBD) active — block production, launches, and binary swaps wait until 100% sync. Never force-kill node-daemon during IBD.'
            : 'Block production & new launches wait until shared node-daemon reaches 100% tip sync.',
        targetTab: 'protection',
      });
    }
    if (this.state.safeguards.peerFirewall.peerWarningActive) {
      anomalies.push({
        id: 'low-peers',
        severity: 'warning',
        title: `Low P2P Peer Count (${this.state.safeguards.peerFirewall.activePeerCount} peers)`,
        detail: 'Below recommended 4-peer minimum — check VPN city pinning or TCP 3031 firewall rule.',
        targetTab: 'protection',
      });
    }
    const pendingColdMap = this.state.pendingColdDecommissionRequests;
    const pendingColdList = Object.values(pendingColdMap);
    for (const req of pendingColdList) {
      anomalies.push({
        id: `cold-decomm-${req.poolId}`,
        severity: 'warning',
        title: `Cold Decommission Signature Pending (${req.poolLabel})`,
        detail: 'Scan the unsigned PTX QR with Mintlayer AIO Cold Vault to complete decommission.',
        targetTab: 'vault',
        poolId: req.poolId,
      });
    }
    for (const pool of activePools) {
      if (pool.state === 'DECOMMISSIONING' && !pendingColdMap[pool.poolAddress]) {
        anomalies.push({
          id: `decomm-${pool.id}`,
          severity: 'warning',
          title: `${pool.label} Awaiting Decommission Confirmation`,
          detail: 'Pool decommission initiated — awaiting Cold Vault broadcast & on-chain confirmation.',
          targetTab: 'vault',
          poolId: pool.id,
        });
      }
      if (pool.state === 'CREATING_POOL') {
        const ageMs = nowMs - Date.parse(pool.createdAt || this.engineStartedAtIso);
        if (Number.isFinite(ageMs) && ageMs > 10 * 60_000) {
          anomalies.push({
            id: `stuck-create-${pool.id}`,
            severity: 'warning',
            title: `${pool.label} Confirmation Delayed (>10m)`,
            detail: 'CreateStakePool tx still awaiting block confirmation in wallet-rpc-daemon.',
            targetTab: 'command',
            poolId: pool.id,
          });
        }
      }
      if (pool.state === 'OVERSATURATED_HOLD') {
        anomalies.push({
          id: `oversat-${pool.id}`,
          severity: 'warning',
          title: `${pool.label} Oversaturated (${pool.saturationPct.toFixed(1)}%)`,
          detail:
            pool.holdPolicy.type === 'indefinite'
              ? `Holding indefinitely (${pool.yieldDilutionPct.toFixed(1)}% yield dilution).`
              : `Hold countdown active before auto-decommission (${pool.yieldDilutionPct.toFixed(1)}% dilution).`,
          targetTab: 'oversaturation',
          poolId: pool.id,
        });
      }
      if (
        isMainnet &&
        pool.state === 'STAKING_ACTIVE' &&
        pool.selfDelegation.enabled &&
        pool.selfDelegation.stakedMl > 0 &&
        pool.selfDelegation.pendingRewardsMl === 0
      ) {
        const refIso = pool.selfDelegation.lastHarvestAt || pool.createdAt;
        const stalledMs = refIso ? nowMs - Date.parse(refIso) : 0;
        if (Number.isFinite(stalledMs) && stalledMs > 48 * 3_600_000) {
          anomalies.push({
            id: `stalled-rewards-${pool.id}`,
            severity: 'warning',
            title: `${pool.label} Stalled Rewards (>48h)`,
            detail: 'No pending self-delegation rewards observed in >48h — verify staking_status & peers.',
            targetTab: 'command',
            poolId: pool.id,
          });
        }
      }
    }
    if (this.indexer429Count > 0) {
      anomalies.push({
        id: 'indexer-429',
        severity: 'warning',
        title: `Indexer Rate-Limit Hits (${this.indexer429Count} × HTTP 429)`,
        detail: 'Staggered 120s cache is throttling external requests; local wallet-rpc-daemon balances remain live.',
        targetTab: 'audit',
      });
    }
    if (this.walletRpcErrorCount > 0 && this.walletRpcLastError && isMainnet) {
      anomalies.push({
        id: 'rpc-errors',
        severity: 'warning',
        title: `Recent Local RPC Errors (${this.walletRpcErrorCount})`,
        detail: this.walletRpcLastError.slice(0, 140),
        targetTab: 'audit',
      });
    }

    return {
      nodeHealth: {
        nodeDaemonReachable,
        walletDaemonReachable,
        isInitialBlockDownload: this.isInitialBlockDownload,
        uptimeSeconds: Math.max(0, Math.floor((nowMs - this.engineStartedAtMs) / 1000)),
        engineStartedAt: this.engineStartedAtIso,
      },
      networkPulse: {
        currentHeight,
        targetBlockTimeSeconds: BLOCK_TIME_SECONDS,
        observedAvgBlockTimeSeconds,
        lastBlockTimestamp: this.lastBlockTimestampIso,
        sampleCount: this.blockTipSamples.length,
      },
      fleetYield: {
        activePoolCount: activePools.length,
        totalPledgeMl,
        totalCompoundedMl,
        totalSelfDelegatedMl,
        totalExternalDelegatedMl,
        totalFleetStakeMl,
        blocks24h,
        blocks7d,
        blocks30d,
        totalBlocksProduced,
        windowSource: isMainnet ? 'observed_session' : 'simulation',
        estDailyYieldMl,
        estMonthlyYieldMl,
      },
      harvestQueue: {
        eligiblePoolCount,
        nextBatchCount,
        remainingAfterNextBatch,
        inMempoolCooldownCount,
        maxPerTick: AUTOPILOT_MAX_HARVESTS_PER_TICK,
        pacingMs: AUTOPILOT_HARVEST_PACING_MS,
        lastHarvestAt: latestHarvestIso,
        lastBatchDispatchedCount: this.lastHarvestBatchDispatched,
        lastBatchRunAt: this.lastHarvestBatchRunAt,
        totalAutoHarvestedMl: Number(totalAutoHarvestedMl.toFixed(2)),
        nextAutopilotSyncInSeconds,
      },
      rpcIndexer: {
        walletRpcLastLatencyMs: this.walletRpcLastLatencyMs,
        walletRpcAvgLatencyMs,
        walletRpcTotalCalls: this.walletRpcTotalCalls,
        walletRpcErrorCount: this.walletRpcErrorCount,
        walletRpcLastError: this.walletRpcLastError,
        walletRpcLastSuccessAt: this.walletRpcLastSuccessAt,
        nodeRpcLastLatencyMs: this.nodeRpcLastLatencyMs,
        indexerFreshPoolCount,
        indexerStalePoolCount,
        indexerTotalTrackedPools: this.mainnetIndexerCache.size,
        indexerBatchSizePerTick: INDEXER_MAX_POOLS_PER_TICK,
        indexerCacheTtlSeconds: Math.round(INDEXER_CACHE_TTL_MS / 1000),
        indexerCursorIndex: this.mainnetIndexerCursor,
        indexer429Count: this.indexer429Count,
        indexerErrorCount: this.indexerErrorCount,
        indexerLastBatchDurationMs: this.indexerLastBatchDurationMs,
        indexerLastBatchAt: this.indexerLastBatchAt,
      },
      anomalies: anomalies.slice(0, 12),
    };
  }

  public async refreshMainnetIndexer(): Promise<void> {
    const probe = await probeMintlayerMainnetIndexer();
    const prevLocalHeight =
      this.state.mode === 'mainnet' && this.nodeDaemonReachable
        ? this.state.sharedNodeDaemon.chainHeight
        : 0;
    const effectiveHeight =
      probe.chainHeight !== null
        ? prevLocalHeight > 0
          ? Math.max(prevLocalHeight, probe.chainHeight)
          : probe.chainHeight
        : prevLocalHeight > 0
          ? prevLocalHeight
          : null;
    this.state.benchmark = buildDefaultBenchmark({
      ...probe,
      chainHeight: effectiveHeight,
    });
    if (effectiveHeight && effectiveHeight > 0 && this.state.mode === 'mainnet') {
      this.state.sharedNodeDaemon.chainHeight = effectiveHeight;
      this.hasConfirmedMainnetTipHeight = true;
    }
    if (probe.chainHeight && probe.tipTimestamp) {
      const tsSec = Math.floor(Date.parse(probe.tipTimestamp) / 1000);
      if (Number.isFinite(tsSec)) {
        this.recordBlockTipObservation(probe.chainHeight, tsSec);
      }
    }
  }

  private appendLog(
    category: AuditLogEntry['category'],
    summary: string,
    detail: string,
    severity: AuditLogEntry['severity'] = 'info',
    rpcMethod?: string,
    poolId?: string
  ): void {
    const entry: AuditLogEntry = {
      id: `log-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      simBlockHeight: this.getActiveBlockHeight(),
      category,
      rpcMethod,
      poolId,
      summary,
      detail,
      severity,
    };
    this.state.auditLogs.unshift(entry);
    if (this.state.auditLogs.length > 150) {
      this.state.auditLogs.length = 150;
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.tickHandle !== null) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    if (this.mainnetLoopHandle !== null) {
      clearInterval(this.mainnetLoopHandle);
      this.mainnetLoopHandle = null;
    }
    if (this.startupProbesTimer !== null) {
      clearTimeout(this.startupProbesTimer);
      this.startupProbesTimer = null;
    }
    if (this.upsPowerPollTimer !== null) {
      clearTimeout(this.upsPowerPollTimer);
      this.upsPowerPollTimer = null;
    }
    if (this.windowsUpdatePollTimer !== null) {
      clearInterval(this.windowsUpdatePollTimer);
      this.windowsUpdatePollTimer = null;
    }
    if (this.hostExposurePollTimer !== null) {
      clearInterval(this.hostExposurePollTimer);
      this.hostExposurePollTimer = null;
    }
    if (this.thermalGuardPollTimer !== null) {
      clearInterval(this.thermalGuardPollTimer);
      this.thermalGuardPollTimer = null;
    }
    if (this.ransomwareCanaryPollTimer !== null) {
      clearInterval(this.ransomwareCanaryPollTimer);
      this.ransomwareCanaryPollTimer = null;
    }
    if (this.ssdSmartPollTimer !== null) {
      clearInterval(this.ssdSmartPollTimer);
      this.ssdSmartPollTimer = null;
    }
    if (this.binaryIntegrityPollTimer !== null) {
      clearInterval(this.binaryIntegrityPollTimer);
      this.binaryIntegrityPollTimer = null;
    }
    if (this.backupGuardPollTimer !== null) {
      clearInterval(this.backupGuardPollTimer);
      this.backupGuardPollTimer = null;
    }
    if (this.recoveryTimer !== null) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.vpnRecoveryTimer !== null) {
      clearTimeout(this.vpnRecoveryTimer);
      this.vpnRecoveryTimer = null;
    }
    this.vpnNetworkGuard.dispose();
    this.fullStackUpdateEngine.dispose();
    this.startupController.dispose();
    this.configUpdateEngine.dispose();
    this.pcResourceGuard.dispose();
    this.safeguards.dispose();
    this.vaultCrypto.dispose();
  }

  /**
   * Executes a genuine ordered daemon quiesce on Live Mainnet:
   *   1. `staking_stop` on local wallet-rpc-daemon (Account 0)
   *   2. `wallet_close` on local wallet-rpc-daemon (flushes wallet SQLite cleanly)
   *   3. `node_shutdown` on local node-daemon (IBD-safe graceful LMDB flush)
   * Never fabricates daemon-stopped booleans when RPC calls fail or daemons are unreachable.
   */
  public async executeGracefulDaemonStop(reason: string): Promise<{
    ok: boolean;
    stakingStoppedViaRpc: boolean;
    walletClosedViaRpc: boolean;
    nodeShutdownViaRpc: boolean;
    daemonsActuallyStopped: boolean;
    walletStoppedFirstAt: string | null;
    nodeStoppedSecondAt: string | null;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const drain = await this.awaitMainnetTxMutexWithTimeout(5_000);
    if (!drain.drained) {
      warnings.push('An in-flight Mainnet RPC transaction did not finish within 5s before quiesce.');
    }

    if (this.state.mode !== 'mainnet') {
      const t1 = new Date().toISOString();
      const t2 = new Date().toISOString();
      this.appendLog(
        'lifecycle',
        `Simulated daemon quiesce recorded (${reason})`,
        'Simulation Mode active — no live node-daemon or wallet-rpc-daemon RPC shutdown was sent.',
        'info'
      );
      return {
        ok: true,
        stakingStoppedViaRpc: false,
        walletClosedViaRpc: false,
        nodeShutdownViaRpc: false,
        daemonsActuallyStopped: true,
        walletStoppedFirstAt: t1,
        nodeStoppedSecondAt: t2,
        warnings,
      };
    }

    let stakingStoppedViaRpc = false;
    let walletClosedViaRpc = false;
    let nodeShutdownViaRpc = false;
    let walletStoppedFirstAt: string | null = null;
    let nodeStoppedSecondAt: string | null = null;

    // 1. Stop staking on Account 0 first
    const stopStakingRpc = await this.callLocalMintlayerRpc(
      'wallet',
      'staking_stop',
      { account: 0 },
      3_000
    );
    if (stopStakingRpc.ok) {
      stakingStoppedViaRpc = true;
      this.operatorPausedMainnetStaking = true;
      this.state.liveDaemonWallet.stakingStatus = 'paused';
      for (const p of this.state.pools) {
        if (p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD') {
          p.state = 'PAUSED_MAINTENANCE';
        }
      }
      this.userDataStore.saveMainnetPools(this.state.pools);
    } else {
      warnings.push(
        `wallet-rpc-daemon staking_stop did not confirm: ${stopStakingRpc.error || 'unreachable'}`
      );
    }

    // 2. Close hot wallet cleanly before stopping node-daemon
    const closeWalletRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_close', [], 3_000);
    if (closeWalletRpc.ok) {
      walletClosedViaRpc = true;
      this.state.liveDaemonWallet.walletOpen = false;
      this.state.liveDaemonWallet.stakingStatus = 'paused';
    } else {
      warnings.push(
        `wallet-rpc-daemon wallet_close did not confirm: ${closeWalletRpc.error || 'unreachable'}`
      );
    }
    if (stakingStoppedViaRpc || walletClosedViaRpc) {
      walletStoppedFirstAt = new Date().toISOString();
    }

    // 3. Request IBD-safe graceful shutdown of node-daemon
    const nodeStopRpc = await this.callLocalMintlayerRpc('node', 'node_shutdown', [], 3_000);
    if (nodeStopRpc.ok) {
      nodeShutdownViaRpc = true;
      nodeStoppedSecondAt = new Date().toISOString();
      this.nodeDaemonReachable = false;
    } else {
      warnings.push(
        `node-daemon node_shutdown did not confirm: ${nodeStopRpc.error || 'unreachable'}`
      );
    }

    const daemonsActuallyStopped =
      nodeShutdownViaRpc && (stakingStoppedViaRpc || walletClosedViaRpc);

    this.persistLocalUserProfile();
    this.appendLog(
      'lifecycle',
      daemonsActuallyStopped
        ? `Graceful Daemon Stop confirmed via RPC (${reason})`
        : `Graceful Daemon Stop partially confirmed (${reason})`,
      `staking_stop=${stakingStoppedViaRpc} · wallet_close=${walletClosedViaRpc} · node_shutdown=${nodeShutdownViaRpc}${warnings.length > 0 ? ` · ${warnings.join('; ')}` : ''}`,
      daemonsActuallyStopped ? 'success' : 'warning',
      nodeShutdownViaRpc ? 'node_shutdown' : 'staking_stop'
    );

    return {
      ok: daemonsActuallyStopped,
      stakingStoppedViaRpc,
      walletClosedViaRpc,
      nodeShutdownViaRpc,
      daemonsActuallyStopped,
      walletStoppedFirstAt,
      nodeStoppedSecondAt,
      warnings,
    };
  }

  /**
   * Honest Desktop Safe Shutdown (C2, M16):
   * - Always awaits active `mainnetTxMutex` (bounded timeout) and flushes persisted profile/pools.
   * - `hud_only`: closes HUD & timers cleanly while truthfully reporting daemons keep running.
   * - `stop_staking_and_daemons`: genuinely calls `staking_stop` -> `wallet_close` -> `node_shutdown`
   *   via local 127.0.0.1 RPC on Live Mainnet and reports exact verified booleans.
   */
  public async executeGracefulShutdown(
    mode: ShutdownMode = 'hud_only'
  ): Promise<SafeShutdownResult> {
    const resolvedMode: ShutdownMode =
      mode === 'stop_staking_and_daemons' ? 'stop_staking_and_daemons' : 'hud_only';
    const warnings: string[] = [];

    const mutexDrain = await this.awaitMainnetTxMutexWithTimeout(5_000);
    if (!mutexDrain.drained) {
      warnings.push('In-flight Mainnet RPC transaction exceeded 5s shutdown drain window.');
    }

    // Flush persisted local profile and Mainnet pools before stopping timers
    try {
      this.persistLocalUserProfile();
      if (this.state.mode === 'mainnet') {
        this.userDataStore.saveMainnetPools(this.state.pools);
      }
    } catch {
      warnings.push('Unable to flush local user profile during shutdown.');
    }

    if (resolvedMode === 'hud_only') {
      const rec = this.startupController.recordCleanShutdown({
        mode: 'hud_only',
        daemonsActuallyStopped: false,
        stakingStoppedViaRpc: false,
        nodeShutdownViaRpc: false,
      });
      this.dispose();
      return {
        ok: true,
        mode: 'hud_only',
        daemonsActuallyStopped: false,
        stakingStoppedViaRpc: false,
        nodeShutdownViaRpc: false,
        walletStoppedFirstAt: null,
        nodeStoppedSecondAt: null,
        verifiedCleanFlush: false,
        shutdownAt: rec.shutdownAt,
        timersDisposed: true,
        summary: rec.summary,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const stopRes = await this.executeGracefulDaemonStop(
      'Desktop Safe Quit (Stop Staking & Daemons)'
    );
    warnings.push(...stopRes.warnings);

    const rec = this.startupController.recordCleanShutdown({
      mode: 'stop_staking_and_daemons',
      daemonsActuallyStopped: stopRes.daemonsActuallyStopped,
      stakingStoppedViaRpc: stopRes.stakingStoppedViaRpc,
      nodeShutdownViaRpc: stopRes.nodeShutdownViaRpc,
      walletStoppedFirstAt: stopRes.walletStoppedFirstAt,
      nodeStoppedSecondAt: stopRes.nodeStoppedSecondAt,
      error: !stopRes.daemonsActuallyStopped && warnings.length > 0 ? warnings[0] : undefined,
    });
    this.dispose();

    return {
      ok: stopRes.ok,
      mode: 'stop_staking_and_daemons',
      daemonsActuallyStopped: rec.daemonsActuallyStopped,
      stakingStoppedViaRpc: rec.stakingStoppedViaRpc,
      nodeShutdownViaRpc: rec.nodeShutdownViaRpc,
      walletStoppedFirstAt: rec.walletStoppedFirstAt,
      nodeStoppedSecondAt: rec.nodeStoppedSecondAt,
      verifiedCleanFlush: rec.verifiedCleanFlush,
      shutdownAt: rec.shutdownAt,
      timersDisposed: true,
      summary: rec.summary,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  public prepareGracefulShutdown(): {
    shutdownAt: string;
    shutdownOrder: ['wallet-rpc-daemon', 'node-daemon'];
    timersDisposed: boolean;
    walletStoppedFirstAt: string | null;
    nodeStoppedSecondAt: string | null;
    verifiedCleanFlush: boolean;
    daemonsActuallyStopped: boolean;
    summary: string;
  } {
    const rec = this.startupController.recordCleanShutdown({
      mode: 'hud_only',
      daemonsActuallyStopped: false,
      stakingStoppedViaRpc: false,
      nodeShutdownViaRpc: false,
    });
    this.dispose();
    return {
      shutdownAt: rec.shutdownAt,
      shutdownOrder: ['wallet-rpc-daemon', 'node-daemon'],
      timersDisposed: true,
      walletStoppedFirstAt: rec.walletStoppedFirstAt,
      nodeStoppedSecondAt: rec.nodeStoppedSecondAt,
      verifiedCleanFlush: rec.verifiedCleanFlush,
      daemonsActuallyStopped: rec.daemonsActuallyStopped,
      summary: rec.summary,
    };
  }

  private startTicker(): void {
    if (this.tickHandle) clearInterval(this.tickHandle);
    // Tick every 1.5 seconds of wall-clock time for Simulation Mode
    this.tickHandle = setInterval(() => {
      this.stepSimulation(1.5);
    }, 1500);

    if (this.mainnetLoopHandle) clearInterval(this.mainnetLoopHandle);
    // Safe 30-second Live Mainnet sync & optional autopilot harvest/launch loop (strictly guarded by mutex)
    this.mainnetLoopHandle = setInterval(() => {
      if (this.state.mode === 'mainnet') {
        void this.stepMainnetAutopilot();
      }
    }, 30_000);
  }

  private stepSimulation(wallSeconds: number): void {
    // In Live Mainnet mode, NEVER fabricate synthetic rewards, random external delegation changes,
    // fake unbonding countdowns, or synthetic pool spawns.
    if (this.state.mode === 'mainnet') {
      this.recomputeDerivedState();
      return;
    }

    if (!this.state.autopilotEnabled) return;
    // Pause new staking operations whenever StartupController or FullStackUpdateEngine is stopping/swapping/recovering
    if (this.state.startupController.phase !== 'staking_active') return;
    const swapPhase = this.state.fullStackUpdater.coreBinaryUpdate.phase;
    if (
      swapPhase === 'stopping_wallet_first' ||
      swapPhase === 'stopping_node_second' ||
      swapPhase === 'swapping_versioned_bin' ||
      swapPhase === 'relaunching_sync_order' ||
      swapPhase === 'health_timeout_rollback'
    ) {
      return;
    }

    // Advance simulated time according to simSpeed (1x, 100x, 1000x)
    const speedMultiplier = this.state.mode === 'simulation' ? this.state.simSpeed : 1;
    // At 1000x speed, 1.5s wall = 1,500s sim (~12.5 blocks, ~25 min).
    // Also add an extra scaling factor for 1000x so multi-day hold timers & 7,200-block unbonding can be witnessed smoothly in test runs
    const effectiveSimSeconds =
      speedMultiplier === 1000
        ? wallSeconds * 43_200 // 12 sim-hours per 1.5s wall at 1,000x test speed!
        : speedMultiplier === 100
          ? wallSeconds * 1_800 // 30 sim-minutes per 1.5s wall at 100x test speed!
          : wallSeconds;

    this.state.simElapsedSeconds += effectiveSimSeconds;
    const blocksDelta = Math.max(
      speedMultiplier === 1 ? (Math.random() < 0.02 ? 1 : 0) : Math.round(effectiveSimSeconds / BLOCK_TIME_SECONDS),
      0
    );
    this.state.simBlockHeight += blocksDelta;
    this.state.sharedNodeDaemon.chainHeight = this.state.simBlockHeight;

    const now = new Date().toISOString();

    for (const pool of this.state.pools) {
      this.recalcPoolMetrics(pool);

      // 1. Handle active staking & oversaturation monitoring
      if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
        // Accrue realistic proportional rewards when blocks advance
        if (blocksDelta > 0) {
          // Assume ~280M ML total network stake reference for block win probability
          const networkTotalStakeMl = this.state.benchmark.liveNetworkStakeMl ?? 189_000_000;
          const winProbPerBlock = pool.effectiveBalanceMl / networkTotalStakeMl;
          const expectedWins = blocksDelta * winProbPerBlock;
          const wins =
            Math.floor(expectedWins) + (Math.random() < expectedWins % 1 ? 1 : 0);

          if (wins > 0) {
            pool.blocksSigned += wins;
            this.recordBlockProductionEvent(wins, 'simulation');
            this.lastBlockTimestampIso = new Date().toISOString();
            const activeBlockHeight = this.state.simBlockHeight;
            const spanStart = Math.max(0, activeBlockHeight - blocksDelta + 1);
            const grossBlockMl = wins * getAverageBlockRewardOverSpan(spanStart, blocksDelta);
            const costFee = Math.min(grossBlockMl, wins * pool.costPerBlockMl);
            const remainder = Math.max(0, grossBlockMl - costFee);
            const marginFee = remainder * (pool.marginRatioPct / 100);
            const delegatorPoolShare = remainder - marginFee;

            // Pledge earns operator fees + proportional share of delegatorPoolShare (compounds inside pool!)
            const pledgeShareRatio =
              pool.totalStakeMl > 0
                ? (pool.pledgeMl + pool.compoundedPledgeRewardsMl) / pool.totalStakeMl
                : 1;
            const pledgeEarned = costFee + marginFee + delegatorPoolShare * pledgeShareRatio;
            pool.compoundedPledgeRewardsMl = Number(
              (pool.compoundedPledgeRewardsMl + pledgeEarned).toFixed(4)
            );

            // Self-delegation earns proportional share (harvestable without decommissioning!)
            if (pool.selfDelegation.enabled && pool.selfDelegation.stakedMl >= 1 && pool.totalStakeMl > 0) {
              const selfShareRatio = pool.selfDelegation.stakedMl / pool.totalStakeMl;
              const selfEarned = delegatorPoolShare * selfShareRatio;
              pool.selfDelegation.pendingRewardsMl = Number(
                (pool.selfDelegation.pendingRewardsMl + selfEarned).toFixed(4)
              );
            }
          }
        }

        // Autonomous Self-Delegation Reward Harvesting
        // Hold & Accumulate batches by harvestThresholdMl to avoid dozens of tiny 7,200-block (~10-day) locks.
        // Sweep Mode routes when pending >= sweepThresholdMl.
        const activeHarvestTriggerMl =
          this.state.rewardStrategy.mode === 'hold_and_accumulate'
            ? this.state.rewardStrategy.harvestThresholdMl
            : this.state.rewardStrategy.sweepThresholdMl;

        if (
          pool.selfDelegation.enabled &&
          pool.selfDelegation.pendingRewardsMl >= activeHarvestTriggerMl
        ) {
          const harvestAmt = pool.selfDelegation.pendingRewardsMl;
          pool.selfDelegation.totalHarvestedMl = Number(
            (pool.selfDelegation.totalHarvestedMl + harvestAmt).toFixed(4)
          );
          pool.selfDelegation.pendingRewardsMl = 0;
          pool.selfDelegation.lastHarvestAt = now;

          if (this.state.rewardStrategy.mode === 'hold_and_accumulate') {
            this.state.vault.stagingVaultBalanceMl = Number(
              (this.state.vault.stagingVaultBalanceMl + harvestAmt).toFixed(2)
            );
            const targetThreshold = Math.max(
              this.getMinLaunchThresholdMl(),
              this.state.rewardStrategy.customLaunchThresholdMl
            );
            const pct = Math.min(
              100,
              Math.round((this.state.vault.stagingVaultBalanceMl / Math.max(1, targetThreshold)) * 100)
            );
            const nextPoolNum = this.getNextPoolNumber();
            this.safeguards.recordIncomingStagingUtxo(1);
            this.recordTaxEvent(
              'reward_harvest',
              pool.label,
              harvestAmt,
              ESTIMATED_NETWORK_FEE_ML,
              'Staging Vault (Next-Pool Reserve)',
              `Batched self-delegation harvest into Next-Pool Reserve (${pct}% toward Pool #${nextPoolNum})`
            );
            this.appendLog(
              'harvest',
              `${pool.label} batched ${harvestAmt.toFixed(2)} ${this.unitLabel()} — added to Next-Pool Reserve (${pct}% toward Pool #${nextPoolNum})`,
              `Batched delegation_withdraw (${pool.selfDelegation.delegationId}) at >= ${activeHarvestTriggerMl} ${this.unitLabel()} harvest threshold into Staging Vault (${this.state.vault.stagingVaultBalanceMl.toLocaleString()} / ${targetThreshold.toLocaleString()} ${this.unitLabel()}).`,
              'success',
              'delegation_withdraw',
              pool.id
            );
          } else {
            this.state.rewardStrategy.totalSweptToMainWalletMl = Number(
              (this.state.rewardStrategy.totalSweptToMainWalletMl + harvestAmt).toFixed(2)
            );
            const targetMain = this.getEffectiveMainWalletForDisplay();
            const shortMain = this.formatShortAddress(targetMain);
            this.recordTaxEvent(
              'reward_harvest',
              pool.label,
              harvestAmt,
              ESTIMATED_NETWORK_FEE_ML,
              targetMain,
              'Direct Sweep Mode delegation reward payout to Main Wallet'
            );
            this.appendLog(
              'harvest',
              `${pool.label} earned ${harvestAmt.toFixed(2)} ${this.unitLabel()} — swept directly to your Main Wallet (${shortMain})`,
              `Executed delegation_withdraw (${pool.selfDelegation.delegationId}) -> Main Wallet ${targetMain}. Pool remains online.`,
              'success',
              'delegation_withdraw',
              pool.id
            );
          }
        }

        // Oversaturation trigger check
        this.recalcPoolMetrics(pool);
        const isOver = pool.saturationPct >= pool.oversaturationThresholdPct;

        if (isOver) {
          if (pool.state === 'STAKING_ACTIVE') {
            pool.state = 'OVERSATURATED_HOLD';
            pool.oversaturatedSinceSimSeconds = this.state.simElapsedSeconds;
            if (pool.holdPolicy.type === 'days') {
              pool.holdRemainingSeconds = pool.holdPolicy.days * 86_400;
            } else {
              pool.holdRemainingSeconds = null; // Indefinite
            }
            this.appendLog(
              'oversaturation',
              `${pool.label} crossed ${pool.oversaturationThresholdPct}% oversaturation (${pool.saturationPct.toFixed(1)}%)`,
              pool.holdPolicy.type === 'indefinite'
                ? `Hold policy is Indefinite — pool stays online while displaying ${pool.yieldDilutionPct.toFixed(1)}% yield dilution telemetry.`
                : `Started ${pool.holdPolicy.days}-day oversaturation hold timer before automatic decommissioning.`,
              'warning',
              undefined,
              pool.id
            );
          } else if (pool.state === 'OVERSATURATED_HOLD' && pool.holdPolicy.type === 'days') {
            pool.holdRemainingSeconds = Math.max(
              0,
              (pool.holdRemainingSeconds ?? pool.holdPolicy.days * 86_400) - effectiveSimSeconds
            );
            if (pool.holdRemainingSeconds <= 0) {
              // Hold timer expired while still oversaturated -> trigger full decommissioning (Simulation mode only in stepSimulation)
              void this.initiateDecommissionUnlocked(
                pool,
                `Oversaturation hold timer (${pool.holdPolicy.days}d) expired while pool remained at ${pool.saturationPct.toFixed(1)}% saturation.`
              );
            }
          }
        } else if (pool.state === 'OVERSATURATED_HOLD') {
          // Saturation dropped back below threshold before timer expired -> auto reset!
          pool.state = 'STAKING_ACTIVE';
          pool.oversaturatedSinceSimSeconds = null;
          pool.holdRemainingSeconds = null;
          this.appendLog(
            'oversaturation',
            `${pool.label} dropped below ${pool.oversaturationThresholdPct}% — hold timer auto-reset`,
            `Current saturation is ${pool.saturationPct.toFixed(1)}%. Resumed normal active staking.`,
            'success',
            undefined,
            pool.id
          );
        }
      }

      // 2. Handle 7,200-block (~10-day) unbonding lock progression
      if (pool.state === 'UNBONDING_LOCK' && blocksDelta > 0) {
        pool.unbondingBlocksRemaining = Math.max(
          0,
          pool.unbondingBlocksRemaining - blocksDelta
        );
        if (pool.unbondingBlocksRemaining === 0) {
          pool.state = 'SWEPT_COMPLETE';
          const unlockedTotal = Number(
            (pool.pledgeMl + pool.compoundedPledgeRewardsMl).toFixed(2)
          );
          // Decommissioned pool pledges + compounded pledge rewards unlock directly to the external
          // Cold Decommission Address (never into the hot Staging Vault or Main Wallet sweep reserve).
          this.recordTaxEvent(
            'unbonding_maturity_sweep',
            pool.label,
            unlockedTotal,
            ESTIMATED_NETWORK_FEE_ML,
            pool.coldDecommissionAddress,
            '7,200-block unbonding maturity complete — unlocked pledge + compounded rewards returned to Cold Wallet'
          );
          this.appendLog(
            'lifecycle',
            `${pool.label} finished 10-day unbonding — ${unlockedTotal.toLocaleString()} ${this.unitLabel()} returned safely to Cold Wallet`,
            `7,200-block maturity reached. Unlocked pledge + compounded rewards routed to Cold Decommission Address (${pool.coldDecommissionAddress}).`,
            'success',
            'staking_sweep_delegation',
            pool.id
          );
        }
      }

      pool.lastUpdatedAt = now;
    }

    // Process smooth reserve sweep when in Sweep Mode, or auto-spawn new pool in Hold & Accumulate Mode
    this.processRewardStrategyCycle();
    this.recomputeDerivedState();
  }

  private processRewardStrategyCycle(): void {
    const rs = this.state.rewardStrategy;

    // Mode A — Smooth Switching: sweep any pending spendable reserve to Main Wallet on the next cycle
    if (rs.mode === 'sweep_to_wallet' && this.state.vault.stagingVaultBalanceMl > 0 && rs.pendingUnlockedSweepMl > 0) {
      const sweepAmount = Number(this.state.vault.stagingVaultBalanceMl.toFixed(2));
      this.state.vault.stagingVaultBalanceMl = 0;
      rs.nextPoolReserveMl = 0;
      rs.pendingUnlockedSweepMl = 0;
      rs.totalSweptToMainWalletMl = Number((rs.totalSweptToMainWalletMl + sweepAmount).toFixed(2));
      const targetMain = this.getEffectiveMainWalletForDisplay();
      const shortMain = this.formatShortAddress(targetMain);
      this.recordTaxEvent(
        'reward_sweep',
        'Staging Vault Reserve',
        sweepAmount,
        ESTIMATED_NETWORK_FEE_ML,
        targetMain,
        'Sweep Mode reserve payout to Main Wallet'
      );
      this.appendLog(
        'harvest',
        `Swept ${sweepAmount.toLocaleString()} ${this.unitLabel()} spendable reserve to your Main Wallet (${shortMain})`,
        `Sweep Mode active — routed all spendable Staging Vault reserve directly to ${targetMain}.`,
        'success',
        'delegation_withdraw'
      );
      return;
    }

    // Mode B — Hold & Accumulate: auto-spawn next pool in Simulation mode once reserve covers pledge + self-delegation + fee buffer
    if (rs.mode === 'hold_and_accumulate' && this.state.mode === 'simulation') {
      void this.tryAutoSpawnPoolFromReserveUnlocked(false);
    }
  }

  private roundCleanMl(value: number, minVal = 0): number {
    if (!Number.isFinite(value)) return minVal;
    const clamped = Math.max(minVal, value);
    if (clamped >= 10) return Math.round(clamped);
    return Number(clamped.toFixed(2));
  }

  private mlFromUsd(usdAmount: number, effectivePrice: number, minMl = 1): number {
    const safePrice = Math.max(0.0001, effectivePrice);
    const raw = usdAmount / safePrice;
    return this.roundCleanMl(raw, minMl);
  }

  private computeAdaptivePresets(effectivePrice: number): OrchestratorState['rewardStrategy']['adaptivePresets'] {
    const feeSafeMinMl = Math.max(1, Math.ceil(ESTIMATED_NETWORK_FEE_ML * 100)); // keeps fee < 1% of harvest
    const harvestFrequentMl = this.mlFromUsd(25, effectivePrice, feeSafeMinMl);
    const harvestBalancedMl = this.mlFromUsd(100, effectivePrice, feeSafeMinMl);
    const harvestBatchSaverMl = this.mlFromUsd(500, effectivePrice, feeSafeMinMl);

    const launchFastestSelfMl = this.mlFromUsd(25, effectivePrice, 1);
    const launchBalancedSelfMl = this.mlFromUsd(1_000, effectivePrice, 1);
    const launchPeakMatchSelfMl = 40_000;

    const floor = this.getMinLaunchThresholdMl();
    return {
      harvestFrequentMl,
      harvestBalancedMl,
      harvestBatchSaverMl,
      launchFastestSelfMl,
      launchFastestTotalMl: Number((floor + launchFastestSelfMl).toFixed(2)),
      launchBalancedSelfMl,
      launchBalancedTotalMl: Number((floor + launchBalancedSelfMl).toFixed(2)),
      launchPeakMatchSelfMl,
      launchPeakMatchTotalMl: floor + launchPeakMatchSelfMl,
    };
  }

  private syncPriceAndAdaptiveThresholds(): void {
    const rs = this.state.rewardStrategy;
    const mult = this.state.mode === 'simulation' ? rs.simPriceMultiplier : 1;
    const effectivePrice = Number(Math.max(0.0001, rs.baseMlUsdPrice * mult).toFixed(6));
    rs.effectiveMlUsdPrice = effectivePrice;
    this.state.globalConfig.referenceMlUsdPrice = effectivePrice;
    this.state.globalConfig.targetMonthlyProfitUsd = Number(
      (this.state.globalConfig.targetMonthlyProfitMl * effectivePrice).toFixed(2)
    );

    const presets = this.computeAdaptivePresets(effectivePrice);
    rs.adaptivePresets = presets;

    if (!rs.autoAdjustWithPrice) return;

    // Auto-adjust Minimum Harvest Threshold for USD-anchored presets (or custom USD anchor)
    if (rs.harvestPreset === 'frequent_25_usd') {
      rs.harvestThresholdMl = presets.harvestFrequentMl;
    } else if (rs.harvestPreset === 'balanced_100_usd') {
      rs.harvestThresholdMl = presets.harvestBalancedMl;
    } else if (rs.harvestPreset === 'batch_500_usd') {
      rs.harvestThresholdMl = presets.harvestBatchSaverMl;
    } else if (rs.harvestPreset === 'custom' && rs.harvestCustomUsdAnchor !== null) {
      rs.harvestThresholdMl = this.mlFromUsd(rs.harvestCustomUsdAnchor, effectivePrice, 1);
    }

    // Auto-adjust New Pool Launch Threshold self-delegation portion while preserving 40,000 ML pledge + 25 ML fee floor
    const floor = this.getMinLaunchThresholdMl();
    if (rs.launchPreset === 'fastest_25_usd') {
      rs.launchSelfDelegationMl = presets.launchFastestSelfMl;
      rs.customLaunchThresholdMl = presets.launchFastestTotalMl;
    } else if (rs.launchPreset === 'balanced_1000_usd') {
      rs.launchSelfDelegationMl = presets.launchBalancedSelfMl;
      rs.customLaunchThresholdMl = presets.launchBalancedTotalMl;
    } else if (rs.launchPreset === 'peak_match_40k') {
      rs.launchSelfDelegationMl = presets.launchPeakMatchSelfMl;
      rs.customLaunchThresholdMl = presets.launchPeakMatchTotalMl;
    } else if (rs.launchPreset === 'custom' && rs.launchSelfCustomUsdAnchor !== null) {
      const nextSelf =
        rs.launchSelfCustomUsdAnchor <= 0
          ? 0
          : this.mlFromUsd(rs.launchSelfCustomUsdAnchor, effectivePrice, 1);
      rs.launchSelfDelegationMl = nextSelf;
      rs.customLaunchThresholdMl = Number((floor + nextSelf).toFixed(2));
    }
  }

  private getMinLaunchThresholdMl(): number {
    // Mintlayer's mandatory 40,000 ML protocol pledge + 25 ML fee buffer.
    // Self-delegation is freely adjustable from 0 ML (1 ML recommended) up to 560,000+ ML.
    return MIN_PLEDGE_ML + FEE_BUFFER_PER_POOL_ML;
  }

  private computeLaunchPlan(
    thresholdMl: number,
    _activePoolCount: number
  ): {
    poolsToSpawn: number;
    pledgePerPoolMl: number;
    selfDelegationPerPoolMl: number;
    totalDeployCostMl: number;
    summary: string;
  } {
    const minFloor = this.getMinLaunchThresholdMl();
    const clampedTarget = Math.max(minFloor, this.roundCleanMl(thresholdMl, minFloor));
    const unit = this.unitLabel();
    const initialSelf = Math.max(0, Number((clampedTarget - minFloor).toFixed(2)));
    const totalDeployCostMl = Number((minFloor + initialSelf).toFixed(2));

    let selfDescriptor = `${initialSelf.toLocaleString()} ${unit} self-delegation`;
    if (initialSelf === 0) {
      selfDescriptor = `0 ${unit} self (Pure Compound)`;
    } else if (initialSelf === 40_000) {
      selfDescriptor = `40,000 ${unit} self (Peak Balance Match)`;
    }

    return {
      poolsToSpawn: 1,
      pledgePerPoolMl: MIN_PLEDGE_ML,
      selfDelegationPerPoolMl: initialSelf,
      totalDeployCostMl,
      summary: `Launches 1 pool (${MIN_PLEDGE_ML.toLocaleString()} ${unit} pledge + ${selfDescriptor} + ${FEE_BUFFER_PER_POOL_ML} ${unit} fee)`,
    };
  }

  private async tryAutoSpawnPoolFromReserveUnlocked(forceManualLaunch = false): Promise<{
    ok: boolean;
    error?: string;
    spawnedCount?: number;
  }> {
    if (this.state.mode === 'mainnet' && !forceManualLaunch) {
      return {
        ok: false,
        spawnedCount: 0,
        error:
          'Autonomous background Mainnet staking_create_pool is disabled by safety policy. Click "Launch Ready Pool" or use confirmed POST /api/mainnet/create-pool to deploy Mainnet pools.',
      };
    }
    if (this.state.mode === 'mainnet') {
      const gateEpoch = this.modeEpoch;
      const integrityGate = await this.binaryIntegrityGuard.assertPreOpIntegrity(
        'launchReadyPools'
      );
      this.state.binaryIntegrity = integrityGate.status;
      if (!integrityGate.allowed) {
        this.recomputeDerivedState();
        return {
          ok: false,
          spawnedCount: 0,
          error:
            integrityGate.reason ||
            'Blocked Mainnet pool launch due to runtime binary integrity mismatch.',
        };
      }
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== gateEpoch) {
        return {
          ok: false,
          spawnedCount: 0,
          error: 'Mode changed during Mainnet pre-launch verification.',
        };
      }
    }
    const rs = this.state.rewardStrategy;
    const cfg = this.state.globalConfig;
    const minFloor = this.getMinLaunchThresholdMl();
    rs.minLaunchThresholdMl = minFloor;
    this.syncPriceAndAdaptiveThresholds();
    rs.customLaunchThresholdMl = Math.max(minFloor, this.roundCleanMl(rs.customLaunchThresholdMl, minFloor));

    const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const remainingCap = Math.max(0, rs.maxPoolCap - activePools.length);

    if (remainingCap <= 0) {
      rs.autoSpawnBlockedReason = null;
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      return { ok: false, error: `Max Pool Cap (${rs.maxPoolCap} pools) is already reached.` };
    }

    if (this.state.vault.stagingVaultBalanceMl < rs.customLaunchThresholdMl) {
      rs.autoSpawnBlockedReason = null;
      rs.readyToLaunchPool = false;
      rs.readyPoolsCount = 0;
      return {
        ok: false,
        error: `Staging Vault needs ${Math.ceil(rs.customLaunchThresholdMl - this.state.vault.stagingVaultBalanceMl).toLocaleString()} more ${this.unitLabel()} to reach your ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} launch threshold.`,
      };
    }

    const plan = this.computeLaunchPlan(rs.customLaunchThresholdMl, activePools.length);

    // Check hardware cap for at least 1 pool, and trim batch size if hardware cap is tighter
    let allowedPoolsToSpawn = plan.poolsToSpawn;
    while (allowedPoolsToSpawn > 0) {
      const guardCheck = this.pcResourceGuard.canScalePoolsTo(
        activePools.length + allowedPoolsToSpawn,
        activePools.length,
        this.state.mode === 'simulation'
      );
      if (guardCheck.allowed) break;
      if (allowedPoolsToSpawn === 1) {
        rs.autoSpawnBlockedReason =
          guardCheck.reason || 'Paused by PC Resource Guard safety limit.';
        rs.readyToLaunchPool = false;
        rs.readyPoolsCount = 0;
        return { ok: false, error: rs.autoSpawnBlockedReason };
      }
      allowedPoolsToSpawn -= 1;
    }

    rs.autoSpawnBlockedReason = null;

    // Notify & Hold (Manual Go): hold funds safely in Staging Vault until operator clicks "Launch Ready Pool"
    if (rs.launchBehavior === 'manual_hold' && !forceManualLaunch) {
      rs.readyToLaunchPool = true;
      rs.readyPoolsCount = allowedPoolsToSpawn;
      if (!this.manualHoldNotifiedAtReserve) {
        this.manualHoldNotifiedAtReserve = true;
        this.appendLog(
          'lifecycle',
          `Next-Pool Reserve reached ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} — holding for your manual Launch click`,
          `Notify & Hold is enabled (${plan.summary}). Click "Launch Ready Pool" whenever you are ready to deploy.`,
          'info'
        );
      }
      return { ok: true, spawnedCount: 0 };
    }

    const costPerPool =
      allowedPoolsToSpawn === plan.poolsToSpawn
        ? plan.totalDeployCostMl / plan.poolsToSpawn
        : minFloor;
    const totalDeployCost = Number((costPerPool * allowedPoolsToSpawn).toFixed(2));
    const selfDelegationPerPool =
      allowedPoolsToSpawn === 1 ? plan.selfDelegationPerPoolMl : cfg.defaultSelfDelegationMl;

    // In Live Mainnet mode, route every pool creation through local 127.0.0.1 wallet-rpc-daemon
    // BEFORE mutating any state; abort cleanly if the local daemon is unreachable.
    if (this.state.mode === 'mainnet') {
      if (!forceManualLaunch) {
        return {
          ok: false,
          error:
            'Autonomous background Mainnet staking_create_pool is disabled by safety policy. Click "Launch Ready Pool" or use confirmed POST /api/mainnet/create-pool to deploy Mainnet pools.',
        };
      }
      const epoch = this.modeEpoch;
      const coldAddr = this.state.vault.coldDecommissionAddress.trim();
      const mainAddr = this.state.vault.mainWalletDepositAddress.trim();
      const coldValid = validateMintlayerAddress(coldAddr, ['mtc']);
      if (!coldValid.valid) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: invalid Cold Decommission address (${coldValid.error}).`,
        };
      }
      if (mainAddr && coldAddr.toLowerCase() === mainAddr.toLowerCase()) {
        return {
          ok: false,
          error:
            'Refused Live Mainnet staking_create_pool: Cold Decommission Address must be distinct from Main Wallet Deposit Address.',
        };
      }

      await this.probeLiveDaemonWallet();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Mode changed during Mainnet pre-launch verification.' };
      }
      const lw = this.state.liveDaemonWallet;
      if (!lw.daemonReachable || !lw.walletOpen) {
        return {
          ok: false,
          error: 'Refused Live Mainnet staking_create_pool: local wallet-rpc-daemon wallet is not open/reachable.',
        };
      }
      if (this.walletLockState !== 'unlocked' || lw.walletLocked) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: hot wallet lock state is "${this.walletLockState}". Explicitly unlock wallet-rpc-daemon first.`,
        };
      }
      const daemonHotAddrs = await this.fetchLiveDaemonHotAddresses();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return { ok: false, error: 'Mode changed during Mainnet pre-launch verification.' };
      }
      if (daemonHotAddrs.has(coldAddr.toLowerCase())) {
        return {
          ok: false,
          error:
            'Refused Live Mainnet staking_create_pool: Cold Decommission Address belongs to local PC wallet-rpc-daemon hot wallet. Configure an external Cold Vault address.',
        };
      }

      const perPoolNeededAtoms =
        mlToAtomsFloor(MIN_PLEDGE_ML) +
        mlToAtomsFloor(selfDelegationPerPool) +
        mlToAtomsFloor(FEE_BUFFER_PER_POOL_ML);
      const totalNeededAtoms = perPoolNeededAtoms * BigInt(allowedPoolsToSpawn);
      const spendableAtoms =
        this.confirmedSpendableAtoms > 0n
          ? this.confirmedSpendableAtoms
          : mlToAtomsFloor(lw.confirmedSpendableMl);
      if (spendableAtoms < totalNeededAtoms) {
        return {
          ok: false,
          error: `Refused Live Mainnet staking_create_pool: confirmed spendable balance (${atomsToFixedDecimal(spendableAtoms, 6)} ML) is below required ${atomsToFixedDecimal(totalNeededAtoms, 6)} ML for ${allowedPoolsToSpawn} pool(s).`,
        };
      }

      const createdPools: StakingPool[] = [];
      const spawnedLabels: string[] = [];
      let pendingConfirmCount = 0;
      let nextNum = this.getNextPoolNumber();
      let loopError: string | undefined;

      try {
        for (let i = 0; i < allowedPoolsToSpawn; i++) {
          if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
            loopError = 'Aborted pool launch loop due to operating mode change.';
            break;
          }
          const beforePoolsRpc = await this.callLocalMintlayerRpc('wallet', 'staking_list_pools', { account: 0 });
          const existingPoolIds = this.extractPoolIdSet(beforePoolsRpc.ok ? beforePoolsRpc.result : []);

          const createRpc = await this.callLocalMintlayerRpc('wallet', 'staking_create_pool', {
            account: 0,
            amount: { decimal: this.formatFixedDecimalMl(MIN_PLEDGE_ML) },
            cost_per_block: { decimal: this.formatFixedDecimalMl(cfg.defaultCostPerBlockMl) },
            margin_ratio_per_thousand: this.formatMarginPerThousandPct(cfg.defaultMarginRatioPct),
            decommission_address: coldAddr,
            staker_address: null,
            vrf_public_key: null,
            options: {},
          });
          if (!createRpc.ok) {
            this.appendLog('rpc', 'Live Mainnet staking_create_pool failed', createRpc.error || 'Local daemon unreachable.', 'warning', 'staking_create_pool');
            loopError = createRpc.error || 'Local daemon unreachable.';
            break;
          }
          const creationTxId = String(
            (createRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
          ).trim();
          const actualCreateFeeMl = await this.resolveActualMainnetTxFeeMl(
            createRpc.result,
            creationTxId
          );
          this.walletSpendCanaryGuard.recordKnownOutboundSpend(
            MIN_PLEDGE_ML + (actualCreateFeeMl > 0 ? actualCreateFeeMl : 0),
            `staking_create_pool (Pool #${nextNum})`,
            creationTxId || null
          );
          const realPoolId = await this.resolveNewPoolIdAfterCreate(createRpc.result, existingPoolIds);

          const newPool = this.createMainnetPoolObject({
            index: nextNum,
            poolAddress: realPoolId || `pending-tx:${creationTxId || Date.now()}`,
            pledgeMl: MIN_PLEDGE_ML,
            selfDelegationMl: 0,
            externalDelegatedMl: 0,
            costPerBlockMl: cfg.defaultCostPerBlockMl,
            marginRatioPct: cfg.defaultMarginRatioPct,
            oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
            holdPolicy: cfg.defaultHoldPolicy,
            coldDecommissionAddress: coldAddr,
            state: realPoolId ? 'STAKING_ACTIVE' : 'CREATING_POOL',
            pendingCreationTxId: realPoolId ? null : creationTxId || null,
            pendingSelfDelegationTargetMl:
              selfDelegationPerPool > 0 ? selfDelegationPerPool : null,
          });

          // Commit & persist IMMEDIATELY after each individual on-chain pool creation succeeds
          this.state.pools.push(newPool);
          createdPools.push(newPool);
          spawnedLabels.push(newPool.label);
          if (newPool.state === 'CREATING_POOL') {
            pendingConfirmCount += 1;
          }
          const prevStagingAtoms = mlToAtomsFloor(this.state.vault.stagingVaultBalanceMl);
          const costPerPoolAtoms = mlToAtomsFloor(costPerPool);
          this.state.vault.stagingVaultBalanceMl = atomsToMlNumberFloor(
            prevStagingAtoms > costPerPoolAtoms ? prevStagingAtoms - costPerPoolAtoms : 0n,
            2
          );
          this.persistMainnetPoolsSafe(epoch);

          if (realPoolId && selfDelegationPerPool > 0) {
            await this.advancePendingMainnetSelfDelegation(newPool);
            this.persistMainnetPoolsSafe(epoch);
          }

          const createdTotalMl = atomsToMlNumberFloor(
            mlToAtomsFloor(MIN_PLEDGE_ML) + mlToAtomsFloor(newPool.selfDelegation.stakedMl),
            6
          );
          this.recordTaxEvent(
            'pool_creation',
            newPool.label,
            createdTotalMl,
            actualCreateFeeMl,
            newPool.coldDecommissionAddress,
            newPool.state === 'CREATING_POOL'
              ? `Live Mainnet CreateStakePool broadcast (${MIN_PLEDGE_ML.toLocaleString()} ML pledge; ${selfDelegationPerPool.toLocaleString()} ML self-delegation queued for block confirmation)`
              : `Live Mainnet pool creation via wallet-rpc-daemon (${MIN_PLEDGE_ML.toLocaleString()} ML pledge + ${newPool.selfDelegation.stakedMl.toLocaleString()} ML self-delegation)`,
            creationTxId
          );
          nextNum += 1;
        }
      } finally {
        if (createdPools.length > 0 && this.state.mode === 'mainnet' && this.modeEpoch === epoch) {
          const stakingStarted = await this.ensureMainnetStakingStarted();
          for (const newPool of createdPools) {
            if (newPool.state !== 'CREATING_POOL') {
              newPool.state = stakingStarted ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
            }
            this.recalcPoolMetrics(newPool);
          }
          this.state.globalConfig.targetPoolCount = this.state.pools.filter(
            (p) => p.state !== 'SWEPT_COMPLETE'
          ).length;
          this.persistMainnetPoolsSafe(epoch);
          this.safeguards.resetStagingUtxosAfterPoolLaunch();
          this.manualHoldNotifiedAtReserve = false;
        }
      }

      if (loopError) {
        return { ok: false, error: loopError, spawnedCount: createdPools.length };
      }

      this.appendLog(
        'rpc',
        pendingConfirmCount > 0
          ? `Live Mainnet broadcast ${spawnedLabels.join(', ')} — awaiting 1st block confirmation (~2 min)`
          : `Live Mainnet launched ${spawnedLabels.join(', ')} via wallet-rpc-daemon (${totalDeployCost.toLocaleString()} ML)`,
        pendingConfirmCount > 0
          ? `CreateStakePool transaction accepted by local wallet-rpc-daemon (${MIN_PLEDGE_ML.toLocaleString()} ML pledge). Autopilot will bind mpool1…, call staking_start, and auto-stake ${selfDelegationPerPool.toLocaleString()} ML self-delegation once confirmed on-chain.`
          : `Dispatched staking_create_pool (${MIN_PLEDGE_ML.toLocaleString()} ML pledge + ${selfDelegationPerPool.toLocaleString()} ML self-delegation) to 127.0.0.1 local wallet-rpc-daemon.`,
        'success',
        'staking_create_pool',
        this.state.pools[this.state.pools.length - 1]?.id
      );

      return { ok: true, spawnedCount: createdPools.length };
    }

    this.state.vault.stagingVaultBalanceMl = Number(
      Math.max(0, this.state.vault.stagingVaultBalanceMl - totalDeployCost).toFixed(2)
    );

    const spawnedLabels: string[] = [];
    for (let i = 0; i < allowedPoolsToSpawn; i++) {
      const poolNum = this.getNextPoolNumber();
      const newPool = this.createPoolObject(
        poolNum,
        MIN_PLEDGE_ML,
        selfDelegationPerPool,
        crypto.randomInt(140_000, 320_000),
        cfg.defaultCostPerBlockMl,
        cfg.defaultMarginRatioPct,
        cfg.defaultOversaturationThresholdPct,
        cfg.defaultHoldPolicy
      );
      this.state.pools.push(newPool);
      spawnedLabels.push(newPool.label);
      this.recordTaxEvent(
        'pool_creation',
        newPool.label,
        MIN_PLEDGE_ML + selfDelegationPerPool,
        FEE_BUFFER_PER_POOL_ML,
        newPool.coldDecommissionAddress,
        `${forceManualLaunch ? 'Manual Launch' : 'Auto-Grow'} pool creation (${MIN_PLEDGE_ML.toLocaleString()} pledge + ${selfDelegationPerPool.toLocaleString()} self-delegation)`
      );
    }

    this.safeguards.resetStagingUtxosAfterPoolLaunch();
    this.state.globalConfig.targetPoolCount = activePools.length + allowedPoolsToSpawn;
    this.manualHoldNotifiedAtReserve = false;

    const triggerLabel = forceManualLaunch ? 'Manual Launch' : 'Auto-Grow';
    this.appendLog(
      'lifecycle',
      `${triggerLabel} launched ${spawnedLabels.join(', ')} using ${totalDeployCost.toLocaleString()} ${this.unitLabel()} from Next-Pool Reserve`,
      `Allocated ${MIN_PLEDGE_ML.toLocaleString()} ${this.unitLabel()} pledge + ${selfDelegationPerPool.toLocaleString()} ${this.unitLabel()} self-delegation + ${FEE_BUFFER_PER_POOL_ML} ${this.unitLabel()} fee per pool (${activePools.length + allowedPoolsToSpawn}/${rs.maxPoolCap} pool cap).`,
      'success',
      'staking_create_pool',
      this.state.pools[this.state.pools.length - 1]?.id
    );

    return { ok: true, spawnedCount: allowedPoolsToSpawn };
  }

  public async launchReadyPools(): Promise<{ ok: boolean; error?: string; spawnedCount?: number }> {
    const run = async () => {
      const res = await this.tryAutoSpawnPoolFromReserveUnlocked(true);
      this.recomputeDerivedState();
      return res;
    };
    return this.state.mode === 'mainnet' ? this.withMainnetTxLock(run) : run();
  }

  /**
   * Explicit, operator-confirmed Live Mainnet pool deployment endpoint (POST /api/mainnet/create-pool).
   * Decoupled completely from parameter updates (updateGlobalConfig) and serialized under mainnetTxMutex.
   */
  public async createMainnetPoolConfirmed(opts?: {
    count?: number;
    pledgeMl?: number;
    selfDelegationMl?: number;
    costPerBlockMl?: number;
    marginRatioPct?: number;
  }): Promise<{ ok: boolean; createdCount: number; error?: string; state: OrchestratorState }> {
    return this.withMainnetTxLock(async () => {
      if (this.state.mode !== 'mainnet') {
        return {
          ok: false,
          createdCount: 0,
          error: 'Explicit Mainnet pool creation is only available in Live Mainnet mode.',
          state: this.getState(),
        };
      }

      const integrityGate = await this.binaryIntegrityGuard.assertPreOpIntegrity(
        'createMainnetPoolConfirmed'
      );
      this.state.binaryIntegrity = integrityGate.status;
      if (!integrityGate.allowed) {
        this.recomputeDerivedState();
        return {
          ok: false,
          createdCount: 0,
          error:
            integrityGate.reason ||
            'Blocked Mainnet pool creation due to runtime binary integrity mismatch.',
          state: this.getState(),
        };
      }

      const cfg = this.state.globalConfig;
      const rawCount = opts?.count ?? 1;
      if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount < 1 || rawCount > 25) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Pool creation count must be a finite integer between 1 and 25.',
          state: this.getState(),
        };
      }
      const count = Math.round(rawCount);

      const rawPledge = opts?.pledgeMl ?? cfg.defaultPledgeMl;
      if (typeof rawPledge !== 'number' || !Number.isFinite(rawPledge) || rawPledge < MIN_PLEDGE_ML) {
        return {
          ok: false,
          createdCount: 0,
          error: `Pledge must be a finite amount >= ${MIN_PLEDGE_ML.toLocaleString()} ML.`,
          state: this.getState(),
        };
      }
      const pledgeMl = Number(rawPledge.toFixed(6));

      const rawSelf = opts?.selfDelegationMl ?? cfg.defaultSelfDelegationMl;
      if (typeof rawSelf !== 'number' || !Number.isFinite(rawSelf) || rawSelf < 0) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Self-delegation must be a finite amount >= 0 ML.',
          state: this.getState(),
        };
      }
      const selfDelegationMl = rawSelf > 0 ? Number(rawSelf.toFixed(6)) : 0;

      const rawCost = opts?.costPerBlockMl ?? cfg.defaultCostPerBlockMl;
      if (typeof rawCost !== 'number' || !Number.isFinite(rawCost) || rawCost < 0 || rawCost > 100) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Cost per block must be a finite number between 0 and 100 ML.',
          state: this.getState(),
        };
      }
      const costPerBlockMl = Number(rawCost.toFixed(6));

      const rawMargin = opts?.marginRatioPct ?? cfg.defaultMarginRatioPct;
      if (typeof rawMargin !== 'number' || !Number.isFinite(rawMargin) || rawMargin < 0 || rawMargin > 100) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Margin ratio must be a finite number between 0 and 100%.',
          state: this.getState(),
        };
      }
      const marginRatioPct = Math.round(rawMargin * 10) / 10;

      const coldAddr = this.state.vault.coldDecommissionAddress.trim();
      const mainAddr = this.state.vault.mainWalletDepositAddress.trim();
      const coldValid = validateMintlayerAddress(coldAddr, ['mtc']);
      if (!coldValid.valid) {
        return {
          ok: false,
          createdCount: 0,
          error: `Invalid Cold Decommission address: ${coldValid.error}`,
          state: this.getState(),
        };
      }
      if (mainAddr && coldAddr.toLowerCase() === mainAddr.toLowerCase()) {
        return {
          ok: false,
          createdCount: 0,
          error:
            'Cold Decommission Address must be distinct from Main Wallet Deposit Address before creating Mainnet pools.',
          state: this.getState(),
        };
      }

      const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
      if (activePools.length + count > MAX_GLOBAL_FLEET_POOLS) {
        return {
          ok: false,
          createdCount: 0,
          error: `Fleet ceiling is ${MAX_GLOBAL_FLEET_POOLS} pools (currently ${activePools.length} active).`,
          state: this.getState(),
        };
      }

      const guardCheck = this.pcResourceGuard.canScalePoolsTo(
        activePools.length + count,
        activePools.length,
        false
      );
      if (!guardCheck.allowed) {
        this.appendLog(
          'watchdog',
          'PC Resource Guard blocked Mainnet pool creation',
          guardCheck.reason || 'Hardware RAM limit or 5 GB Low-Disk Emergency Brake prevented scaling.',
          'warning'
        );
        return {
          ok: false,
          createdCount: 0,
          error: guardCheck.reason || 'Blocked by PC Resource Guard.',
          state: this.getState(),
        };
      }

      const epoch = this.modeEpoch;
      await this.probeLiveDaemonWallet();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Operating mode changed during Mainnet pre-creation checks.',
          state: this.getState(),
        };
      }
      const lw = this.state.liveDaemonWallet;
      if (!lw.daemonReachable || !lw.walletOpen) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Local wallet-rpc-daemon is unreachable or no hot wallet is open.',
          state: this.getState(),
        };
      }
      if (this.walletLockState !== 'unlocked' || lw.walletLocked) {
        return {
          ok: false,
          createdCount: 0,
          error: `Hot staking wallet lock state is "${this.walletLockState}". Explicitly unlock wallet-rpc-daemon before deploying Mainnet pools.`,
          state: this.getState(),
        };
      }

      const daemonHotAddrs = await this.fetchLiveDaemonHotAddresses();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
        return {
          ok: false,
          createdCount: 0,
          error: 'Operating mode changed during Mainnet custody verification.',
          state: this.getState(),
        };
      }
      if (daemonHotAddrs.has(coldAddr.toLowerCase())) {
        return {
          ok: false,
          createdCount: 0,
          error:
            'Refused Live Mainnet pool creation: Cold Decommission Address belongs to your PC hot wallet-rpc-daemon. Configure an isolated external Cold Vault address.',
          state: this.getState(),
        };
      }

      const perPoolRequiredAtoms =
        mlToAtomsFloor(pledgeMl) +
        mlToAtomsFloor(selfDelegationMl) +
        mlToAtomsFloor(FEE_BUFFER_PER_POOL_ML);
      const totalRequiredAtoms = perPoolRequiredAtoms * BigInt(count);
      const availableAtoms =
        this.confirmedSpendableAtoms > 0n
          ? this.confirmedSpendableAtoms
          : mlToAtomsFloor(lw.confirmedSpendableMl);
      if (availableAtoms < totalRequiredAtoms) {
        return {
          ok: false,
          createdCount: 0,
          error: `Insufficient confirmed spendable balance (${atomsToFixedDecimal(availableAtoms, 6)} ML) to create ${count} pool(s); requires at least ${atomsToFixedDecimal(totalRequiredAtoms, 6)} ML (pledge + self-delegation + ${FEE_BUFFER_PER_POOL_ML} ML/pool fee buffer).`,
          state: this.getState(),
        };
      }

      const createdPools: StakingPool[] = [];
      let nextNum = this.getNextPoolNumber();
      let loopError: string | undefined;

      try {
        for (let i = 0; i < count; i++) {
          if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
            loopError = 'Aborted Mainnet pool creation loop due to mode change.';
            break;
          }
          const beforePoolsRpc = await this.callLocalMintlayerRpc('wallet', 'staking_list_pools', {
            account: 0,
          });
          const existingPoolIds = this.extractPoolIdSet(beforePoolsRpc.ok ? beforePoolsRpc.result : []);

          const createRpc = await this.callLocalMintlayerRpc('wallet', 'staking_create_pool', {
            account: 0,
            amount: { decimal: this.formatFixedDecimalMl(pledgeMl) },
            cost_per_block: { decimal: this.formatFixedDecimalMl(costPerBlockMl) },
            margin_ratio_per_thousand: this.formatMarginPerThousandPct(marginRatioPct),
            decommission_address: coldAddr,
            staker_address: null,
            vrf_public_key: null,
            options: {},
          });
          if (!createRpc.ok) {
            this.appendLog(
              'rpc',
              'Live Mainnet staking_create_pool failed',
              createRpc.error || 'Local daemon unreachable.',
              'warning',
              'staking_create_pool'
            );
            loopError = createRpc.error || 'Local daemon unreachable.';
            break;
          }

          const creationTxId = String(
            (createRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
          ).trim();
          const actualCreateFeeMl = await this.resolveActualMainnetTxFeeMl(
            createRpc.result,
            creationTxId
          );
          this.walletSpendCanaryGuard.recordKnownOutboundSpend(
            pledgeMl + (actualCreateFeeMl > 0 ? actualCreateFeeMl : 0),
            `createMainnetPoolConfirmed (Pool #${nextNum})`,
            creationTxId || null
          );
          const resolvedPoolId = await this.resolveNewPoolIdAfterCreate(createRpc.result, existingPoolIds);

          const newPool = this.createMainnetPoolObject({
            index: nextNum,
            poolAddress: resolvedPoolId || `pending-tx:${creationTxId || Date.now()}`,
            pledgeMl,
            selfDelegationMl: 0,
            externalDelegatedMl: 0,
            costPerBlockMl,
            marginRatioPct,
            oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
            holdPolicy: cfg.defaultHoldPolicy,
            coldDecommissionAddress: coldAddr,
            state: resolvedPoolId ? 'STAKING_ACTIVE' : 'CREATING_POOL',
            pendingCreationTxId: resolvedPoolId ? null : creationTxId || null,
            pendingSelfDelegationTargetMl: selfDelegationMl > 0 ? selfDelegationMl : null,
          });

          // Commit & persist IMMEDIATELY after each individual on-chain pool creation succeeds
          this.state.pools.push(newPool);
          createdPools.push(newPool);
          this.persistMainnetPoolsSafe(epoch);

          if (resolvedPoolId && selfDelegationMl > 0) {
            await this.advancePendingMainnetSelfDelegation(newPool);
            this.persistMainnetPoolsSafe(epoch);
          }

          const createdTotalMl = atomsToMlNumberFloor(
            mlToAtomsFloor(pledgeMl) + mlToAtomsFloor(newPool.selfDelegation.stakedMl),
            6
          );
          this.recordTaxEvent(
            'pool_creation',
            newPool.label,
            createdTotalMl,
            actualCreateFeeMl,
            newPool.coldDecommissionAddress,
            newPool.state === 'CREATING_POOL'
              ? `Live Mainnet CreateStakePool broadcast (${pledgeMl.toLocaleString()} ML pledge; ${selfDelegationMl.toLocaleString()} ML self-delegation queued for block confirmation)`
              : `Live Mainnet pool creation via wallet-rpc-daemon (${pledgeMl.toLocaleString()} ML pledge + ${newPool.selfDelegation.stakedMl.toLocaleString()} ML self-delegation)`,
            creationTxId
          );
          this.appendLog(
            'rpc',
            newPool.state === 'CREATING_POOL'
              ? `Broadcasted ${newPool.label} CreateStakePool (${pledgeMl.toLocaleString()} ML pledge) — awaiting 1st block confirmation`
              : `Provisioned ${newPool.label} on Live Mainnet (${pledgeMl.toLocaleString()} ML pledge)`,
            newPool.state === 'CREATING_POOL'
              ? `CreateStakePool tx accepted. Waiting for Mainnet block inclusion (~2 min) to bind mpool1… ID and stake ${selfDelegationMl.toLocaleString()} ML self-delegation.`
              : `Pool ${newPool.poolAddress} created via local wallet-rpc-daemon -> Cold Decommission ${coldAddr}.`,
            'success',
            'staking_create_pool',
            newPool.id
          );
          nextNum += 1;
        }
      } finally {
        if (createdPools.length > 0 && this.state.mode === 'mainnet' && this.modeEpoch === epoch) {
          const stakingStarted = await this.ensureMainnetStakingStarted();
          for (const newPool of createdPools) {
            if (newPool.state !== 'CREATING_POOL') {
              newPool.state = stakingStarted ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
            }
            this.recalcPoolMetrics(newPool);
          }
          this.state.globalConfig.targetPoolCount = this.state.pools.filter(
            (p) => p.state !== 'SWEPT_COMPLETE'
          ).length;
          this.persistMainnetPoolsSafe(epoch);
          this.recomputeDerivedState();
        }
      }

      if (loopError) {
        return {
          ok: false,
          createdCount: createdPools.length,
          error: loopError,
          state: this.getState(),
        };
      }
      return {
        ok: true,
        createdCount: createdPools.length,
        state: this.getState(),
      };
    });
  }

  private unitLabel(): string {
    return this.state.mode === 'simulation' ? 'simML' : 'ML';
  }

  private async initiateDecommissionUnlocked(
    pool: StakingPool,
    reason: string
  ): Promise<{
    ok: boolean;
    error?: string;
    requiresColdSignature?: boolean;
    pendingColdDecommission?: PendingColdDecommissionRequest;
  }> {
    const now = new Date().toISOString();
    const hasSelfDelegation =
      pool.selfDelegation.enabled &&
      (pool.selfDelegation.stakedMl > 0 || pool.selfDelegation.pendingRewardsMl > 0);
    const mainDest = this.getEffectiveMainWalletForDisplay();
    let selfDelegationAlreadyRecorded = false;
    let decommTxId = '';
    let actualDecommFeeMl = this.state.mode === 'mainnet' ? 0 : ESTIMATED_NETWORK_FEE_ML;

    const recordCompletedSelfDelegationSweep = (txId?: string, actualFeeMl?: number) => {
      if (selfDelegationAlreadyRecorded || !hasSelfDelegation) return;
      selfDelegationAlreadyRecorded = true;
      const pendingRewardsAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
      const pendingRewards = atomsToMlNumberFloor(pendingRewardsAtoms, 6);
      const sweptSelf = atomsToMlNumberFloor(
        mlToAtomsFloor(pool.selfDelegation.stakedMl) + pendingRewardsAtoms,
        6
      );
      pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
        mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + pendingRewardsAtoms,
        6
      );
      if (pendingRewards > 0) {
        this.state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
          mlToAtomsFloor(this.state.rewardStrategy.totalSweptToMainWalletMl) + pendingRewardsAtoms,
          6
        );
        this.recordTaxEvent(
          'reward_harvest',
          pool.label,
          pendingRewards,
          actualFeeMl ?? (this.state.mode === 'mainnet' ? 0 : ESTIMATED_NETWORK_FEE_ML),
          mainDest,
          `Pre-decommission self-delegation reward sweep for ${pool.label}`,
          txId || ''
        );
      }
      pool.selfDelegation.pendingRewardsMl = 0;
      pool.selfDelegation.stakedMl = 0;
      pool.selfDelegation.enabled = false;
      pool.selfDelegation.lastHarvestAt = now;
      pool.selfDelegation.pendingHarvestTxId = null;
      pool.selfDelegation.preHarvestBalanceMl = null;
      pool.selfDelegation.pendingHarvestAmountMl = null;
      this.mainnetIndexerCache.delete(pool.poolAddress);
      this.appendLog(
        'rpc',
        `Swept self-delegation (${sweptSelf} ${this.unitLabel()}) prior to decommissioning ${pool.label}`,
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

    // In Live Mainnet mode, verify RPC calls against local wallet-rpc-daemon before mutating state
    if (this.state.mode === 'mainnet') {
      const poolIdCheck = validateMintlayerAddress(pool.poolAddress, ['mpool']);
      if (!poolIdCheck.valid) {
        return {
          ok: false,
          error: `Invalid Pool ID (mpool1...) for decommissioning: ${poolIdCheck.error}`,
        };
      }
      // Check whether coldDecommissionAddress is owned by local wallet-rpc-daemon FIRST so we can build
      // the unsigned cold-decommission hex BEFORE sweeping self-delegation (prevents orphaned sweep on hex error).
      const addrShowRpc = await this.callLocalMintlayerRpc('wallet', 'address_show', {
        account: 0,
        include_change_addresses: true,
      });
      const daemonAddresses = this.extractAddressList(addrShowRpc.ok ? addrShowRpc.result : []);
      const isColdKeyOwnedByDaemon = daemonAddresses.some(
        (a) => a.toLowerCase() === pool.coldDecommissionAddress.trim().toLowerCase()
      );

      if (!isColdKeyOwnedByDaemon) {
        // 1. Build & persist anchored unsigned Cold Decommission PTX with single-use broadcastNonce & callbackUrl.
        //    DO NOT sweep self-delegation here: defer staking_sweep_delegation until AFTER cold signing & broadcast
        //    succeed so an aborted cold signing never prematurely locks self-delegated ML for 7,200 blocks.
        const reqRes = await this.requestColdDecommissionHex(pool.poolAddress);
        if (!reqRes.ok || !reqRes.unsignedHex || !reqRes.pendingColdDecommission) {
          return {
            ok: false,
            error: reqRes.error || 'Unable to build unsigned cold-decommission request.',
          };
        }

        if (hasSelfDelegation && pool.selfDelegation.delegationId) {
          this.deferredSelfDelegationSweepPoolIds.add(pool.poolAddress);
          this.appendLog(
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
        this.recalcPoolMetrics(pool);
        this.persistMainnetPoolsSafe();
        this.appendLog(
          'rpc',
          `Action Required in Mintlayer AIO: Sign Cold Decommission for ${pool.label}`,
          `Cold Decommission key (${pool.coldDecommissionAddress}) is protected externally outside this PC. Open Wallets & Keys Vault to scan the generated QR code with Mintlayer AIO Cold Decommission Vault and broadcast.`,
          'critical',
          'staking_decommission_pool_request',
          pool.id
        );
        this.recomputeDerivedState();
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
        const sweepRpc = await this.callLocalMintlayerRpc('wallet', 'staking_sweep_delegation', {
          account: 0,
          destination_address: mainDest,
          delegation_id: pool.selfDelegation.delegationId,
          options: {},
        });
        if (!sweepRpc.ok) {
          this.appendLog(
            'rpc',
            `Live Mainnet staking_sweep_delegation failed for ${pool.label}`,
            sweepRpc.error || 'Local daemon unreachable.',
            'warning',
            'staking_sweep_delegation',
            pool.id
          );
          return { ok: false, error: sweepRpc.error };
        }
        const sweepTxId = String(
          (sweepRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
        ).trim();
        const actualSweepFeeMl = await this.resolveActualMainnetTxFeeMl(sweepRpc.result, sweepTxId);
        if (actualSweepFeeMl > 0) {
          this.walletSpendCanaryGuard.recordKnownOutboundSpend(
            actualSweepFeeMl,
            `staking_sweep_delegation fee (${pool.label})`,
            sweepTxId || null
          );
        }
        recordCompletedSelfDelegationSweep(sweepTxId, actualSweepFeeMl);
        this.userDataStore.saveMainnetPools(this.state.pools);
      }

      const decommRpc = await this.callLocalMintlayerRpc('wallet', 'staking_decommission_pool', {
        account: 0,
        pool_id: pool.poolAddress,
        output_address: pool.coldDecommissionAddress,
        options: {},
      });
      if (!decommRpc.ok) {
        this.appendLog(
          'rpc',
          `Live Mainnet staking_decommission_pool failed for ${pool.label}`,
          decommRpc.error || 'Local daemon unreachable.',
          'warning',
          'staking_decommission_pool',
          pool.id
        );
        return { ok: false, error: decommRpc.error };
      }
      decommTxId = String(
        (decommRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
      ).trim();
      actualDecommFeeMl = await this.resolveActualMainnetTxFeeMl(decommRpc.result, decommTxId);
      if (actualDecommFeeMl > 0) {
        this.walletSpendCanaryGuard.recordKnownOutboundSpend(
          actualDecommFeeMl,
          `staking_decommission_pool fee (${pool.label})`,
          decommTxId || null
        );
      }
    }

    // Step 1 (Simulation / fallback): Record self-delegation withdrawal if not already recorded above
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
      (this.state.mode === 'mainnet'
        ? this.hasConfirmedMainnetTipHeight
          ? this.getActiveBlockHeight()
          : null
        : this.getActiveBlockHeight());
    pool.unbondingBlocksRemaining = UNBONDING_BLOCKS;
    pool.unbondingTotalBlocks = UNBONDING_BLOCKS;
    pool.holdRemainingSeconds = null;
    pool.oversaturationDeadlineMs = null;
    pool.externalDelegatedMl = 0;
    this.recalcPoolMetrics(pool);
    if (this.state.mode === 'mainnet') {
      delete this.state.pendingColdDecommissionRequests[pool.poolAddress];
      this.pendingColdDecommMeta.delete(pool.poolAddress);
      this.deferredSelfDelegationSweepPoolIds.delete(pool.poolAddress);
      this.syncLegacyPendingColdDecommissionPointer();
      this.persistPendingColdDecommStore();
      this.persistMainnetPoolsSafe();
    }

    const decommAmountMl = atomsToMlNumberFloor(
      mlToAtomsFloor(pool.pledgeMl) + mlToAtomsFloor(pool.compoundedPledgeRewardsMl),
      6
    );
    this.recordTaxEvent(
      'pool_decommission',
      pool.label,
      decommAmountMl,
      actualDecommFeeMl,
      pool.coldDecommissionAddress,
      `${reason} Entered 7,200-block (~10-day) unbonding lock.`,
      decommTxId || undefined
    );

    this.appendLog(
      'rpc',
      `Decommissioned ${pool.label} — 7,200-block (~10-day) lockup started`,
      `${reason} Broadcasted staking_decommission_pool (${pool.poolAddress}) -> Cold Decommission Address ${pool.coldDecommissionAddress}.`,
      'critical',
      'staking_decommission_pool',
      pool.id
    );
    return { ok: true };
  }

  // --- Public API Methods ---

  public getState(): OrchestratorState {
    this.recomputeDerivedState();
    return this.state;
  }

  public async setModeSerialized(mode: OperatingMode): Promise<{ ok: boolean; error?: string }> {
    return this.withMainnetTxLock(async () => this.setMode(mode));
  }

  public setMode(mode: OperatingMode): { ok: boolean; error?: string } {
    if (mode === 'mainnet') {
      // Cancel any pending simulation watchdog drill timers and clear all subsystem drills cleanly
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      if (this.vpnRecoveryTimer !== null) {
        clearTimeout(this.vpnRecoveryTimer);
        this.vpnRecoveryTimer = null;
      }
      this.activeWatchdogSimDrill = { reboot: false, vpn: false };
      this.state.watchdogStatus.indexerBackoffSeconds = 0;
      this.syncWatchdogDerivedStatus();

      if (this.pcResourceGuard.getState().metrics.telemetrySource === 'drill_override') {
        this.pcResourceGuard.triggerDrill('normal');
      }
      this.safeguards.resetSimulationDrills();
      void this.configUpdateEngine.resetSimulationDrillState();
      this.fullStackUpdateEngine.resetSimulationDrillState();
      this.startupController.resetSimulationDrillState();
    }
    this.recomputeDerivedState();
    if (mode === 'mainnet') {
      const mainClean = this.state.vault.mainWalletDepositAddress.trim();
      const coldClean = this.state.vault.coldDecommissionAddress.trim();
      const mainMtcOk = validateMintlayerAddress(mainClean, ['mtc']).valid;
      const coldMtcOk = validateMintlayerAddress(coldClean, ['mtc']).valid;
      if (!mainMtcOk || !coldMtcOk) {
        return {
          ok: false,
          error:
            'Live Mainnet strictly requires valid Mainnet mtc1... Bech32m addresses (testnet tmt1... addresses are never allowed on Mainnet).',
        };
      }
      if (mainClean.toLowerCase() === coldClean.toLowerCase()) {
        return {
          ok: false,
          error:
            'Live Mainnet requires distinct Main Wallet and Cold Decommission addresses for custody separation.',
        };
      }
      if (this.getKnownDaemonHotAddresses().has(coldClean.toLowerCase())) {
        return {
          ok: false,
          error:
            'Live Mainnet blocked: Cold Decommission Address belongs to your PC hot wallet-rpc-daemon. Configure an external Cold Vault address.',
        };
      }
      if (!this.state.preFlightPassed) {
        return {
          ok: false,
          error:
            'Live Mainnet is blocked until all Pre-Flight Checks pass (including 2-Word Key Backup Spot-Check and valid Bech32m mtc1... addresses).',
        };
      }
    }
    const prevMode = this.state.mode;
    if (prevMode !== mode) {
      // Advance monotonic modeEpoch synchronously so any in-flight async Mainnet sync/autopilot/RPC
      // immediately detects the transition after its current await and aborts before mutating state or disk.
      this.modeEpoch += 1;
    }
    this.state.mode = mode;
    if (mode === 'mainnet') {
      this.state.simSpeed = 1;
      this.state.rewardStrategy.simPriceMultiplier = 1;
      // Mainnet always defaults to manual_hold — never allow autonomous background staking_create_pool
      this.state.rewardStrategy.launchBehavior = 'manual_hold';
      if (prevMode !== 'mainnet') {
        // Strict Simulation -> Mainnet isolation: never carry over sim sweeps, sim chain height, sim tax rows, or active Autopilot
        this.simulationPoolsBackup = structuredClone(this.state.pools);
        this.simulationStagingBalanceBackup = this.state.vault.stagingVaultBalanceMl;
        this.simulationTaxLedgerBackup = structuredClone(this.state.taxLedger);
        this.simulationTotalSweptBackup = this.state.rewardStrategy.totalSweptToMainWalletMl;

        this.state.autopilotEnabled = false;
        this.state.rewardStrategy.pendingUnlockedSweepMl = 0;
        this.operatorPausedMainnetStaking = false;
        this.nodeDaemonReachable = false;
        this.isInitialBlockDownload = null;
        this.state.sharedNodeDaemon.syncProgressPct = 0;
        this.state.watchdogStatus.peerCount = 0;

        const knownMainnetHeight = this.state.benchmark.liveChainHeight ?? 0;
        this.state.sharedNodeDaemon.chainHeight = knownMainnetHeight;
        this.hasConfirmedMainnetTipHeight = knownMainnetHeight > 0;

        // Hydrate persisted Mainnet-only tax ledger from rewards.jsonl (newest first)
        const persistedMainnetEvents = this.userDataStore
          .readPersistedLedgerEvents()
          .filter((ev) => ev.unit === 'ML') as unknown as TaxLedgerEvent[];
        persistedMainnetEvents.sort(
          (a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || '')
        );
        this.state.taxLedger = persistedMainnetEvents.slice(0, 500);
        const mainnetSweptTotal = persistedMainnetEvents
          .filter((ev) => ev.eventType === 'reward_sweep' || ev.eventType === 'reward_harvest')
          .reduce((sum, ev) => sum + (Number.isFinite(ev.mlAmount) ? ev.mlAmount : 0), 0);
        this.state.rewardStrategy.totalSweptToMainWalletMl = Number(mainnetSweptTotal.toFixed(4));

        this.state.pools = this.userDataStore.loadMainnetPools();
        this.hydratePendingColdDecommStore();
        this.confirmedSpendableAtoms = mlToAtomsFloor(
          this.state.liveDaemonWallet.confirmedSpendableMl
        );
        this.state.vault.stagingVaultBalanceMl = Number(
          Math.max(0, this.state.liveDaemonWallet.confirmedSpendableMl).toFixed(2)
        );
        this.state.globalConfig.targetPoolCount = this.state.pools.filter(
          (p) => p.state !== 'SWEPT_COMPLETE'
        ).length;
        this.vaultCrypto.setLiveMainnetContext(
          true,
          this.state.liveDaemonWallet.primaryDepositAddress,
          this.state.liveDaemonWallet.delegationOwnerAddress
        );
        this.lastMainnetAutopilotWallMs = Date.now();
        // Run initial Mainnet sync outside withMainnetTxLock (syncLiveMainnetFromWalletRpc acquires
        // withMainnetTxLock internally for pending self-delegations and aborts immediately if modeEpoch changes).
        void this.syncLiveMainnetFromWalletRpc(true);
      }
    } else if (prevMode === 'mainnet') {
      // Snapshot Mainnet pools BEFORE restoring simulation pools so mainnet-pools.json can NEVER be
      // overwritten with simulation pools even if an async sync was in flight.
      const mainnetPoolsSnapshot = structuredClone(this.state.pools);
      this.userDataStore.saveMainnetPools(mainnetPoolsSnapshot);
      void this.withMainnetTxLock(async () => {
        // Barrier serializes any pending Mainnet tx queue behind the modeEpoch transition.
      });
      // Hide pending Mainnet cold-decommission prompts in Simulation UI while keeping pending-cold-decommission.json intact on disk
      this.state.pendingColdDecommissionRequest = null;
      this.state.pendingColdDecommissionRequests = {};
      if (this.simulationPoolsBackup && this.simulationPoolsBackup.length > 0) {
        this.state.pools = structuredClone(this.simulationPoolsBackup);
      } else {
        this.state.pools = [
          this.createPoolObject(1, 50_000, 150, 290_000, 2, 3.5, 105, { type: 'days', days: 7 }),
          this.createPoolObject(2, 45_000, 100, 465_000, 2, 3.5, 105, { type: 'days', days: 7 }),
          this.createPoolObject(3, 40_000, 0, 588_000, 3, 4.0, 100, { type: 'days', days: 3 }),
        ];
      }
      this.state.vault.stagingVaultBalanceMl = this.simulationStagingBalanceBackup;
      this.state.taxLedger = structuredClone(this.simulationTaxLedgerBackup);
      this.state.rewardStrategy.totalSweptToMainWalletMl = this.simulationTotalSweptBackup;
      this.state.rewardStrategy.pendingUnlockedSweepMl = 0;
      this.state.sharedNodeDaemon.chainHeight = this.state.simBlockHeight;
      this.state.watchdogStatus.peerCount = 14;
      this.peerCountStaleFromRpc = false;
      this.peerCountRpcError = null;
      this.safeguards.getState().peerFirewall.peerCountStale = false;
      this.safeguards.getState().peerFirewall.peerCountError = null;
      this.state.globalConfig.targetPoolCount = Math.max(
        1,
        this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length
      );
      this.vaultCrypto.setLiveMainnetContext(false, null, null);
    }
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      `Switched operating mode to ${mode === 'mainnet' ? 'Live Mainnet (ML)' : 'Simulation / Test Run (simML)'}`,
      mode === 'mainnet'
        ? 'Connected to local 127.0.0.1:3030 node-daemon & 127.0.0.1:3034 wallet-rpc-daemon. Autopilot paused safely on entry; simulation pools, sweeps, and tax rows isolated.'
        : 'Virtual simML ledger restored for safe testing.',
      mode === 'mainnet' ? 'warning' : 'info'
    );
    return { ok: true };
  }

  public setAutopilot(enabled: boolean): void {
    this.state.autopilotEnabled = enabled;
    this.appendLog(
      'lifecycle',
      enabled ? 'Autopilot Enabled — hands-off lifecycle active' : 'Autopilot Paused — manual control active',
      enabled
        ? 'Orchestrator will autonomously sign blocks, harvest self-delegations, and enforce oversaturation hold timers.'
        : 'Automated sweeps and hold-timer transitions are paused until re-enabled.',
      'info'
    );
  }

  public setSimSpeed(speed: SimSpeed): void {
    if (this.state.mode === 'mainnet') {
      this.state.simSpeed = 1;
      return;
    }
    this.state.simSpeed = speed;
    this.state.onboardingChecklist.simulatedTestRunDone = true;
    this.appendLog(
      'lifecycle',
      `Simulation speed changed to ${speed.toLocaleString()}x`,
      'Accelerates block production, self-delegation harvesting, oversaturation hold countdowns, and 7,200-block unbonding for rapid testing.',
      'info'
    );
  }

  public updateResourceGuardConfig(
    partial: Partial<PcResourceGuardState['config']>
  ): void {
    this.pcResourceGuard.updateConfig(partial);
    this.syncDynamicConfigIntoState();
    this.persistLocalUserProfile();
  }

  public async updateGlobalConfig(
    partial: Partial<OrchestratorState['globalConfig']>
  ): Promise<{ ok: boolean; error?: string }> {
    const raw = (partial && typeof partial === 'object' ? partial : {}) as Record<string, unknown>;
    const numericFields: Array<[keyof OrchestratorState['globalConfig'], string]> = [
      ['targetPoolCount', 'targetPoolCount'],
      ['defaultPledgeMl', 'defaultPledgeMl'],
      ['defaultSelfDelegationMl', 'defaultSelfDelegationMl'],
      ['defaultCostPerBlockMl', 'defaultCostPerBlockMl'],
      ['defaultMarginRatioPct', 'defaultMarginRatioPct'],
      ['defaultOversaturationThresholdPct', 'defaultOversaturationThresholdPct'],
      ['referenceMlUsdPrice', 'referenceMlUsdPrice'],
      ['targetMonthlyProfitMl', 'targetMonthlyProfitMl'],
      ['targetMonthlyProfitUsd', 'targetMonthlyProfitUsd'],
    ];
    for (const [key, label] of numericFields) {
      if (raw[key] !== undefined) {
        const val = Number(raw[key]);
        if (!Number.isFinite(val)) {
          return { ok: false, error: `Invalid numeric value for ${label}.` };
        }
      }
    }

    let validatedHoldPolicy: HoldDurationOption | undefined;
    if (raw.defaultHoldPolicy !== undefined) {
      const hp = raw.defaultHoldPolicy as Record<string, unknown> | null;
      if (!hp || typeof hp !== 'object' || Array.isArray(hp)) {
        return { ok: false, error: 'Invalid defaultHoldPolicy object.' };
      }
      if (hp.type === 'indefinite') {
        validatedHoldPolicy = { type: 'indefinite' };
      } else if (hp.type === 'days') {
        const daysNum = Number(hp.days);
        if (!Number.isFinite(daysNum) || daysNum < 1 || daysNum > 365) {
          return { ok: false, error: 'defaultHoldPolicy.days must be a finite integer between 1 and 365.' };
        }
        validatedHoldPolicy = { type: 'days', days: Math.round(daysNum) };
      } else {
        return { ok: false, error: 'defaultHoldPolicy.type must be "days" or "indefinite".' };
      }
    }

    const activePools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const cur = this.state.globalConfig;
    const requestedTargetCount =
      raw.targetPoolCount !== undefined
        ? Math.max(
            this.state.mode === 'mainnet' ? 0 : 1,
            Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(Number(raw.targetPoolCount)))
          )
        : this.state.mode === 'mainnet'
          ? activePools.length
          : Math.max(1, Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(cur.targetPoolCount)));

    const next: OrchestratorState['globalConfig'] = {
      targetPoolCount: requestedTargetCount,
      defaultPledgeMl:
        raw.defaultPledgeMl !== undefined
          ? Math.max(MIN_PLEDGE_ML, Math.round(Number(raw.defaultPledgeMl)))
          : cur.defaultPledgeMl,
      defaultSelfDelegationMl:
        raw.defaultSelfDelegationMl !== undefined
          ? Number(raw.defaultSelfDelegationMl) > 0
            ? Math.max(1, Math.round(Number(raw.defaultSelfDelegationMl)))
            : 0
          : cur.defaultSelfDelegationMl,
      defaultCostPerBlockMl:
        raw.defaultCostPerBlockMl !== undefined
          ? Math.max(0, Math.min(100, Number(raw.defaultCostPerBlockMl)))
          : cur.defaultCostPerBlockMl,
      defaultMarginRatioPct:
        raw.defaultMarginRatioPct !== undefined
          ? Math.round(Math.max(0, Math.min(100, Number(raw.defaultMarginRatioPct))) * 10) / 10
          : cur.defaultMarginRatioPct,
      defaultOversaturationThresholdPct:
        raw.defaultOversaturationThresholdPct !== undefined
          ? Math.max(80, Math.min(200, Number(raw.defaultOversaturationThresholdPct)))
          : cur.defaultOversaturationThresholdPct,
      defaultHoldPolicy: validatedHoldPolicy ?? cur.defaultHoldPolicy,
      referenceMlUsdPrice:
        raw.referenceMlUsdPrice !== undefined
          ? Math.max(0.0001, Number(raw.referenceMlUsdPrice))
          : cur.referenceMlUsdPrice,
      priceSourceNote:
        typeof raw.priceSourceNote === 'string' && raw.priceSourceNote.trim().length > 0
          ? raw.priceSourceNote.trim().slice(0, 240)
          : cur.priceSourceNote,
      targetMonthlyProfitMl:
        raw.targetMonthlyProfitMl !== undefined
          ? Math.max(0, Number(raw.targetMonthlyProfitMl))
          : cur.targetMonthlyProfitMl,
      targetMonthlyProfitUsd:
        raw.targetMonthlyProfitUsd !== undefined
          ? Math.max(0, Number(raw.targetMonthlyProfitUsd))
          : cur.targetMonthlyProfitUsd,
    };

    // On Live Mainnet, NEVER broadcast staking_create_pool from parameter updates (updateGlobalConfig / presets).
    // Explicit Mainnet pool deployments must go through createMainnetPoolConfirmed (POST /api/mainnet/create-pool).
    if (this.state.mode === 'mainnet' && raw.targetPoolCount !== undefined) {
      if (next.targetPoolCount < activePools.length) {
        return {
          ok: false,
          error:
            'In Live Mainnet mode, active pools cannot be removed by lowering the fleet slider. Use Permanent Decommission (7,200-block unbonding) on an individual pool instead.',
        };
      }
      if (next.targetPoolCount > activePools.length) {
        return {
          ok: false,
          error:
            'In Live Mainnet mode, new pools are never deployed automatically from config updates. Use the confirmed "Deploy Mainnet Pool" button (POST /api/mainnet/create-pool).',
        };
      }
    }

    if (raw.referenceMlUsdPrice !== undefined) {
      const mult = this.state.mode === 'simulation' ? this.state.rewardStrategy.simPriceMultiplier : 1;
      this.state.rewardStrategy.baseMlUsdPrice = Number(
        Math.max(0.0001, next.referenceMlUsdPrice / Math.max(0.1, mult)).toFixed(6)
      );
      this.state.rewardStrategy.priceFeedStatus = 'manual';
      this.state.rewardStrategy.priceFeedSourceLabel = 'Manual ML/USD reference price';
      this.state.rewardStrategy.lastPriceUpdatedAt = new Date().toISOString();
    }

    // In Simulation mode, enforce PC Resource Guard before scaling fleet up
    if (this.state.mode === 'simulation' && next.targetPoolCount > activePools.length) {
      const guardCheck = this.pcResourceGuard.canScalePoolsTo(
        next.targetPoolCount,
        activePools.length,
        true
      );
      if (!guardCheck.allowed) {
        this.appendLog(
          'watchdog',
          'PC Resource Guard blocked new pool creation',
          guardCheck.reason || 'Hardware RAM limit or 5 GB Low-Disk Emergency Brake prevented scaling.',
          'warning'
        );
        return { ok: false, error: guardCheck.reason };
      }
    }

    this.state.globalConfig = next;

    if (
      raw.defaultOversaturationThresholdPct !== undefined ||
      validatedHoldPolicy !== undefined
    ) {
      const nowMs = Date.now();
      for (const pool of this.state.pools) {
        if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
          if (raw.defaultOversaturationThresholdPct !== undefined) {
            pool.oversaturationThresholdPct = next.defaultOversaturationThresholdPct;
          }
          if (validatedHoldPolicy !== undefined) {
            pool.holdPolicy = validatedHoldPolicy;
            if (pool.state === 'OVERSATURATED_HOLD') {
              pool.holdRemainingSeconds =
                validatedHoldPolicy.type === 'days'
                  ? validatedHoldPolicy.days * 86_400
                  : null;
              pool.oversaturationDeadlineMs =
                validatedHoldPolicy.type === 'days'
                  ? nowMs + validatedHoldPolicy.days * 86_400_000
                  : null;
            }
          }
        }
      }
      if (this.state.mode === 'mainnet') {
        this.userDataStore.saveMainnetPools(this.state.pools);
      }
    }

    if (this.state.mode === 'simulation' && next.targetPoolCount > activePools.length) {
      const toAdd = next.targetPoolCount - activePools.length;
      for (let i = 0; i < toAdd; i++) {
        const poolNum = this.getNextPoolNumber();
        const newPool = this.createPoolObject(
          poolNum,
          next.defaultPledgeMl,
          next.defaultSelfDelegationMl,
          crypto.randomInt(140_000, 380_000),
          next.defaultCostPerBlockMl,
          next.defaultMarginRatioPct,
          next.defaultOversaturationThresholdPct,
          next.defaultHoldPolicy
        );
        this.state.pools.push(newPool);
        this.appendLog(
          'rpc',
          `Provisioned ${newPool.label} (${newPool.pledgeMl.toLocaleString()} ${this.unitLabel()} pledge)`,
          JSON.stringify(
            buildMintlayerRpcPayload('staking_create_pool', {
              account: 0,
              amount: { decimal: String(newPool.pledgeMl) },
              cost_per_block: { decimal: String(newPool.costPerBlockMl) },
              margin_ratio_per_thousand: `${newPool.marginRatioPct}%`,
              decommission_address: newPool.coldDecommissionAddress,
              options: {},
            })
          ),
          'success',
          'staking_create_pool',
          newPool.id
        );
        if (newPool.selfDelegation.enabled) {
          this.appendLog(
            'rpc',
            `Created self-delegation slot (${newPool.selfDelegation.stakedMl} ${this.unitLabel()}) on ${newPool.label}`,
            JSON.stringify(
              buildMintlayerRpcPayload('delegation_stake', {
                account: 0,
                amount: { decimal: String(newPool.selfDelegation.stakedMl) },
                delegation_id: newPool.selfDelegation.delegationId,
                options: {},
              })
            ),
            'info',
            'delegation_stake',
            newPool.id
          );
        }
      }
    } else if (this.state.mode === 'simulation' && next.targetPoolCount < activePools.length) {
      // Trim most recently added active pools in simulation mode
      let toRemove = activePools.length - next.targetPoolCount;
      for (let i = this.state.pools.length - 1; i >= 0 && toRemove > 0; i--) {
        if (this.state.pools[i].state !== 'SWEPT_COMPLETE') {
          const removed = this.state.pools.splice(i, 1)[0];
          this.appendLog(
            'lifecycle',
            `Removed ${removed.label} from fleet blueprint`,
            'Adjusted target fleet size in simulation topology.',
            'info',
            undefined,
            removed.id
          );
          toRemove--;
        }
      }
    }

    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return { ok: true };
  }

  public async applyOptimalPreset(): Promise<void> {
    const opt = this.state.benchmark.recommendedOptimal;
    await this.updateGlobalConfig({
      defaultCostPerBlockMl: opt.costPerBlockMl,
      defaultMarginRatioPct: opt.marginRatioPct,
      defaultSelfDelegationMl: opt.selfDelegationMl,
      defaultOversaturationThresholdPct: opt.oversaturationThresholdPct,
      defaultHoldPolicy: { type: 'days', days: opt.holdDays },
    });
    // Also apply threshold & hold policy to existing active pools (note: cost/margin are immutable once created on-chain)
    for (const pool of this.state.pools) {
      if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
        pool.oversaturationThresholdPct = opt.oversaturationThresholdPct;
        pool.holdPolicy = { type: 'days', days: opt.holdDays };
      }
    }
    this.appendLog(
      'lifecycle',
      'Applied Recommended Optimal Preset across orchestrator',
      `Cost/Block: ${opt.costPerBlockMl} ML · Margin: ${opt.marginRatioPct}% · Self-Delegation: ${opt.selfDelegationMl} ML · Oversaturation: ${opt.oversaturationThresholdPct}% (${opt.holdDays}-day hold). Note: existing pools keep on-chain cost/margin until recreated.`,
      'success'
    );
  }

  public async applyFairMarketPreset(): Promise<void> {
    const fm = this.state.benchmark.fairMarket;
    await this.updateGlobalConfig({
      defaultCostPerBlockMl: fm.medianCostPerBlockMl,
      defaultMarginRatioPct: fm.medianMarginRatioPct,
      defaultSelfDelegationMl: 100,
      defaultOversaturationThresholdPct: 100,
      defaultHoldPolicy: { type: 'days', days: 7 },
    });
    for (const pool of this.state.pools) {
      if (pool.state === 'STAKING_ACTIVE' || pool.state === 'OVERSATURATED_HOLD') {
        pool.oversaturationThresholdPct = 100;
        pool.holdPolicy = { type: 'days', days: 7 };
      }
    }
    this.appendLog(
      'lifecycle',
      'Applied Fair Market Preset across orchestrator',
      `Cost/Block: ${fm.medianCostPerBlockMl} ML · Margin: ${fm.medianMarginRatioPct}% · Oversaturation: 100% (7-day hold). Matches Mintlayer Mainnet median pool settings.`,
      'info'
    );
  }

  public async refreshLiveMlPrice(logResult = false): Promise<void> {
    const probe = await probeLiveMlUsdPrice();
    const rs = this.state.rewardStrategy;
    if (probe.connected && probe.priceUsd !== null) {
      rs.baseMlUsdPrice = probe.priceUsd;
      rs.priceFeedStatus = 'live';
      rs.priceFeedSourceLabel = probe.sourceLabel;
      rs.lastPriceUpdatedAt = new Date().toISOString();
      this.syncPriceAndAdaptiveThresholds();
      this.recomputeDerivedState();
      if (logResult) {
        this.appendLog(
          'lifecycle',
          `Live ML price refreshed: $${probe.priceUsd.toFixed(4)} USD`,
          rs.autoAdjustWithPrice
            ? `Auto-adjusted USD-anchored thresholds (Harvest: ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} · Launch: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()}).`
            : 'Auto-Adjust with ML Price is OFF — existing ML threshold values kept unchanged.',
          'success'
        );
      }
    } else {
      if (rs.priceFeedStatus !== 'manual') {
        rs.priceFeedStatus = 'cached_fallback';
      }
      rs.priceFeedSourceLabel = probe.sourceLabel;
      this.syncPriceAndAdaptiveThresholds();
      this.recomputeDerivedState();
      if (logResult) {
        this.appendLog(
          'lifecycle',
          `Live ML price feed unavailable — safely using cached $${rs.baseMlUsdPrice.toFixed(4)} USD`,
          'You can type any manual ML/USD price at any time without interrupting your pools.',
          'warning'
        );
      }
    }
  }

  public updateRewardStrategy(partial: {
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
  }): { ok: boolean; error?: string } {
    const rs = this.state.rewardStrategy;
    const prevMode = rs.mode;
    const minFloor = this.getMinLaunchThresholdMl();
    rs.minLaunchThresholdMl = minFloor;

    const changedSummaryParts: string[] = [];

    // 1. Price & Auto-Adjust Controls FIRST so subsequent ML/USD conversions use the updated effective price
    if (partial.baseMlUsdPrice !== undefined) {
      const p = Number(partial.baseMlUsdPrice);
      if (!Number.isFinite(p) || p < 0.0001) {
        return { ok: false, error: 'baseMlUsdPrice must be a finite number >= 0.0001.' };
      }
      rs.baseMlUsdPrice = Number(p.toFixed(6));
      rs.priceFeedStatus = 'manual';
      rs.priceFeedSourceLabel = `Manual ML price ($${rs.baseMlUsdPrice.toFixed(4)} USD)`;
      rs.lastPriceUpdatedAt = new Date().toISOString();
      changedSummaryParts.push(`Base ML price: $${rs.baseMlUsdPrice.toFixed(4)}`);
    }

    if (partial.simPriceMultiplier !== undefined) {
      const m = Number(partial.simPriceMultiplier);
      if (!Number.isFinite(m)) {
        return { ok: false, error: 'simPriceMultiplier must be finite.' };
      }
      const nextMult =
        this.state.mode === 'simulation'
          ? Number(Math.max(0.1, Math.min(1000, m)).toFixed(2))
          : 1;
      rs.simPriceMultiplier = nextMult;
      changedSummaryParts.push(`Sim ML Price: ${nextMult}x`);
    }

    if (partial.autoAdjustWithPrice !== undefined) {
      rs.autoAdjustWithPrice = Boolean(partial.autoAdjustWithPrice);
      changedSummaryParts.push(
        `Auto-Adjust with Price: ${rs.autoAdjustWithPrice ? 'ON' : 'OFF'}`
      );
    }

    // Recompute effective price & adaptive presets right away
    this.syncPriceAndAdaptiveThresholds();
    const effectivePrice = rs.effectiveMlUsdPrice;

    // 2. Pool Cap & Sweep Threshold
    if (partial.maxPoolCap !== undefined) {
      const cap = Number(partial.maxPoolCap);
      if (!Number.isFinite(cap)) {
        return { ok: false, error: 'maxPoolCap must be finite.' };
      }
      rs.maxPoolCap = Math.max(
        1,
        Math.min(MAX_GLOBAL_FLEET_POOLS, Math.round(cap))
      );
      changedSummaryParts.push(`Cap: ${rs.maxPoolCap} pools`);
    }
    if (partial.sweepThresholdMl !== undefined) {
      const sweepThr = Number(partial.sweepThresholdMl);
      if (!Number.isFinite(sweepThr)) {
        return { ok: false, error: 'sweepThresholdMl must be finite.' };
      }
      rs.sweepThresholdMl = Math.max(0.5, sweepThr);
      changedSummaryParts.push(`Sweep threshold: ${rs.sweepThresholdMl} ${this.unitLabel()}`);
    }

    // 3. Minimum Harvest Threshold (Preset or Coupled ML / USD with no arbitrary upper cap)
    if (partial.harvestPreset !== undefined && partial.harvestPreset !== 'custom') {
      rs.harvestPreset = partial.harvestPreset;
      rs.harvestCustomUsdAnchor = null;
      if (partial.harvestPreset === 'frequent_25_usd') {
        rs.harvestThresholdMl = rs.adaptivePresets.harvestFrequentMl;
      } else if (partial.harvestPreset === 'balanced_100_usd') {
        rs.harvestThresholdMl = rs.adaptivePresets.harvestBalancedMl;
      } else if (partial.harvestPreset === 'batch_500_usd') {
        rs.harvestThresholdMl = rs.adaptivePresets.harvestBatchSaverMl;
      }
      changedSummaryParts.push(
        `Harvest preset: ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} (~$${(rs.harvestThresholdMl * effectivePrice).toFixed(0)})`
      );
    } else if (partial.harvestThresholdUsd !== undefined) {
      const usdVal = Math.max(0.01, Number(partial.harvestThresholdUsd));
      rs.harvestPreset = 'custom';
      rs.harvestCustomUsdAnchor = Number(usdVal.toFixed(2));
      rs.harvestThresholdMl = this.mlFromUsd(usdVal, effectivePrice, 1);
      changedSummaryParts.push(
        `Harvest threshold: ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} ($${usdVal.toLocaleString()})`
      );
    } else if (partial.harvestThresholdMl !== undefined) {
      const mlVal = this.roundCleanMl(Number(partial.harvestThresholdMl), 1);
      rs.harvestPreset = 'custom';
      rs.harvestCustomUsdAnchor = null;
      rs.harvestThresholdMl = mlVal;
      changedSummaryParts.push(`Harvest threshold: ${mlVal.toLocaleString()} ${this.unitLabel()}`);
    }

    // 4. New Pool Launch Threshold (Fixed 40,000 ML pledge + fee buffer + scalable self-delegation, no upper cap)
    if (partial.launchPreset !== undefined && partial.launchPreset !== 'custom') {
      rs.launchPreset = partial.launchPreset;
      rs.launchSelfCustomUsdAnchor = null;
      if (partial.launchPreset === 'fastest_25_usd') {
        rs.launchSelfDelegationMl = rs.adaptivePresets.launchFastestSelfMl;
        rs.customLaunchThresholdMl = rs.adaptivePresets.launchFastestTotalMl;
      } else if (partial.launchPreset === 'balanced_1000_usd') {
        rs.launchSelfDelegationMl = rs.adaptivePresets.launchBalancedSelfMl;
        rs.customLaunchThresholdMl = rs.adaptivePresets.launchBalancedTotalMl;
      } else if (partial.launchPreset === 'peak_match_40k') {
        rs.launchSelfDelegationMl = rs.adaptivePresets.launchPeakMatchSelfMl;
        rs.customLaunchThresholdMl = rs.adaptivePresets.launchPeakMatchTotalMl;
      }
      rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
      changedSummaryParts.push(
        `Launch preset: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()}`
      );
    } else if (partial.launchSelfDelegationMl !== undefined) {
      const selfMl = Math.max(0, this.roundCleanMl(Number(partial.launchSelfDelegationMl), 0));
      rs.launchPreset = 'custom';
      rs.launchSelfCustomUsdAnchor = null;
      rs.launchSelfDelegationMl = selfMl;
      rs.customLaunchThresholdMl = Number((minFloor + selfMl).toFixed(2));
      rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
      changedSummaryParts.push(
        `Launch threshold: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} (${selfMl.toLocaleString()} self)`
      );
    } else if (partial.customLaunchThresholdUsd !== undefined) {
      const targetUsd = Math.max(0.01, Number(partial.customLaunchThresholdUsd));
      const requestedTotalMl = this.mlFromUsd(targetUsd, effectivePrice, minFloor);
      const selfMl = Math.max(0, Number((requestedTotalMl - minFloor).toFixed(2)));
      rs.launchPreset = 'custom';
      rs.launchSelfDelegationMl = selfMl;
      rs.launchSelfCustomUsdAnchor = Number((selfMl * effectivePrice).toFixed(2));
      rs.customLaunchThresholdMl = Number((minFloor + selfMl).toFixed(2));
      rs.nextPoolRequiredMl = rs.customLaunchThresholdMl;
      changedSummaryParts.push(
        `Launch threshold: ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} ($${(rs.customLaunchThresholdMl * effectivePrice).toLocaleString(undefined, { maximumFractionDigits: 2 })})`
      );
    } else if (partial.customLaunchThresholdMl !== undefined) {
      const totalMl = Math.max(minFloor, this.roundCleanMl(Number(partial.customLaunchThresholdMl), minFloor));
      const selfMl = Math.max(0, Number((totalMl - minFloor).toFixed(2)));
      rs.launchPreset = 'custom';
      rs.launchSelfCustomUsdAnchor = null;
      rs.launchSelfDelegationMl = selfMl;
      rs.customLaunchThresholdMl = totalMl;
      rs.nextPoolRequiredMl = totalMl;
      changedSummaryParts.push(
        `Launch threshold: ${totalMl.toLocaleString()} ${this.unitLabel()} (${selfMl.toLocaleString()} self)`
      );
    }

    // 5. Launch Behavior Toggle (Mainnet enforces manual_hold — autonomous background staking_create_pool is disabled)
    if (partial.launchBehavior !== undefined) {
      const effectiveLaunchBehavior: PoolLaunchBehavior =
        this.state.mode === 'mainnet' ? 'manual_hold' : partial.launchBehavior;
      rs.launchBehavior = effectiveLaunchBehavior;
      if (effectiveLaunchBehavior === 'manual_hold') {
        this.manualHoldNotifiedAtReserve = false;
      }
      changedSummaryParts.push(
        effectiveLaunchBehavior === 'auto_launch'
          ? 'Launch mode: Auto-Launch (Hands-Off)'
          : this.state.mode === 'mainnet' && partial.launchBehavior === 'auto_launch'
            ? 'Launch mode: Notify & Hold (enforced on Live Mainnet)'
            : 'Launch mode: Notify & Hold (Manual Go)'
      );
    }

    if (partial.mode !== undefined && partial.mode !== prevMode) {
      const activeCount = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length;
      if (partial.mode === 'hold_and_accumulate' && activeCount >= rs.maxPoolCap) {
        rs.maxPoolCap = Math.min(MAX_GLOBAL_FLEET_POOLS, activeCount + 1);
      }

      rs.mode = partial.mode;
      rs.lastStrategySwitchAt = new Date().toISOString();
      rs.autoFallbackReason = null;

      if (partial.mode === 'sweep_to_wallet') {
        if (this.state.mode === 'mainnet') {
          // On Live Mainnet, toggling Sweep Mode applies ONLY to future harvested rewards — NEVER
          // auto-sweep existing hot-wallet capital (pool pledge funding, gas buffer, or pending self-delegations).
          rs.pendingUnlockedSweepMl = 0;
          this.appendLog(
            'lifecycle',
            'Switched to Sweep to Main Wallet ("Take Profit Mode") — existing PC hot wallet balance preserved',
            `Future withdrawable delegation rewards >= ${rs.sweepThresholdMl} ML will sweep directly to ${this.getEffectiveMainWalletForDisplay()}. Existing hot-wallet ML was NOT auto-swept.`,
            'success'
          );
        } else {
          rs.pendingUnlockedSweepMl = Number(this.state.vault.stagingVaultBalanceMl.toFixed(2));
          this.appendLog(
            'lifecycle',
            rs.pendingUnlockedSweepMl > 0
              ? `Switched to Sweep to Main Wallet — routing ${rs.pendingUnlockedSweepMl.toLocaleString()} ${this.unitLabel()} spendable reserve on next cycle`
              : 'Switched to Sweep to Main Wallet ("Take Profit Mode") — pools kept online with zero restart',
            `All withdrawable delegation rewards >= ${rs.sweepThresholdMl} ${this.unitLabel()} now sweep directly to ${this.getEffectiveMainWalletForDisplay()}.`,
            'success'
          );
        }
      } else {
        rs.pendingUnlockedSweepMl = 0;
        this.appendLog(
          'lifecycle',
          `Switched to Hold & Accumulate ("Auto-Grow Fleet Mode") — building up to ${rs.maxPoolCap} pools`,
          `Withdrawable rewards (>= ${rs.harvestThresholdMl.toLocaleString()} ${this.unitLabel()} batch) and deposits now accumulate until ${rs.customLaunchThresholdMl.toLocaleString()} ${this.unitLabel()} is reached (${rs.launchBehavior === 'auto_launch' ? 'Auto-Launch' : 'Notify & Hold'}).`,
          'info'
        );
        if (this.state.mode === 'simulation') {
          void this.tryAutoSpawnPoolFromReserveUnlocked(false);
        }
      }
    } else if (changedSummaryParts.length > 0) {
      this.appendLog(
        'lifecycle',
        `Updated Auto-Grow settings (${changedSummaryParts.join(' · ')})`,
        `Protocol pledge floor: 40,000 ${this.unitLabel()} + ${FEE_BUFFER_PER_POOL_ML} fee · Effective ML price: $${rs.effectiveMlUsdPrice.toFixed(4)} USD. Changes apply immediately without restarting pools.`,
        'info'
      );
      if (rs.mode === 'hold_and_accumulate' && this.state.mode === 'simulation') {
        void this.tryAutoSpawnPoolFromReserveUnlocked(false);
      }
    }

    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return { ok: true };
  }

  public async updatePoolPolicy(
    poolId: string,
    updates: {
      oversaturationThresholdPct?: number;
      holdPolicy?: HoldDurationOption;
      selfDelegationMl?: number;
    }
  ): Promise<{ ok: boolean; error?: string }> {
    const pool = this.state.pools.find((p) => p.id === poolId);
    if (!pool) return { ok: false, error: 'Pool not found.' };

    if (updates.oversaturationThresholdPct !== undefined) {
      if (
        typeof updates.oversaturationThresholdPct !== 'number' ||
        !Number.isFinite(updates.oversaturationThresholdPct)
      ) {
        return { ok: false, error: 'oversaturationThresholdPct must be a finite number (80–200).' };
      }
    }
    if (updates.selfDelegationMl !== undefined) {
      if (
        typeof updates.selfDelegationMl !== 'number' ||
        !Number.isFinite(updates.selfDelegationMl) ||
        updates.selfDelegationMl < 0
      ) {
        return { ok: false, error: 'selfDelegationMl must be a finite non-negative number.' };
      }
    }
    if (updates.holdPolicy !== undefined) {
      if (
        updates.holdPolicy.type === 'days' &&
        (!Number.isFinite(updates.holdPolicy.days) || updates.holdPolicy.days < 1)
      ) {
        return { ok: false, error: 'holdPolicy.days must be a finite integer >= 1.' };
      }
    }

    if (typeof updates.selfDelegationMl === 'number') {
      const nextSelf =
        updates.selfDelegationMl > 0
          ? Number(Math.max(1, updates.selfDelegationMl).toFixed(6))
          : 0;
      if (this.state.mode === 'mainnet') {
        const stakeRes = await this.withMainnetTxLock(async () => {
          const poolIdCheck = validateMintlayerAddress(pool.poolAddress, ['mpool']);
          if (!poolIdCheck.valid) {
            return {
              ok: false,
              error: `Invalid Pool ID (mpool1...) for self-delegation: ${poolIdCheck.error}`,
            };
          }
          const baselineAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
          const nextSelfAtoms = mlToAtomsFloor(nextSelf);
          if (nextSelfAtoms < baselineAtoms) {
            return {
              ok: false,
              error:
                'On Live Mainnet, reducing a self-delegation requires an on-chain withdrawal. Use "Harvest Now" or Permanent Decommission instead of lowering the slider.',
            };
          }
          const deltaAtoms = nextSelfAtoms - baselineAtoms;
          if (deltaAtoms > 0n) {
            const deltaDecimal = atomsToFixedDecimal(deltaAtoms, 6);
            const deltaMl = Number(deltaDecimal);
            let delegationId = pool.selfDelegation.delegationId;
            if (!delegationId) {
              const ownerRes = await this.ensureDaemonDelegationOwnerAddress();
              if (!ownerRes.ok || !ownerRes.address) {
                return {
                  ok: false,
                  error:
                    ownerRes.error ||
                    'Unable to resolve wallet-rpc-daemon account 0 owner address for delegation_create.',
                };
              }
              const delgCreateRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_create', {
                account: 0,
                address: ownerRes.address,
                pool_id: pool.poolAddress,
                options: {},
              });
              if (!delgCreateRpc.ok) {
                return { ok: false, error: delgCreateRpc.error };
              }
              const delgRes = (delgCreateRpc.result ?? {}) as { delegation_id?: string; delegationId?: string };
              delegationId = String(delgRes.delegation_id || delgRes.delegationId || '').trim() || null;
              if (!delegationId || !validateMintlayerAddress(delegationId, ['mdelg']).valid) {
                return { ok: false, error: 'wallet-rpc-daemon did not return a valid mdelg1... delegation_id.' };
              }
              // Immediately persist delegationId + pending target BEFORE staking so retries never create orphan delegations
              this.walletSpendCanaryGuard.recordKnownOutboundSpend(
                ESTIMATED_NETWORK_FEE_ML,
                `delegation_create fee (${pool.label})`,
                String((delgCreateRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || null
              );
              pool.selfDelegation.delegationId = delegationId;
              pool.pendingSelfDelegationTargetMl = deltaMl;
              const existingIds = new Set(pool.allDelegationIds || []);
              existingIds.add(delegationId);
              pool.allDelegationIds = Array.from(existingIds);
              this.userDataStore.saveMainnetPools(this.state.pools);
            } else if (!validateMintlayerAddress(delegationId, ['mdelg']).valid) {
              return {
                ok: false,
                error: `Stored self-delegation ID (${delegationId}) failed strict mdelg1... Bech32m validation.`,
              };
            }
            const stakeRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_stake', {
              account: 0,
              amount: { decimal: deltaDecimal },
              delegation_id: delegationId,
              options: {},
            });
            if (!stakeRpc.ok) {
              pool.pendingSelfDelegationTargetMl = deltaMl;
              if (/timed out|timeout|abort|socket|econnreset/i.test(stakeRpc.error || '')) {
                this.walletSpendCanaryGuard.recordKnownOutboundSpend(
                  deltaMl + ESTIMATED_NETWORK_FEE_ML,
                  `delegation_stake timeout-pending (${pool.label})`,
                  null
                );
                this.pendingSelfDelegationTxByPool.set(pool.poolAddress, {
                  delegationId,
                  txId: null,
                  baselineBalanceAtoms: baselineAtoms,
                  targetAtoms: deltaAtoms,
                  dispatchedAtMs: Date.now(),
                  ambiguousTimeout: true,
                });
              }
              this.persistMainnetPoolsSafe();
              return {
                ok: false,
                error: `Delegation slot ${delegationId} saved; delegation_stake (${deltaDecimal} ML) deferred until confirmation: ${stakeRpc.error}`,
              };
            }
            const stakeTxId =
              String((stakeRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() ||
              null;
            const actualStakeFeeMl = await this.resolveActualMainnetTxFeeMl(
              stakeRpc.result,
              stakeTxId
            );
            this.walletSpendCanaryGuard.recordKnownOutboundSpend(
              deltaMl + (actualStakeFeeMl > 0 ? actualStakeFeeMl : 0),
              `delegation_stake (${pool.label})`,
              stakeTxId
            );
            this.pendingSelfDelegationTxByPool.set(pool.poolAddress, {
              delegationId,
              txId: stakeTxId,
              baselineBalanceAtoms: baselineAtoms,
              targetAtoms: deltaAtoms,
              dispatchedAtMs: Date.now(),
              ambiguousTimeout: false,
            });
            pool.selfDelegation.delegationId = delegationId;
            pool.selfDelegation.enabled = true;
            pool.selfDelegation.stakedMl = atomsToMlNumberFloor(nextSelfAtoms, 6);
            pool.pendingSelfDelegationTargetMl = null;
            this.persistMainnetPoolsSafe();
            this.recordTaxEvent(
              'delegation_stake',
              pool.label,
              deltaMl,
              actualStakeFeeMl,
              delegationId,
              `Live Mainnet self-delegation stake (${deltaDecimal} ML -> ${delegationId})`,
              stakeTxId || ''
            );
          }
          return { ok: true };
        });
        if (!stakeRes.ok) return stakeRes;
      } else {
        const roundedSimSelf = updates.selfDelegationMl > 0 ? Math.max(1, Math.round(updates.selfDelegationMl)) : 0;
        pool.selfDelegation.enabled = roundedSimSelf >= 1;
        pool.selfDelegation.stakedMl = roundedSimSelf;
        if (roundedSimSelf >= 1 && !pool.selfDelegation.delegationId) {
          pool.selfDelegation.delegationId = generateDeterministicMintlayerAddress(
            'mdelg',
            `self-delg-${pool.poolAddress}`
          );
        }
      }
    }

    if (typeof updates.oversaturationThresholdPct === 'number') {
      pool.oversaturationThresholdPct = Math.max(
        80,
        Math.min(200, updates.oversaturationThresholdPct)
      );
    }
    if (updates.holdPolicy) {
      pool.holdPolicy =
        updates.holdPolicy.type === 'days'
          ? { type: 'days', days: Math.max(1, Math.min(365, Math.round(updates.holdPolicy.days))) }
          : { type: 'indefinite' };
      if (pool.state === 'OVERSATURATED_HOLD') {
        pool.holdRemainingSeconds =
          pool.holdPolicy.type === 'days' ? pool.holdPolicy.days * 86_400 : null;
        pool.oversaturationDeadlineMs =
          pool.holdPolicy.type === 'days' ? Date.now() + pool.holdPolicy.days * 86_400_000 : null;
      }
    }

    this.recalcPoolMetrics(pool);
    if (this.state.mode === 'mainnet') {
      this.userDataStore.saveMainnetPools(this.state.pools);
    }
    this.appendLog(
      'oversaturation',
      `Updated lifecycle policy on ${pool.label}`,
      `Threshold: ${pool.oversaturationThresholdPct}% · Hold: ${pool.holdPolicy.type === 'indefinite' ? 'Indefinite' : `${pool.holdPolicy.days} Days`} · Self-Delegation: ${pool.selfDelegation.stakedMl} ${this.unitLabel()}`,
      'info',
      undefined,
      pool.id
    );
    return { ok: true };
  }

  public async performPoolAction(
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
  ): Promise<{ ok: boolean; error?: string }> {
    const pool = this.state.pools.find((p) => p.id === poolId);
    if (!pool) return { ok: false, error: 'Pool not found.' };

    switch (action) {
      case 'pause_maintenance': {
        if (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') {
          return { ok: false, error: 'Cannot pause a pool that is already decommissioning or swept.' };
        }
        if (this.state.mode === 'mainnet') {
          return await this.withMainnetTxLock(async () => {
            const rpc = await this.callLocalMintlayerRpc('wallet', 'staking_stop', { account: 0 });
            if (!rpc.ok) {
              this.appendLog(
                'rpc',
                `Live Mainnet staking_stop failed for Account 0`,
                rpc.error || 'Local daemon unreachable.',
                'warning',
                'staking_stop',
                pool.id
              );
              return { ok: false, error: rpc.error };
            }
            this.operatorPausedMainnetStaking = true;
            this.state.liveDaemonWallet.stakingStatus = 'paused';
            let pausedCount = 0;
            for (const p of this.state.pools) {
              if (p.state === 'STAKING_ACTIVE' || p.state === 'OVERSATURATED_HOLD') {
                p.state = 'PAUSED_MAINTENANCE';
                pausedCount += 1;
              }
            }
            this.userDataStore.saveMainnetPools(this.state.pools);
            this.recomputeDerivedState();
            this.appendLog(
              'rpc',
              `Account 0 Maintenance Pause enabled across ${pausedCount} pool(s) (Zero Lockup)`,
              `Executed account-wide staking_stop({ account: 0 }). All ${pausedCount} active Mainnet pool(s) on Account 0 paused cleanly; Autopilot will not auto-resume until you click Resume Staking.`,
              'warning',
              'staking_stop',
              pool.id
            );
            return { ok: true };
          });
        }
        pool.state = 'PAUSED_MAINTENANCE';
        this.appendLog(
          'rpc',
          `Maintenance Pause enabled on ${pool.label} (Zero Lockup)`,
          `Executed staking_stop for ${pool.poolAddress}. Pool stays intact on-chain and can resume immediately with zero 10-day lockup.`,
          'warning',
          'staking_stop',
          pool.id
        );
        return { ok: true };
      }

      case 'resume_staking': {
        if (pool.state !== 'PAUSED_MAINTENANCE') {
          return { ok: false, error: 'Pool is not currently paused.' };
        }
        if (this.state.mode === 'mainnet') {
          const vpnBlock = this.vpnNetworkGuard.isStakingBlockedByVpnPolicy();
          if (vpnBlock.blocked) {
            return {
              ok: false,
              error:
                vpnBlock.reason ||
                'VPN Guard is blocking staking resume until VPN tunnel health is confirmed.',
            };
          }
          return await this.withMainnetTxLock(async () => {
            const rpc = await this.callLocalMintlayerRpc('wallet', 'staking_start', { account: 0 });
            if (!rpc.ok) {
              this.appendLog(
                'rpc',
                `Live Mainnet staking_start failed for Account 0`,
                rpc.error || 'Local daemon unreachable.',
                'warning',
                'staking_start',
                pool.id
              );
              return { ok: false, error: rpc.error };
            }
            this.operatorPausedMainnetStaking = false;
            this.stakingPausedByVpnGuardLocally = false;
            this.state.liveDaemonWallet.stakingStatus = 'staking';
            let resumedCount = 0;
            for (const p of this.state.pools) {
              if (p.state === 'PAUSED_MAINTENANCE') {
                p.state = 'STAKING_ACTIVE';
                resumedCount += 1;
              }
            }
            this.userDataStore.saveMainnetPools(this.state.pools);
            this.recomputeDerivedState();
            this.appendLog(
              'rpc',
              `Account 0 block signing resumed across ${resumedCount} pool(s)`,
              `Executed account-wide staking_start({ account: 0 }). All ${resumedCount} paused Mainnet pool(s) resumed.`,
              'success',
              'staking_start',
              pool.id
            );
            return { ok: true };
          });
        }
        pool.state = 'STAKING_ACTIVE';
        this.appendLog(
          'rpc',
          `Resumed block signing on ${pool.label}`,
          `Executed staking_start for ${pool.poolAddress}.`,
          'success',
          'staking_start',
          pool.id
        );
        return { ok: true };
      }

      case 'decommission_permanent': {
        if (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') {
          return { ok: false, error: 'Pool is already in unbonding lock or completed.' };
        }
        const runDecomm = () =>
          this.initiateDecommissionUnlocked(
            pool,
            'Operator confirmed permanent pool decommissioning.'
          );
        return this.state.mode === 'mainnet' ? await this.withMainnetTxLock(runDecomm) : await runDecomm();
      }

      case 'harvest_now': {
        if (!pool.selfDelegation.enabled) {
          return {
            ok: false,
            error:
              'Self-delegation is set to 0 ML (Pure-Compound Mode). Rewards on the pledge compound inside the pool until decommissioning.',
          };
        }
        if (this.state.mode === 'mainnet') {
          return await this.withMainnetTxLock(async () => {
            const manualDest = this.getEffectiveMainWalletForDisplay();
            const destCheck = validateMintlayerAddress(manualDest, ['mtc']);
            if (!destCheck.valid) {
              return {
                ok: false,
                error: `Invalid Main Wallet harvest destination: ${destCheck.error}`,
              };
            }
            if (!pool.selfDelegation.delegationId) {
              return {
                ok: false,
                error: 'No confirmed on-chain self-delegation ID is bound to this pool.',
              };
            }
            const delgCheck = validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']);
            if (!delgCheck.valid) {
              return {
                ok: false,
                error: `Invalid Self-Delegation ID (mdelg1...): ${delgCheck.error}`,
              };
            }
            if (pool.selfDelegation.pendingHarvestTxId) {
              return {
                ok: false,
                error:
                  'A reward withdrawal for this pool is still awaiting on-chain confirmation in the mempool. Wait for confirmation before harvesting again.',
              };
            }
            const lastMs = pool.selfDelegation.lastHarvestAt
              ? Date.parse(pool.selfDelegation.lastHarvestAt)
              : 0;
            if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < 300_000) {
              const waitSec = Math.max(1, Math.ceil((300_000 - (Date.now() - lastMs)) / 1000));
              return {
                ok: false,
                error: `Duplicate-harvest safety cooldown active (${waitSec}s remaining) while the previous delegation_withdraw confirms.`,
              };
            }
            const harvestAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
            const amtDecimal = atomsToFixedDecimal(harvestAtoms, 6);
            const amt = Number(amtDecimal);
            if (harvestAtoms <= 0n || !Number.isFinite(amt) || amt <= 0) {
              return {
                ok: false,
                error:
                  'No confirmed pending self-delegation rewards are currently available to withdraw on Live Mainnet.',
              };
            }
            const preBalMl = atomsToMlNumberFloor(
              mlToAtomsFloor(pool.selfDelegation.stakedMl) + harvestAtoms,
              6
            );
            const rpc = await this.callLocalMintlayerRpc('wallet', 'delegation_withdraw', {
              account: 0,
              address: manualDest,
              amount: { decimal: amtDecimal },
              delegation_id: pool.selfDelegation.delegationId,
              options: {},
            });
            if (!rpc.ok) {
              this.appendLog(
                'rpc',
                `Live Mainnet delegation_withdraw failed for ${pool.label}`,
                rpc.error || 'Local daemon unreachable.',
                'warning',
                'delegation_withdraw',
                pool.id
              );
              return { ok: false, error: rpc.error };
            }
            const realTxId = String(
              (rpc.result as Record<string, unknown> | undefined)?.tx_id || ''
            ).trim();
            const pendingHarvestLockId = realTxId || `pending-harvest-${Date.now()}`;
            const actualHarvestFeeMl = await this.resolveActualMainnetTxFeeMl(
              rpc.result,
              realTxId
            );
            if (actualHarvestFeeMl > 0) {
              this.walletSpendCanaryGuard.recordKnownOutboundSpend(
                actualHarvestFeeMl,
                `delegation_withdraw fee (${pool.label})`,
                realTxId || null
              );
            }
            pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
              mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + harvestAtoms,
              6
            );
            this.state.rewardStrategy.totalSweptToMainWalletMl = atomsToMlNumberFloor(
              mlToAtomsFloor(this.state.rewardStrategy.totalSweptToMainWalletMl) + harvestAtoms,
              6
            );
            pool.selfDelegation.pendingRewardsMl = 0;
            pool.selfDelegation.lastHarvestAt = new Date().toISOString();
            pool.selfDelegation.pendingHarvestTxId = pendingHarvestLockId;
            pool.selfDelegation.preHarvestBalanceMl = preBalMl;
            pool.selfDelegation.pendingHarvestAmountMl = amt;
            this.mainnetIndexerCache.delete(pool.poolAddress);
            this.recalcPoolMetrics(pool);
            this.userDataStore.saveMainnetPools(this.state.pools);
            this.recordTaxEvent(
              'reward_harvest',
              pool.label,
              amt,
              actualHarvestFeeMl,
              manualDest,
              'Manual operator self-delegation reward harvest',
              realTxId
            );
            this.appendLog(
              'harvest',
              `Manual harvest of ${amt.toFixed(2)} ML from ${pool.label}`,
              `Executed delegation_withdraw (${pool.selfDelegation.delegationId}) -> ${manualDest}. Pool remains active.`,
              'success',
              'delegation_withdraw',
              pool.id
            );
            return { ok: true };
          });
        }

        const manualDest = this.getEffectiveMainWalletForDisplay();
        const amt = Math.max(pool.selfDelegation.pendingRewardsMl, 0.75);
        pool.selfDelegation.totalHarvestedMl = Number(
          (pool.selfDelegation.totalHarvestedMl + amt).toFixed(4)
        );
        this.state.rewardStrategy.totalSweptToMainWalletMl = Number(
          (this.state.rewardStrategy.totalSweptToMainWalletMl + amt).toFixed(4)
        );
        pool.selfDelegation.pendingRewardsMl = 0;
        pool.selfDelegation.lastHarvestAt = new Date().toISOString();
        this.recordTaxEvent(
          'reward_harvest',
          pool.label,
          amt,
          ESTIMATED_NETWORK_FEE_ML,
          manualDest,
          'Manual operator self-delegation reward harvest'
        );
        this.appendLog(
          'harvest',
          `Manual harvest of ${amt.toFixed(2)} ${this.unitLabel()} from ${pool.label}`,
          `Executed delegation_withdraw (${pool.selfDelegation.delegationId}) -> ${manualDest}. Pool remains active.`,
          'success',
          'delegation_withdraw',
          pool.id
        );
        return { ok: true };
      }

      case 'extend_hold_3d': {
        if (pool.state !== 'OVERSATURATED_HOLD') {
          return { ok: false, error: 'Pool is not currently in an oversaturation hold countdown.' };
        }
        pool.holdRemainingSeconds = (pool.holdRemainingSeconds ?? 0) + 3 * 86_400;
        pool.oversaturationDeadlineMs =
          Math.max(Date.now(), pool.oversaturationDeadlineMs ?? Date.now()) + 3 * 86_400_000;
        if (this.state.mode === 'mainnet') {
          this.userDataStore.saveMainnetPools(this.state.pools);
        }
        this.appendLog(
          'oversaturation',
          `Extended oversaturation hold timer on ${pool.label} by +3 Days`,
          `Manual operator override applied.`,
          'info',
          undefined,
          pool.id
        );
        return { ok: true };
      }

      case 'cancel_hold_indefinite': {
        pool.holdPolicy = { type: 'indefinite' };
        pool.holdRemainingSeconds = null;
        pool.oversaturationDeadlineMs = null;
        if (this.state.mode === 'mainnet') {
          this.userDataStore.saveMainnetPools(this.state.pools);
        }
        this.appendLog(
          'oversaturation',
          `Switched ${pool.label} hold timer to Indefinite (auto-decommission disabled)`,
          'Pool will remain active even while oversaturated and display yield-dilution telemetry.',
          'info',
          undefined,
          pool.id
        );
        return { ok: true };
      }

      case 'simulate_surge': {
        if (this.state.mode === 'mainnet') {
          return {
            ok: false,
            error:
              'Simulated external delegation surges are disabled in Live Mainnet mode. Switch to Simulation / Test Run Mode to run stress drills.',
          };
        }
        if (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') {
          return { ok: false, error: 'Cannot add delegation to a decommissioned pool.' };
        }
        pool.externalDelegatedMl += 110_000;
        this.recalcPoolMetrics(pool);
        this.appendLog(
          'oversaturation',
          `Simulated +110,000 ${this.unitLabel()} external delegation inflow into ${pool.label}`,
          `Total stake is now ${pool.totalStakeMl.toLocaleString()} ${this.unitLabel()} (${pool.saturationPct.toFixed(1)}% of ${OPTIMAL_POOL_SATURATION_CAP_ML.toLocaleString()} ML optimal saturation target).`,
          pool.saturationPct >= pool.oversaturationThresholdPct ? 'warning' : 'info',
          undefined,
          pool.id
        );
        return { ok: true };
      }

      case 'simulate_outflow': {
        if (this.state.mode === 'mainnet') {
          return {
            ok: false,
            error:
              'Simulated external delegation outflows are disabled in Live Mainnet mode. Switch to Simulation / Test Run Mode to run stress drills.',
          };
        }
        if (pool.state === 'UNBONDING_LOCK' || pool.state === 'SWEPT_COMPLETE') {
          return { ok: false, error: 'Pool is already decommissioned.' };
        }
        pool.externalDelegatedMl = Math.max(0, pool.externalDelegatedMl - 125_000);
        this.recalcPoolMetrics(pool);
        this.appendLog(
          'oversaturation',
          `Simulated -125,000 ${this.unitLabel()} external delegation outflow from ${pool.label}`,
          `Total stake dropped to ${pool.totalStakeMl.toLocaleString()} ${this.unitLabel()} (${pool.saturationPct.toFixed(1)}% saturation).`,
          'info',
          undefined,
          pool.id
        );
        return { ok: true };
      }
    }
  }

  public updateWalletAddresses(
    mainWalletDepositAddress: string,
    coldDecommissionAddress: string
  ): { ok: boolean; error?: string } {
    const mainClean = (mainWalletDepositAddress || '').trim();
    const coldClean = (coldDecommissionAddress || '').trim();
    const mainRes = validateMintlayerAddress(mainClean, (this.state.mode === 'mainnet' ? ['mtc'] : ['mtc', 'tmt']));
    if (!mainRes.valid) {
      return { ok: false, error: `Main Wallet Address invalid: ${mainRes.error}` };
    }
    const coldRes = validateMintlayerAddress(coldClean, (this.state.mode === 'mainnet' ? ['mtc'] : ['mtc', 'tmt']));
    if (!coldRes.valid) {
      return { ok: false, error: `Cold Decommission Address invalid: ${coldRes.error}` };
    }
    if (mainClean.toLowerCase() === coldClean.toLowerCase()) {
      return {
        ok: false,
        error:
          'Main Wallet Deposit Address and Cold Decommission Address must be distinct addresses for proper custody separation.',
      };
    }
    if (this.getKnownDaemonHotAddresses().has(coldClean.toLowerCase())) {
      return {
        ok: false,
        error:
          'Cold Decommission Address cannot belong to the PC hot wallet-rpc-daemon. Use an isolated external Cold Decommission Vault address.',
      };
    }

    this.state.vault.mainWalletDepositAddress = mainClean;
    this.state.vault.coldDecommissionAddress = coldClean;
    for (const pool of this.state.pools) {
      // On Live Mainnet, a pool's on-chain decommission key is immutable at creation — NEVER mutate
      // coldDecommissionAddress on already-deployed pools (only pre-creation templates or simulation pools).
      const canUpdatePoolCold =
        pool.state === 'PROVISIONING' ||
        pool.state === 'KEY_BACKUP_GATE' ||
        (this.state.mode === 'simulation' && pool.state === 'STAKING_ACTIVE');
      if (canUpdatePoolCold) {
        pool.coldDecommissionAddress = coldClean;
      }
    }
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      'Validated & saved personal Main Wallet and Cold Decommission addresses to isolated local profile',
      `Stored strictly in ${this.state.storageIsolation.windowsDisplayPath} · Harvest Destination: ${this.state.vault.mainWalletDepositAddress} · Cold Decommission: ${this.state.vault.coldDecommissionAddress}`,
      'success'
    );
    return { ok: true };
  }

  public generateFreshLocalVault(): void {
    this.vaultCrypto.regenerateFreshLocalKeys();
    this.state.vault.vaultChecksumSha256 = this.vaultCrypto.getVaultChecksum();
    this.state.vault.spotCheckIndices = this.vaultCrypto.getSpotCheckIndices();
    this.state.vault.backupExported = false;
    this.state.vault.spotCheckVerified = false;
    this.backupGuard.hydratePersistedConfig(undefined, null);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.state.vault.lastIntegrityReport = this.vaultCrypto.verifyLocalVaultIntegrity(
      this.userDataStore.getVaultFilePath(),
      this.userDataStore.isOutsideAppDir,
      this.state.vault.encryptedAtRestPathDisplay
    );
    this.appendLog(
      'security',
      'Generated brand-new local Staking & Delegation Withdrawal keys on this PC',
      `New encrypted vault checksum ${this.state.vault.vaultChecksumSha256.slice(0, 12).toUpperCase()}… sealed in ${this.state.vault.encryptedAtRestPathDisplay}. Complete the .mlvault backup export and 2-word spot-check before funding Live Mainnet.`,
      'success'
    );
  }

  public runVaultIntegrityCheck(): VaultIntegrityReport {
    this.persistLocalUserProfile();
    const report = this.vaultCrypto.verifyLocalVaultIntegrity(
      this.userDataStore.getVaultFilePath(),
      this.userDataStore.isOutsideAppDir,
      this.state.vault.encryptedAtRestPathDisplay
    );
    this.state.vault.lastIntegrityReport = report;
    this.fullStackUpdateEngine.markPreservedAssetsVerified(report.verified, {
      vault: report.verified,
      pools: true,
      addresses: Boolean(
        this.state.vault.mainWalletDepositAddress.trim() &&
          this.state.vault.coldDecommissionAddress.trim()
      ),
      auditLogs: true,
      settings: this.userDataStore.isOutsideAppDir,
    });
    this.appendLog(
      'security',
      report.verified
        ? `Local Vault Cryptographic Integrity Check PASSED (${report.vaultChecksumShort})`
        : 'Local Vault Cryptographic Integrity Check flagged an issue',
      report.summary,
      report.verified ? 'success' : 'warning'
    );
    return report;
  }

  public verifyExportedVaultBundle(
    bundleJson: string,
    passphrase: string
  ): VaultBundleVerificationResult {
    const result = this.vaultCrypto.verifyEncryptedBundle(bundleJson, passphrase);
    this.appendLog(
      'security',
      result.verified
        ? `Encrypted .mlvault Backup Verified (${result.vaultChecksumShort ?? 'OK'})`
        : 'Encrypted .mlvault Backup Verification Failed',
      result.message,
      result.verified ? 'success' : 'warning'
    );
    return result;
  }

  public async verifyExportedVaultBundleAsync(
    bundleJson: string,
    passphrase: string
  ): Promise<VaultBundleVerificationResult> {
    const result = await this.vaultCrypto.verifyEncryptedBundleAsync(bundleJson, passphrase);
    this.appendLog(
      'security',
      result.verified
        ? `Encrypted .mlvault Backup Verified (${result.vaultChecksumShort ?? 'OK'})`
        : 'Encrypted .mlvault Backup Verification Failed',
      result.message,
      result.verified ? 'success' : 'warning'
    );
    return result;
  }

  public runShareabilityCheck(): import('../shared/types.ts').ShareabilityScanReport {
    const report = runShareabilityScan(this.userDataStore);
    this.state.lastShareabilityScan = report;
    this.appendLog(
      'security',
      report.clean
        ? `Privacy & Shareability Check PASSED (${report.scannedFileCount} files scanned — safe to share)`
        : 'Privacy & Shareability Check flagged personal data or missing exclusions',
      report.summaryBanner,
      report.clean ? 'success' : 'warning'
    );
    return report;
  }

  public depositToStagingVault(amountMl: number): { ok: boolean; error?: string } {
    if (this.state.mode === 'mainnet') {
      return {
        ok: false,
        error:
          'Synthetic Staging Vault deposits are disabled in Live Mainnet mode. Fund your live wallet address directly on Mintlayer Mainnet via your local wallet-rpc-daemon.',
      };
    }
    if (!Number.isFinite(amountMl) || amountMl <= 0) {
      return { ok: false, error: 'Deposit amount must be greater than zero.' };
    }
    this.state.vault.stagingVaultBalanceMl = Number(
      (this.state.vault.stagingVaultBalanceMl + amountMl).toFixed(2)
    );
    this.safeguards.recordIncomingStagingUtxo(1);
    const targetThreshold = Math.max(
      this.getMinLaunchThresholdMl(),
      this.state.rewardStrategy.customLaunchThresholdMl
    );
    const pct = Math.min(
      100,
      Math.round((this.state.vault.stagingVaultBalanceMl / Math.max(1, targetThreshold)) * 100)
    );
    const nextPoolNum = this.getNextPoolNumber();
    this.appendLog(
      'lifecycle',
      this.state.rewardStrategy.mode === 'hold_and_accumulate'
        ? `Deposited +${amountMl.toLocaleString()} ${this.unitLabel()} — added to Next-Pool Reserve (${pct}% of ${targetThreshold.toLocaleString()} ${this.unitLabel()} target toward Pool #${nextPoolNum})`
        : `Funded Staging Vault with +${amountMl.toLocaleString()} ${this.unitLabel()}`,
      `Staging balance is now ${this.state.vault.stagingVaultBalanceMl.toLocaleString()} ${this.unitLabel()}. Master cold seed is never stored locally.`,
      'success'
    );
    if (this.state.rewardStrategy.mode === 'hold_and_accumulate') {
      void this.tryAutoSpawnPoolFromReserveUnlocked(false);
    }
    this.recomputeDerivedState();
    return { ok: true };
  }

  public markBackupExported(): void {
    const now = new Date().toISOString();
    this.state.vault.backupExported = true;
    for (const k of this.state.vault.keys) {
      if (k.storedLocally) k.exportedAt = now;
    }
    const backupCtx = this.collectBackupGuardPortfolioContext();
    this.backupGuard.recordVaultBackupExport(backupCtx.activePoolCount, backupCtx.coldAddresses);
    this.appendLog(
      'security',
      'Encrypted .mlvault backup exported with SHA-256 verification',
      `Vault Checksum: ${this.state.vault.vaultChecksumSha256.slice(0, 16)}...`,
      'success'
    );
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
  }

  public verifyBackupSpotCheck(
    wordA: string,
    wordB: string,
    checksumPrefix: string
  ): { verified: boolean; message: string } {
    const res = this.vaultCrypto.verifySpotCheck(wordA, wordB, checksumPrefix);
    if (res.verified) {
      const now = new Date().toISOString();
      this.state.vault.spotCheckVerified = true;
      this.state.vault.backupExported = true;
      for (const k of this.state.vault.keys) {
        if (k.storedLocally) k.verifiedAt = now;
      }
      this.appendLog(
        'security',
        '2-Word & SHA-256 Backup Spot-Check Verified',
        'Live Mainnet 40,000+ ML pool funding gate is now unlocked.',
        'success'
      );
      this.recomputeDerivedState();
      this.persistLocalUserProfile();
    }
    return res;
  }

  public updateWatchdogConfig(partial: Partial<OrchestratorState['watchdogConfig']>): void {
    const resolvedVpnDropGuard =
      typeof partial.vpnDropGuard === 'boolean'
        ? partial.vpnDropGuard
        : typeof partial.expressVpnDropGuard === 'boolean'
          ? partial.expressVpnDropGuard
          : this.state.watchdogConfig.expressVpnDropGuard;

    this.state.watchdogConfig = {
      ...this.state.watchdogConfig,
      ...partial,
      expressVpnDropGuard: resolvedVpnDropGuard,
      vpnDropGuard: resolvedVpnDropGuard,
      vpnCheckupCompleted: {
        ...this.state.watchdogConfig.vpnCheckupCompleted,
        ...(partial.vpnCheckupCompleted || {}),
      },
    };

    const cfg = this.state.watchdogConfig;
    this.hudSecurityConfig.closeToTrayOnClose = cfg.minimizeToTrayOnClose;
    this.syncWatchdogDerivedStatus();

    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'watchdog',
      'Updated Windows 11 PC Watchdog & VPN Drop Guard (Any VPN) settings',
      `Auto-Resume: ${cfg.autoResumeAfterReboot ? 'ON' : 'OFF'} · Sleep Guard: ${cfg.keepPcAwakeWhileStaking ? 'ON' : 'OFF'} · VPN Drop Guard (Any VPN): ${cfg.expressVpnDropGuard ? 'ON' : 'OFF'}`,
      'info'
    );
  }

  public triggerResilienceDrill(drill: 'windows_reboot' | 'vpn_drop' | 'expressvpn_drop'): void {
    if (drill === 'windows_reboot') {
      if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
      this.activeWatchdogSimDrill.reboot = true;
      this.state.watchdogStatus.pcWatchdogState = 'recovering';
      this.state.watchdogStatus.pcWatchdogTip =
        'Simulated Windows 11 Update reboot in progress — Task Scheduler restarting shared node-daemon & resuming pools...';
      this.appendLog(
        'watchdog',
        'Drill: Simulated Windows 11 Update Reboot detected',
        'Windows Task Scheduler triggered unattended resume of shared node-daemon and wallet-rpc-daemon.',
        'warning'
      );

      this.recoveryTimer = setTimeout(() => {
        this.recoveryTimer = null;
        this.activeWatchdogSimDrill.reboot = false;
        const now = new Date().toISOString();
        this.state.watchdogStatus.lastRebootRecoveryAt = now;
        this.syncWatchdogDerivedStatus();
        this.appendLog(
          'watchdog',
          'Auto-Resume after Windows 11 reboot succeeded (0 pools lost)',
          'Simulated reboot recovery completed and watchdog returned to live status.',
          'success'
        );
      }, 4500);
    } else {
      if (this.vpnRecoveryTimer) clearTimeout(this.vpnRecoveryTimer);
      this.activeWatchdogSimDrill.vpn = true;
      this.state.watchdogStatus.vpnLinkState = 'reconnecting';
      this.state.watchdogStatus.peerCount = 2;
      this.state.watchdogStatus.indexerBackoffSeconds = 4;
      this.state.watchdogStatus.vpnLinkTip =
        'Simulated VPN tunnel reconnect — 127.0.0.1 local RPC stayed online across VPN kill switch; reconnecting Mintlayer P2P peers...';
      this.appendLog(
        'watchdog',
        'Drill: VPN server switch / tunnel drop simulated (Any VPN)',
        'Local HUD <-> wallet-rpc-daemon (127.0.0.1 loopback) remained uninterrupted during simulated VPN kill switch / tunnel switch. Triggering peer reconnect + 4s indexer retry backoff.',
        'warning'
      );

      this.vpnRecoveryTimer = setTimeout(() => {
        this.vpnRecoveryTimer = null;
        this.activeWatchdogSimDrill.vpn = false;
        const now = new Date().toISOString();
        this.state.watchdogStatus.peerCount = 15;
        this.state.watchdogStatus.indexerBackoffSeconds = 0;
        this.state.watchdogStatus.lastVpnRecoveryAt = now;
        this.syncWatchdogDerivedStatus();
        this.appendLog(
          'watchdog',
          'VPN Drop Guard simulation drill completed (15 simulated peers restored)',
          'Zero missed IPC calls on 127.0.0.1 loopback interface; returned to live VPN Guard telemetry.',
          'success'
        );
      }, 4500);
    }
  }

  // --- Live wallet-rpc-daemon Hot Wallet Lifecycle & Mainnet Autopilot ---

  private extractAddressList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const addr = String(rec.address || '').trim();
        if (addr) out.push(addr);
      }
    }
    return out;
  }

  private extractPoolIdSet(raw: unknown): Set<string> {
    const out = new Set<string>();
    if (!Array.isArray(raw)) return out;
    for (const item of raw) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const id = String(rec.pool_id || rec.poolId || '').trim();
        if (id) out.add(id);
      }
    }
    return out;
  }

  private async resolveNewPoolIdAfterCreate(
    createResult: unknown,
    existingPoolIds: Set<string>
  ): Promise<string | null> {
    const resObj = (createResult ?? {}) as Record<string, unknown>;
    const direct = String(resObj.pool_id || resObj.poolId || '').trim();
    if (direct) return direct;

    // Official wallet-rpc-daemon staking_create_pool returns RpcNewTransaction (tx_id, tx, fees, broadcasted)
    // without pool_id directly — sync and diff staking_list_pools to resolve the newly created mpool1... ID.
    await this.callLocalMintlayerRpc('wallet', 'wallet_sync', []);
    const afterRpc = await this.callLocalMintlayerRpc('wallet', 'staking_list_pools', { account: 0 });
    if (afterRpc.ok && Array.isArray(afterRpc.result)) {
      for (const item of afterRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const id = String(rec.pool_id || rec.poolId || '').trim();
        if (id && !existingPoolIds.has(id)) {
          return id;
        }
      }
    }
    return null;
  }

  private async ensureDaemonDelegationOwnerAddress(): Promise<{
    ok: boolean;
    address?: string;
    error?: string;
  }> {
    const showRpc = await this.callLocalMintlayerRpc('wallet', 'address_show', {
      account: 0,
      include_change_addresses: false,
    });
    if (showRpc.ok) {
      const existing = this.extractAddressList(showRpc.result);
      if (existing.length > 0) {
        this.state.liveDaemonWallet.delegationOwnerAddress = existing[0];
        if (!this.state.liveDaemonWallet.primaryDepositAddress) {
          this.state.liveDaemonWallet.primaryDepositAddress = existing[0];
        }
        return { ok: true, address: existing[0] };
      }
    }
    const newRpc = await this.callLocalMintlayerRpc('wallet', 'address_new', { account: 0 });
    if (!newRpc.ok) {
      return { ok: false, error: newRpc.error || 'Failed to generate account 0 address in wallet-rpc-daemon.' };
    }
    const rec = (newRpc.result ?? {}) as Record<string, unknown>;
    const addr = String(rec.address || '').trim();
    if (!addr) {
      return { ok: false, error: 'wallet-rpc-daemon address_new returned an empty address.' };
    }
    this.state.liveDaemonWallet.delegationOwnerAddress = addr;
    if (!this.state.liveDaemonWallet.primaryDepositAddress) {
      this.state.liveDaemonWallet.primaryDepositAddress = addr;
    }
    return { ok: true, address: addr };
  }

  public async probeLiveDaemonWallet(): Promise<{
    ok: boolean;
    liveDaemonWallet: LiveDaemonWalletState;
    error?: string;
    state: OrchestratorState;
  }> {
    const probeEpoch = this.modeEpoch;
    const now = new Date().toISOString();
    const lw = this.state.liveDaemonWallet;
    const infoRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_info', []);

    if (!infoRpc.ok) {
      const errText = infoRpc.error || 'Local wallet-rpc-daemon unreachable.';
      const lower = errText.toLowerCase();
      const daemonReachable =
        lower.includes('no wallet') ||
        lower.includes('not loaded') ||
        lower.includes('rejected wallet_info');
      lw.daemonReachable = daemonReachable;
      lw.walletOpen = false;
      this.setWalletLockState('unknown');
      this.confirmedSpendableAtoms = 0n;
      lw.walletId = null;
      lw.accountAddresses = [];
      lw.stakingStatus = 'unknown';
      lw.lastSyncedAt = now;
      lw.lastError = errText;
      this.recomputeDerivedState();
      return { ok: daemonReachable, liveDaemonWallet: lw, error: errText, state: this.getState() };
    }

    const infoObj = (infoRpc.result ?? {}) as Record<string, unknown>;
    lw.daemonReachable = true;
    lw.walletOpen = true;
    lw.walletId = String(infoObj.wallet_id || infoObj.walletId || 'loaded').trim() || 'loaded';
    lw.lastError = null;
    if (infoObj.locked === true || infoObj.is_locked === true) {
      this.setWalletLockState('locked');
      lw.encryptionEnabled = true;
    }

    const [addrRpc, balRpc, statusRpc] = await Promise.all([
      this.callLocalMintlayerRpc('wallet', 'address_show', {
        account: 0,
        include_change_addresses: false,
      }),
      this.callLocalMintlayerRpc('wallet', 'account_balance', {
        account: 0,
        utxo_states: ['Confirmed'],
        with_locked: null,
      }),
      this.callLocalMintlayerRpc('wallet', 'staking_status', { account: 0 }),
    ]);

    let addrs = this.extractAddressList(addrRpc.ok ? addrRpc.result : []);
    if (addrs.length === 0) {
      const createdAddr = await this.callLocalMintlayerRpc('wallet', 'address_new', { account: 0 });
      if (createdAddr.ok && createdAddr.result && typeof createdAddr.result === 'object') {
        const a = String((createdAddr.result as Record<string, unknown>).address || '').trim();
        if (a) addrs = [a];
      }
    }
    lw.accountAddresses = addrs;
    if (addrs.length > 0) {
      lw.primaryDepositAddress = addrs[0];
      lw.delegationOwnerAddress = addrs[0];
    }

    if (balRpc.ok && balRpc.result && typeof balRpc.result === 'object') {
      const bRec = balRpc.result as { coins?: { decimal?: string }; decimal?: string };
      const rawBal = bRec.coins?.decimal ?? bRec.decimal;
      const parsedBal = parseOptionalDecimal(rawBal);
      if (parsedBal !== null) {
        this.confirmedSpendableAtoms = mlToAtomsFloor(
          typeof rawBal === 'string' ? rawBal : parsedBal
        );
        lw.confirmedSpendableMl = atomsToMlNumberFloor(this.confirmedSpendableAtoms, 6);
        if (this.state.mode === 'mainnet' && this.modeEpoch === probeEpoch) {
          this.state.vault.stagingVaultBalanceMl = Number(lw.confirmedSpendableMl.toFixed(2));
        }
      }
    }

    if (statusRpc.ok) {
      const isStaking =
        typeof statusRpc.result === 'boolean'
          ? statusRpc.result
          : String(statusRpc.result || '').toLowerCase() === 'staking';
      lw.stakingStatus = isStaking ? 'staking' : 'paused';
      // staking_status is read-only and returns "NotStaking" even when keys are locked;
      // only mark walletLockState = 'unlocked' when active staking is confirmed (unlocking is required to stake).
      // Otherwise preserve 'locked', 'unlocked' (from explicit session unlock), or 'unknown'.
      if (isStaking) {
        this.setWalletLockState('unlocked');
      }
    } else if (statusRpc.error) {
      const lowerStatusErr = statusRpc.error.toLowerCase();
      if (lowerStatusErr.includes('locked') || lowerStatusErr.includes('decrypt')) {
        this.setWalletLockState('locked');
        lw.encryptionEnabled = true;
      }
      lw.stakingStatus = 'unknown';
    }

    if (this.state.mode === 'mainnet' && this.modeEpoch === probeEpoch) {
      this.vaultCrypto.setLiveMainnetContext(
        true,
        lw.primaryDepositAddress,
        lw.delegationOwnerAddress
      );
    }

    lw.lastSyncedAt = now;
    this.recomputeDerivedState();
    return { ok: true, liveDaemonWallet: lw, state: this.getState() };
  }

  public async createOrRecoverDaemonHotWallet(opts: {
    action: 'create' | 'recover';
    mnemonic?: string;
    encryptionPassword?: string;
  }): Promise<{
    ok: boolean;
    generatedMnemonic?: string;
    words?: string[];
    checksumSha256?: string;
    primaryDepositAddress?: string | null;
    error?: string;
    state: OrchestratorState;
  }> {
    const targetPath = this.state.liveDaemonWallet.managedWalletPath;
    // Never .trim() passwords — preserve exact characters and require >= 8 chars whenever storing seed phrase on disk
    const encPass = typeof opts.encryptionPassword === 'string' ? opts.encryptionPassword : '';
    if (encPass.length < 8) {
      return {
        ok: false,
        error:
          'A wallet encryption password of at least 8 characters is mandatory when creating or recovering a Mainnet hot wallet with stored seed phrase.',
        state: this.getState(),
      };
    }

    let rpcRes: { ok: boolean; result?: unknown; error?: string };

    if (opts.action === 'recover') {
      const cleanMnemonic = (opts.mnemonic || '').trim().replace(/\s+/g, ' ');
      const wordCount = cleanMnemonic.split(' ').filter(Boolean).length;
      if (wordCount !== 12 && wordCount !== 15 && wordCount !== 18 && wordCount !== 21 && wordCount !== 24) {
        return {
          ok: false,
          error: 'Recovery phrase must be 12, 15, 18, 21, or 24 valid BIP-39 words.',
          state: this.getState(),
        };
      }
      rpcRes = await this.callLocalMintlayerRpc('wallet', 'wallet_recover', {
        path: targetPath,
        store_seed_phrase: true,
        mnemonic: cleanMnemonic,
        passphrase: null,
        hardware_wallet: null,
      });
    } else {
      rpcRes = await this.callLocalMintlayerRpc('wallet', 'wallet_create', {
        path: targetPath,
        store_seed_phrase: true,
        mnemonic: null,
        passphrase: null,
        hardware_wallet: null,
      });
    }

    if (!rpcRes.ok) {
      this.appendLog(
        'rpc',
        `wallet-rpc-daemon ${opts.action === 'create' ? 'wallet_create' : 'wallet_recover'} failed`,
        rpcRes.error || 'RPC error',
        'warning',
        opts.action === 'create' ? 'wallet_create' : 'wallet_recover'
      );
      return { ok: false, error: rpcRes.error, state: this.getState() };
    }

    this.state.liveDaemonWallet.seedStoredInDaemon = true;

    let generatedMnemonic: string | undefined;
    if (opts.action === 'create' && rpcRes.result && typeof rpcRes.result === 'object') {
      const resObj = rpcRes.result as {
        mnemonic?: { content?: { mnemonic?: string }; mnemonic?: string } | string;
      };
      if (typeof resObj.mnemonic === 'string') {
        generatedMnemonic = resObj.mnemonic.trim();
      } else if (resObj.mnemonic && typeof resObj.mnemonic === 'object') {
        const inner = resObj.mnemonic.content?.mnemonic || resObj.mnemonic.mnemonic;
        if (typeof inner === 'string' && inner.trim()) {
          generatedMnemonic = inner.trim();
        }
      }
    }

    const words = generatedMnemonic ? generatedMnemonic.split(/\s+/).filter(Boolean) : undefined;
    const checksumSha256 = generatedMnemonic
      ? crypto.createHash('sha256').update(generatedMnemonic, 'utf8').digest('hex')
      : undefined;

    const encRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_encrypt_private_keys', {
      password: encPass,
    });
    if (!encRpc.ok) {
      this.state.liveDaemonWallet.encryptionEnabled = false;
      this.setWalletLockState('unknown');
      // Immediately attempt to purge plaintext seed from SQLite if encryption failed
      const purgeRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_purge_seed_phrase', []);
      if (purgeRpc.ok) {
        this.state.liveDaemonWallet.seedStoredInDaemon = false;
      }
      await this.probeLiveDaemonWallet();
      this.appendLog(
        'security',
        'CRITICAL: wallet_encrypt_private_keys failed — hot wallet is UNENCRYPTED on disk',
        `${encRpc.error || 'Local wallet-rpc-daemon rejected encryption request.'} ${purgeRpc.ok ? 'Stored seed phrase was automatically purged from SQLite.' : 'WARNING: failed to purge stored seed phrase.'}`,
        'critical',
        'wallet_encrypt_private_keys'
      );
      return {
        ok: false,
        generatedMnemonic,
        words,
        checksumSha256,
        primaryDepositAddress: this.state.liveDaemonWallet.primaryDepositAddress,
        error: `Wallet file was created, but wallet_encrypt_private_keys failed: ${encRpc.error || 'unknown RPC error'}. Your hot wallet DB on disk is currently UNENCRYPTED — encrypt or remove it before funding.`,
        state: this.getState(),
      };
    }
    this.state.liveDaemonWallet.encryptionEnabled = true;
    const unlockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
      password: encPass,
    });
    this.setWalletLockState(unlockRpc.ok ? 'unlocked' : 'locked');

    await this.probeLiveDaemonWallet();
    this.appendLog(
      'security',
      opts.action === 'create'
        ? 'Created live Mainnet hot wallet inside local wallet-rpc-daemon'
        : 'Recovered live Mainnet hot wallet inside local wallet-rpc-daemon',
      `Stored in ${targetPath}. Primary deposit address: ${this.state.liveDaemonWallet.primaryDepositAddress || 'pending'}. Recovery seed is stored encrypted inside the local daemon SQLite DB and NEVER written to ML-PoolOps logs or JSON.`,
      'success',
      opts.action === 'create' ? 'wallet_create' : 'wallet_recover'
    );

    return {
      ok: true,
      generatedMnemonic,
      words,
      checksumSha256,
      primaryDepositAddress: this.state.liveDaemonWallet.primaryDepositAddress,
      state: this.getState(),
    };
  }

  public async openDaemonHotWallet(opts: {
    password?: string;
  }): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const targetPath = this.state.liveDaemonWallet.managedWalletPath;
    const pass = typeof opts.password === 'string' && opts.password.length > 0 ? opts.password : null;
    if (pass) {
      const integrityGate = await this.binaryIntegrityGuard.assertPreOpIntegrity(
        'openDaemonHotWallet'
      );
      this.state.binaryIntegrity = integrityGate.status;
      if (!integrityGate.allowed) {
        this.recomputeDerivedState();
        return {
          ok: false,
          error:
            integrityGate.reason ||
            'Blocked opening and unlocking hot wallet due to runtime binary integrity mismatch.',
          state: this.getState(),
        };
      }
    }
    const openRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_open', {
      path: targetPath,
      password: pass,
      force_migrate_wallet_type: null,
      hardware_wallet: null,
    });
    if (!openRpc.ok) {
      return { ok: false, error: openRpc.error, state: this.getState() };
    }
    if (pass) {
      this.state.liveDaemonWallet.encryptionEnabled = true;
      const unlockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
        password: pass,
      });
      this.setWalletLockState(unlockRpc.ok ? 'unlocked' : 'locked');
    } else {
      // Wallet opened without password: lock status remains 'unknown' until staking_status confirms active staking or user unlocks
      this.setWalletLockState('unknown');
    }
    await this.probeLiveDaemonWallet();
    this.appendLog(
      'security',
      'Opened local wallet-rpc-daemon hot staking wallet',
      `Wallet path: ${targetPath}`,
      'success',
      'wallet_open'
    );
    return { ok: true, state: this.getState() };
  }

  public async unlockDaemonHotWallet(
    password: string
  ): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const rawPass = typeof password === 'string' ? password : '';
    if (!rawPass) {
      return { ok: false, error: 'Wallet password is required to unlock private keys.', state: this.getState() };
    }
    const integrityGate = await this.binaryIntegrityGuard.assertPreOpIntegrity(
      'unlockDaemonHotWallet'
    );
    this.state.binaryIntegrity = integrityGate.status;
    if (!integrityGate.allowed) {
      this.recomputeDerivedState();
      return {
        ok: false,
        error:
          integrityGate.reason ||
          'Blocked wallet unlock due to runtime binary integrity mismatch.',
        state: this.getState(),
      };
    }
    const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
      password: rawPass,
    });
    if (!rpc.ok) {
      return { ok: false, error: rpc.error, state: this.getState() };
    }
    this.setWalletLockState('unlocked');
    this.state.liveDaemonWallet.encryptionEnabled = true;
    await this.probeLiveDaemonWallet();
    this.appendLog('security', 'Unlocked wallet-rpc-daemon private keys for live staking', 'Hot staking and self-delegation harvesting are now authorized.', 'success', 'wallet_unlock_private_keys');
    return { ok: true, state: this.getState() };
  }

  public async lockDaemonHotWallet(): Promise<{ ok: boolean; error?: string; state: OrchestratorState }> {
    const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_lock_private_keys', []);
    if (!rpc.ok) {
      return { ok: false, error: rpc.error, state: this.getState() };
    }
    this.setWalletLockState('locked');
    this.state.liveDaemonWallet.encryptionEnabled = true;
    await this.probeLiveDaemonWallet();
    this.appendLog('security', 'Locked wallet-rpc-daemon private keys', 'Spending and block signing paused until unlocked.', 'warning', 'wallet_lock_private_keys');
    return { ok: true, state: this.getState() };
  }

  public async newDaemonDepositAddress(): Promise<{
    ok: boolean;
    address?: string;
    error?: string;
    state: OrchestratorState;
  }> {
    const rpc = await this.callLocalMintlayerRpc('wallet', 'address_new', { account: 0 });
    if (!rpc.ok) {
      return { ok: false, error: rpc.error, state: this.getState() };
    }
    const addr = String((rpc.result as Record<string, unknown> | undefined)?.address || '').trim();
    if (!addr) {
      return { ok: false, error: 'wallet-rpc-daemon address_new returned an empty address.', state: this.getState() };
    }
    this.state.liveDaemonWallet.primaryDepositAddress = addr;
    if (!this.state.liveDaemonWallet.delegationOwnerAddress) {
      this.state.liveDaemonWallet.delegationOwnerAddress = addr;
    }
    const existingAddrs = this.state.liveDaemonWallet.accountAddresses || [];
    if (!existingAddrs.includes(addr)) {
      this.state.liveDaemonWallet.accountAddresses = [...existingAddrs, addr];
    }
    this.recomputeDerivedState();
    return { ok: true, address: addr, state: this.getState() };
  }

  public async revealDaemonHotWalletSeed(opts: {
    confirmReveal: boolean;
    password?: string;
  }): Promise<{
    ok: boolean;
    mnemonic?: string;
    words?: string[];
    checksumSha256?: string;
    shortChecksum?: string;
    error?: string;
    state: OrchestratorState;
  }> {
    if (!opts.confirmReveal) {
      return {
        ok: false,
        error: 'Explicit reveal confirmation is required before displaying the hot wallet recovery seed.',
        state: this.getState(),
      };
    }

    const pass = typeof opts.password === 'string' ? opts.password : '';
    if (pass.length === 0) {
      return {
        ok: false,
        error:
          'Wallet encryption password is required to re-verify your identity before revealing the hot wallet recovery seed.',
        state: this.getState(),
      };
    }

    return this.withMainnetTxLock(async () => {
      const wasLocked =
        this.walletLockState === 'locked' || this.state.liveDaemonWallet.walletLocked;
      const wasStaking = this.state.liveDaemonWallet.stakingStatus === 'staking';
      let unlockedForReveal = false;

      try {
        // Always re-verify the password against wallet-rpc-daemon even if the hot wallet is currently unlocked:
        // locking first forces wallet_unlock_private_keys to validate the user's password cryptographically.
        if (!wasLocked) {
          const preLockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_lock_private_keys', []);
          if (!preLockRpc.ok) {
            const lockErr = preLockRpc.error || 'Failed to verify hot wallet encryption state.';
            return {
              ok: false,
              error: `Password re-verification failed (${lockErr}). Ensure your hot wallet is encrypted before revealing the seed.`,
              state: this.getState(),
            };
          }
          this.setWalletLockState('locked');
          this.state.liveDaemonWallet.encryptionEnabled = true;
        }

        const unlockRpc = await this.callLocalMintlayerRpc('wallet', 'wallet_unlock_private_keys', {
          password: pass,
        });
        if (!unlockRpc.ok) {
          this.setWalletLockState('locked');
          this.state.liveDaemonWallet.encryptionEnabled = true;
          this.recomputeDerivedState();
          return {
            ok: false,
            error: unlockRpc.error || 'Wallet password rejected by local wallet-rpc-daemon.',
            state: this.getState(),
          };
        }
        unlockedForReveal = true;
        this.setWalletLockState('unlocked');
        this.state.liveDaemonWallet.encryptionEnabled = true;

        const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_show_seed_phrase', []);
        if (!rpc.ok) {
          const errMsg = rpc.error || 'Failed to read recovery seed from local wallet-rpc-daemon.';
          const lower = errMsg.toLowerCase();
          if (lower.includes('locked') || lower.includes('decrypt')) {
            this.setWalletLockState('locked');
            this.state.liveDaemonWallet.encryptionEnabled = true;
            return {
              ok: false,
              error: 'Hot wallet is locked. Enter your wallet encryption password and click Reveal Seed again.',
              state: this.getState(),
            };
          }
          return { ok: false, error: errMsg, state: this.getState() };
        }

        if (rpc.result === null || rpc.result === undefined) {
          this.state.liveDaemonWallet.seedStoredInDaemon = false;
          this.recomputeDerivedState();
          return {
            ok: false,
            error:
              'No recovery seed phrase is stored inside this wallet-rpc-daemon SQLite database. It was either created with seed storage disabled or previously purged.',
            state: this.getState(),
          };
        }

        let words: string[] = [];
        if (typeof rpc.result === 'string') {
          words = rpc.result.trim().split(/\s+/).filter(Boolean);
        } else if (Array.isArray(rpc.result)) {
          words = rpc.result.map((w) => String(w || '').trim()).filter(Boolean);
        } else if (typeof rpc.result === 'object') {
          const rec = rpc.result as { seed_phrase?: string[] | string; mnemonic?: string[] | string };
          const rawSeed = rec.seed_phrase ?? rec.mnemonic;
          if (Array.isArray(rawSeed)) {
            words = rawSeed.map((w) => String(w || '').trim()).filter(Boolean);
          } else if (typeof rawSeed === 'string') {
            words = rawSeed.trim().split(/\s+/).filter(Boolean);
          }
        }

        if (words.length < 12) {
          return {
            ok: false,
            error: 'wallet-rpc-daemon returned an unexpected seed phrase payload.',
            state: this.getState(),
          };
        }

        const mnemonic = words.join(' ');
        const checksumSha256 = crypto.createHash('sha256').update(mnemonic, 'utf8').digest('hex');
        const shortChecksum = checksumSha256.slice(0, 16).toUpperCase();
        this.state.liveDaemonWallet.seedStoredInDaemon = true;
        this.appendLog(
          'security',
          'Hot wallet recovery seed revealed on local 127.0.0.1 HUD (password re-verified)',
          `Verified SHA-256 fingerprint: ${shortChecksum}… (auto-hides in 60s; mnemonic is never written to logs).`,
          'warning',
          'wallet_show_seed_phrase'
        );

        return {
          ok: true,
          mnemonic,
          words,
          checksumSha256,
          shortChecksum,
          state: this.getState(),
        };
      } finally {
        if (wasLocked && unlockedForReveal) {
          // Restore locked state immediately so revealing the seed never leaves a previously-locked wallet unlocked
          await this.callLocalMintlayerRpc('wallet', 'wallet_lock_private_keys', []);
          this.setWalletLockState('locked');
          this.recomputeDerivedState();
        } else if (!wasLocked && unlockedForReveal && wasStaking && !this.operatorPausedMainnetStaking) {
          await this.ensureMainnetStakingStarted();
          this.recomputeDerivedState();
        }
      }
    });
  }

  public async purgeDaemonHotWalletSeed(): Promise<{
    ok: boolean;
    error?: string;
    state: OrchestratorState;
  }> {
    if (this.state.mode !== 'mainnet') {
      return {
        ok: false,
        error: 'Purging the live wallet-rpc-daemon recovery seed is only allowed in Live Mainnet mode.',
        state: this.getState(),
      };
    }
    const rpc = await this.callLocalMintlayerRpc('wallet', 'wallet_purge_seed_phrase', []);
    if (!rpc.ok) {
      return {
        ok: false,
        error: rpc.error || 'Failed to purge stored recovery seed from local wallet-rpc-daemon.',
        state: this.getState(),
      };
    }
    this.state.liveDaemonWallet.seedStoredInDaemon = false;
    this.recomputeDerivedState();
    this.appendLog(
      'security',
      'Purged stored recovery seed phrase from local wallet-rpc-daemon SQLite DB',
      'Staking keys remain active in mainnet-hot-wallet.sqlite; the stored mnemonic copy has been permanently removed from the PC DB.',
      'warning',
      'wallet_purge_seed_phrase'
    );
    return { ok: true, state: this.getState() };
  }

  private async advancePendingMainnetSelfDelegation(pool: StakingPool): Promise<boolean> {
    if (this.state.mode !== 'mainnet') return false;
    const epoch = this.modeEpoch;
    const targetMl = pool.pendingSelfDelegationTargetMl ?? 0;
    const targetAtoms = mlToAtomsFloor(targetMl);
    if (targetAtoms <= 0n) return false;
    if (!pool.poolAddress || pool.poolAddress.startsWith('pending-tx:') || pool.state === 'CREATING_POOL') {
      return false;
    }
    if (!validateMintlayerAddress(pool.poolAddress, ['mpool']).valid) {
      return false;
    }
    const lw = this.state.liveDaemonWallet;
    if (!lw.walletOpen || this.walletLockState !== 'unlocked' || lw.walletLocked) return false;

    if (!pool.selfDelegation.delegationId) {
      const ownerRes = await this.ensureDaemonDelegationOwnerAddress();
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return false;
      if (!ownerRes.ok || !ownerRes.address) {
        return false;
      }
      const delgCreateRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_create', {
        account: 0,
        address: ownerRes.address,
        pool_id: pool.poolAddress,
        options: {},
      });
      if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return false;
      if (!delgCreateRpc.ok) {
        this.appendLog(
          'rpc',
          `Deferred delegation_create for ${pool.label} (retrying automatically on next sync)`,
          delgCreateRpc.error || 'Waiting for pool confirmation in chainstate.',
          'warning',
          'delegation_create',
          pool.id
        );
        return false;
      }
      const delgRes = (delgCreateRpc.result ?? {}) as { delegation_id?: string; delegationId?: string };
      const realDelegationId = String(delgRes.delegation_id || delgRes.delegationId || '').trim();
      if (!realDelegationId || !validateMintlayerAddress(realDelegationId, ['mdelg']).valid) {
        return false;
      }
      this.walletSpendCanaryGuard.recordKnownOutboundSpend(
        ESTIMATED_NETWORK_FEE_ML,
        `delegation_create fee (${pool.label})`,
        String((delgCreateRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || null
      );
      pool.selfDelegation.delegationId = realDelegationId;
      const existingIds = new Set(pool.allDelegationIds || []);
      existingIds.add(realDelegationId);
      pool.allDelegationIds = Array.from(existingIds);
      this.persistMainnetPoolsSafe(epoch);
      this.appendLog(
        'rpc',
        `Created self-delegation slot for ${pool.label} (${realDelegationId})`,
        `Owned by PC wallet-rpc-daemon Account 0 (${ownerRes.address}). Proceeding to stake ${atomsToFixedDecimal(targetAtoms, 6)} ML.`,
        'success',
        'delegation_create',
        pool.id
      );
    } else if (!validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']).valid) {
      return false;
    }

    // Reconcile live on-chain delegation balance BEFORE issuing delegation_stake so a prior RPC timeout
    // or in-flight mempool transaction can NEVER double-stake the same self-delegation target.
    let liveDelgAtoms = mlToAtomsFloor(pool.selfDelegation.stakedMl);
    const liveDelgsRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_list_ids', {
      account: 0,
    });
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return false;
    if (liveDelgsRpc.ok && Array.isArray(liveDelgsRpc.result)) {
      for (const item of liveDelgsRpc.result) {
        if (!item || typeof item !== 'object') continue;
        const d = item as Record<string, unknown>;
        const did = String(d.delegation_id || d.delegationId || '').trim();
        if (did === pool.selfDelegation.delegationId) {
          const balObj = d.balance as { decimal?: string } | undefined;
          const rawBal = balObj?.decimal ?? (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
          liveDelgAtoms = mlToAtomsFloor(rawBal);
          break;
        }
      }
    }

    const priorPending = this.pendingSelfDelegationTxByPool.get(pool.poolAddress);
    if (priorPending && priorPending.delegationId === pool.selfDelegation.delegationId) {
      if (liveDelgAtoms >= priorPending.baselineBalanceAtoms + priorPending.targetAtoms) {
        pool.selfDelegation.stakedMl = atomsToMlNumberFloor(liveDelgAtoms, 6);
        pool.selfDelegation.enabled = true;
        pool.pendingSelfDelegationTargetMl = null;
        this.pendingSelfDelegationTxByPool.delete(pool.poolAddress);
        this.recalcPoolMetrics(pool);
        this.persistMainnetPoolsSafe(epoch);
        this.appendLog(
          'rpc',
          `Reconciled prior delegation_stake for ${pool.label} (${pool.selfDelegation.stakedMl.toLocaleString()} ML confirmed)`,
          'Detected prior stake on-chain via delegation_list_ids; prevented duplicate delegation_stake retry.',
          'success',
          'delegation_stake',
          pool.id
        );
        return true;
      }
      if (priorPending.txId) {
        const txStatus = await this.checkPendingTxStatus(priorPending.txId);
        if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return false;
        if (txStatus !== 'not_found') {
          this.appendLog(
            'rpc',
            `Skipped duplicate delegation_stake for ${pool.label} — prior tx ${priorPending.txId.slice(0, 12)}… status is ${txStatus}`,
            'Waiting for on-chain confirmation before re-attempting self-delegation stake.',
            'info',
            'delegation_stake',
            pool.id
          );
          return false;
        }
        this.pendingSelfDelegationTxByPool.delete(pool.poolAddress);
      } else if (priorPending.ambiguousTimeout) {
        const elapsedMs = Date.now() - priorPending.dispatchedAtMs;
        if (elapsedMs < AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS) {
          this.appendLog(
            'rpc',
            `Hold-off active on ${pool.label} delegation_stake after RPC timeout (${Math.ceil((AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS - elapsedMs) / 1000)}s remaining)`,
            'Refusing blind retry after ambiguous timeout to prevent double-staking while monitoring live delegation balance.',
            'warning',
            'delegation_stake',
            pool.id
          );
          return false;
        }
        this.pendingSelfDelegationTxByPool.delete(pool.poolAddress);
      }
    }

    const stakeDecimalStr = atomsToFixedDecimal(targetAtoms, 6);
    const stakeMlFloored = Number(stakeDecimalStr);
    if (stakeMlFloored <= 0) return false;

    const stakeRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_stake', {
      account: 0,
      amount: { decimal: stakeDecimalStr },
      delegation_id: pool.selfDelegation.delegationId,
      options: {},
    });
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return false;
    if (!stakeRpc.ok) {
      if (/timed out|timeout|abort|socket|econnreset/i.test(stakeRpc.error || '')) {
        this.walletSpendCanaryGuard.recordKnownOutboundSpend(
          stakeMlFloored + ESTIMATED_NETWORK_FEE_ML,
          `delegation_stake timeout-pending (${pool.label})`,
          null
        );
        this.pendingSelfDelegationTxByPool.set(pool.poolAddress, {
          delegationId: pool.selfDelegation.delegationId,
          txId: null,
          baselineBalanceAtoms: liveDelgAtoms,
          targetAtoms,
          dispatchedAtMs: Date.now(),
          ambiguousTimeout: true,
        });
      }
      this.appendLog(
        'rpc',
        `Deferred delegation_stake (${stakeMlFloored.toLocaleString()} ML) for ${pool.label} — reconciling before retry`,
        stakeRpc.error || 'Waiting for CreateDelegationId confirmation in next block.',
        'warning',
        'delegation_stake',
        pool.id
      );
      return false;
    }

    const stakeTxId =
      String((stakeRpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || null;
    const actualStakeFeeMl = await this.resolveActualMainnetTxFeeMl(stakeRpc.result, stakeTxId);
    this.walletSpendCanaryGuard.recordKnownOutboundSpend(
      stakeMlFloored + (actualStakeFeeMl > 0 ? actualStakeFeeMl : 0),
      `delegation_stake (${pool.label})`,
      stakeTxId
    );
    this.pendingSelfDelegationTxByPool.set(pool.poolAddress, {
      delegationId: pool.selfDelegation.delegationId,
      txId: stakeTxId,
      baselineBalanceAtoms: liveDelgAtoms,
      targetAtoms,
      dispatchedAtMs: Date.now(),
      ambiguousTimeout: false,
    });
    pool.selfDelegation.stakedMl = atomsToMlNumberFloor(liveDelgAtoms + targetAtoms, 6);
    pool.selfDelegation.enabled = true;
    pool.pendingSelfDelegationTargetMl = null;
    this.recalcPoolMetrics(pool);
    this.persistMainnetPoolsSafe(epoch);
    this.recordTaxEvent(
      'delegation_stake',
      pool.label,
      stakeMlFloored,
      actualStakeFeeMl,
      pool.selfDelegation.delegationId,
      `Deferred Live Mainnet self-delegation stake (${stakeDecimalStr} ML -> ${pool.selfDelegation.delegationId})`,
      stakeTxId || ''
    );
    this.appendLog(
      'rpc',
      `Auto-staked ${stakeMlFloored.toLocaleString()} ML self-delegation into ${pool.label}`,
      `Delegation ID ${pool.selfDelegation.delegationId} is now live on Mintlayer Mainnet${stakeTxId ? ` (tx ${stakeTxId})` : ''}.`,
      'success',
      'delegation_stake',
      pool.id
    );
    return true;
  }

  private async ensureMainnetStakingStarted(): Promise<boolean> {
    if (this.operatorPausedMainnetStaking) {
      return false;
    }
    const vpnBlock = this.vpnNetworkGuard.isStakingBlockedByVpnPolicy();
    if (vpnBlock.blocked) {
      this.appendLog(
        'watchdog',
        'Blocked automatic Mainnet staking_start (VPN Guard policy active)',
        vpnBlock.reason || 'VPN tunnel is required before starting staking.',
        'warning'
      );
      return false;
    }
    const startRpc = await this.callLocalMintlayerRpc('wallet', 'staking_start', { account: 0 });
    if (startRpc.ok) {
      this.state.liveDaemonWallet.stakingStatus = 'staking';
      return true;
    }
    // Check if staking was already active
    const statusRpc = await this.callLocalMintlayerRpc('wallet', 'staking_status', { account: 0 });
    const alreadyStaking =
      statusRpc.ok &&
      (typeof statusRpc.result === 'boolean'
        ? statusRpc.result
        : String(statusRpc.result || '').toLowerCase() === 'staking');
    if (alreadyStaking) {
      this.state.liveDaemonWallet.stakingStatus = 'staking';
      return true;
    }
    this.appendLog(
      'rpc',
      'Live Mainnet staking_start deferred after pool creation',
      startRpc.error || 'Wallet may be syncing the new pool transaction; click Resume Staking or wait for next sync.',
      'warning',
      'staking_start'
    );
    return false;
  }

  private async sweepMainnetStagingReserveUnlocked(): Promise<void> {
    if (this.state.mode !== 'mainnet') return;
    const epoch = this.modeEpoch;
    const rs = this.state.rewardStrategy;
    if (rs.mode !== 'sweep_to_wallet' || rs.pendingUnlockedSweepMl <= 0) return;

    const mainDest = this.state.vault.mainWalletDepositAddress.trim();
    if (!validateMintlayerAddress(mainDest, ['mtc']).valid) return;

    await this.probeLiveDaemonWallet();
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
    const lw = this.state.liveDaemonWallet;
    if (!lw.walletOpen || this.walletLockState !== 'unlocked' || lw.walletLocked) return;

    const activePoolCount = this.state.pools.filter(
      (p) => p.state !== 'SWEPT_COMPLETE' && p.state !== 'UNBONDING_LOCK'
    ).length;
    // Always preserve a dynamic gas reserve (>= 2 ML even when activePoolCount === 0) plus any
    // queued pendingSelfDelegationTargetMl across active pools — NEVER drain the hot wallet via all:true.
    const feeReserveMl = Math.max(2, activePoolCount * 0.5 + 2);
    const feeReserveAtoms = mlToAtomsFloor(feeReserveMl);
    let pendingSelfDelgAtoms = 0n;
    for (const p of this.state.pools) {
      if (p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0) {
        pendingSelfDelgAtoms += mlToAtomsFloor(p.pendingSelfDelegationTargetMl ?? 0);
      }
    }
    const spendableAtoms =
      this.confirmedSpendableAtoms > 0n
        ? this.confirmedSpendableAtoms
        : mlToAtomsFloor(lw.confirmedSpendableMl);
    const totalReservedAtoms = feeReserveAtoms + pendingSelfDelgAtoms;

    if (spendableAtoms <= totalReservedAtoms) {
      rs.pendingUnlockedSweepMl = 0;
      return;
    }

    const availableAfterReserveAtoms = spendableAtoms - totalReservedAtoms;
    const requestedSweepAtoms = mlToAtomsFloor(rs.pendingUnlockedSweepMl);
    const targetAtoms =
      requestedSweepAtoms > 0n && requestedSweepAtoms < availableAfterReserveAtoms
        ? requestedSweepAtoms
        : availableAfterReserveAtoms;
    const thresholdAtoms = mlToAtomsFloor(rs.sweepThresholdMl);

    if (targetAtoms < thresholdAtoms || targetAtoms <= 0n) {
      rs.pendingUnlockedSweepMl = 0;
      return;
    }

    const sweptDecimalStr = atomsToFixedDecimal(targetAtoms, 6);
    const sweptMl = Number(sweptDecimalStr);
    if (!Number.isFinite(sweptMl) || sweptMl <= 0) {
      rs.pendingUnlockedSweepMl = 0;
      return;
    }

    const methodUsed = 'address_send' as const;
    const rpcRes = await this.callLocalMintlayerRpc('wallet', 'address_send', {
      account: 0,
      address: mainDest,
      amount: { decimal: sweptDecimalStr },
      selected_utxos: [],
      options: {},
    });
    if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;

    if (!rpcRes.ok) {
      this.appendLog(
        'rpc',
        `Live Mainnet Staging Reserve sweep (${methodUsed}) failed`,
        rpcRes.error || 'Local daemon error.',
        'warning',
        methodUsed
      );
      return;
    }

    const realTxId = String(
      (rpcRes.result as Record<string, unknown> | undefined)?.tx_id || ''
    ).trim();
    const actualSweepFeeMl = await this.resolveActualMainnetTxFeeMl(rpcRes.result, realTxId);
    this.walletSpendCanaryGuard.recordKnownOutboundSpend(
      sweptMl + (actualSweepFeeMl > 0 ? actualSweepFeeMl : 0),
      'address_send (staging reserve sweep)',
      realTxId || null
    );
    rs.pendingUnlockedSweepMl = 0;
    rs.totalSweptToMainWalletMl = atomsToMlNumberFloor(
      mlToAtomsFloor(rs.totalSweptToMainWalletMl) + targetAtoms,
      6
    );
    this.recordTaxEvent(
      'reward_sweep',
      'PC Staging Wallet Reserve',
      sweptMl,
      actualSweepFeeMl,
      mainDest,
      `Live Mainnet Sweep Mode reserve payout (${methodUsed}; retained ${atomsToFixedDecimal(totalReservedAtoms, 6)} ML reserved for gas + pending self-delegations)`,
      realTxId
    );
    this.appendLog(
      'harvest',
      `Live Mainnet swept ${sweptMl.toLocaleString()} ML from PC Staging Wallet to Main Wallet (${this.formatShortAddress(mainDest)})`,
      `Executed ${methodUsed} -> ${mainDest} (retained ${atomsToFixedDecimal(totalReservedAtoms, 6)} ML reserve${realTxId ? `, tx ${realTxId}` : ''}).`,
      'success',
      methodUsed
    );
    await this.probeLiveDaemonWallet();
  }

  private async stepMainnetAutopilot(): Promise<void> {
    if (this.state.mode !== 'mainnet' || this.mainnetTickInFlight) return;
    const epoch = this.modeEpoch;
    this.mainnetTickInFlight = true;
    try {
      const nowMs = Date.now();
      this.lastMainnetAutopilotWallMs = nowMs;

      const syncRes = await this.syncLiveMainnetFromWalletRpc(true);
      if (!syncRes.ok || this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;

      await this.withMainnetTxLock(async () => {
        if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
        const tickNowMs = Date.now();

        // 1. Live Mainnet Oversaturation Hold Timer Countdown (computed from persisted wall-clock deadline;
        // requires fresh confirmed saturation data before auto-decommissioning)
        for (const pool of this.state.pools) {
          if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
          if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
          this.recalcPoolMetrics(pool);
          const hasFreshSaturation =
            pool.lastSaturationConfirmedAtMs != null &&
            tickNowMs - pool.lastSaturationConfirmedAtMs <= 300_000;
          const isOver = pool.saturationPct >= pool.oversaturationThresholdPct;

          if (isOver) {
            if (pool.state === 'STAKING_ACTIVE') {
              if (!hasFreshSaturation) continue;
              pool.state = 'OVERSATURATED_HOLD';
              pool.oversaturatedSinceWallMs = tickNowMs;
              pool.oversaturationDeadlineMs =
                pool.holdPolicy.type === 'days'
                  ? tickNowMs + pool.holdPolicy.days * 86_400_000
                  : null;
              pool.holdRemainingSeconds =
                pool.holdPolicy.type === 'days' ? pool.holdPolicy.days * 86_400 : null;
              this.appendLog(
                'oversaturation',
                `${pool.label} crossed ${pool.oversaturationThresholdPct}% oversaturation (${pool.saturationPct.toFixed(1)}%) on Live Mainnet`,
                pool.holdPolicy.type === 'indefinite'
                  ? `Hold policy is Indefinite — pool stays online while tracking ${pool.yieldDilutionPct.toFixed(1)}% yield dilution.`
                  : `Started real-time ${pool.holdPolicy.days}-day oversaturation hold countdown before triggering Cold Decommission request.`,
                'warning',
                undefined,
                pool.id
              );
            } else if (pool.state === 'OVERSATURATED_HOLD' && pool.holdPolicy.type === 'days') {
              const deadlineMs =
                pool.oversaturationDeadlineMs ??
                (pool.oversaturatedSinceWallMs ?? tickNowMs) + pool.holdPolicy.days * 86_400_000;
              pool.oversaturationDeadlineMs = deadlineMs;
              pool.holdRemainingSeconds = Math.max(0, Math.round((deadlineMs - tickNowMs) / 1000));
              if (pool.holdRemainingSeconds <= 0 && this.state.autopilotEnabled) {
                if (!hasFreshSaturation) {
                  this.appendLog(
                    'oversaturation',
                    `Deferred auto-decommission on ${pool.label} — saturation data stale`,
                    'Waiting for fresh confirmed on-chain/indexer saturation balance before auto-decommissioning.',
                    'warning',
                    undefined,
                    pool.id
                  );
                } else {
                  await this.initiateDecommissionUnlocked(
                    pool,
                    `Live Mainnet oversaturation hold timer (${pool.holdPolicy.days}d) expired at ${pool.saturationPct.toFixed(1)}% saturation.`
                  );
                  if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
                }
              }
            }
          } else if (pool.state === 'OVERSATURATED_HOLD') {
            pool.state = 'STAKING_ACTIVE';
            pool.oversaturatedSinceWallMs = null;
            pool.oversaturationDeadlineMs = null;
            pool.holdRemainingSeconds = null;
            this.appendLog(
              'oversaturation',
              `${pool.label} dropped below ${pool.oversaturationThresholdPct}% — hold timer auto-reset`,
              `Current saturation is ${pool.saturationPct.toFixed(1)}%. Resumed normal active staking.`,
              'success',
              undefined,
              pool.id
            );
          }
        }

        if (!this.state.autopilotEnabled) {
          this.persistMainnetPoolsSafe(epoch);
          this.recomputeDerivedState();
          return;
        }

        const lw = this.state.liveDaemonWallet;
        if (!lw.walletOpen || this.walletLockState !== 'unlocked' || lw.walletLocked) {
          this.persistMainnetPoolsSafe(epoch);
          this.recomputeDerivedState();
          return;
        }

        const rs = this.state.rewardStrategy;
        const activeHarvestTriggerMl =
          rs.mode === 'hold_and_accumulate' ? rs.harvestThresholdMl : rs.sweepThresholdMl;

        // 2. Autonomous Self-Delegation Reward Harvest on Live Mainnet (floor-truncated BigInt atoms; staggered)
        const harvestNowMs = Date.now();
        let harvestsDispatchedThisTick = 0;
        for (const pool of this.state.pools) {
          if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
          if (harvestsDispatchedThisTick >= AUTOPILOT_MAX_HARVESTS_PER_TICK) break;
          if (pool.state !== 'STAKING_ACTIVE' && pool.state !== 'OVERSATURATED_HOLD') continue;
          if (!pool.selfDelegation.enabled || !pool.selfDelegation.delegationId) continue;
          if (!validateMintlayerAddress(pool.selfDelegation.delegationId, ['mdelg']).valid) continue;
          if (pool.selfDelegation.pendingHarvestTxId) continue;
          if (pool.selfDelegation.pendingRewardsMl < activeHarvestTriggerMl) continue;
          // Guard against double-harvesting while a recent delegation_withdraw is still confirming in mempool (~120s/block)
          const lastHarvestMs = pool.selfDelegation.lastHarvestAt
            ? Date.parse(pool.selfDelegation.lastHarvestAt)
            : 0;
          if (Number.isFinite(lastHarvestMs) && lastHarvestMs > 0 && harvestNowMs - lastHarvestMs < 300_000) {
            continue;
          }

          const harvestAtoms = mlToAtomsFloor(pool.selfDelegation.pendingRewardsMl);
          const harvestDecimalStr = atomsToFixedDecimal(harvestAtoms, 6);
          const harvestAmt = Number(harvestDecimalStr);
          if (harvestAtoms <= 0n || !Number.isFinite(harvestAmt) || harvestAmt <= 0) continue;
          const destAddress =
            rs.mode === 'hold_and_accumulate'
              ? lw.primaryDepositAddress || this.state.vault.mainWalletDepositAddress.trim()
              : this.state.vault.mainWalletDepositAddress.trim();
          if (!destAddress || !validateMintlayerAddress(destAddress, ['mtc']).valid) continue;

          if (harvestsDispatchedThisTick > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, AUTOPILOT_HARVEST_PACING_MS));
            if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
          }

          const preBalMl = atomsToMlNumberFloor(
            mlToAtomsFloor(pool.selfDelegation.stakedMl) + harvestAtoms,
            6
          );
          const withdrawRpc = await this.callLocalMintlayerRpc('wallet', 'delegation_withdraw', {
            account: 0,
            address: destAddress,
            amount: { decimal: harvestDecimalStr },
            delegation_id: pool.selfDelegation.delegationId,
            options: {},
          });
          if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;
          if (withdrawRpc.ok) {
            harvestsDispatchedThisTick += 1;
            const realTxId = String(
              (withdrawRpc.result as Record<string, unknown> | undefined)?.tx_id || ''
            ).trim();
            const pendingHarvestLockId = realTxId || `pending-harvest-${Date.now()}`;
            const actualHarvestFeeMl = await this.resolveActualMainnetTxFeeMl(
              withdrawRpc.result,
              realTxId
            );
            if (actualHarvestFeeMl > 0) {
              this.walletSpendCanaryGuard.recordKnownOutboundSpend(
                actualHarvestFeeMl,
                `delegation_withdraw autopilot fee (${pool.label})`,
                realTxId || null
              );
            }
            pool.selfDelegation.totalHarvestedMl = atomsToMlNumberFloor(
              mlToAtomsFloor(pool.selfDelegation.totalHarvestedMl) + harvestAtoms,
              6
            );
            pool.selfDelegation.pendingRewardsMl = 0;
            pool.selfDelegation.lastHarvestAt = new Date().toISOString();
            pool.selfDelegation.pendingHarvestTxId = pendingHarvestLockId;
            pool.selfDelegation.preHarvestBalanceMl = preBalMl;
            pool.selfDelegation.pendingHarvestAmountMl = harvestAmt;
            this.mainnetIndexerCache.delete(pool.poolAddress);
            this.recalcPoolMetrics(pool);
            if (rs.mode === 'sweep_to_wallet') {
              rs.totalSweptToMainWalletMl = atomsToMlNumberFloor(
                mlToAtomsFloor(rs.totalSweptToMainWalletMl) + harvestAtoms,
                6
              );
            }
            this.persistMainnetPoolsSafe(epoch);
            this.recordTaxEvent(
              'reward_harvest',
              pool.label,
              harvestAmt,
              actualHarvestFeeMl,
              destAddress,
              rs.mode === 'hold_and_accumulate'
                ? 'Live Mainnet Autopilot harvest to PC Staging Wallet'
                : 'Live Mainnet Autopilot reward sweep to Mintlayer AIO Main Wallet',
              realTxId
            );
            this.appendLog(
              'harvest',
              `Live Mainnet Autopilot harvested ${harvestAmt.toFixed(2)} ML from ${pool.label}`,
              `Dispatched delegation_withdraw (${pool.selfDelegation.delegationId}) -> ${destAddress}.`,
              'success',
              'delegation_withdraw',
              pool.id
            );
          } else {
            const errText = withdrawRpc.error || 'Local wallet-rpc-daemon rejected delegation_withdraw.';
            this.appendLog(
              'rpc',
              `Live Mainnet Autopilot harvest failed for ${pool.label}`,
              errText,
              'warning',
              'delegation_withdraw',
              pool.id
            );
            if (/locked|decrypt|passphrase/i.test(errText)) {
              this.setWalletLockState('locked');
              lw.encryptionEnabled = true;
              break;
            }
          }
        }

        if (harvestsDispatchedThisTick > 0) {
          this.lastHarvestBatchDispatched = harvestsDispatchedThisTick;
          this.lastHarvestBatchRunAt = new Date().toISOString();
        }

        // 3. Sweep Queued Unlocked Staging Reserve when explicitly queued in Sweep Mode
        await this.sweepMainnetStagingReserveUnlocked();
        if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) return;

        // 4. Mainnet Safety Policy (P0-2): NEVER fire staking_create_pool autonomously in background Autopilot.
        //    Only notify the operator when the reserve crosses customLaunchThresholdMl so they can confirm launch explicitly.
        const hasInFlightPoolCreation = this.state.pools.some((p) => p.state === 'CREATING_POOL');
        if (
          !hasInFlightPoolCreation &&
          rs.mode === 'hold_and_accumulate' &&
          lw.confirmedSpendableMl >= rs.customLaunchThresholdMl &&
          !this.manualHoldNotifiedAtReserve
        ) {
          const activeCount = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE').length;
          if (activeCount < rs.maxPoolCap) {
            this.manualHoldNotifiedAtReserve = true;
            this.appendLog(
              'lifecycle',
              `Next-Pool Reserve Ready (${lw.confirmedSpendableMl.toLocaleString()} ML) — awaiting explicit operator launch`,
              'Autonomous background staking_create_pool is disabled on Live Mainnet. Click "Launch Ready Pool" or confirm deployment when ready.',
              'info'
            );
          }
        }
        this.persistMainnetPoolsSafe(epoch);
        this.recomputeDerivedState();
      });
    } finally {
      this.mainnetTickInFlight = false;
    }
  }

  // --- 24/7 Production Safeguards & Tax Export Public API ---

  /**
   * Staggered rolling-batch indexer fetcher for external delegation & balance metrics.
   * Prevents 100-250 pool fleets from issuing 200-500 HTTPS requests every 30s tick:
   * - Caches each pool's indexer response for 120s (one Mintlayer block interval).
   * - Refreshes at most `maxPerTick` stale pools per sync using round-robin cursoring,
   *   bounded concurrency (3), and 150ms inter-batch pacing.
   * - Non-refreshed pools reuse cached indexer metrics or fall back cleanly to local wallet-rpc-daemon balances.
   */
  private async fetchStaggeredIndexerMetricsForPools(
    entries: Array<{ poolId: string; delegationId?: string | null }>,
    maxPerTick = INDEXER_MAX_POOLS_PER_TICK
  ): Promise<
    Map<
      string,
      {
        totalStakeMl: number | null;
        pledgeMl: number | null;
        delegationBalanceMl: number | null;
        costPerBlockMl: number | null;
        marginRatioPct: number | null;
        decommissionDestination: string | null;
        decommissioned: boolean | null;
      }
    >
  > {
    const resultMap = new Map<
      string,
      {
        totalStakeMl: number | null;
        pledgeMl: number | null;
        delegationBalanceMl: number | null;
        costPerBlockMl: number | null;
        marginRatioPct: number | null;
        decommissionDestination: string | null;
        decommissioned: boolean | null;
      }
    >();
    if (entries.length === 0) return resultMap;

    const nowMs = Date.now();
    const staleToFetch: Array<{ poolId: string; delegationId?: string | null }> = [];
    const total = entries.length;
    const startIdx = this.mainnetIndexerCursor % total;
    let inspected = 0;

    for (let offset = 0; offset < total; offset++) {
      const entry = entries[(startIdx + offset) % total];
      const cached = this.mainnetIndexerCache.get(entry.poolId);
      if (cached) {
        resultMap.set(entry.poolId, {
          totalStakeMl: cached.totalStakeMl,
          pledgeMl: cached.pledgeMl,
          delegationBalanceMl: cached.delegationBalanceMl,
          costPerBlockMl: cached.costPerBlockMl,
          marginRatioPct: cached.marginRatioPct,
          decommissionDestination: cached.decommissionDestination,
          decommissioned: cached.decommissioned,
        });
      } else {
        resultMap.set(entry.poolId, {
          totalStakeMl: null,
          pledgeMl: null,
          delegationBalanceMl: null,
          costPerBlockMl: null,
          marginRatioPct: null,
          decommissionDestination: null,
          decommissioned: null,
        });
      }
      const isStale = !cached || nowMs - cached.fetchedAtMs >= INDEXER_CACHE_TTL_MS;
      if (isStale && staleToFetch.length < maxPerTick) {
        staleToFetch.push(entry);
        inspected = offset + 1;
      }
    }

    if (staleToFetch.length > 0) {
      const batchStartedMs = Date.now();
      this.mainnetIndexerCursor = (startIdx + Math.max(1, inspected)) % total;
      for (let i = 0; i < staleToFetch.length; i += INDEXER_BATCH_CONCURRENCY) {
        if (i > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, INDEXER_BATCH_PACING_MS));
        }
        const chunk = staleToFetch.slice(i, i + INDEXER_BATCH_CONCURRENCY);
        const batchResults = await Promise.all(
          chunk.map(async (item) => {
            const metrics = await probeMainnetPoolAndDelegationIndexer(
              item.poolId,
              item.delegationId
            );
            return { poolId: item.poolId, metrics };
          })
        );
        const fetchedAtMs = Date.now();
        let hitRateLimit = false;
        for (const { poolId, metrics } of batchResults) {
          this.indexer429Count += metrics.http429Count;
          this.indexerErrorCount += metrics.errorCount;
          if (metrics.http429Count > 0) {
            hitRateLimit = true;
          }
          const prior = this.mainnetIndexerCache.get(poolId);
          // Preserve prior non-null cache metrics on transient error/429 instead of clobbering with null
          if (metrics.errorCount > 0 && prior) {
            resultMap.set(poolId, {
              totalStakeMl: prior.totalStakeMl,
              pledgeMl: prior.pledgeMl,
              delegationBalanceMl: prior.delegationBalanceMl,
              costPerBlockMl: prior.costPerBlockMl,
              marginRatioPct: prior.marginRatioPct,
              decommissionDestination: prior.decommissionDestination,
              decommissioned: prior.decommissioned,
            });
          } else if (metrics.errorCount === 0) {
            this.mainnetIndexerCache.set(poolId, {
              fetchedAtMs,
              totalStakeMl: metrics.totalStakeMl,
              pledgeMl: metrics.pledgeMl,
              delegationBalanceMl: metrics.delegationBalanceMl,
              costPerBlockMl: metrics.costPerBlockMl,
              marginRatioPct: metrics.marginRatioPct,
              decommissionDestination: metrics.decommissionDestination,
              decommissioned: metrics.decommissioned,
            });
            resultMap.set(poolId, {
              totalStakeMl: metrics.totalStakeMl,
              pledgeMl: metrics.pledgeMl,
              delegationBalanceMl: metrics.delegationBalanceMl,
              costPerBlockMl: metrics.costPerBlockMl,
              marginRatioPct: metrics.marginRatioPct,
              decommissionDestination: metrics.decommissionDestination,
              decommissioned: metrics.decommissioned,
            });
          }
        }
        if (hitRateLimit) {
          break;
        }
      }
      this.indexerLastBatchDurationMs = Math.max(0, Date.now() - batchStartedMs);
      this.indexerLastBatchAt = new Date().toISOString();
    }

    // Prune decommissioned pools no longer on-chain from cache
    const activeIds = new Set(entries.map((e) => e.poolId));
    for (const cachedKey of this.mainnetIndexerCache.keys()) {
      if (!activeIds.has(cachedKey)) {
        this.mainnetIndexerCache.delete(cachedKey);
      }
    }

    return resultMap;
  }

  public async syncLiveMainnetFromWalletRpc(quiet = false): Promise<{
    ok: boolean;
    stakingEnabled?: boolean;
    syncedPools?: number;
    syncedDelegations?: number;
    message?: string;
    error?: string;
    state?: OrchestratorState;
  }> {
    if (this.state.mode !== 'mainnet') {
      return {
        ok: false,
        error: 'Switch to Live Mainnet mode before syncing from local wallet-rpc-daemon.',
      };
    }
    const epoch = this.modeEpoch;
    const isEpochStale = () => this.state.mode !== 'mainnet' || this.modeEpoch !== epoch;

    // Ensure wallet-rpc-daemon scans any newly mined blocks before querying balances and pools
    await this.callLocalMintlayerRpc('wallet', 'wallet_sync', []);
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }
    const walletProbe = await this.probeLiveDaemonWallet();
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // O(1) constant local RPC calls regardless of pool count (reuses staking_status from probeLiveDaemonWallet)
    const [poolsRpc, delgsRpc, chainInfoRpc, createdBlocksRpc, peerCountRpc] = await Promise.all([
      this.callLocalMintlayerRpc('wallet', 'staking_list_pools', { account: 0 }),
      this.callLocalMintlayerRpc('wallet', 'delegation_list_ids', { account: 0 }),
      this.callLocalMintlayerRpc('node', 'chainstate_info', []),
      this.callLocalMintlayerRpc('wallet', 'staking_list_created_block_ids', { account: 0 }),
      this.callLocalMintlayerRpc('node', 'p2p_get_peer_count', []),
    ]);
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Process local node-daemon telemetry (chainstate_info & p2p_get_peer_count) BEFORE
    // early-returning on wallet-RPC failures so node height, IBD, and peer status stay truthful (H7).
    if (chainInfoRpc.ok && chainInfoRpc.result && typeof chainInfoRpc.result === 'object') {
      this.nodeDaemonReachable = true;
      const ci = chainInfoRpc.result as Record<string, unknown>;
      const liveHeight = Number(ci.best_block_height ?? ci.bestBlockHeight ?? 0);
      const rawIbd = ci.is_initial_block_download ?? ci.isInitialBlockDownload;
      if (typeof rawIbd === 'boolean') {
        this.isInitialBlockDownload = rawIbd;
        this.state.sharedNodeDaemon.syncProgressPct = rawIbd ? 50 : 100;
      } else {
        this.isInitialBlockDownload = false;
        this.state.sharedNodeDaemon.syncProgressPct = 100;
      }
      const rawTs = ci.best_block_timestamp ?? ci.bestBlockTimestamp;
      const tsSec =
        typeof rawTs === 'number'
          ? rawTs
          : rawTs &&
              typeof rawTs === 'object' &&
              typeof (rawTs as { timestamp?: unknown }).timestamp === 'number'
            ? (rawTs as { timestamp: number }).timestamp
            : null;
      if (Number.isFinite(liveHeight) && liveHeight > 0) {
        const roundedHeight = Math.round(liveHeight);
        this.state.sharedNodeDaemon.chainHeight = roundedHeight;
        this.state.benchmark.liveChainHeight = Math.max(
          roundedHeight,
          this.state.benchmark.liveChainHeight ?? 0
        );
        this.hasConfirmedMainnetTipHeight = true;
        this.recordBlockTipObservation(roundedHeight, tsSec);
      }
    } else {
      this.nodeDaemonReachable = false;
      this.isInitialBlockDownload = null;
      this.state.sharedNodeDaemon.syncProgressPct = 0;
    }

    const peerFirewallState = this.safeguards.getState().peerFirewall;
    if (
      peerCountRpc.ok &&
      typeof peerCountRpc.result === 'number' &&
      Number.isFinite(peerCountRpc.result)
    ) {
      this.state.watchdogStatus.peerCount = Math.max(0, Math.round(peerCountRpc.result));
      this.peerCountStaleFromRpc = false;
      this.peerCountRpcError = null;
      peerFirewallState.peerCountStale = false;
      peerFirewallState.peerCountError = null;
    } else if (this.nodeDaemonReachable) {
      // Mark peer count explicitly stale/unknown instead of silently holding an old green count
      this.peerCountStaleFromRpc = true;
      this.peerCountRpcError =
        peerCountRpc.error ||
        'p2p_get_peer_count RPC failed while node-daemon is reachable — peer count is stale.';
      peerFirewallState.peerCountStale = true;
      peerFirewallState.peerCountError = this.peerCountRpcError;
    } else {
      this.state.watchdogStatus.peerCount = 0;
      this.peerCountStaleFromRpc = true;
      this.peerCountRpcError =
        peerCountRpc.error || 'Local node-daemon is unreachable on 127.0.0.1.';
      peerFirewallState.peerCountStale = true;
      peerFirewallState.peerCountError = this.peerCountRpcError;
    }

    if (!walletProbe.ok && !poolsRpc.ok && !delgsRpc.ok) {
      this.recomputeDerivedState();
      return {
        ok: false,
        error:
          walletProbe.error ||
          poolsRpc.error ||
          'Local wallet-rpc-daemon is unreachable on 127.0.0.1.',
      };
    }

    const stakingEnabled = this.state.liveDaemonWallet.stakingStatus === 'staking';

    const rawPools = Array.isArray(poolsRpc.result) ? poolsRpc.result : [];
    const rawDelgs = Array.isArray(delgsRpc.result) ? delgsRpc.result : [];
    const createdBlocksList = Array.isArray(createdBlocksRpc.result) ? createdBlocksRpc.result : [];
    if (createdBlocksRpc.ok) {
      this.mainnetAccountTotalBlocksProduced = createdBlocksList.length;
      if (
        this.lastObservedCreatedBlockCount !== null &&
        createdBlocksList.length > this.lastObservedCreatedBlockCount
      ) {
        this.recordBlockProductionEvent(
          createdBlocksList.length - this.lastObservedCreatedBlockCount,
          'mainnet'
        );
      }
      this.lastObservedCreatedBlockCount = createdBlocksList.length;
    }

    // Track ALL Account 0 delegations per pool with exact BigInt atoms so rewards never round up into principal
    const delgsByPool = new Map<
      string,
      Array<{ delegationId: string; balanceMl: number; balanceAtoms: bigint }>
    >();
    for (const item of rawDelgs) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      const poolId = String(d.pool_id || d.poolId || '').trim();
      const delegationId = String(d.delegation_id || d.delegationId || '').trim();
      if (
        !poolId ||
        !delegationId ||
        !validateMintlayerAddress(poolId, ['mpool']).valid ||
        !validateMintlayerAddress(delegationId, ['mdelg']).valid
      ) {
        continue;
      }
      const balObj = d.balance as { decimal?: string } | undefined;
      const rawBal = balObj?.decimal ?? (typeof d.balance === 'string' || typeof d.balance === 'number' ? d.balance : 0);
      const balanceAtoms = mlToAtomsFloor(rawBal);
      const balanceMl = atomsToMlNumberFloor(balanceAtoms, 6);
      const list = delgsByPool.get(poolId) ?? [];
      list.push({ delegationId, balanceMl, balanceAtoms });
      delgsByPool.set(poolId, list);
    }

    const pickPrimaryDelegation = (
      poolId: string,
      preferredDelegationId?: string | null
    ): {
      primary?: { delegationId: string; balanceMl: number; balanceAtoms: bigint };
      allIds: string[];
      combinedBalanceMl: number;
      combinedBalanceAtoms: bigint;
    } => {
      const list = delgsByPool.get(poolId) ?? [];
      if (list.length === 0) return { allIds: [], combinedBalanceMl: 0, combinedBalanceAtoms: 0n };
      const allIds = list.map((x) => x.delegationId);
      const combinedAtoms = list.reduce((sum, x) => sum + x.balanceAtoms, 0n);
      const combinedBalanceMl = atomsToMlNumberFloor(combinedAtoms, 6);
      if (preferredDelegationId) {
        const matched = list.find((x) => x.delegationId === preferredDelegationId);
        if (matched) {
          return { primary: matched, allIds, combinedBalanceMl, combinedBalanceAtoms: combinedAtoms };
        }
      }
      const sorted = [...list].sort((a, b) =>
        b.balanceAtoms > a.balanceAtoms ? 1 : b.balanceAtoms < a.balanceAtoms ? -1 : 0
      );
      return { primary: sorted[0], allIds, combinedBalanceMl, combinedBalanceAtoms: combinedAtoms };
    };

    // Staggered rolling-batch indexer lookup (max 12 stale pools per background tick, 24 on manual sync)
    const parsedPoolEntries: Array<{
      poolId: string;
      pledgeMl: number;
      pledgeAtoms: bigint;
      rpcTotalBalanceMl: number | null;
      rpcTotalBalanceAtoms: bigint | null;
      rpcCostPerBlockMl: number | null;
      rpcMarginRatioPct: number | null;
      rpcDecommissionDest: string | null;
      rpcDecommissioned: boolean | null;
      creationTxId: string | null;
      delg?: { delegationId: string; balanceMl: number; balanceAtoms: bigint };
      allDelegationIds: string[];
      combinedOwnedDelgBalMl: number;
      combinedOwnedDelgAtoms: bigint;
    }> = [];
    for (const item of rawPools) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Record<string, unknown>;
      const poolId = String(p.pool_id || p.poolId || '').trim();
      if (!poolId || !validateMintlayerAddress(poolId, ['mpool']).valid) continue;
      const parsedPledgeAtoms = parseDecimalToAtoms(p.staker_balance ?? p.pledge);
      const parsedTotalBalAtoms = parseDecimalToAtoms(p.balance);
      const pledgeAtoms =
        parsedPledgeAtoms !== null
          ? parsedPledgeAtoms
          : parsedTotalBalAtoms !== null
            ? parsedTotalBalAtoms
            : mlToAtomsFloor(MIN_PLEDGE_ML);
      const pledgeMl = atomsToMlNumberFloor(pledgeAtoms, 6);
      const rpcTotalBalanceAtoms =
        parsedTotalBalAtoms !== null && parsedTotalBalAtoms > 0n ? parsedTotalBalAtoms : null;
      const rpcTotalBalanceMl =
        rpcTotalBalanceAtoms !== null ? atomsToMlNumberFloor(rpcTotalBalanceAtoms, 6) : null;
      const rpcCostPerBlockMl = parseOptionalDecimal(p.cost_per_block ?? p.costPerBlock);
      const rpcMarginRatioPct = parseMarginRatioPct(
        p.margin_ratio_per_thousand ?? p.marginRatioPerThousand ?? p.margin_ratio
      );
      const rawDecomm = String(
        p.decommission_destination ??
          p.decommission_key ??
          p.decommission_address ??
          p.decommissionDestination ??
          ''
      ).trim();
      const rpcDecommissionDest =
        rawDecomm && validateMintlayerAddress(rawDecomm, ['mtc']).valid ? rawDecomm : null;
      const rpcDecommissioned =
        typeof p.decommissioned === 'boolean' ? p.decommissioned : null;
      const creationTxId = String(p.creation_tx_id || p.tx_id || '').trim() || null;

      const existingPool = this.state.pools.find((x) => x.poolAddress === poolId);
      const picked = pickPrimaryDelegation(poolId, existingPool?.selfDelegation.delegationId);
      parsedPoolEntries.push({
        poolId,
        pledgeMl,
        pledgeAtoms,
        rpcTotalBalanceMl,
        rpcTotalBalanceAtoms,
        rpcCostPerBlockMl,
        rpcMarginRatioPct,
        rpcDecommissionDest,
        rpcDecommissioned,
        creationTxId,
        delg: picked.primary,
        allDelegationIds: picked.allIds,
        combinedOwnedDelgBalMl: picked.combinedBalanceMl,
        combinedOwnedDelgAtoms: picked.combinedBalanceAtoms,
      });
    }

    const indexerMetricsByPool = await this.fetchStaggeredIndexerMetricsForPools(
      parsedPoolEntries.map((e) => ({
        poolId: e.poolId,
        delegationId: e.delg?.delegationId,
      })),
      quiet ? INDEXER_MAX_POOLS_PER_TICK : INDEXER_MAX_POOLS_PER_TICK * 2
    );
    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    let syncedPools = 0;
    const onChainPoolIds = new Set<string>();
    const syncNowMs = Date.now();
    for (const entry of parsedPoolEntries) {
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      const {
        poolId,
        pledgeMl,
        pledgeAtoms,
        rpcTotalBalanceMl,
        rpcTotalBalanceAtoms,
        rpcCostPerBlockMl,
        rpcMarginRatioPct,
        rpcDecommissionDest,
        rpcDecommissioned,
        creationTxId,
        delg,
        allDelegationIds,
        combinedOwnedDelgAtoms,
      } = entry;
      onChainPoolIds.add(poolId);

      const idxMetrics = indexerMetricsByPool.get(poolId) ?? {
        totalStakeMl: null,
        pledgeMl: null,
        delegationBalanceMl: null,
        costPerBlockMl: null,
        marginRatioPct: null,
        decommissionDestination: null,
        decommissioned: null,
      };
      const effectivePledgeAtoms =
        idxMetrics.pledgeMl !== null ? mlToAtomsFloor(idxMetrics.pledgeMl) : pledgeAtoms;
      const effectivePledgeMl = atomsToMlNumberFloor(effectivePledgeAtoms, 6);
      const effectiveCostPerBlockMl = rpcCostPerBlockMl ?? idxMetrics.costPerBlockMl;
      const effectiveMarginRatioPct = rpcMarginRatioPct ?? idxMetrics.marginRatioPct;
      const effectiveDecommissionDest =
        rpcDecommissionDest ?? idxMetrics.decommissionDestination;
      const effectiveDecommissioned =
        rpcDecommissioned ?? idxMetrics.decommissioned;
      // ALWAYS prefer live local wallet-rpc-daemon delegation_list_ids balance over stale external indexer cache!
      const effectiveDelgAtoms = delg
        ? delg.balanceAtoms
        : mlToAtomsFloor(idxMetrics.delegationBalanceMl ?? 0);
      const effectiveDelgBalMl = atomsToMlNumberFloor(effectiveDelgAtoms, 6);
      // Fall back to local staking_list_pools `p.balance` when external indexer is offline/429
      const confirmedTotalStakeAtoms =
        idxMetrics.totalStakeMl !== null
          ? mlToAtomsFloor(idxMetrics.totalStakeMl)
          : rpcTotalBalanceAtoms;
      const confirmedTotalStakeMl =
        confirmedTotalStakeAtoms !== null
          ? atomsToMlNumberFloor(confirmedTotalStakeAtoms, 6)
          : rpcTotalBalanceMl;

      let existing = this.state.pools.find((x) => x.poolAddress === poolId);
      let promotedFromCreating = false;
      if (!existing) {
        // Deterministic CREATING_POOL binding:
        // 1) Strictly match pendingCreationTxId === creationTxId first.
        // 2) If multiple CREATING_POOL entries exist and tx_id is unavailable, match uniquely by immutable
        //    on-chain parameters (pledge, cost_per_block, margin_ratio, decommission_destination) rather than
        //    blindly binding the first CREATING_POOL.
        let pendingMatch: StakingPool | undefined;
        if (creationTxId) {
          pendingMatch = this.state.pools.find(
            (x) =>
              (x.state === 'CREATING_POOL' || x.poolAddress.startsWith('pending-tx:')) &&
              x.pendingCreationTxId === creationTxId
          );
        }
        if (!pendingMatch) {
          const creatingCandidates = this.state.pools.filter(
            (x) => x.state === 'CREATING_POOL' || x.poolAddress.startsWith('pending-tx:')
          );
          if (creatingCandidates.length === 1) {
            const sole = creatingCandidates[0];
            const destCompatible =
              !effectiveDecommissionDest ||
              !sole.coldDecommissionAddress ||
              sole.coldDecommissionAddress.trim().toLowerCase() ===
                effectiveDecommissionDest.toLowerCase();
            if (destCompatible) {
              pendingMatch = sole;
            }
          } else if (creatingCandidates.length > 1) {
            const matchedByParams = creatingCandidates.filter((cand) => {
              const pledgeMatches = Math.abs(cand.pledgeMl - effectivePledgeMl) <= 0.01;
              const costMatches =
                effectiveCostPerBlockMl === null ||
                Math.abs(cand.costPerBlockMl - effectiveCostPerBlockMl) <= 0.0001;
              const marginMatches =
                effectiveMarginRatioPct === null ||
                Math.abs(cand.marginRatioPct - effectiveMarginRatioPct) <= 0.05;
              const destMatches =
                !effectiveDecommissionDest ||
                cand.coldDecommissionAddress.trim().toLowerCase() ===
                  effectiveDecommissionDest.toLowerCase();
              return pledgeMatches && costMatches && marginMatches && destMatches;
            });
            if (matchedByParams.length === 1) {
              pendingMatch = matchedByParams[0];
            }
          }
        }
        if (pendingMatch) {
          pendingMatch.poolAddress = poolId;
          pendingMatch.pendingCreationTxId = null;
          existing = pendingMatch;
          promotedFromCreating = true;
        }
      }
      if (existing) {
        existing.pledgeMl = effectivePledgeMl;
        // Sync immutable on-chain parameters onto existing pool so decommission_destination, cost, and margin are authoritative
        if (effectiveCostPerBlockMl !== null) {
          existing.costPerBlockMl = effectiveCostPerBlockMl;
        }
        if (effectiveMarginRatioPct !== null) {
          existing.marginRatioPct = effectiveMarginRatioPct;
        }
        if (effectiveDecommissionDest) {
          existing.coldDecommissionAddress = effectiveDecommissionDest;
        }
        if (allDelegationIds.length > 0) {
          existing.allDelegationIds = allDelegationIds;
        }
        if (delg) {
          existing.selfDelegation.delegationId = delg.delegationId;
          const pendingStakeRec = this.pendingSelfDelegationTxByPool.get(poolId);
          if (
            pendingStakeRec &&
            pendingStakeRec.delegationId === delg.delegationId &&
            effectiveDelgAtoms >= pendingStakeRec.baselineBalanceAtoms + pendingStakeRec.targetAtoms
          ) {
            existing.selfDelegation.stakedMl = atomsToMlNumberFloor(effectiveDelgAtoms, 6);
            existing.pendingSelfDelegationTargetMl = null;
            this.pendingSelfDelegationTxByPool.delete(poolId);
          }

          const baseStakeAtoms =
            existing.selfDelegation.stakedMl > 0
              ? mlToAtomsFloor(existing.selfDelegation.stakedMl)
              : effectiveDelgAtoms;
          existing.selfDelegation.stakedMl = atomsToMlNumberFloor(baseStakeAtoms, 6);
          const rawPendingAtoms =
            effectiveDelgAtoms > baseStakeAtoms ? effectiveDelgAtoms - baseStakeAtoms : 0n;
          const rawPending = atomsToMlNumberFloor(rawPendingAtoms, 6);
          const lastHarvestMs = existing.selfDelegation.lastHarvestAt
            ? Date.parse(existing.selfDelegation.lastHarvestAt)
            : 0;
          const harvestElapsedMs =
            Number.isFinite(lastHarvestMs) && lastHarvestMs > 0 ? syncNowMs - lastHarvestMs : Infinity;

          if (existing.selfDelegation.pendingHarvestTxId) {
            const preBalAtoms =
              existing.selfDelegation.preHarvestBalanceMl !== null &&
              existing.selfDelegation.preHarvestBalanceMl !== undefined
                ? mlToAtomsFloor(existing.selfDelegation.preHarvestBalanceMl)
                : null;
            const pendingAmtAtoms = mlToAtomsFloor(
              existing.selfDelegation.pendingHarvestAmountMl ?? 0
            );
            const minDropAtoms =
              pendingAmtAtoms / 2n > 10_000_000n ? pendingAmtAtoms / 2n : 10_000_000n;
            const balanceConfirmedDropped =
              (preBalAtoms !== null &&
                preBalAtoms > minDropAtoms &&
                effectiveDelgAtoms <= preBalAtoms - minDropAtoms) ||
              rawPendingAtoms < minDropAtoms;

            if (balanceConfirmedDropped) {
              existing.selfDelegation.pendingHarvestTxId = null;
              existing.selfDelegation.preHarvestBalanceMl = null;
              existing.selfDelegation.pendingHarvestAmountMl = null;
              existing.selfDelegation.pendingRewardsMl = rawPending;
            } else if (harvestElapsedMs > 1_800_000) {
              // NEVER blindly clear pendingHarvestTxId after 30 minutes: verify tx status via daemon/indexer first
              const pendingTxId = existing.selfDelegation.pendingHarvestTxId;
              const txStatus = await this.checkPendingTxStatus(pendingTxId);
              if (isEpochStale()) {
                return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
              }
              if (txStatus === 'not_found' || txStatus === 'confirmed') {
                existing.selfDelegation.pendingHarvestTxId = null;
                existing.selfDelegation.preHarvestBalanceMl = null;
                existing.selfDelegation.pendingHarvestAmountMl = null;
                existing.selfDelegation.pendingRewardsMl = rawPending;
                this.appendLog(
                  'harvest',
                  `Cleared pending harvest tx on ${existing.label} after verified ${txStatus} status`,
                  `Verified transaction ${pendingTxId} status = ${txStatus} before re-enabling reward harvesting.`,
                  'info',
                  undefined,
                  existing.id
                );
              } else {
                // Still in mempool or status unverifiable: keep pendingHarvestTxId set and pendingRewardsMl = 0
                existing.selfDelegation.pendingRewardsMl = 0;
              }
            } else {
              // Still confirming in mempool — keep pendingRewardsMl = 0 to prevent duplicate harvest
              existing.selfDelegation.pendingRewardsMl = 0;
            }
          } else if (harvestElapsedMs < 300_000) {
            existing.selfDelegation.pendingRewardsMl = 0;
          } else {
            existing.selfDelegation.pendingRewardsMl = rawPending;
          }
          existing.selfDelegation.enabled = effectiveDelgAtoms > 0n;
        }
        if (confirmedTotalStakeAtoms !== null) {
          const trackedSelfAtoms =
            mlToAtomsFloor(existing.selfDelegation.stakedMl) +
            mlToAtomsFloor(existing.selfDelegation.pendingRewardsMl);
          let totalOwnedSelfAtoms =
            effectiveDelgAtoms > combinedOwnedDelgAtoms
              ? effectiveDelgAtoms
              : combinedOwnedDelgAtoms;
          if (trackedSelfAtoms > totalOwnedSelfAtoms) {
            totalOwnedSelfAtoms = trackedSelfAtoms;
          }
          const operatorOwnedAtoms = effectivePledgeAtoms + totalOwnedSelfAtoms;
          const externalAtoms =
            confirmedTotalStakeAtoms > operatorOwnedAtoms
              ? confirmedTotalStakeAtoms - operatorOwnedAtoms
              : 0n;
          existing.externalDelegatedMl = atomsToMlNumberFloor(externalAtoms, 2);
          existing.lastSaturationConfirmedAtMs = syncNowMs;
        }
        if (createdBlocksList.length > 0 && rawPools.length === 1) {
          existing.blocksSigned = createdBlocksList.length;
        }
        if (effectiveDecommissioned === true) {
          const tipH = this.hasConfirmedMainnetTipHeight ? this.getActiveBlockHeight() : 0;
          const preservedStartH =
            typeof existing.unbondingStartHeight === 'number' &&
            Number.isFinite(existing.unbondingStartHeight) &&
            existing.unbondingStartHeight > 0
              ? existing.unbondingStartHeight
              : null;
          if (existing.state !== 'UNBONDING_LOCK' && existing.state !== 'SWEPT_COMPLETE') {
            existing.state = 'UNBONDING_LOCK';
            existing.unbondingStartHeight = preservedStartH ?? (tipH > 0 ? tipH : null);
            existing.unbondingTotalBlocks = UNBONDING_BLOCKS;
            existing.unbondingBlocksRemaining =
              tipH > 0 && existing.unbondingStartHeight !== null
                ? Math.max(0, UNBONDING_BLOCKS - Math.max(0, tipH - existing.unbondingStartHeight))
                : UNBONDING_BLOCKS;
            existing.holdRemainingSeconds = null;
            existing.oversaturationDeadlineMs = null;
            existing.externalDelegatedMl = 0;
            if (this.state.pendingColdDecommissionRequests[poolId] || this.pendingColdDecommMeta.has(poolId)) {
              delete this.state.pendingColdDecommissionRequests[poolId];
              this.pendingColdDecommMeta.delete(poolId);
              this.syncLegacyPendingColdDecommissionPointer();
              this.persistPendingColdDecommStore();
            }
            if (this.deferredSelfDelegationSweepPoolIds.has(poolId)) {
              await this.executeDeferredSelfDelegationSweepForPool(existing, 'Post-decommission');
              if (isEpochStale()) {
                return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
              }
            }
          } else if (existing.state === 'UNBONDING_LOCK' && preservedStartH !== null) {
            // Preserve persisted unbondingStartHeight strictly across syncs — never reset it
            existing.unbondingStartHeight = preservedStartH;
          }
        } else if (promotedFromCreating) {
          const startedNow = stakingEnabled || (await this.ensureMainnetStakingStarted());
          if (isEpochStale()) {
            return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
          }
          existing.state = startedNow ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
          this.appendLog(
            'lifecycle',
            `${existing.label} confirmed on Mainnet (${poolId})`,
            `Bound on-chain pool ID from wallet-rpc-daemon. Block signing: ${startedNow ? 'ACTIVE' : 'PAUSED'}.`,
            'success',
            'staking_list_pools',
            existing.id
          );
        } else if (
          existing.state !== 'DECOMMISSIONING' &&
          existing.state !== 'UNBONDING_LOCK' &&
          existing.state !== 'OVERSATURATED_HOLD'
        ) {
          existing.state = stakingEnabled ? 'STAKING_ACTIVE' : 'PAUSED_MAINTENANCE';
        }
        this.recalcPoolMetrics(existing);
      } else {
        const nextNum = this.getNextPoolNumber();
        const cfg = this.state.globalConfig;
        const ownedSelfAtoms =
          effectiveDelgAtoms > combinedOwnedDelgAtoms
            ? effectiveDelgAtoms
            : combinedOwnedDelgAtoms;
        const extDelegated =
          confirmedTotalStakeAtoms !== null
            ? atomsToMlNumberFloor(
                confirmedTotalStakeAtoms > effectivePledgeAtoms + ownedSelfAtoms
                  ? confirmedTotalStakeAtoms - effectivePledgeAtoms - ownedSelfAtoms
                  : 0n,
                2
              )
            : 0;
        const created = this.createMainnetPoolObject({
          index: nextNum,
          poolAddress: poolId,
          pledgeMl: effectivePledgeMl,
          selfDelegationMl: effectiveDelgBalMl,
          externalDelegatedMl: extDelegated,
          costPerBlockMl: effectiveCostPerBlockMl ?? cfg.defaultCostPerBlockMl,
          marginRatioPct: effectiveMarginRatioPct ?? cfg.defaultMarginRatioPct,
          oversaturationThresholdPct: cfg.defaultOversaturationThresholdPct,
          holdPolicy: cfg.defaultHoldPolicy,
          coldDecommissionAddress:
            effectiveDecommissionDest || this.getEffectiveColdAddressForPool(),
          delegationId: delg?.delegationId ?? null,
          state:
            effectiveDecommissioned === true
              ? 'UNBONDING_LOCK'
              : stakingEnabled
                ? 'STAKING_ACTIVE'
                : 'PAUSED_MAINTENANCE',
        });
        created.allDelegationIds = allDelegationIds;
        created.blocksSigned = rawPools.length === 1 ? createdBlocksList.length : 0;
        if (effectiveDecommissioned === true) {
          const tipH = this.hasConfirmedMainnetTipHeight ? this.getActiveBlockHeight() : 0;
          created.unbondingStartHeight = tipH > 0 ? tipH : null;
          created.unbondingBlocksRemaining = UNBONDING_BLOCKS;
          created.unbondingTotalBlocks = UNBONDING_BLOCKS;
        }
        if (confirmedTotalStakeMl !== null) {
          created.lastSaturationConfirmedAtMs = syncNowMs;
        }
        this.recalcPoolMetrics(created);
        this.state.pools.push(created);
      }
      syncedPools += 1;
    }

    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Complete any pending Mainnet self-delegation setup (delegation_create -> delegation_stake)
    // once its pool has confirmed on-chain and wallet-rpc-daemon is unlocked (staggered per tick, serialized).
    const poolsNeedingSelfDelg = this.state.pools.filter(
      (p) => (p.pendingSelfDelegationTargetMl ?? 0) > 0 && !p.poolAddress.startsWith('pending-tx:')
    );
    if (poolsNeedingSelfDelg.length > 0) {
      await this.withMainnetTxLock(async () => {
        let selfDelgAdvancesThisTick = 0;
        for (const pool of poolsNeedingSelfDelg) {
          if (isEpochStale()) return;
          if (selfDelgAdvancesThisTick >= SELF_DELEGATION_MAX_ADVANCES_PER_TICK) break;
          if ((pool.pendingSelfDelegationTargetMl ?? 0) <= 0) continue;
          if (selfDelgAdvancesThisTick > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, SELF_DELEGATION_PACING_MS));
            if (isEpochStale()) return;
          }
          await this.advancePendingMainnetSelfDelegation(pool);
          selfDelgAdvancesThisTick += 1;
        }
      });
    }

    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }

    // Reconcile DECOMMISSIONING pools broadcast directly to Mainnet (e.g. from Mintlayer AIO offline-PC mode)
    // and advance real-block 7,200-block UNBONDING_LOCK countdowns ONLY when confirmed Mainnet height is known.
    const liveTipHeight = this.hasConfirmedMainnetTipHeight ? this.getActiveBlockHeight() : 0;
    for (const pool of this.state.pools) {
      if (isEpochStale()) {
        return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
      }
      if (pool.state === 'DECOMMISSIONING' && poolsRpc.ok && !onChainPoolIds.has(pool.poolAddress)) {
        const preservedStartH =
          typeof pool.unbondingStartHeight === 'number' &&
          Number.isFinite(pool.unbondingStartHeight) &&
          pool.unbondingStartHeight > 0
            ? pool.unbondingStartHeight
            : null;
        pool.state = 'UNBONDING_LOCK';
        pool.unbondingStartHeight = preservedStartH ?? (liveTipHeight > 0 ? liveTipHeight : null);
        pool.unbondingTotalBlocks = UNBONDING_BLOCKS;
        pool.unbondingBlocksRemaining =
          liveTipHeight > 0 && pool.unbondingStartHeight !== null
            ? Math.max(0, UNBONDING_BLOCKS - Math.max(0, liveTipHeight - pool.unbondingStartHeight))
            : UNBONDING_BLOCKS;
        pool.holdRemainingSeconds = null;
        pool.oversaturationDeadlineMs = null;
        pool.externalDelegatedMl = 0;
        this.recalcPoolMetrics(pool);
        if (
          this.state.pendingColdDecommissionRequests[pool.poolAddress] ||
          this.pendingColdDecommMeta.has(pool.poolAddress)
        ) {
          delete this.state.pendingColdDecommissionRequests[pool.poolAddress];
          this.pendingColdDecommMeta.delete(pool.poolAddress);
          this.syncLegacyPendingColdDecommissionPointer();
          this.persistPendingColdDecommStore();
        }
        // Run deferred self-delegation sweep once the pool exit is confirmed on-chain
        if (
          this.deferredSelfDelegationSweepPoolIds.has(pool.poolAddress) ||
          (pool.selfDelegation.enabled &&
            pool.selfDelegation.delegationId &&
            (pool.selfDelegation.stakedMl > 0 || pool.selfDelegation.pendingRewardsMl > 0))
        ) {
          await this.executeDeferredSelfDelegationSweepForPool(pool, 'Post-decommission');
          if (isEpochStale()) {
            return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
          }
        }
        const decommTotalMl = atomsToMlNumberFloor(
          mlToAtomsFloor(pool.pledgeMl) + mlToAtomsFloor(pool.compoundedPledgeRewardsMl),
          6
        );
        this.recordTaxEvent(
          'pool_decommission',
          pool.label,
          decommTotalMl,
          0,
          pool.coldDecommissionAddress,
          'Confirmed on-chain pool decommission (signed externally via Cold Vault) — entered 7,200-block unbonding lock.',
          ''
        );
        this.appendLog(
          'lifecycle',
          `${pool.label} decommission confirmed on Mainnet — 7,200-block unbonding started`,
          `Detected ${pool.poolAddress} consumed on-chain. Pledge + compounded rewards locked for 7,200 blocks -> ${pool.coldDecommissionAddress}.`,
          'success',
          'staking_list_pools',
          pool.id
        );
      } else if (pool.state === 'UNBONDING_LOCK' && this.hasConfirmedMainnetTipHeight && liveTipHeight > 0) {
        const preservedStartH =
          typeof pool.unbondingStartHeight === 'number' &&
          Number.isFinite(pool.unbondingStartHeight) &&
          pool.unbondingStartHeight > 0
            ? pool.unbondingStartHeight
            : null;
        const startH = preservedStartH ?? liveTipHeight;
        pool.unbondingStartHeight = startH;
        const elapsed = Math.max(0, liveTipHeight - startH);
        pool.unbondingBlocksRemaining = Math.max(0, UNBONDING_BLOCKS - elapsed);
        if (pool.unbondingBlocksRemaining === 0) {
          pool.state = 'SWEPT_COMPLETE';
          const unlockedTotal = atomsToMlNumberFloor(
            mlToAtomsFloor(pool.pledgeMl) + mlToAtomsFloor(pool.compoundedPledgeRewardsMl),
            6
          );
          this.recordTaxEvent(
            'unbonding_maturity_sweep',
            pool.label,
            unlockedTotal,
            0,
            pool.coldDecommissionAddress,
            'Live Mainnet 7,200-block unbonding matured — unlocked pledge + compounded rewards spendable in Cold Decommission Vault',
            ''
          );
          this.appendLog(
            'lifecycle',
            `${pool.label} finished 7,200-block unbonding on Mainnet — ${unlockedTotal.toLocaleString()} ML unlocked in Cold Vault`,
            `Matured at block #${liveTipHeight.toLocaleString()} -> ${pool.coldDecommissionAddress}.`,
            'success',
            undefined,
            pool.id
          );
        }
      }
    }

    if (isEpochStale()) {
      return { ok: false, error: 'Aborted Live Mainnet sync due to operating mode change.' };
    }
    const activeMainnetPools = this.state.pools.filter((p) => p.state !== 'SWEPT_COMPLETE');
    const activePoolCount = activeMainnetPools.length;
    this.state.globalConfig.targetPoolCount = activePoolCount;
    this.persistMainnetPoolsSafe(epoch);

    if (
      walletProbe.ok &&
      this.state.liveDaemonWallet.walletOpen &&
      Number.isFinite(this.state.liveDaemonWallet.confirmedSpendableMl)
    ) {
      const spendableMlt = this.state.liveDaemonWallet.confirmedSpendableMl;
      const lockedStakedMlt = activeMainnetPools.reduce(
        (sum, p) =>
          sum +
          (Number.isFinite(p.pledgeMl) ? p.pledgeMl : 0) +
          (Number.isFinite(p.compoundedPledgeRewardsMl) ? p.compoundedPledgeRewardsMl : 0) +
          (Number.isFinite(p.selfDelegation?.stakedMl) ? p.selfDelegation.stakedMl : 0),
        0
      );
      void this.walletSpendCanaryGuard
        .evaluateSpendableBalance({
          spendableMlt,
          mode: this.state.mode,
          activePoolCount,
          lockedStakedMlt,
        })
        .then(() => {
          if (!this.disposed && this.state) {
            this.state.walletSpendCanary = this.walletSpendCanaryGuard.getState();
          }
        })
        .catch(() => undefined);
    }

    this.recomputeDerivedState();
    const message = `Synced ${syncedPools} on-chain pool(s), ${rawDelgs.length} delegation(s), and ${this.state.liveDaemonWallet.confirmedSpendableMl.toLocaleString()} ML spendable from wallet-rpc-daemon (staking: ${stakingEnabled ? 'ACTIVE' : 'PAUSED'}).`;
    if (!quiet) {
      this.appendLog('rpc', 'Live Mainnet on-chain sync complete', message, 'success', 'staking_list_pools');
    }
    return {
      ok: true,
      stakingEnabled,
      syncedPools,
      syncedDelegations: rawDelgs.length,
      message,
      state: this.getState(),
    };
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
    if (this.state.mode !== 'mainnet') {
      return {
        ok: false,
        error: 'Cold decommission requests are strictly restricted to Live Mainnet mode.',
      };
    }
    const cleanPoolId = (poolId || '').trim();
    const poolCheck = validateMintlayerAddress(cleanPoolId, ['mpool']);
    if (!poolCheck.valid) {
      return {
        ok: false,
        error: `Invalid Pool ID (mpool1...): ${poolCheck.error}`,
      };
    }

    const operatedPool = this.state.pools.find(
      (p) =>
        p.poolAddress === cleanPoolId &&
        p.state !== 'SWEPT_COMPLETE' &&
        p.state !== 'CREATING_POOL'
    );
    if (!operatedPool) {
      return {
        ok: false,
        error: `Pool ${cleanPoolId} is not an active operated Mainnet pool in this orchestrator.`,
      };
    }

    // Anchor output_address strictly to this pool's verified on-chain decommission_destination
    const anchoredDest = (
      operatedPool.coldDecommissionAddress ||
      this.state.vault.coldDecommissionAddress ||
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

    const mainClean = this.state.vault.mainWalletDepositAddress.trim();
    if (mainClean && anchoredDest.toLowerCase() === mainClean.toLowerCase()) {
      return {
        ok: false,
        error:
          'Cold Decommission destination cannot match Main Wallet Deposit Address — custody separation required.',
      };
    }
    const daemonHotAddrs = await this.fetchLiveDaemonHotAddresses();
    if (daemonHotAddrs.has(anchoredDest.toLowerCase())) {
      return {
        ok: false,
        error:
          'Cold Decommission destination belongs to local PC wallet-rpc-daemon hot wallet — external Cold Vault destination required.',
      };
    }

    const rpc = await this.callLocalMintlayerRpc('wallet', 'staking_decommission_pool_request', {
      account: 0,
      pool_id: cleanPoolId,
      output_address: anchoredDest,
      options: {},
    });
    if (!rpc.ok) {
      this.appendLog(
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
    const callbackUrl = this.resolveCompanionBroadcastCallbackUrl(explicitCallbackUrl);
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
    this.state.pendingColdDecommissionRequests[cleanPoolId] = pendingReq;
    this.syncLegacyPendingColdDecommissionPointer();
    this.persistPendingColdDecommStore();
    this.recomputeDerivedState();

    this.appendLog(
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
    return this.withMainnetTxLock(async () => {
      if (this.state.mode !== 'mainnet') {
        return {
          ok: false,
          error:
            'Broadcasting signed transactions is strictly disabled in Simulation Mode. Switch to Live Mainnet mode first.',
        };
      }
      const integrityGate = await this.binaryIntegrityGuard.assertPreOpIntegrity(
        'broadcastSignedTransaction'
      );
      this.state.binaryIntegrity = integrityGate.status;
      if (!integrityGate.allowed) {
        this.recomputeDerivedState();
        return {
          ok: false,
          error:
            integrityGate.reason ||
            'Blocked signed transaction broadcast due to runtime binary integrity mismatch.',
        };
      }
      const epoch = this.modeEpoch;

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
        matchedPending = this.state.pendingColdDecommissionRequests[expectedPoolId] ?? null;
        if (!matchedPending && this.state.pendingColdDecommissionRequest?.poolId === expectedPoolId) {
          matchedPending = this.state.pendingColdDecommissionRequest;
        }
      } else {
        const allPending = Object.values(this.state.pendingColdDecommissionRequests);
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

      // Single-use 256-bit broadcast nonce check (timing-safe); NEVER clear pending request on failure
      const providedNonce = typeof opts.broadcastNonce === 'string' ? opts.broadcastNonce.trim() : '';
      if (requireBroadcastNonce || providedNonce.length > 0) {
        const expectedNonce = matchedMeta?.broadcastNonce || '';
        const providedBuf = Buffer.from(providedNonce, 'utf8');
        const expectedBuf = Buffer.from(expectedNonce, 'utf8');
        const nonceValid =
          expectedBuf.length === 64 &&
          providedBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(providedBuf, expectedBuf);
        if (!nonceValid) {
          this.appendLog(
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
        if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
          return { ok: false, error: 'Operating mode changed during broadcast verification.' };
        }
        if (!matchCheck.ok) {
          this.appendLog(
            'security',
            `Blocked mismatched signed transaction for ${matchedPending.poolId}`,
            matchCheck.error || 'Signed transaction failed verification against pending cold-decommission PTX.',
            'warning',
            'node_submit_transaction'
          );
          return { ok: false, error: matchCheck.error };
        }
      }

      const rpc = await this.callLocalMintlayerRpc('wallet', 'node_submit_transaction', {
        tx: cleanHex,
        do_not_store: false,
        options: {},
      });
      if (!rpc.ok) {
        this.appendLog(
          'rpc',
          'Broadcast of signed cold-decommission transaction failed',
          rpc.error || 'RPC error',
          'warning',
          'node_submit_transaction'
        );
        // Never clear pendingColdDecommissionRequests on failed broadcast
        return { ok: false, error: rpc.error };
      }

      const txId =
        String((rpc.result as Record<string, unknown> | undefined)?.tx_id || '').trim() || undefined;
      const actualBroadcastFeeMl = await this.resolveActualMainnetTxFeeMl(rpc.result, txId);

      // Verify on-chain pool exit via staking_list_pools BEFORE moving pool to UNBONDING_LOCK or logging a tax event.
      // Only operate on the verified matchedPending pool — NEVER clear unrelated pending pools.
      if (matchedPending) {
        const candidatePoolId = matchedPending.poolId;
        await this.callLocalMintlayerRpc('wallet', 'wallet_sync', []);
        const poolsAfterRpc = await this.callLocalMintlayerRpc('wallet', 'staking_list_pools', {
          account: 0,
        });
        if (this.state.mode !== 'mainnet' || this.modeEpoch !== epoch) {
          return { ok: true, txId, result: rpc.result };
        }
        const remainingIds = poolsAfterRpc.ok
          ? this.extractPoolIdSet(poolsAfterRpc.result)
          : null;

        const pendingReq = this.state.pendingColdDecommissionRequests[candidatePoolId];
        const matchedPool = this.state.pools.find((p) => p.poolAddress === candidatePoolId);
        if (remainingIds && !remainingIds.has(candidatePoolId)) {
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
              (this.hasConfirmedMainnetTipHeight ? this.getActiveBlockHeight() : null);
            matchedPool.unbondingBlocksRemaining = UNBONDING_BLOCKS;
            matchedPool.unbondingTotalBlocks = UNBONDING_BLOCKS;
            matchedPool.holdRemainingSeconds = null;
            matchedPool.oversaturationDeadlineMs = null;
            matchedPool.externalDelegatedMl = 0;
            this.recalcPoolMetrics(matchedPool);
            const decommAmtMl = atomsToMlNumberFloor(
              mlToAtomsFloor(matchedPool.pledgeMl) +
                mlToAtomsFloor(matchedPool.compoundedPledgeRewardsMl),
              6
            );
            this.recordTaxEvent(
              'pool_decommission',
              matchedPool.label,
              decommAmtMl,
              actualBroadcastFeeMl,
              pendingReq?.outputAddress || matchedPool.coldDecommissionAddress,
              'Signed cold-decommission confirmed on-chain — entered 7,200-block (~10-day) unbonding lock.',
              txId || ''
            );
          }
        }
        // Consume single-use broadcastNonce and clear the matched pending request now that node_submit_transaction succeeded
        delete this.state.pendingColdDecommissionRequests[candidatePoolId];
        this.pendingColdDecommMeta.delete(candidatePoolId);
        this.syncLegacyPendingColdDecommissionPointer();
        this.persistPendingColdDecommStore();
        this.persistMainnetPoolsSafe(epoch);

        // Execute deferred self-delegation sweep NOW that Cold Decommission broadcast succeeded
        if (
          matchedPool &&
          (this.deferredSelfDelegationSweepPoolIds.has(candidatePoolId) ||
            (matchedPool.selfDelegation.enabled &&
              matchedPool.selfDelegation.delegationId &&
              (matchedPool.selfDelegation.stakedMl > 0 ||
                matchedPool.selfDelegation.pendingRewardsMl > 0)))
        ) {
          await this.executeDeferredSelfDelegationSweepForPool(matchedPool, 'Post-decommission');
        }
      }

      this.recomputeDerivedState();
      this.appendLog(
        'rpc',
        'Broadcasted signed transaction via local wallet-rpc-daemon',
        txId ? `Transaction ${txId} accepted by local node.` : 'Transaction accepted by local node.',
        'success',
        'node_submit_transaction'
      );
      return { ok: true, txId, result: rpc.result };
    });
  }

  public getTaxLedgerCsv(): string {
    return buildTaxLedgerCsv(this.state.taxLedger);
  }

  public getFilteredTaxLedgerExport(opts: {
    format: 'csv' | 'json';
    from?: string;
    to?: string;
  }): { format: 'csv' | 'json'; content: string } {
    const fromMs = opts.from ? Date.parse(opts.from) : NaN;
    const toMs = opts.to ? Date.parse(opts.to) : NaN;
    const filtered = this.state.taxLedger.filter((entry) => {
      const ts = Date.parse(entry.timestamp);
      if (!Number.isFinite(ts)) return true;
      if (Number.isFinite(fromMs) && ts < fromMs) return false;
      if (Number.isFinite(toMs) && ts > toMs) return false;
      return true;
    });
    if (opts.format === 'json') {
      return { format: 'json', content: JSON.stringify(filtered, null, 2) };
    }
    return { format: 'csv', content: buildTaxLedgerCsv(filtered) };
  }

  public updateSafeguardsConfig(partial: PersistedSafeguardsPreferences): void {
    this.safeguards.updateConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
  }

  public setStartupAuthMode(authMode: WalletRpcAuthMode): void {
    this.startupController.setAuthMode(authMode);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
  }

  public updateFullStackUpdateSettings(partial: {
    autoInstallEnabled?: boolean;
    autoRollbackOnFailure?: boolean;
  }): void {
    this.fullStackUpdateEngine.updateSettings(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
  }

  public triggerUtxoConsolidation(): {
    ok: boolean;
    managedByWalletDaemon?: boolean;
    message: string;
  } {
    const res = this.safeguards.triggerManualUtxoConsolidation();
    this.recomputeDerivedState();
    return res;
  }

  public async checkClockDriftNow(): Promise<void> {
    await this.safeguards.checkClockDrift(true);
    this.recomputeDerivedState();
  }

  public async syncWindowsClockNow(): Promise<{
    ok: boolean;
    message: string;
    requiresElevation?: boolean;
    remediationCommand?: string | null;
  }> {
    const res = await this.safeguards.triggerWindowsTimeSync();
    this.recomputeDerivedState();
    return res;
  }

  public async verifyPeerFirewallNow(): Promise<void> {
    await this.safeguards.verifyPeerAndFirewallReadiness(() => this.probeLiveNodePeerCount());
    this.recomputeDerivedState();
  }

  public getHostExposureAudit(): HostExposureAudit {
    return (
      this.safeguards.getState().hostExposure ?? {
        exposedRpcSockets: [],
        activeNetworkProfile: 'Unknown',
        activeNetworkAdapterName: null,
        defenderExclusionStatus: 'unverified',
        defenderExclusionDetail: 'Host exposure audit has not been run yet.',
        defenderCheckedPath: this.getActiveChainDataDir(),
        lastCheckedAt: null,
        probeError: null,
      }
    );
  }

  public async runHostExposureAudit(): Promise<HostExposureAudit> {
    const audit = await this.safeguards.runHostExposureAudit(this.getActiveChainDataDir());
    this.recomputeDerivedState();
    return audit;
  }

  // --- VPN & Network Guard API ---

  public getVpnGuardStatus(): {
    config: VpnNetworkGuardConfig;
    status: VpnNetworkGuardStatus;
  } {
    return {
      config: this.vpnNetworkGuard.getConfig(),
      status: this.vpnNetworkGuard.getStatus(),
    };
  }

  public updateVpnGuardConfig(partial: Partial<VpnNetworkGuardConfig>): OrchestratorState {
    this.vpnNetworkGuard.updateConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return this.state;
  }

  public async probeVpnGuardNow(opts?: {
    checkEgressIp?: boolean;
  }): Promise<{ ok: boolean; status: VpnNetworkGuardStatus; state: OrchestratorState }> {
    const status = await this.vpnNetworkGuard.probeNow(opts);
    this.recomputeDerivedState();
    return {
      ok: !status.probeError,
      status,
      state: this.state,
    };
  }

  public async runVpnLeakDiagnostics(): Promise<{
    ok: boolean;
    diagnostics: VpnLeakDiagnostics;
    state: OrchestratorState;
  }> {
    const diagnostics = await this.vpnNetworkGuard.runLeakDiagnostics();
    this.recomputeDerivedState();
    return {
      ok: !diagnostics.probeError,
      diagnostics,
      state: this.state,
    };
  }

  public async resumeVpnGuardStaking(confirmResume = true): Promise<{
    ok: boolean;
    message: string;
    state: OrchestratorState;
  }> {
    if (!confirmResume) {
      return {
        ok: false,
        message: 'Explicit confirmation (confirmResume: true) is required to clear the VPN Guard staking lock.',
        state: this.getState(),
      };
    }
    const res = this.vpnNetworkGuard.acknowledgeManualResume();
    if (!res.ok) {
      this.recomputeDerivedState();
      return { ok: false, message: res.message, state: this.state };
    }

    let message = res.message;
    if (this.state.mode === 'mainnet' && this.stakingPausedByVpnGuardLocally) {
      this.stakingPausedByVpnGuardLocally = false;
      this.operatorPausedMainnetStaking = false;
      const rpcRes = await this.withMainnetTxLock(async () =>
        this.callLocalMintlayerRpc('wallet', 'staking_start', { account: 0 }, 5_000)
      );
      if (rpcRes.ok) {
        this.state.liveDaemonWallet.stakingStatus = 'staking';
        for (const p of this.state.pools) {
          if (p.state === 'PAUSED_MAINTENANCE') {
            p.state = 'STAKING_ACTIVE';
          }
        }
        this.userDataStore.saveMainnetPools(this.state.pools);
        this.appendLog(
          'rpc',
          'VPN Guard Manual Resume restarted Mainnet Account 0 staking',
          'Executed staking_start({ account: 0 }) after operator confirmed VPN tunnel health.',
          'success',
          'staking_start'
        );
        message = 'VPN Guard manual resume lock cleared and Mainnet staking restarted via RPC.';
      } else {
        message = `VPN Guard manual resume lock cleared; staking_start did not confirm (${rpcRes.error || 'verify wallet unlock/daemon'}).`;
      }
    }
    this.recomputeDerivedState();
    return { ok: true, message, state: this.state };
  }

  // --- Out-of-Band Alert Notifier API ---

  public getAlertNotifierStatus(): AlertNotifierStatus {
    return this.alertNotifier.getStatus();
  }

  public updateAlertNotifierConfig(payload: AlertNotifierConfigUpdatePayload): {
    ok: boolean;
    error?: string;
    status: AlertNotifierStatus;
    state: OrchestratorState;
  } {
    const res = this.alertNotifier.updateConfig(payload);
    if (res.ok) {
      this.recomputeDerivedState();
      this.persistLocalUserProfile();
    } else {
      this.state.alertNotifier = res.status;
    }
    return {
      ok: res.ok,
      error: res.error,
      status: res.status,
      state: this.state,
    };
  }

  public async sendTestAlert(): Promise<AlertTestResult> {
    const res = await this.alertNotifier.sendTestAlert();
    this.state.alertNotifier = this.alertNotifier.getStatus();
    return res;
  }

  // --- Windows Update Guard, UPS/Power Guard & Desktop Runtime Telemetry API ---

  public getWindowsUpdateGuardStatus(): WindowsUpdateGuardStatus {
    return this.pcResourceGuard.getWindowsUpdateGuardStatus();
  }

  public async checkWindowsUpdateGuard(): Promise<WindowsUpdateGuardStatus> {
    const mw = this.maintenanceWindowProvider
      ? this.maintenanceWindowProvider()
      : this.userDataStore.loadMaintenanceWindow();
    const status = await this.pcResourceGuard.checkWindowsUpdateGuard(mw);
    this.recomputeDerivedState();
    return status;
  }

  public getUpsPowerStatus(): UpsPowerStatus {
    return this.pcResourceGuard.getUpsPowerStatus();
  }

  private scheduleNextUpsPowerPoll(): void {
    if (this.disposed) return;
    if (this.upsPowerPollTimer !== null) {
      clearTimeout(this.upsPowerPollTimer);
      this.upsPowerPollTimer = null;
    }
    const powerSource = this.pcResourceGuard.getUpsPowerStatus().powerSource;
    // Adaptive cadence: 30s while discharging on battery/UPS so critical threshold triggers promptly; 5m on AC
    const delayMs = powerSource === 'battery' || powerSource === 'ups' ? 30_000 : 5 * 60_000;
    this.upsPowerPollTimer = setTimeout(() => {
      this.upsPowerPollTimer = null;
      if (this.disposed) return;
      void this.pollUpsPowerStatus()
        .catch(() => undefined)
        .finally(() => this.scheduleNextUpsPowerPoll());
    }, delayMs);
    this.upsPowerPollTimer.unref?.();
  }

  public async pollUpsPowerStatus(): Promise<UpsPowerStatus> {
    const prevSource = this.pcResourceGuard.getUpsPowerStatus().powerSource;
    const status = await this.pcResourceGuard.pollUpsPowerStatus();
    if (status.powerSource === 'ac') {
      this.lastUpsQuiesceAtMs = 0;
    }
    const isBattery = status.powerSource === 'battery' || status.powerSource === 'ups';
    if (isBattery && (prevSource !== status.powerSource || status.quiesceTriggered)) {
      this.emitOperationalAlertAndSse({
        eventType: 'power_on_battery',
        severity: status.quiesceTriggered ? 'CRITICAL' : 'HIGH',
        title: status.quiesceTriggered
          ? 'CRITICAL Battery / UPS Power — Quiescing Daemons'
          : 'Staking Host Running on Battery / UPS Power',
        message: `Power source: ${status.powerSource}${status.batteryPercent !== null ? ` (${status.batteryPercent}%)` : ''}${status.estimatedRuntimeMinutes !== null ? ` · ~${status.estimatedRuntimeMinutes} min remaining` : ''}.`,
        urgent: Boolean(status.quiesceTriggered),
        newValue: status.batteryPercent,
      });
    }
    if (
      status.quiesceTriggered &&
      this.state.mode === 'mainnet' &&
      Date.now() - this.lastUpsQuiesceAtMs > 60_000
    ) {
      this.lastUpsQuiesceAtMs = Date.now();
      await this.executeGracefulDaemonStop('Critical battery / UPS power threshold reached');
    }
    if (prevSource !== status.powerSource && this.upsPowerPollTimer !== null) {
      this.scheduleNextUpsPowerPoll();
    }
    this.recomputeDerivedState();
    return this.pcResourceGuard.getUpsPowerStatus();
  }

  public updateUpsPowerConfig(partial: Partial<UpsPowerGuardConfig>): OrchestratorState {
    this.pcResourceGuard.updateUpsPowerConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return this.state;
  }

  // --- Tier 3 #14: Thermal & CPU Throttling Guard API ---

  public getThermalGuardStatus(): ThermalGuardStatus {
    return this.pcResourceGuard.getThermalGuardStatus();
  }

  public updateThermalGuardConfig(partial: Partial<ThermalGuardConfig>): OrchestratorState {
    this.pcResourceGuard.updateThermalGuardConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return this.state;
  }

  public async checkThermalGuardNow(): Promise<ThermalGuardStatus> {
    const prevEcoMode = this.pcResourceGuard.getState().config.ecoModeEnabled;
    const status = await this.pcResourceGuard.checkThermalGuard();
    const nextEcoMode = this.pcResourceGuard.getState().config.ecoModeEnabled;
    this.recomputeDerivedState();
    if (
      nextEcoMode &&
      (!prevEcoMode || status.ecoModeAutoEngaged) &&
      this.lastPersistedEcoModeEnabled !== true
    ) {
      this.persistLocalUserProfile();
    }
    return status;
  }

  // --- Tier 3 #15: Opt-In Outbound Tor / SOCKS5h Proxy API ---

  public getOutboundProxyStatus(): OutboundProxyStatus {
    return getOutboundProxyStatus();
  }

  public getOutboundProxyConfig(): OutboundProxyConfig {
    return getOutboundProxyConfig();
  }

  public updateOutboundProxyConfig(partial: Partial<OutboundProxyConfig>): OrchestratorState {
    const updated = configureOutboundProxy(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    const ep = updated.host === '::1' ? `[${updated.host}]:${updated.port}` : `${updated.host}:${updated.port}`;
    this.appendLog(
      'security',
      updated.enabled && updated.mode === 'socks5h'
        ? `Outbound SOCKS5h Proxy enabled (${ep})`
        : 'Outbound SOCKS5h Proxy updated (direct routing)',
      `Mode: ${updated.mode} · Endpoint: ${ep} · Indexer: ${updated.applyToIndexer ? 'ON' : 'OFF'} · Releases: ${updated.applyToReleaseChecks ? 'ON' : 'OFF'} · Fail-closed: ${updated.failClosedWhenProxyDown ? 'ON' : 'OFF'}.`,
      'info'
    );
    return this.state;
  }

  public async testOutboundProxyNow(override?: {
    host?: '127.0.0.1' | '::1' | string;
    port?: number;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    reachable: boolean;
    latencyMs: number | null;
    error: string | null;
    status: OutboundProxyStatus;
    state: OrchestratorState;
  }> {
    const probe = await testOutboundProxyConnectivity(override);
    this.recomputeDerivedState();
    this.appendLog(
      'security',
      probe.reachable
        ? `SOCKS5h proxy handshake verified (${probe.latencyMs ?? 0}ms)`
        : 'SOCKS5h proxy handshake test failed',
      probe.reachable
        ? `Verified local loopback SOCKS5 handshake (${probe.status.summary}).`
        : probe.error || 'Unable to complete local loopback SOCKS5 handshake.',
      probe.reachable ? 'success' : 'warning'
    );
    return {
      ok: probe.reachable,
      reachable: probe.reachable,
      latencyMs: probe.latencyMs,
      error: probe.error,
      status: probe.status,
      state: this.state,
    };
  }

  // --- Tier 3 #16: Out-of-Band Unauthorized Wallet Spend & Ransomware Canary Guard API ---

  public getWalletSpendCanaryStatus(): WalletSpendCanaryState {
    return this.walletSpendCanaryGuard.getState();
  }

  public updateWalletSpendCanaryConfig(
    partial: Partial<WalletSpendCanaryConfig>
  ): OrchestratorState {
    const updated = this.walletSpendCanaryGuard.updateConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      'Updated Wallet Spend & Ransomware Canary Guard settings',
      `Spend Guard: ${updated.config.spendGuardEnabled ? 'ON' : 'OFF'} (min drop ${updated.config.minUnexpectedDropMlt} ML, lag ${updated.config.confirmationLagPolls} polls, auto-lock ${updated.config.autoLockOnUnexpectedSpend ? 'ON' : 'OFF'}) · Canary: ${updated.config.canaryEnabled ? 'ON' : 'OFF'} (auto-lock ${updated.config.autoLockOnCanaryTrip ? 'ON' : 'OFF'}).`,
      'info'
    );
    return this.state;
  }

  public async checkWalletSpendCanaryNow(): Promise<WalletSpendCanaryState> {
    await this.walletSpendCanaryGuard.verifyCanary();
    this.recomputeDerivedState();
    return this.walletSpendCanaryGuard.getState();
  }

  public acknowledgeWalletSpendCanary(options?: WalletSpendCanaryAcknowledgeOptions): {
    ok: true;
    message: string;
    status: WalletSpendCanaryState;
    state: OrchestratorState;
  } {
    const clearSpendAlert = options?.clearSpendAlert !== false;
    const reinitializeCanary = options?.reinitializeCanary !== false;
    const status = this.walletSpendCanaryGuard.acknowledge({
      clearSpendAlert,
      reinitializeCanary,
    });
    this.recomputeDerivedState();
    const actions: string[] = [];
    if (clearSpendAlert) actions.push('cleared unexpected spend alert and re-baselined');
    if (reinitializeCanary) actions.push('reinitialized ransomware canary sentinel');
    const message =
      actions.length > 0
        ? `Acknowledged Wallet Spend & Canary Guard (${actions.join('; ')}).`
        : 'No acknowledgement actions requested.';
    this.appendLog(
      'security',
      'Acknowledged Wallet Spend & Ransomware Canary Guard',
      message,
      'info'
    );
    return {
      ok: true,
      message,
      status,
      state: this.state,
    };
  }

  // --- Tier 2 #11: SSD / NVMe SMART Health & Chain-Data Growth Forecasting API ---

  public getSsdSmartForecastStatus(): SsdSmartForecastStatus {
    return this.pcResourceGuard.getSsdSmartForecastStatus();
  }

  public updateSsdSmartGuardConfig(partial: Partial<SsdSmartGuardConfig>): OrchestratorState {
    this.pcResourceGuard.updateSsdSmartGuardConfig(partial);
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    return this.state;
  }

  public async checkSsdSmartForecastNow(): Promise<SsdSmartForecastStatus> {
    const activeDataDir = this.getActiveChainDataDir();
    const status = await this.pcResourceGuard.checkSsdSmartForecast({
      chainDataDir: activeDataDir,
      extraLogDirs: this.getSsdSmartLogDirs(),
    });
    if (!this.disposed && this.state) {
      this.state.ssdSmartForecast = status;
      this.recomputeDerivedState();
    }
    return status;
  }

  // --- Tier 2 #12: Continuous Runtime Binary Integrity Verification API ---

  public getBinaryIntegrityStatus(): BinaryIntegrityStatus {
    return this.binaryIntegrityGuard.getStatus();
  }

  public updateBinaryIntegrityConfig(partial: Partial<BinaryIntegrityConfig>): OrchestratorState {
    const updated = this.binaryIntegrityGuard.updateConfig(partial);
    this.state.binaryIntegrity = updated;
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      'Updated Runtime Binary Integrity Verification settings',
      `Enabled: ${updated.config.enabled ? 'ON' : 'OFF'} · Fail-Closed Pre-Op Gate: ${updated.config.enforcePreOpGate ? 'ON' : 'OFF'}.`,
      'info'
    );
    return this.state;
  }

  public async verifyBinaryIntegrityNow(): Promise<BinaryIntegrityStatus> {
    this.binaryIntegrityGuard.setManagedRoots(
      this.configUpdateEngine.getManagedRoot(),
      this.configUpdateEngine.getManagedBinRoot()
    );
    const status = await this.binaryIntegrityGuard.verifyAllBinaries();
    if (!this.disposed && this.state) {
      this.state.binaryIntegrity = status;
      this.recomputeDerivedState();
    }
    return status;
  }

  public async baselineBinaryIntegrityNow(opts?: {
    version?: string | null;
    confirmOverwrite?: boolean;
  }): Promise<BinaryIntegrityStatus> {
    this.binaryIntegrityGuard.setManagedRoots(
      this.configUpdateEngine.getManagedRoot(),
      this.configUpdateEngine.getManagedBinRoot()
    );
    const version =
      opts?.version !== undefined
        ? opts.version
        : (this.configUpdateEngine.getState().coreUpdater.installedVersion || null);
    const status = await this.binaryIntegrityGuard.baselineCurrentBinaries({
      version,
      ...(opts?.confirmOverwrite !== undefined
        ? { confirmOverwrite: opts.confirmOverwrite }
        : {}),
    });
    if (!this.disposed && this.state) {
      this.state.binaryIntegrity = status;
      this.recomputeDerivedState();
    }
    return status;
  }

  // --- Tier 2 #13: Backup Drift Detection, Scheduled Integrity Checks & Config Snapshots API ---

  public getBackupGuardStatus(): BackupGuardStatus {
    return this.backupGuard.getStatus();
  }

  public updateBackupGuardConfig(partial: Partial<BackupGuardConfig>): OrchestratorState {
    const updated = this.backupGuard.updateConfig(partial);
    this.state.backupGuard = updated;
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      'Updated Backup Drift, Integrity & Cloud-Sync Guard settings',
      `Scheduled Integrity: ${updated.config.scheduledIntegrityCheckEnabled ? `ON (${updated.config.integrityCheckIntervalDays}d)` : 'OFF'} · Config Snapshots: ${updated.config.configSnapshotsEnabled ? `ON (max ${updated.config.maxConfigSnapshots})` : 'OFF'} · Cloud-Sync Exposure Scan: ${updated.config.cloudSyncScanEnabled ? 'ON' : 'OFF'}.`,
      'info'
    );
    return this.state;
  }

  public async runBackupGuardCheckNow(): Promise<BackupGuardStatus> {
    const ctx = this.collectBackupGuardPortfolioContext();
    this.backupGuard.updateLivePortfolioContext(ctx.activePoolCount, ctx.coldAddresses);
    const status = await this.backupGuard.runFullBackupCheck();
    if (!this.disposed && this.state) {
      this.state.backupGuard = status;
      this.recomputeDerivedState();
    }
    return status;
  }

  public async createBackupConfigSnapshotNow(opts?: {
    force?: boolean;
  }): Promise<ConfigSnapshotSummary | null> {
    this.persistLocalUserProfile();
    let profileJson = '';
    try {
      const profilePath = path.join(this.userDataStore.userDataDir, 'user-profile.json');
      if (this.userDataStore.isOutsideAppDir && fs.existsSync(profilePath)) {
        profileJson = fs.readFileSync(profilePath, 'utf8');
      }
    } catch {
      // Fallback to in-memory serialized profile payload below
    }
    if (!profileJson) {
      profileJson = JSON.stringify(this.buildPersistedUserProfilePayload(), null, 2);
    }
    const snapshot = await this.backupGuard.createConfigSnapshot(profileJson, {
      force: opts?.force !== false,
    });
    if (!this.disposed && this.state) {
      this.state.backupGuard = this.backupGuard.getStatus();
      this.recomputeDerivedState();
    }
    return snapshot;
  }

  public async handleDesktopPowerEvent(payload: DesktopPowerEventPayload): Promise<{
    ok: boolean;
    actionTaken: string;
    upsPower: UpsPowerStatus;
  }> {
    const rec = this.pcResourceGuard.recordDesktopPowerEvent(payload);
    let actionTaken = rec.actionTaken;

    if (payload.event === 'on-ac') {
      this.lastUpsQuiesceAtMs = 0;
    }

    if (
      payload.event === 'on-battery' ||
      rec.upsPower.powerSource === 'battery' ||
      rec.upsPower.powerSource === 'ups'
    ) {
      this.emitOperationalAlertAndSse({
        eventType: 'power_on_battery',
        severity: rec.shouldQuiesce ? 'CRITICAL' : 'HIGH',
        title: rec.shouldQuiesce
          ? `CRITICAL Power Event (${payload.event}) — Graceful Quiesce`
          : 'Staking Host Switched to Battery / UPS Power',
        message: `Desktop power event "${payload.event}" (${rec.upsPower.powerSource}${rec.upsPower.batteryPercent !== null ? `, ${rec.upsPower.batteryPercent}%` : ''}).`,
        urgent: rec.shouldQuiesce,
        newValue: rec.upsPower.batteryPercent,
      });
    }

    if (rec.shouldQuiesce) {
      if (this.state.mode === 'mainnet') {
        this.lastUpsQuiesceAtMs = Date.now();
        const stopRes = await this.executeGracefulDaemonStop(`OS power event (${payload.event})`);
        actionTaken = stopRes.daemonsActuallyStopped
          ? 'daemons_quiesced_cleanly'
          : 'daemon_quiesce_attempted';
      } else {
        actionTaken = 'quiesce_recorded_simulation';
      }
    } else if (payload.event === 'on-battery' || payload.event === 'on-ac') {
      // Immediately probe live Windows PowerStatus for battery % / runtime and adapt poll cadence (30s on battery, 5m on AC)
      const polled = await this.pollUpsPowerStatus().catch(() => null);
      if (polled?.quiesceTriggered) {
        actionTaken =
          this.state.mode === 'mainnet'
            ? 'daemons_quiesced_on_critical_battery'
            : 'quiesce_recorded_simulation';
      }
      this.scheduleNextUpsPowerPoll();
    } else if (payload.event === 'resume') {
      // On host wake/resume, immediately re-verify clock accuracy, peers, host exposure, and Mainnet hot wallet lock state
      void this.checkClockDriftNow().catch(() => undefined);
      void this.verifyPeerFirewallNow().catch(() => undefined);
      void this.runHostExposureAudit().catch(() => undefined);
      void this.pollUpsPowerStatus()
        .catch(() => undefined)
        .finally(() => this.scheduleNextUpsPowerPoll());
      if (this.walletSpendCanaryGuard.getState().config.canaryEnabled) {
        void this.walletSpendCanaryGuard
          .verifyCanary()
          .then(() => {
            if (!this.disposed && this.state) {
              this.state.walletSpendCanary = this.walletSpendCanaryGuard.getState();
            }
          })
          .catch(() => undefined);
      }
      if (this.binaryIntegrityGuard.getStatus().config.enabled) {
        void this.verifyBinaryIntegrityNow().catch(() => undefined);
      }
      if (this.state.mode === 'mainnet') {
        const probe = await this.probeLiveDaemonWallet().catch(() => null);
        if (probe?.liveDaemonWallet?.daemonReachable && probe.liveDaemonWallet.walletLocked) {
          this.emitOperationalAlertAndSse({
            eventType: 'wallet_locked_after_reboot',
            severity: 'CRITICAL',
            title: 'Hot Wallet Locked After System Resume',
            message:
              'Host resumed from sleep/suspend and wallet-rpc-daemon is locked. Unlock your hot wallet to resume PoS signing.',
            urgent: true,
            newValue: 1,
          });
        }
      }
      actionTaken = 'resume_reverify_triggered';
    }

    this.recomputeDerivedState();
    return {
      ok: true,
      actionTaken,
      upsPower: this.pcResourceGuard.getUpsPowerStatus(),
    };
  }

  // --- HUD Security & Desktop Runtime Telemetry API ---

  public getHudSecurityConfig(): HudSecurityConfig {
    return { ...this.hudSecurityConfig };
  }

  public updateHudSecurityConfig(partial: Partial<HudSecurityConfig>): OrchestratorState {
    if (typeof partial.contentProtectionEnabled === 'boolean') {
      this.hudSecurityConfig.contentProtectionEnabled = partial.contentProtectionEnabled;
    }
    if (typeof partial.idleLockMinutes === 'number' && Number.isFinite(partial.idleLockMinutes)) {
      this.hudSecurityConfig.idleLockMinutes = Math.max(
        0,
        Math.min(1440, Math.round(partial.idleLockMinutes))
      );
    }
    if (typeof partial.lockOnWindowsLockScreen === 'boolean') {
      this.hudSecurityConfig.lockOnWindowsLockScreen = partial.lockOnWindowsLockScreen;
    }
    if (typeof partial.closeToTrayOnClose === 'boolean') {
      this.hudSecurityConfig.closeToTrayOnClose = partial.closeToTrayOnClose;
      this.state.watchdogConfig.minimizeToTrayOnClose = partial.closeToTrayOnClose;
    }
    this.recomputeDerivedState();
    this.persistLocalUserProfile();
    this.appendLog(
      'security',
      'Updated Desktop HUD Security settings',
      `Anti-Capture: ${this.hudSecurityConfig.contentProtectionEnabled ? 'ON' : 'OFF'} · Idle Lock: ${this.hudSecurityConfig.idleLockMinutes > 0 ? `${this.hudSecurityConfig.idleLockMinutes}m` : 'OFF'} · Lock on Windows Lock Screen: ${this.hudSecurityConfig.lockOnWindowsLockScreen ? 'ON' : 'OFF'} · Close to Tray: ${this.hudSecurityConfig.closeToTrayOnClose ? 'ON' : 'OFF'}.`,
      'info'
    );
    return this.state;
  }

  public syncDesktopRuntimeTelemetry(payload: {
    powerBlockerActive?: boolean | null;
    openAtLogin?: boolean | null;
    trayActive?: boolean | null;
    webRtcHardened?: boolean | null;
  }): WatchdogStatus {
    if (typeof payload.powerBlockerActive === 'boolean' || payload.powerBlockerActive === null) {
      this.desktopRuntimeTelemetry.powerBlockerActive = payload.powerBlockerActive;
    }
    if (typeof payload.openAtLogin === 'boolean' || payload.openAtLogin === null) {
      this.desktopRuntimeTelemetry.openAtLogin = payload.openAtLogin;
    }
    if (typeof payload.trayActive === 'boolean' || payload.trayActive === null) {
      this.desktopRuntimeTelemetry.trayActive = payload.trayActive;
    }
    if (typeof payload.webRtcHardened === 'boolean') {
      this.desktopRuntimeTelemetry.webRtcHardened = payload.webRtcHardened;
      this.vpnNetworkGuard.setWebRtcHardened(payload.webRtcHardened);
    } else if (payload.webRtcHardened === null) {
      this.desktopRuntimeTelemetry.webRtcHardened = null;
    }
    this.desktopRuntimeTelemetry.updatedAt = new Date().toISOString();
    this.recomputeDerivedState();
    return this.state.watchdogStatus;
  }

  public triggerSafeguardDrill(drill: 'fragmented_utxos' | 'low_peers' | 'clock_drift'): void {
    if (drill === 'fragmented_utxos') {
      this.safeguards.simulateFragmentedUtxos();
    } else if (drill === 'low_peers') {
      this.safeguards.simulateLowPeers();
    } else if (drill === 'clock_drift') {
      this.safeguards.simulateClockDriftExceeded();
    }
    this.recomputeDerivedState();
  }

  /**
   * 1-Click Automated Pre-Flight & Smoke-Test Runner (Simulation Mode ONLY).
   * Rejects execution in Live Mainnet mode (HTTP 409) so live funds and daemons are never touched.
   */
  public async runAutomatedSmokeTest(): Promise<{
    ok: boolean;
    statusCode?: number;
    error?: string;
    report?: SmokeTestReport;
  }> {
    if (this.state.mode !== 'simulation') {
      return {
        ok: false,
        statusCode: 409,
        error:
          'Automated smoke tests are strictly restricted to Simulation Mode so live Mainnet funds and daemons are never touched. Switch to Simulation Mode to run.',
      };
    }

    if (this.smokeTestRunning) {
      return {
        ok: false,
        statusCode: 409,
        error: 'An automated smoke test is already running. Please wait for it to finish.',
      };
    }

    this.smokeTestRunning = true;
    const suiteStart = performance.now();
    const checks: SmokeTestCheckResult[] = [];

    // Snapshot baseline simulation settings so we always restore clean defaults
    const prevInstalledVersion =
      this.configUpdateEngine.getState().coreUpdater.installedVersion || RECOMMENDED_CORE_VERSION;
    const prevLowDiskBrakeEnabled = this.pcResourceGuard.getState().config.lowDiskBrakeEnabled;
    const prevPeerCount = this.state.watchdogStatus.peerCount;

    const recordCheck = async (
      id: string,
      title: string,
      fn: () =>
        | Promise<{ passed: boolean; status?: SmokeTestCheckResult['status']; detail: string }>
        | { passed: boolean; status?: SmokeTestCheckResult['status']; detail: string }
    ): Promise<void> => {
      const t0 = performance.now();
      try {
        const res = await fn();
        const durationMs = Math.max(1, Math.round(performance.now() - t0));
        checks.push({
          id,
          title,
          passed: res.passed,
          status: res.status ?? (res.passed ? 'pass' : 'fail'),
          durationMs,
          detail: res.detail,
        });
      } catch (err) {
        const durationMs = Math.max(1, Math.round(performance.now() - t0));
        checks.push({
          id,
          title,
          passed: false,
          status: 'fail',
          durationMs,
          detail: err instanceof Error ? err.message : 'Unexpected smoke-test error.',
        });
      }
    };

    try {
      // 1. Loopback & Isolated Storage Check
      await recordCheck(
        'loopback-isolated-storage',
        'Loopback (127.0.0.1) & Isolated Storage Check',
        () => {
          const iso = this.userDataStore.getStorageIsolationInfo();
          const nodeBind = this.state.sharedNodeDaemon.rpcBindAddress;
          const walletBind = this.state.sharedNodeDaemon.walletRpcBindAddress;
          const loopbackOk =
            this.state.watchdogStatus.loopbackBound === '127.0.0.1' &&
            /^127\.0\.0\.1:\d{1,5}$/.test(nodeBind) &&
            /^127\.0\.0\.1:\d{1,5}$/.test(walletBind);
          const passed = iso.isStrictlyOutsideAppDir && loopbackOk;
          return {
            passed,
            detail: passed
              ? `User data isolated outside app directory (${iso.windowsDisplayPath}) and local RPC strictly bound to ${nodeBind} / ${walletBind}.`
              : `Storage isolation (${iso.isStrictlyOutsideAppDir}) or 127.0.0.1 loopback binding (${nodeBind} / ${walletBind}) check failed.`,
          };
        }
      );

      // 2. Zero-Personal-Data Shareability Scan
      await recordCheck(
        'zero-personal-data-scan',
        'Zero-Personal-Data Shareability Scan',
        () => {
          const report = this.runShareabilityCheck();
          const failedItems = report.checks.filter((c) => !c.passed);
          const failedSummary = failedItems
            .map((c) => `${c.label}${c.offendingPaths?.length ? ` [${c.offendingPaths.join(', ')}]` : ''}`)
            .join('; ');
          return {
            passed: report.clean === true,
            detail: report.clean
              ? `Scanned ${report.scannedFileCount} project files — 0 .mlvault, .env, wallet DBs, RPC cookies, or hardcoded personal addresses found.`
              : `Shareability scan flagged: ${failedSummary}.`,
          };
        }
      );

      // 3. Local Vault Cryptographic Integrity Check
      await recordCheck(
        'vault-crypto-integrity',
        'Local Vault Cryptographic Integrity Check',
        () => {
          const report = this.runVaultIntegrityCheck();
          const failedItems = report.checks.filter((c) => !c.passed).map((c) => c.label);
          return {
            passed: report.verified === true,
            detail: report.verified
              ? `All ${report.checks.length} cryptographic checks verified (AES-256-GCM authTag, SHA-256 ${report.vaultChecksumShort}…, zero plaintext on disk).`
              : `Vault integrity failed: ${failedItems.join('; ')}.`,
          };
        }
      );

      // 4. Watchdog Resilience Drills (windows_reboot & vpn_drop)
      await recordCheck(
        'watchdog-resilience-drills',
        'Watchdog Resilience Drills (Windows Reboot & Any-VPN Drop)',
        () => {
          this.triggerResilienceDrill('windows_reboot');
          const rebootEntered = this.state.watchdogStatus.pcWatchdogState === 'recovering';

          this.triggerResilienceDrill('vpn_drop');
          const vpnEntered =
            this.state.watchdogStatus.vpnLinkState === 'reconnecting' &&
            this.state.watchdogStatus.loopbackBound === '127.0.0.1' &&
            this.state.watchdogStatus.indexerBackoffSeconds > 0;

          // Cancel pending 4.5s drill timers and confirm clean recovery transition
          if (this.recoveryTimer !== null) {
            clearTimeout(this.recoveryTimer);
            this.recoveryTimer = null;
          }
          if (this.vpnRecoveryTimer !== null) {
            clearTimeout(this.vpnRecoveryTimer);
            this.vpnRecoveryTimer = null;
          }
          this.activeWatchdogSimDrill = { reboot: false, vpn: false };
          const recoveredAt = new Date().toISOString();
          this.state.watchdogStatus.peerCount = Math.max(14, prevPeerCount);
          this.state.watchdogStatus.indexerBackoffSeconds = 0;
          this.state.watchdogStatus.lastRebootRecoveryAt = recoveredAt;
          this.state.watchdogStatus.lastVpnRecoveryAt = recoveredAt;
          this.syncWatchdogDerivedStatus();

          const passed = rebootEntered && vpnEntered;
          return {
            passed,
            detail: passed
              ? 'Verified windows_reboot recovery transition and vendor-neutral vpn_drop loopback preservation (127.0.0.1 uninterrupted + 4s backoff), then restored healthy watchdog status.'
              : `Resilience drill mismatch (windows_reboot=${rebootEntered}, vpn_drop=${vpnEntered}).`,
          };
        }
      );

      // 5. Config-Sync & Hard-Fork Drills (port_conflict, indexer_failover, mandatory_hard_fork)
      await recordCheck(
        'config-sync-hard-fork-drills',
        'Config-Sync & Hard-Fork Drills (Port Conflict, Indexer Failover, Hard Fork)',
        async () => {
          await this.configUpdateEngine.triggerScenarioDrill('port_conflict');
          const afterPort = this.configUpdateEngine.getState();
          const portOk =
            afterPort.nodeRpc.host === '127.0.0.1' &&
            afterPort.walletRpc.host === '127.0.0.1' &&
            afterPort.nodeRpc.port !== afterPort.walletRpc.port;

          await this.configUpdateEngine.triggerScenarioDrill('indexer_failover');
          const afterIndexer = this.configUpdateEngine.getState();
          const indexerOk = afterIndexer.indexer.status === 'failover_local_rpc';

          await this.configUpdateEngine.triggerScenarioDrill('mandatory_hard_fork');
          const afterFork = this.configUpdateEngine.getState();
          const forkOk =
            afterFork.coreUpdater.status === 'mandatory_hard_fork' &&
            afterFork.coreUpdater.forkBlockHeight === MAINNET_V150_UPGRADE_BLOCK_HEIGHT;

          const passed = portOk && indexerOk && forkOk;
          return {
            passed,
            detail: passed
              ? `Verified 127.0.0.1 port-conflict auto-rebind (${afterPort.nodeRpc.port}/${afterPort.walletRpc.port}), local RPC indexer failover, and mandatory hard-fork alert (Block #${MAINNET_V150_UPGRADE_BLOCK_HEIGHT.toLocaleString()}).`
              : `Config-sync drill failure (port_conflict=${portOk}, indexer_failover=${indexerOk}, mandatory_hard_fork=${forkOk}).`,
          };
        }
      );

      // 6. Core Update & Auto-Rollback Drills (routine_core_swap, failed_health_rollback, staged_sha_mismatch)
      await recordCheck(
        'core-update-rollback-drills',
        'Core Update & Auto-Rollback Drills (Swap, Health Rollback, SHA-256 Mismatch)',
        () => {
          this.fullStackUpdateEngine.triggerDrill('routine_core_swap');
          const afterSwap = this.fullStackUpdateEngine.getState().coreBinaryUpdate;
          const swapOk =
            afterSwap.phase !== 'idle_up_to_date' && afterSwap.stagedVersion !== null;
          if (!swapOk) {
            console.warn('[SmokeTest] routine_core_swap state:', {
              phase: afterSwap.phase,
              stagedVersion: afterSwap.stagedVersion,
              installedVersion: afterSwap.installedVersion,
            });
          }

          this.fullStackUpdateEngine.triggerDrill('failed_health_rollback');
          const afterFailInit = this.fullStackUpdateEngine.getState().coreBinaryUpdate;
          const rollbackArmed = afterFailInit.stagedVersion === 'v1.5.2';
          this.fullStackUpdateEngine.performRollbackToPrevious(
            'Automated smoke test: verified instant rollback to previous verified binary.'
          );
          const afterRollback = this.fullStackUpdateEngine.getState().coreBinaryUpdate;
          const rollbackOk =
            rollbackArmed &&
            afterRollback.phase === 'health_timeout_rollback' &&
            afterRollback.lastRollbackReason !== null;

          this.fullStackUpdateEngine.triggerDrill('staged_sha_mismatch');
          const afterSha = this.fullStackUpdateEngine.getState().coreBinaryUpdate;
          const shaOk =
            afterSha.phase === 'rejected_sha256_mismatch' && afterSha.sha256Verified === false;

          if (!rollbackOk || !shaOk) {
            console.warn('[SmokeTest] rollback/sha state:', {
              rollbackArmed,
              failInitStaged: afterFailInit.stagedVersion,
              rollbackPhase: afterRollback.phase,
              rollbackReason: afterRollback.lastRollbackReason,
              shaPhase: afterSha.phase,
              sha256Verified: afterSha.sha256Verified,
            });
          }
          const passed = swapOk && rollbackOk && shaOk;
          return {
            passed,
            detail: passed
              ? 'Verified routine core swap staging, failed-health automatic rollback restoration, and staged SHA-256 mismatch rejection without touching live binaries.'
              : `Update drill failure (routine_core_swap=${swapOk}, failed_health_rollback=${rollbackOk}, staged_sha_mismatch=${shaOk}).`,
          };
        }
      );

      // 7. Safeguard Drills (fragmented_utxos, low_peers, clock_drift) & PC Resource Guard Low-Disk Brake
      await recordCheck(
        'safeguards-and-resource-guard',
        'Safeguard Drills (UTXO, Low Peers, Clock Drift) & Low-Disk Brake',
        async () => {
          const beforeUtxoRuns =
            this.safeguards.getState().utxoConsolidation.totalConsolidationsRun;
          this.triggerSafeguardDrill('fragmented_utxos');
          const afterFrag = this.safeguards.getState().utxoConsolidation;
          let utxoOk =
            afterFrag.totalConsolidationsRun > beforeUtxoRuns ||
            afterFrag.spendableSmallUtxoCount >= afterFrag.fragmentThresholdCount;
          if (afterFrag.spendableSmallUtxoCount >= 2) {
            const merged = this.triggerUtxoConsolidation();
            utxoOk = utxoOk && merged.ok;
          }

          this.triggerSafeguardDrill('low_peers');
          const lowPeersAlerted =
            this.safeguards.getState().peerFirewall.peerWarningActive === true;
          await this.verifyPeerFirewallNow();
          const peersRecovered =
            this.safeguards.getState().peerFirewall.peerWarningActive === false;
          const peersOk = lowPeersAlerted && peersRecovered;

          this.triggerSafeguardDrill('clock_drift');
          const clockDriftAlerted =
            this.safeguards.getState().clockDrift.alertActive === true;

          // Ensure low-disk brake is enabled for the drill, verify trigger, then restore
          if (!prevLowDiskBrakeEnabled) {
            this.pcResourceGuard.updateConfig({ lowDiskBrakeEnabled: true });
          }
          this.pcResourceGuard.triggerDrill('low_disk_emergency_brake');
          const brakeTriggered =
            this.pcResourceGuard.getState().lowDiskBrake.emergencyBrakeActive === true;
          this.pcResourceGuard.triggerDrill('normal');

          const passed = utxoOk && peersOk && clockDriftAlerted && brakeTriggered;
          return {
            passed,
            detail: passed
              ? 'Verified fragmented UTXO consolidation, <4 low-peer alert & recovery, >2s clock-drift detection, and <5 GB SSD emergency brake engagement.'
              : `Safeguard drill failure (utxo=${utxoOk}, low_peers=${peersOk}, clock_drift=${clockDriftAlerted}, low_disk_brake=${brakeTriggered}).`,
          };
        }
      );

      // 8. Mainnet Gate Readiness Check
      await recordCheck(
        'mainnet-gate-readiness',
        'Mainnet Gate Readiness Check (Addresses, .mlvault Backup & Spot-Check)',
        () => {
          const mainValid = validateMintlayerAddress(
            this.state.vault.mainWalletDepositAddress,
            ['mtc']
          ).valid;
          const coldValid = validateMintlayerAddress(
            this.state.vault.coldDecommissionAddress,
            ['mtc']
          ).valid;
          const backupExported = this.state.vault.backupExported;
          const spotChecked = this.state.vault.spotCheckVerified;

          const pending: string[] = [];
          if (!mainValid) pending.push('Main Wallet mtc1... address');
          if (!coldValid) pending.push('Cold Decommission mtc1... address');
          if (!backupExported) pending.push('.mlvault encrypted backup export');
          if (!spotChecked) pending.push('2-word + SHA-256 spot-check gate');

          const mainnetReady = pending.length === 0;
          return {
            passed: mainnetReady,
            status: mainnetReady ? 'pass' : 'awaiting_user',
            detail: mainnetReady
              ? 'All Mainnet launch gates are complete: Main Wallet & Cold Decommission Bech32m addresses validated, .mlvault backup exported, and 2-word + SHA-256 spot-check passed.'
              : `Safe Mainnet lock active — awaiting operator input in Wallets & Keys Vault: ${pending.join(', ')}.`,
          };
        }
      );
    } finally {
      // Restore clean Simulation Mode defaults so no drill timers or synthetic warnings linger
      if (this.recoveryTimer !== null) {
        clearTimeout(this.recoveryTimer);
        this.recoveryTimer = null;
      }
      if (this.vpnRecoveryTimer !== null) {
        clearTimeout(this.vpnRecoveryTimer);
        this.vpnRecoveryTimer = null;
      }
      this.activeWatchdogSimDrill = { reboot: false, vpn: false };
      this.state.watchdogStatus.peerCount = Math.max(14, prevPeerCount);
      this.state.watchdogStatus.indexerBackoffSeconds = 0;
      this.syncWatchdogDerivedStatus();

      await this.configUpdateEngine.resetSimulationDrillState(prevInstalledVersion);
      this.fullStackUpdateEngine.resetSimulationDrillState(prevInstalledVersion);
      this.safeguards.resetSimulationDrills();
      this.pcResourceGuard.updateConfig({ lowDiskBrakeEnabled: prevLowDiskBrakeEnabled });
      this.pcResourceGuard.triggerDrill('normal');
      this.recomputeDerivedState();
      this.smokeTestRunning = false;
    }

    const totalDurationMs = Math.max(1, Math.round(performance.now() - suiteStart));
    const passedCount = checks.filter((c) => c.status === 'pass').length;
    const awaitingUserCount = checks.filter((c) => c.status === 'awaiting_user').length;
    const failedCount = checks.filter((c) => c.status === 'fail').length;
    const mainnetGateCheck = checks.find((c) => c.id === 'mainnet-gate-readiness');
    const mainnetReady = Boolean(mainnetGateCheck?.passed);

    const summary =
      failedCount === 0
        ? mainnetReady
          ? `All ${checks.length}/${checks.length} automated smoke tests and Mainnet readiness gates passed (${totalDurationMs} ms). Simulation defaults restored cleanly.`
          : `All ${passedCount} automated system checks passed (${totalDurationMs} ms). Mainnet launch gate safely awaiting user wallet/backup setup; Simulation defaults restored.`
        : `${failedCount} of ${checks.length} automated smoke checks failed (${passedCount} passed, ${awaitingUserCount} awaiting user). Inspect check details below.`;

    const report: SmokeTestReport = {
      ok: failedCount === 0,
      ranAt: new Date().toISOString(),
      totalDurationMs,
      mode: this.state.mode,
      passedCount,
      awaitingUserCount,
      failedCount,
      totalCount: checks.length,
      mainnetReady,
      summary,
      checks,
    };

    this.state.lastSmokeTestReport = report;
    this.appendLog(
      'watchdog',
      failedCount === 0
        ? `1-Click Pre-Flight & Smoke-Test Passed (${passedCount} passed${awaitingUserCount > 0 ? `, ${awaitingUserCount} awaiting user` : ''} · ${totalDurationMs} ms)`
        : `1-Click Pre-Flight & Smoke-Test Completed with ${failedCount} Failure(s)`,
      summary,
      failedCount === 0 ? 'success' : 'warning'
    );

    return { ok: true, report };
  }
}
