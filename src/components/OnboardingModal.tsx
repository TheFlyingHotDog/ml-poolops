import { ArrowRight, CheckCircle2, KeyRound, ShieldCheck, Wallet, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { readClipboardSafe } from '../lib/clipboard';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import { validateMintlayerAddress } from '../shared/bech32';
import type { OrchestratorState } from '../shared/types';

export type HudTabId =
  | 'command'
  | 'topology'
  | 'optimizer'
  | 'oversaturation'
  | 'vault'
  | 'protection'
  | 'audit'
  | 'guide';

interface OnboardingModalProps {
  open: boolean;
  state: OrchestratorState;
  onClose: () => void;
  onNavigateTab: (tab: HudTabId) => void;
  onStateChange: (next: OrchestratorState) => void;
}

const STEPS: Array<{
  num: number;
  title: string;
  subtitle: string;
  body: string;
  checklistKey: keyof OrchestratorState['onboardingChecklist'] | null;
  targetTab: HudTabId;
  actionLabel: string;
}> = [
  {
    num: 1,
    title: 'Welcome — Start Safely in Simulation Mode (Zero Personal Data)',
    subtitle: 'Fresh installs ship completely blank so every user starts clean on their own PC',
    body: 'ML-PoolOps launches in Simulation Mode by default using virtual simML and clearly labeled fictional demo placeholders. All personal wallet addresses, encrypted .mlvault keys, and RPC cookies stay isolated inside %LOCALAPPDATA%\\ML-PoolOps\\user-data\\—never inside the app folder.',
    checklistKey: 'simulatedTestRunDone',
    targetTab: 'topology',
    actionLabel: 'Explore 3D Fleet Simulation',
  },
  {
    num: 2,
    title: 'Back Up Simulation Vault & Create Your Live PC Hot Wallet',
    subtitle: 'Practice .mlvault backup drills here, then create your real wallet-rpc-daemon hot wallet for Mainnet',
    body: 'In Simulation Mode, export an encrypted .mlvault backup and pass the 2-Word Spot-Check Gate. When ready for Mainnet, create or recover your real PC Hot Staking Wallet inside local wallet-rpc-daemon (with anytime password-gated Reveal Recovery Seed access, SHA-256 verified Copy, and Offline .txt Export).',
    checklistKey: 'keyBackupAndSpotCheckDone',
    targetTab: 'vault',
    actionLabel: 'Open Wallets & Hot Wallet Manager',
  },
  {
    num: 3,
    title: 'Bind Your Mintlayer AIO Main Wallet & Cold Decommission Vault',
    subtitle: 'Streamlined 2-tier mobile custody — ships blank on fresh install',
    body: 'Paste your Mintlayer AIO Main Wallet mtc1... address (harvested rewards arrive directly with zero extra sweep fees) and your isolated Cold Decommission Vault mtc1... address (protects 40,000+ ML pool pledges and signs decommission QR requests directly in Mintlayer AIO).',
    checklistKey: 'walletsConfiguredDone',
    targetTab: 'vault',
    actionLabel: 'Open Wallets & Keys Vault',
  },
  {
    num: 4,
    title: 'Complete Windows 11 Watchdog & 1-Minute VPN Checkup',
    subtitle: 'Prevent missed blocks from overnight Windows updates or VPN reconnects (works with any VPN)',
    body: 'Enable Auto-Resume After Windows Update / Reboot, Keep PC Awake While Staking, and VPN Drop Guard (strict 127.0.0.1 loopback binding for any VPN client), then complete the 3-step VPN Checkup Card and run a Simulation Mode recovery drill. ML-PoolOps also monitors Mintlayer Core and ML-PoolOps GitHub Releases — community app updates and breaking Core minor, major, or hard-fork upgrades always require your review and a verified download from github.com/TheFlyingHotDog/ml-poolops/releases.',
    checklistKey: 'pcAndVpnCheckupDone',
    targetTab: 'protection',
    actionLabel: 'Open PC & VPN Protection',
  },
  {
    num: 5,
    title: 'Optional: Pair Mintlayer AIO on Your Phone (QR or 6-Digit Code)',
    subtitle: 'Monitor your node, pools, and instant alerts from Android with zero router port-forwarding',
    body: 'Open Wallets & Keys Vault and click Enable Mobile Companion (starts instantly with zero restart while keeping your desktop HUD & vault strictly on 127.0.0.1). Scan the live QR code with Mintlayer AIO (Stake tab → Pair PoolOps Node → Scan QR), OR use Home Wi-Fi Auto-Discovery with the single-use 6-digit code. For away-from-home monitoring over cellular, pick your Tailscale address chip before scanning.',
    checklistKey: null,
    targetTab: 'vault',
    actionLabel: 'Open Mobile Companion Pairing',
  },
];

export function OnboardingModal({
  open,
  state,
  onClose,
  onNavigateTab,
  onStateChange,
}: OnboardingModalProps) {
  const [stepIndex, setStepIndex] = useState(0);
  const [mainAddr, setMainAddr] = useState(state.vault.mainWalletDepositAddress);
  const [coldAddr, setColdAddr] = useState(state.vault.coldDecommissionAddress);
  const [pastedField, setPastedField] = useState<'main' | 'cold' | null>(null);
  const [addrStatus, setAddrStatus] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [savingAddrs, setSavingAddrs] = useState(false);
  const [generatingKeys, setGeneratingKeys] = useState(false);
  const [confirmFreshKeys, setConfirmFreshKeys] = useState(false);
  const [keysStatus, setKeysStatus] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setMainAddr(state.vault.mainWalletDepositAddress);
    setColdAddr(state.vault.coldDecommissionAddress);
  }, [state.vault.mainWalletDepositAddress, state.vault.coldDecommissionAddress]);

  if (!open) return null;

  const step = STEPS[stepIndex];
  const isDone = step.checklistKey ? state.onboardingChecklist[step.checklistKey] : false;
  const mainTrimmed = mainAddr.trim();
  const coldTrimmed = coldAddr.trim();
  const mainValid = validateMintlayerAddress(mainAddr, (state.mode === 'mainnet' ? ['mtc'] : ['mtc', 'tmt']));
  const coldValid = validateMintlayerAddress(coldAddr, (state.mode === 'mainnet' ? ['mtc'] : ['mtc', 'tmt']));
  const daemonHotAddressSet = new Set(
    [
      ...(state.liveDaemonWallet.accountAddresses || []),
      state.liveDaemonWallet.primaryDepositAddress || '',
      state.liveDaemonWallet.delegationOwnerAddress || '',
    ]
      .map((a) => a.trim().toLowerCase())
      .filter(Boolean)
  );
  const addressesMatchEachOther =
    Boolean(mainTrimmed) &&
    Boolean(coldTrimmed) &&
    mainTrimmed.toLowerCase() === coldTrimmed.toLowerCase();
  const coldMatchesHotDaemon =
    Boolean(coldTrimmed) && daemonHotAddressSet.has(coldTrimmed.toLowerCase());
  const custodySeparationError = addressesMatchEachOther
    ? 'Main Wallet and Cold Decommission Address must be distinct addresses — never reuse one address for both roles.'
    : coldMatchesHotDaemon
      ? 'Cold Decommission Address cannot be a PC hot wallet-rpc-daemon address. Use an isolated external Cold Decommission Vault address.'
      : null;

  const handlePasteAddress = async (field: 'main' | 'cold') => {
    try {
      const res = await readClipboardSafe('address');
      if (!res.ok) {
        if (res.reason) {
          setAddrStatus({ type: 'err', text: res.reason });
        }
        return;
      }
      if (field === 'main') {
        setMainAddr(res.value);
      } else {
        setColdAddr(res.value);
      }
      setAddrStatus(null);
      setPastedField(field);
      window.setTimeout(() => setPastedField((prev) => (prev === field ? null : prev)), 2000);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleSaveWizardAddresses = async () => {
    setAddrStatus(null);
    if (custodySeparationError) {
      setAddrStatus({ type: 'err', text: custodySeparationError });
      return;
    }
    setSavingAddrs(true);
    try {
      const next = await api.updateAddresses(mainAddr, coldAddr);
      onStateChange(next);
      setAddrStatus({
        type: 'ok',
        text: `Saved & validated to ${next.storageIsolation.windowsDisplayPath}`,
      });
    } catch (err) {
      setAddrStatus({
        type: 'err',
        text: err instanceof Error ? err.message : 'Invalid Bech32m address.',
      });
    } finally {
      setSavingAddrs(false);
    }
  };

  const handleGenerateFreshKeys = async () => {
    if (state.mode === 'mainnet') {
      setKeysStatus({
        type: 'err',
        text: 'Local simulation .mlvault key regeneration is disabled in Live Mainnet mode.',
      });
      setConfirmFreshKeys(false);
      return;
    }
    setGeneratingKeys(true);
    setKeysStatus(null);
    try {
      const next = await api.generateFreshLocalVault();
      onStateChange(next);
      setConfirmFreshKeys(false);
      setKeysStatus({
        type: 'ok',
        text: `Generated fresh local keys (Checksum ${next.vault.vaultChecksumSha256.slice(0, 12).toUpperCase()}…). Export a new .mlvault backup before enabling Mainnet.`,
      });
    } catch (err) {
      setKeysStatus({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to generate fresh local vault keys.',
      });
    } finally {
      setGeneratingKeys(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-xl rounded-xl border border-slate-700 bg-[#111827] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="text-xs font-medium text-slate-400">
            First-Time User Setup Wizard · Step {step.num} of {STEPS.length}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup wizard"
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper dots */}
        <div className="grid grid-cols-5 gap-2 px-6 pt-4">
          {STEPS.map((s, idx) => (
            <button
              key={s.num}
              type="button"
              onClick={() => setStepIndex(idx)}
              className={`h-1.5 rounded-full transition-colors ${
                idx === stepIndex
                  ? 'bg-emerald-500'
                  : s.checklistKey && state.onboardingChecklist[s.checklistKey]
                    ? 'bg-emerald-500/40'
                    : 'bg-slate-800'
              }`}
              aria-label={`Step ${s.num}`}
            />
          ))}
        </div>

        {/* Body */}
        <div className="space-y-3.5 px-6 py-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-xl font-semibold text-white">{step.title}</h2>
            {isDone && (
              <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-emerald-400">
                <CheckCircle2 className="h-4 w-4" />
                <span>Complete</span>
              </span>
            )}
          </div>
          <p className="text-xs font-medium text-sky-300">{step.subtitle}</p>
          <p className="text-sm leading-relaxed text-slate-300">{step.body}</p>

          {/* Interactive Local Key Generation inside Step 2 */}
          {step.num === 2 && (
            <div className="space-y-2.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-slate-200">
                  <ShieldCheck className="h-4 w-4 text-emerald-400" />
                  <span>
                    Local Vault Checksum:{' '}
                    <strong className="font-mono text-emerald-300">
                      {state.vault.vaultChecksumSha256.slice(0, 12).toUpperCase()}…
                    </strong>
                  </span>
                </div>
                {!confirmFreshKeys ? (
                  <button
                    type="button"
                    onClick={() => setConfirmFreshKeys(true)}
                    disabled={generatingKeys || state.mode === 'mainnet'}
                    title={
                      state.mode === 'mainnet'
                        ? 'Disabled in Live Mainnet mode'
                        : 'Overwrite local simulation .mlvault keys with fresh entropy'
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>{generatingKeys ? 'Generating…' : 'Generate Fresh Local Keys'}</span>
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleGenerateFreshKeys()}
                      disabled={generatingKeys}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                    >
                      <KeyRound className="h-3.5 w-3.5" />
                      <span>{generatingKeys ? 'Generating…' : 'Confirm Overwrite Local Keys'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={generatingKeys}
                      onClick={() => setConfirmFreshKeys(false)}
                      className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
              {confirmFreshKeys && (
                <div className="rounded-md border border-amber-500/40 bg-amber-950/30 px-2.5 py-1.5 text-[11px] text-amber-200">
                  Overwriting the local simulation vault replaces unexported <code>.mlvault</code> keys and resets your 2-word spot-check gate. Live <code>wallet-rpc-daemon</code> hot keys are not affected.
                </div>
              )}
              {keysStatus && (
                <div
                  className={
                    keysStatus.type === 'ok'
                      ? 'text-emerald-300'
                      : 'rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-rose-300'
                  }
                >
                  {keysStatus.text}
                </div>
              )}
              <div className="text-[11px] text-slate-400">
                Stored privately in{' '}
                <span className="font-mono text-slate-300">
                  {state.storageIsolation.windowsDisplayPath}
                </span>
                — never inside the application directory.
              </div>
            </div>
          )}

          {/* Interactive Wallet Address Setup inside Step 3 */}
          {step.num === 3 && (
            <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs">
              <div className="flex items-center gap-2 text-slate-200">
                <Wallet className="h-4 w-4 text-sky-400" />
                <span className="font-semibold">
                  Configure Your Personal Addresses (Optional in Simulation Mode)
                </span>
              </div>

              <div>
                <label className="mb-1 flex items-center justify-between text-[11px] text-slate-300">
                  <span>Main Wallet Deposit Address (mtc1…)</span>
                  <span
                    className={`font-mono ${
                      !mainTrimmed
                        ? 'text-amber-400'
                        : mainValid.valid
                          ? mainValid.hrp === 'tmt'
                            ? 'text-amber-300'
                            : 'text-emerald-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {!mainTrimmed
                      ? 'Blank (Simulation Demo Only)'
                      : mainValid.valid
                        ? mainValid.hrp === 'tmt'
                          ? 'Valid Testnet (tmt1) — Mainnet requires mtc1…'
                          : 'Valid Mainnet (mtc1)'
                        : 'Invalid Checksum'}
                  </span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={mainAddr}
                    onChange={(e) => setMainAddr(e.target.value)}
                    placeholder="Paste your own Mintlayer Mainnet address (mtc1...)"
                    className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePasteAddress('main')}
                    className={`shrink-0 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                      pastedField === 'main'
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-sky-500/60 hover:text-white'
                    }`}
                  >
                    {pastedField === 'main' ? 'Pasted!' : 'Paste'}
                  </button>
                </div>
                {mainTrimmed && mainValid.valid && (
                  <p className="mt-1 font-mono text-[10px] text-slate-400">
                    Verify prefix &amp; suffix:{' '}
                    <span className="text-emerald-300">{formatAddressPreviewEnds(mainTrimmed)}</span>
                  </p>
                )}
              </div>

              <div>
                <label className="mb-1 flex items-center justify-between text-[11px] text-slate-300">
                  <span>Cold Decommission Address (mtc1…)</span>
                  <span
                    className={`font-mono ${
                      !coldTrimmed
                        ? 'text-amber-400'
                        : custodySeparationError
                          ? 'text-rose-400'
                          : coldValid.valid
                            ? coldValid.hrp === 'tmt'
                              ? 'text-amber-300'
                              : 'text-emerald-400'
                            : 'text-rose-400'
                    }`}
                  >
                    {!coldTrimmed
                      ? 'Blank (Simulation Demo Only)'
                      : custodySeparationError
                        ? 'Custody Conflict'
                        : coldValid.valid
                          ? coldValid.hrp === 'tmt'
                            ? 'Valid Testnet (tmt1) — Mainnet requires mtc1…'
                            : 'Valid Mainnet (mtc1)'
                          : 'Invalid Checksum'}
                  </span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={coldAddr}
                    onChange={(e) => setColdAddr(e.target.value)}
                    placeholder="Paste your hardware / cold wallet address (mtc1...)"
                    className="w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-xs text-amber-200 focus:border-amber-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePasteAddress('cold')}
                    className={`shrink-0 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
                      pastedField === 'cold'
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-amber-500/60 hover:text-white'
                    }`}
                  >
                    {pastedField === 'cold' ? 'Pasted!' : 'Paste'}
                  </button>
                </div>
                {coldTrimmed && coldValid.valid && (
                  <p className="mt-1 font-mono text-[10px] text-slate-400">
                    Verify prefix &amp; suffix:{' '}
                    <span className="text-amber-300">{formatAddressPreviewEnds(coldTrimmed)}</span>
                  </p>
                )}
              </div>

              {custodySeparationError && (
                <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
                  {custodySeparationError}
                </div>
              )}

              {addrStatus && (
                <div
                  className={`rounded-md border px-2.5 py-1.5 text-[11px] ${
                    addrStatus.type === 'ok'
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                      : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                  }`}
                >
                  {addrStatus.text}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-slate-400">
                  Leave blank to stay in safe Simulation Demo Mode.
                </span>
                <button
                  type="button"
                  disabled={!mainValid.valid || !coldValid.valid || Boolean(custodySeparationError) || savingAddrs}
                  onClick={handleSaveWizardAddresses}
                  className="rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap hover:bg-sky-500 disabled:opacity-40"
                >
                  {savingAddrs ? 'Saving…' : 'Save My Addresses'}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 px-6 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onNavigateTab(step.targetTab);
                onClose();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3.5 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/20"
            >
              <span>{step.actionLabel}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                onNavigateTab('guide');
                onClose();
              }}
              className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20"
            >
              Open Full User Guide
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={stepIndex === 0}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
            >
              Back
            </button>
            {stepIndex < STEPS.length - 1 ? (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.min(STEPS.length - 1, i + 1))}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Next Step
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Finish Setup Guide
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
