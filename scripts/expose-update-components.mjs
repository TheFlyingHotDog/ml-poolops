import fs from 'node:fs';
import path from 'node:path';

const serverPath = path.join(process.cwd(), 'server.ts');
let src = fs.readFileSync(serverPath, 'utf8');

if (!src.includes("app.get('/api/updates/components'")) {
  const anchor = "  app.post('/api/updates/settings', (req, res) => {";
  const routeCode = `  app.get('/api/updates/components', (_req, res) => {
    try {
      const components = engine.fullStackUpdateEngine.getComponentRegistrySnapshot();
      res.json({
        ok: true,
        components,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to read component update status.',
      });
    }
  });

`;
  if (!src.includes(anchor)) {
    throw new Error("Could not find app.post('/api/updates/settings') in server.ts");
  }
  src = src.replace(anchor, `${routeCode}${anchor}`);
}

fs.writeFileSync(serverPath, src, 'utf8');
console.log('Added GET /api/updates/components route to server.ts');
