import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCurrentFuseWire, FuseVersion, FuseV1Options } from '@electron/fuses';
import {
  ELECTRON_SECURITY_FUSES,
  verifyPackagedServerDigestInBundle,
} from './apply-electron-fuses.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const FUSE_DISABLE = 48; // ASCII '0'
const FUSE_ENABLE = 49; // ASCII '1'

const appOutDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(repoRoot, 'release', 'win-unpacked');
const exePath = path.join(appOutDir, 'ML-PoolOps.exe');

assert.ok(fs.existsSync(exePath), `Packaged Electron binary not found at ${exePath}`);

const wire = await getCurrentFuseWire(exePath);
assert.equal(
  String(wire.version),
  String(FuseVersion.V1),
  `Expected Electron FuseVersion.V1, got ${wire.version}`
);

const expectedOptions = [
  ['RunAsNode', FuseV1Options.RunAsNode, ELECTRON_SECURITY_FUSES[FuseV1Options.RunAsNode]],
  ['EnableCookieEncryption', FuseV1Options.EnableCookieEncryption, ELECTRON_SECURITY_FUSES[FuseV1Options.EnableCookieEncryption]],
  ['EnableNodeOptionsEnvironmentVariable', FuseV1Options.EnableNodeOptionsEnvironmentVariable, ELECTRON_SECURITY_FUSES[FuseV1Options.EnableNodeOptionsEnvironmentVariable]],
  ['EnableNodeCliInspectArguments', FuseV1Options.EnableNodeCliInspectArguments, ELECTRON_SECURITY_FUSES[FuseV1Options.EnableNodeCliInspectArguments]],
  ['EnableEmbeddedAsarIntegrityValidation', FuseV1Options.EnableEmbeddedAsarIntegrityValidation, ELECTRON_SECURITY_FUSES[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]],
  ['OnlyLoadAppFromAsar', FuseV1Options.OnlyLoadAppFromAsar, ELECTRON_SECURITY_FUSES[FuseV1Options.OnlyLoadAppFromAsar]],
];

for (const [name, optionIdx, expectedBool] of expectedOptions) {
  const expectedByte = expectedBool ? FUSE_ENABLE : FUSE_DISABLE;
  assert.equal(
    wire[optionIdx],
    expectedByte,
    `Fuse ${name} mismatch in ${exePath}: expected ${expectedBool} (${expectedByte}), got ${wire[optionIdx]}`
  );
}

// Require packaged resources/app.asar (never trust a loose workspace bundle) and verify
// that dist-electron/main.cjs inside app.asar embeds the unpacked dist-server/server.mjs SHA-256.
const asarPath = path.join(appOutDir, 'resources', 'app.asar');
assert.ok(fs.existsSync(asarPath), `Packaged ASAR archive not found at ${asarPath}`);
const { unpackedSha, mainBundleLabel } = verifyPackagedServerDigestInBundle(appOutDir);

console.log(
  `[PASS] Verified all 6 @electron/fuses on ${exePath} and embedded unpacked server.mjs SHA-256 (${unpackedSha.slice(0, 16)}…) inside ${mainBundleLabel}.`
);
