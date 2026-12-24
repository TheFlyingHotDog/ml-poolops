/**
 * Strict BIP-173 (Bech32) and BIP-350 (Bech32m) checksum validator
 * for Mintlayer Mainnet (mtc1..., mpool1..., mdelg1...) and Testnet (tmt1...) addresses.
 */

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const CHARSET_MAP: Record<string, number> = {};
for (let i = 0; i < CHARSET.length; i++) {
  CHARSET_MAP[CHARSET[i]] = i;
}

const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >> i) & 1) {
        chk ^= GENERATOR[i];
      }
    }
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i++) {
    ret.push(hrp.charCodeAt(i) >> 5);
  }
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) {
    ret.push(hrp.charCodeAt(i) & 31);
  }
  return ret;
}

function createChecksum(hrp: string, data: number[], spec: 'bech32' | 'bech32m'): number[] {
  const values = hrpExpand(hrp).concat(data).concat([0, 0, 0, 0, 0, 0]);
  const constant = spec === 'bech32m' ? BECH32M_CONST : BECH32_CONST;
  const mod = polymod(values) ^ constant;
  const ret: number[] = [];
  for (let p = 0; p < 6; p++) {
    ret.push((mod >> (5 * (5 - p))) & 31);
  }
  return ret;
}

export function encodeBech32m(hrp: string, bytes: Uint8Array): string {
  const cleanHrp = hrp.toLowerCase();
  // Convert 8-bit bytes to 5-bit groups
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) {
    words.push((acc << (5 - bits)) & 31);
  }
  const checksum = createChecksum(cleanHrp, words, 'bech32m');
  const combined = words.concat(checksum);
  let out = `${cleanHrp}1`;
  for (const d of combined) {
    out += CHARSET[d];
  }
  return out;
}

export interface Bech32ValidationResult {
  valid: boolean;
  hrp?: string;
  encoding?: 'bech32' | 'bech32m';
  payloadByteLength?: number;
  error?: string;
}

/**
 * Exact Mintlayer Core per-HRP SCALE payload byte lengths:
 *  - Account/destination addresses (mtc/tmt/rmt/smt/mmtc): 21 bytes
 *  - 32-byte IDs (mpool/tpool/mdelg/tdelg/mmltk/tmltk/mordr/tordr): 32 bytes
 *  - VRF public keys & script/staking hashes (mvrfpk/tvrfpk/mshc/mstc): 33 bytes
 *  - Public-key / classical destinations (mptc/mpkc): 34 or 35 bytes
 */
export const MINTLAYER_HRP_BYTE_LENGTHS: Readonly<Record<string, readonly number[]>> = {
  mtc: [21],
  tmt: [21],
  rmt: [21],
  smt: [21],
  mmtc: [21],
  mpool: [32],
  tpool: [32],
  mdelg: [32],
  tdelg: [32],
  mmltk: [32],
  tmltk: [32],
  mordr: [32],
  tordr: [32],
  mvrfpk: [33],
  tvrfpk: [33],
  mshc: [33],
  mstc: [33],
  mptc: [34, 35],
  mpkc: [34, 35],
};

export function validateMintlayerAddress(
  input: string,
  expectedHrps: string[] = ['mtc', 'tmt'],
  requireBech32m: boolean = true
): Bech32ValidationResult {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Address is required.' };
  }
  if (trimmed.length < 14 || trimmed.length > 90) {
    return { valid: false, error: 'Address length must be between 14 and 90 characters.' };
  }

  const hasLower = trimmed !== trimmed.toUpperCase();
  const hasUpper = trimmed !== trimmed.toLowerCase();
  if (hasLower && hasUpper) {
    return { valid: false, error: 'Mixed-case Bech32 addresses are invalid.' };
  }

  const lower = trimmed.toLowerCase();
  const sepIdx = lower.lastIndexOf('1');
  if (sepIdx < 1 || sepIdx + 7 > lower.length) {
    return { valid: false, error: 'Missing valid Bech32 separator ("1") or checksum.' };
  }

  const hrp = lower.slice(0, sepIdx);
  if (!expectedHrps.includes(hrp)) {
    return {
      valid: false,
      error: `Expected prefix ${expectedHrps.map((h) => `${h}1...`).join(' or ')}, got "${hrp}1...".`,
    };
  }

  const dataPart = lower.slice(sepIdx + 1);
  const data: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const ch = dataPart[i];
    if (!Object.hasOwn(CHARSET_MAP, ch)) {
      return { valid: false, error: `Invalid Bech32 character "${ch}" at position ${sepIdx + 2 + i}.` };
    }
    data.push(CHARSET_MAP[ch]);
  }

  const check = polymod(hrpExpand(hrp).concat(data));
  if (check !== BECH32M_CONST && check !== BECH32_CONST) {
    return { valid: false, error: 'Bech32/Bech32m checksum verification failed — check for typos.' };
  }
  if (check === BECH32_CONST && requireBech32m) {
    return {
      valid: false,
      hrp,
      encoding: 'bech32',
      error: 'Legacy Bech32 encoding detected — Mintlayer addresses require strict BIP-350 Bech32m checksums.',
    };
  }

  // Strict BIP-173/BIP-350 5-to-8 bit conversion check: reject non-zero padding bits and truncated payloads
  const payloadWords = data.slice(0, -6);
  let acc = 0;
  let bits = 0;
  let byteCount = 0;
  for (const word of payloadWords) {
    acc = (acc << 5) | word;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      byteCount += 1;
    }
  }
  if (bits >= 5 || (bits > 0 && ((acc << (8 - bits)) & 0xff) !== 0)) {
    return {
      valid: false,
      error: 'Invalid Bech32m padding bits — address payload is malformed.',
    };
  }

  const expectedByteLengths = Object.hasOwn(MINTLAYER_HRP_BYTE_LENGTHS, hrp)
    ? MINTLAYER_HRP_BYTE_LENGTHS[hrp]
    : undefined;
  if (expectedByteLengths) {
    if (!expectedByteLengths.includes(byteCount)) {
      return {
        valid: false,
        hrp,
        encoding: check === BECH32M_CONST ? 'bech32m' : 'bech32',
        payloadByteLength: byteCount,
        error: `Invalid ${hrp}1... payload length (got ${byteCount} bytes, expected ${expectedByteLengths.join(' or ')} bytes).`,
      };
    }
  } else if (byteCount < 20 || byteCount > 64) {
    return {
      valid: false,
      error: 'Invalid Mintlayer address payload length (expected 20–64 bytes).',
    };
  }

  return {
    valid: true,
    hrp,
    encoding: check === BECH32M_CONST ? 'bech32m' : 'bech32',
    payloadByteLength: byteCount,
  };
}

/**
 * Deterministic valid Mintlayer Bech32m generator for simulation addresses and pool/delegation IDs.
 * Uses exact per-HRP Mintlayer Core payload byte lengths (21B for mtc/tmt/mmtc, 32B for mpool/mdelg/mmltk/mordr,
 * 33B for mvrfpk/mshc/mstc, 35B for mptc) and full-width avalanche mixing (xorshift + Murmur3 finalizer)
 * across every payload byte so 250+ simulated pools and delegations never collide.
 */
export function generateDeterministicMintlayerAddress(hrp: string, seedText: string): string {
  const lowerHrp = hrp.toLowerCase();
  const payloadLen =
    lowerHrp === 'mptc'
      ? 35
      : Object.hasOwn(MINTLAYER_HRP_BYTE_LENGTHS, lowerHrp)
        ? MINTLAYER_HRP_BYTE_LENGTHS[lowerHrp][0]
        : 21;
  const bytes = new Uint8Array(payloadLen);
  // Real Mintlayer Core SCALE Destination discriminants:
  //   0x01 = PublicKeyHash (mtc/tmt/rmt/smt), 0x02 || 0x00 = PublicKey (mptc),
  //   0x03 = ScriptHash (mstc), 0x04 = ClassicMultisig (mmtc).
  if (lowerHrp === 'mptc') {
    bytes[0] = 0x02;
    bytes[1] = 0x00;
  } else if (lowerHrp === 'mstc') {
    bytes[0] = 0x03;
  } else if (lowerHrp === 'mmtc') {
    bytes[0] = 0x04;
  } else {
    bytes[0] = 0x01;
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seedText.length; i++) {
    const ch = seedText.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i * 31), 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  const startIdx = lowerHrp === 'mptc' ? 2 : 1;
  for (let i = startIdx; i < bytes.length; i++) {
    let x = (h1 ^ Math.imul(h2 + i, 0x27d4eb2d)) >>> 0;
    x ^= x >>> 16;
    x = Math.imul(x, 0x85ebca6b) >>> 0;
    x ^= x >>> 13;
    x = Math.imul(x, 0xc2b2ae35) >>> 0;
    x ^= x >>> 16;
    bytes[i] = x & 0xff;
    h1 = Math.imul(h1 ^ (x + i * 17), 0x01000193) >>> 0;
    h2 = ((h2 << 5) | (h2 >>> 27)) ^ x;
  }
  return encodeBech32m(lowerHrp, bytes);
}

/**
 * Legacy pre-v1.4.2 deterministic Bech32m derivation retained strictly for verifying
 * sealed role-separated public addresses inside existing .mlvault files upgraded from <= v1.4.1.
 */
export function generateLegacyDeterministicMintlayerAddress(hrp: string, seedText: string): string {
  const bytes = new Uint8Array(21);
  bytes[0] = hrp === 'mtc' ? 0x00 : 0x01;
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  for (let i = 1; i < bytes.length; i++) {
    hash ^= i * 37 + 13;
    hash = Math.imul(hash, 16777619);
    bytes[i] = (hash >>> 0) & 0xff;
  }
  return encodeBech32m(hrp, bytes);
}
