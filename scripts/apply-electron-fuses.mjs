import fs from 'node:fs';
import path from 'node:path';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';

/**
 * Security fuses flipped on the packaged Electron binary before code signing & NSIS packaging.
 *
 * Security invariants enforced:
 *  - RunAsNode: false -> prevents local malware from invoking ML-PoolOps.exe with ELECTRON_RUN_AS_NODE=1
 *    to inherit its firewall allow rules (TCP 3001 / UDP 41235). Embedded backend uses utilityProcess.fork().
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

export async function afterPack(context) {
  const electronBinaryPath = resolvePackagedElectronBinaryPath(context);
  if (!fs.existsSync(electronBinaryPath)) {
    throw new Error(
      `[ML-PoolOps] Cannot apply Electron security fuses: binary not found at "${electronBinaryPath}".`
    );
  }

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
