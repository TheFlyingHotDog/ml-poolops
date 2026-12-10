import fs from 'node:fs';
import path from 'node:path';

function findDashboardFile(rootDir) {
  const candidates = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'server') continue;
        walk(full);
      } else if (/\.(tsx|jsx)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (text.includes('/api/updates') || text.includes('fullStackUpdate') || text.includes('Updates')) {
          candidates.push(full);
        }
      }
    }
  }
  walk(path.join(rootDir, 'src'));
  const preferred = candidates.find((f) => /update/i.test(path.basename(f)));
  return preferred || candidates[0] || '';
}

const targetFile = findDashboardFile(process.cwd());
if (!targetFile) {
  throw new Error('Could not locate a React UI file under src/ to attach the component status cards.');
}

let src = fs.readFileSync(targetFile, 'utf8');

if (!src.includes('interface PlainEnglishComponentCard')) {
  const stateBlock = `interface PlainEnglishComponentCard {
  id: string;
  friendlyName: string;
  currentVersion: string;
  latestVersion: string;
  status: string;
  requiresRestart: boolean;
  plainEnglishNotice: string;
}

function formatFriendlyUpdateBadge(status: string): string {
  switch (status) {
    case 'up_to_date':
      return 'Up to Date';
    case 'waiting_for_safe_window':
      return 'Waiting for Safe Moment';
    case 'ready_to_apply':
      return 'Ready to Apply';
    case 'applied':
      return 'Updated Safely';
    case 'blocked_safety_check':
      return 'Safety Check Paused';
    case 'rolled_back':
      return 'Restored Safely';
    default:
      return 'Checked & Ready';
  }
}

function ComponentUpdateCardsSection() {
  const [cards, setCards] = React.useState<PlainEnglishComponentCard[]>([]);

  React.useEffect(() => {
    let active = true;
    const loadCards = async () => {
      try {
        const res = await fetch('/api/updates/components');
        if (!res.ok) return;
        const data = await res.json();
        if (active && data?.ok && Array.isArray(data.components)) {
          setCards(data.components);
        }
      } catch {
        // Non-fatal while server starts up
      }
    };
    void loadCards();
    const timer = window.setInterval(() => {
      void loadCards();
    }, 10_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  if (cards.length === 0) return null;

  return (
    <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
      {cards.map((card) => (
        <div
          key={card.id}
          className="rounded-xl border border-slate-700/70 bg-slate-900/60 p-4 shadow-sm"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-semibold text-slate-100">{card.friendlyName}</h4>
            <span className="rounded-full bg-slate-800 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
              {formatFriendlyUpdateBadge(card.status)}
            </span>
          </div>
          <p className="mt-1.5 text-xs text-slate-300 leading-relaxed">
            {card.plainEnglishNotice}
          </p>
          <div className="mt-2.5 flex items-center justify-between text-[11px] text-slate-400">
            <span>Current: {card.currentVersion}</span>
            <span>{card.requiresRestart ? 'Applies cleanly on restart' : 'Applies automatically'}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
`;

  if (!src.includes("import React")) {
    src = `import React from 'react';\n${src}`;
  }

  const lastExportIdx = src.lastIndexOf('export ');
  if (lastExportIdx === -1) {
    src = `${src}\n${stateBlock}`;
  } else {
    src = `${src.slice(0, lastExportIdx)}${stateBlock}\n${src.slice(lastExportIdx)}`;
  }

  const returnMatch = src.match(/\n(\s*)return\s*\(\s*\n(\s*)<([A-Za-z0-9_]+)/);
  if (returnMatch) {
    const indent = returnMatch[2];
    const lastClosingDiv = src.lastIndexOf('</div>');
    if (lastClosingDiv !== -1) {
      src = `${src.slice(0, lastClosingDiv)}\n${indent}<ComponentUpdateCardsSection />\n${src.slice(lastClosingDiv)}`;
    }
  }
}

fs.writeFileSync(targetFile, src, 'utf8');
console.log(`Updated ${path.relative(process.cwd(), targetFile)} with ComponentUpdateCardsSection`);
