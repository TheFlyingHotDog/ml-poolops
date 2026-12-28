# Design: Unified "Compound & Grow Fleet" Card with Toggle Switches & Opt-In Mainnet Auto-Launch

**Date:** 2026-12-27  
**Repository:** `ML-PoolOps` (Windows 11 Electron + Express + React/TypeScript Mintlayer Mainnet Pool Orchestrator)  
**Status:** Reviewed by Builder Check (ready for operator approval)

---

## 1. Intent & Why

Operators funding ML-PoolOps's hot PC Staging Wallet with enough ML for multiple staking pools expect the growth strategy to do what its name implies: **fill existing pools up to their optimal saturation cap and keep creating and filling new pools automatically until either Staging runs below the launch threshold or `Max Pool Cap` is reached.**

Today, two things block that experience:
1. **Mainnet hard-blocks autonomous `staking_create_pool` (P0-2 / M11):** Even with `Autopilot: ON`, unlocked hot wallet, and millions of ML spendable in Staging, `launchBehavior` is forcibly coerced to `'manual_hold'` (`Notify & Hold`). Autopilot automatically fills Pool #N via `delegation_stake` and then stops, requiring a manual click of **Launch Ready Pool** (which hardcodes `poolsToSpawn: 1`) for every single pool.
2. **Three overlapping strategy cards create mental friction:** `Compound & Auto-Grow (Build New Pools)` and `Auto-Fill Existing Pools (Max Own Yield)` both govern how rewards/Staging grow the fleet, differing only in whether existing pools are filled to cap before starting the next pool. Merging them into **one** growth card with clear **toggle switches** (`Auto-Fill Existing Pools` and `Auto-Launch New Pools`) makes every combination self-evident in one place.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Merge the two growth strategy cards** into a single **Compound & Grow Fleet** card alongside **Sweep to Main Wallet (Take Profit)** (2 top-level radio cards instead of 3).
- **Expose two clear, independent toggle switches** inside the **Compound & Grow Fleet** panel:
  1. **`Auto-Fill Existing Pools`** (OFF = `hold_and_accumulate`, ON = `auto_fill_pools`)
  2. **`Auto-Launch New Pools`** (OFF = `manual_hold` / Notify & Hold, ON = `auto_launch`)
- **Enable safe, opt-in autonomous Mainnet pool creation (`staking_create_pool`)** when `Autopilot: ON`, wallet is open & unlocked, `Auto-Launch New Pools` is explicitly confirmed ON, and all safety/custody/resource gates pass:
  - With **Auto-Fill ON + Auto-Launch ON**: fills existing pool(s) to target saturation cap → waits for confirmation → creates next pool → waits for confirmation → fills it to cap → repeats until Staging falls below launch threshold or `Max Pool Cap` is reached (then auto-falls back to **Sweep to Main Wallet**).
  - With **Auto-Fill OFF + Auto-Launch ON**: creates 1 pool at `customLaunchThresholdMl` → waits for confirmation (+ configured initial self-delegation if > 0) → repeats until Staging falls below threshold or `Max Pool Cap` is reached (then auto-falls back to **Sweep to Main Wallet**).
- **Preserve 100% backwards compatibility** for `RewardStrategyMode`, `PoolLaunchBehavior`, Companion read-only APIs, and `user-profile.json`—while strictly protecting upgrading users from unconfirmed legacy `launchBehavior: "auto_launch"` entries.
- **Thoroughly audit and verify** all security invariants, concurrency/mempool/UTXO races, timeout fail-closed behavior, restart persistence, and UI modals via automated test suites (`npm test` + a dedicated new verification script).

### Non-Goals
- No changes to Mintlayer protocol math (40,000 ML pledge floor, 599,990.8 ML optimal cap, 7,200-block unbonding).
- No changes to the manual **Deploy Mainnet Pool** modal's single-pool behavior or saved Global Defaults semantics.
- No changes to how `UNBONDING_LOCK` pools count toward `maxPoolCap` (`state !== 'SWEPT_COMPLETE'`).
- No removal of the manual **Launch Ready Pool** button (it remains visible whenever `readyToLaunchPool` is true so operators can always trigger a launch immediately without waiting for the next 30s tick or while Autopilot is paused).

### Anti-Goals (Unacceptable Failure Modes)
- **Zero silent activation:** Fresh installs, upgrades from legacy profiles (`launchBehavior: "auto_launch"` without `autoLaunchConfirmedAt`), or API requests omitting `confirmAutoLaunch: true` must NEVER activate autonomous `staking_create_pool`.
- **Zero duplicate pool creation on RPC timeout:** An ambiguous timeout/socket drop during `staking_create_pool` must NEVER blindly retry 30s later; it must immediately pause Auto-Launch (`manual_hold`), persist a critical warning, and require operator inspection + re-confirmation.
- **Zero mempool/UTXO race loops:** Never launch a second pool while another pool is `CREATING_POOL`, while any self-delegation tx is unconfirmed in mempool, while Auto-Fill or harvest just broadcast a tx on the same tick, or while `operatorPausedMainnetStaking` is true.
- **Zero runaway empty pools in `Selected Pool` mode:** Auto-launching a new pool while `autoFillPoolSelection === 'selected_pool'` must never leave `autoFillTargetPoolId` stuck on an already-full pool and spawn empty pools back-to-back.
- **Zero custody or resource-guard bypass:** Every autonomous `staking_create_pool` must run the exact same fail-closed custody checks (`mtc1…` Cold Decommission validation, `Cold !== Main`, live `address_show` verifying `Cold ∉ Hot`), PC Resource Guard hardware limit, and 5 GB Low-Disk Emergency Brake.

---

## 3. Constraints (`GEMINI.md` & System Invariants)

1. Strict `127.0.0.1` loopback binding, desktop session token + `X-PoolOps-HUD: 1` anti-CSRF header, `contextIsolation: true` / `sandbox: true`.
2. Official `wallet-rpc-daemon` JSON-RPC 2.0 named-parameter objects only (`account: 0`, `{ decimal: "..." }`, `options: {}`).
3. Strict Mainnet Bech32m address gating (`['mtc']`, `['mpool']`, `['mdelg']`).
4. All personal settings persist strictly inside `%LOCALAPPDATA%\ML-PoolOps\user-data\user-profile.json` (atomic writes with 0o600 / NTFS ACLs).
5. Preserve LF / UTF-8 (no BOM) across all TypeScript/TSX files.
6. Must pass `npx tsc --noEmit` and the full `npm test` suite with 0 errors.

---

## 4. Approaches Considered

| Approach | Summary | Trade-off | Decision |
|---|---|---|---|
| **A (Selected + Merged Card)** | Merge `Compound & Auto-Grow` and `Auto-Fill Existing Pools` into 1 **Compound & Grow Fleet** card with two independent toggle switches (`Auto-Fill Existing Pools` and `Auto-Launch New Pools`), each requiring explicit Mainnet confirmation when turned ON. | Clean 2-card Overview, full 2×2 matrix of behaviors, safe `Notify & Hold` default, zero backend schema break. | **Chosen by operator** |
| **B** | Always auto-create inside `Auto-Fill Existing Pools` with no toggle; leave `Compound & Auto-Grow` manual-only. | Cannot fill existing pools without auto-creating new ones; `Auto-Grow` remains manual-only. | Rejected |
| **C** | One-shot batch runner ("deploy & fill N pools now, then stop"). | Does not continue creating pools automatically weeks later as harvested rewards mature. | Rejected |

---

## 5. Detailed Design

### 5.1 Data Model & Persistence (`src/shared/types.ts`, `src/server/userDataStore.ts`)

Keep existing unions untouched so Companion APIs, persisted profiles, and tests stay compatible:
- `RewardStrategyMode = 'sweep_to_wallet' | 'hold_and_accumulate' | 'auto_fill_pools'`
- `PoolLaunchBehavior = 'auto_launch' | 'manual_hold'`

Add three explicit telemetry/safety fields to `RewardStrategyState`:
```ts
autoLaunchConfirmedAt: string | null;    // ISO timestamp of explicit Mainnet opt-in; null in manual_hold
autoLaunchPausedReason: string | null;   // Persisted reason if Auto-Launch auto-paused (timeout, repeated errors, Cold addr change, Auto-Fill off)
autoLaunchLastCreatedAt: string | null;  // ISO timestamp of last autonomous staking_create_pool broadcast
autoLaunchTimeoutCooldownRemainingSec: number | null; // Remaining seconds of 10m ambiguous staking_create_pool timeout hold-off (derived from pendingPoolCreateTimeoutAtMs)
```

Add to `PersistedUserProfile` (`userDataStore.ts`):
```ts
autoLaunchConfirmedAt?: string | null;
autoLaunchPausedReason?: string | null;
```

Add to `pending-self-delegations.json` (`mainnetAutopilotService.ts`):
```ts
pendingPoolCreateTimeoutAtMs?: number | null; // Persisted 10m hold-off anchor after any ambiguous staking_create_pool RPC timeout
```

#### Legacy Upgrade & Profile Hydration Rules (`userDataStore.ts`, `orchestratorEngine.ts`)
- In `loadUserProfile()` and boot hydration:
  - Parse `autoLaunchConfirmedAt` strictly as a valid ISO timestamp string (finite `Date.parse(...)`, non-empty, length <= 64); otherwise `null`.
  - Parse `autoLaunchPausedReason` as a trimmed string (max 400 chars) or `null`.
  - Allow `launchBehavior: 'auto_launch'` **only when** ALL of the following hold:
    1. `autoLaunchConfirmedAt` is a valid ISO timestamp,
    2. `rewardStrategyMode !== 'sweep_to_wallet'`,
    3. `coldDecommissionAddress` passes `validateMintlayerAddress(coldAddr, ['mtc'])` and does not equal `mainWalletDepositAddress` (if set), AND
    4. `!hasActivePoolCreateTimeout()` (not inside a persisted ambiguous `staking_create_pool` timeout hold-off).
  - Otherwise coerce `launchBehavior` to `'manual_hold'` and `autoLaunchConfirmedAt` to `null`.
- Result:
  - Legacy pre-v1.6 profiles with `launchBehavior: "auto_launch"` and no `autoLaunchConfirmedAt` safely coerce to `'manual_hold'` (preserving M11 security test).
  - Operator-confirmed profiles with `launchBehavior: "auto_launch"` + `autoLaunchConfirmedAt` and valid Cold custody survive 24/7 PC reboots cleanly.

### 5.2 API & Engine Confirmation Contract (`server.ts`, `src/lib/api.ts`, `src/server/orchestratorEngine.ts`)

Extend `POST /api/reward-strategy` and `engine.updateRewardStrategy(partial)` with:
```ts
confirmAutoLaunch?: boolean;
```

Validation rules (enforced identically in `server.ts` and `orchestratorEngine.ts` before mutating state—atomic rejection on any invalid field):
1. **Enabling `launchBehavior: 'auto_launch'`:**
   - Must include `confirmAutoLaunch === true`; otherwise reject with HTTP `400` / `{ ok: false, error: 'Explicit Mainnet confirmation (confirmAutoLaunch: true) is required before enabling Auto-Launch New Pools.' }` and leave `rs.launchBehavior` untouched (`'manual_hold'`).
   - Resulting effective strategy mode (`partial.mode ?? rs.mode`) must NOT be `'sweep_to_wallet'`; otherwise reject with HTTP `400`.
   - `state.vault.coldDecommissionAddress` must pass `validateMintlayerAddress(coldAddr, ['mtc'])` and must not equal `mainWalletDepositAddress` (if set); otherwise reject with HTTP `400` instructing operator to configure a valid external Cold Decommission address first.
   - If `hasActivePoolCreateTimeout()` is true (within 10 minutes of an ambiguous `staking_create_pool` timeout that has not yet been resolved by discovering a new pool on-chain), reject with HTTP `409` (`{ ok: false, error: 'Cannot re-enable Auto-Launch while an ambiguous staking_create_pool RPC timeout hold-off is active (Xs remaining). Sync your wallet and inspect Active Staking Pools first.' }`) so the UI never claims Auto-Launch is armed while Step 4 is blocked.
   - On success: set `rs.launchBehavior = 'auto_launch'`, `rs.autoLaunchConfirmedAt = new Date().toISOString()`, `rs.autoLaunchPausedReason = null`, reset transient consecutive failure counter & `manualHoldNotifiedAtReserve`, persist `user-profile.json`, and log a `security` audit entry recording the confirmed parameters (threshold, maxPoolCap, Cold destination).
2. **Disabling `launchBehavior: 'manual_hold'`:**
   - Always permitted without confirmation. Sets `rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, `rs.autoLaunchPausedReason = null`, resets failure counter, persists immediately.
3. **Switching to `mode: 'sweep_to_wallet'` (manual OR via Auto-Fallback):**
   - Automatically resets `rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, `rs.autoLaunchPausedReason = null`, and persists `user-profile.json`.
   - Rationale: prevents a later switch back into **Compound & Grow Fleet** from silently broadcasting `staking_create_pool` against funds deposited while in Sweep mode.
4. **Switching between `hold_and_accumulate` and `auto_fill_pools` (Engineering Call — Safety on Toggle-OFF & `maxPoolCap`):**
   - **Turning `Auto-Fill` ON (`hold_and_accumulate` → `auto_fill_pools`):** Preserves `rs.launchBehavior` and `rs.autoLaunchConfirmedAt` (more conservative because existing pools fill first, and `AutoFillModeConfirmModal` explicitly discloses whether Auto-Launch is ON). Preserves existing `verify-autofill-and-topup.ts` rule: only bumps `maxPoolCap` if `activeCount >= rs.maxPoolCap` AND `previewAf.phase === 'saturated_at_cap'` (never bumps when unfilled pools exist).
   - **Turning `Auto-Fill` OFF (`auto_fill_pools` → `hold_and_accumulate`):**
     - If `rs.launchBehavior === 'auto_launch'` (and payload did not explicitly re-confirm `launchBehavior: 'auto_launch', confirmAutoLaunch: true`), **automatically pauses `Auto-Launch`** (`rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, `rs.autoLaunchPausedReason = 'Paused Auto-Launch when Auto-Fill Existing Pools was turned OFF. Re-enable Auto-Launch if you want Autopilot to create new pools without filling existing pools first.'`) so turning Auto-Fill OFF can never unexpectedly trigger a 40,000 ML `staking_create_pool` on the next tick.
     - Does **NOT** silently bump `maxPoolCap` when toggling `auto_fill_pools` → `hold_and_accumulate` at `activeCount >= rs.maxPoolCap` (unless the user explicitly passed a new `maxPoolCap`): if already at cap with no room for new pools, `recomputeDerivedState()` cleanly falls back to `sweep_to_wallet` with a clear log rather than silently expanding the user's pool cap.
5. **Changing `coldDecommissionAddress` (`updateWalletAddresses()` — Engineering Call):**
   - Whenever `updateWalletAddresses()` saves a *changed* `coldDecommissionAddress` (case-insensitive comparison against the prior saved address) while `rs.launchBehavior === 'auto_launch'`, it **automatically pauses Auto-Launch** (`rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, `rs.autoLaunchPausedReason = 'Paused Auto-Launch because your Cold Decommission Address changed. Review and re-enable Auto-Launch to confirm the new Cold destination.'`), logs a `security` audit entry, and persists `user-profile.json`. This ensures a newly edited Cold key is never silently baked into an immutable Mainnet stake pool 1–30 seconds later without re-confirming `AutoLaunchConfirmModal`.
   - `WalletsVault.tsx` displays an inline notice when Auto-Launch is armed noting that changing the Cold Decommission Address will pause Auto-Launch until re-confirmed.

### 5.3 Autonomous Pool Creation Execution & Safety State Machine (`src/server/mainnetAutopilotService.ts`)

#### A. Shared `tryAutoSpawnPoolFromReserveUnlocked(forceManualLaunch = false)`
Update the Mainnet gate at the top of `tryAutoSpawnPoolFromReserveUnlocked`:
- Allow `forceManualLaunch === false` on Mainnet **if and only if**:
  - `state.autopilotEnabled === true`
  - `rs.launchBehavior === 'auto_launch'` AND `Boolean(rs.autoLaunchConfirmedAt)`
  - `rs.mode === 'hold_and_accumulate' || rs.mode === 'auto_fill_pools'`
- Otherwise return `{ ok: false, spawnedCount: 0, error: 'Autonomous background Mainnet staking_create_pool requires explicit Auto-Launch confirmation and Autopilot ON...' }`.

#### B. Additional Safety Checks Inside `tryAutoSpawnPoolFromReserveUnlocked`
1. **Operator Pause Gate:** For background auto-launch (`!forceManualLaunch`), refuse if `this.host.isOperatorPausedMainnetStaking()` is `true` (do not spawn new pools while operator paused Account 0 staking).
2. **Dynamic Gas + Queued Self-Delegation Reserve Check:**
   Compute `effectiveFeeReserveMl = Math.max(FEE_BUFFER_PER_POOL_ML, activePools.length * 0.5 + 2)` and sum all other pools' queued `pendingSelfDelegationTargetMl` + uncredited ambiguous `pendingSelfDelegationTxByPool` atoms. Require:
   ```text
   confirmedSpendableAtoms >= pledgeAtoms + selfDelegationAtoms + effectiveFeeReserveAtoms + reservedOtherSelfDelgAtoms
   ```
   This guarantees pool creation never drains the dynamic gas reserve or cannibalizes ML earmarked for another pool's queued self-delegation.
3. **Post-Create Balance Re-sync & `Selected Pool` Auto-Targeting:**
   - After `staking_create_pool` succeeds and commits `newPool`:
     - If `rs.mode === 'auto_fill_pools'` and `rs.autoFillPoolSelection === 'selected_pool'`, automatically update `rs.autoFillTargetPoolId = newPool.id` and persist `user-profile.json`, logging that Auto-Fill target advanced to the newly created pool so it gets filled before launching another.
     - If `!forceManualLaunch`, record `rs.autoLaunchLastCreatedAt = new Date().toISOString()`, clear consecutive error counter, and persist `user-profile.json`.
     - Call `await this.host.probeLiveDaemonWallet()` (when epoch is unchanged) so `confirmedSpendableAtoms` and `stagingVaultBalanceMl` reflect the spent UTXO / mempool change immediately.
4. **Ambiguous RPC Timeout & Error Classification on `staking_create_pool` (Engineering Call — Unified Scope & 10m Hold-Off):**
   - Define `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS = 10 * 60_000` (10 minutes, matching `AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS`, ~5 Mintlayer blocks).
   - **Shared Timeout Scope (Autonomous AND Manual):** Whenever **any** `staking_create_pool` RPC call fails with an ambiguous transport timeout (`/timed out|timeout|abort|socket|econnreset/i`)—whether triggered autonomously (`forceManualLaunch === false`), via manual **Launch Ready Pool** (`forceManualLaunch === true`), or via manual **Deploy Mainnet Pool** (`createMainnetPoolConfirmed`)—record `pendingPoolCreateTimeoutAtMs = Date.now()` in `pending-self-delegations.json`. If `rs.launchBehavior === 'auto_launch'`, immediately **fail closed**: revert `rs.launchBehavior = 'manual_hold'`, clear `rs.autoLaunchConfirmedAt = null`, set `rs.autoLaunchPausedReason`, persist `user-profile.json`, and log a `critical` audit event. This guarantees a manual launch timeout can never be double-broadcast by Step 4 seconds later.
   - **Clearing `pendingPoolCreateTimeoutAtMs`:**
     1. Automatically cleared when `syncLiveMainnetFromWalletRpc` discovers a newly confirmed `mpool1…` pool (not previously tracked) after `pendingPoolCreateTimeoutAtMs` (proving the timed-out broadcast landed on-chain).
     2. Automatically expires after `AMBIGUOUS_POOL_CREATE_TIMEOUT_COOLDOWN_MS` (10 minutes), at which point the operator may explicitly re-enable Auto-Launch via `AutoLaunchConfirmModal` (`launchBehavior` stays `'manual_hold'` until they do).
   - Distinguish the remaining error classes during background auto-launch (`!forceManualLaunch`):
     1. **Wallet Locked** (`/locked|decrypt|passphrase/i`):
        - Mark wallet lock state `'locked'`, `lw.encryptionEnabled = true`, keep `launchBehavior = 'auto_launch'` (Autopilot naturally pauses while locked and resumes once operator unlocks).
     2. **Transient UTXO / Mempool / Insufficient Spendable** (`/insufficient|not enough|utxo|mempool|coin|change/i`):
        - Keep `launchBehavior = 'auto_launch'`, set a **60-second backoff** (`autoLaunchBackoffUntilMs = Date.now() + 60_000`) and log a throttled `warning` (at most once per backoff window) so unconfirmed change outputs settle cleanly on the next block without log spam.
     3. **Hard / Repeated RPC Error (other errors, or custody verification failure):**
        - Custody errors (Cold address invalid / equals Main / belongs to Hot wallet / `address_show` failure): pause immediately on 1st failure; other non-transient hard errors: pause after **3 consecutive hard failures** (`autoLaunchConsecutiveFailures >= 3`), reverting `rs.launchBehavior = 'manual_hold'`, `rs.autoLaunchConfirmedAt = null`, setting `rs.autoLaunchPausedReason`, persisting `user-profile.json`, and logging a `critical` audit event.

#### C. `stepMainnetAutopilot()` Step 4 Orchestration & Serialization
In `stepMainnetAutopilot()` (runs every 30 seconds under `withMainnetTxLock`):
1. Step 2: Autonomous reward harvests (`harvestsDispatchedThisTick`).
2. Step 3: Sweep unlocked reserve (Sweep mode).
3. Step 3b: `const autoFillRes = await this.autoFillExistingPoolsUnlocked()`.
4. **Step 4 — Pool Creation Gate:**
   - First check **in-flight transaction / confirmation gates**:
     - `hasInFlightPoolCreation = state.pools.some((p) => p.state === 'CREATING_POOL')`
     - `hasQueuedSelfDelegation = state.pools.some((p) => p.state !== 'SWEPT_COMPLETE' && (p.pendingSelfDelegationTargetMl ?? 0) > 0)`
     - `hasInFlightSelfDelegationTx = this.pendingSelfDelegationTxByPool.size > 0` (covers **both** non-ambiguous mempool txs AND unresolved ambiguous `delegation_stake` timeouts, consistent with H9!).
     - `txDispatchedThisTick = harvestsDispatchedThisTick > 0 || Boolean(autoFillRes.stakedMl && autoFillRes.stakedMl > 0)`
   - **Ambiguous Auto-Fill Timeout & In-Flight Fill Awareness in `evaluateAutoFillStatus()` (Engineering Call):**
     - When `rs.mode === 'auto_fill_pools'`, if any active target pool (the selected pool in `selected_pool` mode, or any active `STAKING_ACTIVE` pool in `lowest_saturation` mode) has **either** a non-ambiguous `pendingSelfDelegationTxByPool` entry (still confirming in mempool) **or** an unresolved `ambiguousTimeout: true` entry:
       - `evaluateAutoFillStatus()` must NOT declare `accumulating_next_pool` or `saturated_at_cap` prematurely! Instead it reports `phase: 'awaiting_pool_or_funds'` with a clear status summary (e.g. `"Waiting for in-flight Auto-Fill delegation_stake on <label> to confirm on Mainnet (~2 min)."` or `"Auto-Fill stake on <label> timed out without confirmation — sync wallet and verify pool balance."`).
       - This prevents premature `saturated_at_cap` Auto-Fallback to `sweep_to_wallet` before the final pool's fill confirms, and prevents launching Pool #(N+1) while Pool #N's fill status is uncertain.
       - Additionally, inside Step 4, if an `ambiguousTimeout: true` Auto-Fill record has exceeded `AMBIGUOUS_STAKE_TIMEOUT_COOLDOWN_MS` (10 min) without confirming on-chain and `rs.launchBehavior === 'auto_launch'`, auto-pause Auto-Launch (`manual_hold`, `autoLaunchConfirmedAt = null`, `autoLaunchPausedReason` explaining which pool's timed-out stake needs inspection) and log a `critical` audit event so the operator gets an unmistakable alert instead of silent stalling.
   - When `!hasInFlightPoolCreation && !hasQueuedSelfDelegation && !hasInFlightSelfDelegationTx && !txDispatchedThisTick`:
     - Determine `readyForNextPool`:
       - `rs.mode === 'hold_and_accumulate'`, OR
       - `rs.mode === 'auto_fill_pools' && this.evaluateAutoFillStatus().phase === 'accumulating_next_pool'`
     - If `readyForNextPool && activeCount < rs.maxPoolCap`:
       - **Branch 1 (`rs.launchBehavior === 'auto_launch' && rs.autoLaunchConfirmedAt`):**
         - Check `!this.host.isOperatorPausedMainnetStaking()`, `!this.hasActivePoolCreateTimeout()`, `Date.now() >= this.autoLaunchBackoffUntilMs`, and `confirmedSpendableAtoms >= requiredAtoms` (using live `this.host.getConfirmedSpendableAtoms()` / `lw.confirmedSpendableMl`).
         - Call `await this.tryAutoSpawnPoolFromReserveUnlocked(false)` (spawns at most **1 pool** on this tick!).
         - Immediately wait for next block confirmation (~2 min) before either filling it (Auto-Fill ON) or spawning the next pool (Auto-Fill OFF).
       - **Branch 2 (`rs.launchBehavior === 'manual_hold'`):**
         - Existing Notify & Hold behavior: log once when `lw.confirmedSpendableMl >= rs.customLaunchThresholdMl` (`!this.manualHoldNotifiedAtReserve`).

#### D. Natural Cadence (Condition-Based, Zero Artificial Delays)
- **Auto-Fill ON + Auto-Launch ON** (e.g., `40,025 ML` threshold, `100%` cap):
  1. Tick T0: All existing pools confirmed at 100% → broadcasts `staking_create_pool` for Pool #N (`CREATING_POOL`).
  2. Ticks while unconfirmed (~2 min / 1 block): waits cleanly (`hasInFlightPoolCreation === true`).
  3. Block 1 confirms → `syncLiveMainnetFromWalletRpc` promotes Pool #N to `STAKING_ACTIVE` with fresh `lastSaturationConfirmedAtMs` → Step 3b broadcasts `delegation_create` + `delegation_stake` (`559,990 ML`).
  4. Ticks while `delegation_stake` unconfirmed (~2 min / 1 block): waits cleanly (`hasInFlightSelfDelegationTx === true`).
  5. Block 2 confirms → Pool #N confirmed at 100% cap, `pendingSelfDelegationTxByPool` cleared → Step 4 broadcasts `staking_create_pool` for Pool #(N+1).
  6. Repeats until Staging < threshold or `activeCount === maxPoolCap` and Pool #maxCap is confirmed at cap → Auto-Fallback switches to `Sweep to Main Wallet` and resets `Auto-Launch` to OFF.
- **Auto-Fill OFF + Auto-Launch ON**:
  1. Tick T0: broadcasts `staking_create_pool` for Pool #N.
  2. Block 1 confirms (~2 min): promotes Pool #N (+ stakes `pendingSelfDelegationTargetMl` if `launchSelfDelegationMl > 0`, waiting 1 more block for that tx to confirm).
  3. Next tick after confirmation: broadcasts `staking_create_pool` for Pool #(N+1), repeating until Staging < threshold or `maxPoolCap` is hit.

---

### 5.4 UI Design (`CommandCenter.tsx`, `App.tsx`, `OperatorGuideModal.tsx`)

#### A. Merged 2-Card Reward Strategy Section (`CommandCenter.tsx`)
Replace the 3-column strategy radio grid with a **2-column** radio grid (`md:grid-cols-2`):

```text
┌─────────────────────────────────────┐ ┌─────────────────────────────────────────────────┐
│ [Wallet] Sweep to Main Wallet       │ │ [TrendingUp] Compound & Grow Fleet              │
│          (Take Profit)      [Select]│ │              (Fill & Build Pools)       [Active]│
│                                     │ │                                                 │
│ Send withdrawable rewards directly  │ │ Reinvest rewards & Staging ML to fill existing  │
│ to your Main Wallet (mtc1…7qfs).    │ │ pools and/or launch new pools up to 20 pools.   │
│                                     │ │                                                 │
│ Threshold: >= 25 ML · Swept: 0.5 ML │ │ Auto-Fill: ON (100%) · Auto-Launch: ON (Cap 20) │
└─────────────────────────────────────┘ └─────────────────────────────────────────────────┘
```

**`Sweep → Compound & Grow Fleet` Click Behavior (Engineering Call):**
- Clicking **Compound & Grow Fleet** while already in `hold_and_accumulate` or `auto_fill_pools` is a no-op (never resets switches).
- Clicking **Compound & Grow Fleet** while in `sweep_to_wallet`:
  1. If `activePools.length < rs.maxPoolCap`: switches cleanly to `hold_and_accumulate` (`Auto-Fill: OFF`, `Auto-Launch: OFF`) — zero surprise spending; both switches appear immediately so the operator can flip either or both ON with confirmation.
  2. If `activePools.length >= rs.maxPoolCap` AND at least one active `STAKING_ACTIVE` pool has fill headroom below `autoFillTargetSaturationPct` cap: opens `AutoFillModeConfirmModal` directly so the operator can enter `auto_fill_pools` without silently bumping `maxPoolCap` (also works cleanly at the 250-pool hard ceiling!).
  3. If `activePools.length >= rs.maxPoolCap` AND all active pools are already full: if `activePools.length < MAX_GLOBAL_FLEET_POOLS`, switches to `hold_and_accumulate` (bumping `maxPoolCap` to `activeCount + 1`, with `Auto-Launch: OFF`); if at `250/250`, shows a clear inline notice that the 250-pool fleet ceiling and saturation cap are both full.

#### B. Growth Options Toggle Bar & Progress Panel (shown when **Compound & Grow Fleet** is active)
Inside the context bar directly below the 2 cards:
1. **Top Row — Toggle Switches** (two accessible `role="switch"` pill switches with clear ON/OFF state):
   - **`Auto-Fill Existing Pools`** (`aria-checked={rs.mode === 'auto_fill_pools'}`)
     - Subtitle: *"Fill active pools to cap via `delegation_stake` before launching new pools"*
     - Toggling OFF → ON opens `AutoFillModeConfirmModal` (existing modal, updated to reflect Auto-Launch state).
     - Toggling ON → OFF switches directly to `hold_and_accumulate`.
   - **`Auto-Launch New Pools`** (`aria-checked={rs.launchBehavior === 'auto_launch'}`)
     - Subtitle: *"Automatically create new pools up to Max Pool Cap when Autopilot is ON"*
     - Toggling OFF → ON opens new `AutoLaunchConfirmModal`.
     - Toggling ON → OFF switches directly to `manual_hold` (`Notify & Hold`).
2. **Inline Auto-Fill Quick Controls** (shown when `Auto-Fill Existing Pools` switch is ON):
   - Existing `Target: [Lowest Saturation | Selected Pool]` (+ pool dropdown) and `Cap: [90%] [95%] [100%]`.
3. **Progress Bar + Action Row:**
   - Shows either active Auto-Fill progress (`Auto-Filling Pool #N toward 100% cap`) or Next-Pool Reserve progress (`Next-Pool Reserve toward Pool #N: X / Y ML`).
   - Shows status badge/notice when:
     - `Auto-Launch` is ON and `Autopilot` is ON: `"Auto-Launch active — will create Pool #N automatically on next eligible tick (1 pool at a time up to Max Pool Cap)."`
     - `Auto-Launch` is ON and `Autopilot` is OFF: amber notice that Autopilot must be turned ON to auto-create pools.
     - `rs.autoLaunchPausedReason` is non-null: rose/amber alert banner explaining why Auto-Launch auto-paused and how to review & re-enable.
   - Keeps the green **`Launch Ready Pool`** button visible whenever `rs.readyToLaunchPool` is true (so manual immediate launch is always available regardless of toggle state).
4. **Advanced Parameters Section (`CommandCenter.tsx`):**
   - Replace the static `Launch behavior: Notify & Hold (Mainnet Safety)` footer line with the live state (`Auto-Launch (Confirmed)` vs `Notify & Hold (Manual Go)`).
   - Keep `Auto-Fill Existing Pools Parameters` (`Target Saturation %`, `Min Stake Batch`, `Pool Selection Rule`) in the Advanced panel unchanged.

#### C. New `AutoLaunchConfirmModal` (`CommandCenter.tsx`)
Built with `NativeModalDialog` matching `LaunchReadyConfirmModal` / `AutoFillModeConfirmModal` styling:
- Badge: `COMPOUND & GROW · MAINNET AUTO-LAUNCH`
- Title: `Confirm Enable Auto-Launch New Pools`
- Breakdown box:
  - Growth Mode: `Auto-Fill & Auto-Launch` (if `mode === 'auto_fill_pools'`) or `Auto-Grow & Auto-Launch`
  - Per-Pool Creation Size: `40,000 ML pledge + <launchSelf> ML self-delg + 25 ML fee (<customLaunchThresholdMl> ML)`
  - If Auto-Fill ON: `Post-Creation Fill: Auto-stake up to <targetPct>% (~<targetCapMl> ML) before next pool`
  - Fleet Cap: `Active <activeCount> / <maxPoolCap> pools (up to <remainingCap> new pools)`
  - Current Confirmed Staging Balance & estimated pools affordable now
  - Cold Decommission Destination (`formatAddressPreviewEnds(coldAddr)`, red warning & confirm button disabled if missing/invalid)
- Safety disclosure:
  - Each `staking_create_pool` permanently locks `40,000 ML` behind Mintlayer's `7,200`-block (~10-day) unbonding lock controlled solely by your Cold Decommission key.
  - Launches 1 pool at a time after on-chain confirmation (~2 min/block; ~4 min per create+fill cycle with Auto-Fill ON), respects PC Resource Guard & Low-Disk Brake, and pauses automatically on any ambiguous RPC timeout.
  - Turning off `Auto-Launch` or switching to `Sweep to Main Wallet` stops autonomous pool creation immediately.
- If `!autopilotEnabled`: amber info banner noting Auto-Launch won't run until Autopilot is turned ON.
- Buttons: `Cancel` / `Confirm Enable Auto-Launch`.

#### D. Updates to Existing Modals & Guide
- **`App.tsx` (`Confirm Enable Mainnet Autopilot` modal):**
  - Update Active Strategy summary to reflect `Compound & Grow Fleet` with `Auto-Fill: ON/OFF` and `Auto-Launch: ON/OFF`.
  - When `launchBehavior === 'auto_launch'` and `mode !== 'sweep_to_wallet'`, render an explicit amber bullet: **`Auto-Launch New Pools:`** *Automatically broadcasts `staking_create_pool` (`40,000 ML` pledge + `<self>` ML self-delg per pool, up to `<maxPoolCap>` pools → Cold Decommission `<coldPreview>`) once reserve meets `<threshold> ML`.*
- **`AutoFillModeConfirmModal` (`CommandCenter.tsx`):**
  - Update the `Once Target Pool(s) Full` row to show `Auto-Launch next pool at <threshold> ML` when `launchBehavior === 'auto_launch'`, or `Accumulate to <threshold> ML (Notify & Hold)` when `manual_hold`.
- **`OperatorGuideModal.tsx`:**
  - Update Section 1 & Section 2 to explain the unified **Compound & Grow Fleet** card, the **`Auto-Fill Existing Pools`** toggle, and the opt-in **`Auto-Launch New Pools`** toggle (and how `Notify & Hold` remains the default until confirmed).

---

## 6. Verification & Audit Plan

1. **Update existing regression tests cleanly (preserving every security property):**
   - `scripts/verify-wave1-orchestrator.ts`: Verify default `launchBehavior === 'manual_hold'`, unconfirmed `updateRewardStrategy({ launchBehavior: 'auto_launch' })` is **rejected** (`ok: false`) and leaves `launchBehavior === 'manual_hold'` with 0 autonomous `staking_create_pool` calls, and background `tryAutoSpawnPoolFromReserveUnlocked(false)` is blocked unless Auto-Launch is confirmed + Autopilot ON.
   - `scripts/verify-audit-fixes.ts` (M11): Verify legacy `user-profile.json` containing `launchBehavior: "auto_launch"` **without** `autoLaunchConfirmedAt` still coerces safely to `'manual_hold'` on boot.
   - `scripts/verify-overview-clarity.ts`: Update test checking unconfirmed `auto_launch` rejection & `OperatorGuideModal` copy.
   - `scripts/verify-autofill-and-topup.ts`: Verify `manual_hold` still does 0 autonomous `staking_create_pool`, update UI SSR assertions for the merged **Compound & Grow Fleet** card + toggle switches + `AutoLaunchConfirmModal`.
2. **Add new comprehensive test suite (`scripts/verify-auto-launch.ts`, wired into `package.json` `npm test`):**
   - Unconfirmed `POST /api/reward-strategy` with `launchBehavior: 'auto_launch'` returns HTTP `400`; missing/invalid Cold Decommission address returns HTTP `400`; Sweep mode returns HTTP `400`.
   - Confirmed `Auto-Fill ON + Auto-Launch ON` end-to-end multi-pool lifecycle:
     - Pool #1 at cap → Tick 1 spawns Pool #2 (`CREATING_POOL`) → Tick 2 while still `CREATING_POOL` spawns 0 pools → Pool #2 confirms → Tick 3 Auto-Fills Pool #2 to cap (0 `staking_create_pool` on same tick!) → Tick 4 while `delegation_stake` is in mempool spawns 0 pools AND does not prematurely trigger `saturated_at_cap` → `delegation_stake` confirms → Tick 5 spawns Pool #3 → reaches `maxPoolCap` → fills Pool #3 → confirms → Auto-Fallback switches to `sweep_to_wallet` AND resets `launchBehavior` to `'manual_hold'`.
   - `Auto-Fill (Selected Pool) + Auto-Launch ON`: verifies creating Pool #2 automatically advances `autoFillTargetPoolId` to Pool #2 so it fills before Pool #3 can launch.
   - `Auto-Fill OFF + Auto-Launch ON` (`hold_and_accumulate`): creates 1 pool per confirmed cycle up to `maxPoolCap`, respecting initial `launchSelfDelegationMl` confirmation before launching next.
   - **Security & failure gates:**
     - Ambiguous `staking_create_pool` RPC timeout immediately reverts `launchBehavior` to `'manual_hold'`, clears `autoLaunchConfirmedAt`, sets `autoLaunchPausedReason`, persists timeout guard, and refuses retry on next tick.
     - 3 consecutive hard RPC errors auto-pause Auto-Launch back to `'manual_hold'`.
     - Transient UTXO/mempool error backs off cleanly without losing `auto_launch` or spamming.
     - Operator-paused staking (`operatorPausedMainnetStaking`), wallet locked, PC Resource Guard cap, Low-Disk Emergency Brake, and `Cold ∈ Hot` custody violation all block autonomous `staking_create_pool`.
     - Restart persistence: confirmed `auto_launch` + `autoLaunchConfirmedAt` survives engine restart, whereas unconfirmed legacy JSON coerces to `manual_hold`.
     - Switching to `sweep_to_wallet` clears `launchBehavior` back to `'manual_hold'` and `autoLaunchConfirmedAt = null`.
   - SSR rendering tests for merged 2-card `CommandCenter`, both `role="switch"` toggles, `AutoLaunchConfirmModal` (enabled vs missing Cold address), and `App.tsx` Autopilot confirmation disclosure.
3. **Full verification & audit pass:**
   - `npx tsc --noEmit` (0 errors)
   - `npm test` (every verification script passes)
   - `npm run build` & `npm run build:server` & `npm run build:electron` (clean production bundles)
   - Security & code-review audit of `git diff` against all `GEMINI.md` invariants before reporting completion.

---

## 7. Left to the Builder

- Exact Tailwind utility classes, icon choices (`Zap` / `Rocket` / `ToggleLeft` / custom pill switch), and responsive wrapping of the toggle switches inside `CommandCenter.tsx`.
- Exact helper function factoring inside `mainnetAutopilotService.ts` and `overviewClarity.ts`.
- Updating `README.md` (if needed) to stay consistent with the 2-card Reward Strategy layout.
