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
    whyItMatters: 'Lets you test pool creation, reward strategies, oversaturation timers, and safety drills with zero risk to live ML.',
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
  privacy_shareability_check: {
    title: 'Verify Clean Shareable Package (Privacy Scan)',
    whatItIs: 'Scans the entire application folder to confirm zero .mlvault key files, zero .env secrets, zero wallet DBs/cookies, and zero personal mtc1... addresses exist inside.',
    whyItMatters: 'Gives you instant peace of mind before zipping the project folder or sharing the Windows 11 installer with friends or community members.',
    recommended: 'Run this quick check right before sharing the app folder or building a distributable Windows installer.',
  },
  local_appdata_isolation: {
    title: 'Isolated %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ Storage',
    whatItIs: 'Stores all personal wallet addresses, encrypted .mlvault keys, local RPC cookies, and pool logs inside your private Windows user profile—strictly outside the app folder.',
    whyItMatters: 'Because personal data never lives in the install or source directory, sharing the app or installer can never expose your keys, balances, or addresses.',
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
    whatItIs: 'Automatically lowers the Windows CPU priority of node-daemon during heavy initial blockchain syncing.',
    whyItMatters: 'Lets you browse, work, or stream smoothly without Windows stuttering while your node catches up.',
    recommended: 'Keep ON—staking performance stays unaffected while your PC feels noticeably snappier.',
  },
  pc_low_disk_brake: {
    title: '5 GB Low-Disk Emergency Brake',
    whatItIs: 'Automatically pauses syncing and new pool creation if free SSD space drops below 5 GB.',
    whyItMatters: 'Prevents Windows crashes and blockchain database corruption before your drive hits 0 bytes free.',
    recommended: 'Always keep ON; if triggered, free up disk space and click Resume once space is back above 15 GB.',
  },
  auto_resume_reboot: {
    title: 'Auto-Resume After Windows Update / Reboot',
    whatItIs: 'Launches ML-PoolOps in the system tray on Windows sign-in and configures the watchdog boot task so your local node reconnects automatically.',
    whyItMatters: 'Prevents overnight Windows Updates from leaving your node offline while you are away from your PC.',
    recommended: 'Keep ON for 24/7 uptime. On Live Mainnet, remember to unlock your hot wallet once after a PC reboot so block signing resumes.',
  },
  keep_pc_awake: {
    title: 'Keep PC Awake While Staking',
    whatItIs: 'Prevents Windows 11 from entering Sleep or Hibernation mode while pools are actively staking.',
    whyItMatters: 'If your PC goes to sleep, your local node disconnects from Mintlayer and misses every block reward.',
    recommended: 'Keep ON on desktop PCs (your monitor can still turn off to save power while staking stays live).',
  },
  vpn_drop_guard: {
    title: 'VPN Drop Guard (Any VPN)',
    whatItIs: 'Works seamlessly with any Windows 11 VPN (ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, OpenVPN, etc.) or split-tunnel setup—keeping local RPC strictly on 127.0.0.1 loopback and automatically re-seeding Mintlayer peers after tunnel reconnects.',
    whyItMatters: 'Prevents VPN kill switches or server hops from severing communication between this HUD and your local node/wallet daemons, and recovers peer connections automatically.',
    recommended: 'Keep ON whether you use any VPN client or a direct connection; 127.0.0.1 loopback routing and peer re-seeding protect uptime without requiring any specific VPN brand.',
  },
  expressvpn_drop_guard: {
    title: 'VPN Drop Guard (Any VPN)',
    whatItIs: 'Works seamlessly with any Windows 11 VPN (ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, OpenVPN, etc.) or split-tunnel setup—keeping local RPC strictly on 127.0.0.1 loopback and automatically re-seeding Mintlayer peers after tunnel reconnects.',
    whyItMatters: 'Prevents VPN kill switches or server hops from severing communication between this HUD and your local node/wallet daemons, and recovers peer connections automatically.',
    recommended: 'Keep ON whether you use any VPN client or a direct connection; 127.0.0.1 loopback routing and peer re-seeding protect uptime without requiring any specific VPN brand.',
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
    title: 'Background UTXO Consolidation (7,200-Block Safe)',
    whatItIs: 'Automatically combines lots of small Staging Vault reward deposits into one clean spendable balance during quiet, low-fee windows.',
    whyItMatters: 'Prevents new 40,000+ ML pool creation transactions from failing due to too many tiny fragmented inputs, while strictly leaving 7,200-block unbonding locks untouched.',
    recommended: 'Keep Auto-Consolidate ON so your Staging Vault is always ready for instant one-transaction pool launches.',
  },
  tax_csv_export: {
    title: '1-Click Tax & Accounting CSV Export',
    whatItIs: 'Downloads a spreadsheet-ready CSV of every harvested reward, Main Wallet sweep, pool creation, and decommission with UTC timestamps, ML amounts, historical USD value at event time, and transaction hashes.',
    whyItMatters: 'Makes tax reporting and accounting effortless without manually hunting through block explorers or reconstructing past ML prices.',
    recommended: 'Export a fresh CSV monthly or at tax year-end for your accountant or portfolio tracker.',
  },
  peer_firewall_readiness: {
    title: 'Peer Count (<4 Warning) & Windows Firewall Rule',
    whatItIs: 'Tracks live Mintlayer network peers and confirms the Windows 11 installer registered a clean Windows Defender Firewall allow rule for node-daemon.exe on TCP port 3031.',
    whyItMatters: 'Dropping below 4 peers slows down block propagation and can cause missed staking rewards or stale chain state.',
    recommended: 'Keep at least 4+ active peers (8–16 typical). If peers drop below 4, click Verify Firewall & Peers or check your VPN split-tunneling settings.',
  },
  clock_drift_guard: {
    title: 'System Clock Drift Guard (Startup + Every 6 Hours)',
    whatItIs: 'Measures your Windows PC clock against network time on startup and every 6 hours, reporting a warning if drift exceeds the 2-second threshold and requesting a Windows Time sync when permitted.',
    whyItMatters: 'Mintlayer Proof-of-Stake block slots require tight clock accuracy—if your PC clock drifts by more than 2 seconds, your signed blocks can be rejected by peers.',
    recommended: 'Keep Drift Guard ON to catch clock skew early. If a warning appears and automatic sync cannot adjust the OS clock without Windows Administrator privileges, click "Sync now" in Windows Date & Time settings.',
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
  smoke_test_runner: {
    title: '1-Click Automated Pre-Flight & Smoke-Test Runner',
    whatItIs: 'Runs all 8 end-to-end safety, privacy, vault integrity, failover, update rollback, safeguard, and Mainnet readiness checks automatically in Simulation Mode and restores clean defaults afterward.',
    whyItMatters: 'Replaces tedious manual drill clicking with a repeatable, timed verification checklist—and refuses to run in Live Mainnet mode so live staking funds are never disturbed.',
    recommended: 'Run this checklist after any update or before switching from Simulation Mode to Live Mainnet.',
  },
  stage_verify_panel: {
    title: 'Simulation Sandbox: Test SHA-256 Artifact Verification',
    whatItIs: 'A Simulation-Mode-only test panel that writes a small synthetic payload (<= 256 KB) into your local staging folder and checks its SHA-256 fingerprint — it never installs or alters real Mintlayer Core binaries or ML-PoolOps app files.',
    whyItMatters: 'Lets you verify that corrupted or mismatched payloads are rejected and deleted before touching anything live.',
    recommended: 'Use in Simulation Mode to test SHA-256 pass/fail handling; hidden automatically in Live Mainnet.',
  },
  stage_compute_sha256: {
    title: 'Compute SHA-256 from Test Payload',
    whatItIs: 'Calculates the 64-character SHA-256 hex checksum of the current synthetic test payload right inside your browser.',
    whyItMatters: 'Lets you quickly generate a matching checksum for a passing sandbox test, or alter one character afterward to test mismatch rejection.',
    recommended: 'Click once to populate a matching checksum during Simulation testing.',
  },
  stage_verify_submit: {
    title: 'Run Simulation SHA-256 Test',
    whatItIs: 'Submits the test component, version, synthetic payload, and expected SHA-256 checksum to the local Simulation verifier (disabled on Live Mainnet).',
    whyItMatters: 'Confirms matching hashes pass verification and mismatched hashes are immediately rejected and deleted without touching real binaries.',
  },
  maintenance_window_panel: {
    title: 'Scheduled Maintenance Window',
    whatItIs: 'Sets daily quiet hours (0–23 local time) honored by non-urgent in-app update reminders and optional ml-poolops-autoupdater.ps1 compatible Core patch swaps.',
    whyItMatters: 'Keeps routine scripted Core patch restarts and non-urgent update reminders inside your preferred overnight window; unsigned ML-PoolOps builds never self-update in the background.',
    recommended: 'Enable quiet-hour gating (for example, 02:00 to 05:00) if you schedule ml-poolops-autoupdater.ps1 on Live Mainnet.',
  },
  maintenance_window_urgent_override: {
    title: 'Allow Urgent Alert Override',
    whatItIs: 'Allows critical security, hard-fork, or Core compatibility warnings to notify you immediately even outside quiet hours — breaking upgrades still require manual review.',
    whyItMatters: 'Ensures an urgent consensus deadline or compatibility alert is never delayed waiting for overnight quiet hours.',
    recommended: 'Leave checked so critical Mintlayer consensus and ML-PoolOps compatibility alerts appear immediately.',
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
} as const satisfies Record<string, HoverHelpEntry>;

export type HoverHelpKey = keyof typeof HOVER_HELP_CATALOG;
