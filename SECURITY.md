# Security Policy — ML-PoolOps

> **Independent Project Notice:** ML-PoolOps is an independent, community-built open-source Windows desktop application. It is not affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l.

This document describes ML-PoolOps's **v1.5.1** security architecture, threat model, defense-in-depth controls, explicit operational boundaries, and automated verification suite.

---

## 1. Key Custody & Data Isolation Architecture

- **Strict Hot / Main / Cold Key Separation:**
  - **Hot Staking Key:** Stays strictly inside your local official Mintlayer `wallet-rpc-daemon`.
  - **Main Payout Address (`mtc1...`):** Public address only.
  - **Cold Decommission Address (`mtc1...`):** Public address only — ML-PoolOps **never** asks for, imports, or stores cold private keys or seed phrases. Offline signing is performed externally (e.g., via Mintlayer AIO).
- **Strict Mainnet Address Gating:** In Live Mainnet mode, only valid Bech32m `mtc1...` addresses are accepted (`tmt1...` testnet addresses are rejected).
- **Encrypted Local Vault & Secrets at Rest:**
  - Local secrets (vault data, binary integrity manifest, out-of-band alerting credentials, and rotated config snapshots) are sealed at rest with **Windows DPAPI (`CurrentUser`)** and/or **AES-256-GCM**; exportable `.mlvault` backups use `scrypt` key derivation.
- **Strict User-Data Isolation & Zero Personal Data in Releases:**
  - All personal vaults, wallet registries, RPC cookies, DPAPI-sealed manifests/snapshots, canary files, and logs live strictly outside the application installation directory in `%LOCALAPPDATA%\ML-PoolOps\user-data\` under user-only NTFS ACLs.
  - Enforced continuously by `src/server/shareabilityScanner.ts` (zero `.mlvault`, `.env`, wallet DBs, RPC cookies, or hardcoded Bech32m `mtc1...`/`tmt1...` addresses in source repos or packaged artifacts).

---

## 2. Threat Model & Explicit Security Boundaries

### What ML-PoolOps Actively Defends Against
- **Remote network & browser attacks:** Loopback-only HUD/RPC binding, anti-DNS-rebinding, `Host`/`Origin` enforcement, per-boot session tokens, narrow dynamic CSP, and Companion source-IP + TLS 1.3 + hashed Bearer authentication.
- **VPN drops & network privacy leaks:** Live VPN adapter/default-route/split-tunnel coherence verification, IPv6/DNS/DoH/WebRTC leak diagnostics, opt-in *"Require VPN for Staking"* hysteresis latch, opt-in Windows Firewall kill-switch rules, and opt-in loopback-only `socks5h://` remote-DNS proxy routing.
- **Local unprivileged runtime abuse & clipboard/screen leakage:** `@electron/fuses`, `utilityProcess.fork()`, Electron sandbox/contextIsolation, `setContentProtection(true)`, HUD Privacy Lock, secret-paste blocking, and Windows clipboard anti-fallback + anti-clipper verification.
- **Post-install binary tampering, unauthorized local wallet spends, and ransomware:** DPAPI-authenticated SHA-256 binary integrity manifest with a fail-closed pre-op gate, Mainnet spendable-balance anomaly monitoring, and an isolated `user-data/` ransomware canary.
- **Supply-chain & backup operational hazards:** Unsigned auto-update fail-closed gating, Mintlayer Core `>=1.5.0 <1.6.0` archive SHA-256 verification, backup drift alerts, weekly vault integrity verification, and read-only OneDrive/cloud-sync exposure detection.

### Honest Limitations (No Overclaims)
- **Same-user / Administrator host compromise:** `ML-PoolOps.exe` runs unprivileged (`asInvoker`) as your normal Windows user. Malware running with equal user privileges or Administrator/kernel access can still inspect process memory or attempt direct local RPC calls. Keep cold decommission keys strictly offline and protect the host OS.
- **Unsigned community installers:** Because ML-PoolOps does not use a paid commercial Authenticode certificate, the embedded Electron auto-updater intentionally **fails closed** and never silently installs unsigned binaries. Operators must download releases from GitHub and verify `SHA256SUMS.txt` before installing.
- **Elevation-dependent Windows telemetry:** Certain Windows checks—such as `MSAcpi_ThermalZoneTemperature`, `wg.exe show`, `Get-StorageReliabilityCounter` on restricted controllers, `w32tm /resync /force`, Windows Firewall kill-switch installation, and Windows Defender exclusion inspection/creation—require Administrator privileges. When running unprivileged, ML-PoolOps reports `unverified` or `unsupported` honestly rather than fabricating a green status.

---

## 3. Defense-in-Depth Controls

### Loopback HTTP API & Daemon RPC Hardening
- **Strict `127.0.0.1` Binding:** Express HUD routes and Mintlayer daemon RPC clients (`node-daemon` `127.0.0.1:3030`, `wallet-rpc-daemon` `127.0.0.1:3034`) bind exclusively to loopback and fail closed on non-loopback hosts.
- **Session Auth, CSRF & Rate Limiting:** Per-boot HUD authentication token, `Host`/`Origin` allowlist checks, child-process environment scrubbing, bounded request sizes, and per-route rate limiting (`enforceOsProbeRateLimit`) on OS-probing endpoints.
- **Confined Daemon Binary Execution:** Managed binaries (`node-daemon.exe`, `wallet-rpc-daemon.exe`) and `ml-poolops-watchdog.ps1` are resolved with `fs.realpathSync` confinement checks against `%LOCALAPPDATA%\ML-PoolOps\bin\` and `%LOCALAPPDATA%\ML-PoolOps\` to block NTFS junction/symlink escapes.

### Electron Runtime Hardening & Security Fuses (`scripts/apply-electron-fuses.mjs`)
- **Renderer Isolation:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, origin-checked IPC handlers, `requestSingleInstanceLock()`, strict external navigation allowlist, and `webRTCIPHandlingPolicy: 'disable_non_proxied_udp'`.
- **Dynamic Origin-Locked CSP:** `buildStrictCspHeader()` locks `connect-src` strictly to `'self'` plus the single bound `http://127.0.0.1:<port>` and `ws://127.0.0.1:<port>` origin (no wildcard loopback ports).
- **Packaged Electron Fuses (`afterPack`):** Before NSIS packaging, `scripts/apply-electron-fuses.mjs` flips six `@electron/fuses` V1 invariants on `ML-PoolOps.exe`:
  - `RunAsNode: false` — blocks local processes from launching `ML-PoolOps.exe` with `ELECTRON_RUN_AS_NODE=1` to inherit its Windows Firewall allow rules (`TCP 3001` / `UDP 41235`).
  - `EnableNodeOptionsEnvironmentVariable: false` — blocks `NODE_OPTIONS` preload/flag injection.
  - `EnableNodeCliInspectArguments: false` — blocks `--inspect` / `--inspect-brk` debugger attachment.
  - `OnlyLoadAppFromAsar: true` — prevents loading loose code outside `app.asar`.
  - `EnableEmbeddedAsarIntegrityValidation: true` — verifies the `app.asar` header hash embedded in PE resources.
  - `EnableCookieEncryption: true` — encrypts Chromium's cookie store with the OS keystore.
- **`utilityProcess.fork()` Embedded Backend:** Because `RunAsNode` is fused off, the packaged desktop shell spawns the unpacked Express server (`dist-server/server.mjs`) using Electron's `utilityProcess.fork()` with an allowlisted environment.
- **Screen-Capture & Idle Privacy:** Enables `mainWindow.setContentProtection(true)` on sensitive views (or globally) and hooks `powerMonitor` (`lock-screen` + `getSystemIdleTime()`) for HUD Privacy Lock without locking `wallet-rpc-daemon` or disrupting PoS staking.

### Clipboard Anti-Fallback & Secret-Paste Hardening
- **No Plaintext Fallback on Windows (`writeClipboardHardened`):** Sensitive payloads are written via `ClipboardItem` tagged with Windows `0x00000000` DWORD markers (`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory`, `CanUploadToCloudClipboard`). If the hardened clipboard write fails, ML-PoolOps **refuses to fall back to plain `clipboard.writeText()`**, preventing secrets from leaking into Windows Clipboard History (`Win+V`) or Cloud Sync.
- **Anti-Clipper Verification & Auto-Wipe:** Every write performs SHA-256 read-back verification (clearing immediately on tampering) and schedules a bounded auto-wipe TTL (`5–30 s`) for sensitive payloads.
- **Secret-Paste Prevention:** Capture-phase `paste` and context-menu guards block accidental pasting of 12/24-word mnemonics, `xprv`/`mprv` extended private keys, and PEM private keys into HUD inputs.

### Mobile Companion Hardening (`src/server/companionInterop.ts`)
- **Opt-In Dedicated TLS 1.3 Listener:** Disabled by default (`allowMobileLanAccess: false`). When enabled, serves **only** `/api/poolops/v1/*` routes over TLS 1.3 (`TCP 3001`)—desktop HUD and vault endpoints are never mounted on this listener.
- **Defense-in-Depth Source-IP Allowlist (`isAllowedCompanionRemoteAddress`):** Rejects public internet client IPs (`403`) at the socket layer (`req.socket.remoteAddress`) regardless of the `Host` header, permitting only loopback, RFC 1918 LAN, Tailscale/CGNAT (`100.64.0.0/10`), and IPv6 ULA/link-local addresses. Paired with `Host` header validation and `remoteip`-scoped `Private/Domain` firewall rules in `build/installer.nsh`.
- **Hashed Device Tokens & Lockout:** Paired Bearer tokens are persisted strictly as SHA-256 hashes (zero plaintext tokens on disk), compared with `crypto.timingSafeEqual`, and protected by 5-failure lockout and short-lived one-time pairing codes.
- **Scoped UDP LAN Discovery (`UDP 41235`) & Hostname Hashing:** Replies only to loopback and the host's own physical LAN interface subnets (`isAllowedUdpDiscoverySource`, excluding commercial VPN shared ranges), enforces per-IP and global rate limits, and hashes `node_id` (`computeUdpDiscoveryNodeId` -> `ml-node-<12-hex>`) so raw Windows `os.hostname()` is never broadcast.
- **Sanitized 21-Event SSE Stream:** Operational and pool SSE payloads strip Windows/Unix filesystem paths and bearer tokens before dispatch.

### VPN Protection, Kill-Switch & Loopback-Only SOCKS5h Proxy
- **Real OS VPN & Leak Verification (`src/server/vpnNetworkGuard.ts`):** Uses read-only System32 PowerShell probes (excluding Hyper-V, WSL, Docker, VMware, VirtualBox, and loopback virtual adapters) to inspect VPN adapters, default-route `ifIndex`, `node-daemon.exe` outbound socket bindings, global unicast IPv6 (`2000::/3`), DNS/DoH configuration, and `ML-PoolOps-VPN-KillSwitch` firewall rules.
- **Opt-In Staking Latch & Elevated Firewall Kill-Switch:** Supports an opt-in hysteresis-backed `staking_stop` latch on tunnel loss and generates opt-in elevated PowerShell kill-switch (`ml-poolops-vpn-killswitch.ps1`) and 1-click rollback (`ml-poolops-vpn-killswitch-rollback.ps1`) scripts scoped to `node-daemon.exe`.
- **Loopback-Only Fail-Closed SOCKS5h Client (`src/server/socks5HttpsClient.ts`):** Pure-Node RFC 1928 SOCKS5h + TLS client for external indexer and release checks. Enforces strict loopback proxy hosts (`127.0.0.1` or `::1`, rejecting `localhost` and remote IPs), always sends `ATYP = 0x03` (`DOMAINNAME`) for remote DNS resolution, requires `rejectUnauthorized: true` TLS verification, sets `redirect: 'error'`, ignores `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, and defaults to `failClosedWhenProxyDown: true`.

### Runtime Binary Integrity Manifest & Fail-Closed Pre-Op Gate (`src/server/binaryIntegrityGuard.ts`)
- **Monitored Artifacts:** Hashes confined `node-daemon.exe`, `wallet-rpc-daemon.exe`, and `ml-poolops-watchdog.ps1` on disk and verifies live running `node-daemon` / `wallet-rpc-daemon` process executable paths and SHA-256 hashes.
- **DPAPI-Authenticated Manifest:** Stores baseline hashes in `<userDataDir>/binary-integrity-manifest.json` sealed with Windows DPAPI (`CurrentUser`) on `win32` (never silently downgraded to plaintext; corrupted or tampered manifests fail closed as `'mismatch'`).
- **Fail-Closed Pre-Op Gate:** `assertPreOpIntegrity()` re-verifies before sensitive live Mainnet operations (`unlockDaemonHotWallet`, `createMainnetPoolConfirmed`, and signed transaction broadcasts) and blocks execution whenever a baselined file, running daemon path, or manifest fails verification. Unbaselined fresh installs warn honestly without faking `'verified'`.

### Backup Guard, Wallet Spend Anomaly & Ransomware Canary
- **Backup Drift, Snapshots & Cloud-Sync Scan (`src/server/backupGuard.ts`):** Tracks pool count and SHA-256 digests of cold addresses at `.mlvault` export (zero raw addresses logged), runs weekly vault integrity checks, rotates DPAPI-sealed local config snapshots in `<userDataDir>/backups/`, and performs bounded read-only scans of OneDrive / cloud-sync / Desktop / Downloads folders for exposed `.mlvault` or plaintext recovery files.
- **Unauthorized Spend & Ransomware Canary (`src/server/walletSpendCanaryGuard.ts`):** Monitors Mainnet spendable ML balance deltas against ML-PoolOps's known outbound spend ledger and locked-stake shifts (with configurable confirmation-lag hysteresis to absorb UTXO change lag), and checks an isolated `<userDataDir>/.ml-poolops-canary.json` (+ `.sig`) file and top-level ransomware extensions. Both auto-lock actions default to `false` (alert-only unless explicitly opted in).
- **Out-of-Band Critical Alerting (`src/server/alertNotifier.ts`):** Webhook, Telegram, and Discord credentials are DPAPI-sealed at rest (never returned to the renderer), endpoints enforce HTTPS-only + SSRF IP blocking (loopback, RFC 1918, CGNAT, link-local/cloud metadata, ULA) + `redirect: 'error'`, and payloads redact addresses, seeds, tokens, and balances by default.

### Host Resilience & Clock / Exposure Safeguards
- **SNTP Millisecond Clock-Drift Guard:** Pure-Node RFC 4330 SNTP checks (startup, every 20 minutes, post-resume) with `>500 ms` amber / `>1,500 ms` critical thresholds and fail-closed `unknown` status when offline.
- **Host Exposure, Power & Storage Guards:** Read-only detection of non-loopback RPC sockets, `Public` network profile switches, truthful Defender exclusion status, `powerMonitor` UPS/battery graceful quiesce, Windows Update pending-reboot warnings, SSD/NVMe SMART health & chain-data growth forecasting, and opt-in ACPI/NVMe thermal protection.

---

## 4. Automated Security Verification Suite

Run the complete verification pipeline locally via `npm test` (which executes `tsc --noEmit`, `npm run build:electron`, and all 9 isolated verification scripts with zero mutations to host Windows settings):

| Script | Coverage |
|---|---|
| `scripts/verify-pc-vpn-protection.ts` | Behavioral & live HTTP suite covering VPN/split-tunnel/IPv6/DNS/kill-switch, SNTP/firewall/host exposure, UPS/Windows Update/SSD SMART/thermal guards, DPAPI binary integrity & pre-op gate, backup drift/snapshots/cloud scan, Electron fuses/clipboard/HUD lock, loopback SOCKS5h proxy, spend/canary guard, and 21-event Companion SSE |
| `scripts/verify-security-audit.ts` | Penetration & regression tests for loopback auth, anti-DNS-rebinding, CSRF, CSP, clipboard/secret-paste guards, DPAPI/AES-256-GCM vault crypto, and repo shareability hygiene |
| `scripts/verify-wave1-companion-security.ts` | Companion TLS 1.3 listener, `remoteAddress` & `Host` allowlists, hashed Bearer auth, lockout, UDP discovery subnet scoping & hostname hashing, and SSE event schema/sanitization |
| `scripts/verify-wave2-electron-hardening.ts` | Electron `BrowserWindow` hardening, IPC origin/sender checks, single-instance lock, `build/installer.nsh` hygiene, and packaged `shareabilityScanner` checks |
| `scripts/verify-wave3-hardening.ts` | End-to-end server security headers, DPAPI secret handling, and large-bundle shareability scanning |
| `scripts/verify-wave3-ui-electron.ts` | Strict CSP meta/header rewriting, scoped origin headers, and Electron preload/renderer isolation invariants |
| `scripts/verify-core-v150-compat.ts` | Mintlayer Core `>=1.5.0 <1.6.0` CLI flags, archive SHA-256 parsing, PowerShell watchdog/updater AST checks, and UI/tooltip/README contract checks |
| `scripts/verify-wave1-orchestrator.ts` | Orchestrator state invariants, pool lifecycle gating, and cold-decommission safety workflows |
| `scripts/verify-bug-audit.ts` | Pre-flight smoke checks, persistence regressions, and zero-personal-data shareability verification |

---

## 5. Verifying Official Downloads

Always download Windows installers from the [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) section of this GitHub repository and verify the SHA-256 hash against the `SHA256SUMS.txt` attached to the release before running it:

```powershell
Get-FileHash .\ML-PoolOps-Setup-1.5.1-x64.exe -Algorithm SHA256
```

*(Replace `1.5.1` with the exact release version you downloaded.)*

---

## 6. Reporting a Vulnerability

If you discover a security issue, **please do not open a public GitHub Issue**. Instead:
1. Open the repository's **Security** tab on GitHub and click **Report a vulnerability** (GitHub Private Vulnerability Reporting / Security Advisories).
2. Include clear reproduction steps, app version, Windows version, and relevant sanitized logs.
3. **Never** include RPC cookies, `.mlvault` files, DPAPI-sealed files, webhook URLs/bot tokens, Companion Bearer tokens, private keys, or seed phrases in any report.
