import fs from 'node:fs';
import path from 'node:path';

const enginePath = path.join(process.cwd(), 'src', 'server', 'fullStackUpdateEngine.ts');
let src = fs.readFileSync(enginePath, 'utf8');

if (!src.includes("from './componentUpdateRegistry.ts'")) {
  src = src.replace(
    "import type { ConfigUpdateEngine } from './configUpdateEngine.ts';",
    "import type { ConfigUpdateEngine } from './configUpdateEngine.ts';\nimport { ComponentUpdateRegistry } from './componentUpdateRegistry.ts';"
  );
}

if (!src.includes('public readonly componentRegistry: ComponentUpdateRegistry;')) {
  src = src.replace(
    '  private state: FullStackUpdateState;',
    '  private state: FullStackUpdateState;\n  public readonly componentRegistry: ComponentUpdateRegistry;'
  );
}

if (!src.includes('this.componentRegistry = new ComponentUpdateRegistry(')) {
  src = src.replace(
    '    const prevVer = \'v1.4.4\';',
    `    const prevVer = 'v1.4.4';\n    this.componentRegistry = new ComponentUpdateRegistry('v1.2.0', installedVer);`
  );
}

if (!src.includes('getComponentRegistrySnapshot()')) {
  const helperMethod = `
  public getComponentRegistrySnapshot() {
    return this.componentRegistry.listComponents();
  }

  public syncComponentQuiesce(componentId: string, inFlightTxCount: number): boolean {
    const decision = this.componentRegistry.evaluateSafeWindow(inFlightTxCount);
    if (!decision.safeToProceed) {
      this.componentRegistry.markWaitingForSafeWindow(componentId, inFlightTxCount);
      this.log(
        'updater',
        'Waiting for active wallet/staking activity to finish',
        decision.plainEnglishMessage,
        'info'
      );
      this.onChanged();
      return false;
    }
    return true;
  }
`;
  src = src.replace(
    '  public getState(): FullStackUpdateState {',
    `${helperMethod}\n  public getState(): FullStackUpdateState {`
  );
}

fs.writeFileSync(enginePath, src, 'utf8');
console.log('Wired ComponentUpdateRegistry into src/server/fullStackUpdateEngine.ts');
