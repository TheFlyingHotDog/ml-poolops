import { ArrowRight, CheckCircle2, ShieldCheck, Wallet, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { readClipboardSafe } from '../lib/clipboard';
import { validateMintlayerAddress } from '../shared/bech32';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import type { HudTabId, OrchestratorState } from '../shared/types';

export type { HudTabId };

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
    title: 'Install & Start Mintlayer Core (1-Click)',
    subtitle: 'ML-PoolOps manages your local Mainnet node & wallet automatically on 127.0.0.1',
    body: 'Click Install & Start Mintlayer Core from Overview or System & Settings to automatically download, SHA-256 verify, and run the official Mintlayer node-daemon and wallet-rpc-daemon locally — or connect to daemons you already run on 127.0.0.1.',
    checklistKey: 'daemonConnectedDone',
    targetTab: 'system',
    actionLabel: 'Open System & Settings',
  },
  {
    num: 2,
    title: 'PC Hot Wallet & Main / Cold mtc1… Addresses',
    subtitle: 'Strict Hot / Main / Cold custody separation — ships blank on fresh install',
    body: 'Create or unlock your local wallet-rpc-daemon PC Hot Wallet (signs blocks and self-delegations), then configure two separate Mintlayer AIO addresses below: your Main Wallet (for harvested rewards) and your Cold Decommission Vault (the only key that can decommission pools).',
    checklistKey: 'walletsConfiguredDone',
    targetTab: 'wallets',
    actionLabel: 'Open Wallets & Vault',
  },
  {
    num: 3,
    title: 'Windows 11 Uptime & Silent PoS Health Checks',
    subtitle: 'Prevent missed blocks from PC sleep, clock drift, or low disk space',
    body: 'Keep Auto-Start at Sign-In, Keep PC Awake While Staking, and Minimize to System Tray enabled in System & Settings. Silent background checks continuously watch clock drift (<1.5s), P2P peers (>=4), SSD free space, and strict 127.0.0.1 loopback RPC.',
    checklistKey: 'pcWatchdogDone',
    targetTab: 'system',
    actionLabel: 'Review Uptime & Health',
  },
  {
    num: 4,
    title: 'Optional: Pair Mintlayer AIO Mobile Companion',
    subtitle: 'Monitor your node and sign Cold Decommission requests from your phone',
    body: 'Open the Mobile Companion tab and enable the local Companion listener (desktop HUD and hot keys remain strictly on 127.0.0.1). Scan the QR code or enter the 6-digit Wi-Fi pairing code inside Mintlayer AIO.',
    checklistKey: 'companionPairedDone',
    targetTab: 'companion',
    actionLabel: 'Open Mobile Companion',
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

  useEffect(() => {
    setMainAddr(state.vault.mainWalletDepositAddress);
    setColdAddr(state.vault.coldDecommissionAddress);
  }, [state.vault.mainWalletDepositAddress, state.vault.coldDecommissionAddress]);

  if (!open) return null;

  const step = STEPS[stepIndex];
  const isDone = step.checklistKey ? Boolean(state.onboardingChecklist[step.checklistKey]) : false;
  const mainTrimmed = mainAddr.trim();
  const coldTrimmed = coldAddr.trim();
  const mainValid = validateMintlayerAddress(mainAddr, ['mtc']);
  const coldValid = validateMintlayerAddress(coldAddr, ['mtc']);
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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-xl rounded-xl border border-slate-700 bg-[#111827] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="text-xs font-medium text-slate-400">
            Quick Setup Guide · Step {step.num} of {STEPS.length}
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
        <div className="grid grid-cols-4 gap-2 px-6 pt-4">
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

          {/* Local Storage Summary inside Step 1 */}
          {step.num === 1 && (
            <div className="space-y-1.5 rounded-lg border border-slate-800 bg-[#0b1120] p-3.5 text-xs">
              <div className="flex items-center gap-2 text-slate-200">
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
                <span>
                  Local data isolated in{' '}
                  <span className="font-mono text-sky-300">
                    {state.storageIsolation.windowsDisplayPath}
                  </span>
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Node Daemon: {state.dashboardTelemetry.nodeHealth.nodeDaemonReachable ? 'Online' : 'Offline'} · Wallet Daemon:{' '}
                {state.liveDaemonWallet.daemonReachable ? 'Online' : 'Offline'}
              </p>
            </div>
          )}

          {/* Interactive Main/Cold Address Setup inside Step 2 */}
          {step.num === 2 && (
            <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0b1120] p-4 text-xs">
              <div className="flex items-center gap-2 text-slate-200">
                <Wallet className="h-4 w-4 text-sky-400" />
                <span className="font-semibold">Configure Your Main &amp; Cold Addresses</span>
              </div>

              <div>
                <label className="mb-1 flex items-center justify-between text-[11px] text-slate-300">
                  <span>Main Wallet Deposit Address (mtc1…)</span>
                  <span
                    className={`font-mono ${
                      !mainTrimmed
                        ? 'text-amber-400'
                        : mainValid.valid
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {!mainTrimmed
                      ? 'Blank'
                      : mainValid.valid
                        ? 'Valid Mainnet (mtc1)'
                        : 'Invalid Mainnet Address (mtc1…)'}
                  </span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={mainAddr}
                    onChange={(e) => setMainAddr(e.target.value)}
                    placeholder="Paste your Mintlayer Mainnet address (mtc1...)"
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
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                    }`}
                  >
                    {!coldTrimmed
                      ? 'Blank'
                      : custodySeparationError
                        ? 'Custody Conflict'
                        : coldValid.valid
                          ? 'Valid Mainnet (mtc1)'
                          : 'Invalid Mainnet Address (mtc1…)'}
                  </span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={coldAddr}
                    onChange={(e) => setColdAddr(e.target.value)}
                    placeholder="Paste your cold / hardware vault address (mtc1...)"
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

              <div className="flex items-center justify-end pt-1">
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
