# Unified Overview Pool Grid & Per-Card Maturity Dropdowns — Design Spec

## Intent & Why
Eliminate the redundant unbonding/unstaking surfaces on the Overview tab (`CommandCenter.tsx`). Today, the same 7,200-block countdowns appear in up to three overlapping places on Overview (inside pool cards, inside a separate `Decommissioning & Unbonding` sub-section, and again inside a full-width `Unbonding & Unstaking Countdowns` panel below), while the full chronological **Maturity Queue** already lives on the **Activity** tab (`AuditLogs.tsx`). Consolidating all pool cards into one uniform 3-column grid and folding every pool's unbonding + delegation/harvest countdowns into one compact 32px card dropdown makes Overview cleaner, scannable, and aesthetically balanced without losing any protocol visibility.

## Goals, Non-Goals & Anti-Goals
- **Goals:**
  1. Render all pools in a single unified 3-column grid (`items-stretch`), sorted with live/operating pools first (in numeric order) followed by retiring pools (`DECOMMISSIONING` → `UNBONDING_LOCK` → `SWEPT_COMPLETE`). Remove the separate `Decommissioning & Unbonding` sub-section.
  2. Replace the tall inline `Pool Unbonding Countdown` box inside retiring pool cards with a unified 1-line 32px floating dropdown (`PoolMaturityPopover`) that combines a pool's own unbonding timer (when `UNBONDING_LOCK`) and any delegation unstaking / harvest locks for that pool into **one** trigger bar and **one** CSS-anchored top-layer popover (`popover="auto"`, 0px grid layout shift).
  3. Remove the redundant bottom `Unbonding & Unstaking Countdowns` section from Overview. Render a single compact fallback strip *only* when active on-chain locks do not match any pool in `state.pools` (orphan/external locks), so nothing is silently hidden while the 99% normal case renders zero extra sections.
  4. Keep all critical safety/actionable controls visible and immediate (`DECOMMISSIONING` cold-sign QR CTA, unswept post-decommission self-delegation `Sweep Self-Delegation` alert, and collapsed-section status badges).
- **Non-Goals:**
  - Do not change the **Activity** tab (`AuditLogs.tsx`) full Maturity Queue, **Wallets & Custody** (`WalletsVault.tsx`), Companion API payloads, or backend unbonding countdown math.
- **Anti-Goals:**
  - Never stack two countdown bars on the same pool card.
  - Never silently hide orphan on-chain unbonding locks that have no pool card.
  - Never add developer/layout rationale copy into user-facing UI.
  - Never regress uniform card heights, protocol 120s/block ETA anchoring, or keyboard/focus accessibility.

## Constraints
- **Electron / React 19 / Tailwind CSS v4** desktop app (`ML-PoolOps`), strictly local-only (`127.0.0.1`), LF/UTF-8 without BOM.
- **Modern Web Guidance (Popover + CSS Anchor Positioning + Accessibility):**
  - Native `popover="auto"` + `popoverTarget` (no `aria-haspopup` without ARIA menu/listbox role; no `display:` on base `[popover]` selector).
  - `@supports (position-area: block-end)` with logical keywords only (`block-end span-inline-end`, `position-try-order: most-block-size`, `position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline, block-end span-all, block-start span-all`, `position-visibility: anchors-visible`) plus centered `@supports not` fallback.
  - Close (`X`) button minimum target size `24x24px` (`min-h-6 min-w-6`, WCAG 2.5.8 Level AA), focus restoration on close, passive scroll dismissal past sticky header.

## Approaches Considered
- **Option A (Selected — Single unified Pools grid + unified per-card dropdown + orphan-only fallback):** Removes both the separate `Decommissioning & Unbonding` sub-section and the duplicate bottom `Unbonding & Unstaking Countdowns` panel. Because every card's countdown collapses into a single 32px dropdown bar, active and retiring cards share uniform compact heights and sit cleanly in one 3-column grid.
- **Option B (Rejected — Keep separate `Decommissioning & Unbonding` sub-section):** Still leaves two pool sections on Overview even after card heights are unified.

## Concrete Design Decisions
1. **Unified Grid Ordering & Header (`src/shared/collapsibleSections.ts`, `src/components/CommandCenter.tsx`):**
   - Keep `Active Staking Pools ({activePools.length} of {rs.maxPoolCap} Cap)` as the section heading (matching Operator Guide & engine copy) and add subtle inline status pills next to `Hide`/`Show` when retiring pools exist (e.g., `1 unbonding`, `1 awaiting cold sign`, `1 swept`) so the unified grid's contents are clear at a glance.
   - Render one grid (`id="staking-pools-grid"`, `grid-cols-1 items-stretch gap-3 md:grid-cols-2 xl:grid-cols-3`) containing `[...operatingPools, ...retiringPools]`.
   - When `state.pools.length === 0`, keep the empty-fleet deploy card. (Remove the retiring-only intermediate notice banner since retiring pools now sit directly in the unified grid.)
2. **Unified `PoolMaturityPopover` Trigger & Popover (`src/components/CommandCenter.tsx`, `src/index.css`):**
   - Each pool card computes both `isPoolUnbonding = pool.state === 'UNBONDING_LOCK'` and its matched `poolUnbondingDelgs`. If either is present, render **one** `<PoolMaturityPopover>` pinned cleanly above/in the card bottom (`mt-auto` for retiring cards without active action buttons, or directly above the action footer on active cards).
   - **Trigger bar (single 32px line, `truncate` + `tabular-nums`):**
     - *Pool unbonding only:* Rose-tinted bar — `Pool unbonding · <pledge+compounded ML>` | `<etaShort>` (or `Matured`) `▾`
     - *Pool unbonding + delegation lock(s):* Rose-tinted bar — `Pool + <N> unstaking` (or `Pool + <N> lock(s)` for harvest/mixed) | `Next <soonestEta>` (or `Matured` / `<k>/<total> matured`) `▾`
     - *Delegation lock(s) only:* Amber-tinted bar — existing `summarizePoolDelegationLocks` label (`100.51 ML unstaking`, `3 unstaking · 400 ML`, etc.) | `<compactEtaLabel>` `▾`
   - **Floating popover panel:**
     - Rose border/glow variant (`.pool-delg-popover--rose`) when `isPoolUnbonding`, amber variant otherwise.
     - Header: contextual title (`Pool Unbonding Countdown`, `Unbonding & Unstaking (N)`, or `Delegation Unstaking Countdown (N)`) + `7,200-block lock` + `24x24px` close button (`min-h-6 min-w-6`).
     - Body: if `isPoolUnbonding`, render the **Pool Unbonding Countdown** card at top (rose accent, `POOL UNBONDING` badge, total pledge + compounded rewards ML, `<etaShort> remaining` / `Matured · Ready to Spend`, progress bar, `X of 7,200 blocks left (P%)`, `Unlock #H · Est. Date`). Below it, render delegation lock cards sorted soonest-first (reconciled via `activeChainHeight`), capped at 3 with `Show all N` toggle.
     - Footer: `{poolLabel}` on the left and `Open Maturity Queue` button on the right (removing noisy keyboard-hint clutter).
3. **Compact Retiring Card Footer & Unswept Self-Delegation Alert:**
   - Keep `hasUnsweptPostDecommissionSelfDelegation(pool)` visible and immediately actionable (`role="alert"` + `Sweep Self-Delegation` button), tightened to a concise 2-line amber callout so it doesn't bloat card height.
   - Keep `DECOMMISSIONING` awaiting-cold-sign footer (`Open Wallets & Scan QR`) pinned with `mt-auto`.
4. **Orphan / External Lock Fallback & Collapsed Summary (`src/shared/collapsibleSections.ts`, `src/components/CommandCenter.tsx`):**
   - Pure helper `partitionOverviewUnbondingLocks(pools, locks)` maps locks to their matching pool (by `poolId` matching `pool.poolAddress`/`pool.id`, or `delegationId` matching `pool.selfDelegation.delegationId`) and collects any unmatched locks into `orphanLocks`.
   - Remove the full-width `Unbonding & Unstaking Countdowns` section from Overview.
   - Only when `orphanLocks.length > 0`, render a single compact fallback bar below the Pools grid using the same popover trigger + `Open Maturity Queue` button.
   - In the collapsed Pools summary bar (`!activePoolsOpen`), include an amber pill for active delegation locks (`N unstaking` / `N locks`) when present so collapsing never hides active countdowns.

## Verification & Multi-Angle Audit Plan
1. **Unit, SSR & CSS Regression Suite:** Update and expand `scripts/verify-collapsible-and-compact-pools.ts` and `scripts/verify-unbonding-countdown.ts` (and run all 22 suites via `npm test` + `npx tsc --noEmit`).
2. **Live Headless Chromium Visual & DOM Audit:** Render the built app at `1440x900`, `1280x720`, and `360x640` with mixed active + unbonding + delegation-lock + orphan-lock fleets; verify uniform card heights, zero duplicate sections, popover anchor positioning & viewport-edge flipping, 0px layout shift on open/close, 24px close button target, keyboard focus restore, and zero console errors.
3. **Independent Code Review Audit:** Dispatch a fresh reviewer subagent against the final git diff to verify edge cases, accessibility, security invariants, and diff cleanliness.
