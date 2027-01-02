# Security Policy — ML-PoolOps

> **Independent Project Notice:** ML-PoolOps is an independent, community-built open-source Windows desktop application. It is not affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l.

This document describes ML-PoolOps's **v1.7.14** security architecture, threat model, defense-in-depth controls, explicit operational boundaries, and automated verification suite.

---

## 1. Key Custody & Data Isolation Architecture

- **Strict Hot / Main / Cold Key Separation:**
  - **Hot Staking Key:** Stays strictly inside your local official Mintlayer `wallet-rpc-daemon`.
  - **Main Payout Address (`mtc1...`):** Public address only.
  - **Cold Decommission Address (`mtc1...`):** Public address only — ML-PoolOps **never** asks for, imports, or stores cold private keys or seed phrases. Offline signing is performed externally (e.g., via Mintlayer AIO).
- **Strict Mainnet Address Gating:** ML-PoolOps operates exclusively on Mintlayer Mainnet and only accepts valid Bech32m `mtc1...` addresses (`tmt1...` testnet addresses are rejected).
- **DPAPI-Sealed Companion Secrets:**
  - Mobile Companion pairing credentials and TLS private keys are sealed at rest with **Windows DPAPI (`CurrentUser`)** (`src/server/dpapi.ts`).
- **Strict User-Data Isolation & Zero Personal Data in Releases:**
  - All user settings, wallet registries, RPC cookies, Companion pairing/TLS files, managed Mintlayer Core binaries, and logs live strictly outside the application installation directory in `%LOCALAPPDATA%\ML-PoolOps\` under user-only NTFS ACLs.
  - Verified by automated tests (`scripts/verify-security-audit.ts`, `scripts/verify-bug-audit.ts`, `scripts/verify-streamlined-features.ts`) to ensure zero `.env`, `.mlvault`, wallet DBs, RPC cookies, or hardcoded Bech32m addresses leak into source repos or packaged artifacts.

---

## 2. Threat Model & Explicit Security Boundaries

### What ML-PoolOps Actively Defends Against
- **Remote network & browser attacks:** Loopback-only HUD/RPC binding (`127.0.0.1`), anti-DNS-rebinding, `Host`/`Origin` enforcement, per-boot session tokens, narrow dynamic CSP, and Companion source-IP + TLS 1.3 + hashed Bearer authentication.
- **Local unprivileged runtime abuse & clipboard leakage:** `@electron/fuses`, `utilityProcess.fork()`, Electron sandbox/contextIsolation, build-time SHA-256 verification of unpacked `dist-server/server.mjs`, packaged-mode `.env` gating, secret-paste blocking, and Windows clipboard anti-fallback + anti-clipper verification (permanent custody secrets hard-blocked from cloud sync).
- **Supply-chain & daemon lifecycle hazards:** Unsigned app auto-update fail-closed gating, Release Monitor & 1-Click Core Updater pinned to audited Mintlayer Core `>=1.5.0 <=1.5.3` (blocking `v1.5.4+` / pre-releases until audited) with archive SHA-256 verification and Pure-Node Zip-Slip/symlink-hardened extraction (`src/server/safeZip.ts`), atomic binary promotion, and IBD-safe shutdown (`src/server/daemonManager.ts`, refusing to force-kill `node-daemon` during Initial Block Download).
- **VPN-agnostic operation:** ML-PoolOps works transparently with any Windows VPN or no VPN without probing vendor CLIs or conflicting with system routing.

### Honest Limitations (No Overclaims)
- **Same-user / Administrator host compromise:** `ML-PoolOps.exe` runs unprivileged (`asInvoker`) as your normal Windows user. Malware running with equal user privileges or Administrator/kernel access can still inspect process memory or attempt direct local RPC calls. Keep cold decommission keys strictly offline and protect the host OS.
- **Unsigned community installers:** Because ML-PoolOps does not use a paid commercial Authenticode certificate, the embedded Electron auto-updater intentionally **fails closed** and never silently installs unsigned binaries. Operators must download releases from GitHub and verify `SHA256SUMS.txt` before installing.
- **Elevation-dependent Windows operations:** Certain Windows actions—such as `w32tm /resync /force` clock resync or modifying Windows Firewall rules—require Administrator privileges. When running unprivileged, ML-PoolOps reports status honestly rather than fabricating a green check.
- **Screen-capture policy (Windows Phone Link convenience):** Desktop window capture protection (`setContentProtection`) is intentionally **not** enabled so operators can manage their node over Windows Phone Link or remote desktop workflows. Sensitive panels (hot-wallet seed reveal and Mobile Companion QR/code pairing) display explicit screen-capture warnings and auto-hide timers; operators must avoid screen sharing, recording, or Windows Recall while viewing secrets.
- **Optional plaintext hot-wallet `.txt` export:** The hot-wallet seed reveal panel retains an operator-initiated "Download Recovery .txt" convenience action gated behind a cloud-sync warning modal and Electron's native Windows **"Save As…"** dialog (`dontAddToRecent`, atomic `0o600` write) so operators choose an offline/encrypted USB path rather than silently writing plaintext secrets into OneDrive-synced `Downloads`. Operators must still store backups strictly offline (or write them on paper instead).

---

## 3. Defense-in-Depth Controls

### Loopback HTTP API & Daemon RPC Hardening
- **Strict `127.0.0.1` Binding:** Express HUD routes and Mintlayer daemon RPC clients (`node-daemon` `127.0.0.1:3030`, `wallet-rpc-daemon` `127.0.0.1:3034`) bind exclusively to loopback and fail closed on non-loopback hosts.
- **Session Auth, CSRF & Rate Limiting:** Per-boot 256-bit HUD authentication token, `Host`/`Origin` allowlist checks, `X-PoolOps-HUD` anti-CSRF header enforcement, child-process environment scrubbing (`buildSanitizedChildEnv` stripping session tokens and RPC credentials from all spawned daemons, PowerShell DPAPI helpers, and system probes), bounded request sizes, and per-route rate limiting (`enforceOsProbeRateLimit`) on OS-probing endpoints.
- **Mandatory Hot Wallet Encryption, Optional BIP-39 Passphrase & Cold-Vault Collision Guard:** Creating or recovering a Mainnet hot wallet requires a confirmed encryption password (`>= 8` characters, ASCII control characters stripped, leading/trailing space & invisible-Unicode hazard warnings; never trimmed) plus optional confirmed BIP-39 passphrase ("25th word") support. Recovery immediately checks Account 0 addresses against the configured Cold Decommission Vault and automatically purges and closes the wallet if a collision is detected. If initial encryption fails, the newly generated mnemonic is preserved and an inline **Encrypt Open Wallet Now** remediation action (`POST /api/mainnet/wallet/encrypt`) is presented.
- **Password Re-Verification & Brute-Force Throttling for Seed Reveal / Purge:** Both `POST /api/mainnet/wallet/reveal-seed` and `POST /api/mainnet/wallet/purge-seed` enforce non-disruptive password re-verification (using an async `crypto.scrypt` session verifier with a 20-minute TTL that clears on `lock-screen` / `suspend` / `shutdown`, plus 5-failure progressive cooldown from `60s` up to `300s`). Raw RPC error messages and rotating daemon logs (`%LOCALAPPDATA%\ML-PoolOps\logs\` under user-only ACLs) pass through `sanitizeSecretErrorText` so cookies, passwords, and candidate seed runs are redacted.
- **Confined Daemon Binary Execution & Verified Downloads (`src/server/daemonManager.ts`, `src/server/safeZip.ts`):** Managed Mintlayer Core releases are downloaded strictly from allowlisted GitHub/CDN HTTPS hosts, verified against official SHA-256 digests (failing closed on missing or mismatched digests), extracted with Zip-Slip/symlink/size caps, promoted atomically into `%LOCALAPPDATA%\ML-PoolOps\bin\`, and launched with `fs.realpathSync` confinement checks.

### Electron Runtime Hardening & Security Fuses (`scripts/apply-electron-fuses.mjs`)
- **Renderer Isolation:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, origin-checked IPC handlers, `requestSingleInstanceLock()`, strict external navigation allowlist, and `webRTCIPHandlingPolicy: 'disable_non_proxied_udp'`.
- **Dynamic Origin-Locked CSP:** `buildStrictCspHeader()` locks `connect-src` strictly to `'self'` plus the single bound `http://127.0.0.1:<port>` and `ws://127.0.0.1:<port>` origin (no wildcard loopback ports).
- **Packaged Electron Fuses (`afterPack`):** Before NSIS packaging, `scripts/apply-electron-fuses.mjs` flips six `@electron/fuses` V1 invariants on `ML-PoolOps.exe`:
  - `RunAsNode: false` — blocks local processes from launching `ML-PoolOps.exe` with `ELECTRON_RUN_AS_NODE=1` to inherit its Windows Firewall allow rules (`TCP 3001-3029` / `UDP 41235`).
  - `EnableNodeOptionsEnvironmentVariable: false` — blocks `NODE_OPTIONS` preload/flag injection.
  - `EnableNodeCliInspectArguments: false` — blocks `--inspect` / `--inspect-brk` debugger attachment.
  - `OnlyLoadAppFromAsar: true` — prevents loading loose code outside `app.asar`.
  - `EnableEmbeddedAsarIntegrityValidation: true` — verifies the `app.asar` header hash embedded in PE resources.
  - `EnableCookieEncryption: true` — encrypts Chromium's cookie store with the OS keystore.
- **`utilityProcess.fork()` Embedded Backend with SHA-256 Verification & `.env` Gating:** Because `RunAsNode` is fused off, the packaged desktop shell spawns the unpacked Express server (`dist-server/server.mjs`) using Electron's `utilityProcess.fork()` with an allowlisted environment. Before forking, `electron/main.ts` verifies the on-disk SHA-256 of `dist-server/server.mjs` against a build-time digest embedded inside ASAR-verified `dist-electron/main.cjs` (failing closed on mismatch or missing digest in packaged builds), and `src/server/loadDevEnv.ts` disables `.env` loading whenever `ML_POOLOPS_PACKAGED=1` or `NODE_ENV=production`.

### Clipboard Anti-Fallback & Secret-Paste Hardening
- **Strict Allowlist Cloud-Sync Blocking & No Plaintext Fallback (`writeClipboardHardened`):** All permanent custody secrets and sensitive payloads—including BIP-39 12/24-word recovery phrases, passwords/passphrases, private keys, `.mlvault` JSON, 6-digit codes, and long-lived `mlpo_live_` Bearer tokens—are unconditionally written on Windows via `ClipboardItem` tagged with `0x00000000` DWORD markers (`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory`, `CanUploadToCloudClipboard`), enforced strictly in the Electron main process with no renderer override. If the hardened clipboard write fails, ML-PoolOps **refuses to fall back to plain `clipboard.writeText()`**, preventing custody secrets from leaking into Windows Clipboard History (`Win+V`) or Microsoft Cloud Clipboard.
- **Scoped Cross-Device Clipboard Sync for Pairing URIs Only:** A standalone short-lived (3-minute, single-use) `mlpo_pair_` pairing URI/token is strictly allowlisted in the main process to skip the `CanUploadToCloudClipboard=0` marker so cross-device copy/paste (such as Windows Phone Link) works automatically without extra UI; it still enforces SHA-256 read-back verification, `clip-guard.json` persistence, and 30-second local auto-clear, and can never activate for recovery seeds, passwords, private keys, 6-digit codes, or `mlpo_live_` tokens.
- **Anti-Clipper Verification, Crash-Resilient Sweep & Auto-Wipe:** Every write performs SHA-256 read-back verification (clearing immediately on tampering), schedules a bounded auto-wipe TTL (`5–30 s`) for sensitive payloads, and persists a plaintext-free `{ sha256, expiresAtMs }` marker (`clip-guard.json`) so any expired secret left on the clipboard after a hard crash/kill is deterministically swept on next launch.
- **Secret-Paste, Copy-Out & Lock-Screen Scrubbing:** Capture-phase `paste` and native context-menu guards tag all password/passphrase inputs with `data-secret-input="password"` (blocking Cut/Copy even when the eye toggle is active, and blocking accidental pasting of 12–24 word seeds or private keys into password or public fields). Wall-clock countdown timers, `Win+L` (`lock-screen`), `suspend`, `shutdown`, `visibilitychange`, and window `blur` hooks automatically re-mask toggles and scrub revealed recovery seeds, passwords, passphrases, and Mobile Companion pairing codes/QRs.

### Mobile Companion Hardening (`src/server/companionInterop.ts`)
- **Opt-In Dedicated TLS 1.3 Listener:** Disabled by default (`allowMobileLanAccess: false`). When enabled, serves **only** `/api/poolops/v1/*` routes over TLS 1.3 (`TCP 3001`, with fallback port range `TCP 3001-3029` excluding Mintlayer Core ports `3030/3031/3034`)—desktop HUD and wallet endpoints are never mounted on this listener.
- **Defense-in-Depth Source-IP Allowlist (`isAllowedCompanionRemoteAddress`):** Rejects public internet client IPs (`403`) at the socket layer (`req.socket.remoteAddress`) regardless of the `Host` header, permitting only loopback, RFC 1918 LAN, Tailscale/CGNAT (`100.64.0.0/10`), and IPv6 ULA/link-local addresses. Paired with `Host` header validation and `remoteip`-scoped `Private/Domain` firewall rules in `build/installer.nsh`.
- **Hashed Device Tokens & Lockout:** Paired Bearer tokens are persisted strictly as SHA-256 hashes (zero plaintext tokens on disk), compared with `crypto.timingSafeEqual`, and protected by 5-failure lockout and short-lived one-time pairing codes.
- **Scoped UDP LAN Discovery (`UDP 41235`) & Hostname Hashing:** Replies only to loopback and the host's own physical LAN interface subnets (`isAllowedUdpDiscoverySource`), enforces per-IP and global rate limits, and hashes `node_id` (`computeUdpDiscoveryNodeId` -> `ml-node-<12-hex>`) so raw Windows `os.hostname()` is never broadcast.
- **Single-Use Cold Decommission Broadcast Nonces:** Offline Cold Vault signed transaction broadcasts require a verified single-use broadcast nonce and strict SCALE payload validation against the pending decommission request.
- **Opt-In Custom HTTPS Tunnel / Reverse Proxy (`POST /api/companion/tunnel-url`):** Disabled by default (`customTunnelUrl: null`). Operators who monitor remotely while keeping a commercial mobile VPN active may configure a single CA-signed `https://` public DNS origin (e.g., Cloudflare Tunnel, Caddy, Nginx, or Tailscale Serve) pointing at localhost — targeting the dedicated Companion-only TLS port `3001` is strongly recommended. Reverse proxies (especially proxies running on a separate LAN router, NAS, or single-board computer) **must preserve the original public `Host` header (`Host $http_host`)** so Mintlayer AIO verifies the proxy's CA certificate cleanly. ML-PoolOps enforces strict `https://` FQDN validation (blocking cleartext HTTP, IPs, paths, credentials, `.onion`, leading-zero ports, invisible Unicode format characters, and private suffixes), accepts the configured `Host` header **only** on `/api/poolops/v1/*` from allowed local/private sockets, rejects reverse-proxy forwarding headers (`CF-Ray`, `X-Forwarded-*`, `Forwarded`) with HTTP `403` on all desktop HUD routes (and on loopback-`Host` companion routes whenever the tunnel is disabled or cleartext `proto=http` is signaled), isolates authenticated paired-token rate limits from unauthenticated tunnel floods, closes active tunnel SSE streams and rotates/invalidates pairing codes when the tunnel changes or is disabled, omits self-signed `fp` pins for CA-signed tunnel origins so Android system trust roots verify the proxy TLS chain, and fails closed on tampered disk config. **Edge-Auth Recommendation for Public Tunnels:** Because tunneled traffic arrives from shared loopback (`127.0.0.1`), 5 unauthenticated probes to `/api/poolops/v1/pair/exchange` can invalidate active pairing codes and temporarily rate-limit `127.0.0.1` pairing attempts (already-paired Bearer telemetry/broadcast routes remain unaffected because Bearer auth runs before rate limiting). Place an edge gate (such as Cloudflare Access or mTLS) in front of public-facing tunnels.

### Host Resilience & Clock / Exposure Safeguards
- **SNTP Millisecond Clock-Drift Guard:** Pure-Node RFC 4330 SNTP checks (startup, every 20 minutes, post-resume) with `>500 ms` amber / `>1,500 ms` critical thresholds and fail-closed `unknown` status when offline.
- **Host Exposure, Power & Storage Guards:** Read-only detection of non-loopback RPC sockets, `Public` network profile switches (refusing to auto-start Companion LAN listener on Public networks), `powerMonitor` UPS/battery graceful quiesce, and a 5 GB Low-Disk Emergency Brake.

---

## 4. Automated Security & Regression Verification Suite

Run the complete verification pipeline locally via `npm test` (which executes `tsc --noEmit`, `npm run build:electron`, and all 23 isolated verification scripts with zero mutations to host Windows settings):

| Script | Coverage |
|---|---|
| `scripts/verify-core-v150-compat.ts` | Mintlayer Core `>=1.5.0 <=1.5.3` audited ceiling, CLI flags, archive SHA-256 parsing, Core v1.5.3 `SubmissionOutcomeUnknown` non-replay classification, PowerShell watchdog/updater AST checks, and release/README contract checks |
| `scripts/verify-wave1-companion-security.ts` | Companion TLS 1.3 listener, `remoteAddress` & `Host` allowlists, hashed Bearer auth, single-use broadcast nonces, UDP discovery subnet scoping & hostname hashing, and SSE sanitization |
| `scripts/verify-wave1-orchestrator.ts` | Orchestrator state invariants, Mainnet pool lifecycle gating, self-delegation reconciliation, and cold-decommission safety workflows |
| `scripts/verify-wave2-electron-hardening.ts` | Electron `BrowserWindow` hardening, IPC origin/sender checks, single-instance lock, `build/installer.nsh` hygiene, and Windows icon/AUMID integrity |
| `scripts/verify-wave3-hardening.ts` | End-to-end server security headers, DPAPI secret handling, saturation math, and loopback RPC validation |
| `scripts/verify-wave3-ui-electron.ts` | Strict CSP meta/header rewriting, scoped origin headers, CSV formula escaping, and Electron preload/renderer isolation invariants |
| `scripts/verify-security-audit.ts` | Penetration & regression tests for loopback auth, anti-DNS-rebinding, CSRF, CSP, clipboard/secret-paste guards, and zero-personal-data repo hygiene |
| `scripts/verify-bug-audit.ts` | Pre-flight smoke checks, Mainnet-only boot invariants, persistence regressions, and isolated `LocalUserDataStore` verification |
| `scripts/verify-streamlined-features.ts` | Streamlined 5-tab UI, Simple/Advanced defaults, bloat removal scan, VPN-agnostic health checks, and Electron packaging exclusions |
| `scripts/verify-daemon-manager.ts` | Pure-Node `SafeZip` security checks, SHA-256 binary promotion, Phase 1->IBD->Phase 2 launch, crash supervision, fail-closed IBD shutdown, and Electron 195s reversible quit |
| `scripts/verify-audit-fixes.ts` | Regression coverage for all 66 v1.6.1 audit findings + live Mainnet IBD stall recovery, Core v1.5.1 already-unlocked wallet handling, and Companion SSE recursion-storm prevention |
| `scripts/verify-app-update-notice.ts` | Read-only `TheFlyingHotDog/ml-poolops` GitHub Releases watcher, `.exe` download/redirect blocking, `SHA256SUMS.txt` + digest cross-verification, dismiss persistence, and UI command/SHA sanitization |
| `scripts/verify-clock-drift-guard.ts` | SNTP/w32tm/HTTPS clock-drift confirmation guard, RFC 9110/9111/9211/7234 cache-header rejection, concurrency serialization, stale resync error cleanup, and Windows multi-NIC/VPN profile detection (`-IncludeHidden`) |
| `scripts/verify-passphrase-security.ts` | Passphrase & wallet-secret audit regression suite (`P-1`–`P-10`): mandatory password confirmation, optional BIP-39 passphrase & Cold Vault recovery collision guard, password-gated `purge-seed`, 5-failure cooldown & `lock-screen` verifier wipe, sanitized child env & error redaction, native Save-As export (`dontAddToRecent`), and `clip-guard.json` post-crash clipboard sweep |
| `scripts/verify-unbonding-countdown.ts` | Live 7,200-block unbonding & unstaking countdown math, mempool gating, multi-pending-tx isolation, persistence & eviction rollback, Companion API v1 payload parity, and React SSR + `useEffect` interval hygiene |
| `scripts/verify-daemon-isolation-and-indexer.ts` | Isolated `ConfigUpdateEngine` / `HotWalletRpcService` cookie & dataDir containment, live-server test RPC isolation guard, and public Indexer API transient-blip hysteresis & honest recovery logs |
| `scripts/verify-overview-clarity.ts` | Overview Launch Ready vs. Deploy Mainnet Pool pre-broadcast breakdowns, threshold/calculator validation parity with `server.ts`, 100%-margin harvest advisories, Operator Guide SSR, and Mainnet safety invariants |
| `scripts/verify-autofill-and-topup.ts` | Manual per-pool Top Up Self-Delegation (`delegation_stake` + HTTP `200`/`400`/`409`/`429`, H9 double-stake/eviction rollback), Strategy #3 Auto-Fill Existing Pools (BigInt saturation cap math, zero-churn cap-preserving harvesting, Phase B transition, dynamic gas reserve, modal disclosures, and LF/no-BOM hygiene) |
| `scripts/verify-self-delegation-unstake.ts` | Post-decommission live `delegation_list_ids` reconciliation, exponential-backoff sweep retry & manual recovery, active-pool partial (`delegation_withdraw`) & full (`staking_sweep_delegation`) self-delegation unstaking, rewards-first tax separation, mempool mutual exclusion, eviction/timeout guards, HTTP `200`/`400`/`409`/`429` routes, and React SSR + LF/no-BOM hygiene |
| `scripts/verify-auto-launch.ts` | Explicit Mainnet `confirmAutoLaunch: true` opt-in contract, legacy M11 upgrade coercion, Cold-edit/Sweep/Auto-Fill-OFF revocation, autonomous `staking_create_pool` + Auto-Fill multi-pool serialization, 10-minute ambiguous timeout hold-off (auto & manual, socket drops, HTTP `408`/`499`), and merged 2-card UI + `AutoLaunchConfirmModal` SSR & LF/no-BOM hygiene |
| `scripts/verify-collapsible-and-compact-pools.ts` | SSR- and error-safe collapsible section `localStorage` persistence, collapsed fleet & hold-policy summary rollups (excluding swept historical pledge while surfacing urgent states), accessible `<h2><button aria-expanded>` disclosure semantics, compact 3-column `Active Staking Pools` card completeness, single fleet-level Account 0 `Pause Fleet`/`Resume Fleet` header control & route/concurrency invariants, ARIA progressbar clamping, and LF/no-BOM hygiene |
| `scripts/verify-rewards-blocks-accuracy.ts` | Zero IEEE-754 micro-ML drift in `mlToAtomsFloor` / `parseDecimalToAtoms`, Core v1.5.2 compounded `p.pledge` & strict no-upward-overwrite pledge invariants, safe `unit === 'ML'` ledger repair (`simML`-immune, fail-closed, idempotent), on-chain 24h/7d/30d per-pool block window backfill, continuous oversaturation dilution & non-colliding `99.99%`/`100.01%` saturation formatting, and Companion per-pool block/decommission payload parity |
| `scripts/verify-auto-trim-excess.ts` | Opt-in Auto-Trim Excess Self-Delegation Above Cap: exact BigInt zero-oscillation cap math, atomic strategy validation & fail-closed sweep guard, PC Staging Wallet routing & rewards-first tax split, multi-slot cascade & stale indexer defense, expired `OVERSATURATED_HOLD` rescue vs. fail-closed transient deferral/timeout/in-flight protection & non-rescuable Cold Decommission fallthrough, HTTP `/api/reward-strategy` & Companion telemetry, React SSR, and LF/no-BOM hygiene |

---

## 5. Verifying Official Downloads

Always download Windows installers from the [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) section of this GitHub repository and verify the SHA-256 hash against the `SHA256SUMS.txt` attached to the release before running it:

```powershell
Get-FileHash .\ML-PoolOps-Setup-1.7.14-x64.exe -Algorithm SHA256
```

*(Replace `1.7.14` with the exact release version you downloaded.)*

---

## 6. Reporting a Vulnerability

If you discover a security issue, **please do not open a public GitHub Issue**. Instead:
1. Open the repository's **Security** tab on GitHub and click **Report a vulnerability** (GitHub Private Vulnerability Reporting / Security Advisories).
2. Include clear reproduction steps, app version, Windows version, and relevant sanitized logs.
3. **Never** include RPC cookies, DPAPI-sealed files, Companion Bearer tokens, private keys, or seed phrases in any report.
