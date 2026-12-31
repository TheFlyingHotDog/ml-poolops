# Confined Scrollable Windows for Growing Lists — Design Spec

## Intent & Why
As Mainnet staking fleets, unbonding queues, and custody registries grow, unbounded lists stretch multiple tabs vertically and force excessive page scrolling. At the same time, hiding **Active Staking Pools** or **Global & Per-Pool Oversaturation Hold Rules** behind collapsible drawers hides live fleet controls instead of keeping them steadily accessible at a predictable height. Confining every growable list in ML-PoolOps to its own bounded inset scrollable window — modeled on the existing **Tax & Accounting Event Ledger** — keeps every tab compact, scannable, and predictable regardless of fleet size.

## Goals, Non-Goals & Anti-Goals
- **Goals:**
  1. Introduce one shared scrollable-window style system (`.ml-scroll-window` + `.ml-scroll-window--hints`) in `src/index.css` with WCAG 1.4.11 compliant scrollbar contrast (`>= 3:1`), standard `scrollbar-color` / `scrollbar-width: thin`, `@supports not (scrollbar-color: auto)` WebKit fallback, `@media (prefers-contrast: more)` high-contrast override, `overscroll-behavior: contain`, subtle vertical scroll-state edge shadows, and keyboard-focusable scroll regions (`tabIndex={0}`, `role="region"`).
  2. **Activity & Tax (`AuditLogs.tsx`):** Confine **Unbonding & Unstaking Maturity Queue (Pools & Delegations)** inside a bounded inset scrollable window (`max-h-80`, `#unbonding-maturity-queue-window`) matching the Tax Ledger above it; polish **Tax & Accounting Event Ledger** (removing the 15-row slice cap so all loaded ledger rows are scrollable while preserving `max-h-60` and sticky `<thead>`) and **Filterable Autonomous RPC & Security Ledger** with the shared scroll-window classes and region semantics.
  3. **Overview (`CommandCenter.tsx`):**
     - Convert **Active Staking Pools** from collapsible to always-visible inside a bounded inset scrollable window (`max-h-[480px]`, `#active-staking-pools-window`) wrapping `#staking-pools-grid`, with the section header, retiring status pills, `Pause Fleet`/`Resume Fleet`, `Deploy Mainnet Pool`, and status banners pinned cleanly outside above the scrollport.
     - Update `PoolMaturityPopover` scroll handling so scrolling inside `#active-staking-pools-window` dismisses an open popover cleanly if its trigger clips out of the scrollport, while scrolling inside the popover itself never prematurely dismisses it.
     - Convert **Global & Per-Pool Oversaturation Hold Rules** (Advanced mode) from collapsible to always-visible when Advanced mode is active, confining its per-pool overrides list inside a bounded scrollable window (`max-h-64`, `#oversaturation-pools-window`) while keeping global threshold/hold controls and `Apply Policy to All Pools` pinned above it.
     - Remove the collapsible toggle from **Recent Activity Feed** so it stays always visible inside its bounded scrollable window (`max-h-72`, `#recent-activity-feed-window`), and apply consistent `.ml-scroll-window` polish and region semantics to existing bounded windows (`Auto-Fill Redistribution Flow` per-pool table & recent transfers).
  4. **Wallets & Custody (`WalletsVault.tsx`):**
     - Confine **Pool & Wallet Custody Registry (Private Keys Masked)** pools table inside a bounded vertical + horizontal scrollable window (`max-h-80`, `#custody-registry-pools-window`) with a solid opaque sticky `<thead>` (`sticky top-0 z-10 bg-[#111827]`).
     - Replace the unbounded `"Show all N"` expansion on **Active Delegation Unstaking & Harvest Locks** inside the Custody Registry card with a bounded scrollable window (`max-h-60`, `#vault-unbonding-locks-window`) showing all active locks without page growth.
     - Cap **Pending Cold Decommission Requests** chip wrap (`max-h-28`) and apply shared scroll-window polish to **Account 0 Addresses**.
- **Non-Goals:**
  - Do not change backend orchestrator state, Companion API payloads, unbonding countdown math, CSV/JSON export formats, or security invariants (`127.0.0.1`, DPAPI, Mainnet address gating).
  - Do not alter Mobile Companion or System & Settings layouts (neither contains unbounded growing lists).
- **Anti-Goals:**
  - Never use fixed heights (`h-[...]`) that leave empty dead space when lists have only 0–3 items; always use `max-h-*` so short lists hug their content naturally.
  - Never let sticky table headers use translucent backgrounds that allow scrolled rows to bleed through.
  - Never let inner-scroll containers trap or orphan open `PoolMaturityPopover` panels, or let scrolling inside a popover accidentally dismiss it.
  - Never animate `scrollbar-color` or break `@supports not (scrollbar-color: auto)` WebKit fallbacks.

## Constraints
- **Electron / React 19 / Tailwind CSS v4** desktop app (`ML-PoolOps`), strictly local-only (`127.0.0.1`), LF-only UTF-8 without BOM on all source and test files.
- **Modern Web Guidance (Scrollbar Styling, Scrollability Affordance Hints, High Contrast, Responsive Tables):**
  - `--scrollbar-thumb: #64748b` over `--scrollbar-track: #0b1120` (`3.92:1` contrast, `3.66:1` against `#111827`, meeting WCAG 1.4.11 `>= 3:1`).
  - `@media (prefers-contrast: more)` override (`#e2e8f0` on `#020617`).
  - `@supports not (scrollbar-color: auto)` resetting `scrollbar-width: auto` before styling `::-webkit-scrollbar` so legacy WebKit/Blink engines never suppress custom scrollbars.
  - `.ml-scroll-window--hints` applies vertical scroll-state shadows via `container-type: scroll-state` (`::before`/`::after` sticky pseudo-elements with negative margins) and `@supports not (container-type: scroll-state)` `animation-timeline: scroll()` fallback — strictly on block-layout wrappers (never directly on multi-column grids or `divide-y` elements, and never overlapping sticky table headers).
  - Keyboard-focusable scroll regions (`tabIndex={0}`, `role="region"`, `aria-label`) with visible `focus-visible` outline.

## Approaches Considered
- **Option A (Selected — Unified bounded `max-h-*` scroll windows across all growable lists, removing Active Pools & Oversat Rules collapsibility):** Every growable list uses `.ml-scroll-window` with tailored density caps (`max-h-[480px]` for 3-col pool cards, `max-h-80` for Maturity Queue & Custody Registry table, `max-h-64` for Oversat per-pool rules, `max-h-60` for Tax Ledger & Vault unbonding locks, `max-h-28` for pending decomm chips). Headers and actions remain pinned outside; short lists shrink to content naturally.
- **Option B (Rejected — Pagination / "Show more" toggles):** Forces extra clicks to scan across pools/locks, still stretches the page vertically when expanded, and behaves inconsistently with the Tax Ledger reference pattern.

## Verification & Multi-Angle Audit Plan
1. **Unit, SSR & CSS Regression Suites:** Update `scripts/verify-collapsible-and-compact-pools.ts`, `scripts/verify-rewards-blocks-accuracy.ts`, and `scripts/verify-unbonding-countdown.ts` to assert the new non-collapsible scrollable windows, sticky table headers, `.ml-scroll-window` CSS rules & fallbacks, and popover inner-scroll dismissal logic; run all 22 suites via `npm test` + `npx tsc --noEmit` + `npm run build`.
2. **Live Headless Chromium Visual & DOM Audit:** Render all affected tabs (`Overview` Simple + Advanced, `Wallets & Custody`, `Activity & Tax`) with large populated datasets (12+ pools, 15+ unbonding queue items, 20+ tax ledger rows, 12+ custody registry pools & delegation locks) at `1440x900`, `1280x720`, and `360x640`; verify bounded `clientHeight < scrollHeight` scrolling, sticky `<thead>` retention on scroll, `PoolMaturityPopover` anchor tracking + inner-scroll clip dismissal + popover self-scroll preservation, keyboard Tab focusability, and zero console errors.
3. **Independent Code Review Audit:** Dispatch a fresh reviewer subagent against the full `git diff` to verify accessibility, edge cases, LF/no-BOM hygiene, and security invariants.
