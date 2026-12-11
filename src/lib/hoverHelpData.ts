export interface HoverHelpEntry {
  title: string;
  whatItIs: string;
  whyItMatters: string;
  recommended?: string;
}

export const HOVER_HELP_CATALOG = {
  // ── Top Bar & Ribbon ─────────────────────────────────────────────────────
  mode_simulation: {
    title: 'Simulation Mode (Practice)',
    whatItIs: 'A safe practice sandbox using simulated simML balances instead of real Mainnet funds.',
    whyItMatters: 'Lets you test pool creation, reward strategies, fees, and oversaturation hold timers with zero risk to live ML.',
    recommended: 'Start here until you are comfortable with every workflow, then switch to Live Mainnet.',
  },
  mode_mainnet: {
    title: 'Live Mainnet Mode (Real ML)',
    whatItIs: 'Connects directly to the live Mintlayer Mainnet blockchain through your local 127.0.0.1 node and wallet daemons.',
    whyItMatters: 'Every pool pledge, self-delegation, and reward sweep submits real transactions on Mainnet.',
    recommended: 'Enable only after backing up your hot wallet seed and verifying both your Main Wallet and Cold Decommission addresses.',
  },
  autopilot_toggle: {
    title: 'Autopilot Control',
    whatItIs: 'Turns automated Mainnet orchestration ON or OFF for pool launches, self-delegation harvests, and reward sweeps.',
    whyItMatters: 'When ON, Autopilot manages routine staking actions every 30 seconds while keeping Cold Decommission signing strictly on your external cold key.',
    recommended: 'Autopilot starts paused when entering Live Mainnet; enable it once your strategy and thresholds are confirmed.',
  },
  hover_help_toggle: {
    title: 'Hover Help (Smart Tooltips)',
    whatItIs: 'Turns these plain-English hover explanation popups ON or OFF across the whole app.',
    whyItMatters: 'Waiting 0.6 seconds on any control shows what it does without cluttering your screen as you move your mouse.',
    recommended: 'Keep ON while learning the dashboard, or switch OFF anytime once you know every setting.',
  },
  core_update_status: {
    title: 'Mintlayer Core Compatibility & ML-PoolOps Releases',
    whatItIs: 'Monitors GitHub Releases for both official Mintlayer Core (checked against ML-PoolOps’s tested v1.5.x compatibility range) and ML-PoolOps desktop app releases (TheFlyingHotDog/ml-poolops).',
    whyItMatters: 'Lets you see immediately when a compatible Core patch, a breaking Core minor/major/hard-fork release, or a newer ML-PoolOps installer is published on GitHub.',
    recommended: 'Click to inspect release details, compatibility status, and manual SHA256SUMS verification instructions.',
  },
  ribbon_active_strategy: {
    title: 'Active Reward Strategy',
    whatItIs: 'Displays whether earned rewards are currently sent to your Main Wallet or saved to build new pools.',
    whyItMatters: 'Lets you confirm at a glance whether you are taking profit today or compounding your fleet size.',
    recommended: 'Use Hold & Accumulate while growing your fleet, then switch to Sweep Mode when you want regular payouts.',
  },
  ribbon_total_staked: {
    title: 'Total Staked ML',
    whatItIs: 'The combined amount of ML actively working across all your pool pledges and self-delegation slots.',
    whyItMatters: 'Higher staked ML increases your chance of winning staking blocks and earning regular rewards.',
    recommended: 'Keep pools balanced below 600,000 ML effective balance so every coin earns at full efficiency.',
  },
  ribbon_total_earned: {
    title: 'Total Earned Rewards',
    whatItIs: 'Total ML rewards collected from your staking pools so far, plus any rewards currently waiting to be swept.',
    whyItMatters: 'Tracks your actual profit growth separate from your original pool pledges.',
    recommended: 'Compare this against your monthly target to see if your pool fees and fleet size are on pace.',
  },
  ribbon_next_pool_progress: {
    title: 'Next-Pool Progress Bar (Custom Threshold)',
    whatItIs: 'Tracks how close your Staging Vault reserve is to your chosen Custom Launch Threshold for the next pool.',
    whyItMatters: 'Once it hits 100%, the app either auto-launches your new pool(s) immediately or highlights the green Launch Ready Pool button if Notify & Hold is on.',
    recommended: 'Customize your target ML inside Quick Controls → Reward Mode & Auto-Grow whenever you want a larger initial self-delegation.',
  },
  ribbon_system_health: {
    title: 'Unified System & Release Health',
    whatItIs: 'At-a-glance health indicator covering local node/wallet daemons, hot wallet unlock state, peers, clock drift, VPN, PC resources, and Mintlayer Core / ML-PoolOps release compatibility.',
    whyItMatters: 'Highlights any condition that could interrupt PoS block signing or require a Core/app update before it causes missed rewards.',
    recommended: 'Click anytime to jump straight to PC & VPN Protection (or Wallets & Keys Vault when your hot wallet needs unlocking).',
  },

  // ── Strategy Switcher & Auto-Grow ────────────────────────────────────────
  strategy_sweep: {
    title: 'Sweep to Main Wallet (Take Profit)',
    whatItIs: 'Sends all withdrawable staking rewards directly to your Main Wallet address (mtc1...) automatically.',
    whyItMatters: 'Puts your earned ML straight into your personal wallet for spending, holding, or moving to cold storage.',
    recommended: 'Best choice once you already have the number of pools you want and prefer steady cashflow.',
  },
  strategy_hold_grow: {
    title: 'Hold & Accumulate (Auto-Grow Fleet)',
    whatItIs: 'Saves incoming rewards and Staging Vault deposits to automatically launch additional pools up to your cap.',
    whyItMatters: 'Compounds your staking fleet hands-off without needing to manually create each new pool yourself.',
    recommended: 'Set a clear Max Pool Cap (for example 5–10 pools); once reached, extra rewards automatically sweep to your Main Wallet.',
  },
  max_pool_cap: {
    title: 'Max Pool Cap (Auto-Fallback Limit)',
    whatItIs:
      'The maximum total number of pools Autopilot is allowed to build in Hold & Accumulate mode—the shared-daemon orchestrator supports up to 250 pools, bounded by your active PC Resource Guard scaling tier.',
    whyItMatters:
      'Prevents the app from spawning more pools than you want or more than your chosen Conservative / Balanced / High Capacity hardware tier allows.',
    recommended:
      'Pick a cap up to 250 pools that matches your PC Resource Guard tier—once hit, new rewards automatically switch to Main Wallet payouts.',
  },
  payout_threshold: {
    title: 'Sweep Mode Payout Threshold',
    whatItIs: 'The minimum withdrawable reward amount before Sweep Mode sends a payout to your Main Wallet.',
    whyItMatters: 'Avoids wasting tiny network fees on frequent dust payouts while still delivering rewards regularly.',
    recommended: 'Keep between 25 ML and 100 ML for a clean balance of steady payouts and minimal transaction fees.',
  },
  custom_launch_threshold: {
    title: 'New Pool Launch Threshold (Fixed 40,000 ML Pledge + Scalable Self-Delegation)',
    whatItIs: 'Mintlayer’s 40,000 ML pool pledge (+ 25 ML fee buffer) is fixed by the blockchain protocol, while your Self-Delegation buffer is freely adjustable (0 ML to 560,000+ ML) and automatically scales with ML’s USD price.',
    whyItMatters: 'You can type any ML or USD target with no artificial cap, or pick a price-aware preset (Fastest +$25, Balanced +$1,000, or Peak Match 40k+40k) so your launch buffer stays practical as ML rises.',
    recommended: 'Keep Auto-Adjust ON with Fastest Launch or Balanced Growth so rising ML prices never force an oversized self-delegation delay.',
  },
  launch_behavior_toggle: {
    title: 'Launch Behavior (Auto-Launch vs. Notify & Hold)',
    whatItIs: 'Chooses whether the app deploys your new pool automatically at 100% or pauses safely until you click the green Launch Ready Pool button.',
    whyItMatters: 'Auto-Launch is 100% hands-off 24/7, while Notify & Hold gives you final manual timing control before locking 40,000 ML into a new pool pledge.',
    recommended: 'Use Notify & Hold while learning or planning deposits, then switch to Auto-Launch for fully autonomous fleet growth.',
  },
  launch_ready_pool_btn: {
    title: 'Launch Ready Pool (Manual Go)',
    whatItIs: 'Immediately creates and funds your queued new pool using the spendable ML sitting in your Staging Vault.',
    whyItMatters: 'Only appears when Notify & Hold is active and your Staging Vault has reached your New Pool Launch Threshold.',
    recommended: 'Double-check your pool fee preset and PC RAM headroom, then click to deploy right away.',
  },
  reward_harvest_threshold: {
    title: 'Minimum Harvest Threshold (Price-Adaptive · Avoids Tiny 10-Day Locks)',
    whatItIs: 'The minimum earned reward batch (adjustable from 1 ML up to any ML or USD amount) before withdrawing from a self-delegation into your Staging Vault. While Mintlayer’s 40,000 ML pool pledge is fixed by protocol, this harvest threshold automatically scales down in ML as ML’s USD price rises.',
    whyItMatters: 'Every Mintlayer delegation withdrawal locks those coins for 7,200 blocks (~10 days) before they become spendable—USD-anchored batching ($25 / $100 / $500) keeps network fees under 1% and avoids dozens of tiny overlapping 10-day locks.',
    recommended: 'Use Balanced (~$100 USD in ML) with Auto-Adjust ON so your harvest chunks stay sensible even during a major ML bull run.',
  },
  auto_adjust_price_toggle: {
    title: 'Auto-Adjust Thresholds with ML Price',
    whatItIs: 'Automatically recalculates your USD-anchored harvest and self-delegation ML triggers whenever ML’s USD market price rises or falls (always keeping the protocol 40,000 ML pledge intact).',
    whyItMatters: 'Prevents static ML numbers from becoming wildly too large if ML rises 5x–100x, while safely falling back to your last cached or manual price if the live feed is unreachable.',
    recommended: 'Keep ON (Recommended) so your thresholds always stay practical in real-world dollar terms.',
  },
  sim_price_multiplier: {
    title: 'Simulated ML Price Multiplier (1x – 100x)',
    whatItIs: 'A safe Simulation Mode stress-tester that multiplies ML’s USD price by 1x, 5x, 20x, or 100x right before your eyes.',
    whyItMatters: 'Lets you verify immediately how your USD-anchored harvest and self-delegation thresholds shrink cleanly in ML terms during a bull run while the 40,000 ML protocol pledge stays fixed.',
    recommended: 'Slide between 1x and 100x with Auto-Adjust ON to watch every preset and USD readout adapt in real time.',
  },
  deposit_reserve: {
    title: 'Add Funds to Staging Reserve',
    whatItIs: 'Adds ML into your Staging Vault reserve so it counts toward reaching your Custom Launch Threshold.',
    whyItMatters: 'Speeds up reaching the target ML needed to spin up the next pool in Hold & Accumulate mode.',
    recommended: 'In Simulation mode this tests your Custom Threshold & Manual Launch flow immediately; on Mainnet, send ML to your Staging Vault address.',
  },

  // ── Pool Cards & Staking Parameters ──────────────────────────────────────
  pool_pledge: {
    title: 'Pool Pledge (Minimum 40,000 ML)',
    whatItIs: 'The owner security bond locked inside a pool when it is created on the Mintlayer network.',
    whyItMatters: 'Mintlayer requires at least 40,000 ML to run a pool; pledges remain locked until you permanently decommission the pool.',
    recommended: 'Use 40,000 ML for standard efficiency, or increase slightly if you want higher owner weight without delegators.',
  },
  self_delegation: {
    title: 'Self-Delegation Slot (>= 1 ML vs 0 ML)',
    whatItIs: 'Your own personal delegation slot attached to your pool so you can withdraw rewards freely anytime.',
    whyItMatters: 'Delegation rewards can be swept without closing the pool, whereas owner pledge rewards stay locked until decommission.',
    recommended: 'Keep at least 1 ML (or 100+ ML) in Self-Delegation so Take Profit and Auto-Grow sweeps always work smoothly.',
  },
  cost_per_block: {
    title: 'Cost per Block (Fixed ML Fee)',
    whatItIs: 'A flat amount of ML the pool owner takes from every staking block reward before sharing with delegators.',
    whyItMatters: 'Higher fixed cost earns you more per block when blocks hit, but makes your pool less attractive to outside delegators.',
    recommended: 'Use 0–25 ML for fair-market public pools, or customize in Profit Optimizer for solo self-delegated pools.',
  },
  margin_ratio: {
    title: 'Margin Ratio (Percentage Fee)',
    whatItIs: 'The percentage cut the pool keeps from remaining block rewards after subtracting the fixed Cost per Block.',
    whyItMatters: 'Balances how much you keep versus how competitive your pool looks on public Mintlayer staking explorers.',
    recommended: 'Set around 5%–10% to stay competitive with public delegators while maintaining solid operator profit.',
  },
  effective_balance_saturation: {
    title: 'Effective Balance & 600,000 ML Saturation',
    whatItIs: 'Shows how full a pool is compared to Mintlayer’s 600,000 ML maximum reward-efficiency cap.',
    whyItMatters: 'Any ML stacked above 600,000 ML in a single pool earns diminishing returns instead of extra staking power.',
    recommended: 'Keep pools below 90%–100% saturation and let Oversaturation & Hold track prolonged surges before preparing a Cold Decommission request.',
  },
  pool_earned_rewards: {
    title: 'Pool Earned Rewards',
    whatItIs: 'The ML rewards this specific pool has produced from winning Mintlayer staking blocks.',
    whyItMatters: 'Shows which pools are performing best and how much withdrawable reward is queued for your active strategy.',
    recommended: 'Watch for steady accrual over days; zero rewards for a long stretch usually means checking node sync or VPN.',
  },
  maintenance_pause: {
    title: 'Maintenance Pause (Safe Temporary Stop)',
    whatItIs: 'Temporarily stops this pool from producing blocks while keeping the pool alive and your pledge untouched.',
    whyItMatters: 'No 10-day unlock penalty happens—you can resume staking immediately after Windows updates or maintenance.',
    recommended: 'Always choose Maintenance Pause instead of Decommission when you only need a short break.',
  },
  decommission_permanent: {
    title: 'Permanent Decommission (~10-Day Lock)',
    whatItIs: 'Permanently shuts down this pool and begins returning its locked 40,000+ ML pledge to your Decommission Wallet.',
    whyItMatters: 'Mintlayer enforces a 7,200-block (~10-day) maturity lock before decommissioned pledge funds become spendable, and the pool cannot be reopened.',
    recommended: 'Only use this when you truly want to exit a pool permanently and withdraw the original pledge.',
  },
  sim_speed: {
    title: 'Simulation Speed Multiplier',
    whatItIs: 'Speeds up time inside Simulation Mode so you can observe days of rewards, pool launches, and hold timers in minutes.',
    whyItMatters: 'Lets you preview how Sweep Mode, Hold & Accumulate, and Oversaturation rules behave without waiting days.',
    recommended: 'Try 100x or 1,000x to test your strategy quickly; this control is hidden in Live Mainnet mode.',
  },
  open_3d_fleet: {
    title: 'Interactive 3D Fleet View',
    whatItIs: 'Opens the live 3D holographic map showing your Mainnet node, pools, self-delegations, and reward streams.',
    whyItMatters: 'Gives you an intuitive visual overview of pool saturation, active reward flow, and fleet health in real time.',
    recommended: 'Switch on 3D Eco Mode if you run on a laptop or want near-zero GPU usage while staking in the background.',
  },
  eco_3d_mode: {
    title: '3D HUD Eco / Low-Power Mode',
    whatItIs: 'Pauses background 3D animations whenever the app is minimized or when Eco Mode is switched on.',
    whyItMatters: 'Drops graphics card and CPU usage to nearly zero while your Mintlayer staking continues uninterrupted in the background.',
    recommended: 'Turn ON for 24/7 staking PCs, laptops, or quiet overnight operation.',
  },
  pool_count_control: {
    title: 'Target Fleet Pool Count',
    whatItIs:
      'Controls how many active staking pools you want to run or simulate on your shared local node-daemon + wallet-rpc-daemon (up to 250 pools, bounded by your PC Resource Guard scaling tier).',
    whyItMatters:
      'More pools spread large ML holdings under the 600,000 ML saturation limit, while Mintlayer scans pools sequentially every second on one shared daemon.',
    recommended:
      'Use Conservative for daily-driver PCs, Balanced or High Capacity for dedicated staking boxes (up to 250 pools with staggered RPC polling).',
  },

  // ── Profit Optimizer & Presets ───────────────────────────────────────────
  profit_target_goal: {
    title: 'Monthly Earnings Target',
    whatItIs: 'Sets your desired monthly income goal in ML or USD so the optimizer can calculate the best fleet setup.',
    whyItMatters: 'Automatically estimates how many pools, how much stake, and which fee settings are needed to hit your target.',
    recommended: 'Adjust this slider whenever your budget changes, then click Apply Recommended Optimal (1-Click) if you like the plan.',
  },
  preset_fair_market: {
    title: 'Fair-Market Beginner Preset',
    whatItIs: 'Applies balanced, public-friendly pool fee settings (5% margin, low fixed cost) in a single click.',
    whyItMatters: 'Removes all guesswork so your pools stay attractive to delegators without accidentally setting extreme fees.',
    recommended: 'Ideal default for most users who want safe, competitive settings right away.',
  },
  preset_optimal: {
    title: 'Apply Optimal Calculated Setup',
    whatItIs: 'Applies the exact pool count, pledge, and fee settings computed to match your target earnings goal.',
    whyItMatters: 'Aligns your live configuration with the optimizer math without manually typing numbers into multiple screens.',
    recommended: 'Review the projected monthly ML and required budget first, then click to apply.',
  },
  reference_ml_price: {
    title: 'Reference ML Price (USD)',
    whatItIs: 'The ML-to-USD market price used to display dollar estimates alongside your ML staking rewards.',
    whyItMatters: 'Helps you understand earnings in familiar dollars; it never changes actual on-chain ML payouts.',
    recommended: 'Keep synced with the live Mintlayer price feed or enter your own conservative planning price.',
  },
  indexer_probe: {
    title: 'Mainnet Indexer Live Feed',
    whatItIs: 'Checks the official Mintlayer Mainnet API for current block height, average pool fees, and network staking yield.',
    whyItMatters: 'Keeps profit projections and saturation math grounded in real Mainnet conditions rather than stale guesses.',
    recommended: 'Click Refresh whenever you want fresh live Mainnet stats before tuning pool fees.',
  },

  // ── Lifecycle, Treasury & Vault Controls ─────────────────────────────────
  oversaturation_threshold: {
    title: 'Oversaturation Alert Threshold (%)',
    whatItIs: 'The fullness percentage (relative to 600,000 ML) at which the app flags a pool as oversaturated.',
    whyItMatters: 'Warns you and starts the safety hold timer before excess delegated ML dilutes your pool’s staking efficiency.',
    recommended: 'Keep at 100% (600,000 ML) so you never react early to harmless normal staking fluctuations.',
  },
  oversaturation_hold_timer: {
    title: 'Oversaturation Hold Timer (1 Day to Indefinite)',
    whatItIs: 'How long a pool must stay continuously oversaturated before Autopilot prepares an unsigned Cold Decommission request for your review.',
    whyItMatters: 'Protects against reacting to brief delegator spikes while keeping final decommission signing strictly on your external Cold Decommission key.',
    recommended: 'Use 3 Days to 7 Days for routine protection, or Indefinite (Notify Only) if you prefer purely manual review.',
  },
  main_wallet_address: {
    title: 'Main Wallet Deposit Address (mtc1...)',
    whatItIs: 'Your personal Mintlayer receiving address where all Sweep Mode / Take Profit staking rewards are sent.',
    whyItMatters: 'Any withdrawable reward payout goes straight to this address—always verify every character carefully.',
    recommended: 'Use a hardware-backed or safely backed-up Mintlayer Mainnet wallet you fully control.',
  },
  cold_decommission_address: {
    title: 'Cold Storage Decommission Address',
    whatItIs: 'The dedicated safety address where locked 40,000+ ML pool pledges return if a pool is ever decommissioned.',
    whyItMatters: 'Separating your high-value pledge recovery wallet from daily reward sweeps adds a strong extra layer of security.',
    recommended: 'Point this to an offline cold wallet or separate vault address that never touches daily spending.',
  },
  staging_vault: {
    title: 'Automated Staging Vault',
    whatItIs: 'An internal working balance that collects funds waiting to launch new pools in Hold & Accumulate mode.',
    whyItMatters: 'Keeps your Main Wallet clean while quietly pooling rewards and deposits until the next 40,000+ ML pool is ready.',
    recommended: 'If you switch to Sweep Mode, you can sweep any unused reserve here straight back to your Main Wallet.',
  },
  mlvault_export: {
    title: 'Encrypted .mlvault Backup Export',
    whatItIs: 'Downloads an AES-256-GCM password-encrypted backup of your local orchestrator vault metadata and recovery bundle.',
    whyItMatters: 'Lets you restore your local encrypted vault cleanly if your Windows PC is replaced. For Live Mainnet hot staking funds, also keep an offline copy of your 24-word wallet-rpc-daemon seed.',
    recommended: 'Store your .mlvault backup and offline 24-word seed copy on separate offline media before funding Live Mainnet pools.',
  },
  copy_checksum_badge: {
    title: 'Verified Address Checksum Badge',
    whatItIs: 'Confirms your Mintlayer address passed strict Bech32m checksum validation with zero typos.',
    whyItMatters: 'A single mistyped letter in a crypto address can cause permanent loss; this badge proves the format is valid.',
    recommended: 'Always confirm the green checksum badge appears before saving changes or copying an address.',
  },
  spot_check_gate: {
    title: '2-Word Recovery Backup Spot-Check',
    whatItIs: 'A quick safety check that asks for 2 words from your recovery phrase before Live Mainnet actions unlock.',
    whyItMatters: 'Guarantees you actually wrote down your backup phrase instead of skipping past it during setup.',
    recommended: 'Complete this once with your offline written backup—never store your recovery phrase in plain text online.',
  },
  local_appdata_isolation: {
    title: 'Isolated %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ Storage',
    whatItIs: 'Stores all personal wallet addresses, encrypted .mlvault keys, local RPC cookies, and pool logs inside your private Windows user profile—strictly outside the app folder.',
    whyItMatters: 'Keeps your private keys, wallet metadata, and settings completely separate from the application installation folder and safely preserved across ML-PoolOps installer upgrades.',
    recommended: 'Keep default user-profile isolation active and back up your encrypted .mlvault file to offline storage.',
  },

  // ── PC & VPN Protection ──────────────────────────────────────────────────
  pc_resource_guard_ram: {
    title: 'Live PC RAM Memory Gauge',
    whatItIs: 'Shows how much of your Windows 11 PC’s system memory is currently used versus kept free.',
    whyItMatters: 'Running out of RAM can make Windows sluggish or force the Mintlayer node to crash unexpectedly.',
    recommended:
      'Keep live RAM under 85% (green); the guard reserves 25%/20%/15% for Windows depending on your scaling tier and pauses new pool launches if live RAM hits 90% (95% on Unrestricted).',
  },
  pc_resource_guard_cpu: {
    title: 'Live PC CPU Load Gauge',
    whatItIs: 'Shows how hard your processor is working across Windows apps and your local Mintlayer node.',
    whyItMatters: 'Sustained 100% CPU usage causes mouse stutter, loud fans, and slower block validation.',
    recommended: 'Leave Below-Normal Sync Priority enabled so initial blockchain sync never slows down your desktop.',
  },
  pc_resource_guard_ssd: {
    title: 'Live Free SSD Storage Gauge',
    whatItIs: 'Monitors remaining free disk space on the drive storing your Mintlayer blockchain database.',
    whyItMatters: 'Blockchains grow steadily over time—running completely out of disk space can corrupt database files.',
    recommended: 'Keep at least 15 GB free (amber warning triggers below 15 GB; emergency brake engages below 5 GB).',
  },
  pc_hardware_pool_cap: {
    title: 'Tiered Hardware Pool Scaling',
    whatItIs:
      'Calculates your PC’s pool ceiling dynamically from installed RAM and CPU threads across 4 selectable tiers (Conservative, Balanced, High Capacity, or Unrestricted Override up to 250 shared-daemon pools).',
    whyItMatters:
      'All pools share one node-daemon and wallet-rpc-daemon, so dedicated staking PCs can safely scale much higher than a daily-driver PC while still respecting 1s PoS slot timing and live RAM pressure.',
    recommended:
      'Keep Conservative for everyday PCs, switch to Balanced or High Capacity for dedicated staking rigs, and enable 3D Eco Mode above 50 pools.',
  },
  pc_below_normal_priority: {
    title: 'Below-Normal Sync CPU Priority',
    whatItIs: 'Targets Windows Below Normal CPU priority for node-daemon and wallet-rpc-daemon during heavy Initial Block Download (IBD). Live priority is enforced directly when PIDs are managed or by the exported ml-poolops-watchdog.ps1 script; externally launched daemons show Report-Only.',
    whyItMatters: 'Lets you browse or work smoothly without Windows stuttering while your node catches up, while showing honestly whether OS priority is Enforced, Watchdog Script Only, or Report-Only.',
    recommended: 'Keep ON and run local daemons via ml-poolops-watchdog.ps1 if you want automatic Windows Below-Normal priority during IBD.',
  },
  pc_low_disk_brake: {
    title: '5 GB Low-Disk Emergency Brake',
    whatItIs: 'Fail-closed safeguard that blocks new pool creation and raises a high-priority alert if free SSD space on the chain data volume drops below 5 GB, and clears automatically once free space recovers above 5 GB.',
    whyItMatters: 'Prevents new pools from compounding storage pressure before your drive runs out of space. Because blocking new pools alone does not halt node-daemon block writes, pair this with the opt-in < 2 GB Critical Disk Auto-Quiesce guard.',
    recommended: 'Always keep ON (locked ON in Unrestricted tier); if triggered, free disk space so the brake clears automatically above 5 GB.',
  },
  pc_critical_disk_quiesce: {
    title: 'Critical Disk Auto-Quiesce (< 2 GB Free SSD)',
    whatItIs: 'Opt-in last-resort guard that waits for consecutive < 2 GB free-space readings and gracefully invokes staking_stop and node_shutdown via local RPC.',
    whyItMatters: 'Stops blockchain LMDB and wallet SQLite writes before your SSD hits 0 bytes free and corrupts local databases.',
    recommended: 'Enable on unattended staking PCs or smaller SSDs where chain growth could approach full disk capacity.',
  },
  auto_resume_reboot: {
    title: 'Auto-Resume After Windows Update / Reboot',
    whatItIs: 'Registers a per-user Windows login item (HKCU Run) so the packaged desktop app launches minimized to the system tray on interactive Windows 11 sign-in. For automatic local daemon restart at sign-in, also import the optional Task Scheduler logon trigger XML (ml-poolops-task.xml) and ml-poolops-watchdog.ps1.',
    whyItMatters: 'Helps recover your HUD and watchdog after Windows Updates without hiding the fact that Windows requires interactive sign-in and a manual hot-wallet unlock on Live Mainnet.',
    recommended: 'Keep ON in the desktop app and import ml-poolops-task.xml if you want automatic daemon supervision after sign-in.',
  },
  keep_pc_awake: {
    title: 'Keep PC Awake While Staking',
    whatItIs: 'Uses Electron powerSaveBlocker(prevent-app-suspension) inside the desktop app strictly while staking is active (allowing idle sleep when staking is paused). The exported ml-poolops-watchdog.ps1 script independently uses Windows SetThreadExecutionState.',
    whyItMatters: 'Prevents idle Windows 11 sleep from disconnecting your node during active PoS block signing, while not blocking forced Windows Update reboots or critical battery hibernation.',
    recommended: 'Keep ON on desktop staking PCs (your monitor can still sleep to save power while staking remains active).',
  },
  vpn_drop_guard: {
    title: 'VPN Drop Guard (Any VPN)',
    whatItIs: 'Monitors real Windows VPN tunnel adapters, default routes, and node-daemon.exe outbound socket coherence for any VPN (ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, OpenVPN, etc.), while keeping local RPC strictly on 127.0.0.1 loopback.',
    whyItMatters: 'Replaces blind toggles with real VPN adapter, split-tunnel leak, and IPv6/DNS/WebRTC diagnostics, plus opt-in staking pause on VPN drop and an optional elevated Windows Firewall kill-switch script.',
    recommended: 'Keep ON and run Probe VPN Now / Run Leak Check; enable Require VPN for Staking and install ml-poolops-vpn-killswitch.ps1 if you require strict IP leak protection.',
  },
  vpn_network_guard: {
    title: 'Real VPN Tunnel, Split-Tunnel & Leak Guard',
    whatItIs: 'Performs live read-only Windows adapter, routing table, node-daemon socket, kill-switch firewall rule, and IPv6/DNS/DoH/WebRTC leak checks, with opt-in staking auto-pause and manual resume.',
    whyItMatters: 'Detects immediately if your VPN disconnects or if node-daemon.exe bypasses the VPN tunnel over your physical NIC, instead of displaying a static green status.',
    recommended: 'Use Probe VPN Now after changing VPN servers, opt into Require VPN for Staking + Auto-Pause on Drop if IP privacy is mandatory, and install the elevated kill-switch script for OS-level blocking.',
  },
  windows_update_guard: {
    title: 'Windows Update Pending-Reboot & Active Hours Guard',
    whatItIs: 'Reads unprivileged Windows Update registry keys to detect pending OS reboots, current Active Hours, and update pause dates, plus exports an optional elevated Active Hours sync script.',
    whyItMatters: 'An unattended overnight Windows Update reboot leaves Live Mainnet unable to sign blocks until you sign back in and unlock your hot wallet.',
    recommended: 'Check this card periodically and run ml-poolops-active-hours-sync.ps1 as Administrator if you want Windows Active Hours aligned with your Maintenance Window.',
  },
  ups_power_guard: {
    title: 'UPS & Battery Power Guard',
    whatItIs: 'Monitors Windows AC/battery/UPS power state and Electron powerMonitor events (on-battery, suspend, resume, shutdown), with opt-in graceful daemon quiesce below your critical battery percentage.',
    whyItMatters: 'Abrupt power loss during disk writes risks corrupting LMDB blockchain data or wallet SQLite databases; graceful quiesce calls staking_stop and node_shutdown before power runs out.',
    recommended: 'Enable Auto-Quiesce on Critical Battery/UPS (default 15%) on laptops or UPS-backed staking rigs.',
  },
  out_of_band_alerts: {
    title: 'Out-of-Band Critical Alerting (Webhook / Telegram / Discord)',
    whatItIs: 'Sends critical operational alerts (VPN drops, clock drift, low disk, battery loss, pending reboot, exposed RPC sockets) to an HTTPS Webhook, Telegram Bot, or Discord Webhook with DPAPI-sealed secrets.',
    whyItMatters: 'Notifies you away from your PC when an unattended fault threatens PoS staking, while strictly redacting wallet addresses, balances, and seeds and enforcing cooldowns.',
    recommended: 'Configure a private Telegram bot or HTTPS webhook, keep Redact Addresses & Balances ON, and verify delivery with Send Test Alert.',
  },
  hud_security_controls: {
    title: 'HUD Security, Anti-Screen-Capture & Privacy Lock',
    whatItIs: 'Controls Electron setContentProtection (blocking screen capture and Windows Recall), HUD idle auto-lock, automatic lock on Windows Lock Screen (Win+L), and close-to-tray behavior.',
    whyItMatters: 'Hides on-screen balances, seed reveals, and QR codes and clears the clipboard when you step away, while leaving wallet-rpc-daemon active so PoS block signing continues uninterrupted.',
    recommended: 'Keep Anti-Screen-Capture and Lock HUD on Windows Lock Screen ON, and choose a 5–15 minute idle lock timeout.',
  },
  host_exposure_audit: {
    title: 'Host Exposure & Windows Defender Audit',
    whatItIs: 'Read-only Windows inspection verifying zero non-loopback node-daemon/wallet-rpc-daemon RPC listeners, checking active NetworkCategory (Private/Domain vs Public), and checking real Windows Defender chain-folder exclusions.',
    whyItMatters: 'Catches misconfigured RPC exposure immediately, warns when a Public network profile disables Private/Domain firewall rules, and reports Defender exclusion truthfully instead of assuming green.',
    recommended: 'Run Exposure Audit after network changes, VPN setup, or binary upgrades.',
  },
  check_releases_now: {
    title: 'Check Releases & Sync Local Config',
    whatItIs: 'Polls official GitHub Releases for both Mintlayer Core and ML-PoolOps and refreshes local 127.0.0.1 RPC port, cookie, and indexer health.',
    whyItMatters: 'Gives you immediate visibility into compatible Core patches, breaking Core minor/major/hard-fork releases, and new ML-PoolOps installers without altering live disk binaries.',
    recommended: 'Run anytime before upgrading Mintlayer Core or after installing a new binary folder.',
  },
  core_compatibility_range: {
    title: 'Tested Mintlayer Core Compatibility Range',
    whatItIs: 'Shows the exact Mintlayer Core release series validated with this version of ML-PoolOps (v1.5.x: >=1.5.0 <1.6.0).',
    whyItMatters: 'New Core minor, major, or hard-fork releases can change CLI flags, JSON-RPC schemas, or consensus rules. ML-PoolOps blocks scripted auto-swaps outside this tested range so updates cannot silently break staking.',
    recommended: 'Always check github.com/TheFlyingHotDog/ml-poolops/releases for a compatible ML-PoolOps update before upgrading to Core v1.6.0+ or any hard fork.',
  },
  app_github_releases: {
    title: 'ML-PoolOps Community Releases (GitHub + SHA256SUMS)',
    whatItIs: 'Checks TheFlyingHotDog/ml-poolops on GitHub for new Windows Setup installers and published SHA256SUMS.txt checksums.',
    whyItMatters: 'Open-source community builds are not commercially Authenticode-signed, so the desktop auto-updater intentionally fails closed and never silently installs unsigned binaries.',
    recommended: 'Download the latest Setup .exe and SHA256SUMS.txt from GitHub Releases, verify with Get-FileHash -Algorithm SHA256, then run Setup (your user-data stays intact).',
  },
  auto_install_updates: {
    title: 'Scripted Core Patch Updates (v1.5.x Range Only)',
    whatItIs: 'Configures the optional exported Windows script (ml-poolops-autoupdater.ps1) to SHA-256 verify and swap compatible Mintlayer Core patch releases within ML-PoolOps’s tested v1.5.x range.',
    whyItMatters: 'Keeps safe patch updates streamlined when you run the PowerShell script while blocking breaking Core minor, major, and hard-fork releases — and never auto-installing unsigned ML-PoolOps app builds.',
    recommended: 'Before upgrading Mintlayer Core across any new minor, major, or hard-fork release, check github.com/TheFlyingHotDog/ml-poolops/releases for a compatible ML-PoolOps release first.',
  },
  auto_rollback_lock: {
    title: 'Scripted Auto-Rollback Safety Lock',
    whatItIs: 'Configures ml-poolops-autoupdater.ps1 to keep your previous verified Mintlayer Core binary folder intact and revert automatically if a swapped compatible patch fails health checks within 90 seconds.',
    whyItMatters: 'Protects your pools from staying offline after a bad scripted Core patch swap by restoring your last working local binaries automatically.',
    recommended: 'Keep ON when using ml-poolops-autoupdater.ps1; for manual upgrades, retain your previous versioned bin folder until the new release syncs cleanly.',
  },
  utxo_consolidation: {
    title: 'UTXO Management (Mainnet Daemon-Managed vs. Simulation Sandbox)',
    whatItIs: 'On Live Mainnet, wallet-rpc-daemon natively handles coin selection and change outputs. Automated UTXO consolidation controls run exclusively in Simulation Mode to preview how fragmented spendable UTXOs merge while leaving 7,200-block unbonding locks untouched.',
    whyItMatters: 'Gives you an accurate view of tracked unbonding pools on Mainnet without broadcasting unintended consolidation transactions or displaying simulated counts on live balances.',
    recommended: 'Use Simulation Mode to practice consolidation flows; on Live Mainnet, let wallet-rpc-daemon manage UTXOs natively.',
  },
  tax_csv_export: {
    title: '1-Click Tax & Accounting CSV Export',
    whatItIs: 'Downloads a spreadsheet-ready CSV of every harvested reward, Main Wallet sweep, pool creation, and decommission with UTC timestamps, ML amounts, historical USD value at event time, and transaction hashes.',
    whyItMatters: 'Makes tax reporting and accounting effortless without manually hunting through block explorers or reconstructing past ML prices.',
    recommended: 'Export a fresh CSV monthly or at tax year-end for your accountant or portfolio tracker.',
  },
  peer_firewall_readiness: {
    title: 'Peer Count (<4 Warning) & Windows Firewall Verification',
    whatItIs: 'Queries live Mintlayer peers via p2p_get_peer_count and runs an async PowerShell NetFirewall / netsh check verifying the Windows Defender Firewall allow rule for node-daemon.exe on TCP 3031 (flagging block rules or Public network profiles).',
    whyItMatters: 'Dropping below 4 peers slows block propagation, while an enabled Block rule or Public network profile can silently isolate your node.',
    recommended: 'Keep at least 4+ active peers (8–16 typical). Click Refresh Peer & Firewall Check anytime to re-probe live peers and verify your firewall rule honestly.',
  },
  clock_drift_guard: {
    title: 'System Clock Drift Guard (SNTP / w32tm Millisecond Check)',
    whatItIs: 'Measures your Windows PC clock to millisecond precision via RFC 4330 SNTP (UDP 123) with w32tm /stripchart and HTTPS fallbacks on startup, wake-from-sleep, and every ~20 minutes, while checking W32Time service health. Fails closed to Unmeasured / Offline when unreachable.',
    whyItMatters: 'Mintlayer Proof-of-Stake block slots require tight clock accuracy — amber warnings trigger above 500 ms and critical alerts above 1,500 ms before peers reject your signed blocks.',
    recommended: 'Keep Drift Guard ON. If Sync Clock Now requires Windows Administrator elevation, copy and run the displayed elevated w32tm command or click Sync now in Windows Date & Time settings.',
  },
  pool_wallet_registry: {
    title: 'Automatic Pool & Wallet Registry (Masked Keys)',
    whatItIs: 'An orderly local record stored in %LOCALAPPDATA%\\ML-PoolOps\\user-data\\pool-wallet-registry.json tracking every pool’s status, pledge, self-delegation, external delegation, and Cold Decommission Address.',
    whyItMatters: 'Gives you a single crystal-clear audit view of every pool and wallet route while strictly keeping raw private keys hidden and sealed under Windows DPAPI + AES-256-GCM.',
    recommended: 'Review the SIMULATED vs. LIVE wallet-rpc-daemon badge before funding any real Mainnet pool.',
  },
  vault_integrity_check: {
    title: 'Quick Vault Integrity Self-Check',
    whatItIs: 'Runs a 5-point cryptographic verification of your local vault.mlvault file (AES-256-GCM authTag, SHA-256 checksum, Windows DPAPI protection, isolated path, and zero plaintext on disk).',
    whyItMatters: 'Confirms your sealed staking keys are healthy and untampered without ever exposing raw private keys on screen.',
    recommended: 'Run this quick check anytime after a Windows update or before launching a new Mainnet pool.',
  },
  verify_mlvault_bundle: {
    title: 'Verify Exported .mlvault Backup File',
    whatItIs: 'Tests any downloaded .mlvault backup file against your backup passphrase using scrypt + AES-256-GCM to confirm it decrypts cleanly and matches your active vault.',
    whyItMatters: 'Proves your offline USB backup file actually works and wasn’t mistyped or corrupted—without printing your secret words.',
    recommended: 'Test every new .mlvault backup file immediately after downloading it.',
  },
  maintenance_window_panel: {
    title: 'Scheduled Maintenance Window (Allowed Hours)',
    whatItIs: 'Defines the daily local hours (Start Hour to End Hour, 0–23) when routine scripted Core patch restarts (ml-poolops-autoupdater.ps1) and non-urgent update checks are ALLOWED to run. Hours outside this window are held quiet so staking stays undisturbed.',
    whyItMatters: 'Aligns scripted restarts and non-urgent reminders inside your chosen overnight maintenance window (for example 02:00–05:00) while deferring non-urgent interruptions the rest of the day; unsigned ML-PoolOps builds never self-update in the background.',
    recommended: 'Enable window gating with an overnight range (e.g., Start Hour 2, End Hour 5) and optionally run ml-poolops-active-hours-sync.ps1 as Administrator so Windows Update Active Hours stay aligned.',
  },
  maintenance_window_urgent_override: {
    title: 'Allow Urgent Alert Override',
    whatItIs: 'Allows critical security, hard-fork, Core compatibility, VPN drop, or exposed-RPC warnings to notify you immediately even outside your allowed maintenance window — breaking upgrades still require manual review.',
    whyItMatters: 'Ensures an urgent consensus deadline, security alert, or staking interruption is never delayed until the next maintenance window.',
    recommended: 'Leave checked so critical Mintlayer consensus, compatibility, and security alerts appear immediately.',
  },
  windows_toast_test: {
    title: 'Test Windows 11 Native Notification',
    whatItIs: 'Sends a live Windows 11 desktop toast notification through the Electron shell using your app icon.',
    whyItMatters: 'Confirms Windows Focus Assist or notification settings are not silently blocking pool alerts, update notices, or rollback warnings.',
    recommended: 'Click once after installing to confirm notifications appear in your Windows 11 Action Center.',
  },
  mobile_companion_pairing: {
    title: 'Mintlayer AIO Mobile Companion Pairing (Read-Only)',
    whatItIs: 'Starts a scoped, read-only mobile companion listener on your PC with zero restart, showing a live QR code, Home Wi-Fi auto-discovery, and a single-use 6-digit pairing code.',
    whyItMatters: 'Lets you monitor node sync, peers, block production, and instant staking alerts on your Mintlayer AIO Android app without ever exposing your desktop HUD, vault, or private keys over the network.',
    recommended: 'Use Home Wi-Fi for local pairing or pick your Tailscale address chip for secure away-from-home monitoring over cellular. Click Revoke anytime to disconnect all mobile sessions immediately.',
  },

  // ── Tier 3 Advanced / Optional Protections ───────────────────────────────
  pc_thermal_guard: {
    title: 'Thermal & CPU Throttling Guard (Mini-PC / Laptop)',
    whatItIs: 'Opt-in read-only temperature monitor that queries Windows ACPI/WMI CPU and NVMe storage thermal counters against your Warn °C (50–105) and Critical °C (60–115) thresholds. Reports honestly as Requires Elevation / Unverified or No Readable Sensors whenever hardware or Windows permissions block sensor reads.',
    whyItMatters: 'Compact mini-PCs and laptops running 24/7 can silently thermal-throttle or shut down under heavy Initial Block Download or dusty vents, causing missed Mintlayer PoS slots. Note: MSAcpi_ThermalZoneTemperature requires Windows Administrator privileges on some hosts.',
    recommended: 'Enable on laptops or fanless/compact mini-PCs and click Check Sensors Now to confirm your hardware exposes readable temperatures.',
  },
  pc_thermal_auto_eco: {
    title: 'Auto-Engage 3D Eco Mode on Thermal Warning',
    whatItIs: 'Automatically turns on 3D HUD Eco Mode whenever sustained CPU or NVMe temperatures stay above your Warn °C threshold, dropping 3D GPU/CPU rendering load to zero while leaving node-daemon and wallet-rpc-daemon staking uninterrupted.',
    whyItMatters: 'Sheds immediate desktop heat and fan noise without pausing PoS block production or stopping your local daemons.',
    recommended: 'Keep ON whenever Thermal Guard is enabled so heat spikes automatically cut HUD graphics overhead first.',
  },
  vpn_wireguard_telemetry: {
    title: 'Native WireGuard Tunnel Telemetry',
    whatItIs: 'Read-only inspection of local WireGuard interfaces via official Program Files wg.exe show all dump, reporting active interface name, latest peer handshake age (warning if stale > 180s), peer count, and cumulative RX/TX bytes (with public keys truncated to a short prefix).',
    whyItMatters: 'A Windows WireGuard adapter can still appear Up even after a peer stops completing handshakes; tracking handshake freshness catches silent tunnel stalls immediately. Note: wg.exe show requires Windows Administrator privileges when run unprivileged and reports Requires Elevation honestly.',
    recommended: 'Click Probe VPN Now after switching WireGuard endpoints to verify handshake age stays fresh (< 180s).',
  },
  vpn_tailscale_exit_node: {
    title: 'Tailscale Exit-Node Health Telemetry',
    whatItIs: 'Read-only inspection via official Program Files tailscale.exe status --json showing whether an exit node is active, its hostname, online status, and assigned Tailscale 100.x.y.z IPs.',
    whyItMatters: 'Confirms whether your PC is actively routing outbound traffic through your intended Tailscale exit node and warns immediately if that exit node goes offline.',
    recommended: 'Use alongside Mobile Companion Tailscale pairing when routing traffic through a remote exit node.',
  },
  vpn_socks5_proxy: {
    title: 'Opt-In Tor / SOCKS5h Outbound Indexer & Release Proxy',
    whatItIs: 'Routes external HTTPS metadata lookups (Mintlayer indexer queries and GitHub Core/App release checks) through a strictly local loopback SOCKS5h proxy (127.0.0.1 or ::1 — default port 9050 for Tor daemon or 9150 for Tor Browser) with remote DNS resolution (ATYP 0x03). Never touches local 127.0.0.1 node or wallet RPCs.',
    whyItMatters: 'Decouples your residential or VPN IP address from external indexer API queries containing your mpool1… pool IDs and prevents local DNS leaks during metadata lookups.',
    recommended: 'Enable only if you run a local Tor or SOCKS5 daemon, then click Test SOCKS5h Handshake to verify reachability and latency.',
  },
  vpn_socks5_fail_closed: {
    title: 'Fail Closed if SOCKS5h Proxy Is Down',
    whatItIs: 'When enabled (default ON), ML-PoolOps refuses to fall back to direct clearnet HTTPS whenever your local Tor/SOCKS5h proxy is unreachable or stopped.',
    whyItMatters: 'Guarantees your mpool1… pool IDs and release queries can never accidentally leak over your direct ISP connection if Tor restarts or crashes.',
    recommended: 'Keep ON (Recommended) whenever SOCKS5h routing is enabled so privacy never degrades silently.',
  },
  security_wallet_spend_guard: {
    title: 'Out-of-Band Unauthorized Wallet Spend Guard',
    whatItIs: 'Continuously compares your Live Mainnet Account 0 spendable ML balance against ML-PoolOps’s own authorized outbound transactions (pool creations, self-delegations, harvests, and sweeps) using a confirmation-lag poll threshold to ignore transient unbonding or block-confirmation dips.',
    whyItMatters: 'Detects immediately if another process or compromised session spends spendable ML from your hot wallet outside ML-PoolOps, firing a CRITICAL HUD alert and out-of-band notification.',
    recommended: 'Keep monitoring ON with default confirmation lag (2 polls) and alert-only mode unless you explicitly want automatic wallet lock on trip.',
  },
  security_spend_auto_lock: {
    title: 'Auto-Lock Wallet & Stop Staking on Unexpected Spend (Opt-In)',
    whatItIs: 'Optional automatic containment action that calls wallet_lock_private_keys and staking_stop on your local wallet-rpc-daemon if an unexpected spendable balance drop persists past your confirmation lag polls.',
    whyItMatters: 'Alert-only is the safe default so an external manual send you initiated yourself does not unexpectedly pause Mainnet PoS staking. Opt in only if you never spend from Account 0 outside ML-PoolOps and prefer immediate emergency lockout.',
    recommended: 'Leave OFF (Alert-Only) if you sometimes use wallet-cli directly; turn ON only for strictly hands-off dedicated staking boxes.',
  },
  security_ransomware_canary: {
    title: 'Ransomware Canary Guard (Isolated user-data Sentinel)',
    whatItIs: 'Maintains a SHA-256 verified sentinel file (.ml-poolops-canary.json) inside your private %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ directory and periodically checks both its cryptographic integrity and top-level user-data filenames for known ransomware extensions (.locked, .encrypted, .crypt, etc.).',
    whyItMatters: 'Provides an early local tripwire if ransomware or destructive malware begins encrypting or deleting files inside your wallet and vault user-data folder.',
    recommended: 'Keep ON (alert-only by default). Only click Reinitialize Canary after confirming your PC is clean if a trip ever occurs.',
  },
  security_canary_auto_lock: {
    title: 'Auto-Lock Wallet & Stop Staking on Canary Trip (Opt-In)',
    whatItIs: 'Optional emergency containment switch that automatically invokes wallet_lock_private_keys and staking_stop if the ransomware canary is tampered with, deleted, or suspicious encrypted extensions appear in user-data.',
    whyItMatters: 'Alert-only is the default so accidental manual file edits do not halt Live Mainnet staking. Enabling this immediately locks hot wallet private keys in memory if ransomware activity hits user-data.',
    recommended: 'Enable on unattended dedicated staking PCs where no external tools ever modify %LOCALAPPDATA%\\ML-PoolOps\\user-data\\.',
  },

  // ── Tier 2 Hardware, Runtime Integrity & Backup Hygiene ──────────────────
  pc_ssd_smart_forecast: {
    title: 'SSD / NVMe SMART Health & Chain-Data Growth Forecast',
    whatItIs: 'Tracks daily Mintlayer chain-data directory growth to forecast days until the 15 GB warning and 5 GB emergency brake, scans for oversized *.log files, and runs a read-only Windows Get-PhysicalDisk / Get-StorageReliabilityCounter SMART probe for drive wear %, temperature, and uncorrected errors.',
    whyItMatters: '24/7 blockchain databases write continuously to SSDs. Catching rising NVMe wear, uncorrected read/write errors, bloated logs, or shrinking disk runway weeks early prevents surprise storage exhaustion or LMDB/SQLite corruption. Reports Requires Elevation / Unverified or Unsupported honestly when Windows restricts SMART counters — never false green.',
    recommended: 'Keep enabled with default thresholds (85% wear warn, 30-day brake forecast, 250 MB log bloat) and click Check SMART & Growth Now periodically.',
  },
  security_binary_integrity: {
    title: 'Continuous Runtime Binary Integrity Verification (Post-Install Defense)',
    whatItIs: 'Computes live SHA-256 hashes of node-daemon.exe, wallet-rpc-daemon.exe, and ml-poolops-watchdog.ps1, verifies running daemon executable paths, and compares them against a Windows DPAPI-sealed baseline manifest stored in isolated user-data.',
    whyItMatters: 'Verifying checksums once at download time does not stop post-install tampering or trojanized binary swaps later. Continuous verification catches unexpected binary modifications immediately and alerts you before you sign blocks or unlock keys.',
    recommended: 'After verifying your official Mintlayer Core binaries against SHA256SUMS, click Baseline Current Binaries to seal their hashes, and re-baseline only after intentional verified upgrades.',
  },
  security_binary_preop_gate: {
    title: 'Fail-Closed Pre-Op Gate (Block Sensitive Ops on Mismatch)',
    whatItIs: 'Enforces a fail-closed security gate directly inside ML-PoolOps that automatically blocks hot-wallet unlock, Mainnet pool creation, and signed transaction broadcast whenever any baselined binary fails SHA-256 or running-process verification.',
    whyItMatters: 'Prevents you from accidentally unlocking private keys or broadcasting funds through a silently modified or substituted daemon binary while an integrity mismatch is unresolved.',
    recommended: 'Keep ON (Recommended) on Live Mainnet; only re-baseline after confirming an intentional verified Core or watchdog upgrade.',
  },
  vault_backup_drift: {
    title: 'Backup Drift Detection (Pool Count & Cold Address Parity)',
    whatItIs: 'Records non-secret metadata each time you export an encrypted .mlvault backup (export timestamp, pool count, and a hash of your Cold Decommission address) and compares it continuously against your current fleet.',
    whyItMatters: 'Launching new pools or updating your Cold Decommission Vault address makes older backups stale. Drift detection reminds you immediately when a fresh offline .mlvault export is needed, and only displays Up to Date when a recorded export matches your current state.',
    recommended: 'Whenever Backup Drift appears, export a fresh encrypted .mlvault bundle to offline media and run Quick .mlvault Backup Verification Check.',
  },
  vault_cloud_sync_warning: {
    title: 'Cloud-Sync & Downloads Backup Exposure Warning',
    whatItIs: 'Read-only hygiene scanner that checks common synced or shared Windows user folders (OneDrive/Documents, Desktop, and Downloads) for lingering .mlvault backups or recovery text files, reporting filenames and folder categories only.',
    whyItMatters: 'Leaving a recovery phrase sheet or .mlvault bundle in Downloads, Desktop, or OneDrive exposes sensitive backup artifacts to cloud sync and other local software. Catching forgotten copies keeps your backups strictly offline.',
    recommended: 'Keep ON; if any exposed file is listed, move it to offline encrypted USB or printed paper storage and delete the copy from Downloads/Desktop/OneDrive immediately.',
  },
  vault_config_snapshots: {
    title: 'Scheduled Vault Integrity Checks & Encrypted Local Config Snapshots',
    whatItIs: 'Automates weekly 5-point cryptographic self-checks of your local vault file and maintains a rotated set of Windows DPAPI-sealed configuration snapshots inside %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ (strictly excluding raw mnemonic phrases).',
    whyItMatters: 'Detects silent disk bit-rot or vault file tampering proactively and lets you recover pool policies, thresholds, and protection preferences cleanly without storing plaintext configuration copies.',
    recommended: 'Keep Weekly Vault Integrity Check and Encrypted Local Config Snapshots ON, and click Save Encrypted Config Snapshot Now after major strategy or protection changes.',
  },
} as const satisfies Record<string, HoverHelpEntry>;

export type HoverHelpKey = keyof typeof HOVER_HELP_CATALOG;
