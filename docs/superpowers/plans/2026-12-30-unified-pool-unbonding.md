# Unified Overview Pool Grid & Per-Card Maturity Dropdowns Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Consolidate all Overview pools into a single uniform 3-column grid with one compact 32px floating countdown dropdown per card (combining pool unbonding + delegation locks), and remove both the separate `Decommissioning & Unbonding` sub-section and the duplicate bottom `Unbonding & Unstaking Countdowns` panel (retaining only a compact fallback strip for unmatched orphan locks).

**Architecture:** Pure helper functions in `src/shared/collapsibleSections.ts` handle deterministic pool ordering (`operatingPools` then `retiringPools`), strict 1:1 lock-to-pool attribution with orphan extraction, and unified pool+delegation maturity summaries reconciled against `activeChainHeight`. `CommandCenter.tsx` renders one `items-stretch` 3-column grid and replaces both the tall inline `Pool Unbonding Countdown` card box and `PoolDelegationUnbondingPopover` with a single CSS-anchored native `popover="auto"` component (`PoolMaturityPopover`), styled with rose and amber variants in `src/index.css`.

**Tech Stack:** React 19, TypeScript 7, Tailwind CSS v4, native HTML Popover API + CSS Anchor Positioning (`@supports` gated), Node `tsx` verification scripts, Headless Chromium CDP visual audit.

**Spec:** [2026-12-30-unified-pool-unbonding-design.md](file:///c:/Mintlayer/ML_PoolOps/docs/superpowers/specs/2026-12-30-unified-pool-unbonding-design.md)

## Global Constraints

- Electron + React 19 + Tailwind CSS v4 desktop app; strictly local `127.0.0.1`, LF/UTF-8 without BOM on all TypeScript/TSX/CSS files.
- Do NOT alter `AuditLogs.tsx` (Activity tab Maturity Queue), `WalletsVault.tsx`, Companion API payloads, or backend unbonding countdown math.
- Native `popover="auto"` + `popoverTarget`; NO `aria-haspopup` without ARIA menu/listbox role; NO unconditional `display:` on base `[popover]` selector.
- Gate CSS Anchor Positioning behind `@supports (position-area: block-end)` using logical keywords only (`block-end span-inline-end`, `position-try-order: most-block-size`, `position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline, block-end span-all, block-start span-all`, `position-visibility: anchors-visible`) with centered `@supports not` fallback.
- Popover close (`X`) button minimum target size `24×24px` (`min-h-6 min-w-6`, WCAG 2.5.8 Level AA) with focus restoration on close and passive scroll dismissal past sticky header.
- Zero layout-rationale / developer-commentary copy in user-facing UI.
- Protocol 120s/block anchoring for all multi-day unbonding ETAs; never render `"Matured left"`.

## Review Focus

1. **Strict 1:1 lock attribution (no double-counting, no silent drops):** A lock matching `pool.poolAddress`/`pool.id` takes precedence over `delegationId`; each lock attaches to at most one pool card, and any lock matching zero pools lands in `orphanLocks` (tested in Task 1 & Task 3).
2. **Mixed pool-unbonding + delegation-lock ETA & partial maturity:** When a pool is `UNBONDING_LOCK` AND has delegation locks, the unified trigger bar picks the true soonest reconciled remaining blocks across BOTH sources, reports `k/total matured` when only a subset has matured, and shows the confirmed pool ETA rather than `Mempool` if a delegation lock is still pending in mempool (tested in Task 1 & Task 3).
3. **Stale `pool.unbondingBlocksRemaining` height reconciliation:** Reconcile pool unbonding remaining blocks via `unbondingStartHeight + unbondingTotalBlocks - currentHeight` when heights are known so stale stored `unbondingBlocksRemaining` never distorts trigger ETA or maturity counts (tested in Task 1 & Task 3).
4. **Unique `useId()` popover/anchor IDs & narrow-viewport (`360px`) containment:** Multiple pool cards plus the orphan fallback strip generate distinct `popoverId` / `--pool-delg-anchor-...` pairs, light-dismiss each other natively, keep close buttons `>= 24×24px`, and stay inside the viewport on `1440×900`, `1280×720`, and `360×640` with 0px grid layout shift (tested in Task 2 & Task 3).
5. **Retiring-only fleet & collapsed section visibility:** A fleet with 0 operating pools and 1+ retiring pools renders retiring cards directly inside `id="staking-pools-grid"` (never the empty-fleet placeholder), hides `Pause Fleet`/`Resume Fleet`, shows header status pills, and surfaces active lock counts in the collapsed Pools summary bar while keeping the orphan strip visible when orphans exist (tested in Task 1 & Task 3).

---

### Task 1: Unified Pool Ordering, 1:1 Lock Partitioning & Maturity Summary Helpers

**Files:**
- Modify: `src/shared/collapsibleSections.ts`
- Test: `scripts/verify-collapsible-and-compact-pools.ts`

**Interfaces:**
- Consumes: `StakingPool`, `UnbondingMaturityLock` from `src/shared/types.ts`; existing `partitionOverviewPools`, `getEffectiveLockBlocksRemaining`, `summarizePoolDelegationLocks`, `summarizeActivePoolsCollapsed` in `src/shared/collapsibleSections.ts`.
- Produces (all exported from `src/shared/collapsibleSections.ts`):
  - `OverviewOrderedPools` interface and `orderOverviewPools(pools: StakingPool[]): OverviewOrderedPools` (`orderedPools`, `operatingCount`, `decommissioningCount`, `unbondingCount`, `sweptCount`)
  - `OverviewUnbondingLocksPartition` interface and `partitionOverviewUnbondingLocks(pools: StakingPool[], locks: UnbondingMaturityLock[]): OverviewUnbondingLocksPartition` (`locksByPoolId: Record<string, UnbondingMaturityLock[]>`, `orphanLocks: UnbondingMaturityLock[]`)
  - `getEffectivePoolUnbondingBlocksRemaining(pool: Pick<StakingPool, 'unbondingBlocksRemaining' | 'unbondingTotalBlocks' | 'unbondingStartHeight'>, currentHeight?: number | null): number`
  - `PoolMaturitySummary` interface and `summarizePoolMaturityPopover(opts: { poolUnbonding?: { amountMl: number; blocksRemaining: number; totalBlocks: number; startHeight: number | null } | null; delegationLocks: UnbondingMaturityLock[]; currentHeight?: number | null }): PoolMaturitySummary` (`totalCount`, `hasPoolUnbonding`, `delegationCount`, `maturedCount`, `allMatured`, `allPendingMempool`, `soonestSource: 'pool' | 'delegation' | null`, `soonestBlocksRemaining`, `nextDelegationLock`, `compactSummaryLabel`, `tone: 'rose' | 'amber'`)
  - Updated `ActivePoolsCollapsedSummary` adding `activeDelegationLockCount: number` and updated optional second param `summarizeActivePoolsCollapsed(pools: StakingPool[], activeUnbondingLocks?: UnbondingMaturityLock[]): ActivePoolsCollapsedSummary`

- [ ] **Step 1: Write failing unit tests in `scripts/verify-collapsible-and-compact-pools.ts`**

Add unit assertions covering:
- `orderOverviewPools`: operating pools first in original numeric order, followed by `DECOMMISSIONING` -> `UNBONDING_LOCK` -> `SWEPT_COMPLETE` preserving relative order within each state.
- `partitionOverviewUnbondingLocks`: matches by normalized `poolId` (`poolAddress` or `id`) first, falls back to normalized `selfDelegation.delegationId`, guarantees strict 1:1 attribution (zero duplicate assignment across pools), and routes unmatched locks (e.g. external `pool_decommission` or unknown `poolId`/`delegationId`) into `orphanLocks`.
- `getEffectivePoolUnbondingBlocksRemaining`: reconciles `unbondingStartHeight + unbondingTotalBlocks - currentHeight` when heights are positive, clamps to `0` at/past unlock, falls back to `unbondingBlocksRemaining` when `currentHeight` or `unbondingStartHeight` is null.
- `summarizePoolMaturityPopover`:
  - Pool unbonding only (`40,226 ML`, `1,684` blocks) -> `tone: 'rose'`, `totalCount: 1`, `compactSummaryLabel: 'Pool unbonding · 40,226 ML'`, `soonestSource: 'pool'`.
  - Pool unbonding (`1,684` blocks) + 1 delegation unstake (`500` blocks) -> `tone: 'rose'`, `totalCount: 2`, `compactSummaryLabel: 'Pool + 1 unstaking'`, `soonestSource: 'delegation'`, `soonestBlocksRemaining: 500`.
  - Pool unbonding (confirmed, `1,684` blocks) + 1 pending mempool delegation lock -> `allPendingMempool: false`, `soonestSource: 'pool'`.
  - Pool unbonding (matured via height reconciliation, `0` blocks) + 1 active delegation lock (`1,000` blocks) -> `maturedCount: 1`, `allMatured: false`, `totalCount: 2`.
  - Pool unbonding + mixed unstake & harvest delegation locks (2 locks) -> `compactSummaryLabel: 'Pool + 2 locks'`.
  - Delegation locks only -> `tone: 'amber'`, delegates `compactSummaryLabel` and `nextDelegationLock` identically to `summarizePoolDelegationLocks`.
- `summarizeActivePoolsCollapsed(pools, activeLocks)` counts `activeDelegationLockCount` (excluding locks with `status !== 'UNBONDING_LOCK'`), while 1-arg `summarizeActivePoolsCollapsed(pools)` defaults `activeDelegationLockCount` to `0`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npx tsx scripts/verify-collapsible-and-compact-pools.ts`
Expected: FAIL (missing exported functions from `src/shared/collapsibleSections.ts`).

- [ ] **Step 3: Implement the shared helpers in `src/shared/collapsibleSections.ts`**

Add `orderOverviewPools`, `partitionOverviewUnbondingLocks`, `getEffectivePoolUnbondingBlocksRemaining`, `summarizePoolMaturityPopover`, and extend `summarizeActivePoolsCollapsed` using the exact signatures above. Keep `partitionOverviewPools` and `summarizePoolDelegationLocks` exported and intact.

Exact `compactSummaryLabel` rules in `summarizePoolMaturityPopover`:
- No `poolUnbonding`: delegate to `summarizePoolDelegationLocks(delegationLocks, currentHeight)`.
- `poolUnbonding` with 0 delegation locks: `` `Pool unbonding · ${formatCompactLockMl(poolUnbonding.amountMl)}` ``.
- `poolUnbonding` with `N >= 1` delegation locks:
  - All delegation locks are `delegation_unstake`: `` `Pool + ${N} unstaking` ``
  - All delegation locks are `delegation_harvest`: `` `Pool + ${N} harvest ${N === 1 ? 'lock' : 'locks'}` ``
  - Otherwise: `` `Pool + ${N} ${N === 1 ? 'lock' : 'locks'}` ``

- [ ] **Step 4: Run verification tests to confirm unit tests pass**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npx tsc --noEmit; npx tsx scripts/verify-collapsible-and-compact-pools.ts`
Expected: `tsc --noEmit` exits 0; all new Task 1 unit assertions pass.

---

### Task 2: Unified Overview Grid, `PoolMaturityPopover`, Orphan-Only Fallback Strip & Rose Popover CSS

**Files:**
- Modify: `src/index.css`
- Modify: `src/components/CommandCenter.tsx`

**Interfaces:**
- Consumes: `orderOverviewPools`, `partitionOverviewUnbondingLocks`, `getEffectivePoolUnbondingBlocksRemaining`, `summarizePoolMaturityPopover`, `summarizeActivePoolsCollapsed` from `src/shared/collapsibleSections.ts`.
- Produces:
  - `.pool-delg-popover--rose[popover]` variant in `src/index.css` (rose border `rgb(244 63 94 / 0.48)` and matching outer glow shadow, inheriting all positioning/fallback rules from `.pool-delg-popover[popover]`).
  - `PoolMaturityPopover` in `src/components/CommandCenter.tsx` accepting `{ poolLabel, poolUnbonding?, locks, mode, activeChainHeight, observedBlockTimeSec, elapsedSinceAnchorSec, unbondingAnchorMs, countdownNowMs, expanded, onToggleExpanded, onOpenMaturityQueue, orphanMode? }`.
  - Single unified grid `id="staking-pools-grid"` (`grid-cols-1 items-stretch gap-3 md:grid-cols-2 xl:grid-cols-3`) inside `id="active-staking-pools-panel"`.
  - Conditional orphan-only fallback strip `id="orphan-unbonding-locks-strip"` rendered strictly when `orphanLocks.length > 0`.

- [ ] **Step 1: Add `.pool-delg-popover--rose[popover]` styling in `src/index.css`**

Add `.pool-delg-popover--rose[popover]` directly after `.pool-delg-popover[popover]` setting only `border-color` and `box-shadow` (never setting `display:`), keeping all `@supports (position-area: block-end)` and `@supports not` blocks intact.

- [ ] **Step 2: Refactor `PoolDelegationUnbondingPopover` into unified `PoolMaturityPopover` in `src/components/CommandCenter.tsx`**

- Use `summarizePoolMaturityPopover` for label, tone (`rose` vs `amber`), soonest ETA (`Mempool`, `Matured`, `${maturedCount}/${totalCount} matured`, `Next ${etaShort}`, `${etaShort}`), and lock counts.
- Apply rose trigger/header/popover classes when `summary.tone === 'rose'`, amber when `'amber'`.
- Close button (`popoverTargetAction="hide"`) uses `min-h-6 min-w-6` (`24×24px`, WCAG 2.5.8 Level AA) and `aria-label={`Close unbonding countdown details for ${poolLabel}`}`.
- Popover heading text:
  - `orphanMode`: `External Unbonding Locks (${locks.length})`
  - `poolUnbonding` only: `Pool Unbonding Countdown`
  - `poolUnbonding` + delegation locks: `Unbonding & Unstaking (${summary.totalCount})`
  - Delegation locks only: `Delegation Unstaking Countdown (${locks.length})`
- Inside popover body:
  - When `poolUnbonding` is present, render the rose **Pool Unbonding Countdown** card (`POOL UNBONDING` badge, formatted pledge+compounded ML, `Matured · Ready to Spend` or `${poolCd.etaShort} remaining`, progress bar, `${poolCd.remainingBlocks.toLocaleString()} of ${poolCd.totalBlocks.toLocaleString()} blocks left (${poolCd.progressPct.toFixed(1)}%)`, unlock height + Est. date).
  - When `locks.length > 0`, render the delegation lock cards (capped at 3 unless `expanded`, with `+N more active delegation lock(s)` and `Show all N` / `Show fewer` toggle).
  - Clean footer: `{poolLabel}` on the left and `Open Maturity Queue` button on the right (no `Esc or click outside to close` clutter).

- [ ] **Step 3: Update `CommandCenter.tsx` pool card, header, collapsed summary, unified grid, and orphan-only fallback**

- Compute `orderedPoolData = orderOverviewPools(state.pools)` and `{ locksByPoolId, orphanLocks } = partitionOverviewUnbondingLocks(state.pools, activeUnbondingDelegations)`.
- In the Pools section header (`<h2>` button area), add subtle status pills alongside `Hide`/`Show` when retiring pools exist (`N awaiting cold sign`, `N unbonding`, `N swept`).
- In the collapsed Pools summary bar (`!activePoolsOpen`), pass `activeUnbondingDelegations` to `summarizeActivePoolsCollapsed` and render a subtle amber pill (`{n} unstaking lock(s)`) when `activeDelegationLockCount > 0`.
- Inside `renderPoolCard(pool)`:
  - Remove the tall inline `Pool Unbonding Countdown` box.
  - Tighten `hasUnsweptPostDecommissionSelfDelegation(pool)` into a concise compact amber alert bar (`role="alert"`) with the `Sweep Self-Delegation` button.
  - Render **one** `<PoolMaturityPopover>` when `pool.state === 'UNBONDING_LOCK' || poolUnbondingDelgs.length > 0`, pinned cleanly at the card bottom (`mt-auto pt-2` when `isDecommissioningOrDone && !isAwaitingColdSign && !hasUnswept`, otherwise directly above footer/alert).
- Replace `operating-staking-pools-grid` + retiring-only banner + `retiring-staking-pools-section` with a single `id="staking-pools-grid"` (`grid-cols-1 items-stretch gap-3 md:grid-cols-2 xl:grid-cols-3`) rendering `orderedPoolData.orderedPools.map(renderPoolCard)`.
- Remove the duplicate bottom `Unbonding & Unstaking Countdowns` panel and unused `showAllOverviewUnbonding` state.
- Add the compact `id="orphan-unbonding-locks-strip"` below the Pools section rendered **only** when `orphanLocks.length > 0`, housing a `<PoolMaturityPopover orphanMode ... />` trigger and an `Open Maturity Queue` button.

- [ ] **Step 4: Run type-check**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npx tsc --noEmit`
Expected: Exit 0 with 0 TypeScript errors.

---

### Task 3: Regression Suite Updates, Full `npm test`, Live Headless Chromium Visual/DOM Audit & Independent Code Review

**Files:**
- Modify: `scripts/verify-collapsible-and-compact-pools.ts`
- Modify: `scripts/verify-unbonding-countdown.ts`

**Interfaces:**
- Consumes: Task 1 & Task 2 outputs (`src/shared/collapsibleSections.ts`, `src/components/CommandCenter.tsx`, `src/index.css`).
- Produces: Passing full 22-suite `npm test`, verified `npm run build` bundle, headless Chromium DOM/layout/popover audit evidence across `1440×900`, `1280×720`, `360×640`, and independent reviewer audit sign-off.

- [ ] **Step 1: Update & expand SSR and CSS assertions in `scripts/verify-collapsible-and-compact-pools.ts` and `scripts/verify-unbonding-countdown.ts`**

- Verify unified grid `id="staking-pools-grid"` renders operating pools before retiring pools (`DECOMMISSIONING -> UNBONDING_LOCK -> SWEPT_COMPLETE`) with `items-stretch`, and `id="retiring-staking-pools-section"` is absent.
- Verify retiring-only fleet renders directly inside `id="staking-pools-grid"` without the empty-fleet placeholder and without `Pause Fleet`/`Resume Fleet`.
- Verify `Pool #01` with BOTH `UNBONDING_LOCK` and delegation locks renders **one** rose `PoolMaturityPopover` (`Pool + 1 unstaking`, `pool-delg-popover--rose`, `Pool Unbonding Countdown`, delegation countdown, `min-h-6 min-w-6` close button), NOT two stacked bars and NOT an inline unbonding box outside the popover.
- Verify the duplicate bottom `Unbonding & Unstaking Countdowns` section does NOT render on Overview when all locks belong to pool cards (`orphanLocks.length === 0`), while `id="orphan-unbonding-locks-strip"` DOES render when an unmatched external lock exists.
- Verify collapsed Pools summary bar displays `activeDelegationLockCount` pill when active delegation locks exist, and orphan fallback strip remains visible when collapsed if orphans exist.
- Verify `AuditLogs` (Activity tab Maturity Queue), `WalletsVault`, and protocol 120s/block anchoring assertions all pass unchanged.

- [ ] **Step 2: Run full verification suite (`npm test`) and production Vite build (`npm run build`)**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npm test; if ($LASTEXITCODE -eq 0) { npm run build }`
Expected: Exit 0 — `tsc --noEmit`, `build:electron`, all 22 `verify-*.ts` suites, and `vite build` pass.

- [ ] **Step 3: Run live headless Chromium visual & DOM layout audit across `1440×900`, `1280×720`, and `360×640`**

Boot a temporary local Vite preview/mock server in a single command (per Windows sandbox rule 8) or drive headless Edge/Chrome CDP to render `CommandCenter` with a mixed fleet (3 active pools + 1 unbonding pool with delegation lock + 1 active pool with 5 delegation locks; plus an orphan-lock case) and assert via DOM measurements:
- All cards in each row have equal height (`items-stretch` delta = 0px) and the retiring card height matches active cards within a tight compact envelope (no tall stretched card).
- Opening/closing the unified rose popover on `Pool #01` and the amber popover on an active card causes **0px** layout shift to the grid and neighboring cards.
- Popover bounding box stays completely inside the viewport (`left >= 0`, `right <= viewportWidth`, `top >= 0`, `bottom <= viewportHeight`) at `1440×900`, `1280×720`, and `360×640`.
- Close (`X`) button bounding box is `>= 24×24px`; clicking it restores focus to the trigger button; pressing `Escape` dismisses natively; opening a second popover closes the first.
- Zero `console.error` or uncaught page errors; zero occurrences of duplicate bottom `Unbonding & Unstaking Countdowns` section when 0 orphans exist.

- [ ] **Step 4: Independent code-review audit**

Dispatch a fresh code-reviewer subagent against `git diff` + spec + global constraints to audit for edge cases, accessibility regressions, LF/no-BOM hygiene, and security invariants. Fix any valid findings and re-run `npm test` + `npx tsc --noEmit` to confirm green!
