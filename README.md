# ML-PoolOps

**An independent Windows 11 desktop orchestrator for managing Mintlayer (`ML`) Mainnet staking pools, delegators, live on-chain sync, and offline cold-decommission workflows.**

> **Disclaimer:** ML-PoolOps is an independent open-source community project. It is **not** affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l. Always verify download checksums and test carefully when managing Mainnet staking infrastructure.

---

## Download & Install (Windows 11)

Ready-to-run Windows installers are published on the [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases) page.

1. Open the latest release under [**Releases**](https://github.com/TheFlyingHotDog/ml-poolops/releases).
2. Download `ML-PoolOps-Setup-1.4.4-x64.exe` and `SHA256SUMS.txt`.
3. Verify the file checksum in PowerShell before running:
   ```powershell
   Get-FileHash .\ML-PoolOps-Setup-1.4.4-x64.exe -Algorithm SHA256
   ```
4. Run the installer. *(Note: Because this is a free, community open-source installer without a paid commercial code-signing certificate, Windows SmartScreen may show an "Unknown publisher" notice. Always verify the SHA-256 hash above—or build directly from this source code—before proceeding.)*

---

## Key Features

- **Official Local Daemon Integration:** Connects strictly over loopback (`127.0.0.1`) to your local official Mintlayer `node-daemon` and `wallet-rpc-daemon` using named JSON-RPC 2.0 payloads.
- **Live On-Chain Pool & Delegation Sync:** Reconciles active pools (`mpool1...`) and delegations (`mdelg1...`) directly from your local node and Mainnet indexer, with Mintlayer Core v1.5.0 safety & block 806500 readiness.
- **Hot / Main / Cold Key Separation:** Enforces strict separation between hot staking keys, public reward payout addresses (`mtc1...`), and offline cold decommission addresses — never asking for cold private keys or seed phrases.
- **Offline Cold Decommission Wizard:** Generates unsigned decommission transaction hex (`staking_decommission_pool_request`) for offline signing and broadcasts the signed transaction via `node_submit_transaction`.
- **Profit Optimizer & Saturation Guard:** Pulls live Mainnet staked supply and chain tip metrics to model APY, saturation, and pool margins.
- **Mobile Companion Pairing (`Mintlayer AIO`):** Pair securely over HTTPS (QR code or 6-digit pairing code) with the [**Mintlayer AIO**](https://github.com/TheFlyingHotDog/mintlayer-aio) Android app to monitor pool health and sign cold-decommission requests.
- **Built-In Privacy & Shareability Scanner:** Audits the workspace and installation directory to ensure zero personal `.mlvault` files, `.env` secrets, RPC cookies, or hardcoded `mtc1...` addresses exist.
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
