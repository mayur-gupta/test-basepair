import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp, EventHub } from '../server/app.ts';
import { Engine } from '../server/engine.ts';
import { sleep } from '../server/handlers.ts';
import { Scheduler } from '../server/scheduler.ts';
import { Store } from '../server/store.ts';

// A real HTTP server on a random port, backed by an in-memory database.
const store = new Store(':memory:');
const engine = new Engine(
  store,
  { simulate: (config, { signal }) => sleep(config.durationMs, signal).then(() => (config.failureRate >= 1 ? Promise.reject(new Error('always fails')) : 'done')) },
  { retryBaseDelayMs: 1 },
);
const hub = new EventHub();
const scheduler = new Scheduler(store, engine, (pipeline) => hub.send({ type: 'pipeline.updated', pipeline }));
const server = createApp(store, engine, hub, scheduler).listen(0);
let base = '';

before(() => {
  base = `http://localhost:${(server.address() as AddressInfo).port}/api`;
});
after(() => {
  hub.closeAll();
  server.close();
});

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const sim = (id: string, dependsOn: string[] = [], durationMs = 1, failureRate = 0) => ({
  id,
  type: 'simulate',
  config: { durationMs, failureRate },
  dependsOn,
});

test('pipeline lifecycle: create, read, edit, delete', async () => {
  const created = await call('POST', '/pipelines', { name: 'First', tasks: [sim('a'), sim('b', ['a'])] });
  assert.equal(created.status, 201);
  const id = created.body.id;

  const list = await call('GET', '/pipelines');
  assert.ok(list.body.some((p: any) => p.id === id && p.runCount === 0 && p.latestRun === null));

  const edited = await call('PUT', `/pipelines/${id}`, { name: 'Renamed', tasks: [sim('only')] });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.name, 'Renamed');
  assert.equal((await call('GET', `/pipelines/${id}`)).body.tasks.length, 1);

  assert.equal((await call('PUT', `/pipelines/${id}`, { name: '', tasks: [] })).status, 400);
  assert.equal((await call('PUT', '/pipelines/nope', { name: 'x', tasks: [sim('a')] })).status, 404);

  assert.equal((await call('DELETE', `/pipelines/${id}`)).status, 204);
  assert.equal((await call('GET', `/pipelines/${id}`)).status, 404);
  assert.equal((await call('DELETE', `/pipelines/${id}`)).status, 404);
});

test('rejects invalid definitions with specific messages', async () => {
  const cycle = await call('POST', '/pipelines', { name: 'x', tasks: [sim('a', ['b']), sim('b', ['a'])] });
  assert.equal(cycle.status, 400);
  assert.match(cycle.body.details[0], /cycle/i);

  const response = await fetch(`${base}/pipelines`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(response.status, 400);
  assert.equal((await call('GET', '/nothing-here')).status, 404);
});

test('run lifecycle: queue, inspect, cancel, history', async () => {
  const { body: pipeline } = await call('POST', '/pipelines', { name: 'Runs', tasks: [sim('slow', [], 5000), sim('after', ['slow'])] });

  const queued = await call('POST', `/pipelines/${pipeline.id}/runs`);
  assert.equal(queued.status, 201);
  assert.equal(queued.body.trigger, 'manual');
  assert.equal((await call('POST', '/pipelines/nope/runs')).status, 404);

  // A pipeline with a run in progress cannot be deleted.
  assert.equal((await call('DELETE', `/pipelines/${pipeline.id}`)).status, 409);
  assert.equal((await call('POST', `/runs/${queued.body.id}/retry`)).status, 409, 'cannot retry a run that is still going');

  assert.equal((await call('POST', `/runs/${queued.body.id}/cancel`)).status, 200);
  await engine.whenIdle();
  const run = (await call('GET', `/runs/${queued.body.id}`)).body;
  assert.equal(run.status, 'cancelled');
  assert.equal((await call('POST', `/runs/${run.id}/cancel`)).status, 409, 'already finished');
  assert.equal((await call('GET', '/runs/nope')).status, 404);

  const history = await call('GET', `/runs?pipelineId=${pipeline.id}&status=cancelled`);
  assert.equal(history.body.total, 1);
  assert.equal(history.body.runs[0].id, run.id);
  assert.equal((await call('GET', '/runs?status=bogus')).status, 400);
  assert.equal((await call('GET', '/runs?limit=1')).body.runs.length, 1);
});

test('retry resumes a failed run', async () => {
  const { body: pipeline } = await call('POST', '/pipelines', { name: 'Retry', tasks: [sim('ok'), sim('bad', ['ok'], 1, 1)] });
  const { body: queued } = await call('POST', `/pipelines/${pipeline.id}/runs`);
  await engine.whenIdle();
  assert.equal((await call('GET', `/runs/${queued.id}`)).body.status, 'failed');

  const retried = await call('POST', `/runs/${queued.id}/retry`);
  assert.equal(retried.status, 200);
  await engine.whenIdle();
  const run = (await call('GET', `/runs/${queued.id}`)).body;
  assert.equal(run.status, 'failed', 'it fails again because the task still always fails');
  assert.equal(run.tasks.find((t: any) => t.taskId === 'bad').attemptLog.length, 2);
  assert.equal(run.tasks.find((t: any) => t.taskId === 'ok').attemptLog.length, 1, 'the succeeded task did not run again');
  assert.equal((await call('POST', '/runs/nope/retry')).status, 404);
});

test('schedule: set, validate, clear', async () => {
  const { body: pipeline } = await call('POST', '/pipelines', { name: 'Sched', tasks: [sim('a')] });

  const on = await call('PUT', `/pipelines/${pipeline.id}/schedule`, { everySeconds: 60 });
  assert.equal(on.status, 200);
  assert.equal(on.body.schedule.everySeconds, 60);
  assert.ok(on.body.schedule.nextRunAt > Date.now());

  for (const bad of [5, 1.5, 'soon', undefined]) {
    assert.equal((await call('PUT', `/pipelines/${pipeline.id}/schedule`, { everySeconds: bad })).status, 400, String(bad));
  }
  const off = await call('PUT', `/pipelines/${pipeline.id}/schedule`, { everySeconds: null });
  assert.equal(off.body.schedule, null);
  assert.equal((await call('PUT', '/pipelines/nope/schedule', { everySeconds: 60 })).status, 404);
});
