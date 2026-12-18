import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const minify = args.has('--minify') || !args.has('--no-minify');
const requireServerHash =
  args.has('--require-server-hash') || process.env.ML_REQUIRE_SERVER_HASH === '1';

const serverBundlePath = path.join(repoRoot, 'dist-server', 'server.mjs');
let expectedServerSha256 = '';

if (fs.existsSync(serverBundlePath)) {
  expectedServerSha256 = crypto
    .createHash('sha256')
    .update(fs.readFileSync(serverBundlePath))
    .digest('hex')
    .toLowerCase();
} else if (requireServerHash) {
  console.error(
    `[ML-PoolOps] Fatal: cannot embed unpacked server SHA-256 because "${serverBundlePath}" does not exist. Run "npm run build:server" first.`
  );
  process.exit(1);
}

await esbuild.build({
  entryPoints: [
    path.join(repoRoot, 'electron', 'main.ts'),
    path.join(repoRoot, 'electron', 'preload.ts'),
  ],
  bundle: true,
  minify,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outdir: path.join(repoRoot, 'dist-electron'),
  outExtension: { '.js': '.cjs' },
  external: ['electron'],
  define: {
    __ML_EXPECTED_SERVER_SHA256__: JSON.stringify(expectedServerSha256),
  },
});

if (expectedServerSha256) {
  console.log(
    `[ML-PoolOps] Built dist-electron bundles with embedded dist-server/server.mjs SHA-256: ${expectedServerSha256}`
  );
} else {
  console.log(
    '[ML-PoolOps] Built dist-electron bundles (dev mode: dist-server/server.mjs not present yet).'
  );
}
