# Security Policy — ML-PoolOps

> **Independent Project Notice:** ML-PoolOps is an independent, community-built open-source Windows desktop application. It is not affiliated with, sponsored by, or officially endorsed by Mintlayer or RBB S.r.l.

## Security & Custody Architecture
- **Loopback-Only Binding (`127.0.0.1`):** All local Express API routes and Mintlayer daemon RPC traffic remain strictly bound to `127.0.0.1`.
- **Hardened Electron Runtime:** Runs with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`, and a strict Content Security Policy (CSP).
- **Strict Key Custody Separation:**
  - **Hot Staking Key:** Stays inside your local official Mintlayer `wallet-rpc-daemon`.
  - **Main Payout Address (`mtc1...`):** Public address only.
  - **Cold Decommission Address (`mtc1...`):** Public address only — ML-PoolOps **never** asks for or stores cold private keys or seed phrases.
  - **Encrypted Local Vault:** Uses Windows DPAPI + AES-256-GCM; `.mlvault` backups use `scrypt` key derivation.
- **Strict Mainnet Address Gating:** In Live Mainnet mode, only valid Bech32m `mtc1...` addresses are accepted (`tmt1...` testnet addresses are blocked).
- **Zero Personal Data in Releases:** User data, vaults, and RPC cookies stay isolated outside the installation directory (`%LOCALAPPDATA%\ML-PoolOps\user-data\`), enforced by the built-in Privacy & Shareability Scanner.

## Verifying Official Downloads
Always download Windows installers from the **Releases** section of this GitHub repository and verify the SHA-256 hash against the `SHA256SUMS.txt` attached to the release before running it:

```powershell
Get-FileHash .\ML-PoolOps-Setup-1.4.7-x64.exe -Algorithm SHA256
```

## Reporting a Vulnerability
If you find a security issue, **please do not open a public GitHub Issue**. Instead:
1. Open the repository's **Security** tab on GitHub and click **Report a vulnerability** (GitHub Private Vulnerability Reporting / Security Advisories).
2. Include clear reproduction steps, app version, and relevant sanitized logs.
3. Never include RPC cookies, `.mlvault` files, private keys, or seed phrases in any report.
