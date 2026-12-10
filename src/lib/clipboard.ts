import {
  sanitizePastedValue,
  type SafePasteKind,
  type SafePasteResult,
} from '../shared/clipboardSecurity';

/**
 * Hardened cross-runtime clipboard helpers for ML-PoolOps.
 *
 * Security properties:
 *  - In Electron desktop mode, `readClipboardSafe` filters secrets (seed phrases,
 *    private keys, .mlvault payloads) in the main process BEFORE text ever crosses
 *    IPC into the renderer, and requires window focus.
 *  - `writeClipboardTextSafe(..., { sensitive: true })` excludes copied secrets from
 *    Windows 11 Win+V Clipboard History & Cloud Sync, runs post-write anti-clipper
 *    read-back SHA-256 verification, and arms a main-process 30s auto-wipe timer.
 */

let browserSensitiveClipTimer: ReturnType<typeof setTimeout> | null = null;

function cancelBrowserSensitiveClipTimer(): void {
  if (browserSensitiveClipTimer !== null) {
    clearTimeout(browserSensitiveClipTimer);
    browserSensitiveClipTimer = null;
  }
}

export async function readClipboardSafe(kind: SafePasteKind): Promise<SafePasteResult> {
  if (typeof window !== 'undefined' && typeof window.mlDesktop?.readClipboardSafe === 'function') {
    try {
      return await window.mlDesktop.readClipboardSafe(kind);
    } catch {
      return { ok: false, value: '' };
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function') {
    try {
      const raw = await navigator.clipboard.readText();
      return sanitizePastedValue(raw, kind);
    } catch {
      return { ok: false, value: '' };
    }
  }

  return { ok: false, value: '' };
}

export async function writeClipboardTextSafe(
  value: string,
  opts?: { sensitive?: boolean; ttlMs?: number }
): Promise<{ ok: boolean; readBackSha256?: string }> {
  if (typeof window !== 'undefined' && typeof window.mlDesktop?.writeClipboardText === 'function') {
    try {
      const res = await window.mlDesktop.writeClipboardText({
        text: value,
        sensitive: Boolean(opts?.sensitive),
        ttlMs: opts?.ttlMs,
      });
      if (res?.ok) {
        return { ok: true, readBackSha256: res.readBackSha256 };
      }
      return { ok: false };
    } catch {
      return { ok: false };
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      if (opts?.sensitive) {
        cancelBrowserSensitiveClipTimer();
        const boundedTtl = Math.min(Math.max(Math.floor(opts.ttlMs ?? 30_000), 5_000), 30_000);
        browserSensitiveClipTimer = setTimeout(() => {
          browserSensitiveClipTimer = null;
          void navigator.clipboard?.writeText('').catch(() => {});
        }, boundedTtl);
      }
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  return { ok: false };
}

export async function clearClipboardSafe(): Promise<void> {
  cancelBrowserSensitiveClipTimer();
  if (typeof window !== 'undefined' && typeof window.mlDesktop?.clearClipboard === 'function') {
    try {
      await window.mlDesktop.clearClipboard();
      return;
    } catch {
      // Fall through to browser clear
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText('');
    } catch {
      // Non-fatal
    }
  }
}
