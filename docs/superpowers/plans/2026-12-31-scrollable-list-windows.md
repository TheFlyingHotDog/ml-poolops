# Confined Scrollable Windows for Growing Lists Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Confine every growable list in ML-PoolOps to a bounded inset scrollable window matching **Tax & Accounting Event Ledger**, and convert **Active Staking Pools**, **Global & Per-Pool Oversaturation Hold Rules**, and **Recent Activity Feed** from collapsible drawers into always-visible bounded scrollable windows.

**Architecture:** Define shared `.ml-scroll-window` and `.ml-scroll-window--hints` CSS utilities in `src/index.css` following Modern Web Guidance (standard `scrollbar-color`/`scrollbar-width`, WCAG `>= 3:1` thumb contrast, high-contrast override, WebKit fallback, and scroll-state edge shadows). Apply these bounded scroll containers across `AuditLogs.tsx`, `CommandCenter.tsx`, and `WalletsVault.tsx` with opaque sticky table headers and keyboard-accessible scroll regions, and upgrade `PoolMaturityPopover`'s scroll listener so inner scroll-window scrolling dismisses clipped popovers without interfering with popover self-scrolling.

**Tech Stack:** React 19, TypeScript 7, Tailwind CSS v4, native HTML Popover API + CSS Anchor Positioning, CSS Scroll-State Container Queries / Scroll-Driven Animations, Node `tsx` verification suites, Headless Chromium CDP visual audit.

**Spec:** [2026-12-31-scrollable-list-windows-design.md](file:///C:/Mintlayer/ML_PoolOps/docs/superpowers/specs/2026-12-31-scrollable-list-windows-design.md)

## Global Constraints

- Electron + React 19 + Tailwind CSS v4 desktop app; strictly local `127.0.0.1`, LF-only UTF-8 without BOM on all modified files.
- Scrollbar thumb `#64748b` over `#0b1120` track (`>= 3:1` WCAG 1.4.11 contrast), `@media (prefers-contrast: more)` override (`#e2e8f0` on `#020617`), and `@supports not (scrollbar-color: auto)` WebKit fallback resetting `scrollbar-width: auto`. Never animate `scrollbar-color`.
- `.ml-scroll-window--hints` applies vertical scroll shadows strictly on block-layout wrappers (never directly on multi-column grids, `divide-y` containers, or sticky-`<thead>` tables).
- All scrollable list/table wrappers use `max-h-*` (never fixed `h-*`), `overscroll-behavior: contain`, `tabIndex={0}`, `role="region"`, and descriptive `aria-label`.
- Keep all exports in `src/shared/collapsibleSections.ts` intact for server and existing test compatibility; remove dead collapsible toggles/summary bars only from `CommandCenter.tsx` UI.
- Preserve all security invariants (`127.0.0.1`, `escapeCsvSafe`, `writeClipboardTextSafe`, `PoolMaturityPopover` `popover="auto"` + `24x24px` close button + protocol 120s/block ETA anchoring).

## Review Focus

1. **Popover inside scrollable pools window (`#active-staking-pools-window`):** Opening `PoolMaturityPopover` inside a scrolled pool grid must anchor cleanly with 0px layout shift, dismiss cleanly when the user scrolls the trigger past the top/bottom edge of `#active-staking-pools-window` (not just window scroll), and stay open when the user scrolls inside the popover itself (tested in Task 3 & Task 4).
2. **Short/empty list collapse-to-content (`max-h-*`):** With 0–2 items, every scrollable window must hug its content cleanly with zero forced empty gap or phantom scrollbar, while overflowing cleanly at high counts (12+ pools, 15+ maturity locks, 20+ tax rows) (tested in Task 4).
3. **Sticky table header opacity & z-index:** Scrolling **Pool & Wallet Custody Registry**, **Tax & Accounting Event Ledger**, and **Auto-Fill Per-Pool Table** must keep `<thead>` pinned with opaque `#111827` background and `z-10` so row text, badges, and buttons never bleed through (tested in Task 2, Task 3, & Task 4).
4. **No `divide-y` or grid collision with `::before`/`::after` scroll hints:** Every `.ml-scroll-window--hints` container wraps an inner block/grid/`divide-y` child so sticky pseudo-element edge shadows never create stray divider lines or consume grid cells (tested in Task 1, Task 2, Task 3, & Task 4).
5. **Tax Ledger full scrollability & Vault locks completeness:** Removing `slice(0, 15)` in `AuditLogs.tsx` and `"Show all N"` pagination in `WalletsVault.tsx` ensures every loaded tax event (capped at 500 server-side) and every active delegation lock is directly reachable by scrolling its bounded window with zero lost rows (tested in Task 2, Task 3, & Task 4).

---

### Task 1: Shared Scrollable Window CSS System in `src/index.css`

**Files:**
- Modify: `src/index.css`

**Interfaces:**
- Produces CSS classes in `src/index.css`:
  - `.ml-scroll-window`: WCAG-compliant dark scrollbar (`--scrollbar-thumb: #64748b`, `--scrollbar-track: #0b1120`, `scrollbar-color`, `scrollbar-width: thin`, `overscroll-behavior: contain`), `@media (prefers-contrast: more)` high-contrast override, and `@supports not (scrollbar-color: auto)` WebKit fallback resetting `scrollbar-width: auto`.
  - `.ml-scroll-window--hints`: vertical scrollability affordance shadows via `container-type: scroll-state`, sticky `::before`/`::after` radial gradients, `@container scroll-state(scrollable: block-start/block-end)`, plus `@supports not (container-type: scroll-state)` `animation-timeline: scroll()` fallback.

- [ ] **Step 1: Add `.ml-scroll-window`, `.ml-scroll-window--hints`, high-contrast, and fallback rules to `src/index.css`**

Keep existing `.pool-delg-popover[popover]` and `.pool-delg-popover--rose[popover]` rules intact (adding `scrollbar-color` / `scrollbar-width: thin` variables consistent with `.ml-scroll-window`, never adding `display:`). Also update the global WebKit scrollbar colors to meet WCAG 1.4.11 contrast.

- [ ] **Step 2: Run Vite build / CSS sanity check**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npm run build`
Expected: Exit 0 with zero PostCSS / Tailwind CSS v4 warnings or errors.

---

### Task 2: Activity & Tax (`AuditLogs.tsx`) and Wallets & Custody (`WalletsVault.tsx`) Scrollable Windows

**Files:**
- Modify: `src/components/AuditLogs.tsx`
- Modify: `src/components/WalletsVault.tsx`

**Interfaces:**
- Consumes: `.ml-scroll-window`, `.ml-scroll-window--hints` from `src/index.css`.
- Produces:
  - `AuditLogs.tsx`:
    - Tax & Accounting Event Ledger wrapper (`#tax-accounting-ledger-window`, `ml-scroll-window max-h-60 overflow-auto`, `tabIndex={0}`, `role="region"`, `aria-label="Tax and Accounting Event Ledger"`, opaque `sticky top-0 z-10 bg-[#111827]` `<thead>`, `<caption className="sr-only">`, `scope="col"`, rendering all `state.taxLedger` rows).
    - Unbonding & Unstaking Maturity Queue wrapper (`#unbonding-maturity-queue-window`, `ml-scroll-window ml-scroll-window--hints mt-3 max-h-80 overflow-y-auto rounded-lg border border-slate-800 bg-[#0b1120]`, `tabIndex={0}`, `role="region"`, `aria-label="Unbonding and Unstaking Maturity Queue"`, wrapping inner `space-y-2.5 p-3` list of `bg-[#111827]` queue cards).
    - Autonomous RPC & Security Audit Log wrapper (`#audit-rpc-log-window`, `ml-scroll-window ml-scroll-window--hints max-h-[460px] overflow-y-auto`, `tabIndex={0}`, `role="region"`, wrapping inner `divide-y divide-slate-800/70` list).
  - `WalletsVault.tsx`:
    - Account 0 Addresses scroll box enhanced with `ml-scroll-window`, `tabIndex={0}`, `role="region"`, `aria-label="Account 0 Receive Addresses"`.
    - Pool & Wallet Custody Registry pools table wrapped in `#custody-registry-pools-window` (`ml-scroll-window max-h-80 overflow-auto rounded-lg border border-slate-800 bg-[#0b1120]`, `tabIndex={0}`, `role="region"`, `aria-label="Pool Custody Registry"`, opaque `sticky top-0 z-10 bg-[#111827]` `<thead>`, `<caption className="sr-only">`, `scope="col"`).
    - Active Delegation Unstaking & Harvest Locks rendered directly in `#vault-unbonding-locks-window` (`ml-scroll-window ml-scroll-window--hints max-h-60 overflow-y-auto`, `tabIndex={0}`, `role="region"`, `aria-label="Active Delegation Unstaking and Harvest Locks"`, wrapping inner 2-column grid of all `activeVaultUnbondingLocks`, removing `showAllVaultUnbondingLocks` state and `"Show all"` toggle).
    - Pending Cold Decommission Requests chip bar capped with `ml-scroll-window max-h-28 overflow-y-auto pr-1`.

- [ ] **Step 1: Update `src/components/AuditLogs.tsx` with bounded scrollable windows and region accessibility**

Preserve all existing countdown math, `countdownAnchorKey`, `[hasLiveUnbonding, hasImminentUnbonding]`, CSV/JSON exports, and `escapeCsvSafe` verbatim.

- [ ] **Step 2: Update `src/components/WalletsVault.tsx` with bounded scrollable windows and sticky registry header**

Preserve all existing vault mutation locks (`runVaultMutation`, `busyActionRef`, `anyVaultMutationBusy`), `writeClipboardTextSafe`, Cold Decommission WYSIWYS decoder, callback origin selector, live pool countdown precedence, and `openUserDataFolder` wiring verbatim.

- [ ] **Step 3: Run type-check**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npx tsc --noEmit`
Expected: Exit 0.

---

### Task 3: Overview (`CommandCenter.tsx`) — Non-Collapsible Scrollable Pools & Oversaturation Rules + Popover Inner-Scroll Handling

**Files:**
- Modify: `src/components/CommandCenter.tsx`

**Interfaces:**
- Consumes: `.ml-scroll-window`, `.ml-scroll-window--hints` from `src/index.css`; `orderOverviewPools`, `partitionOverviewUnbondingLocks`, `summarizePoolMaturityPopover`, `formatSaturationPct`, `formatDilutionPct` from `src/shared/collapsibleSections.ts`.
- Produces:
  - Always-visible **Active Staking Pools** section (`#active-staking-pools-panel`): static `<h2>` (no `aria-expanded` / `Hide`/`Show` button, no collapsed summary bar), persistent retiring status pills (`awaiting cold sign`, `unbonding`, `swept`), pinned right toolbar (`Pause Fleet`/`Resume Fleet` + `Deploy Mainnet Pool`), and `#active-staking-pools-window` (`data-scroll-window="active-pools"`, `ml-scroll-window ml-scroll-window--hints max-h-[480px] overflow-y-auto rounded-xl border border-slate-800/90 bg-[#0b1120] p-3`, `tabIndex={0}`, `role="region"`, `aria-label="Active Staking Pools"`) wrapping `#staking-pools-grid`.
  - Upgraded `PoolMaturityPopover` scroll listener using document capture-phase passive listener (`document.addEventListener('scroll', handleScroll, { passive: true, capture: true })`): ignores scrolls originating inside `popoverRef.current`, and dismisses cleanly when `triggerRef.current` clips past the enclosing `[data-scroll-window]` rect OR the sticky header / viewport bounds.
  - Always-visible **Global & Per-Pool Oversaturation Hold Rules** section (when `advancedMode === true`): static `<h2>` with `Apply Policy to All Pools` button always accessible in header (plus inline `N in hold` pill when `inHoldCount > 0`), global threshold/hold cards pinned above, and `#oversaturation-pools-window` (`ml-scroll-window ml-scroll-window--hints max-h-64 overflow-y-auto rounded-lg border border-slate-800 bg-[#0b1120]`, `tabIndex={0}`, `role="region"`, `aria-label="Per-Pool Oversaturation Hold Rules"`) wrapping an inner `divide-y divide-slate-800` list of pools.
  - Always-visible **Recent Activity Feed** (remove `feedOpen` state and collapse button) inside `#recent-activity-feed-window` (`ml-scroll-window ml-scroll-window--hints max-h-72 overflow-y-auto border-t border-slate-800`, `tabIndex={0}`, `role="region"`, `aria-label="Recent Activity Feed"`), plus consistent `.ml-scroll-window` + region semantics on Auto-Fill per-pool table (`z-10` sticky `<thead>`) and Auto-Fill recent transfers.
  - Clean removal of unused `initialActivePoolsOpen`, `initialOversatRulesOpen`, `activePoolsOpen`, `oversatRulesOpen`, `toggleActivePoolsOpen`, `toggleOversatRulesOpen`, and `feedOpen` from `CommandCenter.tsx`.

- [ ] **Step 1: Upgrade `PoolMaturityPopover` scroll handling in `src/components/CommandCenter.tsx`**

Update the `useEffect` scroll handler in `PoolMaturityPopover` to capture scroll events from inner `[data-scroll-window]` ancestors while ignoring scrolls inside `popoverRef.current`.

- [ ] **Step 2: Convert Active Staking Pools and Oversaturation Hold Rules to non-collapsible bounded scrollable windows and polish remaining CommandCenter scroll boxes**

Preserve every ARIA label (`Top Up Self-Delegation for ...`, `Unstake Self-Delegation for ...`, `Sweep Self-Delegation for ...`, `Decommission ...`, `aria-describedby="fleet-staking-btn-desc"`), saturation `aria-valuetext`, `orphan-unbonding-locks-strip`, `liveActionSubmittingRef`, and `liveActionStaleNotice`.

- [ ] **Step 3: Run type-check**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npx tsc --noEmit`
Expected: Exit 0 (or identify only the expected prop removals in verification scripts updated in Task 4).

---

### Task 4: Regression Test Updates, Full 22-Suite Verification, Live Chromium Visual/DOM Audit & Independent Code Review

**Files:**
- Modify: `scripts/verify-collapsible-and-compact-pools.ts`
- Modify: `scripts/verify-rewards-blocks-accuracy.ts`
- Modify: `scripts/verify-unbonding-countdown.ts`

**Interfaces:**
- Consumes: Task 1–3 outputs (`src/index.css`, `src/components/AuditLogs.tsx`, `src/components/WalletsVault.tsx`, `src/components/CommandCenter.tsx`).
- Produces: Updated regression coverage verifying all bounded scroll windows, non-collapsible Active Staking Pools and Oversaturation Hold Rules, sticky table headers, `.ml-scroll-window` CSS rules & fallbacks, and popover inner-scroll capture guard; full green `npm test` + `npm run build` + live Chromium CDP audit + independent reviewer audit sign-off.

- [ ] **Step 1: Update `scripts/verify-collapsible-and-compact-pools.ts`, `scripts/verify-rewards-blocks-accuracy.ts`, and `scripts/verify-unbonding-countdown.ts`**

- Update `verify-collapsible-and-compact-pools.ts`:
  - Keep unit tests for `src/shared/collapsibleSections.ts` helpers intact.
  - Replace assertions expecting Active Staking Pools & Oversaturation Hold Rules collapse buttons (`aria-expanded` / collapsed summary bar) with assertions verifying:
    - Neither Active Staking Pools nor Oversaturation Hold Rules renders `aria-expanded` / `Hide`/`Show` toggle buttons.
    - `#active-staking-pools-window` (`data-scroll-window="active-pools"`, `ml-scroll-window`, `max-h-[480px]`, `tabindex="0"`, `role="region"`) wraps `#staking-pools-grid` with retiring status pills always visible in header.
    - `#oversaturation-pools-window` (`ml-scroll-window`, `max-h-64`, `tabindex="0"`, `role="region"`) wraps the per-pool rules list while `Apply Policy to All Pools` is always rendered in Advanced mode.
    - `AuditLogs` renders `#tax-accounting-ledger-window` (all loaded rows, not capped at 15, sticky `z-10` `<thead>`), `#unbonding-maturity-queue-window` (`ml-scroll-window`, `max-h-80`, `tabindex="0"`, `role="region"`), and `#audit-rpc-log-window`.
    - `WalletsVault` renders `#custody-registry-pools-window` (`ml-scroll-window`, `max-h-80`, opaque sticky `z-10` `<thead>`) and `#vault-unbonding-locks-window` (`ml-scroll-window`, `max-h-60`, all active locks without `"Show all"` button).
    - `src/index.css` defines `.ml-scroll-window`, `scrollbar-color`, `scrollbar-width: thin`, `@media (prefers-contrast: more)`, `@supports not (scrollbar-color: auto)` with `scrollbar-width: auto`, `.ml-scroll-window--hints`, and `container-type: scroll-state`.
    - `CommandCenter.tsx` `PoolMaturityPopover` uses capture-phase scroll listener ignoring `popover.contains(event.target)` and checking `[data-scroll-window]` bounds.
    - LF-only & UTF-8 without BOM check covers all modified files (`src/index.css`, `src/components/AuditLogs.tsx`, `src/components/WalletsVault.tsx`, `src/components/CommandCenter.tsx`, and test files).
- Update `verify-rewards-blocks-accuracy.ts` to remove dead `initialActivePoolsOpen` prop from `renderCommandCenter` while preserving all `blocksSigned`, `summarizeActivePoolsCollapsed` parity with `TopSummaryRibbon`, saturation, and dilution assertions.
- Verify `verify-unbonding-countdown.ts` passes with zero regressions (and add assertions for `#unbonding-maturity-queue-window` and `#vault-unbonding-locks-window` if helpful).

- [ ] **Step 2: Run full test suite (`npm test`) and production build (`npm run build`)**

Run: `Set-Location c:\Mintlayer\ML_PoolOps; npm test; if ($LASTEXITCODE -eq 0) { npm run build }`
Expected: Exit 0 across `tsc --noEmit`, `build:electron`, all 22 `verify-*.ts` suites, and `vite build`.

- [ ] **Step 3: Run live headless Chromium visual & DOM layout audit across `1440x900`, `1280x720`, and `360x640`**

Boot a temporary local Express/Vite server + headless Chromium (Edge/Chrome) CDP audit script in a single command to render the real built frontend with mock state containing 12 mixed pools, 14 unbonding queue items, 25 tax ledger events, 12 custody registry pools, and 10 active vault delegation locks across:
- `Overview` (Simple & Advanced)
- `Wallets & Custody`
- `Activity & Tax`
Assert via live DOM metrics:
- Each bounded scroll window has `clientHeight <= configuredMaxPx` and `scrollHeight > clientHeight` (actually scrollable!), and actually scrolls when `scrollTop` is set.
- With small state (2 pools, 1 lock), containers hug content (`scrollHeight <= clientHeight`, no wasted space).
- Sticky `<thead>` stays at top (`theadRect.top === containerRect.top` within 1px) after scrolling `#tax-accounting-ledger-window` and `#custody-registry-pools-window`.
- Opening `PoolMaturityPopover` inside `#active-staking-pools-window` causes 0px grid layout shift, stays within viewport bounds, stays open when scrolling inside the popover itself, and dismisses cleanly when `#active-staking-pools-window` scrolls the trigger out of view.
- Keyboard `focus()` lands cleanly on each `tabIndex={0}` scroll region; zero `console.error` or uncaught exceptions.

- [ ] **Step 4: Independent code-review audit**

Dispatch a fresh `research` subagent (independent code reviewer) against `git diff` + spec + global constraints to audit every change for bugs, accessibility gaps, CSS pitfalls, LF/no-BOM hygiene, and security invariants. Resolve any findings and re-run `npm test` + `npx tsc --noEmit` + `npm run build`.
