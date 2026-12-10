import { HelpCircle } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export const NOVICE_GLOSSARY: Record<string, { title: string; body: string }> = {
  effective_balance: {
    title: 'Effective Balance (600,000 ML Cap)',
    body: 'Mintlayer caps each pool’s reward-earning power at 600,000 ML. Any stake above 600,000 ML still splits the same reward pie, which lowers percentage yield for everyone in the pool.',
  },
  margin_ratio: {
    title: 'Margin Ratio (%)',
    body: 'The percentage fee the pool operator takes from block rewards after Cost per Block is deducted. Margin Ratio is permanently fixed when the pool is created — changing it requires decommissioning and creating a new pool.',
  },
  cost_per_block: {
    title: 'Cost per Block (ML)',
    body: 'A fixed ML amount paid to the pool operator every time the pool signs a block, before delegator rewards are split. Like Margin Ratio, it cannot be edited after pool creation.',
  },
  oversaturation: {
    title: 'Oversaturation & Hold Timer',
    body: 'When total pool stake crosses your threshold (e.g. 100% or 105% of 600,000 ML), yield starts diluting. Your Hold Timer waits (1 Day to Indefinite) to see if delegators leave before preparing a Cold Decommission request for your offline signature.',
  },
  self_delegation: {
    title: 'Self-Delegation Slot (>= 1 ML vs 0 ML)',
    body: 'Rewards earned on your 40,000+ ML pool pledge compound inside the pool and can only be withdrawn by decommissioning. Adding a >= 1 ML self-delegation slot lets Autopilot harvest rewards to your Main Wallet regularly while the pool stays online.',
  },
  cold_decommission: {
    title: 'Cold Decommission Address (mtc1...)',
    body: 'An external hardware or cold wallet address registered at pool creation. Its private key never touches this PC. Whenever a pool is decommissioned, the 40,000+ ML pledge routes straight to this cold address.',
  },
  unbonding_lock: {
    title: '7,200-Block Unbonding Lock (~10 Days)',
    body: 'Mintlayer enforces a 7,200-block (~10-day) security maturity period after you permanently decommission a pool. Your ML is safe and unlocks automatically once the countdown reaches 0.',
  },
  maintenance_pause: {
    title: 'Maintenance Pause (No Lockup)',
    body: 'Temporarily stops block signing (staking_stop) for PC maintenance or updates without destroying the pool. There is zero 10-day lockup and you can resume in one click.',
  },
  loopback_127: {
    title: '127.0.0.1 Loopback Binding',
    body: 'Keeps communication between this HUD, wallet-rpc-daemon, and node-daemon strictly inside your PC so any Windows 11 VPN kill switch (ExpressVPN, NordVPN, Proton VPN, Surfshark, Mullvad, WireGuard, etc.) never blocks your local app.',
  },
  sha256_staging: {
    title: 'Simulation SHA-256 Verification Sandbox',
    body: 'Simulation-only test tool that hashes a small synthetic payload (<= 256 KB) in local staging to prove tampered files are rejected. It never installs or replaces live Mintlayer Core binaries or ML-PoolOps app files.',
  },
  maintenance_window: {
    title: 'Scheduled Maintenance Window',
    body: 'Sets daily local quiet hours (0–23) for non-urgent update reminders and optional ml-poolops-autoupdater.ps1 compatible Core patch swaps. Community ML-PoolOps builds and breaking Core upgrades always require manual review.',
  },
  windows_toast: {
    title: 'Windows 11 Desktop Notification',
    body: 'Sends a native Windows 11 toast alert from the Electron app so you can confirm Focus Assist is not hiding pool, hard-fork, or release warnings.',
  },
};

interface NoviceTermProps {
  termKey: keyof typeof NOVICE_GLOSSARY;
  label: string;
  noviceMode: boolean;
  className?: string;
}

export function NoviceTerm({ termKey, label, noviceMode, className = '' }: NoviceTermProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const entry = NOVICE_GLOSSARY[termKey];

  useLayoutEffect(() => {
    if (!open || !btnRef.current || !tipRef.current) return;
    const anchor = btnRef.current.getBoundingClientRect();
    const tip = tipRef.current.getBoundingClientRect();
    const margin = 12;
    const gap = 8;
    let top = anchor.top - tip.height - gap;
    if (top < margin) {
      top = Math.min(window.innerHeight - tip.height - margin, anchor.bottom + gap);
    }
    let left = anchor.left + anchor.width / 2 - tip.width / 2;
    left = Math.max(margin, Math.min(window.innerWidth - tip.width - margin, left));
    setCoords({ left, top });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  if (!noviceMode || !entry) {
    return <span className={className}>{label}</span>;
  }

  return (
    <span data-novice-term="true" className={`relative inline-flex items-center gap-1 ${className}`}>
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        className="inline-flex items-center gap-1 border-b border-dashed border-sky-400/60 text-left text-inherit hover:text-sky-300 focus-visible:outline-2 focus-visible:outline-sky-400"
      >
        <span>{label}</span>
        <HelpCircle className="h-3.5 w-3.5 shrink-0 text-sky-400" aria-hidden="true" />
      </button>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
            className="pointer-events-none fixed z-[10000] w-72 max-w-[calc(100vw-1.5rem)] rounded-lg border border-slate-700 bg-[#0f172a] p-3 text-xs leading-relaxed font-normal text-slate-200 shadow-2xl"
          >
            <span className="mb-1 block font-semibold text-sky-300">{entry.title}</span>
            <span>{entry.body}</span>
          </div>,
          document.body
        )}
    </span>
  );
}
