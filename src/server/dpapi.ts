import crypto from 'crypto';
import { execFile, execFileSync } from 'child_process';
import path from 'path';
import { buildSanitizedChildEnv, resolveSystem32Binary } from './userDataStore.ts';

/**
 * Windows DPAPI (ProtectedData CurrentUser scope) & SHA-256 helpers.
 * Extracted from legacy vaultCrypto.ts so Mobile Companion credential/TLS sealing
 * and PowerShell System32 invocations retain identical OS-level DPAPI security
 * without any fake/shadow key derivation.
 */

export const DPAPI_V2_ENTROPY_LABEL = 'ML-PoolOps:DPAPI:v2:entropy';
const DPAPI_TIMEOUT_MS = 6_000;

export function resolveWindowsPowerShellPath(): string {
  return resolveSystem32Binary(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function getDpapiEntropyBase64(): string {
  return Buffer.from(DPAPI_V2_ENTROPY_LABEL, 'utf8').toString('base64');
}

function runPowerShellSync(
  script: string,
  stdinInput: string,
  extraEnv: Record<string, string>,
  timeoutMs = DPAPI_TIMEOUT_MS
): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      resolveWindowsPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        encoding: 'utf8',
        input: stdinInput,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: buildSanitizedChildEnv(extraEnv),
      }
    );
    const trimmed = String(out || '').trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function runPowerShellAsync(
  script: string,
  stdinInput: string,
  extraEnv: Record<string, string>,
  timeoutMs = DPAPI_TIMEOUT_MS
): Promise<string | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = execFile(
        resolveWindowsPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          env: buildSanitizedChildEnv(extraEnv),
        },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const trimmed = String(stdout || '').trim();
          resolve(trimmed.length > 0 ? trimmed : null);
        }
      );
      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE if PowerShell exited early
        });
        child.stdin.end(stdinInput, 'utf8');
      }
    } catch {
      resolve(null);
    }
  });
}

// M20: Pass sensitive DPAPI payloads over stdin instead of ML_DPAPI_INPUT env var
// (eliminates the 32 KB Windows env-var size ceiling and keeps secrets out of env blocks).
const DPAPI_PROTECT_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue';",
  'Add-Type -AssemblyName System.Security;',
  '$rawB64 = ([Console]::In.ReadToEnd()).Trim();',
  '$entB64 = [Environment]::GetEnvironmentVariable("ML_DPAPI_ENTROPY");',
  'if ([string]::IsNullOrWhiteSpace($rawB64)) { throw "Empty DPAPI input" }',
  '$bytes = [Convert]::FromBase64String($rawB64);',
  '$ent = if ([string]::IsNullOrWhiteSpace($entB64)) { $null } else { [Convert]::FromBase64String($entB64) };',
  '$prot = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
  '[Convert]::ToBase64String($prot)',
].join(' ');

const DPAPI_UNPROTECT_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue';",
  'Add-Type -AssemblyName System.Security;',
  '$protB64 = ([Console]::In.ReadToEnd()).Trim();',
  '$entB64 = [Environment]::GetEnvironmentVariable("ML_DPAPI_ENTROPY");',
  'if ([string]::IsNullOrWhiteSpace($protB64)) { throw "Empty DPAPI input" }',
  '$prot = [Convert]::FromBase64String($protB64);',
  '$ent = if ([string]::IsNullOrWhiteSpace($entB64)) { $null } else { [Convert]::FromBase64String($entB64) };',
  '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($prot, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
  '[Convert]::ToBase64String($raw)',
].join(' ');

function decodeUnprotectedBuffer(rawBase64: string | null, expectedLength?: number): Buffer | null {
  if (!rawBase64) return null;
  try {
    const buf = Buffer.from(rawBase64, 'base64');
    if (expectedLength !== undefined && buf.length !== expectedLength) {
      return null;
    }
    return buf;
  } catch {
    return null;
  }
}

export function tryWindowsDpapiProtect(rawKey: Buffer): string | null {
  if (process.platform !== 'win32' || !Buffer.isBuffer(rawKey) || rawKey.length === 0) {
    return null;
  }
  return runPowerShellSync(DPAPI_PROTECT_SCRIPT, rawKey.toString('base64'), {
    ML_DPAPI_ENTROPY: getDpapiEntropyBase64(),
  });
}

export async function tryWindowsDpapiProtectAsync(rawKey: Buffer): Promise<string | null> {
  if (process.platform !== 'win32' || !Buffer.isBuffer(rawKey) || rawKey.length === 0) {
    return null;
  }
  return runPowerShellAsync(DPAPI_PROTECT_SCRIPT, rawKey.toString('base64'), {
    ML_DPAPI_ENTROPY: getDpapiEntropyBase64(),
  });
}

export function tryWindowsDpapiUnprotectWithMeta(
  protectedBase64: string,
  expectedLength?: number
): { buffer: Buffer; usedLegacyNullEntropy: boolean } | null {
  if (process.platform !== 'win32' || typeof protectedBase64 !== 'string' || !protectedBase64.trim()) {
    return null;
  }
  const cleanInput = protectedBase64.trim();

  // Attempt v2 entropy-bound DPAPI first
  const v2Raw = runPowerShellSync(DPAPI_UNPROTECT_SCRIPT, cleanInput, {
    ML_DPAPI_ENTROPY: getDpapiEntropyBase64(),
  });
  const v2Buf = decodeUnprotectedBuffer(v2Raw, expectedLength);
  if (v2Buf) {
    return { buffer: v2Buf, usedLegacyNullEntropy: false };
  }

  // Fallback to legacy null-entropy DPAPI blob for seamless migration
  const legacyRaw = runPowerShellSync(DPAPI_UNPROTECT_SCRIPT, cleanInput, {
    ML_DPAPI_ENTROPY: '',
  });
  const legacyBuf = decodeUnprotectedBuffer(legacyRaw, expectedLength);
  if (legacyBuf) {
    return { buffer: legacyBuf, usedLegacyNullEntropy: true };
  }

  return null;
}

export async function tryWindowsDpapiUnprotectWithMetaAsync(
  protectedBase64: string,
  expectedLength?: number
): Promise<{ buffer: Buffer; usedLegacyNullEntropy: boolean } | null> {
  if (process.platform !== 'win32' || typeof protectedBase64 !== 'string' || !protectedBase64.trim()) {
    return null;
  }
  const cleanInput = protectedBase64.trim();

  const v2Raw = await runPowerShellAsync(DPAPI_UNPROTECT_SCRIPT, cleanInput, {
    ML_DPAPI_ENTROPY: getDpapiEntropyBase64(),
  });
  const v2Buf = decodeUnprotectedBuffer(v2Raw, expectedLength);
  if (v2Buf) {
    return { buffer: v2Buf, usedLegacyNullEntropy: false };
  }

  const legacyRaw = await runPowerShellAsync(DPAPI_UNPROTECT_SCRIPT, cleanInput, {
    ML_DPAPI_ENTROPY: '',
  });
  const legacyBuf = decodeUnprotectedBuffer(legacyRaw, expectedLength);
  if (legacyBuf) {
    return { buffer: legacyBuf, usedLegacyNullEntropy: true };
  }

  return null;
}

export function tryWindowsDpapiUnprotect(
  protectedBase64: string,
  expectedLength?: number
): Buffer | null {
  return tryWindowsDpapiUnprotectWithMeta(protectedBase64, expectedLength)?.buffer ?? null;
}

export async function tryWindowsDpapiUnprotectAsync(
  protectedBase64: string,
  expectedLength?: number
): Promise<Buffer | null> {
  const res = await tryWindowsDpapiUnprotectWithMetaAsync(protectedBase64, expectedLength);
  return res?.buffer ?? null;
}

export function dpapiProtectUtf8(secret: string): string | null {
  if (!secret) return null;
  const buf = Buffer.from(secret, 'utf8');
  try {
    return tryWindowsDpapiProtect(buf);
  } finally {
    buf.fill(0);
  }
}

export async function dpapiProtectUtf8Async(secret: string): Promise<string | null> {
  if (!secret) return null;
  const buf = Buffer.from(secret, 'utf8');
  try {
    return await tryWindowsDpapiProtectAsync(buf);
  } finally {
    buf.fill(0);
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

export async function dpapiUnprotectUtf8WithMetaAsync(
  protectedBase64: string
): Promise<{ value: string; usedLegacyNullEntropy: boolean } | null> {
  const res = await tryWindowsDpapiUnprotectWithMetaAsync(protectedBase64);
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
  const buf = tryWindowsDpapiUnprotect(protectedBase64);
  if (!buf) return null;
  try {
    return buf.toString('utf8');
  } finally {
    buf.fill(0);
  }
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
