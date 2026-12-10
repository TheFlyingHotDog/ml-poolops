import fs from 'node:fs';
import path from 'node:path';

const enginePath = path.join(process.cwd(), 'src', 'server', 'fullStackUpdateEngine.ts');
let src = fs.readFileSync(enginePath, 'utf8');

src = src.replace(
  "this.log(\n        'updater',",
  "this.log(\n        'watchdog',"
).replace(
  "this.log(\r\n        'updater',",
  "this.log(\r\n        'watchdog',"
);

fs.writeFileSync(enginePath, src, 'utf8');
console.log('Updated audit log category in fullStackUpdateEngine.ts to watchdog');
