# ML-PoolOps

**An independent Windows 11 desktop orchestrator for managing Mintlayer (`ML`) Mainnet staking pools, delegators, live on-chain sync, hardened PC & VPN host protection, and offline cold-decommission workflows.**

> **Disclaimer:** ML-PoolOps is an independent open-source community project. It is **not** affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l. Always verify download checksums and test carefully when managing Mainnet staking infrastructure.

---

## Download & Install (Windows 11)

Ready-to-run Windows installers are published on the [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) page.

1. Open the latest release under [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases).
2. Download `ML-PoolOps-Setup-<version>-x64.exe` (e.g., `ML-PoolOps-Setup-1.5.1-x64.exe`) and `SHA256SUMS.txt`.
3. Verify the file checksum in PowerShell before running:
   ```powershell
   Get-FileHash .\ML-PoolOps-Setup-<version>-x64.exe -Algorithm SHA256
   ```
4. Run the installer and approve the Windows UAC prompt so the installer can register least-privilege `Private/Domain` Windows Firewall rules (`TCP 3031` for `node-daemon.exe`, plus `remoteip`-scoped `TCP 3001` HTTPS and `UDP 41235` LAN discovery for Mobile Companion; all rules and HKCU sign-in auto-start entries are removed cleanly on uninstall). The `ML-PoolOps.exe` app itself always runs unprivileged (`asInvoker`) as your normal Windows user and preserves `%LOCALAPPDATA%\ML-PoolOps\user-data\` across upgrades. *(Note: Because this is a free community open-source installer without a paid commercial code-signing certificate, Windows SmartScreen may show an "Unknown publisher" notice. Always verify the SHA-256 hash above—or build directly from this source code—before proceeding.)*

---

## Updates & Mintlayer Core Compatibility

ML-PoolOps separates **automatic local monitoring** from **software upgrades that require your approval**:

- **What runs automatically in-app:**
  - Local `127.0.0.1` RPC port and cookie discovery (`node-rpc-cookie` / `wallet-rpc-cookie`) and automatic public indexer failover (`api-server.mintlayer.org` -> local `node-daemon` RPC).
  - Release monitoring every 6 hours against official [**Mintlayer Core Releases**](https://github.com/mintlayer/mintlayer-core/releases) and [**ML-PoolOps Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) to show in-app status notices.
- **ML-PoolOps desktop app updates (manual via GitHub Releases):**
  - Because community open-source builds are **not** commercially Authenticode-signed, the embedded Electron auto-updater intentionally **fails closed** and never silently downloads or installs unsigned binaries.
  - When ML-PoolOps notifies you of a new version, download the new `ML-PoolOps-Setup-<version>-x64.exe` and `SHA256SUMS.txt` from [**TheFlyingHotDog/ml-poolops Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases), verify the checksum with `Get-FileHash -Algorithm SHA256`, and run the installer.
  - Your private data in `%LOCALAPPDATA%\ML-PoolOps\user-data\` (hot wallet DB, saved `mtc1...` addresses, `mainnet-pools.json`, DPAPI-sealed manifests/snapshots, logs, and settings) is always preserved across installer upgrades.
- **Mintlayer Core compatibility (`v1.5.x`, `>=1.5.0 <1.6.0`):**
  - ML-PoolOps is tested and validated for **Mintlayer Core `v1.5.x` (`>=1.5.0 <1.6.0`; `v1.5.1` recommended)**.
  - **ML-PoolOps cannot automatically adapt to breaking Mintlayer Core updates** — including new minor/major series (such as `v1.6.0+` or `v2.0.0+`), consensus hard forks, CLI flag renames, JSON-RPC schema changes, or Indexer API changes.
  - The in-app UI never swaps live Mainnet `node-daemon.exe` or `wallet-rpc-daemon.exe` binaries directly. The optional exported Windows PowerShell script (`ml-poolops-autoupdater.ps1`) only auto-swaps SHA-256-verified **patch releases within the tested `v1.5.x` range** and blocks minor/major/hard-fork releases.
  - **Before upgrading Mintlayer Core across any new minor, major, or consensus hard-fork release**, always check [**TheFlyingHotDog/ml-poolops Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) first for a compatible ML-PoolOps update, then upgrade `node-daemon.exe` and `wallet-rpc-daemon.exe` together.

---

## Key Features

### Pool Orchestration & Cold Custody
- **Official Local Daemon Integration:** Connects strictly over loopback (`127.0.0.1`) to your local official Mintlayer `node-daemon` and `wallet-rpc-daemon` using named JSON-RPC 2.0 payloads.
- **Live On-Chain Pool & Delegation Sync:** Reconciles active pools (`mpool1...`) and delegations (`mdelg1...`) directly from your local node and Mainnet indexer, with Mintlayer Core `v1.5.x` (`>=1.5.0 <1.6.0`) compatibility gating, Block #806,500 readiness, and live GitHub release monitoring.
- **Hot / Main / Cold Key Separation:** Enforces strict separation between hot staking keys, public reward payout addresses (`mtc1...`), and offline cold decommission addresses — never asking for cold private keys or seed phrases.
- **Offline Cold Decommission Wizard:** Generates unsigned decommission transaction hex (`staking_decommission_pool_request`) for offline signing and broadcasts the signed transaction via `node_submit_transaction`.
- **Profit Optimizer, Saturation Guard & Tax Export:** Pulls live Mainnet staked supply and chain tip metrics to model APY, saturation, and pool margins, plus formula-safe RFC-4180 tax ledger CSV export.
- **Mobile Companion Pairing (`Mintlayer AIO`):** Pair securely over TLS 1.3 HTTPS (QR code or 6-digit pairing code) with the [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio) Android app for real-time 21-event SSE telemetry and offline cold-decommission signing.
- **Isolated Local Profile Storage & Simulation Mode:** Keeps all encrypted `.mlvault` files, pool registries, saved addresses, and local RPC cookies strictly inside `%LOCALAPPDATA%\ML-PoolOps\user-data\` outside the application folder, and includes an isolated Simulation Mode with zero live Mainnet RPC calls.

### Hardened PC & VPN Protection Suite (v1.5.0)

#### VPN, Leak & Network Privacy
- **Live VPN Tunnel & Split-Tunnel Coherence Monitor:** Read-only Windows inspection (`Get-NetAdapter`, default-route `ifIndex`, `Get-VpnConnection`, excluding Hyper-V/WSL/Docker/VMware virtual adapters) paired with `Get-NetTCPConnection` socket verification confirming `node-daemon.exe` outbound peers use the VPN interface rather than a physical NIC, plus optional baseline egress-IP drift detection.
- **Opt-In "Require VPN for Staking" Latch:** Configurable hysteresis (default 3 consecutive drop samples) that automatically invokes `staking_stop` on sustained tunnel loss and requires explicit manual resume once the tunnel stabilizes.
- **OS-Level Windows Firewall Kill-Switch & 1-Click Rollback:** Opt-in elevated PowerShell helper (`ml-poolops-vpn-killswitch.ps1`, firewall group `ML-PoolOps-VPN-KillSwitch`) allowing `node-daemon.exe` outbound traffic only on the pinned VPN interface and `127.0.0.1` loopback while blocking physical Ethernet/Wi-Fi adapters, paired with `ml-poolops-vpn-killswitch-rollback.ps1` and live read-only rule verification.
- **IPv6, DNS, DoH & WebRTC Leak Diagnostics:** On-demand inspection of non-VPN global unicast IPv6 (`2000::/3`), `Get-DnsClientServerAddress` / `Get-DnsClientDohServerAddress` plaintext-DNS checks, and Electron `webRTCIPHandlingPolicy: 'disable_non_proxied_udp'`.
- **Opt-In Loopback-Only Tor / SOCKS5h Proxy & Native VPN Telemetry:** Zero-dependency pure-Node RFC 1928 `socks5h://127.0.0.1:<port>` (or `[::1]`) routing with remote DNS (`ATYP = 0x03`) and fail-closed default for external indexer and GitHub release checks, plus optional read-only native WireGuard (`wg.exe show`) handshake freshness and Tailscale exit-node health telemetry.

#### Desktop Runtime & Privacy Hardening
- **Electron Security Fuses & `utilityProcess.fork()` Backend:** Packaged builds flip `@electron/fuses` (`RunAsNode: false`, `EnableNodeOptionsEnvironmentVariable: false`, `EnableNodeCliInspectArguments: false`, `OnlyLoadAppFromAsar: true`, `EnableEmbeddedAsarIntegrityValidation: true`, `EnableCookieEncryption: true`) and run the embedded Express backend via Electron `utilityProcess.fork()`.
- **Dynamic Origin-Locked CSP, Anti-Screen-Capture & Hardened Clipboard:** Narrow dynamic Content Security Policy scoped to the bound loopback origin, `setContentProtection(true)` to block screen capture / Windows Recall on sensitive views, and hardened clipboard writes with SHA-256 anti-clipper read-back, bounded auto-wipe TTL, and blocked plaintext fallback for secrets.
- **HUD Privacy Lock (Zero PoS Disruption):** Hooks Windows `lock-screen` and configurable system idle timeouts to hide sensitive views, wipe clipboard secrets, and lock the HUD behind a local PIN **without** locking `wallet-rpc-daemon` or pausing Proof-of-Stake block signing.
- **Honest Desktop Shutdown Controls:** Separates **`Quit HUD (Daemons Keep Staking)`** (closes only the desktop UI and embedded server) from **`Stop Staking & Daemons + Quit`** (explicit confirmation modal that gracefully executes `staking_stop` -> wallet close -> IBD-safe `node_shutdown`).

#### Host, Staking, Storage & Runtime Integrity Guards
- **SNTP Millisecond Clock-Drift Guard & `W32Time` Health:** Pure-Node RFC 4330 SNTP UDP probes (startup, every 20 minutes, and post-resume) with amber (`>500 ms`) and critical (`>1,500 ms`) PoS thresholds, fail-closed `unknown` status when offline, `W32Time` health inspection, and explicit elevated resync guidance.
- **Async Locale-Safe Firewall & Host Exposure Audit:** Non-blocking PowerShell `Get-NetFirewallRule` verification (checking Action, Port, Program, and Profile across all Windows locales) plus a Host Exposure Audit alerting on non-loopback RPC sockets (`3030`/`3034`), `Public` network profile switches, and truthful Windows Defender exclusion status.
- **UPS / Battery Power & Windows Update Guards:** Hooks Electron `powerMonitor` (`on-battery`, `suspend`, `resume`, `shutdown`) and Windows battery telemetry for graceful quiesce on critical power loss and post-resume re-verification, plus read-only Windows Update pending-reboot & Active Hours monitoring so unattended overnight reboots never silently leave your hot wallet locked.
- **SSD / NVMe SMART Health, Chain-Data Growth Forecasting & Low-Disk Brake:** Periodic read-only `Get-PhysicalDisk` / `Get-StorageReliabilityCounter` wear, temperature, and uncorrected-error monitoring; persisted daily `mainnet-ssd/` growth tracking forecasting days until the 15 GB warning and 5 GB emergency brake; and bloated `*.log` detection.
- **Continuous Runtime Binary Integrity Verification:** DPAPI-authenticated `binary-integrity-manifest.json` tracking SHA-256 hashes of confined `node-daemon.exe`, `wallet-rpc-daemon.exe`, and `ml-poolops-watchdog.ps1` (plus running daemon executable paths), enforcing a fail-closed pre-op gate before `unlockDaemonHotWallet`, `createMainnetPoolConfirmed`, and signed transaction broadcasts.
- **Backup Drift, Scheduled Integrity, DPAPI Config Snapshots & Cloud-Sync Scan:** Detects `.mlvault` backup drift when pool counts or cold-address hashes change, runs weekly automated vault integrity checks, rotates DPAPI-sealed config snapshots inside `%LOCALAPPDATA%\ML-PoolOps\user-data\backups\`, and scans OneDrive / cloud-sync / Desktop / Downloads folders read-only for accidentally exposed `.mlvault` or recovery files.
- **Thermal & CPU Throttling Guard:** Optional read-only ACPI/NVMe temperature monitoring (gracefully degrading when unprivileged) with 2-sample hysteresis (`80 °C` warn / `90 °C` critical) and persistent automatic 3D HUD Eco Mode engagement.
- **Out-of-Band Wallet Spend & Ransomware Canary Guard:** Reconciles Mainnet spendable balance drops against ML-PoolOps's known-spend ledger and locked-stake deltas (with confirmation-lag hysteresis) alongside an isolated `<userDataDir>/.ml-poolops-canary.json` integrity & ransomware-extension guard (alert-only by default; auto-lock strictly opt-in).
- **Out-of-Band Critical Alerting & 21-Event Companion SSE:** Opt-in Webhook, Telegram, and Discord alerting (DPAPI-sealed secret, HTTPS-only + SSRF protection, cooldowns, quiet hours with CRITICAL override, and PII/balance redaction) paired with 21 real-time Companion SSE operational & pool event types.

---

## Build, Verify & Package From Source (Developers & Auditors)

### Prerequisites
- **Windows 11 (x64)**
- **Node.js 22+** (`npm` included)

### Development, Verification & Release Commands
```powershell
# Install dependencies
npm install

# Type-check TypeScript (must pass with 0 errors)
npm run lint

# Run the full automated verification suite:
# tsc --noEmit + build:electron + all 9 verification scripts (including verify-pc-vpn-protection.ts)
npm test

# Run locally in browser development mode or Electron dev shell
npm run dev
npm run electron:dev

# Build all desktop bundles (icons, frontend Vite build, embedded server, Electron main/preload)
npm run build:desktop

# Build the Windows NSIS installer (applies @electron/fuses via afterPack; outputs to release\)
npm run dist:win

# Full release preparation pipeline:
# typecheck -> desktop bundles -> all 9 verification scripts -> NSIS installer -> release\SHA256SUMS.txt
npm run release:prep
```

Copy [.env.example](.env.example) to `.env` if you need to customize local loopback RPC ports (`127.0.0.1:3030` / `127.0.0.1:3034`).

---

## Companion Mobile App
Looking to monitor your pools or manage Mintlayer & Bitcoin on Android? Check out [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio).

## Security & License
- Security architecture, threat model, defense-in-depth controls, and vulnerability reporting: [SECURITY.md](SECURITY.md)
- Licensed under the [MIT License](LICENSE).
