import { build } from 'esbuild';

/**
 * Bundles server.ts and all production runtime dependencies (dotenv, express, etc.)
 * into a self-contained dist-server/server.mjs artifact so packaged Electron builds
 * launching via ELECTRON_RUN_AS_NODE=1 from app.asar.unpacked never fail with
 * ERR_MODULE_NOT_FOUND for node_modules inside app.asar.
 *
 * Only dev-only modules (vite, esbuild, fsevents) stay external and are never imported
 * when NODE_ENV=production.
 */
await build({
  entryPoints: ['server.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist-server/server.mjs',
  external: ['vite', 'esbuild', 'fsevents'],
  banner: {
    js: "import { createRequire as __mlCreateRequire } from 'module'; const require = __mlCreateRequire(import.meta.url);",
  },
});

console.log('Bundled self-contained server to dist-server/server.mjs');
