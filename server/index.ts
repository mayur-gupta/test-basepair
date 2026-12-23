// Entry point: wires the store, engine, API and web UI into one process.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const { Scheduler } = await import('./scheduler.ts');
const { loadKey, Secrets } = await import('./secrets.ts');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dev = process.argv.includes('--dev');
const port = Number(process.env.PORT ?? 3000);
// Local by default: the API has no login, so it is not offered to the network
// unless asked for (HOST=0.0.0.0).
const host = process.env.HOST ?? '127.0.0.1';
const dataDir = resolve(process.env.DATA_DIR ?? join(root, 'data'));
const maxConcurrentTasks = Number(process.env.MAX_CONCURRENT_TASKS ?? 4);

// A mistyped setting must stop the start, not quietly remove a limit.
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  console.error(`PORT must be a whole number from 0 to 65535 (got "${process.env.PORT}").`);
  process.exit(1);
}
if (!Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) {
  console.error(`MAX_CONCURRENT_TASKS must be a whole number of at least 1 (got "${process.env.MAX_CONCURRENT_TASKS}").`);
  process.exit(1);
}

// Opened only on this machine (the default), the API answers only to this
// machine's names. HOST=0.0.0.0 opens it to the network under any name, unless
// ALLOWED_HOSTS (comma-separated) says which names it may be reached by.
const LOCAL_NAMES = ['localhost', '127.0.0.1', '[::1]'];
// An entry may be written as it is typed in a browser ("https://runner.example:8443");
// only the name counts.
const extraHosts = (process.env.ALLOWED_HOSTS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    try {
      const name = new URL(entry.includes('://') ? entry : `http://${entry}`).hostname.toLowerCase();
      if (name) return name;
    } catch {
      // Reported below.
    }
    console.error(`ALLOWED_HOSTS: "${entry}" is not a host name. Use names separated by commas, e.g. ALLOWED_HOSTS=runner.example,10.0.0.5`);
    return process.exit(1);
  });
const localOnly = ['localhost', '127.0.0.1', '::1'].includes(host);
const allowedHosts = localOnly || extraHosts.length > 0 ? [...LOCAL_NAMES, ...extraHosts] : undefined;

mkdirSync(dataDir, { recursive: true });

// Two servers on one database would each think the other's running tasks were
// interrupted and run them again, so a second one refuses to start.
const lockFile = join(dataDir, 'server.lock');
if (existsSync(lockFile)) {
  const pid = Number(readFileSync(lockFile, 'utf8'));
  let alive = false;
  try {
    alive = pid > 0 && pid !== process.pid && (process.kill(pid, 0), true);
  } catch (err) {
    alive = (err as NodeJS.ErrnoException).code === 'EPERM';
  }
  if (alive) {
    console.error(
      `Another Pipeline Runner (process ${pid}) is already using ${dataDir}.\n` +
        'Stop it first, or start this one with its own data folder: DATA_DIR=./data2 PORT=3001 npm start',
    );
    process.exit(1);
  }
}
writeFileSync(lockFile, String(process.pid));
const releaseLock = () => {
  try {
    if (readFileSync(lockFile, 'utf8') === String(process.pid)) rmSync(lockFile);
  } catch {
    // Already gone.
  }
};
process.on('exit', releaseLock);
const store = (() => {
  try {
    return new Store(join(dataDir, 'pipelines.db'));
  } catch (err) {
    console.error(`Could not open the data in ${dataDir}: ${(err as Error).message}`);
    return process.exit(1);
  }
})();
const seeded = seedExamples(store);

const secrets = new Secrets(store, loadKey(dataDir));
const engine = new Engine(store, defaultHandlers, { maxConcurrentTasks, resolveSecret: (name) => secrets.resolve(name) });
const hub = new EventHub();
const scheduler = new Scheduler(store, engine, (pipeline) => hub.send({ type: 'pipeline.updated', pipeline }));
const app = createApp(store, engine, hub, scheduler, secrets, { allowedHosts });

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
  app.use((req, res, next) => (req.method === 'GET' || req.method === 'HEAD' ? res.sendFile(join(dist, 'index.html')) : next()));
}

const server = app.listen(port, host, () => {
  const requeued = engine.recover();
  if (requeued > 0) console.log(`Resumed after restart: ${requeued} interrupted task(s) re-queued.`);
  // On the very first start, run each example once so the run history and
  // the failure handling can be seen without clicking anything.
  for (const id of seeded) engine.enqueue(id);
  scheduler.start();
  console.log(`\n  Pipeline Runner is ready: http://localhost:${port}\n`);
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use by another program. Choose a different one, e.g. PORT=3001 npm start`);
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
