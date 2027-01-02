# ML-PoolOps

**A streamlined Windows 11 desktop orchestrator for running Mintlayer (`ML`) Mainnet staking pools — with 1-click Mintlayer Core installation, hands-off daemon lifecycle management, strict Hot/Main/Cold custody separation, and Mintlayer AIO mobile companion pairing.**

> **Disclaimer:** ML-PoolOps is an independent open-source community project. It is **not** affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l. Always verify download checksums and double-check addresses when managing Mainnet staking infrastructure.

---

## Download & Install (Windows 11)

Ready-to-run Windows installers are published on the [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) page.

1. Open the latest release under [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases).
2. Download `ML-PoolOps-Setup-<version>-x64.exe` (e.g., `ML-PoolOps-Setup-1.7.15-x64.exe`) and `SHA256SUMS.txt`.
3. Verify the installer checksum in PowerShell before running:
   ```powershell
   Get-FileHash .\ML-PoolOps-Setup-<version>-x64.exe -Algorithm SHA256
   ```
4. Run the installer and approve the Windows UAC prompt so the installer can register least-privilege `Private/Domain` Windows Firewall rules (`TCP 3031` for `%LOCALAPPDATA%\ML-PoolOps\bin\node-daemon.exe`, plus `remoteip`-scoped `TCP 3001-3029` HTTPS and `UDP 41235` LAN discovery for Mobile Companion; all rules and HKCU sign-in auto-start entries are removed cleanly on uninstall). The `ML-PoolOps.exe` app itself always runs unprivileged (`asInvoker`) and preserves `%LOCALAPPDATA%\ML-PoolOps\user-data\` across upgrades. *(Note: Because community open-source builds are not commercially Authenticode-signed, Windows SmartScreen may show an "Unknown publisher" notice. Always verify the SHA-256 hash above—or build directly from source—before proceeding.)*

---

## Quick Start (3 Steps)

1. **Install & Start Mintlayer Core (1-Click):** Open **Overview** or **System & Settings** and click **`Install & Start Mintlayer Core`**. ML-PoolOps downloads the latest audited official Mintlayer Core release (`<= v1.5.3`) from GitHub, verifies its SHA-256 checksum fail-closed, extracts `node-daemon.exe` and `wallet-rpc-daemon.exe` into `%LOCALAPPDATA%\ML-PoolOps\bin\`, syncs `node-daemon` first (IBD-safe), and then starts `wallet-rpc-daemon` over strict `127.0.0.1` loopback cookie authentication. *(Already running your own local Mintlayer daemons? ML-PoolOps automatically detects and connects to them without spawning duplicates.)*
2. **Configure Wallets & Custody:** Open **Wallets** to create or unlock your local PC Hot Wallet (`wallet-rpc-daemon`) and save your separate Mainnet (`mtc1…`) **Main Wallet** (reward payouts) and **Cold Decommission Vault** (offline pool exit) addresses.
3. **Optional — Pair Mintlayer AIO:** Open **Mobile Companion**, toggle Mobile Companion ON, and scan the QR code or enter the 6-digit pairing code in the [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio) Android app for real-time telemetry and offline Cold Decommission signing.

---

## Updates & Mintlayer Core Compatibility

- **Release Monitor & 1-Click Core Updater (`v1.5.0-v1.5.3`, `>=1.5.0 <=1.5.3`):**
  - ML-PoolOps is audited and validated for **Mintlayer Core `v1.5.0-v1.5.3` (`>=1.5.0 <=1.5.3`)** and pins the 1-click Core updater to `<= v1.5.3`. Any newer Core release (including `v1.5.4+`, `v1.6.0+`, `v2.0.0+`, or pre-releases) is blocked with an in-app compatibility notice until a new ML-PoolOps release audits and approves it.
  - Managed daemons run detached so **`Quit HUD (Keep Daemons Running)`** never interrupts Proof-of-Stake block signing, while **`Stop Node`** and **`Stop Staking & Daemons + Quit`** gracefully execute `staking_stop` -> `wallet_close` -> `shutdown` -> IBD-safe `node_shutdown` (waiting up to 180 seconds for LMDB flushing and refusing to force-kill during Initial Block Download).
  - If your PC reboots, ML-PoolOps automatically resumes your managed daemons (`node-daemon` -> `wallet-rpc-daemon`) and surfaces a banner reminding you to enter your hot wallet password so staking resumes without ever storing your password on disk.
  - **Before upgrading Mintlayer Core beyond the audited ceiling (`v1.5.4+` / `v1.6.0+` / `v2.0.0+`)**, check [**TheFlyingHotDog/ml-poolops Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) first for a compatible ML-PoolOps update.
- **ML-PoolOps Desktop App Updates:**
  - Release monitoring checks GitHub Releases every 6 hours and displays in-app status notices. Because community builds are unsigned, ML-PoolOps never silently downloads or replaces itself; download new installers directly from [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) and verify `SHA256SUMS.txt`.

---

## Key Features

### Streamlined 5-Tab Interface (`Simple | Advanced`)
- **Overview:** 1-click Mintlayer Core quick-start card, Reward Strategy toggle (`Sweep to Main Wallet` vs. `Compound & Auto-Grow`), active Mainnet staking pool cards, and plain-English activity feed. Switch to **Advanced** for the Yield & Fee Calculator, Oversaturation Rules, and RPC/Harvest Telemetry.
- **Wallets:** Local `127.0.0.1 wallet-rpc-daemon` Hot Wallet create/recover/unlock/lock controls, Main Wallet & Cold Decommission `mtc1…` custody separation, Mainnet Funding Readiness, Pool & Wallet Custody Registry, and the offline Cold Decommission WYSIWYS SCALE decoder & broadcaster.
- **Mobile Companion:** Dedicated tab for pairing [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio) over TLS 1.3 HTTPS with scoped bearer tokens, real-time SSE telemetry, optional CA-signed Custom HTTPS Tunnel / reverse proxy support (Cloudflare Tunnel, Caddy, Nginx, Tailscale Serve — compatible with any commercial phone VPN), and remote Cold Decommission signing — while desktop controls and hot keys remain strictly locked to `127.0.0.1`.
- **Activity:** Formula-safe RFC-4180 Tax & Reward CSV/JSON export, 7,200-block (~10-day) unbonding maturity queue, and filterable RPC/security audit log.
- **System:** 1-click Mintlayer Core Install/Start/Stop/Update bar, Windows 11 Uptime & Desktop Controls (Auto-Start at Sign-In, Keep PC Awake While Staking, Minimize to System Tray, Quit HUD vs. Stop Daemons & Quit), Silent PoS Health Checks, and Advanced tools (127.0.0.1 RPC configuration & optional `ml-poolops-watchdog.ps1` export).

### Security & Host Reliability
- **VPN-Agnostic Operation:** Works seamlessly with any VPN or direct internet connection without invasive VPN adapter sniffing or firewall overrides.
- **Electron Security Hardening:** Packaged builds flip all 6 `@electron/fuses` (`RunAsNode: false`, `EnableNodeOptionsEnvironmentVariable: false`, `EnableNodeCliInspectArguments: false`, `OnlyLoadAppFromAsar: true`, `EnableEmbeddedAsarIntegrityValidation: true`, `EnableCookieEncryption: true`), run the embedded backend via Electron `utilityProcess.fork()`, lock CSP dynamically to the bound loopback origin, and use hardened clipboard writes with SHA-256 anti-clipper read-back and auto-wipe TTLs.
- **Silent Background PoS Guards:** Continuous SNTP clock-drift checks (`<1.5s` PoS slot threshold), P2P peer count monitoring (`>=4` peers), Windows Firewall & non-loopback RPC exposure audit (`127.0.0.1`-only verification), low-disk emergency brake (`<5 GB`), and Electron `powerMonitor` battery/UPS quiesce handling.
- **Isolated User Storage:** All hot wallet files, saved `mtc1…` addresses, `mainnet-pools.json`, `managed-daemons.json`, rewards ledger, and logs stay strictly inside `%LOCALAPPDATA%\ML-PoolOps\user-data\` outside the application folder.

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
# tsc --noEmit + build:electron + all 23 verification scripts (including verify-app-update-notice.ts, verify-clock-drift-guard.ts, verify-passphrase-security.ts, verify-unbonding-countdown.ts, verify-daemon-isolation-and-indexer.ts & verify-auto-trim-excess.ts)
npm test

# Run locally in browser development mode or Electron dev shell
npm run dev
npm run electron:dev

# Build all desktop bundles (icons, frontend Vite build, embedded server, Electron main/preload)
npm run build:desktop

# Build the Windows NSIS installer (applies @electron/fuses via afterPack; outputs to release\)
npm run dist:win

# Full release preparation pipeline:
# typecheck -> desktop bundles -> all 23 verification scripts -> NSIS installer -> release\SHA256SUMS.txt
npm run release:prep
```

Copy [.env.example](.env.example) to `.env` if you need to customize local loopback RPC ports (`127.0.0.1:3030` / `127.0.0.1:3034`).

---

## Companion Mobile App
Looking to monitor your pools or manage Mintlayer & Bitcoin on Android? Check out [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio).

## Security & License
- Security architecture, threat model, defense-in-depth controls, and vulnerability reporting: [SECURITY.md](SECURITY.md)
- Licensed under the [MIT License](LICENSE).
