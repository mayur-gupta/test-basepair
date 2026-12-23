// Entry point: wires the store, engine, API and web UI into one process.

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// node:sqlite works but still announces itself as experimental on every start.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: any, ...rest: any[]) => {
  if (String(warning).includes('SQLite is an experimental feature')) return;
  return (emitWarning as any).call(process, warning, ...rest);
}) as typeof process.emitWarning;

const { Store } = await import('./store.ts');
const { Engine } = await import('./engine.ts');
const { defaultHandlers } = await import('./handlers.ts');
const { createApp, EventHub } = await import('./app.ts');
const { seedExamples } = await import('./seed.ts');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dev = process.argv.includes('--dev');
const port = Number(process.env.PORT ?? 3000);
const dataDir = resolve(process.env.DATA_DIR ?? join(root, 'data'));
const maxConcurrentTasks = Number(process.env.MAX_CONCURRENT_TASKS ?? 4);

mkdirSync(dataDir, { recursive: true });
const store = new Store(join(dataDir, 'pipelines.db'));
seedExamples(store);

const engine = new Engine(store, defaultHandlers, { maxConcurrentTasks });
const hub = new EventHub();
const app = createApp(store, engine, hub);

if (dev) {
  // One process and one port in development too: Vite runs as middleware.
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  const dist = join(root, 'web', 'dist');
  if (!existsSync(join(dist, 'index.html'))) {
    console.error('web/dist is missing. Run `npm start` (which builds it) or `npm run build`.');
    process.exit(1);
  }
  const { default: express } = await import('express');
  app.use(express.static(dist));
  // Client-side routes (/runs/abc) all load the same page.
  app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(join(dist, 'index.html')) : next()));
}

const server = app.listen(port, () => {
  const requeued = engine.recover();
  if (requeued > 0) console.log(`Resumed after restart: ${requeued} interrupted task(s) re-queued.`);
  console.log(`\n  Pipeline Runner is ready: http://localhost:${port}\n`);
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Start with another one, e.g. PORT=3001 npm start`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

// Tasks that are mid-flight stay marked "running" in the database and are
// re-queued by engine.recover() on the next start.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    hub.closeAll();
    server.close();
    store.close();
    process.exit(0);
  });
}
