import crypto from 'crypto';
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  generateDeterministicMintlayerAddress,
  generateLegacyDeterministicMintlayerAddress,
} from '../shared/bech32.ts';
import type {
  KeyRoleRecord,
  VaultBundleVerificationResult,
  VaultIntegrityCheckItem,
  VaultIntegrityReport,
  VaultKeyOrigin,
} from '../shared/types.ts';
import { resolveSystem32Binary } from './userDataStore.ts';

/**
 * Local 128-word simulation/practice wordlist used strictly for ML-PoolOps's
 * local_simulation_vault backup drills and offline sandbox testing.
 *
 * IMPORTANT: This is NOT the official 2,048-word BIP-39 dictionary and does NOT
 * derive Mintlayer Core HD mainnet keys. Official Mainnet keys are generated and
 * managed exclusively by Mintlayer Core (`wallet-rpc-daemon` / `wallet-cli`).
 */
const SIMULATION_WORDLIST = [
  'abandon', 'anchor', 'arch', 'atlas', 'autumn', 'badge', 'balcony', 'beacon',
  'birch', 'blossom', 'boulder', 'breeze', 'bridge', 'bronze', 'cabin', 'canyon',
  'canvas', 'cargo', 'cedar', 'chalice', 'cinder', 'cipher', 'citadel', 'clarity',
  'cliff', 'cobalt', 'compass', 'copper', 'coral', 'cradle', 'crest', 'crystal',
  'current', 'cypress', 'dawn', 'delta', 'drift', 'dune', 'echo', 'ember',
  'emerald', 'epoch', 'falcon', 'fathom', 'fern', 'fjord', 'flint', 'forge',
  'fountain', 'frost', 'galley', 'garnet', 'glacier', 'granite', 'grove', 'harbor',
  'harvest', 'haven', 'hearth', 'helix', 'horizon', 'indigo', 'inlet', 'ivory',
  'jasper', 'juniper', 'keel', 'kernel', 'kestrel', 'lagoon', 'lantern', 'larch',
  'lattice', 'laurel', 'ledge', 'lichen', 'linden', 'lotus', 'lumen', 'magnet',
  'maple', 'marble', 'meadow', 'meridian', 'mesa', 'mineral', 'mint', 'monolith',
  'mosaic', 'nebula', 'nectar', 'nickel', 'nomad', 'north', 'oak', 'obsidian',
  'ochre', 'olive', 'onyx', 'orbit', 'orchard', 'osprey', 'outpost', 'oxide',
  'palisade', 'parapet', 'pebble', 'pelican', 'pendulum', 'petrel', 'pewter', 'pillar',
  'pine', 'pioneer', 'plinth', 'prism', 'pulse', 'quartz', 'quiver', 'radiant',
  'ridge', 'ripple', 'river', 'saffron', 'schooner', 'sequoia', 'shale', 'shelter',
];

// Strengthened scrypt KDF for new .mlvault exports (N=32768) + legacy N=16384 backwards compatibility
const SCRYPT_CURRENT = {
  N: 32768,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
  label: 'scrypt (N=32768, r=8, p=1)',
} as const;

const SCRYPT_LEGACY = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 32 * 1024 * 1024,
  label: 'scrypt (N=16384, r=8, p=1)',
} as const;

const HEX_REGEX = /^[0-9a-f]+$/i;
export const DPAPI_V2_ENTROPY_LABEL = 'ML-PoolOps:DPAPI:v2:entropy';
export const MAINNET_REGISTRY_BUNDLE_SCHEMA = 'ml-poolops.mlvault.v2-mainnet-registry';
export const MAINNET_CORE_SEED_SEPARATION_NOTICE =
  'Registry-only Mainnet backup. Your live Mintlayer Core 24-word BIP-39 hot wallet seed is backed up separately via wallet-rpc-daemon and is NEVER placed inside .mlvault files.';

export function resolveWindowsPowerShellPath(): string {
  return resolveSystem32Binary(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
}

function buildDpapiProtectScript(): string {
  return [
    'Add-Type -AssemblyName System.Security;',
    '$b64 = [Console]::In.ReadToEnd().Trim();',
    '$bytes = [Convert]::FromBase64String($b64);',
    `$entropy = [System.Text.Encoding]::UTF8.GetBytes('${DPAPI_V2_ENTROPY_LABEL}');`,
    '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Console]::Out.Write([Convert]::ToBase64String($enc));',
  ].join(' ');
}

function buildDpapiUnprotectScript(): string {
  return [
    'Add-Type -AssemblyName System.Security;',
    '$b64 = [Console]::In.ReadToEnd().Trim();',
    '$bytes = [Convert]::FromBase64String($b64);',
    `$entropy = [System.Text.Encoding]::UTF8.GetBytes('${DPAPI_V2_ENTROPY_LABEL}');`,
    'try {',
    '  $dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    "  [Console]::Out.Write('v2:' + [Convert]::ToBase64String($dec));",
    '} catch {',
    '  $dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    "  [Console]::Out.Write('v1:' + [Convert]::ToBase64String($dec));",
    '}',
  ].join(' ');
}

function parseDpapiUnprotectOutput(
  output: string,
  expectedLength?: number
): { buffer: Buffer; usedLegacyNullEntropy: boolean } | null {
  const trimmed = (output || '').trim();
  if (!trimmed) return null;
  let usedLegacyNullEntropy = false;
  let b64 = trimmed;
  if (trimmed.startsWith('v2:')) {
    b64 = trimmed.slice(3);
    usedLegacyNullEntropy = false;
  } else if (trimmed.startsWith('v1:')) {
    b64 = trimmed.slice(3);
    usedLegacyNullEntropy = true;
  }
  const buf = Buffer.from(b64, 'base64');
  if (expectedLength !== undefined && buf.length !== expectedLength) {
    buf.fill(0);
    return null;
  }
  if (buf.length === 0) return null;
  return { buffer: buf, usedLegacyNullEntropy };
}

function deriveScryptKeyAsync(
  passphrase: string,
  salt: Buffer,
  profile: typeof SCRYPT_CURRENT | typeof SCRYPT_LEGACY
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      passphrase,
      salt,
      32,
      {
        N: profile.N,
        r: profile.r,
        p: profile.p,
        maxmem: profile.maxmem,
      },
      (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      }
    );
  });
}

/**
 * Clearly non-Bech32m practice vault placeholder labels that fail every Mintlayer
 * address validator so no operator or external wallet can ever accidentally send real ML to them.
 */
export function formatPracticeVaultPlaceholderAddress(
  role: 'hot_staking' | 'delegation_withdrawal',
  vaultChecksumSha256: string
): string {
  const tag = role === 'hot_staking' ? 'HOT' : 'DELG';
  const slice =
    role === 'hot_staking'
      ? vaultChecksumSha256.slice(0, 16)
      : vaultChecksumSha256.slice(16, 32);
  return `SIM_PRACTICE_ONLY_${tag}_${slice.toUpperCase()}`;
}

export interface EncryptedAtRestEnvelope {
  algorithm: 'AES-256-GCM';
  aadVersion?: 2;
  dpapiEntropyVersion?: 1 | 2;
  keyProtection:
    | 'Windows DPAPI (CurrentUser) + AES-256-GCM'
    | 'OS-User-Isolated AES-256-GCM (Windows DPAPI on Win11)';
  dpapiProtectedKeyBase64?: string;
  keySaltHex: string;
  ivHex: string;
  authTagHex: string;
  ciphertextHex: string;
}

export interface PersistedEncryptedVaultFile {
  schema: 'ml-poolops.local-vault.v2';
  keyOrigin: VaultKeyOrigin;
  updatedAt: string;
  vaultChecksumSha256: string;
  hotStakingPublicAddress: string;
  delegationWithdrawalPublicAddress: string;
  spotCheckIndices: [number, number];
  backupExported: boolean;
  spotCheckVerified: boolean;
  encryptedAtRestEnvelope: EncryptedAtRestEnvelope;
  note: string;
}

interface SealedVaultState {
  keyOrigin: VaultKeyOrigin;
  hotStakingPublicAddress: string;
  delegationWithdrawalPublicAddress: string;
  vaultChecksumSha256: string;
  encryptedAtRestEnvelope: EncryptedAtRestEnvelope;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function normalizeSpotCheckWord(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^(?:word\s*)?#?\s*\d+\s*[.):\s-]+/i, '') // Gracefully ignore accidental prefixes like "04. anchor", "#11) anchor", or "Word #4: anchor"
    .replace(/^#+/, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function normalizeChecksumPrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^(?:vault\s*)?(?:sha-?256|checksum)\s*[:#=-]?\s*/i, '')
    .replace(/^(?:#|0x)/i, '')
    .replace(/[\s-]+/g, '')
    .toLowerCase();
}

function isValidHexBytes(value: unknown, expectedBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.length === expectedBytes * 2 &&
    HEX_REGEX.test(value)
  );
}

function parseVaultKeyOrigin(raw: unknown): VaultKeyOrigin {
  return raw === 'wallet_rpc_daemon_mainnet'
    ? 'wallet_rpc_daemon_mainnet'
    : 'local_simulation_vault';
}

/**
 * Windows DPAPI (CurrentUser) wrapper using safe System32 PowerShell .NET ProtectedData via stdin
 * with application-specific v2 entropy (`ML-PoolOps:DPAPI:v2:entropy`, zero shell interpolation).
 * Returns null on non-Windows OS.
 */
export function tryWindowsDpapiProtect(rawKey: Buffer): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const psScript = buildDpapiProtectScript();
    const output = execFileSync(
      resolveWindowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        input: rawKey.toString('base64'),
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    ).trim();
    return output.length > 16 ? output : null;
  } catch {
    return null;
  }
}

export function tryWindowsDpapiProtectAsync(rawKey: Buffer): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = execFile(
        resolveWindowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-Command', buildDpapiProtectScript()],
        {
          encoding: 'utf8',
          timeout: 15000,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const out = (stdout || '').trim();
          resolve(out.length > 16 ? out : null);
        }
      );
      child.stdin?.end(rawKey.toString('base64'), 'utf8');
    } catch {
      resolve(null);
    }
  });
}

export function tryWindowsDpapiUnprotectWithMeta(
  protectedBase64: string,
  expectedLength?: number
): { buffer: Buffer; usedLegacyNullEntropy: boolean } | null {
  if (process.platform !== 'win32' || !protectedBase64) return null;
  try {
    const psScript = buildDpapiUnprotectScript();
    const output = execFileSync(
      resolveWindowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        input: protectedBase64.trim(),
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      }
    ).trim();
    return parseDpapiUnprotectOutput(output, expectedLength);
  } catch {
    return null;
  }
}

export function tryWindowsDpapiUnprotectWithMetaAsync(
  protectedBase64: string,
  expectedLength?: number
): Promise<{ buffer: Buffer; usedLegacyNullEntropy: boolean } | null> {
  if (process.platform !== 'win32' || !protectedBase64) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = execFile(
        resolveWindowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-Command', buildDpapiUnprotectScript()],
        {
          encoding: 'utf8',
          timeout: 15000,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          resolve(parseDpapiUnprotectOutput(stdout || '', expectedLength));
        }
      );
      child.stdin?.end(protectedBase64.trim(), 'utf8');
    } catch {
      resolve(null);
    }
  });
}

export function tryWindowsDpapiUnprotect(
  protectedBase64: string,
  expectedLength?: number
): Buffer | null {
  const res = tryWindowsDpapiUnprotectWithMeta(protectedBase64, expectedLength);
  return res ? res.buffer : null;
}

export async function tryWindowsDpapiUnprotectAsync(
  protectedBase64: string,
  expectedLength?: number
): Promise<Buffer | null> {
  const res = await tryWindowsDpapiUnprotectWithMetaAsync(protectedBase64, expectedLength);
  return res ? res.buffer : null;
}

export function dpapiProtectUtf8(secret: string): string | null {
  if (!secret) return null;
  const rawBuf = Buffer.from(secret, 'utf8');
  try {
    return tryWindowsDpapiProtect(rawBuf);
  } finally {
    rawBuf.fill(0);
  }
}

export async function dpapiProtectUtf8Async(secret: string): Promise<string | null> {
  if (!secret) return null;
  const rawBuf = Buffer.from(secret, 'utf8');
  try {
    return await tryWindowsDpapiProtectAsync(rawBuf);
  } finally {
    rawBuf.fill(0);
  }
}

export function dpapiUnprotectUtf8WithMeta(
  protectedBase64: string
): { value: string; usedLegacyNullEntropy: boolean } | null {
  const res = tryWindowsDpapiUnprotectWithMeta(protectedBase64);
  if (!res) return null;
  try {
    return {
      value: res.buffer.toString('utf8'),
      usedLegacyNullEntropy: res.usedLegacyNullEntropy,
    };
  } finally {
    res.buffer.fill(0);
  }
}

export function dpapiUnprotectUtf8(protectedBase64: string): string | null {
  const res = dpapiUnprotectUtf8WithMeta(protectedBase64);
  return res ? res.value : null;
}

export async function dpapiUnprotectUtf8Async(protectedBase64: string): Promise<string | null> {
  const buf = await tryWindowsDpapiUnprotectAsync(protectedBase64);
  if (!buf) return null;
  try {
    return buf.toString('utf8');
  } finally {
    buf.fill(0);
  }
}

function buildLocalVaultAad(meta: {
  keyOrigin: VaultKeyOrigin;
  hotStakingPublicAddress: string;
  delegationWithdrawalPublicAddress: string;
  vaultChecksumSha256: string;
}): Buffer {
  return Buffer.from(
    `ml-poolops.local-vault.v2|${meta.keyOrigin}|${meta.hotStakingPublicAddress}|${meta.delegationWithdrawalPublicAddress}|${meta.vaultChecksumSha256}`,
    'utf8'
  );
}

function buildBundleAad(
  meta: {
    keyOrigin: VaultKeyOrigin;
    hotStakingPublicAddress: string;
    delegationWithdrawalPublicAddress: string;
    coldDecommissionAddress: string;
    mainWalletDepositAddress: string;
    vaultChecksumSha256: string;
  },
  schema: 'ml-poolops.mlvault.v1' | typeof MAINNET_REGISTRY_BUNDLE_SCHEMA = 'ml-poolops.mlvault.v1'
): Buffer {
  return Buffer.from(
    `${schema}|${meta.keyOrigin}|${meta.hotStakingPublicAddress}|${meta.delegationWithdrawalPublicAddress}|${meta.coldDecommissionAddress}|${meta.mainWalletDepositAddress}|${meta.vaultChecksumSha256}`,
    'utf8'
  );
}

function computeMainnetRegistryChecksum(meta: {
  hotStakingPublicAddress: string;
  delegationWithdrawalPublicAddress: string;
  coldDecommissionAddress: string;
  mainWalletDepositAddress: string;
  vaultChecksumSha256: string;
  registeredPools: unknown[];
}): string {
  return sha256Hex(
    JSON.stringify({
      hotStakingPublicAddress: meta.hotStakingPublicAddress,
      delegationWithdrawalPublicAddress: meta.delegationWithdrawalPublicAddress,
      coldDecommissionAddress: meta.coldDecommissionAddress,
      mainWalletDepositAddress: meta.mainWalletDepositAddress,
      vaultChecksumSha256: meta.vaultChecksumSha256,
      registeredPools: meta.registeredPools,
    })
  );
}

/**
 * Derives a deterministic OS-profile-bound AES-256 wrapping key strictly for non-Windows
 * environments (such as Linux/macOS preview sandboxes). On Windows (`win32`), DPAPI is
 * mandatory and this fallback MUST NEVER be invoked (fail closed).
 */
function deriveOsProfileFallbackKey(saltHex: string, userDataDirHint: string): Buffer {
  if (process.platform === 'win32') {
    throw new Error(
      'Refused non-DPAPI fallback key derivation on Windows (win32 requires Windows DPAPI).'
    );
  }
  let username = 'local-user';
  try {
    username = os.userInfo().username || 'local-user';
  } catch {
    username = process.env.USER || process.env.USERNAME || 'local-user';
  }
  const machineSeed = `ml-poolops-v2:${os.hostname()}:${username}:${path.resolve(userDataDirHint)}`;
  return crypto.scryptSync(machineSeed, Buffer.from(saltHex, 'hex'), 32, {
    N: SCRYPT_LEGACY.N,
    r: SCRYPT_LEGACY.r,
    p: SCRYPT_LEGACY.p,
    maxmem: SCRYPT_LEGACY.maxmem,
  });
}

export class VaultCryptoManager {
  private readonly userDataDirHint: string;
  private activeDataKey: Buffer;
  private dpapiActive: boolean;
  private sealed: SealedVaultState;
  private spotCheckIndices: [number, number];
  private existingVaultUnreadable = false;
  private recoveryError: string | null = null;
  private liveMainnetContext: {
    active: boolean;
    hotStakingAddress: string | null;
    delegationOwnerAddress: string | null;
  } = {
    active: false,
    hotStakingAddress: null,
    delegationOwnerAddress: null,
  };

  constructor(userDataDirHint: string, existingVault?: PersistedEncryptedVaultFile | null) {
    this.userDataDirHint = userDataDirHint;
    this.dpapiActive = false;
    this.activeDataKey = crypto.randomBytes(32);
    this.spotCheckIndices = this.pickSpotCheckIndices();

    const hydrated = existingVault
      ? this.tryHydrateFromPersistedVault(existingVault)
      : null;
    if (existingVault && !hydrated) {
      // Fail closed: preserve unreadable/DPAPI-locked vault.mlvault on disk rather than silently overwriting it
      this.existingVaultUnreadable = true;
      this.recoveryError =
        'Existing vault.mlvault could not be unlocked via Windows DPAPI (CurrentUser) or failed AES-256-GCM integrity verification. Original file was preserved untouched — verify Windows user session or explicitly regenerate local practice keys.';
    }
    this.sealed = hydrated ?? this.generateNewSealedVault();
  }

  public shouldPersistToDisk(): boolean {
    return !this.existingVaultUnreadable;
  }

  public hasPersistedVaultRecoveryError(): boolean {
    return this.existingVaultUnreadable;
  }

  public getRecoveryError(): string | null {
    return this.recoveryError;
  }

  public markCorruptDiskVaultDetected(message: string): void {
    this.existingVaultUnreadable = true;
    this.recoveryError = message;
  }

  public setLiveMainnetContext(
    active: boolean,
    hotStakingAddress: string | null,
    delegationOwnerAddress: string | null
  ): void {
    this.liveMainnetContext = {
      active,
      hotStakingAddress: hotStakingAddress ? hotStakingAddress.trim() : null,
      delegationOwnerAddress: delegationOwnerAddress ? delegationOwnerAddress.trim() : null,
    };
  }

  private pickSpotCheckIndices(): [number, number] {
    const first = crypto.randomInt(1, 13); // 1..12
    const second = crypto.randomInt(13, 25); // 13..24
    return [first, second];
  }

  private tryHydrateFromPersistedVault(
    persisted: PersistedEncryptedVaultFile
  ): SealedVaultState | null {
    try {
      if (persisted.schema !== 'ml-poolops.local-vault.v2') return null;
      const env = persisted.encryptedAtRestEnvelope;
      if (
        !env ||
        env.algorithm !== 'AES-256-GCM' ||
        !isValidHexBytes(env.ivHex, 12) ||
        !isValidHexBytes(env.authTagHex, 16) ||
        !env.ciphertextHex ||
        !HEX_REGEX.test(env.ciphertextHex)
      ) {
        return null;
      }

      let recoveredKey: Buffer | null = null;
      let usedDpapi = false;
      let usedLegacyNullEntropy = false;

      // Fail closed on win32: ALWAYS require Windows DPAPI (never silently accept non-DPAPI fallback envelopes on Windows)
      const requiresDpapi =
        process.platform === 'win32' ||
        Boolean(env.dpapiProtectedKeyBase64) ||
        env.keyProtection === 'Windows DPAPI (CurrentUser) + AES-256-GCM';

      if (requiresDpapi) {
        if (!env.dpapiProtectedKeyBase64) {
          return null;
        }
        // Fail closed on DPAPI-sealed vaults — NEVER downgrade to predictable hostname/username fallback
        const unprotectRes = tryWindowsDpapiUnprotectWithMeta(env.dpapiProtectedKeyBase64, 32);
        if (!unprotectRes) {
          return null;
        }
        recoveredKey = unprotectRes.buffer;
        usedLegacyNullEntropy = unprotectRes.usedLegacyNullEntropy;
        usedDpapi = true;
      } else if (isValidHexBytes(env.keySaltHex, 16)) {
        recoveredKey = deriveOsProfileFallbackKey(env.keySaltHex, this.userDataDirHint);
      }

      if (!recoveredKey) return null;

      const parsedOrigin = parseVaultKeyOrigin(persisted.keyOrigin);
      const aadMeta = {
        keyOrigin: parsedOrigin,
        hotStakingPublicAddress: persisted.hotStakingPublicAddress,
        delegationWithdrawalPublicAddress: persisted.delegationWithdrawalPublicAddress,
        vaultChecksumSha256: persisted.vaultChecksumSha256,
      };

      // Verify decryption + AAD + checksum integrity before accepting persisted vault
      let phrase: string;
      try {
        phrase = this.decryptEnvelopeWithKey(env, recoveredKey, aadMeta);
      } catch (err) {
        recoveredKey.fill(0);
        throw err;
      }
      if (!timingSafeStringEqual(sha256Hex(phrase), persisted.vaultChecksumSha256)) {
        recoveredKey.fill(0);
        return null;
      }

      this.activeDataKey.fill(0);
      this.activeDataKey = recoveredKey;
      this.dpapiActive = usedDpapi;

      // Transparently upgrade legacy v1 envelopes (no aadVersion) to v2 AAD-bound ciphertext
      // and re-seal legacy $null-entropy DPAPI blobs with v2 application entropy on next write.
      let finalEnvelope = env;
      if (usedDpapi && (usedLegacyNullEntropy || env.dpapiEntropyVersion !== 2)) {
        const resealedBlob = tryWindowsDpapiProtect(this.activeDataKey);
        if (resealedBlob) {
          finalEnvelope = {
            ...finalEnvelope,
            dpapiEntropyVersion: 2,
            dpapiProtectedKeyBase64: resealedBlob,
          };
        }
      }
      if (finalEnvelope.aadVersion !== 2) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this.activeDataKey, iv);
        cipher.setAAD(buildLocalVaultAad(aadMeta));
        const phraseBuf = Buffer.from(phrase, 'utf8');
        let upgradedCiphertext: Buffer;
        try {
          upgradedCiphertext = Buffer.concat([cipher.update(phraseBuf), cipher.final()]);
        } finally {
          phraseBuf.fill(0);
        }
        const upgradedTag = cipher.getAuthTag();
        finalEnvelope = {
          ...finalEnvelope,
          aadVersion: 2,
          ivHex: iv.toString('hex'),
          authTagHex: upgradedTag.toString('hex'),
          ciphertextHex: upgradedCiphertext.toString('hex'),
        };
      }

      if (
        Array.isArray(persisted.spotCheckIndices) &&
        persisted.spotCheckIndices.length === 2 &&
        persisted.spotCheckIndices[0] >= 1 &&
        persisted.spotCheckIndices[0] <= 12 &&
        persisted.spotCheckIndices[1] >= 13 &&
        persisted.spotCheckIndices[1] <= 24
      ) {
        this.spotCheckIndices = [persisted.spotCheckIndices[0], persisted.spotCheckIndices[1]];
      }
      return {
        keyOrigin: parsedOrigin,
        hotStakingPublicAddress: persisted.hotStakingPublicAddress,
        delegationWithdrawalPublicAddress: persisted.delegationWithdrawalPublicAddress,
        vaultChecksumSha256: persisted.vaultChecksumSha256,
        encryptedAtRestEnvelope: finalEnvelope,
      };
    } catch {
      return null;
    }
  }

  private decryptEnvelopeWithKey(
    env: EncryptedAtRestEnvelope,
    key: Buffer,
    aadMeta?: {
      keyOrigin: VaultKeyOrigin;
      hotStakingPublicAddress: string;
      delegationWithdrawalPublicAddress: string;
      vaultChecksumSha256: string;
    }
  ): string {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(env.ivHex, 'hex')
    );
    if (env.aadVersion === 2) {
      const meta = aadMeta ?? {
        keyOrigin: this.sealed.keyOrigin,
        hotStakingPublicAddress: this.sealed.hotStakingPublicAddress,
        delegationWithdrawalPublicAddress: this.sealed.delegationWithdrawalPublicAddress,
        vaultChecksumSha256: this.sealed.vaultChecksumSha256,
      };
      decipher.setAAD(buildLocalVaultAad(meta));
    }
    decipher.setAuthTag(Buffer.from(env.authTagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(env.ciphertextHex, 'hex')),
      decipher.final(),
    ]);
    try {
      return decrypted.toString('utf8');
    } finally {
      decrypted.fill(0);
    }
  }

  private unsealMnemonicTemporarily(): string[] {
    const phrase = this.decryptEnvelopeWithKey(
      this.sealed.encryptedAtRestEnvelope,
      this.activeDataKey
    );
    return phrase.split(' ');
  }

  private generateNewSealedVault(): SealedVaultState {
    const words: string[] = [];
    for (let i = 0; i < 24; i++) {
      const idx = crypto.randomInt(0, SIMULATION_WORDLIST.length);
      words.push(SIMULATION_WORDLIST[idx]);
    }
    const phrase = words.join(' ');
    const vaultChecksumSha256 = sha256Hex(phrase);
    const hotStakingPublicAddress = formatPracticeVaultPlaceholderAddress(
      'hot_staking',
      vaultChecksumSha256
    );
    const delegationWithdrawalPublicAddress = formatPracticeVaultPlaceholderAddress(
      'delegation_withdrawal',
      vaultChecksumSha256
    );

    // Prepare Windows DPAPI (CurrentUser) wrapped AES-256-GCM key on Win11,
    // or OS-user-profile isolated AES-256-GCM key on non-Windows hosts.
    // On Windows 11, NEVER silently downgrade DPAPI to predictable hostname/username scrypt on disk.
    const keySaltHex = crypto.randomBytes(16).toString('hex');
    const candidateKey = crypto.randomBytes(32);
    let dpapiBlob = tryWindowsDpapiProtect(candidateKey);
    if (!dpapiBlob && process.platform === 'win32') {
      dpapiBlob = tryWindowsDpapiProtect(candidateKey);
    }

    let keyToUse: Buffer;
    let keyProtection: EncryptedAtRestEnvelope['keyProtection'];
    if (dpapiBlob) {
      keyToUse = candidateKey;
      this.dpapiActive = true;
      keyProtection = 'Windows DPAPI (CurrentUser) + AES-256-GCM';
    } else if (process.platform === 'win32') {
      // Fail closed on Windows: keep random key ephemeral in memory only and refuse persisting downgraded ciphertext
      keyToUse = candidateKey;
      this.dpapiActive = false;
      this.existingVaultUnreadable = true;
      if (!this.recoveryError) {
        this.recoveryError =
          'Windows DPAPI (CurrentUser) protection was unavailable during vault sealing. Vault is kept ephemeral in memory only (not downgraded to predictable fallback encryption on disk).';
      }
      keyProtection = 'Windows DPAPI (CurrentUser) + AES-256-GCM';
    } else {
      candidateKey.fill(0);
      keyToUse = deriveOsProfileFallbackKey(keySaltHex, this.userDataDirHint);
      this.dpapiActive = false;
      keyProtection = 'OS-User-Isolated AES-256-GCM (Windows DPAPI on Win11)';
    }
    this.activeDataKey.fill(0);
    this.activeDataKey = keyToUse;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.activeDataKey, iv);
    cipher.setAAD(
      buildLocalVaultAad({
        keyOrigin: 'local_simulation_vault',
        hotStakingPublicAddress,
        delegationWithdrawalPublicAddress,
        vaultChecksumSha256,
      })
    );
    const phraseBuf = Buffer.from(phrase, 'utf8');
    let encrypted: Buffer;
    try {
      encrypted = Buffer.concat([cipher.update(phraseBuf), cipher.final()]);
    } finally {
      phraseBuf.fill(0);
    }
    const authTag = cipher.getAuthTag();

    // Plaintext words array is NEVER stored on `this.sealed` — only encrypted ciphertext!
    return {
      keyOrigin: 'local_simulation_vault',
      hotStakingPublicAddress,
      delegationWithdrawalPublicAddress,
      vaultChecksumSha256,
      encryptedAtRestEnvelope: {
        algorithm: 'AES-256-GCM',
        aadVersion: 2,
        ...(dpapiBlob ? { dpapiEntropyVersion: 2 as const } : {}),
        keyProtection,
        ...(dpapiBlob ? { dpapiProtectedKeyBase64: dpapiBlob } : {}),
        keySaltHex,
        ivHex: iv.toString('hex'),
        authTagHex: authTag.toString('hex'),
        ciphertextHex: encrypted.toString('hex'),
      },
    };
  }

  public dispose(): void {
    this.activeDataKey.fill(0);
  }

  public exportPersistedVaultFile(
    backupExported: boolean,
    spotCheckVerified: boolean
  ): PersistedEncryptedVaultFile {
    return {
      schema: 'ml-poolops.local-vault.v2',
      keyOrigin: this.sealed.keyOrigin,
      updatedAt: new Date().toISOString(),
      vaultChecksumSha256: this.sealed.vaultChecksumSha256,
      hotStakingPublicAddress: this.sealed.hotStakingPublicAddress,
      delegationWithdrawalPublicAddress: this.sealed.delegationWithdrawalPublicAddress,
      spotCheckIndices: [...this.spotCheckIndices] as [number, number],
      backupExported,
      spotCheckVerified,
      encryptedAtRestEnvelope: this.sealed.encryptedAtRestEnvelope,
      note: 'AES-256-GCM encrypted local vault (Windows DPAPI CurrentUser key-wrap on Windows 11). Zero plaintext seeds stored.',
    };
  }

  public regenerateFreshLocalKeys(): void {
    this.existingVaultUnreadable = false;
    this.recoveryError = null;
    this.spotCheckIndices = this.pickSpotCheckIndices();
    this.sealed = this.generateNewSealedVault();
  }

  public getKeyOrigin(): VaultKeyOrigin {
    return this.sealed.keyOrigin;
  }

  public getKeyOriginLabel(): string {
    return this.sealed.keyOrigin === 'wallet_rpc_daemon_mainnet'
      ? 'Mainnet wallet-rpc-daemon Wallet (Official Mintlayer Core)'
      : 'Local Simulation Vault (128-Word Practice Vault — Not Core BIP-39)';
  }

  public getSpotCheckIndices(): [number, number] {
    return this.spotCheckIndices;
  }

  public getVaultChecksum(): string {
    return this.sealed.vaultChecksumSha256;
  }

  public isDpapiActive(): boolean {
    return this.dpapiActive;
  }

  public getEncryptionBackendLabel(): string {
    return this.sealed.encryptedAtRestEnvelope.keyProtection;
  }

  public getMaskedKeyFingerprint(
    role: 'hot_staking' | 'delegation_withdrawal' | 'cold_decommission'
  ): string {
    if (role === 'cold_decommission') {
      return 'EXTERNAL HARDWARE / COLD (NO LOCAL KEY)';
    }
    const prefix = this.dpapiActive ? 'DPAPI+AES256' : 'AES256-GCM';
    const digest = sha256Hex(`${role}:${this.sealed.vaultChecksumSha256}`);
    return `${prefix}:••••••••••••${digest.slice(-6).toUpperCase()}`;
  }

  public getPublicAddresses(): {
    hotStaking: string;
    delegationWithdrawal: string;
  } {
    return {
      hotStaking: this.sealed.hotStakingPublicAddress,
      delegationWithdrawal: this.sealed.delegationWithdrawalPublicAddress,
    };
  }

  public getKeyRoleRecords(
    coldDecommissionAddress: string,
    exportedAt: string | null,
    verifiedAt: string | null,
    overrideKeyOrigin?: VaultKeyOrigin,
    overrideAddresses?: {
      hotStaking?: string | null;
      delegationWithdrawal?: string | null;
    }
  ): KeyRoleRecord[] {
    const scheme = this.getEncryptionBackendLabel();
    const origin =
      overrideKeyOrigin ??
      (this.liveMainnetContext.active ? 'wallet_rpc_daemon_mainnet' : this.sealed.keyOrigin);
    const isLiveMainnet = origin === 'wallet_rpc_daemon_mainnet';
    const hotPub = isLiveMainnet
      ? overrideAddresses?.hotStaking ||
        this.liveMainnetContext.hotStakingAddress ||
        'Not loaded yet (open or create hot wallet in local wallet-rpc-daemon)'
      : this.sealed.hotStakingPublicAddress;
    const delgPub = isLiveMainnet
      ? overrideAddresses?.delegationWithdrawal ||
        this.liveMainnetContext.delegationOwnerAddress ||
        overrideAddresses?.hotStaking ||
        this.liveMainnetContext.hotStakingAddress ||
        'Not loaded yet (open or create hot wallet in local wallet-rpc-daemon)'
      : this.sealed.delegationWithdrawalPublicAddress;
    return [
      {
        id: 'key-hot-staking',
        role: 'hot_staking',
        keyOrigin: origin,
        label: 'Hot Staking Key (Block Signing)',
        plainEnglishRole:
          origin === 'wallet_rpc_daemon_mainnet'
            ? 'Managed inside your local Mintlayer Core wallet-rpc-daemon to sign Mainnet blocks automatically. Cannot redirect decommissioned pledges away from your Cold Decommission Address.'
            : 'Local simulation/practice vault key sealed at rest for testing and backup drills. On Live Mainnet, official keys are generated and managed by Mintlayer Core wallet-rpc-daemon.',
        publicAddress: hotPub,
        encryptionScheme: isLiveMainnet ? 'Mintlayer Core wallet-rpc-daemon (Local SQLite Wallet)' : scheme,
        checksumSha256: sha256Hex(hotPub).slice(0, 16),
        storedLocally: true,
        exportedAt,
        verifiedAt,
      },
      {
        id: 'key-delegation-withdrawal',
        role: 'delegation_withdrawal',
        keyOrigin: origin,
        label: 'Delegation Withdrawal Key (Reward Harvester)',
        plainEnglishRole:
          origin === 'wallet_rpc_daemon_mainnet'
            ? 'Authorizes periodic self-delegation withdrawals (delegation_withdraw) through local wallet-rpc-daemon without decommissioning the pool.'
            : 'Local simulation/practice harvester key sealed at rest. On Live Mainnet, delegation withdrawals are authorized directly by your local wallet-rpc-daemon wallet.',
        publicAddress: delgPub,
        encryptionScheme: isLiveMainnet ? 'Mintlayer Core wallet-rpc-daemon (Account 0)' : scheme,
        checksumSha256: sha256Hex(delgPub).slice(0, 16),
        storedLocally: true,
        exportedAt,
        verifiedAt,
      },
      {
        id: 'key-cold-decommission',
        role: 'cold_decommission',
        keyOrigin: origin,
        label: 'Cold Decommission Address (Hardware / External)',
        plainEnglishRole:
          'External cold wallet destination registered at pool creation. Private key is NEVER stored on this PC. When a pool is decommissioned, its 40,000+ ML pledge routes here.',
        publicAddress:
          coldDecommissionAddress || 'Not configured yet (enter your own mtc1... cold address)',
        encryptionScheme: 'External Cold Storage (Zero Local Private Key)',
        checksumSha256: sha256Hex(coldDecommissionAddress || 'unset').slice(0, 16),
        storedLocally: false,
        exportedAt: null,
        verifiedAt: null,
      },
    ];
  }

  /**
   * Returns phrase + SHA-256 strictly for explicit user-initiated backup view / copy-with-integrity-check.
   */
  public revealBackupPayloadForUser(): {
    mnemonic: string;
    words: string[];
    checksumSha256: string;
    shortChecksum: string;
    keyOrigin: VaultKeyOrigin;
  } {
    const words = this.unsealMnemonicTemporarily();
    const mnemonic = words.join(' ');
    return {
      mnemonic,
      words,
      checksumSha256: this.sealed.vaultChecksumSha256,
      shortChecksum: this.sealed.vaultChecksumSha256.slice(0, 12).toUpperCase(),
      keyOrigin: this.sealed.keyOrigin,
    };
  }

  /**
   * Verifies the 2-word + checksum spot-check gate using timing-safe hash comparisons.
   * Gracefully handles whitespace, casing, accidental numbering/prefixes, and never throws.
   */
  public verifySpotCheck(
    wordA: unknown,
    wordB: unknown,
    checksumPrefix: unknown
  ): {
    verified: boolean;
    message: string;
  } {
    try {
      const words = this.unsealMnemonicTemporarily();
      const [idxA, idxB] = this.spotCheckIndices;
      const expectedA = (words[idxA - 1] || '').toLowerCase();
      const expectedB = (words[idxB - 1] || '').toLowerCase();
      const expectedFull = this.sealed.vaultChecksumSha256.toLowerCase();

      const cleanA = normalizeSpotCheckWord(wordA);
      const cleanB = normalizeSpotCheckWord(wordB);
      const cleanCheck = normalizeChecksumPrefix(checksumPrefix);

      if (!cleanA) {
        return {
          verified: false,
          message: `Please enter Recovery Word #${idxA} from your backup phrase (click "Inspect 24-Word Phrase" if you need to check it).`,
        };
      }
      if (!cleanB) {
        return {
          verified: false,
          message: `Please enter Recovery Word #${idxB} from your backup phrase before verifying.`,
        };
      }
      if (!timingSafeStringEqual(cleanA, expectedA)) {
        return {
          verified: false,
          message: `Word #${idxA} does not match your encrypted vault backup. Check spelling and confirm you are reading word #${idxA} (not #${idxB}).`,
        };
      }
      if (!timingSafeStringEqual(cleanB, expectedB)) {
        return {
          verified: false,
          message: `Word #${idxB} does not match your encrypted vault backup. Double-check spelling on your backup sheet and try again.`,
        };
      }
      if (cleanCheck.length < 6) {
        return {
          verified: false,
          message:
            'Please enter at least the first 6 hex characters of the Vault SHA-256 Checksum badge shown in Step 1.',
        };
      }
      if (cleanCheck.length > expectedFull.length || !HEX_REGEX.test(cleanCheck)) {
        return {
          verified: false,
          message:
            'The checksum should contain only letters A–F and numbers 0–9 (copy the first 6–12 characters from the Vault SHA-256 badge).',
        };
      }
      if (!timingSafeStringEqual(cleanCheck, expectedFull.slice(0, cleanCheck.length))) {
        return {
          verified: false,
          message:
            'Checksum prefix does not match the active vault. Copy the first 6–12 characters directly from the Vault SHA-256 badge in Step 1.',
        };
      }

      return {
        verified: true,
        message:
          '2-Word & SHA-256 backup spot-check verified. Live Mainnet pool funding gate unlocked.',
      };
    } catch {
      return {
        verified: false,
        message:
          'Could not read the sealed local vault for verification. Click "Run Quick Check" under Local Vault Integrity Check or generate fresh local keys.',
      };
    }
  }

  /**
   * Runs a quick live cryptographic self-test of the sealed local vault without exposing raw private keys.
   */
  public verifyLocalVaultIntegrity(
    vaultFilePath: string,
    isOutsideAppDir: boolean,
    storageDisplayPath: string
  ): VaultIntegrityReport {
    const checks: VaultIntegrityCheckItem[] = [];
    let decryptedPhrase: string | null = null;

    // 1. Live AES-256-GCM AuthTag & Decryption Verification
    try {
      decryptedPhrase = this.decryptEnvelopeWithKey(
        this.sealed.encryptedAtRestEnvelope,
        this.activeDataKey
      );
      const computedChecksum = sha256Hex(decryptedPhrase);
      const matches = timingSafeStringEqual(computedChecksum, this.sealed.vaultChecksumSha256);
      checks.push({
        id: 'aes-gcm-auth',
        label: 'AES-256-GCM Authenticated Decryption & SHA-256 Checksum',
        passed: matches,
        detail: matches
          ? `Ciphertext authTag verified and SHA-256 matches ${this.sealed.vaultChecksumSha256.slice(0, 12).toUpperCase()}.`
          : 'Vault ciphertext decrypted, but SHA-256 checksum did not match.',
      });
    } catch {
      checks.push({
        id: 'aes-gcm-auth',
        label: 'AES-256-GCM Authenticated Decryption & SHA-256 Checksum',
        passed: false,
        detail: 'AES-256-GCM authentication tag verification failed.',
      });
    }

    // 2. Key Protection Layer (Windows DPAPI required on Win11; fail-closed if unreadable/downgraded)
    const dpapiLayerPassed =
      !this.existingVaultUnreadable &&
      (process.platform !== 'win32' || this.dpapiActive);
    checks.push({
      id: 'dpapi-layer',
      label: 'At-Rest Key Protection Layer',
      passed: dpapiLayerPassed,
      detail: this.existingVaultUnreadable
        ? this.recoveryError ||
          'Existing vault.mlvault could not be decrypted with Windows DPAPI — original file preserved untouched.'
        : this.dpapiActive
          ? 'Windows DPAPI (CurrentUser) active — wrapping key is bound to your Windows 11 account.'
          : process.platform === 'win32'
            ? 'Windows DPAPI (CurrentUser) is inactive — local vault is kept ephemeral in memory (not downgraded on disk).'
            : 'AES-256-GCM OS-profile encryption active (Windows DPAPI CurrentUser activates automatically on Windows 11).',
    });

    // 3. Isolated Storage Strictly Outside App Directory
    checks.push({
      id: 'isolated-location',
      label: 'Stored Strictly in %LOCALAPPDATA%\\ML-PoolOps\\user-data\\',
      passed: isOutsideAppDir,
      detail: isOutsideAppDir
        ? `Confirmed isolated outside the shareable app directory (${storageDisplayPath}).`
        : 'Warning: User-data path overlaps the application directory.',
    });

    // 4. On-Disk Zero-Plaintext Leak Check
    let onDiskSafe = false;
    let onDiskDetail = 'Vault file not yet flushed to disk.';
    try {
      if (fs.existsSync(vaultFilePath)) {
        const rawDisk = fs.readFileSync(vaultFilePath, 'utf8');
        const hasCiphertext =
          rawDisk.includes('"ciphertextHex"') && rawDisk.includes('"authTagHex"');
        const leakedPhrase =
          decryptedPhrase !== null && rawDisk.includes(decryptedPhrase);
        const leakedFirstThreeWords =
          decryptedPhrase !== null &&
          rawDisk.includes(decryptedPhrase.split(' ').slice(0, 3).join(' '));
        onDiskSafe = hasCiphertext && !leakedPhrase && !leakedFirstThreeWords;
        onDiskDetail = onDiskSafe
          ? 'Verified vault.mlvault on disk contains only AES-256-GCM ciphertext + public metadata (0 plaintext words).'
          : 'Plaintext key material or missing ciphertext detected in local vault file.';
      } else {
        onDiskSafe = !this.existingVaultUnreadable;
        onDiskDetail =
          'In-memory sealed vault active (ephemeral container); zero plaintext files written.';
      }
    } catch {
      onDiskSafe = false;
      onDiskDetail =
        'Unable to read vault.mlvault on disk to confirm zero-plaintext sealing — check file permissions or antivirus lock.';
    }
    checks.push({
      id: 'zero-plaintext-disk',
      label: 'Zero Plaintext Keys or Seeds on Disk',
      passed: onDiskSafe,
      detail: onDiskDetail,
    });

    // 5. Public Address Derivation & Key Origin Clarity (accepts v1.4.4 practice labels, v1.4.2-1.4.3 avalanche, and legacy <=v1.4.1 vaults)
    const hotSeed = `hot-staking:${this.sealed.vaultChecksumSha256.slice(0, 16)}`;
    const delgSeed = `delegation-withdraw:${this.sealed.vaultChecksumSha256.slice(16, 32)}`;
    const practiceHot = formatPracticeVaultPlaceholderAddress(
      'hot_staking',
      this.sealed.vaultChecksumSha256
    );
    const practiceDelg = formatPracticeVaultPlaceholderAddress(
      'delegation_withdrawal',
      this.sealed.vaultChecksumSha256
    );
    const expectedHot = generateDeterministicMintlayerAddress('mtc', hotSeed);
    const expectedDelg = generateDeterministicMintlayerAddress('mtc', delgSeed);
    const legacyHot = generateLegacyDeterministicMintlayerAddress('mtc', hotSeed);
    const legacyDelg = generateLegacyDeterministicMintlayerAddress('mtc', delgSeed);
    const derivationOk =
      (practiceHot === this.sealed.hotStakingPublicAddress &&
        practiceDelg === this.sealed.delegationWithdrawalPublicAddress) ||
      (expectedHot === this.sealed.hotStakingPublicAddress &&
        expectedDelg === this.sealed.delegationWithdrawalPublicAddress) ||
      (legacyHot === this.sealed.hotStakingPublicAddress &&
        legacyDelg === this.sealed.delegationWithdrawalPublicAddress);
    checks.push({
      id: 'key-role-derivation',
      label: 'Role-Separated Public Address & Key Origin Consistency',
      passed: derivationOk,
      detail: derivationOk
        ? `Key origin tagged as "${this.sealed.keyOrigin}"; Hot Staking and Delegation Withdrawal public addresses match the sealed vault checksum.`
        : 'Public address derivation mismatch detected.',
    });

    const verified = checks.every((c) => c.passed);
    return {
      verified,
      checkedAt: new Date().toISOString(),
      keyOrigin: this.sealed.keyOrigin,
      vaultChecksumShort: this.sealed.vaultChecksumSha256.slice(0, 12).toUpperCase(),
      encryptionScheme: this.getEncryptionBackendLabel(),
      dpapiActive: this.dpapiActive,
      storagePathDisplay: storageDisplayPath,
      rawKeysMasked: true,
      summary: verified
        ? 'All 5 cryptographic & isolation checks passed — raw private keys remain sealed and masked.'
        : 'One or more vault integrity checks need attention before funding Live Mainnet.',
      checks,
    };
  }

  private prepareBundleVerification(
    rawBundleJson: unknown,
    rawPassphrase: unknown
  ):
    | { ok: false; result: VaultBundleVerificationResult }
    | {
        ok: true;
        passphrase: string;
        schemaStr: 'ml-poolops.mlvault.v1' | typeof MAINNET_REGISTRY_BUNDLE_SCHEMA;
        cipherStr: string;
        exportedAtStr: string | null;
        declaredOrigin: VaultKeyOrigin;
        salt: Buffer;
        iv: Buffer;
        authTag: Buffer;
        ciphertext: Buffer;
        candidateProfiles: Array<typeof SCRYPT_CURRENT | typeof SCRYPT_LEGACY>;
        bundleAad: Buffer | null;
        publicMetadata?: {
          keyOrigin?: unknown;
          hotStakingPublicAddress?: unknown;
          delegationWithdrawalPublicAddress?: unknown;
          coldDecommissionAddress?: unknown;
          mainWalletDepositAddress?: unknown;
          vaultChecksumSha256?: unknown;
          registryChecksumSha256?: unknown;
        };
      } {
    const fail = (
      message: string,
      overrides?: Partial<VaultBundleVerificationResult>
    ): { ok: false; result: VaultBundleVerificationResult } => ({
      ok: false,
      result: {
        verified: false,
        matchesActiveVault: false,
        keyOrigin: null,
        bundleSchema: 'unknown',
        cipher: 'unknown',
        kdfUsed: null,
        vaultChecksumShort: null,
        exportedAt: null,
        hotStakingPublicAddress: null,
        coldDecommissionAddress: null,
        message,
        ...overrides,
      },
    });

    if (typeof rawBundleJson !== 'string') {
      return fail(
        'No .mlvault backup content received. Select an exported .mlvault file and try again.'
      );
    }

    const bundleJson = rawBundleJson.replace(/^\uFEFF/, '').trim();
    if (!bundleJson) {
      return fail(
        'The selected .mlvault file is empty. Please choose a valid .mlvault backup file exported from ML-PoolOps.'
      );
    }
    if (bundleJson.length > 200_000) {
      return fail(
        'This file is larger than 200 KB and does not look like a standard .mlvault backup bundle. Make sure you selected the .mlvault file (not a blockchain database).'
      );
    }

    if (typeof rawPassphrase !== 'string' || rawPassphrase.length < 10) {
      return fail(
        'Enter the exact backup passphrase (at least 10 characters) that you used when exporting this .mlvault file.'
      );
    }

    let parsed: {
      schema?: unknown;
      aadVersion?: unknown;
      keyOrigin?: unknown;
      kdf?: unknown;
      kdfParams?: { N?: unknown; r?: unknown; p?: unknown };
      cipher?: unknown;
      exportedAt?: unknown;
      saltHex?: unknown;
      ivHex?: unknown;
      authTagHex?: unknown;
      ciphertextBase64?: unknown;
      publicMetadata?: {
        keyOrigin?: unknown;
        hotStakingPublicAddress?: unknown;
        delegationWithdrawalPublicAddress?: unknown;
        coldDecommissionAddress?: unknown;
        mainWalletDepositAddress?: unknown;
        vaultChecksumSha256?: unknown;
        registryChecksumSha256?: unknown;
      };
    };

    try {
      const decoded = JSON.parse(bundleJson);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        return fail(
          'This file is not a valid .mlvault backup object. Select an unmodified .mlvault file exported by ML-PoolOps.'
        );
      }
      parsed = decoded as typeof parsed;
    } catch {
      return fail(
        'This file is not valid JSON (it may be truncated, edited, or the wrong file type). Select an unmodified .mlvault backup file exported by ML-PoolOps.'
      );
    }

    const schemaStr = typeof parsed.schema === 'string' ? parsed.schema : 'invalid';
    const cipherStr = typeof parsed.cipher === 'string' ? parsed.cipher : 'unknown';
    const exportedAtStr = typeof parsed.exportedAt === 'string' ? parsed.exportedAt : null;
    const declaredOrigin = parseVaultKeyOrigin(
      parsed.keyOrigin ?? parsed.publicMetadata?.keyOrigin
    );

    const isSupportedSchema =
      schemaStr === 'ml-poolops.mlvault.v1' || schemaStr === MAINNET_REGISTRY_BUNDLE_SCHEMA;
    if (!isSupportedSchema || cipherStr !== 'AES-256-GCM') {
      return fail(
        'Unrecognized backup format. Expected an ML-PoolOps .mlvault (v1 or v2-mainnet-registry, AES-256-GCM) file.',
        {
          keyOrigin: declaredOrigin,
          bundleSchema: schemaStr,
          cipher: cipherStr,
          exportedAt: exportedAtStr,
        }
      );
    }

    if (
      !isValidHexBytes(parsed.saltHex, 16) ||
      !isValidHexBytes(parsed.ivHex, 12) ||
      !isValidHexBytes(parsed.authTagHex, 16) ||
      typeof parsed.ciphertextBase64 !== 'string' ||
      parsed.ciphertextBase64.trim().length < 16
    ) {
      return fail(
        'The .mlvault encryption envelope (salt, IV, authTag, or ciphertext) is missing or corrupted. Re-export a fresh backup.',
        {
          keyOrigin: declaredOrigin,
          bundleSchema: schemaStr,
          cipher: cipherStr,
          exportedAt: exportedAtStr,
        }
      );
    }

    const salt = Buffer.from(parsed.saltHex, 'hex');
    const iv = Buffer.from(parsed.ivHex, 'hex');
    const authTag = Buffer.from(parsed.authTagHex, 'hex');
    const ciphertext = Buffer.from(parsed.ciphertextBase64.trim(), 'base64');
    if (ciphertext.length === 0) {
      return fail('The encrypted ciphertext inside this .mlvault file is empty or unreadable.', {
        keyOrigin: declaredOrigin,
        bundleSchema: schemaStr,
        cipher: cipherStr,
        exportedAt: exportedAtStr,
      });
    }

    // Strictly whitelist safe scrypt profiles (strengthened N=32768 + legacy N=16384 backwards compatibility).
    // When kdfParams.N explicitly specifies a single allowlisted profile, avoid running a redundant second scrypt!
    const kdfStr = typeof parsed.kdf === 'string' ? parsed.kdf : '';
    const requestedN = parsed.kdfParams?.N;
    let candidateProfiles: Array<typeof SCRYPT_CURRENT | typeof SCRYPT_LEGACY>;
    if (requestedN === SCRYPT_CURRENT.N) {
      candidateProfiles = [SCRYPT_CURRENT];
    } else if (requestedN === SCRYPT_LEGACY.N) {
      candidateProfiles = [SCRYPT_LEGACY];
    } else if (requestedN === undefined && kdfStr.includes('N=16384')) {
      candidateProfiles = [SCRYPT_LEGACY, SCRYPT_CURRENT];
    } else {
      candidateProfiles = [SCRYPT_CURRENT, SCRYPT_LEGACY];
    }

    const bundleAad =
      parsed.aadVersion === 2
        ? buildBundleAad(
            {
              keyOrigin: declaredOrigin,
              hotStakingPublicAddress: String(parsed.publicMetadata?.hotStakingPublicAddress ?? ''),
              delegationWithdrawalPublicAddress: String(
                parsed.publicMetadata?.delegationWithdrawalPublicAddress ?? ''
              ),
              coldDecommissionAddress: String(parsed.publicMetadata?.coldDecommissionAddress ?? ''),
              mainWalletDepositAddress: String(
                parsed.publicMetadata?.mainWalletDepositAddress ?? ''
              ),
              vaultChecksumSha256: String(parsed.publicMetadata?.vaultChecksumSha256 ?? ''),
            },
            schemaStr
          )
        : null;

    return {
      ok: true,
      passphrase: rawPassphrase,
      schemaStr,
      cipherStr,
      exportedAtStr,
      declaredOrigin,
      salt,
      iv,
      authTag,
      ciphertext,
      candidateProfiles,
      bundleAad,
      publicMetadata: parsed.publicMetadata,
    };
  }

  private finalizeBundleVerification(
    prep: {
      schemaStr: 'ml-poolops.mlvault.v1' | typeof MAINNET_REGISTRY_BUNDLE_SCHEMA;
      cipherStr: string;
      exportedAtStr: string | null;
      declaredOrigin: VaultKeyOrigin;
      publicMetadata?: {
        keyOrigin?: unknown;
        hotStakingPublicAddress?: unknown;
        delegationWithdrawalPublicAddress?: unknown;
        coldDecommissionAddress?: unknown;
        mainWalletDepositAddress?: unknown;
        vaultChecksumSha256?: unknown;
        registryChecksumSha256?: unknown;
      };
    },
    plaintext: string | null,
    matchedKdfLabel: string | null
  ): VaultBundleVerificationResult {
    const fail = (
      message: string,
      overrides?: Partial<VaultBundleVerificationResult>
    ): VaultBundleVerificationResult => ({
      verified: false,
      matchesActiveVault: false,
      keyOrigin: prep.declaredOrigin,
      bundleSchema: prep.schemaStr,
      cipher: prep.cipherStr,
      kdfUsed: matchedKdfLabel,
      vaultChecksumShort: null,
      exportedAt: prep.exportedAtStr,
      hotStakingPublicAddress: null,
      coldDecommissionAddress: null,
      message,
      ...overrides,
    });

    if (plaintext === null) {
      return fail(
        'Could not unlock this .mlvault file — double-check your passphrase (capitalization and spaces matter) and make sure the file has not been modified.'
      );
    }

    let payload: {
      format?: unknown;
      keyOrigin?: unknown;
      containsMnemonic?: unknown;
      mnemonic?: unknown;
      mnemonicSha256?: unknown;
      vaultChecksumSha256?: unknown;
      registryChecksumSha256?: unknown;
      hotStakingPublicAddress?: unknown;
      delegationWithdrawalPublicAddress?: unknown;
      coldDecommissionAddress?: unknown;
      mainWalletDepositAddress?: unknown;
      registeredPools?: unknown;
    };

    try {
      payload = JSON.parse(plaintext) as typeof payload;
    } catch {
      return fail('Decrypted vault payload is malformed JSON. Export a fresh .mlvault backup.');
    }

    const payloadOrigin = parseVaultKeyOrigin(payload.keyOrigin ?? prep.declaredOrigin);
    const hotAddr =
      typeof payload.hotStakingPublicAddress === 'string'
        ? payload.hotStakingPublicAddress
        : null;
    const delgAddr =
      typeof payload.delegationWithdrawalPublicAddress === 'string'
        ? payload.delegationWithdrawalPublicAddress
        : null;
    const coldAddr =
      typeof payload.coldDecommissionAddress === 'string'
        ? payload.coldDecommissionAddress
        : null;
    const mainAddr =
      typeof payload.mainWalletDepositAddress === 'string'
        ? payload.mainWalletDepositAddress
        : null;

    // Path A: Clean Mainnet registry-only schema (v2-mainnet-registry) — zero simulation mnemonic embedded
    const isRegistryOnlySchema =
      prep.schemaStr === MAINNET_REGISTRY_BUNDLE_SCHEMA ||
      payload.format === 'ml-poolops-mainnet-registry-v2';

    if (isRegistryOnlySchema) {
      if (payload.mnemonic !== undefined) {
        return fail(
          'Mainnet registry-only .mlvault unexpectedly contained a mnemonic field. Rejecting malformed backup.',
          {
            keyOrigin: payloadOrigin,
            hotStakingPublicAddress: hotAddr,
            coldDecommissionAddress: coldAddr,
          }
        );
      }
      if (
        typeof payload.vaultChecksumSha256 !== 'string' ||
        typeof payload.registryChecksumSha256 !== 'string' ||
        !HEX_REGEX.test(payload.vaultChecksumSha256) ||
        !HEX_REGEX.test(payload.registryChecksumSha256) ||
        hotAddr === null ||
        delgAddr === null ||
        coldAddr === null ||
        mainAddr === null ||
        !Array.isArray(payload.registeredPools)
      ) {
        return fail(
          'Decrypted Mainnet registry backup is missing required checksum or metadata fields. Export a fresh .mlvault backup.',
          {
            keyOrigin: payloadOrigin,
            hotStakingPublicAddress: hotAddr,
            coldDecommissionAddress: coldAddr,
          }
        );
      }

      const expectedRegistrySha = computeMainnetRegistryChecksum({
        hotStakingPublicAddress: hotAddr,
        delegationWithdrawalPublicAddress: delgAddr,
        coldDecommissionAddress: coldAddr,
        mainWalletDepositAddress: mainAddr,
        vaultChecksumSha256: payload.vaultChecksumSha256,
        registeredPools: payload.registeredPools,
      });
      const shortSha = payload.vaultChecksumSha256.slice(0, 12).toUpperCase();

      if (!timingSafeStringEqual(expectedRegistrySha, payload.registryChecksumSha256.toLowerCase())) {
        return fail(
          'Internal registry SHA-256 mismatch inside the decrypted Mainnet backup payload. Re-export a fresh .mlvault backup immediately.',
          {
            keyOrigin: payloadOrigin,
            vaultChecksumShort: shortSha,
            hotStakingPublicAddress: hotAddr,
            coldDecommissionAddress: coldAddr,
          }
        );
      }

      if (prep.publicMetadata && typeof prep.publicMetadata === 'object') {
        const pubMeta = prep.publicMetadata;
        const metaMismatch =
          (typeof pubMeta.keyOrigin === 'string' &&
            parseVaultKeyOrigin(pubMeta.keyOrigin) !== payloadOrigin) ||
          (typeof pubMeta.vaultChecksumSha256 === 'string' &&
            !timingSafeStringEqual(
              pubMeta.vaultChecksumSha256.toLowerCase(),
              payload.vaultChecksumSha256.toLowerCase()
            )) ||
          (typeof pubMeta.registryChecksumSha256 === 'string' &&
            !timingSafeStringEqual(
              pubMeta.registryChecksumSha256.toLowerCase(),
              expectedRegistrySha
            )) ||
          (typeof pubMeta.hotStakingPublicAddress === 'string' &&
            pubMeta.hotStakingPublicAddress !== hotAddr) ||
          (typeof pubMeta.delegationWithdrawalPublicAddress === 'string' &&
            pubMeta.delegationWithdrawalPublicAddress !== delgAddr) ||
          (typeof pubMeta.coldDecommissionAddress === 'string' &&
            pubMeta.coldDecommissionAddress !== coldAddr) ||
          (typeof pubMeta.mainWalletDepositAddress === 'string' &&
            pubMeta.mainWalletDepositAddress !== mainAddr);
        if (metaMismatch) {
          return fail(
            'Outer .mlvault publicMetadata does not match the authenticated encrypted payload (possible file tampering). Rejecting backup.',
            {
              keyOrigin: payloadOrigin,
              vaultChecksumShort: shortSha,
              hotStakingPublicAddress: hotAddr,
              coldDecommissionAddress: coldAddr,
            }
          );
        }
      }

      const matchesActiveVault = timingSafeStringEqual(
        payload.vaultChecksumSha256.toLowerCase(),
        this.sealed.vaultChecksumSha256.toLowerCase()
      );
      return {
        verified: true,
        matchesActiveVault,
        keyOrigin: payloadOrigin,
        bundleSchema: prep.schemaStr,
        cipher: prep.cipherStr,
        kdfUsed: matchedKdfLabel,
        vaultChecksumShort: shortSha,
        exportedAt: prep.exportedAtStr,
        hotStakingPublicAddress: hotAddr,
        coldDecommissionAddress: coldAddr,
        message: matchesActiveVault
          ? `Backup verified! Mainnet registry-only .mlvault unlocked cleanly (${matchedKdfLabel}) and matches your active profile. Live Mintlayer Core 24-word BIP-39 hot wallet seed is backed up separately.`
          : `Mainnet registry-only .mlvault unlocked cleanly (${matchedKdfLabel}) and passed SHA-256 integrity, referencing an earlier/different local vault checksum. Live Mintlayer Core 24-word BIP-39 hot wallet seed is backed up separately.`,
      };
    }

    // Path B: Legacy v1 / Local Simulation .mlvault bundles (backwards-compatible import & verification)
    if (typeof payload.mnemonic !== 'string' || typeof payload.mnemonicSha256 !== 'string') {
      return fail(
        'Decrypted backup is missing required checksum metadata. Export a fresh .mlvault backup.',
        {
          keyOrigin: payloadOrigin,
          hotStakingPublicAddress: hotAddr,
          coldDecommissionAddress: coldAddr,
        }
      );
    }

    const recomputedSha = sha256Hex(payload.mnemonic);
    const shortSha = recomputedSha.slice(0, 12).toUpperCase();

    if (!timingSafeStringEqual(recomputedSha, payload.mnemonicSha256.toLowerCase())) {
      return fail(
        'Internal SHA-256 mismatch inside the decrypted backup payload. Re-export a fresh .mlvault backup immediately.',
        {
          keyOrigin: payloadOrigin,
          vaultChecksumShort: shortSha,
          hotStakingPublicAddress: hotAddr,
          coldDecommissionAddress: coldAddr,
        }
      );
    }

    // Verify outer publicMetadata matches authenticated inner payload (blocks metadata spoofing on legacy v1 bundles too)
    if (prep.publicMetadata && typeof prep.publicMetadata === 'object') {
      const pubMeta = prep.publicMetadata;
      const metaMismatch =
        (typeof pubMeta.keyOrigin === 'string' &&
          parseVaultKeyOrigin(pubMeta.keyOrigin) !== payloadOrigin) ||
        (typeof pubMeta.vaultChecksumSha256 === 'string' &&
          !timingSafeStringEqual(pubMeta.vaultChecksumSha256.toLowerCase(), recomputedSha)) ||
        (typeof pubMeta.hotStakingPublicAddress === 'string' &&
          hotAddr !== null &&
          pubMeta.hotStakingPublicAddress !== hotAddr) ||
        (typeof pubMeta.delegationWithdrawalPublicAddress === 'string' &&
          delgAddr !== null &&
          pubMeta.delegationWithdrawalPublicAddress !== delgAddr) ||
        (typeof pubMeta.coldDecommissionAddress === 'string' &&
          coldAddr !== null &&
          pubMeta.coldDecommissionAddress !== coldAddr) ||
        (typeof pubMeta.mainWalletDepositAddress === 'string' &&
          mainAddr !== null &&
          pubMeta.mainWalletDepositAddress !== mainAddr);
      if (metaMismatch) {
        return fail(
          'Outer .mlvault publicMetadata does not match the authenticated encrypted payload (possible file tampering). Rejecting backup.',
          {
            keyOrigin: payloadOrigin,
            vaultChecksumShort: shortSha,
            hotStakingPublicAddress: hotAddr,
            coldDecommissionAddress: coldAddr,
          }
        );
      }
    }

    const matchesActiveVault = timingSafeStringEqual(
      recomputedSha,
      this.sealed.vaultChecksumSha256
    );
    const originNote =
      payloadOrigin === 'wallet_rpc_daemon_mainnet'
        ? 'Origin: Legacy v1 Mainnet bundle (re-export recommended to upgrade to clean registry-only v2 schema).'
        : 'Origin: Local Simulation Vault (practice/backup-drill vault — not a Mintlayer Core BIP-39 seed).';

    return {
      verified: true,
      matchesActiveVault,
      keyOrigin: payloadOrigin,
      bundleSchema: prep.schemaStr,
      cipher: prep.cipherStr,
      kdfUsed: matchedKdfLabel,
      vaultChecksumShort: shortSha,
      exportedAt: prep.exportedAtStr,
      hotStakingPublicAddress: hotAddr,
      coldDecommissionAddress: coldAddr,
      message: matchesActiveVault
        ? `Backup verified! Passphrase unlocked AES-256-GCM (${matchedKdfLabel}) and SHA-256 matches your active local vault. ${originNote}`
        : `Backup unlocked cleanly (${matchedKdfLabel}) and passed SHA-256 integrity, but belongs to an earlier/different local vault checksum. ${originNote}`,
    };
  }

  /**
   * Cryptographically verifies an exported password-protected .mlvault backup file without revealing private keys.
   * Supports both current strengthened scrypt (N=32768) and legacy scrypt (N=16384) bundles seamlessly,
   * as well as both v1 (simulation/legacy) and v2-mainnet-registry (clean registry-only Mainnet) schemas.
   */
  public verifyEncryptedBundle(
    rawBundleJson: unknown,
    rawPassphrase: unknown
  ): VaultBundleVerificationResult {
    const prep = this.prepareBundleVerification(rawBundleJson, rawPassphrase);
    if (!prep.ok) return prep.result;

    let plaintext: string | null = null;
    let matchedKdfLabel: string | null = null;
    for (const profile of prep.candidateProfiles) {
      let derivedKey: Buffer | null = null;
      let decryptedBuf: Buffer | null = null;
      try {
        derivedKey = crypto.scryptSync(prep.passphrase, prep.salt, 32, {
          N: profile.N,
          r: profile.r,
          p: profile.p,
          maxmem: profile.maxmem,
        });
        const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, prep.iv);
        if (prep.bundleAad) {
          decipher.setAAD(prep.bundleAad);
        }
        decipher.setAuthTag(prep.authTag);
        decryptedBuf = Buffer.concat([decipher.update(prep.ciphertext), decipher.final()]);
        plaintext = decryptedBuf.toString('utf8');
        matchedKdfLabel = profile.label;
        break;
      } catch {
        // Try next allowlisted KDF profile (e.g. legacy N=16384 fallback)
      } finally {
        derivedKey?.fill(0);
        decryptedBuf?.fill(0);
      }
    }

    return this.finalizeBundleVerification(prep, plaintext, matchedKdfLabel);
  }

  /**
   * Non-blocking async variant of `verifyEncryptedBundle` using `crypto.scrypt` so Express
   * request handlers never block the Node.js event loop during KDF execution.
   */
  public async verifyEncryptedBundleAsync(
    rawBundleJson: unknown,
    rawPassphrase: unknown
  ): Promise<VaultBundleVerificationResult> {
    const prep = this.prepareBundleVerification(rawBundleJson, rawPassphrase);
    if (!prep.ok) return prep.result;

    let plaintext: string | null = null;
    let matchedKdfLabel: string | null = null;
    for (const profile of prep.candidateProfiles) {
      let derivedKey: Buffer | null = null;
      let decryptedBuf: Buffer | null = null;
      try {
        derivedKey = await deriveScryptKeyAsync(prep.passphrase, prep.salt, profile);
        const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey, prep.iv);
        if (prep.bundleAad) {
          decipher.setAAD(prep.bundleAad);
        }
        decipher.setAuthTag(prep.authTag);
        decryptedBuf = Buffer.concat([decipher.update(prep.ciphertext), decipher.final()]);
        plaintext = decryptedBuf.toString('utf8');
        matchedKdfLabel = profile.label;
        break;
      } catch {
        // Try next allowlisted KDF profile (e.g. legacy N=16384 fallback)
      } finally {
        derivedKey?.fill(0);
        decryptedBuf?.fill(0);
      }
    }

    return this.finalizeBundleVerification(prep, plaintext, matchedKdfLabel);
  }

  private buildEncryptedBundleWithKey(params: {
    derivedKey: Buffer;
    salt: Buffer;
    iv: Buffer;
    coldDecommissionAddress: string;
    mainWalletDepositAddress: string;
    includeRecoverySheet: boolean;
    registeredPoolsSummary?: Array<{
      label: string;
      poolAddress: string;
      status: string;
      pledgeMl: number;
      selfDelegationMl: number;
      coldDecommissionAddress: string;
    }>;
    overrideKeyOrigin?: VaultKeyOrigin;
    overrideAddresses?: {
      hotStaking?: string | null;
      delegationWithdrawal?: string | null;
    };
  }): {
    bundleFilename: string;
    bundleJson: string;
    bundleSha256: string;
    keyOrigin: VaultKeyOrigin;
    recoverySheetFilename?: string;
    recoverySheetText?: string;
  } {
    const {
      derivedKey,
      salt,
      iv,
      coldDecommissionAddress,
      mainWalletDepositAddress,
      includeRecoverySheet,
      registeredPoolsSummary,
      overrideKeyOrigin,
      overrideAddresses,
    } = params;

    const keyOrigin =
      overrideKeyOrigin ??
      (this.liveMainnetContext.active ? 'wallet_rpc_daemon_mainnet' : this.sealed.keyOrigin);
    const isMainnetExport = keyOrigin === 'wallet_rpc_daemon_mainnet';
    const exportHotAddress = isMainnetExport
      ? overrideAddresses?.hotStaking ||
        this.liveMainnetContext.hotStakingAddress ||
        '(Open local wallet-rpc-daemon to resolve live address)'
      : this.sealed.hotStakingPublicAddress;
    const exportDelgAddress = isMainnetExport
      ? overrideAddresses?.delegationWithdrawal ||
        this.liveMainnetContext.delegationOwnerAddress ||
        overrideAddresses?.hotStaking ||
        this.liveMainnetContext.hotStakingAddress ||
        '(Open local wallet-rpc-daemon to resolve live address)'
      : this.sealed.delegationWithdrawalPublicAddress;

    const poolsList = registeredPoolsSummary || [];
    const schema: 'ml-poolops.mlvault.v1' | typeof MAINNET_REGISTRY_BUNDLE_SCHEMA = isMainnetExport
      ? MAINNET_REGISTRY_BUNDLE_SCHEMA
      : 'ml-poolops.mlvault.v1';

    let simWords: string[] | null = null;
    let registryChecksumSha256: string | undefined;
    let plaintextPayload: string;

    if (isMainnetExport) {
      // Mainnet export: clean registry-only schema — NEVER embed the 128-word simulation practice phrase
      registryChecksumSha256 = computeMainnetRegistryChecksum({
        hotStakingPublicAddress: exportHotAddress,
        delegationWithdrawalPublicAddress: exportDelgAddress,
        coldDecommissionAddress,
        mainWalletDepositAddress,
        vaultChecksumSha256: this.sealed.vaultChecksumSha256,
        registeredPools: poolsList,
      });
      plaintextPayload = JSON.stringify({
        format: 'ml-poolops-mainnet-registry-v2',
        keyOrigin,
        containsMnemonic: false,
        coreSeedNotice: MAINNET_CORE_SEED_SEPARATION_NOTICE,
        createdAt: new Date().toISOString(),
        hotStakingPublicAddress: exportHotAddress,
        delegationWithdrawalPublicAddress: exportDelgAddress,
        coldDecommissionAddress,
        mainWalletDepositAddress,
        vaultChecksumSha256: this.sealed.vaultChecksumSha256,
        registryChecksumSha256,
        registeredPools: poolsList,
      });
    } else {
      simWords = this.unsealMnemonicTemporarily();
      const mnemonic = simWords.join(' ');
      plaintextPayload = JSON.stringify({
        format: 'ml-poolops-vault-v1',
        keyOrigin,
        createdAt: new Date().toISOString(),
        mnemonic,
        hotStakingPublicAddress: exportHotAddress,
        delegationWithdrawalPublicAddress: exportDelgAddress,
        coldDecommissionAddress,
        mainWalletDepositAddress,
        mnemonicSha256: this.sealed.vaultChecksumSha256,
        registeredPools: poolsList,
      });
    }

    const plaintextBuf = Buffer.from(plaintextPayload, 'utf8');
    let ciphertext: Buffer;
    let authTag: Buffer;
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);
      cipher.setAAD(
        buildBundleAad(
          {
            keyOrigin,
            hotStakingPublicAddress: exportHotAddress,
            delegationWithdrawalPublicAddress: exportDelgAddress,
            coldDecommissionAddress,
            mainWalletDepositAddress,
            vaultChecksumSha256: this.sealed.vaultChecksumSha256,
          },
          schema
        )
      );
      ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
      authTag = cipher.getAuthTag();
    } finally {
      derivedKey.fill(0);
      plaintextBuf.fill(0);
    }

    const bundleObj = {
      schema,
      aadVersion: 2,
      keyOrigin,
      ...(isMainnetExport
        ? {
            bundleKind: 'mainnet_registry_only' as const,
            containsMnemonic: false as const,
            coreSeedNotice: MAINNET_CORE_SEED_SEPARATION_NOTICE,
          }
        : {}),
      kdf: SCRYPT_CURRENT.label,
      kdfParams: {
        N: SCRYPT_CURRENT.N,
        r: SCRYPT_CURRENT.r,
        p: SCRYPT_CURRENT.p,
      },
      cipher: 'AES-256-GCM',
      windowsAtRestProtection: this.getEncryptionBackendLabel(),
      exportedAt: new Date().toISOString(),
      saltHex: salt.toString('hex'),
      ivHex: iv.toString('hex'),
      authTagHex: authTag.toString('hex'),
      ciphertextBase64: ciphertext.toString('base64'),
      publicMetadata: {
        keyOrigin,
        hotStakingPublicAddress: exportHotAddress,
        delegationWithdrawalPublicAddress: exportDelgAddress,
        coldDecommissionAddress,
        mainWalletDepositAddress,
        vaultChecksumSha256: this.sealed.vaultChecksumSha256,
        ...(registryChecksumSha256 ? { registryChecksumSha256 } : {}),
        registeredPoolCount: poolsList.length,
      },
    };

    const bundleJson = JSON.stringify(bundleObj, null, 2);
    const bundleSha256 = sha256Hex(bundleJson);
    const stamp = new Date().toISOString().slice(0, 10);

    const result: {
      bundleFilename: string;
      bundleJson: string;
      bundleSha256: string;
      keyOrigin: VaultKeyOrigin;
      recoverySheetFilename?: string;
      recoverySheetText?: string;
    } = {
      bundleFilename: `ml-poolops-backup-${stamp}.mlvault`,
      bundleJson,
      bundleSha256,
      keyOrigin,
    };

    if (includeRecoverySheet) {
      const recoveryLines = isMainnetExport
        ? [
            '3. RECOVERING YOUR OFFICIAL MINTLAYER MAINNET WALLET (wallet-rpc-daemon / wallet-cli)',
            '   A) Encrypted .mlvault Bundle (Registry-Only: Pool Metadata + Role Addresses):',
            '      - Store your ml-poolops-backup-*.mlvault file on two offline USB drives.',
            '      - Verify it anytime in ML-PoolOps -> Wallets & Vault -> Quick .mlvault Backup Verification Check.',
            '   B) Official Mintlayer Core Wallet Files (%LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd\\):',
            '      - Keep an offline encrypted copy of your wallet-rpc-daemon wallet file AND the official',
            '        24-word BIP-39 mnemonic generated directly by Mintlayer Core wallet-cli / wallet-rpc-daemon.',
            '   C) Emergency CLI Recovery (Official Mintlayer Core wallet-cli):',
            '      - Download official Mintlayer Core from https://github.com/mintlayer/mintlayer-core',
            '      - Run: wallet-cli --network mainnet --wallet-file recovered.dat',
            '      - Restore with your official Mintlayer Core 24-word BIP-39 mnemonic: wallet-recover-mnemonic "<your BIP-39 words>"',
            '      - To exit a pool cleanly: staking-decommission-pool <pool_id> (7,200 blocks / ~10 days unbonding to Cold Decommission Address).',
          ]
        : [
            '3. IMPORTANT: LOCAL SIMULATION VAULT VS. REAL MINTLAYER CORE MAINNET WALLETS',
            '   *** NOTICE: THIS SHEET IS FOR A LOCAL SIMULATION / PRACTICE VAULT (keyOrigin: local_simulation_vault) ***',
            "   - The 24 words above come from ML-PoolOps's local 128-word practice wordlist for",
            '     backup drills and local simulation ONLY. They are NOT an official BIP-39 Mintlayer Core',
            '     mnemonic and CANNOT be restored using `wallet-recover-mnemonic` in Mintlayer `wallet-cli`.',
            '',
            '   HOW TO BACK UP & RESTORE REAL MINTLAYER MAINNET WALLETS SAFELY:',
            '   Step A — Official Mintlayer Core Wallet Seed & File:',
            '     - When operating on Live Mainnet via `wallet-rpc-daemon`, generate and back up your real',
            '       BIP-39 recovery phrase directly from official Mintlayer Core (`wallet-cli` / `wallet-rpc-daemon`)',
            '       and back up your encrypted Mintlayer wallet file from %LOCALAPPDATA%\\ML-PoolOps\\mainnet-ssd\\.',
            '   Step B — Encrypted ML-PoolOps .mlvault Bundle (scrypt N=32768 + AES-256-GCM):',
            '     - Store your `ml-poolops-backup-*.mlvault` file + passphrase offline to preserve your',
            '       pool registry, Main Wallet & Cold Decommission destination routing, and vault checksum.',
            '     - Test the file anytime inside ML-PoolOps -> Wallets & Vault -> Verify .mlvault.',
            '   Step C — Real Mainnet Emergency Recovery (Official Mintlayer Core Only):',
            '     - Use `wallet-cli --network mainnet --wallet-file recovered.dat` and `wallet-recover-mnemonic`',
            '       ONLY with the official BIP-39 mnemonic issued by Mintlayer Core — never with this practice phrase.',
          ];

      const section2Lines = isMainnetExport
        ? [
            '2. MAINNET HOT WALLET SEED SEPARATION NOTICE (NO MNEMONIC STORED IN .MLVAULT)',
            '   - This Mainnet .mlvault bundle uses the clean registry-only schema (v2-mainnet-registry).',
            '   - The 128-word local simulation practice phrase is intentionally OMITTED.',
            '   - Your live Mintlayer Core 24-word BIP-39 hot wallet seed is backed up separately and is',
            '     NEVER placed inside .mlvault files. Reveal & record it offline via:',
            '     Wallets & Keys Vault -> Reveal Recovery Seed (requires hot-wallet password verification).',
          ]
        : [
            '2. 24-WORD LOCAL VAULT PHRASE (LOCAL SIMULATION VAULT — PRACTICE / DRILL ONLY)',
            '   Store any offline recovery sheet safely. Never upload recovery phrases to cloud storage.',
            (simWords || [])
              .map((w, i) => `${String(i + 1).padStart(2, '0')}. ${w}`)
              .join('\n'),
          ];

      result.recoverySheetFilename = 'RECOVERY_INSTRUCTIONS.txt';
      result.recoverySheetText = [
        '====================================================================',
        'ML-POOLOPS — VAULT RECOVERY SHEET (STORE OFFLINE)',
        '====================================================================',
        `Generated: ${new Date().toISOString()}`,
        `Key Origin: ${keyOrigin} (${isMainnetExport ? 'Official Mintlayer Core Mainnet Registry Backup — No Seed Embedded' : 'Local Simulation / Backup-Drill Vault — NOT Core BIP-39'})`,
        `Bundle Schema: ${schema}`,
        `KDF / Cipher: ${SCRYPT_CURRENT.label} + AES-256-GCM`,
        `Vault SHA-256 Checksum: ${this.sealed.vaultChecksumSha256}`,
        `Encrypted Bundle SHA-256: ${bundleSha256}`,
        '',
        '1. ROLE-SEPARATED ADDRESSES',
        `   - Hot Staking Public Address:         ${exportHotAddress}`,
        `   - Delegation Withdrawal Address:      ${exportDelgAddress}`,
        `   - Main Wallet Harvest Destination:    ${mainWalletDepositAddress || '(Not yet configured)'}`,
        `   - Cold Decommission Destination:      ${coldDecommissionAddress || '(Not yet configured)'}`,
        '     (Private key for Cold Decommission is on your hardware/cold wallet.)',
        '',
        ...section2Lines,
        '',
        ...recoveryLines,
        '====================================================================',
      ].join('\n');
    }

    return result;
  }

  /**
   * Creates a real password-protected AES-256-GCM .mlvault backup file (scrypt N=32768)
   * plus optional RECOVERY_INSTRUCTIONS.txt with explicit simulation vs. Mainnet recovery guidance.
   * For Mainnet (`wallet_rpc_daemon_mainnet`), exports a clean registry-only schema omitting the
   * 128-word simulation practice phrase completely.
   */
  public createEncryptedBundle(
    passphrase: string,
    coldDecommissionAddress: string,
    mainWalletDepositAddress: string,
    includeRecoverySheet: boolean,
    registeredPoolsSummary?: Array<{
      label: string;
      poolAddress: string;
      status: string;
      pledgeMl: number;
      selfDelegationMl: number;
      coldDecommissionAddress: string;
    }>,
    overrideKeyOrigin?: VaultKeyOrigin,
    overrideAddresses?: {
      hotStaking?: string | null;
      delegationWithdrawal?: string | null;
    }
  ): {
    bundleFilename: string;
    bundleJson: string;
    bundleSha256: string;
    keyOrigin: VaultKeyOrigin;
    recoverySheetFilename?: string;
    recoverySheetText?: string;
  } {
    if (typeof passphrase !== 'string' || passphrase.length < 10) {
      throw new Error('Backup passphrase must be at least 10 characters long.');
    }
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const derivedKey = crypto.scryptSync(passphrase, salt, 32, {
      N: SCRYPT_CURRENT.N,
      r: SCRYPT_CURRENT.r,
      p: SCRYPT_CURRENT.p,
      maxmem: SCRYPT_CURRENT.maxmem,
    });
    return this.buildEncryptedBundleWithKey({
      derivedKey,
      salt,
      iv,
      coldDecommissionAddress,
      mainWalletDepositAddress,
      includeRecoverySheet,
      registeredPoolsSummary,
      overrideKeyOrigin,
      overrideAddresses,
    });
  }

  /**
   * Non-blocking async variant of `createEncryptedBundle` using `crypto.scrypt` so Express
   * request handlers never block the Node.js event loop.
   */
  public async createEncryptedBundleAsync(
    passphrase: string,
    coldDecommissionAddress: string,
    mainWalletDepositAddress: string,
    includeRecoverySheet: boolean,
    registeredPoolsSummary?: Array<{
      label: string;
      poolAddress: string;
      status: string;
      pledgeMl: number;
      selfDelegationMl: number;
      coldDecommissionAddress: string;
    }>,
    overrideKeyOrigin?: VaultKeyOrigin,
    overrideAddresses?: {
      hotStaking?: string | null;
      delegationWithdrawal?: string | null;
    }
  ): Promise<{
    bundleFilename: string;
    bundleJson: string;
    bundleSha256: string;
    keyOrigin: VaultKeyOrigin;
    recoverySheetFilename?: string;
    recoverySheetText?: string;
  }> {
    if (typeof passphrase !== 'string' || passphrase.length < 10) {
      throw new Error('Backup passphrase must be at least 10 characters long.');
    }
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const derivedKey = await deriveScryptKeyAsync(passphrase, salt, SCRYPT_CURRENT);
    return this.buildEncryptedBundleWithKey({
      derivedKey,
      salt,
      iv,
      coldDecommissionAddress,
      mainWalletDepositAddress,
      includeRecoverySheet,
      registeredPoolsSummary,
      overrideKeyOrigin,
      overrideAddresses,
    });
  }
}
