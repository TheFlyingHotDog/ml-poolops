import {
  Check,
  Copy,
  Download,
  ExternalLink,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { writeClipboardTextSafe } from '../lib/clipboard';
import {
  isAllowedChecksumAssetFilename,
  sanitizeAppChecksumAssetUrl,
  sanitizeAppExpectedSha256,
  sanitizeAppReleaseUrl,
  sanitizeAppVerifyHashCommand,
  sanitizeReleaseAssetBasename,
  shouldShowAppUpdateBanner,
} from '../shared/appUpdateNotice';
import type { AppReleaseChecksumSource, AppReleaseStatus } from '../shared/types';

interface AppUpdateNoticeBannerProps {
  appUpdater: AppReleaseStatus | null | undefined;
  onDismiss: (versionTag: string) => void | Promise<void>;
  dismissBusy?: boolean;
}

function formatChecksumSourceLabel(
  source: AppReleaseChecksumSource,
  checksumAssetName = 'SHA256SUMS.txt'
): string {
  switch (source) {
    case 'sha256sums_and_digest':
      return `${checksumAssetName} + GitHub digest match`;
    case 'sha256sums':
      return `Verified from ${checksumAssetName}`;
    case 'body_and_digest':
      return 'Release notes + GitHub digest match';
    case 'body':
      return 'Parsed from GitHub release notes';
    case 'digest':
      return 'GitHub release asset SHA-256 digest';
    case 'mismatch_rejected':
      return 'Checksum metadata mismatch (fail-closed)';
    default:
      return `Verify ${checksumAssetName} on GitHub`;
  }
}

/**
 * Lightweight, read-only, dismissible ML-PoolOps desktop update banner.
 * Opens only strictly validated `https://github.com/TheFlyingHotDog/ml-poolops/releases/...`
 * URLs in the user's browser and displays SHA256SUMS.txt + Get-FileHash verification details.
 * Unsigned community builds never auto-download or auto-execute installers.
 */
export function AppUpdateNoticeBanner({
  appUpdater,
  onDismiss,
  dismissBusy = false,
}: AppUpdateNoticeBannerProps) {
  const [copyFeedback, setCopyFeedback] = useState<{
    key: 'sha' | 'cmd';
    ok: boolean;
  } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (!shouldShowAppUpdateBanner(appUpdater) || !appUpdater) {
    return null;
  }

  const safeReleaseUrl = sanitizeAppReleaseUrl(appUpdater.releaseUrl, appUpdater.latestVersion);
  const safeChecksumUrl = sanitizeAppChecksumAssetUrl(
    appUpdater.checksumAssetUrl,
    appUpdater.latestVersion
  );
  const safeInstallerAssetName = sanitizeReleaseAssetBasename(appUpdater.installerAssetName);
  const safeChecksumAssetName = isAllowedChecksumAssetFilename(appUpdater.checksumAssetName)
    ? sanitizeReleaseAssetBasename(appUpdater.checksumAssetName) || 'SHA256SUMS.txt'
    : 'SHA256SUMS.txt';
  const checksumMismatch =
    appUpdater.checksumMismatchDetected === true ||
    appUpdater.checksumSource === 'mismatch_rejected';
  const verifiedSha256 = checksumMismatch
    ? null
    : sanitizeAppExpectedSha256(appUpdater.expectedInstallerSha256);
  const safeVerifyHashCommand = sanitizeAppVerifyHashCommand(appUpdater.verifyHashCommand);
  const checksumLabel = checksumMismatch
    ? formatChecksumSourceLabel('mismatch_rejected', safeChecksumAssetName)
    : verifiedSha256
      ? formatChecksumSourceLabel(appUpdater.checksumSource, safeChecksumAssetName)
      : formatChecksumSourceLabel('none', safeChecksumAssetName);

  const handleCopy = async (key: 'sha' | 'cmd', value: string) => {
    const res = await writeClipboardTextSafe(value, { sensitive: false });
    setCopyFeedback({ key, ok: Boolean(res.ok) });
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopyFeedback((prev) => (prev?.key === key ? null : prev));
      copyTimerRef.current = null;
    }, 2000);
  };

  return (
    <div
      role="region"
      aria-label="ML-PoolOps software update notification"
      data-testid="app-update-notice-banner"
      className="border-b border-sky-500/45 bg-sky-950/40 px-5 py-3 text-xs text-sky-100"
    >
      <div className="sr-only" role="status" aria-live="polite">
        {copyFeedback
          ? copyFeedback.ok
            ? copyFeedback.key === 'sha'
              ? 'Copied expected SHA-256 checksum to clipboard.'
              : 'Copied PowerShell verification command to clipboard.'
            : 'Copy to clipboard failed.'
          : ''}
      </div>
      <div className="flex flex-col gap-2.5">
        {/* Primary Row: Release Notice, Summary & Actions */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Download className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-white">
                  Update Available — ML-PoolOps {appUpdater.latestVersion}
                </strong>
                <span className="rounded border border-sky-400/35 bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-200">
                  Installed: {appUpdater.installedVersion}
                </span>
              </div>
              {appUpdater.releaseSummary && (
                <p className="text-[11px] leading-relaxed text-sky-100/85">
                  {appUpdater.releaseSummary}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <a
              href={safeReleaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 whitespace-nowrap transition-colors hover:bg-sky-400"
            >
              <span>View Release on GitHub</span>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="sr-only"> (opens in external browser)</span>
            </a>

            {safeChecksumUrl && (
              <a
                href={safeChecksumUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-lg border border-sky-400/40 bg-sky-950/60 px-2.5 py-1.5 font-mono text-[11px] font-medium text-sky-200 whitespace-nowrap transition-colors hover:bg-sky-900/60 hover:text-white"
              >
                <span>{safeChecksumAssetName}</span>
                <ExternalLink className="h-3 w-3 opacity-80" aria-hidden="true" />
                <span className="sr-only"> (opens in external browser)</span>
              </a>
            )}

            <button
              type="button"
              disabled={dismissBusy}
              aria-label={`Dismiss ML-PoolOps ${appUpdater.latestVersion} update notice`}
              onClick={() => void onDismiss(appUpdater.latestVersion)}
              className="inline-flex items-center justify-center rounded-lg border border-sky-500/35 bg-sky-950/50 p-1.5 text-sky-200 transition-colors hover:bg-sky-900/60 hover:text-white disabled:opacity-45"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Secondary Row: SHA256SUMS.txt Checksum & Manual Get-FileHash Verification */}
        <div
          className={`flex flex-col gap-1.5 rounded-lg border px-3 py-2 text-[11px] ${
            checksumMismatch
              ? 'border-rose-500/45 bg-rose-950/40 text-rose-100'
              : 'border-sky-500/25 bg-[#090d16]/75 text-slate-200'
          }`}
        >
          {checksumMismatch ? (
            <div role="alert" className="flex items-start gap-2">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
              <span>
                <strong className="text-white">Checksum metadata mismatch (fail-closed):</strong>{' '}
                Release checksum sources disagreed for{' '}
                <span className="font-mono text-rose-200">
                  {safeInstallerAssetName || 'the Windows installer'}
                </span>
                . Inspect <span className="font-mono">{safeChecksumAssetName}</span> directly on GitHub before installing.
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <ShieldCheck
                  className={`h-3.5 w-3.5 shrink-0 ${
                    verifiedSha256 ? 'text-emerald-400' : 'text-sky-400'
                  }`}
                  aria-hidden="true"
                />
                <span className="font-medium text-white">{checksumLabel}:</span>
                {verifiedSha256 ? (
                  <code className="break-all font-mono text-[10.5px] text-emerald-300">
                    {verifiedSha256}
                  </code>
                ) : (
                  <span className="text-slate-300">
                    Download the installer and{' '}
                    <span className="font-mono text-sky-200">{safeChecksumAssetName}</span> from
                    GitHub Releases and verify SHA-256 before running.
                  </span>
                )}
              </div>

              {verifiedSha256 && (
                <button
                  type="button"
                  onClick={() => void handleCopy('sha', verifiedSha256)}
                  className="inline-flex min-h-[26px] shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10.5px] font-medium text-slate-200 hover:bg-slate-800 hover:text-white"
                >
                  {copyFeedback?.key === 'sha' ? (
                    copyFeedback.ok ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                        <span>Copied SHA-256</span>
                      </>
                    ) : (
                      <span className="text-amber-300">Copy failed</span>
                    )
                  ) : (
                    <>
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      <span>Copy SHA-256</span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}

          {safeVerifyHashCommand && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-1.5">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-slate-400">
                <span>PowerShell verify:</span>
                <code className="break-all font-mono text-sky-200">
                  {safeVerifyHashCommand}
                </code>
              </div>
              <button
                type="button"
                onClick={() => void handleCopy('cmd', safeVerifyHashCommand)}
                className="inline-flex min-h-[26px] shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[10.5px] font-medium text-slate-200 hover:bg-slate-800 hover:text-white"
              >
                {copyFeedback?.key === 'cmd' ? (
                  copyFeedback.ok ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <span className="text-amber-300">Copy failed</span>
                  )
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    <span>Copy Command</span>
                  </>
                )}
              </button>
            </div>
          )}

          <div className="text-[10.5px] text-slate-400">
            Read-only notice — unsigned community builds never auto-download or execute installers. Your{' '}
            <span className="font-mono text-slate-300">%LOCALAPPDATA%\ML-PoolOps\user-data\</span>{' '}
            folder is preserved when upgrading.
          </div>
        </div>
      </div>
    </div>
  );
}
