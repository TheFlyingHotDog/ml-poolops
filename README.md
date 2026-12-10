# ML-PoolOps

**An independent Windows 11 desktop orchestrator for managing Mintlayer (`ML`) Mainnet staking pools, delegators, live on-chain sync, and offline cold-decommission workflows.**

> **Disclaimer:** ML-PoolOps is an independent open-source community project. It is **not** affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l. Always verify download checksums and test carefully when managing Mainnet staking infrastructure.

---

## Download & Install (Windows 11)

Ready-to-run Windows installers are published on the [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) page.

1. Open the latest release under [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases).
2. Download `ML-PoolOps-Setup-1.4.7-x64.exe` and `SHA256SUMS.txt`.
3. Verify the file checksum in PowerShell before running:
   ```powershell
   Get-FileHash .\ML-PoolOps-Setup-1.4.7-x64.exe -Algorithm SHA256
   ```
4. Run the installer and approve the Windows UAC prompt so the installer can register scoped `Private/Domain` Windows Firewall rules (`TCP 3031` for `node-daemon.exe`, plus `TCP 3001` HTTPS and `UDP 41235` LAN discovery for Mobile Companion). The `ML-PoolOps.exe` app itself always runs unprivileged as your normal Windows user, and automatically upgrades any earlier per-user installation while preserving `%LOCALAPPDATA%\ML-PoolOps\user-data\`. *(Note: Because this is a free, community open-source installer without a paid commercial code-signing certificate, Windows SmartScreen may show an "Unknown publisher" notice. Always verify the SHA-256 hash above—or build directly from this source code—before proceeding.)*

---

## Updates & Mintlayer Core Compatibility

ML-PoolOps separates **automatic local monitoring** from **software upgrades that require your approval**:

- **What runs automatically in-app:**
  - Local `127.0.0.1` RPC port and cookie discovery (`node-rpc-cookie` / `wallet-rpc-cookie`) and automatic public indexer failover (`api-server.mintlayer.org` -> local `node-daemon` RPC).
  - Release monitoring every 6 hours against official [**Mintlayer Core Releases**](https://github.com/mintlayer/mintlayer-core/releases) and [**ML-PoolOps Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) to show in-app status notices.
- **ML-PoolOps desktop app updates (manual via GitHub Releases):**
  - Because community open-source builds are **not** commercially Authenticode-signed, the embedded Electron auto-updater intentionally **fails closed** and never silently downloads or installs unsigned binaries.
  - When ML-PoolOps notifies you of a new version, download the new `ML-PoolOps-Setup-<version>-x64.exe` and `SHA256SUMS.txt` from [**TheFlyingHotDog/ml-poolops Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases), verify the checksum with `Get-FileHash -Algorithm SHA256`, and run the installer.
  - Your private data in `%LOCALAPPDATA%\ML-PoolOps\user-data\` (hot wallet DB, saved `mtc1...` addresses, `mainnet-pools.json`, logs, and settings) is always preserved across installer upgrades.
- **Mintlayer Core compatibility (`v1.5.x`, `>=1.5.0 <1.6.0`):**
  - ML-PoolOps v1.4.7 is tested and validated for **Mintlayer Core `v1.5.x` (`>=1.5.0 <1.6.0`)**.
  - **ML-PoolOps cannot automatically adapt to breaking Mintlayer Core updates** — including new minor/major series (such as `v1.6.0+` or `v2.0.0+`), consensus hard forks, CLI flag renames, JSON-RPC schema changes, or Indexer API changes.
  - The in-app UI never swaps live Mainnet `node-daemon.exe` or `wallet-rpc-daemon.exe` binaries directly. The optional exported Windows PowerShell script (`ml-poolops-autoupdater.ps1`) only auto-swaps SHA-256-verified **patch releases within the tested `v1.5.x` range** and blocks minor/major/hard-fork releases.
  - **Before upgrading Mintlayer Core across any new minor, major, or consensus hard-fork release**, always check [**TheFlyingHotDog/ml-poolops Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) first for a compatible ML-PoolOps update, then upgrade `node-daemon.exe` and `wallet-rpc-daemon.exe` together.

---

## Key Features

- **Official Local Daemon Integration:** Connects strictly over loopback (`127.0.0.1`) to your local official Mintlayer `node-daemon` and `wallet-rpc-daemon` using named JSON-RPC 2.0 payloads.
- **Live On-Chain Pool & Delegation Sync:** Reconciles active pools (`mpool1...`) and delegations (`mdelg1...`) directly from your local node and Mainnet indexer, with Mintlayer Core `v1.5.x` (`>=1.5.0 <1.6.0`) compatibility gating, Block #806,500 readiness, and live GitHub release monitoring.
- **Hot / Main / Cold Key Separation:** Enforces strict separation between hot staking keys, public reward payout addresses (`mtc1...`), and offline cold decommission addresses — never asking for cold private keys or seed phrases.
- **Offline Cold Decommission Wizard:** Generates unsigned decommission transaction hex (`staking_decommission_pool_request`) for offline signing and broadcasts the signed transaction via `node_submit_transaction`.
- **Profit Optimizer & Saturation Guard:** Pulls live Mainnet staked supply and chain tip metrics to model APY, saturation, and pool margins.
- **Mobile Companion Pairing (`Mintlayer AIO`):** Pair securely over HTTPS (QR code or 6-digit pairing code) with the [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio) Android app to monitor pool health and sign cold-decommission requests.
- **Isolated Local Profile Storage:** Keeps all encrypted `.mlvault` files, pool registries, saved addresses, and local RPC cookies strictly inside `%LOCALAPPDATA%\ML-PoolOps\user-data\` outside the application folder, preserving your setup across upgrades.
- **Isolated Simulation Mode:** Test pool strategies and UI workflows safely with zero live Mainnet RPC calls.

---

## Build From Source (Developers & Auditors)

### Prerequisites
- **Windows 11 (x64)**
- **Node.js 22+** (`npm` included)

### Run & Package Locally
```powershell
# Install dependencies
npm install

# Type-check TypeScript (must pass with 0 errors)
npm run lint

# Run locally in development mode
npm run dev

# Build the Windows NSIS installer (outputs to release\)
npm run dist:win
```

Copy [.env.example](.env.example) to `.env` if you need to customize local loopback RPC ports (`127.0.0.1:3030` / `127.0.0.1:3034`).

---

## Companion Mobile App
Looking to monitor your pools or manage Mintlayer & Bitcoin on Android? Check out [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio).

## Security & License
- Security architecture and vulnerability reporting: [SECURITY.md](SECURITY.md)
- Licensed under the [MIT License](LICENSE).
