import {
  AlertTriangle,
  ClipboardCheck,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FolderLock,
  FolderOpen,
  KeyRound,
  Lock,
  Radio,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  ApiError,
  api,
  computeBrowserSha256,
  formatMl,
  formatUnbondingCountdown,
  formatUsd,
  saveRecoveryTextFile,
} from '../lib/api';
import {
  clearClipboardSafe,
  readClipboardSafe,
  writeClipboardTextSafe,
} from '../lib/clipboard';
import { encodeBech32m, validateMintlayerAddress } from '../shared/bech32';
import {
  detectPassphraseHazards,
  formatAddressPreviewEnds,
  sanitizePassphraseInput,
  type SafePasteKind,
} from '../shared/clipboardSecurity';
import type {
  OrchestratorState,
  PoolLifecycleState,
} from '../shared/types';

interface WalletsVaultProps {
  state: OrchestratorState;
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
  // M16: Handle 0x01 framing ambiguity (e.g. signed tx starting with 0x0101 wrapper + V1 tag)
  const candidateTxStarts: number[] = isUnsignedPtx
    ? [1]
    : bytes[0] === 0x01 && bytes[1] === 0x01
      ? [0, 1]
      : bytes[0] === 0x01
        ? [0]
        : bytes[1] === 0x01
          ? [1]
          : [];
  if (candidateTxStarts.length === 0) {
    return emptyFail('Unrecognized Mintlayer transaction version tag (expected 0x01 or PTX 0x4001).');
  }

  // C2: Official Mintlayer Core SCALE Destination enum discriminants & Mainnet HRPs
  // (verified against mintlayer-core common/src/chain/config/mod.rs & common/src/chain/transaction/output/mod.rs):
  //   0x00 = AnyoneCanSpend
  //   0x01 = PublicKeyHash (20 bytes) -> mtc1... (SCALE Addressable payload: 0x01 || 20B = 21 bytes)
  //   0x02 = PublicKey (1-byte key kind 0x00 + 33-byte pubkey) -> mptc1... (0x02 || 0x00 || 33B = 35 bytes)
  //   0x03 = ScriptHash (32 bytes) -> mstc1... (0x03 || 32B = 33 bytes; unspendable in Core v1.5.2)
  //   0x04 = ClassicMultisig (20 bytes) -> mmtc1... (0x04 || 20B = 21 bytes)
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
      if (pos + 20 > bytes.length) return null;
      const payload = new Uint8Array(21);
      payload[0] = 0x01;
      payload.set(bytes.slice(pos, pos + 20), 1);
      return { address: encodeBech32m('mtc', payload), kind: 'PublicKeyHash', nextOffset: pos + 20 };
    }
    if (tag === 0x02) {
      if (pos + 34 > bytes.length || bytes[pos] !== 0x00) return null;
      const payload = new Uint8Array(35);
      payload[0] = 0x02;
      payload.set(bytes.slice(pos, pos + 34), 1);
      return { address: encodeBech32m('mptc', payload), kind: 'PublicKey', nextOffset: pos + 34 };
    }
    if (tag === 0x03) {
      if (pos + 32 > bytes.length) return null;
      const payload = new Uint8Array(33);
      payload[0] = 0x03;
      payload.set(bytes.slice(pos, pos + 32), 1);
      return { address: encodeBech32m('mstc', payload), kind: 'ScriptHash', nextOffset: pos + 32 };
    }
    if (tag === 0x04) {
      if (pos + 20 > bytes.length) return null;
      const payload = new Uint8Array(21);
      payload[0] = 0x04;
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
    txStartOffset: number,
    flagsCompact: boolean,
    destBeforeTimelock: boolean,
    timelockCompact: boolean
  ): {
    txStart: number;
    numInputs: number;
    outputs: DecodedColdDecommOutputInfo[];
    txEnd: number;
    hasNonEmptyWitness: boolean | null;
  } | null => {
    let pos = txStartOffset + 1;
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
      return { txStart: txStartOffset, numInputs, outputs, txEnd, hasNonEmptyWitness: false };
    }

    // Signed transaction: witness bytes follow Compact(numInputs)
    const witPayload = bytes.subarray(witCount.nextOffset);
    const isEmptyUnsignedWitness =
      witPayload.length === numInputs && witPayload.every((b) => b === 0x00);
    const hasNonEmptyWitness = witPayload.length > 2 && !isEmptyUnsignedWitness;
    return { txStart: txStartOffset, numInputs, outputs, txEnd, hasNonEmptyWitness };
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
  for (const startCandidate of candidateTxStarts) {
    for (const [fc, dbt, tc] of variants) {
      decoded = tryDecode(startCandidate, fc, dbt, tc);
      if (decoded) break;
    }
    if (decoded) break;
  }

  if (!decoded) {
    return emptyFail('Could not parse SCALE Transaction::V1 outputs from this hex payload.');
  }

  const txBodyHex = uint8ArrayToHex(bytes.subarray(decoded.txStart, decoded.txEnd));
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
  if (decoded.outputs.some((o) => o.destinationKind === 'ScriptHash')) {
    warnings.push(
      'Output targets a ScriptHash destination (mstc1...) — Mintlayer Core v1.5.2 blocks ordinary payments to ScriptHash outputs because they cannot currently be spent!'
    );
  }
  if (decoded.outputs.some((o) => o.destinationKind === 'AnyoneCanSpend')) {
    warnings.push('Output targets AnyoneCanSpend — funds sent here can be claimed by anyone!');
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

/**
 * H14: Pure fail-closed safety predicate for the Cold Decommission Broadcast confirmation modal.
 * Blocks broadcast unless SCALE decode succeeded, a non-empty Cold Vault witness is present,
 * there is exactly 1 LockThenTransfer output with a valid ForBlockCount timelock (<= 14,400 blocks)
 * matching the anchored Cold Vault address, matching the pending unsigned PTX body (when pending),
 * and within the 10 ML implied-fee ceiling.
 */
export function isColdDecommissionBroadcastSafe(
  decoded: ReturnType<typeof decodeColdDecommissionTxHex>,
  hasPendingUnsignedRequest: boolean
): boolean {
  if (!decoded.ok) return false;
  if (decoded.hasNonEmptyWitness !== true) return false;
  if (decoded.numOutputs !== 1 || !decoded.primaryOutput) return false;
  if (decoded.primaryOutput.outputType !== 'LockThenTransfer') return false;
  if (
    decoded.primaryOutput.destinationKind === 'ScriptHash' ||
    decoded.primaryOutput.destinationKind === 'AnyoneCanSpend'
  ) {
    return false;
  }
  if (
    decoded.primaryOutput.timelockKind !== 'ForBlockCount' ||
    decoded.primaryOutput.timelockValue === null ||
    decoded.primaryOutput.timelockValue <= 0n ||
    decoded.primaryOutput.timelockValue > MAX_SAFE_DECOMM_LOCK_BLOCKS
  ) {
    return false;
  }
  if (decoded.matchesExpectedDestination !== true) return false;
  if (hasPendingUnsignedRequest) {
    if (decoded.matchesPendingUnsignedBody !== true) return false;
  } else if (decoded.matchesPendingUnsignedBody === false) {
    return false;
  }
  if (
    decoded.impliedFeeAtoms !== null &&
    (decoded.impliedFeeAtoms < 0n || decoded.impliedFeeAtoms > MAX_SAFE_DECOMM_FEE_ATOMS)
  ) {
    return false;
  }
  return true;
}

export function WalletsVault({ state, onStateChange }: WalletsVaultProps) {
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
  const hadPendingDecommRef = useRef(false);

  // Live 127.0.0.1 wallet-rpc-daemon Hot Wallet Manager state
  const [daemonBusy, setDaemonBusy] = useState(false);
  const [daemonMsg, setDaemonMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [daemonPassword, setDaemonPassword] = useState('');
  const [confirmDaemonPassword, setConfirmDaemonPassword] = useState('');
  const [showDaemonPassword, setShowDaemonPassword] = useState(false);
  const [showConfirmDaemonPassword, setShowConfirmDaemonPassword] = useState(false);
  const [highlightDaemonPassword, setHighlightDaemonPassword] = useState(false);
  const daemonPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const [showBip39PassphraseSection, setShowBip39PassphraseSection] = useState(false);
  const [bip39Passphrase, setBip39Passphrase] = useState('');
  const [confirmBip39Passphrase, setConfirmBip39Passphrase] = useState('');
  const [showBip39Passphrase, setShowBip39Passphrase] = useState(false);
  const [showConfirmBip39Passphrase, setShowConfirmBip39Passphrase] = useState(false);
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
  const [purgePassword, setPurgePassword] = useState('');
  const [showPurgePassword, setShowPurgePassword] = useState(false);
  const [purgeBackupAck, setPurgeBackupAck] = useState(false);
  const [purgeConfirmKeyword, setPurgeConfirmKeyword] = useState('');
  const [purgeModalError, setPurgeModalError] = useState<string | null>(null);
  const [confirmDownloadRecoveryTxt, setConfirmDownloadRecoveryTxt] = useState(false);
  const oneTimeSeedTimerRef = useRef<number | null>(null);
  const oneTimeSeedExpiresAtMsRef = useRef<number | null>(null);
  const daemonClipTimerRef = useRef<number | null>(null);
  const daemonClipExpiresAtMsRef = useRef<number | null>(null);
  const saveDialogInProgressRef = useRef(false);

  const [addrMsg, setAddrMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [callbackOriginOptions, setCallbackOriginOptions] = useState<
    Array<{ label: string; url: string; kind: 'tunnel' | 'tailscale' | 'lan' }>
  >([]);
  const [selectedCallbackOrigin, setSelectedCallbackOrigin] = useState('');

  type PendingColdDecommReq = NonNullable<OrchestratorState['pendingColdDecommissionRequest']>;
  const pendingDecommMap = state.pendingColdDecommissionRequests;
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

  // M16: Key synchronization strictly on pending request content fingerprint so 2s state polls
  // never wipe error feedback (`decommMsg`) or overwrite the user's selected `decommPoolId`.
  const pendingDecommFingerprint = pendingDecommList
    .map((r) => `${r.poolId}:${r.createdAt}:${r.unsignedHex.slice(0, 16)}`)
    .sort()
    .join('|');

  useEffect(() => {
    if (pendingDecommList.length > 0) {
      hadPendingDecommRef.current = true;
      const currentSelected = decommPoolId.trim();
      const matching = currentSelected
        ? pendingDecommList.find((r) => r.poolId === currentSelected)
        : null;
      const pending =
        matching ||
        (!currentSelected
          ? state.pendingColdDecommissionRequest?.unsignedHex
            ? state.pendingColdDecommissionRequest
            : pendingDecommList[pendingDecommList.length - 1]
          : null);
      if (pending && pending.unsignedHex) {
        if (!currentSelected) {
          setDecommPoolId(pending.poolId);
        }
        setUnsignedHex(pending.unsignedHex);
        setDecommDeepLinkUri(pending.deepLinkUri);
        setDecommQrDataUrl(pending.deepLinkQrDataUrl);
        setDecommMsg((prev) =>
          prev?.type === 'err'
            ? prev
            : {
                type: 'ok',
                text: `Cold Decommission request ready for ${pending.poolLabel} — scan the QR code with Mintlayer AIO Cold Decommission Vault to sign & broadcast.`,
              }
        );
      }
    } else if (hadPendingDecommRef.current) {
      hadPendingDecommRef.current = false;
      setUnsignedHex('');
      setDecommDeepLinkUri('');
      setDecommQrDataUrl(null);
      setSignedHex('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingDecommFingerprint]);

  useEffect(() => {
    setMainAddr(state.vault.mainWalletDepositAddress);
  }, [state.vault.mainWalletDepositAddress]);

  useEffect(() => {
    setColdAddr(state.vault.coldDecommissionAddress);
  }, [state.vault.coldDecommissionAddress]);

  const registryUnbondingEntries = state.poolWalletRegistry.pools
    .filter((entry) => entry.status === 'UNBONDING_LOCK')
    .map((entry) => {
      const matchedPool = state.pools.find(
        (p) =>
          p.id === entry.poolId ||
          p.poolAddress.toLowerCase() === entry.poolAddress.toLowerCase()
      );
      const remBlocks =
        matchedPool?.state === 'UNBONDING_LOCK'
          ? matchedPool.unbondingBlocksRemaining
          : (entry.unbondingBlocksRemaining ?? matchedPool?.unbondingBlocksRemaining ?? 0);
      return { poolId: entry.poolId, poolAddress: entry.poolAddress, remBlocks };
    });
  const registryPoolKeys = new Set<string>();
  for (const item of registryUnbondingEntries) {
    if (item.poolId) registryPoolKeys.add(item.poolId.trim().toLowerCase());
    if (item.poolAddress) registryPoolKeys.add(item.poolAddress.trim().toLowerCase());
  }
  const activeVaultUnbondingLocks = (state.unbondingLocks ?? [])
    .filter((lk) => {
      if (lk.status !== 'UNBONDING_LOCK') return false;
      if (lk.kind !== 'pool_decommission') return true;
      const lkPoolId = (lk.poolId || '').trim().toLowerCase();
      return !lkPoolId || !registryPoolKeys.has(lkPoolId);
    })
    .slice()
    .sort((a, b) => {
      const aPending = a.pendingMempool === true ? 1 : 0;
      const bPending = b.pendingMempool === true ? 1 : 0;
      if (aPending !== bPending) return aPending - bPending;
      return a.blocksRemaining - b.blocksRemaining;
    });
  const hasRegistryUnbonding =
    registryUnbondingEntries.some((item) => item.remBlocks > 0) ||
    activeVaultUnbondingLocks.some((lk) => !lk.pendingMempool && lk.blocksRemaining > 0);
  const hasImminentRegistryUnbonding =
    registryUnbondingEntries.some((item) => item.remBlocks > 0 && item.remBlocks <= 30) ||
    activeVaultUnbondingLocks.some(
      (lk) => !lk.pendingMempool && lk.blocksRemaining > 0 && lk.blocksRemaining <= 30
    );
  const registryChainHeight =
    state.benchmark.liveChainHeight ??
    state.configSync.indexer.liveChainHeight ??
    state.sharedNodeDaemon.chainHeight;
  // Anchor multi-day unbonding countdowns to Mintlayer's protocol target (120s/block) so
  // short-term PoS block-time streaks never skew 7,200-block maturity ETAs by days.
  const registryObservedBlockTimeSec =
    state.dashboardTelemetry.networkPulse.targetBlockTimeSeconds ?? 120;
  const registryUnbondingAnchorKey = `${registryUnbondingEntries
    .map((item) => `${item.poolId}=${item.remBlocks}`)
    .join(',')}:${activeVaultUnbondingLocks
    .map((l) => `${l.id}=${l.blocksRemaining}:${l.pendingMempool ? 1 : 0}`)
    .join(',')}`;
  const [registryUnbondingAnchorMs, setRegistryUnbondingAnchorMs] = useState<number>(() =>
    Date.now()
  );
  const [registryCountdownNowMs, setRegistryCountdownNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const now = Date.now();
    setRegistryUnbondingAnchorMs(now);
    setRegistryCountdownNowMs(now);
  }, [registryUnbondingAnchorKey]);

  useEffect(() => {
    if (!hasRegistryUnbonding) return;
    const intervalMs = hasImminentRegistryUnbonding ? 1_000 : 15_000;
    const timer = window.setInterval(() => {
      setRegistryCountdownNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [hasRegistryUnbonding, hasImminentRegistryUnbonding]);

  const registryElapsedSinceAnchorSec = Math.max(
    0,
    (registryCountdownNowMs - registryUnbondingAnchorMs) / 1000
  );

  useEffect(() => {
    let active = true;
    const refreshCallbackOrigins = () => {
      void api
        .getCompanionPairing()
        .then((info) => {
          if (!active) return;
          const httpsOptions = (info.detectedBaseUrls || []).filter(
            (
              item
            ): item is { label: string; url: string; kind: 'tunnel' | 'tailscale' | 'lan' } =>
              item.kind !== 'localhost' && /^https:\/\//i.test(item.url)
          );
          setCallbackOriginOptions(httpsOptions);
          setSelectedCallbackOrigin((prev) => {
            if (prev && httpsOptions.some((o) => o.url === prev)) return prev;
            return httpsOptions[0]?.url || '';
          });
        })
        .catch(() => {
          // Companion pairing info is optional when generating offline hex
        });
    };
    refreshCallbackOrigins();
    window.addEventListener('focus', refreshCallbackOrigins);
    return () => {
      active = false;
      window.removeEventListener('focus', refreshCallbackOrigins);
    };
  }, []);

  const resetSecretVisibilityToggles = () => {
    setShowDaemonPassword(false);
    setShowConfirmDaemonPassword(false);
    setShowBip39Passphrase(false);
    setShowConfirmBip39Passphrase(false);
    setShowPurgePassword(false);
  };

  const scrubAllSensitiveUiState = () => {
    setOneTimeDaemonSeed(null);
    setOneTimeDaemonSeedChecksum(null);
    setOneTimeSeedSecondsLeft(0);
    oneTimeSeedExpiresAtMsRef.current = null;
    setConfirmPurgeDaemonSeed(false);
    setPurgePassword('');
    setPurgeBackupAck(false);
    setPurgeConfirmKeyword('');
    setPurgeModalError(null);
    setConfirmDownloadRecoveryTxt(false);
    setDaemonPassword('');
    setConfirmDaemonPassword('');
    setBip39Passphrase('');
    setConfirmBip39Passphrase('');
    setShowBip39PassphraseSection(false);
    setDaemonRecoverSeed('');
    setShowDaemonRecoverBox(false);
    resetSecretVisibilityToggles();
    if (oneTimeSeedTimerRef.current) {
      window.clearInterval(oneTimeSeedTimerRef.current);
      oneTimeSeedTimerRef.current = null;
    }
    if (daemonClipTimerRef.current) {
      window.clearInterval(daemonClipTimerRef.current);
      daemonClipTimerRef.current = null;
      daemonClipExpiresAtMsRef.current = null;
      setDaemonSeedClipStatus(null);
      void clearClipboardSafe();
    }
  };

  useEffect(() => {
    const scrubSecretsOnHidden = () => {
      if (document.visibilityState === 'hidden') {
        scrubAllSensitiveUiState();
      }
    };

    const handleWindowBlur = () => {
      // P-3: Re-mask all revealed password/passphrase inputs immediately on Alt-Tab / focus loss.
      // Also hide any revealed recovery seed unless the user is actively interacting with the native Save As… dialog.
      resetSecretVisibilityToggles();
      if (!saveDialogInProgressRef.current) {
        if (oneTimeSeedTimerRef.current) {
          window.clearInterval(oneTimeSeedTimerRef.current);
          oneTimeSeedTimerRef.current = null;
        }
        oneTimeSeedExpiresAtMsRef.current = null;
        setOneTimeDaemonSeed(null);
        setOneTimeDaemonSeedChecksum(null);
        setOneTimeSeedSecondsLeft(0);
        setConfirmDownloadRecoveryTxt(false);
      }
    };

    const handleScrubEvent = () => {
      scrubAllSensitiveUiState();
    };

    const unsubPower = window.mlDesktop?.onPowerEvent?.((payload) => {
      if (
        payload.event === 'lock-screen' ||
        payload.event === 'suspend' ||
        payload.event === 'shutdown'
      ) {
        scrubAllSensitiveUiState();
      }
    });

    document.addEventListener('visibilitychange', scrubSecretsOnHidden);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('ml-poolops:scrub-secrets', handleScrubEvent);
    return () => {
      document.removeEventListener('visibilitychange', scrubSecretsOnHidden);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('ml-poolops:scrub-secrets', handleScrubEvent);
      unsubPower?.();
      if (oneTimeSeedTimerRef.current) {
        window.clearInterval(oneTimeSeedTimerRef.current);
        oneTimeSeedTimerRef.current = null;
      }
      oneTimeSeedExpiresAtMsRef.current = null;
      if (daemonClipTimerRef.current) {
        window.clearInterval(daemonClipTimerRef.current);
        daemonClipTimerRef.current = null;
        daemonClipExpiresAtMsRef.current = null;
        void clearClipboardSafe();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      // M16: Allow pools that already have a valid on-chain coldDecommissionAddress even if global savedCold is blank
      const matchedPool = state.pools.find(
        (p) => p.poolAddress === targetPool || p.id === targetPool
      );
      const effectiveCold = (
        matchedPool?.coldDecommissionAddress ||
        state.vault.coldDecommissionAddress ||
        ''
      ).trim();
      const effectiveColdCheck = validateMintlayerAddress(effectiveCold, ['mtc']);
      if (!effectiveCold || !effectiveColdCheck.valid) {
        setDecommMsg({
          type: 'err',
          text: 'Save a valid Mainnet Cold Decommission address (mtc1…) in External Destination Addresses before generating a cold decommission request.',
        });
        return;
      }
      setDecommBusy(true);
      setDecommMsg(null);
      try {
        const res = await api.requestColdDecommissionHex(
          targetPool,
          undefined,
          selectedCallbackOrigin || undefined
        );
        setDecommPoolId(res.poolId || targetPool);
        setUnsignedHex(res.unsignedHex || '');
        setDecommDeepLinkUri(res.deepLinkUri || '');
        setDecommQrDataUrl(res.deepLinkQrDataUrl || null);
        const resolvedDest = (res.outputAddress || effectiveCold).trim();
        setDecommMsg({
          type: 'ok',
          text: `Unsigned decommission hex, Mintlayer AIO deep link & QR generated for ${formatAddressPreviewEnds(resolvedDest)}.`,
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
    // M16: Strip optional 0x prefix and match server minimum length (20 hex chars)
    const cleanHex = signedHex.trim().replace(/^0x/i, '');
    if (!cleanHex) return;
    if (!/^[0-9a-fA-F]+$/.test(cleanHex) || cleanHex.length < 20 || cleanHex.length % 2 !== 0) {
      setDecommMsg({
        type: 'err',
        text: 'Signed transaction must be valid even-length hexadecimal text (at least 20 hex chars).',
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
      const cleanHex = (payload?.signedHex ?? signedHex).trim().replace(/^0x/i, '');
      const targetPoolId = (payload?.poolId ?? decommPoolId).trim();
      if (!cleanHex) return;
      setDecommBusy(true);
      setDecommMsg(null);
      try {
        const res = await api.broadcastSignedTx(cleanHex, targetPoolId || undefined);
        setSignedHex('');
        setUnsignedHex('');
        setDecommDeepLinkUri('');
        setDecommQrDataUrl(null);
        setConfirmBroadcastTx(null);
        try {
          const fresh = await api.getState();
          onStateChange(fresh);
        } catch {
          // Next poll syncs
        }
        setDecommMsg({
          type: 'ok',
          text: `Signed Cold Decommission transaction broadcasted to local node-daemon mempool${res.txId ? ` (${res.txId.slice(0, 14)}…)` : ''}. Pool transitioned to DECOMMISSIONING awaiting block confirmation.`,
        });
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
          text: 'Clipboard write verification failed — clipboard cleared for safety.',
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

  const hideDaemonSeed = () => {
    if (oneTimeSeedTimerRef.current) {
      window.clearInterval(oneTimeSeedTimerRef.current);
      oneTimeSeedTimerRef.current = null;
    }
    oneTimeSeedExpiresAtMsRef.current = null;
    setOneTimeDaemonSeed(null);
    setOneTimeDaemonSeedChecksum(null);
    setOneTimeSeedSecondsLeft(0);
    setConfirmDownloadRecoveryTxt(false);
    setConfirmPurgeDaemonSeed(false);
    setPurgePassword('');
    setPurgeBackupAck(false);
    setPurgeConfirmKeyword('');
    setPurgeModalError(null);
    setShowPurgePassword(false);
  };

  const clearDaemonSeedClipboard = () => {
    if (daemonClipTimerRef.current) {
      window.clearInterval(daemonClipTimerRef.current);
      daemonClipTimerRef.current = null;
    }
    daemonClipExpiresAtMsRef.current = null;
    setDaemonSeedClipStatus(null);
    void clearClipboardSafe();
  };

  const startOneTimeDaemonSeedCountdown = (mnemonic: string, checksumSha256?: string) => {
    if (oneTimeSeedTimerRef.current) {
      window.clearInterval(oneTimeSeedTimerRef.current);
    }
    const deadlineMs = Date.now() + 60_000;
    oneTimeSeedExpiresAtMsRef.current = deadlineMs;
    setOneTimeDaemonSeed(mnemonic);
    setOneTimeDaemonSeedChecksum(checksumSha256 ?? null);
    setOneTimeSeedSecondsLeft(60);
    setConfirmPurgeDaemonSeed(false);
    setConfirmDownloadRecoveryTxt(false);
    // P-3: Wall-clock deadline ensures OS sleep / timer suspension cannot extend seed visibility past 60s
    oneTimeSeedTimerRef.current = window.setInterval(() => {
      const target = oneTimeSeedExpiresAtMsRef.current;
      const remaining = target ? Math.ceil((target - Date.now()) / 1000) : 0;
      if (remaining <= 0) {
        if (oneTimeSeedTimerRef.current) {
          window.clearInterval(oneTimeSeedTimerRef.current);
          oneTimeSeedTimerRef.current = null;
        }
        oneTimeSeedExpiresAtMsRef.current = null;
        setOneTimeDaemonSeed(null);
        setOneTimeDaemonSeedChecksum(null);
        setOneTimeSeedSecondsLeft(0);
        setConfirmDownloadRecoveryTxt(false);
        return;
      }
      setOneTimeSeedSecondsLeft(remaining);
    }, 500);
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
                text: res.error || 'wallet-rpc-daemon reached, but no hot wallet is currently open.',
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

  const focusDaemonPasswordInput = () => {
    setHighlightDaemonPassword(true);
    window.setTimeout(() => {
      daemonPasswordInputRef.current?.focus();
      daemonPasswordInputRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    }, 30);
  };

  const validateNewWalletCredentials = (): boolean => {
    if (daemonPassword.length < 8) {
      setDaemonMsg({
        type: 'err',
        text: 'A wallet encryption password of at least 8 characters is required to protect your PC hot wallet on disk.',
      });
      focusDaemonPasswordInput();
      return false;
    }
    if (daemonPassword !== confirmDaemonPassword) {
      setDaemonMsg({
        type: 'err',
        text: 'Hot wallet encryption passwords do not match. Re-enter both fields identically to prevent typos.',
      });
      return false;
    }
    if (bip39Passphrase.length > 0 && bip39Passphrase !== confirmBip39Passphrase) {
      setDaemonMsg({
        type: 'err',
        text: 'Optional BIP-39 passphrases do not match. Re-enter both fields identically (or clear both to use no BIP-39 passphrase).',
      });
      return false;
    }
    return true;
  };

  const handleCreateDaemonWallet = () =>
    runVaultMutation('create_daemon_wallet', async () => {
      if (!validateNewWalletCredentials()) return;
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.createLiveDaemonWallet(
          daemonPassword,
          bip39Passphrase.length > 0 ? bip39Passphrase : undefined
        );
        if (res.state) onStateChange(res.state);
        const hadPassphrase = bip39Passphrase.length > 0;
        setDaemonPassword('');
        setConfirmDaemonPassword('');
        setBip39Passphrase('');
        setConfirmBip39Passphrase('');
        setShowBip39PassphraseSection(false);
        resetSecretVisibilityToggles();
        if (res.generatedMnemonic) {
          startOneTimeDaemonSeedCountdown(res.generatedMnemonic, res.checksumSha256);
        }
        setDaemonMsg({
          type: 'ok',
          text: `Created encrypted live hot wallet in wallet-rpc-daemon (${res.primaryDepositAddress || 'address ready'})${hadPassphrase ? ' with optional BIP-39 passphrase' : ''}. Copy or back up your 24-word recovery phrase below.`,
        });
      } catch (err) {
        // P-1: Even if wallet_encrypt_private_keys failed after wallet_create, preserve the newly
        // generated mnemonic and updated state so the operator never loses the seed and can immediately encrypt!
        if (err instanceof ApiError && err.data && typeof err.data === 'object') {
          const payload = err.data as {
            generatedMnemonic?: unknown;
            checksumSha256?: unknown;
            state?: OrchestratorState;
          };
          if (payload.state) {
            onStateChange(payload.state);
          }
          if (typeof payload.generatedMnemonic === 'string' && payload.generatedMnemonic.trim()) {
            startOneTimeDaemonSeedCountdown(
              payload.generatedMnemonic,
              typeof payload.checksumSha256 === 'string' ? payload.checksumSha256 : undefined
            );
          }
        }
        resetSecretVisibilityToggles();
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to create hot wallet in wallet-rpc-daemon.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleRecoverDaemonWallet = () =>
    runVaultMutation('recover_daemon_wallet', async () => {
      if (!daemonRecoverSeed.trim()) return;
      if (!validateNewWalletCredentials()) return;
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.recoverLiveDaemonWallet(
          daemonRecoverSeed.trim(),
          daemonPassword,
          bip39Passphrase.length > 0 ? bip39Passphrase : undefined
        );
        if (res.state) onStateChange(res.state);
        setDaemonRecoverSeed('');
        setDaemonPassword('');
        setConfirmDaemonPassword('');
        setBip39Passphrase('');
        setConfirmBip39Passphrase('');
        setShowBip39PassphraseSection(false);
        setShowDaemonRecoverBox(false);
        resetSecretVisibilityToggles();
        setDaemonMsg({
          type: 'ok',
          text: `Recovered encrypted hot wallet in wallet-rpc-daemon (${res.primaryDepositAddress || 'address ready'}).`,
        });
      } catch (err) {
        if (err instanceof ApiError && err.data && typeof err.data === 'object') {
          const payload = err.data as { state?: OrchestratorState; coldSeedCollision?: unknown };
          if (payload.state) {
            onStateChange(payload.state);
          }
          if (payload.coldSeedCollision === true) {
            setDaemonRecoverSeed('');
            setShowDaemonRecoverBox(false);
          }
        }
        resetSecretVisibilityToggles();
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to recover hot wallet.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleEncryptOpenDaemonWallet = () =>
    runVaultMutation('encrypt_daemon_wallet', async () => {
      if (daemonPassword.length < 8) {
        setDaemonMsg({
          type: 'err',
          text: 'Enter a wallet encryption password of at least 8 characters to encrypt your open hot wallet.',
        });
        focusDaemonPasswordInput();
        return;
      }
      if (daemonPassword !== confirmDaemonPassword) {
        setDaemonMsg({
          type: 'err',
          text: 'Wallet encryption passwords do not match. Re-enter both fields identically.',
        });
        return;
      }
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.encryptLiveDaemonWallet(daemonPassword);
        if (res.state) onStateChange(res.state);
        setDaemonPassword('');
        setConfirmDaemonPassword('');
        resetSecretVisibilityToggles();
        setDaemonMsg({
          type: 'ok',
          text: 'Hot wallet private keys and SQLite DB are now encrypted with your password.',
        });
      } catch (err) {
        resetSecretVisibilityToggles();
        setDaemonMsg({
          type: 'err',
          text: err instanceof Error ? err.message : 'Failed to encrypt open hot wallet.',
        });
      } finally {
        setDaemonBusy(false);
      }
    });

  const handleOpenDaemonWallet = () =>
    runVaultMutation('open_daemon_wallet', async () => {
      setDaemonBusy(true);
      setDaemonMsg(null);
      try {
        const res = await api.openLiveDaemonWallet(daemonPassword.length > 0 ? daemonPassword : undefined);
        if (res.state) onStateChange(res.state);
        setDaemonPassword('');
        setConfirmDaemonPassword('');
        resetSecretVisibilityToggles();
        setDaemonMsg({ type: 'ok', text: 'Opened local wallet-rpc-daemon hot wallet.' });
      } catch (err) {
        resetSecretVisibilityToggles();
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
        resetSecretVisibilityToggles();
        setDaemonMsg({ type: 'ok', text: 'Unlocked wallet-rpc-daemon private keys for live staking & harvesting.' });
      } catch (err) {
        resetSecretVisibilityToggles();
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
        resetSecretVisibilityToggles();
        if (res.mnemonic) {
          startOneTimeDaemonSeedCountdown(res.mnemonic, res.checksumSha256);
          setDaemonMsg({
            type: 'ok',
            text: `Recovery phrase unlocked and verified (SHA-256 ${res.shortChecksum || ''}…). Auto-hides in 60s.`,
          });
        }
      } catch (err) {
        resetSecretVisibilityToggles();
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
    const clipDeadlineMs = Date.now() + 30_000;
    daemonClipExpiresAtMsRef.current = clipDeadlineMs;
    const shortHash = computed.slice(0, 12).toUpperCase();
    setDaemonSeedClipStatus({
      verifiedSha256: shortHash,
      secondsLeft: 30,
    });
    daemonClipTimerRef.current = window.setInterval(() => {
      const target = daemonClipExpiresAtMsRef.current;
      const remaining = target ? Math.ceil((target - Date.now()) / 1000) : 0;
      if (remaining <= 0) {
        if (daemonClipTimerRef.current) {
          window.clearInterval(daemonClipTimerRef.current);
          daemonClipTimerRef.current = null;
        }
        daemonClipExpiresAtMsRef.current = null;
        setDaemonSeedClipStatus(null);
        void clearClipboardSafe();
        return;
      }
      setDaemonSeedClipStatus({
        verifiedSha256: shortHash,
        secondsLeft: remaining,
      });
    }, 500);
    setDaemonMsg({
      type: 'ok',
      text: `Hot wallet seed copied with SHA-256 check (${shortHash}). Windows Cloud Clipboard / Win+V history blocked · auto-clears in 30s.`,
    });
  };

  const handleConfirmDownloadRecoveryTxt = async () => {
    const seedSnapshot = oneTimeDaemonSeed;
    if (!seedSnapshot) {
      setConfirmDownloadRecoveryTxt(false);
      return;
    }
    setConfirmDownloadRecoveryTxt(false);
    const computed = oneTimeDaemonSeedChecksum || (await computeBrowserSha256(seedSnapshot));
    const words = seedSnapshot.trim().split(/\s+/).filter(Boolean);
    const allAddrs =
      state.liveDaemonWallet.accountAddresses && state.liveDaemonWallet.accountAddresses.length > 0
        ? state.liveDaemonWallet.accountAddresses
        : state.liveDaemonWallet.primaryDepositAddress
          ? [state.liveDaemonWallet.primaryDepositAddress]
          : [];
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `ml-poolops-hot-wallet-recovery-${dateStamp}.txt`;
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
      seedSnapshot,
      '',
      'Numbered Words:',
      ...words.map((w, idx) => `  ${String(idx + 1).padStart(2, '0')}. ${w}`),
      '',
      `SHA-256 Checksum (UTF-8): ${computed}`,
      '',
      'SECURITY NOTICE:',
      '- Store this file strictly offline (e.g., encrypted USB drive or printed paper backup).',
      '- Never save this file into OneDrive, Google Drive, Dropbox, or cloud-synced Downloads/Desktop folders.',
      '- If you configured an optional BIP-39 Passphrase ("25th word"), it is NOT included here — record it separately.',
    ];
    saveDialogInProgressRef.current = true;
    try {
      const saveRes = await saveRecoveryTextFile(filename, `${lines.join('\n')}\n`);
      if (saveRes.cancelled) {
        setDaemonMsg({
          type: 'ok',
          text: 'Save cancelled — no recovery .txt file was written to disk.',
        });
      } else if (saveRes.ok) {
        setDaemonMsg({
          type: 'ok',
          text: saveRes.usedNativeDialog
            ? `Saved recovery backup via Windows Save As… (${saveRes.savedPath || filename}) without adding it to Windows Recent Files.`
            : `Downloaded offline recovery file ${filename} — move it immediately to offline/USB storage and delete it from Downloads.`,
        });
      } else {
        setDaemonMsg({
          type: 'err',
          text: saveRes.error || 'Failed to save recovery backup file.',
        });
      }
    } catch (err) {
      setDaemonMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to save recovery backup file.',
      });
    } finally {
      saveDialogInProgressRef.current = false;
    }
  };

  const openPurgeSeedModal = () => {
    setPurgePassword('');
    setShowPurgePassword(false);
    setPurgeBackupAck(false);
    setPurgeConfirmKeyword('');
    setPurgeModalError(null);
    setConfirmPurgeDaemonSeed(true);
  };

  const handlePurgeDaemonSeed = () =>
    runVaultMutation('purge_daemon_seed', async () => {
      if (!purgeBackupAck) {
        setPurgeModalError('Confirm that you have safely backed up the recovery phrase offline.');
        return;
      }
      if (purgeConfirmKeyword.trim().toUpperCase() !== 'PURGE') {
        setPurgeModalError('Type PURGE in the confirmation box to proceed.');
        return;
      }
      if (purgePassword.length === 0) {
        setPurgeModalError('Enter your hot wallet encryption password to authorize purging the stored seed.');
        return;
      }
      setDaemonBusy(true);
      setDaemonMsg(null);
      setPurgeModalError(null);
      try {
        const res = await api.purgeLiveDaemonSeed(purgePassword);
        if (res.state) onStateChange(res.state);
        hideDaemonSeed();
        resetSecretVisibilityToggles();
        setDaemonMsg({
          type: 'ok',
          text: 'Purged recovery seed phrase from the local wallet-rpc-daemon SQLite database (password verified). Active staking continues unaffected.',
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Failed to purge seed phrase from wallet-rpc-daemon.';
        setPurgePassword('');
        setShowPurgePassword(false);
        setPurgeModalError(msg);
        setDaemonMsg({ type: 'err', text: msg });
      } finally {
        setDaemonBusy(false);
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
          text: 'Both Bech32m addresses validated and saved strictly to local user-data.',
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
    if (coldMatchesHotDaemon) {
      setAddrMsg({
        type: 'err',
        text: 'Custody separation blocked: Cold Decommission address cannot match an address controlled by your PC Hot Staking wallet-rpc-daemon.',
      });
      return;
    }
    const savedMain = (state.vault.mainWalletDepositAddress || '').trim();
    const savedCold = (state.vault.coldDecommissionAddress || '').trim();
    const addressesChanged = mainTrimmed !== savedMain || coldTrimmed !== savedCold;
    if (
      !state.vault.isFreshInstallUnconfigured &&
      addressesChanged &&
      (savedMain.length > 0 || savedCold.length > 0)
    ) {
      setConfirmSaveMainnetAddrs(true);
      return;
    }
    await executeSaveAddresses();
  };

  const mainTrimmed = mainAddr.trim();
  const coldTrimmed = coldAddr.trim();
  const mainValidation = validateMintlayerAddress(mainAddr, ['mtc']);
  const coldValidation = validateMintlayerAddress(coldAddr, ['mtc']);
  const mainIsTestnet = !mainValidation.valid && mainTrimmed.toLowerCase().startsWith('tmt1');
  const coldIsTestnet = !coldValidation.valid && coldTrimmed.toLowerCase().startsWith('tmt1');
  const mainEqualsCold = Boolean(
    mainTrimmed && coldTrimmed && mainTrimmed.toLowerCase() === coldTrimmed.toLowerCase()
  );
  // L10: Client-side parity with OnboardingModal — prevent binding Cold Decommission to any PC Hot Daemon address
  const hotDaemonAddrsLower = new Set(
    [
      state.liveDaemonWallet.primaryDepositAddress,
      state.liveDaemonWallet.delegationOwnerAddress,
      ...(state.liveDaemonWallet.accountAddresses || []),
    ]
      .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      .map((a) => a.trim().toLowerCase())
  );
  const coldMatchesHotDaemon = Boolean(
    coldTrimmed && hotDaemonAddrsLower.has(coldTrimmed.toLowerCase())
  );
  const isLiveRpc = state.poolWalletRegistry.executionMode === 'live_wallet_rpc';
  const isOpenWalletUnencrypted =
    state.liveDaemonWallet.walletOpen && !state.liveDaemonWallet.encryptionEnabled;
  const needsPasswordConfirmation =
    !state.liveDaemonWallet.walletOpen || isOpenWalletUnencrypted;
  const daemonPasswordHazards = detectPassphraseHazards(daemonPassword, 'password');
  const bip39PassphraseHazards = detectPassphraseHazards(bip39Passphrase, 'passphrase');
  const bip39MatchesEncryptionPass =
    bip39Passphrase.length > 0 && daemonPassword.length > 0 && bip39Passphrase === daemonPassword;
  const shortfall = Math.max(0, state.vault.requiredFundingMl - state.vault.stagingVaultBalanceMl);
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
      {/* Header */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold text-white">
            Wallets &amp; Custody Separation
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Hot staking keys live exclusively in <span className="font-mono text-emerald-300">127.0.0.1 wallet-rpc-daemon</span>.
            Main Wallet receives harvested rewards; Cold Decommission Vault controls permanent pool exit.
          </p>
        </div>

        <div
          className={`flex shrink-0 items-center gap-2.5 rounded-xl border px-4 py-2.5 text-xs ${
            isLiveRpc
              ? 'border-emerald-500/45 bg-emerald-950/35 text-emerald-200'
              : 'border-sky-500/45 bg-sky-950/30 text-sky-200'
          }`}
        >
          <Radio className={`h-4 w-4 shrink-0 ${isLiveRpc ? 'text-emerald-400' : 'text-sky-400'}`} />
          <div>
            <div className="font-semibold text-white">
              {state.poolWalletRegistry.executionBadgeLabel}
            </div>
            <div className="text-[11px] opacity-85">
              {isLiveRpc
                ? 'Local 127.0.0.1 RPC active · Real Mainnet ML'
                : 'Waiting for local 127.0.0.1 wallet-rpc-daemon'}
            </div>
          </div>
        </div>
      </div>

      {/* Section 1: Live 127.0.0.1 wallet-rpc-daemon Hot Staking & Harvester Wallet Manager */}
      <section className="space-y-4 rounded-xl border border-emerald-500/30 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                PC Hot Staking &amp; Harvester Wallet (127.0.0.1 wallet-rpc-daemon)
              </h2>
              <p className="text-xs text-slate-400">
                Real Mainnet funding, block signing, and self-delegation ownership happen inside{' '}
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
              <span className="font-semibold text-white">PC Hot Funding Address (Account 0)</span>
              <span className="font-mono text-emerald-300">
                Confirmed: {state.liveDaemonWallet.confirmedSpendableMl.toLocaleString()} ML
              </span>
            </div>
            <div className="flex items-center gap-2">
              <div className="flex-1 truncate rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-emerald-300">
                {state.liveDaemonWallet.primaryDepositAddress ||
                  'Create or open a wallet in wallet-rpc-daemon to obtain your mtc1... funding address'}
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
              <span className="font-mono text-emerald-300">wallet-rpc-daemon</span> address.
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
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Account 0 Receive Addresses"
                    className="ml-scroll-window max-h-36 space-y-1.5 overflow-y-auto pr-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
                  >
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
            {isOpenWalletUnencrypted && (
              <div className="rounded-lg border border-rose-500/45 bg-rose-950/35 px-3 py-2 text-[11px] leading-relaxed text-rose-200">
                <strong className="text-rose-100">UNENCRYPTED HOT WALLET DETECTED:</strong> Your open{' '}
                <span className="font-mono">mainnet-hot-wallet.sqlite</span> is currently unencrypted on disk. Set and confirm a strong password below, then click{' '}
                <strong>Encrypt Open Wallet Now</strong> before funding.
              </div>
            )}
            <div className="space-y-1">
              <label
                htmlFor="daemon-wallet-password-input"
                className="block text-[11px] font-medium text-slate-300"
              >
                {state.liveDaemonWallet.walletOpen && !isOpenWalletUnencrypted
                  ? 'Hot Wallet Unlock Password'
                  : 'Hot Wallet Encryption Password (Required, min 8 chars)'}
              </label>
              <div className="relative">
                <input
                  id="daemon-wallet-password-input"
                  ref={daemonPasswordInputRef}
                  data-secret-input="password"
                  type={showDaemonPassword ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  value={daemonPassword}
                  onCopy={(e) => e.preventDefault()}
                  onCut={(e) => e.preventDefault()}
                  onChange={(e) => {
                    const sanitized = sanitizePassphraseInput(e.target.value);
                    setDaemonPassword(sanitized.value);
                    if (highlightDaemonPassword) setHighlightDaemonPassword(false);
                  }}
                  placeholder={
                    state.liveDaemonWallet.walletOpen && !isOpenWalletUnencrypted
                      ? 'Enter hot wallet password to unlock or reveal seed'
                      : 'Enter a strong password (min 8 chars, required)'
                  }
                  className={`w-full rounded-lg border bg-slate-950 py-1.5 pl-3 pr-9 font-mono text-xs text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none ${
                    highlightDaemonPassword
                      ? 'border-amber-400 ring-2 ring-amber-400/50'
                      : 'border-slate-600'
                  }`}
                />
                <button
                  type="button"
                  aria-label={showDaemonPassword ? 'Hide password' : 'Show password'}
                  onClick={() => setShowDaemonPassword((v) => !v)}
                  className="absolute inset-y-0 right-1.5 inline-flex items-center px-1.5 text-slate-400 hover:text-slate-200"
                >
                  {showDaemonPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              {needsPasswordConfirmation && daemonPasswordHazards.length > 0 && (
                <div className="space-y-0.5 pt-0.5 text-[10.5px] text-amber-300">
                  {daemonPasswordHazards.map((w, idx) => (
                    <div key={idx}>⚠ {w}</div>
                  ))}
                </div>
              )}
            </div>

            {needsPasswordConfirmation && (
              <div className="space-y-1">
                <label
                  htmlFor="daemon-wallet-confirm-password-input"
                  className="flex items-center justify-between text-[11px] font-medium text-slate-300"
                >
                  <span>
                    Confirm Encryption Password{' '}
                    {!state.liveDaemonWallet.walletOpen && (
                      <span className="font-normal text-slate-500">(Create / Recover)</span>
                    )}
                  </span>
                  {confirmDaemonPassword.length > 0 && (
                    <span
                      className={`font-mono text-[10px] ${
                        daemonPassword === confirmDaemonPassword
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                      }`}
                    >
                      {daemonPassword === confirmDaemonPassword ? 'Matches' : 'Mismatch'}
                    </span>
                  )}
                </label>
                <div className="relative">
                  <input
                    id="daemon-wallet-confirm-password-input"
                    data-secret-input="password"
                    type={showConfirmDaemonPassword ? 'text' : 'password'}
                    autoComplete="off"
                    spellCheck={false}
                    value={confirmDaemonPassword}
                    onCopy={(e) => e.preventDefault()}
                    onCut={(e) => e.preventDefault()}
                    onChange={(e) => {
                      const sanitized = sanitizePassphraseInput(e.target.value);
                      setConfirmDaemonPassword(sanitized.value);
                    }}
                    placeholder="Re-enter encryption password to prevent typos"
                    className="w-full rounded-lg border border-slate-600 bg-slate-950 py-1.5 pl-3 pr-9 font-mono text-xs text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    aria-label={
                      showConfirmDaemonPassword ? 'Hide confirm password' : 'Show confirm password'
                    }
                    onClick={() => setShowConfirmDaemonPassword((v) => !v)}
                    className="absolute inset-y-0 right-1.5 inline-flex items-center px-1.5 text-slate-400 hover:text-slate-200"
                  >
                    {showConfirmDaemonPassword ? (
                      <EyeOff className="h-3.5 w-3.5" />
                    ) : (
                      <Eye className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </div>
            )}

            {!state.liveDaemonWallet.walletOpen && (
              <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <button
                  type="button"
                  onClick={() => setShowBip39PassphraseSection((v) => !v)}
                  className="flex w-full items-center justify-between text-left text-[11px] font-semibold text-sky-300 hover:text-sky-200"
                >
                  <span>Optional BIP-39 Passphrase (&ldquo;25th Word&rdquo; — Advanced)</span>
                  <span className="font-mono text-[10px] text-slate-400">
                    {showBip39PassphraseSection ? 'Hide' : bip39Passphrase ? 'Configured' : 'Optional'}
                  </span>
                </button>
                {showBip39PassphraseSection && (
                  <div className="space-y-2 border-t border-slate-800 pt-2">
                    <p className="text-[10.5px] leading-relaxed text-slate-400">
                      <strong className="text-amber-300">Different from your Wallet Encryption Password above:</strong>{' '}
                      A BIP-39 passphrase mathematically derives a separate wallet from your 24 words. It is{' '}
                      <strong className="text-slate-200">never stored on disk</strong> — losing it permanently loses access to funds. Leave blank unless you specifically use a 25th word.
                    </p>
                    <div className="space-y-1">
                      <label
                        htmlFor="daemon-bip39-passphrase-input"
                        className="block text-[10.5px] font-medium text-slate-300"
                      >
                        BIP-39 Passphrase (optional)
                      </label>
                      <div className="relative">
                        <input
                          id="daemon-bip39-passphrase-input"
                          data-secret-input="password"
                          type={showBip39Passphrase ? 'text' : 'password'}
                          autoComplete="off"
                          spellCheck={false}
                          value={bip39Passphrase}
                          onCopy={(e) => e.preventDefault()}
                          onCut={(e) => e.preventDefault()}
                          onChange={(e) => {
                            const sanitized = sanitizePassphraseInput(e.target.value);
                            setBip39Passphrase(sanitized.value);
                          }}
                          placeholder="Leave blank for standard 24-word wallet"
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pl-3 pr-9 font-mono text-xs text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                        />
                        <button
                          type="button"
                          aria-label={showBip39Passphrase ? 'Hide BIP-39 passphrase' : 'Show BIP-39 passphrase'}
                          onClick={() => setShowBip39Passphrase((v) => !v)}
                          className="absolute inset-y-0 right-1.5 inline-flex items-center px-1.5 text-slate-400 hover:text-slate-200"
                        >
                          {showBip39Passphrase ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                    </div>
                    {bip39Passphrase.length > 0 && (
                      <div className="space-y-1">
                        <label
                          htmlFor="daemon-bip39-confirm-input"
                          className="flex items-center justify-between text-[10.5px] font-medium text-slate-300"
                        >
                          <span>Confirm BIP-39 Passphrase</span>
                          {confirmBip39Passphrase.length > 0 && (
                            <span
                              className={`font-mono text-[10px] ${
                                bip39Passphrase === confirmBip39Passphrase
                                  ? 'text-emerald-400'
                                  : 'text-rose-400'
                              }`}
                            >
                              {bip39Passphrase === confirmBip39Passphrase ? 'Matches' : 'Mismatch'}
                            </span>
                          )}
                        </label>
                        <div className="relative">
                          <input
                            id="daemon-bip39-confirm-input"
                            data-secret-input="password"
                            type={showConfirmBip39Passphrase ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            value={confirmBip39Passphrase}
                            onCopy={(e) => e.preventDefault()}
                            onCut={(e) => e.preventDefault()}
                            onChange={(e) => {
                              const sanitized = sanitizePassphraseInput(e.target.value);
                              setConfirmBip39Passphrase(sanitized.value);
                            }}
                            placeholder="Re-enter BIP-39 passphrase identically"
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pl-3 pr-9 font-mono text-xs text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            aria-label={
                              showConfirmBip39Passphrase
                                ? 'Hide confirm BIP-39 passphrase'
                                : 'Show confirm BIP-39 passphrase'
                            }
                            onClick={() => setShowConfirmBip39Passphrase((v) => !v)}
                            className="absolute inset-y-0 right-1.5 inline-flex items-center px-1.5 text-slate-400 hover:text-slate-200"
                          >
                            {showConfirmBip39Passphrase ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    )}
                    {(bip39PassphraseHazards.length > 0 || bip39MatchesEncryptionPass) && (
                      <div className="space-y-0.5 text-[10.5px] text-amber-300">
                        {bip39PassphraseHazards.map((w, idx) => (
                          <div key={idx}>⚠ {w}</div>
                        ))}
                        {bip39MatchesEncryptionPass && (
                          <div>
                            ⚠ Your BIP-39 passphrase matches your Wallet Encryption Password. Consider keeping them distinct so an encryption password compromise does not reveal your 25th word.
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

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
              ) : isOpenWalletUnencrypted ? (
                <>
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy}
                    onClick={() => void handleEncryptOpenDaemonWallet()}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
                  >
                    Encrypt Open Wallet Now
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
                <strong>Unlock for Staking</strong> or <strong>Reveal Recovery Seed</strong>.
              </p>
            )}
          </div>
        </div>

        {showDaemonRecoverBox && !state.liveDaemonWallet.walletOpen && (
          <div className="space-y-2 rounded-lg border border-amber-500/35 bg-[#0b1120] p-3.5 text-xs">
            <div className="font-semibold text-amber-300">Recover Existing Mintlayer Core Hot Staking Seed (12 or 24 words)</div>
            <div className="rounded-md border border-amber-500/35 bg-amber-950/35 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-200">
              <strong>Screen-Capture Notice:</strong> Desktop screen-capture protection is off for Windows Phone Link convenience — pause screen sharing, screen recording, and Windows Recall while entering your recovery seed. ML-PoolOps automatically verifies and blocks importing your Cold Decommission Vault seed.
            </div>
            <textarea
              rows={2}
              data-allow-secret-paste="true"
              autoComplete="off"
              spellCheck={false}
              value={daemonRecoverSeed}
              onCopy={(e) => e.preventDefault()}
              onCut={(e) => e.preventDefault()}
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

            <div className="rounded-md border border-amber-500/40 bg-amber-950/40 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-200">
              <strong>Screen-Capture Notice:</strong> Desktop screen-capture protection is intentionally disabled for Windows Phone Link / remote-operator convenience. Pause screen sharing, screen recording, RDP mirroring, and Windows Recall while your recovery seed is visible. Seed clipboard copy remains hard-blocked from Windows Cloud Clipboard &amp; Win+V history.
            </div>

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

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCopyDaemonSeed()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Copy className="h-3.5 w-3.5" />
                Copy Seed (SHA-256 Verified · Local Only · 30s Auto-Clear)
              </button>
              <button
                type="button"
                onClick={() => setConfirmDownloadRecoveryTxt(true)}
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
                    Clear Now
                  </button>
                </div>
              )}
              {state.liveDaemonWallet.seedStoredInDaemon !== false && (
                <div className="ml-auto flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={daemonBusy || anyVaultMutationBusy}
                    onClick={openPurgeSeedModal}
                    className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
                  >
                    Purge Seed from PC DB
                  </button>
                </div>
              )}
            </div>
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

      {/* Section 2: External Destination Addresses (Main & Cold) + Funding Readiness */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-7">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2">
              <Wallet className="h-4 w-4 text-sky-400" />
              <h2 className="font-display text-base font-semibold text-white">
                External Destination Addresses (Main &amp; Cold)
              </h2>
            </div>
            <span className="font-mono text-[11px] text-slate-400">Zero Private Keys Here</span>
          </div>

          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-2 rounded-lg border border-slate-800 bg-[#0b1120]/80 p-2.5 text-[11px] sm:grid-cols-3">
              <div className="rounded border border-amber-500/25 bg-amber-500/5 p-2">
                <div className="font-semibold text-amber-300">1. PC Hot Wallet</div>
                <p className="mt-0.5 text-slate-400">Signs blocks &amp; owns self-delegation; cannot decommission pools.</p>
              </div>
              <div className="rounded border border-sky-500/25 bg-sky-500/5 p-2">
                <div className="font-semibold text-sky-300">2. Main Wallet (mtc1…)</div>
                <p className="mt-0.5 text-slate-400">Receives harvested rewards directly with zero extra sweep hop.</p>
              </div>
              <div className="rounded border border-emerald-500/25 bg-emerald-500/5 p-2">
                <div className="font-semibold text-emerald-300">3. Cold Vault (mtc1…)</div>
                <p className="mt-0.5 text-slate-400">External hardware/mobile key that alone signs pool decommission.</p>
              </div>
            </div>

            <div>
              <label className="mb-1 flex items-center justify-between text-xs text-slate-300">
                <span>Main Wallet Deposit Address (Harvested Rewards)</span>
                <span
                  className={`font-mono text-[11px] ${
                    !mainTrimmed
                      ? 'text-amber-400'
                      : mainValidation.valid
                        ? 'text-emerald-400'
                        : mainIsTestnet
                          ? 'text-amber-300'
                          : 'text-rose-400'
                  }`}
                >
                  {!mainTrimmed
                    ? 'Blank — Enter Yours for Mainnet'
                    : mainValidation.valid
                      ? `Valid ${mainValidation.encoding?.toUpperCase()} (${mainValidation.hrp}1)`
                      : mainIsTestnet
                        ? 'Testnet (tmt1) — Mainnet requires mtc1…'
                        : 'Invalid Checksum'}
                </span>
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={mainAddr}
                  onChange={(e) => setMainAddr(e.target.value)}
                  placeholder="Enter your Mintlayer Mainnet address (mtc1...)"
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
                  Verify prefix &amp; suffix:{' '}
                  <span className="text-emerald-300">{formatAddressPreviewEnds(mainTrimmed)}</span>
                </p>
              )}
              {mainTrimmed && !mainValidation.valid && (
                <p className="mt-1 text-xs text-rose-400">{mainValidation.error}</p>
              )}
            </div>

            <div>
              <label className="mb-1 flex items-center justify-between text-xs text-slate-300">
                <span>Cold Decommission Address (External / Hardware)</span>
                <span
                  className={`font-mono text-[11px] ${
                    !coldTrimmed
                      ? 'text-amber-400'
                      : coldValidation.valid
                        ? 'text-emerald-400'
                        : coldIsTestnet
                          ? 'text-amber-300'
                          : 'text-rose-400'
                  }`}
                >
                  {!coldTrimmed
                    ? 'Blank — Enter Yours for Mainnet'
                    : coldValidation.valid
                      ? `Valid ${coldValidation.encoding?.toUpperCase()} (${coldValidation.hrp}1)`
                      : coldIsTestnet
                        ? 'Testnet (tmt1) — Mainnet requires mtc1…'
                        : 'Invalid Checksum'}
                </span>
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={coldAddr}
                  onChange={(e) => setColdAddr(e.target.value)}
                  placeholder="Enter your cold storage address (mtc1...)"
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
                  Verify prefix &amp; suffix:{' '}
                  <span className="text-amber-300">{formatAddressPreviewEnds(coldTrimmed)}</span>
                </p>
              )}
              {coldTrimmed && !coldValidation.valid && (
                <p className="mt-1 text-xs text-rose-400">{coldValidation.error}</p>
              )}
              {mainEqualsCold && (
                <p className="mt-1.5 rounded-md border border-rose-500/45 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300">
                  Blocked: Main Wallet and Cold Decommission addresses must be distinct.
                </p>
              )}
              {coldMatchesHotDaemon && (
                <p className="mt-1.5 rounded-md border border-rose-500/45 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300">
                  Blocked: Cold Decommission address cannot be one of your PC Hot Wallet addresses. Use a separate offline/hardware Cold Vault address.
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

            {state.rewardStrategy.launchBehavior === 'auto_launch' && (
              <div
                role="note"
                className="flex items-start gap-2 rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100"
              >
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400"
                  aria-hidden="true"
                />
                <span>
                  Saving a changed Cold Decommission Address will automatically pause{' '}
                  <strong className="text-amber-300">Auto-Launch New Pools</strong> until you
                  review and re-confirm the new Cold destination.
                </span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400">
                Saved to <span className="font-mono text-slate-300">{state.storageIsolation.windowsDisplayPath}</span>
              </span>
              <button
                type="button"
                disabled={
                  savingAddrs ||
                  anyVaultMutationBusy ||
                  !mainValidation.valid ||
                  !coldValidation.valid ||
                  mainEqualsCold ||
                  coldMatchesHotDaemon
                }
                onClick={() => void handleSaveAddresses()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500 disabled:opacity-40"
              >
                {savingAddrs ? 'Saving…' : 'Validate & Save Destination Addresses'}
              </button>
            </div>
          </div>
        </section>

        {/* Mainnet Funding Readiness */}
        <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:col-span-5">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h2 className="font-display text-base font-semibold text-white">
              Mainnet Funding Readiness
            </h2>
            <span className={`font-mono text-[11px] font-semibold ${isLiveRpc ? 'text-emerald-400' : 'text-amber-300'}`}>
              {isLiveRpc ? 'LIVE wallet-rpc-daemon' : 'OFFLINE'}
            </span>
          </div>

          <div className="space-y-2 text-xs">
            <div className="flex justify-between">
              <span className="text-slate-400">Spendable Balance</span>
              <span className="font-mono text-sm font-semibold text-emerald-400">
                {formatMl(state.vault.stagingVaultBalanceMl, state.mode)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">
                Required for {state.globalConfig.targetPoolCount} Pool(s)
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
              <span className="text-slate-400">Funding Status</span>
              <span className={`font-mono font-semibold ${shortfall === 0 ? 'text-emerald-400' : 'text-amber-400'}`}>
                {shortfall === 0 ? 'Fully Funded' : `Need +${formatMl(shortfall, state.mode)}`}
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-sky-500/30 bg-sky-950/20 px-3 py-2.5 text-xs text-sky-200">
            Send Mainnet ML directly to your{' '}
            <strong className="text-emerald-300">PC Hot Funding Address (Account 0)</strong> above to fund new pools.
          </div>
        </section>
      </div>

      {/* Section 3: Pool & Wallet Registry */}
      <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Database className="h-4 w-4 text-sky-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Pool &amp; Wallet Custody Registry (Private Keys Masked)
              </h2>
              <p className="text-xs text-slate-400">
                Saved to <span className="font-mono text-slate-300">{state.poolWalletRegistry.storageDisplayPath}</span>
              </p>
            </div>
          </div>
          <span className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] text-emerald-300">
            Raw Private Keys: MASKED
          </span>
        </div>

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
              <div className="truncate font-mono text-[11px] text-sky-300" title={w.publicAddress}>
                {w.publicAddress}
              </div>
              <div className="rounded bg-slate-900/90 px-2 py-1 font-mono text-[10px] text-slate-300">
                Key: {w.maskedKeyRef}
              </div>
            </div>
          ))}
        </div>

        <div
          id="custody-registry-pools-window"
          tabIndex={0}
          role="region"
          aria-label="Pool Custody Registry"
          className="ml-scroll-window max-h-80 overflow-auto rounded-lg border border-slate-800 bg-[#0b1120] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
        >
          <table className="w-full min-w-[780px] border-separate border-spacing-0 text-left text-xs">
            <caption className="sr-only">
              Pool and Wallet Custody Registry with masked private keys
            </caption>
            <thead className="sticky top-0 z-10 bg-[#111827] text-slate-400">
              <tr className="text-[11px] uppercase tracking-wide">
                <th scope="col" className="border-b border-slate-800 px-3.5 py-2.5 font-medium">Pool &amp; Address</th>
                <th scope="col" className="border-b border-slate-800 px-3.5 py-2.5 font-medium">Status</th>
                <th scope="col" className="border-b border-slate-800 px-3.5 py-2.5 text-right font-medium">Pledge</th>
                <th scope="col" className="border-b border-slate-800 px-3.5 py-2.5 text-right font-medium">Self-Delegation</th>
                <th scope="col" className="border-b border-slate-800 px-3.5 py-2.5 text-right font-medium">External Delegated</th>
                <th scope="col" className="border-b border-slate-800 px-3.5 py-2.5 font-medium">Cold Decommission Address</th>
              </tr>
            </thead>
            <tbody className="[&>tr:not(:last-child)>td]:border-b [&>tr:not(:last-child)>td]:border-slate-800/80">
              {state.poolWalletRegistry.pools.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-xs text-slate-400">
                    No staking pools registered yet.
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
                          <span className="max-w-[175px] truncate font-mono text-[11px] text-slate-400">
                            {entry.poolAddress}
                          </span>
                          <button
                            type="button"
                            onClick={() => void copyAddress(`pool-${entry.poolId}`, entry.poolAddress)}
                            className="rounded border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-300 hover:border-sky-500/50 hover:text-white"
                          >
                            {copiedKey === `pool-${entry.poolId}` ? 'Copied!' : 'Copy'}
                          </button>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <span className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${badge.tone}`}>
                          {badge.label}
                        </span>
                        {entry.status === 'UNBONDING_LOCK' && (() => {
                          const matchedPool = state.pools.find(
                            (p) =>
                              p.id === entry.poolId ||
                              p.poolAddress.toLowerCase() === entry.poolAddress.toLowerCase()
                          );
                          const remBlocks =
                            matchedPool?.state === 'UNBONDING_LOCK'
                              ? matchedPool.unbondingBlocksRemaining
                              : (entry.unbondingBlocksRemaining ??
                                matchedPool?.unbondingBlocksRemaining ??
                                0);
                          const totalBlocks =
                            matchedPool?.state === 'UNBONDING_LOCK'
                              ? matchedPool.unbondingTotalBlocks
                              : (entry.unbondingTotalBlocks ??
                                matchedPool?.unbondingTotalBlocks ??
                                7200);
                          const startHeight =
                            matchedPool?.state === 'UNBONDING_LOCK'
                              ? (matchedPool.unbondingStartHeight ?? entry.unbondingStartHeight ?? null)
                              : (entry.unbondingStartHeight ?? matchedPool?.unbondingStartHeight ?? null);
                          const cd = formatUnbondingCountdown({
                            blocksRemaining: remBlocks,
                            totalBlocks,
                            startHeight,
                            currentHeight: registryChainHeight,
                            blockTimeSeconds: registryObservedBlockTimeSec,
                            elapsedSinceAnchorSec: registryElapsedSinceAnchorSec,
                            anchorMs: registryUnbondingAnchorMs,
                            nowMs: registryCountdownNowMs,
                          });
                          return (
                            <div className="mt-1 font-mono text-[10px] text-orange-300 whitespace-nowrap tabular-nums">
                              {cd.isMatured
                                ? 'Matured'
                                : `${cd.etaShort} · ${cd.remainingBlocks.toLocaleString()} ${cd.remainingBlocks === 1 ? 'blk' : 'blks'}`}
                            </div>
                          );
                        })()}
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
                        <span className="block max-w-[210px] truncate font-mono text-[11px] text-amber-200">
                          {entry.coldDecommissionAddress}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {activeVaultUnbondingLocks.length > 0 && (() => {
          const totalLockedMl = activeVaultUnbondingLocks.reduce(
            (sum, lk) => sum + (Number.isFinite(lk.amountMl) ? lk.amountMl : 0),
            0
          );
          return (
            <div className="space-y-2.5 rounded-lg border border-amber-500/30 bg-[#0b1120] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold text-amber-200">
                    Active Delegation Unstaking &amp; Harvest Locks ({activeVaultUnbondingLocks.length})
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Locked UTXOs awaiting 7,200-block (~10-day) maturity before becoming spendable in your payout wallet.
                  </p>
                </div>
                <span className="font-mono text-xs font-semibold text-amber-300 tabular-nums">
                  {formatMl(Number(totalLockedMl.toFixed(2)), state.mode, 2)} Locked
                </span>
              </div>
              <div
                id="vault-unbonding-locks-window"
                tabIndex={0}
                role="region"
                aria-label="Active Delegation Unstaking and Harvest Locks"
                className="ml-scroll-window ml-scroll-window--hints max-h-60 overflow-y-auto rounded-md border border-slate-800/80 bg-[#090d16]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400"
              >
                <div className="grid grid-cols-1 gap-2 p-2 md:grid-cols-2">
                  {activeVaultUnbondingLocks.map((lk) => {
                    const cd = formatUnbondingCountdown({
                      blocksRemaining: lk.blocksRemaining,
                      totalBlocks: lk.totalBlocks,
                      startHeight: lk.startHeight,
                      unlockHeight: lk.unlockHeight,
                      currentHeight: registryChainHeight,
                      blockTimeSeconds: registryObservedBlockTimeSec,
                      elapsedSinceAnchorSec: lk.pendingMempool ? 0 : registryElapsedSinceAnchorSec,
                      anchorMs: registryUnbondingAnchorMs,
                      nowMs: registryCountdownNowMs,
                      pendingMempool: lk.pendingMempool === true,
                    });
                    return (
                      <div
                        key={`vault-unbond-${lk.id}`}
                        className="rounded-md border border-slate-800 bg-[#111827] px-3 py-2 text-[11px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-mono font-semibold text-white tabular-nums">
                            {formatMl(lk.amountMl, state.mode, 2)}{' '}
                            <span className="font-normal text-slate-400">
                              · {lk.kind === 'delegation_unstake'
                                ? 'Unstake'
                                : lk.kind === 'pool_decommission'
                                  ? 'Pool Decomm'
                                  : 'Harvest'}
                            </span>
                          </span>
                          <span className="font-mono font-semibold text-amber-300 tabular-nums">
                            {lk.pendingMempool
                              ? `Mempool · ~${cd.etaShort}`
                              : cd.isMatured
                                ? 'Matured'
                                : `${cd.etaShort} · ${cd.remainingBlocks.toLocaleString()} ${cd.remainingBlocks === 1 ? 'blk' : 'blks'}`}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-slate-400 tabular-nums">
                          <span className="truncate">
                            {lk.poolLabel}
                            {lk.destinationAddress
                              ? ` -> ${formatAddressPreviewEnds(lk.destinationAddress)}`
                              : ''}
                          </span>
                          <span>
                            {lk.pendingMempool
                              ? 'Awaiting confirmation'
                              : cd.unlockHeight !== null
                                ? `Unlock #${cd.unlockHeight.toLocaleString()}`
                                : '7,200-block lock'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        })()}
      </section>

      {/* Section 4: Live On-Chain Sync & Cold Decommission Wizard */}
      <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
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
            disabled={syncBusy || anyVaultMutationBusy}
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
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Pending Cold Decommission Requests"
                  className="ml-scroll-window flex max-h-28 flex-wrap gap-1.5 overflow-y-auto pr-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400"
                >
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
                disabled={decommBusy || anyVaultMutationBusy}
                onClick={() => void handleGenerateColdDecomm()}
                className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
              >
                Generate Hex
              </button>
            </div>
            {callbackOriginOptions.length > 1 && (
              <div className="space-y-1 rounded-md border border-slate-800 bg-slate-950/60 p-2.5">
                <label
                  htmlFor="cold-decomm-callback-origin"
                  className="block text-[11px] font-semibold text-sky-300"
                >
                  Mintlayer AIO Callback Origin (Match Paired Transport)
                </label>
                <select
                  id="cold-decomm-callback-origin"
                  value={selectedCallbackOrigin}
                  onChange={(e) => setSelectedCallbackOrigin(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-[11px] text-white focus:border-sky-500 focus:outline-none"
                >
                  {callbackOriginOptions.map((opt) => (
                    <option key={opt.url} value={opt.url}>
                      {opt.label} — {opt.url}
                    </option>
                  ))}
                </select>
                <p className="text-[10.5px] leading-relaxed text-slate-400">
                  Select the same origin Mintlayer AIO was paired with (Custom HTTPS Tunnel vs Home Wi-Fi LAN) so Cold Decommission callback verification succeeds.
                </p>
              </div>
            )}
            {unsignedHex && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                  <span>Unsigned Hex (sign offline or in Mintlayer AIO):</span>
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
                    <div className="flex flex-wrap items-center justify-between gap-1 font-semibold text-amber-300">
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
                          <span className="text-slate-400">Decoded Destination</span>
                          <span className="truncate text-amber-300">
                            {formatAddressPreviewEnds(
                              decodedUnsignedPreview.primaryOutput.destinationAddress
                            )}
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
                  <span className="text-emerald-300">Decoded Signed Transaction</span>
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
                {decodedSignedPreview.ok && decodedSignedPreview.primaryOutput && (
                  <>
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-400">Decoded Destination</span>
                      <span className="truncate text-amber-300">
                        {decodedSignedPreview.primaryOutput.destinationAddress}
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
                  </>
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
                disabled={decommBusy || anyVaultMutationBusy || !signedHex.trim()}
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
      </section>

      {/* Section 5: Local User-Data Isolation */}
      <section className="space-y-4 rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <FolderLock className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="font-display text-base font-semibold text-white">
                Local User-Data Isolation
              </h2>
              <p className="text-xs text-slate-400">
                All pool registries, profile settings, and RPC data live strictly outside the app directory.
              </p>
            </div>
          </div>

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
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#0b1120] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-white">Isolated Storage Path</div>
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
                  !isColdDecommissionBroadcastSafe(
                    confirmBroadcastTx.decoded,
                    Boolean(
                      (confirmBroadcastTx.poolId &&
                        pendingDecommMap[confirmBroadcastTx.poolId]?.unsignedHex) ||
                        unsignedHex.trim()
                    )
                  )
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
                  Locking <span className="font-mono text-amber-200">wallet-rpc-daemon</span> halts live PoS block signing and harvesting until you unlock with your encryption password.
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

      {/* Warning Modal: Save Plaintext Hot Wallet Recovery .txt via Save As… (P-6) */}
      {confirmDownloadRecoveryTxt && oneTimeDaemonSeed && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-amber-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div className="space-y-2 text-xs text-slate-300">
                <h3 className="font-display text-lg font-semibold text-white">
                  Save Plaintext Hot Wallet Recovery Backup?
                </h3>
                <p className="leading-relaxed">
                  This creates an <strong className="text-amber-200">unencrypted .txt file</strong> containing your 24-word PC hot staking recovery phrase.
                </p>
                <ul className="list-disc space-y-1 pl-4 text-[11.5px] leading-relaxed text-slate-300">
                  <li>
                    <strong className="text-rose-300">Avoid cloud-synced folders:</strong> Do not save into <span className="font-mono">Downloads</span>, <span className="font-mono">Desktop</span>, or <span className="font-mono">Documents</span> if OneDrive / Google Drive / Dropbox backup is enabled.
                  </li>
                  <li>
                    <strong className="text-emerald-300">Best practice:</strong> Save directly onto a dedicated encrypted/offline USB drive (or write the words down on paper instead).
                  </li>
                  <li>
                    ML-PoolOps will open Windows <strong>Save As…</strong> with <em>Recent Files</em> history disabled so you choose the exact location.
                  </li>
                </ul>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmDownloadRecoveryTxt(false)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDownloadRecoveryTxt()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
              >
                Choose Save Location (Save As…)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modal: Permanently Purge Stored Seed Phrase from SQLite DB (P-4) */}
      {confirmPurgeDaemonSeed && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-lg rounded-xl border border-rose-500/45 bg-[#111827] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="w-full space-y-3 text-xs text-slate-300">
                <div>
                  <h3 className="font-display text-lg font-semibold text-white">
                    Permanently Purge Recovery Seed from PC Database?
                  </h3>
                  <p className="mt-1 leading-relaxed">
                    This irreversibly deletes the stored 24-word mnemonic copy from{' '}
                    <span className="font-mono text-emerald-300">mainnet-hot-wallet.sqlite</span>.
                    Active staking continues unaffected, but you will{' '}
                    <strong className="text-rose-300">never be able to reveal the seed again</strong> from this PC.
                  </p>
                </div>

                <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-800 bg-[#0b1120] p-2.5 text-[11.5px]">
                  <input
                    type="checkbox"
                    checked={purgeBackupAck}
                    onChange={(e) => {
                      setPurgeBackupAck(e.target.checked);
                      if (purgeModalError) setPurgeModalError(null);
                    }}
                    className="mt-0.5 h-3.5 w-3.5 rounded border-slate-600 bg-slate-950 text-rose-500 focus:ring-rose-500"
                  />
                  <span>
                    I confirm I have verified and stored an offline backup of this recovery phrase (paper or encrypted USB) and understand this action cannot be undone.
                  </span>
                </label>

                <div className="space-y-1">
                  <label
                    htmlFor="purge-seed-keyword-input"
                    className="block text-[11px] font-medium text-slate-300"
                  >
                    Type <span className="font-mono font-bold text-rose-300">PURGE</span> to confirm
                  </label>
                  <input
                    id="purge-seed-keyword-input"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={purgeConfirmKeyword}
                    onChange={(e) => {
                      setPurgeConfirmKeyword(e.target.value);
                      if (purgeModalError) setPurgeModalError(null);
                    }}
                    placeholder="Type PURGE"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white placeholder:text-slate-500 focus:border-rose-500 focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="purge-seed-password-input"
                    className="block text-[11px] font-medium text-slate-300"
                  >
                    Re-enter Hot Wallet Encryption Password
                  </label>
                  <div className="relative">
                    <input
                      id="purge-seed-password-input"
                      data-secret-input="password"
                      type={showPurgePassword ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={purgePassword}
                      onCopy={(e) => e.preventDefault()}
                      onCut={(e) => e.preventDefault()}
                      onChange={(e) => {
                        const sanitized = sanitizePassphraseInput(e.target.value);
                        setPurgePassword(sanitized.value);
                        if (purgeModalError) setPurgeModalError(null);
                      }}
                      placeholder="Enter your hot wallet encryption password"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 py-1.5 pl-3 pr-9 font-mono text-xs text-white placeholder:text-slate-500 focus:border-rose-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      aria-label={showPurgePassword ? 'Hide password' : 'Show password'}
                      onClick={() => setShowPurgePassword((v) => !v)}
                      className="absolute inset-y-0 right-1.5 inline-flex items-center px-1.5 text-slate-400 hover:text-slate-200"
                    >
                      {showPurgePassword ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {purgeModalError && (
                  <div className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-2.5 py-1.5 text-[11px] text-rose-200">
                    {purgeModalError}
                  </div>
                )}
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                disabled={daemonBusy}
                onClick={() => {
                  setConfirmPurgeDaemonSeed(false);
                  setPurgePassword('');
                  setShowPurgePassword(false);
                  setPurgeBackupAck(false);
                  setPurgeConfirmKeyword('');
                  setPurgeModalError(null);
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  daemonBusy ||
                  anyVaultMutationBusy ||
                  !purgeBackupAck ||
                  purgeConfirmKeyword.trim().toUpperCase() !== 'PURGE' ||
                  purgePassword.length === 0
                }
                onClick={() => void handlePurgeDaemonSeed()}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {daemonBusy ? 'Verifying & Purging…' : 'Verify Password & Purge Seed'}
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
                  Verify the prefix &amp; suffix of your new destination addresses carefully before saving.
                </p>
                <div className="space-y-2 rounded-lg border border-slate-800 bg-[#0b1120] p-3 font-mono text-[11px]">
                  <div>
                    <span className="text-slate-400">Main Wallet:</span>{' '}
                    <span className="text-emerald-300">{formatAddressPreviewEnds(mainTrimmed)}</span>
                  </div>
                  <div>
                    <span className="text-slate-400">Cold Decomm:</span>{' '}
                    <span className="text-amber-300">{formatAddressPreviewEnds(coldTrimmed)}</span>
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
    </div>
  );
}
