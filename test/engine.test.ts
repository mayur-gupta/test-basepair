import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, type EngineOptions } from '../server/engine.ts';
import { sleep, type TaskContext } from '../server/handlers.ts';
import { Store } from '../server/store.ts';
import type { RunDetail, TaskDefinition } from '../shared/types.ts';

type Behaviour = (ctx: TaskContext) => Promise<string | void> | string | void;

/** Builds a task whose behaviour is looked up by id in the test's table. */
const task = (id: string, dependsOn: string[] = [], extra: Partial<TaskDefinition> = {}): TaskDefinition => ({
  id,
  type: 'simulate',
  config: { key: id } as any,
  dependsOn,
  retries: 0,
  timeoutMs: 5000,
  ...extra,
});

function setup(behaviours: Record<string, Behaviour>, options: Partial<EngineOptions> = {}) {
  const store = new Store(':memory:');
  const log: string[] = [];
  const engine = new Engine(
    store,
    {
      simulate: async (config, ctx) => {
        log.push(`start ${config.key}`);
        try {
          return await (behaviours[config.key] ?? (() => sleep(5)))(ctx);
        } finally {
          log.push(`end ${config.key}`);
        }
      },
    },
    { retryBaseDelayMs: 1, ...options },
  );
  const run = async (tasks: TaskDefinition[]): Promise<RunDetail> => {
    const pipeline = store.createPipeline('test', tasks, Date.now());
    const queued = engine.enqueue(pipeline.id)!;
    await engine.whenIdle();
    return store.getRun(queued.id)!;
  };
  return { store, engine, log, run };
}

const statuses = (run: RunDetail) => Object.fromEntries(run.tasks.map((t) => [t.taskId, t.status]));
const byId = (run: RunDetail, id: string) => run.tasks.find((t) => t.taskId === id)!;

test('runs tasks in dependency order and independent tasks concurrently', async () => {
  const { run, log } = setup({ b: () => sleep(20), c: () => sleep(20) });
  const result = await run([task('a'), task('b', ['a']), task('c', ['a']), task('d', ['b', 'c'])]);

  assert.equal(result.status, 'succeeded');
  assert.deepEqual(statuses(result), { a: 'succeeded', b: 'succeeded', c: 'succeeded', d: 'succeeded' });
  const at = (entry: string) => log.indexOf(entry);
  assert.ok(at('end a') < at('start b') && at('end a') < at('start c'), 'b and c wait for a');
  assert.ok(at('start b') < at('end c') && at('start c') < at('end b'), 'b and c overlap');
  assert.ok(at('end b') < at('start d') && at('end c') < at('start d'), 'd waits for both');
  assert.ok(result.startedAt !== null && result.finishedAt !== null);
  assert.ok(result.tasks.every((t) => t.startedAt !== null && t.finishedAt !== null));
});

test('a failure skips everything downstream but not independent branches', async () => {
  const { run, log } = setup({
    parse: () => {
      throw new Error('bad input on line 7');
    },
  });
  const result = await run([
    task('download'),
    task('parse', ['download']),
    task('store', ['parse']),
    task('archive', ['download']),
    task('report', ['store', 'archive']),
  ]);

  assert.equal(result.status, 'failed');
  assert.deepEqual(statuses(result), {
    download: 'succeeded',
    parse: 'failed',
    store: 'skipped',
    archive: 'succeeded',
    report: 'skipped',
  });
  assert.equal(byId(result, 'parse').error, 'bad input on line 7');
  assert.match(byId(result, 'store').error!, /upstream task "parse" failed/);
  assert.match(byId(result, 'report').error!, /upstream task "store" was skipped/);
  assert.ok(!log.includes('start store') && !log.includes('start report'), 'skipped tasks never execute');
});

test('retries a failing task up to its limit, then succeeds', async () => {
  let calls = 0;
  const { run } = setup({
    flaky: () => {
      if (++calls < 3) throw new Error(`boom ${calls}`);
      return 'third time lucky';
    },
  });
  const result = await run([task('flaky', [], { retries: 2 }), task('after', ['flaky'])]);

  assert.equal(result.status, 'succeeded');
  assert.equal(byId(result, 'flaky').attempts, 3);
  assert.equal(byId(result, 'flaky').output, 'third time lucky');
  assert.equal(byId(result, 'flaky').error, null);
});

test('fails once retries are exhausted and keeps the last error', async () => {
  let calls = 0;
  const { run } = setup({
    flaky: () => {
      throw new Error(`boom ${++calls}`);
    },
  });
  const result = await run([task('flaky', [], { retries: 1 })]);

  assert.equal(result.status, 'failed');
  assert.equal(byId(result, 'flaky').attempts, 2);
  assert.equal(byId(result, 'flaky').error, 'boom 2');
});

test('a task that hangs and ignores cancellation is failed by its timeout', async () => {
  const { run } = setup({ stuck: () => new Promise(() => {}) });
  const result = await run([task('stuck', [], { timeoutMs: 100 }), task('after', ['stuck'])]);

  assert.equal(result.status, 'failed');
  assert.equal(byId(result, 'stuck').error, 'Timed out after 100 ms.');
  assert.equal(byId(result, 'after').status, 'skipped');
});

test('never runs more tasks at once than the concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const work = async () => {
    peak = Math.max(peak, ++active);
    await sleep(10);
    active--;
  };
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const { run } = setup(Object.fromEntries(ids.map((id) => [id, work])), { maxConcurrentTasks: 2 });
  const result = await run(ids.map((id) => task(id)));

  assert.equal(result.status, 'succeeded');
  assert.equal(peak, 2);
});

test('cancelling aborts running tasks and cancels the ones not yet started', async () => {
  const { store, engine } = setup({ slow: ({ signal }) => sleep(10_000, signal) });
  const pipeline = store.createPipeline('test', [task('slow'), task('after', ['slow'])], Date.now());
  const run = engine.enqueue(pipeline.id)!;
  await sleep(10);

  assert.equal(engine.cancel(run.id), true);
  await engine.whenIdle();
  const result = store.getRun(run.id)!;

  assert.equal(result.status, 'cancelled');
  assert.deepEqual(statuses(result), { slow: 'cancelled', after: 'cancelled' });
  assert.equal(engine.cancel(run.id), false, 'a finished run cannot be cancelled again');
});

test('resumes an interrupted run after a restart', async () => {
  const { store } = setup({});
  const pipeline = store.createPipeline('test', [task('a'), task('b', ['a'])], Date.now());
  const run = store.createRun(pipeline, Date.now());
  // Simulate a crash: "a" was marked running and the process died.
  store.markRunRunning(run.id, Date.now());
  store.startTask(run.id, 'a', Date.now());

  const restarted = new Engine(store, { simulate: async () => 'ok' });
  assert.equal(restarted.recover(), 1);
  await restarted.whenIdle();
  const result = store.getRun(run.id)!;

  assert.equal(result.status, 'succeeded');
  assert.equal(byId(result, 'a').attempts, 1, 'the interrupted attempt is not counted');
});

test('publishes a change notification for every transition', async () => {
  const { engine, run } = setup({});
  const seen: string[] = [];
  engine.onRunChanged((r) => seen.push(r.status));
  await run([task('a')]);

  assert.equal(seen[0], 'queued');
  assert.ok(seen.includes('running'));
  assert.equal(seen.at(-1), 'succeeded');
});

test('each notification says which status the run had before', async () => {
  const { store, engine, run } = setup({ a: () => Promise.reject(new Error('boom')) });
  const seen: string[] = [];
  engine.onRunChanged((r, previous) => seen.push(`${previous}>${r.status}`));
  const failed = await run([task('a'), task('b', ['a'])]);
  assert.equal(failed.status, 'failed');
  engine.retryFailed(failed.id);
  await engine.whenIdle();
  engine.cancel(engine.enqueue(store.getRun(failed.id)!.pipelineId)!.id);
  await engine.whenIdle();

  // Only real changes of status, in order. Everything else repeats the status.
  const changes = seen.filter((entry) => {
    const [from, to] = entry.split('>');
    return from !== to;
  });
  assert.deepEqual(changes, [
    'null>queued',
    'queued>running',
    'running>failed',
    'failed>queued',
    'queued>running',
    'running>failed',
    'null>queued',
    'queued>running',
    'running>cancelled',
  ]);
  assert.ok(seen.includes('running>running'), 'a change that leaves the status alone repeats it');
});

test('later runs wait in the queue while earlier ones use the slots', async () => {
  const { store, engine } = setup({ a: () => sleep(30) }, { maxConcurrentTasks: 1 });
  const pipeline = store.createPipeline('test', [task('a')], Date.now());
  const first = engine.enqueue(pipeline.id)!;
  const second = engine.enqueue(pipeline.id)!;

  assert.equal(store.getRun(first.id)!.status, 'running');
  assert.equal(store.getRun(second.id)!.status, 'queued');
  await engine.whenIdle();
  assert.equal(store.getRun(second.id)!.status, 'succeeded');
  assert.equal(store.getRun(second.id)!.number, 2);
});
