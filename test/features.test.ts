import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engine } from '../server/engine.ts';
import { sleep } from '../server/handlers.ts';
import { Scheduler } from '../server/scheduler.ts';
import { Store } from '../server/store.ts';
import type { RunDetail, TaskDefinition } from '../shared/types.ts';

const task = (id: string, dependsOn: string[] = [], extra: Partial<TaskDefinition> = {}): TaskDefinition => ({
  id,
  type: 'simulate',
  config: { key: id } as any,
  dependsOn,
  retries: 0,
  timeoutMs: 5000,
  ...extra,
});

const byId = (run: RunDetail, id: string) => run.tasks.find((t) => t.taskId === id)!;
const statuses = (run: RunDetail) => Object.fromEntries(run.tasks.map((t) => [t.taskId, t.status]));

test('records every attempt, including the ones that failed before a retry succeeded', async () => {
  const store = new Store(':memory:');
  let calls = 0;
  const engine = new Engine(
    store,
    {
      simulate: async () => {
        if (++calls < 3) throw new Error(`boom ${calls}`);
      },
    },
    { retryBaseDelayMs: 1 },
  );
  const pipeline = store.createPipeline('p', [task('flaky', [], { retries: 2 })], Date.now());
  const run = engine.enqueue(pipeline.id)!;
  await engine.whenIdle();

  const log = byId(store.getRun(run.id)!, 'flaky').attemptLog;
  assert.deepEqual(
    log.map((a) => [a.number, a.status, a.error]),
    [
      [1, 'failed', 'boom 1'],
      [2, 'failed', 'boom 2'],
      [3, 'succeeded', null],
    ],
  );
  assert.ok(log.every((a) => a.finishedAt !== null && a.finishedAt >= a.startedAt));
});

test('retrying a failed run re-runs only what did not succeed', async () => {
  const store = new Store(':memory:');
  const executed: string[] = [];
  let broken = true;
  const engine = new Engine(store, {
    simulate: async (config) => {
      executed.push(config.key);
      if (config.key === 'parse' && broken) throw new Error('bad input');
    },
  });
  const pipeline = store.createPipeline(
    'p',
    [task('download'), task('parse', ['download']), task('store', ['parse']), task('archive', ['download'])],
    Date.now(),
  );
  const run = engine.enqueue(pipeline.id)!;
  await engine.whenIdle();
  assert.equal(store.getRun(run.id)!.status, 'failed');
  assert.equal(engine.retryFailed(run.id), true);

  // The cause is fixed, then the run is resumed.
  broken = false;
  executed.length = 0;
  await engine.whenIdle();
  const result = store.getRun(run.id)!;

  assert.equal(result.status, 'succeeded');
  assert.deepEqual(statuses(result), { download: 'succeeded', parse: 'succeeded', store: 'succeeded', archive: 'succeeded' });
  assert.deepEqual(executed.sort(), ['parse', 'store'], 'succeeded tasks are not executed again');
  assert.deepEqual(
    byId(result, 'parse').attemptLog.map((a) => a.status),
    ['failed', 'succeeded'],
    'the earlier failure stays in the history',
  );
  assert.equal(byId(result, 'parse').attempts, 1, 'the retry budget starts fresh');
  assert.equal(engine.retryFailed(run.id), false, 'a succeeded run cannot be retried');
});

test('a cancelled run can be resumed', async () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, { simulate: ({ key }, { signal }) => sleep(key === 'slow' ? 30 : 1, signal) });
  const pipeline = store.createPipeline('p', [task('slow'), task('after', ['slow'])], Date.now());
  const run = engine.enqueue(pipeline.id)!;
  await sleep(5);
  engine.cancel(run.id);
  await engine.whenIdle();
  assert.equal(store.getRun(run.id)!.status, 'cancelled');

  assert.equal(engine.retryFailed(run.id), true);
  await engine.whenIdle();
  assert.equal(store.getRun(run.id)!.status, 'succeeded');
});

test('scheduler queues due pipelines, skips overlaps, and catches up only once', async () => {
  const store = new Store(':memory:');
  let now = 1_000_000;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const engine = new Engine(store, { simulate: () => gate }, { now: () => now });
  const changed: string[] = [];
  const scheduler = new Scheduler(store, engine, (p) => changed.push(p.id), () => now);
  const pipeline = store.createPipeline('p', [task('a')], now);

  scheduler.setSchedule(pipeline.id, { everySeconds: 60, cron: null, timeZone: null });
  assert.deepEqual(store.getPipeline(pipeline.id)!.schedule, { everySeconds: 60, cron: null, timeZone: null, nextRunAt: now + 60_000 });

  scheduler.tick();
  assert.equal(store.listRuns(pipeline.id).length, 0, 'not due yet');

  now += 60_000;
  scheduler.tick();
  const [first] = store.listRuns(pipeline.id);
  assert.equal(first.trigger, 'schedule');
  assert.equal(store.getPipeline(pipeline.id)!.schedule!.nextRunAt, now + 60_000);

  // Still running when the next slot comes round: no second run is stacked on top.
  now += 60_000;
  scheduler.tick();
  assert.equal(store.listRuns(pipeline.id).length, 1);

  release();
  await engine.whenIdle();

  // A long gap (e.g. the server was off) produces one run, not ten.
  now += 600_000;
  scheduler.tick();
  scheduler.tick();
  assert.equal(store.listRuns(pipeline.id).length, 2);

  scheduler.setSchedule(pipeline.id, null);
  now += 600_000;
  scheduler.tick();
  assert.equal(store.listRuns(pipeline.id).length, 2, 'off means off');
  assert.ok(changed.length >= 4, 'changes are announced so the UI can update');
});

test('history search filters by status and pipeline and pages newest first', async () => {
  const store = new Store(':memory:');
  let now = 1000;
  const engine = new Engine(
    store,
    {
      simulate: async ({ key }) => {
        if (key === 'bad') throw new Error('nope');
      },
    },
    { now: () => now++ },
  );
  const good = store.createPipeline('good', [task('ok')], 1);
  const bad = store.createPipeline('bad', [task('bad')], 2);
  for (let i = 0; i < 3; i++) engine.enqueue(good.id);
  for (let i = 0; i < 2; i++) engine.enqueue(bad.id);
  await engine.whenIdle();

  assert.equal(store.searchRuns({ limit: 10, offset: 0 }).total, 5);
  assert.equal(store.searchRuns({ status: 'failed', limit: 10, offset: 0 }).total, 2);
  assert.equal(store.searchRuns({ pipelineId: good.id, limit: 10, offset: 0 }).total, 3);
  assert.equal(store.searchRuns({ pipelineId: good.id, status: 'failed', limit: 10, offset: 0 }).total, 0);

  const page1 = store.searchRuns({ limit: 2, offset: 0 });
  const page2 = store.searchRuns({ limit: 2, offset: 2 });
  assert.deepEqual(
    page1.runs.map((r) => r.pipelineName),
    ['bad', 'bad'],
    'newest first',
  );
  assert.equal(page2.runs.length, 2);
  assert.equal(new Set([...page1.runs, ...page2.runs].map((r) => r.id)).size, 4, 'pages do not overlap');
});

test('editing a pipeline does not change runs that already exist', async () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, { simulate: async () => {} });
  const pipeline = store.createPipeline('before', [task('a'), task('b', ['a'])], Date.now());
  const run = engine.enqueue(pipeline.id)!;
  await engine.whenIdle();

  const updated = store.updatePipeline(pipeline.id, 'after', [task('only')])!;
  assert.equal(updated.name, 'after');
  assert.deepEqual(
    updated.tasks.map((t) => t.id),
    ['only'],
  );
  assert.deepEqual(
    store.getRun(run.id)!.tasks.map((t) => t.taskId),
    ['a', 'b'],
  );
});

test('a database created by the first version is upgraded in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-runner-'));
  const file = join(dir, 'old.db');
  try {
    // The schema as it was before schedules, triggers and the attempt log.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE pipelines (id TEXT PRIMARY KEY, name TEXT NOT NULL, tasks TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
        number INTEGER NOT NULL, status TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, UNIQUE (pipeline_id, number));
      CREATE TABLE task_runs (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL,
        position INTEGER NOT NULL, type TEXT NOT NULL, config TEXT NOT NULL, depends_on TEXT NOT NULL, status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL, timeout_ms INTEGER NOT NULL,
        started_at INTEGER, finished_at INTEGER, error TEXT, output TEXT, PRIMARY KEY (run_id, task_id));
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO pipelines VALUES ('p1', 'legacy', '[]', 1);
      INSERT INTO runs VALUES ('r1', 'p1', 1, 'succeeded', 0, 2, 3, 4);
      INSERT INTO task_runs VALUES ('r1', 'a', 0, 'simulate', '{}', '[]', 'succeeded', 1, 1, 1000, 3, 4, NULL, 'ok');
    `);
    old.close();

    const store = new Store(file);
    assert.equal(store.getPipeline('p1')!.schedule, null);
    const run = store.getRun('r1')!;
    assert.equal(run.trigger, 'manual');
    assert.deepEqual(run.tasks[0].attemptLog, []);
    store.close();

    // Opening again must not try to apply the same changes twice.
    new Store(file).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run cancelled just before a crash stays cancelled after the restart', async () => {
  const store = new Store(':memory:');
  const pipeline = store.createPipeline('p', [task('a'), task('b', ['a'])], Date.now());
  const run = store.createRun(pipeline, Date.now());
  // "a" is mid-flight, the user cancels, and the process dies before "a" is settled.
  store.markRunRunning(run.id, Date.now());
  store.startTask(run.id, 'a', Date.now());
  store.requestCancel(run.id, Date.now());

  let executed = 0;
  const restarted = new Engine(store, { simulate: async () => void executed++ });
  restarted.recover();
  await restarted.whenIdle();
  const result = store.getRun(run.id)!;

  assert.equal(executed, 0, 'nothing runs again');
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(statuses(result), { a: 'cancelled', b: 'cancelled' });
});

test('a task whose result could not be recorded is failed instead of hanging the run', async () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, { simulate: async () => {} });
  const pipeline = store.createPipeline('p', [task('a'), task('b', ['a'])], Date.now());
  const run = store.createRun(pipeline, Date.now());
  // "a" is marked running in the database, but nothing is executing it.
  store.markRunRunning(run.id, Date.now());
  store.startTask(run.id, 'a', Date.now());

  engine.schedule();
  await engine.whenIdle();
  const result = store.getRun(run.id)!;

  assert.equal(result.status, 'failed');
  assert.deepEqual(statuses(result), { a: 'failed', b: 'skipped' });
  assert.match(byId(result, 'a').error!, /could not be recorded/);
});
