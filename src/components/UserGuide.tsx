import {
  Activity,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Compass,
  Cpu,
  FileText,
  KeyRound,
  Lock,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Wallet,
  Wrench,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { OrchestratorState } from '../shared/types';
import type { HudTabId } from './OnboardingModal';

interface UserGuideProps {
  state: OrchestratorState;
  noviceMode: boolean;
  onNavigateTab: (tab: HudTabId) => void;
  onOpenWizard: () => void;
}

type GuideCategoryId =
  | 'all'
  | 'getting_started'
  | 'wallets_keys'
  | 'autonomous_staking'
  | 'cold_decommission'
  | 'mobile_watchdog'
  | 'tax_troubleshooting';

interface GuideSection {
  id: string;
  stepNumber: number;
  category: Exclude<GuideCategoryId, 'all'>;
  categoryLabel: string;
  title: string;
  subtitle: string;
  overview: string;
  stepsTitle: string;
  steps: string[];
  advancedSubsection?: {
    title: string;
    subtitle: string;
    items: Array<{
      badge: string;
      heading: string;
      detail: string;
    }>;
  };
  keyNote: string;
  targetTab: HudTabId;
  actionLabel: string;
}

const CATEGORIES: Array<{ id: GuideCategoryId; label: string }> = [
  { id: 'all', label: 'All Steps (12)' },
  { id: 'getting_started', label: 'Getting Started' },
  { id: 'wallets_keys', label: 'Wallets & Keys' },
  { id: 'autonomous_staking', label: 'Autonomous Staking' },
  { id: 'cold_decommission', label: 'Cold Decommission' },
  { id: 'mobile_watchdog', label: 'Mobile & Watchdog' },
  { id: 'tax_troubleshooting', label: 'Tax & Troubleshooting' },
];

const GUIDE_SECTIONS: GuideSection[] = [
  {
    id: 'step-1-simulation',
    stepNumber: 1,
    category: 'getting_started',
    categoryLabel: 'Getting Started',
    title: 'Step 1 — Practice Safely in Simulation Mode (simML Sandbox)',
    subtitle: 'Learn every control with virtual simML before touching real Mainnet coins',
    overview:
      'ML-PoolOps launches in Simulation Mode by default using synthetic simML balances and clearly labeled demo addresses. Your Simulation pool list is completely isolated from Live Mainnet — switching modes swaps cleanly between sandbox pools and real Mainnet pools so nothing is ever mixed.',
    stepsTitle: 'HOW TO TEST IN SIMULATION',
    steps: [
      'Confirm the top bar switch is set to Simulation (simML) and explore the Command Center and 3D Fleet Topology.',
      'Use the speed controls (1x, 100x, 1,000x) to watch simulated pools produce blocks, accumulate rewards, trigger harvest/sweep thresholds, and hit oversaturation hold timers in minutes.',
      'Practice adjusting Cost per Block, Margin Ratio %, Hold Duration, and Strategy Modes (Sweep to Main Wallet vs Hold & Accumulate) until you are comfortable with how Autopilot responds.',
      'All personal data lives privately under %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ — never inside the application install folder.',
    ],
    keyNote:
      'Simulation Mode never sends live JSON-RPC transactions to wallet-rpc-daemon and never touches real Mainnet ML.',
    targetTab: 'topology',
    actionLabel: 'Open 3D Fleet Topology',
  },
  {
    id: 'step-2-core-sync',
    stepNumber: 2,
    category: 'getting_started',
    categoryLabel: 'Getting Started',
    title: 'Step 2 — Verify & Sync Local Mintlayer Core (node-daemon & wallet-rpc-daemon)',
    subtitle: 'Strictly 127.0.0.1 loopback RPC with SHA-256 verified official binaries',
    overview:
      'Real Mainnet staking runs through one shared local Mintlayer node-daemon (127.0.0.1:3030) and wallet-rpc-daemon (127.0.0.1:3034) on your Windows 11 PC. All of your staking pools share this single node so you only store one copy of the blockchain.',
    stepsTitle: 'GETTING YOUR LOCAL DAEMONS READY',
    steps: [
      'Open PC & VPN Protection and inspect the Mintlayer Core & ML-PoolOps Update Monitor and Sync-Order Startup Monitor cards to confirm your local node-daemon and wallet-rpc-daemon versions fall within the tested v1.5.x (>=1.5.0 <1.6.0) range. Verify any downloaded Mintlayer Core ZIP checksum via ml-poolops-autoupdater.ps1 or PowerShell Get-FileHash before running live daemons.',
      'Verify your local RPC endpoints resolve strictly on 127.0.0.1:3030 (node-daemon) and 127.0.0.1:3034 (wallet-rpc-daemon) using automatic cookie file authentication (.cookie).',
      'Wait for node-daemon sync progress to reach 100% and match the live Mintlayer Mainnet block height reported by api-server.mintlayer.org. Never force-kill node-daemon during Initial Block Download (IBD) — Core v1.5.0+ launches with --enable-db-reckless-mode-in-ibd false for LMDB crash safety.',
      'If a port conflict or stale cookie occurs, click Re-Detect & Sync Settings in PC & VPN Protection. To restart live Mainnet daemons cleanly, use ml-poolops-watchdog.ps1 or stop wallet-rpc-daemon first and node-daemon second manually (in-app Graceful Restart is restricted to Simulation Mode).',
    ],
    keyNote:
      'Because both daemons bind strictly to 127.0.0.1 loopback, ML-PoolOps stays connected even if your VPN kill-switch triggers.',
    targetTab: 'protection',
    actionLabel: 'Open PC & VPN Protection',
  },
  {
    id: 'step-3-hot-wallet',
    stepNumber: 3,
    category: 'wallets_keys',
    categoryLabel: 'Wallets & Keys',
    title: 'Step 3 — Create, Back Up & Unlock Your PC Hot Staking Wallet',
    subtitle: 'Managed directly inside local wallet-rpc-daemon with on-demand seed recovery',
    overview:
      'Your PC Hot Staking & Harvester Wallet is stored in %LOCALAPPDATA%\\ML-PoolOps\\user-data\\mainnet-hot-wallet.sqlite and managed natively by wallet-rpc-daemon. It holds your pool funding reserve, signs PoS blocks 24/7, owns your pools\' self-delegations, and sweeps unlocked rewards automatically.',
    stepsTitle: 'CREATING, BACKING UP & UNLOCKING YOUR HOT WALLET',
    steps: [
      'Open Wallets & Keys Vault and scroll to Live PC Hot Staking & Harvester Wallet (127.0.0.1 wallet-rpc-daemon). Click Probe Daemon Wallet to confirm the daemon is online.',
      'Enter a strong wallet encryption password (minimum 8 characters) in the password box, then click Create Hot Wallet (or click Recover Seed to restore an existing 12- or 24-word hot staking seed).',
      'Back Up Your 24-Word Recovery Seed & Watch Backup Hygiene: Use Copy Seed (SHA-256 Verified · 30s Auto-Clear) to paste into a password manager, or click Download Recovery .txt (Offline / USB) and move that file to offline/USB storage. You can view it again anytime via Reveal Recovery Seed after entering your wallet password. Also review the Backup Hygiene, Drift & Cloud-Sync Guard panel in Wallets & Keys Vault — it alerts you if pool or Cold Decommission changes cause Backup Drift, runs scheduled weekly local vault integrity checks, saves rotated DPAPI-sealed config snapshots inside isolated user-data, and warns immediately if any .mlvault or recovery text file is left in OneDrive/Documents, Desktop, or Downloads.',
      'Optional Hardening: Once your recovery phrase is safely backed up offline, you may click Purge Seed from PC DB (wallet_purge_seed_phrase) to erase the mnemonic copy from SQLite while staking continues uninterrupted.',
      'Before going live (and after any PC reboot), enter your wallet password and click Unlock for Staking so wallet-rpc-daemon can sign blocks and harvest rewards.',
    ],
    keyNote:
      'Mintlayer Core generates a 24-word BIP-39 phrase natively. Both Mintlayer AIO (Android) and Mintlayer Core restore 12-word and 24-word seeds cleanly. Never paste your Cold Decommission Vault seed into the PC hot wallet.',
    targetTab: 'vault',
    actionLabel: 'Open Wallets & Keys Vault',
  },
  {
    id: 'step-4-mobile-addresses',
    stepNumber: 4,
    category: 'wallets_keys',
    categoryLabel: 'Wallets & Keys',
    title: 'Step 4 — Bind Your Mintlayer AIO Main Wallet & Cold Decommission Vault',
    subtitle: 'Public mtc1… addresses only — zero mobile private keys ever touch your PC',
    overview:
      'ML-PoolOps uses a streamlined 2-address external custody layout paired with Mintlayer AIO on your phone: harvested staking rewards sweep directly to your Main Wallet (saving an extra transaction fee), while every 40,000+ ML pool pledge is locked to your isolated Cold Decommission Vault.',
    stepsTitle: 'CONNECTING YOUR TWO EXTERNAL ADDRESSES',
    steps: [
      'On your phone, open Mintlayer AIO -> Stake -> Pool Operator Vaults.',
      'Copy your Main Wallet mtc1… payout address from the Streamlined Pool Payouts card and paste it into ML-PoolOps -> External Destination Addresses -> Main Wallet Deposit Address.',
      'In Mintlayer AIO, create (or select) your dedicated isolated Cold Decommission Vault, back up its recovery phrase offline, copy its mtc1… address, and paste it into ML-PoolOps -> Cold Decommission Address.',
      'Verify the green Valid Mainnet (mtc1) Bech32m checksum badges and prefix/suffix previews on both fields, then click Validate & Save Destination Addresses.',
    ],
    keyNote:
      'Mainnet mode strictly rejects tmt1… testnet addresses and blocks accidentally pasting a recovery phrase or private key into any address box.',
    targetTab: 'vault',
    actionLabel: 'Configure External Addresses',
  },
  {
    id: 'step-5-fund-and-strategy',
    stepNumber: 5,
    category: 'autonomous_staking',
    categoryLabel: 'Autonomous Staking',
    title: 'Step 5 — Fund Account 0 & Configure Your Autonomous Profit Strategy',
    subtitle: 'Send ML to your PC Hot Wallet and set how Autopilot manages pledges and rewards',
    overview:
      'Once your PC Hot Wallet is created and your external addresses are saved, fund Account 0 with enough ML for your pool pledge plus self-delegation and fees, then tune your strategy settings so ML-PoolOps runs your pools exactly to your rules.',
    stepsTitle: 'FUNDING & STRATEGY CONFIGURATION',
    steps: [
      'In Wallets & Keys Vault, copy your Real Mainnet PC Funding Address (Account 0) — you can also click + New Addr or expand Show All Account 0 Addresses anytime.',
      'From Mintlayer AIO, send your pool capital to that Account 0 mtc1… address: at least 40,000 ML protocol minimum pledge + your chosen self-delegation + 25 ML fee buffer (e.g., 40,125 ML or 51,790 ML). Wait for on-chain confirmation.',
      'Open Profit & Fee Optimizer to inspect live staked supply, estimated APY, and pool saturation, and set your default Pledge, Self-Delegation, Cost per Block, and Margin Ratio %.',
      'Open Command Center -> Reward Strategy and choose your mode: Sweep to Main Wallet (payouts go straight to Mintlayer AIO) or Hold & Accumulate to Launch Next Pool (auto-spawns Pool #2, #3… up to Max Pool Cap).',
      'Set your Harvest Threshold, Sweep Threshold, Launch Threshold, and choose Auto-Launch vs Notify & Hold.',
    ],
    keyNote:
      'Only send real Mainnet ML to the real wallet-rpc-daemon Account 0 address shown in the green Live PC Hot Staking card — never send real ML to simulated sandbox addresses.',
    targetTab: 'optimizer',
    actionLabel: 'Open Profit & Fee Optimizer',
  },
  {
    id: 'step-6-go-live-autopilot',
    stepNumber: 6,
    category: 'autonomous_staking',
    categoryLabel: 'Autonomous Staking',
    title: 'Step 6 — Switch to Live Mainnet & Enable Autopilot (Full Pool Lifecycle)',
    subtitle: 'Autonomous pool creation, block signing, self-delegation top-ups, harvesting & sweeping',
    overview:
      'When your Pre-Flight Checks are green, switch the top toggle to Live Mainnet and turn Autopilot: ON. Every 30 seconds, ML-PoolOps runs a deterministic Mainnet orchestration pass against your local wallet-rpc-daemon and the Mintlayer indexer.',
    stepsTitle: 'WHAT AUTOPILOT MANAGES AUTOMATICALLY ON MAINNET',
    steps: [
      'Pre-Flight Gate: Verify node-daemon sync is 100%, your hot wallet is Open & Unlocked, and both Main Wallet and Cold Decommission mtc1… addresses are saved.',
      'Switch to Live Mainnet in the top header bar and click Enable Autopilot (turns green: Autopilot: ON).',
      'Pool Creation & Staking Start: When your confirmed Account 0 spendable balance reaches your launch threshold (and pool count is below Max Pool Cap), Autopilot executes staking_create_pool (binding your Cold Decommission Vault), immediately calls staking_start on Account 0, creates a self-delegation (delegation_create owned by Account 0), and stakes it (delegation_stake).',
      'Live Top-Ups & Reward Harvesting: Raising a pool\'s self-delegation policy automatically stakes the delta. When accrued self-delegation rewards pass your Harvest Threshold, Autopilot calls delegation_withdraw (initiating the 7,200-block maturity window).',
      'Reward Sweeping vs Auto-Spawning: Once harvested rewards unlock into confirmed Account 0 spendable ML, Sweep to Main Wallet sends them straight to your Mintlayer AIO Main Wallet via address_send / address_sweep_spendable (always keeping a fee reserve), while Hold & Accumulate retains them in your staging reserve to launch your next pool automatically.',
    ],
    keyNote:
      'Live Mainnet pool metadata is persisted separately in mainnet-pools.json under %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ so restarts resume cleanly without losing hold timers or pool IDs.',
    targetTab: 'command',
    actionLabel: 'Open Command Center',
  },
  {
    id: 'step-7-oversaturation-decomm',
    stepNumber: 7,
    category: 'cold_decommission',
    categoryLabel: 'Cold Decommission',
    title: 'Step 7 — Oversaturation Hold Rules & Cold Decommission Signing (PC <-> Phone)',
    subtitle: 'Protect yield during stake surges and decommission safely with phone biometric approval',
    overview:
      'If delegators push a pool above your oversaturation threshold, yield per ML drops. ML-PoolOps tracks a real wall-clock hold grace timer so brief spikes do not trigger hasty exits — and because your Cold Decommission key lives only on your phone, no PC malware can ever decommission or steal your 40,000+ ML pledge.',
    stepsTitle: 'HOW OVERSATURATION & COLD DECOMMISSION WORK',
    steps: [
      'Open Oversaturation & Hold to set your Saturation Threshold (e.g., 105%) and Hold Grace Policy (3, 7, or 14 days, or Indefinite) globally or per pool.',
      'If a pool stays oversaturated past its hold timer (or you manually trigger Decommission), ML-PoolOps automatically prepares an unsigned PartiallySignedTransaction via staking_decommission_pool_request and displays a QR code and hex payload in Wallets & Keys Vault.',
      'Open Mintlayer AIO on your phone -> Stake -> Pool Operator Vaults -> Sign Decommission Request (HEX / QR) and scan the QR code (or paste the unsigned hex).',
      'Mintlayer AIO decodes the transaction natively so you can verify the exact mpool1… pool ID and your destination mtc1… address before approving with your fingerprint/PIN.',
      'Tap Sign & Broadcast directly from Mintlayer AIO (or return the signed hex to ML-PoolOps for node_submit_transaction). ML-PoolOps detects the broadcast on-chain and tracks the 7,200-block (~10-day) unbonding lock automatically until funds unlock.',
    ],
    keyNote:
      'Decommissioning a pool is permanent on Mintlayer. Your 40,000+ ML pledge returns strictly to the Cold Decommission destination after the 7,200-block consensus maturity window.',
    targetTab: 'oversaturation',
    actionLabel: 'Open Oversaturation & Hold',
  },
  {
    id: 'step-8-mobile-companion',
    stepNumber: 8,
    category: 'mobile_watchdog',
    categoryLabel: 'Mobile & Watchdog',
    title: 'Step 8 — Pair Mintlayer AIO Mobile Companion (Wi-Fi QR, 6-Digit Code & Tailscale)',
    subtitle: 'Check node sync, active pools, and real-time alerts from your phone with zero port-forwarding',
    overview:
      'You can link Mintlayer AIO on Android to your desktop ML-PoolOps instance in 10 seconds as a scoped, read-only mobile monitor. Your desktop HUD and wallet vault remain locked to 127.0.0.1.',
    stepsTitle: 'PAIRING YOUR PHONE TO YOUR PC',
    steps: [
      'Open Wallets & Keys Vault -> Mintlayer AIO Mobile Companion and click Enable Mobile Companion (starts instantly with zero app restart).',
      'Option A — QR Code (Fastest): In Mintlayer AIO -> Stake -> Pair PoolOps Node -> Scan QR Code and point your camera at the QR displayed on your PC.',
      'Option B — Home Wi-Fi 6-Digit Code: In Mintlayer AIO, tap the Wi-Fi Code tab to auto-discover your PC on local Wi-Fi and enter the single-use 6-digit code shown on ML-PoolOps.',
      'Away-From-Home Monitoring (Tailscale): If Tailscale is installed on both your PC and phone, select your 100.x.y.z Tailscale address chip in ML-PoolOps before scanning the QR so live alerts work over cellular without opening any router ports.',
    ],
    keyNote:
      'The companion Bearer token is read-only, stored in Android Keystore, and never exposes your hot wallet seed or private keys. You can revoke or rotate it in 1 click anytime.',
    targetTab: 'vault',
    actionLabel: 'Open Mobile Companion Pairing',
  },
  {
    id: 'step-9-pc-vpn-protection',
    stepNumber: 9,
    category: 'mobile_watchdog',
    categoryLabel: 'Mobile & Watchdog',
    title: 'Step 9 — Windows 11 Watchdog, Real VPN Guard, Power/Update Guards & HUD Lock',
    subtitle: 'Prevent missed PoS blocks and IP/screen leaks with honest OS enforcement and elevated helper scripts',
    overview:
      'Proof-of-Stake validators lose block rewards if the PC sleeps, loses VPN/peers, drifts past PoS clock limits, reboots overnight for Windows Updates, or runs out of SSD space. PC & VPN Protection combines live read-only Windows diagnostics, desktop Electron guards, and optional elevated PowerShell scripts — clearly distinguishing what is enforced in-app from what requires Administrator scripts.',
    stepsTitle: 'ESSENTIAL UPTIME & SECURITY SAFEGUARDS TO CONFIGURE',
    steps: [
      'Desktop Uptime Controls: Configure Auto-Resume (HKCU Run login item for interactive Windows 11 sign-in + optional ml-poolops-task.xml logon trigger for daemons), Keep PC Awake While Staking (Electron prevent-app-suspension tied to active staking; SetThreadExecutionState lives inside ml-poolops-watchdog.ps1), and the dedicated Close-to-Tray toggle in HUD Security.',
      'Real VPN Tunnel, Split-Tunnel & Leak Guard: Click Probe VPN Now and Run Leak Check to verify live Windows VPN adapters, default route, node-daemon.exe socket coherence, and IPv6/DNS/WebRTC posture. Opt into Require VPN for Staking + Auto-Pause on Drop if IP privacy is mandatory, and download the elevated ml-poolops-vpn-killswitch.ps1 script for OS-level firewall blocking (with 1-click rollback).',
      'Clock Drift, Firewall & Host Exposure Audit: Monitor the SNTP millisecond Clock Drift Guard (amber >500 ms, critical >1,500 ms, fails closed to Unmeasured / Offline when unreachable), run Refresh Peer & Firewall Check, and click Run Exposure Audit to verify zero non-loopback RPC sockets, check Public vs Private network profiles, and inspect honest Windows Defender exclusion status.',
      'PC Resources, SSD SMART / Growth Forecast, Windows Update & UPS Power Guards: Choose your PC Safety Scaling Tier, keep the <5 GB Low-Disk Brake ON plus opt-in <2 GB Critical Disk Auto-Quiesce, and expand SSD / NVMe SMART Health & Chain-Data Growth Forecast (#11) to track drive wear %, uncorrected errors, daily mainnet-ssd growth rate, days until 15 GB warning / 5 GB brake, and bloated *.log files. Also check Windows Update pending reboots (with optional elevated ml-poolops-active-hours-sync.ps1) and configure UPS/Battery critical-power quiesce.',
      'Runtime Binary Integrity Verification & Pre-Op Gate (#12): In PC & VPN Protection, click Baseline Current Binaries after verifying official Mintlayer Core SHA256SUMS to seal a DPAPI SHA-256 manifest for node-daemon.exe, wallet-rpc-daemon.exe, and ml-poolops-watchdog.ps1. Continuous verification checks on-disk hashes and running executable paths, and keeping the Fail-Closed Pre-Op Gate ON automatically blocks hot-wallet unlock, pool creation, and signed tx broadcast if any binary mismatch occurs.',
      'HUD Security, Out-of-Band Alerts, Backup Drift / Cloud-Sync Guard (#13) & Honest Quit Modes: Enable Anti-Screen-Capture (setContentProtection), HUD Idle Lock / Lock on Windows Lock Screen, and optional DPAPI-sealed Webhook/Telegram/Discord alerts (including SSD SMART warnings, binary integrity alerts, and OneDrive/Desktop/Downloads backup exposure warnings from Wallets & Keys Vault). Use Quit HUD (Daemons Keep Staking) to close only the UI, or Stop Staking & Daemons + Quit when shutting down staking explicitly.',
    ],
    advancedSubsection: {
      title: 'TIER 3 ADVANCED / OPTIONAL PROTECTIONS (COLLAPSIBLE DRAWERS)',
      subtitle:
        'Opt-in safeguards designed for compact mini-PCs, strict Tor/VPN privacy, and dedicated unattended staking hosts:',
      items: [
        {
          badge: 'Thermal #14',
          heading: 'Thermal & CPU Throttling Guard (Mini-PC / Laptop)',
          detail:
            'Opt-in (disabled by default) inside PC Resource Guard. Reads Windows ACPI/WMI CPU and NVMe temperatures against Warn °C (50–105) and Critical °C (60–115) thresholds and can automatically engage 3D HUD Eco Mode on thermal warnings to cut heat without pausing staking. Windows caveat: MSAcpi_ThermalZoneTemperature requires Administrator elevation on some hosts — when unreadable, ML-PoolOps reports Requires Elevation / Unverified or No Readable Sensors honestly instead of showing false green.',
        },
        {
          badge: 'Network #15',
          heading: 'Tor / SOCKS5h Outbound Indexer Proxy & Native WireGuard / Tailscale Telemetry',
          detail:
            'Opt-in (direct HTTPS by default). Enable inside Advanced / Optional Protections (Tier 3) when running a local Tor daemon (127.0.0.1:9050) or Tor Browser (127.0.0.1:9150) — loopback hosts 127.0.0.1 / ::1 only, with remote DNS (SOCKS5h) and Fail Closed ON by default so mpool1… pool IDs never leak over clearnet if Tor stops (never touches local 127.0.0.1 node/wallet RPCs). The VPN card also adds read-only WireGuard handshake freshness (>180s stale warning; wg.exe show requires Windows Admin and reports Requires Elevation honestly) and Tailscale exit-node health telemetry.',
        },
        {
          badge: 'Security #16',
          heading: 'Out-of-Band Unauthorized Wallet Spend & Ransomware Canary Guard',
          detail:
            'Both monitors run alert-only by default (so operators never experience surprise Mainnet staking halts). Spend Guard compares Live Mainnet Account 0 spendable ML against ML-PoolOps’s authorized transactions with configurable drop and confirmation-lag poll thresholds. Ransomware Canary verifies a SHA-256 sentinel file (.ml-poolops-canary.json) and scans %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ for ransomware extensions. On dedicated unattended staking boxes, you may opt in to automatic wallet_lock_private_keys + staking_stop containment on trip.',
        },
      ],
    },
    keyNote:
      'Check the Enforcement Boundary Matrix below to see exactly which protections ML-PoolOps enforces directly unprivileged versus which OS-level rules or telemetry probes require Administrator elevation, an exported PowerShell script, or the Windows installer.',
    targetTab: 'protection',
    actionLabel: 'Open PC & VPN Protection',
  },
  {
    id: 'step-10-audit-tax',
    stepNumber: 10,
    category: 'tax_troubleshooting',
    categoryLabel: 'Tax & Troubleshooting',
    title: 'Step 10 — Audit Logs, 7,200-Block Unbonding Tracker & Tax CSV/JSON Exports',
    subtitle: 'Full visibility into every RPC call, security action, unbonding lock, and historical USD valuation',
    overview:
      'Every pool launch, self-delegation top-up, reward harvest, Main Wallet sweep, cold decommission request, and security event is recorded locally so you have an exact operational and accounting trail.',
    stepsTitle: 'USING AUDIT LOGS & TAX EXPORTS',
    steps: [
      'Open Audit & Unbonding Logs to watch live block countdowns on any pool or delegation currently inside the 7,200-block (~10-day) Mintlayer maturity lock.',
      'Filter the operational log by RPC, Security, Watchdog, or Lifecycle events to verify every automated action taken by Autopilot.',
      'Use the Tax & Accounting Event Ledger panel to review pool creations, reward harvests, and Main Wallet sweeps stamped with ML amount, fee, tx hash, block height, and historical USD value at event time.',
      'Click Export Tax & Reward CSV or Export Tax JSON anytime for tax reporting (plus Audit CSV / Audit JSON for full operational logs).',
    ],
    keyNote:
      'Security audit logs record only masked SHA-256 fingerprints — seed phrases and wallet passwords are never written to any log file.',
    targetTab: 'audit',
    actionLabel: 'Open Audit & Unbonding Logs',
  },
  {
    id: 'step-11-updates',
    stepNumber: 11,
    category: 'tax_troubleshooting',
    categoryLabel: 'Tax & Troubleshooting',
    title: 'Step 11 — Mintlayer Core Compatibility & ML-PoolOps Updates',
    subtitle: 'What monitors automatically vs. what requires operator approval or a new GitHub release',
    overview:
      'ML-PoolOps checks official GitHub Releases every 6 hours for both Mintlayer Core (mintlayer/mintlayer-core) and ML-PoolOps (TheFlyingHotDog/ml-poolops). In-app checks notify you only: community desktop builds do not silently self-update, live Mainnet Core binaries are never swapped from the UI, and ML-PoolOps cannot automatically adapt to breaking Core minor, major, hard-fork, CLI, RPC, or Indexer API changes.',
    stepsTitle: 'SAFE UPDATE WORKFLOW FOR CORE & ML-POOLOPS',
    steps: [
      'Check the top header status badge or open PC & VPN Protection -> Mintlayer Core & ML-PoolOps Update Monitor to inspect your detected Core version against the tested compatibility range (v1.5.x: >=1.5.0 <1.6.0) alongside the latest ML-PoolOps GitHub release.',
      'Compatible Mintlayer Core patches (within v1.5.x): The optional exported Windows PowerShell updater (ml-poolops-autoupdater.ps1) stages and SHA-256 verifies compatible patches, waits for IBD and active transactions to clear, swaps BOTH node-daemon.exe and wallet-rpc-daemon.exe together, checks health for 90s, and rolls back automatically if startup fails. You can also download and verify official Core ZIPs manually with Get-FileHash.',
      'Breaking Mintlayer Core upgrades (new minor/major releases such as v1.6.0+, consensus hard forks, or CLI/RPC/API changes): Scripted auto-swaps are always blocked. Check https://github.com/TheFlyingHotDog/ml-poolops/releases for a compatible ML-PoolOps update FIRST, then upgrade node-daemon.exe and wallet-rpc-daemon.exe together.',
      'Updating ML-PoolOps (community Windows installer): Because open-source community builds are not commercially Authenticode-signed, Electron auto-update fails closed by design. Download the latest ML-PoolOps-Setup-<version>-x64.exe and SHA256SUMS.txt from https://github.com/TheFlyingHotDog/ml-poolops/releases, verify the checksum in PowerShell (Get-FileHash -Algorithm SHA256), and run Setup — your %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ folder (hot wallet DB, saved addresses, mainnet-pools.json, and settings) remains intact.',
    ],
    keyNote:
      'Never upgrade Mintlayer Core across a new minor, major, or consensus hard-fork release without first checking github.com/TheFlyingHotDog/ml-poolops/releases for a compatible ML-PoolOps release, and always upgrade node-daemon.exe and wallet-rpc-daemon.exe together (required across Core v1.5.0 / Mainnet Block #806,500 due to TimestampSearchData encoding; Core v1.5.1 is the recommended stable release). Note: Core v1.5.0 replaced Lovelace testnet with Babbage testnet, and Core v1.5.1 refreshed Babbage with a new genesis timestamp and ID (keeping network magic 0xBABB1871 unchanged) — testnet operators moving from Lovelace or v1.5.0 Babbage to v1.5.1 must use a fresh testnet datadir and wallet (Mainnet is unaffected).',
    targetTab: 'protection',
    actionLabel: 'Inspect Update Monitor',
  },
  {
    id: 'step-12-troubleshooting',
    stepNumber: 12,
    category: 'tax_troubleshooting',
    categoryLabel: 'Tax & Troubleshooting',
    title: 'Step 12 — Troubleshooting & 12- vs 24-Word Seed FAQ',
    subtitle: 'Quick answers to common setup, sync, and seed recovery questions',
    overview:
      'Most operational issues trace back to one of five quick checks: locked hot wallet, offline local daemon, insufficient spendable ML fee buffer, unsynced Windows clock, or a Mintlayer Core release outside the tested compatibility range.',
    stepsTitle: 'QUICK DIAGNOSTICS & FAQ',
    steps: [
      'Badge says WALLET LOCKED: Enter your encryption password in Wallets & Keys Vault -> Live PC Hot Staking & Harvester Wallet and click Unlock for Staking. (Unlock is required once after every PC reboot.)',
      'Badge says DAEMON OFFLINE: Open PC & VPN Protection, verify node-daemon (127.0.0.1:3030) and wallet-rpc-daemon (127.0.0.1:3034) are running, and click Re-Detect & Sync Settings — then click Probe Daemon Wallet in Wallets & Keys Vault.',
      'Banner says Core Outside Tested Range or ML-PoolOps Update Available: Open PC & VPN Protection -> Mintlayer Core & ML-PoolOps Update Monitor, download the latest installer and SHA256SUMS.txt from github.com/TheFlyingHotDog/ml-poolops/releases, verify the SHA-256 hash, and install the update before upgrading Mintlayer Core.',
      'Why is my PC Hot Wallet 24 words while Mintlayer AIO / Mojito default to 12 words? Mintlayer Core wallet-rpc-daemon generates 24-word (256-bit) BIP-39 seeds by default, while Mintlayer AIO defaults to 12 words (128-bit). Both Mintlayer AIO and Mintlayer Core restore either 12-word or 24-word phrases seamlessly.',
      'Pool did not auto-launch: Verify Autopilot: ON, mode is Live Mainnet, active pools < Max Pool Cap, launch behavior is Auto-Launch, and confirmed Account 0 balance >= pledge + self-delegation + 25 ML fee buffer.',
    ],
    keyNote:
      'Need a quick guided refresh? Click Launch 5-Step Setup Wizard at the top of this page or toggle Hover Help: ON in the header bar for live tooltips on every control.',
    targetTab: 'vault',
    actionLabel: 'Open Wallets & Keys Vault',
  },
];

export function UserGuide({ state, noviceMode, onNavigateTab, onOpenWizard }: UserGuideProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<GuideCategoryId>('all');

  const filteredSections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return GUIDE_SECTIONS.filter((sec) => {
      if (selectedCategory !== 'all' && sec.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        sec.title.toLowerCase().includes(q) ||
        sec.subtitle.toLowerCase().includes(q) ||
        sec.overview.toLowerCase().includes(q) ||
        sec.keyNote.toLowerCase().includes(q) ||
        sec.steps.some((s) => s.toLowerCase().includes(q)) ||
        Boolean(
          sec.advancedSubsection &&
            (sec.advancedSubsection.title.toLowerCase().includes(q) ||
              sec.advancedSubsection.subtitle.toLowerCase().includes(q) ||
              sec.advancedSubsection.items.some(
                (item) =>
                  item.badge.toLowerCase().includes(q) ||
                  item.heading.toLowerCase().includes(q) ||
                  item.detail.toLowerCase().includes(q)
              ))
        )
      );
    });
  }, [searchQuery, selectedCategory]);

  const checklist = state.onboardingChecklist;
  const completedCount = [
    checklist.simulatedTestRunDone,
    checklist.keyBackupAndSpotCheckDone,
    checklist.walletsConfiguredDone,
    checklist.pcAndVpnCheckupDone,
  ].filter(Boolean).length;

  return (
    <div className="space-y-6">
      {/* Header Hero */}
      <section className="rounded-xl border border-emerald-500/30 bg-[#111827] p-5 lg:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-300">
              <BookOpen className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="font-display text-xl font-bold text-white">
                  ML-PoolOps Complete Operator User Guide
                </h1>
                <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                  Start-to-Finish Walkthrough
                </span>
              </div>
              <p className="mt-1 max-w-3xl text-xs leading-relaxed text-slate-300">
                Everything you need to go from a fresh Windows 11 install to live Mintlayer Mainnet
                staking pools — covering local daemon sync, PC Hot Wallet setup &amp; seed recovery backup,
                Mintlayer AIO Main Wallet &amp; Cold Decommission Vault binding, Autopilot reward strategies,
                oversaturation hold rules, mobile companion pairing, VPN protection, safe updates, and tax exports.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-lg border border-slate-700 bg-[#0b1120] px-3 py-1.5 font-mono text-xs text-slate-300">
              Checklist: <strong className="text-emerald-400">{completedCount}/4</strong>
            </span>
            <button
              type="button"
              onClick={onOpenWizard}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
            >
              <Compass className="h-3.5 w-3.5" />
              <span>Launch 5-Step Setup Wizard</span>
            </button>
          </div>
        </div>

        {/* 3-Wallet Architecture At-a-Glance Card */}
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-sky-300">
              How ML-PoolOps (PC) &amp; Mintlayer AIO (Phone) Divide Wallet Duties — Zero Redundancy
            </h2>
            {noviceMode && (
              <span className="text-[11px] text-slate-400">
                Each role has one clear job so your 40,000+ ML pledges stay cold while staking runs 24/7.
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-lg border border-emerald-500/35 bg-[#0b1120] p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                <KeyRound className="h-4 w-4 shrink-0" />
                <span>1. PC Hot Staking &amp; Harvester Wallet</span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-400">
                Lives on PC · wallet-rpc-daemon (Account 0)
              </div>
              <p className="mt-2 text-xs leading-relaxed text-slate-300">
                Creates pools, signs PoS blocks 24/7, owns pool self-delegations, harvests rewards, and sweeps
                unlocked ML to your Main Wallet. Backed up with your 24-word seed (copyable or exportable
                anytime via <strong>Reveal Recovery Seed</strong>).
              </p>
            </div>

            <div className="rounded-lg border border-sky-500/35 bg-[#0b1120] p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-sky-300">
                <Wallet className="h-4 w-4 shrink-0" />
                <span>2. Mintlayer AIO Main Wallet</span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-400">
                Lives on Phone · Public mtc1… Address in PoolOps
              </div>
              <p className="mt-2 text-xs leading-relaxed text-slate-300">
                Your everyday Mintlayer wallet on Mintlayer AIO. Funds your PC Hot Wallet initially and receives
                harvested staking rewards directly with zero extra intermediate sweep fees.
              </p>
            </div>

            <div className="rounded-lg border border-amber-500/35 bg-[#0b1120] p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
                <Lock className="h-4 w-4 shrink-0" />
                <span>3. Mintlayer AIO Cold Decommission Vault</span>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-400">
                Lives on Phone Only · Isolated Key + Biometric Sign
              </div>
              <p className="mt-2 text-xs leading-relaxed text-slate-300">
                Protects every 40,000+ ML pool pledge. Its private keys never touch your PC. When retiring a
                pool, scan the PC QR code in Mintlayer AIO to inspect and biometrically sign the decommission.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Search & Category Filter Bar */}
      <section className="space-y-3 rounded-xl border border-slate-800 bg-[#111827] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-[240px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search guide steps (e.g. seed, SMART, binary, OneDrive, drift, snapshot, thermal, Tor, SOCKS5, WireGuard, canary, updates, v1.5.x, tax)…"
              className="w-full rounded-lg border border-slate-700 bg-[#0b1120] py-2 pr-9 pl-9 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <span className="font-mono text-xs text-slate-400">
            Showing <strong className="text-white">{filteredSections.length}</strong> of{' '}
            {GUIDE_SECTIONS.length} sections
          </span>
        </div>

        <div className="flex flex-wrap gap-2">
          {CATEGORIES.map((cat) => {
            const active = selectedCategory === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setSelectedCategory(cat.id)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-700/80 bg-[#0b1120] text-slate-400 hover:border-slate-600 hover:text-slate-200'
                }`}
              >
                {cat.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* Guide Step Cards */}
      {filteredSections.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-[#111827] p-8 text-center">
          <p className="text-sm font-medium text-white">No guide sections matched &ldquo;{searchQuery}&rdquo;.</p>
          <p className="mt-1 text-xs text-slate-400">
            Try clearing your search or switching back to All Steps.
          </p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setSelectedCategory('all');
            }}
            className="mt-3 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3.5 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25"
          >
            Reset Filters
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredSections.map((sec) => {
            const CategoryIcon =
              sec.category === 'getting_started'
                ? Cpu
                : sec.category === 'wallets_keys'
                  ? KeyRound
                  : sec.category === 'autonomous_staking'
                    ? SlidersHorizontal
                    : sec.category === 'cold_decommission'
                      ? Activity
                      : sec.category === 'mobile_watchdog'
                        ? sec.stepNumber === 8
                          ? Smartphone
                          : Shield
                        : sec.stepNumber === 10
                          ? FileText
                          : Wrench;

            return (
              <article
                key={sec.id}
                className="rounded-xl border border-slate-800 bg-[#111827] p-5 transition-colors hover:border-slate-700"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/90 pb-3.5">
                  <div className="flex items-start gap-3">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-500/35 bg-emerald-500/10 font-mono text-xs font-bold text-emerald-300">
                      {String(sec.stepNumber).padStart(2, '0')}
                    </div>
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-display text-base font-semibold text-white">{sec.title}</h3>
                        <span className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-[#0b1120] px-2 py-0.5 text-[10px] font-medium text-slate-300">
                          <CategoryIcon className="h-3 w-3 text-sky-400" />
                          <span>{sec.categoryLabel}</span>
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-sky-300/90">{sec.subtitle}</p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onNavigateTab(sec.targetTab)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/25"
                  >
                    <span>{sec.actionLabel}</span>
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>

                <p className="mt-3 text-xs leading-relaxed text-slate-300">{sec.overview}</p>

                <div className="mt-4 rounded-lg border border-slate-800 bg-[#0b1120] p-4">
                  <div className="mb-2.5 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
                    {sec.stepsTitle}
                  </div>
                  <ol className="space-y-2.5">
                    {sec.steps.map((stepText, idx) => (
                      <li key={idx} className="flex items-start gap-2.5 text-xs leading-relaxed text-slate-200">
                        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-emerald-500/40 bg-emerald-500/10 font-mono text-[10px] font-semibold text-emerald-300">
                          {idx + 1}
                        </span>
                        <span>{stepText}</span>
                      </li>
                    ))}
                  </ol>
                </div>

                {sec.advancedSubsection && (
                  <div className="mt-3 rounded-lg border border-sky-500/30 bg-sky-950/15 p-4">
                    <div className="text-[11px] font-semibold tracking-wider text-sky-300 uppercase">
                      {sec.advancedSubsection.title}
                    </div>
                    <p className="mt-1 text-xs text-slate-300">
                      {sec.advancedSubsection.subtitle}
                    </p>
                    <div className="mt-3 space-y-2.5">
                      {sec.advancedSubsection.items.map((item) => (
                        <div
                          key={item.badge}
                          className="rounded-lg border border-slate-800 bg-[#0b1120] p-3 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-sky-200">
                              {item.badge}
                            </span>
                            <span className="font-semibold text-white">{item.heading}</span>
                          </div>
                          <p className="mt-1.5 leading-relaxed text-slate-300">{item.detail}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-950/20 px-3.5 py-2.5 text-xs text-amber-100/90">
                  <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div>
                    <strong className="text-amber-300">Key Safety &amp; Protocol Note: </strong>
                    <span>{sec.keyNote}</span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Honest Enforcement Boundary Table */}
      <section className="space-y-3 rounded-xl border border-slate-800 bg-[#111827] p-5">
        <div className="border-b border-slate-800 pb-3">
          <h2 className="font-display text-base font-semibold text-white">
            What ML-PoolOps Enforces Directly vs. What Requires Elevated Scripts / Installer
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            ML-PoolOps runs unprivileged (<span className="font-mono text-slate-300">asInvoker</span>) for safety. The table below states clearly what is enforced inside the app versus what requires an elevated Windows PowerShell helper or the NSIS installer.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
                <th className="py-2 pr-3 font-semibold">Protection / Capability</th>
                <th className="px-3 py-2 font-semibold">Enforced Directly by ML-PoolOps (Unprivileged)</th>
                <th className="py-2 pl-3 font-semibold">Requires Elevated Script / Windows Installer</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-[11px] leading-relaxed text-slate-300">
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Loopback RPC, Vault DPAPI &amp; Anti-Clipper</td>
                <td className="px-3 py-2.5">
                  Strict 127.0.0.1 HUD/RPC binding, session-token auth, DPAPI + AES-256-GCM vault sealing, secret-paste blocking, anti-screen-capture (<span className="font-mono">setContentProtection</span>), HUD idle &amp; lock-screen privacy lock, WebRTC UDP hardening.
                </td>
                <td className="py-2.5 pl-3 text-slate-400">None — enforced directly in Electron &amp; local server.</td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">VPN Tunnel, Split-Tunnel &amp; Kill-Switch</td>
                <td className="px-3 py-2.5">
                  Read-only live Windows VPN adapter, route, <span className="font-mono">node-daemon</span> socket coherence, IPv6/DNS/WebRTC leak checks, and opt-in <span className="font-mono">staking_stop</span> auto-pause on VPN drop.
                </td>
                <td className="py-2.5 pl-3">
                  OS-level Windows Firewall packet kill-switch blocking physical NIC traffic requires running <span className="font-mono text-amber-200">ml-poolops-vpn-killswitch.ps1</span> as Administrator (reversible via rollback script).
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Keep-Awake &amp; Auto-Resume on Reboot</td>
                <td className="px-3 py-2.5">
                  Electron <span className="font-mono">powerSaveBlocker(&apos;prevent-app-suspension&apos;)</span> tied to active staking; packaged app HKCU <span className="font-mono">Run</span> login item (requires interactive Windows sign-in) &amp; Close-to-Tray.
                </td>
                <td className="py-2.5 pl-3">
                  Automatic daemon launch &amp; <span className="font-mono">SetThreadExecutionState</span> supervision require importing <span className="font-mono text-amber-200">ml-poolops-task.xml</span> + running <span className="font-mono text-amber-200">ml-poolops-watchdog.ps1</span>. Mainnet hot wallet still requires manual unlock after reboot.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">PC Resource Limits, Priority &amp; Disk Brakes</td>
                <td className="px-3 py-2.5">
                  Server-side pool scaling caps, 90%/95% RAM pressure brake, &lt;5 GB fail-closed pool-creation brake, opt-in &lt;2 GB critical disk graceful daemon quiesce, 3D HUD Eco Mode.
                </td>
                <td className="py-2.5 pl-3">
                  Windows Below-Normal priority for externally launched daemons requires <span className="font-mono text-amber-200">ml-poolops-watchdog.ps1</span> (otherwise reported as Watchdog Script Only / Report-Only).
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Windows Firewall, Clock Sync &amp; Defender</td>
                <td className="px-3 py-2.5">
                  Read-only async firewall audit, SNTP millisecond clock-drift detection, <span className="font-mono">W32Time</span> health check, and non-loopback RPC / Defender exclusion audit.
                </td>
                <td className="py-2.5 pl-3">
                  Creating Windows Firewall rules (NSIS installer), forcing <span className="font-mono text-amber-200">w32tm /resync /force</span>, syncing Windows Active Hours (<span className="font-mono text-amber-200">ml-poolops-active-hours-sync.ps1</span>), or adding Defender exclusions require Administrator elevation.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">UPS / Battery Quiesce &amp; Safe Quit</td>
                <td className="px-3 py-2.5">
                  Electron <span className="font-mono">powerMonitor</span> events + battery polling, opt-in critical-power RPC quiesce, and explicit <strong>Quit HUD (Daemons Keep Staking)</strong> vs. <strong>Stop Staking &amp; Daemons + Quit</strong>.
                </td>
                <td className="py-2.5 pl-3 text-slate-400">
                  Hardware UPS drivers must expose battery status to Windows (HID UPS) for charge/runtime telemetry.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">SSD / NVMe SMART Health &amp; Chain-Data Growth Forecast (#11)</td>
                <td className="px-3 py-2.5">
                  Tracks daily <span className="font-mono">mainnet-ssd</span> growth history inside isolated <span className="font-mono">user-data</span>, computes days until 15 GB warning / 5 GB brake, flags bloated <span className="font-mono">*.log</span> files, and runs read-only Windows physical disk SMART queries.
                </td>
                <td className="py-2.5 pl-3">
                  Windows <span className="font-mono text-amber-200">Get-StorageReliabilityCounter</span> wear/error/temperature counters may require Administrator elevation or physical NVMe/SSD driver support on some hosts (reports <span className="font-mono">Requires Elevation / Unverified</span> or <span className="font-mono">Unsupported</span> honestly).
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Continuous Runtime Binary Integrity Verification (#12)</td>
                <td className="px-3 py-2.5">
                  Enforced directly in-app: maintains a DPAPI-sealed SHA-256 baseline manifest for <span className="font-mono">node-daemon.exe</span>, <span className="font-mono">wallet-rpc-daemon.exe</span>, and <span className="font-mono">ml-poolops-watchdog.ps1</span>, verifies running executable paths, and enforces the Fail-Closed Pre-Op Gate blocking hot-wallet unlock, pool creation, and tx broadcast on mismatch.
                </td>
                <td className="py-2.5 pl-3 text-slate-400">
                  None — enforced directly in-app unprivileged (re-baseline explicitly after intentional verified binary upgrades).
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Backup Drift, Scheduled Integrity &amp; Cloud-Sync Exposure Guard (#13)</td>
                <td className="px-3 py-2.5">
                  Enforced directly in-app: tracks backup drift across pool count and Cold Decommission address changes, runs scheduled weekly 5-point cryptographic vault checks, stores rotated DPAPI-sealed local config snapshots in isolated <span className="font-mono">user-data</span>, and performs read-only filename scans of OneDrive/Documents, Desktop, and Downloads for exposed recovery files.
                </td>
                <td className="py-2.5 pl-3 text-slate-400">
                  None — enforced directly in-app unprivileged inside your Windows user profile.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Thermal &amp; CPU Throttling Guard</td>
                <td className="px-3 py-2.5">
                  Opt-in read-only Windows WMI/ACPI &amp; NVMe temperature polling, threshold warnings/critical alerts, and automatic 3D HUD Eco Mode engagement enforced directly in-app.
                </td>
                <td className="py-2.5 pl-3">
                  Some ACPI thermal zones (<span className="font-mono text-amber-200">MSAcpi_ThermalZoneTemperature</span>) require Windows Administrator privileges; unprivileged hosts report <span className="font-mono">Requires Elevation / Unverified</span> or <span className="font-mono">No Readable Sensors</span> honestly.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Tor / SOCKS5h Outbound Indexer &amp; Release Routing</td>
                <td className="px-3 py-2.5">
                  Enforced directly in-app over loopback <span className="font-mono">127.0.0.1</span> / <span className="font-mono">::1</span> with remote DNS (<span className="font-mono">socks5h</span>) and fail-closed default for Mintlayer indexer &amp; GitHub release queries (local RPCs stay direct loopback).
                </td>
                <td className="py-2.5 pl-3 text-slate-400">
                  None for elevation — operator installs and runs a local Tor or SOCKS5 daemon (e.g., port <span className="font-mono">9050</span> or <span className="font-mono">9150</span>) separately.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Native WireGuard &amp; Tailscale Exit-Node Telemetry</td>
                <td className="px-3 py-2.5">
                  Read-only telemetry via official Program Files <span className="font-mono">wg.exe</span> (handshake age &gt;180s warning, RX/TX, peer prefixes) and <span className="font-mono">tailscale.exe status --json</span> (exit-node host, online status, IPs).
                </td>
                <td className="py-2.5 pl-3">
                  Running <span className="font-mono text-amber-200">wg.exe show</span> on Windows requires Administrator privileges; when unprivileged, WireGuard telemetry reports <span className="font-mono">Requires Elevation</span> honestly while Tailscale status runs unprivileged.
                </td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Out-of-Band Wallet Spend &amp; Ransomware Canary Guard</td>
                <td className="px-3 py-2.5">
                  Enforced directly in-app: monitors Live Mainnet Account 0 spendable balance deltas against known PoolOps transactions and verifies the isolated <span className="font-mono">user-data</span> SHA-256 canary &amp; ransomware extensions. Alert-only by default, with opt-in <span className="font-mono">wallet_lock_private_keys</span> + <span className="font-mono">staking_stop</span> on trip.
                </td>
                <td className="py-2.5 pl-3 text-slate-400">None — enforced directly in-app over isolated user-data and local loopback wallet RPC.</td>
              </tr>
              <tr>
                <td className="py-2.5 pr-3 font-semibold text-white">Mintlayer Core &amp; ML-PoolOps Updates</td>
                <td className="px-3 py-2.5">
                  Read-only GitHub Release monitoring, Core compatibility range gate (<span className="font-mono">&gt;=1.5.0 &lt;1.6.0</span>), SHA256SUMS lookup, and hard-fork/compatibility banners.
                </td>
                <td className="py-2.5 pl-3">
                  Compatible Core patch swaps require running <span className="font-mono text-amber-200">ml-poolops-autoupdater.ps1</span>; ML-PoolOps community installers and breaking Core upgrades require manual download, SHA-256 verification, and running Setup.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Footer Quick Checklist Card */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-4 text-xs">
        <div className="flex items-center gap-2.5 text-emerald-100">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>
            Ready to launch? Complete all 4 sidebar checklist items, fund Account 0, switch to{' '}
            <strong className="text-white">Live Mainnet</strong>, and enable{' '}
            <strong className="text-white">Autopilot</strong>.
          </span>
        </div>
        <button
          type="button"
          onClick={() => onNavigateTab('command')}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
        >
          <span>Go to Command Center</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </section>
    </div>
  );
}
