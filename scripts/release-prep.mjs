import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const VERIFICATION_SCRIPTS = [
  'scripts/verify-core-v150-compat.ts',
  'scripts/verify-wave1-companion-security.ts',
  'scripts/verify-wave1-orchestrator.ts',
  'scripts/verify-wave2-electron-hardening.ts',
  'scripts/verify-wave3-hardening.ts',
  'scripts/verify-wave3-ui-electron.ts',
  'scripts/verify-security-audit.ts',
  'scripts/verify-bug-audit.ts',
  'scripts/verify-streamlined-features.ts',
  'scripts/verify-daemon-manager.ts',
  'scripts/verify-audit-fixes.ts',
  'scripts/verify-app-update-notice.ts',
  'scripts/verify-clock-drift-guard.ts',
  'scripts/verify-passphrase-security.ts',
  'scripts/verify-unbonding-countdown.ts',
  'scripts/verify-daemon-isolation-and-indexer.ts',
  'scripts/verify-overview-clarity.ts',
  'scripts/verify-autofill-and-topup.ts',
  'scripts/verify-self-delegation-unstake.ts',
  'scripts/verify-auto-launch.ts',
  'scripts/verify-collapsible-and-compact-pools.ts',
  'scripts/verify-rewards-blocks-accuracy.ts',
  'scripts/verify-auto-trim-excess.ts',
];

function runStep(label, command, args) {
  console.log(`\n=== ${label} ===`);
  const res = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 'unknown'}`);
  }
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function main() {
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = String(pkg.version || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid package.json version: "${version}"`);
  }

  console.log(`Preparing ML-PoolOps v${version} release artifacts...`);

  runStep('TypeScript Type-Check (tsc --noEmit)', 'npx', ['tsc', '--noEmit']);
  runStep('Pre-Dist Bundles (icons, server, electron)', 'npm', ['run', 'predist:win']);
  runStep('Production Frontend Build (vite build)', 'npm', ['run', 'build']);

  for (const script of VERIFICATION_SCRIPTS) {
    runStep(`Verify ${script}`, 'npx', ['tsx', script]);
  }

  runStep('Package Windows NSIS Installer (electron-builder)', 'npx', [
    'electron-builder',
    '--win',
    '--config',
    'electron-builder.yml',
  ]);

  runStep('Verify Packaged 6 @electron/fuses & ASAR-Embedded Server SHA-256', 'node', [
    'scripts/verify-packaged-fuses.mjs',
    'release/win-unpacked',
  ]);

  const installerName = `ML-PoolOps-Setup-${version}-x64.exe`;
  const installerPath = path.join(repoRoot, 'release', installerName);
  if (!fs.existsSync(installerPath)) {
    throw new Error(`Expected installer not found at ${installerPath}`);
  }

  const sha256 = await computeFileSha256(installerPath);
  const checksumLine = `${sha256}  ${installerName}\n`;
  const checksumPath = path.join(repoRoot, 'release', 'SHA256SUMS.txt');
  fs.writeFileSync(checksumPath, checksumLine, 'utf8');

  console.log('\n==================================================================');
  console.log(`  ML-PoolOps v${version} Release Prep Complete`);
  console.log('==================================================================');
  console.log(`  Installer:  release/${installerName}`);
  console.log(`  Checksums:  release/SHA256SUMS.txt`);
  console.log(`  SHA-256:    ${sha256}`);
  console.log('');
}

main().catch((err) => {
  console.error('\n[FAIL] release:prep failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
