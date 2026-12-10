import fs from 'node:fs';
import path from 'node:path';

const mainPath = path.join(process.cwd(), 'electron', 'main.ts');
let src = fs.readFileSync(mainPath, 'utf8');

const brokenFnRegex = /function showFriendlyWindowsNotice\(title: string, body: string\): void \{[\s\S]*?\n\}/;
const fixedFn = `function showFriendlyWindowsNotice(title: string, body: string): void {
  try {
    const req = typeof require === 'function' ? require : null;
    const ElectronNotification = req ? req('electron')?.Notification : null;
    if (!ElectronNotification || typeof ElectronNotification.isSupported !== 'function') return;
    if (!ElectronNotification.isSupported()) return;
    const notice = new ElectronNotification({
      title,
      body,
      silent: false,
    });
    notice.on('click', () => showMainWindow());
    notice.show();
  } catch {
    // Non-fatal if notifications are disabled by Windows Focus Assist
  }
}`;

if (!brokenFnRegex.test(src)) {
  throw new Error('Could not locate showFriendlyWindowsNotice in electron/main.ts');
}

src = src.replace(brokenFnRegex, fixedFn);
fs.writeFileSync(mainPath, src, 'utf8');
console.log('Fixed showFriendlyWindowsNotice in electron/main.ts');
