import fs from 'node:fs';
import path from 'node:path';

const mainPath = path.join(process.cwd(), 'electron', 'main.ts');
let src = fs.readFileSync(mainPath, 'utf8');

if (!src.includes('function initializeAutoUpdater(): void')) {
  const updaterBlock = `function initializeAutoUpdater(): void {
  try {
    const req = typeof require === 'function' ? require : null;
    const updaterPkg = req ? req('electron-updater') : null;
    const autoUpdater = updaterPkg?.autoUpdater;
    if (!autoUpdater || typeof autoUpdater.checkForUpdates !== 'function') {
      return;
    }

    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('update-downloaded', (info: { version?: string }) => {
      const verLabel = info?.version ? \`v\${String(info.version).replace(/^v/i, '')}\` : 'a newer version';
      showFriendlyWindowsNotice(
        'ML-PoolOps Update Ready',
        \`Official update \${verLabel} is downloaded and ready. It will apply safely when you restart or close ML-PoolOps — your wallet keys, staking pools, and settings stay untouched.\`
      );
    });

    autoUpdater.on('error', () => {
      showFriendlyWindowsNotice(
        'Update Check Paused',
        'ML-PoolOps could not reach the update service right now. Your current node and staking setup will keep running normally.'
      );
    });

    setTimeout(() => {
      void autoUpdater.checkForUpdates().catch(() => {
        // Non-fatal in offline or dev shells
      });
    }, 12_000).unref();

    setInterval(() => {
      void autoUpdater.checkForUpdates().catch(() => {
        // Non-fatal in offline or dev shells
      });
    }, 4 * 60 * 60 * 1000).unref();
  } catch {
    // Non-fatal when electron-updater is not active in dev mode
  }
}
`;

  const anchor = 'function registerIpcHandlers(): void {';
  if (!src.includes(anchor)) {
    throw new Error('Could not find registerIpcHandlers in electron/main.ts');
  }
  src = src.replace(anchor, `${updaterBlock}\n${anchor}`);
}

if (!src.includes('initializeAutoUpdater();')) {
  const readyAnchor = '    armBootCrashLoopGuard();';
  if (!src.includes(readyAnchor)) {
    throw new Error('Could not find armBootCrashLoopGuard() call in electron/main.ts');
  }
  src = src.replace(readyAnchor, `${readyAnchor}\n    initializeAutoUpdater();`);
}

if (!src.includes("'ml-desktop:check-updates-now'")) {
  const ipcAnchor = "  ipcMain.handle('ml-desktop:quit-safely', async () => {";
  const checkHandler = `  ipcMain.handle('ml-desktop:check-updates-now', async () => {
    try {
      const req = typeof require === 'function' ? require : null;
      const autoUpdater = req ? req('electron-updater')?.autoUpdater : null;
      if (autoUpdater && typeof autoUpdater.checkForUpdates === 'function') {
        await autoUpdater.checkForUpdates();
        return { ok: true, message: 'Checked for official updates.' };
      }
    } catch {
      // Non-fatal
    }
    return { ok: true, message: 'Update check skipped in current runtime mode.' };
  });

`;
  if (!src.includes(ipcAnchor)) {
    throw new Error('Could not find ml-desktop:quit-safely handler in electron/main.ts');
  }
  src = src.replace(ipcAnchor, `${checkHandler}${ipcAnchor}`);
}

fs.writeFileSync(mainPath, src, 'utf8');
console.log('Wired electron-updater into electron/main.ts');
