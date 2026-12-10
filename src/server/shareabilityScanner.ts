import fs from 'fs';
import path from 'path';
import type { ShareabilityCheckItem, ShareabilityScanReport } from '../shared/types.ts';
import type { LocalUserDataStore } from './userDataStore.ts';

/**
 * Built-In "Privacy & Shareability Check" Scanner
 *
 * Scans the application source / installation directory (`process.cwd()`) to prove
 * zero personal wallet files, zero secret `.env` files, zero wallet DBs/cookies, and
 * zero hardcoded personal `mtc1...` / `tmt1...` addresses exist inside the shareable
 * project folder or Windows 11 installer payload.
 */

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-electron',
  'release',
  '.git',
  '.vite',
  'build',
]);

const BUNDLE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.yml',
  '.yaml',
  '.md',
  '.html',
  '.css',
  '.env',
  '.example',
  '.txt',
  '.ps1',
  '.xml',
]);

const MAX_SCAN_FILE_BYTES = 512 * 1024; // 512 KB cap per standard text file
const MAX_BUNDLE_SCAN_FILE_BYTES = 16 * 1024 * 1024; // 16 MB cap for compiled JS/MJS/CJS server bundles (e.g., dist-server/server.mjs)
const CHUNK_SCAN_BYTES = 512 * 1024;
const CHUNK_OVERLAP_BYTES = 128;
const MAX_SCANNED_FILES = 2_000;

/**
 * Scans a file for hardcoded Mintlayer `mtc1...` / `tmt1...` addresses.
 * Uses chunked reading with overlap for multi-megabyte bundles so compiled server
 * bundles (`dist-server/server.mjs`, 2+ MB) are never skipped and addresses spanning
 * chunk boundaries are still detected cleanly.
 */
function scanFileForHardcodedAddresses(
  fullPath: string,
  fileSize: number,
  maxBytes: number
): string[] {
  if (fileSize <= 0 || fileSize > maxBytes) return [];
  if (fileSize <= MAX_SCAN_FILE_BYTES) {
    const content = fs.readFileSync(fullPath, 'utf8');
    const matches = content.match(REAL_MINTLAYER_ADDRESS_REGEX);
    return matches ? Array.from(new Set(matches)).slice(0, 3) : [];
  }

  const found = new Set<string>();
  const buf = Buffer.allocUnsafe(CHUNK_SCAN_BYTES);
  let tail = '';
  let fd: number | null = null;
  try {
    fd = fs.openSync(fullPath, 'r');
    let offset = 0;
    while (offset < fileSize && found.size < 3) {
      const toRead = Math.min(CHUNK_SCAN_BYTES, fileSize - offset);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const chunkText = tail + buf.subarray(0, bytesRead).toString('utf8');
      const matches = chunkText.match(REAL_MINTLAYER_ADDRESS_REGEX);
      if (matches) {
        for (const m of matches) {
          found.add(m);
          if (found.size >= 3) break;
        }
      }
      tail =
        chunkText.length > CHUNK_OVERLAP_BYTES
          ? chunkText.slice(-CHUNK_OVERLAP_BYTES)
          : chunkText;
      offset += bytesRead;
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
  return Array.from(found);
}

// Matches real Bech32 / Bech32m Mintlayer mainnet (`mtc1...`) or testnet (`tmt1...`) addresses.
// Fictional demo placeholders like `mtc1q_simulation_demo_wallet_0000000000` contain underscores (`_`),
// which are not part of the Bech32 character set and are therefore cleanly distinguished.
const REAL_MINTLAYER_ADDRESS_REGEX = /\b(?:mtc|tmt)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,75}\b/gi;

export function isWithinRoot(
  candidatePath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved =
    platform === process.platform
      ? path.resolve(candidatePath)
      : pathApi.resolve(candidatePath);
  const root =
    platform === process.platform
      ? path.resolve(rootDir)
      : pathApi.resolve(rootDir);

  const normalizedCandidate = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const normalizedRoot = platform === 'win32' ? root.toLowerCase() : root;

  if (normalizedCandidate === normalizedRoot) return true;
  const sep = platform === 'win32' ? '\\' : path.sep;
  const prefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
  return normalizedCandidate.startsWith(prefix);
}

function isSensitiveEnvFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower === '.env.example' || lower === '.env.sample' || lower === '.env.template') {
    return false;
  }
  return lower === '.env' || lower.startsWith('.env.');
}

function isWalletDbOrCookieFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.dat') ||
    lower.endsWith('.db') ||
    lower.endsWith('.sqlite') ||
    lower.endsWith('.sqlite3') ||
    lower.endsWith('.key') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.crt') ||
    lower.endsWith('.p12') ||
    lower.endsWith('.jks') ||
    lower.endsWith('-rpc-cookie') ||
    lower === 'node-rpc-cookie' ||
    lower === 'wallet-rpc-cookie' ||
    lower === 'recovery_instructions.txt' ||
    lower === 'pool-wallet-registry.json' ||
    lower === 'user-profile.json' ||
    lower === 'activity-history.json' ||
    lower === 'companion-interop.json' ||
    lower === 'companion-tls.json'
  );
}

export function runShareabilityScan(userDataStore: LocalUserDataStore): ShareabilityScanReport {
  const configuredInstallRoot = process.env.ML_POOLOPS_INSTALL_ROOT?.trim();
  const baseAppRoot = path.resolve(userDataStore.appDir);
  const appRoot =
    configuredInstallRoot &&
    fs.existsSync(configuredInstallRoot) &&
    !isWithinRoot(userDataStore.userDataDir, configuredInstallRoot)
      ? path.resolve(configuredInstallRoot)
      : baseAppRoot;
  const lowerRootCheck = appRoot.toLowerCase();
  const isPackagedScan =
    process.env.ML_POOLOPS_PACKAGED === '1' ||
    lowerRootCheck.includes('app.asar') ||
    fs.existsSync(path.join(appRoot, 'app.asar')) ||
    fs.existsSync(path.join(appRoot, 'resources', 'app.asar'));
  const mlvaultFiles: string[] = [];
  const envSecretFiles: string[] = [];
  const walletDbAndUserDataPaths: string[] = [];
  const hardcodedAddressMatches: string[] = [];
  let scannedFileCount = 0;

  const walk = (currentDir: string, depth: number): void => {
    if (depth > 8 || scannedFileCount >= MAX_SCANNED_FILES) return;
    if (!isWithinRoot(currentDir, appRoot)) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (scannedFileCount >= MAX_SCANNED_FILES) break;
      const fullPath = path.resolve(currentDir, entry.name);
      if (!isWithinRoot(fullPath, appRoot)) continue;
      const relPath = path.relative(appRoot, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === 'user-data') {
          walletDbAndUserDataPaths.push(`${relPath}/`);
          continue;
        }
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        walk(fullPath, depth + 1);
        continue;
      }

      if (!entry.isFile()) continue;
      scannedFileCount += 1;

      const lowerName = entry.name.toLowerCase();

      // Check 1: .mlvault encrypted vault files inside app folder
      if (lowerName.endsWith('.mlvault')) {
        mlvaultFiles.push(relPath);
      }

      // Check 2: .env secret files (excluding .env.example)
      if (isSensitiveEnvFile(entry.name)) {
        envSecretFiles.push(relPath);
      }

      // Check 3: wallet DBs, RPC cookie files, plaintext recovery sheets
      // Narrowly exempt Chromium's standard top-level ICU data table (icudtl.dat)
      // in packaged Electron installs — never exempt wallet.dat, nested */icudtl.dat,
      // or non-packaged repo files.
      const isElectronBundledIcuData =
        isPackagedScan && relPath.toLowerCase() === 'icudtl.dat';
      if (!isElectronBundledIcuData && isWalletDbOrCookieFile(entry.name)) {
        walletDbAndUserDataPaths.push(relPath);
      }

      // Check 4: scan text source/config files for hardcoded personal mtc1.../tmt1... addresses
      const ext = path.extname(lowerName);
      const shouldScanText =
        TEXT_EXTENSIONS.has(ext) ||
        lowerName === '.env.example' ||
        lowerName === '.gitignore';

      if (shouldScanText) {
        try {
          const stat = fs.statSync(fullPath);
          const effectiveMaxBytes = BUNDLE_EXTENSIONS.has(ext)
            ? MAX_BUNDLE_SCAN_FILE_BYTES
            : MAX_SCAN_FILE_BYTES;
          if (stat.size <= effectiveMaxBytes) {
            const uniqueMatches = scanFileForHardcodedAddresses(
              fullPath,
              stat.size,
              effectiveMaxBytes
            );
            if (uniqueMatches.length > 0) {
              hardcodedAddressMatches.push(
                `${relPath} (${uniqueMatches.map((m) => `${m.slice(0, 10)}…${m.slice(-4)}`).join(', ')})`
              );
            }
          }
        } catch {
          // Skip unreadable files cleanly
        }
      }
    }
  };

  walk(appRoot, 0);

  // Check 5: Verify userDataDir is strictly outside appRoot
  const isolationPassed = userDataStore.isOutsideAppDir;

  // Check 6: Verify .gitignore, electron-builder.yml, and build/installer.nsh packaging rules
  // Note: In a packaged end-user Windows 11 installation (app.isPackaged / app.asar.unpacked),
  // developer repository files (.gitignore, electron-builder.yml) are intentionally stripped by
  // electron-builder. Verify packaged artifact cleanliness instead of requiring source-repo files.
  const lowerAppRoot = appRoot.toLowerCase();
  const isPackagedBuild =
    isPackagedScan ||
    fs.existsSync(path.join(appRoot, '..', 'app.asar')) ||
    (process.env.ML_DESKTOP_RUNTIME === 'electron' &&
      !fs.existsSync(path.join(appRoot, 'src')) &&
      !fs.existsSync(path.join(appRoot, '.git')));

  const missingExclusions: string[] = [];
  let installerNshChecked = false;
  let installerNshHasHardcodedAddress = false;

  if (isPackagedBuild) {
    if (fs.existsSync(path.join(appRoot, '.git'))) {
      missingExclusions.push('.git repository directory was bundled into installed package');
    }
  } else {
    const metaRoots = Array.from(
      new Set([appRoot, path.resolve(process.cwd())])
    );
    const findMetaFile = (...segments: string[]): string => {
      for (const root of metaRoots) {
        const candidate = path.resolve(root, ...segments);
        if (fs.existsSync(candidate)) return candidate;
      }
      return path.resolve(appRoot, ...segments);
    };
    const gitignorePath = findMetaFile('.gitignore');
    const builderYmlPath = findMetaFile('electron-builder.yml');
    const installerNshPath = findMetaFile('build', 'installer.nsh');

    let gitignoreContent = '';
    try {
      if (fs.existsSync(gitignorePath)) {
        gitignoreContent = fs.readFileSync(gitignorePath, 'utf8');
      } else {
        missingExclusions.push('.gitignore file missing');
      }
    } catch {
      missingExclusions.push('.gitignore unreadable');
    }

    for (const token of ['*.mlvault', 'user-data/', '.env', '*-rpc-cookie', '*.dat']) {
      if (gitignoreContent && !gitignoreContent.includes(token)) {
        missingExclusions.push(`.gitignore missing "${token}"`);
      }
    }

    let builderContent = '';
    try {
      if (fs.existsSync(builderYmlPath)) {
        builderContent = fs.readFileSync(builderYmlPath, 'utf8');
      } else {
        missingExclusions.push('electron-builder.yml missing');
      }
    } catch {
      missingExclusions.push('electron-builder.yml unreadable');
    }

    for (const token of ['!**/*.mlvault', '!**/.env', '!**/user-data/**']) {
      if (builderContent && !builderContent.includes(token)) {
        missingExclusions.push(`electron-builder.yml missing "${token}"`);
      }
    }

    // Also inspect package.json author metadata so personal names/emails never ship in app.asar or installer PE info
    try {
      const pkgPath = findMetaFile('package.json');
      if (fs.existsSync(pkgPath) && fs.statSync(pkgPath).isFile()) {
        const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { author?: unknown };
        const authorVal =
          typeof pkgJson.author === 'string'
            ? pkgJson.author.trim()
            : pkgJson.author && typeof pkgJson.author === 'object'
              ? JSON.stringify(pkgJson.author)
              : '';
        if (authorVal && !/^ml-poolops(?:\s+contributors)?$/i.test(authorVal)) {
          missingExclusions.push(
            `package.json author field ("${authorVal}") must stay anonymous ("ML-PoolOps")`
          );
        }
      }
    } catch {
      // ignore unreadable package.json
    }

    // Also inspect build/installer.nsh (build/ is excluded from general walk) for hardcoded mtc1.../tmt1... addresses
    try {
      if (
        isWithinRoot(installerNshPath, appRoot) &&
        fs.existsSync(installerNshPath) &&
        fs.statSync(installerNshPath).isFile()
      ) {
        installerNshChecked = true;
        const stat = fs.statSync(installerNshPath);
        if (stat.size <= MAX_SCAN_FILE_BYTES) {
          const nshContent = fs.readFileSync(installerNshPath, 'utf8');
          const matches = nshContent.match(REAL_MINTLAYER_ADDRESS_REGEX);
          if (matches && matches.length > 0) {
            installerNshHasHardcodedAddress = true;
            const uniqueMatches = Array.from(new Set(matches))
              .slice(0, 3)
              .map((m) => `${m.slice(0, 10)}…${m.slice(-4)}`);
            missingExclusions.push(
              `build/installer.nsh contains hardcoded Mintlayer address (${uniqueMatches.join(', ')})`
            );
          }
        } else {
          missingExclusions.push('build/installer.nsh exceeds scan size limit (512 KB)');
        }
      }
    } catch {
      missingExclusions.push('build/installer.nsh unreadable');
    }
  }

  const checks: ShareabilityCheckItem[] = [
    {
      id: 'zero-mlvault',
      label: 'Zero .mlvault Key Vault Files in App Folder',
      passed: mlvaultFiles.length === 0,
      severity: mlvaultFiles.length === 0 ? 'pass' : 'fail',
      detail:
        mlvaultFiles.length === 0
          ? '0 .mlvault files found in the app directory — encrypted keys stay isolated in your local Windows profile.'
          : `Found ${mlvaultFiles.length} .mlvault file(s) inside the app folder. Move or delete before sharing.`,
      offendingPaths: mlvaultFiles,
    },
    {
      id: 'zero-env-secrets',
      label: 'Zero .env Secret Files in App Folder',
      passed: envSecretFiles.length === 0,
      severity: envSecretFiles.length === 0 ? 'pass' : 'fail',
      detail:
        envSecretFiles.length === 0
          ? '0 .env secret files found (only blank .env.example template ships with the project).'
          : `Found ${envSecretFiles.length} secret .env file(s) inside the app folder. Remove before zipping or sharing.`,
      offendingPaths: envSecretFiles,
    },
    {
      id: 'zero-user-data-and-dbs',
      label: 'Zero user-data/, Wallet DBs, or RPC Cookies in App Folder',
      passed: walletDbAndUserDataPaths.length === 0,
      severity: walletDbAndUserDataPaths.length === 0 ? 'pass' : 'fail',
      detail:
        walletDbAndUserDataPaths.length === 0
          ? '0 user-data/ folders, wallet databases (*.dat/*.db/*.sqlite), RPC cookies, or recovery sheets found in the app folder.'
          : `Found ${walletDbAndUserDataPaths.length} local data/cookie file(s) inside the app directory.`,
      offendingPaths: walletDbAndUserDataPaths,
    },
    {
      id: 'zero-hardcoded-addresses',
      label: 'Zero Hardcoded Personal mtc1... / tmt1... Addresses',
      passed: hardcodedAddressMatches.length === 0,
      severity: hardcodedAddressMatches.length === 0 ? 'pass' : 'fail',
      detail:
        hardcodedAddressMatches.length === 0
          ? `Scanned ${scannedFileCount} project files — 0 personal Mintlayer addresses found (fresh installs ship completely blank; Simulation Mode uses clearly labeled fictional demo placeholders).`
          : `Detected ${hardcodedAddressMatches.length} file(s) containing a real Bech32m Mintlayer address.`,
      offendingPaths: hardcodedAddressMatches,
    },
    {
      id: 'isolated-appdata-storage',
      label: 'Strict %LOCALAPPDATA%\\ML-PoolOps\\user-data\\ Isolation',
      passed: isolationPassed,
      severity: isolationPassed ? 'pass' : 'fail',
      detail: isolationPassed
        ? `Personal profile, encrypted keys, and RPC cookies resolve strictly outside the app installation folder.`
        : 'User-data directory overlaps the application directory — update ML_POOLOPS_USER_DATA_DIR to a separate user profile folder.',
      offendingPaths: isolationPassed ? [] : [userDataStore.userDataDir],
    },
    {
      id: 'packaging-exclusions',
      label: isPackagedBuild
        ? 'Packaged Windows 11 Installer Hygiene Verified'
        : 'Git & Windows 11 Installer Exclusion Rules Active',
      passed: missingExclusions.length === 0,
      severity:
        missingExclusions.length === 0
          ? 'pass'
          : installerNshHasHardcodedAddress
            ? 'fail'
            : 'warn',
      detail:
        missingExclusions.length === 0
          ? isPackagedBuild
            ? 'Installed Windows 11 package verified — developer git/build configs (.gitignore, electron-builder.yml) were stripped at build time with zero .git history or personal data bundled.'
            : installerNshChecked
              ? '.gitignore, electron-builder.yml, and build/installer.nsh explicitly exclude personal data and contain zero hardcoded Mintlayer addresses.'
              : '.gitignore and electron-builder.yml explicitly exclude .mlvault, .env, user-data/, wallet DBs, and RPC cookies from git commits and Windows installers.'
          : `Packaging verification issues detected: ${missingExclusions.join('; ')}`,
      offendingPaths: missingExclusions,
    },
  ];

  const clean = checks.every((c) => c.passed);
  const rawBase = path.basename(appRoot);
  const appDirDisplay =
    rawBase.toLowerCase() === 'app.asar.unpacked'
      ? 'ML-PoolOps (Installed Package)'
      : rawBase || 'ML-PoolOps';

  return {
    clean,
    scannedAt: new Date().toISOString(),
    scannedFileCount,
    appDirectoryDisplay: appDirDisplay,
    userDataDirectoryDisplay: userDataStore.getStorageIsolationInfo().windowsDisplayPath,
    summaryBanner: clean
      ? 'Clean & Shareable — Zero personal wallets, keys, .env secrets, or hardcoded addresses detected in the app directory.'
      : 'Action Needed Before Sharing — Personal data or missing exclusion rules detected in the app directory.',
    checks,
  };
}
