import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import asar from '@electron/asar';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

/**
 * Security fuses flipped on the packaged Electron binary before code signing & NSIS packaging.
 *
 * Security invariants enforced:
 *  - RunAsNode: false -> prevents local malware from invoking ML-PoolOps.exe with ELECTRON_RUN_AS_NODE=1
 *    to inherit its firewall allow rules (TCP 3001-3029 / UDP 41235). Embedded backend uses utilityProcess.fork().
 *  - EnableNodeOptionsEnvironmentVariable: false -> blocks NODE_OPTIONS preloads/injection.
 *  - EnableNodeCliInspectArguments: false -> blocks --inspect / --inspect-brk debugging flags.
 *  - OnlyLoadAppFromAsar: true -> prevents loading loose files from resources/app outside app.asar.
 *  - EnableEmbeddedAsarIntegrityValidation: true -> validates app.asar header hash embedded in PE resources.
 *  - EnableCookieEncryption: true -> encrypts Chromium cookie store using OS keystore.
 */
export const ELECTRON_SECURITY_FUSES = Object.freeze({
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: true,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
});

export function resolvePackagedElectronBinaryPath(context) {
  const appOutDir = String(context?.appOutDir || '').trim();
  if (!appOutDir) {
    throw new Error('afterPack context is missing appOutDir.');
  }
  const platform = String(context?.electronPlatformName || process.platform);
  const productFilename = String(
    context?.packager?.appInfo?.productFilename || 'ML-PoolOps'
  ).trim();

  if (platform === 'win32') {
    return path.join(appOutDir, `${productFilename}.exe`);
  }
  if (platform === 'darwin' || platform === 'mas') {
    return path.join(appOutDir, `${productFilename}.app`);
  }
  const linuxExecName = String(
    context?.packager?.executableName || productFilename
  ).trim();
  return path.join(appOutDir, linuxExecName);
}

export function verifyPackagedServerDigestInBundle(appOutDir, fallbackMainBundlePath) {
  const resourcesDir = path.join(appOutDir, 'resources');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const unpackedServerPath = path.join(
    resourcesDir,
    'app.asar.unpacked',
    'dist-server',
    'server.mjs'
  );
  if (!fs.existsSync(unpackedServerPath)) {
    throw new Error(
      `[ML-PoolOps] Refusing to package/verify: unpacked backend missing at "${unpackedServerPath}".`
    );
  }
  const unpackedSha = crypto
    .createHash('sha256')
    .update(fs.readFileSync(unpackedServerPath))
    .digest('hex')
    .toLowerCase();

  let mainBundleSource = '';
  let mainBundleLabel = '';
  if (fs.existsSync(asarPath)) {
    mainBundleSource = asar.extractFile(asarPath, 'dist-electron/main.cjs').toString('utf8');
    mainBundleLabel = `${asarPath}::dist-electron/main.cjs`;
  } else if (fallbackMainBundlePath && fs.existsSync(fallbackMainBundlePath)) {
    mainBundleSource = fs.readFileSync(fallbackMainBundlePath, 'utf8');
    mainBundleLabel = fallbackMainBundlePath;
  } else {
    throw new Error(
      `[ML-PoolOps] Refusing to package/verify: neither "${asarPath}" nor fallback "${fallbackMainBundlePath || ''}" exists.`
    );
  }

  if (!mainBundleSource.includes(unpackedSha)) {
    throw new Error(
      `[ML-PoolOps] Refusing to package: ${mainBundleLabel} does not embed unpacked dist-server/server.mjs SHA-256 (${unpackedSha}). Rebuild with "npm run predist:win".`
    );
  }
  return { unpackedSha, mainBundleLabel };
}

export async function afterPack(context) {
  const electronBinaryPath = resolvePackagedElectronBinaryPath(context);
  if (!fs.existsSync(electronBinaryPath)) {
    throw new Error(
      `[ML-PoolOps] Cannot apply Electron security fuses: binary not found at "${electronBinaryPath}".`
    );
  }

  // Fail closed if unpacked dist-server/server.mjs is missing or does not match the SHA-256
  // compiled into dist-electron/main.cjs inside app.asar (protected by ASAR integrity validation).
  const appOutDir = String(context?.appOutDir || '').trim();
  const mainBundlePath = path.join(repoRoot, 'dist-electron', 'main.cjs');
  const { unpackedSha } = verifyPackagedServerDigestInBundle(appOutDir, mainBundlePath);
  console.log(
    `[ML-PoolOps] Verified packaged dist-server/server.mjs SHA-256 (${unpackedSha.slice(0, 16)}…) inside Electron main bundle.`
  );

  const platform = String(context?.electronPlatformName || process.platform);
  const fuseConfig = {
    ...ELECTRON_SECURITY_FUSES,
    ...(platform === 'darwin' ? { resetAdHocDarwinSignature: true } : {}),
  };

  console.log(`[ML-PoolOps] Applying @electron/fuses security profile to ${electronBinaryPath}...`);
  await flipFuses(electronBinaryPath, fuseConfig);
  console.log('[ML-PoolOps] Electron security fuses applied successfully.');
}

export default afterPack;
