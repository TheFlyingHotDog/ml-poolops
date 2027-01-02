import {
  ArrowRight,
  BookOpen,
  Compass,
  Layers,
  Rocket,
  ShieldCheck,
  SlidersHorizontal,
  TrendingUp,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatAddressPreviewEnds } from '../shared/clipboardSecurity';
import {
  buildLaunchReadyBreakdown,
  buildManualDeployBreakdown,
  compareLaunchVsManualDeploy,
  computeAutoFillCapMlClient,
  type OperatorGuideTopic,
} from '../shared/overviewClarity';
import type { HudTabId, OrchestratorState } from '../shared/types';

export interface OperatorGuideModalProps {
  open: boolean;
  state: OrchestratorState;
  initialTopic?: OperatorGuideTopic | 'all';
  onClose: () => void;
  onNavigateTab?: (tab: HudTabId) => void;
  onOpenSetupWizard?: () => void;
}

const GUIDE_TOPICS: Array<{
  id: OperatorGuideTopic | 'all';
  label: string;
  shortLabel: string;
}> = [
  { id: 'all', label: 'All Topics', shortLabel: 'All' },
  { id: 'strategies', label: 'Sweep vs. Grow Fleet', shortLabel: 'Strategies' },
  { id: 'launch-vs-deploy', label: 'Launch Ready vs. Deploy', shortLabel: 'Launch vs. Deploy' },
  { id: 'thresholds-vs-defaults', label: 'Thresholds vs. Defaults', shortLabel: 'Thresholds & Defaults' },
  { id: 'compounding-vs-harvest', label: 'Compounding vs. Harvest', shortLabel: 'Rewards & Margin' },
  { id: 'cold-safety', label: 'Cold Decommission Safety', shortLabel: 'Custody & Safety' },
];

export function OperatorGuideModal({
  open,
  state,
  initialTopic = 'all',
  onClose,
  onNavigateTab,
  onOpenSetupWizard,
}: OperatorGuideModalProps) {
  const [selectedTopic, setSelectedTopic] = useState<OperatorGuideTopic | 'all'>(initialTopic);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef<boolean>(false);

  useEffect(() => {
    if (open) {
      setSelectedTopic(initialTopic);
    }
  }, [open, initialTopic]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    if (!dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }
  }, [open]);

  if (!open) return null;

  const rs = state.rewardStrategy;
  const cfg = state.globalConfig;
  const launchBreakdown = buildLaunchReadyBreakdown(state);
  const manualBreakdown = buildManualDeployBreakdown(state);
  const comparison = compareLaunchVsManualDeploy(state);
  const launchMinFloorMl =
    launchBreakdown.pledgePerPoolMl + launchBreakdown.feeBufferPerPoolMl;
  const coldPreview = state.vault.coldDecommissionAddress.trim()
    ? formatAddressPreviewEnds(state.vault.coldDecommissionAddress)
    : 'Not configured yet';
  const mainPreview = state.vault.mainWalletDepositAddress.trim()
    ? formatAddressPreviewEnds(state.vault.mainWalletDepositAddress)
    : 'Not configured yet';

  const showSection = (topic: OperatorGuideTopic) =>
    selectedTopic === 'all' || selectedTopic === topic;

  const isPointerOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const el = dialogRef.current;
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    );
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="operator-guide-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        onClose();
      }}
      onPointerDown={(e) => {
        pressedOutsideRef.current = e.button === 0 && isPointerOutsideDialog(e);
      }}
      onPointerUp={(e) => {
        if (e.button === 0 && pressedOutsideRef.current && isPointerOutsideDialog(e)) {
          pressedOutsideRef.current = false;
          onClose();
        } else {
          pressedOutsideRef.current = false;
        }
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-4xl rounded-xl border border-slate-700 bg-[#111827] p-0 text-slate-100 shadow-2xl"
    >
      <div className="flex max-h-[88vh] flex-col">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-sky-500/35 bg-sky-500/15 text-sky-300">
              <BookOpen className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h1
                id="operator-guide-title"
                className="font-display text-lg font-semibold text-white"
              >
                ML-PoolOps Operator Guide &amp; Quick Reference
              </h1>
              <p className="mt-0.5 text-xs text-slate-400">
                Plain-English guide to Mainnet reward strategies, pool launches, thresholds, defaults, and custody safety.
              </p>
            </div>
          </div>
          <button
            type="button"
            autoFocus
            onClick={onClose}
            aria-label="Close Operator Guide"
            className="rounded-lg border border-slate-700 bg-slate-800/80 p-1.5 text-slate-300 hover:bg-slate-700 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Topic Filter Pills */}
        <nav
          aria-label="Operator Guide topics"
          className="flex flex-wrap gap-1.5 border-b border-slate-800 bg-[#0b1120] px-6 py-2.5"
        >
          {GUIDE_TOPICS.map((topic) => {
            const active = selectedTopic === topic.id;
            return (
              <button
                key={topic.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedTopic(topic.id)}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                  active
                    ? 'border-sky-500/70 bg-sky-500/20 text-sky-200'
                    : 'border-slate-800 bg-[#111827] text-slate-400 hover:border-slate-700 hover:text-slate-200'
                }`}
              >
                {topic.label}
              </button>
            );
          })}
        </nav>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs leading-relaxed text-slate-300">
          {/* 1. Sweep vs. Compound & Auto-Grow */}
          {showSection('strategies') && (
            <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0b1120] p-4">
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-semibold text-white">
                  1. Sweep to Main Wallet vs. Compound &amp; Grow Fleet
                </h2>
              </div>
              <p className="text-slate-300">
                You can switch strategies at any time without restarting or interrupting your active staking pools.
                Both strategies preserve your locked pool pledges. Inside <strong className="text-white">Compound &amp; Grow Fleet</strong>,
                two independent toggle switches let you opt in to <strong className="text-violet-300">Auto-Fill Existing Pools</strong> and{' '}
                <strong className="text-amber-300">Auto-Launch New Pools</strong> — safe <strong className="text-white">Notify &amp; Hold</strong>{' '}
                remains the default until you explicitly confirm Auto-Launch.
              </p>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-lg border border-sky-500/30 bg-sky-950/20 p-3">
                  <div className="font-semibold text-sky-300">Sweep to Main Wallet (Take Profit)</div>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4 text-slate-300">
                    <li>
                      When Autopilot is ON, harvested delegation rewards at or above your{' '}
                      <span className="font-mono text-white">Sweep Threshold ({rs.sweepThresholdMl} ML)</span>{' '}
                      route straight to your Main Wallet (<span className="font-mono text-sky-300">{mainPreview}</span>).
                    </li>
                    <li>
                      Switching to Sweep never drains your existing PC hot wallet balance automatically, and
                      automatically turns off <strong className="text-white">Auto-Launch New Pools</strong>.
                    </li>
                  </ul>
                </div>
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/20 p-3">
                  <div className="font-semibold text-emerald-300">Compound &amp; Grow Fleet (Fill &amp; Build Pools)</div>
                  <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-slate-300">
                    <li>
                      <strong className="text-violet-300">Auto-Fill Existing Pools</strong> toggle:{' '}
                      <em>OFF</em> collects harvested rewards (&gt;= <span className="font-mono text-white">{rs.harvestThresholdMl.toLocaleString()} ML</span>)
                      directly in PC Staging Wallet toward <span className="font-mono text-white">{rs.customLaunchThresholdMl.toLocaleString()} ML</span>.{' '}
                      <em>ON</em> leaves unfilled target pool rewards compounding in-place (zero 10-day lockup and zero fees)
                      and auto-stakes spendable Staging ML via <span className="font-mono text-slate-200">delegation_stake</span>{' '}
                      up to your target saturation cap ({rs.autoFillTargetSaturationPct}% /{' '}
                      <span className="font-mono text-white">~{rs.autoFillTargetCapMl.toLocaleString()} ML</span>) before launching the next pool.
                    </li>
                    <li>
                      <strong className="text-amber-300">Auto-Launch New Pools</strong> toggle:{' '}
                      <em>OFF</em> (<strong className="text-white">Notify &amp; Hold</strong>, safe default) unlocks the green{' '}
                      <strong className="text-emerald-300">Launch Ready Pool</strong> button for manual confirmation.{' '}
                      <em>ON</em> (explicit Mainnet confirmation required) automatically creates 1 pool at a time up to{' '}
                      <span className="font-mono text-white">Max Pool Cap ({rs.maxPoolCap})</span> when Autopilot is ON,
                      then auto-falls back to Sweep once capped.
                    </li>
                    <li>
                      <strong className="text-cyan-300">Auto-Trim Excess Self-Delegation Above Cap</strong> (opt-in):{' '}
                      When enabled, detects any active pool whose total stake exceeds your target saturation cap ({rs.autoFillTargetSaturationPct}% /{' '}
                      <span className="font-mono text-white">~{computeAutoFillCapMlClient(rs.autoFillTargetSaturationPct).toLocaleString()} ML</span>) by at
                      least <span className="font-mono text-white">{rs.autoTrimThresholdMl.toLocaleString()} ML</span> and
                      automatically runs <span className="font-mono text-slate-200">delegation_withdraw</span> from your
                      self-delegation balance to PC Staging Wallet (7,200-block maturity lock) — keeping the pool active
                      and pinned right at cap while feeding your next pool automatically.
                    </li>
                  </ul>
                </div>
              </div>
            </section>
          )}

          {/* 2. Launch Ready Pool vs. Deploy Mainnet Pool */}
          {showSection('launch-vs-deploy') && (
            <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0b1120] p-4">
              <div className="flex items-center gap-2">
                <Rocket className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-semibold text-white">
                  2. Launch Ready Pool vs. Deploy Mainnet Pool
                </h2>
              </div>
              <p className="text-slate-300">
                Both buttons broadcast a confirmed Mainnet <span className="font-mono text-slate-200">staking_create_pool</span>{' '}
                transaction (plus optional self-delegation), but they serve different workflows and can deploy different stake sizes:
              </p>

              <div className="overflow-x-auto rounded-lg border border-slate-800">
                <table className="w-full border-collapse text-left text-[11px]">
                  <caption className="sr-only">
                    Comparison between Launch Ready Pool and Deploy Mainnet Pool
                  </caption>
                  <thead>
                    <tr className="border-b border-slate-800 bg-[#111827] text-slate-300">
                      <th scope="col" className="px-3 py-2 font-semibold">Aspect</th>
                      <th scope="col" className="px-3 py-2 font-semibold text-emerald-300">
                        Launch Ready Pool
                      </th>
                      <th scope="col" className="px-3 py-2 font-semibold text-sky-300">
                        Deploy Mainnet Pool
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 text-slate-300">
                    <tr>
                      <th scope="row" className="px-3 py-2 font-medium text-slate-200">When visible</th>
                      <td className="px-3 py-2">
                        In <strong className="text-white">Compound &amp; Grow Fleet</strong> (with{' '}
                        <strong className="text-white">Auto-Fill Existing Pools</strong> OFF, or once target pool(s) reach
                        your saturation cap when ON) — when Staging Vault reserve meets{' '}
                        <span className="font-mono">New Pool Launch Threshold</span> and active pools &lt; Max Pool Cap.
                        Stays visible even when <strong className="text-white">Auto-Launch New Pools</strong> is ON so you can
                        trigger a manual launch immediately anytime.
                      </td>
                      <td className="px-3 py-2">
                        <strong className="text-white">Always available</strong> in Active Staking Pools, regardless of
                        Reward Strategy mode, reserve progress, or Auto-Grow cap.
                      </td>
                    </tr>
                    <tr>
                      <th scope="row" className="px-3 py-2 font-medium text-slate-200">Operator Pledge</th>
                      <td className="px-3 py-2 font-mono text-white">
                        Fixed 40,000 ML (protocol minimum)
                      </td>
                      <td className="px-3 py-2 font-mono text-white">
                        Saved Default Pledge ({manualBreakdown.pledgePerPoolMl.toLocaleString()} ML)
                      </td>
                    </tr>
                    <tr>
                      <th scope="row" className="px-3 py-2 font-medium text-slate-200">Self-Delegation</th>
                      <td className="px-3 py-2 font-mono text-emerald-300">
                        Threshold − {launchMinFloorMl.toLocaleString()} ML ({launchBreakdown.selfDelegationPerPoolMl.toLocaleString()} ML)
                      </td>
                      <td className="px-3 py-2 font-mono text-sky-300">
                        Saved Default Self-Delg ({manualBreakdown.selfDelegationPerPoolMl.toLocaleString()} ML)
                      </td>
                    </tr>
                    <tr>
                      <th scope="row" className="px-3 py-2 font-medium text-slate-200">Fee Buffer &amp; Total</th>
                      <td className="px-3 py-2 font-mono text-slate-200">
                        +{launchBreakdown.feeBufferPerPoolMl} ML fee · Total{' '}
                        {launchBreakdown.totalPerPoolMl.toLocaleString()} ML/pool
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-200">
                        +{manualBreakdown.feeBufferPerPoolMl} ML fee · Total{' '}
                        {manualBreakdown.totalPerPoolMl.toLocaleString()} ML/pool
                      </td>
                    </tr>
                    <tr>
                      <th scope="row" className="px-3 py-2 font-medium text-slate-200">Cost / Margin &amp; Cold Dest</th>
                      <td className="px-3 py-2 font-mono text-slate-200" colSpan={2}>
                        Both use your saved Defaults ({cfg.defaultCostPerBlockMl} ML/block · {cfg.defaultMarginRatioPct}% margin) and Cold Decommission Address ({coldPreview}).
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {comparison.differsInAnyStake && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-[11px] text-amber-100">
                  <strong className="text-amber-300">Current settings differ:</strong>{' '}
                  Launch Ready Pool would deploy{' '}
                  <span className="font-mono text-white">
                    {comparison.launchPledgeMl.toLocaleString()} ML pledge +{' '}
                    {comparison.launchSelfDelegationMl.toLocaleString()} ML self-delegation
                  </span>
                  , whereas Deploy Mainnet Pool would deploy{' '}
                  <span className="font-mono text-white">
                    {comparison.manualPledgeMl.toLocaleString()} ML pledge +{' '}
                    {comparison.manualSelfDelegationMl.toLocaleString()} ML self-delegation
                  </span>
                  .
                </div>
              )}
            </section>
          )}

          {/* 3. Thresholds vs. Default Pool Parameters */}
          {showSection('thresholds-vs-defaults') && (
            <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0b1120] p-4">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 shrink-0 text-sky-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-semibold text-white">
                  3. Reward Strategy Thresholds vs. Yield Calculator Defaults
                </h2>
              </div>
              <p className="text-slate-300">
                Switch the top header to <strong className="text-white">Advanced</strong> to view both cards on Overview.
                They control separate layers of your configuration:
              </p>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="rounded-lg border border-slate-800 bg-[#111827] p-3">
                  <div className="font-semibold text-emerald-300">
                    Reward Strategy Parameters &amp; Thresholds
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Saves immediately when you leave a field or press Enter (or release the Max Pool Cap slider).
                  </p>
                  <ul className="mt-2 list-disc space-y-1 pl-4 text-slate-300">
                    <li>
                      <strong className="text-white">Max Pool Cap:</strong> Auto-Grow scaling ceiling before switching to Sweep.
                    </li>
                    <li>
                      <strong className="text-white">New Pool Launch Threshold (min 40,025 ML):</strong> Reserve target to
                      unlock <strong className="text-white">Launch Ready Pool</strong>. Everything above 40,025 ML becomes that pool&apos;s self-delegation.
                    </li>
                    <li>
                      <strong className="text-white">Min Harvest Threshold:</strong> Minimum earned <em>delegation rewards</em>{' '}
                      required before Autopilot auto-harvests in Auto-Grow and Auto-Fill modes (unrelated to launch/self-delegation size; unfilled Auto-Fill target pools compound in-place without triggering a 10-day harvest lock).
                    </li>
                    <li>
                      <strong className="text-white">Base ML Price (USD):</strong> Reference rate for USD estimates and USD presets.
                    </li>
                  </ul>
                </div>

                <div className="rounded-lg border border-slate-800 bg-[#111827] p-3">
                  <div className="font-semibold text-sky-300">
                    Yield &amp; Fee Calculator → Save Default Parameters
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">
                    Only the <strong className="text-white">Saved Default Pool Parameters</strong> group is persisted — and only when you click <strong className="text-white">Save Default Parameters</strong> (or a Preset).
                  </p>
                  <ul className="mt-2 list-disc space-y-1 pl-4 text-slate-300">
                    <li>
                      <strong className="text-white">What-If Simulation Sliders</strong> (Modeled Pools, External Delegation):
                      Preview only — never saved and never trigger pool creation.
                    </li>
                    <li>
                      <strong className="text-white">Default Pledge &amp; Default Self-Delegation:</strong> Apply to{' '}
                      <strong className="text-white">Deploy Mainnet Pool</strong>.
                    </li>
                    <li>
                      <strong className="text-white">Cost per Block &amp; Margin Ratio:</strong> Apply to newly created pools
                      from <em>both</em> <strong className="text-white">Deploy Mainnet Pool</strong> and{' '}
                      <strong className="text-white">Launch Ready Pool</strong>.
                    </li>
                    <li>
                      Saving defaults <strong className="text-emerald-300">never alters existing pools</strong> and{' '}
                      <strong className="text-emerald-300">never deploys a pool</strong>.
                    </li>
                  </ul>
                </div>
              </div>
            </section>
          )}

          {/* 4. Cost/Margin Compounding vs. Harvestable Delegation Rewards */}
          {showSection('compounding-vs-harvest') && (
            <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0b1120] p-4">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-semibold text-white">
                  4. Cost/Margin Compounding vs. Harvestable Delegation Rewards
                </h2>
              </div>
              <p className="text-slate-300">
                Mintlayer splits every block reward into two distinct paths with different liquidity rules:
              </p>
              <ul className="list-disc space-y-1.5 pl-5 text-slate-300">
                <li>
                  <strong className="text-white">Operator Rewards (Cost per Block + Margin % + Pledge Share):</strong>{' '}
                  Compound automatically inside the pool&apos;s staker pledge balance. They increase your stake
                  immediately, cannot be harvested individually, and only unlock when the pool is permanently decommissioned.
                </li>
                <li>
                  <strong className="text-white">Harvestable Delegation Rewards (Self-Delegation Share):</strong>{' '}
                  Earned on your <span className="font-mono text-sky-300">mdelg1…</span> self-delegation slot from the
                  remaining reward pool after Cost per Block and Margin %. Only these rewards can be withdrawn via{' '}
                  <span className="font-mono text-slate-200">delegation_withdraw</span> (triggering Mintlayer&apos;s 7,200-block / ~10-day maturity lock).
                </li>
                <li>
                  <strong className="text-amber-300">100% Margin Ratio effect:</strong> Setting Margin Ratio to{' '}
                  <span className="font-mono text-white">100%</span> (or self-delegation to{' '}
                  <span className="font-mono text-white">0 ML</span>) sends 100% of rewards into compounded pledge, leaving{' '}
                  <span className="font-mono text-white">0 ML</span> in harvestable delegation rewards — so Autopilot&apos;s
                  Min Harvest Threshold will not trigger on that pool. To keep a 100%-margin self-delegated pool pinned at
                  cap and funnel excess ML into new pools automatically, opt in to{' '}
                  <strong className="text-cyan-300">Auto-Trim Excess Self-Delegation Above Cap</strong> under Compound &amp; Grow Fleet.
                </li>
                <li>
                  <strong className="text-white">Manual Top Up Self-Delegation:</strong> On any active pool card you can click{' '}
                  <strong className="text-violet-300">Top Up Self-Delegation</strong> to stake confirmed spendable ML from your PC
                  Staging Wallet directly into that pool&apos;s <span className="font-mono text-sky-300">mdelg1…</span> slot via{' '}
                  <span className="font-mono text-slate-200">delegation_stake</span> (auto-creating the slot via{' '}
                  <span className="font-mono text-slate-200">delegation_create</span> if it was launched with 0 ML self-delegation),
                  raising your ownership share toward the 599,990.8 ML optimal cap without restarting staking.
                </li>
                <li>
                  <strong className="text-white">Unstake Self-Delegation &amp; Post-Decommission Sweep:</strong> On any active pool
                  with self-delegation you can click <strong className="text-amber-300">Unstake Self-Delegation</strong> to withdraw
                  a partial amount (<span className="font-mono text-slate-200">delegation_withdraw</span>) or sweep the full slot
                  (<span className="font-mono text-slate-200">staking_sweep_delegation</span>) to your Main Wallet or PC Staging Wallet
                  without decommissioning the pool (triggers Mintlayer&apos;s 7,200-block / ~10-day maturity lock). When a pool is
                  decommissioned, ML-PoolOps automatically sweeps remaining self-delegation (with automatic retry once your hot wallet
                  is unlocked) and also exposes a manual <strong className="text-amber-300">Sweep Self-Delegation</strong> button on
                  decommissioned pool cards if any balance remains unswept.
                </li>
                <li>
                  <strong className="text-white">On-chain immutability:</strong> Cost per Block and Margin Ratio are locked
                  permanently when a pool is created on Mintlayer. Changing defaults only affects future pools.
                </li>
              </ul>
            </section>
          )}

          {/* 5. Cold Decommission & Custody Safety */}
          {showSection('cold-safety') && (
            <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0b1120] p-4">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-semibold text-white">
                  5. Cold Decommission &amp; Hot / Main / Cold Custody Safety
                </h2>
              </div>
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                <div className="rounded-lg border border-slate-800 bg-[#111827] p-3">
                  <div className="font-semibold text-emerald-300">Hot Staking Wallet (PC)</div>
                  <p className="mt-1 text-[11px] text-slate-300">
                    Lives strictly inside local <span className="font-mono">wallet-rpc-daemon</span> on{' '}
                    <span className="font-mono">127.0.0.1</span>. Signs blocks, deploys pools on your explicit click,
                    and withdraws delegation rewards. Cannot decommission pools.
                  </p>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#111827] p-3">
                  <div className="font-semibold text-sky-300">Main Wallet ({mainPreview})</div>
                  <p className="mt-1 text-[11px] text-slate-300">
                    Public <span className="font-mono">mtc1…</span> payout address for swept delegation rewards.
                    Must be distinct from your Cold Decommission address.
                  </p>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#111827] p-3">
                  <div className="font-semibold text-amber-300">Cold Decommission Vault ({coldPreview})</div>
                  <p className="mt-1 text-[11px] text-slate-300">
                    External / offline <span className="font-mono">mtc1…</span> address — the <em>only</em> key authorized
                    to permanently decommission pools. Never stored as a private key on this PC.
                  </p>
                </div>
              </div>
              <ul className="list-disc space-y-1 pl-5 text-slate-300">
                <li>
                  <strong className="text-white">Pause Fleet (No Lock) vs. Decommission:</strong> Mintlayer&apos;s{' '}
                  <span className="font-mono">wallet-rpc-daemon</span> only pauses/resumes staking account-wide
                  (<span className="font-mono">Account 0</span>), so <strong className="text-white">Pause Fleet / Resume Fleet</strong>{' '}
                  lives in the Active Staking Pools header and pauses all active pools together with zero lockup.
                  Individual pool card buttons (<strong className="text-white">Top Up</strong>,{' '}
                  <strong className="text-white">Unstake</strong>, <strong className="text-white">Harvest</strong>, and{' '}
                  <strong className="text-white">Decommission</strong>) act strictly on that single pool; Permanent Decommission
                  creates an unsigned transaction for your Cold Vault to sign offline and enters Mintlayer&apos;s{' '}
                  <span className="font-mono">7,200-block (~10-day)</span> unbonding lock.
                </li>
                <li>
                  <strong className="text-white">Mainnet Safety Policy:</strong> Autonomous background{' '}
                  <span className="font-mono">staking_create_pool</span> stays disabled by default (<strong className="text-white">Notify &amp; Hold</strong>)
                  unless explicitly confirmed via <strong className="text-white">Auto-Launch New Pools</strong>, zero pool deployment occurs on parameter saves,
                  and strict Hot/Main/Cold address separation checks run before every broadcast.
                </li>
              </ul>
            </section>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 bg-[#0b1120] px-6 py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            {onOpenSetupWizard && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenSetupWizard();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
              >
                <Compass className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                <span>Open 4-Step Setup Wizard</span>
              </button>
            )}
            {onNavigateTab && (
              <button
                type="button"
                onClick={() => {
                  onNavigateTab('wallets');
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20"
              >
                <span>Open Wallets &amp; Custody</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            Done
          </button>
        </div>
      </div>
    </dialog>
  );
}
