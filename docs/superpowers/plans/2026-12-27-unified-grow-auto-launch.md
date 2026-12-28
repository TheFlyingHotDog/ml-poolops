# Unified "Compound & Grow Fleet" & Opt-In Mainnet Auto-Launch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Merge the `Compound & Auto-Grow` and `Auto-Fill Existing Pools` UI cards into a single **Compound & Grow Fleet** card with two independent toggle switches (`Auto-Fill Existing Pools` and `Auto-Launch New Pools`), and implement safe, opt-in autonomous Mainnet pool creation (`staking_create_pool`) that creates and fills pools sequentially up to `Max Pool Cap`.

**Architecture:** Preserve the existing orthogonal backend unions (`RewardStrategyMode` and `PoolLaunchBehavior`) for zero-breakage compatibility with Companion APIs and saved profiles, gating autonomous Mainnet `staking_create_pool` behind an explicit `confirmAutoLaunch: true` API/engine contract, persisted `autoLaunchConfirmedAt` consent timestamp, strict in-flight transaction serialization (`CREATING_POOL` + `pendingSelfDelegationTxByPool` + same-tick dispatch), and fail-closed timeout/custody guards. On the frontend, collapse the 3-card strategy selector into 2 top-level cards (`Sweep to Main Wallet` vs. `Compound & Grow Fleet`) with accessible `role="switch"` controls and a dedicated `AutoLaunchConfirmModal`.

**Tech Stack:** TypeScript 5.x, Node 22 / Express 4, React 19 + Tailwind CSS v4, Electron 45, `tsx` verification scripts (`node:assert/strict` + `react-dom/server`).

**Spec:** [docs/superpowers/specs/2026-12-27-unified-grow-auto-launch-design.md](../specs/2026-12-27-unified-grow-auto-launch-design.md)

## Global Constraints

- Strict `127.0.0.1` loopback binding; desktop `/api/*` requires session token + `X-PoolOps-HUD: 1` anti-CSRF header.
- Official `wallet-rpc-daemon` JSON-RPC 2.0 named-parameter objects only (`account: 0`, `{ decimal: "..." }`, `options: {}`).
- Strict Mainnet Bech32m address gating (`['mtc']`, `['mpool']`, `['mdelg']`); Hot / Main / Cold custody separation enforced fail-closed before every `staking_create_pool`.
- All persisted profile and timeout state stored strictly inside `%LOCALAPPDATA%\ML-PoolOps\user-data\` via atomic writes (`writeJsonAtomically`, `0o600` / NTFS ACLs).
- Preserve LF / UTF-8 (no BOM) across all TypeScript/TSX files.
- Fresh installs and legacy profiles without `autoLaunchConfirmedAt` must always default/coerce to `launchBehavior: 'manual_hold'`.
- `npx tsc --noEmit`, full `npm test`, and desktop production builds (`npm run build`, `npm run build:server`, `npm run build:electron`) must pass with 0 errors.

## Review Focus

1. **Corrupt or unconfirmed `user-profile.json` boot hydration** (`launchBehavior: "auto_launch"` with missing/invalid `autoLaunchConfirmedAt`, with `rewardStrategyMode: "sweep_to_wallet"`, or with invalid/matching `coldDecommissionAddress`) must coerce safely to `manual_hold` and `autoLaunchConfirmedAt: null` — pinned in Task 1.
2. **Manual `Launch Ready Pool` or `Deploy Mainnet Pool` RPC timeout while `Auto-Launch` is ON** must still record `pendingPoolCreateTimeoutAtMs` (10m hold-off) and revert `launchBehavior` to `manual_hold` so Step 4 cannot double-create 30s later — pinned in Task 2.
3. **Final pool (`activeCount === maxPoolCap`) Auto-Fill `delegation_stake` unconfirmed in mempool** must hold `evaluateAutoFillStatus()` in `awaiting_pool_or_funds` (never premature `saturated_at_cap`) so Auto-Fallback does not flip to `sweep_to_wallet` before confirmation — pinned in Task 2.
4. **Turning `Auto-Fill` OFF while `Auto-Launch` is ON (including at `activeCount === maxPoolCap`)** must pause `Auto-Launch` to `manual_hold` and must NOT silently bump `maxPoolCap` — pinned in Task 1.
5. **Atomic validation & cooldown rejection on `POST /api/reward-strategy`** (invalid sibling field in same payload leaves `launchBehavior` unchanged; re-enabling `auto_launch` during active 10m pool-create timeout returns HTTP `409` with remaining seconds) — pinned in Task 1 & Task 2.

---

## File Structure Map

| File | Responsibility |
|---|---|
| `src/shared/types.ts` | Add `autoLaunchConfirmedAt`, `autoLaunchPausedReason`, `autoLaunchLastCreatedAt`, `autoLaunchTimeoutCooldownRemainingSec` to `RewardStrategyState`. |
| `src/server/orchestratorMath.ts` | Export `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS = 10 * 60_000` and `AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS = 60_000`. |
| `src/server/userDataStore.ts` | Persist and validate `autoLaunchConfirmedAt` and `autoLaunchPausedReason` in `PersistedUserProfile` with fail-closed legacy coercion. |
| `src/server/mainnetAutopilotService.ts` | Persist/manage `pendingPoolCreateTimeoutAtMs`, implement `hasActivePoolCreateTimeout()` / `getPoolCreateTimeoutRemainingSec()`, enforce in-flight fill & ambiguous-timeout awareness in `evaluateAutoFillStatus()`, implement confirmed autonomous `staking_create_pool` in `tryAutoSpawnPoolFromReserveUnlocked()` + `stepMainnetAutopilot()` Step 4, classify timeout/locked/transient/hard errors, and auto-advance `autoFillTargetPoolId` in `selected_pool` mode. |
| `src/server/mainnetSyncService.ts` | Clear `pendingPoolCreateTimeoutAtMs` when a newly confirmed `mpool1…` pool is discovered on-chain. |
| `src/server/orchestratorEngine.ts` | Hydrate/persist new fields, enforce `confirmAutoLaunch: true` + Cold custody + timeout hold-off in `updateRewardStrategy()`, pause Auto-Launch on Sweep switch/fallback, Auto-Fill OFF, and Cold address edit (`updateWalletAddresses()`), populate `autoLaunchTimeoutCooldownRemainingSec` in `recomputeDerivedState()`. |
| `server.ts` | Validate `confirmAutoLaunch` on `POST /api/reward-strategy` and map timeout hold-off rejections to HTTP `409`. |
| `src/lib/api.ts` | Add `confirmAutoLaunch?: boolean` to `api.updateRewardStrategy`. |
| `src/components/CommandCenter.tsx` | Merge `Compound & Auto-Grow` and `Auto-Fill Existing Pools` into 1 **Compound & Grow Fleet** card (2-card radio grid), add `Auto-Fill Existing Pools` & `Auto-Launch New Pools` `role="switch"` toggles, add `AutoLaunchConfirmModal`, update `AutoFillModeConfirmModal`, handle `Sweep → Grow` at-cap transitions, show `autoLaunchPausedReason` banner & live launch behavior footer. |
| `src/App.tsx` | Forward `confirmAutoLaunch` in `onUpdateRewardStrategy`, and disclose armed Auto-Launch (`staking_create_pool`) in the `Enable Live Mainnet Autopilot` confirmation modal. |
| `src/components/WalletsVault.tsx` | Show inline warning notice when Auto-Launch is armed that saving a new Cold Decommission address will pause Auto-Launch until re-confirmed. |
| `src/components/OperatorGuideModal.tsx` | Update Sections 1–3 to document the unified **Compound & Grow Fleet** card and both toggle switches. |
| `scripts/verify-auto-launch.ts` | New comprehensive verification suite covering API/engine confirmation, persistence, end-to-end Auto-Fill+Auto-Launch & Auto-Grow+Auto-Launch cycles, timeout/error/custody guards, and SSR UI rendering. |
| `scripts/verify-wave1-orchestrator.ts`, `scripts/verify-audit-fixes.ts`, `scripts/verify-overview-clarity.ts`, `scripts/verify-autofill-and-topup.ts` | Update assertions that previously assumed `auto_launch` was unconditionally impossible, while preserving every P0-2 / M11 fail-closed invariant. |
| `package.json` | Add `tsx scripts/verify-auto-launch.ts` to `npm test`. |

---

### Task 1: Shared Types, Persistence & Explicit Opt-In API/Engine Confirmation Contract

**Files:**
- Modify: `src/shared/types.ts:27-88`
- Modify: `src/server/orchestratorMath.ts:20-35`
- Modify: `src/server/userDataStore.ts:280-315, 1175-1205`
- Modify: `src/server/orchestratorEngine.ts:825-885, 1025-1105, 2493-2538, 2975-3015, 3982-4060, 4180-4395, 5792-5845`
- Modify: `server.ts:740-975`
- Modify: `src/lib/api.ts:185-215`
- Create: `scripts/verify-auto-launch.ts` (Suite 1)
- Modify: `scripts/verify-wave1-orchestrator.ts:624-640`, `scripts/verify-audit-fixes.ts:1365-1415`, `scripts/verify-overview-clarity.ts:620-640`

**Interfaces:**
- Produces:
  - `RewardStrategyState` fields: `autoLaunchConfirmedAt: string | null`, `autoLaunchPausedReason: string | null`, `autoLaunchLastCreatedAt: string | null`, `autoLaunchTimeoutCooldownRemainingSec: number | null`.
  - `orchestratorMath.ts` constants: `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS = 10 * 60_000`, `AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS = 60_000`.
  - `PersistedUserProfile` fields: `autoLaunchConfirmedAt?: string | null`, `autoLaunchPausedReason?: string | null`.
  - `OrchestratorEngine.updateRewardStrategy(partial: { ...; launchBehavior?: PoolLaunchBehavior; confirmAutoLaunch?: boolean }): { ok: boolean; error?: string; statusCode?: number }`.
  - `api.updateRewardStrategy(partial: { ...; confirmAutoLaunch?: boolean }): Promise<OrchestratorState>`.

- [ ] **Step 1: Write Suite 1 failing tests in `scripts/verify-auto-launch.ts`**

Create `scripts/verify-auto-launch.ts` with Suite 1 testing:
1. Fresh engine starts with `launchBehavior === 'manual_hold'`, `autoLaunchConfirmedAt === null`, `autoLaunchPausedReason === null`, `autoLaunchLastCreatedAt === null`, `autoLaunchTimeoutCooldownRemainingSec === null`.
2. Unconfirmed `engine.updateRewardStrategy({ launchBehavior: 'auto_launch' })` returns `{ ok: false }`, keeps `launchBehavior === 'manual_hold'`, and does NOT partially mutate sibling fields in the same payload (e.g. `customLaunchThresholdMl` or `autoFillTargetPoolId`).
3. Confirmed `launchBehavior: 'auto_launch', confirmAutoLaunch: true` fails when Cold Decommission address is blank/invalid, fails when effective mode is `'sweep_to_wallet'`, and succeeds once valid Main/Cold addresses are saved in `'hold_and_accumulate'` or `'auto_fill_pools'`, setting `autoLaunchConfirmedAt` (valid ISO) and persisting to `user-profile.json`.
4. Turning `Auto-Fill` OFF (`auto_fill_pools` → `hold_and_accumulate`) while `Auto-Launch` is ON reverts `launchBehavior` to `'manual_hold'`, clears `autoLaunchConfirmedAt`, sets `autoLaunchPausedReason`, and at `activeCount === maxPoolCap` does NOT silently bump `maxPoolCap` (falls back cleanly to `sweep_to_wallet`).
5. Turning `Auto-Fill` ON (`hold_and_accumulate` → `auto_fill_pools`) while `Auto-Launch` is ON preserves `launchBehavior === 'auto_launch'` and `autoLaunchConfirmedAt`.
6. Switching to `sweep_to_wallet` (manually or via Auto-Fallback) resets `launchBehavior === 'manual_hold'` and `autoLaunchConfirmedAt === null`.
7. Updating `coldDecommissionAddress` via `updateWalletAddresses()` to a different valid `mtc1…` address while `launchBehavior === 'auto_launch'` pauses Auto-Launch (`manual_hold`, `autoLaunchConfirmedAt === null`, non-null `autoLaunchPausedReason`), while re-saving the identical Cold address does NOT pause it.
8. Boot hydration / restart persistence:
   - Confirmed `user-profile.json` (`launchBehavior: 'auto_launch'` + valid ISO `autoLaunchConfirmedAt` + valid Cold addr + non-sweep mode) rehydrates as `'auto_launch'`.
   - Legacy profile (`launchBehavior: 'auto_launch'` with missing/invalid `autoLaunchConfirmedAt`), or confirmed profile combined with `rewardStrategyMode: 'sweep_to_wallet'`, or invalid/matching Cold address all coerce to `'manual_hold'` and `autoLaunchConfirmedAt: null`.
   - Persisted `autoLaunchPausedReason` survives restart cleanly.
9. Live loopback Express `POST /api/reward-strategy` check (spawning or testing route handler rules): `launchBehavior: 'auto_launch'` without `confirmAutoLaunch: true` returns HTTP `400`; with `confirmAutoLaunch: true` returns HTTP `200` and persists.

- [ ] **Step 2: Run Suite 1 to verify it fails**

Run: `npx tsx scripts/verify-auto-launch.ts`
Expected: FAIL (new fields missing / unconfirmed `auto_launch` returns `ok: true` with forced `manual_hold` instead of rejecting).

- [ ] **Step 3: Add constants & types in `src/server/orchestratorMath.ts` and `src/shared/types.ts`**

- In `src/server/orchestratorMath.ts`: export `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS = 10 * 60_000` and `AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS = 60_000`.
- In `src/shared/types.ts`: add `autoLaunchConfirmedAt: string | null`, `autoLaunchPausedReason: string | null`, `autoLaunchLastCreatedAt: string | null`, and `autoLaunchTimeoutCooldownRemainingSec: number | null` to `RewardStrategyState`.

- [ ] **Step 4: Update persistence in `src/server/userDataStore.ts`**

- Add `autoLaunchConfirmedAt?: string | null` and `autoLaunchPausedReason?: string | null` to `PersistedUserProfile`.
- In `loadUserProfile()`: validate `autoLaunchConfirmedAt` (non-empty string <= 64 chars with finite `Date.parse`, else `null`), validate `autoLaunchPausedReason` (trimmed string <= 400 chars, no control chars, else `null`), and only return `launchBehavior: 'auto_launch'` when `parsed.launchBehavior === 'auto_launch'`, valid `autoLaunchConfirmedAt` is present, and `rewardStrategyMode !== 'sweep_to_wallet'`; otherwise coerce to `'manual_hold'` (and `autoLaunchConfirmedAt: null`).

- [ ] **Step 5: Implement confirmation contract, safe transitions & Cold-edit revocation in `src/server/orchestratorEngine.ts`, `server.ts`, and `src/lib/api.ts`**

- Initialize the 4 new `RewardStrategyState` fields to `null` in `OrchestratorEngine` constructor and hydrate from `savedProfile` (re-checking Cold address validity and `cold !== main` before allowing `auto_launch`).
- Include `autoLaunchConfirmedAt` and `autoLaunchPausedReason` in `buildPersistedUserProfilePayload()`.
- In `updateRewardStrategy(partial)` — validate **all** inputs atomically BEFORE mutating `rs` (move launchBehavior/confirmAutoLaunch/Cold/mode validation before mutations so rejected requests leave zero partial edits!):
  - Reject `launchBehavior: 'auto_launch'` if `partial.confirmAutoLaunch !== true` (`statusCode: 400`), if effective mode is `'sweep_to_wallet'` (`statusCode: 400`), if `coldDecommissionAddress` fails `validateMintlayerAddress(cold, ['mtc'])` or matches `mainWalletDepositAddress` (`statusCode: 400`), or if `this.mainnetAutopilotService.hasActivePoolCreateTimeout()` is true (`statusCode: 409`, message includes remaining seconds).
  - On switching `mode` to `'sweep_to_wallet'` (both in `updateRewardStrategy` and in `recomputeDerivedState` Auto-Fallback): set `rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, `rs.autoLaunchPausedReason = null`.
  - On switching `auto_fill_pools` → `hold_and_accumulate`:
    - Do NOT auto-bump `maxPoolCap` (only auto-bump when entering `hold_and_accumulate` from `sweep_to_wallet` with `activeCount >= rs.maxPoolCap`).
    - If `rs.launchBehavior === 'auto_launch'` and caller did not explicitly re-confirm `launchBehavior: 'auto_launch', confirmAutoLaunch: true`, revert to `manual_hold`, clear `autoLaunchConfirmedAt = null`, set `autoLaunchPausedReason = 'Paused Auto-Launch when Auto-Fill Existing Pools was turned OFF. Re-enable Auto-Launch if you want Autopilot to create new pools without filling existing pools first.'`, and log an audit warning.
- In `updateWalletAddresses()`: capture `prevCold` before updating; if `rs.launchBehavior === 'auto_launch'` and `coldClean.toLowerCase() !== prevCold.toLowerCase()`, pause Auto-Launch (`manual_hold`, `autoLaunchConfirmedAt = null`, `autoLaunchPausedReason = 'Paused Auto-Launch because your Cold Decommission Address changed. Review and re-enable Auto-Launch to confirm the new Cold destination.'`), and log a `security` event.
- In `server.ts` (`POST /api/reward-strategy`): forward `confirmAutoLaunch: body.confirmAutoLaunch === true` when `body.confirmAutoLaunch !== undefined` (reject non-boolean `confirmAutoLaunch` with `400`), and use `result.statusCode ?? 400` on error.
- In `src/lib/api.ts`: add `confirmAutoLaunch?: boolean` to `api.updateRewardStrategy`.
- Update `scripts/verify-wave1-orchestrator.ts` (Suite 2: assert unconfirmed `updateRewardStrategy({ launchBehavior: 'auto_launch' })` returns `ok: false` and leaves `launchBehavior === 'manual_hold'`), `scripts/verify-overview-clarity.ts` (assert unconfirmed `auto_launch` fails closed while normal threshold update succeeds), and verify `scripts/verify-audit-fixes.ts` M11 passes unchanged (legacy profile without `autoLaunchConfirmedAt` still coerces to `manual_hold`).

- [ ] **Step 6: Run tests and verify pass**

Run: `npx tsc --noEmit && npx tsx scripts/verify-auto-launch.ts && npx tsx scripts/verify-wave1-orchestrator.ts && npx tsx scripts/verify-audit-fixes.ts && npx tsx scripts/verify-overview-clarity.ts`
Expected: PASS with 0 errors.

- [ ] **Step 7: Commit Task 1**

```bash
git add src/shared/types.ts src/server/orchestratorMath.ts src/server/userDataStore.ts src/server/orchestratorEngine.ts server.ts src/lib/api.ts scripts/verify-auto-launch.ts scripts/verify-wave1-orchestrator.ts scripts/verify-overview-clarity.ts
git commit -m "feat: add explicit opt-in Auto-Launch confirmation contract and persistence"
```

---

### Task 2: Autonomous Mainnet Pool Creation State Machine, Timeout Hold-Off & In-Flight Serialization

**Files:**
- Modify: `src/server/mainnetAutopilotService.ts:150-560, 835-1495, 2400-2737`
- Modify: `src/server/mainnetSyncService.ts:2235-2305, 3015-3030`
- Modify: `src/server/orchestratorEngine.ts:290-395, 2925-3015`
- Modify: `scripts/verify-auto-launch.ts` (Suite 2)
- Verify: `scripts/verify-autofill-and-topup.ts`

**Interfaces:**
- Consumes: Task 1 `RewardStrategyState` fields, `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS`, `AUTOPILOT_POOL_CREATE_TRANSIENT_BACKOFF_MS`.
- Produces on `MainnetAutopilotService`:
  - `hasActivePoolCreateTimeout(nowMs?: number): boolean`
  - `getPoolCreateTimeoutRemainingSec(nowMs?: number): number | null`
  - `recordPendingPoolCreateTimeout(nowMs?: number, reason?: string): void`
  - `clearPendingPoolCreateTimeout(): boolean`
  - `resetAutoLaunchRuntimeState(): void` (clears consecutive failure count and transient backoff when operator toggles/re-confirms)
- Produces on `MainnetSyncServiceHost`:
  - `clearPendingPoolCreateTimeout?: () => boolean` (called when a newly confirmed `mpool1…` pool is discovered on-chain).

- [ ] **Step 1: Add Suite 2 failing tests in `scripts/verify-auto-launch.ts`**

Add Suite 2 to `scripts/verify-auto-launch.ts` (using a mock loopback Node + Wallet RPC server following `verify-autofill-and-topup.ts` patterns) asserting:
1. **Auto-Fill ON + Auto-Launch ON full multi-pool lifecycle (`maxPoolCap: 3`, `customLaunchThresholdMl: 40_025`, `autoFillTargetSaturationPct: 100`):**
   - Pool #1 starts confirmed at 100% (`599,990 ML`), Staging has `1,500,000 ML`.
   - Tick 1: spawns Pool #2 (`CREATING_POOL`, 1 `staking_create_pool` call), `autoLaunchLastCreatedAt` populated.
   - Tick 2 (Pool #2 still `CREATING_POOL`): 0 new `staking_create_pool`, 0 `delegation_stake`.
   - Pool #2 confirms on-chain → Tick 3: Auto-Fills Pool #2 (`+559,990 ML` via `delegation_create` + `delegation_stake`) and spawns **0** `staking_create_pool` on the same tick.
   - Tick 4 (Pool #2 `delegation_stake` still in mempool): `evaluateAutoFillStatus().phase === 'awaiting_pool_or_funds'`, 0 `staking_create_pool`.
   - Pool #2 fill confirms on-chain → Tick 5: spawns Pool #3 (`activePools === 3 === maxPoolCap`), stays in `auto_fill_pools` (no premature Auto-Fallback).
   - Pool #3 confirms → Tick 6: Auto-Fills Pool #3 (`+559,990 ML`) → while fill is still in mempool, `autoFillPhase === 'awaiting_pool_or_funds'` and `mode` stays `'auto_fill_pools'` (NO premature `sweep_to_wallet` Auto-Fallback!).
   - Pool #3 fill confirms on-chain → Tick 7: `autoFillPhase === 'saturated_at_cap'` → Auto-Fallback switches `mode` to `'sweep_to_wallet'` AND resets `launchBehavior === 'manual_hold'`, `autoLaunchConfirmedAt === null`.
2. **Auto-Fill (`selected_pool`) + Auto-Launch ON:**
   - Pool #1 is selected and at 100%; Tick spawns Pool #2 → `rs.autoFillTargetPoolId` advances to Pool #2's `id` and persists to `user-profile.json`, so Pool #2 is filled to 100% before Pool #3 can launch.
3. **Auto-Fill OFF (`hold_and_accumulate`) + Auto-Launch ON (`customLaunchThresholdMl: 50_025`, i.e., `10,000 ML` self-delegation):**
   - Spawns Pool #1 → waits while `CREATING_POOL` → Pool #1 confirms + queues/stakes `10,000 ML` self-delegation → waits while `pendingSelfDelegationTxByPool` is in mempool → once confirmed, spawns Pool #2 up to `maxPoolCap`, then falls back to `sweep_to_wallet` and resets `launchBehavior === 'manual_hold'`.
4. **Ambiguous `staking_create_pool` timeout (BOTH autonomous AND manual `launchReadyPools` / `createMainnetPoolConfirmed`):**
   - Autonomous timeout immediately reverts `launchBehavior === 'manual_hold'`, `autoLaunchConfirmedAt === null`, sets `autoLaunchPausedReason`, persists `pendingPoolCreateTimeoutAtMs`, and `autoLaunchTimeoutCooldownRemainingSec > 0`.
   - Attempting to re-enable `auto_launch` with `confirmAutoLaunch: true` during the 10-minute cooldown returns `{ ok: false, statusCode: 409 }`.
   - Discovering a new confirmed `mpool1…` pool in `syncLiveMainnetFromWalletRpc` clears `pendingPoolCreateTimeoutAtMs` (`autoLaunchTimeoutCooldownRemainingSec === null`), allowing re-confirmation immediately.
   - Manual `launchReadyPools()` timeout while `Auto-Launch` is ON ALSO records `pendingPoolCreateTimeoutAtMs` and pauses `Auto-Launch`.
   - Persisted `pendingPoolCreateTimeoutAtMs` survives engine restart and keeps `auto_launch` coerced to `manual_hold` during cooldown.
5. **Ambiguous Auto-Fill `delegation_stake` timeout:**
   - Within 10m cooldown: holds `evaluateAutoFillStatus().phase === 'awaiting_pool_or_funds'` (no new pool launch, no premature `saturated_at_cap` fallback).
   - Past 10m cooldown (`dispatchedAtMs` aged > 10m): next `stepMainnetAutopilot` auto-pauses `Auto-Launch` (`manual_hold`, `autoLaunchPausedReason` mentions pool label) while still keeping `phase === 'awaiting_pool_or_funds'`.
6. **Error classification & safety gates:**
   - Transient UTXO/mempool error (`"Not enough confirmed UTXOs"`) keeps `launchBehavior === 'auto_launch'` and applies 60s backoff (second immediate tick does NOT call `staking_create_pool`).
   - Wallet locked error sets lock state `'locked'` and keeps `launchBehavior === 'auto_launch'`.
   - 3 consecutive hard RPC errors pause Auto-Launch back to `manual_hold` with `autoLaunchPausedReason`.
   - Custody failure (`Cold ∈ Hot` or `address_show` failure) pauses Auto-Launch immediately on 1st failure.
   - Operator-paused staking (`operatorPausedMainnetStaking === true`), PC Resource Guard cap, Low-Disk Emergency Brake, and dynamic gas + queued self-delegation reserve protection all block autonomous `staking_create_pool`.

- [ ] **Step 2: Run Suite 2 to verify it fails**

Run: `npx tsx scripts/verify-auto-launch.ts`
Expected: FAIL (Step 4 never calls `tryAutoSpawnPoolFromReserveUnlocked(false)`, timeout/in-flight guards not implemented yet).

- [ ] **Step 3: Implement timeout persistence, in-flight fill status, error classification & Step 4 auto-launch in `src/server/mainnetAutopilotService.ts`, `src/server/mainnetSyncService.ts`, and `src/server/orchestratorEngine.ts`**

- In `MainnetAutopilotService`:
  - Add state fields: `private pendingPoolCreateTimeoutAtMs: number | null = null`, `private autoLaunchConsecutiveFailures = 0`, `private autoLaunchBackoffUntilMs = 0`.
  - Persist & hydrate `pendingPoolCreateTimeoutAtMs` inside `pending-self-delegations.json` (prune if expired > `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS` on load).
  - Add `hasActivePoolCreateTimeout(nowMs)`, `getPoolCreateTimeoutRemainingSec(nowMs)`, `recordPendingPoolCreateTimeout(nowMs, pauseReason)`, `clearPendingPoolCreateTimeout()`, `resetAutoLaunchRuntimeState()`, and helper `pauseAutoLaunchWithReason(reason: string, severity?: 'warning' | 'critical')` that sets `rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, `rs.autoLaunchPausedReason = reason`, persists `user-profile.json`, and appends audit log.
  - In `evaluateAutoFillStatus()`:
    - Before returning `accumulating_next_pool` or `saturated_at_cap`, check if any eligible active target pool (selected pool in `selected_pool` mode, or any `STAKING_ACTIVE` pool in `lowest_saturation` mode) has a pending record in `this.pendingSelfDelegationTxByPool`:
      - If non-ambiguous (`!rec.ambiguousTimeout`), return `phase: 'awaiting_pool_or_funds'`, `hasUnfilledTarget: true`, `statusSummary: "Waiting for in-flight Auto-Fill delegation_stake on <label> to confirm on Mainnet (~2 min)."`
      - If `rec.ambiguousTimeout`, return `phase: 'awaiting_pool_or_funds'`, `hasUnfilledTarget: true`, `statusSummary: "Auto-Fill delegation_stake on <label> timed out without confirmation — sync wallet and verify pool balance."`
  - In `tryAutoSpawnPoolFromReserveUnlocked(forceManualLaunch = false)`:
    - Allow `!forceManualLaunch` on Mainnet when `state.autopilotEnabled && rs.launchBehavior === 'auto_launch' && Boolean(rs.autoLaunchConfirmedAt) && (rs.mode === 'hold_and_accumulate' || rs.mode === 'auto_fill_pools')`.
    - Enforce `!this.host.isOperatorPausedMainnetStaking()` when `!forceManualLaunch`.
    - Enforce dynamic gas reserve `Math.max(FEE_BUFFER_PER_POOL_ML, activePools.length * 0.5 + 2)` + sum of queued `pendingSelfDelegationTargetMl` + uncredited `ambiguousTimeout` self-delegation atoms on other pools.
    - Re-check `state.mode`, `epoch`, `state.autopilotEnabled`, and `rs.launchBehavior` (when `!forceManualLaunch`) after async `probeLiveDaemonWallet()` / `address_show` awaits before broadcasting `staking_create_pool`.
    - On `!createRpc.ok`:
      - Ambiguous timeout (`/timed out|timeout|abort|socket|econnreset/i`): call `recordPendingPoolCreateTimeout()` (for BOTH auto and manual calls!) and pause Auto-Launch if armed.
      - Wallet locked (`/locked|decrypt|passphrase/i`): mark wallet lock state `'locked'`, `lw.encryptionEnabled = true`.
      - When `!forceManualLaunch`: classify transient UTXO/mempool error (60s backoff) vs hard RPC error (increment `autoLaunchConsecutiveFailures`; pause Auto-Launch at `>= 3`).
    - On custody validation failure when `!forceManualLaunch`: pause Auto-Launch immediately on 1st failure.
    - On `staking_create_pool` success:
      - Clear `autoLaunchConsecutiveFailures = 0`, `autoLaunchBackoffUntilMs = 0`.
      - If `rs.mode === 'auto_fill_pools' && rs.autoFillPoolSelection === 'selected_pool'`, set `rs.autoFillTargetPoolId = newPool.id` and persist `user-profile.json`.
      - If `!forceManualLaunch`, set `rs.autoLaunchLastCreatedAt = new Date().toISOString()` and persist `user-profile.json`.
      - Call `await this.host.probeLiveDaemonWallet()` before returning so spendable balance reflects spent UTXOs immediately.
  - In `createMainnetPoolConfirmed()`: on ambiguous `staking_create_pool` timeout, also call `recordPendingPoolCreateTimeout()` and pause Auto-Launch if armed.
  - In `stepMainnetAutopilot()`:
    - Capture `const autoFillRes = await this.autoFillExistingPoolsUnlocked()`.
    - Step 4:
      - Check expired (>10m) `ambiguousTimeout` records on active Auto-Fill targets: if any exist while `rs.launchBehavior === 'auto_launch'`, call `pauseAutoLaunchWithReason(...)`.
      - Check gates: `!hasInFlightPoolCreation && !hasQueuedSelfDelegation && this.pendingSelfDelegationTxByPool.size === 0 && harvestsDispatchedThisTick === 0 && !(autoFillRes.stakedMl && autoFillRes.stakedMl > 0)`.
      - When ready (`hold_and_accumulate` or `auto_fill_pools` with `phase === 'accumulating_next_pool'`) and `activeCount < rs.maxPoolCap`:
        - If `rs.launchBehavior === 'auto_launch' && rs.autoLaunchConfirmedAt`: check `!isOperatorPausedMainnetStaking()`, `!hasActivePoolCreateTimeout()`, `Date.now() >= autoLaunchBackoffUntilMs`, and `confirmedSpendableAtoms >= requiredAtoms`, then call `await this.tryAutoSpawnPoolFromReserveUnlocked(false)`.
        - Else (`manual_hold`): keep existing Notify & Hold log behavior.
- In `MainnetSyncService`:
  - When a newly discovered `mpool1…` pool (neither previously matched by `poolAddress` nor decommissioned) is bound or created during `syncLiveMainnetFromWalletRpc`, invoke `this.host.clearPendingPoolCreateTimeout?.()`.
- In `OrchestratorEngine`:
  - Wire `clearPendingPoolCreateTimeout` to `MainnetSyncService` host, call `resetAutoLaunchRuntimeState()` when toggling `launchBehavior`, check `!hasActivePoolCreateTimeout()` on boot hydration and in `updateRewardStrategy`, and compute `rs.autoLaunchTimeoutCooldownRemainingSec = this.mainnetAutopilotService.getPoolCreateTimeoutRemainingSec()` in `recomputeDerivedState()`.

- [ ] **Step 4: Run verification suites**

Run: `npx tsc --noEmit && npx tsx scripts/verify-auto-launch.ts && npx tsx scripts/verify-autofill-and-topup.ts && npx tsx scripts/verify-wave1-orchestrator.ts`
Expected: PASS with 0 errors.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/server/mainnetAutopilotService.ts src/server/mainnetSyncService.ts src/server/orchestratorEngine.ts scripts/verify-auto-launch.ts
git commit -m "feat: implement autonomous Mainnet pool creation state machine and timeout guards"
```

---

### Task 3: Merged 2-Card "Compound & Grow Fleet" UI, Toggle Switches, Confirmation Modals & Operator Guide

**Files:**
- Modify: `src/components/CommandCenter.tsx:90-130, 250-420, 1410-1655, 2060-2160, 2870-3420, 4595-4625, 5650-5675`
- Modify: `src/App.tsx:570-610, 1575-1635`
- Modify: `src/components/WalletsVault.tsx:2660-2695`
- Modify: `src/components/OperatorGuideModal.tsx:180-370`
- Modify: `scripts/verify-auto-launch.ts` (Suite 3: SSR UI tests)
- Modify: `scripts/verify-autofill-and-topup.ts:1690-2040`
- Modify: `package.json:25` (wire `verify-auto-launch.ts` into `npm test`)

**Interfaces:**
- Consumes: Task 1 `api.updateRewardStrategy({ ..., confirmAutoLaunch?: boolean })` and `RewardStrategyState` fields (`autoLaunchConfirmedAt`, `autoLaunchPausedReason`, `autoLaunchLastCreatedAt`, `autoLaunchTimeoutCooldownRemainingSec`).
- Produces:
  - Exported `AutoLaunchConfirmModal` component (`AutoLaunchConfirmModalProps`) in `src/components/CommandCenter.tsx`.
  - Updated `CommandCenterProps['onUpdateRewardStrategy']` accepting `confirmAutoLaunch?: boolean`.

- [ ] **Step 1: Add Suite 3 SSR UI tests to `scripts/verify-auto-launch.ts`**

Add Suite 3 rendering via `renderToStaticMarkup`:
1. `CommandCenter` renders **2** strategy radio cards (`Sweep to Main Wallet` and `Compound & Grow Fleet`) — NOT 3 separate radio cards.
2. When **Compound & Grow Fleet** is active (`hold_and_accumulate` or `auto_fill_pools`), renders two `role="switch"` toggle buttons (`Auto-Fill Existing Pools` and `Auto-Launch New Pools`) with accurate `aria-checked` states for all 4 combinations (`OFF/OFF`, `OFF/ON`, `ON/OFF`, `ON/ON`).
3. Renders `autoLaunchPausedReason` banner when non-null, keeps **Launch Ready Pool** visible when `readyToLaunchPool: true` even when `launchBehavior === 'auto_launch'`, and displays live `Auto-Launch (Confirmed)` vs `Notify & Hold (Manual Go)` in Advanced parameters.
4. `AutoLaunchConfirmModal` renders Cold Decommission preview, per-pool sizing (`40,000 ML pledge + self + 25 ML fee`), Auto-Fill post-creation note when `mode === 'auto_fill_pools'`, `Max Pool Cap` remaining slots, Autopilot-OFF amber notice when `!autopilotEnabled`, blocks confirm button when Cold address is missing OR when `timeoutCooldownRemainingSec > 0`.
5. `AutoFillModeConfirmModal` reflects `Auto-Launch next pool` when `launchBehavior === 'auto_launch'` vs `Notify & Hold` when `manual_hold`.
6. `OperatorGuideModal` explains the merged **Compound & Grow Fleet** strategy and both toggle switches (`Auto-Fill Existing Pools` and `Auto-Launch New Pools`).
7. `WalletsVault` displays the Auto-Launch Cold-address-change pause notice when `launchBehavior === 'auto_launch'`.

- [ ] **Step 2: Run Suite 3 to verify it fails**

Run: `npx tsx scripts/verify-auto-launch.ts`
Expected: FAIL (`AutoLaunchConfirmModal` not exported, 3 radio cards instead of 2, switches missing).

- [ ] **Step 3: Implement merged UI, toggle switches, `AutoLaunchConfirmModal`, and modal/guide updates**

- In `src/components/CommandCenter.tsx`:
  - Add `confirmAutoLaunch?: boolean` to `CommandCenterProps['onUpdateRewardStrategy']`.
  - Add exported `AutoLaunchConfirmModal` using `NativeModalDialog` with full Mainnet risk/custody/balance/cap disclosure, Cold address check, and timeout cooldown block.
  - Update `AutoFillModeConfirmModal` props (`launchBehavior?: PoolLaunchBehavior`) so its `Once Target Pool(s) Full` row reflects `Auto-Launch` vs `Notify & Hold`.
  - Merge the 3 strategy radio buttons into a 2-column grid (`md:grid-cols-2`):
    - Card 1: `Sweep to Main Wallet (Take Profit)` (`aria-checked={rs.mode === 'sweep_to_wallet'}`).
    - Card 2: `Compound & Grow Fleet (Fill & Build Pools)` (`aria-checked={rs.mode !== 'sweep_to_wallet'}`), displaying concise live summary badges (`Auto-Fill: ON/OFF` · `Auto-Launch: ON/OFF`).
  - Implement `handleSelectGrowFleetCard()` per Spec 5.4.A:
    - No-op if already in `hold_and_accumulate` or `auto_fill_pools`.
    - From `sweep_to_wallet`: if `activePools.length < rs.maxPoolCap`, switch to `hold_and_accumulate`; if `activePools.length >= rs.maxPoolCap` and any active `STAKING_ACTIVE` pool has fill headroom below `autoFillTargetSaturationPct`, open `AutoFillModeConfirmModal`; else if `activePools.length < MAX_GLOBAL_FLEET_POOLS`, switch to `hold_and_accumulate`; else display clear inline notice at `250/250` full cap.
  - Inside the **Compound & Grow Fleet** context bar, add the two accessible `role="switch"` toggle controls:
    - `Auto-Fill Existing Pools`: OFF → ON opens `AutoFillModeConfirmModal`; ON → OFF calls `runStrategySettingUpdate({ mode: 'hold_and_accumulate' })`.
    - `Auto-Launch New Pools`: OFF → ON opens `AutoLaunchConfirmModal` (on confirm calls `onUpdateRewardStrategy({ launchBehavior: 'auto_launch', confirmAutoLaunch: true })`); ON → OFF calls `runStrategySettingUpdate({ launchBehavior: 'manual_hold' })`.
  - Show `rs.autoLaunchPausedReason` banner (if non-null), Auto-Launch active/Autopilot-OFF status pill, and update Advanced Parameters footer line to reflect live `rs.launchBehavior`.
- In `src/App.tsx`:
  - Forward `confirmAutoLaunch?: boolean` in `handleUpdateRewardStrategy`.
  - Update `Enable Live Mainnet Autopilot?` confirmation modal summary & add explicit amber bullet for `Auto-Launch New Pools` (`staking_create_pool`) when `launchBehavior === 'auto_launch' && mode !== 'sweep_to_wallet'`.
- In `src/components/WalletsVault.tsx`:
  - Show inline amber notice above the Save Destination Addresses button when `state.rewardStrategy.launchBehavior === 'auto_launch'` noting that changing the Cold Decommission address will automatically pause Auto-Launch until re-confirmed.
- In `src/components/OperatorGuideModal.tsx`:
  - Update Section 1 (2 cards + 2 toggles: `Auto-Fill Existing Pools` & `Auto-Launch New Pools`) and Section 2 (`Launch Ready Pool` vs `Auto-Launch` vs `Deploy Mainnet Pool`).
- Update UI copy assertions in `scripts/verify-autofill-and-topup.ts` to match the merged 2-card UI & guide while preserving all functional assertions.
- Add `&& tsx scripts/verify-auto-launch.ts` to `package.json` `scripts.test`.

- [ ] **Step 4: Run tests to verify pass**

Run: `npx tsc --noEmit && npx tsx scripts/verify-auto-launch.ts && npx tsx scripts/verify-autofill-and-topup.ts && npx tsx scripts/verify-overview-clarity.ts && npx tsx scripts/verify-self-delegation-unstake.ts`
Expected: PASS with 0 errors.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/components/CommandCenter.tsx src/App.tsx src/components/WalletsVault.tsx src/components/OperatorGuideModal.tsx scripts/verify-auto-launch.ts scripts/verify-autofill-and-topup.ts package.json
git commit -m "feat: merge growth strategy cards with Auto-Fill and Auto-Launch toggle switches"
```

---

### Task 4: Full Verification Suite, Production Builds & Comprehensive Security Audit

**Files:**
- Verify all modified/created files across `git diff`

- [ ] **Step 1: Run complete `npm test` suite**

Run: `npm test`
Expected: All type checks, Electron bundle build, and every single `verify-*.ts` script (including `verify-auto-launch.ts`) exit 0 with 0 failures.

- [ ] **Step 2: Run full production desktop build**

Run: `npm run build && npm run build:server && npm run build:electron`
Expected: Clean Vite frontend bundle, esbuild server bundle, and Electron bundle with 0 warnings/errors.

- [ ] **Step 3: Perform thorough security & code-review audit**

Audit `git diff` line by line against:
- All 6 `GEMINI.md` invariants (loopback-only, Electron hardening, Hot/Main/Cold separation, Mainnet Bech32m gating, official JSON-RPC 2.0 named params, live-only operation).
- All 5 Review Focus failure modes (corrupt/legacy profiles, manual launch timeout while Auto-Launch armed, final-pool in-mempool fill before Auto-Fallback, Auto-Fill OFF pausing Auto-Launch without cap bump, atomic validation + HTTP 409 cooldown).
- Verify LF/UTF-8 (no BOM) line endings on all edited TypeScript/TSX files.
- Fix any findings, re-run `npm test` and production builds, and commit any audit fixes.
