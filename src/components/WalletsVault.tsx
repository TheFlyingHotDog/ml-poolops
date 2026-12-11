import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileCheck2,
  FolderLock,
  FolderOpen,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Upload,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  api,
  checkBackupGuardNow,
  type CompanionPairingInfo,
  computeBrowserSha256,
  createBackupConfigSnapshotNow,
  downloadTextFile,
  formatMl,
  formatUsd,
  updateBackupGuardConfig,
} from '../lib/api';
import {
  clearClipboardSafe,
  readClipboardSafe,
  writeClipboardTextSafe,
} from '../lib/clipboard';
import { encodeBech32m, validateMintlayerAddress } from '../shared/bech32';
import { formatAddressPreviewEnds, type SafePasteKind } from '../shared/clipboardSecurity';
import type {
  BackupGuardConfig,
  BackupGuardStatus,
  OrchestratorState,
  PoolLifecycleState,
  VaultBundleVerificationResult,
} from '../shared/types';
import { NoviceTerm } from './NoviceTerm';

interface WalletsVaultProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onStateChange: (next: OrchestratorState) => void;
}

const ATOMS_PER_ML = 100_000_000_000n;
const MAX_SAFE_DECOMM_FEE_ATOMS = 10n * ATOMS_PER_ML;
const MAX_SAFE_DECOMM_LOCK_BLOCKS = 14_400n;

export interface DecodedColdDecommOutputInfo {
  outputType: 'Transfer' | 'LockThenTransfer';
  amountAtoms: bigint;
  amountMl: string;
  destinationAddress: string;
  destinationKind:
    | 'PublicKeyHash'
    | 'PublicKey'
    | 'ScriptHash'
    | 'ClassicMultisig'
    | 'AnyoneCanSpend';
  timelockKind: 'None' | 'UntilHeight' | 'UntilTime' | 'ForBlockCount' | 'ForSeconds';
  timelockValue: bigint | null;
  timelockSummary: string;
}

export interface DecodedColdDecommSummary {
  ok: boolean;
  kind: 'unsigned_ptx' | 'signed_tx';
  byteLength: number;
  numInputs: number;
  numOutputs: number;
  poolId: string | null;
  stakerBalanceMl: number | null;
  primaryOutput: DecodedColdDecommOutputInfo | null;
  outputs: DecodedColdDecommOutputInfo[];
  totalOutputAtoms: bigint;
  totalOutputMl: string;
  impliedFeeMl: string | null;
  impliedFeeAtoms: bigint | null;
  hasNonEmptyWitness: boolean | null;
  matchesExpectedDestination: boolean | null;
  matchesPendingUnsignedBody: boolean | null;
  txBodyHex: string;
  warnings: string[];
  error?: string;
}

function hexToUint8Array(cleanHex: string): Uint8Array | null {
  if (!cleanHex || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
    return null;
  }
  const out = new Uint8Array(cleanHex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(cleanHex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function uint8ArrayToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function readScaleCompactBytes(
  bytes: Uint8Array,
  offset: number
): { value: bigint; nextOffset: number } | null {
  if (offset < 0 || offset >= bytes.length) return null;
  const first = bytes[offset];
  const mode = first & 0b11;
  if (mode === 0) {
    return { value: BigInt(first >>> 2), nextOffset: offset + 1 };
  }
  if (mode === 1) {
    if (offset + 2 > bytes.length) return null;
    const raw = bytes[offset] | (bytes[offset + 1] << 8);
    return { value: BigInt(raw >>> 2), nextOffset: offset + 2 };
  }
  if (mode === 2) {
    if (offset + 4 > bytes.length) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 4);
    const raw = view.getUint32(0, true);
    return { value: BigInt(raw >>> 2), nextOffset: offset + 4 };
  }
  const byteLen = (first >>> 2) + 4;
  if (byteLen > 32 || offset + 1 + byteLen > bytes.length) return null;
  let val = 0n;
  for (let i = 0; i < byteLen; i += 1) {
    val |= BigInt(bytes[offset + 1 + i]) << BigInt(i * 8);
  }
  return { value: val, nextOffset: offset + 1 + byteLen };
}

function formatAtomsToMl(atoms: bigint, maxDecimals = 6): string {
  const neg = atoms < 0n;
  const abs = neg ? -atoms : atoms;
  const whole = abs / ATOMS_PER_ML;
  const rem = abs % ATOMS_PER_ML;
  const fracFull = rem.toString().padStart(11, '0').slice(0, maxDecimals);
  const fracTrimmed = fracFull.replace(/0+$/, '');
  const prefix = neg ? '-' : '';
  return fracTrimmed ? `${prefix}${whole.toString()}.${fracTrimmed}` : `${prefix}${whole.toString()}`;
}

function formatDecodedTimelock(
  kind: DecodedColdDecommOutputInfo['timelockKind'],
  val: bigint | null
): string {
  if (kind === 'None' || val === null) return 'None (Unlocked Transfer)';
  if (kind === 'ForBlockCount') {
    const blocksNum = Number(val);
    const approxDays = Number.isFinite(blocksNum) ? ((blocksNum * 2) / 1440).toFixed(1) : '?';
    return `ForBlockCount: ${val.toLocaleString()} blocks (~${approxDays} days)`;
  }
  if (kind === 'UntilHeight') return `UntilHeight: block #${val.toLocaleString()}`;
  if (kind === 'UntilTime') return `UntilTime: ${val.toString()} (unix s)`;
  return `ForSeconds: ${val.toLocaleString()}s`;
}

/**
 * Pure Mintlayer SCALE Transaction::V1 / PartiallySignedTransaction::V1 Cold Decommission decoder
 * for browser/Electron WYSIWYS verification (destination address, return amount, timelock, and implied fee).
 */
export function decodeColdDecommissionTxHex(
  rawHex: string,
  context?: {
    poolId?: string | null;
    stakerBalanceMl?: number | null;
    expectedDestinationAddress?: string | null;
    pendingUnsignedHex?: string | null;
  }
): DecodedColdDecommSummary {
  const cleanHex = (rawHex || '').trim().replace(/^0x/i, '');
  const bytes = hexToUint8Array(cleanHex);
  const emptyFail = (error: string): DecodedColdDecommSummary => ({
    ok: false,
    kind: 'signed_tx',
    byteLength: bytes ? bytes.length : 0,
    numInputs: 0,
    numOutputs: 0,
    poolId: context?.poolId ?? null,
    stakerBalanceMl:
      typeof context?.stakerBalanceMl === 'number' && Number.isFinite(context.stakerBalanceMl)
        ? context.stakerBalanceMl
        : null,
    primaryOutput: null,
    outputs: [],
    totalOutputAtoms: 0n,
    totalOutputMl: '0',
    impliedFeeMl: null,
    impliedFeeAtoms: null,
    hasNonEmptyWitness: null,
    matchesExpectedDestination: null,
    matchesPendingUnsignedBody: null,
    txBodyHex: '',
    warnings: [],
    error,
  });

  if (!bytes || bytes.length < 10) {
    return emptyFail('Transaction hex is empty or too short to be a valid Mintlayer transaction.');
  }

  const isUnsignedPtx = bytes[0] === 0x40 && bytes[1] === 0x01;
  const txStart = isUnsignedPtx ? 1 : bytes[0] === 0x01 ? 0 : bytes[1] === 0x01 ? 1 : -1;
  if (txStart < 0) {
    return emptyFail('Unrecognized Mintlayer transaction version tag (expected 0x01 or PTX 0x4001).');
  }

  const parseDestination = (
    start: number
  ): {
    address: string;
    kind: DecodedColdDecommOutputInfo['destinationKind'];
    nextOffset: number;
  } | null => {
    let pos = start;
    if (pos >= bytes.length) return null;
    const tag = bytes[pos++];
    if (tag === 0x00) {
      return { address: 'AnyoneCanSpend', kind: 'AnyoneCanSpend', nextOffset: pos };
    }
    if (tag === 0x01) {
      if (pos + 34 > bytes.length || bytes[pos] !== 0x00) return null;
      const payload = bytes.slice(pos, pos + 34);
      return { address: encodeBech32m('mpkc', payload), kind: 'PublicKey', nextOffset: pos + 34 };
    }
    if (tag === 0x02) {
      if (pos + 20 > bytes.length) return null;
      const payload = new Uint8Array(21);
      payload[0] = 0x00;
      payload.set(bytes.slice(pos, pos + 20), 1);
      return { address: encodeBech32m('mtc', payload), kind: 'PublicKeyHash', nextOffset: pos + 20 };
    }
    if (tag === 0x03) {
      if (pos + 32 > bytes.length) return null;
      const payload = new Uint8Array(33);
      payload[0] = 0x00;
      payload.set(bytes.slice(pos, pos + 32), 1);
      return { address: encodeBech32m('mshc', payload), kind: 'ScriptHash', nextOffset: pos + 32 };
    }
    if (tag === 0x04) {
      if (pos + 20 > bytes.length) return null;
      const payload = new Uint8Array(21);
      payload[0] = 0x00;
      payload.set(bytes.slice(pos, pos + 20), 1);
      return {
        address: encodeBech32m('mmtc', payload),
        kind: 'ClassicMultisig',
        nextOffset: pos + 20,
      };
    }
    return null;
  };

  const parseTimelock = (
    start: number,
    compactLock: boolean
  ): {
    kind: DecodedColdDecommOutputInfo['timelockKind'];
    value: bigint;
    nextOffset: number;
  } | null => {
    let pos = start;
    if (pos >= bytes.length) return null;
    const tag = bytes[pos++];
    const kindMap: Record<number, DecodedColdDecommOutputInfo['timelockKind']> = {
      0x00: 'UntilHeight',
      0x01: 'UntilTime',
      0x02: 'ForBlockCount',
      0x03: 'ForSeconds',
    };
    const kind = kindMap[tag];
    if (!kind) return null;
    if (compactLock) {
      const val = readScaleCompactBytes(bytes, pos);
      if (!val) return null;
      return { kind, value: val.value, nextOffset: val.nextOffset };
    }
    if (pos + 8 > bytes.length) return null;
    let val = 0n;
    for (let i = 0; i < 8; i += 1) {
      val |= BigInt(bytes[pos + i]) << BigInt(i * 8);
    }
    return { kind, value: val, nextOffset: pos + 8 };
  };

  const tryDecode = (
    flagsCompact: boolean,
    destBeforeTimelock: boolean,
    timelockCompact: boolean
  ): {
    numInputs: number;
    outputs: DecodedColdDecommOutputInfo[];
    txEnd: number;
    hasNonEmptyWitness: boolean | null;
  } | null => {
    let pos = txStart + 1;
    if (flagsCompact) {
      const flags = readScaleCompactBytes(bytes, pos);
      if (!flags) return null;
      pos = flags.nextOffset;
    } else {
      pos += 16;
      if (pos > bytes.length) return null;
    }

    const inCount = readScaleCompactBytes(bytes, pos);
    if (!inCount || inCount.value < 1n || inCount.value > 64n) return null;
    const numInputs = Number(inCount.value);
    pos = inCount.nextOffset;

    for (let i = 0; i < numInputs; i += 1) {
      if (pos >= bytes.length) return null;
      const inputTag = bytes[pos++];
      if (inputTag !== 0x00) return null; // TxInput::Utxo
      if (pos >= bytes.length) return null;
      const sourceTag = bytes[pos++];
      if (sourceTag !== 0x00 && sourceTag !== 0x01) return null;
      pos += 36; // 32B source_id + 4B LE vout
      if (pos > bytes.length) return null;
    }

    const outCount = readScaleCompactBytes(bytes, pos);
    if (!outCount || outCount.value < 1n || outCount.value > 64n) return null;
    const numOutputs = Number(outCount.value);
    pos = outCount.nextOffset;

    const outputs: DecodedColdDecommOutputInfo[] = [];
    for (let j = 0; j < numOutputs; j += 1) {
      if (pos >= bytes.length) return null;
      const outTag = bytes[pos++];
      if (outTag !== 0x00 && outTag !== 0x01) return null;
      if (pos >= bytes.length) return null;
      const valTag = bytes[pos++];
      let amountAtoms = 0n;
      if (valTag === 0x00) {
        const amt = readScaleCompactBytes(bytes, pos);
        if (!amt) return null;
        amountAtoms = amt.value;
        pos = amt.nextOffset;
      } else if (valTag === 0x02) {
        pos += 32;
        const amt = readScaleCompactBytes(bytes, pos);
        if (!amt) return null;
        amountAtoms = amt.value;
        pos = amt.nextOffset;
      } else {
        return null;
      }

      if (outTag === 0x00) {
        const dest = parseDestination(pos);
        if (!dest) return null;
        pos = dest.nextOffset;
        outputs.push({
          outputType: 'Transfer',
          amountAtoms,
          amountMl: formatAtomsToMl(amountAtoms),
          destinationAddress: dest.address,
          destinationKind: dest.kind,
          timelockKind: 'None',
          timelockValue: null,
          timelockSummary: formatDecodedTimelock('None', null),
        });
      } else if (destBeforeTimelock) {
        const dest = parseDestination(pos);
        if (!dest) return null;
        const lock = parseTimelock(dest.nextOffset, timelockCompact);
        if (!lock) return null;
        pos = lock.nextOffset;
        outputs.push({
          outputType: 'LockThenTransfer',
          amountAtoms,
          amountMl: formatAtomsToMl(amountAtoms),
          destinationAddress: dest.address,
          destinationKind: dest.kind,
          timelockKind: lock.kind,
          timelockValue: lock.value,
          timelockSummary: formatDecodedTimelock(lock.kind, lock.value),
        });
      } else {
        const lock = parseTimelock(pos, timelockCompact);
        if (!lock) return null;
        const dest = parseDestination(lock.nextOffset);
        if (!dest) return null;
        pos = dest.nextOffset;
        outputs.push({
          outputType: 'LockThenTransfer',
          amountAtoms,
          amountMl: formatAtomsToMl(amountAtoms),
          destinationAddress: dest.address,
          destinationKind: dest.kind,
          timelockKind: lock.kind,
          timelockValue: lock.value,
          timelockSummary: formatDecodedTimelock(lock.kind, lock.value),
        });
      }
    }

    const txEnd = pos;
    const witCount = readScaleCompactBytes(bytes, txEnd);
    if (!witCount || Number(witCount.value) !== numInputs) return null;

    if (isUnsignedPtx) {
      const afterWit = witCount.nextOffset + numInputs;
      if (afterWit > bytes.length) return null;
      for (let k = 0; k < numInputs; k += 1) {
        if (bytes[witCount.nextOffset + k] !== 0x00) return null;
      }
      return { numInputs, outputs, txEnd, hasNonEmptyWitness: false };
    }

    // Signed transaction: witness bytes follow Compact(numInputs)
    const witPayload = bytes.subarray(witCount.nextOffset);
    const isEmptyUnsignedWitness =
      witPayload.length === numInputs && witPayload.every((b) => b === 0x00);
    const hasNonEmptyWitness = witPayload.length > 2 && !isEmptyUnsignedWitness;
    return { numInputs, outputs, txEnd, hasNonEmptyWitness };
  };

  const variants: Array<[boolean, boolean, boolean]> = [
    [true, true, true],
    [true, false, true],
    [true, true, false],
    [true, false, false],
    [false, true, true],
    [false, false, true],
  ];

  let decoded: ReturnType<typeof tryDecode> = null;
  for (const [fc, dbt, tc] of variants) {
    decoded = tryDecode(fc, dbt, tc);
    if (decoded) break;
  }

  if (!decoded) {
    return emptyFail('Could not parse SCALE Transaction::V1 outputs from this hex payload.');
  }

  const txBodyHex = uint8ArrayToHex(bytes.subarray(txStart, decoded.txEnd));
  const totalOutputAtoms = decoded.outputs.reduce((acc, o) => acc + o.amountAtoms, 0n);
  const primaryOutput = decoded.outputs[0] ?? null;

  const stakerBalanceMl =
    typeof context?.stakerBalanceMl === 'number' && Number.isFinite(context.stakerBalanceMl) && context.stakerBalanceMl > 0
      ? context.stakerBalanceMl
      : null;
  let impliedFeeAtoms: bigint | null = null;
  let impliedFeeMl: string | null = null;
  if (stakerBalanceMl !== null) {
    const stakerAtoms = BigInt(Math.round(stakerBalanceMl * 1_000_000)) * 100_000n;
    impliedFeeAtoms = stakerAtoms - totalOutputAtoms;
    impliedFeeMl = formatAtomsToMl(impliedFeeAtoms, 6);
  }

  const expectedDest = (context?.expectedDestinationAddress || '').trim().toLowerCase();
  const matchesExpectedDestination =
    expectedDest && primaryOutput
      ? primaryOutput.destinationAddress.toLowerCase() === expectedDest &&
        decoded.outputs.every((o) => o.destinationAddress.toLowerCase() === expectedDest)
      : null;

  let matchesPendingUnsignedBody: boolean | null = null;
  if (!isUnsignedPtx && context?.pendingUnsignedHex) {
    const pendingDecoded = decodeColdDecommissionTxHex(context.pendingUnsignedHex);
    if (pendingDecoded.ok && pendingDecoded.txBodyHex) {
      matchesPendingUnsignedBody = pendingDecoded.txBodyHex === txBodyHex;
    }
  }

  const warnings: string[] = [];
  if (decoded.numInputs !== 1) {
    warnings.push(`Expected exactly 1 stake pool input, found ${decoded.numInputs}.`);
  }
  if (decoded.outputs.length !== 1) {
    warnings.push(`Expected 1 LockThenTransfer output, found ${decoded.outputs.length}.`);
  }
  if (primaryOutput && primaryOutput.outputType !== 'LockThenTransfer') {
    warnings.push('Output is not LockThenTransfer — verify carefully before proceeding.');
  }
  if (
    primaryOutput &&
    (primaryOutput.timelockKind !== 'ForBlockCount' ||
      primaryOutput.timelockValue === null ||
      primaryOutput.timelockValue <= 0n ||
      primaryOutput.timelockValue > MAX_SAFE_DECOMM_LOCK_BLOCKS)
  ) {
    warnings.push(`Unexpected timelock (${primaryOutput.timelockSummary}) — expected ForBlockCount (~7,200 blocks).`);
  }
  if (matchesExpectedDestination === false) {
    warnings.push('Decoded destination does NOT match the anchored Cold Decommission Vault address!');
  }
  if (matchesPendingUnsignedBody === false) {
    warnings.push('Signed transaction body does NOT match the pending unsigned Cold Decommission PTX!');
  }
  if (!isUnsignedPtx && decoded.hasNonEmptyWitness === false) {
    warnings.push('Signed transaction appears to be missing a non-empty Cold Vault witness signature.');
  }
  if (impliedFeeAtoms !== null) {
    if (impliedFeeAtoms < 0n) {
      warnings.push('Decoded output exceeds local cached staker balance — refresh on-chain pool sync before broadcasting.');
    } else if (impliedFeeAtoms > MAX_SAFE_DECOMM_FEE_ATOMS) {
      warnings.push(`High implied fee (${impliedFeeMl} ML > 10 ML safety ceiling) — verify before broadcasting!`);
    }
  }

  return {
    ok: true,
    kind: isUnsignedPtx ? 'unsigned_ptx' : 'signed_tx',
    byteLength: bytes.length,
    numInputs: decoded.numInputs,
    numOutputs: decoded.outputs.length,
    poolId: context?.poolId ?? null,
    stakerBalanceMl,
    primaryOutput,
    outputs: decoded.outputs,
    totalOutputAtoms,
    totalOutputMl: formatAtomsToMl(totalOutputAtoms),
    impliedFeeMl,
    impliedFeeAtoms,
    hasNonEmptyWitness: decoded.hasNonEmptyWitness,
    matchesExpectedDestination,
    matchesPendingUnsignedBody,
    txBodyHex,
    warnings,
  };
}

function generateStrongPassphrase(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*';
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 5).join('')}-${chars.slice(5, 10).join('')}-${chars.slice(10, 15).join('')}-${chars.slice(15, 20).join('')}`;
}

const DEFAULT_BACKUP_GUARD_STATUS: BackupGuardStatus = {
  config: {
    scheduledIntegrityCheckEnabled: true,
    integrityCheckIntervalDays: 7,
    configSnapshotsEnabled: true,
    maxConfigSnapshots: 5,
    cloudSyncScanEnabled: true,
  },
  backupDrifted: false,
  driftReasons: [],
  lastBackupMeta: null,
  currentPoolCount: 0,
  currentColdAddressHash: '',
  lastScheduledIntegrityCheckAt: null,
  nextScheduledIntegrityCheckAt: null,
  lastIntegrityOk: null,
  lastIntegrityDetail: 'No scheduled vault integrity check has run yet.',
  configSnapshots: [],
  lastSnapshotAt: null,
  exposedBackupFiles: [],
  lastCloudScanAt: null,
  cloudScanError: null,
  summary:
    'Click Run Backup & Cloud Scan Now to check backup drift, vault integrity, and cloud-synced folder exposure.',
};

function formatCompactBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function formatPoolStatusLabel(status: PoolLifecycleState): {
  label: string;
  tone: string;
} {
  switch (status) {
    case 'CREATING_POOL':
      return { label: 'Confirming (Mempool)', tone: 'border-sky-500/40 bg-sky-500/10 text-sky-300' };
    case 'STAKING_ACTIVE':
      return { label: 'Staking Active', tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' };
    case 'OVERSATURATED_HOLD':
      return { label: 'Oversaturated Hold', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-300' };
    case 'PAUSED_MAINTENANCE':
      return { label: 'Paused', tone: 'border-slate-600 bg-slate-800 text-slate-300' };
    case 'DECOMMISSIONING':
      return { label: 'Awaiting Cold QR Sign', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-300' };
    case 'UNBONDING_LOCK':
      return { label: 'Unbonding Lock', tone: 'border-orange-500/40 bg-orange-500/10 text-orange-300' };
    case 'SWEPT_COMPLETE':
      return { label: 'Swept Complete', tone: 'border-slate-700 bg-slate-900 text-slate-400' };
    default:
      return { label: status.replace(/_/g, ' '), tone: 'border-sky-500/40 bg-sky-500/10 text-sky-300' };
  }
}

export function WalletsVault({ state, noviceMode, onStateChange }: WalletsVaultProps) {
  const [mainAddr, setMainAddr] = useState(state.vault.mainWalletDepositAddress);
  const [coldAddr, setColdAddr] = useState(state.vault.coldDecommissionAddress);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [pastedKey, setPastedKey] = useState<string | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMsg, setSyncMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [decommPoolId, setDecommPoolId] = useState('');
  const [unsignedHex, setUnsignedHex] = useState('');
  const [decommDeepLinkUri, setDecommDeepLinkUri] = useState('');
  const [decommQrDataUrl, setDecommQrDataUrl] = useState<string | null>(null);
  const [signedHex, setSignedHex] = useState('');
  const [decommBusy, setDecommBusy] = useState(false);
  const [decommMsg, setDecommMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [confirmBroadcastTx, setConfirmBroadcastTx] = useState<{
    signedHex: string;
    byteLength: number;
    poolId: string;
    decoded: DecodedColdDecommSummary;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);

  const runVaultMutation = async <T,>(
    key: string,
    fn: () => Promise<T>
  ): Promise<T | undefined> => {
    if (busyActionRef.current !== null) return undefined;
    busyActionRef.current = key;
    setBusyAction(key);
    try {
      return await fn();
    } finally {
      busyActionRef.current = null;
      setBusyAction(null);
    }
  };
  const [savingAddrs, setSavingAddrs] = useState(false);
  const [confirmSaveMainnetAddrs, setConfirmSaveMainnetAddrs] = useState(false);
  const [confirmLockWallet, setConfirmLockWallet] = useState(false);
  const [confirmUnencryptedWallet, setConfirmUnencryptedWallet] = useState<'create' | 'recover' | null>(null);
  const [confirmRegenerateLocalVault, setConfirmRegenerateLocalVault] = useState(false);
  const [vaultActionMsg, setVaultActionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [integrityError, setIntegrityError] = useState<string | null>(null);
  const hadPendingDecommRef = useRef(false);
  const [companionBaseUrl, setCompanionBaseUrl] = useState('');
  const [companionPairing, setCompanionPairing] = useState<CompanionPairingInfo | null>(null);
  const [companionBusy, setCompanionBusy] = useState(false);
  const [companionMsg, setCompanionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [pairCodeNowMs, setPairCodeNowMs] = useState<number>(() => Date.now());

  // Live 127.0.0.1 wallet-rpc-daemon Hot Wallet Manager state
  const [daemonBusy, setDaemonBusy] = useState(false);
  const [daemonMsg, setDaemonMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [daemonPassword, setDaemonPassword] = useState('');
  const [daemonRecoverSeed, setDaemonRecoverSeed] = useState('');
  const [showDaemonRecoverBox, setShowDaemonRecoverBox] = useState(false);
  const [oneTimeDaemonSeed, setOneTimeDaemonSeed] = useState<string | null>(null);
  const [oneTimeDaemonSeedChecksum, setOneTimeDaemonSeedChecksum] = useState<string | null>(null);
  const [oneTimeSeedSecondsLeft, setOneTimeSeedSecondsLeft] = useState(0);
  const [daemonSeedClipStatus, setDaemonSeedClipStatus] = useState<{
    verifiedSha256: string;
    secondsLeft: number;
  } | null>(null);
  const [showAllDaemonAddresses, setShowAllDaemonAddresses] = useState(false);
  const [confirmPurgeDaemonSeed, setConfirmPurgeDaemonSeed] = useState(false);
  const oneTimeSeedTimerRef = useRef<number | null>(null);
  const daemonClipTimerRef = useRef<number | null>(null);

  const loadCompanionPairing = async (baseOverride?: string) => {
    setCompanionBusy(true);
    try {
      const targetUrl = (baseOverride ?? companionBaseUrl).trim();
      const info = await api.getCompanionPairing(targetUrl || undefined);
      setCompanionPairing(info);
      if (!targetUrl && info.defaultBaseUrl) {
        setCompanionBaseUrl(info.defaultBaseUrl);
      }
    } catch (err) {
      setCompanionMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Unable to load companion pairing info.',
      });
    } finally {
      setCompanionBusy(false);
    }
  };

  useEffect(() => {
    void loadCompanionPairing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!companionPairing?.pairCodeExpiresAtMs) return;
    const t = window.setInterval(() => setPairCodeNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [companionPairing?.pairCodeExpiresAtMs]);

  const handleSyncOnChain = () =>
    runVaultMutation('sync_on_chain', async () => {
      setSyncBusy(true);
      setSyncMsg(null);
      try {
        const res = await api.syncMainnetWalletRpc();
        if (res.state) onStateChange(res.state);
        setSyncMsg({ type: 'ok', text: res.message || 'Synced on-chain pools from wallet-rpc-daemon.' });
      } catch (err) {
        setSyncMsg({ type: 'err', text: err instanceof Error ? err.message : 'Sync failed.' });
      } finally {
        setSyncBusy(false);
      }
    });

  const handleGenerateColdDecomm = () =>
    runVaultMutation('generate_cold_decomm', async () => {
      const targetPool = decommPoolId.trim() || state.poolWalletRegistry.pools[0]?.poolAddress || '';
      if (!targetPool) {
        setDecommMsg({ type: 'err', text: 'Select or enter a Pool ID (mpool1...) first.' });
        return;
      }
      const savedCold = (state.vault.coldDecommissionAddress || '').trim();
      const savedColdCheck = validateMintlayerAddress(savedCold, ['mtc']);
      if (!savedCold || !savedColdCheck.valid) {
        setDecommMsg({
          type: 'err',
          text: 'Save a valid Mainnet Cold Decommission address (mtc1…) in External Destination Addresses above before generating a cold decommission request.',
        });
        return;
      }
      const unsavedColdDiffers = coldAddr.trim() !== savedCold;
      setDecommBusy(true);
      setDecommMsg(null);
      try {
        const res = await api.requestColdDecommissionHex(targetPool, undefined, companionBaseUrl.trim() || undefined);
        setDecommPoolId(targetPool);
        setUnsignedHex(res.unsignedHex || '');
        setDecommDeepLinkUri(res.deepLinkUri || '');
        setDecommQrDataUrl(res.deepLinkQrDataUrl || null);
        setDecommMsg({
          type: 'ok',
          text: unsavedColdDiffers
            ? `Unsigned decommission hex & QR generated using your SAVED Cold Decommission address (${formatAddressPreviewEnds(savedCold)}). Unsaved edits in the input box were ignored.`
            : `Unsigned decommission hex, Mintlayer AIO deep link & QR generated for ${formatAddressPreviewEnds(savedCold)}.`,
        });
      } catch (err) {
        setDecommMsg({ type: 'err', text: err instanceof Error ? err.message : 'Failed to generate decommission request.' });
      } finally {
        setDecommBusy(false);
      }
    });

  const resolveColdDecommContext = (targetPoolIdRaw: string) => {
    const cleanPoolId = targetPoolIdRaw.trim();
    const matchedPending = pendingDecommList.find((r) => r.poolId === cleanPoolId) ||
      (pendingDecommList.length === 1 ? pendingDecommList[0] : null);
    const resolvedPoolId = cleanPoolId || matchedPending?.poolId || '';
    const matchedPool = state.pools.find(
      (p) => p.poolAddress === resolvedPoolId || p.id === resolvedPoolId
    );
    const stakerBalanceMl = matchedPool
      ? matchedPool.pledgeMl + matchedPool.compoundedPledgeRewardsMl
      : null;
    const expectedDestinationAddress =
      matchedPending?.outputAddress ||
      matchedPool?.coldDecommissionAddress ||
      state.vault.coldDecommissionAddress ||
      null;
    const pendingUnsignedHex = matchedPending?.unsignedHex || unsignedHex || null;
    return {
      poolId: resolvedPoolId || null,
      stakerBalanceMl,
      expectedDestinationAddress,
      pendingUnsignedHex,
    };
  };

  const requestBroadcastConfirmation = () => {
    const cleanHex = signedHex.trim();
    if (!cleanHex) return;
    if (!/^[0-9a-fA-F]+$/.test(cleanHex) || cleanHex.length < 16 || cleanHex.length % 2 !== 0) {
      setDecommMsg({
        type: 'err',
        text: 'Signed transaction must be valid even-length hexadecimal text.',
      });
      return;
    }
    const ctx = resolveColdDecommContext(decommPoolId);
    const decoded = decodeColdDecommissionTxHex(cleanHex, ctx);
    setDecommMsg(null);
    setConfirmBroadcastTx({
      signedHex: cleanHex,
      byteLength: cleanHex.length / 2,
      poolId: ctx.poolId || decommPoolId.trim(),
      decoded,
    });
  };

  const handleBroadcastSigned = (payload?: { signedHex: string; poolId: string }) =>
    runVaultMutation('broadcast_signed_tx', async () => {
      const cleanHex = (payload?.signedHex ?? signedHex).trim();
      const targetPoolId = (payload?.poolId ?? decommPoolId).trim();
      if (!cleanHex) return;
      setDecommBusy(true);
      setDecommMsg(null);
      try {
        await api.broadcastSignedTx(cleanHex, targetPoolId || undefined);
        setSignedHex('');
        setUnsignedHex('');
        setDecommDeepLinkUri('');
        setDecommQrDataUrl(null);
        setConfirmBroadcastTx(null);
        try {
          const fresh = await api.getState();
          onStateChange(fresh);
        } catch {
          // Next state poll will sync if immediate refresh fails
        }
        setDecommMsg({ type: 'ok', text: 'Signed transaction broadcasted to local wallet-rpc-daemon.' });
      } catch (err) {
        setConfirmBroadcastTx(null);
        setDecommMsg({ type: 'err', text: err instanceof Error ? err.message : 'Broadcast failed.' });
      } finally {
        setDecommBusy(false);
      }
    });
  const copyAddress = async (key: string, value: string, sensitive = false) => {
    const trimmed = (value || '').trim();
    if (!trimmed) return;
    try {
      const res = await writeClipboardTextSafe(
        trimmed,
        sensitive ? { sensitive: true, ttlMs: 30_000 } : undefined
      );
      if (!res.ok) {
        setAddrMsg({
          type: 'err',
          text: 'Clipboard write verification failed (possible clipboard tampering detected) — clipboard cleared for safety.',
        });
        return;
      }
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };
  const pasteValue = async (
    key: string,
    kind: SafePasteKind,
    applyValue: (trimmed: string) => void,
    onBlocked?: (reason: string) => void
  ) => {
    try {
      const res = await readClipboardSafe(kind);
      if (!res.ok) {
        if (res.reason && onBlocked) {
          onBlocked(res.reason);
        }
        return;
      }
      applyValue(res.value);
      setPastedKey(key);
      window.setTimeout(() => setPastedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };
  const [addrMsg, setAddrMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [depositAmt, setDepositAmt] = useState(50_000);
  const [depositMsg, setDepositMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const depositTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Encrypted .mlvault Export state
  const [passphrase, setPassphrase] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [includeRecoverySheet, setIncludeRecoverySheet] = useState(false);
  const [ackOfflineStorage, setAckOfflineStorage] = useState(false);
  const [lastExportedBundleJson, setLastExportedBundleJson] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<{
    type: 'ok' | 'err';
    text: string;
    bundleSha256?: string;
  } | null>(null);

  // Quick Vault Integrity & .mlvault Backup File Verification state
  const [verifyingIntegrity, setVerifyingIntegrity] = useState(false);
  const [verifyBundleJson, setVerifyBundleJson] = useState('');
  const [verifyBundleName, setVerifyBundleName] = useState('');
  const [verifyPassphrase, setVerifyPassphrase] = useState('');
  const [verifyingBundle, setVerifyingBundle] = useState(false);
  const [bundleVerifyResult, setBundleVerifyResult] =
    useState<VaultBundleVerificationResult | null>(null);

  // Copy-with-Integrity-Check + 30s Clipboard Auto-Clear + 60s Reveal Auto-Hide state
  const [revealedBackup, setRevealedBackup] = useState<{
    mnemonic: string;
    words: string[];
    checksumSha256: string;
    shortChecksum: string;
  } | null>(null);
  const [revealSecondsLeft, setRevealSecondsLeft] = useState<number>(0);
  const [clipboardStatus, setClipboardStatus] = useState<{
    verifiedSha256: string;
    secondsLeft: number;
  } | null>(null);
  const clipIntervalRef = useRef<number | null>(null);
  const revealIntervalRef = useRef<number | null>(null);

  // 2-Word + Checksum Spot-Check Gate state
  const [wordA, setWordA] = useState('');
  const [wordB, setWordB] = useState('');
  const [checksumPrefix, setChecksumPrefix] = useState('');
  const [spotCheckFeedback, setSpotCheckFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);

  // Tier 2 #13: Backup Hygiene, Drift & Cloud-Sync Guard state
  const [backupGuardBusy, setBackupGuardBusy] = useState<string | null>(null);
  const [backupGuardNotice, setBackupGuardNotice] = useState<{
    text: string;
    tone: 'ok' | 'info' | 'warn' | 'err';
  } | null>(null);
  const backupGuard: BackupGuardStatus = state.backupGuard ?? DEFAULT_BACKUP_GUARD_STATUS;

  const handleToggleBackupGuardConfig = async (
    key: keyof Pick<
      BackupGuardConfig,
      'scheduledIntegrityCheckEnabled' | 'configSnapshotsEnabled' | 'cloudSyncScanEnabled'
    >,
    label: string
  ) => {
    if (backupGuardBusy) return;
    const nextVal = !backupGuard.config[key];
    setBackupGuardBusy(`cfg_${key}`);
    setBackupGuardNotice(null);
    try {
      const next = await updateBackupGuardConfig({ [key]: nextVal });
      onStateChange(next);
      setBackupGuardNotice({
        text: `${label} ${nextVal ? 'enabled' : 'disabled'}.`,
        tone: nextVal ? 'ok' : 'info',
      });
    } catch (err) {
      setBackupGuardNotice({
        text: err instanceof Error ? err.message : `Failed to update ${label}.`,
        tone: 'err',
      });
    } finally {
      setBackupGuardBusy(null);
    }
  };

  const handleRunBackupGuardScan = async () => {
    if (backupGuardBusy) return;
    setBackupGuardBusy('scan');
    setBackupGuardNotice(null);
    try {
      const res = await checkBackupGuardNow();
      onStateChange(res.state);
      const st = res.status;
      const tone: 'ok' | 'info' | 'warn' | 'err' =
        st.lastIntegrityOk === false || st.exposedBackupFiles.length > 0
          ? 'err'
          : st.cloudScanError || st.backupDrifted
            ? 'warn'
            : res.ok && st.lastIntegrityOk === true && !st.cloudScanError
              ? 'ok'
              : 'info';
      setBackupGuardNotice({
        text: st.summary || 'Backup drift, integrity, and cloud-sync scan completed.',
        tone,
      });
    } catch (err) {
      setBackupGuardNotice({
        text: err instanceof Error ? err.message : 'Failed to run backup & cloud-sync scan.',
        tone: 'err',
      });
    } finally {
      setBackupGuardBusy(null);
    }
  };

  const handleCreateConfigSnapshot = async () => {
    if (backupGuardBusy) return;
    setBackupGuardBusy('snapshot');
    setBackupGuardNotice(null);
    try {
      const res = await createBackupConfigSnapshotNow();
      onStateChange(res.state);
      if (res.ok && res.snapshot) {
        setBackupGuardNotice({
          text: `Saved ${res.snapshot.dpapiSealed ? 'DPAPI-sealed ' : ''}config snapshot ${res.snapshot.fileName} (${formatCompactBytes(res.snapshot.sizeBytes)}).`,
          tone: 'ok',
        });
      } else {
        setBackupGuardNotice({
          text: res.status.summary || 'Config snapshot could not be created.',
          tone: 'warn',
        });
      }
    } catch (err) {
      setBackupGuardNotice({
        text: err instanceof Error ? err.message : 'Failed to create encrypted config snapshot.',
        tone: 'err',
      });
    } finally {
      setBackupGuardBusy(null);
    }
  };

  const [regeneratingVault, setRegeneratingVault] = useState(false);
  const [contentProtectionInfo, setContentProtectionInfo] = useState<{
    isDesktop: boolean;
    active: boolean;
    supported: boolean;
  }>(() => {
    const isDesktop = typeof window !== 'undefined' && Boolean(window.mlDesktop?.isElectron);
    const configured = state.hudSecurity?.contentProtectionEnabled ?? true;
    return {
      isDesktop,
      active: isDesktop && configured,
      supported: isDesktop,
    };
  });

  useEffect(() => {
    let mounted = true;
    const desktop = typeof window !== 'undefined' ? window.mlDesktop : undefined;
    if (!desktop?.isElectron) {
      setContentProtectionInfo({ isDesktop: false, active: false, supported: false });
      return;
    }

    const loadHudSecurity = async () => {
      try {
        const sec = desktop.getHudSecurity
          ? await desktop.getHudSecurity()
          : (await desktop.getDesktopStatus())?.hudSecurity;
        if (!mounted || !sec) return;
        setContentProtectionInfo({
          isDesktop: true,
          active: Boolean(sec.contentProtectionEnabled && sec.contentProtectionSupported),
          supported: Boolean(sec.contentProtectionSupported),
        });
      } catch {
        if (!mounted) return;
        setContentProtectionInfo({
          isDesktop: true,
          active: false,
          supported: false,
        });
      }
    };

    void loadHudSecurity();
    return () => {
      mounted = false;
    };
  }, [state.hudSecurity?.contentProtectionEnabled]);

  const mainTrimmed = mainAddr.trim();
  const coldTrimmed = coldAddr.trim();
  const mainValidation = validateMintlayerAddress(mainAddr, (state.mode === 'mainnet' ? ['mtc'] : ['mtc', 'tmt']));
  const coldValidation = validateMintlayerAddress(coldAddr, (state.mode === 'mainnet' ? ['mtc'] : ['mtc', 'tmt']));
  const mainEqualsCold = Boolean(
    mainTrimmed && coldTrimmed && mainTrimmed.toLowerCase() === coldTrimmed.toLowerCase()
  );
  const isLiveRpc = state.poolWalletRegistry.executionMode === 'live_wallet_rpc';

  useEffect(() => {
    setMainAddr(state.vault.mainWalletDepositAddress);
  }, [state.vault.mainWalletDepositAddress]);

  useEffect(() => {
    setColdAddr(state.vault.coldDecommissionAddress);
  }, [state.vault.coldDecommissionAddress]);

  type PendingColdDecommReq = NonNullable<OrchestratorState['pendingColdDecommissionRequest']>;
  const pendingDecommMap = (
    state as OrchestratorState & {
      pendingColdDecommissionRequests?: Record<string, PendingColdDecommReq>;
    }
  ).pendingColdDecommissionRequests;
  const pendingDecommList: PendingColdDecommReq[] = pendingDecommMap
    ? Object.values(pendingDecommMap).filter((req): req is PendingColdDecommReq =>
        Boolean(req && req.unsignedHex)
      )
    : state.pendingColdDecommissionRequest?.unsignedHex
      ? [state.pendingColdDecommissionRequest]
      : [];

  const selectPendingDecommRequest = (req: PendingColdDecommReq) => {
    setDecommPoolId(req.poolId);
    setUnsignedHex(req.unsignedHex);
    setDecommDeepLinkUri(req.deepLinkUri);
    setDecommQrDataUrl(req.deepLinkQrDataUrl);
    setDecommMsg({
      type: 'ok',
      text: `Cold Decommission request ready for ${req.poolLabel} — scan the QR code with Mintlayer AIO Cold Decommission Vault to sign & broadcast.`,
    });
  };

  useEffect(() => {
    if (pendingDecommList.length > 0) {
      hadPendingDecommRef.current = true;
      const matching = pendingDecommList.find((r) => r.poolId === decommPoolId);
      const pending =
        matching ||
        (state.pendingColdDecommissionRequest?.unsignedHex
          ? state.pendingColdDecommissionRequest
          : pendingDecommList[pendingDecommList.length - 1]);
      if (pending && pending.unsignedHex) {
        setDecommPoolId(pending.poolId);
        setUnsignedHex(pending.unsignedHex);
        setDecommDeepLinkUri(pending.deepLinkUri);
        setDecommQrDataUrl(pending.deepLinkQrDataUrl);
        setDecommMsg({
          type: 'ok',
          text: `Cold Decommission request ready for ${pending.poolLabel} — scan the QR code with Mintlayer AIO Cold Decommission Vault to sign & broadcast.`,
        });
      }
    } else if (hadPendingDecommRef.current) {
      hadPendingDecommRef.current = false;
      setUnsignedHex('');
      setDecommDeepLinkUri('');
      setDecommQrDataUrl(null);
      setSignedHex('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.pendingColdDecommissionRequest, pendingDecommMap]);

  const hideDaemonSeed = () => {
    if (oneTimeSeedTimerRef.current) {
      window.clearInterval(oneTimeSeedTimerRef.current);
      oneTimeSeedTimerRef.current = null;
    }
    setOneTimeDaemonSeed(null);
    setOneTimeDaemonSeedChecksum(null);
    setOneTimeSeedSecondsLeft(0);
    setConfirmPurgeDaemonSeed(false);
  };

  const clearDaemonSeedClipboard = () => {
    if (daemonClipTimerRef.current) {
      window.clearInterval(daemonClipTimerRef.current);
      daemonClipTimerRef.current = null;
    }
    setDaemonSeedClipStatus(null);
    void clearClipboardSafe();
  };

  const startOneTimeDaemonSeedCountdown = (mnemonic: string, checksumSha256?: string) => {
    if (oneTimeSeedTimerRef.current) {
      window.clearInterval(oneTimeSeedTimerRef.current);
    }
    setOneTimeDaemonSeed(mnemonic);
    setOneTimeDaemonSeedChecksum(checksumSha256 ?? null);
    setOneTimeSeedSecondsLeft(60);
    setConfirmPurgeDaemonSeed(false);
    oneTimeSeedTimerRef.current = window.setInterval(() => {
      setOneTimeSeedSecondsLeft((prev) => {
        if (prev <= 1) {
          if (oneTimeSeedTimerRef.current) {
            window.clearInterval(oneTimeSeedTimerRef.current);
            oneTimeSeedTimerRef.current = null;
          }
          setOneTimeDaemonSeed(null);
          setOneTimeDaemonSeedChecksum(null);
          setConfirmPurgeDaemonSeed(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const handleProbeDaemonWallet = () =>
    runVaultMutation('probe_daemon_wallet', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.probeLiveDaemonWallet();
        if (res.state) onStateChange(res.state);
        setDaemonMsg(
          res.liveDaemonWallet.walletOpen
            ? {
                type: 'ok',
                text: `Connected to wallet-rpc-daemon · Confirmed spendable: ${res.liveDaemonWallet.confirmedSpendableMl.toLocaleString()} ML.`,
              }
            : {
                type: 'err',
                text: res.error || 'wallet-rpc-daemon reached, but no hot wallet is currently open. Click Create or Open Wallet.',
              }
        );
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Unable to probe wallet-rpc-daemon.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const executeCreateDaemonWallet = () =>
    runVaultMutation('create_daemon_wallet', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      setConfirmUnencryptedWallet(null);
      try {
        const res = await api.createLiveDaemonWallet(daemonPassword.length > 0 ? daemonPassword : undefined);
        if (res.state) onStateChange(res.state);
        setDaemonPassword('');
        if (res.generatedMnemonic) {
          startOneTimeDaemonSeedCountdown(res.generatedMnemonic, res.checksumSha256);
        }
        setDaemonMsg({
          type: 'ok',
          text: `Created live hot wallet in wallet-rpc-daemon (${res.primaryDepositAddress || 'address ready'}). Copy or back up your 24-word recovery phrase below — you can also reveal it again anytime.`,
        });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to create hot wallet in wallet-rpc-daemon.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleCreateDaemonWallet = async () => {
    if (daemonPassword.length > 0 && daemonPassword.length < 8) {
      setDaemonMsg({
        type: 'err',
        text: 'Wallet encryption password must be at least 8 characters (or leave completely blank to create an unencrypted wallet after confirmation).',
      });
      return;
    }
    if (daemonPassword.length === 0) {
      setConfirmUnencryptedWallet('create');
      return;
    }
    await executeCreateDaemonWallet();
  };

  const executeRecoverDaemonWallet = () =>
    runVaultMutation('recover_daemon_wallet', async () => {
      if (!daemonRecoverSeed.trim()) return;
      setDaemonBusy(true);
      setDaemonMsg(null);
      setConfirmUnencryptedWallet(null);
      try {
        const res = await api.recoverLiveDaemonWallet(
          daemonRecoverSeed.trim(),
          daemonPassword.length > 0 ? daemonPassword : undefined
        );
        if (res.state) onStateChange(res.state);
        setDaemonRecoverSeed('');
        setDaemonPassword('');
        setShowDaemonRecoverBox(false);
        setDaemonMsg({
          type: 'ok',
          text: `Recovered hot wallet in wallet-rpc-daemon (${res.primaryDepositAddress || 'address ready'}).`,
        });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to recover hot wallet.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleRecoverDaemonWallet = async () => {
    if (!daemonRecoverSeed.trim()) return;
    if (daemonPassword.length > 0 && daemonPassword.length < 8) {
      setDaemonMsg({
        type: 'err',
        text: 'Wallet encryption password must be at least 8 characters (or leave completely blank to recover an unencrypted wallet after confirmation).',
      });
      return;
    }
    if (daemonPassword.length === 0) {
      setConfirmUnencryptedWallet('recover');
      return;
    }
    await executeRecoverDaemonWallet();
  };

  const handleOpenDaemonWallet = () =>
    runVaultMutation('open_daemon_wallet', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.openLiveDaemonWallet(daemonPassword.length > 0 ? daemonPassword : undefined);
        if (res.state) onStateChange(res.state);
        setDaemonPassword('');
        setDaemonMsg({ type: 'ok', text: 'Opened local wallet-rpc-daemon hot wallet.' });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to open hot wallet.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleUnlockDaemonWallet = () =>
    runVaultMutation('unlock_daemon_wallet', async () => {
      if (daemonPassword.length === 0) {
        setDaemonMsg({ type: 'err', text: 'Enter your wallet-rpc-daemon encryption password to unlock.' });
        return;
      }
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.unlockLiveDaemonWallet(daemonPassword);
        if (res.state) onStateChange(res.state);
        setDaemonPassword('');
        setDaemonMsg({ type: 'ok', text: 'Unlocked wallet-rpc-daemon private keys for live staking & harvesting.' });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to unlock wallet.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleLockDaemonWallet = () =>
    runVaultMutation('lock_daemon_wallet', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      setConfirmLockWallet(false);
      try {
        const res = await api.lockLiveDaemonWallet();
        if (res.state) onStateChange(res.state);
        setDaemonMsg({ type: 'ok', text: 'Locked wallet-rpc-daemon private keys.' });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to lock wallet.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleNewDaemonAddress = () =>
    runVaultMutation('new_daemon_address', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.newLiveDaemonDepositAddress();
        if (res.state) onStateChange(res.state);
        setDaemonMsg({ type: 'ok', text: `Generated fresh PC hot funding address: ${res.address}` });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to generate new deposit address.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleRevealDaemonSeed = async () => {
    if (oneTimeDaemonSeed) {
      hideDaemonSeed();
      return;
    }
    await runVaultMutation('reveal_daemon_seed', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.revealLiveDaemonSeed(daemonPassword.length > 0 ? daemonPassword : undefined);
        if (res.state) onStateChange(res.state);
        setDaemonPassword('');
        if (res.mnemonic) {
          startOneTimeDaemonSeedCountdown(res.mnemonic, res.checksumSha256);
          setDaemonMsg({
            type: 'ok',
            text: `Recovery phrase unlocked and verified (SHA-256 ${res.shortChecksum || ''}…). Auto-hides in 60s.`,
          });
        }
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Unable to reveal hot wallet seed phrase.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });
  };

  const handleCopyDaemonSeed = async () => {
    if (!oneTimeDaemonSeed) return;
    const computed = await computeBrowserSha256(oneTimeDaemonSeed);
    if (oneTimeDaemonSeedChecksum && computed !== oneTimeDaemonSeedChecksum) {
      setDaemonMsg({
        type: 'err',
        text: 'SHA-256 integrity mismatch before clipboard copy. Aborted for safety.',
      });
      return;
    }
    const writeRes = await writeClipboardTextSafe(oneTimeDaemonSeed, {
      sensitive: true,
      ttlMs: 30_000,
    });
    if (!writeRes.ok || (writeRes.readBackSha256 && writeRes.readBackSha256 !== computed)) {
      await clearClipboardSafe();
      setDaemonMsg({
        type: 'err',
        text: 'Clipboard write or read-back SHA-256 check failed — clipboard wiped immediately for safety.',
      });
      return;
    }
    if (daemonClipTimerRef.current) {
      window.clearInterval(daemonClipTimerRef.current);
    }
    setDaemonSeedClipStatus({
      verifiedSha256: computed.slice(0, 12).toUpperCase(),
      secondsLeft: 30,
    });
    daemonClipTimerRef.current = window.setInterval(() => {
      setDaemonSeedClipStatus((prev) => {
        if (!prev || prev.secondsLeft <= 1) {
          if (daemonClipTimerRef.current) {
            window.clearInterval(daemonClipTimerRef.current);
            daemonClipTimerRef.current = null;
          }
          void clearClipboardSafe();
          return null;
        }
        return { ...prev, secondsLeft: prev.secondsLeft - 1 };
      });
    }, 1000);
    setDaemonMsg({
      type: 'ok',
      text: `Hot wallet seed copied with SHA-256 check (${computed.slice(0, 12).toUpperCase()}). Clipboard auto-clears in 30s.`,
    });
  };

  const handleDownloadDaemonRecoveryTxt = async () => {
    if (!oneTimeDaemonSeed) return;
    const computed = oneTimeDaemonSeedChecksum || (await computeBrowserSha256(oneTimeDaemonSeed));
    const words = oneTimeDaemonSeed.trim().split(/\s+/).filter(Boolean);
    const allAddrs =
      state.liveDaemonWallet.accountAddresses && state.liveDaemonWallet.accountAddresses.length > 0
        ? state.liveDaemonWallet.accountAddresses
        : state.liveDaemonWallet.primaryDepositAddress
          ? [state.liveDaemonWallet.primaryDepositAddress]
          : [];
    const dateStamp = new Date().toISOString().slice(0, 10);
    const lines = [
      'ML-PoolOps — Live PC Hot Staking & Harvester Wallet Recovery Backup',
      '===================================================================',
      `Exported UTC: ${new Date().toISOString()}`,
      `Wallet Role: PC Hot Staking & Self-Delegation Harvester (NOT your Cold Decommission Vault)`,
      `Local wallet-rpc-daemon DB: ${state.liveDaemonWallet.managedWalletPath}`,
      `Primary Funding Address (Account 0): ${state.liveDaemonWallet.primaryDepositAddress || 'N/A'}`,
      ...(allAddrs.length > 1
        ? [
            'All Known Account 0 Addresses:',
            ...allAddrs.map((a, idx) => `  [${idx + 1}] ${a}`),
          ]
        : []),
      '',
      'BIP-39 Recovery Seed Phrase (Single Line):',
      oneTimeDaemonSeed,
      '',
      'Numbered Words:',
      ...words.map((w, idx) => `  ${String(idx + 1).padStart(2, '0')}. ${w}`),
      '',
      `SHA-256 Checksum (UTF-8): ${computed}`,
      '',
      'SECURITY NOTICE:',
      '- Store this file strictly offline (e.g., encrypted USB drive or printed paper backup).',
      '- Delete it from your Downloads folder after moving it to offline storage.',
      '- Never share this phrase or store it in cloud-synced folders.',
    ];
    downloadTextFile(`ml-poolops-hot-wallet-recovery-${dateStamp}.txt`, `${lines.join('\n')}\n`, 'text/plain;charset=utf-8');
    setDaemonMsg({
      type: 'ok',
      text: `Downloaded offline recovery file ml-poolops-hot-wallet-recovery-${dateStamp}.txt — move it to offline/USB storage and delete it from Downloads.`,
    });
  };

  const handlePurgeDaemonSeed = () =>
    runVaultMutation('purge_daemon_seed', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.purgeLiveDaemonSeed();
        if (res.state) onStateChange(res.state);
        hideDaemonSeed();
        setDaemonMsg({
          type: 'ok',
          text: 'Purged recovery seed phrase from the local wallet-rpc-daemon SQLite database. Active staking continues unaffected.',
        });
      } catch (err) {
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to purge seed phrase from wallet-rpc-daemon.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  useEffect(() => {
    const scrubSensitiveVaultUi = (forceClipboardClear: boolean) => {
      setRevealedBackup(null);
      setRevealSecondsLeft(0);
      setOneTimeDaemonSeed(null);
      setOneTimeDaemonSeedChecksum(null);
      setOneTimeSeedSecondsLeft(0);
      setConfirmPurgeDaemonSeed(false);
      setDaemonPassword('');
      setDaemonRecoverSeed('');
      setShowDaemonRecoverBox(false);
      if (oneTimeSeedTimerRef.current) {
        window.clearInterval(oneTimeSeedTimerRef.current);
        oneTimeSeedTimerRef.current = null;
      }
      let shouldClearClipboard = forceClipboardClear;
      if (daemonClipTimerRef.current) {
        window.clearInterval(daemonClipTimerRef.current);
        daemonClipTimerRef.current = null;
        setDaemonSeedClipStatus(null);
        shouldClearClipboard = true;
      }
      if (revealIntervalRef.current) {
        window.clearInterval(revealIntervalRef.current);
        revealIntervalRef.current = null;
      }
      setPassphrase('');
      setShowPassphrase(false);
      setIncludeRecoverySheet(false);
      setAckOfflineStorage(false);
      setVerifyPassphrase('');
      setVerifyBundleJson('');
      setVerifyBundleName('');
      setBundleVerifyResult(null);
      setLastExportedBundleJson(null);
      setCompanionPairing(null);
      setDecommDeepLinkUri('');
      setDecommQrDataUrl(null);
      setUnsignedHex('');
      setSignedHex('');
      setConfirmBroadcastTx(null);
      setConfirmLockWallet(false);
      setConfirmUnencryptedWallet(null);
      setConfirmSaveMainnetAddrs(false);
      setConfirmRegenerateLocalVault(false);
      setWordA('');
      setWordB('');
      setChecksumPrefix('');
      if (clipIntervalRef.current) {
        window.clearInterval(clipIntervalRef.current);
        clipIntervalRef.current = null;
        setClipboardStatus(null);
        shouldClearClipboard = true;
      }
      if (shouldClearClipboard) {
        void clearClipboardSafe();
      }
    };

    const scrubSecretsOnHidden = () => {
      if (document.visibilityState === 'hidden') {
        scrubSensitiveVaultUi(false);
      }
    };

    const handleHudLock = () => {
      scrubSensitiveVaultUi(true);
    };

    document.addEventListener('visibilitychange', scrubSecretsOnHidden);
    window.addEventListener('ml-poolops:hud-lock', handleHudLock);
    const unsubElectronLock = window.mlDesktop?.onHudLockRequested?.(handleHudLock);

    return () => {
      document.removeEventListener('visibilitychange', scrubSecretsOnHidden);
      window.removeEventListener('ml-poolops:hud-lock', handleHudLock);
      unsubElectronLock?.();
      if (revealIntervalRef.current) {
        window.clearInterval(revealIntervalRef.current);
        revealIntervalRef.current = null;
      }
      if (oneTimeSeedTimerRef.current) {
        window.clearInterval(oneTimeSeedTimerRef.current);
        oneTimeSeedTimerRef.current = null;
      }
      if (daemonClipTimerRef.current) {
        window.clearInterval(daemonClipTimerRef.current);
        daemonClipTimerRef.current = null;
        void clearClipboardSafe();
      }
      if (clipIntervalRef.current) {
        window.clearInterval(clipIntervalRef.current);
        clipIntervalRef.current = null;
        void clearClipboardSafe();
      }
      if (depositTimerRef.current !== null) {
        clearTimeout(depositTimerRef.current);
        depositTimerRef.current = null;
      }
    };
  }, []);

  const handleRunVaultIntegrityCheck = () =>
    runVaultMutation('vault_integrity_check', async () => {
      setVerifyingIntegrity(true);
      setIntegrityError(null);
      try {
        const res = await api.verifyVaultIntegrity();
        onStateChange(res.state);
      } catch (err) {
        setIntegrityError(err instanceof Error ? err.message : 'Local vault integrity check failed.');
      } finally {
        setVerifyingIntegrity(false);
      }
    });

  const handleBundleFilePicked = async (file: File | null) => {
    if (!file) return;
    if (file.size > 200_000) {
      setBundleVerifyResult({
        verified: false,
        matchesActiveVault: false,
        keyOrigin: null,
        bundleSchema: 'invalid',
        cipher: 'unknown',
        kdfUsed: null,
        vaultChecksumShort: null,
        exportedAt: null,
        hotStakingPublicAddress: null,
        coldDecommissionAddress: null,
        message: 'Selected file is too large to be a valid .mlvault backup bundle.',
      });
      return;
    }
    const text = await file.text();
    setVerifyBundleJson(text);
    setVerifyBundleName(file.name);
    setBundleVerifyResult(null);
  };

  const handleVerifyBundleFile = (overrideJson?: string, overridePass?: string) =>
    runVaultMutation('verify_bundle_file', async () => {
      const jsonToCheck = (overrideJson ?? verifyBundleJson).trim();
      const passToCheck = overridePass ?? verifyPassphrase;
      if (!jsonToCheck) {
        setBundleVerifyResult({
          verified: false,
          matchesActiveVault: false,
          keyOrigin: null,
          bundleSchema: 'ml-poolops.mlvault.v1',
          cipher: 'AES-256-GCM',
          kdfUsed: null,
          vaultChecksumShort: null,
          exportedAt: null,
          hotStakingPublicAddress: null,
          coldDecommissionAddress: null,
          message: 'Select a .mlvault backup file (or export one first) before verifying.',
        });
        return;
      }
      if (!passToCheck.trim()) {
        setBundleVerifyResult({
          verified: false,
          matchesActiveVault: false,
          keyOrigin: null,
          bundleSchema: 'ml-poolops.mlvault.v1',
          cipher: 'AES-256-GCM',
          kdfUsed: null,
          vaultChecksumShort: null,
          exportedAt: null,
          hotStakingPublicAddress: null,
          coldDecommissionAddress: null,
          message: 'Please enter the encryption passphrase for this .mlvault backup before verifying.',
        });
        return;
      }

      setVerifyingBundle(true);
      setBundleVerifyResult(null);
      try {
        const res = await api.verifyEncryptedBundle(jsonToCheck, passToCheck);
        onStateChange(res.state);
        setBundleVerifyResult(res);
        if (res.verified) {
          setPassphrase('');
          setShowPassphrase(false);
          setVerifyPassphrase('');
        }
      } catch (err) {
        setBundleVerifyResult({
          verified: false,
          matchesActiveVault: false,
          keyOrigin: null,
          bundleSchema: 'ml-poolops.mlvault.v1',
          cipher: 'AES-256-GCM',
          kdfUsed: null,
          vaultChecksumShort: null,
          exportedAt: null,
          hotStakingPublicAddress: null,
          coldDecommissionAddress: null,
          message:
            err instanceof Error
              ? err.message
              : 'Decryption failed — check your passphrase and .mlvault file.',
        });
      } finally {
        setVerifyingBundle(false);
      }
    });

  const handleRegenerateFreshKeys = () =>
    runVaultMutation('regenerate_fresh_keys', async () => {
      if (state.mode === 'mainnet') {
        setVaultActionMsg({
          type: 'err',
          text: 'Local simulation .mlvault key regeneration is disabled in Live Mainnet mode.',
        });
        setConfirmRegenerateLocalVault(false);
        return;
      }
      setRegeneratingVault(true);
      setConfirmRegenerateLocalVault(false);
      setVaultActionMsg(null);
      setRevealedBackup(null);
      setSpotCheckFeedback(null);
      setBundleVerifyResult(null);
      try {
        const next = await api.generateFreshLocalVault();
        onStateChange(next);
        setVaultActionMsg({
          type: 'ok',
          text: `Generated fresh local .mlvault keys (Checksum ${next.vault.vaultChecksumSha256.slice(0, 12).toUpperCase()}…). Export a new backup and re-verify the 2-word gate.`,
        });
      } catch (err) {
        setVaultActionMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to generate fresh local vault keys.',
        });
      } finally {
        setRegeneratingVault(false);
      }
    });

  const executeSaveAddresses = () =>
    runVaultMutation('save_addresses', async () => {
      setSavingAddrs(true);
      setConfirmSaveMainnetAddrs(false);
      setAddrMsg(null);
      try {
        const next = await api.updateAddresses(mainAddr, coldAddr);
        onStateChange(next);
        setAddrMsg({
          type: 'ok',
          text: 'Both Bech32m addresses validated, saved strictly to %LOCALAPPDATA%\\ML-PoolOps\\user-data\\, and synced to the Pool & Wallet Registry.',
        });
      } catch (err) {
        setAddrMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Address validation failed.',
        });
      } finally {
        setSavingAddrs(false);
      }
    });

  const handleSaveAddresses = async () => {
    if (mainEqualsCold) {
      setAddrMsg({
        type: 'err',
        text: 'Main Wallet and Cold Decommission addresses must be distinct. Use a separate offline/cold wallet address for Cold Decommission.',
      });
      return;
    }
    const savedMain = (state.vault.mainWalletDepositAddress || '').trim();
    const savedCold = (state.vault.coldDecommissionAddress || '').trim();
    const addressesChanged = mainTrimmed !== savedMain || coldTrimmed !== savedCold;
    if (
      state.mode === 'mainnet' &&
      !state.vault.isFreshInstallUnconfigured &&
      addressesChanged &&
      (savedMain.length > 0 || savedCold.length > 0)
    ) {
      setConfirmSaveMainnetAddrs(true);
      return;
    }
    await executeSaveAddresses();
  };

  const showDepositMessage = (type: 'ok' | 'err', text: string) => {
    if (depositTimerRef.current !== null) {
      clearTimeout(depositTimerRef.current);
    }
    setDepositMsg({ type, text });
    depositTimerRef.current = setTimeout(() => {
      depositTimerRef.current = null;
      setDepositMsg(null);
    }, 3500);
  };

  const handleDepositStaging = () =>
    runVaultMutation('deposit_staging', async () => {
      try {
        const next = await api.depositStaging(depositAmt);
        onStateChange(next);
        showDepositMessage('ok', `Added ${formatMl(depositAmt, state.mode)} to Staging Vault.`);
      } catch (err) {
        showDepositMessage('err', err instanceof Error ? err.message : 'Deposit failed.');
      }
    });

  const startRevealAutoHideCountdown = () => {
    if (revealIntervalRef.current) {
      window.clearInterval(revealIntervalRef.current);
    }
    setRevealSecondsLeft(60);
    revealIntervalRef.current = window.setInterval(() => {
      setRevealSecondsLeft((prev) => {
        if (prev <= 1) {
          if (revealIntervalRef.current) {
            window.clearInterval(revealIntervalRef.current);
            revealIntervalRef.current = null;
          }
          setRevealedBackup(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const handleRevealBackup = async () => {
    if (revealedBackup) {
      setRevealedBackup(null);
      setRevealSecondsLeft(0);
      if (revealIntervalRef.current) {
        window.clearInterval(revealIntervalRef.current);
        revealIntervalRef.current = null;
      }
      return;
    }
    await runVaultMutation('reveal_backup', async () => {
      try {
        const payload = await api.revealBackupPayload();
        setRevealedBackup(payload);
        startRevealAutoHideCountdown();
      } catch (err) {
        setExportStatus({
          type: 'err',
          text: err instanceof Error ? err.message : 'Unable to reveal local vault backup phrase.',
        });
      }
    });
  };

  const handleCopyWithIntegrityCheck = () =>
    runVaultMutation('copy_backup_integrity', async () => {
      try {
        const payload = revealedBackup || (await api.revealBackupPayload());
        if (!revealedBackup) {
          setRevealedBackup(payload);
          startRevealAutoHideCountdown();
        }

        // Compute browser SHA-256 of the exact text copied and verify match against server checksum
        const computed = await computeBrowserSha256(payload.mnemonic);
        if (computed !== payload.checksumSha256) {
          setExportStatus({
            type: 'err',
            text: 'Integrity check mismatch before clipboard copy. Aborted for safety.',
          });
          return;
        }

        const writeRes = await writeClipboardTextSafe(payload.mnemonic, {
          sensitive: true,
          ttlMs: 30_000,
        });
        if (!writeRes.ok || (writeRes.readBackSha256 && writeRes.readBackSha256 !== computed)) {
          await clearClipboardSafe();
          setExportStatus({
            type: 'err',
            text: 'Clipboard write or read-back integrity verification failed — clipboard wiped immediately for safety.',
          });
          return;
        }

        if (clipIntervalRef.current) window.clearInterval(clipIntervalRef.current);
        setClipboardStatus({
          verifiedSha256: computed.slice(0, 12).toUpperCase(),
          secondsLeft: 30,
        });

        clipIntervalRef.current = window.setInterval(() => {
          setClipboardStatus((prev) => {
            if (!prev) return null;
            if (prev.secondsLeft <= 1) {
              if (clipIntervalRef.current) {
                window.clearInterval(clipIntervalRef.current);
                clipIntervalRef.current = null;
              }
              // Auto-clear clipboard after 30 seconds
              void clearClipboardSafe();
              return null;
            }
            return { ...prev, secondsLeft: prev.secondsLeft - 1 };
          });
        }, 1000);
      } catch (err) {
        setExportStatus({
          type: 'err',
          text: err instanceof Error ? err.message : 'Unable to copy backup phrase securely.',
        });
      }
    });

  const handleExportBundle = () =>
    runVaultMutation('export_bundle', async () => {
      setExportStatus(null);
      if (passphrase.length < 10) {
        setExportStatus({
          type: 'err',
          text: 'Please choose an encryption passphrase of at least 10 characters (or click Generate Strong Passphrase).',
        });
        return;
      }
      if (includeRecoverySheet && !ackOfflineStorage) {
        setExportStatus({
          type: 'err',
          text: 'Confirm that you will store RECOVERY_INSTRUCTIONS.txt offline before exporting.',
        });
        return;
      }

      try {
        const { bundle, state: next } = await api.exportEncryptedBundle(
          passphrase,
          includeRecoverySheet
        );
        onStateChange(next);
        setLastExportedBundleJson(bundle.bundleJson);
        setVerifyBundleJson(bundle.bundleJson);
        setVerifyBundleName(bundle.bundleFilename);

        downloadTextFile(bundle.bundleFilename, bundle.bundleJson, 'application/json');
        if (bundle.recoverySheetFilename && bundle.recoverySheetText) {
          downloadTextFile(bundle.recoverySheetFilename, bundle.recoverySheetText);
        }
        // Immediately clear plaintext export passphrase from React state after download
        setPassphrase('');
        setShowPassphrase(false);
        setVerifyPassphrase('');
        setExportStatus({
          type: 'ok',
          text: `Downloaded ${bundle.bundleFilename}${
            bundle.recoverySheetFilename ? ` + ${bundle.recoverySheetFilename}` : ''
          }.`,
          bundleSha256: bundle.bundleSha256.slice(0, 16).toUpperCase(),
        });
      } catch (err) {
        setExportStatus({
          type: 'err',
          text: err instanceof Error ? err.message : 'Export failed.',
        });
      }
    });

  const handleVerifySpotCheck = () =>
    runVaultMutation('verify_spot_check', async () => {
      setSpotCheckFeedback(null);
      try {
        const res = await api.verifySpotCheck(wordA, wordB, checksumPrefix);
        onStateChange(res.state);
        setWordA('');
        setWordB('');
        setSpotCheckFeedback({ type: 'ok', text: res.message });
      } catch (err) {
        setSpotCheckFeedback({
          type: 'err',
          text: err instanceof Error ? err.message : 'Spot-check failed.',
        });
      }
    });

  const [idxA, idxB] = state.vault.spotCheckIndices;
  const shortfall = Math.max(0, state.vault.requiredFundingMl - state.vault.stagingVaultBalanceMl);
  const integrityReport = state.vault.lastIntegrityReport;
  const anyVaultMutationBusy = busyAction !== null;
  const coldDecommCtx = resolveColdDecommContext(decommPoolId);
  const decodedUnsignedPreview = unsignedHex.trim()
    ? decodeColdDecommissionTxHex(unsignedHex, coldDecommCtx)
    : null;
  const decodedSignedPreview = signedHex.trim()
    ? decodeColdDecommissionTxHex(signedHex, coldDecommCtx)
    : null;

  return (
    <div className="space-y-6">
      {/* Header + Clear SIMULATED vs LIVE wallet-rpc-daemon Banner */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold text-white">
            Wallets, Pool Registry &amp; Encrypted Key Vault
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            All private keys, credentials, and pool/wallet registry records stay isolated in{' '}
            <span className="font-mono text-sky-300">
              {state.storageIsolation.windowsDisplayPath}
            </span>{' '}
            with raw keys hidden and sealed under{' '}
            <span className="text-slate-200">{state.vault.encryptionBackendLabel}</span>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div
            title={
              contentProtectionInfo.active
                ? 'Windows OS anti-screen-capture shield active (Electron setContentProtection)'
                : contentProtectionInfo.isDesktop
                  ? 'Anti-screen-capture shield is OFF — enable in PC & VPN Protection'
                  : 'Browser/dev mode cannot enable Electron OS screen-capture protection'
            }
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium ${
              contentProtectionInfo.active
                ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
                : 'border-amber-500/40 bg-amber-950/25 text-amber-200'
            }`}
          >
            {contentProtectionInfo.active ? (
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            )}
            <span className="whitespace-nowrap">
              {contentProtectionInfo.active
                ? 'Screen-Capture Shield: ON'
                : contentProtectionInfo.isDesktop
                  ? 'Screen-Capture Shield: OFF'
                  : 'Browser Mode · No Capture Shield'}
            </span>
          </div>

          <div
            className={`flex shrink-0 items-center gap-2.5 rounded-xl border px-4 py-2.5 text-xs ${
              isLiveRpc
                ? 'border-emerald-500/45 bg-emerald-950/35 text-emerald-200'
                : 'border-amber-500/45 bg-amber-950/30 text-amber-200'
            }`}
          >
            <Radio
              className={`h-4 w-4 shrink-0 ${
                isLiveRpc ? 'text-emerald-400' : 'text-amber-400'
              }`}
            />
            <div>
              <div className="font-semibold text-white">
                {state.poolWalletRegistry.executionBadgeLabel}
              </div>
              <div className="text-[11px] opacity-85">
                {isLiveRpc
                  ? 'Local 127.0.0.1 RPC active · Real Mainnet ML'
                  : 'Synthetic simML sandbox · Zero live wallet-rpc-daemon calls'}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Section 1: Automatic Pool & Wallet Registry (Orderly Tracking, Raw Keys Masked) */}
      <section
        data-help="pool_wallet_registry"
        className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-sky-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Automatic Pool &amp; Wallet Registry (Raw Private Keys Hidden &amp; Masked)
              </h2>
              <p className="text-xs text-slate-400">
                Auto-saved to{' '}
                <span className="font-mono text-slate-300">
                  {state.poolWalletRegistry.storageDisplayPath}
                </span>{' '}
                · Last synced {new Date(state.poolWalletRegistry.lastSyncedAt).toLocaleTimeString()}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-emerald-300">
              Raw Private Keys: MASKED
            </span>
            <span
              className={`rounded-md border px-2.5 py-1 font-semibold ${
                isLiveRpc
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
              }`}
            >
              {isLiveRpc ? 'LIVE wallet-rpc-daemon' : 'SIMULATED SANDBOX'}
            </span>
          </div>
        </div>

        {/* Registered Wallet Roles */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          {state.poolWalletRegistry.wallets.map((w) => (
            <div
              key={w.id}
              className="flex flex-col justify-between space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-semibold text-white">{w.label}</span>
                <Lock className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              </div>
              <div
                className="truncate font-mono text-[11px] text-sky-300"
                title={w.publicAddress}
              >
                {w.publicAddress}
              </div>
              <div className="rounded bg-slate-900/90 px-2 py-1 font-mono text-[10px] text-slate-300">
                Key: {w.maskedKeyRef}
              </div>
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span className="truncate" title={w.storageLocation}>
                  {w.storageLocation.split('\\').pop()}
                </span>
                <span
                  className={`shrink-0 font-mono font-semibold ${
                    w.operationSource === 'live_wallet_rpc'
                      ? 'text-emerald-400'
                      : 'text-amber-400'
                  }`}
                >
                  {w.operationSource === 'live_wallet_rpc' ? 'LIVE RPC' : 'SIMULATED'}
                </span>
              </div>
            </div>
          ))}
        </div>

        {/* Registered Pools Table */}
        <div className="overflow-x-auto rounded-lg border border-slate-800 bg-[#0b1120]">
          <table className="w-full min-w-[820px] text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-900/70 text-[11px] uppercase tracking-wide text-slate-400">
                <th className="px-3.5 py-2.5 font-medium">Pool &amp; Address</th>
                <th className="px-3.5 py-2.5 font-medium">Status</th>
                <th className="px-3.5 py-2.5 text-right font-medium">Pledge</th>
                <th className="px-3.5 py-2.5 text-right font-medium">Self-Delegation</th>
                <th className="px-3.5 py-2.5 text-right font-medium">External Delegated</th>
                <th className="px-3.5 py-2.5 font-medium">Cold Decommission Address</th>
                <th className="px-3.5 py-2.5 font-medium">Signing Key / Mode</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {state.poolWalletRegistry.pools.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-xs text-slate-400">
                    {state.mode === 'mainnet'
                      ? 'No on-chain pools detected in wallet-rpc-daemon yet. Click "Sync On-Chain Pools Now" below or deploy a new pool from Command Center / 3D Topology.'
                      : 'No staking pools registered yet. Add a pool in 3D Fleet Topology or Command Center to populate the registry.'}
                  </td>
                </tr>
              ) : (
                state.poolWalletRegistry.pools.map((entry) => {
                  const badge = formatPoolStatusLabel(entry.status);
                  return (
                    <tr key={entry.poolId} className="hover:bg-slate-900/40">
                      <td className="px-3.5 py-2.5">
                        <div className="font-semibold text-white">{entry.label}</div>
                        <div className="mt-0.5 flex items-center gap-1.5">
                          <div
                            className="max-w-[175px] truncate font-mono text-[11px] text-slate-400"
                            title={entry.poolAddress}
                          >
                            {entry.poolAddress}
                          </div>
                          <button
                            type="button"
                            onClick={() => void copyAddress(`pool-${entry.poolId}`, entry.poolAddress)}
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
                              copiedKey === `pool-${entry.poolId}`
                                ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                                : 'border-slate-700 bg-slate-800/80 text-slate-300 hover:border-sky-500/50 hover:text-white'
                            }`}
                          >
                            {copiedKey === `pool-${entry.poolId}` ? 'Copied!' : 'Copy'}
                          </button>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <span
                          className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${badge.tone}`}
                        >
                          {badge.label}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono text-slate-200 whitespace-nowrap">
                        {formatMl(entry.pledgeMl, state.mode)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono text-sky-300 whitespace-nowrap">
                        {entry.selfDelegationMl > 0
                          ? formatMl(entry.selfDelegationMl, state.mode)
                          : '0 (Compound)'}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-mono text-emerald-300 whitespace-nowrap">
                        {formatMl(entry.externalDelegatedMl, state.mode)}
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div
                          className="max-w-[210px] truncate font-mono text-[11px] text-amber-200"
                          title={entry.coldDecommissionAddress}
                        >
                          {entry.coldDecommissionAddress}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="font-mono text-[10px] text-slate-300">
                          {entry.maskedSigningKeyRef}
                        </div>
                        <div
                          className={`mt-0.5 font-mono text-[10px] font-semibold ${
                            entry.operationSource === 'live_wallet_rpc'
                              ? 'text-emerald-400'
                              : 'text-amber-400'
                          }`}
                        >
                          {entry.operationSource === 'live_wallet_rpc'
                            ? 'LIVE wallet-rpc-daemon'
                            : 'SIMULATED (Sandbox)'}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Section 1b: Live 127.0.0.1 wallet-rpc-daemon Hot Staking & Harvester Wallet Manager */}
      <section className="space-y-4 rounded-xl border border-emerald-500/30 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Live PC Hot Staking &amp; Harvester Wallet (127.0.0.1 wallet-rpc-daemon)
              </h2>
              <p className="text-xs text-slate-400">
                Real Mainnet funding, block signing, and self-delegation ownership happen exclusively inside{' '}
                <span className="font-mono text-emerald-300">wallet-rpc-daemon</span> ({state.liveDaemonWallet.managedWalletPath}).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                state.liveDaemonWallet.walletOpen
                  ? state.liveDaemonWallet.walletLocked
                    ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                    : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : state.liveDaemonWallet.daemonReachable
                    ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                    : 'border-slate-700 bg-slate-800 text-slate-400'
              }`}
            >
              {state.liveDaemonWallet.walletOpen
                ? state.liveDaemonWallet.walletLocked
                  ? 'WALLET LOCKED'
                  : 'WALLET OPEN & UNLOCKED'
                : state.liveDaemonWallet.daemonReachable
                  ? 'DAEMON ONLINE · NO WALLET LOADED'
                  : 'DAEMON OFFLINE'}
            </span>
            <button
              type="button"
              disabled={daemonBusy || anyVaultMutationBusy}
              onClick={() => void handleProbeDaemonWallet()}
              className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
            >
              {daemonBusy ? 'Checking…' : 'Probe Daemon Wallet'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-white">Real Mainnet PC Funding Address (Account 0)</span>
              <span className="font-mono text-emerald-300">
                Confirmed: {state.liveDaemonWallet.confirmedSpendableMl.toLocaleString()} ML
              </span>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex-1 truncate rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-emerald-300">
                {state.liveDaemonWallet.primaryDepositAddress ||
                  'Create or open a wallet in wallet-rpc-daemon to obtain your real mtc1... funding address'}
              </div>
              <button
                type="button"
                disabled={!state.liveDaemonWallet.primaryDepositAddress}
                onClick={() =>
                  void copyAddress('daemon-hot-addr', state.liveDaemonWallet.primaryDepositAddress || '')
                }
                className="shrink-0 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:border-emerald-500/60 disabled:opacity-40"
              >
                {copiedKey === 'daemon-hot-addr' ? 'Copied!' : 'Copy'}
              </button>
              <button
                type="button"
                disabled={daemonBusy || anyVaultMutationBusy || !state.liveDaemonWallet.walletOpen}
                onClick={() => void handleNewDaemonAddress()}
                className="shrink-0 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
              >
                + New Addr
              </button>
            </div>
            <p className="text-[11px] leading-relaxed text-slate-400">
              Send your 40,000+ ML pool pledge + self-delegation funds from Mintlayer AIO ONLY to this real{' '}
              <span className="font-mono text-emerald-300">wallet-rpc-daemon</span> address. Never deposit real Mainnet ML to simulated sandbox addresses.
            </p>
            {(state.liveDaemonWallet.accountAddresses?.length ?? 0) > 1 && (
              <div className="space-y-2 border-t border-slate-800/80 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAllDaemonAddresses((v) => !v)}
                  className="text-[11px] font-semibold text-sky-300 hover:text-sky-200"
                >
                  {showAllDaemonAddresses
                    ? `Hide All ${state.liveDaemonWallet.accountAddresses?.length ?? 0} Account 0 Addresses`
                    : `Show All ${state.liveDaemonWallet.accountAddresses?.length ?? 0} Account 0 Addresses`}
                </button>
                {showAllDaemonAddresses && (
                  <div className="max-h-36 space-y-1.5 overflow-y-auto pr-1">
                    {(state.liveDaemonWallet.accountAddresses || []).map((addr, idx) => (
                      <div
                        key={addr}
                        className="flex items-center gap-2 rounded border border-slate-800 bg-slate-950/90 px-2.5 py-1.5"
                      >
                        <span className="font-mono text-[10px] text-slate-500">#{idx + 1}</span>
                        <span className="flex-1 truncate font-mono text-[11px] text-emerald-200">
                          {addr}
                        </span>
                        <button
                          type="button"
                          onClick={() => void copyAddress(`daemon-hot-addr-${idx}`, addr)}
                          className="shrink-0 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:border-emerald-500/60"
                        >
                          {copiedKey === `daemon-hot-addr-${idx}` ? 'Copied!' : 'Copy'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 lg:col-span-5">
            <div className="text-xs font-semibold text-white">Wallet Lifecycle &amp; Unlock Controls</div>
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={daemonPassword}
              onChange={(e) => setDaemonPassword(e.target.value)}
              placeholder="Optional encryption / unlock password (min 8 chars)"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
            />
            <div className="flex flex-wrap gap-2">
              {!state.liveDaemonWallet.walletOpen ? (
                <>
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy}
                    onClick={() => void handleCreateDaemonWallet()}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                  >
                    Create Hot Wallet
                  </button>
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy}
                    onClick={() => void handleOpenDaemonWallet()}
                    className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
                  >
                    Open Existing
                  </button>
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy}
                    onClick={() => setShowDaemonRecoverBox((v) => !v)}
                    className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:border-amber-500/50"
                  >
                    {showDaemonRecoverBox ? 'Hide Recover' : 'Recover Seed'}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy || daemonPassword.length === 0}
                    onClick={() => void handleUnlockDaemonWallet()}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                  >
                    Unlock for Staking
                  </button>
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy}
                    onClick={() => setConfirmLockWallet(true)}
                    className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-40"
                  >
                    Lock Keys
                  </button>
                  <button
                    type="button"
                    disabled={daemonBusy || (anyVaultMutationBusy && !oneTimeDaemonSeed)}
                    onClick={() => void handleRevealDaemonSeed()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
                  >
                    {oneTimeDaemonSeed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    {oneTimeDaemonSeed ? 'Hide Seed' : 'Reveal Recovery Seed'}
                  </button>
                </>
              )}
            </div>
            {state.liveDaemonWallet.walletOpen && state.liveDaemonWallet.walletLocked && (
              <p className="text-[11px] text-amber-300/90">
                Wallet is locked — enter your encryption password above before clicking{' '}
                <strong>Unlock for Staking</strong> or <strong>Reveal Seed</strong>.
              </p>
            )}
          </div>
        </div>

        {showDaemonRecoverBox && !state.liveDaemonWallet.walletOpen && (
          <div className="space-y-2 rounded-lg border border-amber-500/35 bg-[#0b1120] p-3.5 text-xs">
            <div className="font-semibold text-amber-300">Recover Existing Mintlayer Core Hot Staking Seed (12 or 24 words)</div>
            <textarea
              rows={2}
              data-allow-secret-paste="true"
              autoComplete="off"
              spellCheck={false}
              value={daemonRecoverSeed}
              onChange={(e) => setDaemonRecoverSeed(e.target.value)}
              placeholder="Paste BIP-39 mnemonic strictly for your PC hot staking wallet (NEVER paste your Cold Decommission seed here)..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 font-mono text-xs text-white focus:border-amber-500 focus:outline-none"
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={daemonBusy || anyVaultMutationBusy || !daemonRecoverSeed.trim()}
                onClick={() => void handleRecoverDaemonWallet()}
                className="rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
              >
                Recover into wallet-rpc-daemon
              </button>
            </div>
          </div>
        )}

        {oneTimeDaemonSeed && (
          <div
            onCut={(e) => e.preventDefault()}
            onCopy={(e) => {
              e.preventDefault();
              void handleCopyDaemonSeed();
            }}
            className="select-none space-y-3 rounded-lg border border-amber-500/50 bg-amber-950/25 p-4 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-amber-300">
                PC HOT WALLET RECOVERY PHRASE — COPY OR BACK UP OFFLINE (auto-hides in {oneTimeSeedSecondsLeft}s)
              </span>
              <button
                type="button"
                onClick={hideDaemonSeed}
                className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-700"
              >
                Hide Now
              </button>
            </div>

            {contentProtectionInfo.active ? (
              <div className="flex items-center gap-1.5 rounded border border-emerald-500/35 bg-emerald-950/35 px-2.5 py-1.5 text-[11px] text-emerald-200">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span>
                  Anti-screen-capture shield active — this window is hidden from screenshots, screen-sharing, and Windows Recall.
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 rounded border border-rose-500/45 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-200">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>
                  Warning: Anti-screen-capture shield is OFF
                  {contentProtectionInfo.isDesktop
                    ? ' (enable Screen-Capture Shield in PC & VPN Protection)'
                    : ' (browser/dev mode cannot block OS screen capture)'}{' '}
                  — confirm no screen-sharing or recording software is running.
                </span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-6">
              {oneTimeDaemonSeed
                .trim()
                .split(/\s+/)
                .filter(Boolean)
                .map((word, idx) => (
                  <div
                    key={`${idx}-${word}`}
                    className="flex items-center gap-1.5 rounded border border-amber-500/25 bg-slate-950/90 px-2 py-1 font-mono text-[11px]"
                  >
                    <span className="text-slate-500">{String(idx + 1).padStart(2, '0')}.</span>
                    <span className="text-white">{word}</span>
                  </div>
                ))}
            </div>

            <div className="rounded border border-amber-500/30 bg-slate-950 p-3 font-mono text-xs text-white select-none">
              {oneTimeDaemonSeed}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyDaemonSeed()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Copy className="h-3.5 w-3.5" />
                Copy Seed (SHA-256 Verified · 30s Auto-Clear)
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadDaemonRecoveryTxt()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25"
              >
                <Download className="h-3.5 w-3.5" />
                Download Recovery .txt (Offline / USB)
              </button>
              {daemonSeedClipStatus && (
                <div className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-200">
                  <ClipboardCheck className="h-3.5 w-3.5 text-emerald-400" />
                  <span className="font-mono">
                    SHA-256 {daemonSeedClipStatus.verifiedSha256} · clears in {daemonSeedClipStatus.secondsLeft}s
                  </span>
                  <button
                    type="button"
                    onClick={clearDaemonSeedClipboard}
                    className="rounded border border-emerald-500/40 bg-emerald-950/60 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-900"
                  >
                    Clear Clipboard Now
                  </button>
                </div>
              )}
              {state.liveDaemonWallet.seedStoredInDaemon !== false && (
                <div className="ml-auto flex items-center gap-1.5">
                  {!confirmPurgeDaemonSeed ? (
                    <button
                      type="button"
                      disabled={daemonBusy}
                      onClick={() => setConfirmPurgeDaemonSeed(true)}
                      className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
                    >
                      Purge Seed from PC DB
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={daemonBusy || anyVaultMutationBusy}
                        onClick={() => void handlePurgeDaemonSeed()}
                        className="rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
                      >
                        Confirm Purge from SQLite DB
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmPurgeDaemonSeed(false)}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-2 py-1.5 text-[11px] text-slate-300 hover:bg-slate-700"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            <p className="text-[11px] text-amber-200/85">
              This 24-word phrase is stored inside your local{' '}
              <span className="font-mono">wallet-rpc-daemon</span> SQLite database (encrypted when a wallet
              password is set) for on-demand seed recovery. It is never written to
              ML-PoolOps logs or JSON. Once saved offline, you can optionally purge the seed copy from the PC DB
              while active staking continues.
            </p>
          </div>
        )}

        {daemonMsg && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              daemonMsg.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
            }`}
          >
            {daemonMsg.text}
          </div>
        )}
      </section>

      {/* Section 2: Main Wallet Deposit & Cold Decommission Addresses + Staging Vault */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Wallet className="h-4 w-4 text-sky-400" />
              <h2 className="font-display text-base font-semibold text-white">
                External Destination Addresses (Strict Bech32m Checksum)
              </h2>
            </div>
            <span className="font-mono text-[11px] text-slate-400">Zero Private Keys Here</span>
          </div>

          <div className="space-y-4">
            {state.vault.isFreshInstallUnconfigured && (
              <div className="rounded-lg border border-sky-500/35 bg-sky-950/25 px-3.5 py-2.5 text-xs text-sky-100">
                <div className="font-semibold text-white">
                  Fresh Install — Blank by Default (Zero Personal Data)
                </div>
                <p className="mt-1 leading-relaxed text-sky-200/90">
                  No personal wallet addresses ship with this app. Enter your own{' '}
                  <span className="font-mono">mtc1…</span> addresses below before switching to Live
                  Mainnet. While in <strong className="text-white">Simulation Mode</strong>, synthetic
                  demo placeholders (
                  <span className="font-mono text-[11px]">
                    {state.vault.simulationDemoAddresses.mainWallet}
                  </span>
                  ) are used automatically so nothing real is touched.
                </p>
              </div>
            )}

            <div data-help="main_wallet_address">
              <label className="mb-1 flex items-center justify-between text-xs text-slate-300">
                <span>Main Wallet Deposit Address (Harvested Self-Delegation Rewards)</span>
                <span
                  data-help="copy_checksum_badge"
                  className={`font-mono text-[11px] ${
                    !mainTrimmed
                      ? 'text-amber-400'
                      : mainValidation.valid
                        ? mainValidation.hrp === 'tmt'
                          ? 'text-amber-300'
                          : 'text-emerald-400'
                        : 'text-rose-400'
                  }`}
                >
                  {!mainTrimmed
                    ? 'Blank — Enter Yours for Mainnet'
                    : mainValidation.valid
                      ? mainValidation.hrp === 'tmt'
                        ? 'Valid Testnet (tmt1) — Mainnet requires mtc1…'
                        : `Valid ${mainValidation.encoding?.toUpperCase()} (${mainValidation.hrp}1)`
                      : 'Invalid Checksum'}
                </span>
              </label>
              <div className="mb-2.5 grid grid-cols-1 gap-2 rounded-lg border border-slate-800 bg-[#0b1120]/80 p-2.5 text-[11px] sm:grid-cols-3">
                <div className="rounded border border-amber-500/25 bg-amber-500/5 p-2">
                  <div className="font-semibold text-amber-300">1. PC Hot Wallet (wallet-rpc-daemon)</div>
                  <p className="mt-0.5 text-slate-400">Signs blocks &amp; owns the self-delegation slot for auto-harvesting; cannot decommission pools.</p>
                </div>
                <div className="rounded border border-sky-500/25 bg-sky-500/5 p-2">
                  <div className="font-semibold text-sky-300">2. Mintlayer AIO Main Wallet</div>
                  <p className="mt-0.5 text-slate-400">Public mtc1... address where harvested rewards land directly (zero extra sweep hop).</p>
                </div>
                <div className="rounded border border-emerald-500/25 bg-emerald-500/5 p-2">
                  <div className="font-semibold text-emerald-300">3. Cold Decommission Vault</div>
                  <p className="mt-0.5 text-slate-400">Isolated Mintlayer AIO Cold Vault mtc1... address. Only key that can sign pool decommission.</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={mainAddr}
                  onChange={(e) => setMainAddr(e.target.value)}
                  placeholder="Enter your personal Mintlayer Mainnet address (mtc1...)"
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    void pasteValue(
                      'main-addr',
                      'address',
                      (val) => {
                        setMainAddr(val);
                        setAddrMsg(null);
                      },
                      (reason) => setAddrMsg({ type: 'err', text: reason })
                    )
                  }
                  className={`shrink-0 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                    pastedKey === 'main-addr'
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-sky-500/60 hover:text-white'
                  }`}
                >
                  {pastedKey === 'main-addr' ? 'Pasted!' : 'Paste'}
                </button>
                <button
                  type="button"
                  disabled={!mainTrimmed}
                  onClick={() => void copyAddress('main-addr', mainAddr)}
                  className={`shrink-0 rounded-lg border px-3 py-2 text-xs font-semibold transition disabled:opacity-40 ${
                    copiedKey === 'main-addr'
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-sky-500/60 hover:text-white'
                  }`}
                >
                  {copiedKey === 'main-addr' ? 'Copied!' : 'Copy'}
                </button>
              </div>
              {mainTrimmed && mainValidation.valid && (
                <p className="mt-1 font-mono text-[11px] text-slate-400">
                  Verify prefix &amp; suffix match your wallet:{' '}
                  <span className="text-emerald-300">{formatAddressPreviewEnds(mainTrimmed)}</span>
                </p>
              )}
              {mainTrimmed && !mainValidation.valid && (
                <p className="mt-1 text-xs text-rose-400">{mainValidation.error}</p>
              )}
            </div>

            <div data-help="cold_decommission_address">
              <label className="mb-1 flex items-center justify-between text-xs text-slate-300">
                <NoviceTerm
                  termKey="cold_decommission"
                  label="Cold Decommission Address (Hardware / External — Recommended Default)"
                  noviceMode={noviceMode}
                />
                <span
                  data-help="copy_checksum_badge"
                  className={`font-mono text-[11px] ${
                    !coldTrimmed
                      ? 'text-amber-400'
                      : coldValidation.valid
                        ? coldValidation.hrp === 'tmt'
                          ? 'text-amber-300'
                          : 'text-emerald-400'
                        : 'text-rose-400'
                  }`}
                >
                  {!coldTrimmed
                    ? 'Blank — Enter Yours for Mainnet'
                    : coldValidation.valid
                      ? coldValidation.hrp === 'tmt'
                        ? 'Valid Testnet (tmt1) — Mainnet requires mtc1…'
                        : `Valid ${coldValidation.encoding?.toUpperCase()} (${coldValidation.hrp}1)`
                      : 'Invalid Checksum'}
                </span>
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={coldAddr}
                  onChange={(e) => setColdAddr(e.target.value)}
                  placeholder="Enter your hardware / cold storage address (mtc1...)"
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-amber-200 focus:border-amber-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() =>
                    void pasteValue(
                      'cold-addr',
                      'address',
                      (val) => {
                        setColdAddr(val);
                        setAddrMsg(null);
                      },
                      (reason) => setAddrMsg({ type: 'err', text: reason })
                    )
                  }
                  className={`shrink-0 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                    pastedKey === 'cold-addr'
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-amber-500/60 hover:text-white'
                  }`}
                >
                  {pastedKey === 'cold-addr' ? 'Pasted!' : 'Paste'}
                </button>
                <button
                  type="button"
                  disabled={!coldTrimmed}
                  onClick={() => void copyAddress('cold-addr', coldAddr)}
                  className={`shrink-0 rounded-lg border px-3 py-2 text-xs font-semibold transition disabled:opacity-40 ${
                    copiedKey === 'cold-addr'
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-amber-500/60 hover:text-white'
                  }`}
                >
                  {copiedKey === 'cold-addr' ? 'Copied!' : 'Copy'}
                </button>
              </div>
              {coldTrimmed && coldValidation.valid && (
                <p className="mt-1 font-mono text-[11px] text-slate-400">
                  Verify prefix &amp; suffix match your cold wallet:{' '}
                  <span className="text-amber-300">{formatAddressPreviewEnds(coldTrimmed)}</span>
                </p>
              )}
              {coldTrimmed && !coldValidation.valid && (
                <p className="mt-1 text-xs text-rose-400">{coldValidation.error}</p>
              )}
              {mainEqualsCold && (
                <p className="mt-1.5 rounded-md border border-rose-500/45 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300">
                  Blocked: Main Wallet and Cold Decommission addresses must be distinct. Enter a separate offline/hardware Cold Decommission address before saving.
                </p>
              )}
            </div>

            {addrMsg && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  addrMsg.type === 'ok'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                }`}
              >
                {addrMsg.text}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400">
                Saved strictly to{' '}
                <span className="font-mono text-slate-300">
                  {state.storageIsolation.windowsDisplayPath}
                </span>
              </span>
              <button
                type="button"
                disabled={savingAddrs || anyVaultMutationBusy || !mainValidation.valid || !coldValidation.valid || mainEqualsCold}
                onClick={() => void handleSaveAddresses()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500 disabled:opacity-40"
              >
                {savingAddrs ? 'Saving…' : 'Validate & Save Destination Addresses'}
              </button>
            </div>
          </div>
        </section>

        {/* Live On-Chain Sync & Cold Decommission Wizard */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-12">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Live Mainnet On-Chain Sync &amp; Cold Decommission Wizard
              </h2>
              <p className="text-xs text-slate-400">
                Reconcile real pools from 127.0.0.1 wallet-rpc-daemon, or generate an unsigned decommission hex for offline cold-wallet signing.
              </p>
            </div>
            <button
              type="button"
              disabled={syncBusy || anyVaultMutationBusy || state.mode !== 'mainnet'}
              onClick={() => void handleSyncOnChain()}
              className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
            >
              {syncBusy ? 'Syncing wallet-rpc-daemon...' : 'Sync On-Chain Pools Now'}
            </button>
          </div>

          {syncMsg && (
            <div className={`rounded-lg border px-3 py-2 text-xs ${syncMsg.type === 'ok' ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-rose-500/40 bg-rose-500/10 text-rose-300'}`}>
              {syncMsg.text}
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="text-xs font-semibold text-amber-300">
                Step 1: Generate Unsigned Cold Decommission Request (Hot Node)
              </div>
              {pendingDecommList.length > 1 && (
                <div className="space-y-1 rounded-md border border-amber-500/30 bg-amber-950/20 p-2">
                  <div className="text-[11px] font-semibold text-amber-200">
                    {pendingDecommList.length} Pending Cold Decommission Requests:
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {pendingDecommList.map((req) => (
                      <button
                        key={req.poolId}
                        type="button"
                        onClick={() => selectPendingDecommRequest(req)}
                        className={`rounded border px-2 py-0.5 font-mono text-[10px] transition ${
                          decommPoolId === req.poolId
                            ? 'border-amber-400 bg-amber-500/25 text-amber-100'
                            : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-amber-500/50'
                        }`}
                      >
                        {req.poolLabel}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={decommPoolId}
                  onChange={(e) => setDecommPoolId(e.target.value)}
                  placeholder={state.poolWalletRegistry.pools[0]?.poolAddress || 'Enter Pool ID (mpool1...)'}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 font-mono text-xs text-white focus:border-amber-500 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={decommBusy || anyVaultMutationBusy || state.mode !== 'mainnet'}
                  onClick={() => void handleGenerateColdDecomm()}
                  className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
                >
                  Generate Hex
                </button>
              </div>
              {unsignedHex && (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span>Unsigned Hex (sign offline or open in Mintlayer AIO):</span>
                    <div className="flex items-center gap-1.5">
                      {decommDeepLinkUri && (
                        <button
                          type="button"
                          onClick={() => void copyAddress('decomm-deeplink', decommDeepLinkUri)}
                          className="rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-300 hover:bg-sky-500/25"
                        >
                          {copiedKey === 'decomm-deeplink' ? 'Link Copied!' : 'Copy AIO Deep Link'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void copyAddress('unsigned-decomm', unsignedHex)}
                        className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:border-emerald-500/60"
                      >
                        {copiedKey === 'unsigned-decomm' ? 'Copied!' : 'Copy Hex'}
                      </button>
                    </div>
                  </div>
                  <textarea
                    readOnly
                    rows={3}
                    value={unsignedHex}
                    className="w-full rounded border border-slate-700 bg-slate-950 p-2 font-mono text-[11px] text-emerald-300"
                  />
                  {decodedUnsignedPreview && (
                    <div className="space-y-1 rounded border border-amber-500/35 bg-slate-950/85 p-2.5 font-mono text-[10px]">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-amber-300 font-semibold">
                        <span>WYSIWYS Decoded Handoff Summary</span>
                        <span>
                          {decodedUnsignedPreview.ok
                            ? `${decodedUnsignedPreview.byteLength} bytes`
                            : 'Decode warning'}
                        </span>
                      </div>
                      {decodedUnsignedPreview.ok && decodedUnsignedPreview.primaryOutput ? (
                        <>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-400">Pool ID</span>
                            <span className="truncate text-slate-200">
                              {decodedUnsignedPreview.poolId || decommPoolId || '—'}
                            </span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-400">Decoded Destination</span>
                            <span
                              className={`truncate ${
                                decodedUnsignedPreview.matchesExpectedDestination === false
                                  ? 'text-rose-400 font-semibold'
                                  : 'text-amber-300'
                              }`}
                            >
                              {formatAddressPreviewEnds(
                                decodedUnsignedPreview.primaryOutput.destinationAddress
                              )}
                            </span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-400">Pledge / Staker Balance</span>
                            <span className="text-slate-200">
                              {decodedUnsignedPreview.stakerBalanceMl !== null
                                ? `${decodedUnsignedPreview.stakerBalanceMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML`
                                : 'Sync pool for exact balance'}
                            </span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-400">Decoded Return Amount</span>
                            <span className="font-semibold text-emerald-300">
                              {decodedUnsignedPreview.primaryOutput.amountMl} ML
                            </span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-400">Timelock</span>
                            <span className="text-sky-300">
                              {decodedUnsignedPreview.primaryOutput.timelockSummary}
                            </span>
                          </div>
                          <div className="flex justify-between gap-2">
                            <span className="text-slate-400">Implied Fee</span>
                            <span className="text-slate-200">
                              {decodedUnsignedPreview.impliedFeeMl !== null
                                ? `${decodedUnsignedPreview.impliedFeeMl} ML`
                                : 'Requires pool balance'}
                            </span>
                          </div>
                        </>
                      ) : (
                        <div className="text-rose-300">
                          {decodedUnsignedPreview.error || 'Unable to decode unsigned PTX fields.'}
                        </div>
                      )}
                      {decodedUnsignedPreview.warnings.map((w, idx) => (
                        <div key={idx} className="text-rose-300">
                          ⚠ {w}
                        </div>
                      ))}
                    </div>
                  )}
                  {decommQrDataUrl && (
                    <div className="flex items-center gap-3 rounded border border-slate-800 bg-slate-950/70 p-2">
                      <img
                        src={decommQrDataUrl}
                        alt="Cold Decommission QR Code for Mintlayer AIO"
                        className="h-24 w-24 rounded bg-white p-1"
                      />
                      <div className="text-[11px] text-slate-300">
                        <div className="font-semibold text-sky-300">Scan with Mintlayer AIO</div>
                        <p className="mt-0.5 text-slate-400">
                          Opens the Cold Decommission Sign &amp; Broadcast sheet directly on your phone.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-emerald-300">
                  Step 2: Paste Signed Hex from Cold Wallet &amp; Broadcast
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void pasteValue(
                      'signed-decomm',
                      'tx_hex',
                      (val) => {
                        setSignedHex(val);
                        setDecommMsg(null);
                      },
                      (reason) => setDecommMsg({ type: 'err', text: reason })
                    )
                  }
                  className={`rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
                    pastedKey === 'signed-decomm'
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                      : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-emerald-500/60'
                  }`}
                >
                  {pastedKey === 'signed-decomm' ? 'Pasted!' : 'Paste Hex'}
                </button>
              </div>
              <textarea
                rows={3}
                value={signedHex}
                onChange={(e) => setSignedHex(e.target.value)}
                placeholder="Paste the signed transaction hex returned by your offline cold wallet..."
                className="w-full rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-[11px] text-white focus:border-emerald-500 focus:outline-none"
              />
              {decodedSignedPreview && (
                <div
                  className={`space-y-1 rounded border p-2.5 font-mono text-[10px] ${
                    decodedSignedPreview.ok && decodedSignedPreview.warnings.length === 0
                      ? 'border-emerald-500/35 bg-slate-950/90'
                      : 'border-amber-500/45 bg-amber-950/20'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1 font-semibold">
                    <span className="text-emerald-300">
                      Step 2 WYSIWYS — Decoded Signed Transaction
                    </span>
                    <span
                      className={
                        decodedSignedPreview.matchesExpectedDestination === false
                          ? 'text-rose-400'
                          : decodedSignedPreview.matchesExpectedDestination === true
                            ? 'text-emerald-400'
                            : 'text-slate-400'
                      }
                    >
                      {decodedSignedPreview.matchesExpectedDestination === true
                        ? 'DEST MATCHES COLD VAULT'
                        : decodedSignedPreview.matchesExpectedDestination === false
                          ? 'DEST MISMATCH'
                          : `${decodedSignedPreview.byteLength} bytes`}
                    </span>
                  </div>
                  {decodedSignedPreview.ok && decodedSignedPreview.primaryOutput ? (
                    <>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Pool ID</span>
                        <span className="truncate text-slate-200">
                          {decodedSignedPreview.poolId || decommPoolId || '—'}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Decoded Destination</span>
                        <span
                          className={`truncate ${
                            decodedSignedPreview.matchesExpectedDestination === false
                              ? 'font-semibold text-rose-400'
                              : 'text-amber-300'
                          }`}
                        >
                          {decodedSignedPreview.primaryOutput.destinationAddress}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Pledge / Staker Amount</span>
                        <span className="text-slate-200">
                          {decodedSignedPreview.stakerBalanceMl !== null
                            ? `${decodedSignedPreview.stakerBalanceMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML`
                            : 'Sync pool for exact balance'}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Decoded Return Amount</span>
                        <span className="font-semibold text-emerald-300">
                          {decodedSignedPreview.primaryOutput.amountMl} ML
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Timelock</span>
                        <span className="text-sky-300">
                          {decodedSignedPreview.primaryOutput.timelockSummary}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Implied Fee</span>
                        <span className="text-slate-200">
                          {decodedSignedPreview.impliedFeeMl !== null
                            ? `${decodedSignedPreview.impliedFeeMl} ML`
                            : 'Requires pool balance'}
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="text-rose-300">
                      {decodedSignedPreview.error || 'Unable to decode signed transaction.'}
                    </div>
                  )}
                  {decodedSignedPreview.warnings.map((w, idx) => (
                    <div key={idx} className="text-rose-300">
                      ⚠ {w}
                    </div>
                  ))}
                </div>
              )}
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={decommBusy || anyVaultMutationBusy || !signedHex.trim() || state.mode !== 'mainnet'}
                  onClick={requestBroadcastConfirmation}
                  className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                >
                  {decommBusy ? 'Broadcasting…' : 'Broadcast Signed Transaction'}
                </button>
              </div>
            </div>
          </div>

          {decommMsg && (
            <div className={`rounded-lg border px-3 py-2 text-xs ${decommMsg.type === 'ok' ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-rose-500/40 bg-rose-500/10 text-rose-300'}`}>
              {decommMsg.text}
            </div>
          )}

          {/* Mintlayer AIO Mobile Companion Pairing (POOLOPS_INTEROP v1) */}
          <div
            data-help="mobile_companion_pairing"
            className="space-y-3 rounded-lg border border-sky-500/30 bg-[#0b1120] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-sky-300">
                  <span>Mintlayer AIO Mobile Companion Pairing (/api/poolops/v1)</span>
                  {companionPairing?.listenerRunning ? (
                    <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
                      LIVE ON PORT {companionPairing.listenPort}
                    </span>
                  ) : (
                    <span className="rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-400">
                      LOCALHOST ONLY
                    </span>
                  )}
                  {companionPairing?.lanDiscoveryActive && (
                    <span className="rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                      WI-FI AUTO-DISCOVERY ON
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  Flip the switch below to start pairing instantly (zero restart). Scan the QR code OR tap Auto-Find on Wi-Fi + enter the 6-digit code in Mintlayer AIO.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={companionBusy}
                  onClick={async () => {
                    const nextVal = !(companionPairing?.allowMobileLanAccess ?? false);
                    setCompanionBusy(true);
                    setCompanionMsg(null);
                    try {
                      const info = await api.setCompanionNetworkAccess(nextVal);
                      setCompanionPairing(info);
                      if (info.defaultBaseUrl) {
                        setCompanionBaseUrl(info.defaultBaseUrl);
                      }
                      setCompanionMsg({
                        type: 'ok',
                        text: nextVal
                          ? `Mobile Companion is LIVE on port ${info.listenPort} (zero restart). Scan the QR code or enter the 6-digit code on your phone. Desktop HUD & vault stay localhost-only.`
                          : 'Mobile Companion listener stopped. Only localhost access is active.',
                      });
                    } catch (err) {
                      setCompanionMsg({
                        type: 'err',
                        text: err instanceof Error ? err.message : 'Unable to toggle mobile companion.',
                      });
                    } finally {
                      setCompanionBusy(false);
                    }
                  }}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors disabled:opacity-40 ${
                    companionPairing?.allowMobileLanAccess
                      ? 'border border-emerald-500/50 bg-emerald-600 text-white hover:bg-emerald-500'
                      : 'border border-sky-500/50 bg-sky-600 text-white hover:bg-sky-500'
                  }`}
                >
                  {companionPairing?.allowMobileLanAccess
                    ? 'Mobile Companion: ON'
                    : 'Enable Mobile Companion'}
                </button>
                <button
                  type="button"
                  disabled={companionBusy}
                  onClick={async () => {
                    setCompanionBusy(true);
                    setCompanionMsg(null);
                    try {
                      const info = await api.rotateCompanionToken(companionBaseUrl.trim() || undefined);
                      setCompanionPairing(info);
                      setCompanionMsg({ type: 'ok', text: 'Rotated read-only Bearer token. Previous mobile tokens are invalidated.' });
                    } catch (err) {
                      setCompanionMsg({ type: 'err', text: err instanceof Error ? err.message : 'Token rotation failed.' });
                    } finally {
                      setCompanionBusy(false);
                    }
                  }}
                  className="rounded border border-sky-500/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
                >
                  Rotate Token
                </button>
                <button
                  type="button"
                  disabled={companionBusy || !companionPairing?.active}
                  onClick={async () => {
                    setCompanionBusy(true);
                    setCompanionMsg(null);
                    try {
                      const info = await api.revokeCompanionToken(companionBaseUrl.trim() || undefined);
                      setCompanionPairing(info);
                      setCompanionMsg({ type: 'ok', text: 'Revoked mobile companion token immediately.' });
                    } catch (err) {
                      setCompanionMsg({ type: 'err', text: err instanceof Error ? err.message : 'Revoke failed.' });
                    } finally {
                      setCompanionBusy(false);
                    }
                  }}
                  className="rounded border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-40"
                >
                  Revoke
                </button>
              </div>
            </div>

            {companionPairing && (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                {/* Method 1: Instant QR Code Scan */}
                <div className="flex flex-col items-center justify-center rounded-lg border border-slate-800 bg-slate-950/70 p-3 md:col-span-4">
                  {companionPairing.pairingQrDataUrl ? (
                    <img
                      src={companionPairing.pairingQrDataUrl}
                      alt="Mintlayer AIO Pairing QR Code"
                      className="h-44 w-44 rounded-lg bg-white p-1.5 shadow"
                    />
                  ) : (
                    <div className="flex h-44 w-44 items-center justify-center rounded-lg border border-dashed border-slate-700 p-2 text-center text-[11px] text-slate-400">
                      Click New 6-Digit Code to generate a 3-min single-use pairing QR
                    </div>
                  )}
                  <div className="mt-2 text-center text-[11px] font-semibold text-sky-300">
                    Option 1: Scan QR in Mintlayer AIO
                  </div>
                  <div className="text-center text-[10px] text-slate-400">
                    Stake tab → Pair PoolOps Node → Scan QR
                  </div>
                </div>

                {/* Method 2: 6-Digit Wi-Fi Code + Auto-Detected Network Selector */}
                <div className="space-y-3 md:col-span-8">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-[11px] font-semibold text-emerald-300">
                          Option 2: 6-Digit Wi-Fi Pairing Code (No Camera Needed)
                        </div>
                        <p className="text-[10px] text-slate-400">
                          In Mintlayer AIO, tap Pair PoolOps Node → Wi-Fi Code → tap this PC → enter the 6 digits.
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={companionBusy}
                        onClick={async () => {
                          setCompanionBusy(true);
                          setCompanionMsg(null);
                          try {
                            const info = await api.generateCompanionPairCode(companionBaseUrl.trim() || undefined);
                            setCompanionPairing(info);
                          } catch (err) {
                            setCompanionMsg({
                              type: 'err',
                              text: err instanceof Error ? err.message : 'Unable to generate 6-digit code.',
                            });
                          } finally {
                            setCompanionBusy(false);
                          }
                        }}
                        className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-40"
                      >
                        New 6-Digit Code
                      </button>
                    </div>
                    {(() => {
                      const remainingSec = companionPairing.pairCodeExpiresAtMs
                        ? Math.max(0, Math.ceil((companionPairing.pairCodeExpiresAtMs - pairCodeNowMs) / 1000))
                        : 0;
                      const formattedCode =
                        companionPairing.pairCode && remainingSec > 0
                          ? `${companionPairing.pairCode.slice(0, 3)} ${companionPairing.pairCode.slice(3)}`
                          : null;
                      return formattedCode ? (
                        <div className="mt-2 flex items-center justify-between rounded border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
                          <span className="font-mono text-xl font-bold tracking-[0.25em] text-emerald-300">
                            {formattedCode}
                          </span>
                          <span className="font-mono text-[11px] text-emerald-200/80">
                            Single-use · expires in {remainingSec}s
                          </span>
                        </div>
                      ) : (
                        <div className="mt-2 rounded border border-slate-800 bg-slate-900/60 px-3 py-2 text-[11px] text-slate-400">
                          Click <strong className="text-slate-200">New 6-Digit Code</strong> (or turn Mobile Companion ON) to generate a 3-minute pairing PIN.
                        </div>
                      );
                    })()}
                  </div>

                  {/* Network Origin Selector (Home Wi-Fi vs Tailscale Away-From-Home) */}
                  <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div className="text-[11px] font-semibold text-slate-200">
                      Network Address Embedded in QR &amp; Deep Link
                    </div>
                    {companionPairing.detectedBaseUrls.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {companionPairing.detectedBaseUrls.map((cand) => (
                          <button
                            key={cand.url}
                            type="button"
                            disabled={companionBusy}
                            onClick={() => {
                              setCompanionBaseUrl(cand.url);
                              void loadCompanionPairing(cand.url);
                            }}
                            className={`rounded border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                              companionBaseUrl.trim() === cand.url
                                ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                                : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-sky-500/50'
                            }`}
                          >
                            {cand.label}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={companionBaseUrl}
                        onChange={(e) => setCompanionBaseUrl(e.target.value)}
                        placeholder="https://your-pc.tailnet.ts.net or https://192.168.x.y:3001"
                        className="min-w-[200px] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={companionBusy}
                        onClick={() => void loadCompanionPairing(companionBaseUrl)}
                        className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:border-sky-500/60 disabled:opacity-40"
                      >
                        Update QR
                      </button>
                      {companionPairing.pairingUri && (
                        <button
                          type="button"
                          onClick={() => void copyAddress('companion-pair-uri', companionPairing.pairingUri || '', true)}
                          className="rounded-lg bg-sky-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
                        >
                          {copiedKey === 'companion-pair-uri' ? 'URI Copied (30s)!' : 'Copy URI'}
                        </button>
                      )}
                    </div>
                    {companionPairing.certFingerprintSha256 && (
                      <div className="rounded border border-sky-500/30 bg-sky-950/20 px-2.5 py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[10px] font-semibold uppercase tracking-wide text-sky-300">
                            TLS Cert SHA-256 Fingerprint (Required for LAN Wi-Fi Code / Manual Pairing)
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              void copyAddress(
                                'companion-cert-fp',
                                companionPairing.certFingerprintSha256 || '',
                                false
                              )
                            }
                            className="rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-200 hover:bg-sky-500/25"
                          >
                            {copiedKey === 'companion-cert-fp' ? 'TLS Pin Copied!' : 'Copy TLS Pin'}
                          </button>
                        </div>
                        <div className="mt-1 break-all font-mono text-[10px] text-slate-200 select-all">
                          {companionPairing.certFingerprintSha256}
                        </div>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10px] text-slate-400">
                      <span>Node: <strong className="text-slate-200">{companionPairing.nodeId}</strong></span>
                      <span>Token: <strong className={companionPairing.active ? 'text-emerald-300' : 'text-rose-300'}>{companionPairing.maskedToken}</strong></span>
                      {typeof companionPairing.pairedDeviceCount === 'number' && (
                        <span>Paired: <strong className="text-slate-200">{companionPairing.pairedDeviceCount}</strong></span>
                      )}
                      <span>HUD &amp; Vault: <strong className="text-emerald-300">127.0.0.1 only</strong></span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-slate-400">
                      <strong className="text-slate-300">Home Wi-Fi tip:</strong> Keep your Windows Wi-Fi network profile set to{' '}
                      <strong className="text-slate-200">Private</strong> (Windows Settings &rarr; Network &amp; internet &rarr; Wi-Fi) so Windows Firewall allows local phone discovery and pairing.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {companionPairing?.listenerError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-xs text-rose-200"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <div className="font-semibold text-rose-300">Mobile Companion Listener Error</div>
                  <div className="mt-0.5 text-[11px]">{companionPairing.listenerError}</div>
                </div>
              </div>
            )}

            {companionMsg && (
              <div className={`rounded border px-2.5 py-1.5 text-[11px] ${companionMsg.type === 'ok' ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' : 'border-rose-500/40 bg-rose-500/10 text-rose-300'}`}>
                {companionMsg.text}
              </div>
            )}
          </div>
        </section>

        {/* Staging / Funding Vault */}
        <section
          data-help="staging_vault"
          className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5"
        >
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              Staging / Funding Vault
            </h2>
            <span
              className={`font-mono text-[11px] font-semibold ${
                isLiveRpc ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {isLiveRpc ? 'LIVE wallet-rpc-daemon' : 'SIMULATED'}
            </span>
          </div>

          <div className="space-y-2 text-xs">
            <div className="flex justify-between">
              <span className="text-slate-400">Staging Vault Available</span>
              <span className="font-mono text-sm font-semibold text-emerald-400">
                {formatMl(state.vault.stagingVaultBalanceMl, state.mode)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">
                Required for {state.globalConfig.targetPoolCount} Pool(s) (Pledge + Self-Delg + {state.vault.feeBufferPerPoolMl} ML fee)
              </span>
              <span className="font-mono text-slate-200">
                {formatMl(state.vault.requiredFundingMl, state.mode)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Reference Valuation</span>
              <span className="font-mono text-slate-400">
                {formatUsd(state.vault.stagingVaultBalanceMl * state.globalConfig.referenceMlUsdPrice)}
              </span>
            </div>
            <div className="flex justify-between border-t border-slate-800 pt-2">
              <span className="text-slate-400">Funding Readiness</span>
              <span
                className={`font-mono font-semibold ${
                  shortfall === 0 ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                {shortfall === 0
                  ? 'Fully Funded'
                  : `Need +${formatMl(shortfall, state.mode)}`}
              </span>
            </div>
          </div>

          {state.mode === 'mainnet' ? (
            <div className="rounded-lg border border-sky-500/30 bg-sky-950/20 px-3 py-2.5 text-xs text-sky-200">
              <strong className="text-white">Live Mainnet Funding:</strong> Synthetic staging deposits are disabled on Mainnet. Send real Mainnet ML directly to your{' '}
              <strong className="text-emerald-300">Real Mainnet PC Funding Address (Account 0)</strong> in the Live PC Hot Staking &amp; Harvester Wallet panel above.
            </div>
          ) : (
            <div className="flex items-center gap-2 pt-1">
              <input
                type="number"
                min={1000}
                step={10000}
                value={depositAmt}
                onChange={(e) => setDepositAmt(Math.max(0, Number(e.target.value) || 0))}
                className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="button"
                disabled={anyVaultMutationBusy}
                onClick={() => void handleDepositStaging()}
                className="shrink-0 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-40"
              >
                {busyAction === 'deposit_staging' ? 'Funding…' : '+ Fund Staging'}
              </button>
            </div>
          )}
          {depositMsg && (
            <p className={`text-xs ${depositMsg.type === 'err' ? 'text-rose-300' : 'text-emerald-300'}`}>
              {depositMsg.text}
            </p>
          )}
        </section>
      </div>

      {/* Tier 2 #13: Backup Hygiene, Drift & Cloud-Sync Guard */}
      <section
        className={`space-y-4 rounded-xl border p-5 ${
          backupGuard.exposedBackupFiles.length > 0 || backupGuard.lastIntegrityOk === false
            ? 'border-rose-500/60 bg-rose-950/20'
            : backupGuard.backupDrifted || Boolean(backupGuard.cloudScanError)
              ? 'border-amber-500/45 bg-amber-950/15'
              : 'border-slate-800 bg-[#111827]'
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3.5">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <ShieldCheck
                className={`h-4 w-4 ${
                  backupGuard.exposedBackupFiles.length > 0 || backupGuard.lastIntegrityOk === false
                    ? 'text-rose-400'
                    : backupGuard.backupDrifted || Boolean(backupGuard.cloudScanError)
                      ? 'text-amber-400'
                      : Boolean(backupGuard.lastBackupMeta) && !backupGuard.backupDrifted
                        ? 'text-emerald-400'
                        : 'text-sky-400'
                }`}
              />
              <h2 className="font-display text-base font-semibold text-white">
                Backup Hygiene, Drift &amp; Cloud-Sync Guard
              </h2>
              {backupGuard.exposedBackupFiles.length > 0 && (
                <span className="rounded border border-rose-500/60 bg-rose-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-rose-200">
                  {backupGuard.exposedBackupFiles.length} Exposed File
                  {backupGuard.exposedBackupFiles.length === 1 ? '' : 's'}
                </span>
              )}
              {backupGuard.backupDrifted ? (
                <span className="rounded border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-amber-200">
                  Backup Drift
                </span>
              ) : backupGuard.lastBackupMeta ? (
                <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-emerald-300">
                  Up to Date
                </span>
              ) : (
                <span className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-slate-300">
                  No Backup Recorded
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              Detects stale backups after pool or cold-address changes, runs weekly local vault integrity verification, maintains rotated DPAPI-sealed config snapshots, and scans OneDrive/Desktop/Downloads for exposed recovery files.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={backupGuardBusy !== null}
              onClick={() => void handleRunBackupGuardScan()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${backupGuardBusy === 'scan' ? 'animate-spin' : ''}`}
              />
              <span>
                {backupGuardBusy === 'scan' ? 'Scanning…' : 'Run Backup & Cloud Scan Now'}
              </span>
            </button>
            <button
              type="button"
              disabled={backupGuardBusy !== null}
              onClick={() => void handleCreateConfigSnapshot()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
            >
              <Archive className="h-3.5 w-3.5" />
              <span>
                {backupGuardBusy === 'snapshot'
                  ? 'Saving Snapshot…'
                  : 'Save Encrypted Config Snapshot Now'}
              </span>
            </button>
          </div>
        </div>

        {backupGuardNotice && (
          <div
            className={`rounded-lg border px-3.5 py-2 text-xs ${
              backupGuardNotice.tone === 'err'
                ? 'border-rose-500/50 bg-rose-950/35 text-rose-200'
                : backupGuardNotice.tone === 'warn'
                  ? 'border-amber-500/45 bg-amber-950/25 text-amber-200'
                  : backupGuardNotice.tone === 'ok'
                    ? 'border-emerald-500/40 bg-emerald-950/25 text-emerald-200'
                    : 'border-slate-700 bg-slate-900/70 text-slate-200'
            }`}
          >
            {backupGuardNotice.text}
          </div>
        )}

        {/* 1. Cloud-Sync Exposure Warning Banner */}
        <div
          data-help="vault_cloud_sync_warning"
          className={`rounded-lg border p-3.5 text-xs ${
            backupGuard.exposedBackupFiles.length > 0
              ? 'border-rose-500/65 bg-rose-950/40 text-rose-100'
              : backupGuard.cloudScanError
                ? 'border-amber-500/45 bg-amber-950/25 text-amber-100'
                : !backupGuard.config.cloudSyncScanEnabled
                  ? 'border-slate-800 bg-[#0b1120] text-slate-300'
                  : backupGuard.lastCloudScanAt
                    ? 'border-emerald-500/35 bg-emerald-950/15 text-emerald-100'
                    : 'border-slate-800 bg-[#0b1120] text-slate-300'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2.5">
              {backupGuard.exposedBackupFiles.length > 0 ? (
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              ) : backupGuard.cloudScanError ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              ) : backupGuard.config.cloudSyncScanEnabled && backupGuard.lastCloudScanAt ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              ) : (
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
              )}
              <div className="space-y-1">
                <div className="font-semibold text-white">
                  {backupGuard.exposedBackupFiles.length > 0
                    ? `Cloud-Sync / Downloads Exposure Warning (${backupGuard.exposedBackupFiles.length} Sensitive File${backupGuard.exposedBackupFiles.length === 1 ? '' : 's'} Found)`
                    : backupGuard.cloudScanError
                      ? 'Cloud-Sync Exposure Scan Unverified'
                      : !backupGuard.config.cloudSyncScanEnabled
                        ? 'Cloud-Sync & Downloads Exposure Scan Disabled'
                        : backupGuard.lastCloudScanAt
                          ? 'No Exposed Backup or Recovery Files Found in OneDrive / Desktop / Downloads'
                          : 'Cloud-Sync & Downloads Exposure Scan Pending'}
                </div>
                {backupGuard.exposedBackupFiles.length > 0 && (
                  <p className="text-[11px] text-rose-200/95">
                    Move these files to offline encrypted USB / paper storage immediately and delete them from synced or shared Windows folders:
                  </p>
                )}
                {backupGuard.cloudScanError && (
                  <p className="text-[11px] text-amber-200/90">{backupGuard.cloudScanError}</p>
                )}
              </div>
            </div>
            <span className="font-mono text-[10px] text-slate-400">
              {backupGuard.lastCloudScanAt
                ? `Scanned ${new Date(backupGuard.lastCloudScanAt).toLocaleTimeString()}`
                : 'Not scanned yet'}
            </span>
          </div>

          {backupGuard.exposedBackupFiles.length > 0 && (
            <div className="mt-2.5 space-y-1.5">
              {backupGuard.exposedBackupFiles.map((file, idx) => (
                <div
                  key={`${file.folderCategory}-${file.fileName}-${idx}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-rose-500/45 bg-[#0b1120] px-3 py-2 text-[11px]"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-semibold text-white">{file.fileName}</span>
                      <span className="rounded border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-200">
                        {file.folderCategory}
                      </span>
                    </div>
                    <div className="text-[10px] text-rose-200/90">{file.riskReason}</div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-slate-400">
                    {formatCompactBytes(file.sizeBytes)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 2. Backup Drift Banner */}
        <div
          data-help="vault_backup_drift"
          className={`rounded-lg border p-3.5 text-xs ${
            backupGuard.backupDrifted
              ? 'border-amber-500/50 bg-amber-950/25 text-amber-100'
              : backupGuard.lastBackupMeta
                ? 'border-emerald-500/35 bg-emerald-950/15 text-emerald-100'
                : 'border-slate-800 bg-[#0b1120] text-slate-300'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2.5">
              {backupGuard.backupDrifted ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              ) : backupGuard.lastBackupMeta ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              ) : (
                <Clock className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
              )}
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-white">Backup Drift Detection</span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                      backupGuard.backupDrifted
                        ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                        : backupGuard.lastBackupMeta
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-700 bg-slate-800 text-slate-300'
                    }`}
                  >
                    {backupGuard.backupDrifted
                      ? 'Export Fresh Backup Recommended'
                      : backupGuard.lastBackupMeta
                        ? 'Up to Date'
                        : 'No Backup Recorded Yet'}
                  </span>
                </div>
                {backupGuard.backupDrifted && backupGuard.driftReasons.length > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-amber-200/95">
                    {backupGuard.driftReasons.map((reason, idx) => (
                      <li key={idx}>{reason}</li>
                    ))}
                  </ul>
                ) : backupGuard.lastBackupMeta ? (
                  <p className="text-[11px] text-emerald-200/90">
                    Last encrypted <span className="font-mono">.mlvault</span> export matches your current fleet ({backupGuard.currentPoolCount} pool{backupGuard.currentPoolCount === 1 ? '' : 's'}) and anchored Cold Decommission address.
                  </p>
                ) : (
                  <p className="text-[11px] text-slate-400">
                    Export an encrypted <span className="font-mono text-slate-300">.mlvault</span> backup below to establish a baseline for fleet &amp; cold-address drift detection.
                  </p>
                )}
              </div>
            </div>

            <div className="text-right font-mono text-[10px] text-slate-400">
              <div>
                Current Pools: <strong className="text-slate-200">{backupGuard.currentPoolCount}</strong>
              </div>
              <div>
                {backupGuard.lastBackupMeta
                  ? `Last Export: ${new Date(backupGuard.lastBackupMeta.exportedAt).toLocaleDateString()} (${backupGuard.lastBackupMeta.poolCountAtExport} pools)`
                  : 'Last Export: None'}
              </div>
            </div>
          </div>
        </div>

        {/* 3. Scheduled Integrity Check, Encrypted Local Config Snapshots & Guard Toggles */}
        <div
          data-help="vault_config_snapshots"
          className="grid grid-cols-1 gap-4 lg:grid-cols-12"
        >
          {/* Left: Scheduled Integrity Telemetry + Rotated DPAPI Config Snapshots */}
          <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Archive className="h-4 w-4 text-sky-400" />
                <span>Scheduled Integrity Check &amp; Encrypted Config Snapshots</span>
              </div>
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                  backupGuard.lastIntegrityOk === true
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : backupGuard.lastIntegrityOk === false
                      ? 'border-rose-500/55 bg-rose-500/20 text-rose-200'
                      : 'border-slate-700 bg-slate-800 text-slate-300'
                }`}
              >
                {backupGuard.lastIntegrityOk === true
                  ? 'Integrity PASS'
                  : backupGuard.lastIntegrityOk === false
                    ? 'Integrity FAIL'
                    : 'Not Yet Verified'}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-3">
              <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                <div className="text-[10px] text-slate-400">Last Scheduled Check</div>
                <div className="mt-0.5 font-semibold text-slate-200">
                  {backupGuard.lastScheduledIntegrityCheckAt
                    ? new Date(backupGuard.lastScheduledIntegrityCheckAt).toLocaleString()
                    : 'Never'}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                <div className="text-[10px] text-slate-400">Next Scheduled Check</div>
                <div className="mt-0.5 font-semibold text-sky-300">
                  {backupGuard.nextScheduledIntegrityCheckAt
                    ? new Date(backupGuard.nextScheduledIntegrityCheckAt).toLocaleDateString()
                    : backupGuard.config.scheduledIntegrityCheckEnabled
                      ? `Every ${backupGuard.config.integrityCheckIntervalDays}d`
                      : 'Disabled'}
                </div>
              </div>
              <div className="rounded border border-slate-800 bg-[#111827] px-2.5 py-2">
                <div className="text-[10px] text-slate-400">Rotated Snapshots</div>
                <div className="mt-0.5 font-semibold text-emerald-300">
                  {backupGuard.configSnapshots.length} / {backupGuard.config.maxConfigSnapshots}
                </div>
              </div>
            </div>

            <p className="text-[11px] leading-relaxed text-slate-400">
              {backupGuard.lastIntegrityDetail}
            </p>

            {/* Rotated DPAPI Config Snapshot List */}
            {backupGuard.configSnapshots.length > 0 ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  <span>Stored Local Config Snapshots (Isolated user-data)</span>
                  {backupGuard.lastSnapshotAt && (
                    <span className="font-mono font-normal normal-case text-slate-500">
                      Latest {new Date(backupGuard.lastSnapshotAt).toLocaleTimeString()}
                    </span>
                  )}
                </div>
                <div className="max-h-36 space-y-1 overflow-y-auto pr-1">
                  {backupGuard.configSnapshots.map((snap) => (
                    <div
                      key={snap.fileName}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#111827] px-2.5 py-1.5 font-mono text-[10px]"
                    >
                      <span className="truncate text-slate-200" title={snap.fileName}>
                        {snap.fileName}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-slate-400">
                          {new Date(snap.createdAt).toLocaleDateString()} ·{' '}
                          {formatCompactBytes(snap.sizeBytes)}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${
                            snap.dpapiSealed
                              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                              : 'border-slate-700 bg-slate-800 text-slate-400'
                          }`}
                        >
                          {snap.dpapiSealed ? 'DPAPI Sealed' : 'Unsealed'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded border border-slate-800 bg-[#111827] px-3 py-2 text-[11px] text-slate-400">
                No rotated config snapshots saved yet. Click{' '}
                <strong className="text-slate-200">Save Encrypted Config Snapshot Now</strong> to store a DPAPI-sealed local snapshot inside isolated{' '}
                <span className="font-mono text-slate-300">user-data</span>.
              </div>
            )}
          </div>

          {/* Right: Automated Backup Guard Toggles */}
          <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#0b1120] px-4 py-1 lg:col-span-5">
            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">
                  Weekly Vault Integrity Check ({backupGuard.config.integrityCheckIntervalDays}d)
                </div>
                <p className="text-[11px] text-slate-400">
                  Automatically runs the 5-point AES-256-GCM / DPAPI cryptographic self-check on your local vault file on schedule.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Weekly Vault Integrity Check"
                aria-checked={backupGuard.config.scheduledIntegrityCheckEnabled}
                disabled={backupGuardBusy !== null}
                onClick={() =>
                  void handleToggleBackupGuardConfig(
                    'scheduledIntegrityCheckEnabled',
                    'Weekly Vault Integrity Check'
                  )
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  backupGuard.config.scheduledIntegrityCheckEnabled
                    ? 'bg-emerald-600'
                    : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    backupGuard.config.scheduledIntegrityCheckEnabled
                      ? 'translate-x-6'
                      : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">
                  Encrypted Local Config Snapshots (DPAPI)
                </div>
                <p className="text-[11px] text-slate-400">
                  Maintains up to {backupGuard.config.maxConfigSnapshots} rotated DPAPI-sealed configuration snapshots inside isolated user-data (zero plaintext seeds).
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Encrypted Local Config Snapshots"
                aria-checked={backupGuard.config.configSnapshotsEnabled}
                disabled={backupGuardBusy !== null}
                onClick={() =>
                  void handleToggleBackupGuardConfig(
                    'configSnapshotsEnabled',
                    'Encrypted Local Config Snapshots'
                  )
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  backupGuard.config.configSnapshotsEnabled ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    backupGuard.config.configSnapshotsEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>

            <div className="flex items-start justify-between gap-3 py-3">
              <div className="space-y-0.5 text-xs">
                <div className="font-semibold text-white">
                  Cloud-Sync &amp; Downloads Exposure Scan
                </div>
                <p className="text-[11px] text-slate-400">
                  Checks OneDrive/Documents, Desktop, and Downloads for lingering{' '}
                  <span className="font-mono text-slate-300">.mlvault</span> or recovery text files and warns immediately (read-only, filenames only).
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-label="Cloud-Sync and Downloads Exposure Scan"
                aria-checked={backupGuard.config.cloudSyncScanEnabled}
                disabled={backupGuardBusy !== null}
                onClick={() =>
                  void handleToggleBackupGuardConfig(
                    'cloudSyncScanEnabled',
                    'Cloud-Sync & Downloads Exposure Scan'
                  )
                }
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
                  backupGuard.config.cloudSyncScanEnabled ? 'bg-emerald-600' : 'bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    backupGuard.config.cloudSyncScanEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: 1-Click Encrypted .mlvault Backup Export + Quick Vault Integrity & Backup Verification */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: 1-Click Encrypted .mlvault Export & Guided Integrity Copy */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Step 1 &amp; 2: 1-Click Encrypted .mlvault Backup &amp; Integrity Copy
              </h2>
              <p className="text-xs text-slate-400">
                Sealed File:{' '}
                <span className="font-mono text-slate-300">
                  {state.vault.encryptedAtRestPathDisplay}
                </span>{' '}
                · SHA-256:{' '}
                <span className="font-mono font-semibold text-sky-300">
                  {state.vault.vaultChecksumSha256.slice(0, 12).toUpperCase()}
                </span>
              </p>
            </div>
            <button
              type="button"
              disabled={!revealedBackup && anyVaultMutationBusy}
              onClick={() => void handleRevealBackup()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#0b1120] px-3 py-1.5 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-800 disabled:opacity-40"
            >
              {revealedBackup ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              <span>
                {revealedBackup
                  ? `Hide 24-Word Phrase${revealSecondsLeft > 0 ? ` (${revealSecondsLeft}s)` : ''}`
                  : 'Inspect 24-Word Phrase'}
              </span>
            </button>
          </div>

          {revealedBackup && (
            <div
              onCopy={(e) => e.preventDefault()}
              onCut={(e) => e.preventDefault()}
              className="select-none space-y-3 rounded-lg border border-slate-700 bg-[#0b1120] p-4"
            >
              {contentProtectionInfo.active ? (
                <div className="flex items-center gap-1.5 rounded border border-emerald-500/35 bg-emerald-950/35 px-2.5 py-1.5 text-[11px] text-emerald-200">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span>
                    Anti-screen-capture shield active — hidden from screenshots, screen-sharing, and Windows Recall.
                  </span>
                </div>
              ) : (
                <div className="flex items-center gap-1.5 rounded border border-rose-500/45 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-200">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                  <span>
                    Warning: Anti-screen-capture shield is OFF
                    {contentProtectionInfo.isDesktop
                      ? ' (enable Screen-Capture Shield in PC & VPN Protection)'
                      : ' (browser/dev mode cannot block OS screen capture)'}{' '}
                    — confirm no screen-sharing or recording software is running.
                  </span>
                </div>
              )}
              <div className="grid grid-cols-2 gap-1.5 font-mono text-xs sm:grid-cols-4">
                {revealedBackup.words.map((w, i) => (
                  <div
                    key={`${i}-${w}`}
                    className={`rounded border px-2 py-1 ${
                      i + 1 === idxA || i + 1 === idxB
                        ? 'border-sky-500/50 bg-sky-500/10 text-sky-200'
                        : 'border-slate-800 bg-[#111827] text-slate-200'
                    }`}
                  >
                    <span className="mr-1.5 text-slate-500">{String(i + 1).padStart(2, '0')}.</span>
                    <span>{w}</span>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-2.5">
                <button
                  type="button"
                  data-help="copy_checksum_badge"
                  disabled={anyVaultMutationBusy}
                  onClick={() => void handleCopyWithIntegrityCheck()}
                  className="inline-flex items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-40"
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span>Copy with SHA-256 Integrity Check</span>
                </button>
                {clipboardStatus && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-xs text-emerald-400">
                      <ClipboardCheck className="h-3.5 w-3.5" />
                      <span>
                        SHA256:{clipboardStatus.verifiedSha256} Verified · History Excluded · Auto-clears in{' '}
                        {clipboardStatus.secondsLeft}s
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (clipIntervalRef.current) {
                          window.clearInterval(clipIntervalRef.current);
                          clipIntervalRef.current = null;
                        }
                        setClipboardStatus(null);
                        void clearClipboardSafe();
                      }}
                      className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300 hover:bg-rose-500/25"
                    >
                      Clear Now
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Encrypted .mlvault Passphrase Export */}
          <div className="space-y-3 pt-1">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px]">
              <span className="text-slate-400">Vault Key Origin</span>
              <span
                className={`font-mono font-semibold ${
                  state.vault.keyOrigin === 'wallet_rpc_daemon_mainnet'
                    ? 'text-emerald-300'
                    : 'text-amber-300'
                }`}
              >
                {state.vault.keyOriginLabel}
              </span>
            </div>
            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs text-slate-300">
                  Backup Encryption Passphrase (AES-256-GCM + scrypt N=32768 · Min 10 chars)
                </label>
                <button
                  type="button"
                  onClick={() => {
                    const generated = generateStrongPassphrase();
                    setPassphrase(generated);
                    setShowPassphrase(true);
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-300 hover:text-sky-200"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>Generate Strong Passphrase</span>
                </button>
              </div>
              <div className="relative">
                <input
                  type={showPassphrase ? 'text' : 'password'}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  onCut={(e) => e.preventDefault()}
                  onCopy={(e) => {
                    e.preventDefault();
                    if (!showPassphrase || !passphrase) return;
                    const el = e.currentTarget;
                    const selected =
                      passphrase.slice(el.selectionStart ?? 0, el.selectionEnd ?? passphrase.length) ||
                      passphrase;
                    void writeClipboardTextSafe(selected, { sensitive: true, ttlMs: 30_000 });
                  }}
                  placeholder="Enter or generate a strong offline backup passphrase"
                  className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 pr-10 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowPassphrase((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                  aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                >
                  {showPassphrase ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>

            <label className="flex items-start gap-2.5 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={includeRecoverySheet}
                onChange={(e) => setIncludeRecoverySheet(e.target.checked)}
                className="mt-0.5 rounded border-slate-600 bg-slate-900"
              />
              <span>
                Also download human-readable <span className="font-mono text-slate-200">RECOVERY_INSTRUCTIONS.txt</span> (contains plaintext 24 words for paper printing).
              </span>
            </label>

            {includeRecoverySheet && (
              <label className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                <input
                  type="checkbox"
                  checked={ackOfflineStorage}
                  onChange={(e) => setAckOfflineStorage(e.target.checked)}
                  className="mt-0.5 rounded border-amber-500 bg-slate-900"
                />
                <span>
                  I understand RECOVERY_INSTRUCTIONS.txt must be printed or stored offline only and never uploaded to cloud storage.
                </span>
              </label>
            )}

            {exportStatus && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  exportStatus.type === 'ok'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                }`}
              >
                {exportStatus.text}
                {exportStatus.bundleSha256 && (
                  <span className="ml-2 font-mono text-sky-300">
                    Bundle SHA256:{exportStatus.bundleSha256}
                  </span>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-help="mlvault_export"
                disabled={anyVaultMutationBusy}
                onClick={() => void handleExportBundle()}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-emerald-500 disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                <span>
                  {busyAction === 'export_bundle'
                    ? 'Exporting .mlvault…'
                    : '1-Click Export Encrypted .mlvault'}
                </span>
              </button>

              {lastExportedBundleJson && (
                <button
                  type="button"
                  onClick={() => void handleVerifyBundleFile(lastExportedBundleJson, passphrase)}
                  disabled={verifyingBundle || anyVaultMutationBusy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3.5 py-2 text-xs font-semibold text-sky-200 whitespace-nowrap hover:bg-sky-500/25 disabled:opacity-50"
                >
                  <FileCheck2 className="h-3.5 w-3.5" />
                  <span>{verifyingBundle ? 'Verifying…' : 'Quick-Verify Exported Backup'}</span>
                </button>
              )}
            </div>
          </div>

          {/* Quick Verification Check for Any .mlvault Backup File */}
          <div
            data-help="verify_mlvault_bundle"
            className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileCheck2 className="h-4 w-4 text-sky-400" />
                <span className="text-xs font-semibold text-white">
                  Quick .mlvault Backup Verification Check
                </span>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700">
                <Upload className="h-3 w-3 text-sky-400" />
                <span>{verifyBundleName || 'Select .mlvault File'}</span>
                <input
                  type="file"
                  accept=".mlvault,.json"
                  className="hidden"
                  onChange={(e) => void handleBundleFilePicked(e.target.files?.[0] ?? null)}
                />
              </label>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={verifyPassphrase}
                onChange={(e) => setVerifyPassphrase(e.target.value)}
                onCopy={(e) => e.preventDefault()}
                onCut={(e) => e.preventDefault()}
                placeholder="Enter passphrase to test .mlvault decryption"
                className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 text-xs text-white focus:border-sky-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void handleVerifyBundleFile()}
                disabled={verifyingBundle || anyVaultMutationBusy || !verifyBundleJson}
                className="shrink-0 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500 disabled:opacity-40"
              >
                {verifyingBundle ? 'Checking…' : 'Verify .mlvault'}
              </button>
            </div>

            {bundleVerifyResult && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  bundleVerifyResult.verified
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                    : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                }`}
              >
                <div className="font-semibold">
                  {bundleVerifyResult.verified
                    ? bundleVerifyResult.matchesActiveVault
                      ? 'PASS — Encrypted .mlvault Verified & Matches Active Vault'
                      : 'PASS — Encrypted .mlvault Valid (Different Vault Checksum)'
                    : 'FAILED — Backup Verification Error'}
                </div>
                <p className="mt-0.5 text-[11px] opacity-90">{bundleVerifyResult.message}</p>
                {bundleVerifyResult.vaultChecksumShort && (
                  <div className="mt-1 font-mono text-[11px] text-sky-300">
                    Checksum: {bundleVerifyResult.vaultChecksumShort} ·{' '}
                    {bundleVerifyResult.kdfUsed || 'scrypt'} + {bundleVerifyResult.cipher} · Origin:{' '}
                    {bundleVerifyResult.keyOrigin || 'local_simulation_vault'}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Right: Step 3 — 2-Word Spot-Check Gate + 1-Click Local Vault Integrity Check */}
        <div className="space-y-6 lg:col-span-5">
          {/* Local Vault Cryptographic Integrity Self-Check */}
          <section
            data-help="vault_integrity_check"
            className="space-y-3 rounded-xl border border-slate-800 bg-[#111827] p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <ShieldCheck
                  className={`h-4 w-4 ${
                    integrityReport?.verified ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                />
                <h2 className="font-display text-base font-semibold text-white">
                  Local Vault Integrity Check
                </h2>
              </div>
              <button
                type="button"
                onClick={() => void handleRunVaultIntegrityCheck()}
                disabled={verifyingIntegrity || anyVaultMutationBusy}
                className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300 whitespace-nowrap hover:bg-emerald-500/25 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${verifyingIntegrity ? 'animate-spin' : ''}`} />
                <span>{verifyingIntegrity ? 'Checking…' : 'Run Quick Check'}</span>
              </button>
            </div>

            {integrityError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
              >
                {integrityError}
              </div>
            )}

            {integrityReport && (
              <div className="space-y-2">
                <div
                  className={`rounded-lg border px-3 py-2 text-xs ${
                    integrityReport.verified
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                      : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                  }`}
                >
                  <div className="font-semibold text-white">{integrityReport.summary}</div>
                  <div className="mt-0.5 font-mono text-[10px] text-slate-300">
                    Vault {integrityReport.vaultChecksumShort} · Checked{' '}
                    {new Date(integrityReport.checkedAt).toLocaleTimeString()}
                  </div>
                </div>

                <div className="space-y-1.5">
                  {integrityReport.checks.map((chk) => (
                    <div
                      key={chk.id}
                      className="rounded-md border border-slate-800 bg-[#0b1120] px-3 py-2 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-200">{chk.label}</span>
                        <span
                          className={`shrink-0 font-mono font-semibold ${
                            chk.passed ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {chk.passed ? 'PASS' : 'FAIL'}
                        </span>
                      </div>
                      <p className="mt-0.5 text-slate-400">{chk.detail}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Step 3 — 2-Word & Checksum Spot-Check Gate */}
          <section
            data-help="spot_check_gate"
            className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div className="flex items-center gap-2">
                <ShieldCheck
                  className={`h-4 w-4 ${
                    state.vault.spotCheckVerified ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                />
                <h2 className="font-display text-base font-semibold text-white">
                  Step 3: 2-Word &amp; Checksum Gate
                </h2>
              </div>
              <span
                className={`font-mono text-xs font-semibold ${
                  state.vault.spotCheckVerified ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                {state.vault.spotCheckVerified ? 'Unlocked' : 'Required for Mainnet'}
              </span>
            </div>

            <p className="text-xs leading-relaxed text-slate-400">
              Before funding any Live Mainnet pool with 40,000+ ML, confirm two words from your backup plus the first 6+ characters of the SHA-256 checksum badge.
            </p>

            {state.vault.spotCheckVerified ? (
              <div className="flex items-start gap-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-4 text-xs text-emerald-200">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                <div>
                  <div className="font-semibold text-white">Backup Spot-Check Passed</div>
                  <p className="mt-1 text-emerald-200/90">
                    Your encrypted key backup is verified. Live Mainnet funding gate is now unlocked once all Pre-Flight checks are green.
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    Recovery Word #{idxA}
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={wordA}
                    onChange={(e) => setWordA(e.target.value)}
                    onCopy={(e) => e.preventDefault()}
                    onCut={(e) => e.preventDefault()}
                    placeholder={`Enter word #${idxA}`}
                    className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    Recovery Word #{idxB}
                  </label>
                  <input
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={wordB}
                    onChange={(e) => setWordB(e.target.value)}
                    onCopy={(e) => e.preventDefault()}
                    onCut={(e) => e.preventDefault()}
                    placeholder={`Enter word #${idxB}`}
                    className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs text-slate-300">
                    Vault SHA-256 Checksum (First 6+ chars)
                  </label>
                  <input
                    type="text"
                    value={checksumPrefix}
                    onChange={(e) => setChecksumPrefix(e.target.value)}
                    placeholder="e.g. A1B2C3..."
                    className="w-full rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-2 font-mono text-xs uppercase text-white focus:border-sky-500 focus:outline-none"
                  />
                </div>

                {spotCheckFeedback && (
                  <div
                    className={`rounded-lg border px-3 py-2 text-xs ${
                      spotCheckFeedback.type === 'ok'
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                        : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                    }`}
                  >
                    {spotCheckFeedback.text}
                  </div>
                )}

                <button
                  type="button"
                  disabled={anyVaultMutationBusy}
                  onClick={() => void handleVerifySpotCheck()}
                  className="w-full rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
                >
                  {busyAction === 'verify_spot_check'
                    ? 'Verifying Spot-Check…'
                    : 'Verify Backup & Unlock Mainnet Gate'}
                </button>
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Section 4: Local Data & Vault Storage */}
      <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <FolderLock className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Local Data &amp; Vault Storage
              </h2>
              <p className="text-xs text-slate-400">
                Your encrypted vaults, pool registries, profile settings, and RPC cookies stay isolated under %LOCALAPPDATA%\ML-PoolOps\user-data\ — completely outside the application folder.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {typeof window !== 'undefined' &&
              typeof window.mlDesktop?.openUserDataFolder === 'function' && (
                <button
                  type="button"
                  onClick={() => void window.mlDesktop?.openUserDataFolder?.()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200 whitespace-nowrap hover:bg-emerald-500/25"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-emerald-300" />
                  <span>Open Folder</span>
                </button>
              )}
            {state.mode !== 'mainnet' && (
              <button
                type="button"
                onClick={() => setConfirmRegenerateLocalVault(true)}
                disabled={regeneratingVault || anyVaultMutationBusy}
                title="Overwrite local simulation .mlvault keys with fresh entropy"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 whitespace-nowrap hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <KeyRound className="h-3.5 w-3.5 text-sky-400" />
                <span>
                  {regeneratingVault ? 'Generating…' : 'Generate Fresh Local Keys'}
                </span>
              </button>
            )}
          </div>
        </div>

        {vaultActionMsg && (
          <div
            role={vaultActionMsg.type === 'err' ? 'alert' : undefined}
            className={`rounded-lg border px-3 py-2 text-xs ${
              vaultActionMsg.type === 'ok'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
            }`}
          >
            {vaultActionMsg.text}
          </div>
        )}

        {/* Strict Local Storage Separation Banner */}
        <div
          data-help="local_appdata_isolation"
          className="rounded-lg border border-slate-800 bg-[#0b1120] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-white">
              Strict Local User-Data Separation (Outside App Directory)
            </div>
            <span
              className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                state.storageIsolation.isStrictlyOutsideAppDir
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
              }`}
            >
              {state.storageIsolation.isStrictlyOutsideAppDir
                ? 'Isolated Outside App Folder'
                : 'Path Overlap Detected'}
            </span>
          </div>
          <div className="mt-2 font-mono text-xs text-sky-300 break-all">
            {state.storageIsolation.runtimeDisplayPath}
          </div>
          <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2 lg:grid-cols-4">
            {state.storageIsolation.isolatedArtifacts.map((art) => (
              <div
                key={art.fileName}
                className="rounded-md border border-slate-800/90 bg-[#111827] px-3 py-2 text-xs"
              >
                <div className="font-semibold text-slate-200">{art.label}</div>
                <div className="mt-0.5 font-mono text-[11px] text-emerald-300">{art.fileName}</div>
                <div className="mt-1 text-[11px] leading-snug text-slate-400">{art.purpose}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Confirmation Modal: Broadcast Signed Mainnet Transaction */}
      {confirmBroadcastTx && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-rose-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Live Mainnet Transaction Broadcast
                </h3>
                <p className="leading-relaxed">
                  Broadcasting submits this signed transaction directly to the live Mintlayer Mainnet via your local{' '}
                  <span className="font-mono text-emerald-300">wallet-rpc-daemon</span>. On-chain broadcasts are{' '}
                  <strong className="text-rose-300">permanent and irreversible</strong>.
                </p>
                <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px]">
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Payload Size</span>
                    <strong className="text-white">
                      {confirmBroadcastTx.byteLength.toLocaleString()} bytes
                    </strong>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Pool ID</span>
                    <strong className="truncate text-amber-300">
                      {confirmBroadcastTx.decoded.poolId || confirmBroadcastTx.poolId || '—'}
                    </strong>
                  </div>
                  {confirmBroadcastTx.decoded.ok && confirmBroadcastTx.decoded.primaryOutput ? (
                    <>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Decoded Destination</span>
                        <strong
                          className={`truncate ${
                            confirmBroadcastTx.decoded.matchesExpectedDestination === false
                              ? 'text-rose-400'
                              : 'text-emerald-300'
                          }`}
                        >
                          {confirmBroadcastTx.decoded.primaryOutput.destinationAddress}
                        </strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Pledge / Staker Amount</span>
                        <strong className="text-white">
                          {confirmBroadcastTx.decoded.stakerBalanceMl !== null
                            ? `${confirmBroadcastTx.decoded.stakerBalanceMl.toLocaleString(undefined, { maximumFractionDigits: 4 })} ML`
                            : 'Unknown (sync pool first)'}
                        </strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Decoded Return Amount</span>
                        <strong className="text-emerald-300">
                          {confirmBroadcastTx.decoded.primaryOutput.amountMl} ML
                        </strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Timelock</span>
                        <strong className="text-sky-300">
                          {confirmBroadcastTx.decoded.primaryOutput.timelockSummary}
                        </strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Implied Fee</span>
                        <strong className="text-slate-200">
                          {confirmBroadcastTx.decoded.impliedFeeMl !== null
                            ? `${confirmBroadcastTx.decoded.impliedFeeMl} ML`
                            : 'Requires pool staker balance'}
                        </strong>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-slate-400">Cold Witness &amp; PTX Parity</span>
                        <strong
                          className={
                            confirmBroadcastTx.decoded.hasNonEmptyWitness &&
                            confirmBroadcastTx.decoded.matchesPendingUnsignedBody !== false
                              ? 'text-emerald-300'
                              : 'text-rose-400'
                          }
                        >
                          {confirmBroadcastTx.decoded.hasNonEmptyWitness ? 'Signed' : 'Missing Witness'} ·{' '}
                          {confirmBroadcastTx.decoded.matchesPendingUnsignedBody === true
                            ? 'Matches PTX'
                            : confirmBroadcastTx.decoded.matchesPendingUnsignedBody === false
                              ? 'PTX MISMATCH'
                              : 'Unmatched'}
                        </strong>
                      </div>
                    </>
                  ) : (
                    <div className="text-rose-300">
                      Decode failed: {confirmBroadcastTx.decoded.error || 'Malformed Mintlayer SCALE transaction.'}
                    </div>
                  )}
                  {confirmBroadcastTx.decoded.warnings.length > 0 && (
                    <div className="space-y-1 border-t border-rose-500/30 pt-1.5 text-rose-300">
                      {confirmBroadcastTx.decoded.warnings.map((w, idx) => (
                        <div key={idx}>⚠ {w}</div>
                      ))}
                    </div>
                  )}
                  <div className="truncate border-t border-slate-800 pt-1.5 text-slate-400">
                    Hex Preview: {confirmBroadcastTx.signedHex.slice(0, 20)}…{confirmBroadcastTx.signedHex.slice(-16)}
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={decommBusy || anyVaultMutationBusy}
                onClick={() => setConfirmBroadcastTx(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  decommBusy ||
                  anyVaultMutationBusy ||
                  confirmBroadcastTx.decoded.matchesExpectedDestination === false ||
                  confirmBroadcastTx.decoded.matchesPendingUnsignedBody === false
                }
                onClick={() => void handleBroadcastSigned(confirmBroadcastTx)}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {decommBusy ? 'Broadcasting…' : 'Broadcast to Mainnet Now'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal: Lock Hot Wallet Keys */}
      {confirmLockWallet && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <Lock className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Lock Hot Staking Wallet Keys?
                </h3>
                <p className="leading-relaxed">
                  Locking <span className="font-mono text-amber-200">wallet-rpc-daemon</span> immediately{' '}
                  <strong className="text-amber-300">halts live PoS block signing and self-delegation harvesting</strong>{' '}
                  for all Account 0 staking pools until you manually unlock the wallet with your encryption password.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={daemonBusy}
                onClick={() => setConfirmLockWallet(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={daemonBusy}
                onClick={() => void handleLockDaemonWallet()}
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
              >
                {daemonBusy ? 'Locking…' : 'Confirm Lock Wallet'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal: Create / Recover Unencrypted Hot Wallet */}
      {confirmUnencryptedWallet && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  {confirmUnencryptedWallet === 'create'
                    ? 'Create Hot Wallet WITHOUT Encryption Password?'
                    : 'Recover Hot Wallet WITHOUT Encryption Password?'}
                </h3>
                <p className="leading-relaxed">
                  You left the encryption password blank. The <span className="font-mono text-emerald-300">wallet-rpc-daemon</span>{' '}
                  SQLite database will be stored <strong className="text-amber-300">UNENCRYPTED on disk</strong>. Any local process or user with read access to your Windows profile could read the hot staking keys.
                </p>
                <p className="text-slate-400">
                  Recommendation: Cancel, enter a strong password (8+ characters), and store it offline. Only proceed unencrypted if you deliberately want unattended auto-staking without manual unlock after reboot.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={daemonBusy}
                onClick={() => setConfirmUnencryptedWallet(null)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel &amp; Set Password
              </button>
              <button
                type="button"
                disabled={daemonBusy}
                onClick={() =>
                  void (confirmUnencryptedWallet === 'create'
                    ? executeCreateDaemonWallet()
                    : executeRecoverDaemonWallet())
                }
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
              >
                {daemonBusy ? 'Processing…' : 'Proceed Unencrypted'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal: Change Configured Mainnet Destination Addresses */}
      {confirmSaveMainnetAddrs && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Confirm Live Mainnet Destination Address Change
                </h3>
                <p className="leading-relaxed">
                  Verify the prefix &amp; suffix of your new destination addresses carefully before saving. All future Mainnet reward sweeps and newly deployed pool pledges will route here.
                </p>
                <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px]">
                  <div>
                    <span className="text-slate-400">Main Wallet:</span>{' '}
                    <span className="text-slate-500 line-through">
                      {state.vault.mainWalletDepositAddress
                        ? formatAddressPreviewEnds(state.vault.mainWalletDepositAddress)
                        : '(blank)'}
                    </span>{' '}
                    → <span className="text-emerald-300">{formatAddressPreviewEnds(mainTrimmed)}</span>
                  </div>
                  <div>
                    <span className="text-slate-400">Cold Decomm:</span>{' '}
                    <span className="text-slate-500 line-through">
                      {state.vault.coldDecommissionAddress
                        ? formatAddressPreviewEnds(state.vault.coldDecommissionAddress)
                        : '(blank)'}
                    </span>{' '}
                    → <span className="text-amber-300">{formatAddressPreviewEnds(coldTrimmed)}</span>
                  </div>
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={savingAddrs}
                onClick={() => setConfirmSaveMainnetAddrs(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingAddrs}
                onClick={() => void executeSaveAddresses()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
              >
                {savingAddrs ? 'Saving…' : 'Confirm & Save Addresses'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal: Overwrite Local Simulation .mlvault Keys */}
      {confirmRegenerateLocalVault && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Overwrite Local Simulation Vault Keys?
                </h3>
                <p className="leading-relaxed">
                  Generating fresh local keys replaces your current local <span className="font-mono">.mlvault</span>{' '}
                  backup seed and resets the 2-Word Spot-Check Gate. Any previous unexported local vault phrase will be permanently overwritten.
                </p>
                <p className="text-slate-400">
                  Your live <span className="font-mono text-emerald-300">wallet-rpc-daemon</span> SQLite hot wallet is NOT modified.
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={regeneratingVault}
                onClick={() => setConfirmRegenerateLocalVault(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={regeneratingVault}
                onClick={() => void handleRegenerateFreshKeys()}
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
              >
                {regeneratingVault ? 'Generating…' : 'Overwrite Local Keys'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
