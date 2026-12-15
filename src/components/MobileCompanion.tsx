import {
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wifi,
} from 'lucide-react';
import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { api, type CompanionPairingInfo } from '../lib/api';
import { writeClipboardTextSafe } from '../lib/clipboard';
import type { OrchestratorState } from '../shared/types';

interface MobileCompanionProps {
  state: OrchestratorState;
  onStateChange?: (next: OrchestratorState) => void;
}

export function MobileCompanion({ state, onStateChange }: MobileCompanionProps) {
  const [companionBaseUrl, setCompanionBaseUrl] = useState('');
  const [pairing, setPairing] = useState<CompanionPairingInfo | null>(null);
  const [fallbackQrUrl, setFallbackQrUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [allowPhoneLinkClipboardSync, setAllowPhoneLinkClipboardSync] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const isCleartextHttpUrl = (raw: string): boolean => /^http:\/\//i.test(raw.trim());

  const loadPairing = async (baseOverride?: string, refreshNetworkProfile = false) => {
    setBusy(true);
    try {
      const rawTarget = (baseOverride ?? companionBaseUrl).trim();
      const targetUrl =
        baseOverride === undefined && isCleartextHttpUrl(rawTarget) ? '' : rawTarget;
      const [info, auditRes] = await Promise.all([
        api.getCompanionPairing(targetUrl || undefined),
        refreshNetworkProfile ? api.runHostExposureAudit().catch(() => null) : Promise.resolve(null),
      ]);
      setPairing(info);
      if (auditRes?.state && onStateChange) {
        onStateChange(auditRes.state);
      }
      if (
        info.defaultBaseUrl &&
        (!targetUrl || (isCleartextHttpUrl(companionBaseUrl) && /^https:\/\//i.test(info.defaultBaseUrl)))
      ) {
        setCompanionBaseUrl(info.defaultBaseUrl);
      }
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Unable to load Mobile Companion pairing info.',
      });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void loadPairing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setNowMs(Date.now());
    if (!pairing?.pairCodeExpiresAtMs) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [pairing?.pairCodeExpiresAtMs]);

  useEffect(() => {
    let active = true;
    if (pairing?.pairingQrDataUrl || !pairing?.pairingUri) {
      setFallbackQrUrl(null);
      return;
    }
    void QRCode.toDataURL(pairing.pairingUri, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 224,
      color: { dark: '#050b17', light: '#ffffff' },
    })
      .then((url) => {
        if (active) setFallbackQrUrl(url);
      })
      .catch(() => {
        if (active) setFallbackQrUrl(null);
      });
    return () => {
      active = false;
    };
  }, [pairing?.pairingQrDataUrl, pairing?.pairingUri]);

  const copyText = async (
    key: string,
    value: string,
    sensitive = false,
    allowCloudSync = false
  ) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const res = await writeClipboardTextSafe(
      trimmed,
      sensitive ? { sensitive: true, ttlMs: 30_000, allowCloudSync } : undefined
    );
    if (!res.ok) {
      setMsg({
        type: 'err',
        text: 'Clipboard write verification failed — clipboard cleared for safety.',
      });
      return;
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
  };

  const handleToggleListener = async () => {
    const nextVal = !(pairing?.listenerRunning ?? false);
    setBusy(true);
    setMsg(null);
    try {
      const sanitizedOverride =
        nextVal && isCleartextHttpUrl(companionBaseUrl)
          ? undefined
          : companionBaseUrl.trim() || undefined;
      const [info, auditRes] = await Promise.all([
        api.setCompanionNetworkAccess(nextVal, sanitizedOverride),
        nextVal ? api.runHostExposureAudit().catch(() => null) : Promise.resolve(null),
      ]);
      setPairing(info);
      if (auditRes?.state && onStateChange) {
        onStateChange(auditRes.state);
      }
      if (info.defaultBaseUrl) {
        setCompanionBaseUrl(info.defaultBaseUrl);
      }
      // M21a: Only report green "live" banner when the dedicated HTTPS listener actually bound
      if (nextVal && !info.listenerRunning) {
        setMsg({
          type: 'err',
          text:
            info.listenerError ||
            'Mobile Companion HTTPS listener could not start. Check your Windows network profile (must be Private) or port availability.',
        });
      } else {
        setMsg({
          type: 'ok',
          text: nextVal
            ? `Mobile Companion is live on HTTPS port ${info.listenPort}. Scan the QR code or enter the 6-digit code in Mintlayer AIO.`
            : 'Mobile Companion listener stopped. Desktop HUD & wallet controls remain strictly on 127.0.0.1.',
        });
      }
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Unable to toggle Mobile Companion listener.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleGeneratePairCode = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const override = isCleartextHttpUrl(companionBaseUrl)
        ? undefined
        : companionBaseUrl.trim() || undefined;
      const info = await api.generateCompanionPairCode(override);
      setPairing(info);
      if (info.defaultBaseUrl && isCleartextHttpUrl(companionBaseUrl)) {
        setCompanionBaseUrl(info.defaultBaseUrl);
      }
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Unable to generate 6-digit pairing code.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const info = await api.rotateCompanionToken(companionBaseUrl.trim() || undefined);
      setPairing(info);
      setMsg({
        type: 'ok',
        text: 'Rotated read-only Companion token. All previously paired mobile tokens were invalidated.',
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Token rotation failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeToken = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const info = await api.revokeCompanionToken(companionBaseUrl.trim() || undefined);
      setPairing(info);
      setMsg({
        type: 'ok',
        text: 'Revoked Mobile Companion access token immediately.',
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Token revoke failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerateTlsCert = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const info = await api.regenerateCompanionTls(companionBaseUrl.trim() || undefined);
      setPairing(info);
      setMsg({
        type: 'ok',
        text: 'Refreshed Companion TLS certificate with current LAN IP SANs. Re-scan the QR code in Mintlayer AIO to update the certificate pin.',
      });
    } catch (err) {
      setMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'TLS certificate refresh failed.',
      });
    } finally {
      setBusy(false);
    }
  };

  const remainingSec = pairing?.pairCodeExpiresAtMs
    ? Math.max(0, Math.ceil((pairing.pairCodeExpiresAtMs - nowMs) / 1000))
    : 0;
  const formattedCode =
    pairing?.pairCode && remainingSec > 0
      ? `${pairing.pairCode.slice(0, 3)} ${pairing.pairCode.slice(3)}`
      : null;
  const hasLiveHttpsQr =
    Boolean(pairing?.listenerRunning) &&
    remainingSec > 0 &&
    Boolean(pairing?.pairingUri) &&
    !isCleartextHttpUrl(pairing?.defaultBaseUrl || '');
  const qrImageSrc = hasLiveHttpsQr ? pairing?.pairingQrDataUrl || fallbackQrUrl : null;
  const pairedCount = pairing?.pairedDeviceCount ?? 0;
  const hostNetworkProfile =
    state.hostExposureAudit?.activeNetworkProfile ??
    state.safeguards.hostExposure?.activeNetworkProfile ??
    'Unknown';

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-2xl font-semibold text-white">
              Mintlayer AIO Mobile Companion
            </h1>
            {pairing?.listenerRunning ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                <Wifi className="h-3 w-3" />
                <span>LIVE ON PORT {pairing.listenPort}</span>
              </span>
            ) : (
              <span className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-slate-400">
                LISTENER OFF (127.0.0.1 ONLY)
              </span>
            )}
            {pairing?.lanDiscoveryActive && (
              <span className="rounded-full border border-sky-500/40 bg-sky-500/15 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-sky-300">
                WI-FI AUTO-DISCOVERY ON
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Pair your Mintlayer AIO phone app to monitor pool health, receive instant alerts, and sign Cold Decommission requests — while desktop controls and hot keys remain locked to{' '}
            <span className="font-mono text-emerald-300">127.0.0.1</span>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleToggleListener()}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold text-white transition-colors disabled:opacity-45 ${
              pairing?.listenerRunning
                ? 'bg-emerald-600 hover:bg-emerald-500'
                : pairing?.allowMobileLanAccess
                  ? 'bg-amber-600 hover:bg-amber-500'
                  : 'bg-sky-600 hover:bg-sky-500'
            }`}
          >
            <Smartphone className="h-4 w-4" />
            <span>
              {pairing?.listenerRunning
                ? 'Mobile Companion: ON'
                : pairing?.allowMobileLanAccess
                  ? 'Retry Mobile Companion'
                  : 'Enable Mobile Companion'}
            </span>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => void loadPairing(undefined, true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-45"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {msg && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            msg.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
          }`}
        >
          {msg.text}
        </div>
      )}

      {hostNetworkProfile === 'Public' && (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-amber-500/45 bg-amber-950/35 px-4 py-3 text-xs text-amber-100"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <div className="font-semibold text-white">Windows Network Profile is Set to Public</div>
            <div className="mt-0.5 text-amber-200/90">
              Auto-start of LAN Companion access is blocked on Public Wi-Fi networks to prevent untrusted LAN exposure. Switch your home network to <strong>Private</strong> in Windows Settings for local phone pairing.
            </div>
          </div>
        </div>
      )}

      {pairing?.listenerError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-rose-500/45 bg-rose-950/35 px-4 py-3 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div>
            <div className="font-semibold text-white">Mobile Companion Listener Error</div>
            <div className="mt-0.5 text-rose-200/90">{pairing.listenerError}</div>
          </div>
        </div>
      )}

      {/* Status & Token Management Strip */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-[11px] text-slate-400">Paired Mobile Devices</div>
          <div className="mt-1 font-mono text-xl font-bold text-white tabular-nums">
            {pairedCount}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            {pairedCount > 0 ? 'Active read-only sessions' : 'No devices paired yet'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-[11px] text-slate-400">Node Identifier</div>
          <div className="mt-1 truncate font-mono text-sm font-semibold text-sky-300">
            {pairing?.nodeId || 'Loading…'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            {pairing?.label || 'ML-PoolOps Node'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-[11px] text-slate-400">Companion Bearer Token</div>
          <div
            className={`mt-1 truncate font-mono text-sm font-semibold ${
              pairing?.active ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {pairing?.active ? pairing.maskedToken : 'Revoked / Inactive'}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            Scoped read-only telemetry
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-xl border border-slate-800 bg-[#111827] p-4">
          <div className="text-[11px] text-slate-400">Token Controls</div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRotateToken()}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>Rotate Token</span>
            </button>
            <button
              type="button"
              disabled={busy || !pairing?.active}
              onClick={() => void handleRevokeToken()}
              className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-40"
            >
              Revoke
            </button>
          </div>
        </div>
      </section>

      {/* Main Pairing Card: QR Code + 6-Digit Code + Network Chips */}
      <section className="grid grid-cols-1 gap-6 rounded-xl border border-slate-800 bg-[#111827] p-5 lg:grid-cols-12">
        {/* Option 1: 1-Click QR Code */}
        <div className="flex flex-col items-center justify-center rounded-xl border border-slate-800 bg-[#0b1120] p-5 lg:col-span-4">
          {qrImageSrc ? (
            <img
              src={qrImageSrc}
              alt="Mintlayer AIO Pairing QR Code"
              className="h-52 w-52 rounded-xl bg-white p-2 shadow-lg"
            />
          ) : (
            <div className="flex h-52 w-52 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-700 p-4 text-center text-xs text-slate-400">
              <QrCode className="h-8 w-8 text-slate-500" />
              <span>
                {!pairing?.listenerRunning ? (
                  <>
                    Enable <strong>Mobile Companion</strong> above to generate an HTTPS pairing QR code.
                  </>
                ) : (
                  <>
                    Pairing QR expired. Click <strong>New 6-Digit Code</strong> to generate a fresh 3-minute HTTPS QR code.
                  </>
                )}
              </span>
            </div>
          )}
          <div className="mt-3 text-center text-xs font-semibold text-sky-300">
            Option 1: Scan QR in Mintlayer AIO
          </div>
          <div className="mt-0.5 text-center text-[11px] text-slate-400">
            Open Mintlayer AIO → Stake tab → Pair PoolOps Node → Scan QR
          </div>
        </div>

        {/* Option 2: 6-Digit Code + Network URL Selector */}
        <div className="space-y-4 lg:col-span-8">
          {/* 6-Digit Pairing Code */}
          <div className="rounded-xl border border-slate-800 bg-[#0b1120] p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-sm font-semibold text-emerald-300">
                  Option 2: 6-Digit Wi-Fi Pairing Code (No Camera Needed)
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  In Mintlayer AIO, tap Pair PoolOps Node → Wi-Fi Code → select this PC → enter the 6-digit PIN.
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleGeneratePairCode()}
                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
              >
                New 6-Digit Code
              </button>
            </div>

            {formattedCode ? (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-4 py-3">
                <span className="font-mono text-2xl font-bold tracking-[0.25em] text-emerald-300 tabular-nums">
                  {formattedCode}
                </span>
                <span className="font-mono text-xs font-medium text-emerald-200/90 tabular-nums">
                  Single-use · expires in {remainingSec}s
                </span>
              </div>
            ) : (
              <div className="mt-3 rounded-lg border border-slate-800 bg-[#111827] px-4 py-3 text-xs text-slate-400">
                Click <strong className="text-slate-200">New 6-Digit Code</strong> to generate a 3-minute single-use pairing PIN.
              </div>
            )}
          </div>

          {/* Network URL Chips (LAN / Private / CGNAT from os.networkInterfaces) */}
          <div className="space-y-3 rounded-xl border border-slate-800 bg-[#0b1120] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-white">
                Network Address Embedded in QR &amp; Deep Link
              </div>
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>HUD stays 127.0.0.1 only</span>
              </span>
            </div>

            {pairing && pairing.detectedBaseUrls.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {pairing.detectedBaseUrls.map((cand) => {
                  const selected = companionBaseUrl.trim() === cand.url;
                  return (
                    <button
                      key={cand.url}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setCompanionBaseUrl(cand.url);
                        void loadPairing(cand.url);
                      }}
                      className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors ${
                        selected
                          ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                          : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-sky-500/50'
                      }`}
                    >
                      {cand.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={companionBaseUrl}
                onChange={(e) => setCompanionBaseUrl(e.target.value)}
                placeholder="https://192.168.x.y:3001 or private tunnel address"
                className="min-w-[220px] flex-1 rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void loadPairing(companionBaseUrl)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:border-sky-500/60 disabled:opacity-45"
              >
                Update QR
              </button>
              {hasLiveHttpsQr && pairing?.pairingUri && (
                <button
                  type="button"
                  onClick={() =>
                    void copyText('pair-uri', pairing.pairingUri || '', true, allowPhoneLinkClipboardSync)
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500"
                >
                  {copiedKey === 'pair-uri' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{copiedKey === 'pair-uri' ? 'URI Copied (30s)' : 'Copy Pairing URI'}</span>
                </button>
              )}
            </div>

            {hasLiveHttpsQr && pairing?.pairingUri && (
              <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-slate-300">
                <input
                  type="checkbox"
                  checked={allowPhoneLinkClipboardSync}
                  onChange={(e) => setAllowPhoneLinkClipboardSync(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-amber-500"
                />
                <span>
                  Allow <strong>Windows Phone Link</strong> cross-device clipboard sync when copying Pairing URI{' '}
                  <span className="text-slate-400">(still auto-clears in 30s)</span>
                </span>
              </label>
            )}

            {pairing?.certFingerprintSha256 && (
              <div className="rounded-lg border border-sky-500/30 bg-sky-950/20 px-3 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-sky-300">
                    TLS Certificate SHA-256 Pin
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRegenerateTlsCert()}
                      className="rounded border border-slate-600 bg-slate-800/80 px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-45"
                    >
                      Refresh TLS Cert
                    </button>
                    <button
                      type="button"
                      onClick={() => void copyText('cert-fp', pairing.certFingerprintSha256 || '', false)}
                      className="rounded border border-sky-500/40 bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25"
                    >
                      {copiedKey === 'cert-fp' ? 'TLS Pin Copied!' : 'Copy TLS Pin'}
                    </button>
                  </div>
                </div>
                <div className="mt-1 break-all font-mono text-[11px] text-slate-200 select-all">
                  {pairing.certFingerprintSha256}
                </div>
              </div>
            )}

            <p className="text-[11px] leading-relaxed text-slate-400">
              <strong className="text-slate-300">Home Wi-Fi tip:</strong> Keep your Windows network profile set to{' '}
              <strong className="text-slate-200">Private</strong> in Windows Settings so Windows Firewall permits local phone pairing on your home LAN.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
